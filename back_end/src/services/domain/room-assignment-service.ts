import { moveBookingToRoomHandedOut } from "./quiet-rooms-service.js";
import type { PrismaClient } from "@prisma/client";
import { RoomPhysicalState, Stage } from "@prisma/client";
import { NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { requireDeficientRoomAcknowledgement } from "../../policies/19-deficient-condition/p48-deficient-room-assignment-decision.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { allocateReadableId } from "../../lib/readable-id.js";
import { hydrateRoomAssignmentComposition } from "../../lib/hydrate-room-assignment-composition.js";
import {
  enforceArrivalDatePresentForRoomAssignment,
  enforceCommittedHoldPresentForRoomAssignment,
  enforceNoExistingRoomAssignmentOnS5Path,
  enforceRoomAssignmentEntryStage,
  enforceRoomPhysicallyAssignableForS5,
  enforceRoomTypeMatchesHoldForAssignment,
} from "../../policies/01-availability/p01-s5-room-assignment-eligibility-gates.js";
import { applyBedPlanToAssignedRooms } from "./entry-bed-plan-service.js";
import { findRoomBookingConflicts } from "../../lib/room-booking-conflicts.js";
import { dayWord } from "../../lib/plain-words.js";

/** "14 Dec" for one night, "9 Dec to 13 Dec" for several — [start, end) with end the morning after. */
function nightsWord(start: Date, end: Date): string {
  const last = new Date(end.getTime() - 86_400_000);
  return last.getTime() <= start.getTime() ? dayWord(start) : `${dayWord(start)} to ${dayWord(last)}`;
}

/**
 * A room is never handed out over another booking's nights (2026-12-06, the hotel's ENT-20261202-0004:
 * Arrival handed Room 301 out for the whole stay while ENT-20261125-0003 held 301 on its last night, and
 * the chart drew two bookings in 301 with nothing said). Read with the search's and the block step's own
 * finder; a plan still at Negotiation does not count, as it does not for the overbooking check.
 */
async function enforceRoomFreeForHandOut(
  prisma: PrismaClient,
  input: { entryId: string; roomId: string; roomNumber: string; startDate: Date; endDate: Date },
) {
  const clash = (
    await findRoomBookingConflicts(prisma, { roomIds: [input.roomId], checkIn: input.startDate, checkOut: input.endDate, excludeEntryId: input.entryId })
  ).filter((c) => !(c.source === "HOLD" && c.holdKind === "SPECULATIVE"));
  if (!clash.length) return;
  const c = clash[0];
  const from = c.startDate.getTime() > input.startDate.getTime() ? c.startDate : input.startDate;
  const to = c.endDate.getTime() < input.endDate.getTime() ? c.endDate : input.endDate;
  throw new PolicyGateBlockedError(
    "ROOM_HELD_BY_ANOTHER_BOOKING",
    `Room ${input.roomNumber} is ${c.guestName ? `${c.guestName}'s` : "another booking's"} (${c.entryId}) on ${nightsWord(from, to)} — it cannot be handed out to this booking for those nights. Move one of the two bookings on the rooms chart first`,
  );
}

export type DeficientAck = {
  acknowledgementActorId: string;
  acknowledgementAt: string;
  decisionTaken: string;
};

export async function assignRoom(
  prisma: PrismaClient,
  entryId: string,
  roomId: string,
  actorId: string,
  notes: string | undefined,
  deficientAcknowledgement: DeficientAck | undefined,
  opts?: {
    reEntryToS1?: boolean;
    /**
     * Optional inclusive start / exclusive end of the assignment. Populated when the
     * caller knows the assignment applies to a specific date range (e.g., driven from a
     * per-night sealed AvailabilityConfiguration). NULL both = whole-stay assignment
     * (legacy behavior preserved).
     */
    startDate?: Date;
    endDate?: Date;
    actorLevel?: "L1" | "L2" | "L3" | "L4";
  },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: { reservation: true, committedHold: true },
  });

  if (!entry) throw new NotFoundError("Entry");
  enforceRoomAssignmentEntryStage({ currentStage: entry.currentStage, reEntryToS1: opts?.reEntryToS1 });

  if (entry.currentStage === Stage.S5) {
    const existing = await prisma.roomAssignment.findFirst({ where: { entryId } });
    enforceNoExistingRoomAssignmentOnS5Path({ currentStage: entry.currentStage, hasExistingAssignment: !!existing });
  }

  const hold = entry.committedHold;
  enforceCommittedHoldPresentForRoomAssignment({ hold });
  const holdRecord = hold!;

  const room = await prisma.room.findUnique({
    where: { id: roomId },
    include: { deficientConditionRecords: { where: { status: "UNRESOLVED" } } },
  });

  if (!room) throw new NotFoundError("Room");

  enforceRoomTypeMatchesHoldForAssignment({ roomRoomTypeId: room.roomTypeId, holdRoomTypeId: holdRecord.roomTypeId });

  const arrival =
    entry.reservation?.frozenCheckInDate ??
    entry.checkInDate ??
    (opts?.reEntryToS1 === true ? new Date() : null);
  enforceArrivalDatePresentForRoomAssignment({ arrival });
  const arrivalDate = arrival!;

  enforceRoomPhysicallyAssignableForS5({
    physicalState: room.physicalState,
    expectedReadyAt: room.expectedReadyAt,
    arrival: arrivalDate,
  });

  const activeDef = room.deficientConditionRecords[0];
  const isDeficient = !!activeDef;

  // Refused here rather than after the room has moved below.
  if (isDeficient) requireDeficientRoomAcknowledgement(deficientAcknowledgement);
  else if (deficientAcknowledgement) throw new ValidationError("This room has no fault reported — there is nothing to acknowledge");

  if (entry.currentStage === Stage.S5) {
    // A booking whose plan changes room during the stay is handed out night by night (2026-12-06): one
    // room for the whole stay dropped the other room's nights — ENT-20261202-0004 was planned in 301,
    // then 201 on its last night, and was handed 301 to the end, over another booking's night.
    const plan = await sealedPlanRanges(prisma, entryId);
    const planRooms = [...new Set(plan.map((r) => r.roomId))];
    if (planRooms.length > 1 && !opts?.startDate) {
      const numbers = new Map(
        (await prisma.room.findMany({ where: { id: { in: planRooms } }, select: { id: true, roomNumber: true } })).map((r) => [r.id, r.roomNumber] as const),
      );
      const words = [...plan]
        .sort((a, b) => a.startDate.getTime() - b.startDate.getTime())
        .map((r) => `Room ${numbers.get(r.roomId) ?? "?"} on ${nightsWord(r.startDate, r.endDate)}`)
        .join(", ");
      throw new PolicyGateBlockedError(
        "HAND_OUT_BY_NIGHT",
        `This booking changes room during the stay — ${words}. Hand the rooms out night by night with Assign the rooms, so each room keeps its own nights`,
      );
    }
    if (opts?.reEntryToS1 !== true) {
      const stayEnd = entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate ?? null;
      if (stayEnd) {
        await enforceRoomFreeForHandOut(prisma, {
          entryId,
          roomId,
          roomNumber: room.roomNumber,
          startDate: opts?.startDate ?? arrivalDate,
          endDate: opts?.endDate ?? stayEnd,
        });
      }
    }
  }

  // A room other than the one the booking holds: the booking's records move to it first, so the
  // row below freezes the guests and the figures they were priced at.
  if (entry.currentStage === Stage.S5) {
    await moveBookingToRoomHandedOut(prisma, { actorId, actorLevel: opts?.actorLevel ?? "L1" }, entryId, roomId);
  }

  // Hydrate per-room composition from the accepted quotation (Phase C, 2026-07-27).
  // Returns null when no accepted quotation exists or the room wasn't in the composition —
  // in that case the assignment is created without composition fields (legacy path).
  const compositionFields = await hydrateRoomAssignmentComposition(prisma, entryId, roomId);

  if (isDeficient) {
    const { acknowledgementAt } = requireDeficientRoomAcknowledgement(deficientAcknowledgement);
    const acknowledgementActorId = deficientAcknowledgement!.acknowledgementActorId;
    const roomAssignmentId = await allocateReadableId(prisma, "ROOM_ASSIGNMENT" as const);
    const created = await prisma.roomAssignment.create({
      data: {
        id: roomAssignmentId,
        entryId,
        roomId,
        assignedBy: actorId,
        deficientAtAssignment: true,
        deficientConditionRecordId: activeDef.id,
        acknowledgementActorId,
        acknowledgementAt,
        notes,
        ...(opts?.startDate ? { startDate: opts.startDate } : {}),
        ...(opts?.endDate ? { endDate: opts.endDate } : {}),
        ...(compositionFields ?? {}),
      },
    });
    await maybeRegisterRoomReadinessSla(prisma, entryId, roomId, actorId, room.physicalState);
    return created;
  }

  if (deficientAcknowledgement) {
    throw new ValidationError("This room has no fault reported — there is nothing to acknowledge");
  }

  const roomAssignmentId = await allocateReadableId(prisma, "ROOM_ASSIGNMENT" as const);
  const created = await prisma.roomAssignment.create({
    data: {
      id: roomAssignmentId,
      entryId,
      roomId,
      assignedBy: actorId,
      deficientAtAssignment: false,
      notes,
      ...(opts?.startDate ? { startDate: opts.startDate } : {}),
      ...(opts?.endDate ? { endDate: opts.endDate } : {}),
      ...(compositionFields ?? {}),
    },
  });
  if (entry.currentStage === Stage.S5) {
    await maybeRegisterRoomReadinessSla(prisma, entryId, roomId, actorId, room.physicalState);
  }
  // The room is the booking's now, so make it up as the stay planned (2026-10-06). Quiet and
  // best-effort: a bed that cannot be set is a difference the desk reads on the rooms table.
  await applyBedPlanToAssignedRooms(entryId, actorId, prisma);
  return created;
}

