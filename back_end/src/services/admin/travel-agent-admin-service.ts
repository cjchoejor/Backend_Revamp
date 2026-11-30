import type { Prisma, PrismaClient } from "@prisma/client";
import { ContactMode } from "@prisma/client";
import { AppError, NotFoundError, ValidationError } from "../../lib/errors.js";
import { writeAdminAuditEvent } from "../../lib/admin/write-admin-audit.js";
import { captureSnapshotTx } from "../../lib/admin/entity-version-snapshot.js";
import { allocateReadableId } from "../../lib/readable-id.js";
import { appendContact, cleanCoordinators, type CoordinatorContact } from "../../lib/admin/contact-list.js";
import { cleanPhone, loosePhone } from "../../lib/phone-numbers.js";
import { PARTY_LOOKUP_LIMIT, cleanAdvancePercent } from "../../lib/admin/party-lookup.js";

export type { CoordinatorContact };

export type TravelAgentInput = {
  displayName: string;
  /** The advance asked of a booking through them, as a percentage of the stay. Null is not set. */
  advancePercent?: number | null;
  contactNumbers?: string[] | null;
  contactEmail?: string | null;
  modeOfContact?: ContactMode | null;
  /** The agency's contact persons [{ name, phone?, email? }] — who actually rings in bookings. */
  coordinators?: CoordinatorContact[];
  notes?: string | null;
  isActive?: boolean;
};

/** Trim, drop blanks, de-duplicate — a stored empty string reads as "has a number" downstream. */
export function cleanNumbers(v: string[] | null | undefined): string[] | null {
  if (v == null) return null;
  // Every number in the one stored form, or refused in words (2026-11-05).
  return [...new Set(v.map((s) => cleanPhone(String(s), `The number "${String(s).trim()}"`)).filter((s): s is string => !!s))];
}

/** The same for numbers read from an old file: the stored form when it can be read, else as it was. */
export function looseNumbers(v: string[] | null | undefined): string[] | null {
  if (v == null) return null;
  return [...new Set(v.map((s) => loosePhone(String(s))).filter((s): s is string => !!s))];
}

const ALLOWED_CONTACT_MODES: ContactMode[] = [
  ContactMode.PHONE,
  ContactMode.EMAIL,
  ContactMode.WHATSAPP,
  ContactMode.IN_PERSON,
  ContactMode.OTHER,
];

function validateContactMode(v: unknown): ContactMode {
  if (typeof v !== "string") throw new ValidationError("Pick how the agency is reached");
  if (!ALLOWED_CONTACT_MODES.includes(v as ContactMode)) {
    throw new ValidationError("Pick how the agency is reached: phone, email, WhatsApp, in person or other");
  }
  return v as ContactMode;
}

export async function listTravelAgents(prisma: PrismaClient, input?: { includeInactive?: boolean }) {
  return prisma.travelAgent.findMany({
    where: input?.includeInactive ? undefined : { isActive: true },
    orderBy: [{ isActive: "desc" }, { displayName: "asc" }],
  });
}

export async function getTravelAgent(prisma: PrismaClient, id: string) {
  const row = await prisma.travelAgent.findUnique({ where: { id } });
  if (!row) throw new NotFoundError("TravelAgent");
  return row;
}

export async function createTravelAgent(
  prisma: PrismaClient,
  input: TravelAgentInput,
  actorId: string,
  opts: { source?: "ADMIN" | "DESK" | "IMPORT" } = {},
) {
  if (!input.displayName?.trim()) throw new ValidationError("Give the agency's name");
  const mode = input.modeOfContact != null ? validateContactMode(input.modeOfContact) : ContactMode.PHONE;

  return prisma.$transaction(async (tx) => {
    const id = await allocateReadableId(tx, "TRAVEL_AGENT" as const);
    const created = await tx.travelAgent.create({
      data: {
        id,
        displayName: input.displayName.trim(),
        // An old file's number that cannot be read is kept for a person to put right, not a stopped load.
        contactNumbers: (opts.source === "IMPORT" ? looseNumbers(input.contactNumbers) : cleanNumbers(input.contactNumbers)) ?? [],
        contactEmail: input.contactEmail?.trim() || null,
        modeOfContact: mode,
        coordinators: cleanCoordinators(input.coordinators),
        advancePercent: cleanAdvancePercent(input.advancePercent) ?? null,
        notes: input.notes?.trim() || null,
        isActive: input.isActive ?? true,
        createdBy: actorId,
      },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.TRAVEL_AGENT_CREATED",
      entityType: "TravelAgent",
      entityId: created.id,
      operation: "CREATE",
      payload: { displayName: created.displayName, source: opts.source ?? "ADMIN" },
    });
    return created;
  });
}

