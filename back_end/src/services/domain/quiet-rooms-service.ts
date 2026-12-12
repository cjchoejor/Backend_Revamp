/**
 * Rooms the system chooses quietly (2026-10-28, docs/room-types-until-arrival.md, stages 2–5).
 *
 * A booking picked BY TYPE keeps "booking rooms" on its seal (`optionSelected.bookingRooms`): each
 * night a type, and the real room the system put it in. Until the rooms are handed out at Arrival,
 * the system may move such a room to another room of the same type when that lets a booking fit.
 *
 * A QUIET MOVE takes all of one booking's nights in one room to one other room of the same type,
 * and rewrites that booking's own records in one go — the pick in force, its provisional block,
 * its committed hold, its live quotations, its bed plan. Nothing else changes: the same type means
 * the same rate, so no figure moves, and no new pass, quotation or voucher is made. The quotation
 * and the proforma name rooms by type (2026-10-28), so no paper a guest holds names the old room.
 * The reservation's frozen copy is not rewritten (it is immutable); every reader takes the
 * quotation first, and the rooms are confirmed at Arrival from the pick.
 *
 * Which rooms are fixed: a room the desk or the guest chose, every room of a booking picked before
 * booking rooms existed, and every room once Arrival has assigned it.
 */
import { Prisma, type PrismaClient, type Stage } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { hotelCalendarYmd, listNightYmdsUtc, utcDateOnly } from "../../lib/stay-dates.js";
import { sealAsPerNight } from "../../lib/option-selected-reader.js";
import {
  bookingRoomRuns,
  bookingRoomsFromCounts,
  fixAllBookingRooms,
  readBookingRooms,
  relabelJson,
  roomUnitsOf,
  sealFromBookingRooms,
  sealHasBookingRooms,
  type BookingRoom,
} from "../../lib/booking-rooms.js";
import { placeStays, type PlacementItem } from "../../lib/room-placement.js";
import { applyRoomFlagRepairs, planRoomFlagRepairs } from "../../lib/room-flag-repair.js";
import { buildWorld, checkBookingRooms, currentPassSeal, sealSelect, type BookingRoomsAnswer, type World } from "./room-placement-service.js";
import { selectOption } from "./s1-availability-service.js";
import { carryBedsToNewRooms, readBedsBefore } from "./entry-bed-plan-service.js";

type Actor = { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" };

const QUIET_STAGES: Stage[] = ["S1", "S2", "S3", "S4", "S5"];

const entrySelect = {
  id: true,
  inquiryId: true,
  currentStage: true,
  status: true,
  checkInDate: true,
  checkOutDate: true,
  numberOfRooms: true,
  ...sealSelect,
  roomAssignments: { select: { id: true }, take: 1 },
} as const;

/**
 * Rewrite one booking's records with `map` (old room id → new). Inside the caller's transaction.
 */
export async function relabelEntryRoomsTx(
  tx: Prisma.TransactionClient,
  entryId: string,
  map: Map<string, string>,
  meta: Actor & { reason: string; forEntryId?: string | null; roomNumbers: Map<string, string> },
): Promise<void> {
  if (map.size === 0) return;
  const entry = await tx.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      inquiryId: true,
      currentStage: true,
      bedPlan: true,
      carryOver: true,
      segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { id: true } },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  const segId = entry.segments[0]?.id ?? null;
  const swap = <T>(v: T): T => relabelJson(v, map, meta.roomNumbers) as T;

  // The pick in force (the pass's newest sealed one).
  const seal = await tx.availabilityConfiguration.findFirst({
    where: { entryId, sealedAt: { not: null }, optionSelected: { not: Prisma.DbNull }, ...(segId ? { OR: [{ segmentId: segId }, { segmentId: null }] } : {}) },
    orderBy: { sealedAt: "desc" },
    select: { id: true, optionSelected: true },
  });
  if (seal?.optionSelected) {
    await tx.availabilityConfiguration.update({ where: { id: seal.id }, data: { optionSelected: swap(seal.optionSelected) as Prisma.InputJsonValue } });
  }
  // Its provisional block and its committed hold.
  for (const h of await tx.speculativeHold.findMany({ where: { entryId, state: "PLACED" }, select: { id: true, roomId: true, perNightBreakdown: true } })) {
    await tx.speculativeHold.update({
      where: { id: h.id },
      data: {
        roomId: h.roomId ? (map.get(h.roomId) ?? h.roomId) : h.roomId,
        ...(h.perNightBreakdown ? { perNightBreakdown: swap(h.perNightBreakdown) as Prisma.InputJsonValue } : {}),
      },
    });
  }
  const hold = await tx.committedHold.findUnique({ where: { entryId }, select: { id: true, state: true, roomId: true, perNightBreakdown: true } });
  if (hold && (hold.state === "PLACED" || hold.state === "CONFIRMED")) {
    await tx.committedHold.update({
      where: { id: hold.id },
      data: {
        roomId: hold.roomId ? (map.get(hold.roomId) ?? hold.roomId) : hold.roomId,
        ...(hold.perNightBreakdown ? { perNightBreakdown: swap(hold.perNightBreakdown) as Prisma.InputJsonValue } : {}),
      },
    });
  }
  // Its quotations of this pass — the price rows keep their figures, only the room is relabelled. A
  // lapsed one counts: a booking reserved before the clocks stopped at Reserve still reads its rows
  // from it, and left behind it would name a room the booking no longer has.
  if (segId) {
    for (const q of await tx.quotation.findMany({ where: { entryId, segmentId: segId, state: { in: ["DRAFT", "SENT", "ACCEPTED", "EXPIRED"] } }, select: { id: true, commercialTerms: true } })) {
      await tx.quotation.update({ where: { id: q.id }, data: { commercialTerms: swap(q.commercialTerms) as Prisma.InputJsonValue } });
    }
  }
  await tx.entry.update({
    where: { id: entryId },
    data: {
      ...(entry.bedPlan ? { bedPlan: swap(entry.bedPlan) as Prisma.InputJsonValue } : {}),
      ...(entry.carryOver ? { carryOver: swap(entry.carryOver) as Prisma.InputJsonValue } : {}),
    },
  });
  const moves = [...map.entries()].map(([from, to]) => ({
    fromRoomId: from,
    toRoomId: to,
    fromRoomNumber: meta.roomNumbers.get(from) ?? from,
    toRoomNumber: meta.roomNumbers.get(to) ?? to,
  }));
  await tx.traceEvent.create({
    data: {
      eventType: "BOOKING_ROOMS.QUIET_MOVED",
      actorId: meta.actorId,
      actorLevel: meta.actorLevel,
      entityType: "Entry",
      entityId: entryId,
      operation: "UPDATE",
      timestamp: new Date(),
      stageContext: entry.currentStage,
      inquiryId: entry.inquiryId,
      entryId,
      payload: { moves, reason: meta.reason, forEntryId: meta.forEntryId ?? null } as Prisma.InputJsonValue,
    },
  });
}

