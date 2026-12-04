/**
 * A bill read day by day, and the stay's nights on the bill (2026-12-04).
 *
 * The booking read carries only the newest 100 lines of a bill, so nothing on the desk may read
 * `entry.folio.lines` as the whole bill. The bill's table asks for its days, then one day's lines when
 * that day is opened; the nights card, Check-out and Closed ask the server which nights are on the bill.
 */
import type { FolioLineSummary } from "@/types/api";
import type { Session } from "@/types/session";
import { apiRequest } from "./client";

/** Which slice of the bill: everything, one room's, one space's, or the lines naming neither. */
export type FolioSlice = { roomId?: string | null; spaceId?: string | null; whole?: boolean };

function sliceQuery(s: FolioSlice): string {
  const q = new URLSearchParams();
  if (s.roomId) q.set("roomId", s.roomId);
  else if (s.spaceId) q.set("spaceId", s.spaceId);
  else if (s.whole) q.set("whole", "1");
  const t = q.toString();
  return t ? `?${t}` : "";
}

/** A string that names a slice, for a query key. */
export function sliceKey(s: FolioSlice): string {
  return s.roomId ? `room:${s.roomId}` : s.spaceId ? `space:${s.spaceId}` : s.whole ? "whole" : "all";
}

export type FolioDay = {
  /** YYYY-MM-DD */
  date: string;
  /** Charges on the day (service charge and GST lines not counted). */
  charges: number;
  /** Every line on the day. */
  lines: number;
  /** The day's lines added up on the server. */
  total: number;
};

export function getFolioDays(session: Session, folioId: string, slice: FolioSlice = {}) {
  return apiRequest<{ folioId: string; days: FolioDay[]; lineCount: number; total: number }>(
    `/api/folios/${encodeURIComponent(folioId)}/days${sliceQuery(slice)}`,
    { session },
  );
}

export function getFolioDayLines(session: Session, folioId: string, date: string, slice: FolioSlice = {}) {
  return apiRequest<FolioLineSummary[]>(
    `/api/folios/${encodeURIComponent(folioId)}/days/${encodeURIComponent(date)}/lines${sliceQuery(slice)}`,
    { session },
  );
}

export type StayNight = {
  /** YYYY-MM-DD */
  date: string;
  /** Over on the hotel's calendar. */
  ended: boolean;
  /** Every room the booking held that night carries its room charge (true when it held none). */
  onBill: boolean;
  /** The hotel's own run for the night, if it ran. */
  hotelRun: string | null;
  roomCharges: Array<{ lineId: string; roomId: string | null; roomNumber: string | null; amount: number; correction: boolean }>;
};

export type StayNights = {
  entryId: string;
  hotelToday: string;
  lastNight: string | null;
  nights: StayNight[];
  /** Ended nights not on this booking's bill — what the move to Check-out and settlement refuse on. */
  missing: string[];
};

export function getStayNights(session: Session, entryId: string) {
  return apiRequest<StayNights>(`/api/entries/${encodeURIComponent(entryId)}/stay-nights`, { session });
}
