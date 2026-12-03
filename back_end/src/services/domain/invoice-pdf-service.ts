/**
 * Invoice PDF generation — S3 PROFORMA, S7 INTERIM and S8/S9 FINAL (the Tax Invoice).
 *
 * The PROFORMA uses the same visual template as S2 Quotation with the title swapped to
 * "PROFORMA INVOICE" (per boss's instruction "one template serves both").
 *
 * The FINAL invoice is the B1 Tax Invoice in the Legphel house format since 2026-08-22
 * (`legphel-tax-invoice-template.ts`, from docs/bills) — crimson fiscal family, category-level
 * rows, the downward ladder and the statutory GST sentence. Its figures come from the shared
 * ledger view (`lib/folio-ledger-view.ts`) through `buildFinalInvoiceFigures`, and the SAME
 * composition (`composeTaxInvoiceHtml`) renders the in-stay DRAFT the desk shows at S7/S8 before
 * issue — so what the desk checks mid-stay is, line for line, what is issued at settlement.
 * The pre-2026-08-22 "ROOM INVOICE" layout (`room-invoice-template.ts`) is retained only for
 * the write-once PDFs already stored under it.
 *
 * Both share:
 *   - Idempotent write-once storage (rendered once, served forever).
 *   - InvoiceLine snapshot.
 *   - renderInputSnapshot on the Invoice row for cold re-render decades later.
 *   - `INVOICE.PDF_GENERATED` trace event with the SHA-256 checksum.
 *
 * The PROFORMA document COMPOSITION is factored into `buildProformaDocRender` so the desk's
 * inline preview (`renderInvoicePreviewHtml`, 2026-08-01) shows the exact same document
 * WITHOUT rendering a PDF, writing storage, or snapshotting InvoiceLine rows.
 */
import { paperNumber, printedProformaNumber, printedQuotationNumber, proformaNumberOf } from "../../lib/document-numbers.js";
import { paymentsStillHeld, waitingRefundTotal } from "../../lib/refund-money.js";
import { InvoiceType, Prisma, type PrismaClient } from "@prisma/client";
import { effectiveCheckOutDate } from "../../lib/stay-dates.js";
import { stayOutcomeRows, type StayInfoRow } from "../../lib/stay-outcome-words.js";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { buildStorageKey, hashSha256, readDocument, writeDocument } from "../../lib/document-storage.js";
import {
  formatMoney,
  getPreparedByName,
  loadHotelProfileForRender,
  type HotelProfileForRender,
} from "../../lib/pdf-render-context.js";
import { maxZeroSub, sumMoney, sumMoneyBy, toDecimal, ZERO, type MoneyLike } from "../../lib/money.js";
import {
  LEDGER_COMPONENTS,
  buildFolioLedgerView,
  legacyTaxOn,
  type LedgerComponentKey,
  type LedgerLineLike,
  type LedgerPaymentLike,
} from "../../lib/folio-ledger-view.js";
import { renderHtmlToPdf } from "../infrastructure/pdf-render-service.js";
import { renderLegphelInterimHtml, renderLegphelProformaHtml } from "../infrastructure/pdf-templates/legphel-proforma-template.js";
import { describeInterimPromise, type InterimFigures } from "./interim-payment-service.js";
import { mastheadFromHotelProfile, primaryContactNumber } from "../infrastructure/pdf-templates/legphel-document-shell.js";
import { formatDocDate, formatDocDateTimeLocal, formatStayLines, formatDocDateLocal } from "../infrastructure/pdf-templates/legphel-document-format.js";
import { guestDisplayName } from "../../lib/guest-display-name.js";
import { renderLegphelTaxInvoiceHtml } from "../infrastructure/pdf-templates/legphel-tax-invoice-template.js";
import { amountInWords, paymentWords, type PaperBillRow, type PaperPaymentRow } from "../infrastructure/pdf-templates/legphel-bill-parts.js";
import { computeStayCharges, resolveChargeRates, stayBreakdownFromTerms } from "../infrastructure/compute-stay-charges.js";
import {
  describeAdvancePaymentPlan,
  resolveAdvancePaymentPlan,
  readTripAdvanceCover, resolveOperatorAdvanceRequirement,
} from "./s3-payment-service.js";
import { resolveBillQuotation } from "../../lib/operative-quotation.js";
import { assignedRoomNights, roomsWithNightsLine, type NightsMode } from "../../lib/room-nights-for-entry.js";
import { billRowsOf, type BillRow } from "../../lib/bill-rows.js";
import {
  scopeForTaxInvoice,
  type AdvanceApplicationLike,
  type InvoiceScopeRow,
  type ScopedPaymentLike,
} from "../../lib/room-tax-invoices.js";
import { quotationPaperPrices } from "./quotation-pdf-service.js";
import type { TripPaperFigures } from "./trip-paper-prices.js";
import { priceRowsNote, type LegphelPriceBlock } from "../infrastructure/pdf-templates/legphel-quotation-template.js";

type QuotationTerms = {
  roomCount?: number;
  roomTypeId?: string;
  effectiveRate?: string | number;
  currency?: string;
  pricingBreakdown?: { nightlyRate?: number | string; nights?: number; roomCount?: number };
  mealPlan?: string;
  extraBeds?: string | number;
} | null;

export type InvoicePdfArtifact = {
  storageKey: string;
  checksum: string;
  bytes: Buffer;
  filename: string;
};

/** Nice filename for downloads / email attachments. */
/** A file name's number: the shared number with its version from the second one on (2026-11-07). */
function fileRefOf(inv: { documentNumber?: string | null; invoiceNumber?: string | null; id: string; versionNumber?: number | null }): string {
  return inv.documentNumber && (inv.versionNumber ?? 1) > 1 ? `${inv.documentNumber}-v${inv.versionNumber}` : proformaNumberOf(inv);
}

function filenameFor(invoiceType: InvoiceType, invoiceRef: string): string {
  const label = invoiceType === InvoiceType.PROFORMA ? "proforma" : invoiceType === InvoiceType.INTERIM ? "interim-invoice" : "tax-invoice";
  return `${invoiceRef}-${label}.pdf`;
}

/** What every tax invoice reads of the folio's other invoices (lib/room-tax-invoices.ts). */
export const INVOICE_SCOPE_SELECT = {
  id: true,
  invoiceType: true,
  state: true,
  roomId: true,
  folioLineIds: true,
  paymentIds: true,
  advanceApplicationIds: true,
} as const;

type LoadedInvoice = Prisma.InvoiceGetPayload<{
  include: {
    folio: {
      include: {
        lines: { include: { room: { select: { roomNumber: true } } } };
        payments: true;
        invoices: { select: typeof INVOICE_SCOPE_SELECT };
        advanceApplications: { include: { room: { select: { roomNumber: true } } } };
      };
    };
    room: { select: { roomNumber: true } };
    entry: {
      include: {
        guestProfile: true;
        reservation: true;
        inquiry: { include: { travelAgent: true; corporateAccount: true } };
        quotations: true;
        segments: true;
      };
    };
  };
}>;

export async function loadInvoiceForRender(prisma: PrismaClient, invoiceId: string): Promise<LoadedInvoice> {
  const inv = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      folio: {
        include: {
          lines: { include: { room: { select: { roomNumber: true } } } },
          payments: true,
          // A room's own tax invoice (2026-12-03): every tax invoice reads which lines the rooms' own carry.
          invoices: { select: INVOICE_SCOPE_SELECT },
          advanceApplications: { include: { room: { select: { roomNumber: true } } } },
        },
      },
      room: { select: { roomNumber: true } },
      entry: {
        include: {
          guestProfile: true,
          reservation: true,
          inquiry: { include: { travelAgent: true, corporateAccount: true } },
          // ALL quotations, not just ACCEPTED (fixed 2026-08-01): since the generate-vs-send
          // rule, a quote is often never formally accepted — the OPERATIVE quotation (accepted
          // → sent → draft, current segment) is the commercial basis, same as the S2→S3 gate.
          // Filtering to ACCEPTED here left `terms` null and printed a proforma with 0.00 in
          // every money row except the advance.
          quotations: { orderBy: { versionNumber: "desc" } },
          segments: { orderBy: { segmentNumber: "desc" }, take: 1 },
        },
      },
    },
  });
  if (!inv) throw new NotFoundError("Invoice");
  return inv as LoadedInvoice;
}

