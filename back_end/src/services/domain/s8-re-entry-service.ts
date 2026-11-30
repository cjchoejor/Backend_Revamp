import { notAtStepWords } from "../../lib/plain-words.js";
import type { PrismaClient } from "@prisma/client";
import { FolioState, HandoffState, HandoffType, InventoryClaimState, Prisma, Stage } from "@prisma/client";
import { NotFoundError, StateTransitionError, ValidationError } from "../../lib/errors.js";
import { strandedInHouse } from "../../lib/stranded-in-house.js";
import { computeReEntryConsequences } from "../../engines/re-entry-consequence-engine.js";
import { cancelEntryTimersByCode } from "../../lib/cancel-entry-timers-by-code.js";
import { loadEntryDetail } from "../../lib/entry-detail-include.js";
import { collectRoomsHeldByEntry, transitionRoomClaimState } from "../../lib/room-claim-state.js";
import { enforceEntryActiveForStageTransition } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { retireSupersededReplyWaitsBestEffort } from "../../lib/reply-waits.js";
import { CHECKOUT_RELEASE_REASON } from "../../lib/rooms-released-by-booking.js";

/**
 * SIG-S8 §3.7 — S8→S7 re-entry (additional charge path).
 * Requires **folio LIVE** (settlement not completed in this slice).
 */
export async function reEnterS8ToS7(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  clientVersion: number | undefined,
  reason: string,
) {
  if (clientVersion == null) throw new ValidationError("version is required");
  if (!reason?.trim()) throw new ValidationError("Say why it goes back");

  const entry = await prisma.entry.findUnique({ where: { id: entryId }, include: { folio: true } });
  if (!entry) throw new NotFoundError("Entry");
  if (entry.currentStage !== Stage.S8) throw new ValidationError(notAtStepWords("S8", entry.currentStage));
  enforceEntryActiveForStageTransition({ status: entry.status });
  if (entry.version !== clientVersion) {
    throw new StateTransitionError("This booking was changed on another screen a moment ago — the page now shows it as it stands; check it, then try again", "OPTIMISTIC_LOCK_VERSION_MISMATCH");
  }
  if (!entry.folio || entry.folio.state !== FolioState.LIVE) {
    throw new ValidationError("The bill is already settled — a charge found now goes on the Closed step");
  }

  await cancelEntryTimersByCode(prisma, {
    entryId,
    timerCodes: ["CHECKOUT_TIME_W26"],
    cancelledBy: actorId,
    cancelledReason: "REENTRY_S8_TO_S7",
  });

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await computeReEntryConsequences(tx as any, {
      entryId,
      fromStage: Stage.S8,
      toStage: Stage.S7,
      reason: reason.trim(),
      actorId,
    });

    const h4 = await tx.handoffRecord.findFirst({
      where: { entryId, handoffType: HandoffType.H4 },
      orderBy: { createdAt: "desc" },
    });
    if (h4?.state === HandoffState.FULFILLED) {
      await tx.handoffRecord.update({
        where: { id: h4.id },
        data: {
          state: HandoffState.ACCEPTED,
          fulfilledAt: null,
          fulfilledBy: null,
          fulfilmentEvidence: Prisma.JsonNull,
        },
      });
    }

    const s8Dwell = await tx.stageDwellRecord.findFirst({
      where: { entryId, stage: Stage.S8, exitedAt: null },
      orderBy: { enteredAt: "desc" },
    });
    if (s8Dwell) await tx.stageDwellRecord.update({ where: { id: s8Dwell.id }, data: { exitedAt: now } });
    await tx.stageDwellRecord.create({ data: { entryId, stage: Stage.S7, enteredAt: now } });
    await tx.entry.update({
      where: { id: entryId },
      data: { currentStage: Stage.S7, version: { increment: 1 }, updatedAt: now },
    });

    // Restore each room back to OCCUPIED. S8 physical departure transitioned them to
    // DEPARTED_DIRTY; on re-entry to S7 the guest is effectively still in-house until the
    // next checkout attempt, and the S8 exit gates (which check for OCCUPIED) would
    // otherwise fail. Skip if the room isn't DEPARTED_DIRTY (concurrent housekeeping or
    // partial states shouldn't be clobbered).
    //
    // Only a room this booking let go AT CHECK-OUT (2026-11-27, found on the hotel's ENT-20261127-0006:
    // Back to Stay marked Rooms 702 and 5052 occupied again, rooms the guest had moved out of that
    // evening). A room left mid-stay — a room change, one room released early — stays left.
    const heldRooms = await collectRoomsHeldByEntry(tx, entryId);
    for (const roomId of heldRooms) {
      const last = await tx.roomClaimStateEvent.findFirst({ where: { roomId, entryId }, orderBy: { createdAt: "desc" }, select: { reason: true } });
      if (!(last?.reason ?? "").startsWith(CHECKOUT_RELEASE_REASON)) continue;
      await transitionRoomClaimState(tx, {
        roomId,
        toState: InventoryClaimState.OCCUPIED,
        actorId,
        entryId,
        reason: "REENTRY_S8_TO_S7",
        onlyFromStates: [InventoryClaimState.DEPARTED_DIRTY, InventoryClaimState.DEPARTED_CLEAN],
        now,
      });
    }
  });

  return loadEntryDetail(prisma, entryId);
}

