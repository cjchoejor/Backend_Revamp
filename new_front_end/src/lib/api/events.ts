/**
 * Halls, event bookings, and their meals and refreshments (2026-12-10).
 * docs/claude-notes/events-and-catering.md — every figure here is the server's.
 */
import type { Session } from "@/types/session";
import { apiRequest } from "./client";

export type HallHireKind = "FULL_DAY" | "HALF_DAY" | "HOURLY";
export type HallState = "QUOTED" | "HELD" | "CONFIRMED" | "RELEASED";

export type DiaryBooking = {
  allocationId: string;
  entryId: string;
  stage: string;
  status: string;
  title: string;
  who: string | null;
  people: number | null;
  date: string;
  startTime: string | null;
  endTime: string | null;
  hireKind: HallHireKind | null;
  state: HallState;
};
export type DiaryHall = {
  id: string;
  code: string;
  name: string;
  capacity: number;
  isAvailable: boolean;
  isDeficient: boolean;
  turnaroundMinutes: number;
  fullDayRate: string | null;
  halfDayRate: string | null;
  hourlyRate: string | null;
  comesWith: string | null;
  bookings: DiaryBooking[];
};
export type HallDiary = { from: string; to: string; halls: DiaryHall[] };

export async function getHallDiary(session: Session, from: string, to: string) {
  return apiRequest<HallDiary>(`/api/halls/diary?from=${from}&to=${to}`, { session });
}

// ---------------------------------------------------------------------------------------------
// Event bookings
// ---------------------------------------------------------------------------------------------

export type CateringKind = "BREAKFAST" | "LUNCH" | "DINNER" | "REFRESHMENT" | "EXTRA" | "DAY_PACKAGE";
export type CateringUnit = "PER_HEAD" | "PER_PIECE";

export type EventHallRow = {
  allocationId: string; spaceId: string; hall: string; capacity: number; hireKind: HallHireKind | null;
  startTime: string | null; endTime: string | null; hours: string | null; units: string; people: number | null;
  setupStyle: string | null; state: HallState; rate: string; rateTyped: boolean; inDayPackage: boolean; posted: boolean;
  net: string; serviceCharge: string; gst: string; total: string;
  /** The row's own terms (2026-12-10): its service charge waived (false), or free of charge. */
  serviceChargeApplies: boolean; isFoc: boolean;
};
export type EventLineRow = {
  id: string; time: string | null; cateringItemId: string | null; kind: CateringKind; name: string; unit: CateringUnit;
  forWhom: string | null; description: string | null; covers: string[]; expected: number; finalCount: number | null;
  served: number | null; billed: number; rate: string; rateTyped: boolean; notes: string | null; posted: boolean;
  net: string; serviceCharge: string; gst: string; total: string;
  serviceChargeApplies: boolean; isFoc: boolean;
};
export type EventDay = { date: string; halls: EventHallRow[]; lines: EventLineRow[]; net: string; total: string; posted: boolean };
export type EventFigures = {
  entryId: string; title: string; people: number; stage: string;
  package: { id: string; name: string; paperShows: string | null; validFrom: string | null; validTo: string | null } | null;
  outsideValidity: boolean;
  days: EventDay[];
  totals: { net: string; serviceCharge: string; gst: string; total: string };
  rates: { serviceChargeRate: number; gstRate: number };
};
export type EventQuotationRow = {
  id: string; referenceNumber: string; versionNumber: number; state: "DRAFT" | "SENT" | "ACCEPTED" | "SUPERSEDED" | "EXPIRED";
  totalAmount: string; sentAt: string | null; sentTo: string | null; acceptedAt: string | null; createdAt: string; supersededAt: string | null;
};
export type EventView = {
  booking: { entryId: string; title: string; people: number; needs: string | null; teamNotes: string | null; finalNumbersDueAt: string | null; finalNumbersGivenAt: string | null; startedAt: string | null; orderVersion: number };
  figures: EventFigures;
  /** `card` names the section of the event's page where an item is done; none — a wait. */
  readiness: { stage: string; items: Array<{ label: string; met: boolean; card?: string }> };
  finalNumbers: { dueAt: string | null; own: boolean; givenAt: string | null; past: boolean };
  order: { version: number; outOfDate: boolean };
  quotations: EventQuotationRow[];
  folio: { id: string; state: string; billingModel: string | null; outstandingBalance: string } | null;
  payerChoices: Array<"DIRECT_BILL" | "GUEST_PAY">;
  party: "CORPORATE" | "TRAVEL_AGENT" | null;
  /** The check before Reserve (2026-12-10): hall, catering and audio-visual. */
  check: EventCheck;
};
export type EventCheck = { checked: boolean; stale: boolean; at: string | null; by: string | null; note: string | null; changedAt: string | null };
export type PriceListItem = {
  id: string; kind: CateringKind; name: string; description: string | null; unit: CateringUnit; rate: string;
  covers: string[]; includesHall: boolean; sortOrder: number; from: "PARTY" | "HOTEL"; withServiceCharge: string; withGst: string;
};
export type EventPriceList = {
  package: { id: string; name: string; partyName: string | null; paperShows: string | null; validFrom: string | null; validTo: string | null; hallRates: Record<HallHireKind, string | null> } | null;
  own: PriceListItem[];
  hotel: PriceListItem[];
};
export type HallDayInput = {
  date: string; spaceId: string; hireKind: HallHireKind; startTime?: string | null; endTime?: string | null;
  people?: number | null; setupStyle?: string | null; rate?: string | null; allocationId?: string | null;
};
export type HallCheck = {
  free: boolean; words: string; fits: boolean; capacity: number; startTime: string; endTime: string; units: string;
  rate: { rate: string; from: "PARTY" | "HOTEL"; amount: string } | null;
};

