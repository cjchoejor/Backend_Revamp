/**
 * Live pricing for the S2 composition table — the same arithmetic the quotation runs, with
 * nothing persisted.
 *
 * Until now the composition editor was input-capture only: money appeared after "Create quote",
 * because the desk is forbidden from doing money arithmetic (CLAUDE.md — every financial figure
 * the desk shows is read from the API). So the operator negotiated blind, entering rates and
 * meal plans with no running total, and only found out what the booking came to once the quote
 * was generated. This is the endpoint CLAUDE.md's open item 3 calls for.
 *
 * It reuses `buildEntryRateReference` for rate resolution and `computeQuotationCompositionTotals`
 * for the arithmetic — the exact two pieces `prepareQuotationDraft` uses — so the preview and the
 * generated quote cannot disagree. Nothing is written: no Quotation, no QuotationLine, no trace,
 * no PDF. Re-running it has no effect on the booking.
 */
import { enforceApartmentRows, rentForBookingRooms, rentRatesOf } from "./apartment-booking-service.js";
import { resolveBillQuotation } from "../../lib/operative-quotation.js";
import type { PrismaClient } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { round2 } from "../../lib/money.js";
import {
  applyBookingDiscountToTotals,
  autoAddRequiredExtraBeds,
  computeQuotationCompositionTotals,
  type RoomCompositionInput,
  type RoomCompositionRateContext,
} from "../../lib/room-composition.js";
import { buildEntryRateReference } from "./rate-reference-service.js";
import { loadChildPolicyBundle } from "./child-policy-service.js";
import { readOptionSelected, firstRoomId } from "../../lib/option-selected-reader.js";
import { buildDeskPriceLines, priceLinesToCents, type PriceLine, type PriceLineRoom } from "../../lib/quotation-price-lines.js";
import { stayNightDates } from "../../lib/room-nights-for-entry.js";

const ZERO = new Prisma.Decimal(0);

/** One room's composition as the desk sends it — mirrors `QuotationDraftInput.roomCompositions`. */
export type PreviewRoomComposition = {
  roomId: string;
  occupantCount?: number;
  adultCount?: number;
  cnb6To10Count?: number;
  cnbUnder6Count?: number;
  extraBedCount?: number;
  mealPlanCpCount?: number;
  mealPlanMaplCount?: number;
  mealPlanMapdCount?: number;
  mealPlanApCount?: number;
  mealPlanOthersCount?: number;
  othersBreakfastPax?: number;
  othersLunchPax?: number;
  othersDinnerPax?: number;
  negotiatedRoomRate?: number;
  negotiatedExtraBedRate?: number;
  negotiatedBreakfastRate?: number;
  negotiatedLunchRate?: number;
  negotiatedDinnerRate?: number;
  /** This room's own package, when not its room type's (2026-11-13). */
  ratePackageId?: string | null;
  serviceChargeApplies?: boolean;
  gstApplies?: boolean;
  isFoc?: boolean;
  startDate?: string | null;
  endDate?: string | null;
  nightMealOverrides?: Array<{
    date: string;
    mealPlanCpCount?: number;
    mealPlanMaplCount?: number;
    mealPlanMapdCount?: number;
    mealPlanApCount?: number;
    mealPlanOthersCount?: number;
    othersBreakfastPax?: number;
    othersLunchPax?: number;
    othersDinnerPax?: number;
    /** Extra beds on this one night when they differ from the stay-wide count (2026-08-19). */
    extraBedCount?: number;
  }>;
};

/**
 * The booking discount, as the operator expressed it.
 *
 * Two ways of saying the same thing (2026-08-04, operator ruling): a percentage, or a flat
 * amount. Both are measured against the table's GRAND TOTAL — everything in it, meals and extra
 * beds included — not against the room rate alone. Per-room negotiated rates are a separate
 * mechanism: they set what a room costs, and the discount then comes off the total of whatever
 * the table adds up to.
 */
export type PreviewDiscount = { percent?: number | null; amount?: number | null };

