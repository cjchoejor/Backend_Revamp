import { enforceCompanyPoAnsweredForBill } from "../../lib/company-po.js";
import { bookingInvoiceLinesLeft, enforceBookingInvoiceHasCharges } from "../../lib/room-tax-invoices.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import { cleanPaymentBank } from "../../lib/payment-bank.js";
import { nuWords } from "./checkin-payment-service.js";
import { guestDisplayName } from "../../lib/guest-display-name.js";
import { effectiveCheckOutDate } from "../../lib/stay-dates.js";
import { FolioState, InvoiceState, InvoiceType, PaymentDirection, Stage } from "@prisma/client";
import { MissingConfigurationError, NotFoundError, ValidationError } from "../../lib/errors.js";
import * as s8CheckoutService from "./s8-checkout-service.js";
import { enforceBillingModelConfirmationMatches } from "../../policies/13-billing-model/p33-billing-model-confirmation-match.js";
import { enforceSettlementMethodCompatibility } from "../../policies/13-billing-model/p33-billing-model-settlement-method-compatibility.js";
import { enforceFolioLiveForS8Settlement } from "../../policies/13-billing-model/p31-folio-live-required-for-s8-settlement.js";
import { enforceEntryAtS8ForSettlementOperations } from "../../policies/01-availability/p01-entry-at-s8-for-checkout-progression.js";
import { enforceDamageAnsweredBeforeSettlement } from "../../policies/36-damage-assessment/p81-damage-assessment-gates.js";
import { readBookingDamages, unansweredDamageRooms } from "../../lib/damage-standing.js";
import { recomputeFolioOutstandingBalance } from "../../lib/folio-outstanding-from-payment.js";
import { allocateReadableId, READABLE_ID_PREFIXES } from "../../lib/readable-id.js";
import {
  enforceCreditCeilingFinalBalanceForSettlement,
  enforcePartialSettlementRequiresFomOrCreditExtension,
} from "../../policies/18-credit-extension-ceiling/p46-credit-ceiling-final-settlement.js";
import {
  enforceNightAuditsCompleteForStayBeforeSettlement,
  listStayNightOperatingDatesUtc,
} from "../../policies/24-night-audit/p61-night-audits-complete-for-stay-before-settlement.js";
import { bookingNightsOnBill } from "../application/s7-night-audit-service.js";
import {
  enforceApprovedAmendmentChainForSettlement,
  enforceRoomChargeSumMatchesFrozenRateBasis,
  sumRoomChargesInStayWindowUtc,
} from "../../policies/08-pricing-rate-plan/p22-settlement-rate-basis.js";
import { minMoney, toDecimal } from "../../lib/money.js";
import { computeOutstandingForBillingModel, listBillingModelBucketsForFolio } from "../../lib/folio-outstanding-per-billing-model.js";
import { evaluateAdvancePaymentCondition } from "./s3-payment-service.js";
import { frozenCompositionByRoom, splitFrozenRow } from "../../lib/frozen-room-composition.js";

function num(d: Prisma.Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d.toString());
}

export async function getFolio(prisma: PrismaClient, folioId: string) {
  const folio = await prisma.folio.findUnique({ where: { id: folioId } });
  if (!folio) throw new NotFoundError("Folio");
  return folio;
}

/**
 * Group-aware overrides for final-invoice creation.
 *
 * Returns fields to merge into `tx.invoice.create({ data })` so the invoice becomes
 * unambiguously "group" — its `templateKey` gains a `group-` prefix (invoice renderer can
 * key off this to switch layouts / add a GROUP header / group line items by room), and its
 * `metadata` gains `{ groupBooking: true, roomCount, guestCount, groupLeader }` describing
 * the whole group at issue time. Non-group entries get their existing template unchanged.
 *
 * Kept in one place so all three FINAL invoice call sites in this file (DIRECT_BILL,
 * VOUCHER outstanding, and the general issueInvoiceAtS8 façade) apply the same rules.
 */
async function resolveGroupInvoiceOverrides(
  db: PrismaClient | Prisma.TransactionClient,
  entryId: string,
  baseTemplateKey: string,
  baseMetadata: Record<string, unknown>,
): Promise<{ templateKey: string; metadata: Prisma.InputJsonValue }> {
  const entry = await db.entry.findUnique({ where: { id: entryId } });
  if (!entry || entry.groupBillingMode !== "GROUP_MASTER") {
    return { templateKey: baseTemplateKey, metadata: baseMetadata as Prisma.InputJsonValue };
  }
  const [profile, roomCount] = await Promise.all([
    entry.guestProfileId
      ? db.guestProfile.findUnique({
          where: { id: entry.guestProfileId },
          select: { title: true, firstName: true, lastName: true },
        })
      : Promise.resolve(null),
    db.roomAssignment.count({ where: { entryId } }),
  ]);
  const groupLeader =
    guestDisplayName(profile) || null;
  return {
    templateKey: baseTemplateKey.startsWith("group-") ? baseTemplateKey : `group-${baseTemplateKey}`,
    metadata: {
      ...baseMetadata,
      groupBooking: true,
      roomCount,
      guestCount: entry.guestCount ?? null,
      groupLeader,
    } as Prisma.InputJsonValue,
  };
}

/**
 * SIG-S8 — issue a DRAFT final invoice after settlement (cash/guest-pay paths that did not
 * auto-create one).
 *
 * Split-billing (Phase 3, 2026-07-25): when `input.billingModel` is provided, tag the
 * invoice with that bucket so the PDF renderer only includes matching lines and the
 * per-bucket outstanding is stamped as `totalAmount`. When omitted, produces a
 * whole-folio invoice (legacy behaviour).
 */
