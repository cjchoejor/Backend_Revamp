/**
 * Event bookings (2026-12-10, docs/claude-notes/events-and-catering.md).
 *
 * An event — a workshop, a meeting, a wedding lunch, a birthday dinner — is its own booking
 * (Entry.kind EVENT, its own ENT number) under the same enquiry as the rooms, as a trip's stays
 * are (operator: "choose the entry number of inquiry number, and then for conference generate
 * another entry number attached to the booking"). It walks the same nine steps with the hall in
 * place of rooms, on its own moves (moveEvent) — the room gates never see it:
 *
 *   Inquiry      the hall(s), the days, full / half day / by the hour, how many people
 *   Negotiation  the meals and refreshments priced from the list; the quotation. The halls are held.
 *   Set up       who pays; any advance
 *   Reserve      the halls confirmed; the event order for the kitchen and the hall team
 *   Arrival      the final numbers, by the time the hotel sets (a booking can have its own)
 *   Check-in     the event starts — no IDs are asked of people who are not staying
 *   Stay         the event days; each day goes on the bill (event-posting-service)
 *   Check-out    the bill settled
 *   Closed
 *
 * Every figure is the server's (eventFigures), one line at a time taxed as the folio taxes it.
 */
import {
  ActorLevel,
  CateringItemKind,
  CateringUnit,
  EntryStatus,
  FolioState,
  HallHireKind,
  Prisma,
  QuotationState,
  SpaceAllocationState,
  Stage,
  type PrismaClient,
} from "@prisma/client";
import { NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { allocateReadableId } from "../../lib/readable-id.js";
import { getActiveConfigEntry } from "../../lib/config-store.js";
import { addUtcDays, hotelLocalTimeOn, hotelTodayUtc, ymdUtc } from "../../lib/stay-dates.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { EVENT_CHECKED, readEventCheck } from "../../policies/27-work-order/p67-conference-verification-required.js";
import { enforceMayApprove, readApprovalRoles } from "../../lib/approval-roles.js";
import { eventPackageForEntry, eventTaxRule, hallRateFor, HIRE_WORD } from "../../lib/event-price-list.js";
import { lineTax } from "../../lib/stay-posting.js";
import { round2 } from "../../lib/money.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { createEntry } from "./s1-entry-service.js";
import { findHallConflicts, hallTakenWords, hallWindow } from "./hall-booking-service.js";

type Db = PrismaClient | Prisma.TransactionClient;
export type Actor = { actorId: string; actorLevel: ActorLevel };

const ZERO = new Prisma.Decimal(0);
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const dayOf = (ymd: string, what = "The day") => {
  if (!YMD.test(ymd)) throw new ValidationError(`${what} is not a date`);
  return new Date(`${ymd}T00:00:00.000Z`);
};
const dayWord = (d: Date) => d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const STAGE_NO: Record<Stage, number> = { S1: 1, S2: 2, S3: 3, S4: 4, S5: 5, S6: 6, S7: 7, S8: 8, S9: 9, TERMINAL: 10 };
const STEP_WORD: Record<Stage, string> = {
  S1: "Inquiry", S2: "Negotiation", S3: "Set up", S4: "Reserve", S5: "Arrival", S6: "Check-in", S7: "Stay", S8: "Check-out", S9: "Closed", TERMINAL: "Closed",
};

/** The F&B kinds go on the bill as food; extras and the hall as services. */
export function folioLineTypeFor(kind: CateringItemKind): "F_AND_B" | "SERVICE" {
  return kind === CateringItemKind.EXTRA ? "SERVICE" : "F_AND_B";
}

/** The state a hall takes on this booking at its step: picked at Inquiry, held, then confirmed. */
function hallStateAt(stage: Stage): SpaceAllocationState {
  const n = STAGE_NO[stage];
  return n <= 1 ? SpaceAllocationState.QUOTED : n <= 3 ? SpaceAllocationState.HELD : SpaceAllocationState.CONFIRMED;
}

async function trace(
  tx: Db,
  e: { id: string; inquiryId: string; currentStage: Stage },
  actor: Actor,
  eventType: string,
  payload: Record<string, unknown>,
  operation: "CREATE" | "UPDATE" | "DELETE" | "TRANSITION" = "UPDATE",
) {
  await tx.traceEvent.create({
    data: {
      eventType, actorId: actor.actorId, actorLevel: actor.actorLevel, entityType: "Entry", entityId: e.id, operation,
      timestamp: new Date(), stageContext: e.currentStage, inquiryId: e.inquiryId, entryId: e.id,
      payload: payload as Prisma.InputJsonValue, createdBy: actor.actorId,
    },
  });
}

const EVENT_INCLUDE = {
  eventBooking: true,
  spaceAllocations: { where: { state: { not: SpaceAllocationState.RELEASED } }, include: { space: true }, orderBy: [{ eventDate: "asc" }, { startTime: "asc" }] },
  eventProgrammeLines: { orderBy: [{ eventDate: "asc" }, { time: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }] },
  folio: { select: { id: true, state: true, billingModel: true } },
  inquiry: { select: { id: true, travelAgentId: true, corporateAccountId: true, ratePackageId: true } },
} satisfies Prisma.EntryInclude;

export async function loadEvent(db: Db, entryId: string) {
  const e = await db.entry.findUnique({ where: { id: entryId }, include: EVENT_INCLUDE });
  if (!e) throw new NotFoundError("Entry");
  if (e.kind !== "EVENT" || !e.eventBooking) throw new ValidationError("This booking is not an event — its hall is added with Add an event");
  return e;
}
type EventEntry = Awaited<ReturnType<typeof loadEvent>>;

function assertWorkable(e: EventEntry, upTo: Stage = Stage.S7) {
  enforceEntryNotSealedForWorkingAction({ status: e.status });
  if (STAGE_NO[e.currentStage] > STAGE_NO[upTo]) {
    throw new PolicyGateBlockedError(`NOT_AT_${upTo}`, `This can be changed until ${STEP_WORD[upTo]} — the event is at ${STEP_WORD[e.currentStage]} now`);
  }
}

/** Keep the booking's dates on its event days: the first day to the day after the last. */
async function syncEventDatesTx(tx: Prisma.TransactionClient, entryId: string) {
  const days = await tx.spaceAllocation.findMany({
    where: { entryId, state: { not: SpaceAllocationState.RELEASED }, eventDate: { not: null } },
    select: { eventDate: true },
    orderBy: { eventDate: "asc" },
  });
  if (!days.length) return;
  await tx.entry.update({
    where: { id: entryId },
    data: { checkInDate: days[0].eventDate!, checkOutDate: addUtcDays(days[days.length - 1].eventDate!, 1) },
  });
}

// ---------------------------------------------------------------------------------------------
// Making an event booking
// ---------------------------------------------------------------------------------------------

export type HallDayInput = {
  date: string;
  spaceId: string;
  hireKind: HallHireKind;
  startTime?: string | null;
  endTime?: string | null;
  people?: number | null;
  setupStyle?: string | null;
  /** A price typed on the booking for one unit (a day, a half day, an hour); null = back to the list. */
  rate?: string | number | null;
};

export async function createEventBooking(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    /** Add the event to this booking's enquiry (a guest already booked, or in the house). */
    fromEntryId?: string | null;
    /** …or to this enquiry, when no booking of it is named. */
    inquiryId?: string | null;
    title: string;
    people: number;
    needs?: string | null;
    teamNotes?: string | null;
    day?: HallDayInput | null;
  },
) {
  const title = input.title?.trim();
  if (!title) throw new ValidationError("Say what the event is — \"Annual planning workshop\", \"Wedding lunch\"");
  if (!Number.isInteger(input.people) || input.people < 1) throw new ValidationError("Say how many people the event is for");

  let inquiryId = input.inquiryId ?? null;
  let fromEntry: { id: string; guestProfileId: string | null; contactPersonName: string | null; contactPersonPhone: string | null; contactPersonEmail: string | null } | null = null;
  if (input.fromEntryId) {
    const src = await prisma.entry.findUnique({
      where: { id: input.fromEntryId },
      select: { id: true, status: true, inquiryId: true, guestProfileId: true, contactPersonName: true, contactPersonPhone: true, contactPersonEmail: true },
    });
    if (!src) throw new NotFoundError("Entry");
    enforceEntryNotSealedForWorkingAction({ status: src.status });
    inquiryId = src.inquiryId;
    fromEntry = src;
  }
  if (!inquiryId) throw new ValidationError("Say which enquiry the event belongs to");

  const created = await createEntry(prisma, actor.actorId, actor.actorLevel, {
    inquiryId,
    guestProfileId: fromEntry?.guestProfileId ?? undefined,
    useType: "CONFERENCE",
    guestCount: input.people,
    contactPersonName: fromEntry?.contactPersonName ?? undefined,
    contactPersonPhone: fromEntry?.contactPersonPhone ?? undefined,
    contactPersonEmail: fromEntry?.contactPersonEmail ?? undefined,
  });

  await prisma.$transaction(async (tx) => {
    const e = await tx.entry.update({ where: { id: created.id }, data: { kind: "EVENT" } });
    await tx.eventBooking.create({
      data: {
        entryId: created.id, title, people: input.people, needs: input.needs?.trim() || null, teamNotes: input.teamNotes?.trim() || null,
        createdBy: actor.actorId,
      },
    });
    await trace(tx, e, actor, "EVENT.BOOKING_MADE", { title, people: input.people, addedTo: fromEntry?.id ?? null }, "CREATE");
    if (fromEntry) {
      const src = await tx.entry.findUniqueOrThrow({ where: { id: fromEntry.id }, select: { id: true, inquiryId: true, currentStage: true } });
      await trace(tx, src, actor, "EVENT.ADDED_TO_BOOKING", { eventEntryId: created.id, title });
    }
  });

  if (input.day) {
    try {
      await setEventHall(prisma, actor, created.id, input.day);
    } catch (e) {
      // The booking stands; the hall can be picked again on it. Say why it was not taken.
      return { entryId: created.id, hallRefused: (e as Error).message };
    }
  }
  return { entryId: created.id, hallRefused: null as string | null };
}

