import { enforceCompanyPoAnsweredForBill } from "../../lib/company-po.js";
import { enforceBookingInvoiceHasCharges } from "../../lib/room-tax-invoices.js";
import { nuWords } from "./checkin-payment-service.js";
import { paperNumber, printedProformaNumber, printedQuotationNumber, proformaNumberOf } from "../../lib/document-numbers.js";
import { cleanPaymentBank } from "../../lib/payment-bank.js";
import { enforceEarlierAdvanceAnswered } from "../../lib/refund-money.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import { resolveSendTo } from "../../lib/send-to.js";
import { guestDisplayName } from "../../lib/guest-display-name.js";
import { CommissionDueStatus, EntryStatus, FolioLineType, FolioState, InvoiceState, InvoiceType, Stage } from "@prisma/client";
import { updateIssuedInvoice } from "../../policies/31-invoice-integrity/p68-invoice-immutability.js";
import { allocateReadableId, READABLE_ID_PREFIXES, allocateFolioLineId } from "../../lib/readable-id.js";
import { cleanPhone } from "../../lib/phone-numbers.js";
import { AppError, MissingConfigurationError, NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { resolveRoomTypesFace } from "../../lib/paper-room-types.js";
import { describeBookingInspections, readBookingInspectionStanding } from "../../lib/room-inspection-standing.js";
import { readBookingDamages, undecidedDamageRooms } from "../../lib/damage-standing.js";
import { enforceDamageDecidedForS9Closure } from "../../policies/36-damage-assessment/p81-damage-assessment-gates.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { getRegistryPolicy } from "../../lib/policy-registry-runtime.js";
import { randomUUID } from "node:crypto";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { recomputeFolioOutstandingBalance } from "../../lib/folio-outstanding-from-payment.js";
import { schedulePaymentFollowUpW8IfOutstanding } from "../../lib/schedule-payment-followup-w8.js";
import { enforceWriteOffConstraints } from "../../policies/13-billing-model/write-off-policy-constraints.js";
import { dispatchStageEmailBestEffort } from "../infrastructure/stage-email-helpers.js";
import { renderFinalInvoiceEmail, renderInterimInvoiceEmail, renderPostStayChargeEmail, renderProformaInvoiceEmail } from "../infrastructure/stage-email-templates.js";
import { postChargeTaxCompanionsTx } from "./s7-folio-lines-service.js";
import { describeInterimPromise, markInterimInvoiceDispatchedTx, type InterimFigures } from "./interim-payment-service.js";
import { resolveChargeRates } from "../infrastructure/compute-stay-charges.js";
import { mulMoney, round2, sumMoneyBy, toDecimal } from "../../lib/money.js";
import { armAdvanceFollowUpTx, describeAdvancePaymentPlan, evaluateAdvancePaymentConditionTx, resolveAdvancePaymentPlan } from "./s3-payment-service.js";
import { formatMoment as formatEmailDate } from "../infrastructure/stage-email-helpers.js";
import { buildFinalInvoiceFigures, generateOrLoadInvoicePdf, loadInvoiceForRender, proformaEmailFigures, renderProformaPdfFace } from "./invoice-pdf-service.js";
import { releaseEntryRoomsToFree } from "../../lib/room-claim-state.js";
import { resolveBillingModelForNewLine } from "../../lib/billing-model-defaults.js";
import { computeOutstandingForBillingModel, listBillingModelBucketsForFolio } from "../../lib/folio-outstanding-per-billing-model.js";
import {
  enforceApartmentSecurityDepositResolvedForS9Closure,
  enforceDirectBillPaymentsMatchedForS9Closure,
  enforceEntryAtS9ForPostStayCharge,
  enforceGovernmentInvoicePaymentTrackedForS9Closure,
  enforceInvoicesDispatchedForS9Closure,
  enforceOutstandingFolioHasW8OrWriteOffForS9Closure,
  enforcePostStayChargeNotWithinStayWindow,
} from "../../policies/13-billing-model/p33-s9-closure-invoice-payment-and-poststay-gates.js";
import { enforceEquipmentReturnResolvedForS9Closure } from "../../policies/01-availability/p01-equipment-return-resolved-for-s9-closure.js";
import { enforceInspectionResolvedForS9Closure } from "../../policies/19-deficient-condition/p51-s9-closure-inspection-resolution.js";
import { enforceNoOpenDisputesForS9Closure } from "../../policies/21-service-recovery-dispute/p54-dispute-gate-stage-progression.js";
import { enforceH5NotBlockingS9Closure } from "../../policies/25-handoff/p63-handoff-lifecycle-gates.js";
import { enforceNoShowDeterminationPresentForS9Closure } from "../../policies/22-no-show/p56-no-show-determination-required-for-s9-closure.js";
import { enforceEntryAtS9ForS9Closure, enforceEntryNotAlreadyClosed } from "../../policies/01-availability/p01-entry-at-s9-for-closure.js";
import {
  enforceInvoiceStateForPaymentTracked,
  enforceInvoiceStateForReconciled,
} from "../../policies/13-billing-model/p33-invoice-payment-state-transitions.js";
import { enforceFolioOutstandingForWriteOff } from "../../policies/13-billing-model/p33-folio-outstanding-for-write-off.js";
import { shouldCreateCommissionDueRecord } from "../../policies/28-commission-production/p68-commission-due-record-creation.js";
import { computeGuestDataRetentionDueAt } from "../../policies/07-guest-data-governance/p18-guest-data-retention.js";
import { enforceNoShowFinancialAmountsNonNegative } from "../../policies/22-no-show/p57-no-show-folio-financial.js";
import { effectiveCheckOutDate, hotelTodayUtc } from "../../lib/stay-dates.js";
import { latestDispatchedInForce, retireSupersededReplyWaitsBestEffort } from "../../lib/reply-waits.js";
import { replySettled } from "../../lib/guest-reply-settings.js";

type DbClient = PrismaClient | Prisma.TransactionClient;

function num(d: Prisma.Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d.toString());
}

async function resolveGuestDataRetentionPeriodDays(db: DbClient): Promise<number> {
  try {
    const v = await requireActiveConfigValue<number>(db as any, "identity.document.retentionPeriodDays");
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  } catch {
    /* use fallbacks below */
  }
  try {
    const map = await requireActiveConfigValue<Record<string, number>>(db as any, "identity.retentionPeriodDays");
    const n = Number(map?.DEFAULT);
    if (Number.isFinite(n) && n > 0) return n;
  } catch {
    /* ignore */
  }
  return 365;
}

export async function listInvoices(prisma: PrismaClient, folioId: string) {
  return prisma.invoice.findMany({ where: { folioId }, orderBy: { createdAt: "desc" } });
}

/** SIG-S9 §8.4 — create a DRAFT final invoice when none was issued at S8 (post-stay / government paths). */
export async function issueInvoiceAtS9(
  prisma: PrismaClient,
  folioId: string,
  actorId: string,
  input: { entryId: string; templateKey?: string; billingModel?: string; actorLevel?: string | null },
) {
  const folio = await prisma.folio.findUnique({ where: { id: folioId }, include: { entry: true } });
  if (!folio?.entry) throw new NotFoundError("Folio");
  if (folio.entryId !== input.entryId) throw new ValidationError("That bill is not this booking's — open the booking again");
  enforceEntryAtS9ForS9Closure({ currentStage: folio.entry.currentStage });
  if (folio.state === FolioState.PROVISIONAL) {
    throw new ValidationError("The bill has no stay charges yet — there is nothing to invoice");
  }

  const targetBucket = input.billingModel?.trim() || null;
  if (targetBucket) {
    const buckets = await listBillingModelBucketsForFolio(prisma, folioId);
    if (!buckets.includes(targetBucket)) {
      throw new ValidationError(
        `Nothing on the bill is ${payerShareWord(targetBucket)} — pick a share that has charges`,
      );
    }
  }

  // A new tax invoice replaces the one in force for the same bill (2026-11-26, operator ruling for
  // a charge corrected after settlement: "a new tax invoice replacing the old one"; the same holds
  // for a charge found after departure). The old one keeps the figures it went out with — one sent
  // on WhatsApp and never made into a PDF is made now — and is marked replaced, pointing at the new.
  // The rooms' own tax invoices may already carry every charge (2026-12-03).
  await enforceBookingInvoiceHasCharges(prisma, folioId, targetBucket);
  // The company's bill waits for its PO, or the desk's word that they gave none (2026-12-10).
  await enforceCompanyPoAnsweredForBill(prisma, input.entryId, targetBucket ?? folio.billingModel);
  // The booking's own invoice is replaced — never a room's own (2026-12-03).
  const earlier = await prisma.invoice.findMany({
    where: { folioId, invoiceType: InvoiceType.FINAL, state: { not: InvoiceState.SUPERSEDED }, billingModel: targetBucket, roomId: null },
    orderBy: { createdAt: "asc" },
  });
  if (earlier.some((i) => i.dispatchedAt && !i.pdfStorageKey)) {
    const { generateOrLoadInvoicePdf } = await import("./invoice-pdf-service.js");
    for (const inv of earlier.filter((i) => i.dispatchedAt && !i.pdfStorageKey)) await generateOrLoadInvoicePdf(prisma, inv.id, actorId);
  }
  const replaces = earlier.map((i) => i.invoiceNumber ?? i.id);

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const invoiceId = await allocateReadableId(tx, "INVOICE" as const, now);
    const totalAmount = targetBucket
      ? await computeOutstandingForBillingModel(tx, folioId, targetBucket)
      : null;
    const created = await tx.invoice.create({
      data: {
        id: invoiceId,
        folioId,
        entryId: input.entryId,
        invoiceType: InvoiceType.FINAL,
        state: InvoiceState.DRAFT,
        templateKey: input.templateKey?.trim() || "final-v1",
        billingModel: targetBucket,
        totalAmount: totalAmount ?? undefined,
        issuedAt: now,
        issuedBy: actorId,
        metadata: {
          basis: "S9 issueInvoice",
          stage: Stage.S9,
          ...(targetBucket ? { billingModel: targetBucket } : {}),
          ...(replaces.length ? { replaces: replaces.join(", "), replacesIds: earlier.map((i) => i.id) } : {}),
        },
      },
    });
    for (const old of earlier) {
      await updateIssuedInvoice(tx, old.id, { state: InvoiceState.SUPERSEDED, supersededById: invoiceId });
      await tx.traceEvent.create({
        data: {
          eventType: "INVOICE.REPLACED",
          actorId,
          actorLevel: (input.actorLevel ?? "L1") as never,
          entityType: "Invoice",
          entityId: old.id,
          operation: "UPDATE",
          timestamp: now,
          stageContext: Stage.S9,
          inquiryId: folio.entry!.inquiryId,
          entryId: input.entryId,
          payload: { oldId: old.id, oldRef: old.invoiceNumber ?? old.id, newId: invoiceId, cause: "NEW_TAX_INVOICE_ISSUED" },
          createdBy: actorId,
        },
      });
    }
    return created;
  });
}

