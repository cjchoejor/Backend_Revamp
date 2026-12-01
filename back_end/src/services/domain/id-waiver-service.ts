/**
 * Checking guests in without their ID documents, and out with them still missing (2026-12-01,
 * operator: "sometime at night guests checks in and some of them refuses to give their ID documents,
 * mostly because they are drunk … a user needs to ask the gm or admin for approval to let the check
 * in go in without fulfilling the documents … later they can fill in the details from the right
 * panel guests tab"; ruled the same day: check-out waits until the details are filled in, or the GM
 * or an admin lets the guests leave without them).
 *
 * The desk asks with a message; the ask rings the bell of those who may answer (Admin › Rules › Who
 * approves: approvals.checkInWithoutId, approvals.checkOutWithoutId — the GM by default, an admin
 * always). One who may answer can also decide straight away, without an ask. Every ask and answer is
 * a row here and a History line.
 *
 *   CHECK_IN  — at Check-in, while a guest's details or the lead's ID check are missing. Approved,
 *               check-in goes on without them (the two ID gates in completeCheckInToS7).
 *   CHECK_OUT — on a booking checked in without ID whose details are still missing: the move to
 *               Closed waits for them (collectS8ToS9ReadOnlyFailures), or for this approval.
 */
import { pushAskToApprovers } from "../../lib/web-push.js";
import { Prisma, type PrismaClient } from "@prisma/client";
import { enforceMayApprove, readApprovalRoles, type ApprovalAct, type Level } from "../../lib/approval-roles.js";
import { NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { findEntryIdentityVerification } from "../../lib/identity-verification-path.js";
import { guestDetailsCoverageForEntry } from "./guest-identity-proof-service.js";

type Db = PrismaClient | Prisma.TransactionClient;
type Actor = { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" };
export type IdWaiverKind = "CHECK_IN" | "CHECK_OUT";

const ACT: Record<IdWaiverKind, ApprovalAct> = { CHECK_IN: "CHECKIN_WITHOUT_ID", CHECK_OUT: "CHECKOUT_WITHOUT_ID" };
const TARGET: Partial<Record<Level, string>> = { L2: "FOM", L3: "GM" };

const ROW_SELECT = {
  id: true,
  kind: true,
  status: true,
  reason: true,
  missing: true,
  leadVerified: true,
  requestedBy: true,
  requestedLevel: true,
  requestedAt: true,
  decisionNote: true,
  decidedBy: true,
  decidedLevel: true,
  decidedAt: true,
} satisfies Prisma.IdWaiverRequestSelect;
type Row = Prisma.IdWaiverRequestGetPayload<{ select: typeof ROW_SELECT }>;

async function staffNames(db: Db, ids: string[]): Promise<Map<string, string>> {
  const want = Array.from(new Set(ids.filter(Boolean)));
  if (!want.length) return new Map();
  const staff = await (db as PrismaClient).staffUser.findMany({ where: { id: { in: want } }, select: { id: true, fullName: true } });
  return new Map(staff.map((s) => [s.id, s.fullName]));
}

function shape(r: Row, names: Map<string, string>) {
  const missing = Array.isArray(r.missing) ? (r.missing as Array<{ key?: string; label?: string }>).map((m) => ({ key: String(m.key ?? ""), label: String(m.label ?? "") })) : [];
  return {
    id: r.id,
    kind: r.kind as IdWaiverKind,
    status: r.status as "REQUESTED" | "APPROVED" | "REJECTED" | "WITHDRAWN",
    reason: r.reason,
    missing,
    leadVerified: r.leadVerified,
    requestedBy: r.requestedBy,
    requestedByName: names.get(r.requestedBy) ?? null,
    requestedAt: r.requestedAt.toISOString(),
    decisionNote: r.decisionNote,
    decidedBy: r.decidedBy,
    decidedByName: r.decidedBy ? names.get(r.decidedBy) ?? null : null,
    decidedLevel: r.decidedLevel,
    decidedAt: r.decidedAt?.toISOString() ?? null,
  };
}
export type IdWaiverRow = ReturnType<typeof shape>;

/** Whose details are missing now, and whether the lead's ID check is recorded for this stay. */
async function idsNow(db: Db, entryId: string, guestProfileId: string | null) {
  const coverage = await guestDetailsCoverageForEntry(db as PrismaClient, entryId);
  const verification = await findEntryIdentityVerification(db as PrismaClient, { entryId, guestProfileId });
  const leadVerified = !!verification?.verifiedAt;
  const missing = coverage.vipExempt ? [] : coverage.missing.map((m) => ({ key: m.key, label: m.label }));
  return { vipExempt: coverage.vipExempt, missing, leadVerified, complete: leadVerified && missing.length === 0 };
}

/** "Guest 2 and Guest 3 have no ID details · the lead's ID is not checked". */
export function missingWords(missing: Array<{ label: string }>, leadVerified: boolean): string {
  const names = missing.map((m) => m.label);
  const who =
    names.length === 0
      ? null
      : names.length === 1
        ? `${names[0]} has no ID details`
        : names.length <= 3
          ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} have no ID details`
          : `${names.length} guests have no ID details`;
  return [who, leadVerified ? null : "the lead's ID is not checked"].filter(Boolean).join(" · ") || "every guest's ID is on file";
}

/**
 * Where the guests' IDs stand for this booking: what is missing now, the asks and answers of each
 * kind, and what each gate reads. Read-only.
 */
export async function readIdStanding(prisma: Db, entryId: string) {
  const entry = await (prisma as PrismaClient).entry.findUnique({
    where: { id: entryId },
    select: { id: true, status: true, currentStage: true, guestProfileId: true },
  });
  if (!entry) throw new NotFoundError("Entry");
  const now = await idsNow(prisma, entryId, entry.guestProfileId);
  const rows = await (prisma as PrismaClient).idWaiverRequest.findMany({ where: { entryId }, orderBy: { createdAt: "desc" }, select: ROW_SELECT });
  const names = await staffNames(prisma, rows.flatMap((r) => [r.requestedBy, r.decidedBy ?? ""]));
  const of = (kind: IdWaiverKind) => {
    const mine = rows.filter((r) => r.kind === kind);
    const open = mine.find((r) => r.status === "REQUESTED") ?? null;
    const approved = mine.find((r) => r.status === "APPROVED") ?? null;
    const latest = mine[0] ?? null;
    return {
      open: open ? shape(open, names) : null,
      approved: approved ? shape(approved, names) : null,
      /** The latest answer when it was no (or the desk took it back) and nothing is open or approved. */
      turnedDown: !open && !approved && latest && (latest.status === "REJECTED" || latest.status === "WITHDRAWN") ? shape(latest, names) : null,
    };
  };
  const checkIn = of("CHECK_IN");
  const checkOut = of("CHECK_OUT");
  const checkedInWithout = !!checkIn.approved;
  const [inRoles, outRoles] = await Promise.all([readApprovalRoles(prisma, ACT.CHECK_IN), readApprovalRoles(prisma, ACT.CHECK_OUT)]);
  return {
    entryId,
    stage: entry.currentStage,
    vipExempt: now.vipExempt,
    missing: now.missing,
    leadVerified: now.leadVerified,
    complete: now.complete,
    missingWords: missingWords(now.missing, now.leadVerified),
    checkIn,
    checkOut,
    /** Check-in may go on as far as the IDs go. */
    checkInMet: now.complete || checkedInWithout,
    /** The booking was checked in without ID. */
    checkedInWithout,
    /** The details still owed on a booking checked in without them. */
    owed: checkedInWithout && !now.complete,
    /** The move to Closed may go on as far as the IDs go. */
    checkOutMet: !checkedInWithout || now.complete || !!checkOut.approved,
    approvers: { checkIn: inRoles.words, checkOut: outRoles.words },
  };
}
export type IdStanding = Awaited<ReturnType<typeof readIdStanding>>;

function assertStage(kind: IdWaiverKind, entry: { status: string; currentStage: string | null }) {
  if (entry.status !== "ACTIVE") throw new PolicyGateBlockedError("ENTRY_NOT_ACTIVE", "This booking is not active — there is nothing to ask about its IDs");
  if (kind === "CHECK_IN" && entry.currentStage !== "S6") {
    throw new PolicyGateBlockedError(
      "NOT_AT_S6",
      entry.currentStage === "S7" || entry.currentStage === "S8"
        ? "The guests are already checked in — fill the details in on the Guests tab"
        : "This is asked at Check-in, when the guests are at the desk",
    );
  }
  if (kind === "CHECK_OUT" && entry.currentStage !== "S7" && entry.currentStage !== "S8") {
    throw new PolicyGateBlockedError("NOT_AT_S7_S8", "This is asked during the stay or at Check-out");
  }
}

async function loadForAsk(prisma: Db, entryId: string) {
  const entry = await (prisma as PrismaClient).entry.findUnique({
    where: { id: entryId },
    select: { id: true, status: true, currentStage: true, inquiryId: true, guestProfileId: true, segments: { where: { sealedAt: null }, orderBy: { startedAt: "desc" }, take: 1, select: { id: true } } },
  });
  if (!entry) throw new NotFoundError("Entry");
  return entry;
}

function nothingToAsk(kind: IdWaiverKind, standing: IdStanding) {
  if (standing.complete) {
    throw new PolicyGateBlockedError("IDS_ON_FILE", "Every guest's ID details are on file — nothing to ask");
  }
  if (kind === "CHECK_IN" && standing.checkIn.approved) throw new PolicyGateBlockedError("ALREADY_APPROVED", "Check-in without ID is already approved");
  if (kind === "CHECK_OUT") {
    if (!standing.checkedInWithout) throw new PolicyGateBlockedError("NOT_CHECKED_IN_WITHOUT", "The guests were checked in with their IDs — nothing to ask");
    if (standing.checkOut.approved) throw new PolicyGateBlockedError("ALREADY_APPROVED", "Checking out without the IDs is already approved");
  }
}

/** The desk asks the GM (or whoever Admin › Rules says) to let it go on without the IDs (L1). */
export async function requestIdWaiver(prisma: PrismaClient, actor: Actor, input: { entryId: string; kind: IdWaiverKind; reason: string }) {
  const reason = input.reason?.trim();
  if (!reason) throw new ValidationError("Write what happened — the GM reads it before answering");
  const entry = await loadForAsk(prisma, input.entryId);
  assertStage(input.kind, entry);
  const standing = await readIdStanding(prisma, input.entryId);
  nothingToAsk(input.kind, standing);
  const side = input.kind === "CHECK_IN" ? standing.checkIn : standing.checkOut;
  if (side.open) {
    const who = standing.approvers[input.kind === "CHECK_IN" ? "checkIn" : "checkOut"];
    throw new PolicyGateBlockedError("ALREADY_ASKED", `The ask is already with ${who} — wait for the answer, or take it back`);
  }
  const roles = await readApprovalRoles(prisma, ACT[input.kind]);
  const targets = roles.levels.map((l) => TARGET[l]).filter((t): t is string => !!t);

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const created = await tx.idWaiverRequest.create({
      data: {
        entryId: entry.id,
        segmentId: entry.segments[0]?.id ?? null,
        kind: input.kind,
        status: "REQUESTED",
        reason,
        missing: standing.missing as unknown as Prisma.InputJsonValue,
        leadVerified: standing.leadVerified,
        requestedBy: actor.actorId,
        requestedLevel: actor.actorLevel,
        requestedAt: now,
      },
      select: { id: true },
    });
    const payload = { entryId: entry.id, requestId: created.id, kind: input.kind, reason, missing: standing.missingWords };
    await tx.traceEvent.create({
      data: {
        eventType: "ID_WAIVER.REQUESTED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "IdWaiverRequest",
        entityId: created.id,
        operation: "CREATE",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload,
        createdBy: actor.actorId,
      },
    });
    // Rings the bell of those who may answer — the "Alerts sent" feed reads the NOTIFICATION.* traces.
    await tx.traceEvent.create({
      data: {
        eventType: "NOTIFICATION.ID_WAIVER_REQUESTED",
        actorId: "SYSTEM",
        actorLevel: "SYSTEM",
        entityType: "IdWaiverRequest",
        entityId: created.id,
        operation: "NOTIFY",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: { ...payload, targets: targets.length ? targets : ["GM"], dispatchedAt: now.toISOString() },
        createdBy: "SYSTEM",
      },
    });
  });
  // The approvers are told on their phones.
  void pushAskToApprovers(prisma, { act: input.kind === "CHECK_IN" ? "CHECKIN_WITHOUT_ID" : "CHECKOUT_WITHOUT_ID", entryId: entry.id, message: reason, askedBy: actor.actorId });
  return readIdStanding(prisma, input.entryId);
}

/** The desk takes its own ask back before it is answered. */
export async function withdrawIdWaiver(prisma: PrismaClient, actor: Actor, input: { entryId: string; requestId: string }) {
  const row = await prisma.idWaiverRequest.findUnique({ where: { id: input.requestId }, select: { id: true, entryId: true, status: true, kind: true } });
  if (!row || row.entryId !== input.entryId) throw new NotFoundError("IdWaiverRequest");
  if (row.status !== "REQUESTED") throw new PolicyGateBlockedError("NOT_OPEN", "This ask has already been answered");
  const entry = await loadForAsk(prisma, input.entryId);
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.idWaiverRequest.update({
      where: { id: row.id },
      data: { status: "WITHDRAWN", decisionNote: "Taken back by the desk", decidedBy: actor.actorId, decidedLevel: actor.actorLevel, decidedAt: now },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "ID_WAIVER.WITHDRAWN",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "IdWaiverRequest",
        entityId: row.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: { entryId: entry.id, requestId: row.id, kind: row.kind },
        createdBy: actor.actorId,
      },
    });
  });
  return readIdStanding(prisma, input.entryId);
}

/**
 * The answer, by whoever Admin › Rules › Who approves names (the GM by default, an admin always).
 * With no ask open, one who may answer decides straight away — and then says why.
 */
export async function decideIdWaiver(
  prisma: PrismaClient,
  actor: Actor,
  input: { entryId: string; kind: IdWaiverKind; requestId?: string | null; decision: "APPROVE" | "REJECT"; note?: string | null },
) {
  await enforceMayApprove(prisma, ACT[input.kind], actor.actorLevel);
  const note = input.note?.trim() || null;
  const entry = await loadForAsk(prisma, input.entryId);
  assertStage(input.kind, entry);
  const standing = await readIdStanding(prisma, input.entryId);
  const side = input.kind === "CHECK_IN" ? standing.checkIn : standing.checkOut;
  const open = side.open;
  if (input.requestId && (!open || open.id !== input.requestId)) {
    throw new PolicyGateBlockedError("NOT_OPEN", "This ask has already been answered, or was taken back");
  }

  const now = new Date();
  if (input.decision === "REJECT") {
    if (!open) throw new PolicyGateBlockedError("NOTHING_TO_TURN_DOWN", "No ask is waiting — nothing to turn down");
    if (!note) throw new ValidationError("Say why — the desk reads it");
    await prisma.$transaction(async (tx) => {
      await tx.idWaiverRequest.update({
        where: { id: open.id },
        data: { status: "REJECTED", decisionNote: note, decidedBy: actor.actorId, decidedLevel: actor.actorLevel, decidedAt: now },
      });
      await tx.traceEvent.create({
        data: {
          eventType: "ID_WAIVER.REJECTED",
          actorId: actor.actorId,
          actorLevel: actor.actorLevel,
          entityType: "IdWaiverRequest",
          entityId: open.id,
          operation: "UPDATE",
          timestamp: now,
          stageContext: entry.currentStage,
          inquiryId: entry.inquiryId,
          entryId: entry.id,
          payload: { entryId: entry.id, requestId: open.id, kind: input.kind, note },
          createdBy: actor.actorId,
        },
      });
    });
    return readIdStanding(prisma, input.entryId);
  }

  nothingToAsk(input.kind, standing);
  if (!open && !note) throw new ValidationError("Say why the guests go on without their IDs — it goes on the booking's history");
  await prisma.$transaction(async (tx) => {
    const decided = { status: "APPROVED", decisionNote: note, decidedBy: actor.actorId, decidedLevel: actor.actorLevel, decidedAt: now };
    const row = open
      ? await tx.idWaiverRequest.update({ where: { id: open.id }, data: decided, select: { id: true } })
      : await tx.idWaiverRequest.create({
          data: {
            ...decided,
            entryId: entry.id,
            segmentId: entry.segments[0]?.id ?? null,
            kind: input.kind,
            reason: note!,
            missing: standing.missing as unknown as Prisma.InputJsonValue,
            leadVerified: standing.leadVerified,
            requestedBy: actor.actorId,
            requestedLevel: actor.actorLevel,
            requestedAt: now,
          },
          select: { id: true },
        });
    await tx.traceEvent.create({
      data: {
        eventType: "ID_WAIVER.APPROVED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "IdWaiverRequest",
        entityId: row.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: entry.currentStage,
        inquiryId: entry.inquiryId,
        entryId: entry.id,
        payload: { entryId: entry.id, requestId: row.id, kind: input.kind, askedByDesk: !!open, note, missing: standing.missingWords },
        createdBy: actor.actorId,
      },
    });
  });
  return readIdStanding(prisma, input.entryId);
}

/** Check-in goes on without the ID gates: an approved check-in without ID. */
export async function checkInWithoutIdApproved(prisma: Db, entryId: string): Promise<boolean> {
  const row = await (prisma as PrismaClient).idWaiverRequest.findFirst({ where: { entryId, kind: "CHECK_IN", status: "APPROVED" }, select: { id: true } });
  return !!row;
}

/**
 * What the move to Closed waits for (2026-12-01): a booking checked in without ID whose details are
 * still missing, and no approval to leave without them. Null when nothing waits.
 */
export async function idsOwedAtCheckout(prisma: Db, entryId: string): Promise<{ words: string; approvers: string } | null> {
  const s = await readIdStanding(prisma, entryId);
  if (s.checkOutMet) return null;
  return { words: s.missingWords, approvers: s.approvers.checkOut };
}

/** An ask left open when the act it was for has happened anyway. Best-effort. */
export async function closeMootIdWaivers(prisma: Db, entryId: string, kind: IdWaiverKind, why: string) {
  const db = prisma as PrismaClient;
  const open = await db.idWaiverRequest.findMany({ where: { entryId, kind, status: "REQUESTED" }, select: { id: true } });
  if (!open.length) return 0;
  await db.idWaiverRequest.updateMany({
    where: { id: { in: open.map((o) => o.id) }, status: "REQUESTED" },
    data: { status: "WITHDRAWN", decisionNote: why, decidedBy: "SYSTEM", decidedLevel: "SYSTEM", decidedAt: new Date() },
  });
  return open.length;
}