/** Shared derivations both branches (and the proforma preview) start from. */
function invoicePrelude(inv: LoadedInvoice) {
  // The commercial basis — the document should show the best terms on file, not blanks.
  const segmentId = inv.entry.segments?.[0]?.id ?? null;
  const quotation = resolveBillQuotation(inv.entry.quotations, segmentId);
  const terms = (quotation?.commercialTerms as QuotationTerms) ?? null;

  const checkIn = inv.entry.reservation?.frozenCheckInDate ?? inv.entry.checkInDate ?? new Date();
  // Early departure (2026-08-22): the document prints the stay as it really ended.
  const rawCheckOut = effectiveCheckOutDate(inv.entry);
  // Nights: the priced figure when the quote carries one, else the real stay length —
  // previously a missing terms value silently collapsed a 3-night stay to "1 night".
  const termNights = Number(terms?.pricingBreakdown?.nights ?? NaN);
  const dateNights = rawCheckOut
    ? Math.max(1, Math.round((rawCheckOut.getTime() - checkIn.getTime()) / 86_400_000))
    : NaN;
  // A stay that ended early (2026-11-25): the quotation's nights are the booked ones, so the
  // stay row read "Check-out 25 Nov · 3 nights" for a guest who slept one. The dates win then.
  const endedEarly = inv.entry.actualCheckOutDate != null && Number.isFinite(dateNights);
  const nights = Math.max(
    1,
    endedEarly ? dateNights : Number.isFinite(termNights) ? termNights : Number.isFinite(dateNights) ? dateNights : 1,
  );
  const checkOut = rawCheckOut ?? new Date(checkIn.getTime() + nights * 86_400_000);

  const roomCount = Math.max(
    1,
    Number(terms?.roomCount ?? terms?.pricingBreakdown?.roomCount ?? inv.entry.numberOfRooms ?? 1),
  );
  const nightlyRate = Number(terms?.pricingBreakdown?.nightlyRate ?? terms?.effectiveRate ?? 0);

  const guest = inv.entry.guestProfile;
  // With the title the desk took at Inquiry (2026-10-28).
  const guestName = guestDisplayName(guest) || "Guest";
  const adultCount = inv.entry.adultCount ?? Number(inv.entry.guestCount ?? 1) ?? 1;
  const childCount = inv.entry.childCount ?? 0;
  // "3 adults" / "2 adults, 1 child" — the reference never prints ", 0 children".
  const occupantsString =
    `${adultCount} adult${adultCount === 1 ? "" : "s"}` +
    (childCount > 0 ? `, ${childCount} child${childCount === 1 ? "" : "ren"}` : "");
  const mealPlanCode = String(terms?.mealPlan ?? "").trim();
  const mealPlanDisplay = mealPlanCode ? `${adultCount + childCount} ${mealPlanCode}` : "";
  const extraBeds = terms?.extraBeds != null && String(terms.extraBeds).trim() && String(terms.extraBeds) !== "0" ? String(terms.extraBeds) : "None";

  return { quotation, terms, nights, roomCount, nightlyRate, guest, guestName, adultCount, childCount, occupantsString, mealPlanDisplay, extraBeds, checkIn, checkOut };
}

type ProformaPrintLine = {
  date: Date;
  roomNo?: string | null;
  occupants: string;
  mealPlan: string | null;
  extraBeds: string | null;
  amount: string | number;
};

/**
 * The money taken and still to come, as the proforma states it: its paper and its email both read
 * this. The requirement is what is on the bill for this pass, else null — nothing is asked. It is
 * SEGMENT-SCOPED (2026-08-02, shared resolver): one set in a prior segment doesn't survive a
 * re-entry, so a new segment's proforma does not print the old segment's figure.
 */
async function proformaAdvanceFigures(prisma: PrismaClient, inv: LoadedInvoice, totalAmount: number) {
  // What this booking holds for itself: money in, less what went back and what is waiting to
  // (2026-11-05). It read money in alone, so a refunded advance would have stayed on the new paper.
  const allPayments = inv.folio?.payments ?? [];
  const inPayments = allPayments.filter((pay) => pay.paymentDirection === "IN");
  const gone = sumMoneyBy(allPayments.filter((pay) => pay.paymentDirection === "OUT"), "amount").add(
    inv.folio ? await waitingRefundTotal(prisma, inv.folio.id) : 0,
  );
  const stillHeld = paymentsStillHeld(inPayments, gone);
  const advanceReceived = Number(maxZeroSub(sumMoneyBy(inPayments, "amount"), gone).toFixed(2));
  const currentSegment = await prisma.segment.findFirst({
    where: { entryId: inv.entryId },
    orderBy: { segmentNumber: "desc" },
    select: { startedAt: true },
  });
  const pinnedAdvance = inv.folio ? resolveOperatorAdvanceRequirement(inv.folio, currentSegment?.startedAt ?? null) : null;
  const requiredAdvance: number | null = pinnedAdvance != null && pinnedAdvance > 0 ? Number(toDecimal(pinnedAdvance).toFixed(2)) : null;
  const basis = (inv.folio?.advanceRequiredBasis ?? null) as { mode?: string; percent?: number } | null;
  const advanceDueQualifier =
    requiredAdvance != null && basis?.mode === "PERCENT" && typeof basis.percent === "number" ? `(${basis.percent}% of quote)` : null;
  // What the trip's payment covers from another stay's bill is not due again on this one (2026-11-09).
  const coveredByTrip = Number((await readTripAdvanceCover(prisma, inv.entryId)).toFixed(2));
  const advanceDueNow = requiredAdvance == null ? 0 : Math.max(0, Number((requiredAdvance - advanceReceived - coveredByTrip).toFixed(2)));
  return {
    segmentStartedAt: currentSegment?.startedAt ?? null,
    advanceReceived,
    paymentCount: stillHeld.length,
    requiredAdvance,
    advanceDueQualifier,
    advanceDueNow,
    balanceAtCheckout: Math.max(0, Number((totalAmount - advanceReceived - advanceDueNow).toFixed(2))),
  };
}

/**
 * What the proforma's email states: the priced totals of the quotation the paper prints and the
 * paper's own advance rows (2026-11-05). It worked out rate × nights × rooms for itself, which came
 * to Nu 0 with no accepted quotation and no reservation and left out meals and extra beds with one,
 * and it named a balance but never the advance the paper asks for.
 */
export async function proformaEmailFigures(prisma: PrismaClient, invoiceId: string) {
  const inv = await loadInvoiceForRender(prisma, invoiceId);
  const p = invoicePrelude(inv);
  const breakdown = stayBreakdownFromTerms(p.terms) ?? (await computeStayCharges(prisma, p.nightlyRate, p.nights, p.roomCount));
  return { breakdown, ...(await proformaAdvanceFigures(prisma, inv, breakdown.total)) };
}

/**
 * Compose the A2 house-format proforma from the invoice's CURRENT data. Pure read — no
 * writes, no storage. Both the stored-PDF path and the desk's live preview run through
 * here, so the two can never disagree.
 *
 * Advance semantics (2026-08-01, per the A2 reference — "the hero is the advance"):
 *   - Required = what is on the bill for this pass (`Folio.advanceRequiredAmount`, flat or a
 *     percentage): the desk's, or the travel agent's or company's own.
 *   - "Advance received" row appears once the guest has paid something in.
 *   - "Advance due now" = required − received (floor 0). With nothing asked there is no such row
 *     and no due date (2026-11-05: it used to fall back to the whole stay, so a booking asked for
 *     no advance read "Advance due now" for the full amount).
 *   - "Balance at checkout" = total − received − advance due now (floor 0).
 */
/**
 * `hideRoomTypes` is the face an agency or a company receives (2026-11-13, lib/paper-room-types.ts):
 * the quotation's rows with no room type, and how many rooms on the stay's line.
 */
