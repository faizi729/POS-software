import { NextRequest } from "next/server";

import { fail, ok, handleRouteError } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { paymentSchema } from "@/lib/validators/order";
import { Order, Payment } from "@/models";
import { createPayment } from "@/server/repositories/mongo-repository";
import { trackOrderPayment } from "@/server/services/crm-service";
import { getPaymentSummary } from "@/server/services/pos-payments";
import { readPaytmConfig } from "@/lib/payments/paytm-edc";

type RouteContext = {
  params: Promise<{
    id: string;
  }>;
};

/** Payments + totals (total / paid / remaining) for the POS payment dialog. */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    return await withAuth<RouteContext>(["owner", "manager", "cashier"], async (_req, ctx, session) => {
      const { id } = await ctx.params;
      if (!/^[0-9a-fA-F]{24}$/.test(id)) return fail("Order not found", 404);
      const summary = await getPaymentSummary(id, session.restaurantId);
      if (!summary) return fail("Order not found", 404);
      return ok({ ...summary, edcEnabled: readPaytmConfig() !== null });
    })(request, context);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  return withAuth<RouteContext>(["owner", "manager", "cashier"], async (request, context, session) => {
    const { id } = await context.params;
    const body = await request.json();
    const payload = paymentSchema.parse({
      ...body,
      orderId: id,
      restaurantId: session.restaurantId,
      receivedBy: session.userId
    });

    // Never take money the old way while a Paytm attempt holds part of this bill.
    await connectToDatabase();
    const pendingOrder = await Order.findOne({ _id: id, restaurantId: session.restaurantId })
      .select("pendingPaise")
      .lean();
    if (Number(pendingOrder?.pendingPaise ?? 0) > 0) {
      return fail("A Paytm payment is pending on this bill — finish or check it first", 409);
    }

    const payment = await createPayment({
      ...payload,
      paidAt: new Date().toISOString()
    });

    // Capturing money moves the order forward: paid, and completed once fully covered.
    // The invoice is only offered for completed orders, so this is what unlocks it.
    if (payload.status === "completed") {
      await connectToDatabase();
      try {
        const [order, settled] = await Promise.all([
          Order.findOne({ _id: id, restaurantId: session.restaurantId })
            .select("pricing.grandTotal tableNo")
            .lean(),
          Payment.find({ restaurantId: session.restaurantId, orderId: id, status: "completed" })
            .select("amount")
            .lean()
        ]);

        const due = Number(order?.pricing?.grandTotal ?? 0);
        const paidTotal = settled.reduce((sum, row) => sum + Number(row.amount ?? 0), 0);
        const fullyPaid = due > 0 && paidTotal >= due - 0.01;

        await Order.findOneAndUpdate(
          { _id: id, restaurantId: session.restaurantId },
          {
            $set: {
              paymentStatus: fullyPaid ? "paid" : "partial",
              ...(fullyPaid ? { status: "completed", completedAt: new Date(), paidAt: new Date() } : {})
            }
          }
        );

        // NOTE: a settled bill does not free its table — the floor stays occupied until
        // staff release it (POS "Release" / table status), so a just-served table is never
        // resold while the guests are still sitting.
      } catch {
        // the payment itself is already recorded; never fail it over order bookkeeping
      }
    }

    trackOrderPayment(id, session.restaurantId).catch((err) =>
      console.error("[crm] tracking failed:", err)
    );

    return ok(payment, { status: 201 });
  })(request, context);
}
