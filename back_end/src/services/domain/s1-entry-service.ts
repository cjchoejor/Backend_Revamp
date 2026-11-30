import { raiseRefundForLapsedBookingTx } from "../../lib/refund-money.js";
import type { ActorLevel, PrismaClient } from "@prisma/client";
import { EntryStatus, Prisma, Stage, StageDwellMode } from "@prisma/client";
import { NotFoundError, ValidationError, OptimisticLockError } from "../../lib/errors.js";
import { getActiveConfigEntry } from "../../lib/config-store.js";
import { getRegistryPolicy } from "../../lib/policy-registry-runtime.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { validateCapacity } from "./capacity-validation-service.js";
import { planRefusal } from "../../lib/apartment-rent.js";
import { apartmentCountRefusal, offeredApartmentSizes } from "../../lib/apartment-count.js";
import { classifyAge, loadChildPolicyBundle } from "./child-policy-service.js";
export { autoFulfilS2ToS3, progressS1ToS2 } from "../../state-machines/s1-state-machine.js";
import * as auditService from "../infrastructure/audit-service.js";
import * as notificationService from "../infrastructure/notification-service.js";
import { releaseEntryRoomsToFree } from "../../lib/room-claim-state.js";
import { enforceCustodianReassignmentAuthority } from "../../policies/02-ownership-custodian-assignment/p04-custodian-reassignment.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { resolveGroupBillingModeFromGuestCount } from "../../policies/26-group-foc-billing/p64-group-detection-at-entry-creation.js";
import {
  enforceEntryActiveForPark,
  enforceEntryNotExpiredForS1Lifecycle,
  enforceEntryParkedForUnpark,
} from "../../policies/01-availability/p01-s1-entry-status-and-stage-gates.js";
import {
  enforceEntryParkAllowedForCurrentStage,
  entryExpiryTimerAppliesAtStage,
} from "../../policies/01-availability/p01-entry-park-allowed-stages.js";
import { allocateReadableId, READABLE_ID_PREFIXES } from "../../lib/readable-id.js";
import { scheduleS1StageDwellWarningMonitor } from "../../lib/schedule-s1-dwell-warning-monitor.js";
import { armNegotiationExpiryTx, lapseNegotiationRecordsTx } from "../../lib/negotiation-expiry.js";
import { armInquiryExpiryTx, hasBeenToSetup } from "../../lib/inquiry-expiry.js";
import { ENTRY_ENDINGS } from "../../lib/entry-ending.js";
import { ROOM_BED_TYPES, bedWord, checkBedRequestAgainstRooms, loadRoomBedOptions } from "./room-bed-type-service.js";
import { endedWord, stepWord } from "../../lib/plain-words.js";

/** "5 King + 2 Twin" — the human wording every bed-request error uses. */
function describeBedTypeRequest(req: Record<string, number>): string {
  const label = (t: string) => t.charAt(0) + t.slice(1).toLowerCase();
  return Object.entries(req)
    .map(([t, n]) => `${n} ${label(t)}`)
    .join(" + ");
}

/**
 * Normalize + validate the S1 bed-setup request (2026-08-13, operator request — "sometimes
 * the guest asks for 5 King rooms and 2 Twin"). Stored on `Entry.bedTypeRequest` as a flat
 * map bedType → count; returns the clean map, or null when no preference is stated.
 *
 * Rules, all live against the registry (nothing hardcoded):
 *  - setups must be in the ROOM_BED_TYPES vocabulary, counts whole numbers;
 *  - the breakdown must not ask for more rooms than `numberOfRooms` (fewer is fine — a
 *    partial preference like "at least 2 King" is legal);
 *  - the hotel must be able to give every asked setup its own room at once, each room
 *    taking only the setups the admin console allows it (2026-09-19 — any room can take any
 *    setup unless narrowed). `checkBedRequestAgainstRooms` decides it as a matching, the same
 *    check the desk's `POST /api/lookups/bed-request-check` runs. A request the hotel cannot
 *    set up is refused at intake rather than discovered at arrival.
 */
export async function normalizeAndValidateBedTypeRequest(
  prisma: PrismaClient,
  raw: Record<string, number> | null | undefined,
  numberOfRooms: number | null | undefined,
): Promise<Record<string, number> | null> {
  if (raw == null) return null;
  const clean: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    const type = key.trim().toUpperCase();
    if (!(ROOM_BED_TYPES as readonly string[]).includes(type)) {
      throw new ValidationError(`"${key}" is not a bed setup the hotel has — it has ${ROOM_BED_TYPES.map(bedWord).join(", ")}`);
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 50) {
      throw new ValidationError(`Beds asked for: ${bedWord(type)} takes a whole number from 0 to 50`);
    }
    if (value > 0) clean[type] = (clean[type] ?? 0) + value;
  }
  if (Object.keys(clean).length === 0) return null;

  const requestedTotal = Object.values(clean).reduce((a, b) => a + b, 0);
  if (typeof numberOfRooms === "number" && numberOfRooms > 0 && requestedTotal > numberOfRooms) {
    throw new ValidationError(
      `The beds asked for (${describeBedTypeRequest(clean)}) need ${requestedTotal} rooms, but the booking asks for ${numberOfRooms} room${numberOfRooms === 1 ? "" : "s"} — ask for more rooms, or fewer beds`,
    );
  }

  // Achievability against the live registry: one setup per room, each room within its list.
  const check = checkBedRequestAgainstRooms(clean, await loadRoomBedOptions(prisma));
  if (!check.satisfiable) {
    throw new ValidationError(`The hotel cannot set up ${describeBedTypeRequest(clean)} — ${check.message}`);
  }
  return clean;
}

/**
 * How an apartment is let, as the intake may write it (2026-11-25). Only an Apartment booking has a
 * plan (another kind of stay takes it off); a stay under a week has none, being charged by the
 * night; a plan the dates cannot take is refused in words — also when only the dates moved under
 * a plan already set. Returns the value to write, or undefined to leave the stored one.
 */
function resolveApartmentPlanForIntake(input: {
  useType: string | null | undefined;
  plan: string | null | undefined;
  stored: string | null | undefined;
  checkIn: Date | null | undefined;
  checkOut: Date | null | undefined;
}): string | null | undefined {
  if (input.useType !== "APARTMENT") return input.stored ? null : undefined;
  const next = input.plan !== undefined ? (input.plan ?? null) : (input.stored ?? null);
  if (input.checkIn && input.checkOut) {
    const refusal = planRefusal(next, input.checkIn, input.checkOut);
    if (refusal) throw new ValidationError(input.plan === undefined ? `${refusal} — say again how the apartment is let` : refusal);
  }
  return input.plan !== undefined ? next : undefined;
}

/**
 * How many apartments the guest asked for (2026-11-25, operator): checked against the apartments the
 * hotel offers and the party, in words (lib/apartment-count.ts). Taken off a booking that is no longer
 * an apartment stay. Checked again when the party changes under a count already on record.
 */