async function buildProformaDocRender(prisma: PrismaClient, inv: LoadedInvoice, opts?: { nightsMode?: NightsMode; hideRoomTypes?: boolean }) {
  const nightsMode: NightsMode = opts?.nightsMode ?? "SHORT";
  const hideTypes = opts?.hideRoomTypes === true;
  const hotel = await loadHotelProfileForRender(prisma);
  const p = invoicePrelude(inv);

  // Per-room composition path (Phase D, 2026-07-27). When frozenCommercialTerms carries
  // compositions, render one row per room. Falls back to legacy per-night rendering when
  // no composition (older bookings + non-composition callers).
  const compositionPerRoom = (p.terms as unknown as {
    compositionTotals?: {
      perRoom?: Array<{ roomId: string; roomNumber: string | null; total: number }>;
    };
    roomCompositions?: Array<any>;
  })?.compositionTotals?.perRoom;

  // Per-row Amount (Nu.) on Proforma is tax-INCLUSIVE — matches the Quotation convention.
  const perNightBreakdown = await computeStayCharges(prisma, p.nightlyRate, 1, p.roomCount);
  const perNightAmount = perNightBreakdown.total;
  // Full-stay breakdown for the legacy (non-composition) path — feeds the Total and the
  // Net/Service/GST decomposition, which previously printed 0.00 whenever compositionTotals
  // was absent.
  const stayCharges = await computeStayCharges(prisma, p.nightlyRate, p.nights, p.roomCount);

  const linesForTemplate: ProformaPrintLine[] = [];
  let totalAmount = 0;
  if (Array.isArray(compositionPerRoom) && compositionPerRoom.length > 0) {
    const inputsByRoomId = new Map(
      ((p.terms as any).roomCompositions ?? []).map((r: any) => [r.roomId, r]),
    );
    for (const r of compositionPerRoom) {
      const raw = inputsByRoomId.get(r.roomId) as any;
      const adults = raw?.adultCount ?? 0;
      const cnb = (raw?.cnb6To10Count ?? 0) + (raw?.cnbUnder6Count ?? 0);
      const rowOccupants = `${adults} adult${adults === 1 ? "" : "s"}${cnb > 0 ? `, ${cnb} child${cnb === 1 ? "" : "ren"}` : ""}`;
      const planParts: string[] = [];
      if (raw?.mealPlanCpCount) planParts.push(`${raw.mealPlanCpCount} CP`);
      if (raw?.mealPlanMaplCount) planParts.push(`${raw.mealPlanMaplCount} MAP+L`);
      if (raw?.mealPlanMapdCount) planParts.push(`${raw.mealPlanMapdCount} MAP+D`);
      if (raw?.mealPlanApCount) planParts.push(`${raw.mealPlanApCount} AP`);
      if (raw?.mealPlanOthersCount) planParts.push(`${raw.mealPlanOthersCount} Others`);
      const eb = raw?.extraBedCount && raw.extraBedCount > 0 ? `${raw.extraBedCount} extra bed${raw.extraBedCount === 1 ? "" : "s"}` : "None";
      linesForTemplate.push({
        date: p.checkIn,
        roomNo: r.roomNumber ?? r.roomId.slice(0, 6),
        occupants: rowOccupants,
        mealPlan: planParts.length > 0 ? planParts.join(" · ") : "EP (room only)",
        extraBeds: eb,
        amount: r.total,
      });
      totalAmount += Number(r.total);
    }
  } else {
    // Legacy per-night rendering.
    for (let i = 0; i < p.nights; i++) {
      const date = new Date(p.checkIn.getTime() + i * 86_400_000);
      linesForTemplate.push({
        date,
        occupants: p.occupantsString,
        mealPlan: p.mealPlanDisplay || null,
        extraBeds: p.extraBeds,
        amount: perNightAmount,
      });
    }
    // Decimal-safe full-stay total (was perNightAmount × nights in float).
    totalAmount = stayCharges.total;
  }

  // The stay, set out as the quotation is (2026-11-05, operator: "make proforma layout like
  // quotation"): the rows and totals of the very quotation this bill is priced on, by the code that
  // prints them there. Only a booking with no quotation at all, which has nothing priced, has one line.
  const paper = p.quotation ? await quotationPaperPrices(prisma, p.quotation.id, { nightsMode, hideRoomTypes: hideTypes }) : null;
  if (paper) totalAmount = paper.total;
  // How many rooms, on the stay's line of a paper with no room types.
  const roomsWordHere = hideTypes ? (paper?.roomsWord ?? `${p.roomCount} room${p.roomCount === 1 ? "" : "s"}`) : null;
  const prices: LegphelPriceBlock = paper?.priceBlock ?? {
    datesShown: false,
    lines: [
      {
        description: [`${p.roomCount} room${p.roomCount === 1 ? "" : "s"}`, p.occupantsString, p.mealPlanDisplay || null].filter(Boolean).join(" · "),
        qty: `${p.nights} night${p.nights === 1 ? "" : "s"}`,
        rate: formatMoney(p.nightlyRate),
        amount: formatMoney(totalAmount),
      },
    ],
    netValue: formatMoney(stayCharges.subTotal),
    serviceChargeLabel: "Service charge",
    serviceCharge: formatMoney(stayCharges.serviceCharge),
    gstLabel: "GST",
    gst: formatMoney(stayCharges.gst),
    total: formatMoney(totalAmount),
  };

  // The same figures as numbers, for a trip's paper to add up (2026-11-09).
  const priceFigures: TripPaperFigures = paper?.figures ?? {
    net: stayCharges.subTotal,
    netAfterDiscount: null,
    serviceChargeLabel: "Service charge",
    serviceCharge: stayCharges.serviceCharge,
    gstLabel: "GST",
    gst: stayCharges.gst,
    discountLabel: null,
    discountAmount: null,
    total: totalAmount,
  };

  // === Advance figures ===
  const { segmentStartedAt, advanceReceived, paymentCount, requiredAdvance, advanceDueQualifier, advanceDueNow, balanceAtCheckout } =
    await proformaAdvanceFigures(prisma, inv, totalAmount);
  const totalPayable = Number((totalAmount - advanceReceived).toFixed(2));

  // The guest's payment plan (2026-08-08, operator ruling: "select one and reflect that in the
  // PI") — segment-scoped like the requirement pin, printed only when one is recorded. The same
  // resolver feeds payment-status, so the document and the desk cannot disagree.
  const paymentPlan = inv.folio ? resolveAdvancePaymentPlan(inv.folio, segmentStartedAt) : null;
  const advancePlanLabel = describeAdvancePaymentPlan(paymentPlan, formatDocDateLocal);

  // The advance deadline — mirrors payment-status `advanceWindow.deadline`: the advance is due
  // between proforma dispatch and CHECK-IN, so the printed date is the check-in date (frozen at
  // S4 when a reservation exists). Read from the real columns, not the prelude's `checkIn` —
  // that one falls back to "today" for a dateless entry, and "Advance due by <today>" would be
  // a fabricated demand. Omitted once nothing is due (the template doc says exactly that).
  const advanceDeadline = inv.entry.reservation?.frozenCheckInDate ?? inv.entry.checkInDate ?? null;

  // The number as printed, with its version from the second one on (2026-11-07).
  const invoiceRef = printedProformaNumber(inv);
  const docDate = inv.dispatchedAt ?? inv.issuedAt ?? new Date();

  // The billed party — the reference's "To" is the agency/corporate when one books
  // ("To: Bhutan Online Booking Travel / For guest: Dr Lakshmi Menon"), else the guest.
  const billedParty =
    inv.entry.inquiry?.travelAgent?.displayName ?? inv.entry.inquiry?.corporateAccount?.displayName ?? null;

  const html = renderLegphelProformaHtml({
    masthead: mastheadFromHotelProfile(hotel),
    proformaNo: invoiceRef,
    bookingRef: inv.entryId,
    date: formatDocDateLocal(docDate),
    // "Advance due by <check-in date>" — the guest-facing validity of this document (2026-08-07,
    // operator request: the guest must see the deadline on the bill itself, like the quotation's
    // "Valid until" strip). See `advanceDeadline` above for where the date comes from.
    advanceDueBy: advanceDeadline && advanceDueNow > 0 ? formatDocDate(advanceDeadline) : null,
    validUntil: inv.validUntil ? formatDocDateTimeLocal(inv.validUntil) : null,
    to: billedParty ?? (p.guest?.email ? `${p.guestName} · ${p.guest.email}` : p.guestName),
    forGuest: p.guestName,
    stay: (() => {
      const st = formatStayLines(p.checkIn, p.checkOut, p.nights);
      return st && roomsWordHere ? { ...st, checkOut: `${st.checkOut} · ${roomsWordHere}` } : st;
    })(),
    prices,
    advancePlanLabel,
    advanceReceived: advanceReceived > 0 ? formatMoney(advanceReceived) : null,
    // "(2 payments)" once installments are in — the guest sees how many they've made so far.
    advanceReceivedQualifier: paymentCount > 1 ? `(${paymentCount} payments)` : null,
    advanceDueQualifier,
    advanceDueNow: requiredAdvance == null ? null : formatMoney(advanceDueNow),
    balanceAtCheckout: formatMoney(balanceAtCheckout),
    bank: {
      bankName: null,
      accountName: hotel.accountNumber ? `${hotel.hotelName} · ${hotel.accountNumber}` : null,
      accountsPhone: primaryContactNumber(hotel.contactNumbers) || null,
    },
    closingNote:
      (paper ? priceRowsNote(paper.rowsAreNet) : "") +
      (requiredAdvance == null
        ? `${advanceReceived > 0 ? "No further advance is asked" : "No advance is asked"} for this booking; the balance is settled at check-out. No surcharge applies ` +
          "on any payment mode. A confirmation voucher follows. Cancellation terms as disclosed for this booking."
        : "No surcharge applies on any payment mode. The booking confirms on receipt of the advance; " +
          "a confirmation voucher follows. Cancellation terms as disclosed for this booking."),
    tariffVersion: "T1.0",
  });

  return {
    html,
    linesForTemplate,
    perNightAmount,
    totalAmount,
    prices,
    priceFigures,
    rowsAreNet: paper?.rowsAreNet ?? true,
    advanceReceived,
    paymentCount,
    requiredAdvance,
    advanceDueQualifier,
    advanceDueNow,
    balanceAtCheckout,
    advancePlanLabel,
    advanceDeadline,
    totalPayable,
    invoiceRef,
    hotel,
    prelude: p,
    roomsWord: roomsWordHere,
  };
}

/**
 * A proforma's own rows and figures, exactly as its paper prints them — read by the trip's proforma
 * (2026-11-07), which sets each stay out as that stay's own proforma does and adds them up.
 */
export async function proformaPaperFigures(prisma: PrismaClient, invoiceId: string, opts?: { nightsMode?: NightsMode; hideRoomTypes?: boolean }) {
  const inv = await loadInvoiceForRender(prisma, invoiceId);
  if (inv.invoiceType !== "PROFORMA") throw new ValidationError("Not a proforma");
  const r = await buildProformaDocRender(prisma, inv, opts);
  return {
    invoiceRef: r.invoiceRef,
    prices: r.prices,
    priceFigures: r.priceFigures,
    rowsAreNet: r.rowsAreNet,
    total: r.totalAmount,
    advanceReceived: r.advanceReceived,
    paymentCount: r.paymentCount,
    requiredAdvance: r.requiredAdvance,
    advanceDueQualifier: r.advanceDueQualifier,
    advanceDueNow: r.advanceDueNow,
    balanceAtCheckout: r.balanceAtCheckout,
    advancePlanLabel: r.advancePlanLabel,
    advanceDeadline: r.advanceDeadline,
    validUntil: inv.validUntil ?? null,
    guestName: r.prelude.guestName,
    roomsWord: r.roomsWord,
  };
}

/**
 * INTERIM invoice document (2026-08-21) — printed from the FIGURES the interim request froze
 * when the ask was made (the request row carries them), so the bill the guest answers is the
 * bill the money is recorded against, whatever the ledger does meanwhile.
 */
