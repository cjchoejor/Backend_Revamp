import type { PrismaClient } from "@prisma/client";
import { InventoryClaimState, Prisma, RoomPhysicalState, SpaceAllocationState } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { getActiveConfigEntry } from "../../lib/config-store.js";
import { getRegistryPolicy } from "../../lib/policy-registry-runtime.js";
import { supersedeConfigurationEntry } from "../../lib/admin/supersede-configuration.js";
import { writeAdminAuditEvent } from "../../lib/admin/write-admin-audit.js";
import {
  allowedBedTypesSource,
  assertBedTypeAllowedForRoom,
  assertValidBedCount,
  bedWord,
  defaultBedCountForBedType,
  effectiveAllowedBedTypes,
  normaliseBedType,
  normaliseBedTypeList,
  usualBedTypeFor,
  type RoomBedType,
} from "../domain/room-bed-type-service.js";

/** A guest is in the room — its beds are theirs until they leave (the reset follows then). */
const GUEST_IN_ROOM = new Set<string>([InventoryClaimState.OCCUPIED]);

/** A room's usual setup must be one it can be made up in. */
function assertUsualWithinAllowed(roomNumber: string, usual: string, allowed: readonly string[]) {
  if (!allowed.includes(usual)) {
    throw new ValidationError(
      `Room ${roomNumber} is usually made up as ${bedWord(usual)}, which isn't one of the setups it can take (${allowed.map(bedWord).join(", ")}) — tick it, or pick another usual setup`,
    );
  }
}

/**
 * A room type's usual bed setup must be one its rooms can take (2026-09-19). An empty allowed
 * list means every setup, so any usual setup is fine against it.
 */
function assertDefaultWithinAllowed(defaultBedType: string | null, allowed: readonly string[]) {
  if (defaultBedType && allowed.length > 0 && !allowed.includes(defaultBedType)) {
    throw new ValidationError(
      `The usual setup, ${bedWord(defaultBedType)}, isn't one of the setups this type's rooms can take (${allowed.map(bedWord).join(", ")}) — tick it, or pick another usual setup`,
    );
  }
}

export async function listRoomTypes(prisma: PrismaClient) {
  return prisma.roomType.findMany({
    orderBy: { name: "asc" },
    include: { _count: { select: { rooms: true } } },
  });
}

/**
 * Generates a human-readable RoomType id of the form `<CODE>-<padded-global-seq>` (e.g. DLX-0001,
 * STD-0002). The sequence is the count of existing room-type rows + 1 — global, not per-code —
 * matching the user-facing illustration "STD-0001 / DXL-0002".
 */
export async function generateRoomTypeId(
  tx: Pick<PrismaClient, "roomType">,
  code: string,
): Promise<string> {
  const total = await tx.roomType.count();
  const seq = String(total + 1).padStart(4, "0");
  return `${code.toUpperCase()}-${seq}`;
}

export async function createRoomType(
  prisma: PrismaClient,
  input: {
    code: string;
    name: string;
    standardCapacity?: number;
    maxCapacity?: number;
    maxChildren?: number;
    requiredAccompanyingAdults?: number;
    maxExtraBeds?: number;
    defaultBedType?: string | null;
    allowedBedTypes?: string[];
  },
  actorId: string,
) {
  const defaultBedType = normaliseBedType(input.defaultBedType);
  const allowedBedTypes = normaliseBedTypeList(input.allowedBedTypes);
  assertDefaultWithinAllowed(defaultBedType, allowedBedTypes);
  const code = input.code.trim();
  const name = input.name.trim();
  if (!code || !name) throw new ValidationError("Give the room type a code and a name");
  if (input.standardCapacity != null && input.maxCapacity != null && input.maxCapacity < input.standardCapacity) {
    throw new ValidationError("The most guests can't be fewer than the usual number of guests");
  }

  return prisma.$transaction(async (tx) => {
    const id = await generateRoomTypeId(tx, code);
    const created = await tx.roomType.create({
      data: {
        id,
        code,
        name,
        ...(input.standardCapacity != null ? { standardCapacity: input.standardCapacity } : {}),
        ...(input.maxCapacity != null ? { maxCapacity: input.maxCapacity } : {}),
        ...(input.maxChildren != null ? { maxChildren: input.maxChildren } : {}),
        ...(input.requiredAccompanyingAdults != null ? { requiredAccompanyingAdults: input.requiredAccompanyingAdults } : {}),
        ...(input.maxExtraBeds != null ? { maxExtraBeds: input.maxExtraBeds } : {}),
        defaultBedType,
        allowedBedTypes,
      },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.ROOM_TYPE_CREATED",
      entityType: "RoomType",
      entityId: created.id,
      operation: "CREATE",
      payload: {
        code,
        name,
        capacity: {
          standardCapacity: created.standardCapacity,
          maxCapacity: created.maxCapacity,
          maxChildren: created.maxChildren,
          requiredAccompanyingAdults: created.requiredAccompanyingAdults,
          maxExtraBeds: created.maxExtraBeds,
        },
        beds: { defaultBedType, allowedBedTypes },
      },
    });
    return created;
  });
}