async function resolveApartmentCountForIntake(
  prisma: PrismaClient,
  input: { useType: string | null | undefined; count: number | null | undefined; stored: number | null | undefined; guests: number; partyChanged: boolean },
): Promise<number | null | undefined> {
  if (input.useType !== "APARTMENT") return input.stored != null ? null : undefined;
  const next = input.count !== undefined ? input.count : (input.stored ?? null);
  if (next != null && (input.count !== undefined || input.partyChanged)) {
    const refusal = apartmentCountRefusal(next, await offeredApartmentSizes(prisma), input.guests);
    if (refusal) throw new ValidationError(refusal);
  }
  return input.count !== undefined ? (input.count ?? null) : undefined;
}

export async function createEntry(
  prisma: PrismaClient,
  actorId: string,
  actorLevel: ActorLevel,
  input: {
    inquiryId: string;
    guestProfileId?: string;
    useType: string;
    checkInDate?: string;
    checkOutDate?: string;
    guestCount?: number;
    adultCount?: number;
    childCount?: number;
    childAges?: number[];
    numberOfRooms?: number;
    bedTypeRequest?: Record<string, number> | null;
    apartmentPlan?: string | null;
    apartmentCount?: number | null;
    otaSource?: boolean;
    walkInCompressed?: boolean;
    contactPersonName?: string;
    contactPersonPhone?: string;
    contactPersonEmail?: string;
  },
) {
  if (!input.inquiryId?.trim()) throw new ValidationError("inquiryId is required");
  if (!input.useType?.trim()) throw new ValidationError("Say what kind of stay it is");
  const inquiry = await prisma.inquiry.findUnique({ where: { id: input.inquiryId } });
  if (!inquiry) throw new NotFoundError("Inquiry");

  // Policy registry override: `registry.groupDetection.guestCountThreshold` (when enabled)
  // takes precedence over the legacy `groupDetection.guestCountThreshold` ConfigurationEntry.
  const groupPolicy = await getRegistryPolicy(prisma, "registry.groupDetection.guestCountThreshold");
  const registryGroupThreshold =
    groupPolicy && groupPolicy.enabled !== false && typeof groupPolicy.count === "number"
      ? (groupPolicy.count as number)
      : null;
  const thresholdEntry = registryGroupThreshold === null ? await getActiveConfigEntry(prisma, "groupDetection.guestCountThreshold") : null;
  const thresholdRaw = thresholdEntry?.configValue;
  const threshold =
    registryGroupThreshold ??
    (typeof thresholdRaw === "number"
      ? thresholdRaw
      : typeof thresholdRaw === "string"
        ? Number(thresholdRaw)
        : Number.MAX_SAFE_INTEGER);

  // Age-band include flags. Come from the same policy row, default to "adults + children
  // (6-10), excluding young children (0-5)". These are only consulted when the entry has a
  // child-age breakdown; without one, we fall back to the raw guestCount to preserve legacy
  // behavior.
  const includeAdults = groupPolicy?.includeAdults !== false;
  const includeChildren = groupPolicy?.includeChildren !== false;
  const includeYoungChildren = groupPolicy?.includeYoungChildren === true;

  // Derive per-band counts from the intake fields. `childAges` is the source of truth — one
  // entry per child with their age. Classify each through the child-policy age bands so the
  // group threshold stays consistent with the rest of the child-policy logic.
  const bandCounts = { adult: input.adultCount ?? 0, child: 0, youngChild: 0 };
  if (input.childAges && input.childAges.length > 0) {
    const childBundle = await loadChildPolicyBundle(prisma);
    for (const age of input.childAges) {
      const band = classifyAge(age, childBundle);
      if (band === "ADULT") bandCounts.adult++;
      else if (band === "CHILD") bandCounts.child++;
      else bandCounts.youngChild++;
    }
  }

  const groupBillingMode = resolveGroupBillingModeFromGuestCount({
    guestCount: input.guestCount,
    adultCount: bandCounts.adult,
    childCount: bandCounts.child,
    youngChildCount: bandCounts.youngChild,
    threshold: Number.isFinite(threshold) ? threshold : Number.MAX_SAFE_INTEGER,
    includeAdults,
    includeChildren,
    includeYoungChildren,
  });

  const checkInDate = input.checkInDate ? new Date(input.checkInDate) : null;
  const checkOutDate = input.checkOutDate ? new Date(input.checkOutDate) : null;
  const apartmentPlan = resolveApartmentPlanForIntake({
    useType: input.useType,
    plan: input.apartmentPlan,
    stored: null,
    checkIn: checkInDate,
    checkOut: checkOutDate,
  });
  const apartmentCount = await resolveApartmentCountForIntake(prisma, {
    useType: input.useType,
    count: input.apartmentCount,
    stored: null,
    guests: input.guestCount ?? (input.adultCount ?? 0) + (input.childCount ?? 0),
    partyChanged: false,
  });

  // Bed-setup breakdown ("5 King + 2 Twin", 2026-08-13) — normalized + checked against the
  // room count and the registry's achievable bed stock before anything is written.
  const bedTypeRequest = await normalizeAndValidateBedTypeRequest(prisma, input.bedTypeRequest, input.numberOfRooms ?? null);

  // Child / capacity policy enforcement. Run BLOCK-severity issues as a hard reject at S1
  // intake — e.g. unaccompanied-minor, ratio violation, over-capacity vs a chosen room type,
  // number-of-rooms outside the chargeable-occupants envelope. When no roomTypeId is known
  // yet (typical at S1 inquiry creation — type is picked at S2), only composition-level and
  // envelope checks run (envelope uses `fallbackMaxCapacity` = largest hotel-wide maxCapacity).
  const hasCompositionOrRoomCount =
    (input.childAges && input.childAges.length > 0) ||
    (typeof input.numberOfRooms === "number" && input.numberOfRooms > 0) ||
    (input.adultCount != null && input.adultCount > 0);
  if (hasCompositionOrRoomCount) {
    // Fallback maxCapacity = largest across all room types (so the S1 envelope is generous —
    // we don't reject a "1 room for 3 chargeable guests" combo when at least ONE room type
    // in the hotel supports it). The per-type check re-runs when a type is picked at S2.
    const largestMaxCapacityRow = await prisma.roomType.aggregate({ _max: { maxCapacity: true } });
    const fallbackMaxCapacity = largestMaxCapacityRow._max.maxCapacity ?? 3;
    const { issues } = await validateCapacity(prisma, {
      adults: input.adultCount ?? 0,
      childAges: input.childAges ?? [],
      // An apartment's rooms are its apartments' (2026-11-25): the pick sets them, and a 2 BHK's
      // two rooms can sleep one guest.
      numberOfRooms: input.useType === "APARTMENT" ? undefined : input.numberOfRooms,
      fallbackMaxCapacity,
    });
    const blocking = issues.filter((i) => i.severity === "BLOCK");
    if (blocking.length > 0) {
      throw new ValidationError(blocking.map((i) => i.message).join(" "), { capacityIssues: blocking } as any);
    }
  }

  const created = await prisma.$transaction(async (tx) => {
    const entryId = await allocateReadableId(tx, "ENTRY" as const);
    const entry = await tx.entry.create({
      data: {
        id: entryId,
        inquiryId: input.inquiryId,
        guestProfileId: input.guestProfileId ?? inquiry.guestProfileId ?? null,
        useType: input.useType as any,
        currentStage: Stage.S1,
        status: EntryStatus.ACTIVE,
        walkInCompressed: input.walkInCompressed === true,
        checkInDate: checkInDate && !Number.isNaN(checkInDate.getTime()) ? checkInDate : null,
        checkOutDate: checkOutDate && !Number.isNaN(checkOutDate.getTime()) ? checkOutDate : null,
        guestCount: input.guestCount ?? null,
        adultCount: input.adultCount ?? null,
        childCount: input.childCount ?? null,
        childAges: input.childAges ?? [],
        numberOfRooms: input.numberOfRooms ?? null,
        ...(bedTypeRequest ? { bedTypeRequest } : {}),
        ...(apartmentPlan ? { apartmentPlan } : {}),
        ...(apartmentCount ? { apartmentCount } : {}),
        contactPersonName: input.contactPersonName?.trim() || null,
        contactPersonPhone: input.contactPersonPhone?.trim() || null,
        contactPersonEmail: input.contactPersonEmail?.trim() || null,
        otaSource: input.otaSource === true,
        ...(groupBillingMode != null ? { groupBillingMode } : {}),
        createdBy: actorId,
      },
    });
    await tx.segment.create({
      data: { entryId: entry.id, segmentNumber: 1, stage: Stage.S1, createdBy: actorId },
    });
    const now = new Date();
    await tx.stageDwellRecord.create({ data: { entryId: entry.id, stage: Stage.S1, enteredAt: now, lastActiveAt: now, mode: "ACTIVE" } as any });
    await auditService.emit(tx as any, { actorId, actorLevel }, {
      eventType: "ENTRY.CREATED",
      entityType: "Entry",
      entityId: entry.id,
      operation: "CREATE",
      timestamp: now,
      stageContext: Stage.S1,
      inquiryId: entry.inquiryId,
      entryId: entry.id,
      // What was asked when the booking was made (2026-11-26) — History says it in words.
      payload: {
        entryId: entry.id,
        stage: "S1",
        intake: {
          checkInDate: entry.checkInDate ? entry.checkInDate.toISOString().slice(0, 10) : null,
          checkOutDate: entry.checkOutDate ? entry.checkOutDate.toISOString().slice(0, 10) : null,
          adultCount: entry.adultCount,
          childCount: entry.childCount,
          childAges: entry.childAges,
          guestCount: entry.guestCount,
          numberOfRooms: entry.numberOfRooms,
          useType: entry.useType,
          bedTypeRequest: entry.bedTypeRequest ?? null,
        },
      },
      createdBy: actorId,
    });

    // The Inquiry clock — `registry.s1Expiry.minutes` when enabled, else
    // `expiry.s1.defaultTtlSeconds.DEFAULT` (lib/inquiry-expiry.ts, shared with unpark and the
    // way back to Inquiry).
    await armInquiryExpiryTx(tx as any, await getTimerEngine(), { entryId: entry.id, actorId });

    return entry;
  });

  // SIG-S1 §1181-1208 — arm the W1 StageDwellMonitor for the S1 dwell period (warning →
  // critical → FOM escalation + availability-staleness marking). Done post-commit so a
  // rolled-back entry never leaves an orphaned pg-boss job, mirroring how S2 is armed after
  // the S1→S2 transition transaction (s1-state-machine.ts). Best-effort: a dwell-timer
  // failure must not fail entry creation.
  try {
    await scheduleS1StageDwellWarningMonitor(prisma, created.id, actorId);
  } catch {
    // swallow — the entry is created; the dwell monitor is a governance overlay, not a gate.
  }
  return created;
}