export type PreviewRoomLine = {
  roomId: string;
  roomNumber: string | null;
  nights: number;
  /** An apartment's rent, period by period (2026-11-25); null for a room priced by the night. */
  rent: ReturnType<typeof computeQuotationCompositionTotals>["perRoom"][number]["rent"];
  /** Rates actually used — the negotiated one where set, else the resolved default. */
  roomRate: number;
  extraBedRate: number;
  breakfastRate: number;
  lunchRate: number;
  dinnerRate: number;
  extraBedCount: number;
  /** True when the mandatory extra bed (3+ adults, none supplied) was added automatically —
   *  `extraBedCount` already includes it; the desk shows the correction instead of a 0 cell
   *  silently pricing a bed. */
  extraBedAutoAdded: boolean;
  /** Meal covers per night after the plan counts are expanded (what `rate × heads` multiplies). */
  breakfastPax: number;
  lunchPax: number;
  dinnerPax: number;
  roomSubtotal: number;
  extraBedSubtotal: number;
  mealsSubtotal: number;
  /** `mealsSubtotal` split by meal — what the rate columns' per-row `heads × rate` shows.
   *  Whole-stay figures, age-banded and per-night-override-aware. */
  breakfastSubtotal: number;
  lunchSubtotal: number;
  dinnerSubtotal: number;
  /** Net of tax — room + extra beds + meals. */
  subtotal: number;
  serviceCharge: number;
  gst: number;
  /** Tax-inclusive total for this room, before any booking discount. */
  total: number;
  /** This room's net, service charge, GST and total once the booking discount is off (2026-11-27);
   *  the same as the figures above with no discount. */
  payableSubtotal: number;
  payableServiceCharge: number;
  payableGst: number;
  payableTotal: number;
  isFoc: boolean;
  /** True when per-date meal plans mean this room's meals are not one multiplication. */
  hasNightMealOverrides: boolean;
};

export type QuotationPreview = {
  entryId: string;
  currency: string;
  nights: number | null;
  gstRate: number;
  serviceChargeRate: number;
  rooms: PreviewRoomLine[];
  /**
   * The table as the quotation would print it (2026-10-27): each room, then its extra beds and
   * its meals beneath it — the same rows `buildRoomPriceLines` gives the document. They add up to
   * `subtotal` (before the discount, which comes off the total).
   */
  lines: PriceLine[];
  /** True when the rooms are held for different nights, so each row says its nights. */
  datesShown: boolean;
  /**
   * Per-column stay totals across every room (2026-08-07) — the Σ row under the negotiation
   * table's rate columns. All NET of tax (they sum to `subtotal`); the discount does not touch
   * them (the document prints originals with the deduction as its own row).
   */
  columns: {
    room: number;
    extraBed: number;
    breakfast: number;
    lunch: number;
    dinner: number;
    /** breakfast + lunch + dinner — for consumers that keep meals as one column. */
    meals: number;
  };
  /** Column totals across every room, before the discount. */
  subtotal: number;
  serviceCharge: number;
  gst: number;
  grandTotal: number;
  discount: {
    /** What the operator entered. */
    requestedPercent: number | null;
    requestedAmount: number | null;
    /** Money actually coming off the grand total. */
    amountOffTotal: number;
    /** The same deduction expressed as a share of the grand total — what the authority bands
     *  are measured in, and what the quote records. */
    effectivePercent: number;
    /** The net-level reduction that produces it (see `applyDiscountToTotals`). */
    netReduction: number;
  } | null;
  /** Column totals after the deduction. Equal to the pre-discount ones when there is none. */
  payableSubtotal: number;
  payableServiceCharge: number;
  payableGst: number;
  /** What the guest pays. */
  payable: number;
};

const n2 = (d: Prisma.Decimal): number => Number(round2(d));

