import { waitingRefundTotal } from "../../lib/refund-money.js";
import { Prisma, type PrismaClient } from "@prisma/client";
import { NotFoundError } from "../../lib/errors.js";
import { mulMoney, round2, sumMoneyBy, toDecimal } from "../../lib/money.js";
import { resolveOperativeQuotation } from "../../lib/operative-quotation.js";
import { classifyFolioLine, splitCombinedTax } from "../../lib/folio-tax-lines.js";
import { splitStayAndExtras } from "../../lib/folio-stay-extras.js";
import { computeNetForBillingModel, listBillingModelBucketsForFolio } from "../../lib/folio-outstanding-per-billing-model.js";
import { wayMoneyCame } from "./settled-correction-service.js";
import { resolveChargeRates } from "../infrastructure/compute-stay-charges.js";

/**
 * ENTRY BILLING SUMMARY — the booking's money position in one read (2026-08-13, operator
 * request: the workspace header should show THE total, live, instead of the frozen per-night
 * rate; clicking it opens the full breakdown).
 *
 * Pure aggregation, nothing persisted. Closes the two figures CLAUDE.md documents as "dark"
 * on the desk because no endpoint supplied them:
 *   - a STAY TOTAL on the current commercial basis (there is no `frozenTotalAmount` column —
 *     the basis is the operative quotation of the CURRENT segment, which is exactly what a
 *     room change / re-entry re-prices, so the figure tracks upgrades automatically);
 *   - a FOLIO CHARGES TOTAL (only `outstandingBalance` was stored; the desk needed the
 *     billed-so-far figure without summing lines client-side).
 *
 * MONEY: all Decimal server-side (lib/money), returned as 2dp numbers. The folio aggregates
 * deliberately mirror `recomputeFolioOutstandingBalance` (lines − IN + OUT − write-offs) so
 * the breakdown always reconciles with the stored `outstandingBalance`.
 *
 * TWO RATE CONVENTIONS on Quotation.totalAmount (see CLAUDE.md):
 *   - composition path (desk quotes): totalAmount IS the tax-inclusive STAY total;
 *   - legacy flat path: totalAmount is per-night × roomCount — the stay total is × nights,
 *     computed HERE (Decimal) so the frontend never multiplies money.
 */

type Db = PrismaClient;

