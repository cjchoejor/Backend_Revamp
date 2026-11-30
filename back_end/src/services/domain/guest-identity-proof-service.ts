import type { Prisma, PrismaClient } from "@prisma/client";
import { PreArrivalTaskType, TaskStatus } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { hashSha256, readDocument, verifyChecksum, writeDocument } from "../../lib/document-storage.js";
import {
  currentPerNightPicture,
  derivePartySlots as derivePartySeatingSlots,
  nightsByRoomFromPicture,
  planRoomOrder,
  resolveCompositionBasis,
  seatPartyRooms,
} from "../../lib/party-seating.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { enforceAcceptedIdentityDocumentType } from "../../policies/06-guest-identity/p16-accepted-document-types.js";
import { loadChildPolicyBundle } from "./child-policy-service.js";
import { findEntryIdentityVerification, resolveVerificationPaths } from "../../lib/identity-verification-path.js";
import { findAgeMismatches, partyAgeChecker } from "../../lib/party-age-check.js";
import { adultSubjectKeys, isLeadDocumentRow, LEAD_ROW_ENTRY_SELECT, resolveLeadSubjectKey } from "../../lib/lead-guest.js";

/**
 * Guest identity PROOF files (2026-08-10, operator request): a photo or scan of the guest's
 * physical ID — passport, CID, licence — captured at the desk (S5 Arrival is the primary
 * surface) by uploading a file or taking a photo on the device.
 *
 * Where it lives, deliberately split in two:
 *  - the BYTES go to the write-once document store under STORAGE_ROOT_DIR (default
 *    `./storage`) — the same store as the bill PDFs: atomic writes, SHA-256 checksums,
 *    key shape `documents/YYYY/MM/identity-proof/…`, swappable for S3/GCS without touching
 *    call sites. Never into Postgres (blobs bloat the DB and every backup of it), and never
 *    re-writable (a stored proof is evidence).
 *  - the METADATA goes on `GuestIdentityDocument` — the table the S6 typed verification
 *    already writes — so one table answers "what do we hold about this guest's identity",
 *    and the existing per-doc-type retention machinery (`identity.retentionPeriodDays`,
 *    `retentionExpiresAt`) governs the photo exactly as it governs the typed record.
 *
 * This is evidence capture, not verification: storing a photo does NOT set
 * `identityVerifiedAt` — the S6 check-in verification (path + typed document) remains the
 * act that vouches a human checked the document against the guest.
 */

const MAX_BYTES = 10 * 1024 * 1024;

type DocTypeConfig = { documentTypeCode: string; documentTypeName?: string; isActive?: boolean };

/**
 * Placeholder docType a detail row carries when no type has been picked (the column is
 * non-nullable). Photo rows use "PHOTO_PROOF" the same way. The desk renders both as
 * "unselected" in the document-type dropdown.
 */
export const UNTYPED_DOC_TYPE = "PASSPORT_OR_PERMIT";

/** The admin-configured identity document types (`identity.documentTypes`), active only. */
async function configuredDocumentTypes(prisma: PrismaClient): Promise<{ code: string; name: string }[]> {
  const raw =
    (await requireActiveConfigValue<DocTypeConfig[] | undefined>(prisma, "identity.documentTypes")) ?? [];
  return raw
    .filter((d) => d?.documentTypeCode && d.isActive !== false)
    .map((d) => ({ code: d.documentTypeCode, name: d.documentTypeName?.trim() || d.documentTypeCode }));
}

/**
 * Vocabulary for the desk's document-type dropdowns — the guest-detail table (S5 + S6) and the
 * S6 verification select read THIS list, so an admin edit to `identity.documentTypes` moves
 * both and the desk never hardcodes codes the p16 allowlist would reject. Falls back to the
 * canonical seeded pair when the config is silent so the dropdown is never empty (p16 is
 * permissive in that case, so the fallback codes always pass verification too).
 */
export async function listIdentityDocumentTypeOptions(prisma: PrismaClient) {
  const configured = await configuredDocumentTypes(prisma);
  if (configured.length > 0) return configured;
  return [
    { code: "PASSPORT", name: "Passport" },
    { code: "CID", name: "National ID" },
  ];
}

/** Accepted upload types → storage extension. Keep in step with the desk's file inputs. */
const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/pdf": "pdf",
};

/**
 * The Arrival checklist's "guest details captured" tick (2026-08-12, operator request).
 *
 * Completes a PENDING GUEST_DETAILS_CAPTURED pre-arrival task. Runs inside the caller's
 * transaction; the caller decides the cause (coverage satisfied / VIP exempt). Idempotent —
 * no pending task (not seeded yet, already complete, or waived) is a no-op.
 */
export async function completeGuestDetailsTaskTx(
  tx: Prisma.TransactionClient,
  entryId: string,
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
  cause: "COVERAGE_SATISFIED" | "VIP_EXEMPT",
) {
  const pending = await tx.preArrivalTask.findFirst({
    where: { entryId, taskType: PreArrivalTaskType.GUEST_DETAILS_CAPTURED, status: TaskStatus.PENDING },
    select: { id: true },
  });
  if (!pending) return { completed: false } as const;
  const now = new Date();
  await tx.preArrivalTask.update({
    where: { id: pending.id },
    data: { status: TaskStatus.COMPLETE, completedAt: now, completedBy: actor.actorId },
  });
  await tx.traceEvent.create({
    data: {
      eventType: "PRE_ARRIVAL_TASK.COMPLETED",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "PreArrivalTask",
      entityId: pending.id,
      operation: "UPDATE",
      timestamp: now,
      entryId,
      payload: { entryId, taskType: "GUEST_DETAILS_CAPTURED", auto: true, cause },
      createdBy: actor.actorId,
    },
  });
  return { completed: true } as const;
}

/**
 * Best-effort follow-through after any capture write (typed detail save, desk upload, phone
 * upload — they all funnel through this service): the moment every party slot has a typed
 * document number or a stored ID photo, the Arrival checklist's GUEST_DETAILS_CAPTURED task
 * ticks itself — the operator never closes a checklist item the table above already proves.
 * VIP bookings tick as exempt, mirroring the S6 check-in gate. Never throws: the capture
 * itself has already committed, and a task hiccup must not fail it.
 */
export async function autoCompleteGuestDetailsTaskIfCovered(prisma: PrismaClient, entryId: string, actorId: string) {
  try {
    const pending = await prisma.preArrivalTask.findFirst({
      where: { entryId, taskType: PreArrivalTaskType.GUEST_DETAILS_CAPTURED, status: TaskStatus.PENDING },
      select: { id: true },
    });
    if (!pending) return { completed: false } as const;
    const coverage = await guestDetailsCoverageForEntry(prisma, entryId);
    if (!coverage.satisfied && !coverage.vipExempt) return { completed: false } as const;
    return await prisma.$transaction((tx) =>
      completeGuestDetailsTaskTx(tx, entryId, { actorId, actorLevel: "L1" }, coverage.satisfied ? "COVERAGE_SATISFIED" : "VIP_EXEMPT"),
    );
  } catch {
    return { completed: false } as const;
  }
}

