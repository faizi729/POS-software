"use client";

import { useState } from "react";
import { CalendarPlus } from "lucide-react";

import { NewReservationModal } from "@/components/hotel/new-reservation-modal";
import { RoomActionModal, type ActionBooking } from "@/components/hotel/room-action-modal";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils/cn";
import { formatCurrency } from "@/lib/utils/format";

export type TileRoom = {
  id: string;
  number: string;
  floor: number;
  status: string;
  roomTypeName: string;
  baseRate: number;
};

export type TileReservation = {
  id: string;
  roomId: string;
  roomNumber: string;
  guestName: string;
  guestPhone: string;
  checkIn: string;
  checkOut: string;
  status: string;
  rate: number;
};

const shortDate = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    timeZone: "UTC"
  });

const toneFor = (state: string) =>
  state === "occupied"
    ? "border-red-200 bg-red-50"
    : state === "dirty"
      ? "border-amber-200 bg-amber-50"
      : state === "maintenance"
        ? "border-zinc-200 bg-zinc-50"
        : "border-emerald-200 bg-emerald-50";

/**
 * Plain room tiles. A room only shows guest/booking details once a reservation exists —
 * no empty calendar grid, no placeholder rows.
 */
export function RoomsTiles({
  rooms,
  reservations,
  today
}: {
  rooms: TileRoom[];
  reservations: TileReservation[];
  today: string;
}) {
  const [bookingOpen, setBookingOpen] = useState(false);
  const [presetRoomId, setPresetRoomId] = useState<string | undefined>(undefined);
  const [activeRoom, setActiveRoom] = useState<TileRoom | null>(null);

  const activeByRoom = new Map<string, TileReservation>();
  for (const reservation of reservations) {
    // A checked-out / cancelled / no-show stay is history — it must not hold the room.
    if (["cancelled", "checked_out", "no_show"].includes(reservation.status)) continue;
    const current = activeByRoom.get(reservation.roomId);
    const isInHouse = reservation.status === "checked_in";
    const isCurrent =
      reservation.checkIn <= today && reservation.checkOut > today;

    if (!current) {
      activeByRoom.set(reservation.roomId, reservation);
      continue;
    }
    const currentInHouse = current.status === "checked_in";
    const currentIsNow = current.checkIn <= today && current.checkOut > today;
    // Prefer the guest who is in the room, then the one staying today, then the nearest booking.
    if ((isInHouse && !currentInHouse) || (isCurrent && !currentIsNow && !currentInHouse) || (isCurrent && !currentIsNow)) {
      activeByRoom.set(reservation.roomId, reservation);
    }
  }

  const bookedCount = rooms.filter((room) => activeByRoom.has(room.id)).length;

  /** A reservation covering today holds the room, even before the guest checks in. */
  const stayingNow = (booking?: TileReservation) =>
    Boolean(
      booking &&
        ["tentative", "confirmed", "checked_in"].includes(booking.status) &&
        (booking.status === "checked_in" || (booking.checkIn <= today && booking.checkOut > today))
    );

  const occupiedCount = rooms.filter((room) => stayingNow(activeByRoom.get(room.id))).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="label-text">Rooms</p>
          <h2 className="mt-1 text-lg font-semibold tracking-[-0.02em] text-text-primary">Room tiles</h2>
          <p className="mt-1 text-xs text-text-secondary">
            {rooms.length} rooms · {occupiedCount} occupied · {bookedCount} with a reservation
          </p>
        </div>
        <button
          type="button"
          onClick={() => setBookingOpen(true)}
          className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-xl border border-border-subtle bg-bg-elevated px-4 text-sm font-semibold text-text-primary transition hover:border-border-strong"
        >
          <CalendarPlus className="h-4 w-4" /> New reservation
        </button>
      </div>

      {rooms.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-border-strong bg-bg-surface px-4 py-8 text-center text-sm text-text-secondary">
          No rooms yet — add room types and rooms from Rooms → Setup.
        </p>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {rooms.map((room) => {
          const booking = activeByRoom.get(room.id);
          const state = stayingNow(booking)
            ? "occupied"
            : room.status === "occupied"
              ? "available"
              : room.status;

          // Only a stay that covers today (or a dirty/maintenance room) opens room actions.
          // A room with just a FUTURE booking must still be bookable for other dates.
          function handleClick() {
            const staying = stayingNow(booking);
            if (staying || (!booking && (state === "dirty" || state === "maintenance"))) {
              setActiveRoom(room);
              return;
            }
            setPresetRoomId(room.id);
            setBookingOpen(true);
          }

          return (
            <div
              key={room.id}
              role="button"
              tabIndex={0}
              onClick={handleClick}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  handleClick();
                }
              }}
              className={cn(
                "block min-h-[8.5rem] w-full cursor-pointer rounded-2xl border p-5 text-left transition hover:border-border-strong",
                toneFor(state)
              )}
            >
              <div className="flex items-start justify-between gap-2">
                <p className="text-2xl font-bold leading-none text-text-primary">{room.number}</p>
                <Badge variant="neutral" className="capitalize">
                  {state === "occupied" ? "occupied" : state === "dirty" ? "dirty" : state === "maintenance" ? "maintenance" : "vacant"}
                </Badge>
              </div>

              <p className="mt-1.5 text-sm text-text-secondary">
                {room.roomTypeName || "Room"} · Floor {room.floor}
              </p>
              <p className="text-xs text-text-muted">{formatCurrency(room.baseRate)} / night</p>

              {booking ? (
                <div className="mt-3 rounded-xl border border-border-subtle bg-white/80 px-3 py-2">
                  <p className="truncate text-sm font-semibold text-text-primary">
                    {booking.guestName || "Guest"}
                  </p>
                  <p className="text-xs text-text-secondary">
                    {shortDate(booking.checkIn)} → {shortDate(booking.checkOut)}
                  </p>
                  <div className="mt-0.5 flex items-center justify-between gap-2">
                    <p className="text-[11px] font-medium capitalize text-text-muted">
                      {booking.status.replaceAll("_", " ")}
                      {booking.guestPhone ? ` · ${booking.guestPhone}` : ""}
                    </p>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        setActiveRoom(room);
                      }}
                      className="shrink-0 cursor-pointer text-[11px] font-semibold text-accent-primary hover:underline"
                    >
                      Manage
                    </button>
                  </div>
                </div>
              ) : (
                <p className="mt-3 text-xs text-text-muted">No reservation</p>
              )}
            </div>
          );
        })}
      </div>

      <NewReservationModal
        open={bookingOpen}
        onClose={() => {
          setBookingOpen(false);
          setPresetRoomId(undefined);
        }}
        today={today}
        initialRoomId={presetRoomId}
      />

      {activeRoom ? (
        <RoomActionModal
          key={activeRoom.id}
          roomId={activeRoom.id}
          roomNumber={activeRoom.number}
          roomStatus={activeRoom.status}
          booking={(activeByRoom.get(activeRoom.id) as ActionBooking | undefined) ?? null}
          today={today}
          onClose={() => setActiveRoom(null)}
        />
      ) : null}
    </div>
  );
}
