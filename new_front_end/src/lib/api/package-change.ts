import { apiRequest } from "./client";
import type { Session } from "@/types/session";

/**
 * Change the package (2026-12-09): another package of the booking's agency or company, for every stay of
 * the trip, from Negotiation to Stay. The server works out every figure; the desk only shows them.
 */

export type PackageFigures = {
  room: number;
  extraBed: number | null;
  breakfast: number | null;
  lunch: number | null;
  dinner: number | null;
  cp: number | null;
  mapLunch: number | null;
  mapDinner: number | null;
  ap: number | null;
};

export type PackageChangeWay = "INQUIRY" | "NO_QUOTE" | "REQUOTE" | "WALK" | "LEFT";

export type PackageChangePreview = {
  entryId: string;
  party: { kind: "AGENCY" | "COMPANY"; name: string } | null;
  packages: {
    /** The packages pricing the booking now, with the room types on each. */
    current: Array<{ id: string; name: string; roomTypes: string[] }>;
    /** The agency's or company's current packages. */
    choices: Array<{ id: string; name: string; isDefault: boolean }>;
  };
  stays: Array<{ entryId: string; stage: string; step: string; status: string; way: PackageChangeWay; words: string; refusal: string | null }>;
  /** Who may: the act in Admin › Rules › Who approves, and the roles it names. */
  act: { key: string; who: string; what: string } | null;
  mayApprove: boolean;
  refusal: string | null;
  compare: {
    types: Array<{ roomTypeId: string; name: string; rooms: number; from: PackageFigures | null; to: PackageFigures | null }>;
    typedKept: Array<{ entryId: string; roomNumber: string; what: string; amount: number }>;
    followed: Array<{ entryId: string; roomNumber: string; what: string; amount: number }>;
    roomsMoved: number;
    stays: Array<{ entryId: string; inHouse: boolean; nightsCharged: number; paid: number | null }>;
  } | null;
};

export type PackageChangeStayResult = {
  entryId: string;
  step: string;
  way: PackageChangeWay;
  done: boolean;
  stopped: string | null;
  priorTotal: number | null;
  newTotal: number | null;
  quotation: { from: string | null; to: string | null } | null;
  heldPapers: Array<{ kind: string; documentId: string }>;
  nights: Array<{ date: string; lineId: string; description: string; before: number; after: number; delta: number }>;
  nightsDelta: number;
  leftOut: Array<{ roomNumber: string; from: string | null; to: string | null }>;
  money: { paid: number; newTotal: number; over: number; choice: "REFUND" | "KEEP" | "AT_CHECKOUT"; refundRequestId: string | null } | null;
};

export type PackageChangeOutcome = {
  entryId: string;
  from: { id: string; name: string };
  to: { id: string; name: string };
  stays: PackageChangeStayResult[];
  at: string;
};

export async function getPackageChange(session: Session, entryId: string, from?: string | null, to?: string | null) {
  const q = new URLSearchParams();
  if (from) q.set("from", from);
  if (to) q.set("to", to);
  const qs = q.toString();
  return apiRequest<PackageChangePreview>(`/api/entries/${entryId}/package-change${qs ? `?${qs}` : ""}`, { session });
}

export async function changePackage(
  session: Session,
  entryId: string,
  body: { fromPackageId: string; toPackageId: string; reason?: string | null; moneyOver?: "REFUND" | "KEEP" | null; expectedVersion?: number | null },
) {
  return apiRequest<PackageChangeOutcome>(`/api/entries/${entryId}/package-change`, { method: "POST", session, body });
}
