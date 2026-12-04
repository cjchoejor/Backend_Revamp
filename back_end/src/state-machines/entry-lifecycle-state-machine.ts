import type { Prisma, PrismaClient } from "@prisma/client";
import { HandoffState, HandoffType, Stage } from "@prisma/client";
import { NotFoundError, OptimisticLockError, PolicyGateBlockedError, StageGateBlockedError, ValidationError } from "../lib/errors.js";
import { requireActiveConfigValue } from "../lib/config-store.js";
import { getRegistryPolicy } from "../lib/policy-registry-runtime.js";
import { getTimerEngine } from "../services/infrastructure/timer-management-service.js";
import { allocateReadableId } from "../lib/readable-id.js";
import { scheduleS6StageDwellWarningMonitor } from "../lib/schedule-s6-dwell-warning-monitor.js";
import { cancelEntryTimersByCode } from "../lib/cancel-entry-timers-by-code.js";
import { cancelScheduledRoomReadinessSlaForEntry } from "../services/domain/room-assignment-service.js";
import { issueVipArrivalNotificationAtCommencementTx } from "../services/domain/vip-arrival-notification-service.js";
import * as checkInService from "../services/domain/check-in-service.js";
import * as disputeService from "../services/domain/s7-dispute-service.js";
import { releaseCommittedHoldForRoomChange } from "../services/domain/s3-hold-service.js";
import { releaseEntryRoomsToFree } from "../lib/room-claim-state.js";
import { loadEntryDetail } from "../lib/entry-detail-include.js";
import { enforceDisputeGateAllowsProgress } from "../policies/21-service-recovery-dispute/p54-dispute-gate-stage-progression.js";
import { enforceNoPendingPreArrivalTasks } from "../policies/03-expiry-parking/p09-s5-normal-exit-pre-arrival-tasks-terminal.js";
import { PRE_ARRIVAL_TASKS_AT_DESK, completeTasksBySystem } from "../services/domain/pre-arrival-service.js";
import { enforceCreditCeilingTier2Acknowledged } from "../policies/18-credit-extension-ceiling/p44-credit-ceiling-proximity-check.js";
import { enforceH1FulfilledBeforeCheckIn } from "../policies/02-ownership-custodian-assignment/p05-h1-fulfilled-required-for-checkin.js";
import { enforceNotAwaitingWrittenConfirmation } from "../policies/22-no-show/p56-awaiting-written-confirmation-blocks-s5-exit.js";
import { enforceAdvancePaymentReconciliationComplete } from "../policies/12-advance-payment/p28-s5-advance-payment-reconciliation-required.js";
import { enforceAssignedRoomPhysicalReadinessForArrival } from "../policies/01-availability/p01-assigned-room-physical-readiness-for-arrival.js";
import { enforceDeficientAssignmentDocumented } from "../policies/19-deficient-condition/p48-deficient-room-assignment-decision.js";
import { enforceGuestPhysicallyPresentForS5ToS6 } from "../policies/06-guest-identity/p16-guest-physically-present-s5-to-s6.js";
import { enforceRoomAssignmentPresentForS5ToS6 } from "../policies/01-availability/p01-room-assignment-present-s5-to-s6.js";
import { enforceFolioProvisionalForS5ToS6 } from "../policies/13-billing-model/p31-folio-provisional-required-s5-to-s6.js";
import { enforceConferenceGroupWorkOrderTodosCompleteForS5ToS6 } from "../policies/27-work-order/p67-s5-work-order-todos-complete-for-checkin.js";
import { enforceDeficientRecordsHaveTerminalStatusForS7ToS8 } from "../policies/19-deficient-condition/p51-deficient-final-status-before-s7-to-s8.js";
import { enforceCheckoutDatePresentForS7ToS8, enforceOccupiedRoomAssignmentForS7ToS8 } from "../policies/01-availability/p01-s7-exit-room-and-checkout-gates.js";
import { enforceH4InitiatedBeforeS7ToS8UnlessSameDayDeparture } from "../policies/25-handoff/p63-handoff-lifecycle-gates.js";
import { enforceEveryStayNightOnBillBeforeS7ToS8 } from "../policies/24-night-audit/p61-night-audit-complete-before-s7-to-s8.js";
import { bookingNightsOnBill } from "../services/application/s7-night-audit-service.js";
import { enforceArrivalNotBeforeBookedCheckIn, enforceDepartureNotBeforeBookedCheckout } from "../policies/14-cancellation/p36-early-departure.js";
import { effectiveCheckOutDate, hotelTodayUtc, utcDateOnly } from "../lib/stay-dates.js";
import { enforceNoUnresolvedNightAuditAnomaliesForS7ToS8 } from "../policies/24-night-audit/p60-unresolved-night-audit-anomalies-for-s7-to-s8.js";
import {
  enforceEntryActiveForStageTransition,
  enforceEntryAtS5ForS5ToS6Progression,
  enforceEntryAtS6ForS6ToS1ReEntry,
  enforceEntryAtS7ForS7ToS8Progression,
} from "../policies/01-availability/p01-entry-progression-stage-gates.js";

