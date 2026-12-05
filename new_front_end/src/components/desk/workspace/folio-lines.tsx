"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Lock, Maximize2, Minimize2 } from "lucide-react";
import type { FolioLineSummary } from "@/types/api";
import { money, moneyOrDash } from "@/lib/desk/workspace";
import { useSession } from "@/hooks/use-session";
import { fmtDate } from "@/lib/ds/format";
import { getFolioDayLines, getFolioDays, sliceKey, type FolioDay, type FolioSlice } from "@/lib/api/folio-days";
import { getEntryPosCharges, type PosChit } from "@/lib/api/pos";

/** The line's kind in desk words — the backend's enum code never reaches the screen (2026-09-19). */
const LINE_TYPE_WORD: Record<string, string> = {
  ROOM_CHARGE: "Room",
  F_AND_B: "Food and beverage",
  SERVICE: "Service",
  OTHER: "Other",
  CREDIT_NOTE: "Credit note",
};
const lineTypeWord = (t: string) => LINE_TYPE_WORD[t] ?? t.replace(/_/g, " ").toLowerCase();

/**
 * Compact tabular folio (2026-08-21, operator report: "the folio display is looking a bit too
 * elongated and not clear to look at — make it tabular or think of some other way").
 *
 * Two things caused the elongation, and each gets its own fix:
 *
 *  1. Every folio line was a full-height stacked row (description + meta line + amount), so a
 *     multi-room in-house booking — where the night audit posts room charge + SC + GST per room
 *     per night — ran to dozens of rows. It is now a TABLE (Date · Room · Charge · Amount),
 *     scroll-capped with a sticky header so the page never grows with the ledger; the Σ per-room
 *     subtotals and the balance stay pinned below the scroll area, always visible.
 *
 *  2. Two of every three audit lines are TAX COMPANIONS ("Service charge (10.00%) on: …",
 *     "GST (5.00%) on: …"). Each companion now folds into its parent charge's row as a muted
 *     "+ SC … · GST …" sub-line instead of two more full rows — pure display grouping: the
 *     companion lines' own stored amounts are PRINTED, never added up (no desk money math),
 *     and a companion whose parent can't be found renders as its own row, so no line is ever
 *     hidden. Detection mirrors the backend's one-home convention (lib/folio-tax-lines.ts).
 */

/** Mirror of back_end/src/lib/folio-tax-lines.ts — keep the prefixes in step. */
const SC_PREFIX = "Service charge (";
const GST_PREFIX = "GST (";
const TAX_CORR_PREFIX = "Sales tax correction on:";
const SC_CORR_PREFIX = "Service charge correction on:";
/** A charge correction's own line ("Correction for <lineId>: <reason>"). */
const CORRECTION_PREFIX = "Correction for ";

/**
 * A folio-line id is `<folioId>-L<nn>` since 2026-09-09 (`FOL-20260908-0001-L03`). Every line
 * in one table belongs to the same folio, so the prefix is the same on every row — it is
 * printed muted and the `L03` bold, which is what the eye actually matches on. A legacy uuid
 * (nothing on this database, but an older export could carry one) falls back to itself.
 */
function LineId({ id }: { id: string }) {
  const m = /^(.*-)(L\d+)$/.exec(id ?? "");
  return (
    <span title={id} style={{ fontFamily: "var(--font-plex-mono), monospace", fontSize: 10.5, whiteSpace: "nowrap" }}>
      {m ? (
        <>
          <span style={{ color: "var(--ink-4)" }}>{m[1]}</span>
          <b style={{ color: "var(--ink-2)" }}>{m[2]}</b>
        </>
      ) : (
        <span style={{ color: "var(--ink-4)" }}>{(id ?? "").slice(0, 8)}…</span>
      )}
    </span>
  );
}

/**
 * A correction names the line it adjusts — "Correction for FOL-20260908-0001-L04: …". The
 * folio part is already on every row of this table, so it is dropped from the sentence and
 * only the `L04` kept: the operator matches it against the Line column beside it.
 */
function describeLine(description: string): string {
  const d = description ?? "";
  if (!d.startsWith(CORRECTION_PREFIX)) return d;
  return d.replace(/^(Correction for )\S*-(L\d+):/, "$1$2:");
}

type Companion = { line: FolioLineSummary; kind: "SC" | "GST" };
type FolioRow = { line: FolioLineSummary; companions: Companion[] };

function companionKind(l: FolioLineSummary): "SC" | "GST" | null {
  const d = l.description ?? "";
  if (l.lineType === "SERVICE" && (d.startsWith(SC_PREFIX) || d.startsWith(SC_CORR_PREFIX))) return "SC";
  if (l.lineType === "OTHER" && (d.startsWith(GST_PREFIX) || d.startsWith(TAX_CORR_PREFIX))) return "GST";
  return null;
}
/** A companion posted BY A CORRECTION (its SC / GST delta) rather than by the charge itself. */
function isCorrectionCompanion(l: FolioLineSummary): boolean {
  const d = l.description ?? "";
  return d.startsWith(TAX_CORR_PREFIX) || d.startsWith(SC_CORR_PREFIX);
}

/** True for a service-charge / GST companion line — the ones that ride on a charge and are
 *  never corrected directly (the backend refuses: "correct the underlying charge line"). */
export function isTaxCompanion(l: FolioLineSummary): boolean {
  return companionKind(l) !== null;
}

