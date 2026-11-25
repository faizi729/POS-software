import { NextRequest } from "next/server";
import { z } from "zod";

import { fail, handleRouteError, ok } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { auditHotel } from "@/lib/hotel/audit";
import { requireModuleForTenant } from "@/lib/modules";
import { Waiter } from "@/models";

const createSchema = z.object({
  name: z.string().min(1).max(60),
  phone: z.string().max(20).optional().or(z.literal(""))
});

/** Waiters pick-list for the POS (cheap, active only). */
export async function GET(request: NextRequest) {
  try {
    return withAuth<any>(["owner", "manager", "cashier", "staff"], async (_req, _ctx, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      await connectToDatabase();

      const waiters = await Waiter.find({ restaurantId: session.restaurantId, isActive: true })
        .sort({ name: 1 })
        .select("name phone")
        .lean();

      return ok(
        waiters.map((waiter) => ({
          id: String(waiter._id),
          name: waiter.name,
          phone: waiter.phone ?? ""
        }))
      );
    })(request, {});
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    return withAuth<any>(["owner", "manager"], async (req, _ctx, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      await connectToDatabase();

      const parsed = createSchema.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid input", 422);

      const name = parsed.data.name.trim();
      const existing = await Waiter.findOne({ restaurantId: session.restaurantId, name }).select("_id").lean();
      if (existing) return fail("That waiter already exists", 409);

      const waiter = await Waiter.create({
        restaurantId: session.restaurantId,
        name,
        phone: parsed.data.phone?.trim() || undefined,
        createdBy: session.userId
      });

      await auditHotel({
        restaurantId: session.restaurantId,
        actorId: session.userId,
        action: "waiter.create",
        targetType: "waiter",
        targetId: String(waiter._id),
        meta: { name }
      });

      return ok({ id: String(waiter._id), name: waiter.name }, { status: 201 });
    })(request, {});
  } catch (error) {
    return handleRouteError(error);
  }
}