export interface EntryBillingSummary {
  entryId: string;
  generatedAt: string;
  currency: string | null;
  /** The single figure for the workspace header. */
  headline: {
    amount: number | null;
    kind: "STAY_TOTAL" | "BILLED_SO_FAR" | null;
    /** True when the basis is frozen under a confirmed reservation on the current segment. */
    frozen: boolean;
  };
  /** Stay total on the CURRENT commercial basis (re-priced by room changes / re-entries). */
  stayTotal: {
    amount: number | null;
    basis: "COMPOSITION_STAY_TOTAL" | "PER_NIGHT_TIMES_NIGHTS" | null;
    frozen: boolean;
    quotationId: string | null;
    quotationState: string | null;
    /** Which segment the basis quotation belongs to (null when unresolvable). */
    segmentNumber: number | null;
    nights: number | null;
    /** Flat path only — the quotation row's own per-night figure. */
    perNightAmount: number | null;
    /**
     * Early departure (2026-08-22, Policy 36): the stay was shortened at the desk. `amount` above
     * is already the shortened figure (the basis total less the unstayed nights' frozen room
     * totals); this block says by how much and why, so the header can caption it.
     */
    earlyDeparture: {
      departureDate: string;
      originalCheckOutDate: string;
      sleptNights: number;
      unstayedNights: number;
      /** Tax-inclusive room total of the unstayed nights, taken off the basis total. */
      forgoneRoomTotal: number;
      /** The basis total BEFORE the shortening. */
      bookedStayTotal: number | null;
      feeAmount: number;
      feeWaived: boolean;
    } | null;
    /**
     * Rooms leaving early while the rest stay (2026-11-26): `amount` above is already less each
     * room's nights not slept (its frozen room total for them), as for the whole booking.
     */
    roomsLeaving: Array<{
      roomNumber: string;
      departureDate: string;
      unstayedNights: number;
      forgoneTotal: number;
      feeAmount: number;
      feeWaived: boolean;
      state: string;
    }>;
  };
  /**
   * Per-room price breakdown (2026-08-13, operator request) — read from the basis quotation's
   * stored `compositionTotals.perRoom` + `roomCompositions` counts, never re-priced. Component
   * subtotals are NET (pre-tax): roomSubtotal = stored roomRate × nights, extraBedSubtotal =
   * stored extraBedRate × beds × nights, mealsSubtotal as stored (child-banded). `total` is the
   * stored tax-inclusive room total. On discounted quotes the stored per-room totals are
   * post-discount while the component rates are pre-discount — `componentsPreDiscount` says so,
   * and the desk captions it instead of implying the rows sum. Null on flat-path quotes.
   */
  rooms: Array<{
    roomId: string | null;
    roomNumber: string | null;
    roomTypeName: string | null;
    nights: number | null;
    /** The room's own per-night rate as priced — two room types carry two rates (2026-09-18;
     *  `Reservation.frozenRate` is the booking's single headline rate and cannot say so). NET,
     *  pre-discount on discounted quotes, like the other component figures. */
    roomRate: number | null;
    isFoc: boolean;
    occupants: { adults: number; children6To10: number; childrenUnder6: number } | null;
    extraBedCount: number;
    mealCounts: { cp: number; mapl: number; mapd: number; ap: number; others: number } | null;
    /** True when at least one night carries a per-date meal-plan override. */
    mealsVaryByNight: boolean;
    /** True when the extra-bed count differs on some nights (2026-08-19 — an in-house setup
     *  change adds the bed from tonight); `extraBedCount` is then the row's CURRENT count and
     *  `extraBedSubtotal` the stored night-by-night figure, not count × rate × nights. */
    extraBedsVaryByNight: boolean;
    roomSubtotal: number | null;
    extraBedSubtotal: number | null;
    mealsSubtotal: number | null;
    serviceCharge: number | null;
    gst: number | null;
    total: number | null;
    componentsPreDiscount: boolean;
  }> | null;
  /** The live ledger. Null when no folio exists yet. */
  folio: {
    state: string;
    /** Net sum of posted folio lines (charges minus corrections/credit notes). */
    billedSoFar: number | null;
    lineCount: number;
    /** Sum of IN payments — advance + settlement money actually received. */
    paymentsReceived: number | null;
    /** Sum of OUT payments (refunds). Null when none. */
    refunded: number | null;
    /** Waiting to go back: still on the bill, no longer counting for this booking (2026-11-05). */
    refundWaiting?: number | null;
    /** Sum of write-offs. Null when none. */
    writtenOff: number | null;
    /** The stored ledger balance (`Folio.outstandingBalance`). */
    outstandingBalance: number | null;
    /**
     * Money paid ABOVE the bill (2026-09-18) — what the hotel holds for the guest. The stored
     * balance floors at zero, so this is the only place the excess shows. Null when none.
     */
    overpaid: number | null;
    /** Each payer's money above their own share (2026-11-26) — empty when none. */
    overpaidByPayer: Array<{ billingModel: string; amount: number; wayItCame: string }>;
    /** Per-room charge subtotals (2026-08-14, operator request) — net sum of the folio lines
     *  stamped with each roomId, sealed-selection order preserved by roomNumber sort. Null
     *  when no line carries a room (legacy folios). */
    perRoomCharges: Array<{
      roomId: string;
      roomNumber: string | null;
      /** Every line in the bucket, tax companions included — the bucket's all-in figure. */
      charges: number;
      lineCount: number;
      /** Tax breakdown of the bucket (2026-08-21, per-room tabs on the desk): the CHARGE lines'
       *  net, the service-charge companions, the GST companions. base + serviceCharge + gst =
       *  charges. Companions are told apart by the one-home description convention
       *  (lib/folio-tax-lines.ts), exactly as the FINAL invoice reads them. */
      base: number;
      serviceCharge: number;
      gst: number;
    }> | null;
    /** Per-SPACE charge subtotals (2026-09-09, PMS-237) — same shape as perRoomCharges, for
     *  conference halls and other bookable spaces. Null when no line carries a space. */
    perSpaceCharges: Array<{
      spaceId: string;
      spaceName: string | null;
      charges: number;
      lineCount: number;
      base: number;
      serviceCharge: number;
      gst: number;
    }> | null;
    /** Net sum + count of lines with NO room OR SPACE attribution (booking-wide). Null when none. */
    unassignedCharges: { charges: number; lineCount: number; base: number; serviceCharge: number; gst: number } | null;
    /** The whole ledger's tax breakdown — base + serviceCharge + gst = billedSoFar. Null when no lines. */
    chargeBreakdown: { base: number; serviceCharge: number; gst: number; total: number } | null;
    /**
     * What was added to the stay as priced (2026-11-10): every charge that is not the night audit's
     * room or meal-plan line — food, services, extras, fees, corrections, credit notes — each with
     * its own service charge and GST (lib/folio-stay-extras, the mid-stay payment's rule too).
     * `total` = billedSoFar − the stay's own posted nights. Null when nothing was added.
     */
    addedDuringStay: {
      total: number;
      lines: Array<{
        id: string;
        date: string;
        description: string;
        lineType: string;
        place: string | null;
        net: number;
        serviceCharge: number;
        gst: number;
        total: number;
      }>;
    } | null;
  } | null;
  /** The stay as priced plus what was added to it (2026-11-10). Null without a priced stay or a bill. */
  stayWithAdded: number | null;
  /**
   * What the guest still owes on the whole stay (2026-11-24, for Today's lists): the bill's balance
   * plus the part of the priced stay not billed yet — a guest arriving or in house has not had every
   * night posted, so the bill alone reads too low (or below zero after an advance). From Check-out on,
   * and for a booking that ended without its stay, it is the bill's balance. `amount` never below zero; what was paid
   * beyond the stay is `paidAhead`. Null without a bill.
   */
  stillToPay: { amount: number; paidAhead: number; notBilledYet: number } | null;
}

