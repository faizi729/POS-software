import { NextRequest } from "next/server";
import { z } from "zod";

import { fail, handleRouteError, ok } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { getClientIp, rateLimit } from "@/lib/middleware/rate-limit";
import { getPaytmEdcClient } from "@/lib/payments/paytm-edc";
import { requireModuleForTenant } from "@/lib/modules";
import { startEdcPayment } from "@/server/services/edc-flow";
import { PaymentRuleError, getPaymentSummary } from "@/server/services/pos-payments";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.object({ amountPaise: z.number().int().positive() });

/** Send (part of) the bill to the Paytm EDC machine. The order is NOT paid by this call. */
export async function POST(request: NextRequest, ctx: Ctx) {
  try {
    return await withAuth<Ctx>(["owner", "manager", "cashier"], async (req, context, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      const { id } = await context.params;
      if (!/^[0-9a-fA-F]{24}$/.test(id)) return fail("Order not found", 404);

      const limited = await rateLimit({
        request: req,
        keyParts: ["edc-start", session.restaurantId, session.userId, getClientIp(req)],
        limit: 10,
        windowMs: 60_000
      });
      if (!limited.ok) return fail("Too many payment attempts — wait a minute", 429);

      const parsed = schema.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) return fail("Enter the amount in whole paise", 422);

      const client = getPaytmEdcClient();
      if (!client) return fail("Paytm EDC is not set up on the server", 503);

      try {
        const attempt = await startEdcPayment({
          client,
          orderId: id,
          restaurantId: session.restaurantId,
          userId: session.userId,
          amountPaise: parsed.data.amountPaise
        });
        return ok({ attempt, summary: await getPaymentSummary(id, session.restaurantId) }, { status: 201 });
      } catch (error) {
        if (error instanceof PaymentRuleError) return fail(error.message, error.status);
        throw error;
      }
    })(request, ctx);
  } catch (error) {
    return handleRouteError(error);
  }
}
