import { NextRequest, NextResponse } from "next/server";
import { ok, handleRouteError } from "@/lib/api/response";
import { connectToDatabase } from "@/lib/db/connect";
import { ReceiptTemplate } from "@/models";
import { withAuth } from "@/lib/auth/with-auth";

export async function GET(request: NextRequest) {
  return withAuth<any>(["owner", "manager", "cashier", "staff"], async (_req, _ctx, session) => {
    await connectToDatabase();
    const doc = await ReceiptTemplate.findOne({ restaurantId: session.restaurantId })
      .sort({ updatedAt: -1 })
      .lean();
    if (!doc) {
      const missing = ok({ error: "Not found" }, { status: 404 });
      (missing as NextResponse).headers.set("Cache-Control", "no-store, max-age=0");
      return missing;
    }
    const res = ok({
      id: String(doc._id),
      restaurantId: String(doc.restaurantId),
      name: doc.name,
      structured: doc.structured,
      layout: doc.layout,
      updatedAt: doc.updatedAt
    });
    // Templates are edited in Settings — never serve a cached copy to the POS.
    (res as NextResponse).headers.set("Cache-Control", "private, no-store, max-age=0");
    return res;
  })(request, {} as any);
}

