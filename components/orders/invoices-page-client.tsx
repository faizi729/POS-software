"use client";

import { useMemo, useState } from "react";
import { Download, Printer, Search } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "@/lib/toast";
import { formatCurrency } from "@/lib/utils/format";

export type InvoiceRow = {
  id: string;
  orderNumber: string;
  tokenNumber: number;
  status: string;
  paymentStatus: string;
  tableNo: string;
  waiterName: string;
  customer: { name: string; phone: string };
  itemCount: number;
  total: number;
  createdAt: string;
};

function toDateStr(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function resolveRange(preset: string): { start: string; end: string } {
  const now = new Date();
  const end = toDateStr(now);
  const daysAgo = (days: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() - days);
    return toDateStr(d);
  };
  const monthStart = (offset: number) => toDateStr(new Date(now.getFullYear(), now.getMonth() + offset, 1));
  const monthEnd = (offset: number) => toDateStr(new Date(now.getFullYear(), now.getMonth() + offset + 1, 0));

  switch (preset) {
    case "today":
      return { start: end, end };
    case "week":
      return { start: daysAgo(6), end };
    case "biweekly":
      return { start: daysAgo(13), end };
    case "month":
      return { start: monthStart(0), end };
    case "lastMonth":
      return { start: monthStart(-1), end: monthEnd(-1) };
    case "last2Months":
      return { start: monthStart(-2), end };
    case "last3Months":
      return { start: monthStart(-3), end };
    case "all":
      return { start: "", end: "" };
    case "30days":
    default:
      return { start: daysAgo(29), end };
  }
}

