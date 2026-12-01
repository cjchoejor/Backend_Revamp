import { enforcePreferenceAnsweredForReserve } from "./guest-preference-service.js";
import { cancellationWordsForTerms } from "../../lib/cancellation-policy.js";
import { resolveSendTo } from "../../lib/send-to.js";
import { enforceProformaNotLapsed, stopProformaValidityTx } from "./proforma-validity-service.js";
import { enforceEarlierAdvanceAnswered } from "../../lib/refund-money.js";
import type { PrismaClient } from "@prisma/client";
import { guestDisplayName } from "../../lib/guest-display-name.js";
import { CommunicationType, InvoiceType, Stage } from "@prisma/client";
import { toDecimal } from "../../lib/money.js";
import { MissingConfigurationError, NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { resolveRoomTypesFace } from "../../lib/paper-room-types.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { generateConfirmationVoucher } from "../infrastructure/document-generation-service.js";
import { scheduleS4StageDwellWarningMonitor } from "../../lib/schedule-s4-dwell-warning-monitor.js";
import { evaluateAdvancePaymentCondition } from "./s3-payment-service.js";
import { confirmCommittedHoldTx } from "./s3-hold-service.js";
import { enforceHighValueConfirmationAuthority } from "../../policies/16-confirmation-authority/p40-confirmation-authority.js";
import { enforceMultiBookingAcknowledgedIfOverlappingReservationExists } from "../../policies/04-duplicate-detection/p13-multi-booking-ack-required.js";
import { enforceFocReverificationBeforeConfirmation } from "../../policies/15-foc/p39-foc-reverify-before-confirmation.js";
import { enforceOverbookingRequiresGmMitigationBeforeConfirmation } from "../../policies/17-overbooking/p41-overbooking-requires-gm-mitigation.js";
import { enforceConferenceVerificationBeforeConfirmation } from "../../policies/27-work-order/p67-conference-verification-required.js";
import { enforceCancellationDisclosurePresent } from "../../policies/14-cancellation/p34-cancellation-terms-disclosure-required.js";
import {
  enforceQuotationPresentForS4Confirmation,
  enforceBillingModelFixatedForS4Confirmation,
  enforceCommittedHoldReadyForS4Confirmation,
  enforceEntryAtS3ForReservationConfirmation,
  enforceProformaInvoicePresentForS4Confirmation,
  enforceProformaDispatchedWhenAdvancePaid,
  enforceDispatchedProformaGuestAnswerRecordedForS4Confirmation,
  enforceProvisionalFolioPresentForS4Confirmation,
} from "../../policies/16-confirmation-authority/p40-s4-confirmation-readiness-gates.js";
import { enforceEntryVersionMatchesClientForOptimisticLock } from "../../policies/01-availability/p01-entry-version-optimistic-lock-match.js";
import { enforceEntryActiveForStageTransition } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { enforceCommitmentRateFreezeAtS4 } from "../../policies/08-pricing-rate-plan/p20-commitment-rate-freeze-at-s4.js";
import { resolveOperativeQuotation } from "../../lib/operative-quotation.js";
import { dispatchConfirmationVoucherTx } from "./communication-service.js";
import { createH1AtS4ConfirmationTx } from "./handoff-service.js";
import { allocateReadableId, READABLE_ID_PREFIXES } from "../../lib/readable-id.js";
import { dispatchStageEmailBestEffort } from "../infrastructure/stage-email-helpers.js";
import { renderReservationConfirmationEmail } from "../infrastructure/stage-email-templates.js";
import { generateOrLoadConfirmationVoucherPdf } from "./confirmation-voucher-pdf-service.js";
import { initialiseTasks as initialisePreArrivalTasks } from "./pre-arrival-service.js";
import { latestDispatchedInForce, retireSupersededReplyWaitsBestEffort } from "../../lib/reply-waits.js";
import { recordHeldDocument } from "../../lib/held-documents.js";
import { loadEmailContact } from "../infrastructure/hotel-email-identity.js";

function commercialTermsHaveRateBasis(terms: unknown): boolean {
  if (!terms || typeof terms !== "object") return false;
  const t = terms as Record<string, unknown>;
  if (typeof t.ratePlanId === "string" && t.ratePlanId.length > 0) return true;
  if (typeof t.resolvedRatePlanId === "string" && t.resolvedRatePlanId.length > 0) return true;
  const numericKeys = ["nightlyRate", "rate", "effectiveRate", "resolvedNightlyRate", "resolvedRateAmount"] as const;
  return numericKeys.some((k) => typeof t[k] === "number" && Number.isFinite(t[k] as number));
}

function getNightlyRate(terms: any): number {
  if (typeof terms?.nightlyRate === "number") return terms.nightlyRate;
  if (typeof terms?.rate === "number") return terms.rate;
  if (typeof terms?.effectiveRate === "number") return terms.effectiveRate;
  if (typeof terms?.resolvedNightlyRate === "number") return terms.resolvedNightlyRate;
  if (typeof terms?.resolvedRateAmount === "number") return terms.resolvedRateAmount;
  return 0;
}

async function confirmReservationInner(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  input?: {
    version?: number;
    /**
     * Internal-only (never exposed on the HTTP route): the in-place SAME-TYPE room change
     * re-freezes commercial terms IDENTICAL to a reservation an authorized actor already
     * confirmed — re-testing the swapping operator's band against the unchanged value would
     * let the high-value gate strand an L1's sanctioned swap mid-walk (2026-08-13 ruling:
     * same-type is L1+). Mirrors the discount-authority carry in the same composite. A
     * cross-type change never sets this — its value DID change, so the gate re-tests.
     */
    carryHighValueAuthority?: boolean;
    /**
     * Internal-only, like the one above (2026-09-19): a room change, re-price or seating repair
     * re-freezes the SAME dates, so whether the guest holds another booking over them was already
     * answered — at this booking's freeze, or at the other booking's (Policy 13 fires on whichever
     * is confirmed second). Re-asking it here stranded the walk after its irreversible re-entry:
     * a group whose leader later booked their own room over the same nights could no longer change
     * a room in-house. A stay extension never sets this — its dates change, and the walk asks the
     * question first.
     */
    carryMultiBookingAcknowledgement?: boolean;
    /**
     * Internal-only (2026-09-19): the walk's re-freeze does not reopen the advance question. The
     * money story was settled when the booking was first confirmed — by payment or by the FOM's
     * credit — and the walk's hold re-placement already skips the same gate (Policy 42, trigger
     * ROOM_CHANGE) for that reason. Re-asking it here could strand an in-house booking at Set up
     * after the irreversible re-entry: a credit extension that covered the gate "until check-in"
     * has lapsed by the time the guest needs a room change. An extension's own money is taken on
     * its interim invoice before the commit (Policy 80).
     */
    carryAdvanceCondition?: boolean;
    /**
     * Internal-only (2026-10-12, operator ruling: "no paper goes to a guest unless the desk
     * chooses"): every room-change walk re-confirms, and this used to email the guest the new
     * voucher on its own. Set by the walk, the voucher is still generated and its communication
     * still minted (the S4→Arrival answer gate reads it), but the email is held — skipped with
     * reason HELD_FOR_DESK_DECISION — and the walk records a HeldDocument the desk answers
     * (send by email · mark sent on WhatsApp · don't send). Since 2026-10-29 the desk's own
     * Reserve holds it too (`confirmReservationForDesk`): nothing is emailed on the click.
     */
    holdGuestEmail?: boolean;
  },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      quotations: { orderBy: { createdAt: "desc" } },
      segments: { orderBy: { segmentNumber: "desc" }, take: 1 },
      folio: { include: { invoices: true, billingModelTransitions: { orderBy: { createdAt: "desc" }, take: 1 } } },
      committedHold: true,
      cancellationDisclosure: true,
      guestProfile: true,
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryAtS3ForReservationConfirmation({ currentStage: entry.currentStage });
  enforceEntryActiveForStageTransition({ status: entry.status });
  if (input?.version == null) throw new ValidationError("version is required");
  enforceEntryVersionMatchesClientForOptimisticLock({ entryVersion: entry.version, clientVersion: input.version });

  const segmentId = entry.segments[0]?.id;
  if (!segmentId) throw new ValidationError("This booking could not be read as it stands — reload the page and try again");

  // Generate-vs-send: freeze from the operative quotation (ACCEPTED when there is one, otherwise
  // the newest live SENT/DRAFT). Requiring ACCEPTED here would have re-imposed "must send" one
  // stage later than the S2 gate we just relaxed. See p40 / p07 for the ruling and deviation.
  const acceptedCfg = resolveOperativeQuotation(entry.quotations, segmentId);
  enforceQuotationPresentForS4Confirmation({ hasQuotation: !!acceptedCfg });
  const accepted = acceptedCfg!;

  if (!input?.carryHighValueAuthority) {
    const thresholds = await requireActiveConfigValue<any>(prisma, "confirmation.authorityThresholds").catch(() => ({}) as any);
    const rate = getNightlyRate(accepted.commercialTerms as any);
    await enforceHighValueConfirmationAuthority(prisma, { actorId, nightlyRate: rate, thresholds });
  }

  enforceProvisionalFolioPresentForS4Confirmation({ folio: entry.folio });
  const folio = entry.folio!;
  // Authoritative: latest BillingModelTransitionRecord.toModel (SIG-S4 §2.1 sourcing table)
  const billingModel = folio.billingModelTransitions[0]?.toModel;
  enforceBillingModelFixatedForS4Confirmation({ billingModel });

  enforceCancellationDisclosurePresent({ hasCancellationDisclosure: !!entry.cancellationDisclosure });

  // Require at least one proforma invoice unless waived by config (not implemented in this slice).
  const proformas = folio.invoices.filter((i) => i.invoiceType === InvoiceType.PROFORMA);
  enforceProformaInvoicePresentForS4Confirmation({ hasProformaInvoice: proformas.length > 0 });

  // …and once the guest has actually paid an advance, that proforma must have gone OUT to
  // them — money changing hands has to be documented (2026-07-28). Keyed on the amount
  // RECEIVED, not what is asked: nothing may be asked while a guest still chooses to pay
  // something up front, and that voluntary payment needs an
  // invoice just the same.
  const advanceEvaluation = await evaluateAdvancePaymentCondition(prisma, { entryId, folioId: folio.id });
  // Only the ADVANCE needs the proforma (2026-09-18): money taken before check-in. A mid-stay
  // interim payment went out on its own interim invoice (Policy 80 — bill before money), and a
  // payment against a room's share or a settlement is not an advance. Counting them stranded an
  // in-house booking at Set up the moment a room change or an extension re-froze it after an
  // interim payment, whenever its advance had never gone out on a proforma.
  // …and only money taken at SET UP, before the booking was first frozen (2026-09-19). Money taken
  // after it (Reserve, Arrival, Check-in) is documented by the confirmation voucher — the desk
  // takes it with no proforma sent, by design (bill-before-money applies at Set up only). Counting
  // it stranded any later room change or re-price at Set up: the walk re-freezes after its
  // irreversible re-entry, and a booking reserved on an FOM credit extension whose guest paid at
  // check-in had no dispatched proforma to show. The first freeze only ever sees Set-up money.
  const advancePaid = await prisma.paymentRecord.aggregate({
    where: {
      folioId: folio.id,
      paymentDirection: "IN",
      interimPaymentRequestId: null,
      OR: [{ stage: null }, { stage: Stage.S3 }],
    },
    _sum: { amount: true },
  });
  enforceProformaDispatchedWhenAdvancePaid({
    proformaInvoices: proformas.map((i) => ({ state: i.state, dispatchedAt: i.dispatchedAt })),
    totalAdvanceReceived: Number(toDecimal(advancePaid._sum.amount).toFixed(2)),
  });

  // …and once the proforma actually went OUT, the guest's answer must be on record before the
  // freeze (2026-07-31 operator ruling — narrows the 2026-07-28 "evidence, never a gate" rule for
  // this one boundary). Latest dispatch decides: a re-issued proforma re-opens the question.
  // Segment-scoped (2026-08-02): only dispatches from the CURRENT segment count — a prior
  // segment's bill (and its answer, or lack of one) belongs to a sealed pass and must neither
  // satisfy nor block this segment's freeze. CommunicationRecord carries no segmentId, so the
  // scope is the segment's time window, same convention as segment-history.
  const currentSegmentForComms = await prisma.segment.findFirst({
    where: { entryId },
    orderBy: { segmentNumber: "desc" },
    select: { startedAt: true },
  });
  // The proforma in force — a replaced one's answer is never demanded (2026-10-13).
  const latestProformaComm = await latestDispatchedInForce(prisma, {
    entryId,
    commType: CommunicationType.PROFORMA_INVOICE,
    since: currentSegmentForComms?.startedAt ?? null,
  });
  enforceDispatchedProformaGuestAnswerRecordedForS4Confirmation({
    latestDispatchedProformaComm: latestProformaComm,
  });

  const holdCfg = entry.committedHold;
  enforceCommittedHoldReadyForS4Confirmation({ hold: holdCfg });
  const hold = holdCfg!;

  if (!input?.carryMultiBookingAcknowledgement) {
    await enforceMultiBookingAcknowledgedIfOverlappingReservationExists(prisma, {
      entryId,
      guestProfileId: entry.guestProfileId,
      checkInDate: entry.checkInDate ?? new Date(),
      checkOutDate: entry.checkOutDate ?? new Date(Date.now() + 86400_000),
    });
  }

  await enforceOverbookingRequiresGmMitigationBeforeConfirmation(prisma, { entryId, otaSource: entry.otaSource });

  if (entry.useType === "GROUP" || entry.useType === "CONFERENCE") {
    const roomsRequested = Number((accepted.commercialTerms as any)?.roomsRequested ?? 1);
    const focRoomsRequested = Number((accepted.commercialTerms as any)?.focRoomsRequested ?? 0);
    await enforceFocReverificationBeforeConfirmation(prisma, { entryId, useType: entry.useType, roomsRequested, focRoomsRequested });
  }

  await enforceConferenceVerificationBeforeConfirmation(prisma, { entryId, useType: entry.useType });

  // S4 readiness: H1 checklist must exist
  const h1Checklist = await requireActiveConfigValue<any>(prisma, "handoff.H1.checklist");
  const ackWindows = await requireActiveConfigValue<Record<string, number>>(prisma, "acknowledgement.windowPerType");
  const voucherAckSeconds = Number((ackWindows as any)?.voucher ?? 172800);
  const preArrivalDays = await requireActiveConfigValue<number>(prisma, "preArrival.windowDays").catch(() => 1);
  const h1SameTeamAutoFulfil = await requireActiveConfigValue<boolean>(prisma, "ownership.s4.sameTeamAutoFulfilH1").catch(() => false);

  const ceiling = await prisma.creditExtensionCeilingRecord.findUnique({ where: { folioId: folio.id } }).catch(() => null);

  // Reuses the evaluation resolved for the proforma-dispatch gate above — same folio, same
  // thresholds, nothing in between mutates payments.
  const advanceStatus = advanceEvaluation;
  if (!advanceStatus.satisfied && !input?.carryAdvanceCondition) {
    throw new PolicyGateBlockedError(
      "ADVANCE_OR_CREDIT_REQUIRED",
      "The advance is not paid yet — take the payment, or ask the FOM to give credit, then reserve",
    );
  }

  // Held-vs-Reserved by payment confidence (2026-08-07, operator ruling): the freeze happens
  // either way (Reservation row, frozen terms, no TTL), but the ROOMS only earn the "Reserved"
  // label when the money story is closed — advance paid in full, or the remainder is a
  // sanctioned at-check-out deferral. Anything else (partial/installments due before or at
  // check-in, or a credit-extension cover) keeps the rooms visibly "Held" until the money
  // lands; `confirmHeldRoomsAfterFullPaymentTx` flips them the moment it does. The claims
  // block other bookings identically in both states — this is confidence display + escalation,
  // never a weaker block.
  const reservationPaymentPending =
    !advanceEvaluation.paidInFull && advanceEvaluation.paymentPlan?.balanceDueAt !== "AT_CHECKOUT";

  const result = await prisma.$transaction(async (tx) => {
    const now = new Date();

    const s3Dwell = await tx.stageDwellRecord.findFirst({
      where: { entryId, stage: Stage.S3, exitedAt: null },
      orderBy: { enteredAt: "desc" },
    });
    if (s3Dwell) {
      await tx.stageDwellRecord.update({
        where: { id: s3Dwell.id },
        data: {
          exitedAt: now,
          dwellSeconds: Math.max(0, Math.floor((now.getTime() - s3Dwell.enteredAt.getTime()) / 1000)),
        },
      });
    }

    const frozenRate = getNightlyRate(accepted.commercialTerms as any);
    const hasCommercialRateBasis = commercialTermsHaveRateBasis(accepted.commercialTerms);
    enforceCommitmentRateFreezeAtS4({ frozenRate, hasCommercialRateBasis });
    const frozenRatePlanId = (accepted.commercialTerms as any)?.ratePlanId ?? (accepted.commercialTerms as any)?.resolvedRatePlanId ?? "rp-slice";
    const frozenInclusions = (accepted.commercialTerms as any)?.inclusions ?? {};

    // SIG-S4 §90/§197 + AC-S4-024/025/026: exactly one immutable Reservation per SEGMENT. A second
    // confirmation for the SAME segment is rejected; a re-entry mints a NEW segment which yields a
    // new Reservation, leaving the prior segment's Reservation as read-only history.
    const existingForSegment = await tx.reservation.findUnique({ where: { segmentId } });
    if (existingForSegment) {
      throw new PolicyGateBlockedError(
        "RESERVATION_ALREADY_CONFIRMED_FOR_SEGMENT",
        "This booking is already reserved — to reserve it again, change the booking first (Change booking)",
      );
    }
    const isReconfirmation = (await tx.reservation.count({ where: { entryId } })) > 0;
    const reservationId = await allocateReadableId(tx, "RESERVATION" as const, now);
    const reservationData = {
      segmentId,
      frozenRate: frozenRate || 0,
      frozenRatePlanId,
      frozenInclusions,
      frozenCancellationTerms: entry.cancellationDisclosure?.disclosedTerms ?? {},
      frozenBillingModel: billingModel,
      frozenCheckInDate: entry.checkInDate ?? new Date(),
      frozenCheckOutDate: entry.checkOutDate ?? new Date(Date.now() + 86400_000),
      frozenGuestCount: entry.guestCount ?? 1,
      creditCeilingIfExtended: ceiling ? (ceiling.ceilingAmount as any) : null,
      confirmedAt: new Date(),
      confirmedBy: actorId,
      confirmationVoucherSent: true,
      // Snapshot the FULL commercialTerms (including per-room `roomCompositions` if the S2
      // quote was built with them). Legal record + source of truth for downstream
      // hydration into RoomAssignment rows at S5 (Phase C, 2026-07-27).
      frozenCommercialTerms: (accepted.commercialTerms ?? null) as any,
    };
    const res = await tx.reservation.create({
      data: {
        id: reservationId,
        entryId,
        ...reservationData,
        // The voucher's own number — each confirmation is a new voucher (2026-10-13).
        confirmationVoucherNumber: await allocateReadableId(tx, "VOUCHER", now),
      },
    });
    // Point the entry at the newly-confirmed reservation; prior reservations remain read-only history.
    await tx.entry.update({
      where: { id: entryId },
      data: { currentReservationId: res.id, reservationPaymentPending },
    });

    // The voucher takes over from the proforma: its time stops here (2026-11-05).
    await stopProformaValidityTx(tx, { entryId, actorId, reason: "RESERVED", now: new Date() });
    await confirmCommittedHoldTx(tx, {
      entryId,
      holdId: hold.id,
      actorId,
      inquiryId: entry.inquiryId,
      paymentPending: reservationPaymentPending,
    });

    if (reservationPaymentPending) {
      await tx.traceEvent.create({
        data: {
          eventType: "RESERVATION.ROOMS_HELD_PAYMENT_PENDING",
          actorId,
          actorLevel: "L1",
          entityType: "Reservation",
          entityId: res.id,
          operation: "CREATE",
          timestamp: now,
          stageContext: Stage.S4,
          inquiryId: entry.inquiryId,
          entryId,
          payload: {
            entryId,
            reservationId: res.id,
            shortfall: advanceEvaluation.shortfall,
            totalReceived: advanceEvaluation.totalReceived,
            requiredAmount: advanceEvaluation.requiredAmount,
            balanceDueAt: advanceEvaluation.paymentPlan?.balanceDueAt ?? null,
            promisedBy: advanceEvaluation.paymentPlan?.promisedBy ?? null,
            creditExtensionActive: advanceEvaluation.creditExtensionActive,
          },
          createdBy: actorId,
        },
      });
    }

    // AC-S4-005 test support: dev-only failpoint to assert atomic rollback (after hold confirm).
    const failpointEnabled = await requireActiveConfigValue<boolean>(tx as any, "dev.failpoints.enabled").catch(() => false);
    const failpoint = (input as any)?.failpoint;
    if (failpointEnabled && failpoint === "AFTER_HOLD_CONFIRMED") {
      throw new Error("FAILPOINT_AFTER_HOLD_CONFIRMED");
    }

    const voucher = await generateConfirmationVoucher(prisma, { reservationId: res.id, entryId });
    await dispatchConfirmationVoucherTx(tx, {
      entryId,
      actorId,
      reservationId: res.id,
      otaSource: entry.otaSource,
      voucherAckSeconds,
      voucherRef: voucher.storageReference,
      templateKey: voucher.templateKey,
      ...(input?.holdGuestEmail
        ? { contentSummary: "Confirmation voucher made — held for the desk to send or not", holdReplyWindow: true }
        : {}),
    });

    const engine = await getTimerEngine();
    const arrival = entry.checkInDate ?? new Date(Date.now() + 86400_000);
    const preArrivalAt = new Date(arrival.getTime() - Number(preArrivalDays) * 86400_000);
    if (preArrivalAt > now) {
      // The countdown to Arrival: when the window opens, the booking moves on by itself.
      const preArrJob = await engine.schedule("PRE_ARRIVAL_COUNTDOWN_W4", { entryId }, { startAfter: preArrivalAt });
      await tx.timerRecord.create({
        data: {
          entryId,
          entityType: "Entry",
          entityId: entryId,
          timerType: "PRE_ARRIVAL_COUNTDOWN_W4",
          timerCode: "PRE_ARRIVAL_COUNTDOWN_W4",
          stageContext: Stage.S4,
          dueAt: preArrivalAt,
          firesAt: preArrivalAt,
          status: "SCHEDULED",
          createdBy: actorId,
          pgBossJobId: preArrJob,
          payload: { entryId },
        },
      });
    } else {
      // Arrival's window is already open (2026-10-29, operator: "why did the Arrival window timer
      // trigger when I clicked Reserve"). A countdown due at once fired seconds after Reserve, while
      // the desk was still deciding whether to send the voucher, and read "overdue" when it could
      // not move on. No clock is armed: the desk moves the booking with Move to Arrival.
      await tx.traceEvent.create({
        data: {
          eventType: "PRE_ARRIVAL.WINDOW_ALREADY_OPEN",
          actorId,
          actorLevel: "L1",
          entityType: "Entry",
          entityId: entryId,
          operation: "UPDATE",
          timestamp: now,
          stageContext: Stage.S4,
          inquiryId: entry.inquiryId,
          entryId,
          payload: { entryId, windowOpenedAt: preArrivalAt.toISOString(), checkInDate: arrival.toISOString(), windowDays: Number(preArrivalDays) },
          createdBy: actorId,
        },
      });
    }

    // The quotation has done its job once the booking is reserved — the reservation holds the
    // terms — so its validity and reply clocks stop (2026-10-29: a reserved booking still read
    // "Quote valid in 6d 23h").
    const quoteIds = (await tx.quotation.findMany({ where: { entryId }, select: { id: true, communicationRecordId: true } }));
    const quoteClocks = await tx.timerRecord.findMany({
      where: {
        status: "SCHEDULED",
        OR: [
          { entityType: "Quotation", entityId: { in: quoteIds.map((q) => q.id) } },
          {
            entityType: "CommunicationRecord",
            entityId: { in: quoteIds.map((q) => q.communicationRecordId).filter((x): x is string => !!x) },
            timerType: "ACKNOWLEDGEMENT_WINDOW_W22",
          },
        ],
      },
      select: { id: true, pgBossJobId: true },
    });
    if (quoteClocks.length) {
      await Promise.all(quoteClocks.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
      await tx.timerRecord.updateMany({
        where: { id: { in: quoteClocks.map((t) => t.id) } },
        data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actorId, cancelledReason: "RESERVED — the reservation holds the terms" },
      });
    }

    // Ownership assignment + H1 creation (minimal)
    await tx.traceEvent.create({
      data: {
        eventType: "OWNERSHIP_ASSIGNED",
        actorId,
        actorLevel: "L1",
        entityType: "Entry",
        entityId: entryId,
        operation: "UPDATE",
        timestamp: new Date(),
        inquiryId: entry.inquiryId,
        entryId,
        payload: { ownerActorId: actorId },
        createdBy: actorId,
      },
    });
    await createH1AtS4ConfirmationTx(tx, {
      entryId,
      actorId,
      checklistContent: h1Checklist ?? {},
      isAutoFulfilled: h1SameTeamAutoFulfil === true,
    });

    await tx.traceEvent.create({
      data: {
        eventType: "RESERVATION_CONFIRMED",
        actorId,
        actorLevel: "L1",
        entityType: "Reservation",
        entityId: res.id,
        operation: isReconfirmation ? "UPDATE" : "CREATE",
        timestamp: new Date(),
        inquiryId: entry.inquiryId,
        entryId,
        payload: { reservationId: res.id, reconfirmation: isReconfirmation },
        createdBy: actorId,
      },
    });

    const updated = await tx.entry.update({ where: { id: entryId }, data: { currentStage: Stage.S4, version: { increment: 1 } } });
    await tx.stageDwellRecord.create({
      data: { entryId, stage: Stage.S4, enteredAt: now, lastActiveAt: now, mode: "ACTIVE" } as any,
    });

    return { reservation: res, entry: updated };
  });

  await scheduleS4StageDwellWarningMonitor(prisma, entryId, actorId);

  // Handoff-to-front-desk prep (2026-08-02, operator request): seed the pre-arrival task set
  // at confirmation so the S4 desk can already work the front-desk handoff items (payment
  // reconciliation, special-request fulfilment, late-arrival meal coordination, site visit)
  // before activating the arrival window. Idempotent (`@@unique(entryId, taskType)` +
  // skipDuplicates), so the S4→S5 activation's lazy init simply finds them present.
  // Best-effort: a seeding hiccup must not fail a committed confirmation — the S5 activation
  // path self-heals (task count 0 → initialise).
  try {
    await initialisePreArrivalTasks(prisma, entryId, actorId);
  } catch {
    /* S5 activation lazy init covers it */
  }

  // Phase 2 — outbound confirmation email. Runs AFTER the transaction commits so an SMTP
  // failure cannot roll back the reservation. The send is best-effort; a failure is logged
  // to TraceEvent and does not propagate to the caller.
  // Phase 3 — refactored to use the shared best-effort helper + bundled template.
  const ciDate = result.reservation.frozenCheckInDate;
  const coDate = result.reservation.frozenCheckOutDate;
  const displayName =
    guestDisplayName(entry.guestProfile) || "Guest";
  // Read from the accepted quotation's commercialTerms.roomCount (single source of truth
  // set at quote creation), fall back to entry.numberOfRooms, fall back to 1.
  const acceptedTerms = accepted.commercialTerms as { roomCount?: number } | null;
  const bookingRoomCount = Math.max(1, Number(acceptedTerms?.roomCount) || entry.numberOfRooms || 1);
  // Group-oriented content when the entry is GROUP_MASTER. Group leader defaults to the
  // on-site contact person (a group in operational terms) with fall-back to the guest
  // profile display name.
  const isGroup = entry.groupBillingMode === "GROUP_MASTER";
  const roomCount = isGroup ? bookingRoomCount : undefined;
  const groupLeaderName = isGroup ? entry.contactPersonName ?? displayName : undefined;
  const sendToForEmail = await resolveSendTo(prisma, entryId);
  const content = renderReservationConfirmationEmail({
    contact: await loadEmailContact(prisma),
    guestDisplayName: displayName,
    // Through an agency or a company, the person there it goes to (2026-11-24).
    greetName: sendToForEmail.greet,
    // Who booked it: the agency or company, else the guest (2026-11-24, client).
    bookedBy: sendToForEmail.party ?? displayName,
    reservationReadableId: result.reservation.id,
    checkInDate: ciDate,
    checkOutDate: coDate,
    guestCount: result.reservation.frozenGuestCount ?? entry.guestCount ?? 1,
    isGroup,
    roomCount,
    billingModel: entry.folio?.billingModel ?? null,
    groupLeaderName,
    cancellationPolicy: await cancellationWordsForTerms(prisma, result.reservation.frozenCancellationTerms),
  });

  // Generate the confirmation-voucher PDF and attach it to the outbound email. Idempotent —
  // if a voucher was already rendered (retry / resend) we serve the stored file. Failure is
  // non-fatal: the text email still goes out, and ops sees a trace.
  try {
    const artifact = await generateOrLoadConfirmationVoucherPdf(prisma, result.reservation.id, actorId);
    // An agency's or a company's voucher names no room type (2026-11-13): drawn fresh, never stored.
    const attached = (await resolveRoomTypesFace(prisma, entryId, undefined, null))
      ? await generateOrLoadConfirmationVoucherPdf(prisma, result.reservation.id, actorId, { hideRoomTypes: true })
      : artifact;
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
        eventType: "RESERVATION.CONFIRMATION_VOUCHER_PDF_RENDER_FAILED",
        actorId,
        actorLevel: "SYSTEM",
        entityType: "Reservation",
        entityId: result.reservation.id,
        operation: "ALERT",
        timestamp: new Date(),
        entryId,
        payload: { reservationId: result.reservation.id, error: (e as Error)?.message ?? String(e) },
        createdBy: actorId,
      } as any,
    }).catch(() => {});
  }

  if (input?.holdGuestEmail) {
    // Held for the desk's decision (see the option above) — said on the trail, never silent.
    await prisma.traceEvent
      .create({
        data: {
          eventType: "RESERVATION_CONFIRMATION_EMAIL.SKIPPED",
          actorId,
          actorLevel: "SYSTEM",
          entityType: "Reservation",
          entityId: result.reservation.id,
          operation: "ALERT",
          timestamp: new Date(),
          stageContext: Stage.S4,
          inquiryId: entry.inquiryId,
          entryId,
          payload: { reservationId: result.reservation.id, reason: "HELD_FOR_DESK_DECISION" },
          createdBy: actorId,
        } as any,
      })
      .catch(() => {});
    return result;
  }

  await dispatchStageEmailBestEffort(
    {
      prisma,
      entryId,
      actorId,
      inquiryId: entry.inquiryId,
      guestEmail: entry.guestProfile?.email ?? null,
      stage: Stage.S4,
      eventTypePrefix: "RESERVATION_CONFIRMATION_EMAIL",
    },
    content,
  );

  return result;
}

