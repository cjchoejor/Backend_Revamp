import type { PrismaClient } from "@prisma/client";
import { Stage } from "@prisma/client";
import { NotFoundError, ValidationError } from "../lib/errors.js";
import { scheduleS2StageDwellWarningMonitor } from "../lib/schedule-s2-dwell-warning-monitor.js";
import { cancelEntryTimersByCode } from "../lib/cancel-entry-timers-by-code.js";
import { freezeUnrenderedProformasForEntry } from "../services/domain/invoice-pdf-service.js";
import * as s3HoldService from "../services/domain/s3-hold-service.js";
import { supersedePendingInvoicesTx } from "../services/domain/s3-folio-service.js";
import { retireHeldPapersOnReEntryTx } from "../lib/held-documents.js";
import { computeReEntryConsequences } from "../engines/re-entry-consequence-engine.js";
import { enforceS3ReEntryAuthority } from "../policies/01-availability/p01-reentry-authority.js";
import { enforceEntryAtS3ForS3DomainOperations } from "../policies/01-availability/p01-entry-at-s3-for-s3-domain-operations.js";
import { enforceEntryActiveForStageTransition } from "../policies/01-availability/p01-entry-progression-stage-gates.js";
import { retireSupersededReplyWaitsBestEffort } from "../lib/reply-waits.js";

async function initiateS3ToS2BackflowInner(prisma: PrismaClient, entryId: string, actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" }, input?: { reason?: string }) {
  enforceS3ReEntryAuthority({ actorLevel: actor.actorLevel });
  const existingEntry = await prisma.entry.findUnique({ where: { id: entryId }, include: { segments: { orderBy: { segmentNumber: "desc" }, take: 1 }, committedHold: true } as any });
  if (!existingEntry) throw new NotFoundError("Entry");
  enforceEntryAtS3ForS3DomainOperations({ currentStage: existingEntry.currentStage });
  enforceEntryActiveForStageTransition({ status: existingEntry.status });
  const currentSeg = existingEntry.segments[0];
  if (!currentSeg) throw new ValidationError("This booking's record is incomplete — reload the page, and if it stays, tell an administrator");
  const now = new Date();
  const nextSegmentNumber = Number(existingEntry.segmentNumber ?? 1) + 1;

  // Prior-segment reply windows are moot in the new segment (2026-08-02, segment-scoped
  // acknowledgement) — cancel before the tx, same pattern as runBackflow.
  await cancelEntryTimersByCode(prisma, {
    entryId,
    timerCodes: ["ACKNOWLEDGEMENT_WINDOW_W22", "QUOTATION_VALIDITY_W15", "PROFORMA_VALIDITY_W43"],
    cancelledBy: actor.actorId,
    cancelledReason: "REENTRY_S3_TO_S2",
  });

  // The proforma is superseded below — freeze the never-rendered ones first so their stored PDFs
  // keep this pass's figures (2026-08-02 ruling), exactly as the S3→S1 route does.
  await freezeUnrenderedProformasForEntry(prisma, entryId, actor.actorId);

  const updatedEntry = await prisma.$transaction(async (tx) => {
    await computeReEntryConsequences(tx as any, { entryId, fromStage: Stage.S3, toStage: Stage.S2, reason: input?.reason ?? "S3_TO_S2", actorId: actor.actorId });
    await tx.segment.update({ where: { id: currentSeg.id }, data: { sealedAt: now, sealedBy: actor.actorId, notes: "REENTRY_S3_TO_S2" } });

    // Hold released on S3→S2 too (2026-08-02 operator ruling — was retained): a re-entry opens
    // a NEW segment and each segment places its own commitments, so a sealed segment's hold
    // must not surface as the new segment's. The room re-opens to other bookings while the
    // quote is renegotiated; re-placing the hold at S3 re-runs the date-conflict checks.
    await s3HoldService.releaseOnReEntry(tx as any, entryId, actor as any, "REENTRY_S3_TO_S2");

    // …and the standing proforma goes with it (2026-09-25). Renegotiating the price makes the
    // bill on the table wrong, exactly as changing the dates does — S3→S1 has superseded its
    // proformas since it was written, and this route quietly did not, so Set up read "proforma
    // generated ✓" off a bill quoting the price being renegotiated. The next pass mints its own
    // when it ARRIVES at Set up; minting one here would lock its negotiation table at once.
    await supersedePendingInvoicesTx(tx as any, entryId, actor.actorId);
    await retireHeldPapersOnReEntryTx(tx as any, { entryId, actorId: actor.actorId });

    await tx.segment.create({ data: { entryId, segmentNumber: nextSegmentNumber, stage: Stage.S2, startedAt: now, createdBy: actor.actorId, notes: input?.reason ?? "REENTRY_S3_TO_S2" } });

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
    await tx.stageDwellRecord.create({
      data: { entryId, stage: Stage.S2, enteredAt: now, lastActiveAt: now, mode: "ACTIVE" } as any,
    });

    await tx.entry.update({ where: { id: entryId }, data: { currentStage: Stage.S2, segmentNumber: nextSegmentNumber, version: { increment: 1 }, updatedAt: now } });
    await tx.traceEvent.create({
      data: { eventType: "ENTRY.REENTRY_S3_TO_S2", actorId: actor.actorId, actorLevel: actor.actorLevel, entityType: "Entry", entityId: entryId, operation: "TRANSITION", timestamp: now, stageContext: Stage.S3, entryId, payload: { entryId, toStage: "S2", segmentNumber: nextSegmentNumber, holdReleased: true }, createdBy: actor.actorId },
    });
    return tx.entry.findUniqueOrThrow({ where: { id: entryId } });
  });

  await scheduleS2StageDwellWarningMonitor(prisma, entryId, actor.actorId);

  const hold = await prisma.committedHold.findUnique({
    where: { entryId },
    select: { id: true, expiresAt: true, state: true, segmentId: true },
  });
  const folio = await prisma.folio.findUnique({ where: { entryId }, select: { id: true, outstandingBalance: true } });
  const paySum =
    folio != null
      ? await prisma.paymentRecord.aggregate({
          where: { folioId: folio.id },
          _sum: { amount: true },
        })
      : { _sum: { amount: null as null } };

  return {
    entry: updatedEntry,
    renegotiationContext: {
      committedHold: hold
        ? {
            id: hold.id,
            expiresAt: hold.expiresAt.toISOString(),
            state: hold.state,
            segmentId: hold.segmentId,
          }
        : null,
      folioOutstandingBalance: folio != null ? String(folio.outstandingBalance) : null,
      recordedPaymentsTotal: paySum._sum.amount != null ? String(paySum._sum.amount) : null,
    },
  };
}

