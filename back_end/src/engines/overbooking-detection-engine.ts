import type { PrismaClient } from "@prisma/client";
import { requireActiveConfigValue } from "../lib/config-store.js";
import { committedHoldSpans, type ClaimSpan } from "../lib/entry-inventory-claim.js";
import { findRoomBookingConflicts } from "../lib/room-booking-conflicts.js";
import type { ToleratedClaim } from "../lib/room-move-claims.js";

export type OverbookingResult = {
  overbookingDetected: boolean;
  triggerType: "DELIBERATE" | "OTA_CONFLICT";
  reason: string;
  /** Each room over the limit, with the other bookings claiming it on the same nights. */
  conflicts: Array<{ roomId: string; peerEntryIds: string[] }>;
};

function rangesOverlap(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
  return aStart.getTime() < bEnd.getTime() && bStart.getTime() < aEnd.getTime();
}

/**
 * SIG-S4 §5.1 — physical room overcommit: other bookings claiming the same room on the same NIGHTS
 * (read by `findRoomBookingConflicts`, the search's and the block step's reading — see below), vs
 * configured `overbooking.maxAllowedRooms` (extra simultaneous claims allowed per room).
 *
 * Judged night by night (2026-09-19). It used to compare the booking's WHOLE stay against every
 * other hold on the booking's FIRST room — so a stay extension that moves the guest out of room
 * 303 on the 21st, precisely because 303 is someone else's that night, was refused at the
 * re-freeze as a "deliberate overbooking" and left the in-house guest's booking at Set up. Holds
 * are now read through `committedHoldSpans` — the per-night snapshot when there is one, else the
 * primary room over the stay — the same reading the S1 search and the committed-hold gate use, so
 * a hold's other rooms count too, not only its primary. Bookings that no longer hold rooms
 * (cancelled, expired, closed, no-show) are not peers, and a peer that left early claims nothing
 * after its departure.
 */
export async function detectOverbookingForSpans(
  prisma: PrismaClient,
  input: {
    entryId: string;
    otaSource: boolean;
    spans: ClaimSpan[];
    /** A room move's partner, passed over on exactly the room it is leaving (lib/room-move-claims.ts). */
    tolerate?: ToleratedClaim[];
  },
): Promise<OverbookingResult> {
  const maxAllowed = await requireActiveConfigValue<number>(prisma, "overbooking.maxAllowedRooms").catch(() => 0);
  const max = Number(maxAllowed ?? 0);
  const triggerType = input.otaSource ? "OTA_CONFLICT" : "DELIBERATE";

  const spans = input.spans.filter((s) => s.endDate.getTime() > s.startDate.getTime());
  if (spans.length === 0) {
    return { overbookingDetected: false, triggerType, reason: "NO_ROOM_BOUND_HOLD", conflicts: [] };
  }
  const windowStart = new Date(Math.min(...spans.map((s) => s.startDate.getTime())));
  const windowEnd = new Date(Math.max(...spans.map((s) => s.endDate.getTime())));

  // The other bookings' claims, read the way the search, the chart and the block step read them
  // (2026-12-06, the hotel's ENT-20261125-0003): a reserved booking by the rooms handed out to it,
  // its block's saved plan only until rooms are handed out; a block only while it is live; a guest
  // still in, an extension being paid for and a move in progress as the shared finder counts them.
  // This used to read every PLACED or CONFIRMED block, however old, and never the rooms handed out:
  // ENT-20261202-0004's block of 2 Dec planned Room 201 for its last night, the desk handed it Room
  // 301 for the whole stay, and every move into 201 that night was refused as an overbooking of 201
  // while the chart showed 201 empty and 301 holding two bookings. A plan at Negotiation (a
  // speculative hold) is still not counted here — it never was.
  const claims = await findRoomBookingConflicts(prisma, {
    roomIds: [...new Set(spans.map((s) => s.roomId))],
    checkIn: windowStart,
    checkOut: windowEnd,
    excludeEntryId: input.entryId,
    tolerate: input.tolerate,
  });
  const peersByRoom = new Map<string, Set<string>>();
  for (const c of claims) {
    if (c.source === "HOLD" && c.holdKind === "SPECULATIVE") continue;
    for (const mine of spans) {
      if (mine.roomId !== c.roomId) continue;
      if (!rangesOverlap(mine.startDate, mine.endDate, c.startDate, c.endDate)) continue;
      const set = peersByRoom.get(mine.roomId) ?? new Set<string>();
      set.add(c.entryId);
      peersByRoom.set(mine.roomId, set);
    }
  }

  const conflicts = [...peersByRoom]
    .filter(([, entryIds]) => entryIds.size > max)
    .map(([roomId, entryIds]) => ({ roomId, peerEntryIds: [...entryIds].sort() }));
  const overbookingDetected = conflicts.length > 0;
  return {
    overbookingDetected,
    triggerType,
    reason: overbookingDetected
      ? `${conflicts.map((c) => `room=${c.roomId} overlappingPeers=${c.peerEntryIds.length}`).join("; ")} maxAllowedOver=${max}`
      : "OK",
    conflicts,
  };
}

/** The booking's own committed hold, read night by night — see `detectOverbookingForSpans`. */
export async function detectOverbooking(prisma: PrismaClient, input: { entryId: string; otaSource: boolean }): Promise<OverbookingResult> {
  const triggerType = input.otaSource ? "OTA_CONFLICT" : "DELIBERATE";
  const entry = await prisma.entry.findUnique({
    where: { id: input.entryId },
    select: { checkInDate: true, checkOutDate: true, committedHold: { select: { roomId: true, perNightBreakdown: true } } },
  });
  if (!entry?.committedHold) {
    return { overbookingDetected: false, triggerType, reason: "NO_ROOM_BOUND_HOLD", conflicts: [] };
  }
  const checkIn = entry.checkInDate ?? new Date();
  const checkOut = entry.checkOutDate ?? new Date(checkIn.getTime() + 86400_000);
  return detectOverbookingForSpans(prisma, {
    entryId: input.entryId,
    otaSource: input.otaSource,
    spans: committedHoldSpans(entry.committedHold, { checkIn, checkOut }),
  });
}