/**
 * Scale every room's NET by one ratio so the grand total falls by exactly the requested figure.
 *
 * The operator asks for "X off the total", but a discount cannot simply be subtracted from the
 * tax-inclusive grand total: service charge and GST would still be computed on the undiscounted
 * amount, and the hotel would remit GST on money it never received. Since
 * `total = net × (1 + sc) × (1 + gst)` for each room, reducing every room's net by the same
 * ratio `r` reduces the grand total by exactly the same ratio — so the guest sees precisely the
 * figure asked for, and each room's tax is charged on the true consideration.
 *
 * Rooms differ in whether service charge and GST apply at all, which is why this scales net per
 * room and re-derives tax rather than working backwards from one blended factor.
 */
function discountRatio(grandTotal: Prisma.Decimal, off: Prisma.Decimal): Prisma.Decimal {
  if (grandTotal.lte(ZERO)) return new Prisma.Decimal(1);
  const capped = off.gt(grandTotal) ? grandTotal : off;
  return grandTotal.sub(capped).div(grandTotal);
}

/** One stay's table for the trip's live price. */
export type TripPreviewStay = {
  entryId: string;
  input: { roomCompositions: PreviewRoomComposition[]; discount?: PreviewDiscount | null };
  opts?: Parameters<typeof buildQuotationPreview>[3];
  /** The quotation this stay is saved on: its own rows and figures are read instead of the table's. */
  quotationId?: string | null;
  /** Past Negotiation: read the quotation this stay's bill reads, found here (2026-11-09). */
  billQuotation?: boolean;
};

async function billQuotationIdOf(prisma: PrismaClient, entryId: string) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { id: true } }, quotations: { orderBy: { createdAt: "desc" } } },
  });
  if (!entry) return null;
  return resolveBillQuotation(entry.quotations, entry.segments[0]?.id ?? null)?.id ?? null;
}

/**
 * Stays worked in one table priced together (2026-11-09): each stay through its own preview, unchanged,
 * and the trip's figures only those added up in Decimal, so the trip and its stays cannot disagree.
 * Writes nothing.
 */
export async function buildTripQuotationPreview(prisma: PrismaClient, entryId: string, stays: TripPreviewStay[]) {
  const entry = await prisma.entry.findUnique({ where: { id: entryId }, select: { inquiryId: true } });
  if (!entry) throw new NotFoundError("Entry");
  const ids = [...new Set(stays.map((s) => s.entryId))];
  if (ids.length !== stays.length) throw new ValidationError("A stay is named twice");
  const onTrip = await prisma.entry.findMany({ where: { id: { in: ids } }, select: { id: true, inquiryId: true, checkInDate: true, checkOutDate: true } });
  for (const id of ids) {
    const e = onTrip.find((x) => x.id === id);
    if (!e) throw new NotFoundError(`Entry ${id}`);
    if (e.inquiryId !== entry.inquiryId) throw new ValidationError(`${id} is not a stay of this trip`);
  }
  const { quotationPriceLines } = await import("./quotation-pdf-service.js");
  const priced = await Promise.all(
    stays.map(async (s) => {
      const on = onTrip.find((x) => x.id === s.entryId)!;
      const dates = { checkIn: on.checkInDate ? on.checkInDate.toISOString().slice(0, 10) : null, checkOut: on.checkOutDate ? on.checkOutDate.toISOString().slice(0, 10) : null };
      // Past Negotiation there is no table: the stay's price is the quotation its bill reads.
      const quotationId = s.quotationId ?? (s.billQuotation ? await billQuotationIdOf(prisma, s.entryId) : null);
      if (s.billQuotation && !quotationId) throw new ValidationError(`${s.entryId} has no quotation yet — save its table first`);
      if (quotationId) {
        const owner = await prisma.quotation.findUnique({ where: { id: quotationId }, select: { entryId: true } });
        if (owner?.entryId !== s.entryId) throw new ValidationError(`${quotationId} is not this stay's quotation`);
        const quote = await quotationPriceLines(prisma, quotationId);
        return {
          entryId: s.entryId,
          ...dates,
          source: "QUOTE" as const,
          quote,
          preview: null,
          currency: null as string | null,
          net: quote.net,
          discountOff: quote.netAfterDiscount != null ? (quote.discountAmount ?? 0) : 0,
          netAfter: quote.netAfterDiscount ?? quote.net,
          serviceCharge: quote.serviceCharge,
          gst: quote.gst,
          payable: quote.total,
        };
      }
      const preview = await buildQuotationPreview(prisma, s.entryId, s.input, s.opts);
      return {
        entryId: s.entryId,
        ...dates,
        source: "TABLE" as const,
        quote: null,
        preview,
        currency: preview.currency as string | null,
        net: preview.subtotal,
        discountOff: preview.discount?.netReduction ?? 0,
        netAfter: preview.payableSubtotal,
        serviceCharge: preview.payableServiceCharge,
        gst: preview.payableGst,
        payable: preview.payable,
      };
    }),
  );
  const sum = (f: (p: (typeof priced)[number]) => number) => n2(priced.reduce((a, p) => a.add(new Prisma.Decimal(f(p))), new Prisma.Decimal(0)));
  return {
    inquiryId: entry.inquiryId,
    currency: priced.find((p) => p.currency)?.currency ?? "BTN",
    stays: priced,
    totals: {
      subtotal: sum((p) => p.net),
      netReduction: sum((p) => p.discountOff),
      payableSubtotal: sum((p) => p.netAfter),
      payableServiceCharge: sum((p) => p.serviceCharge),
      payableGst: sum((p) => p.gst),
      payable: sum((p) => p.payable),
    },
  };
}

