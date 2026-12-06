import { NextRequest } from "next/server";
import { z } from "zod";

import { ok, handleRouteError } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { PAYMENT_METHODS } from "@/lib/constants/roles";
import { connectToDatabase } from "@/lib/db/connect";
import { Payment } from "@/models";

const paymentUpdateSchema = z.object({
  method: z.enum(PAYMENT_METHODS).optional(),
  amount: z.number().positive().optional(),
  reference: z.string().max(80).optional()
});

type RouteContext = {
  params: Promise<{
    id: string;
  }>;
};

export async function PATCH(request: NextRequest, context: RouteContext) {
  try {
    return await withAuth<RouteContext>(["owner", "manager", "cashier"], async (req, ctx, session) => {
      await connectToDatabase();
      const { id } = await ctx.params;
      const body = await req.json();
      const payload = paymentUpdateSchema.parse(body);

      const update: Record<string, unknown> = {};
      if (payload.method) update.method = payload.method;
      if (typeof payload.amount === "number") update.amount = payload.amount;
      if (typeof payload.reference === "string") update.reference = payload.reference;

      const payment = await Payment.findOneAndUpdate(
        // Paytm EDC rows are owned by the EDC flow (amount/method come from the machine).
        { _id: id, restaurantId: session.restaurantId, method: { $ne: "paytm_edc" } },
        { $set: update },
        { new: true }
      ).lean();

      if (!payment) {
        throw new Error("Payment not found.");
      }

      return ok({
        id: String(payment._id),
        orderId: String(payment.orderId),
        amount: payment.amount,
        method: payment.method,
        status: payment.status,
        reference: payment.reference ?? ""
      });
    })(request, context);
  } catch (error) {
    return handleRouteError(error);
  }
}
