import { FolioState, Stage } from "@prisma/client";
import { PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { replySettled } from "../../lib/guest-reply-settings.js";

/**
 * Policy 80 — interim payments and stay extensions at S7 (2026-08-21, operator ruling).
 *
 * Mid-stay money follows the S3 order exactly: the bill (INTERIM invoice) goes out, the guest's
 * answer is recorded, then the money is taken — and a stay extension commits only AFTER that
 * money is in. These gates are the teeth; the desk mirrors them as locks with hints.
 */

/** An interim payment is in-stay money: the folio must be LIVE and the booking in-house (S7). */
export function enforceInterimPaymentStage(input: { currentStage: Stage; folioState: FolioState }) {
  if (input.currentStage !== Stage.S7) {
    throw new PolicyGateBlockedError(
      "INTERIM_PAYMENT_OUTSIDE_STAY",
      "A mid-stay payment is taken at Stay — before check-in it is the advance, at check-out the bill is settled",
    );
  }
  if (input.folioState !== FolioState.LIVE) {
    throw new PolicyGateBlockedError("FOLIO_NOT_LIVE", "A mid-stay payment needs the bill open");
  }
}

/** The interim invoice must have been DISPATCHED before money is recorded against it. */
export function enforceInterimInvoiceDispatchedBeforePayment(input: {
  invoice: { state: string; dispatchedAt: Date | string | null } | null;
}) {
  if (input.invoice && input.invoice.state !== "SUPERSEDED" && input.invoice.dispatchedAt != null) return;
  throw new PolicyGateBlockedError(
    "INTERIM_INVOICE_NOT_DISPATCHED",
    "Send the mid-stay bill to the guest first, then record the payment",
  );
}

/** …and the guest's answer to it must be on record (p52 capture — verbal or written; a late answer counts). */
export function enforceInterimGuestAnswerRecordedBeforePayment(input: {
  latestDispatchedInterimComm: { acknowledgementStatus: string | null } | null;
}) {
  const comm = input.latestDispatchedInterimComm;
  if (!comm) return;
  if (replySettled(comm.acknowledgementStatus)) return;
  throw new PolicyGateBlockedError(
    "INTERIM_GUEST_ANSWER_REQUIRED",
    "Record the guest's answer to the mid-stay bill first, then the payment",
  );
}

/** A stay extension commits only once its interim payment is in (operator ruling 2026-08-21). */
export function enforceExtensionPaidBeforeCommit(input: {
  extensionState: string;
  interimState: string | null;
  /**
   * False when the extension asked nothing now (2026-11-25, operator: "need option to not pay and pay
   * during the last check out"): it has no mid-stay bill, and the extra nights go on the bill for
   * check-out. Older requests always carry one.
   */
  paymentAsked?: boolean;
}) {
  if (input.extensionState === "COMMITTED") {
    throw new ValidationError("This extension has already been committed");
  }
  if (input.extensionState === "LAPSED" || input.extensionState === "WITHDRAWN") {
    throw new ValidationError(`This extension was ${input.extensionState === "LAPSED" ? "let go" : "cancelled"} — ask for it again`);
  }
  if (input.paymentAsked === false) {
    if (input.extensionState !== "REQUESTED") throw new ValidationError("This extension is already under way");
    return;
  }
  if (input.extensionState !== "PAID" || input.interimState !== "PAID") {
    throw new PolicyGateBlockedError(
      "EXTENSION_PAYMENT_PENDING",
      "The extension's payment is not recorded yet — take it first, then extend the stay",
    );
  }
}
