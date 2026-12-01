import type { PrismaClient } from "@prisma/client";
import { Stage } from "@prisma/client";
import { NotFoundError, OptimisticLockError, PolicyGateBlockedError, ValidationError } from "../lib/errors.js";
import { readApprovalRoles } from "../lib/approval-roles.js";
import { enforceNoOpenDuplicateFlagsForS2Exit } from "../policies/04-duplicate-detection/p12-open-duplicate-flag-blocks-s2-exit.js";
import { enforceQuotationValidityNotLapsedForS2Exit } from "../policies/08-pricing-rate-plan/p07-quotation-validity-not-lapsed-for-s2-exit.js";
import { enforceDiscountApprovalBeforeSend } from "../policies/09-discount/p23-discount-send-requires-approval.js";
import { enforceSpeculativeHoldActiveForS2Exit } from "../policies/10-speculative-hold/p25-speculative-hold-active-for-s2-exit.js";
import { enforceQuotationAckOpenLoopResolvedForS2Exit } from "../policies/20-communication-acknowledgement-tracking/p52-quotation-ack-open-loop-resolved-for-s2-exit.js";
import { enforceQuotationGeneratedForS2Exit } from "../policies/08-pricing-rate-plan/p07-quotation-validity-not-lapsed-for-s2-exit.js";
import { resolveOperativeQuotation } from "../lib/operative-quotation.js";
import {
  enforceEntryActiveForStageTransition,
  enforceEntryAtS2ForS2ToS3Progression,
} from "../policies/01-availability/p01-entry-progression-stage-gates.js";
import { getOrCreateProvisionalFolioTx } from "../services/domain/s3-folio-service.js";
import { ensureCancellationDisclosedTx } from "../services/domain/s3-cancellation-disclosure-service.js";
import { scheduleS3StageDwellWarningMonitor } from "../lib/schedule-s3-dwell-warning-monitor.js";
import { getTimerEngine } from "../services/infrastructure/timer-management-service.js";
import { cancelNegotiationExpiryTx } from "../lib/negotiation-expiry.js";
import { retireSupersededReplyWaitsBestEffort } from "../lib/reply-waits.js";

export async function progressS2ToS3(prisma: PrismaClient, entryId: string, _actorId: string, clientVersion: number | undefined) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      inquiry: { include: { duplicateFlags: true } as any },
      quotations: true,
      segments: { orderBy: { segmentNumber: "desc" }, take: 1 },
      folio: true,
      speculativeHolds: true,
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryAtS2ForS2ToS3Progression({ currentStage: entry.currentStage });
  enforceEntryActiveForStageTransition({ status: entry.status });
  if (clientVersion == null) throw new ValidationError("version is required");
  if (entry.version !== clientVersion) throw new OptimisticLockError();

  const segmentId = entry.segments[0]?.id;
  if (!segmentId) throw new ValidationError("This booking's record is incomplete — reload the page, and if it stays, tell an administrator");

  // Generate-vs-send (operator ruling 2026-07-28): the gate needs a quotation to EXIST for this
  // segment, not one the guest has accepted — acceptance is only recordable on a sent quote, so
  // requiring it here would make sending mandatory. Deviation from SIG-S2 §1.4.1, see the policy.
  // The operative quotation is still the ACCEPTED one whenever there is one.
  const operative = resolveOperativeQuotation(entry.quotations, segmentId);
  enforceQuotationGeneratedForS2Exit({ hasQuotation: !!operative });
  const accepted = operative!;

  enforceQuotationValidityNotLapsedForS2Exit({ validUntil: accepted.validUntil });

  const discount = (accepted.commercialTerms as any)?.requestedDiscount;
  await enforceDiscountApprovalBeforeSend(prisma, { quotationId: accepted.id, hasDiscount: !!discount });

  enforceNoOpenDuplicateFlagsForS2Exit({ duplicateFlags: (entry.inquiry as any)?.duplicateFlags });

  const segHolds = (entry.speculativeHolds ?? []).filter((h) => (h as any).segmentId === segmentId);
  enforceSpeculativeHoldActiveForS2Exit({ segmentHolds: segHolds as any });

  await enforceQuotationAckOpenLoopResolvedForS2Exit(prisma, { quotationId: accepted.id });

  // A change to the booking waiting for an answer holds the move (2026-12-01, operator: "when user
  // asked for approval for configuration change, the move to set up was still showing as enabled
  // before the higher authority accepted"): the booking would move on with what is about to change.
  const openChange = await prisma.negotiationAmendmentRequest.findFirst({ where: { entryId, state: "REQUESTED" }, select: { summary: true } });
  if (openChange) {
    const who = (await readApprovalRoles(prisma, "NEGOTIATION_CHANGE")).words;
    throw new PolicyGateBlockedError(
      "CHANGE_AWAITS_APPROVAL",
      `A change to this booking waits for ${who}'s answer (${openChange.summary}) — move to Set up once it is answered, or take the ask back`,
    );
  }

  const updated = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const s2Dwell = await tx.stageDwellRecord.findFirst({
      where: { entryId, stage: Stage.S2, exitedAt: null },
      orderBy: { enteredAt: "desc" },
    });
    if (s2Dwell) {
      await tx.stageDwellRecord.update({
        where: { id: s2Dwell.id },
        data: {
          exitedAt: now,
          dwellSeconds: Math.max(0, Math.floor((now.getTime() - s2Dwell.enteredAt.getTime()) / 1000)),
        },
      });
    }
    await tx.stageDwellRecord.create({
      data: { entryId, stage: Stage.S3, enteredAt: now, lastActiveAt: now, mode: "ACTIVE" } as any,
    });

    await tx.quotation.updateMany({
      where: { entryId, segmentId, sealedAt: null },
      data: { sealedAt: now },
    });

    // The Negotiation clock stops here — the booking has moved on (2026-09-29).
    await cancelNegotiationExpiryTx(tx, await getTimerEngine(), { entryId, actorId: _actorId, reason: "S2_TO_S3_PROGRESSION", now });

    await tx.entry.update({ where: { id: entryId }, data: { currentStage: Stage.S3, version: { increment: 1 } } });
    await tx.traceEvent.create({
      data: {
        eventType: "ENTRY.STAGE_TRANSITION",
        actorId: _actorId,
        actorLevel: "L1",
        entityType: "Entry",
        entityId: entryId,
        operation: "TRANSITION",
        timestamp: now,
        stageContext: Stage.S3,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { entryId, fromStage: "S2", toStage: "S3" },
        createdBy: _actorId,
      },
    });

    await ensureCancellationDisclosedTx(tx, { entryId, segmentId, now });
    await getOrCreateProvisionalFolioTx(tx, entryId, segmentId, _actorId, entry.inquiryId, now);

    return tx.entry.findUniqueOrThrow({ where: { id: entryId } });
  });

  await scheduleS3StageDwellWarningMonitor(prisma, entryId, _actorId);
  // Arrival at Set up may have replaced an earlier pass's proforma — its reply is no longer awaited.
  await retireSupersededReplyWaitsBestEffort(prisma, entryId, _actorId);

  return updated;
}