export async function storeIdentityProof(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  input: {
    bytes: Buffer;
    mimeType: string;
    fileName?: string | null;
    documentType?: string | null;
    note?: string | null;
    /** Party slot this document belongs to (guest-board keys "A0".."An"/"K0".."Km") —
     *  every guest in the party gets their own proofs, not just the profile-holder. */
    subjectKey?: string | null;
    /** The person's name as the operator recorded it (typed off the document), or the
     *  slot label ("Adult 2") when unnamed. */
    subjectLabel?: string | null;
  },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { id: true, status: true, currentStage: true, inquiryId: true, guestProfileId: true },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  if (!entry.guestProfileId) {
    throw new ValidationError("No guest is named on this booking yet — name the guest staying first");
  }

  if (!input.bytes?.length) throw new ValidationError("The file sent was empty — take the photo again");
  if (input.bytes.length > MAX_BYTES) {
    throw new ValidationError(`The file is ${(input.bytes.length / 1024 / 1024).toFixed(1)} MB — the limit is ${MAX_BYTES / 1024 / 1024} MB`);
  }
  const mimeType = input.mimeType.toLowerCase();
  const ext = EXT_BY_MIME[mimeType];
  if (!ext) {
    throw new ValidationError(
      "That file is not a photo or a PDF — send a photo of the ID, or a PDF scan",
    );
  }

  // Same retention resolution as the S6 typed verification (`recordVerification`) — per
  // document type, DEFAULT fallback, ~7 years if the config is silent — so the photo and the
  // typed record of the same document can never disagree about how long they're held.
  const retentionMap =
    (await requireActiveConfigValue<Record<string, number> | undefined>(prisma, "identity.retentionPeriodDays")) ?? {};
  const docType = input.documentType?.trim() || "PHOTO_PROOF";
  const retentionDays = retentionMap[docType] ?? retentionMap.DEFAULT ?? 2555;

  const capturedAt = new Date();
  const retentionExpiresAt = new Date(capturedAt);
  retentionExpiresAt.setUTCDate(retentionExpiresAt.getUTCDate() + retentionDays);

  // Key shape mirrors the bill PDFs' YYYY/MM partitioning (archival + retention sweeps stay
  // trivial); the random suffix keeps the write-once store collision-free for rapid-fire
  // captures on one booking.
  const y = capturedAt.getUTCFullYear();
  const m = String(capturedAt.getUTCMonth() + 1).padStart(2, "0");
  const stamp = capturedAt.toISOString().replace(/\D/g, "").slice(0, 14);
  const storageKey = `documents/${y}/${m}/identity-proof/${entryId}-${stamp}-${randomBytes(4).toString("hex")}.${ext}`;

  // File first, row second: if the row write fails the orphan file is harmless (unreferenced,
  // swept by retention); a row pointing at a missing file would be the bad failure mode.
  await writeDocument(storageKey, input.bytes);
  const checksum = hashSha256(input.bytes);

  const created = await prisma.$transaction(async (tx) => {
    const created = await tx.guestIdentityDocument.create({
      data: {
        guestProfileId: entry.guestProfileId!,
        entryId: entry.id,
        documentType: docType,
        fileName: input.fileName?.trim() || null,
        mimeType,
        sizeBytes: input.bytes.length,
        storageKey,
        checksum,
        note: input.note?.trim() || null,
        subjectKey: input.subjectKey?.trim() || null,
        subjectLabel: input.subjectLabel?.trim() || null,
        capturedAt,
        capturedBy: actorId,
        retentionPeriod: retentionDays,
        retentionExpiresAt,
      },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "GUEST.IDENTITY_PROOF_CAPTURED",
        actorId,
        actorLevel: "L1",
        entityType: "GuestIdentityDocument",
        entityId: created.id,
        operation: "CREATE",
        timestamp: capturedAt,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: {
          entryId: entry.id,
          guestProfileId: entry.guestProfileId,
          documentType: docType,
          mimeType,
          sizeBytes: input.bytes.length,
          storageKey,
          subjectKey: input.subjectKey?.trim() || null,
          subjectLabel: input.subjectLabel?.trim() || null,
          retentionExpiresAt: retentionExpiresAt.toISOString(),
        },
        createdBy: actorId,
      },
    });
    return created;
  });

  // A photo may have been the last missing piece — tick the Arrival checklist if so.
  await autoCompleteGuestDetailsTaskIfCovered(prisma, entryId, actorId);
  return created;
}

/**
 * Per-guest typed details for the Arrival guest-detail table (2026-08-10): passport/permit
 * number, name, DOB and gender as read off the document — one DETAIL row per
 * (entry, subjectKey), identified by `storageKey IS NULL` (photo rows are separate rows on
 * the same table and keep their own subject stamp). Upsert semantics: re-saving a slot
 * updates its row in place — typed details are working data, not write-once evidence; the
 * trace records each save.
 */
