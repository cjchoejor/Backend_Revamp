/**
 * Admin › Outlets & tills (2026-12-04, POS integration; operator: "if new outlet is opened, it can
 * handle that without having to write the database"). Not in ACIG — the operator's own request; story
 * in docs/claude-notes/pos.md.
 *
 * An outlet is a row (the main restaurant, the Kharpandi canteen, …) with its own menu, bills and
 * bill header; a till is a tablet at an outlet, paired once with a code (lib/pos-till-auth.ts). Every
 * write is audited in its own transaction; an outlet is snapshotted before an edit. A till is not
 * (restoring an old till row would bring back a revoked key) — its edits carry before and after.
 */
import { FolioLineType, Prisma, type PrismaClient } from "@prisma/client";
import { captureSnapshotTx } from "../../lib/admin/entity-version-snapshot.js";
import { cleanContactEmail } from "../../lib/admin/contact-list.js";
import { writeAdminAuditEvent } from "../../lib/admin/write-admin-audit.js";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { cleanPhone } from "../../lib/phone-numbers.js";
import { PAIRING_CODE_MINUTES, hashPairingCode, newPairingCode } from "../../lib/pos-till-auth.js";
import { allocateReadableId } from "../../lib/readable-id.js";
import { loadIdPrefixAssignments } from "./id-prefix-admin-service.js";

type Db = PrismaClient;

// ── Outlets ────────────────────────────────────────────────────────────────────────────────────

export type OutletInput = {
  code?: string;
  name?: string;
  legacyName?: string | null;
  lineType?: string;
  allowsRoomCharges?: boolean;
  billTitle?: string | null;
  address?: string | null;
  phone?: string | null;
  email?: string | null;
  gstTpn?: string | null;
  isActive?: boolean;
  sortOrder?: number;
};

const LINE_TYPES = new Set<string>([FolioLineType.F_AND_B, FolioLineType.SERVICE, FolioLineType.OTHER]);
const opt = (v: string | null | undefined, max = 200) => {
  const s = (v ?? "").trim().replace(/\s+/g, " ");
  return s ? s.slice(0, max) : null;
};

function outletColumns(input: OutletInput, creating: boolean) {
  const data: Prisma.PosOutletUncheckedUpdateInput = {};
  if (input.code !== undefined || creating) {
    const code = (input.code ?? "").trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{1,19}$/.test(code)) throw new ValidationError("The outlet's code is 2 to 20 capital letters or digits, like MAIN or KHARPANDI");
    data.code = code;
  }
  if (input.name !== undefined || creating) {
    const name = opt(input.name, 80);
    if (!name) throw new ValidationError("Type the outlet's name");
    data.name = name;
  }
  if (input.legacyName !== undefined) data.legacyName = opt(input.legacyName, 120);
  if (input.lineType !== undefined) {
    if (!LINE_TYPES.has(input.lineType)) throw new ValidationError("Its room charges post as food and beverage, a service, or other");
    data.lineType = input.lineType as FolioLineType;
  }
  if (input.allowsRoomCharges !== undefined) data.allowsRoomCharges = input.allowsRoomCharges;
  if (input.billTitle !== undefined) data.billTitle = opt(input.billTitle, 120);
  if (input.address !== undefined) data.address = opt(input.address, 300);
  if (input.phone !== undefined) data.phone = cleanPhone(input.phone, "The outlet's phone");
  if (input.email !== undefined) data.email = cleanContactEmail(input.email, "The outlet's");
  if (input.gstTpn !== undefined) data.gstTpn = opt(input.gstTpn, 40);
  if (input.isActive !== undefined) data.isActive = input.isActive;
  if (input.sortOrder !== undefined) data.sortOrder = Math.max(0, Math.min(999, Math.round(input.sortOrder)));
  return data;
}

async function refuseTakenOutletNames(db: Db | Prisma.TransactionClient, data: Prisma.PosOutletUncheckedUpdateInput, selfId?: string) {
  if (typeof data.code === "string") {
    const other = await db.posOutlet.findUnique({ where: { code: data.code }, select: { id: true, name: true } });
    if (other && other.id !== selfId) throw new ValidationError(`The code ${data.code} is already the outlet "${other.name}"'s`);
  }
  if (typeof data.legacyName === "string") {
    const other = await db.posOutlet.findUnique({ where: { legacyName: data.legacyName }, select: { id: true, name: true } });
    if (other && other.id !== selfId) throw new ValidationError(`"${data.legacyName}" is already the outlet "${other.name}"'s name on the old server`);
  }
}