export type InvoiceRecipient = {
  /** The address the email goes to — null when there is none to use (nothing is emailed). */
  to: string | null;
  /** Whom the email greets: the contact person at the agency or company, else the party; else the guest. */
  greetName: string;
  /** Why nothing is emailed, when `to` is null. */
  skipReason: string | null;
};

/**
 * Where a governed invoice email goes (2026-09-18; the default is `resolveSendTo` since
 * 2026-11-07). Every invoice document — the proforma, the interim bill and the tax invoice — is
 * addressed to the agency or company whenever one booked ("To: <party> · For guest: <name>"):
 *   1. the address the desk typed;
 *   2. else the booking's contact person at that party, else the party's own email on file;
 *   3. on a booking with no party, the guest's email, then who is arriving, then the caller.
 * A party-addressed invoice is never mailed to the traveller by default: it carries the party's
 * own negotiated rates. With no address the invoice is still dispatched (the desk hands it over)
 * and the skipped email is traced with its reason. The address it went to is recorded on the
 * invoice, so the desk can say where the bill went.
 */
export async function resolveInvoiceRecipient(
  db: DbClient,
  entryId: string,
  typed?: string | null,
): Promise<InvoiceRecipient> {
  const entry = await db.entry.findUnique({
    where: { id: entryId },
    select: { contactPersonName: true, guestProfile: { select: { title: true, firstName: true, lastName: true } } },
  });
  const guestName = guestDisplayName(entry?.guestProfile) || entry?.contactPersonName?.trim() || "Guest";
  const sendTo = await resolveSendTo(db, entryId);
  // The contact person at the agency or company, else the party; on a direct booking the guest (2026-11-24).
  const greetName = sendTo.greet ?? guestName;
  const typedTo = typed?.trim();
  if (typedTo) return { to: typedTo, greetName, skipReason: null };
  if (sendTo.email) return { to: sendTo.email, greetName, skipReason: null };
  return { to: null, greetName, skipReason: sendTo.party ? "BILLED_PARTY_HAS_NO_EMAIL" : "GUEST_HAS_NO_EMAIL" };
}

async function dispatchInvoiceInner(
  prisma: PrismaClient,
  invoiceId: string,
  actorId: string,
  input?: {
    dispatchedTo?: string;
    nightsEach?: boolean;
    /** A proforma WITH the room types on an agency's or a company's booking (2026-11-13); left out, the booking's default. */
    showRoomTypes?: boolean;
    /** Who is sending, from the verified session (lib/paper-room-types.ts). */
    actorLevel?: string | null;
    /** Sent with the trip's proforma (2026-11-07): its email is the trip's, so none goes from here. */
    viaTripPaper?: { id: string; number: string; channel: "EMAIL" | "WHATSAPP" };
    /** WHATSAPP (2026-11-10): the desk sends it on WhatsApp itself; this records the send and the
     *  number (`dispatchedTo`) and emails nothing. EMAIL, the default, emails it. */
    channel?: "EMAIL" | "WHATSAPP";
    /** Send it again (2026-12-03): an invoice already sent goes out again — the same stored paper. */
    again?: boolean;
  },
) {
  const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
  if (!invoice) throw new NotFoundError("Invoice");
  // Already sent: nothing happens unless the desk asked to send it again (the settlement and the
  // other callers dispatch once; a second call from them must not email the guest twice).
  if (invoice.state !== InvoiceState.DRAFT) return input?.again ? sendInvoiceAgain(prisma, invoice, actorId, input) : invoice;
  // A proforma prints the advance, so it does not go out before the desk says what happens to the
  // money paid before this booking was sent back (2026-11-05).
  if (invoice.invoiceType === "PROFORMA") await enforceEarlierAdvanceAnswered(prisma, invoice.entryId, invoice.folioId);
  // A proforma to an agency or a company names no room type unless the desk may and asked (2026-11-13).
  const hideRoomTypes =
    invoice.invoiceType === "PROFORMA" ? await resolveRoomTypesFace(prisma, invoice.entryId, input?.showRoomTypes, input?.actorLevel) : false;
  if (invoice.invoiceType === "PROFORMA" && invoice.lapsedAt) {
    throw new PolicyGateBlockedError("PROFORMA_LAPSED", "This proforma has run out. Make it again on its card, then send that one.");
  }
  const now = new Date();
  const via = input?.viaTripPaper ?? null;
  const onWhatsApp = !via && input?.channel === "WHATSAPP";
  const whatsAppTo = onWhatsApp ? cleanPhone(input?.dispatchedTo, "The WhatsApp number") : null;
  if (onWhatsApp && !whatsAppTo) throw new ValidationError("Put in the WhatsApp number it was sent to");
  const channel: "EMAIL" | "WHATSAPP" = via?.channel ?? (onWhatsApp ? "WHATSAPP" : "EMAIL");
  // A room's own tax invoice (2026-12-03) goes to the guest it is made out to: to the address the
  // desk typed, never to the agency's or the company's by default (it is not theirs).
  const roomGuestTo = invoice.roomId ? (input?.dispatchedTo ?? invoice.dispatchedTo)?.trim() || null : null;
  const recipient = via
    ? { to: input?.dispatchedTo?.trim() || null, greetName: "", skipReason: null }
    : onWhatsApp
      ? { to: whatsAppTo, greetName: "", skipReason: null }
      : invoice.roomId
        ? { to: roomGuestTo, greetName: invoice.billToName?.trim() || "Guest", skipReason: roomGuestTo ? null : "ROOM_GUEST_HAS_NO_EMAIL" }
        : await resolveInvoiceRecipient(prisma, invoice.entryId, input?.dispatchedTo ?? invoice.dispatchedTo);
  const result = await prisma.$transaction(async (tx) => {
    const updated = await tx.invoice.update({
      where: { id: invoiceId },
      data: {
        state: InvoiceState.DISPATCHED,
        dispatchedAt: now,
        dispatchedBy: actorId,
        dispatchedTo: recipient.to,
        metadata: { ...(invoice.metadata as object | null), dispatchedBy: actorId, dispatchedAt: now.toISOString() } as object,
      },
    });

    // S3 policy: governed PI dispatch must open an acknowledgement loop (W22),
    // and start W34 payment follow-up timers when advance payment is not yet satisfied.
    if (updated.invoiceType === "PROFORMA") {
      const entry = await tx.entry.findUnique({ where: { id: updated.entryId }, include: { folio: { include: { payments: true } } } });
      if (entry?.folio) {
        const ackWindow = await requireActiveConfigValue<Record<string, number>>(tx as any, "acknowledgement.windowPerType");
        const piSeconds = Number((ackWindow as any)?.pi ?? 86400);
        const ackFireAt = new Date(now.getTime() + piSeconds * 1000);

        const engine = await getTimerEngine();
        const commId = await allocateReadableId(tx, "COMMUNICATION" as const, now);
        const comm = await tx.communicationRecord.create({
          data: {
            id: commId,
            entryId: updated.entryId,
            channel,
            // `PROFORMA_INVOICE` has been in the CommunicationType enum all along; this used to
            // write INVOICE_SUPERSEDED_NOTICE as a temporary dodge around a Windows Prisma-generate
            // issue, which mislabelled every PI dispatch and made the ack loop unfindable by type.
            commType: "PROFORMA_INVOICE",
            stageContext: Stage.S3,
            direction: "OUTBOUND",
            sendStatus: "DISPATCHED",
            acknowledgementStatus: "PENDING",
            acknowledgementTimeoutAt: ackFireAt,
            acknowledgementReceivedAt: null,
            actorId,
            contentSummary: via
              ? `Proforma invoice sent with the trip's proforma ${via.number}`
              : onWhatsApp
                ? `Proforma invoice sent on WhatsApp to ${whatsAppTo}`
                : "Proforma invoice dispatched",
            payload: { invoiceId: updated.id, dispatchedTo: updated.dispatchedTo ?? null, roomTypesShown: !hideRoomTypes, ...(via ? { tripPaperId: via.id } : {}) },
            createdBy: actorId,
          },
        });

        const w22JobId = await engine.schedule("ACKNOWLEDGEMENT_WINDOW_W22", { communicationRecordId: comm.id }, { startAfter: ackFireAt });
        await tx.timerRecord.create({
          data: {
            entryId: updated.entryId,
            entityType: "CommunicationRecord",
            entityId: comm.id,
            timerType: "ACKNOWLEDGEMENT_WINDOW_W22",
            timerCode: "ACKNOWLEDGEMENT_WINDOW_W22",
            stageContext: Stage.S3,
            dueAt: ackFireAt,
            firesAt: ackFireAt,
            status: "SCHEDULED",
            createdBy: actorId,
            pgBossJobId: w22JobId,
            payload: { communicationRecordId: comm.id },
          },
        });

        // The one rule the gates read (2026-11-05): this read the hotel-wide amount and ignored
        // what was set on the booking, so a booking asked for an advance was never followed up.
        const advance = await evaluateAdvancePaymentConditionTx(prisma, tx, { entryId: updated.entryId, folioId: entry.folio.id });
        if (!advance.satisfied) {
          await armAdvanceFollowUpTx(tx, { entryId: updated.entryId, invoiceId: updated.id, stage: Stage.S3, now, actorId });
        }
      }
    }

    // INTERIM invoice (2026-08-21): the mid-stay bill opens the SAME answer loop as the
    // proforma, and here the answer IS a gate — Policy 80 refuses the interim payment until the
    // guest's response is on record. The request behind it flips REQUESTED → BILLED.
    if (updated.invoiceType === "INTERIM") {
      const ackWindow = await requireActiveConfigValue<Record<string, number>>(tx as any, "acknowledgement.windowPerType");
      const seconds = Number((ackWindow as any)?.interimInvoice ?? (ackWindow as any)?.pi ?? 86400);
      const ackFireAt = new Date(now.getTime() + seconds * 1000);
      const engine = await getTimerEngine();
      const commId = await allocateReadableId(tx, "COMMUNICATION" as const, now);
      const comm = await tx.communicationRecord.create({
        data: {
          id: commId,
          entryId: updated.entryId,
          channel,
          commType: "INTERIM_INVOICE",
          stageContext: Stage.S7,
          direction: "OUTBOUND",
          sendStatus: "DISPATCHED",
          acknowledgementStatus: "PENDING",
          acknowledgementTimeoutAt: ackFireAt,
          acknowledgementReceivedAt: null,
          actorId,
          contentSummary: onWhatsApp ? `Interim invoice sent on WhatsApp to ${whatsAppTo}` : "Interim invoice dispatched",
          payload: { invoiceId: updated.id, dispatchedTo: updated.dispatchedTo ?? null },
          createdBy: actorId,
        },
      });
      const w22JobId = await engine.schedule("ACKNOWLEDGEMENT_WINDOW_W22", { communicationRecordId: comm.id }, { startAfter: ackFireAt });
      await tx.timerRecord.create({
        data: {
          entryId: updated.entryId,
          entityType: "CommunicationRecord",
          entityId: comm.id,
          timerType: "ACKNOWLEDGEMENT_WINDOW_W22",
          timerCode: "ACKNOWLEDGEMENT_WINDOW_W22",
          stageContext: Stage.S7,
          dueAt: ackFireAt,
          firesAt: ackFireAt,
          status: "SCHEDULED",
          createdBy: actorId,
          pgBossJobId: w22JobId,
          payload: { communicationRecordId: comm.id },
        },
      });
      await markInterimInvoiceDispatchedTx(tx, updated.id, now);
    }

    // FINAL/receipt invoice (2026-08-17, operator request): open the same guest-answer loop
    // as the proforma — a CommunicationRecord + W22 acknowledgement window — so the response
    // to the final bill (especially "I'll pay by X" on an OUTSTANDING balance) is recorded
    // evidence the desk can capture. Evidence only, never a gate: W8 payment follow-up stays
    // the enforcement mechanism for the money itself.
    // Not for a room's own invoice (2026-12-03): the guest pays for the room at the desk, and the
    // booking's own invoice keeps the one answer the after-stay steps wait on.
    if (updated.invoiceType === "FINAL" && !updated.roomId) {
      const entryRow = await tx.entry.findUnique({
        where: { id: updated.entryId },
        select: { currentStage: true },
      });
      const ackWindow = await requireActiveConfigValue<Record<string, number>>(tx as any, "acknowledgement.windowPerType");
      const finalSeconds = Number((ackWindow as any)?.finalInvoice ?? (ackWindow as any)?.pi ?? 86400);
      const ackFireAt = new Date(now.getTime() + finalSeconds * 1000);
      const engine = await getTimerEngine();
      const commId = await allocateReadableId(tx, "COMMUNICATION" as const, now);
      const comm = await tx.communicationRecord.create({
        data: {
          id: commId,
          entryId: updated.entryId,
          channel,
          commType: "FINAL_INVOICE",
          stageContext: entryRow?.currentStage ?? Stage.S9,
          direction: "OUTBOUND",
          sendStatus: "DISPATCHED",
          acknowledgementStatus: "PENDING",
          acknowledgementTimeoutAt: ackFireAt,
          acknowledgementReceivedAt: null,
          actorId,
          contentSummary: onWhatsApp ? `Tax invoice sent on WhatsApp to ${whatsAppTo}` : "Final invoice dispatched",
          payload: { invoiceId: updated.id, dispatchedTo: updated.dispatchedTo ?? null },
          createdBy: actorId,
        },
      });
      const w22JobId = await engine.schedule("ACKNOWLEDGEMENT_WINDOW_W22", { communicationRecordId: comm.id }, { startAfter: ackFireAt });
      await tx.timerRecord.create({
        data: {
          entryId: updated.entryId,
          entityType: "CommunicationRecord",
          entityId: comm.id,
          timerType: "ACKNOWLEDGEMENT_WINDOW_W22",
          timerCode: "ACKNOWLEDGEMENT_WINDOW_W22",
          stageContext: entryRow?.currentStage ?? Stage.S9,
          dueAt: ackFireAt,
          firesAt: ackFireAt,
          status: "SCHEDULED",
          createdBy: actorId,
          pgBossJobId: w22JobId,
          payload: { communicationRecordId: comm.id },
        },
      });
    }

    return updated;
  });

  // NOTE (2026-08-10 operator ruling): dispatching the PI no longer auto-places the committed
  // hold — that moved to `recordPayment` (s3-folio-service), firing when the advance actually
  // arrives (partial counts). The dispatched-but-unpaid bill holds nothing.

  // Phase 3 — outbound invoice email (best-effort, post-tx).
  // PROFORMA → S3 PI email; final invoices (RECEIPT_BASED / FOLIO / etc.) → S8/S9 final invoice email.
  if (!via && !onWhatsApp) await sendInvoiceEmailBestEffort(prisma, actorId, result.id, recipient, { nightsEach: input?.nightsEach === true, hideRoomTypes });

  return result;
}

