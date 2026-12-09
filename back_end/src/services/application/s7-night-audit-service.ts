import { dayWord } from "../../lib/plain-words.js";
import type { ActorLevel, Prisma, PrismaClient } from "@prisma/client";
import { enforceNightAuditOperatingDateEnded, enforceNightAuditOperatingDateNotAhead } from "../../policies/24-night-audit/p61-night-audit-complete-before-s7-to-s8.js";
import { effectiveCheckOutDate, hotelTodayUtc, ymdUtc } from "../../lib/stay-dates.js";
import { FolioLineType, NightAuditRunStatus, Stage } from "@prisma/client";
import { MissingConfigurationError, NotFoundError, ValidationError } from "../../lib/errors.js";
import { randomUUID } from "node:crypto";
import { recalculateNextDayTimers } from "../infrastructure/next-day-timer-service.js";
import { allocateReadableId, allocateFolioLineId } from "../../lib/readable-id.js";
import { frozenCompositionByRoom, rentPeriodOn, splitFrozenRow } from "../../lib/frozen-room-composition.js";
import { periodWords } from "../../lib/apartment-rent.js";
import { lineTax, shareForNight } from "../../lib/stay-posting.js";
import { maybePromptInterimPaymentTx } from "../domain/interim-payment-service.js";
import { enforceFolioLiveForNightAuditProcessing } from "../../policies/13-billing-model/p31-folio-live-charge-and-night-audit-context.js";
import { recomputeFolioOutstandingBalance } from "../../lib/folio-outstanding-from-payment.js";
import { maybeWriteCreditCeilingEvents } from "../domain/s7-folio-lines-service.js";
import { resolveBillingModelForNewLine } from "../../lib/billing-model-defaults.js";
import { resolveChargeRates } from "../infrastructure/compute-stay-charges.js";
import { mulMoney, round2, toDecimal, ZERO } from "../../lib/money.js";
import {
  NIGHT_AUDIT_MEAL_PLAN_DESCRIPTION_PREFIX,
  NIGHT_AUDIT_ROOM_CHARGE_DESCRIPTION_PREFIX,
  gstLineDescription,
  serviceChargeLineDescription,
} from "../../lib/folio-tax-lines.js";
import { apartmentBedLineDescription, apartmentBedsOnNight, NIGHT_AUDIT_APARTMENT_BED_PREFIX } from "../domain/apartment-extras-service.js";

function operatingDateUtc(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
}

function num(d: Prisma.Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d.toString());
}

type PerRoomPost = {
  assignmentId: string;
  roomId: string;
  roomNumber: string;
  amount: number;
  /**
   * ROOM_CHARGE for the accommodation, F_AND_B for the meal plan (2026-09-11). One night of
   * one room posts up to two lines, so the folio can say what the money was for — a bill on
   * MAP+D used to show the dinner nowhere, folded inside the room charge.
   */
  lineType: FolioLineType;
  /** Description string used for both display and idempotency (per-room lookup). */
  description: string;
  /** The room's own tax toggles from its composition (S2 negotiation) — default apply. */
  serviceChargeApplies: boolean;
  gstApplies: boolean;
};

type EntryNightPlan = {
  entryId: string;
  folioId: string;
  /** One per room active on operatingDate. Empty when no assignments cover this date. */
  perRoomPosts: PerRoomPost[];
  ceiling: Prisma.Decimal | null;
};

/**
 * What the night's audit posts for each in-house booking (`entryWhere` narrows which): one plan
 * per booking, holding only the per-room lines not yet on its folio — the lookup below is what
 * keeps a second pass over the same night from posting twice. Worked out before any write so the
 * audit record can be created in its final (immutable) form.
 */
/**
 * The rooms a booking holds on a night: within the ENTRY's stay window first, then each row's
 * own dates (a row with none is the legacy whole-stay row). The plan posts for these; the
 * check-out gate asks whether each of them carries its room charge.
 */
function assignmentsActiveOn<A extends { startDate: Date | null; endDate: Date | null }>(
  entry: {
    reservation: { frozenCheckInDate: Date; frozenCheckOutDate: Date } | null;
    checkInDate: Date | null;
    checkOutDate: Date | null;
    actualCheckOutDate?: Date | null;
    roomAssignments?: A[] | null;
  },
  opTime: number,
): A[] {
  const stayStart = entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? null;
  const stayEnd = effectiveCheckOutDate(entry);
  const withinStay =
    (stayStart == null || operatingDateUtc(stayStart).getTime() <= opTime) &&
    (stayEnd == null || opTime < operatingDateUtc(stayEnd).getTime());
  return !withinStay
    ? []
    : (entry.roomAssignments ?? []).filter((a) => {
        if (a.startDate == null || a.endDate == null) return true; // legacy whole-stay
        return a.startDate.getTime() <= opTime && opTime < a.endDate.getTime();
      });
}

/**
 * Whether a booking's own night is posted — every room it held that night carries its room
 * charge (2026-09-25). This is what a manual run for one booking leaves behind, since it writes
 * no hotel-wide record; the check-out gate and the early-departure preview read it beside the
 * hotel's record. A night on which the booking held no room reads as posted — nothing to post.
 */
export async function isBookingNightPosted(prisma: PrismaClient, entryId: string, operatingDate: Date): Promise<boolean> {
  const op = operatingDateUtc(operatingDate);
  const one = await bookingNightsOnBill(prisma, entryId, [op]);
  return one.get(op.toISOString().slice(0, 10)) ?? false;
}