/**
 * A new agency rang in — file it from the desk (2026-09-29, operator: "a new travel agent which was
 * not listed in the admin console — how do I start the inquiry?"). Creating an agency was L4-only,
 * so the desk could only start the lead unlinked, and a booking can never be attached to an agency
 * later. This is the narrow L1 door: the name and the contact the caller gives, filed as an ACTIVE
 * agency with NO rate package of its own — the rates are the admin's to set, and until then the
 * booking prices on the hotel's common package (the house fallback for a party) and the desk
 * negotiates at Negotiation. It is the same shape as the contact-person quick-add: what an intake
 * call can capture, nothing commercial.
 *
 * A name already on file (active, case-insensitive) is refused naming it — the desk should pick
 * it, not make a second "Bhutan Travels". Audited like an admin create, with `source: "DESK"`.
 */
export async function createTravelAgentFromDesk(
  prisma: PrismaClient,
  input: { displayName: string; phone?: string | null; email?: string | null },
  actorId: string,
) {
  const displayName = input.displayName?.trim() ?? "";
  if (!displayName) throw new ValidationError("Give the agency's name");
  const existing = await prisma.travelAgent.findFirst({
    where: { isActive: true, displayName: { equals: displayName, mode: "insensitive" } },
    select: { id: true, displayName: true },
  });
  if (existing) {
    throw new AppError(409, {
      error: "TravelAgentExists",
      message: `${existing.displayName} is already on file — pick it from the list instead of filing it again`,
      details: { code: "TRAVEL_AGENT_EXISTS", travelAgentId: existing.id },
    });
  }
  const phone = cleanPhone(input.phone, "The agency's phone");
  const email = input.email?.trim() || null;
  return createTravelAgent(
    prisma,
    {
      displayName,
      contactNumbers: phone ? [phone] : [],
      contactEmail: email,
      modeOfContact: email && !phone ? ContactMode.EMAIL : ContactMode.PHONE,
      notes: "Filed from the desk at intake — no rate package of its own yet",
    },
    actorId,
    { source: "DESK" },
  );
}

export async function updateTravelAgent(
  prisma: PrismaClient,
  id: string,
  input: Partial<TravelAgentInput>,
  actorId: string,
) {
  const existing = await prisma.travelAgent.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("TravelAgent");

  if (input.modeOfContact !== undefined && input.modeOfContact !== null) {
    validateContactMode(input.modeOfContact);
  }

  return prisma.$transaction(async (tx) => {
    await captureSnapshotTx(tx, { entityType: "TravelAgent", entityId: id, actorId });
    const updated = await tx.travelAgent.update({
      where: { id },
      data: {
        displayName: input.displayName?.trim(),
        contactNumbers: input.contactNumbers === undefined ? undefined : (cleanNumbers(input.contactNumbers) ?? []),
        contactEmail: input.contactEmail === undefined ? undefined : input.contactEmail?.trim() || null,
        modeOfContact: input.modeOfContact ?? undefined,
        coordinators: input.coordinators === undefined ? undefined : cleanCoordinators(input.coordinators),
        advancePercent: cleanAdvancePercent(input.advancePercent),
        notes: input.notes === undefined ? undefined : input.notes?.trim() || null,
        isActive: input.isActive,
      },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.TRAVEL_AGENT_UPDATED",
      entityType: "TravelAgent",
      entityId: id,
      operation: "UPDATE",
      payload: {
        fieldsChanged: Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined),
      },
    });
    return updated;
  });
}

/**
 * Append one contact person to an agency's list.
 *
 * Unlike the rest of this service this is reachable at L1 (see the desk lookup route): a new
 * contact person at an agency surfaces during an intake call, and the number is only worth having
 * if the operator who heard it can store it. Appending is the whole of the granted authority —
 * existing contacts can't be renamed or removed here, only through the L4 update path.
 *
 * Idempotent by phone: re-adding a number already on the agency returns the stored contact with
 * `added: false` and writes nothing.
 */
export async function addTravelAgentContact(
  prisma: PrismaClient,
  id: string,
  contact: CoordinatorContact,
  actorId: string,
) {
  const existing = await prisma.travelAgent.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("TravelAgent");
  if (!contact?.name?.trim()) throw new ValidationError("Give the contact person's name");

  const result = appendContact(existing.coordinators, contact);
  if (!result.added) {
    return { agent: existing, contact: result.contact, added: false as const };
  }

  const agent = await prisma.$transaction(async (tx) => {
    await captureSnapshotTx(tx, { entityType: "TravelAgent", entityId: id, actorId });
    const updated = await tx.travelAgent.update({
      where: { id },
      data: { coordinators: result.coordinators as Prisma.InputJsonValue },
    });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.TRAVEL_AGENT_CONTACT_ADDED",
      entityType: "TravelAgent",
      entityId: id,
      operation: "UPDATE",
      payload: { displayName: updated.displayName, contact: result.contact },
    });
    return updated;
  });

  return { agent, contact: result.contact, added: true as const };
}

