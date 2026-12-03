import type { Session } from "@/types/session";
import { apiRequest } from "./client";

/**
 * PDF document downloads (quotation / proforma+final invoice / confirmation voucher).
 *
 * These backend routes are guarded by `requireActorLevel("L1")` and authenticate via the
 * `Authorization: Bearer <jwt>` header — the SAME scheme the rest of the desk uses through
 * `apiRequest`. That means a plain `<a href>` or `window.open(url)` would hit the endpoint
 * WITHOUT the token and get a 401. So we fetch the PDF as a blob with the auth header, then
 * open it via an object URL. The backend renders on demand if the artifact isn't stored yet,
 * so these work even before an email dispatch has persisted the file.
 */

export function authHeaders(session: Session): Record<string, string> {
  if (session.jwtToken) return { Authorization: `Bearer ${session.jwtToken}` };
  // Legacy header-auth fallback (matches apiRequest) for sessions predating the JWT switch.
  return { "X-Actor-Id": session.userId, "X-Actor-Level": session.actorLevel };
}

/** Fetch a PDF endpoint as a blob and open it in a new browser tab. Throws on non-2xx. */
export async function openPdf(session: Session, path: string): Promise<void> {
  const res = await fetch(path, { headers: authHeaders(session), credentials: "same-origin" });
  if (!res.ok) {
    let message = `Could not load PDF (HTTP ${res.status})`;
    try {
      const body = (await res.json()) as { message?: string };
      if (body?.message) message = body.message;
    } catch {
      // non-JSON error body — keep the generic message
    }
    throw new Error(message);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  // NB: passing "noopener"/"noreferrer" to window.open makes it ALWAYS return null (per spec),
  // which used to trip the popup-blocked fallback below and open the PDF in BOTH a new tab and
  // the current one. Open without the feature string so the return value actually signals whether
  // the tab opened, then sever the opener manually (blob: URLs are same-origin, so this is safe).
  const win = window.open(url, "_blank");
  if (win) {
    win.opener = null;
  } else {
    // Genuinely popup-blocked — fall back to a same-tab navigation so the operator still sees it.
    window.location.href = url;
  }
  // Revoke after a delay so the opened tab has time to load the blob.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * A paper's face as a query string: `prices=none` takes the money off a quotation (2026-10-06),
 * `nights=each` names every night instead of writing a run as its first and last (2026-10-30).
 * Either is rendered fresh and never stored — the stored PDF is the priced one, nights short.
 */
export type PaperFace = {
  hidePrices?: boolean;
  nightsEach?: boolean;
  /**
   * The rooms with or without their types (2026-11-13): an agency's or a company's papers go without
   * them. Left out, the booking's own default on a preview, and the stored paper on a PDF.
   */
  roomTypes?: "hidden" | "shown";
};
function faceQuery(f?: PaperFace): string {
  const q = new URLSearchParams();
  if (f?.hidePrices) q.set("prices", "none");
  if (f?.nightsEach) q.set("nights", "each");
  if (f?.roomTypes) q.set("roomTypes", f.roomTypes);
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** S2 — quotation PDF. `GET /api/quotations/:id/pdf`. */
export function openQuotationPdf(session: Session, quotationId: string, opts?: PaperFace): Promise<void> {
  return openPdf(session, `/api/quotations/${quotationId}/pdf${faceQuery(opts)}`);
}

/**
 * S2 — the quotation document as inline HTML (2026-08-01). Composed server-side from the
 * quotation's CURRENT terms via the same house template as the PDF, but with no PDF render or
 * storage write — so the desk can show the document for a draft before anything is generated.
 * Rendered into a sandboxed iframe via `srcDoc`.
 */
export async function fetchQuotationPreviewHtml(
  session: Session,
  quotationId: string,
  opts?: PaperFace,
): Promise<string> {
  return fetchPreviewHtml(session, `/api/quotations/${quotationId}/preview-html${faceQuery(opts)}`, "quotation");
}

/**
 * S3 — the proforma document as inline HTML (2026-08-01). Same zero-side-effect composition
 * as the quotation preview: reflects the folio's current payments and the desk's advance
 * requirement live, without generating a PDF.
 */
export async function fetchInvoicePreviewHtml(session: Session, invoiceId: string, opts?: PaperFace): Promise<string> {
  return fetchPreviewHtml(session, `/api/invoices/${invoiceId}/preview-html${faceQuery({ nightsEach: opts?.nightsEach, roomTypes: opts?.roomTypes })}`, "proforma");
}

/**
 * Fetch a stored PDF as a blob object-URL for INLINE embedding (2026-08-01) — used by the
 * "View" on superseded quotations/proformas, where the honest inline view is the FROZEN
 * artifact that actually went out, not a recomposition from current data. Caller owns the
 * URL lifecycle (revoke on unmount).
 */
export async function fetchPdfObjectUrl(session: Session, path: string): Promise<string> {
  return URL.createObjectURL(await fetchPdfBlob(session, path));
}

/**
 * The stored file itself. Cache THIS, not an object URL: an object URL dies when it is revoked,
 * and a cached one handed to a reopened drawer drew the broken-file icon (2026-10-13).
 */
export async function fetchPdfBlob(session: Session, path: string): Promise<Blob> {
  const res = await fetch(path, { headers: authHeaders(session), credentials: "same-origin" });
  if (!res.ok) {
    let message = `Could not load the document (HTTP ${res.status})`;
    try {
      const body = (await res.json()) as { message?: string };
      if (body?.message) message = body.message;
    } catch {
      // non-JSON error body — keep the generic message
    }
    throw new Error(message);
  }
  return res.blob();
}

async function fetchPreviewHtml(session: Session, path: string, label: string): Promise<string> {
  const res = await fetch(path, { headers: authHeaders(session), credentials: "same-origin" });
  if (!res.ok) {
    let message = `Could not load ${label} preview (HTTP ${res.status})`;
    try {
      const body = (await res.json()) as { message?: string };
      if (body?.message) message = body.message;
    } catch {
      // non-JSON error body — keep the generic message
    }
    throw new Error(message);
  }
  return res.text();
}

/** S3 proforma / S8·S9 final — invoice PDF. `GET /api/invoices/:id/pdf`. */
export function openInvoicePdf(session: Session, invoiceId: string, opts?: PaperFace): Promise<void> {
  return openPdf(session, `/api/invoices/${invoiceId}/pdf${faceQuery({ nightsEach: opts?.nightsEach, roomTypes: opts?.roomTypes })}`);
}

/**
 * Save an issued invoice's PDF to the computer (2026-12-03, operator: "an option to … save pdf as well,
 * that can happen multiple times"). The stored paper, the same each time; nothing is recorded.
 */
export async function saveInvoicePdf(session: Session, invoiceId: string, fileName: string): Promise<void> {
  const blob = await fetchPdfBlob(session, `/api/invoices/${invoiceId}/pdf`);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName.endsWith(".pdf") ? fileName : `${fileName}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** S4 — confirmation voucher PDF. `GET /api/reservations/:id/confirmation-voucher-pdf`. */
export function openConfirmationVoucherPdf(session: Session, reservationId: string, opts?: PaperFace): Promise<void> {
  return openPdf(session, `/api/reservations/${reservationId}/confirmation-voucher-pdf${faceQuery({ nightsEach: opts?.nightsEach, roomTypes: opts?.roomTypes })}`);
}

/** A5 — cancellation confirmation PDF. `GET /api/entries/:id/cancellation-confirmation-pdf`. */
export function openCancellationConfirmationPdf(session: Session, entryId: string): Promise<void> {
  return openPdf(session, `/api/entries/${entryId}/cancellation-confirmation-pdf`);
}

// ---------------------------------------------------------------------------------------------
// Folio documents (2026-08-22) — the bills that are VIEWS of the one folio: the in-stay
// "tentative invoice" (interim folio statement), the master bill (the rollup) and the tax
// invoice (a DRAFT until settlement issues it). The backend decides what exists, in which
// state, and why — the desk only renders the index.
// ---------------------------------------------------------------------------------------------

export type FolioDocumentKind = "interim-statement" | "master-bill" | "tax-invoice";

export type FolioDocumentEntry = {
  kind: FolioDocumentKind;
  title: string;
  subtitle: string;
  purpose: string;
  available: boolean;
  unavailableReason: string | null;
  state: "SNAPSHOT" | "INDICATIVE" | "FROZEN" | "DRAFT" | "ISSUED" | "NONE";
  reprintCount: number | null;
  frozenAt: string | null;
  /** The last time the desk sent it (2026-11-10). */
  sent?: { at: string; channel: "EMAIL" | "WHATSAPP"; to: string | null } | null;
  invoice: {
    id: string;
    invoiceNumber: string | null;
    state: string;
    pdfReady: boolean;
    issuedAt: string | null;
    dispatchedAt: string | null;
    /** The address it was emailed to — null when it went out with no email. */
    dispatchedTo?: string | null;
  } | null;
  /** The rooms' own tax invoices (2026-12-03), on the tax invoice's row. */
  roomInvoices?: RoomInvoiceListed[];
};

export type FolioDocumentsIndex = {
  entryId: string;
  stage: string;
  folioId: string | null;
  folioState: string | null;
  sealedAt: string | null;
  asAt: string;
  documents: FolioDocumentEntry[];
};

/** `GET /api/entries/:id/folio-documents` — which folio documents exist right now and in what state. */
export function getFolioDocuments(session: Session, entryId: string): Promise<FolioDocumentsIndex> {
  return apiRequest<FolioDocumentsIndex>(`/api/entries/${entryId}/folio-documents`, { session });
}

/** The document as inline HTML — composed fresh from the ledger, no side effects. */
export function fetchFolioDocumentPreviewHtml(session: Session, entryId: string, kind: FolioDocumentKind, opts?: PaperFace): Promise<string> {
  return fetchPreviewHtml(session, `/api/entries/${entryId}/folio-documents/${kind}/preview-html${faceQuery({ nightsEach: opts?.nightsEach })}`, kind.replace("-", " "));
}

/** The document as a PDF, rendered fresh (never stored). A sealed master bill print counts as a reprint. */
export function openFolioDocumentPdf(session: Session, entryId: string, kind: FolioDocumentKind, opts?: PaperFace): Promise<void> {
  return openPdf(session, `/api/entries/${entryId}/folio-documents/${kind}/pdf${faceQuery({ nightsEach: opts?.nightsEach })}`);
}

export type FolioDocumentSendOutcome = {
  kind: FolioDocumentKind;
  channel: "EMAIL" | "WHATSAPP";
  to: string;
  emailed: boolean;
  /** On its way: sent right after this answer (2026-11-10). */
  queued?: boolean;
  reason: string | null;
  reprintOrdinal: number | null;
};

/**
 * Send the statement so far or the master bill (2026-11-10): by email with the paper attached, or
 * recorded as sent on WhatsApp. `POST /api/entries/:id/folio-documents/:kind/send`.
 */
export function sendFolioDocument(
  session: Session,
  entryId: string,
  kind: FolioDocumentKind,
  body: { channel: "EMAIL" | "WHATSAPP"; to?: string | null; nightsEach?: boolean },
): Promise<FolioDocumentSendOutcome> {
  return apiRequest<FolioDocumentSendOutcome>(`/api/entries/${entryId}/folio-documents/${kind}/send`, { method: "POST", session, body });
}

/** Which paper — any one id finds its booking. */
export type PaperOf = { quotationId?: string; invoiceId?: string; reservationId?: string; entryId?: string; tripPaperId?: string };

/**
 * Whether a booking's papers go without room types — an agency's or a company's do (2026-11-13) —
 * and whether this person may send them WITH the types: the admin console's setting and its roles.
 * `GET /api/papers/room-types`.
 */
export type PaperRoomTypes = { entryId: string; party: string | null; hiddenByDefault: boolean; mayShow: boolean; why: string | null };
export async function getPaperRoomTypes(session: Session, of: PaperOf): Promise<PaperRoomTypes> {
  const q = new URLSearchParams(Object.entries(of).filter(([, v]) => !!v) as Array<[string, string]>);
  const res = await fetch(`/api/papers/room-types?${q.toString()}`, { headers: authHeaders(session), credentials: "same-origin" });
  if (!res.ok) throw new Error(`Could not read how the paper names its rooms (HTTP ${res.status})`);
  return res.json();
}

/**
 * Whether the paper reads differently with its nights shortened and with every night named
 * (2026-10-30) — on a stay of one or two nights, or rooms never held three nights in a row, the two
 * are the same. `GET /api/papers/nights-shorten`.
 */
export async function getNightsShorten(session: Session, of: PaperOf): Promise<{ entryId: string; differs: boolean }> {
  const q = new URLSearchParams(Object.entries(of).filter(([, v]) => !!v) as Array<[string, string]>);
  const res = await fetch(`/api/papers/nights-shorten?${q.toString()}`, { headers: authHeaders(session), credentials: "same-origin" });
  if (!res.ok) throw new Error(`Could not read the paper's nights (HTTP ${res.status})`);
  return res.json();
}

/**
 * Whom a paper goes to by default (2026-11-07, `GET /api/entries/:id/send-to`): through an agency
 * or a company, the booking's contact person there, else the party itself; on a direct booking the
 * guest, then who is arriving, then the caller. The email and the WhatsApp number, and whose they are.
 */
export type SendTo = {
  party: string | null;
  email: string | null;
  emailWhose: string | null;
  phone: string | null;
  phoneWhose: string | null;
  partyEmail: string | null;
  guestEmail: string | null;
};

export async function getSendTo(session: Session, entryId: string): Promise<SendTo> {
  const res = await fetch(`/api/entries/${entryId}/send-to`, { headers: authHeaders(session), credentials: "same-origin" });
  if (!res.ok) throw new Error(`Could not read whom the papers go to (HTTP ${res.status})`);
  return res.json();
}

// ---------------------------------------------------------------------------------------------
// A room's own tax invoice (2026-12-03) — made out to the guest staying in the room, with its own
// number. The backend decides what each would carry and whether it may be issued; the desk renders.
// ---------------------------------------------------------------------------------------------

export type RoomInvoiceShare = "GUEST" | "WHOLE_ROOM";

export type RoomInvoiceListed = {
  id: string;
  invoiceNumber: string;
  roomId: string;
  roomNumber: string | null;
  billTo: string | null;
  share: RoomInvoiceShare | null;
  total: number | null;
  state: string;
  pdfReady: boolean;
  issuedAt: string | null;
  dispatchedAt: string | null;
  dispatchedTo: string | null;
  replaces: string | null;
};

export type RoomInvoiceRoom = {
  roomId: string;
  roomNumber: string;
  guests: Array<{ key: string; name: string; named: boolean; lead: boolean }>;
  guestsWords: string | null;
  defaultBillTo: string | null;
  left: Array<{ share: RoomInvoiceShare; total: number; charges: number; refusal: string | null; code: string | null }>;
  invoices: RoomInvoiceListed[];
};

export type RoomInvoicesView = {
  entryId: string;
  folioId: string | null;
  stage: string;
  party: string | null;
  available: boolean;
  unavailableReason: string | null;
  /** Advance held for the booking and put against no room. */
  unappliedAdvance: number;
  rooms: RoomInvoiceRoom[];
};

export function getRoomInvoices(session: Session, entryId: string): Promise<RoomInvoicesView> {
  return apiRequest<RoomInvoicesView>(`/api/entries/${entryId}/room-invoices`, { session });
}

/** How the room's invoice will read — composed fresh, nothing kept. */
export function fetchRoomInvoiceDraftHtml(
  session: Session,
  entryId: string,
  ask: { roomId: string; share: RoomInvoiceShare; billTo: string },
): Promise<string> {
  const q = new URLSearchParams({ roomId: ask.roomId, share: ask.share, billTo: ask.billTo });
  return fetchPreviewHtml(session, `/api/entries/${entryId}/room-invoices/preview-html?${q.toString()}`, "room invoice");
}

export function issueRoomInvoice(
  session: Session,
  entryId: string,
  body: { roomId: string; share?: RoomInvoiceShare; billToName: string },
): Promise<RoomInvoiceListed> {
  return apiRequest<RoomInvoiceListed>(`/api/entries/${entryId}/room-invoices`, { method: "POST", session, body });
}
