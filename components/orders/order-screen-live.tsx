"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check, Clock, Download, Loader2, Search, ShoppingCart } from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { TablePickerModal, type PosTable } from "@/components/pos/TablePickerModal";
import { PaymentDialog, type PaymentSummaryView } from "@/components/pos/payment-dialog";
import { paymentMethodLabel } from "@/lib/pos/payment-labels";
import { TableBoard, type PosTableRow, type TableOrderAction } from "@/components/pos/table-board";
import { formatCurrency } from "@/lib/utils/format";
import { useOrderStore } from "@/store/order-store";
import { AnimatedNumber } from "@/components/utils/animated-number";
import { toast } from "@/lib/toast";
import { motionTokens } from "@/lib/motion";

/** Returns a human-readable relative time string like "2 min ago".
 * Provide nowTs to avoid SSR/client mismatch; when null/undefined, return empty string. */
function timeAgo(dateStr?: string, nowTs?: number | null): string {
  if (!dateStr) return "";
  if (nowTs == null) return "";
  const now = nowTs;
  const then = new Date(dateStr).getTime();
  const diffMs = now - then;
  if (diffMs < 0) return "just now";

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return "just now";

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr${hours > 1 ? "s" : ""} ago`;

  const days = Math.floor(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;

  return new Date(dateStr).toLocaleDateString("en-IN", { day: "2-digit", month: "short" });
}

type OrderMenuItem = {
  id: string;
  categoryId: string;
  name: string;
  price: number;
  tags?: string[];
  isAvailable: boolean;
  pricingMode?: "base" | "variant";
  variants?: Array<{
    id: string;
    itemId: string;
    groupName: string;
    optionName: string;
    variantType: string;
    priceDelta: number;
    absolutePrice?: number;
    isDefault?: boolean;
    sortOrder?: number;
  }>;
  addonGroups?: Array<{
    id: string;
    itemId: string;
    name: string;
    selectionType: string;
    addons: Array<{ id: string; addonGroupId: string; name: string; price: number }>;
  }>;
};

type OrderCategory = {
  id: string;
  name: string;
};

type RecentOrder = {
  id: string;
  orderNumber: string;
  tokenNumber?: number;
  status: string;
  paymentStatus: string;
  tableNo?: string;
  type?: string;
  customer?: { name?: string; phone?: string };
  items?: Array<{
    menuItemId?: string;
    nameSnapshot: string;
    priceSnapshot: number;
    quantity: number;
    notes?: string;
    lineTotal: number;
    /** NC (no charge) line — billed at 0. */
    isComplimentary?: boolean;
  }>;
  pricing?: {
    subtotal: number;
    tax: number;
    serviceCharge: number;
    discount: number;
    grandTotal: number;
  };
  /** Menu value of NC lines (not billed). */
  complimentaryTotal?: number;
  /** Amount sitting on the Paytm machine, not confirmed yet (paise). */
  pendingPaise?: number;
  ncReason?: string;
  discountPercent?: number;
  discountReason?: string;
  /** Successful payments, filled in just before printing (Cash ₹400 + Paytm EDC ₹450). */
  paymentLines?: Array<{ method: string; amountPaise: number; reference?: string; changePaise?: number }>;
  createdAt?: string;
};

/** "Cash ₹400.00 · Paytm EDC ₹450.00 (Ref 1234)" rows for the bill. */
function paymentLinesHtml(order: RecentOrder, rowClass: string) {
  const lines = order.paymentLines ?? [];
  if (!lines.length) return "";
  const rows = lines
    .map((line) => {
      const label = paymentMethodLabel(line.method);
      const ref = line.method === "paytm_edc" && line.reference ? ` (Ref ${escapeHtml(line.reference)})` : "";
      return `<div class="${rowClass}"><span>${escapeHtml(label)}${ref}</span><span>₹${(line.amountPaise / 100).toFixed(2)}</span></div>`;
    })
    .join("");
  const change = lines.reduce((sum, line) => sum + (line.changePaise ?? 0), 0);
  const changeRow = change > 0 ? `<div class="${rowClass}"><span>Change returned</span><span>₹${(change / 100).toFixed(2)}</span></div>` : "";
  return `<div class="${rowClass}" style="margin-top:6px;font-weight:700"><span>Paid by</span><span></span></div>${rows}${changeRow}`;
}

/** Loads the bill's successful payments so the printout shows the breakdown. */
async function withPaymentLines(order: RecentOrder): Promise<RecentOrder> {
  if (!order.id || order.paymentLines) return order;
  try {
    const res = await fetch(`/api/orders/${order.id}/payments`, { cache: "no-store" });
    if (!res.ok) return order;
    const json = await res.json().catch(() => ({}));
    const payments = (json?.data?.payments ?? []) as Array<{
      method: string;
      status: string;
      amountPaise: number;
      reference?: string;
      changePaise?: number;
    }>;
    const paymentLines = payments
      .filter((row) => row.status === "completed")
      .map((row) => ({ method: row.method, amountPaise: row.amountPaise, reference: row.reference, changePaise: row.changePaise }));
    return { ...order, paymentLines };
  } catch {
    return order;
  }
}

const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

const BASE_VARIANT_SENTINEL = "__base__";

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Any auto-print script already inside a rendered receipt.
 * Stripping it first guarantees ONE print job — a cloned template used to carry
 * its own `window.print()` and the caller appended a second one → two copies.
 */
const AUTO_PRINT_SCRIPT_RE = /<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?window\.print\(\)(?:(?!<\/script>)[\s\S])*?<\/script>/gi;

function stripAutoPrint(html: string) {
  return html.replace(AUTO_PRINT_SCRIPT_RE, "");
}

/** Prints exactly once, then closes the window (guard flag beats duplicate listeners). */
function withSingleAutoPrint(html: string) {
  const guard =
    `<script>(function(){if(window.__posAutoPrinted){return;}window.__posAutoPrinted=true;` +
    `function go(){try{window.focus();window.print();}catch(e){}` +
    `setTimeout(function(){try{window.close();}catch(e){}},400);}` +
    `if(document.readyState==="complete"){go();}else{window.addEventListener("load",go);}` +
    `})();</script>`;
  return stripAutoPrint(html).replace("</body>", `${guard}</body>`);
}

function buildBillHtml(params: {
  restaurantName: string;
  orderLabel: string;
  items: Array<{ name: string; quantity: number; price: number; notes?: string }>;
  subtotal: number;
  tax: number;
  total: number;
  discount?: number;
  /** Whole cart is NC (no charge). */
  nc?: boolean;
}) {
  const now = new Date();
  const rows = params.items
    .map((item) => {
      const lineTotal = params.nc ? 0 : item.price * item.quantity;
      return `
        <tr>
          <td class="name">
            <div class="title">${escapeHtml(item.name)}</div>
            ${item.notes ? `<div class="notes">${escapeHtml(item.notes)}</div>` : ""}
          </td>
          <td class="qty">${item.quantity}</td>
          <td class="price">${item.price.toFixed(2)}</td>
          <td class="total">${params.nc ? "NC" : lineTotal.toFixed(2)}</td>
        </tr>
      `;
    })
    .join("");

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Bill</title>
    <style>
      :root { color-scheme: light; }
      body { font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif; margin: 0; padding: 24px; color: #111; display:flex; justify-content:center; }
      .wrap { max-width: 360px; margin: 0 auto; }
      .header { text-align: center; }
      .header h1 { font-size: 18px; margin: 0; }
      .header p { margin: 6px 0 0; font-size: 12px; color: #555; }
      .meta { margin-top: 14px; font-size: 12px; color: #333; display: flex; justify-content: space-between; gap: 12px; }
      .divider { border-top: 1px dashed #bbb; margin: 14px 0; }
      table { width: 100%; border-collapse: collapse; font-size: 12px; }
      th { text-align: left; font-size: 11px; color: #555; padding: 6px 0; border-bottom: 1px solid #eee; }
      td { padding: 8px 0; vertical-align: top; border-bottom: 1px solid #f2f2f2; }
      td.qty, td.price, td.total { text-align: right; white-space: nowrap; }
      .title { font-weight: 600; }
      .notes { margin-top: 2px; color: #666; font-size: 11px; }
      .totals { margin-top: 12px; font-size: 12px; }
      .totals .row { display: flex; justify-content: space-between; padding: 4px 0; }
      .totals .grand { font-weight: 800; font-size: 14px; }
      .footer { text-align: center; margin-top: 16px; font-size: 11px; color: #666; }
      @media print {
        body { padding: 0; display:flex; justify-content:center; }
        .wrap { max-width: none; width: 80mm; margin: 0 auto; }
      }
    </style>
  </head>
  <body>
    <div class="wrap">
      <div class="header">
        <h1>${escapeHtml(params.restaurantName || "Restaurant")}</h1>
        <p>${escapeHtml(params.orderLabel)}</p>
      </div>
      <div class="meta">
        <div>${escapeHtml(now.toLocaleDateString())}</div>
        <div>${escapeHtml(now.toLocaleTimeString())}</div>
      </div>
      <div class="divider"></div>
      <table>
        <thead>
          <tr>
            <th>Item</th>
            <th style="text-align:right;">Qty</th>
            <th style="text-align:right;">Price</th>
            <th style="text-align:right;">Total</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
      <div class="totals">
        <div class="row"><span>Subtotal</span><span>${params.subtotal.toFixed(2)}</span></div>
        <div class="row"><span>Tax</span><span>${params.tax.toFixed(2)}</span></div>
        ${params.discount && params.discount > 0 ? `<div class="row"><span>Discount</span><span>-${params.discount.toFixed(2)}</span></div>` : ""}
        <div class="divider"></div>
        <div class="row grand"><span>Total</span><span>${params.total.toFixed(2)}</span></div>
      </div>
      <div class="footer">Thank you</div>
    </div>
    <script>
      window.focus();
      window.print();
    </script>
  </body>
</html>`;
}