export async function issueInvoiceAtS8(
  prisma: PrismaClient,
  folioId: string,
  actorId: string,
  input: { entryId: string; templateKey?: string; billingModel?: string },
) {
  const folio = await prisma.folio.findUnique({ where: { id: folioId }, include: { entry: true } });
  if (!folio?.entry) throw new NotFoundError("Folio");
  if (folio.entryId !== input.entryId) throw new ValidationError("That bill is not this booking's — open the booking again");
  enforceEntryAtS8ForSettlementOperations({ currentStage: folio.entry.currentStage });
  if (folio.state === FolioState.PROVISIONAL) {
    throw new ValidationError("The bill has no stay charges yet — a tax invoice is issued once the guest has checked in");
  }
  if (folio.state !== FolioState.LIVE && folio.state !== FolioState.SETTLED && folio.state !== FolioState.OUTSTANDING) {
    throw new ValidationError(`This bill is ${billStateWord(folio.state)} — a tax invoice cannot be issued on it now`);
  }

  const targetBucket = input.billingModel?.trim() || null;
  if (targetBucket) {
    // Sanity check: the requested bucket must actually exist on this folio (either an
    // explicit line.billingModel match or lines that roll up to the primary).
    const buckets = await listBillingModelBucketsForFolio(prisma, folioId);
    if (!buckets.includes(targetBucket)) {
      throw new ValidationError(
        `Nothing on the bill is ${payerShareWord(targetBucket)} — pick a share that has charges`,
      );
    }
  }

  // The rooms' own tax invoices may already carry every charge (2026-12-03).
  await enforceBookingInvoiceHasCharges(prisma, folioId, targetBucket);
  // The company's bill waits for its PO, or the desk's word that they gave none (2026-12-10).
  await enforceCompanyPoAnsweredForBill(prisma, input.entryId, targetBucket ?? folio.billingModel);

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const invoiceId = await allocateReadableId(tx, "INVOICE" as const, now);
    // Per-bucket totalAmount when a specific bucket was requested; whole-folio otherwise.
    const totalAmount = targetBucket
      ? await computeOutstandingForBillingModel(tx, folioId, targetBucket)
      : null;
    const { templateKey, metadata } = await resolveGroupInvoiceOverrides(
      tx,
      input.entryId,
      input.templateKey?.trim() || "final-v1",
      {
        basis: "S8 issueFinalInvoice",
        stage: Stage.S8,
        ...(targetBucket ? { billingModel: targetBucket } : {}),
      },
    );
    return tx.invoice.create({
      data: {
        id: invoiceId,
        folioId,
        entryId: input.entryId,
        invoiceType: InvoiceType.FINAL,
        state: InvoiceState.DRAFT,
        templateKey,
        billingModel: targetBucket,
        totalAmount: totalAmount ?? undefined,
        issuedAt: now,
        issuedBy: actorId,
        metadata,
      },
    });
  });
}

/**
 * S8 settlement.
 *
 * Split-billing (Phase 3, 2026-07-25): when `input.billingModel` is present, the settlement
 * scopes to that bucket only:
 *   - Outstanding = per-bucket sum (via `computeOutstandingForBillingModel`)
 *   - PaymentRecord created stamped with `billingModel = X`
 *   - Invoice created stamped with `billingModel = X`
 *   - Folio state transitions to SETTLED only when the WHOLE folio (all buckets combined)
 *     reaches zero; otherwise it becomes / stays OUTSTANDING
 * When `input.billingModel` is absent → legacy whole-folio behaviour.
 *
 * `billingModelConfirmation` must match the target bucket (either `input.billingModel` when
 * provided, else `folio.billingModel`). This is the operator's typo-protection acknowledgement.
 */