export async function deleteRoomType(prisma: PrismaClient, id: string, actorId: string) {
  const existing = await prisma.roomType.findUnique({
    where: { id },
    include: { _count: { select: { rooms: true, committedHolds: true } } },
  });
  if (!existing) throw new NotFoundError("RoomType");
  if (existing._count.rooms > 0) {
    throw new ValidationError("This room type still has rooms — move them to another type before deleting it");
  }
  if (existing._count.committedHolds > 0) {
    throw new ValidationError("Bookings still hold rooms of this type — it can't be deleted while they do");
  }

  return prisma.$transaction(async (tx) => {
    await tx.roomType.delete({ where: { id } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.ROOM_TYPE_DELETED",
      entityType: "RoomType",
      entityId: id,
      operation: "DELETE",
      payload: { code: existing.code, name: existing.name },
    });
    return { id, deleted: true };
  });
}

export async function updateRoomType(
  prisma: PrismaClient,
  id: string,
  input: {
    name?: string;
    standardCapacity?: number;
    maxCapacity?: number;
    maxChildren?: number;
    requiredAccompanyingAdults?: number;
    maxExtraBeds?: number;
    defaultBedType?: string | null;
    allowedBedTypes?: string[];
  },
  actorId: string,
) {
  const existing = await prisma.roomType.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("RoomType");
  // `undefined` leaves a bed field alone; the check runs on what the type will hold afterwards.
  const defaultBedType =
    input.defaultBedType === undefined ? undefined : normaliseBedType(input.defaultBedType);
  const allowedBedTypes =
    input.allowedBedTypes === undefined ? undefined : normaliseBedTypeList(input.allowedBedTypes);
  assertDefaultWithinAllowed(
    defaultBedType === undefined ? existing.defaultBedType : defaultBedType,
    allowedBedTypes === undefined ? existing.allowedBedTypes : allowedBedTypes,
  );
  const name = input.name?.trim();
  if (name !== undefined && !name) throw new ValidationError("The name can't be empty");
  // Enforce standard <= max even when only one of the two is being changed.
  const effectiveStandard = input.standardCapacity ?? existing.standardCapacity;
  const effectiveMax = input.maxCapacity ?? existing.maxCapacity;
  if (effectiveMax < effectiveStandard) {
    throw new ValidationError("The most guests can't be fewer than the usual number of guests");
  }

  return prisma.$transaction(async (tx) => {
    const updated = await tx.roomType.update({
      where: { id },
      data: {
        ...(name != null ? { name } : {}),
        ...(input.standardCapacity != null ? { standardCapacity: input.standardCapacity } : {}),
        ...(input.maxCapacity != null ? { maxCapacity: input.maxCapacity } : {}),
        ...(input.maxChildren != null ? { maxChildren: input.maxChildren } : {}),
        ...(input.requiredAccompanyingAdults != null ? { requiredAccompanyingAdults: input.requiredAccompanyingAdults } : {}),
        ...(input.maxExtraBeds != null ? { maxExtraBeds: input.maxExtraBeds } : {}),
        ...(defaultBedType !== undefined ? { defaultBedType } : {}),
        ...(allowedBedTypes !== undefined ? { allowedBedTypes } : {}),
      },
    });
    // A new usual setup is how this type's rooms are made up from now on: every room that
    // follows the type, sits in the OLD usual setup and holds no guest's change moves with it.
    // A room made up for a guest keeps it; the reset on departure takes it to the new usual.
    let roomsMoved = 0;
    if (defaultBedType !== undefined && defaultBedType !== existing.defaultBedType && defaultBedType) {
      const followers = await tx.room.findMany({
        where: { roomTypeId: id, defaultBedType: null, bedTypeSetForEntryId: null },
        select: { id: true, bedType: true, currentClaimState: true },
      });
      for (const r of followers) {
        if (GUEST_IN_ROOM.has(r.currentClaimState)) continue;
        if (r.bedType && r.bedType !== existing.defaultBedType) continue;
        await tx.room.update({
          where: { id: r.id },
          data: { bedType: defaultBedType, bedCount: defaultBedCountForBedType(defaultBedType) },
        });
        roomsMoved += 1;
      }
    }
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.ROOM_TYPE_UPDATED",
      entityType: "RoomType",
      entityId: id,
      operation: "UPDATE",
      payload: {
        fieldsChanged: Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined),
        ...(roomsMoved > 0 ? { roomsMadeUpInNewUsualSetup: roomsMoved } : {}),
      },
    });
    return updated;
  });
}