/** History's line for rooms the desk handed out (2026-11-03: nothing recorded it before). */
export async function traceRoomsHandedOut(
  prisma: PrismaClient,
  entryId: string,
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
  roomIds: string[],
) {
  const entry = await prisma.entry.findUnique({ where: { id: entryId }, select: { inquiryId: true, currentStage: true } });
  const rows = await prisma.roomAssignment.findMany({
    where: { entryId, roomId: { in: roomIds } },
    select: { roomId: true, frozenTotal: true, room: { select: { roomNumber: true } } },
  });
  await prisma.traceEvent.create({
    data: {
      eventType: "ROOM_ASSIGNMENT.HANDED_OUT",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "Entry",
      entityId: entryId,
      operation: "CREATE",
      timestamp: new Date(),
      stageContext: entry?.currentStage ?? null,
      inquiryId: entry?.inquiryId ?? null,
      entryId,
      payload: { rooms: rows.map((r) => ({ roomId: r.roomId, roomNumber: r.room.roomNumber, frozenTotal: r.frozenTotal?.toString() ?? null })) },
    },
  });
}

/**
 * Bulk-assign rooms for an entry driven from a sealed per-night AvailabilityConfiguration.
 *
 * Reads `entry.availabilityConfigs[latest sealed].optionSelected.perNight`, folds
 * consecutive nights of the same room into contiguous date ranges, then creates one
 * RoomAssignment row per (roomId, contiguous-range) with startDate + endDate populated.
 *
 * When there's no per-night breakdown (whole-stay or single-room seals), does nothing —
 * caller should fall back to the single-room `assignRoom` path.
 *
 * Returns the assignments created (empty array if the config wasn't per-night).
 */
