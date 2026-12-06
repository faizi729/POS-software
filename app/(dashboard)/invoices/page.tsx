import { InvoicesPageClient } from "@/components/orders/invoices-page-client";
import { getSession } from "@/lib/auth/get-session";
import { connectToDatabase } from "@/lib/db/connect";
import { Order, Restaurant } from "@/models";

export default async function InvoicesPage() {
  const session = await getSession();
  await connectToDatabase();

  const [restaurant, orders] = await Promise.all([
    Restaurant.findById(session.restaurantId).select("name settings.gstin").lean(),
    Order.find({ restaurantId: session.restaurantId })
      .select("orderNumber tokenNumber status paymentStatus tableNo waiterName customer items pricing complimentaryTotal ncReason discountPercent discountReason createdAt completedAt")
      .sort({ createdAt: -1 })
      .limit(300)
      .lean()
  ]);

  const rows = orders.map((order) => ({
    id: String(order._id),
    orderNumber: order.orderNumber ?? "",
    tokenNumber: Number(order.tokenNumber ?? 0),
    status: String(order.status ?? ""),
    paymentStatus: String(order.paymentStatus ?? ""),
    tableNo: order.tableNo ?? "",
    waiterName: order.waiterName ?? "",
    customer: {
      name: order.customer?.name ?? "",
      phone: order.customer?.phone ?? ""
    },
    itemCount: (order.items ?? []).reduce((sum, item) => sum + Number(item.quantity ?? 0), 0),
    total: Number(order.pricing?.grandTotal ?? 0),
    discount: Number(order.pricing?.discount ?? 0),
    discountPercent: Number(order.discountPercent ?? 0),
    discountReason: order.discountReason ?? "",
    ncValue: Number(order.complimentaryTotal ?? 0),
    ncReason: order.ncReason ?? "",
    // Whole bill went NC: every line is no-charge.
    isFullNc:
      (order.items ?? []).length > 0 && (order.items ?? []).every((item) => Boolean(item.isComplimentary)),
    createdAt: order.createdAt?.toISOString?.() ?? ""
  }));

  return (
    <InvoicesPageClient
      orders={rows}
      restaurantId={session.restaurantId}
      restaurantName={restaurant?.name ?? "Restaurant"}
      gstin={restaurant?.settings?.gstin ?? ""}
    />
  );
}
