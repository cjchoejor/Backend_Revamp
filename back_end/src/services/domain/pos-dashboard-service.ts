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

const money = (v: Prisma.Decimal | string | number | null | undefined) => new D(v ?? 0).toFixed(2);
const share = (part: Prisma.Decimal, whole: Prisma.Decimal) => (whole.isZero() ? "0.0" : part.div(whole).mul(100).toFixed(1));

function dayList(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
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
  const SOLD = Prisma.sql`b.status = 'SETTLED' AND coalesce(b."paymentMode", '') <> 'COMPLIMENTARY' AND coalesce(b."paymentStatus", '') <> 'COMPLIMENTARY'`;
  const FREE = Prisma.sql`b.status = 'SETTLED' AND (coalesce(b."paymentMode", '') = 'COMPLIMENTARY' OR coalesce(b."paymentStatus", '') = 'COMPLIMENTARY')`;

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
  const net = new D(t.net);

  // How it was paid: the sold bills' totals by how each stands now.
  const modes = await prisma.$queryRaw<Array<{ mode: string; bills: number; total: string }>>`
    SELECT coalesce(b."paymentMode", 'NONE') AS mode, count(*)::int AS bills, sum(b.total)::text AS total
    FROM pos.bills b WHERE ${where} AND ${SOLD} GROUP BY 1 ORDER BY sum(b.total) DESC`;

  // Sales over the range: by hour for one day, by day up to three months, by month beyond.
  const step: "hour" | "day" | "month" = days.length === 1 ? "hour" : days.length <= 92 ? "day" : "month";
  let series: Array<{ key: string; label: string; bills: number; net: string }>;
  if (step === "hour") {
    const rows = await prisma.$queryRaw<Array<{ h: number; bills: number; net: string }>>`
      SELECT extract(hour FROM (coalesce(b."settledAt", b."openedAt") AT TIME ZONE ${HOTEL_TIMEZONE}))::int AS h,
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

  // The dishes: ordered on every closed bill (free ones too), their sales on sold bills only.
  const itemRows = await prisma.$queryRaw<Array<{ name: string; category: string | null; quantity: number; sales: string; bills: number }>>`
    SELECT (array_agg(l.name ORDER BY b."billDay" DESC))[1] AS name,
           (array_agg(l.category ORDER BY b."billDay" DESC))[1] AS category,
           sum(l.quantity)::int AS quantity,
           coalesce(sum(l.amount) FILTER (WHERE ${SOLD}), 0)::text AS sales,
           count(DISTINCT b.id)::int AS bills
    FROM pos.bill_lines l JOIN pos.bills b ON b.id = l."billId"
    WHERE ${where} AND b.status = 'SETTLED' AND l."menuItemId" NOT LIKE 'PACKAGING:%'
    GROUP BY upper(btrim(l.name))
    ORDER BY sum(l.quantity) DESC, upper(btrim(l.name))
    LIMIT 500`;
  const itemSalesTotal = itemRows.reduce((a, r) => a.add(r.sales), new D(0));
  const items = itemRows.map((r) => ({
    name: r.name.trim(),
    category: r.category,
    quantity: r.quantity,
    bills: r.bills,
    sales: money(r.sales),
    salesShare: share(new D(r.sales), itemSalesTotal),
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
    totals: {
      bills: t.bills,
      gross: money(t.gross),
      discount: money(t.discount),
      net: money(net),
      serviceCharge: money(t.service_charge),
      gst: money(t.gst),
      total: money(total),
      averageBill: t.bills ? total.div(t.bills).toFixed(2) : "0.00",
      creditOwed: money(t.credit_owed),
      freeBills: t.free_bills,
      freeTotal: money(t.free_total),
      voidedBills: t.voided_bills,
      voidedTotal: money(t.voided_total),
    },
    byMode: modes.map((m) => ({ mode: m.mode, words: MODE_WORDS[m.mode] ?? m.mode, bills: m.bills, total: money(m.total), share: share(new D(m.total), total) })),
    series: { step, points: series },
    items: { mostOrdered: items.slice(0, 10), topBySales, all: items, salesTotal: money(itemSalesTotal) },
    tills: tillList,
  };
}