/** Apply every booking's relabel in one transaction, then put the rooms' flags right. */
async function applyQuietMoves(
  prisma: PrismaClient,
  maps: Map<string, Map<string, string>>,
  meta: Actor & { reason: string; forEntryId: string | null; roomNumbers: Map<string, string> },
): Promise<void> {
  const touched = new Set<string>();
  for (const m of maps.values()) for (const [a, b] of m) touched.add(a).add(b);
  if (touched.size === 0) return;
  // Each booking's beds as they were to be — carried to the rooms the move gives them (2026-10-29).
  const bedsBefore = new Map<string, Awaited<ReturnType<typeof readBedsBefore>>>();
  for (const entryId of maps.keys()) bedsBefore.set(entryId, await readBedsBefore(prisma, entryId));
  await prisma.$transaction(
    async (tx) => {
      for (const [entryId, map] of maps) {
        await relabelEntryRoomsTx(tx, entryId, map, { ...meta, forEntryId: entryId === meta.forEntryId ? null : meta.forEntryId });
      }
    },
    { timeout: 30_000 },
  );
  for (const [entryId, map] of maps) await carryBedsToNewRooms(prisma, entryId, bedsBefore.get(entryId) ?? new Map(), map);
  const plan = await planRoomFlagRepairs(prisma, { roomIds: [...touched], fillFree: true });
  if (plan.plan.length > 0) await applyRoomFlagRepairs(prisma, plan.plan, plan.today);
}

function addMove(maps: Map<string, Map<string, string>>, entryId: string, from: string, to: string) {
  if (from === to) return;
  const m = maps.get(entryId) ?? new Map<string, string>();
  m.set(from, to);
  maps.set(entryId, m);
}

type Loaded = NonNullable<Awaited<ReturnType<typeof loadEntry>>>;
async function loadEntry(prisma: PrismaClient, entryId: string) {
  return prisma.entry.findUnique({ where: { id: entryId }, select: entrySelect });
}

function stayOf(e: Loaded) {
  if (!e.checkInDate || !e.checkOutDate) throw new ValidationError("The booking has no stay dates yet");
  const checkIn = utcDateOnly(e.checkInDate);
  const checkOut = utcDateOnly(e.checkOutDate);
  return { checkIn, checkOut, nights: listNightYmdsUtc(checkIn, checkOut) };
}

/**
 * Place this booking's quiet rooms against the house as it stands, moving other bookings' quiet
 * rooms where that is what lets it fit. Called before a room is claimed (a provisional block, a
 * committed hold) and before the rooms are handed out at Arrival. A booking with no quiet rooms
 * is left as it is. Returns this booking's own relabel (so a caller holding an old room id can
 * follow it), or the refusals when even with moves it cannot fit.
 */
export async function ensureQuietPlacement(
  prisma: PrismaClient,
  entryId: string,
  actor: Actor,
  reason: string,
): Promise<{ changed: boolean; ownMap: Map<string, string>; refusals: string[] }> {
  const none = { changed: false, ownMap: new Map<string, string>(), refusals: [] as string[] };
  const e = await loadEntry(prisma, entryId);
  if (!e || !QUIET_STAGES.includes(e.currentStage) || e.roomAssignments.length > 0) return none;
  if (e.status !== "ACTIVE" && e.status !== "PARKED") return none;
  const seal = currentPassSeal(e);
  if (!seal) return none;
  const { checkIn, checkOut } = stayOf(e);
  const world = await buildWorld(prisma, { from: checkIn, to: checkOut, excludeEntryId: entryId });
  // A seal from before booking rooms reads as fixed rooms. It has nothing of its own to move, but
  // another booking's room the system chose may sit on one of them, and moves out of the way here
  // (2026-10-29): the warning box already says such a room is no clash, so the hold must agree.
  const rooms = readBookingRooms(seal, { checkIn, checkOut }, (id) => world.roomTypeOf.get(id));
  const units = roomUnitsOf(rooms);
  if (units.length === 0) return none;

  const maps = new Map<string, Map<string, string>>();
  const refusals: string[] = [];
  for (const typeId of new Set(units.map((u) => u.roomTypeId))) {
    const type = world.chart.roomTypes.find((t) => t.id === typeId);
    if (!type) continue;
    const mine: PlacementItem[] = units
      .filter((u) => u.roomTypeId === typeId)
      .map((u) => ({
        id: `__mine|${u.roomId}`,
        nights: u.nights.map((d) => world.index.get(d)!).filter((i) => i !== undefined),
        fixedRoomId: u.quiet ? null : u.roomId,
        currentRoomId: u.roomId,
        // Before it holds, a room the system chose moves off a room another booking picked, when one
        // nobody picked is free (2026-10-29).
        avoidPicked: u.quiet,
      }));
    const worldItems = world.items.filter((it) => it.roomTypeId === typeId);
    const res = placeStays({ roomIds: type.roomIds, unusable: world.unusable, items: [...worldItems, ...mine], soft: world.soft });
    if (!res.ok) {
      refusals.push(
        res.reason === "COUNT"
          ? `Not enough ${type.name} rooms are free on these nights for this booking`
          : `No ${type.name} room is free on every night of this booking's stay`,
      );
      continue;
    }
    for (const it of mine) if (it.currentRoomId && !it.fixedRoomId) addMove(maps, entryId, it.currentRoomId, res.roomOf.get(it.id)!);
    for (const id of res.moved) {
      const w = worldItems.find((x) => x.id === id);
      if (w?.currentRoomId) addMove(maps, w.entryId, w.currentRoomId, res.roomOf.get(id)!);
    }
  }
  if (refusals.length > 0) return { ...none, refusals };
  if (maps.size === 0) return none;
  await applyQuietMoves(prisma, maps, { ...actor, reason, forEntryId: entryId, roomNumbers: world.roomNumberOf });
  return { changed: true, ownMap: maps.get(entryId) ?? new Map(), refusals: [] };
}

export type SealByTypeInput = {
  configurationId: string;
  perNight: Array<{ date: string; types: Array<{ roomTypeId: string; count: number }> }>;
  fixedRoomIds?: string[];
};

export type SealByTypeAnswer = {
  fits: boolean;
  refusals: string[];
  bookingRooms: BookingRoom[];
  /** The rooms the system would put them in, night by night. */
  perNight: Array<{ date: string; roomIds: string[] }>;
  check: BookingRoomsAnswer | null;
  saved: boolean;
};

/**
 * The Inquiry step's pick BY TYPE — "2 Deluxe Double and 1 Standard Double, every night", with any
 * particular rooms the guest asked for. The system chooses the rooms (one room for each guest's
 * whole stay, moving other bookings' quiet rooms where it must) and saves the pick, the booking
 * rooms on it. `preview` answers the same question and writes nothing.
 */
