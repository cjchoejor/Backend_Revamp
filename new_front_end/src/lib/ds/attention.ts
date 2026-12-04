/**
 * Today's lists (SS01) — derived on the screen from the bookings read until the backend's Today
 * feed exists (register SS01-P1). SS01 §7: "the screen selects by date and step in memory; that is
 * selection, not arithmetic." Every rule here is a date or a step comparison; no money is worked
 * out, and a row only appears when the booking itself says it needs a person.
 */
import type { ApprovalAct } from "@/lib/api/approvals";
import type { DeskListRow } from "@/lib/api/desk";
import { fmtDateTime, fmtDay, instantYmd, span } from "./format";
import { bookerOfRow, guestNameOf, rowNameOf, rowNamed } from "./status";
import { stepNoOfStage, type StepNo } from "./steps";

export type Band = "overdue" | "soon" | "waiting";

/** What kind of work an item is (2026-10-23) — how the notifications page groups it. */
export type WorkKind = "money" | "arrivals" | "departures" | "holds" | "followups";
export const WORK_KINDS: ReadonlyArray<{ id: WorkKind; title: string }> = [
  { id: "money", title: "Money" },
  { id: "arrivals", title: "Arrivals" },
  { id: "departures", title: "Departures and closing" },
  { id: "holds", title: "Quotes, holds and papers" },
  { id: "followups", title: "Follow-ups" },
];

export type AttentionItem = {
  key: string;
  entryId: string;
  name: string;
  named: boolean;
  /** The grey line: reference · booker. */
  meta: string;
  step: StepNo;
  need: string;
  band: Band;
  work: WorkKind;
  /** What runs out, and when (instant ms) — shown as a countdown / "overdue". */
  deadline?: { label: string; at: number };
  /** How long it has waited (instant ms). */
  since?: number;
  /** A block whose time ended: the FOM's and GM's, drawn apart from the rest (2026-11-05). */
  critical?: boolean;
  /** Waiting for the FOM's answer (2026-11-26): first on the FOM's and GM's bell after a critical row. */
  fomDecides?: boolean;
  /** The act that answers it (Admin › Rules › Who approves): the bell shows it to those who may (2026-12-01). */
  act?: ApprovalAct;
  /** For folding identical work from one source (SS01 §3.2). */
  foldKey: string;
  sourceWord: string;
};

export type Fold = { kind: "fold"; key: string; count: number; need: string; sourceWord: string; band: Band; step: StepNo; entryIds: string[] };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function base(r: DeskListRow): Pick<AttentionItem, "entryId" | "name" | "named" | "meta" | "step" | "sourceWord"> {
  const booker = bookerOfRow(r);
  const name = rowNameOf(r);
  const sourceWord = booker?.kind === "agent" || booker?.kind === "company" ? booker.name : booker?.kind === "ota" ? "OTA" : booker?.kind === "walk-in" ? "Walk-in" : "Direct";
  return {
    entryId: r.id,
    name,
    named: rowNamed(r),
    meta: [r.id, booker && booker.kind !== "direct" ? booker.name : null].filter(Boolean).join(" · "),
    step: stepNoOfStage(r.currentStage),
    sourceWord,
  };
}

function effectiveCheckout(r: DeskListRow): string | null {
  return (r.actualCheckOutDate ?? r.checkOutDate)?.slice(0, 10) ?? null;
}

/**
 * Everything that needs a person now, whatever its date (SS01 §3.2). Ordered: overdue first,
 * then closest to a deadline, then longest waiting.
 */