export async function buildQuotationPreview(
  prisma: PrismaClient,
  entryId: string,
  input: { roomCompositions: PreviewRoomComposition[]; discount?: PreviewDiscount | null },
  opts?: {
    /**
     * Price a DIFFERENT stay than the entry's (2026-08-21, stay extension): the projected
     * checkout and the nights each room covers in the extended plan. Without it the preview
     * prices the entry's own dates + sealed per-night counts, as every other caller expects.
     */
    stayOverride?: { checkIn: Date; checkOut: Date; perRoomNightCounts: Map<string, number> };
    /** Rooms the booking does not hold yet whose rates must resolve (a room move, 2026-10-12). */
    planRoomIds?: string[];
    /**
     * The nights each listed room is priced for, over the booking's own (2026-10-19): the
     * room-change panel prices rooms picked night by night that the booking does not hold yet,
     * which otherwise priced for the whole stay each.
     */
    roomNights?: Map<string, number>;
    /** And which nights those are, so per-night meals and beds land on them (2026-10-22). */
    roomNightDates?: Map<string, string[]>;
  },
): Promise<QuotationPreview> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      checkInDate: true,
      checkOutDate: true,
      useType: true,
      apartmentPlan: true,
      availabilityConfigs: { orderBy: { createdAt: "desc" }, take: 25 },
    },
  });
  if (!entry) throw new NotFoundError("Entry");

  // Same resolution the rate-reference strip shows and the draft uses: agent/corporate card
  // where one exists, else the standard rate plan, per ROOM TYPE.
  const reference = await buildEntryRateReference(prisma, entryId, {
    planRoomIds: opts?.planRoomIds,
    ...(opts?.stayOverride ? { stay: { checkIn: opts.stayOverride.checkIn, checkOut: opts.stayOverride.checkOut } } : {}),
  });
  // Age-band meal shares, so a previewed child meal costs what the quote will charge.
  const childPolicy = await loadChildPolicyBundle(prisma);

  /**
   * Each room prices at its OWN type's rate, matching `prepareQuotationDraft` since 2026-08-04.
   *
   * Both used to charge every room one rate — resolved from whichever room sorted first in the
   * seal — so a mixed-type booking billed a Suite at the Standard rate or the reverse. The draft
   * was fixed to resolve per type; this follows it, because the preview's whole value is being
   * the figure the quote will actually produce.
   *
   * The fallback for a type the reference could not resolve is the preferred type's rate, which
   * is what the draft falls back to as well.
   */
  const sealedCfg = entry.availabilityConfigs.find((c) => c.sealedAt != null && c.optionSelected != null) ?? null;
  const firstSealedRoomId = sealedCfg ? firstRoomId(readOptionSelected(sealedCfg.optionSelected)) : null;
  const firstSealedRoom = firstSealedRoomId
    ? await prisma.room.findUnique({ where: { id: firstSealedRoomId }, select: { roomTypeId: true } })
    : null;
  const fallbackRateType = firstSealedRoom?.roomTypeId ?? null;

  const roomIds = input.roomCompositions.map((c) => c.roomId);
  const rooms = roomIds.length
    ? await prisma.room.findMany({
        where: { id: { in: roomIds } },
        select: { id: true, roomNumber: true, roomTypeId: true, roomType: { select: { maxExtraBeds: true, name: true } } },
      })
    : [];
  const roomById = new Map(rooms.map((r) => [r.id, r]));
  const refByType = new Map(reference.roomTypes.map((t) => [t.roomTypeId, t]));

  // Same auto-add the draft applies (2026-08-12): a non-FOC room with 3+ adults and no extra
  // bed prices WITH one — the preview's whole value is being the figure the quote will
  // actually produce. Order/length are preserved, so the by-index reads below stay valid;
  // the per-room `extraBedAutoAdded` flag tells the desk to show the correction.
  const stayCheckIn = opts?.stayOverride?.checkIn ?? entry.checkInDate;
  const stayCheckOut = opts?.stayOverride?.checkOut ?? entry.checkOutDate;
  // An apartment let monthly or weekly is priced by its rent (2026-11-25), as the draft prices it — for
  // the dates being priced (a stay extension's projection prices its own). Its rooms take no extra bed.
  const rentByRoom = await rentForBookingRooms(
    prisma,
    { useType: String(entry.useType), apartmentPlan: entry.apartmentPlan, checkInDate: stayCheckIn ?? null, checkOutDate: stayCheckOut ?? null },
    input.roomCompositions.map((c) => c.roomId),
    rentRatesOf(input.roomCompositions as Array<{ roomId: string; negotiatedRentRate?: number | null }>),
  );
  if (rentByRoom.size) {
    input = { ...input, roomCompositions: input.roomCompositions.map((c) => (rentByRoom.has(c.roomId) ? { ...c, extraBedCount: 0 } : c)) };
    // The same refusals the quotation makes (2026-11-27): no meals, the apartment's own most.
    enforceApartmentRows(input.roomCompositions as Parameters<typeof enforceApartmentRows>[0], rentByRoom);
  }
  const bedNorm = autoAddRequiredExtraBeds(input.roomCompositions, {
    maxExtraBedsForRoom: (c) => (rentByRoom.has(c.roomId) ? 0 : (roomById.get(c.roomId)?.roomType?.maxExtraBeds ?? null)),
  });
  input = { ...input, roomCompositions: bedNorm.compositions };
  const autoAddedIndexes = new Set(bedNorm.autoAddedIndexes);
  const stayNights =
    stayCheckIn && stayCheckOut
      ? Math.max(1, Math.round((stayCheckOut.getTime() - stayCheckIn.getTime()) / 86_400_000))
      : 1;

  // Per-room claimed nights on a per-night seal (2026-08-12) — mirrors prepareQuotationDraft:
  // a room covering 3 of 4 nights previews ×3, not ×4. Whole-stay seals leave the map empty.
  // A stay override (extension projection) supplies its own per-room counts.
  const perRoomNightCounts = new Map<string, number>(opts?.stayOverride?.perRoomNightCounts ?? []);
  const perRoomNightDates = new Map<string, string[]>();
  const sealedSel = !opts?.stayOverride && sealedCfg ? readOptionSelected(sealedCfg.optionSelected) : null;
  if (sealedSel?.perNight) {
    for (const night of sealedSel.perNight) {
      for (const rid of night.roomIds) {
        perRoomNightCounts.set(rid, (perRoomNightCounts.get(rid) ?? 0) + 1);
        perRoomNightDates.set(rid, [...(perRoomNightDates.get(rid) ?? []), String(night.date).slice(0, 10)]);
      }
    }
  }
  for (const [rid, n] of opts?.roomNights ?? []) {
    perRoomNightCounts.set(rid, n);
    // A count given without its nights says the seal's nights no longer apply to this room.
    if (!opts?.roomNightDates?.has(rid)) perRoomNightDates.delete(rid);
  }
  for (const [rid, ds] of opts?.roomNightDates ?? []) {
    perRoomNightDates.set(rid, ds);
    perRoomNightCounts.set(rid, ds.length);
  }

  const dec = (v: number | null | undefined): Prisma.Decimal => new Prisma.Decimal(v ?? 0);

  const fallbackRef = fallbackRateType ? refByType.get(fallbackRateType) : undefined;

  const priced = input.roomCompositions.map((c) => {
    const room = roomById.get(c.roomId);
    const typeRef = (room?.roomTypeId ? refByType.get(room.roomTypeId) : undefined) ?? fallbackRef;
    // A room on a package of its own (2026-11-13) takes that package's rates for its type, as the
    // draft does; a package the booking did not choose is refused as the draft refuses it.
    let ref: Omit<NonNullable<typeof typeRef>, "packageRates"> | undefined = typeRef;
    if (c.ratePackageId) {
      if (!reference.packages.some((p) => p.id === c.ratePackageId)) {
        throw new ValidationError(
          `Room ${room?.roomNumber ?? ""} is put on a package this booking does not have — choose that package with the caller first, or take the room back to its type's package.`,
        );
      }
      const own = typeRef?.packageRates?.find((p) => p.ratePackageId === c.ratePackageId);
      if (own && typeRef) ref = { ...typeRef, ...own };
    }
    const compositionInput: RoomCompositionInput = {
      rent: rentByRoom.get(c.roomId) ?? null,
      nightMealOverrides: (c.nightMealOverrides ?? []).map((o) => ({ ...o, date: new Date(o.date) })),
      nightDates: perRoomNightDates.get(c.roomId) ?? null,
      occupantCount: c.occupantCount,
      adultCount: c.adultCount,
      cnb6To10Count: c.cnb6To10Count,
      cnbUnder6Count: c.cnbUnder6Count,
      extraBedCount: c.extraBedCount,
      mealPlanCpCount: c.mealPlanCpCount,
      mealPlanMaplCount: c.mealPlanMaplCount,
      mealPlanMapdCount: c.mealPlanMapdCount,
      mealPlanApCount: c.mealPlanApCount,
      mealPlanOthersCount: c.mealPlanOthersCount,
      othersBreakfastPax: c.othersBreakfastPax,
      othersLunchPax: c.othersLunchPax,
      othersDinnerPax: c.othersDinnerPax,
      negotiatedRoomRate: c.negotiatedRoomRate != null ? new Prisma.Decimal(c.negotiatedRoomRate) : null,
      negotiatedExtraBedRate: c.negotiatedExtraBedRate != null ? new Prisma.Decimal(c.negotiatedExtraBedRate) : null,
      negotiatedBreakfastRate: c.negotiatedBreakfastRate != null ? new Prisma.Decimal(c.negotiatedBreakfastRate) : null,
      negotiatedLunchRate: c.negotiatedLunchRate != null ? new Prisma.Decimal(c.negotiatedLunchRate) : null,
      negotiatedDinnerRate: c.negotiatedDinnerRate != null ? new Prisma.Decimal(c.negotiatedDinnerRate) : null,
      serviceChargeApplies: c.serviceChargeApplies,
      gstApplies: c.gstApplies,
      isFoc: c.isFoc,
      startDate: c.startDate ? new Date(c.startDate) : stayCheckIn,
      endDate: c.endDate ? new Date(c.endDate) : stayCheckOut,
    };
    const ctx: RoomCompositionRateContext = {
      defaultRoomRate: dec(ref?.roomRate),
      defaultExtraBedRate: dec(ref?.extraBedRate),
      defaultBreakfastRate: dec(ref?.breakfastRate),
      defaultLunchRate: dec(ref?.lunchRate),
      defaultDinnerRate: dec(ref?.dinnerRate),
      // Null stays null: an unpriced plan falls back to summing its constituent meals.
      defaultCpRate: ref?.cpRate != null ? dec(ref.cpRate) : null,
      defaultMapLunchRate: ref?.mapLunchRate != null ? dec(ref.mapLunchRate) : null,
      defaultMapDinnerRate: ref?.mapDinnerRate != null ? dec(ref.mapDinnerRate) : null,
      defaultApRate: ref?.apRate != null ? dec(ref.apRate) : null,
      serviceChargeRate: reference.serviceChargeRate,
      gstRate: reference.gstRate,
      childMealPricing: childPolicy.mealPricing,
      nights: perRoomNightCounts.get(c.roomId) ?? (opts?.stayOverride ? stayNights : reference.nights ?? stayNights),
    };
    return { input: compositionInput, ctx, roomId: c.roomId, roomNumber: room?.roomNumber ?? null };
  });

  const totals = computeQuotationCompositionTotals(priced);
  // The discount is measured against the grand total, in whichever way the operator expressed it.
  // Exactly the helper the draft applies, so a previewed discount and a generated one cannot
  // come out differently.
  const applied = applyBookingDiscountToTotals(totals, priced, {
    percent: input.discount?.percent ?? null,
    amount: input.discount?.amount ?? null,
  });

  // Column accumulators — summed as Decimals so the Σ row is exact, not a float re-sum.
  let colRoom = ZERO;
  let colExtraBed = ZERO;
  let colBreakfast = ZERO;
  let colLunch = ZERO;
  let colDinner = ZERO;
  const roomsOut: PreviewRoomLine[] = totals.perRoom.map((r, i) => {
    // An apartment's room money is its rent; a room let with it carries none (2026-11-25).
    const roomSubtotal = r.rent ? r.accommodationNet : r.perNightRoom.mul(r.nights);
    // Night-by-night when a night overrides the bed count (2026-08-19); `rate × count × nights` otherwise.
    const extraBedSubtotal = r.extraBedSubtotal;
    colRoom = colRoom.add(roomSubtotal);
    colExtraBed = colExtraBed.add(extraBedSubtotal);
    colBreakfast = colBreakfast.add(r.breakfastSubtotal);
    colLunch = colLunch.add(r.lunchSubtotal);
    colDinner = colDinner.add(r.dinnerSubtotal);
    return {
      roomId: r.roomId,
      roomNumber: r.roomNumber,
      nights: r.nights,
      roomRate: n2(r.roomRate),
      extraBedRate: n2(r.extraBedRate),
      breakfastRate: n2(r.breakfastRate),
      lunchRate: n2(r.lunchRate),
      dinnerRate: n2(r.dinnerRate),
      extraBedCount: input.roomCompositions[i]?.extraBedCount ?? 0,
      extraBedAutoAdded: autoAddedIndexes.has(i),
      breakfastPax: r.effectiveBreakfastPax,
      lunchPax: r.effectiveLunchPax,
      dinnerPax: r.effectiveDinnerPax,
      roomSubtotal: n2(roomSubtotal),
      extraBedSubtotal: n2(extraBedSubtotal),
      mealsSubtotal: n2(r.mealsSubtotal),
      breakfastSubtotal: n2(r.breakfastSubtotal),
      lunchSubtotal: n2(r.lunchSubtotal),
      dinnerSubtotal: n2(r.dinnerSubtotal),
      subtotal: n2(r.subtotal),
      serviceCharge: n2(r.serviceCharge),
      gst: n2(r.gst),
      total: n2(r.total),
      payableSubtotal: n2(applied?.totals.perRoom[i]?.subtotal ?? r.subtotal),
      payableServiceCharge: n2(applied?.totals.perRoom[i]?.serviceCharge ?? r.serviceCharge),
      payableGst: n2(applied?.totals.perRoom[i]?.gst ?? r.gst),
      payableTotal: n2(applied?.totals.perRoom[i]?.total ?? r.total),
      isFoc: input.roomCompositions[i]?.isFoc === true,
      hasNightMealOverrides: r.perNightMealBreakdown.some((b) => b.overridden),
      rent: r.rent,
    };
  });

  // The rows the quotation would print for this table — the same builder the document uses.
  // Every room says its nights, as the quotation does (2026-10-30); a room with no nights of its
  // own runs the whole stay — unless it was given a count of its own, whose nights are not known.
  const wholeStay = stayNightDates(stayCheckIn, stayCheckOut);
  const nightsByRoom = new Map<string, string[]>();
  for (const c of input.roomCompositions) {
    const ds = perRoomNightDates.get(c.roomId);
    if (ds && ds.length) nightsByRoom.set(c.roomId, [...new Set(ds)].sort());
    else {
      const n = perRoomNightCounts.get(c.roomId);
      if (wholeStay.length && (n == null || n === wholeStay.length)) nightsByRoom.set(c.roomId, wholeStay);
    }
  }
  const datesShown = true;
  // A room the system chose and may still move before Arrival reads "Deluxe Double · room 1".
  const { quietRoomLabels } = await import("./quiet-rooms-service.js");
  const roomLabels = await quietRoomLabels(prisma, entryId);
  const lineRooms: PriceLineRoom[] = [];
  totals.perRoom.forEach((r, i) => {
    const c = input.roomCompositions[i];
    const ds = nightsByRoom.get(r.roomId);
    lineRooms.push({
      roomId: r.roomId,
      roomNumber: r.roomNumber,
      roomTypeName: roomById.get(r.roomId)?.roomType?.name ?? null,
      nights: r.nights,
      composition: c,
      printedRoomRate: n2(r.roomRate),
      extraBedRate: n2(r.extraBedRate),
      breakfastRate: n2(r.breakfastRate),
      lunchRate: n2(r.lunchRate),
      dinnerRate: n2(r.dinnerRate),
      mealsSubtotal: n2(r.mealsSubtotal),
      extraBedSubtotal: n2(r.extraBedSubtotal),
      extraBedsVaryByNight: r.extraBedsVaryByNight === true,
      mealsVaryByNight: r.perNightMealBreakdown.some((b) => b.overridden),
      nightDates: ds ?? null,
      nightBreakdown: r.perNightMealBreakdown.map((b) => ({ date: b.date, meals: n2(b.meals), extraBeds: b.extraBeds })),
      roomLabel: roomLabels.get(r.roomId) ?? null,
      rent: r.rent ?? null,
    });
  });
  // The system's rooms by their type, counted; a room given by number by its number (2026-10-30).
  const lines: PriceLine[] = buildDeskPriceLines(lineRooms);

  return {
    entryId: entry.id,
    currency: reference.currency,
    nights: opts?.stayOverride ? stayNights : reference.nights,
    gstRate: reference.gstRate,
    serviceChargeRate: reference.serviceChargeRate,
    rooms: roomsOut,
    lines: priceLinesToCents(lines),
    datesShown,
    columns: {
      room: n2(colRoom),
      extraBed: n2(colExtraBed),
      breakfast: n2(colBreakfast),
      lunch: n2(colLunch),
      dinner: n2(colDinner),
      meals: n2(colBreakfast.add(colLunch).add(colDinner)),
    },
    subtotal: n2(totals.subtotal),
    serviceCharge: n2(totals.serviceCharge),
    gst: n2(totals.gst),
    grandTotal: n2(totals.total),
    discount: applied
      ? {
          requestedPercent: input.discount?.percent ?? null,
          requestedAmount: input.discount?.amount ?? null,
          amountOffTotal: n2(applied.amountOffTotal),
          effectivePercent: Number(round2(applied.effectivePercent)),
          netReduction: n2(applied.netReduction),
        }
      : null,
    // Column totals AFTER the deduction — net, service charge and GST all move with it, which is
    // the whole reason the discount is taken off net rather than off the tax-inclusive total.
    payableSubtotal: applied ? n2(applied.totals.subtotal) : n2(totals.subtotal),
    payableServiceCharge: applied ? n2(applied.totals.serviceCharge) : n2(totals.serviceCharge),
    payableGst: applied ? n2(applied.totals.gst) : n2(totals.gst),
    payable: applied ? n2(applied.totals.total) : n2(totals.total),
  };
}