export async function sealBookingRoomsByType(
  prisma: PrismaClient,
  entryId: string,
  actor: Actor,
  input: SealByTypeInput,
  opts: { preview?: boolean } = {},
): Promise<SealByTypeAnswer> {
  const e = await loadEntry(prisma, entryId);
  if (!e) throw new NotFoundError("Entry");
  if (e.status !== "ACTIVE" && e.status !== "PARKED") throw new ValidationError("This booking has ended — it can no longer be changed");
  if (e.currentStage !== "S1") throw new ValidationError("Rooms are picked by type on the Inquiry step");
  const { checkIn, checkOut, nights } = stayOf(e);
  const cfg = await prisma.availabilityConfiguration.findUnique({ where: { id: input.configurationId }, select: { id: true, entryId: true, isStale: true, searchCriteria: true } });
  if (!cfg || cfg.entryId !== entryId) throw new NotFoundError("AvailabilityConfiguration");
  if (cfg.isStale && !opts.preview) throw new ValidationError("The house's answer is out of date — ask the house again");

  const { answer, world } = await planByType(prisma, e, {
    checkIn,
    checkOut,
    nights,
    asked: e.numberOfRooms ?? 0,
    perNight: input.perNight,
    fixedRoomIds: input.fixedRoomIds,
    previousSeal: currentPassSeal(e),
  });
  if (opts.preview || !answer.fits) return answer;

  // ---- save: first the other bookings' quiet rooms the fit moves, then the pick ------------------
  const maps = new Map<string, Map<string, string>>();
  for (const m of answer.check?.moves ?? []) addMove(maps, m.entryId, m.fromRoomId, m.toRoomId);
  await applyQuietMoves(prisma, maps, { ...actor, reason: "Made way for a booking picked by type", forEntryId: entryId, roomNumbers: world.roomNumberOf });
  const sealed = sealFromBookingRooms(answer.bookingRooms);
  await selectOption(prisma, input.configurationId, actor.actorId, { perNight: answer.perNight }, { skipAvailability: true, bookingRooms: sealed.bookingRooms });
  const typeName = (id: string) => world.typeName.get(id) ?? "room";
  await prisma.traceEvent.create({
    data: {
      eventType: "BOOKING_ROOMS.PICKED_BY_TYPE",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "Entry",
      entityId: entryId,
      operation: "UPDATE",
      timestamp: new Date(),
      stageContext: e.currentStage,
      inquiryId: e.inquiryId,
      entryId,
      payload: {
        perNight: input.perNight.map((n) => ({ date: n.date, types: n.types.filter((t) => t.count > 0).map((t) => ({ type: typeName(t.roomTypeId), count: t.count })) })),
        fixedRooms: (input.fixedRoomIds ?? []).map((id) => world.roomNumberOf.get(id)),
        othersMoved: [...maps.keys()],
      } as Prisma.InputJsonValue,
    },
  });
  return { ...answer, saved: true };
}

/**
 * Rooms by type for a stay that may not be the booking's yet (2026-10-29, operator: "when I click
 * Change the dates, rooms or guests it doesn't show the availability chart like in S1 … adopt the
 * same style for this section in all stages"): the same plan as the Inquiry step's — the counts
 * checked, the system's rooms placed, the other bookings it would move — for the dates and the room
 * count given, before anything is changed. READ-ONLY.
 */
export async function planRoomsByTypeForStay(
  prisma: PrismaClient,
  entryId: string,
  input: {
    checkInDate: string;
    checkOutDate: string;
    numberOfRooms: number;
    perNight: SealByTypeInput["perNight"];
    fixedRoomIds?: string[];
  },
): Promise<SealByTypeAnswer> {
  const e = await loadEntry(prisma, entryId);
  if (!e) throw new NotFoundError("Entry");
  if (e.status !== "ACTIVE" && e.status !== "PARKED") throw new ValidationError("This booking has ended — it can no longer be changed");
  const checkIn = utcDateOnly(new Date(`${input.checkInDate.slice(0, 10)}T00:00:00.000Z`));
  const checkOut = utcDateOnly(new Date(`${input.checkOutDate.slice(0, 10)}T00:00:00.000Z`));
  if (!(checkOut > checkIn)) throw new ValidationError("The check-out has to be after the check-in");
  const { answer } = await planByType(prisma, e, {
    checkIn,
    checkOut,
    nights: listNightYmdsUtc(checkIn, checkOut),
    asked: input.numberOfRooms,
    perNight: input.perNight,
    fixedRoomIds: input.fixedRoomIds,
    previousSeal: currentPassSeal(e),
  });
  return answer;
}

/** The other bookings' quiet rooms a plan moves to make way — moved now, before the plan is sealed. */
export async function applyPlanMoves(
  prisma: PrismaClient,
  answer: SealByTypeAnswer,
  actor: Actor,
  entryId: string,
): Promise<number> {
  const maps = new Map<string, Map<string, string>>();
  const numbers = new Map<string, string>();
  for (const m of answer.check?.moves ?? []) {
    if (m.entryId === entryId) continue;
    addMove(maps, m.entryId, m.fromRoomId, m.toRoomId);
    numbers.set(m.fromRoomId, m.fromRoomNumber);
    numbers.set(m.toRoomId, m.toRoomNumber);
  }
  if (maps.size === 0) return 0;
  await applyQuietMoves(prisma, maps, { ...actor, reason: "Made way for a booking's rooms picked by type", forEntryId: entryId, roomNumbers: numbers });
  return maps.size;
}

/** The counts → booking rooms → the system's rooms placed, against the house as it stands. */
async function planByType(
  prisma: PrismaClient,
  e: Loaded,
  input: {
    checkIn: Date;
    checkOut: Date;
    nights: string[];
    asked: number;
    perNight: SealByTypeInput["perNight"];
    fixedRoomIds?: string[];
    previousSeal: unknown;
  },
): Promise<{ answer: SealByTypeAnswer; world: World }> {
  const entryId = e.id;
  const { checkIn, checkOut, nights, asked } = input;
  const world = await buildWorld(prisma, { from: checkIn, to: checkOut, excludeEntryId: entryId });
  const typeName = (id: string) => world.typeName.get(id) ?? "room";

  // ---- the counts, night by night ---------------------------------------------------------------
  const refusals: string[] = [];
  const counts = new Map<string, Map<string, number>>();
  const given = new Map(input.perNight.map((n) => [n.date.slice(0, 10), n.types] as const));
  for (const date of nights) {
    const types = given.get(date);
    if (!types) {
      refusals.push(`No rooms are set for ${dayWords(date)}`);
      continue;
    }
    const m = new Map<string, number>();
    for (const t of types) {
      if (!world.typeName.has(t.roomTypeId)) {
        refusals.push("A room type the house does not sell was picked");
        continue;
      }
      const c = Math.max(0, Math.floor(Number(t.count) || 0));
      if (c > 0) m.set(t.roomTypeId, (m.get(t.roomTypeId) ?? 0) + c);
    }
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    if (asked > 0 && total !== asked) refusals.push(`On ${dayWords(date)} ${total} ${total === 1 ? "room is" : "rooms are"} set — the booking asks for ${asked}`);
    counts.set(date, m);
  }
  for (const d of given.keys()) if (!nights.includes(d)) refusals.push(`${dayWords(d)} is not a night of the stay`);

  // ---- particular rooms the guest asked for ------------------------------------------------------
  const fixed: Array<{ roomId: string; roomTypeId: string }> = [];
  for (const roomId of [...new Set(input.fixedRoomIds ?? [])]) {
    const t = world.roomTypeOf.get(roomId);
    if (!t) {
      refusals.push("A room asked for is not one the house sells");
      continue;
    }
    fixed.push({ roomId, roomTypeId: t });
  }
  for (const date of nights) {
    const m = counts.get(date) ?? new Map<string, number>();
    const fixedOfType = new Map<string, number>();
    for (const f of fixed) fixedOfType.set(f.roomTypeId, (fixedOfType.get(f.roomTypeId) ?? 0) + 1);
    for (const [t, n] of fixedOfType) {
      if ((m.get(t) ?? 0) < n) {
        const rooms = fixed.filter((f) => f.roomTypeId === t).map((f) => world.roomNumberOf.get(f.roomId)).join(", ");
        refusals.push(
          (m.get(t) ?? 0) === 0
            ? `Room ${rooms} ${n === 1 ? "is" : "are"} kept for the guest, but no ${typeName(t)} is set on ${dayWords(date)} — set at least ${n}`
            : `Room ${rooms} ${n === 1 ? "is" : "are"} kept for the guest, but only ${m.get(t)} ${typeName(t)} ${m.get(t) === 1 ? "is" : "are"} set on ${dayWords(date)} — set at least ${n}`,
        );
      }
    }
  }

  const prevSeal = input.previousSeal;
  const previous = sealHasBookingRooms(prevSeal) ? readBookingRooms(prevSeal, { checkIn, checkOut }, (id) => world.roomTypeOf.get(id)) : null;
  const bookingRooms = refusals.length > 0 ? [] : bookingRoomsFromCounts({ nights, counts, fixed, previous });

  let check: BookingRoomsAnswer | null = null;
  let placedRooms: BookingRoom[] = bookingRooms;
  if (refusals.length === 0) {
    check = checkBookingRooms(world, bookingRooms, nights, { proposed: true, readAsFixed: false });
    refusals.push(...check.refusals);
    if (check.fits) {
      // Each run in the room the check put it in.
      const placedFor = new Map<string, string>(); // key|night -> room
      for (const r of check.rooms) for (const run of r.runs) for (const n of run.nights) if (run.placedRoomId) placedFor.set(`${r.key}|${n}`, run.placedRoomId);
      placedRooms = bookingRooms.map((r) => ({ key: r.key, nights: r.nights.map((n) => ({ ...n, roomId: placedFor.get(`${r.key}|${n.date}`) ?? n.roomId })) }));
      // The system never chooses a room with an open fault quietly.
      const faulty = new Set(world.chart.rooms.filter((r) => r.faultOpen).map((r) => r.id));
      for (const r of placedRooms) {
        for (const n of r.nights) {
          if (!n.fixed && n.roomId && faulty.has(n.roomId)) {
            refusals.push(`On ${dayWords(n.date)} the only ${typeName(n.roomTypeId)} left is Room ${world.roomNumberOf.get(n.roomId)}, which has a fault reported — pick it by number to take it`);
            break;
          }
        }
      }
    }
  }
  const dedup = [...new Set(refusals)];
  const perNight = nights.map((date) => ({
    date,
    roomIds: placedRooms.flatMap((r) => r.nights.filter((n) => n.date === date && n.roomId).map((n) => n.roomId!)),
  }));
  const answer: SealByTypeAnswer = { fits: dedup.length === 0, refusals: dedup, bookingRooms: placedRooms, perNight, check, saved: false };
  return { answer, world };
}