async function initiateS3ToS1BackflowInner(prisma: PrismaClient, entryId: string, actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" }, input?: { reason?: string }) {
  enforceS3ReEntryAuthority({ actorLevel: actor.actorLevel });
  const entry = await prisma.entry.findUnique({ where: { id: entryId }, include: { segments: { orderBy: { segmentNumber: "desc" }, take: 1 } } as any });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryAtS3ForS3DomainOperations({ currentStage: entry.currentStage });
  enforceEntryActiveForStageTransition({ status: entry.status });
  const currentSeg = entry.segments[0];
  if (!currentSeg) throw new ValidationError("This booking's record is incomplete — reload the page, and if it stays, tell an administrator");
  const now = new Date();
  const nextSegmentNumber = Number(entry.segmentNumber ?? 1) + 1;

  // Prior-segment reply windows are moot in the new segment (2026-08-02) — see S3→S2 above.
  await cancelEntryTimersByCode(prisma, {
    entryId,
    timerCodes: ["ACKNOWLEDGEMENT_WINDOW_W22", "QUOTATION_VALIDITY_W15", "PROFORMA_VALIDITY_W43"],
    cancelledBy: actor.actorId,
    cancelledReason: "REENTRY_S3_TO_S1",
  });

  // The re-entry supersedes every pending proforma below — freeze the never-rendered ones
  // FIRST so their stored PDFs retain this segment's figures (2026-08-02 operator ruling:
  // superseded versions must keep the price that was on the table, not recompose later data).
  await freezeUnrenderedProformasForEntry(prisma, entryId, actor.actorId);

  return prisma.$transaction(async (tx) => {
    await computeReEntryConsequences(tx as any, { entryId, fromStage: Stage.S3, toStage: Stage.S1, reason: input?.reason ?? "S3_TO_S1", actorId: actor.actorId });
    await tx.segment.update({ where: { id: currentSeg.id }, data: { sealedAt: now, sealedBy: actor.actorId, notes: "REENTRY_S3_TO_S1" } });

    // Consequences (must be same tx): release hold + supersede invoices + cancel timers.
    await s3HoldService.releaseOnReEntry(tx as any, entryId, actor as any);
    await supersedePendingInvoicesTx(tx as any, entryId, actor.actorId);
    await retireHeldPapersOnReEntryTx(tx as any, { entryId, actorId: actor.actorId });

    await tx.segment.create({ data: { entryId, segmentNumber: nextSegmentNumber, stage: Stage.S1, startedAt: now, createdBy: actor.actorId, notes: input?.reason ?? "REENTRY_S3_TO_S1" } });
    await tx.entry.update({ where: { id: entryId }, data: { currentStage: Stage.S1, segmentNumber: nextSegmentNumber, version: { increment: 1 }, updatedAt: now } });
    await tx.traceEvent.create({
      data: { eventType: "ENTRY.REENTRY_S3_TO_S1", actorId: actor.actorId, actorLevel: actor.actorLevel, entityType: "Entry", entityId: entryId, operation: "TRANSITION", timestamp: now, stageContext: Stage.S3, entryId, payload: { entryId, toStage: "S1", segmentNumber: nextSegmentNumber, holdReleased: true, invoicesSuperseded: true }, createdBy: actor.actorId },
    });
    return tx.entry.findUniqueOrThrow({ where: { id: entryId } });
  });
}

/**
 * initiateS3ToS1Backflow, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function initiateS3ToS1Backflow(...args: Parameters<typeof initiateS3ToS1BackflowInner>): ReturnType<typeof initiateS3ToS1BackflowInner> {
  const out = await initiateS3ToS1BackflowInner(...args);
  const entryId = args[1];
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2].actorId);
  return out;
}

/**
 * initiateS3ToS2Backflow, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function initiateS3ToS2Backflow(...args: Parameters<typeof initiateS3ToS2BackflowInner>): ReturnType<typeof initiateS3ToS2BackflowInner> {
  const out = await initiateS3ToS2BackflowInner(...args);
  const entryId = args[1];
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2].actorId);
  return out;
}
