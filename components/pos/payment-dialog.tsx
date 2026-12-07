"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Banknote, CheckCircle2, CreditCard, Loader2, RefreshCw, Smartphone, Split, TabletSmartphone, XCircle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { toast } from "@/lib/toast";
import { formatCurrency } from "@/lib/utils/format";

/* All money in this component is integer paise; rupees exist only in the text inputs. */

type PaymentRow = {
  id: string;
  method: string;
  status: string;
  amountPaise: number;
  tenderedPaise?: number;
  changePaise?: number;
  reference: string;
  resultMsg: string;
  attemptNo?: number;
};

export type PaymentSummaryView = {
  orderId: string;
  orderNumber: string;
  totalPaise: number;
  paidPaise: number;
  pendingPaise: number;
  remainingPaise: number;
  paymentStatus: string;
  payments: PaymentRow[];
  edcEnabled?: boolean;
};

type Attempt = { id: string; status: string; amountPaise: number; attemptNo: number; message: string; reference: string };

type Method = "" | "cash" | "upi" | "card" | "edc" | "split";
type CounterMethod = "cash" | "upi" | "card";
/** One part of a split bill. Method is never preselected. */
type SplitPart = { method: "" | CounterMethod | "edc"; amount: string; done: boolean };
const emptyParts = (): SplitPart[] => [
  { method: "", amount: "", done: false },
  { method: "", amount: "", done: false }
];

const PENDING = ["initiated", "sent_to_device", "unknown"];
const POLL_MS = 2500;
/** Stop auto-polling after this; the attempt is then shown as "unknown" (never paid). */
const CLIENT_TIMEOUT_MS = 120_000;

const rupees = (paise: number) => formatCurrency(Math.round(paise) / 100);

/** "450", "450.5" → paise; null when not a valid non-negative amount with ≤ 2 decimals. */
function toPaise(text: string): number | null {
  const t = text.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}
const toText = (paise: number) => (paise / 100).toFixed(2).replace(/\.00$/, "");

const METHOD_LABEL: Record<string, string> = {
  cash: "Cash",
  paytm_edc: "Paytm EDC",
  card: "Card",
  upi: "UPI",
  wallet: "Wallet"
};

function statusBadge(status: string) {
  if (status === "completed") return <Badge variant="success">Paid</Badge>;
  if (status === "failed") return <Badge variant="danger">Failed</Badge>;
  if (status === "cancelled") return <Badge variant="neutral">Cancelled</Badge>;
  if (status === "unknown") return <Badge variant="warning">Unknown</Badge>;
  return <Badge variant="warning">Waiting</Badge>;
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { cache: "no-store", ...init });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.success === false) throw new Error(json?.error || "Request failed");
  return json.data as T;
}