/**
 * The same question for many nights at once (2026-12-04) — one read of the booking and one of its
 * room lines. YYYY-MM-DD → whether every room the booking held that night carries its room charge
 * (true for a night it held no room). Read by the move to Check-out and by settlement for EVERY night
 * of the stay, and by the desk's nights card: a night the hotel's run audited while this booking held
 * no room for it — the stay ended on 28 Nov and was extended over it on 30 Nov — has a complete hotel
 * record and nothing on this bill (ENT-20261122-0003).
 */
export async function bookingNightsOnBill(prisma: PrismaClient, entryId: string, operatingDates: Date[]): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  const ops = [...new Set(operatingDates.map((d) => operatingDateUtc(d).getTime()))].map((t) => new Date(t));
  if (!ops.length) return out;
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: { reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true, frozenCommercialTerms: true } }, folio: { select: { id: true } }, roomAssignments: true },
  });
  if (!entry || !entry.folio) {
    for (const op of ops) out.set(op.toISOString().slice(0, 10), false);
    return out;
  }
  // An apartment's night is posted when its rent period's line is (2026-11-25): the rent goes on
  // the period's first night, and a room let with its apartment carries none of its own.
  const rentOf = frozenCompositionByRoom([entry.reservation?.frozenCommercialTerms ?? null]);
  const needsOf = new Map<string, Array<{ roomId: string; date: Date }>>();
  for (const op of ops) {
    const opYmd = op.toISOString().slice(0, 10);
    const needs = assignmentsActiveOn(entry, op.getTime()).flatMap((a) => {
      const rent = rentOf.get(a.roomId)?.rent ?? null;
      if (!rent) return [{ roomId: a.roomId, date: op }];
      const period = rentPeriodOn(rent, opYmd);
      if (!period || !(Number(period.net) > 0)) return [];
      return [{ roomId: a.roomId, date: new Date(`${period.from}T00:00:00.000Z`) }];
    });
    needsOf.set(opYmd, needs);
  }
  const all = [...needsOf.values()].flat();
  const posted = new Set<string>();
  if (all.length) {
    const lines = await prisma.folioLine.findMany({
      where: {
        folioId: entry.folio.id,
        lineType: FolioLineType.ROOM_CHARGE,
        roomId: { in: [...new Set(all.map((x) => x.roomId))] },
        chargeDate: { in: [...new Set(all.map((x) => x.date.getTime()))].map((t) => new Date(t)) },
      },
      select: { roomId: true, chargeDate: true },
    });
    for (const l of lines) posted.add(`${l.roomId}|${l.chargeDate.getTime()}`);
  }
  for (const [ymd, needs] of needsOf) out.set(ymd, needs.every((x) => posted.has(`${x.roomId}|${x.date.getTime()}`)));
  return out;
}

/**
 * Each night of the stay as the desk's nights card shows it (2026-12-04): whether it has ended on the
 * hotel's calendar, whether it is on this booking's bill (`bookingNightsOnBill`), the hotel's run for
 * it, and the room-charge lines dated that night. Read from the server because the booking read
 * carries only the newest 100 lines of a bill.
 */
export async function listStayNights(prisma: PrismaClient, entryId: string) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: { reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true } }, folio: { select: { id: true } } },
  });
  if (!entry) throw new NotFoundError("Entry");
  const hotelToday = hotelTodayUtc();
  const stayStart = entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? null;
  const stayEnd = effectiveCheckOutDate(entry);
  const nights: Date[] = [];
  if (stayStart && stayEnd) {
    for (let t = operatingDateUtc(stayStart).getTime(); t < operatingDateUtc(stayEnd).getTime(); t += 86_400_000) nights.push(new Date(t));
  }
  const [onBill, records, lines] = await Promise.all([
    bookingNightsOnBill(prisma, entryId, nights),
    nights.length ? prisma.nightAuditRecord.findMany({ where: { operatingDate: { in: nights } }, select: { operatingDate: true, runStatus: true } }) : [],
    entry.folio && nights.length
      ? prisma.folioLine.findMany({
          where: { folioId: entry.folio.id, lineType: FolioLineType.ROOM_CHARGE },
          select: { id: true, roomId: true, amount: true, chargeDate: true, description: true, room: { select: { roomNumber: true } } },
          orderBy: { id: "asc" },
        })
      : [],
  ]);
  // A correction sits under the night it corrects, not the day it was made (2026-12-09: a package changed in
  // house corrects 7, 8 and 9 Dec on the 9th; all three read under the 9th, and 7 Dec still said 2,040).
  const nightOfLine = new Map(lines.map((l) => [l.id, ymdUtc(l.chargeDate)]));
  const nightOf = (l: (typeof lines)[number]) => {
    const orig = /^Correction for ([^:]+):/.exec(l.description)?.[1]?.trim();
    return (orig && nightOfLine.get(orig)) || ymdUtc(l.chargeDate);
  };
  const runOf = new Map(records.map((r) => [ymdUtc(r.operatingDate), r.runStatus]));
  const last = nights.length ? ymdUtc(nights[nights.length - 1]) : null;
  return {
    entryId,
    hotelToday: ymdUtc(hotelToday),
    lastNight: last,
    nights: nights.map((n) => {
      const ymd = ymdUtc(n);
      return {
        date: ymd,
        ended: n.getTime() < hotelToday.getTime(),
        onBill: onBill.get(ymd) ?? false,
        hotelRun: runOf.get(ymd) ?? null,
        roomCharges: lines
          .filter((l) => nightOf(l) === ymd)
          .map((l) => ({
            lineId: l.id,
            roomId: l.roomId,
            roomNumber: l.room?.roomNumber ?? null,
            amount: Number(round2(toDecimal(l.amount)).toString()),
            /** A line that puts an earlier one right ("Correction for …"). */
            correction: l.description.startsWith("Correction for"),
          })),
      };
    }),
    /** Nights that have ended and are not on this booking's bill — what the move to Check-out and settlement refuse on. */
    missing: nights.filter((n) => n.getTime() < hotelToday.getTime() && !(onBill.get(ymdUtc(n)) ?? false)).map(ymdUtc),
  };
}