export async function buildInterimDocRender(prisma: PrismaClient, inv: LoadedInvoice) {
  const hotel = await loadHotelProfileForRender(prisma);
  const req = await prisma.interimPaymentRequest.findUnique({
    where: { invoiceId: inv.id },
    include: { stayExtensionRequest: { select: { holdExpiresAt: true, state: true } } },
  });
  if (!req) throw new ValidationError("This interim invoice has no interim payment request behind it");
  const f = (req.figures ?? null) as InterimFigures | null;
  if (!f) throw new ValidationError("This interim invoice carries no figures");
  const p = invoicePrelude(inv);
  const invoiceRef = inv.invoiceNumber ?? inv.id;
  const docDate = inv.dispatchedAt ?? inv.issuedAt ?? new Date();
  const billedParty =
    inv.entry.inquiry?.travelAgent?.displayName ?? inv.entry.inquiry?.corporateAccount?.displayName ?? null;
  const checkIn = f.checkIn ? new Date(`${f.checkIn}T00:00:00.000Z`) : p.checkIn;
  const checkOut = f.checkOut ? new Date(`${f.checkOut}T00:00:00.000Z`) : p.checkOut;
  const inPayments = (inv.folio?.payments ?? []).filter((x) => x.paymentDirection === "IN");
  const ext = req.stayExtensionRequest;
  // The guest's promise, when recorded, replaces the plain due-by on the document.
  const promiseLine = describeInterimPromise(req, formatDocDateLocal);
  const html = renderLegphelInterimHtml({
    masthead: mastheadFromHotelProfile(hotel),
    invoiceNo: invoiceRef,
    bookingRef: inv.entryId,
    date: formatDocDateLocal(docDate),
    kind: req.kind,
    to: billedParty ?? (p.guest?.email ? `${p.guestName} · ${p.guest.email}` : p.guestName),
    forGuest: p.guestName,
    stay: formatStayLines(checkIn, checkOut, f.nightsTotal),
    nightsLine: `${f.nightsSlept} slept · ${f.nightsToCome} to come`,
    projectedRoomTotal: formatMoney(f.projectedRoomTotal),
    otherChargesSoFar: formatMoney(f.otherChargesSoFar),
    projectedTotal: formatMoney(f.projectedTotal),
    receivedSoFar: formatMoney(f.receivedSoFar),
    receivedQualifier: inPayments.length > 1 ? `(${inPayments.length} payments)` : null,
    askLabel: f.askLabel ?? "interim payment",
    dueNow: formatMoney(f.dueNow ?? 0),
    balanceAtCheckout: formatMoney(f.balanceAtCheckout ?? 0),
    dueBy: promiseLine ? null : req.dueBy ? formatDocDateLocal(req.dueBy) : null,
    paymentPromise: promiseLine,
    holdUntil: ext && (ext.state === "REQUESTED" || ext.state === "BILLED") ? formatDocDateLocal(ext.holdExpiresAt) : null,
    bank: {
      bankName: null,
      accountName: hotel.accountNumber ? `${hotel.hotelName} · ${hotel.accountNumber}` : null,
      accountsPhone: primaryContactNumber(hotel.contactNumbers) || null,
    },
    closingNote:
      req.kind === "EXTENSION"
        ? "The extra nights are reserved for you once this payment is received; the extension is confirmed by a re-issued voucher. No surcharge applies on any payment mode. The final tax invoice is issued at checkout."
        : "An interim statement for a continuing stay. No surcharge applies on any payment mode. The final tax invoice is issued at checkout and nets every payment received.",
    tariffVersion: "T1.0",
  });
  return { html, invoiceRef, hotel, figures: f, kind: req.kind, prelude: p };
}

/**
 * Desk inline preview (2026-08-01): the proforma document as HTML, composed fresh from the
 * invoice's CURRENT data (folio payments, advance requirement, accepted quote terms). No PDF
 * render, no storage write, no InvoiceLine snapshot, no trace — a pure read. The stored PDF
 * (when later rendered) runs the same composition.
 */
export async function renderInvoicePreviewHtml(
  prisma: PrismaClient,
  invoiceId: string,
  opts?: { nightsMode?: NightsMode; hideRoomTypes?: boolean },
): Promise<{ html: string; invoiceRef: string }> {
  const inv = await loadInvoiceForRender(prisma, invoiceId);
  if (inv.invoiceType === InvoiceType.INTERIM) {
    const m = await buildInterimDocRender(prisma, inv);
    return { html: m.html, invoiceRef: m.invoiceRef };
  }
  if (inv.invoiceType !== InvoiceType.PROFORMA) {
    throw new ValidationError("This paper has no preview here — open its PDF");
  }
  const m = await buildProformaDocRender(prisma, inv, opts);
  return { html: m.html, invoiceRef: m.invoiceRef };
}

/**
 * The proforma with every night named, as a PDF rendered fresh and never stored (2026-10-30): the
 * stored artifact writes runs short, and is the record of what was billed.
 */
export async function renderProformaPdfFace(
  prisma: PrismaClient,
  invoiceId: string,
  face: { nightsMode: NightsMode; hideRoomTypes?: boolean },
): Promise<{ bytes: Buffer; filename: string }> {
  const inv = await loadInvoiceForRender(prisma, invoiceId);
  if (inv.invoiceType !== InvoiceType.PROFORMA) throw new ValidationError("Only a proforma has another face");
  const m = await buildProformaDocRender(prisma, inv, face);
  const base = filenameFor(inv.invoiceType, fileRefOf(inv)).replace(/\.pdf$/, "");
  return { bytes: await renderHtmlToPdf(m.html, { fitToPage: true }), filename: `${base}${face.nightsMode === "EACH" ? "-each-night" : ""}.pdf` };
}

/**
 * Freeze every live, never-rendered proforma for an entry by rendering its PDF NOW —
 * called just BEFORE something supersedes them (advance-requirement change, re-entry).
 *
 * Why (2026-08-02, operator ruling): a superseded proforma without a stored artifact can
 * only be shown by RECOMPOSING from current data, so every later requirement change
 * rewrote what old versions displayed. Rendering the artifact at supersession time freezes
 * the figures that were actually on the table when that version was live; the desk's
 * frozen-PDF view then serves it unchanged forever (write-once storage).
 *
 * Best-effort per invoice: a render failure falls back to the existing caveat-labelled
 * reconstruction rather than blocking the operation that triggered the supersession.
 */
export async function freezeUnrenderedProformasForEntry(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
): Promise<void> {
  const live = await prisma.invoice.findMany({
    where: {
      entryId,
      invoiceType: InvoiceType.PROFORMA,
      state: { not: "SUPERSEDED" },
      pdfStorageKey: null,
    },
    select: { id: true },
  });
  for (const inv of live) {
    try {
      await generateOrLoadInvoicePdf(prisma, inv.id, actorId);
    } catch {
      /* degrade to the caveat-labelled reconstruction for this one */
    }
  }
}

/**
 * What `buildFinalInvoiceFigures` reads (2026-08-22): the invoice's bucket and its folio's lines +
 * payments. Structural, so the in-stay DRAFT tax invoice — which has no Invoice row — can be
 * built from the folio alone (`{ billingModel: null, folio }`).
 */
export type FinalInvoiceFiguresSource = {
  billingModel: string | null;
  /** A room's own tax invoice (2026-12-03): the room, and the lines, payments and advance it carries. */
  id?: string;
  roomId?: string | null;
  folioLineIds?: string[];
  paymentIds?: string[];
  advanceApplicationIds?: string[];
  folio: {
    billingModel: string | null;
    lines: LedgerLineLike[];
    payments: ScopedPaymentLike[];
    /** The folio's invoices — a tax invoice leaves out what the rooms' own invoices carry. */
    invoices?: InvoiceScopeRow[] | null;
    advanceApplications?: AdvanceApplicationLike[] | null;
  } | null;
};

export type FinalInvoiceComponent = {
  key: LedgerComponentKey;
  label: string;
  base: number;
  serviceCharge: number;
  gst: number;
  /** All-in (base + SC + GST). */
  total: number;
  chargeCount: number;
  roomNights: number;
  roomNumbers: string[];
  descriptions: string[];
};

/** The FINAL / Tax Invoice figures, all read from the ledger. */
export type FinalInvoiceFigures = {
  roomLines: Array<{
    particular: string;
    roomNo: string;
    nights: number;
    rate: number;
    amount: number;
    folioLineId: string | null;
  }>;
  /** Σ charge lines (net) — room, F&B, service, other, credit notes. */
  subtotal: number;
  discountAmount: number;
  /** Σ service-charge companion lines on the ledger (+ render-time SC for legacy room lines). */
  serviceCharge: number;
  /** Σ GST companion lines on the ledger (+ render-time GST for legacy room lines). */
  gstAmount: number;
  /** = the folio's billed-so-far for the covered lines. */
  totalBeforeAdvance: number;
  /** Payments IN − OUT covered by this invoice (advance + settlement, net of refunds). */
  advanceAmount: number;
  focAmount: number;
  /** = totalBeforeAdvance − advanceAmount, i.e. the folio's outstanding balance for the covered lines. */
  totalPayable: number;
  /** Per-component all-in buckets (2026-08-22) — the Master Bill's rollup rows and the tax
   *  invoice's category-level lines. Only components with at least one charge line. */
  components: FinalInvoiceComponent[];
  /** The downward ladder, additive from the ledger: net → service → taxable → GST → total. */
  ladder: { net: number; serviceCharge: number; taxable: number; gst: number; total: number };
  /** The payment records the figures net (bucket-filtered), oldest first. */
  payments: Array<{
    id: string;
    amount: number;
    direction: string;
    method: string | null;
    receivedAt: Date | null;
    bankName: string | null;
    journalNumber: string | null;
    reference: string | null;
    /** Money moved to or from another stay of the same trip. */
    tripMove: boolean;
  }>;
  /**
   * The charges as the bills set them out (2026-11-25): a room’s nights at one figure on one row,
   * every other charge on its own (lib/bill-rows.ts, shared with the bill page). Net of service charge
   * and GST; they add up to `ladder.net` exactly.
   */
  rows: BillRow[];
  /** The booking's own invoice on a bill where rooms have their own (2026-12-03): money held for the
   *  booking past its own charges is advance not yet put against a room, not a refund. */
  besideRoomInvoices?: boolean;
};