export async function listRooms(prisma: PrismaClient) {
  const rooms = await prisma.room.findMany({
    orderBy: [{ floorNumber: "asc" }, { roomNumber: "asc" }],
    include: {
      roomType: { select: { id: true, code: true, name: true, defaultBedType: true, allowedBedTypes: true } },
    },
  });
  // What each room can be made up as, and whether that is its own list or its type's — the
  // console prints this rather than re-deriving the rule (2026-09-19).
  return rooms.map((r) => ({
    ...r,
    effectiveAllowedBedTypes: effectiveAllowedBedTypes(r.allowedBedTypes, r.roomType.allowedBedTypes),
    allowedBedTypesSource: allowedBedTypesSource(r.allowedBedTypes, r.roomType.allowedBedTypes),
    usualBedType: usualBedTypeFor(r.defaultBedType, r.roomType.defaultBedType),
    usualBedTypeSource: r.defaultBedType ? ("ROOM" as const) : r.roomType.defaultBedType ? ("ROOM_TYPE" as const) : null,
  }));
}

export async function getDeficientCategories(prisma: PrismaClient) {
  const row = await getActiveConfigEntry(prisma, "deficientCondition.categories");
  return {
    configKey: "deficientCondition.categories",
    configValue: row?.configValue ?? [],
    isSystemDefault: row ? row.setBy === "actor-seed-system" : true,
    effectiveFrom: row?.effectiveFrom ?? null,
  };
}

export async function setDeficientCategories(
  prisma: PrismaClient,
  configValue: unknown,
  actorId: string,
  notes?: string | null,
) {
  return prisma.$transaction((tx) =>
    supersedeConfigurationEntry(tx, {
      configKey: "deficientCondition.categories",
      configValue: configValue as never,
      actorId,
      notes,
    }),
  );
}

export async function getRoom(prisma: PrismaClient, id: string) {
  const room = await prisma.room.findUnique({
    where: { id },
    include: { roomType: true },
  });
  if (!room) throw new NotFoundError("Room");
  return room;
}