export async function listOutlets(prisma: Db) {
  const outlets = await prisma.posOutlet.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
  const [tills, items, bills] = await Promise.all([
    prisma.posTill.groupBy({ by: ["outletId"], where: { isActive: true }, _count: { _all: true } }),
    prisma.posMenuItem.groupBy({ by: ["outletId"], where: { isActive: true }, _count: { _all: true } }),
    prisma.posBill.groupBy({ by: ["outletId"], _count: { _all: true }, _max: { settledAt: true } }),
  ]);
  const count = <T extends { outletId: string; _count: { _all: number } }>(rows: T[], id: string) => rows.find((r) => r.outletId === id)?._count._all ?? 0;
  return outlets.map((o) => ({
    ...o,
    tills: count(tills, o.id),
    menuItems: count(items, o.id),
    bills: count(bills, o.id),
    lastBillAt: bills.find((b) => b.outletId === o.id)?._max.settledAt ?? null,
  }));
}

export async function createOutlet(prisma: Db, actorId: string, input: OutletInput) {
  const data = outletColumns(input, true);
  await refuseTakenOutletNames(prisma, data);
  return prisma.$transaction(async (tx) => {
    const id = await allocateReadableId(tx, "POS_OUTLET");
    const outlet = await tx.posOutlet.create({
      data: { ...(data as Prisma.PosOutletUncheckedCreateInput), id, createdBy: actorId, updatedBy: actorId },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_OUTLET_CREATED",
      entityType: "PosOutlet",
      entityId: id,
      operation: "CREATE",
      payload: { after: outlet },
    });
    return outlet;
  });
}

export async function updateOutlet(prisma: Db, actorId: string, id: string, input: OutletInput) {
  const before = await prisma.posOutlet.findUnique({ where: { id } });
  if (!before) throw new NotFoundError("Outlet");
  const data = outletColumns(input, false);
  if (typeof data.code === "string" && data.code !== before.code) {
    const bills = await prisma.posBill.count({ where: { outletId: id } });
    if (bills > 0) throw new ValidationError(`${before.name} already has bills — its code stays ${before.code}`);
  }
  await refuseTakenOutletNames(prisma, data, id);
  return prisma.$transaction(async (tx) => {
    await captureSnapshotTx(tx, { entityType: "PosOutlet", entityId: id, actorId });
    const after = await tx.posOutlet.update({ where: { id }, data: { ...data, updatedBy: actorId } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_OUTLET_UPDATED",
      entityType: "PosOutlet",
      entityId: id,
      operation: "UPDATE",
      payload: { before, after },
    });
    return after;
  });
}

// ── Tills ──────────────────────────────────────────────────────────────────────────────────────

/** A till as the admin sees it: never its key or code hashes. */
function tillWire(t: Prisma.PosTillGetPayload<{ include: { outlet: { select: { name: true; code: true } } } }>) {
  return {
    id: t.id,
    name: t.name,
    outletId: t.outletId,
    outletName: t.outlet.name,
    outletCode: t.outlet.code,
    billPrefix: t.billPrefix,
    paired: !!t.keyHash && !t.revokedAt,
    pairedAt: t.pairedAt,
    revokedAt: t.revokedAt,
    pairingWaitingUntil: t.pairingCodeHash && t.pairingExpiresAt && t.pairingExpiresAt.getTime() > Date.now() ? t.pairingExpiresAt : null,
    lastSeenAt: t.lastSeenAt,
    appVersion: t.appVersion,
    deviceName: t.deviceName,
    clockSkewSeconds: t.clockSkewSeconds,
    isActive: t.isActive,
    createdAt: t.createdAt,
  };
}

const TILL_INCLUDE = { outlet: { select: { name: true, code: true } } } as const;

export async function listTills(prisma: Db) {
  const tills = await prisma.posTill.findMany({ include: TILL_INCLUDE, orderBy: [{ outletId: "asc" }, { name: "asc" }] });
  const bills = await prisma.posBill.groupBy({ by: ["tillId"], _count: { _all: true }, _max: { receivedAt: true } });
  return tills.map((t) => {
    const b = bills.find((x) => x.tillId === t.id);
    return { ...tillWire(t), bills: b?._count._all ?? 0, lastBillReceivedAt: b?._max.receivedAt ?? null };
  });
}

