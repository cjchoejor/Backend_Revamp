import { notAtStepWords } from "../../lib/plain-words.js";
import { FolioState, InvoiceState, Stage } from "@prisma/client";
import { StageGateBlockedError, ValidationError } from "../../lib/errors.js";

/**
 * Policy 33 — Billing / settlement surfaces (SIG-S9 closure slice).
 */
export function enforceInvoicesDispatchedForS9Closure(input: { draftInvoice: unknown | null | undefined }) {
  if (!input.draftInvoice) return;
  // Named, and a room's own by its room (2026-12-03), so the desk knows which one to send.
  const inv = input.draftInvoice as { id?: string; invoiceNumber?: string | null; roomId?: string | null; billToName?: string | null; metadata?: unknown };
  const ref = inv.invoiceNumber ?? inv.id ?? "";
  const roomNo = (inv.metadata as { roomFace?: { roomNumber?: string } } | null)?.roomFace?.roomNumber;
  const what = inv.roomId ? `Room ${roomNo ?? "?"}'s tax invoice ${ref}${inv.billToName ? ` (made out to ${inv.billToName})` : ""}` : ref ? `The tax invoice ${ref}` : "A tax invoice";
  throw new StageGateBlockedError(`${what} has not gone out yet — send it, or record it as handed over, before sealing`, "INVOICE_NOT_DISPATCHED");
}

export function enforceGovernmentInvoicePaymentTrackedForS9Closure(input: {
  billingModel: string;
  latestInvoice: { state: InvoiceState | string } | null | undefined;
}) {
  if (input.billingModel !== "GOVERNMENT") return;
  const inv = input.latestInvoice;
  if (inv && String(inv.state) === InvoiceState.DISPATCHED) {
    throw new StageGateBlockedError("The government's invoice needs its payment recorded before sealing", "GOV_PAYMENT_NOT_TRACKED");
  }
}

export function enforceDirectBillPaymentsMatchedForS9Closure(input: {
  billingModel: string;
  unmatchedInPayment: unknown | null | undefined;
}) {
  if (input.billingModel !== "DIRECT_BILL") return;
  if (input.unmatchedInPayment) {
    throw new StageGateBlockedError("A payment is not matched to an invoice — match it before sealing", "PAYMENT_NOT_MATCHED");
  }
}

export function enforceOutstandingFolioHasW8OrWriteOffForS9Closure(input: {
  folioState: FolioState;
  outstandingBalance: number;
  hasScheduledW8: boolean;
  hasWriteOff: boolean;
}) {
  if (input.folioState !== FolioState.OUTSTANDING) return;
  if (input.outstandingBalance === 0) {
    throw new StageGateBlockedError("The bill reads as owing with nothing owed — close the bill, then seal", "OUTSTANDING_ZERO_BALANCE");
  }
  if (!input.hasScheduledW8 && !input.hasWriteOff) {
    throw new StageGateBlockedError("Money is still owed — record the payment, or write it off, before sealing", "OUTSTANDING_WITHOUT_W8");
  }
}

export function enforceApartmentSecurityDepositResolvedForS9Closure(input: {
  useType: string;
  hasHeldDeposit: boolean;
  hasReturnOrZeroBalanceEvidence: boolean;
}) {
  if (input.useType !== "APARTMENT") return;
  if (!input.hasHeldDeposit) return;
  if (input.hasReturnOrZeroBalanceEvidence) return;
  throw new StageGateBlockedError("The apartment's deposit is not settled yet — give it back or keep it before sealing", "SECURITY_DEPOSIT_NOT_RESOLVED");
}

export function enforcePostStayChargeNotWithinStayWindow(input: {
  checkInDate: Date | null | undefined;
  checkOutDate: Date | null | undefined;
  postedAt: Date;
}) {
  const ci = input.checkInDate;
  const co = input.checkOutDate;
  if (!ci || !co) return;
  if (input.postedAt >= ci && input.postedAt <= co) {
    throw new ValidationError("A charge after the stay is dated after the guest left");
  }
}

export function enforceEntryAtS9ForPostStayCharge(input: { currentStage: Stage }) {
  if (input.currentStage === Stage.S9) return;
  throw new StageGateBlockedError(notAtStepWords("S9", input.currentStage), "NOT_AT_S9");
}
