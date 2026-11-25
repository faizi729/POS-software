"use client";

import { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { formatCurrency } from "@/lib/utils/format";

type MenuItemRow = { id: string; name: string; price: number; categoryId: string; tags?: string[] };
type CategoryRow = { id: string; name: string };
type TableRow = { id: string; number: string; status: string };
type CartLine = { id: string; name: string; price: number; qty: number };

const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

/**
 * Waiter screen: pick a table, tap dishes, send to the kitchen. It writes the
 * same orders the POS/admin sees — no payments, no bill printing.
 */
export function WaiterOrderScreen({
  categories,
  items,
  tables,
  gstEnabled,
  gstRatePercent,
  taxMode
}: {
  categories: CategoryRow[];
  items: MenuItemRow[];
  tables: TableRow[];
  gstEnabled: boolean;
  gstRatePercent: number;
  taxMode: "inclusive" | "exclusive";
}) {
  const [waiters, setWaiters] = useState<Array<{ id: string; name: string }>>([]);
  const [waiterId, setWaiterId] = useState("");
  const [table, setTable] = useState<TableRow | null>(null);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [categoryId, setCategoryId] = useState(categories[0]?.id ?? "");
  const [openOrder, setOpenOrder] = useState<{ id: string; orderNumber: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<Record<string, string>>(() =>
    Object.fromEntries(tables.map((row) => [row.id, row.status]))
  );

  /** A table with an order on it is occupied — keep the floor map honest. */
  async function markOccupied(tableId: string, orderId: string) {
    setStatuses((current) => ({ ...current, [tableId]: "occupied" }));
    await fetch(`/api/tables/${tableId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "occupied", currentOrderId: orderId })
    }).catch(() => {
      // non-blocking: the order itself is already saved
    });
  }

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
        const stored = window.localStorage.getItem("pos.waiterId");
        setWaiterId((current) => current || (stored && list.some((w) => w.id === stored) ? stored : ""));
      } catch {
        // non-blocking
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (waiterId) window.localStorage.setItem("pos.waiterId", waiterId);
  }, [waiterId]);

  // An unpaid order on this table = running bill: new dishes are appended to it.
  useEffect(() => {
    let cancelled = false;
    setOpenOrder(null);
    if (!table) return;

    (async () => {
      try {
        const res = await fetch("/api/orders", { cache: "no-store" });
        if (!res.ok) return;
        const json = await res.json().catch(() => ({}));
        const rows = (json?.data?.orders ?? []) as Array<{
          id: string;
          orderNumber: string;
          tableNo?: string;
          status?: string;
          paymentStatus?: string;
        }>;
        const found = rows.find(
          (row) =>
            row.tableNo === table.number &&
            row.status !== "completed" &&
            row.status !== "cancelled" &&
            row.paymentStatus !== "paid"
        );
        if (!cancelled && found) {
          setOpenOrder({ id: found.id, orderNumber: found.orderNumber });
          // Drifted table (e.g. order placed before this screen existed) → fix it.
          if (table.status !== "occupied") void markOccupied(table.id, found.id);
        }
      } catch {
        // non-blocking
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [table]);

  const visibleItems = useMemo(
    () => items.filter((item) => !categoryId || item.categoryId === categoryId),
    [items, categoryId]
  );

  function add(item: MenuItemRow) {
    setNotice(null);
    setCart((current) => {
      const existing = current.find((line) => line.id === item.id);
      if (existing) {
        return current.map((line) => (line.id === item.id ? { ...line, qty: line.qty + 1 } : line));
      }
      return [...current, { id: item.id, name: item.name, price: item.price, qty: 1 }];
    });
  }

  function changeQty(id: string, delta: number) {
    setCart((current) =>
      current
        .map((line) => (line.id === id ? { ...line, qty: line.qty + delta } : line))
        .filter((line) => line.qty > 0)
    );
  }
  // LOGIC
  const subtotal = round2(cart.reduce((sum, line) => sum + line.price * line.qty, 0));
  const rate = gstEnabled ? Math.max(0, gstRatePercent) / 100 : 0;
  const tax = rate
    ? round2(taxMode === "inclusive" ? subtotal - subtotal / (1 + rate) : subtotal * rate)
    : 0;
  const total = taxMode === "inclusive" ? subtotal : round2(subtotal + tax);
  const lineCount = cart.reduce((sum, line) => sum + line.qty, 0);

  async function sendToKitchen() {
    setError(null);
    setNotice(null);
    if (!waiterId) return setError("Pick the waiter first");
    if (!table) return setError("Pick a table");
    const phone = customerPhone.trim();
    if (phone && !/^\d{10}$/.test(phone)) {
      return setError("Phone number must be exactly 10 digits");
    }
    if (!cart.length) return setError("Add at least one dish");

    const payloadItems = cart.map((line) => ({
      menuItemId: line.id,
      nameSnapshot: line.name,
      priceSnapshot: line.price,
      quantity: line.qty,
      notes: "",
      lineTotal: round2(line.price * line.qty)
    }));

    setSending(true);
    try {
      let orderId = openOrder?.id ?? "";
      let orderNumber = openOrder?.orderNumber ?? "";
      const joined = Boolean(orderId);

      if (orderId) {
        const res = await fetch(`/api/orders/${orderId}/items`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            tableNo: table.number,
            waiterId,
            items: cart.map((line) => ({ menuItemId: line.id, quantity: line.qty }))
          })
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json?.error || "Could not add to the bill");
      } else {
        const res = await fetch("/api/orders", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            channel: "pos",
            type: "dine_in",
            status: "draft",
            tableNo: table.number,
            waiterId,
            customer: { name: customerName.trim() || "Walk-in", phone },
            items: payloadItems,
            pricing: { subtotal, tax, serviceCharge: 0, discount: 0, grandTotal: total },
            paymentStatus: "unpaid"
          })
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json?.error || "Could not send the order");

        orderId = String(json?.data?.id ?? "");
        orderNumber = String(json?.data?.orderNumber ?? "");
        await fetch(`/api/orders/${orderId}/submit`, { method: "POST" });
        setOpenOrder({ id: orderId, orderNumber });
        await markOccupied(table.id, orderId);
      }

      // The KOT is deliberately NOT fired here: the lines must stay pending so the
      // counter's "Send KOT" button prints them from the order page.
      setCart([]);
      setNotice(joined ? `Added to ${orderNumber} · awaiting counter` : `Sent to counter · ${orderNumber}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Something went wrong");
    } finally {
      setSending(false);
    }
  }
  // VIEW
  return (
    <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
      <section className="space-y-4">
        <div className="surface-card p-4">
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-sm">
              <span className="font-medium text-text-secondary">Waiter</span>
              <select
                className="mt-1 h-10 w-44 rounded-xl border border-border-subtle bg-white px-3 text-sm"
                value={waiterId}
                onChange={(event) => setWaiterId(event.target.value)}
              >
                <option value="">Select</option>
                {waiters.map((waiter) => (
                  <option key={waiter.id} value={waiter.id}>
                    {waiter.name}
                  </option>
                ))}
              </select>
            </label>
            <p className="ml-auto text-sm text-text-muted">{lineCount} items</p>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            {tables.map((row) => {
              const active = table?.id === row.id;
              const occupied = (statuses[row.id] ?? row.status) === "occupied";
              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => setTable(row)}
                  className={`h-10 rounded-xl border px-3 text-sm font-semibold tabular-nums transition ${
                    active
                      ? "border-text-primary bg-text-primary text-white"
                      : occupied
                        ? "border-amber-300 bg-amber-50 text-amber-800 hover:border-amber-400"
                        : "border-border-subtle bg-white text-text-secondary hover:border-border-strong"
                  }`}
                >
                  {row.number}
                </button>
              );
            })}
            {!tables.length ? <p className="text-sm text-text-muted">No tables configured</p> : null}
          </div>
        </div>

        <div className="surface-card p-4">
          <div className="flex flex-wrap gap-1">
            {categories.map((category) => (
              <button
                key={category.id}
                type="button"
                onClick={() => setCategoryId(category.id)}
                className={`rounded-full px-3 py-1.5 text-sm font-medium transition ${
                  categoryId === category.id
                    ? "bg-text-primary text-white"
                    : "text-text-secondary hover:bg-bg-surface hover:text-text-primary"
                }`}
              >
                {category.name}
              </button>
            ))}
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {visibleItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => add(item)}
                className="rounded-xl border border-border-subtle bg-white p-3 text-left transition hover:border-border-strong active:scale-[0.99]"
              >
                <span className="block text-sm font-medium text-text-primary">{item.name}</span>
                <span className="block text-xs text-text-muted">{formatCurrency(item.price)}</span>
              </button>
            ))}
            {!visibleItems.length ? <p className="text-sm text-text-muted">No dishes</p> : null}
          </div>
        </div>
      </section>
      {/* PANEL */}
      <aside className="surface-card h-fit space-y-3 p-4">
        <div className="flex items-baseline justify-between">
          <h2 className="text-sm font-semibold text-text-primary">Order</h2>
          <p className="text-xs text-text-muted">
            {table ? `Table ${table.number}` : "No table"}
            {openOrder ? ` · ${openOrder.orderNumber}` : ""}
          </p>
        </div>

        <div>
          {cart.map((line) => (
            <div
              key={line.id}
              className="flex items-center justify-between gap-2 border-b border-border-subtle py-1.5 text-sm"
            >
              <span className="min-w-0 flex-1 truncate text-text-primary">{line.name}</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="size-7 rounded-lg border border-border-subtle"
                  onClick={() => changeQty(line.id, -1)}
                >
                  −
                </button>
                <span className="w-6 text-center tabular-nums">{line.qty}</span>
                <button
                  type="button"
                  className="size-7 rounded-lg border border-border-subtle"
                  onClick={() => changeQty(line.id, 1)}
                >
                  +
                </button>
              </div>
              <span className="w-16 text-right tabular-nums text-text-secondary">
                {formatCurrency(round2(line.price * line.qty))}
              </span>
            </div>
          ))}
          {!cart.length ? <p className="py-6 text-center text-sm text-text-muted">No dishes yet</p> : null}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <input
            className="h-10 rounded-xl border border-border-subtle bg-white px-3 text-sm"
            placeholder="Customer name"
            value={customerName}
            onChange={(event) => setCustomerName(event.target.value)}
          />
          <input
            className="h-10 rounded-xl border border-border-subtle bg-white px-3 text-sm"
            placeholder="Phone (10 digits)"
            inputMode="numeric"
            maxLength={10}
            autoComplete="off"
            value={customerPhone}
            onChange={(event) => setCustomerPhone(event.target.value.replace(/\D/g, "").slice(0, 10))}
          />
        </div>
        {customerPhone.length > 0 && customerPhone.length < 10 ? (
          <p className="text-xs font-medium text-amber-700">
            {10 - customerPhone.length} more digit{10 - customerPhone.length === 1 ? "" : "s"} needed
          </p>
        ) : null}

        <div className="flex items-baseline justify-between border-t border-border-subtle pt-2 text-sm">
          <span className="text-text-secondary">Total</span>
          <span className="font-semibold tabular-nums text-text-primary">{formatCurrency(total)}</span>
        </div>

        {error ? <p className="text-sm font-semibold text-danger">{error}</p> : null}
        {notice ? <p className="text-sm font-semibold text-emerald-700">{notice}</p> : null}

        <Button className="h-12 w-full rounded-2xl" disabled={sending} onClick={() => void sendToKitchen()}>
          {sending ? "Sending…" : openOrder ? "Add to open bill" : "Send to kitchen"}
        </Button>
      </aside>
    </div>
  );
}