/**
 * Compose the FINAL invoice's money figures from the loaded invoice + folio. PURE — no I/O,
 * no rounding drift between callers: `generateOrLoadInvoicePdf` renders exactly these, and
 * the S8/S9 final-invoice email (s9-service) prints exactly these.
 */
export function buildFinalInvoiceFigures(
  inv: FinalInvoiceFiguresSource,
  opts: { gstRate: number; svcRate: number; nights: number; nightlyRate: number; nightsMode?: NightsMode },
): FinalInvoiceFigures {
  const { gstRate, svcRate, nights, nightlyRate } = opts;
  // Which folio lines this invoice covers (2026-08-18 — the invoice is a VIEW OF THE LEDGER):
  //   - Split-billing filter: only lines whose billingModel matches this invoice's bucket.
  //     For legacy whole-folio invoices (invoice.billingModel = null) every line passes.
  //     NULL-billingModel lines (pre-Phase-1 backfill data) roll up to the folio's primary
  //     model, matching the ledger's rule in `computeOutstandingForBillingModel`.
  //   - NO line-type filter. Every charge line prints, the tax rows are the ledger's own SC/GST
  //     companion lines, and the invoice total equals the folio's billed-so-far to the paisa.
  // Since 2026-08-22 that reading is the shared ledger view (lib/folio-ledger-view.ts) — the
  // Master Bill and the Interim Folio Statement read the identical view, so the three documents
  // cannot disagree about a single line.
  // A room's own tax invoice carries exactly what it was issued with; every other tax invoice
  // carries what no room's own invoice in force carries (2026-12-03, lib/room-tax-invoices.ts).
  const scoped = inv.folio ? scopeForTaxInvoice(inv, inv.folio) : null;
  const isBucketScoped = !!inv.billingModel && !scoped?.isRoomInvoice;
  const view = buildFolioLedgerView({
    lines: scoped?.lines ?? [],
    payments: scoped?.payments ?? [],
    invoiceBucket: scoped?.isRoomInvoice ? null : (inv.billingModel ?? null),
    primaryModel: inv.folio?.billingModel ?? null,
    gstRate,
    svcRate,
  });

  type RoomLineDisplay = FinalInvoiceFigures["roomLines"][number];
  const roomLines: RoomLineDisplay[] = view.charges.map(({ line, isRoom }) => {
    // Particular label = "Room" for room lines (legacy visual), otherwise the folio line's
    // description so F&B / SERVICE / OTHER lines self-identify. A correction line's
    // description carries the corrected line's UUID ("Correction for <id>: reason") — print
    // it as "Correction: reason"; the snapshot keeps the folioLineId for the trail.
    const particular = isRoom ? "Room" : line.description.replace(/^Correction for \S+: /, "Correction: ");
    // Room number from the line's own room attribution; older lines fall back to the
    // "· Room 302" suffix of the audit description.
    const roomNo = line.room?.roomNumber ?? (line.description.match(/(?:^|[·\s])Room\s+([A-Za-z0-9-]+)\s*$/)?.[1] ?? "").trim();
    const amount = Number(toDecimal(line.amount).toFixed(2));
    return { particular, roomNo, nights: 1, rate: amount, amount, folioLineId: line.id };
  });

  // Legacy room lines with no tax on the ledger (audited before 2026-08-18, imported rows) have
  // their SC/GST computed at render — aggregated and rounded once (the view's rule).
  let legacyServiceCharge = view.legacyServiceCharge;
  let legacyGst = view.legacyGst;
  let synthesised = false;
  // Never made up for a bill whose charges are on the rooms' own tax invoices.
  if (view.charges.length === 0 && !isBucketScoped && !scoped?.hasRoomInvoices) {
    // Legacy synthesise-from-quote fallback (only for whole-folio invoices with no charges yet
    // — a pre-checkout preview). Nothing on the ledger, so the room tax is computed at render.
    synthesised = true;
    let net = ZERO;
    for (let i = 0; i < nights; i++) {
      roomLines.push({ particular: "Room", roomNo: "", nights: 1, rate: nightlyRate, amount: nightlyRate, folioLineId: null });
      net = net.add(toDecimal(nightlyRate));
    }
    const t = legacyTaxOn(net, svcRate, gstRate);
    legacyServiceCharge = t.serviceCharge;
    legacyGst = t.gst;
  }

  const subtotal = Number(sumMoney(roomLines.map((l) => l.amount)).toFixed(2));
  const discountAmount = 0;
  const scLedger = sumMoney(view.companions.filter((c) => c.kind === "SERVICE_CHARGE").map((c) => c.line.amount));
  const gstLedger = sumMoney(view.companions.filter((c) => c.kind === "GST").map((c) => c.line.amount));
  const serviceCharge = Number(scLedger.add(legacyServiceCharge).toFixed(2));
  const gstAmount = Number(gstLedger.add(legacyGst).toFixed(2));
  const totalBeforeAdvance = Number((subtotal - discountAmount + serviceCharge + gstAmount).toFixed(2));

  // Payment attribution — everything the guest has paid so far (advance + settlement), net of
  // refunds, so "Total payable" is the folio's own outstanding balance. Bucket-filtered by the
  // view (NULL-model payments roll up to the primary bucket, mirroring the ledger).
  const advanceAmount = Number(view.payments.net.toFixed(2));
  const focAmount = 0;
  const totalPayable = Number((totalBeforeAdvance - advanceAmount - focAmount).toFixed(2));

  const n2 = (d: { toFixed(n: number): string }) => Number(d.toFixed(2));
  const components: FinalInvoiceComponent[] = synthesised
    ? [
        {
          key: "ROOM",
          label: "Room",
          base: subtotal,
          serviceCharge,
          gst: gstAmount,
          total: totalBeforeAdvance,
          chargeCount: roomLines.length,
          roomNights: nights,
          roomNumbers: [],
          descriptions: [],
        },
      ]
    : LEDGER_COMPONENTS.map(({ key }) => {
        const b = view.components[key];
        return {
          key,
          label: b.label,
          base: n2(b.base),
          serviceCharge: n2(b.serviceCharge),
          gst: n2(b.gst),
          total: n2(b.total),
          chargeCount: b.chargeCount,
          roomNights: b.roomNights,
          roomNumbers: b.roomNumbers,
          descriptions: b.descriptions,
        };
      }).filter((c) => c.chargeCount > 0);

  return {
    roomLines,
    subtotal,
    discountAmount,
    serviceCharge,
    gstAmount,
    totalBeforeAdvance,
    advanceAmount,
    focAmount,
    totalPayable,
    components,
    ladder: {
      net: subtotal,
      serviceCharge,
      taxable: Number((subtotal + serviceCharge).toFixed(2)),
      gst: gstAmount,
      total: totalBeforeAdvance,
    },
    payments: [...view.payments.records]
      .sort((a, b) => (a.receivedAt ?? a.createdAt).getTime() - (b.receivedAt ?? b.createdAt).getTime())
      .map((p) => ({
        id: p.id,
        amount: Number(toDecimal(p.amount).toFixed(2)),
        direction: p.paymentDirection,
        method: p.paymentMethod ?? null,
        receivedAt: p.receivedAt ?? p.createdAt ?? null,
        bankName: p.bankName ?? null,
        journalNumber: p.journalNumber ?? null,
        reference: p.paymentVerificationRef ?? null,
        tripMove: !!p.tripTransferRef,
      })),
    besideRoomInvoices: !!scoped?.hasRoomInvoices && !scoped.isRoomInvoice,
    rows: synthesised
      ? [
          {
            key: "stay",
            when: "",
            place: null,
            description: "Room charge",
            qty: nights,
            rate: nightlyRate,
            amount: subtotal,
            repeats: true,
          },
        ]
      : billRowsOf(view.charges, opts.nightsMode ?? "SHORT"),
  };
}

// =============================================================================================
// B1 · Tax Invoice composition (2026-08-22) — shared by the issued FINAL invoice's PDF and the
// in-stay DRAFT the desk previews at S7/S8. One composition, two states: DRAFT (no serial,
// watermark, loud "not issued" strip) and ISSUED ("original" in the footline).
// =============================================================================================

export type TaxInvoiceParties = {
  billedTo: string;
  forGuest: string | null;
  customerTpn: string | null;
  yourRef: string | null;
};

/**
 * Who the tax invoice is billed to — the corporate preset (D-13) when a corporate account books
 * (its TPN + the client's own reference), the agency when an agent books (guest named beneath),
 * else the guest. Shared by the issued document and the draft so the two name the same payer.
 */