/** The base-charge description a companion names ("… on: <base>"), or null. */
function companionBase(l: FolioLineSummary): string | null {
  const d = l.description ?? "";
  const i = d.indexOf(" on: ");
  if (i >= 0) return d.slice(i + 5).trim();
  if (d.startsWith(TAX_CORR_PREFIX)) return d.slice(TAX_CORR_PREFIX.length).trim();
  return null;
}

/**
 * Group companions under their parent charge; unmatched companions stay standalone rows.
 *
 * ORDER-INDEPENDENT on purpose: the entry payload serves lines newest-first (postedAt desc),
 * and a backfilled companion (scripts/backfill-night-audit-tax-lines.ts) was posted days after
 * its charge — so array position says nothing about parentage. A companion matches the charge
 * with the same room, the same charge date and the exact base description it names; when two
 * identical charges share a day (two "Dinner" on room 501), the one closest by posting time
 * wins. No match → the companion keeps its own row, so no ledger line is ever hidden.
 */
function foldTaxCompanions(lines: FolioLineSummary[]): FolioRow[] {
  const rows: FolioRow[] = [];
  const companions: { line: FolioLineSummary; kind: "SC" | "GST" }[] = [];
  for (const l of lines) {
    const kind = companionKind(l);
    if (kind) companions.push({ line: l, kind });
    else rows.push({ line: l, companions: [] });
  }
  const leftover: FolioRow[] = [];
  for (const c of companions) {
    const base = companionBase(c.line);
    // A correction's SC / GST delta names the ORIGINAL charge (so the backend can find every
    // tax line of that charge later) but is dated with the CORRECTION — so it folds under the
    // "Correction for …" row posted with it: same room, same charge date, nearest in time.
    const candidates = isCorrectionCompanion(c.line)
      ? rows.filter(
          (r) =>
            (r.line.roomId ?? null) === (c.line.roomId ?? null) &&
            r.line.chargeDate?.slice(0, 10) === c.line.chargeDate?.slice(0, 10) &&
            (r.line.description ?? "").startsWith(CORRECTION_PREFIX),
        )
      : rows.filter(
          (r) =>
            (r.line.roomId ?? null) === (c.line.roomId ?? null) &&
            r.line.chargeDate?.slice(0, 10) === c.line.chargeDate?.slice(0, 10) &&
            (base == null || r.line.description === base),
        );
    if (!candidates.length) {
      leftover.push({ line: c.line, companions: [] });
      continue;
    }
    const ct = new Date(c.line.postedAt).getTime();
    candidates.sort(
      (a, b) => Math.abs(new Date(a.line.postedAt).getTime() - ct) - Math.abs(new Date(b.line.postedAt).getTime() - ct),
    );
    candidates[0].companions.push(c);
  }
  // SC before GST on every sub-line — the order the charge maths runs in (GST compounds on
  // net + SC), whatever order the two companions happened to be posted in.
  for (const r of rows) r.companions.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "SC" ? -1 : 1));
  // Orphans keep the ledger's own position semantics: they trail the matched rows rather than
  // interleaving misleadingly (they are rare — a companion whose charge fell off the 100-line
  // window, or a legacy description that names no base).
  return [...rows, ...leftover];
}

const th: React.CSSProperties = {
  position: "sticky",
  top: 0,
  zIndex: 1,
  background: "var(--cream)",
  textAlign: "left",
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: "0.04em",
  textTransform: "uppercase",
  color: "var(--ink-3)",
  padding: "5px 8px",
  borderBottom: "1px solid var(--line-2)",
  whiteSpace: "nowrap",
};
const td: React.CSSProperties = {
  padding: "5px 8px",
  borderBottom: "1px dashed var(--line)",
  verticalAlign: "top",
  whiteSpace: "nowrap",
};

/** A server-summed bucket's tax split — printed as-is, never added up on the desk. */
type TaxSplit = { base: number; serviceCharge: number; gst: number; total: number };
type Bucket = { roomId: string; roomNumber: string | null; charges: number; lineCount: number; base: number; serviceCharge: number; gst: number };
type SpaceBucket = { spaceId: string; spaceName: string | null; charges: number; lineCount: number; base: number; serviceCharge: number; gst: number };

/**
 * Which slice of the ledger a tab shows: every line, one room's, one space's, or the ones
 * attributed to neither (2026-09-09 — a conference hall is billed like a room, PMS-237).
 */
export type FolioTab = "ALL" | "WHOLE" | { roomId: string } | { spaceId: string };

export type RoomTab = { roomId: string; roomNumber: string };
export type SpaceTab = { spaceId: string; spaceName: string };

/** The room tabs a set of lines earns: one per room that has a line (or a server bucket). */
export function roomTabsFor(
  lines: FolioLineSummary[],
  roomNumberById?: Map<string, string>,
  perRoomCharges?: Array<{ roomId: string; roomNumber: string | null }> | null,
): RoomTab[] {
  const ids = new Set<string>();
  for (const l of lines) if (l.roomId) ids.add(l.roomId);
  for (const b of perRoomCharges ?? []) ids.add(b.roomId);
  return Array.from(ids)
    .map((roomId) => ({
      roomId,
      roomNumber: perRoomCharges?.find((b) => b.roomId === roomId)?.roomNumber ?? roomNumberById?.get(roomId) ?? "?",
    }))
    .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
}