/**
 * The desk chooses the booking's rooms itself, before the rooms are handed out — "give them 305
 * instead of 304" (same type). Several at once when the desk moves several rooms on the chart. Each
 * room given becomes fixed; a booking holding the chosen room quietly on those nights is moved out
 * of the way (into the room left, or wherever it fits). A room of another type is a room change, as
 * before. All the rooms are placed together, so moving a booking's rooms along by one row works.
 */
export async function chooseQuietRooms(
  prisma: PrismaClient,
  entryId: string,
  actor: Actor,
  picks: Array<{ fromRoomId: string; toRoomId: string }>,
): Promise<{ moved: boolean; othersMoved: number; given: Array<{ fromRoomId: string; toRoomId: string; toRoomNumber: string | null }> }> {
  if (picks.length === 0) throw new ValidationError("Name a room to give");
  const e = await loadEntry(prisma, entryId);
  if (!e) throw new NotFoundError("Entry");
  if (!QUIET_STAGES.includes(e.currentStage)) throw new ValidationError("Rooms are chosen this way only until they are handed out at Arrival");
  if (e.roomAssignments.length > 0) throw new ValidationError("The rooms are already handed out — change a room through the room change");
  const { checkIn, checkOut } = stayOf(e);
  const world = await buildWorld(prisma, { from: checkIn, to: checkOut, excludeEntryId: entryId });
  const plan = planChosenRooms(e, world, picks);
  const maps = new Map<string, Map<string, string>>();
  for (const [from, to] of plan.ownMap) addMove(maps, entryId, from, to);
  for (const m of plan.others) addMove(maps, m.entryId, m.fromRoomId, m.toRoomId);
  await applyQuietMoves(prisma, maps, { ...actor, reason: "The desk chose the room", forEntryId: entryId, roomNumbers: world.roomNumberOf });
  // The rooms the desk chose are fixed from now on.
  await markRoomsFixed(prisma, entryId, picks.map((p) => p.toRoomId));
  return {
    moved: true,
    othersMoved: new Set(plan.others.map((m) => m.entryId)).size,
    given: picks.map((p) => ({ ...p, toRoomNumber: world.roomNumberOf.get(p.toRoomId) ?? null })),
  };
}

/**
 * A one-room booking handed a room other than the one it holds, at Arrival (2026-11-03, operator: "when
 * I click on move room, it shows no distribution"). The room moves first, as any room given does: the
 * pick, the hold, the quotation's rows and the bed plan go with it, so the room is handed out with its
 * guests and its figures. Without this the row froze nothing and the night audit billed the flat rate:
 * priced Nu 3,118.50, billed Nu 2,079.00, the extra bed never charged. The same check decides whether
 * the room can be had: another booking's room the system chose makes way, one chosen by number or
 * already handed out refuses it, in words. Before this nothing checked, and a reserved room was accepted.
 */
export async function moveBookingToRoomHandedOut(prisma: PrismaClient, actor: Actor, entryId: string, toRoomId: string): Promise<void> {
  const e = await loadEntry(prisma, entryId);
  if (!e || e.currentStage !== "S5" || e.roomAssignments.length > 0 || !e.checkInDate || !e.checkOutDate) return;
  const seal = currentPassSeal(e);
  const held = new Set((sealAsPerNight(seal, stayOf(e)) ?? []).flatMap((n) => n.roomIds.map((x) => x.roomId)));
  if (held.size === 0) {
    const hold = await prisma.committedHold.findUnique({ where: { entryId }, select: { roomId: true } });
    if (hold?.roomId) held.add(hold.roomId);
  }
  if (held.size === 0 || held.has(toRoomId)) return;
  if (held.size > 1) throw new ValidationError("This booking holds more than one room — double-click the room in the table to give it another");
  const [fromRoomId] = held;
  if (sealHasBookingRooms(seal)) {
    await chooseQuietRooms(prisma, entryId, actor, [{ fromRoomId, toRoomId }]);
    return;
  }
  // Picked by number: the same two steps, without the booking rooms a seal by type carries.
  await makeWayForRoom(prisma, actor, { entryId, fromRoomId, toRoomId });
  const rows = await prisma.room.findMany({ where: { id: { in: [fromRoomId, toRoomId] } }, select: { id: true, roomNumber: true } });
  await applyQuietMoves(prisma, new Map([[entryId, new Map([[fromRoomId, toRoomId]])]]), {
    ...actor,
    reason: "The desk picked another room of the type at Arrival",
    forEntryId: null,
    roomNumbers: new Map(rows.map((r) => [r.id, r.roomNumber])),
  });
}

/** One room given — the form the Rooms tab uses. */
export async function chooseQuietRoom(
  prisma: PrismaClient,
  entryId: string,
  actor: Actor,
  input: { fromRoomId: string; toRoomId: string },
): Promise<{ moved: boolean; othersMoved: number }> {
  const out = await chooseQuietRooms(prisma, entryId, actor, [input]);
  return { moved: out.moved, othersMoved: out.othersMoved };
}

type ChosenPlan = {
  /** This booking's rooms, old → new (the chosen ones and any quiet ones placed around them). */
  ownMap: Map<string, string>;
  /** Other bookings' quiet rooms moved out of the way. */
  others: Array<{ entryId: string; fromRoomId: string; toRoomId: string }>;
};

