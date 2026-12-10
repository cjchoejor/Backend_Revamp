/**
 * An event's days on the bill (2026-12-10, docs/claude-notes/events-and-catering.md).
 *
 * Each day of an event goes on its bill once: every hall hired that day (its rate × its units, none
 * when the day's package has the hall in it) and every item of the day's programme at the number
 * billed — the number promised (the final number, else the number expected), more if more were
 * served. Each line carries its service charge and GST, as every charge does (the same companions
 * postCharge writes). The night audit posts a day once it has ended; the desk may post a day from
 * the day itself on. Written in its own transaction, as the night audit writes a room night, so a
 * night already audited does not shut the day out; each hall and programme line is marked posted in
 * the same transaction, so a day is never posted twice.
 */
import { FolioLineType, FolioState, HallHireKind, Prisma, Stage, type PrismaClient } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { allocateFolioLineId } from "../../lib/readable-id.js";
import { round2 } from "../../lib/money.js";
import { hotelTodayUtc, ymdUtc } from "../../lib/stay-dates.js";
import { recomputeFolioOutstandingBalance } from "../../lib/folio-outstanding-from-payment.js";
import { postChargeTaxCompanionsTx } from "./s7-folio-lines-service.js";
import { billedCount, folioLineTypeFor, type Actor } from "./event-booking-service.js";

