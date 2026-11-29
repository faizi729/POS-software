"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { toast } from "@/lib/toast";

type FreeRoom = {
  id: string;
  number: string;
  floor: number;
  roomTypeName: string;
  baseRate: number;
  status?: string;
  busy?: boolean;
};

const iso = (date: Date) => date.toISOString().slice(0, 10);
const addDays = (isoDate: string, days: number) =>
  iso(new Date(new Date(`${isoDate}T00:00:00Z`).getTime() + days * 86_400_000));

const field =
  "h-10 w-full rounded-xl border border-border-subtle bg-white px-3 text-sm text-text-primary outline-none";

/** Creates a room reservation from the front of house without leaving the page. */
export function NewReservationModal({
  open,
  onClose,
  today,
  initialRoomId
}: {
  open: boolean;
  onClose: () => void;
  today: string;
  /** Room pre-selected from the tile the biller clicked. */
  initialRoomId?: string;
}) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [idType, setIdType] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [checkIn, setCheckIn] = useState(today);
  const [checkOut, setCheckOut] = useState(addDays(today, 1));
  const [adults, setAdults] = useState("2");
  const [children, setChildren] = useState("0");
  const [rooms, setRooms] = useState<FreeRoom[]>([]);
  const [roomId, setRoomId] = useState("");
  const [loadingRooms, setLoadingRooms] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName("");
    setPhone("");
    setIdType("");
    setIdNumber("");
    setCheckIn(today);
    setCheckOut(addDays(today, 1));
    setAdults("2");
    setChildren("0");
    setRooms([]);
    setRoomId("");
    setError(null);
  }, [open, today]);

  // Free rooms follow the selected dates.
  useEffect(() => {
    if (!open) return;
    if (!checkIn || !checkOut || checkOut <= checkIn) {
      setRooms([]);
      setRoomId("");
      return;
    }
    let cancelled = false;
    (async () => {
      setLoadingRooms(true);
      try {
        const query = new URLSearchParams({ checkIn, checkOut });
        const [freeRes, allRes] = await Promise.all([
          fetch(`/api/hotel/rooms/available?${query.toString()}`, { cache: "no-store" }),
          fetch("/api/hotel/rooms", { cache: "no-store" })
        ]);
        const freePayload = await freeRes.json().catch(() => ({}));
        const allPayload = await allRes.json().catch(() => ({}));
        if (cancelled) return;
        if (!freeRes.ok) throw new Error(freePayload?.error ?? "Could not load rooms");

        const freeList = (freePayload?.data ?? []) as FreeRoom[];
        const freeIds = new Set(freeList.map((room) => room.id));
        const everyRoom = ((allPayload?.data ?? []) as FreeRoom[]).filter(
          (room) => room.status !== "maintenance"
        );

        // Show every sellable room; busy ones stay visible but marked as occupied.
        const merged: FreeRoom[] = (
          everyRoom.length ? everyRoom : freeList
        ).map((room) => ({ ...room, busy: !freeIds.has(room.id) }));

        setRooms(merged);
        setRoomId((current) => {
          const preferred = initialRoomId ?? current;
          const preferredRoom = merged.find((room) => room.id === preferred);
          if (preferredRoom && !preferredRoom.busy) return preferredRoom.id;
          if (preferredRoom?.busy) return preferredRoom.id; // keep it → warning explains why
          return merged.find((room) => !room.busy)?.id ?? "";
        });
        setError(null);
      } catch (caught) {
        if (!cancelled) {
          setRooms([]);
          setError(caught instanceof Error ? caught.message : "Could not load rooms");
        }
      } finally {
        if (!cancelled) setLoadingRooms(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, checkIn, checkOut, initialRoomId]);

  async function book() {
    if (!name.trim()) {
      setError("Guest name is required");
      return;
    }
    if (!roomId) {
      setError("Pick a room for these dates");
      return;
    }
    const picked = rooms.find((room) => room.id === roomId);
    if (picked?.busy) {
      setError(`Room ${picked.number} is already occupied for these dates`);
      return;
    }

    const id = idNumber.trim();
    if (id && !idType) {
      setError("Choose the ID type for the guest's ID number");
      return;
    }
    if (idType === "aadhaar" && id && !/^\d{12}$/.test(id)) {
      setError("Aadhaar number must be exactly 12 digits");
      return;
    }
    if (idType === "pan" && id && !/^[A-Z]{5}\d{4}[A-Z]$/.test(id)) {
      setError("PAN should look like ABCDE1234F");
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/hotel/reservations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomId,
          guest: {
            name: name.trim(),
            phone: phone.trim(),
            idType: idType || undefined,
            idNumber: id || undefined
          },
          checkIn,
          checkOut,
          adults: Number(adults || 2),
          children: Number(children || 0),
          status: "confirmed",
          source: "walk_in",
          advancePaid: 0
        })
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload?.success) {
        throw new Error(payload?.error ?? "Could not create the reservation");
      }
      toast.success("Reservation created", { durationMs: 2400 });
      router.refresh();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create the reservation");
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;

  const selectedRoom = rooms.find((room) => room.id === roomId);
  const allBusy = rooms.length > 0 && rooms.every((room) => room.busy);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(28,26,23,0.4)] p-4 backdrop-blur-sm">
      <div className="w-full max-w-xl rounded-2xl border border-border-subtle bg-white p-5 shadow-[0_20px_60px_rgba(28,26,23,0.25)]">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-text-primary">New reservation</h3>
            <p className="mt-0.5 text-xs text-text-secondary">Guest, dates and a free room — confirmed immediately.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer text-sm font-semibold text-text-secondary hover:text-text-primary"
          >
            Close
          </button>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="text-xs font-semibold text-text-secondary">Guest name</span>
            <input className={field} placeholder="Full name" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span className="text-xs font-semibold text-text-secondary">Phone</span>
            <input
              className={field}
              inputMode="numeric"
              placeholder="10-digit mobile"
              value={phone}
              onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 10))}
            />
          </label>
          <label className="space-y-1">
            <span className="text-xs font-semibold text-text-secondary">ID type</span>
            <select
              className={field}
              value={idType}
              onChange={(e) => {
                setIdType(e.target.value);
                setIdNumber("");
              }}
            >
              <option value="">No ID</option>
              <option value="aadhaar">Aadhaar</option>
              <option value="pan">PAN</option>
              <option value="passport">Passport</option>
              <option value="driving_license">Driving licence</option>
              <option value="voter_id">Voter ID</option>
              <option value="other">Other</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-xs font-semibold text-text-secondary">ID number</span>
            <input
              className={field}
              placeholder={
                idType === "aadhaar"
                  ? "12-digit Aadhaar"
                  : idType === "pan"
                    ? "ABCDE1234F"
                    : "ID / document number"
              }
              value={idNumber}
              disabled={!idType}
              onChange={(e) => {
                const raw = e.target.value;
                if (idType === "aadhaar") setIdNumber(raw.replace(/\D/g, "").slice(0, 12));
                else if (idType === "pan") setIdNumber(raw.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10));
                else setIdNumber(raw.slice(0, 40));
              }}
            />
          </label>
          <label className="space-y-1">
            <span className="text-xs font-semibold text-text-secondary">Check-in</span>
            <input type="date" className={field} value={checkIn} onChange={(e) => setCheckIn(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span className="text-xs font-semibold text-text-secondary">Check-out</span>
            <input type="date" className={field} value={checkOut} onChange={(e) => setCheckOut(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span className="text-xs font-semibold text-text-secondary">Adults</span>
            <input type="number" min={1} max={20} className={field} value={adults} onChange={(e) => setAdults(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span className="text-xs font-semibold text-text-secondary">Children</span>
            <input type="number" min={0} max={20} className={field} value={children} onChange={(e) => setChildren(e.target.value)} />
          </label>
        </div>

        <div className="mt-3">
          <p className="text-xs font-semibold text-text-secondary">Room</p>
          <div className="mt-1 max-h-44 overflow-y-auto rounded-xl border border-border-subtle bg-bg-surface p-1">
            {loadingRooms ? <p className="px-3 py-3 text-sm text-text-muted">Checking availability…</p> : null}
            {!loadingRooms && rooms.length === 0 ? (
              <p className="px-3 py-3 text-sm text-text-muted">No rooms configured.</p>
            ) : null}
            {allBusy ? (
              <p className="px-3 py-2 text-xs font-semibold text-red-600">
                Every room is already occupied for these dates — change the dates.
              </p>
            ) : null}
            {rooms.map((room) => (
              <button
                key={room.id}
                type="button"
                disabled={room.busy}
                onClick={() => {
                  if (room.busy) return;
                  setRoomId(room.id);
                }}
                className={[
                  "flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm transition",
                  room.busy
                    ? "cursor-not-allowed opacity-60"
                    : roomId === room.id
                      ? "cursor-pointer bg-text-primary text-white"
                      : "cursor-pointer text-text-primary hover:bg-white",
                  room.busy && roomId === room.id ? "bg-red-50" : ""
                ].join(" ")}
              >
                <span className="font-medium">
                  {room.number} · {room.roomTypeName || "Room"}
                </span>
                <span className="text-xs">{room.busy ? "already occupied" : `Floor ${room.floor}`}</span>
              </button>
            ))}
          </div>
          {selectedRoom?.busy ? (
            <p className="mt-2 text-xs font-semibold text-red-600">
              Room {selectedRoom.number} is already occupied for these dates — pick another room or
              change the dates.
            </p>
          ) : null}
        </div>

        {error ? <p className="mt-2 text-xs font-medium text-red-600">{error}</p> : null}

        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" className="h-10" onClick={onClose}>
            Cancel
          </Button>
          <Button className="h-10 px-5" disabled={saving || Boolean(selectedRoom?.busy)} onClick={() => void book()}>
            {saving ? "Booking…" : "Create reservation"}
          </Button>
        </div>
      </div>
    </div>
  );
}