/**
 * The manual run, for ONE booking (2026-09-25, operator ruling: "night audit should only run
 * for the specific booking if done manually").
 *
 * The hotel-wide run at 08:00 stays what it was: it seals the day for everyone and is not
 * touched here. This posts one booking's night — the same per-room lines, the same companions,
 * the same idempotent lookup, so the hotel's run finds them already there and posts nothing
 * twice — and writes NO hotel-wide record: the record is what once made the morning run a no-op
 * for every other guest (Policy 61's history). What it leaves behind is the booking's own lines,
 * which the check-out gate reads as this booking's night being done.
 *
 * It may post TONIGHT — the guest settling in the evening and leaving before the morning run —
 * but never a night ahead of today, and never a night outside the stay. A night posted ahead and
 * then not slept (an early departure recorded the same evening) is corrected on the folio like
 * any other wrong line; it is not undone here.
 */
export async function runNightAuditForEntry(
  prisma: PrismaClient,
  actorId: string,
  input: { operatingDate: string; entryId: string },
  /** Who posted it and why (2026-10-29): the desk's button, the check-in itself, a change tonight. */
  opts?: { actorLevel?: string; cause?: "DESK" | "CHECK_IN" | "CHANGED_TONIGHT" | "EXTENSION" },
): Promise<{ entryId: string; operatingDate: string; posted: number; lines: string[]; hotelRecordId: string | null }> {
  if (!input.operatingDate?.trim()) throw new ValidationError("Pick the night to post");
  const d = new Date(input.operatingDate);
  if (Number.isNaN(d.getTime())) throw new ValidationError("The night does not read as a date");
  const operatingDate = operatingDateUtc(d);
  enforceNightAuditOperatingDateNotAhead({ operatingDate, hotelToday: hotelTodayUtc() });

  const entry = await prisma.entry.findUnique({
    where: { id: input.entryId },
    include: { reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true } }, roomAssignments: { select: { id: true } } },
  });
  if (!entry) throw new NotFoundError("Entry");
  if (entry.currentStage !== Stage.S7 || entry.status !== "ACTIVE") {
    throw new ValidationError("A night is posted for a booking that is in-house — this one is not");
  }
  const stayStart = entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? null;
  const stayEnd = effectiveCheckOutDate(entry);
  const op = operatingDate.getTime();
  if ((stayStart && op < operatingDateUtc(stayStart).getTime()) || (stayEnd && op >= operatingDateUtc(stayEnd).getTime())) {
    throw new ValidationError(`${dayWord(operatingDate)} is not a night of this stay`);
  }

  const { plan, notProcessed } = await planNightForEntries(prisma, operatingDate, { id: input.entryId });
  if (notProcessed.includes(input.entryId) || plan.length === 0) {
    throw new ValidationError("This booking's night could not be posted — its bill is not open");
  }
  const p = plan[0];
  // If the hotel's run already sealed this date, stamp the lines with its record so the invoice
  // pairs the companions with their room line exactly as it does for the hotel's own posting.
  const hotelRecord = await prisma.nightAuditRecord.findUnique({ where: { operatingDate }, select: { id: true } });
  if (p.perRoomPosts.length === 0) {
    return { entryId: input.entryId, operatingDate: ymdUtc(operatingDate), posted: 0, lines: [], hotelRecordId: hotelRecord?.id ?? null };
  }
  const { gstRate, serviceChargeRate } = await resolveChargeRates(prisma);
  await prisma.$transaction(async (tx) => {
    await postEntryNightPlanTx(tx, p, { recordId: hotelRecord?.id ?? null, operatingDate, actorId, gstRate, serviceChargeRate });
    await tx.traceEvent.create({
      data: {
        eventType: "NIGHT_AUDIT.BOOKING_NIGHT_POSTED",
        actorId,
        actorLevel: (opts?.actorLevel ?? "L2") as ActorLevel,
        entityType: "Entry",
        entityId: input.entryId,
        operation: "CREATE",
        timestamp: new Date(),
        stageContext: Stage.S7,
        inquiryId: entry.inquiryId ?? undefined,
        entryId: input.entryId,
        payload: {
          operatingDate: operatingDate.toISOString(),
          lines: p.perRoomPosts.map((x) => x.description),
          hotelRecordId: hotelRecord?.id ?? null,
          aheadOfHotelRun: !hotelRecord,
          cause: opts?.cause ?? "DESK",
        },
        createdBy: actorId,
      },
    });
  });
  return {
    entryId: input.entryId,
    operatingDate: ymdUtc(operatingDate),
    posted: p.perRoomPosts.length,
    lines: p.perRoomPosts.map((x) => x.description),
    hotelRecordId: hotelRecord?.id ?? null,
  };
}