/** DEV-SPEC-001 Part 13 — parked entries expire 30 days from the park date (configurable). */
const PARK_EXPIRY_DEFAULT_DAYS = 30;
async function resolveParkExpiryDays(prisma: PrismaClient): Promise<number> {
  try {
    const row = await getActiveConfigEntry(prisma, "expiry.parking.followUpDays");
    const v = row?.configValue as { DEFAULT?: number; days?: number } | number | null | undefined;
    const n =
      typeof v === "number" ? v : typeof v?.DEFAULT === "number" ? v.DEFAULT : typeof v?.days === "number" ? v.days : null;
    if (typeof n === "number" && n > 0) return n;
  } catch {
    /* fall through to the factory default */
  }
  return PARK_EXPIRY_DEFAULT_DAYS;
}

/**
 * Cancel the short stage-expiry timer and arm the 30-day park-expiry (PARKING_FOLLOW_UP) timer for
 * one entry, inside a transaction. Shared by entry-level park and the inquiry-level cascade.
 */
async function armParkExpiryTimersTx(
  tx: any,
  engine: Awaited<ReturnType<typeof getTimerEngine>>,
  args: { entryId: string; stageContext: Stage; actorId: string },
): Promise<{ stageTimersCancelled: number; parkExpiryDays: number }> {
  const { entryId, stageContext, actorId } = args;
  const active = await tx.timerRecord.findMany({ where: { entryId, timerType: "ENTRY_EXPIRY", status: "SCHEDULED" } });
  for (const t of active) if (t.pgBossJobId) await engine.cancel(t.pgBossJobId);
  if (active.length > 0) {
    await tx.timerRecord.updateMany({
      where: { id: { in: active.map((t: any) => t.id) } },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancelledBy: actorId, cancelledReason: "Entry parked" },
    });
  }
  const parkExpiryDays = await resolveParkExpiryDays(tx);
  const parkDueAt = new Date(Date.now() + parkExpiryDays * 86_400_000);
  // `parkFollowUp: true` marks this as the genuine long-window park-expiry job. expireEntry uses it
  // to allow expiry of a still-parked entry ONLY when this timer fires — a stale short-stage timer
  // (payload without the flag) is skipped for a PARKED entry.
  const jobId = await engine.schedule("ENTRY_EXPIRY", { entryId, parkFollowUp: true }, { startAfter: parkDueAt });
  await tx.timerRecord.create({
    data: {
      entryId,
      entityType: "Entry",
      entityId: entryId,
      timerType: "ENTRY_EXPIRY",
      timerCode: "PARKING_FOLLOW_UP",
      stageContext,
      firesAt: parkDueAt,
      dueAt: parkDueAt,
      status: "SCHEDULED",
      payload: { entryId, parkExpiryDays, parkFollowUp: true },
      pgBossJobId: jobId,
      createdBy: actorId,
    },
  });
  return { stageTimersCancelled: active.length, parkExpiryDays };
}

