"use client";

import { useEffect, useMemo, useState } from "react";
import { Eye, LogOut, Pencil, Printer, ShoppingBag, Users } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils/cn";
import { formatCurrency } from "@/lib/utils/format";

type TableStatus = "available" | "occupied" | "reserved" | "cleaning";

export type PosTableRow = {
  id: string;
  number: string;
  label: string;
  capacity: number;
  status: TableStatus;
  section: string;
  currentOrderId: {
    id?: string;
    orderNumber: string;
    status?: string;
    paymentStatus?: string;
    pricing: { grandTotal: number };
  } | null;
};

export type TableOrderAction = "view" | "print" | "edit";

type FloorRow = { id: string; name: string };

const cardStyles: Record<TableStatus, string> = {
  available: "border-emerald-200 bg-emerald-50 hover:border-emerald-400",
  occupied: "border-red-200 bg-red-50 hover:border-red-400",
  reserved: "border-amber-200 bg-amber-50 hover:border-amber-400",
  cleaning: "border-zinc-200 bg-zinc-50 hover:border-zinc-300"
};

/** Floor wording: an occupied table is simply "running". */
const statusLabel: Record<TableStatus, string> = {
  available: "available",
  occupied: "running",
  reserved: "reserved",
  cleaning: "cleaning"
};

const inputClass =
  "h-10 w-full rounded-xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none";

