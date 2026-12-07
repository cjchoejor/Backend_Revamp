/**
 * The restaurant tills (2026-12-04): the bills charged to rooms, the outlets, their tills and menus.
 * Every figure is the server's — back_end/src/services/domain/pos-room-charge-service.ts and
 * pos-bill-service.ts; docs/claude-notes/pos.md.
 */
import type { Session } from "@/types/session";
import { apiRequest, ApiError, SIGNIN_ENDED_EVENT } from "./client";

/** A till bill for a guest's room or a whole booking, and where it stands on the guest's folio. */
export type PosChit = {
  billId: string;
  outletName: string;
  /** Null when the till charged the whole booking. */
  roomNumber: string | null;
  guestName: string | null;
  /** Dine In · Takeaway · Delivery · Room Service */
  serviceType: string;
  /** How the till closed it: CASH · SCAN · CARD · COMPLIMENTARY · ROOM */
  paymentMode: string | null;
  /** PAID · CREDIT · COMPLIMENTARY */
  paymentStatus: string | null;
  entryId: string | null;
  /** WAITING · POSTED · REFUSED · WITHDRAWN · NO_CHARGE · SETTLED_AT_OUTLET (paid at the till or FOC: listed, never on the folio) */
  state: string;
  waitingReason: string | null;
  waitingWords: string | null;
  postNote: string | null;
  net: string;
  serviceCharge: string;
  gst: string;
  total: string;
  settledAt: string;
  /** The hotel day it was closed, YYYY-MM-DD. */
  billDay: string;
  servedBy: string;
  items: Array<{ name: string; quantity: number; amount: string }>;
  folioLineId: string | null;
  postedAt: string | null;
  postedBy: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  voidedAtTill: string | null;
  voidReason: string | null;
  correctionLineId: string | null;
  correctionAskId: string | null;
  /** Posted, then voided at the till, and not taken off yet. */
  voidWaiting: boolean;
};

export type InHouseRoom = {
  roomNumber: string;
  roomId: string;
  entryId: string;
  folioId: string;
  step: string;
  checkIn: string | null;
  checkOut: string | null;
  bookingName: string | null;
  guests: string[];
  note: string | null;
};

export function getEntryPosCharges(session: Session, entryId: string) {
  return apiRequest<{ chits: PosChit[] }>(`/api/entries/${entryId}/pos-charges`, { session });
}

export function getWaitingPosCharges(session: Session) {
  return apiRequest<{ chits: PosChit[] }>(`/api/pos/room-charges/waiting`, { session });
}

export function getInHouseRooms(session: Session) {
  return apiRequest<{ rooms: InHouseRoom[] }>(`/api/pos/in-house`, { session });
}

export function postPosCharge(session: Session, billId: string, body: { entryId?: string | null; roomNumber?: string | null } = {}) {
  return apiRequest<PosChit>(`/api/pos/room-charges/${encodeURIComponent(billId)}/post`, { method: "POST", session, body });
}

export function refusePosCharge(session: Session, billId: string, reason: string) {
  return apiRequest<PosChit>(`/api/pos/room-charges/${encodeURIComponent(billId)}/refuse`, { method: "POST", session, body: { reason } });
}

export function takeOffPosCharge(session: Session, billId: string) {
  return apiRequest<PosChit>(`/api/pos/room-charges/${encodeURIComponent(billId)}/take-off`, { method: "POST", session, body: {} });
}

// ── Admin › Outlets and tills ────────────────────────────────────────────────────────────────────

export type PosOutlet = {
  id: string;
  code: string;
  name: string;
  legacyName: string | null;
  lineType: "F_AND_B" | "SERVICE" | "OTHER";
  allowsRoomCharges: boolean;
  billTitle: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  gstTpn: string | null;
  isActive: boolean;
  sortOrder: number;
  tills: number;
  menuItems: number;
  bills: number;
  lastBillAt: string | null;
};

export type PosOutletInput = Partial<Omit<PosOutlet, "id" | "tills" | "menuItems" | "bills" | "lastBillAt">>;

