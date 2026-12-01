/**
 * Change the rooms and the party WITHOUT leaving Negotiation (2026-09-30, operator ruling).
 *
 * The problem it answers: a guest who drops two rooms and two people after the quote was
 * priced. The intake — adults, children and their ages, the room count, the bed-setup ask —
 * is written by `updateEntryIntakeFields`, which refuses anything past S1 ("use the
 * stage-specific amendment flow"); that flow was never built. So the only route was a
 * re-entry to Inquiry, which reads to the desk like starting the enquiry again.
 *
 * WHY THIS STAYS INSIDE THE PASS. A change after Reserve needs a new segment because
 * something permanent was stamped — the Reservation row, the confirmed hold, the frozen
 * terms — and those cannot be edited. At Negotiation NOTHING is stamped: no reservation, no
 * committed hold, no folio, no bill. What exists is availability configurations (already one
 * row per search, sealed individually) and quotation versions (already append-only, superseded
 * rather than rewritten). So this is an amendment INSIDE the current pass, not a re-entry, and
 * it deliberately does not seal a segment that holds nothing worth sealing.
 *
 * From Set up or Reserve the operator comes back through the existing re-entry — which seals
 * the pass and supersedes the standing paperwork — and then amends here. That is why there is
 * no S3 or S4 form of this act (operator, 2026-09-30: "even if they were in s3 or s4 they'll
 * have to come back to s2 to do the changes, that way the quotation and proforma invoice and
 * all can be superseded with new ones as they have to move from s2 to s3 to s4").
 *
 * IT IS NOT A NEW SPEC ITEM. `GUEST_COMPOSITION_CHANGE` has been a seeded ModeConfiguration
 * since the mode registry landed — "adds or removes guests from an entry ... routes through S2
 * (re-validate group threshold)", `stageRoute: ["S2", "S6"]`, with an auto-fulfilment condition
 * whose evaluator is already written. It had no consumer. This is that consumer, so
 * deactivating the mode on /admin/modes disables the feature exactly as it does every backflow.
 *
 * DATES TOO, SINCE 2026-10-12 (operator ruling, reversing the 2026-09-30 one that sent every
 * date change back to Inquiry: "make it so that the dates can be changed as well ... do it here,
 * but it should be well audited"). A date change moves the availability question, so it is only
 * taken TOGETHER with rooms picked from a search run for the new dates — the rooms are proved
 * against those nights before the booking's dates move, and a search for other dates is refused.
 * Everything else the old dates fed is dealt with here, in the open:
 *   - the pass's live quotations are retired (they priced the old nights — the same rule as a
 *     party or room change), and their validity clocks with them;
 *   - the provisional block is re-marked over the new nights, keeping its deadline;
 *   - the booking's own hold time (`holdExpiresAtOverride`) is cleared when it would now run past
 *     the day the guest arrives — the rule `setCommittedHoldExpiry` enforces when it is set;
 *   - guest requests dated inside the old stay but outside the new one are NAMED, not withdrawn
 *     (the guest may still want them; the desk decides);
 *   - another live booking of the same guest over the new nights is NAMED — the FOM's
 *     acknowledgement at Reserve (Policy 13) is still what decides it.
 * A night already on another stay of this enquiry is refused: that is the same stay twice.
 *
 * The audit: `ENTRY.STAY_DATES_CHANGED` (from / to, nights, reason, what was retired, cleared and
 * named), the dates in `ENTRY.NEGOTIATION_CONFIGURATION_AMENDED`'s before / after, the line in the
 * AmendmentEventRecord's summary, and `ENTRY.INTAKE_UPDATED` from the intake write itself.
 */
import { pushAskToApprovers } from "../../lib/web-push.js";
import { readApprovalRoles } from "../../lib/approval-roles.js";
import type { PrismaClient, Prisma as PrismaNS } from "@prisma/client";
import { QuotationState, Stage, EntryStatus } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { readOptionSelected } from "../../lib/option-selected-reader.js";
import { requireActiveMode } from "../../lib/mode-registry-runtime.js";
import { parkedByTripSwitch } from "./trip-switch-service.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import * as auditService from "../infrastructure/audit-service.js";
import {
  enforceEntryAtS2ForNegotiationAmendment,
  enforceNegotiationAmendmentAuthority,
} from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { createAmendmentEvent } from "../application/s7-amendment-service.js";
import { updateEntryIntakeFields } from "./s1-entry-service.js";
import { selectOption } from "./s1-availability-service.js";
import { hotelTodayUtc, listNightYmdsUtc, ymdUtc } from "../../lib/stay-dates.js";
import { carryBookingRooms, readBookingRooms, sealFromBookingRooms, sealHasBookingRooms, type BookingRoom } from "../../lib/booking-rooms.js";
import { describeGuestOverlap, findOverlappingBookingOfSameGuest } from "../../policies/04-duplicate-detection/p13-multi-booking-ack-required.js";
import { releaseSpeculativeHold, placeSpeculativeHold } from "./s2-hold-service.js";
import { retireSupersededReplyWaitsBestEffort } from "../../lib/reply-waits.js";
import { armNegotiationExpiryTx } from "../../lib/negotiation-expiry.js";

