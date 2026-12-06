import { NextRequest } from "next/server";

import { fail, ok, handleRouteError } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { orderSchema } from "@/lib/validators/order";
import { priceBill } from "@/lib/pos/pricing";
import { Order, Restaurant, Table, Waiter } from "@/models";
import { createOrder, getRestaurantBundle } from "@/server/repositories/mongo-repository";
import { generateOrderNumber } from "@/server/services/order-number";
import { generateDailyToken } from "@/server/services/daily-token";
import { NextResponse } from "next/server";

export async function GET(request: NextRequest) {
  return withAuth<any>(["owner", "manager", "cashier", "staff"], async (req, _ctx, session) => {
    await connectToDatabase();

    const url = new URL(req.url);
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
    const status = (url.searchParams.get("status") ?? "").trim();

    const query: any = { restaurantId: session.restaurantId };
    if (status) query.status = status;

    const orders = await Order.find(query)
      .select({
        orderNumber: 1,
        tokenNumber: 1,
        channel: 1,
        type: 1,
        status: 1,
        tableNo: 1,
        waiterId: 1,
        waiterName: 1,
        customer: 1,
        items: 1,
        pricing: 1,
        complimentaryTotal: 1,
        paidAmountPaise: 1,
        pendingPaise: 1,
        ncReason: 1,
        discountPercent: 1,
        discountReason: 1,
        paymentStatus: 1,
        createdAt: 1,
        updatedAt: 1
      })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    const serialized = orders.map((order: any) => ({
      id: order._id.toString(),
      orderNumber: order.orderNumber,
      tokenNumber: order.tokenNumber ?? 0,
      channel: order.channel,
      type: order.type,
      status: order.status,
      paymentStatus: order.paymentStatus,
      tableNo: order.tableNo ?? "",
      waiterId: order.waiterId ? String(order.waiterId) : "",
      waiterName: order.waiterName ?? "",
      customer: { name: order.customer?.name ?? "", phone: order.customer?.phone ?? "" },
      items: (order.items ?? []).map((it: any) => ({
        nameSnapshot: it.nameSnapshot,
        priceSnapshot: it.priceSnapshot,
        quantity: it.quantity,
        notes: it.notes ?? "",
        lineTotal: it.lineTotal,
        isComplimentary: Boolean(it.isComplimentary)
      })),
      pricing: order.pricing,
      complimentaryTotal: order.complimentaryTotal ?? 0,
      paidAmountPaise: order.paidAmountPaise ?? 0,
      pendingPaise: order.pendingPaise ?? 0,
      ncReason: order.ncReason ?? "",
      discountPercent: order.discountPercent ?? 0,
      discountReason: order.discountReason ?? "",
      createdAt: order.createdAt?.toISOString?.() ?? undefined,
      updatedAt: order.updatedAt?.toISOString?.() ?? undefined
    }));

    const res = ok({ restaurantId: session.restaurantId, orders: serialized });
    (res as NextResponse).headers.set("Cache-Control", "private, no-store, max-age=0");
    return res;
  })(request, {} as any);
}

export async function POST(request: NextRequest) {
  return withAuth<any>(["owner", "manager", "cashier"], async (request, _ctx, session) => {
    const body = await request.json();

    await connectToDatabase();
    const restaurant = await Restaurant.findOne({ _id: session.restaurantId })
      .select("settings.orderPrefix settings.taxMode settings.gstEnabled settings.gstRatePercent")
      .lean();
    const prefix = restaurant?.settings?.orderPrefix || "POS";

    const tokenNumber = await generateDailyToken(session.restaurantId);

    const payload = orderSchema.parse({
      ...body,
      restaurantId: session.restaurantId,
      orderNumber: generateOrderNumber(prefix),
      createdBy: session.userId
    });

    // NC (no charge) is a manager call — a cashier can't give food away.
    const hasNc = payload.items.some((item) => item.isComplimentary);
    if (hasNc && session.role !== "owner" && session.role !== "manager") {
      return fail("Only a manager can mark items NC (no charge)", 403);
    }

    // The server prices the bill (NC lines at 0, discount capped at the payable total)
    // so a client can never save a total that doesn't add up.
    const settings = (restaurant?.settings ?? {}) as Record<string, any>;
    const priced = priceBill(
      payload.items,
      {
        taxMode: settings.taxMode ?? "exclusive",
        gstEnabled: Boolean(settings.gstEnabled),
        gstRatePercent: Number(settings.gstRatePercent ?? 0)
      },
      { percent: payload.discountPercent, amount: payload.pricing.discount }
    );
    const { complimentaryTotal, ...pricing } = priced;
    const items = payload.items.map((item) => ({
      ...item,
      lineTotal: item.isComplimentary ? 0 : Math.round(item.priceSnapshot * item.quantity * 100) / 100
    }));

    const waiter = payload.waiterId
      ? await Waiter.findOne({
          _id: payload.waiterId,
          restaurantId: session.restaurantId,
          isActive: true
        })
          .select("name")
          .lean()
      : null;
    if (payload.waiterId && !waiter) return fail("Waiter not found", 404);

    const order = await createOrder({
      ...payload,
      items,
      pricing,
      complimentaryTotal,
      ncReason: hasNc ? payload.ncReason : undefined,
      discountPercent: pricing.discount > 0 ? payload.discountPercent ?? 0 : 0,
      discountReason: pricing.discount > 0 ? payload.discountReason : undefined,
      waiterName: waiter?.name,
      tokenNumber
    });

    // The server owns the floor: any order with a table occupies that table right here,
    // so it can't depend on a client-side PATCH that a stale bundle might skip.
    if (payload.tableNo) {
      const orderId = (order as { id?: string }).id;
      await Table.findOneAndUpdate(
        { restaurantId: session.restaurantId, number: payload.tableNo },
        { $set: { status: "occupied", currentOrderId: orderId } }
      ).catch(() => undefined);
    }

    return ok(order, { status: 201 });
  })(request, {} as any);
}
