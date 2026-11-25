import { redirect } from "next/navigation";

import { WaiterOrderScreen } from "@/components/pos/waiter-order-screen";
import { requireSession } from "@/lib/auth/guards";
import { connectToDatabase } from "@/lib/db/connect";
import { hasModule } from "@/lib/modules";
import { MenuCategory, MenuItem, Restaurant, Table } from "@/models";

export const dynamic = "force-dynamic";

export default async function WaiterPage() {
  const session = await requireSession();
  await connectToDatabase();

  const restaurant = await Restaurant.findById(session.restaurantId)
    .select("enabledModules settings")
    .lean();
  if (!hasModule(restaurant, "pos")) redirect("/dashboard");

  const [categories, items, tables] = await Promise.all([
    MenuCategory.find({ restaurantId: session.restaurantId, isActive: true })
      .sort({ sortOrder: 1 })
      .select("name")
      .lean(),
    MenuItem.find({ restaurantId: session.restaurantId, isActive: true })
      .select("name price categoryId tags isAvailable")
      .sort({ name: 1 })
      .lean(),
    Table.find({ restaurantId: session.restaurantId }).select("number status").sort({ number: 1 }).lean()
  ]);

  const settings = (restaurant?.settings ?? {}) as Record<string, any>;

  return (
    <main className="section-shell">
      <WaiterOrderScreen
        categories={categories.map((category) => ({ id: String(category._id), name: category.name }))}
        items={items
          .filter((item) => item.isAvailable !== false)
          .map((item) => ({
            id: String(item._id),
            name: item.name,
            price: item.price,
            categoryId: String(item.categoryId),
            tags: item.tags ?? []
          }))}
        tables={tables.map((row) => ({ id: String(row._id), number: row.number, status: row.status }))}
        gstEnabled={Boolean(settings.gstEnabled)}
        gstRatePercent={Number(settings.gstRatePercent ?? 0)}
        taxMode={settings.taxMode === "inclusive" ? "inclusive" : "exclusive"}
      />
    </main>
  );
}
