"use client";

import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check } from "lucide-react";
import { formatDMY } from "@/lib/desk/model";
import type { AvailabilityRoomResult, PerDateAvailabilityResult } from "@/lib/api/availability";

/**
 * Legacy-PMS-style "Room Status" table for S1 room selection — rows are individual rooms,
 * columns are the stay's nights, each cell a Vacant / Reserved / Deficient chip (mirrors the
 * hotel's previous software so the desk reads it at a glance).
 *
 * ONE table, one selection (2026-08-01 — replaces the old "same rooms" / "different rooms per
 * night" mode toggle, whose two separate selections silently fell out of step):
 *  - clicking a row's LEADING cells (room no / type / beds / booked-by) toggles the room for the
 *    whole stay — it edits the base selection every night shares;
 *  - clicking one night's Vacant cell toggles the room for that night alone — that night then
 *    carries its own room list (a mid-stay room change) until it matches the base again.
 * `selectedIds` is the whole-stay base; `perNightSel` is the night-by-night EFFECTIVE selection
 * (override or base), so what the cells show is always what saving would submit.
 *
 * Purely presentational over the existing availability result; no new data is fetched here.
 */

export type RoomStatusRow = {
  roomId: string;
  roomNumber: string;
  roomTypeName: string;
  /** Max extra beds for the room's type (from the rooms catalog); null → "—". */
  extBeds: number | null;
  /** Current bed setup (from the rooms catalog) — its own pinned "Beds" column, so a
      "5 King + 2 Twin" request can be fulfilled by sight (2026-08-13). */
  bedType?: string | null;
  /** Which availability bucket the room came from. */
  bucket: "available" | "deficient" | "unavailable";
  /** Engine reason when bucket === "unavailable". */
  unavailabilityReason?: string;
  /**
   * Who holds this room over the searched range — confirmed reservations AND live committed
   * holds, each with the guest/agent contact the backend resolved. Supplied by the availability
   * engine; never derived here.
   */
  occupiedBy?: AvailabilityRoomResult["occupiedBy"];
  /** Out-of-service note when the room is BLOCKED / MAINTENANCE_CONFLICT (nobody booked it). */
  blockedReason?: string | null;
};

export function roomStatusRows(
  available: AvailabilityRoomResult[],
  deficient: AvailabilityRoomResult[],
  unavailable: AvailabilityRoomResult[],
  extBedsByRoomId: Map<string, number>,
  bedTypeByRoomId?: Map<string, string>,
): RoomStatusRow[] {
  const seen = new Set<string>();
  const out: RoomStatusRow[] = [];
  const push = (r: AvailabilityRoomResult, bucket: RoomStatusRow["bucket"]) => {
    if (!r.roomId || seen.has(r.roomId)) return;
    seen.add(r.roomId);
    out.push({
      roomId: r.roomId,
      roomNumber: r.roomNumber ?? r.roomId.slice(0, 6),
      roomTypeName: r.roomTypeName ?? "Room",
      extBeds: extBedsByRoomId.get(r.roomId) ?? null,
      bedType: bedTypeByRoomId?.get(r.roomId) ?? null,
      bucket,
      unavailabilityReason: r.unavailabilityReason,
      occupiedBy: r.occupiedBy,
      blockedReason: r.blockedReason ?? null,
    });
  };
  available.forEach((r) => push(r, "available"));
  deficient.forEach((r) => push(r, "deficient"));
  unavailable.forEach((r) => push(r, "unavailable"));
  // Sort by room number so floors read in order like the legacy screen.
  return out.sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
}

/** One stay's nights in a table that holds several (2026-11-07). */
export type NightGroup = {
  key: string;
  /** Over the stay's columns: which stay, its rooms, its dates. */
  label: ReactNode;
  nights: string[];
  /** The rooms each of its nights needs. */
  maxSelect: number;
  /** The plan most of its nights share — a night off it carries the dot. */
  referenceIds?: string[];
  /** Its own house answer — a room can be free for one stay and not another. */
  rows?: RoomStatusRow[];
};

export type CellStatus = "vacant" | "reserved" | "held" | "deficient" | "blocked";

/**
 * What one "Select all nights" click actually achieved on a row.
 *
 * The click is deliberately partial: a room booked on night 1 but free on nights 2–3 takes the
 * two free nights rather than refusing outright, because that is the booking the operator is
 * trying to build. The parent reports the gaps — the caller names the dates and who holds them,
 * so a partial result is never mistaken for a whole-stay pick.
 */
export type SelectAllOutcome = {
  /** Nights the room was just added to. */
  picked: string[];
  /** Nights it was already assigned to before the click. */
  alreadyPicked: string[];
  /** Nights it cannot take, and why — these are what the popup names. */
  blocked: { date: string; status: CellStatus; holder?: string }[];
  /** Nights already carrying their full complement of rooms. */
  full: string[];
};