const j = (session: Session) => ({ session });
export const getEvent = (s: Session, id: string) => apiRequest<EventView>(`/api/entries/${id}/event`, j(s));
export const checkEvent = (s: Session, id: string, body: { venue: boolean; catering: boolean; audioVisual: boolean; note?: string | null }) =>
  apiRequest<EventCheck>(`/api/entries/${id}/event/check`, { method: "POST", session: s, body });
export const getEventPriceList = (s: Session, id: string) => apiRequest<EventPriceList>(`/api/entries/${id}/event/price-list`, j(s));
export const createEvent = (s: Session, body: { inquiryId: string; title: string; people: number; needs?: string | null; day?: HallDayInput | null }) =>
  apiRequest<{ entryId: string; hallRefused: string | null }>("/api/events", { method: "POST", session: s, body });
export const addEventToBooking = (s: Session, entryId: string, body: { title: string; people: number; needs?: string | null; day?: HallDayInput | null }) =>
  apiRequest<{ entryId: string; hallRefused: string | null }>(`/api/entries/${entryId}/events`, { method: "POST", session: s, body });
export const updateEventDetails = (s: Session, id: string, body: { title?: string; people?: number; needs?: string | null; teamNotes?: string | null; finalNumbersDueAt?: string | null }) =>
  apiRequest(`/api/entries/${id}/event`, { method: "PATCH", session: s, body });
export const setEventHall = (s: Session, id: string, body: HallDayInput) => apiRequest(`/api/entries/${id}/event/halls`, { method: "POST", session: s, body });
export const removeEventHall = (s: Session, id: string, allocationId: string) => apiRequest(`/api/entries/${id}/event/halls/${allocationId}`, { method: "DELETE", session: s });
export const checkHall = (s: Session, body: HallDayInput & { entryId?: string | null }) => apiRequest<HallCheck>("/api/halls/check", { method: "POST", session: s, body });
export const addEventLine = (
  s: Session,
  id: string,
  body: { eventDate: string; time?: string | null; cateringItemId?: string | null; name?: string | null; kind?: CateringKind | null; unit?: CateringUnit | null; rate?: string | null; forWhom?: string | null; expected: number; notes?: string | null; serviceChargeApplies?: boolean; isFoc?: boolean },
) => apiRequest(`/api/entries/${id}/event/lines`, { method: "POST", session: s, body });
export const updateEventLine = (s: Session, id: string, lineId: string, body: Partial<{ time: string | null; expected: number; finalCount: number | null; served: number | null; rate: string | null; forWhom: string | null; notes: string | null; serviceChargeApplies: boolean; isFoc: boolean }>) =>
  apiRequest(`/api/entries/${id}/event/lines/${lineId}`, { method: "PATCH", session: s, body });