export async function saveGuestIdentityDetail(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  input: {
    subjectKey: string;
    subjectLabel?: string | null;
    /** One of the configured `identity.documentTypes` codes (2026-08-11 — the guest-detail
     *  table now records WHICH document the number came from, same vocabulary as the S6
     *  verification). Null/absent = not picked. */
    documentType?: string | null;
    documentNumber?: string | null;
    /** ISO calendar date (yyyy-mm-dd). */
    dateOfBirth?: string | null;
    gender?: string | null;
  },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      status: true,
      currentStage: true,
      inquiryId: true,
      guestProfileId: true,
      adultCount: true,
      childAges: true,
      guestCount: true,
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  if (!entry.guestProfileId) {
    throw new ValidationError("No guest is named on this booking yet — name the guest staying first");
  }
  const subjectKey = input.subjectKey.trim();
  if (!subjectKey) throw new ValidationError("Pick the guest's row first");

  const dateOfBirth = input.dateOfBirth?.trim() ? new Date(`${input.dateOfBirth.trim()}T00:00:00.000Z`) : null;
  if (dateOfBirth && Number.isNaN(dateOfBirth.getTime())) {
    throw new ValidationError("That date of birth is not a real date — put it right");
  }

  // Same acceptance rule as the S6 verification (p16): permissive when the allowlist is
  // unconfigured, else the type must be an active configured code.
  const documentType = input.documentType?.trim() || null;
  if (documentType) {
    const configured = await configuredDocumentTypes(prisma);
    enforceAcceptedIdentityDocumentType({
      documentType,
      acceptedDocumentTypeCodes: new Set(configured.map((d) => d.code)),
    });
  }

  const fields = {
    subjectLabel: input.subjectLabel?.trim() || null,
    // The column is non-nullable — an unpicked (or cleared) type keeps the legacy placeholder.
    documentType: documentType ?? UNTYPED_DOC_TYPE,
    documentNumber: input.documentNumber?.trim() || null,
    dateOfBirth,
    gender: input.gender?.trim() || null,
  };

  const now = new Date();
  const existing = await prisma.guestIdentityDocument.findFirst({
    where: { entryId: entry.id, subjectKey, storageKey: null },
    select: { id: true, subjectLabel: true, detailsConfirmedAt: true },
  });
  // Confirmed details are read-only (2026-08-21, operator ruling): the desk disables the row
  // and the backend refuses the write, so no other client can slip a change past the lock.
  // "Make changes" (unconfirm) is the one way back in — for THIS operator or a later stage's.
  if (existing?.detailsConfirmedAt) {
    // Name the guest the way the desk does — the slot key means nothing to an operator.
    const who =
      existing.subjectLabel?.trim() ||
      derivePartySlots(entry).find((x) => x.key === subjectKey)?.label ||
      subjectKey;
    throw new PolicyGateBlockedError(
      "GUEST_DETAILS_CONFIRMED",
      `${who}'s details are confirmed — use "Make changes" to unlock them before editing`,
      { subjectKey, confirmedAt: existing.detailsConfirmedAt },
    );
  }

  const saved = await prisma.$transaction(async (tx) => {
    let row;
    if (existing) {
      row = await tx.guestIdentityDocument.update({ where: { id: existing.id }, data: fields });
    } else {
      const retentionMap =
        (await requireActiveConfigValue<Record<string, number> | undefined>(tx as any, "identity.retentionPeriodDays")) ?? {};
      const retentionDays = (documentType ? retentionMap[documentType] : undefined) ?? retentionMap.DEFAULT ?? 2555;
      const retentionExpiresAt = new Date(now);
      retentionExpiresAt.setUTCDate(retentionExpiresAt.getUTCDate() + retentionDays);
      row = await tx.guestIdentityDocument.create({
        data: {
          guestProfileId: entry.guestProfileId!,
          entryId: entry.id,
          subjectKey,
          ...fields,
          capturedAt: now,
          capturedBy: actorId,
          retentionPeriod: retentionDays,
          retentionExpiresAt,
        },
      });
    }
    await tx.traceEvent.create({
      data: {
        eventType: "GUEST.IDENTITY_DETAIL_RECORDED",
        actorId,
        actorLevel: "L1",
        entityType: "GuestIdentityDocument",
        entityId: row.id,
        operation: existing ? "UPDATE" : "CREATE",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: {
          entryId: entry.id,
          subjectKey,
          subjectLabel: fields.subjectLabel,
          documentType: documentType,
          documentNumber: fields.documentNumber,
          dateOfBirth: dateOfBirth?.toISOString().slice(0, 10) ?? null,
          gender: fields.gender,
        },
        createdBy: actorId,
      },
    });
    return row;
  });

  // A typed document number may have been the last missing piece — tick the Arrival checklist.
  await autoCompleteGuestDetailsTaskIfCovered(prisma, entryId, actorId);
  return saved;
}

/**
 * Confirm — or unlock — one or more guests' typed details (2026-08-21, operator request).
 *
 * A CONFIRMED row is read-only: `saveGuestIdentityDetail` refuses every write to it (typing,
 * an applied OCR suggestion, the returning-guest pull) until the operator explicitly unlocks
 * it with "Make changes". The flag lives on the row itself, so a guest confirmed at Arrival
 * is still locked at Check-in and during the Stay, on this terminal and any other.
 *
 * A slot can only be confirmed once SOMETHING is on file for it — a saved detail row or a
 * stored ID photo (a photo-only slot has no detail row yet, so a bare one is created to carry
 * the confirmation). Slots with nothing recorded are SKIPPED and named back to the caller
 * rather than silently confirmed empty; the same goes for no-op confirms/unlocks.
 */
export async function setGuestIdentityDetailConfirmation(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  input: { subjectKeys: string[]; confirmed: boolean },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      status: true,
      currentStage: true,
      inquiryId: true,
      guestProfileId: true,
      adultCount: true,
      childAges: true,
      guestCount: true,
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  if (!entry.guestProfileId) {
    throw new ValidationError("No guest is named on this booking yet — name the guest staying first");
  }

  const slots = derivePartySlots(entry);
  const labelByKey = new Map(slots.map((s) => [s.key, s.label]));
  const keys = Array.from(new Set(input.subjectKeys.map((k) => k.trim()).filter(Boolean)));
  if (!keys.length) throw new ValidationError("Pick at least one guest's row");
  const stray = keys.filter((k) => !labelByKey.has(k));
  if (stray.length) {
    throw new ValidationError("A row picked is not one of this booking's guests — reload the page and pick again");
  }

  const rows = await prisma.guestIdentityDocument.findMany({
    where: { entryId: entry.id, subjectKey: { in: keys }, clearedAt: null },
    select: {
      id: true,
      subjectKey: true,
      subjectLabel: true,
      documentNumber: true,
      dateOfBirth: true,
      gender: true,
      storageKey: true,
      detailsConfirmedAt: true,
    },
  });

  // A date of birth in another price band than its row is put right before the table is
  // confirmed (2026-11-25) — the date fixed, the two rows swapped, or the child's age changed.
  if (input.confirmed) {
    const wrong = (await findAgeMismatches(prisma, entry.id)).filter((m) => m.blocks && keys.includes(m.subjectKey));
    if (wrong.length) {
      throw new PolicyGateBlockedError(
        "GUEST_AGE_MISMATCH",
        `A date of birth does not fit its guest's row — ${wrong.map((m) => m.label).join(", ")}. Put the date right, swap the two guests' rows, or change the child's age, then confirm.`,
        { mismatches: wrong },
      );
    }
  }

  const now = new Date();
  const changed: { subjectKey: string; label: string }[] = [];
  const skipped: { subjectKey: string; label: string; reason: string; message: string }[] = [];

  await prisma.$transaction(async (tx) => {
    for (const key of keys) {
      const detail = rows.find((r) => r.subjectKey === key && !r.storageKey);
      const hasPhoto = rows.some((r) => r.subjectKey === key && r.storageKey);
      const label = detail?.subjectLabel?.trim() || labelByKey.get(key)!;

      if (!input.confirmed) {
        if (!detail?.detailsConfirmedAt) {
          skipped.push({ subjectKey: key, label, reason: "NOT_CONFIRMED", message: `${label} was not confirmed` });
          continue;
        }
        await tx.guestIdentityDocument.update({
          where: { id: detail.id },
          data: { detailsConfirmedAt: null, detailsConfirmedBy: null },
        });
        changed.push({ subjectKey: key, label });
      } else {
        if (detail?.detailsConfirmedAt) {
          skipped.push({ subjectKey: key, label, reason: "ALREADY_CONFIRMED", message: `${label} was already confirmed` });
          continue;
        }
        const recorded =
          !!detail?.documentNumber?.trim() ||
          !!detail?.dateOfBirth ||
          !!detail?.gender?.trim() ||
          !!detail?.subjectLabel?.trim() ||
          hasPhoto;
        if (!recorded) {
          skipped.push({
            subjectKey: key,
            label,
            reason: "NOTHING_RECORDED",
            message: `Nothing is recorded for ${label} yet`,
          });
          continue;
        }
        if (detail) {
          await tx.guestIdentityDocument.update({
            where: { id: detail.id },
            data: { detailsConfirmedAt: now, detailsConfirmedBy: actorId },
          });
        } else {
          // Photo-only slot: mint the detail row the confirmation lives on, carrying nothing
          // but the label (the photo IS the record; the fields stay empty and locked).
          const retentionMap =
            (await requireActiveConfigValue<Record<string, number> | undefined>(tx as any, "identity.retentionPeriodDays")) ?? {};
          const retentionDays = retentionMap.DEFAULT ?? 2555;
          const retentionExpiresAt = new Date(now);
          retentionExpiresAt.setUTCDate(retentionExpiresAt.getUTCDate() + retentionDays);
          await tx.guestIdentityDocument.create({
            data: {
              guestProfileId: entry.guestProfileId!,
              entryId: entry.id,
              subjectKey: key,
              subjectLabel: label,
              documentType: UNTYPED_DOC_TYPE,
              capturedAt: now,
              capturedBy: actorId,
              retentionPeriod: retentionDays,
              retentionExpiresAt,
              detailsConfirmedAt: now,
              detailsConfirmedBy: actorId,
            },
          });
        }
        changed.push({ subjectKey: key, label });
      }
    }

    if (changed.length) {
      await tx.traceEvent.create({
        data: {
          eventType: input.confirmed ? "GUEST.IDENTITY_DETAILS_CONFIRMED" : "GUEST.IDENTITY_DETAILS_UNLOCKED",
          actorId,
          actorLevel: "L1",
          entityType: "Entry",
          entityId: entry.id,
          operation: "UPDATE",
          timestamp: now,
          stageContext: entry.currentStage,
          inquiryId: entry.inquiryId,
          entryId: entry.id,
          payload: {
            entryId: entry.id,
            confirmed: input.confirmed,
            guests: changed,
            skipped,
          },
          createdBy: actorId,
        },
      });
    }
  });

  return { confirmed: input.confirmed, changed, skipped };
}