const CELL_LABEL: Record<CellStatus, string> = {
  vacant: "Vacant",
  reserved: "Reserved",
  held: "Held",
  deficient: "Deficient",
  blocked: "Blocked",
};

function reasonLabel(reason?: string): { status: CellStatus; label?: string } {
  switch (reason) {
    case "BLOCKED":
      return { status: "blocked" };
    case "MAINTENANCE_CONFLICT":
      return { status: "blocked", label: "Maintenance" };
    default:
      // CLAIMED / PHYSICAL_NOT_READY — some booking or state holds the room.
      return { status: "reserved" };
  }
}

/** Occupancy context as it arrives per-night (no dates) or whole-stay (with dates). */
type OccupantLike = {
  source?: "RESERVED" | "HOLD";
  /** Which kind of hold — a tentative S2 claim behaves differently from a committed one. */
  holdKind?: "COMMITTED" | "SPECULATIVE";
  /** RESERVED only (2026-08-07): confirmed while the advance was still short — the rooms are
   *  "held, payment pending" until the money completes. Blocks identically; label differs. */
  paymentPending?: boolean;
  /** The booking holding the room, so a GM can act on it straight from the cell. */
  entryId?: string;
  entryReferenceNumber?: string | null;
  guestName?: string | null;
  guestPhone?: string | null;
  guestEmail?: string | null;
  agentType?: "TRAVEL_AGENT" | "CORPORATE" | null;
  agentName?: string | null;
  agentPhone?: string | null;
  agentEmail?: string | null;
  startDate?: string;
  endDate?: string;
};

/** "Dorji Wangmo" — or the agent/corporate name when the guest profile has none. */
/**
 * Rooms this booking has picked on nights another booking now holds them (2026-11-27, operator on the
 * hotel's ENT-20261127-0011: "on 29th it says 7/7 picked but the rooms selected are showing only 5"). A
 * pick holds nothing until the booking is blocked or reserved, so another booking can reserve a room
 * this one picked — the pick then stands on a room it cannot have.
 */
export function picksTakenByOthers(
  perDate: Array<{ date: string; occupiedRoomIds: Array<{ roomId: string }> }> | null | undefined,
  byNight: Record<string, string[]>,
): Array<{ night: string; roomId: string; holder: string | null }> {
  const out: Array<{ night: string; roomId: string; holder: string | null }> = [];
  for (const pd of perDate ?? []) {
    const picks = byNight[pd.date] ?? [];
    for (const o of pd.occupiedRoomIds) {
      if (picks.includes(o.roomId)) out.push({ night: pd.date, roomId: o.roomId, holder: occupantName(o as OccupantLike) || null });
    }
  }
  return out;
}

/** Picks on rooms another booking holds, in words: "Room 306 on 3 Dec and 5 Dec (Mr A) are picked here, but another booking holds them now". */
export function takenWords(taken: Array<{ night: string; roomId: string; holder: string | null }>, roomNo: (id: string) => string) {
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = (d: string) => `${Number(d.slice(8, 10))} ${MON[Number(d.slice(5, 7)) - 1]}`;
  // One line per room: its nights, and whose.
  const byRoom = new Map<string, { nights: string[]; holder: string | null }>();
  for (const t of taken) {
    const x = byRoom.get(t.roomId) ?? { nights: [], holder: t.holder };
    x.nights.push(t.night);
    byRoom.set(t.roomId, x);
  }
  const parts = [...byRoom].map(([id, x]) => {
    const ns = x.nights.sort();
    const when = ns.length <= 2 ? ns.map(day).join(" and ") : `${day(ns[0])} and ${ns.length - 1} more nights`;
    return `Room ${roomNo(id)} on ${when}${x.holder ? ` (${x.holder})` : ""}`;
  });
  const shown = parts.slice(0, 3).join("; ");
  const more = parts.length > 3 ? `; and ${parts.length - 3} more room${parts.length - 3 === 1 ? "" : "s"}` : "";
  return `${shown}${more} ${parts.length === 1 && taken.length === 1 ? "is" : "are"} picked here, but another booking holds ${taken.length === 1 ? "it" : "them"} now`;
}

function occupantName(o: OccupantLike): string {
  const guest = o.guestName?.trim();
  if (guest && guest !== "Guest") return guest;
  return o.agentName?.trim() || guest || "Guest";
}

/**
 * Full detail for the hover tooltip — everything the backend resolved, so the operator can
 * call the holder without leaving the availability screen.
 */
