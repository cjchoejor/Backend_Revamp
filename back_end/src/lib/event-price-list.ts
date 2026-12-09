/**
 * The price list an event is priced from (2026-12-10, docs/claude-notes/events-and-catering.md).
 *
 * A party's list is the event items on its rate package (CateringItem.ratePackageId) and the
 * package's hall terms; the hotel's own list is the items with no package, and each hall's own
 * rates (Space.fullDayRate …). An event takes the package its enquiry is on (Inquiry.ratePackageId,
 * the one the rooms are priced on too), else the party's default package, else none — and then
 * everything comes from the hotel's list. An item the party's list lacks can still be taken from
 * the hotel's list, at the hotel's price.
 */
import { Prisma, type CateringItem, type HallHireKind, type PrismaClient, type RatePackage, type Space } from "@prisma/client";
import { lineTax, type PostingTaxRule } from "./stay-posting.js";
import { resolveChargeRates } from "../services/infrastructure/compute-stay-charges.js";

type Db = PrismaClient | Prisma.TransactionClient;

export type PriceListItemView = {
  id: string;
  kind: CateringItem["kind"];
  name: string;
  description: string | null;
  unit: CateringItem["unit"];
  rate: string;
  covers: string[];
  includesHall: boolean;
  sortOrder: number;
  from: "PARTY" | "HOTEL";
  /** One unit with service charge, and with service charge and GST — the folio's own rule. */
  withServiceCharge: string;
  withGst: string;
};

/** The rule every folio line is taxed by (postCharge's companions): service charge, then GST on both. */
export async function eventTaxRule(db: Db): Promise<PostingTaxRule> {
  const r = await resolveChargeRates(db);
  return { serviceChargeApplies: true, gstApplies: true, serviceChargeRate: r.serviceChargeRate, gstRate: r.gstRate };
}

/** A rate with service charge, and with service charge and GST, as one line of it would be billed. */
export function withTaxFigures(rate: Prisma.Decimal.Value, rule: PostingTaxRule) {
  const net = new Prisma.Decimal(rate);
  const t = lineTax(net, rule);
  return { withServiceCharge: net.add(t.serviceCharge).toFixed(2), withGst: net.add(t.serviceCharge).add(t.gst).toFixed(2) };
}

export type EventPackageView = {
  id: string;
  name: string;
  partyName: string | null;
  paperShows: string | null;
  validFrom: string | null;
  validTo: string | null;
  /** null = the hotel's rate, "0.00" = free, else the agreed rate. */
  hallRates: Record<HallHireKind, string | null>;
};

export type EventPriceList = {
  package: EventPackageView | null;
  own: PriceListItemView[];
  hotel: PriceListItemView[];
};

const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export function itemView(it: CateringItem, from: "PARTY" | "HOTEL", rule: PostingTaxRule): PriceListItemView {
  return {
    id: it.id, kind: it.kind, name: it.name, description: it.description, unit: it.unit,
    rate: it.rate.toFixed(2), covers: it.covers, includesHall: it.includesHall, sortOrder: it.sortOrder, from,
    ...withTaxFigures(it.rate, rule),
  };
}

/** The package an event booking is priced on, with its party's name; null when it has none. */
export async function eventPackageForEntry(db: Db, entryId: string) {
  const entry = await db.entry.findUnique({
    where: { id: entryId },
    select: { inquiry: { select: { ratePackageId: true, travelAgentId: true, corporateAccountId: true } } },
  });
  if (!entry) return null;
  const inq = entry.inquiry;
  const include = { travelAgent: { select: { displayName: true } }, corporateAccount: { select: { displayName: true } } } as const;
  if (inq.ratePackageId) {
    const pkg = await db.ratePackage.findUnique({ where: { id: inq.ratePackageId }, include });
    if (pkg) return pkg;
  }
  if (!inq.travelAgentId && !inq.corporateAccountId) return null;
  const now = new Date();
  return db.ratePackage.findFirst({
    where: {
      ...(inq.travelAgentId ? { travelAgentId: inq.travelAgentId } : { corporateAccountId: inq.corporateAccountId! }),
      effectiveFrom: { lte: now },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
    },
    orderBy: [{ isDefault: "desc" }, { effectiveFrom: "desc" }],
    include,
  });
}

function packageView(
  pkg: RatePackage & { travelAgent?: { displayName: string } | null; corporateAccount?: { displayName: string } | null },
): EventPackageView {
  return {
    id: pkg.id,
    name: pkg.name,
    partyName: pkg.corporateAccount?.displayName ?? pkg.travelAgent?.displayName ?? null,
    paperShows: pkg.paperShows,
    validFrom: ymd(pkg.listValidFrom),
    validTo: ymd(pkg.listValidTo),
    hallRates: {
      FULL_DAY: pkg.hallFullDayRate?.toFixed(2) ?? null,
      HALF_DAY: pkg.hallHalfDayRate?.toFixed(2) ?? null,
      HOURLY: pkg.hallHourlyRate?.toFixed(2) ?? null,
    },
  };
}

/** The hotel's own list: every item in use with no package, in its order. */
export async function hotelCateringItems(db: Db) {
  return db.cateringItem.findMany({
    where: { ratePackageId: null, isActive: true },
    orderBy: [{ kind: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
  });
}

/** Everything the desk may price an event from. */
export async function eventPriceListForEntry(db: Db, entryId: string): Promise<EventPriceList> {
  const pkg = await eventPackageForEntry(db, entryId);
  const own = pkg
    ? await db.cateringItem.findMany({
        where: { ratePackageId: pkg.id, isActive: true },
        orderBy: [{ kind: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
      })
    : [];
  const hotel = await hotelCateringItems(db);
  const rule = await eventTaxRule(db);
  return {
    package: pkg ? packageView(pkg) : null,
    own: own.map((i) => itemView(i, "PARTY", rule)),
    hotel: hotel.map((i) => itemView(i, "HOTEL", rule)),
  };
}

const SPACE_RATE: Record<HallHireKind, "fullDayRate" | "halfDayRate" | "hourlyRate"> = {
  FULL_DAY: "fullDayRate",
  HALF_DAY: "halfDayRate",
  HOURLY: "hourlyRate",
};
const PACKAGE_RATE: Record<HallHireKind, "hallFullDayRate" | "hallHalfDayRate" | "hallHourlyRate"> = {
  FULL_DAY: "hallFullDayRate",
  HALF_DAY: "hallHalfDayRate",
  HOURLY: "hallHourlyRate",
};

export const HIRE_WORD: Record<HallHireKind, string> = { FULL_DAY: "a full day", HALF_DAY: "a half day", HOURLY: "by the hour" };

/**
 * What one unit of a hall's hire costs this party — the agreed rate on its package, else the
 * hotel's rate — or null when neither offers the hall that way.
 */
export function hallRateFor(
  space: Pick<Space, "fullDayRate" | "halfDayRate" | "hourlyRate">,
  kind: HallHireKind,
  pkg: Pick<RatePackage, "hallFullDayRate" | "hallHalfDayRate" | "hallHourlyRate"> | null,
): { rate: Prisma.Decimal; from: "PARTY" | "HOTEL" } | null {
  const agreed = pkg?.[PACKAGE_RATE[kind]];
  if (agreed != null) return { rate: new Prisma.Decimal(agreed), from: "PARTY" };
  const house = space[SPACE_RATE[kind]];
  if (house != null) return { rate: new Prisma.Decimal(house), from: "HOTEL" };
  return null;
}
