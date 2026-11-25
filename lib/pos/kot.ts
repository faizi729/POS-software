const escapeHtml = (value: unknown) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export type KotLine = { name: string; quantity: number; notes?: string | null };

export type KotInput = {
  restaurantName: string;
  orderNumber: string;
  kotNumber: number;
  tableNo?: string | null;
  type?: string | null;
  waiter?: string | null;
  firedAt: string;
  lines: KotLine[];
};

/** 80mm kitchen ticket — invoice-style layout, but no prices or totals. */
export function renderKotHtml(input: KotInput): string {
  const rows = input.lines
    .map(
      (line, index) => `
        <tr>
          <td class="idx">${index + 1}</td>
          <td class="item">
            ${escapeHtml(line.name)}
            ${line.notes ? `<div class="note">${escapeHtml(line.notes)}</div>` : ""}
          </td>
          <td class="qty">${line.quantity}</td>
        </tr>`
    )
    .join("");

  const typeLabel = input.type ? String(input.type).replaceAll("_", " ") : "dine in";

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8"/>
  <title>KOT ${input.kotNumber} - ${escapeHtml(input.orderNumber)}</title>
  <style>
    :root{color-scheme:light}
    *{margin:0;padding:0;box-sizing:border-box}
    body{font-family:'Segoe UI',system-ui,-apple-system,sans-serif;color:#111;padding:20px;background:#fff;display:flex;justify-content:center}
    .invoice{max-width:600px;margin:0 auto;border:1px solid #ddd;border-radius:8px;overflow:hidden}
    .inv-header{background:#1a1a2e;color:#fff;padding:24px 28px}
    .inv-header h1{font-size:22px;margin-bottom:4px}
    .inv-header p{font-size:12px;opacity:.85;letter-spacing:.5px;text-transform:uppercase}
    .inv-meta{display:flex;justify-content:space-between;gap:12px;padding:16px 28px;background:#f8f8fa;border-bottom:1px solid #eee;font-size:13px}
    .inv-meta .col{display:flex;flex-direction:column;gap:4px}
    .inv-meta .label{color:#777;font-size:11px;text-transform:uppercase;letter-spacing:.5px}
    .inv-meta .value{font-weight:600;color:#222;text-transform:capitalize}
    .kot-badge{display:inline-block;background:#1a1a2e;color:#fff;font-weight:800;padding:4px 12px;border-radius:20px;font-size:14px;letter-spacing:.4px}
    .inv-body{padding:20px 28px}
    table{width:100%;border-collapse:collapse;font-size:14px}
    thead th{text-align:left;padding:8px;background:#f4f4f7;font-size:11px;color:#555;text-transform:uppercase;letter-spacing:.4px}
    thead th:first-child{text-align:center;width:40px}
    thead th:last-child{text-align:center;width:50px}
    tbody td{padding:10px 8px;border-bottom:1px solid #eee;vertical-align:top}
    .idx{text-align:center;color:#666}
    .item{font-size:15px;font-weight:600;color:#111}
    .qty{text-align:center;font-size:17px;font-weight:800;color:#111}
    .note{font-weight:400;color:#777;font-size:11px;margin-top:2px;text-transform:none}
    .inv-footer{text-align:center;padding:16px 28px;background:#f8f8fa;border-top:1px solid #eee;font-size:11px;color:#888}
    @media print{
      body{padding:0;display:flex;justify-content:center}
      .invoice{border:none;border-radius:0;max-width:none;width:80mm;margin:0 auto}
      .no-print{display:none!important}
    }
  </style>
</head>
<body>
  <div class="no-print" style="text-align:center;margin-bottom:16px">
    <button onclick="window.print()" style="padding:10px 24px;background:#1a1a2e;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px;font-weight:600">🖨️ Print KOT</button>
  </div>
  <div class="invoice">
    <div class="inv-header">
      <h1>${escapeHtml(input.restaurantName || "Kitchen")}</h1>
      <p>Kitchen Order Ticket</p>
    </div>
    <div class="inv-meta">
      <div class="col">
        <span class="label">KOT No.</span>
        <span class="kot-badge">KOT ${input.kotNumber}</span>
      </div>
      <div class="col">
        <span class="label">Order No.</span>
        <span class="value">${escapeHtml(input.orderNumber)}</span>
      </div>
      <div class="col">
        <span class="label">Table</span>
        <span class="value">${input.tableNo ? `Table ${escapeHtml(input.tableNo)}` : "—"}</span>
      </div>
    </div>
    <div class="inv-meta" style="border-bottom:none;padding-bottom:0">
      <div class="col">
        <span class="label">Waiter</span>
        <span class="value">${input.waiter ? escapeHtml(input.waiter) : "—"}</span>
      </div>
      <div class="col">
        <span class="label">Type</span>
        <span class="value">${escapeHtml(typeLabel)}</span>
      </div>
      <div class="col">
        <span class="label">Fired</span>
        <span class="value" style="text-transform:none">${escapeHtml(input.firedAt)}</span>
      </div>
    </div>
    <div class="inv-body">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Item</th>
            <th>Qty</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
    </div>
    <div class="inv-footer">
      Kitchen copy · no prices · ${escapeHtml(input.firedAt)}
    </div>
  </div>
</body>
</html>`;
}
