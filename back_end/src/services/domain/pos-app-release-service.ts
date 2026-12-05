/**
 * The restaurant till app's updates, through the PMS (2026-12-05, operator: "is there a way i can send
 * the app updates to that main tablet from here" → "option 2 … build that"; docs/claude-notes/pos.md).
 *
 * An administrator publishes a new APK in Admin › Outlets and tills › Till app. The PMS reads its own
 * package and version from the file (lib/apk-manifest.ts), refuses another app or a version that is not
 * newer, and keeps it with its SHA-256. A till asks for the newest release not withdrawn, downloads it,
 * checks the SHA-256 and hands it to Android's installer — someone on the tablet taps Install. Android
 * installs it only over an app signed with the same key, so a file that is not ours cannot replace it.
 * Withdrawing a release stops it being offered (the one before is offered again).
 */
import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { readApkManifest } from "../../lib/apk-manifest.js";
import { writeAdminAuditEvent } from "../../lib/admin/write-admin-audit.js";
import { NotFoundError, ValidationError } from "../../lib/errors.js";

type Db = PrismaClient;

/** The till app's package: nothing else is published. */
export const POS_APP_PACKAGE = "bt.legphel.legphel_pos";
/** Releases older than this many keep their record but not their file. */
const KEEP_FILES = 3;

const WIRE = {
  id: true,
  packageName: true,
  versionCode: true,
  versionName: true,
  sha256: true,
  byteSize: true,
  notes: true,
  publishedAt: true,
  publishedBy: true,
  withdrawnAt: true,
  withdrawnBy: true,
} as const;

export type AppReleaseWire = {
  id: string;
  versionCode: number;
  versionName: string;
  sha256: string;
  byteSize: number;
  notes: string | null;
  publishedAt: Date;
  publishedBy: string;
  withdrawnAt: Date | null;
  withdrawnBy: string | null;
  /** The staff members' names, for Admin. */
  publishedByName?: string | null;
  withdrawnByName?: string | null;
  hasFile: boolean;
};

async function withFiles(prisma: Db, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT id FROM pos.app_releases WHERE id = ANY($1) AND bytes IS NOT NULL`,
    ids,
  );
  return new Set(rows.map((r) => r.id));
}

export async function listAppReleases(prisma: Db): Promise<AppReleaseWire[]> {
  const rows = await prisma.posAppRelease.findMany({ select: WIRE, orderBy: { versionCode: "desc" } });
  const files = await withFiles(prisma, rows.map((r) => r.id));
  const ids = [...new Set(rows.flatMap((r) => [r.publishedBy, r.withdrawnBy]).filter((x): x is string => !!x))];
  const staff = ids.length ? await prisma.staffUser.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } }) : [];
  const name = new Map(staff.map((x) => [x.id, x.fullName]));
  return rows.map(({ packageName: _p, ...r }) => ({
    ...r,
    publishedByName: name.get(r.publishedBy) ?? null,
    withdrawnByName: r.withdrawnBy ? (name.get(r.withdrawnBy) ?? null) : null,
    hasFile: files.has(r.id),
  }));
}

/** What a till is offered: the newest release not withdrawn that still has its file. */
export async function latestAppRelease(prisma: Db): Promise<AppReleaseWire | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT id FROM pos.app_releases WHERE "withdrawnAt" IS NULL AND bytes IS NOT NULL ORDER BY "versionCode" DESC LIMIT 1`,
  );
  if (!rows.length) return null;
  const r = await prisma.posAppRelease.findUniqueOrThrow({ where: { id: rows[0].id }, select: WIRE });
  const { packageName: _p, ...rest } = r;
  return { ...rest, hasFile: true };
}

export async function readAppReleaseFile(prisma: Db, id: string) {
  const r = await prisma.posAppRelease.findUnique({ where: { id }, select: { bytes: true, sha256: true, versionName: true, withdrawnAt: true } });
  if (!r || !r.bytes || r.withdrawnAt) throw new NotFoundError("Till app version");
  return { bytes: Buffer.from(r.bytes), sha256: r.sha256, versionName: r.versionName };
}

export async function publishAppRelease(prisma: Db, actorId: string, apk: Buffer, notes: string | null) {
  if (!Buffer.isBuffer(apk) || apk.length === 0) throw new ValidationError("No app file came with the upload — pick the app-release.apk");
  const m = readApkManifest(apk);
  if (m.packageName !== POS_APP_PACKAGE) {
    throw new ValidationError(`That app is ${m.packageName}, not the Legphel POS (${POS_APP_PACKAGE}) — pick the till app's file`);
  }
  const same = await prisma.posAppRelease.findUnique({ where: { versionCode: m.versionCode }, select: { versionName: true, withdrawnAt: true } });
  if (same) {
    throw new ValidationError(
      `Version ${same.versionName} (${m.versionCode}) was already published${same.withdrawnAt ? " and withdrawn" : ""} — build a newer version`,
    );
  }
  const newest = await prisma.posAppRelease.findFirst({ where: { withdrawnAt: null }, orderBy: { versionCode: "desc" }, select: { versionCode: true, versionName: true } });
  if (newest && m.versionCode <= newest.versionCode) {
    throw new ValidationError(`Version ${m.versionName} is older than ${newest.versionName}, which the tills already have — build a newer version`);
  }
  const sha256 = createHash("sha256").update(apk).digest("hex");
  const id = `APP-${m.versionCode}`;
  const cleanNotes = (notes ?? "").trim().slice(0, 1000) || null;
  await prisma.$transaction(async (tx) => {
    await tx.posAppRelease.create({
      data: { id, packageName: m.packageName, versionCode: m.versionCode, versionName: m.versionName, sha256, byteSize: apk.length, bytes: new Uint8Array(apk), notes: cleanNotes, publishedBy: actorId },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_APP_PUBLISHED",
      entityType: "PosAppRelease",
      entityId: id,
      operation: "CREATE",
      payload: { versionName: m.versionName, versionCode: m.versionCode, sha256, byteSize: apk.length, notes: cleanNotes },
    });
    // Keep the files of the newest few only: older ones are never offered again.
    const keep = await tx.posAppRelease.findMany({ orderBy: { versionCode: "desc" }, take: KEEP_FILES, select: { id: true } });
    await tx.posAppRelease.updateMany({ where: { id: { notIn: keep.map((k) => k.id) } }, data: { bytes: null } });
  });
  return (await listAppReleases(prisma)).find((r) => r.id === id)!;
}

export async function withdrawAppRelease(prisma: Db, actorId: string, id: string) {
  const r = await prisma.posAppRelease.findUnique({ where: { id }, select: { versionName: true, withdrawnAt: true } });
  if (!r) throw new NotFoundError("Till app version");
  if (r.withdrawnAt) throw new ValidationError(`Version ${r.versionName} is already withdrawn`);
  await prisma.$transaction(async (tx) => {
    await tx.posAppRelease.update({ where: { id }, data: { withdrawnAt: new Date(), withdrawnBy: actorId } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.POS_APP_WITHDRAWN",
      entityType: "PosAppRelease",
      entityId: id,
      operation: "UPDATE",
      payload: { versionName: r.versionName },
    });
  });
  return (await listAppReleases(prisma)).find((x) => x.id === id)!;
}
