"use client";

/**
 * The pieces every step canvas is built from (Surface Spec 03 and the 13–14 Sep storyboards):
 * a card with its title line, facts as label → value, the "on record" row a signature is made
 * of, a choice among a few words, a paper as a card, the guest's answer to a paper, "Other ways
 * this booking can go", "Requests", "Papers", and one dialog shape.
 *
 * Markup follows the prototype's own helpers (`card`, `docCard`, `V16.fact`, `V16.seeRow`), so
 * the generated components.css and frame.css style it without anything added per screen.
 */
import { Children, Fragment, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button, Chip, Dialog, Icon, type ButtonProps, type DialogRegister, type IconName } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { ApiError } from "@/lib/api/client";
import { acknowledgeCommunication, listEntryCommunications, type EntryCommunication, type EntryCommunicationType } from "@/lib/api/entries";
import { saveInvoicePdf, getFolioDocuments, openCancellationConfirmationPdf, openConfirmationVoucherPdf, openFolioDocumentPdf, openInvoicePdf, openQuotationPdf, type FolioDocumentKind, getNightsShorten, getPaperRoomTypes, type PaperOf, type PaperRoomTypes, type RoomInvoiceShare } from "@/lib/api/documents";
import {
  CancellationVoucherPreview,
  FolioDocumentPreview,
  PdfPaperPreview,
  RoomInvoiceDraftPreview,
  IssuedInvoicePreview,
  PaperFill,
  ProformaPreview,
  QuotationPreview,
  TripQuotationPreview,
  VoucherPreview,
} from "@/components/desk/workspace/quotation-preview";
import { openTripPaperPdf } from "@/lib/api/trip-papers";
import { openEventPdf } from "@/lib/api/events";
import { readRefusal } from "@/lib/ds/translate";
import { fmtDateTime, fmtStamp } from "@/lib/ds/format";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { useInvoiceRecipient } from "@/hooks/use-invoice-recipient";
import { usePhoneRules } from "@/hooks/use-phone-rules";
import { problemOfPhone } from "@/lib/ds/phone";
import { PhoneField } from "@/components/ds/phone-field";
import { sendQuotation } from "@/lib/api/quotations";
import { dispatchInvoice } from "@/lib/api/reservation-setup";
import type { EntryDetail, InvoiceSummary, QuotationSummary } from "@/types/api";
import { getEntryBedPlan, setEntryBedPlan } from "@/lib/api/rooms";
import { addBookingNote, listBookingNotes } from "@/lib/api/booking-notes";
import type { BedAskSummary, BedPlanCell } from "@/components/desk/workspace/room-compositions-table";
import { Help, HelpHere, useQuietScreen } from "@/components/ds/help";
import { billNo, proformaBaseNo, quoteNo } from "@/lib/ds/papers";

/** How a paper leaves the desk. WhatsApp is a RECORD of a hand-over, not a send. */
const CHANNELS = [
  ["EMAIL", "Email · in the booking's thread"],
  ["WHATSAPP", "WhatsApp"],
] as const;
type Channel = (typeof CHANNELS)[number][0];

/* ------------------------------------------------------------------ the step's mode */

/** Whether the canvas shows the step being worked, or one already passed (read-only). */
export const StepModeContext = createContext<{ past: boolean }>({ past: false });
export const useStepMode = () => useContext(StepModeContext);

/** The canvas frame: the cards stacked, muted when the step is behind the booking. */
export function StepCanvas({ past, children }: { past: boolean; children: ReactNode }) {
  return (
    <StepModeContext.Provider value={{ past }}>
      <div className={`steps-canvas${past ? " past" : ""}`}>{children}</div>
    </StepModeContext.Provider>
  );
}

/** A working control that disappears on a passed step (what was decided still shows). */
export function Live({ children }: { children: ReactNode }) {
  const { past } = useStepMode();
  return past ? null : <>{children}</>;
}

/* ------------------------------------------------------------------ cards */

/**
 * The step as a sequence of things to do (2026-09-25, operator report: "everything is shown at
 * once as soon as the page loads, so the user doesn't know where to start").
 *
 * One list serves both ends: the side panel prints it as the numbered to-do, and each card
 * carries its own number from it. A card whose turn has not come renders as its heading and the
 * one thing it waits for — the rest is out of the way until it can actually be done, which is
 * also why the committed hold no longer sits at the top of Set up asking to be placed before the
 * terms are even disclosed. Nothing becomes unreachable: "Show it anyway" opens a waiting card.
 */
export type FlowItem = { n: number; label: string; met: boolean; card?: string };

/**
 * A pane of a step — its own tab beside "This step" (2026-09-25, operator, for Stay: "this step
 * can have folio and handoffs; night audit, room change, interim payment, extend the stay, bills
 * and statements, early departure can each be different"). `cards` names the flow cards that
 * live in it, so the to-do can open the pane before scrolling to one.
 */
export type StepPane = { key: string; label: string; cards: string[] };

/**
 * How a finished section folds (2026-10-10, the boss's journey mockup: "a section opens when the
 * required things of the previous are input").
 * - `"on-move"` — a finished section folds to its one-line summary once the operator works in
 *   another one (the intake: the guest, then who is asking, then the stay).
 * - `"done"` — every finished section is folded unless it is opened (the booking's Inquiry step,
 *   where the first three were settled when the lead was kept and the house is the work).
 * Only a card that passes a `summary` ever folds. A folded card keeps its contents mounted,
 * hidden, so nothing half-typed is lost; Edit opens it again.
 */
export type FlowFold = "on-move" | "done";

type FlowCtxValue = {
  items: FlowItem[];
  on: boolean;
  fold: FlowFold | null;
  /** A section counts as done only once its Done is pressed — see `StepFlow`'s `confirm`. */
  confirm: boolean;
  confirmed: ReadonlySet<string>;
  /** The section being worked: the one last clicked or typed in, else the first not done. */
  current: string | null;
  active: string | null;
  visited: ReadonlySet<string>;
  opened: ReadonlySet<string>;
  open: (card: string) => void;
  /** Close a section opened with its Edit, back to its one line. */
  close: (card: string) => void;
  /**
   * Fold an opened or finished section and go to the next one still to do. `reveal: false`
   * marks the next one current without scrolling to it — after Take it the bill above stays in
   * view while Wrap up below is where the work has moved.
   */
  done: (card: string, opts?: { reveal?: boolean; next?: string }) => void;
  /** Sections made from another one — see `StepFlow`'s `derived`. */
  derived: Readonly<Record<string, string>>;
  /** Whether a finished section offers a Done — see `StepFlow`'s `doneBar`. */
  doneBar: boolean;
};
const FlowCtx = createContext<FlowCtxValue>({
  items: [],
  on: false,
  fold: null,
  confirm: false,
  confirmed: new Set(),
  current: null,
  active: null,
  visited: new Set(),
  opened: new Set(),
  open: () => {},
  close: () => {},
  done: () => {},
  derived: {},
  doneBar: true,
});

/** The cards of a flow in page order, each once. */
function flowCards(items: FlowItem[]): string[] {
  const out: string[] = [];
  for (const i of items) if (i.card && !out.includes(i.card)) out.push(i.card);
  return out;
}

/**
 * Whether one item counts as done: its value is in, and — when the flow asks for it — the Done of
 * the section it belongs to has been pressed.
 */
function itemDone(i: FlowItem, confirm: boolean, confirmed: ReadonlySet<string>) {
  return i.met && (!confirm || !i.card || confirmed.has(i.card));
}

/**
 * Whether a section is done (2026-10-27, operator: "when I make changes [to the table], should the
 * quotation remove its tick? The same happens for others"): every item of its own is done, AND the
 * section it is made from — `derived`, e.g. the quotation from the table, the rooms from the stay —
 * is done too. A section made from one that has changed and is not saved does not read as done.
 * One reading for the step line and the cards' ticks.
 */
export function flowSectionDone(
  items: ReadonlyArray<{ card?: string; met: boolean }>,
  card: string,
  derived: Readonly<Record<string, string>> = {},
  isDone: (i: { card?: string; met: boolean }) => boolean = (i) => i.met,
  seen: Set<string> = new Set(),
): boolean {
  const own = items.filter((i) => i.card === card);
  if (!own.length || !own.every(isDone)) return false;
  const from = derived[card];
  if (!from || seen.has(from) || !items.some((i) => i.card === from)) return true;
  seen.add(card);
  return flowSectionDone(items, from, derived, isDone, seen);
}

/** The section a derived one is waiting on, when that section is not done. */
export function flowSectionWaitsOn(
  items: ReadonlyArray<{ card?: string; met: boolean }>,
  card: string,
  derived: Readonly<Record<string, string>> = {},
  isDone: (i: { card?: string; met: boolean }) => boolean = (i) => i.met,
): string | null {
  const from = derived[card];
  if (!from || !items.some((i) => i.card === from)) return null;
  return flowSectionDone(items, from, derived, isDone) ? null : from;
}

/**
 * Changes on screen not saved yet, section by section (2026-10-27). A section reports it with
 * `useFlowUnsaved`; the workspace counts such a section as not done (when what is saved would
 * otherwise read as done) and holds the move until it is saved — the Negotiation table's rule,
 * now every section's.
 */
export type UnsavedSection = { card: string; label: string };
const UnsavedCtx = createContext<((card: string, label: string | null) => void) | null>(null);

export function UnsavedReport({ onChange, children }: { onChange: (items: UnsavedSection[]) => void; children: ReactNode }) {
  const map = useRef(new Map<string, string>());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const report = useCallback((card: string, label: string | null) => {
    const had = map.current.get(card) ?? null;
    if (had === label) return;
    if (label) map.current.set(card, label);
    else map.current.delete(card);
    onChangeRef.current([...map.current].map(([c, l]) => ({ card: c, label: l })));
  }, []);
  return <UnsavedCtx.Provider value={report}>{children}</UnsavedCtx.Provider>;
}

export function useFlowUnsaved(card: string, unsaved: boolean, label: string) {
  const report = useContext(UnsavedCtx);
  useEffect(() => {
    report?.(card, unsaved ? label : null);
  }, [report, card, unsaved, label]);
  useEffect(() => () => report?.(card, null), [report, card]);
}

/**
 * The card-bearing items of a step's checklist, numbered in the order they are worked.
 * `bySection` numbers the SECTIONS instead — every item of one card shares its number — so a
 * step laid out as numbered sections (Stage 1, after the boss's journey mockup: 1 the guest …
 * 5 wrap up) reads 1 to 5 on the page and on the list alike.
 */
export function numberFlow(
  items: ReadonlyArray<{ label: string; met: boolean; card?: string }>,
  opts?: { bySection?: boolean },
): FlowItem[] {
  let n = 0;
  const sections = new Map<string, number>();
  return items
    .filter((p) => !!p.card)
    .map((p) => {
      if (!opts?.bySection) return { n: ++n, label: p.label, met: p.met, card: p.card };
      if (!sections.has(p.card!)) sections.set(p.card!, sections.size + 1);
      return { n: sections.get(p.card!)!, label: p.label, met: p.met, card: p.card };
    });
}

const NO_DERIVED: Readonly<Record<string, string>> = {};

export function StepFlow({
  items,
  on,
  fold = null,
  confirm = false,
  derived = NO_DERIVED,
  doneBar = true,
  children,
}: {
  items: FlowItem[];
  on: boolean;
  /**
   * Sections made from another one: `{ quotation: "table" }` — the quotation is the table priced, so
   * it does not read as done while the table has changes not saved (2026-10-27).
   */
  derived?: Readonly<Record<string, string>>;
  /** Whether finished sections fold, and when — see `FlowFold`. Off when omitted. */
  fold?: FlowFold | null;
  /**
   * A section counts as done only once the desk presses its Done, not as soon as its fields are
   * valid (2026-10-27, operator, on the new inquiry: "as soon as I click Yes for On WhatsApp it
   * opens Who is asking and The stay — it should wait for the user to click Done, and because of
   * that the to-do list is getting filled on its own"). The sections after it wait for that Done,
   * the step's line and the card's number tick only then, and a section complete only by its
   * defaults (the stay opens on today, one night, one adult) is not counted as done.
   */
  confirm?: boolean;
  /**
   * Whether a finished section offers a Done. Off at Set up (2026-10-28, operator: "it already has
   * a button named Set the billing model — having to click on Done is just an extra step"): there a
   * section's own act finishes it, and `useFinishWhenDone` folds it and opens the next.
   */
  doneBar?: boolean;
  children: ReactNode;
}) {
  const [active, setActive] = useState<string | null>(null);
  // The sections whose Done the desk has pressed (only read when `confirm` is on).
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(() => new Set());
  // The sections the operator has worked in. In "on-move" mode only these fold: a section that is
  // complete only because of its defaults (the stay opens on today, one night, one adult) is not
  // one the desk has finished, and folding it would hide it before it was ever read.
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  // The section the operator is in stays where it was on screen when one above it folds — the
  // mockup's own rule ("keep the box being worked on where it was").
  const anchor = useRef<{ card: string; top: number } | null>(null);
  const activate = (el: HTMLElement) => {
    const card = el.dataset.flow;
    if (!card) return;
    setVisited((prev) => (prev.has(card) ? prev : new Set(prev).add(card)));
    setActive((cur) => {
      if (cur === card) return cur;
      anchor.current = { card, top: el.getBoundingClientRect().top };
      return card;
    });
  };
  const cardOf = (target: EventTarget | null) =>
    target instanceof Element ? (target.closest("[data-flow]") as HTMLElement | null) : null;
  // A press moves the work to another section only once it is over: folding the section above
  // on pointer-down would slide the button away before the click lands (found driving it).
  const pressed = useRef<HTMLElement | null>(null);
  // Done (or Take it) moves the work on by itself; the press that triggered it must not then
  // put the work back on the section it was pressed in.
  const skipPress = useRef(false);
  const onPointerDown = (e: React.PointerEvent) => {
    pressed.current = cardOf(e.target);
  };
  const onPointerUp = () => {
    const el = pressed.current;
    if (!el) return;
    window.setTimeout(() => {
      if (pressed.current === el) pressed.current = null;
      if (skipPress.current) {
        skipPress.current = false;
        return;
      }
      activate(el);
    }, 0);
  };
  // Keyboard focus (Tab) moves at once; focus that comes with a press waits for the press.
  const onFocus = (e: React.FocusEvent) => {
    if (pressed.current) return;
    const el = cardOf(e.target);
    if (el) activate(el);
  };
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    if (!a || a.card !== active) return;
    const el = document.querySelector<HTMLElement>(`[data-flow="${a.card}"]`);
    if (!el) return;
    const d = el.getBoundingClientRect().top - a.top;
    if (Math.abs(d) > 1) window.scrollBy(0, d);
  }, [active]);

  const cards = flowCards(items);
  const firstOpen = cards.find((c) => items.some((i) => i.card === c && !itemDone(i, confirm, confirmed))) ?? null;
  const current = on ? (active && cards.includes(active) ? active : firstOpen) : null;

  const open = useCallback((card: string) => {
    setOpened((prev) => new Set(prev).add(card));
    setVisited((prev) => new Set(prev).add(card));
    setActive(card);
  }, []);
  const close = useCallback((card: string) => {
    // The press that closed it must not put the work back on the section it was pressed in.
    if (pressed.current) skipPress.current = true;
    setOpened((prev) => {
      const next = new Set(prev);
      next.delete(card);
      return next;
    });
    setActive((cur) => (cur === card ? null : cur));
  }, []);
  const done = useCallback(
    (card: string, opts?: { reveal?: boolean; next?: string }) => {
      if (pressed.current) skipPress.current = true;
      const nowConfirmed = new Set(confirmed).add(card);
      setConfirmed(nowConfirmed);
      setVisited((prev) => new Set(prev).add(card));
      // A named next section is opened even when it reads as done — the stay's Done after a change
      // goes to the house, which is asked again (2026-10-27).
      setOpened((prev) => {
        const next = new Set(prev);
        next.delete(card);
        if (opts?.next) next.add(opts.next);
        return next;
      });
      // On to the next section still to do; if every one is done, simply leave this one folded.
      // A named next section is taken even before it holds anything to do: at Set up, "yes, ask
      // for an advance" goes to the payment plan, which has no item until an amount is asked
      // (2026-10-28) — it becomes the section being worked the moment it has one.
      const after = cards.slice(cards.indexOf(card) + 1);
      const target =
        opts?.next ??
        after.find((c) => items.some((i) => i.card === c && !itemDone(i, confirm, nowConfirmed))) ??
        after[0] ??
        null;
      setActive(target);
      if (target && opts?.reveal !== false) {
        // Wait for the section left behind to fold and the next one to open out before going there:
        // aimed at mid-change, the page landed partway down the next card (2026-10-28, operator:
        // "after recording the guest's reply it moved the page like this … very inconsistent").
        window.requestAnimationFrame(() =>
          window.requestAnimationFrame(() =>
            window.setTimeout(() => {
              const el = document.getElementById(anchorFor(target));
              if (!el) return;
              revealCard(el);
              el.querySelector<HTMLElement>("input.input:not([disabled]):not([readonly]), select.input:not([disabled]), textarea.input:not([readonly])")?.focus({ preventScroll: true });
            }, 150),
          ),
        );
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cards.join("|"), items.map((i) => `${i.card}${i.met ? 1 : 0}`).join("|"), confirm, [...confirmed].join(",")],
  );

  // The list is rebuilt on every render of the workspace; hold one identity per unchanged list so
  // a card only re-renders when its own number or standing moves.
  const key = `${on}|${fold}|${confirm}|${doneBar}|${Object.entries(derived).join(",")}|${[...confirmed].join(",")}|${current}|${active}|${[...opened].join(",")}|${[...visited].join(",")}|${items.map((i) => `${i.n}${i.met ? "1" : "0"}${i.card}`).join("~")}`;
  const value = useMemo<FlowCtxValue>(
    () => ({ items, on, fold: on ? fold : null, confirm, confirmed, current, active, visited, opened, open, close, done, derived, doneBar }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, open, close, done],
  );
  return (
    <FlowCtx.Provider value={value}>
      <div className="flow-scope" onFocusCapture={onFocus} onPointerDownCapture={onPointerDown} onPointerUpCapture={onPointerUp}>
        {children}
      </div>
    </FlowCtx.Provider>
  );
}