/** Place this booking's rooms with `picks` fixed — the one rule the act and the choices list share. Throws in words. */
function planChosenRooms(e: Loaded, world: World, picks: Array<{ fromRoomId: string; toRoomId: string }>): ChosenPlan {
  const seal = currentPassSeal(e);
  const { checkIn, checkOut } = stayOf(e);
  const rooms = sealHasBookingRooms(seal) ? readBookingRooms(seal, { checkIn, checkOut }, (id) => world.roomTypeOf.get(id)) : null;
  if (!rooms) throw new ValidationError("This booking's rooms were picked by number — change a room through the room change");
  const units = roomUnitsOf(rooms);
  const froms = new Set<string>();
  const tos = new Set<string>();
  const num = (id: string) => world.roomNumberOf.get(id) ?? "?";
  for (const p of picks) {
    const unit = units.find((u) => u.roomId === p.fromRoomId);
    if (!unit) throw new ValidationError("That room is not one of this booking's rooms");
    if (froms.has(p.fromRoomId)) throw new ValidationError(`Room ${num(p.fromRoomId)} is named twice`);
    if (tos.has(p.toRoomId)) throw new ValidationError(`Two rooms cannot both go to Room ${num(p.toRoomId)}`);
    froms.add(p.fromRoomId);
    tos.add(p.toRoomId);
    if (p.fromRoomId === p.toRoomId) throw new ValidationError(`Room ${num(p.toRoomId)} is already this room`);
    if (world.roomTypeOf.get(p.toRoomId) !== unit.roomTypeId) throw new ValidationError(`Room ${num(p.toRoomId)} is another room type — change it through the room change`);
  }
  // A room already the booking's may be chosen only when it moves on in the same act.
  for (const p of picks) {
    if (units.some((u) => u.roomId === p.toRoomId) && !froms.has(p.toRoomId)) throw new ValidationError(`Room ${num(p.toRoomId)} is already one of this booking's rooms`);
  }
  const target = new Map(picks.map((p) => [p.fromRoomId, p.toRoomId] as const));
  const ownMap = new Map<string, string>();
  const others: ChosenPlan["others"] = [];
  for (const typeId of new Set(picks.map((p) => world.roomTypeOf.get(p.toRoomId)!))) {
    const type = world.chart.roomTypes.find((t) => t.id === typeId)!;
    const mine: PlacementItem[] = units
      .filter((u) => u.roomTypeId === typeId)
      .map((u) => ({
        id: `__mine|${u.roomId}`,
        nights: u.nights.map((d) => world.index.get(d)!).filter((i) => i !== undefined),
        fixedRoomId: target.get(u.roomId) ?? (u.quiet ? null : u.roomId),
        currentRoomId: u.roomId,
      }));
    const worldItems = world.items.filter((it) => it.roomTypeId === typeId);
    const res = placeStays({ roomIds: type.roomIds, unusable: world.unusable, items: [...worldItems, ...mine] });
    for (const p of picks.filter((x) => world.roomTypeOf.get(x.toRoomId) === typeId)) {
      const clash = res.fixedClashes.find((c) => c.itemIds.includes(`__mine|${p.fromRoomId}`));
      if (clash) {
        const other = clash.itemIds.map((id) => world.items.find((w) => w.id === id)).find(Boolean);
        throw new ValidationError(
          clash.outOfOrder
            ? `Room ${num(p.toRoomId)} is out of order on one of these nights`
            : `Room ${num(p.toRoomId)} is taken by ${other ? world.bookingName.get(other.entryId) : "another booking"}, who chose it by number or already has it — it cannot be moved`,
        );
      }
    }
    if (!res.ok) {
      const sat = [...new Set(worldItems.filter((w) => w.currentRoomId && tos.has(w.currentRoomId)).map((w) => world.bookingName.get(w.entryId) ?? "another booking"))];
      throw new ValidationError(
        sat.length
          ? `${[...tos].map((t) => `Room ${num(t)}`).join(" and ")} ${tos.size === 1 ? "is" : "are"} taken by ${sat.join(" and ")}, and no other ${type.name} is free to move them to`
          : `${[...tos].map((t) => `Room ${num(t)}`).join(" and ")} cannot be given to this booking — no other ${type.name} is free to move the other bookings to`,
      );
    }
    for (const it of mine) if (it.currentRoomId) ownMap.set(it.currentRoomId, res.roomOf.get(it.id)!);
    for (const id of res.moved) {
      const w = worldItems.find((x) => x.id === id);
      if (w?.currentRoomId) others.push({ entryId: w.entryId, fromRoomId: w.currentRoomId, toRoomId: res.roomOf.get(id)! });
    }
  }
  for (const [k, v] of [...ownMap]) if (k === v) ownMap.delete(k);
  return { ownMap, others: others.filter((o) => o.fromRoomId !== o.toRoomId) };
}

/**
 * For the desk's "Give it this room": every other room of the same type over the room's nights, and
 * what giving it would do — free; held as the system's choice by another booking, which is moved to
 * another room of the type; held for a booking that cannot be moved; out of order. Nothing written.
 */
export async function listQuietRoomChoices(prisma: PrismaClient, entryId: string, fromRoomId: string) {
  const e = await loadEntry(prisma, entryId);
  if (!e) throw new NotFoundError("Entry");
  const { checkIn, checkOut } = stayOf(e);
  const world = await buildWorld(prisma, { from: checkIn, to: checkOut, excludeEntryId: entryId });
  const seal = currentPassSeal(e);
  const rooms = sealHasBookingRooms(seal) ? readBookingRooms(seal, { checkIn, checkOut }, (id) => world.roomTypeOf.get(id)) : [];
  const units = roomUnitsOf(rooms);
  const unit = units.find((u) => u.roomId === fromRoomId);
  if (!unit) throw new ValidationError("That room is not one of this booking's rooms");
  const type = world.chart.roomTypes.find((t) => t.id === unit.roomTypeId);
  if (!type) return { typeName: null, choices: [] };
  const own = new Set(units.map((u) => u.roomId));
  const faulty = new Set(world.chart.rooms.filter((r) => r.faultOpen).map((r) => r.id));
  const choices = type.roomIds
    .filter((id) => !own.has(id))
    .map((roomId) => {
      const roomNumber = world.roomNumberOf.get(roomId) ?? "?";
      try {
        const plan = planChosenRooms(e, world, [{ fromRoomId, toRoomId: roomId }]);
        const moves = plan.others.map((o) => ({
          booking: world.bookingName.get(o.entryId) ?? o.entryId,
          fromRoomNumber: world.roomNumberOf.get(o.fromRoomId) ?? "?",
          toRoomNumber: world.roomNumberOf.get(o.toRoomId) ?? "?",
        }));
        return {
          roomId,
          roomNumber,
          available: true,
          fault: faulty.has(roomId),
          moves,
          words: moves.length
            ? `held as the system's choice — ${moves.map((m) => `${m.booking.replace(/ \(ENT-[^)]+\)$/, "")} moves to ${m.toRoomNumber}`).join(", ")}`
            : "free",
        };
      } catch (err) {
        return { roomId, roomNumber, available: false, fault: faulty.has(roomId), moves: [], words: err instanceof Error ? err.message.replace(/^Room \S+ (is )?/, "") : "cannot be given" };
      }
    })
    .sort((a, b) => Number(b.available) - Number(a.available) || a.moves.length - b.moves.length || a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
  return { typeName: type.name, choices };
}