/**
 * Switch the entry's OPEN stage-dwell record(s) to a dwell mode, so the W1 StageDwellMonitor applies
 * the matching threshold band (SIG-S1 §1187 — thresholds are mode-dependent ACTIVE/IDLE/PARKED). On
 * park we move to the relaxed PARKED band; on unpark we return to ACTIVE. Without this the monitor
 * keeps nagging a deliberately-parked booking on the tight active thresholds.
 */
async function setOpenDwellMode(tx: any, entryId: string, mode: StageDwellMode): Promise<void> {
  await tx.stageDwellRecord.updateMany({ where: { entryId, exitedAt: null }, data: { mode } });
}

/**
 * Cancel the park-expiry timer and — only where one belongs — re-arm the stage-expiry timer for
 * one entry, inside a transaction. Shared by entry-level unpark and the inquiry-level cascade
 * unpark.
 *
 * `ENTRY_EXPIRY` runs at S1 (the inquiry window, registered at entry creation and cancelled on
 * S1→S2) and, since 2026-09-29, at S2 as the Negotiation clock (`lib/negotiation-expiry.ts`,
 * armed by `progressS1ToS2`). Nothing arms it later. Unpark used to re-arm one
 * unconditionally at the **S1** TTL regardless of the entry's actual stage, which handed every
 * unparked entry a death clock it never had:
 *   - an unparked S2 entry expired ~1h later;
 *   - and because the inquiry-level cascade parks at any stage, an unparked S5/S7 entry was
 *     marked EXPIRED — releasing the rooms of an in-house guest (`releaseEntryRoomsToFree`).
 * Beyond S1 we now cancel the park timer and stop; the stage's own timers (no-show cutoff, hold
 * expiry, night audit) were never touched by the park and keep running.
 */
async function restoreStageExpiryTimersTx(
  tx: any,
  engine: Awaited<ReturnType<typeof getTimerEngine>>,
  args: { entryId: string; stageContext: Stage; actorId: string },
): Promise<void> {
  const { entryId, stageContext, actorId } = args;
  const park = await tx.timerRecord.findMany({ where: { entryId, timerType: "ENTRY_EXPIRY", status: "SCHEDULED" } });
  for (const t of park) if (t.pgBossJobId) await engine.cancel(t.pgBossJobId);
  if (park.length > 0) {
    await tx.timerRecord.updateMany({
      where: { id: { in: park.map((t: any) => t.id) } },
      data: { status: "CANCELLED", cancelledAt: new Date(), cancelledBy: actorId, cancelledReason: "Entry unparked" },
    });
  }
  if (!entryExpiryTimerAppliesAtStage(stageContext)) return;
  if (stageContext === Stage.S2) {
    // A fresh Negotiation window from the unpark (2026-09-29) — the park had paused the clock.
    await armNegotiationExpiryTx(tx, engine, { entryId, actorId });
    return;
  }
  // A fresh Inquiry window from the unpark — none for a booking that has been to Set up
  // (lib/inquiry-expiry.ts, 2026-10-22).
  await armInquiryExpiryTx(tx, engine, { entryId, actorId });
}

/**
 * Park / unpark one entry as part of an inquiry-level cascade, inside the caller's transaction.
 * Cascade-parked entries carry `parkedIndividually = false` so an inquiry-level unpark can reverse
 * exactly them (and leave individually-parked entries untouched) per SIG-S1 §3.3 provenance rule.
 */
export async function cascadeParkEntryTx(
  tx: any,
  engine: Awaited<ReturnType<typeof getTimerEngine>>,
  entry: { id: string; currentStage: Stage; inquiryId: string },
  actorId: string,
  reason: string,
): Promise<void> {
  await tx.entry.update({
    where: { id: entry.id },
    data: { status: EntryStatus.PARKED, parkedAt: new Date(), parkedBy: actorId, parkedIndividually: false, version: { increment: 1 } },
  });
  const { stageTimersCancelled, parkExpiryDays } = await armParkExpiryTimersTx(tx, engine, {
    entryId: entry.id,
    stageContext: entry.currentStage,
    actorId,
  });
  await setOpenDwellMode(tx, entry.id, StageDwellMode.PARKED);
  await auditService.emit(tx as any, { actorId, actorLevel: "L1" }, {
    eventType: "ENTRY.PARKED",
    entityType: "Entry",
    entityId: entry.id,
    operation: "UPDATE",
    timestamp: new Date(),
    stageContext: entry.currentStage as any,
    inquiryId: entry.inquiryId,
    entryId: entry.id,
    payload: { reason, level: "INQUIRY_CASCADE", stageExpiryTimersCancelled: stageTimersCancelled, parkExpiryDays },
    createdBy: actorId,
  });
}

export async function cascadeUnparkEntryTx(
  tx: any,
  engine: Awaited<ReturnType<typeof getTimerEngine>>,
  entry: { id: string; currentStage: Stage; inquiryId: string },
  actorId: string,
): Promise<void> {
  await tx.entry.update({
    where: { id: entry.id },
    data: { status: EntryStatus.ACTIVE, parkedAt: null, parkedBy: null, parkedIndividually: false, version: { increment: 1 } },
  });
  await restoreStageExpiryTimersTx(tx, engine, { entryId: entry.id, stageContext: entry.currentStage, actorId });
  await setOpenDwellMode(tx, entry.id, StageDwellMode.ACTIVE);
  await auditService.emit(tx as any, { actorId, actorLevel: "L1" }, {
    eventType: "ENTRY.UNPARKED",
    entityType: "Entry",
    entityId: entry.id,
    operation: "UPDATE",
    timestamp: new Date(),
    stageContext: entry.currentStage as any,
    inquiryId: entry.inquiryId,
    entryId: entry.id,
    payload: { level: "INQUIRY_CASCADE" },
    createdBy: actorId,
  });
}

export async function parkEntry(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  reason?: string,
  /** Extra facts for the trace — a trip switch says so here, which is what lets it be undone. */
  traceExtra?: Record<string, string | number | boolean | null>,
) {
  // SIG-S1 §3.3 / SIG-S2 §3.3 + the Park API DTO mandate a reason (max 500 chars). Previously the
  // reason was accepted then silently discarded; it is now required and recorded on the trace.
  const trimmedReason = reason?.trim();
  if (!trimmedReason) throw new ValidationError("Say why the booking is parked");
  if (trimmedReason.length > 500) throw new ValidationError("The reason is too long — keep it under 500 characters");

  const entry = await prisma.entry.findUnique({ where: { id: entryId } });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotExpiredForS1Lifecycle({ status: entry.status });
  enforceEntryActiveForPark({ status: entry.status });
  enforceEntryParkAllowedForCurrentStage({ currentStage: entry.currentStage });

  return prisma.$transaction(async (tx) => {
    const updated = await tx.entry.update({
      where: { id: entryId },
      data: { status: EntryStatus.PARKED, parkedAt: new Date(), parkedBy: actorId, parkedIndividually: true, version: { increment: 1 } },
    });

    const engine = await getTimerEngine();
    // Cancel the short stage-expiry timer and arm the 30-day park-expiry timer (SIG-S1 §6.6 +
    // DEV-SPEC-001 Part 13). A deliberate park must not expire on the minutes-scale S1/S2 TTL, but
    // it still expires on the longer park threshold.
    const { stageTimersCancelled, parkExpiryDays } = await armParkExpiryTimersTx(tx, engine, {
      entryId,
      stageContext: updated.currentStage,
      actorId,
    });
    await setOpenDwellMode(tx, entryId, StageDwellMode.PARKED);

    await auditService.emit(tx as any, { actorId, actorLevel: "L1" }, {
      eventType: "ENTRY.PARKED",
      entityType: "Entry",
      entityId: entryId,
      operation: "UPDATE",
      timestamp: new Date(),
      stageContext: updated.currentStage as any,
      inquiryId: updated.inquiryId,
      entryId,
      payload: { reason: trimmedReason, level: "ENTRY", stageExpiryTimersCancelled: stageTimersCancelled, parkExpiryDays, ...(traceExtra ?? {}) },
      createdBy: actorId,
    });
    return updated;
  });
}