/**
 * An invoice already sent, sent again (2026-12-03, operator: "an option to email, or save pdf as well,
 * that can happen multiple times"). The same stored paper goes out — by email to the address typed (a
 * room's own invoice: never the party's by default), or recorded as sent on WhatsApp. Its first send
 * stays as it was; each send again is recorded (`INVOICE.SENT_AGAIN`), the email's own record beside it.
 * Before this, "Send again" answered with the invoice and sent nothing.
 */
async function sendInvoiceAgain(
  prisma: PrismaClient,
  invoice: { id: string; entryId: string; invoiceType: string; state: string; invoiceNumber: string | null; roomId: string | null; billToName: string | null; supersededById: string | null; dispatchedTo: string | null },
  actorId: string,
  input: { dispatchedTo?: string; channel?: "EMAIL" | "WHATSAPP"; nightsEach?: boolean; showRoomTypes?: boolean; actorLevel?: string | null },
) {
  const ref = invoice.invoiceNumber ?? invoice.id;
  if (invoice.state === InvoiceState.SUPERSEDED) {
    throw new PolicyGateBlockedError(
      "INVOICE_REPLACED",
      `${ref} was replaced${invoice.supersededById ? ` by ${invoice.supersededById}` : ""} — send the one in force`,
    );
  }
  const channel: "EMAIL" | "WHATSAPP" = input.channel === "WHATSAPP" ? "WHATSAPP" : "EMAIL";
  let to: string;
  if (channel === "WHATSAPP") {
    const phone = cleanPhone(input.dispatchedTo, "The WhatsApp number");
    if (!phone) throw new ValidationError("Put in the WhatsApp number it was sent to");
    to = phone;
  } else {
    const typed = input.dispatchedTo?.trim() || null;
    const r = invoice.roomId
      ? { to: typed, greetName: invoice.billToName?.trim() || "Guest", skipReason: null }
      : await resolveInvoiceRecipient(prisma, invoice.entryId, typed);
    if (!r.to) throw new ValidationError("Type the email address to send it to");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.to)) throw new ValidationError(`"${r.to}" is not an email address`);
    const hideRoomTypes =
      invoice.invoiceType === "PROFORMA" ? await resolveRoomTypesFace(prisma, invoice.entryId, input.showRoomTypes, input.actorLevel) : false;
    await sendInvoiceEmailBestEffort(prisma, actorId, invoice.id, { to: r.to, greetName: r.greetName, skipReason: null }, { nightsEach: input.nightsEach === true, hideRoomTypes });
    to = r.to;
  }
  const entry = await prisma.entry.findUnique({ where: { id: invoice.entryId }, select: { currentStage: true, inquiryId: true } });
  await prisma.traceEvent.create({
    data: {
      eventType: "INVOICE.SENT_AGAIN",
      actorId,
      actorLevel: "SYSTEM",
      entityType: "Invoice",
      entityId: invoice.id,
      operation: "DISPATCH",
      timestamp: new Date(),
      stageContext: entry?.currentStage ?? null,
      inquiryId: entry?.inquiryId ?? null,
      entryId: invoice.entryId,
      payload: { invoiceId: invoice.id, invoiceType: invoice.invoiceType, channel, to, roomId: invoice.roomId, billTo: invoice.billToName },
      createdBy: actorId,
    } as Prisma.TraceEventUncheckedCreateInput,
  });
  return invoice;
}