/**
 * Manual "Send to guest" for the confirmation voucher (2026-08-07, operator request).
 *
 * The voucher goes out automatically at confirmation — this covers the cases where that
 * wasn't enough: the guest email was missing/wrong at freeze time, the send failed, or the
 * guest simply asks for it again. Mirrors what confirmation does: a tracked
 * CONFIRMATION_VOUCHER communication (fresh W22 acknowledgement window; prior voucher windows
 * are cancelled so exactly one countdown is live), the same confirmation email body with the
 * voucher PDF attached, and the RESERVATION_CONFIRMATION_EMAIL trace family.
 */
async function resendConfirmationVoucherInner(
  prisma: PrismaClient,
  reservationId: string,
  actorId: string,
  /**
   * `nightsEach` sends the copy with every night named (2026-10-30); `showRoomTypes` the copy with the
   * room types on an agency's or a company's booking, when the admin console allows it for this
   * person (2026-11-13). The stored voucher stays as it is.
   */
  input: { dispatchedTo?: string | null; nightsEach?: boolean; showRoomTypes?: boolean; actorLevel?: string | null },
) {
  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: {
      entry: {
        include: {
          guestProfile: true,
          folio: true,
          quotations: { orderBy: { createdAt: "desc" } },
          segments: { orderBy: { segmentNumber: "desc" }, take: 1 },
        },
      },
    },
  });
  if (!reservation) throw new NotFoundError("Reservation");
  if (!reservation.confirmedAt) throw new ValidationError("This reservation was never confirmed — nothing to send");
  const entry = reservation.entry;
  const hideRoomTypes = await resolveRoomTypesFace(prisma, entry.id, input.showRoomTypes, input.actorLevel);

  // Typed, else whom the booking's papers go to (lib/send-to.ts, 2026-11-07): the contact person at
  // the agency or company, else the party; on a direct booking the guest.
  const sendTo = await resolveSendTo(prisma, entry.id);
  const recipient = input.dispatchedTo?.trim() || sendTo.email || null;
  if (!recipient) {
    throw new ValidationError("No email address — type the address it goes to");
  }

  // Same email body the confirmation sent, composed from the frozen snapshot.
  const ciDate = reservation.frozenCheckInDate;
  const coDate = reservation.frozenCheckOutDate;
  const segmentId = entry.segments[0]?.id ?? reservation.segmentId;
  const operative = resolveOperativeQuotation(entry.quotations, segmentId);
  const operativeTerms = (operative?.commercialTerms ?? null) as { roomCount?: number } | null;
  const displayName =
    guestDisplayName(entry.guestProfile) || "Guest";
  const bookingRoomCount = Math.max(1, Number(operativeTerms?.roomCount) || entry.numberOfRooms || 1);
  const isGroup = entry.groupBillingMode === "GROUP_MASTER";
  const content = renderReservationConfirmationEmail({
    contact: await loadEmailContact(prisma),
    guestDisplayName: displayName,
    greetName: sendTo.greet,
    bookedBy: sendTo.party ?? displayName,
    reservationReadableId: reservation.id,
    checkInDate: ciDate,
    checkOutDate: coDate,
    guestCount: reservation.frozenGuestCount ?? entry.guestCount ?? 1,
    isGroup,
    roomCount: isGroup ? bookingRoomCount : undefined,
    billingModel: entry.folio?.billingModel ?? null,
    groupLeaderName: isGroup ? entry.contactPersonName ?? displayName : undefined,
    cancellationPolicy: await cancellationWordsForTerms(prisma, reservation.frozenCancellationTerms),
  });

  const ackWindows = await requireActiveConfigValue<Record<string, number>>(prisma, "acknowledgement.windowPerType").catch(
    () => null,
  );
  const voucherAckSeconds = Number((ackWindows as any)?.voucher ?? 172800);
  const now = new Date();

  const comm = await prisma.$transaction(async (tx) => {
    // One live reply window per artifact: the earlier voucher dispatch's W22 (if still
    // ticking) is superseded by this re-send.
    const priorComms = await tx.communicationRecord.findMany({
      where: { entryId: entry.id, commType: CommunicationType.CONFIRMATION_VOUCHER },
      select: { id: true },
    });
    if (priorComms.length > 0) {
      const timers = await tx.timerRecord.findMany({
        where: {
          entityType: "CommunicationRecord",
          entityId: { in: priorComms.map((c) => c.id) },
          timerType: "ACKNOWLEDGEMENT_WINDOW_W22",
          status: "SCHEDULED",
        },
        select: { id: true, pgBossJobId: true },
      });
      if (timers.length > 0) {
        const engine = await getTimerEngine();
        await Promise.all(timers.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
        await tx.timerRecord.updateMany({
          where: { id: { in: timers.map((t) => t.id) } },
          data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actorId, cancelledReason: "VOUCHER_RESENT" },
        });
      }
      // The answer is awaited on the newest send only (2026-10-13): an earlier send of this same
      // voucher still waiting stops waiting.
      await tx.communicationRecord.updateMany({
        where: {
          id: { in: priorComms.map((c) => c.id) },
          acknowledgementStatus: "PENDING",
          payload: { path: ["reservationId"], equals: reservation.id },
        },
        data: { acknowledgementStatus: "SUPERSEDED" },
      });
    }

    const created = await dispatchConfirmationVoucherTx(tx, {
      entryId: entry.id,
      actorId,
      reservationId: reservation.id,
      otaSource: entry.otaSource,
      voucherAckSeconds,
      voucherRef: reservation.id,
      templateKey: "confirmation-voucher-resend",
      contentSummary: `Confirmation voucher re-sent to ${recipient}`,
    });

    await tx.traceEvent.create({
      data: {
        eventType: "RESERVATION.CONFIRMATION_VOUCHER_RESENT",
        actorId,
        actorLevel: "L1",
        entityType: "Reservation",
        entityId: reservation.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: { reservationId: reservation.id, dispatchedTo: recipient, communicationRecordId: created.id, roomTypesShown: !hideRoomTypes },
        createdBy: actorId,
      },
    });

    return created;
  });

  // PDF attachment + email — post-tx, best-effort, same as confirmation. The stored voucher is made
  // either way; the copy with every night named is what goes out when the desk asked for it.
  try {
    const artifact = await generateOrLoadConfirmationVoucherPdf(prisma, reservation.id, actorId);
    const attached =
      input.nightsEach || hideRoomTypes
        ? await generateOrLoadConfirmationVoucherPdf(prisma, reservation.id, actorId, { nightsMode: input.nightsEach ? "EACH" : "SHORT", hideRoomTypes })
        : artifact;
    content.attachments = [{ filename: attached.filename, content: attached.bytes, contentType: "application/pdf" }];
  } catch (e) {
    await prisma.traceEvent
      .create({
        data: {
          eventType: "RESERVATION.CONFIRMATION_VOUCHER_PDF_RENDER_FAILED",
          actorId,
          actorLevel: "SYSTEM",
          entityType: "Reservation",
          entityId: reservation.id,
          operation: "ALERT",
          timestamp: new Date(),
          entryId: entry.id,
          payload: { reservationId: reservation.id, error: (e as Error)?.message ?? String(e) },
          createdBy: actorId,
        } as any,
      })
      .catch(() => {});
  }

  await dispatchStageEmailBestEffort(
    {
      prisma,
      entryId: entry.id,
      actorId,
      inquiryId: entry.inquiryId,
      guestEmail: recipient,
      stage: Stage.S4,
      eventTypePrefix: "RESERVATION_CONFIRMATION_EMAIL",
    },
    content,
  );

  return { communicationRecordId: comm.id, dispatchedTo: recipient };
}

