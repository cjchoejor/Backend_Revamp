/**
 * The POS tab's dashboard (2026-12-07, operator: "a dashboard, showing the revenue generated for the
 * day, or date range, use graphs, also show which food was ordered the most, and the revenue they
 * generated"; docs/claude-notes/pos.md).
 *
 * Every figure is read off the tills' own bills (`pos.bills`, `pos.bill_lines`) as they were uploaded,
 * summed by Postgres in exact numerics and returned as strings with two decimals. Nothing is priced
 * here and the desk adds nothing up.
 *
 * The words, one rule for every figure:
 *  - A bill counts on the day the hotel closed it (`billDay`), between `from` and `to` inclusive.
 *  - Sold: a closed bill (SETTLED) that was not given free. Its money is in Sales and the payment split.
 *  - Given free: a closed bill paid COMPLIMENTARY. Counted apart, never in Sales.
 *  - Voided: a bill voided at the till (after closing, or deleted while held). Counted apart.
 *  - Sales = the bills' net (after discount, before service charge and GST); "with taxes" = their total.
 *  - An item's sales are its lines' amounts (price × quantity, before the bill's discount and taxes) on
 *    sold bills; how many were ordered counts the free bills too. Packaging lines are not dishes.
 *
 * Up or down (2026-12-07, operator: "you know how okx, or trading sites show charts with meaningful
 * colors, show like that"): every figure comes with the same figure for the period before, and the
 * change between them, worked out here in exact numerics.
 *  - The period before is as many days just before `from`; a range from the 1st of a month to a day in
 *    it is set against the same days of the month before ("this month" against last month so far), and
 *    a whole month against the whole month before.
 *  - A range that ends today is set against its period before only up to the same time of day, so a
 *    morning is never set against a whole day.
 *  - Each column of the chart is set against the one before it, the first against the hour, day or
 *    month just before the range.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { hotelCalendarYmd } from "../../lib/stay-dates.js";
import { HOTEL_TIMEZONE } from "../infrastructure/pdf-templates/legphel-document-format.js";

type Db = PrismaClient;
const D = Prisma.Decimal;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 366;
/** A till heard from within this long is "working". */
const WORKING_MS = 10 * 60 * 1000;

const MODE_WORDS: Record<string, string> = {
  CASH: "Cash",
  SCAN: "Scan (QR)",
  CARD: "Card",
  ROOM: "Charged to rooms",
  CREDIT: "Credit",
  NONE: "Not recorded",
};

/** A closed bill not given free: its money is a sale. */
const SOLD = Prisma.sql`b.status = 'SETTLED' AND coalesce(b."paymentMode", '') <> 'COMPLIMENTARY' AND coalesce(b."paymentStatus", '') <> 'COMPLIMENTARY'`;
/** A closed bill given free. */
const FREE = Prisma.sql`b.status = 'SETTLED' AND (coalesce(b."paymentMode", '') = 'COMPLIMENTARY' OR coalesce(b."paymentStatus", '') = 'COMPLIMENTARY')`;

const money = (v: Prisma.Decimal | string | number | null | undefined) => new D(v ?? 0).toFixed(2);
const share = (part: Prisma.Decimal, whole: Prisma.Decimal) => (whole.isZero() ? "0.0" : part.div(whole).mul(100).toFixed(1));

export type Direction = "UP" | "DOWN" | "SAME";
/** One figure against the period before: by how much it moved, and the share of what it was. */
export type Change = { previous: string; diff: string; pct: string | null; dir: Direction };

/** `cur` against `prev`, both exact; `diff` and `pct` are unsigned, `dir` says which way. A move from
 *  nothing has no share (`pct` null). */
