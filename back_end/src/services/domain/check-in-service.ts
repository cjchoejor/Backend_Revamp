import { enforceNoRefundWaiting } from "../../lib/refund-money.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import { findEntryIdentityVerification } from "../../lib/identity-verification-path.js";
import { HandoffState, HandoffType, InventoryClaimState, Stage } from "@prisma/client";
import {
  MissingConfigurationError,
  NotFoundError,
  OptimisticLockError,
  ValidationError,
} from "../../lib/errors.js";
import * as folioService from "./folio-service.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { allocateReadableId } from "../../lib/readable-id.js";
import * as preArrivalService from "./pre-arrival-service.js";
import { enforceRoomAssignmentPresentForCheckInCompletion, enforceRoomPhysicalReadyForS6CheckInCompletion } from "../../policies/01-availability/p01-room-assignment-and-physical-ready-s6-checkin.js";
import { enforceH1EligibleForS6CheckInCompletion } from "../../policies/02-ownership-custodian-assignment/p05-h1-eligible-for-s6-checkin-completion.js";
import { enforceIdentityVerifiedBeforeCheckInCompletion } from "../../policies/06-guest-identity/p16-identity-verified-before-checkin-completion.js";
import { enforceGuestAgesFitRowsForCheckIn, enforceGuestDetailsCapturedForCheckIn } from "../../policies/06-guest-identity/p15-guest-identity-capture.js";
import { findAgeMismatches } from "../../lib/party-age-check.js";
import { guestDetailsCoverageForEntry } from "./guest-identity-proof-service.js";
import { enforceKeyCountIssuedForCheckInCompletion, enforceRegistrationConfirmedForCheckInCompletion } from "../../policies/06-guest-identity/p16-checkin-completion-ceremony-gates.js";
import { enforceAdvancePaymentReconciledBeforeCheckInCompletion, enforceCheckInBalancePaidOrDeferred } from "../../policies/12-advance-payment/p29-advance-payment-reconciled-before-checkin-completion.js";
import { closeMootCheckInPaymentRequests, nuWords, readCheckInPayment } from "./checkin-payment-service.js";
import { checkInWithoutIdApproved, closeMootIdWaivers } from "./id-waiver-service.js";
import { enforceFolioProvisionalBeforeCheckInCompletion } from "../../policies/13-billing-model/p31-folio-provisional-before-checkin-completion.js";
import { enforceVipArrivalNotificationRecordedForCheckInCompletion } from "../../policies/20-communication-acknowledgement-tracking/p52-vip-arrival-notification-recorded-for-checkin.js";
import { enforceH2H3NotRejectedAtS6CheckIn } from "../../policies/25-handoff/p63-handoff-lifecycle-gates.js";
import {
  enforceEntryActiveForStageTransition,
  enforceEntryAtS6ForCheckInCompletionToS7,
} from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { scheduleS7StageDwellWarningMonitor } from "../../lib/schedule-s7-dwell-warning-monitor.js";
import { cancelEntryTimersByCode } from "../../lib/cancel-entry-timers-by-code.js";
import { readHandoffChecklistContent } from "../../lib/handoff-checklist.js";
import { dayOneRoomIds } from "./room-key-service.js";
import { enforceArrivalNotBeforeBookedCheckIn } from "../../policies/14-cancellation/p36-early-departure.js";
import { hotelTodayUtc } from "../../lib/stay-dates.js";

