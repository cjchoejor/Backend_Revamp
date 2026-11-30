/**
 * The house by room type, night by night — and whether a booking's rooms fit with one room for each
 * guest's whole stay (2026-10-28, stage 1 of docs/room-types-until-arrival.md).
 *
 * READ-ONLY. Nothing is held, moved or written here; the stages that follow build on this answer.
 *
 * THE HOUSE IS THE CHART'S. The claims are read through `buildRoomChart`, which reads them exactly
 * as the S1 search and the hold gates do (reservations, committed and provisional holds, stay
 * extensions, room moves, guests still in after checkout), so a room this answer calls free is a
 * room the chart paints free. The asking booking's own claims are left out — it is asking about
 * itself. Shadow inventory is not counted (the chart leaves it out); a room with an open fault
 * report counts as the chart counts it.
 *
 * FIXED AND QUIET. Every room another booking holds is FIXED — the system may not touch it — unless
 * that booking is still before Arrival and its seal was written with booking rooms whose room the
 * system chose quietly; those stays may move to another room of the same type to let a booking fit.
 * A seal from before booking rooms has no quiet rooms, so today every claim is fixed and the answer
 * is exactly the chart's (ruling 2026-10-28: bookings already at Negotiation, Set up or Reserve keep
 * their rooms).
 */
import type { PrismaClient, Stage } from "@prisma/client";
import { guestDisplayName } from "../../lib/guest-display-name.js";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { addUtcDays, listNightYmdsUtc, nightsBetweenUtc, utcDateOnly, ymdUtc } from "../../lib/stay-dates.js";
import {
  bookingRoomRuns,
  readBookingRooms,
  roomUnitsOf,
  sealHasBookingRooms,
  type BookingRoom,
  type BookingRoomRun,
  type QuietUnit,
} from "../../lib/booking-rooms.js";
import { maxExtraStays, placeStays, roomsFreeEveryNight, type PlacementItem } from "../../lib/room-placement.js";
import { buildRoomChart, CHART_MAX_NIGHTS, type RoomChart } from "./room-chart-service.js";

const QUIET_KINDS = new Set(["HELD", "PROVISIONAL", "RESERVED"]);
const BEFORE_ARRIVAL: Stage[] = ["S1", "S2", "S3", "S4", "S5"];