/**
 * Where this card sits in the step: its number, whether it is done, and what it still waits for.
 *
 * `flow` only NUMBERS a card — it takes the number the side panel's to-do gives the same key, and
 * a tick once that item is done. Waiting is declared separately with `after`, naming the card
 * this one depends on, because the dependency is a matter of fact and differs step by step: at
 * Set up the rooms cannot be held until the terms and the bill are done, while in-house the desk
 * posts charges, hands over keys and runs the audit in whatever order the day takes. A card waits
 * until everything up to and including the named card's last item is done.
 */
export function useFlowCard(
  card?: string,
  after?: string,
  /** Wait on the named card's own items only, not on everything numbered before it. */
  afterOnly?: boolean,
): { n?: number; met?: boolean; done?: boolean; ticked?: boolean; waitsOn?: string | null; waitsFor?: FlowItem } {
  const { items, on, confirm, confirmed, derived } = useContext(FlowCtx);
  if (!on) return {};
  // A card may hold several items (Check-in's room card: assigned & ready, then the key). It
  // carries the number of the first still open, and ticks only once every one of them is done —
  // ticking on the first alone read as finished with the key still in the drawer.
  const own = card ? items.filter((x) => x.card === card) : [];
  const mine = own.length ? (own.find((x) => !x.met) ?? own[0]) : null;
  const allMet = own.length > 0 && own.every((x) => x.met);
  let waitsFor: FlowItem | undefined;
  if (after) {
    let last = -1;
    items.forEach((x, k) => {
      if (x.card === after) last = k;
    });
    if (last >= 0) waitsFor = items.slice(0, last + 1).find((x) => !itemDone(x, confirm, confirmed) && (!afterOnly || x.card === after));
  }
  // `met`: everything the section asks for is in. `done`: and, where the flow asks for it, its
  // Done has been pressed — what ticks the card and lets the next one open.
  const done = allMet && (!confirm || (!!card && confirmed.has(card)));
  // `ticked`: done, and the section it is made from done too — what the card's tick shows. Folding
  // keeps reading `done`, so a folded section does not open by itself while one above it is edited.
  const isDone = (x: { card?: string; met: boolean }) => itemDone(x as FlowItem, confirm, confirmed);
  const waitsOn = card ? flowSectionWaitsOn(items, card, derived, isDone) : null;
  const ticked = done && !waitsOn;
  return { n: mine?.n, met: mine ? allMet : undefined, done: mine ? done : undefined, ticked: mine ? ticked : undefined, waitsOn, waitsFor };
}

/**
 * The step's sections on the step line as a progress bar and a list (2026-10-28, operator's choice
 * over chips, which ran out of room on steps with many sections and left none for the step's own
 * buttons): one segment per section — green once done, blue for the one being worked — then
 * "N of M done" and the section being worked, which opens the list of every section with where it
 * stands. A section in the list opens it (a finished one unfolds, as Edit does) and `onGo` takes
 * the page there. One line however many sections there are.
 */