async function sendInvoiceEmailBestEffort(
  prisma: PrismaClient,
  actorId: string,
  invoiceId: string,
  recipient: InvoiceRecipient,
  face?: { nightsEach?: boolean; hideRoomTypes?: boolean },
) {
  const inv = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      entry: {
        include: {
          guestProfile: true,
          reservation: true,
          // At S3 (PI dispatch) the reservation doesn't exist yet — the accepted quotation
          // carries the nightly rate in commercialTerms. Pull it in as a fallback.
          quotations: { where: { state: "ACCEPTED" }, orderBy: { createdAt: "desc" }, take: 1 },
          // Current segment start — scopes the payment plan the PI email states (2026-08-08).
          segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { startedAt: true } },
        },
      },
      folio: { include: { payments: { where: { paymentDirection: "IN" } } } },
    },
  });
  if (!inv?.entry) return;
  const entry = inv.entry;
  // The greeting follows the document's addressee — the agency or company when one booked.
  const displayName = recipient.greetName;
  // Decimal-safe sum; guest-facing summary; number at boundary for template consumers.
  const paid = Number(sumMoneyBy(inv.folio?.payments ?? [], "amount").toFixed(2));
  // Prefer the frozen reservation dates + rate (authoritative from S4); fall back to the accepted
  // quotation (S3 PI scenario — no reservation yet); final fallback is the entry / invoice totals.
  const ci = entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? new Date();
  // The day the guest left when they left early (2026-11-28), else the booked check-out.
  const co = effectiveCheckOutDate(entry) ?? new Date(ci.getTime() + 86400_000);
  const nights = Math.max(1, Math.round((co.getTime() - ci.getTime()) / 86400_000));

  const quotationTerms = (entry.quotations[0]?.commercialTerms as any) ?? null;
  const quotationNightly = Number(
    quotationTerms?.nightlyRate ?? quotationTerms?.rate ?? quotationTerms?.effectiveRate ?? 0,
  );
  // Decimal-safe divide: `totalAmount / nights`. `nights >= 1` from Math.max above so no div-by-zero.
  const invoiceImpliedNightly = Number(toDecimal(inv.totalAmount).div(nights).toFixed(2));
  const nightlyRate = entry.reservation?.frozenRate
    ? Number(entry.reservation.frozenRate.toString())
    : quotationNightly > 0
      ? quotationNightly
      : invoiceImpliedNightly > 0
        ? invoiceImpliedNightly
        : 0;
  const currency = quotationTerms?.currency ?? "BTN";
  const isPI = inv.invoiceType === InvoiceType.PROFORMA;
  const isInterim = inv.invoiceType === InvoiceType.INTERIM;
  // The FINAL invoice email prints the LEDGER figures — the same pure builder the PDF renders
  // from (2026-08-18). It used to re-derive frozenRate × nights × rooms + tax, a third figure
  // that matched neither the PDF nor the desk's bill.
  const pi = isPI ? await proformaEmailFigures(prisma, invoiceId) : null;
  let breakdown = pi?.breakdown ?? null;
  let amountPaid = paid;
  if (!isPI && !isInterim) {
    const loaded = await loadInvoiceForRender(prisma, invoiceId);
    const { gstRate, serviceChargeRate } = await resolveChargeRates(prisma);
    const fig = buildFinalInvoiceFigures(loaded, { gstRate, svcRate: serviceChargeRate, nights, nightlyRate });
    breakdown = {
      subTotal: fig.subtotal,
      serviceChargeRate,
      serviceCharge: fig.serviceCharge,
      gstRate,
      gst: fig.gstAmount,
      total: fig.totalBeforeAdvance,
    };
    amountPaid = fig.advanceAmount;
  }

  // INTERIM (2026-08-21): the email prints the figures frozen on the interim request — the
  // same ones the PDF prints — never a re-derivation.
  const interimReq = isInterim
    ? await prisma.interimPaymentRequest.findUnique({ where: { invoiceId: inv.id }, include: { stayExtensionRequest: { select: { holdExpiresAt: true, state: true } } } })
    : null;
  const interimFigures = (interimReq?.figures ?? null) as InterimFigures | null;
  const interimPromise = interimReq ? describeInterimPromise(interimReq, formatEmailDate) : null;
  const content = isInterim
    ? renderInterimInvoiceEmail({
        guestDisplayName: displayName,
        invoiceRef: inv.id,
        kind: interimReq?.kind ?? "LONG_STAY",
        checkInDate: interimFigures?.checkIn ? new Date(`${interimFigures.checkIn}T00:00:00.000Z`) : ci,
        checkOutDate: interimFigures?.checkOut ? new Date(`${interimFigures.checkOut}T00:00:00.000Z`) : co,
        currency,
        nightsSlept: interimFigures?.nightsSlept ?? 0,
        nightsToCome: interimFigures?.nightsToCome ?? 0,
        projectedTotal: interimFigures?.projectedTotal ?? Number(toDecimal(inv.totalAmount).toFixed(2)),
        otherChargesSoFar: interimFigures?.otherChargesSoFar ?? 0,
        receivedSoFar: interimFigures?.receivedSoFar ?? paid,
        askLabel: interimFigures?.askLabel ?? "interim payment",
        dueNow: interimFigures?.dueNow ?? Number(toDecimal(inv.totalAmount).toFixed(2)),
        balanceAtCheckout: interimFigures?.balanceAtCheckout ?? 0,
        dueBy: interimPromise ? null : (interimReq?.dueBy ?? null),
        paymentPromise: interimPromise,
        holdExpiresAt:
          interimReq?.stayExtensionRequest && (interimReq.stayExtensionRequest.state === "REQUESTED" || interimReq.stayExtensionRequest.state === "BILLED")
            ? interimReq.stayExtensionRequest.holdExpiresAt
            : null,
      })
    : isPI
    ? renderProformaInvoiceEmail({
        guestDisplayName: displayName,
        invoiceRef: printedProformaNumber(inv),
        checkInDate: ci,
        checkOutDate: co,
        guestCount: entry.reservation?.frozenGuestCount ?? entry.guestCount ?? 1,
        currency,
        breakdown: breakdown!,
        advanceReceived: pi!.advanceReceived,
        paymentCount: pi!.paymentCount,
        advanceAsked: pi!.requiredAdvance != null,
        advanceDueNow: pi!.advanceDueNow,
        advanceDueQualifier: pi!.advanceDueQualifier,
        balanceAtCheckout: pi!.balanceAtCheckout,
        // Real columns only — `ci` is today-defaulted above, and the template must not print a
        // fabricated pay-by date for a dateless entry.
        advanceDueBy: entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? null,
        validUntil: inv.validUntil ?? null,
        // The guest's recorded plan, worded the same way the PDF prints it (2026-08-08).
        paymentPlan: inv.folio
          ? describeAdvancePaymentPlan(
              resolveAdvancePaymentPlan(inv.folio, entry.segments?.[0]?.startedAt ?? null),
              formatEmailDate,
            )
          : null,
      })
    : renderFinalInvoiceEmail({
        guestDisplayName: displayName,
        invoiceRef: inv.id,
        checkInDate: ci,
        checkOutDate: co,
        currency,
        breakdown: breakdown!,
        amountPaid,
      });

  // Generate the invoice PDF and attach it. Idempotent — subsequent dispatches serve the
  // stored file. Failure is non-fatal: the text email still goes out.
  try {
    // The stored PDF is rendered either way — the record. A proforma the desk asked to send with
    // every night named goes out as that copy (2026-10-30).
    const artifact = await generateOrLoadInvoicePdf(prisma, inv.id, actorId);
    // An agency's or a company's proforma names no room type (2026-11-13): drawn fresh, never stored.
    const attached =
      isPI && (face?.nightsEach || face?.hideRoomTypes)
        ? await renderProformaPdfFace(prisma, inv.id, { nightsMode: face?.nightsEach ? "EACH" : "SHORT", hideRoomTypes: face?.hideRoomTypes === true })
        : { filename: artifact.filename, bytes: artifact.bytes };
    content.attachments = [
      {
        filename: attached.filename,
        content: attached.bytes,
        contentType: "application/pdf",
      },
    ];
  } catch (e) {
    await prisma.traceEvent.create({
      data: {
        eventType: "INVOICE.PDF_RENDER_FAILED",
        actorId,
        actorLevel: "SYSTEM",
        entityType: "Invoice",
        entityId: inv.id,
        operation: "ALERT",
        timestamp: new Date(),
        entryId: entry.id,
        payload: { invoiceId: inv.id, invoiceType: inv.invoiceType, error: (e as Error)?.message ?? String(e) },
        createdBy: actorId,
      } as any,
    }).catch(() => {});
  }

  await dispatchStageEmailBestEffort(
    {
      prisma,
      entryId: entry.id,
      actorId,
      inquiryId: entry.inquiryId,
      guestEmail: recipient.to,
      skipReason: recipient.skipReason,
      stage: isPI ? Stage.S3 : isInterim ? Stage.S7 : Stage.S9,
      eventTypePrefix: isPI ? "PROFORMA_INVOICE_EMAIL" : isInterim ? "INTERIM_INVOICE_EMAIL" : "FINAL_INVOICE_EMAIL",
    },
    content,
  );
}