export async function createRoom(
  prisma: PrismaClient,
  input: {
    roomNumber: string;
    roomTypeId: string;
    floorNumber?: number | null;
    /** Physical bed setup — one of ROOM_BED_TYPES; validated, not free-form. */
    bedType?: string | null;
    bedCount?: number | null;
    allowedBedTypes?: string[];
    /** This room's own usual setup; null/omitted = follow its room type. */
    defaultBedType?: string | null;
    isShadowInventory?: boolean;
  },
  actorId: string,
) {
  const roomNumber = input.roomNumber.trim();
  if (!roomNumber) throw new ValidationError("Give the room its number");

  const roomType = await prisma.roomType.findUnique({ where: { id: input.roomTypeId } });
  if (!roomType) throw new NotFoundError("RoomType");

  // Same vocabulary and same "TWIN = 2 beds" default as the desk's own bed-type endpoint
  // (2026-09-07). A new room with no setup stated starts in its type's USUAL setup
  // (2026-09-19) and must be one it is allowed to take.
  const allowedBedTypes = normaliseBedTypeList(input.allowedBedTypes);
  const ownUsual = normaliseBedType(input.defaultBedType);
  const allowedForRoom = effectiveAllowedBedTypes(allowedBedTypes, roomType.allowedBedTypes);
  const usual = usualBedTypeFor(ownUsual, roomType.defaultBedType);
  if (usual) assertUsualWithinAllowed(roomNumber, usual, allowedForRoom);
  const bedType = normaliseBedType(input.bedType) ?? usual;
  if (bedType) assertBedTypeAllowedForRoom(roomNumber, bedType, allowedForRoom);
  const bedCount = bedType ? (input.bedCount ?? defaultBedCountForBedType(bedType)) : null;
  if (bedCount != null) assertValidBedCount(bedCount);

  // Friendly pre-check so the operator sees "Room 201 already exists" instead of a
  // Prisma P2002 unique-constraint violation surfacing as "Internal server error".
  const conflict = await prisma.room.findUnique({ where: { roomNumber } });
  if (conflict) {
    throw new ValidationError(
      `There is already a Room ${roomNumber} — pick another number, or edit that room`,
    );
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const created = await tx.room.create({
        data: {
          roomNumber,
          roomTypeId: input.roomTypeId,
          floorNumber: input.floorNumber ?? null,
          bedType,
          bedCount,
          allowedBedTypes,
          defaultBedType: ownUsual,
          currentClaimState: InventoryClaimState.FREE,
          physicalState: RoomPhysicalState.AVAILABLE_CLEAN,
          isShadowInventory: input.isShadowInventory ?? false,
          isDeficient: false,
          isUnderMaintenance: false,
          isBlocked: false,
        },
        include: { roomType: { select: { id: true, code: true, name: true } } },
      });
      await writeAdminAuditEvent(tx, {
        actorId,
        eventType: "ADMIN.ROOM_CREATED",
        entityType: "Room",
        entityId: created.id,
        operation: "CREATE",
        payload: { roomNumber, roomTypeId: input.roomTypeId, bedType, bedCount, allowedBedTypes, defaultBedType: ownUsual },
      });
      return created;
    });
  } catch (e) {
    // Race-condition fallback: pre-check passed but another concurrent create won.
    if (e && typeof e === "object" && (e as { code?: string }).code === "P2002") {
      throw new ValidationError(
        `There is already a Room ${roomNumber} — pick another number, or edit that room`,
      );
    }
    throw e;
  }
}

export async function deactivateRoom(prisma: PrismaClient, id: string, actorId: string, blockedReason?: string | null) {
  return updateRoom(prisma, id, { isBlocked: true, blockedReason: blockedReason ?? "Deactivated via admin console" }, actorId);
}

export async function deleteRoom(prisma: PrismaClient, id: string, actorId: string) {
  const existing = await prisma.room.findUnique({
    where: { id },
    include: {
      _count: {
        select: {
          roomAssignments: true,
          speculativeHolds: true,
          // Only OPEN (UNRESOLVED) deficient records should block deletion. Resolved historical
          // records are bookkeeping; the lifecycle is preserved in trace_events.
          deficientConditionRecords: { where: { status: { not: "RESOLVED" } } },
          claimStateEvents: true,
        },
      },
    },
  });
  if (!existing) throw new NotFoundError("Room");
  if (existing.currentClaimState !== InventoryClaimState.FREE) {
    throw new ValidationError("A booking holds this room — switch it off instead of deleting it");
  }
  if (existing._count.roomAssignments > 0) {
    throw new ValidationError("Guests have stayed in this room — switch it off instead of deleting it");
  }
  if (existing._count.speculativeHolds > 0) {
    throw new ValidationError("A booking has a provisional block on this room — it can't be deleted while it does");
  }
  if (existing._count.deficientConditionRecords > 0) {
    throw new ValidationError("This room has a fault not yet put right — resolve it before deleting the room");
  }

  return prisma.$transaction(async (tx) => {
    // Cascade-delete the now-empty bookkeeping rows (all resolved, by the guard above).
    await tx.deficientConditionRecord.deleteMany({ where: { roomId: id } });
    await tx.roomClaimStateEvent.deleteMany({ where: { roomId: id } });
    await tx.room.delete({ where: { id } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.ROOM_DELETED",
      entityType: "Room",
      entityId: id,
      operation: "DELETE",
      payload: { roomNumber: existing.roomNumber },
    });
    return { id, deleted: true };
  });
}

