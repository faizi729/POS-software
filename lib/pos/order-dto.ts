/** Shared order shape for the POS client (ids as strings, paise-free rupees). */
export function toOrderDto(order: Record<string, any>) {
  return {
    id: String(order._id),
    orderNumber: order.orderNumber,
    tokenNumber: order.tokenNumber ?? 0,
    channel: order.channel,
    type: order.type,
    status: order.status,
    paymentStatus: order.paymentStatus,
    tableNo: order.tableNo ?? "",
    kotCount: order.kotCount ?? 0,
    complimentaryTotal: order.complimentaryTotal ?? 0,
    ncReason: order.ncReason ?? "",
    discountPercent: order.discountPercent ?? 0,
    discountReason: order.discountReason ?? "",
    items: (order.items ?? []).map((item: Record<string, any>) => ({
      id: String(item._id),
      menuItemId: String(item.menuItemId),
      nameSnapshot: item.nameSnapshot,
      priceSnapshot: item.priceSnapshot,
      quantity: item.quantity,
      notes: item.notes ?? "",
      lineTotal: item.lineTotal,
      kotNumber: item.kotNumber ?? null,
      isComplimentary: Boolean(item.isComplimentary)
    })),
    pricing: order.pricing
  };
}

/** Statuses that can still take new items (running order). */
export function isOpenForItems(status?: string | null, paymentStatus?: string | null): boolean {
  if (status === "completed" || status === "cancelled") return false;
  if (paymentStatus === "paid") return false;
  return true;
}
