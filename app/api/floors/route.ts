import { NextRequest, NextResponse } from "next/server";

import { handleRouteError, ok, fail } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { Floor, Table } from "@/models";

const slugify = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "floor";

/** Floors are their own entity, so a floor can exist before its first table. */
export async function GET(request: NextRequest) {
  try {
    return withAuth<any>(["owner", "manager", "cashier", "staff"], async (_req, _ctx, session) => {
      await connectToDatabase();

      // Self-heal: tables created before floors existed still become real floors.
      const tables = await Table.find({ restaurantId: session.restaurantId }).select("section").lean();
      const sections = Array.from(
        new Set(
          tables
            .map((row) => String(row.section ?? "").trim())
            .filter((name) => name !== "")
        )
      );
      if (sections.length) {
        const existing = await Floor.find({ restaurantId: session.restaurantId }).select("slug").lean();
        const known = new Set(existing.map((row) => row.slug));
        let order = existing.length;
        for (const name of sections) {
          const slug = slugify(name);
          if (known.has(slug)) continue;
          await Floor.updateOne(
            { restaurantId: session.restaurantId, slug },
            { $setOnInsert: { name, slug, sortOrder: order++, isActive: true } },
            { upsert: true }
          ).catch(() => undefined);
        }
      }

      const floors = await Floor.find({ restaurantId: session.restaurantId })
        .sort({ sortOrder: 1, name: 1 })
        .lean();

      const res = ok(
        floors.map((floor) => ({
          id: String(floor._id),
          name: floor.name,
          slug: floor.slug,
          sortOrder: Number(floor.sortOrder ?? 0),
          isActive: Boolean(floor.isActive)
        }))
      );
      (res as NextResponse).headers.set("Cache-Control", "private, no-store, max-age=0");
      return res;
    })(request, {} as any);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    return withAuth<any>(["owner", "manager", "cashier"], async (req, _ctx, session) => {
      await connectToDatabase();
      const body = (await req.json().catch(() => ({}))) as { name?: string };
      const name = String(body.name ?? "").trim();
      if (!name) return fail("Floor name is required", 400);

      const slug = slugify(name);
      const duplicate = await Floor.findOne({ restaurantId: session.restaurantId, slug }).lean();
      if (duplicate) return fail(`Floor "${duplicate.name}" already exists`, 409);

      const count = await Floor.countDocuments({ restaurantId: session.restaurantId });
      const floor = await Floor.create({
        restaurantId: session.restaurantId,
        name,
        slug,
        sortOrder: count,
        isActive: true
      });

      return ok({ id: String(floor._id), name: floor.name, slug: floor.slug, sortOrder: floor.sortOrder }, { status: 201 });
    })(request, {} as any);
  } catch (error) {
    return handleRouteError(error);
  }
}
