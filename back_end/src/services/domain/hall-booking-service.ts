/**
 * Halls on bookings (2026-12-10, docs/claude-notes/events-and-catering.md).
 *
 * A hall is booked for one day at a time (SpaceAllocation.eventDate, at UTC midnight like every
 * stay date), from a time to a time on the hotel's clock: a full day, a half day, or by the hour.
 * Two bookings may not share a hall at the same time, and the hall's time between events
 * (Space.turnaroundMinutes) is kept free. An allocation holds the hall once HELD (Negotiation and
 * Set up) or CONFIRMED (Reserve on); one only QUOTED (picked at Inquiry) shows on the diary but
 * holds nothing; RELEASED is given back.
 */
import { HallHireKind, Prisma, SpaceAllocationState, type PrismaClient } from "@prisma/client";
import { ValidationError } from "../../lib/errors.js";
import { guestDisplayName } from "../../lib/guest-display-name.js";

type Db = PrismaClient | Prisma.TransactionClient;

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$|^24:00$/;

export const toMinutes = (t: string) => {
  if (!HHMM.test(t)) throw new ValidationError(`"${t}" is not a time — type it as 09:30`);
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
};
const toHhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

/** The default times of a hire when none are typed. */
export const DEFAULT_WINDOW: Record<Exclude<HallHireKind, "HOURLY">, [string, string]> = {
  FULL_DAY: ["09:00", "17:00"],
  HALF_DAY: ["09:00", "13:00"],
};

/**
 * The hire's times and what it charges for: a full or half day is one unit whatever its hours;
 * by the hour, the hours from start to end.
 */
export function hallWindow(kind: HallHireKind, startTime?: string | null, endTime?: string | null) {
  let start = startTime?.trim() || null;
  let end = endTime?.trim() || null;
  if (kind === HallHireKind.HOURLY) {
    if (!start || !end) throw new ValidationError("A hall by the hour needs its start and end times");
  } else {
    start = start ?? DEFAULT_WINDOW[kind][0];
    end = end ?? DEFAULT_WINDOW[kind][1];
  }
  const s = toMinutes(start!);
  const e = toMinutes(end!);
  if (e <= s) throw new ValidationError(`The hall ends at ${end} — that is not after it starts at ${start}`);
  if (kind === HallHireKind.HALF_DAY && e - s > 6 * 60) {
    throw new ValidationError(`${start} to ${end} is ${((e - s) / 60).toFixed(1)} hours — longer than a half day; take a full day or by the hour`);
  }
  const hours = new Prisma.Decimal(e - s).div(60).toDecimalPlaces(2);
  return { startTime: toHhmm(s), endTime: toHhmm(e), startMin: s, endMin: e, units: kind === HallHireKind.HOURLY ? hours : new Prisma.Decimal(1), hours };
}

const LIVE_ENTRY = { status: { in: ["ACTIVE", "PARKED"] as Array<"ACTIVE" | "PARKED"> } };
const HOLDING: SpaceAllocationState[] = [SpaceAllocationState.HELD, SpaceAllocationState.CONFIRMED];

export type HallConflict = {
  allocationId: string;
  entryId: string;
  title: string;
  startTime: string;
  endTime: string;
  state: SpaceAllocationState;
};

/**
 * Other bookings holding this hall on this day within the window, the time between events
 * included. Only HELD and CONFIRMED hold; a booking's own allocations are left out.
 */