/**
 * Clear one guest's row (2026-10-23, operator: "a clear option for both image and text") — the
 * details typed on it, its ID photo, or both, when they were put on the wrong row or are wrong.
 *
 * - **Details**: the row's typed fields go back to empty (the type, number, name, date of birth
 *   and gender); the name falls back to the generic "Adult 2".
 * - **Photo**: every photo this booking holds for the guest is taken off the row
 *   (`clearedAt`). The files stay in the write-once store — that is the record, and the
 *   retention purge is how they go — but the row stops showing them and they stop counting
 *   towards the check-in coverage, the phone's counts and the readings.
 * - **A confirmed row is refused**, as an edit is: "Make changes" first.
 * - **The Arrival checklist follows**: a guest-details task that ticked itself is opened again
 *   at Reserve or Arrival when the party is no longer covered (a waived one stays waived).
 */
export async function clearGuestIdentitySlot(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  input: { subjectKey: string; details?: boolean; photo?: boolean },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { id: true, status: true, currentStage: true, inquiryId: true, guestProfileId: true, adultCount: true, childAges: true, guestCount: true },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  const key = input.subjectKey.trim();
  const slot = derivePartySlots(entry).find((s) => s.key === key);
  if (!slot) throw new ValidationError("That row is not one of this booking's guests — reload the page and pick again");
  if (!input.details && !input.photo) throw new ValidationError("Say what to clear: the details, the photo, or both");

  const rows = await prisma.guestIdentityDocument.findMany({
    where: { entryId: entry.id, subjectKey: key, clearedAt: null },
    select: { id: true, subjectLabel: true, documentType: true, documentNumber: true, dateOfBirth: true, gender: true, storageKey: true, detailsConfirmedAt: true },
  });
  const detail = rows.find((r) => !r.storageKey);
  const photos = rows.filter((r) => r.storageKey);
  const who = detail?.subjectLabel?.trim() || slot.label;
  if (detail?.detailsConfirmedAt) {
    throw new PolicyGateBlockedError(
      "GUEST_DETAILS_CONFIRMED",
      `${who}'s details are confirmed — use "Make changes" to unlock them before clearing`,
      { subjectKey: key, confirmedAt: detail.detailsConfirmedAt },
    );
  }

  // Which typed fields hold something — named on the trace (names only, never the values).
  const filledFields = detail
    ? [
        detail.documentType && detail.documentType !== UNTYPED_DOC_TYPE && detail.documentType !== "PHOTO_PROOF" ? "documentType" : null,
        detail.documentNumber?.trim() ? "documentNumber" : null,
        detail.subjectLabel?.trim() ? "name" : null,
        detail.dateOfBirth ? "dateOfBirth" : null,
        detail.gender?.trim() ? "gender" : null,
      ].filter((f): f is string => !!f)
    : [];
  const clearDetails = !!input.details && filledFields.length > 0;
  const clearPhotos = input.photo ? photos : [];
  if (!clearDetails && !clearPhotos.length) {
    throw new ValidationError(
      input.details && input.photo
        ? `Nothing is recorded for ${who} to clear`
        : input.details
          ? `No details are typed for ${who}`
          : `${who} has no ID photo on this booking`,
    );
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    if (clearDetails && detail) {
      await tx.guestIdentityDocument.update({
        where: { id: detail.id },
        data: { subjectLabel: null, documentType: UNTYPED_DOC_TYPE, documentNumber: null, dateOfBirth: null, gender: null },
      });
    }
    for (const p of clearPhotos) {
      await tx.guestIdentityDocument.update({ where: { id: p.id }, data: { clearedAt: now, clearedBy: actorId } });
    }
    await tx.traceEvent.create({
      data: {
        eventType: "GUEST.IDENTITY_SLOT_CLEARED",
        actorId,
        actorLevel: "L1",
        entityType: "Entry",
        entityId: entry.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: {
          entryId: entry.id,
          subjectKey: key,
          label: who,
          detailsCleared: clearDetails ? filledFields : [],
          photosCleared: clearPhotos.map((p) => p.id),
        },
        createdBy: actorId,
      },
    });
  });

  const taskReopened = await reopenGuestDetailsTaskIfUncovered(prisma, entry.id, entry.currentStage, actorId);
  return { subjectKey: key, label: who, detailsCleared: clearDetails, photosCleared: clearPhotos.length, taskReopened };
}

