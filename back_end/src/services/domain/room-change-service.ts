import type { PrismaClient } from "@prisma/client";
import { HandoffState, HandoffType, InventoryClaimState, Prisma, Stage } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { dayWord, stepWord } from "../../lib/plain-words.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { readOptionSelected } from "../../lib/option-selected-reader.js";
import { foldIsoNightsToRanges } from "../../lib/entry-inventory-claim.js";
import { enforceNoOverbookingForPlannedStay } from "../../policies/17-overbooking/p41-overbooking-requires-gm-mitigation.js";
import { enforceMultiBookingAcknowledgedForNewDates } from "../../policies/04-duplicate-detection/p13-multi-booking-ack-required.js";
import {
  currentPerNightPicture,
  derivePartySlots,
  describeSeatingRepair,
  apartmentGroupsFromTerms,
  limitPictureToRowsHeld,
  repairPartySeating,
  repointStrayRows,
  resolveCompositionBasis,
  successorChainFromConfigs,
  type RoomSeatingFacts,
  type SeatingRepairAction,
} from "../../lib/party-seating.js";
import { loadChildPolicyBundle } from "./child-policy-service.js";
import { roomsLeftOf } from "../../lib/plan-room-left.js";
import { findRoomBookingConflicts, type RoomBookingConflict } from "../../lib/room-booking-conflicts.js";
import { resolveOperativeQuotation } from "../../lib/operative-quotation.js";
import { allocateReadableId } from "../../lib/readable-id.js";
import { transitionRoomClaimState } from "../../lib/room-claim-state.js";
import { cancelEntryTimersByCode } from "../../lib/cancel-entry-timers-by-code.js";
import { readHandoffChecklistContent } from "../../lib/handoff-checklist.js";
import { hydrateRoomAssignmentComposition } from "../../lib/hydrate-room-assignment-composition.js";
import {
  enforceNoOverlappingBookingForCommittedHold,
  enforceCommittedHoldRoomPhysicallyUsable,
} from "../../policies/11-committed-hold/p26-committed-hold-inventory-availability.js";
import {
  enforceDateMoveAuthority,
  enforceRepriceAuthorityForStage,
  enforceRoomChangeAuthorityForStage,
} from "../../policies/23-room-change/p58-room-change-mode-trigger.js";
import { enforceFloorBeforeWalk } from "../../lib/msr-floor.js";
import { enforceEntryActiveForStageTransition } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { enforceRoomPhysicallyAssignableForS5 } from "../../policies/01-availability/p01-s5-room-assignment-eligibility-gates.js";
import { backflowRoomChangeToS2 } from "../../state-machines/backflows-state-machine.js";
import { progressS2ToS3 } from "../../state-machines/s2-s3-state-machine.js";
import { progressStageS5ToS6 } from "../../state-machines/entry-lifecycle-state-machine.js";
import * as s3HoldService from "./s3-hold-service.js";
import { ROOM_BED_TYPES, assertBedTypeAllowedForRoom, effectiveAllowedBedTypes, setRoomBedType, type RoomBedType } from "./room-bed-type-service.js";
import {
  createQuotation,
  enforceRoomCompositionsPriceable,
  type QuotationDraftInput,
  type RoomCompositionServiceInput,
} from "./s2-quotation-service.js";
import { confirmReservation } from "./s4-confirmation-service.js";
import { recordCommunicationAcknowledgement } from "./communication-acknowledgement-service.js";
import { assignRoomsFromSealedPerNight } from "./room-assignment-service.js";
import { arrivalSkipWords, runPreArrivalWindowActivationWorker } from "../../workers/w4-pre-arrival-window-activation-worker.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { hotelTodayUtc } from "../../lib/stay-dates.js";
import { carryBookingRooms, readBookingRooms, sealHasBookingRooms } from "../../lib/booking-rooms.js";
import type { ToleratedClaim } from "../../lib/room-move-claims.js";
import { recordHeldDocument, type HeldDocumentReason } from "../../lib/held-documents.js";
import { carryAdvancePinsAcrossNewPass } from "./s3-payment-service.js";
import { supersedePendingInvoicesTx } from "./s3-folio-service.js";

/**
 * IN-PLACE ROOM CHANGE (2026-08-12 operator ruling) — one desk action, the full governed
 * journey in the backend.
 *
 * The operator changes one room of the booking from whatever step they are on (S5 Arrival,
 * S6 Check-in, S7 Stay) without leaving the page. The backend runs everything the lifecycle
 * demands, exactly as if the booking had walked back to the start and forward again:
 *
 *   1. Governed ROOM_CHANGE re-entry → NEW SEGMENT opening at S2 (every room change rolls a
 *      segment — same-type or cross-type; SIG-S7 §84 / AC-S7-20, confirmed by the operator).
 *   2. The prior basis is carried over with ONE room substituted, and the substitute is
 *      revalidated against live availability with the SAME predicates S1 uses
 *      (`findRoomBookingConflicts` + p26 physical usability) — "in the backend it should be
 *      as if it's starting from S1".
 *   3. A quotation is minted SILENTLY as the new segment's priced basis (the segment-scoped
 *      S2-exit gate and the S4 re-freeze require one, and for a cross-type change the new
 *      price has to live somewhere) — but nothing is sent to the guest. Generate-vs-send:
 *      the desk offers Send only if the guest asks for the bill. The proforma is NOT
 *      re-issued and the advance already received stands (operator ruling).
 *   4. The walk back to the origin stage runs server-side: S2→S3 (hold re-placed on the
 *      substituted selection), S3→S4 (re-freeze; new Reservation row for the new segment;
 *      the new voucher's answer is recorded as the guest's room-change request itself),
 *      then S4→origin (W4 funnel for S5/S6 origins; a compressed SIG-S6 §102 return for the
 *      in-house S7 origin — the arrival ceremony is not re-run mid-stay).
 *
 * PARTIAL-OUTCOME CONTRACT (mirrors `duplicateSegmentIntoNew`): the re-entry commits first
 * and is irreversible. If a later step blocks (e.g. the advance evaluation refuses the
 * re-freeze), the call still resolves with `walk.blocked` naming the stage and reason — the
 * new segment is real, the substituted basis is sealed, and the operator finishes the
 * remaining steps through the normal desk flow (which now reads the substituted rooms).
 */

type Actor = { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" };

const DAY_MS = 86_400_000;

/**
 * In-house (S7) fidelity for an in-place change: the new setup applies from TONIGHT, so the
 * nights the guest has ALREADY slept are pinned to what they were, as per-night overrides on
 * the room's single composition row (every consumer keys compositions by roomId, so splitting
 * the row is not an option). The quotation then prices slept nights as they were charged and
 * remaining nights as asked, and the stay total still reconciles with the folio.
 *
 * Meals and the extra-bed count are the only things a per-night override can carry — a
 * negotiated RATE cannot be expressed per night, which is exactly why a mid-stay rate change
 * is a GM decision (p58 `enforceRepriceAuthorityForStage`) and why the desk warns that
 * already-posted nights need a folio correction rather than being silently re-billed.
 *
 * Shared by the field-patch path (`adjustments`) and the full-table re-price so the two
 * cannot disagree about what a slept night cost.
 */
function pinSleptNightsToPriorSetup(
  row: RoomCompositionServiceInput,
  prior: { composition: RoomCompositionServiceInput | null; mealsChanged: boolean; bedsChanged: boolean },
  sleptNights: string[],
): void {
  if (sleptNights.length === 0 || (!prior.mealsChanged && !prior.bedsChanged)) return;
  const priorOverrides = prior.composition?.nightMealOverrides ?? [];
  const priorMeals = {
    mealPlanCpCount: prior.composition?.mealPlanCpCount ?? 0,
    mealPlanMaplCount: prior.composition?.mealPlanMaplCount ?? 0,
    mealPlanMapdCount: prior.composition?.mealPlanMapdCount ?? 0,
    mealPlanApCount: prior.composition?.mealPlanApCount ?? 0,
    mealPlanOthersCount: prior.composition?.mealPlanOthersCount ?? 0,
    othersBreakfastPax: prior.composition?.othersBreakfastPax ?? 0,
    othersLunchPax: prior.composition?.othersLunchPax ?? 0,
    othersDinnerPax: prior.composition?.othersDinnerPax ?? 0,
  };
  const priorBeds = prior.composition?.extraBedCount ?? 0;
  const keep = [...(row.nightMealOverrides ?? [])].filter((o) => !sleptNights.includes(String(o.date).slice(0, 10)));
  for (const date of sleptNights) {
    const own = priorOverrides.find((o) => String(o.date).slice(0, 10) === date) ?? null;
    // That night's own exception wins over the room default when one existed.
    const meals = prior.mealsChanged
      ? own
        ? {
            mealPlanCpCount: own.mealPlanCpCount ?? 0,
            mealPlanMaplCount: own.mealPlanMaplCount ?? 0,
            mealPlanMapdCount: own.mealPlanMapdCount ?? 0,
            mealPlanApCount: own.mealPlanApCount ?? 0,
            mealPlanOthersCount: own.mealPlanOthersCount ?? 0,
            othersBreakfastPax: own.othersBreakfastPax ?? 0,
            othersLunchPax: own.othersLunchPax ?? 0,
            othersDinnerPax: own.othersDinnerPax ?? 0,
          }
        : priorMeals
      : own
        ? {
            mealPlanCpCount: own.mealPlanCpCount,
            mealPlanMaplCount: own.mealPlanMaplCount,
            mealPlanMapdCount: own.mealPlanMapdCount,
            mealPlanApCount: own.mealPlanApCount,
            mealPlanOthersCount: own.mealPlanOthersCount,
            othersBreakfastPax: own.othersBreakfastPax,
            othersLunchPax: own.othersLunchPax,
            othersDinnerPax: own.othersDinnerPax,
          }
        : {};
    keep.push({
      date: `${date}T00:00:00.000Z`,
      ...meals,
      ...(prior.bedsChanged ? { extraBedCount: priorBeds } : {}),
    });
  }
  keep.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  row.nightMealOverrides = keep;
}

function isoNightsBetween(checkIn: Date, checkOut: Date): string[] {
  const out: string[] = [];
  const start = Date.UTC(checkIn.getUTCFullYear(), checkIn.getUTCMonth(), checkIn.getUTCDate());
  const end = Date.UTC(checkOut.getUTCFullYear(), checkOut.getUTCMonth(), checkOut.getUTCDate());
  for (let t = start; t < end; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}


export type RoomChangeCandidate = {
  roomId: string;
  roomNumber: string;
  roomTypeId: string;
  roomTypeName: string | null;
  bedType: string | null;
  sameType: boolean;
  physicalState: string;
  isDeficient: boolean;
  /** Nights the change would claim this room for (the from-room's nights; S7 → from tonight). */
  nights: number;
  /**
   * The room's standing over the substitution nights, in the S1 availability vocabulary
   * (2026-08-13, operator request — "show the status of the room like in S1"): FREE rooms are
   * pickable; the rest are shown with WHY they are not, so the operator sees the same picture
   * the S1 table would paint instead of unavailable rooms silently missing from the list.
   */
  availability: "FREE" | "RESERVED" | "HELD" | "BLOCKED" | "MAINTENANCE";
  /** Only FREE rooms can be picked — the others are display-only context. */
  selectable: boolean;
  /** Authority the pick needs (p58): same-type L1, cross-type (upgrade/downgrade) L2. */
  requiredLevel: "L1" | "L2";
  /** Who claims the room, when RESERVED/HELD — same context S1's cell tooltips carry. */
  claimedBy: {
    guestName: string | null;
    bookingRef: string | null;
    startDate: string;
    endDate: string;
    holdKind: "COMMITTED" | "SPECULATIVE" | null;
  } | null;
  /** The recorded reason, when BLOCKED. */
  blockedReason: string | null;
  /**
   * Night-by-night standing over the substitution nights (2026-08-14, operator request — the
   * single `availability` states the WORST night; this states WHICH nights, with dates, so a
   * multi-night stay sees the whole picture, not just check-in night). Same vocabulary as the
   * S1 table's cells; a room taken on one night of three shows two FREE nights and one claimed.
   */
  perNight: Array<{
    date: string;
    status: "FREE" | "RESERVED" | "HELD" | "BLOCKED" | "MAINTENANCE";
    claimedBy: { guestName: string | null; bookingRef: string | null; holdKind: "COMMITTED" | "SPECULATIVE" | null } | null;
  }>;
  /** How many of the substitution nights this room is actually free on. */
  freeNightCount: number;
};

export type RoomChangeCandidatesResult = {
  entryId: string;
  originStage: string;
  fromRoom: { roomId: string; roomNumber: string; roomTypeId: string; roomTypeName: string | null };
  /** ISO nights the substitution would cover — the from-room's claimed nights (S7: from tonight). */
  substitutionNights: string[];
  /**
   * The CURRENT room's own standing over those nights, this booking's claims left out
   * (2026-10-19, operator: two bookings picked Room 206 for the same nights and the other one
   * reserved it first; the table drew 206 as "Current" with no word that someone else holds
   * it). A night another booking holds cannot be kept — the hold or the re-confirmation would
   * refuse it — so the desk says so on the row instead of offering it.
   */
  fromRoomStanding: RoomChangeCandidate;
  candidates: RoomChangeCandidate[];
};

/** Shared context both the candidates lookup and the change itself derive once. */
/** The extension leg the composite runs in extension mode (stay-extension-service, 2026-08-21). */
export type StayExtensionWalkInput = {
  requestId: string;
  priorCheckOutDate: Date;
  newCheckOutDate: Date;
  /** The extra nights and the room each is held in — every room of the plan that continues. */
  extraNights: Array<{ date: string; roomId: string }>;
  /**
   * The rooms our guest moves out of on the old checkout day, each to its own free room (2026-11-25,
   * operator: several of a group's rooms taken on the extra nights). The first is the change's own
   * from → to room. Absent: the old single move (toRoomId), or none (extended in place).
   */
  moves?: Array<{ fromRoomId: string; toRoomId: string; nights?: string[] }>;
};

/**
 * A date move (2026-10-13, operator: "we can switch the rooms for the same date — can it also
 * switch to different dates"; rulings the same day: Negotiation to Arrival, keep the agreed price,
 * shift the whole stay, FOM from Set up on). The whole stay moves earlier or later by whole days,
 * keeping its number of nights and its room pattern; the room dragged may land in another room on
 * the way. Reached from the house chart through date-move-service, never the room-change HTTP body.
 */
export type DateShiftWalkInput = {
  /** The new first night. */
  newCheckInDate: Date;
  /** KEEP = the guest keeps the rates they agreed; NEW_DATES = priced at the new nights' rates. */
  priceMode: "KEEP" | "NEW_DATES";
  /** The guest's agreement, typed by the desk, when the stay is priced at the new dates. */
  guestAgreedNote?: string | null;
  /**
   * Every room that changes row, old → new (2026-10-13 ruling: a booking dragged to other dates
   * moves as a block — the grabbed room lands on the row dropped on and the others keep their
   * spacing). A room not named keeps its place. A target may be another of the booking's own rooms
   * when that room moves on too.
   */
  roomMap?: Record<string, string> | null;
  /** A price choice per room, keyed by the room it is now; a room not named takes `priceMode`. */
  priceModes?: Record<string, "KEEP" | "NEW_DATES"> | null;
  /**
   * The stay SHORTENED to these nights, at their own dates (2026-10-14, operator: "move the room 206
   * for date 22 to another date ... there is a gap ... the system should make all of it a different
   * entry"). Internal only — reached through night-move-service when a night of a one-room booking
   * leaves for other dates: the booking keeps the earliest stay left and the rest becomes bookings of
   * their own. The nights must be one run inside the stay and fewer than all of it; nothing shifts
   * (`newCheckInDate` is the run's first night), the rooms stay, the rates stay.
   */
  keepNights?: string[] | null;
};

/**
 * Rooms split off to a booking of their own (2026-10-14, operator: "move one room to another date
 * range ... as a different entry under the same inquiry, or a new inquiry"). Internal only —
 * reached through room-split-service, never the room-change HTTP body. The rooms leave the plan on
 * every night, their composition rows and their guests leave with them (`party` is what STAYS),
 * and the booking walks the governed journey back to its step on what is left.
 */
export type SplitOffWalkInput = {
  roomIds: string[];
  /** The party that stays on this booking. */
  party: { adultCount: number; childCount: number; childAges: number[]; guestCount: number };
  /** Where the rooms went — "to ENT-… on the same enquiry", "to a new enquiry" — for the notes. */
  toLabel: string;
};

const DAY_MS_SHIFT = 86_400_000;
/** "YYYY-MM-DD" moved by whole days. */
export function shiftIsoDate(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00.000Z`);
  return new Date(d.getTime() + days * DAY_MS_SHIFT).toISOString().slice(0, 10);
}

function extraNightsPicture(extraNights: Array<{ date: string; roomId: string }>): Array<{ date: string; roomIds: string[] }> {
  const byDate = new Map<string, string[]>();
  for (const n of extraNights) {
    const date = String(n.date).slice(0, 10);
    const list = byDate.get(date) ?? [];
    if (!list.includes(n.roomId)) list.push(n.roomId);
    byDate.set(date, list);
  }
  return [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, roomIds]) => ({ date, roomIds }));
}

async function loadRoomChangeContext(
  prisma: PrismaClient,
  entryId: string,
  fromRoomId: string,
  opts?: {
    extension?: StayExtensionWalkInput | null;
    dateShift?: DateShiftWalkInput | null;
    /** A package change moves no room, so it needs no night left (it may be made on the last morning). */
    packageChange?: boolean;
  },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      segments: { orderBy: { segmentNumber: "desc" } },
      quotations: { orderBy: { createdAt: "desc" } },
      committedHold: true,
      reservation: true,
      // Every segment's frozen terms — the last KNOWN seating when the current segment carries
      // none (resolveCompositionBasis, layer 5).
      reservations: { orderBy: { confirmedAt: "desc" }, select: { segmentId: true, confirmedAt: true, frozenCommercialTerms: true } },
      roomAssignments: { orderBy: { createdAt: "desc" }, include: { room: true } },
      availabilityConfigs: {
        where: { sealedAt: { not: null }, optionSelected: { not: Prisma.DbNull } },
        orderBy: { sealedAt: "desc" },
        take: 1,
      },
      guestProfile: true,
      folio: true,
    },
  });
  if (!entry) throw new NotFoundError("Entry");

  const stage = entry.currentStage;
  // Set up and Reserve too since 2026-10-12 (a room move from the house chart): the rooms are
  // committed there as well, and the governed way to change them is the same walk.
  const ORIGINS: Stage[] = [Stage.S3, Stage.S4, Stage.S5, Stage.S6, Stage.S7];
  if (!ORIGINS.includes(stage)) {
    throw new ValidationError(`A room is changed from Set up to Stay — this booking is at ${stepWord(stage)}`);
  }
  enforceEntryActiveForStageTransition({ status: entry.status });

  // The frozen dates of THIS pass's reservation. At Set up the current pointer can still name an
  // earlier pass's reservation (a re-entry left it), whose dates are history — the entry's own
  // dates are the stay then. From Reserve on, the reservation is this pass's, as before.
  const reservationOfPass =
    entry.reservation && entry.reservation.segmentId === entry.segments[0]?.id ? entry.reservation : null;
  const priorCheckIn = reservationOfPass?.frozenCheckInDate ?? entry.checkInDate;
  const currentCheckOut = reservationOfPass?.frozenCheckOutDate ?? entry.checkOutDate;
  // A date move (2026-10-13): the whole stay moves by whole days, before the arrival — the guest
  // is not in yet, so nothing slept is in the way. In house, the stay changes length only, through
  // Extend the stay or Leaving early.
  const dateShift = opts?.dateShift ?? null;
  let shiftDays = 0;
  // A shortened stay (2026-10-14): one run of the booking's own nights, nothing shifted.
  const keep = dateShift?.keepNights?.length
    ? Array.from(new Set(dateShift.keepNights.map((d) => String(d).slice(0, 10)))).sort()
    : null;
  if (dateShift) {
    if (opts?.extension) throw new ValidationError("A stay is either extended or moved to other dates — not both at once");
    if (!([Stage.S3, Stage.S4, Stage.S5] as Stage[]).includes(stage)) {
      throw new ValidationError(
        stage === Stage.S6 || stage === Stage.S7
          ? "The guest is checking in or in house — the stay changes length through Extend the stay or Leaving early, not by moving its dates"
          : `A booking's dates move here from Set up, Reserve or Arrival — this booking is at ${stepWord(stage)}`,
      );
    }
    if (!priorCheckIn || !currentCheckOut) throw new ValidationError("This booking has no stay dates to move");
    if (keep) {
      const stay = isoNightsBetween(priorCheckIn, currentCheckOut);
      if (keep.some((d) => !stay.includes(d))) throw new ValidationError("The nights to keep are not all nights of this stay");
      if (foldIsoNightsToRanges(keep).length !== 1) throw new ValidationError("The nights a booking keeps must follow one another");
      if (keep.length >= stay.length) throw new ValidationError("Every night stays on the booking — nothing leaves");
    } else {
      shiftDays = Math.round((dateShift.newCheckInDate.getTime() - priorCheckIn.getTime()) / DAY_MS_SHIFT);
      if (shiftDays === 0) throw new ValidationError("The new check-in is the day the booking already starts — nothing moves");
    }
    const firstNight = keep ? new Date(`${keep[0]}T00:00:00.000Z`) : dateShift.newCheckInDate;
    if (firstNight.getTime() < hotelTodayUtc().getTime()) {
      throw new ValidationError("The new check-in is before today at the hotel");
    }
  }
  const checkIn = keep
    ? new Date(`${keep[0]}T00:00:00.000Z`)
    : dateShift && priorCheckIn
      ? new Date(priorCheckIn.getTime() + shiftDays * DAY_MS_SHIFT)
      : priorCheckIn;
  // Extension mode (2026-08-21): the stay runs to the NEW checkout; the extra nights are in
  // the plan from the start, so every downstream step (sealed config, silent quote, hold,
  // re-freeze) sees the extended stay as the booking's basis.
  const extension = opts?.extension ?? null;
  const checkOut = extension
    ? extension.newCheckOutDate
    : keep
      ? new Date(Date.parse(`${keep[keep.length - 1]}T00:00:00.000Z`) + DAY_MS_SHIFT)
      : dateShift && currentCheckOut
      ? new Date(currentCheckOut.getTime() + shiftDays * DAY_MS_SHIFT)
      : currentCheckOut;
  if (!checkIn || !checkOut) throw new ValidationError("This booking has no stay dates — a room change cannot be validated");
  if (extension && (!currentCheckOut || extension.priorCheckOutDate.getTime() !== currentCheckOut.getTime())) {
    throw new ValidationError("The extension was requested against a different checkout date than the booking holds now — request it again");
  }
  const nightsIso = isoNightsBetween(checkIn, checkOut);
  if (nightsIso.length === 0) throw new ValidationError("This booking has no stay nights left to change");

  const sealedConfig = entry.availabilityConfigs[0] ?? null;
  const fallbackRoomIds = Array.from(
    new Set([
      ...s3HoldServiceHeldRooms(entry.committedHold),
      ...entry.roomAssignments.map((a) => a.roomId),
    ]),
  );
  const sealedPicture = currentPerNightPicture({
    sealedOption: sealedConfig?.optionSelected ?? null,
    fallbackRoomIds,
    nightsIso: extension ? isoNightsBetween(checkIn, currentCheckOut!) : dateShift ? isoNightsBetween(priorCheckIn!, currentCheckOut!) : nightsIso,
  });
  // In house the rows are what the guest holds (2026-11-28): a room that left the stay is not
  // copied onto the new plan's later nights, guests and all.
  const basePicture =
    stage === Stage.S7 || stage === Stage.S8 ? limitPictureToRowsHeld(sealedPicture, entry.roomAssignments) : sealedPicture;
  // A date move carries the room pattern night for night onto the new nights.
  // A shortened stay keeps its own nights, as they are.
  const shiftedPicture = keep
    ? basePicture.filter((n) => keep.includes(n.date))
    : dateShift
      ? basePicture.map((n) => ({ date: shiftIsoDate(n.date, shiftDays), roomIds: [...n.roomIds] }))
      : basePicture;
  const picture = extension ? [...basePicture, ...extraNightsPicture(extension.extraNights)] : shiftedPicture;
  /** Rooms of the plan BEFORE the extension's extra nights (= every room on a per-night change). */
  const currentPlanRoomIds = new Set(basePicture.flatMap((n) => n.roomIds));

  const claimedRoomIds = new Set(picture.flatMap((n) => n.roomIds));
  if (!claimedRoomIds.has(fromRoomId)) {
    throw new ValidationError("That room is not part of this booking's current room plan");
  }

  // Nights the substitution covers: all of the from-room's nights — except in-house (S7),
  // where slept nights stay with the old room and the change runs from tonight onward.
  const today = hotelTodayUtc();
  const todayIso = today.toISOString().slice(0, 10);
  const substitutionNights = extension
    ? Array.from(new Set(extension.extraNights.map((n) => String(n.date).slice(0, 10)))).sort()
    : picture
        .filter((n) => n.roomIds.includes(fromRoomId))
        .map((n) => n.date)
        .filter((date) => (stage === Stage.S7 ? date >= todayIso : true));
  const fromRoom = await prisma.room.findUnique({ where: { id: fromRoomId }, include: { roomType: true } });
  if (!fromRoom) throw new NotFoundError("Room");
  if (substitutionNights.length === 0 && !opts?.packageChange) {
    // In house on the last morning there is no night left to move (2026-11-28, the hotel's
    // ENT-20261122-0003: the box only said "the house could not be asked").
    throw new ValidationError(
      stage === Stage.S7 || stage === Stage.S8
        ? `The guest's nights in Room ${fromRoom.roomNumber} are over — there is no night left to move it for. To keep them on, extend the stay (Change booking › Extend the stay); it moves guests out of rooms that are taken.`
        : `Room ${fromRoom.roomNumber} has no night left in this stay to change`,
    );
  }

  return {
    entry, stage, checkIn, checkOut, currentCheckOut, nightsIso, sealedConfig, picture, currentPlanRoomIds, claimedRoomIds,
    substitutionNights, today, todayIso, fromRoom, extension, dateShift, shiftDays, trimmed: !!keep,
    priorCheckIn: priorCheckIn!, priorCheckOut: currentCheckOut!,
  };
}

