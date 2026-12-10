import { StageGateBlockedError } from "../../lib/errors.js";

/**
 * Policy 17 — Guest / inquiry commercial context (SIG-S1 slice).
 * Corporate or Government source channels require a coordinator on the inquiry.
 *
 * The client reference (the company's PO) is no longer asked here (2026-12-10, operator: "make it
 * optional and ask before the bill"): the company's bill waits for it instead —
 * `enforceCompanyPoAnsweredForBill` (lib/company-po.ts). `corporateClientRef` is kept in the input
 * so the callers stay as they are.
 */
export function enforceCorporateOrGovernmentInquiryContextForS1Exit(input: {
  sourceChannel: string | null | undefined;
  corporateClientRef: string | null | undefined;
  corporateCoordinator: string | null | undefined;
}) {
  const source = String(input.sourceChannel ?? "").toUpperCase();
  if (source !== "CORPORATE" && source !== "GOVERNMENT") return;
  if (!String(input.corporateCoordinator ?? "").trim()) {
    throw new StageGateBlockedError("Name the company's coordinator for this booking before Negotiation", "MISSING_CORP_COORDINATOR");
  }
}