/** The Arrival checklist's guest-details task, opened again when a clear left the party short. */
async function reopenGuestDetailsTaskIfUncovered(prisma: PrismaClient, entryId: string, stage: string | null, actorId: string) {
  if (stage !== "S4" && stage !== "S5") return false;
  try {
    const done = await prisma.preArrivalTask.findFirst({
      where: { entryId, taskType: PreArrivalTaskType.GUEST_DETAILS_CAPTURED, status: TaskStatus.COMPLETE },
      select: { id: true },
    });
    if (!done) return false;
    const coverage = await guestDetailsCoverageForEntry(prisma, entryId);
    if (coverage.satisfied || coverage.vipExempt) return false;
    const now = new Date();
    await prisma.$transaction([
      prisma.preArrivalTask.update({ where: { id: done.id }, data: { status: TaskStatus.PENDING, completedAt: null, completedBy: null } }),
      prisma.traceEvent.create({
        data: {
          eventType: "PRE_ARRIVAL_TASK.REOPENED",
          actorId,
          actorLevel: "L1",
          entityType: "PreArrivalTask",
          entityId: done.id,
          operation: "UPDATE",
          timestamp: now,
          entryId,
          payload: { entryId, taskType: "GUEST_DETAILS_CAPTURED", cause: "GUEST_DETAILS_CLEARED", missing: coverage.missing.map((m) => m.label) },
          createdBy: actorId,
        },
      }),
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The party as capture slots — the ONE derivation the desk table, the S6 coverage gate and
 * the phone roster all share (adults + per-child ages off the intake breakdown, `guestCount`
 * anonymous fallback, guest-board keys A0…/K0…), so no two surfaces can disagree about who
 * is in the party. Labels are GENERIC ("Adult 1"), never the profile's name: the booking's
 * guest profile is the CONTACT PERSON, not necessarily anyone sleeping in the rooms
 * (operator ruling 2026-08-11). Callers overlay typed subjectLabels where they have them.
 */
function derivePartySlots(entry: {
  adultCount: number | null;
  childAges: number[] | null;
  guestCount: number | null;
}): { key: string; label: string }[] {
  const slots: { key: string; label: string }[] = [];
  const adults = Math.max(0, entry.adultCount ?? 0);
  const childAges = entry.childAges ?? [];
  if (adults > 0 || childAges.length > 0) {
    for (let i = 0; i < adults; i++) {
      slots.push({ key: `A${i}`, label: `Adult ${i + 1}` });
    }
    childAges.forEach((age, i) => slots.push({ key: `K${i}`, label: `Child ${i + 1} (${age}y)` }));
  } else {
    const n = Math.max(1, entry.guestCount ?? 1);
    for (let i = 0; i < n; i++) {
      slots.push({ key: `A${i}`, label: `Guest ${i + 1}` });
    }
  }
  return slots;
}

/** Room the phone page shows next to a guest ("Room 205 · Twin · Deluxe Double"). */
export type PhoneCaptureRoom = { roomNumber: string; bedType: string | null; roomTypeName: string | null };

/**
 * slot key → every room that guest sleeps in, the first night's room first (the PRIMARY room the
 * phone files them under), plus each room's nights, per the booking's composition. The
 * derivation lives in ONE place since 2026-08-21 — `lib/party-seating.ts`
 * (`resolveCompositionBasis` for WHICH composition,
 * `seatPartyRooms` for who sits where; night-aware, sealed order, adults → 6–10s → under-6s) —
 * mirrored by the desk's `seatPartyByComposition`, so the phone and the desk table can never
 * disagree about who sleeps where. Before this the phone picked "any ACCEPTED quote with
 * compositions, across all segments" and could name a room the booking no longer held.
 */
function seatPartyByCompositionServer(
  entry: {
    adultCount: number | null;
    childAges: number[] | null;
    guestCount: number | null;
    checkInDate: Date | null;
    checkOutDate: Date | null;
    segments: { id: string }[];
    quotations: { id: string; segmentId: string | null; state: string; versionNumber: number | null; createdAt: Date; commercialTerms: unknown }[];
    reservation: { frozenCheckInDate: Date | null; frozenCheckOutDate: Date | null; frozenCommercialTerms: unknown } | null;
    reservations: { confirmedAt: Date | null; frozenCommercialTerms: unknown }[];
    availabilityConfigs: { sealedAt: Date | null; optionSelected: unknown }[];
    roomAssignments: { roomId: string }[];
  },
  youngMax: number,
  childMax: number,
): { rooms: Map<string, string[]>; nightsByRoom: Map<string, string[]> } {
  const out = new Map<string, string[]>();
  const basis = resolveCompositionBasis(entry);
  if (!basis.compositions) return { rooms: out, nightsByRoom: new Map() };
  const slots = derivePartySeatingSlots(entry, { youngChildMaxAge: youngMax, childMaxAge: childMax });
  const checkIn = entry.reservation?.frozenCheckInDate ?? entry.checkInDate;
  const checkOut = entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate;
  const nightsIso: string[] = [];
  if (checkIn && checkOut) {
    const start = Date.UTC(checkIn.getUTCFullYear(), checkIn.getUTCMonth(), checkIn.getUTCDate());
    const end = Date.UTC(checkOut.getUTCFullYear(), checkOut.getUTCMonth(), checkOut.getUTCDate());
    for (let t = start; t < end; t += 86_400_000) nightsIso.push(new Date(t).toISOString().slice(0, 10));
  }
  const sealed = entry.availabilityConfigs.find((c) => c.sealedAt && c.optionSelected) ?? null;
  const picture = currentPerNightPicture({
    sealedOption: sealed?.optionSelected ?? null,
    fallbackRoomIds: Array.from(new Set(entry.roomAssignments.map((a) => a.roomId))),
    nightsIso: nightsIso.length > 0 ? nightsIso : ["stay"],
  });
  const nightsByRoom = nightsByRoomFromPicture(picture);
  const seating = seatPartyRooms({
    slots,
    rows: basis.compositions,
    order: planRoomOrder(picture),
    nightsByRoom,
  });
  for (const [slot, rooms] of seating) if (rooms.length > 0) out.set(slot, rooms);
  return { rooms: out, nightsByRoom };
}

/**
 * The party roster for the ALL-GUESTS phone capture page (2026-08-12): one row per slot with
 * the best label we hold (the typed name from the guest-detail table when there is one, the
 * generic slot label otherwise), how many photos are already stored for that slot on THIS
 * booking, and — when the S2 composition places the party — which room that guest sleeps in.
 * Also the upload route's validation source — a photo can only file under a slot this roster
 * contains.
 */
export async function phoneCaptureRoster(prisma: PrismaClient, entryId: string) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      adultCount: true,
      childAges: true,
      guestCount: true,
      guestProfileId: true,
      checkInDate: true,
      checkOutDate: true,
      segments: { orderBy: { segmentNumber: "desc" }, select: { id: true } },
      quotations: { select: { id: true, segmentId: true, state: true, versionNumber: true, createdAt: true, commercialTerms: true } },
      reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true, frozenCommercialTerms: true } },
      reservations: { orderBy: { confirmedAt: "desc" }, select: { confirmedAt: true, frozenCommercialTerms: true } },
      roomAssignments: { select: { roomId: true } },
      availabilityConfigs: {
        where: { sealedAt: { not: null } },
        orderBy: { createdAt: "desc" },
        select: { sealedAt: true, optionSelected: true },
      },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  const slots = derivePartySlots(entry);
  const rows = entry.guestProfileId
    ? await prisma.guestIdentityDocument.findMany({
        where: { entryId: entry.id, subjectKey: { not: null }, clearedAt: null },
        select: { subjectKey: true, subjectLabel: true, storageKey: true },
      })
    : [];

  // Who sleeps where, resolved to room number + bed + type name for display on the phone.
  const bundle = await loadChildPolicyBundle(prisma).catch(() => null);
  const seating = seatPartyByCompositionServer(
    entry,
    bundle?.ageBands.youngChildMaxAge ?? 5,
    bundle?.ageBands.childMaxAge ?? 10,
  );
  const seatedRoomIds = Array.from(new Set([...seating.rooms.values()].flat()));
  const roomsById = new Map<string, PhoneCaptureRoom>();
  if (seatedRoomIds.length > 0) {
    const roomRows = await prisma.room.findMany({
      where: { id: { in: seatedRoomIds } },
      select: { id: true, roomNumber: true, bedType: true, roomType: { select: { name: true } } },
    });
    for (const r of roomRows) {
      roomsById.set(r.id, { roomNumber: r.roomNumber, bedType: r.bedType ?? null, roomTypeName: r.roomType?.name ?? null });
    }
  }

  return slots.map((s) => {
    const typedName = rows
      .find((r) => r.subjectKey === s.key && !r.storageKey && r.subjectLabel?.trim())
      ?.subjectLabel?.trim();
    const roomIds = seating.rooms.get(s.key) ?? [];
    const roomId = roomIds[0];
    // A guest who changes rooms between nights is still ONE guest with one ID (2026-10-23): they
    // are filed under the room they start in, and the phone says where they move — each later
    // room with the first night they sleep there that an earlier room did not already cover.
    const covered = new Set(roomId ? (seating.nightsByRoom.get(roomId) ?? []) : []);
    const laterRooms: { room: PhoneCaptureRoom; fromNight: string }[] = [];
    for (const id of roomIds.slice(1)) {
      const nights = seating.nightsByRoom.get(id) ?? [];
      const fromNight = nights.find((n) => !covered.has(n));
      for (const n of nights) covered.add(n);
      const room = roomsById.get(id);
      if (fromNight && room) laterRooms.push({ room, fromNight });
    }
    return {
      key: s.key,
      label: typedName || s.label,
      photoCount: rows.filter((r) => r.subjectKey === s.key && r.storageKey).length,
      room: (roomId ? roomsById.get(roomId) : null) ?? null,
      laterRooms,
    };
  });
}

/**
 * Guest-detail coverage for the S6 check-in gate (2026-08-11, operator ruling): every guest in
 * the party must have their details on file before check-in — a typed document number OR a
 * stored ID photo counts; details captured at S5 carry forward automatically (the rows are
 * per-entry). VIP bookings are exempt — the caller skips the gate when `vipExempt` is true.
 *
 * Slots come from `derivePartySlots`, the same derivation as the desk table and the phone
 * roster, so the gate can never disagree about who is missing.
 */
export async function guestDetailsCoverageForEntry(prisma: PrismaClient, entryId: string) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      guestProfileId: true,
      adultCount: true,
      childAges: true,
      guestCount: true,
      guestProfile: { select: { vipTier: true } },
    },
  });
  if (!entry) throw new NotFoundError("Entry");

  const vipExempt = !!entry.guestProfile?.vipTier?.trim();
  const slots = derivePartySlots(entry);

  const rows = entry.guestProfileId
    ? await prisma.guestIdentityDocument.findMany({
        where: { entryId: entry.id, subjectKey: { not: null }, clearedAt: null },
        select: { subjectKey: true, subjectLabel: true, documentNumber: true, storageKey: true },
      })
    : [];
  const filled = new Set<string>();
  for (const r of rows) {
    if (!r.subjectKey) continue;
    if (r.storageKey || r.documentNumber?.trim()) filled.add(r.subjectKey);
  }
  const missing = slots
    .filter((s) => !filled.has(s.key))
    .map((s) => ({
      key: s.key,
      // Prefer the name the operator already typed for the slot over the generic label.
      label: rows.find((r) => r.subjectKey === s.key && r.subjectLabel?.trim())?.subjectLabel?.trim() || s.label,
    }));

  return {
    vipExempt,
    totalSlots: slots.length,
    filledSlots: slots.length - missing.length,
    missing,
    satisfied: missing.length === 0,
  };
}

