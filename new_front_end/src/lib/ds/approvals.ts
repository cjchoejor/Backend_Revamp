/**
 * The approvals in the desk's words (2026-12-01) — the Notifications page's Approvals tab. What each
 * kind of ask is for, its figures, and how it was answered. Selection and wording only; every figure
 * is the server's.
 */
import type { DeskApproval, DeskApprovalKind } from "@/lib/api/desk";
import { money } from "./format";

export const APPROVAL_KIND_WORD: Record<DeskApprovalKind, string> = {
  PAY_LATER: "Pay the rest of the bill later",
  LEAVE_OWING: "Leave owing",
  CHARGE_CORRECTION: "Correct a charge on a settled bill",
  NEGOTIATION_CHANGE: "Change a booking whose quotation went out",
  ROOM_REMOVE: "Remove a room booked by mistake",
  ID_CHECK_IN: "Check in without ID",
  ID_CHECK_OUT: "Leave without ID",
};

/** The ask's own figures, in a line: "Nu 1,200.00 still to pay", "Room 203", who has no ID. */
export function approvalFacts(a: DeskApproval): string | null {
  const f = a.facts;
  switch (a.kind) {
    case "PAY_LATER":
      return f.amount != null ? `${money(f.amount)} still to pay` : null;
    case "LEAVE_OWING":
      return f.amount != null ? `${money(f.amount)} owed` : null;
    case "CHARGE_CORRECTION":
      return f.netBefore != null && f.netAfter != null ? `net ${money(f.netBefore)} → ${money(f.netAfter)}` : null;
    case "NEGOTIATION_CHANGE":
      return f.summary ?? null;
    case "ROOM_REMOVE":
      return f.rooms?.length ? (f.rooms.length === 1 ? `Room ${f.rooms[0]}` : `Rooms ${f.rooms.join(", ")}`) : null;
    case "ID_CHECK_IN":
    case "ID_CHECK_OUT":
      return f.missing ?? null;
  }
}

export const APPROVAL_STATUS_WORD: Record<DeskApproval["status"], string> = {
  REQUESTED: "Waiting",
  APPROVED: "Approved",
  REJECTED: "Turned down",
  WITHDRAWN: "Taken back",
};