async function checkBillPrefix(prisma: Db, raw: string, selfId?: string): Promise<string> {
  const prefix = (raw ?? "").trim().toUpperCase();
  if (!/^[A-Z]{2,4}$/.test(prefix)) throw new ValidationError("A bill prefix is 2 to 4 capital letters, like FNB or KHP");
  const pms = await loadIdPrefixAssignments(prisma);
  const clash = Object.entries(pms).find(([, p]) => p === prefix);
  if (clash) throw new ValidationError(`${prefix} is the PMS's own prefix for ${clash[0].toLowerCase().replace(/_/g, " ")} numbers — pick another`);
  const other = await prisma.posTill.findUnique({ where: { billPrefix: prefix }, select: { id: true, name: true } });
  if (other && other.id !== selfId) throw new ValidationError(`${prefix} is already the till "${other.name}"'s prefix — every till needs its own`);
  return prefix;
}

function issueCode() {
  const code = newPairingCode();
  return { code, hash: hashPairingCode(code), expiresAt: new Date(Date.now() + PAIRING_CODE_MINUTES * 60_000) };
}

export async function createTill(prisma: Db, actorId: string, input: { outletId: string; name: string; billPrefix: string }) {
  const outlet = await prisma.posOutlet.findUnique({ where: { id: input.outletId }, select: { id: true, isActive: true, name: true } });
  if (!outlet) throw new NotFoundError("Outlet");
  if (!outlet.isActive) throw new ValidationError(`${outlet.name} is switched off — switch it on first`);
  const name = opt(input.name, 80);
  if (!name) throw new ValidationError("Type the till's name, like Restaurant tablet 1");
  const billPrefix = await checkBillPrefix(prisma, input.billPrefix);
  const pairing = issueCode();
  const till = await prisma.$transaction(async (tx) => {
    const id = await allocateReadableId(tx, "POS_TILL");
    const created = await tx.posTill.create({
      data: { id, outletId: outlet.id, name, billPrefix, pairingCodeHash: pairing.hash, pairingExpiresAt: pairing.expiresAt, createdBy: actorId },
      include: TILL_INCLUDE,
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_TILL_CREATED",
      entityType: "PosTill",
      entityId: id,
      operation: "CREATE",
      payload: { after: tillWire(created) },
    });
    return created;
  });
  return { till: tillWire(till), pairingCode: pairing.code, pairingExpiresAt: pairing.expiresAt };
}

/** A new one-time code. The till's current key (if any) keeps working until the tablet pairs again. */
export async function issuePairingCode(prisma: Db, actorId: string, tillId: string) {
  const till = await prisma.posTill.findUnique({ where: { id: tillId }, include: TILL_INCLUDE });
  if (!till) throw new NotFoundError("Till");
  if (!till.isActive) throw new ValidationError(`${till.name} is switched off — switch it on first`);
  const pairing = issueCode();
  await prisma.$transaction(async (tx) => {
    await tx.posTill.update({ where: { id: tillId }, data: { pairingCodeHash: pairing.hash, pairingExpiresAt: pairing.expiresAt } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_TILL_PAIRING_CODE_ISSUED",
      entityType: "PosTill",
      entityId: tillId,
      operation: "UPDATE",
      payload: { till: till.name, expiresAt: pairing.expiresAt.toISOString() },
    });
  });
  return { pairingCode: pairing.code, pairingExpiresAt: pairing.expiresAt };
}

/** Ends the till's key at once: its next upload is refused until it is paired again. */
export async function revokeTill(prisma: Db, actorId: string, tillId: string) {
  const before = await prisma.posTill.findUnique({ where: { id: tillId }, include: TILL_INCLUDE });
  if (!before) throw new NotFoundError("Till");
  const after = await prisma.$transaction(async (tx) => {
    const updated = await tx.posTill.update({
      where: { id: tillId },
      data: { keyHash: null, revokedAt: new Date(), revokedBy: actorId, pairingCodeHash: null, pairingExpiresAt: null },
      include: TILL_INCLUDE,
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_TILL_REVOKED",
      entityType: "PosTill",
      entityId: tillId,
      operation: "UPDATE",
      payload: { before: tillWire(before), after: tillWire(updated) },
    });
    return updated;
  });
  return tillWire(after);
}

