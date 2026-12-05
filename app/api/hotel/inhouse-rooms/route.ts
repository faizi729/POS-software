import { NextRequest, NextResponse } from "next/server";

import { ok, handleRouteError } from "@/lib/api/response";
import { withAuth } from "@/lib/auth/with-auth";
import { connectToDatabase } from "@/lib/db/connect";
import { requireModuleForTenant } from "@/lib/modules";
import { Reservation } from "@/models";

/**
 * In-house (checked-in) rooms — the only rooms a POS bill may be charged to.
 * Returns the room, the guest and the reservation the charge will land on.
 */
export async function GET(request: NextRequest) {
  try {
    return withAuth<any>(["owner", "manager", "front_desk", "cashier", "staff"], async (_req, _ctx, session) => {
      await requireModuleForTenant(session.restaurantId, "rooms");
      await connectToDatabase();

      const stays = await Reservation.find({
        restaurantId: session.restaurantId,
        status: "checked_in"
      })
        .populate({ path: "roomId", select: "number floor status" })
        .populate({ path: "guestId", select: "name phone" })
        .select("roomId guestId checkIn checkOut")
        .sort({ checkIn: 1 })
        .lean();

      const rooms = stays
        .map((stay) => {
          const room = stay.roomId as unknown as { _id?: unknown; number?: string; floor?: number } | null;
          const guest = stay.guestId as unknown as { name?: string; phone?: string } | null;
          if (!room?._id) return null;
          return {
            roomId: String(room._id),
            number: room.number ?? "",
            floor: room.floor ?? 1,
            guestName: guest?.name ?? "",
            guestPhone: guest?.phone ?? "",
            reservationId: String(stay._id),
            checkIn: stay.checkIn ? new Date(stay.checkIn).toISOString().slice(0, 10) : "",
            checkOut: stay.checkOut ? new Date(stay.checkOut).toISOString().slice(0, 10) : ""
          };
        })
        .filter(Boolean)
        .sort((a, b) => String(a!.number).localeCompare(String(b!.number), undefined, { numeric: true }));

      const res = ok(rooms);
      (res as NextResponse).headers.set("Cache-Control", "private, no-store, max-age=0");
      return res;
    })(request, {});
  } catch (error) {
    return handleRouteError(error);
  }
}