export function PaymentDialog({
  orderId,
  open,
  onClose,
  onSettled,
  initialMethod
}: {
  orderId: string | null;
  open: boolean;
  onClose: () => void;
  /** Opens straight on this method when the cashier already chose it (e.g. "Split" at checkout). */
  initialMethod?: "split";
  /** Called once when the bill becomes fully paid. */
  onSettled: (summary: PaymentSummaryView) => void;
}) {
  const [summary, setSummary] = useState<PaymentSummaryView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [method, setMethod] = useState<Method>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [tendered, setTendered] = useState("");
  const [reference, setReference] = useState("");
  const [edcAmount, setEdcAmount] = useState("");
  const [parts, setParts] = useState<SplitPart[]>(emptyParts);
  /** Which split part is currently on the Paytm machine. */
  const [edcPartIdx, setEdcPartIdx] = useState<number | null>(null);

  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [pollStartedAt, setPollStartedAt] = useState<number | null>(null);
  const [clientTimedOut, setClientTimedOut] = useState(false);
  const settledRef = useRef(false);
  const checkingRef = useRef(false);

  const remaining = summary?.remainingPaise ?? 0;
  const attemptPending = attempt ? PENDING.includes(attempt.status) : false;

  // Ref, so a new onSettled from the parent never re-triggers loading.
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;

  const applySummary = useCallback((next: PaymentSummaryView) => {
    setSummary((prev) => ({ ...next, edcEnabled: next.edcEnabled ?? prev?.edcEnabled }));
    if (next.paymentStatus === "paid" && !settledRef.current) {
      settledRef.current = true;
      onSettledRef.current(next);
    }
  }, []);

  // Load on open. A pending EDC attempt (e.g. after a page reload) is resumed.
  useEffect(() => {
    if (!open || !orderId) return;
    settledRef.current = false;
    setSummary(null);
    setLoadError("");
    setError("");
    setMethod("");
    setTendered("");
    setReference("");
    setAttempt(null);
    setClientTimedOut(false);
    let cancelled = false;
    (async () => {
      try {
        const data = await api<PaymentSummaryView>(`/api/orders/${orderId}/payments`);
        if (cancelled) return;
        // Already paid when opened (e.g. reopened later): show it, don't fire "settled" again.
        settledRef.current = data.paymentStatus === "paid";
        applySummary(data);
        setEdcAmount(toText(data.remainingPaise));
        setParts(emptyParts());
        setEdcPartIdx(null);
        const pending = [...data.payments].reverse().find((row) => row.method === "paytm_edc" && PENDING.includes(row.status));
        if (pending) {
          setMethod("edc");
          setAttempt({
            id: pending.id,
            status: pending.status,
            amountPaise: pending.amountPaise,
            attemptNo: pending.attemptNo ?? 1,
            message: pending.resultMsg,
            reference: pending.reference
          });
          setPollStartedAt(Date.now());
        } else if (initialMethod === "split" && data.paymentStatus !== "paid" && data.remainingPaise >= 2) {
          setMethod("split");
        }
      } catch (err) {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : "Could not load the bill");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, orderId, applySummary, initialMethod]);

  const checkStatus = useCallback(async () => {
    if (!orderId || !attempt || checkingRef.current) return;
    checkingRef.current = true;
    try {
      const data = await api<{ attempt: Attempt; summary: PaymentSummaryView }>(
        `/api/orders/${orderId}/payments/edc/${attempt.id}/status`
      );
      setAttempt(data.attempt);
      applySummary(data.summary);
      if (data.attempt.status === "completed") {
        toast.success("Paytm payment received", { message: rupees(data.attempt.amountPaise), durationMs: 2600 });
        setEdcAmount(toText(data.summary.remainingPaise));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not check the status");
    } finally {
      checkingRef.current = false;
    }
  }, [orderId, attempt, applySummary]);

  // Poll every 2.5 s while the attempt is pending; stop at a final state or the client timeout.
  useEffect(() => {
    if (!open || !attempt || !attemptPending || clientTimedOut) return;
    if (attempt.status === "unknown") return; // unknown: only manual "Check status"
    const timer = setInterval(() => {
      if (pollStartedAt && Date.now() - pollStartedAt > CLIENT_TIMEOUT_MS) {
        setClientTimedOut(true);
        return;
      }
      void checkStatus();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [open, attempt, attemptPending, clientTimedOut, pollStartedAt, checkStatus]);

  /** Cash / UPI / Card taken at the counter (UPI on the restaurant QR, card on its own machine). */
  async function payCounter(payMethod: CounterMethod, amountPaise: number, tenderedPaise?: number, ref?: string): Promise<boolean> {
    if (!orderId) return false;
    setBusy(true);
    setError("");
    try {
      const data = await api<{ changePaise: number; summary: PaymentSummaryView }>(`/api/orders/${orderId}/payments/cash`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: payMethod,
          amountPaise,
          ...(payMethod === "cash" && tenderedPaise !== undefined ? { tenderedPaise } : {}),
          ...(payMethod !== "cash" && ref?.trim() ? { reference: ref.trim() } : {})
        })
      });
      toast.success(`${METHOD_LABEL[payMethod]} recorded`, {
        message: data.changePaise > 0 ? `Give back ${rupees(data.changePaise)} change` : rupees(amountPaise),
        durationMs: 3200
      });
      setTendered("");
      setReference("");
      applySummary(data.summary);
      setEdcAmount(toText(data.summary.remainingPaise));
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record the payment");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function startEdc(amountPaise: number) {
    if (!orderId) return;
    setBusy(true);
    setError("");
    setClientTimedOut(false);
    try {
      const data = await api<{ attempt: Attempt; summary: PaymentSummaryView }>(`/api/orders/${orderId}/payments/edc/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountPaise })
      });
      setAttempt(data.attempt);
      setPollStartedAt(Date.now());
      applySummary(data.summary);
      if (data.attempt.status === "failed") setError(data.attempt.message || "Paytm declined the request");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send to the machine");
    } finally {
      setBusy(false);
    }
  }

  async function voidPayment(row: PaymentRow) {
    if (!orderId) return;
    if (!window.confirm(`Void the Paytm payment of ${rupees(row.amountPaise)}? The money goes back to the customer.`)) return;
    setBusy(true);
    setError("");
    try {
      const data = await api<{ attempt: Attempt & { voidState: string }; summary: PaymentSummaryView }>(
        `/api/orders/${orderId}/payments/edc/${row.id}/cancel`,
        { method: "POST" }
      );
      applySummary(data.summary);
      if (data.attempt.voidState === "voided") toast.success("Paytm payment voided", { durationMs: 2600 });
      else toast.info("Void requested", { message: data.attempt.message || "Tap Void again in a few seconds to confirm", durationMs: 3600 });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not void the payment");
    } finally {
      setBusy(false);
    }
  }

  // ── derived values for the forms ──
  const tenderedPaise = tendered.trim() ? toPaise(tendered) : undefined;
  const cashChange = tenderedPaise != null && tenderedPaise !== undefined ? tenderedPaise - remaining : 0;
  const cashInvalid = tendered.trim() !== "" && (tenderedPaise === null || (tenderedPaise ?? 0) < remaining);

  const edcPaise = toPaise(edcAmount);
  const edcInvalid = edcPaise === null || edcPaise <= 0 || edcPaise > remaining;

  // Split: the parts still to pay must add up to exactly what is left on the bill.
  const openParts = parts.filter((part) => !part.done);
  const openSumPaise = openParts.reduce((sum, part) => sum + (toPaise(part.amount) ?? 0), 0);
  const splitAmountsOk =
    openParts.length > 0 &&
    openParts.every((part) => {
      const value = toPaise(part.amount);
      return value !== null && value > 0;
    }) &&
    openSumPaise === remaining;

  /** Split amounts are linked: typing one part fills the other (if still open) with the rest. */
  function onSplitAmount(index: number, text: string) {
    setParts((prev) => {
      const next = prev.map((part) => ({ ...part }));
      next[index].amount = text;
      const otherIdx = index === 0 ? 1 : 0;
      if (!next[otherIdx].done) {
        const value = toPaise(text);
        next[otherIdx].amount = value === null ? "" : toText(Math.max(0, remaining - value));
      }
      return next;
    });
  }

  function setPartMethod(index: number, partMethod: SplitPart["method"]) {
    setParts((prev) => prev.map((part, i) => (i === index ? { ...part, method: partMethod } : part)));
    setError("");
  }

  async function paySplitPart(index: number) {
    const part = parts[index];
    const amountPaise = toPaise(part.amount);
    if (!part.method || part.done || amountPaise === null || amountPaise <= 0 || !splitAmountsOk) return;
    if (part.method === "edc") {
      setEdcPartIdx(index);
      await startEdc(amountPaise);
      return;
    }
    const done = await payCounter(part.method, amountPaise);
    if (done) setParts((prev) => prev.map((p, i) => (i === index ? { ...p, done: true } : p)));
  }

  const edcEnabled = summary?.edcEnabled !== false;
  const locked = busy || attemptPending; // never switch methods / fire again mid-attempt
  const fullyPaid = summary?.paymentStatus === "paid";

  const methodButton = (value: Exclude<Method, "">, label: string, Icon: typeof Banknote, disabled = false) => (
    <button
      type="button"
      disabled={locked || disabled || fullyPaid}
      onClick={() => {
        setMethod(value);
        setError("");
        setReference("");
        if (value === "edc") setEdcAmount(toText(remaining));
        if (value === "split") {
          setParts(emptyParts());
          setEdcPartIdx(null);
        }
      }}
      aria-pressed={method === value}
      className={[
        "flex min-h-[72px] cursor-pointer flex-col items-center justify-center gap-1.5 rounded-2xl border px-3 py-3 text-sm font-semibold transition disabled:cursor-not-allowed disabled:opacity-50",
        method === value
          ? "border-text-primary bg-text-primary text-white"
          : "border-border-subtle bg-white text-text-primary hover:border-border-strong"
      ].join(" ")}
    >
      <Icon className="h-5 w-5" />
      {label}
    </button>
  );

  return (
    <Modal
      open={open}
      onClose={() => {
        if (attemptPending) {
          toast.info("Paytm payment still pending", {
            message: "It keeps running — reopen Settle on this bill to see the result.",
            durationMs: 3600
          });
        }
        onClose();
      }}
      title={summary ? `Settle bill · ${summary.orderNumber}` : "Settle bill"}
      className="max-w-xl"
    >
      {loadError ? (
        <p className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{loadError}</p>
      ) : !summary ? (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-text-secondary">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading bill…
        </div>
      ) : (
        <div className="space-y-4">
          {/* Totals */}
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="rounded-2xl border border-border-subtle bg-bg-surface p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">Total</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-text-primary">{rupees(summary.totalPaise)}</p>
            </div>
            <div className="rounded-2xl border border-border-subtle bg-bg-surface p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">Paid</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-emerald-700">{rupees(summary.paidPaise)}</p>
            </div>
            <div className="rounded-2xl border border-border-subtle bg-bg-surface p-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-text-secondary">Remaining</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-text-primary">{rupees(remaining)}</p>
              {summary.pendingPaise > 0 ? (
                <p className="text-[11px] text-amber-700">{rupees(summary.pendingPaise)} on machine</p>
              ) : null}
            </div>
          </div>

          {fullyPaid ? (
            <div className="flex items-center gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-800">
              <CheckCircle2 className="h-5 w-5" /> Bill fully paid
            </div>
          ) : (
            <>
              {/* Step 1: method — nothing preselected */}
              <div>
                <p className="mb-2 text-sm font-semibold text-text-primary">1. How is the customer paying?</p>
                <div className={["grid gap-2", edcEnabled ? "grid-cols-3 sm:grid-cols-5" : "grid-cols-4"].join(" ")}>
                  {methodButton("cash", "Cash", Banknote)}
                  {methodButton("upi", "UPI", Smartphone)}
                  {methodButton("card", "Card", CreditCard)}
                  {/* Paytm EDC is paused unless PAYTM_EDC_ENABLED=true on the server. */}
                  {edcEnabled ? methodButton("edc", "Paytm EDC", TabletSmartphone) : null}
                  {methodButton("split", "Split", Split, remaining < 2)}
                </div>
              </div>

              {/* Step 2 */}
              {method === "cash" ? (
                <div className="space-y-3 rounded-2xl border border-border-subtle bg-white p-4">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-text-secondary">Cash to collect</span>
                    <span className="text-lg font-bold tabular-nums">{rupees(remaining)}</span>
                  </div>
                  <label className="block space-y-1">
                    <span className="text-xs font-semibold text-text-secondary">Cash received (optional)</span>
                    <Input
                      className="h-12 rounded-xl text-lg"
                      inputMode="decimal"
                      placeholder={toText(remaining)}
                      value={tendered}
                      onChange={(e) => setTendered(e.target.value)}
                    />
                  </label>
                  {tendered.trim() && !cashInvalid ? (
                    <p className="text-sm font-semibold text-emerald-700">Change to return: {rupees(Math.max(0, cashChange))}</p>
                  ) : null}
                  {cashInvalid ? <p className="text-xs text-red-600">Cash received must be at least {rupees(remaining)}</p> : null}
                  <Button
                    className="h-12 w-full rounded-2xl"
                    disabled={busy || cashInvalid || remaining <= 0}
                    aria-busy={busy}
                    onClick={() => void payCounter("cash", remaining, tenderedPaise ?? undefined)}
                  >
                    {busy ? "Saving…" : `Confirm cash ${rupees(remaining)}`}
                  </Button>
                </div>
              ) : null}

              {method === "upi" || method === "card" ? (
                <div className="space-y-3 rounded-2xl border border-border-subtle bg-white p-4">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-text-secondary">{method === "upi" ? "UPI amount" : "Card amount"}</span>
                    <span className="text-lg font-bold tabular-nums">{rupees(remaining)}</span>
                  </div>
                  <p className="text-xs text-text-secondary">
                    {method === "upi"
                      ? "Let the customer scan your UPI QR. Confirm only after you see the payment received."
                      : "Take the card on your card machine. Confirm only after the slip shows approved."}
                  </p>
                  <label className="block space-y-1">
                    <span className="text-xs font-semibold text-text-secondary">
                      {method === "upi" ? "UPI ref / UTR (optional)" : "Card slip ref / last 4 digits (optional)"}
                    </span>
                    <Input
                      className="h-12 rounded-xl text-lg"
                      maxLength={60}
                      value={reference}
                      onChange={(e) => setReference(e.target.value)}
                    />
                  </label>
                  <Button
                    className="h-12 w-full rounded-2xl"
                    disabled={busy || remaining <= 0}
                    aria-busy={busy}
                    onClick={() => void payCounter(method, remaining, undefined, reference)}
                  >
                    {busy ? "Saving…" : `Confirm ${METHOD_LABEL[method]} ${rupees(remaining)} received`}
                  </Button>
                </div>
              ) : null}

              {method === "edc" && !attempt ? (
                <div className="space-y-3 rounded-2xl border border-border-subtle bg-white p-4">
                  <label className="block space-y-1">
                    <span className="text-xs font-semibold text-text-secondary">Amount to send to the machine</span>
                    <Input
                      className="h-12 rounded-xl text-lg"
                      inputMode="decimal"
                      value={edcAmount}
                      onChange={(e) => setEdcAmount(e.target.value)}
                    />
                  </label>
                  {edcInvalid && edcAmount.trim() ? (
                    <p className="text-xs text-red-600">Enter an amount between ₹0.01 and {rupees(remaining)}</p>
                  ) : null}
                  <Button
                    className="h-12 w-full rounded-2xl"
                    disabled={busy || edcInvalid}
                    aria-busy={busy}
                    onClick={() => edcPaise && void startEdc(edcPaise)}
                  >
                    {busy ? "Sending…" : `Send ${edcPaise ? rupees(edcPaise) : ""} to Paytm machine`}
                  </Button>
                </div>
              ) : null}

              {method === "split" && !attempt ? (
                <div className="space-y-3 rounded-2xl border border-border-subtle bg-white p-4">
                  <p className="text-xs text-text-secondary">
                    Choose how each part is paid and type one amount — the other fills in. Together they must make {rupees(remaining)}.
                  </p>
                  {parts.map((part, index) => {
                    const partPaise = toPaise(part.amount);
                    const choices: Array<[SplitPart["method"], string]> = [
                      ["cash", "Cash"],
                      ["upi", "UPI"],
                      ["card", "Card"],
                      ...(edcEnabled ? ([["edc", "Paytm EDC"]] as Array<[SplitPart["method"], string]>) : [])
                    ];
                    return (
                      <div key={index} className="space-y-2 rounded-xl border border-border-subtle p-3">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold uppercase tracking-wide text-text-secondary">Part {index + 1}</span>
                          {part.done ? <Badge variant="success">Paid</Badge> : null}
                        </div>
                        {part.done ? (
                          <p className="text-sm text-text-primary">
                            {part.method === "edc" ? "Paytm EDC" : METHOD_LABEL[part.method] ?? part.method} · {rupees(partPaise ?? 0)}
                          </p>
                        ) : (
                          <>
                            <div className="flex flex-wrap gap-1.5">
                              {choices.map(([value, label]) => (
                                <button
                                  key={value}
                                  type="button"
                                  disabled={busy}
                                  aria-pressed={part.method === value}
                                  onClick={() => setPartMethod(index, value)}
                                  className={[
                                    "cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-semibold transition disabled:opacity-50",
                                    part.method === value
                                      ? "border-text-primary bg-text-primary text-white"
                                      : "border-border-subtle bg-white text-text-primary hover:border-border-strong"
                                  ].join(" ")}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                            <div className="flex gap-2">
                              <Input
                                className="h-11 flex-1 rounded-xl text-lg"
                                inputMode="decimal"
                                placeholder="Amount"
                                value={part.amount}
                                onChange={(e) => onSplitAmount(index, e.target.value)}
                              />
                              <Button
                                className="h-11 rounded-xl"
                                disabled={busy || !part.method || !splitAmountsOk}
                                aria-busy={busy}
                                onClick={() => void paySplitPart(index)}
                              >
                                {part.method === "edc"
                                  ? "Send to Paytm"
                                  : part.method
                                    ? `Take ${METHOD_LABEL[part.method]}`
                                    : "Choose method"}
                              </Button>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                  {!splitAmountsOk && openParts.some((part) => part.amount.trim()) ? (
                    <p className="text-xs text-red-600">Each part must be more than ₹0 and together make {rupees(remaining)}</p>
                  ) : null}
                  <p className="text-[11px] text-text-muted">
                    UPI / Card: confirm only after you see the money received. Either part can go first — the rest stays due on the bill.
                  </p>
                </div>
              ) : null}

              {/* Live EDC status card */}
              {attempt ? (
                <div className="space-y-3 rounded-2xl border border-border-subtle bg-white p-4">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-semibold text-text-primary">
                      Paytm EDC · {rupees(attempt.amountPaise)}
                      <span className="ml-1 text-xs font-normal text-text-muted">attempt {attempt.attemptNo}</span>
                    </p>
                    {statusBadge(attempt.status)}
                  </div>

                  {attempt.status === "initiated" || attempt.status === "sent_to_device" ? (
                    clientTimedOut ? (
                      <p className="text-sm text-amber-800">
                        No result after 2 minutes. Look at the machine, then tap <b>Check status</b>.
                      </p>
                    ) : (
                      <div className="flex items-center gap-2 text-sm text-text-secondary">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {attempt.status === "initiated" ? "Sending to the machine…" : "Waiting for the customer to tap / insert card or scan UPI…"}
                      </div>
                    )
                  ) : null}

                  {attempt.status === "unknown" ? (
                    <p className="text-sm text-amber-800">
                      Result not confirmed{attempt.message ? ` — ${attempt.message}` : ""}. This is <b>not</b> counted as paid.
                      Check the machine, then tap <b>Check status</b>. A new attempt is blocked until this one is resolved.
                    </p>
                  ) : null}

                  {attempt.status === "completed" ? (
                    <p className="flex items-center gap-2 text-sm font-semibold text-emerald-700">
                      <CheckCircle2 className="h-4 w-4" /> Payment successful{attempt.reference ? ` · Ref ${attempt.reference}` : ""}
                    </p>
                  ) : null}

                  {attempt.status === "failed" || attempt.status === "cancelled" ? (
                    <p className="flex items-center gap-2 text-sm font-semibold text-red-700">
                      <XCircle className="h-4 w-4" /> {attempt.message || "Payment failed"}
                    </p>
                  ) : null}

                  <div className="flex flex-wrap gap-2">
                    {attemptPending ? (
                      <>
                        <Button variant="secondary" className="h-11 rounded-xl" disabled={busy} onClick={() => void checkStatus()}>
                          <RefreshCw className="mr-1.5 h-4 w-4" /> Check status
                        </Button>
                        <Button
                          variant="secondary"
                          className="h-11 rounded-xl"
                          onClick={() =>
                            toast.info("Cancel it on the Paytm machine", {
                              message: "Press Cancel on the machine, then tap Check status here.",
                              durationMs: 4000
                            })
                          }
                        >
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="secondary"
                        className="h-11 rounded-xl"
                        disabled={busy || remaining <= 0}
                        onClick={() => {
                          const inSplit = method === "split" && edcPartIdx !== null;
                          if (inSplit && attempt.status === "completed") {
                            setParts((prev) => prev.map((p, i) => (i === edcPartIdx ? { ...p, done: true } : p)));
                          }
                          setEdcPartIdx(null);
                          setAttempt(null);
                          setError("");
                          setClientTimedOut(false);
                          if (!inSplit) setMethod("");
                        }}
                      >
                        {attempt.status === "completed" ? "Take the rest" : "Try again / another method"}
                      </Button>
                    )}
                  </div>
                </div>
              ) : null}
            </>
          )}

          {error ? <p className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : null}

          {/* Payments so far */}
          {summary.payments.length ? (
            <div className="rounded-2xl border border-border-subtle bg-bg-surface p-3">
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-secondary">Payments</p>
              <ul className="space-y-1.5">
                {summary.payments.map((row) => (
                  <li key={row.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="min-w-0 truncate text-text-primary">
                      {METHOD_LABEL[row.method] ?? row.method} · {rupees(row.amountPaise)}
                      {row.changePaise ? <span className="text-xs text-text-muted"> (change {rupees(row.changePaise)})</span> : null}
                      {row.reference && row.method !== "cash" && !/^(UPI|CARD)-\d+$/.test(row.reference) ? (
                        <span className="text-xs text-text-muted"> · Ref {row.reference}</span>
                      ) : null}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {statusBadge(row.status)}
                      {row.method === "paytm_edc" && row.status === "completed" && !fullyPaid ? (
                        <button
                          type="button"
                          className="cursor-pointer text-xs font-semibold text-red-600 hover:underline disabled:opacity-50"
                          disabled={busy || attemptPending}
                          onClick={() => void voidPayment(row)}
                        >
                          Void
                        </button>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}
