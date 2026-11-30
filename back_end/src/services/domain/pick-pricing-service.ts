import { dayWord } from "../../lib/plain-words.js";
import { Prisma, type PrismaClient } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { resolveRatePackageForBooking } from "../../lib/rate-package-resolution.js";
import { resolveRatePlanPricingForS2Quotation } from "../../policies/08-pricing-rate-plan/p19-rate-plan-resolution-for-s2-quotation.js";
import { resolveChargeRates } from "../infrastructure/compute-stay-charges.js";

/**
 * What the rooms picked at Inquiry cost — night by night and for the whole stay (2026-10-10,
 * operator, after the boss's journey mockup: "it shows total amount of the cost of rooms booked
 * in a day and per day and all together").
 *
 * The desk sends the picks as they stand on the room table, saved or not, and gets back the
 * bill: every night with its rooms and its figure, every room type as `room-nights × rate`, and
 * the stay's net, service charge, GST and total. Pure read — nothing is written, no trace, and
 * the picks are not checked for availability (the search that drew the table already did).
 *
 * The ROOM only. Meals, extra beds and negotiated rates are settled on the table at Negotiation,
 * so this is the figure the guest hears on the phone, and the quotation prices it exactly later.
 * The rate per type is the one the quotation draft defaults to — the party's package (with its
 * per-room-type override) when the inquiry is linked to one, else the type's own rate plan —
 * resolved exactly as the rate reference strip resolves it, so the two can never disagree.
 *
 * Money is Decimal throughout. Each night's service charge and GST are rounded on that night's
 * net, and the stay's figures are the sums of the nights', so the bill adds up line by line.
 */

export type PickPricingInput = {
  /** One entry per night of the stay that has rooms; nights may differ. */
  perNight?: Array<{ date: string; roomIds: string[] }>;
  /** The same rooms on every night of the stay. */
  roomIds?: string[];
};

type Money = number;

export type PickPricing = {
  entryId: string;
  currency: string;
  serviceChargeRate: number;
  gstRate: number;
  /** The party whose package priced the rooms, when one is linked. */
  party: { type: "TRAVEL_AGENT" | "CORPORATE"; name: string } | null;
  stayNights: number;
  nights: Array<{
    date: string;
    /** Which night of the stay this is, from 1 — a night with no rooms is skipped, not renumbered. */
    nightNo: number;
    rooms: Array<{ roomId: string; roomNumber: string; roomTypeId: string | null; roomTypeName: string | null; rate: Money | null }>;
    net: Money;
    serviceCharge: Money;
    gst: Money;
    total: Money;
    /** Rooms on this night whose type has no rate — left out of the figures. */
    unpricedRooms: number;
  }>;
  byType: Array<{
    roomTypeId: string;
    code: string | null;
    name: string;
    roomNights: number;
    rate: Money | null;
    rateSource: "AGENT_RATE_PACKAGE" | "STANDARD_RATE_PLAN" | null;
    packageName: string | null;
    net: Money | null;
    /** The type's share of the stay's service charge and GST, and its total incl. taxes. The
     *  shares are allocated from the stay's own figures so the types add up to it exactly. */
    serviceCharge: Money | null;
    gst: Money | null;
    total: Money | null;
  }>;
  byRoom: Array<{ roomId: string; roomNumber: string; roomTypeName: string | null; dates: string[] }>;
  totals: { roomNights: number; net: Money; serviceCharge: Money; gst: Money; total: Money };
  /** Types with no rate on file — the totals leave their nights out and say so. */
  unpricedTypes: Array<{ roomTypeId: string; name: string }>;
  /**
   * An apartment let by the month or the week (2026-11-25): each apartment picked, priced by its rent —
   * a line per period, each taxed as a line — and then `totals` are the rent's. Rooms of the booking
   * that are not an apartment are still priced by the night in `nights` and `byType`. Null otherwise.
   */
  rent: Array<{
    unitLabel: string;
    packageName: string;
    plan: "MONTHLY" | "WEEKLY";
    roomNumbers: string[];
    periods: Array<{ from: string; to: string; nights: number; ofNights: number; whole: boolean; words: string; net: Money; serviceCharge: Money; gst: Money; total: Money }>;
    net: Money;
    serviceCharge: Money;
    gst: Money;
    total: Money;
  }> | null;
};

