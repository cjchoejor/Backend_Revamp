/**
 * Per-booking derivations for the front-desk workspace.
 *
 * Everything here reads from the real `EntryDetail` the backend returns and
 * shapes it into the operator-language facts the journey canvas and summary
 * rail render. No fabrication — where the API doesn't carry a value we show
 * "—" rather than inventing one.
 *
 * **No money arithmetic lives in this file, or anywhere else in the frontend.** Totals, balances
 * and rates are read straight from the API. If a figure the desk wants doesn't exist server-side,
 * it renders "—" and the fix belongs in the backend, not here — the production frontend consumes
 * the same endpoints and must not have to re-derive it.
 */
import { companyNameOf, companyPoAnswered, companyPoAsked, isCompanyShare } from "./company-po";
import type { EntryDetail, PaymentStatusSummary, QuotationSummary } from "@/types/api";
import { DESK_STEPS, nightsBetween, stepForStage, type DeskStep } from "./model";

export function toNum(v: string | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = typeof v === "number" ? v : Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/** Money in the mockup's idiom — "Nu 12,345" for BTN, otherwise "<CCY> 12,345". */
export function money(amount: string | number | null | undefined, currency?: string | null): string {
  const n = toNum(amount);
  const sym = !currency || currency.toUpperCase() === "BTN" ? "Nu" : currency.toUpperCase();
  // Always two decimals. Money is never rounded to whole units for display — Nu 1963.50 must
  // read as "Nu 1,963.50", and a whole amount reads "Nu 1,964.00". Rounding only ever happens
  // at the 2dp boundary in the backend's Decimal math (1963.544 → 1963.54), never here.
  return `${sym} ${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Money, or an em dash when the backend supplies no value for it. Use this for every financial
 * figure so a missing server-side field reads as "not available" instead of a confident Nu 0.
 */
export function moneyOrDash(amount: string | number | null | undefined, currency?: string | null): string {
  return amount == null ? "—" : money(amount, currency);
}

/** The quotation that currently represents the offer (latest, not superseded). */
export function activeQuotation(entry: EntryDetail): QuotationSummary | null {
  const qs = entry.quotations ?? [];
  if (qs.length === 0) return null;
  const live = qs.filter((q) => q.state !== "SUPERSEDED");
  const pool = live.length ? live : qs;
  return [...pool].sort((a, b) => (b.versionNumber ?? 0) - (a.versionNumber ?? 0))[0] ?? null;
}

export type FolioView = {
  state: "Not opened" | "Provisional" | "Live" | "Settled";
  frame: "b-live" | "b-transit" | "b-bound";
};

export function folioView(entry: EntryDetail): FolioView {
  const s = entry.folio?.state?.toUpperCase();
  if (!s) return { state: "Not opened", frame: "b-live" };
  if (s === "SETTLED" || s === "CLOSED") return { state: "Settled", frame: "b-bound" };
  if (s === "LIVE") return { state: "Live", frame: "b-bound" };
  return { state: "Provisional", frame: "b-transit" };
}

/**
 * Money on the desk is **read from the backend, never computed here.**
 *
 * The backend is the single source of truth for every figure (CLAUDE.md — two frontends exist, and
 * anything derived here would diverge from the production UI's own arithmetic). This type therefore
 * carries only values the API actually returns; a field is `null` when the backend has no field for
 * it, and callers must render "—" rather than filling the gap with a local sum or multiplication.
 *
 * Deliberately absent here — supplied since 2026-08-13 by `GET /api/entries/:id/billing-summary`
 * (`getBillingSummary` in lib/api/entries.ts), which the workspace header consumes directly:
 *  - the stay total on the current commercial basis (server-resolved; there is still no
 *    `frozenTotalAmount` column — the endpoint reads the operative/frozen quotation)
 *  - the folio charges total (server-summed; only `outstandingBalance` is stored)
 */
export type DeskFinancials = {
  currency: string;
  frozen: boolean;
  /** Backend `Quotation.totalAmount` of the active quotation. */
  indicativeTotal: number | null;
  /** Backend `Reservation.frozenRate` — a PER-NIGHT rate, not a stay total. */
  frozenRate: number | null;
  nights: number | null;
  /**
   * Backend `payment-status.totalReceived` (Decimal-safe, server-side). `null` until the caller
   * passes a payment-status snapshot — never summed from folio payment rows here.
   */
  advanceReceived: number | null;
  /** Backend `Folio.outstandingBalance`. `null` when the folio carries none. */
  outstanding: number | null;
  folio: FolioView;
};

/** The pass the booking is in now — the newest segment. */
export function currentPassId(entry: EntryDetail): string | null {
  const segs = entry.segments ?? [];
  if (segs.length === 0) return null;
  return segs.reduce((a, b) => ((b.segmentNumber ?? 0) > (a.segmentNumber ?? 0) ? b : a)).id;
}

/** Live quotations of the current pass — the backend's gates read only these. */
export function liveQuotesThisPass(entry: EntryDetail): QuotationSummary[] {
  const pass = currentPassId(entry);
  return (entry.quotations ?? []).filter(
    (q) => (q.state === "DRAFT" || q.state === "SENT" || q.state === "ACCEPTED") && (!pass || q.segmentId === pass),
  );
}

/**
 * Whether the booking has been reserved IN THIS PASS. A re-entry opens a new pass and the backend
 * makes one reservation per pass, but `entry.reservation` keeps pointing at the earlier pass's row
 * until the booking is reserved again — so its mere presence does not mean "frozen now".
 */
export function reservedThisPass(entry: EntryDetail): boolean {
  const r = entry.reservation;
  if (!r) return false;
  const pass = currentPassId(entry);
  if (!r.segmentId || !pass) return true;
  return r.segmentId === pass;
}

export function deriveFinancials(
  entry: EntryDetail,
  opts?: { paymentStatus?: PaymentStatusSummary | null },
): DeskFinancials {
  const quote = activeQuotation(entry);
  const reservation = entry.reservation ?? null;
  const folio = entry.folio ?? null;
  const currency = quote?.currency ?? entry.folio?.lines?.[0]?.currency ?? "BTN";

  // Date arithmetic, not money — used for captions like "3 nights", never to multiply a rate.
  const nights =
    nightsBetween(
      reservation?.frozenCheckInDate ?? entry.checkInDate,
      reservation?.frozenCheckOutDate ?? entry.checkOutDate,
    ) ?? null;

  return {
    currency,
    frozen: reservedThisPass(entry),
    indicativeTotal: quote ? toNum(quote.totalAmount) : null,
    frozenRate: reservation ? toNum(reservation.frozenRate) : null,
    nights,
    advanceReceived: opts?.paymentStatus ? toNum(opts.paymentStatus.totalReceived) : null,
    outstanding: folio?.outstandingBalance != null ? toNum(folio.outstandingBalance) : null,
    folio: folioView(entry),
  };
}

export type StepState = "done" | "cur" | "future";

export function currentStepOrder(entry: EntryDetail): number {
  if (entry.status === "CLOSED" || entry.currentStage === "TERMINAL") return 9;
  return stepForStage(entry.currentStage).order;
}

/**
 * Furthest step the operator can navigate to. Usually the current step, but the
 * commitment boundary lives between two desk steps and one backend transition:
 * confirming happens *while at S3* and crosses into S4. So an entry at S3 can
 * reach the Confirm step (4) to perform the freeze.
 */
export function maxReachableOrder(entry: EntryDetail): number {
  const cur = currentStepOrder(entry);
  if (entry.currentStage === "S3") return 4;
  return cur;
}

/**
 * S3 exit / pre-confirm readiness (SIG-S3 §exit, SIG-S4) — the gates that must be
 * green before the booking can be frozen at S4. Mirrors the existing S3 workspace
 * checklist. Payment "satisfied" is approximated from folio payments (the server
 * re-validates the real payment-status on confirm).
 */
/**
 * Slice of `EntryCommunication` the S3 checklist needs — structural, so callers can pass the
 * `/api/entries/:id/communications` items straight through without this module importing the
 * API client.
 */
export type CommForReadiness = {
  commType: string;
  direction: string | null;
  sendStatus: string | null;
  acknowledgementStatus: string | null;
  /** The paper it carried is the one in force (2026-10-13). */
  inForce?: boolean;
  /** ISO creation instant — used to scope the check to the current segment's window. */
  createdAt?: string | null;
};

export function s3Readiness(
  entry: EntryDetail,
  opts?: {
    paymentSatisfied?: boolean;
    totalReceived?: number | null;
    /** The server's required advance (payment-status). 0 = the hotel demands nothing. */
    requiredAmount?: number | null;
    /** Newest-first items from GET /api/entries/:id/communications. */
    communications?: CommForReadiness[] | null;
    /** Money paid in an earlier pass still has no answer (2026-11-05): `earlierAdvance.asked`. */
    earlierAdvanceAsked?: boolean;
  },
): Precondition[] {
  const folio = entry.folio;
  const inPayments = (folio?.payments ?? []).filter(
    (p) => /IN/i.test(p.paymentDirection ?? "") && !/OUT|REFUND/i.test(p.paymentDirection ?? ""),
  );
  const proformas = (folio?.invoices ?? []).filter((i) => i.invoiceType === "PROFORMA");
  const proforma = proformas.length > 0;
  // Mirrors the backend's `enforceProformaDispatchedWhenAdvancePaid` (p40, 2026-07-28): once the
  // guest has actually paid ANY advance, the proforma must have gone out to them. Keyed on the
  // amount RECEIVED, not on whether the advance requirement is satisfied — a voluntary payment
  // against a zero threshold still needs the invoice documented. Without this line the desk
  // showed all-green (a DRAFT proforma satisfies "on folio") and the freeze then failed with
  // PROFORMA_INVOICE_NOT_DISPATCHED, which is what "everything is done but it won't seal" was.
  const advanceReceived = typeof opts?.totalReceived === "number" ? opts.totalReceived : 0;
  // Exactly the backend's reading (2026-09-18): a proforma that WENT OUT counts even after a
  // re-entry replaced it — the money was documented when it was taken. Ignoring replaced ones
  // locked Reserve on every re-entered booking that had money in hand, with nothing on the desk
  // that could satisfy the line.
  const proformaDispatched = proformas.some(
    (i) => i.dispatchedAt != null || (i.state !== "DRAFT" && i.state !== "SUPERSEDED"),
  );
  // The advance-payment condition (SIG-S3 Policy 27 / §115) is satisfied by an actual advance
  // payment OR an FOM credit extension (Policy 42). Prefer the authoritative server payment-status
  // flag (which counts the credit extension); fall back to raw folio payments only when it hasn't
  // been fetched. Using inPayments alone wrongly blocks agent/OTA/credit-extension bookings.
  const advanceSatisfied = opts?.paymentSatisfied ?? inPayments.length > 0;
  return [
    // Mirrors the relaxed backend gate (`enforceQuotationPresentForS4Confirmation`): the freeze
    // needs a quotation to exist as its commercial basis, not one the guest accepted. An accepted
    // quote is still preferred as that basis when there is one.
    {
      label: "Quote generated",
      met: liveQuotesThisPass(entry).length > 0,
      todo: "This pass has no live quote. Change booking, Renegotiate the price makes one",
    },
    // The order below is the order the desk works in (2026-09-25), because the side panel numbers
    // it and each card waits for the one before: the guest's contact, then the payer, the bill,
    // the money — and only then the rooms, which the backend refuses to hold until the folio and
    // the money are in place. The terms are recorded by the system on reaching Set up (2026-11-05).
    {
      label: "A contact on file",
      met: hasAnyContact(entry),
      todo: "A phone or an email for the guest",
    },
    { label: "Who pays chosen", met: !!folio?.billingModel && folio?.state === "PROVISIONAL", card: "billing-model", todo: "Choose who pays" },
    // GENERATING the proforma is mandatory; SENDING it is not (operator ruling — only when an
    // advance is demanded or the guest asks). So "generated" is the standing item, and the
    // dispatch/settlement items below appear only when they actually apply — a vacuously-true
    // green line ("sent ✓" when nothing was ever sent or owed) misreads as work done.
    { label: "Proforma invoice generated", met: proforma, card: "proforma", todo: "Generate the proforma" },
    // Its time ended with the guest still to answer: it is made again (2026-11-05).
    ...(proformas.some((i) => i.state !== "SUPERSEDED" && i.lapsedAt)
      ? [{ label: "Proforma made again (it ran out)", met: false, card: "proforma", todo: "The proforma ran out. Make it again" }]
      : []),
    // The proforma prints the money, so nothing goes ahead until the desk says what happens to it.
    ...(opts?.earlierAdvanceAsked
      ? [{ label: "The advance paid before: kept or refunded", met: false, card: "proforma", todo: "Say what happens to the advance paid before" }]
      : []),
    // A block whose time ended holds the booking until the FOM or GM decides (2026-11-05).
    ...(blockTimeEnded(entry) ? [{ label: "The block's time ended: the FOM or GM decides", met: false, card: "hold", todo: "The block's time ended. The FOM or GM decides" }] : []),
    // Money was received → the bill it was paid against must have gone out (backend p40 +
    // the bill-before-money guard). Hidden when nothing has been received: nothing to document.
    ...(advanceReceived > 0
      ? [
          {
            label: "Proforma sent to guest (advance was received)",
            met: proformaDispatched,
            card: "proforma",
            todo: "Send the proforma",
          },
        ]
      : []),
    // Mirrors the backend's `enforceDispatchedProformaGuestAnswerRecordedForS4Confirmation`
    // (p40, 2026-07-31): once the proforma actually WENT OUT, the guest's answer must be on
    // record before the freeze. Only shown when a live proforma was dispatched — a generated-
    // but-never-sent proforma asks the guest nothing, so there is nothing to answer. The latest
    // dispatched proforma communication decides (items arrive newest-first); while the
    // communications feed hasn't loaded the item reads unmet rather than green, so the desk
    // never declares freeze-ready on data it doesn't have.
    // Segment-scoped (2026-08-02, mirrors the backend gate): only THIS segment's dispatches
    // count — a prior segment's bill and its answer belong to a sealed pass.
    ...((() => {
      const segStartIso = (entry.segments ?? [])[0]?.startedAt ?? null;
      const dispatchedThisSegment = proformas
        .filter((i) => i.state !== "SUPERSEDED" && (!segStartIso || i.createdAt >= segStartIso))
        .some((i) => i.dispatchedAt != null || i.state !== "DRAFT");
      if (!dispatchedThisSegment) return [];
      const inForce = (opts?.communications ?? []).find(
        (c) =>
          c.commType === "PROFORMA_INVOICE" &&
          c.direction === "OUTBOUND" &&
          c.sendStatus === "DISPATCHED" &&
          c.inForce !== false &&
          (!segStartIso || (c.createdAt ?? "") >= segStartIso),
      );
      // Its reply is not asked for (the admin console's setting): there is nothing to wait for.
      if (inForce?.acknowledgementStatus === "NOT_ASKED") return [];
      return [
        {
          label: "Guest's answer to the proforma recorded",
          card: "proforma",
          met: inForce?.acknowledgementStatus === "RECEIVED",
          todo: "Record the guest's answer to the proforma",
        },
      ];
    })()),
    // Shown only when an advance is actually DEMANDED (required > 0 — config threshold or the
    // desk's per-booking requirement), when money has already come in, or when the requirement
    // is unknown (status not fetched — conservative). With required = 0 the hotel asks for
    // nothing, and a green "settled ✓" over zero activity misreads as a payment having happened.
    ...(typeof opts?.requiredAmount !== "number" || opts.requiredAmount > 0 || advanceReceived > 0
      ? [{ label: "Advance settled or credit extended", met: advanceSatisfied, card: "money", todo: "The advance is still to come. Record it, or extend credit" }]
      : []),
    // NOTE: advance-payment RECONCILIATION (folio.advancePaymentReconciliationComplete) is a
    // Stage 5 pre-arrival gate (Policy 28), NOT an S3→S4 confirmation prerequisite. The backend
    // confirm gate (s4-confirmation-service) never checks it, so it must not gate the freeze here.
  ];
}

/**
 * A block at Set up whose time has ended (2026-11-05, operator: "if a block ends dont release it
 * directly, mark it very Crtical"). It still holds the rooms, read from the time itself, so the desk
 * says so whether or not the clock's job has run yet.
 */
export function blockTimeEnded(entry: Pick<EntryDetail, "committedHold" | "currentStage">): boolean {
  const hold = entry.committedHold;
  return entry.currentStage === "S3" && hold?.state === "PLACED" && new Date(hold.expiresAt).getTime() <= Date.now();
}

/**
 * Reserve's gate: Set up's list and the rooms blocked. Move to Reserve itself blocks them
 * (2026-11-05), so Set up does not wait for it, and this line stands on the Reserve page, where a
 * block whose time ran out holds Reserve the booking.
 */
export function confirmReadiness(
  entry: EntryDetail,
  opts?: Parameters<typeof s3Readiness>[1],
): Precondition[] {
  const hold = entry.committedHold;
  return [...s3Readiness(entry, opts), { label: "Rooms blocked", met: (hold?.state === "PLACED" || hold?.state === "UPGRADED") && !blockTimeEnded(entry), card: "hold" }];
}

export function canConfirm(
  entry: EntryDetail,
  opts?: Parameters<typeof s3Readiness>[1],
): boolean {
  return entry.currentStage === "S3" && confirmReadiness(entry, opts).every((c) => c.met);
}

/** Set up is done: Move to Reserve may be pressed, and it blocks the rooms. */
export function canMoveToReserve(
  entry: EntryDetail,
  opts?: Parameters<typeof s3Readiness>[1],
): boolean {
  return entry.currentStage === "S3" && s3Readiness(entry, opts).every((c) => c.met);
}

/** S1 exit readiness (SIG-S1) — the gates before progressing to Negotiation (S2). */
/**
 * The searches of THIS pass (2026-09-18) — mirrors the backend's Inquiry exit gate. A new pass
 * opened for new dates or rooms searches again; the previous pass's search and rooms are its
 * history. Rows with no pass recorded count only on a booking that never had a second pass.
 */
export function currentPassConfigs(entry: EntryDetail): NonNullable<EntryDetail["availabilityConfigs"]> {
  const configs = entry.availabilityConfigs ?? [];
  const segments = entry.segments ?? [];
  const current = segments[0]?.id ?? null;
  return configs.filter((c) => (c.segmentId ?? null) === current || (c.segmentId == null && segments.length <= 1));
}

/**
 * Someone can be reached about this booking — the guest's email or phone, or the phone of the
 * person arriving or booking it (the agency's contact). Mirrors Policy 16's S1 exit gate, which
 * accepts any of the three since the guest's phone became optional (2026-10-06).
 */
export function hasAnyContact(entry: EntryDetail): boolean {
  return !!(
    entry.guestProfile?.email?.trim() ||
    entry.guestProfile?.phone?.trim() ||
    entry.contactPersonPhone?.trim() ||
    // The caller (2026-10-12) — whoever rang can be rung back; the backend counts them too.
    entry.inquiry?.callerPhone?.trim() ||
    entry.inquiry?.callerEmail?.trim()
  );
}

/**
 * The caller can be reached (2026-10-12): a phone or an email, or an OTA booking, which needs
 * neither. A booking from before callers were recorded has no caller fields at all; its guest
 * was the caller then, so a guest on file counts.
 */
export function callerReachable(entry: EntryDetail): boolean {
  const inq = entry.inquiry;
  if (inq?.callerPhone?.trim() || inq?.callerEmail?.trim()) return true;
  if (inq?.sourceChannel === "OTA") return true;
  const anyCaller = !!(inq?.callerFirstName || inq?.callerLastName || inq?.callerTitle || inq?.callerOnWhatsApp != null);
  return !anyCaller && !!(entry.guestProfile ?? entry.inquiry?.guestProfile);
}

export function s1Readiness(entry: EntryDetail): Precondition[] {
  const configs = currentPassConfigs(entry);
  const preferred = configs.find((c) => c.optionSelected != null && !c.isStale);
  // In the order of the four sections: the caller (with how they came in, one section since
  // 2026-11-05), the stay, the house, wrap up. The guest STAYING is named at Wrap up (2026-10-12) —
  // the caller is often an agent or an assistant — and the move to Negotiation needs one.
  // How they came in is no line of its own: nothing ticked is Direct voice.
  return [
    { label: "The caller · a phone or an email", met: callerReachable(entry), card: "caller" },
    { label: "What kind of stay", met: !!entry.useType, card: "caller" },
    { label: "Stay dates set", met: !!(entry.checkInDate && entry.checkOutDate), card: "stay" },
    { label: "Guest count set", met: (entry.guestCount ?? 0) >= 1, card: "stay" },
    // An apartment stay (2026-11-25): how it is let, unless the stay is under a week (charged by the
    // night). Which plan the dates may take is the server's to refuse, in words.
    ...(entry.useType === "APARTMENT"
      ? [
          // How many apartments the guest wants (2026-11-25, operator).
          { label: "How many apartments", met: entry.apartmentCount != null, card: "stay" },
          { label: "How the apartment is let", met: !!entry.apartmentPlan || (nightsBetween(entry.checkInDate, entry.checkOutDate) ?? 0) < 7, card: "stay" },
        ]
      : []),
    { label: entry.useType === "APARTMENT" ? "The apartments searched" : "Availability searched", met: configs.length > 0, card: "house" },
    { label: entry.useType === "APARTMENT" ? "The apartments chosen" : "Preferred room selected", met: !!preferred && !pickFitsStay(preferred.optionSelected, entry, preferred.searchCriteria), card: "house" },
    { label: "The guest staying, named", met: !!entry.guestProfile, card: "wrap" },
    { label: "A contact on file", met: hasAnyContact(entry), card: "wrap" },
    // Only while one is open (2026-11-24): the move waits for the desk's answer (Policy 12).
    ...(openDuplicateQuestions(entry) ? [{ label: "Not the same booking entered twice", met: false, card: "wrap" }] : []),
  ];
}

/** How many "the same booking twice?" questions this booking's enquiry still has open (Policy 12). */
export function openDuplicateQuestions(entry: EntryDetail): number {
  return entry.inquiry?.duplicateFlags?.length ?? 0;
}

export function canProgressS1(entry: EntryDetail): boolean {
  return (
    entry.currentStage === "S1" &&
    !!(entry.checkInDate && entry.checkOutDate) &&
    s1Readiness(entry).every((c) => c.met)
  );
}

/** S2 exit readiness (SIG-S2) — gates before reservation setup (S3). */
/**
 * S2 exit readiness. Mirrors the backend gate, which requires a quotation to have been
 * GENERATED — not accepted (operator ruling 2026-07-28: generating is mandatory, sending is
 * optional, and acceptance is only recordable on something sent, so it can't be the gate).
 * See `resolveOperativeQuotation` / `enforceQuotationGeneratedForS2Exit` on the backend.
 *
 * Acceptance is still surfaced, as an unmet-but-non-blocking line, so the operator can see at a
 * glance whether the guest actually said yes.
 */
export function s2Readiness(entry: EntryDetail, now: number = Date.now()): Precondition[] {
  const live = liveQuotesThisPass(entry);
  const accepted = live.find((q) => q.state === "ACCEPTED");
  const operative = accepted ?? live[0];
  const sealed = (entry.availabilityConfigs ?? []).some((c) => c.sealedAt && c.optionSelected);
  const holds = entry.speculativeHolds ?? [];
  // A hold that was released or has lapsed is history — the rooms went back to free, which is
  // where a booking that never held anything stands, and that passes. Mirrors Policy 25; keep the
  // two in step or the desk will lock a step the backend would allow (2026-09-28).
  const holdsOk = holds.every(
    (h) => h.state === "PLACED" || h.state === "UPGRADED" || h.state === "RELEASED" || h.state === "EXPIRED",
  );
  const validOk = !operative?.validUntil || new Date(operative.validUntil).getTime() > now;
  // Two sections on the page (2026-10-27, the stage layout at Negotiation): the table, whose Save
  // prices it, and the quotation it produced. "Still valid" asks for a quotation to exist — with
  // none, the table's item already holds the move, so this changes nothing about what may move on;
  // it only keeps the quotation's section from reading as done before there is one. The marker
  // (the provisional block) lives in the bar's Other ways, so its line has no section here.
  return [
    { label: "Availability sealed from Inquiry", met: sealed },
    { label: "Quote generated", met: live.length > 0, card: "table" },
    { label: "Quote still valid", met: !!operative && validOk, card: "quotation" },
    { label: "Any holds still healthy", met: holdsOk },
    ...(openDuplicateQuestions(entry) ? [{ label: "Not the same booking entered twice", met: false, card: "table" }] : []),
    // A change waiting for an answer holds the move (2026-12-01) — mirrors CHANGE_AWAITS_APPROVAL.
    ...((entry.negotiationAmendmentRequests ?? []).some((r) => r.state === "REQUESTED")
      ? [{ label: "The change waiting for an answer", met: false, todo: "A change waits for the FOM's or GM's answer — move on once it is answered, or take the ask back", card: "table" }]
      : []),
  ];
}

export function canProgressS2(entry: EntryDetail): boolean {
  return entry.currentStage === "S2" && s2Readiness(entry).every((c) => c.met);
}

/** S5 exit readiness (SIG-S5 §1.5) — gates before check-in (S6). Guest-present is a UI attestation. */
export function s5Readiness(
  entry: EntryDetail,
  hotelToday?: string | null,
  /** The desk's own attestation that the guest is here — the last thing before Check-in. */
  opts?: { guestPresent?: boolean },
): Precondition[] {
  const h1 = (entry.handoffs ?? []).find((h) => h.handoffType === "H1");
  // Not before the booked check-in day (2026-09-18, mirrors the backend's ARRIVAL_BEFORE_CHECK_IN):
  // an earlier arrival is a change of dates. `undefined` = the caller doesn't ask; `null` = the
  // hotel's day isn't known yet, so the line holds rather than guess.
  const checkInYmd = (entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? "").slice(0, 10);
  const arrivalDay: Precondition[] =
    hotelToday === undefined || !checkInYmd
      ? []
      : [
          {
            label:
              hotelToday === null
                ? "Checking today's date at the hotel…"
                : hotelToday >= checkInYmd
                  ? "Arrival day reached"
                  : `The stay starts ${new Date(`${checkInYmd}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })} — arriving earlier is a change of dates (Change booking › Change the dates, rooms or guests)`,
            met: hotelToday !== null && hotelToday >= checkInYmd,
          },
        ];
  // Mirrors p44 (2026-08-14): the FOM tier-2 acknowledgement is required only when the folio
  // balance is NEAR the extended ceiling (registry `tier2Percent`, default 90%) — NOT merely
  // because a ceiling exists. The frozen reservation carries `creditCeilingIfExtended`
  // forever, so requiring an ack unconditionally deadlocked check-in once the credit
  // extension expired (the ack button only renders while the extension is active). If an
  // admin lowers the registry percent below 90 the backend gate still enforces — the desk
  // can show green slightly early but the click returns p44's clear error.
  const ceiling =
    entry.reservation?.creditCeilingIfExtended != null ? Number(entry.reservation.creditCeilingIfExtended) : null;
  const outstanding = entry.folio?.outstandingBalance != null ? Number(entry.folio.outstandingBalance) : 0;
  const tier2AckNeeded = ceiling != null && Number.isFinite(ceiling) && ceiling > 0 && outstanding / ceiling >= 0.9;
  return [
    ...arrivalDay,
    // The handoff records itself once the room, the tasks and the money are done, so it is
    // listed last — the order the desk works and the order the page reads (2026-09-25).
    { label: "Room assigned", met: (entry.roomAssignments ?? []).length > 0, card: "rooms" },
    // The pre-arrival tasks are the system's for now (2026-11-07): closed when Arrival opens and
    // again before Check-in, so the desk does not list them.
    { label: "Advance reconciled", met: entry.folio?.advancePaymentReconciliationComplete === true, card: "advance" },
    {
      card: "advance",
      label: "Credit ceiling acknowledged",
      met: !tier2AckNeeded || !!entry.creditCeilingTier2AcknowledgedAt,
    },
    { label: "Handoff to front desk fulfilled", met: h1?.state === "FULFILLED", card: "handoff" },
    // The move to Check-in waits for it, so it is on the list (2026-09-25, operator: the button
    // had to be pressed but nothing said so). Listed when the caller can say either way.
    ...(opts && "guestPresent" in opts ? [{ label: "Guest is present at the desk", met: !!opts.guestPresent, card: "present" }] : []),
  ];
}

export function canProgressS5(entry: EntryDetail, guestPresent: boolean, hotelToday?: string | null): boolean {
  return entry.currentStage === "S5" && guestPresent && s5Readiness(entry, hotelToday).every((c) => c.met);
}

/** S6 exit readiness (SIG-S6) — derivable gates before check-in completes (folio goes live → S7).
 *
 * `opts.guestDetails` is the server-computed coverage from the identity-proofs feed (2026-08-11,
 * operator ruling): every guest needs a document number or ID photo on file before check-in,
 * VIP bookings exempt. Callers without that feed omit it — the line is skipped and the backend
 * gate still enforces.
 *
 * `opts.identityVerified` is THIS stay's verification from the same feed (2026-09-18). The guest
 * profile's stamp outlives the stay, so a returning guest read as verified by their last
 * check-in; without the feed the line reads not met — the backend asks for this stay's. */
export function s6Readiness(
  entry: EntryDetail,
  opts?: {
    /** Money waiting to go back holds check-in (2026-11-05): the server's `refundWaiting`. */
    refundWaiting?: number | null;
    guestDetails?: { satisfied: boolean; vipExempt: boolean; filledSlots: number; totalSlots: number } | null;
    identityVerified?: boolean;
    /** The desk's two attestations at the counter (2026-09-25) — listed when the caller has them. */
    registrationConfirmed?: boolean;
    keys?: { label: string; met: boolean } | null;
    /** The rest of the bill promised at check-in (2026-10-29) — the server's `GET /checkin-payment`. */
    balance?: { promisedAtCheckIn: boolean; gateMet: boolean } | null;
    /** Rows whose date of birth puts the guest in another price band (2026-11-25) — the server's
     *  `ageCheck.blocks`. The FOM may check in with them as they are and say why. */
    ageMismatches?: { rows: string[]; fomMay: boolean } | null;
    /** The GM's or an admin's word to check in without ID (2026-12-01) — the server's
     *  `GET /id-waiver` checkIn.approved; it stands for the two ID lines, as `checkInWithoutIdApproved`. */
    idWaived?: boolean;
  },
): Precondition[] {
  const g = entry.guestProfile;
  // EVERY assigned room must be ready, not just the first. `completeCheckInToS7` fails fast on the
  // first room that isn't physically ready, so checking only [0] let the desk show a green gate
  // that the backend then rejected on a multi-room booking. Deduped by roomId because a per-night
  // booking holds one assignment row per (room, date-range).
  const rooms = Array.from(new Map((entry.roomAssignments ?? []).map((x) => [x.roomId, x])).values());
  const isReady = (a: (typeof rooms)[number]) => {
    const ps = a.room?.physicalState;
    if (ps) return ps === "AVAILABLE_CLEAN" || ps === "AVAILABLE_INSPECTED";
    return a.deficientAtAssignment ? !!(a.acknowledgementActorId && a.acknowledgementAt) : true;
  };
  const roomReady = rooms.length > 0 && rooms.every(isReady);
  const h1 = (entry.handoffs ?? []).find((h) => h.handoffType === "H1");
  const h1Ok = entry.walkInCompressed === true || !h1 || h1.state === "FULFILLED" || h1.state === "CLOSED";
  const isVip = !!g?.vipTier?.trim();
  const gd = opts?.guestDetails;
  // In the order the page reads (2026-09-25): the document and the guests, the registration
  // card, the money, the VIP notice, then the rooms and their keys. The handoff is Arrival's and
  // has no section here.
  const refundLine = (opts?.refundWaiting ?? 0) > 0 ? [{ label: "The refund waiting: recorded by the FOM or GM", met: false, card: "advance" }] : [];
  return [
    ...refundLine,
    ...(opts?.idWaived
      ? [{ label: "Check-in without ID approved", met: true, card: "identity" }]
      : [
          { label: "Identity verified", met: opts?.identityVerified ?? false, card: "identity" },
          ...(gd && !gd.vipExempt
            ? [{ label: `Guest details recorded (${gd.filledSlots}/${gd.totalSlots})`, met: gd.satisfied, card: "identity" }]
            : []),
        ]),
    ...(opts?.ageMismatches && opts.ageMismatches.rows.length
      ? [
          {
            label: opts.ageMismatches.fomMay
              ? `Dates of birth that do not fit their rows (${opts.ageMismatches.rows.join(", ")}) — put right, or say why at check-in`
              : `Dates of birth fit their rows — ${opts.ageMismatches.rows.join(", ")}`,
            met: opts.ageMismatches.fomMay,
            card: "identity",
          },
        ]
      : []),
    ...(opts && "registrationConfirmed" in opts
      ? [{ label: "Registration confirmed", met: !!opts.registrationConfirmed, card: "registration" }]
      : []),
    { label: "Advance reconciled", met: entry.folio?.advancePaymentReconciliationComplete === true, card: "advance" },
    ...(opts?.balance?.promisedAtCheckIn
      ? [{ label: "The rest of the bill — paid, or the FOM's word", met: opts.balance.gateMet, card: "advance" }]
      : []),
    // A line, and a section, only on a VIP's booking (2026-10-29) — nothing to do on any other.
    ...(isVip ? [{ label: "VIP arrival notified", met: (entry.vipArrivalNotifications ?? []).length > 0, card: "vip" }] : []),
    {
      card: "rooms",
      label: rooms.length > 1 ? `All ${rooms.length} rooms assigned & ready` : "Room assigned & ready",
      met: roomReady,
    },
    ...(opts?.keys ? [{ label: opts.keys.label, met: opts.keys.met, card: "rooms" }] : []),
    { label: "Handoff fulfilled", met: h1Ok },
  ];
}

// (2026-09-17) `localTodayYmd()` lived here: "the desk sits in the hotel, so this is the hotel
// day". That assumption was the bug — a desk's clock is whatever its machine is set to. The
// hotel's day now comes from the server via `useHotelDay()`; nothing on the desk computes it.

/**
 * The day the stay really ends (2026-08-22): the early-departure date when one is recorded (and
 * earlier than booked), else the frozen checkout, else the intake one. Mirrors the backend
 * `effectiveCheckOutDate()` — keep the two in step.
 */
export function effectiveCheckOutIso(entry: EntryDetail): string | null {
  const booked = entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate ?? null;
  const actual = entry.actualCheckOutDate ?? null;
  if (actual && (!booked || actual.slice(0, 10) < booked.slice(0, 10))) return actual;
  return booked;
}

/**
 * True while the HOTEL's today is before the (effective) checkout day — leaving now would be an
 * early departure. `hotelToday` comes from `useHotelDay()`; `null` means it isn't known yet,
 * and so is the answer — callers hold the decision rather than guess.
 */
export function departureWouldBeEarly(entry: EntryDetail, hotelToday: string | null): boolean | null {
  const co = effectiveCheckOutIso(entry);
  if (!co) return false;
  if (!hotelToday) return null;
  return hotelToday < co.slice(0, 10);
}

function shortDayLabel(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? iso.slice(0, 10) : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

/** S7 exit readiness (SIG-S7) — derivable gates before checkout prep (S8). Night audit is reported separately. */
export function s7Readiness(
  entry: EntryDetail,
  hotelToday: string | null = null,
  /** A room removal waiting for an answer (2026-12-01) — mirrors ROOM_REMOVAL_AWAITS_APPROVAL. */
  opts?: { removalWaiting?: string[] | null },
): Precondition[] {
  const folio = entry.folio;
  // Policy 36 (2026-08-22): the standard checkout is for a guest who slept every booked night. Before
  // the booked checkout day the gate stays locked and the Stay step offers the governed early
  // departure (GM), which shortens the stay — after which this line is met on its own.
  const checkOutIso = effectiveCheckOutIso(entry);
  const early = departureWouldBeEarly(entry, hotelToday);
  const checkoutLine: Precondition = early === null
    ? // Until the server says what day it is, the gate stays shut — fail closed, never guess.
      { label: "Checking today's date at the hotel…", met: false }
    : entry.earlyDeparture
    ? { label: `Early departure recorded — checkout ${shortDayLabel(entry.earlyDeparture.departureDate)}`, met: !early }
    : checkOutIso
      ? {
          label: early
            ? `Booked checkout is ${shortDayLabel(checkOutIso)} — leaving earlier is an early departure (GM, Stay step)`
            : `Booked checkout day reached (${shortDayLabel(checkOutIso)})`,
          met: !early,
        }
      : { label: "Checkout date on file", met: false };
  const h4 = (entry.handoffs ?? []).find((h) => h.handoffType === "H4");
  const h4Init = !!h4 && !h4.rejectedAt && ["CREATED", "ACCEPTED", "FULFILLED", "CLOSED"].includes(h4.state);
  // Leaving today: the backend raises and fulfils the pre-checkout handoff itself at the move
  // (AC-S7-16), so the desk must not wait for it (2026-09-18).
  const leavingToday = !!hotelToday && !!checkOutIso && checkOutIso.slice(0, 10) === hotelToday;
  // Every room of the stay, not only the first (2026-09-19). An open fault does not hold the move —
  // it is carried to check-out (AC-S7-14), where the inspection records it — but the line says so.
  const deficient = Array.from(
    new Map(
      (entry.roomAssignments ?? []).flatMap((a) => (a.room?.deficientConditionRecords ?? []).map((d) => [d.id, d] as const)),
    ).values(),
  );
  const deficientFinal =
    deficient.length === 0 ||
    deficient.every((d) => ["RESOLVED", "UNRESOLVED", "DEFICIENT_UNRESOLVED_AT_CHECKOUT"].includes(d.status));
  const openFaults = deficient.filter((d) => d.status === "UNRESOLVED" || d.status === "DEFICIENT_UNRESOLVED_AT_CHECKOUT").length;
  const openDisputes = (entry.disputes ?? []).filter((d) => d.status === "OPEN" || d.status === "IN_PROGRESS");
  return [
    checkoutLine,
    { label: "Folio is live", met: folio?.state === "LIVE", card: "folio" },
    { label: "Charges posted", met: (folio?.lines ?? []).length > 0, card: "folio" },
    {
      card: "departments",
      label:
        !h4Init && leavingToday
          ? "Pre-checkout handoff — raised at the move (leaving today)"
          : h4?.state === "ESCALATED" && !h4.rejectedAt
            ? "Pre-checkout handoff — not accepted in time, accept it"
            : "Pre-checkout handoff started",
      met: h4Init || leavingToday,
    },
    {
      // Off the page since 2026-10-29 (a pop-up from the step line) — read with the departments.
      card: "departments",
      label: openFaults
        ? `${openFaults} open fault${openFaults === 1 ? "" : "s"} — carried to check-out, recorded at the inspection`
        : "Deficiencies resolved",
      met: deficientFinal,
    },
    { label: "No open disputes", met: openDisputes.length === 0, card: "folio" },
    ...(opts?.removalWaiting?.length
      ? [
          {
            label: `Removing ${opts.removalWaiting.length === 1 ? `Room ${opts.removalWaiting[0]}` : `Rooms ${opts.removalWaiting.join(", ")}`} answered`,
            met: false,
            todo: "A room removal waits for an answer — move on once it is answered, or take the ask back",
          },
        ]
      : []),
  ];
}

export function canProgressS7(entry: EntryDetail, nightAuditOk: boolean, hotelToday: string | null, opts?: { removalWaiting?: string[] | null }): boolean {
  return entry.currentStage === "S7" && nightAuditOk && s7Readiness(entry, hotelToday, opts).every((c) => c.met);
}

/** S8 exit readiness (SIG-S8) — gates before settlement & close (S9). H5 is auto-created on progress. */
export function s8Readiness(
  entry: EntryDetail,
  opts: {
    inspections?: { allRecorded: boolean; inspectedCount: number; rooms: unknown[] } | null;
    /** The damage the inspections found (2026-10-26): listed only when there is some. */
    damage?: { any: boolean; unanswered: string[] } | null;
    /** The backend's answer to "has the guest left every room" (2026-11-24) — wins over the flags below. */
    roomsReleased?: { allReleased: boolean } | null;
    /** Checked in without ID (2026-12-01): the details on file, or the GM's word to leave without
     *  them — the server's `checkOutMet`, as IDS_NOT_COLLECTED. Only given when checked in without. */
    ids?: { met: boolean } | null;
  } = {},
): Precondition[] {
  const folio = entry.folio;
  const keyReturn = (entry.keyReturnRecords ?? [])[0];
  const inspection = (entry.roomInspectionRecords ?? [])[0];
  // One inspection per room (2026-10-26): the backend's own list when it has answered, else the
  // booking's rows as before (the line waits for the answer rather than guessing a room count).
  const insp = opts.inspections;
  const inspectionLine: Precondition = insp
    ? {
        label: insp.rooms.length > 1 ? `Rooms inspected or put off (${insp.inspectedCount}/${insp.rooms.length})` : "Room inspection recorded",
        met: insp.allRecorded,
        card: "rooms",
      }
    : { label: "Room inspection recorded", met: !!inspection, card: "rooms" };
  const h4 = (entry.handoffs ?? []).find((h) => h.handoffType === "H4");
  const openDisputes = (entry.disputes ?? []).filter((d) => d.status === "OPEN" || d.status === "IN_PROGRESS");
  // EVERY distinct room must be released (2026-08-17 — the old check read only the first
  // assignment's room, so a multi-room booking could show green with rooms still occupied).
  // DEPARTED_CLEAN counts too: housekeeping may already have turned a room by the time the
  // operator looks. Ticks itself when settlement fires the physical departure.
  const distinctRooms = Array.from(
    new Map((entry.roomAssignments ?? []).map((a) => [a.roomId, a.room])).values(),
  );
  // The backend's answer reads the booking's own record (2026-11-24): a room cleaned, or taken by the
  // next guest, after this booking settled stays released. The flags are only the stand-in until it
  // answers.
  const roomsReleased = opts.roomsReleased
    ? opts.roomsReleased.allReleased
    : distinctRooms.length > 0 &&
      distinctRooms.every(
        (r) => r?.currentClaimState === "DEPARTED_DIRTY" || r?.currentClaimState === "DEPARTED_CLEAN",
      );
  // In the order the desk works them (2026-10-30): the keys back and each room inspected first — a
  // damage found is answered before the bill is settled (Policy 81) — then the bill, which releases
  // the rooms, then the departure handed over.
  return [
    {
      card: "keys",
      label: "Keys returned",
      met: !!keyReturn && (keyReturn.countReconciled || !!keyReturn.reconciliationNote),
    },
    inspectionLine,
    ...(opts.damage?.any ? [{ label: "Damage answered", met: opts.damage.unanswered.length === 0, card: "damage" } as Precondition] : []),
    // The company's bill waits for its PO, or the word that they gave none (2026-12-10) — listed only
    // while the bill is open and owes, as the backend asks it (enforceCompanyPoAnsweredForBill).
    ...(folioOpenAndOwes(folio) && companyPoAsked(entry) && isCompanyShare(folio?.billingModel)
      ? [{ label: `${companyNameOf(entry)}'s PO, or that they gave none`, met: companyPoAnswered(entry), card: "settle" } as Precondition]
      : []),
    // A written-off folio owes nothing and leaves Check-out too (Policy 33, 2026-10-12).
    { label: "Folio settled", met: folio?.state === "SETTLED" || folio?.state === "OUTSTANDING" || folio?.state === "WRITTEN_OFF", card: "settle" },
    {
      label:
        distinctRooms.length > 1 ? "Rooms released to housekeeping" : "Room released to housekeeping",
      met: roomsReleased,
      card: "settle",
    },
    { label: "Departure handoff done", met: !!h4 && (h4.state === "FULFILLED" || h4.isAutoFulfilled === true), card: "handoff" },
    ...(opts.ids ? [{ label: "ID documents collected, or the GM's word", met: opts.ids.met } as Precondition] : []),
    { label: "No open disputes", met: openDisputes.length === 0 },
  ];
}

/** The bill is still open and something is owed on it — a comparison with the server's figure only. */
function folioOpenAndOwes(folio: EntryDetail["folio"] | null | undefined): boolean {
  if (!folio) return false;
  if (folio.state === "SETTLED" || folio.state === "OUTSTANDING" || folio.state === "WRITTEN_OFF") return false;
  return Number(folio.outstandingBalance ?? 0) > 0;
}

export function canProgressS8(entry: EntryDetail, opts: Parameters<typeof s8Readiness>[1] = {}): boolean {
  return entry.currentStage === "S8" && s8Readiness(entry, opts).every((c) => c.met);
}

// The seal's checks are the backend's own: GET /api/entries/:id/closure-readiness (useClosureReadiness).

export function stepStateFor(order: number, currentOrder: number): StepState {
  if (order < currentOrder) return "done";
  if (order === currentOrder) return "cur";
  return "future";
}

/**
 * One thing a step still needs before the booking can move on.
 *
 * `card` names the section on screen where it is done (2026-09-25) — the side panel numbers the
 * list, each card carries its number, and a card whose turn has not come says which item it is
 * waiting for. An item with no card is one the step inherits from an earlier step; it is listed
 * apart rather than numbered, since there is nothing here to press.
 */
export type Precondition = {
  label: string;
  met: boolean;
  card?: string;
  /** A section's changes on screen, not saved yet (2026-10-27) — holds the move until saved. */
  unsaved?: boolean;
  /** What to do about it, said beside Set up's move while it waits (2026-11-05). */
  todo?: string;
};

/** Real-state preconditions surfaced in the gate bar for each step. */
export function preconditionsFor(entry: EntryDetail, step: DeskStep, hotelToday: string | null = null): Precondition[] {
  const fin = deriveFinancials(entry);
  const quote = activeQuotation(entry);
  switch (step.key) {
    case "inquiry":
      return [
        {
          label: "Configuration chosen",
          met: !!(entry.availabilityConfigs ?? []).some((c) => c.optionSelected),
        },
      ];
    case "quote":
      // Generated, not sent — emailing the quote is optional and never gates the step.
      return [{ label: "Quote generated", met: !!quote }];
    case "setup":
      return s3Readiness(entry);
    case "confirm":
      return [{ label: "Booking confirmed & frozen", met: fin.frozen }];
    case "arrival":
      return s5Readiness(entry, hotelToday);
    case "checkin":
      return fin.folio.state === "Live" || fin.folio.state === "Settled"
        ? [{ label: "Checked in · folio live", met: true }]
        : s6Readiness(entry);
    case "stay":
      return s7Readiness(entry, hotelToday);
    case "checkout":
      return s8Readiness(entry);
    case "closed":
      return [{ label: "Stay sealed", met: !!entry.closedAt || entry.status === "CLOSED" }];
    default:
      return [];
  }
}

export { DESK_STEPS };

/**
 * Why the rooms saved at Inquiry no longer fit the stay as it stands — or null when they do
 * (2026-10-27: the stay was changed after the rooms were chosen and the house read as done). The
 * mirror of the backend's `pickDoesNotFitStay` (back_end policies/01-availability/
 * p01-s1-exit-preferred-configuration-and-room-eligibility.ts), which refuses the move to
 * Negotiation on the same rule — keep the two in step.
 */
export function pickFitsStay(
  optionSelected: unknown,
  entry: { checkInDate?: string | null; checkOutDate?: string | null; numberOfRooms?: number | null },
  searchCriteria: unknown,
): string | null {
  const ci = entry.checkInDate?.slice(0, 10);
  const co = entry.checkOutDate?.slice(0, 10);
  if (!ci || !co) return null;
  const nights: string[] = [];
  for (let t = Date.parse(`${ci}T00:00:00Z`); t < Date.parse(`${co}T00:00:00Z`) && nights.length < 366; t += 86_400_000) {
    nights.push(new Date(t).toISOString().slice(0, 10));
  }
  const want = Math.max(1, entry.numberOfRooms ?? 1);
  const rooms = (n: number) => `${n} room${n === 1 ? "" : "s"}`;
  const day = (iso: string) => {
    const d = new Date(`${iso}T00:00:00Z`);
    return `${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]}`;
  };
  const opt = optionSelected as { perNight?: Array<{ date: string; roomIds?: unknown[] }>; roomIds?: unknown[]; roomId?: string } | null;
  if (!opt) return null;
  if (Array.isArray(opt.perNight) && opt.perNight.length > 0) {
    const byNight = new Map(opt.perNight.map((n) => [String(n.date).slice(0, 10), Array.isArray(n.roomIds) ? n.roomIds.length : 0]));
    const outside = [...byNight.keys()].filter((d) => !nights.includes(d)).sort();
    const missing = nights.filter((d) => !byNight.has(d) || byNight.get(d) === 0);
    const wrong = nights.filter((d) => byNight.has(d) && byNight.get(d)! > 0 && byNight.get(d) !== want);
    if (missing.length) return `no room is chosen for ${missing.map(day).join(", ")}`;
    if (outside.length) return `rooms are still chosen for ${outside.map(day).join(", ")}, which is no longer part of the stay`;
    if (wrong.length) {
      const had = byNight.get(wrong[0])!;
      return `${rooms(had)} ${had === 1 ? "is" : "are"} chosen for ${wrong.map(day).join(", ")} — ${rooms(want)} a night are asked now`;
    }
    return null;
  }
  const sc = (searchCriteria ?? {}) as { checkInDate?: unknown; checkOutDate?: unknown };
  const sci = typeof sc.checkInDate === "string" ? sc.checkInDate.slice(0, 10) : null;
  const sco = typeof sc.checkOutDate === "string" ? sc.checkOutDate.slice(0, 10) : null;
  if (sci && sco && (sci !== ci || sco !== co)) return `the rooms were chosen for ${day(sci)} → ${day(sco)}, and the stay is now ${day(ci)} → ${day(co)}`;
  const count = Array.isArray(opt.roomIds) ? opt.roomIds.length : opt.roomId ? 1 : 0;
  if (count !== want) return `${rooms(count)} ${count === 1 ? "is" : "are"} chosen — ${rooms(want)} are asked now`;
  return null;
}
