import { NextRequest } from "next/server";

import { ok, fail, handleRouteError } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { ORDER_STATUSES, ORDER_TYPES, PAYMENT_ORDER_STATUSES } from "@/lib/constants/roles";
import { connectToDatabase } from "@/lib/db/connect";
import { Order, Table, Waiter } from "@/models";
import { deleteOrder, getOrderById, updateOrder } from "@/server/repositories/mongo-repository";
import { z } from "zod";

const orderUpdateSchema = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  paymentStatus: z.enum(PAYMENT_ORDER_STATUSES).optional(),
  tableNo: z.string().max(20).optional(),
  type: z.enum(ORDER_TYPES).optional(),
  waiterId: z.string().min(1).optional(),
  customer: z
    .object({
      name: z.string().max(80).optional(),
      phone: z.string().max(30).optional()
    })
    .optional(),
  items: z
    .array(
      z.object({
        menuItemId: z.string().min(1),
        nameSnapshot: z.string().min(1),
        priceSnapshot: z.number().min(0),
        quantity: z.number().int().min(1),
        notes: z.string().optional(),
        lineTotal: z.number().min(0),
        isComplimentary: z.boolean().optional()
      })
    )
    .optional(),
  ncReason: z.string().trim().max(120).optional(),
  discountPercent: z.number().min(0).max(100).optional(),
  discountReason: z.string().trim().max(120).optional(),
  pricing: z
    .object({
      subtotal: z.number().min(0),
      tax: z.number().min(0),
      serviceCharge: z.number().min(0),
      discount: z.number().min(0),
      grandTotal: z.number().min(0)
    })
    .optional()
});

type RouteContext = {
  params: Promise<{
    id: string;
  }>;
};

export async function GET(_: NextRequest, context: RouteContext) {
  try {
    const { id } = await context.params;
    // RBAC: cashier/staff can read orders, but only within tenant
    // NOTE: withAuth enforces session + tenant/subdomain match.
    const order = await withAuth<RouteContext>(["owner", "manager", "cashier", "staff"], async (_req, context, session) => {
      const { id } = await context.params;
      return ok(await getOrderById(id, session.restaurantId));
    })(_, context);

    return order;
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  return withAuth<RouteContext>(["owner", "manager", "cashier"], async (request, context, session) => {
    const { id } = await context.params;
    const body = await request.json();
    const payload = orderUpdateSchema.parse(body);
    await connectToDatabase();

    // NC is a manager call: a cashier may keep existing NC lines but not add more.
    if (payload.items && session.role !== "owner" && session.role !== "manager") {
      const ncValue = (lines: Array<{ priceSnapshot: number; quantity: number; isComplimentary?: boolean | null }>) =>
        lines.reduce((sum, line) => sum + (line.isComplimentary ? line.priceSnapshot * line.quantity : 0), 0);
      const existing = await Order.findOne({ _id: id, restaurantId: session.restaurantId })
        .select("items.priceSnapshot items.quantity items.isComplimentary")
        .lean();
      if (ncValue(payload.items) > ncValue((existing?.items ?? []) as never[]) + 0.01) {
        return fail("Only a manager can mark items NC (no charge)", 403);
      }
    }

    // Resolve the waiter's display name server-side so the order always shows who took it.
    let waiterName: string | undefined;
    if (payload.waiterId) {
      const waiter = await Waiter.findOne({
        _id: payload.waiterId,
        restaurantId: session.restaurantId,
        isActive: true
      })
        .select("name")
        .lean();
      if (!waiter) return fail("Waiter not found", 404);
      waiterName = waiter.name;
    }

    const order = await updateOrder(id, session.restaurantId, {
      ...payload,
      actorId: session.userId,
      ...(waiterName ? { waiterName } : {})
    });

    // Only a cancelled order frees its table automatically — a paid/completed bill keeps the
    // table occupied until staff release it from the floor.
    if (payload.status === "cancelled") {
      const tableNo = payload.tableNo || (order as { tableNo?: string }).tableNo;
      if (tableNo) {
        await Table.findOneAndUpdate(
          { restaurantId: session.restaurantId, number: tableNo },
          { $set: { status: "available", currentOrderId: null } }
        ).catch(() => undefined);
      }
    }

    return ok(order);
  })(request, context);
}

export async function DELETE(_: NextRequest, context: RouteContext) {
  return withAuth<RouteContext>(["owner", "manager"], async (_req, context, session) => {
    const { id } = await context.params;
    const result = await deleteOrder(id, session.restaurantId);
    return ok(result);
  })(_, context);
}