/** The space tabs a set of lines earns: one per space that has a line (or a server bucket). */
export function spaceTabsFor(
  lines: Array<{ spaceId?: string | null }>,
  perSpaceCharges?: Array<{ spaceId: string; spaceName: string | null }> | null,
  spaceNameById?: Map<string, string>,
): SpaceTab[] {
  const ids = new Set<string>();
  for (const l of lines) if (l.spaceId) ids.add(l.spaceId);
  for (const b of perSpaceCharges ?? []) ids.add(b.spaceId);
  return Array.from(ids)
    .map((spaceId) => ({
      spaceId,
      spaceName: perSpaceCharges?.find((b) => b.spaceId === spaceId)?.spaceName ?? spaceNameById?.get(spaceId) ?? "Space",
    }))
    .sort((a, b) => a.spaceName.localeCompare(b.spaceName, undefined, { numeric: true }));
}

/** Display-only slice of the lines for a tab — never touches any figure. */
export function filterLinesByTab<T extends { roomId?: string | null; spaceId?: string | null }>(lines: T[], tab: FolioTab): T[] {
  if (tab === "ALL") return lines;
  if (tab === "WHOLE") return lines.filter((l) => !l.roomId && !l.spaceId);
  if ("spaceId" in tab) return lines.filter((l) => l.spaceId === tab.spaceId);
  return lines.filter((l) => l.roomId === tab.roomId);
}

export function sameTab(a: FolioTab, b: FolioTab): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  if ("spaceId" in a) return "spaceId" in b && a.spaceId === b.spaceId;
  return "roomId" in b && a.roomId === b.roomId;
}

const tabBtnStyle = (active: boolean): React.CSSProperties => ({
  border: "none",
  borderBottom: active ? "2px solid var(--green)" : "2px solid transparent",
  background: "transparent",
  color: active ? "var(--ink)" : "var(--ink-3)",
  fontWeight: active ? 700 : 600,
  fontSize: 11.5,
  padding: "6px 10px",
  cursor: "pointer",
  whiteSpace: "nowrap",
});

/**
 * The room / whole-booking tab strip — shared by the live folio and the S7 correction picker
 * (2026-08-21, operator request for both), so the two can never disagree about what a tab means.
 */
export function FolioTabStrip({
  roomTabs,
  spaceTabs = [],
  hasRoomless,
  tab,
  onChange,
  roomTitle,
}: {
  roomTabs: RoomTab[];
  /** One tab per conference room / hall that carries a charge (2026-09-09, PMS-237). */
  spaceTabs?: SpaceTab[];
  hasRoomless: boolean;
  tab: FolioTab;
  onChange: (tab: FolioTab) => void;
  /** Tooltip for a room tab, given its number. */
  roomTitle?: (roomNumber: string) => string;
}) {
  return (
    <div style={{ display: "flex", alignItems: "stretch", overflowX: "auto", background: "var(--cream-2)", borderBottom: "1px solid var(--line-2)" }}>
      <button type="button" style={tabBtnStyle(sameTab(tab, "ALL"))} onClick={() => onChange("ALL")} title="Every line">
        All charges
      </button>
      {roomTabs.map((r) => (
        <button
          key={r.roomId}
          type="button"
          style={tabBtnStyle(sameTab(tab, { roomId: r.roomId }))}
          onClick={() => onChange({ roomId: r.roomId })}
          title={roomTitle ? roomTitle(r.roomNumber) : `Only the charges posted against Room ${r.roomNumber}`}
        >
          Room {r.roomNumber}
        </button>
      ))}
      {spaceTabs.map((sp) => (
        <button
          key={sp.spaceId}
          type="button"
          style={tabBtnStyle(sameTab(tab, { spaceId: sp.spaceId }))}
          onClick={() => onChange({ spaceId: sp.spaceId })}
          title={`Only the charges posted against ${sp.spaceName}, with their own service charge and GST`}
        >
          {sp.spaceName}
        </button>
      ))}
      {hasRoomless && (
        // Named for what it holds, not for "everything" — "All charges" is the whole ledger, and
        // this is the slice attributed to neither a room nor a space (2026-09-09, PMS-237).
        <button
          type="button"
          style={tabBtnStyle(sameTab(tab, "WHOLE"))}
          onClick={() => onChange("WHOLE")}
          title="Charges posted against the booking itself — no room and no space named"
        >
          No room / space
        </button>
      )}
    </div>
  );
}

/**
 * "For room / space" — the one place the desk asks what a charge belongs to (2026-09-09,
 * PMS-237). The value is prefixed so the caller can tell a room from a space without a lookup;
 * `splitChargeTarget` turns it back into the body the API takes.
 */
export type ChargeTargetRoom = { roomId: string; roomNumber: string | null };
export type ChargeTargetSpace = { spaceId: string; spaceName: string };

export function splitChargeTarget(value: string): { roomId?: string; spaceId?: string } {
  if (value.startsWith("room:")) return { roomId: value.slice(5) };
  if (value.startsWith("space:")) return { spaceId: value.slice(6) };
  return {};
}

/** spaceId -> name, from the booking's own allocations (never the ledger). */
export function spaceNamesFromAllocations(
  allocations: Array<{ spaceId: string; space?: { name: string; code: string } | null }> | null | undefined,
): Map<string, string> {
  return new Map(chargeTargetSpaces(allocations).map((sp) => [sp.spaceId, sp.spaceName]));
}