export async function recordInvoicePaymentEvent(
  prisma: PrismaClient,
  invoiceId: string,
  actorId: string,
  input: {
    nextState: "PAYMENT_TRACKED" | "RECONCILED";
    paymentRef?: string;
    amount?: number;
    paymentMethod?: string;
    receivedAt?: string;
    referenceNumber?: string;
    proofAttachmentId?: string;
    bankName?: string;
    journalNumber?: string;
  },
) {
  if (input.nextState !== "PAYMENT_TRACKED" && input.nextState !== "RECONCILED") throw new ValidationError("nextState must be PAYMENT_TRACKED or RECONCILED");
  const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
  if (!invoice) throw new NotFoundError("Invoice");

  if (input.nextState === "PAYMENT_TRACKED") {
    enforceInvoiceStateForPaymentTracked({ currentState: invoice.state });
    // Answer-before-money at S9 (2026-08-17, operator ruling — the S3 proforma rule one
    // stage later): once the FINAL invoice's answer loop exists, the guest's response must
    // be RECORDED before its payment is logged. Bookings whose invoice was dispatched
    // before the loop existed have no FINAL_INVOICE communication and pass — a gate can't
    // demand an answer to a question that was never opened.
    // The final invoice in force — a replaced one's answer is never demanded (2026-10-13).
    const latestFinalComm = invoice.entryId
      ? await latestDispatchedInForce(prisma, { entryId: invoice.entryId, commType: "FINAL_INVOICE" as never })
      : null;
    if (latestFinalComm && !replySettled(latestFinalComm.acknowledgementStatus)) {
      throw new ValidationError(
        "Record the guest's answer to the tax invoice first, then the payment",
      );
    }
  }
  if (input.nextState === "RECONCILED") {
    enforceInvoiceStateForReconciled({ currentState: invoice.state });
  }

  const now = new Date();
  const receivedAt = input.receivedAt?.trim() ? new Date(input.receivedAt) : null;
  if (receivedAt && Number.isNaN(receivedAt.getTime())) throw new ValidationError("The day it was received does not read as a date");
  // Decimal-safe: parse the incoming amount (number or string) into a Decimal so a string like
  // "1099.75" doesn't drift to 1099.7499999... via Number(). Validate on the numeric shape.
  const amountNumeric = input.amount == null ? null : Number(input.amount);
  if (amountNumeric != null && (!Number.isFinite(amountNumeric) || amountNumeric <= 0)) {
    throw new ValidationError("Type an amount above zero");
  }
  const amount = amountNumeric == null ? null : toDecimal(input.amount);
  // Never more than is owed (2026-09-18). The balance floors at zero, so an overpayment was
  // recorded as received while the excess vanished from every balance — money the hotel holds
  // for the payer with nothing on the record to say so. The excess is a refund or a credit,
  // handled on its own.
  if (amount != null && input.nextState === "PAYMENT_TRACKED") {
    const folioNow = await prisma.folio.findUnique({ where: { id: invoice.folioId }, select: { outstandingBalance: true } });
    const owed = toDecimal(folioNow?.outstandingBalance ?? 0);
    if (owed.lte(0)) {
      throw new ValidationError("Nothing is owed on this bill — there is no payment to record");
    }
    if (amount.gt(owed)) {
      throw new ValidationError(
        `That is more than the ${nuWords(owed)} still owed — record ${nuWords(owed)}`,
      );
    }
  }

  // The bank and journal number of money through a bank (2026-11-12).
  const bank =
    amount != null && input.nextState === "PAYMENT_TRACKED"
      ? await cleanPaymentBank(prisma, { method: input.paymentMethod?.trim() || "CASH", bankName: input.bankName, journalNumber: input.journalNumber })
      : { bankName: null, journalNumber: null };

  return prisma.$transaction(async (tx) => {
    // SIG-S9 §8.6: record a payment event (optional in this repo for backwards compatibility).
    if (amount != null) {
      const paymentId = await allocateReadableId(tx, "PAYMENT" as const, now);
      await tx.paymentRecord.create({
        data: {
          id: paymentId,
          folioId: invoice.folioId,
          invoiceId: invoice.id,
          entryId: invoice.entryId,
          amount,
          paymentDirection: "IN",
          paymentMethod: input.paymentMethod?.trim() ? input.paymentMethod.trim() : "CASH",
          bankName: bank.bankName,
          journalNumber: bank.journalNumber,
          receivedAt: receivedAt ?? now,
          recordedBy: actorId,
          stage: Stage.S9,
          notes: input.referenceNumber?.trim()
            ? `POST_STAY_PAYMENT:${input.referenceNumber.trim()}`
            : input.paymentRef?.trim()
              ? `POST_STAY_PAYMENT:${input.paymentRef.trim()}`
              : "POST_STAY_PAYMENT",
        } as any,
      });
      await recomputeFolioOutstandingBalance(tx, invoice.folioId);
      const folio = await tx.folio.findUniqueOrThrow({ where: { id: invoice.folioId } });
      // Decimal equals — the folio-outstanding recompute writes a 2dp Decimal, so `.equals(0)` is
      // authoritative; using `Number(...) === 0` risked a boundary miss when the balance was 0.005.
      if (toDecimal(folio.outstandingBalance).equals(0) && folio.state === FolioState.OUTSTANDING) {
        await tx.folio.update({
          where: { id: folio.id },
          data: { state: FolioState.SETTLED, outstandingBalance: 0 } as any,
        });
      }
    }

    return tx.invoice.update({
      where: { id: invoiceId },
      data: {
        state: input.nextState,
        metadata: {
          ...(invoice.metadata as object | null),
          paymentRef: input.paymentRef ?? null,
          referenceNumber: input.referenceNumber ?? null,
          proofAttachmentId: input.proofAttachmentId ?? null,
          updatedBy: actorId,
          updatedAt: now.toISOString(),
        } as object,
      },
    });
  });
}

export async function writeOffOutstandingBalance(
  prisma: PrismaClient,
  folioId: string,
  actorId: string,
  input: { amount: number; reason: string },
  /** The verified session's level: the GM is held to the hotel's limit, an admin is not (2026-11-28). */
  opts?: { actorLevel?: string | null },
) {
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new ValidationError("Type an amount above zero");
  await enforceWriteOffConstraints(prisma, { amount: input.amount, reason: input.reason, actorLevel: opts?.actorLevel ?? null });

  const folio = await prisma.folio.findUnique({ where: { id: folioId } });
  if (!folio) throw new NotFoundError("Folio");
  enforceFolioOutstandingForWriteOff({ folioState: folio.state });
  // Never more than is owed (2026-09-18): the balance floors at zero, so an over-large write-off
  // was recorded in full while the ledger showed only what had been owed.
  const owed = toDecimal(folio.outstandingBalance);
  if (toDecimal(input.amount).gt(owed)) {
    throw new ValidationError(`That is more than the ${nuWords(owed)} still owed — write off at most ${nuWords(owed)}`);
  }

  return prisma.$transaction(async (tx) => {
    const rec = await tx.writeOffRecord.create({
      data: {
        folioId,
        entryId: folio.entryId,
        writtenOffAmount: input.amount,
        reason: input.reason.trim(),
        createdBy: actorId,
      },
    });
    await recomputeFolioOutstandingBalance(tx, folioId);
    // Written off only when nothing is left (2026-09-18): a part write-off used to mark the bill
    // WRITTEN_OFF with money still owed, and the rest could then never be collected.
    const after = await tx.folio.findUniqueOrThrow({ where: { id: folioId }, select: { outstandingBalance: true } });
    if (toDecimal(after.outstandingBalance).lte(0)) {
      await tx.folio.update({ where: { id: folioId }, data: { state: FolioState.WRITTEN_OFF } });
    }
    return rec;
  });
}

async function ensureNoOpenDisputes(db: DbClient, entryId: string) {
  const open = await db.disputeRecord.findFirst({
    where: { entryId, status: { in: ["OPEN", "IN_PROGRESS", "REOPENED"] } },
    orderBy: { openedAt: "desc" },
  });
  enforceNoOpenDisputesForS9Closure({ openDispute: open });
}

async function ensureInvoicesDispatched(db: DbClient, entryId: string, folioId: string) {
  // Only the FINAL invoices — the fiscal documents — must have gone out (2026-09-18). A proforma
  // is generated to move the booking forward and SENDING it is optional (operator ruling
  // 2026-07-28), so one that was only generated left the stay unsealable unless the desk emailed
  // the guest a pre-arrival bill after they had gone; an interim bill never sent was a mid-stay
  // ask the settlement has overtaken. Neither is owed to anyone at closure.
  const bad = await db.invoice.findFirst({ where: { folioId, entryId, state: InvoiceState.DRAFT, invoiceType: InvoiceType.FINAL } });
  enforceInvoicesDispatchedForS9Closure({ draftInvoice: bad });
}

async function ensurePaymentsMatched(db: DbClient, entryId: string, folioId: string) {
  const folio = await db.folio.findUnique({ where: { id: folioId } });
  if (!folio) throw new NotFoundError("Folio");
  if (folio.billingModel === "GOVERNMENT") {
    const inv = await db.invoice.findFirst({ where: { folioId, entryId }, orderBy: { createdAt: "desc" } });
    enforceGovernmentInvoicePaymentTrackedForS9Closure({ billingModel: folio.billingModel, latestInvoice: inv ?? undefined });
    return;
  }
  if (folio.billingModel === "DIRECT_BILL") {
    const unmatched = await db.paymentRecord.findFirst({
      where: { folioId, paymentDirection: "IN", invoiceId: null },
      orderBy: { createdAt: "desc" },
    });
    enforceDirectBillPaymentsMatchedForS9Closure({ billingModel: folio.billingModel, unmatchedInPayment: unmatched });
  }
}

async function ensureOutstandingHasW8OrWrittenOff(db: DbClient, entryId: string, folio: { state: FolioState; outstandingBalance: Prisma.Decimal }) {
  const hasW8 = await db.timerRecord.findFirst({ where: { entryId, timerCode: "PAYMENT_FOLLOW_UP_W8", status: "SCHEDULED" } });
  const hasWriteOff = await db.writeOffRecord.findFirst({ where: { entryId } });
  enforceOutstandingFolioHasW8OrWriteOffForS9Closure({
    folioState: folio.state,
    outstandingBalance: num(folio.outstandingBalance),
    hasScheduledW8: !!hasW8,
    hasWriteOff: !!hasWriteOff,
  });
}

async function ensureInspectionResolved(db: DbClient, entryId: string) {
  // Every room the guest left at check-out, each by its own standing (2026-10-26).
  const standing = await readBookingInspectionStanding(db, entryId);
  enforceInspectionResolvedForS9Closure({
    rooms: standing.rooms.map((r) => ({ roomNumber: r.roomNumber, state: r.standing.state })),
  });
}

/** Every damage found is charged or waived before the booking is sealed (2026-10-26, Policy 81). */
async function ensureDamagesDecided(db: DbClient, entryId: string) {
  enforceDamageDecidedForS9Closure({ undecidedRooms: undecidedDamageRooms(await readBookingDamages(db, entryId)) });
}

async function ensureH5NotOpen(db: DbClient, entryId: string) {
  const h5 = await db.handoffRecord.findFirst({ where: { entryId, handoffType: "H5" }, orderBy: { createdAt: "desc" } });
  enforceH5NotBlockingS9Closure({ h5 });
}

async function ensureEquipmentReturnResolved(db: DbClient, entryId: string) {
  const alloc = await db.equipmentAllocation.findFirst({ where: { entryId }, orderBy: { createdAt: "desc" } });
  const breached = await (db as any).traceEvent.findFirst({
    where: { entryId, eventType: "EQUIPMENT_RETURN.DEADLINE_BREACHED" },
    orderBy: { createdAt: "desc" },
  });
  const resolved = await (db as any).traceEvent.findFirst({
    where: { entryId, eventType: "EQUIPMENT_RETURN.RESOLVED" },
    orderBy: { createdAt: "desc" },
  });
  enforceEquipmentReturnResolvedForS9Closure({
    allocation: alloc ?? undefined,
    hasDeadlineBreachedTrace: !!breached,
    hasResolvedTrace: !!resolved,
  });
}

async function ensureApartmentDepositResolved(db: DbClient, entry: { id: string; useType: string }, folioId: string) {
  const held = await db.paymentRecord.findFirst({
    where: { folioId, paymentDirection: "IN", notes: { contains: "SECURITY_DEPOSIT_HELD" } },
    orderBy: { createdAt: "desc" },
  });
  const returned = await db.paymentRecord.findFirst({
    where: { folioId, paymentDirection: "OUT", notes: { contains: "SECURITY_DEPOSIT_RETURN" } },
    orderBy: { createdAt: "desc" },
  });
  const zero = await (db as any).traceEvent.findFirst({
    where: { entryId: entry.id, eventType: "SECURITY_DEPOSIT.ZERO_BALANCE_RECORDED" },
    orderBy: { createdAt: "desc" },
  });
  enforceApartmentSecurityDepositResolvedForS9Closure({
    useType: entry.useType,
    hasHeldDeposit: !!held,
    hasReturnOrZeroBalanceEvidence: !!(returned || zero),
  });
}