export function attentionItems(rows: DeskListRow[], now: number, hotelToday: string | null, tz: string, repliesOff?: readonly string[]): AttentionItem[] {
  const out: AttentionItem[] = [];
  if (!hotelToday) return out;
  const tomorrow = nextYmd(hotelToday);
  const push = (r: DeskListRow, it: Omit<AttentionItem, keyof ReturnType<typeof base> | "key" | "foldKey"> & { foldKey?: string }) => {
    const b = base(r);
    out.push({ ...b, ...it, key: `${r.id}:${it.need}`, foldKey: `${it.need}|${b.sourceWord}` });
  };

  for (const r of rows) {
    const step = stepNoOfStage(r.currentStage);
    const ci = r.checkInDate?.slice(0, 10) ?? null;
    const co = effectiveCheckout(r);

    // A block whose time ended holds its rooms until the FOM or GM decides (2026-11-05). First, and
    // whether or not the booking is parked or its arrival has passed, since nothing else lets go of them.
    const ended = r.committedHold;
    if (step === 3 && (r.status === "ACTIVE" || r.status === "PARKED") && ended?.state === "PLACED" && new Date(ended.expiresAt).getTime() <= now) {
      push(r, {
        need: "The block's time ended and the rooms are still held. The FOM or GM talks to the guest",
        band: "overdue",
        work: "holds",
        critical: true,
        deadline: { label: "Block ended", at: new Date(ended.expiresAt).getTime() },
      });
    }

    if (r.status === "PARKED") {
      if (r.parkFollowUpAt && new Date(r.parkFollowUpAt).getTime() <= now) {
        const days = r.parkedAt ? Math.floor((now - new Date(r.parkedAt).getTime()) / DAY) : null;
        push(r, { need: `Follow up · parked${days != null ? ` ${days} day${days === 1 ? "" : "s"}` : ""}`, band: "soon", work: "followups", since: r.parkedAt ? new Date(r.parkedAt).getTime() : undefined });
      }
      continue;
    }
    if (r.status !== "ACTIVE") continue;

    // Money promised mid-stay
    for (const ip of r.interimPaymentRequests) {
      if (!ip.dueBy) continue;
      const at = new Date(ip.dueBy).getTime();
      const what = ip.kind === "EXTENSION" ? "Extension payment" : "Mid-stay payment";
      if (at <= now) push(r, { need: `${what} overdue`, band: "overdue", work: "money", deadline: { label: "Due", at } });
      else if (at - now < DAY) push(r, { need: `${what} due`, band: "soon", work: "money", deadline: { label: "Due", at } });
    }

    // The rest of the bill at check-in (2026-10-29): the desk asked the FOM to let the guest pay
    // later — the FOM, the GM or an admin answers; or the FOM's "during the stay, by …" has come.
    for (const d of r.checkInPaymentDeferrals ?? []) {
      if (d.status === "REQUESTED" && (step === 5 || step === 6)) {
        push(r, { need: "Asks to pay the rest later · the FOM decides", band: "overdue", work: "money", fomDecides: true, act: "CHECKIN_PAY_LATER", since: new Date(d.requestedAt).getTime() });
      } else if (d.status === "APPROVED" && d.payBy === "DURING_STAY" && d.dueBy && step === 7) {
        const at = new Date(d.dueBy).getTime();
        if (at <= now) push(r, { need: "The rest of the bill is overdue", band: "overdue", work: "money", deadline: { label: "Due", at } });
        else if (at - now < DAY) push(r, { need: "The rest of the bill is due", band: "soon", work: "money", deadline: { label: "Due", at } });
      }
    }

    // Waiting for the FOM (2026-11-26): the guest asks to leave owing at Check-out, and a change
    // to the booking prepared at Negotiation. The FOM, the GM or an admin answers either.
    for (const o of r.leaveOwingRequests ?? []) {
      if (step === 8) push(r, { need: "Asks to let the guest leave owing · the FOM decides", band: "overdue", work: "money", fomDecides: true, act: "LEAVE_OWING", since: new Date(o.requestedAt).getTime() });
    }
    for (const c of r.chargeCorrectionRequests ?? []) {
      if (step === 8 || step === 9) push(r, { need: "Asks to correct a charge · the FOM decides", band: "overdue", work: "money", fomDecides: true, act: "CHARGE_CORRECTION", since: new Date(c.requestedAt).getTime() });
    }
    for (const a of r.negotiationAmendmentRequests ?? []) {
      if (step === 2) push(r, { need: "A change waits for the FOM's approval", band: "overdue", work: "holds", fomDecides: true, act: "NEGOTIATION_CHANGE", since: new Date(a.requestedAt).getTime() });
    }
    // A guest who will not give their ID (2026-12-01): the desk asks the GM (or whoever Admin › Rules
    // names) to check them in without it, or to let them leave with it still missing.
    for (const w of r.idWaiverRequests ?? []) {
      if (w.status !== "REQUESTED") continue;
      if (w.kind === "CHECK_IN" && step === 6) push(r, { need: "Asks to check in without ID · the GM decides", band: "overdue", work: "arrivals", fomDecides: true, act: "CHECKIN_WITHOUT_ID", since: new Date(w.requestedAt).getTime() });
      if (w.kind === "CHECK_OUT" && (step === 7 || step === 8)) push(r, { need: "Asks to let the guests leave without ID · the GM decides", band: "overdue", work: "departures", fomDecides: true, act: "CHECKOUT_WITHOUT_ID", since: new Date(w.requestedAt).getTime() });
    }
    // Checked in without ID and the details still missing: check-out waits for them.
    if (r.idsOwed && (step === 7 || step === 8) && !(r.idWaiverRequests ?? []).some((w) => w.kind === "CHECK_OUT" && w.status === "REQUESTED")) {
      push(r, { need: "ID documents still to collect", band: step === 8 ? "overdue" : "soon", work: "departures" });
    }
    for (const x of r.roomRemovalRequests ?? []) {
      const rooms = x.roomNumbers.length === 1 ? `Room ${x.roomNumbers[0]}` : `Rooms ${x.roomNumbers.join(", ")}`;
      if (step === 7) push(r, { need: `Asks to remove ${rooms} · booked by mistake`, band: "overdue", work: "departures", fomDecides: true, act: "ROOM_REMOVE", since: new Date(x.requestedAt).getTime() });
    }

    // An arrival date that has passed before check-in
    if (ci && ci < hotelToday && step >= 3 && step <= 6) {
      push(r, { need: "Arrival date passed — check in, or record what happened", band: "overdue", work: "arrivals", deadline: { label: "Arrival was", at: ymdStart(ci) } });
      continue;
    }

    // The advance still owed on a booking that arrives today or tomorrow
    if (r.reservationPaymentPending && ci && (ci === hotelToday || ci === tomorrow) && step >= 4 && step <= 5) {
      push(r, { need: `Advance not in · arrives ${ci === hotelToday ? "today" : "tomorrow"}`, band: "overdue", work: "money" });
    }

    if (step === 2) {
      const marker = r.speculativeHolds[0]?.expiresAt;
      const q = r.quotations[0];
      if (marker && new Date(marker).getTime() - now < DAY) {
        push(r, { need: "Agent deciding", band: "soon", work: "holds", deadline: { label: "Marker ends", at: new Date(marker).getTime() } });
      } else if (q?.state === "SENT" && q.validUntil && new Date(q.validUntil).getTime() - now < DAY) {
        push(r, { need: "The quote is running out", band: "soon", work: "holds", deadline: { label: "Quote valid", at: new Date(q.validUntil).getTime() } });
      } else if (ci && ci >= hotelToday && now - new Date(r.updatedAt).getTime() > 2 * DAY) {
        // With the quotation's reply off nobody is waiting for an answer; the booking has only sat.
        const need = repliesOff?.includes("QUOTATION") ? "Nothing done for two days" : "No answer recorded";
        push(r, { need, band: "waiting", work: "followups", since: new Date(r.updatedAt).getTime() });
      }
    } else if (step === 1) {
      if (ci && ci >= hotelToday && now - new Date(r.updatedAt).getTime() > 2 * DAY) {
        push(r, { need: "No answer recorded", band: "waiting", work: "followups", since: new Date(r.updatedAt).getTime() });
      }
    } else if (step === 3) {
      // The proforma's own time, as a quote's (2026-11-05).
      const pf = r.folio?.invoices?.[0];
      // Its running clock, not its date: a proforma whose advance is paid no longer runs out.
      const pfClock = r.timers?.find((t) => t.timerType === "PROFORMA_VALIDITY_W43")?.firesAt;
      if (pf?.lapsedAt) {
        push(r, { need: "The proforma ran out. Make it again", band: "overdue", work: "holds", deadline: { label: "Ran out", at: new Date(pf.lapsedAt).getTime() } });
      } else if (pfClock && new Date(pfClock).getTime() - now < DAY) {
        push(r, { need: "The proforma is running out", band: "soon", work: "holds", deadline: { label: "Proforma valid", at: new Date(pfClock).getTime() } });
      }
      const hold = r.committedHold;
      if (hold && hold.state === "PLACED" && new Date(hold.expiresAt).getTime() <= now) {
        // Said above.
      } else if (hold && hold.state === "PLACED" && new Date(hold.expiresAt).getTime() - now < DAY) {
        push(r, { need: "The block is running out", band: "soon", work: "holds", deadline: { label: "Block ends", at: new Date(hold.expiresAt).getTime() } });
      } else if (!hold) {
        push(r, { need: "Not yet blocked", band: "waiting", work: "holds", since: new Date(r.updatedAt).getTime() });
      }
    } else if (step === 4) {
      if (r.reservation && !r.reservation.confirmationVoucherSent) push(r, { need: "Reserved · voucher not sent", band: "soon", work: "holds" });
    } else if (step === 7) {
      // The nights after it are not charged until the stay is extended (2026-12-04, ENT-20261122-0003).
      if (co && co < hotelToday) push(r, { need: "Check-out date passed · the nights after it are not charged — extend the stay or check out", band: "overdue", work: "departures", deadline: { label: "Check-out was", at: ymdStart(co) } });
    } else if (step === 8) {
      push(r, { need: "Settle the bill and close the stay", band: "soon", work: "departures", since: new Date(r.updatedAt).getTime() });
    } else if (step === 9) {
      if (r.folio?.state === "OUTSTANDING") push(r, { need: "Money still owed after the stay", band: "waiting", work: "money", since: new Date(r.updatedAt).getTime() });
      // A no-show waits at Closed for its seal (2026-09-18) — nothing else would bring it back.
      else if (r.folio?.state === "NO_SHOW_CLOSED" && r.status === "ACTIVE") push(r, { need: "A no-show to seal", band: "waiting", work: "departures", since: new Date(r.updatedAt).getTime() });
    }
    void tz;
  }

  const bandRank: Record<Band, number> = { overdue: 0, soon: 1, waiting: 2 };
  return out.sort((a, b) => {
    const d = bandRank[a.band] - bandRank[b.band];
    if (d) return d;
    const ad = a.deadline?.at ?? Number.POSITIVE_INFINITY;
    const bd = b.deadline?.at ?? Number.POSITIVE_INFINITY;
    if (ad !== bd) return ad - bd;
    return (a.since ?? now) - (b.since ?? now);
  });
}