export async function updateRoom(
  prisma: PrismaClient,
  id: string,
  input: Partial<{ roomNumber: string; roomTypeId: string; floorNumber: number | null; bedType: string | null; bedCount: number | null; allowedBedTypes: string[]; defaultBedType: string | null; isShadowInventory: boolean; isBlocked: boolean; blockedReason: string | null }>,
  actorId: string,
) {
  const existing = await prisma.room.findUnique({ where: { id }, include: { roomType: true } });
  if (!existing) throw new NotFoundError("Room");

  // Validate roomNumber change — must be non-empty and not collide with another room.
  let newRoomNumber: string | undefined;
  if (input.roomNumber !== undefined) {
    newRoomNumber = input.roomNumber.trim();
    if (!newRoomNumber) throw new ValidationError("Give the room its number");
    if (newRoomNumber !== existing.roomNumber) {
      const conflict = await prisma.room.findUnique({ where: { roomNumber: newRoomNumber } });
      if (conflict) {
        throw new ValidationError(
          `There is already a Room ${newRoomNumber} — pick another number`,
        );
      }
    }
  }

  // Validate roomTypeId change.
  let nextType = existing.roomType;
  if (input.roomTypeId !== undefined && input.roomTypeId !== existing.roomTypeId) {
    const roomType = await prisma.roomType.findUnique({ where: { id: input.roomTypeId } });
    if (!roomType) throw new NotFoundError("RoomType");
    nextType = roomType;
  }
  const allowedBedTypes =
    input.allowedBedTypes === undefined ? undefined : normaliseBedTypeList(input.allowedBedTypes);
  const ownUsual = input.defaultBedType === undefined ? undefined : normaliseBedType(input.defaultBedType);

  // Bed setup (2026-09-07). `undefined` leaves it alone; explicit null clears it. A changed
  // bed type re-derives the count when the caller didn't state one, so an admin switching a
  // room to TWIN gets the 2 beds the desk endpoint would have given it — the count is a
  // consequence of the setup, and leaving the old one behind would say "1 twin bed".
  let bedType: RoomBedType | null | undefined;
  let bedCount: number | null | undefined = input.bedCount;
  if (input.bedType !== undefined) {
    bedType = normaliseBedType(input.bedType);
    if (bedType && bedType !== existing.bedType && input.bedCount === undefined) {
      bedCount = defaultBedCountForBedType(bedType);
    }
    if (bedType === null) bedCount = null;
  }
  if (bedCount != null) assertValidBedCount(bedCount);
  const allowedAfter = effectiveAllowedBedTypes(allowedBedTypes ?? existing.allowedBedTypes, nextType.allowedBedTypes);
  const usualBefore = usualBedTypeFor(existing.defaultBedType, existing.roomType.defaultBedType);
  const usualAfter = usualBedTypeFor(ownUsual === undefined ? existing.defaultBedType : ownUsual, nextType.defaultBedType);
  const touchesUsual = ownUsual !== undefined || nextType.id !== existing.roomTypeId || allowedBedTypes !== undefined;
  if (touchesUsual && usualAfter) {
    assertUsualWithinAllowed(newRoomNumber ?? existing.roomNumber, usualAfter, allowedAfter);
  }
  // A changed usual setup is how the room is made up from now on — unless a guest is in it; the
  // reset on their departure takes it there. It also retires any guest's change still recorded.
  let resetToUsual = false;
  if (
    usualAfter &&
    usualAfter !== usualBefore &&
    input.bedType === undefined &&
    !GUEST_IN_ROOM.has(existing.currentClaimState)
  ) {
    bedType = usualAfter;
    bedCount = defaultBedCountForBedType(usualAfter);
    resetToUsual = true;
  }
  // The setup the room will be in must be one it can take — checked only when the setup, the
  // room's own list or its type is what changed, so an unrelated edit never trips on an
  // existing room the admin narrowed earlier.
  const touchesBeds = input.bedType !== undefined || allowedBedTypes !== undefined || nextType.id !== existing.roomTypeId || resetToUsual;
  const finalBedType = bedType === undefined ? existing.bedType : bedType;
  if (touchesBeds && finalBedType) {
    assertBedTypeAllowedForRoom(
      newRoomNumber ?? existing.roomNumber,
      finalBedType,
      effectiveAllowedBedTypes(allowedBedTypes ?? existing.allowedBedTypes, nextType.allowedBedTypes),
    );
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const updated = await tx.room.update({
        where: { id },
        data: {
          roomNumber: newRoomNumber,
          roomTypeId: input.roomTypeId,
          floorNumber: input.floorNumber,
          bedType,
          bedCount,
          allowedBedTypes,
          ...(ownUsual !== undefined ? { defaultBedType: ownUsual } : {}),
          ...(resetToUsual ? { bedTypeSetForEntryId: null } : {}),
          isShadowInventory: input.isShadowInventory,
          isBlocked: input.isBlocked,
          blockedReason: input.blockedReason === undefined ? undefined : input.blockedReason?.trim() || null,
        },
        include: { roomType: { select: { id: true, code: true, name: true } } },
      });
      await writeAdminAuditEvent(tx, {
        actorId,
        eventType: "ADMIN.ROOM_UPDATED",
        entityType: "Room",
        entityId: id,
        operation: "UPDATE",
        payload: { fieldsChanged: Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined) },
      });
      return updated;
    });
  } catch (e) {
    if (e && typeof e === "object" && (e as { code?: string }).code === "P2002") {
      throw new ValidationError(
        `There is already a Room ${newRoomNumber ?? input.roomNumber} — pick another number`,
      );
    }
    throw e;
  }
}