export async function updateEventDetails(
  prisma: PrismaClient,
  actor: Actor,
  entryId: string,
  patch: { title?: string; people?: number; needs?: string | null; teamNotes?: string | null; finalNumbersDueAt?: string | null },
) {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e, Stage.S8);
    const b = e.eventBooking!;
    if (patch.title !== undefined && !patch.title.trim()) throw new ValidationError("Say what the event is");
    if (patch.people !== undefined && (!Number.isInteger(patch.people) || patch.people < 1)) throw new ValidationError("Say how many people the event is for");
    let due: Date | null | undefined = undefined;
    if (patch.finalNumbersDueAt !== undefined) {
      due = patch.finalNumbersDueAt ? new Date(patch.finalNumbersDueAt) : null;
      if (due && Number.isNaN(due.getTime())) throw new ValidationError("The final numbers' time is not a time");
    }
    const after = await tx.eventBooking.update({
      where: { entryId },
      data: {
        title: patch.title?.trim(),
        people: patch.people,
        needs: patch.needs === undefined ? undefined : patch.needs?.trim() || null,
        teamNotes: patch.teamNotes === undefined ? undefined : patch.teamNotes?.trim() || null,
        finalNumbersDueAt: due,
      },
    });
    if (patch.people !== undefined) await tx.entry.update({ where: { id: entryId }, data: { guestCount: patch.people } });
    const pick = (x: typeof b) => ({ title: x.title, people: x.people, needs: x.needs, teamNotes: x.teamNotes, finalNumbersDueAt: x.finalNumbersDueAt?.toISOString() ?? null });
    await trace(tx, e, actor, "EVENT.DETAILS_CHANGED", { from: pick(b), to: pick(after) });
    return after;
  });
}

// ---------------------------------------------------------------------------------------------
// Halls on the booking
// ---------------------------------------------------------------------------------------------

