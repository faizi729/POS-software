/**
 * Order pricing (server-side, pure). Complimentary lines are priced at 0 for the
 * bill and tracked separately so revenue reports never include staff meals.
 */
export type PricedLine = {
  quantity: number;
  priceSnapshot: number;
  isComplimentary?: boolean;
};

export type PricedOrder = {
  subtotal: number;
  tax: number;
  serviceCharge: number;
  discount: number;
  grandTotal: number;
  complimentaryTotal: number;
};

const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

export function lineTotalOf(line: PricedLine): number {
  if (line.isComplimentary) return 0;
  return round2(Math.max(0, line.priceSnapshot) * Math.max(0, line.quantity));
}

export function priceOrder(
  lines: PricedLine[],
  options: { gstPercent?: number | null; serviceChargePercent?: number | null; discount?: number | null }
): PricedOrder {
  const subtotal = round2(lines.reduce((sum, line) => sum + lineTotalOf(line), 0));
  const complimentaryTotal = round2(
    lines.reduce(
      (sum, line) =>
        sum + (line.isComplimentary ? Math.max(0, line.priceSnapshot) * Math.max(0, line.quantity) : 0),
      0
    )
  );

  const tax = round2((subtotal * Math.max(0, Number(options.gstPercent) || 0)) / 100);
  const serviceCharge = round2((subtotal * Math.max(0, Number(options.serviceChargePercent) || 0)) / 100);
  const discount = round2(Math.min(Math.max(0, Number(options.discount) || 0), subtotal));

  return {
    subtotal,
    tax,
    serviceCharge,
    discount,
    grandTotal: round2(Math.max(0, subtotal + tax + serviceCharge - discount)),
    complimentaryTotal
  };
}

export type TaxSettings = {
  taxMode?: "inclusive" | "exclusive" | string | null;
  gstEnabled?: boolean | null;
  gstRatePercent?: number | null;
};

export type DiscountInput = {
  /** Flat amount in rupees (used when percent is not set). */
  amount?: number | null;
  /** Percentage of the billable subtotal (wins over amount when > 0). */
  percent?: number | null;
};

/**
 * Bill pricing that matches the POS cart exactly (tax mode aware).
 * NC (complimentary) lines are billed at 0 and reported via complimentaryTotal.
 * Discount is taken off the payable total and can never exceed it.
 */
export function priceBill(lines: PricedLine[], tax: TaxSettings, discount: DiscountInput = {}): PricedOrder {
  const subtotal = round2(lines.reduce((sum, line) => sum + lineTotalOf(line), 0));
  const complimentaryTotal = round2(
    lines.reduce(
      (sum, line) =>
        sum + (line.isComplimentary ? Math.max(0, line.priceSnapshot) * Math.max(0, line.quantity) : 0),
      0
    )
  );

  const rate = tax.gstEnabled === false ? 0 : Math.max(0, Number(tax.gstRatePercent) || 0) / 100;
  const inclusive = tax.taxMode === "inclusive";
  const taxAmount = rate <= 0 ? 0 : inclusive ? round2(subtotal - subtotal / (1 + rate)) : round2(subtotal * rate);
  const payable = inclusive ? subtotal : round2(subtotal + taxAmount);

  const percent = Math.min(100, Math.max(0, Number(discount.percent) || 0));
  const rawDiscount = percent > 0 ? (subtotal * percent) / 100 : Math.max(0, Number(discount.amount) || 0);
  const discountAmount = round2(Math.min(rawDiscount, payable));

  return {
    subtotal,
    tax: taxAmount,
    serviceCharge: 0,
    discount: discountAmount,
    grandTotal: round2(Math.max(0, payable - discountAmount)),
    complimentaryTotal
  };
}

/** Tax settings off a restaurant document (same reading as the POS cart). */
export function taxSettingsFrom(restaurant: Record<string, any> | null | undefined): TaxSettings {
  const settings = (restaurant?.settings ?? {}) as Record<string, any>;
  return {
    taxMode: settings.taxMode ?? "exclusive",
    gstEnabled: Boolean(settings.gstEnabled),
    gstRatePercent: Number(settings.gstRatePercent ?? 0) || 0
  };
}

/**
 * Recomputes a stored order (billable lines only) and keeps NC totals separate.
 * A percent discount follows the new subtotal; a flat one stays put (capped).
 */
export function repriceOrder(order: Record<string, any>, tax: TaxSettings) {
  const priced = priceBill(order.items ?? [], tax, {
    percent: order.discountPercent ?? 0,
    amount: order.pricing?.discount ?? 0
  });
  return {
    pricing: {
      subtotal: priced.subtotal,
      tax: priced.tax,
      serviceCharge: priced.serviceCharge,
      discount: priced.discount,
      grandTotal: priced.grandTotal
    },
    complimentaryTotal: priced.complimentaryTotal
  };
}