/**
 * S1-scope correction path. Used by the booking flow's step-1 Edit. Only allows the field set the
 * front-desk operator can sensibly change before quotation: stay dates, head-count breakdown,
 * useType. Fails if the entry has already advanced past S1 (preventing silent re-pricing of
 * sealed-in quotations / holds downstream).
 */
export async function updateEntryIntakeFields(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  actorLevel: ActorLevel,
  input: {
    checkInDate?: string;
    checkOutDate?: string;
    guestCount?: number;
    adultCount?: number;
    childCount?: number;
    childAges?: number[];
    numberOfRooms?: number;
    /** Bed-setup breakdown ("5 King + 2 Twin"). Explicit null clears the stored request. */
    bedTypeRequest?: Record<string, number> | null;
    useType?: string;
    apartmentPlan?: string | null;
    apartmentCount?: number | null;
    contactPersonName?: string;
    contactPersonPhone?: string;
    contactPersonEmail?: string;
    expectedVersion?: number;
  },
  /**
   * INTERNAL ONLY — never reachable from the HTTP route (the same discipline as
   * `confirmReservation`'s carry flags). The governed Negotiation amendment
   * (`negotiation-amendment-service`) owns the S2 consequences this function knows nothing
   * about: retiring the pass's live quotations, re-marking the rooms, and writing the
   * AmendmentEventRecord. Widening the stage gate on `PATCH /entries/:id` instead would let any
   * caller change the party at S2 and leave a quote standing for guests who are not coming.
   */
  opts?: { allowAtNegotiation?: boolean },
) {
  const entry = await prisma.entry.findUnique({ where: { id: entryId } });
  if (!entry) throw new NotFoundError("Entry");
  // Sealed records are read-only — an EXPIRED booking still sits at S1, so the stage check
  // below alone let its intake keep being edited.
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  const stageAllowed =
    entry.currentStage === Stage.S1 || (opts?.allowAtNegotiation === true && entry.currentStage === Stage.S2);
  if (!stageAllowed) {
    throw new ValidationError(
      `The stay can't be changed here — the booking is at ${stepWord(entry.currentStage)} now. Change it with Change booking on that step`,
    );
  }
  if (input.expectedVersion != null && entry.version !== input.expectedVersion) {
    throw new OptimisticLockError();
  }
  // Re-run capacity checks against the new composition. Same fallback-maxCapacity approach
  // as createEntry — validate against the largest maxCapacity so the S1 envelope is generous;
  // per-type check runs again at S2 seal time.
  const compositionOrRoomCountChanged =
    (input.childAges && input.childAges.length > 0) ||
    (typeof input.numberOfRooms === "number" && input.numberOfRooms > 0) ||
    (input.adultCount != null && input.adultCount !== (entry.adultCount ?? 0));
  if (compositionOrRoomCountChanged) {
    const largestMaxCapacityRow = await prisma.roomType.aggregate({ _max: { maxCapacity: true } });
    const fallbackMaxCapacity = largestMaxCapacityRow._max.maxCapacity ?? 3;
    const { issues } = await validateCapacity(prisma, {
      adults: input.adultCount ?? entry.adultCount ?? 0,
      childAges: input.childAges ?? entry.childAges ?? [],
      numberOfRooms: (input.useType ?? String(entry.useType)) === "APARTMENT" ? undefined : (input.numberOfRooms ?? entry.numberOfRooms ?? undefined),
      fallbackMaxCapacity,
    });
    const blocking = issues.filter((i) => i.severity === "BLOCK");
    if (blocking.length > 0) {
      throw new ValidationError(blocking.map((i) => i.message).join(" "), { capacityIssues: blocking } as any);
    }
  }
  const checkInDate = input.checkInDate ? new Date(input.checkInDate) : undefined;
  const checkOutDate = input.checkOutDate ? new Date(input.checkOutDate) : undefined;
  const nextApartmentPlan = resolveApartmentPlanForIntake({
    useType: input.useType ?? String(entry.useType),
    plan: input.apartmentPlan,
    stored: (entry as { apartmentPlan?: string | null }).apartmentPlan ?? null,
    checkIn: checkInDate ?? entry.checkInDate,
    checkOut: checkOutDate ?? entry.checkOutDate,
  });
  const nextAdults = input.adultCount ?? entry.adultCount ?? 0;
  const nextChildren = input.childCount ?? entry.childCount ?? 0;
  const nextApartmentCount = await resolveApartmentCountForIntake(prisma, {
    useType: input.useType ?? String(entry.useType),
    count: input.apartmentCount,
    stored: (entry as { apartmentCount?: number | null }).apartmentCount ?? null,
    guests: input.guestCount ?? (input.adultCount != null || input.childCount != null ? nextAdults + nextChildren : (entry.guestCount ?? nextAdults + nextChildren)),
    partyChanged:
      (input.guestCount != null && input.guestCount !== entry.guestCount) ||
      (input.adultCount != null && input.adultCount !== entry.adultCount) ||
      (input.childCount != null && input.childCount !== entry.childCount),
  });

  // Bed-setup request: validate the incoming breakdown against the EFFECTIVE room count —
  // and when only the room count moves, re-check the STORED breakdown against it, so
  // shrinking a booking below its stated bed setup is refused instead of leaving the two
  // silently contradicting each other.
  const effectiveNumberOfRooms =
    input.numberOfRooms !== undefined ? (input.numberOfRooms > 0 ? input.numberOfRooms : null) : (entry.numberOfRooms ?? null);
  let nextBedTypeRequest: Record<string, number> | null | undefined = undefined;
  if (input.bedTypeRequest !== undefined) {
    nextBedTypeRequest = await normalizeAndValidateBedTypeRequest(prisma, input.bedTypeRequest, effectiveNumberOfRooms);
  } else if (input.numberOfRooms !== undefined && entry.bedTypeRequest && typeof entry.bedTypeRequest === "object") {
    await normalizeAndValidateBedTypeRequest(prisma, entry.bedTypeRequest as Record<string, number>, effectiveNumberOfRooms);
  }

  // Loophole 1 fix: re-run Policy 64 against the updated composition. When guest count
  // moves across the threshold in either direction, groupBillingMode must follow — otherwise
  // an edit could leave a booking mis-classified. Reuse the same threshold + include-flags
  // resolution logic as createEntry so behaviour is symmetric. Skip when the classification
  // was explicitly overridden by an L3+ actor (`groupBillingModeManualOverride === true`) —
  // that operator judgement stands until another explicit override.
  let nextGroupBillingMode: "GROUP_MASTER" | "INDIVIDUAL_FOLIO" | undefined = undefined;
  let groupModeChanged = false;
  if (!entry.groupBillingModeManualOverride) {
    const groupPolicyForUpdate = await getRegistryPolicy(prisma, "registry.groupDetection.guestCountThreshold");
    const registryThresholdForUpdate =
      groupPolicyForUpdate && groupPolicyForUpdate.enabled !== false && typeof groupPolicyForUpdate.count === "number"
        ? (groupPolicyForUpdate.count as number)
        : null;
    const configEntryForUpdate =
      registryThresholdForUpdate === null ? await getActiveConfigEntry(prisma, "groupDetection.guestCountThreshold") : null;
    const rawConfigForUpdate = configEntryForUpdate?.configValue;
    const thresholdForUpdate =
      registryThresholdForUpdate ??
      (typeof rawConfigForUpdate === "number"
        ? rawConfigForUpdate
        : typeof rawConfigForUpdate === "string"
          ? Number(rawConfigForUpdate)
          : Number.MAX_SAFE_INTEGER);
    const includeAdultsUpdate = groupPolicyForUpdate?.includeAdults !== false;
    const includeChildrenUpdate = groupPolicyForUpdate?.includeChildren !== false;
    const includeYoungChildrenUpdate = groupPolicyForUpdate?.includeYoungChildren === true;

    const effectiveAdults = input.adultCount ?? entry.adultCount ?? 0;
    const effectiveChildAges = input.childAges ?? entry.childAges ?? [];
    const bandCountsUpdate = { adult: effectiveAdults, child: 0, youngChild: 0 };
    if (effectiveChildAges.length > 0) {
      const bundleUpdate = await loadChildPolicyBundle(prisma);
      for (const age of effectiveChildAges) {
        const band = classifyAge(age, bundleUpdate);
        if (band === "ADULT") bandCountsUpdate.adult++;
        else if (band === "CHILD") bandCountsUpdate.child++;
        else bandCountsUpdate.youngChild++;
      }
    }
    nextGroupBillingMode = resolveGroupBillingModeFromGuestCount({
      guestCount: input.guestCount ?? entry.guestCount ?? null,
      adultCount: bandCountsUpdate.adult,
      childCount: bandCountsUpdate.child,
      youngChildCount: bandCountsUpdate.youngChild,
      threshold: Number.isFinite(thresholdForUpdate) ? thresholdForUpdate : Number.MAX_SAFE_INTEGER,
      includeAdults: includeAdultsUpdate,
      includeChildren: includeChildrenUpdate,
      includeYoungChildren: includeYoungChildrenUpdate,
    });
    groupModeChanged = (nextGroupBillingMode ?? null) !== (entry.groupBillingMode ?? null);
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.entry.update({
      where: { id: entryId },
      data: {
        ...(checkInDate && !Number.isNaN(checkInDate.getTime()) ? { checkInDate } : {}),
        ...(checkOutDate && !Number.isNaN(checkOutDate.getTime()) ? { checkOutDate } : {}),
        ...(input.guestCount != null ? { guestCount: input.guestCount } : {}),
        ...(input.adultCount != null ? { adultCount: input.adultCount } : {}),
        ...(input.childCount != null ? { childCount: input.childCount } : {}),
        ...(input.childAges ? { childAges: input.childAges } : {}),
        ...(input.numberOfRooms !== undefined ? { numberOfRooms: input.numberOfRooms > 0 ? input.numberOfRooms : null } : {}),
        ...(nextBedTypeRequest !== undefined ? { bedTypeRequest: nextBedTypeRequest ?? Prisma.DbNull } : {}),
        ...(input.useType ? { useType: input.useType as any } : {}),
        ...(nextApartmentPlan !== undefined ? { apartmentPlan: nextApartmentPlan } : {}),
        ...(nextApartmentCount !== undefined ? { apartmentCount: nextApartmentCount } : {}),
        ...(input.contactPersonName !== undefined ? { contactPersonName: input.contactPersonName.trim() || null } : {}),
        ...(input.contactPersonPhone !== undefined ? { contactPersonPhone: input.contactPersonPhone.trim() || null } : {}),
        ...(input.contactPersonEmail !== undefined ? { contactPersonEmail: input.contactPersonEmail.trim() || null } : {}),
        ...(groupModeChanged ? { groupBillingMode: nextGroupBillingMode ?? null } : {}),
        version: { increment: 1 },
      },
    });
    if (groupModeChanged) {
      await auditService.emit(tx as any, { actorId, actorLevel }, {
        eventType: "ENTRY.GROUP_BILLING_MODE_RECLASSIFIED",
        entityType: "Entry",
        entityId: entryId,
        operation: "UPDATE",
        timestamp: new Date(),
        stageContext: updated.currentStage as any,
        inquiryId: updated.inquiryId,
        entryId,
        payload: { from: entry.groupBillingMode ?? null, to: nextGroupBillingMode ?? null, trigger: "INTAKE_UPDATED" },
        createdBy: actorId,
      });
    }
    await auditService.emit(tx as any, { actorId, actorLevel }, {
      eventType: "ENTRY.INTAKE_UPDATED",
      entityType: "Entry",
      entityId: entryId,
      operation: "UPDATE",
      timestamp: new Date(),
      stageContext: updated.currentStage as any,
      inquiryId: updated.inquiryId,
      entryId,
      payload: input,
      createdBy: actorId,
    });
    return updated;
  });
}