function downloadCsv(filename: string, headers: string[], rows: string[][]) {
  const escape = (v: string) => (v.includes(",") || v.includes('"') ? `"${v.replace(/"/g, '""')}"` : v);
  const csv = [headers.map(escape).join(","), ...rows.map((r) => r.map(escape).join(","))].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function InvoicesPageClient({
  orders,
  restaurantId,
  restaurantName,
  gstin
}: {
  orders: InvoiceRow[];
  restaurantId: string;
  restaurantName: string;
  gstin: string;
}) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("completed");
  const [paymentFilter, setPaymentFilter] = useState("all");
  const [preset, setPreset] = useState("30days");
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");
  const [sort, setSort] = useState("date:desc");
  const [printingId, setPrintingId] = useState<string | null>(null);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = orders.filter((row) => {
      if (statusFilter !== "all" && row.status !== statusFilter) return false;
      if (paymentFilter !== "all" && row.paymentStatus !== paymentFilter) return false;
      if (q) {
        const hay = [row.orderNumber, row.tokenNumber, row.tableNo, row.customer.name, row.customer.phone, row.waiterName]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const { start, end } = preset === "custom" ? { start: customStart, end: customEnd } : resolveRange(preset);
    if (start) list = list.filter((row) => row.createdAt.slice(0, 10) >= start);
    if (end) list = list.filter((row) => row.createdAt.slice(0, 10) <= end);

    const [key, dir] = sort.split(":");
    const sign = dir === "asc" ? 1 : -1;
    return [...list].sort((a, b) =>
      key === "total" ? (a.total - b.total) * sign : a.createdAt.localeCompare(b.createdAt) * sign
    );
  }, [orders, query, statusFilter, paymentFilter, preset, customStart, customEnd, sort]);

  const invoiceTotal = rows.reduce((sum, row) => sum + row.total, 0);

  async function printRow(row: InvoiceRow) {
    if (row.status !== "completed") {
      toast.error("Invoice is only available for completed orders", { durationMs: 3000 });
      return;
    }
    setPrintingId(row.id);
    try {
      const res = await fetch(`/api/orders/${row.id}`, { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.data) throw new Error("Could not load the invoice");
      const { printInvoice } = await import("@/components/orders/order-screen-live");
      await printInvoice(json.data, restaurantName, gstin || undefined, restaurantId);
    } catch (error) {
      toast.error("Couldn’t print invoice", {
        message: error instanceof Error ? error.message : "Try again",
        durationMs: 3200
      });
    } finally {
      setPrintingId(null);
    }
  }

  function exportCsv() {
    if (!rows.length) return;
    downloadCsv(
      `invoices-${preset}.csv`,
      ["Invoice", "Token", "Date", "Table", "Waiter", "Customer", "Phone", "Items", "Total", "Status", "Payment"],
      rows.map((row) => [
        row.orderNumber,
        String(row.tokenNumber),
        row.createdAt,
        row.tableNo,
        row.waiterName,
        row.customer.name,
        row.customer.phone,
        String(row.itemCount),
        row.total.toFixed(2),
        row.status,
        row.paymentStatus
      ])
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <p className="label-text">Billing records</p>
          <h2 className="mt-1 text-2xl font-bold tracking-tight text-text-primary">Invoices</h2>
        </div>
        <Button variant="secondary" className="h-10" onClick={exportCsv} disabled={!rows.length}>
          <Download className="mr-2 h-4 w-4" /> Export CSV
        </Button>
      </div>

      <Card>
        <CardContent className="p-4">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <p className="text-xs font-semibold text-text-secondary">Search</p>
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                <input
                  className="h-10 w-56 rounded-xl border border-border-subtle bg-white pl-9 pr-3 text-sm text-text-primary outline-none"
                  placeholder="Invoice, token, table, phone"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-semibold text-text-secondary">Range</p>
              <select
                className="h-10 rounded-xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none"
                value={preset}
                onChange={(e) => setPreset(e.target.value)}
              >
                <option value="30days">Last 30 days</option>
                <option value="today">Today</option>
                <option value="week">Last 7 days</option>
                <option value="biweekly">Last 14 days</option>
                <option value="month">This month</option>
                <option value="lastMonth">Last month</option>
                <option value="last2Months">Last 2 months</option>
                <option value="last3Months">Last 3 months</option>
                <option value="all">All time</option>
                <option value="custom">Custom dates</option>
              </select>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-semibold text-text-secondary">From</p>
              <input
                type="date"
                className="h-10 rounded-xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none"
                value={preset === "custom" ? customStart : ""}
                onChange={(e) => {
                  setPreset("custom");
                  setCustomStart(e.target.value);
                }}
              />
            </div>
            <div className="space-y-1">
              <p className="text-xs font-semibold text-text-secondary">To</p>
              <input
                type="date"
                className="h-10 rounded-xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none"
                value={preset === "custom" ? customEnd : ""}
                onChange={(e) => {
                  setPreset("custom");
                  setCustomEnd(e.target.value);
                }}
              />
            </div>
            <div className="space-y-1">
              <p className="text-xs font-semibold text-text-secondary">Status</p>
              <select
                className="h-10 rounded-xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none capitalize"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="completed">Completed</option>
                <option value="all">All statuses</option>
                <option value="placed">Placed</option>
                <option value="preparing">Preparing</option>
                <option value="ready">Ready</option>
                <option value="cancelled">Cancelled</option>
              </select>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-semibold text-text-secondary">Payment</p>
              <select
                className="h-10 rounded-xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none capitalize"
                value={paymentFilter}
                onChange={(e) => setPaymentFilter(e.target.value)}
              >
                <option value="all">All</option>
                <option value="paid">Paid</option>
                <option value="partial">Partial</option>
                <option value="unpaid">Unpaid</option>
                <option value="refunded">Refunded</option>
              </select>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-semibold text-text-secondary">Sort by</p>
              <select
                className="h-10 rounded-xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
              >
                <option value="date:desc">Date · newest first</option>
                <option value="date:asc">Date · oldest first</option>
                <option value="total:desc">Total · high to low</option>
                <option value="total:asc">Total · low to high</option>
              </select>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="grid gap-4 md:grid-cols-3">
        <div className="surface-card p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-text-secondary">Invoices</p>
          <p className="mt-1 text-xl font-bold text-text-primary">{rows.length}</p>
        </div>
        <div className="surface-card p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-text-secondary">Billed value</p>
          <p className="mt-1 text-xl font-bold text-text-primary">{formatCurrency(invoiceTotal)}</p>
        </div>
        <div className="surface-card p-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-text-secondary">Average bill</p>
          <p className="mt-1 text-xl font-bold text-text-primary">
            {formatCurrency(rows.length ? invoiceTotal / rows.length : 0)}
          </p>
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Invoice register</CardTitle>
        </CardHeader>
        <CardContent className="pt-2">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Invoice</TableHead>
                <TableHead>Date</TableHead>
                <TableHead>Table</TableHead>
                <TableHead>Waiter</TableHead>
                <TableHead>Customer</TableHead>
                <TableHead className="text-right">Items</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead>Payment</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={9} className="py-8 text-center text-text-secondary">
                    No invoices match these filters.
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="font-semibold text-text-primary">
                      {row.orderNumber}
                      {row.tokenNumber ? (
                        <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-700">
                          #{row.tokenNumber}
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-sm text-text-secondary">
                      {row.createdAt
                        ? new Date(row.createdAt).toLocaleString("en-IN", {
                            day: "2-digit",
                            month: "short",
                            hour: "2-digit",
                            minute: "2-digit"
                          })
                        : "—"}
                    </TableCell>
                    <TableCell>{row.tableNo ? `Table ${row.tableNo}` : "—"}</TableCell>
                    <TableCell>{row.waiterName || "—"}</TableCell>
                    <TableCell>
                      <span className="block text-sm text-text-primary">{row.customer.name || "Walk-in"}</span>
                      {row.customer.phone ? (
                        <span className="block text-xs text-text-muted">{row.customer.phone}</span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-right">{row.itemCount}</TableCell>
                    <TableCell className="text-right font-semibold text-text-primary">
                      {formatCurrency(row.total)}
                    </TableCell>
                    <TableCell>
                      <Badge variant={row.paymentStatus === "paid" ? "success" : "warning"} className="capitalize">
                        {row.paymentStatus || "unpaid"}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        variant="secondary"
                        className="h-8 rounded-lg px-2.5 text-xs"
                        disabled={printingId === row.id || row.status !== "completed"}
                        onClick={() => void printRow(row)}
                      >
                        <Printer className="mr-1 h-3.5 w-3.5" />
                        {printingId === row.id ? "Printing…" : "Print"}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