export async function planNightForEntries(
  prisma: PrismaClient,
  operatingDate: Date,
  entryWhere: Prisma.EntryWhereInput = {},
  /** Every line the night should carry, posted or not — tonight's correction reads it (2026-10-29). */
  opts?: { includePosted?: boolean },
): Promise<{ plan: EntryNightPlan[]; notProcessed: string[] }> {
  const entries = await prisma.entry.findMany({
    where: { currentStage: Stage.S7, status: "ACTIVE", ...entryWhere },
    include: {
      reservation: true,
      folio: true,
      // Phase C (2026-07-27): include room assignments so we can post per-room charges
      // using each assignment's frozen composition subtotal. Fall back to reservation
      // frozenRate for assignments with no composition (pre-Phase-A rows).
      roomAssignments: {
        include: { room: { select: { roomNumber: true } } },
      },
    },
  });

  const notProcessed: string[] = [];
  const plan: EntryNightPlan[] = [];

  for (const entry of entries) {
    try {
      if (!entry.folio) throw new NotFoundError("Folio");
      enforceFolioLiveForNightAuditProcessing({ folioState: entry.folio.state });

      // Assignments active on operatingDate: startDate <= operatingDate < endDate.
      // Assignments with NULL startDate (legacy whole-stay) are active for every date the
      // entry is in S7 — same behaviour as before.
      const opTime = operatingDate.getTime();
      // A room charge for a night outside the ENTRY's own stay window is always wrong —
      // found live 2026-08-24: a catch-up audit for a past date posted room charges onto a
      // stay that began days later, because its extension-run assignment row carries a null
      // startDate, which the legacy whole-stay rule below reads as "active on every date".
      // The stay window clamps first; the per-row ranges refine within it.
      const activeAssignments = assignmentsActiveOn(entry, opTime);

      // Build per-room post plan. For each active assignment:
      //   - Preferred: use its `frozenSubtotal` (stay-total from composition) divided by
      //     the assignment's night count → per-night amount for THIS room.
      //   - Fall back to reservation.frozenRate when composition wasn't populated
      //     (single-room legacy bookings pre-Phase-A).
      const fallbackRate = num(entry.reservation?.frozenRate ?? null);
      // The frozen split — accommodation vs meals — read from the reservation's own terms,
      // the operative quotation as the fallback. See `frozen-room-composition.ts` for why the
      // ROW owns the total and the composition owns only the proportion.
      // The reservation's own frozen terms are the authority at S7 — the booking is confirmed
      // by definition here, so there is no un-frozen case to fall back to.
      const composition = frozenCompositionByRoom([entry.reservation?.frozenCommercialTerms ?? null]);
      const perRoomPostCandidates: PerRoomPost[] = [];
      for (const a of activeAssignments) {
        const roomNumber = a.room.roomNumber ?? a.roomId.slice(0, 6);
        // Nights from the row when it is dated; the composition supplies them otherwise. That
        // second case is the bug this fixes — an undated row used to fall through to the
        // ROOM-only `frozenRate` and silently drop the meals.
        const rowNights =
          a.startDate && a.endDate
            ? Math.max(1, Math.round((a.endDate.getTime() - a.startDate.getTime()) / 86_400_000))
            : null;
        const split = splitFrozenRow({
          roomId: a.roomId,
          rowSubtotal: a.frozenSubtotal,
          rowNights,
          composition: composition.get(a.roomId),
        });

        // Legacy row with no composition anywhere: one flat room line, exactly as before.
        // Otherwise each part is shared over the row's nights in whole chhertum, the last night
        // taking what is left (`stay-posting.ts`, 2026-11-10), so the nights add up to exactly
        // the frozen figures — the rule the quotation priced the room's tax on.
        const rowStart = a.startDate ?? entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? null;
        const nightIndex = rowStart
          ? Math.round((opTime - operatingDateUtc(rowStart).getTime()) / 86_400_000)
          : 0;
        const accommodationPerNight = split
          ? Number(shareForNight(split.accommodation, split.nights, nightIndex).toFixed(2))
          : fallbackRate;
        const mealsPerNight = split ? Number(shareForNight(split.meals, split.nights, nightIndex).toFixed(2)) : 0;

        // An apartment let monthly or weekly (2026-11-25): the rent is posted like rent, each period
        // as ONE line on its first night, taxed as a line, exactly as it was quoted, and nothing for
        // the apartment on its other nights. A meal plan, if any, still by the night.
        const rent = composition.get(a.roomId)?.rent ?? null;
        if (rent) {
          const opYmd = new Date(opTime).toISOString().slice(0, 10);
          const period = rentPeriodOn(rent, opYmd);
          if (period && period.from === opYmd && Number(period.net) > 0) {
            perRoomPostCandidates.push({
              assignmentId: a.id,
              roomId: a.roomId,
              roomNumber,
              amount: Number(period.net),
              lineType: FolioLineType.ROOM_CHARGE,
              description: `${NIGHT_AUDIT_ROOM_CHARGE_DESCRIPTION_PREFIX} · Room ${roomNumber} · rent, apartment ${rent.unitLabel} · ${periodWords(period, rent.plan)}`,
              serviceChargeApplies: a.isFoc ? false : a.serviceChargeApplies !== false,
              gstApplies: a.isFoc ? false : a.gstApplies !== false,
            });
          }
          if (mealsPerNight > 0) {
            perRoomPostCandidates.push({
              assignmentId: a.id,
              roomId: a.roomId,
              roomNumber,
              amount: mealsPerNight,
              lineType: FolioLineType.F_AND_B,
              description: `${NIGHT_AUDIT_MEAL_PLAN_DESCRIPTION_PREFIX} · Room ${roomNumber}`,
              serviceChargeApplies: a.isFoc ? false : a.serviceChargeApplies !== false,
              gstApplies: a.isFoc ? false : a.gstApplies !== false,
            });
          }
          continue;
        }

        perRoomPostCandidates.push({
          assignmentId: a.id,
          roomId: a.roomId,
          roomNumber,
          amount: accommodationPerNight,
          lineType: FolioLineType.ROOM_CHARGE,
          description: `${NIGHT_AUDIT_ROOM_CHARGE_DESCRIPTION_PREFIX} · Room ${roomNumber}`,
          // An FOC room prices to 0 already; a room negotiated SC- or GST-exempt at S2 keeps
          // that exemption on the ledger, exactly as its frozenTotal was computed.
          serviceChargeApplies: a.isFoc ? false : a.serviceChargeApplies !== false,
          gstApplies: a.isFoc ? false : a.gstApplies !== false,
        });

        // The meal plan as its own line — only when the frozen terms actually price one, so a
        // room-only (EP) booking gains nothing and no folio grows an empty 0.00 row.
        if (mealsPerNight > 0) {
          perRoomPostCandidates.push({
            assignmentId: a.id,
            roomId: a.roomId,
            roomNumber,
            amount: mealsPerNight,
            lineType: FolioLineType.F_AND_B,
            description: `${NIGHT_AUDIT_MEAL_PLAN_DESCRIPTION_PREFIX} · Room ${roomNumber}`,
            serviceChargeApplies: a.isFoc ? false : a.serviceChargeApplies !== false,
            gstApplies: a.isFoc ? false : a.gstApplies !== false,
          });
        }
      }

      // An extra bed asked for during an apartment stay (2026-11-27): one line a night per bed record,
      // at its rate a bed without taxes, on the apartment's first room, taxed as any line.
      for (const b of await apartmentBedsOnNight(prisma, entry.id, operatingDate)) {
        const amount = Number(b.ratePerBed.mul(b.beds).toDecimalPlaces(2).toFixed(2));
        if (!(amount > 0)) continue;
        perRoomPostCandidates.push({
          assignmentId: "",
          roomId: b.roomId,
          roomNumber: b.unitLabel,
          amount,
          lineType: FolioLineType.SERVICE,
          description: apartmentBedLineDescription(b),
          serviceChargeApplies: true,
          gstApplies: true,
        });
      }

      // Idempotency: skip any per-room post whose (folioId, description, chargeDate) already exists.
      // Uses `description` as the discriminator since FolioLine has no roomId column.
      const perRoomPosts: PerRoomPost[] = [];
      for (const p of perRoomPostCandidates) {
        if (opts?.includePosted) {
          perRoomPosts.push(p);
          continue;
        }
        const already = await prisma.folioLine.findFirst({
          where: {
            folioId: entry.folio.id,
            lineType: p.lineType,
            chargeDate: operatingDate,
            description: p.description,
          },
        });
        if (!already) perRoomPosts.push(p);
      }

      // No assignments today (pre-check-in or checkout complete) → nothing to post; but the
      // entry itself is still "processed" as long as the folio is LIVE.
      plan.push({
        entryId: entry.id,
        folioId: entry.folio.id,
        perRoomPosts,
        // SIG-S7 Policy 45 — carried so the post-charge ceiling re-check below still runs.
        ceiling: entry.reservation?.creditCeilingIfExtended ?? null,
      });
    } catch {
      notProcessed.push(entry.id);
    }
  }

  return { plan, notProcessed };
}

