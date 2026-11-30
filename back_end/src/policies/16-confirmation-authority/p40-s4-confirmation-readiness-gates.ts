import { notAtStepWords } from "../../lib/plain-words.js";
import { HoldState, InvoiceState, Stage } from "@prisma/client";
import { StageGateBlockedError } from "../../lib/errors.js";
import { replySettled } from "../../lib/guest-reply-settings.js";

/** SIG-S4: entry must be at S3 before reservation confirmation. */
export function enforceEntryAtS3ForReservationConfirmation(input: { currentStage: Stage }) {
  if (input.currentStage === Stage.S3) return;
  throw new StageGateBlockedError(notAtStepWords("S3", input.currentStage), "NOT_AT_S3");
}

/** SIG-S4: active segment must have an ACCEPTED quotation. Spec-strict form — see below. */
export function enforceAcceptedQuotationPresentForS4Confirmation(input: { hasAcceptedQuotation: boolean }) {
  if (input.hasAcceptedQuotation) return;
  throw new StageGateBlockedError("The guest has not accepted the quotation yet — record their answer first", "NO_ACCEPTED_QUOTATION");
}

/**
 * SIG-S4: active segment must have a quotation to freeze terms from.
 *
 * Relaxed from the ACCEPTED-only form above per the operator's generate-vs-send ruling
 * (2026-07-28) — see `p07-quotation-generated-for-s2-exit` for the reasoning. Relaxing S2→S3
 * alone would have been pointless: the booking would clear S2 and then jam at the freeze.
 *
 * The commercial basis is still whichever quotation `resolveOperativeQuotation` picks, which
 * prefers ACCEPTED whenever one exists — so a booking the guest did accept freezes exactly the
 * terms it always did. Only the never-sent case behaves differently, and there the alternative
 * was being unable to confirm at all.
 */
export function enforceQuotationPresentForS4Confirmation(input: { hasQuotation: boolean }) {
  if (input.hasQuotation) return;
  throw new StageGateBlockedError(
    "There is no quotation for this booking yet — save the table at Negotiation to make one",
    "NO_QUOTATION_GENERATED",
  );
}

/** Policy 31 — provisional folio must exist before confirmation (this slice). */
export function enforceProvisionalFolioPresentForS4Confirmation(input: { folio: unknown | null | undefined }) {
  if (input.folio) return;
  throw new StageGateBlockedError("This booking has no bill yet — set who pays at Set up first", "MISSING_FOLIO");
}

/** Policy 33 — billing model fixation (latest transition) required before confirmation. */
export function enforceBillingModelFixatedForS4Confirmation(input: { billingModel: unknown | null | undefined }) {
  if (input.billingModel) return;
  throw new StageGateBlockedError("Who pays is not set yet — set it at Set up first", "MISSING_BILLING_MODEL");
}

/** Policy 33 — at least one proforma invoice on folio before confirmation (slice default; waive not implemented). */
export function enforceProformaInvoicePresentForS4Confirmation(input: { hasProformaInvoice: boolean }) {
  if (input.hasProformaInvoice) return;
  throw new StageGateBlockedError("There is no proforma yet — make it at Set up first", "MISSING_PROFORMA_INVOICE");
}

/**
 * Policy 33 (2026-07-28) — once a guest has actually PAID an advance, the proforma invoice
 * must have been DISPATCHED to them before the reservation can be confirmed.
 *
 * Business rule: money changing hands has to be documented to the guest. The moment any
 * advance payment lands on the folio, a merely DRAFT proforma is not enough — the guest is
 * owed the invoice their payment sits against.
 *
 * The trigger is the amount RECEIVED, deliberately not what is asked. Those come apart in
 * practice: nothing may be asked of a booking and the guest still chooses to pay something up
 * front. That voluntary payment
 * needs documenting exactly as much as a demanded one does.
 *
 * A proforma counts as dispatched once `dispatchedAt` is set or its state has moved past
 * DRAFT. A SUPERSEDED proforma that HAD been dispatched still counts (2026-08-12, room-change
 * ruling): the gate exists so money changing hands is documented, and a bill that actually went
 * out documented it — superseding it later (a re-entry supersedes every pending proforma, and
 * the room-change walk deliberately re-issues nothing) does not undo the documentation. Only a
 * superseded row that never went out (a replaced draft) stays ignored — it documented nothing.
 */