/** A hall for one day of the event: add it, or change one already on the booking. */
export async function setEventHall(prisma: PrismaClient, actor: Actor, entryId: string, input: HallDayInput & { allocationId?: string | null }) {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e);
    const date = dayOf(input.date);
    const today = hotelTodayUtc();
    const prior = input.allocationId ? e.spaceAllocations.find((a) => a.id === input.allocationId) : null;
    if (input.allocationId && !prior) throw new NotFoundError("SpaceAllocation");
    if (prior?.postedAt) throw new ValidationError(`${prior.space.name} on ${dayWord(prior.eventDate!)} is on the bill already — it can't be changed`);
    if (date < today) throw new ValidationError(`${dayWord(date)} has passed — pick a day from today on`);

    const space = await tx.space.findUnique({ where: { id: input.spaceId } });
    if (!space || space.spaceType !== "HALL") throw new NotFoundError("Space");
    if (!space.isAvailable) throw new ValidationError(`${space.name} is not in use — pick another hall`);
    if (space.isDeficient) throw new ValidationError(`${space.name} has a fault reported — pick another hall, or have the fault cleared first`);

    const people = input.people ?? e.eventBooking!.people;
    if (!Number.isInteger(people) || people < 1) throw new ValidationError("Say how many people will be in the hall");
    if (space.capacity > 0 && people > space.capacity) {
      const bigger = await tx.space.findFirst({ where: { spaceType: "HALL", isAvailable: true, capacity: { gte: people } }, orderBy: { capacity: "asc" }, select: { name: true, capacity: true } });
      throw new ValidationError(
        `${space.name} takes ${space.capacity} people — ${people} are asked` + (bigger ? `. ${bigger.name} takes ${bigger.capacity}` : ". No hall here takes that many"),
      );
    }

    const w = hallWindow(input.hireKind, input.startTime, input.endTime);
    const clashes = await findHallConflicts(tx, { spaceId: space.id, eventDate: date, startTime: w.startTime, endTime: w.endTime, excludeEntryId: entryId });
    if (clashes.length) throw new ValidationError(hallTakenWords(space.name, dayWord(date), clashes, space.turnaroundMinutes));
    const own = e.spaceAllocations.filter(
      (a) => a.id !== prior?.id && a.spaceId === space.id && a.eventDate?.getTime() === date.getTime() && a.startTime && a.endTime,
    );
    for (const o of own) {
      const os = Number(o.startTime!.slice(0, 2)) * 60 + Number(o.startTime!.slice(3));
      const oe = Number(o.endTime!.slice(0, 2)) * 60 + Number(o.endTime!.slice(3));
      if (w.startMin < oe && os < w.endMin) throw new ValidationError(`${space.name} is already on this event on ${dayWord(date)} from ${o.startTime} to ${o.endTime}`);
    }

    // The price of one unit: typed on the booking, or the list's (the party's agreed rate, else the hotel's).
    let rate: Prisma.Decimal;
    let rateTyped = false;
    if (input.rate != null && input.rate !== "") {
      rate = new Prisma.Decimal(input.rate);
      if (rate.isNegative() || !rate.toDecimalPlaces(2).equals(rate)) throw new ValidationError("The hall's price is not an amount — two decimals at most");
      rateTyped = true;
    } else if (input.rate === undefined && prior?.rateTyped && prior.hireKind === input.hireKind && prior.rate) {
      rate = prior.rate;
      rateTyped = true;
    } else {
      const pkg = await eventPackageForEntry(tx, entryId);
      const found = hallRateFor(space, input.hireKind, pkg);
      if (!found) {
        throw new ValidationError(
          `${space.name} has no price ${HIRE_WORD[input.hireKind]} — set one in Admin › Events and catering › Halls, or type the price agreed`,
        );
      }
      rate = found.rate;
    }

    const data = {
      spaceId: space.id,
      eventDate: date,
      startTime: w.startTime,
      endTime: w.endTime,
      hireKind: input.hireKind,
      hours: w.hours,
      people,
      setupStyle: input.setupStyle?.trim() || null,
      rate,
      rateTyped,
      state: hallStateAt(e.currentStage),
    };
    const saved = prior
      ? await tx.spaceAllocation.update({ where: { id: prior.id }, data })
      : await tx.spaceAllocation.create({
          data: { ...data, entryId, eventBlock: { source: "EVENT_BOOKING", attendeeCount: people } as Prisma.InputJsonValue, createdBy: actor.actorId },
        });
    await syncEventDatesTx(tx, entryId);
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    const view = (a: { eventDate: Date | null; startTime: string | null; endTime: string | null; hireKind: HallHireKind | null; people: number | null; rate: Prisma.Decimal | null; rateTyped: boolean }, hall: string) => ({
      hall, day: a.eventDate ? ymdUtc(a.eventDate) : null, startTime: a.startTime, endTime: a.endTime, hireKind: a.hireKind, people: a.people,
      rate: a.rate?.toFixed(2) ?? null, rateTyped: a.rateTyped,
    });
    await trace(tx, e, actor, prior ? "EVENT.HALL_CHANGED" : "EVENT.HALL_ADDED", {
      allocationId: saved.id,
      from: prior ? view(prior, prior.space.name) : null,
      to: view(saved, space.name),
    });
    return saved;
  });
}

export async function removeEventHall(prisma: PrismaClient, actor: Actor, entryId: string, allocationId: string) {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e);
    const a = e.spaceAllocations.find((x) => x.id === allocationId);
    if (!a) throw new NotFoundError("SpaceAllocation");
    if (a.postedAt) throw new ValidationError(`${a.space.name} on ${dayWord(a.eventDate!)} is on the bill already — it can't be taken off`);
    const sameDay = e.spaceAllocations.filter((x) => x.id !== a.id && x.eventDate?.getTime() === a.eventDate?.getTime());
    const linesThatDay = e.eventProgrammeLines.filter((l) => l.eventDate.getTime() === a.eventDate?.getTime());
    if (!sameDay.length && linesThatDay.length) {
      throw new ValidationError(`${dayWord(a.eventDate!)} has ${linesThatDay.length} meal${linesThatDay.length === 1 ? "" : "s"} and refreshment${linesThatDay.length === 1 ? "" : "s"} on it — take them off first, or move them to another day`);
    }
    await tx.spaceAllocation.update({ where: { id: a.id }, data: { state: SpaceAllocationState.RELEASED, releasedAt: new Date() } });
    await syncEventDatesTx(tx, entryId);
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    await trace(tx, e, actor, "EVENT.HALL_REMOVED", { allocationId, hall: a.space.name, day: ymdUtc(a.eventDate!), startTime: a.startTime, endTime: a.endTime });
    return { removed: allocationId };
  });
}

// ---------------------------------------------------------------------------------------------
// The programme: meals and refreshments, day by day
// ---------------------------------------------------------------------------------------------