const dayLabel = (ymd: string) =>
  new Date(`${ymd}T00:00:00.000Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const nextYmd = (ymd: string) => ymdUtc(addUtcDays(new Date(`${ymd}T00:00:00.000Z`), 1));
/** "1 Dec → 3 Dec": the first night to the morning after the last. */
const spanWords = (nights: string[]) => `${dayLabel(nights[0])} → ${dayLabel(nextYmd(nights[nights.length - 1]))}`;

export type WorldItem = PlacementItem & { entryId: string; roomTypeId: string; quiet: boolean };

export type World = {
  chart: RoomChart;
  /** "YYYY-MM-DD" → night index in the chart's window. */
  index: Map<string, number>;
  roomTypeOf: Map<string, string>;
  roomNumberOf: Map<string, string>;
  typeName: Map<string, string>;
  /** room → nights out of order (window indexes). */
  unusable: Map<string, Set<number>>;
  items: WorldItem[];
  bookingName: Map<string, string>;
  /**
   * Rooms other bookings have picked and do not hold (Inquiry, Negotiation, Set up before the
   * hold): room → window night → weight, 2 for a room chosen by number, 1 for one the system chose.
   * A pick holds nothing — the system only prefers other rooms for its own choices (2026-10-29).
   */
  soft: Map<string, Map<number, number>>;
};

/** A room chosen by number weighs more than one the system chose — moving it away is the guest's loss. */
const PICK_WEIGHT_FIXED = 2;
const PICK_WEIGHT_QUIET = 1;

/** The pass's own sealed pick — an earlier pass's seal is history (the chart's rule). */
export function currentPassSeal(e: {
  segments: Array<{ id: string }>;
  availabilityConfigs: Array<{ segmentId: string | null; optionSelected: unknown }>;
}): unknown {
  const seg = e.segments[0]?.id ?? null;
  return e.availabilityConfigs.find((c) => c.optionSelected != null && (seg == null || c.segmentId == null || c.segmentId === seg))?.optionSelected ?? null;
}

export const sealSelect = {
  segments: { orderBy: { segmentNumber: "desc" as const }, take: 1, select: { id: true } },
  availabilityConfigs: {
    where: { sealedAt: { not: null } },
    orderBy: { sealedAt: "desc" as const },
    take: 3,
    select: { segmentId: true, optionSelected: true },
  },
};

export async function buildWorld(prisma: PrismaClient, input: { from: Date; to: Date; excludeEntryId: string }): Promise<World> {
  let from = input.from;
  let to = input.to;
  for (let pass = 0; ; pass++) {
    const count = nightsBetweenUtc(from, to);
    if (count > CHART_MAX_NIGHTS) throw new ValidationError(`A stay of more than ${CHART_MAX_NIGHTS} nights cannot be checked here`);
    const chart = await buildRoomChart(prisma, { from: ymdUtc(from), nights: count });
    // A room with an open fault report is tried last: the system never chooses one quietly
    // when a sound room of the type is free.
    const faulty = new Set(chart.rooms.filter((r) => r.faultOpen).map((r) => r.id));
    for (const t of chart.roomTypes) t.roomIds = [...t.roomIds.filter((id) => !faulty.has(id)), ...t.roomIds.filter((id) => faulty.has(id))];
    const index = new Map(chart.nights.map((d, i) => [d, i] as const));
    const roomTypeOf = new Map(chart.rooms.map((r) => [r.id, r.roomTypeId] as const));
    const roomNumberOf = new Map(chart.rooms.map((r) => [r.id, r.roomNumber] as const));
    const typeName = new Map(chart.roomTypes.map((t) => [t.id, t.name] as const));
    const unusable = new Map<string, Set<number>>();
    for (const r of chart.rooms) {
      const off = new Set<number>();
      r.outOfOrder?.nights.forEach((o, i) => o && off.add(i));
      if (off.size > 0) unusable.set(r.id, off);
    }
    const bars = chart.bars.filter((b) => b.entryId !== input.excludeEntryId);
    // entry|room|night a booking holds itself — its pick on those nights is that hold, not a pick.
    const heldBy = new Set<string>();
    for (const b of chart.bars)
      for (let d = b.from; d < b.to; d = nextYmd(d)) {
        const i = index.get(d);
        if (i !== undefined) heldBy.add(`${b.entryId}|${b.roomId}|${i}`);
      }

    // cells[entry|room] = the window nights that booking holds on that room
    const cells = new Map<string, Set<number>>();
    for (const b of bars) {
      const key = `${b.entryId}|${b.roomId}`;
      const set = cells.get(key) ?? new Set<number>();
      for (let d = b.from; d < b.to; d = nextYmd(d)) {
        const i = index.get(d);
        if (i !== undefined) set.add(i);
      }
      cells.set(key, set);
    }

    // ---- quiet rooms of bookings not yet given their rooms -----------------------------------
    // A booking's room is the system's to move while the booking is before its rooms are handed
    // out at Arrival (no room assigned yet), no room move is running on it, and its seal says the
    // system chose that room (every night of it quiet).
    const candidateIds = [...new Set(bars.filter((b) => QUIET_KINDS.has(b.kind)).map((b) => b.entryId))];
    const candidates = candidateIds.length
      ? await prisma.entry.findMany({
          where: {
            id: { in: candidateIds },
            currentStage: { in: BEFORE_ARRIVAL },
            status: { in: ["ACTIVE", "PARKED"] },
            roomAssignments: { none: {} },
            roomMoveLegs: { none: { move: { status: { in: ["IN_PROGRESS", "PARTIAL"] } } } },
          },
          select: { id: true, checkInDate: true, checkOutDate: true, ...sealSelect },
        })
      : [];
    const quietUnits: Array<{ entryId: string; unit: QuietUnit }> = [];
    for (const e of candidates) {
      const seal = currentPassSeal(e);
      if (!sealHasBookingRooms(seal)) continue;
      const rooms = readBookingRooms(seal, { checkIn: e.checkInDate, checkOut: e.checkOutDate }, (id) => roomTypeOf.get(id));
      for (const unit of roomUnitsOf(rooms)) if (unit.quiet) quietUnits.push({ entryId: e.id, unit });
    }
    // A quiet room reaching past the window: widen it once so the room can be weighed whole.
    if (pass === 0 && quietUnits.length > 0) {
      const first = quietUnits.reduce((m, q) => (q.unit.nights[0] < m ? q.unit.nights[0] : m), ymdUtc(from));
      const last = quietUnits.reduce((m, q) => {
        const end = nextYmd(q.unit.nights[q.unit.nights.length - 1]);
        return end > m ? end : m;
      }, ymdUtc(to));
      const wFrom = new Date(`${first}T00:00:00.000Z`);
      const wTo = new Date(`${last}T00:00:00.000Z`);
      if ((wFrom < from || wTo > to) && nightsBetweenUtc(wFrom, wTo) <= CHART_MAX_NIGHTS) {
        from = wFrom;
        to = wTo;
        continue;
      }
    }

    const items: WorldItem[] = [];
    for (const { entryId, unit } of quietUnits) {
      const idx = unit.nights.map((d) => index.get(d));
      const held = cells.get(`${entryId}|${unit.roomId}`);
      // Movable only when the room's nights lie inside the window and the booking holds it on every one.
      if (idx.some((i) => i === undefined) || !held || idx.some((i) => !held.has(i!))) continue;
      if (roomTypeOf.get(unit.roomId) !== unit.roomTypeId) continue;
      for (const i of idx) held.delete(i!);
      items.push({
        id: `${entryId}|unit|${unit.roomId}`,
        entryId,
        roomTypeId: unit.roomTypeId,
        nights: idx as number[],
        fixedRoomId: null,
        currentRoomId: unit.roomId,
        quiet: true,
      });
    }
    // ---- everything else another booking holds is fixed --------------------------------------
    for (const [key, set] of cells) {
      const [entryId, roomId] = key.split("|");
      const typeId = roomTypeOf.get(roomId);
      if (!typeId || set.size === 0) continue;
      const ns = [...set].sort((a, b) => a - b);
      let start = 0;
      for (let k = 1; k <= ns.length; k++) {
        if (k < ns.length && ns[k] === ns[k - 1] + 1) continue;
        items.push({
          id: `${entryId}|${roomId}|${ns[start]}`,
          entryId,
          roomTypeId: typeId,
          nights: ns.slice(start, k),
          fixedRoomId: roomId,
          currentRoomId: roomId,
          quiet: false,
        });
        start = k;
      }
    }

    // ---- picks of other bookings, held by nothing — the system steers its own choices around them
    const soft = new Map<string, Map<number, number>>();
    const pickers = await prisma.entry.findMany({
      where: {
        id: { not: input.excludeEntryId },
        currentStage: { in: ["S1", "S2", "S3"] },
        status: { in: ["ACTIVE", "PARKED"] },
        checkInDate: { lt: to },
        checkOutDate: { gt: from },
      },
      select: { id: true, checkInDate: true, checkOutDate: true, ...sealSelect },
    });
    for (const p of pickers) {
      const seal = currentPassSeal(p);
      if (!seal) continue;
      for (const room of readBookingRooms(seal, { checkIn: p.checkInDate, checkOut: p.checkOutDate }, (id) => roomTypeOf.get(id))) {
        for (const n of room.nights) {
          const i = index.get(n.date);
          if (!n.roomId || i === undefined || heldBy.has(`${p.id}|${n.roomId}|${i}`)) continue;
          const row = soft.get(n.roomId) ?? new Map<number, number>();
          row.set(i, (row.get(i) ?? 0) + (n.fixed ? PICK_WEIGHT_FIXED : PICK_WEIGHT_QUIET));
          soft.set(n.roomId, row);
        }
      }
    }

    const bookingName = new Map<string, string>();
    for (const b of chart.bookings) {
      const guest = guestDisplayName(b.guestProfile);
      const caller = [b.inquiry?.callerFirstName, b.inquiry?.callerLastName].filter(Boolean).join(" ");
      bookingName.set(b.entryId, `${guest || caller || b.partyName || "a booking"} (${b.entryId})`);
    }
    return { chart, index, roomTypeOf, roomNumberOf, typeName, unusable, items, bookingName, soft };
  }
}

export type HouseTypeAnswer = {
  roomTypeId: string;
  code: string;
  name: string;
  rooms: number;
  perNight: Array<{ date: string; usable: number; taken: number; free: number }>;
  /** Rooms free on every night of the stay, everything left where it is. */
  freeEveryNight: number;
  /** Whole stays (one room for all the nights) the type can still take, quiet rooms re-placed. */
  wholeStay: number;
  /** The search ran out of steps — `wholeStay` may be low. */
  wholeStayUncertain: boolean;
  /** Stays of other bookings the system may move within this type. */
  quietStays: number;
};

export type BookingRunAnswer = {
  roomTypeId: string;
  typeName: string;
  nights: string[];
  /** In words: "1 Dec → 3 Dec". */
  span: string;
  fixed: boolean;
  /** The room on record (the fixed room, or the quiet one), if any. */
  roomId: string | null;
  roomNumber: string | null;
  /** Where the check would put it. */
  placedRoomId: string | null;
  placedRoomNumber: string | null;
};

export type BookingRoomsAnswer = {
  /** Read from the booking's sealed pick, or sent to be checked. */
  source: "SEAL" | "PROPOSED";
  /** True when the seal predates booking rooms — every room reads as fixed. */
  readAsFixed: boolean;
  fits: boolean;
  refusals: string[];
  rooms: Array<{ key: string; runs: BookingRunAnswer[] }>;
  /** Quiet rooms of other bookings the fit would move. */
  moves: Array<{ entryId: string; booking: string; fromRoomId: string; toRoomId: string; fromRoomNumber: string; toRoomNumber: string; span: string }>;
  /**
   * When a type is free every night but no one room of it is free for a room's whole stay: the rooms
   * that would be, once the bookings in the way on a few nights move (2026-11-30). The desk offers the
   * move from here.
   */
  makeRoom: MakeRoomOffer[];
};

export type MakeRoomOffer = {
  roomTypeId: string;
  typeName: string;
  /** The nights the booking needs one room of the type for. */
  nights: string[];
  span: string;
  /** Fewest nights in the way first; a guest in the room on those nights last (they cannot move). */
  rooms: Array<{
    roomId: string;
    roomNumber: string;
    nightsInWay: string[];
    holders: Array<{ entryId: string; booking: string; nights: string[]; inHouse: boolean }>;
    /** The rooms the booking would then take besides this one — never offered as a place to move a holder to. */
    keepFree: string[];
  }>;
};

export type HouseByTypeAnswer = {
  entryId: string;
  checkInDate: string;
  checkOutDate: string;
  nights: string[];
  types: HouseTypeAnswer[];
  booking: BookingRoomsAnswer | null;
};

function parseYmd(value: string, field: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ValidationError("A date does not read as a date — pick it again");
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new ValidationError("A date picked is not a real date — pick it again");
  return d;
}

/**
 * The house by room type over a booking's stay, and — when it has rooms picked, or rooms are sent —
 * whether they fit with one room for each guest's whole stay (each change of type its own stay).
 */
export async function answerHouseByType(
  prisma: PrismaClient,
  entryId: string,
  input: { checkInDate?: string; checkOutDate?: string; bookingRooms?: BookingRoom[] } = {},
): Promise<HouseByTypeAnswer> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { id: true, checkInDate: true, checkOutDate: true, ...sealSelect },
  });
  if (!entry) throw new NotFoundError("Entry");
  const checkIn = input.checkInDate ? parseYmd(input.checkInDate, "checkInDate") : entry.checkInDate ? utcDateOnly(entry.checkInDate) : null;
  const checkOut = input.checkOutDate ? parseYmd(input.checkOutDate, "checkOutDate") : entry.checkOutDate ? utcDateOnly(entry.checkOutDate) : null;
  if (!checkIn || !checkOut) throw new ValidationError("The booking has no stay dates yet");
  if (checkOut <= checkIn) throw new ValidationError("The check-out must be after the check-in");

  const world = await buildWorld(prisma, { from: checkIn, to: checkOut, excludeEntryId: entryId });
  const stayNights = listNightYmdsUtc(checkIn, checkOut);
  const stayIdx = stayNights.map((d) => world.index.get(d)!);

  const itemsOfType = (typeId: string) => world.items.filter((it) => it.roomTypeId === typeId);
  const types: HouseTypeAnswer[] = world.chart.roomTypes.map((t) => {
    const items = itemsOfType(t.id);
    const taken = new Set<string>();
    for (const it of items) for (const n of it.nights) taken.add(`${it.fixedRoomId ?? it.currentRoomId}|${n}`);
    const placement = { roomIds: t.roomIds, unusable: world.unusable, items };
    const extra = maxExtraStays(placement, stayIdx);
    return {
      roomTypeId: t.id,
      code: t.code,
      name: t.name,
      rooms: t.roomIds.length,
      perNight: stayNights.map((date, k) => {
        const n = stayIdx[k];
        const usable = t.roomIds.filter((r) => !world.unusable.get(r)?.has(n)).length;
        const takenCount = t.roomIds.filter((r) => taken.has(`${r}|${n}`)).length;
        const free = t.roomIds.filter((r) => !world.unusable.get(r)?.has(n) && !taken.has(`${r}|${n}`)).length;
        return { date, usable, taken: takenCount, free };
      }),
      freeEveryNight: roomsFreeEveryNight(placement, stayIdx).length,
      wholeStay: extra.count,
      wholeStayUncertain: extra.gaveUp,
      quietStays: items.filter((it) => it.quiet).length,
    };
  });

  // ---- the booking's own rooms -------------------------------------------------------------------
  const seal = currentPassSeal(entry);
  const proposed = input.bookingRooms && input.bookingRooms.length > 0 ? input.bookingRooms : null;
  const bookingRooms = proposed ?? readBookingRooms(seal, { checkIn, checkOut }, (id) => world.roomTypeOf.get(id));
  const booking = bookingRooms.length > 0 ? checkBookingRooms(world, bookingRooms, stayNights, { proposed: !!proposed, readAsFixed: !proposed && !sealHasBookingRooms(seal) }) : null;

  return { entryId, checkInDate: ymdUtc(checkIn), checkOutDate: ymdUtc(checkOut), nights: stayNights, types, booking };
}

export function checkBookingRooms(
  world: World,
  rooms: BookingRoom[],
  stayNights: string[],
  opts: { proposed: boolean; readAsFixed: boolean },
): BookingRoomsAnswer {
  const refusals: string[] = [];
  const inStay = new Set(stayNights);
  const runs: Array<{ key: string; run: BookingRoomRun; itemId: string }> = [];
  for (const r of rooms) {
    for (const run of bookingRoomRuns(r)) {
      const outside = run.nights.filter((d) => !inStay.has(d));
      if (outside.length > 0) {
        refusals.push(`Rooms are picked for ${outside.map(dayLabel).join(", ")}, which ${outside.length === 1 ? "is" : "are"} not a night of the stay`);
        continue;
      }
      if (!world.typeName.has(run.roomTypeId)) {
        refusals.push("A room type is picked that the hotel does not sell");
        continue;
      }
      if (run.roomId && world.roomTypeOf.get(run.roomId) !== run.roomTypeId) {
        refusals.push(`Room ${world.roomNumberOf.get(run.roomId) ?? run.roomId} is not a ${world.typeName.get(run.roomTypeId)}`);
        continue;
      }
      runs.push({ key: r.key, run, itemId: `__mine|${r.key}|${run.nights[0]}` });
    }
  }

  const placedRoom = new Map<string, string>();
  const moves: BookingRoomsAnswer["moves"] = [];
  const makeRoom: MakeRoomOffer[] = [];
  const typeIds = [...new Set(runs.map((x) => x.run.roomTypeId))];
  for (const typeId of typeIds) {
    const type = world.chart.roomTypes.find((t) => t.id === typeId)!;
    const name = world.typeName.get(typeId)!;
    const worldItems = world.items.filter((it) => it.roomTypeId === typeId);
    const mine = runs.filter((x) => x.run.roomTypeId === typeId);
    const mineItems: PlacementItem[] = mine.map((x) => ({
      id: x.itemId,
      nights: x.run.nights.map((d) => world.index.get(d)!),
      fixedRoomId: x.run.fixed ? x.run.roomId : null,
      currentRoomId: x.run.roomId,
      avoidPicked: !x.run.fixed,
    }));
    const res = placeStays({ roomIds: type.roomIds, unusable: world.unusable, items: [...worldItems, ...mineItems], soft: world.soft });

    // A fixed room of this booking on a night someone else holds, or out of order.
    for (const c of res.fixedClashes) {
      const ours = c.itemIds.filter((id) => id.startsWith("__mine|"));
      if (ours.length === 0) continue;
      const night = world.chart.nights[c.night];
      const roomNo = world.roomNumberOf.get(c.roomId) ?? c.roomId;
      const others = c.itemIds.filter((id) => !id.startsWith("__mine|")).map((id) => world.items.find((w) => w.id === id)!.entryId);
      if (others.length > 0) refusals.push(`Room ${roomNo} is taken on ${dayLabel(night)} by ${world.bookingName.get(others[0]) ?? others[0]}`);
      else if (ours.length > 1) refusals.push(`Room ${roomNo} is picked twice for this booking on ${dayLabel(night)}`);
      if (c.outOfOrder) refusals.push(`Room ${roomNo} is out of order on ${dayLabel(night)}`);
    }

    if (!res.ok) {
      if (res.reason === "COUNT") {
        for (const n of res.shortNights) {
          const date = world.chart.nights[n];
          const asked = mineItems.filter((it) => !it.fixedRoomId && it.nights.includes(n)).length;
          const fixedHere = new Set(worldItems.concat(mineItems as WorldItem[]).filter((it) => it.fixedRoomId && it.nights.includes(n)).map((it) => it.fixedRoomId));
          const quietHere = worldItems.filter((it) => !it.fixedRoomId && it.nights.includes(n)).length;
          const free = type.roomIds.filter((r) => !world.unusable.get(r)?.has(n) && !fixedHere.has(r)).length - quietHere;
          refusals.push(
            free <= 0
              ? `On ${dayLabel(date)} no ${name} room is free — ${asked} ${asked === 1 ? "is" : "are"} asked`
              : `On ${dayLabel(date)} only ${free} ${name} ${free === 1 ? "room is" : "rooms are"} free — ${asked} ${asked === 1 ? "is" : "are"} asked`,
          );
        }
      } else if (res.reason === "TOO_HARD") {
        refusals.push(`There are too many bookings on these nights to work out the ${name} rooms — pick the rooms by number instead.`);
      } else {
        // Which of this booking's rooms is the one that cannot be given a single room?
        let culpritAt = -1;
        for (let k = 1; k <= mine.length && culpritAt < 0; k++) {
          const partial = placeStays({ roomIds: type.roomIds, unusable: world.unusable, items: [...worldItems, ...mineItems.slice(0, k)] });
          if (!partial.ok) culpritAt = k - 1;
        }
        const culprit = culpritAt >= 0 ? mine[culpritAt] : null;
        const span = culprit ? spanWords(culprit.run.nights) : spanWords(stayNights);
        // The rooms that would hold it for the whole of it, once the bookings in the way on some
        // nights move (2026-11-30, the hotel's ENT-20261129-0002: the desk moved a booking, but not
        // the one in the way, because nothing said which).
        const offer = culprit ? roomsToFree(world, type.roomIds, worldItems, mineItems, mineItems[culpritAt]) : [];
        if (culprit && offer.length > 0) makeRoom.push({ roomTypeId: typeId, typeName: name, nights: culprit.run.nights, span, rooms: offer });
        refusals.push(noSingleRoomWords(world, type.roomIds, worldItems, mineItems, culpritAt >= 0 ? mineItems[culpritAt] : null, name, stayNights, offer));
      }
      continue;
    }
    for (const x of mine) {
      const r = res.roomOf.get(x.itemId);
      if (r) placedRoom.set(x.itemId, r);
    }
    for (const id of res.moved) {
      const w = worldItems.find((it) => it.id === id);
      if (!w || !w.currentRoomId) continue;
      moves.push({
        entryId: w.entryId,
        booking: world.bookingName.get(w.entryId) ?? w.entryId,
        fromRoomId: w.currentRoomId,
        toRoomId: res.roomOf.get(id)!,
        fromRoomNumber: world.roomNumberOf.get(w.currentRoomId) ?? w.currentRoomId,
        toRoomNumber: world.roomNumberOf.get(res.roomOf.get(id)!) ?? "",
        span: spanWords(w.nights.map((n) => world.chart.nights[n])),
      });
    }
  }

  const dedup = [...new Set(refusals)];
  return {
    source: opts.proposed ? "PROPOSED" : "SEAL",
    readAsFixed: opts.readAsFixed,
    fits: dedup.length === 0,
    refusals: dedup,
    rooms: rooms.map((r) => ({
      key: r.key,
      runs: runs
        .filter((x) => x.key === r.key)
        .map((x) => {
          const placed = placedRoom.get(x.itemId) ?? null;
          return {
            roomTypeId: x.run.roomTypeId,
            typeName: world.typeName.get(x.run.roomTypeId) ?? x.run.roomTypeId,
            nights: x.run.nights,
            span: spanWords(x.run.nights),
            fixed: x.run.fixed,
            roomId: x.run.roomId,
            roomNumber: x.run.roomId ? (world.roomNumberOf.get(x.run.roomId) ?? null) : null,
            placedRoomId: placed,
            placedRoomNumber: placed ? (world.roomNumberOf.get(placed) ?? null) : null,
          };
        }),
    })),
    moves,
    makeRoom,
  };
}

/**
 * Why a room type free every night still does not fit, in plain words (2026-11-30, operator: "can't it
 * be a simple understandable message like, there is only 3 deluxe double rooms free for every night in
 * the date range"): how many rooms of the type are free on all those nights, how many are asked, and
 * the nearest room with the nights in the way.
 */
function noSingleRoomWords(
  world: World,
  roomIds: string[],
  worldItems: WorldItem[],
  mineItems: PlacementItem[],
  target: PlacementItem | null,
  name: string,
  stayNights: string[],
  offer: MakeRoomOffer["rooms"],
): string {
  const nights = target ? target.nights : stayNights.map((d) => world.index.get(d)!);
  const wanted = new Set(nights);
  const first = world.chart.nights[nights[0]];
  const checkOut = nextYmd(world.chart.nights[nights[nights.length - 1]]);
  const range = nights.length === 1 ? `the night of ${dayLabel(first)}` : `all ${nights.length} nights (${dayLabel(first)} to ${dayLabel(checkOut)})`;
  const freeAll = roomIds.filter(
    (r) => !nights.some((n) => world.unusable.get(r)?.has(n)) && !worldItems.some((it) => (it.fixedRoomId ?? it.currentRoomId) === r && it.nights.some((n) => wanted.has(n))),
  ).length;
  const asked = target ? mineItems.filter((m) => nights.every((n) => m.nights.includes(n))).length : 0;
  const rooms = (k: number) => `${k} ${name} ${k === 1 ? "room" : "rooms"}`;
  const head =
    asked > freeAll
      ? freeAll === 0
        ? `No ${name} room is free on ${range} — ${asked} ${asked === 1 ? "is" : "are"} asked.`
        : `Only ${rooms(freeAll)} ${freeAll === 1 ? "is" : "are"} free on ${range} — ${asked} ${asked === 1 ? "is" : "are"} asked.`
      : `No ${name} room is free on ${range} for one of the rooms asked — other bookings have each one on some night.`;
  const near = offer[0];
  if (!near) return `${head} Pick the rooms by number, night by night, or another room type.`;
  const whoseName = (booking: string) => booking.replace(/\s*\([^)]*\)\s*$/, "");
  const days = near.holders.map((h) => `${h.nights.map(dayLabel).join(" and ")} (${whoseName(h.booking)})`).join(" and ");
  if (near.holders.some((h) => h.inHouse)) {
    return `${head} Room ${near.roomNumber} is free except on ${days}, when a guest is staying in it. Pick the rooms by number, night by night, or another room type.`;
  }
  return `${head} Room ${near.roomNumber} is free except on ${days} — move ${near.holders.length === 1 ? "that booking" : "those bookings"} to another room, or pick the rooms by number, night by night.`;
}

/**
 * The rooms of a type that would hold one stay of this booking for every one of its nights, once the
 * other bookings in that room on some of those nights move out — each with who is in the way. A room
 * out of order on any of the nights is never offered (no move frees it). Only rooms where the rest of
 * this booking's rooms still fit beside it are offered; nearest first.
 */
function roomsToFree(world: World, roomIds: string[], worldItems: WorldItem[], mineItems: PlacementItem[], target: PlacementItem): MakeRoomOffer["rooms"] {
  const wanted = new Set(target.nights);
  const ymdOf = (n: number) => world.chart.nights[n];
  // entry|room|night with the guest in the room — they cannot be moved for a booking not yet made.
  const inHouse = new Set<string>();
  for (const b of world.chart.bars) {
    if (b.kind !== "IN_HOUSE" && b.kind !== "CHECKED_OUT" && b.kind !== "OVERSTAY") continue;
    for (let d = b.from; d < b.to; d = nextYmd(d)) {
      const i = world.index.get(d);
      if (i !== undefined) inHouse.add(`${b.entryId}|${b.roomId}|${i}`);
    }
  }
  const out: MakeRoomOffer["rooms"] = [];
  for (const roomId of roomIds) {
    if (target.nights.some((n) => world.unusable.get(roomId)?.has(n))) continue;
    const inWay = worldItems.filter((it) => (it.fixedRoomId ?? it.currentRoomId) === roomId && it.nights.some((n) => wanted.has(n)));
    if (inWay.length === 0) continue;
    // As if they moved for the nights in the way: what they keep of this room stays fixed to it.
    const kept: WorldItem[] = [];
    for (const it of inWay) {
      const rest = it.nights.filter((n) => !wanted.has(n));
      if (rest.length > 0) kept.push({ ...it, id: `${it.id}|rest`, nights: rest, fixedRoomId: roomId, currentRoomId: roomId, quiet: false });
    }
    const others = worldItems.filter((it) => !inWay.includes(it));
    const mine = mineItems.map((m) => (m.id === target.id ? { ...m, fixedRoomId: roomId, currentRoomId: roomId } : m));
    const res = placeStays({ roomIds, unusable: world.unusable, items: [...others, ...kept, ...mine], soft: world.soft });
    if (!res.ok) continue;
    const byEntry = new Map<string, { nights: Set<number>; inHouse: boolean }>();
    for (const it of inWay) {
      const row = byEntry.get(it.entryId) ?? { nights: new Set<number>(), inHouse: false };
      for (const n of it.nights) {
        if (!wanted.has(n)) continue;
        row.nights.add(n);
        if (inHouse.has(`${it.entryId}|${roomId}|${n}`)) row.inHouse = true;
      }
      byEntry.set(it.entryId, row);
    }
    const holders = [...byEntry.entries()].map(([entryId, row]) => ({
      entryId,
      booking: world.bookingName.get(entryId) ?? entryId,
      nights: [...row.nights].sort((a, b) => a - b).map(ymdOf),
      inHouse: row.inHouse,
    }));
    holders.sort((a, b) => a.nights[0].localeCompare(b.nights[0]));
    out.push({
      roomId,
      roomNumber: world.roomNumberOf.get(roomId) ?? roomId,
      nightsInWay: [...new Set(holders.flatMap((h) => h.nights))].sort(),
      holders,
      keepFree: [...new Set(mine.filter((m) => m.id !== target.id).map((m) => res.roomOf.get(m.id)).filter((r): r is string => !!r && r !== roomId))],
    });
  }
  const stuck = (r: MakeRoomOffer["rooms"][number]) => r.holders.filter((h) => h.inHouse).length;
  out.sort(
    (a, b) =>
      stuck(a) - stuck(b) ||
      a.nightsInWay.length - b.nightsInWay.length ||
      a.holders.length - b.holders.length ||
      a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }),
  );
  return out.slice(0, 3);
}