function num(d: Prisma.Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d.toString());
}

/** SIG-S5 — S5 → S6 (guest at desk; pre-arrival gates). Folio stays PROVISIONAL. */
export async function progressStageS5ToS6(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  clientVersion: number | undefined,
  guestPhysicallyPresent: boolean | undefined,
) {
  if (clientVersion == null || clientVersion === undefined) {
    throw new OptimisticLockError();
  }

  // The pre-arrival tasks are the system's for now (2026-11-07): any opened again since Arrival
  // opened (a payment deleted, a guest's details cleared) are closed here, so nothing holds the
  // move that the desk cannot see.
  await completeTasksBySystem(prisma, entryId, actorId);

  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      guestProfile: true,
      reservation: true,
      folio: true,
      handoffs: { where: { handoffType: HandoffType.H1 }, orderBy: { createdAt: "desc" }, take: 1 },
      preArrivalTasks: true,
      // Multi-room: fetch ALL room assignments so the gate below iterates every room's
      // readiness (was `take: 1` which only checked the first room).
      roomAssignments: { include: { room: true }, orderBy: { createdAt: "desc" } },
    },
  });

  if (!entry) throw new NotFoundError("Entry");
  enforceEntryAtS5ForS5ToS6Progression({ currentStage: entry.currentStage });
  enforceEntryActiveForStageTransition({ status: entry.status });

  await enforceConferenceGroupWorkOrderTodosCompleteForS5ToS6(prisma, { entryId, useType: entry.useType });

  if (clientVersion !== entry.version) {
    throw new OptimisticLockError();
  }

  enforceGuestPhysicallyPresentForS5ToS6({ guestPhysicallyPresent });
  // Not before the booked check-in day — an earlier arrival is a change of dates (2026-09-18).
  enforceArrivalNotBeforeBookedCheckIn({ hotelToday: hotelTodayUtc(), checkIn: entry.reservation?.frozenCheckInDate ?? entry.checkInDate });

  const awaitingTimer = await prisma.timerRecord.findFirst({
    where: { entryId, timerCode: "AWAITING_WRITTEN_CONFIRMATION_W5", status: "SCHEDULED" },
    orderBy: { createdAt: "desc" },
  });
  enforceNotAwaitingWrittenConfirmation({ hasAwaitingWrittenConfirmationTimer: !!awaitingTimer });

  const h1 = entry.handoffs[0];
  enforceH1FulfilledBeforeCheckIn({ hasH1: !!h1, h1State: h1?.state });

  // Multi-room: dedup by roomId and enforce readiness gates on EVERY room. Fail-fast if any
  // one room is not ready — the whole S5→S6 transition holds until all rooms clear.
  const distinctAssignments = (() => {
    const seen = new Set<string>();
    const list: typeof entry.roomAssignments = [];
    for (const a of entry.roomAssignments) {
      if (seen.has(a.roomId)) continue;
      seen.add(a.roomId);
      list.push(a);
    }
    return list;
  })();
  const assignment = distinctAssignments[0];
  enforceRoomAssignmentPresentForS5ToS6({ assignment });

  const arrival = entry.reservation?.frozenCheckInDate ?? entry.checkInDate;
  for (const a of distinctAssignments) {
    enforceAssignedRoomPhysicalReadinessForArrival({
      physicalState: a.room.physicalState,
      roomNumber: a.room.roomNumber,
      expectedReadyAt: a.room.expectedReadyAt,
      arrivalAt: arrival,
    });
    enforceDeficientAssignmentDocumented({
      deficientAtAssignment: a.deficientAtAssignment,
      acknowledgementActorId: a.acknowledgementActorId,
      acknowledgementAt: a.acknowledgementAt,
    });
  }
  const room = assignment.room;

  // While the tasks are the system's, the money task is read by the advance's own gate just below,
  // in its own words (2026-11-07).
  enforceNoPendingPreArrivalTasks({
    tasks: entry.preArrivalTasks
      .filter((t) => PRE_ARRIVAL_TASKS_AT_DESK || t.taskType !== "PAYMENT_RECONCILIATION")
      .map((t) => ({ status: t.status, taskType: t.taskType })),
  });

  enforceFolioProvisionalForS5ToS6({ folio: entry.folio });
  const folio = entry.folio!;

  enforceAdvancePaymentReconciliationComplete({ isReconciled: !!folio.advancePaymentReconciliationComplete });

  await enforceCreditCeilingTier2Acknowledged(prisma, {
    ceilingAmount: entry.reservation?.creditCeilingIfExtended != null ? num(entry.reservation.creditCeilingIfExtended) : null,
    outstandingBalance: num(folio.outstandingBalance),
    hasTier2Acknowledgement: !!entry.creditCeilingTier2AcknowledgedAt,
  });

  const now = new Date();
  const s5Dwell = await prisma.stageDwellRecord.findFirst({
    where: { entryId, stage: Stage.S5, exitedAt: null },
    orderBy: { enteredAt: "desc" },
  });

  const vipTier = entry.guestProfile?.vipTier?.trim() ?? "";
  let routingPerTier: Record<string, string[]> = {};
  let vipAckWindowSeconds = 3600;
  if (vipTier) {
    if (!entry.guestProfileId) {
      throw new ValidationError("Guest profile is required for VIP check-in commencement");
    }
    // Policy registry override: `registry.vip.notificationRoutingPerTier` (SIG-S6 §9, blocking
    // for S6_READINESS) — when enabled and `tiers` is a record-of-string-arrays — supplies the
    // routing map. Otherwise falls back to the legacy `vipNotification.routingPerTier`
    // ConfigurationEntry. Either source must yield a non-empty map; otherwise the downstream
    // VIP notification service raises a ValidationError.
    const vipRoutingPolicy = await getRegistryPolicy(prisma, "registry.vip.notificationRoutingPerTier");
    const registryTiers =
      vipRoutingPolicy &&
      vipRoutingPolicy.enabled !== false &&
      vipRoutingPolicy.tiers &&
      typeof vipRoutingPolicy.tiers === "object" &&
      !Array.isArray(vipRoutingPolicy.tiers)
        ? (vipRoutingPolicy.tiers as Record<string, string[]>)
        : null;
    routingPerTier =
      registryTiers ?? (await requireActiveConfigValue<Record<string, string[]>>(prisma, "vipNotification.routingPerTier"));
    // Policy registry override: `registry.vipArrivalAck.seconds` takes precedence over the
    // legacy `acknowledgement.windowPerType.vipArrival` sub-key when enabled.
    const vipAckPolicy = await getRegistryPolicy(prisma, "registry.vipArrivalAck.seconds");
    const registryVipAck =
      vipAckPolicy && vipAckPolicy.enabled !== false && typeof vipAckPolicy.seconds === "number"
        ? (vipAckPolicy.seconds as number)
        : null;
    if (registryVipAck !== null) {
      vipAckWindowSeconds = registryVipAck;
    } else {
      const ackWindowsRaw = (await requireActiveConfigValue<Record<string, number>>(prisma, "acknowledgement.windowPerType").catch(() => ({}))) ?? {};
      const ackWindows = ackWindowsRaw as Record<string, number>;
      vipAckWindowSeconds = Number(ackWindows.vipArrival ?? ackWindows.VIP_ARRIVAL ?? 3600);
    }
    if (!Number.isFinite(vipAckWindowSeconds) || vipAckWindowSeconds < 60) {
      vipAckWindowSeconds = 3600;
    }
  }

  await prisma.$transaction(async (tx) => {
    if (s5Dwell) {
      await tx.stageDwellRecord.update({
        where: { id: s5Dwell.id },
        data: { exitedAt: now },
      });
    }
    await tx.stageDwellRecord.create({
      data: { entryId, stage: Stage.S6, enteredAt: now },
    });
    await tx.entry.update({
      where: { id: entryId },
      data: {
        currentStage: Stage.S6,
        version: { increment: 1 },
        updatedAt: now,
      },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "ENTRY.STAGE_TRANSITION",
        actorId,
        actorLevel: "L1",
        entityType: "Entry",
        entityId: entryId,
        operation: "TRANSITION",
        timestamp: now,
        stageContext: Stage.S6,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { entryId, fromStage: "S5", toStage: "S6" },
        createdBy: actorId,
      },
    });

    // SIG-S5 §Timer cancellations: NO_SHOW_CUTOFF is cancelled once the guest arrives and S5→S6
    // begins ("no-show is moot once check-in commences"). PRE_ARRIVAL_COUNTDOWN is likewise moot
    // in-house. Cancel any still-scheduled ones here so they don't fire — or linger as "overdue" —
    // after arrival. (completeCheckInToS7 keeps a backstop for the compressed walk-in path.)
    const mootTimers = await tx.timerRecord.findMany({
      where: { entryId, timerCode: { in: ["NO_SHOW_CUTOFF_W5", "PRE_ARRIVAL_COUNTDOWN_W4"] }, status: "SCHEDULED" },
      select: { id: true, pgBossJobId: true },
    });
    if (mootTimers.length) {
      const engine = await getTimerEngine();
      await Promise.all(mootTimers.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
      await tx.timerRecord.updateMany({
        where: { id: { in: mootTimers.map((t) => t.id) } },
        data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actorId, cancelledReason: "S5_TO_S6_GUEST_ARRIVED" },
      });
    }

    if (vipTier && entry.guestProfileId) {
      const roomNumber = entry.roomAssignments[0]?.room?.roomNumber ?? "";
      if (!roomNumber) {
        throw new ValidationError("Room assignment with room number is required for VIP arrival notification at commencement");
      }
      await issueVipArrivalNotificationAtCommencementTx(
        tx,
        {
          entryId,
          inquiryId: entry.inquiryId,
          guestProfileId: entry.guestProfileId,
          vipTier,
          roomNumber,
          preferences: entry.guestProfile?.preferences ?? null,
          actorId,
          routingPerTier,
        },
        vipAckWindowSeconds,
      );
    }
  });

  await cancelScheduledRoomReadinessSlaForEntry(prisma, entryId, actorId, "GUEST_ARRIVED_S5_TO_S6");
  try {
    await scheduleS6StageDwellWarningMonitor(prisma, entryId, actorId);
  } catch {
    // non-blocking: dwell thresholds may be absent in some environments
  }
  if (vipTier) {
    // VIP arrival notification is load-bearing — a silent swallow left staff with no VIP ping.
    // Log the schedule failure to a trace so ops can spot the gap; entry progression itself
    // must not be blocked by pg-boss unavailability.
    try {
      const engine = await getTimerEngine();
      await engine.schedule("VIP_ARRIVAL_NOTIFICATION_W14", { entryId }, { startAfter: new Date(Date.now() + 1500) });
    } catch (e) {
      await prisma.traceEvent.create({
        data: {
          eventType: "VIP.ARRIVAL_NOTIFICATION_SCHEDULE_FAILED",
          actorId: "SYSTEM",
          actorLevel: "SYSTEM",
          entityType: "Entry",
          entityId: entryId,
          operation: "ALERT",
          timestamp: new Date(),
          entryId,
          payload: { entryId, vipTier, error: (e as Error)?.message ?? String(e) },
          createdBy: "SYSTEM",
        } as any,
      }).catch(() => {});
    }
  }

  return loadEntryDetail(prisma, entryId);
}