export async function deactivateTravelAgent(prisma: PrismaClient, id: string, actorId: string) {
  const existing = await prisma.travelAgent.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("TravelAgent");
  if (!existing.isActive) return existing;

  return prisma.$transaction(async (tx) => {
    await captureSnapshotTx(tx, { entityType: "TravelAgent", entityId: id, actorId });
    const updated = await tx.travelAgent.update({ where: { id }, data: { isActive: false } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.TRAVEL_AGENT_DEACTIVATED",
      entityType: "TravelAgent",
      entityId: id,
      operation: "UPDATE",
      payload: { displayName: updated.displayName },
    });
    return updated;
  });
}

/**
 * Delete an agency for good (2026-11-03, operator: "keep a delete option for travel agents, not just
 * deactivate"). Only one nothing depends on: an enquiry through it, or on one of its packages, is a
 * record whose bookings and bills name it, so that is refused in words and deactivating is the way.
 * Its packages and old rate cards go with it. What was deleted stays on the audit trail.
 */
export async function deleteTravelAgent(prisma: PrismaClient, id: string, actorId: string) {
  const agent = await prisma.travelAgent.findUnique({
    where: { id },
    include: { ratePackages: { select: { id: true, name: true, roomBaseRate: true } } },
  });
  if (!agent) throw new NotFoundError("Travel agent");
  const packageIds = agent.ratePackages.map((p) => p.id);
  const enquiries = await prisma.inquiry.count({
    where: { OR: [{ travelAgentId: id }, ...(packageIds.length ? [{ ratePackageId: { in: packageIds } }] : [])] },
  });
  if (enquiries > 0) {
    throw new AppError(409, {
      error: "TravelAgentInUse",
      message: `${agent.displayName} has ${enquiries} ${enquiries === 1 ? "enquiry" : "enquiries"} on record, so it cannot be deleted: their bookings and bills name it. Deactivate it instead, and it stops being offered.`,
      details: { code: "TRAVEL_AGENT_IN_USE", enquiries },
    });
  }
  return prisma.$transaction(async (tx) => {
    const cards = await tx.rateCard.deleteMany({ where: { partyType: "TRAVEL_AGENT", partyId: id } });
    await tx.ratePackage.deleteMany({ where: { travelAgentId: id } });
    await tx.travelAgent.delete({ where: { id } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.TRAVEL_AGENT_DELETED",
      entityType: "TravelAgent",
      entityId: id,
      operation: "DELETE",
      payload: {
        displayName: agent.displayName,
        contactNumbers: agent.contactNumbers,
        contactEmail: agent.contactEmail,
        coordinators: agent.coordinators,
        packages: agent.ratePackages.map((p) => ({ name: p.name, roomBaseRate: p.roomBaseRate.toString() })),
        rateCardsDeleted: cards.count,
      },
    });
    return { deleted: true, id, displayName: agent.displayName, packagesDeleted: packageIds.length };
  });
}

export async function reactivateTravelAgent(prisma: PrismaClient, id: string, actorId: string) {
  const existing = await prisma.travelAgent.findUnique({ where: { id } });
  if (!existing) throw new NotFoundError("TravelAgent");
  if (existing.isActive) return existing;

  return prisma.$transaction(async (tx) => {
    await captureSnapshotTx(tx, { entityType: "TravelAgent", entityId: id, actorId });
    const updated = await tx.travelAgent.update({ where: { id }, data: { isActive: true } });
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: "ADMIN.TRAVEL_AGENT_REACTIVATED",
      entityType: "TravelAgent",
      entityId: id,
      operation: "UPDATE",
      payload: { displayName: updated.displayName },
    });
    return updated;
  });
}

/**
 * Search by name (case-insensitive substring), for the front-desk picker.
 *
 * An empty query lists every active agent rather than nothing: the operator taking a call
 * usually knows the agency by sight, not by spelling, so the picker opens as a browsable
 * dropdown and narrows as they type. The cap is sized to clear the real roster (127 agents
 * came in from the legacy import) — a caller that receives exactly `PARTY_LOOKUP_LIMIT` rows
 * should say the list was cut rather than present it as the whole roster.
 */
export async function searchTravelAgents(prisma: PrismaClient, query: string) {
  const q = query.trim();
  return prisma.travelAgent.findMany({
    where: { isActive: true, ...(q ? { displayName: { contains: q, mode: "insensitive" } } : {}) },
    orderBy: { displayName: "asc" },
    take: PARTY_LOOKUP_LIMIT,
  });
}