/** A hall's own terms (2026-12-10): its service charge waived, or the hire free of charge. */
export const setHallTerms = (s: Session, id: string, allocationId: string, body: { serviceChargeApplies?: boolean; isFoc?: boolean }) =>
  apiRequest(`/api/entries/${id}/event/halls/${allocationId}`, { method: "PATCH", session: s, body });
export const removeEventLine = (s: Session, id: string, lineId: string) => apiRequest(`/api/entries/${id}/event/lines/${lineId}`, { method: "DELETE", session: s });
export const copyEventDay = (s: Session, id: string, from: string, to: string) => apiRequest(`/api/entries/${id}/event/lines/copy-day`, { method: "POST", session: s, body: { from, to } });
export const giveFinalNumbers = (s: Session, id: string, lines: Array<{ id: string; finalCount: number }>) =>
  apiRequest(`/api/entries/${id}/event/final-numbers`, { method: "POST", session: s, body: { lines } });
export const setEventPayer = (s: Session, id: string, payer: "DIRECT_BILL" | "GUEST_PAY") => apiRequest(`/api/entries/${id}/event/payer`, { method: "POST", session: s, body: { payer } });
export const makeEventQuotation = (s: Session, id: string) => apiRequest<{ id: string }>(`/api/entries/${id}/event/quotation`, { method: "POST", session: s });
export const sendEventQuotation = (s: Session, qid: string, body: { channel: "EMAIL" | "WHATSAPP"; to?: string | null }) =>
  apiRequest(`/api/event-quotations/${qid}/send`, { method: "POST", session: s, body });
export const acceptEventQuotation = (s: Session, qid: string, body: { method: "WRITTEN" | "VERBAL"; note?: string | null }) =>
  apiRequest(`/api/event-quotations/${qid}/accept`, { method: "POST", session: s, body });
export const makeEventOrder = (s: Session, id: string) => apiRequest<{ version: number }>(`/api/entries/${id}/event/order`, { method: "POST", session: s });
export const moveEvent = (s: Session, id: string, to: string, version?: number) => apiRequest(`/api/entries/${id}/event/move`, { method: "POST", session: s, body: { to, version } });
export const cancelEvent = (s: Session, id: string, reason: string) => apiRequest(`/api/entries/${id}/event/cancel`, { method: "POST", session: s, body: { reason } });
export const postEventDay = (s: Session, id: string, day: string) =>
  apiRequest<{ day: string; posted: Array<{ what: string; amount: string }> }>(`/api/entries/${id}/event/post-day`, { method: "POST", session: s, body: { day } });

/** A paper the API serves as a PDF, opened in a new tab with the session's sign-in. */
export async function openEventPdf(s: Session, path: string) {
  const r = await fetch(path, { headers: { authorization: `Bearer ${s.jwtToken}` } });
  if (!r.ok) throw new Error("The paper could not be opened");
  const url = URL.createObjectURL(await r.blob());
  window.open(url, "_blank", "noopener");
}

// ---------------------------------------------------------------------------------------------
// How the enquiry's bills go (2026-12-10)
// ---------------------------------------------------------------------------------------------
export type BillWay = "ONE_BILL" | "ROOMS_AND_FOOD" | "EACH_GUEST";
export type WayBill = { key: string; title: string; to: string; parts: Array<{ what: string; total: string }>; net: string; serviceCharge: string; gst: string; total: string };
export type BillWays = {
  enquiryId: string;
  way: BillWay | null;
  wayWords: string | null;
  setAt: string | null;
  bookings: Array<{ entryId: string; kind: "ROOMS" | "EVENT"; label: string; stage: string; status: string; payer: string | null; priced: string | null; billed: { net: string; serviceCharge: string; gst: string; total: string } }>;
  ways: Record<BillWay, WayBill[]>;
  billedTotal: string;
  agree: boolean;
};
export const getBillWays = (s: Session, entryId: string) => apiRequest<BillWays>(`/api/entries/${entryId}/bill-way`, { session: s });
export const setBillWay = (s: Session, entryId: string, way: BillWay) => apiRequest(`/api/entries/${entryId}/bill-way`, { method: "POST", session: s, body: { way } });