export async function assignRoomsFromSealedPerNight(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
): Promise<Array<{ id: string; roomId: string; startDate: Date; endDate: Date }>> {
  const rangesToCreate = await sealedPlanRanges(prisma, entryId);
  if (!rangesToCreate.length) return [];
  // No room handed out over another booking's nights (2026-12-06) — the rows this booking already has
  // are its own and never count against it.
  const numbers = new Map(
    (await prisma.room.findMany({ where: { id: { in: [...new Set(rangesToCreate.map((r) => r.roomId))] } }, select: { id: true, roomNumber: true } })).map(
      (r) => [r.id, r.roomNumber] as const,
    ),
  );
  for (const r of rangesToCreate) {
    await enforceRoomFreeForHandOut(prisma, { entryId, roomId: r.roomId, roomNumber: numbers.get(r.roomId) ?? "?", startDate: r.startDate, endDate: r.endDate });
  }

  const created: Array<{ id: string; roomId: string; startDate: Date; endDate: Date }> = [];
  for (const r of rangesToCreate) {
    // Skip when an assignment for this (entryId, roomId, startDate) already exists so the
    // helper is idempotent on retry.
    const existing = await prisma.roomAssignment.findFirst({
      where: { entryId, roomId: r.roomId, startDate: r.startDate },
    });
    if (existing) {
      created.push({ id: existing.id, roomId: r.roomId, startDate: r.startDate, endDate: r.endDate });
      continue;
    }
    const id = await allocateReadableId(prisma, "ROOM_ASSIGNMENT" as const);
    // Hydrate composition from the accepted quotation (Phase C). One hydration call per
    // room in the loop is fine — the accepted quotation lookup is small + the loop typically
    // runs 1–5 iterations for a real booking.
    const compositionFields = await hydrateRoomAssignmentComposition(prisma, entryId, r.roomId);
    const row = await prisma.roomAssignment.create({
      data: {
        id,
        entryId,
        roomId: r.roomId,
        assignedBy: actorId,
        deficientAtAssignment: false,
        startDate: r.startDate,
        endDate: r.endDate,
        notes: "auto-created from sealed per-night configuration",
        ...(compositionFields ?? {}),
      },
    });
    created.push({ id: row.id, roomId: row.roomId, startDate: r.startDate, endDate: r.endDate });
  }
  if (created.length) await applyBedPlanToAssignedRooms(entryId, actorId, prisma);
  return created;
}