export type ProgrammeLineInput = {
  eventDate: string;
  time?: string | null;
  cateringItemId?: string | null;
  /** A line not on any list: its own name, kind, unit and price. */
  name?: string | null;
  kind?: CateringItemKind | null;
  unit?: CateringUnit | null;
  rate?: string | number | null;
  /** The line's own terms (2026-12-10): its service charge waived (false), or free of charge. */
  serviceChargeApplies?: boolean | null;
  isFoc?: boolean | null;
  forWhom?: string | null;
  expected: number;
  notes?: string | null;
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function cleanTime(t: string | null | undefined) {
  const v = t?.trim();
  if (!v) return null;
  if (!HHMM.test(v)) throw new ValidationError(`"${v}" is not a time — type it as 10:30`);
  return v;
}
function cleanRate(v: string | number) {
  const d = new Prisma.Decimal(v);
  if (d.isNegative() || !d.toDecimalPlaces(2).equals(d)) throw new ValidationError("The price is not an amount — two decimals at most");
  return d;
}
function cleanCount(v: number | null | undefined, what: string, min = 0) {
  if (v == null) return null;
  if (!Number.isInteger(v) || v < min) throw new ValidationError(`${what} is a whole number${min ? ` from ${min}` : ""}`);
  return v;
}

/** An item the event may be priced from: on the party's list, or the hotel's own. */
async function itemForEvent(tx: Prisma.TransactionClient, entryId: string, itemId: string) {
  const item = await tx.cateringItem.findUnique({ where: { id: itemId } });
  if (!item || !item.isActive) throw new ValidationError("That item is no longer on the list — pick it again");
  if (item.ratePackageId) {
    const pkg = await eventPackageForEntry(tx, entryId);
    if (!pkg || pkg.id !== item.ratePackageId) throw new ValidationError(`${item.name} is on another party's list — pick from this event's own list or the hotel's`);
  }
  return item;
}

export async function addProgrammeLine(prisma: PrismaClient, actor: Actor, entryId: string, input: ProgrammeLineInput) {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e);
    const date = dayOf(input.eventDate);
    if (!e.spaceAllocations.some((a) => a.eventDate?.getTime() === date.getTime())) {
      throw new ValidationError(`${dayWord(date)} is not one of this event's days — add a hall for it first`);
    }
    if (e.spaceAllocations.some((a) => a.eventDate?.getTime() === date.getTime() && a.postedAt)) {
      throw new ValidationError(`${dayWord(date)} is on the bill already — add what was served after as a charge on the bill`);
    }
    const expected = cleanCount(input.expected, "How many", 1)!;
    let kind: CateringItemKind, name: string, unit: CateringUnit, rate: Prisma.Decimal, rateTyped = false, itemId: string | null = null;
    if (input.cateringItemId) {
      const item = await itemForEvent(tx, entryId, input.cateringItemId);
      itemId = item.id; kind = item.kind; name = item.name; unit = item.unit; rate = item.rate;
      if (input.rate != null && input.rate !== "") { rate = cleanRate(input.rate); rateTyped = !rate.equals(item.rate); }
    } else {
      name = input.name?.trim() ?? "";
      if (!name) throw new ValidationError("Pick an item from the list, or give the line a name");
      if (input.rate == null || input.rate === "") throw new ValidationError(`Type the price of ${name}`);
      kind = input.kind ?? CateringItemKind.EXTRA; unit = input.unit ?? CateringUnit.PER_HEAD; rate = cleanRate(input.rate); rateTyped = true;
    }
    const last = await tx.eventProgrammeLine.aggregate({ where: { entryId, eventDate: date }, _max: { sortOrder: true } });
    const line = await tx.eventProgrammeLine.create({
      data: {
        entryId, eventDate: date, time: cleanTime(input.time), cateringItemId: itemId, kind, name, unit,
        forWhom: input.forWhom?.trim() || null, expected, rate, rateTyped, notes: input.notes?.trim() || null,
        serviceChargeApplies: input.serviceChargeApplies ?? true, isFoc: input.isFoc ?? false,
        sortOrder: (last._max.sortOrder ?? 0) + 1, createdBy: actor.actorId,
      },
    });
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    await trace(tx, e, actor, "EVENT.PROGRAMME_LINE_ADDED", { lineId: line.id, day: ymdUtc(date), time: line.time, name, expected, rate: rate.toFixed(2), rateTyped, serviceChargeApplies: line.serviceChargeApplies, isFoc: line.isFoc });
    return line;
  });
}

export async function updateProgrammeLine(
  prisma: PrismaClient,
  actor: Actor,
  entryId: string,
  lineId: string,
  patch: Partial<{ time: string | null; expected: number; finalCount: number | null; served: number | null; rate: string | number | null; forWhom: string | null; notes: string | null; serviceChargeApplies: boolean; isFoc: boolean }>,
) {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e);
    const before = e.eventProgrammeLines.find((l) => l.id === lineId);
    if (!before) throw new NotFoundError("EventProgrammeLine");
    if (patch.serviceChargeApplies !== undefined || patch.isFoc !== undefined) assertTermsOpen(e, before.name);
    if (before.postedFolioLineId || before.postedAt) throw new ValidationError(`${before.name} on ${dayWord(before.eventDate)} is on the bill already — correct it on the bill`);
    if (patch.served !== undefined && patch.served !== null && before.eventDate > hotelTodayUtc()) {
      throw new ValidationError(`${before.name} is on ${dayWord(before.eventDate)} — what was served is written on the day`);
    }
    let rate: Prisma.Decimal | undefined;
    let rateTyped: boolean | undefined;
    if (patch.rate !== undefined) {
      if (patch.rate === null || patch.rate === "") {
        if (!before.cateringItemId) throw new ValidationError(`${before.name} is not on a list — type its price`);
        const item = await tx.cateringItem.findUnique({ where: { id: before.cateringItemId } });
        if (!item) throw new ValidationError(`${before.name} is no longer on the list — type its price`);
        rate = item.rate; rateTyped = false;
      } else {
        rate = cleanRate(patch.rate); rateTyped = true;
      }
    }
    const after = await tx.eventProgrammeLine.update({
      where: { id: lineId },
      data: {
        time: patch.time === undefined ? undefined : cleanTime(patch.time),
        expected: patch.expected === undefined ? undefined : cleanCount(patch.expected, "How many", 1)!,
        finalCount: patch.finalCount === undefined ? undefined : cleanCount(patch.finalCount, "The final number"),
        served: patch.served === undefined ? undefined : cleanCount(patch.served, "The number served"),
        rate, rateTyped,
        forWhom: patch.forWhom === undefined ? undefined : patch.forWhom?.trim() || null,
        notes: patch.notes === undefined ? undefined : patch.notes?.trim() || null,
        serviceChargeApplies: patch.serviceChargeApplies,
        isFoc: patch.isFoc,
      },
    });
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    const view = (l: typeof before) => ({ time: l.time, expected: l.expected, finalCount: l.finalCount, served: l.served, rate: l.rate.toFixed(2), rateTyped: l.rateTyped, forWhom: l.forWhom, notes: l.notes, serviceChargeApplies: l.serviceChargeApplies, isFoc: l.isFoc });
    await trace(tx, e, actor, "EVENT.PROGRAMME_LINE_CHANGED", { lineId, name: before.name, day: ymdUtc(before.eventDate), from: view(before), to: view(after) });
    return after;
  });
}

/**
 * A row's service charge and free-of-charge terms are agreed before the event starts (2026-12-10), as a
 * room's are before the guests are in: once the event is on, waiving them is not a desk edit.
 */
function assertTermsOpen(e: { currentStage: Stage }, what: string) {
  if (STAGE_NO[e.currentStage] >= 7) {
    throw new ValidationError(`The event has started — ${what}'s service charge and free of charge were agreed before it began`);
  }
}

/** A hall's own terms (2026-12-10): its service charge waived, or the hire free of charge. */
export async function setHallTerms(
  prisma: PrismaClient,
  actor: Actor,
  entryId: string,
  allocationId: string,
  input: { serviceChargeApplies?: boolean; isFoc?: boolean },
) {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e);
    const a = e.spaceAllocations.find((x) => x.id === allocationId);
    if (!a) throw new NotFoundError("SpaceAllocation");
    if (a.postedAt) throw new ValidationError(`${a.space.name} on ${dayWord(a.eventDate!)} is on the bill already — correct it on the bill`);
    assertTermsOpen(e, a.space.name);
    const after = await tx.spaceAllocation.update({
      where: { id: allocationId },
      data: { serviceChargeApplies: input.serviceChargeApplies, isFoc: input.isFoc },
    });
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    const view = (x: { serviceChargeApplies: boolean; isFoc: boolean }) => ({ serviceChargeApplies: x.serviceChargeApplies, isFoc: x.isFoc });
    await trace(tx, e, actor, "EVENT.HALL_CHANGED", { allocationId, hall: a.space.name, day: ymdUtc(a.eventDate!), from: view(a), to: view(after) });
    return after;
  });
}