/**
 * confirmReservation, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function confirmReservation(...args: Parameters<typeof confirmReservationInner>): ReturnType<typeof confirmReservationInner> {
  const out = await confirmReservationInner(...args);
  const entryId = args[1];
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2]);
  return out;
}

/**
 * The desk's Reserve (2026-10-29, operator: "that should also be optional like how I did for
 * quotation and proforma"): the booking is reserved and the voucher made exactly as before, but
 * nothing is emailed on the click. The voucher waits as a held paper the desk answers once — send
 * it by email, record that it went on WhatsApp, or don't send it (`decideHeldDocument`). Its reply
 * clock starts when it actually goes out; a guest's answer can still be recorded on it (a guest
 * told at the desk), and that is what Arrival waits for.
 */
export async function confirmReservationForDesk(
  prisma: PrismaClient,
  entryId: string,
  actor: { actorId: string; actorLevel?: string | null },
  input: Parameters<typeof confirmReservationInner>[3],
) {
  const folioOf = await prisma.folio.findUnique({ where: { entryId }, select: { id: true } });
  if (folioOf) await enforceEarlierAdvanceAnswered(prisma, entryId, folioOf.id);
  await enforceProformaNotLapsed(prisma, entryId);
  // The guest's note answered before Reserve (2026-12-01) — the desk's press only; the walks that
  // reserve a booking again after a change call confirmReservation and are never held by it.
  await enforcePreferenceAnsweredForReserve(prisma, entryId);
  const out = await confirmReservation(prisma, entryId, actor.actorId, { ...(input ?? {}), holdGuestEmail: true });
  await recordHeldDocument(prisma, {
    entryId,
    kind: "CONFIRMATION_VOUCHER",
    documentId: out.reservation.id,
    reason: "RESERVE",
    heldBy: actor.actorId,
    heldByLevel: actor.actorLevel ?? undefined,
    stage: "S4",
  });
  return out;
}

/**
 * resendConfirmationVoucher, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function resendConfirmationVoucher(...args: Parameters<typeof resendConfirmationVoucherInner>): ReturnType<typeof resendConfirmationVoucherInner> {
  const out = await resendConfirmationVoucherInner(...args);
  const entryId = (await args[0].reservation.findUnique({ where: { id: args[1] }, select: { entryId: true } }))?.entryId;
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2]);
  return out;
}