async function registerW28FeedbackTimer(db: DbClient, entryId: string, actorId: string) {
  const delay = Number(await requireActiveConfigValue<number>(db as any, "feedback.solicitation.delaySeconds"));
  if (!Number.isFinite(delay) || delay < 1) throw new MissingConfigurationError("feedback.solicitation.delaySeconds");
  const dueAt = new Date(Date.now() + delay * 1000);
  const timerRecordId = randomUUID();
  const engine = await getTimerEngine();
  const pgBossJobId = await engine.schedule("FEEDBACK_SOLICITATION_W28", { entryId, timerRecordId }, { startAfter: dueAt });
  await db.timerRecord.create({
    data: {
      id: timerRecordId,
      entryId,
      entityType: "Entry",
      entityId: entryId,
      timerType: "FEEDBACK_SOLICITATION_W28",
      timerCode: "FEEDBACK_SOLICITATION_W28",
      dueAt,
      firesAt: dueAt,
      status: "SCHEDULED",
      pgBossJobId,
      createdBy: actorId,
      payload: { entryId, timerRecordId } as any,
    },
  });
}

async function maybeCreateFollowUpTask(db: DbClient, entry: { id: string; useType: string }, actorId: string) {
  if (entry.useType !== "CONFERENCE" && entry.useType !== "GROUP") return;
  const days = Number(await requireActiveConfigValue<number>(db as any, "followUp.deadlineDays"));
  if (!Number.isFinite(days) || days < 1) throw new MissingConfigurationError("followUp.deadlineDays");
  await db.followUpTaskRecord.create({
    data: { entryId: entry.id, dueAt: new Date(Date.now() + days * 86400_000), createdBy: actorId },
  });
}

async function maybeCreateCommissionDue(db: DbClient, entryId: string, actorId: string) {
  const entry = await db.entry.findUnique({ where: { id: entryId }, include: { inquiry: { include: { agentProfile: true } }, folio: true } });
  if (!entry) throw new NotFoundError("Entry");
  const agent = entry.inquiry.agentProfile;
  const commissionRateNum = agent?.commissionRate != null ? Number(agent.commissionRate) : null;
  if (!shouldCreateCommissionDueRecord({ hasAgentProfile: !!agent, commissionRate: commissionRateNum })) {
    return { created: false as const };
  }

  const profile = agent!;

  const existing = await db.commissionDueRecord.findFirst({ where: { entryId }, orderBy: { createdAt: "desc" } });
  if (existing) return { created: false as const, existing };

  // If commission basis not configured, create RATE_MISSING and schedule W11.
  const now = new Date();
  const isBasisMissing = profile.commissionBasis == null;
  const commissionDueId = await allocateReadableId(db, "COMMISSION_DUE" as const, now);
  const created = await db.commissionDueRecord.create({
    data: {
      id: commissionDueId,
      entryId,
      agentProfileId: profile.id,
      commissionRate: profile.commissionRate!,
      commissionBasis: profile.commissionBasis ?? null,
      calculatedAmount: isBasisMissing ? null : (entry.folio ? entry.folio.outstandingBalance : null),
      currency: "BTN",
      status: isBasisMissing ? CommissionDueStatus.RATE_MISSING : CommissionDueStatus.PENDING,
      createdBy: "SYSTEM",
    },
  });

  if (created.status === CommissionDueStatus.RATE_MISSING) {
    const resolutionSeconds = Number((await requireActiveConfigValue<number>(db as any, "commission.rateMissing.resolutionSeconds").catch(() => 3600)) ?? 3600);
    const dueAt = new Date(now.getTime() + resolutionSeconds * 1000);
    const timerRecordId = randomUUID();
    const engine = await getTimerEngine();
    const pgBossJobId = await engine.schedule("COMMISSION_RATE_MISSING_W11", { commissionDueId: created.id, timerRecordId }, { startAfter: dueAt });
    await db.timerRecord.create({
      data: {
        id: timerRecordId,
        entryId,
        entityType: "CommissionDueRecord",
        entityId: created.id,
        timerType: "COMMISSION_RATE_MISSING_W11",
        timerCode: "COMMISSION_RATE_MISSING_W11",
        dueAt,
        firesAt: dueAt,
        status: "SCHEDULED",
        createdBy: "SYSTEM",
        pgBossJobId,
        payload: { commissionDueId: created.id, entryId, timerRecordId },
      },
    });
  }

  return { created: true as const, record: created };
}

async function processNoShowS9IfNeeded(db: DbClient, entryId: string, actorId: string) {
  const entry = await db.entry.findUnique({ where: { id: entryId }, include: { folio: true, noShowDetermination: true } });
  if (!entry) throw new NotFoundError("Entry");
  if (!entry.folio) throw new NotFoundError("Folio");
  if (entry.folio.state !== FolioState.NO_SHOW_CLOSED) return { handled: false as const };
  enforceNoShowDeterminationPresentForS9Closure({
    folioState: entry.folio.state,
    noShowDetermination: entry.noShowDetermination,
  });
  const noShowDetermination = entry.noShowDetermination!;

  // AC-S9-033/034/035: create penalty invoice if retained, ensure refund record if owed, and anchor metadata.
  const determinationId = noShowDetermination.id;
  const penalty = num(entry.folio.noShowPenaltyAmount);
  const net = num(entry.folio.noShowNetPosition);
  enforceNoShowFinancialAmountsNonNegative({ penalty, net });

  if (penalty > 0) {
    const existing = await db.invoice.findFirst({
      where: { entryId, folioId: entry.folio.id, invoiceType: "FINAL", state: "DISPATCHED" },
      orderBy: { createdAt: "desc" },
    });
    if (!existing) {
      // Issued at the seal when the desk did not issue and send one first. It prints the ledger —
      // the no-show charge posted at the decision — and is recorded as handed over, not emailed
      // (`dispatchedTo` stays empty, which is what the desk reads as "not emailed").
      const invoiceId = await allocateReadableId(db, "INVOICE" as const);
      await db.invoice.create({
        data: {
          // Readable INV id like every other invoice (2026-09-18) — the schema's uuid default
          // is only a backstop.
          id: invoiceId,
          folioId: entry.folio.id,
          entryId,
          invoiceType: "FINAL",
          state: "DISPATCHED",
          templateKey: "final-v1",
          totalAmount: penalty,
          issuedAt: new Date(),
          issuedBy: actorId,
          dispatchedAt: new Date(),
          dispatchedBy: actorId,
          metadata: { noShowDeterminationId: determinationId, penaltyAmount: penalty, issuedAtNoShowClosure: true } as any,
        },
      });
    }
  }

  if (net > 0) {
    const existingRefund = await db.paymentRecord.findFirst({
      where: { folioId: entry.folio.id, paymentDirection: "OUT", notes: { contains: "NO_SHOW_REFUND" } },
      orderBy: { createdAt: "desc" },
    });
    if (!existingRefund) {
      await db.paymentRecord.create({
        data: {
          // PaymentRecord ids have no default — without one this write threw, so a no-show with a
          // refund owed could never be closed (2026-09-18).
          id: await allocateReadableId(db, "PAYMENT" as const),
          folioId: entry.folio.id,
          entryId,
          amount: net as any,
          paymentDirection: "OUT",
          notes: `NO_SHOW_REFUND:${determinationId}`,
          stage: Stage.S9,
          recordedBy: actorId,
        } as any,
      });
      await recomputeFolioOutstandingBalance(db, entry.folio.id);
    }
  }

  return { handled: true as const, noShowDeterminationId: determinationId, penalty, net };
}