export async function removeProgrammeLine(prisma: PrismaClient, actor: Actor, entryId: string, lineId: string) {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e);
    const l = e.eventProgrammeLines.find((x) => x.id === lineId);
    if (!l) throw new NotFoundError("EventProgrammeLine");
    if (l.postedFolioLineId || l.postedAt) throw new ValidationError(`${l.name} on ${dayWord(l.eventDate)} is on the bill already — correct it on the bill`);
    await tx.eventProgrammeLine.delete({ where: { id: lineId } });
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    await trace(tx, e, actor, "EVENT.PROGRAMME_LINE_REMOVED", { lineId, name: l.name, day: ymdUtc(l.eventDate), time: l.time, expected: l.expected, rate: l.rate.toFixed(2) }, "DELETE");
    return { removed: lineId };
  });
}

/** Copy one day's meals and refreshments onto another of the event's days. */
export async function copyProgrammeDay(prisma: PrismaClient, actor: Actor, entryId: string, fromYmd: string, toYmd: string) {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e);
    const from = dayOf(fromYmd, "The day copied");
    const to = dayOf(toYmd, "The day copied to");
    if (from.getTime() === to.getTime()) throw new ValidationError("Pick another day to copy to");
    if (!e.spaceAllocations.some((a) => a.eventDate?.getTime() === to.getTime())) throw new ValidationError(`${dayWord(to)} is not one of this event's days — add a hall for it first`);
    if (e.spaceAllocations.some((a) => a.eventDate?.getTime() === to.getTime() && a.postedAt)) throw new ValidationError(`${dayWord(to)} is on the bill already`);
    const lines = e.eventProgrammeLines.filter((l) => l.eventDate.getTime() === from.getTime());
    if (!lines.length) throw new ValidationError(`${dayWord(from)} has nothing on it to copy`);
    let n = 0;
    for (const l of lines) {
      await tx.eventProgrammeLine.create({
        data: {
          entryId, eventDate: to, time: l.time, cateringItemId: l.cateringItemId, kind: l.kind, name: l.name, unit: l.unit, forWhom: l.forWhom,
          expected: l.expected, rate: l.rate, rateTyped: l.rateTyped, notes: l.notes, sortOrder: l.sortOrder, createdBy: actor.actorId,
          serviceChargeApplies: l.serviceChargeApplies, isFoc: l.isFoc,
        },
      });
      n++;
    }
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    await trace(tx, e, actor, "EVENT.PROGRAMME_DAY_COPIED", { from: fromYmd, to: toYmd, lines: n });
    return { copied: n };
  });
}

// ---------------------------------------------------------------------------------------------
// The figures — every one the server's, each line taxed as the folio taxes it
// ---------------------------------------------------------------------------------------------

/** What a line is billed at: the number promised (the final number, else the number expected), more if more were served. */
export function billedCount(l: { expected: number; finalCount: number | null; served: number | null }) {
  const promised = l.finalCount ?? l.expected;
  return Math.max(promised, l.served ?? 0);
}

/** Whether a day package with the hall in it covers this day's hall hire. */
function dayPackageCoversHall(lines: Array<{ eventDate: Date; kind: CateringItemKind; cateringItemId: string | null }>, includesHall: Map<string, boolean>, date: Date) {
  return lines.some((l) => l.eventDate.getTime() === date.getTime() && l.kind === CateringItemKind.DAY_PACKAGE && l.cateringItemId && includesHall.get(l.cateringItemId));
}

export async function eventFigures(db: Db, entryId: string) {
  const e = await loadEvent(db, entryId);
  const rule = await eventTaxRule(db);
  const itemIds = [...new Set(e.eventProgrammeLines.map((l) => l.cateringItemId).filter(Boolean))] as string[];
  const items = itemIds.length ? await db.cateringItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, includesHall: true, covers: true, description: true } }) : [];
  const includesHall = new Map(items.map((i) => [i.id, i.includesHall]));
  const itemInfo = new Map(items.map((i) => [i.id, i]));
  const pkg = await eventPackageForEntry(db, entryId);

  // A row's own terms (2026-12-10): its service charge waived, or the row free of charge. GST always.
  const taxed = (net: Prisma.Decimal, serviceChargeApplies = true) => {
    const t = lineTax(net, { ...rule, serviceChargeApplies: rule.serviceChargeApplies && serviceChargeApplies });
    return { net: net.toFixed(2), serviceCharge: t.serviceCharge.toFixed(2), gst: t.gst.toFixed(2), total: net.add(t.serviceCharge).add(t.gst).toFixed(2), _n: net, _sc: t.serviceCharge, _g: t.gst };
  };
  const dates = [...new Set(e.spaceAllocations.map((a) => ymdUtc(a.eventDate!)))].sort();
  let net = ZERO, sc = ZERO, gst = ZERO;
  const days = dates.map((d) => {
    const date = new Date(`${d}T00:00:00.000Z`);
    const halls = e.spaceAllocations
      .filter((a) => ymdUtc(a.eventDate!) === d)
      .map((a) => {
        const inPackage = dayPackageCoversHall(e.eventProgrammeLines, includesHall, date);
        const units = a.hireKind === HallHireKind.HOURLY ? new Prisma.Decimal(a.hours ?? 0) : new Prisma.Decimal(1);
        const amount = inPackage || a.isFoc ? ZERO : round2((a.rate ?? ZERO).mul(units));
        const f = taxed(amount, a.serviceChargeApplies);
        net = net.add(f._n); sc = sc.add(f._sc); gst = gst.add(f._g);
        return {
          allocationId: a.id, spaceId: a.spaceId, hall: a.space.name, capacity: a.space.capacity, hireKind: a.hireKind, startTime: a.startTime, endTime: a.endTime,
          hours: a.hours?.toFixed(2) ?? null, units: units.toFixed(2), people: a.people, setupStyle: a.setupStyle, state: a.state,
          rate: (a.rate ?? ZERO).toFixed(2), rateTyped: a.rateTyped, inDayPackage: inPackage, posted: !!a.postedAt,
          serviceChargeApplies: a.serviceChargeApplies, isFoc: a.isFoc,
          net: f.net, serviceCharge: f.serviceCharge, gst: f.gst, total: f.total,
        };
      });
    const lines = e.eventProgrammeLines
      .filter((l) => ymdUtc(l.eventDate) === d)
      .map((l) => {
        const qty = billedCount(l);
        const amount = l.isFoc ? ZERO : round2(l.rate.mul(qty));
        const f = taxed(amount, l.serviceChargeApplies);
        net = net.add(f._n); sc = sc.add(f._sc); gst = gst.add(f._g);
        const info = l.cateringItemId ? itemInfo.get(l.cateringItemId) : undefined;
        return {
          id: l.id, time: l.time, cateringItemId: l.cateringItemId, kind: l.kind, name: l.name, unit: l.unit, forWhom: l.forWhom,
          description: info?.description ?? null, covers: info?.covers ?? [],
          expected: l.expected, finalCount: l.finalCount, served: l.served, billed: qty, rate: l.rate.toFixed(2), rateTyped: l.rateTyped, notes: l.notes,
          posted: !!l.postedAt, net: f.net, serviceCharge: f.serviceCharge, gst: f.gst, total: f.total,
          serviceChargeApplies: l.serviceChargeApplies, isFoc: l.isFoc,
        };
      });
    const dayNet = [...halls.map((h) => new Prisma.Decimal(h.net)), ...lines.map((l) => new Prisma.Decimal(l.net))].reduce((s, x) => s.add(x), ZERO);
    const dayTotal = [...halls.map((h) => new Prisma.Decimal(h.total)), ...lines.map((l) => new Prisma.Decimal(l.total))].reduce((s, x) => s.add(x), ZERO);
    return { date: d, halls, lines, net: dayNet.toFixed(2), total: dayTotal.toFixed(2), posted: halls.length > 0 && halls.every((h) => h.posted) };
  });
  return {
    entryId,
    title: e.eventBooking!.title,
    people: e.eventBooking!.people,
    stage: e.currentStage,
    package: pkg ? { id: pkg.id, name: pkg.name, paperShows: pkg.paperShows, validFrom: pkg.listValidFrom ? ymdUtc(pkg.listValidFrom) : null, validTo: pkg.listValidTo ? ymdUtc(pkg.listValidTo) : null } : null,
    outsideValidity: !!pkg && dates.some((d) => (pkg.listValidFrom && d < ymdUtc(pkg.listValidFrom)) || (pkg.listValidTo && d > ymdUtc(pkg.listValidTo))),
    days,
    totals: { net: net.toFixed(2), serviceCharge: sc.toFixed(2), gst: gst.toFixed(2), total: net.add(sc).add(gst).toFixed(2) },
    rates: { serviceChargeRate: rule.serviceChargeRate, gstRate: rule.gstRate },
  };
}
export type EventFigures = Awaited<ReturnType<typeof eventFigures>>;