/**
 * SIG-S8 §3.7 — S8→S2 re-entry (rate dispute / full renegotiation).
 * **FOM+** authority is enforced at the router. Requires **folio LIVE**.
 */
async function reEnterS8ToS2Inner(prisma: PrismaClient, entryId: string, actorId: string, clientVersion: number | undefined, reason: string) {
  if (clientVersion == null) throw new ValidationError("version is required");
  if (!reason?.trim()) throw new ValidationError("Say why it goes back");

  const entry = await prisma.entry.findUnique({ where: { id: entryId }, include: { folio: true, reservation: true } });
  if (!entry) throw new NotFoundError("Entry");
  if (entry.currentStage !== Stage.S8) throw new ValidationError(notAtStepWords("S8", entry.currentStage));
  enforceEntryActiveForStageTransition({ status: entry.status });
  if (entry.version !== clientVersion) {
    throw new StateTransitionError("This booking was changed on another screen a moment ago — the page now shows it as it stands; check it, then try again", "OPTIMISTIC_LOCK_VERSION_MISMATCH");
  }
  if (!entry.folio || entry.folio.state !== FolioState.LIVE) {
    throw new ValidationError("The bill is already settled — it cannot go back a step now");
  }
  // Refused since 2026-10-26: with the folio LIVE the guest is still in, and the way forward from
  // Negotiation needs a provisional folio at check-in — the guest could never get back to Check-out.
  // A price is put right at Check-out itself (a credit note, a correction, a dispute).
  if (entry.folio.state === FolioState.LIVE) {
    throw new ValidationError(strandedInHouse("Check-out", "re-opening the price at Negotiation"));
  }

  // W22 too (2026-08-02): the re-entry opens a new segment, and a prior segment's reply
  // windows (quote / proforma / voucher / pre-arrival) are moot there.
  await cancelEntryTimersByCode(prisma, {
    entryId,
    timerCodes: ["CHECKOUT_TIME_W26", "ACKNOWLEDGEMENT_WINDOW_W22", "QUOTATION_VALIDITY_W15"],
    cancelledBy: actorId,
    cancelledReason: "REENTRY_S8_TO_S2",
  });

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await computeReEntryConsequences(tx as any, {
      entryId,
      fromStage: Stage.S8,
      toStage: Stage.S2,
      reason: reason.trim(),
      actorId,
    });

    const latestSeg = await tx.segment.findFirst({
      where: { entryId },
      orderBy: { segmentNumber: "desc" },
    });
    if (!latestSeg) throw new NotFoundError("Segment");

    if (!latestSeg.sealedAt) {
      await tx.segment.update({ where: { id: latestSeg.id }, data: { sealedAt: now, sealedBy: actorId } });
    }

    const nextNum = latestSeg.segmentNumber + 1;
    const newSeg = await tx.segment.create({
      data: { entryId, segmentNumber: nextNum, stage: Stage.S2, createdBy: actorId },
    });

    // SIG-S4 §197 / AC-S4-026: the prior Reservation stays attached to its (now-sealed) segment as
    // read-only history; re-confirmation at S4 mints a new Reservation for the new segment. Do NOT
    // mutate the existing reservation.

    const h4 = await tx.handoffRecord.findFirst({
      where: { entryId, handoffType: HandoffType.H4 },
      orderBy: { createdAt: "desc" },
    });
    if (h4?.state === HandoffState.FULFILLED) {
      await tx.handoffRecord.update({
        where: { id: h4.id },
        data: {
          state: HandoffState.ACCEPTED,
          fulfilledAt: null,
          fulfilledBy: null,
          fulfilmentEvidence: Prisma.JsonNull,
        },
      });
    }

    const s8Dwell = await tx.stageDwellRecord.findFirst({
      where: { entryId, stage: Stage.S8, exitedAt: null },
      orderBy: { enteredAt: "desc" },
    });
    if (s8Dwell) await tx.stageDwellRecord.update({ where: { id: s8Dwell.id }, data: { exitedAt: now } });
    await tx.stageDwellRecord.create({ data: { entryId, stage: Stage.S2, enteredAt: now } });

    await tx.entry.update({
      where: { id: entryId },
      data: { currentStage: Stage.S2, segmentNumber: nextNum, version: { increment: 1 }, updatedAt: now },
    });
  });

  return loadEntryDetail(prisma, entryId);
}

/**
 * reEnterS8ToS2, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function reEnterS8ToS2(...args: Parameters<typeof reEnterS8ToS2Inner>): ReturnType<typeof reEnterS8ToS2Inner> {
  const out = await reEnterS8ToS2Inner(...args);
  const entryId = args[1];
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2]);
  return out;
}