export async function findHallConflicts(
  db: Db,
  args: { spaceId: string; eventDate: Date; startTime: string; endTime: string; excludeEntryId?: string; excludeAllocationId?: string },
): Promise<HallConflict[]> {
  const space = await db.space.findUnique({ where: { id: args.spaceId }, select: { turnaroundMinutes: true } });
  const gap = space?.turnaroundMinutes ?? 0;
  const s = toMinutes(args.startTime);
  const e = toMinutes(args.endTime);
  const others = await db.spaceAllocation.findMany({
    where: {
      spaceId: args.spaceId,
      eventDate: args.eventDate,
      state: { in: HOLDING },
      entry: LIVE_ENTRY,
      ...(args.excludeEntryId ? { entryId: { not: args.excludeEntryId } } : {}),
      ...(args.excludeAllocationId ? { id: { not: args.excludeAllocationId } } : {}),
    },
    include: { entry: { select: { id: true, eventBooking: { select: { title: true } } } } },
  });
  return others
    .filter((o) => o.startTime && o.endTime)
    .filter((o) => {
      const os = toMinutes(o.startTime!);
      const oe = toMinutes(o.endTime!);
      return s < oe + gap && os < e + gap;
    })
    .map((o) => ({
      allocationId: o.id,
      entryId: o.entryId,
      title: o.entry.eventBooking?.title ?? o.entry.id,
      startTime: o.startTime!,
      endTime: o.endTime!,
      state: o.state,
    }));
}

/** The refusal a desk reads when a hall is taken: the fact first, then what to do. */
export function hallTakenWords(hallName: string, day: string, conflicts: HallConflict[], gap: number) {
  const c = conflicts[0];
  const more = conflicts.length > 1 ? ` and ${conflicts.length - 1} more` : "";
  return `${hallName} is taken on ${day} from ${c.startTime} to ${c.endTime} by ${c.title} (${c.entryId})${more}` +
    (gap ? `, with ${gap} minutes kept free between events` : "") + " — pick other times or another hall";
}

export type DiaryBooking = {
  allocationId: string;
  entryId: string;
  stage: string;
  status: string;
  title: string;
  who: string | null;
  people: number | null;
  date: string;
  startTime: string | null;
  endTime: string | null;
  hireKind: HallHireKind | null;
  state: SpaceAllocationState;
};

/** Every hall, and what each is booked for, day by day, between two dates (both included). */
export async function hallDiary(db: Db, from: Date, to: Date) {
  const halls = await db.space.findMany({
    where: { spaceType: "HALL" },
    orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    select: { id: true, code: true, name: true, capacity: true, isAvailable: true, isDeficient: true, turnaroundMinutes: true, fullDayRate: true, halfDayRate: true, hourlyRate: true, comesWith: true },
  });
  const rows = await db.spaceAllocation.findMany({
    where: {
      eventDate: { gte: from, lte: to },
      state: { not: SpaceAllocationState.RELEASED },
      entry: { status: { notIn: ["CANCELLED", "EXPIRED"] } },
    },
    orderBy: [{ eventDate: "asc" }, { startTime: "asc" }],
    include: {
      entry: {
        select: {
          id: true, currentStage: true, status: true,
          eventBooking: { select: { title: true } },
          guestProfile: { select: { firstName: true, lastName: true, title: true } },
          inquiry: { select: { travelAgent: { select: { displayName: true } }, corporateAccount: { select: { displayName: true } } } },
        },
      },
    },
  });
  const bookings: Record<string, DiaryBooking[]> = {};
  for (const r of rows) {
    const who = r.entry.inquiry.corporateAccount?.displayName ?? r.entry.inquiry.travelAgent?.displayName ??
      (guestDisplayName(r.entry.guestProfile) || null);
    (bookings[r.spaceId] ??= []).push({
      allocationId: r.id,
      entryId: r.entryId,
      stage: r.entry.currentStage,
      status: r.entry.status,
      title: r.entry.eventBooking?.title ?? "Event",
      who,
      people: r.people,
      date: r.eventDate!.toISOString().slice(0, 10),
      startTime: r.startTime,
      endTime: r.endTime,
      hireKind: r.hireKind,
      state: r.state,
    });
  }
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
    halls: halls.map((h) => ({
      ...h,
      fullDayRate: h.fullDayRate?.toFixed(2) ?? null,
      halfDayRate: h.halfDayRate?.toFixed(2) ?? null,
      hourlyRate: h.hourlyRate?.toFixed(2) ?? null,
      bookings: bookings[h.id] ?? [],
    })),
  };
}
