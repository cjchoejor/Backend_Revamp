/**
 * A bill read day by day (2026-12-04, operator: "in the folio line page, implement a date wise
 * collapsable bar, when that date is opened it can fetch the data fast for that dates folio lines").
 *
 * Why: the booking read carries only the newest 100 lines of a bill (`entry-detail-include.ts`), and a
 * four-room stay passes 100 lines in four nights. The desk read that list as the whole bill — the nights
 * card called eight posted nights "not on this bill" and the correction picker could not offer any
 * charge older than three days (ENT-20261122-0003, 309 lines, on the hotel's server).
 *
 * So the desk asks for the days first — each day's date, how many charges and lines, and the day's
 * total — and then one day's lines when that day is opened. A day is the line's charge date (the night
 * a room charge is for, the day a charge was posted on); a correction is dated with the correction.
 *
 * Money: a day's total is the plain Decimal sum of its lines — the rule "billed so far" is on the
 * billing summary (`sumMoneyBy` over every line), so the days always add up to it exactly. Charges are
 * counted with `classifyFolioLine`, the one reading of a line every bill uses.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { classifyFolioLine } from "../../lib/folio-tax-lines.js";
import { round2, sumMoneyBy } from "../../lib/money.js";

/** Which slice of the bill: every line, one room's, one space's, or the lines naming neither. */
export type FolioLinesSlice = { roomId?: string | null; spaceId?: string | null; whole?: boolean };

function sliceWhere(slice: FolioLinesSlice): Prisma.FolioLineWhereInput {
  if (slice.roomId) return { roomId: slice.roomId };
  if (slice.spaceId) return { spaceId: slice.spaceId };
  if (slice.whole) return { roomId: null, spaceId: null };
  return {};
}

function moneyNumber(d: Prisma.Decimal): number {
  return Number(round2(d).toString());
}

function dayOf(chargeDate: Date): string {
  return chargeDate.toISOString().slice(0, 10);
}

async function requireFolio(prisma: PrismaClient, folioId: string) {
  const folio = await prisma.folio.findUnique({ where: { id: folioId }, select: { id: true, entryId: true } });
  if (!folio) throw new NotFoundError("Folio");
  return folio;
}

export type FolioDay = {
  /** YYYY-MM-DD — the charge date. */
  date: string;
  /** Charges on the day — service charge and GST lines not counted. */
  charges: number;
  /** Every line on the day, tax lines included. */
  lines: number;
  /** The day's lines added up (Decimal on the server), two decimals. */
  total: number;
};

/** The days of a bill (or one slice of it), newest first. */
export async function listFolioDays(
  prisma: PrismaClient,
  folioId: string,
  slice: FolioLinesSlice = {},
): Promise<{ folioId: string; days: FolioDay[]; lineCount: number; total: number }> {
  await requireFolio(prisma, folioId);
  const lines = await prisma.folioLine.findMany({
    where: { folioId, ...sliceWhere(slice) },
    select: { amount: true, chargeDate: true, lineType: true, description: true },
  });
  const byDay = new Map<string, typeof lines>();
  for (const l of lines) {
    const d = dayOf(l.chargeDate);
    const list = byDay.get(d) ?? [];
    list.push(l);
    byDay.set(d, list);
  }
  const days: FolioDay[] = [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([date, ls]) => ({
      date,
      charges: ls.filter((l) => classifyFolioLine(l) === "CHARGE").length,
      lines: ls.length,
      total: moneyNumber(sumMoneyBy(ls, "amount")),
    }));
  return { folioId, days, lineCount: lines.length, total: moneyNumber(sumMoneyBy(lines, "amount")) };
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** One day's lines of a bill (or of one slice), newest posted first — as the booking read sends lines. */
export async function listFolioLinesOnDay(prisma: PrismaClient, folioId: string, date: string, slice: FolioLinesSlice = {}) {
  if (!YMD.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00.000Z`))) {
    throw new ValidationError("The day does not read as a date");
  }
  await requireFolio(prisma, folioId);
  const from = new Date(`${date}T00:00:00.000Z`);
  const to = new Date(from.getTime() + 86_400_000);
  return prisma.folioLine.findMany({
    where: { folioId, chargeDate: { gte: from, lt: to }, ...sliceWhere(slice) },
    orderBy: [{ postedAt: "desc" }, { id: "desc" }],
  });
}