// ---------------------------------------------------------------------------------------------
// The final numbers
// ---------------------------------------------------------------------------------------------

export const FINAL_NUMBERS_KEY = "events.finalNumbersDue";
export const FINAL_NUMBERS_DEFAULT = { daysBefore: 2, time: "17:00" };

/** When the final numbers are due: this booking's own time, else the hotel's setting before the first day. */
export async function finalNumbersDueAt(db: Db, e: { eventBooking: { finalNumbersDueAt: Date | null } | null; checkInDate: Date | null }) {
  if (e.eventBooking?.finalNumbersDueAt) return { at: e.eventBooking.finalNumbersDueAt, own: true };
  if (!e.checkInDate) return { at: null, own: false };
  const row = await getActiveConfigEntry(db as PrismaClient, FINAL_NUMBERS_KEY);
  const v = (row?.configValue ?? {}) as { daysBefore?: unknown; time?: unknown };
  const daysBefore = Number.isInteger(v.daysBefore) && (v.daysBefore as number) >= 0 ? (v.daysBefore as number) : FINAL_NUMBERS_DEFAULT.daysBefore;
  const time = typeof v.time === "string" && HHMM.test(v.time) ? v.time : FINAL_NUMBERS_DEFAULT.time;
  return { at: hotelLocalTimeOn(addUtcDays(e.checkInDate, -daysBefore), time), own: false };
}

/** The final numbers given: each line's number, and when and by whom. */
/**
 * The final numbers given (SIG: the event's numbers by the time the hotel sets). Since 2026-12-10 the
 * desk keeps one count a line — How many — and marks them final as they stand (`lines` empty); a
 * count sent here is still recorded as the line's final number, for callers that send one.
 */
export async function giveFinalNumbers(prisma: PrismaClient, actor: Actor, entryId: string, lines: Array<{ id: string; finalCount: number }> = []) {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e);
    const changes: Array<{ lineId: string; name: string; day: string; from: number | null; to: number }> = [];
    for (const g of lines) {
      const l = e.eventProgrammeLines.find((x) => x.id === g.id);
      if (!l) throw new NotFoundError("EventProgrammeLine");
      if (l.postedAt) throw new ValidationError(`${l.name} on ${dayWord(l.eventDate)} is on the bill already`);
      const n = cleanCount(g.finalCount, `The final number for ${l.name}`)!;
      if (l.finalCount !== n) {
        await tx.eventProgrammeLine.update({ where: { id: l.id }, data: { finalCount: n } });
        changes.push({ lineId: l.id, name: l.name, day: ymdUtc(l.eventDate), from: l.finalCount, to: n });
      }
    }
    await tx.eventBooking.update({ where: { entryId }, data: { finalNumbersGivenAt: new Date(), finalNumbersGivenBy: actor.actorId } });
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    await trace(tx, e, actor, "EVENT.FINAL_NUMBERS_GIVEN", { changes });
    return { changed: changes.length };
  });
}

// ---------------------------------------------------------------------------------------------
// Who pays
// ---------------------------------------------------------------------------------------------

/** An event's bill: to the agency or company (DIRECT_BILL), or to the guest (GUEST_PAY). No default. */
export async function setEventPayer(prisma: PrismaClient, actor: Actor, entryId: string, payer: "DIRECT_BILL" | "GUEST_PAY") {
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    assertWorkable(e, Stage.S8);
    if (!e.folio) throw new ValidationError("The bill is made at Set up — move the event there first");
    if (payer === "DIRECT_BILL" && !e.inquiry.travelAgentId && !e.inquiry.corporateAccountId) {
      throw new ValidationError("No agency or company is on this booking to send the bill to — the guest pays");
    }
    if (e.folio.billingModel === payer) return e.folio;
    const posted = await tx.folioLine.count({ where: { folioId: e.folio.id } });
    if (posted) throw new ValidationError("Charges are on the bill already — who pays them is changed on the bill itself");
    const after = await tx.folio.update({ where: { id: e.folio.id }, data: { billingModel: payer } });
    await trace(tx, e, actor, "EVENT.PAYER_SET", { from: e.folio.billingModel, to: payer });
    return after;
  });
}

// ---------------------------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------------------------

