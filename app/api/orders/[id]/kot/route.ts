import { NextRequest } from "next/server";

import { fail, handleRouteError, ok } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { auditHotel } from "@/lib/hotel/audit";
import { renderKotHtml } from "@/lib/pos/kot";
import { requireModuleForTenant } from "@/lib/modules";
import { Order, Restaurant } from "@/models";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Fires a kitchen ticket for the lines that have not been sent yet, so adding
 * items to a running order produces "KOT 2" containing only the new dishes.
 */
export async function POST(request: NextRequest, ctx: Ctx) {
  try {
    return withAuth<Ctx>(["owner", "manager", "cashier", "staff"], async (_req, context, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      await connectToDatabase();
      const { id } = await context.params;

      const order = await Order.findOne({ _id: id, restaurantId: session.restaurantId });
      if (!order) return fail("Order not found", 404);
      if (order.status === "cancelled") return fail("Order is cancelled", 409);

      const pending = (order.items ?? []).filter((item) => !item.kotNumber);
      if (!pending.length) return fail("Nothing new to send", 409);

      const kotNumber = (order.kotCount ?? 0) + 1;
      pending.forEach((item) => {
        item.kotNumber = kotNumber;
      });
      order.kotCount = kotNumber;
      await order.save();

      const restaurant = await Restaurant.findById(session.restaurantId).select("name").lean();
      const html = renderKotHtml({
        restaurantName: restaurant?.name ?? "Kitchen",
        orderNumber: order.orderNumber,
        kotNumber,
        tableNo: order.tableNo ?? "",
        waiter: order.waiterName ?? "",
        type: order.type,
        firedAt: new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
        lines: pending.map((item) => ({
          name: item.nameSnapshot,
          quantity: item.quantity,
          notes: item.notes ?? ""
        }))
      });

      await auditHotel({
        restaurantId: session.restaurantId,
        actorId: session.userId,
        action: "order.kot_fired",
        targetType: "order",
        targetId: id,
        meta: { kotNumber, lines: pending.length }
      });

      return ok({
        kotNumber,
        html,
        items: pending.map((item) => ({
          id: String(item._id),
          name: item.nameSnapshot,
          quantity: item.quantity
        }))
      });
    })(request, ctx);
  } catch (error) {
    return handleRouteError(error);
  }
}
