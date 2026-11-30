/**
 * How dates, times and money read on every screen (DSS §8, amended 11 Sep 2026).
 *
 *  - Dates `20 Oct 2026`; ranges `20 → 23 Oct 2026`; day headers `20 Oct`. Written dates keep the
 *    month in letters — digits transpose, letters do not.
 *  - A date the desk TYPES is DD/MM/YYYY on every terminal (2026-10-27, operator) —
 *    `components/ds/date-input.tsx`, never a bare `<input type="date">`, which draws in the
 *    browser's order (10/27/2026 on a US-set machine). Nothing is ever shown month first.
 *  - Times 12-hour with AM/PM, hotel time.
 *  - Money `Nu.1,828.47` — the prefix without a space, international grouping, always two
 *    decimals. A missing figure is a dash. This module formats; it never adds anything up
 *    (FIG 2.1).
 *
 * Stay dates (check-in, check-out, charge dates, night-audit dates) are stored at UTC midnight
 * and name a calendar day, so they are read straight off the ISO string — never shifted through a
 * time zone. Instants (when something happened, when a timer fires) are shown on the hotel's
 * clock (`HOTEL_TZ`, Asia/Thimphu unless the server says otherwise).
 */

export const HOTEL_TZ_DEFAULT = "Asia/Thimphu";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

type YMD = { y: number; m: number; d: number };

/** The calendar day an ISO value names (a stay date) — no time zone involved. */
export function ymdOf(value?: string | null): YMD | null {
  if (!value) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

/** `20 Oct 2026` for a stay date; a dash when absent. */
export function fmtDate(value?: string | null, dash = "—"): string {
  const p = ymdOf(value);
  return p ? `${p.d} ${MON[p.m - 1]} ${p.y}` : dash;
}

/** `27/10/2026` — a stay date written the way the desk types it (DD/MM/YYYY); a dash when absent. */
export function fmtDmy(value?: string | null, dash = "—"): string {
  const p = ymdOf(value);
  return p ? `${String(p.d).padStart(2, "0")}/${String(p.m).padStart(2, "0")}/${p.y}` : dash;
}

/**
 * `Check-in 5 Nov 2026 · Check-out 6 Nov 2026`: a guest's stay in the hotel's own words (2026-11-05,
 * operator: "it should be shown as check in and check out date"), for where only words will do: a toast,
 * a History line, a hint. A stay standing on its own on a screen is `StayDates`, in green and grey.
 */
export function fmtStay(checkIn?: string | null, checkOut?: string | null): string {
  if (!checkIn && !checkOut) return "—";
  return `Check-in ${fmtDate(checkIn)} · Check-out ${fmtDate(checkOut)}`;
}

/** `20 Oct` — a day header, or a date where the year is obvious. */
export function fmtDay(value?: string | null, dash = "—"): string {
  const p = ymdOf(value);
  return p ? `${p.d} ${MON[p.m - 1]}` : dash;
}

/**
 * `20 → 23 Oct 2026`, `28 Oct → 2 Nov 2026`, `30 Dec 2026 → 2 Jan 2027`.
 * A missing end reads `20 Oct 2026 → —`.
 */
export function fmtRange(from?: string | null, to?: string | null): string {
  // For a span that is not a guest's stay: a room's own nights, a date filter, a week. A stay is fmtStay.
  const a = ymdOf(from);
  const b = ymdOf(to);
  if (!a && !b) return "—";
  if (a && !b) return `${fmtDate(from)} → —`;
  if (!a && b) return `— → ${fmtDate(to)}`;
  if (a!.y !== b!.y) return `${fmtDate(from)} → ${fmtDate(to)}`;
  if (a!.m !== b!.m) return `${a!.d} ${MON[a!.m - 1]} → ${b!.d} ${MON[b!.m - 1]} ${b!.y}`;
  return `${a!.d} → ${b!.d} ${MON[b!.m - 1]} ${b!.y}`;
}

/** Nights between two stay dates — calendar arithmetic, not money. Null when unknown. */
export function nightsOf(from?: string | null, to?: string | null): number | null {
  const a = ymdOf(from);
  const b = ymdOf(to);
  if (!a || !b) return null;
  const n = Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000);
  return n > 0 ? n : null;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function partsIn(instant: Date, tz: string) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    weekday: "short",
  });
  const o: Record<string, string> = {};
  for (const p of f.formatToParts(instant)) o[p.type] = p.value;
  const hour = Number(o.hour) % 24;
  return { y: Number(o.year), m: Number(o.month), d: Number(o.day), hour, minute: Number(o.minute), second: Number(o.second), weekday: o.weekday };
}