/**
 * Tonight, posted ahead and then changed (2026-10-29). Tonight is posted the moment the guest checks
 * in (and the desk may post it by hand), before the hotel's run. A change made "from tonight" — a
 * room change, a change of extra beds or meals, a room released, the guest leaving early — moves
 * tonight onto another basis, and the lines already on the bill would charge tonight twice (the old
 * room's line, then the new room's at the hotel's run) or at the old price.
 *
 * So tonight's lines are put right at once: each night-audit line already posted for tonight is
 * corrected to what the night audit would post now (to zero when the room no longer sleeps the
 * guest tonight, or the stay ends today), its service charge and GST moving with it; a room that
 * now sleeps the guest tonight and has no line yet is posted. The hotel's run then finds every line
 * there and posts nothing more. Nothing posted for tonight → nothing to do: the run posts it right.
 */
export async function reconcileTonightPostedAhead(
  prisma: PrismaClient,
  input: { entryId: string; actorId: string; actorLevel?: string; reason: string },
): Promise<{ corrected: Array<{ lineId: string; from: number; to: number }>; posted: string[] }> {
  const operatingDate = hotelTodayUtc();
  const ymd = ymdUtc(operatingDate);
  const entry = await prisma.entry.findUnique({
    where: { id: input.entryId },
    select: { id: true, inquiryId: true, status: true, currentStage: true, folio: { select: { id: true, state: true } } },
  });
  if (!entry?.folio || entry.folio.state !== "LIVE") return { corrected: [], posted: [] };
  const folioId = entry.folio.id;
  const posted = await prisma.folioLine.findMany({
    where: {
      folioId,
      chargeDate: operatingDate,
      lineType: { in: [FolioLineType.ROOM_CHARGE, FolioLineType.F_AND_B, FolioLineType.SERVICE] },
      OR: [
        { description: { startsWith: NIGHT_AUDIT_ROOM_CHARGE_DESCRIPTION_PREFIX } },
        { description: { startsWith: NIGHT_AUDIT_MEAL_PLAN_DESCRIPTION_PREFIX } },
        // An apartment's extra bed (2026-11-27): ended tonight, its line is put right too.
        { description: { startsWith: NIGHT_AUDIT_APARTMENT_BED_PREFIX } },
      ],
    },
    select: { id: true, lineType: true, description: true, amount: true },
  });
  if (posted.length === 0) return { corrected: [], posted: [] };

  // What tonight should carry now: only while the guest is in house and tonight is a night of the stay.
  const inHouse = entry.status === "ACTIVE" && entry.currentStage === Stage.S7;
  const candidates = inHouse
    ? ((await planNightForEntries(prisma, operatingDate, { id: entry.id }, { includePosted: true })).plan[0]?.perRoomPosts ?? [])
    : [];

  const { correctCharge } = await import("../domain/s7-folio-lines-service.js");
  const corrected: Array<{ lineId: string; from: number; to: number }> = [];
  for (const line of posted) {
    const corrections = await prisma.folioLine.findMany({
      where: { folioId, description: { startsWith: `Correction for ${line.id}:` } },
      select: { amount: true },
    });
    const net = round2(toDecimal(line.amount).add(corrections.reduce((a, c) => a.add(toDecimal(c.amount)), ZERO)));
    const cand = candidates.find((c) => c.lineType === line.lineType && c.description === line.description);
    const target = round2(toDecimal(cand ? cand.amount : 0));
    if (net.equals(target)) continue;
    await correctCharge(
      prisma,
      folioId,
      input.actorId,
      {
        entryId: entry.id,
        originalFolioLineId: line.id,
        reason: input.reason,
        correctToAmount: Number(target),
        correctionDate: ymd,
      },
      { cause: "NIGHT_PUT_RIGHT" },
    );
    corrected.push({ lineId: line.id, from: Number(net), to: Number(target) });
  }

  // A room that sleeps the guest tonight now and has no line yet: posted, exactly as the run would.
  let postedLines: string[] = [];
  const missing = candidates.filter((c) => !posted.some((l) => l.lineType === c.lineType && l.description === c.description));
  if (inHouse && missing.length > 0) {
    const r = await runNightAuditForEntry(
      prisma,
      input.actorId,
      { operatingDate: ymd, entryId: entry.id },
      { actorLevel: input.actorLevel, cause: "CHANGED_TONIGHT" },
    );
    postedLines = r.lines;
  }

  if (corrected.length || postedLines.length) {
    await prisma.traceEvent.create({
      data: {
        eventType: "NIGHT_AUDIT.TONIGHT_RECONCILED",
        actorId: input.actorId,
        actorLevel: (input.actorLevel ?? "L1") as ActorLevel,
        entityType: "Entry",
        entityId: entry.id,
        operation: "UPDATE",
        timestamp: new Date(),
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId ?? undefined,
        entryId: entry.id,
        payload: { operatingDate: operatingDate.toISOString(), reason: input.reason, corrected, posted: postedLines },
        createdBy: input.actorId,
      },
    });
  }
  return { corrected, posted: postedLines };
}

