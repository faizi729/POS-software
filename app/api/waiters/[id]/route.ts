import { NextRequest } from "next/server";
import { z } from "zod";

import { fail, handleRouteError, ok } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { requireModuleForTenant } from "@/lib/modules";
import { Waiter } from "@/models";

type Ctx = { params: Promise<{ id: string }> };

const patchSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  phone: z.string().max(20).optional().or(z.literal("")),
  isActive: z.boolean().optional()
});

/** Rename / edit / deactivate a waiter. Deactivating keeps historical orders intact. */
export async function PATCH(request: NextRequest, ctx: Ctx) {
  try {
    return withAuth<Ctx>(["owner", "manager"], async (req, context, session) => {
      await requireModuleForTenant(session.restaurantId, "pos");
      await connectToDatabase();
      const { id } = await context.params;

      const parsed = patchSchema.safeParse(await req.json().catch(() => ({})));
      if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid input", 422);

      const set: Record<string, unknown> = {};
      if (parsed.data.name !== undefined) set.name = parsed.data.name.trim();
      if (parsed.data.phone !== undefined) set.phone = parsed.data.phone.trim() || undefined;
      if (parsed.data.isActive !== undefined) set.isActive = parsed.data.isActive;
      if (!Object.keys(set).length) return fail("Nothing to update", 422);

      const updated = await Waiter.findOneAndUpdate(
        { _id: id, restaurantId: session.restaurantId },
        { $set: set },
        { new: true }
      ).lean();

      if (!updated) return fail("Waiter not found", 404);
      return ok({ id: String(updated._id), name: updated.name, isActive: updated.isActive !== false });
    })(request, ctx);
  } catch (error) {
    return handleRouteError(error);
  }
}