export async function listSpaces(prisma: PrismaClient) {
  return prisma.space.findMany({ orderBy: [{ sortOrder: "asc" }, { code: "asc" }] });
}

/** A hall's own rates and terms (2026-12-10): null rate = not offered that way. */
export type SpaceRatesInput = Partial<{
  fullDayRate: number | string | null;
  halfDayRate: number | string | null;
  hourlyRate: number | string | null;
  turnaroundMinutes: number;
  comesWith: string | null;
  sortOrder: number;
}>;

function hallMoney(v: number | string | null | undefined, what: string): Prisma.Decimal | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const d = new Prisma.Decimal(v);
  if (d.isNegative()) throw new ValidationError(`${what} cannot be below zero`);
  if (!d.toDecimalPlaces(2).equals(d)) throw new ValidationError(`${what} has more than two decimals — the smallest amount is Nu 0.01`);
  return d;
}

function hallTerms(input: SpaceRatesInput) {
  return {
    fullDayRate: hallMoney(input.fullDayRate, "The full-day rate"),
    halfDayRate: hallMoney(input.halfDayRate, "The half-day rate"),
    hourlyRate: hallMoney(input.hourlyRate, "The hourly rate"),
    turnaroundMinutes: input.turnaroundMinutes,
    comesWith: input.comesWith === undefined ? undefined : input.comesWith?.trim() || null,
    sortOrder: input.sortOrder,
  };
}

/** What an audit line keeps of a hall: the fields an admin changes, as words and figures. */
const hallSnapshot = (s: {
  name: string; capacity: number; isAvailable: boolean; fullDayRate: Prisma.Decimal | null; halfDayRate: Prisma.Decimal | null;
  hourlyRate: Prisma.Decimal | null; turnaroundMinutes: number; comesWith: string | null;
}) => ({
  name: s.name, capacity: s.capacity, isAvailable: s.isAvailable,
  fullDayRate: s.fullDayRate?.toFixed(2) ?? null, halfDayRate: s.halfDayRate?.toFixed(2) ?? null, hourlyRate: s.hourlyRate?.toFixed(2) ?? null,
  turnaroundMinutes: s.turnaroundMinutes, comesWith: s.comesWith,
});