/** Identical work from one source collapses into one row with a count (SS01 §3.2). */
export function foldAttention(items: AttentionItem[], min = 4): Array<AttentionItem | Fold> {
  const groups = new Map<string, AttentionItem[]>();
  for (const it of items) {
    const g = groups.get(it.foldKey) ?? [];
    g.push(it);
    groups.set(it.foldKey, g);
  }
  const out: Array<AttentionItem | Fold> = [];
  const emitted = new Set<string>();
  for (const it of items) {
    const g = groups.get(it.foldKey)!;
    if (g.length >= min) {
      if (emitted.has(it.foldKey)) continue;
      emitted.add(it.foldKey);
      out.push({ kind: "fold", key: it.foldKey, count: g.length, need: it.need, sourceWord: it.sourceWord, band: it.band, step: it.step, entryIds: g.map((x) => x.entryId) });
    } else out.push(it);
  }
  return out;
}

export function isFold(x: AttentionItem | Fold): x is Fold {
  return (x as Fold).kind === "fold";
}

/** "Marker ends · 12 Sep, 5:00 PM" / "overdue 3 days" — what the Waiting column says. */
export type WaitingText = { label: string; value: string; tone: "" | "close" | "overdue"; text: string };
export function waitingText(it: AttentionItem, now: number, tz: string): WaitingText {
  const out = (label: string, value: string, tone: WaitingText["tone"]): WaitingText => ({ label, value, tone, text: [label, value].filter(Boolean).join(" ") });
  if (it.deadline) {
    if (it.deadline.at <= now) return out(it.deadline.label, `overdue ${span(now - it.deadline.at)}`, "overdue");
    return out(it.deadline.label, fmtDateTime(it.deadline.at, tz), it.deadline.at - now < 6 * HOUR ? "close" : "");
  }
  if (it.since) return out("Waiting", span(now - it.since), it.band === "overdue" ? "overdue" : "");
  return out("", "", it.band === "overdue" ? "overdue" : "");
}