export async function unparkEntry(prisma: PrismaClient, entryId: string, actorId: string, traceExtra?: Record<string, string | number | boolean | null>) {
  const entry = await prisma.entry.findUnique({ where: { id: entryId } });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotExpiredForS1Lifecycle({ status: entry.status });
  enforceEntryParkedForUnpark({ status: entry.status });

  return prisma.$transaction(async (tx) => {
    const updated = await tx.entry.update({
      where: { id: entryId },
      data: { status: EntryStatus.ACTIVE, parkedAt: null, parkedBy: null, parkedIndividually: false, version: { increment: 1 } },
    });
    await auditService.emit(tx as any, { actorId, actorLevel: "L1" }, {
      eventType: "ENTRY.UNPARKED",
      entityType: "Entry",
      entityId: entryId,
      operation: "UPDATE",
      timestamp: new Date(),
      stageContext: updated.currentStage as any,
      inquiryId: updated.inquiryId,
      entryId,
      payload: { ...(traceExtra ?? {}) },
      createdBy: actorId,
    });

    const engine = await getTimerEngine();
    // Cancel the park-expiry timer and re-arm the normal stage-expiry timer (SIG-S1 §6.6). Doing
    // both inside the helper avoids the 30-day park timer and the fresh stage timer co-existing.
    await restoreStageExpiryTimersTx(tx, engine, { entryId, stageContext: updated.currentStage, actorId });
    await setOpenDwellMode(tx, entryId, StageDwellMode.ACTIVE);
    return updated;
  });
}