export async function initiateSettlement(
  prisma: PrismaClient,
  folioId: string,
  actorId: string,
  input: {
    settlementMethod: string;
    billingModelConfirmation: string;
    /** Target bucket for split-billing settlement. Omit for whole-folio (legacy). */
    billingModel?: string;
    paymentVerificationRef?: string;
    bankName?: string;
    journalNumber?: string;
    partialAmount?: number;
    fomAcknowledgementRef?: string;
    nightAuditFomAcknowledgementRef?: string;
    voucherAmount?: number;
    /**
     * Where the invoice this settlement issues is emailed — the company's accounts for a direct
     * bill, the agency for a voucher shortfall (2026-09-18). Omitted → the party's email on file;
     * with none, the invoice is dispatched without an email (the desk hands it over).
     */
    invoiceDispatchedTo?: string;
    /**
     * Keep the invoice this settlement issues for the desk to send (2026-11-24, operator: "make this
     * sending invoice like how it has been done for the other papers like quotation, where there is
     * preview and then send"). It stays issued and not sent; the desk previews it and sends it by
     * email or WhatsApp from the tax invoice's card. The seal at Closed still waits for it to go out.
     * Left out, it is sent at once as before (`invoiceDispatchedTo`, else the party's email).
     */
    holdInvoicesForDesk?: boolean;
  },
  /**
   * Verified session context (2026-08-24) — NEVER read from the request body (spoofable).
   * The route passes `req.actor.level`; absent (legacy callers) is treated as L1, so the
   * partial-settlement gate fails closed onto the credit-extension path.
   */
  opts?: { actorLevel?: "L1" | "L2" | "L3" | "L4" },
) {
  const actorLevel = opts?.actorLevel ?? "L1";
  if (!input.settlementMethod?.trim()) throw new ValidationError("Pick how the guest pays");
  if (!input.billingModelConfirmation?.trim()) throw new ValidationError("Confirm who pays before settling");

  const folio = await prisma.folio.findUnique({ where: { id: folioId } });
  if (!folio) throw new NotFoundError("Folio");
  enforceFolioLiveForS8Settlement({ folioState: folio.state, bucketScoped: !!input.billingModel?.trim() });
  if (!folio.billingModel?.trim()) throw new MissingConfigurationError("Folio.billingModel");

  // Split-billing: resolve the TARGET bucket for this settlement call.
  //   - When `input.billingModel` is provided, it's the target (must exist on the folio).
  //   - Otherwise the folio's primary model is the target (legacy whole-folio).
  // The `billingModelConfirmation` typo-guard is verified against the target, not the
  // folio's primary — so an agent-bucket settlement expects operator to type "DIRECT_BILL".
  const targetBucket = input.billingModel?.trim() || folio.billingModel;
  if (input.billingModel?.trim()) {
    const buckets = await listBillingModelBucketsForFolio(prisma, folioId);
    if (!buckets.includes(targetBucket)) {
      throw new ValidationError(
        `Nothing on the bill is ${payerShareWord(targetBucket)} — pick a share that has charges`,
      );
    }
  }
  enforceBillingModelConfirmationMatches({ billingModelConfirmation: input.billingModelConfirmation, billingModel: targetBucket });

  const entry = await prisma.entry.findUnique({ where: { id: folio.entryId }, include: { reservation: true } });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryAtS8ForSettlementOperations({ currentStage: entry.currentStage });
  // A damage found at an inspection is answered before the bill is settled (2026-10-26, Policy 81).
  enforceDamageAnsweredBeforeSettlement({ unansweredRooms: unansweredDamageRooms(await readBookingDamages(prisma, entry.id)) });

  // Outstanding scope: whole-folio when settling everything, per-bucket when settling a
  // specific `input.billingModel`. Both paths must be Decimal-safe (never Number() drift).
  const isBucketScoped = !!input.billingModel?.trim();
  const outstandingDecScoped = isBucketScoped
    ? await computeOutstandingForBillingModel(prisma, folioId, targetBucket)
    : toDecimal(folio.outstandingBalance);
  const outstanding = Number(outstandingDecScoped.toFixed(2));
  if (outstanding < 0) throw new ValidationError("The bill reads paid over — record the refund of what was paid over first");
  // A payer's share with nothing left on it has been settled already (2026-09-18) — settling it
  // again would issue a second invoice and re-run the departure for nothing.
  if (isBucketScoped && outstandingDecScoped.lte(0)) {
    throw new ValidationError(`Nothing is owed on ${payerShareWord(targetBucket)} share — it is settled already`);
  }
  // Settling what the company owes makes its bill: its PO is asked first, or the desk says they gave
  // none (2026-12-10, operator: "make it optional and ask before the bill"). A share at nil makes no bill.
  if (outstandingDecScoped.gt(0)) await enforceCompanyPoAnsweredForBill(prisma, entry.id, targetBucket);

  // Early departure (2026-08-22): a shortened stay settles over the nights actually slept -
  // the effective checkout, never the frozen one (which would demand audits for, and room
  // charges on, nights the guest never spent here).
  const settlementCheckOut = entry.reservation ? effectiveCheckOutDate(entry) ?? entry.reservation.frozenCheckOutDate : null;
  let incompleteNightAuditDates: string[] = [];
  if (entry.reservation && settlementCheckOut) {
    // Every night of the stay asked of THIS booking's bill (2026-12-04), as the move to Check-out
    // asks it. The hotel's run is no proof: it audits the house, and a night audited while this
    // booking held no room for it (a stay extended over nights already gone) has a complete record
    // and nothing on this bill — settlement then refused on a rate mismatch that named no night
    // (ENT-20261122-0003). A night posted by the desk's own run, which leaves no hotel record, counts
    // as before (ENT-20260925-0022, 2026-10-22).
    const nights = listStayNightOperatingDatesUtc(entry.reservation.frozenCheckInDate, settlementCheckOut);
    const onBill = await bookingNightsOnBill(prisma, entry.id, nights);
    incompleteNightAuditDates = nights.map((n) => n.toISOString()).filter((iso) => !(onBill.get(iso.slice(0, 10)) ?? false));
  }
  enforceNightAuditsCompleteForStayBeforeSettlement({
    incompleteOperatingDateIsoList: incompleteNightAuditDates,
    fomNightAuditAcknowledgementRef: input.nightAuditFomAcknowledgementRef,
  });

  // Ceiling discharge (2026-08-17, operator ruling — same rule as charge posting): the
  // ceiling was sanctioned to cover the unpaid ADVANCE; once the advance is fully PAID with
  // real money the FOM's credit is discharged and the final-balance check stands down.
  let settlementCeiling =
    entry.reservation?.creditCeilingIfExtended != null ? num(entry.reservation.creditCeilingIfExtended) : null;
  if (settlementCeiling != null) {
    try {
      const adv = await evaluateAdvancePaymentCondition(prisma, { entryId: folio.entryId, folioId });
      if (adv.paidInFull) settlementCeiling = null;
    } catch {
      // keep the ceiling when the advance evaluation can't run — fail closed
    }
  }
  enforceCreditCeilingFinalBalanceForSettlement({
    outstanding,
    ceilingAmount: settlementCeiling,
    fomAcknowledgementRef: input.fomAcknowledgementRef,
    creditCeilingTier2AcknowledgedAt: entry.creditCeilingTier2AcknowledgedAt,
  });

  const amendments = await prisma.amendmentEventRecord.findMany({
    where: { entryId: folio.entryId },
    orderBy: { createdAt: "asc" },
  });
  enforceApprovedAmendmentChainForSettlement(amendments);

  const folioLinesAsPosted = await prisma.folioLine.findMany({
    where: { folioId },
    select: { id: true, chargeDate: true, lineType: true, amount: true },
  });
  const corrections = (await prisma.traceEvent.findMany({ where: { entryId: folio.entryId, eventType: "FOLIO.CHARGE_CORRECTED" }, select: { payload: true } }))
    .map((e) => e.payload as { correctionLineId?: unknown; originalLineId?: unknown; cause?: unknown } | null)
    .filter((p): p is { correctionLineId: string; originalLineId?: unknown; cause?: unknown } => !!p && typeof p.correctionLineId === "string");
  // The desk's own corrections (and the FOM's on the desk's ask), from their History records (2026-12-09).
  const deskCorrectionIds = new Set(corrections.filter((p) => p.cause === "DESK" || p.cause === "FOM_ASK").map((p) => p.correctionLineId));
  // A night put right when the package changed counts on the night it corrects (2026-12-09): made on the
  // check-out morning it is dated that day, which is not a night of the stay.
  const dateById = new Map(folioLinesAsPosted.map((l) => [l.id, l.chargeDate]));
  const packageNightOf = new Map(
    corrections
      .filter((p) => p.cause === "PACKAGE_CHANGED" && typeof p.originalLineId === "string" && dateById.has(p.originalLineId))
      .map((p) => [p.correctionLineId, dateById.get(p.originalLineId as string)!]),
  );
  const folioLines = folioLinesAsPosted.map((l) => (packageNightOf.has(l.id) ? { ...l, chargeDate: packageNightOf.get(l.id)! } : l));
  if (entry.reservation && settlementCheckOut) {
    const stayNights = listStayNightOperatingDatesUtc(entry.reservation.frozenCheckInDate, settlementCheckOut);
    // Per-room composition basis (2026-08-17): when the assignments carry frozen composition
    // subtotals, the audit posts room+meals per room per night from exactly these figures —
    // so Σ frozenSubtotal is the correct expectation. `frozenRate × nights` (one room's
    // room-only rate) stays as the legacy-flat fallback.
    const compositionRows = await prisma.roomAssignment.findMany({
      where: { entryId: folio.entryId, frozenSubtotal: { not: null } },
      select: { roomId: true, frozenSubtotal: true, startDate: true, endDate: true, isFoc: true },
    });
    // Rooms given free of charge carry 0 by design (2026-12-06): each room on the basis is either
    // priced above 0 or marked free, so an all-free stay reconciles against 0.
    const compositionFreeOfCharge =
      compositionRows.length > 0 && compositionRows.every((r) => r.isFoc === true || num(r.frozenSubtotal) > 0);
    const compositionExpectedTotal =
      compositionRows.length > 0
        ? compositionRows.reduce((s, r) => s + num(r.frozenSubtotal), 0)
        : null;
    // The accommodation half of the same basis (2026-09-11) — what Σ ROOM_CHARGE comes to once
    // the night audit posts the meal plan as its own F&B line. Read through the SAME helper the
    // audit posts from, so the two can never disagree about what a room-night is worth; that
    // disagreement is exactly what stranded ENT-20260908-0001 at settlement.
    const frozenSplit = frozenCompositionByRoom([entry.reservation?.frozenCommercialTerms ?? null]);
    const compositionAccommodationTotal =
      compositionRows.length > 0
        ? compositionRows.reduce((s, r) => {
            const split = splitFrozenRow({
              roomId: r.roomId,
              rowSubtotal: r.frozenSubtotal,
              rowNights:
                r.startDate && r.endDate
                  ? Math.max(1, Math.round((r.endDate.getTime() - r.startDate.getTime()) / 86_400_000))
                  : null,
              composition: frozenSplit.get(r.roomId),
            });
            return s + (split ? Number(split.accommodation.toString()) : num(r.frozenSubtotal));
          }, 0)
        : null;
    enforceRoomChargeSumMatchesFrozenRateBasis({
      frozenRatePerNight: num(entry.reservation.frozenRate),
      stayNightCount: stayNights.length,
      totalRoomChargesInStayWindow: sumRoomChargesInStayWindowUtc(
        folioLines,
        entry.reservation.frozenCheckInDate,
        settlementCheckOut,
      ),
      totalRoomChargesBeforeDeskCorrections: deskCorrectionIds.size
        ? sumRoomChargesInStayWindowUtc(
            folioLines.filter((l) => !deskCorrectionIds.has(l.id)),
            entry.reservation.frozenCheckInDate,
            settlementCheckOut,
          )
        : undefined,
      skipNumericReconciliation: amendments.length > 0,
      relativeTolerance: 0.02,
      compositionExpectedTotal,
      compositionAccommodationTotal,
      compositionFreeOfCharge,
    });
  }

  if (input.nightAuditFomAcknowledgementRef?.trim() && incompleteNightAuditDates.length) {
    const now = new Date();
    await prisma.traceEvent.create({
      data: {
        eventType: "SETTLEMENT.NIGHT_AUDIT_FOM_ACK_USED",
        actorId,
        actorLevel,
        entityType: "Folio",
        entityId: folioId,
        operation: "ACK",
        timestamp: now,
        stageContext: Stage.S8,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: {
          folioId,
          incompleteOperatingDates: incompleteNightAuditDates,
          nightAuditFomAcknowledgementRef: input.nightAuditFomAcknowledgementRef.trim(),
        },
        createdBy: actorId,
      },
    });
  }

  // Settlement method compatibility — reads from the TARGET bucket, not the folio's primary,
  // so that in a split folio the agent-bucket settlement is checked for DIRECT_BILL and the
  // guest-bucket settlement is checked for GUEST_PAY separately.
  const method = input.settlementMethod.trim();
  const billing = targetBucket;
  enforceSettlementMethodCompatibility({ billingModel: billing, settlementMethod: method });

  // Decimal-safe amount parsing so string inputs like "1099.75" don't drift via Number(). We keep
  // number-typed validation locals for the guardrails (isFinite / <0), but the amount that lands
  // in the paymentRecord is a Decimal. Zero is allowed since 2026-08-24 — "the guest pays nothing
  // now, the whole balance leaves with them" is a legal partial under the FOM/credit gate below.
  const partialNumeric = input.partialAmount == null ? undefined : Number(input.partialAmount);
  if (partialNumeric != null && (!Number.isFinite(partialNumeric) || partialNumeric < 0)) throw new ValidationError("The amount paid now cannot be below zero");
  const partialDec = input.partialAmount == null ? undefined : toDecimal(input.partialAmount);

  const voucherNumeric = input.voucherAmount == null ? undefined : Number(input.voucherAmount);
  if (method === "VOUCHER" && (voucherNumeric == null || !Number.isFinite(voucherNumeric) || voucherNumeric < 0)) {
    throw new ValidationError("Type the voucher's amount");
  }
  const voucherDec = input.voucherAmount == null ? undefined : toDecimal(input.voucherAmount);

  // Bucket-scoped outstanding is authoritative for split settlements; whole-folio otherwise.
  const outstandingDec = outstandingDecScoped;
  // Money paid now is never more than what is owed (2026-11-12): it used to be cut down to the
  // balance in silence, so the record could say less than the guest handed over. Refused in words.
  if (method !== "VOUCHER" && partialDec != null && partialDec.gt(outstandingDec)) {
    throw new ValidationError(
      `${nuWords(partialDec)} is more than the ${nuWords(outstandingDec.lt(0) ? 0 : outstandingDec)} still owed — type what the guest pays now`,
    );
  }
  const settleAmountDec =
    method === "VOUCHER"
      ? minMoney(voucherDec ?? 0, outstandingDec)
      : partialDec != null
        ? minMoney(partialDec, outstandingDec)
        : outstandingDec;
  const settleAmount = Number(settleAmountDec.toFixed(2));

  // The verification ref documents money actually taken now — a zero-pay partial (whole
  // balance sanctioned onto credit) has no transaction to reference.
  // Cash keeps its receipt reference; money through a bank gives its bank and journal number
  // instead (2026-11-12) — a QR payment's journal number is its proof.
  const bank = settleAmount > 0 ? await cleanPaymentBank(prisma, { method, bankName: input.bankName, journalNumber: input.journalNumber }) : { bankName: null, journalNumber: null };
  if (method === "CASH" && settleAmount > 0 && !input.paymentVerificationRef?.trim()) {
    throw new ValidationError("Type the reference of the cash payment");
  }

  // Partial settlement authority (2026-08-24, operator ruling — mirrors the S3 advance rule):
  // a guest-pay settlement that leaves a remainder is the hotel extending credit. It needs
  // FOM+ (L2+) — either the settling operator's own verified level, or an FOM-recorded credit
  // extension (unexpired, ceiling covering the remainder) that sanctions an L1 completing it.
  // The remainder is then S9's payment follow-up, the extension's expiry the pay-by date.
  // DIRECT_BILL (outstanding-by-model — the company is invoiced) and short-voucher settlements
  // (shortfall invoiced to the agent) are deliberately NOT this gate's business.
  const remainderDec = outstandingDec.sub(settleAmountDec);
  const isGuestPartial =
    partialDec != null &&
    method !== "VOUCHER" &&
    method !== "DIRECT_BILL" &&
    billing !== "DIRECT_BILL" &&
    remainderDec.gt(0);
  let partialSanction: "FOM_ACTOR" | "CREDIT_EXTENSION" | null = null;
  let partialCreditExtension: { id: string; ceilingAmount: number; expiresAt: Date | null } | null = null;
  if (isGuestPartial) {
    const credit = await prisma.creditExtensionCeilingRecord.findUnique({ where: { folioId } });
    if (credit) partialCreditExtension = { id: credit.id, ceilingAmount: num(credit.ceilingAmount), expiresAt: credit.expiresAt };
    partialSanction = enforcePartialSettlementRequiresFomOrCreditExtension({
      actorLevel,
      remainder: Number(remainderDec.toFixed(2)),
      creditExtension: partialCreditExtension,
    }).sanction;
  }

  // Bucket tag stamped on every write below. `null` when running whole-folio (legacy),
  // otherwise the target bucket string — routes payments/invoices to their bucket-scoped
  // ledger.
  const bucketTag = isBucketScoped ? targetBucket : null;

  // Invoices this settlement issues to a company or agency. They are created as DRAFTs inside
  // the transaction and dispatched for real once it commits (2026-09-18) — they used to be
  // written straight in as DISPATCHED, with no PDF, no email and no answer window, so the desk
  // said "sent" over a bill that had gone nowhere.
  const issuedToParty: string[] = [];
  const out = await prisma.$transaction(async (tx) => {
    issuedToParty.length = 0;
    // Voucher settlement IN (mutually exclusive with generic GUEST_PAY below — same settleAmount must not post twice).
    if (method === "VOUCHER") {
      if (settleAmount > 0) {
        const paymentId = await allocateReadableId(tx, "PAYMENT" as const);
        await tx.paymentRecord.create({
          data: {
            id: paymentId,
            folioId,
            entryId: folio.entryId,
            amount: settleAmount,
            paymentDirection: PaymentDirection.IN,
            // What it is (2026-09-18): the agency's voucher, not cash — it used to take the
            // column's CASH default, so a cash count included the agency's vouchers.
            paymentMethod: "VOUCHER",
            receivedAt: new Date(),
            recordedBy: actorId,
            stage: Stage.S8,
            notes: `VOUCHER:${settleAmount}${input.paymentVerificationRef ? `:${input.paymentVerificationRef}` : ""}`,
            billingModel: bucketTag,
          },
        });
      }
    } else if (method !== "DIRECT_BILL") {
      // Money taken at the desk is money received, whatever the folio's billing model
      // (2026-09-18): this used to record the payment only on a GUEST_PAY folio, so cash a guest
      // handed over on an agency or government stay never reached the ledger and the bill went
      // OUTSTANDING for the full amount. A direct bill takes no money here — it is invoiced.
      if (settleAmount > 0) {
        const paymentId = await allocateReadableId(tx, "PAYMENT" as const);
        await tx.paymentRecord.create({
          data: {
            id: paymentId,
            folioId,
            entryId: folio.entryId,
            amount: settleAmount,
            paymentDirection: PaymentDirection.IN,
            paymentMethod: method,
            bankName: bank.bankName,
            journalNumber: bank.journalNumber,
            receivedAt: new Date(),
            recordedBy: actorId,
            stage: Stage.S8,
            notes: `${method}${(input.paymentVerificationRef || bank.journalNumber) ? `:${input.paymentVerificationRef || bank.journalNumber}` : ""}`,
            billingModel: bucketTag,
          },
        });
      }
    }

    // Whole-folio ledger recompute (always — the aggregate `Folio.outstandingBalance` field
    // remains the master total across all buckets). Per-bucket sub-totals are computed
    // on-demand via `computeOutstandingForBillingModel`.
    await recomputeFolioOutstandingBalance(tx, folioId);
    const ledgerAtIssuance = await tx.folio.findUniqueOrThrow({ where: { id: folioId }, select: { outstandingBalance: true } });
    const wholeFolioBalanceClosed = toDecimal(ledgerAtIssuance.outstandingBalance).equals(0);
    const outstandingAtIssuance = num(ledgerAtIssuance.outstandingBalance);
    // For bucket-scoped settlements, also compute the target bucket's post-payment balance
    // so we can decide whether to mark this bucket's invoice as DISPATCHED (bucket cleared)
    // vs OUTSTANDING (bucket still owes something).
    const bucketAfterDec = isBucketScoped
      ? await computeOutstandingForBillingModel(tx, folioId, targetBucket)
      : outstandingDecScoped.sub(toDecimal(settleAmount));
    const bucketClosedAfter = bucketAfterDec.equals(0);
    const bucketAfter = Number(bucketAfterDec.toFixed(2));

    // Direct bill → issue the invoice (bucket-tagged when split) — only when something is owed
    // (2026-11-27): a bill at nil closes with no invoice to the company, as a voucher at nil does.
    // …and not when the rooms' own tax invoices already carry every charge of that share (2026-12-03).
    const linesLeftForInvoice = await bookingInvoiceLinesLeft(tx, folioId, bucketTag);
    if ((billing === "DIRECT_BILL" || method === "DIRECT_BILL") && outstandingDecScoped.gt(0) && linesLeftForInvoice !== 0) {
      const { templateKey, metadata } = await resolveGroupInvoiceOverrides(tx, folio.entryId, "final-v1", {
        settlementMethod: method,
        billingModel: billing,
        outstandingBalance: ledgerAtIssuance.outstandingBalance.toString(),
        ...(isBucketScoped ? { bucketOutstanding: bucketAfter } : {}),
      });
      const directBillInvoiceId = await allocateReadableId(tx, "INVOICE" as const);
      await tx.invoice.create({
        data: {
          id: directBillInvoiceId,
          folioId,
          entryId: folio.entryId,
          invoiceType: InvoiceType.FINAL,
          state: InvoiceState.DRAFT,
          templateKey,
          billingModel: bucketTag,
          totalAmount: isBucketScoped ? outstandingDecScoped : undefined,
          issuedAt: new Date(),
          issuedBy: actorId,
          metadata,
        },
      });
      issuedToParty.push(directBillInvoiceId);
    }

    if (method === "VOUCHER" && bucketAfter > 0 && linesLeftForInvoice !== 0) {
      const { templateKey: voucherTemplateKey, metadata: voucherMetadata } = await resolveGroupInvoiceOverrides(
        tx,
        folio.entryId,
        "agent-billing-v1",
        {
          settlementMethod: method,
          voucherCovered: settleAmount,
          remaining: bucketAfter,
          billingModel: billing,
        },
      );
      const voucherInvoiceId = await allocateReadableId(tx, "INVOICE" as const);
      await tx.invoice.create({
        data: {
          id: voucherInvoiceId,
          folioId,
          entryId: folio.entryId,
          invoiceType: InvoiceType.FINAL,
          state: InvoiceState.DRAFT,
          templateKey: voucherTemplateKey,
          billingModel: bucketTag,
          totalAmount: bucketAfterDec,
          issuedAt: new Date(),
          issuedBy: actorId,
          metadata: voucherMetadata,
        },
      });
      issuedToParty.push(voucherInvoiceId);
    }

    // Folio state transitions:
    //   - Whole-folio balance closed → SETTLED (the folio is done regardless of scope).
    //   - Whole-folio balance > 0    → OUTSTANDING (something still owed on some bucket).
    // A bucket-scoped settlement that fully clears its bucket but leaves others unpaid
    // stays OUTSTANDING at the folio level — which is correct: the folio isn't done yet.
    const isDirectBillPath = billing === "DIRECT_BILL" || method === "DIRECT_BILL";
    const nextState = isDirectBillPath
      ? FolioState.OUTSTANDING
      : wholeFolioBalanceClosed
        ? FolioState.SETTLED
        : FolioState.OUTSTANDING;
    // Preserve original `balanceClosed` name for trace payload below.
    const balanceClosed = wholeFolioBalanceClosed;
    // Suppress unused-var complaint on bucketClosedAfter (kept for potential future use).
    void bucketClosedAfter;
    // Prisma extension `enforceFolioSettledOutstandingGuard` reads `_base` (non-interactive client),
    // so it does not see `recomputeFolioOutstandingBalance` writes on `tx`. Passing explicit zero
    // lets the guard use `data.outstandingBalance` when closing to SETTLED.
    // The guest leaves with this settlement unless it is one payer's share and another share is still
    // open at the desk. Only then is the bill sealed: the master bill freezes at the seal, so a share
    // settled early (the agency's voucher) left it reading "frozen" while the guest still owed and a
    // charge could still be corrected (2026-11-26).
    let lastPayerAtDesk = false;
    if (isBucketScoped && !wholeFolioBalanceClosed && !isDirectBillPath) {
      lastPayerAtDesk = (await otherSettlementBucketsStillOpen(tx, folioId, targetBucket)).length === 0;
    }
    const guestLeaves = !isBucketScoped || wholeFolioBalanceClosed || isDirectBillPath || lastPayerAtDesk;
    const updated = await tx.folio.update({
      where: { id: folioId },
      data: {
        state: nextState,
        ...(nextState === FolioState.SETTLED ? { outstandingBalance: 0 } : {}),
        ...(guestLeaves ? { closedAt: new Date(), closedBy: actorId } : { closedAt: null, closedBy: null }),
      },
    });

    // Physical checkout: room becomes DEPARTED_DIRTY + W24 timer (AC-S8-01/03).
    //
    // Split-billing (Phase 3): a BUCKET-scoped settlement (e.g., just the agent side)
    // leaves the guest still in-house; the room stays OCCUPIED until every bucket is done.
    // A WHOLE-FOLIO settlement is the guest leaving — full OR partial (2026-08-17, found
    // live: a partial cash settlement left every room OCCUPIED and S9 unreachable; SIG-S9
    // §51 explicitly exits S8 with the folio OUTSTANDING and the rooms released — the
    // remainder is S9's payment follow-up, not a reason to keep the rooms).
    // A share settled at the desk releases the rooms once it was the LAST payer still open here
    // (2026-09-18): every other share either owes nothing or has gone on an invoice (a voucher
    // shortfall, a direct bill) — what it still owes is then S9's to collect, not a reason to keep
    // the guest's room. Without this, settling the agency's voucher short left the room OCCUPIED
    // and Closed unreachable.
    // An event booking (2026-12-10) has no rooms to leave: settling its bill is the whole of it.
    if (guestLeaves && entry.kind !== "EVENT") {
      await s8CheckoutService.completeCheckoutPhysicalDeparture(tx as unknown as PrismaClient, folio.entryId, actorId);
    }

    // Trace settlement outcome so the audit + entry timeline show what happened.
    // A direct bill leaves the whole balance owed by design — the company is invoiced; that is
    // not a part-payment, whatever amount the caller sent (2026-09-18).
    const isPartial =
      !balanceClosed &&
      !isDirectBillPath &&
      (partialDec != null || (method === "VOUCHER" && (voucherDec ?? toDecimal(0)).lt(outstandingDec)));
    const finalState = updated.state;
    await tx.traceEvent.create({
      data: {
        eventType: isPartial
          ? "SETTLEMENT.PARTIAL"
          : finalState === FolioState.SETTLED
            ? "SETTLEMENT.COMPLETED"
            : "SETTLEMENT.OUTSTANDING",
        actorId,
        actorLevel,
        entityType: "Folio",
        entityId: folioId,
        operation: "UPDATE",
        timestamp: new Date(),
        stageContext: Stage.S8,
        inquiryId: entry.inquiryId,
        entryId: folio.entryId,
        payload: {
          folioId,
          settlementMethod: method,
          billingModel: billing,
          settledAmount: settleAmount,
          outstandingBefore: outstanding,
          outstandingAfter: outstandingAtIssuance,
          folioState: finalState,
          // Split-billing metadata: which bucket this call targeted + its post-payment balance.
          bucketScoped: isBucketScoped,
          bucketTargeted: bucketTag,
          bucketOutstandingAfter: bucketAfter,
          // Partial-settlement sanction (2026-08-24): what authorised leaving a remainder —
          // the settling FOM's own level, or the credit extension on file.
          partialSanction,
          ...(partialSanction === "CREDIT_EXTENSION" && partialCreditExtension
            ? {
                creditExtensionId: partialCreditExtension.id,
                creditExtensionCeiling: partialCreditExtension.ceilingAmount,
                creditExtensionExpiresAt: partialCreditExtension.expiresAt ? partialCreditExtension.expiresAt.toISOString() : null,
              }
            : {}),
        },
        createdBy: actorId,
      },
    });

    return updated;
  });

  // Dispatch what the settlement issued — the real act: PDF, email to the party, answer window.
  // Best-effort after the commit: the settlement stands either way, and an invoice whose dispatch
  // failed stays DRAFT, which the desk offers to send again (and S9 closure refuses to pass).
  if (issuedToParty.length > 0 && input.holdInvoicesForDesk === true) {
    await prisma.traceEvent
      .createMany({
        data: issuedToParty.map((invoiceId) => ({
          eventType: "INVOICE.HELD_FOR_DESK",
          actorId,
          actorLevel,
          entityType: "Invoice",
          entityId: invoiceId,
          operation: "UPDATE" as const,
          timestamp: new Date(),
          stageContext: Stage.S8,
          inquiryId: entry.inquiryId,
          entryId: folio.entryId,
          payload: { invoiceId, cause: "SETTLEMENT", settlementMethod: method },
          createdBy: actorId,
        })),
      })
      .catch(() => undefined);
  } else if (issuedToParty.length > 0) {
    const { dispatchInvoice } = await import("./s9-service.js");
    for (const invoiceId of issuedToParty) {
      try {
        await dispatchInvoice(prisma, invoiceId, actorId, { dispatchedTo: input.invoiceDispatchedTo });
      } catch (e) {
        await prisma.traceEvent
          .create({
            data: {
              eventType: "INVOICE.SETTLEMENT_DISPATCH_FAILED",
              actorId,
              actorLevel,
              entityType: "Invoice",
              entityId: invoiceId,
              operation: "ALERT",
              timestamp: new Date(),
              stageContext: Stage.S8,
              inquiryId: entry.inquiryId,
              entryId: folio.entryId,
              payload: { invoiceId, error: (e as Error)?.message ?? String(e) },
              createdBy: actorId,
            },
          })
          .catch(() => {});
      }
    }
  }

  return out;
}