/** A failure to post or put right tonight goes on the booking's history — never silent. */
async function traceTonightFailure(prisma: PrismaClient, entryId: string, actorId: string, what: string, e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  console.warn(`[night-audit] ${what} failed for ${entryId}:`, message);
  await prisma.traceEvent
    .create({
      data: {
        eventType: "NIGHT_AUDIT.TONIGHT_FAILED",
        actorId,
        actorLevel: "SYSTEM",
        entityType: "Entry",
        entityId: entryId,
        operation: "ALERT",
        timestamp: new Date(),
        entryId,
        payload: { what, message },
        createdBy: actorId,
      },
    })
    .catch(() => {});
}

export async function reconcileTonightBestEffort(
  prisma: PrismaClient,
  input: { entryId: string; actorId: string; actorLevel?: string; reason: string },
) {
  try {
    return await reconcileTonightPostedAhead(prisma, input);
  } catch (e) {
    await traceTonightFailure(prisma, input.entryId, input.actorId, "putting tonight's charge right", e);
    return null;
  }
}

/**
 * Tonight, posted the moment the guest checks in (2026-10-29, operator: "as soon as a guest checks in
 * the folio can log the night audit for that night automatically — it doesn't have to wait for the
 * night audit timer, but the timer running shouldn't double charge them for the same night"). The
 * same posting as the desk's "Post tonight": the hotel's run finds the lines there and posts nothing
 * more. Only tonight, and only when tonight is a night of the stay — earlier nights of a late arrival
 * are the desk's, as before.
 */
export async function postTonightAtCheckIn(prisma: PrismaClient, input: { entryId: string; actorId: string; actorLevel?: string }) {
  try {
    const today = hotelTodayUtc();
    const entry = await prisma.entry.findUnique({
      where: { id: input.entryId },
      select: {
        checkInDate: true,
        checkOutDate: true,
        actualCheckOutDate: true,
        reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true } },
      },
    });
    if (!entry) return null;
    const start = entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? null;
    const end = effectiveCheckOutDate(entry);
    const t = today.getTime();
    if (!start || !end || t < operatingDateUtc(start).getTime() || t >= operatingDateUtc(end).getTime()) return null;
    return await runNightAuditForEntry(
      prisma,
      input.actorId,
      { operatingDate: ymdUtc(today), entryId: input.entryId },
      { actorLevel: input.actorLevel, cause: "CHECK_IN" },
    );
  } catch (e) {
    await traceTonightFailure(prisma, input.entryId, input.actorId, "posting tonight at check-in", e);
    return null;
  }
}