/**
 * Terminal statuses that make expiry a no-op (idempotency, per SIG-S1 §3.4).
 */
function isTerminalStatus(status: EntryStatus): boolean {
  return status === EntryStatus.EXPIRED || status === EntryStatus.CANCELLED || status === EntryStatus.CLOSED;
}

/**
 * Decide whether an entry should be expired given the firing timer's provenance.
 * - Terminal → skip (idempotent).
 * - PARKED: a stale short-stage timer must NOT expire it (that defeats parking). Only the genuine
 *   long-window park-expiry job (`fromParkFollowUp`) may expire a still-parked entry (SIG-S1 §3.4:
 *   "a parked entry that exceeds its park-expiry threshold is expired by the same worker").
 * - A park-follow-up timer that fires after the entry was unparked/progressed (no longer PARKED)
 *   is stale → skip.
 */
function evaluateExpiryEligibility(
  status: EntryStatus,
  fromParkFollowUp: boolean,
): { expire: boolean; reason?: string } {
  if (isTerminalStatus(status)) return { expire: false, reason: "ALREADY_TERMINAL" };
  if (status === EntryStatus.PARKED) {
    return fromParkFollowUp ? { expire: true } : { expire: false, reason: "PARKED" };
  }
  // ACTIVE (or any non-terminal, non-parked): a stale park-follow-up job is not authoritative here.
  if (fromParkFollowUp) return { expire: false, reason: "NO_LONGER_PARKED" };
  return { expire: true };
}

export async function expireEntry(
  prisma: PrismaClient,
  entryId: string,
  opts?: { fromParkFollowUp?: boolean; fromNegotiation?: boolean },
) {
  if (!entryId?.trim()) throw new ValidationError("entryId is required");
  const fromParkFollowUp = opts?.fromParkFollowUp === true;
  const fromNegotiation = opts?.fromNegotiation === true;
  const entry = await prisma.entry.findUnique({ where: { id: entryId } });
  if (!entry) throw new NotFoundError("Entry");

  // Fast-path pre-check (avoids opening a transaction for the common skip cases).
  const pre = evaluateExpiryEligibility(entry.status, fromParkFollowUp);
  if (!pre.expire) return { skipped: true, reason: pre.reason } as const;

  const now = new Date();
  // Re-verify inside the transaction to close the TOCTOU window: the entry may have been PARKED,
  // cancelled, or progressed between the read above and this write.
  const result = await prisma.$transaction(async (tx) => {
    const fresh = await tx.entry.findUnique({
      where: { id: entryId },
      select: { status: true, currentStage: true, inquiryId: true },
    });
    if (!fresh) return { skipped: true as const, reason: "ENTRY_NOT_FOUND" };
    const check = evaluateExpiryEligibility(fresh.status, fromParkFollowUp);
    if (!check.expire) return { skipped: true as const, reason: check.reason };

    // Which clock is this? (2026-09-29) Each stage's clock lapses only its own stage: the S1
    // inquiry clock (no flag) an entry still at S1, the Negotiation clock (`negotiation`) an
    // entry still at S2 — a stale job from an earlier stage never ends a booking that moved on.
    // The park follow-up is the one clock that lapses a parked booking wherever it stands.
    if (fromNegotiation) {
      if (fresh.currentStage !== Stage.S2) return { skipped: true as const, reason: "NOT_AT_S2" };
      // A booking that has been to Set up may hold money — it is the desk's to end, not a clock's.
      const past = await tx.entry.findUnique({
        where: { id: entryId },
        select: { folio: { select: { id: true } }, reservations: { select: { id: true }, take: 1 } },
      });
      if (past?.folio || (past?.reservations?.length ?? 0) > 0) return { skipped: true as const, reason: "PAST_NEGOTIATION" };
      // The guest said yes and the offer still stands: the desk has a booking to move on, so the
      // clock re-arms for another window rather than lapsing an accepted quote.
      const accepted = await tx.quotation.findFirst({
        where: { entryId, state: "ACCEPTED" },
        orderBy: { createdAt: "desc" },
        select: { validUntil: true },
      });
      if (accepted && (!accepted.validUntil || accepted.validUntil > now)) {
        const armed = await armNegotiationExpiryTx(tx, await getTimerEngine(), { entryId, actorId: "SYSTEM", now });
        return { skipped: true as const, reason: "QUOTE_ACCEPTED", rearmedFor: armed?.firesAt ?? null };
      }
    } else if (!fromParkFollowUp && fresh.currentStage !== Stage.S1) {
      return { skipped: true as const, reason: "STAGE_CLOCK_MISMATCH" };
    } else if (!fromParkFollowUp && (await hasBeenToSetup(tx, entryId))) {
      // Back at Inquiry after Set up (2026-10-22): it may hold money, so the desk ends it, not a clock.
      return { skipped: true as const, reason: "BEEN_TO_SETUP" };
    }

    // Which clock ran out, so the desk can say so rather than printing a bare "Expired"
    // over all three (2026-10-01). No reason is written: nobody said anything — that is the
    // whole difference between a lapse and the guest turning the booking down.
    const closedAs = fromParkFollowUp
      ? ENTRY_ENDINGS.PARK_LAPSED
      : fresh.currentStage === Stage.S2
        ? ENTRY_ENDINGS.NEGOTIATION_LAPSED
        : ENTRY_ENDINGS.INQUIRY_LAPSED;
    await tx.entry.update({
      where: { id: entryId },
      data: { status: EntryStatus.EXPIRED, closedAt: now, closedBy: "SYSTEM", closedAs, version: { increment: 1 } },
    });
    // Release any rooms the (usually stage-S1/S2/S3) entry was still holding. Prior to
    // 2026-07-25 an entry could expire while its SPECULATIVELY_HELD / COMMITTED_HELD /
    // CONFIRMED rooms stayed pinned — Policy 26 then refused subsequent bookings on them.
    await releaseEntryRoomsToFree(tx, {
      entryId: entry.id,
      actorId: "SYSTEM",
      reason: "ENTRY_EXPIRED",
      now,
    });
    // A lapse before Set up leaves nothing ticking or held: the marked rooms' hold rows are
    // released (silent expiry is a forbidden pattern), the live quotations expired, every clock
    // still on the booking cancelled (2026-09-29).
    const lapsed =
      fresh.currentStage === Stage.S1 || fresh.currentStage === Stage.S2
        ? await lapseNegotiationRecordsTx(tx, await getTimerEngine(), { entryId, now })
        : null;
    // Money on a booking that lapsed (2026-11-05): nothing refunded it or told anyone. It stays on
    // the bill, and the FOM, GM and admin see it under Notifications › Refunds.
    const refundRaised = await raiseRefundForLapsedBookingTx(tx, { entryId, inquiryId: fresh.inquiryId, stage: fresh.currentStage, now });
    await auditService.emit(tx as any, auditService.systemActor(), {
      eventType: "ENTRY.EXPIRED",
      entityType: "Entry",
      entityId: entryId,
      operation: "TRANSITION",
      timestamp: now,
      stageContext: fresh.currentStage as any,
      payload: { entryId, fromStatus: fresh.status, toStatus: "EXPIRED", closedAs, fromParkFollowUp, negotiation: fromNegotiation, lapsedAt: fresh.currentStage, refundRequestId: refundRaised?.id ?? null, ...(lapsed ?? {}) },
      inquiryId: fresh.inquiryId,
      entryId: entryId,
      createdBy: "SYSTEM",
    });
    return { skipped: false as const };
  });

  if (result.skipped) return result;

  await notificationService.dispatchOperatorExpiry(prisma, {
    entityType: "Entry",
    entityId: entry.id,
    entryId: entry.id,
    reason: "ENTRY_STAGE_TTL_EXPIRED",
  });

  return { skipped: false } as const;
}