export async function updateTill(prisma: Db, actorId: string, tillId: string, input: { name?: string; billPrefix?: string; isActive?: boolean }) {
  const before = await prisma.posTill.findUnique({ where: { id: tillId }, include: TILL_INCLUDE });
  if (!before) throw new NotFoundError("Till");
  const data: Prisma.PosTillUncheckedUpdateInput = {};
  if (input.name !== undefined) {
    const name = opt(input.name, 80);
    if (!name) throw new ValidationError("Type the till's name");
    data.name = name;
  }
  if (input.billPrefix !== undefined && input.billPrefix.trim().toUpperCase() !== before.billPrefix) {
    const bills = await prisma.posBill.count({ where: { tillId } });
    if (bills > 0) throw new ValidationError(`${before.name} has already sent bills numbered ${before.billPrefix}-… — its prefix stays`);
    data.billPrefix = await checkBillPrefix(prisma, input.billPrefix, tillId);
  }
  if (input.isActive !== undefined) data.isActive = input.isActive;
  const after = await prisma.$transaction(async (tx) => {
    const updated = await tx.posTill.update({ where: { id: tillId }, data, include: TILL_INCLUDE });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_TILL_UPDATED",
      entityType: "PosTill",
      entityId: tillId,
      operation: "UPDATE",
      payload: { before: tillWire(before), after: tillWire(updated) },
    });
    return updated;
  });
  return tillWire(after);
}

// ── Deleting ───────────────────────────────────────────────────────────────────────────────────
// Operator, 2026-12-05: "we need delete option in admin console". An outlet or a till made by
// mistake (or for a test) can be deleted while it has no bills. A bill is the restaurant's money
// record — one charged to a room is the source of a line on a guest's folio — so an outlet or a till
// that has sent any is kept: unpair it and switch it off instead. Every delete is audited with the row
// as it was.

/** Deletes a till that has never sent a bill. */
export async function deleteTill(prisma: Db, actorId: string, tillId: string) {
  const till = await prisma.posTill.findUnique({ where: { id: tillId }, include: TILL_INCLUDE });
  if (!till) throw new NotFoundError("Till");
  const bills = await prisma.posBill.count({ where: { tillId } });
  if (bills > 0) {
    throw new ValidationError(
      `${till.name} has sent ${bills} bill${bills === 1 ? "" : "s"} — they are the restaurant's records, so the till is kept. Unpair it and switch it off instead`,
    );
  }
  await prisma.$transaction(async (tx) => {
    await tx.posTill.delete({ where: { id: tillId } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_TILL_DELETED",
      entityType: "PosTill",
      entityId: tillId,
      operation: "DELETE",
      payload: { before: tillWire(till) },
    });
  });
  return { deleted: tillId, name: till.name };
}

/** Deletes an outlet that has no bills, with its tills (none has sent a bill) and its menu. */
export async function deleteOutlet(prisma: Db, actorId: string, outletId: string) {
  const outlet = await prisma.posOutlet.findUnique({ where: { id: outletId } });
  if (!outlet) throw new NotFoundError("Outlet");
  const bills = await prisma.posBill.count({ where: { outletId } });
  if (bills > 0) {
    throw new ValidationError(
      `${outlet.name} has ${bills} bill${bills === 1 ? "" : "s"} — they are the restaurant's records, so the outlet is kept. Switch it off instead`,
    );
  }
  const tills = await prisma.posTill.findMany({ where: { outletId }, include: TILL_INCLUDE });
  const items = await prisma.posMenuItem.findMany({ where: { outletId }, select: { id: true, imageId: true } });
  const imageIds = items.map((i) => i.imageId).filter((x): x is string => !!x);
  const categories = await prisma.posMenuCategory.count({ where: { outletId } });
  await prisma.$transaction(async (tx) => {
    await tx.posMenuItem.deleteMany({ where: { outletId } });
    if (imageIds.length) await tx.posMenuImage.deleteMany({ where: { id: { in: imageIds } } });
    // Sub-categories go with their categories.
    await tx.posMenuCategory.deleteMany({ where: { outletId } });
    await tx.posTill.deleteMany({ where: { outletId } });
    await tx.posOutlet.delete({ where: { id: outletId } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_OUTLET_DELETED",
      entityType: "PosOutlet",
      entityId: outletId,
      operation: "DELETE",
      payload: { before: outlet, tills: tills.map(tillWire), menuItems: items.length, menuCategories: categories, photos: imageIds.length },
    });
  });
  return { deleted: outletId, name: outlet.name, tills: tills.length, menuItems: items.length };
}