export async function createSpace(
  prisma: PrismaClient,
  input: { code: string; name: string; spaceType?: string; capacity?: number; defaultCapacity?: number } & SpaceRatesInput,
  actorId: string,
) {
  const code = input.code.trim();
  const name = input.name.trim();
  if (!code || !name) throw new ValidationError("Give the space a code and a name");

  return prisma.$transaction(async (tx) => {
    const created = await tx.space.create({
      data: {
        code,
        name,
        spaceType: input.spaceType?.trim() || "HALL",
        capacity: input.capacity ?? 0,
        defaultCapacity: input.defaultCapacity ?? input.capacity ?? 0,
        seatingConfigurations: [],
        isAvailable: true,
        ...Object.fromEntries(Object.entries(hallTerms(input)).filter(([, v]) => v !== undefined)),
      },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.SPACE_CREATED",
      entityType: "Space",
      entityId: created.id,
      operation: "CREATE",
      payload: { code, ...hallSnapshot(created) },
    });
    return created;
  });
}

export async function deleteSpace(prisma: PrismaClient, id: string, actorId: string) {
  const existing = await prisma.space.findUnique({
    where: { id },
    include: {
      _count: { select: { speculativeHolds: true } },
      allocations: { where: { state: { not: SpaceAllocationState.RELEASED } }, select: { id: true } },
    },
  });
  if (!existing) throw new NotFoundError("Space");
  if (existing.allocations.length > 0) {
    throw new ValidationError("A booking has this space — it can't be deleted while it does");
  }
  if (existing._count.speculativeHolds > 0) {
    throw new ValidationError("A booking has a provisional block on this space — it can't be deleted while it does");
  }

  return prisma.$transaction(async (tx) => {
    await tx.space.delete({ where: { id } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.SPACE_DELETED",
      entityType: "Space",
      entityId: id,
      operation: "DELETE",
      payload: { code: existing.code, name: existing.name },
    });
    return { id, deleted: true };
  });
}

export async function updateSpace(
  prisma: PrismaClient,
  id: string,
  input: Partial<{ name: string; spaceType: string; capacity: number; isAvailable: boolean }> & SpaceRatesInput,
  actorId: string,
) {
  const existing = await prisma.space.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("Space");
  const terms = hallTerms(input);

  return prisma.$transaction(async (tx) => {
    const updated = await tx.space.update({
      where: { id },
      data: {
        name: input.name?.trim(),
        spaceType: input.spaceType?.trim(),
        capacity: input.capacity,
        isAvailable: input.isAvailable,
        ...terms,
      },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.SPACE_UPDATED",
      entityType: "Space",
      entityId: id,
      operation: "UPDATE",
      payload: {
        fieldsChanged: Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined),
        from: hallSnapshot(existing),
        to: hallSnapshot(updated),
      },
    });
    return updated;
  });
}