export async function closeEntryAtS9(prisma: PrismaClient, entryId: string, actorId: string) {
  const entry = await prisma.entry.findUnique({ where: { id: entryId }, include: { folio: true } });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotAlreadyClosed({ status: entry.status });
  enforceEntryAtS9ForS9Closure({ currentStage: entry.currentStage });
  if (!entry.folio) throw new NotFoundError("Folio");

  // A no-show never stayed (2026-09-18): there is no room to inspect, and its money is closed by
  // the no-show disposition below (SIG-S9 Route 2 — penalty invoice, refund on record) rather
  // than matched against a stay's invoices. Both checks refused every no-show outright.
  const noShow = entry.folio.state === FolioState.NO_SHOW_CLOSED;
  await ensureNoOpenDisputes(prisma, entryId);
  await ensureInvoicesDispatched(prisma, entryId, entry.folio.id);
  if (!noShow) await ensurePaymentsMatched(prisma, entryId, entry.folio.id);
  if (!noShow) await ensureInspectionResolved(prisma, entryId);
  if (!noShow) await ensureDamagesDecided(prisma, entryId);
  await ensureH5NotOpen(prisma, entryId);
  await ensureEquipmentReturnResolved(prisma, entryId);
  await ensureApartmentDepositResolved(prisma, { id: entryId, useType: entry.useType }, entry.folio.id);

  // Register retention + feedback timers (stubs), and close the entry + release room claim.
  return prisma.$transaction(async (tx) => {
    await processNoShowS9IfNeeded(tx, entryId, actorId);

    // AC-S8-07: OUTSTANDING folios schedule payment follow-up W8 at S9 closure (may already exist from S8→S9).
    if (entry.folio) {
      await schedulePaymentFollowUpW8IfOutstanding(tx, {
        entryId,
        folioId: entry.folio.id,
        folioState: entry.folio.state,
        outstandingBalance: entry.folio.outstandingBalance,
      });
    }

    if (entry.folio) {
      await ensureOutstandingHasW8OrWrittenOff(tx, entryId, entry.folio);
    }

    // AC-S9-029: exclude no-show closed folios from W28 solicitation.
    if (entry.folio?.state !== FolioState.NO_SHOW_CLOSED) {
      await registerW28FeedbackTimer(tx, entryId, actorId);
    }
    await maybeCreateFollowUpTask(tx, { id: entryId, useType: entry.useType }, "system");
    await maybeCreateCommissionDue(tx, entryId, "SYSTEM");

    // AC-S9-016: release the room inventory claim at closure. Previously only released the
    // latest single RoomAssignment and skipped the audit event entirely. For multi-room
    // bookings or entries that went through a room-change (multiple assignments), extra
    // rooms leaked. Since no housekeeping DEPARTED_DIRTY → DEPARTED_CLEAN → FREE service
    // exists yet, S9 closure is also the only place that unsticks DEPARTED_DIRTY rooms.
    await releaseEntryRoomsToFree(tx, {
      entryId,
      actorId,
      reason: "S9_ENTRY_CLOSED",
    });

    const retentionPeriodDays = await resolveGuestDataRetentionPeriodDays(tx);
    const closedAtInstant = new Date();
    const updated = await tx.entry.update({
      where: { id: entryId },
      data: { status: EntryStatus.CLOSED, closedAt: closedAtInstant, closedBy: actorId, version: { increment: 1 } },
    });

    const retentionDueAt = computeGuestDataRetentionDueAt({ closedAt: closedAtInstant, retentionPeriodDays });
    const retentionTimerId = randomUUID();
    const retentionEngine = await getTimerEngine();
    const retentionPgBossJobId = await retentionEngine.schedule(
      "GUEST_DATA_RETENTION_P18",
      { entryId, timerRecordId: retentionTimerId },
      { startAfter: retentionDueAt },
    );
    await tx.timerRecord.create({
      data: {
        id: retentionTimerId,
        entryId,
        entityType: "Entry",
        entityId: entryId,
        timerType: "GUEST_DATA_RETENTION_P18",
        timerCode: "GUEST_DATA_RETENTION_P18",
        dueAt: retentionDueAt,
        firesAt: retentionDueAt,
        status: "SCHEDULED",
        pgBossJobId: retentionPgBossJobId,
        createdBy: "system",
        payload: { entryId, timerRecordId: retentionTimerId },
      },
    });

    const now = closedAtInstant;
    await (tx as any).traceEvent.create({
      data: {
        eventType: "ENTRY_CLOSED",
        actorId,
        actorLevel: "L2",
        entityType: "Entry",
        entityId: entryId,
        operation: "TRANSITION",
        timestamp: now,
        stageContext: Stage.S9,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { entryId, closedAt: closedAtInstant.toISOString() },
        createdBy: actorId,
      },
    });
    await (tx as any).traceEvent.create({
      data: {
        eventType: "FOLIO_SEALED",
        actorId: "SYSTEM",
        actorLevel: "SYSTEM",
        entityType: "Folio",
        entityId: entry.folio!.id,
        operation: "TRANSITION",
        timestamp: now,
        stageContext: Stage.S9,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { folioId: entry.folio!.id, entryId },
        createdBy: "SYSTEM",
      },
    });
    return updated;
  });
}

export type S9ClosureCheck = { code: string; label: string; met: boolean; detail?: string };

/**
 * What still stands between a booking and "Close & seal" (2026-09-18) — the SAME checks
 * `closeEntryAtS9` runs, each run on its own and caught instead of thrown, so the desk's
 * checklist cannot say "ready" while the close refuses (it had: a lapsed inspection window read
 * as blocked forever, a missing inspection read as ready). Nothing is written.
 *
 * Checks that only apply to some bookings (the payment match for account billing, lent equipment,
 * an apartment deposit, a no-show decision) appear only when they apply. `inspection` carries
 * where the room inspection stands, so the desk can offer to complete a put-off one.
 */
export async function buildS9ClosureReadiness(prisma: PrismaClient, entryId: string) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: { folio: true, noShowDetermination: true },
  });
  if (!entry) throw new NotFoundError("Entry");
  const folio = entry.folio;
  const checks: S9ClosureCheck[] = [];
  const run = async (code: string, label: string, check: () => Promise<unknown> | unknown) => {
    try {
      await check();
      checks.push({ code, label, met: true });
    } catch (e) {
      if (e instanceof AppError && e.status === 409) {
        checks.push({ code, label, met: false, detail: e.body.message });
        return;
      }
      throw e;
    }
  };

  // A no-show never stayed — no inspection, and its money closes through the no-show
  // disposition, not a payment match (mirrors closeEntryAtS9).
  const noShow = folio?.state === FolioState.NO_SHOW_CLOSED;
  await run("DISPUTES", "No dispute left open", () => ensureNoOpenDisputes(prisma, entryId));
  if (folio) {
    await run("INVOICES", "Every invoice sent — none left as a draft", () => ensureInvoicesDispatched(prisma, entryId, folio.id));
    if (!noShow && (folio.billingModel === "GOVERNMENT" || folio.billingModel === "DIRECT_BILL")) {
      await run(
        "PAYMENTS",
        folio.billingModel === "GOVERNMENT" ? "The government invoice's payment tracked" : "Every payment matched to an invoice",
        () => ensurePaymentsMatched(prisma, entryId, folio.id),
      );
    }
    // The close schedules the payment follow-up itself, so an owing folio only fails here when it
    // reads owing with nothing owed.
    await run("BILL", "The bill settled, or left owing for follow-up", () =>
      enforceOutstandingFolioHasW8OrWriteOffForS9Closure({
        folioState: folio.state,
        outstandingBalance: num(folio.outstandingBalance),
        hasScheduledW8: true,
        hasWriteOff: true,
      }),
    );
    if (folio.state === FolioState.NO_SHOW_CLOSED) {
      await run("NO_SHOW", "The no-show decision on record", () =>
        enforceNoShowDeterminationPresentForS9Closure({ folioState: folio.state, noShowDetermination: entry.noShowDetermination }),
      );
    }
  } else {
    checks.push({ code: "FOLIO", label: "A folio for the booking", met: false });
  }
  if (!noShow) {
    await run("INSPECTION", "The room inspected, or its inspection window closed", () => ensureInspectionResolved(prisma, entryId));
    if ((await readBookingDamages(prisma, entryId)).length) {
      await run("DAMAGE", "Every damage charged or waived", () => ensureDamagesDecided(prisma, entryId));
    }
  }
  await run("H5", "The after-stay handoff done", () => ensureH5NotOpen(prisma, entryId));
  if (await prisma.equipmentAllocation.findFirst({ where: { entryId }, select: { id: true } })) {
    await run("EQUIPMENT", "Lent equipment back", () => ensureEquipmentReturnResolved(prisma, entryId));
  }
  if (entry.useType === "APARTMENT" && folio) {
    await run("DEPOSIT", "The apartment's security deposit returned", () =>
      ensureApartmentDepositResolved(prisma, { id: entryId, useType: entry.useType }, folio.id),
    );
  }

  // Each room's inspection (2026-10-26). `inspection` stays for the readers of one: the first room
  // that still owes one, else the first room.
  const inspections = await describeBookingInspections(prisma, entryId);
  const lead =
    (["NOT_RECORDED", "PUT_OFF", "LAPSED"] as const).map((s) => inspections.rooms.find((r) => r.state === s)).find(Boolean) ??
    inspections.rooms[0] ??
    null;

  const atS9 = entry.currentStage === Stage.S9;
  const closed = entry.status === EntryStatus.CLOSED;
  return {
    entryId,
    currentStage: entry.currentStage,
    status: entry.status,
    canClose: atS9 && !closed && checks.every((c) => c.met),
    notReadyReason: closed ? "The booking is already closed" : atS9 ? null : "A booking is closed from the Closed step",
    closeRequiresLevel: "L2" as const,
    checks,
    inspection: {
      state: inspections.state,
      inspectionId: lead?.inspectionId ?? null,
      roomId: lead?.roomId ?? null,
      roomNumber: lead?.roomNumber ?? null,
      inspectedAt: lead?.inspectedAt ?? null,
      deficientFlagStatus: lead?.deficientFlagStatus ?? null,
      damageFound: lead?.damageFound ?? false,
      damageNotes: lead?.damageNotes ?? null,
      windowEndsAt: lead?.windowEndsAt ?? null,
      windowCanBeClosed: lead?.windowCanBeClosed ?? false,
      lapsedAt: lead?.lapsedAt ?? null,
      openFault: lead && (lead.state === "PUT_OFF" || lead.state === "NOT_RECORDED") ? lead.openFault : null,
    },
    inspections,
  };
}

/** What a charge found after departure can be (2026-09-18) — the folio line types a guest's own
 *  purchase or damage takes. A credit is an adjustment note (not built), never a negative charge. */
const POST_STAY_LINE_TYPES = new Set<string>([FolioLineType.F_AND_B, FolioLineType.SERVICE, FolioLineType.OTHER]);

/**
 * A charge found after the guest left (SIG-S9 §6 / §8.3) — FOM. Additive: the record is not
 * re-opened. Four things it used to get wrong (2026-09-18, found by posting one from the desk):
 *
 *  - **A negative amount was accepted** and quietly credited a settled bill. Refused: a credit
 *    after settlement is an adjustment note.
 *  - **It carried no service charge or GST.** It now posts the same companions an in-stay charge
 *    does (`postChargeTaxCompanionsTx`), so a minibar is taxed the same whichever side of
 *    check-out it is found.
 *  - **A settled bill stayed "settled" with money owing.** A charge that leaves money owed moves
 *    the folio to OUTSTANDING — and on a booking already sealed, arms the payment follow-up the
 *    seal would have armed (W8).
 *  - **"The guest is told" told no one.** The notice is emailed now, to whoever pays this kind of
 *    charge (the guest for their own purchases; the agency or company when it pays), and the
 *    notice record says whether it went.
 */