export function taxInvoicePartiesFromEntry(entry: {
  guestProfile: { title?: string | null; firstName: string | null; lastName: string | null } | null;
  contactPersonName: string | null;
  inquiry: {
    travelAgent: { displayName: string } | null;
    corporateAccount: { displayName: string; gstNumber: string | null } | null;
    corporateClientRef: string | null;
  } | null;
}): TaxInvoiceParties {
  const guestName =
    guestDisplayName(entry.guestProfile) ||
    entry.contactPersonName?.trim() ||
    "Guest";
  const corporate = entry.inquiry?.corporateAccount ?? null;
  const agent = entry.inquiry?.travelAgent ?? null;
  if (corporate) {
    return {
      billedTo: corporate.displayName,
      forGuest: guestName,
      customerTpn: corporate.gstNumber?.trim() || null,
      yourRef: entry.inquiry?.corporateClientRef?.trim() || null,
    };
  }
  if (agent) return { billedTo: agent.displayName, forGuest: guestName, customerTpn: null, yourRef: null };
  return { billedTo: guestName, forGuest: null, customerTpn: null, yourRef: null };
}

export type TaxInvoiceRenderInput = {
  hotel: HotelProfileForRender;
  figures: FinalInvoiceFigures;
  parties: TaxInvoiceParties;
  bookingRef: string;
  /** The folio the invoice reads (2026-11-25) — printed in the invoice block. */
  folioId?: string | null;
  /** "12 adults" / "2 adults · 1 child". */
  guests?: string | null;
  stay: { checkIn: Date | null; checkOut: Date | null; nights: number | null };
  /** How a stay that ended early ended (2026-11-25): rows printed after Check-in in place of the
   *  plain Check-out — checked out, booked to, nights stayed, the fee. `lib/stay-outcome-words`. */
  stayOutcome?: StayInfoRow[] | null;
  /** Room numbers to print (falls back to the ledger's attribution when empty). */
  roomNumbers?: string[];
  /** Superseded on the face by the lines table (each room's nights are on its row); kept for callers. */
  roomsLine?: string | null;
  /** The issued original's reference + date. Null renders the DRAFT. */
  issued: { invoiceRef: string; issuedAt: Date; issuedBy?: string | null; replaces?: string | null } | null;
  /** The instant the figures were read — the draft's "Position as at". */
  asAt: Date;
  /** Configured rates — used for the labels only when the ledger carries no tax to derive them from. */
  gstRate: number;
  svcRate: number;
  copy?: boolean;
  currency?: string;
  /** A room's own tax invoice (2026-12-03): its room, what it carries on a party's booking, and
   *  whether the room's charges are still posting (money paid ahead reads as paid ahead, not a refund). */
  roomInvoice?: { roomNumber: string; shareWords: string | null; stillPosting: boolean } | null;
};

/** "Only what the guest pays" — printed on a room's invoice when an agency or a company booked. */
export function roomShareWords(share: string | null | undefined, partyBooked: boolean): string | null {
  if (!partyBooked) return null;
  return share === "GUEST" ? "What the guest pays for this room" : "Everything charged to this room";
}

/**
 * "10" / "5" / "12.5" — the rate a ledger actually charged, read off its own figures so an old
 * folio is labelled with the rate it was taxed at, never today's. Σ companions ÷ Σ net drifts a
 * few hundredths from the true rate through per-line 2dp rounding ("10.02%"), so the derived
 * figure snaps to the configured rate when it is within rounding of it; a genuinely different
 * rate (a folio taxed while GST was 0, a rate change mid-history) prints as itself, 1dp.
 */
export function ratePercentLabel(part: number, base: number, fallbackRate: number): string {
  const configured = fallbackRate * 100;
  if (!(base > 0)) return String(Math.round(configured * 100) / 100);
  const pct = (part / base) * 100;
  if (!Number.isFinite(pct)) return String(Math.round(configured * 100) / 100);
  if (Math.abs(pct - configured) < 0.3) return String(Math.round(configured * 100) / 100);
  return String(Math.round(pct * 10) / 10);
}

// ---------------------------------------------------------------------------------------------
// What the three folio bills print, from the ledger's own figures (2026-11-25). The Master Bill,
// the Tentative invoice and the Tax Invoice share these so they set a stay out the same way.
// ---------------------------------------------------------------------------------------------

const placeWords = (place: string | null) => (!place ? null : /^\d/.test(place) ? `Room ${place}` : place);

/** The charges, one row each, a room's nights on one row — every figure the server's. */
export function paperBillRows(f: FinalInvoiceFigures): PaperBillRow[] {
  return f.rows.map((r) => {
    const where = placeWords(r.place);
    return {
      when: r.when,
      description: where ? `${r.description} · ${where}` : r.description,
      qty: r.repeats ? `${r.qty} night${r.qty === 1 ? "" : "s"}` : "",
      rate: r.repeats ? formatMoney(r.rate) : "",
      amount: formatMoney(r.amount),
      negative: r.amount < 0,
    };
  });
}

/** The payments as rows: received money minus, money returned plus, each with how it came. */
export function paperPaymentRows(f: FinalInvoiceFigures, writeOffs: ReadonlyArray<{ id: string; writtenOffAmount: MoneyLike; createdAt: Date }> = []): PaperPaymentRow[] {
  const rows: PaperPaymentRow[] = f.payments.map((p) => {
    const w = paymentWords(p);
    return {
      when: formatDocDateLocal(p.receivedAt),
      receipt: p.id || "—",
      how: w.how,
      detail: w.detail,
      amount: `${p.direction === "OUT" ? "+" : "−"}${formatMoney(p.amount)}`,
    };
  });
  for (const w of writeOffs) {
    rows.push({ when: formatDocDateLocal(w.createdAt), receipt: w.id, how: "Written off", detail: null, amount: `−${formatMoney(toDecimal(w.writtenOffAmount).toFixed(2))}` });
  }
  return rows;
}

/** "12 adults" / "2 adults · 1 child" — null when the booking says nothing. */
export function guestsWords(e: { adultCount?: number | null; childCount?: number | null; guestCount?: number | null }): string | null {
  const adults = e.adultCount ?? null;
  const children = e.childCount ?? 0;
  if (adults == null) return e.guestCount ? `${e.guestCount} guest${e.guestCount === 1 ? "" : "s"}` : null;
  const a = `${adults} adult${adults === 1 ? "" : "s"}`;
  return children > 0 ? `${a} · ${children} ${children === 1 ? "child" : "children"}` : a;
}

/** "202, 307, 503 · 3 rooms" — the rooms in number order. */
export function roomsWords(rooms: readonly string[]): string | null {
  if (rooms.length === 0) return null;
  // An apartment is one place (2026-11-27): "Apartment 505 (Rooms 5051 + 5052)".
  if (rooms.every((r) => r.startsWith("Apartment "))) {
    return rooms.length === 1 ? rooms[0]! : `${rooms.join(" · ")} · ${rooms.length} apartments`;
  }
  const sorted = [...rooms].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return rooms.length === 1 ? sorted[0]! : `${sorted.join(", ")} · ${rooms.length} rooms`;
}