/**
 * The payers' shares still open at the desk, other than `except` (2026-09-18): a share owes
 * something and has no FINAL invoice carrying it. A share that has gone on an invoice (a direct
 * bill, a voucher shortfall) is the payer's to settle after the stay.
 */
async function otherSettlementBucketsStillOpen(tx: Prisma.TransactionClient, folioId: string, except: string): Promise<string[]> {
  const open: string[] = [];
  for (const b of await listBillingModelBucketsForFolio(tx, folioId)) {
    if (b === except) continue;
    const owed = await computeOutstandingForBillingModel(tx, folioId, b);
    if (owed.lte(0)) continue;
    const invoiced = await tx.invoice.findFirst({
      where: { folioId, invoiceType: InvoiceType.FINAL, billingModel: b, state: { not: InvoiceState.SUPERSEDED } },
      select: { id: true },
    });
    if (!invoiced) open.push(b);
  }
  return open;
}

export type SettlementBucket = {
  /** The payer's share — the billing model its lines carry. */
  billingModel: string;
  /** The folio's primary model — the share the stay's package and the advance belong to. */
  isPrimary: boolean;
  /** What the share's lines add up to (charges net of credit notes, taxes included). */
  charges: number;
  /** What the share still owes. */
  outstanding: number;
  /** A FINAL invoice carrying this share, when it went on one (a direct bill, a voucher shortfall). */
  invoiceId: string | null;
};