/** Rooms the hold currently covers (perNightBreakdown + primary roomId), tolerant of null. */
function s3HoldServiceHeldRooms(hold: { roomId: string | null; perNightBreakdown?: Prisma.JsonValue | null } | null): string[] {
  if (!hold) return [];
  const out = new Set<string>();
  if (hold.roomId) out.add(hold.roomId);
  const pn = hold.perNightBreakdown;
  if (Array.isArray(pn)) {
    for (const night of pn as Array<{ roomIds?: Array<{ roomId?: string }> }>) {
      for (const r of night?.roomIds ?? []) if (typeof r?.roomId === "string") out.add(r.roomId);
    }
  }
  return [...out];
}

/**
 * Rooms the operator could move `fromRoomId` to: every registered non-shadow room outside the
 * booking, each carrying its S1-style standing over the substitution nights (2026-08-13 —
 * previously unavailable rooms were silently dropped; now they are listed with WHY, exactly
 * like the S1 availability table: reserved / held / blocked / maintenance). Only FREE rooms
 * are selectable; availability is judged with the SAME predicates S1's search and Policy 26
 * use, so what this list calls FREE the change itself will accept.
 */
export async function listRoomChangeCandidates(
  prisma: PrismaClient,
  entryId: string,
  fromRoomId: string,
): Promise<RoomChangeCandidatesResult> {
  const ctx = await loadRoomChangeContext(prisma, entryId, fromRoomId);
  const rooms = await prisma.room.findMany({
    where: { isShadowInventory: false },
    include: { roomType: true },
    orderBy: { roomNumber: "asc" },
  });
  const pool = rooms.filter((r) => r.id !== fromRoomId && !ctx.claimedRoomIds.has(r.id));
  const candidates = await standingForPool(prisma, {
    pool,
    nights: ctx.substitutionNights,
    excludeEntryId: entryId,
    fromRoomTypeId: ctx.fromRoom.roomTypeId,
  });
  const [fromRoomStanding] = await standingForPool(prisma, {
    pool: [ctx.fromRoom],
    nights: ctx.substitutionNights,
    excludeEntryId: entryId,
    fromRoomTypeId: ctx.fromRoom.roomTypeId,
  });
  return {
    entryId,
    originStage: String(ctx.stage),
    fromRoom: {
      roomId: ctx.fromRoom.id,
      roomNumber: ctx.fromRoom.roomNumber,
      roomTypeId: ctx.fromRoom.roomTypeId,
      roomTypeName: ctx.fromRoom.roomType?.name ?? null,
    },
    substitutionNights: ctx.substitutionNights,
    fromRoomStanding,
    candidates,
  };
}

/** A room's S1-style standing over a set of nights — the candidate shape, reused by the extension preview. */
export type RoomStanding = RoomChangeCandidate;

/**
 * Every registered room's standing over arbitrary nights (2026-08-21, stay extension): the
 * booking's OWN rooms included, its own claims excluded — "is my room free after my checkout"
 * is the question, and the answer must not be the booking itself. `referenceRoomTypeIdFrom`
 * names the room whose type decides `sameType`.
 */
export async function listRoomStandingForNights(
  prisma: PrismaClient,
  input: { entryId: string; nights: string[]; referenceRoomTypeIdFrom?: string | null },
): Promise<RoomStanding[]> {
  const rooms = await prisma.room.findMany({
    where: { isShadowInventory: false },
    include: { roomType: true },
    orderBy: { roomNumber: "asc" },
  });
  const ref = input.referenceRoomTypeIdFrom ? rooms.find((r) => r.id === input.referenceRoomTypeIdFrom) : null;
  return standingForPool(prisma, {
    pool: rooms,
    nights: [...input.nights].sort(),
    excludeEntryId: input.entryId,
    fromRoomTypeId: ref?.roomTypeId ?? null,
  });
}

/**
 * The shared computation behind both listers: physical usability (classified, not filtered),
 * every conflict per room over the folded night ranges (the same predicates S1's search and
 * Policy 26 use), a per-night strip in the S1 vocabulary, and the one-line summary = worst night.
 */
async function standingForPool(
  prisma: PrismaClient,
  input: {
    pool: Array<Prisma.RoomGetPayload<{ include: { roomType: true } }>>;
    nights: string[];
    excludeEntryId: string;
    fromRoomTypeId: string | null;
  },
): Promise<RoomChangeCandidate[]> {
  const ranges = foldIsoNightsToRanges(input.nights);
  const pool = input.pool;

  const physicalStatusById = new Map<string, "BLOCKED" | "MAINTENANCE">();
  for (const r of pool) {
    try {
      for (const range of ranges) {
        enforceCommittedHoldRoomPhysicallyUsable({
          roomNumber: r.roomNumber,
          isBlocked: r.isBlocked,
          blockedReason: r.blockedReason,
          isUnderMaintenance: r.isUnderMaintenance,
          maintenanceDeadline: r.maintenanceDeadline,
          checkIn: range.startDate,
          checkOut: range.endDate,
        });
      }
    } catch {
      physicalStatusById.set(r.id, r.isBlocked ? "BLOCKED" : "MAINTENANCE");
    }
  }

  // One conflict query per folded range for the whole pool — keeping EVERY conflict per room
  // (2026-08-14: the per-night strip needs all of them, not just the strongest). Deduped per
  // (room, source, span) so a claim covering two folded ranges isn't counted twice.
  const conflictsByRoom = new Map<string, RoomBookingConflict[]>();
  for (const range of ranges) {
    const conflicts = await findRoomBookingConflicts(prisma, {
      roomIds: pool.map((r) => r.id),
      checkIn: range.startDate,
      checkOut: range.endDate,
      excludeEntryId: input.excludeEntryId,
    });
    for (const c of conflicts) {
      const list = conflictsByRoom.get(c.roomId) ?? [];
      if (!list.some((p) => p.source === c.source && p.startDate.getTime() === c.startDate.getTime() && p.endDate.getTime() === c.endDate.getTime())) {
        list.push(c);
      }
      conflictsByRoom.set(c.roomId, list);
    }
  }
  // Half-open [startDate, endDate) — checkout day is not a stay night, matching the S1 table.
  const claimCoversNight = (c: RoomBookingConflict, date: string) =>
    c.startDate.toISOString().slice(0, 10) <= date && date < c.endDate.toISOString().slice(0, 10);

  return pool
    .map((r) => {
      const physical = physicalStatusById.get(r.id) ?? null;
      const roomConflicts = conflictsByRoom.get(r.id) ?? [];
      // Strongest claim overall for the one-line summary (reservation outranks a hold,
      // mirroring the S1 engine's occupied-over-held collapse).
      const claim = roomConflicts.find((c) => c.source === "RESERVED") ?? roomConflicts[0] ?? null;
      const perNight: RoomChangeCandidate["perNight"] = input.nights.map((date) => {
        if (physical) return { date, status: physical, claimedBy: null };
        const covering = roomConflicts.filter((c) => claimCoversNight(c, date));
        const strongest = covering.find((c) => c.source === "RESERVED") ?? covering[0] ?? null;
        return {
          date,
          status: strongest ? (strongest.source === "RESERVED" ? ("RESERVED" as const) : ("HELD" as const)) : ("FREE" as const),
          claimedBy: strongest
            ? {
                guestName: strongest.guestName ?? null,
                bookingRef: strongest.entryReferenceNumber ?? null,
                holdKind: strongest.holdKind ?? null,
              }
            : null,
        };
      });
      const freeNightCount = perNight.filter((n) => n.status === "FREE").length;
      const availability: RoomChangeCandidate["availability"] =
        physical ?? (claim ? (claim.source === "RESERVED" ? "RESERVED" : "HELD") : "FREE");
      const sameType = input.fromRoomTypeId == null || r.roomTypeId === input.fromRoomTypeId;
      return {
        roomId: r.id,
        roomNumber: r.roomNumber,
        roomTypeId: r.roomTypeId,
        roomTypeName: r.roomType?.name ?? null,
        bedType: (r as { bedType?: string | null }).bedType ?? null,
        sameType,
        physicalState: String(r.physicalState),
        isDeficient: r.isDeficient === true,
        nights: input.nights.length,
        availability,
        selectable: availability === "FREE",
        requiredLevel: (sameType ? "L1" : "L2") as "L1" | "L2",
        claimedBy:
          availability === "RESERVED" || availability === "HELD"
            ? {
                guestName: claim?.guestName ?? null,
                bookingRef: claim?.entryReferenceNumber ?? null,
                startDate: claim!.startDate.toISOString(),
                endDate: claim!.endDate.toISOString(),
                holdKind: claim?.holdKind ?? null,
              }
            : null,
        blockedReason: availability === "BLOCKED" ? (r.blockedReason ?? null) : null,
        perNight,
        freeNightCount,
      };
    })
    // Same-type first (the common case: equivalent room, price unchanged), then free rooms
    // before the merely-informative ones, then by room number.
    .sort(
      (a, b) =>
        Number(b.sameType) - Number(a.sameType) ||
        Number(b.selectable) - Number(a.selectable) ||
        a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }),
    );
}

export type RoomPlanHistoryItem = {
  /** A room in the booking's CURRENT plan (latest sealed selection + hold + assignments). */
  currentRoomId: string;
  currentRoomNumber: string | null;
  currentRoomTypeName: string | null;
  currentBedType: string | null;
  /**
   * The room this slot of the plan STARTED as — the first sealed selection, followed through
   * the room-change chain. Null when the origin cannot be established (legacy bookings whose
   * plan was re-built without the in-place change's from→to markers).
   */
  initialRoomId: string | null;
  initialRoomNumber: string | null;
  initialRoomTypeName: string | null;
  /** The initial room's bed setup AT SELECTION TIME (trace-reconstructed — the registry moves). */
  initialBedType: string | null;
  roomChanged: boolean;
  /** Same room, different bed setup than when it was selected. */
  bedTypeChanged: boolean;
  /** The from→to steps that led here, oldest first. */
  changes: Array<{ fromRoomNumber: string | null; toRoomNumber: string | null; at: string; reason: string | null }>;
};

export type RoomPlanHistoryResult = {
  entryId: string;
  /** When the initial selection was sealed (first sealed config; earliest assignment as fallback). */
  initialSelectedAt: string | null;
  rooms: RoomPlanHistoryItem[];
};

/**
 * WHAT WAS INITIALLY SELECTED — the durable answer behind the S5–S7 room tables' "Initially"
 * column (2026-08-13, operator request: after a room change or a bed-type change, the table
 * must keep stating what the FIRST selection was).
 *
 * Pure read, nothing persisted. Sources are all immutable history:
 *  - the FIRST sealed AvailabilityConfiguration = the initial room selection;
 *  - every later sealed config written by the in-place room change carries a
 *    `roomChange {fromRoomId, toRoomId}` marker — folding those forward maps each CURRENT
 *    room back to the room it started as;
 *  - `ROOM.BED_TYPE_CHANGED` traces (which record the PRIOR value) reconstruct each initial
 *    room's bed setup as it stood at selection time — the registry row itself only knows the
 *    present.
 */
export async function buildRoomPlanHistory(prisma: PrismaClient, entryId: string): Promise<RoomPlanHistoryResult> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      committedHold: true,
      roomAssignments: { orderBy: { createdAt: "asc" } },
      availabilityConfigs: {
        where: { sealedAt: { not: null }, optionSelected: { not: Prisma.DbNull } },
        orderBy: { sealedAt: "asc" },
      },
    },
  });
  if (!entry) throw new NotFoundError("Entry");

  const allConfigs = entry.availabilityConfigs;
  const latestConfig = allConfigs.length > 0 ? allConfigs[allConfigs.length - 1] : null;

  // The rooms are given out at Arrival (2026-10-29, operator: "room assigning was only done in
  // stage 5, so the system red shouldn't be there"). Until then a booking holds room TYPES and every
  // choice of a room — the desk's at Arrival included, even one made for a single night through the
  // room change — is the assignment, not a change. So the starting point is the plan as it stood when
  // the booking first reached Check-in; only what changed after that is a change. A booking not yet
  // at Check-in starts from its plan as it is now.
  const firstAtCheckIn = await prisma.stageDwellRecord.findFirst({
    where: { entryId, stage: Stage.S6 },
    orderBy: { enteredAt: "asc" },
    select: { enteredAt: true },
  });
  const cutoff = firstAtCheckIn?.enteredAt ?? null;
  const beforeCheckIn = cutoff ? allConfigs.filter((c) => (c.sealedAt ?? c.createdAt).getTime() <= cutoff.getTime()) : allConfigs;
  const firstConfig = beforeCheckIn.length > 0 ? beforeCheckIn[beforeCheckIn.length - 1] : (allConfigs[0] ?? null);
  // The changes: every pass sealed after that starting point.
  const configs = firstConfig ? allConfigs.slice(allConfigs.indexOf(firstConfig) + 1) : allConfigs;

  // Current plan = latest sealed picture, plus hold + assignment rooms (covers bookings whose
  // plan never went through a sealed config, and the S7 split where both rooms have rows).
  const latestSel = readOptionSelected(latestConfig?.optionSelected ?? null);
  const currentRoomIds = Array.from(
    new Set<string>([
      ...latestSel.distinctRoomIds,
      ...s3HoldServiceHeldRooms(entry.committedHold),
      ...entry.roomAssignments.map((a) => a.roomId),
    ]),
  );

  // Initial selection: the plan as it stood when the booking reached Check-in (above); earliest
  // assignments as the legacy fallback.
  const firstSel = readOptionSelected(firstConfig?.optionSelected ?? null);
  let initialRoomIds = [...firstSel.distinctRoomIds];
  // A bed set up at Arrival is part of the assignment too — beds changed before Check-in are not changes.
  let initialSelectedAt: Date | null = firstConfig?.sealedAt ?? null;
  if (initialRoomIds.length === 0 && entry.roomAssignments.length > 0) {
    initialRoomIds = Array.from(new Set(entry.roomAssignments.map((a) => a.roomId)));
    initialSelectedAt = entry.roomAssignments[0].createdAt;
  }

  // Fold the change chain forward: originOf[current] = the initial room it descends from.
  const originOf = new Map<string, string>();
  for (const id of initialRoomIds) originOf.set(id, id);
  const chain: Array<{ fromRoomId: string; toRoomId: string; at: Date; reason: string | null }> = [];
  for (const cfg of configs) {
    const marker = (cfg.optionSelected as { roomChange?: { fromRoomId?: unknown; toRoomId?: unknown; toRoomIds?: unknown; pairs?: unknown } } | null)
      ?.roomChange;
    // A date move's block (2026-10-13) names every pair; they moved at once, so each room's origin
    // is read off the chain as it stood before this change.
    const pairs = Array.isArray(marker?.pairs)
      ? (marker!.pairs as Array<{ fromRoomId?: unknown; toRoomId?: unknown }>).filter(
          (p): p is { fromRoomId: string; toRoomId: string } => typeof p?.fromRoomId === "string" && typeof p?.toRoomId === "string" && p.fromRoomId !== p.toRoomId,
        )
      : [];
    if (pairs.length > 0) {
      const criteriaP = cfg.searchCriteria as { roomChange?: { reason?: unknown } } | null;
      const reasonP = typeof criteriaP?.roomChange?.reason === "string" ? criteriaP.roomChange.reason : null;
      const before = new Map(originOf);
      for (const p of pairs) {
        chain.push({ fromRoomId: p.fromRoomId, toRoomId: p.toRoomId, at: cfg.sealedAt ?? cfg.createdAt, reason: reasonP });
        originOf.set(p.toRoomId, before.get(p.fromRoomId) ?? p.fromRoomId);
      }
      continue;
    }
    const fromRoomId = typeof marker?.fromRoomId === "string" ? marker.fromRoomId : null;
    const toRoomId = typeof marker?.toRoomId === "string" ? marker.toRoomId : null;
    // A per-night change can substitute one room with SEVERAL (2026-08-14) — `toRoomIds`
    // carries the full set, `toRoomId` only the primary. Fold EVERY target back to the origin,
    // or the non-primary rooms read "Initially: not recorded" (the reported 202→501+302 case).
    const toRoomIds = Array.isArray(marker?.toRoomIds)
      ? (marker!.toRoomIds as unknown[]).filter((v): v is string => typeof v === "string")
      : [];
    const targets = toRoomIds.length > 0 ? toRoomIds : toRoomId ? [toRoomId] : [];
    if (!fromRoomId || targets.length === 0) continue;
    const criteria = cfg.searchCriteria as { roomChange?: { reason?: unknown } } | null;
    const reason = typeof criteria?.roomChange?.reason === "string" ? criteria.roomChange.reason : null;
    for (const target of targets) {
      chain.push({ fromRoomId, toRoomId: target, at: cfg.sealedAt ?? cfg.createdAt, reason });
      // A room already in the plan that takes nights back (2026-10-15) keeps its own origin.
      if (!originOf.has(target)) originOf.set(target, originOf.get(fromRoomId) ?? fromRoomId);
    }
  }

  // Single-room fallback: one room in, one room out — the origin is the one initial room even
  // when the swap happened outside the marker-writing path (e.g. S5 "pick another of this type").
  if (currentRoomIds.length === 1 && initialRoomIds.length === 1 && !originOf.has(currentRoomIds[0])) {
    originOf.set(currentRoomIds[0], initialRoomIds[0]);
  }

  const involvedIds = Array.from(new Set([...currentRoomIds, ...initialRoomIds, ...chain.flatMap((c) => [c.fromRoomId, c.toRoomId])]));
  const roomRows = await prisma.room.findMany({
    where: { id: { in: involvedIds } },
    include: { roomType: true },
  });
  const roomById = new Map(roomRows.map((r) => [r.id, r]));
  const bedTypeOf = (id: string | null) =>
    id ? ((roomById.get(id) as { bedType?: string | null } | undefined)?.bedType ?? null) : null;

  // Bed setup AT SELECTION TIME: the earliest ROOM.BED_TYPE_CHANGED trace after the selection
  // records the value it moved FROM; no trace since then means the registry still holds it.
  const bedCutoff = cutoff ?? new Date();
  const bedTraces = initialRoomIds.length
    ? await prisma.traceEvent.findMany({
        where: {
          eventType: "ROOM.BED_TYPE_CHANGED",
          entityType: "Room",
          entityId: { in: initialRoomIds },
          timestamp: { gte: bedCutoff },
        },
        orderBy: { timestamp: "asc" },
        select: { entityId: true, payload: true },
      })
    : [];
  const initialBedByRoom = new Map<string, string | null>();
  for (const t of bedTraces) {
    if (initialBedByRoom.has(t.entityId)) continue;
    const from = (t.payload as { from?: unknown } | null)?.from;
    initialBedByRoom.set(t.entityId, typeof from === "string" ? from : null);
  }

  const rooms: RoomPlanHistoryItem[] = currentRoomIds.map((currentRoomId) => {
    const current = roomById.get(currentRoomId);
    const initialRoomId = originOf.get(currentRoomId) ?? null;
    const initial = initialRoomId ? roomById.get(initialRoomId) : undefined;
    const initialBedType = initialRoomId
      ? (initialBedByRoom.get(initialRoomId) ?? bedTypeOf(initialRoomId))
      : null;
    const currentBedType = bedTypeOf(currentRoomId);
    const roomChanged = initialRoomId != null && initialRoomId !== currentRoomId;
    return {
      currentRoomId,
      currentRoomNumber: current?.roomNumber ?? null,
      currentRoomTypeName: current?.roomType?.name ?? null,
      currentBedType,
      initialRoomId,
      initialRoomNumber: initial?.roomNumber ?? null,
      initialRoomTypeName: initial?.roomType?.name ?? null,
      initialBedType,
      roomChanged,
      bedTypeChanged: !roomChanged && initialBedType != null && currentBedType != null && initialBedType !== currentBedType,
      changes: chain
        .filter((c) => (originOf.get(c.toRoomId) ?? c.fromRoomId) === (initialRoomId ?? currentRoomId))
        .map((c) => ({
          fromRoomNumber: roomById.get(c.fromRoomId)?.roomNumber ?? null,
          toRoomNumber: roomById.get(c.toRoomId)?.roomNumber ?? null,
          at: c.at.toISOString(),
          reason: c.reason,
        })),
    };
  });

  return {
    entryId,
    initialSelectedAt: initialSelectedAt ? initialSelectedAt.toISOString() : null,
    rooms,
  };
}

export type RoomChangeOutcome = {
  entryId: string;
  originStage: string;
  newSegmentNumber: number;
  fromRoom: { roomId: string; roomNumber: string; roomTypeName: string | null };
  /** The primary replacement (the new room covering the most nights). */
  toRoom: { roomId: string; roomNumber: string; roomTypeName: string | null };
  /**
   * Every NEW room of the change with the nights it covers (2026-08-14, per-night form — the
   * simple swap reports exactly one). The from-room's kept nights are NOT listed here.
   */
  toRooms: Array<{ roomId: string; roomNumber: string; roomTypeName: string | null; nights: string[] }>;
  /**
   * True when the change moved nothing — a SETUP-ONLY change on the from-room (2026-08-19):
   * extra beds / meals / rates re-priced on the same room (`toRoom` === `fromRoom`,
   * `toRooms` empty).
   */
  setupOnly: boolean;
  /** True when a FULL composition table was the basis (2026-08-19), not a field patch. */
  repriced: boolean;
  /** True when the re-price moved a negotiated rate, a waiver or the discount. */
  commercialTermsChanged: boolean;
  /** Nights the guest KEEPS the from-room for (per-night form; empty on a full swap). */
  keptNights: string[];
  sameType: boolean;
  /** Nights the substitution covered (S7: from tonight; slept nights stay on the old room). */
  substitutionNights: string[];
  pricing: {
    priorTotal: number | null;
    newTotal: number | null;
    delta: number | null;
    currency: string | null;
  };
  quotationId: string | null;
  /**
   * The primary new room's bed setup as recorded in the registry after the change, when the
   * operator asked for one (2026-08-14) — null when no bed setup was requested. Best-effort:
   * if the registry write failed the requested value is still reported so the desk can retry
   * via the bed-type dropdown.
   */
  appliedBedType: string | null;
  /** Bed setups recorded per new room (per-night form; superset of appliedBedType). */
  appliedBedTypes: Array<{ roomId: string; roomNumber: string; bedType: string }>;
  /**
   * Party seating after the change (2026-08-21, operator ruling): the composite guarantees every
   * guest has a room on every night and no plan room is empty. `repaired` means the carried /
   * supplied compositions did NOT satisfy that on their own and were auto-seated — `lines` say
   * exactly what moved (the desk toasts them), `unresolved` what could not be seated (named,
   * never hidden). Null when the booking carries no composition at all (legacy / flat-priced —
   * there is nothing to seat).
   */
  seating: { repaired: boolean; lines: string[]; actions: SeatingRepairAction[]; unresolved: string[] } | null;
  /** Set when the walk moved the stay to other dates (2026-10-13). */
  dateShift?: {
    priorCheckInDate: string;
    priorCheckOutDate: string;
    newCheckInDate: string;
    newCheckOutDate: string;
    shiftDays: number;
    nights: number;
    priceMode: "KEEP" | "NEW_DATES";
    /** The price choice per room, by the room's number before the move. */
    priceModes: Record<string, "KEEP" | "NEW_DATES">;
    /** Every room that changed row: "204" → "306". */
    rooms: Array<{ fromRoomNumber: string; toRoomNumber: string }>;
    /** Set when the booking was at Arrival and the new arrival is beyond the arrival window. */
    arrivalOpensOn: string | null;
    /** The stay was shortened to its own nights (a night moved out), not moved. */
    trimmed?: boolean;
  } | null;
  /** Set when rooms split off to a booking of their own (2026-10-14). */
  splitOff?: { roomIds: string[]; roomNumbers: string[]; party: SplitOffWalkInput["party"]; toLabel: string } | null;
  /** Set when rooms were added to the stay on its check-in day (2026-11-26). */
  addedRooms?: { roomIds: string[]; roomNumbers: string[]; party: SplitOffWalkInput["party"] } | null;
  /** Set when the walk was a stay extension (2026-08-21). */
  extension: { requestId: string; priorCheckOutDate: string; newCheckOutDate: string; extraNights: Array<{ date: string; roomId: string }> } | null;
  walk: {
    returnedToOrigin: boolean;
    reachedStage: string;
    blocked: { atStep: string; code: string | null; message: string } | null;
  };
  /**
   * Guest papers the walk generated and HELD for the desk (2026-10-12, operator ruling: no paper
   * goes to a guest unless the desk chooses) — the re-issued voucher, and at Set up the fresh
   * proforma. Answered through held-document-service (send by email · WhatsApp · don't send).
   */
  heldDocuments: Array<{ id: string; kind: "CONFIRMATION_VOUCHER" | "PROFORMA"; documentId: string }>;
  /** True on a dry run (a room move's preview): everything was validated, nothing was written. */
  dryRun?: boolean;
  /** The validated plan, on a dry run — what the preview prices and shows. */
  plan?: {
    compositions: RoomCompositionServiceInput[] | null;
    discount: { discountPercent?: number; discountAmount?: number; discountBasis: string } | null;
    planRoomIds: string[];
    perRoomNightCounts: Record<string, number>;
    checkIn: string;
    checkOut: string;
    /** The room rate a kept price carries onto the new room (cross-type, price kept). */
    keptRoomRate: number | null;
  } | null;
};

/**
 * A room move's context for one leg's walk (2026-10-12) — internal only, never on the HTTP body.
 * `tolerate` names the partner leg's claim this leg may pass over (the room the partner is
 * leaving); a running move is also read from its own record, so this matters for the dry run.
 */
export type RoomMoveWalkContext = {
  moveId: string | null;
  legId: string | null;
  partnerEntryId: string | null;
  /** "ENT-… (guest)" — for the notes, the voucher answer and the traces. */
  partnerLabel: string | null;
  tolerate: ToleratedClaim[];
  /** KEEP = the guest keeps the price they agreed (ruling 2026-10-12); NEW_TYPE = re-priced. */
  priceMode: "KEEP" | "NEW_TYPE";
  /** The guest's agreement, typed by the desk, when the leg is re-priced at the new type. */
  guestAgreedNote: string | null;
  /**
   * In-house only: the partner has ALREADY moved into this leg's from-room (both guests in-house,
   * the partner's leg ran first). The room is not left empty, so it is not marked departed — the
   * guest now in it keeps it OCCUPIED.
   */
  fromRoomEnteredByPartner?: boolean;
  /**
   * A dated leg (trading stays, 2026-10-19): the move has already asked Policy 13 over the nights
   * this booking lands on — of the house as it will stand once every leg has run, since a partner
   * still on its old nights is about to leave them — and, where the guest really does hold another
   * booking over them, the FOM's move recorded the acknowledgement on this booking first. The walk
   * does not ask again, before the re-entry or at the re-freeze: asked mid-move it would see the
   * partner where it is about to leave.
   */
  guestOverlapSettled?: boolean;
};

