import type { Prisma, PrismaClient } from "@prisma/client";
import { BILLING_MODEL_GUEST_PAY } from "./billing-model-defaults.js";
import { StageGateBlockedError } from "./errors.js";

/**
 * The company's PO (purchase order or approval number) — asked before the company's bill, not at
 * Inquiry (2026-12-10, operator: "make it optional and ask before the bill"). It prints on the
 * company's tax invoice as "Your ref" (`taxInvoicePartiesFromEntry`), and a stored paper is never
 * rendered again, so the answer must be in before the bill is made: the PO, or "they gave none".
 *
 * Kept on the enquiry, so one answer serves every stay and event of a trip. The desk mirrors the
 * rule in `companyPoWaiting` (new_front_end/src/lib/desk/company-po.ts): keep the two in step.
 */

type Db = PrismaClient | Prisma.TransactionClient;

export type CompanyPoInquiry = {
  corporateAccountId?: string | null;
  corporateClientRef?: string | null;
  corporateClientRefNoneAt?: Date | null;
};

/** A company is on the enquiry — only a company's bill carries a PO. */
export function companyPoAsked(inq: CompanyPoInquiry | null | undefined): boolean {
  return !!inq?.corporateAccountId;
}

/** The PO is typed, or the desk said the company gave none. */
export function companyPoAnswered(inq: CompanyPoInquiry | null | undefined): boolean {
  return !!inq?.corporateClientRef?.trim() || !!inq?.corporateClientRefNoneAt;
}

/** The share of the bill that goes to the company: anything but the guest's own. */
export function isCompanyShare(billingModel: string | null | undefined): boolean {
  const b = (billingModel ?? "").trim();
  return b !== "" && b !== BILLING_MODEL_GUEST_PAY;
}

/**
 * Refuse to make the company's bill while its PO is unasked. `share` is the payer's share being
 * billed (the folio's own model when the whole bill is). The guest's own share never waits.
 */
export async function enforceCompanyPoAnsweredForBill(db: Db, entryId: string, share: string | null | undefined) {
  if (!isCompanyShare(share)) return;
  const entry = await db.entry.findUnique({
    where: { id: entryId },
    select: {
      inquiry: {
        select: {
          corporateAccountId: true,
          corporateClientRef: true,
          corporateClientRefNoneAt: true,
          corporateAccount: { select: { displayName: true } },
        },
      },
    },
  });
  const inq = entry?.inquiry;
  if (!inq || !companyPoAsked(inq) || companyPoAnswered(inq)) return;
  const who = inq.corporateAccount?.displayName?.trim() || "the company";
  throw new StageGateBlockedError(
    `Ask ${who} for their PO before their bill is made — type it, or say they gave none`,
    "COMPANY_PO_NOT_ASKED",
  );
}