export type PosTill = {
  id: string;
  name: string;
  outletId: string;
  outletName: string;
  outletCode: string;
  billPrefix: string;
  paired: boolean;
  pairedAt: string | null;
  revokedAt: string | null;
  pairingWaitingUntil: string | null;
  lastSeenAt: string | null;
  appVersion: string | null;
  deviceName: string | null;
  clockSkewSeconds: number | null;
  isActive: boolean;
  createdAt: string;
  bills: number;
  lastBillReceivedAt: string | null;
};

export type PairingCode = { pairingCode: string; pairingExpiresAt: string };

export type OutletMenu = {
  outlet: { id: string; code: string; name: string };
  categories: Array<{
    id: string;
    name: string;
    isActive: boolean;
    subcategories: Array<{ id: string; name: string; isActive: boolean }>;
    items: Array<{
      id: string;
      code: string;
      name: string;
      description: string | null;
      subcategory: string | null;
      price: string;
      destination: string | null;
      isAvailable: boolean;
      isActive: boolean;
      imageId: string | null;
    }>;
  }>;
};

export function listPosOutlets(session: Session) {
  return apiRequest<{ outlets: PosOutlet[] }>(`/api/admin/pos/outlets`, { session });
}
export function createPosOutlet(session: Session, body: PosOutletInput) {
  return apiRequest<PosOutlet>(`/api/admin/pos/outlets`, { method: "POST", session, body });
}
export function updatePosOutlet(session: Session, id: string, body: PosOutletInput) {
  return apiRequest<PosOutlet>(`/api/admin/pos/outlets/${id}`, { method: "PATCH", session, body });
}
export function listPosTills(session: Session) {
  return apiRequest<{ tills: PosTill[] }>(`/api/admin/pos/tills`, { session });
}
export function createPosTill(session: Session, body: { outletId: string; name: string; billPrefix: string }) {
  return apiRequest<{ till: PosTill } & PairingCode>(`/api/admin/pos/tills`, { method: "POST", session, body });
}
export function updatePosTill(session: Session, id: string, body: { name?: string; billPrefix?: string; isActive?: boolean }) {
  return apiRequest<PosTill>(`/api/admin/pos/tills/${id}`, { method: "PATCH", session, body });
}
export function newPosPairingCode(session: Session, id: string) {
  return apiRequest<PairingCode>(`/api/admin/pos/tills/${id}/pairing-code`, { method: "POST", session, body: {} });
}
/** Only while it has no bills (2026-12-05); the server says why otherwise. */
export function deletePosTill(session: Session, id: string) {
  return apiRequest<{ deleted: string; name: string }>(`/api/admin/pos/tills/${id}`, { method: "DELETE", session });
}
/** Only while it has no bills; its tills and menu go with it. */
export function deletePosOutlet(session: Session, id: string) {
  return apiRequest<{ deleted: string; name: string; tills: number; menuItems: number }>(`/api/admin/pos/outlets/${id}`, { method: "DELETE", session });
}
export function revokePosTill(session: Session, id: string) {
  return apiRequest<PosTill>(`/api/admin/pos/tills/${id}/revoke`, { method: "POST", session, body: {} });
}
export function getOutletMenu(session: Session, outletId: string) {
  return apiRequest<OutletMenu>(`/api/pos/outlets/${outletId}/menu`, { session });
}

/**
 * A menu photo as an object URL. An <img> cannot send the sign-in, so the photo is fetched with it
 * and shown from memory; the caller revokes the URL when it is done.
 */
export async function fetchMenuImageUrl(session: Session, imageId: string): Promise<string> {
  const headers: Record<string, string> = {};
  if (session.jwtToken) headers.Authorization = `Bearer ${session.jwtToken}`;
  const r = await fetch(`/api/pos/menu-images/${imageId}`, { headers });
  if (!r.ok) throw new ApiError(r.status, "MENU_PHOTO", "The photo could not be read");
  return URL.createObjectURL(await r.blob());
}

// ── Admin › Outlets and tills › Till app (2026-12-05) ────────────────────────────────────────────

