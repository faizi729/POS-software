import { NextRequest } from "next/server";

import { fail, handleRouteError, ok } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { getPaytmEdcClient } from "@/lib/payments/paytm-edc";
import { requireModuleForTenant } from "@/lib/modules";
import { voidEdcPayment } from "@/server/services/edc-flow";
import { PaymentRuleError, getPaymentSummary } from "@/server/services/pos-payments";

type Ctx = { params: Promise<{ id: string; paymentId: string }> };

/**
 * Cancel = Paytm VOID of a successful, same-day EDC payment (owner/manager only).
 * The payment becomes "cancelled" only after Paytm confirms the void. A payment that is
 * still waiting on the machine can't be voided — it is cancelled on the machine itself.
 * Calling again while a void is in flight only re-checks; it never sends a second void.
 */
export async function POST(request: NextRequest, ctx: Ctx) {
  try {
    return await withAuth<Ctx>(["owner", "manager"], async (_req, context, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      const { id, paymentId } = await context.params;
      if (!/^[0-9a-fA-F]{24}$/.test(id) || !/^[0-9a-fA-F]{24}$/.test(paymentId)) return fail("Payment not found", 404);

      const client = getPaytmEdcClient();
      if (!client) return fail("Paytm EDC is not set up on the server", 503);

      try {
        const attempt = await voidEdcPayment({ client, orderId: id, restaurantId: session.restaurantId, paymentId });
        return ok({ attempt, summary: await getPaymentSummary(id, session.restaurantId) });
      } catch (error) {
        if (error instanceof PaymentRuleError) return fail(error.message, error.status);
        throw error;
      }
    })(request, ctx);
  } catch (error) {
    return handleRouteError(error);
  }
}