async function stepTx(tx: Prisma.TransactionClient, e: { id: string; inquiryId: string; currentStage: Stage }, to: Stage, actor: Actor, payload: Record<string, unknown> = {}) {
  const now = new Date();
  const open = await tx.stageDwellRecord.findFirst({ where: { entryId: e.id, stage: e.currentStage, exitedAt: null }, orderBy: { enteredAt: "desc" } });
  if (open) {
    await tx.stageDwellRecord.update({
      where: { id: open.id },
      data: { exitedAt: now, dwellSeconds: Math.max(0, Math.floor((now.getTime() - open.enteredAt.getTime()) / 1000)) },
    });
  }
  await tx.stageDwellRecord.create({ data: { entryId: e.id, stage: to, enteredAt: now, lastActiveAt: now, mode: "ACTIVE" } as never });
  await tx.entry.update({ where: { id: e.id }, data: { currentStage: to, version: { increment: 1 } } });
  await tx.traceEvent.create({
    data: {
      eventType: "ENTRY.STAGE_TRANSITION", actorId: actor.actorId, actorLevel: actor.actorLevel, entityType: "Entry", entityId: e.id,
      operation: "TRANSITION", timestamp: now, stageContext: to, inquiryId: e.inquiryId, entryId: e.id,
      payload: { from: e.currentStage, to, kind: "EVENT", ...payload } as Prisma.InputJsonValue, createdBy: actor.actorId,
    },
  });
}

/**
 * What still holds the event at its step: the desk lists these, and the move refuses with the first.
 * `card` names the section of the event's page where it is done (2026-12-10, the page drawn as a
 * booking's is: numbered sections, the step line's list); an item with none is a wait, said beside
 * the move.
 */
export async function eventReadiness(db: Db, entryId: string) {
  const e = await loadEvent(db, entryId);
  const items: Array<{ label: string; met: boolean; card?: string }> = [];
  const today = hotelTodayUtc();
  const halls = e.spaceAllocations;
  const dates = [...new Set(halls.map((a) => ymdUtc(a.eventDate!)))].sort();
  switch (e.currentStage) {
    case Stage.S1: {
      items.push({ label: "Add a hall for the event", met: halls.length > 0, card: "halls" });
      items.push({ label: "Move every day to today or later", met: halls.every((a) => a.eventDate! >= today), card: "halls" });
      const inq = await db.inquiry.findUnique({ where: { id: e.inquiryId }, select: { callerPhone: true, callerEmail: true, travelAgentId: true, corporateAccountId: true } });
      items.push({ label: "Add a phone number or email to reach them", met: !!(inq?.callerPhone || inq?.callerEmail || e.contactPersonPhone || e.contactPersonEmail || inq?.travelAgentId || inq?.corporateAccountId), card: "event" });
      break;
    }
    case Stage.S2: {
      const q = await db.quotation.findFirst({ where: { entryId, supersededAt: null }, orderBy: { createdAt: "desc" }, select: { state: true } });
      items.push({ label: "Put the meals and refreshments on the programme", met: e.eventProgrammeLines.length > 0 || halls.length > 0, card: "programme" });
      items.push({ label: "Send the quotation", met: !!q && (q.state === QuotationState.SENT || q.state === QuotationState.ACCEPTED), card: "quotation" });
      items.push({ label: "Record the guest's yes to the quotation", met: q?.state === QuotationState.ACCEPTED, card: "quotation" });
      break;
    }
    case Stage.S3: {
      items.push({ label: "Say who pays the event's bill", met: !!e.folio?.billingModel, card: "payer" });
      // The hall, catering and audio-visual checked before Reserve (Policy 67, on the event since 2026-12-10).
      const check = await readEventCheck(db, entryId);
      const who = (await readApprovalRoles(db, "EVENT_CHECK")).words;
      items.push({
        label: check.stale
          ? `The hall or the programme changed after it was checked — have ${who} check it again`
          : `Have ${who} check the hall, catering and audio-visual`,
        met: check.checked && !check.stale,
        card: "check",
      });
      break;
    }
    case Stage.S5:
      items.push({ label: `Wait for the event's first day (${dates[0] ? dayWord(new Date(`${dates[0]}T00:00:00Z`)) : "—"})`, met: !!dates[0] && dates[0] <= ymdUtc(today) });
      break;
    case Stage.S7: {
      const unposted = dates.filter((d) => halls.some((a) => ymdUtc(a.eventDate!) === d && !a.postedAt));
      items.push({ label: unposted.length ? `Put every day on the bill (${unposted.length} not yet)` : "Put every day on the bill", met: unposted.length === 0, card: "days" });
      break;
    }
    case Stage.S8: {
      const folio = e.folio ? await db.folio.findUnique({ where: { id: e.folio.id }, select: { state: true, outstandingBalance: true } }) : null;
      items.push({ label: "Settle the bill, or send it to whom pays", met: !!folio && (folio.state === FolioState.SETTLED || folio.state === FolioState.OUTSTANDING), card: "settle" });
      break;
    }
    default:
      break;
  }
  return { stage: e.currentStage, items };
}

/**
 * The check before Reserve (Policy 67, 2026-12-10): the hall, the catering and the audio-visual, each
 * confirmed — or none needed — by those Admin › Who approves names for `EVENT_CHECK`. At Negotiation
 * or Set up only; once reserved the kitchen's order carries any change. Recorded with what was checked.
 */
export async function checkEvent(
  prisma: PrismaClient,
  actor: Actor,
  entryId: string,
  input: { venue?: boolean; catering?: boolean; audioVisual?: boolean; note?: string | null },
) {
  const e = await loadEvent(prisma, entryId);
  enforceEntryNotSealedForWorkingAction({ status: e.status });
  if (e.currentStage !== Stage.S2 && e.currentStage !== Stage.S3) {
    throw new PolicyGateBlockedError(
      `NOT_AT_S3`,
      STAGE_NO[e.currentStage] < 2
        ? "The event is checked once it reaches Negotiation — add its hall and move it on first"
        : "The event is reserved already — a change now goes on the kitchen's order",
    );
  }
  await enforceMayApprove(prisma, "EVENT_CHECK", actor.actorLevel);
  if (!input.venue || !input.catering || !input.audioVisual) {
    throw new ValidationError("Tick all three — the hall, the catering and the audio-visual — once each is confirmed");
  }
  if (!e.spaceAllocations.length) throw new ValidationError("The event has no hall yet — add one before it is checked");
  const note = input.note?.trim() || null;
  if (note && note.length > 500) throw new ValidationError("The note is longer than 500 characters — shorten it");
  await trace(prisma, e, actor, EVENT_CHECKED, {
    checklist: { venue: true, catering: true, audioVisual: true },
    note,
    people: e.eventBooking?.people ?? null,
    needs: e.eventBooking?.needs ?? null,
    halls: e.spaceAllocations.map((a) => ({ hall: a.space.name, day: a.eventDate ? ymdUtc(a.eventDate) : null, from: a.startTime, to: a.endTime })),
    programmeLines: e.eventProgrammeLines.length,
  }, "UPDATE");
  return readEventCheck(prisma, entryId);
}

const NEXT: Partial<Record<Stage, Stage>> = { S1: Stage.S2, S2: Stage.S3, S3: Stage.S4, S4: Stage.S5, S5: Stage.S7, S7: Stage.S8, S8: Stage.S9 };