export async function postStayCharge(
  prisma: PrismaClient,
  folioId: string,
  actorId: string,
  input: { entryId: string; lineType: string; description: string; amount: number; currency?: string; postedAt: string; isPostStay: boolean },
  /**
   * Internal only — never from a request body (2026-10-26, the damage charge): the room the charge
   * belongs to, the desk's choice of service charge and GST (recorded on the line), and a step run
   * inside the posting's own transaction once the charge is on the ledger.
   */
  internal?: {
    roomId?: string;
    taxes?: { serviceCharge: boolean; gst: boolean };
    onPostedTx?: (tx: Prisma.TransactionClient, line: { id: string }) => Promise<void>;
  },
) {
  if (input.isPostStay !== true) throw new ValidationError("isPostStay must be true for S9 post-stay charge");
  const postedAt = new Date(input.postedAt);
  if (Number.isNaN(postedAt.getTime())) throw new ValidationError("The day of the charge does not read as a date");
  if (!input.description?.trim()) throw new ValidationError("Say what the charge was");
  const amount = toDecimal(input.amount);
  if (!Number.isFinite(Number(input.amount)) || !amount.gt(0)) {
    throw new ValidationError("A charge after the stay is an amount above zero — to take money off a settled bill, correct the charge");
  }
  if (!POST_STAY_LINE_TYPES.has(input.lineType)) {
    throw new ValidationError("A charge after the stay is food and drink, a service, or other — not a room night or a credit");
  }

  const entry = await prisma.entry.findUnique({ where: { id: input.entryId } });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryAtS9ForPostStayCharge({ currentStage: entry.currentStage });
  enforcePostStayChargeNotWithinStayWindow({
    checkInDate: entry.checkInDate,
    checkOutDate: entry.checkOutDate,
    postedAt,
  });

  const folio = await prisma.folio.findUnique({ where: { id: folioId } });
  if (!folio) throw new NotFoundError("Folio");
  if (folio.entryId !== input.entryId) throw new ValidationError("That bill is not this booking's — open the booking again");
  // A no-show's folio closed at the decision, its charge set there (2026-09-18) — the guest never
  // stayed, so there is nothing after the stay to charge for.
  if (folio.state === FolioState.NO_SHOW_CLOSED) {
    throw new ValidationError("This booking was a no-show — its bill closed with the no-show charge, and nothing more goes on it");
  }

  const currency = input.currency?.trim() ? input.currency.trim() : "BTN";
  const description = input.description.trim();
  const chargeDate = hotelTodayUtc(postedAt);
  const result = await prisma.$transaction(async (tx) => {
    const billingModel = await resolveBillingModelForNewLine(tx, folioId, input.lineType as FolioLineType);
    const line = await tx.folioLine.create({
      data: {
        id: await allocateFolioLineId(tx, folioId),
        folioId,
        lineType: input.lineType as FolioLineType,
        description,
        amount,
        currency,
        // The posting INSTANT stays on postedAt; the day it belongs to is the hotel's (a
        // 3am post-stay charge is today's, though its UTC date is still yesterday).
        chargeDate,
        stage: Stage.S9,
        postedBy: actorId,
        isPostStay: true,
        postedAt,
        billingModel,
        roomId: internal?.roomId ?? null,
        ...(internal?.taxes ? { withServiceCharge: internal.taxes.serviceCharge, withGst: internal.taxes.gst } : {}),
      },
    });
    const taxes = await postChargeTaxCompanionsTx(tx, {
      folioId,
      baseAmount: Number(amount.toFixed(2)),
      description,
      currency,
      chargeDate,
      stage: Stage.S9,
      actorId,
      billingModel,
      postStay: { postedAt },
      roomId: internal?.roomId ?? null,
      serviceCharge: internal?.taxes?.serviceCharge,
      gst: internal?.taxes?.gst,
    });
    await recomputeFolioOutstandingBalance(tx, folioId);
    if (internal?.onPostedTx) await internal.onPostedTx(tx, line);
    const after = await tx.folio.findUniqueOrThrow({ where: { id: folioId }, select: { state: true, outstandingBalance: true } });
    // Money owed again: the bill is open for follow-up, whatever it read before.
    let folioState = after.state;
    if (toDecimal(after.outstandingBalance).gt(0) && (after.state === FolioState.SETTLED || after.state === FolioState.WRITTEN_OFF)) {
      await tx.folio.update({ where: { id: folioId }, data: { state: FolioState.OUTSTANDING } });
      folioState = FolioState.OUTSTANDING;
    }
    // A booking already sealed will not pass the seal again — arm its follow-up here.
    if (entry.status === EntryStatus.CLOSED) {
      await schedulePaymentFollowUpW8IfOutstanding(tx, { entryId: input.entryId, folioId, folioState, outstandingBalance: after.outstandingBalance });
    }
    const total = round2(amount.add(taxes.serviceCharge).add(taxes.gst));
    const noticeCommId = await allocateReadableId(tx, "COMMUNICATION" as const, postedAt);
    await tx.communicationRecord.create({
      data: {
        id: noticeCommId,
        entryId: input.entryId,
        channel: "EMAIL",
        commType: "POST_STAY_CHARGE_NOTICE",
        payload: {
          folioId,
          folioLineId: line.id,
          description,
          amount: amount.toFixed(2),
          serviceCharge: taxes.serviceCharge.toFixed(2),
          gst: taxes.gst.toFixed(2),
          total: total.toFixed(2),
          currency,
        },
        createdBy: actorId,
      },
    });
    return {
      line,
      billingModel,
      noticeCommId,
      taxes,
      total,
      balanceNow: toDecimal(after.outstandingBalance),
      folioState,
    };
  });

  // The notice goes out after the commit — an SMTP failure never undoes the charge.
  const notice = await sendPostStayChargeNoticeBestEffort(prisma, {
    entryId: input.entryId,
    actorId,
    commId: result.noticeCommId,
    billingModel: result.billingModel,
    description,
    currency,
    charge: Number(amount.toFixed(2)),
    serviceCharge: Number(result.taxes.serviceCharge.toFixed(2)),
    serviceChargeRate: result.taxes.serviceChargeRate,
    gst: Number(result.taxes.gst.toFixed(2)),
    gstRate: result.taxes.gstRate,
    total: Number(result.total.toFixed(2)),
    balanceNow: Number(result.balanceNow.toFixed(2)),
  });

  return {
    ...result.line,
    serviceCharge: result.taxes.serviceCharge.toFixed(2),
    gst: result.taxes.gst.toFixed(2),
    total: result.total.toFixed(2),
    balanceNow: result.balanceNow.toFixed(2),
    folioState: result.folioState,
    notice,
  };
}

/**
 * Email the post-stay charge notice and record whether it went (2026-09-18). The guest pays their
 * own purchases; on an agency or company booking a line the party pays goes to the party (the
 * invoice-recipient rule).
 */
async function sendPostStayChargeNoticeBestEffort(
  prisma: PrismaClient,
  d: {
    entryId: string;
    actorId: string;
    commId: string;
    billingModel: string;
    description: string;
    currency: string;
    charge: number;
    serviceCharge: number;
    serviceChargeRate: number;
    gst: number;
    gstRate: number;
    total: number;
    balanceNow: number;
  },
): Promise<{ sent: boolean; to: string | null; reason: string | null; queued?: boolean }> {
  try {
    const entry = await prisma.entry.findUnique({
      where: { id: d.entryId },
      select: {
        id: true,
        inquiryId: true,
        checkInDate: true,
        checkOutDate: true,
        actualCheckOutDate: true,
        contactPersonName: true,
        guestProfile: { select: { title: true, firstName: true, lastName: true, email: true } },
      },
    });
    if (!entry) return { sent: false, to: null, reason: "ENTRY_NOT_FOUND" };
    const guestName =
      guestDisplayName(entry.guestProfile) || entry.contactPersonName?.trim() || "Guest";
    const guestPays = d.billingModel === "GUEST_PAY";
    const recipient = guestPays
      ? entry.guestProfile?.email?.trim()
        ? { to: entry.guestProfile.email.trim(), greetName: guestName, skipReason: null }
        : { to: null, greetName: guestName, skipReason: "GUEST_HAS_NO_EMAIL" }
      : await resolveInvoiceRecipient(prisma, d.entryId);
    const content = renderPostStayChargeEmail({
      recipientName: recipient.greetName,
      bookingRef: entry.id,
      checkInDate: entry.checkInDate ?? new Date(),
      checkOutDate: entry.actualCheckOutDate ?? entry.checkOutDate ?? new Date(),
      description: d.description,
      currency: d.currency,
      charge: d.charge,
      serviceCharge: d.serviceCharge,
      serviceChargeRate: d.serviceChargeRate,
      gst: d.gst,
      gstRate: d.gstRate,
      total: d.total,
      balanceNow: d.balanceNow,
    });
    // The notice's record follows the send's outcome, which on the API server arrives after the
    // answer (2026-11-10): the desk is told it is on its way.
    const out = await dispatchStageEmailBestEffort(
      {
        prisma,
        entryId: d.entryId,
        actorId: d.actorId,
        inquiryId: entry.inquiryId,
        guestEmail: recipient.to,
        skipReason: recipient.skipReason,
        stage: Stage.S9,
        eventTypePrefix: "POST_STAY_CHARGE_EMAIL",
        after: async (o) => {
          const sent = o.status === "SENT";
          const reason = sent ? null : (o.reason ?? recipient.skipReason ?? "NOT_SENT");
          await prisma.communicationRecord.update({
            where: { id: d.commId },
            data: {
              sendStatus: sent ? "DISPATCHED" : "NOT_SENT",
              contentSummary: sent ? `Post-stay charge notice emailed to ${recipient.to}` : `Post-stay charge notice not emailed (${reason})`,
            },
          });
        },
      },
      content,
    );
    if (out.status === "QUEUED") return { sent: true, queued: true, to: recipient.to, reason: null };
    return { sent: out.status === "SENT", to: recipient.to, reason: out.status === "SENT" ? null : (out.reason ?? recipient.skipReason ?? "NOT_SENT") };
  } catch (e) {
    return { sent: false, to: null, reason: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * dispatchInvoice, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function dispatchInvoice(...args: Parameters<typeof dispatchInvoiceInner>): ReturnType<typeof dispatchInvoiceInner> {
  const out = await dispatchInvoiceInner(...args);
  const entryId = (await args[0].invoice.findUnique({ where: { id: args[1] }, select: { folio: { select: { entryId: true } } } }))?.folio?.entryId;
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2]);
  return out;
}

/** Which payer's share a bill bucket is, in the desk's words (2026-11-30). */
function payerShareWord(model: string | null | undefined): string {
  if (model === "GUEST_PAY") return "the guest's";
  if (model === "DIRECT_BILL") return "the account's";
  if (model === "TOUR_OPERATOR_VOUCHER") return "the travel agent's";
  return "that payer's";
}
