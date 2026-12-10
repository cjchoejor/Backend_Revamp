import type { Session } from "@/types/session";
import { apiRequest } from "./client";

/** The company's PO, or that they gave none (2026-12-10) — `POST /api/entries/:id/company-po` (L1). */
export async function setCompanyPo(session: Session, entryId: string, body: { reference?: string | null; none?: boolean }) {
  return apiRequest<{ reference: string | null; none: boolean; changed: boolean; papersKept: string[] }>(
    `/api/entries/${entryId}/company-po`,
    { method: "POST", session, body },
  );
}