function changeOf(cur: Prisma.Decimal | string | number, prev: Prisma.Decimal | string | number, places = 2): Change {
  const c = new D(cur);
  const p = new D(prev);
  const diff = c.sub(p);
  const dir: Direction = diff.isZero() ? "SAME" : diff.isPositive() ? "UP" : "DOWN";
  return {
    previous: p.toFixed(places),
    diff: diff.abs().toFixed(places),
    pct: p.isZero() ? null : diff.abs().div(p.abs()).mul(100).toFixed(1),
    dir,
  };
}

function addDaysYmd(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The period a range is set against (see the header). */
function periodBefore(from: string, to: string, days: number): { from: string; to: string; sameDaysOfMonth: boolean } {
  if (days > 1 && from.slice(8) === "01" && from.slice(0, 7) === to.slice(0, 7)) {
    const first = new Date(`${from}T00:00:00Z`);
    first.setUTCMonth(first.getUTCMonth() - 1);
    const pFrom = first.toISOString().slice(0, 10);
    const lastOfMonth = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    // A whole month is set against the whole month before, whatever their lengths.
    const toIsMonthEnd = addDaysYmd(to, 1).slice(8) === "01";
    const day = toIsMonthEnd ? lastOfMonth : Math.min(Number(to.slice(8)), lastOfMonth);
    return { from: pFrom, to: `${pFrom.slice(0, 8)}${String(day).padStart(2, "0")}`, sameDaysOfMonth: true };
  }
  const pTo = addDaysYmd(from, -1);
  return { from: addDaysYmd(pTo, -(days - 1)), to: pTo, sameDaysOfMonth: false };
}

function dayList(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** Bills, sales and the rest over one stretch of days (`where` names the days and the outlet). */
async function readTotals(prisma: Db, where: Prisma.Sql) {
  const [t] = await prisma.$queryRaw<
    Array<{
      bills: number;
      gross: string; discount: string; net: string; service_charge: string; gst: string; total: string;
      credit_owed: string;
      free_bills: number; free_total: string;
      voided_bills: number; voided_total: string;
    }>
  >`SELECT
      count(*) FILTER (WHERE ${SOLD})::int AS bills,
      coalesce(sum(b.gross) FILTER (WHERE ${SOLD}), 0)::text AS gross,
      coalesce(sum(b.discount) FILTER (WHERE ${SOLD}), 0)::text AS discount,
      coalesce(sum(b.net) FILTER (WHERE ${SOLD}), 0)::text AS net,
      coalesce(sum(b."serviceCharge") FILTER (WHERE ${SOLD}), 0)::text AS service_charge,
      coalesce(sum(b.gst) FILTER (WHERE ${SOLD}), 0)::text AS gst,
      coalesce(sum(b.total) FILTER (WHERE ${SOLD}), 0)::text AS total,
      coalesce(sum(b."amountDue") FILTER (WHERE ${SOLD} AND b."paymentMode" = 'CREDIT'), 0)::text AS credit_owed,
      count(*) FILTER (WHERE ${FREE})::int AS free_bills,
      coalesce(sum(b.total) FILTER (WHERE ${FREE}), 0)::text AS free_total,
      count(*) FILTER (WHERE b.status = 'VOIDED')::int AS voided_bills,
      coalesce(sum(b.total) FILTER (WHERE b.status = 'VOIDED'), 0)::text AS voided_total
    FROM pos.bills b WHERE ${where}`;
  const total = new D(t.total);
  return {
    bills: t.bills,
    gross: money(t.gross),
    discount: money(t.discount),
    net: money(t.net),
    serviceCharge: money(t.service_charge),
    gst: money(t.gst),
    total: money(total),
    averageBill: t.bills ? total.div(t.bills).toFixed(2) : "0.00",
    creditOwed: money(t.credit_owed),
    freeBills: t.free_bills,
    freeTotal: money(t.free_total),
    voidedBills: t.voided_bills,
    voidedTotal: money(t.voided_total),
  };
}

export type PosDashboardInput = { from?: string | null; to?: string | null; outletId?: string | null };

export async function posDashboard(prisma: Db, input: PosDashboardInput, now: Date = new Date()) {
  const today = hotelCalendarYmd(now);
  const from = input.from?.trim() || today;
  const to = input.to?.trim() || from;
  if (!YMD.test(from) || !YMD.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw new ValidationError("Pick the dates as a day, month and year");
  }
  if (from > to) throw new ValidationError("The first day is after the last — pick them the other way round");
  const days = dayList(from, to);
  if (days.length > MAX_DAYS) throw new ValidationError(`Pick at most ${MAX_DAYS} days — ${days.length} are picked`);

  const outlets = await prisma.posOutlet.findMany({
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: { id: true, code: true, name: true, isActive: true },
  });
  const outletId = input.outletId?.trim() || null;
  if (outletId && !outlets.some((o) => o.id === outletId)) throw new NotFoundError("Outlet");

  const where = Prisma.sql`b."billDay" BETWEEN ${from}::date AND ${to}::date ${outletId ? Prisma.sql`AND b."outletId" = ${outletId}` : Prisma.empty}`;

  const totals = await readTotals(prisma, where);

  // The period before, cut at the same time of day when this range ends today.
  const before = periodBefore(from, to, days.length);
  const cutAt = to === today ? new Date(now.getTime() - (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${before.to}T00:00:00Z`))) : null;
  const beforeWhere = Prisma.sql`b."billDay" BETWEEN ${before.from}::date AND ${before.to}::date ${outletId ? Prisma.sql`AND b."outletId" = ${outletId}` : Prisma.empty} ${
    cutAt ? Prisma.sql`AND NOT (b."billDay" = ${before.to}::date AND (coalesce(b."settledAt", b."voidedAt", b."openedAt") AT TIME ZONE 'UTC') > ${cutAt.toISOString()}::timestamptz)` : Prisma.empty
  }`;
  const beforeTotals = await readTotals(prisma, beforeWhere);
  const changes = {
    net: changeOf(totals.net, beforeTotals.net),
    total: changeOf(totals.total, beforeTotals.total),
    bills: changeOf(totals.bills, beforeTotals.bills, 0),
    averageBill: changeOf(totals.averageBill, beforeTotals.averageBill),
    serviceCharge: changeOf(totals.serviceCharge, beforeTotals.serviceCharge),
    gst: changeOf(totals.gst, beforeTotals.gst),
    discount: changeOf(totals.discount, beforeTotals.discount),
    creditOwed: changeOf(totals.creditOwed, beforeTotals.creditOwed),
    freeTotal: changeOf(totals.freeTotal, beforeTotals.freeTotal),
    voidedTotal: changeOf(totals.voidedTotal, beforeTotals.voidedTotal),
  };
  const total = new D(totals.total);

  // How it was paid: the sold bills' totals by how each stands now.
  const modes = await prisma.$queryRaw<Array<{ mode: string; bills: number; total: string }>>`
    SELECT coalesce(b."paymentMode", 'NONE') AS mode, count(*)::int AS bills, sum(b.total)::text AS total
    FROM pos.bills b WHERE ${where} AND ${SOLD} GROUP BY 1 ORDER BY sum(b.total) DESC`;

  // Sales over the range: by hour for one day, by day up to three months, by month beyond.
  const step: "hour" | "day" | "month" = days.length === 1 ? "hour" : days.length <= 92 ? "day" : "month";
  let series: Array<{ key: string; label: string; bills: number; net: string }>;
  if (step === "hour") {
    const rows = await prisma.$queryRaw<Array<{ h: number; bills: number; net: string }>>`
      -- The bill's times are stored as UTC without a zone: name UTC first, then read the hotel's hour.
      SELECT extract(hour FROM ((coalesce(b."settledAt", b."openedAt") AT TIME ZONE 'UTC') AT TIME ZONE ${HOTEL_TIMEZONE}))::int AS h,
             count(*)::int AS bills, sum(b.net)::text AS net
      FROM pos.bills b WHERE ${where} AND ${SOLD} GROUP BY 1`;
    const byHour = new Map(rows.map((r) => [r.h, r]));
    // The hours the outlet worked: from the first to the last with a bill, at least 8:00 to 22:00.
    const hours = rows.map((r) => r.h);
    const first = Math.min(8, ...hours);
    const last = Math.max(22, ...hours);
    series = [];
    for (let h = first; h <= last; h++) {
      const r = byHour.get(h);
      series.push({ key: String(h), label: `${String(h).padStart(2, "0")}:00`, bills: r?.bills ?? 0, net: money(r?.net) });
    }
  } else if (step === "day") {
    const rows = await prisma.$queryRaw<Array<{ d: string; bills: number; net: string }>>`
      SELECT b."billDay"::text AS d, count(*)::int AS bills, sum(b.net)::text AS net
      FROM pos.bills b WHERE ${where} AND ${SOLD} GROUP BY 1`;
    const byDay = new Map(rows.map((r) => [r.d, r]));
    series = days.map((d) => ({ key: d, label: d, bills: byDay.get(d)?.bills ?? 0, net: money(byDay.get(d)?.net) }));
  } else {
    const rows = await prisma.$queryRaw<Array<{ m: string; bills: number; net: string }>>`
      SELECT to_char(b."billDay", 'YYYY-MM') AS m, count(*)::int AS bills, sum(b.net)::text AS net
      FROM pos.bills b WHERE ${where} AND ${SOLD} GROUP BY 1`;
    const byMonth = new Map(rows.map((r) => [r.m, r]));
    const months = [...new Set(days.map((d) => d.slice(0, 7)))];
    series = months.map((m) => ({ key: m, label: m, bills: byMonth.get(m)?.bills ?? 0, net: money(byMonth.get(m)?.net) }));
  }
  // Each column against the one before it; the first against the hour, day or month just before the
  // range (an hour before the first shown has no bills: the first is the earliest with one, or 8:00).
  let beforeFirst = new D(0);
  if (step !== "hour") {
    const bFrom = step === "day" ? addDaysYmd(from, -1) : (() => {
      const m = new Date(`${from.slice(0, 7)}-01T00:00:00Z`);
      m.setUTCMonth(m.getUTCMonth() - 1);
      return m.toISOString().slice(0, 10);
    })();
    const bTo = step === "day" ? bFrom : addDaysYmd(`${from.slice(0, 7)}-01`, -1);
    const [b] = await prisma.$queryRaw<Array<{ net: string }>>`
      SELECT coalesce(sum(b.net), 0)::text AS net FROM pos.bills b
      WHERE b."billDay" BETWEEN ${bFrom}::date AND ${bTo}::date ${outletId ? Prisma.sql`AND b."outletId" = ${outletId}` : Prisma.empty} AND ${SOLD}`;
    beforeFirst = new D(b.net);
  }
  const points = series.map((p, i) => {
    const c = changeOf(p.net, i === 0 ? beforeFirst : series[i - 1].net);
    return { ...p, dir: c.dir, diff: c.diff, pct: c.pct };
  });

  // The dishes: ordered on every closed bill (free ones too), their sales on sold bills only.
  const itemRows = await prisma.$queryRaw<Array<{ key: string; name: string; category: string | null; quantity: number; sales: string; bills: number }>>`
    SELECT upper(btrim(l.name)) AS key,
           (array_agg(l.name ORDER BY b."billDay" DESC))[1] AS name,
           (array_agg(l.category ORDER BY b."billDay" DESC))[1] AS category,
           sum(l.quantity)::int AS quantity,
           coalesce(sum(l.amount) FILTER (WHERE ${SOLD}), 0)::text AS sales,
           count(DISTINCT b.id)::int AS bills
    FROM pos.bill_lines l JOIN pos.bills b ON b.id = l."billId"
    WHERE ${where} AND b.status = 'SETTLED' AND l."menuItemId" NOT LIKE 'PACKAGING:%'
    GROUP BY upper(btrim(l.name))
    ORDER BY sum(l.quantity) DESC, upper(btrim(l.name))
    LIMIT 500`;
  // The same dishes in the period before, to say which way each went.
  const beforeItems = await prisma.$queryRaw<Array<{ key: string; quantity: number; sales: string }>>`
    SELECT upper(btrim(l.name)) AS key, sum(l.quantity)::int AS quantity, coalesce(sum(l.amount) FILTER (WHERE ${SOLD}), 0)::text AS sales
    FROM pos.bill_lines l JOIN pos.bills b ON b.id = l."billId"
    WHERE ${beforeWhere} AND b.status = 'SETTLED' AND l."menuItemId" NOT LIKE 'PACKAGING:%'
    GROUP BY 1`;
  const beforeByKey = new Map(beforeItems.map((r) => [r.key, r]));
  const itemSalesTotal = itemRows.reduce((a, r) => a.add(r.sales), new D(0));
  const items = itemRows.map((r) => ({
    name: r.name.trim(),
    category: r.category,
    quantity: r.quantity,
    bills: r.bills,
    sales: money(r.sales),
    salesShare: share(new D(r.sales), itemSalesTotal),
    quantityChange: changeOf(r.quantity, beforeByKey.get(r.key)?.quantity ?? 0, 0),
    salesChange: changeOf(r.sales, beforeByKey.get(r.key)?.sales ?? 0),
  }));
  const topBySales = [...items].sort((a, b) => new D(b.sales).cmp(new D(a.sales)) || a.name.localeCompare(b.name)).slice(0, 10);

  // The tills: their state now, and what they closed in the range.
  const tills = await prisma.posTill.findMany({
    where: outletId ? { outletId } : {},
    orderBy: [{ outlet: { sortOrder: "asc" } }, { name: "asc" }],
    select: {
      id: true, name: true, billPrefix: true, isActive: true, keyHash: true, revokedAt: true, lastSeenAt: true, appVersion: true, deviceName: true,
      outlet: { select: { id: true, name: true } },
    },
  });
  const tillRows = await prisma.$queryRaw<Array<{ till: string; bills: number; total: string; last_bill: Date | null }>>`
    SELECT b."tillId" AS till, count(*) FILTER (WHERE ${SOLD})::int AS bills,
           coalesce(sum(b.total) FILTER (WHERE ${SOLD}), 0)::text AS total, max(b."settledAt") AS last_bill
    FROM pos.bills b WHERE ${where} GROUP BY 1`;
  const byTill = new Map(tillRows.map((r) => [r.till, r]));
  const tillList = tills.map((x) => {
    const paired = !!x.keyHash && !x.revokedAt;
    const seenMs = x.lastSeenAt ? now.getTime() - x.lastSeenAt.getTime() : null;
    const state = !x.isActive ? "OFF" : !paired ? "NOT_PAIRED" : seenMs != null && seenMs <= WORKING_MS ? "WORKING" : "QUIET";
    const r = byTill.get(x.id);
    return {
      id: x.id,
      name: x.name,
      outletId: x.outlet.id,
      outletName: x.outlet.name,
      billPrefix: x.billPrefix,
      state,
      lastSeenAt: x.lastSeenAt,
      appVersion: x.appVersion,
      deviceName: x.deviceName,
      bills: r?.bills ?? 0,
      total: money(r?.total),
      lastBillAt: r?.last_bill ?? null,
    };
  });

  return {
    from,
    to,
    today,
    outletId,
    outlets: outlets.filter((o) => o.isActive || o.id === outletId).map(({ id, code, name }) => ({ id, code, name })),
    totals,
    compare: { from: before.from, to: before.to, sameDaysOfMonth: before.sameDaysOfMonth, cutAt, totals: beforeTotals, changes },
    byMode: modes.map((m) => ({ mode: m.mode, words: MODE_WORDS[m.mode] ?? m.mode, bills: m.bills, total: money(m.total), share: share(new D(m.total), total) })),
    series: { step, points },
    items: { mostOrdered: items.slice(0, 10), topBySales, all: items, salesTotal: money(itemSalesTotal) },
    tills: tillList,
  };
}

/* ---- The bills themselves (2026-12-07, operator: "also the user should be able to see the bills as well") ----
 * The same days and outlet as the dashboard, the same three kinds (sold, given free, voided), read off
 * the tills' bills as they were uploaded. Every figure is the bill's own; nothing is worked out here but
 * the list's count and the sold bills' total, summed by Postgres. */

export type PosBillKind = "SOLD" | "FREE" | "VOIDED";
const KIND_WORDS: Record<PosBillKind, string> = { SOLD: "Sold", FREE: "Given free", VOIDED: "Voided" };
const KIND_SQL = Prisma.sql`CASE WHEN b.status = 'VOIDED' THEN 'VOIDED' WHEN ${FREE} THEN 'FREE' ELSE 'SOLD' END`;
const BILLS_PAGE_MAX = 500;

export type PosBillListInput = PosDashboardInput & { kind?: string | null; mode?: string | null; find?: string | null; take?: number | null };

export async function listDashboardBills(prisma: Db, input: PosBillListInput, now: Date = new Date()) {
  const today = hotelCalendarYmd(now);
  const from = input.from?.trim() || today;
  const to = input.to?.trim() || from;
  if (!YMD.test(from) || !YMD.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw new ValidationError("Pick the dates as a day, month and year");
  }
  if (from > to) throw new ValidationError("The first day is after the last — pick them the other way round");
  const days = dayList(from, to).length;
  if (days > MAX_DAYS) throw new ValidationError(`Pick at most ${MAX_DAYS} days — ${days} are picked`);
  const outletId = input.outletId?.trim() || null;
  if (outletId && !(await prisma.posOutlet.findUnique({ where: { id: outletId }, select: { id: true } }))) throw new NotFoundError("Outlet");
  const kind = input.kind?.trim().toUpperCase() || null;
  if (kind && !(kind in KIND_WORDS)) throw new ValidationError("Show sold, given free or voided bills, or all of them");
  const mode = input.mode?.trim().toUpperCase() || null;
  if (mode && !(mode in MODE_WORDS)) throw new ValidationError("That way of paying is not one the tills use");
  const find = input.find?.trim() || null;
  const take = Math.min(Math.max(Number(input.take) || 50, 1), BILLS_PAGE_MAX);

  const like = find ? `%${find.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const where = Prisma.sql`b."billDay" BETWEEN ${from}::date AND ${to}::date
    ${outletId ? Prisma.sql`AND b."outletId" = ${outletId}` : Prisma.empty}
    ${kind === "SOLD" ? Prisma.sql`AND ${SOLD}` : kind === "FREE" ? Prisma.sql`AND ${FREE}` : kind === "VOIDED" ? Prisma.sql`AND b.status = 'VOIDED'` : Prisma.empty}
    ${mode === "NONE" ? Prisma.sql`AND b."paymentMode" IS NULL` : mode ? Prisma.sql`AND b."paymentMode" = ${mode}` : Prisma.empty}
    ${like ? Prisma.sql`AND (b.id ILIKE ${like} OR b."tableNo" ILIKE ${like} OR b."roomNo" ILIKE ${like} OR b."customerName" ILIKE ${like} OR b."servedBy" ILIKE ${like}
        OR EXISTS (SELECT 1 FROM pos.bill_lines l WHERE l."billId" = b.id AND l.name ILIKE ${like}))` : Prisma.empty}`;

  const [sum] = await prisma.$queryRaw<Array<{ n: number; sold: number; sold_total: string }>>`
    SELECT count(*)::int AS n, count(*) FILTER (WHERE ${SOLD})::int AS sold, coalesce(sum(b.total) FILTER (WHERE ${SOLD}), 0)::text AS sold_total
    FROM pos.bills b WHERE ${where}`;
  const rows = await prisma.$queryRaw<
    Array<{
      id: string; kind: PosBillKind; service_type: string; table_no: string | null; room_no: string | null; customer_name: string | null;
      served_by: string; payment_mode: string | null; payment_status: string | null; net: string; total: string; amount_due: string;
      opened_at: Date; settled_at: Date | null; voided_at: Date | null; bill_day: string; till_name: string; outlet_name: string;
      lines: number; first_lines: string | null; room_state: string | null;
    }>
  >`SELECT b.id, ${KIND_SQL} AS kind, b."serviceType" AS service_type, b."tableNo" AS table_no, b."roomNo" AS room_no,
           b."customerName" AS customer_name, b."servedBy" AS served_by, b."paymentMode" AS payment_mode, b."paymentStatus" AS payment_status,
           b.net::text AS net, b.total::text AS total, b."amountDue"::text AS amount_due,
           b."openedAt" AS opened_at, b."settledAt" AS settled_at, b."voidedAt" AS voided_at, b."billDay"::text AS bill_day,
           t.name AS till_name, o.name AS outlet_name,
           (SELECT count(*)::int FROM pos.bill_lines l WHERE l."billId" = b.id) AS lines,
           (SELECT string_agg(x.name || ' ×' || x.quantity, ', ' ORDER BY x.position) FROM (SELECT * FROM pos.bill_lines l WHERE l."billId" = b.id ORDER BY l.position LIMIT 3) x) AS first_lines,
           rc.state AS room_state
    FROM pos.bills b JOIN pos.tills t ON t.id = b."tillId" JOIN pos.outlets o ON o.id = b."outletId"
    LEFT JOIN pos.room_charges rc ON rc."billId" = b.id
    WHERE ${where}
    ORDER BY coalesce(b."settledAt", b."voidedAt", b."openedAt") DESC, b.id DESC
    LIMIT ${take}`;

  return {
    from,
    to,
    count: sum.n,
    soldBills: sum.sold,
    soldTotal: money(sum.sold_total),
    take,
    bills: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      kindWords: KIND_WORDS[r.kind],
      serviceType: r.service_type,
      tableNo: r.table_no,
      roomNo: r.room_no,
      customerName: r.customer_name,
      servedBy: r.served_by,
      paymentMode: r.payment_mode,
      paymentWords: r.payment_mode ? (MODE_WORDS[r.payment_mode] ?? (r.payment_mode === "COMPLIMENTARY" ? "Free" : r.payment_mode)) : null,
      paidLater: r.payment_mode === "CREDIT" ? new D(r.amount_due).isZero() : false,
      net: money(r.net),
      total: money(r.total),
      amountDue: money(r.amount_due),
      openedAt: r.opened_at,
      closedAt: r.settled_at ?? r.voided_at,
      billDay: r.bill_day,
      tillName: r.till_name,
      outletName: r.outlet_name,
      lines: r.lines,
      firstLines: r.first_lines,
      roomChargeState: r.room_state,
    })),
  };
}

const ROOM_CHARGE_WORDS: Record<string, string> = {
  WAITING: "Waiting for the desk",
  POSTED: "On the guest's bill",
  REFUSED: "Refused by the desk",
  WITHDRAWN: "Voided at the till before it reached the guest's bill",
  NO_CHARGE: "Nothing to charge",
  SETTLED_AT_OUTLET: "Paid at the outlet",
};
const AUDIT_WORDS: Record<string, string> = {
  opened: "Opened",
  changed: "Changed",
  ticket_printed: "Kitchen ticket printed",
  settled: "Closed",
  paid_later: "Paid later",
  deleted: "Deleted",
  reprinted: "Printed again",
  pdf_shared: "Shared as a PDF",
  pdf_saved: "Saved as a PDF",
};

/** One bill in full, as the till sent it: its dishes, figures, payments, room charge and the till's own record. */
export async function readDashboardBill(prisma: Db, billId: string) {
  const b = await prisma.posBill.findUnique({
    where: { id: billId },
    include: {
      till: { select: { name: true, billPrefix: true } },
      outlet: { select: { name: true } },
      lines: { orderBy: { position: "asc" } },
      payments: { orderBy: { at: "asc" } },
      roomCharge: { select: { state: true, waitingWords: true, roomNumber: true, guestName: true, entryId: true, postedAt: true, decisionNote: true } },
      audit: { orderBy: { at: "asc" } },
    },
  });
  if (!b) throw new NotFoundError("Bill");
  const free = b.status === "SETTLED" && (b.paymentMode === "COMPLIMENTARY" || b.paymentStatus === "COMPLIMENTARY");
  const kind: PosBillKind = b.status === "VOIDED" ? "VOIDED" : free ? "FREE" : "SOLD";
  return {
    id: b.id,
    kind,
    kindWords: KIND_WORDS[kind],
    tillName: b.till.name,
    outletName: b.outlet.name,
    branchName: b.branchName,
    serviceType: b.serviceType,
    tableNo: b.tableNo,
    roomNo: b.roomNo,
    customerName: b.customerName,
    customerPhone: b.customerPhone,
    servedBy: b.servedBy,
    openedAt: b.openedAt,
    settledAt: b.settledAt,
    paidAt: b.paidAt,
    voidedAt: b.voidedAt,
    voidReason: b.voidReason,
    billDay: b.billDay.toISOString().slice(0, 10),
    paymentMode: b.paymentMode,
    paymentWords: b.paymentMode ? (MODE_WORDS[b.paymentMode] ?? (b.paymentMode === "COMPLIMENTARY" ? "Free" : b.paymentMode)) : null,
    figures: {
      gross: money(b.gross),
      discount: money(b.discount),
      discountPercent: b.discountPercentBp ? (b.discountPercentBp / 100).toFixed(2).replace(/\.?0+$/, "") : null,
      net: money(b.net),
      serviceCharge: money(b.serviceCharge),
      serviceChargePercent: (b.serviceChargeBp / 100).toFixed(2).replace(/\.?0+$/, ""),
      gst: money(b.gst),
      gstPercent: (b.gstBp / 100).toFixed(2).replace(/\.?0+$/, ""),
      total: money(b.total),
      amountSettled: money(b.amountSettled),
      amountDue: money(b.amountDue),
    },
    lines: b.lines.map((l) => ({ id: l.id, name: l.name.trim(), category: l.category, quantity: l.quantity, unitPrice: money(l.unitPrice), amount: money(l.amount) })),
    payments: b.payments.map((p) => ({ id: p.id, mode: p.mode, words: MODE_WORDS[p.mode] ?? p.mode, amount: money(p.amount), at: p.at })),
    roomCharge: b.roomCharge
      ? {
          state: b.roomCharge.state,
          words: ROOM_CHARGE_WORDS[b.roomCharge.state] ?? b.roomCharge.state,
          waitingWords: b.roomCharge.state === "WAITING" ? b.roomCharge.waitingWords : null,
          roomNumber: b.roomCharge.roomNumber,
          guestName: b.roomCharge.guestName,
          entryId: b.roomCharge.entryId,
          postedAt: b.roomCharge.postedAt,
          note: b.roomCharge.decisionNote,
        }
      : null,
    record: b.audit.map((a) => ({ id: a.id, action: a.action, words: AUDIT_WORDS[a.action] ?? a.action, at: a.at, by: a.by, reason: a.reason })),
  };
}
