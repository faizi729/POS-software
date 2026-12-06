import { NextRequest } from "next/server";
import { z } from "zod";

import { fail, handleRouteError, ok } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { auditHotel } from "@/lib/hotel/audit";
import { toOrderDto } from "@/lib/pos/order-dto";
import { repriceOrder, taxSettingsFrom } from "@/lib/pos/pricing";
import { requireModuleForTenant } from "@/lib/modules";
import { Order, Restaurant } from "@/models";

type Ctx = { params: Promise<{ id: string }> };

const discountSchema = z.object({
  /** "percent" of the billable subtotal, or a "flat" rupee amount. 0 clears the discount. */
  mode: z.enum(["percent", "flat"]),
  value: z.coerce.number().min(0),
  reason: z.string().trim().max(120).optional()
});

/** Set (or clear) the discount on an unpaid bill. The server reprices the whole order. */
export async function PATCH(request: NextRequest, ctx: Ctx) {
  try {
    return withAuth<Ctx>(["owner", "manager", "cashier"], async (req, context, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      await connectToDatabase();
      const { id } = await context.params;

      const parsed = discountSchema.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid input", 422);
      const { mode, value, reason } = parsed.data;
      if (mode === "percent" && value > 100) return fail("Discount can't be more than 100%", 422);

      const order = await Order.findOne({ _id: id, restaurantId: session.restaurantId });
      if (!order) return fail("Order not found", 404);
      if (order.status === "cancelled") return fail("Order is cancelled", 409);
      if (order.paymentStatus === "paid") return fail("This bill is already paid", 409);

      order.discountPercent = mode === "percent" ? value : 0;
      order.discountReason = value > 0 ? reason || undefined : undefined;
      if (order.pricing) order.pricing.discount = mode === "flat" ? value : 0;

      const restaurant = await Restaurant.findById(session.restaurantId).select("settings").lean();
      const priced = repriceOrder(order.toObject(), taxSettingsFrom(restaurant));
      order.pricing = priced.pricing as typeof order.pricing;
      order.complimentaryTotal = priced.complimentaryTotal;
      await order.save();

      await auditHotel({
        restaurantId: session.restaurantId,
        actorId: session.userId,
        action: "order.discount_set",
        targetType: "order",
        targetId: id,
        meta: { mode, value, amount: priced.pricing.discount, reason: reason ?? "" }
      });

      return ok(toOrderDto(order.toObject()));
    })(request, ctx);
  } catch (error) {
    return handleRouteError(error);
  }
}