/** A version of the till app published through the PMS; tills are offered the newest not withdrawn. */
export type PosAppRelease = {
  id: string;
  versionCode: number;
  versionName: string;
  sha256: string;
  byteSize: number;
  notes: string | null;
  publishedAt: string;
  publishedBy: string;
  withdrawnAt: string | null;
  withdrawnBy: string | null;
  publishedByName: string | null;
  withdrawnByName: string | null;
  /** Older versions keep their record but not their file. */
  hasFile: boolean;
};

export function listPosAppReleases(session: Session) {
  return apiRequest<{ releases: PosAppRelease[] }>(`/api/admin/pos/app-releases`, { session });
}

/**
 * Publishes the app file as it is (about 30 MB): the PMS reads its version from it. Sent raw, not as
 * JSON, so it goes through fetch here rather than apiRequest.
 */
export async function publishPosAppRelease(session: Session, file: File, notes: string): Promise<PosAppRelease> {
  const headers: Record<string, string> = { "Content-Type": "application/vnd.android.package-archive" };
  if (session.jwtToken) headers.Authorization = `Bearer ${session.jwtToken}`;
  if (notes.trim()) headers["X-Release-Notes"] = encodeURIComponent(notes.trim());
  const r = await fetch(`/api/admin/pos/app-releases`, { method: "POST", headers, body: file, credentials: "same-origin" });
  const text = await r.text();
  let data: { message?: string; error?: string } | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!r.ok) {
    if (r.status === 401 && data?.error === "SignInRequired") window.dispatchEvent(new CustomEvent(SIGNIN_ENDED_EVENT, { detail: { token: session.jwtToken ?? null } }));
    throw new ApiError(r.status, data?.error ?? "RequestError", data?.message ?? `The app was not published (${r.status})`);
  }
  return data as unknown as PosAppRelease;
}

export function withdrawPosAppRelease(session: Session, id: string) {
  return apiRequest<PosAppRelease>(`/api/admin/pos/app-releases/${encodeURIComponent(id)}/withdraw`, { method: "POST", session, body: {} });
}

// ── The POS tab (2026-12-07) ─────────────────────────────────────────────────────────────────────

/** A till's state now: WORKING (heard from in the last 10 minutes), QUIET, NOT_PAIRED, OFF. */
export type PosTillState = "WORKING" | "QUIET" | "NOT_PAIRED" | "OFF";

/** The dashboard for a day or a range: every figure the server's, from the tills' own bills. */
export type PosDashboard = {
  from: string;
  to: string;
  today: string;
  outletId: string | null;
  outlets: Array<{ id: string; code: string; name: string }>;
  totals: PosDashTotals;
  /** The same figures for the period before, and which way each moved (the server's, Decimal-exact). */
  compare: {
    from: string;
    to: string;
    /** "This month" against the same days of last month. */
    sameDaysOfMonth: boolean;
    /** A range ending today is set against its period before only up to this moment of its last day. */
    cutAt: string | null;
    totals: PosDashTotals;
    changes: Record<"net" | "total" | "bills" | "averageBill" | "serviceCharge" | "gst" | "discount" | "creditOwed" | "freeTotal" | "voidedTotal", PosChange>;
  };
  byMode: Array<{ mode: string; words: string; bills: number; total: string; share: string }>;
  series: { step: "hour" | "day" | "month"; points: Array<{ key: string; label: string; bills: number; net: string; dir: PosDirection; diff: string; pct: string | null }> };
  items: {
    mostOrdered: PosDashItem[];
    topBySales: PosDashItem[];
    all: PosDashItem[];
    salesTotal: string;
  };
  tills: Array<{
    id: string;
    name: string;
    outletId: string;
    outletName: string;
    billPrefix: string;
    state: PosTillState;
    lastSeenAt: string | null;
    appVersion: string | null;
    deviceName: string | null;
    bills: number;
    total: string;
    lastBillAt: string | null;
  }>;
};

export type PosDirection = "UP" | "DOWN" | "SAME";
/** One figure against the period before: `diff` and `pct` unsigned, `dir` which way; `pct` null from nothing. */
export type PosChange = { previous: string; diff: string; pct: string | null; dir: PosDirection };