export function composeTaxInvoiceHtml(input: TaxInvoiceRenderInput): string {
  const { figures: f, hotel } = input;
  const currency = input.currency ?? "BTN";
  const draft = input.issued == null;
  const roomNumbers =
    input.roomNumbers && input.roomNumbers.length > 0
      ? input.roomNumbers
      : (f.components.find((c) => c.key === "ROOM")?.roomNumbers ?? []);
  const scPct = ratePercentLabel(f.ladder.serviceCharge, f.ladder.net, input.svcRate);
  const gstPct = ratePercentLabel(f.ladder.gst, f.ladder.taxable, input.gstRate);

  const balance = f.totalPayable;
  // A negative figure on the ISSUED original is money to return; on an in-stay DRAFT it is the
  // guest paid ahead of nights the audit has not posted yet (an interim or extension payment),
  // which is not a refund and must not read as one.
  const balanceLabel =
    balance > 0
      ? "Balance due · Nu."
      : balance < 0
        ? f.besideRoomInvoices
          ? "Paid on the booking beyond this invoice · Nu."
          : draft || input.roomInvoice?.stillPosting
          ? "Paid ahead of charges still to post · Nu."
          : "Refund due to guest · Nu."
        : "Balance due · Nu.";
  const reference = input.issued?.invoiceRef ?? input.bookingRef;
  const stay = input.stay.checkIn && input.stay.checkOut ? formatStayLines(input.stay.checkIn, input.stay.checkOut, input.stay.nights) : null;
  const total = formatMoney(f.ladder.total);

  return renderLegphelTaxInvoiceHtml({
    masthead: mastheadFromHotelProfile(hotel),
    invoiceNo: input.issued?.invoiceRef ?? null,
    draft,
    draftStrip: draft ? `Draft — not issued · indicative position as at ${formatDocDateTimeLocal(input.asAt)}` : null,
    bookingRef: input.bookingRef,
    billedTo: {
      heading: "Billed to",
      rows: [
        { k: "Name", v: input.parties.billedTo, strong: true },
        input.parties.customerTpn ? { k: "Customer TPN", v: input.parties.customerTpn, mono: true } : null,
        input.parties.yourRef ? { k: "Your ref", v: input.parties.yourRef } : null,
        input.parties.forGuest ? { k: "For guest", v: input.parties.forGuest } : null,
        input.guests ? { k: "Guests", v: input.guests } : null,
      ],
    },
    invoice: {
      heading: "Invoice",
      rows: [
        { k: "Invoice no", v: input.issued?.invoiceRef ?? "Allocated at issue", strong: !!input.issued, mono: !!input.issued },
        // A tax invoice issued after a charge was corrected on a settled bill (2026-11-26) names the one it replaces.
        input.issued?.replaces ? { k: "Replaces", v: input.issued.replaces, mono: true } : null,
        draft ? { k: "Position as at", v: formatDocDateTimeLocal(input.asAt) } : { k: "Date of issue", v: formatDocDateLocal(input.issued!.issuedAt) },
        { k: "Booking", v: input.bookingRef, red: true },
        input.folioId ? { k: "Folio", v: input.folioId, mono: true } : null,
        input.roomInvoice ? { k: "Room", v: `${input.roomInvoice.roomNumber} · its own invoice`, strong: true } : null,
        input.roomInvoice?.shareWords ? { k: "Covers", v: input.roomInvoice.shareWords } : null,
        stay ? { k: "Check-in", v: stay.checkIn, strong: true } : null,
        ...(input.stayOutcome?.length ? input.stayOutcome : [stay ? { k: "Check-out", v: stay.checkOut } : null]),
        input.issued?.issuedBy ? { k: "Issued by", v: input.issued.issuedBy } : null,
      ],
    },
    rooms: roomsWords(roomNumbers),
    lines: paperBillRows(f),
    netValue: formatMoney(f.ladder.net),
    serviceChargeLabel: `Service charge ${scPct}%`,
    serviceCharge: formatMoney(f.ladder.serviceCharge),
    taxableValue: formatMoney(f.ladder.taxable),
    gstLabel: `GST @ ${gstPct}%`,
    gst: formatMoney(f.ladder.gst),
    total,
    totalInWords: amountInWords(f.ladder.total.toFixed(2), currency),
    byKind: f.components.map((c) => ({ label: c.key === "ROOM" ? `Accommodation · ${c.roomNights} room-night${c.roomNights === 1 ? "" : "s"}` : c.label, amount: formatMoney(c.total) })),
    payments: paperPaymentRows(f),
    balanceLabel,
    balanceDue: formatMoney(Math.abs(balance)),
    owed: balance > 0,
    gstSentence: `GST of Nu. ${formatMoney(f.ladder.gst)} is included in the total consideration of Nu. ${total}.`,
    bank:
      balance > 0
        ? {
            bankName: null,
            accountName: hotel.accountNumber ? `${hotel.hotelName} · ${hotel.accountNumber}` : null,
            reference,
            accountsPhone: primaryContactNumber(hotel.contactNumbers) || null,
          }
        : null,
    closingNote: draft
      ? input.roomInvoice
        ? `Draft for checking the particulars before issue — Room ${input.roomInvoice.roomNumber}'s tax invoice gets its number when it is issued.`
        : "Draft for checking the particulars before issue — the tax invoice is issued at checkout settlement and carries its serial from then. Not a demand for payment: the tentative invoice is the in-stay handout."
      : "Line amounts are before service charge and GST, which are added beneath them. Please raise any discrepancy within 7 days. No surcharge applies on any payment mode; remitter bears transfer charges — the full invoice value must be received.",
    tariffVersion: "T1.0",
    pageLabel: draft ? "draft" : input.copy ? "COPY" : "original",
    copy: input.copy,
  });
}

/**
 * What a room's own tax invoice prints about itself (2026-12-03): the name the desk made it out to,
 * the room, the guests in it and the room's own nights — kept on the invoice at issue
 * (`metadata.roomFace`), so the paper says what the desk saw when it was issued.
 */
export type RoomInvoiceFaceMeta = {
  roomNumber: string;
  guests: string | null;
  checkIn: string | null;
  checkOut: string | null;
  partyBooked: boolean;
  stillPosting: boolean;
};

function roomInvoiceFace(inv: LoadedInvoice) {
  const meta = ((inv.metadata ?? {}) as { roomFace?: RoomInvoiceFaceMeta }).roomFace ?? null;
  const roomNumber = meta?.roomNumber ?? inv.room?.roomNumber ?? "";
  const checkIn = meta?.checkIn ? new Date(meta.checkIn) : null;
  const checkOut = meta?.checkOut ? new Date(meta.checkOut) : null;
  return {
    roomNumber,
    guests: meta?.guests ?? null,
    parties: { billedTo: inv.billToName?.trim() || "Guest", forGuest: null, customerTpn: null, yourRef: null } satisfies TaxInvoiceParties,
    stay:
      checkIn && checkOut
        ? { checkIn, checkOut, nights: Math.max(0, Math.round((checkOut.getTime() - checkIn.getTime()) / 86_400_000)) }
        : null,
    face: { roomNumber, shareWords: roomShareWords(inv.roomShare, meta?.partyBooked ?? false), stillPosting: meta?.stillPosting ?? false },
  };
}

