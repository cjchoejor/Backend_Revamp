import { dayWord, endedWord, stepWord } from "../../lib/plain-words.js";
import type { PrismaClient } from "@prisma/client";
import { Prisma, Stage } from "@prisma/client";
import { NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { cancelEntryTimersByCode } from "../../lib/cancel-entry-timers-by-code.js";
import { currentPerNightPicture, limitPictureToRowsHeld, resolveCompositionBasis } from "../../lib/party-seating.js";
import { enforceExtensionPaidBeforeCommit } from "../../policies/35-interim-payment/p80-interim-payment-gates.js";
import {
  describeGuestOverlap,
  findOverlappingBookingOfSameGuest,
  isMultiBookingAcknowledged,
} from "../../policies/04-duplicate-detection/p13-multi-booking-ack-required.js";
import { findRoomBookingConflicts } from "../../lib/room-booking-conflicts.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { buildQuotationPreview } from "./quotation-preview-service.js";
import { registerNightAuditTimers } from "./pre-arrival-service.js";
import { bookingNightsOnBill, runNightAuditForEntry } from "../application/s7-night-audit-service.js";
import { hotelTodayUtc } from "../../lib/stay-dates.js";
import {
  armInterimPaymentReminder,
  cancelInterimReminderForExtension,
  closeInterimForExtensionTx,
  computeInterimFigures,
  createInterimPaymentRequestTx,
  recordInterimPayment,
  loadInterimReminderPolicy,
  resolveInterimDueBy,
  type InterimAsk,
  type InterimFigures,
  type InterimReminderPolicy,
} from "./interim-payment-service.js";
import {
  changeRoomToNewSegment,
  listRoomChangeCandidates,
  listRoomStandingForNights,
  type RoomChangeOutcome,
  type RoomStanding,
} from "./room-change-service.js";
import type { RoomCompositionServiceInput } from "./s2-quotation-service.js";
import { buildEntryRateReference } from "./rate-reference-service.js";
import { describeRoomHolders, type RoomHolder } from "./room-holders-service.js";
import { agreedRatesByType, belowFloorRoomsOf } from "../../lib/msr-floor.js";
import { belowMsrRefusalWords, mayPriceBelowMsr } from "../../policies/08-pricing-rate-plan/p19-msr-gm-waiver-below-msr-s2.js";
import { cleanPaymentBank } from "../../lib/payment-bank.js";

type Actor = { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" };
const RANK: Record<string, number> = { L1: 1, L2: 2, L3: 3, L4: 4 };
const DAY_MS = 86_400_000;

/**
 * Stay extension (2026-08-21, operator ruling): "the guest can extend the stay, saying they
 * need to stay for more N nights". NOT a walk back to S1 — the spec's path is S7→S4
 * (DATE_EXTENSION, SIG-S7 §3.3: new segment, inventory claim extended, checkout timer
 * re-registered; §86: availability verified for the extended dates). Built on the in-place
 * room-change composite, which already runs that governed journey with a compressed S4→S7
 * return. S1 contributes only its predicates (availability over the extra nights).
 *
 * The order is the S3 doctrine applied mid-stay, and the operator's ruling:
 *   preview → REQUEST (the extra nights are CLAIMED for the guest, TTL `stayExtension.holdTtlSeconds`;
 *   the INTERIM invoice is minted) → dispatch → guest's answer → interim PAYMENT → COMMIT.
 * Nothing about the booking moves until the commit; a request that lapses unpaid releases
 * the nights. FOM (L2+) throughout. Rates: the current room carries its negotiated rate; a
 * different room type starts at its published rate, negotiable in the extension table.
 */

export type StayExtensionPreview = {
  entryId: string;
  currentStage: string;
  currency: string;
  currentCheckOut: string;
  newCheckOut: string;
  extraNights: string[];
  /** Extra nights that have already ended (2026-12-04) — the guests stayed past check-out; they go on the bill when the extension is made. */
  nightsAlreadyEnded: string[];
  /** The rooms the guest is in on the last current night, each with its standing over the extra nights. */
  currentRooms: Array<RoomStanding & { extendableInPlace: boolean }>;
  /** Every room's standing over the extra nights (for a move from the old checkout date). */
  candidates: RoomStanding[];
  /** The resolved plan for the extra nights: [{ date, roomId }] (one per room per night). */
  plan: Array<{ date: string; roomId: string; roomNumber: string | null }>;
  /** Rooms in the plan that differ from the current rooms — a scheduled move on the old checkout day. */
  moves: Array<{
    fromRoomId: string;
    fromRoomNumber: string | null;
    toRoomId: string;
    toRoomNumber: string | null;
    /** The extra nights this move covers (2026-11-28: a room may move to several rooms, night by night). */
    nights: string[];
    crossType: boolean;
    /**
     * A move to another room type (2026-11-25, operator: "the option to choose to charge with the same
     * rate as before or new rate of the new room type for each room"): keeps the rate the guest has in
     * the room they leave (`fromRate`, a night, net), or takes the new room's own rate (`toRate`).
     * `keepFloor` is the new type's minimum when keeping goes under it and no price for that type is
     * already agreed on this booking — then only the GM or an admin may keep it.
     */
    keepRate: boolean;
    fromRate: number | null;
    toRate: number | null;
    keepFloor: number | null;
  }>;
  /** The composition rows the projection priced — the seed for the desk's negotiation table. */
  compositions: RoomCompositionServiceInput[];
  pricing: {
    priorStayTotal: number | null;
    projectedStayTotal: number;
    delta: number | null;
    discount: { effectivePercent: number; amountOffTotal: number } | null;
  };
  figures: InterimFigures;
  holdTtlSeconds: number;
  /** Mid-stay payment reminder (2026-08-22): the policy + the due-by the request would default to. */
  reminder: { policy: InterimReminderPolicy; defaultDueBy: string | null };
  /** Why the extension cannot be requested as previewed (null = fine). */
  blockedReason: string | null;
  /**
   * The guest's OTHER booking over the extended nights (Policy 13, 2026-09-19) — the re-freeze
   * refuses the extension unless an FOM has acknowledged the overlap on this booking.
   */
  guestOverlap: { entryId: string; checkIn: string; checkOut: string; acknowledged: boolean } | null;
  /**
   * Each of the guest's rooms that another booking holds on the extra nights, with who holds it and
   * what the desk can do (2026-11-25, operator: "we need the swap feature here as well"). Either OUR
   * guest moves to a free room from the old check-out (one room per extension — the `moves` above),
   * or THEIR booking is given another room through the governed room move, so our guest keeps it.
   */
  takenRooms: TakenRoom[];
  /**
   * The rooms our guest moves into that another booking holds on those nights (2026-11-28, operator:
   * "suppose say for 30th our guest in 305 is to be shifted to room 501 and that is reserved, when keep
   * these rooms is clicked it should … ask to swap or move the guest in 501 to some other room"): who
   * holds each on the nights our guest needs it, and the rooms free for just those nights. `ourRoomId`
   * is the guest's room that moves in.
   */
  takenTargets: Array<TakenRoom & { ourRoomId: string }>;
  /**
   * Each night another booking holds one of the candidate rooms, with whether that booking can be moved
   * from the desk for it (2026-11-28): only a booking not yet arrived (Set up, Reserve, Arrival) and
   * active. A guest at Check-in or in house keeps their room; one at Inquiry or Negotiation, or parked,
   * is changed on its own booking.
   */
  heldNights: Array<{ roomId: string; date: string; entryId: string; guestName: string | null; stage: string; movable: boolean }>;
};

/** Who holds a room the extension needs — the shared reading (room-holders-service). */
export type TakenRoomHolder = RoomHolder;

export type TakenRoom = {
  roomId: string;
  roomNumber: string;
  roomTypeName: string | null;
  /** The extra nights it is taken on. */
  nights: string[];
  heldBy: TakenRoomHolder[];
};

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function utcMidnight(iso: string): Date {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new ValidationError(`"${iso}" does not read as a date`);
  return d;
}
function nightsBetween(from: Date, to: Date): string[] {
  const out: string[] = [];
  for (let t = from.getTime(); t < to.getTime(); t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

async function holdTtlSeconds(prisma: PrismaClient): Promise<number> {
  try {
    const v = Number(await requireActiveConfigValue<number>(prisma, "stayExtension.holdTtlSeconds"));
    if (Number.isFinite(v) && v > 0) return v;
  } catch {
    /* unseeded */
  }
  return 86_400;
}

async function loadExtensionEntry(prisma: PrismaClient, entryId: string) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      segments: { orderBy: { segmentNumber: "desc" } },
      quotations: { orderBy: { createdAt: "desc" } },
      reservation: true,
      reservations: { orderBy: { confirmedAt: "desc" }, select: { confirmedAt: true, frozenCommercialTerms: true } },
      committedHold: true,
      roomAssignments: { orderBy: { createdAt: "desc" } },
      availabilityConfigs: {
        where: { sealedAt: { not: null }, optionSelected: { not: Prisma.DbNull } },
        orderBy: { sealedAt: "desc" },
        take: 1,
      },
      stayExtensionRequests: { orderBy: { createdAt: "desc" } },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  return entry;
}

/**
 * Who holds each of the guest's taken rooms on the extra nights, and where their booking could go
 * instead (2026-11-25, the swap at Extend the stay). Read only: the move itself is the governed room
 * move (`POST /room-moves`), which checks everything again. `ourRoomIds` are left out of the rooms
 * offered — our guest needs them on the extra nights.
 */
async function describeTakenRooms(
  prisma: PrismaClient,
  input: { entryId: string; extraNights: string[]; newCheckOut: Date; taken: RoomStanding[]; ourRoomIds: Set<string> },
): Promise<TakenRoom[]> {
  if (input.taken.length === 0 || input.extraNights.length === 0) return [];
  const holders = await describeRoomHolders(prisma, {
    roomIds: input.taken.map((t) => t.roomId),
    checkIn: utcMidnight(input.extraNights[0]!),
    checkOut: input.newCheckOut,
    excludeEntryId: input.entryId,
    avoidRoomIds: input.ourRoomIds,
  });
  const out: TakenRoom[] = [];
  for (const room of input.taken) {
    const heldBy = holders.get(room.roomId) ?? [];
    out.push({
      roomId: room.roomId,
      roomNumber: room.roomNumber,
      roomTypeName: room.roomTypeName,
      nights: room.perNight.filter((n) => n.status !== "FREE").map((n) => n.date),
      heldBy,
    });
  }
  return out;
}

/**
 * Preview — no writes. Availability of the current rooms over the extra nights (own claims
 * excluded), alternatives when taken, the projected price of the extended stay, and the
 * interim figures for the ask. Also the validation the request runs, so a refusal is named
 * here before anything is held.
 */
export async function previewStayExtension(
  prisma: PrismaClient,
  entryId: string,
  input: {
    newCheckOutDate: string;
    perNight?: Array<{ date: string; roomId: string }>;
    /** The current room `perNight` replaces (multi-room bookings); defaults to the taken one. */
    replaceRoomId?: string | null;
    /**
     * Our guest's moves out of their rooms (2026-11-25), each to a room of its own — for every extra night,
     * or (2026-11-28) for the nights named: a room may go to different rooms on different nights.
     */
    moves?: Array<{ fromRoomId: string; toRoomId: string; keepRate?: boolean; nights?: string[] }>;
    roomCompositions?: RoomCompositionServiceInput[];
    requestedDiscount?: { discountPercent?: number; discountAmount?: number; discountBasis: string } | null;
    ask?: InterimAsk | null;
  },
): Promise<StayExtensionPreview> {
  const entry = await loadExtensionEntry(prisma, entryId);
  if (entry.currentStage !== Stage.S7) throw new ValidationError(`A stay is extended at Stay — this booking is at ${stepWord(entry.currentStage)}`);
  if (entry.status !== "ACTIVE") throw new ValidationError(entry.status === "PARKED" ? "This booking is parked — resume it first" : `This booking ${endedWord(entry.status)} — it is a read-only record`);
  {
    const { refuseInHouseApartmentChange } = await import("./apartment-booking-service.js");
    await refuseInHouseApartmentChange(prisma, entryId, "Extending the stay");
  }
  const checkIn = entry.reservation?.frozenCheckInDate ?? entry.checkInDate;
  const currentCheckOut = entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate;
  if (!checkIn || !currentCheckOut) throw new ValidationError("This booking has no stay dates");
  const newCheckOut = utcMidnight(input.newCheckOutDate);
  if (newCheckOut.getTime() <= currentCheckOut.getTime()) {
    throw new ValidationError(
      `The new check-out must be after the current one (${dayWord(currentCheckOut)}) — a shorter stay is Leaving early`,
    );
  }
  const extraNights = nightsBetween(currentCheckOut, newCheckOut);
  if (extraNights.length > 120) throw new ValidationError("An extension is at most 120 nights at a time");

  // The current plan and the rooms in use on the last night — those are what extend.
  const currentNights = nightsBetween(checkIn, currentCheckOut);
  // Held to the rooms' own rows (2026-11-28): a room that left the stay is not one that extends.
  const picture = limitPictureToRowsHeld(
    currentPerNightPicture({
      sealedOption: entry.availabilityConfigs[0]?.optionSelected ?? null,
      fallbackRoomIds: Array.from(new Set(entry.roomAssignments.map((a) => a.roomId))),
      nightsIso: currentNights,
    }),
    entry.roomAssignments,
  );
  const lastNight = picture[picture.length - 1];
  const lastNightRoomIds = lastNight?.roomIds ?? [];
  if (lastNightRoomIds.length === 0) throw new ValidationError("This booking has no room on its last night to extend");
  const currentPlanRoomIds = Array.from(new Set(picture.flatMap((n) => n.roomIds)));

  // Every room's standing over the extra nights — the current rooms included (their own
  // claims excluded, so "is the room free after my checkout" is answered honestly).
  const standing = await listRoomStandingForNights(prisma, { entryId, nights: extraNights, referenceRoomTypeIdFrom: lastNightRoomIds[0] });
  const byRoom = new Map(standing.map((s) => [s.roomId, s]));

  // The plan: default = every last-night room continues; `perNight` overrides ONE room's
  // extra nights with another room (a scheduled move on the old checkout day).
  const plan: Array<{ date: string; roomId: string; roomNumber: string | null }> = [];
  const overrides = new Map<string, string>();
  for (const p of input.perNight ?? []) overrides.set(p.date.slice(0, 10), p.roomId);
  const overrideRooms = new Set(overrides.values());
  // Which current room is being replaced by the override rooms: the one the caller names
  // (`replaceRoomId`), else the current room that is NOT free over the extra nights, else the
  // first one not named in the overrides (single-room bookings: the only room). Found live
  // 2026-08-22 on a four-room booking: "the first current room not in the overrides" paired a
  // pick meant for the taken Room 302 with Room 206, so 302 stayed blocked and the desk's
  // move-to select could never unblock the extension.
  if (input.replaceRoomId && !lastNightRoomIds.includes(input.replaceRoomId)) {
    throw new ValidationError(`That room is not one the guest is in on the last night (${lastNightRoomIds.map((id) => byRoom.get(id)?.roomNumber ?? id.slice(0, 6)).join(", ")})`);
  }
  const takenCurrent = lastNightRoomIds.filter((id) => (byRoom.get(id)?.perNight ?? []).some((n) => n.status !== "FREE"));
  // Our guest's moves (2026-11-25; night by night since 2026-11-28): each names a room the guest is in, a
  // room outside the booking, and the extra nights it covers (all of them when none are named). A room
  // may go to different rooms on different nights, and keeps its own room on the nights no move names.
  // Checked here, before anything is held: a room gets one room a night, a room moved into belongs to one
  // of the guest's rooms (its record holds those guests), and a room of this booking is never a destination.
  const moveList = (input.moves ?? []).map((m) => ({
    fromRoomId: m.fromRoomId.trim(),
    toRoomId: m.toRoomId.trim(),
    keepRate: m.keepRate === true,
    nights: m.nights?.length ? [...new Set(m.nights.map((d) => d.slice(0, 10)))].sort() : null,
  }));
  if (moveList.length > 0 && overrides.size > 0) throw new ValidationError("Say the moves either as a list of moves or as one room per night — not both");
  const roomNo = (id: string) => byRoom.get(id)?.roomNumber ?? id.slice(0, 6);
  /** The room moved into → its move (the guest's room it takes, its nights). */
  const moveOfTo = new Map<string, { fromRoomId: string; toRoomId: string; keepRate: boolean; nights: string[] }>();
  /** The guest's room → night → the room it is moved into that night. */
  const nightTo = new Map<string, Map<string, string>>();
  for (const m of moveList) {
    if (!lastNightRoomIds.includes(m.fromRoomId)) {
      throw new ValidationError(`Room ${roomNo(m.fromRoomId)} is not one of the rooms the guest is in on the last night (${lastNightRoomIds.map(roomNo).join(", ")})`);
    }
    if (!byRoom.has(m.toRoomId)) throw new ValidationError("A room picked is not on file — pick it again");
    if (currentPlanRoomIds.includes(m.toRoomId)) throw new ValidationError(`Room ${roomNo(m.toRoomId)} is already part of this booking — pick a room outside it`);
    const nights = m.nights ?? extraNights;
    const outside = nights.filter((d) => !extraNights.includes(d));
    if (outside.length) throw new ValidationError(`${outside.map((d) => dayWord(d)).join(", ")} ${outside.length === 1 ? "is not one of" : "are not"} the extra nights`);
    const prev = moveOfTo.get(m.toRoomId);
    if (prev && prev.fromRoomId !== m.fromRoomId) {
      throw new ValidationError(`Room ${roomNo(m.toRoomId)} is picked for two rooms — each of our guest's rooms moves to rooms of its own`);
    }
    const byNight = nightTo.get(m.fromRoomId) ?? new Map<string, string>();
    for (const d of nights) {
      const already = byNight.get(d);
      if (already && already !== m.toRoomId) throw new ValidationError(`Room ${roomNo(m.fromRoomId)} is given two rooms on ${dayWord(d)} — one room a night`);
      byNight.set(d, m.toRoomId);
    }
    nightTo.set(m.fromRoomId, byNight);
    moveOfTo.set(
      m.toRoomId,
      prev ? { ...prev, keepRate: prev.keepRate || m.keepRate, nights: [...new Set([...prev.nights, ...nights])].sort() } : { ...m, nights: [...nights] },
    );
  }
  const keepRateOf = new Map([...moveOfTo.values()].map((m) => [`${m.fromRoomId}|${m.toRoomId}`, m.keepRate]));
  const replacedRoomId =
    overrides.size > 0
      ? (input.replaceRoomId ?? takenCurrent.find((id) => !overrideRooms.has(id)) ?? lastNightRoomIds.find((id) => !overrideRooms.has(id)) ?? lastNightRoomIds[0])
      : null;
  for (const date of extraNights) {
    for (const roomId of lastNightRoomIds) {
      const target = nightTo.get(roomId)?.get(date) ?? (roomId === replacedRoomId ? overrides.get(date) ?? roomId : roomId);
      plan.push({ date, roomId: target, roomNumber: byRoom.get(target)?.roomNumber ?? null });
    }
  }
  for (const p of plan) {
    if (!byRoom.has(p.roomId)) throw new ValidationError("A room picked is not on file — pick it again");
  }
  const moves: StayExtensionPreview["moves"] = [];
  const pushMove = (fromRoomId: string, toRoomId: string, nights: string[]) => {
    const from = byRoom.get(fromRoomId);
    const to = byRoom.get(toRoomId);
    const crossType = (from?.roomTypeId ?? null) !== (to?.roomTypeId ?? null);
    moves.push({
      fromRoomId,
      fromRoomNumber: from?.roomNumber ?? null,
      toRoomId,
      toRoomNumber: to?.roomNumber ?? null,
      nights,
      crossType,
      keepRate: crossType && keepRateOf.get(`${fromRoomId}|${toRoomId}`) === true,
      fromRate: null,
      toRate: null,
      keepFloor: null,
    });
  };
  for (const m of moveOfTo.values()) pushMove(m.fromRoomId, m.toRoomId, m.nights);
  if (replacedRoomId) {
    for (const toRoomId of new Set(plan.filter((p) => p.roomId !== replacedRoomId && !lastNightRoomIds.includes(p.roomId)).map((p) => p.roomId))) {
      pushMove(replacedRoomId, toRoomId, plan.filter((p) => p.roomId === toRoomId).map((p) => p.date));
    }
  }

  // The candidates' `sameType` / `requiredLevel` are judged against the room being REPLACED
  // (the caller's `replaceRoomId`, else the taken room), not the booking's first room — on a
  // multi-room booking those differ, and the desk's "same type — rate carries" label has to
  // agree with how the move is priced (`crossType`). The standing helper was told the first
  // room's type because the replaced room is only known after the standing comes back.
  const refRoomId = input.replaceRoomId ?? takenCurrent[0] ?? replacedRoomId ?? lastNightRoomIds[0];
  const refTypeId = byRoom.get(refRoomId)?.roomTypeId ?? null;
  const candidates: RoomStanding[] = standing
    .map((s) => {
      const sameType = refTypeId == null || s.roomTypeId === refTypeId;
      return { ...s, sameType, requiredLevel: (sameType ? "L1" : "L2") as "L1" | "L2" };
    })
    .sort((a, b) => Number(b.sameType) - Number(a.sameType) || Number(b.selectable) - Number(a.selectable) || String(a.roomNumber).localeCompare(String(b.roomNumber), undefined, { numeric: true }));

  // Availability of the plan, night by night.
  let blockedReason: string | null = null;
  for (const p of plan) {
    const st = byRoom.get(p.roomId)!;
    const night = st.perNight.find((n) => n.date === p.date);
    if (night && night.status !== "FREE") {
      const who = night.claimedBy?.guestName ?? night.claimedBy?.bookingRef ?? null;
      blockedReason = `Room ${st.roomNumber} is ${night.status.toLowerCase()} on ${p.date}${who ? ` (${who})` : ""} — pick another room for the nights after ${isoDay(currentCheckOut)}`;
      break;
    }
  }

  // Pricing projection: the carried compositions + a row for each new room (the moving party's
  // row, at the new type's published rate when cross-type), nights counted over the EXTENDED
  // plan. The desk's extension table, when sent, replaces the rows of the extension's rooms.
  const basis = resolveCompositionBasis<RoomCompositionServiceInput>(entry);
  const carried = (basis.compositions ?? []).map((c) => ({ ...c }));
  const extensionRoomIds = Array.from(new Set(plan.map((p) => p.roomId)));
  // Each move to another type: the rate the guest has in the room they leave — the room's negotiated
  // rate, else the rate it was priced at — and the new room's own rate, read off the rate reference
  // the quotation itself resolves from (2026-11-25).
  const crossMoves = moves.filter((m) => m.crossType);
  if (crossMoves.length > 0) {
    const num = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
    const pricedPerRoom = ((basis.terms as { compositionTotals?: { perRoom?: Array<{ roomId?: string; roomRate?: unknown }> } } | null)?.compositionTotals?.perRoom ?? []);
    const ref = await buildEntryRateReference(prisma, entryId, {
      planRoomIds: crossMoves.flatMap((m) => [m.fromRoomId, m.toRoomId]),
      stay: { checkIn, checkOut: newCheckOut },
    });
    for (const m of crossMoves) {
      const fromRef = ref.roomTypes.find((t) => t.roomTypeId === byRoom.get(m.fromRoomId)?.roomTypeId);
      const toRef = ref.roomTypes.find((t) => t.roomTypeId === byRoom.get(m.toRoomId)?.roomTypeId);
      m.fromRate =
        num(carried.find((c) => c.roomId === m.fromRoomId)?.negotiatedRoomRate) ??
        num(pricedPerRoom.find((r) => r.roomId === m.fromRoomId)?.roomRate) ??
        num(fromRef?.roomRate);
      m.toRate = num(toRef?.roomRate);
      const floor = toRef?.roomRateSource === "STANDARD_RATE_PLAN" ? num(toRef.msrValue) : null;
      const agreed = num(toRef?.agreedRate);
      m.keepFloor =
        m.fromRate != null && floor != null && floor > 0 && m.fromRate < floor && !(agreed != null && m.fromRate >= agreed) ? floor : null;
      if (m.fromRate == null) m.keepRate = false;
    }
  }
  const rows: RoomCompositionServiceInput[] = carried.filter((c) => currentPlanRoomIds.includes(c.roomId));
  for (const roomId of extensionRoomIds) {
    if (rows.some((r) => r.roomId === roomId)) continue;
    const move = moves.find((m) => m.toRoomId === roomId);
    const source = carried.find((c) => c.roomId === (move?.fromRoomId ?? lastNightRoomIds[0])) ?? carried[0];
    if (!source) continue;
    const { negotiatedRoomRate, nightMealOverrides, ...rest } = source;
    // Another type keeps the guest's rate only when the desk chose it; else it is priced at its own rate.
    const rate = move?.crossType ? (move.keepRate && move.fromRate != null ? move.fromRate : null) : negotiatedRoomRate ?? null;
    rows.push({ ...rest, roomId, ...(rate != null ? { negotiatedRoomRate: rate } : {}) });
  }
  if (input.roomCompositions?.length) {
    for (const supplied of input.roomCompositions) {
      if (!extensionRoomIds.includes(supplied.roomId)) {
        throw new ValidationError(`Room ${byRoom.get(supplied.roomId)?.roomNumber ?? "picked"} is not one of the rooms being extended — take it off the table`);
      }
      const i = rows.findIndex((r) => r.roomId === supplied.roomId);
      if (i >= 0) rows[i] = { ...supplied };
      else rows.push({ ...supplied });
    }
  }
  const perRoomNightCounts = new Map<string, number>();
  for (const n of picture) for (const id of n.roomIds) perRoomNightCounts.set(id, (perRoomNightCounts.get(id) ?? 0) + 1);
  for (const p of plan) perRoomNightCounts.set(p.roomId, (perRoomNightCounts.get(p.roomId) ?? 0) + 1);

  const discountIn = input.requestedDiscount === undefined ? ((basis.terms?.requestedDiscount ?? null) as { discountPercent?: number; discountAmount?: number } | null) : input.requestedDiscount;
  let projected: { payable: number; effectivePercent: number; amountOffTotal: number } | null = null;
  if (rows.length > 0) {
    const preview = await buildQuotationPreview(
      prisma,
      entryId,
      {
        roomCompositions: rows.map((c) => ({ ...c, nightMealOverrides: c.nightMealOverrides ?? [] })),
        discount: discountIn ? { percent: discountIn.discountPercent ?? null, amount: discountIn.discountAmount ?? null } : null,
      },
      // A room new to the booking is priced at its OWN type's rate (2026-11-25, a money finding:
      // without it the preview priced a Suite our guest moves into at the booking's first room's
      // Standard Single rate, so the amount asked was worked out on a smaller total than the
      // extension's own quotation then charged).
      { stayOverride: { checkIn, checkOut: newCheckOut, perRoomNightCounts }, planRoomIds: extensionRoomIds },
    );
    projected = {
      payable: preview.payable,
      effectivePercent: preview.discount?.effectivePercent ?? 0,
      amountOffTotal: preview.discount?.amountOffTotal ?? 0,
    };
  }
  const baseFigures = await computeInterimFigures(prisma, entryId);
  const priorStayTotal = baseFigures.projectionSource === "QUOTE" ? baseFigures.projectedRoomTotal : null;
  // Legacy booking with no priced composition: run the posted rate forward over the new nights.
  const projectedStayTotal =
    projected?.payable ??
    Number((baseFigures.projectedRoomTotal + (baseFigures.nightsSlept > 0 ? (baseFigures.roomChargesPostedSoFar / baseFigures.nightsSlept) * extraNights.length : 0)).toFixed(2));
  const figures = await computeInterimFigures(prisma, entryId, {
    projection: { checkOut: newCheckOut, roomTotal: projectedStayTotal },
    ask: input.ask ?? null,
  });

  // The guest's other booking over the longer stay (Policy 13, 2026-09-19). The re-freeze at the
  // commit asks it; asked here, the FOM sees it before a night is held or a bill goes out.
  const overlapRow = await findOverlappingBookingOfSameGuest(prisma, {
    entryId,
    guestProfileId: entry.guestProfileId,
    checkInDate: checkIn,
    checkOutDate: newCheckOut,
  });
  const guestOverlap = overlapRow
    ? {
        entryId: overlapRow.entryId,
        checkIn: isoDay(overlapRow.frozenCheckInDate),
        checkOut: isoDay(overlapRow.frozenCheckOutDate),
        acknowledged: await isMultiBookingAcknowledged(prisma, entryId),
      }
    : null;
  if (overlapRow && guestOverlap && !guestOverlap.acknowledged && !blockedReason) {
    blockedReason = `This guest already holds ${describeGuestOverlap(overlapRow)} over these nights — if both bookings are meant, the FOM acknowledges the overlap before the extension is held`;
  }

  // Who holds the guest's taken rooms, and where their booking could go instead (the swap).
  const takenRooms = await describeTakenRooms(prisma, {
    entryId,
    extraNights,
    newCheckOut,
    taken: lastNightRoomIds.map((id) => byRoom.get(id)).filter((s): s is RoomStanding => !!s && s.perNight.some((n) => n.status === "RESERVED" || n.status === "HELD")),
    ourRoomIds: new Set([...currentPlanRoomIds, ...plan.map((p) => p.roomId)]),
  });

  // Who holds each candidate room on each extra night, and whether their booking could make way.
  const heldRoomIds = candidates.filter((c) => c.perNight.some((n) => n.status === "RESERVED" || n.status === "HELD")).map((c) => c.roomId);
  const heldNights: StayExtensionPreview["heldNights"] = [];
  if (heldRoomIds.length && extraNights.length) {
    const held = await findRoomBookingConflicts(prisma, { roomIds: heldRoomIds, checkIn: utcMidnight(extraNights[0]!), checkOut: newCheckOut, excludeEntryId: entryId });
    const holderRows = await prisma.entry.findMany({
      where: { id: { in: Array.from(new Set(held.map((h) => h.entryId))) } },
      select: { id: true, currentStage: true, status: true, useType: true, apartmentPlan: true },
    });
    const holderOf = new Map(holderRows.map((h) => [h.id, h]));
    const seen = new Set<string>();
    for (const h of held) {
      const e = holderOf.get(h.entryId);
      const stage = String(e?.currentStage ?? "");
      const movable = !!e && String(e.status) === "ACTIVE" && ["S3", "S4", "S5"].includes(stage) && !(String(e.useType) === "APARTMENT" && e.apartmentPlan);
      for (const d of extraNights) {
        if (!(isoDay(h.startDate) <= d && d < isoDay(h.endDate))) continue;
        const k = `${h.roomId}|${d}|${h.entryId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        heldNights.push({ roomId: h.roomId, date: d, entryId: h.entryId, guestName: h.guestName ?? null, stage, movable });
      }
    }
  }

  // Who holds a room our guest moves into on the nights they need it, and where their booking could go
  // for just those nights (the room move then moves those nights alone).
  const takenTargets: StayExtensionPreview["takenTargets"] = [];
  const avoidForTargets = new Set([...currentPlanRoomIds, ...plan.map((p) => p.roomId)]);
  for (const m of moveOfTo.values()) {
    const st = byRoom.get(m.toRoomId);
    const held = m.nights.filter((d) => {
      const n = st?.perNight.find((x) => x.date === d);
      return !!n && (n.status === "RESERVED" || n.status === "HELD");
    });
    if (!st || held.length === 0) continue;
    const holders = await describeRoomHolders(prisma, {
      roomIds: [m.toRoomId],
      checkIn: utcMidnight(held[0]!),
      checkOut: new Date(utcMidnight(held[held.length - 1]!).getTime() + 86_400_000),
      excludeEntryId: entryId,
      avoidRoomIds: avoidForTargets,
      onlyNights: held,
    });
    takenTargets.push({ roomId: m.toRoomId, roomNumber: st.roomNumber, roomTypeName: st.roomTypeName, nights: held, heldBy: holders.get(m.toRoomId) ?? [], ourRoomId: m.fromRoomId });
  }

  const ttlForPreview = await holdTtlSeconds(prisma);
  const reminderPolicy = await loadInterimReminderPolicy(prisma);
  const previewNow = new Date();
  const defaultDueBy = resolveInterimDueBy(reminderPolicy, {
    kind: "EXTENSION",
    now: previewNow,
    holdExpiresAt: new Date(previewNow.getTime() + ttlForPreview * 1000),
  });
  return {
    entryId,
    currentStage: String(entry.currentStage),
    currency: figures.currency,
    currentCheckOut: isoDay(currentCheckOut),
    newCheckOut: isoDay(newCheckOut),
    extraNights,
    nightsAlreadyEnded: extensionNightsAlreadyEnded(currentCheckOut, newCheckOut),
    currentRooms: lastNightRoomIds
      .map((id) => byRoom.get(id))
      .filter((s): s is RoomStanding => !!s)
      .map((s) => ({ ...s, extendableInPlace: s.perNight.every((n) => n.status === "FREE") })),
    candidates,
    plan,
    moves,
    compositions: rows,
    pricing: {
      priorStayTotal,
      projectedStayTotal,
      delta: priorStayTotal != null ? Number((projectedStayTotal - priorStayTotal).toFixed(2)) : null,
      discount: projected && projected.amountOffTotal > 0 ? { effectivePercent: projected.effectivePercent, amountOffTotal: projected.amountOffTotal } : null,
    },
    figures,
    holdTtlSeconds: ttlForPreview,
    reminder: { policy: reminderPolicy, defaultDueBy: defaultDueBy?.toISOString() ?? null },
    blockedReason,
    guestOverlap,
    takenRooms,
    takenTargets,
    heldNights,
  };
}

function requireFom(actor: Actor, what: string) {
  if ((RANK[actor.actorLevel] ?? 0) < 2) {
    throw new PolicyGateBlockedError("AUTH_REQUIRED_L2", `Only the FOM may ${what}`);
  }
}

/** REQUEST: claim the extra nights, mint the interim invoice, arm the hold clock. */
export async function requestStayExtension(
  prisma: PrismaClient,
  actor: Actor,
  entryId: string,
  input: {
    newCheckOutDate: string;
    perNight?: Array<{ date: string; roomId: string }>;
    /** The current room `perNight` replaces (multi-room bookings); defaults to the taken one. */
    replaceRoomId?: string | null;
    /** Our guest's moves (2026-11-25), night by night since 2026-11-28 — in place of perNight. */
    moves?: Array<{ fromRoomId: string; toRoomId: string; keepRate?: boolean; nights?: string[] }>;
    roomCompositions?: RoomCompositionServiceInput[];
    requestedDiscount?: { discountPercent?: number; discountAmount?: number; discountBasis: string } | null;
    /** Optional since 2026-11-25 (the desk asks no reason for a change to a booking, as for a room change). */
    reason?: string | null;
    ask: InterimAsk | null;
    note?: string | null;
    /** When the extension's payment is expected (ISO). Omitted = before the held nights lapse (policy). */
    dueBy?: string | null;
    /**
     * When the guest pays (2026-11-25): BILL — a mid-stay bill, sent, then paid (the default); NOW — at
     * the desk (`extendStayNow`); CHECKOUT — nothing now: no bill, the extra nights go on the bill for
     * check-out.
     */
    payAt?: "BILL" | "NOW" | "CHECKOUT";
  },
) {
  requireFom(actor, "extend a stay");
  const noBill = input.payAt === "CHECKOUT";
  if (!noBill && !input.ask) throw new ValidationError("Say what the guest pays now");
  const reason = input.reason?.trim() || "";
  const open = await prisma.stayExtensionRequest.findFirst({
    where: { entryId, state: { in: ["REQUESTED", "BILLED", "PAID"] } },
    select: { id: true, state: true, newCheckOutDate: true },
  });
  if (open) {
    throw new ValidationError(
      `An extension to ${dayWord(open.newCheckOutDate)} is already under way — finish or cancel it before asking for another`,
    );
  }
  const preview = await previewStayExtension(prisma, entryId, { ...input, ask: noBill ? null : input.ask });
  if (preview.blockedReason) throw new ValidationError(preview.blockedReason);
  // A room new to the booking under its type's minimum rate is the GM's or an admin's — asked now,
  // before a night is held or a bill goes out, so it can never stop the extension after the guest paid.
  await enforceNewRoomsFloor(prisma, entryId, preview.compositions, new Set(preview.moves.map((m) => m.toRoomId)), actor.actorLevel);
  if (!noBill && (preview.figures.dueNow == null || preview.figures.dueNow <= 0)) {
    throw new ValidationError("What the guest has already paid covers this ask — ask for more, or let them pay at check-out");
  }
  const ttl = preview.holdTtlSeconds;
  const now = new Date();
  const holdExpiresAt = new Date(now.getTime() + ttl * 1000);
  // Mid-stay payment reminder: the extension's bill is due before its held nights lapse.
  const reminderPolicy = await loadInterimReminderPolicy(prisma);
  const dueBy = noBill ? null : resolveInterimDueBy(reminderPolicy, { kind: "EXTENSION", now, holdExpiresAt, requested: input.dueBy ?? null });
  const entryRow = await prisma.entry.findUniqueOrThrow({
    where: { id: entryId },
    select: { inquiryId: true, segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { id: true } } },
  });

  const created = await prisma.$transaction(async (tx) => {
    const request = await tx.stayExtensionRequest.create({
      data: {
        entryId,
        segmentId: entryRow.segments[0]?.id ?? null,
        state: "REQUESTED",
        priorCheckOutDate: utcMidnight(preview.currentCheckOut),
        newCheckOutDate: utcMidnight(preview.newCheckOut),
        extraNights: preview.plan.map((p) => ({ date: p.date, roomId: p.roomId })) as Prisma.InputJsonValue,
        roomCompositions: preview.compositions as unknown as Prisma.InputJsonValue,
        requestedDiscount: (input.requestedDiscount ?? null) as Prisma.InputJsonValue,
        pricingPreview: { pricing: preview.pricing, figures: preview.figures, moves: preview.moves, payAt: input.payAt ?? "BILL" } as Prisma.InputJsonValue,
        reason,
        holdExpiresAt,
        requestedBy: actor.actorId,
        requestedAt: now,
      },
    });
    const interim = noBill
      ? null
      : await createInterimPaymentRequestTx(tx, actor, {
      entryId,
      kind: "EXTENSION",
      ask: input.ask!,
      figures: preview.figures,
      note: input.note ?? `Stay extension to ${preview.newCheckOut}${reason ? `: ${reason}` : ""}`,
      stayExtensionRequestId: request.id,
      dueBy,
    });
    await tx.traceEvent.create({
      data: {
        eventType: "STAY_EXTENSION.REQUESTED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "StayExtensionRequest",
        entityId: request.id,
        operation: "CREATE",
        timestamp: now,
        stageContext: Stage.S7,
        inquiryId: entryRow.inquiryId,
        entryId,
        payload: {
          entryId,
          priorCheckOutDate: preview.currentCheckOut,
          newCheckOutDate: preview.newCheckOut,
          extraNights: preview.plan,
          moves: preview.moves,
          projectedStayTotal: preview.pricing.projectedStayTotal,
          dueNow: noBill ? 0 : preview.figures.dueNow,
          holdExpiresAt: holdExpiresAt.toISOString(),
          interimPaymentRequestId: interim?.request.id ?? null,
          invoiceId: interim?.invoice.id ?? null,
          payAt: input.payAt ?? "BILL",
          reason,
        } as Prisma.InputJsonValue,
        createdBy: actor.actorId,
      },
    });
    return { request, interim };
  });

  // Hold clock (W40) — post-tx so a pg-boss hiccup can't roll the request back.
  try {
    const engine = await getTimerEngine();
    const timer = await prisma.timerRecord.create({
      data: {
        entryId,
        entityType: "StayExtensionRequest",
        entityId: created.request.id,
        timerType: "STAY_EXTENSION_HOLD_EXPIRY_W40",
        timerCode: "STAY_EXTENSION_HOLD_EXPIRY_W40",
        stageContext: Stage.S7,
        dueAt: holdExpiresAt,
        firesAt: holdExpiresAt,
        status: "SCHEDULED",
        createdBy: actor.actorId,
        payload: { stayExtensionRequestId: created.request.id },
      },
    });
    const jobId = await engine.schedule(
      "STAY_EXTENSION_HOLD_EXPIRY_W40",
      { stayExtensionRequestId: created.request.id, timerRecordId: timer.id },
      { startAfter: holdExpiresAt },
    );
    await prisma.timerRecord.update({ where: { id: timer.id }, data: { pgBossJobId: jobId } });
    await prisma.stayExtensionRequest.update({ where: { id: created.request.id }, data: { timerRecordId: timer.id } });
  } catch {
    /* the claim still expires by `holdExpiresAt` (the claim predicate reads it) — only the lapse bookkeeping waits */
  }
  // Reminder clock (W41): chase the extension's payment before the held nights lapse.
  if (dueBy && created.interim) await armInterimPaymentReminder(prisma, { requestId: created.interim.request.id, actorId: actor.actorId }).catch(() => {});

  return { request: created.request, interim: created.interim?.request ?? null, invoice: created.interim?.invoice ?? null, preview };
}

async function cancelHoldTimer(prisma: PrismaClient, entryId: string, actorId: string, reason: string) {
  await cancelEntryTimersByCode(prisma, {
    entryId,
    timerCodes: ["STAY_EXTENSION_HOLD_EXPIRY_W40"],
    cancelledBy: actorId,
    cancelledReason: reason,
  }).catch(() => {});
}

export async function withdrawStayExtension(prisma: PrismaClient, actor: Actor, requestId: string, reason?: string | null) {
  requireFom(actor, "withdraw a stay extension");
  const req = await prisma.stayExtensionRequest.findUnique({ where: { id: requestId }, include: { entry: { select: { inquiryId: true } } } });
  if (!req) throw new NotFoundError("StayExtensionRequest");
  if (req.state === "COMMITTED") throw new ValidationError("This extension has already been committed — a shorter stay is an early departure");
  if (req.state === "LAPSED" || req.state === "WITHDRAWN") return req;
  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const u = await tx.stayExtensionRequest.update({
      where: { id: req.id },
      data: { state: "WITHDRAWN", closedAt: now, closedReason: reason?.trim() || "WITHDRAWN_BY_DESK" },
    });
    await closeInterimForExtensionTx(tx, req.id, "WITHDRAWN", reason?.trim() || "EXTENSION_WITHDRAWN");
    await tx.traceEvent.create({
      data: {
        eventType: "STAY_EXTENSION.WITHDRAWN",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "StayExtensionRequest",
        entityId: req.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: Stage.S7,
        inquiryId: req.entry.inquiryId,
        entryId: req.entryId,
        payload: { entryId: req.entryId, priorState: req.state, reason: reason ?? null, moneyStaysOnFolio: req.state === "PAID" } as Prisma.InputJsonValue,
        createdBy: actor.actorId,
      },
    });
    return u;
  });
  await cancelHoldTimer(prisma, req.entryId, actor.actorId, "STAY_EXTENSION_WITHDRAWN");
  await cancelInterimReminderForExtension(prisma, req.id, actor.actorId, "STAY_EXTENSION_WITHDRAWN").catch(() => {});
  return updated;
}

/**
 * The booking left Stay without the extension being made (2026-11-28, the hotel's ENT-20261121-0006:
 * an extension to 29 Nov was billed, then the guest checked out on 28 Nov, and the unfinished
 * extension held Room 6031 on the chart). An extension is made only at Stay, so once the booking
 * goes on to Check-out every request still open is closed: its nights let go, its bill and its
 * reminder closed. Money already paid for it stays on the bill, as when the desk takes one back.
 */
export async function closeOpenExtensionsOnLeavingStay(prisma: PrismaClient, entryId: string, actorId: string) {
  const open = await prisma.stayExtensionRequest.findMany({
    where: { entryId, state: { in: ["REQUESTED", "BILLED", "PAID"] } },
    include: { entry: { select: { inquiryId: true } } },
  });
  const now = new Date();
  for (const req of open) {
    await prisma.$transaction(async (tx) => {
      await tx.stayExtensionRequest.update({
        where: { id: req.id },
        data: { state: "WITHDRAWN", closedAt: now, closedReason: "LEFT_STAY_NOT_EXTENDED" },
      });
      await closeInterimForExtensionTx(tx, req.id, "WITHDRAWN", "LEFT_STAY_NOT_EXTENDED");
      await tx.traceEvent.create({
        data: {
          eventType: "STAY_EXTENSION.WITHDRAWN",
          actorId,
          actorLevel: "L1",
          entityType: "StayExtensionRequest",
          entityId: req.id,
          operation: "UPDATE",
          timestamp: now,
          stageContext: Stage.S8,
          inquiryId: req.entry.inquiryId,
          entryId: req.entryId,
          payload: {
            entryId: req.entryId,
            priorState: req.state,
            cause: "LEFT_STAY",
            reason: "The booking went on to Check-out — the stay was not extended",
            moneyStaysOnFolio: req.state === "PAID",
          } as Prisma.InputJsonValue,
          createdBy: actorId,
        },
      });
    });
    await cancelHoldTimer(prisma, req.entryId, actorId, "LEFT_STAY_NOT_EXTENDED");
    await cancelInterimReminderForExtension(prisma, req.id, actorId, "LEFT_STAY_NOT_EXTENDED").catch(() => {});
  }
  return open.length;
}

/** W40: the hold ran out unpaid — release the nights, close the bill. */
export async function lapseStayExtensionRequest(prisma: PrismaClient, requestId: string, reason: string) {
  const req = await prisma.stayExtensionRequest.findUnique({ where: { id: requestId }, include: { entry: { select: { inquiryId: true } } } });
  if (!req) return null;
  if (req.state !== "REQUESTED" && req.state !== "BILLED") return req;
  const now = new Date();
  const out = await prisma.$transaction(async (tx) => {
    const u = await tx.stayExtensionRequest.update({
      where: { id: req.id },
      data: { state: "LAPSED", closedAt: now, closedReason: reason },
    });
    await closeInterimForExtensionTx(tx, req.id, "LAPSED", reason);
    await tx.traceEvent.create({
      data: {
        eventType: "STAY_EXTENSION.LAPSED",
        actorId: "SYSTEM",
        actorLevel: "SYSTEM",
        entityType: "StayExtensionRequest",
        entityId: req.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: Stage.S7,
        inquiryId: req.entry.inquiryId,
        entryId: req.entryId,
        payload: { entryId: req.entryId, reason, newCheckOutDate: req.newCheckOutDate.toISOString() } as Prisma.InputJsonValue,
        createdBy: "SYSTEM",
      },
    });
    return u;
  });
  await cancelInterimReminderForExtension(prisma, req.id, "SYSTEM", reason).catch(() => {});
  return out;
}

/**
 * COMMIT — only once the interim payment is in (Policy 80). Re-validates the extra nights
 * against everyone else (the request's own claim is excluded), then runs the governed
 * room-change composite in extension mode: new segment, sealed config with the extra nights,
 * silent re-quote over the extended stay (slept nights pinned), hold over the full plan,
 * re-freeze with the NEW checkout (a new immutable Reservation row), voucher answer
 * auto-recorded, compressed return to S7; then the extra night-audit clocks. Partial-outcome
 * contract: the outcome names a blocked step; the request stays PAID with the outcome stored.
 */
export async function commitStayExtension(
  prisma: PrismaClient,
  actor: Actor,
  requestId: string,
  reason?: string | null,
): Promise<{ request: unknown; outcome: RoomChangeOutcome; nightsGone: { posted: string[]; notPosted: string[] } }> {
  requireFom(actor, "commit a stay extension");
  const req = await prisma.stayExtensionRequest.findUnique({
    where: { id: requestId },
    include: { interimPayment: true, entry: { select: { id: true, inquiryId: true, currentStage: true, status: true } } },
  });
  if (!req) throw new NotFoundError("StayExtensionRequest");
  enforceExtensionPaidBeforeCommit({
    extensionState: req.state,
    interimState: req.interimPayment?.state ?? null,
    paymentAsked: !!req.interimPayment || (req.pricingPreview as { payAt?: string } | null)?.payAt !== "CHECKOUT",
  });
  if (req.entry.currentStage !== Stage.S7 || req.entry.status !== "ACTIVE") {
    throw new ValidationError(req.entry.status !== "ACTIVE" ? (req.entry.status === "PARKED" ? "This booking is parked — resume it first" : `This booking ${endedWord(req.entry.status)} — it is a read-only record`) : `This booking is at ${stepWord(req.entry.currentStage)} — a stay is extended at Stay`);
  }
  const extraNights = (Array.isArray(req.extraNights) ? req.extraNights : []) as Array<{ date: string; roomId: string }>;
  if (extraNights.length === 0) throw new ValidationError("This extension names no nights");

  // Which current room is extended / moved — the request's plan against the last current night.
  const entry = await loadExtensionEntry(prisma, req.entryId);
  const checkIn = entry.reservation?.frozenCheckInDate ?? entry.checkInDate!;
  const currentCheckOut = entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate!;
  if (currentCheckOut.getTime() !== req.priorCheckOutDate.getTime()) {
    throw new ValidationError(
      `The check-out is now ${dayWord(currentCheckOut)}, not ${dayWord(req.priorCheckOutDate)} as when this extension was asked for — ask for it again`,
    );
  }
  const picture = limitPictureToRowsHeld(
    currentPerNightPicture({
      sealedOption: entry.availabilityConfigs[0]?.optionSelected ?? null,
      fallbackRoomIds: Array.from(new Set(entry.roomAssignments.map((a) => a.roomId))),
      nightsIso: nightsBetween(checkIn, currentCheckOut),
    }),
    entry.roomAssignments,
  );
  const lastNightRoomIds = picture[picture.length - 1]?.roomIds ?? [];
  const extraRoomIds = Array.from(new Set(extraNights.map((n) => n.roomId)));
  const newRoomIds = extraRoomIds.filter((id) => !lastNightRoomIds.includes(id));
  // The moves the request was priced with (2026-11-25: several rooms may move); an older request read
  // as before — the one room left, into the one room new to the booking.
  // Each with the nights it covers (2026-11-28); a request from before reads as every extra night.
  const storedMoves = ((req.pricingPreview as { moves?: Array<{ fromRoomId?: unknown; toRoomId?: unknown; nights?: unknown }> } | null)?.moves ?? [])
    .filter((m): m is { fromRoomId: string; toRoomId: string; nights?: unknown } => typeof m?.fromRoomId === "string" && typeof m?.toRoomId === "string")
    .filter((m) => lastNightRoomIds.includes(m.fromRoomId) && newRoomIds.includes(m.toRoomId))
    .map((m) => ({
      fromRoomId: m.fromRoomId,
      toRoomId: m.toRoomId,
      ...(Array.isArray(m.nights) && m.nights.length ? { nights: m.nights.filter((d): d is string => typeof d === "string").map((d) => d.slice(0, 10)) } : {}),
    }));
  const replaced = lastNightRoomIds.find((id) => !extraRoomIds.includes(id)) ?? null;
  const extMoves =
    storedMoves.length > 0 ? storedMoves : replaced && newRoomIds[0] ? [{ fromRoomId: replaced, toRoomId: newRoomIds[0] }] : [];
  const fromRoomId = extMoves[0]?.fromRoomId ?? replaced ?? lastNightRoomIds[0];
  const toRoomId = extMoves[0]?.toRoomId ?? newRoomIds[0] ?? null;
  if (!fromRoomId) throw new ValidationError("This booking has no room on its last night to extend");
  // The extension's own quotation refuses a rate under the minimum unless the GM or an admin makes it;
  // asked before the walk starts, which then cannot stop half way (2026-11-25).
  if (Array.isArray(req.roomCompositions)) {
    await enforceNewRoomsFloor(prisma, req.entryId, req.roomCompositions as unknown as RoomCompositionServiceInput[], new Set(newRoomIds), actor.actorLevel);
  }

  const outcome = await changeRoomToNewSegment(prisma, actor, {
    entryId: req.entryId,
    fromRoomId,
    ...(toRoomId ? { toRoomId } : {}),
    reason: reason?.trim() || req.reason || undefined,
    roomCompositions: Array.isArray(req.roomCompositions) ? (req.roomCompositions as unknown as RoomCompositionServiceInput[]) : undefined,
    ...(req.requestedDiscount !== null && req.requestedDiscount !== undefined
      ? { requestedDiscount: req.requestedDiscount as { discountPercent?: number; discountAmount?: number; discountBasis: string } }
      : {}),
    extension: {
      requestId: req.id,
      priorCheckOutDate: req.priorCheckOutDate,
      newCheckOutDate: req.newCheckOutDate,
      extraNights,
      moves: extMoves,
    },
  });

  const now = new Date();
  const committed = !outcome.walk.blocked;
  const updated = await prisma.stayExtensionRequest.update({
    where: { id: req.id },
    data: {
      outcome: outcome as unknown as Prisma.InputJsonValue,
      ...(committed ? { state: "COMMITTED", committedAt: now, committedBy: actor.actorId } : {}),
    },
  });
  await prisma.traceEvent
    .create({
      data: {
        eventType: committed ? "STAY_EXTENSION.COMMITTED" : "STAY_EXTENSION.COMMIT_BLOCKED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "StayExtensionRequest",
        entityId: req.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: Stage.S7,
        inquiryId: req.entry.inquiryId,
        entryId: req.entryId,
        payload: {
          entryId: req.entryId,
          newCheckOutDate: req.newCheckOutDate.toISOString(),
          newSegmentNumber: outcome.newSegmentNumber,
          quotationId: outcome.quotationId,
          pricing: outcome.pricing,
          walk: outcome.walk,
        } as Prisma.InputJsonValue,
        createdBy: actor.actorId,
      },
    })
    .catch(() => {});
  await cancelHoldTimer(prisma, req.entryId, actor.actorId, "STAY_EXTENSION_COMMITTED");
  let nightsGone: { posted: string[]; notPosted: string[] } = { posted: [], notPosted: [] };
  if (committed) {
    // SIG-S7 §3.3: the extra nights get their night-audit clocks; the checkout timer re-keys.
    await registerNightAuditTimers(prisma, req.entryId, actor.actorId).catch(() => {});
    await cancelEntryTimersByCode(prisma, {
      entryId: req.entryId,
      timerCodes: ["CHECKOUT_TIME_W26"],
      cancelledBy: actor.actorId,
      cancelledReason: "STAY_EXTENSION_COMMITTED",
    }).catch(() => {});
    nightsGone = await postExtensionNightsAlreadyEnded(prisma, actor, req.entryId, req.priorCheckOutDate, req.newCheckOutDate);
  }
  return { request: updated, outcome, nightsGone };
}

/**
 * The extension's nights that have already ended go on the bill when it is made (2026-12-04).
 *
 * The clocks above run for the nights to come; a night already over has no clock, and the hotel's run
 * for it went by while this booking held no room that night. ENT-20261122-0003's stay ended on 28 Nov,
 * the guests stayed, and the extension over 28 Nov–4 Dec was made on 30 Nov: 28 and 29 Nov were never
 * charged (Nu 20,328.00) and settlement refused. Each such night is posted now by the booking's own night
 * run — the same lines, the same rule and the same history line as the desk's Post it — at the figures the
 * extension froze. A night that cannot be posted stays missing; the nights card and the move to
 * Check-out name it.
 */
async function postExtensionNightsAlreadyEnded(
  prisma: PrismaClient,
  actor: Actor,
  entryId: string,
  priorCheckOut: Date,
  newCheckOut: Date,
): Promise<{ posted: string[]; notPosted: string[] }> {
  const nights = extensionNightsAlreadyEnded(priorCheckOut, newCheckOut).map((ymd) => utcMidnight(ymd));
  if (!nights.length) return { posted: [], notPosted: [] };
  const onBill = await bookingNightsOnBill(prisma, entryId, nights);
  const posted: string[] = [];
  const notPosted: string[] = [];
  for (const n of nights) {
    const ymd = n.toISOString().slice(0, 10);
    if (onBill.get(ymd)) continue;
    try {
      const out = await runNightAuditForEntry(prisma, actor.actorId, { operatingDate: ymd, entryId }, { actorLevel: actor.actorLevel, cause: "EXTENSION" });
      if (out.posted > 0) posted.push(ymd);
    } catch {
      notPosted.push(ymd);
    }
  }
  return { posted, notPosted };
}

/** The extension's nights that have already ended on the hotel's calendar — posted when it is made. */
export function extensionNightsAlreadyEnded(priorCheckOut: Date, newCheckOut: Date): string[] {
  const today = hotelTodayUtc().getTime();
  const out: string[] = [];
  for (let t = utcMidnight(isoDay(priorCheckOut)).getTime(); t < Math.min(newCheckOut.getTime(), today); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export async function listStayExtensions(prisma: PrismaClient, entryId: string) {
  const rows = await prisma.stayExtensionRequest.findMany({
    where: { entryId },
    orderBy: { createdAt: "desc" },
    include: { interimPayment: { include: { invoice: { select: { id: true, state: true, dispatchedAt: true, totalAmount: true } }, payments: { select: { amount: true } } } } },
  });
  return rows.map((r) => ({
    ...r,
    interimPayment: r.interimPayment
      ? {
          ...r.interimPayment,
          askValue: r.interimPayment.askValue != null ? Number(r.interimPayment.askValue) : null,
          projectedTotal: r.interimPayment.projectedTotal != null ? Number(r.interimPayment.projectedTotal) : null,
          receivedAtRequest: r.interimPayment.receivedAtRequest != null ? Number(r.interimPayment.receivedAtRequest) : null,
          dueNow: r.interimPayment.dueNow != null ? Number(r.interimPayment.dueNow) : null,
          receivedAgainstAsk: Number(r.interimPayment.payments.reduce((acc, p) => acc + Number(p.amount), 0).toFixed(2)),
          invoice: r.interimPayment.invoice ? { ...r.interimPayment.invoice, totalAmount: r.interimPayment.invoice.totalAmount != null ? Number(r.interimPayment.invoice.totalAmount) : null } : null,
          payments: undefined,
        }
      : null,
  }));
}

/**
 * The rooms an extension brings into the booking, under their type's minimum rate (2026-11-25): only
 * the GM or an admin may sell below it, unless this booking already agreed that price for the type.
 * The rooms already in the booking are left out — their rates were agreed when they were booked.
 */
async function enforceNewRoomsFloor(
  prisma: PrismaClient,
  entryId: string,
  compositions: RoomCompositionServiceInput[],
  newRoomIds: Set<string>,
  actorLevel: string | null | undefined,
): Promise<void> {
  if (mayPriceBelowMsr(actorLevel)) return;
  const rows = compositions.filter((c) => newRoomIds.has(c.roomId));
  if (rows.length === 0) return;
  const below = await belowFloorRoomsOf(
    prisma,
    entryId,
    rows.map((c) => ({ roomId: c.roomId, negotiatedRoomRate: c.negotiatedRoomRate != null ? Number(c.negotiatedRoomRate) : null, ratePackageId: c.ratePackageId ?? null, isFoc: c.isFoc ?? null })),
  );
  if (below.length === 0) return;
  const agreed = await agreedRatesByType(prisma, entryId);
  const uncovered = below.filter((r) => {
    const a = agreed.get(r.roomTypeId);
    return !(a && r.rate >= a.rate);
  });
  if (uncovered.length === 0) return;
  throw new PolicyGateBlockedError(
    "MSR_BREACH",
    `${belowMsrRefusalWords(uncovered).replace(/\.\s*$/, "")} — charge the room's own rate, or ask the GM to keep the guest's rate`,
  );
}

/**
 * Extend the stay in one press (2026-11-25, operator: "need option to not pay and pay during the last
 * check out as well, but if paying, we need the proper payment fields"):
 *   NOW — the guest pays at the desk: the nights are held, the bill for them is made and recorded as
 *         handed over (nothing emailed), the payment recorded with its method, bank and journal
 *         number, and the stay extended;
 *   CHECKOUT — nothing now: the nights are held with no bill and the stay extended at once; the
 *         extra nights go on the bill for check-out.
 * Each step is the ordinary one with every check it has. The payment's bank and journal number are
 * checked before anything is held. A step refused after the hold leaves the extension where it
 * stopped (held, or paid) for the desk to finish, and says so.
 */
export async function extendStayNow(
  prisma: PrismaClient,
  actor: Actor,
  entryId: string,
  input: Omit<Parameters<typeof requestStayExtension>[3], "payAt" | "ask"> & {
    payAt: "NOW" | "CHECKOUT";
    ask?: InterimAsk | null;
    payment?: { paymentMethod: string; bankName?: string | null; journalNumber?: string | null; notes?: string | null } | null;
  },
): Promise<{
  request: unknown;
  outcome: RoomChangeOutcome | null;
  paid: number | null;
  stoppedAt: "PAYMENT" | "EXTEND" | null;
  message: string | null;
  /** Extra nights already over, posted with the extension (2026-12-04). */
  nightsGone?: { posted: string[]; notPosted: string[] };
}> {
  requireFom(actor, "extend a stay");
  if (input.payAt === "NOW") {
    if (!input.ask) throw new ValidationError("Say what the guest pays now");
    if (!input.payment?.paymentMethod?.trim()) throw new ValidationError("Say how the guest paid");
    await cleanPaymentBank(prisma, { method: input.payment.paymentMethod, bankName: input.payment.bankName, journalNumber: input.payment.journalNumber });
  }
  const held = await requestStayExtension(prisma, actor, entryId, { ...input, ask: input.payAt === "NOW" ? input.ask! : null, payAt: input.payAt });
  let paid: number | null = null;
  if (input.payAt === "NOW" && held.interim) {
    const amount = Number(held.interim.dueNow ?? 0);
    try {
      await recordInterimPayment(
        prisma,
        actor,
        held.interim.id,
        {
          amount,
          paymentMethod: input.payment!.paymentMethod,
          bankName: input.payment!.bankName ?? null,
          journalNumber: input.payment!.journalNumber ?? null,
          notes: input.payment!.notes?.trim() || `Paid at the desk for the stay to ${isoDay(held.request.newCheckOutDate)}`,
        },
        { atDesk: true },
      );
      paid = amount;
    } catch (e) {
      return { request: held.request, outcome: null, paid: null, stoppedAt: "PAYMENT", message: e instanceof Error ? e.message : "The payment could not be recorded" };
    }
  }
  try {
    const done = await commitStayExtension(prisma, actor, held.request.id, input.reason ?? null);
    return { request: done.request, outcome: done.outcome, paid, stoppedAt: null, message: null, nightsGone: done.nightsGone };
  } catch (e) {
    return { request: held.request, outcome: null, paid, stoppedAt: "EXTEND", message: e instanceof Error ? e.message : "The stay could not be extended" };
  }
}