export function FlowProgress({ names, onGo }: { names: Record<string, string>; onGo: (card: string) => void }) {
  const ctx = useContext(FlowCtx);
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const place = useCallback(() => {
    const b = btnRef.current?.getBoundingClientRect();
    if (b) setAt({ top: Math.round(b.bottom + 6), left: Math.round(Math.max(8, Math.min(b.left, window.innerWidth - 368))) });
  }, []);
  useEffect(() => {
    if (!open) return;
    place();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.requestAnimationFrame(() =>
      (menuRef.current?.querySelector<HTMLButtonElement>(".fp-item.cur") ?? menuRef.current?.querySelector<HTMLButtonElement>(".fp-item"))?.focus({ preventScroll: true }),
    );
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place]);
  if (!ctx.on) return null;
  const cards = flowCards(ctx.items);
  if (!cards.length) return null;
  const isDone = (i: { card?: string; met: boolean }) => itemDone(i as FlowItem, ctx.confirm, ctx.confirmed);
  const doneOf = (c: string) => flowSectionDone(ctx.items, c, ctx.derived, isDone);
  const doneN = cards.filter(doneOf).length;
  const all = doneN === cards.length;
  const cur = ctx.current && cards.includes(ctx.current) ? ctx.current : null;
  const go = (c: string) => {
    setOpen(false);
    ctx.open(c);
    onGo(c);
  };
  // Where a section stands, in the list's own words.
  const standing = (c: string) => {
    if (doneOf(c)) return "done";
    const own = ctx.items.filter((i) => i.card === c);
    const waitsOn = own.every(isDone) ? flowSectionWaitsOn(ctx.items, c, ctx.derived, isDone) : null;
    if (waitsOn) return `waits for ${names[waitsOn] ?? waitsOn} to be saved`;
    return own.find((i) => !isDone(i))?.label ?? "to do";
  };
  return (
    <div className="flow-progress" aria-label="This step's sections">
      <span className="fp-bar" aria-hidden="true">
        {cards.map((c) => (
          <span key={c} className={`fp-seg${doneOf(c) ? " done" : ""}${c === cur ? " cur" : ""}`} />
        ))}
      </span>
      <span className={`fp-count${all ? " ok-ink" : ""}`}>
        {doneN} of {cards.length} done
      </span>
      <button
        ref={btnRef}
        type="button"
        className={`fp-now${open ? " on" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="fp-now-t" title={cur && !all ? `now: ${names[cur] ?? cur}` : undefined}>
          {all ? (
            "all done"
          ) : cur ? (
            <>
              now: <b>{names[cur] ?? cur}</b>
            </>
          ) : (
            "the sections"
          )}
        </span>
        <Icon name="chev" className="cb-chev" />
      </button>
      {open && at ? (
        <Overlay>
          <div className="cb-menu fp-menu" role="menu" aria-label="This step's sections" ref={menuRef} style={{ top: at.top, left: at.left }}>
            {cards.map((c) => {
              const met = doneOf(c);
              const n = ctx.items.find((x) => x.card === c)?.n;
              return (
                <button
                  key={c}
                  type="button"
                  role="menuitem"
                  className={`fp-item${met ? " done" : ""}${c === cur ? " cur" : ""}`}
                  aria-current={c === cur ? "step" : undefined}
                  onClick={() => go(c)}
                >
                  <span className="fp-n">{met ? <Icon name="check" /> : n}</span>
                  <span className="fp-name">{names[c] ?? c}</span>
                  <span className="fp-state">{c === cur && !met ? `you are here · ${standing(c)}` : standing(c)}</span>
                </button>
              );
            })}
          </div>
        </Overlay>
      ) : null}
    </div>
  );
}

/** The step's flow, for a section that moves the work on by itself (Take it → Wrap up). */
/**
 * A section finished by its own act, with no Done to press (Set up, 2026-10-28): call the returned
 * function once the act has gone through. When the section then reads as done — the booking read
 * again with what the act wrote — it folds and the next section still to do opens, as Done would.
 * A section the act did not finish (a part payment) stays open; the wait is let go after a while.
 */
export function useFinishWhenDone(card: string): (opts?: { next?: string }) => void {
  const flow = useContext(FlowCtx);
  const { done } = useFlowCard(card);
  const [waiting, setWaiting] = useState(false);
  // Where the work goes once this section folds, when the act names it (the advance question).
  const next = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!waiting) return;
    if (done) {
      setWaiting(false);
      flow.done(card, next.current ? { next: next.current } : undefined);
      return;
    }
    const t = window.setTimeout(() => setWaiting(false), 8000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, done]);
  return useCallback(
    (opts?: { next?: string }) => {
      next.current = opts?.next;
      if (flow.on) setWaiting(true);
    },
    [flow.on],
  );
}

/**
 * The section the desk last pressed or typed in, and when — read by `useFinishWhenMet`. The
 * section is noted at the press, not the element: ticking a box redraws it, and the element the
 * press landed on is gone from the page by the time the section reads as done (2026-10-29, the
 * registration tick that never moved on).
 */
let lastInput: { card: string | null; at: number } = { card: null, at: 0 };
let listening = false;
function listenForInput() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  const note = (e: Event) => {
    const el = e.target instanceof Element ? e.target.closest("[data-flow]") : null;
    lastInput = { card: el?.getAttribute("data-flow") ?? null, at: Date.now() };
  };
  window.addEventListener("pointerdown", note, true);
  window.addEventListener("keydown", note, true);
}

/**
 * Whether the desk pressed or typed anywhere in the last `ms` (2026-11-25): the file follows a
 * person's act, never a load or a re-read. Call it once at mount so the listener is on before the act.
 */
export function deskActedWithin(ms: number): boolean {
  listenForInput();
  return lastInput.at > 0 && Date.now() - lastInput.at <= ms;
}

/**
 * A section finished by an act inside it that the step cannot hear from (2026-10-29 — Check-in's
 * guest table, its registration tick, its keys): once the section turns done, it folds and the
 * next section still to do opens, as `useFinishWhenDone` does for an act that calls it. Only when
 * the desk pressed or typed inside this section in the last half minute — a change read from
 * another screen never folds a section or moves the page.
 */
export function useFinishWhenMet(card: string) {
  const flow = useContext(FlowCtx);
  const { done } = useFlowCard(card);
  const was = useRef(done);
  useEffect(() => {
    listenForInput();
  }, []);
  useEffect(() => {
    const before = was.current;
    was.current = done;
    if (before || !done || !flow.on) return;
    if (lastInput.card !== card || Date.now() - lastInput.at > 30_000) return;
    flow.done(card);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);
}

/**
 * A paper made and not gone out, the same amber on every paper (2026-11-05, operator: "show generated
 * and not sent prominently like quotation, do for all papers"). The guest has not got it, which is
 * the thing to see. A tax invoice is issued, the others generated.
 */
export function NotSentChip({ made = "generated" }: { made?: "generated" | "issued" }) {
  return <Chip tone="warning">{made} · not sent</Chip>;
}

export function useStepFlow() {
  const { on, done, open, opened, current } = useContext(FlowCtx);
  // `opened`: the sections opened again with their Edit — a card can show its tools at once then.
  // `current`: the section being worked (2026-11-25 — the apartments open the packages on reaching it).
  return { on, done, open, opened, current };
}

export function anchorFor(card: string) {
  return `card-${card}`;
}

/**
 * Take the operator to a card: scroll it into view and light it for a moment, so the section
 * says it is the one they asked for (2026-09-25 — scrolling alone left them hunting for which
 * box had moved).
 */
export function revealCard(el: HTMLElement) {
  // A tall section is shown from its top (under the sticky head) — centred, its top ran off the
  // screen and only its last buttons showed (2026-10-28). A card marked to land at the top always
  // does (StepCard `revealAtTop`).
  const place = () => {
    const top = el.dataset.reveal === "top" || el.getBoundingClientRect().height > window.innerHeight * 0.55;
    el.scrollIntoView({ behavior: "smooth", block: top ? "start" : "center" });
  };
  place();
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
  window.setTimeout(() => el.classList.remove("flash"), 1900);
  keepPlacedWhileSettling(el, place);
}

/**
 * A card the desk was taken to may still be filling in — the house's answer arriving, a section
 * opening out — and the page could not yet scroll far enough to put it in place. For up to ten seconds
 * it is put back where it was taken whenever it changes size, which finishes the move the desk asked
 * for; the moment the operator scrolls, clicks or types the page is theirs again (the page never
 * moves on its own, 2026-10-27).
 */
function keepPlacedWhileSettling(el: HTMLElement, place: () => void) {
  if (typeof ResizeObserver === "undefined") return;
  let height = el.getBoundingClientRect().height;
  let pending = 0;
  const events = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
  const stop = () => {
    ro.disconnect();
    window.clearTimeout(pending);
    window.clearTimeout(end);
    for (const t of events) window.removeEventListener(t, stop, true);
  };
  const ro = new ResizeObserver(() => {
    const h = el.getBoundingClientRect().height;
    if (Math.abs(h - height) < 4) return;
    height = h;
    window.clearTimeout(pending);
    pending = window.setTimeout(place, 80);
  });
  for (const t of events) window.addEventListener(t, stop, { capture: true, passive: true });
  ro.observe(el);
  const end = window.setTimeout(stop, 10000);
}

/**
 * The side panel's "To do here": the numbered items, each a way to its card, and beneath them
 * the items that have no card on this screen — listed apart, never numbered. One component for
 * the workspace and the intake screen, so the two lists cannot read differently.
 */
export function FlowTodo({
  items,
  also,
  onGo,
}: {
  items: FlowItem[];
  also: ReadonlyArray<{ label: string; met: boolean }>;
  onGo: (card?: string) => void;
}) {
  if (!items.length && !also.length) return null;
  return (
    <div>
      <h4>To do here</h4>
      <div className="todo">
        {items.map((i) => (
          <button key={`${i.n}-${i.card}-${i.label}`} type="button" className={`row-todo${i.met ? " done" : ""}`} onClick={() => onGo(i.card)} title={`Go to ${i.label}`}>
            <span className="n">{i.met ? <Icon name="check" /> : i.n}</span>
            <span className="t">{i.label}</span>
          </button>
        ))}
        {also.length ? (
          <div className="also">
            {also.map((p) => (
              <div key={p.label} className={`row-todo${p.met ? " done" : ""}`} style={{ cursor: "default" }}>
                <span className="n">{p.met ? <Icon name="check" /> : "!"}</span>
                <span className="t">{p.label}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function StepCard({
  title,
  className,
  icon,
  right,
  acts,
  sealed,
  quiet,
  meta,
  status,
  children,
  id,
  style,
  flow,
  flowAfter,
  flowAfterOnly,
  heldFor,
  summary,
  noDoneBar = false,
  doneAction,
  revealAtTop = false,
  keepRight = false,
  restsFolded = false,
}: {
  title?: ReactNode;
  /** A class of its own on the card, such as the price's blue outline. */
  className?: string;
  icon?: IconName;
  right?: ReactNode;
  /** `right` stays on the card's top line while the section is folded to its summary. */
  keepRight?: boolean;
  acts?: ReactNode;
  sealed?: boolean;
  quiet?: boolean;
  /** What the card is for — one grey line under the title, or behind a "?" beside it on a quiet screen. */
  meta?: ReactNode;
  /**
   * A fact or a state about the card — who pays, how many are open, which figure is shown. Unlike
   * `meta` it is a message, so it stays on screen under the title even on a quiet screen.
   */
  status?: ReactNode;
  children?: ReactNode;
  id?: string;
  style?: React.CSSProperties;
  /** This card's place in the step's flow — the same key the to-do list carries. */
  flow?: string;
  /** This card opens once the named card's items are done — the step's real dependencies. */
  flowAfter?: string;
  /**
   * Wait on `flowAfter`'s own items alone. Without it a card waits on everything numbered before
   * it, which is right for Set up's chain and wrong for the house, which needs only the stay —
   * a lead with no number yet can still be searched while the guest is on the line.
   */
  flowAfterOnly?: boolean;
  /**
   * This card waits for something that is not on this screen — the intake's house card waits for
   * the inquiry to be started, which is the gate bar's button. It is drawn as a waiting card that
   * says so, with no "Show it anyway": what it waits for cannot be done from inside it.
   */
  heldFor?: ReactNode;
  /**
   * What this section holds, in one line — the line it folds to once it is done (2026-10-10).
   * A card without one never folds.
   */
  summary?: ReactNode;
  /**
   * The section's own act finishes it, so it draws no Done bar (2026-10-27, operator, on the
   * Negotiation table: "remove the extra Done button and merge it into Save & price it"). The act
   * calls `useStepFlow().done(card, …)` itself.
   */
  noDoneBar?: boolean;
  /**
   * What the section's Done does instead of folding — the intake's stay ends with "Done · Start
   * the inquiry" (2026-10-12, operator: the start button sat at the foot of the page and broke the
   * flow). Shown whenever the section is open; inert, with its reason, until it can be pressed.
   */
  doneAction?: {
    /** Shut because nothing changed: its words are quiet, and Hide closes the section. */
    idle?: boolean;
    label: string;
    onClick: () => void;
    state?: "default" | "inert" | "working";
    title?: string;
    workingLabel?: string;
    /** What the bar says beside the button, in place of "All in" (e.g. a change waiting to be saved). */
    note?: ReactNode;
    /** A button beside Done, before it (e.g. Undo). */
    extra?: ReactNode;
  };
  /**
   * When the work moves to this section it lands with its top just under the sticky head, however
   * short it is at that moment — the house is still asking when the stay's Done goes there, and
   * centred it grew down the page with the stay still showing above it (2026-10-28).
   */
  revealAtTop?: boolean;
  /**
   * There is nothing to do here for now, so the section rests as its one line, with Edit to open it
   * and Hide to close it again (2026-11-05, operator, on a booking asked for no advance: "dont open
   * the payment plan section, but keep it open and closable").
   */
  restsFolded?: boolean;
}) {
  const { n, met, done, ticked, waitsFor } = useFlowCard(flow, flowAfter, flowAfterOnly);
  const ctx = useContext(FlowCtx);
  // In a quiet screen the grey line under the title is an explanation, so it moves behind a "?"
  // beside the title (2026-10-12). A card with no title keeps it where it is.
  const metaInHelp = useQuietScreen() && !!meta && !!title;
  const [anyway, setAnyway] = useState(false);
  const held = !!heldFor;
  const waiting = held || (!!waitsFor && !anyway);
  const isCurrent = !!flow && ctx.on && ctx.current === flow && !waiting;
  const isOpened = !!flow && ctx.opened.has(flow);
  // A finished section folds to its line: in "done" mode unless it is opened or being worked in,
  // in "on-move" mode once the operator is working in another section.
  // A section with nothing inside but its status line never folds (2026-10-30, operator, on a
  // departure handoff that recorded itself: "this had an Edit button, when clicked it didn't do
  // anything") — opening it would show nothing to look at or change, so it simply reads its line.
  const hasBody = Children.toArray(children).length > 0 || !!acts;
  const folded =
    !!flow &&
    !!summary &&
    hasBody &&
    !waiting &&
    !isOpened &&
    ((ctx.on && restsFolded) ||
      (!!done &&
        (ctx.fold === "done"
          ? ctx.active !== flow
          : ctx.fold === "on-move"
            ? !!ctx.active && ctx.active !== flow && ctx.visited.has(flow)
            : false)));
  // A finished, unfolded section offers Done: fold it and go on to the next one.
  const canDone = !!flow && !!summary && !!met && !waiting && !folded && !!ctx.fold && !noDoneBar && ctx.doneBar;
  // Opened with its Edit and no Done to fold it: Hide closes it again.
  // A Done shut because nothing changed leaves Hide to close the section (2026-11-13).
  const doneIdle = !!doneAction?.idle;
  const canHide = isOpened && !!summary && !waiting && (!canDone || doneIdle) && (!!done || restsFolded);
  const body = (
    <>
      {status ? <div className="meta" style={{ marginBottom: 8 }}>{status}</div> : null}
      {meta && !metaInHelp ? <div className="meta" style={{ marginBottom: 8 }}>{meta}</div> : null}
      {children}
      {acts ? (
        <div className="row-acts" style={{ marginTop: 12 }}>
          {acts}
        </div>
      ) : null}
    </>
  );
  return (
    <div
      className={[
        "card",
        className ?? "",
        sealed ? "sealed" : "",
        quiet ? "quiet" : "",
        n ? "flowed" : "",
        ticked ? "flow-done" : "",
        waiting ? "flow-waiting" : "",
        isCurrent ? "flow-current" : "",
        folded ? "flow-folded" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      id={flow ? anchorFor(flow) : id}
      data-flow={flow}
      data-reveal={revealAtTop ? "top" : undefined}
      style={style}
    >
      {title ? (
        <div className="card-top">
          <h4>
            {n ? <span className={`cardno${ticked ? " done" : ""}`}>{ticked ? <Icon name="check" /> : n}</span> : null}
            {icon ? <Icon name={icon} /> : null}
            {title}
            {metaInHelp ? <Help label="About this section">{meta}</Help> : null}
            {isCurrent ? <span className="flow-here">you are here</span> : null}
          </h4>
          {waiting || (folded && !keepRight) ? null : right || canHide ? (
            <div className="row-acts">
              {right}
              {canHide ? (
                <Button kind="quiet" compact onClick={() => ctx.close(flow!)}>
                  Hide
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {folded ? (
        <div className="flow-summary">
          <span className="sum">{summary}</span>
          <Button kind="quiet" compact onClick={() => ctx.open(flow!)}>
            Edit
          </Button>
        </div>
      ) : null}
      {waiting ? (
        <div className="flow-wait">
          {held ? (
            <span className="meta">after · {heldFor}</span>
          ) : (
            <>
              <span className="meta">
                {waitsFor!.met ? (
                  // Its fields are in; what it waits for is the Done of that section.
                  <>
                    waits for Done on section <b>{waitsFor!.n}</b>
                  </>
                ) : (
                  <>
                    after <b>{waitsFor!.n}</b> · {waitsFor!.label}
                  </>
                )}
              </span>
              <Button kind="quiet" compact onClick={() => setAnyway(true)}>
                Show it anyway
              </Button>
            </>
          )}
        </div>
      ) : summary ? (
        // A card that can fold keeps its contents in one box, mounted and hidden while folded,
        // so a half-typed field survives the fold. (Only these: other cards keep their children
        // directly under the card, where `.card > .tool` and friends expect them.)
        <div className="flow-body" hidden={folded}>
          {body}
          {doneAction ? (
            <div className={`flow-closebar${doneAction.state === "inert" ? "" : " ready"}`}>
              {doneAction.state === "inert" && doneAction.title ? (
                <span className={`meta${doneAction.idle ? "" : " warn-ink"}`} style={{ alignSelf: "center", marginRight: 10 }}>
                  {doneAction.title}
                </span>
              ) : doneAction.note ? (
                <span className="flow-ready" role="status">
                  {doneAction.note}
                </span>
              ) : doneAction.state !== "inert" ? (
                <span className="flow-ready ok-ink" role="status">
                  <Icon name="check" /> All in
                </span>
              ) : null}
              {doneAction.extra}
              <Button className="go" state={doneAction.state ?? "default"} title={doneAction.title} workingLabel={doneAction.workingLabel} onClick={doneAction.onClick}>
                {doneAction.label}
              </Button>
            </div>
          ) : canDone ? (
            // Everything the section asks for is in, so Done is the next press: it says so, in
            // green, and the button is the filled one (2026-10-27, operator: "the Done button
            // should look more prominent so the user knows where to click").
            <div className="flow-closebar ready">
              <span className="flow-ready ok-ink" role="status">
                <Icon name="check" /> All in — press Done to go on
              </span>
              <Button className="go" onClick={() => ctx.done(flow!)}>Done</Button>
            </div>
          ) : null}
        </div>
      ) : (
        body
      )}
    </div>
  );
}

/** Label → value pairs, the prototype's `dl.pv`. */
export function Facts({ children, wide, style }: { children: ReactNode; wide?: boolean; style?: React.CSSProperties }) {
  return (
    <dl className={`pv${wide ? " wide" : ""}`} style={wide ? { gridTemplateColumns: "150px 1fr", ...style } : style}>
      {children}
    </dl>
  );
}

export function Fact({ k, children, meta }: { k: ReactNode; children?: ReactNode; meta?: ReactNode }) {
  const empty = children === null || children === undefined || children === "" || children === false;
  return (
    <>
      <dt>{k}</dt>
      <dd>
        {empty ? <span className="dash">—</span> : children}
        {meta ? <span className="meta"> · {meta}</span> : null}
      </dd>
    </>
  );
}

/** A single value with its note underneath — the prototype's `V16.fact` (party boxes). */
export function FactBox({ k, v, meta }: { k: ReactNode; v: ReactNode; meta?: ReactNode }) {
  return (
    <div className="fact">
      <span className="k">{k}</span>
      <span className="v">
        {v}
        {meta ? (
          <span className="meta" style={{ display: "block", marginLeft: 0 }}>
            {meta}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** The chip a fact carries once it is on record. */
export function OnRecord({ word = "on record" }: { word?: string }) {
  return (
    <Chip tone="success" icon="check">
      {word}
    </Chip>
  );
}

export type FactState = "on" | "missing" | "word" | "waiting" | "system";

/**
 * One line of a signature (Reserve, Check-in): what the fact is, its value with who recorded it,
 * and either "on record" or the one control that puts it on record (R1, C2).
 */
export function FactLine({
  label,
  value,
  who,
  state,
  action,
}: {
  label: ReactNode;
  value: ReactNode;
  who?: ReactNode;
  state: FactState;
  action?: ReactNode;
}) {
  return (
    <div className={`fact line ${state}`}>
      <span className="k">{label}</span>
      <span className="v">
        {value}
        {who ? <span className="who">{who}</span> : null}
      </span>
      <span className="r">
        {action ??
          (state === "on" || state === "system" ? (
            <OnRecord />
          ) : state === "word" ? (
            <Chip tone="warning">your word</Chip>
          ) : state === "waiting" ? (
            <Chip tone="quiet" icon="clock">
              waiting
            </Chip>
          ) : (
            <Chip tone="warning">not yet</Chip>
          ))}
      </span>
    </div>
  );
}

/** A choice among a few words — the prototype's `.filters` row of compact buttons. */
export function Choice<T extends string>({
  options,
  value,
  onChange,
  disabled,
}: {
  options: ReadonlyArray<readonly [T, string]>;
  value: T | null | undefined;
  onChange?: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="filters choice">
      {options.map(([v, label]) => (
        <Button
          key={v}
          kind={v === value ? "secondary" : "quiet"}
          compact
          aria-pressed={v === value}
          state={disabled && v !== value ? "inert" : "default"}
          onClick={onChange && !disabled ? () => onChange(v) : undefined}
        >
          {label}
        </Button>
      ))}
    </div>
  );
}

/** An action and what it sets off, on one line: "Park… → a reason and a follow-up date". */
/**
 * Scroll to another card of the SAME step and flash it (2026-10-06).
 *
 * The workspace's own `goToCard` can also open a pane, which only it knows about; this is the
 * narrow form a canvas needs to point at a sibling card ("send the proforma first" → the
 * proforma). Returns false when the card is not on screen, so the caller can stay quiet rather
 * than offering a button that would do nothing.
 */
export function goToStepCard(card: string): boolean {
  const el = typeof document === "undefined" ? null : document.getElementById(anchorFor(card));
  if (!el) return false;
  revealCard(el);
  return true;
}

/**
 * One act, with its explanation underneath (2026-10-06, operator: "can these be made into proper
 * buttons ... it looks like the words in the button are not fully shown").
 *
 * `SeeRow` puts the caption beside the control, which reads as a sentence with a box at the start
 * and ran off the card when the note was long. Here the button is the row's subject and the
 * caption sits under it, free to wrap.
 *
 * **A held act says what would release it, and offers to take you there.** `heldBy` is the reason
 * in the operator's words; `goTo` names the card that fixes it, so the person presses a button
 * instead of reading an instruction and hunting for the place to carry it out.
 */
export function ActionRow({
  label,
  caption,
  onClick,
  state,
  kind = "quiet",
  heldBy,
  goTo,
  goToLabel,
  className,
}: {
  label: string;
  caption: ReactNode;
  onClick?: () => void;
  state?: ButtonProps["state"];
  kind?: ButtonProps["kind"];
  /** Why the act cannot be done yet — shown under the button, in words. */
  heldBy?: string | null;
  /** The card on this step that would release it. */
  goTo?: string;
  goToLabel?: string;
  /** Extra classes for the button — "go big" when it is the next thing to do. */
  className?: string;
}) {
  const held = !!heldBy;
  const quiet = useQuietScreen();
  // A folded section opens before it is gone to (2026-10-28 — Set up folds its finished sections,
  // and a proforma generated but not sent folds while the money still waits on sending it).
  const flow = useStepFlow();
  const goThere = (card: string) => {
    if (flow.on) flow.open(card);
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => goToStepCard(card)));
  };
  const button = (
    <Button
      kind={kind}
      state={state ?? (onClick ? "default" : "inert")}
      onClick={onClick}
      title={heldBy ?? undefined}
      className={[quiet && (kind === "quiet" || kind === "secondary") ? "act" : "", className ?? ""].filter(Boolean).join(" ") || undefined}
    >
      {label}
    </Button>
  );
  return (
    <div className={`actrow${quiet ? " plain" : ""}`}>
      {quiet ? (
        <span className="actline">
          {button}
          <Help label={`About ${actName(label)}`}>{caption}</Help>
        </span>
      ) : (
        <>
          {button}
          <span className="cap">{caption}</span>
        </>
      )}
      {held ? (
        <span className="held">
          <span className="why">{heldBy}</span>
          {goTo ? (
            <Button kind="quiet" compact onClick={() => goThere(goTo)}>
              {goToLabel ?? "Take me there"}
            </Button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

export function SeeRow({
  label,
  note,
  onClick,
  state,
  reason,
  kind = "quiet",
  notYet,
}: {
  label: string;
  note: ReactNode;
  onClick?: () => void;
  state?: ButtonProps["state"];
  reason?: string;
  kind?: ButtonProps["kind"];
  /** The act is not possible yet at all — its reason belongs with the explanation behind the "?". */
  notYet?: boolean;
}) {
  const quiet = useQuietScreen();
  if (quiet) {
    const shut = state === "inert" || !onClick;
    // A not-possible-yet reason goes behind the "?" with the explanation. Any other reason is the
    // booking's own state, a message, so it stays on screen.
    const soon = !!reason && !!notYet;
    return (
      <div className="seerow plain">
        <Button
          kind={kind}
          state={state ?? (onClick ? "default" : "inert")}
          onClick={onClick}
          title={reason}
          className={kind === "quiet" || kind === "secondary" ? "act" : kind === "danger" ? "act-danger" : undefined}
        >
          {label}
        </Button>
        <Help label={`About ${actName(label)}`}>
          <p>{sentence(note)}</p>
          {shut && soon ? <p className="why">{reason}</p> : null}
        </Help>
        {shut && reason && !soon ? <span className="why">{reason}</span> : null}
      </div>
    );
  }
  return (
    <div className="seerow">
      <Button kind={kind} compact state={state ?? (onClick ? "default" : "inert")} onClick={onClick} title={reason}>
        {label}
      </Button>
      <span className="meta">→ {note}</span>
      {reason && (state === "inert" || !onClick) ? <span className="meta warn-ink">· {reason}</span> : null}
    </div>
  );
}

/** One act on an action tile — its name and one short line of state, never an explanation. */
export type ActTile = {
  key: string;
  label: string;
  /** The state under the name: "Nu 6,031.41 still owed", "nothing owed". */
  sub?: ReactNode;
  tone?: "danger" | "warning" | "success";
  primary?: boolean;
  /** A tile that toggles something open below it, while it is open. */
  pressed?: boolean;
  icon?: IconName;
  onClick?: () => void;
  /** Why it can't be used here — shown in place of `sub`, and the tile is drawn shut. */
  reason?: string;
};

/**
 * Acts as tiles (2026-10-26, operator on the Closed step's stacked buttons, each with a "?":
 * "make it better, UIappeal"). A grid of bordered tiles of one size, clickable at rest, each with
 * its state on a second line; one that can't be used is dashed and says why in amber.
 */
export function ActTiles({ items, label }: { items: ReadonlyArray<ActTile | null | false | undefined>; label?: string }) {
  const list = items.filter((t): t is ActTile => !!t);
  if (!list.length) return null;
  return (
    <div className="act-tiles" role="group" aria-label={label}>
      {list.map((t) => {
        const shut = !t.onClick;
        return (
          <button
            key={t.key}
            type="button"
            className={["act-tile", t.primary && !shut ? "primary" : "", shut ? "shut" : "", t.pressed ? "on" : ""].filter(Boolean).join(" ")}
            aria-disabled={shut || undefined}
            aria-pressed={t.pressed === undefined ? undefined : t.pressed}
            onClick={shut ? undefined : t.onClick}
          >
            <span className="at-label">
              {t.icon ? <Icon name={t.icon} /> : null}
              {t.label}
            </span>
            {shut && t.reason ? (
              <span className="at-sub">{t.reason}</span>
            ) : t.sub ? (
              <span className={`at-sub${t.tone ? ` ${t.tone}` : ""}`}>{t.sub}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** "Park…" → "Park" — the name a "?" is about. */
function actName(label: string): string {
  return label.replace(/[…:.]+$/, "").trim();
}

/** A note written to follow "→" reads as a sentence on its own: capital first, full stop last. */
function sentence(note: ReactNode): ReactNode {
  if (typeof note !== "string" || !note) return note;
  const t = note.charAt(0).toUpperCase() + note.slice(1);
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

/**
 * Where the step's OTHER ways go (2026-09-25, operator: "the things that don't have to be done
 * shouldn't sit in This step — give them a tab of their own").
 *
 * The workspace hands this a place to render into, so cancelling, parking and re-entering live
 * behind their own tab while the step itself only shows what has to be done. The actions stay
 * where they were written — each canvas keeps its own dialogs and state; only where they appear
 * moves. With no slot (a past step, or a canvas rendered on its own) the card renders in place,
 * exactly as before.
 */
const OtherWaysSlotCtx = createContext<HTMLElement | null>(null);

/** Render a card into the step's "other ways" pane when there is one, else in place. */
function beside(card: ReactNode, slot: HTMLElement | null) {
  return slot ? createPortal(card, slot) : card;
}

export function OtherWaysSlot({ node, children }: { node: HTMLElement | null; children: ReactNode }) {
  return <OtherWaysSlotCtx.Provider value={node}>{children}</OtherWaysSlotCtx.Provider>;
}

export function OtherWays({ children }: { children: ReactNode }) {
  const { past } = useStepMode();
  const slot = useContext(OtherWaysSlotCtx);
  const kids = (Array.isArray(children) ? children : [children]).filter(Boolean);
  if (past || kids.length === 0) return null;
  return beside(
    <StepCard title="Other ways this booking can go" quiet>
      <div className="stack sm" style={{ display: "grid", gap: 4 }}>
        {kids}
      </div>
    </StepCard>,
    slot,
  );
}

/**
 * The step's other ways as sub-tabs (2026-10-12, operator: "in the other ways ... the buttons look
 * like they were not fit in properly — make sub tabs inside; below them show what the button shows
 * when clicked"). Each way is a tab, and its panel IS what its button used to open — the reason
 * field and the act itself, not a button that opens a dialog. Every panel stays mounted, so a
 * half-typed reason survives a look at another tab. The open tab lives in the address
 * (`?way=`), so This step can send the operator straight to one (`useOpenOtherWay`).
 */
export type OtherWayTab = {
  key: string;
  label: string;
  content: ReactNode;
  /** false: no button of its own in the bar — it opens from elsewhere (the step line's "Change booking"). */
  inBar?: boolean;
  /** A wide pop-up — for a table, such as Set up's rooms (2026-10-28). */
  wide?: boolean;
};

/**
 * "Also possible here" as the fixed bar at the foot of the page (2026-10-27, the operator's stage
 * template, Stage 1 first): the step's other ways become buttons in the bar, and the one pressed
 * opens its form in a panel that rises above it. The workspace hands the two places to render
 * into; with none, Other ways stays a tab beside This step.
 */
type AlsoBarSlots = {
  buttons: HTMLElement | null;
  panel: HTMLElement | null;
  /** The right-hand end of the step's line, where "Change booking" sits (2026-10-27). */
  stage?: HTMLElement | null;
};
const AlsoBarCtx = createContext<AlsoBarSlots | null>(null);

export function AlsoBar({ buttons, panel, stage = null, children }: AlsoBarSlots & { children: ReactNode }) {
  const value = useMemo(() => ({ buttons, panel, stage }), [buttons, panel, stage]);
  return <AlsoBarCtx.Provider value={value}>{children}</AlsoBarCtx.Provider>;
}

/** What a step puts at the right-hand end of its line — nothing where the layout has no such place. */
export function StageActs({ children }: { children: ReactNode }) {
  const bar = useContext(AlsoBarCtx);
  return bar?.stage ? createPortal(children, bar.stage) : null;
}

/**
 * A step's own view in the page (2026-10-28, operator: "it should just show in the current page like
 * how we had in the rooms tab in our previous UI") — Set up's rooms, opened from Change booking's
 * "Move a room". The view lives in the address (`?pane=`); the place on the page is kept, so the way
 * back returns to it.
 */
let paneReturnY: number | null = null;
export function useStepPane() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const go = (key: string | null) => {
    const p = new URLSearchParams(params.toString());
    p.delete("also");
    p.delete("way");
    if (key) p.set("pane", key);
    else p.delete("pane");
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
  return {
    open: (key: string) => {
      paneReturnY = window.scrollY;
      go(key);
      window.requestAnimationFrame(() => window.scrollTo({ top: 0 }));
    },
    close: () => {
      const y = paneReturnY;
      paneReturnY = null;
      go(null);
      if (y == null) return;
      // The sections come back with the next render; try until the page is drawn tall enough.
      let tries = 0;
      const attempt = () => {
        window.scrollTo({ top: y });
        if (Math.abs(window.scrollY - y) > 2 && tries++ < 20) window.setTimeout(attempt, 50);
      };
      window.setTimeout(attempt, 30);
    },
  };
}

/** Open one of the bar's ways in its pop-up — from anywhere on the step (the step line's menu). */
export function useOpenAlsoWay() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  return (key: string) => {
    const p = new URLSearchParams(params.toString());
    p.set("way", key);
    p.set("also", "1");
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
}

export type ChangeBookingItem = {
  key: string;
  label: string;
  /** What it does, in a line under its name. */
  note: string;
  onSelect?: () => void;
  /** Why it cannot be done now — the item is shown shut, with this said. */
  reason?: string;
  danger?: boolean;
  /**
   * Something owed on this item, said in a red count beside its name — "2 owed today", "1 open" —
   * with the item and its line drawn in red (2026-10-31, operator: "inside also it needs to be
   * prominent"). The menu's button carries the same number (`badge`).
   */
  due?: string;
};

/**
 * "Change booking" (2026-10-27, operator: "merge it into a new button named Change booking … on the
 * right side here; the guest said no is actually cancel booking, which changes the booking, so
 * clicking Change booking can show these two options together"). One button at the end of the step's
 * line opening a short menu — each choice with what it does under its name. The menu is drawn at the
 * desk's root so the sticky head never clips it; Escape, a press outside or a choice closes it.
 */
export function ChangeBookingMenu({
  items,
  label = "Change booking",
  badge = 0,
  badgeTitle,
}: {
  items: ChangeBookingItem[];
  label?: string;
  /** Something owed in the menu, in red on its button (2026-10-29 — the keys owed today). */
  badge?: number;
  badgeTitle?: string;
}) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const btnRef = useRef<HTMLSpanElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const place = useCallback(() => {
    const b = btnRef.current?.getBoundingClientRect();
    if (b) setAt({ top: Math.round(b.bottom + 6), right: Math.round(window.innerWidth - b.right) });
  }, []);
  useEffect(() => {
    if (!open) return;
    place();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus({ preventScroll: true }));
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place]);
  if (items.length === 0) return null;
  return (
    <>
      <span ref={btnRef} className="cb-btn">
        <Button
          kind="secondary"
          aria-haspopup="menu"
          aria-expanded={open}
          className={[open ? "on" : "", badge ? "stage-due" : ""].filter(Boolean).join(" ") || undefined}
          title={badge ? badgeTitle : undefined}
          onClick={() => setOpen((v) => !v)}
        >
          {label}
          {badge ? (
            <span className="due-n" aria-label={badgeTitle ?? `${badge} to do`}>
              {badge}
            </span>
          ) : null}
          <Icon name="chev" className="cb-chev" />
        </Button>
      </span>
      {open && at ? (
        <Overlay>
          <div className="cb-menu" role="menu" aria-label={label} ref={menuRef} style={{ top: at.top, right: at.right }}>
            {items.map((it) => {
              const shut = !!it.reason || !it.onSelect;
              return (
                <button
                  key={it.key}
                  type="button"
                  role="menuitem"
                  className={`cb-item${it.danger ? " danger" : ""}${it.due ? " due" : ""}`}
                  data-item={it.key}
                  disabled={shut}
                  onClick={() => {
                    setOpen(false);
                    it.onSelect?.();
                  }}
                >
                  <span className="cb-head">
                    <span className="cb-label">{it.label}</span>
                    {it.due ? <span className="cb-due">{it.due}</span> : null}
                  </span>
                  <span className="cb-note">{it.note}</span>
                  {it.reason ? <span className="cb-why">{it.reason}</span> : null}
                </button>
              );
            })}
          </div>
        </Overlay>
      ) : null}
    </>
  );
}

const CloseAlsoWayCtx = createContext<() => void>(() => undefined);
/** Closes the way's pop-up, for a way whose act leaves the booking open (2026-11-09). */
export function useCloseAlsoWay() {
  return useContext(CloseAlsoWayCtx);
}

function AlsoBarWays({ live, slots }: { live: OtherWayTab[]; slots: AlsoBarSlots }) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  // Open when a bar button was pressed (`also`), or a button on This step sent the desk to a way
  // (`view=other`, `useOpenOtherWay`).
  const wantOpen = params.get("also") === "1" || params.get("view") === "other";
  const want = params.get("way");
  // A way named in the address that this step does not have opens nothing (2026-10-28): a way left
  // there from another step — Set up's "Change the dates, rooms or guests" sending the booking back
  // to Inquiry — opened Inquiry's first way, Park, by itself.
  const urlOpen = wantOpen ? (want ? (live.find((t) => t.key === want)?.key ?? null) : (live[0]?.key ?? null)) : null;
  // A press opens or closes the pop-up at once; the address follows. Read from the address alone, a
  // quick press could land before the address had caught up and be undone by it (found driving it).
  const [pressed, setPressed] = useState<{ key: string | null } | null>(null);
  const paramsKey = params.toString();
  useEffect(() => setPressed(null), [paramsKey]);
  const open = pressed ? pressed.key : urlOpen;
  const go = (key: string | null) => {
    setPressed({ key });
    const p = new URLSearchParams(params.toString());
    if (key) {
      p.set("way", key);
      p.set("also", "1");
    } else {
      p.delete("also");
      if (p.get("view") === "other") p.delete("view");
    }
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") go(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // While the pop-up is open the page behind holds still (the page's gutter is reserved, so nothing
  // shifts sideways), and the keyboard starts inside it.
  const panelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const html = document.documentElement;
    const before = html.style.overflow;
    html.style.overflow = "hidden";
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      html.style.overflow = before;
    };
  }, [open]);
  const current = live.find((t) => t.key === open) ?? null;
  return (
    <>
      {slots.buttons
        ? createPortal(
            <>
              {live
                .filter((t) => t.inBar !== false)
                .map((t) => (
                  <Button key={t.key} kind="secondary" className={open === t.key ? "on" : undefined} data-way={t.key} aria-pressed={open === t.key} onClick={() => go(open === t.key ? null : t.key)}>
                    {t.label}
                  </Button>
                ))}
            </>,
            slots.buttons,
          )
        : null}
      {/* The way pressed opens in the middle of the screen over a dimmed, blurred page (2026-10-27,
          operator: "when clicked on the buttons in the bottom bar, show it as a pop-up in the middle of
          the screen blurring the background"). It is drawn at the desk's root, outside the step,
          and every way stays mounted, so a half-typed reason survives closing it. Close, Escape or a
          press outside closes it. */}
      <Overlay>
        <div
          className="also-scrim"
          hidden={!current}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) go(null);
          }}
        >
          <div className={`also-panel${current?.wide ? " wide" : ""}`} role="dialog" aria-modal="true" aria-label={current?.label} tabIndex={-1} ref={panelRef}>
            <div className="also-panel-head">
              <h3>{current?.label}</h3>
              <Button kind="quiet" compact onClick={() => go(null)}>
                Close
              </Button>
            </div>
            {live.map((t) => (
              <div key={t.key} hidden={t.key !== open}>
                <CloseAlsoWayCtx.Provider value={() => go(null)}>{t.content}</CloseAlsoWayCtx.Provider>
              </div>
            ))}
          </div>
        </div>
      </Overlay>
    </>
  );
}

export function OtherWaysTabs({ tabs }: { tabs: ReadonlyArray<OtherWayTab | null | false | undefined> }) {
  const { past } = useStepMode();
  const slot = useContext(OtherWaysSlotCtx);
  const bar = useContext(AlsoBarCtx);
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const live = tabs.filter((t): t is OtherWayTab => !!t);
  if (past || live.length === 0) return null;
  if (bar) return <AlsoBarWays live={live} slots={bar} />;
  const want = params.get("way");
  const current = live.find((t) => t.key === want) ?? live[0];
  const pick = (key: string) => {
    const p = new URLSearchParams(params.toString());
    p.set("way", key);
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
  return beside(
    <StepCard title="Other ways this booking can go" quiet>
      <div className="subtabs" role="tablist" aria-label="Other ways">
        {live.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            className="subtab"
            aria-selected={t.key === current.key}
            onClick={() => pick(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {live.map((t) => (
        <div key={t.key} role="tabpanel" className="subtab-panel" hidden={t.key !== current.key}>
          {t.content}
        </div>
      ))}
    </StepCard>,
    slot,
  );
}

/**
 * Sub-tabs inside a tab (2026-10-12, operator: "charges and payments, guest requests, notes and
 * documents can be made into sub tabs"). The open one lives in the address (`?sub=`), and every
 * panel stays mounted, so a half-typed field survives a look at another sub-tab. A tab with
 * nothing in it is left out by the caller.
 */
export type SubTab = { key: string; label: ReactNode; content: ReactNode };

export function SubTabs({
  tabs,
  label,
  param = "sub",
  value,
  onPick,
}: {
  tabs: ReadonlyArray<SubTab | null | false | undefined>;
  label: string;
  param?: string;
  /** Held by the caller instead of the address (the new inquiry, which has no booking to come back to). */
  value?: string;
  onPick?: (key: string) => void;
}) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const live = tabs.filter((t): t is SubTab => !!t);
  if (live.length === 0) return null;
  const want = value ?? params.get(param);
  const current = live.find((t) => t.key === want) ?? live[0];
  const pick = (key: string) => {
    if (onPick) return onPick(key);
    const p = new URLSearchParams(params.toString());
    p.set(param, key);
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
  return (
    <>
      <div className="subtabs" role="tablist" aria-label={label}>
        {live.map((t) => (
          <button key={t.key} type="button" role="tab" className="subtab" aria-selected={t.key === current.key} onClick={() => pick(t.key)}>
            {t.label}
          </button>
        ))}
      </div>
      {live.map((t) => (
        <div key={t.key} role="tabpanel" className="subtab-panel" hidden={t.key !== current.key}>
          {t.content}
        </div>
      ))}
    </>
  );
}

/** Open the step's Other ways tab on one of its ways — from a button on This step. */
export function useOpenOtherWay() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  return (key: string) => {
    const p = new URLSearchParams(params.toString());
    p.set("view", "other");
    p.set("way", key);
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
    // The old layout's Other ways is a tab at the top of the step. In the stage layout it opens in
    // the fixed bar, so the page stays where it is (2026-10-27 — the page never moves on its own).
    if (typeof window !== "undefined" && !document.querySelector(".ws-top"))
      window.requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  };
}

/**
 * Open a tab of the booking file (the stage layout's right-hand side) — and a sub-tab inside it —
 * without moving the page (2026-10-27, operator: "when rooms are picked … automatically switch
 * to Charges & payments, on the sub-tab The price"). Nothing happens when it is already open.
 */
export function useOpenFileTab() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  return (view: string, sub?: string) => {
    if (params.get("view") === view && (!sub || params.get("sub") === sub)) return;
    const p = new URLSearchParams(params.toString());
    p.set("view", view);
    if (sub) p.set("sub", sub);
    p.delete("lens");
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
}

/**
 * A dialog laid out in a way's panel (2026-10-17, operator: the Negotiation sub-tabs "for other
 * tabs as well, all stages"). Inside it, `DsDialog`, `ReasonDialog` and `WideDialog` draw in place
 * — their fields, their consequence line and their act — with no window, no "Not now" and no
 * Escape. So each way keeps the one form it always had, and the tab and the window cannot say
 * the same act two ways. `render(done)` draws it open; `done` (the dialog's own close) clears it
 * for the next use.
 */
const InlineWayCtx = createContext(false);

export function useInlineWay() {
  return useContext(InlineWayCtx);
}

export function InlineWay({ render }: { render: (done: () => void) => ReactNode }) {
  const [round, setRound] = useState(0);
  return (
    <InlineWayCtx.Provider value>
      <div key={round} className="way-panel">
        {render(() => setRound((n) => n + 1))}
      </div>
    </InlineWayCtx.Provider>
  );
}

/** A dialog's "Not now" — nothing to leave when the form sits in its own tab. */
export function NotNow({ onClick, busy, label = "Not now" }: { onClick: () => void; busy?: boolean; label?: string }) {
  const inline = useInlineWay();
  if (inline) return null;
  return (
    <Button kind="quiet" state={busy ? "inert" : "default"} onClick={onClick}>
      {label}
    </Button>
  );
}

/** A way that cannot be taken here: why, said as a message, and the act shown shut. */
export function ShutWay({ act, why, help }: { act: string; why: ReactNode; help?: ReactNode }) {
  return (
    <div className="way-form">
      <p className="sm warn-ink" style={{ margin: 0, fontWeight: 600 }}>
        {why}
      </p>
      <div className="row-acts" style={{ alignItems: "center" }}>
        <Button kind="quiet" className="act" state="inert">
          {act}
        </Button>
        {help ? <Help label={`About ${actName(act)}`}>{help}</Help> : null}
      </div>
    </div>
  );
}

/** Park, as a way of its own — the same form on every step that offers it. */
export function parkTab(parkNow: ((reason: string) => void) | undefined, busy?: boolean): OtherWayTab | null {
  if (!parkNow) return null;
  return {
    key: "park",
    label: "Park",
    content: (
      <ReasonForm
        label="Park"
        fieldLabel="Reason"
        placeholder="waiting on the guest to confirm the dates"
        busy={busy}
        onConfirm={parkNow}
        help={
          <>
            <p>Pauses the booking where it is. It keeps its place and nothing is cancelled or released.</p>
            <p>Its clock stops until it is resumed. A booking parked for too long lapses on its own.</p>
          </>
        }
      />
    ),
  };
}

/** The guest said no (2026-10-01) — Inquiry and Negotiation only; from Set up it is a cancellation. */
export function declineTab(
  declineNow: ((reason: string) => void) | undefined,
  busy?: boolean,
  /** Negotiation names it Cancel booking and opens it from Change booking (2026-10-27). */
  opts?: { label?: string; act?: string; inBar?: boolean },
): OtherWayTab | null {
  if (!declineNow) return null;
  return {
    key: "decline",
    label: opts?.label ?? "The guest said no",
    inBar: opts?.inBar,
    content: (
      <ReasonForm
        danger
        label={opts?.act ?? "Turn the booking down"}
        fieldLabel="What did they say?"
        placeholder="too expensive · booked elsewhere · dates changed"
        busy={busy}
        onConfirm={declineNow}
        help={
          <>
            <p>Ends the booking and records what the guest said. It cannot be undone.</p>
            <p>The marked rooms go back on sale, any offer out is withdrawn and every clock stops. Nothing is charged.</p>
          </>
        }
      />
    ),
  };
}

/**
 * A reason and the act it commits, inline (2026-10-12) — what a reason dialog shows, set out on
 * the page instead: the field, the button, and the explanation behind a "?". The button waits for
 * the reason.
 */
export function ReasonForm({
  label,
  fieldLabel,
  placeholder,
  help,
  onConfirm,
  busy,
  danger,
}: {
  label: string;
  fieldLabel: string;
  placeholder?: string;
  help?: ReactNode;
  onConfirm: (reason: string) => void;
  busy?: boolean;
  danger?: boolean;
}) {
  const [reason, setReason] = useState("");
  const ready = reason.trim().length > 0;
  return (
    <div className="way-form">
      <div className="field">
        <label>{fieldLabel}</label>
        <textarea
          className="input"
          style={{ height: 72, paddingTop: 8 }}
          value={reason}
          placeholder={placeholder}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>
      <div className="row-acts" style={{ alignItems: "center", marginTop: 10 }}>
        <Button
          kind={danger ? "danger" : "primary"}
          state={busy ? "working" : ready ? "default" : "inert"}
          title={ready ? undefined : "Type the reason first"}
          onClick={() => onConfirm(reason.trim())}
        >
          {label}
        </Button>
        {help ? <Help label={`About ${label}`}>{help}</Help> : null}
      </div>
    </div>
  );
}

/** A paper as a card: its name and version, when it was generated, what it says, and its acts. */
export function DocCard({
  name,
  meta,
  lines,
  right,
  acts,
  sealed,
  children,
}: {
  name: ReactNode;
  meta?: ReactNode;
  lines?: ReactNode[];
  right?: ReactNode;
  acts?: ReactNode;
  sealed?: boolean;
  children?: ReactNode;
}) {
  return (
    <StepCard title={name} icon="file" right={right} sealed={sealed} acts={acts}>
      {meta ? <div className="meta">{meta}</div> : null}
      {lines?.length ? (
        <div className="sm" style={{ marginTop: 8, display: "grid", gap: 3 }}>
          {lines.map((l, i) => (
            <span key={i}>{l}</span>
          ))}
        </div>
      ) : null}
      {children}
    </StepCard>
  );
}

/** An old working tool placed inside a native card — re-dressed by legacy-bridge.css. */
/**
 * The booking's bed plan, ready for the composition table's Bed column (2026-10-06).
 *
 * One hook so Negotiation and the rooms table at Arrival / Check-in / Stay cannot describe the
 * same fact differently. A choice is recorded for the stay; from Arrival it also makes the room
 * up that way, and the server says which happened — the toast reads accordingly.
 */
export function useBedPlan(entryId: string, version?: string | number | null) {
  const { session } = useSession();
  const qc = useQueryClient();
  // Read again whenever the booking changes (2026-10-29, operator: after a room change the new room
  // showed no bed setup). The rooms are the booking's, and a room change, a change of the stay or a
  // quiet move gives it other rooms — the list cached under the booking alone kept the old ones.
  const key = ["bed-plan", entryId, version ?? null] as const;
  const q = useQuery({
    queryKey: key,
    queryFn: () => getEntryBedPlan(session!, entryId),
    enabled: !!session,
  });
  const m = useMutation({
    mutationFn: (v: { roomId: string; bedType: string | null }) => setEntryBedPlan(session!, entryId, v.roomId, v.bedType),
    onSuccess: (out, v) => {
      qc.setQueryData(key, out);
      void qc.invalidateQueries({ queryKey: ["rooms-catalog"] });
      const row = out.rooms.find((r) => r.roomId === v.roomId);
      const word = row?.bedType ? BED_WORDS[row.bedType] ?? row.bedType : "its usual setup";
      toast.success(
        out.applied
          ? `Room ${row?.roomNumber ?? ""} made up as ${word}`.trim()
          : `Room ${row?.roomNumber ?? ""} is to be made up as ${word} — recorded for this stay`.trim(),
      );
      if (out.appliedNote) toast.warning(`The room itself did not follow: ${out.appliedNote}`);
    },
    onError: (e) => toastRefusal(e, "The bed setup could not be changed"),
  });
  const byRoom = useMemo(() => {
    const out: Record<string, BedPlanCell> = {};
    for (const r of q.data?.rooms ?? []) {
      out[r.roomId] = {
        bedType: r.bedType,
        source: r.source,
        usual: r.usual,
        allowed: r.allowed,
        roomNow: r.roomNow,
        appliesNow: r.appliesNow,
      };
    }
    return out;
  }, [q.data]);
  /** The guest's ask against the plan, as the server counted it — null when nothing was asked. */
  const ask: BedAskSummary | null = q.data?.tally?.length
    ? {
        lines: q.data.tally,
        met: q.data.askMet,
        nightsVary: q.data.nightsVary,
        satisfiable: q.data.askSatisfiable,
        message: q.data.message,
      }
    : null;
  return {
    byRoom,
    ask,
    message: q.data?.message ?? null,
    set: (roomId: string, bedType: string | null) => m.mutate({ roomId, bedType }),
  };
}

const BED_WORDS: Record<string, string> = { KING: "King", QUEEN: "Queen", TWIN: "Twin", SINGLE: "Single" };

export function Tool({ children, inert }: { children: ReactNode; inert?: boolean }) {
  const { past } = useStepMode();
  const off = inert ?? past;
  return <div className="desk-root tool">{off ? <div inert>{children}</div> : children}</div>;
}

/** A plain notice in the prototype's inert box. */
export function Notice({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="notice inert">
      <span className="sm">{children}</span>
      {note ? <span className="control-note" style={{ display: "block" }}>{note}</span> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ dialogs */

/**
 * A scrim is rendered at the desk's root, not where its component sits (2026-09-29, operator: the
 * sticky house card sat over an open dialog). The workspace is a size container, which makes it
 * the containing block and a stacking context for anything `position: fixed` inside it — so a
 * dialog opened from the rail lived inside the sticky rail's own stacking context and painted
 * beneath every sticky part that came later on the page. Outside the workspace the scrim covers
 * the real window and sits above all of it.
 */
export function Overlay({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setHost(document.querySelector<HTMLElement>("[data-ds-overlays]") ?? document.body);
  }, []);
  return host ? createPortal(children, host) : null;
}

/**
 * A pop-up over the work column only (2026-10-28, operator: "a pop up which blurs the screen on the
 * left and not the right side, show the page there"). The booking file on the right stays clear and
 * live — a room picked by hand opens its bill there — while the page on the left is dimmed and
 * blurred and holds still. Close, Escape or a press on the blurred page closes it; a dialog opened
 * from inside it stands above it and takes Escape first.
 */
export function WorkPopup({
  open,
  title,
  onClose,
  acts,
  keepMounted = false,
  children,
}: {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  acts?: ReactNode;
  /** Keep what is inside alive while closed (2026-10-29 — Stay's night audit reports to the move from there). */
  keepMounted?: boolean;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(".scrim.open")) return;
      closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    const html = document.documentElement;
    const before = html.style.overflow;
    html.style.overflow = "hidden";
    panelRef.current?.focus({ preventScroll: true });
    return () => {
      window.removeEventListener("keydown", onKey);
      html.style.overflow = before;
    };
  }, [open]);
  if (!open && !keepMounted) return null;
  return (
    <Overlay>
      <div className="work-scrim" hidden={!open} onMouseDown={(e) => e.target === e.currentTarget && closeRef.current()}>
        <div className="work-panel" role="dialog" aria-modal="true" aria-label={typeof title === "string" ? title : undefined} tabIndex={-1} ref={panelRef}>
          <div className="work-panel-head">
            <h3>{title}</h3>
            <span className="work-panel-acts">
              {acts}
              <Button kind="quiet" compact icon="x" onClick={() => closeRef.current()}>
                Close
              </Button>
            </span>
          </div>
          {children}
        </div>
      </div>
    </Overlay>
  );
}

export function DsDialog({
  open,
  onClose,
  register = "commit",
  title,
  caseLines,
  children,
  footer,
  width,
  busy,
  help,
  closeX = false,
  beside,
}: {
  open: boolean;
  onClose: () => void;
  /** An X at the top right — for a pop-up whose acts offer no plain way out (2026-11-03). */
  closeX?: boolean;
  register?: DialogRegister;
  title: ReactNode;
  caseLines?: ReactNode[];
  children?: ReactNode;
  footer: ReactNode;
  width?: number;
  busy?: boolean;
  /** What the dialog is for, behind a "?" beside its title. Its consequences stay in the body. */
  help?: ReactNode;
  /** A panel at the right of the screen, with the dialog in the room left of it: `SendPaperPanel`. */
  beside?: ReactNode;
}) {
  const inline = useInlineWay();
  const shownTitle = help ? (
    <>
      {title}
      <Help label="About this">{help}</Help>
    </>
  ) : (
    title
  );
  useEffect(() => {
    if (!open || inline) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Only the pop-up closes: a full-screen table behind it listens further up, on the window.
      e.stopPropagation();
      if (!busy) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, busy, onClose, inline]);
  if (!open) return null;
  if (inline) return <WayBody register={register} title={shownTitle} caseLines={caseLines} footer={footer}>{children}</WayBody>;
  const holder = (
    <div style={width ? { width, maxWidth: "100%" } : undefined} className="dialog-holder">
      <Dialog register={register} title={shownTitle} caseLines={caseLines} footer={footer} onClose={closeX && !busy ? onClose : undefined}>
        {children}
      </Dialog>
    </div>
  );
  const pressOutside = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget && !busy) onClose();
  };
  return (
    <Overlay>
      {beside ? (
        <div className="scrim open with-paper" onMouseDown={pressOutside}>
          <div className="send-left" onMouseDown={pressOutside}>
            {holder}
          </div>
          {beside}
        </div>
      ) : (
        <div className="scrim open" onMouseDown={pressOutside}>
          {holder}
        </div>
      )}
    </Overlay>
  );
}

/** A dialog's body set out in a way's panel: its heading, its facts, its fields and its act. */
export function WayBody({
  register,
  title,
  caseLines,
  footer,
  children,
}: {
  register: DialogRegister;
  title: ReactNode;
  caseLines?: ReactNode[];
  footer: ReactNode;
  children?: ReactNode;
}) {
  const facts = caseLines ?? [];
  return (
    <div className={`way-form way-${register}`}>
      <div className="way-title">{title}</div>
      {facts.length ? (
        <div className="meta">
          {facts.map((l, i) => (
            <Fragment key={i}>
              {i ? " · " : null}
              {l}
            </Fragment>
          ))}
        </div>
      ) : null}
      {children}
      <div className="row-acts way-acts">{footer}</div>
    </div>
  );
}

/** A reason is asked for, and the act waits until one is written. */
export function ReasonDialog({
  open,
  onClose,
  title,
  caseLines,
  lead,
  confirmLabel,
  onConfirm,
  busy,
  danger,
  placeholder,
  children,
  extraValid = true,
  extraReason,
  reasonLabel = "Reason",
  minLength = 1,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  caseLines?: ReactNode[];
  lead?: ReactNode;
  confirmLabel: string;
  onConfirm: (reason: string) => void;
  busy?: boolean;
  danger?: boolean;
  placeholder?: string;
  children?: ReactNode;
  extraValid?: boolean;
  /** What is missing when `extraValid` is false — said on the locked button instead of the reason. */
  extraReason?: string;
  reasonLabel?: string;
  minLength?: number;
}) {
  const [reason, setReason] = useState("");
  const inline = useInlineWay();
  useEffect(() => {
    if (open) setReason("");
  }, [open]);
  const ok = reason.trim().length >= minLength && extraValid;
  return (
    <DsDialog
      open={open}
      onClose={onClose}
      register={danger ? "danger" : "commit"}
      title={title}
      caseLines={caseLines}
      busy={busy}
      footer={
        <>
          <NotNow onClick={onClose} busy={busy} />
          <Button
            kind={danger ? "danger" : "primary"}
            solid={danger}
            state={busy ? "working" : ok ? "default" : "inert"}
            workingLabel="Working…"
            title={ok ? undefined : reason.trim().length < minLength ? "write the reason first" : extraReason ?? "fill in the rest first"}
            onClick={() => onConfirm(reason.trim())}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {lead ? <p className="sm">{lead}</p> : null}
      {children}
      <div className="field">
        <label>{reasonLabel}</label>
        <textarea
          className="input"
          rows={inline ? 3 : 2}
          value={reason}
          maxLength={500}
          placeholder={placeholder}
          onChange={(e) => setReason(e.target.value)}
          autoFocus={!inline}
        />
      </div>
    </DsDialog>
  );
}

/* ------------------------------------------------------------------ papers */

export type PaperRef =
  | { kind: "quotation"; id: string; frozen?: boolean; label: string }
  | { kind: "trip"; id: string; label: string; tripKind?: "QUOTATION" | "PROFORMA" | "VOUCHER" }
  | { kind: "invoice"; id: string; frozen?: boolean; label: string; notice?: string; issued?: boolean; invoiceType?: string }
  | { kind: "voucher"; reservationId: string; label: string }
  | { kind: "cancellation"; entryId: string; label: string }
  | { kind: "folio"; entryId: string; doc: FolioDocumentKind; label: string; refreshKey: string }
  /** A room's own tax invoice before it is issued (2026-12-03) — beside its issue box only. */
  | { kind: "room-invoice"; entryId: string; roomId: string; share: RoomInvoiceShare; billTo: string; label: string; refreshKey: string }
  /** An event's quotation and its kitchen's order (2026-12-10), read from their PDFs. */
  | { kind: "event-quotation"; id: string; label: string }
  | { kind: "event-order"; entryId: string; version: number; label: string };

/**
 * How the nights are written on a paper (2026-10-30, operator — a choice like "without prices"):
 * shortened, three or more nights in a row as the first and the last ("10–19 Mar"), or every night
 * named. Choice buttons, so the choice is seen.
 */
export function NightsChoice({
  each,
  onChange,
  of,
  label = "Nights",
}: {
  each: boolean;
  onChange: (each: boolean) => void;
  /** The paper — to say so when shortening changes nothing on it (a stay of one or two nights). */
  of?: PaperOf | null;
  label?: string;
}) {
  const { session } = useSession();
  const key = of ? JSON.stringify(of) : null;
  const q = useQuery({
    queryKey: ["nights-shorten", key],
    queryFn: () => getNightsShorten(session!, of!),
    enabled: !!session && !!of,
    staleTime: 30_000,
  });
  // A paper whose nights read the same either way says so, rather than offering a choice that
  // changes nothing (2026-10-30, operator: "why do I not see any difference").
  const same = q.data?.differs === false;
  useEffect(() => {
    if (same && each) onChange(false);
  }, [same, each, onChange]);
  return (
    <div className="pf-item">
      <span className="pf-k">
        {label}
        <Help label="About the nights">
          Shortened writes three or more nights in a row as the first and the last night — 10–19 Mar. Every night names each one — 10,
          11, 12 Mar. The figures are the same either way.
        </Help>
      </span>
      {same ? (
        <span className="pf-same" title="No room on this paper has three nights in a row, so shortening changes nothing">
          the same either way — no 3 nights in a row
        </span>
      ) : (
      <Choice
        options={[
          ["SHORT", "Shortened"],
          ["EACH", "Every night"],
        ]}
        value={each ? "EACH" : "SHORT"}
        onChange={(v) => onChange(v === "EACH")}
      />
      )}
    </div>
  );
}

/** With prices, or the copy without them — the quotation's two faces (2026-10-06), as choice buttons. */
export function PricesChoice({ hidden, onChange, label = "Prices" }: { hidden: boolean; onChange: (hidden: boolean) => void; label?: string }) {
  return (
    <div className="pf-item">
      <span className="pf-k">
        {label}
        <Help label="About prices">
          Without prices the guest gets the rooms, the nights and the meal plans — no rates, no taxes, no total. The record keeps the
          priced quotation either way.
        </Help>
      </span>
      <Choice
        options={[
          ["WITH", "With prices"],
          ["WITHOUT", "Without prices"],
        ]}
        value={hidden ? "WITHOUT" : "WITH"}
        onChange={(v) => onChange(v === "WITHOUT")}
      />
    </div>
  );
}

/**
 * How a booking's papers name their rooms (2026-11-13, operator): an agency's or a company's go
 * without room types — "Room 1 · 2 adults" with the package in front — because the rooms are given
 * on arrival from those free that day. `GET /papers/room-types`: the default, and whether this
 * person may send them WITH the types (the admin console's setting and the roles it names).
 */
export function usePaperRoomTypes(of: PaperOf | null): PaperRoomTypes | null {
  const { session } = useSession();
  const key = of ? JSON.stringify(of) : null;
  const q = useQuery({
    queryKey: ["paper-room-types", key],
    queryFn: () => getPaperRoomTypes(session!, of!),
    enabled: !!session && !!of,
    staleTime: 30_000,
  });
  return q.data ?? null;
}

/** Which paper a preview or a send names its rooms for — the quotation, a proforma in force, the voucher, a trip's paper. */
export function roomTypesOf(paper: PaperRef | null): PaperOf | null {
  if (!paper) return null;
  if (paper.kind === "quotation") return paper.frozen ? null : { quotationId: paper.id };
  if (paper.kind === "trip") return { tripPaperId: paper.id };
  if (paper.kind === "invoice") return (paper.invoiceType ?? "PROFORMA") === "PROFORMA" && !paper.frozen && !paper.issued ? { invoiceId: paper.id } : null;
  if (paper.kind === "voucher") return { reservationId: paper.reservationId };
  return null;
}

/**
 * A send box's room types (2026-11-13): on an agency's or a company's booking the paper goes without
 * them; with them only when the admin console allows it for this person, and then only when chosen.
 */
export function useSendRoomTypes(of: PaperOf | null) {
  const info = usePaperRoomTypes(of);
  const [shown, setShown] = useState(false);
  const key = of ? JSON.stringify(of) : "";
  useEffect(() => setShown(false), [key]);
  const applies = !!info?.hiddenByDefault;
  const on = applies && !!info?.mayShow && shown;
  return {
    info,
    shown: on,
    setShown,
    /** For the paper beside the box. */
    face: applies ? ((on ? "shown" : "hidden") as "shown" | "hidden") : undefined,
    /** For the send's body. */
    body: applies ? { showRoomTypes: on } : {},
    /** For the toast. */
    words: applies ? (on ? " · with room types" : " · without room types") : "",
  };
}

/**
 * The room types on a paper, as a choice (2026-11-13). Only on a booking through an agency or a
 * company. In the preview both are open — Shown is for the desk to read. Beside a send, Shown is
 * offered only when the admin console allows it for this person; otherwise a line says it goes without.
 */
export function RoomTypesChoice({
  info,
  shown,
  onChange,
  forSend = false,
}: {
  info: PaperRoomTypes | null;
  shown: boolean;
  onChange: (shown: boolean) => void;
  forSend?: boolean;
}) {
  if (!info?.hiddenByDefault) return null;
  const party = info.party ?? "the agency";
  return (
    <div className="pf-item">
      <span className="pf-k">
        Room types
        <Help label="About room types">
          Papers to {party} say how many rooms and who sleeps in each (Room 1, Room 2) with the package each is priced on, never the room
          type: the rooms are given on arrival from those free that day. A room given by number keeps its number. The figures are the
          same either way.{info.mayShow ? "" : ` ${info.why ?? ""}`}
        </Help>
      </span>
      {forSend && !info.mayShow ? (
        <span className="pf-same" title={info.why ?? undefined}>
          not shown
        </span>
      ) : (
        <Choice
          options={[
            ["HIDDEN", "Not shown"],
            ["SHOWN", "Shown"],
          ]}
          value={shown ? "SHOWN" : "HIDDEN"}
          onChange={(v) => onChange(v === "SHOWN")}
        />
      )}
    </div>
  );
}

/** The paper itself, at the size of the panel it is in. */
function PaperBody({
  paper,
  mode,
  noPrices = false,
  nightsEach = false,
  roomTypes,
}: {
  paper: PaperRef;
  /** A preview leaves the hotel's own heading off; beside a send it stays, as the guest will see it. */
  mode: "preview" | "send";
  noPrices?: boolean;
  nightsEach?: boolean;
  /** The rooms with or without their types (2026-11-13). */
  roomTypes?: "hidden" | "shown";
}) {
  return (
    <div className="desk-root paper-scroll">
      <PaperFill.Provider value={mode}>
        {paper.kind === "quotation" ? (
          <QuotationPreview quotationId={paper.id} frozenPdf={paper.frozen} hidePrices={noPrices} nightsEach={nightsEach} roomTypes={roomTypes} />
        ) : paper.kind === "trip" ? (
          <TripQuotationPreview tripPaperId={paper.id} hidePrices={noPrices} roomTypes={roomTypes} />
        ) : paper.kind === "invoice" ? (
          paper.issued ? (
            <IssuedInvoicePreview invoiceId={paper.id} />
          ) : (
            <ProformaPreview invoiceId={paper.id} frozenPdf={paper.frozen} notice={paper.notice} title={paper.label} nightsEach={nightsEach} roomTypes={roomTypes} />
          )
        ) : paper.kind === "voucher" ? (
          <VoucherPreview reservationId={paper.reservationId} nightsEach={nightsEach} roomTypes={roomTypes} />
        ) : paper.kind === "cancellation" ? (
          <CancellationVoucherPreview entryId={paper.entryId} />
        ) : paper.kind === "event-quotation" ? (
          <PdfPaperPreview path={`/api/event-quotations/${paper.id}/pdf`} title={paper.label} />
        ) : paper.kind === "event-order" ? (
          <PdfPaperPreview path={`/api/entries/${paper.entryId}/event/order/${paper.version}/pdf`} title={paper.label} />
        ) : paper.kind === "room-invoice" ? (
          <RoomInvoiceDraftPreview entryId={paper.entryId} roomId={paper.roomId} share={paper.share} billTo={paper.billTo} title={paper.label} refreshKey={paper.refreshKey} />
        ) : (
          <FolioDocumentPreview entryId={paper.entryId} kind={paper.doc} title={paper.label} refreshKey={paper.refreshKey} nightsEach={nightsEach} />
        )}
      </PaperFill.Provider>
    </div>
  );
}

/**
 * The paper beside a send box (2026-11-05, operator: "when user clicks on send, on the right preview
 * the paper like that, and on the left it can show the pop up of the send options so user can see
 * what is there in quotation while sending it"). Goes in `DsDialog`'s `beside`; it follows the
 * box's own Nights choice.
 */
export function SendPaperPanel({ paper, nightsEach, roomTypes }: { paper: PaperRef; nightsEach?: boolean; roomTypes?: "hidden" | "shown" }) {
  return (
    <aside className="paper-panel" aria-label={paper.label}>
      <div className="card-top" style={{ padding: "12px 16px", borderBottom: "1px solid var(--line)" }}>
        <h4 style={{ margin: 0 }}>
          <Icon name="file" />
          {paper.label}
        </h4>
      </div>
      <PaperBody paper={paper} mode="send" nightsEach={nightsEach} roomTypes={roomTypes} />
    </aside>
  );
}

/** The paper opens in a side drawer — the document shell the backend rendered. */
export function PaperDrawer({ paper, onClose }: { paper: PaperRef | null; onClose: () => void }) {
  const { session } = useSession();
  // A quotation has two faces since 2026-10-06 — with prices, and the copy a guest who asked for
  // one without them receives. Same document, same number; this is how the desk reads the second
  // before sending it. Every paper that names nights has a second face too (2026-10-30): every
  // night named instead of a run written short.
  const [noPrices, setNoPrices] = useState(false);
  const [nightsEach, setNightsEach] = useState(false);
  // An agency's or a company's papers go without room types (2026-11-13); Shown is for the desk to read.
  const [typesShown, setTypesShown] = useState(false);
  const rt = usePaperRoomTypes(roomTypesOf(paper));
  const paperKey = paper
    ? `${paper.kind}:${"id" in paper ? paper.id : "reservationId" in paper ? paper.reservationId : paper.entryId}:${paper.kind === "folio" ? paper.doc : paper.kind === "event-order" ? paper.version : ""}`
    : null;
  useEffect(() => {
    setNoPrices(false);
    setNightsEach(false);
    setTypesShown(false);
  }, [paperKey]);
  const roomTypes = rt?.hiddenByDefault ? (typesShown ? "shown" : "hidden") : undefined;
  // A copy with the room types leaves the screen (a PDF, a print) only for those who may send it so.
  const outShut = rt?.hiddenByDefault && typesShown && !rt.mayShow ? (rt.why ?? "Papers to this party go without room types") : null;
  // The paper, so the nights choice can say when it changes nothing.
  const nightsOf: PaperOf | null = !paper || paper.kind === "trip" || paper.kind === "event-quotation" || paper.kind === "event-order"
    ? null
    : paper.kind === "quotation"
      ? { quotationId: paper.id }
      : paper.kind === "invoice"
        ? { invoiceId: paper.id }
        : paper.kind === "voucher"
          ? { reservationId: paper.reservationId }
          : { entryId: paper.entryId };
  // Which papers have the faces: a quotation both; a proforma in force, the voucher and the bill
  // papers their nights. A replaced or issued paper is shown as it was stored.
  const hasNights =
    !!paper &&
    (paper.kind === "quotation" ||
      paper.kind === "voucher" ||
      (paper.kind === "invoice" && paper.invoiceType === "PROFORMA" && !paper.frozen && !paper.issued) ||
      paper.kind === "folio");
  useEffect(() => {
    if (!paper) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [paper, onClose]);
  if (!paper || !session) return null;
  const pdf = () => {
    const each = hasNights && nightsEach;
    const run =
      paper.kind === "quotation"
        ? openQuotationPdf(session, paper.id, { hidePrices: noPrices, nightsEach: each, roomTypes })
        : paper.kind === "trip"
          ? openTripPaperPdf(session, paper.id, { hidePrices: noPrices, roomTypes })
        : paper.kind === "invoice"
          ? openInvoicePdf(session, paper.id, { nightsEach: each, roomTypes })
          : paper.kind === "voucher"
            ? openConfirmationVoucherPdf(session, paper.reservationId, { nightsEach: each, roomTypes })
            : paper.kind === "cancellation"
              ? openCancellationConfirmationPdf(session, paper.entryId)
              : paper.kind === "event-quotation"
                ? openEventPdf(session, `/api/event-quotations/${paper.id}/pdf`)
              : paper.kind === "event-order"
                ? openEventPdf(session, `/api/entries/${paper.entryId}/event/order/${paper.version}/pdf`)
              : paper.kind === "room-invoice"
                ? Promise.reject(new Error("Issue the room's invoice first — a draft has no PDF"))
                : openFolioDocumentPdf(session, paper.entryId, paper.doc, { nightsEach: each });
    run.catch((e) => toastRefusal(e, "The PDF could not be opened"));
  };
  return (
    <Overlay>
      <div className="scrim open" style={{ alignItems: "stretch", justifyContent: "flex-end", padding: 0 }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div role="dialog" aria-label={paper.label} className="paper-panel">
          <div className="card-top" style={{ padding: "12px 16px", borderBottom: "1px solid var(--line)" }}>
            <h4 style={{ margin: 0 }}>
              <Icon name="file" />
              {paper.label}
            </h4>
            <div className="row-acts">
              <Button kind="quiet" compact icon="file" state={outShut ? "inert" : "default"} title={outShut ?? undefined} onClick={pdf}>
                PDF
              </Button>
              <Button kind="quiet" compact icon="print" state={outShut ? "inert" : "default"} title={outShut ?? undefined} onClick={pdf}>
                Print
              </Button>
              <Button kind="secondary" compact icon="x" onClick={onClose}>
                Close
              </Button>
            </div>
          </div>
          {/* The paper's faces, as choice buttons the eye finds (2026-10-30, operator: "even in
              preview it should have that option, and make those buttons prominent"). */}
          {paper.kind === "quotation" || (paper.kind === "trip" && (paper.tripKind ?? "QUOTATION") === "QUOTATION") || hasNights || rt?.hiddenByDefault ? (
            <div className="paper-faces">
              {paper.kind === "quotation" || (paper.kind === "trip" && (paper.tripKind ?? "QUOTATION") === "QUOTATION") ? <PricesChoice hidden={noPrices} onChange={setNoPrices} /> : null}
              {hasNights ? <NightsChoice each={nightsEach} onChange={setNightsEach} of={nightsOf} /> : null}
              <RoomTypesChoice info={rt} shown={typesShown} onChange={setTypesShown} />
            </div>
          ) : null}
          <PaperBody paper={paper} mode="preview" noPrices={noPrices} nightsEach={hasNights && nightsEach} roomTypes={roomTypes} />
        </div>
      </div>
    </Overlay>
  );
}

const INVOICE_WORD: Record<string, string> = {
  PROFORMA: "Proforma",
  FINAL: "Tax invoice",
  INTERIM: "Interim bill",
  ADVANCE: "Advance invoice",
};

/** Every paper this booking has, as buttons that open it (P1 — a draft is never sent). */
/**
 * Papers — every version, not just the newest (2026-10-06, operator: "we'll have it save in the
 * system each time, and we can show it a papers tab for these stages and which only shows the
 * history of changes and superseded and the currently working, we can also have the option to
 * email or whatsapp these papers to them there").
 *
 * The card used to show ONE quotation and the live invoices, preview-only. A booking re-priced
 * at Arrival or in-house mints a quotation every time, so the history is the point: which paper
 * is in force now, which it replaced, and when. Superseded versions are kept and readable —
 * their stored PDF prints the figures that were on the table, never today's.
 *
 * Sending is the desk's choice, never automatic. A quotation goes by email or is recorded as
 * handed over on WhatsApp; a bill is dispatched by email. Where the backend has no WhatsApp
 * record for a paper, the row says so rather than offering a button that would do nothing.
 */
/** Which papers a card shows — Documents splits them by kind (2026-10-12). */
export type PaperShelf = "all" | "quotes" | "proformas" | "bills" | "others";

export function PapersCard({
  entry,
  withFolioDocs = true,
  show = "all",
  title = "Papers",
}: {
  entry: EntryDetail;
  withFolioDocs?: boolean;
  show?: PaperShelf;
  title?: string;
}) {
  const { session } = useSession();
  // The notes written with a paper sit beside it (2026-10-12, operator: "in documents it should
  // show the note beside the paper if it is present"). The same read the Notes tab uses.
  const notesQ = useQuery({
    queryKey: ["booking-notes", entry.id],
    queryFn: () => listBookingNotes(session!, entry.id),
    enabled: !!session,
  });
  const notesFor = (paperId: string) => [
    ...(notesQ.data?.items ?? []).filter((n) => n.paper?.id === paperId).map((n) => ({ key: n.id, text: n.text, who: n.createdByName, at: n.createdAt })),
    ...(notesQ.data?.quotationNotes ?? []).filter((n) => n.quotationId === paperId).map((n) => ({ key: `t:${n.quotationId}`, text: n.text, who: n.createdByName, at: n.createdAt })),
  ];
  const [open, setOpen] = useState<PaperRef | null>(null);
  const [sendQuote, setSendQuote] = useState<QuotationSummary | null>(null);
  const [sendInvoice, setSendInvoice] = useState<InvoiceSummary | null>(null);
  const refresh = useRefreshEntry(entry.id);
  const commsForVoucher = useCommunications(entry.id);
  const folioLive = !!entry.folio && ["LIVE", "OUTSTANDING", "SETTLED", "CLOSED"].includes(entry.folio.state);
  const folioDocs = useQuery({
    queryKey: ["folio-documents", entry.id, entry.currentStage, entry.folio?.state ?? null],
    queryFn: () => getFolioDocuments(session!, entry.id),
    enabled: !!session && folioLive,
  });

  /** Newest first — the one in force leads, the ones it replaced follow. */
  const quotes = useMemo(
    () => [...(entry.quotations ?? [])].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "")),
    [entry.quotations],
  );
  const allInvoices = useMemo(
    () => [...(entry.folio?.invoices ?? [])].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "")),
    [entry.folio?.invoices],
  );
  const proformas = allInvoices.filter((i) => i.invoiceType === "PROFORMA");
  const bills = allInvoices.filter((i) => i.invoiceType !== "PROFORMA");
  const quotesShown = show === "all" || show === "quotes" ? quotes : [];
  const invoiceGroups: Array<[string, InvoiceSummary[]]> =
    show === "all"
      ? [["Bills", allInvoices]]
      : show === "proformas"
        ? [["Proforma invoices", proformas]]
        : show === "bills"
          ? [["Bills", bills]]
          : [];

  /**
   * Every confirmation is a voucher of its own, with its own VOU number (2026-10-13): a room move,
   * a re-entry or an extension re-confirms the booking and makes a new one. Newest first; the
   * current reservation's is the one in force.
   */
  const vouchers = useMemo(() => {
    const list =
      entry.reservations && entry.reservations.length
        ? entry.reservations.map((r) => ({ id: r.id, confirmedAt: r.confirmedAt, number: r.confirmationVoucherNumber }))
        : entry.reservation?.id
          ? [{ id: entry.reservation.id, confirmedAt: entry.reservation.confirmedAt, number: entry.reservation.confirmationVoucherNumber ?? null }]
          : [];
    return [...list].sort((a, b) => (b.confirmedAt ?? "").localeCompare(a.confirmedAt ?? ""));
  }, [entry.reservations, entry.reservation]);

  const others = useMemo<PaperRef[]>(() => {
    const out: PaperRef[] = [];
    for (const d of withFolioDocs ? folioDocs.data?.documents ?? [] : []) {
      if (!d.available || d.kind === "tax-invoice") continue;
      out.push({ kind: "folio", entryId: entry.id, doc: d.kind, label: d.title, refreshKey: `${entry.updatedAt}` });
    }
    if (entry.status === "CANCELLED") out.push({ kind: "cancellation", entryId: entry.id, label: "Cancellation confirmation" });
    return out;
  }, [entry, folioDocs.data, withFolioDocs]);

  const othersShown = show === "all" || show === "others" ? others : [];
  const vouchersShown = show === "all" || show === "others" ? vouchers : [];
  if (
    quotesShown.length === 0 &&
    invoiceGroups.every(([, list]) => list.length === 0) &&
    othersShown.length === 0 &&
    vouchersShown.length === 0
  ) {
    return null;
  }

  const liveQuote = (q: QuotationSummary) => q.state === "DRAFT" || q.state === "SENT" || q.state === "ACCEPTED";
  const liveInvoice = (i: InvoiceSummary) => i.state !== "SUPERSEDED";
  // The voucher in force: sent if any send of it went out, else what became of the newest.
  const voucherComms = (commsForVoucher.data?.items ?? []).filter((c) => c.commType === "CONFIRMATION_VOUCHER" && c.inForce !== false);
  const voucherSend = voucherComms.some((c) => c.sendStatus === "DISPATCHED")
    ? "DISPATCHED"
    : [...voucherComms].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.sendStatus ?? null;

  return (
    <StepCard title={title}>
      {quotesShown.length ? (
        <div className="papergrp">
          {show === "all" ? <div className="h">Quotations</div> : null}
          {quotesShown.map((q) => (
            <Fragment key={q.id}>
            <div className="paperrow">
              <span className="nm">
                <b>{q.referenceNumber}</b>
                {(q.versionNumber ?? 1) > 1 ? <span className="v"> · v{q.versionNumber}</span> : null}
              </span>
              {q.state === "DRAFT" ? <NotSentChip /> : <Chip tone={liveQuote(q) ? "success" : "quiet"}>{QUOTE_WORD[q.state] ?? q.state.toLowerCase()}</Chip>}
              <span className="when">{q.createdAt ? fmtStamp(q.createdAt) : ""}</span>
              <span className="acts">
                <Button kind="quiet" compact icon="eye" onClick={() => setOpen({ kind: "quotation", id: q.id, label: `Quotation ${quoteNo(q)}`, frozen: !liveQuote(q) && !!q.pdfStorageKey })}>
                  Preview
                </Button>
                <Live>
                  {liveQuote(q) ? (
                    <Button kind="quiet" compact icon="send" onClick={() => setSendQuote(q)}>
                      Send
                    </Button>
                  ) : null}
                </Live>
              </span>
            </div>
            <PaperNotes notes={notesFor(q.id)} />
            </Fragment>
          ))}
        </div>
      ) : null}

      {invoiceGroups.map(([groupName, invoices]) =>
        invoices.length ? (
        <div className="papergrp" key={groupName}>
          {show === "all" ? <div className="h">{groupName}</div> : null}
          {invoices.map((i) => (
            <Fragment key={i.id}>
            <div className="paperrow">
              <span className="nm">
                <b>{proformaBaseNo(i)}</b>
                <span className="v"> · {INVOICE_WORD[i.invoiceType] ?? "Invoice"}</span>
                {i.roomId ? <span className="v"> · {roomInvoiceWords(i)}</span> : null}
                {(i.versionNumber ?? 1) > 1 ? <span className="v"> · v{i.versionNumber}</span> : null}
              </span>
              {i.state === "DRAFT" && !i.dispatchedAt ? (
                <NotSentChip made={i.invoiceType === "FINAL" ? "issued" : "generated"} />
              ) : (
                <Chip tone={liveInvoice(i) ? "success" : "quiet"}>{i.state === "SUPERSEDED" ? "replaced" : i.dispatchedAt ? "sent" : i.state.toLowerCase()}</Chip>
              )}
              <span className="when">{i.dispatchedAt ? `sent ${fmtStamp(i.dispatchedAt)}` : i.createdAt ? fmtStamp(i.createdAt) : ""}</span>
              <span className="acts">
                <Button kind="quiet" compact icon="eye" onClick={() => setOpen({ kind: "invoice", id: i.id, label: `${INVOICE_WORD[i.invoiceType] ?? "Invoice"} ${billNo(i)}`, issued: i.invoiceType === "FINAL", invoiceType: i.invoiceType })}>
                  Preview
                </Button>
                {i.invoiceType === "FINAL" && i.state !== "SUPERSEDED" ? (
                  <Button
                    kind="quiet"
                    compact
                    icon="file"
                    onClick={() => session && saveInvoicePdf(session, i.id, `${billNo(i)}-tax-invoice`).catch((e) => toastRefusal(e, "The PDF could not be saved"))}
                  >
                    Save PDF
                  </Button>
                ) : null}
                <Live>
                  {liveInvoice(i) ? (
                    <Button kind="quiet" compact icon="send" onClick={() => setSendInvoice(i)}>
                      {i.dispatchedAt ? "Send again" : "Send"}
                    </Button>
                  ) : null}
                </Live>
              </span>
            </div>
            <PaperNotes notes={notesFor(i.id)} />
            </Fragment>
          ))}
        </div>
        ) : null,
      )}

      {vouchersShown.length ? (
        <div className="papergrp">
          {show === "all" ? <div className="h">Confirmation vouchers</div> : null}
          {vouchersShown.map((v) => {
            const inForce = v.id === entry.reservation?.id;
            const label = `Confirmation voucher ${v.number ?? v.id}`;
            return (
              <div className="paperrow" key={v.id}>
                <span className="nm">
                  <b>{v.number ?? v.id}</b>
                  <span className="v"> · {v.id}</span>
                </span>
                {!inForce ? (
                  <Chip tone="quiet">replaced</Chip>
                ) : voucherSend === "HELD" ? (
                  <NotSentChip />
                ) : voucherSend === "NOT_SENT" ? (
                  <Chip tone="quiet">not sent</Chip>
                ) : (
                  <Chip tone="success">{voucherSend === "DISPATCHED" ? "sent" : "in force"}</Chip>
                )}
                <span className="when">{v.confirmedAt ? `confirmed ${fmtStamp(v.confirmedAt)}` : ""}</span>
                <span className="acts">
                  <Button kind="quiet" compact icon="eye" onClick={() => setOpen({ kind: "voucher", reservationId: v.id, label })}>
                    Preview
                  </Button>
                </span>
              </div>
            );
          })}
        </div>
      ) : null}

      {othersShown.length ? (
        <div className="papergrp">
          {show === "all" ? <div className="h">Other papers</div> : null}
          <div className="row-acts">
            {othersShown.map((pp) => (
              <Button key={`${pp.kind}:${pp.label}`} kind="quiet" compact icon="file" onClick={() => setOpen(pp)}>
                {pp.label}
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      <HelpHere label="About the papers">
        Every version is kept. A replaced paper prints the figures that were on the table when it was replaced, never today&rsquo;s. A
        preview never sends anything.
      </HelpHere>
      <PaperDrawer paper={open} onClose={() => setOpen(null)} />
      <QuotationSendDialog entry={entry} target={sendQuote} onClose={() => setSendQuote(null)} onSent={() => { setSendQuote(null); refresh(); }} />
      <InvoiceSendDialog entry={entry} target={sendInvoice} onClose={() => setSendInvoice(null)} onSent={() => { setSendInvoice(null); refresh(); }} />
    </StepCard>
  );
}

/** The notes written with a paper, under its row. */
function PaperNotes({ notes }: { notes: Array<{ key: string; text: string; who: string | null; at: string }> }) {
  if (notes.length === 0) return null;
  return (
    <div className="papernotes">
      {notes.map((n) => (
        <div key={n.key} className="papernote">
          <Icon name="pen" /> <span className="t">&ldquo;{n.text}&rdquo;</span>
          <span className="who">
            {n.who ? ` — ${n.who}` : ""}, {fmtStamp(n.at)}
          </span>
        </div>
      ))}
    </div>
  );
}

const QUOTE_WORD: Record<string, string> = {
  DRAFT: "in force",
  SENT: "sent",
  ACCEPTED: "accepted",
  SUPERSEDED: "replaced",
  EXPIRED: "lapsed",
};

/**
 * Send a quotation — by email, or recorded as handed over on WhatsApp (moved into the kit
 * 2026-10-06 so the Negotiation step and the Papers card send the same way; it lived in
 * s2-negotiation and the Papers card would otherwise have grown a second, drifting copy).
 */
export function QuotationSendDialog({
  entry,
  target,
  onClose,
  onSent,
}: {
  entry: EntryDetail;
  target: QuotationSummary | null;
  onClose: () => void;
  onSent: () => void;
}) {
  const { session } = useSession();
  const { tz } = useHotelClock(60_000);
  const phoneRules = usePhoneRules();
  // Where the quote goes (2026-09-19): the invoices' rule — the agency or company that booked (the
  // quote carries their rates), else the guest — and the backend now sends to what is typed here.
  // The email box used to fall back to the guest's PHONE, and the toast then said "sent by email
  // to +975…" while nothing was emailed.
  const recipient = useInvoiceRecipient(entry);
  const phoneOnFile = recipient.phone;
  const [channel, setChannel] = useState<Channel>("EMAIL");
  const [to, setTo] = useState("");
  const [touched, setTouched] = useState(false);
  // A quotation goes out with its prices (2026-11-05, operator). The copy without them stays in the
  // preview, to read and to print.
  // The copy sent names every night instead of a run as its first and last (2026-10-30).
  const [nightsEach, setNightsEach] = useState(false);
  // An agency's or a company's copy names no room type (2026-11-13).
  const rt = useSendRoomTypes(target ? { quotationId: target.id } : null);
  /**
   * The internal note goes with the send (2026-10-12, operator: "keep the internal note in the pop
   * up so that there is only one send button"). It is kept as a note on the booking, filed against
   * this quotation — so it shows in Notes naming the quotation, and beside it in Documents.
   */
  const [note, setNote] = useState("");
  const qc = useQueryClient();
  useEffect(() => {
    setNote("");
  }, [target?.id]);
  useEffect(() => {
    if (!target || touched) return;
    setTo(channel === "EMAIL" ? recipient.defaultTo : phoneOnFile);
  }, [target, channel, touched, recipient.defaultTo, phoneOnFile]);
  const typed = to.trim();
  const emailish = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed);
  const send = useMutation({
    mutationFn: () =>
      sendQuotation(session!, target!.id, {
        channel,
        recipientAddress: typed,
        sentTo: typed,
        nightsEach,
        ...rt.body,
      }),
    onSuccess: async () => {
      const face = `${nightsEach ? " · every night named" : ""}${rt.words}`;
      const text = note.trim();
      if (text && target) {
        try {
          await addBookingNote(session!, entry.id, { kind: "NOTE", text, paperKind: "QUOTATION", paperId: target.id });
          void qc.invalidateQueries({ queryKey: ["booking-notes", entry.id] });
        } catch (e) {
          toastRefusal(e, "The quotation went out, but the note could not be kept");
        }
      }
      toast.success(
        channel === "WHATSAPP"
          ? `${target ? quoteNo(target) : ""} recorded as sent on WhatsApp to ${typed}${face}`
          : typed
            ? `${target ? quoteNo(target) : ""} sent by email to ${typed}${face}`
            : `${target ? quoteNo(target) : ""} recorded as sent — nothing was emailed (no address on file); hand it over or send it on WhatsApp`,
      );
      onSent();
    },
    onError: (e) => toastRefusal(e, "The quotation could not be sent"),
  });
  const hint =
    channel === "WHATSAPP"
      ? recipient.phoneWhose && typed === recipient.phone
        ? `${recipient.phoneWhose} — send it on WhatsApp yourself; the desk records the send with this number`
        : "send it on WhatsApp yourself — the desk records the send with this number"
      : !typed
        ? recipient.party
          ? `No email for ${recipient.party} or its contact person — type the address, or send it with none and hand the quote over`
          : "no email on file — type one, or send it with none and hand the quote over"
        : !emailish
          ? "that is not an email address"
          : recipient.defaultWhose && typed === recipient.defaultTo
            ? recipient.party
              ? `${recipient.defaultWhose} — the quote shows ${recipient.party}'s rates`
              : recipient.defaultWhose
            : recipient.guestEmail && typed === recipient.guestEmail
              ? recipient.party
                ? `this is the guest's email — the quote is made out to ${recipient.party} and shows its rates`
                : "the guest's email on file"
              : "the send is recorded on the booking with this address";
  if (!target) return null;
  const numberBad = channel === "WHATSAPP" ? problemOfPhone(phoneRules, typed) : null;
  const ok = channel === "WHATSAPP" ? typed.length > 0 && !numberBad : !typed || emailish;
  return (
    <DsDialog
      open
      onClose={onClose}
      busy={send.isPending}
      beside={<SendPaperPanel paper={{ kind: "quotation", id: target.id, label: `Quotation ${quoteNo(target)}` }} nightsEach={nightsEach} roomTypes={rt.face} />}
      title={`Send quotation ${quoteNo(target)}`}
      caseLines={[
        `Version ${target.versionNumber}`,
        target.validUntil ? `Price valid until ${fmtDateTime(target.validUntil, tz)} — sending does not restart the clock` : "No validity recorded",
      ]}
      footer={
        <>
          <Button kind="quiet" state={send.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button
            kind="secondary"
            icon="print"
            onClick={() => session && openQuotationPdf(session, target.id).catch((e) => toastRefusal(e, "The PDF could not be opened"))}
          >
            Print instead
          </Button>
          <Button
            icon="send"
            state={send.isPending ? "working" : ok ? "default" : "inert"}
            title={ok ? undefined : channel === "WHATSAPP" ? (numberBad ?? "put in the WhatsApp number") : "that is not an email address"}
            workingLabel="Sending…"
            onClick={() => send.mutate()}
          >
            Send now
          </Button>
        </>
      }
    >
      <div className="field">
        <label>Send via</label>
        <Choice
          options={CHANNELS}
          value={channel}
          onChange={(c) => {
            setChannel(c);
            setTouched(false);
          }}
        />
      </div>
      <div className="field">
        <label>{channel === "EMAIL" ? "Email address" : "WhatsApp number"}</label>
        {channel === "EMAIL" ? (
          <input
            className="input"
            value={to}
            onChange={(e) => {
              setTouched(true);
              setTo(e.target.value);
            }}
            placeholder="name@example.com"
            autoFocus
          />
        ) : (
          <PhoneField
            value={to}
            ariaLabel="WhatsApp number"
            autoFocus
            onChange={(v) => {
              setTouched(true);
              setTo(v);
            }}
          />
        )}
        <span className="hint">{hint}</span>
      </div>
      <div className="paper-faces in-dialog">
        <NightsChoice each={nightsEach} onChange={setNightsEach} of={{ quotationId: target.id }} />
        <RoomTypesChoice info={rt.info} shown={rt.shown} onChange={rt.setShown} forSend />
      </div>
      <div className="field">
        <label>
          Internal note · optional
          <Help label="About the internal note">Kept in Notes with this quotation, and shown beside it in Documents — never sent.</Help>
        </label>
        <textarea
          className="input"
          style={{ height: 64, paddingTop: 8 }}
          maxLength={2000}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="only staff see this — e.g. agent prefers WhatsApp"
        />
      </div>
    </DsDialog>
  );
}
/** "Room 203 · Pema Wangmo" — a room's own tax invoice (2026-12-03). */
function roomInvoiceWords(i: InvoiceSummary): string {
  const roomNo = ((i.metadata as { roomFace?: { roomNumber?: string } } | null)?.roomFace?.roomNumber) ?? "";
  return [roomNo ? `Room ${roomNo}` : "a room's own", i.billToName].filter(Boolean).join(" · ");
}

/** A bill goes out by email; the backend records no WhatsApp send for one. */
export function InvoiceSendDialog({
  entry,
  target,
  onClose,
  onSent,
}: {
  entry: EntryDetail;
  target: InvoiceSummary | null;
  onClose: () => void;
  onSent: () => void;
}) {
  const { session } = useSession();
  const recipient = useInvoiceRecipient(entry);
  const [to, setTo] = useState("");
  const [touched, setTouched] = useState(false);
  const [nightsEach, setNightsEach] = useState(false);
  // A room's own tax invoice goes to the guest it is made out to — never the booking's address by default (2026-12-03).
  const forRoom = !!target?.roomId;
  // Sent before: this is a send again, and it needs an address (2026-12-03).
  const sentBefore = !!target?.dispatchedAt;
  useEffect(() => {
    if (!target || touched) return;
    setTo(target.dispatchedTo ?? (forRoom ? "" : recipient.defaultTo));
  }, [target, touched, recipient.defaultTo, forRoom]);
  const typed = to.trim();
  const emailish = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed);
  const isProforma = target?.invoiceType === "PROFORMA";
  // A proforma to an agency or a company names no room type (2026-11-13).
  const rt = useSendRoomTypes(target && isProforma ? { invoiceId: target.id } : null);
  const send = useMutation({
    // Sent before (2026-12-03): "Send again" sends the same stored paper again — it used to answer and send nothing.
    mutationFn: () =>
      dispatchInvoice(session!, target!.id, { dispatchedTo: typed || undefined, nightsEach: isProforma && nightsEach, ...rt.body, ...(sentBefore ? { again: true } : {}) }),
    onSuccess: () => {
      toast.success(
        sentBefore
          ? `${target ? billNo(target) : "The bill"} sent again to ${typed}${rt.words}`
          : typed
            ? `${target ? billNo(target) : "The bill"} sent to ${typed}${rt.words}`
            : `${target ? billNo(target) : "The bill"} recorded as sent — nothing was emailed; hand it over`,
      );
      onSent();
    },
    onError: (e) => toastRefusal(e, "The bill could not be sent"),
  });
  if (!target) return null;
  return (
    <DsDialog
      open
      onClose={onClose}
      busy={send.isPending}
      beside={
        <SendPaperPanel
          paper={{
            kind: "invoice",
            id: target.id,
            label: `${INVOICE_WORD[target.invoiceType] ?? "Invoice"} ${billNo(target)}`,
            issued: target.invoiceType === "FINAL",
            invoiceType: target.invoiceType,
          }}
          nightsEach={isProforma && nightsEach}
          roomTypes={rt.face}
        />
      }
      title={`Send ${INVOICE_WORD[target.invoiceType] ?? "invoice"} ${billNo(target)}`}
      caseLines={[entry.id, ...(forRoom ? [roomInvoiceWords(target)] : []), target.dispatchedAt ? "Already sent once — this sends it again" : "Not sent yet"]}
      footer={
        <>
          <Button kind="quiet" state={send.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button
            icon="send"
            state={send.isPending ? "working" : (sentBefore ? emailish : !typed || emailish) ? "default" : "inert"}
            title={!typed || emailish ? undefined : "that is not an email address"}
            workingLabel="Sending…"
            onClick={() => send.mutate()}
          >
            Send now
          </Button>
        </>
      }
    >
      <div className="field">
        <label>
          Send to
          <Help label="About the address">
            {forRoom
              ? `Made out to ${target.billToName ?? "the guest"} — type their email, or send it with none and hand it over.`
              : recipient.party
                ? `${recipient.party} booked — the bill carries their rates.`
                : "The guest's email on file."}{" "}
            WhatsApp is not recorded for a bill yet; hand it over and it stays on the booking either way.
          </Help>
        </label>
        <input className="input" value={to} onChange={(e) => { setTouched(true); setTo(e.target.value); }} placeholder="email address" />
      </div>
      {isProforma ? (
        <div className="paper-faces in-dialog">
          <NightsChoice each={nightsEach} onChange={setNightsEach} of={{ invoiceId: target.id }} />
          <RoomTypesChoice info={rt.info} shown={rt.shown} onChange={rt.setShown} forSend />
        </div>
      ) : null}
    </DsDialog>
  );
}


/* ------------------------------------------------------------------ the guest's answer */

export function useCommunications(entryId: string) {
  const { session } = useSession();
  return useQuery({
    queryKey: ["entry-communications", entryId],
    queryFn: () => listEntryCommunications(session!, entryId),
    enabled: !!session,
  });
}

/** Whether this email's reply is being asked for now — the admin console's setting (2026-11-03). */
export function useReplyAsked(entryId: string, type: EntryCommunicationType) {
  return !(useCommunications(entryId).data?.repliesOff ?? []).includes(type);
}

/** The newest dispatched paper of one kind within the current pass. */
export function latestDispatched(items: EntryCommunication[] | undefined, type: EntryCommunicationType, sinceIso?: string | null) {
  return (items ?? [])
    // Only the paper in force (2026-10-13): a replaced paper's answer is never asked for.
    .filter((c) => c.commType === type && c.sendStatus === "DISPATCHED" && c.inForce !== false && (!sinceIso || c.createdAt >= sinceIso))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

const ANSWER_WORD: Record<string, string> = { WRITTEN: "they wrote to us", VERBAL: "they told us" };

/**
 * What the guest said about a paper that went out. Evidence, captured once: "They wrote to us"
 * or "They told us" with the words they used. Nothing to answer until the paper was sent.
 */
export function AnswerLine({
  entryId,
  type,
  sinceIso,
  what,
  tz,
  lockedHint,
  prominent,
  onAnswered,
  sentAt,
}: {
  entryId: string;
  type: EntryCommunicationType;
  sinceIso?: string | null;
  /** "the proforma", "the voucher" */
  what: string;
  tz?: string;
  lockedHint?: string | null;
  /** The answer is the next thing to do here: the act is full size and green (2026-10-28). */
  prominent?: boolean;
  /** Called once the answer is on record — Set up's proforma finishes its section on it. */
  onAnswered?: () => void;
  /** When it went out, when that is not when the paper was made (a held voucher sent on WhatsApp). */
  sentAt?: string | null;
}) {
  const { session } = useSession();
  const { past } = useStepMode();
  const refresh = useRefreshEntry(entryId);
  const comms = useCommunications(entryId);
  const c = latestDispatched(comms.data?.items, type, sinceIso);
  const asked = useReplyAsked(entryId, type);
  const [open, setOpen] = useState(false);
  // No default (N8): the operator says which way the answer came.
  const [method, setMethod] = useState<"WRITTEN" | "VERBAL" | null>(null);
  const [words, setWords] = useState("");
  const save = useMutation({
    mutationFn: () => acknowledgeCommunication(session!, c!.id, { method: method!, verbatimNote: words.trim() || undefined }),
    onSuccess: () => {
      toast.success(`Their answer to ${what} is on record`);
      setOpen(false);
      setWords("");
      setMethod(null);
      refresh();
      onAnswered?.();
    },
    onError: (e) => toastRefusal(e, "The answer could not be recorded"),
  });
  // With the reply off in the admin console, nothing is said about an answer (2026-11-03).
  if (!c) return asked ? <span className="meta">{what.charAt(0).toUpperCase() + what.slice(1)} has not gone out yet — nothing to answer.</span> : null;
  const payload = (c.payload ?? {}) as { acknowledgementMethod?: string; verbatimNote?: string };
  if (c.acknowledgementStatus === "RECEIVED") {
    return (
      <span className="sm">
        <Icon name="check" /> Answered · {ANSWER_WORD[payload.acknowledgementMethod ?? ""] ?? "on record"}
        {c.acknowledgementReceivedAt ? ` · ${fmtStamp(c.acknowledgementReceivedAt, tz)}` : ""}
        {payload.verbatimNote ? <span className="meta"> · “{payload.verbatimNote}”</span> : null}
      </span>
    );
  }
  if (c.acknowledgementStatus === "NOT_ASKED") return null;
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <span className="sm">
        <Icon name="clock" /> {`Sent ${fmtStamp(sentAt ?? c.createdAt, tz)}`} · {c.isOverdue ? <b className="warn-ink">the reply window has passed</b> : c.acknowledgementTimeoutAt ? <>awaiting their reply until {fmtDateTime(c.acknowledgementTimeoutAt, tz)}</> : "awaiting their reply"}
      </span>
      {past ? null : lockedHint ? (
        <span className="meta">{lockedHint}</span>
      ) : !open ? (
        <div className="row-acts">
          {prominent ? (
            <Button className="go big" icon="pen" state={c.canAcknowledge ? "default" : "inert"} onClick={() => setOpen(true)}>
              Record the guest&rsquo;s answer
            </Button>
          ) : (
            <Button kind="secondary" compact state={c.canAcknowledge ? "default" : "inert"} onClick={() => setOpen(true)}>
              Record their answer
            </Button>
          )}
        </div>
      ) : (
        <div className="bind provisional" style={{ display: "grid", gap: 8 }}>
          <Choice
            options={[
              ["WRITTEN", "They wrote to us"],
              ["VERBAL", "They told us"],
            ]}
            value={method}
            onChange={setMethod}
          />
          <div className="field">
            <label>{method === "VERBAL" ? "What they said · the words are the record" : method === "WRITTEN" ? "What they wrote · optional" : "Their words"}</label>
            <textarea className="input" rows={2} value={words} onChange={(e) => setWords(e.target.value)} placeholder="'noted, thank you — we will pay on Friday'" />
          </div>
          <div className="row-acts">
            <Button
              compact={!prominent}
              className={prominent ? "go" : undefined}
              state={save.isPending ? "working" : !method || (method === "VERBAL" && !words.trim()) ? "inert" : "default"}
              title={!method ? "say how the answer came" : method === "VERBAL" && !words.trim() ? "write what they said first" : undefined}
              onClick={() => save.mutate()}
            >
              Record
            </Button>
            <Button kind="quiet" compact onClick={() => setOpen(false)}>
              Not now
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ plumbing */

/** Every step mutation refreshes the same reads. */
export function useRefreshEntry(entryId: string) {
  const qc = useQueryClient();
  return (extra: ReadonlyArray<ReadonlyArray<unknown>> = []) => {
    const keys: ReadonlyArray<ReadonlyArray<unknown>> = [
      ["entry", entryId],
      ["entries"],
      ["desk-bookings"],
      ["entry-timers", entryId],
      ["entry-trace", entryId],
      ["entry-communications", entryId],
      ["billing-summary", entryId],
      // The bill by day and the stay's nights (2026-12-04): a charge, a correction or a night posted moves them.
      ["folio-days", entryId],
      ["folio-day-lines", entryId],
      ["stay-nights", entryId],
      // Who owes what at Check-out (2026-11-24): a charge posted there moves the shares too.
      ["settlement-buckets"],
      ["payment-status", entryId],
      ["folio-documents", entryId],
      ["journey-summary", entryId],
      ["closure-readiness", entryId],
      ["room-inspections", entryId],
      ["held-documents", entryId],
      ["trip-quotation"],
      ["trip-proforma"],
      ["trip-voucher"],
      ["room-chart"],
      ...extra,
    ];
    for (const k of keys) void qc.invalidateQueries({ queryKey: k as unknown[] });
  };
}

/** A refusal read in the desk's words, as a toast. */
export function toastRefusal(e: unknown, fallback: string) {
  const r = readRefusal(e, fallback);
  toast.error(r.message, r.failures.length ? { description: r.failures.join(" · "), duration: 9000 } : undefined);
}

export function errMessage(e: unknown, fallback: string) {
  return e instanceof ApiError ? e.message : fallback;
}

export const LEVEL_RANK: Record<string, number> = { L1: 1, L2: 2, L3: 3, L4: 4 };
export function atLeast(level: string | undefined | null, min: "L1" | "L2" | "L3" | "L4") {
  return (LEVEL_RANK[level ?? "L1"] ?? 1) >= LEVEL_RANK[min];
}

/** The current pass's opening instant — papers and answers are read within it. */
export function currentPassStart(entry: EntryDetail): string | null {
  const segs = [...(entry.segments ?? [])].sort((a, b) => (b.segmentNumber ?? 0) - (a.segmentNumber ?? 0));
  return (segs[0] as { startedAt?: string } | undefined)?.startedAt ?? null;
}

/** "BHUTAN INC" → "Bhutan Inc"; "TRAVEL_AGENT" → "Travel agent". */
export function words(code?: string | null): string {
  if (!code) return "";
  const s = code.replace(/_/g, " ").toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}