const DAY_MS = 86_400_000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const dec = (n: number | string) => new Prisma.Decimal(n);
const round2 = (d: Prisma.Decimal) => d.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
const out = (d: Prisma.Decimal): Money => Number(round2(d).toFixed(2));

export async function priceRoomPick(prisma: PrismaClient, entryId: string, input: PickPricingInput): Promise<PickPricing> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      checkInDate: true,
      checkOutDate: true,
      useType: true,
      apartmentPlan: true,
      ratePackageByRoomType: true,
      inquiry: {
        select: {
          ratePackageId: true,
          ratePackageIds: true,
          travelAgent: { select: { id: true, displayName: true } },
          corporateAccount: { select: { id: true, displayName: true } },
        },
      },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  if (!entry.checkInDate || !entry.checkOutDate) throw new ValidationError("The booking has no stay dates yet — put them in first");

  const checkIn = entry.checkInDate;
  const checkOut = entry.checkOutDate;
  const stayNights = Math.max(1, Math.round((checkOut.getTime() - checkIn.getTime()) / DAY_MS));
  const stayDates = Array.from({ length: stayNights }, (_, i) => isoDay(new Date(checkIn.getTime() + i * DAY_MS)));
  const inStay = new Set(stayDates);

  // One shape for both forms: the whole-stay list is every night with the same rooms.
  const raw = input.perNight?.length
    ? input.perNight
    : input.roomIds?.length
      ? stayDates.map((date) => ({ date, roomIds: input.roomIds! }))
      : [];
  const byDate = new Map<string, Set<string>>();
  for (const n of raw) {
    if (!inStay.has(n.date)) throw new ValidationError(`${dayWord(n.date)} is not a night of this stay — ask the house again`);
    const set = byDate.get(n.date) ?? new Set<string>();
    for (const id of n.roomIds) set.add(id);
    byDate.set(n.date, set);
  }

  const allRoomIds = [...new Set([...byDate.values()].flatMap((s) => [...s]))];
  const rooms = allRoomIds.length
    ? await prisma.room.findMany({
        where: { id: { in: allRoomIds } },
        select: { id: true, roomNumber: true, roomType: { select: { id: true, code: true, name: true } } },
      })
    : [];
  const roomById = new Map(rooms.map((r) => [r.id, r]));
  const missing = allRoomIds.filter((id) => !roomById.has(id));
  if (missing.length) throw new ValidationError("A room picked is not on file any more — ask the house again");

  const party = entry.inquiry?.travelAgent
    ? ({ type: "TRAVEL_AGENT", id: entry.inquiry.travelAgent.id, name: entry.inquiry.travelAgent.displayName } as const)
    : entry.inquiry?.corporateAccount
      ? ({ type: "CORPORATE", id: entry.inquiry.corporateAccount.id, name: entry.inquiry.corporateAccount.displayName } as const)
      : null;

  // The rate per room TYPE — the same resolution as the rate reference strip and the S2 draft.
  type TypeRate = { rate: number | null; source: PickPricing["byType"][number]["rateSource"]; packageName: string | null; currency: string | null };
  const typeRates = new Map<string, TypeRate>();
  const stay = { checkIn, checkOut };
  for (const r of rooms) {
    const t = r.roomType;
    if (!t || typeRates.has(t.id)) continue;
    let standard: { rate: number; currency: string } | null = null;
    try {
      const p = await resolveRatePlanPricingForS2Quotation(prisma, { roomTypeId: t.id, stay });
      if (p.effectiveRate != null) standard = { rate: p.effectiveRate, currency: p.currency };
    } catch {
      /* no eligible rate plan for this type — the type is reported unpriced */
    }
    const pkg = party
      ? await resolveRatePackageForBooking(prisma, {
          ratePackageId: entry.inquiry?.ratePackageId ?? null,
          ratePackageIds: entry.inquiry?.ratePackageIds ?? [],
          ratePackageByRoomType: entry.ratePackageByRoomType,
          travelAgentId: party.type === "TRAVEL_AGENT" ? party.id : null,
          corporateAccountId: party.type === "CORPORATE" ? party.id : null,
          roomTypeId: t.id,
        })
      : null;
    typeRates.set(
      t.id,
      pkg
        ? { rate: pkg.roomRate, source: "AGENT_RATE_PACKAGE", packageName: pkg.packageName ?? null, currency: pkg.currency ?? null }
        : standard
          ? { rate: standard.rate, source: "STANDARD_RATE_PLAN", packageName: null, currency: standard.currency }
          : { rate: null, source: null, packageName: null, currency: null },
    );
  }

  const { serviceChargeRate, gstRate } = await resolveChargeRates(prisma);
  const sc = dec(serviceChargeRate);
  const gst = dec(gstRate);
  const currency = [...typeRates.values()].find((t) => t.currency)?.currency ?? "BTN";

  const typeTally = new Map<string, { nights: number }>();
  const roomDates = new Map<string, string[]>();
  let stayNet = dec(0);
  let staySc = dec(0);
  let stayGst = dec(0);
  let roomNights = 0;

  // An apartment let by the month or the week (2026-11-25): its rooms are priced by the rent, not by
  // the night — the rule the quotation and the bill read (lib/apartment-rent.ts), only when the
  // apartment is held on every night of the stay.
  const allPicked = Array.from(new Set([...byDate.values()].flatMap((ids) => [...ids])));
  const everyNight = (id: string) => stayDates.every((d) => byDate.get(d)?.has(id));
  const { rentForBookingRooms } = await import("./apartment-booking-service.js");
  const rentOf = await rentForBookingRooms(prisma, { ...entry, useType: String(entry.useType) }, allPicked.filter(everyNight));
  const { rentForStay, periodWords } = await import("../../lib/apartment-rent.js");
  const rent: NonNullable<PickPricing["rent"]> = [];
  for (const [roomId, r] of rentOf) {
    if (r.leadRoomId !== roomId) continue;
    const priced = rentForStay({ plan: r.plan, checkIn, checkOut, weeklyRate: r.rate ?? "0", monthlyRate: r.rate ?? "0", rule: { serviceChargeRate, gstRate } });
    rent.push({
      unitLabel: r.unitLabel,
      packageName: r.packageName,
      plan: r.plan,
      roomNumbers: r.roomNumbers ?? [],
      periods: priced.periods.map((x) => ({
        from: x.from,
        to: x.to,
        nights: x.nights,
        ofNights: x.ofNights,
        whole: x.whole,
        words: periodWords(x, r.plan),
        net: out(dec(x.net)),
        serviceCharge: out(dec(x.serviceCharge)),
        gst: out(dec(x.gst)),
        total: out(dec(x.total)),
      })),
      net: out(dec(priced.net)),
      serviceCharge: out(dec(priced.serviceCharge)),
      gst: out(dec(priced.gst)),
      total: out(dec(priced.total)),
    });
  }

  const nights: PickPricing["nights"] = [];
  for (const [k, date] of stayDates.entries()) {
    const ids = new Set([...(byDate.get(date) ?? [])].filter((id) => !rentOf.has(id)));
    if (!ids || ids.size === 0) continue;
    let net = dec(0);
    let unpriced = 0;
    const nightRooms: PickPricing["nights"][number]["rooms"] = [];
    for (const id of ids) {
      const r = roomById.get(id)!;
      const tr = r.roomType ? typeRates.get(r.roomType.id) : undefined;
      const rate = tr?.rate ?? null;
      nightRooms.push({
        roomId: r.id,
        roomNumber: r.roomNumber,
        roomTypeId: r.roomType?.id ?? null,
        roomTypeName: r.roomType?.name ?? null,
        rate,
      });
      (roomDates.get(r.id) ?? roomDates.set(r.id, []).get(r.id)!).push(date);
      if (r.roomType) {
        const t = typeTally.get(r.roomType.id) ?? { nights: 0 };
        t.nights += 1;
        typeTally.set(r.roomType.id, t);
      }
      if (rate == null) unpriced += 1;
      else net = net.plus(dec(rate));
      roomNights += 1;
    }
    nightRooms.sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
    // Compound, as every charge in the house: SC on the net, GST on net + SC.
    const nSc = round2(net.times(sc));
    const nGst = round2(net.plus(nSc).times(gst));
    stayNet = stayNet.plus(net);
    staySc = staySc.plus(nSc);
    stayGst = stayGst.plus(nGst);
    nights.push({ date, nightNo: k + 1, rooms: nightRooms, net: out(net), serviceCharge: out(nSc), gst: out(nGst), total: out(net.plus(nSc).plus(nGst)), unpricedRooms: unpriced });
  }

  const typeById = new Map(rooms.filter((r) => r.roomType).map((r) => [r.roomType!.id, r.roomType!]));
  const byType: PickPricing["byType"] = [...typeTally.entries()]
    .map(([roomTypeId, t]) => {
      const info = typeById.get(roomTypeId)!;
      const tr = typeRates.get(roomTypeId);
      return {
        roomTypeId,
        code: info.code ?? null,
        name: info.name,
        roomNights: t.nights,
        rate: tr?.rate ?? null,
        rateSource: tr?.source ?? null,
        packageName: tr?.packageName ?? null,
        net: tr?.rate == null ? null : out(dec(tr.rate).times(t.nights)),
        serviceCharge: null as Money | null,
        gst: null as Money | null,
        total: null as Money | null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  // Each type's share of the stay's taxes (2026-10-12, operator: "show the total for each type of
  // room"). Computed on the type's own net and rounded, then the last priced type takes the
  // remainder — so the types add up to the stay's SC, GST and total to the cent, whatever the
  // rounding did night by night.
  {
    const priced = byType.filter((t) => t.net != null);
    let scLeft = round2(staySc);
    let gstLeft = round2(stayGst);
    priced.forEach((t, i) => {
      const net = dec(t.net!);
      let tSc: Prisma.Decimal;
      let tGst: Prisma.Decimal;
      if (i === priced.length - 1) {
        tSc = scLeft;
        tGst = gstLeft;
      } else {
        tSc = round2(net.times(sc));
        tGst = round2(net.plus(tSc).times(gst));
        scLeft = scLeft.minus(tSc);
        gstLeft = gstLeft.minus(tGst);
      }
      t.serviceCharge = out(tSc);
      t.gst = out(tGst);
      t.total = out(net.plus(tSc).plus(tGst));
    });
  }

  const byRoom: PickPricing["byRoom"] = [...roomDates.entries()]
    .map(([roomId, dates]) => {
      const r = roomById.get(roomId)!;
      return { roomId, roomNumber: r.roomNumber, roomTypeName: r.roomType?.name ?? null, dates: dates.sort() };
    })
    .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));

  return {
    entryId: entry.id,
    currency,
    serviceChargeRate,
    gstRate,
    party: party ? { type: party.type, name: party.name } : null,
    stayNights,
    nights,
    byType,
    byRoom,
    totals: (() => {
      const rentNet = rent.reduce((t, a) => t.plus(dec(a.net)), dec(0));
      const rentSc = rent.reduce((t, a) => t.plus(dec(a.serviceCharge)), dec(0));
      const rentGst = rent.reduce((t, a) => t.plus(dec(a.gst)), dec(0));
      const net = stayNet.plus(rentNet);
      const scT = staySc.plus(rentSc);
      const gstT = stayGst.plus(rentGst);
      return { roomNights, net: out(net), serviceCharge: out(scT), gst: out(gstT), total: out(net.plus(scT).plus(gstT)) };
    })(),
    unpricedTypes: byType.filter((t) => t.rate == null).map((t) => ({ roomTypeId: t.roomTypeId, name: t.name })),
    rent: rent.length ? rent : null,
  };
}