const HIRE: Record<HallHireKind, string> = { FULL_DAY: "full day", HALF_DAY: "half day", HOURLY: "by the hour" };
const dayWord = (d: Date) => d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** What a day of an event puts on its bill, and whether each part is already there. */
export async function postEventDay(prisma: PrismaClient, actor: Actor, entryId: string, ymd: string, source: "DESK" | "NIGHT_AUDIT") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) throw new ValidationError("The day is not a date");
  const date = new Date(`${ymd}T00:00:00.000Z`);
  return prisma.$transaction(async (tx) => {
    // One day of one event at a time: a second post waits, then finds it done.
    await tx.$executeRaw`SELECT 1 FROM event_bookings WHERE "entryId" = ${entryId} FOR UPDATE`;
    const e = await tx.entry.findUnique({
      where: { id: entryId },
      include: {
        folio: true,
        spaceAllocations: { where: { state: { not: "RELEASED" }, eventDate: date }, include: { space: true }, orderBy: { startTime: "asc" } },
        eventProgrammeLines: { where: { eventDate: date }, orderBy: [{ time: "asc" }, { sortOrder: "asc" }], include: { cateringItem: { select: { includesHall: true } } } },
      },
    });
    if (!e) throw new NotFoundError("Entry");
    if (e.kind !== "EVENT") throw new ValidationError("This booking is not an event");
    if (e.status !== "ACTIVE") throw new ValidationError("The event has ended — nothing more goes on its bill");
    if (e.currentStage !== Stage.S7) throw new ValidationError("An event's days go on the bill while it is on (Stay)");
    if (!e.folio || e.folio.state !== FolioState.LIVE) throw new ValidationError("The event's bill is not open");
    if (date > hotelTodayUtc()) throw new ValidationError(`${dayWord(date)} has not come yet — a day goes on the bill from the day itself`);
    if (!e.spaceAllocations.length) throw new ValidationError(`${dayWord(date)} is not one of this event's days`);

    const folioId = e.folio.id;
    const billingModel = e.folio.billingModel ?? "GUEST_PAY";
    const now = new Date();
    const posted: Array<{ what: string; amount: string; lineId: string | null }> = [];
    const usedDescriptions = new Set<string>();
    const unique = (d: string) => {
      let out = d, n = 2;
      while (usedDescriptions.has(out)) out = `${d} (${n++})`;
      usedDescriptions.add(out);
      return out;
    };
    // Descriptions already on this bill for this day — a companion finds its charge by its words.
    for (const l of await tx.folioLine.findMany({ where: { folioId, chargeDate: date }, select: { description: true } })) usedDescriptions.add(l.description);

    const writeLine = async (lineType: FolioLineType, description: string, amount: Prisma.Decimal, spaceId: string | null, serviceCharge = true) => {
      const line = await tx.folioLine.create({
        data: {
          id: await allocateFolioLineId(tx, folioId), folioId, lineType, description, amount, currency: "BTN", chargeDate: date,
          stage: Stage.S7, postedBy: actor.actorId, billingModel, spaceId,
        },
      });
      await postChargeTaxCompanionsTx(tx, {
        folioId, baseAmount: Number(amount.toFixed(2)), description, currency: "BTN", chargeDate: date, stage: Stage.S7,
        actorId: actor.actorId, billingModel, spaceId,
        // The row's own terms (2026-12-10): its service charge waived; GST always.
        serviceCharge,
      });
      return line;
    };

    const packageHasHall = e.eventProgrammeLines.some((l) => l.kind === "DAY_PACKAGE" && l.cateringItem?.includesHall);
    for (const a of e.spaceAllocations) {
      if (a.postedAt) continue;
      const units = a.hireKind === HallHireKind.HOURLY ? new Prisma.Decimal(a.hours ?? 0) : new Prisma.Decimal(1);
      const amount = packageHasHall || a.isFoc ? new Prisma.Decimal(0) : round2((a.rate ?? new Prisma.Decimal(0)).mul(units));
      const what = `${a.space.name} hire · ${a.hireKind ? HIRE[a.hireKind] : ""} ${a.startTime}–${a.endTime}${a.hireKind === HallHireKind.HOURLY ? ` (${units.toFixed(2)} h)` : ""}`.replace(/\s+/g, " ");
      let lineId: string | null = null;
      if (amount.gt(0)) lineId = (await writeLine(FolioLineType.SERVICE, unique(what), amount, a.spaceId, a.serviceChargeApplies)).id;
      const marked = await tx.spaceAllocation.updateMany({ where: { id: a.id, postedAt: null }, data: { postedAt: now, postedFolioLineId: lineId } });
      if (marked.count !== 1) throw new ValidationError("This day was put on the bill on another screen — read the bill again");
      posted.push({ what: amount.gt(0) ? what : `${what} — ${packageHasHall ? "in the day package" : a.isFoc ? "free of charge" : "free"}`, amount: amount.toFixed(2), lineId });
    }
    const daySpace = e.spaceAllocations[0]?.spaceId ?? null;
    for (const l of e.eventProgrammeLines) {
      if (l.postedAt) continue;
      const qty = billedCount(l);
      const amount = l.isFoc ? new Prisma.Decimal(0) : round2(l.rate.mul(qty));
      const what = `${l.time ? `${l.time} ` : ""}${l.name} × ${qty}`;
      let lineId: string | null = null;
      if (amount.gt(0)) lineId = (await writeLine(folioLineTypeFor(l.kind) as FolioLineType, unique(what), amount, daySpace, l.serviceChargeApplies)).id;
      const marked = await tx.eventProgrammeLine.updateMany({ where: { id: l.id, postedAt: null }, data: { postedAt: now, postedFolioLineId: lineId } });
      if (marked.count !== 1) throw new ValidationError("This day was put on the bill on another screen — read the bill again");
      posted.push({ what: l.isFoc ? `${what} — free of charge` : what, amount: amount.toFixed(2), lineId });
    }
    await recomputeFolioOutstandingBalance(tx, folioId);
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    await tx.traceEvent.create({
      data: {
        eventType: "EVENT.DAY_POSTED", actorId: actor.actorId, actorLevel: actor.actorLevel, entityType: "Entry", entityId: entryId, operation: "UPDATE",
        timestamp: now, stageContext: Stage.S7, inquiryId: e.inquiryId, entryId, payload: { day: ymd, source, lines: posted } as Prisma.InputJsonValue, createdBy: actor.actorId,
      },
    });
    return { day: ymd, posted };
  });
}

/**
 * The night audit's part (called before the hotel-wide record for the night is made): every event
 * on (Stay) with a day that has ended and is not yet on its bill. A failure on one event is said
 * and left for the desk; the others go on.
 */
export async function postEndedEventDays(prisma: PrismaClient, operatingDate: Date) {
  const rows = await prisma.spaceAllocation.findMany({
    where: {
      eventDate: { lte: operatingDate },
      postedAt: null,
      state: { not: "RELEASED" },
      entry: { kind: "EVENT", status: "ACTIVE", currentStage: Stage.S7, folio: { state: FolioState.LIVE } },
    },
    select: { entryId: true, eventDate: true },
  });
  const days = [...new Set(rows.map((r) => `${r.entryId}|${ymdUtc(r.eventDate!)}`))].sort();
  const out: Array<{ entryId: string; day: string; ok: boolean; message?: string }> = [];
  for (const k of days) {
    const [entryId, day] = k.split("|");
    try {
      await postEventDay(prisma, { actorId: "SYSTEM", actorLevel: "SYSTEM" as never }, entryId, day, "NIGHT_AUDIT");
      out.push({ entryId, day, ok: true });
    } catch (e) {
      out.push({ entryId, day, ok: false, message: (e as Error).message });
    }
  }
  return out;
}