function money(d: Prisma.Decimal | null): number | null {
  if (d == null) return null;
  const n = Number(round2(d).toString());
  return Number.isFinite(n) ? n : null;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function nightsBetween(checkIn: Date | null | undefined, checkOut: Date | null | undefined): number | null {
  if (!checkIn || !checkOut) return null;
  const ms = checkOut.getTime() - checkIn.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.round(ms / 86_400_000);
}

export async function buildEntryBillingSummary(prisma: Db, entryId: string): Promise<EntryBillingSummary> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      quotations: { orderBy: { createdAt: "desc" } },
      segments: { orderBy: { segmentNumber: "desc" }, select: { id: true, segmentNumber: true } },
      reservation: { select: { segmentId: true, frozenCheckInDate: true, frozenCheckOutDate: true, frozenCommercialTerms: true } },
      folio: { select: { id: true, state: true, outstandingBalance: true } },
      earlyDeparture: {
        select: {
          departureDate: true,
          originalCheckOutDate: true,
          sleptNights: true,
          unstayedNights: true,
          forgoneRoomTotal: true,
          feeAmount: true,
          feeWaived: true,
        },
      },
      roomDepartures: {
        orderBy: { recordedAt: "asc" },
        select: { roomId: true, roomNumber: true, departureDate: true, unstayedNights: true, forgoneTotal: true, frozenTotalBefore: true, feeAmount: true, feeWaived: true, state: true },
      },
    },
  });
  if (!entry) throw new NotFoundError("Entry");

  const currentSegmentId = entry.segments[0]?.id ?? null;
  const segmentNumberById = new Map(entry.segments.map((s) => [s.id, s.segmentNumber]));

  // Frozen = the CURRENT segment's basis is under a confirmed reservation (a re-entry that
  // opened a fresh segment un-freezes the figure until the re-confirmation).
  const frozen = entry.reservation != null && entry.reservation.segmentId === currentSegmentId;

  // --- Basis quotation ------------------------------------------------------------------------
  // 1. The operative quotation of the current segment (live states — the negotiation basis).
  // 2. Frozen booking whose quote row has since EXPIRED/SUPERSEDED (the W15 validity clock keeps
  //    ticking after the freeze, but expiry does NOT unfreeze the committed money): the newest
  //    quote on the reservation's segment, live states first.
  // 3. Pre-freeze with only a lapsed quote (validity ran out mid-S3): the newest non-superseded
  //    quote of the current segment — the figure the proforma billed; `quotationState` carries
  //    "EXPIRED" so the desk can flag it rather than showing a dash.
  // 4. Any ACCEPTED quotation (legacy bookings predating the segment model).
  const statePriority = (s: string): number =>
    s === "ACCEPTED" ? 5 : s === "SENT" ? 4 : s === "DRAFT" ? 3 : s === "EXPIRED" ? 2 : 1;
  const newestByPriority = (rows: typeof entry.quotations) =>
    rows.length === 0
      ? null
      : rows.reduce((best, q) => {
          const bp = statePriority(best.state);
          const qp = statePriority(q.state);
          if (qp !== bp) return qp > bp ? q : best;
          return (q.versionNumber ?? 0) > (best.versionNumber ?? 0) ? q : best;
        });
  const basisQuote =
    (currentSegmentId ? resolveOperativeQuotation(entry.quotations, currentSegmentId) : null) ??
    (frozen ? newestByPriority(entry.quotations.filter((q) => q.segmentId === entry.reservation!.segmentId)) : null) ??
    (currentSegmentId
      ? newestByPriority(entry.quotations.filter((q) => q.segmentId === currentSegmentId && q.state !== "SUPERSEDED"))
      : null) ??
    entry.quotations.find((q) => q.state === "ACCEPTED") ??
    null;

  const terms = (basisQuote?.commercialTerms ?? null) as Record<string, unknown> | null;
  const hasCompositions =
    (Array.isArray(terms?.roomCompositions) && (terms!.roomCompositions as unknown[]).length > 0) ||
    terms?.compositionTotals != null;
  const pricingBreakdown = (terms?.pricingBreakdown ?? null) as Record<string, unknown> | null;

  const nights =
    num(pricingBreakdown?.nights) ??
    nightsBetween(
      entry.reservation?.frozenCheckInDate ?? entry.checkInDate,
      entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate,
    );

  let stayTotalDec: Prisma.Decimal | null = null;
  let basis: EntryBillingSummary["stayTotal"]["basis"] = null;
  let perNightAmount: number | null = null;
  if (basisQuote?.totalAmount != null) {
    if (hasCompositions) {
      stayTotalDec = toDecimal(basisQuote.totalAmount);
      basis = "COMPOSITION_STAY_TOTAL";
    } else {
      perNightAmount = money(toDecimal(basisQuote.totalAmount));
      if (nights != null) {
        stayTotalDec = mulMoney(basisQuote.totalAmount, nights);
        basis = "PER_NIGHT_TIMES_NIGHTS";
      }
    }
  }

  // Last resort for a frozen booking with no surviving quote row: the reservation's own frozen
  // snapshot (`frozenCommercialTerms.compositionTotals.total`) — the legal record of the freeze.
  if (stayTotalDec == null && frozen) {
    const frozenTerms = (entry.reservation?.frozenCommercialTerms ?? null) as Record<string, unknown> | null;
    const frozenTotals = (frozenTerms?.compositionTotals ?? null) as Record<string, unknown> | null;
    const frozenTotal = num(frozenTotals?.total);
    if (frozenTotal != null) {
      stayTotalDec = toDecimal(frozenTotal);
      basis = "COMPOSITION_STAY_TOTAL";
    }
  }

  // --- Per-room price breakdown from the stored composition -----------------------------------
  // Read, not re-priced: `compositionTotals.perRoom` stores the rates and subtotals the quote
  // was actually priced with (child-banded meals included); the composition rows supply the
  // counts (occupants / beds / meal-plan distribution). Falls back to the reservation's frozen
  // snapshot when no quote row survived.
  const termsForRooms =
    terms ?? (frozen ? ((entry.reservation?.frozenCommercialTerms ?? null) as Record<string, unknown> | null) : null);
  let rooms: EntryBillingSummary["rooms"] = null;
  const totalsBlob = (termsForRooms?.compositionTotals ?? null) as Record<string, unknown> | null;
  const perRoomBlob = Array.isArray(totalsBlob?.perRoom) ? (totalsBlob!.perRoom as Array<Record<string, unknown>>) : null;
  if (perRoomBlob && perRoomBlob.length > 0) {
    const comps = Array.isArray(termsForRooms?.roomCompositions)
      ? (termsForRooms!.roomCompositions as Array<Record<string, unknown>>)
      : [];
    const compByRoom = new Map(comps.map((c) => [String(c.roomId ?? ""), c]));
    const discounted = termsForRooms?.compositionDiscount != null;
    const perRoomIds = perRoomBlob
      .map((r) => (typeof r.roomId === "string" ? r.roomId : null))
      .filter((x): x is string => !!x);
    const roomRows = perRoomIds.length
      ? await prisma.room.findMany({
          where: { id: { in: perRoomIds } },
          select: { id: true, roomNumber: true, roomType: { select: { name: true } } },
        })
      : [];
    const roomInfo = new Map(roomRows.map((r) => [r.id, r]));
    rooms = perRoomBlob.map((r) => {
      const roomId = typeof r.roomId === "string" ? r.roomId : null;
      const info = roomId ? roomInfo.get(roomId) ?? null : null;
      const comp = roomId ? compByRoom.get(roomId) ?? null : null;
      const roomNights = num(r.nights);
      const extraBedCount = num(comp?.extraBedCount) ?? 0;
      const roomRate = num(r.roomRate);
      const extraBedRate = num(r.extraBedRate);
      // FOC rooms store zero rates, so the component maths lands on 0 without a special case.
      const roomSubtotal = roomRate != null && roomNights != null ? money(mulMoney(roomRate, roomNights)) : null;
      // The stored night-by-night figure wins when present (quotes priced since 2026-08-19 carry
      // it, and it is the only honest number once a night overrides the bed count); older quotes
      // fall back to the multiplication, which is exact for them.
      const storedExtraBedSubtotal = num(r.extraBedSubtotal);
      const extraBedsVaryByNight = r.extraBedsVaryByNight === true;
      const extraBedSubtotal =
        storedExtraBedSubtotal != null
          ? storedExtraBedSubtotal
          : extraBedRate != null && roomNights != null
            ? money(mulMoney(mulMoney(extraBedRate, extraBedCount), roomNights))
            : null;
      const mealsSubtotal = num(r.mealsSubtotal);
      const storedSubtotal = num(r.subtotal);
      // On discounted quotes the stored subtotal/total are post-discount while the component
      // rates are pre-discount — flag the mismatch so the desk captions it honestly.
      const componentsSum =
        roomSubtotal != null && extraBedSubtotal != null && mealsSubtotal != null
          ? roomSubtotal + extraBedSubtotal + mealsSubtotal
          : null;
      const componentsPreDiscount =
        discounted && componentsSum != null && storedSubtotal != null && Math.abs(componentsSum - storedSubtotal) > 0.02;
      const breakdown = Array.isArray(r.perNightMealBreakdown)
        ? (r.perNightMealBreakdown as Array<Record<string, unknown>>)
        : [];
      return {
        roomId,
        roomNumber: (typeof r.roomNumber === "string" ? r.roomNumber : null) ?? info?.roomNumber ?? null,
        roomTypeName: info?.roomType?.name ?? null,
        nights: roomNights,
        roomRate,
        isFoc: comp?.isFoc === true,
        occupants: comp
          ? {
              adults: num(comp.adultCount) ?? 0,
              children6To10: num(comp.cnb6To10Count) ?? 0,
              childrenUnder6: num(comp.cnbUnder6Count) ?? 0,
            }
          : null,
        extraBedCount,
        mealCounts: comp
          ? {
              cp: num(comp.mealPlanCpCount) ?? 0,
              mapl: num(comp.mealPlanMaplCount) ?? 0,
              mapd: num(comp.mealPlanMapdCount) ?? 0,
              ap: num(comp.mealPlanApCount) ?? 0,
              others: num(comp.mealPlanOthersCount) ?? 0,
            }
          : null,
        mealsVaryByNight: breakdown.some((n) => n.overridden === true),
        extraBedsVaryByNight,
        roomSubtotal,
        extraBedSubtotal,
        mealsSubtotal,
        serviceCharge: num(r.serviceCharge),
        gst: num(r.gst),
        total: num(r.total),
        componentsPreDiscount,
      };
    });
  }

  // --- Folio ledger — mirrors recomputeFolioOutstandingBalance's aggregates exactly ----------
  let folioBlock: EntryBillingSummary["folio"] = null;
  // What was added to the stay as priced, for `stayWithAdded` (2026-11-10).
  let addedTotalDec: Prisma.Decimal | null = null;
  // The ledger read raw for `stillToPay` (2026-11-24): what is billed, and lines − in + out − write-offs.
  let billedSoFarDec: Prisma.Decimal | null = null;
  let ledgerBalanceDec: Prisma.Decimal | null = null;
  if (entry.folio) {
    // Only the RATES are needed to split a legacy combined tax back into its parts — the ratio
    // svc : gst(1+svc) does not depend on what it was charged on. See `splitCombinedTax`.
    const taxRates = await resolveChargeRates(prisma);
    const [lines, inAgg, outAgg, writeOffAgg] = await Promise.all([
      prisma.folioLine.findMany({
        where: { folioId: entry.folio.id },
        select: {
          id: true, amount: true, roomId: true, spaceId: true, lineType: true, description: true,
          chargeDate: true, postedAt: true, createdAt: true, nightAuditRecordId: true,
          room: { select: { roomNumber: true } },
          space: { select: { name: true, code: true } },
        },
      }),
      prisma.paymentRecord.aggregate({ where: { folioId: entry.folio.id, paymentDirection: "IN" }, _sum: { amount: true } }),
      prisma.paymentRecord.aggregate({ where: { folioId: entry.folio.id, paymentDirection: "OUT" }, _sum: { amount: true } }),
      prisma.writeOffRecord.aggregate({ where: { folioId: entry.folio.id }, _sum: { writtenOffAmount: true } }),
    ]);
    const refundedDec = toDecimal(outAgg._sum.amount);
    const refundWaitingDec = await waitingRefundTotal(prisma, entry.folio.id);
    const writtenOffDec = toDecimal(writeOffAgg._sum.writtenOffAmount);

    // Per-room charge subtotals (2026-08-14): Decimal-summed server-side — the desk shows,
    // never sums. Lines with no roomId gather in the booking-wide bucket.
    // Each bucket is split into base charges / SC companions / GST companions (2026-08-21) so
    // the desk's per-room tabs can print "Charges · Service charge · GST · Total" for one room
    // without adding anything up itself. `sum` stays the bucket's all-in figure.
    type Bucket = {
      roomNumber: string | null;
      sum: Prisma.Decimal;
      base: Prisma.Decimal;
      sc: Prisma.Decimal;
      gst: Prisma.Decimal;
      /** Legacy imported tax, held apart until it can be split (see `split` below). */
      combined: Prisma.Decimal;
      count: number;
      /** The charges among them — what "lines on the bill" counts (2026-10-30). */
      chargeCount: number;
    };
    const newBucket = (roomNumber: string | null): Bucket => ({
      roomNumber,
      sum: toDecimal(0),
      base: toDecimal(0),
      sc: toDecimal(0),
      gst: toDecimal(0),
      combined: toDecimal(0),
      count: 0,
      chargeCount: 0,
    });
    const addTo = (b: Bucket, l: (typeof lines)[number]) => {
      const amt = toDecimal(l.amount);
      b.sum = b.sum.add(amt);
      b.count += 1;
      const kind = classifyFolioLine(l);
      if (kind === "CHARGE") b.chargeCount += 1;
      if (kind === "SERVICE_CHARGE") b.sc = b.sc.add(amt);
      else if (kind === "GST") b.gst = b.gst.add(amt);
      else if (kind === "LEGACY_COMBINED_TAX") b.combined = b.combined.add(amt);
      else b.base = b.base.add(amt);
    };
    /**
     * An imported folio's tax is ONE combined figure, so it is split into the two cells at read
     * time (2026-09-07 — before this, it fell into `base` and the desk's Service charge / GST
     * cells read 0.00 while a tax line sat plainly in the list above them). base + sc + gst
     * still equals the bucket's `sum` exactly, because the split is forced to reconcile.
     */
    const split = (b: Bucket) => {
      if (b.combined.lte(0)) return { base: b.base, sc: b.sc, gst: b.gst };
      const s = splitCombinedTax(b.combined.toNumber(), taxRates.serviceChargeRate, taxRates.gstRate);
      return { base: b.base, sc: b.sc.add(toDecimal(s.serviceCharge)), gst: b.gst.add(toDecimal(s.gst)) };
    };
    const byRoom = new Map<string, Bucket>();
    // Per-space buckets (2026-09-09, PMS-237): a conference hall bills like a room, so it
    // gets its own bucket. `unassigned` therefore now means "attached to neither a room nor
    // a space" — genuinely booking-wide — where before it swept up every hall charge too.
    const bySpace = new Map<string, Bucket>();
    const unassigned = newBucket(null);
    const whole = newBucket(null);
    for (const l of lines) {
      addTo(whole, l);
      if (l.roomId) {
        const cur = byRoom.get(l.roomId) ?? newBucket(l.room?.roomNumber ?? null);
        addTo(cur, l);
        byRoom.set(l.roomId, cur);
      } else if (l.spaceId) {
        const cur = bySpace.get(l.spaceId) ?? newBucket(l.space?.name ?? l.space?.code ?? null);
        addTo(cur, l);
        bySpace.set(l.spaceId, cur);
      } else {
        addTo(unassigned, l);
      }
    }
    const unassignedSum = unassigned.sum;
    const unassignedCount = unassigned.count;
    const perRoomCharges =
      byRoom.size > 0
        ? Array.from(byRoom.entries())
            .map(([roomId, v]) => {
              const s = split(v);
              return {
                roomId,
                roomNumber: v.roomNumber,
                charges: money(v.sum) ?? 0,
                lineCount: v.chargeCount,
                base: money(s.base) ?? 0,
                serviceCharge: money(s.sc) ?? 0,
                gst: money(s.gst) ?? 0,
              };
            })
            .sort((a, b) => (a.roomNumber ?? "").localeCompare(b.roomNumber ?? "", undefined, { numeric: true }))
        : null;
        // Spaces bill exactly like rooms (2026-09-09) — same bucket shape, keyed by space and
        // labelled with its name so the desk can offer "settle the conference" as its own slice.
        const perSpaceCharges =
          bySpace.size > 0
            ? Array.from(bySpace.entries())
                .map(([spaceId, v]) => {
                  const s = split(v);
                  return {
                    spaceId,
                    spaceName: v.roomNumber,
                    charges: money(v.sum) ?? 0,
                    lineCount: v.chargeCount,
                    base: money(s.base) ?? 0,
                    serviceCharge: money(s.sc) ?? 0,
                    gst: money(s.gst) ?? 0,
                  };
                })
                .sort((a, b) => (a.spaceName ?? "").localeCompare(b.spaceName ?? ""))
            : null;

    // Each payer's money above their own share (2026-11-26): a charge corrected after settlement
    // leaves one payer paid over while another may still owe. Refunded from that payer's share.
    const overpaidByPayer: Array<{ billingModel: string; amount: number; wayItCame: string }> = [];
    const primaryPayer = (await prisma.folio.findUnique({ where: { id: entry.folio.id }, select: { billingModel: true } }))?.billingModel ?? null;
    for (const bucket of await listBillingModelBucketsForFolio(prisma, entry.folio.id)) {
      const over = (await computeNetForBillingModel(prisma, entry.folio.id, bucket)).neg();
      if (over.gt(0)) {
        overpaidByPayer.push({
          billingModel: bucket,
          amount: Number(round2(over).toFixed(2)),
          wayItCame: await wayMoneyCame(prisma, entry.folio.id, bucket, primaryPayer),
        });
      }
    }

    const stayExtras = splitStayAndExtras(lines);
    const placeOf = (l: (typeof lines)[number]) => (l.room?.roomNumber ? `Room ${l.room.roomNumber}` : l.space ? l.space.name ?? l.space.code ?? null : null);
    addedTotalDec = stayExtras.extras.length ? stayExtras.extrasTotal : null;
    billedSoFarDec = sumMoneyBy(lines, "amount");
    {
      // The stored balance (what Check-out settles; an imported bill keeps its pinned figure), less
      // money paid over — for an ordinary bill exactly lines − in + out − write-offs.
      const raw = billedSoFarDec.sub(toDecimal(inAgg._sum.amount)).add(refundedDec).sub(writtenOffDec);
      ledgerBalanceDec = toDecimal(entry.folio.outstandingBalance).sub(raw.lt(0) ? raw.neg() : toDecimal(0));
    }
    folioBlock = {
      state: entry.folio.state,
      billedSoFar: lines.length > 0 ? money(sumMoneyBy(lines, "amount")) : null,
      lineCount: whole.chargeCount,
      paymentsReceived: money(toDecimal(inAgg._sum.amount)),
      refunded: refundedDec.gt(0) ? money(refundedDec) : null,
      refundWaiting: Number(refundWaitingDec.toFixed(2)),
      writtenOff: writtenOffDec.gt(0) ? money(writtenOffDec) : null,
      outstandingBalance: money(toDecimal(entry.folio.outstandingBalance)),
      overpaid: (() => {
        // The other side of the balance's floor: lines − in + out − write-offs, when below zero.
        const raw = sumMoneyBy(lines, "amount").sub(toDecimal(inAgg._sum.amount)).add(refundedDec).sub(writtenOffDec);
        return raw.lt(0) ? money(raw.neg()) : null;
      })(),
      overpaidByPayer,
      perRoomCharges,
      perSpaceCharges,
      unassignedCharges:
        unassignedCount > 0
          ? {
              charges: money(unassignedSum) ?? 0,
              lineCount: unassigned.chargeCount,
              base: money(split(unassigned).base) ?? 0,
              serviceCharge: money(split(unassigned).sc) ?? 0,
              gst: money(split(unassigned).gst) ?? 0,
            }
          : null,
      chargeBreakdown:
        lines.length > 0
          ? {
              base: money(split(whole).base) ?? 0,
              serviceCharge: money(split(whole).sc) ?? 0,
              gst: money(split(whole).gst) ?? 0,
              total: money(whole.sum) ?? 0,
            }
          : null,
      addedDuringStay: stayExtras.extras.length
        ? {
            total: money(stayExtras.extrasTotal) ?? 0,
            lines: stayExtras.extras.map((x) => ({
              id: x.line.id,
              date: x.line.chargeDate.toISOString().slice(0, 10),
              description: x.line.description,
              lineType: String(x.line.lineType),
              place: placeOf(x.line),
              net: money(x.net) ?? 0,
              serviceCharge: money(x.serviceCharge) ?? 0,
              gst: money(x.gst) ?? 0,
              total: money(x.total) ?? 0,
            })),
          }
        : null,
    };
  }

  // An event booking (2026-12-10): its total is its own figures (halls and programme, the numbers
  // billed), never a quotation's figure read as a night's; what is on its bill is that event, not
  // something added to it.
  if (entry.kind === "EVENT") {
    const { eventFigures } = await import("./event-booking-service.js");
    stayTotalDec = toDecimal((await eventFigures(prisma, entry.id)).totals.total);
    basis = "COMPOSITION_STAY_TOTAL";
    perNightAmount = null;
    addedTotalDec = toDecimal(0);
  }

  // Early departure (2026-08-22): the quotation still prices every booked night, but the guest
  // left early — the stay total the header shows is the basis total LESS the unstayed nights'
  // frozen room totals (the same figures the night audit would have posted), never below zero;
  // nights follows the nights actually slept.
  let earlyDepartureBlock: EntryBillingSummary["stayTotal"]["earlyDeparture"] = null;
  if (entry.earlyDeparture) {
    const ed = entry.earlyDeparture;
    const bookedStayTotal = money(stayTotalDec);
    if (stayTotalDec != null) {
      const shortened = stayTotalDec.minus(toDecimal(ed.forgoneRoomTotal));
      stayTotalDec = shortened.lessThan(0) ? new Prisma.Decimal(0) : shortened;
    }
    earlyDepartureBlock = {
      departureDate: ed.departureDate.toISOString().slice(0, 10),
      originalCheckOutDate: ed.originalCheckOutDate.toISOString().slice(0, 10),
      sleptNights: ed.sleptNights,
      unstayedNights: ed.unstayedNights,
      forgoneRoomTotal: money(toDecimal(ed.forgoneRoomTotal)) ?? 0,
      bookedStayTotal,
      feeAmount: money(toDecimal(ed.feeAmount)) ?? 0,
      feeWaived: ed.feeWaived,
    };
  }

  // Rooms leaving early, the rest staying (2026-11-26): each room's nights not slept come off too.
  const roomsLeaving = (entry.roomDepartures ?? []).map((d) => ({
    roomNumber: d.roomNumber,
    departureDate: d.departureDate.toISOString().slice(0, 10),
    unstayedNights: d.unstayedNights,
    forgoneTotal: money(toDecimal(d.forgoneTotal)) ?? 0,
    feeAmount: money(toDecimal(d.feeAmount)) ?? 0,
    feeWaived: d.feeWaived,
    state: d.state,
  }));
  if (stayTotalDec != null && roomsLeaving.length) {
    // Only what the priced stay still charges for the room comes off (2026-11-28). A quotation made
    // before the room left prices its unslept nights, so they come off here; one made after —
    // a room change or an extension walks a new pass, which prices the room for the nights it was
    // held — already leaves them out, and taking them off again would read the stay short. The
    // room's money in the priced stay, less what it keeps for its nights slept, is what comes off,
    // never more than the record's own figure. A priced stay with no per-room figures (the old flat
    // quote) takes off the record's figure, as before.
    const quotedByRoom = new Map<string, Prisma.Decimal>();
    for (const r of perRoomBlob ?? []) {
      if (typeof r.roomId === "string" && r.total != null) quotedByRoom.set(r.roomId, (quotedByRoom.get(r.roomId) ?? new Prisma.Decimal(0)).plus(toDecimal(r.total as never)));
    }
    const less = (entry.roomDepartures ?? []).reduce((t, d) => {
      const forgone = toDecimal(d.forgoneTotal);
      if (!perRoomBlob?.length) return t.plus(forgone);
      const quoted = quotedByRoom.get(d.roomId);
      if (quoted == null) return t;
      if (d.frozenTotalBefore == null) return t.plus(forgone);
      const kept = toDecimal(d.frozenTotalBefore).minus(forgone);
      const off = Prisma.Decimal.min(forgone, Prisma.Decimal.max(new Prisma.Decimal(0), quoted.minus(kept)));
      return t.plus(off);
    }, new Prisma.Decimal(0));
    const shortened = stayTotalDec.minus(less);
    stayTotalDec = shortened.lessThan(0) ? new Prisma.Decimal(0) : shortened;
  }

  const stayTotal = money(stayTotalDec);
  // Once the guest has left (Check-out, Closed) the headline is the bill as it stands
  // (2026-09-18). The stay total is the room-night contract: after an early departure it shrinks
  // to the nights slept, 0 for a guest who left on the day they arrived, while they still owe for
  // the extras and the fee. The header read "Nu 0.00" beside a balance of Nu 3,696.
  // A cancelled booking too: its header read the dead quote ("Nu 23,866.92 as confirmed") when
  // what it was billed is the cancellation charge.
  const stayOver =
    entry.currentStage === "S8" || entry.currentStage === "S9" || entry.status === "CLOSED" || entry.status === "CANCELLED";
  const headline: EntryBillingSummary["headline"] =
    stayOver && folioBlock?.billedSoFar != null
      ? { amount: folioBlock.billedSoFar, kind: "BILLED_SO_FAR", frozen }
      : stayTotal != null
      ? { amount: stayTotal, kind: "STAY_TOTAL", frozen }
      : folioBlock?.billedSoFar != null
        ? { amount: folioBlock.billedSoFar, kind: "BILLED_SO_FAR", frozen }
        : { amount: null, kind: null, frozen };

  return {
    entryId: entry.id,
    generatedAt: new Date().toISOString(),
    currency: basisQuote?.currency ?? null,
    headline,
    stayTotal: {
      amount: stayTotal,
      basis,
      frozen,
      quotationId: basisQuote?.id ?? null,
      quotationState: basisQuote?.state ?? null,
      segmentNumber: basisQuote?.segmentId ? segmentNumberById.get(basisQuote.segmentId) ?? null : null,
      nights: entry.kind === "EVENT" ? null : earlyDepartureBlock ? earlyDepartureBlock.sleptNights : nights,
      perNightAmount,
      earlyDeparture: earlyDepartureBlock,
      roomsLeaving,
    },
    rooms,
    folio: folioBlock,
    stayWithAdded: stayTotalDec != null && folioBlock ? money(stayTotalDec.add(addedTotalDec ?? 0)) : null,
    stillToPay: ledgerBalanceDec == null
      ? null
      : (() => {
          // The priced stay not billed yet: the stay with what was added, less what is billed — only
          // while nights can still be posted (before Check-out, not cancelled or closed).
          // A booking that ended without its stay (lapsed, a no-show) will never have them posted.
          const nightsToCome = !stayOver && entry.status !== "EXPIRED" && entry.currentStage !== "TERMINAL";
          const notBilled =
            nightsToCome && stayTotalDec != null
              ? Prisma.Decimal.max(toDecimal(0), stayTotalDec.add(addedTotalDec ?? 0).sub(billedSoFarDec ?? toDecimal(0)))
              : toDecimal(0);
          const owed = notBilled.add(ledgerBalanceDec);
          return {
            amount: money(Prisma.Decimal.max(toDecimal(0), owed)) ?? 0,
            paidAhead: money(Prisma.Decimal.max(toDecimal(0), owed.neg())) ?? 0,
            notBilledYet: money(notBilled) ?? 0,
          };
        })(),
  };
}
