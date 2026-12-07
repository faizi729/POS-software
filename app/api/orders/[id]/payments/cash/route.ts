import mongoose from "mongoose";
import { NextRequest } from "next/server";
import { z } from "zod";

import { fail, handleRouteError, ok } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { cashChange, checkPaymentAmount, paiseToRupees, remainingDuePaise, rupeesToPaise } from "@/lib/pos/payment-math";
import { requireModuleForTenant } from "@/lib/modules";
import { Order, Payment } from "@/models";
import { trackOrderPayment } from "@/server/services/crm-service";
import { PaymentRuleError, claimOnOrder, getPaymentSummary } from "@/server/services/pos-payments";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.object({
  /** Counter payment method. UPI / Card are taken on the restaurant's own QR / card machine. */
  method: z.enum(["cash", "upi", "card"]).default("cash"),
  /** Amount applied to the bill, integer paise. */
  amountPaise: z.number().int().positive(),
  /** Cash handed over by the customer (cash only, optional), integer paise. */
  tenderedPaise: z.number().int().nonnegative().optional(),
  /** UPI / card reference (optional), e.g. UTR or last digits of the slip. */
  reference: z.string().trim().max(60).optional()
});

/**
 * Record a counter payment (Cash / UPI / Card) on a POS bill — full amount or part of it.
 * Path kept as /cash for compatibility; the method comes from the body.
 */
export async function POST(request: NextRequest, ctx: Ctx) {
  try {
    return await withAuth<Ctx>(["owner", "manager", "cashier"], async (req, context, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      await connectToDatabase();
      const { id } = await context.params;
      if (!/^[0-9a-fA-F]{24}$/.test(id)) return fail("Order not found", 404);

      const parsed = schema.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid input", 422);
      const { method, amountPaise, reference } = parsed.data;
      // Tendered / change only make sense for cash.
      const tenderedPaise = method === "cash" ? parsed.data.tenderedPaise : undefined;

      // Amount due always comes from the DB, never from the client.
      const order = await Order.findOne({ _id: id, restaurantId: session.restaurantId })
        .select("status paymentStatus pricing.grandTotal paidAmountPaise pendingPaise")
        .lean();
      if (!order) return fail("Order not found", 404);
      if (order.status === "cancelled") return fail("Order is cancelled", 409);
      if (order.paymentStatus === "paid") return fail("This bill is already paid", 409);

      const remaining = remainingDuePaise(
        rupeesToPaise(order.pricing?.grandTotal),
        Number(order.paidAmountPaise ?? 0),
        Number(order.pendingPaise ?? 0)
      );
      const amountOk = checkPaymentAmount(amountPaise, remaining);
      if (!amountOk.ok) return fail(amountOk.error, 422);
      const change = cashChange(amountPaise, tenderedPaise);
      if (!change.ok) return fail(change.error, 422);

      const dbSession = await mongoose.startSession();
      try {
        await dbSession.withTransaction(async () => {
          // Re-checks the cap inside the write: two counters can't both take the last rupee.
          await claimOnOrder({ orderId: id, restaurantId: session.restaurantId, amountPaise, as: "paid", session: dbSession });
          await Payment.create(
            [
              {
                restaurantId: session.restaurantId,
                orderId: id,
                method,
                status: "completed",
                amount: paiseToRupees(amountPaise),
                amountPaise,
                tenderedPaise: tenderedPaise ?? undefined,
                changePaise: tenderedPaise !== undefined ? change.changePaise : undefined,
                reference: reference || `${method.toUpperCase()}-${Date.now()}`,
                receivedBy: session.userId,
                paidAt: new Date()
              }
            ],
            { session: dbSession }
          );
        });
      } catch (error) {
        if (error instanceof PaymentRuleError) return fail(error.message, error.status);
        throw error;
      } finally {
        await dbSession.endSession();
      }

      trackOrderPayment(id, session.restaurantId).catch((err) => console.error("[crm] tracking failed:", err));

      return ok(
        { changePaise: change.changePaise, summary: await getPaymentSummary(id, session.restaurantId) },
        { status: 201 }
      );
    })(request, ctx);
  } catch (error) {
    return handleRouteError(error);
  }
}