function toDate(value?: string | number | Date | null): Date | null {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** `2:32 PM` on the hotel's clock. */
export function fmtTime(value?: string | number | Date | null, tz = HOTEL_TZ_DEFAULT, dash = "—"): string {
  const d = toDate(value);
  if (!d) return dash;
  const p = partsIn(d, tz);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h12}:${String(p.minute).padStart(2, "0")} ${p.hour < 12 ? "AM" : "PM"}`;
}

/** `20 Oct 2026` for an instant, on the hotel's calendar. */
export function fmtInstantDate(value?: string | number | Date | null, tz = HOTEL_TZ_DEFAULT, dash = "—"): string {
  const d = toDate(value);
  if (!d) return dash;
  const p = partsIn(d, tz);
  return `${p.d} ${MON[p.m - 1]} ${p.y}`;
}

/** `20 Oct` for an instant, on the hotel's calendar. */
export function fmtInstantDay(value?: string | number | Date | null, tz = HOTEL_TZ_DEFAULT, dash = "—"): string {
  const d = toDate(value);
  if (!d) return dash;
  const p = partsIn(d, tz);
  return `${p.d} ${MON[p.m - 1]}`;
}

/** `2026-10-20` — the hotel's calendar day an instant falls on (for comparing with stay dates). */
export function instantYmd(value?: string | number | Date | null, tz = HOTEL_TZ_DEFAULT): string | null {
  const d = toDate(value);
  if (!d) return null;
  const p = partsIn(d, tz);
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** `20 Oct 2026, 5:00 PM` — an end time, a deadline. */
export function fmtDateTime(value?: string | number | Date | null, tz = HOTEL_TZ_DEFAULT, dash = "—"): string {
  const d = toDate(value);
  if (!d) return dash;
  return `${fmtInstantDate(d, tz)}, ${fmtTime(d, tz)}`;
}

/** `20 Oct 5:00 PM` — a short stamp for history lines and the side panel. */
export function fmtStamp(value?: string | number | Date | null, tz = HOTEL_TZ_DEFAULT, dash = "—"): string {
  const d = toDate(value);
  if (!d) return dash;
  return `${fmtInstantDay(d, tz)} ${fmtTime(d, tz)}`;
}

/**
 * An instant as the hotel's clock reads it, in the shapes a form takes: `2026-09-26` and `18:00`
 * (2026-09-25). `clockParts` beside it is for DISPLAY — its strings are words, not field values,
 * and putting them in a date input silently empties it.
 */
export function hotelFormParts(value?: string | number | Date | null, tz = HOTEL_TZ_DEFAULT): { date: string; time: string } {
  const d = toDate(value) ?? new Date();
  const p = partsIn(d, tz);
  const pad = (n: number) => String(n).padStart(2, "0");
  return { date: `${p.y}-${pad(p.m)}-${pad(p.d)}`, time: `${pad(p.hour)}:${pad(p.minute)}` };
}

/** `Sat 12 Sep 2026` and `2:32 PM` — the clock in the bar. */
export function clockParts(
  value: string | number | Date,
  tz = HOTEL_TZ_DEFAULT,
  opts?: { seconds?: boolean },
): { date: string; time: string } {
  const d = toDate(value) ?? new Date();
  const p = partsIn(d, tz);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  // The topbar's clock reads to the second (2026-10-28); everywhere else a time stays to the minute.
  const time = opts?.seconds
    ? `${h12}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")} ${p.hour < 12 ? "AM" : "PM"}`
    : fmtTime(d, tz);
  return { date: `${p.weekday} ${p.d} ${MON[p.m - 1]} ${p.y}`, time };
}

/** `Saturday 12 September 2026` — the date written out, for page titles. */
export function fmtLongDate(value?: string | null): string {
  const p = ymdOf(value);
  if (!p) return "—";
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d));
  const day = dt.toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
  const month = dt.toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
  return `${day} ${p.d} ${month} ${p.y}`;
}

/** `Sat` — the weekday of a stay date. */
export function weekdayOf(value?: string | null): string {
  const p = ymdOf(value);
  if (!p) return "";
  return DOW[new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay()];
}

/**
 * `Nu.1,828.47` — money as the API returned it. Accepts the backend's Decimal strings and plain
 * numbers; formats only (grouping and two places). Null, undefined or a non-number reads as a
 * dash, never as zero (FIG 2.2).
 */
export function money(value: string | number | null | undefined, currency = "BTN", dash = "—"): string {
  if (value === null || value === undefined || value === "") return dash;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return dash;
  const abs = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const prefix = currency === "BTN" || currency === "Nu" || currency === "Nu." ? "Nu." : `${currency} `;
  return n < 0 ? `– ${prefix}${abs}` : `${prefix}${abs}`;
}

/** How long the hotel blocks rooms, as the admin console has it: `1 hour`, `90 minutes`. */
export function blockWindowWords(minutes: number): string {
  return minutes % 60 === 0 && minutes >= 60 ? plural(minutes / 60, "hour") : plural(minutes, "minute");
}

/** A span of time in words for dwell and countdowns: `18 min`, `2h 10m`, `3 days`. */
export function span(ms: number): string {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return plural(days, "day");
}

/**
 * Nights in date order, as they are: "28 Nov, 29 Nov and 1 Dec". Three or more nights in a row read
 * "28 Nov to 1 Dec" (each of those nights). A first-to-last span over nights with gaps is never written —
 * it read as every night between (2026-11-28).
 */
export function nightsListWords(nights: string[]): string {
  const ds = [...new Set(nights.map((n) => String(n).slice(0, 10)))].sort();
  if (!ds.length) return "";
  const next = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const runs: string[][] = [];
  for (const d of ds) {
    const r = runs[runs.length - 1];
    if (r && next(r[r.length - 1]!) === d) r.push(d);
    else runs.push([d]);
  }
  const parts = runs.flatMap((r) => (r.length >= 3 ? [`${fmtDay(r[0]!)} to ${fmtDay(r[r.length - 1]!)}`] : r.map((d) => fmtDay(d))));
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0]!;
}