export function enforceProformaDispatchedWhenAdvancePaid(input: {
  proformaInvoices: Array<{ state: InvoiceState; dispatchedAt: Date | null }>;
  totalAdvanceReceived: number;
}) {
  if (!(input.totalAdvanceReceived > 0)) return; // nothing paid yet → dispatch optional
  const dispatched = input.proformaInvoices.some(
    (i) =>
      i.dispatchedAt != null ||
      (i.state !== InvoiceState.DRAFT && i.state !== InvoiceState.SUPERSEDED),
  );
  if (dispatched) return;
  throw new StageGateBlockedError(
    `Nu ${input.totalAdvanceReceived.toFixed(2)} of advance is received, but the proforma has not gone to the guest — send it first, then reserve`,
    "PROFORMA_INVOICE_NOT_DISPATCHED",
  );
}

/**
 * Policy 33 refinement (2026-07-31, operator ruling) — once the proforma has actually been
 * DISPATCHED to the guest, the guest's answer must be RECORDED before the reservation can be
 * confirmed.
 *
 * This narrows the 2026-07-28 "acceptance is evidence, never a gate" ruling for exactly one
 * boundary: engaging the guest creates an open question ("do you accept this bill?"), and the
 * freeze must not outrun the answer. The generate-vs-send rule itself is untouched — a proforma
 * that was generated but never sent still confirms without any acknowledgement, because there is
 * no outstanding question to answer.
 *
 * Gate input is the LATEST dispatched proforma communication: a re-issued proforma opens a fresh
 * question, so an answer recorded against an earlier revision does not carry forward. A TIMED_OUT
 * window does not satisfy the gate either — timing out records no answer; the desk captures a
 * late response (p52 allows it) and that is what unblocks the freeze.
 */
export function enforceDispatchedProformaGuestAnswerRecordedForS4Confirmation(input: {
  latestDispatchedProformaComm: { acknowledgementStatus: string | null } | null;
}) {
  const comm = input.latestDispatchedProformaComm;
  if (!comm) return; // never sent → nothing the guest was asked to answer
  if (replySettled(comm.acknowledgementStatus)) return;
  throw new StageGateBlockedError(
    "The proforma went to the guest — record their answer to it first, then reserve",
    "PROFORMA_GUEST_ANSWER_NOT_RECORDED",
  );
}

/**
 * Policy 26 — committed hold present, PLACED, and has at least one room bound. Multi-room-safe:
 * accepts either the legacy `roomId` field OR the per-night `perNightBreakdown` snapshot as
 * evidence that at least one room is held. Rejecting a booking because roomId happens to be
 * NULL when the hold is per-night would be wrong — the perNightBreakdown IS the room binding.
 */
export function enforceCommittedHoldReadyForS4Confirmation(input: {
  hold:
    | {
        state: HoldState;
        roomId: string | null;
        perNightBreakdown?: unknown;
        expiresAt?: Date | null;
      }
    | null
    | undefined;
}) {
  if (!input.hold) throw new StageGateBlockedError("The rooms are not blocked yet — block them first (Move to Reserve does it)", "MISSING_COMMITTED_HOLD");
  if (input.hold.state !== HoldState.PLACED) {
    throw new StageGateBlockedError("The rooms are not blocked for this pass — block them again first", "HOLD_NOT_PLACED");
  }
  // The rooms are still held past the block's time, but the FOM or GM decides what happens next
  // (2026-11-05): cancel the booking, release the rooms, or give it a new time.
  if (input.hold.expiresAt && input.hold.expiresAt.getTime() <= Date.now()) {
    throw new StageGateBlockedError(
      "This booking's block time has ended. The FOM or GM talks to the guest, then cancels the booking, releases the rooms or sets a new block time.",
      "BLOCK_TIME_ENDED",
    );
  }
  // Multi-room accept: either legacy roomId OR at least one room in the per-night snapshot.
  const hasRoomId = typeof input.hold.roomId === "string" && input.hold.roomId.length > 0;
  let hasPerNightRoom = false;
  const breakdown = input.hold.perNightBreakdown as
    | Array<{ roomIds?: Array<{ roomId?: string }> }>
    | null
    | undefined;
  if (Array.isArray(breakdown)) {
    for (const night of breakdown) {
      for (const r of night.roomIds ?? []) {
        if (typeof r?.roomId === "string" && r.roomId.length > 0) {
          hasPerNightRoom = true;
          break;
        }
      }
      if (hasPerNightRoom) break;
    }
  }
  if (!hasRoomId && !hasPerNightRoom) {
    throw new StageGateBlockedError("The block has no room on it — block the rooms again first", "HOLD_MISSING_ROOM");
  }
}