/** Petpooja-style floor: pick a table first, then the menu opens for it. */
export function TableBoard({
  onSelect,
  onTakeaway,
  onOrderAction
}: {
  onSelect: (table: PosTableRow) => void;
  onTakeaway: () => void;
  /** View summary / print bill / edit the running order of a table, without opening the menu. */
  onOrderAction?: (action: TableOrderAction, orderId: string, table: PosTableRow) => void;
}) {
  const [tables, setTables] = useState<PosTableRow[]>([]);
  const [floors, setFloors] = useState<FloorRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);

  const [createMode, setCreateMode] = useState<"table" | "floor" | null>(null);
  const [form, setForm] = useState({ floor: "", floorName: "", number: "", label: "", capacity: "4" });
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    void refreshBoard();
    const id = setInterval(() => {
      void refreshBoard();
    }, 5000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function refreshBoard() {
    try {
      const [tablesRes, floorsRes] = await Promise.all([
        fetch("/api/tables", { cache: "no-store" }),
        fetch("/api/floors", { cache: "no-store" })
      ]);
      const tablesPayload = (await tablesRes.json()) as {
        success: boolean;
        data?: PosTableRow[];
        error?: string;
      };
      if (!tablesRes.ok || !tablesPayload.success) {
        throw new Error(tablesPayload.error ?? "Failed to load tables");
      }
      setTables(tablesPayload.data ?? []);

      if (floorsRes.ok) {
        const floorsPayload = (await floorsRes.json()) as { data?: FloorRow[] };
        setFloors(floorsPayload.data ?? []);
      }
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Failed to load tables");
    } finally {
      setLoading(false);
    }
  }

  /** Frees a table without touching its bill (bill stays in Orders / Invoices). */
  async function releaseTable(table: PosTableRow) {
    if (pendingId) return;
    if (!window.confirm(`Release Table ${table.number}? Its open bill stays in Orders.`)) return;
    setPendingId(table.id);
    try {
      const res = await fetch(`/api/tables/${table.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "available", currentOrderId: null })
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? "Could not release the table");
      }
      setTables((current) =>
        current.map((row) =>
          row.id === table.id ? { ...row, status: "available", currentOrderId: null } : row
        )
      );
    } catch {
      // polling will refresh the real state
    } finally {
      setPendingId(null);
    }
  }

  function openCreate(mode: "table" | "floor", floorName?: string) {
    setCreateMode(mode);
    setFormError(null);
    setForm({
      floor: floorName ?? floors[0]?.name ?? "",
      floorName: "",
      number: "",
      label: "",
      capacity: "4"
    });
  }

  /** A floor is its own record — it exists even before it has any table on it. */
  async function createFloor() {
    const name = form.floorName.trim();
    if (!name) {
      setFormError("Floor name is required");
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const res = await fetch("/api/floors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
      });
      const payload = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string };
      if (!res.ok || !payload?.success) throw new Error(payload?.error ?? "Could not create the floor");
      await refreshBoard();
      setCreateMode(null);
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "Could not create the floor");
    } finally {
      setSaving(false);
    }
  }

  /** A table always belongs to an existing floor. */
  async function createTable() {
    const floor = form.floor.trim();
    const number = form.number.trim();
    if (!floor) {
      setFormError("Create a floor first, then add tables to it");
      return;
    }
    if (!number) {
      setFormError("Table number is required");
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const res = await fetch("/api/tables", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          number,
          label: form.label.trim(),
          capacity: Number(form.capacity || 4),
          section: floor
        })
      });
      const payload = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string };
      if (!res.ok || !payload?.success) throw new Error(payload?.error ?? "Could not create the table");
      await refreshBoard();
      setCreateMode(null);
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "Could not create the table");
    } finally {
      setSaving(false);
    }
  }

  /** Floors in their own order, plus any legacy section that has no floor record. */
  const floorNames = useMemo(() => {
    const ordered = floors.map((floor) => floor.name);
    const extras = Array.from(
      new Set(
        tables
          .map((table) => table.section?.trim() || "General")
          .filter((name) => name !== "" && !ordered.includes(name))
      )
    );
    return [...ordered, ...extras];
  }, [floors, tables]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="label-text">Floor</p>
          <h2 className="mt-1 text-lg font-semibold tracking-[-0.02em] text-text-primary">Select a table</h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" className="h-10" onClick={() => openCreate("floor")}>
            + New floor
          </Button>
          <Button variant="secondary" className="h-10" onClick={() => openCreate("table")}>
            + New table
          </Button>
          <Button variant="secondary" className="h-10" onClick={onTakeaway}>
            <ShoppingBag className="mr-2 h-4 w-4" /> Takeaway order
          </Button>
        </div>
      </div>

      {createMode ? (
        <div className="rounded-2xl border border-border-subtle bg-bg-surface p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-sm font-semibold text-text-primary">
              {createMode === "floor" ? "Create floor" : "Create table"}
            </p>
            <button
              type="button"
              className="cursor-pointer text-xs font-semibold text-text-secondary hover:text-text-primary"
              onClick={() => setCreateMode(null)}
            >
              Close
            </button>
          </div>

          {createMode === "floor" ? (
            <label className="block space-y-1">
              <span className="text-xs font-semibold text-text-secondary">Floor name</span>
              <input
                className={inputClass}
                placeholder="e.g. Ground floor, Rooftop, AC hall"
                value={form.floorName}
                onChange={(event) => setForm((prev) => ({ ...prev, floorName: event.target.value }))}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void createFloor();
                }}
              />
            </label>
          ) : (
            <div className="grid gap-2 md:grid-cols-5">
              <label className="space-y-1 md:col-span-2">
                <span className="text-xs font-semibold text-text-secondary">Floor</span>
                <select
                  className={cn(inputClass, "cursor-pointer")}
                  value={form.floor}
                  onChange={(event) => setForm((prev) => ({ ...prev, floor: event.target.value }))}
                >
                  <option value="">Select floor</option>
                  {floorNames.map((floor) => (
                    <option key={floor} value={floor}>
                      {floor}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-xs font-semibold text-text-secondary">Table no.</span>
                <input
                  className={inputClass}
                  placeholder="e.g. 04"
                  value={form.number}
                  onChange={(event) => setForm((prev) => ({ ...prev, number: event.target.value }))}
                />
              </label>
              <label className="space-y-1">
                <span className="text-xs font-semibold text-text-secondary">Label</span>
                <input
                  className={inputClass}
                  placeholder="Optional"
                  value={form.label}
                  onChange={(event) => setForm((prev) => ({ ...prev, label: event.target.value }))}
                />
              </label>
              <label className="space-y-1">
                <span className="text-xs font-semibold text-text-secondary">Seats</span>
                <input
                  type="number"
                  min={1}
                  className={inputClass}
                  value={form.capacity}
                  onChange={(event) => setForm((prev) => ({ ...prev, capacity: event.target.value }))}
                />
              </label>
            </div>
          )}

          {createMode === "table" && floorNames.length === 0 ? (
            <p className="mt-2 text-xs text-amber-700">
              No floors yet —{" "}
              <button
                type="button"
                className="cursor-pointer font-semibold underline"
                onClick={() => openCreate("floor")}
              >
                create a floor first
              </button>
              .
            </p>
          ) : null}
          {createMode === "floor" ? (
            <p className="mt-2 text-xs text-text-muted">
              A floor is created on its own — add its tables afterwards, or straight from the floor card below.
            </p>
          ) : null}
          {formError ? <p className="mt-2 text-xs font-medium text-red-600">{formError}</p> : null}

          <div className="mt-3 flex justify-end">
            <Button
              className="h-10 px-5"
              disabled={saving || (createMode === "table" && floorNames.length === 0)}
              onClick={() => void (createMode === "floor" ? createFloor() : createTable())}
            >
              {saving ? "Saving…" : createMode === "floor" ? "Create floor" : "Create table"}
            </Button>
          </div>
        </div>
      ) : null}

      {loading ? <p className="py-6 text-center text-sm text-text-secondary">Loading tables...</p> : null}
      {error && !loading ? <p className="py-6 text-center text-sm text-red-600">{error}</p> : null}
      {!loading && !error && floorNames.length === 0 ? (
        <p className="py-6 text-center text-sm text-text-secondary">
          No floors yet — use “+ New floor” to create one, then add tables to it.
        </p>
      ) : null}

      {floorNames.map((floorName) => {
        const rows = tables.filter((table) => (table.section?.trim() || "General") === floorName);
        return (
          <div key={floorName} className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="label-text">{floorName}</p>
              <button
                type="button"
                onClick={() => openCreate("table", floorName)}
                className="cursor-pointer text-xs font-semibold text-accent-primary hover:underline"
              >
                + Add table
              </button>
            </div>

            {rows.length === 0 ? (
              <button
                type="button"
                onClick={() => openCreate("table", floorName)}
                className="w-full cursor-pointer rounded-2xl border border-dashed border-border-strong bg-bg-surface px-4 py-6 text-sm font-medium text-text-secondary transition hover:border-accent-primary hover:text-text-primary"
              >
                No tables on this floor yet — click to add the first one
              </button>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {rows.map((table) => (
                  <div key={table.id} className="relative">
                    <button
                      type="button"
                      onClick={() => onSelect(table)}
                      className={cn(
                        "min-h-[8rem] w-full cursor-pointer rounded-2xl border p-5 text-left transition",
                        cardStyles[table.status]
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p className="text-2xl font-bold leading-none text-text-primary">Table {table.number}</p>
                        <Badge variant="neutral" className="capitalize">
                          {statusLabel[table.status]}
                        </Badge>
                      </div>
                      {table.label ? <p className="mt-2 text-sm text-text-secondary">{table.label}</p> : null}
                      <div className="mt-3 flex items-center justify-between text-sm text-text-secondary">
                        <span className="inline-flex items-center gap-1.5">
                          <Users className="h-4 w-4" /> {table.capacity}
                        </span>
                        {table.currentOrderId ? (
                          <span className="font-semibold text-text-primary">
                            {table.currentOrderId.orderNumber} ·{" "}
                            {formatCurrency(table.currentOrderId.pricing?.grandTotal ?? 0)}
                          </span>
                        ) : null}
                      </div>
                    </button>
                    {table.status === "occupied" ? (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {table.currentOrderId?.id && onOrderAction
                          ? (
                              [
                                { action: "view", label: "View order", Icon: Eye },
                                { action: "print", label: "Print bill", Icon: Printer },
                                { action: "edit", label: "Edit", Icon: Pencil }
                              ] as const
                            ).map(({ action, label, Icon }) => (
                              <button
                                key={action}
                                type="button"
                                onClick={() => onOrderAction(action, table.currentOrderId!.id!, table)}
                                className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border-subtle bg-white px-2.5 py-1.5 text-xs font-semibold text-text-primary transition hover:border-border-strong"
                              >
                                <Icon className="h-3.5 w-3.5" />
                                {label}
                              </button>
                            ))
                          : null}
                        <button
                          type="button"
                          disabled={pendingId === table.id}
                          onClick={() => void releaseTable(table)}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-border-subtle bg-white px-2.5 py-1.5 text-xs font-semibold text-text-primary transition hover:border-border-strong disabled:opacity-50"
                          title="Free this table; its open bill stays in Orders"
                        >
                          <LogOut className="h-3.5 w-3.5" />
                          {pendingId === table.id ? "Releasing…" : "Release"}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