export async function generateOrLoadInvoicePdf(
  prisma: PrismaClient,
  invoiceId: string,
  actorId: string,
): Promise<InvoicePdfArtifact> {
  const inv = await loadInvoiceForRender(prisma, invoiceId);

  // Idempotency — write-once means the stored file wins.
  if (inv.pdfStorageKey && inv.pdfChecksum) {
    const bytes = await readDocument(inv.pdfStorageKey);
    return {
      storageKey: inv.pdfStorageKey,
      checksum: inv.pdfChecksum,
      bytes,
      filename: filenameFor(inv.invoiceType, fileRefOf(inv)),
    };
  }

  // The number shared by a proforma's versions; each stored file adds its own version.
  const invoiceRef = proformaNumberOf(inv);
  const now = new Date();

  // ================================================================
  // INTERIM branch (2026-08-21) — the figures frozen on the request.
  // ================================================================
  if (inv.invoiceType === InvoiceType.INTERIM) {
    const m = await buildInterimDocRender(prisma, inv);
    const bytes = await renderHtmlToPdf(m.html, { fitToPage: true });
    const checksum = hashSha256(bytes);
    const storageKey = buildStorageKey("interim-invoice", `${invoiceRef}-v${inv.versionNumber}`, now);
    await writeDocument(storageKey, bytes);
    await prisma.$transaction(async (tx) => {
      await tx.invoice.update({
        where: { id: inv.id },
        data: {
          pdfStorageKey: storageKey,
          pdfChecksum: checksum,
          pdfChecksumAlgo: "SHA-256",
          pdfRenderedAt: now,
          pdfRenderedBy: actorId,
          renderInputSnapshot: {
            documentTitle: m.kind === "EXTENSION" ? "INTERIM INVOICE — STAY EXTENSION" : "INTERIM INVOICE",
            invoiceRef,
            versionNumber: inv.versionNumber,
            kind: m.kind,
            figures: m.figures,
            primaryGuestName: m.prelude.guestName,
            hotel: {
              hotelName: m.hotel.hotelName,
              registeredAddress: m.hotel.registeredAddress,
              primaryEmail: m.hotel.primaryEmail,
              accountNumber: m.hotel.accountNumber,
              tpnNumber: m.hotel.tpnNumber,
              gstTpnNumber: m.hotel.gstTpnNumber,
            },
          } as any,
        },
      });
      await tx.traceEvent.create({
        data: {
          eventType: "INVOICE.PDF_GENERATED",
          actorId,
          actorLevel: "SYSTEM",
          entityType: "Invoice",
          entityId: inv.id,
          operation: "CREATE",
          timestamp: now,
          entryId: inv.entryId,
          payload: { invoiceId: inv.id, invoiceType: inv.invoiceType, invoiceRef, storageKey, checksum, checksumAlgo: "SHA-256", byteLength: bytes.byteLength },
          createdBy: actorId,
        } as any,
      });
    });
    return { storageKey, checksum, bytes, filename: filenameFor(inv.invoiceType, invoiceRef) };
  }

  // ================================================================
  // PROFORMA branch — same template as quotation.
  // ================================================================
  if (inv.invoiceType === InvoiceType.PROFORMA) {
    const m = await buildProformaDocRender(prisma, inv);

    const bytes = await renderHtmlToPdf(m.html, { fitToPage: true });
    const checksum = hashSha256(bytes);
    const storageKey = buildStorageKey("proforma-invoice", `${invoiceRef}-v${inv.versionNumber}`, now);
    await writeDocument(storageKey, bytes);

    await prisma.$transaction(async (tx) => {
      const lineData: Prisma.InvoiceLineCreateManyInput[] = m.linesForTemplate.map((l, i) => ({
        invoiceId: inv.id,
        lineNumber: i + 1,
        particular: "Room",
        // Per-room path stamps the room number; legacy per-night rows leave it null.
        roomNo: l.roomNo ?? null,
        nights: 1,
        rate: new Prisma.Decimal(Number(l.amount).toFixed(2)),
        amount: new Prisma.Decimal(Number(l.amount).toFixed(2)),
        currency: "BTN",
      }));
      await tx.invoiceLine.deleteMany({ where: { invoiceId: inv.id } });
      if (lineData.length > 0) await tx.invoiceLine.createMany({ data: lineData });

      await tx.invoice.update({
        where: { id: inv.id },
        data: {
          pdfStorageKey: storageKey,
          pdfChecksum: checksum,
          pdfChecksumAlgo: "SHA-256",
          pdfRenderedAt: now,
          pdfRenderedBy: actorId,
          renderInputSnapshot: {
            documentTitle: "PROFORMA INVOICE",
            invoiceRef,
            versionNumber: inv.versionNumber,
            checkIn: m.prelude.checkIn.toISOString(),
            checkOut: m.prelude.checkOut.toISOString(),
            nights: m.prelude.nights,
            roomCount: m.prelude.roomCount,
            nightlyRate: m.prelude.nightlyRate,
            perNightAmount: m.perNightAmount,
            totalAmount: m.totalAmount,
            advanceAmount: m.advanceReceived,
            requiredAdvance: m.requiredAdvance,
            advanceDueNow: m.advanceDueNow,
            focAmount: 0,
            totalPayable: m.totalPayable,
            primaryGuestName: m.prelude.guestName,
            occupantsString: m.prelude.occupantsString,
            mealPlanDisplay: m.prelude.mealPlanDisplay,
            extraBeds: m.prelude.extraBeds,
            hotel: {
              hotelName: m.hotel.hotelName,
              registeredAddress: m.hotel.registeredAddress,
              primaryEmail: m.hotel.primaryEmail,
              accountNumber: m.hotel.accountNumber,
              tpnNumber: m.hotel.tpnNumber,
              gstTpnNumber: m.hotel.gstTpnNumber,
            },
          } as any,
        },
      });

      await tx.traceEvent.create({
        data: {
          eventType: "INVOICE.PDF_GENERATED",
          actorId,
          actorLevel: "SYSTEM",
          entityType: "Invoice",
          entityId: inv.id,
          operation: "CREATE",
          timestamp: now,
          entryId: inv.entryId,
          payload: {
            invoiceId: inv.id,
            invoiceType: inv.invoiceType,
            invoiceRef,
            storageKey,
            checksum,
            checksumAlgo: "SHA-256",
            byteLength: bytes.byteLength,
          },
          createdBy: actorId,
        } as any,
      });
    });

    return {
      storageKey,
      checksum,
      bytes,
      filename: filenameFor(inv.invoiceType, invoiceRef),
    };
  }

  // ================================================================
  // FINAL branch — the B1 Tax Invoice (house format since 2026-08-22).
  //
  // Split-billing (Phase 3, 2026-07-25): when `inv.billingModel` is populated, the invoice
  // covers ONLY folio lines whose `billingModel` matches — so an agent-DIRECT_BILL invoice
  // shows just the agent's charges, a guest-GUEST_PAY invoice shows just guest charges.
  // ================================================================
  const hotel = await loadHotelProfileForRender(prisma);
  const { nights, nightlyRate, guest, guestName, checkIn, checkOut } = invoicePrelude(inv);
  // Same resolver as quotes and charge posting (2026-08-03) — the prior
  // `requireActiveConfigValue(...) || 0.05` threw when the key was unseeded and silently
  // overrode a configured 0, so invoices could print rates the folio never charged.
  const { gstRate, serviceChargeRate: svcRate } = await resolveChargeRates(prisma);

  // Every money figure on the FINAL invoice comes from the ledger through the shared pure
  // builder — the S8/S9 final-invoice EMAIL reads the same figures, so the PDF, the email and
  // the desk's bill can never disagree.
  const fig = buildFinalInvoiceFigures(inv, { gstRate, svcRate, nights, nightlyRate });
  const { roomLines, subtotal, discountAmount, serviceCharge, gstAmount, totalBeforeAdvance, advanceAmount, focAmount, totalPayable } = fig;

  // The payer (corporate preset with TPN + their reference / agency / guest) and the contact
  // person are kept on the snapshot; the face prints the B1 zones only.
  const travelAgentName = inv.entry.inquiry?.travelAgent?.displayName
    ?? inv.entry.inquiry?.corporateAccount?.displayName
    ?? "Walk-In";
  const displayGuestName = inv.entry.contactPersonName?.trim() || guestName;
  const contactNo = inv.entry.contactPersonPhone?.trim() || guest?.phone || "";
  const guestEmail = guest?.email ?? inv.dispatchedTo ?? "";
  const preparedByName = await getPreparedByName(prisma, actorId);
  // A room's own tax invoice (2026-12-03) is made out to the guest staying in it, for that room's
  // stay — what the desk chose at issue, kept on the invoice.
  const roomFace = inv.roomId ? roomInvoiceFace(inv) : null;
  const parties = roomFace ? roomFace.parties : taxInvoicePartiesFromEntry(inv.entry);

  // Each room with its nights, written short (2026-10-30).
  const assigned = await assignedRoomNights(prisma, inv.entryId, { checkIn, checkOut }).catch(() => []);
  const apartments = assigned.map((a) => a.name).filter((n) => n.startsWith("Apartment "));
  const html = composeTaxInvoiceHtml({
    roomNumbers: roomFace ? [roomFace.roomNumber] : apartments.length ? apartments : undefined,
    hotel,
    figures: fig,
    parties,
    bookingRef: inv.entryId,
    folioId: inv.folioId,
    guests: roomFace ? roomFace.guests : guestsWords(inv.entry),
    stay: roomFace?.stay ?? { checkIn, checkOut, nights },
    stayOutcome: roomFace ? null : await stayOutcomeRows(prisma, inv.entryId).catch(() => null),
    roomsLine: roomFace ? null : assigned.length ? roomsWithNightsLine(assigned) : null,
    roomInvoice: roomFace?.face ?? null,
    issued: {
      invoiceRef,
      issuedAt: inv.issuedAt ?? inv.dispatchedAt ?? now,
      issuedBy: preparedByName || null,
      replaces: typeof (inv.metadata as Record<string, unknown> | null)?.replaces === "string" ? ((inv.metadata as Record<string, unknown>).replaces as string) : null,
    },
    asAt: now,
    currency: inv.folio?.lines?.[0]?.currency ?? "BTN",
    gstRate,
    svcRate,
  });

  const bytes = await renderHtmlToPdf(html, { fitToPage: true });
  const checksum = hashSha256(bytes);
  const storageKey = buildStorageKey("tax-invoice", `${invoiceRef}-v${inv.versionNumber}`, now);
  await writeDocument(storageKey, bytes);

  await prisma.$transaction(async (tx) => {
    const lineData: Prisma.InvoiceLineCreateManyInput[] = roomLines.map((l, i) => ({
      invoiceId: inv.id,
      lineNumber: i + 1,
      particular: l.particular,
      roomNo: l.roomNo || null,
      nights: l.nights,
      rate: new Prisma.Decimal(l.rate.toFixed(2)),
      amount: new Prisma.Decimal(l.amount.toFixed(2)),
      serviceChargeAmount: new Prisma.Decimal(serviceCharge.toFixed(2)),
      gstAmount: new Prisma.Decimal(gstAmount.toFixed(2)),
      currency: "BTN",
      folioLineId: l.folioLineId,
    }));
    await tx.invoiceLine.deleteMany({ where: { invoiceId: inv.id } });
    if (lineData.length > 0) await tx.invoiceLine.createMany({ data: lineData });

    await tx.invoice.update({
      where: { id: inv.id },
      data: {
        pdfStorageKey: storageKey,
        pdfChecksum: checksum,
        pdfChecksumAlgo: "SHA-256",
        pdfRenderedAt: now,
        pdfRenderedBy: actorId,
        renderInputSnapshot: {
          documentTitle: "TAX INVOICE",
          templateFamily: "legphel-house-B1",
          invoiceRef,
          versionNumber: inv.versionNumber,
          billedTo: parties.billedTo,
          ...(inv.roomId
            ? { roomId: inv.roomId, roomNumber: roomFace?.roomNumber ?? null, roomShare: inv.roomShare, folioLineIds: inv.folioLineIds, paymentIds: inv.paymentIds, advanceApplicationIds: inv.advanceApplicationIds }
            : {}),
          customerTpn: parties.customerTpn,
          yourRef: parties.yourRef,
          components: fig.components,
          ladder: fig.ladder,
          payments: fig.payments,
          travelAgentName,
          guestName: displayGuestName,
          contactNo,
          guestEmail,
          checkIn: checkIn.toISOString(),
          checkOut: checkOut.toISOString(),
          nights,
          roomLines,
          subtotal,
          discountAmount,
          serviceChargeRatePercent: Math.round(svcRate * 100),
          serviceCharge,
          gstRatePercent: Math.round(gstRate * 100),
          gstAmount,
          totalBeforeAdvance,
          advanceAmount,
          focAmount,
          totalPayable,
          preparedByName,
          hotel: {
            hotelName: hotel.hotelName,
            registeredAddress: hotel.registeredAddress,
            primaryEmail: hotel.primaryEmail,
            accountNumber: hotel.accountNumber,
            tpnNumber: hotel.tpnNumber,
            gstTpnNumber: hotel.gstTpnNumber,
          },
        } as any,
      },
    });

    await tx.traceEvent.create({
      data: {
        eventType: "INVOICE.PDF_GENERATED",
        actorId,
        actorLevel: "SYSTEM",
        entityType: "Invoice",
        entityId: inv.id,
        operation: "CREATE",
        timestamp: now,
        entryId: inv.entryId,
        payload: {
          invoiceId: inv.id,
          invoiceType: inv.invoiceType,
          invoiceRef,
          storageKey,
          checksum,
          checksumAlgo: "SHA-256",
          byteLength: bytes.byteLength,
        },
        createdBy: actorId,
      } as any,
    });
  });

  return {
    storageKey,
    checksum,
    bytes,
    filename: filenameFor(inv.invoiceType, invoiceRef),
  };
}