/** Move the event booking one step on, after its own checks. */
export async function moveEvent(prisma: PrismaClient, actor: Actor, entryId: string, input: { to: Stage; version?: number }) {
  const e = await loadEvent(prisma, entryId);
  enforceEntryNotSealedForWorkingAction({ status: e.status });
  if (e.status === EntryStatus.PARKED) throw new ValidationError("This event is parked — take it back first");
  if (input.version != null && input.version !== e.version) {
    throw new PolicyGateBlockedError("VERSION_MISMATCH", "The event changed on another screen — the page now shows where it stands");
  }
  const expected = NEXT[e.currentStage];
  if (!expected || input.to !== expected) {
    throw new PolicyGateBlockedError(`NOT_AT_${e.currentStage}`, `The event is at ${STEP_WORD[e.currentStage]} — its next step is ${expected ? STEP_WORD[expected] : "none"}`);
  }
  const ready = await eventReadiness(prisma, entryId);
  const missing = ready.items.find((i) => !i.met);
  if (missing) throw new PolicyGateBlockedError("EVENT_NOT_READY", `Not yet — ${missing.label.charAt(0).toLowerCase()}${missing.label.slice(1)}`);

  if (e.currentStage === Stage.S1) {
    // The halls are held from here: check each again, now that it will hold.
    for (const a of e.spaceAllocations) {
      const clashes = await findHallConflicts(prisma, { spaceId: a.spaceId, eventDate: a.eventDate!, startTime: a.startTime!, endTime: a.endTime!, excludeEntryId: entryId });
      if (clashes.length) throw new ValidationError(hallTakenWords(a.space.name, dayWord(a.eventDate!), clashes, a.space.turnaroundMinutes));
    }
  }

  const result = await prisma.$transaction(async (tx) => {
    const now = new Date();
    switch (e.currentStage) {
      case Stage.S1: {
        await tx.spaceAllocation.updateMany({ where: { entryId, state: SpaceAllocationState.QUOTED }, data: { state: SpaceAllocationState.HELD } });
        // The Inquiry clock stops: the event has moved on.
        const timers = await tx.timerRecord.findMany({ where: { entryId, timerType: "ENTRY_EXPIRY", status: "SCHEDULED" }, select: { id: true, pgBossJobId: true } });
        if (timers.length) {
          const engine = await getTimerEngine();
          await Promise.all(timers.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
          await tx.timerRecord.updateMany({ where: { id: { in: timers.map((t) => t.id) } }, data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actor.actorId, cancelledReason: "S1_TO_S2_PROGRESSION" } });
        }
        await stepTx(tx, e, Stage.S2, actor, { hallsHeld: e.spaceAllocations.length });
        break;
      }
      case Stage.S2: {
        await tx.quotation.updateMany({ where: { entryId, sealedAt: null }, data: { sealedAt: now } });
        const existing = await tx.folio.findUnique({ where: { entryId } });
        if (!existing) {
          const folioId = await allocateReadableId(tx, "FOLIO" as const, now);
          await tx.folio.create({ data: { id: folioId, entryId, state: FolioState.PROVISIONAL, billingModel: null, createdBy: actor.actorId, outstandingBalance: 0, advancePaymentReconciliationComplete: true } });
          await tx.traceEvent.create({
            data: {
              eventType: "FOLIO.CREATED", actorId: actor.actorId, actorLevel: actor.actorLevel, entityType: "Folio", entityId: folioId, operation: "CREATE",
              timestamp: now, stageContext: Stage.S3, inquiryId: e.inquiryId, entryId, payload: { folioId, entryId, kind: "EVENT" }, createdBy: actor.actorId,
            },
          });
        }
        await stepTx(tx, e, Stage.S3, actor);
        break;
      }
      case Stage.S3: {
        await tx.spaceAllocation.updateMany({ where: { entryId, state: { in: [SpaceAllocationState.QUOTED, SpaceAllocationState.HELD] } }, data: { state: SpaceAllocationState.CONFIRMED } });
        await stepTx(tx, e, Stage.S4, actor, { hallsConfirmed: e.spaceAllocations.length });
        break;
      }
      case Stage.S4:
        await stepTx(tx, e, Stage.S5, actor);
        break;
      case Stage.S5: {
        if (e.folio) await tx.folio.update({ where: { id: e.folio.id }, data: { state: FolioState.LIVE, convertedToLiveAt: now, convertedBy: actor.actorId } });
        await tx.eventBooking.update({ where: { entryId }, data: { startedAt: now } });
        await stepTx(tx, e, Stage.S7, actor, { note: "The event started — no rooms, no keys, no IDs" });
        break;
      }
      case Stage.S7:
        await stepTx(tx, e, Stage.S8, actor);
        break;
      case Stage.S8: {
        await stepTx(tx, { ...e, currentStage: Stage.S8 }, Stage.S9, actor);
        await tx.entry.update({ where: { id: entryId }, data: { status: EntryStatus.CLOSED, closedAt: now, closedBy: actor.actorId, closedAs: "COMPLETED" } });
        break;
      }
      default:
        break;
    }
    return tx.entry.findUniqueOrThrow({ where: { id: entryId } });
  });
  return result;
}

/** An event called off before it starts: the halls given back, the booking cancelled. */
export async function cancelEvent(prisma: PrismaClient, actor: Actor, entryId: string, reason: string) {
  const why = reason?.trim();
  if (!why) throw new ValidationError("Say why the event is called off");
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    enforceEntryNotSealedForWorkingAction({ status: e.status });
    if (STAGE_NO[e.currentStage] >= 7) throw new ValidationError("The event has started — it is settled at Check-out, not cancelled");
    if (e.folio) {
      const pays = await tx.paymentRecord.findMany({ where: { folioId: e.folio.id }, select: { amount: true, paymentDirection: true } });
      const held = pays.reduce((s, p) => (p.paymentDirection === "IN" ? s.add(p.amount) : s.sub(p.amount)), ZERO);
      if (held.gt(0)) {
        const words = Number(held.toFixed(2)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        throw new ValidationError(`Nu ${words} was paid on this event — refund it first (Charges & payments), then cancel`);
      }
    }
    const released = await tx.spaceAllocation.updateMany({ where: { entryId, state: { not: SpaceAllocationState.RELEASED } }, data: { state: SpaceAllocationState.RELEASED, releasedAt: new Date() } });
    await tx.entry.update({
      where: { id: entryId },
      data: { status: EntryStatus.CANCELLED, closedAt: new Date(), closedBy: actor.actorId, closedAs: "CANCELLED", closedReason: why, version: { increment: 1 } },
    });
    const timers = await tx.timerRecord.findMany({ where: { entryId, status: "SCHEDULED" }, select: { id: true, pgBossJobId: true } });
    if (timers.length) {
      const engine = await getTimerEngine();
      await Promise.all(timers.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
      await tx.timerRecord.updateMany({ where: { id: { in: timers.map((t) => t.id) } }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelledBy: actor.actorId, cancelledReason: "EVENT_CANCELLED" } });
    }
    await trace(tx, e, actor, "EVENT.CANCELLED", { reason: why, hallsReleased: released.count, step: e.currentStage });
    return { cancelled: entryId, hallsReleased: released.count };
  });
}