/** SIG-S6 §8.2 — S6 → S7 (check-in completion: folio LIVE, OCCUPIED, H2/H3, keys, registration). */
export async function progressStageS6ToS7(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  clientVersion: number | undefined,
  keyCount: number | undefined,
  registrationConfirmed: boolean | undefined,
  issuedKeyRoomIds?: string[],
  opts?: { actorLevel?: string | null; ageMismatchNote?: string | null },
) {
  return checkInService.completeCheckInToS7(
    prisma,
    entryId,
    actorId,
    clientVersion,
    keyCount,
    registrationConfirmed,
    issuedKeyRoomIds,
    opts,
  );
}

/** SIG-S6 §5.2 / AC-S6-036 — S6→S1 re-entry (room change at check-in). A reason is recorded as an
 *  AmendmentEventRecord and traced; the new room is chosen fresh at S1. */
export async function reEnterS6ToS1(prisma: PrismaClient, entryId: string, actorId: string, reason?: string) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      roomAssignments: { orderBy: { createdAt: "desc" }, take: 1, include: { room: true } },
      handoffs: { where: { handoffType: { in: [HandoffType.H2, HandoffType.H3] }, stageContext: Stage.S6 }, orderBy: { createdAt: "desc" } },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryAtS6ForS6ToS1ReEntry({ currentStage: entry.currentStage });
  enforceEntryActiveForStageTransition({ status: entry.status });

  const now = new Date();
  const nextSegmentNumber = entry.segmentNumber + 1;
  const handoffIds = entry.handoffs.map((h) => h.id);
  const room = entry.roomAssignments[0]?.room;

  await prisma.$transaction(async (tx) => {
    // Cancel H2/H3 for original assignment context.
    if (handoffIds.length > 0) {
      await tx.handoffRecord.updateMany({
        where: { id: { in: handoffIds }, state: { in: [HandoffState.CREATED, HandoffState.ACCEPTED, HandoffState.ESCALATED, HandoffState.REJECTED, HandoffState.FULFILLED] } },
        data: { state: HandoffState.CANCELLED, cancelledAt: now, cancelledBy: actorId, cancelledReason: "REENTRY_S6_TO_S1" },
      });
      await tx.timerRecord.updateMany({
        where: { entityType: "HandoffRecord", entityId: { in: handoffIds }, timerCode: "H2_H3_ACCEPTANCE_W25", status: "SCHEDULED" },
        data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actorId, cancelledReason: "REENTRY_S6_TO_S1" },
      });
    }

    // Prior-segment reply windows (quote / proforma / voucher / pre-arrival W22) are moot in
    // the new segment (2026-08-02, segment-scoped acknowledgement). Row-level cancel like the
    // W25 block above — a pg-boss job that still fires no-ops on a CANCELLED TimerRecord.
    await tx.timerRecord.updateMany({
      where: { entryId, timerCode: "ACKNOWLEDGEMENT_WINDOW_W22", status: "SCHEDULED" },
      data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actorId, cancelledReason: "REENTRY_S6_TO_S1" },
    });

    // Release ALL rooms the entry references — the primary assignment plus any additional
    // rooms held via CommittedHold.perNightBreakdown (multi-room bookings). Previously only
    // freed roomAssignments[0].room and relied on releaseCommittedHoldForRoomChange below
    // to catch the rest; the helper collapses both into one idempotent sweep.
    await releaseEntryRoomsToFree(tx, {
      entryId,
      actorId,
      reason: "REENTRY_S6_TO_S1",
      now,
    });

    // Erase the committed hold bound to the old room (any state) so the old room is fully released
    // and a fresh hold can be placed for the newly chosen room at S3. Traced for audit.
    await releaseCommittedHoldForRoomChange(tx, entryId, { actorId, actorLevel: "L1" }, "REENTRY_S6_TO_S1", entry.inquiryId);

    // Unseal any sealed availability configs so re-progression at S1 forces a fresh room selection.
    // Without this, the prior sealed config (pointing at the OLD room) propagates to the S3
    // committed-hold placement, causing the hold to bind to the old room while the new assignment
    // is for the new room — a divergence that blocks S8 settlement ("Room must be OCCUPIED").
    await tx.availabilityConfiguration.updateMany({
      where: { entryId, sealedAt: { not: null } },
      data: { sealedAt: null },
    });

    const newSegment = await tx.segment.create({
      data: { entryId, segmentNumber: nextSegmentNumber, stage: Stage.S1, startedAt: now, createdBy: actorId, notes: "REENTRY_S6_TO_S1" },
    });

    // Record the room-change request reason in a relatable table for audit/history.
    const changeReason = reason?.trim() || "Room change requested at check-in";
    const amendmentId = await allocateReadableId(tx, "AMENDMENT" as const, now);
    await tx.amendmentEventRecord.create({
      data: {
        id: amendmentId,
        entryId,
        segmentId: newSegment.id,
        amendmentPath: "PATH_1",
        amendmentType: "ROOM_CHANGE",
        requestedBy: actorId,
        authorisedBy: actorId,
        authorityBasis: "S6 room change re-entry",
        reason: changeReason,
        newTermsSummary: `Room change requested at check-in (from room ${room?.roomNumber ?? "—"}); new room to be selected at S1`,
        stageAtAmendment: Stage.S6,
        affectsGroup: entry.groupBillingMode === "GROUP_MASTER",
      },
    });

    await tx.entry.update({
      where: { id: entryId },
      data: { currentStage: Stage.S1, segmentNumber: nextSegmentNumber, version: { increment: 1 }, updatedAt: now },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "ENTRY.REENTRY_S6_TO_S1",
        actorId,
        actorLevel: "L1",
        entityType: "Entry",
        entityId: entryId,
        operation: "TRANSITION",
        timestamp: now,
        stageContext: Stage.S6,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { entryId, toStage: "S1", segmentNumber: nextSegmentNumber, reason: changeReason, fromRoomId: room?.id ?? null, cancelledHandoffIds: handoffIds },
        createdBy: actorId,
      },
    });
  });

  return loadEntryDetail(prisma, entryId);
}

