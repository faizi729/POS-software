"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { toast } from "@/lib/toast";
import { formatCurrency } from "@/lib/utils/format";

export type ActionBooking = {
  id: string;
  guestName: string;
  guestPhone: string;
  checkIn: string;
  checkOut: string;
  status: string;
  rate: number;
};

const field =
  "h-10 w-full rounded-xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none";

const when = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: "UTC" });

/** Occupied room: check-in / check-out, extend the stay, or edit the guest. */
export function RoomActionModal({
  roomId,
  roomNumber,
  roomStatus,
  booking,
  today,
  onClose
}: {
  roomId: string;
  roomNumber: string;
  roomStatus: string;
  booking: ActionBooking | null;
  today: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [editGuest, setEditGuest] = useState(false);
  const [name, setName] = useState(booking?.guestName ?? "");
  const [phone, setPhone] = useState(booking?.guestPhone ?? "");

  const [extending, setExtending] = useState(false);
  const [newCheckOut, setNewCheckOut] = useState(booking?.checkOut ?? today);

  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState("");
  const [waiveFees, setWaiveFees] = useState(false);

  const [balance, setBalance] = useState<number | null>(null);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("cash");

  async function request(url: string, method: string, body: unknown) {
    setError(null);
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok || !payload?.success) throw new Error(payload?.error ?? "Request failed");
    return payload;
  }

  /** Check-out: on an open folio we switch into "collect payment" instead of dead-ending. */
  async function checkout(override = false) {
    if (!booking) return;
    setBusy(override ? "Override" : "Check-out");
    setError(null);
    try {
      const res = await fetch(`/api/hotel/reservations/${booking.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "check_out", ...(override ? { override: true } : {}) })
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload?.success) {
        const message = String(payload?.error ?? "Check-out failed");
        const match = /folio balance is\s*([\d.]+)/i.exec(message);
        if (match) {
          setBalance(Number(match[1]));
          setAmount(match[1]);
          return;
        }
        throw new Error(message);
      }
      toast.success("Checked out", { durationMs: 2200 });
      router.refresh();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Check-out failed");
    } finally {
      setBusy(null);
    }
  }

  async function payAndCheckout() {
    if (!booking) return;
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setError("Enter the amount collected");
      return;
    }
    setBusy("Payment");
    setError(null);
    try {
      await request("/api/hotel/payments", "POST", {
        reservationId: booking.id,
        amount: value,
        method,
        type: "payment",
        reference: `FD-${Date.now()}`
      });
      const res = await fetch(`/api/hotel/reservations/${booking.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "check_out" })
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload?.success) throw new Error(payload?.error ?? "Check-out failed");
      toast.success("Payment recorded · checked out", { durationMs: 2400 });
      router.refresh();
      onClose();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "Could not settle the folio";
      const match = /folio balance is\s*([\d.]+)/i.exec(message);
      if (match) {
        // Payment went through but the folio still has a balance — show the remainder.
        setBalance(Number(match[1]));
        setAmount(match[1]);
        setError("Partial payment recorded — balance updated below");
      } else {
        setError(message);
      }
    } finally {
      setBusy(null);
    }
  }

  /** Cancels the booking: policy refund/retention is applied server-side. */
  async function cancelBooking() {
    if (!booking) return;
    setBusy("Cancel");
    setError(null);
    try {
      await request(`/api/hotel/reservations/${booking.id}`, "PATCH", {
        action: "cancel",
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        ...(waiveFees ? { waiveFees: true } : {})
      });
      toast.success("Reservation cancelled", { durationMs: 2400 });
      router.refresh();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not cancel the reservation");
    } finally {
      setBusy(null);
    }
  }

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    try {
      await fn();
      toast.success(`${label} done`, { durationMs: 2200 });
      router.refresh();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Something went wrong");
    } finally {
      setBusy(null);
    }
  }

  const canCheckIn =
    Boolean(booking) && ["tentative", "confirmed"].includes(booking!.status) && booking!.checkIn <= today;
  const canCheckOut = booking?.status === "checked_in";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(28,26,23,0.4)] p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl border border-border-subtle bg-white p-5 shadow-[0_20px_60px_rgba(28,26,23,0.25)]">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-text-primary">Room {roomNumber}</h3>
            <p className="mt-0.5 text-xs capitalize text-text-secondary">
              {booking ? booking.status.replaceAll("_", " ") : roomStatus}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer text-sm font-semibold text-text-secondary hover:text-text-primary"
          >
            Close
          </button>
        </div>

        {booking ? (
          <div className="mt-3 rounded-xl border border-border-subtle bg-bg-surface p-3">
            <p className="text-sm font-semibold text-text-primary">{booking.guestName || "Guest"}</p>
            <p className="text-xs text-text-secondary">
              {when(booking.checkIn)} → {when(booking.checkOut)} · {formatCurrency(booking.rate)}
            </p>
            {booking.guestPhone ? <p className="text-xs text-text-muted">{booking.guestPhone}</p> : null}
          </div>
        ) : (
          <p className="mt-3 rounded-xl border border-border-subtle bg-bg-surface p-3 text-xs text-text-secondary">
            No reservation on this room. Housekeeping state: <span className="capitalize">{roomStatus}</span>.
          </p>
        )}

        <div className="mt-4 space-y-2">
          {canCheckIn ? (
            <Button
              className="h-10 w-full"
              disabled={busy !== null}
              onClick={() =>
                void run("Check-in", () =>
                  request(`/api/hotel/reservations/${booking!.id}`, "PATCH", { action: "check_in" })
                )
              }
            >
              {busy === "Check-in" ? "Checking in…" : "Check in"}
            </Button>
          ) : null}

          {canCheckOut ? (
            <Button
              className="h-10 w-full"
              disabled={busy !== null}
              onClick={() => void checkout()}
            >
              {busy === "Check-out" ? "Checking out…" : "Check out"}
            </Button>
          ) : null}

          {booking ? (
            <div className="grid grid-cols-2 gap-2">
              <Button
                variant="secondary"
                className="h-10"
                onClick={() => {
                  setExtending((value) => !value);
                  setEditGuest(false);
                }}
              >
                Extend stay
              </Button>
              <Button
                variant="secondary"
                className="h-10"
                onClick={() => {
                  setEditGuest((value) => !value);
                  setExtending(false);
                }}
              >
                Edit guest
              </Button>
              {["tentative", "confirmed"].includes(booking.status) ? (
                <Button
                  variant="secondary"
                  className="col-span-2 h-10 border-red-200 text-red-600 hover:border-red-300 hover:bg-red-50"
                  onClick={() => {
                    setCancelling((value) => !value);
                    setExtending(false);
                    setEditGuest(false);
                  }}
                >
                  {cancelling ? "Keep reservation" : "Cancel reservation"}
                </Button>
              ) : null}
            </div>
          ) : (
            <Button
              variant="secondary"
              className="h-10 w-full"
              disabled={busy !== null}
              onClick={() =>
                void run("Room free", () => request(`/api/hotel/rooms/${roomId}`, "PATCH", { status: "available" }))
              }
            >
              Mark available
            </Button>
          )}
        </div>

        {balance !== null ? (
          <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3">
            <p className="text-xs font-semibold text-amber-800">
              Folio balance ₹{balance.toFixed(2)} — collect it to check out.
            </p>
            <div className="mt-2 grid grid-cols-2 gap-2">
              <input
                className={field}
                inputMode="decimal"
                placeholder="Amount"
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
              />
              <select className={field} value={method} onChange={(e) => setMethod(e.target.value)}>
                <option value="cash">Cash</option>
                <option value="upi">UPI</option>
                <option value="card">Card</option>
                <option value="wallet">Wallet</option>
                <option value="bank">Bank</option>
              </select>
            </div>
            <Button className="mt-2 h-10 w-full" disabled={busy !== null} onClick={() => void payAndCheckout()}>
              {busy === "Payment" ? "Settling…" : `Pay ₹${amount || balance.toFixed(2)} & check out`}
            </Button>
            <Button
              variant="secondary"
              className="mt-2 h-9 w-full"
              disabled={busy !== null}
              onClick={() => void checkout(true)}
            >
              {busy === "Override" ? "Overriding…" : "Manager override (leave balance open)"}
            </Button>
          </div>
        ) : null}

        {cancelling && booking ? (
          <div className="mt-3 space-y-2 rounded-xl border border-red-200 bg-red-50 p-3">
            <p className="text-xs font-semibold text-red-800">
              Cancelling applies your cancellation policy (refund / retention) and releases the room
              nights, so the dates become bookable again.
            </p>
            <input
              className={field}
              placeholder="Reason (optional)"
              value={reason}
              onChange={(event) => setReason(event.target.value.slice(0, 200))}
            />
            <label className="flex items-center gap-2 text-xs font-medium text-red-800">
              <input
                type="checkbox"
                checked={waiveFees}
                onChange={(event) => setWaiveFees(event.target.checked)}
                className="size-4"
              />
              Waive cancellation fee (manager)
            </label>
            <div className="flex gap-2">
              <Button variant="secondary" className="h-9 flex-1" onClick={() => setCancelling(false)}>
                Keep it
              </Button>
              <Button
                className="h-9 flex-1 bg-red-600 hover:bg-red-700"
                disabled={busy !== null}
                onClick={() => void cancelBooking()}
              >
                {busy === "Cancel" ? "Cancelling…" : "Confirm cancel"}
              </Button>
            </div>
          </div>
        ) : null}

        {extending && booking ? (
          <div className="mt-3 rounded-xl border border-border-subtle bg-bg-surface p-3">
            <p className="text-xs font-semibold text-text-secondary">New check-out</p>
            <div className="mt-1 flex gap-2">
              <input type="date" className={field} value={newCheckOut} onChange={(e) => setNewCheckOut(e.target.value)} />
              <Button
                className="h-10 shrink-0"
                disabled={busy !== null}
                onClick={() =>
                  void run("Extend", () =>
                    request(`/api/hotel/reservations/${booking.id}`, "PATCH", {
                      action: "extend",
                      checkOut: newCheckOut
                    })
                  )
                }
              >
                Save
              </Button>
            </div>
          </div>
        ) : null}

        {editGuest && booking ? (
          <div className="mt-3 space-y-2 rounded-xl border border-border-subtle bg-bg-surface p-3">
            <input className={field} placeholder="Guest name" value={name} onChange={(e) => setName(e.target.value)} />
            <input
              className={field}
              inputMode="numeric"
              placeholder="Phone"
              value={phone}
              onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 10))}
            />
            <Button
              className="h-10 w-full"
              disabled={busy !== null}
              onClick={() =>
                void run("Guest updated", () =>
                  request(`/api/hotel/reservations/${booking.id}`, "PUT", {
                    guest: { name: name.trim(), phone: phone.trim() }
                  })
                )
              }
            >
              Save guest
            </Button>
          </div>
        ) : null}

        {error ? <p className="mt-2 text-xs font-medium text-red-600">{error}</p> : null}
      </div>
    </div>
  );
}