async function maybeRegisterRoomReadinessSla(
  prisma: PrismaClient,
  entryId: string,
  roomId: string,
  actorId: string,
  physicalState: RoomPhysicalState,
) {
  const isReady = physicalState === RoomPhysicalState.AVAILABLE_CLEAN || physicalState === RoomPhysicalState.AVAILABLE_INSPECTED;
  if (isReady) return;

  const now = new Date();
  const windowMinutes =
    (await requireActiveConfigValue<number | null>(prisma, "housekeeping.sla.readinessWindowMinutes", { now }).catch(() => null)) ??
    (await requireActiveConfigValue<number>(prisma, "housekeeping.sla.windowMinutes", { now }));
  const firesAt = new Date(now.getTime() + windowMinutes * 60_000);

  const existing = await prisma.timerRecord.findFirst({
    where: { entryId, timerCode: "ROOM_READINESS_SLA_W23", status: "SCHEDULED" },
    orderBy: { createdAt: "desc" },
  });
  if (existing) return;

  const engine = await getTimerEngine();
  const jobId = await engine.schedule("ROOM_READINESS_SLA_W23", { entryId, roomId, phase: "BREACH" }, { startAfter: firesAt });
  await prisma.timerRecord.create({
    data: {
      entryId,
      entityType: "Room",
      entityId: roomId,
      timerType: "ROOM_READINESS_SLA_W23",
      timerCode: "ROOM_READINESS_SLA_W23",
      stageContext: Stage.S5,
      firesAt,
      dueAt: firesAt,
      status: "SCHEDULED",
      payload: { entryId, roomId, phase: "BREACH", physicalState },
      pgBossJobId: jobId,
      createdBy: actorId,
    },
  });
}

/** SIG-S6 §5.1 — guest arrived at S6; cancel pending room-readiness SLA timers for this entry. */
export async function cancelScheduledRoomReadinessSlaForEntry(
  prisma: PrismaClient,
  entryId: string,
  cancelledBy: string,
  cancelledReason: string,
) {
  const timers = await prisma.timerRecord.findMany({
    where: { entryId, timerCode: "ROOM_READINESS_SLA_W23", status: "SCHEDULED" },
    select: { id: true, pgBossJobId: true },
  });
  if (timers.length === 0) return { cancelled: 0 } as const;
  const now = new Date();
  await prisma.timerRecord.updateMany({
    where: { id: { in: timers.map((t) => t.id) } },
    data: { status: "CANCELLED", cancelledAt: now, cancelledBy, cancelledReason } as any,
  });
  Promise.resolve().then(async () => {
    try {
      const engine = await getTimerEngine();
      await Promise.all(timers.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
    } catch {
      // best-effort pg-boss cancel
    }
  });
  return { cancelled: timers.length } as const;
}

/**
 * The booking's sealed plan as room ranges: each room's contiguous nights, [start, end) with end the
 * morning after (room 201 on 15 and 16 Jul, room 301 on 17 Jul → 201 [15, 17), 301 [17, 18)). Empty
 * when the plan is not night by night. Read by both hand-outs (2026-12-06).
 */
async function sealedPlanRanges(prisma: PrismaClient, entryId: string): Promise<Array<{ roomId: string; startDate: Date; endDate: Date }>> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      availabilityConfigs: {
        where: { sealedAt: { not: null } },
        orderBy: { sealedAt: "desc" },
        take: 1,
      },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  const cfg = entry.availabilityConfigs[0];
  const opt = (cfg?.optionSelected ?? null) as
    | { perNight?: Array<{ date: string; roomIds: Array<{ roomId: string; isDeficient: boolean }> }> }
    | null;
  if (!opt || !Array.isArray(opt.perNight) || opt.perNight.length === 0) return [];

  const nightsByRoom = new Map<string, string[]>();
  for (const n of opt.perNight) {
    for (const r of n.roomIds) {
      if (!nightsByRoom.has(r.roomId)) nightsByRoom.set(r.roomId, []);
      nightsByRoom.get(r.roomId)!.push(n.date);
    }
  }
  const ranges: Array<{ roomId: string; startDate: Date; endDate: Date }> = [];
  for (const [roomId, nights] of nightsByRoom) {
    const sorted = [...new Set(nights)].sort();
    let runStart = sorted[0];
    let prev = sorted[0];
    for (let i = 1; i <= sorted.length; i++) {
      const next = i < sorted.length ? sorted[i] : null;
      const prevMs = Date.UTC(Number(prev.slice(0, 4)), Number(prev.slice(5, 7)) - 1, Number(prev.slice(8, 10)));
      const expected = new Date(prevMs + 86_400_000).toISOString().slice(0, 10);
      if (next === expected) {
        prev = next;
        continue;
      }
      const [ys, ms, ds] = runStart.split("-").map(Number);
      const [ye, me, de] = prev.split("-").map(Number);
      ranges.push({ roomId, startDate: new Date(Date.UTC(ys, ms - 1, ds)), endDate: new Date(Date.UTC(ye, me - 1, de) + 86_400_000) });
      if (next) {
        runStart = next;
        prev = next;
      }
    }
  }
  return ranges;
}