/** The named rooms (or every room) of the booking's booking rooms made fixed — the desk chose them. */
export async function markRoomsFixed(prisma: PrismaClient, entryId: string, roomIds?: string[]): Promise<void> {
  const e = await loadEntry(prisma, entryId);
  if (!e) return;
  const segId = e.segments[0]?.id ?? null;
  const seal = await prisma.availabilityConfiguration.findFirst({
    where: { entryId, sealedAt: { not: null }, ...(segId ? { OR: [{ segmentId: segId }, { segmentId: null }] } : {}) },
    orderBy: { sealedAt: "desc" },
    select: { id: true, optionSelected: true },
  });
  if (!seal?.optionSelected || !sealHasBookingRooms(seal.optionSelected)) return;
  const { checkIn, checkOut } = stayOf(e);
  const rooms = readBookingRooms(seal.optionSelected, { checkIn, checkOut }, () => "x");
  const only = roomIds ? new Set(roomIds) : null;
  const next = only
    ? rooms.map((r) => ({ key: r.key, nights: r.nights.map((n) => (n.roomId && only.has(n.roomId) ? { ...n, fixed: true } : n)) }))
    : fixAllBookingRooms(rooms);
  await prisma.availabilityConfiguration.update({
    where: { id: seal.id },
    data: { optionSelected: { ...(seal.optionSelected as Record<string, unknown>), bookingRooms: next } as Prisma.InputJsonValue },
  });
}

/**
 * For the desk: each of this booking's rooms, whether the system chose it (and may still move it)
 * or it is fixed, and its place in the booking ("Deluxe Double · room 2").
 */
export async function describeBookingRooms(prisma: PrismaClient, entryId: string) {
  const e = await loadEntry(prisma, entryId);
  if (!e) throw new NotFoundError("Entry");
  const seal = currentPassSeal(e);
  const byType = sealHasBookingRooms(seal);
  const movable = byType && QUIET_STAGES.includes(e.currentStage) && e.roomAssignments.length === 0 && (e.status === "ACTIVE" || e.status === "PARKED");
  // At Arrival the system's rooms are a PROPOSAL the desk confirms, so they are named by number
  // there; before it they are named by type (docs/room-types-until-arrival.md).
  const atArrival = e.currentStage === "S5";
  if (!e.checkInDate || !e.checkOutDate) return { byType, movable, atArrival, rooms: [] };
  const checkIn = utcDateOnly(e.checkInDate);
  const checkOut = utcDateOnly(e.checkOutDate);
  const roomRows = await prisma.room.findMany({ select: { id: true, roomNumber: true, roomTypeId: true, roomType: { select: { name: true } } } });
  const info = new Map(roomRows.map((r) => [r.id, r] as const));
  const rooms = readBookingRooms(seal, { checkIn, checkOut }, (id) => info.get(id)?.roomTypeId);
  // "Deluxe Double · room 2": every room of a type numbered in the order of its booking rooms, so a
  // label stays put when the system moves a room AND when the desk fixes another one — the meal
  // plan agreed for "room 2" must still read "room 2" after room 1 is given 206. A guest's own
  // (fixed) room is named by its number but keeps its place in the count; the desk's live labels
  // (`labelsForBookingRooms`) count the same way.
  const keyNo = (roomId: string) =>
    Math.min(...rooms.filter((r) => r.nights.some((n) => n.roomId === roomId)).map((r) => Number(r.key.slice(1)) || 999));
  const units = roomUnitsOf(rooms);
  const perType = new Map<string, number>();
  const out = units
    .sort((a, b) => keyNo(a.roomId) - keyNo(b.roomId) || a.nights[0].localeCompare(b.nights[0]))
    .map((u) => {
      const typeName = info.get(u.roomId)?.roomType?.name ?? "Room";
      const named = byType && u.quiet;
      const k = (perType.get(u.roomTypeId) ?? 0) + 1;
      perType.set(u.roomTypeId, k);
      const n = named ? k : null;
      return {
        roomId: u.roomId,
        roomNumber: info.get(u.roomId)?.roomNumber ?? null,
        roomTypeId: u.roomTypeId,
        typeName,
        nights: u.nights,
        quiet: named && movable,
        ordinal: n,
        label: n != null ? `${typeName} · room ${n}` : `Room ${info.get(u.roomId)?.roomNumber ?? "?"}`,
      };
    });
  return { byType, movable, atArrival, rooms: out, bookingRooms: rooms };
}

/**
 * The desk's name for each room the system chose and may still move — "Deluxe Double · room 1" —
 * keyed by the room behind it. Empty for a booking picked by number, and from Arrival on, where the
 * system's rooms are proposed by number for the desk to confirm. A room number is not a promise before then (docs/room-types-until-arrival.md).
 */
export async function quietRoomLabels(prisma: PrismaClient, entryId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const d = await describeBookingRooms(prisma, entryId);
    if (d.atArrival) return out; // the proposal is named by number
    for (const r of d.rooms) if (r.quiet) out.set(r.roomId, r.label);
  } catch {
    // An unknown booking names no rooms by type; the caller prints numbers as before.
  }
  return out;
}

/**
 * Which rooms a paper to an agency or a company may name by number (2026-11-25, operator: "if chosen
 * room by room no from inquiry itself then if that room was changed by moving or swapping then yes, you
 * can generate the papers with room numbers, but if it was done using roomtype then even if it was
 * swapped or moved dont show the room numbers").
 *
 * Read off the pick the booking was made with at Inquiry — the last seal made while it stood at Inquiry,
 * else its first seal (a booking made by a split or a script has no Inquiry of its own). Never off the
 * rooms as they are now: a room move or a swap fixes the room it lands in, which said nothing about how
 * the guest booked.
 *   - A pick by number (no booking rooms, or every one fixed): every room is named by its number, a room
 *     the hotel moved or swapped included.
 *   - A pick by type: no room is named by number, except a room the guest asked for by number at
 *     Inquiry that the booking still sits in.
 */
export async function paperRoomNumbers(prisma: PrismaClient, entryId: string): Promise<{ all: boolean; rooms: Set<string> }> {
  const [configs, inquiryStays] = await Promise.all([
    prisma.availabilityConfiguration.findMany({
      where: { entryId, sealedAt: { not: null }, optionSelected: { not: Prisma.DbNull } },
      orderBy: { sealedAt: "asc" },
      select: { sealedAt: true, optionSelected: true },
    }),
    prisma.stageDwellRecord.findMany({ where: { entryId, stage: "S1" }, select: { enteredAt: true, exitedAt: true } }),
  ]);
  if (configs.length === 0) return { all: true, rooms: new Set() };
  const now = Date.now();
  const atInquiry = configs.filter((c) =>
    inquiryStays.some((s) => c.sealedAt!.getTime() >= s.enteredAt.getTime() && c.sealedAt!.getTime() <= (s.exitedAt?.getTime() ?? now)),
  );
  const pickCfg = (atInquiry.length ? atInquiry[atInquiry.length - 1] : configs[0])!;
  const pick = pickCfg.optionSelected;
  if (!sealHasBookingRooms(pick)) return { all: true, rooms: new Set() };
  const rooms = readBookingRooms(pick, { checkIn: null, checkOut: null }, () => null);
  const nights = rooms.flatMap((r) => r.nights);
  // Which rooms the guest asked for by number is what the pick by type itself recorded, never the
  // pick's own flags today (2026-12-12, operator, on INQ-20261203-0028's second stay printing its room
  // numbers: "it shouldn't be showing even if its assigned"). Handing the rooms out at Arrival and the
  // desk choosing a room mark rooms on that same pick as chosen (`markRoomsFixed`), which says nothing
  // about how the guest booked.
  const window = inquiryStays.find(
    (s) => pickCfg.sealedAt!.getTime() >= s.enteredAt.getTime() && pickCfg.sealedAt!.getTime() <= (s.exitedAt?.getTime() ?? now),
  );
  const asked = window ? await roomsAskedByNumberAtInquiry(prisma, entryId, window, nights) : null;
  const fixedIds = asked ?? new Set(nights.filter((n) => n.fixed && n.roomId).map((n) => n.roomId!));
  if (nights.length > 0 && nights.every((n) => n.roomId && fixedIds.has(n.roomId))) return { all: true, rooms: new Set() };
  return { all: false, rooms: fixedIds };
}