/** Mark a room as deficient. Category must be one of the active `deficientCondition.categories`. */
export async function markRoomDeficient(
  prisma: PrismaClient,
  roomId: string,
  input: { category: string; description: string; resolutionDeadline?: string | Date },
  actorId: string,
) {
  const description = input.description?.trim();
  if (!description) throw new ValidationError("Say what the fault is");

  const room = await prisma.room.findUnique({ where: { id: roomId } });
  if (!room) throw new NotFoundError("Room");
  if (room.isDeficient) throw new ValidationError(`Room ${room.roomNumber} already has a fault reported`);
  if (room.isBlocked) throw new ValidationError(`Room ${room.roomNumber} is already out of order`);

  // Validate the category against the admin-managed categories config.
  const catsRow = await getActiveConfigEntry(prisma, "deficientCondition.categories");
  const allowed = Array.isArray(catsRow?.configValue)
    ? (catsRow!.configValue as Array<{ code: string; isActive?: boolean }>).filter((c) => c.isActive !== false).map((c) => c.code)
    : [];
  if (allowed.length && !allowed.includes(input.category)) {
    throw new ValidationError(`"${input.category}" is not one of the kinds of fault — pick one from the list`);
  }

  // Policy registry override: `registry.deficientResolution.deadlineHours` takes precedence over
  // the legacy `deficientResolution.deadlineHours` ConfigurationEntry. Defaults to 48h if neither.
  const deficientPolicy = await getRegistryPolicy(prisma, "registry.deficientResolution.deadlineHours");
  const registryHours =
    deficientPolicy && deficientPolicy.enabled !== false && typeof deficientPolicy.hours === "number"
      ? (deficientPolicy.hours as number)
      : null;
  const deadlineRow = registryHours === null ? await getActiveConfigEntry(prisma, "deficientResolution.deadlineHours") : null;
  const defaultHours = registryHours ?? Number(deadlineRow?.configValue ?? 48);
  const now = new Date();
  const deadline = input.resolutionDeadline ? new Date(input.resolutionDeadline) : new Date(now.getTime() + defaultHours * 3600 * 1000);
  if (Number.isNaN(deadline.getTime()) || deadline.getTime() <= now.getTime()) {
    throw new ValidationError("The date to put it right by must be in the future");
  }

  return prisma.$transaction(async (tx) => {
    const record = await tx.deficientConditionRecord.create({
      data: {
        roomId,
        category: input.category as any,
        description,
        detectedAt: now,
        detectedBy: actorId,
        resolutionDeadline: deadline,
        status: "UNRESOLVED",
        // This route is L4-only, and L4 is a verifying authority — a fault raised here is
        // confirmed on arrival rather than queued for someone to re-confirm. Reports from the
        // operational surface follow the same rule for L2+; only L1 reports await verification.
        verificationStatus: "VERIFIED",
        verifiedAt: now,
        verifiedBy: actorId,
      },
    });
    const updatedRoom = await tx.room.update({
      where: { id: roomId },
      data: {
        isDeficient: true,
        deficientConditionCategory: input.category as any,
        deficientSince: now,
        deficientDeadline: deadline,
        updatedAt: now,
      },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ROOM.MARKED_DEFICIENT",
      entityType: "Room",
      entityId: roomId,
      operation: "UPDATE",
      payload: {
        roomNumber: updatedRoom.roomNumber,
        category: input.category,
        description,
        resolutionDeadline: deadline.toISOString(),
        deficientConditionRecordId: record.id,
      },
    });
    return { room: updatedRoom, record };
  });
}

/** Resolve the latest unresolved deficient record on a room and clear its deficient state. */
export async function resolveRoomDeficient(
  prisma: PrismaClient,
  roomId: string,
  actorId: string,
  resolutionNotes?: string,
) {
  const room = await prisma.room.findUnique({ where: { id: roomId } });
  if (!room) throw new NotFoundError("Room");
  if (!room.isDeficient) throw new ValidationError(`Room ${room.roomNumber} has no fault reported`);

  const open = await prisma.deficientConditionRecord.findFirst({
    where: { roomId, status: "UNRESOLVED" },
    orderBy: { detectedAt: "desc" },
  });
  if (!open) throw new NotFoundError("DeficientConditionRecord");

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const record = await tx.deficientConditionRecord.update({
      where: { id: open.id },
      data: { status: "RESOLVED", resolvedAt: now, resolvedBy: actorId, resolutionNotes: resolutionNotes?.trim() || null },
    });
    const updatedRoom = await tx.room.update({
      where: { id: roomId },
      data: { isDeficient: false, deficientConditionCategory: null, deficientSince: null, deficientDeadline: null, updatedAt: now },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ROOM.DEFICIENT_RESOLVED",
      entityType: "Room",
      entityId: roomId,
      operation: "UPDATE",
      payload: { roomNumber: updatedRoom.roomNumber, deficientConditionRecordId: record.id, resolutionNotes: resolutionNotes?.trim() ?? null },
    });
    return { room: updatedRoom, record };
  });
}

/** Reactivate a previously deactivated (blocked) room. Clears the block. */
export async function reactivateRoom(prisma: PrismaClient, roomId: string, actorId: string) {
  const room = await prisma.room.findUnique({ where: { id: roomId } });
  if (!room) throw new NotFoundError("Room");
  if (!room.isBlocked) throw new ValidationError(`Room ${room.roomNumber} is not out of order`);

  return prisma.$transaction(async (tx) => {
    const updated = await tx.room.update({
      where: { id: roomId },
      data: { isBlocked: false, blockedReason: null, updatedAt: new Date() },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ROOM.REACTIVATED",
      entityType: "Room",
      entityId: roomId,
      operation: "UPDATE",
      payload: { roomNumber: updated.roomNumber },
    });
    return updated;
  });
}
