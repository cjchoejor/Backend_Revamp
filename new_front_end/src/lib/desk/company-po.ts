import type { EntryDetail } from "@/types/api";

/**
 * The company's PO (purchase order or approval number) — asked before the company's bill, not at
 * Inquiry (2026-12-10, operator: "make it optional and ask before the bill"). It prints on the
 * company's tax invoice as "Your ref".
 *
 * MIRROR of the backend's `lib/company-po.ts` (`enforceCompanyPoAnsweredForBill`): keep the two in
 * step, or the desk offers a bill the backend refuses.
 */

/** A company is on the enquiry — only a company's bill carries a PO. */
export function companyPoAsked(entry: EntryDetail): boolean {
  return !!entry.inquiry?.corporateAccountId;
}

/** The PO is typed, or the desk said the company gave none. */
export function companyPoAnswered(entry: EntryDetail): boolean {
  return !!entry.inquiry?.corporateClientRef?.trim() || !!entry.inquiry?.corporateClientRefNoneAt;
}

/** The share of the bill that goes to the company: anything but the guest's own. */
export function isCompanyShare(billingModel: string | null | undefined): boolean {
  const b = (billingModel ?? "").trim();
  return b !== "" && b !== "GUEST_PAY";
}

/** The company's bill for this share would be refused until its PO is answered. */
export function companyPoWaiting(entry: EntryDetail, share: string | null | undefined): boolean {
  return isCompanyShare(share) && companyPoAsked(entry) && !companyPoAnswered(entry);
}

export function companyNameOf(entry: EntryDetail): string {
  return entry.inquiry?.corporateAccount?.displayName?.trim() || "the company";
}

/** The answer in words: the PO, "they gave none", or null while unasked. */
export function companyPoWords(entry: EntryDetail): string | null {
  const ref = entry.inquiry?.corporateClientRef?.trim();
  if (ref) return ref;
  return entry.inquiry?.corporateClientRefNoneAt ? "they gave none" : null;
}