/**
 * The rooms a pick by type named by number, read off its history: the rooms the guest asked for when
 * the pick was made, and any the desk chose while the booking still stood at Inquiry. Null when the
 * window holds no pick by type (a pick from before its history line, a script's or a split's), and the
 * caller reads the pick's own flags as before.
 */
async function roomsAskedByNumberAtInquiry(
  prisma: PrismaClient,
  entryId: string,
  window: { enteredAt: Date; exitedAt: Date | null },
  nights: Array<{ roomId: string | null }>,
): Promise<Set<string> | null> {
  const lines = await prisma.traceEvent.findMany({
    where: {
      entryId,
      eventType: { in: ["BOOKING_ROOMS.PICKED_BY_TYPE", "BOOKING_ROOMS.QUIET_MOVED"] },
      createdAt: { gte: window.enteredAt, ...(window.exitedAt ? { lte: window.exitedAt } : {}) },
    },
    orderBy: { createdAt: "asc" },
    select: { eventType: true, createdAt: true, payload: true },
  });
  const lastPick = [...lines].reverse().find((l) => l.eventType === "BOOKING_ROOMS.PICKED_BY_TYPE");
  if (!lastPick) return null;
  const numbers = new Set(
    (((lastPick.payload ?? {}) as { fixedRooms?: unknown }).fixedRooms as unknown[] | undefined ?? []).filter((n): n is string => typeof n === "string"),
  );
  const ids = new Set<string>();
  for (const l of lines) {
    if (l.eventType !== "BOOKING_ROOMS.QUIET_MOVED" || l.createdAt < lastPick.createdAt) continue;
    const p = (l.payload ?? {}) as { reason?: string; forEntryId?: string | null; moves?: Array<{ toRoomId?: string }> };
    if (p.reason !== "The desk chose the room" || p.forEntryId !== entryId) continue;
    for (const m of p.moves ?? []) if (m.toRoomId) ids.add(m.toRoomId);
  }
  const pickIds = [...new Set(nights.map((n) => n.roomId).filter((id): id is string => !!id))];
  if (numbers.size > 0 && pickIds.length > 0) {
    for (const r of await prisma.room.findMany({ where: { id: { in: pickIds } }, select: { id: true, roomNumber: true } })) {
      if (numbers.has(r.roomNumber)) ids.add(r.id);
    }
  }
  return ids;
}