function occupantDetail(o: OccupantLike): string {
  const lines: string[] = [];
  lines.push(
    o.source === "HOLD"
      ? `Held by ${occupantName(o)}`
      : o.paymentPending
        ? `Held for ${occupantName(o)} — confirmed, advance not fully paid`
        : `Reserved by ${occupantName(o)}`,
  );
  if (o.source !== "HOLD" && o.paymentPending) {
    lines.push("Rooms turn Reserved when the advance is paid in full.");
  }
  if (o.entryReferenceNumber) lines.push(`Booking: ${o.entryReferenceNumber}`);
  if (o.startDate && o.endDate) {
    lines.push(`Stay: ${formatDMY(o.startDate.slice(0, 10)) || o.startDate.slice(0, 10)} → ${formatDMY(o.endDate.slice(0, 10)) || o.endDate.slice(0, 10)}`);
  }
  if (o.guestPhone) lines.push(`Phone: ${o.guestPhone}`);
  if (o.guestEmail) lines.push(`Email: ${o.guestEmail}`);
  if (o.agentName) {
    const kind = o.agentType === "CORPORATE" ? "Corporate" : "Travel agent";
    lines.push(`${kind}: ${o.agentName}${o.agentPhone ? ` (${o.agentPhone})` : ""}`);
  }
  if (o.source === "HOLD") lines.push("Hold — not yet confirmed; may expire and free up.");
  return lines.join("\n");
}