/**
 * Everything the Arrival guest-detail table needs, newest first: stored proof FILES for this
 * booking's guest — including files captured on the guest's earlier stays (a returning
 * guest's ID is already on file; the desk tags which rows came from this booking via
 * `entryId`) — plus THIS booking's per-guest DETAIL rows (no file, subject-keyed). The S6
 * typed verification's rows (no file, no subjectKey) stay off this surface.
 *
 * Also carries `documentTypes` (the config-driven dropdown vocabulary), `coverage` (the
 * S6 check-in gate's own verdict) and `returningGuest` (see below) so the desk never
 * re-derives any of them.
 */
export async function listIdentityProofsForEntry(prisma: PrismaClient, entryId: string) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { id: true, guestProfileId: true, leadGuestSubjectKey: true, adultCount: true, childAges: true, guestCount: true },
  });
  if (!entry) throw new NotFoundError("Entry");
  // Which row is the lead (2026-10-23) — the desk's mark, else the first adult row.
  const leadSubjectKey = resolveLeadSubjectKey(entry);
  const [documentTypes, coverage] = await Promise.all([
    listIdentityDocumentTypeOptions(prisma),
    guestDetailsCoverageForEntry(prisma, entryId),
  ]);
  if (!entry.guestProfileId) return { items: [], documentTypes, coverage, returningGuest: null, verificationPaths: null, verification: null, leadSubjectKey };

  const [items, returningRow] = await Promise.all([
    prisma.guestIdentityDocument.findMany({
      where: {
        guestProfileId: entry.guestProfileId,
        // A photo taken off its row (2026-10-23) is kept in the store, not shown.
        clearedAt: null,
        OR: [{ storageKey: { not: null } }, { entryId: entry.id, subjectKey: { not: null } }],
      },
      orderBy: { capturedAt: "desc" },
      select: {
        id: true,
        entryId: true,
        documentType: true,
        documentNumber: true,
        fileName: true,
        mimeType: true,
        sizeBytes: true,
        note: true,
        subjectKey: true,
        subjectLabel: true,
        dateOfBirth: true,
        gender: true,
        capturedAt: true,
        capturedBy: true,
        retentionExpiresAt: true,
        detailsConfirmedAt: true,
        detailsConfirmedBy: true,
        storageKey: true,
      },
    }),
    // Returning guest (2026-08-11, operator request): the PROFILE-HOLDER's most recent
    // document number on file from BEFORE this booking — a prior stay's primary-guest detail
    // row or an S6 typed-verification record — so the desk pre-fills the primary row instead
    // of re-asking a known number. Restricted to slot "A0" or slot-less rows: a companion's
    // number from an earlier booking must never seed this booking's primary guest.
    // Since 2026-10-23 "the primary row" of an earlier booking is ITS lead's row (lib/lead-guest).
    prisma.guestIdentityDocument
      .findMany({
        where: {
          guestProfileId: entry.guestProfileId,
          documentNumber: { not: null },
          AND: [
            { OR: [{ entryId: null }, { entryId: { not: entry.id } }] },
            { OR: [{ subjectKey: null }, { subjectKey: { startsWith: "A" } }] },
          ],
        },
        orderBy: { capturedAt: "desc" },
        take: 50,
        select: { documentType: true, documentNumber: true, dateOfBirth: true, gender: true, capturedAt: true, subjectKey: true, entry: LEAD_ROW_ENTRY_SELECT },
      })
      .then((rows) => rows.find(isLeadDocumentRow) ?? null),
  ]);
  const returningGuest = returningRow
    ? {
        documentType:
          returningRow.documentType && returningRow.documentType !== UNTYPED_DOC_TYPE && returningRow.documentType !== "PHOTO_PROOF"
            ? returningRow.documentType
            : null,
        documentNumber: returningRow.documentNumber,
        dateOfBirth: returningRow.dateOfBirth,
        gender: returningRow.gender,
        capturedAt: returningRow.capturedAt,
      }
    : null;
  // Which check-in verification paths this guest's profile allows, and the one it points to — the
  // desk defaults to `suggested` and locks the rest with `refused` (the route refuses them too).
  const standing = await resolveVerificationPaths(prisma, { guestProfileId: entry.guestProfileId, entryId: entry.id });
  // This stay's verification — what the check-in gate reads — never the profile's stamp, which a
  // returning guest carries over from an earlier stay (2026-09-18).
  const verification = await findEntryIdentityVerification(prisma, { entryId: entry.id, guestProfileId: entry.guestProfileId });
  // Whether each of this booking's typed dates of birth fits the row it is on (2026-10-23) — a
  // warning the desk shows under the date, never a refusal.
  const ageOf = await partyAgeChecker(prisma, entry.id);
  // The storage key itself is server-internal — expose only whether a file exists.
  return {
    items: items.map(({ storageKey, ...rest }) => ({
      ...rest,
      hasFile: !!storageKey,
      ageCheck: !storageKey && rest.entryId === entry.id ? ageOf(rest.subjectKey, rest.dateOfBirth) : null,
    })),
    documentTypes,
    coverage,
    returningGuest,
    verificationPaths: { suggested: standing.suggested, allowed: standing.allowed, refused: standing.refused },
    verification,
    leadSubjectKey,
  };
}

