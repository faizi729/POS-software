import { NextRequest } from "next/server";

import { ok, handleRouteError } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { paymentSchema } from "@/lib/validators/order";
import { Order, Payment, Table } from "@/models";
import { createPayment } from "@/server/repositories/mongo-repository";
import { trackOrderPayment } from "@/server/services/crm-service";

type RouteContext = {
  params: Promise<{
    id: string;
  }>;
};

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

        // Settled → the table goes free immediately.
        if (fullyPaid) {
          const tableNo = String((order as { tableNo?: string } | null)?.tableNo ?? "").trim();
          if (tableNo) {
            await Table.findOneAndUpdate(
              { restaurantId: session.restaurantId, number: tableNo },
              { $set: { status: "available", currentOrderId: null } }
            ).catch(() => undefined);
          }
        }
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