/** SIG-S7 — S7 → S8 (exit stay to checkout prep). */
export async function progressStageS7ToS8(prisma: PrismaClient, entryId: string, _actorId: string, clientVersion: number | undefined) {
  if (clientVersion == null) {
    throw new ValidationError("version is required for S7→S8 progression");
  }

  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      reservation: true,
      // Multi-room: all room assignments so the OCCUPIED gate below enforces every room.
      roomAssignments: { orderBy: { createdAt: "desc" }, include: { room: true } },
      handoffs: { where: { handoffType: HandoffType.H4 }, orderBy: { createdAt: "desc" }, take: 1 },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryAtS7ForS7ToS8Progression({ currentStage: entry.currentStage });
  enforceEntryActiveForStageTransition({ status: entry.status });
  if (entry.version !== clientVersion) throw new OptimisticLockError();
  // Removing a room is answered at Stay (2026-12-01): while the ask waits, the move to Check-out waits.
  const openRemoval = await prisma.roomRemovalRequest.findFirst({ where: { entryId, status: "REQUESTED" }, select: { roomNumbers: true } });
  if (openRemoval) {
    const { readApprovalRoles } = await import("../lib/approval-roles.js");
    const who = (await readApprovalRoles(prisma, "ROOM_REMOVE")).words;
    const rooms = openRemoval.roomNumbers.length === 1 ? `Room ${openRemoval.roomNumbers[0]}` : `Rooms ${openRemoval.roomNumbers.join(", ")}`;
    throw new PolicyGateBlockedError(
      "ROOM_REMOVAL_AWAITS_APPROVAL",
      `Removing ${rooms} waits for ${who}'s answer — move to Check-out once it is answered, or take the ask back`,
    );
  }

  // Every distinct room must be OCCUPIED for the entry to progress to S8. Deficient records
  // are checked across ALL rooms — any room with a stuck non-terminal record blocks.
  const distinctAssignmentsForS7 = (() => {
    const seen = new Set<string>();
    const list: typeof entry.roomAssignments = [];
    for (const a of entry.roomAssignments) {
      if (seen.has(a.roomId)) continue;
      seen.add(a.roomId);
      list.push(a);
    }
    return list;
  })();
  const assignment = distinctAssignmentsForS7[0];
  enforceOccupiedRoomAssignmentForS7ToS8({ assignment });
  for (const a of distinctAssignmentsForS7) {
    enforceOccupiedRoomAssignmentForS7ToS8({ assignment: a });
  }

  const deficient = await prisma.deficientConditionRecord.findMany({
    where: { roomId: { in: distinctAssignmentsForS7.map((a) => a.roomId) } },
  });
  const bad = deficient.find((d) => d.status !== "RESOLVED" && d.status !== "UNRESOLVED");
  enforceDeficientRecordsHaveTerminalStatusForS7ToS8({ hasDeficientWithoutFinalStatus: !!bad });

  // The stay ends on the EFFECTIVE checkout (2026-08-22): the early-departure date when one was
  // recorded (Policy 36 shortened the stay first), else the frozen one. Everything below - the
  // same-day H4 auto-fulfil, the date gate, the final-night audit - is keyed on it.
  const hotelToday = hotelTodayUtc();
  const checkout = effectiveCheckOutDate(entry);
  enforceCheckoutDatePresentForS7ToS8({ checkout });
  // Policy 36: the standard route is for a guest who slept every booked night. Before the booked
  // checkout day this is an early departure, which must be RECORDED (GM) before checking out -
  // it used to sail through here and bill the unstayed nights (ENT-20260814-0001, 2026-08-16).
  enforceDepartureNotBeforeBookedCheckout({ hotelToday, checkOut: checkout });
  // A room recorded to leave early on a day that has come must be released first (2026-11-26): the
  // check-out releases only the rooms the guest leaves at the end, so it would stay occupied for good.
  {
    const due = await prisma.roomDepartureRecord.findMany({
      where: { entryId, state: "SCHEDULED", departureDate: { lte: hotelToday } },
      select: { roomNumber: true },
    });
    if (due.length > 0) {
      throw new StageGateBlockedError(
        `Room${due.length > 1 ? "s" : ""} ${due.map((d) => d.roomNumber).join(", ")} ${due.length > 1 ? "were" : "was"} to leave early — release ${due.length > 1 ? "them" : "it"} under Change booking › Leaving early first`,
        "ROOM_LEAVING_NOT_RELEASED",
      );
    }
  }

  const h4 = entry.handoffs[0];
  const isSameDayDeparture = checkout ? utcDateOnly(checkout).getTime() === hotelToday.getTime() : false;
  const h4Valid = !!(h4 && ["CREATED", "ACCEPTED", "FULFILLED"].includes(String(h4.state)) && !h4.rejectedAt);
  enforceH4InitiatedBeforeS7ToS8UnlessSameDayDeparture({ h4Valid, isSameDayDeparture });

  const lastNight = new Date(Date.UTC(checkout!.getUTCFullYear(), checkout!.getUTCMonth(), checkout!.getUTCDate() - 1, 0, 0, 0, 0));
  // Only a night the guest SLEPT needs its audit (2026-09-18). A guest who checks in and leaves
  // the same day slept none, and "the night before check-out" is then a night before the stay
  // began — a group checked in just after midnight and gone by morning was held at Stay until
  // the whole hotel's audit of the previous night had run.
  const stayStart = utcDateOnly(entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? checkout!);
  if (lastNight.getTime() >= stayStart.getTime()) {
    // Every night of the stay on THIS booking's bill (2026-12-04) — not the last night only, and not
    // the hotel's run as proof: a night the hotel audited while this booking held no room for it
    // (a stay extended over nights already gone) has a complete record and nothing on this bill.
    const nights: Date[] = [];
    for (let t = stayStart.getTime(); t <= lastNight.getTime(); t += 86_400_000) nights.push(new Date(t));
    const onBill = await bookingNightsOnBill(prisma, entryId, nights);
    const missing = nights.map((n) => n.toISOString().slice(0, 10)).filter((ymd) => !(onBill.get(ymd) ?? false));
    enforceEveryStayNightOnBillBeforeS7ToS8({ missing, lastNight: lastNight.toISOString().slice(0, 10) });
  }

  const unresolvedAnomalyCount = await prisma.nightAuditAnomaly.count({
    where: { entryId, resolvedAt: null },
  });
  enforceNoUnresolvedNightAuditAnomaliesForS7ToS8({ unresolvedCount: unresolvedAnomalyCount });

  const disputeGate = await disputeService.canProgressToS8(prisma, entryId);
  enforceDisputeGateAllowsProgress({
    gateResult: disputeGate,
    messageWhenBlockedWithOverride: "Dispute gate blocks S7→S8 until GM override is recorded",
  });

  const now = new Date();
  const s7Dwell = await prisma.stageDwellRecord.findFirst({
    where: { entryId, stage: Stage.S7, exitedAt: null },
    orderBy: { enteredAt: "desc" },
  });

  await prisma.$transaction(async (tx) => {
    // If H4 missing but same-day departure, auto-create + auto-fulfil (AC-S7-16).
    if (!h4 || !["CREATED", "ACCEPTED", "FULFILLED"].includes(h4.state) || h4.rejectedAt) {
      if (isSameDayDeparture) {
        const h4Id = await allocateReadableId(tx, "HANDOFF" as const, now);
        const created = await tx.handoffRecord.create({
          data: {
            id: h4Id,
            entryId,
            handoffType: HandoffType.H4,
            state: "FULFILLED",
            fromRole: "FRONT_DESK",
            fromActorId: _actorId ?? "SYSTEM",
            toRole: "HOUSEKEEPING",
            checklistContent: { auto: true } as any,
            fulfilmentEvidence: { autoFulfilled: true, basis: "SAME_DAY_DEPARTURE" } as any,
            fulfilledAt: now,
            fulfilledBy: "SYSTEM",
            isAutoFulfilled: true,
            createdBy: _actorId ?? "SYSTEM",
            stageContext: Stage.S7,
          } as any,
        });
        await tx.traceEvent.create({
          data: {
            eventType: "HANDOFF.H4_AUTO_FULFILLED",
            actorId: "SYSTEM",
            actorLevel: "SYSTEM",
            entityType: "HandoffRecord",
            entityId: created.id,
            operation: "TRANSITION",
            timestamp: now,
            stageContext: Stage.S7,
            inquiryId: entry.inquiryId,
            entryId,
            payload: { handoffId: created.id, entryId, basis: "SAME_DAY_DEPARTURE" },
            createdBy: "SYSTEM",
          },
        });
      }
    }
    if (s7Dwell) await tx.stageDwellRecord.update({ where: { id: s7Dwell.id }, data: { exitedAt: now } });
    await tx.stageDwellRecord.create({ data: { entryId, stage: Stage.S8, enteredAt: now } });
    await tx.entry.update({
      where: { id: entryId },
      data: { currentStage: Stage.S8, version: { increment: 1 }, updatedAt: now },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "ENTRY.STAGE_TRANSITION",
        actorId: _actorId ?? "SYSTEM",
        actorLevel: "L1",
        entityType: "Entry",
        entityId: entryId,
        operation: "TRANSITION",
        timestamp: now,
        stageContext: Stage.S8,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { entryId, fromStage: "S7", toStage: "S8" },
        createdBy: _actorId ?? "SYSTEM",
      },
    });

    // AC-S7-14: if exiting S7 with an unresolved deficient condition, mark it as unresolved-at-checkout
    // — in EVERY room of the stay (2026-09-19). Only the first room's faults were carried, so an open
    // fault in a party's second room stayed a plain open fault through check-out and after.
    await tx.deficientConditionRecord.updateMany({
      where: { roomId: { in: distinctAssignmentsForS7.map((a) => a.roomId) }, status: "UNRESOLVED" },
      data: { status: "DEFICIENT_UNRESOLVED_AT_CHECKOUT" },
    });
  });

  // S8 arms no dwell monitor of its own, so the S7 dwell timer would otherwise linger as a phantom
  // "overdue" entry in the live feed once checkout begins. Cancel it here (best-effort).
  try {
    await cancelEntryTimersByCode(prisma, {
      entryId,
      timerCodes: ["STAGE_DWELL_MONITOR"],
      cancelledBy: _actorId ?? "SYSTEM",
      cancelledReason: "S7→S8 checkout — S7 dwell monitor moot",
    });
  } catch {
    // best-effort dwell timer cleanup
  }

  // An extension still open was never made (2026-11-28): it lets its nights go now.
  try {
    const { closeOpenExtensionsOnLeavingStay } = await import("../services/domain/stay-extension-service.js");
    await closeOpenExtensionsOnLeavingStay(prisma, entryId, _actorId ?? "SYSTEM");
  } catch (err) {
    console.error("[S7→S8] closing open stay extensions failed", err);
  }

  return loadEntryDetail(prisma, entryId);
}