/**
 * Mark one adult of the party as the lead (2026-10-23, operator: "add a lead mark"). The lead is
 * the guest whose document the Check-in verification vouches for, whose row the returning guest's
 * number is pulled into, and whose name the Check-in step shows (lib/lead-guest).
 *
 * - Only an adult row: a child is never the lead.
 * - Refused while the outgoing or the incoming lead's details are confirmed — "Make changes" first.
 * - A verification recorded for the earlier lead stops counting (it vouched for their document),
 *   so the stay needs it recorded again; the answer says so (`verificationReset`).
 */
export async function setLeadGuest(prisma: PrismaClient, entryId: string, actorId: string, input: { subjectKey: string }) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      status: true,
      currentStage: true,
      inquiryId: true,
      guestProfileId: true,
      leadGuestSubjectKey: true,
      adultCount: true,
      childAges: true,
      guestCount: true,
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  const key = input.subjectKey.trim();
  const slots = derivePartySlots(entry);
  const slot = slots.find((s) => s.key === key);
  if (!slot) throw new ValidationError("That row is not one of this booking's guests — reload the page and pick again");
  if (!adultSubjectKeys(entry).includes(key)) throw new ValidationError(`${slot.label} is a child — the lead is an adult`);

  const previous = resolveLeadSubjectKey(entry);
  const rows = await prisma.guestIdentityDocument.findMany({
    where: { entryId: entry.id, subjectKey: { in: [previous, key] }, storageKey: null },
    select: { subjectKey: true, subjectLabel: true, detailsConfirmedAt: true },
  });
  const nameOf = (k: string) => rows.find((r) => r.subjectKey === k)?.subjectLabel?.trim() || slots.find((s) => s.key === k)?.label || k;
  if (previous === key) return { subjectKey: key, label: nameOf(key), previous, changed: false, verificationReset: false };
  const locked = rows.find((r) => r.detailsConfirmedAt);
  if (locked) {
    throw new PolicyGateBlockedError(
      "GUEST_DETAILS_CONFIRMED",
      `${nameOf(locked.subjectKey!)}'s details are confirmed — use "Make changes" to unlock them before moving the lead`,
      { subjectKey: locked.subjectKey },
    );
  }

  const before = await findEntryIdentityVerification(prisma, { entryId: entry.id, guestProfileId: entry.guestProfileId });
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.entry.update({ where: { id: entry.id }, data: { leadGuestSubjectKey: key } });
    await tx.traceEvent.create({
      data: {
        eventType: "GUEST.LEAD_SET",
        actorId,
        actorLevel: "L1",
        entityType: "Entry",
        entityId: entry.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: { entryId: entry.id, from: previous, fromLabel: nameOf(previous), to: key, toLabel: nameOf(key) },
        createdBy: actorId,
      },
    });
  });
  const after = before ? await findEntryIdentityVerification(prisma, { entryId: entry.id, guestProfileId: entry.guestProfileId }) : null;
  return { subjectKey: key, label: nameOf(key), previous, changed: true, verificationReset: !!before && !after };
}

/** A row's label that is only its slot's own words ("Adult 5", "Child 1 (5y)") — it moves with the slot. */
const GENERIC_ROW_LABEL = /^(Adult|Child|Guest) \d+( \(\d+y\))?$/i;

export type GuestRowSwapSide = {
  subjectKey: string;
  /** The row's own words: "Adult 5", "Child 1 (5y)". */
  row: string;
  /** Who is on the row now — the name typed on it, or null when nothing names them. */
  person: string | null;
  /** Anything recorded on the row: details or a photo. */
  holdsSomeone: boolean;
  /** How the person on this row fits the OTHER row once swapped (null: no date of birth). */
  fitsAfter: { ok: boolean; blocks: boolean; message: string | null } | null;
};

export type GuestRowSwapOutcome = {
  entryId: string;
  a: GuestRowSwapSide;
  b: GuestRowSwapSide;
  /** The lead follows the person: the row it moves to, or null when it stays. */
  leadMovesTo: string | null;
  refusal: string | null;
  swapped: boolean;
  verificationReset: boolean;
};