export async function completeCheckInToS7(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  clientVersion: number | undefined,
  keyCount: number | undefined,
  registrationConfirmed: boolean | undefined,
  /** Per-room key issuance (2026-08-11, operator request): the rooms whose key was actually
   *  handed over — stamped on the KEYS trace so the hotel can track each key, not just the
   *  count. Optional; count-only callers behave exactly as before. */
  issuedKeyRoomIds?: string[],
  /** Who is checking in and, for the FOM, why the guests go in with dates that do not fit their
   *  rows (2026-11-25) — read from the verified session, never the body's word for the level. */
  opts?: { actorLevel?: string | null; ageMismatchNote?: string | null },
) {
  if (clientVersion == null) {
    throw new ValidationError("version is required for check-in completion");
  }
  enforceRegistrationConfirmedForCheckInCompletion({ registrationConfirmed });
  enforceKeyCountIssuedForCheckInCompletion({ keyCount });

  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      folio: true,
      guestProfile: true,
      reservation: true,
      preArrivalTasks: true,
      roomAssignments: {
        include: { room: { include: { deficientConditionRecords: { where: { status: "UNRESOLVED" } } } } },
        orderBy: { createdAt: "desc" },
      },
      handoffs: { where: { handoffType: { in: [HandoffType.H1, HandoffType.H2, HandoffType.H3] } }, orderBy: { createdAt: "desc" } },
    },
  });

  if (!entry) throw new NotFoundError("Entry");
  enforceEntryAtS6ForCheckInCompletionToS7({ currentStage: entry.currentStage });
  enforceEntryActiveForStageTransition({ status: entry.status });
  // Not before the booked check-in day (2026-09-18) — the same rule as Arrival → Check-in, held
  // here too because this is the act that occupies the room and opens the folio.
  enforceArrivalNotBeforeBookedCheckIn({ hotelToday: hotelTodayUtc(), checkIn: entry.reservation?.frozenCheckInDate ?? entry.checkInDate });
  if (clientVersion !== entry.version) {
    throw new OptimisticLockError();
  }

  // Verified AT THIS STAY (2026-09-18): the profile's stamp outlives the stay, so a returning
  // guest used to pass on their previous check-in's verification.
  // A guest who will not give their ID (2026-12-01): the GM's or an admin's word lets check-in go
  // on without the two ID gates; the details are filled in later, and check-out waits for them.
  const withoutId = await checkInWithoutIdApproved(prisma, entryId);
  if (!withoutId) {
    const stayVerification = await findEntryIdentityVerification(prisma, { entryId, guestProfileId: entry.guestProfileId });
    enforceIdentityVerifiedBeforeCheckInCompletion({ identityVerifiedAt: stayVerification?.verifiedAt ?? null });

    // Guest-detail coverage (2026-08-11, operator ruling — wires p15): every party member's
    // details — a typed document number or a stored ID photo — must be on file before check-in.
    // Details captured at S5 carry forward (the rows are per-entry); VIP bookings are exempt.
    const detailsCoverage = await guestDetailsCoverageForEntry(prisma, entryId);
    if (!detailsCoverage.vipExempt) {
      enforceGuestDetailsCapturedForCheckIn({ missing: detailsCoverage.missing });
    }
  }
  // Each date of birth fits its row (2026-11-25): a guest filed on another guest's row is put
  // right before they are checked in, or the FOM checks them in as they are and says why.
  const ageMismatches = (await findAgeMismatches(prisma, entryId)).filter((m) => m.blocks);
  enforceGuestAgesFitRowsForCheckIn({ mismatches: ageMismatches, acceptedNote: opts?.ageMismatchNote, actorLevel: opts?.actorLevel });

  enforceFolioProvisionalBeforeCheckInCompletion({ folio: entry.folio });
  enforceAdvancePaymentReconciledBeforeCheckInCompletion({
    advancePaymentReconciliationComplete: !!entry.folio?.advancePaymentReconciliationComplete,
  });
  // The bill goes live here, and every figure on it must then be real money (2026-11-05).
  if (entry.folio) await enforceNoRefundWaiting(prisma, entry.folio.id);
  // The rest of the bill, promised at check-in (2026-10-29): paid, or the FOM's word on later.
  const balance = await readCheckInPayment(prisma, entryId);
  enforceCheckInBalancePaidOrDeferred({
    promisedAtCheckIn: balance.promisedAtCheckIn,
    stillToPay: balance.stillToPay ?? 0,
    deferralApproved: !!balance.approved,
    stillToPayWords: nuWords(balance.stillToPay ?? 0),
  });

  // Batching rule: whenever the entry has multiple distinct room assignments, check in all
  // of them together. Historically this was keyed on groupBillingMode === "GROUP_MASTER",
  // but that misses legitimate multi-room bookings below the group threshold (e.g. 2 rooms
  // for 4 guests never hits GROUP_MASTER but still needs both rooms checked in). Dedup by
  // roomId so an entry with a room-change history doesn't double-process the same room.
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
  const assignmentsToCheckIn =
    distinctAssignments.length > 1 ? distinctAssignments : entry.roomAssignments.slice(0, 1);
  const assignment = assignmentsToCheckIn[0];
  enforceRoomAssignmentPresentForCheckInCompletion({ assignment });

  // Key issuance at check-in covers only rooms occupied on the ARRIVAL night (2026-08-14,
  // operator ruling): a room a per-night split moves the guest into later gets its key at S7
  // on the move day — after the vacated room's key is returned (room-key-service hard gate).
  if (issuedKeyRoomIds && issuedKeyRoomIds.length > 0) {
    const dayOne = dayOneRoomIds(entry.roomAssignments, entry.checkInDate);
    const future = issuedKeyRoomIds.filter((id) => !dayOne.has(id));
    if (future.length > 0) {
      const names = future
        .map((id) => entry.roomAssignments.find((a) => a.roomId === id)?.room.roomNumber ?? id)
        .join(", ");
      throw new ValidationError(
        `Room ${names} isn't occupied on the arrival night — its key is issued on the move day (Stay step), after the previous room's key is returned`,
      );
    }
  }

  const room = assignment.room;
  // Every room being checked in must be physically ready. Fail-fast if any room isn't —
  // the operator has to make them all ready before batched check-in (otherwise we'd have
  // partial success with confusing state).
  for (const a of assignmentsToCheckIn) {
    enforceRoomPhysicalReadyForS6CheckInCompletion({ physicalState: a.room.physicalState, roomNumber: a.room.roomNumber });
  }

  const h1 = entry.handoffs.find((h) => h.handoffType === HandoffType.H1);
  enforceH1EligibleForS6CheckInCompletion({ walkInCompressed: entry.walkInCompressed, h1 });
  const isWalkIn = entry.walkInCompressed === true || !h1;

  // Loophole 5 fix: per-room H2/H3 rejection check. For group entries with multiple rooms,
  // the reject-check must consider EACH room's own H2/H3 handoff — not just the latest at
  // the entry level. Rejection on room A shouldn't block check-in of rooms B and C if their
  // handoffs are fine, and rejection on any one room should still block that room. We
  // enforce per-room; if ANY room has a rejected H2/H3, the whole batch fails (safer than
  // silently proceeding with the un-rejected rooms).
  const perRoomHandoffs = new Map<
    string,
    { h2?: (typeof entry.handoffs)[number]; h3?: (typeof entry.handoffs)[number] }
  >();
  for (const h of entry.handoffs) {
    if (h.stageContext !== Stage.S6) continue;
    // Prefer the new FK; fall back to matching by roomNumber in checklistContent so legacy
    // rows created before the migration still work.
    const contentRoomNumber = readHandoffChecklistContent(h.checklistContent).roomNumber;
    const roomKey = h.roomAssignmentId ?? (contentRoomNumber ? `by-room-number:${contentRoomNumber}` : null);
    if (!roomKey) continue;
    const entryForRoom = perRoomHandoffs.get(roomKey) ?? {};
    if (h.handoffType === HandoffType.H2) entryForRoom.h2 = h;
    if (h.handoffType === HandoffType.H3) entryForRoom.h3 = h;
    perRoomHandoffs.set(roomKey, entryForRoom);
  }
  for (const [, { h2, h3 }] of perRoomHandoffs) {
    enforceH2H3NotRejectedAtS6CheckIn({ h2State: h2?.state, h3State: h3?.state });
  }

  const activeDef = room.deficientConditionRecords[0];
  const deficientNote =
    activeDef != null ? `${activeDef.category}: ${activeDef.description} (resolve by ${activeDef.resolutionDeadline.toISOString()})` : null;

  const now = new Date();
  const s6Dwell = await prisma.stageDwellRecord.findFirst({
    where: { entryId, stage: Stage.S6, exitedAt: null },
    orderBy: { enteredAt: "desc" },
  });

  const vipTier = entry.guestProfile?.vipTier?.trim();
  const ackWindows = (await requireActiveConfigValue<Record<string, number> | undefined>(prisma, "acknowledgement.windowPerType")) ?? {};
  const h2WindowSeconds = ackWindows.h2 ?? ackWindows.H2 ?? ackWindows.handoffH2 ?? null;
  const h3WindowSeconds = ackWindows.h3 ?? ackWindows.H3 ?? ackWindows.handoffH3 ?? null;
  if (h2WindowSeconds == null || h3WindowSeconds == null) {
    throw new MissingConfigurationError("acknowledgement.windowPerType");
  }

  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    if (isWalkIn) {
      // Walk-in compressed path: seed tasks if missing, waive time-dependent ones, record no-H1 path and S5 auto-fulfilment.
      await preArrivalService.initialiseTasks(tx as any, entryId, actorId);

      const tasks = await tx.preArrivalTask.findMany({ where: { entryId } });
      const waiveTypes = new Set([
        "PRE_ARRIVAL_COMMUNICATION",
        "BED_CONFIGURATION_CHANGE",
        "SPECIAL_REQUEST_FULFILMENT",
        "LATE_ARRIVAL_MEAL_COORDINATION",
        "SITE_VISIT",
      ]);

      for (const t of tasks) {
        if (t.status !== "PENDING") continue;
        if (waiveTypes.has(t.taskType as any)) {
          await tx.preArrivalTask.update({
            where: { id: t.id },
            data: { status: "WAIVED", waivedReason: "WALK_IN_COMPRESSED", waivedBy: actorId },
          });
        }
        if ((t.taskType as any) === "UNIT_READINESS_VERIFICATION") {
          await tx.preArrivalTask.update({
            where: { id: t.id },
            data: { status: "COMPLETE", completedAt: now, completedBy: actorId },
          });
        }
      }

      await tx.traceEvent.create({
        data: {
          eventType: "WALK_IN.NO_H1_PATH",
          actorId,
          actorLevel: "L1",
          entityType: "Entry",
          entityId: entryId,
          operation: "INFO",
          timestamp: now,
          stageContext: Stage.S6,
          inquiryId: entry.inquiryId,
          entryId,
          payload: { entryId, reason: "WALK_IN_COMPRESSED" },
          createdBy: actorId,
        },
      });
      await tx.traceEvent.create({
        data: {
          eventType: "WALK_IN.S5_AUTO_FULFILLED",
          actorId,
          actorLevel: "L1",
          entityType: "Entry",
          entityId: entryId,
          operation: "TRANSITION",
          timestamp: now,
          stageContext: Stage.S6,
          inquiryId: entry.inquiryId,
          entryId,
          payload: { entryId, waivedReason: "WALK_IN_COMPRESSED" },
          createdBy: actorId,
        },
      });
    }

    if (vipTier) {
      const vipRow = await tx.vIPArrivalNotificationEvent.findFirst({ where: { entryId } });
      enforceVipArrivalNotificationRecordedForCheckInCompletion({ vipTier, hasVipArrivalNotification: !!vipRow });
    }

    // Create one H2 (housekeeping) and one H3 (F&B) per room being checked in. Dedup
    // primarily via the new `roomAssignmentId` FK; fall back to matching by roomNumber in
    // checklistContent so pre-migration rows keep working. Non-group entries have a
    // single-item assignmentsToCheckIn list so this collapses to the historical behaviour.
    const existingH2s = await tx.handoffRecord.findMany({
      where: { entryId, handoffType: HandoffType.H2, stageContext: Stage.S6 },
      orderBy: { createdAt: "desc" },
    });
    const existingH3s = await tx.handoffRecord.findMany({
      where: { entryId, handoffType: HandoffType.H3, stageContext: Stage.S6 },
      orderBy: { createdAt: "desc" },
    });
    const matchesAssignment = (
      h: (typeof existingH2s)[number],
      a: (typeof assignmentsToCheckIn)[number],
    ): boolean => {
      if (h.roomAssignmentId === a.id) return true;
      const contentRoomNumber = readHandoffChecklistContent(h.checklistContent).roomNumber;
      return h.roomAssignmentId == null && contentRoomNumber === a.room.roomNumber;
    };

    for (const a of assignmentsToCheckIn) {
      const perRoomDeficient = a.room.deficientConditionRecords[0];
      const perRoomDeficientNote =
        perRoomDeficient != null
          ? `${perRoomDeficient.category}: ${perRoomDeficient.description} (resolve by ${perRoomDeficient.resolutionDeadline.toISOString()})`
          : null;

      const alreadyH2 = existingH2s.some((h) => matchesAssignment(h, a));
      if (!alreadyH2) {
        const slaDeadlineAt = new Date(now.getTime() + Number(h2WindowSeconds) * 1000);
        const h2Id = await allocateReadableId(tx, "HANDOFF" as const, now);
        await tx.handoffRecord.create({
          data: {
            id: h2Id,
            entryId,
            roomAssignmentId: a.id,
            handoffType: HandoffType.H2,
            state: HandoffState.CREATED,
            fromRole: "FRONT_DESK",
            fromActorId: actorId,
            toRole: "HOUSEKEEPING",
            checklistContent: {
              roomNumber: a.room.roomNumber,
              guestProfileId: entry.guestProfileId,
              expectedStayNights: Math.max(
                1,
                Math.ceil(
                  ((entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate ?? now).getTime() -
                    (entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? now).getTime()) /
                    86400000,
                ),
              ),
            },
            deficientConditionStatus: perRoomDeficientNote,
            createdBy: actorId,
            stageContext: Stage.S6,
            slaDeadlineAt,
          },
        });
      }

      const alreadyH3 = existingH3s.some((h) => matchesAssignment(h, a));
      if (!alreadyH3) {
        const slaDeadlineAt = new Date(now.getTime() + Number(h3WindowSeconds) * 1000);
        const h3Id = await allocateReadableId(tx, "HANDOFF" as const, now);
        await tx.handoffRecord.create({
          data: {
            id: h3Id,
            entryId,
            roomAssignmentId: a.id,
            handoffType: HandoffType.H3,
            state: HandoffState.CREATED,
            fromRole: "FRONT_DESK",
            fromActorId: actorId,
            toRole: "F_AND_B",
            checklistContent: {
              guestProfileId: entry.guestProfileId,
              roomNumber: a.room.roomNumber,
              guestCount: entry.reservation?.frozenGuestCount ?? entry.guestCount ?? 1,
              mealPlan: "per reservation inclusions",
              dietaryRequirements: (entry.guestProfile?.preferences as any)?.dietaryRequirements ?? null,
              packageInclusions: (entry.reservation?.frozenInclusions as any) ?? {},
              stayDuration: {
                checkInDate: (entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? now).toISOString(),
                checkOutDate: (entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate ?? now).toISOString(),
              },
              cuisinePreferences: (entry.guestProfile?.preferences as any)?.cuisinePreferences ?? null,
            },
            createdBy: actorId,
            stageContext: Stage.S6,
            slaDeadlineAt,
          },
        });
      }
    }

    await folioService.convertToLive(tx, entryId, entry.folio!.id, actorId);

    if (h1 && h1.state === HandoffState.FULFILLED) {
      await tx.handoffRecord.update({
        where: { id: h1.id },
        data: { state: HandoffState.CLOSED, closedAt: now },
      });
      await tx.traceEvent.create({
        data: {
          eventType: "HANDOFF.H1_CLOSED",
          actorId,
          actorLevel: "L1",
          entityType: "HandoffRecord",
          entityId: h1.id,
          operation: "TRANSITION",
          timestamp: now,
          stageContext: Stage.S6,
          inquiryId: entry.inquiryId,
          entryId,
          payload: { handoffId: h1.id, entryId },
          createdBy: actorId,
        },
      });
    }

    // Every room being checked in becomes OCCUPIED. For non-group entries there's only one
    // assignment in the list; for groups this fires per room.
    //
    // The room's PRIOR flag is deliberately not a condition (PMS-236). It used to require
    // CONFIRMED, then CONFIRMED-or-COMMITTED_HELD (2026-08-07, for a payment-pending or
    // credit-covered booking that legitimately arrives still "Held"). But since a hold no
    // longer pins the flag of a room that was occupied by someone else when the hold was
    // placed, a perfectly valid booking can reach its own check-in with the room reading FREE
    // or DEPARTED_CLEAN — and skipping it there would leave the room un-OCCUPIED and block
    // this guest's own checkout later, moving the bug rather than fixing it.
    //
    // Nothing is lost by dropping the condition: the room is this booking's own assignment,
    // and the physical-ready guard above has already rejected a room housekeeping isn't done
    // with. Only an already-OCCUPIED room is skipped, which keeps a repeat check-in idempotent.
    for (const a of assignmentsToCheckIn) {
      const fromState = a.room.currentClaimState;
      if (fromState === InventoryClaimState.OCCUPIED) continue;
      await tx.room.update({
        where: { id: a.room.id },
        data: { currentClaimState: InventoryClaimState.OCCUPIED, updatedAt: now },
      });
      await tx.roomClaimStateEvent.create({
        data: {
          roomId: a.room.id,
          entryId,
          fromState,
          toState: InventoryClaimState.OCCUPIED,
          actorId,
          reason: "CHECK_IN",
          effectiveFrom: now,
        },
      });
    }

    if (s6Dwell) {
      const dwellMs = now.getTime() - s6Dwell.enteredAt.getTime();
      const dwellSeconds = Math.max(0, Math.floor(dwellMs / 1000));
      await tx.stageDwellRecord.update({
        where: { id: s6Dwell.id },
        data: { exitedAt: now, dwellSeconds },
      });
    }
    await tx.stageDwellRecord.create({
      data: { entryId, stage: Stage.S7, enteredAt: now },
    });

    await tx.entry.update({
      where: { id: entryId },
      data: {
        currentStage: Stage.S7,
        version: { increment: 1 },
        keysIssuedAt: now,
        keysIssuedCount: keyCount,
        keysIssuedBy: actorId,
        registrationCompletedAt: now,
        registrationCompletedBy: actorId,
        updatedAt: now,
      },
    });

    // Durable per-room key stamps (2026-08-14): the rooms whose key actually went over the
    // desk at check-in. Only the day-one rows — a future room's row stays unstamped so the
    // S7 swap (return old → issue new) starts from the truth. Trace-only before this.
    // Per-row updates — the db.ts guard forbids roomAssignment.updateMany wholesale.
    if (issuedKeyRoomIds && issuedKeyRoomIds.length > 0) {
      const issuedSet = new Set(issuedKeyRoomIds);
      const rowsToStamp = entry.roomAssignments.filter(
        (a) =>
          issuedSet.has(a.roomId) &&
          !a.keyIssuedAt &&
          (!entry.checkInDate || !a.startDate || a.startDate <= entry.checkInDate),
      );
      for (const a of rowsToStamp) {
        await tx.roomAssignment.update({
          where: { id: a.id },
          data: { keyIssuedAt: now, keyIssuedBy: actorId },
        });
      }
    }

    if (!vipTier) {
      await tx.traceEvent.create({
        data: {
          eventType: "CHECK_IN.ESCORT_COMPLETE",
          actorId,
          actorLevel: "L1",
          entityType: "Entry",
          entityId: entryId,
          operation: "ALERT",
          timestamp: now,
          stageContext: Stage.S6,
          inquiryId: entry.inquiryId,
          entryId,
          payload: { entryId, roomNumber: room.roomNumber, note: "non_VIP_arrival escort" },
          createdBy: actorId,
        },
      });
    }

    await tx.traceEvent.create({
      data: {
        eventType: "CHECK_IN.KEYS_ISSUED",
        actorId,
        actorLevel: "L1",
        entityType: "Entry",
        entityId: entryId,
        operation: "ALERT",
        timestamp: now,
        stageContext: Stage.S6,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { entryId, keyCount, issuedKeyRoomIds: issuedKeyRoomIds ?? null, afterIdentityVerified: true },
        createdBy: actorId,
      },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "CHECK_IN_COMPLETE",
        actorId,
        actorLevel: "L1",
        entityType: "Entry",
        entityId: entryId,
        operation: "TRANSITION",
        timestamp: now,
        stageContext: Stage.S6,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { entryId, toStage: "S7", keyCount, afterKeysIssued: true },
        createdBy: actorId,
      },
    });
  });

  // Register W25 acceptance timers (best-effort) for latest H2/H3 created during this check-in.
  const engine = await getTimerEngine();
  const created = await prisma.handoffRecord.findMany({
    where: { entryId, stageContext: Stage.S6, handoffType: { in: [HandoffType.H2, HandoffType.H3] } },
    orderBy: { createdAt: "desc" },
    take: 2,
  });
  for (const h of created) {
    if (!h.slaDeadlineAt) continue;
    const existingTimer = await prisma.timerRecord.findFirst({
      where: { entityType: "HandoffRecord", entityId: h.id, timerCode: "H2_H3_ACCEPTANCE_W25", status: "SCHEDULED" },
    });
    if (existingTimer) continue;
    const jobId = await engine.schedule("H2_H3_ACCEPTANCE_W25", { handoffId: h.id }, { startAfter: h.slaDeadlineAt });
    await prisma.timerRecord.create({
      data: {
        entryId,
        entityType: "HandoffRecord",
        entityId: h.id,
        timerType: "H2_H3_ACCEPTANCE_W25",
        timerCode: "H2_H3_ACCEPTANCE_W25",
        stageContext: Stage.S6,
        firesAt: h.slaDeadlineAt,
        dueAt: h.slaDeadlineAt,
        status: "SCHEDULED",
        payload: { handoffId: h.id, entryId },
        pgBossJobId: jobId,
        createdBy: "SYSTEM",
      },
    });
  }

  try {
    await scheduleS7StageDwellWarningMonitor(prisma, entryId, actorId);
  } catch {
    // Best-effort dwell monitor scheduling.
  }

  // The guest is now checked in — the pre-arrival countdown (W4) and the no-show cutoff (W5)
  // are moot (no-show is impossible once arrived). Cancel any still-scheduled ones so they stop
  // lingering as "overdue" through S7–S9. Best-effort; never blocks the completed check-in.
  try {
    await cancelEntryTimersByCode(prisma, {
      entryId,
      timerCodes: ["PRE_ARRIVAL_COUNTDOWN_W4", "NO_SHOW_CUTOFF_W5"],
      cancelledBy: actorId,
      cancelledReason: "Guest checked in (S6→S7) — pre-arrival / no-show timers no longer apply",
    });
  } catch {
    // Best-effort timer cleanup.
  }

  // A request to pay later that nobody answered is moot once the guest is in.
  await closeMootCheckInPaymentRequests(prisma, entryId, "CHECKED_IN").catch(() => {});
  await closeMootIdWaivers(prisma, entryId, "CHECK_IN", "The guests were checked in").catch(() => {});

  // The FOM's words for dates that do not fit, kept once the guests are in (2026-11-25).
  if (ageMismatches.length) {
    await prisma.traceEvent.create({
      data: {
        eventType: "CHECK_IN.AGE_MISMATCH_ACCEPTED",
        actorId,
        actorLevel: (opts?.actorLevel as any) ?? "L2",
        entityType: "Entry",
        entityId: entryId,
        operation: "UPDATE",
        timestamp: new Date(),
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { entryId, note: opts?.ageMismatchNote?.trim() ?? null, rows: ageMismatches },
        createdBy: actorId,
      },
    });
  }

  // Tonight on the bill at once (2026-10-29) — the hotel's run later finds it there and posts nothing more.
  const checkedInBy = await prisma.staffUser.findUnique({ where: { id: actorId }, select: { actorLevel: true } }).catch(() => null);
  const { postTonightAtCheckIn } = await import("../application/s7-night-audit-service.js");
  await postTonightAtCheckIn(prisma, { entryId, actorId, actorLevel: checkedInBy?.actorLevel ?? undefined });

  return prisma.entry.findUniqueOrThrow({
    where: { id: entryId },
    include: { folio: true, guestProfile: true, handoffs: { orderBy: { createdAt: "desc" } } },
  });
}
