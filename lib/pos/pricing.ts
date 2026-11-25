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
