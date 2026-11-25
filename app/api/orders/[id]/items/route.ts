import { NextRequest } from "next/server";
import { z } from "zod";

import { fail, handleRouteError, ok } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { auditHotel } from "@/lib/hotel/audit";
import { isOpenForItems, toOrderDto } from "@/lib/pos/order-dto";
import { lineTotalOf, priceOrder } from "@/lib/pos/pricing";
import { requireModuleForTenant } from "@/lib/modules";
import { MenuItem, Order, Restaurant, Waiter } from "@/models";

type Ctx = { params: Promise<{ id: string }> };

const addSchema = z.object({
  items: z
    .array(
      z.object({
        menuItemId: z.string().min(1),
        quantity: z.coerce.number().int().positive().max(99),
        notes: z.string().max(200).optional().or(z.literal("")),
        isComplimentary: z.boolean().optional()
      })
    )
    .min(1)
    .max(50),
  tableNo: z.string().max(20).optional().or(z.literal("")),
  waiterId: z.string().min(1).optional()
});

const compSchema = z.object({
  itemIds: z.array(z.string()).min(1),
  isComplimentary: z.boolean()
});

const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

function settingsFor(restaurant: Record<string, any> | null) {
  const settings = (restaurant?.settings ?? {}) as Record<string, any>;
  return { gstPercent: Number(settings.gstRatePercent ?? 0) || 0 };
}

/** Recomputes the whole order (billable lines only) and keeps comp totals separate. */
function reprice(order: Record<string, any>, gstPercent: number) {
  const pricing = priceOrder(order.items ?? [], {
    gstPercent,
    serviceChargePercent: 0,
    discount: order.pricing?.discount ?? 0
  });
  return {
    pricing: {
      subtotal: pricing.subtotal,
      tax: pricing.tax,
      serviceCharge: pricing.serviceCharge,
      discount: pricing.discount,
      grandTotal: pricing.grandTotal
    },
    complimentaryTotal: pricing.complimentaryTotal
  };
}

/** Add items to a running order (same bill, same order number). */
export async function POST(request: NextRequest, ctx: Ctx) {
  try {
    return withAuth<Ctx>(["owner", "manager", "cashier"], async (req, context, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      await connectToDatabase();
      const { id } = await context.params;

      const parsed = addSchema.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid input", 422);
      const data = parsed.data;

      const order = await Order.findOne({ _id: id, restaurantId: session.restaurantId });
      if (!order) return fail("Order not found", 404);
      if (!isOpenForItems(order.status, order.paymentStatus)) {
        return fail("This order is closed — start a new one", 409);
      }

      const wantsComp = data.items.some((item) => item.isComplimentary);
      if (wantsComp && session.role !== "owner" && session.role !== "manager") {
        return fail("Only a manager can add non-chargeable items", 403);
      }

      const menuIds = Array.from(new Set(data.items.map((item) => item.menuItemId)));
      const menu = await MenuItem.find({
        _id: { $in: menuIds },
        restaurantId: session.restaurantId
      })
        .select("name price isActive isAvailable")
        .lean();
      const byId = new Map(menu.map((item) => [String(item._id), item]));

      for (const line of data.items) {
        const menuItem = byId.get(line.menuItemId);
        if (!menuItem) return fail("Menu item not found", 404);
        if (menuItem.isActive === false || menuItem.isAvailable === false) {
          return fail(`${menuItem.name} is not available`, 409);
        }
      }

      const lines = data.items.map((line) => {
        const menuItem = byId.get(line.menuItemId)!;
        const comp = Boolean(line.isComplimentary);
        return {
          menuItemId: menuItem._id,
          nameSnapshot: menuItem.name,
          priceSnapshot: round2(menuItem.price),
          quantity: line.quantity,
          notes: line.notes || undefined,
          isComplimentary: comp,
          compedBy: comp ? session.userId : undefined,
          lineTotal: comp ? 0 : lineTotalOf({ priceSnapshot: menuItem.price, quantity: line.quantity })
        };
      });

      const restaurant = await Restaurant.findById(session.restaurantId).select("settings").lean();
      const gstPercent = settingsFor(restaurant).gstPercent;

      (order.items as unknown as Array<Record<string, unknown>>).push(...lines);
      if (data.tableNo) order.tableNo = data.tableNo;

      // Same phone, next waiter: the added batch re-attributes the ticket.
      if (data.waiterId) {
        const waiter = await Waiter.findOne({
          _id: data.waiterId,
          restaurantId: session.restaurantId,
          isActive: true
        })
          .select("name")
          .lean();
        if (!waiter) return fail("Waiter not found", 404);
        order.waiterId = waiter._id;
        order.waiterName = waiter.name;
      }

      const priced = reprice(order, gstPercent);
      order.pricing = priced.pricing as typeof order.pricing;
      order.complimentaryTotal = priced.complimentaryTotal;

      await order.save();

      await auditHotel({
        restaurantId: session.restaurantId,
        actorId: session.userId,
        action: "order.items_added",
        targetType: "order",
        targetId: id,
        meta: { lines: lines.length, complimentary: wantsComp }
      });

      return ok(toOrderDto(order.toObject()));
    })(request, ctx);
  } catch (error) {
    return handleRouteError(error);
  }
}

/** Mark/unmark lines as non-chargeable (staff meal). Manager/owner only. */
export async function PATCH(request: NextRequest, ctx: Ctx) {
  try {
    return withAuth<Ctx>(["owner", "manager"], async (req, context, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      await connectToDatabase();
      const { id } = await context.params;

      const parsed = compSchema.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid input", 422);

      const order = await Order.findOne({ _id: id, restaurantId: session.restaurantId });
      if (!order) return fail("Order not found", 404);
      if (order.status === "cancelled") return fail("Order is cancelled", 409);

      const targets = new Set(parsed.data.itemIds);
      let touched = 0;

      for (const item of order.items ?? []) {
        if (!targets.has(String(item._id))) continue;
        item.isComplimentary = parsed.data.isComplimentary;
        item.lineTotal = parsed.data.isComplimentary ? 0 : round2(item.priceSnapshot * item.quantity);
        item.compedBy = parsed.data.isComplimentary ? (session.userId as never) : undefined;
        touched += 1;
      }

      if (!touched) return fail("No matching items", 404);

      const restaurant = await Restaurant.findById(session.restaurantId).select("settings").lean();
      const priced = reprice(order, settingsFor(restaurant).gstPercent);
      order.pricing = priced.pricing as typeof order.pricing;
      order.complimentaryTotal = priced.complimentaryTotal;
      await order.save();

      await auditHotel({
        restaurantId: session.restaurantId,
        actorId: session.userId,
        action: parsed.data.isComplimentary ? "order.items_comped" : "order.items_uncomped",
        targetType: "order",
        targetId: id,
        meta: { items: touched }
      });

      return ok(toOrderDto(order.toObject()));
    })(request, ctx);
  } catch (error) {
    return handleRouteError(error);
  }
}