function dayWords(ymd: string): string {
  return new Date(`${ymd}T00:00:00.000Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

// Re-exported so callers need only this module.
export type { World };
export { bookingRoomRuns };

/* ------------------------------------------------------------------ Arrival gives a room */

type ArrivalChoice = {
  roomId: string;
  roomNumber: string;
  available: boolean;
  fault: boolean;
  moves: Array<{ booking: string; fromRoomNumber: string; toRoomNumber: string }>;
  words: string;
};

/**
 * Taking `toRoomId` over `nights` for this booking, with every other booking's system-chosen room of
 * the type re-placed around it — the one reading the choices list and the act share. Throws in words
 * when the room is held for a booking that cannot be moved (a room chosen by number, a room handed
 * out at Arrival, a guest in it) or is out of order.
 */
function planMakeWay(
  world: World,
  toRoomId: string,
  nights: string[],
  /** This booking's own rooms — still its own until the room change runs, so nobody is moved into them. */
  ownRoomIds: Iterable<string>,
): Array<{ entryId: string; fromRoomId: string; toRoomId: string }> {
  const typeId = world.roomTypeOf.get(toRoomId);
  const type = typeId ? world.chart.roomTypes.find((t) => t.id === typeId) : null;
  const num = (id: string) => world.roomNumberOf.get(id) ?? "?";
  if (!type) throw new ValidationError("That room is not on the house chart");
  const idx = nights.map((d) => world.index.get(d)).filter((i): i is number => i !== undefined);
  if (idx.length === 0) return [];
  const worldItems = world.items.filter((it) => it.roomTypeId === typeId);
  const mine: PlacementItem = { id: "__mine", nights: idx, fixedRoomId: toRoomId, currentRoomId: null };
  // The world leaves this booking out, so its own rooms read as free — but it still holds them until
  // the room change runs, and moving another booking into one would claim it twice.
  const unusable = new Map(world.unusable);
  const every = new Set(world.chart.nights.map((_, i) => i));
  for (const id of ownRoomIds) if (id !== toRoomId) unusable.set(id, every);
  const res = placeStays({ roomIds: type.roomIds, unusable, items: [...worldItems, mine] });
  const clash = res.fixedClashes.find((c) => c.itemIds.includes("__mine"));
  if (clash) {
    const other = clash.itemIds.map((id) => world.items.find((w) => w.id === id)).find(Boolean);
    throw new ValidationError(
      clash.outOfOrder
        ? `Room ${num(toRoomId)} is out of order on one of these nights`
        : `Room ${num(toRoomId)} is taken by ${other ? world.bookingName.get(other.entryId) : "another booking"}, who chose it by number or already has it — it cannot be moved`,
    );
  }
  if (!res.ok) {
    const sat = [...new Set(worldItems.filter((w) => w.currentRoomId === toRoomId && w.nights.some((n) => idx.includes(n))).map((w) => world.bookingName.get(w.entryId) ?? "another booking"))];
    throw new ValidationError(
      sat.length
        ? `Room ${num(toRoomId)} is taken by ${sat.join(" and ")}, and no other ${type.name} is free to move them to`
        : `Room ${num(toRoomId)} cannot be given — no other ${type.name} is free to move the other bookings to`,
    );
  }
  const moves: Array<{ entryId: string; fromRoomId: string; toRoomId: string }> = [];
  for (const id of res.moved) {
    const w = worldItems.find((x) => x.id === id);
    const to = res.roomOf.get(id);
    if (w?.currentRoomId && to && to !== w.currentRoomId) moves.push({ entryId: w.entryId, fromRoomId: w.currentRoomId, toRoomId: to });
  }
  return moves;
}

/** The nights this booking sleeps in `roomId` from the hotel's today on — its assignment rows, else its pick. */
async function nightsInRoom(prisma: PrismaClient, e: Loaded, roomId: string): Promise<string[]> {
  const { checkIn, checkOut } = stayOf(e);
  const today = hotelCalendarYmd(new Date());
  const rows = await prisma.roomAssignment.findMany({ where: { entryId: e.id, roomId }, select: { startDate: true, endDate: true } });
  let nights: string[] = [];
  if (rows.length) {
    for (const r of rows) nights.push(...listNightYmdsUtc(utcDateOnly(r.startDate ?? checkIn), utcDateOnly(r.endDate ?? checkOut)));
  } else {
    const seal = currentPassSeal(e);
    nights = (sealAsPerNight(seal, { checkIn, checkOut }) ?? []).filter((n) => n.roomIds.some((x) => x.roomId === roomId)).map((n) => n.date.slice(0, 10));
  }
  return [...new Set(nights)].filter((d) => d >= today).sort();
}

/** The window a list of nights spans, for the house chart. */
function windowOf(nights: string[]): { from: Date; to: Date } {
  return {
    from: new Date(`${nights[0]}T00:00:00.000Z`),
    to: new Date(Date.parse(`${nights[nights.length - 1]}T00:00:00.000Z`) + 86_400_000),
  };
}

/**
 * Arrival gives one of the booking's rooms a particular room of its type (2026-10-29, operator: "this
 * is the part where the user sees the other bookings and assigns the room … say another booking
 * reserved the room type Standard Double and the system picked 303 … due to the guest's request the
 * user picked room 303 — the system should prioritize this since it is Arrival, where rooms are
 * assigned, and smart switch the rooms").
 *
 * Every other room of the type over the room's nights, with what taking it would do: free; held as
 * another booking's system choice — that booking moves to another room of the type (the smart
 * switch); held for a booking that cannot be moved. Before the rooms are handed out (`CHOOSE`) the
 * act is the quiet choice (`chooseQuietRooms`); once they are, or when the rooms were picked by
 * number (`ROOM_CHANGE`), it is the room change, other bookings' system rooms moved out of the way
 * first (`makeWayForRoom`). Nothing written.
 */
export async function listArrivalRoomChoices(
  prisma: PrismaClient,
  entryId: string,
  fromRoomId: string,
  /**
   * Only these nights (2026-10-29, operator: "I changed the room … by choosing night one from the
   * drop down, but it also changed night two"): the room for the nights named, the guest keeping it
   * on the others — always the room change, which can put a stay in two rooms.
   */
  onlyNights?: string[] | null,
) {
  const e = await loadEntry(prisma, entryId);
  if (!e) throw new NotFoundError("Entry");
  if (e.currentStage !== "S5") throw new ValidationError("Rooms are given this way at Arrival");
  if (e.status !== "ACTIVE") throw new ValidationError("This booking is not active — resume it first");
  const seal = currentPassSeal(e);
  const allNights = await nightsInRoom(prisma, e, fromRoomId);
  const asked = onlyNights?.length ? allNights.filter((d) => onlyNights.includes(d)) : null;
  if (onlyNights?.length && (!asked || asked.length === 0)) throw new ValidationError("This room is not the booking's on that night");
  const someNights = !!asked && asked.length < allNights.length;
  if (!someNights && sealHasBookingRooms(seal) && e.roomAssignments.length === 0) {
    const out = await listQuietRoomChoices(prisma, entryId, fromRoomId);
    return { mode: "CHOOSE" as const, nights: allNights, ...out };
  }
  const nights = asked ?? allNights;
  if (nights.length === 0) throw new ValidationError("That room is not one of this booking's rooms from today on");
  const world = await buildWorld(prisma, { ...windowOf(nights), excludeEntryId: entryId });
  const typeId = world.roomTypeOf.get(fromRoomId);
  const type = typeId ? world.chart.roomTypes.find((t) => t.id === typeId) : null;
  if (!type) return { mode: "ROOM_CHANGE" as const, nights, typeName: null, choices: [] as ArrivalChoice[] };
  const own = new Set([
    ...(await prisma.roomAssignment.findMany({ where: { entryId }, select: { roomId: true } })).map((r) => r.roomId),
    ...(sealAsPerNight(seal, stayOf(e)) ?? []).flatMap((n) => n.roomIds.map((x) => x.roomId)),
  ]);
  const faulty = new Set(world.chart.rooms.filter((r) => r.faultOpen).map((r) => r.id));
  const choices: ArrivalChoice[] = type.roomIds
    .filter((id) => !own.has(id))
    .map((roomId) => {
      const roomNumber = world.roomNumberOf.get(roomId) ?? "?";
      try {
        const moves = planMakeWay(world, roomId, nights, own).map((o) => ({
          booking: world.bookingName.get(o.entryId) ?? o.entryId,
          fromRoomNumber: world.roomNumberOf.get(o.fromRoomId) ?? "?",
          toRoomNumber: world.roomNumberOf.get(o.toRoomId) ?? "?",
        }));
        return {
          roomId,
          roomNumber,
          available: true,
          fault: faulty.has(roomId),
          moves,
          words: moves.length
            ? `held as the system's choice — ${moves.map((m) => `${m.booking.replace(/ \(ENT-[^)]+\)$/, "")} moves to ${m.toRoomNumber}`).join(", ")}`
            : "free",
        };
      } catch (err) {
        return { roomId, roomNumber, available: false, fault: faulty.has(roomId), moves: [], words: err instanceof Error ? err.message.replace(/^Room \S+ (is )?/, "") : "cannot be given" };
      }
    })
    .sort((a, b) => Number(b.available) - Number(a.available) || a.moves.length - b.moves.length || a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
  return { mode: "ROOM_CHANGE" as const, nights, typeName: type.name, choices };
}

/**
 * Before a room change at Arrival takes `toRoomId` (2026-10-29): every other booking holding it only
 * as the system's choice over these nights is moved to another room of the type, as a quiet move
 * (its records rewritten, the same type and rate, no new pass). Refused in words when the room is
 * held for a booking that cannot be moved. Returns how many bookings moved.
 */
export async function makeWayForRoom(
  prisma: PrismaClient,
  actor: Actor,
  input: { entryId: string; fromRoomId: string; toRoomId: string; nights?: string[] | null },
): Promise<{ othersMoved: number; moves: Array<{ entryId: string; fromRoomNumber: string; toRoomNumber: string }> }> {
  const e = await loadEntry(prisma, input.entryId);
  if (!e) throw new NotFoundError("Entry");
  if (e.currentStage !== "S5") throw new ValidationError("A room is taken this way at Arrival");
  const all = await nightsInRoom(prisma, e, input.fromRoomId);
  // Only the nights the new room takes (a change of one night leaves the others where they are).
  const nights = input.nights?.length ? all.filter((d) => input.nights!.includes(d)) : all;
  if (nights.length === 0) return { othersMoved: 0, moves: [] };
  const world = await buildWorld(prisma, { ...windowOf(nights), excludeEntryId: input.entryId });
  const own = new Set(
    [
      ...(await prisma.roomAssignment.findMany({ where: { entryId: input.entryId }, select: { roomId: true } })).map((r) => r.roomId),
      ...(sealAsPerNight(currentPassSeal(e), stayOf(e)) ?? []).flatMap((n) => n.roomIds.map((x) => x.roomId)),
    ],
  );
  const plan = planMakeWay(world, input.toRoomId, nights, own);
  if (plan.length === 0) return { othersMoved: 0, moves: [] };
  const maps = new Map<string, Map<string, string>>();
  for (const m of plan) addMove(maps, m.entryId, m.fromRoomId, m.toRoomId);
  await applyQuietMoves(prisma, maps, { ...actor, reason: "Arrival took the room for another booking", forEntryId: input.entryId, roomNumbers: world.roomNumberOf });
  return {
    othersMoved: new Set(plan.map((m) => m.entryId)).size,
    moves: plan.map((m) => ({ entryId: m.entryId, fromRoomNumber: world.roomNumberOf.get(m.fromRoomId) ?? "?", toRoomNumber: world.roomNumberOf.get(m.toRoomId) ?? "?" })),
  };
}
