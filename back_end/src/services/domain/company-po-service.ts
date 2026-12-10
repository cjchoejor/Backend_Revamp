import { InvoiceState, InvoiceType, type PrismaClient } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { companyPoAsked } from "../../lib/company-po.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import * as auditService from "../infrastructure/audit-service.js";

/**
 * Record the company's PO, or that they gave none (2026-12-10) — at any step, from the booking or
 * from the company's bill, which waits for it (`enforceCompanyPoAnsweredForBill`). Kept on the
 * enquiry: one answer for every stay and event of the trip. A tax invoice already made keeps the
 * PO it printed (stored papers are write-once); the answer names those papers so the desk can say so.
 */
export async function setCompanyPo(
  prisma: PrismaClient,
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
  input: { entryId: string; reference?: string | null; none?: boolean | null },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: input.entryId },
    select: {
      id: true,
      status: true,
      inquiryId: true,
      inquiry: {
        select: {
          id: true,
          corporateAccountId: true,
          corporateClientRef: true,
          corporateClientRefNoneAt: true,
          corporateAccount: { select: { displayName: true } },
        },
      },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  const inq = entry.inquiry;
  if (!inq || !companyPoAsked(inq)) {
    throw new ValidationError("This booking has no company on it — a PO is asked only of a company");
  }

  const reference = (input.reference ?? "").trim();
  const none = input.none === true;
  if (reference && none) throw new ValidationError("Type their PO, or say they gave none — not both");
  if (!reference && !none) throw new ValidationError("Type their PO, or say they gave none");
  if (reference.length > 200) throw new ValidationError("The PO is longer than 200 characters — shorten it");

  const before = { reference: inq.corporateClientRef?.trim() || null, none: !!inq.corporateClientRefNoneAt };
  const after = { reference: reference || null, none };
  const papersKept = async () =>
    (
      await prisma.invoice.findMany({
        where: {
          entry: { inquiryId: inq.id },
          invoiceType: InvoiceType.FINAL,
          roomId: null,
          state: { not: InvoiceState.SUPERSEDED },
          pdfStorageKey: { not: null },
        },
        select: { id: true, invoiceNumber: true },
        orderBy: { createdAt: "asc" },
      })
    ).map((i) => i.invoiceNumber ?? i.id);

  if (before.reference === after.reference && before.none === after.none) {
    return { ...after, changed: false, papersKept: await papersKept() };
  }

  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.inquiry.update({
      where: { id: inq.id },
      data: reference
        ? {
            corporateClientRef: reference,
            corporateClientRefNoneAt: null,
            corporateClientRefNoneBy: null,
            corporateContextCapturedAt: now,
            corporateContextCapturedBy: actor.actorId,
          }
        : { corporateClientRef: null, corporateClientRefNoneAt: now, corporateClientRefNoneBy: actor.actorId },
    });
    await auditService.emit(tx as unknown as PrismaClient, { actorId: actor.actorId, actorLevel: actor.actorLevel }, {
      eventType: "INQUIRY.COMPANY_PO_SET",
      entityType: "Inquiry",
      entityId: inq.id,
      operation: "UPDATE",
      timestamp: now,
      inquiryId: inq.id,
      entryId: entry.id,
      payload: { company: inq.corporateAccount?.displayName ?? null, from: before, to: after },
      createdBy: actor.actorId,
    });
  });
  return { ...after, changed: true, papersKept: await papersKept() };
}