/* ---------- the hotel's day ---------- */

export type DayLists = {
  arriving: DeskListRow[];
  leaving: DeskListRow[];
  inHouse: DeskListRow[];
  newInquiries: DeskListRow[];
  parked: DeskListRow[];
  /** Inquiries whose dates passed with no outcome recorded. */
  noOutcome: DeskListRow[];
  /** Open inquiries with no date at all. */
  noDate: DeskListRow[];
};

export function dayLists(rows: DeskListRow[], hotelToday: string | null, tz: string): DayLists {
  const empty: DayLists = { arriving: [], leaving: [], inHouse: [], newInquiries: [], parked: [], noOutcome: [], noDate: [] };
  if (!hotelToday) return empty;
  for (const r of rows) {
    const step = stepNoOfStage(r.currentStage);
    const ci = r.checkInDate?.slice(0, 10) ?? null;
    const co = effectiveCheckout(r);
    if (r.status === "PARKED") {
      empty.parked.push(r);
      continue;
    }
    if (r.status !== "ACTIVE") continue;
    // Arriving today, and a booking due earlier that has not arrived and still holds tonight — late
    // (2026-11-28, operator: a booking due yesterday held its rooms tonight and was on no list).
    if (step >= 4 && step <= 6 && ci && (ci === hotelToday || (ci < hotelToday && !!co && co > hotelToday))) empty.arriving.push(r);
    if (step === 7 || step === 8) {
      empty.inHouse.push(r);
      if (co === hotelToday || (co && co < hotelToday)) empty.leaving.push(r);
    }
    if (step <= 2) {
      if (instantYmd(r.createdAt, tz) === hotelToday) empty.newInquiries.push(r);
      if (!ci) empty.noDate.push(r);
      else if (ci < hotelToday) empty.noOutcome.push(r);
    }
  }
  empty.arriving.sort((a, b) => stepNoOfStage(b.currentStage) - stepNoOfStage(a.currentStage) || (a.checkInDate ?? "").localeCompare(b.checkInDate ?? ""));
  empty.newInquiries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  empty.parked.sort((a, b) => (a.parkFollowUpAt ?? "").localeCompare(b.parkFollowUpAt ?? ""));
  return empty;
}

