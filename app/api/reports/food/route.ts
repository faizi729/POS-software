import { NextRequest } from "next/server";
import { Types } from "mongoose";

import { ok, handleRouteError, fail } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { Order, Payment } from "@/models";

const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

/**
 * Food (item) sales report — same filters as the sales report.
 * Query: start, end (YYYY-MM-DD), method (cash|card|upi|wallet), sort (qty|revenue), dir (asc|desc)
 */
export async function GET(request: NextRequest) {
  try {
    return withAuth<any>(["owner", "manager", "cashier", "staff"], async (req, _ctx, session) => {
      await connectToDatabase();

      const url = new URL(req.url);
      const startParam = url.searchParams.get("start") || "";
      const endParam = url.searchParams.get("end") || "";
      const method = (url.searchParams.get("method") || "").trim();
      const sortKey = url.searchParams.get("sort") === "revenue" ? "revenue" : "qty";
      const dir = url.searchParams.get("dir") === "asc" ? 1 : -1;

      if (!/^\d{4}-\d{2}-\d{2}$/.test(startParam) || !/^\d{4}-\d{2}-\d{2}$/.test(endParam)) {
        return fail("start and end must be YYYY-MM-DD", 422);
      }

      const start = new Date(`${startParam}T00:00:00.000Z`);
      const end = new Date(`${endParam}T23:59:59.999Z`);
      if (!(start <= end)) return fail("End date must be on or after the start date", 422);

      const match: Record<string, unknown> = {
        // aggregate() bypasses Mongoose casting → the tenant id must be an ObjectId.
        restaurantId: new Types.ObjectId(String(session.restaurantId)),
        createdAt: { $gte: start, $lte: end },
        status: { $nin: ["cancelled"] }
      };

      // Optional payment-method filter (parity with the sales report).
      if (method && method !== "all") {
        const orderIds = await Payment.find({
          restaurantId: session.restaurantId,
          method,
          status: "completed"
        }).distinct("orderId");
        if (!orderIds.length) {
          return ok({
            range: { start: startParam, end: endParam },
            method,
            totals: { orders: 0, itemsSold: 0, revenue: 0, foodRevenue: 0, avgPerOrder: 0, categories: 0 },
            categories: [],
            items: []
          });
        }
        match._id = { $in: orderIds };
      }

      const rows = await Order.aggregate([
        { $match: match },
        { $unwind: "$items" },
        {
          $lookup: {
            from: "menuitems",
            localField: "items.menuItemId",
            foreignField: "_id",
            as: "menuItem"
          }
        },
        { $unwind: { path: "$menuItem", preserveNullAndEmptyArrays: true } },
        {
          $lookup: {
            from: "menucategories",
            localField: "menuItem.categoryId",
            foreignField: "_id",
            as: "category"
          }
        },
        { $unwind: { path: "$category", preserveNullAndEmptyArrays: true } },
        {
          $group: {
            _id: {
              name: "$items.nameSnapshot",
              category: { $ifNull: ["$category.name", "Uncategorised"] }
            },
            qty: { $sum: "$items.quantity" },
            revenue: { $sum: { $ifNull: ["$items.lineTotal", 0] } },
            orders: { $addToSet: "$_id" }
          }
        },
        {
          $project: {
            _id: 0,
            name: "$_id.name",
            category: "$_id.category",
            qty: 1,
            revenue: 1,
            orders: { $size: "$orders" }
          }
        }
      ]);

      const totalsAgg = await Order.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            orders: { $sum: 1 },
            itemsSold: { $sum: { $sum: "$items.quantity" } },
            revenue: { $sum: { $ifNull: ["$pricing.grandTotal", 0] } }
          }
        }
      ]);
      const totalsRow = totalsAgg[0] ?? { orders: 0, itemsSold: 0, revenue: 0 };

      const foodRevenue = rows.reduce((sum, row) => sum + Number(row.revenue ?? 0), 0);
      const categoryMap = new Map<string, { name: string; qty: number; revenue: number; items: number }>();
      for (const row of rows) {
        const key = String(row.category ?? "Uncategorised");
        const current = categoryMap.get(key) ?? { name: key, qty: 0, revenue: 0, items: 0 };
        current.qty += Number(row.qty ?? 0);
        current.revenue += Number(row.revenue ?? 0);
        current.items += 1;
        categoryMap.set(key, current);
      }

      const items = rows
        .map((row) => ({
          name: String(row.name ?? ""),
          category: String(row.category ?? "Uncategorised"),
          qty: Number(row.qty ?? 0),
          revenue: round2(row.revenue ?? 0),
          orders: Number(row.orders ?? 0),
          avgPrice: row.qty ? round2(Number(row.revenue ?? 0) / Number(row.qty)) : 0,
          share: foodRevenue ? round2((Number(row.revenue ?? 0) / foodRevenue) * 100) : 0
        }))
        .sort((a, b) => (sortKey === "revenue" ? a.revenue - b.revenue : a.qty - b.qty) * dir);

      const categories = Array.from(categoryMap.values())
        .map((row) => ({
          name: row.name,
          qty: row.qty,
          revenue: round2(row.revenue),
          items: row.items,
          share: foodRevenue ? round2((row.revenue / foodRevenue) * 100) : 0
        }))
        .sort((a, b) => b.revenue - a.revenue);

      const orders = Number(totalsRow.orders ?? 0);
      const revenue = round2(totalsRow.revenue ?? 0);

      return ok({
        range: { start: startParam, end: endParam },
        method: method || "all",
        sort: sortKey,
        dir: dir === 1 ? "asc" : "desc",
        totals: {
          orders,
          itemsSold: Number(totalsRow.itemsSold ?? 0),
          revenue,
          foodRevenue: round2(foodRevenue),
          avgPerOrder: orders ? round2(revenue / orders) : 0,
          categories: categories.length
        },
        categories,
        items
      });
    })(request, {});
  } catch (error) {
    return handleRouteError(error);
  }
}