/** Post one booking's lines for the night, stamped with the audit record, and what follows them. */
async function postEntryNightPlanTx(
  tx: Prisma.TransactionClient,
  p: EntryNightPlan,
  ctx: { recordId: string | null; operatingDate: Date; actorId: string; gstRate: number; serviceChargeRate: number },
) {
  const { recordId, operatingDate, actorId, gstRate, serviceChargeRate } = ctx;
  // Post one FolioLine per active room assignment (Phase C, 2026-07-27). When no
  // assignments are active on operatingDate (pre-check-in / post-checkout / all rooms
  // already posted today), this loop is a no-op.
  if (p.perRoomPosts.length > 0) {
    // Split billing: the night as it was SOLD — the room and the meal plan in the frozen
    // package — goes to whoever pays the room (the ROOM_CHARGE default). The meal plan was
    // quoted to, frozen for and agreed by that payer; routing it by the F&B default sent an
    // agency's package breakfast to the guest's bucket (2026-09-18). Meals the guest orders at
    // the desk are posted by `postCharge` as F&B and still follow the F&B default.
    const stayBillingModel = await resolveBillingModelForNewLine(tx, p.folioId, FolioLineType.ROOM_CHARGE);
    for (const post of p.perRoomPosts) {
      const billingModel = stayBillingModel ?? null;
      // Decimal-safe: the stored room amount and the base the tax is computed on are the
      // same rounded figure (a float per-night split would otherwise be rounded by the
      // column and taxed on the unrounded value).
      const roomAmount = round2(toDecimal(post.amount));
      await tx.folioLine.create({
        data: {
          id: await allocateFolioLineId(tx, p.folioId),
          folioId: p.folioId,
          lineType: post.lineType,
          description: post.description,
          amount: roomAmount,
          currency: "BTN",
          chargeDate: operatingDate,
          stage: Stage.S7,
          postedBy: actorId,
          nightAuditRecordId: recordId,
          billingModel,
          // Per-room folio attribution (2026-08-14) — the room this night's charge is for.
          roomId: post.roomId,
        },
      });
      if (roomAmount.gt(0)) {
        // Same companion pair `postCharge` writes, stamped with the audit record so the
        // invoice can pair them with their room line. Service charge first, then GST on
        // (net + service charge) — the hotel-wide compound rule, the one the quotation priced
        // the room's tax on (`lineTax`, 2026-11-10).
        const tax = lineTax(roomAmount, {
          serviceChargeApplies: post.serviceChargeApplies,
          gstApplies: post.gstApplies,
          serviceChargeRate,
          gstRate,
        });
        const serviceCharge = tax.serviceCharge;
        if (serviceCharge.gt(0)) {
          await tx.folioLine.create({
            data: {
              id: await allocateFolioLineId(tx, p.folioId),
              folioId: p.folioId,
              lineType: FolioLineType.SERVICE,
              description: serviceChargeLineDescription(serviceChargeRate, post.description),
              amount: serviceCharge,
              currency: "BTN",
              chargeDate: operatingDate,
              stage: Stage.S7,
              postedBy: actorId,
              nightAuditRecordId: recordId,
              billingModel,
              roomId: post.roomId,
            },
          });
        }
        const gst = tax.gst;
        if (gst.gt(0)) {
          await tx.folioLine.create({
            data: {
              id: await allocateFolioLineId(tx, p.folioId),
              folioId: p.folioId,
              lineType: FolioLineType.OTHER,
              description: gstLineDescription(gstRate, post.description),
              amount: gst,
              currency: "BTN",
              chargeDate: operatingDate,
              stage: Stage.S7,
              postedBy: actorId,
              nightAuditRecordId: recordId,
              billingModel,
              roomId: post.roomId,
            },
          });
        }
      }
    }
    await recomputeFolioOutstandingBalance(tx, p.folioId);
    // SIG-S7 Policy 45 — the credit ceiling must be evaluated "per night audit cycle", not
    // only at point-of-service postCharge. The room charge just raised the outstanding balance,
    // so re-check the tier thresholds and emit CreditCeilingThresholdEvent (+ W12) on crossing.
    if (p.ceiling != null) {
      const updatedFolio = await tx.folio.findUniqueOrThrow({ where: { id: p.folioId } });
      await maybeWriteCreditCeilingEvents(tx, {
        entryId: p.entryId,
        folioId: p.folioId,
        ceilingAmount: p.ceiling,
        outstandingBalance: updatedFolio.outstandingBalance,
        actorId,
      });
    }
  }
  // Long stays (2026-08-21, operator ruling): every `interimPayment.schedule.everyNights`
  // nights slept, raise an "interim payment due" prompt on the Stay step — the forgetting-
  // proof default; the desk can always ask earlier by hand. Best-effort: a prompt that
  // can't be written must not fail the audit.
  await maybePromptInterimPaymentTx(tx, { entryId: p.entryId, folioId: p.folioId, operatingDate, actorId }).catch(() => {});
}

/**
 * Running an audited night again catches up the bookings that run could not charge (2026-09-18).
 * The record is hotel-wide and the rerun used to return it untouched — so a booking that came
 * in-house AFTER the night's audit ran (a check-in completed in the system after the audit, a
 * late arrival) never had that night charged, and settlement then refused its room charges as
 * short of the frozen stay. The catch-up takes only those bookings, and the ones the run itself
 * could not process (a PARTIAL run): a booking first in-house after the record was written, or
 * named on it as not processed. Everything else — including every imported folio that carries
 * its own room lines — is left exactly as it was. The record stays immutable; the lines carry
 * its id and the catch-up is traced.
 */
async function catchUpAuditedNight(
  prisma: PrismaClient,
  actorId: string,
  record: { id: string; createdAt: Date; entriesNotProcessed: Prisma.JsonValue | null },
  operatingDate: Date,
) {
  const firstInHouse = await prisma.stageDwellRecord.groupBy({
    by: ["entryId"],
    where: { stage: Stage.S7, entry: { currentStage: Stage.S7, status: "ACTIVE" } },
    _min: { enteredAt: true },
  });
  const late = firstInHouse.filter((r) => r._min.enteredAt != null && r._min.enteredAt > record.createdAt).map((r) => r.entryId);
  const skipped = Array.isArray(record.entriesNotProcessed) ? record.entriesNotProcessed.filter((x): x is string => typeof x === "string") : [];
  const ids = Array.from(new Set([...late, ...skipped]));
  if (ids.length === 0) return { caughtUp: 0 } as const;

  const { plan, notProcessed } = await planNightForEntries(prisma, operatingDate, { id: { in: ids } });
  const posting = plan.filter((p) => p.perRoomPosts.length > 0);
  if (posting.length === 0 && notProcessed.length === 0) return { caughtUp: 0 } as const;

  const { gstRate, serviceChargeRate } = await resolveChargeRates(prisma);
  await prisma.$transaction(async (tx) => {
    for (const p of posting) {
      await postEntryNightPlanTx(tx, p, { recordId: record.id, operatingDate, actorId, gstRate, serviceChargeRate });
    }
    await tx.traceEvent.create({
      data: {
        eventType: "NIGHT_AUDIT.CAUGHT_UP",
        actorId,
        actorLevel: "SYSTEM",
        entityType: "NightAuditRecord",
        entityId: record.id,
        operation: "UPDATE",
        timestamp: new Date(),
        stageContext: Stage.S7,
        inquiryId: null,
        entryId: null,
        payload: {
          operatingDate: operatingDate.toISOString(),
          entries: posting.map((p) => ({ entryId: p.entryId, lines: p.perRoomPosts.map((x) => x.description) })),
          stillNotProcessed: notProcessed,
        },
        createdBy: actorId,
      },
    });
  });
  return { caughtUp: posting.length } as const;
}