/**
 * The folio's shares by payer — the guest's own extras apart from the agency's package or the
 * company's account (2026-09-18). The desk settles each share on its own when more than one
 * still owes, so extras never go on the agency's invoice and the package never on the guest.
 * All figures are Decimal-summed here; the desk only reads them.
 */
export async function listSettlementBuckets(prisma: PrismaClient, folioId: string) {
  const folio = await prisma.folio.findUnique({ where: { id: folioId }, select: { id: true, billingModel: true, state: true } });
  if (!folio) throw new NotFoundError("Folio");
  const primary = folio.billingModel?.trim() || null;
  const buckets: SettlementBucket[] = [];
  for (const b of await listBillingModelBucketsForFolio(prisma, folioId)) {
    const isPrimary = b === primary;
    const lines = await prisma.folioLine.aggregate({
      where: isPrimary ? { folioId, OR: [{ billingModel: b }, { billingModel: null }] } : { folioId, billingModel: b },
      _sum: { amount: true },
    });
    const outstanding = await computeOutstandingForBillingModel(prisma, folioId, b);
    const invoice = await prisma.invoice.findFirst({
      where: { folioId, invoiceType: InvoiceType.FINAL, billingModel: b, state: { not: InvoiceState.SUPERSEDED } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    buckets.push({
      billingModel: b,
      isPrimary,
      charges: Number(toDecimal(lines._sum.amount).toFixed(2)),
      outstanding: Number(outstanding.toFixed(2)),
      invoiceId: invoice?.id ?? null,
    });
  }
  // The primary share first — the stay as it was sold — then the others.
  buckets.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.billingModel.localeCompare(b.billingModel));
  return { folioId, folioState: folio.state, primary, buckets };
}

/** Which payer's share a bill bucket is, in the desk's words (2026-11-30). */
function payerShareWord(model: string | null | undefined): string {
  if (model === "GUEST_PAY") return "the guest's";
  if (model === "DIRECT_BILL") return "the account's";
  if (model === "TOUR_OPERATOR_VOUCHER") return "the travel agent's";
  return "that payer's";
}

/** Where a bill stands, in the desk's words (2026-11-30). */
function billStateWord(state: string): string {
  const w: Record<string, string> = {
    PROVISIONAL: "not started yet",
    LIVE: "still open",
    OUTSTANDING: "settled with money still owed",
    SETTLED: "settled",
    CLOSED: "closed",
    WRITTEN_OFF: "written off",
  };
  return w[state] ?? "not open";
}
