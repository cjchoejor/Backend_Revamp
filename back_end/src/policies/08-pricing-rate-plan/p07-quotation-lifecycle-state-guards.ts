import { QuotationState } from "@prisma/client";
import { PolicyGateBlockedError, StateTransitionError } from "../../lib/errors.js";

/**
 * Policy 7 — Quotation lifecycle (StateTransitionError envelope preserved).
 */

/**
 * Once a proforma invoice exists on the current segment, the quotation is FINAL (2026-08-06,
 * operator ruling): the proforma is the billing document built on the quote's terms, so
 * renegotiating the quote in place would leave the guest billed on figures the quote no longer
 * says. From that point the formal path is the S3→S2 re-entry — a new segment with a fresh
 * quote and a fresh proforma. The caller resolves the live proforma (DB read); this guard only
 * rules on it. Stable code so frontends can pattern-match.
 */
export function enforceQuotationNotLockedByProforma(input: { liveProformaId: string | null }) {
  if (!input.liveProformaId) return;
  throw new PolicyGateBlockedError(
    "QUOTATION_LOCKED_BY_PROFORMA",
    `The proforma (${input.liveProformaId}) is made, so the price is fixed — to change it, use Change booking › Renegotiate the price at Set up`,
  );
}

export function enforceQuotationSupersedeAllowedState(input: { state: QuotationState }) {
  if (input.state === QuotationState.ACCEPTED) {
    throw new StateTransitionError("The guest has accepted this quotation, so it can't be replaced — move the booking on to Set up");
  }
  if (input.state === QuotationState.EXPIRED) {
    throw new StateTransitionError("This quotation has run out — save the table again to make a new one");
  }
  if (input.state === QuotationState.SUPERSEDED) {
    throw new StateTransitionError("This quotation was already replaced by a newer version — use that one");
  }
}

export function enforceQuotationInDraftToSend(input: { state: QuotationState }) {
  if (input.state === QuotationState.DRAFT) return;
  throw new StateTransitionError("This quotation has already gone out, been replaced or run out — send the newest version");
}

export function enforceQuotationSentToAccept(input: { state: QuotationState }) {
  if (input.state === QuotationState.SENT) return;
  throw new StateTransitionError("Only a quotation that went to the guest can be accepted — send it first");
}