/** The spaces a booking holds, as target options — deduped, named, in allocation order. */
export function chargeTargetSpaces(
  allocations: Array<{ spaceId: string; space?: { name: string; code: string } | null }> | null | undefined,
): ChargeTargetSpace[] {
  const seen = new Map<string, ChargeTargetSpace>();
  for (const a of allocations ?? []) {
    if (!a.spaceId || seen.has(a.spaceId)) continue;
    seen.set(a.spaceId, { spaceId: a.spaceId, spaceName: a.space?.name ?? a.space?.code ?? "Space" });
  }
  return Array.from(seen.values());
}

export function ChargeTargetSelect({
  value,
  onChange,
  rooms,
  spaces,
}: {
  value: string;
  onChange: (value: string) => void;
  rooms: ChargeTargetRoom[];
  spaces: ChargeTargetSpace[];
}) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">No room / space</option>
      {rooms.map((r) => (
        <option key={r.roomId} value={`room:${r.roomId}`}>
          Room {r.roomNumber ?? r.roomId.slice(0, 6)}
        </option>
      ))}
      {spaces.length > 0 && (
        <optgroup label="Spaces">
          {spaces.map((sp) => (
            <option key={sp.spaceId} value={`space:${sp.spaceId}`}>
              {sp.spaceName}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}

/** "Thu 3 Dec 2026" — a day bar's date. */
function dayBarWord(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return ymd;
  const wd = d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  return `${wd} ${fmtDate(ymd)}`;
}

/**
 * The bill by day (2026-12-04, operator: "in the folio line page, implement a date wise collapsable bar,
 * when that date is opened it can fetch the data fast for that dates folio lines").
 *
 * The booking read carries only the newest 100 lines, and a four-room stay passes that in four nights —
 * the table used to show those 100 as the whole bill. Now it asks the server for the days (each day's
 * charges and total), draws one bar a day, newest first, and reads a day's lines when its bar is opened.
 * The newest day is open to begin with, so a charge just posted is in view. Every figure is the
 * server's: the day's total, the footer's split, the balance; the rows print their stored amounts.
 */
export function FolioLinesTable({
  entryId,
  folioId,
  roomNumberById,
  perRoomCharges,
  perSpaceCharges,
  spaceNameById: spaceNames,
  unassignedCharges,
  chargeBreakdown,
  balance,
  currency,
  emptyText = "No charges yet",
  maxHeight = 320,
  onTabChange,
}: {
  /** The booking — in every read's key, so its stamp brings the days up to date by themselves. */
  entryId: string;
  folioId: string;
  roomNumberById?: Map<string, string>;
  /** Server-summed per-room buckets from the billing summary — shown, never added up here. */
  perRoomCharges?: Bucket[] | null;
  /** The same, per space — a conference hall's charges (2026-09-09, PMS-237). */
  perSpaceCharges?: SpaceBucket[] | null;
  /** The booking's own space names, so a just-posted line is named before the buckets land. */
  spaceNameById?: Map<string, string>;
  unassignedCharges?: Omit<Bucket, "roomId" | "roomNumber"> | null;
  /** The whole ledger's server-summed split (base + SC + GST = billed so far). */
  chargeBreakdown?: TaxSplit | null;
  /** The backend's own outstandingBalance — there is no sum-of-lines on the desk. */
  balance?: string | number | null;
  currency?: string | null;
  emptyText?: string;
  maxHeight?: number;
  /** Fires when the operator opens a tab — the Stay step defaults its "For room" select to it. */
  onTabChange?: (tab: FolioTab) => void;
}) {
  const { session } = useSession();
  const cur = currency ?? undefined;

  // ── Tabs (2026-08-21): "All charges", one per room and space, and "No room / space". The tabs come
  // from the server's buckets, which count every line; the days in a tab are that slice's days.
  const roomTabs = useMemo(() => roomTabsFor([], roomNumberById, perRoomCharges), [perRoomCharges, roomNumberById]);
  const spaceTabs = useMemo(() => spaceTabsFor([], perSpaceCharges, spaceNames), [perSpaceCharges, spaceNames]);
  const spaceNameById = useMemo(() => new Map(spaceTabs.map((sp) => [sp.spaceId, sp.spaceName])), [spaceTabs]);
  const hasRoomless = !!unassignedCharges;
  const [tab, setTabState] = useState<FolioTab>("ALL");
  const setTab = (t: FolioTab) => {
    setTabState(t);
    onTabChange?.(t);
  };
  const slice: FolioSlice = tab === "ALL" ? {} : tab === "WHOLE" ? { whole: true } : "spaceId" in tab ? { spaceId: tab.spaceId } : { roomId: tab.roomId };
  const sk = sliceKey(slice);
  const daysRead = useQuery({
    queryKey: ["folio-days", entryId, folioId, sk],
    queryFn: () => getFolioDays(session!, folioId, slice),
    enabled: !!session && !!folioId,
    placeholderData: (prev) => prev,
  });
  const days = daysRead.data?.folioId === folioId ? daysRead.data.days : [];

  // Restaurant bills paid at the till, or free of charge, for this booking (2026-12-05, operator: show
  // them in the folio "as status paid"). DISPLAY ONLY: they are not lines of this bill, never in a day's
  // total, the footer, the balance or any paper — the till's bill is its own tax bill. Read from the
  // same list as Charges › The bill › Paid at the restaurant.
  const outletRead = useQuery({
    queryKey: ["pos-charges", entryId],
    queryFn: () => getEntryPosCharges(session!, entryId),
    enabled: !!session && !!entryId,
    staleTime: 0,
    refetchInterval: 30_000,
  });
  const roomNoOfTab = typeof tab === "object" && "roomId" in tab ? (roomNumberById?.get(tab.roomId) ?? roomTabs.find((r) => r.roomId === tab.roomId)?.roomNumber ?? null) : null;
  const paidByDay = useMemo(() => {
    const m = new Map<string, PosChit[]>();
    for (const c of outletRead.data?.chits ?? []) {
      if (c.state !== "SETTLED_AT_OUTLET") continue;
      const inTab =
        tab === "ALL" ? true : tab === "WHOLE" ? !c.roomNumber : "spaceId" in tab ? false : !!roomNoOfTab && c.roomNumber === roomNoOfTab;
      if (!inTab) continue;
      m.set(c.billDay, [...(m.get(c.billDay) ?? []), c]);
    }
    return m;
  }, [outletRead.data, tab, roomNoOfTab]);
  // Every day with a charge or a restaurant bill paid at the till, newest first.
  const dayList = useMemo(() => {
    const byDate = new Map<string, FolioDay | null>(days.map((d) => [d.date, d]));
    for (const date of paidByDay.keys()) if (!byDate.has(date)) byDate.set(date, null);
    return [...byDate.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [days, paidByDay]);

  // Which bars are open, per tab: the newest day until the operator says otherwise.
  const [openState, setOpenState] = useState<Record<string, boolean>>({});
  const isOpen = (date: string) => openState[`${sk}|${date}`] ?? date === dayList[0]?.[0];
  const toggle = (date: string) => setOpenState((s) => ({ ...s, [`${sk}|${date}`]: !isOpen(date) }));

  /** The open tab's server-summed split, or null when the backend hasn't sent one. */
  let split: TaxSplit | null = null;
  if (tab === "ALL") split = chargeBreakdown ?? null;
  else if (tab === "WHOLE") {
    split = unassignedCharges
      ? { base: unassignedCharges.base, serviceCharge: unassignedCharges.serviceCharge, gst: unassignedCharges.gst, total: unassignedCharges.charges }
      : null;
  } else if ("spaceId" in tab) {
    const b = perSpaceCharges?.find((x) => x.spaceId === tab.spaceId);
    split = b ? { base: b.base, serviceCharge: b.serviceCharge, gst: b.gst, total: b.charges } : null;
  } else {
    const b = perRoomCharges?.find((x) => x.roomId === tab.roomId);
    split = b ? { base: b.base, serviceCharge: b.serviceCharge, gst: b.gst, total: b.charges } : null;
  }

  // Counting, not money: how many charges and tax lines the days hold.
  const chargeCount = days.reduce((n, d) => n + d.charges, 0);
  const anyTaxLines = days.some((d) => d.lines > d.charges);
  const anySpace = spaceTabs.length > 0;
  // The room column shows on the All tab, where a row's room or space tells it apart.
  const anyRoom = tab === "ALL" && (roomTabs.length > 0 || spaceTabs.length > 0);
  const targetOf = (l: FolioLineSummary) =>
    l.roomId ? roomNumberById?.get(l.roomId) ?? roomTabs.find((r) => r.roomId === l.roomId)?.roomNumber ?? "?" : l.spaceId ? spaceNameById.get(l.spaceId) ?? "Space" : null;
  const cols = 5 + (anyRoom ? 1 : 0);

  const [showTax, setShowTax] = useState(false);

  // Expandable (2026-08-21): the same table lifted to the full-screen layer. Escape closes.
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [expanded]);
  const tabLabel =
    tab === "ALL"
      ? "All charges"
      : tab === "WHOLE"
        ? "No room / space"
        : "spaceId" in tab
          ? spaceNameById.get(tab.spaceId) ?? "Space"
          : `Room ${roomTabs.find((r) => r.roomId === tab.roomId)?.roomNumber ?? "?"}`;
  const pill: React.CSSProperties = {
    border: "none",
    background: "rgba(255,255,255,0.16)",
    color: "inherit",
    borderRadius: 4,
    padding: "1px 8px",
    fontSize: 9.5,
    fontWeight: 600,
    letterSpacing: "0.02em",
    textTransform: "none",
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
  };
  const empty = daysRead.isSuccess && days.length === 0 && paidByDay.size === 0;
  const hasAnything = days.length > 0 || roomTabs.length > 0 || spaceTabs.length > 0 || hasRoomless;

  return (
    <div className={expanded ? "rst-expandwrap on" : "rst-expandwrap"}>
      {expanded && (
        <div className="rst-expandbar">
          <b>
            Live folio · {tabLabel} · {chargeCount} charge{chargeCount === 1 ? "" : "s"} over {days.length} day{days.length === 1 ? "" : "s"}
          </b>
          <span className="ln" />
          <button type="button" className="btn btn-ghost" onClick={() => setExpanded(false)} title="Close the expanded folio (Esc)">
            <Minimize2 style={{ width: 13, height: 13 }} /> Close
          </button>
        </div>
      )}
      <div className="folio" style={expanded ? { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0 } : undefined}>
        <div className="folio-h">
          Charges{days.length > 0 ? ` · ${chargeCount} over ${days.length} day${days.length === 1 ? "" : "s"}` : ""}
          {anyTaxLines && (
            <button
              type="button"
              onClick={() => setShowTax((v) => !v)}
              title="Each charge's service charge and GST are shown on its own row — press to list every line of the bill separately"
              style={pill}
            >
              {showTax ? "fold tax lines" : "list tax lines"}
            </button>
          )}
          {!expanded && days.length > 0 && (
            <button type="button" onClick={() => setExpanded(true)} title="Show the bill on the whole screen (Esc closes it)" style={pill}>
              <Maximize2 style={{ width: 10, height: 10 }} /> Expand
            </button>
          )}
          <span className="lk">
            <Lock />
            live · append-only
          </span>
        </div>

        {(roomTabs.length > 0 || spaceTabs.length > 0 || hasRoomless) && hasAnything && (
          <FolioTabStrip
            roomTabs={roomTabs}
            spaceTabs={spaceTabs}
            hasRoomless={hasRoomless}
            tab={tab}
            onChange={setTab}
            roomTitle={(n) => `Only the charges posted against Room ${n}, with their own service charge and GST`}
          />
        )}

        {daysRead.isError ? (
          <div className="fline" role="alert">
            <span className="fl-d" style={{ color: "var(--danger, #b42318)" }}>
              The bill could not be read — it reads again by itself
            </span>
          </div>
        ) : !daysRead.data && daysRead.isLoading ? (
          <div className="fline">
            <span className="fl-d" style={{ color: "var(--ink-3)" }}>
              Reading the bill…
            </span>
          </div>
        ) : empty ? (
          <div className="fline">
            <span className="fl-d" style={{ color: "var(--ink-3)" }}>
              {tab === "ALL" ? emptyText : "Nothing posted here yet"}
            </span>
          </div>
        ) : (
          <div
            data-folio-days
            style={
              expanded
                ? { flex: "1 1 auto", minHeight: 160, overflowY: "auto", overflowX: "auto", background: "var(--paper)" }
                : { maxHeight, overflowY: "auto", overflowX: "auto", background: "var(--paper)" }
            }
          >
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
              <thead>
                <tr>
                  {/* The line's own id (2026-09-09) — it is what a correction row names. */}
                  <th style={th}>Line</th>
                  {anyRoom && <th style={th}>{anySpace ? "Room / space" : "Room"}</th>}
                  <th style={{ ...th, width: "99%" }}>Charge</th>
                  <th style={{ ...th, textAlign: "right" }}>Amount</th>
                  <th style={{ ...th, textAlign: "right" }}>Service charge</th>
                  <th style={{ ...th, textAlign: "right" }}>GST</th>
                </tr>
              </thead>
              {dayList.map(([date, d]) =>
                d ? (
                  <FolioDayGroup
                    key={`${sk}|${date}`}
                    entryId={entryId}
                    folioId={folioId}
                    slice={slice}
                    sliceKey={sk}
                    day={d}
                    open={isOpen(date)}
                    onToggle={() => toggle(date)}
                    cols={cols}
                    anyRoom={anyRoom}
                    showTax={showTax}
                    targetOf={targetOf}
                    currency={cur}
                    paidAtOutlet={paidByDay.get(date) ?? []}
                  />
                ) : (
                  <OutletOnlyDay
                    key={`${sk}|${date}`}
                    date={date}
                    open={isOpen(date)}
                    onToggle={() => toggle(date)}
                    cols={cols}
                    anyRoom={anyRoom}
                    paid={paidByDay.get(date) ?? []}
                  />
                ),
              )}
            </table>
          </div>
        )}

        {/* Pinned footer — every figure is SERVER-summed (billing summary); the balance is the folio's own. */}
        {split && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
              gap: 8,
              padding: "7px 13px",
              background: "var(--paper)",
              borderTop: "1px solid var(--line-2)",
              fontSize: 11.5,
            }}
          >
            {(
              [
                ["Charges", split.base],
                ["Service charge", split.serviceCharge],
                ["GST", split.gst],
                [tab === "ALL" ? "Billed so far" : "Total", split.total],
              ] as Array<[string, number]>
            ).map(([label, v]) => (
              <div key={label} style={{ minWidth: 0 }}>
                <div style={{ fontSize: 9.5, fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--ink-3)" }}>{label}</div>
                <div style={{ fontWeight: label === "Total" || label === "Billed so far" ? 700 : 600, fontVariantNumeric: "tabular-nums" }}>{money(v, cur)}</div>
              </div>
            ))}
          </div>
        )}
        {tab === "ALL" && ((perRoomCharges && perRoomCharges.length > 0) || (perSpaceCharges && perSpaceCharges.length > 0)) && (
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "3px 14px",
              padding: "6px 13px",
              background: "var(--cream)",
              borderTop: "1px solid var(--line-2)",
              fontSize: 11.5,
            }}
          >
            {(perRoomCharges ?? []).map((r) => (
              <button
                key={r.roomId}
                type="button"
                onClick={() => setTab({ roomId: r.roomId })}
                style={{ border: "none", background: "transparent", padding: 0, cursor: "pointer", font: "inherit" }}
                title={`${r.lineCount} charge${r.lineCount === 1 ? "" : "s"} · open this room's tab`}
              >
                <span style={{ color: "var(--ink-3)" }}>Σ Room {r.roomNumber ?? "?"}</span> <b style={{ fontVariantNumeric: "tabular-nums" }}>{money(r.charges, cur)}</b>
              </button>
            ))}
            {(perSpaceCharges ?? []).map((sp) => (
              <button
                key={sp.spaceId}
                type="button"
                onClick={() => setTab({ spaceId: sp.spaceId })}
                style={{ border: "none", background: "transparent", padding: 0, cursor: "pointer", font: "inherit" }}
                title={`${sp.lineCount} charge${sp.lineCount === 1 ? "" : "s"} · open this space's tab`}
              >
                <span style={{ color: "var(--ink-3)" }}>Σ {sp.spaceName ?? "Space"}</span> <b style={{ fontVariantNumeric: "tabular-nums" }}>{money(sp.charges, cur)}</b>
              </button>
            ))}
            {unassignedCharges && (
              <button
                type="button"
                onClick={() => setTab("WHOLE")}
                style={{ border: "none", background: "transparent", padding: 0, cursor: "pointer", font: "inherit" }}
                title={`${unassignedCharges.lineCount} charge${unassignedCharges.lineCount === 1 ? "" : "s"} with no room or space named · open that tab`}
              >
                <span style={{ color: "var(--ink-3)" }}>Σ No room / space</span> <b style={{ fontVariantNumeric: "tabular-nums" }}>{money(unassignedCharges.charges, cur)}</b>
              </button>
            )}
          </div>
        )}
        {balance !== undefined && tab === "ALL" && (
          <div className="fline total">
            <span className="fl-mk mk sys">⚙</span>
            <span className="fl-d">Balance due (from folio)</span>
            <span className="fl-a">{moneyOrDash(balance, cur)}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** One day of the bill: its bar, and — once opened — its lines, read from the server then. */
function FolioDayGroup({
  entryId,
  folioId,
  slice,
  sliceKey: sk,
  day,
  open,
  onToggle,
  cols,
  anyRoom,
  showTax,
  targetOf,
  currency,
  paidAtOutlet = [],
}: {
  entryId: string;
  folioId: string;
  slice: FolioSlice;
  sliceKey: string;
  day: FolioDay;
  /** That day's restaurant bills paid at the till or FOC — shown, never counted. */
  paidAtOutlet?: PosChit[];
  open: boolean;
  onToggle: () => void;
  cols: number;
  anyRoom: boolean;
  showTax: boolean;
  targetOf: (l: FolioLineSummary) => string | null;
  currency?: string;
}) {
  const { session } = useSession();
  const read = useQuery({
    queryKey: ["folio-day-lines", entryId, folioId, day.date, sk],
    queryFn: () => getFolioDayLines(session!, folioId, day.date, slice),
    enabled: !!session && open,
    placeholderData: (prev) => prev,
  });
  const lines = read.data ?? [];
  const rows = useMemo(() => foldTaxCompanions(lines), [lines]);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <tbody data-folio-day={day.date}>
      <tr>
        <td colSpan={cols} style={{ padding: 0, borderBottom: "1px solid var(--line-2)", background: open ? "var(--cream)" : "var(--cream-2)" }}>
          <button
            type="button"
            className="folio-day-bar"
            aria-expanded={open}
            onClick={onToggle}
            title={open ? "Fold this day" : "Show this day's charges"}
          >
            <Chevron style={{ width: 13, height: 13, flex: "0 0 auto" }} />
            <b>{dayBarWord(day.date)}</b>
            <span className="folio-day-n">
              {day.charges} charge{day.charges === 1 ? "" : "s"}
              {paidAtOutlet.length ? ` · ${paidAtOutlet.length} paid at the restaurant` : ""}
            </span>
            <span style={{ flex: "1 1 auto" }} />
            <b className="folio-day-total" title="The day's charges with their service charge and GST (restaurant bills paid at the till are not in it)">
              {money(day.total, currency)}
            </b>
          </button>
        </td>
      </tr>
      {!open ? null : read.isError ? (
        <tr>
          <td colSpan={cols} style={{ ...td, color: "var(--danger, #b42318)" }} role="alert">
            This day&rsquo;s lines could not be read — fold it and open it again
          </td>
        </tr>
      ) : !read.data ? (
        <tr>
          <td colSpan={cols} style={{ ...td, color: "var(--ink-3)" }}>
            Reading the day&rsquo;s lines…
          </td>
        </tr>
      ) : (
        rows.flatMap((r) => {
          const l = r.line;
          const sys = !!l.nightAuditRecordId;
          // An ORPHAN companion renders as a main row, its amount in its own tax column.
          const ownKind = companionKind(l);
          const taxCell = (kind: "SC" | "GST") => {
            if (ownKind === kind) {
              return (
                <span title={l.description} style={{ color: "var(--ink-3)" }}>
                  {money(l.amount, l.currency)}
                </span>
              );
            }
            const mine = showTax ? [] : r.companions.filter((c) => c.kind === kind);
            if (mine.length === 0) return <span style={{ color: "var(--ink-4)" }}>—</span>;
            return (
              <span style={{ color: "var(--ink-3)" }}>
                {mine.map((c) => (
                  <div key={c.line.id} title={c.line.description} style={{ whiteSpace: "nowrap" }}>
                    {money(c.line.amount, c.line.currency)}
                  </div>
                ))}
              </span>
            );
          };
          const main = (
            <tr key={l.id}>
              <td style={td}>
                <LineId id={l.id} />
              </td>
              {anyRoom && <td style={{ ...td, color: targetOf(l) ? undefined : "var(--ink-4)" }}>{targetOf(l) ?? "—"}</td>}
              <td style={{ ...td, whiteSpace: "normal", minWidth: 160 }}>
                <span style={{ marginRight: 5, color: "var(--ink-3)" }} title={sys ? "Posted by the night audit" : "Posted at the desk"}>
                  {sys ? "⚙" : "✎"}
                </span>
                {describeLine(l.description)}
                <span style={{ marginLeft: 6, fontSize: 10, color: "var(--ink-4)" }}>{lineTypeWord(l.lineType)}</span>
              </td>
              <td style={{ ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                {ownKind ? <span style={{ color: "var(--ink-4)" }}>—</span> : money(l.amount, l.currency)}
              </td>
              <td style={{ ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{taxCell("SC")}</td>
              <td style={{ ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{taxCell("GST")}</td>
            </tr>
          );
          if (!showTax) return [main];
          return [
            main,
            ...r.companions.map((c) => (
              <tr key={c.line.id}>
                <td style={td}>
                  <LineId id={c.line.id} />
                </td>
                {anyRoom && <td style={{ ...td, color: "var(--ink-4)" }}>{targetOf(c.line) ?? "—"}</td>}
                <td style={{ ...td, whiteSpace: "normal", color: "var(--ink-3)", paddingLeft: 26 }}>{describeLine(c.line.description)}</td>
                <td style={{ ...td, textAlign: "right", color: "var(--ink-4)" }}>—</td>
                <td style={{ ...td, textAlign: "right", color: "var(--ink-3)", fontVariantNumeric: "tabular-nums" }}>
                  {c.kind === "SC" ? money(c.line.amount, c.line.currency) : <span style={{ color: "var(--ink-4)" }}>—</span>}
                </td>
                <td style={{ ...td, textAlign: "right", color: "var(--ink-3)", fontVariantNumeric: "tabular-nums" }}>
                  {c.kind === "GST" ? money(c.line.amount, c.line.currency) : <span style={{ color: "var(--ink-4)" }}>—</span>}
                </td>
              </tr>
            )),
          ];
        })
      )}
      {open ? paidAtOutlet.map((c) => <OutletPaidRow key={c.billId} chit={c} anyRoom={anyRoom} />) : null}
    </tbody>
  );
}

/** "Paid by cash" · "Free of charge (FOC)" — how the till closed it. */
function outletPaidWord(c: PosChit): string {
  if (c.paymentStatus === "COMPLIMENTARY" || c.paymentMode === "COMPLIMENTARY") return "Free of charge (FOC)";
  const how: Record<string, string> = { CASH: "cash", SCAN: "scan (QR)", CARD: "card" };
  return `Paid by ${how[c.paymentMode ?? ""] ?? (c.paymentMode ?? "").toLowerCase()}`;
}

/**
 * A restaurant bill settled at the till, drawn in the bill's table for the desk to see (2026-12-05) —
 * greyed, marked "not on this bill", its amount in brackets: it is no line of this folio and is in no
 * total. Its number stands in the Line column, as the till's own.
 */
function OutletPaidRow({ chit: c, anyRoom }: { chit: PosChit; anyRoom: boolean }) {
  const items = c.items.filter((i) => i.quantity > 0).map((i) => `${i.name} ×${i.quantity}`);
  const what = items.length > 3 ? `${items.slice(0, 3).join(", ")} + ${items.length - 3} more` : items.join(", ");
  return (
    <tr data-folio-outlet-paid={c.billId} style={{ background: "var(--cream-2)" }} title="Paid at the restaurant's till — not on this bill and not in its totals">
      <td style={{ ...td, color: "var(--ink-3)", fontVariantNumeric: "tabular-nums" }}>{c.billId}</td>
      {anyRoom && <td style={{ ...td, color: "var(--ink-3)" }}>{c.roomNumber ?? "Booking"}</td>}
      <td style={{ ...td, whiteSpace: "normal", minWidth: 160, color: "var(--ink-3)" }}>
        {c.outletName} · {c.serviceType} · {what}
        <span style={{ marginLeft: 8, fontWeight: 700, color: "var(--ok, var(--success, #1e7b45))" }}>{outletPaidWord(c)}</span>
        <span style={{ marginLeft: 6, fontSize: 10, color: "var(--ink-4)" }}>not on this bill</span>
      </td>
      <td style={{ ...td, textAlign: "right", color: "var(--ink-3)", fontStyle: "italic", fontVariantNumeric: "tabular-nums" }}>({money(c.total)})</td>
      <td style={{ ...td, textAlign: "right", color: "var(--ink-4)" }}>—</td>
      <td style={{ ...td, textAlign: "right", color: "var(--ink-4)" }}>—</td>
    </tr>
  );
}

/** A day with no charge on the bill but a restaurant bill paid at the till: its bar and that row only. */
function OutletOnlyDay({
  date,
  open,
  onToggle,
  cols,
  anyRoom,
  paid,
}: {
  date: string;
  open: boolean;
  onToggle: () => void;
  cols: number;
  anyRoom: boolean;
  paid: PosChit[];
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <tbody data-folio-day={date} data-outlet-only>
      <tr>
        <td colSpan={cols} style={{ padding: 0, borderBottom: "1px solid var(--line-2)", background: open ? "var(--cream)" : "var(--cream-2)" }}>
          <button type="button" className="folio-day-bar" aria-expanded={open} onClick={onToggle} title={open ? "Fold this day" : "Show this day"}>
            <Chevron style={{ width: 13, height: 13, flex: "0 0 auto" }} />
            <b>{dayBarWord(date)}</b>
            <span className="folio-day-n">
              no charge · {paid.length} paid at the restaurant
            </span>
            <span style={{ flex: "1 1 auto" }} />
          </button>
        </td>
      </tr>
      {open ? paid.map((c) => <OutletPaidRow key={c.billId} chit={c} anyRoom={anyRoom} />) : null}
    </tbody>
  );
}
