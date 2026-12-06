/** Display names for payment methods (stored values stay as-is). */
const LABELS: Record<string, string> = {
  cash: "Cash",
  paytm_edc: "Paytm EDC",
  card: "Card",
  upi: "UPI",
  wallet: "Wallet",
  room: "Room"
};

export function paymentMethodLabel(method: string | null | undefined): string {
  const key = String(method ?? "").trim();
  if (!key) return "—";
  return LABELS[key] ?? key.replaceAll("_", " ");
}

/** Methods offered in report filters (old rows can still be card / UPI / wallet). */
export const REPORT_PAYMENT_METHODS = ["cash", "paytm_edc", "card", "upi", "wallet"] as const;
