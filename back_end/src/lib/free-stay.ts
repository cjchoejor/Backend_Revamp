import type { Prisma, PrismaClient } from "@prisma/client";
import { toDecimal } from "./money.js";
import { resolveBillQuotation } from "./operative-quotation.js";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * A stay given wholly free of charge (2026-12-12, the client: "if the whole stay is foc, who pays
 * section and advance asking section is not needed"): every room on the pass's quotation is FoC and
 * the quotation comes to nothing. Set up then asks neither who pays nor about an advance — the system
 * answers both (`answerFreeStayTx` in s3-folio-service): the payer Set up would start on, and no
 * advance. A stay with one paying room, or priced flat with no rooms set out, is not free.
 */
export function quotationIsFreeOfCharge(q: { totalAmount: unknown; commercialTerms: unknown } | null | undefined): boolean {
  if (!q) return false;
  const rooms = ((q.commercialTerms ?? {}) as { roomCompositions?: Array<{ isFoc?: boolean }> }).roomCompositions;
  if (!Array.isArray(rooms) || rooms.length === 0) return false;
  if (!rooms.every((r) => r?.isFoc === true)) return false;
  if (q.totalAmount == null) return false;
  return toDecimal(q.totalAmount as string).isZero();
}

/** Whether this booking's current pass is a stay given wholly free of charge. */
export async function stayIsFreeOfCharge(db: Db, entryId: string): Promise<boolean> {
  const e = await db.entry.findUnique({
    where: { id: entryId },
    select: {
      kind: true,
      segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { id: true } },
      quotations: { select: { id: true, segmentId: true, state: true, versionNumber: true, createdAt: true, totalAmount: true, commercialTerms: true } },
    },
  });
  if (!e || e.kind !== "ROOMS") return false;
  return quotationIsFreeOfCharge(resolveBillQuotation(e.quotations, e.segments[0]?.id ?? null));
}
