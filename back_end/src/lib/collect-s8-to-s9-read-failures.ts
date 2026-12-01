import type { Prisma } from "@prisma/client";
import { HandoffType, Stage } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";
import type { StageGateFailureItem } from "./errors.js";
import * as disputeGateEngine from "../engines/dispute-gate-engine.js";
import { listStayChargeGapsForCompleteAuditStayNightsS8ToS9, missingRoomChargeWords } from "../policies/24-night-audit/p62-room-charge-present-for-complete-audit-s8-to-s9.js";
import { peekH4S8ExitFailure } from "../policies/25-handoff/p63-handoff-lifecycle-gates.js";
import { readBookingInspectionStanding, roomListWords } from "./room-inspection-standing.js";
import { readRoomsReleasedByBooking } from "./rooms-released-by-booking.js";
import { readBookingDamages, unansweredDamageRooms } from "./damage-standing.js";
import { damageNotAnsweredForS8Exit } from "../policies/36-damage-assessment/p81-damage-assessment-gates.js";
import { effectiveCheckOutDate } from "./stay-dates.js";

export type EntryWithFolioReservation = Prisma.EntryGetPayload<{
  include: { folio: true; reservation: true };
}>;

/**
 * Read-only S8→S9 gate collection (SIG “collect failures” slice).
 * Mutating steps (H5 build) must run **after** this returns an empty array.
 */
export async function collectS8ToS9ReadOnlyFailures(
  prisma: PrismaClient,
  args: { entryId: string; entry: EntryWithFolioReservation },
): Promise<StageGateFailureItem[]> {
  const { entryId, entry } = args;
  const failures: StageGateFailureItem[] = [];

  const unresolvedAnomalyCount = await prisma.nightAuditAnomaly.count({
    where: { entryId, resolvedAt: null },
  });
  if (unresolvedAnomalyCount > 0) {
    failures.push({
      blockingCondition: "NIGHT_AUDIT_ANOMALY_UNRESOLVED",
      message: `The night audit flagged ${unresolvedAnomalyCount === 1 ? "a problem" : `${unresolvedAnomalyCount} problems`} on this booking's bill that ${unresolvedAnomalyCount === 1 ? "is" : "are"} not settled yet`,
    });
  }

  const folio = entry.folio;
  if (folio && entry.reservation) {
    // The nights the guest stayed: to the day they left when they left early (2026-11-28, the
    // hotel's ENT-20261124-0026 — it left on 26 Nov, booked to 29 Nov, and the nights after it left
    // were read as nights with no room charge, so it could never move to Closed).
    const checkOut = effectiveCheckOutDate(entry) ?? entry.reservation.frozenCheckOutDate;
    const gaps = await listStayChargeGapsForCompleteAuditStayNightsS8ToS9(prisma, {
      folioId: folio.id,
      checkIn: entry.reservation.frozenCheckInDate,
      checkOut,
    });
    // A night is not missing its charge when this booking's own rule says it is posted: no room
    // held that night (every room had left), or an apartment's rent period whose line is on its
    // first night. The same rule the move to Check-out reads (isBookingNightPosted).
    const { isBookingNightPosted } = await import("../services/application/s7-night-audit-service.js");
    const stillMissing: typeof gaps = [];
    for (const g of gaps) {
      if (!(await isBookingNightPosted(prisma, entryId, new Date(`${g.operatingDateIso}T00:00:00.000Z`)))) stillMissing.push(g);
    }
    const roomDates = stillMissing.map((g) => g.operatingDateIso);
    if (roomDates.length) {
      failures.push({
        blockingCondition: "UNPOSTED_ROOM_CHARGE_AT_S8_EXIT",
        message: missingRoomChargeWords(roomDates),
      });
    }
  }

  const key = await prisma.keyReturnRecord.findFirst({ where: { entryId }, orderBy: { createdAt: "desc" } });
  if (!key) {
    failures.push({ blockingCondition: "KEY_RETURN_NOT_RECORDED", message: "Key return not recorded" });
  }

  // Every room the guest held is released — read off this booking's own record, never the room's
  // flag as it is now (2026-11-24: housekeeping's clean or the next guest's check-in changes the
  // flag, and a booking still at Check-out then could never close).
  const released = await readRoomsReleasedByBooking(prisma, entryId);
  if (!released.rooms.length) {
    failures.push({
      blockingCondition: "ROOM_ASSIGNMENT_OR_ROOM_MISSING",
      message: "This booking has no room on record to check out of",
    });
  } else if (!released.allReleased) {
    const still = released.rooms.filter((r) => !r.released).map((r) => r.roomNumber);
    failures.push({
      blockingCondition: "ROOM_NOT_DEPARTED_DIRTY",
      message: `${roomListWords(still)} ${still.length > 1 ? "are" : "is"} not released yet — settling the bill releases the rooms`,
    });
  }

  // Checked in without ID (2026-12-01): the details are filled in before the stay closes, or the GM
  // or an admin lets the guests leave without them.
  const { idsOwedAtCheckout } = await import("../services/domain/id-waiver-service.js");
  const idsOwed = await idsOwedAtCheckout(prisma, entryId);
  if (idsOwed) {
    failures.push({
      blockingCondition: "IDS_NOT_COLLECTED",
      message: `Checked in without ID: ${idsOwed.words}. Fill them in on the Guests tab, or ask ${idsOwed.approvers} to let the guests leave without them`,
    });
  }

  // Every room the guest leaves is inspected, or its inspection put off (2026-10-26 — one
  // inspection per room; it had been one per booking).
  const inspections = await readBookingInspectionStanding(prisma, entryId);
  if (!inspections.allRecorded) {
    const missing = inspections.rooms.filter((r) => r.standing.state === "NOT_RECORDED").map((r) => r.roomNumber);
    failures.push({
      blockingCondition: "INSPECTION_NOT_COMPLETE_OR_DEFERRED",
      message: missing.length
        ? `${roomListWords(missing)} not inspected — inspect ${missing.length > 1 ? "each" : "it"}, or put the inspection off to after departure`
        : "Room inspection not complete or deferred",
    });
  }

  // A damage found is answered — charged, waived, or left to decide after departure (2026-10-26).
  const damageFail = damageNotAnsweredForS8Exit({ unansweredRooms: unansweredDamageRooms(await readBookingDamages(prisma, entryId)) });
  if (damageFail) failures.push(damageFail);

  const gate = await disputeGateEngine.canProgressStage(prisma, entryId, Stage.S9);
  if (gate.result !== "CLEAR") {
    failures.push({
      blockingCondition: "DISPUTE_GATE_BLOCKED",
      message: "Dispute gate blocks S8→S9 — disputes must be RESOLVED or CLOSED (no override at this transition)",
    });
  }

  const h4 = await prisma.handoffRecord.findFirst({
    where: { entryId, handoffType: HandoffType.H4 },
    orderBy: { createdAt: "desc" },
  });
  const h4Fail = peekH4S8ExitFailure({ h4 });
  if (h4Fail) failures.push(h4Fail);

  return failures;
}