export async function runNightAudit(prisma: PrismaClient, actorId: string, input: { operatingDate: string }) {
  if (!input.operatingDate?.trim()) throw new ValidationError("Pick the night to post");
  const d = new Date(input.operatingDate);
  if (Number.isNaN(d.getTime())) throw new ValidationError("The night does not read as a date");
  const operatingDate = operatingDateUtc(d);

  // Policy 61 (2026-08-22): only a night that has ENDED on the hotel calendar is auditable. The
  // desk used "run it for today" to audit the final night in the morning and check a guest out a
  // day early through the standard route; and because this record is hotel-wide and the rerun
  // below is idempotent, the real nightly run then posted nothing for everyone else that night.
  enforceNightAuditOperatingDateEnded({ operatingDate, hotelToday: hotelTodayUtc() });

  // The events on (Stay) put their ended days on their bills first (2026-12-10): a day's halls and
  // its meals and refreshments, each once (event-posting-service). One that fails is left for the desk.
  {
    const { postEndedEventDays } = await import("../domain/event-posting-service.js");
    await postEndedEventDays(prisma, operatingDate).catch(() => []);
  }

  const existing = await prisma.nightAuditRecord.findUnique({ where: { operatingDate } });
  if (existing) {
    // A rerun posts nothing new for anyone the run already covered (the per-room lookup keeps it
    // idempotent) — it only catches up the bookings the run could not charge.
    const { caughtUp } = await catchUpAuditedNight(prisma, actorId, existing, operatingDate);
    return { ...existing, caughtUp };
  }

  // Service charge + GST companion lines (2026-08-18): the per-room ROOM_CHARGE is the NET
  // per-night figure (`frozenSubtotal` / nights, or the net `frozenRate`), so on its own the
  // folio under-billed every stay by SC + GST on the rooms while the quotation, the S8 final
  // invoice and every guest-facing email carried them — the S8/S9 figures could not agree.
  // The audit now posts the same two companions `postCharge` posts for a manual charge, so
  // the ledger's room bucket equals the room's frozen tax-inclusive total. Same rates, same
  // compound rule (GST on net + service charge), same descriptions.
  const { gstRate, serviceChargeRate } = await resolveChargeRates(prisma);

  // Pre-compute processing decisions outside transaction so the NightAuditRecord can be created in its final (immutable) form.
  const { plan, notProcessed } = await planNightForEntries(prisma, operatingDate);
  const processedCount = plan.length;

  await prisma.$transaction(async (tx) => {
    const recordId = await allocateReadableId(tx, "NIGHT_AUDIT" as const);
    await tx.nightAuditRecord.create({
      data: {
        id: recordId,
        operatingDate,
        runStatus: notProcessed.length === 0 ? NightAuditRunStatus.COMPLETE : NightAuditRunStatus.PARTIAL,
        entriesProcessedCount: processedCount,
        entriesNotProcessed: notProcessed,
        createdBy: actorId,
      },
    });

    for (const p of plan) {
      await postEntryNightPlanTx(tx, p, { recordId, operatingDate, actorId, gstRate, serviceChargeRate });
    }

    // AC-S7-06: PARTIAL run escalates to FOM (modelled as an immutable TraceEvent).
    if (notProcessed.length > 0) {
      await (tx as any).traceEvent.create({
        data: {
          eventType: "NIGHT_AUDIT.PARTIAL_FOM_ESCALATED",
          actorId: "SYSTEM",
          actorLevel: "SYSTEM",
          entityType: "NightAuditRecord",
          entityId: recordId,
          operation: "ALERT",
          timestamp: new Date(),
          stageContext: Stage.S7,
          inquiryId: null,
          entryId: null,
          payload: { operatingDate: operatingDate.toISOString(), entriesNotProcessed: notProcessed },
          createdBy: "SYSTEM",
        },
      });
    }
  });

  // AC-S7-07: after COMPLETE run, next-day timers are recalculated.
  if (notProcessed.length === 0) {
    await recalculateNextDayTimers(prisma, "SYSTEM", { operatingDate });
  }
  return prisma.nightAuditRecord.findUniqueOrThrow({ where: { operatingDate } });
}

/** GET snapshot for an operating date (UTC calendar day). */
export async function getNightAuditRecordByOperatingDate(prisma: PrismaClient, operatingDateIsoDay: string) {
  const d = new Date(operatingDateIsoDay);
  if (Number.isNaN(d.getTime())) throw new ValidationError("The night does not read as a date");
  const operatingDate = operatingDateUtc(d);
  const rec = await prisma.nightAuditRecord.findUnique({
    where: { operatingDate },
    include: { anomalies: true, folioLines: { take: 500, orderBy: { postedAt: "desc" } } },
  });
  if (!rec) throw new NotFoundError("NightAuditRecord");
  return rec;
}