/**
 * Optional setup adjustments for the NEW room, applied to the carried composition row before
 * the silent quote prices it (2026-08-14, operator request — the change panel is a mini
 * booking flow: room, then meals / extra bed / bed setup, all from the current stage).
 * Everything omitted carries unchanged. Validated BEFORE the irreversible re-entry.
 */
export type RoomChangeAdjustments = {
  /** Physical bed setup for the new room — must be achievable from its own bed stock. */
  bedType?: string;
  extraBedCount?: number;
  mealPlanCpCount?: number;
  mealPlanMaplCount?: number;
  mealPlanMapdCount?: number;
  mealPlanApCount?: number;
};

async function changeRoomToNewSegmentInner(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    entryId: string;
    fromRoomId: string;
    /** Single replacement room for every substitution night (the simple swap). */
    toRoomId?: string;
    /**
     * Per-night replacement, S1-table style (2026-08-14, operator request): one room per
     * substitution night — different rooms on different nights, or the FROM room itself on
     * nights the guest keeps. Must cover exactly the substitution nights.
     */
    perNight?: Array<{ date: string; roomId: string }>;
    /** Optional since 2026-11-04: the desk no longer asks why. A room move or an extension still gives its words. */
    reason?: string;
    /**
     * The desk changed the room's TYPE and the system chose the room (2026-10-29, operator: "double
     * click on the room … change to another room type, where the system can offer free room types").
     * Before Arrival the new room stays the system's, moved within its type like any other until the
     * rooms are handed out; from Arrival on it is the booking's room, as any change makes it.
     */
    systemChosen?: boolean;
    /**
     * Setup for the single replacement room (simple-swap sugar — applied to the primary) — OR,
     * with NO `toRoomId`/`perNight` at all (2026-08-19, operator request: "put the extra bed
     * selection option on S5–S7"), a SETUP-ONLY change on the from-room itself: the guest keeps
     * the room, only its extra beds / meals change, and the booking still walks the whole
     * governed journey (new segment, silent re-price, back to this stage) because the frozen
     * terms are what's changing. In-house (S7) the new setup applies from TONIGHT: the slept
     * nights keep the old count on the same composition row via per-night overrides, and the
     * assignment row splits exactly like a mid-stay room change, so the ledger and the stay
     * total both read the change from the right night.
     */
    adjustments?: RoomChangeAdjustments;
    /** Per-room setups for the per-night form — one entry per distinct NEW room. */
    roomSetups?: Array<RoomChangeAdjustments & { roomId: string }>;
    /**
     * FULL re-price basis (2026-08-19, operator request — "make the table exactly the one in
     * S2, with rate negotiation and the discount"): the S2 negotiation table's own emission,
     * one row per room of the plan, replacing the carried compositions outright instead of
     * patching them field by field like `adjustments`. Combines with a room change (the rows
     * then describe the plan AFTER the substitution) or stands alone as a pure re-price.
     *
     * Rooms must match the resulting plan exactly — adding or removing a room is a room
     * change, which has its own form. Validated against the SAME guards the quote runs,
     * before the irreversible re-entry.
     */
    roomCompositions?: RoomCompositionServiceInput[];
    /**
     * The booking-wide discount to price with. `undefined` carries the prior quote's forward
     * (every existing caller); an explicit `null` clears it. When it changes, the ACTING
     * operator's authority band is what the discount is measured against — carrying the prior
     * approval would let a lower level raise a concession someone else sanctioned.
     */
    requestedDiscount?: { discountPercent?: number; discountAmount?: number; discountBasis: string } | null;
    /**
     * A setup-only change whose ONE purpose is to restore the party seating (2026-08-21): every
     * guest gets a room on every night and no plan room stays empty. The walk is the same
     * governed journey; refused — entry untouched — when there is nothing to repair. Reached
     * through `repairPartySeatingForEntry` (party-seating-service), not the HTTP room-change body.
     */
    repairSeating?: boolean;
    /**
     * Stay extension (2026-08-21): the stay runs to `newCheckOutDate`, every room of the plan
     * continues through `extraNights` (a different room from the old checkout = a scheduled
     * move the desk executes on that day). Nobody moves today, no H2/H3 churn; the from-room's
     * assignment runs on (a new room gets a bare row from the old checkout). Reached only
     * through `commitStayExtension` once the interim payment is in.
     */
    extension?: StayExtensionWalkInput | null;
    /** Move the whole stay to other dates (2026-10-13) — see `DateShiftWalkInput`. */
    dateShift?: DateShiftWalkInput | null;
    /** Rooms split off to a booking of their own (2026-10-14) — see `SplitOffWalkInput`. */
    splitOff?: SplitOffWalkInput | null;
    /**
     * Rooms added to the booking on its check-in day (2026-11-26, operator: "add rooms can only be done
     * during the first check in date so that user can add rooms from check in date to check out like
     * the other rooms in the booking"). The new rooms hold every night of the stay, the party grows to
     * `party`, and `roomCompositions` is the FULL table (the booking's rows and the new rooms') — the
     * re-price path's own checks apply. In house only; the walk anchors on one of the booking's rooms.
     */
    addRooms?: { roomIds: string[]; party: SplitOffWalkInput["party"] } | null;
    /**
     * The booking's package changed (2026-12-09, `package-change-service`): the table is the booking's own
     * rows moved onto the new package. The walk prices it like any re-price, except that the caller has
     * already asked Who approves (so no fixed level here), nothing typed has changed (so no "nothing changed"
     * refusal and no floor check), and in house no room record is split at tonight — the change is for every
     * night, and the caller freezes every record again and puts right the nights already charged.
     */
    packageChange?: { fromPackageId: string; toPackageId: string; fromName: string; toName: string } | null;
    /** Validate everything and return the plan, writing nothing (a room move's preview). */
    dryRun?: boolean;
    /** Set when the walk is one leg of a room move from the house chart (2026-10-12). */
    moveContext?: RoomMoveWalkContext | null;
  },
): Promise<RoomChangeOutcome> {
  // With no words given, the walk's own lines say where it was done, and nothing that reads as the
  // guest's or the desk's reason is written (2026-11-04, operator: "we'll not use that anymore").
  const why = input.reason?.trim() || null;
  const reason = why ?? "changed at the desk";
  const whyColon = why ? `: ${why}` : "";
  const whyParen = why ? ` (${why})` : "";
  if (!input.fromRoomId?.trim()) throw new ValidationError("Pick the room to change first");
  const hasPerNightForm = Array.isArray(input.perNight) && input.perNight.length > 0;
  const hasSetup =
    !!input.adjustments && Object.values(input.adjustments).some((v) => v !== undefined && v !== null);
  // Naming the from-room itself as the single target is the same ask as naming no target.
  const hasSingle = !!input.toRoomId?.trim() && input.toRoomId!.trim() !== input.fromRoomId.trim();
  if (hasSingle && hasPerNightForm) {
    throw new ValidationError("Pick one room for every night, or a room for each night — not both");
  }
  const isExtension = !!input.extension;
  if (isExtension && hasPerNightForm) throw new ValidationError("An extension names its rooms per night on the request itself");
  const isDateShift = !!input.dateShift;
  if (isDateShift) {
    if (hasPerNightForm) throw new ValidationError("A date move takes one room for the room moved (toRoomId), not a per-night plan");
    if (hasSingle && Object.keys(input.dateShift!.roomMap ?? {}).length > 0) {
      throw new ValidationError("A date move names its rooms as one room (toRoomId) or as a map of every room that changes row — not both");
    }
    const touchesSetup =
      hasSetup || (input.roomSetups?.length ?? 0) > 0 || (input.roomCompositions?.length ?? 0) > 0 || input.requestedDiscount !== undefined || input.repairSeating;
    if (touchesSetup) throw new ValidationError("A date move carries the booking's setup as it is — change the setup on the booking afterwards");
    const modesAsked = [input.dateShift!.priceMode, ...Object.values(input.dateShift!.priceModes ?? {})];
    if (modesAsked.includes("NEW_DATES") && !input.dateShift!.guestAgreedNote?.trim()) {
      throw new ValidationError("Pricing the stay at the new dates needs the guest's agreement — type what they said");
    }
  }
  const isSplitOff = !!input.splitOff;
  if (isSplitOff) {
    if (hasSingle || hasPerNightForm || isExtension || isDateShift) {
      throw new ValidationError("Splitting rooms off stands alone — no room move, extension or date move rides with it");
    }
    const touchesSetup =
      hasSetup || (input.roomSetups?.length ?? 0) > 0 || (input.roomCompositions?.length ?? 0) > 0 || input.requestedDiscount !== undefined || input.repairSeating;
    if (touchesSetup) throw new ValidationError("Splitting rooms off carries the rest of the booking as it is — change its setup afterwards");
    if (!input.splitOff!.roomIds.length) throw new ValidationError("Name the rooms that split off");
  }
  const isAddRooms = !!input.addRooms;
  if (isAddRooms) {
    if (hasSingle || hasPerNightForm || isExtension || isDateShift || isSplitOff) {
      throw new ValidationError("Adding rooms stands alone — no room move, extension, date move or split rides with it");
    }
    if (hasSetup || (input.roomSetups?.length ?? 0) > 0 || input.repairSeating) {
      throw new ValidationError("Adding rooms takes the whole table (roomCompositions) — no setup patches ride with it");
    }
    if (!input.addRooms!.roomIds.length) throw new ValidationError("Name the rooms to add");
    if (!(Array.isArray(input.roomCompositions) && input.roomCompositions.length > 0)) {
      throw new ValidationError("Adding rooms needs the table — every room of the booking with the new rooms");
    }
  }
  const setupOnly = !isExtension && !isDateShift && !isSplitOff && !hasSingle && !hasPerNightForm;
  // A full re-price basis counts as "something to do" on its own — it IS the change.
  const hasReprice = Array.isArray(input.roomCompositions) && input.roomCompositions.length > 0;
  const hasDiscountEdit = input.requestedDiscount !== undefined;
  const repairSeating = input.repairSeating === true;
  const isPackageChange = !!input.packageChange;
  if (isPackageChange) {
    if (!setupOnly || isAddRooms || !hasReprice) throw new ValidationError("A package change carries the booking's own rooms, priced on the new package");
    if (hasSetup || (input.roomSetups?.length ?? 0) > 0 || hasDiscountEdit || input.repairSeating) {
      throw new ValidationError("A package change stands alone — change the setup or the discount on its own");
    }
  }
  if (repairSeating && (!setupOnly || hasSetup || hasReprice || hasDiscountEdit)) {
    throw new ValidationError("A seating repair stands alone — no room move, setup, table or discount rides with it");
  }
  if (setupOnly && !hasSetup && !hasReprice && !hasDiscountEdit && !repairSeating && !isAddRooms) {
    throw new ValidationError(
      input.toRoomId?.trim()
        ? "That is the room the guest already has — pick another room, or change its extra beds or meals"
        : "Pick the room to move to, or change the extra beds or meals",
    );
  }
  if (setupOnly && input.roomSetups?.length) {
    throw new ValidationError("roomSetups is for per-night room changes — a setup-only change takes `adjustments` or `roomCompositions`");
  }
  if (hasReprice) {
    // Two ways to say the same thing, applied in sequence, would make the result depend on
    // ordering — so a composition table admits no composition patches on top. `bedType` is the
    // exception BY CONSTRUCTION: it is a room-registry fact (how the beds are physically
    // arranged), not a composition field, so it cannot collide with anything in the table and
    // still rides along with it.
    const compositionPatch = (a?: RoomChangeAdjustments) =>
      !!a && Object.entries(a).some(([k, v]) => k !== "bedType" && v != null);
    if (compositionPatch(input.adjustments) || (input.roomSetups ?? []).some(compositionPatch)) {
      throw new ValidationError(
        "roomCompositions is the full basis — send it alone (bed setup aside), without adjustments / roomSetups, which patch the carried composition instead",
      );
    }
  }
  if (hasDiscountEdit && !hasReprice && input.requestedDiscount != null) {
    // A discount edit rides with the table that produced it; the figures it applies to must be
    // the ones on screen, not whatever the prior quote happened to hold.
    throw new ValidationError("A discount change is sent with the composition table it was negotiated on (roomCompositions)");
  }

  const ctx = await loadRoomChangeContext(prisma, input.entryId, input.fromRoomId, {
    extension: input.extension ?? null,
    dateShift: input.dateShift ?? null,
    packageChange: isPackageChange,
  });
  const { entry, stage } = ctx;
  if (isExtension && stage !== Stage.S7) throw new ValidationError(`A stay is extended while the guest is staying — this booking is at ${stepWord(stage)}`);

  // A date move's rooms: every room that changes row, old → new. One room's move (toRoomId) is
  // the map of one; the block (2026-10-13) names every room of the booking.
  const dateRoomMap = new Map<string, string>();
  if (isDateShift) {
    const asked = input.dateShift!.roomMap ?? (hasSingle ? { [input.fromRoomId]: input.toRoomId!.trim() } : {});
    for (const [from, to] of Object.entries(asked)) {
      const f = from.trim();
      const t = String(to ?? "").trim();
      if (!f || !t || f === t) continue;
      if (!ctx.claimedRoomIds.has(f)) throw new ValidationError("A room in the move is not part of this booking's room plan");
      dateRoomMap.set(f, t);
    }
    const targets = [...dateRoomMap.values()];
    if (new Set(targets).size !== targets.length) {
      throw new ValidationError("Two of the booking's rooms would land in the same room — drop them where each has its own room");
    }
  }
  const mapRoom = (id: string) => dateRoomMap.get(id) ?? id;

  // Rooms split off to their own booking (2026-10-14): they leave every night of the plan, and the
  // walk is anchored on a room that stays.
  const splitSet = new Set<string>(isSplitOff ? input.splitOff!.roomIds : []);
  let splitRoomNumbers: string[] = [];
  if (isSplitOff) {
    if (!([Stage.S3, Stage.S4, Stage.S5] as Stage[]).includes(stage)) {
      throw new ValidationError(`Rooms split off to a booking of their own from Set up, Reserve or Arrival — this booking is at ${stepWord(stage)}`);
    }
    for (const id of splitSet) {
      if (!ctx.claimedRoomIds.has(id)) throw new ValidationError("A room to split off is not part of this booking's room plan");
    }
    if (splitSet.has(input.fromRoomId)) throw new ValidationError("The walk is anchored on a room that stays — name one of the booking's other rooms");
    if (ctx.picture.some((n) => n.roomIds.length > 0 && n.roomIds.every((id) => splitSet.has(id)))) {
      throw new ValidationError("Every room of a night would leave — move the whole booking to the other dates instead");
    }
    splitRoomNumbers = (await prisma.room.findMany({ where: { id: { in: [...splitSet] } }, select: { roomNumber: true } }))
      .map((r) => r.roomNumber)
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  }

  // Rooms added on the check-in day (2026-11-26): outside the plan, free and ready for every night.
  const addSet = new Set<string>(isAddRooms ? input.addRooms!.roomIds.map((x) => x.trim()).filter(Boolean) : []);
  const addRoomRows = isAddRooms
    ? await prisma.room.findMany({ where: { id: { in: [...addSet] } }, include: { roomType: true } })
    : [];
  if (isAddRooms) {
    if (stage !== Stage.S7) throw new ValidationError("A room is added to a stay in house (the Stay step)");
    const ciIso = ctx.checkIn.toISOString().slice(0, 10);
    if (ctx.todayIso !== ciIso) {
      throw new ValidationError(
        `A room joins the booking only on its check-in day (${ciIso}), so it holds the same nights as the other rooms — on another day it is a booking of its own`,
      );
    }
    if (addRoomRows.length !== addSet.size) throw new NotFoundError("Room");
    for (const room of addRoomRows) {
      if (ctx.claimedRoomIds.has(room.id)) throw new ValidationError(`Room ${room.roomNumber} is already part of this booking`);
      if (room.isShadowInventory) throw new ValidationError(`Room ${room.roomNumber} is shadow inventory and cannot be booked`);
      enforceCommittedHoldRoomPhysicallyUsable({
        roomNumber: room.roomNumber,
        isBlocked: room.isBlocked,
        blockedReason: room.blockedReason,
        isUnderMaintenance: room.isUnderMaintenance,
        maintenanceDeadline: room.maintenanceDeadline,
        checkIn: ctx.today,
        checkOut: ctx.checkOut,
      });
      const conflicts = await findRoomBookingConflicts(prisma, { roomIds: [room.id], checkIn: ctx.today, checkOut: ctx.checkOut, excludeEntryId: input.entryId });
      enforceNoOverlappingBookingForCommittedHold({ conflicts: conflicts.map((c) => ({ ...c, roomNumber: room.roomNumber })) });
      enforceRoomPhysicallyAssignableForS5({ physicalState: room.physicalState, expectedReadyAt: room.expectedReadyAt, arrival: new Date() });
    }
  }
  const addRoomNumbers = addRoomRows.map((r) => r.roomNumber).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));

  // An extension's moves (2026-11-25): each room our guest leaves on the old checkout day, and the
  // free room that takes its extra nights. The first is the change's own from → to room.
  // Each covers the extra nights it names (2026-11-28: a room may move to several rooms, night by night),
  // every extra night when it names none.
  const extMoves: Array<{ fromRoomId: string; toRoomId: string; nights: string[] }> = isExtension
    ? input.extension!.moves?.length
      ? input.extension!.moves.map((m) => ({
          fromRoomId: m.fromRoomId.trim(),
          toRoomId: m.toRoomId.trim(),
          nights: m.nights?.length ? [...new Set(m.nights.map((d) => String(d).slice(0, 10)))].sort() : [...ctx.substitutionNights],
        }))
      : hasSingle
        ? [{ fromRoomId: input.fromRoomId.trim(), toRoomId: input.toRoomId!.trim(), nights: [...ctx.substitutionNights] }]
        : []
    : [];
  if (extMoves.length > 0) {
    if (extMoves[0].fromRoomId !== input.fromRoomId.trim() || (hasSingle && extMoves[0].toRoomId !== input.toRoomId!.trim())) {
      throw new ValidationError("The extension's moves do not match the room asked about — ask for the extension again");
    }
    const froms = new Set(extMoves.map((m) => m.fromRoomId));
    const tos = new Set(extMoves.map((m) => m.toRoomId));
    if (tos.size !== extMoves.length) throw new ValidationError("Each room our guest moves into is named once — the extension names one twice");
    const nightsTaken = new Map<string, Set<string>>();
    for (const m of extMoves) {
      if (!ctx.currentPlanRoomIds.has(m.fromRoomId)) throw new ValidationError("A room the extension moves out of is not part of this booking's room plan");
      if (tos.has(m.fromRoomId) || froms.has(m.toRoomId)) throw new ValidationError("A room cannot both move and take another room's nights in one extension");
      const taken = nightsTaken.get(m.fromRoomId) ?? new Set<string>();
      for (const d of m.nights) {
        if (!ctx.substitutionNights.includes(d)) throw new ValidationError(`${d} is not one of the extra nights`);
        if (taken.has(d)) throw new ValidationError(`A room is given two rooms on ${d} — one room a night`);
        taken.add(d);
        const held = input.extension!.extraNights.filter((n) => String(n.date).slice(0, 10) === d).map((n) => n.roomId);
        if (!held.includes(m.toRoomId) || held.includes(m.fromRoomId)) {
          throw new ValidationError("The extension's nights do not match its moves — request the extension again");
        }
      }
      nightsTaken.set(m.fromRoomId, taken);
    }
  }

  // ── The night → room map the change asks for ───────────────────────────────────────────────
  const targetsByNight = new Map<string, string>();
  if (isExtension) {
    // The extra nights go to the from-room (extension in place) or to its replacement room (a move
    // on the old checkout day); the other rooms of the plan continue by construction. Several moves
    // (2026-11-25) are read off `extMoves` below — this map holds the change's own room.
    const target = extMoves[0]?.toRoomId ?? input.fromRoomId;
    for (const d of ctx.substitutionNights) targetsByNight.set(d, target);
  } else if (isDateShift) {
    // The stay moves; the room moved keeps its place in the pattern, or lands in another room.
    const target = mapRoom(input.fromRoomId);
    for (const d of ctx.substitutionNights) targetsByNight.set(d, target);
  } else if (setupOnly || isSplitOff) {
    // The guest keeps the room on every night — nothing moves, only the setup re-prices (or, on a
    // split, the rooms that leave are taken out of the plan below).
    for (const d of ctx.substitutionNights) targetsByNight.set(d, input.fromRoomId);
  } else if (hasSingle) {
    for (const d of ctx.substitutionNights) targetsByNight.set(d, input.toRoomId!.trim());
  } else {
    for (const n of input.perNight!) {
      const date = String(n.date).slice(0, 10);
      if (!n.roomId?.trim()) throw new ValidationError(`No room is picked for ${dayWord(date)} — pick one for every night`);
      if (targetsByNight.has(date)) throw new ValidationError(`${dayWord(date)} is picked twice — one room a night`);
      targetsByNight.set(date, n.roomId.trim());
    }
    const missing = ctx.substitutionNights.filter((d) => !targetsByNight.has(d));
    const extras = [...targetsByNight.keys()].filter((d) => !ctx.substitutionNights.includes(d));
    if (missing.length > 0) throw new ValidationError(`No room is picked for ${missing.map(dayWord).join(", ")} — pick one for every night`);
    if (extras.length > 0) throw new ValidationError(`${extras.map(dayWord).join(", ")} ${extras.length === 1 ? "is" : "are"} not a night of this change — ask the house again`);
  }

  // Distinct NEW rooms (the from-room may appear per-night: those nights the guest KEEPS).
  const distinctTargets = isExtension
    ? Array.from(new Set(extMoves.map((m) => m.toRoomId)))
    : Array.from(new Set(targetsByNight.values())).filter((id) => id !== input.fromRoomId);
  const keptFromNights = [...targetsByNight.entries()].filter(([, id]) => id === input.fromRoomId).map(([d]) => d).sort();
  if (!setupOnly && !isExtension && !isDateShift && !isSplitOff && distinctTargets.length === 0) {
    throw new ValidationError("Every night keeps the current room — nothing changes");
  }
  if (!setupOnly && !isExtension && stage === Stage.S7 && (distinctTargets.length > 1 || keptFromNights.length > 0)) {
    // In-house the guest physically moves ONCE — a per-night split of the remaining nights
    // would schedule future moves nothing executes. Change again on the day of the next move.
    throw new ValidationError(
      "In-house (Stay) the guest moves once, to one room for all remaining nights — to use different rooms on later nights, run another room change on the day of that move",
    );
  }

  const targetRooms = await prisma.room.findMany({ where: { id: { in: distinctTargets } }, include: { roomType: true } });
  const targetById = new Map(targetRooms.map((r) => [r.id, r]));
  // A setup-only change's "target" is the from-room itself — the setup validation below reads
  // the room's type (max extra beds) and bed stock off this map.
  if (setupOnly || isExtension || isDateShift || isSplitOff) targetById.set(ctx.fromRoom.id, ctx.fromRoom);
  // An extension's rooms our guest leaves (2026-11-25): their types decide each move's price and
  // authority, their guests each new room's row.
  const extFromById = new Map<string, (typeof targetRooms)[number]>([[ctx.fromRoom.id, ctx.fromRoom]]);
  if (extMoves.length > 1) {
    for (const r of await prisma.room.findMany({ where: { id: { in: extMoves.map((m) => m.fromRoomId) } }, include: { roomType: true } })) {
      extFromById.set(r.id, r);
    }
  }
  /** The room an extension's new room takes its extra nights from. */
  const extFromOf = (toId: string) => extMoves.find((m) => m.toRoomId === toId)?.fromRoomId ?? input.fromRoomId;
  // A date move's block: every room landing somewhere new, and the plan's own rooms (their types
  // decide what each row carries).
  const planRoomById = new Map<string, (typeof targetRooms)[number]>();
  if (isDateShift) {
    const wanted = Array.from(new Set([...ctx.claimedRoomIds, ...dateRoomMap.values()])).filter((id) => !targetById.has(id) || ctx.claimedRoomIds.has(id));
    for (const r of await prisma.room.findMany({ where: { id: { in: wanted } }, include: { roomType: true } })) {
      if (ctx.claimedRoomIds.has(r.id)) planRoomById.set(r.id, r);
      if (!targetById.has(r.id)) targetById.set(r.id, r);
    }
    planRoomById.set(ctx.fromRoom.id, ctx.fromRoom);
    for (const t of new Set(dateRoomMap.values())) {
      const room = targetById.get(t);
      if (!room) throw new NotFoundError("Room");
      if (room.isShadowInventory) throw new ValidationError(`Room ${room.roomNumber} is shadow inventory and cannot be booked`);
      // A room of this booking may be landed in only when it moves on itself.
      if (ctx.claimedRoomIds.has(t) && !dateRoomMap.has(t)) {
        throw new ValidationError(`Room ${room.roomNumber} is already part of this booking — pick rooms outside the current plan`);
      }
    }
  }
  const roomNoOfPlan = (id: string) => planRoomById.get(id)?.roomNumber ?? targetById.get(id)?.roomNumber ?? "?";
  /** "204 → 306 · 205 → 307" — a date move's block, for notes and traces. */
  const datePairsLabel = [...dateRoomMap].map(([f, t]) => `${roomNoOfPlan(f)} → ${roomNoOfPlan(t)}`).join(" · ");
  for (const id of distinctTargets) {
    const room = targetById.get(id);
    if (!room) throw new NotFoundError("Room");
    if (room.isShadowInventory) throw new ValidationError(`Room ${room.roomNumber} is shadow inventory and cannot be booked`);
  }

  // Nights each NEW room covers (may be non-contiguous — folded to ranges for the date checks).
  const nightsByTarget = new Map<string, string[]>();
  for (const [date, roomId] of targetsByNight) {
    if (roomId === input.fromRoomId) continue;
    nightsByTarget.set(roomId, [...(nightsByTarget.get(roomId) ?? []), date]);
  }
  for (const nights of nightsByTarget.values()) nights.sort();
  // An extension: each new room takes every extra night from the room it replaces.
  if (isExtension) {
    nightsByTarget.clear();
    for (const m of extMoves) nightsByTarget.set(m.toRoomId, [...m.nights]);
  }

  /**
   * Rooms of the booking the nights go back into (2026-10-15, operator: "305 on the 23rd was in 206
   * on the 23rd, but I can't move it back to 206"): a room the booking holds on OTHER nights, free on
   * the nights it takes, before the guest is in. Its guest record takes the moved nights (below).
   */
  const mergeTargets = new Set<string>();
  for (const id of distinctTargets) {
    // Extension mode: the new room sits in the picture by construction (its extra nights) — the
    // question is whether it was part of the plan BEFORE the extension.
    if (!(isExtension ? ctx.currentPlanRoomIds : ctx.claimedRoomIds).has(id)) continue;
    // A date move's block may land a room in another of its own rooms that moves on too.
    if (isDateShift && dateRoomMap.has(id)) continue;
    const heldNights = ctx.picture.filter((n) => n.roomIds.includes(id)).map((n) => n.date);
    const takes = nightsByTarget.get(id) ?? [];
    if (!isExtension && !isDateShift && !isSplitOff && !setupOnly && stage !== Stage.S7 && takes.length > 0 && takes.every((d) => !heldNights.includes(d))) {
      mergeTargets.add(id);
      continue;
    }
    const room = targetById.get(id)!;
    // At S7 a moved-out room keeps its slept-night claim (the split end-dates its assignment,
    // it never leaves the plan), so "already part of this booking" would be misleading — name
    // the real limit: returning to a room this stay already slept in would give the room two
    // composition rows and double-price its nights, so it is not supported mid-stay.
    const toRoomNights = ctx.picture.filter((n) => n.roomIds.includes(id)).map((n) => n.date);
    const onlyPastNights = toRoomNights.length > 0 && toRoomNights.every((d) => d < ctx.todayIso);
    throw new ValidationError(
      stage === Stage.S7 && onlyPastNights
        ? `Room ${room.roomNumber} already held this booking's earlier nights this stay — moving back into a moved-out room isn't supported mid-stay; pick a different room`
        : `Room ${room.roomNumber} is already part of this booking — pick rooms outside the current plan`,
    );
  }

  // The PRIMARY replacement — the new room covering the most nights. It anchors everything
  // that is single-valued downstream (S7 physical swap, traces, the sealed-config marker,
  // the outcome's headline toRoom).
  const primaryEntry = [...nightsByTarget.entries()].sort((a, b) => b[1].length - a[1].length)[0] ?? null;
  // Setup-only (and an extension in place): the "to" room IS the from-room — everything
  // single-valued downstream (the S7 assignment split, traces, the hold anchor, the outcome)
  // points at the room being re-set-up / extended.
  const toRoomId = setupOnly || isSplitOff || ((isExtension || isDateShift) && !primaryEntry) ? input.fromRoomId : primaryEntry![0];
  const toRoom = targetById.get(toRoomId)!;
  /** "201" on a simple swap; "201 + 305" on a per-night split — for notes and traces. */
  const datesLabel = isDateShift
    ? `${ctx.priorCheckIn.toISOString().slice(0, 10)} → ${ctx.priorCheckOut.toISOString().slice(0, 10)} ${ctx.trimmed ? "shortened" : "moved"} to ${ctx.checkIn.toISOString().slice(0, 10)} → ${ctx.checkOut.toISOString().slice(0, 10)}`
    : null;
  const targetsLabel = isAddRooms
    ? `added ${addRoomNumbers.join(" + ")}`
    : isSplitOff
    ? `${splitRoomNumbers.join(" + ")} split off ${input.splitOff!.toLabel}`
    : isDateShift
    ? `${dateRoomMap.size ? `${datePairsLabel}, ` : ""}${datesLabel}`
    : isExtension
    ? `${distinctTargets.map((id) => targetById.get(id)!.roomNumber).join(" + ") || ctx.fromRoom.roomNumber} (extension to ${ctx.checkOut.toISOString().slice(0, 10)})`
    : setupOnly
    ? `${ctx.fromRoom.roomNumber} (${repairSeating ? "guest seating" : hasReprice ? "re-price" : "setup change"})`
    : distinctTargets.map((id) => targetById.get(id)!.roomNumber).join(" + ");

  // Authority follows WHAT the change does, not the stage (2026-08-13 ruling): a same-type
  // swap is desk logistics (L1+); a cross-type move is an upgrade/downgrade that re-prices
  // the stay, so it needs FOM+ (L2+). Per-night: EVERY new room must be same-type to count
  // as a same-type change.
  const sameType = isDateShift
    ? [...dateRoomMap].every(([f, t]) => targetById.get(t)?.roomTypeId === planRoomById.get(f)?.roomTypeId)
    : isExtension
      ? distinctTargets.every((id) => targetById.get(id)!.roomTypeId === extFromById.get(extFromOf(id))?.roomTypeId)
      : distinctTargets.every((id) => targetById.get(id)!.roomTypeId === ctx.fromRoom.roomTypeId);
  enforceRoomChangeAuthorityForStage({ currentStage: String(stage), actorLevel: actor.actorLevel, sameType });
  if (isDateShift) enforceDateMoveAuthority({ actorLevel: actor.actorLevel });

  // ── Availability, validated the way S1 validates it (recall-plus-revalidate doctrine) ──────
  // Each NEW room is checked over ITS OWN nights only — a room taking one night of three must
  // not be refused for a conflict on a night someone else covers.
  for (const [roomId, nights] of nightsByTarget) {
    const room = targetById.get(roomId)!;
    for (const range of foldIsoNightsToRanges(nights)) {
      enforceCommittedHoldRoomPhysicallyUsable({
        roomNumber: room.roomNumber,
        isBlocked: room.isBlocked,
        blockedReason: room.blockedReason,
        isUnderMaintenance: room.isUnderMaintenance,
        maintenanceDeadline: room.maintenanceDeadline,
        checkIn: range.startDate,
        checkOut: range.endDate,
      });
      const conflicts = await findRoomBookingConflicts(prisma, {
        roomIds: [roomId],
        checkIn: range.startDate,
        checkOut: range.endDate,
        excludeEntryId: input.entryId,
        // A room move's partner leaving this very room (2026-10-12) — the one claim passed over.
        tolerate: input.moveContext?.tolerate,
      });
      enforceNoOverlappingBookingForCommittedHold({
        conflicts: conflicts.map((c) => ({ ...c, roomNumber: room.roomNumber })),
      });
    }
  }
  // Extension: every room that CONTINUES past the old checkout must be free for those nights
  // too (the booking's own claims — its reservation, its pending extension — are excluded by
  // `findRoomBookingConflicts`, so "is my room free after my checkout" is answered honestly).
  if (isExtension) {
    const byRoom = new Map<string, string[]>();
    for (const n of input.extension!.extraNights) {
      if (nightsByTarget.has(n.roomId)) continue; // the new room was checked above
      byRoom.set(n.roomId, [...(byRoom.get(n.roomId) ?? []), String(n.date).slice(0, 10)]);
    }
    for (const [roomId, nights] of byRoom) {
      const room = await prisma.room.findUnique({ where: { id: roomId }, include: { roomType: true } });
      if (!room) throw new NotFoundError("Room");
      for (const range of foldIsoNightsToRanges(nights)) {
        enforceCommittedHoldRoomPhysicallyUsable({
          roomNumber: room.roomNumber,
          isBlocked: room.isBlocked,
          blockedReason: room.blockedReason,
          isUnderMaintenance: room.isUnderMaintenance,
          maintenanceDeadline: room.maintenanceDeadline,
          checkIn: range.startDate,
          checkOut: range.endDate,
        });
        const conflicts = await findRoomBookingConflicts(prisma, {
          roomIds: [roomId],
          checkIn: range.startDate,
          checkOut: range.endDate,
          excludeEntryId: input.entryId,
        });
        enforceNoOverlappingBookingForCommittedHold({ conflicts: conflicts.map((c) => ({ ...c, roomNumber: room.roomNumber })) });
      }
    }
  }
  // A date move: every room of the plan must be free on ITS new nights (the room moved into another
  // room was checked above). The booking's own claims are excluded, so overlapping its old nights
  // is no conflict — it lets those go as it takes the new ones.
  if (isDateShift) {
    const byRoom = new Map<string, string[]>();
    for (const n of ctx.picture) {
      for (const id of n.roomIds) {
        const rid = mapRoom(id);
        if (nightsByTarget.has(rid)) continue;
        byRoom.set(rid, [...(byRoom.get(rid) ?? []), n.date]);
      }
    }
    for (const [roomId, nights] of byRoom) {
      const room = await prisma.room.findUnique({ where: { id: roomId }, include: { roomType: true } });
      if (!room) throw new NotFoundError("Room");
      for (const range of foldIsoNightsToRanges([...new Set(nights)].sort())) {
        enforceCommittedHoldRoomPhysicallyUsable({
          roomNumber: room.roomNumber,
          isBlocked: room.isBlocked,
          blockedReason: room.blockedReason,
          isUnderMaintenance: room.isUnderMaintenance,
          maintenanceDeadline: room.maintenanceDeadline,
          checkIn: range.startDate,
          checkOut: range.endDate,
        });
        const conflicts = await findRoomBookingConflicts(prisma, {
          roomIds: [roomId],
          checkIn: range.startDate,
          checkOut: range.endDate,
          excludeEntryId: input.entryId,
          tolerate: input.moveContext?.tolerate,
        });
        enforceNoOverlappingBookingForCommittedHold({ conflicts: conflicts.map((c) => ({ ...c, roomNumber: room.roomNumber })) });
      }
    }
  }
  // The guest moves NOW at S6/S7 into the room covering the first night; a room that only
  // starts on a later night needs to be ready by that night, not this minute.
  if (!isExtension && (stage === Stage.S6 || stage === Stage.S7)) {
    const firstNight = ctx.substitutionNights[0];
    for (const [roomId, nights] of nightsByTarget) {
      const room = targetById.get(roomId)!;
      enforceRoomPhysicallyAssignableForS5({
        physicalState: room.physicalState,
        expectedReadyAt: room.expectedReadyAt,
        arrival: nights[0] === firstNight ? new Date() : new Date(`${nights[0]}T00:00:00.000Z`),
      });
    }
  }

  // ── The commercial basis being carried: operative quotation of the CURRENT segment ─────────
  // segments are loaded newest-first (segmentNumber desc) — [0] is the current one. Reading the
  // other end silently carried SEGMENT 1's compositions into every later change (verified live:
  // a second swap resurrected the room the first swap had removed).
  const currentSegment = entry.segments[0];
  if (!currentSegment) throw new ValidationError("This booking could not be read as it stands — reload the page and try again");
  const operative = resolveOperativeQuotation(entry.quotations, currentSegment.id)
    ?? entry.quotations.find((q) => q.state === "ACCEPTED")
    ?? null;
  // Post-freeze fallback (2026-08-19): W15 keeps the validity clock ticking after the freeze,
  // so a confirmed booking's quote routinely reads EXPIRED and `resolveOperativeQuotation`
  // rightly refuses it — but the booking is still PRICED, on the reservation's frozen terms.
  // Without this the carried compositions came back null on any such booking: a room change
  // silently dropped every room's composition (re-quoting the stay flat), and the re-price
  // path could not tell what had changed. Same reasoning as the billing summary's fallback —
  // an expired clock must not un-price committed money.
  const frozenTerms = (entry.reservation?.frozenCommercialTerms ?? null) as Record<string, unknown> | null;
  const operativeTerms = (operative?.commercialTerms ?? null) as Record<string, unknown> | null;
  // WHICH compositions the booking is seated and priced on today — layered (operative quote →
  // the current segment's newest quote in any state → frozen terms → the last KNOWN
  // composition of any segment), see `resolveCompositionBasis`. The prior-segment layers exist
  // for the reported defect (2026-08-21): a room change that dropped the compositions left the
  // new segment flat-quoted, every later change carried nothing, and the guests sat "without a
  // room" on the desk. Rows from a prior segment may still name the REPLACED room — the
  // reconciliation below follows the room-change chain to the room it became.
  const basis = resolveCompositionBasis<RoomCompositionServiceInput>(entry);
  const basisIsCurrent =
    basis.source === "OPERATIVE_QUOTATION" || basis.source === "CURRENT_SEGMENT_QUOTATION" || basis.source === "FROZEN_RESERVATION";
  // Discount / currency / approval stamps ride with the CURRENT segment's terms when it has any;
  // a prior segment's terms are only the basis when the current one carries nothing at all.
  const priorTerms = basisIsCurrent ? basis.terms : (operativeTerms ?? frozenTerms ?? basis.terms);
  // A date move carries every per-night meal exception onto the night it moved to — and a
  // shortened stay keeps only the exceptions of the nights it still has.
  const stayNightSet = new Set(ctx.nightsIso);
  const priorCompositions =
    isDateShift && basis.compositions
      ? basis.compositions.map((c) => ({
          ...c,
          nightMealOverrides: (c.nightMealOverrides ?? [])
            .map((o) => ({ ...o, date: shiftIsoDate(String(o.date).slice(0, 10), ctx.shiftDays) }))
            .filter((o) => stayNightSet.has(String(o.date).slice(0, 10))),
        }))
      : basis.compositions;
  const frozenTotal = (() => {
    const t = (frozenTerms?.compositionTotals ?? null) as { total?: unknown } | null;
    return typeof t?.total === "number" && Number.isFinite(t.total) ? t.total : null;
  })();
  const priorTotal = operative?.totalAmount != null ? Number(operative.totalAmount) : frozenTotal;

  // Capacity: the party moving rooms must fit EVERY room it will sleep in. Chargeable
  // occupants only — under-11s share bedding and take no slot (mirrors
  // computeChargeableOccupants; composition rows classify 11+ as adults) — against
  // `maxCapacity`, the with-extra-bed ceiling. NOTE (2026-08-14): this read
  // `roomType.maxOccupancy` before, a TS field that ceased to exist in the 2026-07-10 rename
  // to standardCapacity/maxCapacity — the check had been silently dead.
  const movingComposition = priorCompositions?.find((c) => c.roomId === input.fromRoomId) ?? null;
  const movingChargeable = movingComposition?.adultCount ?? movingComposition?.occupantCount ?? null;

  // A room move keeps the guest's price by default (operator ruling 2026-10-12): moved to a
  // different room type by the hotel, the guest keeps the room rate they agreed — an upgrade is
  // complimentary, a downgrade keeps the price. That rate is the one the old room was PRICED at
  // (the quotation's own per-room figure, pre-discount like every stored rate; the booking discount
  // carries separately), carried onto the new room as its negotiated rate. It is not a rate
  // revision — the guest's rate does not move — so it needs no authority beyond the move's own.
  // A dated leg (trading stays, 2026-10-19) keeps its price through the date-move rule below.
  const keepsPrice = !!input.moveContext && !isDateShift && input.moveContext.priceMode === "KEEP" && !sameType;
  const keptRoomRate: number | null = (() => {
    if (!keepsPrice) return null;
    const perRoom = ((priorTerms?.compositionTotals ?? null) as { perRoom?: Array<{ roomId?: string; roomRate?: unknown }> } | null)?.perRoom ?? [];
    const priced = perRoom.find((r) => r.roomId === input.fromRoomId)?.roomRate;
    const v = typeof priced === "number" ? priced : movingComposition?.negotiatedRoomRate ?? null;
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? Number(v.toFixed(2)) : null;
  })();
  // A room given free of charge keeps its price by staying free (2026-12-12, the client on a FoC room
  // refused a switch: "gives this remark on the rates and not letting to exchange"): its row carries
  // `isFoc` to the new room, so there is no rate to keep.
  if (keepsPrice && keptRoomRate == null && movingComposition?.isFoc !== true) {
    throw new ValidationError(
      `Keeping the price needs the rate Room ${ctx.fromRoom.roomNumber} was priced at, and this booking has none recorded — choose "price at the new room type" for it`,
    );
  }
  for (const id of distinctTargets) {
    const room = targetById.get(id)!;
    const maxCapacity = (room.roomType as { maxCapacity?: number } | null)?.maxCapacity ?? null;
    // An extension's new room holds the guests of the room it replaces (2026-11-25: several moves).
    const fromId = isExtension ? extFromOf(id) : input.fromRoomId;
    const comp = fromId === input.fromRoomId ? movingComposition : priorCompositions?.find((c) => c.roomId === fromId) ?? null;
    const chargeable = comp?.adultCount ?? comp?.occupantCount ?? null;
    if (chargeable != null && maxCapacity != null && chargeable > maxCapacity) {
      throw new ValidationError(
        `Room ${room.roomNumber} (${room.roomType?.name ?? "its type"}) sleeps at most ${maxCapacity} chargeable guests — the ${chargeable} in Room ${extFromById.get(fromId)?.roomNumber ?? ctx.fromRoom.roomNumber} do not fit`,
      );
    }
  }
  // A date move's block: every other room that changes row must hold its own guests too.
  for (const [f, t] of dateRoomMap) {
    if (f === input.fromRoomId) continue;
    const comp = priorCompositions?.find((c) => c.roomId === f) ?? null;
    const chargeable = comp?.adultCount ?? comp?.occupantCount ?? null;
    const room = targetById.get(t);
    const maxCapacity = (room?.roomType as { maxCapacity?: number } | null)?.maxCapacity ?? null;
    if (chargeable != null && maxCapacity != null && chargeable > maxCapacity) {
      throw new ValidationError(
        `Room ${room?.roomNumber ?? "?"} (${room?.roomType?.name ?? "its type"}) sleeps at most ${maxCapacity} chargeable guests — the ${chargeable} in Room ${roomNoOfPlan(f)} do not fit`,
      );
    }
  }

  // ── The substituted room plan ───────────────────────────────────────────────────────────────
  const substitutedPicture = ctx.picture.map((n) => ({
    date: n.date,
    roomIds: isAddRooms
      ? [...n.roomIds, ...[...addSet].filter((id) => !n.roomIds.includes(id))]
      : isSplitOff
      ? n.roomIds.filter((id) => !splitSet.has(id))
      : n.roomIds.map((id) =>
          // An extension's nights already name their rooms (the plan) — the guest's room may keep some
          // of them (2026-11-28), so nothing is mapped.
          isDateShift ? mapRoom(id) : !isExtension && id === input.fromRoomId && targetsByNight.has(n.date) ? targetsByNight.get(n.date)! : id,
        ),
  }));
  const substitutedDistinct = Array.from(new Set(substitutedPicture.flatMap((n) => n.roomIds)));
  const priorSel = readOptionSelected(ctx.sealedConfig?.optionSelected ?? null);
  // S7 always needs the per-night shape (the split IS per-night), and so does any per-night
  // selection (several new rooms / kept nights can't be said in the whole-stay shape);
  // pre-occupancy single swaps keep the original shape family so downstream displays don't
  // change form.
  // A setup-only change moves nothing, so the plan keeps whatever shape it already had.
  const emitPerNight = setupOnly || isSplitOff
    ? !!priorSel.perNight
    : stage === Stage.S7 || !!priorSel.perNight || distinctTargets.length > 1 || keptFromNights.length > 0;
  const deficientById = new Map<string, boolean>();
  const typeById = new Map<string, string>();
  {
    const involved = await prisma.room.findMany({
      where: { id: { in: substitutedDistinct } },
      select: { id: true, isDeficient: true, roomTypeId: true },
    });
    for (const r of involved) {
      deficientById.set(r.id, r.isDeficient === true);
      typeById.set(r.id, r.roomTypeId);
    }
  }
  const anyDeficient = substitutedDistinct.some((id) => deficientById.get(id) === true);
  // The rooms the system chose stay the system's choice through the walk (2026-10-28) — a room
  // the walk names or brings in is the desk's choice and fixed; the rest carry as they were.
  const carriedBookingRooms = sealHasBookingRooms(ctx.sealedConfig?.optionSelected)
    ? carryBookingRooms(
        readBookingRooms(ctx.sealedConfig!.optionSelected, { checkIn: ctx.checkIn, checkOut: ctx.checkOut }, (id) => typeById.get(id)),
        substitutedPicture,
        input.systemChosen && (ctx.stage === Stage.S3 || ctx.stage === Stage.S4)
          ? { systemChosen: distinctTargets, roomTypeOf: (id) => typeById.get(id) }
          : {
              chosen: setupOnly ? [...addSet] : [...distinctTargets, ...[...dateRoomMap].filter(([f, t]) => f !== t).map(([, t]) => t)],
              roomTypeOf: (id) => typeById.get(id),
            },
      )
    : null;
  const bookingRoomsKey = carriedBookingRooms ? { bookingRooms: carriedBookingRooms } : {};
  // Marker: toRoomId stays the PRIMARY new room (the plan-history chain folds 1:1 markers);
  // toRoomIds carries the full per-night set for future consumers.
  // A setup-only change writes NO roomChange marker — the plan-history chain folds markers
  // room → room, and a 205 → 205 link would print a spurious "Changed" on the Initially cell.
  // The sealed config's searchCriteria carries a `setupChange` note instead.
  // A date move's block writes every pair (`pairs`) — the readers fold each room to the room it
  // became; `toRoomId` / `toRoomIds` stay for the grabbed room, as before.
  const roomChangeMarker =
    setupOnly || isSplitOff || (isExtension && distinctTargets.length === 0) || (isDateShift && dateRoomMap.size === 0)
      ? null
      : isDateShift
        ? {
            fromRoomId: input.fromRoomId,
            toRoomId: mapRoom(input.fromRoomId),
            toRoomIds: Array.from(new Set(dateRoomMap.values())),
            pairs: [...dateRoomMap].map(([fromRoomId, toRoomId]) => ({ fromRoomId, toRoomId })),
          }
        : { fromRoomId: input.fromRoomId, toRoomId, toRoomIds: distinctTargets, ...(extMoves.length > 1 ? { pairs: extMoves } : {}) };
  // Extension marker (2026-08-21): the sealed config says the stay was extended — and from where.
  const extensionMarker = input.extension
    ? {
        stayExtension: {
          requestId: input.extension.requestId,
          priorCheckOutDate: input.extension.priorCheckOutDate.toISOString().slice(0, 10),
          newCheckOutDate: input.extension.newCheckOutDate.toISOString().slice(0, 10),
          extraNights: input.extension.extraNights.map((n) => ({ date: String(n.date).slice(0, 10), roomId: n.roomId })),
        },
      }
    : {};
  const substitutedOption = emitPerNight
    ? {
        perNight: substitutedPicture.map((n) => ({
          date: n.date,
          roomIds: n.roomIds.map((roomId) => ({ roomId, isDeficient: deficientById.get(roomId) === true })),
        })),
        isDeficient: anyDeficient,
        ...(roomChangeMarker ? { roomChange: roomChangeMarker } : {}),
        ...extensionMarker,
        ...bookingRoomsKey,
      }
    : {
        roomIds: substitutedDistinct.map((roomId) => ({ roomId, isDeficient: deficientById.get(roomId) === true })),
        isDeficient: anyDeficient,
        ...(roomChangeMarker ? { roomChange: roomChangeMarker } : {}),
        ...extensionMarker,
        ...bookingRoomsKey,
      };

  // The room-change chain — every sealed config's from→to marker, plus THIS change's — so a
  // composition row left on a replaced room can follow it to the room it became.
  // A room that left the stay took its guests with it (2026-11-28): its row is never handed on,
  // and its guests are not seated again.
  const roomsLeft = await roomsLeftOf(prisma, input.entryId);
  const successorOf = successorChainFromConfigs(
    await prisma.availabilityConfiguration.findMany({
      where: { entryId: input.entryId, sealedAt: { not: null }, optionSelected: { not: Prisma.DbNull } },
      orderBy: { sealedAt: "asc" },
      select: { optionSelected: true },
    }),
  );
  if (roomChangeMarker) {
    if (isDateShift) for (const [f, t] of dateRoomMap) successorOf.set(f, [t]);
    else if (extMoves.length > 1) for (const m of extMoves) successorOf.set(m.fromRoomId, [...(successorOf.get(m.fromRoomId) ?? []), m.toRoomId]);
    else successorOf.set(input.fromRoomId, distinctTargets);
  }
  const seatingActions: SeatingRepairAction[] = [];
  // Room numbers for the messages written before the seating block reads them.
  const seatingRoomNumbersEarly = new Map(
    (await prisma.room.findMany({ where: { id: { in: [...ctx.claimedRoomIds] } }, select: { id: true, roomNumber: true } })).map((r) => [r.id, r.roomNumber]),
  );

  // ── The carried compositions, with the one room substituted ────────────────────────────────
  let newCompositions: RoomCompositionServiceInput[] | undefined;
  if (priorCompositions && priorCompositions.length > 0) {
    if (isExtension) {
      // Every row carries — an extended room simply prices more nights through the per-night
      // seal. A NEW room from the old checkout gets the moving party's row, at the new type's
      // published rate when cross-type (operator ruling 2026-08-21: the current room keeps its
      // negotiated rate; a different type starts at its own rate, negotiable by FOM).
      newCompositions = priorCompositions.map((c) => ({ ...c, nightMealOverrides: [...(c.nightMealOverrides ?? [])] }));
      for (const roomId of distinctTargets) {
        if (newCompositions.some((c) => c.roomId === roomId)) continue;
        const fromId = extFromOf(roomId);
        const src = priorCompositions.find((c) => c.roomId === fromId) ?? movingComposition ?? priorCompositions[0];
        const room = targetById.get(roomId);
        const crossType = room != null && room.roomTypeId !== (extFromById.get(fromId) ?? ctx.fromRoom).roomTypeId;
        newCompositions.push({ ...src, roomId, nightMealOverrides: [], ...(crossType ? { negotiatedRoomRate: undefined } : {}) });
      }
    } else if (isDateShift) {
      // A date move: every row carries onto its room's new nights (its exceptions already moved
      // with them), and a room that changes row takes its row with it — the block, 2026-10-13. A
      // negotiated rate was negotiated for the old room's type: a row landing on another type drops
      // it here, and the price choice below decides what it is priced at.
      newCompositions = priorCompositions.map((c) => {
        const to = mapRoom(c.roomId);
        const crossType = to !== c.roomId && targetById.get(to)?.roomTypeId !== planRoomById.get(c.roomId)?.roomTypeId;
        return { ...c, roomId: to, nightMealOverrides: [...(c.nightMealOverrides ?? [])], ...(crossType ? { negotiatedRoomRate: undefined } : {}) };
      });
    } else if (isSplitOff) {
      // The rooms that split off take their rows with them — every other row carries as it is.
      newCompositions = priorCompositions
        .filter((c) => !splitSet.has(c.roomId))
        .map((c) => ({ ...c, nightMealOverrides: [...(c.nightMealOverrides ?? [])] }));
    } else if (setupOnly) {
      // Nothing moves room — every row carries; the setup block below rewrites the one row on a
      // setup change.
      newCompositions = priorCompositions.map((c) => ({ ...c, nightMealOverrides: [...(c.nightMealOverrides ?? [])] }));
    } else if (stage === Stage.S7 && movingComposition) {
      // In-house split: the old room keeps its row (it now prices only its slept nights via the
      // per-room nights fix), and the new room gets a copy for the remaining nights. Per-night
      // meal overrides follow their dates.
      const oldOverrides = (movingComposition.nightMealOverrides ?? []).filter((o) => String(o.date).slice(0, 10) < ctx.todayIso);
      const newOverrides = (movingComposition.nightMealOverrides ?? []).filter((o) => String(o.date).slice(0, 10) >= ctx.todayIso);
      newCompositions = [
        ...priorCompositions.map((c) =>
          c.roomId === input.fromRoomId ? { ...c, nightMealOverrides: oldOverrides } : { ...c },
        ),
        {
          ...movingComposition,
          roomId: toRoomId,
          nightMealOverrides: newOverrides,
          // A negotiated rate was negotiated for the OLD room's type — a cross-type move prices
          // at the new type's own resolved rate instead. Same-type keeps the negotiation. A room
          // move that keeps the guest's price carries the old room's rate (2026-10-12).
          ...(sameType ? {} : { negotiatedRoomRate: keptRoomRate ?? undefined }),
        },
      ];
    } else if (movingComposition) {
      // Pre-occupancy, generalized for the per-night form (2026-08-14): one row per room now
      // carrying the moving party — each NEW room, plus the from-room itself when some nights
      // are kept — with per-night meal overrides following the nights that room actually
      // covers. The same guests appear on each row deliberately (sequential rooms, one party —
      // the S7 split's precedent); pricing is per-room nights so nothing double-charges.
      const carryRooms: Array<{ roomId: string; nights: string[] }> = [
        ...(keptFromNights.length > 0 ? [{ roomId: input.fromRoomId, nights: keptFromNights }] : []),
        ...[...nightsByTarget.entries()].map(([roomId, nights]) => ({ roomId, nights })),
      ];
      const rest = priorCompositions.filter((c) => c.roomId !== input.fromRoomId).map((c) => ({ ...c, nightMealOverrides: [...(c.nightMealOverrides ?? [])] }));
      const spawned: RoomCompositionServiceInput[] = [];
      for (const { roomId, nights } of carryRooms) {
        const into = mergeTargets.has(roomId) ? rest.find((c) => c.roomId === roomId) : undefined;
        if (into) {
          // A room of the booking takes these nights back (2026-10-15). One record per room: the
          // nights join its record, which must hold the same guests — one party moving between
          // rooms. Where the moving room's meals or extra beds differ, those nights say so.
          const n = (v: number | undefined | null) => v ?? 0;
          const sameGuests =
            n(into.occupantCount) === n(movingComposition.occupantCount) &&
            n(into.adultCount) === n(movingComposition.adultCount) &&
            n(into.cnb6To10Count) === n(movingComposition.cnb6To10Count) &&
            n(into.cnbUnder6Count) === n(movingComposition.cnbUnder6Count);
          if (!sameGuests) {
            const no = (id: string) => targetById.get(id)?.roomNumber ?? seatingRoomNumbersEarly.get(id) ?? "?";
            // In words (2026-11-27, operator, on Room 307 refused into Room 305: "why can't i move …
            // it seems there are no people also"): which guests each room has, and what to do.
            const guestsWords = (c: { adultCount?: number | null; cnb6To10Count?: number | null; cnbUnder6Count?: number | null }) => {
              const a = n(c.adultCount);
              const k = n(c.cnb6To10Count) + n(c.cnbUnder6Count);
              const parts = [a ? `${a} adult${a === 1 ? "" : "s"}` : null, k ? (k === 1 ? "1 child" : `${k} children`) : null].filter(Boolean);
              return parts.length ? parts.join(" and ") : "nobody";
            };
            throw new ValidationError(
              `Room ${no(roomId)} is this booking's room on other nights, for ${guestsWords(into)}; Room ${ctx.fromRoom.roomNumber} has ${guestsWords(movingComposition)}. A room keeps the same guests on every night it is held — move these nights into a room this booking doesn't use`,
            );
          }
          const setupOf = (c: { mealPlanCpCount?: number; mealPlanMaplCount?: number; mealPlanMapdCount?: number; mealPlanApCount?: number; mealPlanOthersCount?: number; othersBreakfastPax?: number; othersLunchPax?: number; othersDinnerPax?: number; extraBedCount?: number }) => ({
            mealPlanCpCount: n(c.mealPlanCpCount),
            mealPlanMaplCount: n(c.mealPlanMaplCount),
            mealPlanMapdCount: n(c.mealPlanMapdCount),
            mealPlanApCount: n(c.mealPlanApCount),
            mealPlanOthersCount: n(c.mealPlanOthersCount),
            othersBreakfastPax: n(c.othersBreakfastPax),
            othersLunchPax: n(c.othersLunchPax),
            othersDinnerPax: n(c.othersDinnerPax),
            extraBedCount: n(c.extraBedCount),
          });
          const usual = JSON.stringify(setupOf(into));
          for (const d of nights) {
            const own = (movingComposition.nightMealOverrides ?? []).find((o) => String(o.date).slice(0, 10) === d);
            const night = setupOf(own ? { ...movingComposition, ...own } : movingComposition);
            if (JSON.stringify(night) === usual) continue;
            into.nightMealOverrides = [...(into.nightMealOverrides ?? []).filter((o) => String(o.date).slice(0, 10) !== d), { date: d, ...night }];
          }
          continue;
        }
        const room = targetById.get(roomId);
        const crossType = roomId !== input.fromRoomId && room != null && room.roomTypeId !== ctx.fromRoom.roomTypeId;
        spawned.push({
          ...movingComposition,
          roomId,
          nightMealOverrides: (movingComposition.nightMealOverrides ?? []).filter((o) =>
            nights.includes(String(o.date).slice(0, 10)),
          ),
          ...(crossType ? { negotiatedRoomRate: keptRoomRate ?? undefined } : {}),
        });
      }
      newCompositions = [...rest, ...spawned];
    } else {
      newCompositions = priorCompositions.map((c) => ({ ...c }));
    }

    // Reconcile against the substituted plan — the frozen terms must describe the rooms the
    // booking actually holds. A stray row (references a room not in the plan) is re-pointed at
    // the room it BECAME through the room-change chain (exact — the sealed configs' markers),
    // else paired positionally with a plan room that lacks one (its guest data most likely
    // belongs there — the stray is the pre-drift identity); anything still stray is dropped.
    // No-op when the compositions already match the plan, which is every normal case.
    const repointed = repointStrayRows(newCompositions, substitutedDistinct, successorOf, new Set(roomsLeft.map((l) => l.roomId)));
    newCompositions = repointed.rows;
    seatingActions.push(...repointed.actions);

    // A date move keeps the price the guest agreed (operator ruling 2026-10-13): each room keeps
    // the rate it was PRICED at, carried as its negotiated rate, so a season on the new nights
    // does not move it. A room the moved room lands in takes the rate the moved room was priced
    // at. "Price at the new dates" leaves the rates to resolve for the new nights.
    // The choice is per room since the same day (operator: "ask if I want to keep the price same
    // or different for each room"): `priceModes`, keyed by the room as it is now.
    if (isDateShift) {
      const perRoom = ((priorTerms?.compositionTotals ?? null) as { perRoom?: Array<{ roomId?: string; roomRate?: unknown }> } | null)?.perRoom ?? [];
      const pricedAt = (roomId: string) => {
        const v = perRoom.find((r) => r.roomId === roomId)?.roomRate;
        return typeof v === "number" && Number.isFinite(v) && v > 0 ? Number(v.toFixed(2)) : null;
      };
      const sourceOf = new Map([...dateRoomMap].map(([f, t]) => [t, f]));
      const modeOf = (roomId: string) => input.dateShift!.priceModes?.[roomId] ?? input.dateShift!.priceMode;
      newCompositions = newCompositions.map((c) => {
        const source = sourceOf.get(c.roomId) ?? c.roomId;
        if (modeOf(source) !== "KEEP") return c;
        // Free of charge stays free of charge — no rate to keep (2026-12-12).
        if (c.isFoc === true) return c;
        const landedHere = source !== c.roomId;
        if (!landedHere && c.negotiatedRoomRate != null) return c;
        const rate = pricedAt(source) ?? (landedHere ? priorCompositions?.find((p) => p.roomId === source)?.negotiatedRoomRate ?? null : null);
        if (rate == null) {
          const no = roomNoOfPlan(source) !== "?" ? roomNoOfPlan(source) : (seatingRoomNumbersEarly.get(source) ?? source.slice(0, 6));
          throw new ValidationError(
            `Keeping the price needs the rate Room ${no} was priced at, and this booking has none recorded — choose "price at the new dates" for it`,
          );
        }
        return { ...c, negotiatedRoomRate: rate };
      });
    }
  }

  // ── Seating: everyone has a room, no room is empty (2026-08-21, operator ruling) ───────────
  // Whatever the compositions came from — the carry, the operator's table, a repair request —
  // they must leave both invariants standing before the irreversible re-entry: every guest
  // seated on every night, no plan room empty. `repairPartySeating` restores them (minting the
  // missing row, seating the shortfall into the emptiest room with space on every night it
  // covers) and says exactly what it did; the outcome and a trace carry that, so a silent
  // "the occupants vanished" can no longer happen.
  const childBundle = await loadChildPolicyBundle(prisma).catch(() => null);
  // A split seats only the party that stays — the rooms' own guests leave with them.
  const partySlots = derivePartySlots(isSplitOff ? { ...entry, ...input.splitOff!.party } : isAddRooms ? { ...entry, ...input.addRooms!.party } : entry, {
    youngChildMaxAge: childBundle?.ageBands.youngChildMaxAge ?? 5,
    childMaxAge: childBundle?.ageBands.childMaxAge ?? 10,
  });
  const seatingFacts = new Map<string, RoomSeatingFacts>();
  const seatingRoomNumbers = new Map<string, string>();
  {
    // Plan rooms for capacity facts, plus every room the carried rows name (a row left on a
    // replaced room is reported by NUMBER, not id).
    const planRooms = await prisma.room.findMany({
      where: { id: { in: Array.from(new Set([...substitutedDistinct, ...(priorCompositions ?? []).map((c) => c.roomId), ...(input.roomCompositions ?? []).map((c) => c.roomId)])) } },
      select: { id: true, roomNumber: true, roomType: { select: { maxCapacity: true, maxExtraBeds: true } } },
    });
    for (const r of planRooms) {
      seatingFacts.set(r.id, { maxCapacity: r.roomType?.maxCapacity ?? null, maxExtraBeds: r.roomType?.maxExtraBeds ?? null });
      seatingRoomNumbers.set(r.id, r.roomNumber);
    }
  }
  // A holder, not a `let`: the closure below assigns it and TS would otherwise narrow the
  // outer binding to `null` for good.
  const seatingState: { report: { changed: boolean; actions: SeatingRepairAction[]; unresolved: string[]; lines: string[] } | null } = { report: null };
  const seatEveryone = (rows: RoomCompositionServiceInput[]): RoomCompositionServiceInput[] => {
    const repair = repairPartySeating({
      slots: partySlots,
      rows,
      picture: substitutedPicture,
      facts: seatingFacts,
      // An apartment's rooms are let together (2026-11-25): one may stand empty, and no extra bed is added there.
      apartmentGroups: apartmentGroupsFromTerms(priorTerms),
      // A room that left took its guests with it (2026-11-28) — they are not seated again.
      left: roomsLeft,
    });
    const actions = [...seatingActions, ...repair.actions];
    const lines = describeSeatingRepair(
      { actions, unresolved: repair.unresolved },
      (id) => seatingRoomNumbers.get(id) ?? id.slice(0, 6),
    );
    seatingState.report = { changed: actions.length > 0, actions, unresolved: repair.unresolved, lines };
    return repair.rows;
  };

  // ── Full re-price basis (2026-08-19) ───────────────────────────────────────────────────────
  // The S2 negotiation table's own emission REPLACES the carried compositions. Everything is
  // checked here, before the irreversible re-entry: the rows must describe exactly the rooms
  // the plan will hold, and they must pass the same guards the quote itself applies.
  let commercialChanged = false;
  if (hasReprice) {
    // Rooms added (2026-11-26): the desk's table holds the new rooms only — the booking's own rows
    // carry as they are, so the table the quote prices is theirs with the new ones after them.
    const tableIn: RoomCompositionServiceInput[] = isAddRooms
      ? [
          ...(newCompositions ?? priorCompositions ?? [])
            .filter((c) => !addSet.has(c.roomId))
            .map((c) => ({ ...c, nightMealOverrides: [...(c.nightMealOverrides ?? [])] })),
          ...input.roomCompositions!.filter((c) => addSet.has(c.roomId)),
        ]
      : input.roomCompositions!;
    const rawIds = tableIn.map((c) => c.roomId);
    const dupes = rawIds.filter((id, i) => rawIds.indexOf(id) !== i);
    if (dupes.length > 0) throw new ValidationError("roomCompositions lists the same room twice");
    // A row the table still names for a REPLACED room (the desk seeds from the booking's last
    // known composition, which can predate an earlier change) is the same row — follow the
    // room-change chain to the room it became before judging the cover. Rows that resolve to
    // nothing stay as they are, so the cover check below names them.
    const suppliedRepoint = repointStrayRows(tableIn, substitutedDistinct, successorOf, new Set(roomsLeft.map((l) => l.roomId)));
    seatingActions.push(...suppliedRepoint.actions.filter((a) => a.type !== "ROW_DROPPED"));
    let supplied: RoomCompositionServiceInput[] = [
      ...suppliedRepoint.rows,
      ...tableIn.filter((c) => suppliedRepoint.actions.some((a) => a.type === "ROW_DROPPED" && a.roomId === c.roomId)),
    ];
    const planSet = new Set(substitutedDistinct);
    const suppliedIds = supplied.map((c) => c.roomId);
    const roomRows = await prisma.room.findMany({
      where: { id: { in: [...new Set([...suppliedIds, ...substitutedDistinct])] } },
      select: { id: true, roomNumber: true },
    });
    const numberByRoomId = new Map(roomRows.map((r) => [r.id, r.roomNumber]));
    const label = (id: string) => `Room ${numberByRoomId.get(id) ?? id.slice(0, 6)}`;
    const strays = suppliedIds.filter((id) => !planSet.has(id));
    const missing = substitutedDistinct.filter((id) => !suppliedIds.includes(id));
    if (strays.length > 0 || missing.length > 0) {
      throw new ValidationError(
        `The table must have a row for each of the booking's rooms, and no others — ${
          [
            strays.length > 0 ? `${strays.map(label).join(", ")} ${strays.length === 1 ? "is" : "are"} not on the booking` : null,
            missing.length > 0 ? `${missing.map(label).join(", ")} ${missing.length === 1 ? "is" : "are"} missing` : null,
          ].filter(Boolean).join("; ")
        }. To add or take off a room, use Change booking`,
      );
    }
    // The table must seat everyone and leave no room empty, like every other basis.
    supplied = seatEveryone(supplied);

    // Commercial vs operational (see p58's `enforceRepriceAuthorityForStage`): a negotiated
    // rate, a waiver or the discount moving makes this a rate revision. Compared against the
    // operative quotation this booking is priced on today, per room.
    // The baseline is what the CARRY would have produced — `newCompositions` as the block above
    // just computed it, not the pre-change plan. That is what makes the comparison correct for
    // every form: a pure re-price (carry === prior), a room change (the from-room's row remapped
    // onto the new room, with `negotiatedRoomRate` already dropped on a cross-type move because
    // that rate was negotiated for the OLD type), and a per-night split (one carried row per
    // carrying room). Comparing against the pre-change plan instead would read a new room's
    // CARRIED rate as a fresh negotiation and demand FOM authority for an L1 same-type swap.
    const priorByRoom = new Map((newCompositions ?? priorCompositions ?? []).map((c) => [c.roomId, c]));
    const money = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Number(v.toFixed(2)) : null);
    const COMMERCIAL_RATES = [
      "negotiatedRoomRate",
      "negotiatedExtraBedRate",
      "negotiatedBreakfastRate",
      "negotiatedLunchRate",
      "negotiatedDinnerRate",
      // An apartment's rent agreed on the booking is a rate too (2026-11-27).
      "negotiatedRentRate",
    ] as const;
    for (const c of supplied) {
      // Extension: the rooms carrying the extra nights are FOM territory (the nights aren't
      // posted yet — the service enforces L2); the in-house GM rule guards rows of rooms
      // already in the plan, whose posted nights a changed rate would re-price.
      if (isExtension && !ctx.currentPlanRoomIds.has(c.roomId)) continue;
      const prior = priorByRoom.get(c.roomId) ?? null;
      // A room that had no prior row (the target of a room change) is priced at its own type's
      // published rate — carrying no negotiation. Only an explicit rate on it is commercial.
      for (const k of COMMERCIAL_RATES) {
        if (money(c[k]) !== money(prior?.[k])) commercialChanged = true;
      }
      if ((c.isFoc ?? false) !== (prior?.isFoc ?? false)) commercialChanged = true;
      // A room put on another package is a change of its rates (2026-11-13).
      if ((c.ratePackageId ?? null) !== (prior?.ratePackageId ?? null)) commercialChanged = true;
      if ((c.serviceChargeApplies ?? true) !== (prior?.serviceChargeApplies ?? true)) commercialChanged = true;
      if ((c.gstApplies ?? true) !== (prior?.gstApplies ?? true)) commercialChanged = true;
    }
    if (hasDiscountEdit) {
      const before = (priorTerms?.requestedDiscount ?? null) as { discountPercent?: number; discountAmount?: number } | null;
      const after = input.requestedDiscount ?? null;
      if (money(before?.discountPercent) !== money(after?.discountPercent) || money(before?.discountAmount) !== money(after?.discountAmount)) {
        commercialChanged = true;
      }
    }
    if (isPackageChange) {
      // A package change is always a change of price. Who may make it was asked before the walk
      // (Admin › Rules › Who approves), and no rate was typed here, so no floor is asked either.
      commercialChanged = true;
    } else {
      enforceRepriceAuthorityForStage({
        currentStage: String(stage),
        actorLevel: actor.actorLevel,
        touchesCommercialTerms: commercialChanged,
      });
      // A rate under the house's minimum is the GM's or an admin's (2026-11-24) — asked here, before
      // the walk starts, since the silent re-quote runs after the booking has gone back a step.
      if (commercialChanged) await enforceFloorBeforeWalk(prisma, input.entryId, supplied, actor.actorLevel);
    }

    // The same three guards the quote runs — failing here leaves the booking untouched.
    enforceRoomCompositionsPriceable(supplied, {
      numberByRoomId,
      stayCheckIn: ctx.checkIn,
      stayCheckOut: ctx.checkOut,
      nights: ctx.nightsIso.length,
      apartmentRoomIds: await (await import("./apartment-booking-service.js")).apartmentRoomIdsOfEntry(
        prisma,
        input.entryId,
        supplied.map((c) => c.roomId),
      ),
    });

    // A pure re-price that changes nothing must not roll a segment (the operator opened the
    // table, looked, and saved). Only checked when no room moved — a room change is itself
    // the change. Compares every field the quote actually prices on.
    if (setupOnly && !commercialChanged) {
      const PRICED_FIELDS = [
        "occupantCount", "adultCount", "cnb6To10Count", "cnbUnder6Count", "extraBedCount",
        "mealPlanCpCount", "mealPlanMaplCount", "mealPlanMapdCount", "mealPlanApCount",
        "mealPlanOthersCount", "othersBreakfastPax", "othersLunchPax", "othersDinnerPax",
      ] as const;
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      const nightsKey = (c: RoomCompositionServiceInput) =>
        JSON.stringify(
          (c.nightMealOverrides ?? [])
            .map((o) => ({ ...o, date: String(o.date).slice(0, 10) }))
            .sort((a, b) => a.date.localeCompare(b.date)),
        );
      const identical = supplied.every((c) => {
        const prior = priorByRoom.get(c.roomId);
        if (!prior) return false;
        return PRICED_FIELDS.every((k) => n(c[k]) === n(prior[k])) && nightsKey(c) === nightsKey(prior);
      });
      if (identical) {
        throw new ValidationError("Nothing on the table changed — edit a figure before re-pricing, or close the panel");
      }
    }
    newCompositions = supplied.map((c) => ({ ...c }));

    // In-house: the table describes the stay FROM TONIGHT. Pin each room's slept nights to what
    // they actually were, so re-pricing does not retroactively re-charge nights the folio has
    // already posted. Only meals and extra beds can be expressed per night — a mid-stay RATE
    // change cannot, which is why it is a GM decision and why the desk says the already-posted
    // nights need a folio correction rather than being silently re-billed.
    if (setupOnly && stage === Stage.S7) {
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      for (const row of newCompositions) {
        const prior = priorByRoom.get(row.roomId) ?? null;
        if (!prior) continue;
        const mealsChanged =
          n(row.mealPlanCpCount) !== n(prior.mealPlanCpCount) ||
          n(row.mealPlanMaplCount) !== n(prior.mealPlanMaplCount) ||
          n(row.mealPlanMapdCount) !== n(prior.mealPlanMapdCount) ||
          n(row.mealPlanApCount) !== n(prior.mealPlanApCount) ||
          n(row.mealPlanOthersCount) !== n(prior.mealPlanOthersCount) ||
          n(row.othersBreakfastPax) !== n(prior.othersBreakfastPax) ||
          n(row.othersLunchPax) !== n(prior.othersLunchPax) ||
          n(row.othersDinnerPax) !== n(prior.othersDinnerPax);
        const bedsChanged = n(row.extraBedCount) !== n(prior.extraBedCount);
        pinSleptNightsToPriorSetup(
          row,
          { composition: prior, mealsChanged, bedsChanged },
          ctx.picture.filter((x) => x.roomIds.includes(row.roomId) && x.date < ctx.todayIso).map((x) => x.date),
        );
      }
    }
  }

  // ── Operator setups per new room (2026-08-14) ──────────────────────────────────────────────
  // Meals / extra bed rewrite each carried composition row so the SILENT QUOTE prices what the
  // guest actually asked for; the bed setup is a registry fact applied once the change is real.
  // All of it is validated HERE — before the irreversible re-entry — so a bad ask refuses
  // cleanly instead of stranding the booking mid-walk. `adjustments` (simple-swap sugar)
  // applies to the primary room; `roomSetups` carries one entry per new room.
  const setupByRoom = new Map<string, RoomChangeAdjustments>();
  if (input.adjustments) setupByRoom.set(toRoomId, input.adjustments);
  for (const s of input.roomSetups ?? []) {
    const { roomId, ...rest } = s;
    if (!nightsByTarget.has(roomId)) {
      throw new ValidationError("roomSetups references a room that is not one of the change's new rooms");
    }
    setupByRoom.set(roomId, { ...(setupByRoom.get(roomId) ?? {}), ...rest });
  }
  const requestedBedTypes = new Map<string, string>();
  for (const [roomId, adj] of setupByRoom) {
    const room = targetById.get(roomId)!;
    const mealFields = [adj.mealPlanCpCount, adj.mealPlanMaplCount, adj.mealPlanMapdCount, adj.mealPlanApCount];
    const wantsMealChange = mealFields.some((v) => v != null);
    const wantsCompositionChange = wantsMealChange || adj.extraBedCount != null;
    if (adj.bedType != null) {
      const bedType = String(adj.bedType).trim().toUpperCase();
      if (!ROOM_BED_TYPES.includes(bedType as RoomBedType)) {
        throw new ValidationError(`That is not a bed setup the hotel has — it has ${ROOM_BED_TYPES.map((t) => t.charAt(0) + t.slice(1).toLowerCase()).join(", ")}`);
      }
      assertBedTypeAllowedForRoom(
        room.roomNumber,
        bedType,
        effectiveAllowedBedTypes(room.allowedBedTypes, room.roomType?.allowedBedTypes),
      );
      requestedBedTypes.set(roomId, bedType);
    }
    if (!wantsCompositionChange) {
      // A bed setup riding alongside a composition table is legitimate (see the guard above) —
      // the table is the change; this just records how the beds are arranged.
      if (setupOnly && !hasReprice) {
        // A bed-type-only ask is a registry fact, not a commercial one — no segment to roll.
        throw new ValidationError(
          "Only the bed setup was asked for — change that with the bed-setup dropdown on the room row; a setup-only change re-prices extra beds / meals",
        );
      }
      continue;
    }
    for (const v of [adj.extraBedCount, ...mealFields]) {
      if (v != null && (!Number.isInteger(v) || v < 0)) {
        throw new ValidationError("Extra-bed and meal-plan counts must be whole numbers of 0 or more");
      }
    }
    const row = newCompositions?.find((c) => c.roomId === roomId) ?? null;
    if (!row) {
      throw new ValidationError(
        "This booking has no guests recorded room by room — set the meals and extra beds on the quotation first, then change the room",
      );
    }
    const maxExtraBeds = (room.roomType as { maxExtraBeds?: number } | null)?.maxExtraBeds ?? null;
    if (adj.extraBedCount != null && maxExtraBeds != null && adj.extraBedCount > maxExtraBeds) {
      throw new ValidationError(
        `${room.roomType?.name ?? "That room type"} allows at most ${maxExtraBeds} extra bed${maxExtraBeds === 1 ? "" : "s"}`,
      );
    }
    const nextCp = adj.mealPlanCpCount ?? row.mealPlanCpCount ?? 0;
    const nextMapl = adj.mealPlanMaplCount ?? row.mealPlanMaplCount ?? 0;
    const nextMapd = adj.mealPlanMapdCount ?? row.mealPlanMapdCount ?? 0;
    const nextAp = adj.mealPlanApCount ?? row.mealPlanApCount ?? 0;
    const occ =
      row.occupantCount ?? ((row.adultCount ?? 0) + (row.cnb6To10Count ?? 0) + (row.cnbUnder6Count ?? 0) || null);
    const planSum = nextCp + nextMapl + nextMapd + nextAp + (row.mealPlanOthersCount ?? 0);
    if (wantsMealChange && occ != null && planSum > occ) {
      throw new ValidationError(
        `Meal plans cover ${planSum} guests but only ${occ} sleep in Room ${room.roomNumber} — reduce the counts`,
      );
    }
    // What the row said BEFORE the rewrite — a setup-only change compares against it (a no-op
    // must not roll a segment) and, in-house, keeps it on the slept nights.
    const priorBeds = row.extraBedCount ?? 0;
    const priorMeals = {
      mealPlanCpCount: row.mealPlanCpCount ?? 0,
      mealPlanMaplCount: row.mealPlanMaplCount ?? 0,
      mealPlanMapdCount: row.mealPlanMapdCount ?? 0,
      mealPlanApCount: row.mealPlanApCount ?? 0,
      mealPlanOthersCount: row.mealPlanOthersCount ?? 0,
      othersBreakfastPax: row.othersBreakfastPax ?? 0,
      othersLunchPax: row.othersLunchPax ?? 0,
      othersDinnerPax: row.othersDinnerPax ?? 0,
    };
    const priorOverrides = [...(row.nightMealOverrides ?? [])];
    const bedsChange = adj.extraBedCount != null && adj.extraBedCount !== priorBeds;
    const mealsChange =
      wantsMealChange &&
      (nextCp !== priorMeals.mealPlanCpCount ||
        nextMapl !== priorMeals.mealPlanMaplCount ||
        nextMapd !== priorMeals.mealPlanMapdCount ||
        nextAp !== priorMeals.mealPlanApCount);
    if (setupOnly && !bedsChange && !mealsChange) {
      const bedAsk = requestedBedTypes.get(roomId);
      const bedNow = (room as { bedType?: string | null }).bedType ?? null;
      throw new ValidationError(
        bedAsk && bedAsk !== bedNow
          ? `Only the bed setup differs — change that with the bed-setup dropdown on the room row; it is a housekeeping fact and needs no re-pricing`
          : `Room ${room.roomNumber} already has ${priorBeds} extra bed${priorBeds === 1 ? "" : "s"} and the same meal plans — nothing changes`,
      );
    }
    Object.assign(row, {
      ...(adj.extraBedCount != null ? { extraBedCount: adj.extraBedCount } : {}),
      ...(wantsMealChange
        ? {
            mealPlanCpCount: nextCp,
            mealPlanMaplCount: nextMapl,
            mealPlanMapdCount: nextMapd,
            mealPlanApCount: nextAp,
            // A changed stay-wide plan supersedes the old plan's per-night exceptions — they
            // described a distribution that no longer exists.
            nightMealOverrides: [],
          }
        : {}),
    });
    // In-house setup-only change (2026-08-19): the new setup applies from TONIGHT. The room keeps
    // ONE composition row (every consumer keys by roomId), so the slept nights are pinned to the
    // OLD setup with per-night overrides — old bed count and, when the meals moved, the old
    // distribution (or that night's own prior exception). The quotation then prices slept nights
    // as they were and remaining nights as asked, and the stay total reconciles to the ledger.
    if (setupOnly && stage === Stage.S7) {
      pinSleptNightsToPriorSetup(
        row,
        {
          composition: {
            roomId,
            ...priorMeals,
            extraBedCount: priorBeds,
            nightMealOverrides: priorOverrides,
          },
          mealsChanged: mealsChange,
          bedsChanged: bedsChange,
        },
        ctx.picture.filter((n) => n.roomIds.includes(roomId) && n.date < ctx.todayIso).map((n) => n.date),
      );
    }
    // p78's auto-add (3+ adults ⇒ ≥1 extra bed) still runs at quote time and is raise-only,
    // so a too-low extra-bed ask is corrected rather than refused — matching the S2 planner.
  }

  if (!hasReprice && newCompositions) newCompositions = seatEveryone(newCompositions);
  if (repairSeating) {
    if (!newCompositions) {
      throw new ValidationError(
        "This booking has no per-room composition to seat guests with — occupants and meals are set up through a fresh quote",
      );
    }
    if (!seatingState.report?.changed) {
      throw new ValidationError("Every guest already has a room and no room is empty — there is nothing to repair");
    }
  }
  const seatingReport = seatingState.report;
  const seatingOutcome = newCompositions
    ? {
        repaired: !!seatingReport?.changed,
        lines: seatingReport?.lines ?? [],
        actions: seatingReport?.actions ?? [],
        unresolved: seatingReport?.unresolved ?? [],
      }
    : null;

  // Carried discount: what the prior quote recorded, re-stamped under the authority that
  // already approved it (the approval carries WITH the concession — re-testing the acting
  // operator's band would let a room swap silently strip an FOM-approved discount).
  const carriedDiscount = (priorTerms?.requestedDiscount ?? null) as
    | { discountPercent?: number; discountAmount?: number; discountBasis: string }
    | null;
  // An explicit `requestedDiscount` REPLACES the carried one (null clears it); omitted carries.
  const discountEdited = hasDiscountEdit;
  const priorDiscount = discountEdited ? input.requestedDiscount ?? null : carriedDiscount;
  const RANK: Record<string, number> = { L1: 1, L2: 2, L3: 3, L4: 4 };
  let priorApprovalLevel = ((priorTerms?.discountAuthority as { approvedLevel?: string } | undefined)?.approvedLevel ??
    null) as "L1" | "L2" | "L3" | "L4" | null;
  // Quotes generated before the 2026-08-07 born-approved rule carry NO `discountAuthority`
  // stamp — their concession was approved post-hoc ("Approve discount (FOM)"), which wrote only
  // the S2.DISCOUNT.APPROVED trace. The S4 freeze gate (p23) guarantees that trace exists for
  // any discounted booking that got confirmed, so the approving actor's level on it IS the
  // sanction to carry (found live 2026-08-21: an L1's seating repair on such a booking was
  // refused at the silent re-quote and stranded the booking at S2).
  if (!priorApprovalLevel && !discountEdited && priorDiscount) {
    const approvals = await prisma.traceEvent.findMany({
      where: { entryId: input.entryId, eventType: "S2.DISCOUNT.APPROVED" },
      orderBy: { timestamp: "desc" },
      select: { actorLevel: true, payload: true },
    });
    const forBasis = basis.quotationId
      ? approvals.find((t) => (t.payload as { quotationId?: unknown } | null)?.quotationId === basis.quotationId)
      : null;
    const lvl = (forBasis ?? approvals[0])?.actorLevel ?? null;
    if (lvl && RANK[lvl]) priorApprovalLevel = lvl as "L1" | "L2" | "L3" | "L4";
  }
  // The carry exists so a room swap can't silently strip an FOM-approved concession. It must
  // NOT apply to a discount the operator just changed — that one is theirs, and the
  // `registry.discount.actorCeiling` band has to be measured against THEIR level (the draft
  // refuses generation above it). Same rule the S2 create/supersede routes apply.
  const effectiveLevel: "L1" | "L2" | "L3" | "L4" =
    !discountEdited && priorDiscount && priorApprovalLevel && (RANK[priorApprovalLevel] ?? 0) > (RANK[actor.actorLevel] ?? 0)
      ? priorApprovalLevel
      : actor.actorLevel;

  const hadAssignments = entry.roomAssignments.length > 0;
  const fromAssignment = entry.roomAssignments.find((a) => a.roomId === input.fromRoomId) ?? null;
  const stayCheckIn = ctx.checkIn;
  const stayCheckOut = ctx.checkOut;
  const now = new Date();
  let newAssignmentIdForS7: string | null = null;
  /**
   * An extension's rows to freeze once the quotation exists (2026-11-28, night by night): every row the
   * walk made or ran on, with the window it covers. `whole` = the room's only row, run on to the new
   * checkout — frozen from the room's own figures in the quotation, as before.
   */
  const extRows: Array<{ rowId: string; roomId: string; nights: number; startDate: Date; whole: boolean }> = [];
  // Rooms added on the check-in day (2026-11-26): their bare rows, hydrated once the quote exists.
  const addNewAssignmentIds = new Map<string, string>();

  // ── 0. Would the new plan overbook a room? (2026-09-19) ─────────────────────────────────────
  // The re-freeze at the end asks the overbooking gate (Policy 41). Asked only there, a refusal
  // came AFTER the irreversible re-entry and left the booking — an in-house guest's — at Set up.
  // Asked here, of exactly the plan the walk is about to commit (every room, night by night), it
  // refuses with nothing changed.
  await enforceNoOverbookingForPlannedStay(prisma, {
    entryId: input.entryId,
    otaSource: (entry as { otaSource?: boolean | null }).otaSource === true,
    tolerate: input.moveContext?.tolerate,
    spans: substitutedPicture.flatMap((n) => {
      const startDate = new Date(`${String(n.date).slice(0, 10)}T00:00:00.000Z`);
      const endDate = new Date(startDate);
      endDate.setUTCDate(endDate.getUTCDate() + 1);
      return n.roomIds.map((roomId) => ({ roomId, startDate, endDate }));
    }),
  });
  // An extension or a date move changes the nights, so the re-freeze asks again whether the guest
  // holds another booking over them (Policy 13) — asked here instead, before anything changes.
  if ((isExtension || isDateShift) && !input.moveContext?.guestOverlapSettled) {
    await enforceMultiBookingAcknowledgedForNewDates(prisma, {
      entryId: input.entryId,
      guestProfileId: (entry as { guestProfileId?: string | null }).guestProfileId ?? null,
      checkInDate: ctx.checkIn,
      checkOutDate: ctx.checkOut,
    });
  }

  const dateShiftOutcome = (arrivalOpensOn: string | null): RoomChangeOutcome["dateShift"] =>
    isDateShift
      ? {
          priorCheckInDate: ctx.priorCheckIn.toISOString().slice(0, 10),
          priorCheckOutDate: ctx.priorCheckOut.toISOString().slice(0, 10),
          newCheckInDate: ctx.checkIn.toISOString().slice(0, 10),
          newCheckOutDate: ctx.checkOut.toISOString().slice(0, 10),
          shiftDays: ctx.shiftDays,
          nights: ctx.nightsIso.length,
          priceMode: input.dateShift!.priceMode,
          priceModes: Object.fromEntries(
            [...ctx.claimedRoomIds].map((id) => [roomNoOfPlan(id), input.dateShift!.priceModes?.[id] ?? input.dateShift!.priceMode]),
          ),
          rooms: [...dateRoomMap].map(([f, t]) => ({ fromRoomNumber: roomNoOfPlan(f), toRoomNumber: roomNoOfPlan(t) })),
          arrivalOpensOn,
          trimmed: ctx.trimmed,
        }
      : null;

  // A rate carried onto a room of another type that is under that type's minimum is the GM's or an
  // admin's (2026-11-27: a swap's partner kept its Nu 2,000 into a Suite whose floor is Nu 3,825, and
  // the FOM's walk stopped at the silent quote, after the booking had gone back a step). Asked here,
  // before the re-entry and in the preview's dry run alike — the same rule the quote runs, a price
  // this booking already agreed for that type carrying.
  if (newCompositions?.length) await enforceFloorBeforeWalk(prisma, input.entryId, newCompositions, actor.actorLevel);

  // ── Dry run (a room move's preview, 2026-10-12): everything above validated, nothing written ──
  if (input.dryRun) {
    const perRoomNightCounts: Record<string, number> = {};
    for (const n of substitutedPicture) for (const id of n.roomIds) perRoomNightCounts[id] = (perRoomNightCounts[id] ?? 0) + 1;
    return {
      entryId: input.entryId,
      originStage: String(stage),
      newSegmentNumber: Number(entry.segmentNumber ?? 1) + 1,
      fromRoom: { roomId: ctx.fromRoom.id, roomNumber: ctx.fromRoom.roomNumber, roomTypeName: ctx.fromRoom.roomType?.name ?? null },
      toRoom: { roomId: toRoom.id, roomNumber: toRoom.roomNumber, roomTypeName: toRoom.roomType?.name ?? null },
      toRooms: [...nightsByTarget.entries()].map(([roomId, nights]) => {
        const room = targetById.get(roomId)!;
        return { roomId, roomNumber: room.roomNumber, roomTypeName: room.roomType?.name ?? null, nights };
      }),
      keptNights: keptFromNights,
      setupOnly,
      repriced: hasReprice,
      commercialTermsChanged: commercialChanged,
      sameType,
      substitutionNights: ctx.substitutionNights,
      appliedBedType: null,
      appliedBedTypes: [],
      seating: seatingOutcome,
      extension: null,
      dateShift: dateShiftOutcome(null),
      splitOff: isSplitOff ? { roomIds: [...splitSet], roomNumbers: splitRoomNumbers, party: input.splitOff!.party, toLabel: input.splitOff!.toLabel } : null,
      addedRooms: isAddRooms ? { roomIds: [...addSet], roomNumbers: addRoomNumbers, party: input.addRooms!.party } : null,
      pricing: { priorTotal, newTotal: null, delta: null, currency: (priorTerms?.currency as string | undefined) ?? null },
      quotationId: null,
      walk: { returnedToOrigin: false, reachedStage: String(stage), blocked: null },
      heldDocuments: [],
      dryRun: true,
      plan: {
        compositions: newCompositions ?? null,
        discount: priorDiscount ?? null,
        planRoomIds: substitutedDistinct,
        perRoomNightCounts,
        checkIn: ctx.checkIn.toISOString(),
        checkOut: ctx.checkOut.toISOString(),
        keptRoomRate,
      },
    };
  }

  // ── 1. The governed re-entry (new segment at S2) with origin-specific side effects ─────────
  const move = input.moveContext ?? null;
  const reasonForTrace = isAddRooms
    ? `ROOMS_ADDED: ${reason} (${targetsLabel})`
    : isSplitOff
    ? `ROOM_SPLIT: ${reason} (${targetsLabel})`
    : move
    ? `ROOM_MOVE: ${reason}${move.moveId ? ` (${move.moveId}${move.partnerLabel ? `, with ${move.partnerLabel}` : ""})` : ""}`
    : isExtension
    ? `STAY_EXTENSION: ${reason}`
    : isDateShift
    ? `DATE_MOVE: ${reason} (${datesLabel})`
    : repairSeating
    ? `PARTY_SEATING_REPAIR: ${reason}`
    : isPackageChange
    ? `PACKAGE_CHANGE: ${input.packageChange!.fromName} → ${input.packageChange!.toName}${whyParen}`
    : hasReprice
      ? `BOOKING_REPRICE: ${reason}`
      : setupOnly
        ? `ROOM_SETUP_CHANGE: ${reason}`
        : `ROOM_CHANGE: ${reason}`;
  if (stage === Stage.S7) {
    await backflowRoomChangeToS2(prisma, input.entryId, actor, {
      reason: reasonForTrace,
      fromStage: stage,
      hooks: async (tx) => {
        if (isExtension) {
          // Stay extension (2026-08-21): nobody moves today. The stay's checkout moves to the new
          // date (the silent quote and the re-freeze read it from the entry); every assignment
          // row that ended on the old checkout runs on when its room continues; a new room from
          // the old checkout gets a bare row [old checkout → new checkout], hydrated from the
          // silent quote below. H2/H3 for the current rooms stand; the move day mints the new
          // room's when the desk executes it.
          const ext = input.extension!;
          await tx.entry.update({ where: { id: input.entryId }, data: { checkOutDate: ctx.checkOut } });
          // Each room's extra nights, folded into runs of nights in a row (2026-11-28: night by night).
          // A row covers one run: the night audit bills a row on the nights it covers, so a room the
          // guest is out of on a night must have no row over that night.
          const nightsOfRoom = new Map<string, string[]>();
          for (const n of ext.extraNights) {
            const d = String(n.date).slice(0, 10);
            const list = nightsOfRoom.get(n.roomId) ?? [];
            if (!list.includes(d)) list.push(d);
            nightsOfRoom.set(n.roomId, list);
          }
          const runsOf = (nights: string[]) => {
            const runs: string[][] = [];
            for (const d of [...nights].sort()) {
              const r = runs[runs.length - 1];
              if (r && new Date(Date.parse(`${r[r.length - 1]}T00:00:00.000Z`) + DAY_MS).toISOString().slice(0, 10) === d) r.push(d);
              else runs.push([d]);
            }
            return runs;
          };
          const dayAfter = (iso: string) => new Date(Date.parse(`${iso}T00:00:00.000Z`) + DAY_MS);
          const priorIso = ext.priorCheckOutDate.toISOString().slice(0, 10);
          /** Rooms whose first run of extra nights the row ending on the old checkout ran on to. */
          const ranOn = new Map<string, { rowId: string; start: Date; end: Date }>();
          for (const a of entry.roomAssignments) {
            const nights = nightsOfRoom.get(a.roomId);
            const aEnd = a.endDate ?? ext.priorCheckOutDate;
            const first = nights ? runsOf(nights)[0] : null;
            if (!first || first[0] !== priorIso || aEnd.getTime() !== ext.priorCheckOutDate.getTime() || ranOn.has(a.roomId)) {
              // A room the guest LEAVES on the old checkout (or comes back to only later). A row with no
              // end date means "to checkout" — and the checkout has just moved, so left open it would
              // follow it: the room would stay claimed over the extra nights (on the night another guest
              // holds it — the very reason for the move) and the night audit would bill it beside the
              // new room (2026-09-19). It stops where it did.
              if (a.endDate == null) {
                await tx.roomAssignment.update({ where: { id: a.id }, data: { endDate: ext.priorCheckOutDate } });
              }
              continue;
            }
            const end = dayAfter(first[first.length - 1]);
            await tx.roomAssignment.update({ where: { id: a.id }, data: { endDate: end } });
            ranOn.set(a.roomId, { rowId: a.id, start: a.startDate ?? stayCheckIn, end });
          }
          for (const [roomId, nights] of nightsOfRoom) {
            const runs = runsOf(nights);
            const move = extMoves.find((m) => m.toRoomId === roomId);
            const ran = ranOn.get(roomId);
            if (ran) {
              extRows.push({
                rowId: ran.rowId,
                roomId,
                nights: Math.round((ran.end.getTime() - ran.start.getTime()) / DAY_MS),
                startDate: ran.start,
                whole: runs.length === 1 && ran.end.getTime() === ctx.checkOut.getTime(),
              });
            }
            for (let i = ran ? 1 : 0; i < runs.length; i++) {
              const run = runs[i]!;
              const rowId = await allocateReadableId(tx, "ROOM_ASSIGNMENT" as const, now);
              const start = new Date(`${run[0]}T00:00:00.000Z`);
              await tx.roomAssignment.create({
                data: {
                  id: rowId,
                  entryId: input.entryId,
                  roomId,
                  assignedBy: actor.actorId,
                  deficientAtAssignment: targetById.get(roomId)?.isDeficient === true,
                  startDate: start,
                  endDate: dayAfter(run[run.length - 1]!),
                  notes: move
                    ? `Stay extension: moves from Room ${(extFromById.get(move.fromRoomId) ?? ctx.fromRoom).roomNumber} on ${run[0]}${whyColon}`
                    : `Stay extension: back in Room ${targetById.get(roomId)?.roomNumber ?? extFromById.get(roomId)?.roomNumber ?? ""} on ${run[0]}${whyColon}`,
                },
              });
              extRows.push({ rowId, roomId, nights: run.length, startDate: start, whole: false });
            }
            // A room that ran on and has another row too is frozen night window by night window.
            if (ran && runs.length > 1) {
              const r = extRows.find((x) => x.rowId === ran.rowId);
              if (r) r.whole = false;
            }
          }
          return;
        }
        if (isAddRooms) {
          // The new rooms are the guests' from tonight: occupied, a row each for the whole stay, and
          // the booking's party and room count grow (2026-11-26).
          const party = input.addRooms!.party;
          await tx.entry.update({
            where: { id: input.entryId },
            data: {
              adultCount: party.adultCount,
              childCount: party.childCount,
              childAges: party.childAges,
              guestCount: party.guestCount,
              numberOfRooms: substitutedDistinct.length,
            },
          });
          for (const room of addRoomRows) {
            await transitionRoomClaimState(tx, {
              roomId: room.id,
              toState: InventoryClaimState.OCCUPIED,
              actorId: actor.actorId,
              entryId: input.entryId,
              reason: "S7 room added to the stay",
              now,
            });
            const rowId = await allocateReadableId(tx, "ROOM_ASSIGNMENT" as const, now);
            addNewAssignmentIds.set(room.id, rowId);
            await tx.roomAssignment.create({
              data: {
                id: rowId,
                entryId: input.entryId,
                roomId: room.id,
                assignedBy: actor.actorId,
                deficientAtAssignment: room.isDeficient === true,
                startDate: ctx.today,
                endDate: stayCheckOut,
                notes: `Room added to the stay${whyColon}`,
              },
            });
          }
        }
        // Physical swap NOW — the guest moves tonight; the paperwork walk follows (SIG-S7 §264:
        // old room OCCUPIED → DEPARTED_DIRTY, new room OCCUPIED). A setup-only change moves
        // nobody: the room stays OCCUPIED and its H2/H3 stand.
        if (!setupOnly) {
          // A swap between two in-house guests: the partner already sleeps in this room, so it is
          // not left empty — it stays OCCUPIED for them (2026-10-12).
          if (!move?.fromRoomEnteredByPartner) {
            await transitionRoomClaimState(tx, {
              roomId: input.fromRoomId,
              toState: InventoryClaimState.DEPARTED_DIRTY,
              actorId: actor.actorId,
              entryId: input.entryId,
              reason: move ? `S7 room move ${move.moveId ?? ""}`.trim() : "S7 in-place room change",
              now,
            });
          }
          await transitionRoomClaimState(tx, {
            roomId: toRoomId,
            toState: InventoryClaimState.OCCUPIED,
            actorId: actor.actorId,
            entryId: input.entryId,
            reason: "S7 in-place room change",
            now,
          });
        }

        // Dated assignment split: the old room's row ends tonight (its frozen figures scaled to
        // the nights it actually covered, so `frozenSubtotal ÷ nights` stays the true per-night
        // rate), the new room's row runs tonight → checkout. Night audit already respects the
        // [startDate, endDate) window, so past nights stay billed on the old room and future
        // audits post to the new one. A setup-only change splits the SAME room's row the same
        // way — slept nights keep the old frozen figures, tonight onward is re-frozen from the
        // silent quote below — except when the row already starts tonight (a second change the
        // same day), where it is simply re-frozen in place.
        let reuseRowInPlace = false;
        // A package change is for every night of the stay, not from tonight: no record is split or
        // added here. The caller freezes every record again and puts right the nights already charged.
        if (isPackageChange) reuseRowInPlace = true;
        else if (fromAssignment) {
          const aStart = fromAssignment.startDate ?? stayCheckIn;
          const aEnd = fromAssignment.endDate ?? stayCheckOut;
          const totalNights = Math.max(1, Math.round((aEnd.getTime() - aStart.getTime()) / DAY_MS));
          const sleptNights = Math.max(0, Math.min(totalNights, Math.round((ctx.today.getTime() - aStart.getTime()) / DAY_MS)));
          if (setupOnly && sleptNights === 0) {
            reuseRowInPlace = true;
            newAssignmentIdForS7 = fromAssignment.id;
          } else {
            const scale = new Prisma.Decimal(sleptNights).div(totalNights);
            await tx.roomAssignment.update({
              where: { id: fromAssignment.id },
              data: {
                startDate: aStart,
                endDate: ctx.today,
                ...(fromAssignment.frozenSubtotal != null
                  ? { frozenSubtotal: new Prisma.Decimal(fromAssignment.frozenSubtotal.toString()).mul(scale) }
                  : {}),
                ...(fromAssignment.frozenTotal != null
                  ? { frozenTotal: new Prisma.Decimal(fromAssignment.frozenTotal.toString()).mul(scale) }
                  : {}),
              },
            });
          }
        }
        if (!reuseRowInPlace) {
          const newAssignmentId = await allocateReadableId(tx, "ROOM_ASSIGNMENT" as const, now);
          newAssignmentIdForS7 = newAssignmentId;
          await tx.roomAssignment.create({
            data: {
              id: newAssignmentId,
              entryId: input.entryId,
              roomId: toRoomId,
              assignedBy: actor.actorId,
              deficientAtAssignment: toRoom.isDeficient === true,
              startDate: ctx.today,
              endDate: stayCheckOut,
              // (Key stamps stay on the slept-nights row — the key service reads per ROOM across
              // every row, so the same-room split never reads as a second key.)
              notes: setupOnly
                ? `Setup change on Room ${ctx.fromRoom.roomNumber} from tonight${whyColon}`
                : `Room change from ${ctx.fromRoom.roomNumber}${whyColon}`,
            },
          });
        }
        if (setupOnly) return;

        // Withdraw the OLD room's H2/H3 (SIG-S7 §169/§601) — fresh ones are minted for the new
        // room on the compressed return. Matched by assignment FK, falling back to the room
        // number recorded on the checklist for pre-FK rows.
        const handoffs = await tx.handoffRecord.findMany({
          where: {
            entryId: input.entryId,
            handoffType: { in: [HandoffType.H2, HandoffType.H3] },
            state: { in: [HandoffState.CREATED, HandoffState.ACCEPTED, HandoffState.ESCALATED, HandoffState.REJECTED, HandoffState.FULFILLED] },
          },
        });
        const oldRoomHandoffs = handoffs.filter((h) => {
          if (fromAssignment && h.roomAssignmentId === fromAssignment.id) return true;
          const content = readHandoffChecklistContent(h.checklistContent);
          return content?.roomNumber === ctx.fromRoom.roomNumber;
        });
        if (oldRoomHandoffs.length > 0) {
          const ids = oldRoomHandoffs.map((h) => h.id);
          await tx.handoffRecord.updateMany({
            where: { id: { in: ids } },
            data: { state: HandoffState.CANCELLED, cancelledAt: now, cancelledBy: actor.actorId, cancelledReason: "ROOM_CHANGE" },
          });
          await tx.timerRecord.updateMany({
            where: { entityType: "HandoffRecord", entityId: { in: ids }, status: "SCHEDULED" },
            data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actor.actorId, cancelledReason: "ROOM_CHANGE" },
          });
        }
      },
    });
  } else {
    // At Set up the proforma is the live bill and prints the stay it was made for, so the walk
    // replaces it like the renegotiation route does (2026-09-25): a never-rendered version is
    // frozen first (2026-08-02 ruling — a superseded paper keeps the figures that were on the
    // table), the pending ones are superseded in the re-entry, and the new pass mints its own on
    // arrival back at Set up. From Reserve on it is replaced on arrival at Set up too (2026-10-29,
    // `ensureProformaOfThisPassTx`) — every way back freezes it first.
    if (stage === Stage.S3) {
      const { freezeUnrenderedProformasForEntry } = await import("./invoice-pdf-service.js");
      await freezeUnrenderedProformasForEntry(prisma, input.entryId, actor.actorId).catch(() => {});
    }
    await backflowRoomChangeToS2(prisma, input.entryId, actor, {
      reason: reasonForTrace,
      fromStage: stage,
      // A date move also stops the nightly reminders of the old nights; Arrival registers the new ones.
      cancelTimerCodes: [
        "NO_SHOW_CUTOFF_W5",
        "ROOM_READINESS_SLA_W23",
        "PRE_ARRIVAL_COUNTDOWN_W4",
        ...(isDateShift ? ["NIGHT_AUDIT_STAY_NIGHT_W37"] : []),
      ],
      hooks: async (tx) => {
        if (stage === Stage.S3) await supersedePendingInvoicesTx(tx, input.entryId, actor.actorId);
        if (isSplitOff) {
          // The rooms and their guests leave the booking (2026-10-14): the party and the room count
          // the booking keeps, and the bed plan without the rooms that left (they take theirs along).
          const party = input.splitOff!.party;
          const plan = ((entry as { bedPlan?: unknown }).bedPlan ?? null) as Record<string, string> | null;
          await tx.entry.update({
            where: { id: input.entryId },
            data: {
              adultCount: party.adultCount,
              childCount: party.childCount,
              childAges: party.childAges,
              guestCount: party.guestCount,
              numberOfRooms: substitutedDistinct.length,
              ...(plan
                ? { bedPlan: Object.fromEntries(Object.entries(plan).filter(([id]) => !splitSet.has(id))) as Prisma.InputJsonValue }
                : {}),
            },
          });
        }
        if (isDateShift) {
          // The stay's dates move — the silent quote, the hold and the re-freeze read them from
          // the entry. The booking's own hold time cannot run past the new arrival day.
          const override = (entry as { holdExpiresAtOverride?: Date | null }).holdExpiresAtOverride ?? null;
          const arrivalDayEnd = new Date(ctx.checkIn.getTime() + DAY_MS_SHIFT);
          await tx.entry.update({
            where: { id: input.entryId },
            data: {
              checkInDate: ctx.checkIn,
              checkOutDate: ctx.checkOut,
              ...(override && override.getTime() > arrivalDayEnd.getTime() ? { holdExpiresAtOverride: null } : {}),
            },
          });
        }
        await releasePreOccupancyForReEntryTx(tx, { entryId: input.entryId, actor, inquiryId: entry.inquiryId, stage });
      },
    });
  }

  // From here on the re-entry has committed — every failure resolves as a partial outcome.

  // The asked-for bed setups are physical registry facts for the rooms the guest is moving
  // into — record them now the change is real (best-effort: the walk continues either way,
  // and the desk bed-type dropdown remains the retry path). The service traces prior → new.
  const appliedBedTypes: Array<{ roomId: string; roomNumber: string; bedType: string }> = [];
  for (const [roomId, bedType] of requestedBedTypes) {
    const room = targetById.get(roomId)!;
    let applied = bedType;
    if (bedType !== ((room as { bedType?: string | null }).bedType ?? null)) {
      try {
        const updated = await setRoomBedType(prisma, roomId, actor, { bedType, entryId: input.entryId });
        applied = updated.bedType ?? bedType;
      } catch {
        /* reported as requested — the dropdown is the retry path */
      }
    }
    appliedBedTypes.push({ roomId, roomNumber: room.roomNumber, bedType: applied });
  }
  const appliedBedType = appliedBedTypes.find((b) => b.roomId === toRoomId)?.bedType ?? null;

  const newSegmentNumber = Number(entry.segmentNumber ?? 1) + 1;
  // Papers the walk generates and holds for the desk (2026-10-12) — filled as they are made; the
  // array rides on every outcome, a stopped walk's included.
  const heldDocuments: RoomChangeOutcome["heldDocuments"] = [];
  const heldReason: HeldDocumentReason = isAddRooms
    ? "ROOM_ADDED"
    : isSplitOff
    ? "ROOM_SPLIT"
    : isDateShift
    ? "DATE_MOVE"
    : move
    ? "ROOM_MOVE"
    : isExtension
      ? "STAY_EXTENSION"
      : repairSeating
        ? "SEATING_REPAIR"
        : isPackageChange
          ? "PACKAGE_CHANGE"
          : hasReprice
          ? "REPRICE"
          : setupOnly
            ? "SETUP_CHANGE"
            : "ROOM_CHANGE";

  // The bed the booking planned for the room it is leaving follows it to the new room, when that
  // room can be made up that way (best-effort; the plan's own default covers a room it can't).
  if (!setupOnly && !isExtension && (distinctTargets.length > 0 || dateRoomMap.size > 0)) {
    try {
      const plan = ((entry as { bedPlan?: unknown }).bedPlan ?? null) as Record<string, string> | null;
      // A date move's block carries each room's planned bed to the room it lands in, all at once
      // (read off the plan as it was, so a room landing in another of the block's rooms takes the
      // right one).
      const pairs: Array<[string, string]> = isDateShift ? [...dateRoomMap] : distinctTargets.map((id) => [input.fromRoomId, id]);
      const next = { ...(plan ?? {}) };
      let changed = false;
      for (const [from, to] of pairs) {
        const planned = plan?.[from];
        if (!planned) continue;
        const room = targetById.get(to);
        if (!room) continue;
        const allowed = effectiveAllowedBedTypes(room.allowedBedTypes, room.roomType?.allowedBedTypes);
        if (allowed.includes(planned as RoomBedType)) {
          next[to] = planned;
          changed = true;
        }
      }
      if (changed) await prisma.entry.update({ where: { id: input.entryId }, data: { bedPlan: next as Prisma.InputJsonValue } });
    } catch {
      /* the bed plan re-derives from the ask for any room it does not name */
    }
  }

  const outcomeBase = {
    entryId: input.entryId,
    originStage: String(stage),
    newSegmentNumber,
    fromRoom: { roomId: ctx.fromRoom.id, roomNumber: ctx.fromRoom.roomNumber, roomTypeName: ctx.fromRoom.roomType?.name ?? null },
    toRoom: { roomId: toRoom.id, roomNumber: toRoom.roomNumber, roomTypeName: toRoom.roomType?.name ?? null },
    toRooms: [...nightsByTarget.entries()].map(([roomId, nights]) => {
      const room = targetById.get(roomId)!;
      return { roomId, roomNumber: room.roomNumber, roomTypeName: room.roomType?.name ?? null, nights };
    }),
    keptNights: keptFromNights,
    setupOnly,
    repriced: hasReprice,
    commercialTermsChanged: commercialChanged,
    sameType,
    substitutionNights: ctx.substitutionNights,
    appliedBedType,
    appliedBedTypes,
    seating: seatingOutcome,
    extension: input.extension
      ? {
          requestId: input.extension.requestId,
          priorCheckOutDate: input.extension.priorCheckOutDate.toISOString().slice(0, 10),
          newCheckOutDate: input.extension.newCheckOutDate.toISOString().slice(0, 10),
          extraNights: input.extension.extraNights.map((n) => ({ date: String(n.date).slice(0, 10), roomId: n.roomId })),
        }
      : null,
    dateShift: dateShiftOutcome(null),
    splitOff: isSplitOff ? { roomIds: [...splitSet], roomNumbers: splitRoomNumbers, party: input.splitOff!.party, toLabel: input.splitOff!.toLabel } : null,
      addedRooms: isAddRooms ? { roomIds: [...addSet], roomNumbers: addRoomNumbers, party: input.addRooms!.party } : null,
    heldDocuments,
  };

  let quotationId: string | null = null;
  let newTotal: number | null = null;
  let currency: string | null = (priorTerms?.currency as string | undefined) ?? null;

  const freshVersion = async () => {
    const row = await prisma.entry.findUniqueOrThrow({ where: { id: input.entryId }, select: { version: true } });
    return row.version;
  };
  const blockedOutcome = async (atStep: string, e: unknown): Promise<RoomChangeOutcome> => {
    const err = e as { body?: { blockingCondition?: string }; message?: string };
    const entryNow = await prisma.entry.findUnique({ where: { id: input.entryId }, select: { currentStage: true } });
    return {
      ...outcomeBase,
      pricing: { priorTotal, newTotal, delta: priorTotal != null && newTotal != null ? Number((newTotal - priorTotal).toFixed(2)) : null, currency },
      quotationId,
      walk: {
        returnedToOrigin: false,
        reachedStage: String(entryNow?.currentStage ?? "S2"),
        blocked: { atStep, code: err?.body?.blockingCondition ?? null, message: err?.message ?? "The walk could not continue" },
      },
    };
  };

  // ── 2. Substituted configuration, sealed on the new segment ────────────────────────────────
  try {
    const newSegment = await prisma.segment.findFirst({
      where: { entryId: input.entryId },
      orderBy: { segmentNumber: "desc" },
    });
    if (!newSegment) throw new ValidationError("The change could not start — reload the page and try again");
    const priorCriteria = (ctx.sealedConfig?.searchCriteria ?? {}) as Record<string, unknown>;
    await prisma.availabilityConfiguration.create({
      data: {
        entryId: input.entryId,
        segmentId: newSegment.id,
        searchCriteria: {
          ...priorCriteria,
          checkInDate: isDateShift ? stayCheckIn.toISOString() : priorCriteria.checkInDate ?? stayCheckIn.toISOString(),
          checkOutDate: isDateShift ? stayCheckOut.toISOString() : priorCriteria.checkOutDate ?? stayCheckOut.toISOString(),
          ...(isDateShift
            ? {
                dateShift: {
                  priorCheckInDate: ctx.priorCheckIn.toISOString().slice(0, 10),
                  priorCheckOutDate: ctx.priorCheckOut.toISOString().slice(0, 10),
                  shiftDays: ctx.shiftDays,
                  priceMode: input.dateShift!.priceMode,
                  priceModes: input.dateShift!.priceModes ?? null,
                  reason: why,
                },
                ...(roomChangeMarker ? { roomChange: { ...roomChangeMarker, reason: why } } : {}),
              }
            : {}),
          ...(isDateShift ? {} : isExtension
            ? { stayExtension: { requestId: input.extension!.requestId, newCheckOutDate: ctx.checkOut.toISOString(), reason: why }, ...(roomChangeMarker ? { roomChange: { ...roomChangeMarker, reason: why } } : {}) }
            : isSplitOff
              ? { splitOff: { roomIds: [...splitSet], to: input.splitOff!.toLabel, reason: why } }
            : setupOnly
              ? { setupChange: { roomId: input.fromRoomId, adjustments: input.adjustments ?? null, reason: why, ...(repairSeating ? { seatingRepair: true } : {}) } }
              : { roomChange: { fromRoomId: input.fromRoomId, toRoomId, toRoomIds: distinctTargets, reason: why, ...(move?.moveId ? { moveId: move.moveId } : {}) } }),
          recalledFromSegmentNumber: currentSegment.segmentNumber,
        } as Prisma.InputJsonValue,
        resultSet: (ctx.sealedConfig?.resultSet ?? {}) as Prisma.InputJsonValue,
        optionSelected: substitutedOption as unknown as Prisma.InputJsonValue,
        sealedAt: now,
        createdBy: actor.actorId,
      },
    });
  } catch (e) {
    return blockedOutcome("SUBSTITUTE_CONFIGURATION", e);
  }

  // ── 3. Silent quotation — the new segment's priced basis; nothing goes to the guest ────────
  try {
    const draft: QuotationDraftInput = {
      notes: isSplitOff
        ? `Room ${targetsLabel}${whyParen}`
        : isDateShift
        ? `Stay moved: ${targetsLabel}${whyParen}`
        : isExtension
        ? `Stay extended to ${ctx.checkOut.toISOString().slice(0, 10)}${whyParen}`
        : repairSeating
        ? `Guest seating restored${whyParen}`
        : setupOnly
          ? `Setup change on Room ${ctx.fromRoom.roomNumber}${whyParen}`
          : move
            ? `Room move${move.moveId ? ` ${move.moveId}` : ""}: ${ctx.fromRoom.roomNumber} → ${targetsLabel}${move.partnerLabel ? ` (switched with ${move.partnerLabel})` : ""}${whyParen}`
            : `Room change: ${ctx.fromRoom.roomNumber} → ${targetsLabel}${whyParen}`,
      ...(newCompositions ? { roomCompositions: newCompositions } : {}),
      ...(priorDiscount ? { requestedDiscount: priorDiscount } : {}),
      actorLevel: effectiveLevel,
    };
    const created = await createQuotation(prisma, input.entryId, actor.actorId, draft);
    quotationId = created.id;
    newTotal = created.totalAmount != null ? Number(created.totalAmount) : null;
    currency = created.currency ?? currency;
  } catch (e) {
    return blockedOutcome("SILENT_QUOTE", e);
  }
  // The seating repair is an audit fact: WHO ended up where was decided by the system, not
  // typed by anyone — say so on the trail (best-effort, never blocks the walk).
  if (seatingReport?.changed) {
    await prisma.traceEvent
      .create({
        data: {
          eventType: "ENTRY.ROOM_CHANGE_PARTY_SEATING_REPAIRED",
          actorId: actor.actorId,
          actorLevel: actor.actorLevel,
          entityType: "Entry",
          entityId: input.entryId,
          operation: "UPDATE",
          timestamp: new Date(),
          stageContext: Stage.S2,
          inquiryId: entry.inquiryId,
          entryId: input.entryId,
          payload: {
            entryId: input.entryId,
            quotationId,
            fromRoomId: input.fromRoomId,
            toRoomIds: distinctTargets,
            setupOnly,
            repairRequested: repairSeating,
            basisSource: basis.source,
            actions: seatingReport.actions,
            unresolved: seatingReport.unresolved,
            lines: seatingReport.lines,
          } as Prisma.InputJsonValue,
          createdBy: actor.actorId,
        },
      })
      .catch(() => {});
  }

  // The desk's pinned advance and the guest's payment plan carry across this pass (2026-10-12) —
  // the walk does not reopen the money question. Before the move to Set up, so a proforma the new
  // pass mints prints the carried figure. Best-effort and said on the trail when it fails.
  try {
    await carryAdvancePinsAcrossNewPass(prisma, {
      entryId: input.entryId,
      priorSegmentStartedAt: currentSegment.startedAt,
      actor,
      cause: heldReason,
    });
  } catch (e) {
    await prisma.traceEvent
      .create({
        data: {
          eventType: "ADVANCE_PAYMENT.CARRY_FAILED",
          actorId: actor.actorId,
          actorLevel: actor.actorLevel,
          entityType: "Entry",
          entityId: input.entryId,
          operation: "ALERT",
          timestamp: new Date(),
          stageContext: Stage.S2,
          entryId: input.entryId,
          payload: { entryId: input.entryId, error: (e as Error)?.message ?? String(e) },
          createdBy: actor.actorId,
        },
      })
      .catch(() => {});
  }

  // S7: the new room's assignment row was created bare inside the re-entry (the quote didn't
  // exist yet) — hydrate its composition from the silent quote now, so night audit posts the
  // NEW room's remaining nights at the figures the new segment actually priced.
  if (stage === Stage.S7 && newAssignmentIdForS7) {
    try {
      // Setup-only: the quotation prices the room for the WHOLE stay (slept nights pinned to the
      // old setup via overrides); this row covers tonight → checkout, so it freezes exactly that
      // window — the night audit's `frozenSubtotal ÷ nights` then IS tonight's true rate.
      // Extension with a new room: that row covers the extra nights only.
      const fields = await hydrateRoomAssignmentComposition(
        prisma,
        input.entryId,
        toRoomId,
        isExtension
          ? { nights: ctx.substitutionNights.length, startDate: input.extension!.priorCheckOutDate }
          : setupOnly
            ? { nights: ctx.substitutionNights.length, startDate: ctx.today }
            : undefined,
      );
      if (fields) {
        const rowId = newAssignmentIdForS7;
        await prisma.$transaction(async (tx) => {
          // A row re-frozen IN PLACE (setup-only, same-day second change) may already carry
          // per-night rows; (assignment, date) is unique, so clear them before the nested create.
          if (setupOnly) await tx.roomNightMealPlan.deleteMany({ where: { roomAssignmentId: rowId } });
          await tx.roomAssignment.update({ where: { id: rowId }, data: fields as Prisma.RoomAssignmentUpdateInput });
        });
      }
    } catch {
      // Non-fatal — night audit falls back to reservation.frozenRate for this room.
    }
  }

  // Rooms added on the check-in day (2026-11-26): each new row freezes the quotation's figures for the
  // whole stay; the booking's other rows are frozen again in place too — nothing is slept yet, and a
  // discount shared over more rooms moves each room's share.
  if (stage === Stage.S7 && isAddRooms) {
    const rows = await prisma.roomAssignment.findMany({
      where: { entryId: input.entryId, OR: [{ endDate: null }, { endDate: { gt: ctx.today } }] },
      select: { id: true, roomId: true, startDate: true },
    });
    for (const row of rows) {
      if (row.id === newAssignmentIdForS7) continue; // the anchor room, frozen above
      if (row.startDate && row.startDate.getTime() > ctx.today.getTime()) continue;
      try {
        const fields = await hydrateRoomAssignmentComposition(prisma, input.entryId, row.roomId);
        if (!fields) continue;
        await prisma.$transaction(async (tx) => {
          await tx.roomNightMealPlan.deleteMany({ where: { roomAssignmentId: row.id } });
          await tx.roomAssignment.update({ where: { id: row.id }, data: fields as Prisma.RoomAssignmentUpdateInput });
        });
      } catch {
        // Non-fatal — the night audit falls back to the reservation's rate for this room.
      }
    }
  }

  // Extension: every row the walk made or ran on is frozen from the silent quote (2026-11-28, night by
  // night). A room's only row, run on to the new checkout, takes the room's own figures in the quotation
  // (as before — the rate is unchanged, so already-posted nights reconcile); any other row takes its own
  // window, so `frozenSubtotal ÷ nights` is the night's true rate on each.
  if (isExtension) {
    for (const r of extRows) {
      try {
        const fields = await hydrateRoomAssignmentComposition(
          prisma,
          input.entryId,
          r.roomId,
          r.whole ? undefined : { nights: r.nights, startDate: r.startDate },
        );
        if (!fields) continue;
        await prisma.$transaction(async (tx) => {
          await tx.roomNightMealPlan.deleteMany({ where: { roomAssignmentId: r.rowId } });
          await tx.roomAssignment.update({ where: { id: r.rowId }, data: fields as Prisma.RoomAssignmentUpdateInput });
        });
      } catch {
        // Non-fatal — night audit falls back to the row's prior figures / reservation.frozenRate.
      }
    }
  }

  // ── 4. S2 → S3 ──────────────────────────────────────────────────────────────────────────────
  try {
    await progressS2ToS3(prisma, input.entryId, actor.actorId, await freshVersion());
  } catch (e) {
    return blockedOutcome("S2_TO_S3", e);
  }

  // ── 5. The hold on the substituted selection ────────────────────────────────────────────────
  try {
    // Anchor = the room claimed on the most nights (mirrors the desk's preferredHoldRoomId).
    const nightsPerRoom = new Map<string, number>();
    for (const n of substitutedPicture) for (const id of n.roomIds) nightsPerRoom.set(id, (nightsPerRoom.get(id) ?? 0) + 1);
    const anchorRoomId = [...nightsPerRoom.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? toRoomId;

    if (stage === Stage.S7) {
      // In-house: the rooms are OCCUPIED — releasing/re-pinning claim flags would corrupt live
      // occupancy, so the hold ROW is refreshed in place (new segment, substituted breakdown,
      // PLACED so the S4 re-freeze can confirm it). No W3 TTL: the freeze follows in-process.
      const anchorRoom = await prisma.room.findUnique({ where: { id: anchorRoomId }, select: { roomTypeId: true } });
      const perNightBreakdown = (substitutedOption as { perNight?: unknown }).perNight ?? null;
      const newSegment = await prisma.segment.findFirst({ where: { entryId: input.entryId }, orderBy: { segmentNumber: "desc" } });
      await prisma.committedHold.upsert({
        where: { entryId: input.entryId },
        create: {
          entryId: input.entryId,
          segmentId: newSegment!.id,
          roomId: anchorRoomId,
          roomTypeId: anchorRoom?.roomTypeId ?? toRoom.roomTypeId,
          state: "PLACED",
          placedAt: now,
          placedBy: actor.actorId,
          commercialJustification: `Room change: ${reason}`,
          ttlSeconds: 900,
          expiresAt: new Date(Date.now() + 900_000),
          ...(perNightBreakdown ? { perNightBreakdown: perNightBreakdown as Prisma.InputJsonValue } : {}),
        },
        update: {
          segmentId: newSegment!.id,
          roomId: anchorRoomId,
          roomTypeId: anchorRoom?.roomTypeId ?? toRoom.roomTypeId,
          state: "PLACED",
          placedAt: now,
          placedBy: actor.actorId,
          commercialJustification: `Room change: ${reason}`,
          ttlSeconds: 900,
          expiresAt: new Date(Date.now() + 900_000),
          ...(perNightBreakdown ? { perNightBreakdown: perNightBreakdown as Prisma.InputJsonValue } : {}),
        },
      });
      await prisma.traceEvent.create({
        data: {
          eventType: "COMMITTED_HOLD.REFRESHED_FOR_ROOM_CHANGE",
          actorId: actor.actorId,
          actorLevel: actor.actorLevel,
          entityType: "CommittedHold",
          entityId: input.entryId,
          operation: "UPDATE",
          timestamp: new Date(),
          stageContext: Stage.S3,
          inquiryId: entry.inquiryId,
          entryId: input.entryId,
          payload: { entryId: input.entryId, fromRoomId: input.fromRoomId, toRoomId, toRoomIds: distinctTargets, reason: why },
          createdBy: actor.actorId,
        },
      }).catch(() => {});
    } else {
      await s3HoldService.placeCommittedHold(prisma, input.entryId, actor, {
        roomId: anchorRoomId,
        commercialJustification: `Room change: ${reason}`,
        trigger: "ROOM_CHANGE",
        // From Set up the hold the walk released was running to a set moment — the new one runs
        // to the same moment, so moving a room never lengthens how long the rooms are held.
        expiresAtCarry: stage === Stage.S3 ? (entry.committedHold?.expiresAt ?? null) : null,
      });
    }
  } catch (e) {
    return blockedOutcome("HOLD_PLACEMENT", e);
  }

  // ── The pass's own proforma, held for the desk (2026-10-29: at every step, not only Set up —
  // the walk made it on reaching Set up, the earlier pass's bill replaced) ───────────────────────
  {
    try {
      const newSegment = await prisma.segment.findFirst({
        where: { entryId: input.entryId },
        orderBy: { segmentNumber: "desc" },
        select: { startedAt: true },
      });
      const proforma = entry.folio
        ? await prisma.invoice.findFirst({
            where: {
              folioId: entry.folio.id,
              invoiceType: "PROFORMA",
              state: { not: "SUPERSEDED" },
              ...(newSegment ? { createdAt: { gte: newSegment.startedAt } } : {}),
            },
            orderBy: { createdAt: "desc" },
            select: { id: true },
          })
        : null;
      if (proforma) {
        const held = await recordHeldDocument(prisma, {
          entryId: input.entryId,
          kind: "PROFORMA",
          documentId: proforma.id,
          reason: heldReason,
          heldBy: actor.actorId,
          heldByLevel: actor.actorLevel,
          roomMoveLegId: move?.legId ?? null,
          stage: Stage.S3,
        });
        heldDocuments.push({ id: held.id, kind: "PROFORMA", documentId: proforma.id });
      }
    } catch {
      /* the proforma stays on the Documents tab; only the prompt is lost */
    }
  }
  // ── Set up is home: the walk stops here ─────────────────────────────────────────────────────
  if (stage === Stage.S3) {
    const entryAtSetup = await prisma.entry.findUniqueOrThrow({ where: { id: input.entryId }, select: { currentStage: true } });
    return {
      ...outcomeBase,
      pricing: { priorTotal, newTotal, delta: priorTotal != null && newTotal != null ? Number((newTotal - priorTotal).toFixed(2)) : null, currency },
      quotationId,
      walk: { returnedToOrigin: String(entryAtSetup.currentStage) === String(stage), reachedStage: String(entryAtSetup.currentStage), blocked: null },
    };
  }

  // ── 6. Re-freeze (new Reservation row for the new segment) ─────────────────────────────────
  try {
    // Same-type: the terms are identical to what an authorized actor already confirmed, so the
    // prior confirmation's high-value authority carries (an L1's sanctioned swap must not
    // strand mid-walk on an unchanged figure). Cross-type re-tests — its value changed.
    const reconfirmed = await confirmReservation(prisma, input.entryId, actor.actorId, {
      version: await freshVersion(),
      // A kept price leaves the value unchanged too (2026-10-12), so the authority that confirmed
      // it carries exactly as on a same-type change.
      carryHighValueAuthority: isDateShift ? input.dateShift!.priceMode === "KEEP" : sameType || keptRoomRate != null,
      // No paper goes to the guest unless the desk chooses (2026-10-12): the voucher is made and
      // held, and the desk answers it afterwards.
      holdGuestEmail: true,
      // Same dates, same question already answered — only an extension re-asks it (asked above).
      // A room move's dated leg asked it itself, of the house after the move (moveContext).
      carryMultiBookingAcknowledgement: !isExtension && (!isDateShift || !!input.moveContext?.guestOverlapSettled),
      // The advance was settled at the first freeze (money or the FOM's credit); the walk does
      // not reopen it — the hold re-placement above skips the same gate for the same reason.
      carryAdvanceCondition: true,
    });
    try {
      const held = await recordHeldDocument(prisma, {
        entryId: input.entryId,
        kind: "CONFIRMATION_VOUCHER",
        documentId: reconfirmed.reservation.id,
        reason: heldReason,
        heldBy: actor.actorId,
        heldByLevel: actor.actorLevel,
        roomMoveLegId: move?.legId ?? null,
        stage: Stage.S4,
      });
      heldDocuments.push({ id: held.id, kind: "CONFIRMATION_VOUCHER", documentId: reconfirmed.reservation.id });
    } catch {
      /* the voucher stays on the Documents tab with Send again; only the prompt is lost */
    }
  } catch (e) {
    return blockedOutcome("RECONFIRMATION", e);
  }

  // The new voucher's answer IS the guest's room-change request — record it so the desk shows a
  // closed loop and the S4→S5 activation gate is satisfied. Best-effort: a hiccup here leaves
  // the answer capturable on the Confirm step as usual.
  try {
    const newSegmentStart = (await prisma.segment.findFirst({
      where: { entryId: input.entryId },
      orderBy: { segmentNumber: "desc" },
      select: { startedAt: true },
    }))?.startedAt;
    const voucherComm = await prisma.communicationRecord.findFirst({
      where: {
        entryId: input.entryId,
        commType: "CONFIRMATION_VOUCHER",
        direction: "OUTBOUND",
        sendStatus: "DISPATCHED",
        ...(newSegmentStart ? { createdAt: { gte: newSegmentStart } } : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    // From Arrival onward the guest answered the first voucher (Arrival is gated on it), so the
    // answer stands. A booking still at Reserve may never have answered: there the walk records
    // nothing on the guest's behalf, and the new voucher waits for a real answer (2026-10-12).
    const priorAnswered =
      stage !== Stage.S4 ||
      !!(await prisma.communicationRecord.findFirst({
        where: {
          entryId: input.entryId,
          commType: "CONFIRMATION_VOUCHER",
          direction: "OUTBOUND",
          acknowledgementStatus: "RECEIVED",
          ...(newSegmentStart ? { createdAt: { lt: newSegmentStart } } : {}),
        },
        select: { id: true },
      }));
    if (voucherComm && voucherComm.acknowledgementStatus !== "RECEIVED" && priorAnswered) {
      await recordCommunicationAcknowledgement(prisma, voucherComm.id, actor, {
        method: "VERBAL",
        verbatimNote: isSplitOff
          ? `Room ${targetsLabel} at the guest's request${whyColon}. The rest of the stay is unchanged, so the guest's answer to the earlier voucher stands.`
          : isDateShift
          ? ctx.trimmed
            ? `The stay was shortened (${datesLabel}) — the other nights went to bookings of their own at the guest's request${whyColon}. The guest keeps the price agreed for the nights kept.`
            : `The stay moved to other dates (${datesLabel}${dateRoomMap.size ? `, rooms ${datePairsLabel}` : ""})${whyColon}. ${
              [input.dateShift!.priceMode, ...Object.values(input.dateShift!.priceModes ?? {})].includes("NEW_DATES")
                ? `Priced at the new dates where chosen. The guest agreed: ${input.dateShift!.guestAgreedNote ?? "(no note)"}`
                : "The guest keeps the price agreed. The move itself is the guest's answer to the re-issued voucher."
            }`
          : move
          ? move.priceMode === "NEW_TYPE" && !sameType
            ? `Room moved by the hotel (${move.moveId ?? "room move"}${move.partnerLabel ? `, switched with ${move.partnerLabel}` : ""}): ${ctx.fromRoom.roomNumber} → ${targetsLabel}, re-priced at the new room type. The guest agreed: ${move.guestAgreedNote ?? "(no note)"}`
            : `Room moved by the hotel (${move.moveId ?? "room move"}${move.partnerLabel ? `, switched with ${move.partnerLabel}` : ""}): ${ctx.fromRoom.roomNumber} → ${targetsLabel}.${why ? ` ${why}.` : ""} The stay's terms are unchanged apart from the room, so the guest's answer to the earlier voucher stands.`
          : isExtension
          ? `Guest asked to extend the stay to ${ctx.checkOut.toISOString().slice(0, 10)}${whyColon}. The paid interim invoice and the request itself are the guest's answer to the re-issued voucher.`
          : repairSeating
          ? `Guest seating restored on the booking${whyParen} — no commercial change asked by the guest; the re-issued voucher restates the same stay.`
          : setupOnly
          ? `Guest asked for the setup change on Room ${ctx.fromRoom.roomNumber}${whyColon}. The change itself is the guest's answer to the re-issued voucher.`
          : `Guest requested the room change (${ctx.fromRoom.roomNumber} → ${targetsLabel})${whyColon}. The change itself is the guest's answer to the re-issued voucher.`,
      });
    }
  } catch {
    /* answer stays capturable on the Confirm step */
  }

  // ── 7. Back to the origin stage ─────────────────────────────────────────────────────────────
  // A date move from Arrival to a day beyond the arrival window stays at Reserve: Arrival opens on
  // its own (the countdown the re-reservation armed), and opening it now would start the arrival
  // checks weeks early.
  if (isDateShift && stage === Stage.S5) {
    const windowDays = Number(await requireActiveConfigValue<number>(prisma, "preArrival.windowDays").catch(() => 1)) || 1;
    const opensAt = new Date(ctx.checkIn.getTime() - windowDays * DAY_MS_SHIFT);
    if (opensAt.getTime() > Date.now()) {
      const entryNow = await prisma.entry.findUniqueOrThrow({ where: { id: input.entryId }, select: { currentStage: true } });
      return {
        ...outcomeBase,
        dateShift: dateShiftOutcome(opensAt.toISOString().slice(0, 10)),
        pricing: { priorTotal, newTotal, delta: priorTotal != null && newTotal != null ? Number((newTotal - priorTotal).toFixed(2)) : null, currency },
        quotationId,
        walk: { returnedToOrigin: false, reachedStage: String(entryNow.currentStage), blocked: null },
      };
    }
  }
  if (stage === Stage.S5 || stage === Stage.S6) {
    try {
      const engine = await getTimerEngine();
      const activation = await runPreArrivalWindowActivationWorker(prisma, engine, { entryId: input.entryId }, { skipTaskReset: true });
      if (activation.skipped) {
        throw new ValidationError(arrivalSkipWords(activation));
      }
    } catch (e) {
      return blockedOutcome("S4_TO_S5", e);
    }

    // Re-create the room-plan's assignment rows (deleted at re-entry) so S5's room block and the
    // S5→S6 gates read the substituted rooms.
    try {
      if (stage === Stage.S6 || hadAssignments) {
        const perNightCreated = await assignRoomsFromSealedPerNight(prisma, input.entryId, actor.actorId);
        if (perNightCreated.length === 0) {
          for (const roomId of substitutedDistinct) {
            const fields = await hydrateRoomAssignmentComposition(prisma, input.entryId, roomId);
            await prisma.roomAssignment.create({
              data: {
                id: await allocateReadableId(prisma, "ROOM_ASSIGNMENT" as const),
                entryId: input.entryId,
                roomId,
                assignedBy: actor.actorId,
                deficientAtAssignment: deficientById.get(roomId) === true,
                notes: `Recreated after room change (${ctx.fromRoom.roomNumber} → ${targetsLabel})`,
                ...((fields ?? {}) as Record<string, unknown>),
              } as Prisma.RoomAssignmentUncheckedCreateInput,
            });
          }
        }
      }
    } catch (e) {
      return blockedOutcome("REASSIGN_ROOMS", e);
    }

    if (stage === Stage.S6) {
      try {
        // H1 was fulfilled in the prior segment — the re-freeze minted a fresh one that would
        // otherwise demand the ceremony again mid-change (SIG-S6 §102: compressed re-entry).
        const h1 = await prisma.handoffRecord.findFirst({
          where: { entryId: input.entryId, handoffType: HandoffType.H1 },
          orderBy: { createdAt: "desc" },
        });
        if (h1 && h1.state !== HandoffState.FULFILLED) {
          await prisma.handoffRecord.update({
            where: { id: h1.id },
            data: {
              state: HandoffState.FULFILLED,
              acceptedAt: h1.acceptedAt ?? new Date(),
              acceptedBy: h1.acceptedBy ?? actor.actorId,
              fulfilledAt: new Date(),
              fulfilledBy: actor.actorId,
              isAutoFulfilled: true,
              fulfilmentEvidence: { autoFulfilled: "ROOM_CHANGE_REWALK", note: "H1 was fulfilled in the prior segment; carried across the room change." } as Prisma.InputJsonValue,
            },
          });
        }
        await progressStageS5ToS6(prisma, input.entryId, actor.actorId, await freshVersion(), true);
      } catch (e) {
        return blockedOutcome("S5_TO_S6", e);
      }
    }
  }

  if (stage === Stage.S7) {
    // Compressed return S4 → S7 (SIG-S6 §102 / SIG-S7 §42: "returns to S7 in the new segment
    // with the new room assignment applied … the stay continues"). The arrival ceremony is not
    // re-run mid-stay: the guest is in-house, the folio is LIVE, night-audit clocks never
    // stopped. Fresh H2/H3 are minted for the new room (the old room's were withdrawn at
    // re-entry), and the W4 countdown armed by the re-confirmation is cancelled.
    try {
      const jumpNow = new Date();
      // The new room's housekeeping and kitchen handoffs carry the same acceptance window
      // check-in gives them, and the same W25 clock (armed below, after the commit) — minted
      // bare, nobody was chased when housekeeping never picked up the moved guest's room
      // (2026-09-19). Best-effort: a missing window leaves the handoff undated, as before.
      const ackWindows = ((await requireActiveConfigValue<Record<string, number> | undefined>(prisma, "acknowledgement.windowPerType").catch(
        () => undefined,
      )) ?? {}) as Record<string, number>;
      const windowSeconds = (k: "h2" | "h3") => {
        const v = Number(ackWindows[k] ?? ackWindows[k.toUpperCase()] ?? ackWindows[k === "h2" ? "handoffH2" : "handoffH3"]);
        return Number.isFinite(v) && v > 0 ? v : null;
      };
      const slaFor = (k: "h2" | "h3") => {
        const sec = windowSeconds(k);
        return sec ? new Date(jumpNow.getTime() + sec * 1000) : null;
      };
      const mintedHandoffIds: string[] = [];
      await prisma.$transaction(async (tx) => {
        const s4Dwell = await tx.stageDwellRecord.findFirst({
          where: { entryId: input.entryId, stage: Stage.S4, exitedAt: null },
          orderBy: { enteredAt: "desc" },
        });
        if (s4Dwell) {
          await tx.stageDwellRecord.update({
            where: { id: s4Dwell.id },
            data: { exitedAt: jumpNow, dwellSeconds: Math.max(0, Math.floor((jumpNow.getTime() - s4Dwell.enteredAt.getTime()) / 1000)) },
          });
        }
        await tx.stageDwellRecord.create({
          data: { entryId: input.entryId, stage: Stage.S7, enteredAt: jumpNow, lastActiveAt: jumpNow, mode: "ACTIVE" } as never,
        });
        await tx.entry.update({
          where: { id: input.entryId },
          data: { currentStage: Stage.S7, version: { increment: 1 }, updatedAt: jumpNow },
        });
        // Fresh H2 (housekeeping) + H3 (F&B) for the NEW room — same shape check-in mints. A
        // setup-only change keeps the room and its standing H2/H3; nothing is re-minted. An
        // extension keeps the rooms too — a new room's H2/H3 are minted on its move day.
        if (!setupOnly && !isExtension) {
        // Fresh H2 (housekeeping) + H3 (F&B) for the NEW room — same shape check-in mints.
        const h2Id = await allocateReadableId(tx, "HANDOFF" as const, jumpNow);
        await tx.handoffRecord.create({
          data: {
            id: h2Id,
            entryId: input.entryId,
            roomAssignmentId: newAssignmentIdForS7,
            handoffType: HandoffType.H2,
            state: HandoffState.CREATED,
            fromRole: "FRONT_DESK",
            fromActorId: actor.actorId,
            toRole: "HOUSEKEEPING",
            checklistContent: {
              roomNumber: toRoom.roomNumber,
              guestProfileId: entry.guestProfileId,
              reason: "ROOM_CHANGE",
              fromRoomNumber: ctx.fromRoom.roomNumber,
            } as Prisma.InputJsonValue,
            slaDeadlineAt: slaFor("h2"),
            createdBy: actor.actorId,
            stageContext: Stage.S7,
          },
        });
        mintedHandoffIds.push(h2Id);
        const h3Id = await allocateReadableId(tx, "HANDOFF" as const, jumpNow);
        await tx.handoffRecord.create({
          data: {
            id: h3Id,
            entryId: input.entryId,
            roomAssignmentId: newAssignmentIdForS7,
            handoffType: HandoffType.H3,
            state: HandoffState.CREATED,
            fromRole: "FRONT_DESK",
            fromActorId: actor.actorId,
            toRole: "F_AND_B",
            checklistContent: {
              roomNumber: toRoom.roomNumber,
              guestProfileId: entry.guestProfileId,
              reason: "ROOM_CHANGE",
              fromRoomNumber: ctx.fromRoom.roomNumber,
            } as Prisma.InputJsonValue,
            slaDeadlineAt: slaFor("h3"),
            createdBy: actor.actorId,
            stageContext: Stage.S7,
          },
        });
        mintedHandoffIds.push(h3Id);
        }
        // Rooms added (2026-11-26): housekeeping and the kitchen are told of each new room.
        if (isAddRooms) {
          for (const room of addRoomRows) {
            for (const [type, toRole, k] of [[HandoffType.H2, "HOUSEKEEPING", "h2"], [HandoffType.H3, "F_AND_B", "h3"]] as const) {
              const hid = await allocateReadableId(tx, "HANDOFF" as const, jumpNow);
              await tx.handoffRecord.create({
                data: {
                  id: hid,
                  entryId: input.entryId,
                  roomAssignmentId: addNewAssignmentIds.get(room.id) ?? null,
                  handoffType: type,
                  state: HandoffState.CREATED,
                  fromRole: "FRONT_DESK",
                  fromActorId: actor.actorId,
                  toRole,
                  checklistContent: { roomNumber: room.roomNumber, guestProfileId: entry.guestProfileId, reason: "ROOM_ADDED" } as Prisma.InputJsonValue,
                  slaDeadlineAt: slaFor(k),
                  createdBy: actor.actorId,
                  stageContext: Stage.S7,
                },
              });
              mintedHandoffIds.push(hid);
            }
          }
        }

        await tx.traceEvent.create({
          data: {
            eventType: "ENTRY.ROOM_CHANGE_COMPRESSED_RETURN_S4_TO_S7",
            actorId: actor.actorId,
            actorLevel: actor.actorLevel,
            entityType: "Entry",
            entityId: input.entryId,
            operation: "TRANSITION",
            timestamp: jumpNow,
            stageContext: Stage.S4,
            inquiryId: entry.inquiryId,
            entryId: input.entryId,
            payload: {
              entryId: input.entryId,
              fromRoomId: input.fromRoomId,
              toRoomId,
              setupOnly,
              reason: why,
              compressedPer: "SIG-S6 §102 / SIG-S7 §42",
            },
            createdBy: actor.actorId,
          },
        });
      });

      // The acceptance clocks for the new room's handoffs — check-in's shape (best-effort).
      if (mintedHandoffIds.length > 0) {
        try {
          const engine = await getTimerEngine();
          const minted = await prisma.handoffRecord.findMany({ where: { id: { in: mintedHandoffIds } }, select: { id: true, slaDeadlineAt: true } });
          for (const h of minted) {
            if (!h.slaDeadlineAt) continue;
            const jobId = await engine.schedule("H2_H3_ACCEPTANCE_W25", { handoffId: h.id }, { startAfter: h.slaDeadlineAt });
            await prisma.timerRecord.create({
              data: {
                entryId: input.entryId,
                entityType: "HandoffRecord",
                entityId: h.id,
                timerType: "H2_H3_ACCEPTANCE_W25",
                timerCode: "H2_H3_ACCEPTANCE_W25",
                stageContext: Stage.S7,
                firesAt: h.slaDeadlineAt,
                dueAt: h.slaDeadlineAt,
                status: "SCHEDULED",
                payload: { handoffId: h.id, entryId: input.entryId },
                pgBossJobId: jobId,
                createdBy: "SYSTEM",
              },
            });
          }
        } catch {
          /* a clock that could not be armed never fails the move */
        }
      }
      // The re-confirmation armed a W4 pre-arrival countdown that is meaningless in-house.
      await cancelEntryTimersByCode(prisma, {
        entryId: input.entryId,
        timerCodes: ["PRE_ARRIVAL_COUNTDOWN_W4"],
        cancelledBy: actor.actorId,
        cancelledReason: "ROOM_CHANGE_COMPRESSED_RETURN",
      }).catch(() => {});
    } catch (e) {
      return blockedOutcome("COMPRESSED_RETURN_S7", e);
    }
  }

  const entryNow = await prisma.entry.findUniqueOrThrow({ where: { id: input.entryId }, select: { currentStage: true } });
  return {
    ...outcomeBase,
    pricing: {
      priorTotal,
      newTotal,
      delta: priorTotal != null && newTotal != null ? Number((newTotal - priorTotal).toFixed(2)) : null,
      currency,
    },
    quotationId,
    walk: {
      returnedToOrigin: String(entryNow.currentStage) === String(stage),
      reachedStage: String(entryNow.currentStage),
      blocked: null,
    },
  };
}

/**
 * The nights a room change of `fromRoomId` would move — the walk's own reading (in-house from
 * tonight, otherwise every night the room holds the booking). A room move reads it to plan its
 * legs before any walk runs (2026-10-12). Throws exactly as the walk would on a booking it cannot
 * change.
 */
export async function roomChangeNights(prisma: PrismaClient, entryId: string, fromRoomId: string): Promise<string[]> {
  const ctx = await loadRoomChangeContext(prisma, entryId, fromRoomId);
  return ctx.substitutionNights;
}

/**
 * The governed room-change walk, then ONE line for History that says what happened (2026-10-13,
 * operator: "in the entry's history it doesn't give proper info on what has happened, like changed
 * room 201 to 302 with time and the things that happened along with it"). `ENTRY.ROOM_CHANGED`
 * carries the rooms by number with their nights, the reason, the new pass, the quotation it
 * re-priced on, the reservation and its voucher number, the papers held for the desk, the price
 * before and after, and where the walk ended — for a change from the booking, a room move from the
 * chart, a setup change, a seating repair or a stay extension alike. A dry run writes nothing.
 */
/**
 * Before the guest is in: what a walk back through Negotiation lets go of, inside the re-entry's
 * transaction — the hold and every claim flag (a new pass places its own commitments, the
 * 2026-08-02 ruling), and Arrival's room rows, which are planning state, not history (the sealed
 * pass's configuration and the trail keep the story; stale rows would leak the OLD room into the
 * check-in and night-audit room lists). Shared by the room-change walk and the in-place change of
 * the stay (booking-change-service, 2026-10-29).
 */
export async function releasePreOccupancyForReEntryTx(
  tx: Prisma.TransactionClient,
  input: { entryId: string; actor: Actor; inquiryId: string | null; stage: Stage },
) {
  await s3HoldService.releaseCommittedHoldForRoomChange(
    tx,
    input.entryId,
    input.actor,
    "ROOM_CHANGE",
    input.inquiryId,
    "COMMITTED_HOLD.RELEASED_ON_ROOM_CHANGE",
    input.stage,
  );
  await tx.roomNightMealPlan.deleteMany({ where: { roomAssignment: { entryId: input.entryId } } });
  await tx.handoffRecord.updateMany({
    where: { entryId: input.entryId, roomAssignmentId: { not: null } },
    data: { roomAssignmentId: null },
  });
  await tx.roomAssignment.deleteMany({ where: { entryId: input.entryId } });
}

export async function changeRoomToNewSegment(
  ...args: Parameters<typeof changeRoomToNewSegmentInner>
): ReturnType<typeof changeRoomToNewSegmentInner> {
  const input = args[2];
  {
    const { refuseInHouseApartmentChange } = await import("./apartment-booking-service.js");
    await refuseInHouseApartmentChange(args[0], input.entryId, input.extension ? "Extending the stay" : "Changing the room or its setup");
  }
  const { readBedsBefore, carryBedsToNewRooms } = await import("./entry-bed-plan-service.js");
  const bedsBefore = input.dryRun ? null : await readBedsBefore(args[0], input.entryId);
  const out = await changeRoomToNewSegmentInner(...args);
  if (!out.dryRun) await traceRoomChangeSummary(args[0], args[1], args[2], out).catch(() => {});
  // The guest's bed goes with them to the new room (2026-10-29) — the desk's choice or their ask.
  if (bedsBefore && !out.dryRun) {
    const pairs: Array<[string, string]> = [];
    if (input.toRoomId) pairs.push([input.fromRoomId, input.toRoomId]);
    for (const n of input.perNight ?? []) if (n.roomId !== input.fromRoomId) pairs.push([input.fromRoomId, n.roomId]);
    for (const [from, to] of Object.entries(input.dateShift?.roomMap ?? {})) pairs.push([from, to]);
    for (const m of input.extension?.moves ?? []) if (!pairs.some(([, to]) => to === m.toRoomId)) pairs.push([m.fromRoomId, m.toRoomId]);
    await carryBedsToNewRooms(args[0], input.entryId, bedsBefore, pairs);
  }
  // A change made from tonight while the guest is in house: tonight's lines already on the bill are
  // put right at once (2026-10-29 — tonight is posted at check-in, before the hotel's run).
  // A package change puts right every night already charged, tonight included, itself (package-change-service).
  if (!out.dryRun && out.originStage === "S7" && !input.extension && !input.packageChange) {
    const { reconcileTonightBestEffort } = await import("../application/s7-night-audit-service.js");
    await reconcileTonightBestEffort(args[0], {
      entryId: input.entryId,
      actorId: args[1].actorId,
      actorLevel: args[1].actorLevel,
      reason: out.addedRooms
        ? `Room${out.addedRooms.roomNumbers.length > 1 ? "s" : ""} ${out.addedRooms.roomNumbers.join(", ")} added tonight — tonight is charged for ${out.addedRooms.roomNumbers.length > 1 ? "them" : "it"}`
        : out.setupOnly
          ? "Changed tonight — tonight is charged as the room is now set up"
          : "Room changed tonight — tonight is charged on the room the guest sleeps in",
    });
  }
  return out;
}

async function traceRoomChangeSummary(
  prisma: PrismaClient,
  actor: Actor,
  input: Parameters<typeof changeRoomToNewSegmentInner>[2],
  out: RoomChangeOutcome,
) {
  const entry = await prisma.entry.findUnique({
    where: { id: out.entryId },
    select: { inquiryId: true, currentStage: true, currentReservationId: true, reservation: { select: { id: true, confirmationVoucherNumber: true } } },
  });
  if (!entry) return;
  const heldReservationIds = out.heldDocuments.filter((h) => h.kind === "CONFIRMATION_VOUCHER").map((h) => h.documentId);
  const vouchers = new Map(
    (
      await prisma.reservation.findMany({ where: { id: { in: heldReservationIds } }, select: { id: true, confirmationVoucherNumber: true } })
    ).map((r) => [r.id, r.confirmationVoucherNumber]),
  );
  const pc = (input as { packageChange?: { fromName: string; toName: string } | null }).packageChange ?? null;
  const kind = pc ? "PACKAGE" : out.addedRooms ? "ADD" : out.splitOff ? "SPLIT" : out.dateShift ? "DATES" : out.extension ? "EXTENSION" : out.setupOnly ? "SETUP" : "ROOM";
  await prisma.traceEvent.create({
    data: {
      eventType: "ENTRY.ROOM_CHANGED",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel as never,
      entityType: "Entry",
      entityId: out.entryId,
      operation: "UPDATE",
      timestamp: new Date(),
      stageContext: entry.currentStage,
      inquiryId: entry.inquiryId,
      entryId: out.entryId,
      payload: {
        kind,
        ...(pc ? { packages: { from: pc.fromName, to: pc.toName } } : {}),
        reason: (input as { reason?: string }).reason ?? null,
        moveId: (input as { moveContext?: { moveId?: string | null } }).moveContext?.moveId ?? null,
        originStage: out.originStage,
        fromRoom: { roomNumber: out.fromRoom.roomNumber, roomTypeName: out.fromRoom.roomTypeName },
        toRooms: out.toRooms.map((r) => ({ roomNumber: r.roomNumber, roomTypeName: r.roomTypeName, nights: r.nights })),
        keptNights: out.keptNights,
        sameType: out.sameType,
        repriced: out.repriced,
        newSegmentNumber: out.newSegmentNumber,
        quotationId: out.quotationId,
        reservationId: entry.reservation?.id ?? null,
        voucherNumber: entry.reservation?.confirmationVoucherNumber ?? null,
        heldPapers: out.heldDocuments.map((h) => ({
          kind: h.kind,
          documentId: h.documentId,
          number: h.kind === "CONFIRMATION_VOUCHER" ? vouchers.get(h.documentId) ?? h.documentId : h.documentId,
        })),
        pricing: out.pricing,
        extension: out.extension,
        dates: out.dateShift ?? null,
        split: out.splitOff ?? null,
        added: out.addedRooms ?? null,
        reachedStage: out.walk.reachedStage,
        returnedToOrigin: out.walk.returnedToOrigin,
        blocked: out.walk.blocked,
      } as never,
      createdBy: actor.actorId,
    },
  });
  // A date move also says, in the words History already has for it, that the stay's dates moved.
  if (out.dateShift) {
    const d = out.dateShift;
    const nights = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
    await prisma.traceEvent.create({
      data: {
        eventType: "ENTRY.STAY_DATES_CHANGED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel as never,
        entityType: "Entry",
        entityId: out.entryId,
        operation: "UPDATE",
        timestamp: new Date(),
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: out.entryId,
        payload: {
          from: { checkInDate: d.priorCheckInDate, checkOutDate: d.priorCheckOutDate, nights: nights(d.priorCheckInDate, d.priorCheckOutDate) },
          to: { checkInDate: d.newCheckInDate, checkOutDate: d.newCheckOutDate, nights: d.nights },
          shiftDays: d.shiftDays,
          priceMode: d.priceMode,
          priceModes: d.priceModes,
          rooms: d.rooms,
          reason: (input as { reason?: string }).reason ?? null,
          via: d.trimmed ? "NIGHT_MOVE" : "DATE_MOVE",
          trimmed: d.trimmed === true,
          arrivalOpensOn: d.arrivalOpensOn,
        } as never,
        createdBy: actor.actorId,
      },
    });
  }
}