function buildInvoiceHtml(params: {
  restaurantName: string;
  gstin?: string;
  order: RecentOrder;
}) {
  const { order } = params;
  const orderDate = order.createdAt ? new Date(order.createdAt) : new Date();
  const token = order.tokenNumber ?? 0;
  const items = order.items ?? [];
  const pricing = order.pricing ?? { subtotal: 0, tax: 0, serviceCharge: 0, discount: 0, grandTotal: 0 };

  const rows = items
    .map((item, idx) => {
      return `
        <tr>
          <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:center;">${idx + 1}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #eee;">
            ${escapeHtml(item.nameSnapshot)}
            ${item.notes ? `<br/><span style="color:#888;font-size:11px;">${escapeHtml(item.notes)}</span>` : ""}
          </td>
          <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:center;">${item.quantity}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right;">₹${item.priceSnapshot.toFixed(2)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right;">${item.isComplimentary ? "NC" : `₹${item.lineTotal.toFixed(2)}`}</td>
        </tr>`;
    })
    .join("");

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8"/>
  <title>Invoice - ${escapeHtml(order.orderNumber)}</title>
  <style>
    :root{color-scheme:light}
    *{margin:0;padding:0;box-sizing:border-box}
    body{font-family:'Segoe UI',system-ui,-apple-system,sans-serif;color:#111;padding:20px;background:#fff;display:flex;justify-content:center}
    .invoice{max-width:600px;margin:0 auto;border:1px solid #ddd;border-radius:8px;overflow:hidden}
    .inv-header{background:#1a1a2e;color:#fff;padding:24px 28px}
    .inv-header h1{font-size:22px;margin-bottom:4px}
    .inv-header p{font-size:12px;opacity:.85}
    .inv-meta{display:flex;justify-content:space-between;padding:16px 28px;background:#f8f8fa;border-bottom:1px solid #eee;font-size:13px}
    .inv-meta .col{display:flex;flex-direction:column;gap:4px}
    .inv-meta .label{color:#777;font-size:11px;text-transform:uppercase;letter-spacing:.5px}
    .inv-meta .value{font-weight:600;color:#222}
    .inv-body{padding:20px 28px}
    table{width:100%;border-collapse:collapse;font-size:13px}
    thead th{text-align:left;padding:8px;background:#f4f4f7;font-size:11px;color:#555;text-transform:uppercase;letter-spacing:.4px}
    thead th:first-child{text-align:center;width:40px}
    thead th:nth-child(3){text-align:center;width:50px}
    thead th:nth-child(4),thead th:nth-child(5){text-align:right}
    .inv-totals{margin-top:16px;border-top:2px solid #eee;padding-top:12px}
    .inv-totals .row{display:flex;justify-content:space-between;padding:4px 0;font-size:13px}
    .inv-totals .row.grand{font-size:16px;font-weight:800;border-top:2px solid #222;margin-top:8px;padding-top:10px}
    .inv-footer{text-align:center;padding:16px 28px;background:#f8f8fa;border-top:1px solid #eee;font-size:11px;color:#888}
    .token-badge{display:inline-block;background:#e8f5e9;color:#2e7d32;font-weight:700;padding:4px 12px;border-radius:20px;font-size:14px}
    @media print{
      body{padding:0;display:flex;justify-content:center}
      .invoice{border:none;border-radius:0;max-width:none;width:80mm;margin:0 auto}
      .no-print{display:none!important}
    }
  </style>
</head>
<body>
  <div class="no-print" style="text-align:center;margin-bottom:16px">
    <button onclick="window.print()" style="padding:10px 24px;background:#1a1a2e;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px;font-weight:600">🖨️ Print Invoice</button>
  </div>
  <div class="invoice">
    <div class="inv-header">
      <h1>${escapeHtml(params.restaurantName || "Restaurant")}</h1>
      ${params.gstin ? `<p>GSTIN: ${escapeHtml(params.gstin)}</p>` : ""}
      <p>${order.paymentStatus === "paid" ? "Tax Invoice" : "Bill"}</p>
    </div>
    <div class="inv-meta">
      <div class="col">
        <span class="label">Invoice No.</span>
        <span class="value">${escapeHtml(order.orderNumber)}</span>
      </div>
      <div class="col">
        <span class="label">Token</span>
        <span class="token-badge">#${token}</span>
      </div>
      <div class="col">
        <span class="label">Date</span>
        <span class="value">${escapeHtml(orderDate.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }))}</span>
      </div>
      <div class="col">
        <span class="label">Time</span>
        <span class="value">${escapeHtml(orderDate.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }))}</span>
      </div>
    </div>
    <div class="inv-meta" style="border-bottom:none;padding-bottom:0">
      <div class="col">
        <span class="label">Type</span>
        <span class="value" style="text-transform:capitalize">${(order.type ?? "dine_in").replaceAll("_", " ")}${order.tableNo ? ` • Table ${escapeHtml(order.tableNo)}` : ""}</span>
      </div>
      <div class="col">
        <span class="label">Customer</span>
        <span class="value">${escapeHtml(order.customer?.name || "Walk-in")}</span>
      </div>
      <div class="col">
        <span class="label">Payment</span>
        <span class="value" style="text-transform:capitalize">${escapeHtml(order.paymentStatus)}</span>
      </div>
    </div>
    <div class="inv-body">
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Item</th>
            <th>Qty</th>
            <th>Price</th>
            <th>Total</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
      <div class="inv-totals">
        <div class="row"><span>Subtotal</span><span>₹${pricing.subtotal.toFixed(2)}</span></div>
        ${pricing.tax > 0 ? `<div class="row"><span>Tax (GST)</span><span>₹${pricing.tax.toFixed(2)}</span></div>` : ""}
        ${pricing.serviceCharge > 0 ? `<div class="row"><span>Service Charge</span><span>₹${pricing.serviceCharge.toFixed(2)}</span></div>` : ""}
        ${pricing.discount > 0 ? `<div class="row"><span>Discount${order.discountPercent ? ` (${order.discountPercent}%)` : ""}</span><span>-₹${pricing.discount.toFixed(2)}</span></div>` : ""}
        ${(order.complimentaryTotal ?? 0) > 0 ? `<div class="row" style="color:#777"><span>NC items (not charged)${order.ncReason ? ` · ${escapeHtml(order.ncReason)}` : ""}</span><span>₹${(order.complimentaryTotal ?? 0).toFixed(2)}</span></div>` : ""}
        <div class="row grand"><span>Grand Total</span><span>₹${pricing.grandTotal.toFixed(2)}</span></div>
        ${paymentLinesHtml(order, "row")}
      </div>
    </div>
    <div class="inv-footer">
      Thank you for your visit! This is a computer-generated invoice.
    </div>
  </div>
</body>
</html>`;
}

async function fetchRestaurantReceiptTemplate(restaurantId?: string) {
  if (!restaurantId) return null;
  try {
    const res = await fetch(`/api/bill/clone/by-restaurant?restaurantId=${encodeURIComponent(restaurantId)}`, {
      method: "GET",
      headers: { "Content-Type": "application/json" },
      cache: "no-store"
    });
    const payload = (await res.json()) as { success: boolean; data?: any };
    if (!res.ok || !payload?.success) return null;
    return payload.data ?? null;
  } catch {
    return null;
  }
}

function renderClonedReceiptHtml(params: {
  layout: any;
  order: RecentOrder;
  restaurantName: string;
  templateName?: string;
  centerAlignAll?: boolean;
}) {
  try {
    const { layout, order, restaurantName, templateName, centerAlignAll = true } = params;
    const items = order.items ?? [];
    const pricing =
      order.pricing ?? { subtotal: 0, tax: 0, serviceCharge: 0, discount: 0, grandTotal: 0 };
    const sections: any[] = Array.isArray(layout?.sections) ? layout.sections : [];

    // Build table using layout columns (align + headers) but inject live rows
    const tableSection = sections.find((s) => s?.type === "table");
    const columns: Array<{ key: "name" | "qty" | "price" | "total"; align: "left" | "right" }> =
      Array.isArray(tableSection?.columns)
        ? tableSection.columns.map((c: any) => ({
            key: c.key,
            align: c.align === "right" ? "right" : "left"
          }))
        : [
            { key: "name", align: "left" },
            { key: "qty", align: "right" },
            { key: "price", align: "right" },
            { key: "total", align: "right" }
          ];

    const headerRow = `
      <tr>
        <th style="text-align:${columns[0].align}">Item</th>
        <th style="text-align:${columns[1].align}">Qty</th>
        <th style="text-align:${columns[2].align}">Price</th>
        <th style="text-align:${columns[3].align}">Total</th>
      </tr>`;

    const tableHtml = `
      <div class="section table">
        <table>
          <thead>${headerRow}</thead>
          <tbody>
            ${items
              .map(
                (it) => `<tr>
                  <td style="text-align:${columns[0].align}">${escapeHtml(it.nameSnapshot)}</td>
                  <td style="text-align:${columns[1].align}">${it.quantity}</td>
                  <td style="text-align:${columns[2].align}">₹${it.priceSnapshot.toFixed(2)}</td>
                  <td style="text-align:${columns[3].align}">${it.isComplimentary ? "NC" : `₹${it.lineTotal.toFixed(2)}`}</td>
                </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>`;

    const headerSection = sections.find((s) => s?.type === "header");
    const footerSection = sections.find((s) => s?.type === "footer");

    function sectionAlign(
      cls: string,
      alignment: "left" | "center" | "right" | undefined,
      lines: string[] = []
    ) {
      const align = centerAlignAll
        ? "center"
        : alignment === "center"
          ? "center"
          : alignment === "right"
            ? "right"
            : "left";
      return `<div class="section ${cls}" style="text-align:${align}">${lines
        .map((l) => formatStyledLine(escapeHtml(l)))
        .join("")}</div>`;
    }

    // Replace Date/Bill No in header with live values (avoid copying OCR'ed ones)
    const dateLineRegex = /\bdate\b/i;
    const billNoRegex = /\bbill\s*no\b/i;
    const now = new Date();
    const dateStr = now.toLocaleDateString("en-IN", { day: "2-digit", month: "2-digit", year: "2-digit" });
    const timeStr = now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
    const billNo = order.orderNumber ?? "";

    const trimmedName = restaurantName.trim();
    const savedName = (templateName ?? "").trim();
    // The template was cloned from an old sample bill — its name must not override the live one.
    const savedNamePattern =
      savedName && savedName.toLowerCase() !== trimmedName.toLowerCase()
        ? new RegExp(savedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")
        : null;

    // OCR'ed templates carry stale order state ("PAID", "CASH", "CHANGE"…) in the header.
    // That is transaction data, not branding — never print it from the template.
    const staleStatusLine = /^(paid|unpaid|partial|refunded|cash|card|upi|wallet|change|balance|due|payment)\s*:?\s*$/i;

    const mappedHeaderLines =
      headerSection?.lines
        ?.map((line: string) => {
          if (dateLineRegex.test(line)) return `Date: ${dateStr}`;
          if (billNoRegex.test(line)) return billNo ? `Bill No. : ${billNo}` : "";
          return savedNamePattern ? line.replace(savedNamePattern, trimmedName) : line;
        })
        .filter((l: string) => l !== "" && !staleStatusLine.test(l.trim())) ?? [];

    // The restaurant name must always print. If the saved layout never mentions it
    // (or has no header lines), prepend it so branding edits show up on the receipt.
    const headerMentionsName =
      trimmedName.length > 0 &&
      mappedHeaderLines.some((line: string) => line.toLowerCase().includes(trimmedName.toLowerCase()));

    const processedHeaderLines =
      !trimmedName || headerMentionsName
        ? mappedHeaderLines
        : [`[big]${trimmedName}[/big]`, ...mappedHeaderLines];

    const headerHtml = sectionAlign(
      "header",
      headerSection?.alignment ?? "center",
      processedHeaderLines
    );

    const totalsHtml = `
      <div class="section totals" style="text-align:${centerAlignAll ? "center" : "right"}">
        <div class="row"><span>Subtotal</span><span>₹${pricing.subtotal.toFixed(2)}</span></div>
        ${pricing.tax > 0 ? `<div class="row"><span>Tax (GST)</span><span>₹${pricing.tax.toFixed(2)}</span></div>` : ""}
        ${pricing.serviceCharge > 0 ? `<div class="row"><span>Service Charge</span><span>₹${pricing.serviceCharge.toFixed(2)}</span></div>` : ""}
        ${pricing.discount > 0 ? `<div class="row"><span>Discount${order.discountPercent ? ` (${order.discountPercent}%)` : ""}</span><span>-₹${pricing.discount.toFixed(2)}</span></div>` : ""}
        ${(order.complimentaryTotal ?? 0) > 0 ? `<div class="row"><span>NC (not charged)</span><span>₹${(order.complimentaryTotal ?? 0).toFixed(2)}</span></div>` : ""}
        <div class="row"><span>Total</span><span>₹${pricing.grandTotal.toFixed(2)}</span></div>
        ${paymentLinesHtml(order, "row")}
      </div>`;

    const footerHtml = footerSection
      ? sectionAlign("footer", footerSection.alignment, footerSection.lines)
      : "";

    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Receipt</title>
    <style>
      :root { color-scheme: light; }
      body { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace; margin: 0; padding: 18px; color: #111; display:flex; justify-content:center; }
      .wrap { width: 80mm; margin: 0 auto; }
      .line { white-space: pre-wrap; }
      .line.rule { border-top: 1px dashed #bbb; margin: 6px 0; height: 0; }
      .small { font-size: 11px; }
      .big { font-size: 14px; font-weight: 700; }
      .section { margin: 10px 0; }
      table { width: 100%; border-collapse: collapse; font-size: 12px; }
      th { font-size: 11px; color: #555; border-bottom: 1px solid #eee; padding-bottom: 6px; }
      td { padding: 6px 0; border-bottom: 1px solid #f2f2f2; vertical-align: top; }
      .totals .row { display: flex; justify-content: space-between; padding: 4px 0; }
      .totals .row:last-child { font-weight: 800; }
      @media print { body { padding: 0; display:flex; justify-content:center; } .wrap { margin: 0 auto !important; } }
    </style>
  </head>
  <body>
    <div class="wrap">
      ${headerHtml}
      ${tableHtml}
      ${totalsHtml}
      ${footerHtml}
    </div>
  </body>
</html>`;
  } catch {
    return "";
  }
}

function formatStyledLine(escaped: string) {
  if (/^\[hr\]$/i.test(escaped)) return `<div class="line rule"></div>`;
  const content = formatStyledInline(escaped.replaceAll(/\[br\]/gi, "<br/>"));
  return `<div class="line">${content}</div>`;
}
function formatStyledInline(escaped: string) {
  return escaped
    .replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>")
    .replace(/_([^_]+)_/g, "<em>$1</em>")
    .replace(/__([^_]+)__/g, "<u>$1</u>")
    .replace(/\[small\]([^[]+)\[\/small\]/gi, '<span class="small">$1</span>')
    .replace(/\[big\]([^[]+)\[\/big\]/gi, '<span class="big">$1</span>');
}

export async function printInvoice(inputOrder: RecentOrder, restaurantName: string, gstin?: string, restaurantId?: string) {
  const order = await withPaymentLines(inputOrder);
  // Try restaurant-specific cloned receipt first
  let html: string | null = null;
  try {
    const template = await fetchRestaurantReceiptTemplate(restaurantId);
    if (template?.layout) {
      html = renderClonedReceiptHtml({
        layout: template.layout,
        order,
        restaurantName,
        templateName: template?.structured?.restaurant_name,
        centerAlignAll: true
      });
      if (!html) throw new Error("template-render-failed");
    } else {
      html = buildInvoiceHtml({ restaurantName, gstin, order });
    }
  } catch {
    html = buildInvoiceHtml({ restaurantName, gstin, order });
  }

  const autoPrintHtml = withSingleAutoPrint(html);

  const w = window.open("", "_blank", "noopener,width=760,height=900");
  if (w) {
    w.document.open();
    w.document.write(autoPrintHtml);
    w.document.close();
    return;
  }
  // Popup blocked: print via hidden iframe
  const iframe = document.createElement("iframe");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  document.body.appendChild(iframe);
  const doc = iframe.contentWindow?.document;
  if (!doc) {
    iframe.remove();
    return;
  }
  doc.open();
  doc.write(autoPrintHtml);
  doc.close();
  const cw = iframe.contentWindow;
  if (!cw) {
    iframe.remove();
    return;
  }
  cw.focus();
  // No manual print here: autoPrintHtml carries exactly one guarded print script.
  setTimeout(() => iframe.remove(), 2000);
}

export function OrderScreenLive({
  menuCatalog,
  categories,
  orders,
  restaurant,
  initialTableNo
}: {
  menuCatalog: OrderMenuItem[];
  categories: OrderCategory[];
  orders: RecentOrder[];
  restaurant: {
    id?: string;
    name?: string;
    settings?: {
      taxMode: "inclusive" | "exclusive";
      gstEnabled: boolean;
      gstRatePercent: number;
      gstin?: string;
    };
  } | null;
  /** Set by the /orders/table/[number] route — opens straight into that table's bill. */
  initialTableNo?: string;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [liveOrders, setLiveOrders] = useState<RecentOrder[]>(orders);
  const [nowTs, setNowTs] = useState<number | null>(null);
  const [activeCategory, setActiveCategory] = useState("All");
  const [query, setQuery] = useState("");
  const [lastAddedKey, setLastAddedKey] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [itemsPageSize, setItemsPageSize] = useState<10 | 20 | 50>(10);
  const [itemsPage, setItemsPage] = useState(1);
  const [tableNo, setTableNo] = useState(initialTableNo ?? "");
  // Table view starts with the orders rail closed; the biller can open it any time.
  const [ordersRailOpen, setOrdersRailOpen] = useState(!initialTableNo);

  // Remember whether the biller keeps the "Orders" rail visible.
  useEffect(() => {
    if (initialTableNo) return; // table view always opens compact
    try {
      setOrdersRailOpen(window.localStorage.getItem("pos.ordersRail") !== "0");
    } catch {
      // storage blocked: default open
    }
  }, [initialTableNo]);

  useEffect(() => {
    try {
      window.localStorage.setItem("pos.ordersRail", ordersRailOpen ? "1" : "0");
    } catch {
      // storage blocked
    }
  }, [ordersRailOpen]);

  // Route-based flow: /orders/table/[number] → resolve the table id for occupancy updates.
  useEffect(() => {
    if (!initialTableNo) return;
    let cancelled = false;

    // Opening a table gives the floor + menu the full width: collapse the sidebar and rail.
    setOrdersRailOpen(false);
    try {
      window.localStorage.setItem("pos.ordersRail", "0");
      window.dispatchEvent(new CustomEvent("pos:sidebar", { detail: { collapsed: true } }));
    } catch {
      // storage/events blocked: layout stays as-is
    }

    (async () => {
      try {
        const res = await fetch("/api/tables", { cache: "no-store" });
        if (!res.ok) return;
        const payload = (await res.json().catch(() => ({}))) as {
          data?: Array<{
            id: string;
            number: string;
            currentOrderId?: { id: string; orderNumber: string } | null;
          }>;
        };
        const wanted = initialTableNo.trim().toLowerCase();
        const match = (payload.data ?? []).find(
          (row) => String(row.number ?? "").trim().toLowerCase() === wanted
        );
        if (cancelled || !match) return;
        setSelectedTableId(match.id);

        // The table is occupied → make sure its open bill is loaded even when it is
        // older than the orders list we rendered with (or stored with a different table label).
        const linked = match.currentOrderId;
        if (linked?.id && !cancelled) {
          const detailRes = await fetch(`/api/orders/${linked.id}`, { cache: "no-store" });
          const detailJson = (await detailRes.json().catch(() => ({}))) as { data?: RecentOrder };
          const detail = detailJson.data;
          if (detail && !cancelled) {
            setLiveOrders((current) =>
              current.some((row) => row.id === detail.id) ? current : [detail, ...current]
            );
          }
        }
      } catch {
        // non-blocking — the server still occupies the table when the order is created
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialTableNo]);
  const [selectedTableId, setSelectedTableId] = useState<string | null>(null);
  const [tablePickerOpen, setTablePickerOpen] = useState(false);
  const [orderType, setOrderType] = useState<"dine_in" | "takeaway">("dine_in");
  /** "" = not chosen yet (never preselected); cash / upi / card = paid at the counter now; "room" = guest folio. */
  const [paymentMethod, setPaymentMethod] = useState<"" | "cash" | "upi" | "card" | "split" | "room">("");
  /** Order summary opened from a table card on the floor. */
  const [summaryView, setSummaryView] = useState<{
    order: RecentOrder;
    tableNo: string;
    paidPaise: number;
    remainingPaise: number;
  } | null>(null);
  const [tableActionBusy, setTableActionBusy] = useState<string | null>(null);
  /** Bill open in the Settle (payment) window. */
  const [settleOrderId, setSettleOrderId] = useState<string | null>(null);
  /** Settle opened straight from checkout → free the table / leave the table route once paid. */
  const [settleFromCheckout, setSettleFromCheckout] = useState(false);
  /** Settle window opens straight on Split when the cashier picked Split at checkout. */
  const [settleInitialMethod, setSettleInitialMethod] = useState<"split" | undefined>(undefined);
  const [roomChargeNumber, setRoomChargeNumber] = useState("");
  const [roomChargeId, setRoomChargeId] = useState("");
  const [inhouseRooms, setInhouseRooms] = useState<
    Array<{ roomId: string; number: string; guestName: string; reservationId: string }>
  >([]);

  // Charge-to-room only offers rooms with an in-house guest (checked-in reservations).
  useEffect(() => {
    if (paymentMethod !== "room") return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/hotel/inhouse-rooms", { cache: "no-store" });
        if (!res.ok) return;
        const payload = (await res.json().catch(() => ({}))) as {
          data?: Array<{ roomId: string; number: string; guestName: string; reservationId: string }>;
        };
        if (!cancelled) setInhouseRooms(payload.data ?? []);
      } catch {
        // non-blocking: the select simply stays empty
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [paymentMethod]);
  const [checkoutPaymentStatus, setCheckoutPaymentStatus] = useState<"paid" | "unpaid">("paid");
  const [checkoutProcessing, setCheckoutProcessing] = useState(false);
  const [printBillLoading, setPrintBillLoading] = useState(false);
  const [orderSearch, setOrderSearch] = useState("");
  const [orderStatusFilter, setOrderStatusFilter] = useState<string>("all");
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [editingTableNo, setEditingTableNo] = useState("");
  const [editingOrderType, setEditingOrderType] = useState<"dine_in" | "takeaway">("dine_in");
  const [editingStatus, setEditingStatus] = useState("draft");
  const [editingPaymentStatus, setEditingPaymentStatus] = useState("unpaid");
  const [editingPaymentMethod, setEditingPaymentMethod] = useState("");
  const [editingPaymentStatusOriginal, setEditingPaymentStatusOriginal] = useState("unpaid");
  const [editingWaiterId, setEditingWaiterId] = useState("");
  const [editingWaiterName, setEditingWaiterName] = useState("");
  const [editingCustomerName, setEditingCustomerName] = useState("");
  const [editingCustomerPhone, setEditingCustomerPhone] = useState("");
  const [editingItems, setEditingItems] = useState<
    Array<{
      menuItemId: string;
      nameSnapshot: string;
      priceSnapshot: number;
      quantity: number;
      notes?: string;
      lineTotal: number;
      isComplimentary?: boolean;
    }>
  >([]);
  /** Percent discount loaded with the order (kept unless the amount is edited). */
  const [editingDiscountPercent, setEditingDiscountPercent] = useState(0);
  const [editingDiscountOriginal, setEditingDiscountOriginal] = useState(0);
  const [editingPricingBase, setEditingPricingBase] = useState({
    tax: 0,
    serviceCharge: 0,
    discount: 0
  });
  const ordersFetchInFlightRef = useRef(false);
  // Defer "now" to client after mount to avoid SSR hydration mismatch
  useEffect(() => {
    setNowTs(Date.now());
    const id = setInterval(() => setNowTs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const { items, addItem, incrementItem, decrementItem, subtotal, tax, total, reset, setTaxConfig } =
    useOrderStore();
  function restoreCartItem(entry: (typeof items)[number], qty: number) {
    const base = {
      key: entry.key,
      menuItemId: entry.menuItemId,
      variantId: entry.variantId,
      name: entry.name,
      price: entry.price,
      notes: entry.notes ?? "",
      tags: entry.tags ?? []
    };
    for (let i = 0; i < Math.max(1, qty); i += 1) {
      addItem(base);
    }
  }
  const [cartPulse, setCartPulse] = useState(0);
  /** NC (no charge): every line in this cart is billed at 0 and reported as NC. */
  const [staffMeal, setStaffMeal] = useState(false);
  const [ncReason, setNcReason] = useState("");
  const [discountMode, setDiscountMode] = useState<"flat" | "percent">("flat");
  const [discountValue, setDiscountValue] = useState("");
  const [discountReason, setDiscountReason] = useState("");
  const [discountApplying, setDiscountApplying] = useState(false);
  const [kotLoading, setKotLoading] = useState(false);
  const [waiters, setWaiters] = useState<Array<{ id: string; name: string }>>([]);
  const [waiterId, setWaiterId] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const prevCartSigRef = useRef<string>("");
  const [selectedCartKey, setSelectedCartKey] = useState<string | null>(null);

  // Pulse the cart on any cart change (add/remove/qty)
  useEffect(() => {
    const sig = items.map((i) => `${i.key}:${i.quantity}`).join("|");
    if (prevCartSigRef.current !== "" && sig !== prevCartSigRef.current) {
      setCartPulse((v) => v + 1);
    }
    prevCartSigRef.current = sig;
  }, [items, prevCartSigRef]);

  // Tick every 30s so relative times stay fresh
  const [, setTick] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => setTick((v) => v + 1), 30_000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    const settings = restaurant?.settings;
    if (!settings) return;
    setTaxConfig({
      taxMode: settings.taxMode ?? "exclusive",
      gstEnabled: Boolean(settings.gstEnabled),
      gstRatePercent: Number(settings.gstRatePercent ?? 0)
    });
  }, [restaurant?.settings, setTaxConfig]);

  /**
   * Waiters: the phone is shared between waiters during a shift, so the last
   * waiter selected on this device stays selected until someone changes it.
   */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/waiters", { cache: "no-store" });
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        const list = (json?.data ?? []) as Array<{ id: string; name: string }>;
        if (cancelled) return;
        setWaiters(list);
        const stored = typeof window !== "undefined" ? window.localStorage.getItem("pos.waiterId") : null;
        const remembered = stored && list.some((waiter) => waiter.id === stored) ? stored : "";
        setWaiterId((current) => current || remembered);
      } catch {
        // non-blocking: POS still works without waiters
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !waiterId) return;
    window.localStorage.setItem("pos.waiterId", waiterId);
  }, [waiterId]);
  // ── Live updates: poll orders so KDS status changes reflect here ──
  useEffect(() => {
    let cancelled = false;
    async function fetchOrders() {
      if (ordersFetchInFlightRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      ordersFetchInFlightRef.current = true;
      try {
        const res = await fetch("/api/orders", { cache: "no-store" });
        if (!res.ok) return;
        const json = await res.json();
        if (!cancelled && json?.data?.orders) {
          setLiveOrders(json.data.orders as RecentOrder[]);
        }
      } catch {
        // ignore transient errors
      } finally {
        ordersFetchInFlightRef.current = false;
      }
    }
    fetchOrders();
    const interval = setInterval(fetchOrders, 10000);
    const onFocus = () => fetchOrders();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void fetchOrders();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      clearInterval(interval);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);


  const [variantModalOpen, setVariantModalOpen] = useState(false);
  const [variantTargetItem, setVariantTargetItem] = useState<OrderMenuItem | null>(null);
  const [selectedVariantId, setSelectedVariantId] = useState<string>("");

  const filteredItems = useMemo(() => {
    return menuCatalog.filter((item) => {
      const categoryName = categories.find((category) => category.id === item.categoryId)?.name;
      const matchesCategory = activeCategory === "All" || categoryName === activeCategory;
      const matchesQuery = item.name.toLowerCase().includes(query.toLowerCase());

      return item.isAvailable && matchesCategory && matchesQuery;
    });
  }, [activeCategory, categories, menuCatalog, query]);

  const categoryNameById = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);

  /** Tabs + per-category counts, computed once instead of inside the render loop. */
  const categoryTabs = useMemo(() => {
    const names = Array.from(
      new Set(
        categories
          .map((category) => category.name)
          .filter((name) => typeof name === "string" && name.trim() !== "")
      )
    );
    return ["All", ...names];
  }, [categories]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of menuCatalog) {
      const name = categoryNameById.get(item.categoryId) ?? "";
      if (!name) continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  }, [menuCatalog, categoryNameById]);

  const isAllCategory = activeCategory === "All";

  // reset paging when the relevant filters change (only matters for All)
  useEffect(() => {
    if (!isAllCategory) return;
    setItemsPage(1);
  }, [isAllCategory, itemsPageSize, query]);

  const itemsTotal = filteredItems.length;
  const itemsTotalPages = isAllCategory ? Math.max(1, Math.ceil(itemsTotal / itemsPageSize)) : 1;
  const itemsPageSafe = isAllCategory ? Math.min(itemsPage, itemsTotalPages) : 1;
  const itemsStartIndex = (itemsPageSafe - 1) * itemsPageSize;
  const visibleItems = useMemo(() => {
    if (!isAllCategory) return filteredItems;
    return filteredItems.slice(itemsStartIndex, itemsStartIndex + itemsPageSize);
  }, [filteredItems, isAllCategory, itemsPageSize, itemsStartIndex]);

  // Power-user shortcuts (POS)
  useEffect(() => {
    function isTypingTarget(target: EventTarget | null) {
      const el = target as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName?.toLowerCase();
      return tag === "input" || tag === "textarea" || (el as any).isContentEditable;
    }

    function onKeyDown(e: KeyboardEvent) {
      if (checkoutProcessing || printBillLoading) return;

      // "/" -> focus menu search
      if (e.key === "/" && !isTypingTarget(e.target)) {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }

      // Ctrl/Cmd + Enter -> checkout
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void placeOrderAndPayment();
        return;
      }

      // Enter -> add first visible item (when not typing)
      if (e.key === "Enter" && !isTypingTarget(e.target)) {
        if (visibleItems[0]) {
          e.preventDefault();
          const first = visibleItems[0];
          if (first.variants?.length) openVariantChooser(first);
          else {
            setLastAddedKey(first.id);
            addItem({
        key: first.id,
        menuItemId: first.id,
        name: first.name,
        price: first.price,
        notes: "",
        tags: first.tags ?? []
      });
            toast.success("Added to cart", { message: first.name, durationMs: 2200 });
          }
        }
        return;
      }

      // +/- -> adjust quantity for selected cart item
      if ((e.key === "+" || e.key === "=" || e.key === "-") && !isTypingTarget(e.target)) {
        if (!selectedCartKey) return;
        e.preventDefault();
        if (e.key === "-") decrementItem(selectedCartKey);
        else incrementItem(selectedCartKey);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    addItem,
    checkoutProcessing,
    decrementItem,
    incrementItem,
    placeOrderAndPayment,
    printBillLoading,
    selectedCartKey,
    visibleItems
  ]);

  // Indicate which items are already in the cart
  const itemsInCart = useMemo(() => {
    const set = new Set<string>();
    for (const entry of items) {
      if (entry.menuItemId) set.add(entry.menuItemId);
    }
    return set;
  }, [items]);

  function getEffectivePrice(item: OrderMenuItem, variantId?: string) {
    if (!variantId || !item.variants?.length) {
      return item.price;
    }
    const variant = item.variants.find((entry) => entry.id === variantId);
    if (!variant) {
      return item.price;
    }
    if (typeof variant.absolutePrice === "number") {
      return variant.absolutePrice;
    }
    // Our builder UI captures "variant price" (absolute) more often than "price delta".
    // If the item is in variant pricing mode, treat priceDelta as absolutePrice when absolutePrice isn't provided.
    if (item.pricingMode === "variant") {
      return typeof variant.priceDelta === "number" && variant.priceDelta > 0 ? variant.priceDelta : item.price;
    }
    return item.price + (variant.priceDelta ?? 0);
  }

  function openVariantChooser(item: OrderMenuItem) {
    const variants = (item.variants ?? []).filter((entry) => entry);
    if (variants.length === 0) {
      setLastAddedKey(item.id);
      addItem({
        key: item.id,
        menuItemId: item.id,
        name: item.name,
        price: item.price,
        notes: "",
        tags: item.tags ?? []
      });
      toast.success("Added to cart", { message: item.name, durationMs: 2200 });
      return;
    }

    const defaultVariant =
      variants.find((entry) => entry.isDefault) ?? variants.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))[0];

    setVariantTargetItem(item);
    setSelectedVariantId(defaultVariant?.id ?? BASE_VARIANT_SENTINEL);
    setVariantModalOpen(true);
  }

  function confirmVariantSelection() {
    if (!variantTargetItem) {
      setVariantModalOpen(false);
      return;
    }
    const isBaseSelection = selectedVariantId === BASE_VARIANT_SENTINEL;
    const variant = isBaseSelection
      ? undefined
      : variantTargetItem.variants?.find((entry) => entry.id === selectedVariantId);
    const effectivePrice = isBaseSelection
      ? variantTargetItem.price
      : getEffectivePrice(variantTargetItem, selectedVariantId);
    const displayName = variant ? `${variantTargetItem.name} (${variant.optionName})` : variantTargetItem.name;
    const notes = variant ? `Variant: ${variant.groupName} - ${variant.optionName}` : "";
    const key = variant ? `${variantTargetItem.id}::${variant.id}` : variantTargetItem.id;

    addItem({
      key,
      menuItemId: variantTargetItem.id,
      variantId: variant?.id,
      name: displayName,
      price: effectivePrice,
      notes,
      tags: variantTargetItem.tags ?? []
    });
    setLastAddedKey(key);
    toast.success("Added to cart", { message: displayName, durationMs: 2200 });

    setVariantModalOpen(false);
    setVariantTargetItem(null);
    setSelectedVariantId("");
  }

  async function printBill() {
    if (items.length === 0) {
      return;
    }
    setPrintBillLoading(true);
    try {
    const orderLabel =
      orderType === "dine_in" ? `Walk-in • Table ${tableNo}` : "Walk-in • Takeaway";

    // Try to use saved restaurant receipt template for the cart as well
    let html: string;
    try {
      const template = await fetchRestaurantReceiptTemplate((restaurant as any)?.id || (restaurant as any)?._id);
      if (template?.layout) {
        const pseudoOrder: RecentOrder = {
          id: "cart-preview",
          orderNumber: "CART",
          status: "draft",
          paymentStatus: checkoutPaymentStatus,
          type: orderType,
          tableNo,
          items: items.map((item) => ({
            nameSnapshot: item.name,
            priceSnapshot: item.price,
            quantity: item.quantity,
            notes: item.notes,
            lineTotal: staffMeal ? 0 : item.price * item.quantity,
            isComplimentary: staffMeal
          })),
          pricing: {
            subtotal: cartSubtotal,
            tax: cartTax,
            serviceCharge: 0,
            discount: cartDiscount,
            grandTotal: cartPayable
          },
          complimentaryTotal: cartNcValue,
          discountPercent: discountMode === "percent" && cartDiscount > 0 ? discountInput : 0,
          createdAt: new Date().toISOString()
        };
        html = renderClonedReceiptHtml({
          layout: template.layout,
          order: pseudoOrder,
          restaurantName: restaurant?.name ?? "Rasoio",
          templateName: template?.structured?.restaurant_name,
          centerAlignAll: true
        });
        if (!html) {
          throw new Error("template-render-failed");
        }
      } else {
        html = buildBillHtml({
          restaurantName: restaurant?.name ?? "Rasoio",
          orderLabel,
          items: items.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            price: item.price,
            notes: item.notes
          })),
          subtotal: cartSubtotal,
          tax: cartTax,
          total: cartPayable,
          discount: cartDiscount,
          nc: staffMeal
        });
      }
    } catch {
      html = buildBillHtml({
        restaurantName: restaurant?.name ?? "Rasoio",
        orderLabel,
        items: items.map((item) => ({
          name: item.name,
          quantity: item.quantity,
          price: item.price,
          notes: item.notes
        })),
        subtotal: cartSubtotal,
        tax: cartTax,
        total: cartPayable,
        discount: cartDiscount,
        nc: staffMeal
      });
    }

    // Prefer a popup window (best for receipt printers), fallback to an iframe if blocked.
    const w = window.open("", "_blank", "noopener,width=420,height=720");
    if (w) {
      w.document.open();
      w.document.write(withSingleAutoPrint(html));
      w.document.close();
      return;
    }

    // Popup blocked: print via hidden iframe.
    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.right = "0";
    iframe.style.bottom = "0";
    iframe.style.width = "0";
    iframe.style.height = "0";
    iframe.style.border = "0";
    document.body.appendChild(iframe);

    const doc = iframe.contentWindow?.document;
    if (!doc) {
      iframe.remove();
      return;
    }
    doc.open();
    doc.write(withSingleAutoPrint(html));
    doc.close();

    const cw = iframe.contentWindow;
    if (!cw) {
      iframe.remove();
      return;
    }
    cw.focus();
    // No manual cw.print() here: the single guarded script inside the document prints once.
    setTimeout(() => iframe.remove(), 2000);
    } finally {
      setPrintBillLoading(false);
    }
  }

  /** Open (unpaid) order on the selected table — new items join this bill. */
  const runningOrder =
    orderType === "dine_in" && tableNo
      ? liveOrders.find((order) => {
          const row = order as unknown as {
            tableNo?: string;
            status?: string;
            paymentStatus?: string;
          };
          return (
            String(row.tableNo ?? "").trim().toLowerCase() === String(tableNo).trim().toLowerCase() &&
            row.status !== "completed" &&
            row.status !== "cancelled" &&
            row.paymentStatus !== "paid"
          );
        })
      : undefined;

  // An open tab can only grow — adding a batch must never collect payment for it.
  useEffect(() => {
    if (runningOrder) setCheckoutPaymentStatus("unpaid");
  }, [runningOrder?.id]);

  /*
   * Cart bill: NC zeroes the whole cart; the discount belongs to a NEW order here
   * (a running bill gets its discount through "Apply to bill"). The server re-prices
   * with the same rules, so these numbers are what gets saved.
   */
  const discountInput = Math.max(0, Number(discountValue) || 0);
  const cartNcValue = staffMeal ? subtotal : 0;
  const cartSubtotal = staffMeal ? 0 : subtotal;
  const cartTax = staffMeal ? 0 : tax;
  const cartBase = staffMeal ? 0 : total;
  const cartDiscount =
    runningOrder || staffMeal
      ? 0
      : round2(
          Math.min(
            discountMode === "percent" ? (cartSubtotal * Math.min(100, discountInput)) / 100 : discountInput,
            cartBase
          )
        );
  const cartPayable = round2(Math.max(0, cartBase - cartDiscount));

  function clearBillAdjustments() {
    setStaffMeal(false);
    setNcReason("");
    setDiscountValue("");
    setDiscountReason("");
  }

  /** Sets (or clears, with 0) the discount on the running bill — the server reprices it. */
  async function applyDiscountToBill(orderId: string) {
    if (discountMode === "percent" && discountInput > 100) {
      toast.error("Discount can't be more than 100%", { durationMs: 2600 });
      return;
    }
    setDiscountApplying(true);
    try {
      const res = await fetch(`/api/orders/${orderId}/discount`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: discountMode,
          value: discountInput,
          reason: discountReason.trim() || undefined
        })
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload?.error || "Could not apply the discount");
      toast.success(discountInput > 0 ? "Discount applied to the bill" : "Discount removed", {
        message: `Bill total ${formatCurrency(payload?.data?.pricing?.grandTotal ?? 0)}`,
        durationMs: 2600
      });
      setDiscountValue("");
      setDiscountReason("");
      const refreshed = await fetch("/api/orders", { cache: "no-store" });
      const json = await refreshed.json().catch(() => ({}));
      if (json?.data?.orders) setLiveOrders(json.data.orders as RecentOrder[]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not apply the discount", { durationMs: 3000 });
    } finally {
      setDiscountApplying(false);
    }
  }

  /** Prints the KOT for lines the kitchen has not received yet. */
  async function sendKot(orderId: string) {
    setKotLoading(true);
    try {
      const res = await fetch(`/api/orders/${orderId}/kot`, { method: "POST" });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload?.error || "Could not send KOT", { durationMs: 2600 });
        return;
      }

      const html = String(payload?.data?.html ?? "");
      if (html) {
        const iframe = document.createElement("iframe");
        iframe.style.position = "fixed";
        iframe.style.right = "0";
        iframe.style.bottom = "0";
        iframe.style.width = "0";
        iframe.style.height = "0";
        iframe.style.border = "0";
        document.body.appendChild(iframe);
        const doc = iframe.contentWindow?.document;
        if (doc) {
          doc.open();
          doc.write(html);
          doc.close();
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
          setTimeout(() => iframe.remove(), 500);
        }
      }

      toast.success(`KOT ${payload?.data?.kotNumber ?? ""} sent`, { durationMs: 2200 });
    } finally {
      setKotLoading(false);
    }
  }

  async function placeOrderAndPayment() {
    if (!items.length) {
      return;
    }
    if (orderType === "dine_in" && !selectedTableId) {
      toast.error("Select a table first", { durationMs: 2400 });
      return;
    }

    // Running order: new dishes join the same bill (no new order, no payment yet).
    if (runningOrder) {
      setCheckoutProcessing(true);
      try {
        const res = await fetch(`/api/orders/${runningOrder.id}/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            tableNo,
            waiterId: waiterId || undefined,
            items: items.map((item) => ({
              menuItemId: item.menuItemId,
              quantity: item.quantity,
              notes: item.notes,
              isComplimentary: staffMeal
            })),
            ncReason: staffMeal ? ncReason.trim() || undefined : undefined
          })
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(payload?.error || "Could not add to the order");

        await sendKot(runningOrder.id);

        toast.success(
          staffMeal
            ? `NC items added to ${runningOrder.orderNumber}`
            : `Added to ${runningOrder.orderNumber}`,
          { durationMs: 2600 }
        );

        reset();
        clearBillAdjustments();

        const refreshed = await fetch("/api/orders", { cache: "no-store" });
        const json = await refreshed.json().catch(() => ({}));
        if (json?.data?.orders) setLiveOrders(json.data.orders as RecentOrder[]);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not add to the order", {
          durationMs: 3000
        });
      } finally {
        setCheckoutProcessing(false);
      }
      return;
    }

    // Charge-to-room: pick the room BEFORE anything is created. Checking it afterwards
    // left an unpaid order + a fired KOT behind, and a retry made a duplicate order.
    if (checkoutPaymentStatus === "paid" && !paymentMethod && !staffMeal && cartPayable > 0) {
      toast.error("Choose how the customer pays", { durationMs: 2600 });
      return;
    }
    const chargingToRoom = checkoutPaymentStatus === "paid" && paymentMethod === "room" && !staffMeal;
    if (chargingToRoom && !inhouseRooms.some((room) => room.roomId === roomChargeId)) {
      toast.error("Select an in-house room to charge this bill to", { durationMs: 2800 });
      return;
    }

    setCheckoutProcessing(true);
    try {
      const orderResponse = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: "pos",
          type: orderType,
          status: "draft",
          tableNo: orderType === "dine_in" ? tableNo : "",
          waiterId: waiterId || undefined,
          customer: {
            name: customerName.trim() || "Walk-in",
            phone: customerPhone.trim()
          },
          items: items.map((item) => ({
            menuItemId: item.menuItemId,
            nameSnapshot: item.name,
            priceSnapshot: item.price,
            quantity: item.quantity,
            notes: item.notes,
            lineTotal: staffMeal ? 0 : item.price * item.quantity,
            isComplimentary: staffMeal
          })),
          pricing: {
            subtotal: cartSubtotal,
            tax: cartTax,
            serviceCharge: 0,
            discount: cartDiscount,
            grandTotal: cartPayable
          },
          ncReason: staffMeal ? ncReason.trim() || undefined : undefined,
          discountPercent: discountMode === "percent" && cartDiscount > 0 ? Math.min(100, discountInput) : 0,
          discountReason: cartDiscount > 0 ? discountReason.trim() || undefined : undefined,
          // Always created unpaid — it becomes paid only from a recorded payment / room charge.
          paymentStatus: "unpaid"
        })
      });

      if (!orderResponse.ok) {
        const payload = await orderResponse.json().catch(() => ({} as any));
        throw new Error(payload?.error || "Failed to create order");
      }

      const orderPayload = (await orderResponse.json()) as {
        data: { id: string; orderNumber?: string; pricing?: { grandTotal?: number } };
      };
      // What the server actually billed (NC lines at 0, discount applied).
      const billTotal = round2(Number(orderPayload.data.pricing?.grandTotal ?? cartPayable));

      // By default, immediately submit the order to "placed"
      const submitRes = await fetch(`/api/orders/${orderPayload.data.id}/submit`, { method: "POST" });
      if (!submitRes.ok) {
        throw new Error("Order created but submit failed");
      }

      // The kitchen must get its ticket whether the bill is paid now or kept open —
      // a paid order completes immediately, so this is the only chance to fire it.
      await sendKot(orderPayload.data.id);

      if (orderType === "dine_in" && selectedTableId) {
        try {
          await fetch(`/api/tables/${selectedTableId}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              status: "occupied",
              currentOrderId: orderPayload.data.id
            })
          });
        } catch {
          // non-blocking: do not fail checkout for table status update
        }
      }

      /** Bill closed right here (NC / ₹0 / room charge) — vs. settled in the payment window. */
      let closedNow = false;
      let openSettle = false;
      if (checkoutPaymentStatus === "paid") {
        if (billTotal <= 0) {
          closedNow = true;
          // Fully NC / 100% discount: nothing to collect — close the bill without a payment.
          await fetch(`/api/orders/${orderPayload.data.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "completed", paymentStatus: "paid" })
          }).catch(() => undefined);
        } else if (paymentMethod === "room") {
          const selectedRoom = inhouseRooms.find((room) => room.roomId === roomChargeId);
          if (!selectedRoom) throw new Error("Select an in-house room to charge this bill to");

          const chargeRes = await fetch("/api/hotel/charge-to-room", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              roomId: roomChargeId,
              amount: billTotal,
              description: `${orderPayload.data.orderNumber ?? "POS"} · Room ${selectedRoom.number}`,
              orderId: orderPayload.data.id
            })
          });
          if (!chargeRes.ok) {
            const payload = await chargeRes.json().catch(() => ({} as any));
            // The order already exists (and the kitchen has it) — don't let a retry duplicate it.
            throw new Error(
              `${payload?.error || "Could not charge to room"}. Order ${orderPayload.data.orderNumber ?? ""} was saved as unpaid — settle it from the orders list.`
            );
          }

          // Settled to the guest folio (no Payment row) — mark the order closed so it can't be
          // billed a second time. Revenue is reported from the hotel folio, not from POS.
          const closeRes = await fetch(`/api/orders/${orderPayload.data.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "completed", paymentStatus: "paid" })
          }).catch(() => null);
          if (!closeRes?.ok) {
            toast.error("Charged to the room, but the order is still open", {
              message: "Don't collect payment for it again — mark it paid from Edit order.",
              durationMs: 5000
            });
          }

          setRoomChargeId("");
          setRoomChargeNumber("");
          closedNow = true;
        } else if (paymentMethod === "cash" || paymentMethod === "upi" || paymentMethod === "card") {
          // Paid at the counter now. The server checks the amount against the bill (never more than due).
          const payRes = await fetch(`/api/orders/${orderPayload.data.id}/payments/cash`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ method: paymentMethod, amountPaise: Math.round(billTotal * 100) })
          }).catch(() => null);
          if (payRes?.ok) {
            closedNow = true;
          } else {
            // The order exists (kitchen has it) — never create it again; take the payment in Settle.
            const payload = payRes ? await payRes.json().catch(() => ({} as any)) : {};
            toast.error("Payment not recorded", {
              message: `${payload?.error || "Could not save the payment"}. Take it in the Settle window.`,
              durationMs: 4200
            });
            openSettle = true;
          }
        } else {
          // Split (or anything else): parts are taken in the Settle window.
          openSettle = true;
        }
      }

      let orderForPrint: RecentOrder | null = null;
      if (closedNow) {
        try {
          const orderDetailsRes = await fetch(`/api/orders/${orderPayload.data.id}`, {
            cache: "no-store"
          });
          if (orderDetailsRes.ok) {
            const detailJson = await orderDetailsRes.json();
            if (detailJson?.data) {
              orderForPrint = {
                ...(detailJson.data as RecentOrder),
                id: (detailJson.data as RecentOrder).id ?? orderPayload.data.id
              };
            }
          }
        } catch {
          // non-blocking; we'll still complete checkout and refresh list
        }
      }

      toast.success("Order placed", {
        message: staffMeal
          ? "Saved as NC (no charge)"
          : closedNow
            ? "Bill closed"
            : openSettle
              ? "Take the payment"
              : "Saved as unpaid",
        durationMs: 2600
      });

      reset();
      clearBillAdjustments();
      if (openSettle) {
        setSettleFromCheckout(true);
        setSettleInitialMethod(paymentMethod === "split" ? "split" : undefined);
        setSettleOrderId(orderPayload.data.id);
      }
      setPaymentMethod("");
      // Closed → free the table. Open tab / awaiting payment → keep it so the bill stays attached.
      if (closedNow) {
        setSelectedTableId(null);
        if (orderType === "dine_in") setTableNo("");
        // Settled on a table route: go back to the floor instead of showing it there.
        if (initialTableNo) router.push("/orders");
      }
      // Refresh list without full route reload
      try {
        const res = await fetch("/api/orders", { cache: "no-store" });
        const json = await res.json();
        if (json?.data?.orders) {
          const refreshedOrders = json.data.orders as RecentOrder[];
          setLiveOrders(refreshedOrders);
          if (closedNow) {
            const createdOrder = refreshedOrders.find((order) => order.id === orderPayload.data.id) ?? orderForPrint;
            // Invoice only exists for a completed order.
            if (createdOrder && createdOrder.status === "completed") {
              await printInvoice(
                createdOrder,
                restaurant?.name ?? "Restaurant",
                restaurant?.settings?.gstin,
                (restaurant as any)?.id || (restaurant as any)?._id
              );
            }
          }
        } else {
          startTransition(() => router.refresh());
          if (closedNow && orderForPrint?.status === "completed") {
            await printInvoice(
              orderForPrint,
              restaurant?.name ?? "Restaurant",
              restaurant?.settings?.gstin,
              (restaurant as any)?.id || (restaurant as any)?._id
            );
          }
        }
      } catch {
        startTransition(() => router.refresh());
        if (closedNow && orderForPrint?.status === "completed") {
          await printInvoice(
            orderForPrint,
            restaurant?.name ?? "Restaurant",
            restaurant?.settings?.gstin,
            (restaurant as any)?.id || (restaurant as any)?._id
          );
        }
      }
    } catch (err: any) {
      toast.error("Couldn’t place order", { message: err?.message || "Try again", durationMs: 3400 });
    } finally {
      setCheckoutProcessing(false);
    }
  }

  /** Floor table card actions: view summary / print bill / edit — straight from the table list. */
  async function handleTableOrderAction(action: TableOrderAction, orderId: string, table: PosTableRow) {
    if (tableActionBusy) return;
    setTableActionBusy(`${action}:${orderId}`);
    try {
      const res = await fetch(`/api/orders/${orderId}`, { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      const fetched = json?.data as RecentOrder | undefined;
      if (!res.ok || !fetched) throw new Error(json?.error || "Could not load the order");
      const order: RecentOrder = { ...fetched, id: fetched.id ?? orderId };

      if (action === "edit") {
        await beginOrderEdit(order);
        return;
      }
      if (action === "print") {
        await printInvoice(
          order,
          restaurant?.name ?? "Restaurant",
          restaurant?.settings?.gstin,
          (restaurant as any)?.id || (restaurant as any)?._id
        );
        return;
      }

      // view: also show what's been paid so far
      let paidPaise = 0;
      let remainingPaise = Math.round((order.pricing?.grandTotal ?? 0) * 100);
      try {
        const payRes = await fetch(`/api/orders/${orderId}/payments`, { cache: "no-store" });
        const payJson = await payRes.json().catch(() => ({}));
        if (payRes.ok && payJson?.data) {
          paidPaise = Number(payJson.data.paidPaise ?? 0);
          remainingPaise = Number(payJson.data.remainingPaise ?? remainingPaise);
        }
      } catch {
        // summary still shows the bill without the paid split
      }
      setSummaryView({ order, tableNo: table.number, paidPaise, remainingPaise });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not load the order", { durationMs: 3000 });
    } finally {
      setTableActionBusy(null);
    }
  }

  async function refreshLiveOrders() {
    try {
      const res = await fetch("/api/orders", { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (json?.data?.orders) setLiveOrders(json.data.orders as RecentOrder[]);
      return (json?.data?.orders ?? []) as RecentOrder[];
    } catch {
      return [] as RecentOrder[];
    }
  }

  /** Fully paid from the Settle window: close it, print the invoice, free the table. */
  async function handleSettled(summary: PaymentSummaryView) {
    const fromCheckout = settleFromCheckout;
    setSettleOrderId(null);
    setSettleFromCheckout(false);
    setSettleInitialMethod(undefined);
    toast.success("Bill paid", { message: summary.orderNumber, durationMs: 2600 });

    await refreshLiveOrders();
    try {
      const res = await fetch(`/api/orders/${summary.orderId}`, { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      const order = json?.data as RecentOrder | undefined;
      if (order && order.status === "completed") {
        await printInvoice(
          { ...order, id: order.id ?? summary.orderId },
          restaurant?.name ?? "Restaurant",
          restaurant?.settings?.gstin,
          (restaurant as any)?.id || (restaurant as any)?._id
        );
      }
    } catch {
      // invoice can be printed later from the orders list
    }

    if (fromCheckout) {
      setSelectedTableId(null);
      if (orderType === "dine_in") setTableNo("");
      if (initialTableNo) router.push("/orders");
    }
  }

  async function saveOrder(orderId: string) {
    // Cancelling keeps a record of who it was: customer name, 10-digit phone, and the waiter.
    if (editingStatus === "cancelled") {
      if (!editingCustomerName.trim()) {
        toast.error("Customer name is required to cancel", { durationMs: 3000 });
        return;
      }
      if (!/^\d{10}$/.test(editingCustomerPhone.trim())) {
        toast.error("Customer phone must be exactly 10 digits", { durationMs: 3000 });
        return;
      }
      if (!editingWaiterId.trim() && !editingWaiterName.trim()) {
        toast.error("Select the waiter who took this order", { durationMs: 3000 });
        return;
      }
    }

    const subtotal = editingItems.reduce(
      (sum, item) => sum + (item.isComplimentary ? 0 : item.priceSnapshot * item.quantity),
      0
    );
    const tax = editingPricingBase.tax;
    const serviceCharge = editingPricingBase.serviceCharge;
    const discount = editingPricingBase.discount;
    const grandTotal = Math.max(0, subtotal + tax + serviceCharge - discount);
    const settleInsteadOfEdit =
      editingPaymentStatus === "paid" && editingPaymentStatusOriginal !== "paid" && grandTotal > 0;

    try {
      const res = await fetch(`/api/orders/${orderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tableNo: editingTableNo,
          type: editingOrderType,
          status: settleInsteadOfEdit ? undefined : editingStatus,
          // Marking an unpaid bill "Paid" doesn't record money here — the Settle window does.
          paymentStatus: settleInsteadOfEdit ? undefined : editingPaymentStatus,
          customer: {
            name: editingCustomerName,
            phone: editingCustomerPhone
          },
          ...(editingWaiterId ? { waiterId: editingWaiterId } : {}),
          items: editingItems.map((item) => ({
            menuItemId: item.menuItemId,
            nameSnapshot: item.nameSnapshot,
            priceSnapshot: item.priceSnapshot,
            quantity: item.quantity,
            notes: item.notes ?? "",
            lineTotal: item.isComplimentary ? 0 : item.priceSnapshot * item.quantity,
            isComplimentary: Boolean(item.isComplimentary)
          })),
          pricing: {
            subtotal,
            tax,
            serviceCharge,
            discount,
            grandTotal
          },
          // A hand-edited discount amount replaces any percent discount.
          discountPercent:
            discount > 0 && Math.abs(discount - editingDiscountOriginal) < 0.005 ? editingDiscountPercent : 0
        })
      });
      if (!res.ok) throw new Error("Update failed");

      // Correct the method on an already-paid bill's legacy payment row (never creates money).
      if (!settleInsteadOfEdit && editingPaymentStatus === "paid" && editingPaymentMethod && grandTotal > 0) {
        try {
          const payRes = await fetch(`/api/payments?orderId=${orderId}`, { cache: "no-store" });
          const payJson = await payRes.json().catch(() => ({}));
          const existing = (payJson?.data?.payments ?? [])[0] as
            | { id: string; method?: string; amount?: number }
            | undefined;

          if (existing && existing.method !== editingPaymentMethod && existing.method !== "paytm_edc") {
            await fetch(`/api/payments/${existing.id}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ method: editingPaymentMethod })
            });
          }
        } catch {
          // the order itself is already updated; never fail the save over this
        }
      }

      toast.success("Order updated", {
        message: settleInsteadOfEdit ? "Now take the payment" : undefined,
        durationMs: 2200
      });
      if (settleInsteadOfEdit) {
        setSettleFromCheckout(false);
        setSettleOrderId(orderId);
      }
    } catch (err: any) {
      toast.error("Couldn’t update order", { message: err?.message || "Try again", durationMs: 3400 });
    }

    setEditingOrderId(null);
    setEditingTableNo("");
    setEditingOrderType("dine_in");
    setEditingStatus("draft");
    setEditingPaymentStatus("unpaid");
    setEditingPaymentMethod("");
    setEditingWaiterId("");
    setEditingWaiterName("");
    setEditingCustomerName("");
    setEditingCustomerPhone("");
    setEditingItems([]);
    setEditingPricingBase({ tax: 0, serviceCharge: 0, discount: 0 });
    startTransition(() => router.refresh());
  }

  async function removeOrder(orderId: string) {
    try {
      const res = await fetch(`/api/orders/${orderId}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Delete failed");
      toast.info("Order deleted", { durationMs: 2400 });
    } catch (err: any) {
      toast.error("Couldn’t delete order", { message: err?.message || "Try again", durationMs: 3400 });
    }
    if (editingOrderId === orderId) {
      setEditingOrderId(null);
      setEditingTableNo("");
      setEditingPaymentStatus("unpaid");
    }
    startTransition(() => router.refresh());
  }

  const tableScope = (initialTableNo ?? "").trim().toLowerCase();
  const tableScopedOrders = useMemo(
    () =>
      tableScope
        ? liveOrders.filter((order) => String(order.tableNo ?? "").trim().toLowerCase() === tableScope)
        : liveOrders,
    [liveOrders, tableScope]
  );

  const filteredOrders = useMemo(() => {
    return tableScopedOrders.filter((o) => {
      if (orderStatusFilter !== "all" && o.status !== orderStatusFilter) return false;
      if (orderSearch) {
        const q = orderSearch.toLowerCase();
        const matchOrder = o.orderNumber.toLowerCase().includes(q);
        const matchToken = o.tokenNumber ? `#${o.tokenNumber}`.includes(q) : false;
        const matchTable = (o.tableNo ?? "").toLowerCase().includes(q);
        if (!matchOrder && !matchToken && !matchTable) return false;
      }
      return true;
    });
  }, [tableScopedOrders, orderStatusFilter, orderSearch]);

  async function beginOrderEdit(order: RecentOrder) {
    setEditingOrderId(order.id);
    setEditingTableNo(order.tableNo ?? "");
    setEditingOrderType((order.type as "dine_in" | "takeaway") ?? "dine_in");
    setEditingStatus(order.status);
    setEditingPaymentStatus(order.paymentStatus);
    setEditingPaymentStatusOriginal(order.paymentStatus);
    setEditingCustomerName(order.customer?.name ?? "");
    setEditingCustomerPhone(order.customer?.phone ?? "");
    const orderWaiter = order as unknown as { waiterId?: string; waiterName?: string };
    setEditingWaiterId(orderWaiter.waiterId ?? "");
    setEditingWaiterName(orderWaiter.waiterName ?? "");
    try {
      // Show the method already recorded for this order, if any.
      const payRes = await fetch(`/api/payments?orderId=${order.id}`, { cache: "no-store" });
      const payJson = await payRes.json().catch(() => ({}));
      const existing = (payJson?.data?.payments ?? [])[0] as { method?: string } | undefined;
      setEditingPaymentMethod(existing?.method ?? "");
    } catch {
      setEditingPaymentMethod("");
    }
    try {
      const res = await fetch(`/api/orders/${order.id}`, { cache: "no-store" });
      if (!res.ok) return;
      const payload = (await res.json()) as { data?: RecentOrder };
      const fresh = payload?.data;
      if (!fresh) return;
      setEditingTableNo(fresh.tableNo ?? "");
      setEditingOrderType((fresh.type as "dine_in" | "takeaway") ?? "dine_in");
      setEditingStatus(fresh.status);
      setEditingPaymentStatus(fresh.paymentStatus);
      setEditingPaymentStatusOriginal(fresh.paymentStatus);
      setEditingCustomerName(fresh.customer?.name ?? "");
      setEditingCustomerPhone(fresh.customer?.phone ?? "");
      const freshWaiter = fresh as unknown as { waiterId?: string; waiterName?: string };
      setEditingWaiterId(freshWaiter.waiterId ?? "");
      setEditingWaiterName(freshWaiter.waiterName ?? "");
      setEditingItems(
        (fresh.items ?? []).map((item) => ({
          menuItemId: item.menuItemId ?? "unknown",
          nameSnapshot: item.nameSnapshot,
          priceSnapshot: item.priceSnapshot,
          quantity: item.quantity,
          notes: item.notes,
          lineTotal: item.lineTotal,
          isComplimentary: Boolean(item.isComplimentary)
        }))
      );
      setEditingPricingBase({
        tax: fresh.pricing?.tax ?? 0,
        serviceCharge: fresh.pricing?.serviceCharge ?? 0,
        discount: fresh.pricing?.discount ?? 0
      });
      setEditingDiscountPercent(Number(fresh.discountPercent ?? 0));
      setEditingDiscountOriginal(Number(fresh.pricing?.discount ?? 0));
    } catch {
      // ignore; modal still opens with available data
    }
  }

  // Petpooja-style flow: floor first, menu + bill panel only once a table is chosen.
  const showTableBoard = !selectedTableId && !tableNo && orderType === "dine_in" && items.length === 0;

  return (
    <>
    <div className="space-y-6">
      {showTableBoard ? (
        <TableBoard
          onSelect={(table: PosTableRow) => {
            // Real route per table — the biller can bookmark/refresh/back like any page.
            router.push(`/orders/table/${encodeURIComponent(table.number)}`);
          }}
          onTakeaway={() => setOrderType("takeaway")}
          onOrderAction={(action, orderId, table) => void handleTableOrderAction(action, orderId, table)}
        />
      ) : null}
      {!showTableBoard ? (
        <button
          type="button"
          onClick={() => router.push("/orders")}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-border-subtle bg-white px-3 py-2 text-xs font-semibold text-text-secondary transition hover:border-border-strong"
        >
          ← Tables
        </button>
      ) : null}
      <div
        className={
          showTableBoard
            ? "hidden"
            : ordersRailOpen
              ? "grid gap-6 xl:items-start xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.55fr)_minmax(0,1fr)]"
              : "grid gap-6 xl:items-start xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]"
        }
      >
        {/* LEFT: Orders list */}
        <section className={ordersRailOpen ? "xl:sticky xl:top-6 xl:self-start" : "hidden"}>
          <Card className="border border-border-subtle bg-bg-elevated">
            <CardHeader className="border-b border-border-subtle bg-white">
              <CardTitle>Orders</CardTitle>
              <p className="mt-0.5 text-[11px] font-medium text-text-muted">
                {initialTableNo
                  ? `Table ${initialTableNo} · only bills on this table`
                  : "All bills · newest first"}
              </p>
            </CardHeader>
            <CardContent className="p-4">
              {/* Search + filter */}
              <div className="mb-3 flex flex-col gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                  <input
                    className="h-9 w-full rounded-xl border border-border-subtle bg-white pl-9 pr-3 text-xs text-text-primary outline-none placeholder:text-text-muted"
                    placeholder="Search order, token, table..."
                    value={orderSearch}
                    onChange={(e) => setOrderSearch(e.target.value)}
                  />
                </div>
                <div className="flex flex-wrap gap-1">
                  {["all", "draft", "placed", "preparing", "ready", "completed", "cancelled"].map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setOrderStatusFilter(s)}
                      className={[
                        "cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-semibold capitalize transition",
                        orderStatusFilter === s
                          ? "bg-text-primary text-white"
                          : "bg-bg-surface text-text-secondary hover:bg-border-subtle"
                      ].join(" ")}
                    >
                      {s === "all" ? `All (${tableScopedOrders.length})` : s}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-3 max-h-[520px] overflow-y-auto pr-1">
                {filteredOrders.length === 0 ? (
                  <p className="py-6 text-center text-sm text-text-secondary">No orders match your filters.</p>
                ) : null}
                {filteredOrders.length > 200 ? (
                  <p className="pb-1 text-center text-[11px] text-text-muted">
                    Showing the 200 newest of {filteredOrders.length} — full history is in Invoices.
                  </p>
                ) : null}
                {filteredOrders.slice(0, 200).map((order) => {
                  const ago = timeAgo(order.createdAt, nowTs);
                  return (
                    <div
                      key={order.id}
                      className="rounded-2xl border border-border-subtle bg-white px-4 py-3 transition hover:border-border-strong"
                    >
                      {/* Header row: token + order number + time ago */}
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            {order.tokenNumber ? (
                              <span className="inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-bold text-emerald-700">
                                #{order.tokenNumber}
                              </span>
                            ) : null}
                            <p className="truncate text-sm font-semibold text-text-primary">{order.orderNumber}</p>
                          </div>
                          <p className="mt-1 truncate text-xs capitalize text-text-secondary">
                            {(order.type ?? "dine_in").replaceAll("_", " ")}
                            {order.tableNo ? ` • Table ${order.tableNo}` : ""}
                          </p>
                        </div>
                        <div className="flex flex-col items-end gap-1.5">
                          <Badge variant={order.paymentStatus === "paid" ? "success" : "warning"}>{order.paymentStatus}</Badge>
                          {ago ? (
                            <span className="flex items-center gap-1 text-[11px] text-text-muted">
                              <Clock className="h-3 w-3" />
                              {ago}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="mt-2 flex items-center justify-between">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="text-sm font-semibold text-text-primary">
                            {formatCurrency(order.pricing?.grandTotal ?? 0)}
                          </p>
                          {(order.complimentaryTotal ?? 0) > 0 ? (
                            <span
                              className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-700"
                              title={order.ncReason ? `NC: ${order.ncReason}` : "No-charge items"}
                            >
                              NC {formatCurrency(order.complimentaryTotal ?? 0)}
                            </span>
                          ) : null}
                          {(order.pricing?.discount ?? 0) > 0 ? (
                            <span
                              className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700"
                              title={order.discountReason ? `Discount: ${order.discountReason}` : "Discount"}
                            >
                              −{formatCurrency(order.pricing?.discount ?? 0)}
                              {order.discountPercent ? ` (${order.discountPercent}%)` : ""}
                            </span>
                          ) : null}
                        </div>
                        <Badge variant={order.status === "completed" ? "success" : order.status === "cancelled" ? "danger" : "neutral"}>
                          {order.status}
                        </Badge>
                      </div>
                      {/* Actions */}
                      <div className="mt-2 flex items-center gap-2 border-t border-border-subtle pt-2">
                        <button
                          type="button"
                          onClick={() => void beginOrderEdit(order)}
                          className="cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-semibold text-text-primary hover:bg-gray-100 transition"
                        >
                          Edit
                        </button>
                        {order.status !== "cancelled" && order.paymentStatus !== "paid" ? (
                          <button
                            type="button"
                            onClick={() => {
                              setSettleFromCheckout(false);
                              setSettleOrderId(order.id);
                            }}
                            className="cursor-pointer rounded-lg bg-text-primary px-2.5 py-1.5 text-xs font-semibold text-white transition hover:opacity-90"
                          >
                            {(order.pendingPaise ?? 0) > 0 ? "Paytm pending" : "Settle"}
                          </button>
                        ) : null}
                        {order.status !== "cancelled" ? (
                          <button
                            type="button"
                            disabled={kotLoading}
                            onClick={() => void sendKot(order.id)}
                            className="cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-semibold text-text-primary hover:bg-gray-100 transition disabled:opacity-50"
                            title="Print a kitchen ticket for lines the kitchen hasn't received yet"
                          >
                            KOT
                          </button>
                        ) : null}
                        {order.status === "completed" ? (
                          <button
                            type="button"
                            onClick={() =>
                              void printInvoice(
                                order,
                                restaurant?.name ?? "Restaurant",
                                restaurant?.settings?.gstin,
                                (restaurant as any)?.id || (restaurant as any)?._id
                              )
                            }
                            className="cursor-pointer flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-accent-primary hover:bg-blue-50 transition"
                          >
                            <Download className="h-3.5 w-3.5" />
                            Invoice
                          </button>
                        ) : (
                          <span className="rounded-lg px-2.5 py-1.5 text-xs font-semibold text-text-muted">
                            Invoice after completion
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </CardContent>
          </Card>
        </section>

        {/* CENTER: Menu list */}
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg font-semibold tracking-[-0.02em] text-text-primary">Menu</h2>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setOrdersRailOpen((open) => !open)}
                className="cursor-pointer rounded-full border border-border-subtle bg-white px-3 py-1.5 text-xs font-semibold text-text-secondary transition hover:border-border-strong hover:text-text-primary"
                title={ordersRailOpen ? "Hide the orders list" : "Show the orders list"}
              >
                {ordersRailOpen ? "Hide orders" : "Show orders"}
              </button>
              <div className="flex items-center gap-2 rounded-full border border-border-subtle bg-bg-elevated px-3 py-1.5 text-sm font-semibold text-text-primary">
                <ShoppingCart className="h-3.5 w-3.5 text-text-secondary" />
                <span className="tabular-nums">{items.reduce((sum, item) => sum + item.quantity, 0)}</span>
              </div>
            </div>
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
            <Input
              className="h-12 rounded-2xl bg-white pl-11 pr-12"
              placeholder="Search menu"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              ref={searchRef}
            />
            <kbd className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 rounded-md border border-border-subtle bg-bg-surface px-1.5 py-0.5 text-[11px] font-medium text-text-muted">
              /
            </kbd>
          </div>

          <Card className="border border-border-subtle bg-bg-elevated">
            <CardContent className="space-y-4 p-4">
            <div className="flex items-center gap-2">
              <select
                aria-label="Jump to category"
                className="h-9 w-64 shrink-0 cursor-pointer rounded-xl border border-border-subtle bg-white px-2.5 text-xs font-semibold text-text-primary outline-none md:w-72"
                value={activeCategory}
                onChange={(event) => setActiveCategory(event.target.value)}
              >
                <option value="All">All items ({menuCatalog.length})</option>
                {categoryTabs
                  .filter((tab) => tab !== "All")
                  .map((tab) => (
                    <option key={tab} value={tab}>
                      {tab} ({categoryCounts.get(tab) ?? 0})
                    </option>
                  ))}
              </select>

              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-0.5">
                {categoryTabs.map((tab) => {
                  const active = activeCategory === tab;
                  const label = tab === "All" ? `All (${menuCatalog.length})` : tab;
                  return (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setActiveCategory(tab)}
                      className={[
                        "relative isolate shrink-0 cursor-pointer whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-semibold outline-none transition duration-200",
                        "focus-visible:ring-4 focus-visible:ring-accent-primary/12",
                        active
                          ? "text-white"
                          : "border border-border-subtle bg-bg-elevated text-text-secondary hover:border-border-strong hover:bg-white hover:text-text-primary"
                      ].join(" ")}
                    >
                      {active ? (
                        <motion.span
                          layoutId="posActiveCategoryPill"
                          className="absolute inset-0 -z-10 rounded-full bg-text-primary shadow-[0_10px_26px_rgba(28,26,23,0.14)]"
                          transition={{ duration: motionTokens.durations.slow, ease: motionTokens.easing }}
                        />
                      ) : null}
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

              {isAllCategory ? (
                <div className="flex items-center justify-between gap-3">
                  <select
                    aria-label="Items per page"
                    className="h-9 cursor-pointer rounded-xl border border-border-subtle bg-white px-2.5 text-xs font-semibold text-text-primary outline-none"
                    value={itemsPageSize}
                    onChange={(e) => setItemsPageSize(Number(e.target.value) as 10 | 20 | 50)}
                  >
                    <option value={10}>10</option>
                    <option value={20}>20</option>
                    <option value={50}>50</option>
                  </select>

                  <div className="flex items-center gap-1 text-xs font-semibold text-text-secondary tabular-nums">
                    <button
                      type="button"
                      aria-label="Previous page"
                      className="cursor-pointer rounded-lg px-2 py-1 transition hover:bg-white hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
                      disabled={itemsPageSafe <= 1}
                      onClick={() => setItemsPage((value) => Math.max(1, value - 1))}
                    >
                      ‹
                    </button>
                    <span title={`${itemsTotal} items`}>
                      {itemsPageSafe} / {itemsTotalPages}
                    </span>
                    <button
                      type="button"
                      aria-label="Next page"
                      className="cursor-pointer rounded-lg px-2 py-1 transition hover:bg-white hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
                      disabled={itemsPageSafe >= itemsTotalPages}
                      onClick={() => setItemsPage((value) => Math.min(itemsTotalPages, value + 1))}
                    >
                      ›
                    </button>
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>

          <div className="grid gap-3 md:grid-cols-2">
            {visibleItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (item.variants?.length) {
                    openVariantChooser(item);
                    return;
                  }
                  setLastAddedKey(item.id);
                  addItem({
                    key: item.id,
                    menuItemId: item.id,
                    name: item.name,
                    price: item.price,
                    notes: "",
                    tags: item.tags ?? []
                  });
                  toast.success("Added to cart", { message: item.name, durationMs: 2200 });
                }}
                className={[
                  "group relative cursor-pointer overflow-hidden rounded-2xl border p-4 text-left transition-[transform,box-shadow,border-color,background-color] duration-200 ease-out will-change-transform active:scale-[0.99]",
                  itemsInCart.has(item.id)
                    ? "border-accent-primary bg-accent-primary/10 hover:bg-accent-primary/15"
                    : "border-border-subtle bg-bg-elevated hover:border-border-strong hover:bg-white"
                ].join(" ")}
              >
                <AnimatePresence>
                  {lastAddedKey === item.id ? (
                    <motion.div
                      key="flash"
                      className="pointer-events-none absolute inset-0"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: motionTokens.durations.normal, ease: motionTokens.easing }}
                      onAnimationComplete={() => setLastAddedKey(null)}
                    >
                      <div className="absolute inset-0 bg-[radial-gradient(circle_at_top_left,rgba(15,118,110,0.16),transparent_55%)]" />
                    </motion.div>
                  ) : null}
                </AnimatePresence>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    {item.tags?.[0] ? (
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">
                        {item.tags?.[0]}
                      </p>
                    ) : null}
                    <h3 className="mt-1 truncate text-base font-semibold text-text-primary">{item.name}</h3>
                    {item.variants?.length ? (
                      <p className="mt-1 text-xs text-text-muted">
                        {item.variants.length} option{item.variants.length > 1 ? "s" : ""}
                      </p>
                    ) : null}
                  </div>
                  <div
                    className={[
                      "shrink-0 rounded-full px-2.5 py-1 text-sm font-semibold tabular-nums",
                      itemsInCart.has(item.id)
                        ? "bg-accent-primary/10 text-accent-primary"
                        : "bg-bg-surface text-text-primary"
                    ].join(" ")}
                  >
                    {formatCurrency(item.price)}
                  </div>
                </div>
                {itemsInCart.has(item.id) ? (
                  <p className="mt-3 flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-accent-primary">
                    <Check className="h-3 w-3" /> In cart
                  </p>
                ) : null}
              </button>
            ))}
          </div>
        </section>

        {/* RIGHT: Order details */}
        <aside className="xl:sticky xl:top-6 xl:self-start">
          <motion.div
            key={cartPulse}
            initial={{ boxShadow: "0 24px 70px rgba(28,26,23,0.10)" }}
            animate={{
              boxShadow: [
                "0 24px 70px rgba(28,26,23,0.10)",
                "0 30px 86px rgba(15,118,110,0.18)",
                "0 24px 70px rgba(28,26,23,0.10)"
              ]
            }}
            transition={{ duration: motionTokens.durations.slow, ease: motionTokens.easing }}
            className="rounded-2xl"
          >
          <Card className="relative overflow-hidden border border-border-subtle bg-bg-elevated">
            {(checkoutProcessing || printBillLoading) && (
              <div
                className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-white/80 px-4 text-center backdrop-blur-[2px]"
                role="status"
                aria-live="polite"
                aria-busy="true"
              >
                <Loader2 className="h-9 w-9 animate-spin text-accent-primary" aria-hidden />
                <p className="text-sm font-semibold text-text-primary">
                  {checkoutProcessing
                    ? checkoutPaymentStatus === "paid"
                      ? "Placing order & preparing bill…"
                      : "Saving order…"
                    : "Preparing bill…"}
                </p>
              </div>
            )}
            <CardHeader className="border-b border-border-subtle bg-white">
              <CardTitle className="text-xl">
                {orderType === "takeaway" ? "Takeaway" : tableNo ? `Table ${tableNo}` : "New order"}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4 p-4">
              <div className={orderType === "dine_in" ? "grid grid-cols-2 gap-3" : "grid grid-cols-1 gap-3"}>
                <select
                  className="h-11 rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none"
                  value={orderType}
                  onChange={(event) => {
                    const nextType = event.target.value as "dine_in" | "takeaway";
                    setOrderType(nextType);
                    if (nextType === "takeaway") {
                      setSelectedTableId(null);
                      setTableNo("");
                    }
                  }}
                >
                  <option value="dine_in">Dine in</option>
                  <option value="takeaway">Takeaway</option>
                </select>
                {orderType === "dine_in" ? (
                  <>
                    <button
                      type="button"
                      onClick={() => setTablePickerOpen(true)}
                      className="h-11 rounded-2xl border border-border-subtle bg-white px-4 text-left text-sm text-text-primary outline-none transition hover:border-border-strong"
                    >
                      {tableNo ? `Table ${tableNo}${runningOrder ? ` · ${runningOrder.orderNumber}` : ""}` : "Select table"}
                    </button>
                    {tableNo ? (
                      <button
                        type="button"
                        onClick={() => {
                          if (items.length > 0) {
                            toast.error("Clear the cart before leaving this table", { durationMs: 2600 });
                            return;
                          }
                          router.push("/orders");
                        }}
                        className="h-11 rounded-2xl border border-border-subtle bg-bg-surface px-3 text-xs font-semibold text-text-secondary transition hover:border-border-strong"
                        title="Back to the table board"
                      >
                        Floor
                      </button>
                    ) : null}
                  </>
                ) : null}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <select
                  className="h-11 rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none"
                  value={waiterId}
                  onChange={(event) => setWaiterId(event.target.value)}
                >
                  <option value="">Waiter</option>
                  {waiters.map((waiter) => (
                    <option key={waiter.id} value={waiter.id}>
                      {waiter.name}
                    </option>
                  ))}
                </select>
                <input
                  className="h-11 rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none placeholder:text-text-muted"
                  placeholder="Customer name"
                  value={customerName}
                  onChange={(event) => setCustomerName(event.target.value)}
                />
                <input
                  className="col-span-2 h-11 rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none placeholder:text-text-muted"
                  placeholder="Customer phone"
                  inputMode="tel"
                  value={customerPhone}
                  onChange={(event) => setCustomerPhone(event.target.value)}
                />
              </div>

              <div className={checkoutPaymentStatus === "paid" ? "grid grid-cols-2 gap-3" : "grid grid-cols-1 gap-3"}>
                <select
                  className="h-11 rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none"
                  value={checkoutPaymentStatus}
                  onChange={(event) =>
                    setCheckoutPaymentStatus(event.target.value as "paid" | "unpaid")
                  }
                >
                  <option value="paid">Paid now</option>
                  <option value="unpaid">Keep tab open</option>
                </select>
                {checkoutPaymentStatus === "paid" ? (
                  <select
                    className={[
                      "h-11 rounded-2xl border bg-white px-4 text-sm outline-none",
                      paymentMethod ? "border-border-subtle text-text-primary" : "border-amber-300 text-text-muted"
                    ].join(" ")}
                    value={paymentMethod}
                    onChange={(event) => setPaymentMethod(event.target.value as "" | "cash" | "upi" | "card" | "split" | "room")}
                    aria-label="How the customer pays"
                  >
                    <option value="" disabled>
                      Choose how to pay…
                    </option>
                    <option value="cash">Cash</option>
                    <option value="upi">UPI</option>
                    <option value="card">Card</option>
                    <option value="split">Split (Cash / UPI / Card)</option>
                    <option value="room">Charge to room</option>
                  </select>
                ) : null}
                {checkoutPaymentStatus === "paid" && paymentMethod === "room" ? (
                  <div className="col-span-2 space-y-1">
                    <select
                      className="h-11 w-full rounded-2xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none"
                      value={roomChargeId}
                      onChange={(event) => {
                        const next = event.target.value;
                        const room = inhouseRooms.find((row) => row.roomId === next);
                        setRoomChargeId(next);
                        setRoomChargeNumber(room?.number ?? "");
                      }}
                    >
                      <option value="">Select in-house room</option>
                      {inhouseRooms.map((room) => (
                        <option key={room.roomId} value={room.roomId}>
                          Room {room.number}
                          {room.guestName ? ` · ${room.guestName}` : ""}
                        </option>
                      ))}
                    </select>
                    <p className="text-[11px] text-text-muted">
                      {inhouseRooms.length === 0
                        ? "No checked-in rooms right now — check the guest in from the hotel front desk."
                        : "Only rooms with an in-house guest are listed; the bill is posted to that folio."}
                    </p>
                  </div>
                ) : null}
              </div>

              <div className="space-y-3 xl:max-h-[320px] xl:overflow-y-auto xl:pr-1">
                {items.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-border-strong px-4 py-10 text-center">
                    <p className="text-sm font-semibold text-text-primary">No items</p>
                  </div>
                ) : (
                  <AnimatePresence initial={false} mode="popLayout">
                    {items.map((item) => (
                      <motion.div
                        key={item.key}
                        layout
                        initial={{ opacity: 0, y: 10, scale: 0.98 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: 10, scale: 0.98, height: 0, marginTop: 0 }}
                        transition={{ duration: motionTokens.durations.normal, ease: motionTokens.easing }}
                        onClick={() => setSelectedCartKey(item.key)}
                        className={[
                          "rounded-[22px] border bg-white p-4 shadow-[0_10px_26px_rgba(28,26,23,0.06)] transition-[border-color,box-shadow] duration-200",
                          selectedCartKey === item.key
                            ? "border-accent-primary/55 shadow-[0_18px_52px_rgba(15,118,110,0.12)]"
                            : "border-border-subtle hover:border-border-strong"
                        ].join(" ")}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="truncate font-semibold text-text-primary">{item.name}</p>
                            <p className="text-text-secondary">
                              <AnimatedNumber
                                value={item.price}
                                format={(n) => formatCurrency(n)}
                                durationMs={140}
                                className="tabular-nums"
                              />{" "}
                              each
                            </p>
                            {item.notes ? <p className="mt-1 text-xs text-text-muted">{item.notes}</p> : null}
                          </div>
                          <AnimatedNumber
                            value={item.price * item.quantity}
                            format={(n) => formatCurrency(n)}
                            durationMs={160}
                            className="font-semibold text-text-primary tabular-nums"
                          />
                        </div>
                        <div className="mt-4 flex items-center gap-2">
                          <Button
                            size="icon"
                            variant="ghost"
                            className="rounded-full"
                            onClick={() => {
                              setSelectedCartKey(item.key);
                              const willRemove = item.quantity <= 1;
                              decrementItem(item.key);
                              if (willRemove) {
                                toast.info("Removed from cart", {
                                  message: item.name,
                                  durationMs: 3200,
                                  action: {
                                    label: "Undo",
                                    onClick: () => restoreCartItem(item, 1)
                                  }
                                });
                              } else {
                                toast.info("Quantity updated", { message: item.name, durationMs: 2000 });
                              }
                            }}
                            aria-label={`Decrease ${item.name}`}
                          >
                            -
                          </Button>
                          <div className="relative flex h-9 min-w-12 items-center justify-center overflow-hidden rounded-full border border-border-subtle bg-bg-surface px-3 text-sm font-semibold text-text-primary">
                            <AnimatePresence mode="wait" initial={false}>
                              <motion.span
                                key={item.quantity}
                                initial={{ y: -8, opacity: 0 }}
                                animate={{ y: 0, opacity: 1 }}
                                exit={{ y: 8, opacity: 0 }}
                                transition={{ duration: motionTokens.durations.fast, ease: motionTokens.easing }}
                              >
                                {item.quantity}
                              </motion.span>
                            </AnimatePresence>
                          </div>
                          <Button
                            size="icon"
                            variant="secondary"
                            className="rounded-full"
                            onClick={() => {
                              setSelectedCartKey(item.key);
                              incrementItem(item.key);
                              toast.info("Quantity updated", { message: item.name, durationMs: 2000 });
                            }}
                            aria-label={`Increase ${item.name}`}
                          >
                            +
                          </Button>
                        </div>
                      </motion.div>
                    ))}
                  </AnimatePresence>
                )}
              </div>

              <div className="rounded-[22px] border border-border-subtle bg-bg-surface p-4">
                <div className="flex items-center justify-between text-sm text-text-secondary">
                  <span>Subtotal</span>
                  <AnimatedNumber
                    value={subtotal}
                    format={(n) => formatCurrency(n)}
                    durationMs={180}
                    className="font-medium text-text-primary tabular-nums"
                  />
                </div>
                {staffMeal ? (
                  <div className="mt-2 flex items-center justify-between text-sm text-amber-700">
                    <span>NC (no charge)</span>
                    <span className="font-medium tabular-nums">−{formatCurrency(cartNcValue)}</span>
                  </div>
                ) : null}
                <div className="mt-2 flex items-center justify-between text-sm text-text-secondary">
                  <span>Tax</span>
                  <AnimatedNumber
                    value={cartTax}
                    format={(n) => formatCurrency(n)}
                    durationMs={180}
                    className="font-medium text-text-primary tabular-nums"
                  />
                </div>
                {cartDiscount > 0 ? (
                  <div className="mt-2 flex items-center justify-between text-sm text-emerald-700">
                    <span>
                      Discount
                      {discountMode === "percent" ? ` (${Math.min(100, discountInput)}%)` : ""}
                    </span>
                    <span className="font-medium tabular-nums">−{formatCurrency(cartDiscount)}</span>
                  </div>
                ) : null}
                <div className="mt-4 flex items-center justify-between border-t border-border-subtle pt-4">
                  <span className="text-base font-semibold text-text-primary">Total</span>
                  <AnimatedNumber
                    value={cartPayable}
                    format={(n) => formatCurrency(n)}
                    durationMs={220}
                    className="text-xl font-bold tracking-[-0.02em] text-text-primary tabular-nums"
                  />
                </div>
              </div>

              <div className="space-y-3 rounded-2xl border border-border-subtle bg-white p-3">
                <label className="flex items-center gap-2 text-sm font-medium text-text-primary">
                  <input
                    type="checkbox"
                    checked={staffMeal}
                    onChange={(event) => setStaffMeal(event.target.checked)}
                    className="size-4 rounded border-border-subtle"
                  />
                  NC — no charge
                  <span className="text-xs font-normal text-text-muted">
                    {runningOrder ? "(items being added)" : "(whole order)"}
                  </span>
                </label>
                {staffMeal ? (
                  <Input
                    className="h-9 rounded-xl text-sm"
                    value={ncReason}
                    maxLength={120}
                    onChange={(event) => setNcReason(event.target.value)}
                    placeholder="NC reason — staff meal, owner's guest…"
                  />
                ) : null}

                <div className="space-y-2 border-t border-border-subtle pt-3">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-text-primary">
                      Discount
                      {runningOrder ? <span className="ml-1 text-xs font-normal text-text-muted">(on the bill)</span> : null}
                    </p>
                    <div className="flex overflow-hidden rounded-lg border border-border-subtle text-xs font-semibold">
                      {(["flat", "percent"] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setDiscountMode(mode)}
                          className={[
                            "cursor-pointer px-2.5 py-1 transition",
                            discountMode === mode ? "bg-text-primary text-white" : "bg-white text-text-secondary hover:bg-bg-surface"
                          ].join(" ")}
                        >
                          {mode === "flat" ? "₹" : "%"}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <Input
                      className="h-9 flex-1 rounded-xl text-sm"
                      type="number"
                      min={0}
                      max={discountMode === "percent" ? 100 : undefined}
                      step="0.01"
                      inputMode="decimal"
                      value={discountValue}
                      disabled={!runningOrder && staffMeal}
                      onChange={(event) => setDiscountValue(event.target.value)}
                      placeholder={discountMode === "percent" ? "e.g. 10 (%)" : "e.g. 50 (₹)"}
                    />
                    {runningOrder ? (
                      <Button
                        variant="secondary"
                        className="h-9 rounded-xl px-3 text-xs"
                        disabled={discountApplying || checkoutProcessing}
                        aria-busy={discountApplying}
                        onClick={() => void applyDiscountToBill(runningOrder.id)}
                      >
                        {discountApplying ? "Applying…" : discountInput > 0 ? "Apply to bill" : "Clear"}
                      </Button>
                    ) : null}
                  </div>
                  {discountInput > 0 && !(staffMeal && !runningOrder) ? (
                    <Input
                      className="h-9 rounded-xl text-sm"
                      value={discountReason}
                      maxLength={120}
                      onChange={(event) => setDiscountReason(event.target.value)}
                      placeholder="Discount reason (optional)"
                    />
                  ) : null}
                </div>
              </div>

              {runningOrder ? (
                <div className="rounded-2xl border border-border-subtle bg-bg-surface p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">
                      Running bill
                    </p>
                    <p className="text-xs font-semibold text-text-primary">{runningOrder.orderNumber}</p>
                  </div>
                  <div className="mt-2 space-y-1">
                    {(runningOrder.items ?? []).map((line, index) => (
                      <div
                        key={`${line.nameSnapshot}-${index}`}
                        className="flex items-start justify-between gap-2 text-xs"
                      >
                        <span className="min-w-0 flex-1 truncate text-text-primary">
                          {line.quantity} × {line.nameSnapshot}
                        </span>
                        <span className="tabular-nums text-text-secondary">
                          {line.isComplimentary ? (
                            <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-700">NC</span>
                          ) : (
                            formatCurrency(line.lineTotal ?? 0)
                          )}
                        </span>
                      </div>
                    ))}
                    {(runningOrder.items ?? []).length === 0 ? (
                      <p className="text-xs text-text-muted">No items on this bill yet.</p>
                    ) : null}
                  </div>
                  {(runningOrder.complimentaryTotal ?? 0) > 0 ? (
                    <div className="mt-2 flex items-center justify-between border-t border-border-subtle pt-2 text-xs text-amber-700">
                      <span>NC value (not charged)</span>
                      <span className="tabular-nums">{formatCurrency(runningOrder.complimentaryTotal ?? 0)}</span>
                    </div>
                  ) : null}
                  {(runningOrder.pricing?.discount ?? 0) > 0 ? (
                    <div className="mt-1 flex items-center justify-between text-xs text-emerald-700">
                      <span>
                        Discount{runningOrder.discountPercent ? ` (${runningOrder.discountPercent}%)` : ""}
                      </span>
                      <span className="tabular-nums">−{formatCurrency(runningOrder.pricing?.discount ?? 0)}</span>
                    </div>
                  ) : null}
                  <div className="mt-2 flex items-center justify-between border-t border-border-subtle pt-2 text-sm">
                    <span className="font-semibold text-text-secondary">Bill total</span>
                    <span className="font-bold text-text-primary tabular-nums">
                      {formatCurrency(runningOrder.pricing?.grandTotal ?? 0)}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-text-muted capitalize">
                    {(runningOrder.status ?? "").replaceAll("_", " ")} · {runningOrder.paymentStatus}
                    {(runningOrder as unknown as { waiterName?: string }).waiterName
                      ? ` · ${(runningOrder as unknown as { waiterName?: string }).waiterName}`
                      : ""}
                  </p>
                </div>
              ) : null}

              {runningOrder ? (
                <div className="space-y-2">
                  <Button
                    variant="secondary"
                    className="h-11 w-full rounded-2xl"
                    disabled={kotLoading || checkoutProcessing}
                    aria-busy={kotLoading}
                    onClick={() => void sendKot(runningOrder.id)}
                  >
                    {kotLoading ? "Sending…" : `Send KOT · ${runningOrder.orderNumber}`}
                  </Button>
                  <Button
                    className="h-11 w-full rounded-2xl"
                    disabled={checkoutProcessing || items.length > 0}
                    title={items.length > 0 ? "Add or clear the cart items first" : undefined}
                    onClick={() => {
                      setSettleFromCheckout(true);
                      setSettleOrderId(runningOrder.id);
                    }}
                  >
                    Settle bill · {formatCurrency(runningOrder.pricing?.grandTotal ?? 0)}
                  </Button>
                  <Button
                    variant="secondary"
                    className="h-11 w-full rounded-2xl"
                    disabled={checkoutProcessing}
                    onClick={() => void beginOrderEdit(runningOrder)}
                  >
                    Edit order · {runningOrder.orderNumber}
                  </Button>
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-3">
                <Button
                  variant="secondary"
                  className="h-11 rounded-2xl"
                  disabled={checkoutProcessing || printBillLoading}
                  onClick={() => {
                    reset();
                    clearBillAdjustments();
                  }}
                >
                  Clear cart
                </Button>
                <Button
                  variant="secondary"
                  className="h-11 rounded-2xl"
                  disabled={checkoutProcessing || printBillLoading || items.length === 0}
                  aria-busy={printBillLoading}
                  onClick={printBill}
                >
                  {printBillLoading ? (
                    <span className="flex w-full items-center justify-center gap-2">
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden />
                      Preparing print…
                    </span>
                  ) : (
                    "Print bill"
                  )}
                </Button>
              </div>

              <Button
                className="h-12 w-full rounded-2xl bg-accent-primary hover:bg-accent-primary-hover"
                disabled={
                  checkoutProcessing ||
                  printBillLoading ||
                  isPending ||
                  items.length === 0 ||
                  (checkoutPaymentStatus === "paid" && !runningOrder && !paymentMethod && !staffMeal && cartPayable > 0)
                }
                aria-busy={checkoutProcessing}
                onClick={placeOrderAndPayment}
              >
                {checkoutProcessing ? (
                  <span className="flex w-full items-center justify-center gap-2">
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden />
                    {checkoutPaymentStatus === "paid" ? "Processing…" : "Saving…"}
                  </span>
                ) : checkoutPaymentStatus === "paid" ? (
                  paymentMethod === "room"
                    ? "Charge to room & print"
                    : paymentMethod === "cash" || paymentMethod === "upi" || paymentMethod === "card"
                      ? `Paid by ${paymentMethod === "cash" ? "Cash" : paymentMethod.toUpperCase()} & print`
                      : paymentMethod === "split"
                        ? "Place order & split payment"
                        : "Charge & print bill"
                ) : runningOrder ? (
                  `Add to ${runningOrder.orderNumber}`
                ) : (
                  "Save unpaid order"
                )}
              </Button>
            </CardContent>
          </Card>
          </motion.div>
        </aside>
      </div>

                    </div>

      {/* Paytm payments still waiting (e.g. after a page reload) */}
      {(() => {
        const waiting = liveOrders.filter((order) => (order.pendingPaise ?? 0) > 0 && order.paymentStatus !== "paid");
        if (!waiting.length || settleOrderId) return null;
        return (
          <div className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 shadow-lg">
            <Loader2 className="h-4 w-4 animate-spin" />
            Paytm payment pending on {waiting[0].orderNumber}
            <button
              type="button"
              className="cursor-pointer rounded-lg bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white"
              onClick={() => {
                setSettleFromCheckout(false);
                setSettleOrderId(waiting[0].id);
              }}
            >
              Open
            </button>
          </div>
        );
      })()}

      {/* Order summary (from a table card on the floor) */}
      <Modal
        open={summaryView !== null}
        onClose={() => setSummaryView(null)}
        title={summaryView ? `Table ${summaryView.tableNo} · ${summaryView.order.orderNumber}` : "Order"}
        description={
          summaryView
            ? [
                summaryView.order.tokenNumber ? `Token #${summaryView.order.tokenNumber}` : "",
                (summaryView.order as unknown as { waiterName?: string }).waiterName
                  ? `Waiter: ${(summaryView.order as unknown as { waiterName?: string }).waiterName}`
                  : "",
                summaryView.order.createdAt
                  ? new Date(summaryView.order.createdAt).toLocaleString("en-IN", {
                      day: "2-digit",
                      month: "short",
                      hour: "2-digit",
                      minute: "2-digit"
                    })
                  : ""
              ]
                .filter(Boolean)
                .join(" · ")
            : undefined
        }
        className="max-w-lg"
      >
        {summaryView ? (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <Badge variant={summaryView.order.status === "completed" ? "success" : "neutral"} className="capitalize">
                {summaryView.order.status}
              </Badge>
              <Badge
                variant={summaryView.order.paymentStatus === "paid" ? "success" : "warning"}
                className="capitalize"
              >
                {summaryView.order.paymentStatus}
              </Badge>
            </div>

            <div className="rounded-2xl border border-border-subtle bg-bg-surface p-3">
              {(summaryView.order.items ?? []).length === 0 ? (
                <p className="text-sm text-text-secondary">No items on this order.</p>
              ) : (
                <ul className="divide-y divide-border-subtle">
                  {(summaryView.order.items ?? []).map((item, index) => (
                    <li key={`${item.nameSnapshot}-${index}`} className="flex items-start justify-between gap-3 py-2 text-sm">
                      <div className="min-w-0">
                        <p className="font-medium text-text-primary">
                          {item.quantity} × {item.nameSnapshot}
                        </p>
                        {item.notes ? <p className="text-xs text-text-muted">{item.notes}</p> : null}
                      </div>
                      <span className="shrink-0 tabular-nums text-text-secondary">
                        {item.isComplimentary ? (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-700">NC</span>
                        ) : (
                          formatCurrency(item.lineTotal ?? 0)
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-1.5 rounded-2xl border border-border-subtle bg-white p-3 text-sm">
              <div className="flex justify-between text-text-secondary">
                <span>Subtotal</span>
                <span className="tabular-nums">{formatCurrency(summaryView.order.pricing?.subtotal ?? 0)}</span>
              </div>
              {(summaryView.order.complimentaryTotal ?? 0) > 0 ? (
                <div className="flex justify-between text-amber-700">
                  <span>NC (not charged){summaryView.order.ncReason ? ` · ${summaryView.order.ncReason}` : ""}</span>
                  <span className="tabular-nums">{formatCurrency(summaryView.order.complimentaryTotal ?? 0)}</span>
                </div>
              ) : null}
              {(summaryView.order.pricing?.tax ?? 0) > 0 ? (
                <div className="flex justify-between text-text-secondary">
                  <span>Tax</span>
                  <span className="tabular-nums">{formatCurrency(summaryView.order.pricing?.tax ?? 0)}</span>
                </div>
              ) : null}
              {(summaryView.order.pricing?.discount ?? 0) > 0 ? (
                <div className="flex justify-between text-emerald-700">
                  <span>Discount{summaryView.order.discountPercent ? ` (${summaryView.order.discountPercent}%)` : ""}</span>
                  <span className="tabular-nums">−{formatCurrency(summaryView.order.pricing?.discount ?? 0)}</span>
                </div>
              ) : null}
              <div className="flex justify-between border-t border-border-subtle pt-2 text-base font-bold text-text-primary">
                <span>Total</span>
                <span className="tabular-nums">{formatCurrency(summaryView.order.pricing?.grandTotal ?? 0)}</span>
              </div>
              {summaryView.paidPaise > 0 ? (
                <div className="flex justify-between text-emerald-700">
                  <span>Paid</span>
                  <span className="tabular-nums">{formatCurrency(summaryView.paidPaise / 100)}</span>
                </div>
              ) : null}
              {summaryView.order.paymentStatus !== "paid" ? (
                <div className="flex justify-between font-semibold text-text-primary">
                  <span>Remaining</span>
                  <span className="tabular-nums">{formatCurrency(summaryView.remainingPaise / 100)}</span>
                </div>
              ) : null}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <Button
                variant="secondary"
                className="h-11 rounded-2xl"
                onClick={() =>
                  void printInvoice(
                    summaryView.order,
                    restaurant?.name ?? "Restaurant",
                    restaurant?.settings?.gstin,
                    (restaurant as any)?.id || (restaurant as any)?._id
                  )
                }
              >
                Print bill
              </Button>
              <Button
                variant="secondary"
                className="h-11 rounded-2xl"
                onClick={() => {
                  const order = summaryView.order;
                  setSummaryView(null);
                  void beginOrderEdit(order);
                }}
              >
                Edit order
              </Button>
              <Button
                variant="secondary"
                className="h-11 rounded-2xl"
                disabled={summaryView.order.status === "cancelled" || summaryView.order.paymentStatus === "paid"}
                onClick={() => {
                  const tableNumber = summaryView.tableNo;
                  setSummaryView(null);
                  router.push(`/orders/table/${encodeURIComponent(tableNumber)}`);
                }}
              >
                Add items
              </Button>
              <Button
                className="h-11 rounded-2xl"
                disabled={summaryView.order.status === "cancelled" || summaryView.order.paymentStatus === "paid"}
                onClick={() => {
                  const id = summaryView.order.id;
                  setSummaryView(null);
                  setSettleFromCheckout(false);
                  setSettleOrderId(id);
                }}
              >
                Settle bill
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>

      <PaymentDialog
        orderId={settleOrderId}
        open={settleOrderId !== null}
        initialMethod={settleInitialMethod}
        onClose={() => {
          setSettleOrderId(null);
          setSettleInitialMethod(undefined);
          void refreshLiveOrders();
        }}
        onSettled={(summary) => void handleSettled(summary)}
      />

      {/* Edit order modal */}
      <Modal
        open={editingOrderId !== null}
        title="Edit order"
        description={editingOrderId ? `Update items, pricing, and order details.` : undefined}
        onClose={() => {
          setEditingOrderId(null);
          setEditingTableNo("");
          setEditingOrderType("dine_in");
          setEditingStatus("draft");
          setEditingPaymentStatus("unpaid");
          setEditingCustomerName("");
          setEditingCustomerPhone("");
          setEditingItems([]);
          setEditingPricingBase({ tax: 0, serviceCharge: 0, discount: 0 });
        }}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setEditingOrderId(null);
                setEditingTableNo("");
                setEditingOrderType("dine_in");
                setEditingStatus("draft");
                setEditingPaymentStatus("unpaid");
                setEditingCustomerName("");
                setEditingCustomerPhone("");
                setEditingItems([]);
                setEditingPricingBase({ tax: 0, serviceCharge: 0, discount: 0 });
              }}
            >
              Cancel
            </Button>
            <Button
              variant="secondary"
              className="border-red-200 text-red-600 hover:bg-red-50 hover:border-red-300"
              onClick={() => {
                if (editingOrderId && confirm("Delete this order?")) {
                  removeOrder(editingOrderId);
                }
              }}
            >
              Delete
            </Button>
            <Button onClick={() => editingOrderId && saveOrder(editingOrderId)}>
              Save changes
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-sm font-semibold text-text-primary">Order type</label>
              <select
                className="h-11 w-full rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none"
                value={editingOrderType}
                onChange={(e) => setEditingOrderType(e.target.value as "dine_in" | "takeaway")}
              >
                <option value="dine_in">Dine in</option>
                <option value="takeaway">Takeaway</option>
              </select>
            </div>
            <div>
              <label className="block text-sm font-semibold text-text-primary mb-1">Table No.</label>
              <Input
                className="h-11 rounded-2xl"
                value={editingTableNo}
                onChange={(e) => setEditingTableNo(e.target.value)}
                placeholder="e.g. 04"
                disabled={editingOrderType !== "dine_in"}
              />
            </div>
          </div>
          {editingWaiterName ? (
            <div className="flex items-center justify-between rounded-xl border border-border-subtle bg-bg-surface px-3 py-2">
              <p className="text-xs text-text-secondary">Taken by waiter</p>
              <p className="text-sm font-semibold text-text-primary">{editingWaiterName}</p>
            </div>
          ) : (
            <div>
              <label className="mb-1 block text-sm font-semibold text-text-primary">Waiter</label>
              <select
                className="h-11 w-full rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none"
                value={editingWaiterId}
                onChange={(e) => setEditingWaiterId(e.target.value)}
              >
                <option value="">Not assigned</option>
                {waiters.map((waiter) => (
                  <option key={waiter.id} value={waiter.id}>
                    {waiter.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {editingStatus === "cancelled" ? (
            <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800">
              Cancelling requires customer name, a 10-digit phone, and the waiter. Details are pre-filled from the order.
            </p>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-semibold text-text-primary mb-1">Customer name</label>
              <Input
                className="h-11 rounded-2xl"
                value={editingCustomerName}
                onChange={(e) => setEditingCustomerName(e.target.value)}
                placeholder="Walk-in"
              />
            </div>
            <div>
              <label className="block text-sm font-semibold text-text-primary mb-1">Customer phone</label>
              <Input
                className="h-11 rounded-2xl"
                value={editingCustomerPhone}
                onChange={(e) => setEditingCustomerPhone(e.target.value)}
                placeholder="Optional"
              />
            </div>
          </div>
          <div>
            <label className="block text-sm font-semibold text-text-primary mb-1">Status</label>
                          <select
              className="h-11 w-full rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none"
                            value={editingStatus}
              onChange={(e) => setEditingStatus(e.target.value)}
                          >
                            <option value="draft">Draft</option>
                            <option value="placed">Placed</option>
                            <option value="preparing">Preparing</option>
                            <option value="ready">Ready</option>
                            <option value="completed">Completed</option>
                            <option value="cancelled">Cancelled</option>
                          </select>
          </div>
          <div>
            <label className="block text-sm font-semibold text-text-primary mb-1">Payment status</label>
                          <select
              className="h-11 w-full rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none"
                            value={editingPaymentStatus}
              onChange={(e) => setEditingPaymentStatus(e.target.value)}
                          >
                            <option value="unpaid">Unpaid</option>
                            <option value="partial">Partial</option>
                            <option value="paid">Paid</option>
                            <option value="refunded">Refunded</option>
                          </select>
          </div>
          <div>
            <label className="block text-sm font-semibold text-text-primary mb-1">Payment method</label>
            <select
              className="h-11 w-full rounded-2xl border border-border-subtle bg-white px-4 text-sm text-text-primary outline-none disabled:opacity-60"
              value={editingPaymentMethod}
              disabled={editingPaymentStatus !== "paid"}
              onChange={(e) => setEditingPaymentMethod(e.target.value)}
            >
              <option value="">—</option>
              <option value="cash">Cash</option>
              <option value="upi">UPI</option>
              <option value="card">Card</option>
              <option value="wallet">Wallet</option>
            </select>
            {editingPaymentStatus === "paid" && editingPaymentStatusOriginal !== "paid" ? (
              <p className="mt-1 text-xs text-text-muted">Saving opens the Settle window to take the payment (Cash / Paytm EDC / Split).</p>
            ) : editingPaymentStatus !== "paid" ? (
              <p className="mt-1 text-xs text-text-muted">Only for correcting the method on an already-paid bill.</p>
            ) : null}
          </div>
          <div>
            <label className="mb-1 block text-sm font-semibold text-text-primary">Items</label>
            <div className="space-y-2 rounded-2xl border border-border-subtle bg-bg-surface p-3">
              {editingItems.length === 0 ? (
                <p className="text-sm text-text-secondary">No items in this order.</p>
              ) : null}
              {editingItems.map((item, idx) => (
                <div key={`${item.menuItemId}-${idx}`} className="rounded-xl border border-border-subtle bg-white p-3">
                  <div className="grid grid-cols-[1.6fr_0.8fr_0.8fr_auto] gap-2">
                    <Input
                      className="h-10 rounded-xl"
                      value={item.nameSnapshot}
                      onChange={(e) =>
                        setEditingItems((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, nameSnapshot: e.target.value } : it))
                        )
                      }
                      placeholder="Item name"
                    />
                    <Input
                      className="h-10 rounded-xl"
                      type="number"
                      min={0}
                      step="0.01"
                      value={item.priceSnapshot}
                      onChange={(e) =>
                        setEditingItems((prev) =>
                          prev.map((it, i) =>
                            i === idx
                              ? {
                                  ...it,
                                  priceSnapshot: Number(e.target.value || 0),
                                  lineTotal: Number(e.target.value || 0) * it.quantity
                                }
                              : it
                          )
                        )
                      }
                    />
                    <Input
                      className="h-10 rounded-xl"
                      type="number"
                      min={1}
                      step="1"
                      value={item.quantity}
                      onChange={(e) =>
                        setEditingItems((prev) =>
                          prev.map((it, i) =>
                            i === idx
                              ? {
                                  ...it,
                                  quantity: Math.max(1, Number(e.target.value || 1)),
                                  lineTotal: it.priceSnapshot * Math.max(1, Number(e.target.value || 1))
                                }
                              : it
                          )
                        )
                      }
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      className="h-10 rounded-xl border-red-200 px-3 text-red-600 hover:border-red-300 hover:bg-red-50"
                      onClick={() => setEditingItems((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      Remove
                    </Button>
                  </div>
                  <Input
                    className="mt-2 h-10 rounded-xl"
                    value={item.notes ?? ""}
                    onChange={(e) =>
                      setEditingItems((prev) =>
                        prev.map((it, i) => (i === idx ? { ...it, notes: e.target.value } : it))
                      )
                    }
                    placeholder="Notes (optional)"
                  />
                  <label className="mt-2 flex items-center gap-2 text-xs font-medium text-text-secondary">
                    <input
                      type="checkbox"
                      checked={Boolean(item.isComplimentary)}
                      onChange={(e) =>
                        setEditingItems((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, isComplimentary: e.target.checked } : it))
                        )
                      }
                      className="size-4 rounded border-border-subtle"
                    />
                    NC — no charge (manager only)
                  </label>
                </div>
              ))}
              <div className="grid grid-cols-2 gap-3 pt-2 text-sm">
                <label className="space-y-1">
                  <span className="block text-xs font-semibold text-text-secondary">Tax (₹)</span>
                  <Input
                    className="h-10 rounded-xl bg-white"
                    type="number"
                    min={0}
                    step="0.01"
                    value={editingPricingBase.tax}
                    onChange={(e) =>
                      setEditingPricingBase((prev) => ({ ...prev, tax: Number(e.target.value || 0) }))
                    }
                    placeholder="Tax"
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-xs font-semibold text-text-secondary">Service charge (₹)</span>
                  <Input
                    className="h-10 rounded-xl bg-white"
                    type="number"
                    min={0}
                    step="0.01"
                    value={editingPricingBase.serviceCharge}
                    onChange={(e) =>
                      setEditingPricingBase((prev) => ({ ...prev, serviceCharge: Number(e.target.value || 0) }))
                    }
                    placeholder="Service charge"
                  />
                </label>
                <label className="space-y-1">
                  <span className="block text-xs font-semibold text-text-secondary">Discount (₹)</span>
                  <Input
                    className="h-10 rounded-xl bg-white"
                    type="number"
                    min={0}
                    step="0.01"
                    value={editingPricingBase.discount}
                    onChange={(e) =>
                      setEditingPricingBase((prev) => ({ ...prev, discount: Number(e.target.value || 0) }))
                    }
                    placeholder="Discount"
                  />
                </label>
                <div />
                <div className="rounded-xl border border-border-subtle bg-white px-3 py-2">
                  Subtotal:{" "}
                  <span className="font-semibold">
                    {formatCurrency(
                      editingItems.reduce((sum, item) => sum + (item.isComplimentary ? 0 : item.priceSnapshot * item.quantity), 0)
                    )}
                  </span>
                </div>
                <div className="rounded-xl border border-border-subtle bg-white px-3 py-2">
                  Grand Total:{" "}
                  <span className="font-semibold">
                    {formatCurrency(
                      Math.max(
                        0,
                        editingItems.reduce((sum, item) => sum + (item.isComplimentary ? 0 : item.priceSnapshot * item.quantity), 0) +
                          (editingPricingBase.tax ?? 0) +
                          (editingPricingBase.serviceCharge ?? 0) -
                          (editingPricingBase.discount ?? 0)
                      )
                    )}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </Modal>

      <TablePickerModal
        open={tablePickerOpen}
        onClose={() => setTablePickerOpen(false)}
        currentTableNo={tableNo}
        onSelect={(table: PosTable) => {
          setSelectedTableId(table.id);
          setTableNo(table.number);
          setTablePickerOpen(false);
          toast.success("Table selected", {
            message: `Table ${table.number}`,
            durationMs: 1800
          });
        }}
      />

      <Modal
      open={variantModalOpen}
      title="Choose a variant"
      description={variantTargetItem ? `Select a variant for ${variantTargetItem.name}` : undefined}
      onClose={() => {
        setVariantModalOpen(false);
        setVariantTargetItem(null);
        setSelectedVariantId("");
      }}
      footer={
        <>
                          <Button
            variant="secondary"
                            onClick={() => {
              setVariantModalOpen(false);
              setVariantTargetItem(null);
              setSelectedVariantId("");
                            }}
                          >
                            Cancel
                          </Button>
          <Button onClick={confirmVariantSelection} disabled={!selectedVariantId}>
            Add to cart
                          </Button>
                        </>
      }
    >
      {variantTargetItem?.variants?.length ? (
        <div className="space-y-3">
          <label
            className={[
              "flex cursor-pointer items-center justify-between gap-4 rounded-2xl border px-4 py-3",
              selectedVariantId === BASE_VARIANT_SENTINEL
                ? "border-border-strong bg-bg-surface"
                : "border-border-subtle bg-white hover:bg-bg-surface"
            ].join(" ")}
          >
            <div className="flex items-center gap-3">
              <input
                type="radio"
                name="variant"
                checked={selectedVariantId === BASE_VARIANT_SENTINEL}
                onChange={() => setSelectedVariantId(BASE_VARIANT_SENTINEL)}
              />
              <div>
                <p className="font-semibold text-text-primary">Base item</p>
                <p className="text-sm text-text-secondary">No variant</p>
              </div>
            </div>
            <div className="text-sm font-semibold text-text-primary">
              {formatCurrency(variantTargetItem.price)}
            </div>
          </label>

          {variantTargetItem.variants
            .slice()
            .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
            .map((variant) => {
              const effectivePrice = getEffectivePrice(variantTargetItem, variant.id);
              return (
                <label
                  key={variant.id}
                  className={[
                    "flex cursor-pointer items-center justify-between gap-4 rounded-2xl border px-4 py-3",
                    selectedVariantId === variant.id
                      ? "border-border-strong bg-bg-surface"
                      : "border-border-subtle bg-white hover:bg-bg-surface"
                  ].join(" ")}
                >
                  <div className="flex items-center gap-3">
                    <input
                      type="radio"
                      name="variant"
                      checked={selectedVariantId === variant.id}
                      onChange={() => setSelectedVariantId(variant.id)}
                    />
                    <div>
                      <p className="font-semibold text-text-primary">
                        {variant.groupName}: {variant.optionName}
                      </p>
                      <p className="text-sm text-text-secondary">{variant.variantType}</p>
                    </div>
                  </div>
                  <div className="text-sm font-semibold text-text-primary">
                    {formatCurrency(effectivePrice)}
                </div>
                </label>
              );
            })}
            </div>
      ) : (
        <p className="text-sm text-text-secondary">No variants available.</p>
      )}
      </Modal>
    </>
  );
}