/**
 * Swap two guests' rows (2026-11-25, operator: "the user accidentally uploaded and posted the adult to
 * the child section and child to adult section — keep a swap guest feature among the rooms"). Everything
 * this booking holds for each row — the typed details, every ID photo (cleared ones too, so the record
 * stays whole), their confirmation — moves to the other row, in one transaction. Nothing is typed again
 * and nothing is lost; a row with nothing on it may be one side (a move).
 *
 * - From Arrival on, while the booking is not sealed — the guest table exists from Arrival.
 * - Confirmed rows may be swapped: the records do not change, only the row they are filed under. It is
 *   its own act with its own question, and History says what moved.
 * - **The lead follows the person**: when the lead's row holds someone, the lead moves with them, and is
 *   refused onto a child's row ("mark another adult as the lead first"). A verification recorded for the
 *   lead's row stops counting when the lead's key changes, as `setLeadGuest` says (`verificationReset`).
 * - A label that is only the slot's words ("Adult 5") is rewritten for the new slot; a name stays.
 * - `dryRun` answers what would happen — how each person fits their new row — and writes nothing.
 */
export async function swapGuestRows(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  input: { a: string; b: string; dryRun?: boolean },
  actorLevel: string = "L1",
): Promise<GuestRowSwapOutcome> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      status: true,
      currentStage: true,
      inquiryId: true,
      guestProfileId: true,
      leadGuestSubjectKey: true,
      adultCount: true,
      childAges: true,
      guestCount: true,
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  const slots = derivePartySlots(entry);
  const aKey = input.a.trim();
  const bKey = input.b.trim();
  const aSlot = slots.find((x) => x.key === aKey);
  const bSlot = slots.find((x) => x.key === bKey);
  if (!aSlot || !bSlot) throw new ValidationError("A row picked is not one of this booking's guests — reload the page and pick again");
  if (aKey === bKey) throw new ValidationError("Pick two different guests' rows to swap");

  const rows = await prisma.guestIdentityDocument.findMany({
    where: { entryId: entry.id, subjectKey: { in: [aKey, bKey] } },
    select: { id: true, subjectKey: true, subjectLabel: true, storageKey: true, clearedAt: true, dateOfBirth: true },
  });
  const live = (k: string) => rows.filter((r) => r.subjectKey === k && !r.clearedAt);
  const detailOf = (k: string) => live(k).find((r) => !r.storageKey) ?? null;
  const personOf = (k: string) => {
    const named = live(k).find((r) => r.subjectLabel?.trim() && !GENERIC_ROW_LABEL.test(r.subjectLabel.trim()));
    return named?.subjectLabel?.trim() ?? null;
  };
  const check = await partyAgeChecker(prisma, entry.id);
  const fitsAfter = (from: string, to: string) => {
    const c = check(to, detailOf(from)?.dateOfBirth ?? null);
    return c ? { ok: c.ok, blocks: c.blocks, message: c.message } : null;
  };
  const side = (k: string, row: string, other: string): GuestRowSwapSide => ({
    subjectKey: k,
    row,
    person: personOf(k),
    holdsSomeone: live(k).length > 0,
    fitsAfter: fitsAfter(k, other),
  });
  const a = side(aKey, aSlot.label, bKey);
  const b = side(bKey, bSlot.label, aKey);

  // The lead follows the person on its row.
  const lead = resolveLeadSubjectKey(entry);
  let leadMovesTo: string | null = null;
  let refusal: string | null = null;
  if (lead === aKey || lead === bKey) {
    const leadSide = lead === aKey ? a : b;
    const otherKey = lead === aKey ? bKey : aKey;
    if (leadSide.holdsSomeone) {
      if (!adultSubjectKeys(entry).includes(otherKey)) {
        refusal = `${leadSide.person ?? leadSide.row} is the lead, and the lead is an adult — mark another adult as the lead first, then swap`;
      } else {
        leadMovesTo = otherKey;
      }
    }
  }
  if (!refusal && !a.holdsSomeone && !b.holdsSomeone) refusal = `Nothing is recorded on ${a.row} or ${b.row} to swap`;
  if (!refusal && entry.currentStage !== null && ["S1", "S2", "S3", "S4"].includes(entry.currentStage)) {
    refusal = "Guests are filed on their rows from Arrival on";
  }
  const preview: GuestRowSwapOutcome = { entryId: entry.id, a, b, leadMovesTo, refusal, swapped: false, verificationReset: false };
  if (input.dryRun) return preview;
  if (refusal) throw new ValidationError(refusal);

  const before = leadMovesTo ? await findEntryIdentityVerification(prisma, { entryId: entry.id, guestProfileId: entry.guestProfileId }) : null;
  const now = new Date();
  const relabel = (label: string | null, toLabel: string) => (label && GENERIC_ROW_LABEL.test(label.trim()) ? toLabel : label);
  await prisma.$transaction(async (tx) => {
    for (const r of rows) {
      const toKey = r.subjectKey === aKey ? bKey : aKey;
      const toLabel = toKey === aKey ? aSlot.label : bSlot.label;
      await tx.guestIdentityDocument.update({
        where: { id: r.id },
        data: { subjectKey: toKey, subjectLabel: relabel(r.subjectLabel, toLabel) },
      });
    }
    if (leadMovesTo) await tx.entry.update({ where: { id: entry.id }, data: { leadGuestSubjectKey: leadMovesTo } });
    await tx.traceEvent.create({
      data: {
        eventType: "GUEST.ROWS_SWAPPED",
        actorId,
        actorLevel: actorLevel as any,
        entityType: "Entry",
        entityId: entry.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: {
          entryId: entry.id,
          a: { subjectKey: aKey, row: aSlot.label, person: a.person, movedTo: bSlot.label },
          b: { subjectKey: bKey, row: bSlot.label, person: b.person, movedTo: aSlot.label },
          records: rows.length,
          leadFrom: leadMovesTo ? lead : null,
          leadTo: leadMovesTo,
        },
        createdBy: actorId,
      },
    });
  });
  const after = before ? await findEntryIdentityVerification(prisma, { entryId: entry.id, guestProfileId: entry.guestProfileId }) : null;
  return { ...preview, swapped: true, verificationReset: !!before && !after };
}

/** Stream-ready bytes for one stored proof, integrity-checked against the recorded SHA-256. */
export async function readIdentityProofFile(prisma: PrismaClient, proofId: string) {
  const row = await prisma.guestIdentityDocument.findUnique({
    where: { id: proofId },
    select: { id: true, storageKey: true, mimeType: true, fileName: true, checksum: true },
  });
  if (!row?.storageKey) throw new NotFoundError("Identity proof file");
  if (row.checksum) {
    const check = await verifyChecksum(row.storageKey, row.checksum);
    if (!check.ok) {
      throw new ValidationError("This ID photo's file has been damaged on the server — take the photo again");
    }
  }
  const bytes = await readDocument(row.storageKey);
  return {
    bytes,
    mimeType: row.mimeType ?? "application/octet-stream",
    fileName: row.fileName ?? `${row.id}`,
  };
}