export function RoomStatusTable({
  rows,
  nights,
  perDate,
  selectedIds,
  referenceIds,
  perNightSel,
  maxSelect,
  onToggle,
  onToggleCell,
  onSelectAllNights,
  onBlockedCellOpen,
  onCappedClick,
  disabled,
  dense,
  large,
  showNames,
  nightTotals,
  nightGroups,
}: {
  rows: RoomStatusRow[];
  /** ISO YYYY-MM-DD for every night of the stay (check-in inclusive, check-out exclusive). */
  nights: string[];
  perDate?: PerDateAvailabilityResult[];
  /** The whole-stay base selection — what a row click edits. */
  selectedIds: string[];
  /** The plan a night is judged "different" against — the one most nights share; the base when absent. */
  referenceIds?: string[];
  /** Effective selection per night (override or base) — what the cells show and edit. */
  perNightSel?: Record<string, string[]>;
  maxSelect: number;
  /** Toggle a room for the whole stay. */
  onToggle: (row: RoomStatusRow) => void;
  /** Toggle a room for one night only. */
  onToggleCell?: (row: RoomStatusRow, night: string) => void;
  /** Reports what a "Select all nights" click managed to take, so the parent can say what it
   *  could not — which dates are reserved or held, and by whom. */
  onSelectAllNights?: (row: RoomStatusRow, outcome: SelectAllOutcome) => void;
  /**
   * Double-click on a cell the booking cannot have — held, or blocked. The parent offers the
   * release. Double rather than single because these cells sit inside a row whose single click
   * already means something, and because freeing a room out from under someone should take a
   * deliberate gesture.
   */
  onBlockedCellOpen?: (row: RoomStatusRow, night: string, occupant: OccupantLike | undefined, status: CellStatus) => void;
  /** Fired when a pickable room is clicked while the selection is already full — the parent
   *  explains (toast) instead of the click dying silently. */
  onCappedClick?: () => void;
  disabled?: boolean;
  /** Compact rows so the whole room list fits one screen (used by the expanded view). */
  dense?: boolean;
  /** The full view: larger text, so the pinned columns widen to keep their words whole. */
  large?: boolean;
  /** Print the holder's name in the cell itself rather than only on hover. */
  showNames?: boolean;
  /**
   * What each night comes to for the rooms picked, printed under its date (2026-10-12, operator:
   * "in the table can you show the price that night"). Already-formatted money from the SERVER's
   * bill — the table adds nothing up.
   */
  nightTotals?: Record<string, string>;
  /**
   * Several stays in one table (2026-11-07, operator: "keep the first reserved dates for both stays
   * in one table"): `nights` is every stay's nights in turn, and each group says which are whose —
   * its own label over its columns, its own number of rooms a night, its own plan to compare with,
   * and its own house answer (`rows`), since a room can be free for one stay and not the other.
   */
  nightGroups?: NightGroup[];
}) {
  // night → roomId → who holds it that night. Keeps the whole occupancy context, not just the
  // id, so each cell can name the holder. The engine includes CLAIMED rooms in `perDate`, so
  // this covers rooms that the whole-stay bucket marked unavailable.
  const occupiedByNight = useMemo(() => {
    const m = new Map<string, Map<string, OccupantLike>>();
    for (const pd of perDate ?? []) {
      const inner = new Map<string, OccupantLike>();
      for (const o of pd.occupiedRoomIds) inner.set(o.roomId, o as OccupantLike);
      m.set(pd.date, inner);
    }
    return m;
  }, [perDate]);

  /** Rooms the engine returned a per-date breakdown for — those get per-night truth. */
  const perNightRoomIds = useMemo(() => {
    const s = new Set<string>();
    for (const pd of perDate ?? []) {
      pd.availableRoomIds.forEach((id) => s.add(id));
      pd.deficientRoomIds.forEach((id) => s.add(id));
      pd.occupiedRoomIds.forEach((o) => s.add(o.roomId));
    }
    return s;
  }, [perDate]);

  /** night → its group, where it sits in it, that stay's own rooms and the rooms it has a per-night answer for. */
  const groupOfNight = useMemo(() => {
    const m = new Map<string, { g: NightGroup; at: number; groupNo: number; rowById: Map<string, RoomStatusRow>; truth: Set<string> }>();
    (nightGroups ?? []).forEach((g, groupNo) => {
      const rowById = new Map((g.rows ?? []).map((r) => [r.roomId, r] as const));
      const own = new Set(g.nights);
      const truth = new Set<string>();
      for (const pd of perDate ?? []) {
        if (!own.has(pd.date)) continue;
        pd.availableRoomIds.forEach((id) => truth.add(id));
        pd.deficientRoomIds.forEach((id) => truth.add(id));
        pd.occupiedRoomIds.forEach((o) => truth.add(o.roomId));
      }
      g.nights.forEach((n, at) => m.set(n, { g, at, groupNo, rowById, truth }));
    });
    return m;
  }, [nightGroups, perDate]);
  /** The rooms a night needs — its stay's own number when the table holds several stays. */
  const maxOn = (n: string) => groupOfNight.get(n)?.g.maxSelect ?? maxSelect;
  /** The room as that night's stay's house answer has it. */
  const rowOn = (row: RoomStatusRow, n: string) => groupOfNight.get(n)?.rowById.get(row.roomId) ?? row;
  /** A night that starts another stay's columns — drawn with a line before it. */
  const startsGroup = (n: string) => {
    const x = groupOfNight.get(n);
    return !!x && x.at === 0 && x.groupNo > 0;
  };

  const cellStatus = (row: RoomStatusRow, night: string): { status: CellStatus; label?: string; occ?: OccupantLike } => {
    const occ = occupiedByNight.get(night)?.get(row.roomId);
    if (occ) return { status: occ.source === "HOLD" ? "held" : "reserved", occ };
    // Per-night data is authoritative when the engine computed it for this room — a room can be
    // booked on some nights of the window and free on others. Only fall back to the whole-stay
    // bucket when there's no per-night answer (e.g. BLOCKED rooms, which never enter perDate).
    const g = groupOfNight.get(night);
    const r = g?.rowById.get(row.roomId) ?? row;
    const truth = g ? g.truth : perNightRoomIds;
    if (!truth.has(row.roomId) && r.bucket === "unavailable") return reasonLabel(r.unavailabilityReason);
    if (r.bucket === "deficient") return { status: "deficient" };
    return { status: "vacant" };
  };

  // A room is pickable for the whole stay only when every night is vacant/deficient (deficient
  // stays selectable — the acknowledgement is recorded on seal, same as the old picker).
  const pickable = (row: RoomStatusRow) =>
    nights.length > 0
      ? nights.every((n) => rowOn(row, n).bucket !== "unavailable" && !occupiedByNight.get(n)?.has(row.roomId))
      : row.bucket !== "unavailable";

  // Two header rows stick: the stays' band on top, the dates right under it at its measured height.
  const tableRef = useRef<HTMLTableElement | null>(null);
  const groupRowRef = useRef<HTMLTableRowElement | null>(null);
  const [groupRowH, setGroupRowH] = useState(0);
  useLayoutEffect(() => {
    const el = groupRowRef.current;
    if (!el) {
      setGroupRowH(0);
      return;
    }
    const read = () => setGroupRowH(el.getBoundingClientRect().height);
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [nightGroups]);

  const anyExtBeds = rows.some((r) => r.extBeds != null);
  // Bed setup gets its OWN pinned column (2026-08-13 — it started as a "· Twin" suffix inside
  // the Type cell, but Type is a fixed-width sticky column, so anything longer than
  // "Suite · King" was painted over by the next pinned column and simply invisible).
  const anyBedTypes = rows.some((r) => !!r.bedType);
  // Replaced the old "Booked by" column (2026-08-04, operator ruling). That column named ONE
  // holder per row, but a room is booked night by night — one guest can hold the first week and
  // another the next, so a single row-level name was wrong as often as it was right. The exact
  // per-night attribution was never lost: it lives in the night cells themselves, on hover and
  // in-cell under "Show who holds each room". The column is now the row action instead.
  const showSelectAll = nights.length > 0 && !!onToggleCell;

  /** Effective rooms on one night — the parent supplies override-or-base per night. */
  const nightSel = (n: string): string[] => perNightSel?.[n] ?? selectedIds;
  const setEq = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
  // Any night deviating from the base gets the per-night counts in the header — completion is
  // then per night, and the counter alone can't say which night is short.

  // When names are shown in-cell they replace the status word, so the chip carries the colour
  // and the text carries the identity. `cellText` keeps that decision in one place.
  // A payment-pending reservation is flagged in the text ("· pending") — confirmed booking,
  // advance still short, rooms held-not-reserved until the money completes (tooltip explains).
  const cellText = (status: CellStatus, label: string | undefined, occ: OccupantLike | undefined) => {
    const pending = occ?.source === "RESERVED" && occ.paymentPending;
    if (showNames && occ) return pending ? `${occupantName(occ)} · pending` : occupantName(occ);
    const base = label ?? CELL_LABEL[status];
    return pending ? `${base} · pending` : base;
  };

  // Frozen identity columns. A 20-night stay scrolls horizontally well past the room number, so
  // the leading block stays pinned — otherwise you scroll to night 18 and can no longer tell
  // which room the row belongs to. Widths are fixed here (not measured) so each column's `left`
  // offset is just the sum of the ones before it. Ext. Beds is pinned too when present: it sits
  // between Type and Booked by, and leaving a gap in the middle would let it slide underneath.
  const pinWidths: number[] = large ? [100, 184] : [dense ? 54 : 64, dense ? 92 : 110];
  if (anyBedTypes) pinWidths.push(large ? 76 : dense ? 48 : 58);
  if (anyExtBeds) pinWidths.push(large ? 104 : dense ? 48 : 58);
  if (showSelectAll) pinWidths.push(large ? 120 : dense ? 84 : 96);
  // Column indexes shift with the optional columns — computed once so header and body agree.
  const colBed = anyBedTypes ? 2 : -1;
  const colExt = anyExtBeds ? 2 + (anyBedTypes ? 1 : 0) : -1;
  const colSel = showSelectAll ? 2 + (anyBedTypes ? 1 : 0) + (anyExtBeds ? 1 : 0) : -1;
  const pinLefts = pinWidths.map((_, i) => pinWidths.slice(0, i).reduce((a, b) => a + b, 0));
  const pin = (i: number, extra?: CSSProperties): CSSProperties => ({
    left: pinLefts[i],
    width: pinWidths[i],
    minWidth: pinWidths[i],
    maxWidth: pinWidths[i],
    ...extra,
  });
  const lastPin = pinWidths.length - 1;
  const pinCls = (i: number) => `rst-pin${i === lastPin ? " rst-pin-edge" : ""}`;

  const grouped = !!nightGroups?.length;
  const rowById = new Map(rows.map((r) => [r.roomId, r] as const));
  return (
    <div className={`rst-wrap${dense ? " dense" : ""}${large ? " large" : ""}`}>
      <table className={`rst${grouped ? " grouped" : ""}`} ref={tableRef} style={groupRowH ? ({ "--rst-gh": `${groupRowH}px` } as CSSProperties) : undefined}>
        <thead>
          {grouped ? (
            <tr className="rst-grouprow" ref={groupRowRef}>
              <th className={pinCls(lastPin)} colSpan={pinWidths.length} style={{ left: 0, width: pinLefts[lastPin] + pinWidths[lastPin], minWidth: pinLefts[lastPin] + pinWidths[lastPin] }} />
              {nightGroups!.map((g, i) => (
                <th key={g.key} colSpan={g.nights.length} className={`rst-group${i > 0 ? " rst-gstart" : ""}`}>
                  {/* Kept in view beside the pinned columns while the nights scroll under it. */}
                  <span className="rst-gl" style={{ left: pinLefts[lastPin] + pinWidths[lastPin] + 10 }}>
                    {g.label}
                  </span>
                </th>
              ))}
            </tr>
          ) : null}
          <tr className={grouped ? "rst-daterow" : undefined}>
            <th className={pinCls(0)} style={pin(0)}>
              Room No
            </th>
            <th className={pinCls(1)} style={pin(1)}>
              Type
            </th>
            {anyBedTypes && (
              <th
                className={pinCls(colBed)}
                style={pin(colBed, { textAlign: "center" })}
                title="Current bed setup — King⇄Twin rooms can be rearranged on Arrival"
              >
                Beds
              </th>
            )}
            {anyExtBeds && (
              <th className={pinCls(colExt)} style={pin(colExt, { textAlign: "center" })}>
                Ext. Beds
              </th>
            )}
            {showSelectAll && (
              <th
                className={pinCls(colSel)}
                style={pin(colSel, { textAlign: "center" })}
                title="Take every night this room is free — nights someone else holds are reported, not silently skipped"
              >
                Select all
              </th>
            )}
            {nights.map((n, i) => {
              // A pick on a room another booking now holds is not a room for this night (2026-11-27).
              const lostHere = nightSel(n).filter((id) => {
                const r = rowById.get(id);
                if (!r) return false;
                const s = cellStatus(r, n).status;
                return s !== "vacant" && s !== "deficient";
              });
              const count = nightSel(n).length - lostHere.length;
              const maxSelect = maxOn(n);
              const g = groupOfNight.get(n);
              const differs = !setEq(nightSel(n), g?.g.referenceIds ?? referenceIds ?? selectedIds);
              // The tally under each night is the one figure the operator must not miss: it says
              // whether that night has all its rooms. It is always printed (a night short of rooms
              // on a uniform pick was invisible here), and its colour is its state — red while
              // rooms are still to be picked, green once the night is full (operator, 2026-09-29).
              const full = maxSelect > 0 && count >= maxSelect;
              const left = Math.max(0, maxSelect - count);
              return (
                <th key={n} className={startsGroup(n) ? "rst-gstart" : undefined} style={{ textAlign: "center" }} title={differs ? "This night has its own rooms" : undefined}>
                  {formatDMY(n) || n} <span style={{ fontWeight: 500 }}>({(g?.at ?? i) + 1})</span>
                  {differs && <span style={{ color: "var(--warn)", fontWeight: 700 }}> •</span>}
                  {maxSelect > 0 && (
                    <span
                      className={`rst-nightcount${full ? " done" : " short"}`}
                      title={full ? "every room for this night is picked" : `${left} more room${left === 1 ? "" : "s"} to pick for this night`}
                    >
                      {count}/{maxSelect} picked
                    </span>
                  )}
                  {lostHere.length > 0 && (
                    <span
                      className="rst-nightcount short lost"
                      role="alert"
                      title={`Picked, but another booking holds ${lostHere.length === 1 ? "it" : "them"} now: Room ${lostHere
                        .map((id) => rowById.get(id)?.roomNumber ?? "?")
                        .join(", Room ")} — untick and pick another room`}
                    >
                      {lostHere.length} taken
                    </span>
                  )}
                  {nightTotals?.[n] ? (
                    <span className="rst-nightprice" title="This night, for the rooms picked — incl. service charge and GST, room only">
                      {nightTotals[n]}
                    </span>
                  ) : null}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            // Row state comes from the NIGHTS, never from the base list: once a night carries its
            // own rooms the base applies to nothing, so a base-derived tick would claim a room is
            // in the stay while every one of its cells reads Vacant.
            const nightsWithRoom = nights.filter((n) => nightSel(n).includes(row.roomId)).length;
            const sel = nights.length > 0 ? nightsWithRoom === nights.length : selectedIds.includes(row.roomId);
            const partial = !sel && nightsWithRoom > 0;
            const canPick = pickable(row);
            // A whole-stay pick needs space on EVERY night — the per-night counts are the cap.
            // Single-room mode never hits it: clicking another room SWITCHES to it.
            const atCap =
              !sel &&
              (nights.length > 0
                ? nights.some((n) => maxOn(n) > 1 && !nightSel(n).includes(row.roomId) && nightSel(n).length >= maxOn(n))
                : maxSelect > 1 && selectedIds.length >= maxSelect);
            const rowClickable = canPick && !disabled && !atCap;
            /**
             * Nights this room could still be added to — free on that night, and that night not
             * already carrying its full complement of rooms.
             *
             * The row used to grey out whenever a WHOLE-STAY pick was impossible, which is a
             * much weaker condition: a room booked on two of three nights, or one night short of
             * the cap, went fully dim even though its free cells and "Select all" both still
             * worked. On a three-night stay needing three rooms, taking one room for the stay and
             * another for a single night was enough to make most of the table look finished while
             * two rooms were still needed on the first two nights. A row now only reads as dead
             * when there is genuinely nothing left to do with it.
             */
            const openNights = nights.filter((n) => {
              const s = cellStatus(row, n).status;
              if (s !== "vacant" && s !== "deficient") return false;
              if (nightSel(n).includes(row.roomId)) return false;
              return maxOn(n) <= 1 || nightSel(n).length < maxOn(n);
            }).length;
            const unusable = !sel && openNights === 0;
            /**
             * Sort every night of the stay into what this room can and cannot take. Hoisted to the
             * row because BOTH the "Select all" button and the row click below need it: a room
             * that is free on only some nights can never be picked for the whole stay, so its row
             * click used to fall through every branch and do nothing at all — no selection, no
             * explanation. It now takes the free nights, exactly like the button.
             *
             * Safe to compute once from current props and then loop: assigning a room on one
             * night never changes another night's occupancy or its remaining capacity.
             */
            const picked: string[] = [];
            const alreadyPicked: string[] = [];
            /** Picked on nights another booking now holds — Clear drops these too. */
            const lostPicked: string[] = [];
            const blocked: SelectAllOutcome["blocked"] = [];
            const full: string[] = [];
            for (const n of nights) {
              const { status, occ } = cellStatus(row, n);
              if (status !== "vacant" && status !== "deficient") {
                if (nightSel(n).includes(row.roomId)) lostPicked.push(n);
                blocked.push({ date: n, status, holder: occ ? occupantName(occ) : row.blockedReason ?? undefined });
              } else if (nightSel(n).includes(row.roomId)) {
                alreadyPicked.push(n);
              } else if (maxOn(n) > 1 && nightSel(n).length >= maxOn(n)) {
                full.push(n);
              } else {
                picked.push(n);
              }
            }
            // Once every night it CAN take is taken, the job flips to undoing it — a permanently
            // inert "Select all" would be the only dead control on the row.
            const takenAll = picked.length === 0 && alreadyPicked.length + lostPicked.length > 0;
            const nothingToDo = picked.length === 0 && alreadyPicked.length === 0 && lostPicked.length === 0;
            /** Take (or, when already taken, release) every night this room is free on. */
            const takeFreeNights = () => {
              const nightsToFlip = takenAll ? [...alreadyPicked, ...lostPicked] : picked;
              nightsToFlip.forEach((n) => onToggleCell?.(row, n));
              if (!takenAll) onSelectAllNights?.(row, { picked, alreadyPicked, blocked, full });
            };
            // "capped" = would be pickable for the whole stay, but every night is full — dimmed
            // harder, and clicking explains itself via onCappedClick. "open" = not whole-stay
            // pickable but still has free nights, so it keeps normal weight. "part" tints rows in
            // the selection on SOME nights, so a per-night pick is as visible as a whole-stay one.
            const rowCls =
              (sel
                ? "sel"
                : rowClickable
                  ? "pick"
                  : unusable
                    ? canPick && atCap
                      ? "dis capped"
                      : "dis"
                    : "open") + (partial ? " part" : "");
            const title = !canPick
              ? openNights > 0
                ? `Room ${row.roomNumber} is free on ${openNights} of ${nights.length} nights — click to take those nights, or pick them one by one in their columns`
                : takenAll
                  ? `Room ${row.roomNumber} is in the stay on all ${alreadyPicked.length} night${alreadyPicked.length === 1 ? "" : "s"} it is free — click to remove it`
                  : `Room ${row.roomNumber} — not free for any night of this stay`
              : atCap
                ? openNights > 0
                  ? `Some nights already have their ${maxSelect} rooms — this room can still take ${openNights} of them`
                  : `Every night already has its ${maxSelect} rooms — free one up first`
                : `${sel ? "Unselect" : "Select"} room ${row.roomNumber} for the whole stay — single nights in the columns`;
            return (
              <tr
                key={row.roomId}
                className={rowCls}
                title={title}
                onClick={() => {
                  if (disabled) return;
                  if (rowClickable || sel) onToggle(row);
                  else if (canPick && atCap) onCappedClick?.();
                  // Free on SOME nights only: a whole-stay toggle would claim nights someone else
                  // holds, so the row click takes the free ones and the parent names the rest.
                  else if (onToggleCell && !nothingToDo) takeFreeNights();
                }}
              >
                <td className={`rst-no ${pinCls(0)}`} style={pin(0)}>
                  {sel && <Check style={{ width: 11, height: 11, marginRight: 4, verticalAlign: "-1px" }} />}
                  {row.roomNumber}
                  {partial && (
                    <span
                      style={{ marginLeft: 4, fontSize: 9, fontWeight: 700, color: "var(--warn)" }}
                      title={`In the selection on ${nightsWithRoom} of ${nights.length} nights`}
                    >
                      {nightsWithRoom}/{nights.length}
                    </span>
                  )}
                </td>
                <td className={`rst-type ${pinCls(1)}`} style={pin(1)}>
                  {row.roomTypeName}
                </td>
                {anyBedTypes && (
                  <td
                    className={`rst-beds ${pinCls(colBed)}`}
                    style={pin(colBed)}
                    title="Current bed setup — King⇄Twin rooms can be rearranged on Arrival"
                  >
                    {row.bedType ? row.bedType.charAt(0) + row.bedType.slice(1).toLowerCase() : "—"}
                  </td>
                )}
                {anyExtBeds && (
                  <td className={`rst-beds ${pinCls(colExt)}`} style={pin(colExt)}>
                    {row.extBeds ?? "—"}
                  </td>
                )}
                {showSelectAll && (
                  <td className={`rst-selall ${pinCls(colSel)}`} style={pin(colSel)}>
                    <button
                      type="button"
                      className={`rst-selall-btn${takenAll ? " on" : ""}`}
                      disabled={disabled || nothingToDo}
                      title={
                        nothingToDo
                          ? `Room ${row.roomNumber} is not free on any night of this stay`
                          : takenAll
                            ? `Remove room ${row.roomNumber} from all ${alreadyPicked.length} of its nights`
                            : `Take room ${row.roomNumber} on ${picked.length} free night${picked.length === 1 ? "" : "s"}` +
                              (blocked.length > 0 ? ` — ${blocked.length} night${blocked.length === 1 ? " is" : "s are"} already taken` : "")
                      }
                      onClick={(e) => {
                        // The row behind may toggle the whole stay; this must stay its own action.
                        e.stopPropagation();
                        if (disabled) return;
                        takeFreeNights();
                      }}
                    >
                      {takenAll ? "Clear" : "Select all"}
                    </button>
                    {blocked.length > 0 && !nothingToDo && (
                      <span className="rst-selall-gap" title={blocked.map((b) => `${formatDMY(b.date) || b.date} — ${CELL_LABEL[b.status]}${b.holder ? ` (${b.holder})` : ""}`).join("\n")}>
                        {blocked.length} taken
                      </span>
                    )}
                  </td>
                )}
                {nights.map((n) => {
                  const { status, label, occ } = cellStatus(row, n);
                  const selectable = status === "vacant" || status === "deficient";
                  if (selectable && onToggleCell) {
                    const cellSel = nightSel(n).includes(row.roomId);
                    // Single-room bookings switch on click (parent replaces), so never "full".
                    const nightFull = !cellSel && maxOn(n) > 1 && nightSel(n).length >= maxOn(n);
                    return (
                      <td key={n} className={startsGroup(n) ? "rst-gstart" : undefined} style={{ textAlign: "center" }}>
                        <button
                          type="button"
                          className={`rst-chip ${cellSel ? "sel" : status}`}
                          disabled={disabled || nightFull}
                          title={
                            cellSel
                              ? `Unassign room ${row.roomNumber} on ${formatDMY(n) || n} only — the row unselects the whole stay`
                              : nightFull
                                ? "This night already has its rooms — unassign one on this night first"
                                : `Assign room ${row.roomNumber} on ${formatDMY(n) || n} only — the row selects the whole stay`
                          }
                          onClick={(e) => {
                            // The row behind this cell toggles the whole stay — a night click
                            // must stay a night click.
                            e.stopPropagation();
                            onToggleCell(row, n);
                          }}
                        >
                          {cellSel ? "Selected" : label ?? CELL_LABEL[status]}
                        </button>
                      </td>
                    );
                  }
                  // Picked for this booking, but another booking holds the room that night now
                  // (2026-11-27): said in the cell, and a click drops the pick.
                  if (onToggleCell && nightSel(n).includes(row.roomId)) {
                    const whose = occ ? occupantName(occ) : row.blockedReason ?? "another booking";
                    return (
                      <td key={n} className={startsGroup(n) ? "rst-gstart" : undefined} style={{ textAlign: "center" }}>
                        <button
                          type="button"
                          className="rst-chip lost"
                          disabled={disabled}
                          title={`Picked for this booking, but ${occ ? occupantDetail(occ) : whose} — click to untick it, then pick another room`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleCell(row, n);
                          }}
                        >
                          {showNames && occ ? `Taken · ${occupantName(occ)}` : "Picked · taken"}
                        </button>
                      </td>
                    );
                  }
                  // Held and blocked cells are the ones a GM can do something about, so they
                  // take a double-click. Reserved is deliberately excluded — a confirmed
                  // booking's room is released by cancelling or amending it, not from here.
                  const releasable = status === "held" || status === "blocked";
                  return (
                    <td key={n} className={startsGroup(n) ? "rst-gstart" : undefined} style={{ textAlign: "center" }}>
                      <span
                        className={`rst-chip ${status}${showNames && occ ? " named" : ""}${
                          releasable && onBlockedCellOpen ? " actionable" : ""
                        }`}
                        // The out-of-service reason used to live in the removed "Booked by"
                        // column; it belongs on the cell that is actually blocked.
                        title={
                          releasable && onBlockedCellOpen
                            ? `${occ ? occupantDetail(occ) : row.blockedReason ?? "Out of service"}\n\nDouble-click to release this room`
                            : occ
                              ? occupantDetail(occ)
                              : row.blockedReason ?? undefined
                        }
                        onDoubleClick={
                          releasable && onBlockedCellOpen
                            ? (e) => {
                                e.stopPropagation();
                                onBlockedCellOpen(row, n, occ, status);
                              }
                            : undefined
                        }
                      >
                        {cellText(status, label, occ)}
                      </span>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