export async function reassignCustodianByEntryId(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  actorLevel: ActorLevel,
  newCustodianId: string,
  _reason: string,
) {
  if (!newCustodianId?.trim()) throw new ValidationError("newCustodianId is required");
  const staff = await prisma.staffUser.findUnique({ where: { id: newCustodianId.trim() } });
  if (!staff) throw new NotFoundError("StaffUser");

  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      inquiry: {
        include: { entries: { select: { useType: true, guestCount: true } } },
      },
    },
  });
  if (!entry?.inquiry) throw new NotFoundError("Entry");

  const useTypes = entry.inquiry.entries.map((e) => e.useType);
  const maxGuests = entry.inquiry.entries.reduce((m, e) => (typeof e.guestCount === "number" && e.guestCount > m ? e.guestCount! : m), 0);

  enforceCustodianReassignmentAuthority({
    actorLevel,
    useTypes,
    guestCount: maxGuests > 0 ? maxGuests : undefined,
  });

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    await tx.inquiry.update({
      where: { id: entry.inquiryId },
      data: { defaultCustodianId: newCustodianId.trim() },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "ENTRY.CUSTODIAN_REASSIGNED_VIA_INQUIRY",
        actorId,
        actorLevel,
        entityType: "Entry",
        entityId: entryId,
        operation: "UPDATE",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId,
        payload: { inquiryId: entry.inquiryId, newCustodianId: newCustodianId.trim() },
        createdBy: actorId,
      },
    });
    return tx.inquiry.findUniqueOrThrow({ where: { id: entry.inquiryId } });
  });
}

export async function listEntries(
  prisma: PrismaClient,
  query: { limit: number; inquiryId?: string; status?: EntryStatus; currentStage?: Stage },
) {
  const where: Prisma.EntryWhereInput = {};
  if (query.inquiryId?.trim()) where.inquiryId = query.inquiryId.trim();
  if (query.status) where.status = query.status;
  if (query.currentStage) where.currentStage = query.currentStage;

  return prisma.entry.findMany({
    where,
    orderBy: { updatedAt: "desc" },
    take: query.limit,
    select: {
      id: true,
      inquiryId: true,
      segmentNumber: true,
      useType: true,
      status: true,
      currentStage: true,
      guestCount: true,
      groupBillingMode: true,
      checkInDate: true,
      checkOutDate: true,
      walkInCompressed: true,
      version: true,
      createdAt: true,
      updatedAt: true,
      // Open mid-stay bills (2026-08-22): the Today list surfaces a due / overdue interim payment.
      interimPaymentRequests: {
        where: { state: { in: ["REQUESTED", "BILLED"] } },
        select: { id: true, kind: true, state: true, dueBy: true, dueNow: true, remindersSent: true, lastReminderAt: true, promiseKind: true, promisedBy: true },
        take: 3,
      },
      guestProfile: {
        select: { id: true, title: true, firstName: true, lastName: true, email: true, phone: true },
      },
      inquiry: {
        select: {
          guestProfile: {
            select: { id: true, title: true, firstName: true, lastName: true, email: true, phone: true },
          },
        },
      },
    },
  });
}

/**
 * Narrow update of apartment commercial fields. Was previously a raw `prisma.entry.update` in
 * the route handler with no stage gate — an L1 could mutate `apartmentDurationNights` /
 * `apartmentRateTierCode` on a closed / S9 entry belonging to another custodian. Route now
 * calls this service instead: stage gate, version bump, audit trace, all in one tx.
 */
export async function updateApartmentContext(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  actorLevel: ActorLevel,
  input: { apartmentDurationNights?: number | null; apartmentRateTierCode?: string | null; expectedVersion?: number },
) {
  const entry = await prisma.entry.findUnique({ where: { id: entryId } });
  if (!entry) throw new NotFoundError("Entry");
  if (entry.status === EntryStatus.CANCELLED || entry.status === EntryStatus.EXPIRED || entry.status === EntryStatus.CLOSED) {
    throw new ValidationError(`This booking ${endedWord(entry.status)} — it can no longer be changed`);
  }
  // Apartment terms are commercial fields — the spec expects them locked once the entry has left
  // pre-confirmation stages. Allow through S3 (still negotiating) but block from S4 onward.
  const editableStages = new Set<string>([Stage.S1, Stage.S2, Stage.S3]);
  if (!editableStages.has(entry.currentStage)) {
    throw new ValidationError(
      `How the apartment is let is changed up to Set up — the booking is at ${stepWord(entry.currentStage)} now`,
    );
  }
  if (input.expectedVersion != null && entry.version !== input.expectedVersion) {
    throw new OptimisticLockError();
  }
  return prisma.$transaction(async (tx) => {
    const updated = await tx.entry.update({
      where: { id: entryId },
      data: {
        ...(input.apartmentDurationNights !== undefined ? { apartmentDurationNights: input.apartmentDurationNights } : {}),
        ...(input.apartmentRateTierCode !== undefined ? { apartmentRateTierCode: input.apartmentRateTierCode } : {}),
        version: { increment: 1 },
      } as any,
    });
    await auditService.emit(tx as any, { actorId, actorLevel }, {
      eventType: "ENTRY.APARTMENT_CONTEXT_UPDATED",
      entityType: "Entry",
      entityId: entryId,
      operation: "UPDATE",
      stageContext: entry.currentStage,
      entryId,
      inquiryId: entry.inquiryId,
      payload: {
        apartmentDurationNights: input.apartmentDurationNights ?? null,
        apartmentRateTierCode: input.apartmentRateTierCode ?? null,
      } as any,
    } as any);
    return updated;
  });
}