export type PosDashTotals = {
  bills: number;
  gross: string;
  discount: string;
  /** Sales: after discount, before service charge and GST. */
  net: string;
  serviceCharge: string;
  gst: string;
  total: string;
  averageBill: string;
  creditOwed: string;
  freeBills: number;
  freeTotal: string;
  voidedBills: number;
  voidedTotal: string;
};

export type PosDashItem = { name: string; category: string | null; quantity: number; bills: number; sales: string; salesShare: string; quantityChange: PosChange; salesChange: PosChange };

export function getPosDashboard(session: Session, q: { from: string; to: string; outlet?: string | null }) {
  const p = new URLSearchParams({ from: q.from, to: q.to });
  if (q.outlet) p.set("outlet", q.outlet);
  return apiRequest<PosDashboard>(`/api/pos/dashboard?${p.toString()}`, { session });
}

/** The POS tab's Bills: a day's or a range's bills, newest first. Every figure is the bill's own. */
export type PosBillKind = "SOLD" | "FREE" | "VOIDED";
export type PosBillRow = {
  id: string;
  kind: PosBillKind;
  kindWords: string;
  serviceType: string;
  tableNo: string | null;
  roomNo: string | null;
  customerName: string | null;
  servedBy: string;
  paymentMode: string | null;
  paymentWords: string | null;
  net: string;
  total: string;
  amountDue: string;
  openedAt: string;
  closedAt: string | null;
  billDay: string;
  tillName: string;
  outletName: string;
  lines: number;
  /** The first three dishes: "MOMO (VEG) ×2, Mineral water ×1". */
  firstLines: string | null;
  roomChargeState: string | null;
};
export type PosBillList = { from: string; to: string; count: number; soldBills: number; soldTotal: string; take: number; bills: PosBillRow[] };

export function listPosBills(
  session: Session,
  q: { from: string; to: string; outlet?: string | null; kind?: string | null; mode?: string | null; find?: string | null; take?: number },
) {
  const p = new URLSearchParams({ from: q.from, to: q.to });
  if (q.outlet) p.set("outlet", q.outlet);
  if (q.kind) p.set("kind", q.kind);
  if (q.mode) p.set("mode", q.mode);
  if (q.find) p.set("find", q.find);
  if (q.take) p.set("take", String(q.take));
  return apiRequest<PosBillList>(`/api/pos/bills?${p.toString()}`, { session });
}

export type PosBillFull = {
  id: string;
  kind: PosBillKind;
  kindWords: string;
  tillName: string;
  outletName: string;
  branchName: string | null;
  serviceType: string;
  tableNo: string | null;
  roomNo: string | null;
  customerName: string | null;
  customerPhone: string | null;
  servedBy: string;
  openedAt: string;
  settledAt: string | null;
  paidAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  billDay: string;
  paymentMode: string | null;
  paymentWords: string | null;
  figures: {
    gross: string;
    discount: string;
    discountPercent: string | null;
    net: string;
    serviceCharge: string;
    serviceChargePercent: string;
    gst: string;
    gstPercent: string;
    total: string;
    amountSettled: string;
    amountDue: string;
  };
  lines: Array<{ id: string; name: string; category: string | null; quantity: number; unitPrice: string; amount: string }>;
  payments: Array<{ id: string; mode: string; words: string; amount: string; at: string }>;
  roomCharge: {
    state: string;
    words: string;
    waitingWords: string | null;
    roomNumber: string | null;
    guestName: string | null;
    entryId: string | null;
    postedAt: string | null;
    note: string | null;
  } | null;
  /** The till's own record of what was done to the bill. */
  record: Array<{ id: string; action: string; words: string; at: string; by: string; reason: string | null }>;
};

export function getPosBill(session: Session, billId: string) {
  return apiRequest<PosBillFull>(`/api/pos/bills/${encodeURIComponent(billId)}`, { session });
}

/** Who may see what (Admin › Outlets and tills › Who sees POS): this person's answer per area. */
export type ViewAccess = { areas: Record<"POS_DASHBOARD", { may: boolean; words: string }> };

export function getViewAccess(session: Session) {
  return apiRequest<ViewAccess>(`/api/lookups/view-access`, { session });
}
