import { redirect } from "next/navigation";

import { WaitersScreen, type WaiterRow } from "@/components/pos/waiters-screen";
import { requireSession } from "@/lib/auth/guards";
import { connectToDatabase } from "@/lib/db/connect";
import { hasModule } from "@/lib/modules";
import { Restaurant, Waiter } from "@/models";

export const dynamic = "force-dynamic";

export default async function WaitersPage() {
  const session = await requireSession();
  await connectToDatabase();

  const restaurant = await Restaurant.findById(session.restaurantId).select("enabledModules").lean();
  if (!hasModule(restaurant, "pos")) redirect("/dashboard");

  const waiters = await Waiter.find({ restaurantId: session.restaurantId }).sort({ name: 1 }).lean();

  const rows: WaiterRow[] = waiters.map((waiter) => ({
    id: String(waiter._id),
    name: waiter.name,
    phone: waiter.phone ?? "",
    isActive: waiter.isActive !== false
  }));

  return (
    <main className="section-shell">
      <WaitersScreen waiters={rows} />
    </main>
  );
}