/** An arrival due before the hotel's today that has not come yet: "due 27 Nov · late". */
export function arrivalLate(r: DeskListRow, hotelToday: string | null): string | null {
  const ci = r.checkInDate?.slice(0, 10) ?? null;
  const step = stepNoOfStage(r.currentStage);
  if (!ci || !hotelToday || ci >= hotelToday || step < 4 || step > 6) return null;
  return ci;
}

/** Nights left for an in-house guest: "leaves today" or "2 nights left". */
export function nightsLeft(r: DeskListRow, hotelToday: string | null): string {
  const co = effectiveCheckout(r);
  if (!co || !hotelToday) return "—";
  if (co <= hotelToday) return "leaves today";
  const n = Math.round((ymdStart(co) - ymdStart(hotelToday)) / DAY);
  return `${n} night${n === 1 ? "" : "s"} left · leaves ${fmtDay(co)}`;
}

function ymdStart(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function nextYmd(ymd: string): string {
  return new Date(ymdStart(ymd) + DAY).toISOString().slice(0, 10);
}

/**
 * An ask for someone's approval is on the bell only of those who may answer it (2026-12-01, operator:
 * "when user is logged in as a front desk and requests for approval it somehow shows a notification
 * dropdown bar like for gm and admin"). The one who asked follows it on the booking and in
 * Notifications › Approvals.
 */
export function forThisPerson<T extends { fomDecides?: boolean; act?: ApprovalAct }>(items: T[], may: (act: ApprovalAct) => boolean): T[] {
  return items.filter((i) => !i.fomDecides || (i.act ? may(i.act) : true));
}