/* ------------------------------------------------------------------ a trip's stays together */

export type TripPickPricingInput = {
  /** Each stay of the trip with its rooms as they stand — saved or not. A stay with none is listed, unpriced. */
  stays: Array<{ entryId: string; perNight?: Array<{ date: string; roomIds: string[] }> }>;
};

export type TripPickPricing = {
  inquiryId: string;
  currency: string;
  serviceChargeRate: number;
  gstRate: number;
  /** In the order asked, each with its own bill — the very bill `priceRoomPick` gives that stay alone. */
  stays: Array<{ entryId: string; checkIn: string | null; checkOut: string | null; pricing: PickPricing | null }>;
  /** The trip's sums — of the stays priced, never of a stay with no rooms yet. */
  totals: { roomNights: number; net: Money; serviceCharge: Money; gst: Money; total: Money };
  /** Every stay asked has rooms priced. */
  complete: boolean;
};

/**
 * A trip's rooms at Inquiry, every stay at once (2026-11-07, operator: "the charges show for only
 * first stay, show for both, also an option to see all entries' total separately"). Each stay is
 * priced exactly as it is alone; the trip's figures are only those stays' own figures added up, in
 * Decimal, so the trip and its stays can never disagree. A pure read, like the stay's own bill.
 */
export async function priceTripPicks(prisma: PrismaClient, entryId: string, input: TripPickPricingInput): Promise<TripPickPricing> {
  const entry = await prisma.entry.findUnique({ where: { id: entryId }, select: { inquiryId: true } });
  if (!entry) throw new NotFoundError("Entry");
  const ids = [...new Set(input.stays.map((s) => s.entryId))];
  if (ids.length !== input.stays.length) throw new ValidationError("A stay is named twice");
  const onTrip = await prisma.entry.findMany({ where: { id: { in: ids } }, select: { id: true, inquiryId: true, checkInDate: true, checkOutDate: true } });
  const byId = new Map(onTrip.map((e) => [e.id, e]));
  for (const id of ids) {
    const e = byId.get(id);
    if (!e) throw new NotFoundError(`Entry ${id}`);
    if (e.inquiryId !== entry.inquiryId) throw new ValidationError(`${id} is not a stay of this trip`);
  }
  const stays: TripPickPricing["stays"] = [];
  for (const s of input.stays) {
    const e = byId.get(s.entryId)!;
    const picks = (s.perNight ?? []).filter((n) => n.roomIds.length > 0);
    const pricing = picks.length ? await priceRoomPick(prisma, s.entryId, { perNight: picks }) : null;
    stays.push({ entryId: s.entryId, checkIn: e.checkInDate ? isoDay(e.checkInDate) : null, checkOut: e.checkOutDate ? isoDay(e.checkOutDate) : null, pricing });
  }
  const priced = stays.map((s) => s.pricing).filter((x): x is PickPricing => !!x);
  const sum = (f: (p: PickPricing) => Money) => priced.reduce((a, p) => a.add(dec(f(p))), dec(0));
  const rates = priced[0] ?? null;
  const fallback = rates ? null : await resolveChargeRates(prisma);
  return {
    inquiryId: entry.inquiryId,
    currency: rates?.currency ?? "BTN",
    serviceChargeRate: rates?.serviceChargeRate ?? fallback!.serviceChargeRate,
    gstRate: rates?.gstRate ?? fallback!.gstRate,
    stays,
    totals: {
      roomNights: priced.reduce((a, p) => a + p.totals.roomNights, 0),
      net: out(sum((p) => p.totals.net)),
      serviceCharge: out(sum((p) => p.totals.serviceCharge)),
      gst: out(sum((p) => p.totals.gst)),
      total: out(sum((p) => p.totals.total)),
    },
    complete: priced.length === stays.length,
  };
}
