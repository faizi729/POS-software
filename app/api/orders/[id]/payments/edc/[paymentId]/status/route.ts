import { NextRequest, NextResponse } from "next/server";

import { fail, handleRouteError, ok } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { getPaytmEdcClient } from "@/lib/payments/paytm-edc";
import { requireModuleForTenant } from "@/lib/modules";
import { checkEdcPayment } from "@/server/services/edc-flow";
import { PaymentRuleError, getPaymentSummary } from "@/server/services/pos-payments";

type Ctx = { params: Promise<{ id: string; paymentId: string }> };

/** Poll target: asks Paytm (Status Enquiry) and applies the result once. */
export async function GET(request: NextRequest, ctx: Ctx) {
  try {
    return await withAuth<Ctx>(["owner", "manager", "cashier"], async (_req, context, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      const { id, paymentId } = await context.params;
      if (!/^[0-9a-fA-F]{24}$/.test(id) || !/^[0-9a-fA-F]{24}$/.test(paymentId)) return fail("Payment not found", 404);

      const client = getPaytmEdcClient();
      if (!client) return fail("Paytm EDC is not set up on the server", 503);

      try {
        const attempt = await checkEdcPayment({ client, orderId: id, restaurantId: session.restaurantId, paymentId });
        const res = ok({ attempt, summary: await getPaymentSummary(id, session.restaurantId) });
        (res as NextResponse).headers.set("Cache-Control", "private, no-store, max-age=0");
        return res;
      } catch (error) {
        if (error instanceof PaymentRuleError) return fail(error.message, error.status);
        throw error;
      }
    })(request, ctx);
  } catch (error) {
    return handleRouteError(error);
  }
}