/** A person at a terminal — `ActorLevel` also carries SYSTEM, which never takes this act. */
export type NegotiationAmendmentActor = { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" };

export type NegotiationAmendmentInput = {
  /**
   * The stay's dates, "YYYY-MM-DD" (2026-10-12). Absent, or the same as now = unchanged. A change
   * needs `rooms` picked from a search for exactly these dates.
   */
  dates?: { checkInDate: string; checkOutDate: string };
  /** The stay's party — the fields the intake screen owns. */
  party?: {
    adultCount?: number;
    childCount?: number;
    childAges?: number[];
    numberOfRooms?: number;
    bedTypeRequest?: Record<string, number> | null;
  };
  /**
   * The new room plan, expressed exactly as the S1 save expresses it — the configuration the
   * fresh search produced, plus the picks. Absent = the rooms are unchanged.
   */
  rooms?: {
    configurationId: string;
    roomId?: string;
    roomIds?: string[];
    perNight?: Array<{ date: string; roomIds: string[] }>;
    deficientAcknowledgements?: unknown;
    /**
     * Rooms by type (2026-10-29, operator: "adopt the same style [as Inquiry's] in all stages"): how
     * many of each type each night, and any room the guest asked for. The system chooses the rooms —
     * one room for each guest's whole stay, the system's own until Arrival — and moves other
     * bookings' system-chosen rooms where that is what makes them fit.
     */
    byType?: { perNight: Array<{ date: string; types: Array<{ roomTypeId: string; count: number }> }>; fixedRoomIds?: string[] };
    /** INTERNAL ONLY — the booking rooms already placed (the in-place change); never on the HTTP body. */
    bookingRooms?: BookingRoom[];
  };
  /** Optional since 2026-11-04: the desk no longer asks why (the summary says what changed). */
  reason?: string;
  expectedVersion?: number;
};

/**
 * What the act did. `applied: false` means the operator could not take it themselves and it is
 * now WAITING — the outcome then carries `requestId` and nothing on the booking has moved.
 */
export type NegotiationAmendmentOutcome = {
  applied: boolean;
  requestId?: string;
  entryId: string;
  amendmentId: string | null;
  partyChanged: boolean;
  roomsChanged: boolean;
  datesChanged: boolean;
  /** The stay before and after, "YYYY-MM-DD" — the same when the dates did not move. */
  priorDates: { checkInDate: string | null; checkOutDate: string | null };
  newDates: { checkInDate: string | null; checkOutDate: string | null };
  /** The booking's own hold time that the new dates made impossible, and so was cleared. */
  holdTimeCleared: string | null;
  /** Requests dated inside the old stay that fall outside the new one — named, left as they are. */
  requestsOutsideStay: Array<{ id: string; kind: string; what: string; forDate: string }>;
  /** The guest's other live booking over the new nights, when there is one. */
  guestOverlap: string | null;
  priorRoomIds: string[];
  newRoomIds: string[];
  /** Every live quotation of this pass that the change made untrue, and the state it was in. */
  quotationsInvalidated: Array<{ id: string; referenceNumber: string; priorState: QuotationState }>;
  /** What happened to the provisional block, when one was standing. */
  hold:
    | { action: "REPLACED"; priorHoldId: string; holdId: string; expiresAt: string }
    | { action: "RELEASED"; priorHoldId: string; note: string }
    | null;
  summary: string;
};

/** The party fields, as one comparable shape — so "did anything actually change" is honest. */
function partyShape(e: {
  adultCount: number | null;
  childCount: number | null;
  childAges: number[];
  numberOfRooms: number | null;
  bedTypeRequest: PrismaNS.JsonValue | null;
}) {
  return JSON.stringify({
    a: e.adultCount ?? null,
    c: e.childCount ?? null,
    ages: [...(e.childAges ?? [])].sort((x, y) => x - y),
    rooms: e.numberOfRooms ?? null,
    beds: e.bedTypeRequest ?? null,
  });
}

/** "6 adults → 4 · 3 rooms → 1 (204, 305 dropped)" — the line the amendment record carries. */
function describeChange(
  before: { adults: number | null; children: number | null; rooms: number | null; roomIds: string[]; checkIn?: Date | null; checkOut?: Date | null; beds?: unknown },
  after: { adults: number | null; children: number | null; rooms: number | null; roomIds: string[]; checkIn?: Date | null; checkOut?: Date | null; beds?: unknown },
  roomNo: (id: string) => string,
  /**
   * Rooms by type (2026-10-29): the system's rooms are not named — the change reads by type
   * ("1 Standard Double → 1 Deluxe Double"), and a room moved within its type is no change.
   */
  byType?: { typeOf: (id: string) => string },
): string {
  const parts: string[] = [];
  const day = (d: Date | null | undefined) => (d ? ymdUtc(d) : null);
  if (day(before.checkIn) !== day(after.checkIn) || day(before.checkOut) !== day(after.checkOut)) {
    parts.push(`stay ${stayWords(before.checkIn, before.checkOut)} → ${stayWords(after.checkIn, after.checkOut)}`);
  }
  if (before.adults !== after.adults) parts.push(`${before.adults ?? 0} adults → ${after.adults ?? 0}`);
  if (before.children !== after.children) parts.push(`${before.children ?? 0} children → ${after.children ?? 0}`);
  if (before.rooms !== after.rooms) parts.push(`${before.rooms ?? 0} rooms asked → ${after.rooms ?? 0}`);
  // The beds asked for (2026-11-13): a change of them alone read "no change".
  if (after.beds !== undefined && bedWords(before.beds) !== bedWords(after.beds)) {
    parts.push(`beds asked ${bedWords(before.beds) || "none"} → ${bedWords(after.beds) || "none"}`);
  }
  if (byType) {
    const words = (ids: string[]) => {
      const n = new Map<string, number>();
      for (const id of ids) n.set(byType.typeOf(id), (n.get(byType.typeOf(id)) ?? 0) + 1);
      return [...n.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([t, c]) => `${c} ${t}`).join(" and ");
    };
    const was = words(before.roomIds);
    const now = words(after.roomIds);
    if (was !== now) parts.push(`${was || "no rooms"} → ${now || "no rooms"}`);
    return parts.length > 0 ? parts.join(" · ") : "no change";
  }
  const dropped = before.roomIds.filter((id) => !after.roomIds.includes(id));
  const added = after.roomIds.filter((id) => !before.roomIds.includes(id));
  if (dropped.length > 0) parts.push(`dropped ${dropped.map(roomNo).join(", ")}`);
  if (added.length > 0) parts.push(`added ${added.map(roomNo).join(", ")}`);
  return parts.length > 0 ? parts.join(" · ") : "no change";
}

const BED_WORDS: Record<string, string> = { KING: "King", TWIN: "Twin", QUEEN: "Queen", SINGLE: "Single" };
/** "2 King + 1 Twin" — the beds asked for, in one order. */
function bedWords(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  return Object.entries(raw as Record<string, unknown>)
    .map(([k, v]) => [k.toUpperCase(), Math.trunc(Number(v))] as const)
    .filter(([, n]) => Number.isFinite(n) && n > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${n} ${BED_WORDS[k] ?? k}`)
    .join(" + ");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 24 * 60 * 60 * 1000;

/** "12 Oct – 15 Oct (3 nights)" — a span ends on the checkout morning. */
function stayWords(checkIn: Date | null | undefined, checkOut: Date | null | undefined): string {
  if (!checkIn || !checkOut) return "no dates";
  const w = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  const n = Math.round((checkOut.getTime() - checkIn.getTime()) / DAY_MS);
  return `${w(checkIn)} – ${w(checkOut)} (${n} night${n === 1 ? "" : "s"})`;
}

/** A stay date as the house stores it: the calendar day, at UTC midnight. */
function parseStayDay(value: string, what: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}/.test(value ?? "")) throw new ValidationError(`The ${what} could not be read — give it as a date.`);
  const d = new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new ValidationError(`The ${what} is not a real date.`);
  return d;
}

/**
 * The new stay, checked before anything is written. Null = the dates are not moving.
 *
 * The checks: a real span, starting today at the hotel or later, and sharing no night with
 * another live stay of the same enquiry (a return stay is the nights AFTER the guest comes back;
 * a shared night means the same stay twice).
 */
export async function checkNewDates(
  prisma: PrismaClient,
  entry: { id: string; inquiryId: string; checkInDate: Date | null; checkOutDate: Date | null },
  dates: NegotiationAmendmentInput["dates"],
): Promise<{ checkIn: Date; checkOut: Date } | null> {
  if (!dates) return null;
  const checkIn = parseStayDay(dates.checkInDate, "check-in date");
  const checkOut = parseStayDay(dates.checkOutDate, "check-out date");
  const same =
    !!entry.checkInDate &&
    !!entry.checkOutDate &&
    ymdUtc(entry.checkInDate) === ymdUtc(checkIn) &&
    ymdUtc(entry.checkOutDate) === ymdUtc(checkOut);
  if (same) return null;
  if (checkOut.getTime() <= checkIn.getTime()) {
    throw new ValidationError("The check-out has to be after the check-in.");
  }
  const today = hotelTodayUtc();
  if (checkIn.getTime() < today.getTime()) {
    throw new ValidationError(`The stay can start today at the hotel (${ymdUtc(today)}) or later — not before.`);
  }
  const siblings = await prisma.entry.findMany({
    where: { inquiryId: entry.inquiryId, id: { not: entry.id }, status: { notIn: ["CANCELLED", "EXPIRED"] } },
    select: { id: true, checkInDate: true, checkOutDate: true },
  });
  for (const s of siblings) {
    const sIn = s.checkInDate;
    const sOut = s.checkOutDate ?? (sIn ? new Date(sIn.getTime() + DAY_MS) : null);
    if (!sIn || !sOut) continue;
    if (sIn.getTime() < checkOut.getTime() && sOut.getTime() > checkIn.getTime()) {
      throw new ValidationError(
        `This enquiry already has a stay over some of those nights (${s.id} · ${stayWords(sIn, sOut)}) — pick dates that do not share a night with it.`,
      );
    }
  }
  return { checkIn, checkOut };
}

async function amendNegotiationConfigurationInner(
  prisma: PrismaClient,
  entryId: string,
  actor: NegotiationAmendmentActor,
  input: NegotiationAmendmentInput,
  /** Set only by `decideNegotiationAmendmentRequest` — an approval never re-queues itself. */
  opts?: { applyingRequestId?: string },
): Promise<NegotiationAmendmentOutcome> {
  const why = input?.reason?.trim() || null;
  if (!input.party && !input.rooms && !input.dates) {
    throw new ValidationError("Nothing has changed — change the dates, the guests or the rooms first");
  }

  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      segments: { orderBy: { segmentNumber: "desc" }, take: 1 },
      availabilityConfigs: { orderBy: { createdAt: "desc" }, take: 25 },
      speculativeHolds: { orderBy: { placedAt: "desc" }, take: 25 },
    },
  });
  if (!entry) throw new NotFoundError("Entry");

  // ---- gates, all before anything is written -------------------------------------
  // A stay parked only because the desk moved to another stay of its trip is still being worked:
  // the stays set up the same are changed from one page (2026-11-09). One a person parked stays shut.
  const parkedBySwitch = entry.status === "PARKED" && (await parkedByTripSwitch(prisma, entry.id));
  enforceEntryAtS2ForNegotiationAmendment({ currentStage: entry.currentStage, status: parkedBySwitch ? EntryStatus.ACTIVE : entry.status });
  if (input.expectedVersion != null && entry.version !== input.expectedVersion) {
    throw new ValidationError("This booking changed on another screen — reload it and try again.");
  }
  const segmentId = entry.segments[0]?.id ?? null;
  if (!segmentId) throw new ValidationError("This booking's record is incomplete — reload the page, and if it stays, tell an administrator");

  // The seeded mode is load-bearing: deactivating GUEST_COMPOSITION_CHANGE disables this act,
  // exactly as deactivating a mode disables its backflow.
  await requireActiveMode(prisma, "GUEST_COMPOSITION_CHANGE");

  /**
   * The dates, before the authority question — a span that cannot stand is refused at once, so a
   * waiting request never carries dates the FOM would only find out about on approval.
   */
  const newStay = await checkNewDates(prisma, entry, input.dates);
  const datesChanged = !!newStay;
  if (datesChanged && !input.rooms) {
    throw new ValidationError(
      "New dates need the rooms picked again for those nights — ask the house for the new dates, then pick the rooms.",
    );
  }
  const stayCheckIn = newStay?.checkIn ?? entry.checkInDate;
  const stayCheckOut = newStay?.checkOut ?? entry.checkOutDate;

  // The configuration named must belong to this booking, and to this pass — a sealed config of
  // an earlier segment is commercial history and is never re-sealed (the same rule
  // `recallConfiguration` enforces). And it must have been searched for the stay as it will
  // stand: a room free on other nights says nothing about these.
  if (input.rooms) {
    const cfg = await prisma.availabilityConfiguration.findUnique({ where: { id: input.rooms.configurationId } });
    if (!cfg || cfg.entryId !== entryId) throw new NotFoundError("AvailabilityConfiguration");
    if (cfg.segmentId && cfg.segmentId !== segmentId) {
      throw new ValidationError("That search belongs to an earlier pass — ask the house again before saving rooms.");
    }
    const sc = (cfg.searchCriteria ?? {}) as Record<string, unknown>;
    const scIn = typeof sc.checkInDate === "string" ? sc.checkInDate.slice(0, 10) : null;
    const scOut = typeof sc.checkOutDate === "string" ? sc.checkOutDate.slice(0, 10) : null;
    const wantIn = stayCheckIn ? ymdUtc(stayCheckIn) : null;
    const wantOut = stayCheckOut ? ymdUtc(stayCheckOut) : null;
    const searchedOther = scIn && scOut ? scIn !== wantIn || scOut !== wantOut : datesChanged;
    if (searchedOther) {
      throw new ValidationError(
        `Those rooms were found for ${scIn && scOut ? stayWords(new Date(`${scIn}T00:00:00Z`), new Date(`${scOut}T00:00:00Z`)) : "other dates"}, not for ${stayWords(stayCheckIn, stayCheckOut)} — ask the house for the new dates first.`,
      );
    }
  }

  /**
   * Rooms by type: the system chooses them now, against the house as it stands, and the change goes
   * on with the rooms it chose (2026-10-29). Placed, not picked: the plan is the check.
   */
  let byTypePlan: import("./quiet-rooms-service.js").SealByTypeAnswer | null = null;
  if (input.rooms?.byType && !input.rooms.bookingRooms) {
    if (!stayCheckIn || !stayCheckOut) throw new ValidationError("The booking has no stay dates yet");
    const { planRoomsByTypeForStay } = await import("./quiet-rooms-service.js");
    byTypePlan = await planRoomsByTypeForStay(prisma, entryId, {
      checkInDate: ymdUtc(stayCheckIn),
      checkOutDate: ymdUtc(stayCheckOut),
      numberOfRooms: input.party?.numberOfRooms ?? entry.numberOfRooms ?? 1,
      perNight: input.rooms.byType.perNight,
      fixedRoomIds: input.rooms.byType.fixedRoomIds,
    });
    if (!byTypePlan.fits) throw new ValidationError(byTypePlan.refusals.join(" · ") || "Those rooms do not fit the stay.");
    input = { ...input, rooms: { ...input.rooms, roomId: undefined, roomIds: undefined, perNight: byTypePlan.perNight } };
  }
  const placedRooms: BookingRoom[] | null = input.rooms?.bookingRooms ?? byTypePlan?.bookingRooms ?? null;

  /**
   * Prove the rooms hold for the stay AS IT WILL STAND before anything is written. The party and
   * the dates are written first (the per-night check reads the room count and the nights), and a
   * pick refused after that would leave the booking on new dates with rooms sealed for the old
   * ones — so the same `selectOption`, with nothing written, answers first. Rooms placed by type
   * were checked by their plan.
   */
  if (input.rooms && !placedRooms) {
    const { configurationId, byType: _byType, bookingRooms: _placed, ...picks } = input.rooms;
    await selectOption(prisma, configurationId, actor.actorId, picks, {
      validateOnly: true,
      stay: {
        checkInDate: stayCheckIn,
        checkOutDate: stayCheckOut,
        numberOfRooms: input.party?.numberOfRooms ?? entry.numberOfRooms,
      },
    });
  }

  /**
   * Authority follows what MOVED, not the stage (the p58 doctrine). Nothing sent and nothing
   * accepted is the same act as the first pick, one conversation later — L1. Once the guest
   * holds a paper this makes untrue, it is the FOM's call; once they have ACCEPTED it, the
   * terms they agreed to are being changed under them, so the change is flagged up to the FOM
   * or the GM rather than taken silently at the desk (operator, 2026-09-30).
   */
  const passQuotations = await prisma.quotation.findMany({
    where: { entryId, segmentId },
    orderBy: { createdAt: "desc" },
  });
  const live = passQuotations.filter(
    (q) => q.state === QuotationState.DRAFT || q.state === QuotationState.SENT || q.state === QuotationState.ACCEPTED,
  );
  /**
   * May this operator apply the change themselves, or must it wait for the FOM? The gate throws
   * the sentence the desk shows; here it is CAUGHT, because the operator's ruling was that an
   * L1 should be able to PREPARE the change and have it flagged up, not be sent away. Nothing
   * is written on the waiting path — the proposal is stored and the booking is untouched.
   */
  const quotationSent = live.some((q) => q.state === QuotationState.SENT);
  const quotationAccepted = live.some((q) => q.state === QuotationState.ACCEPTED);
  let mayApply = true;
  let whyNot: string | null = null;
  try {
    const who = await readApprovalRoles(prisma as never, "NEGOTIATION_CHANGE");
    enforceNegotiationAmendmentAuthority({
      actorLevel: actor.actorLevel,
      quotationSent,
      quotationAccepted,
      approvers: { may: who.levels.includes(actor.actorLevel), words: who.words },
    });
  } catch (e) {
    mayApply = false;
    whyNot = (e as Error).message;
  }
  // An approval re-runs this function as the approver, and the approver always may.
  if (!mayApply && !opts?.applyingRequestId) {
    return raiseNegotiationAmendmentRequest(prisma, entry, segmentId, actor, input, {
      priorRoomIds: readOptionSelected(
        (entry.availabilityConfigs.find((c) => c.sealedAt && c.optionSelected) ?? null)?.optionSelected,
      ).distinctRoomIds,
      whyNot: whyNot ?? "This change needs the FOM.",
      newStay,
    });
  }

  const sealedBefore = entry.availabilityConfigs.find((c) => c.sealedAt && c.optionSelected) ?? null;
  const priorRoomIds = readOptionSelected(sealedBefore?.optionSelected).distinctRoomIds;
  const before = {
    adults: entry.adultCount,
    children: entry.childCount,
    rooms: entry.numberOfRooms,
    roomIds: priorRoomIds,
    shape: partyShape(entry),
    checkIn: entry.checkInDate,
    checkOut: entry.checkOutDate,
    beds: entry.bedTypeRequest,
  };


  // ---- apply -----------------------------------------------------------------------
  // The party first: its validation (capacity, the hotel's ceiling, unaccompanied minors, the
  // adult-to-child ratio, the bed-setup ask against the room count in BOTH directions, and the
  // Policy 64 re-classification) all runs before its own transaction, so a refusal here writes
  // nothing at all.
  let partyChanged = false;
  if (input.party || newStay) {
    const updated = await updateEntryIntakeFields(
      prisma,
      entryId,
      actor.actorId,
      actor.actorLevel,
      {
        ...(input.party ?? {}),
        // The guest total follows the party (2026-10-19, found while building the combine): the
        // intake update writes guestCount only when it is sent, so a party changed here left the
        // booking reading its old total.
        ...(input.party && (input.party.adultCount != null || input.party.childCount != null || input.party.childAges != null)
          ? {
              guestCount:
                (input.party.adultCount ?? entry.adultCount ?? 0) +
                (input.party.childCount ?? input.party.childAges?.length ?? entry.childCount ?? 0),
            }
          : {}),
        ...(newStay ? { checkInDate: ymdUtc(newStay.checkIn), checkOutDate: ymdUtc(newStay.checkOut) } : {}),
      },
      { allowAtNegotiation: true },
    );
    partyChanged = partyShape(updated) !== before.shape;
  }

  let roomsChanged = false;
  let newRoomIds = priorRoomIds;
  if (input.rooms) {
    const { configurationId, byType: _byType, bookingRooms: _placed, ...picks } = input.rooms;
    // The rooms the system chose stay its choice when the desk leaves them ticked (2026-10-28); a
    // room the desk ticks anew is the desk's choice and fixed.
    let bookingRooms: ReturnType<typeof carryBookingRooms> = null;
    if (placedRooms) {
      // Picked by type: the other bookings' rooms it moves are moved first, then its own sealed.
      if (byTypePlan) {
        const { applyPlanMoves } = await import("./quiet-rooms-service.js");
        await applyPlanMoves(prisma, byTypePlan, actor, entryId);
      }
      bookingRooms = sealFromBookingRooms(placedRooms).bookingRooms;
    } else if (sealHasBookingRooms(sealedBefore?.optionSelected)) {
      const picture = picks.perNight
        ? picks.perNight.map((n) => ({ date: n.date.slice(0, 10), roomIds: n.roomIds }))
        : stayCheckIn && stayCheckOut
          ? listNightYmdsUtc(stayCheckIn, stayCheckOut).map((date) => ({ date, roomIds: picks.roomIds ?? (picks.roomId ? [picks.roomId] : []) }))
          : [];
      const ids = [...new Set(picture.flatMap((n) => n.roomIds))];
      const typeOf = new Map((await prisma.room.findMany({ where: { id: { in: ids } }, select: { id: true, roomTypeId: true } })).map((r) => [r.id, r.roomTypeId] as const));
      bookingRooms = carryBookingRooms(
        readBookingRooms(sealedBefore!.optionSelected, { checkIn: entry.checkInDate, checkOut: entry.checkOutDate }, (id) => typeOf.get(id)),
        picture,
        { roomTypeOf: (id) => typeOf.get(id) },
      );
    }
    const { readBedsBefore, carryBedsToNewRooms } = await import("./entry-bed-plan-service.js");
    const bedsBefore = await readBedsBefore(prisma, entryId);
    const sealed = await selectOption(
      prisma,
      configurationId,
      actor.actorId,
      picks,
      bookingRooms ? { bookingRooms, ...(placedRooms ? { skipAvailability: true } : {}) } : undefined,
    );
    // Each booking room keeps the bed it was to be made up as, in the room it now has (2026-10-29).
    if (bookingRooms && sealHasBookingRooms(sealedBefore?.optionSelected)) {
      const typeOfAny = () => "x";
      const old = readBookingRooms(sealedBefore!.optionSelected, { checkIn: entry.checkInDate, checkOut: entry.checkOutDate }, typeOfAny);
      const pairs: Array<[string, string]> = [];
      for (const br of bookingRooms) {
        const was = old.find((o) => o.key === br.key);
        if (!was) continue;
        for (const n of br.nights) {
          const before = was.nights.find((w) => w.date === n.date)?.roomId ?? was.nights[0]?.roomId;
          if (before && n.roomId && before !== n.roomId) pairs.push([before, n.roomId]);
        }
      }
      await carryBedsToNewRooms(prisma, entryId, bedsBefore, pairs);
    }
    newRoomIds = readOptionSelected(sealed!.optionSelected).distinctRoomIds;
    const sameSet =
      newRoomIds.length === priorRoomIds.length && newRoomIds.every((id) => priorRoomIds.includes(id));
    roomsChanged = !sameSet;
  }

  if (!partyChanged && !roomsChanged && !datesChanged) {
    throw new ValidationError("Nothing changed — the dates, the party and the rooms are as they were.");
  }

  // ---- consequences ----------------------------------------------------------------
  const rooms = await prisma.room.findMany({
    where: { id: { in: [...new Set([...priorRoomIds, ...newRoomIds])] } },
    select: { id: true, roomNumber: true, roomType: { select: { name: true } } },
  });
  const roomNo = (id: string) => rooms.find((r) => r.id === id)?.roomNumber ?? id.slice(0, 6);
  const typeNames = new Map(rooms.map((r) => [r.id, r.roomType?.name ?? "room"] as const));

  /**
   * A quotation priced a party and a room plan that no longer stand, so it is no longer an
   * offer — leaving it live would let the booking reach Set up on a quote for guests who are
   * not coming. Every live version of THIS pass is retired; earlier passes are untouched.
   *
   * A version whose PDF was never rendered is frozen first (the 2026-08-02 ruling: a retired
   * version must keep the figures that were on the table, not recompose today's).
   */
  const quotationsInvalidated: NegotiationAmendmentOutcome["quotationsInvalidated"] = [];
  if (live.length > 0) {
    const { generateOrLoadQuotationPdf } = await import("./quotation-pdf-service.js");
    for (const q of live) {
      if (!q.pdfStorageKey) {
        try {
          await generateOrLoadQuotationPdf(prisma, q.id, actor.actorId);
        } catch {
          /* best effort — a render failure must not block the amendment */
        }
      }
    }
    const engine = await getTimerEngine();
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      for (const q of live) {
        await tx.quotation.update({
          where: { id: q.id },
          data: { state: QuotationState.EXPIRED, expiredAt: now },
        });
        quotationsInvalidated.push({ id: q.id, referenceNumber: q.referenceNumber, priorState: q.state });
        await auditService.emit(tx as any, { actorId: actor.actorId, actorLevel: actor.actorLevel }, {
          eventType: "QUOTATION.RETIRED_BY_CONFIGURATION_CHANGE",
          entityType: "Quotation",
          entityId: q.id,
          operation: "UPDATE",
          timestamp: now,
          stageContext: Stage.S2,
          inquiryId: entry.inquiryId,
          entryId,
          payload: { priorState: q.state, reason: why, referenceNumber: q.referenceNumber },
          createdBy: actor.actorId,
        });
      }
      // The validity clock belongs to an offer that no longer exists.
      const timers = await tx.timerRecord.findMany({
        where: { entryId, timerType: "QUOTATION_VALIDITY_W15", status: "SCHEDULED" },
      });
      for (const t of timers) {
        if (t.pgBossJobId) await engine.cancel(t.pgBossJobId).catch(() => undefined);
        await tx.timerRecord.update({ where: { id: t.id }, data: { status: "CANCELLED", cancelledAt: now } });
      }
    });
  }

  /**
   * The provisional block snapshots the seal it was placed on, so a changed room set leaves it
   * describing rooms that are no longer the plan — one still marked and unsellable, another in
   * the plan and unmarked. It is therefore re-placed over the NEW set, and deliberately keeps
   * its ORIGINAL expiry: the house granted the marker until that moment, and re-anchoring it
   * would quietly block another guest's rooms for longer than was agreed (operator ruling,
   * 2026-09-30). If the re-placement is refused — someone else took a newly picked room, or the
   * room count now needs a level this operator does not hold — the release still stands and the
   * outcome says so, rather than leaving a marker that names the wrong rooms.
   */
  let hold: NegotiationAmendmentOutcome["hold"] = null;
  const activeHold = entry.speculativeHolds.find(
    (h) => h.segmentId === segmentId && (h.state === "PLACED" || h.state === "UPGRADED"),
  );
  // New nights are a new question for the marker too, even over the same rooms.
  if ((roomsChanged || datesChanged) && activeHold) {
    // The rooms are already re-sealed by this point, so nothing here may throw: a marker problem
    // must be REPORTED, not turned into a failure that hides a change which has happened.
    try {
      await releaseSpeculativeHold(prisma, entryId, activeHold.id, actor, {
        releaseReason: `${datesChanged ? "Dates" : "Rooms"} changed at Negotiation${why ? ` — ${why}` : ""}`,
        internalReMark: true,
      });
      const anchor = newRoomIds[0] ?? null;
      const secondsLeft = Math.floor((activeHold.expiresAt.getTime() - Date.now()) / 1000);
      if (anchor && secondsLeft > 0) {
        try {
          // `placeSpeculativeHold` returns the hold row itself.
          const placed = await placeSpeculativeHold(prisma, entryId, actor, {
            roomId: anchor,
            ttlSeconds: secondsLeft,
            commercialBasis: activeHold.notes ?? `Re-marked after a configuration change${why ? ` — ${why}` : ""}`,
            notes: datesChanged
              ? "Re-placed over the new nights; the original deadline stands."
              : "Re-placed over the new rooms; the original deadline stands.",
          });
          hold = {
            action: "REPLACED",
            priorHoldId: activeHold.id,
            holdId: placed.id,
            expiresAt: (placed.expiresAt ?? activeHold.expiresAt).toISOString(),
          };
        } catch (e) {
          hold = {
            action: "RELEASED",
            priorHoldId: activeHold.id,
            note: `The rooms could not be marked again — ${(e as Error).message}. Place the provisional block again when you are ready.`,
          };
        }
      } else {
        hold = {
          action: "RELEASED",
          priorHoldId: activeHold.id,
          note: secondsLeft > 0 ? "No room left to mark." : "The marker had already run out.",
        };
      }
    } catch (e) {
      hold = {
        action: "RELEASED",
        priorHoldId: activeHold.id,
        note: `The old marker could not be lifted — ${(e as Error).message}. Release it and mark the new rooms by hand.`,
      };
    }
  }

  /**
   * What else the old dates fed. The booking's own hold time is cleared when it would now run
   * past the day the guest arrives (the rule it was set under); requests dated inside the old stay
   * but outside the new one, and the guest's other booking over the new nights, are NAMED — the
   * desk decides about them, nothing is withdrawn on its behalf.
   */
  let holdTimeCleared: string | null = null;
  let requestsOutsideStay: NegotiationAmendmentOutcome["requestsOutsideStay"] = [];
  let guestOverlap: string | null = null;
  if (newStay) {
    const now = new Date();
    const override = entry.holdExpiresAtOverride;
    if (override && override.getTime() > newStay.checkIn.getTime() + DAY_MS) {
      holdTimeCleared = override.toISOString();
      await prisma.$transaction(async (tx) => {
        await tx.entry.update({
          where: { id: entryId },
          data: { holdExpiresAtOverride: null, holdExpiryOverrideSetBy: null, holdExpiryOverrideSetAt: null },
        });
        await auditService.emit(tx as any, { actorId: actor.actorId, actorLevel: actor.actorLevel }, {
          eventType: "COMMITTED_HOLD.EXPIRY_CLEARED",
          entityType: "Entry",
          entityId: entryId,
          operation: "UPDATE",
          timestamp: now,
          stageContext: Stage.S2,
          inquiryId: entry.inquiryId,
          entryId,
          payload: {
            cause: "STAY_DATES_CHANGED",
            prior: holdTimeCleared,
            newCheckInDate: ymdUtc(newStay.checkIn),
            note: "The booking's own hold time ran past the new arrival day — back to the house window.",
          },
          createdBy: actor.actorId,
        });
      });
    }

    if (before.checkIn && before.checkOut) {
      const dated = await prisma.guestRequest.findMany({
        where: {
          entryId,
          state: { in: ["ASKED", "ARRANGED"] as any },
          forDate: { gte: before.checkIn, lte: before.checkOut },
        },
        select: { id: true, kind: true, what: true, forDate: true },
      });
      requestsOutsideStay = dated
        .filter((r) => r.forDate && (r.forDate < newStay.checkIn || r.forDate > newStay.checkOut))
        .map((r) => ({ id: r.id, kind: r.kind, what: r.what, forDate: ymdUtc(r.forDate!) }));
    }

    try {
      const other = await findOverlappingBookingOfSameGuest(prisma, {
        entryId,
        guestProfileId: entry.guestProfileId,
        checkInDate: newStay.checkIn,
        checkOutDate: newStay.checkOut,
      });
      guestOverlap = other ? describeGuestOverlap(other) : null;
    } catch {
      /* a warning, never a gate — Reserve asks the question properly */
    }
  }

  // ---- the record ------------------------------------------------------------------
  const after = await prisma.entry.findUnique({ where: { id: entryId } });
  const summary = describeChange(
    { adults: before.adults, children: before.children, rooms: before.rooms, roomIds: priorRoomIds, checkIn: before.checkIn, checkOut: before.checkOut, beds: before.beds },
    {
      beds: after ? after.bedTypeRequest : before.beds,
      adults: after?.adultCount ?? before.adults,
      children: after?.childCount ?? before.children,
      rooms: after?.numberOfRooms ?? before.rooms,
      roomIds: newRoomIds,
      checkIn: after?.checkInDate ?? before.checkIn,
      checkOut: after?.checkOutDate ?? before.checkOut,
    },
    roomNo,
    placedRooms ? { typeOf: (id) => typeNames.get(id) ?? "room" } : undefined,
  );

  /**
   * `AmendmentEventRecord` is stage-agnostic, belongs to the pass, and already shows up in the
   * Segments drill-in — so the change has a home without a new table. PATH_1 is the plain
   * operator-initiated amendment path.
   */
  let amendmentId: string | null = null;
  try {
    const rec = await createAmendmentEvent(prisma, actor.actorId, {
      entryId,
      segmentId,
      amendmentPath: "PATH_1",
      amendmentType: "NEGOTIATION_CONFIGURATION_CHANGE",
      requestedBy: actor.actorId,
      authorisedBy: actor.actorId,
      authorityBasis: `GUEST_COMPOSITION_CHANGE · ${actor.actorLevel}`,
      reason: why ?? summary,
      newTermsSummary: summary,
      priorTermsRef: quotationsInvalidated[0]?.referenceNumber,
      stageAtAmendment: Stage.S2,
    });
    amendmentId = rec.id;
  } catch {
    /* the amendment record is evidence, not a gate — never fail the change over it */
  }

  await auditService.emit(prisma as any, { actorId: actor.actorId, actorLevel: actor.actorLevel }, {
    eventType: "ENTRY.NEGOTIATION_CONFIGURATION_AMENDED",
    entityType: "Entry",
    entityId: entryId,
    operation: "UPDATE",
    timestamp: new Date(),
    stageContext: Stage.S2,
    inquiryId: entry.inquiryId,
    entryId,
    payload: {
      reason: why,
      summary,
      partyChanged,
      roomsChanged,
      datesChanged,
      before: {
        checkInDate: before.checkIn ? ymdUtc(before.checkIn) : null,
        checkOutDate: before.checkOut ? ymdUtc(before.checkOut) : null,
        adults: before.adults,
        children: before.children,
        rooms: before.rooms,
        roomIds: priorRoomIds,
      },
      after: {
        checkInDate: after?.checkInDate ? ymdUtc(after.checkInDate) : null,
        checkOutDate: after?.checkOutDate ? ymdUtc(after.checkOutDate) : null,
        adults: after?.adultCount ?? null,
        children: after?.childCount ?? null,
        rooms: after?.numberOfRooms ?? null,
        roomIds: newRoomIds,
      },
      quotationsInvalidated: quotationsInvalidated.map((q) => q.referenceNumber),
      hold,
      amendmentId,
      ...(opts?.applyingRequestId ? { approvedRequestId: opts.applyingRequestId } : {}),
    },
    createdBy: actor.actorId,
  });

  /**
   * The dates have their own trace, so "when did this stay move, who moved it, and why" is one
   * query — not a search through every configuration change for a dates line.
   */
  if (newStay) {
    const nights = (a: Date | null, b: Date | null) => (a && b ? Math.round((b.getTime() - a.getTime()) / DAY_MS) : null);
    await auditService.emit(prisma as any, { actorId: actor.actorId, actorLevel: actor.actorLevel }, {
      eventType: "ENTRY.STAY_DATES_CHANGED",
      entityType: "Entry",
      entityId: entryId,
      operation: "UPDATE",
      timestamp: new Date(),
      stageContext: Stage.S2,
      inquiryId: entry.inquiryId,
      entryId,
      payload: {
        reason: why,
        via: "NEGOTIATION_AMENDMENT",
        from: {
          checkInDate: before.checkIn ? ymdUtc(before.checkIn) : null,
          checkOutDate: before.checkOut ? ymdUtc(before.checkOut) : null,
          nights: nights(before.checkIn, before.checkOut),
        },
        to: {
          checkInDate: ymdUtc(newStay.checkIn),
          checkOutDate: ymdUtc(newStay.checkOut),
          nights: nights(newStay.checkIn, newStay.checkOut),
        },
        roomsBefore: priorRoomIds.map(roomNo),
        roomsAfter: newRoomIds.map(roomNo),
        quotationsRetired: quotationsInvalidated.map((q) => q.referenceNumber),
        hold,
        holdTimeCleared,
        requestsOutsideStay,
        guestOverlap,
        amendmentId,
        ...(opts?.applyingRequestId ? { approvedRequestId: opts.applyingRequestId } : {}),
      },
      createdBy: actor.actorId,
    });
  }

  if (opts?.applyingRequestId) {
    await prisma.negotiationAmendmentRequest.update({
      where: { id: opts.applyingRequestId },
      data: { appliedAmendmentId: amendmentId },
    });
  }

  // The clock read the quote just retired, or the dates just moved (2026-11-05): back on the window.
  // Reported, not thrown: by now the change has happened.
  if (datesChanged || quotationsInvalidated.length > 0) {
    try {
      const engine = await getTimerEngine();
      await prisma.$transaction((tx) => armNegotiationExpiryTx(tx, engine, { entryId, actorId: actor.actorId }));
    } catch (e) {
      console.warn("[negotiation-amendment] the Negotiation clock was not moved", entryId, e);
    }
  }

  return {
    applied: true,
    entryId,
    amendmentId,
    partyChanged,
    roomsChanged,
    datesChanged,
    priorDates: {
      checkInDate: before.checkIn ? ymdUtc(before.checkIn) : null,
      checkOutDate: before.checkOut ? ymdUtc(before.checkOut) : null,
    },
    newDates: {
      checkInDate: after?.checkInDate ? ymdUtc(after.checkInDate) : null,
      checkOutDate: after?.checkOutDate ? ymdUtc(after.checkOutDate) : null,
    },
    holdTimeCleared,
    requestsOutsideStay,
    guestOverlap,
    priorRoomIds,
    newRoomIds,
    quotationsInvalidated,
    hold,
    summary,
  };
}

/* ==================================================================================
 * The waiting half — a change PREPARED by someone who may not apply it (2026-09-30).
 * ================================================================================== */

/**
 * Store the proposal and stop. Nothing on the booking moves: the rooms are not re-sealed, the
 * party is not written, no quotation is retired. Approval re-runs the whole act with every gate,
 * so a room taken in the meantime is refused THEN, with its real reason — which is exactly why
 * the proposal is stored rather than half-applied.
 */
async function raiseNegotiationAmendmentRequest(
  prisma: PrismaClient,
  entry: {
    id: string;
    inquiryId: string;
    adultCount: number | null;
    childCount: number | null;
    numberOfRooms: number | null;
    checkInDate: Date | null;
    checkOutDate: Date | null;
    bedTypeRequest?: unknown;
  },
  segmentId: string,
  actor: NegotiationAmendmentActor,
  input: NegotiationAmendmentInput,
  ctx: { priorRoomIds: string[]; whyNot: string; newStay: { checkIn: Date; checkOut: Date } | null },
): Promise<NegotiationAmendmentOutcome> {
  const open = await prisma.negotiationAmendmentRequest.findFirst({
    where: { entryId: entry.id, state: "REQUESTED" },
  });
  if (open) {
    throw new ValidationError(
      "A change is already waiting for the FOM on this booking — it has to be decided before another is raised.",
    );
  }

  /**
   * The summary is written HERE, from the numbers as they stand, because by the time the FOM
   * reads it the booking may have moved on; the approver should see what was asked for, and the
   * re-run is what checks whether it still holds.
   */
  const rooms = input.rooms
    ? await prisma.room.findMany({ where: { id: { in: proposedRoomIds(input.rooms) } }, select: { id: true, roomNumber: true } })
    : [];
  const priorRooms = await prisma.room.findMany({
    where: { id: { in: ctx.priorRoomIds } },
    select: { id: true, roomNumber: true },
  });
  const roomNo = (id: string) =>
    rooms.find((r) => r.id === id)?.roomNumber ?? priorRooms.find((r) => r.id === id)?.roomNumber ?? id.slice(0, 6);
  const summary = describeChange(
    {
      adults: entry.adultCount,
      children: entry.childCount,
      rooms: entry.numberOfRooms,
      roomIds: ctx.priorRoomIds,
      checkIn: entry.checkInDate,
      checkOut: entry.checkOutDate,
      beds: entry.bedTypeRequest,
    },
    {
      beds: input.party?.bedTypeRequest !== undefined ? input.party.bedTypeRequest : entry.bedTypeRequest,
      checkIn: ctx.newStay?.checkIn ?? entry.checkInDate,
      checkOut: ctx.newStay?.checkOut ?? entry.checkOutDate,
      adults: input.party?.adultCount ?? entry.adultCount,
      children: input.party?.childCount ?? entry.childCount,
      rooms: input.party?.numberOfRooms ?? entry.numberOfRooms,
      roomIds: input.rooms ? proposedRoomIds(input.rooms) : ctx.priorRoomIds,
    },
    roomNo,
  );

  const req = await prisma.negotiationAmendmentRequest.create({
    data: {
      entryId: entry.id,
      segmentId,
      proposal: input as unknown as PrismaNS.InputJsonValue,
      summary,
      reason: input.reason?.trim() || summary,
      requestedBy: actor.actorId,
    },
  });

  await auditService.emit(prisma as any, { actorId: actor.actorId, actorLevel: actor.actorLevel }, {
    eventType: "ENTRY.NEGOTIATION_AMENDMENT_REQUESTED",
    entityType: "Entry",
    entityId: entry.id,
    operation: "CREATE",
    timestamp: new Date(),
    stageContext: Stage.S2,
    inquiryId: entry.inquiryId,
    entryId: entry.id,
    payload: {
      requestId: req.id,
      summary,
      reason: input.reason?.trim() || null,
      because: ctx.whyNot,
      ...(ctx.newStay ? { proposedDates: { checkInDate: ymdUtc(ctx.newStay.checkIn), checkOutDate: ymdUtc(ctx.newStay.checkOut) } } : {}),
    },
    createdBy: actor.actorId,
  });

  // The approvers are told on their phones (2026-12-01).
  void pushAskToApprovers(prisma as never, { act: "NEGOTIATION_CHANGE", entryId: entry.id, message: input.reason?.trim() || summary, askedBy: actor.actorId });

  return {
    applied: false,
    requestId: req.id,
    entryId: entry.id,
    amendmentId: null,
    partyChanged: false,
    roomsChanged: false,
    datesChanged: false,
    priorDates: {
      checkInDate: entry.checkInDate ? ymdUtc(entry.checkInDate) : null,
      checkOutDate: entry.checkOutDate ? ymdUtc(entry.checkOutDate) : null,
    },
    newDates: {
      checkInDate: entry.checkInDate ? ymdUtc(entry.checkInDate) : null,
      checkOutDate: entry.checkOutDate ? ymdUtc(entry.checkOutDate) : null,
    },
    holdTimeCleared: null,
    requestsOutsideStay: [],
    guestOverlap: null,
    priorRoomIds: ctx.priorRoomIds,
    newRoomIds: ctx.priorRoomIds,
    quotationsInvalidated: [],
    hold: null,
    summary,
  };
}

/** The rooms a proposal names, in the three shapes the save accepts. */
function proposedRoomIds(rooms: NonNullable<NegotiationAmendmentInput["rooms"]>): string[] {
  if (rooms.perNight?.length) return [...new Set(rooms.perNight.flatMap((n) => n.roomIds))];
  if (rooms.roomIds?.length) return [...new Set(rooms.roomIds)];
  return rooms.roomId ? [rooms.roomId] : [];
}

/**
 * Approve (which APPLIES it), or turn it down. There is no approved-but-unapplied state: an
 * approval that did not take effect would be a promise the booking does not keep, and the whole
 * point of re-running the act is that its gates get the last word.
 */
export async function decideNegotiationAmendmentRequest(
  prisma: PrismaClient,
  entryId: string,
  requestId: string,
  actor: NegotiationAmendmentActor,
  input: { decision: "APPROVE" | "REJECT"; note?: string },
): Promise<{ state: string; outcome?: NegotiationAmendmentOutcome }> {
  const req = await prisma.negotiationAmendmentRequest.findUnique({ where: { id: requestId } });
  if (!req || req.entryId !== entryId) throw new NotFoundError("NegotiationAmendmentRequest");
  if (req.state !== "REQUESTED") {
    throw new ValidationError(`This change was already ${requestStateWord(req.state)} — there is nothing left to decide`);
  }
  if (input.decision === "REJECT" && !input.note?.trim()) {
    throw new ValidationError("Say why it is turned down — the desk sees the note.");
  }

  const entry = await prisma.entry.findUnique({ where: { id: entryId }, include: { segments: { orderBy: { segmentNumber: "desc" }, take: 1 } } });
  if (!entry) throw new NotFoundError("Entry");

  /**
   * A proposal describes the pass it was raised in. A re-entry opens a new one and the rooms it
   * names belong to sealed history, so the request is retired rather than applied to a booking
   * it no longer describes.
   */
  if ((entry.segments[0]?.id ?? null) !== req.segmentId) {
    await prisma.negotiationAmendmentRequest.update({
      where: { id: requestId },
      data: { state: "SUPERSEDED", decidedBy: actor.actorId, decidedAt: new Date(), decisionNote: "The booking started a new pass." },
    });
    throw new ValidationError("The booking has started a new pass since this was raised — ask for the change again.");
  }

  if (input.decision === "REJECT") {
    const updated = await prisma.negotiationAmendmentRequest.update({
      where: { id: requestId },
      data: { state: "REJECTED", decidedBy: actor.actorId, decidedAt: new Date(), decisionNote: input.note!.trim() },
    });
    await auditService.emit(prisma as any, { actorId: actor.actorId, actorLevel: actor.actorLevel }, {
      eventType: "ENTRY.NEGOTIATION_AMENDMENT_REJECTED",
      entityType: "Entry",
      entityId: entryId,
      operation: "UPDATE",
      timestamp: new Date(),
      stageContext: Stage.S2,
      inquiryId: entry.inquiryId,
      entryId,
      payload: { requestId, summary: req.summary, note: input.note!.trim() },
      createdBy: actor.actorId,
    });
    return { state: updated.state };
  }

  // Approving IS applying — every gate runs again, as the approver.
  const proposal = req.proposal as unknown as NegotiationAmendmentInput;
  const outcome = await amendNegotiationConfiguration(
    prisma,
    entryId,
    actor,
    { ...proposal, expectedVersion: undefined },
    { applyingRequestId: requestId },
  );
  const updated = await prisma.negotiationAmendmentRequest.update({
    where: { id: requestId },
    data: {
      state: "APPROVED",
      decidedBy: actor.actorId,
      decidedAt: new Date(),
      decisionNote: input.note?.trim() || null,
    },
  });
  await auditService.emit(prisma as any, { actorId: actor.actorId, actorLevel: actor.actorLevel }, {
    eventType: "ENTRY.NEGOTIATION_AMENDMENT_APPROVED",
    entityType: "Entry",
    entityId: entryId,
    operation: "UPDATE",
    timestamp: new Date(),
    stageContext: Stage.S2,
    inquiryId: entry.inquiryId,
    entryId,
    payload: { requestId, summary: outcome.summary, requestedBy: req.requestedBy },
    createdBy: actor.actorId,
  });
  return { state: updated.state, outcome };
}

/** Taken back by the desk before anyone decided — the raiser changed their mind, or the guest did. */
export async function withdrawNegotiationAmendmentRequest(
  prisma: PrismaClient,
  entryId: string,
  requestId: string,
  actor: NegotiationAmendmentActor,
  input: { note?: string },
) {
  const req = await prisma.negotiationAmendmentRequest.findUnique({ where: { id: requestId } });
  if (!req || req.entryId !== entryId) throw new NotFoundError("NegotiationAmendmentRequest");
  if (req.state !== "REQUESTED") {
    throw new ValidationError(`This change was already ${requestStateWord(req.state)} — there is nothing to take back`);
  }
  const updated = await prisma.negotiationAmendmentRequest.update({
    where: { id: requestId },
    data: { state: "WITHDRAWN", decidedBy: actor.actorId, decidedAt: new Date(), decisionNote: input.note?.trim() || null },
  });
  const entry = await prisma.entry.findUnique({ where: { id: entryId }, select: { inquiryId: true } });
  await auditService.emit(prisma as any, { actorId: actor.actorId, actorLevel: actor.actorLevel }, {
    eventType: "ENTRY.NEGOTIATION_AMENDMENT_WITHDRAWN",
    entityType: "Entry",
    entityId: entryId,
    operation: "UPDATE",
    timestamp: new Date(),
    stageContext: Stage.S2,
    inquiryId: entry?.inquiryId ?? "",
    entryId,
    payload: { requestId, summary: req.summary },
    createdBy: actor.actorId,
  });
  return { state: updated.state };
}

/**
 * amendNegotiationConfiguration, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function amendNegotiationConfiguration(...args: Parameters<typeof amendNegotiationConfigurationInner>): ReturnType<typeof amendNegotiationConfigurationInner> {
  const out = await amendNegotiationConfigurationInner(...args);
  const entryId = args[1];
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2].actorId);
  return out;
}

/** How a waiting change ended, in words. */
function requestStateWord(state: string): string {
  if (state === "APPROVED") return "approved";
  if (state === "REJECTED") return "turned down";
  if (state === "WITHDRAWN") return "taken back";
  if (state === "SUPERSEDED") return "overtaken by a newer change";
  return state.toLowerCase();
}
