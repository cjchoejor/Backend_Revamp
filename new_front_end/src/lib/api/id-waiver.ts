import type { Session } from "@/types/session";
import { apiRequest } from "./client";

/**
 * Checking guests in without their ID documents, and out with them still missing (2026-12-01).
 * The desk asks with a message; the GM or an admin (Admin › Rules › Who approves) answers. Every
 * word of where the IDs stand is the server's (`GET /api/entries/:id/id-waiver`).
 */
export type IdWaiverKind = "CHECK_IN" | "CHECK_OUT";

export type IdWaiverRow = {
  id: string;
  kind: IdWaiverKind;
  status: "REQUESTED" | "APPROVED" | "REJECTED" | "WITHDRAWN";
  reason: string;
  missing: Array<{ key: string; label: string }>;
  leadVerified: boolean;
  requestedBy: string;
  requestedByName: string | null;
  requestedAt: string;
  decisionNote: string | null;
  decidedBy: string | null;
  decidedByName: string | null;
  decidedLevel: string | null;
  decidedAt: string | null;
};

type Side = { open: IdWaiverRow | null; approved: IdWaiverRow | null; turnedDown: IdWaiverRow | null };

export type IdStanding = {
  entryId: string;
  stage: string;
  vipExempt: boolean;
  missing: Array<{ key: string; label: string }>;
  leadVerified: boolean;
  complete: boolean;
  /** "Adult 1 and Adult 2 have no ID details · the lead's ID is not checked". */
  missingWords: string;
  checkIn: Side;
  checkOut: Side;
  checkInMet: boolean;
  checkedInWithout: boolean;
  owed: boolean;
  checkOutMet: boolean;
  /** Who answers each ask, in words ("the GM or an admin"). */
  approvers: { checkIn: string; checkOut: string };
};

export function getIdStanding(session: Session, entryId: string) {
  return apiRequest<IdStanding>(`/api/entries/${entryId}/id-waiver`, { session });
}

export function askIdWaiver(session: Session, entryId: string, body: { kind: IdWaiverKind; reason: string }) {
  return apiRequest<IdStanding>(`/api/entries/${entryId}/id-waiver`, { method: "POST", session, body });
}

export function decideIdWaiver(
  session: Session,
  entryId: string,
  body: { kind: IdWaiverKind; requestId?: string | null; decision: "APPROVE" | "REJECT"; note?: string | null },
) {
  return apiRequest<IdStanding>(`/api/entries/${entryId}/id-waiver/decide`, { method: "POST", session, body });
}

export function withdrawIdWaiver(session: Session, entryId: string, requestId: string) {
  return apiRequest<IdStanding>(`/api/entries/${entryId}/id-waiver/${requestId}/withdraw`, { method: "POST", session, body: {} });
}
