"use client";

/**
 * Extend the stay — rebuilt in the desk's own look (2026-11-25, operator: "the extend the stay option
 * in stage 7 is very confusing, plus it is stuck on old ui ux style, make it better and user friendly").
 *
 * The rules are the backend's and unchanged (docs/stay-extension-and-interim-payments.md): the house is
 * asked for the extra nights, the nights are held while a bill for part of the stay goes to the guest,
 * the money comes in, and only then is the stay extended — the FOM's act. What changed is how the desk
 * walks it:
 *
 *   - **Before anything is held**, one page in three parts: the new check-out (the house is asked by
 *     itself as the date changes — no "Check" button), the price of the extra nights in one blue band,
 *     and what the guest pays now as three plain choices (half the stay · the whole stay · another
 *     figure) with the server's figures beneath. One green button holds the nights and makes the bill.
 *     No reason is asked (the operator's rule for changes to a booking, 2026-11-04).
 *   - **Once held**, a line of steps — bill made · sent · their answer (when asked) · paid · extended —
 *     and under it only the thing to do now, its button green: Send the bill, Record their answer,
 *     Record the payment, Extend the stay. The nights' hold time is a chip that turns red near its end.
 *
 * Every figure is read from the API; nothing here adds money.
 */
import { BankFields, useBankEntry } from "@/components/ds/bank-fields";
import { nightsWord as nightDaysWord } from "./s7-nights";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button, Chip, Icon } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { ApiError } from "@/lib/api/client";
import { acknowledgeMultiBooking } from "@/lib/api/confirmation";
import { replySettled } from "@/lib/api/entries";
import type { RoomCompositionInput } from "@/lib/api/quotations";
import { ADVANCE_PAYMENT_MODES, type AdvancePaymentMode } from "@/lib/api/reservation-setup";
import {
  commitStayExtension,
  extendStayNow,
  listStayExtensions,
  previewStayExtension,
  recordInterimPayment,
  recordInterimPromise,
  requestStayExtension,
  withdrawStayExtension,
  type StayExtensionPreview,
  type StayExtensionRow,
  type StayExtensionTakenRoom,
} from "@/lib/api/stay-money";
import { fmtDate, fmtDateTime, fmtDay, money, nightsListWords, plural } from "@/lib/ds/format";
import { countdownTo } from "@/lib/desk/timers";
import type { EntryDetail, InvoiceSummary } from "@/types/api";
import { DateInput, DateTimeInput } from "@/components/ds/date-input";
import { Help } from "@/components/ds/help";
import { PickPopover } from "@/components/ds/pick-popover";
import { RoomCompositionPlanner } from "@/components/desk/workspace/room-compositions-board";
import { RoomMoveDialog } from "@/components/ds/rooms/room-move-dialog";
import type { RoomMoveLegInput } from "@/lib/api/room-moves";
import { STEP_NAMES } from "@/lib/ds/steps";
import { guestNameOf } from "@/lib/ds/status";
import {
  AnswerLine,
  Choice,
  DsDialog,
  InvoiceSendDialog,
  NotSentChip,
  PaperDrawer,
  StepCard,
  Tool,
  atLeast,
  latestDispatched,
  useCommunications,
  useReplyAsked,
  type PaperRef,
} from "./kit";

const capFirstDay = (t: string) => (t ? t[0].toUpperCase() + t.slice(1) : t);

const ymd = (iso: string | null | undefined) => (iso ?? "").slice(0, 10);
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
/** Calendar nights between two dates — date arithmetic, not money. */
const nightsBetween = (from: string, to: string) => {
  const a = Date.parse(`${from.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${to.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(a) || Number.isNaN(b) ? 0 : Math.round((b - a) / 86_400_000);
};

/**
 * When the guest pays for the extra nights (2026-11-25, operator: "need option to not pay and pay during
 * the last check out as well, but if paying, we need the proper payment fields"): now at the desk, on a
 * bill sent to them, or at check-out with the rest of the bill.
 */
type PayAt = "NOW" | "BILL" | "CHECKOUT";
const PAY_AT: ReadonlyArray<readonly [PayAt, string]> = [
  ["NOW", "Now, at the desk"],
  ["BILL", "Send them a bill"],
  ["CHECKOUT", "At check-out"],
];
/** The heading of what opens under the chosen way (2026-11-25, operator: the shares read as more of the same list). */
const PAY_AT_SUB: Record<PayAt, string> = {
  NOW: "How much they pay now",
  BILL: "How much the bill asks for",
  CHECKOUT: "Nothing is taken now",
};
type Share = "HALF" | "WHOLE" | "OTHER";
const SHARES: ReadonlyArray<readonly [Share, string]> = [
  ["HALF", "Half the stay"],
  ["WHOLE", "The whole stay"],
  ["OTHER", "Another figure"],
];
const UNITS: ReadonlyArray<readonly ["PERCENT" | "AMOUNT", string]> = [
  ["PERCENT", "% of the stay"],
  ["AMOUNT", "Nu"],
];

function useInvalidate(entryId: string, onChanged?: () => void) {
  const qc = useQueryClient();
  return (opts?: { keepPreview?: boolean }) => {
    for (const key of ["stay-extensions", "interim-payments", "entry", "entry-communications", "billing-summary", "entry-timers", "entry-trace", "room-plan-history", "stay-extension-preview"]) {
      if (opts?.keepPreview && key === "stay-extension-preview") continue;
      void qc.invalidateQueries({ queryKey: [key, entryId] });
    }
    onChanged?.();
  };
}

export function ExtendStay({ entry, onChanged }: { entry: EntryDetail; onChanged?: () => void }) {
  const { session } = useSession();
  const fom = atLeast(session?.actorLevel, "L2");
  const q = useQuery({
    queryKey: ["stay-extensions", entry.id],
    queryFn: () => listStayExtensions(session!, entry.id),
    enabled: !!session,
  });
  const requests = q.data?.requests ?? [];
  const open = requests.find((r) => r.state === "REQUESTED" || r.state === "BILLED" || r.state === "PAID") ?? null;
  const earlier = requests.filter((r) => r !== open);
  // The check-out as it stands: an extension just made is on the list before the booking is read again.
  const committedOut = requests.filter((r) => r.state === "COMMITTED").map((r) => ymd(r.newCheckOutDate)).sort().pop() ?? "";
  const bookedOut = ymd(entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate);
  const checkOut = committedOut > bookedOut ? committedOut : bookedOut;

  return (
    <div className="ext">
      {q.isLoading ? (
        <StepCard title="Extend the stay">
          <p className="meta">Reading the booking…</p>
        </StepCard>
      ) : open ? (
        <OpenExtension entry={entry} req={open} fom={fom} onChanged={onChanged} />
      ) : !fom ? (
        <StepCard title="Extend the stay" status="The FOM's call">
          <p>Extending a stay is the front office manager&rsquo;s act. Ask the FOM to extend it from here.</p>
        </StepCard>
      ) : entry.currentStage !== "S7" ? (
        <StepCard title="Extend the stay">
          <p>A stay is extended while the guest is in house, on the Stay step.</p>
        </StepCard>
      ) : (
        <NewExtension entry={entry} checkOut={checkOut} onChanged={onChanged} />
      )}
      {earlier.length > 0 ? <EarlierExtensions rows={earlier} /> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ before anything is held */

function NewExtension({ entry, checkOut, onChanged }: { entry: EntryDetail; checkOut: string; onChanged?: () => void }) {
  const { session } = useSession();
  const invalidate = useInvalidate(entry.id, onChanged);
  const currentOut = checkOut;
  const [newOut, setNewOut] = useState(currentOut ? addDays(currentOut, 1) : "");
  // What happens to each room another booking holds on the extra nights (2026-11-25, operator: "we need
  // the swap feature here as well"): our guest moves out of it, or their booking is given another room so
  // our guest keeps it.
  const [choice, setChoice] = useState<Record<string, TakenChoice>>({});
  // The moves kept for our guest (2026-11-25, operator: "we need a button to move our guest field"; then
  // "it is not working as intended" — a group's several rooms can be taken): each taken room our guest
  // leaves, and the free room picked for it. Picking a room is a draft; Move our guest keeps it, and only
  // then is the house asked with it.
  const [ourMoves, setOurMoves] = useState<Record<string, string>>({});
  // Night by night (2026-11-28, operator: "move our guest can be different rooms per night as well, not
  // always same room for every date range"): a taken room → each extra night → the room our guest sleeps
  // in that night, their own room on a night nobody else holds it.
  const [ourNights, setOurNights] = useState<Record<string, Record<string, string>>>({});
  // The rate for each move to another type, asked on Done (2026-11-25, operator: "the option to choose
  // to charge with the same rate as before or new rate of the new room type for each room when clicking
  // done"): KEEP the rate the guest has, or OWN — the new room's own rate. Until chosen, its own rate.
  // Keyed by the room left and the room moved into: one room may go to two rooms of other types.
  const [rateChoice, setRateChoice] = useState<Record<string, "KEEP" | "OWN">>({});
  const [askRates, setAskRates] = useState(false);
  const moves = useMemo(() => {
    const out: Array<{ fromRoomId: string; toRoomId: string; keepRate?: boolean; nights?: string[] }> = [];
    const keep = (from: string, to: string) => (rateChoice[rateKey(from, to)] === "KEEP" ? { keepRate: true } : {});
    for (const [from, to] of Object.entries(ourMoves)) out.push({ fromRoomId: from, toRoomId: to, ...keep(from, to) });
    for (const [from, byNight] of Object.entries(ourNights)) {
      const byTo = new Map<string, string[]>();
      for (const [n, to] of Object.entries(byNight)) if (to && to !== from) byTo.set(to, [...(byTo.get(to) ?? []), n]);
      for (const [to, ns] of byTo) out.push({ fromRoomId: from, toRoomId: to, nights: ns.sort(), ...keep(from, to) });
    }
    return out.sort((a, b) => a.fromRoomId.localeCompare(b.fromRoomId) || a.toRoomId.localeCompare(b.toRoomId));
  }, [ourMoves, ourNights, rateChoice]);
  const movesKey = JSON.stringify(moves);
  /** A move changed or taken back: its rate is asked again. */
  const forgetRate = (fromRoomId: string) =>
    setRateChoice((cur) => {
      const gone = Object.keys(cur).filter((k) => k.startsWith(`${fromRoomId}|`));
      if (!gone.length) return cur;
      const next = { ...cur };
      for (const k of gone) delete next[k];
      return next;
    });
  const [swapLegs, setSwapLegs] = useState<RoomMoveLegInput[] | null>(null);
  // After a swap the house is asked again; the taken rooms wait meanwhile.
  const [rechecking, setRechecking] = useState(false);
  const swapClosedAt = useRef(0);
  // A booking moved out of a room our guest moves into (2026-11-28): our guest's picks are kept.
  const keepOursOnMove = useRef(false);
  const qc = useQueryClient();
  const [payAt, setPayAt] = useState<PayAt | null>(null);
  const [payMode, setPayMode] = useState<AdvancePaymentMode | "">("");
  const payBank = useBankEntry();
  const [share, setShare] = useState<Share>("HALF");
  const [unit, setUnit] = useState<"PERCENT" | "AMOUNT">("PERCENT");
  const [figure, setFigure] = useState("");
  const [ratesOpen, setRatesOpen] = useState(false);
  const [tableComps, setTableComps] = useState<RoomCompositionInput[]>([]);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // The check-out the house was last asked about — set by Check the rooms, never by typing a date
  // (2026-11-25, operator: "need a proper search button instead of automatically searching when extra
  // nights are changed"). A date changed after the check hides the answer until it is checked again.
  const [checkedOut, setCheckedOut] = useState<string | null>(null);

  // After an extension the check-out moves on; the new date starts again a night after it.
  useEffect(() => {
    if (currentOut) setNewOut(addDays(currentOut, 1));
    setOurMoves({});
    setOurNights({});
    setRateChoice({});
    setChoice({});
    setCheckedOut(null);
  }, [currentOut]);
  const extra = currentOut && newOut ? nightsBetween(currentOut, newOut) : 0;
  const ask = share === "HALF" ? { mode: "PERCENT" as const, value: 50 } : share === "WHOLE" ? { mode: "PERCENT" as const, value: 100 } : { mode: unit, value: Number(figure) };
  const askOk = ask.value > 0 && (ask.mode !== "PERCENT" || ask.value <= 100);

  // What is asked of the house is debounced, so typing a figure asks once.
  const params = useMemo(
    () => ({
      newOut: checkedOut ?? "",
      moves,
      askMode: ask.mode,
      askValue: askOk && payAt !== "CHECKOUT" ? ask.value : undefined,
      comps: ratesOpen ? tableComps : [],
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the moves are read by their contents
    [checkedOut, movesKey, ask.mode, ask.value, askOk, payAt, ratesOpen, tableComps],
  );
  // The rates table describes the rooms it was opened with. When a move or a rate choice changes the
  // rooms, its rows would name rooms no longer in the extension and the house would refuse them
  // (2026-11-25, operator: a moment of the old answer, then "Room 201 is not one of them" and no way
  // back) — so they are dropped, and the table opens again on the new rooms (keyed below).
  useEffect(() => {
    setTableComps([]);
  }, [movesKey, checkedOut]);
  const [asked, setAsked] = useState(params);
  useEffect(() => {
    const t = setTimeout(() => setAsked(params), 400);
    return () => clearTimeout(t);
  }, [params]);

  const [kept, setKept] = useState<StayExtensionPreview | null>(null);
  const preview = useQuery<StayExtensionPreview, Error>({
    queryKey: ["stay-extension-preview", entry.id, asked],
    enabled: !!session && !!asked.newOut && !!currentOut && nightsBetween(currentOut, asked.newOut) >= 1,
    placeholderData: (prev) => prev,
    // Always asked afresh: a room may have been swapped or booked since this answer was read.
    staleTime: 0,
    queryFn: () =>
      previewStayExtension(session!, entry.id, {
        newCheckOutDate: asked.newOut,
        moves: asked.moves.length ? asked.moves : undefined,
        roomCompositions: asked.comps.length ? asked.comps : undefined,
        askMode: asked.askMode,
        askValue: asked.askValue,
      }),
  });
  const stale = checkedOut !== newOut;
  const fresh = !stale && preview.data && ymd(preview.data.newCheckOut) === newOut ? preview.data : null;
  const refused = preview.isError ? (preview.error instanceof ApiError ? preview.error.message : "The house could not be asked — try again") : null;
  // Refused, the last answer for these dates stays, so the moves can still be changed or taken back.
  const p = fresh ?? (!stale && refused && kept && ymd(kept.newCheckOut) === newOut ? kept : null);
  const checking = !stale && preview.isFetching && !p;
  const check = () => {
    setOurMoves({});
    setOurNights({});
    setRateChoice({});
    setChoice({});
    // Pressed again on the same date, the house is asked afresh.
    if (checkedOut === newOut) void preview.refetch();
    else setCheckedOut(newOut);
  };
  useEffect(() => {
    if (preview.data) setKept(preview.data);
  }, [preview.data, setKept]);
  useEffect(() => {
    if (!rechecking) return;
    if (asked === params && !preview.isFetching && preview.dataUpdatedAt > swapClosedAt.current) setRechecking(false);
    const t = setTimeout(() => setRechecking(false), 30_000);
    return () => clearTimeout(t);
  }, [rechecking, asked, params, preview.isFetching, preview.dataUpdatedAt]);

  const overlapAck = useMutation({
    mutationFn: () => acknowledgeMultiBooking(session!, entry.id, `Stay extended to ${newOut} — both bookings are meant (${p?.guestOverlap?.entryId ?? "another booking"})`),
    onSuccess: () => {
      toast.success("Recorded — both bookings stand");
      void preview.refetch();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Couldn't record it"),
  });

  const hold = useMutation({
    mutationFn: () =>
      requestStayExtension(session!, entry.id, {
        newCheckOutDate: newOut,
        moves: moves.length ? moves : undefined,
        roomCompositions: ratesOpen && tableComps.length ? tableComps : undefined,
        askMode: ask.mode,
        askValue: ask.value,
      }),
    onSuccess: (out) => {
      setConfirmOpen(false);
      toast.success(`The extra ${out.request.extraNights.length === 1 ? "night is" : "nights are"} held until ${fmtDateTime(out.request.holdExpiresAt)}. Next: send the bill for ${money(out.interim?.dueNow ?? 0)}.`, { duration: 9000 });
      invalidate();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "The extension was refused"),
  });

  const now = useMutation({
    mutationFn: () =>
      extendStayNow(session!, entry.id, {
        newCheckOutDate: newOut,
        moves: moves.length ? moves : undefined,
        roomCompositions: ratesOpen && tableComps.length ? tableComps : undefined,
        payAt: payAt === "NOW" ? "NOW" : "CHECKOUT",
        ...(payAt === "NOW" ? { askMode: ask.mode, askValue: ask.value, paymentMethod: payMode || undefined, ...payBank.body(payMode) } : {}),
      }),
    onSuccess: (out) => {
      setConfirmOpen(false);
      if (out.stoppedAt) {
        toast.warning(
          out.stoppedAt === "PAYMENT"
            ? `The nights are held and the bill is made, but the payment was not recorded: ${out.message}`
            : `${out.paid ? `${money(out.paid, p?.currency)} is recorded, but ` : ""}the stay was not extended: ${out.message}`,
          { duration: 14000 },
        );
      } else if (out.outcome?.walk.blocked) {
        toast.warning(`The extension is recorded, but the booking stopped at ${out.outcome.walk.reachedStage}: ${out.outcome.walk.blocked.message}`, { duration: 14000 });
      } else {
        const ends = fmtDate(out.outcome?.extension?.newCheckOutDate ?? newOut);
        // Nights already over when the stay was extended are posted with it (2026-12-04).
        const gone = out.nightsGone?.posted ?? [];
        const goneWords = gone.length ? ` ${capFirstDay(nightDaysWord(gone))} had already passed and ${gone.length === 1 ? "is" : "are"} on the bill now.` : "";
        toast.success(
          out.paid
            ? `${money(out.paid, p?.currency)} received. The stay now ends on ${ends}.${goneWords}`
            : `The stay now ends on ${ends}. The extra nights are paid at check-out.${goneWords}`,
          { duration: 12000 },
        );
      }
      if (out.nightsGone?.notPosted.length) {
        toast.warning(`${capFirstDay(nightDaysWord(out.nightsGone.notPosted))} could not be put on the bill — post ${out.nightsGone.notPosted.length === 1 ? "it" : "them"} in Night audit`, { duration: 14000 });
      }
      // The check-out may have moved: the form starts afresh rather than ask the house again about a
      // date that is now the check-out itself.
      setCheckedOut(null);
      setAsked((a) => ({ ...a, newOut: "" }));
      invalidate({ keepPreview: true });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "The stay could not be extended"),
  });

  const takenRooms = p?.takenRooms ?? [];
  const overlapOpen = !!p?.guestOverlap && !p.guestOverlap.acknowledged;
  const roomsOk = !!p && !p.blockedReason && !overlapOpen;
  const due = p?.figures.dueNow ?? null;
  const payMissing = payAt === "NOW" ? (!payMode ? "Choose how it was paid" : payBank.missing(payMode)) : null;
  const notReady = !p
    ? extra < 1
      ? "Pick a check-out after the current one"
      : "Asking the house…"
    : p.blockedReason
      ? "A room is not free — see above"
      : overlapOpen
        ? "Say whether both bookings are meant"
        : !payAt
          ? "Say when the guest pays"
          : payAt !== "CHECKOUT" && !askOk
            ? "Say what the guest pays now"
            : payAt !== "CHECKOUT" && (due ?? 0) <= 0
              ? "Nothing would be due now — ask for more"
              : payMissing
                ? payMissing
                : preview.isFetching
                  ? "Working out the figures…"
                  : refused
                    ? "The house refused — see above"
                    : null;
  const ready = !notReady;
  const goLabel = payAt === "NOW" ? `Take ${due != null ? money(due, p?.currency) : "the payment"} and extend the stay` : payAt === "CHECKOUT" ? "Extend the stay" : "Hold the nights and make the bill";
  const extensionRoomIds = useMemo(() => Array.from(new Set((p?.plan ?? []).map((x) => x.roomId))), [p]);
  const nightsWord = (n: number) => plural(n, "more night");

  // One part at a time (2026-11-25, operator: "this one should be shown one by one"): the next part
  // opens on Done, a finished part folds to its line with Edit, and the parts after it wait.
  const [at, setAt] = useState<1 | 2 | 3>(1);
  const goTo = (n: 1 | 2 | 3) => {
    setAt(n);
    // The desk asked to go on, so the page brings the part into view once it has opened.
    setTimeout(() => document.getElementById(`ext-part-${n}`)?.scrollIntoView({ block: "start", behavior: "smooth" }), 80);
  };
  useEffect(() => {
    if (!roomsOk && at > 1) setAt(1);
  }, [roomsOk, at]);
  const part1Ready = roomsOk && !preview.isFetching && !refused;
  const crossMoves = (p?.moves ?? []).filter((m) => m.crossType);
  const gm = atLeast(session?.actorLevel, "L3");
  const rateWord = (m: StayExtensionPreview["moves"][number]) =>
    m.keepRate ? `keeps ${money(m.fromRate ?? 0, p?.currency)} a night` : `${m.toRate != null ? money(m.toRate, p?.currency) : "its own rate"} a night, its own rate`;
  const stillTaken = takenRooms.filter((r) => !ourMoves[r.roomId] && !nightsCover(r, ourNights[r.roomId])).length;
  const part1Why = extra < 1 ? "Pick a check-out after the current one" : stale ? "Check the rooms first" : !p ? (preview.isError ? "The house could not be asked" : "Asking the house…") : p.blockedReason ? (p.takenTargets?.length ? `Room ${p.takenTargets[0]!.roomNumber} is reserved on ${nightsListWords(p.takenTargets[0]!.nights)} — move their booking, or pick another room` : takenRooms.length ? (stillTaken > 0 ? `Say what happens to ${stillTaken === 1 ? "the taken room" : `the ${stillTaken} taken rooms`} — move our guest, or move their booking` : p.blockedReason) : "A room is not free") : overlapOpen ? "Say whether both bookings are meant" : preview.isFetching ? "Asking the house…" : null;
  const roomsLine = !p
    ? ""
    : p.moves.length
      ? movesWords(p.moves, p.extraNights, p.currentCheckOut, (m) => (m.crossType ? ` (${rateWord(m)})` : ""))
      : p.currentRooms.length === 1
        ? "the guest stays in the room"
        : "the guests stay in their rooms";

  return (
    <>
      <StepCard title="Extend the stay" status={p ? `${nightsWord(p.extraNights.length)} · ${money(p.pricing.delta ?? 0, p.currency)} more` : undefined}>
        {/* 1 · the new check-out */}
        <div className={`ext-part${at === 1 ? " open" : " folded"}`} id="ext-part-1">
          <PartHead
            n={1}
            title="The new check-out"
            state={at === 1 ? "open" : "done"}
            summary={p ? `Check-out ${fmtDate(currentOut)} → ${fmtDate(newOut)} · ${nightsWord(p.extraNights.length)} · ${roomsLine}` : null}
            onEdit={() => goTo(1)}
          />
          {at === 1 ? (
            <>
              <div className="ext-dates">
                <div className="field">
                  <label>Check-out now</label>
                  <span className="ext-now">{fmtDate(currentOut)}</span>
                </div>
                <span className="ext-arrow" aria-hidden>
                  →
                </span>
                <div className="field">
                  <label>New check-out</label>
                  <DateInput
                    className="input"
                    value={newOut}
                    min={currentOut ? addDays(currentOut, 1) : undefined}
                    onChange={(e) => setNewOut(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>Extra nights</label>
                  <span className="ext-stepper">
                    <Button kind="secondary" compact state={extra <= 1 ? "inert" : "default"} aria-label="One night fewer" onClick={() => setNewOut(addDays(newOut, -1))}>
                      −
                    </Button>
                    <b>{extra > 0 ? extra : "—"}</b>
                    <Button kind="secondary" compact aria-label="One more night" onClick={() => setNewOut(addDays(newOut || currentOut, 1))}>
                      +
                    </Button>
                  </span>
                </div>
                <div className="field ext-check">
                  <Button
                    className={stale && extra >= 1 ? "go" : undefined}
                    kind={stale ? "primary" : "secondary"}
                    state={checking ? "working" : extra >= 1 ? "default" : "inert"}
                    workingLabel="Checking…"
                    title={extra >= 1 ? undefined : "Pick a check-out after the current one"}
                    onClick={check}
                  >
                    {checkedOut && !stale ? "Check again" : "Check the rooms"}
                  </Button>
                </div>
              </div>

              {/* What the house said — only for the dates it was asked about */}
              {extra < 1 ? null : stale ? (
                <p className="meta ext-hint">
                  {checkedOut ? "The dates changed — " : ""}Press <b>Check the rooms</b> to see whether the {plural(extra, "night")} from {fmtDay(currentOut)} {extra === 1 ? "is" : "are"} free.
                </p>
              ) : refused && !p ? (
                <p className="stop-ink sm" role="alert">{refused}</p>
              ) : !p ? (
                <p className="meta">Checking the rooms…</p>
              ) : (
                <>
                  {refused ? (
                    <div className="notice ended" role="alert">
                      <span className="ended-mark">!</span>
                      <span>{refused}</span>
                    </div>
                  ) : null}
                  <RoomsAnswer p={p} />
                </>
              )}

              {p && takenRooms.length > 0 && rechecking ? (
                <p className="meta ext-hint" role="status">
                  Checking the rooms again…
                </p>
              ) : null}
              {p && takenRooms.length > 0 ? (
                <TakenRoomsView
                  busy={rechecking}
                  ourGuest={guestNameOf(entry.guestProfile ?? entry.inquiry?.guestProfile ?? null)}
                  p={p}
                  rooms={takenRooms}
                  choice={choice}
                  onChoice={(roomId, v) => {
                    setChoice((cur) => ({ ...cur, [roomId]: v }));
                    if (v === "THEIRS") forgetRate(roomId);
                    // Moving their booking instead lets go of a move kept for our guest out of this room.
                    if (v === "THEIRS" && ourMoves[roomId]) {
                      setOurMoves((cur) => {
                        const next = { ...cur };
                        delete next[roomId];
                        return next;
                      });
                    }
                    if (v === "THEIRS" && ourNights[roomId]) {
                      setOurNights((cur) => {
                        const next = { ...cur };
                        delete next[roomId];
                        return next;
                      });
                    }
                  }}
                  ourMoves={ourMoves}
                  ourNights={ourNights}
                  onKeepOurs={(fromRoomId, toRoomId) => {
                    forgetRate(fromRoomId);
                    setOurMoves((cur) => {
                      const next = { ...cur };
                      if (toRoomId) next[fromRoomId] = toRoomId;
                      else delete next[fromRoomId];
                      return next;
                    });
                    setOurNights((cur) => {
                      if (!(fromRoomId in cur)) return cur;
                      const next = { ...cur };
                      delete next[fromRoomId];
                      return next;
                    });
                  }}
                  onKeepOursNights={(fromRoomId, byNight) => {
                    forgetRate(fromRoomId);
                    setOurMoves((cur) => {
                      if (!(fromRoomId in cur)) return cur;
                      const next = { ...cur };
                      delete next[fromRoomId];
                      return next;
                    });
                    setOurNights((cur) => {
                      const next = { ...cur };
                      if (byNight) next[fromRoomId] = byNight;
                      else delete next[fromRoomId];
                      return next;
                    });
                  }}
                  onSwap={setSwapLegs}
                  onMakeRoom={(legs) => {
                    keepOursOnMove.current = true;
                    setSwapLegs(legs);
                  }}
                />
              ) : null}
              {p?.blockedReason && takenRooms.length === 0 ? (
                <div className="notice ended" role="alert">
                  <span className="ended-mark">!</span>
                  <span>{p.blockedReason}</span>
                </div>
              ) : null}
              {overlapOpen && p?.guestOverlap ? (
                <div className="answer-due">
                  <span className="due-head">The guest has another booking over these nights</span>
                  <span className="sm">
                    {p.guestOverlap.entryId} · {fmtDate(p.guestOverlap.checkIn)} to {fmtDate(p.guestOverlap.checkOut)}. Say they are both meant to go on; if it was booked twice, cancel the other one instead.
                  </span>
                  <div className="actbar">
                    <Button className="go" state={overlapAck.isPending ? "working" : "default"} workingLabel="Recording…" onClick={() => overlapAck.mutate()}>
                      Both are meant
                    </Button>
                  </div>
                </div>
              ) : null}
              <PartDone ready={part1Ready} why={part1Why} onDone={() => (crossMoves.length > 0 ? setAskRates(true) : goTo(2))} />
            </>
          ) : null}
        </div>

        {/* 2 · the price */}
        <div className={`ext-part${at === 2 ? " open" : at > 2 ? " folded" : " waiting"}`} id="ext-part-2">
          <PartHead
            n={2}
            title="The price"
            state={at === 2 ? "open" : at > 2 ? "done" : "waiting"}
            waitsFor="The new check-out"
            summary={p ? `${money(p.pricing.delta ?? 0, p.currency)} more · the stay comes to ${money(p.pricing.projectedStayTotal, p.currency)}${ratesOpen ? " · rates changed" : ""}` : null}
            onEdit={() => goTo(2)}
          />
          {at === 2 && p ? (
            <>
              {p.nightsAlreadyEnded?.length ? (
                <p className="warn-ink" role="status" data-nights-gone>
                  <b>
                    {capFirstDay(nightDaysWord(p.nightsAlreadyEnded))} {p.nightsAlreadyEnded.length === 1 ? "has" : "have"} already passed — the guests stayed
                    past check-out. {p.nightsAlreadyEnded.length === 1 ? "It goes" : "They go"} on the bill as soon as the stay is extended.
                  </b>
                </p>
              ) : null}
              <div className="bigfig">
                <span className="meta">{nightsWord(p.extraNights.length)}</span>
                <b>{money(p.pricing.delta ?? 0, p.currency)}</b>
                <span className="bf-parts">
                  The stay comes to {money(p.pricing.projectedStayTotal, p.currency)}
                  {p.pricing.priorStayTotal != null ? ` · it was ${money(p.pricing.priorStayTotal, p.currency)}` : ""}
                  {p.pricing.discount ? ` · the booking's ${p.pricing.discount.effectivePercent}% discount carries on` : ""}
                </span>
              </div>
              <div className="ext-row">
                <Button kind="quiet" compact onClick={() => setRatesOpen((v) => !v)}>
                  {ratesOpen ? "Keep the usual rates" : "Change the rates for the extra nights"}
                </Button>
                <Help label="About the rates">The same room keeps the rate the guest has. A room of another type keeps the guest&rsquo;s rate or takes its own, as chosen on Done. Change them here when the guest agreed another figure.</Help>
              </div>
              {ratesOpen && extensionRoomIds.length > 0 ? (
                <Tool>
                  <RoomCompositionPlanner
                    key={`${extensionRoomIds.join(",")}|${movesKey}`}
                    tableOnly
                    sealedRoomIds={extensionRoomIds}
                    entryCheckIn={entry.checkInDate ?? null}
                    entryCheckOut={p.newCheckOut}
                    entryAdults={entry.adultCount ?? entry.guestCount ?? null}
                    entryChildAges={entry.childAges ?? null}
                    entryId={entry.id}
                    lockCommercial={false}
                    initialCompositions={p.compositions.filter((c) => extensionRoomIds.includes(c.roomId))}
                    onChange={setTableComps}
                  />
                </Tool>
              ) : null}
              <PartDone ready={!preview.isFetching} why={preview.isFetching ? "Working out the price…" : null} onDone={() => goTo(3)} />
            </>
          ) : null}
        </div>

        {/* 3 · what the guest pays now */}
        <div className={`ext-part${at === 3 ? " open" : " waiting"}`} id="ext-part-3">
          <PartHead
            n={3}
            title="When the guest pays"
            state={at === 3 ? "open" : "waiting"}
            waitsFor="The price"
            help={
              <Help label="About paying for the extra nights">
                <p>Now, at the desk: the payment is recorded with how it was paid, and the stay is extended at once. The bill is kept as handed over; nothing is emailed.</p>
                <p>Send them a bill: the nights are held while the bill goes to the guest; the stay is extended once it is paid.</p>
                <p>At check-out: nothing is taken now. The extra nights go on the bill and are paid with the rest at check-out.</p>
              </Help>
            }
          />
          {at === 3 && p ? (
            <>
              <Choice options={PAY_AT} value={payAt} onChange={setPayAt} />
              {payAt ? (
              <div className="ext-sub" role="group" aria-label={PAY_AT_SUB[payAt]}>
              <div className="ext-sub-h">
                <span className="ext-sub-of">{PAY_AT.find(([v]) => v === payAt)?.[1]}</span>
                <span>{PAY_AT_SUB[payAt]}</span>
              </div>
              {payAt === "CHECKOUT" ? (
                <div className="ext-ledger" aria-live="polite">
                  <div>
                    <span>The stay with the extra nights</span>
                    <span className="money">{money(p.figures.projectedTotal, p.currency)}</span>
                  </div>
                  {p.figures.receivedSoFar > 0 ? (
                    <div>
                      <span>Already paid</span>
                      <span className="money">{money(p.figures.receivedSoFar, p.currency)}</span>
                    </div>
                  ) : null}
                  <div className="ext-due">
                    <span>To pay now</span>
                    <span className="money">Nothing</span>
                  </div>
                  <div className="ext-rest">
                    <span>The extra nights are paid at check-out, with the rest of the bill</span>
                  </div>
                </div>
              ) : null}
              {payAt === "NOW" || payAt === "BILL" ? (
              <>
              <Choice options={SHARES} value={share} onChange={setShare} />
              {share === "OTHER" ? (
                <div className="ext-row">
                  <input className="input ext-figure" inputMode="decimal" value={figure} placeholder={unit === "PERCENT" ? "e.g. 30" : "e.g. 10000"} onChange={(e) => setFigure(e.target.value)} autoFocus />
                  <Choice options={UNITS} value={unit} onChange={setUnit} />
                  {unit === "PERCENT" && Number(figure) > 100 ? <span className="stop-ink sm">At most 100%</span> : null}
                </div>
              ) : null}
              <div className="ext-ledger" aria-live="polite">
                <div>
                  <span>The stay with the extra nights</span>
                  <span className="money">{money(p.figures.projectedTotal, p.currency)}</span>
                </div>
                {p.figures.askAmount != null ? (
                  <div>
                    <span>Asked of it · {p.figures.askLabel ?? ""}</span>
                    <span className="money">{money(p.figures.askAmount, p.currency)}</span>
                  </div>
                ) : null}
                {p.figures.receivedSoFar > 0 ? (
                  <div>
                    <span>Already paid</span>
                    <span className="money">− {money(p.figures.receivedSoFar, p.currency)}</span>
                  </div>
                ) : null}
                <div className="ext-due">
                  <span>To pay now</span>
                  <span className="money">{due != null ? money(due, p.currency) : "—"}</span>
                </div>
                {p.figures.balanceAtCheckout != null ? (
                  <div className="ext-rest">
                    <span>Left for check-out</span>
                    <span className="money">{money(p.figures.balanceAtCheckout, p.currency)}</span>
                  </div>
                ) : null}
              </div>
              {askOk && due != null && due <= 0 ? (
                <p className="stop-ink sm" role="alert">
                  What the guest has already paid covers this share. Ask for a larger share, or let them pay at check-out.
                </p>
              ) : null}
              {payAt === "NOW" ? (
                <div className="ext-pay">
                  <div className="form3">
                    <div className="field">
                      <label>
                        How it was paid {!payMode ? <span className="stop-ink" aria-hidden style={{ fontWeight: 700, marginLeft: 2 }}>*</span> : null}
                      </label>
                      <select className="input" value={payMode} onChange={(e) => setPayMode(e.target.value as AdvancePaymentMode | "")}>
                        <option value="">choose…</option>
                        {ADVANCE_PAYMENT_MODES.map(([v, l]) => (
                          <option key={v} value={v}>
                            {l}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="field">
                      <label>Amount received</label>
                      <span className="ext-now">{due != null ? money(due, p.currency) : "—"}</span>
                    </div>
                  </div>
                  <BankFields entry={payBank} method={payMode} />
                </div>
              ) : null}
              </>
              ) : null}
              </div>
              ) : null}
              <div className="ext-go">
                {notReady ? <span className="meta">{notReady}</span> : null}
                <Button className={ready ? "go" : undefined} state={ready ? "default" : "inert"} title={notReady ?? undefined} onClick={() => setConfirmOpen(true)}>
                  {goLabel}
                </Button>
              </div>
            </>
          ) : null}
        </div>
      </StepCard>

      <RoomMoveDialog
        legs={swapLegs}
        onClose={() => {
          // Whether it ran or not, ask the house again: the room may be free for our guest now.
          setSwapLegs(null);
          if (!keepOursOnMove.current) {
            setChoice({});
            setOurMoves({});
            setOurNights({});
            setRateChoice({});
          }
          keepOursOnMove.current = false;
          swapClosedAt.current = Date.now();
          setRechecking(true);
          // Every answer read before the swap is old now, the one about to be asked included.
          void qc.invalidateQueries({ queryKey: ["stay-extension-preview", entry.id] });
        }}
      />
      {askRates && p && crossMoves.length > 0 ? (
        <RateChoiceDialog
          moves={crossMoves}
          currency={p.currency}
          initial={rateChoice}
          extraNights={p.extraNights}
          gm={gm}
          typeNameOf={(roomId) => p.candidates.find((c) => c.roomId === roomId)?.roomTypeName ?? p.currentRooms.find((c) => c.roomId === roomId)?.roomTypeName ?? null}
          onClose={() => setAskRates(false)}
          onDone={(picked) => {
            setRateChoice(picked);
            setAskRates(false);
            goTo(2);
          }}
        />
      ) : null}
      {confirmOpen && p ? (
        <DsDialog
          open
          closeX
          onClose={() => setConfirmOpen(false)}
          busy={hold.isPending || now.isPending}
          title={goLabel}
          caseLines={[`Check-out ${fmtDate(p.currentCheckOut)} → ${fmtDate(p.newCheckOut)} · ${nightsWord(p.extraNights.length)}`]}
          footer={
            <>
              <Button kind="quiet" state={hold.isPending || now.isPending ? "inert" : "default"} onClick={() => setConfirmOpen(false)}>
                Not now
              </Button>
              {payAt === "BILL" ? (
                <Button className="go" state={hold.isPending ? "working" : "default"} workingLabel="Holding…" onClick={() => hold.mutate()}>
                  Hold the nights and make the bill
                </Button>
              ) : (
                <Button className="go" state={now.isPending ? "working" : "default"} workingLabel="Extending…" onClick={() => now.mutate()}>
                  {goLabel}
                </Button>
              )}
            </>
          }
        >
          {payAt === "NOW" ? (
            <ul className="ext-list">
              <li>
                <b>{money(due ?? 0, p.currency)}</b> is recorded as paid{payMode ? ` by ${ADVANCE_PAYMENT_MODES.find(([v]) => v === payMode)?.[1].toLowerCase() ?? payMode}` : ""}
                {payBank.needs(payMode) && payBank.bank ? ` · ${payBank.bank}` : ""}
                {payBank.needs(payMode) && payBank.journal ? ` · journal ${payBank.journal}` : ""}.
              </li>
              <li>The bill for it is kept as handed over at the desk. Nothing is emailed.</li>
              <li>The stay then ends on {fmtDate(p.newCheckOut)}, and the night audit charges the extra {p.extraNights.length === 1 ? "night" : "nights"}.</li>
            </ul>
          ) : payAt === "CHECKOUT" ? (
            <ul className="ext-list">
              <li>Nothing is taken now and no bill is made.</li>
              <li>The stay ends on {fmtDate(p.newCheckOut)}. The night audit charges the extra {p.extraNights.length === 1 ? "night" : "nights"}, and they are paid at check-out with the rest of the bill.</li>
            </ul>
          ) : (
          <ul className="ext-list">
            <li>
              The extra {p.extraNights.length === 1 ? "night is" : "nights are"} kept for this guest for {Math.round(p.holdTtlSeconds / 3600)} hours. Unpaid by then, {p.extraNights.length === 1 ? "it goes" : "they go"} back on sale.
            </li>
            <li>
              A bill for <b>{money(due ?? 0, p.currency)}</b> is made. Nothing is sent until you send it.
            </li>
            <li>The check-out moves only when the payment is in and you press Extend the stay.</li>
          </ul>
          )}
        </DsDialog>
      ) : null}
    </>
  );
}

/** A part's heading: its number (a tick once done), its title, and folded, its line with Edit. */
export function PartHead({
  n,
  title,
  state,
  summary,
  waitsFor,
  onEdit,
  help,
}: {
  n: number;
  title: string;
  state: "open" | "done" | "waiting";
  summary?: ReactNode;
  waitsFor?: string;
  onEdit?: () => void;
  help?: ReactNode;
}) {
  return (
    <div className={`ext-h ${state}`}>
      <span className="ext-n">{state === "done" ? <Icon name="check" /> : n}</span>
      <span className="ext-t">{title}</span>
      {help}
      {state === "done" && summary ? <span className="ext-sum">{summary}</span> : null}
      {state === "waiting" ? <span className="ext-wait">after {n - 1} · {waitsFor}</span> : null}
      {state === "done" && onEdit ? (
        <Button kind="quiet" compact className="ext-edit" onClick={onEdit}>
          Edit
        </Button>
      ) : null}
    </div>
  );
}

/** Done, at the part's bottom right: green once the part is complete, with what it waits for beside it. */
export function PartDone({ ready, why, onDone }: { ready: boolean; why: string | null; onDone: () => void }) {
  return (
    <div className="ext-go">
      {!ready && why ? <span className="meta">{why}</span> : ready ? <span className="ok-ink sm">All in — press Done to go on</span> : null}
      <Button className={ready ? "go" : undefined} state={ready ? "default" : "inert"} title={ready ? undefined : (why ?? undefined)} onClick={onDone}>
        Done
      </Button>
    </div>
  );
}

/** What the house said about each room on the extra nights. */
function RoomsAnswer({ p }: { p: StayExtensionPreview }) {
  const [each, setEach] = useState(false);
  const free = p.currentRooms.filter((r) => r.extendableInPlace);
  const taken = p.currentRooms.filter((r) => !r.extendableInPlace);
  const nights = p.extraNights.map((d) => fmtDay(d)).join(", ");
  return (
    <div className="ext-rooms">
      {taken.length === 0 ? (
        <div className="notice paid" role="status">
          <span className="paid-mark">✓</span>
          <span>
            <b>{p.currentRooms.length === 1 ? `Room ${p.currentRooms[0]!.roomNumber} is free` : p.currentRooms.length === 2 ? "Both rooms are free" : `All ${p.currentRooms.length} rooms are free`}</b>
            <span className="rest"> on {nights} — the guests stay where they are.</span>
          </span>
        </div>
      ) : (
        <div className="notice ended" role="alert">
          <span className="ended-mark">!</span>
          <span>
            <b>
              {taken.length === 1 ? `Room ${taken[0]!.roomNumber} is taken` : `${taken.length} rooms are taken`}
            </b>
            <span className="rest">
              {" "}
              {taken.length === 1
                ? `on ${(() => {
                    const by = new Map<string, string[]>();
                    for (const n of taken[0]!.perNight.filter((x) => x.status !== "FREE")) {
                      const who = n.claimedBy?.guestName ?? "";
                      by.set(who, [...(by.get(who) ?? []), n.date]);
                    }
                    return [...by.entries()].map(([who, ds]) => `${nightsListWords(ds)}${who ? ` by ${who}` : ""}`).join("; ");
                  })()}`
                : `— Rooms ${taken.map((r) => r.roomNumber).join(", ")}, on ${nightsListWords(taken.flatMap((r) => r.perNight.filter((n) => n.status !== "FREE").map((n) => n.date)))}. Below, who holds each.`}
              {free.length ? ` · ${free.map((r) => `Room ${r.roomNumber}`).join(", ")} ${free.length === 1 ? "is" : "are"} free` : ""}
            </span>
          </span>
        </div>
      )}
      {p.moves.length > 0 ? (
        <p className="ext-moves">
          {movesWords(p.moves, p.extraNights, p.currentCheckOut, (m) => (m.crossType ? ` (another type, ${m.keepRate ? `keeps ${money(m.fromRate ?? 0, p.currency)} a night` : "at its own rate — or keep the guest's rate, asked on Done"})` : " (same type, same rate)"))}
        </p>
      ) : null}
      {p.currentRooms.length > 1 ? (
        <>
          <Button kind="quiet" compact onClick={() => setEach((v) => !v)}>
            {each ? "Hide the rooms" : "See each room"}
          </Button>
          {each ? (
            <table className="table ext-roomtable">
              <tbody>
                {p.currentRooms.map((r) => (
                  <tr key={r.roomId}>
                    <td>
                      <b>Room {r.roomNumber}</b> <span className="meta">{r.roomTypeName}</span>
                    </td>
                    <td>
                      {r.perNight.map((n) => (
                        <Chip key={n.date} tone={n.status === "FREE" ? "success" : "danger"} title={n.claimedBy?.guestName ?? undefined}>
                          {fmtDay(n.date)} · {n.status === "FREE" ? "free" : "taken"}
                        </Chip>
                      ))}
                    </td>
                    <td className="meta">{r.extendableInPlace ? "stays" : "moves out"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** The rate choice of one move: the room our guest leaves and the room they move into. */
const rateKey = (fromRoomId: string, toRoomId: string) => `${fromRoomId}|${toRoomId}`;

type MoveLike = { fromRoomId: string; fromRoomNumber: string | null; toRoomNumber: string | null; nights?: string[] };

/**
 * Our guest's moves in words (2026-11-28): "Room 306 → Room 202 on 29 Nov to 4 Dec, Room 306 → Room 204 on
 * 5 Dec to 9 Dec, Room 306 kept on 28 Nov, 10 Dec and 11 Dec". A move for every extra night reads
 * "from <the old check-out>", as before.
 */
function movesWords<M extends MoveLike>(moves: M[], extraNights: string[], oldCheckOut: string, extra?: (m: M) => string): string {
  const all = [...new Set(extraNights.map((n) => String(n).slice(0, 10)))].sort();
  const parts = moves.map((m) => {
    const ns = (m.nights ?? []).map((n) => String(n).slice(0, 10));
    const some = ns.length > 0 && ns.length < all.length;
    return `Room ${m.fromRoomNumber} → Room ${m.toRoomNumber} ${some ? `on ${nightsListWords(ns)}` : `from ${fmtDay(oldCheckOut)}`}${extra ? extra(m) : ""}`;
  });
  const left = new Map<string, { no: string | null; nights: Set<string> }>();
  for (const m of moves) {
    const v = left.get(m.fromRoomId) ?? { no: m.fromRoomNumber, nights: new Set<string>() };
    for (const n of m.nights?.length ? m.nights.map((x) => String(x).slice(0, 10)) : all) v.nights.add(n);
    left.set(m.fromRoomId, v);
  }
  for (const v of left.values()) {
    const kept = all.filter((n) => !v.nights.has(n));
    if (kept.length && kept.length < all.length) parts.push(`Room ${v.no} kept on ${nightsListWords(kept)}`);
  }
  return parts.join(", ");
}

/** A taken room our guest leaves night by night: every night another booking holds it has a room of its own. */
function nightsCover(r: StayExtensionTakenRoom, byNight: Record<string, string> | undefined): boolean {
  if (!byNight) return false;
  const taken = new Set(r.heldBy.flatMap((h) => h.nightsInRoom.map((n) => String(n).slice(0, 10))));
  for (const n of r.nights) taken.add(String(n).slice(0, 10));
  return [...taken].every((n) => !!byNight[n] && byNight[n] !== r.roomId);
}

type TakenChoice = "OURS" | "THEIRS";
/** Which way the taken rooms are drawn: 2, the grid; 1, a card per room (kept: the operator may want it back). */
const TAKEN_LAYOUT: 1 | 2 = 2;
const TAKEN_CHOICES: ReadonlyArray<readonly [TakenChoice, string]> = [
  ["OURS", "Move our guest"],
  ["THEIRS", "Move their booking instead"],
];
type FreeRoom = StayExtensionPreview["candidates"][number];

/**
 * The guest's rooms another booking holds on the extra nights, each with its two ways (2026-11-25, the
 * swap): our guest moves to a free room from the old check-out (one room per extension), or their booking
 * moves to another room — the governed room move, run now, papers made again and held for the desk — so
 * our guest keeps the room.
 */
function TakenRooms({
  busy,
  ourGuest,
  p,
  rooms,
  choice,
  onChoice,
  ourMoves,
  onKeepOurs,
  onSwap,
}: {
  busy?: boolean;
  ourGuest: string;
  p: StayExtensionPreview;
  rooms: StayExtensionTakenRoom[];
  choice: Record<string, TakenChoice>;
  onChoice: (roomId: string, v: TakenChoice) => void;
  /** The moves kept for our guest: the taken room → the free room it moves to. */
  ourMoves: Record<string, string>;
  /** Keep our guest's move out of a room (or, with null, let it go). */
  onKeepOurs: (fromRoomId: string, toRoomId: string | null) => void;
  /** Night by night (layout 2 only; layout 1 moves a room for every extra night). */
  ourNights?: Record<string, Record<string, string>>;
  onKeepOursNights?: (fromRoomId: string, byNight: Record<string, string> | null) => void;
  onSwap: (legs: RoomMoveLegInput[]) => void;
  onMakeRoom?: (legs: RoomMoveLegInput[]) => void;
}) {
  const [swapTo, setSwapTo] = useState<Record<string, string>>({});
  /** The room picked for our guest on each card, before Move our guest keeps it. */
  const [oursTo, setOursTo] = useState<Record<string, string>>({});
  // Free for our guest on the extra nights: none of the guest's own rooms. "Same type" is judged against
  // the room the guest leaves, the rule the server prices the move by (another type at its own rate).
  const free: FreeRoom[] = p.candidates.filter((c) => c.selectable && !p.currentRooms.some((x) => x.roomId === c.roomId));
  const nightsWords = nightsListWords;
  const stepWord = (stage: string) => STEP_NAMES[Number(stage.replace(/\D/g, "")) - 1] ?? stage;
  // Whether a holder's guest is in the hotel yet: until Check-in their booking only holds the room.
  const notArrived = (stage: string) => stage === "S3" || stage === "S4" || stage === "S5";
  // A room picked for one booking is not offered to another on a night they share (2026-11-28).
  const nightsOfKey = new Map<string, string[]>(rooms.flatMap((r) => r.heldBy.map((h) => [`${r.roomId}|${h.entryId}`, h.nightsInRoom] as [string, string[]])));
  const nightsMeet = (a: string[] = [], b: string[] = []) => a.some((n) => b.includes(n));
  return (
    <div className={`ext-taken${busy ? " busy" : ""}`} aria-busy={busy || undefined}>

      {rooms.map((r) => {
        const v = choice[r.roomId];
        return (
          <div key={r.roomId} className={`ext-taken-room${v ? " chosen" : ""}${ourMoves[r.roomId] ? " decided" : ""}`}>
            <div className="etr-head">
              <b>Room {r.roomNumber}</b>
              <span className="meta">{r.roomTypeName}</span>
              <span className="etr-taken">taken on {nightsWords(r.nights)}</span>
            </div>
            {v === "THEIRS" ? null : r.heldBy.map((h) => (
              <div key={h.entryId} className="etr-who">
                by <b>{h.guestName ?? h.entryId}</b>
                {h.partyName ? <span> · {h.partyName}</span> : null}
                <span className="meta">
                  {" "}
                  · {h.entryId} · at {stepWord(h.stage)}
                  {h.checkIn && h.checkOut ? ` · ${fmtDay(h.checkIn)} → ${fmtDay(h.checkOut)}` : ""}
                </span>
                {notArrived(h.stage) ? <span className="etr-notin">not arrived yet</span> : null}
              </div>
            ))}
            <Choice options={TAKEN_CHOICES} value={v ?? null} onChange={(w) => onChoice(r.roomId, w)} />
            {v === "OURS"
              ? (() => {
                  const kept = !!ourMoves[r.roomId];
                  // A room already kept for another of our guest's rooms is not offered again.
                  const open = free.filter((c) => !Object.entries(ourMoves).some(([fromId, toId]) => toId === c.roomId && fromId !== r.roomId));
                  const typeId = p.currentRooms.find((x) => x.roomId === r.roomId)?.roomTypeId ?? null;
                  const same = open.filter((c) => c.roomTypeId === typeId);
                  const other = open.filter((c) => c.roomTypeId !== typeId);
                  const draft = kept ? ourMoves[r.roomId]! : (oursTo[r.roomId] ?? "");
                  const to = free.find((c) => c.roomId === draft) ?? null;
                  return (
                    <>
                      <Mover
                        tone="ours"
                        name={ourGuest}
                        who="our guest, in house"
                        what={`moves out of Room ${r.roomNumber} on ${fmtDay(p.currentCheckOut)}, and sleeps ${nightsWords(p.extraNights)} in`}
                        to={to}
                        stays={r.heldBy.map((h) => `${h.guestName ?? h.entryId} keeps Room ${r.roomNumber} from ${fmtDay(h.nightsInRoom[0] ?? r.nights[0] ?? "")}, as booked`)}
                      />
                      {kept ? (
                        <div className="etr-kept" role="status">
                          <span>
                            <Icon name="check" /> <b>Kept.</b> Our guest moves to Room {to?.roomNumber ?? "—"} on {fmtDay(p.currentCheckOut)}, once the stay is extended. Nothing moves before then.
                          </span>
                          <Button kind="secondary" compact onClick={() => onKeepOurs(r.roomId, null)}>
                            Change
                          </Button>
                        </div>
                      ) : (
                        <div className="etr-swap">
                          <div className="field etr-field">
                            <label>
                              Our guest moves from Room {r.roomNumber} to, from {fmtDay(p.currentCheckOut)}
                            </label>
                            <select className="input" value={draft} onChange={(e) => setOursTo((cur) => ({ ...cur, [r.roomId]: e.target.value }))}>
                              <option value="">{open.length ? "Pick a free room…" : "No room is free on every night"}</option>
                              {same.map((c) => (
                                <option key={c.roomId} value={c.roomId}>
                                  Room {c.roomNumber} · {c.roomTypeName} · same type, keeps its rate
                                </option>
                              ))}
                              {other.map((c) => (
                                <option key={c.roomId} value={c.roomId}>
                                  Room {c.roomNumber} · {c.roomTypeName} · another type
                                </option>
                              ))}
                            </select>
                            {open.length ? (
                              <p className="sm meta">
                                {open.length === 1 ? `Only Room ${open[0].roomNumber} is` : `${open.length} rooms are`} free on every night from{" "}
                                {fmtDay(p.extraNights[0] ?? p.currentCheckOut)} to {fmtDay(p.extraNights[p.extraNights.length - 1] ?? p.currentCheckOut)}
                                {other.length ? " · for another type you choose its rate on Done" : ""}.
                                {open.length < rooms.filter((x) => !ourMoves[x.roomId]).length ? " For the other rooms, move their booking instead." : ""}
                              </p>
                            ) : null}
                          </div>
                          <Button
                            className={draft && !busy ? "go" : undefined}
                            state={draft && !busy ? "default" : "inert"}
                            title={draft ? undefined : "Pick a room for our guest first"}
                            onClick={() => onKeepOurs(r.roomId, draft)}
                          >
                            {to ? `Move our guest to Room ${to.roomNumber}` : "Move our guest to…"}
                          </Button>
                          <Help label="About moving our guest">
                            Nothing moves now: the move is part of the extension. Once the stay is extended, our guest moves to this room on {fmtDay(p.currentCheckOut)}, the morning the stay would have ended. The same type keeps its rate; for another type you choose on Done whether it keeps the guest&rsquo;s rate or takes its own.
                          </Help>
                        </div>
                      )}
                      {open.length === 0 && !kept ? (
                        <p className="stop-ink sm">
                          {free.length === 0 ? "No room is free for those nights." : "Every free room is already kept for another of our guest's rooms."} Move their booking instead, or try another check-out.
                        </p>
                      ) : null}
                    </>
                  );
                })()
              : null}
            {v === "THEIRS"
              ? (() => {
                  const movable = r.heldBy.filter((h) => h.swappable);
                  const legs = movable
                    .map((h) => ({ h, to: swapTo[`${r.roomId}|${h.entryId}`] ?? "" }))
                    .filter((x) => x.to)
                    .map((x) => ({ entryId: x.h.entryId, fromRoomId: r.roomId, toRoomId: x.to }));
                  const ready = legs.length > 0 && !busy;
                  return (
                    <div className="etr-theirs">
                      <table className="etr-ttable">
                        <tbody>
                          {[...r.heldBy].sort((a, b) => String(a.nightsInRoom[0] ?? "").localeCompare(String(b.nightsInRoom[0] ?? ""))).map((h) => {
                            const key = `${r.roomId}|${h.entryId}`;
                            const to = swapTo[key] ?? "";
                            const taken = new Set(
                              Object.entries(swapTo)
                                .filter(([k, val]) => val && k !== key && nightsMeet(nightsOfKey.get(k), h.nightsInRoom))
                                .map(([, val]) => val),
                            );
                            const open = h.rooms.filter((x) => !taken.has(x.roomId));
                            return (
                              <tr key={key}>
                                <td className="etr-t-who">
                                  <b>{h.guestName ?? h.entryId}</b>
                                  <span className="meta">
                                    {" "}
                                    · {[h.partyName, h.entryId, stepWord(h.stage)].filter(Boolean).join(" · ")}
                                  </span>
                                  {notArrived(h.stage) ? <span className="etr-notin">not arrived</span> : null}
                                </td>
                                <td className="etr-t-nights">{nightsWords(h.nightsInRoom.length ? h.nightsInRoom : r.nights)}</td>
                                <td className="etr-t-pick">
                                  {h.swappable ? (
                                    <select
                                      className="input"
                                      aria-label={`Move ${h.guestName ?? h.entryId} out of Room ${r.roomNumber} to`}
                                      value={to}
                                      onChange={(e) => setSwapTo((cur) => ({ ...cur, [key]: e.target.value }))}
                                    >
                                      <option value="">{open.length ? "Move to…" : "No room free"}</option>
                                      {open.map((x) => (
                                        <option key={x.roomId} value={x.roomId}>
                                          Room {x.roomNumber} · {x.roomTypeName}
                                          {x.sameType ? "" : " · another type"}
                                        </option>
                                      ))}
                                    </select>
                                  ) : (
                                    <span className="stop-ink sm" role="alert">
                                      {h.why}
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                      <div className="etr-swap">
                        <Button
                          compact
                          className={ready ? "go" : undefined}
                          state={ready ? "default" : "inert"}
                          title={legs.length ? undefined : "Pick a room for them first"}
                          onClick={() => onSwap(legs)}
                        >
                          {legs.length > 1 ? `Move ${legs.length} bookings` : "Move their booking"}
                        </Button>
                        <span className="meta sm">
                          Our guest keeps Room {r.roomNumber}
                          {r.heldBy.length > 1 ? ` once all ${r.heldBy.length} move` : ""}
                        </span>
                        <Help label="About moving their booking">
                          Each booking moves now, through the usual room move: it keeps its step, the same type keeps its price (another type asks), and its papers are made again and held for you to send. It stays moved even if this stay is not extended.
                        </Help>
                      </div>
                    </div>
                  );
                })()
              : null}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Layout 2 (2026-11-28, operator: "try to show this in a different efficient way … we could use icons or
 * boxes to group them … all the rooms"): the taken rooms down the side, the extra nights across, each
 * booking in the way a numbered box in its own colour on the nights it holds the room. A click on a box
 * opens that booking below — each of its rooms with a room to move it to — and one press moves every
 * booking picked, in one room move. The last column moves our guest out of the room instead.
 */
function TakenRoomsGrid({
  busy,
  p,
  rooms,
  onChoice,
  ourMoves,
  ourNights = {},
  onKeepOurs,
  onKeepOursNights,
  onSwap,
  onMakeRoom,
}: {
  busy?: boolean;
  ourGuest: string;
  p: StayExtensionPreview;
  rooms: StayExtensionTakenRoom[];
  choice: Record<string, TakenChoice>;
  onChoice: (roomId: string, v: TakenChoice) => void;
  ourMoves: Record<string, string>;
  /** Our guest's moves night by night: the taken room → night → the room they sleep in. */
  ourNights?: Record<string, Record<string, string>>;
  onKeepOurs: (fromRoomId: string, toRoomId: string | null) => void;
  onKeepOursNights?: (fromRoomId: string, byNight: Record<string, string> | null) => void;
  onSwap: (legs: RoomMoveLegInput[]) => void;
  /** Move the bookings in rooms our guest moves into, keeping our guest's picks (2026-11-28). */
  onMakeRoom?: (legs: RoomMoveLegInput[]) => void;
}) {
  type Holder = StayExtensionTakenRoom["heldBy"][number];
  const nights = useMemo(() => [...new Set(p.extraNights.map((n) => String(n).slice(0, 10)))].sort(), [p.extraNights]);
  // Every booking in the way, numbered in the order it first holds a room.
  const bookings = useMemo(() => {
    const by = new Map<string, { h: Holder; first: string; rooms: Array<{ room: StayExtensionTakenRoom; h: Holder }> }>();
    for (const r of rooms) {
      for (const h of r.heldBy) {
        const first = String(h.nightsInRoom[0] ?? r.nights[0] ?? "");
        const b = by.get(h.entryId) ?? { h, first, rooms: [] };
        b.rooms.push({ room: r, h });
        if (first < b.first) b.first = first;
        by.set(h.entryId, b);
      }
    }
    return [...by.values()].sort((a, b) => a.first.localeCompare(b.first) || String(a.h.guestName).localeCompare(String(b.h.guestName)));
  }, [rooms]);
  const noOf = new Map(bookings.map((b, i) => [b.h.entryId, i]));
  const [sel, setSel] = useState<string | null>(null);
  const open = bookings.find((b) => b.h.entryId === sel) ?? null;
  const [picks, setPicks] = useState<Record<string, string>>({});
  const keyOf = (roomId: string, entryId: string) => `${roomId}|${entryId}`;
  const nightsOfKey = new Map<string, string[]>(rooms.flatMap((r) => r.heldBy.map((h) => [keyOf(r.roomId, h.entryId), h.nightsInRoom] as [string, string[]])));
  const nightsMeet = (a: string[] = [], b: string[] = []) => a.some((n) => b.includes(n));
  // Night by night (2026-11-28): the rooms being set night by night, with the rooms picked so far ("" a
  // night still to pick; the room itself, our guest stays in it).
  const [nightEdit, setNightEdit] = useState<Record<string, Record<string, string>>>({});
  const decided = (r: StayExtensionTakenRoom) => !!ourMoves[r.roomId] || nightsCover(r, ourNights[r.roomId]);
  const takenOn = (r: StayExtensionTakenRoom, n: string) => r.heldBy.some((h) => h.nightsInRoom.includes(n)) || r.nights.some((x) => String(x).slice(0, 10) === n);
  /** Rooms another of our guest's rooms moves into — a room moved into holds one room's guests. */
  const usedBy = (roomId: string) => {
    const out = new Set<string>();
    for (const [f, t] of Object.entries(ourMoves)) if (f !== roomId) out.add(t);
    for (const [f, m] of Object.entries({ ...ourNights, ...nightEdit })) if (f !== roomId) for (const t of Object.values(m)) if (t && t !== f) out.add(t);
    return out;
  };
  const freeOn = (roomId: string, n: string) => {
    const used = usedBy(roomId);
    return p.candidates.filter(
      (c) => !used.has(c.roomId) && !p.currentRooms.some((x) => x.roomId === c.roomId) && (c.perNight ?? []).some((x) => String(x.date).slice(0, 10) === n && x.status === "FREE"),
    );
  };
  /** Nights of a room that nobody else holds and no room is free for our guest on. */
  const stuckNights = (r: StayExtensionTakenRoom) => nights.filter((n) => takenOn(r, n) && freeOn(r.roomId, n).length === 0);
  const startNights = (r: StayExtensionTakenRoom) => {
    const kept = ourNights[r.roomId];
    const whole = ourMoves[r.roomId];
    const seed: Record<string, string> = {};
    for (const n of nights) seed[n] = kept?.[n] ?? whole ?? (takenOn(r, n) ? "" : r.roomId);
    setNightEdit((cur) => ({ ...cur, [r.roomId]: seed }));
  };
  const stopNights = (roomId: string) =>
    setNightEdit((cur) => {
      if (!(roomId in cur)) return cur;
      const next = { ...cur };
      delete next[roomId];
      return next;
    });
  /** A pick sets that night alone (2026-11-28, operator: a room filling the nights after it was a bug). */
  const pickNight = (r: StayExtensionTakenRoom, n: string, to: string) => setNightEdit((cur) => ({ ...cur, [r.roomId]: { ...(cur[r.roomId] ?? {}), [n]: to } }));
  /**
   * Rooms another booking holds that night whose booking can make way (not yet arrived): our guest may
   * take one, and Keep these rooms then asks where that booking goes (2026-11-28).
   */
  const heldOn = (roomId: string, n: string) => {
    const used = usedBy(roomId);
    const byRoom = new Map<string, string[]>();
    let stuck = new Set<string>();
    for (const h of p.heldNights ?? []) {
      if (String(h.date).slice(0, 10) !== n) continue;
      if (!h.movable) stuck = new Set([...stuck, h.roomId]);
      else byRoom.set(h.roomId, [...(byRoom.get(h.roomId) ?? []), h.guestName ?? "another guest"]);
    }
    return p.candidates
      .filter((c) => byRoom.has(c.roomId) && !stuck.has(c.roomId) && !used.has(c.roomId) && !p.currentRooms.some((x) => x.roomId === c.roomId))
      .map((c) => ({ room: c, who: [...new Set(byRoom.get(c.roomId))].join(" and ") }));
  };
  const heldOnNight = (roomId: string, n: string) => (p.heldNights ?? []).some((h) => h.roomId === roomId && String(h.date).slice(0, 10) === n);
  // Keep these rooms with a reserved room in it: once the house answers with these moves, ask where
  // the booking in the way goes.
  const targets = p.takenTargets ?? [];
  const [askFor, setAskFor] = useState<string | null>(null);
  const [targetsOpen, setTargetsOpen] = useState(false);
  const movesSig = (list: Array<{ fromRoomId: string; toRoomId: string; nights?: string[] }>) =>
    list.map((m) => `${m.toRoomId}:${[...(m.nights ?? [])].map((x) => String(x).slice(0, 10)).sort().join(",")}`).sort().join("|");
  useEffect(() => {
    if (!askFor) return;
    const kept = ourNights[askFor];
    if (!kept) return;
    const byTo = new Map<string, string[]>();
    for (const [n, to] of Object.entries(kept)) if (to && to !== askFor) byTo.set(to, [...(byTo.get(to) ?? []), n]);
    const want = movesSig([...byTo].map(([toRoomId, ns]) => ({ fromRoomId: askFor, toRoomId, nights: ns })));
    if (movesSig(p.moves.filter((m) => m.fromRoomId === askFor)) !== want) return;
    if (targets.some((t) => t.ourRoomId === askFor)) setTargetsOpen(true);
    setAskFor(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askFor, p, ourNights]);
  const legs: RoomMoveLegInput[] = rooms
    .filter((r) => !decided(r))
    .flatMap((r) => r.heldBy.filter((h) => h.swappable && picks[keyOf(r.roomId, h.entryId)]).map((h) => ({ entryId: h.entryId, fromRoomId: r.roomId, toRoomId: picks[keyOf(r.roomId, h.entryId)]! })));
  const free: FreeRoom[] = p.candidates.filter((c) => c.selectable && !p.currentRooms.some((x) => x.roomId === c.roomId));
  const stepWord = (stage: string) => STEP_NAMES[Number(stage.replace(/\D/g, "")) - 1] ?? stage;
  const notArrived = (stage: string) => stage === "S3" || stage === "S4" || stage === "S5";
  const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  const roomNo = (id: string) => [...p.candidates, ...rooms.flatMap((r) => r.heldBy.flatMap((h) => h.rooms))].find((x) => x.roomId === id)?.roomNumber ?? "";
  const settled = rooms.filter((r) => decided(r) || r.heldBy.every((h) => picks[keyOf(r.roomId, h.entryId)])).length;

  return (
    <div className={`etg${busy ? " busy" : ""}`} aria-busy={busy || undefined}>
      <div className="etg-scroll">
        <table className="etg-table">
          <thead>
            <tr>
              <th className="etg-room" />
              {nights.map((n) => (
                <th key={n} className="etg-night">
                  <span>{weekday(n)}</span>
                  {fmtDay(n)}
                </th>
              ))}
              <th className="etg-ours">
                Or move our guest
                <Help label="About moving our guest">
                  Instead of moving their bookings, our guest moves out: into one room free on every extra night, from {fmtDay(p.currentCheckOut)}, or night by night, staying in their own room on the nights nobody else holds it. A room another booking holds that night can be taken too when that booking has not arrived: Keep these rooms then asks where their booking goes. The same type keeps its rate; for another type you choose on Done.
                </Help>
              </th>
            </tr>
          </thead>
          <tbody>
            {rooms.map((r) => {
              const ours = ourMoves[r.roomId] ?? "";
              const used = usedBy(r.roomId);
              const offered = free.filter((c) => !used.has(c.roomId));
              const draft = nightEdit[r.roomId];
              const kept = !draft && nightsCover(r, ourNights[r.roomId]) ? ourNights[r.roomId]! : null;
              const stuck = stuckNights(r);
              const canNights = !!onKeepOursNights && stuck.length === 0;
              const value = draft || kept ? NIGHTS : ours;
              const draftDone = !!draft && nights.every((n) => draft[n] !== "" && (!takenOn(r, n) || draft[n] !== r.roomId));
              const roomsIn = (m: Record<string, string>) => [...new Set(Object.values(m).filter((t) => t && t !== r.roomId))];
              return (
                <Fragment key={r.roomId}>
                <tr className={ours || kept ? "is-ours" : undefined}>
                  <th className="etg-room">
                    Room {r.roomNumber}
                    <span>{r.roomTypeName}</span>
                  </th>
                  {nights.map((n) => {
                    const h = r.heldBy.find((x) => x.nightsInRoom.includes(n));
                    if (!h) return <td key={n} className="etg-cell free" aria-label="free" />;
                    const i = noOf.get(h.entryId) ?? 0;
                    const to = picks[keyOf(r.roomId, h.entryId)];
                    return (
                      <td key={n} className="etg-cell">
                        <button
                          type="button"
                          className={`etg-box c${i % 6}${sel === h.entryId ? " on" : ""}${to ? " picked" : ""}`}
                          title={`${h.guestName ?? h.entryId} · ${stepWord(h.stage)} · Room ${r.roomNumber} on ${fmtDay(n)}${to ? ` · moves to Room ${roomNo(to)}` : ""}`}
                          onClick={() => setSel((cur) => (cur === h.entryId ? null : h.entryId))}
                        >
                          <b>{i + 1}</b>
                          {to ? <span>→{roomNo(to)}</span> : null}
                        </button>
                      </td>
                    );
                  })}
                  <td className="etg-ours">
                    {offered.length || ours || canNights || kept || draft ? (
                      <OursPick
                        roomNumber={r.roomNumber}
                        label={draft ? "Night by night" : kept ? `Night by night · ${plural(roomsIn(kept).length, "room")}` : ours ? `To Room ${roomNo(ours)}` : "Move our guest"}
                        set={!!(ours || kept || draft)}
                        ours={ours}
                        nights={value === NIGHTS}
                        offered={offered}
                        canNights={canNights || !!kept || !!draft}
                        onPick={(to) => {
                          stopNights(r.roomId);
                          onChoice(r.roomId, "OURS");
                          onKeepOurs(r.roomId, to);
                        }}
                        onNights={() => {
                          if (!draft) startNights(r);
                        }}
                        onNone={() => {
                          stopNights(r.roomId);
                          onKeepOurs(r.roomId, null);
                          onKeepOursNights?.(r.roomId, null);
                        }}
                      />
                    ) : (
                      <span className="etg-nofree" title={`No room is free for our guest on ${nightsListWords(stuck)}`}>
                        No room free on {nightsListWords(stuck)}
                      </span>
                    )}
                  </td>
                </tr>
                {draft || kept ? (
                  <tr className={`etg-nightrow${draft ? " editing" : ""}`}>
                    <th className="etg-room">
                      Our guest
                      <span>each night</span>
                    </th>
                    {nights.map((n) => {
                      const takenNight = takenOn(r, n);
                      if (!draft) {
                        const to = kept![n] ?? r.roomId;
                        const stays = to === r.roomId;
                        const inWay = !stays && targets.some((t) => t.roomId === to && t.nights.includes(n));
                        return (
                          <td key={n} className="etg-cell">
                            <span
                              className={`etg-np static${stays ? " stays" : ""}${inWay ? " held" : ""}`}
                              title={stays ? `Stays in Room ${r.roomNumber} on ${fmtDay(n)}` : inWay ? `Room ${roomNo(to)} on ${fmtDay(n)} — another booking is in it; move their booking` : `In Room ${roomNo(to)} on ${fmtDay(n)}`}
                            >
                              {stays ? r.roomNumber : roomNo(to)}
                            </span>
                          </td>
                        );
                      }
                      const pick = draft[n] ?? "";
                      return (
                        <td key={n} className="etg-cell">
                          <NightPick
                            night={n}
                            weekday={weekday(n)}
                            value={pick}
                            label={pick === "" ? "Choose" : pick === r.roomId ? r.roomNumber : roomNo(pick)}
                            own={!takenNight ? { roomId: r.roomId, roomNumber: r.roomNumber } : null}
                            options={freeOn(r.roomId, n)}
                            held={heldOn(r.roomId, n)}
                            onPick={(to) => pickNight(r, n, to)}
                          />
                        </td>
                      );
                    })}
                    <td className="etg-ours">
                      {draft ? (
                        <span className="etg-night-acts">
                          <Button
                            compact
                            className={draftDone ? "go" : undefined}
                            state={draftDone ? "default" : "inert"}
                            title={draftDone ? undefined : "Pick a room for every night that is taken"}
                            onClick={() => {
                              onChoice(r.roomId, "OURS");
                              onKeepOursNights?.(r.roomId, { ...draft });
                              stopNights(r.roomId);
                              if (Object.entries(draft).some(([n, to]) => to && to !== r.roomId && heldOnNight(to, n))) setAskFor(r.roomId);
                            }}
                          >
                            Keep these rooms
                          </Button>
                          <Button kind="quiet" compact onClick={() => stopNights(r.roomId)}>
                            Cancel
                          </Button>
                        </span>
                      ) : (
                        <Button kind="quiet" compact onClick={() => startNights(r)}>
                          Change
                        </Button>
                      )}
                    </td>
                  </tr>
                ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {free.length === 0 && nights.length ? (
        rooms.some((r) => stuckNights(r).length === 0) ? (
          <p className="sm etg-nofree-line">
            No room is free on every night from {fmtDay(nights[0])} to {fmtDay(nights[nights.length - 1])}. Our guest can move night by night (the last column), or move their bookings.
          </p>
        ) : (
          <p className="sm etg-nofree-line">
            Our guest can&rsquo;t move: no room is free on {nightsListWords([...new Set(rooms.flatMap((r) => stuckNights(r)))])}. Move their bookings, or pick an earlier check-out.
          </p>
        )
      ) : null}
      {targets.length ? (
        <div className="etg-targets" role="alert">
          <span>
            {targets.map((t) => `Room ${t.roomNumber} on ${nightsListWords(t.nights)} is ${t.heldBy.map((h) => h.guestName ?? h.entryId).join(" and ")}'s`).join(" · ")}. Move their booking so our guest can have it.
          </span>
          {onMakeRoom ? (
            <Button compact className="go" onClick={() => setTargetsOpen(true)}>
              {targets.reduce((k, t) => k + t.heldBy.length, 0) > 1 ? "Move their bookings" : "Move their booking"}
            </Button>
          ) : null}
        </div>
      ) : null}
      {targetsOpen && targets.length && onMakeRoom ? (
        <MakeRoomForOurGuest
          targets={targets}
          stepWord={stepWord}
          onClose={() => setTargetsOpen(false)}
          onMove={(legs) => {
            setTargetsOpen(false);
            onMakeRoom(legs);
          }}
        />
      ) : null}
      <div className="etg-legend" role="group" aria-label="Bookings in the way">
        {bookings.map((b, i) => {
          const picked = b.rooms.filter((x) => picks[keyOf(x.room.roomId, b.h.entryId)]).length;
          return (
            <button
              key={b.h.entryId}
              type="button"
              className={`etg-tag c${i % 6}${sel === b.h.entryId ? " on" : ""}`}
              aria-pressed={sel === b.h.entryId}
              onClick={() => setSel((cur) => (cur === b.h.entryId ? null : b.h.entryId))}
            >
              <b>{i + 1}</b>
              <span className="etg-name">{b.h.guestName ?? b.h.entryId}</span>
              <span className="etg-meta">
                {stepWord(b.h.stage)}
                {notArrived(b.h.stage) ? " · not arrived" : ""} · {b.rooms.length === 1 ? "1 room" : `${b.rooms.length} rooms`}
                {picked ? ` · ${picked} picked` : ""}
              </span>
            </button>
          );
        })}
      </div>

      {open ? (
        <div className={`etg-edit c${(noOf.get(open.h.entryId) ?? 0) % 6}`}>
          <div className="etg-edit-head">
            <b>{open.h.guestName ?? open.h.entryId}</b>
            <span className="meta">
              {[open.h.partyName, open.h.entryId, `at ${stepWord(open.h.stage)}`].filter(Boolean).join(" · ")}
            </span>
          </div>
          <div className="etg-edit-rows">
            {open.rooms.map(({ room: r, h }) => {
              const k = keyOf(r.roomId, h.entryId);
              const taken = new Set(
                Object.entries(picks)
                  .filter(([kk, v]) => v && kk !== k && nightsMeet(nightsOfKey.get(kk), h.nightsInRoom))
                  .map(([, v]) => v),
              );
              const opts = h.rooms.filter((x) => !taken.has(x.roomId));
              return (
                <label key={k} className={`etg-pick${decided(r) ? " off" : ""}`}>
                  <span>
                    Room <b>{r.roomNumber}</b> · {nightsListWords(h.nightsInRoom)}
                  </span>
                  {decided(r) ? (
                    <span className="meta sm">our guest moves out instead</span>
                  ) : h.swappable ? (
                    <select
                      className="input"
                      value={picks[k] ?? ""}
                      onChange={(e) => {
                        const v = e.target.value;
                        setPicks((cur) => ({ ...cur, [k]: v }));
                        if (v) onChoice(r.roomId, "THEIRS");
                      }}
                    >
                      <option value="">{opts.length ? "Move to…" : "No room free"}</option>
                      {opts.map((x) => (
                        <option key={x.roomId} value={x.roomId}>
                          Room {x.roomNumber} · {x.roomTypeName}
                          {x.sameType ? "" : " · another type"}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="stop-ink sm" role="alert">
                      {h.why}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        </div>
      ) : (
        <p className="meta sm etg-hint">Click a box to move that booking</p>
      )}

      <div className="etr-swap">
        <Button compact className={legs.length && !busy ? "go" : undefined} state={legs.length && !busy ? "default" : "inert"} title={legs.length ? undefined : "Pick a room for a booking first"} onClick={() => onSwap(legs)}>
          {legs.length > 1 ? `Move ${legs.length} picked` : "Move their booking"}
        </Button>
        <span className="meta sm">
          {settled} of {rooms.length} {rooms.length === 1 ? "room" : "rooms"} sorted
        </span>
        <Help label="About moving their bookings">
          Every booking picked moves now, in one room move: each keeps its step, the same type keeps its price (another type asks), and its papers are made again and held for you to send. They stay moved even if this stay is not extended. A room is our guest&rsquo;s once every booking in it has moved.
        </Help>
      </div>
    </div>
  );
}

/**
 * One night of our guest's move (2026-11-28, operator: "too big box, dropdown has an option called
 * pick"): a box the size of the grid's own boxes — the room that night, "Choose" in red while a taken
 * night has none — opening a short list: their own room when nobody holds it, then the rooms free
 * that night. A click on a room is the choice.
 */
function NightPick({
  night,
  weekday,
  value,
  label,
  own,
  options,
  held,
  onPick,
}: {
  night: string;
  weekday: string;
  value: string;
  label: string;
  own: { roomId: string; roomNumber: string } | null;
  options: FreeRoom[];
  /** Rooms another booking holds that night whose booking can make way. */
  held: Array<{ room: FreeRoom; who: string }>;
  onPick: (roomId: string) => void;
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const stays = !!own && value === own.roomId;
  const isHeld = held.some((h) => h.room.roomId === value);
  const pick = (roomId: string) => {
    onPick(roomId);
    setOpen(false);
    ref.current?.focus();
  };
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`etg-np${value === "" ? " unset" : stays ? " stays" : isHeld ? " held" : ""}${open ? " on" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Our guest on ${fmtDay(night)}: ${value === "" ? "no room chosen" : stays ? `stays in Room ${label}` : `Room ${label}`}`}
        onClick={() => setOpen((v) => !v)}
      >
        {label}
      </button>
      <PickPopover anchor={ref} open={open} onCancel={() => setOpen(false)} width={240} label={`Our guest on ${fmtDay(night)}`}>
        <div className="etg-np-head">
          {weekday} {fmtDay(night)}
        </div>
        <div className="etg-np-list" role="listbox" aria-label={`Rooms on ${fmtDay(night)}`}>
          {own ? (
            <button type="button" role="option" aria-selected={stays} className="etg-np-item" onClick={() => pick(own.roomId)}>
              Stays in Room {own.roomNumber}
              <span>their room</span>
            </button>
          ) : null}
          {options.map((c) => (
            <button key={c.roomId} type="button" role="option" aria-selected={value === c.roomId} className="etg-np-item" onClick={() => pick(c.roomId)}>
              Room {c.roomNumber}
              <span>{c.roomTypeName}</span>
            </button>
          ))}
          {held.length ? <div className="etg-np-sub">Reserved — their booking moves</div> : null}
          {held.map((h) => (
            <button key={h.room.roomId} type="button" role="option" aria-selected={value === h.room.roomId} className="etg-np-item held" onClick={() => pick(h.room.roomId)}>
              Room {h.room.roomNumber}
              <span>{h.who}&rsquo;s</span>
            </button>
          ))}
          {!own && options.length === 0 && held.length === 0 ? <p className="meta sm">No room is free that night.</p> : null}
        </div>
      </PickPopover>
    </>
  );
}

/**
 * Rooms our guest moves into that another booking holds on those nights (2026-11-28): where each of those
 * bookings goes for just those nights. The move is the governed room move — their booking walks its own
 * pass back to its step, the same type keeps its price, its papers are made again and held — and it stays
 * moved even if this stay is not extended. Our guest's picks are kept.
 */
function MakeRoomForOurGuest({
  targets,
  stepWord,
  onClose,
  onMove,
}: {
  targets: NonNullable<StayExtensionPreview["takenTargets"]>;
  stepWord: (stage: string) => string;
  onClose: () => void;
  onMove: (legs: RoomMoveLegInput[]) => void;
}) {
  const rows = targets.flatMap((t) => t.heldBy.map((h) => ({ t, h, k: `${t.roomId}|${h.entryId}` })));
  const [to, setTo] = useState<Record<string, string>>({});
  const meet = (a: string[], b: string[]) => a.some((n) => b.includes(n));
  const stuck = rows.find((x) => !x.h.swappable);
  const missing = rows.find((x) => x.h.swappable && !to[x.k]);
  const ready = rows.length > 0 && !stuck && !missing;
  const why = stuck
    ? `${stuck.h.guestName ?? stuck.h.entryId}'s booking can't move — pick another room for our guest on ${nightsListWords(stuck.t.nights)}`
    : missing
      ? `Pick a room for ${missing.h.guestName ?? missing.h.entryId}`
      : null;
  return (
    <DsDialog
      open
      closeX
      onClose={onClose}
      title={rows.length > 1 ? "Move their bookings for our guest" : "Move their booking for our guest"}
      footer={
        <>
          <span className="meta">{why ?? "Ready"}</span>
          <Button
            className={ready ? "go" : undefined}
            state={ready ? "default" : "inert"}
            title={why ?? undefined}
            onClick={() => onMove(rows.map((x) => ({ entryId: x.h.entryId, fromRoomId: x.t.roomId, toRoomId: to[x.k]!, nights: x.h.nightsInRoom })))}
          >
            {rows.length > 1 ? `Move ${rows.length} bookings` : "Move their booking"}
          </Button>
        </>
      }
    >
      <p className="meta">Each booking moves to another room for just those nights.</p>
      <div className="etg-mr">
        {rows.map((x) => {
          const taken = new Set(rows.filter((y) => y.k !== x.k && to[y.k] && meet(y.h.nightsInRoom, x.h.nightsInRoom)).map((y) => to[y.k]!));
          const opts = x.h.rooms.filter((r) => !taken.has(r.roomId));
          return (
            <div key={x.k} className="etg-mr-row">
              <div className="etg-mr-head">
                <b>Room {x.t.roomNumber}</b> · {nightsListWords(x.h.nightsInRoom.length ? x.h.nightsInRoom : x.t.nights)}
              </div>
              <div className="meta sm">
                {[x.h.guestName ?? x.h.entryId, x.h.partyName, x.h.entryId, stepWord(x.h.stage)].filter(Boolean).join(" · ")}
              </div>
              {x.h.swappable ? (
                <select
                  className="input"
                  aria-label={`Move ${x.h.guestName ?? x.h.entryId} to`}
                  value={to[x.k] ?? ""}
                  onChange={(e) => setTo((cur) => ({ ...cur, [x.k]: e.target.value }))}
                >
                  <option value="">Move them to…</option>
                  {opts.map((r) => (
                    <option key={r.roomId} value={r.roomId}>
                      Room {r.roomNumber} · {r.roomTypeName}
                      {r.sameType ? "" : " · another type"}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="stop-ink sm" role="alert">
                  {x.h.why}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </DsDialog>
  );
}

/**
 * Moving our guest out of a taken room (2026-11-28, operator: "instead of dropdown make it a button"): a
 * button naming what is chosen, opening a short menu — a room free on every extra night, Night by night,
 * and Don't move our guest once something is chosen.
 */
function OursPick({
  roomNumber,
  label,
  set,
  ours,
  nights,
  offered,
  canNights,
  onPick,
  onNights,
  onNone,
}: {
  roomNumber: string;
  label: string;
  set: boolean;
  ours: string;
  nights: boolean;
  offered: FreeRoom[];
  canNights: boolean;
  onPick: (roomId: string) => void;
  onNights: () => void;
  onNone: () => void;
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const act = (fn: () => void) => {
    fn();
    setOpen(false);
    ref.current?.focus();
  };
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`etg-ours-btn${set ? " set" : ""}${open ? " on" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Move our guest out of Room ${roomNumber}: ${label}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{label}</span>
        <Icon name="chev" className="etg-ours-chev" />
      </button>
      <PickPopover anchor={ref} open={open} onCancel={() => setOpen(false)} width={260} label={`Move our guest out of Room ${roomNumber}`}>
        <div className="etg-np-head">Our guest leaves Room {roomNumber}</div>
        <div className="etg-np-list" role="listbox" aria-label={`Where our guest goes from Room ${roomNumber}`}>
          {offered.length ? <div className="etg-np-sub plain">One room for every night</div> : null}
          {offered.map((c) => (
            <button key={c.roomId} type="button" role="option" aria-selected={ours === c.roomId} className="etg-np-item" onClick={() => act(() => onPick(c.roomId))}>
              Room {c.roomNumber}
              <span>{c.roomTypeName}</span>
            </button>
          ))}
          {canNights ? (
            <>
              {offered.length ? <div className="etg-np-sub plain">Or</div> : null}
              <button type="button" role="option" aria-selected={nights} className="etg-np-item" onClick={() => act(onNights)}>
                Night by night
                <span>a room for each night</span>
              </button>
            </>
          ) : null}
          {set ? (
            <button type="button" role="option" aria-selected={false} className="etg-np-item none" onClick={() => act(onNone)}>
              Don&rsquo;t move our guest
            </button>
          ) : null}
        </div>
      </PickPopover>
    </>
  );
}

/** The value of "Night by night…" in our guest's pick. */
const NIGHTS = "__NIGHTS__";

/** The way the taken rooms are drawn (see TAKEN_LAYOUT). */
const TakenRoomsView = TAKEN_LAYOUT === 2 ? TakenRoomsGrid : TakenRooms;

/** Who moves, in large type with a coloured edge: our guest (blue) or another guest's booking (amber). */
function Mover({
  tone,
  name,
  who,
  what,
  to,
  stays,
}: {
  tone: "ours" | "theirs";
  name: string;
  who: string;
  what: string;
  to: { roomNumber: string; roomTypeName: string | null } | null;
  stays: string[];
}) {
  return (
    <div className={`etr-mover ${tone}`} role="status">
      <span className="etr-mover-tag">{tone === "ours" ? "Our guest moves" : "Their booking moves"}</span>
      <span className="etr-mover-name">{name}</span>
      <span className="etr-mover-who">{who}</span>
      <span className="etr-mover-what">
        {what}{" "}
        {to ? (
          <b>
            Room {to.roomNumber}
            {to.roomTypeName ? ` · ${to.roomTypeName}` : ""}
          </b>
        ) : (
          <span className="etr-mover-pick">the room you pick below</span>
        )}
      </span>
      {stays.map((x) => (
        <span key={x} className="etr-mover-stays">
          <Icon name="check" /> {x}
        </span>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ once the nights are held */

type StepState = "done" | "now" | "later";

function ExtSteps({ steps }: { steps: Array<{ key: string; label: string; state: StepState; note?: ReactNode }> }) {
  return (
    <ol className="money-steps ext-steps">
      {steps.map((s, i) => (
        <li key={s.key} className={`money-step ${s.state === "now" ? "now" : s.state === "done" ? "done" : ""}`} aria-current={s.state === "now" ? "step" : undefined}>
          <span className="ms-n">{s.state === "done" ? <Icon name="check" /> : i + 1}</span>
          <span className="ext-step-label">{s.label}</span>
          {s.note ? <span className="meta ext-step-note">{s.note}</span> : null}
        </li>
      ))}
    </ol>
  );
}

function OpenExtension({ entry, req, fom, onChanged }: { entry: EntryDetail; req: StayExtensionRow; fom: boolean; onChanged?: () => void }) {
  const { session } = useSession();
  const { tz } = useHotelClock(30_000);
  const invalidate = useInvalidate(entry.id, onChanged);
  const ip = req.interimPayment;
  const currency = req.pricingPreview?.figures?.currency ?? "BTN";
  const nights = new Set(req.extraNights.map((n) => n.date)).size;
  const moves = req.pricingPreview?.moves ?? [];
  const pricing = req.pricingPreview?.pricing ?? null;

  const invoice = ip?.invoice ?? null;
  const sent = !!invoice?.dispatchedAt && invoice.state !== "SUPERSEDED";
  // Nothing asked now (2026-11-25): no bill, the extra nights paid at check-out.
  const atCheckout = !ip && req.pricingPreview?.payAt === "CHECKOUT";
  const paid = req.state === "PAID" || atCheckout;
  const replyAsked = useReplyAsked(entry.id, "INTERIM_INVOICE");
  const comms = useCommunications(entry.id);
  const comm = latestDispatched(comms.data?.items, "INTERIM_INVOICE", req.requestedAt);
  const answered = !!comm && replySettled(comm);
  const answerNeeded = replyAsked && sent && !answered && !paid;
  const payable = sent && !answerNeeded && !paid;

  const [paper, setPaper] = useState<PaperRef | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [extendOpen, setExtendOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);

  const cd = !paid ? countdownTo(req.holdExpiresAt) : null;
  // The nights hold for a day; the chip turns amber in its last three hours and red in its last hour.
  const leftMs = new Date(req.holdExpiresAt).getTime() - Date.now();
  const holdTone = leftMs < 3_600_000 ? "danger" : leftMs < 3 * 3_600_000 ? "warning" : "quiet";

  const commit = useMutation({
    mutationFn: () => commitStayExtension(session!, entry.id, req.id),
    onSuccess: (out) => {
      setExtendOpen(false);
      const o = out.outcome;
      if (o.walk.blocked) toast.warning(`The extension is recorded, but the booking stopped at ${o.walk.reachedStage}: ${o.walk.blocked.message}`, { duration: 14000 });
      else {
        // Nights already over when the stay was extended are posted with it (2026-12-04).
        const gone = out.nightsGone?.posted ?? [];
        toast.success(
          `The stay now ends on ${fmtDate(o.extension?.newCheckOutDate ?? req.newCheckOutDate)}. The papers were made again and kept for you to send.${
            gone.length ? ` ${capFirstDay(nightDaysWord(gone))} had already passed and ${gone.length === 1 ? "is" : "are"} on the bill now.` : ""
          }`,
          { duration: 12000 },
        );
      }
      if (out.nightsGone?.notPosted.length) {
        toast.warning(`${capFirstDay(nightDaysWord(out.nightsGone.notPosted))} could not be put on the bill — post ${out.nightsGone.notPosted.length === 1 ? "it" : "them"} in Night audit`, { duration: 14000 });
      }
      invalidate();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "The stay could not be extended"),
  });
  const cancel = useMutation({
    mutationFn: () => withdrawStayExtension(session!, entry.id, req.id),
    onSuccess: () => {
      setCancelOpen(false);
      toast.info("The extension is cancelled — the extra nights are back on sale");
      invalidate();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Couldn't cancel the extension"),
  });

  const steps = atCheckout
    ? [
        { key: "held", label: "Nights held", state: "done" as StepState },
        { key: "extend", label: "Stay extended", state: "now" as StepState },
      ]
    : [
    { key: "bill", label: "Bill made", state: "done" as StepState },
    { key: "sent", label: "Sent to the guest", state: (sent ? "done" : "now") as StepState },
    ...(replyAsked ? [{ key: "answer", label: "Their answer", state: (answered || paid ? "done" : sent ? "now" : "later") as StepState }] : []),
    { key: "paid", label: "Paid", state: (paid ? "done" : payable ? "now" : "later") as StepState },
    { key: "extend", label: "Stay extended", state: (paid ? "now" : "later") as StepState },
  ];

  const target: InvoiceSummary | null = invoice
    ? (entry.folio?.invoices?.find((i) => i.id === invoice.id) ?? {
        id: invoice.id,
        entryId: entry.id,
        folioId: entry.folio?.id ?? "",
        invoiceType: "INTERIM",
        state: invoice.state,
        dispatchedAt: invoice.dispatchedAt,
        dispatchedTo: invoice.dispatchedTo ?? null,
        createdAt: req.requestedAt,
      })
    : null;

  return (
    <>
      <StepCard
        title={`Extending to ${fmtDate(req.newCheckOutDate)}`}
       
        status={atCheckout ? "Paid at check-out — ready to extend" : paid ? "Paid — ready to extend" : sent ? "Bill sent — waiting for the payment" : "Bill made — not sent yet"}
        right={
          cd ? (
            <Chip tone={holdTone} title="The extra nights are kept for this guest until then; unpaid, they go back on sale">
              Nights held · {cd.text === "due now" ? "ending now" : cd.text.replace(/^in /, "")} left
            </Chip>
          ) : null
        }
      >
        <div className="ext-facts">
          <span>
            Check-out <b>{fmtDate(req.priorCheckOutDate)}</b> → <b>{fmtDate(req.newCheckOutDate)}</b> · {plural(nights, "more night")}
          </span>
          <span>
            {moves.length ? movesWords(moves, [...new Set(req.extraNights.map((n) => n.date))], req.priorCheckOutDate) : "The guests stay in their rooms"}
          </span>
          {pricing ? (
            <span>
              The stay {pricing.priorStayTotal != null ? `${money(pricing.priorStayTotal, currency)} → ` : ""}
              <b>{money(pricing.projectedStayTotal, currency)}</b>
            </span>
          ) : null}
          {!paid ? <span className="meta">Held until {fmtDateTime(req.holdExpiresAt, tz)}</span> : null}
        </div>

        <ExtSteps steps={steps} />

        {/* The thing to do now */}
        {!sent && ip ? (
          <div className="ext-now-box">
            <div className="ext-billrow">
              <span>
                <b>Mid-stay bill</b> <span className="mono">{invoice?.id}</span> · <b>{money(ip.dueNow ?? 0, currency)}</b> to pay now
              </span>
              <NotSentChip />
            </div>
            <div className="actbar">
              <Button className="go" onClick={() => setSendOpen(true)} state={target ? "default" : "inert"}>
                Send the bill
              </Button>
              {invoice ? (
                <Button kind="secondary" onClick={() => setPaper({ kind: "invoice", id: invoice.id, label: "Mid-stay bill for the extra nights" })}>
                  Preview
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {answerNeeded ? (
          <div className="ext-now-box">
            <AnswerLine entryId={entry.id} type="INTERIM_INVOICE" sinceIso={req.requestedAt} what="the bill" tz={tz} prominent />
          </div>
        ) : null}

        {payable && ip ? <PaymentBox entry={entry} req={req} tz={tz} onDone={invalidate} onLater={() => setLaterOpen(true)} /> : null}

        {paid ? (
          <div className="ext-now-box">
            {atCheckout ? (
              <div className="notice" role="status">
                <span>
                  <b>Nothing is taken now</b>
                  <span className="rest"> — the extra nights are paid at check-out. Extend the stay to move the check-out.</span>
                </span>
              </div>
            ) : (
              <div className="notice paid" role="status">
                <span className="paid-mark">✓</span>
                <span>
                  <b>{money(ip?.receivedAgainstAsk ?? 0, currency)} received</b>
                  <span className="rest"> — the extra nights are paid. Extend the stay to move the check-out.</span>
                </span>
              </div>
            )}
            <div className="actbar ext-go">
              {!fom ? <span className="meta">The FOM extends the stay</span> : null}
              <Button className={fom ? "go" : undefined} state={fom ? "default" : "inert"} onClick={() => setExtendOpen(true)}>
                Extend the stay
              </Button>
            </div>
          </div>
        ) : null}

        {sent && !paid ? (
          <p className="meta ext-sentline">
            Sent{invoice?.dispatchedTo ? ` to ${invoice.dispatchedTo}` : ""} {fmtDateTime(invoice?.dispatchedAt, tz)} ·{" "}
            <Button kind="quiet" compact onClick={() => invoice && setPaper({ kind: "invoice", id: invoice.id, label: "Mid-stay bill for the extra nights" })}>
              See the bill
            </Button>
          </p>
        ) : null}

        {fom ? (
          <div className="ext-cancel">
            <Button kind="quiet" compact onClick={() => setCancelOpen(true)}>
              Cancel the extension
            </Button>
          </div>
        ) : null}
      </StepCard>

      <PaperDrawer paper={paper} onClose={() => setPaper(null)} />
      {sendOpen && target ? (
        <InvoiceSendDialog
          entry={entry}
          target={target}
          onClose={() => setSendOpen(false)}
          onSent={() => {
            setSendOpen(false);
            invalidate();
          }}
        />
      ) : null}
      {laterOpen && ip ? <PayLaterDialog requestId={ip.id} tz={tz} onClose={() => setLaterOpen(false)} onDone={invalidate} /> : null}

      <DsDialog
        open={extendOpen}
        closeX
        onClose={() => setExtendOpen(false)}
        busy={commit.isPending}
        title="Extend the stay"
        caseLines={[`Check-out ${fmtDate(req.priorCheckOutDate)} → ${fmtDate(req.newCheckOutDate)}`]}
        footer={
          <>
            <Button kind="quiet" state={commit.isPending ? "inert" : "default"} onClick={() => setExtendOpen(false)}>
              Not now
            </Button>
            <Button className="go" state={commit.isPending ? "working" : "default"} workingLabel="Extending…" onClick={() => commit.mutate()}>
              Extend the stay
            </Button>
          </>
        }
      >
        <ul className="ext-list">
          <li>The booking now ends on {fmtDate(req.newCheckOutDate)}, and the night audit charges the extra {nights === 1 ? "night" : "nights"}.</li>
          <li>{moves.length ? `The guest moves: ${movesWords(moves, [...new Set(req.extraNights.map((n) => n.date))], req.priorCheckOutDate)} — hand over the new key on each day they move.` : "Nobody moves rooms."}</li>
          <li>The quotation and the confirmation voucher are made again for the new dates and kept for you to send. Nothing goes to the guest now.</li>
        </ul>
      </DsDialog>

      <DsDialog
        open={cancelOpen}
        closeX
        onClose={() => setCancelOpen(false)}
        busy={cancel.isPending}
        title="Cancel the extension?"
        footer={
          <>
            <Button kind="quiet" state={cancel.isPending ? "inert" : "default"} onClick={() => setCancelOpen(false)}>
              Keep it
            </Button>
            <Button kind="danger" state={cancel.isPending ? "working" : "default"} workingLabel="Cancelling…" onClick={() => cancel.mutate()}>
              Cancel the extension
            </Button>
          </>
        }
      >
        <p>
          The extra nights go back on sale and the bill for them is withdrawn. The check-out stays {fmtDate(req.priorCheckOutDate)}.
          {paid || (ip?.receivedAgainstAsk ?? 0) > 0 ? " Money already taken stays on the guest's bill, for check-out." : ""}
        </p>
      </DsDialog>
    </>
  );
}

function PaymentBox({ entry, req, tz, onDone, onLater }: { entry: EntryDetail; req: StayExtensionRow; tz: string; onDone: () => void; onLater: () => void }) {
  const { session } = useSession();
  const ip = req.interimPayment!;
  const currency = req.pricingPreview?.figures?.currency ?? "BTN";
  const partly = ip.receivedAgainstAsk > 0;
  const [amount, setAmount] = useState(partly ? "" : String(ip.dueNow ?? ""));
  const [mode, setMode] = useState<AdvancePaymentMode | "">("");
  const bank = useBankEntry();
  const overdue = !!ip.dueBy && new Date(ip.dueBy).getTime() < Date.now();
  const pay = useMutation({
    mutationFn: () => recordInterimPayment(session!, ip.id, { amount: Number(amount), paymentMethod: mode || undefined, ...bank.body(mode) }),
    onSuccess: (out) => {
      toast.success(out.paidInFull ? `Paid — ${money(out.receivedAgainstAsk, currency)} received. Now extend the stay.` : `${money(Number(amount), currency)} received · ${money(out.remaining, currency)} still to come`);
      setAmount("");
      onDone();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "The payment could not be recorded"),
  });
  const ready = Number(amount) > 0 && !!mode && !bank.missing(mode);
  void entry;
  return (
    <div className="ext-now-box answer-due balance-due">
      <span className="due-head">Take the payment for the extra nights</span>
      <span className="balance-figure">
        <strong>{money(ip.dueNow ?? 0, currency)}</strong> to pay now
        {partly ? <span className="sm"> · {money(ip.receivedAgainstAsk, currency)} of it received</span> : null}
      </span>
      {ip.dueBy ? (
        <span className={overdue ? "stop-ink sm" : "sm"}>
          {ip.promiseKind === "BY_DATE" ? "The guest said they will pay by" : "Due by"} {fmtDateTime(ip.dueBy, tz)}
          {overdue ? " — it is overdue" : " · a reminder is set"}
          {ip.promiseNote ? ` · “${ip.promiseNote}”` : ""}
        </span>
      ) : null}
      <div className="form3 balance-pay">
        <div className="field">
          <label>Amount received</label>
          <input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </div>
        <div className="field">
          <label>How it was paid</label>
          <select className="input" value={mode} onChange={(e) => setMode(e.target.value as AdvancePaymentMode | "")}>
            <option value="">choose…</option>
            {ADVANCE_PAYMENT_MODES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </div>
        <div className="wide">
          <BankFields entry={bank} method={mode} />
        </div>
      </div>
      <div className="actbar">
        <Button
          className={ready ? "go" : undefined}
          state={pay.isPending ? "working" : ready ? "default" : "inert"}
          workingLabel="Recording…"
          title={ready ? undefined : !mode ? "choose how it was paid" : (bank.missing(mode) ?? "type the amount")}
          onClick={() => pay.mutate()}
        >
          Record the payment
        </Button>
        <Button kind="secondary" onClick={onLater}>
          They&rsquo;ll pay later
        </Button>
      </div>
    </div>
  );
}

function PayLaterDialog({ requestId, tz, onClose, onDone }: { requestId: string; tz: string; onClose: () => void; onDone: () => void }) {
  const { session } = useSession();
  const [when, setWhen] = useState("");
  const [note, setNote] = useState("");
  const save = useMutation({
    mutationFn: () => recordInterimPromise(session!, requestId, { kind: "BY_DATE", promisedBy: when ? new Date(when).toISOString() : undefined, note: note.trim() || undefined }),
    onSuccess: (r) => {
      toast.success(`Noted — a reminder is set for ${fmtDateTime(r.promisedBy, tz)}`);
      onDone();
      onClose();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Couldn't note it"),
  });
  return (
    <DsDialog
      open
      closeX
      onClose={onClose}
      busy={save.isPending}
      title="When will they pay?"
      footer={
        <>
          <Button kind="quiet" state={save.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button className={when ? "go" : undefined} state={save.isPending ? "working" : when ? "default" : "inert"} workingLabel="Saving…" onClick={() => save.mutate()}>
            Save
          </Button>
        </>
      }
    >
      <p className="sm">The reminder moves to this time and the bill prints it. It must be before the nights&rsquo; hold ends.</p>
      <div className="field">
        <label>They will pay by</label>
        <DateTimeInput value={when} onChange={(e) => setWhen(e.target.value)} />
      </div>
      <div className="field">
        <label>What they said · optional</label>
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. a transfer after lunch" />
      </div>
    </DsDialog>
  );
}

/* ------------------------------------------------------------------ earlier ones */

const ENDED_WORDS: Record<string, { label: string; tone: "success" | "quiet" | "danger" }> = {
  COMMITTED: { label: "Extended", tone: "success" },
  WITHDRAWN: { label: "Cancelled", tone: "quiet" },
  LAPSED: { label: "Not paid in time", tone: "danger" },
};

function EarlierExtensions({ rows }: { rows: StayExtensionRow[] }) {
  return (
    <StepCard title="Earlier extensions" quiet>
      <table className="table">
        <tbody>
          {rows.map((r) => {
            const w = ENDED_WORDS[r.state] ?? { label: r.state, tone: "quiet" as const };
            return (
              <tr key={r.id}>
                <td>
                  <Chip tone={w.tone}>{w.label}</Chip>
                </td>
                <td>
                  Check-out {fmtDate(r.priorCheckOutDate)} → {fmtDate(r.newCheckOutDate)}
                </td>
                <td className="meta">{fmtDate((r.committedAt ?? r.closedAt ?? r.requestedAt).slice(0, 10))}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </StepCard>
  );
}

/**
 * The rate of each room our guest moves into that is another type (2026-11-25, operator): keep the
 * rate the guest has, or the new room's own rate — every figure the server's, nothing chosen until the
 * desk chooses. Keeping a rate under the new type's minimum is the GM's or an admin's.
 */
function RateChoiceDialog({
  moves,
  currency,
  initial,
  extraNights,
  gm,
  typeNameOf,
  onClose,
  onDone,
}: {
  moves: StayExtensionPreview["moves"];
  currency: string | undefined;
  initial: Record<string, "KEEP" | "OWN">;
  extraNights: string[];
  gm: boolean;
  typeNameOf: (roomId: string) => string | null;
  onClose: () => void;
  onDone: (picked: Record<string, "KEEP" | "OWN">) => void;
}) {
  const [picked, setPicked] = useState<Record<string, "KEEP" | "OWN">>(() => {
    const out: Record<string, "KEEP" | "OWN"> = {};
    for (const m of moves) {
      const k = rateKey(m.fromRoomId, m.toRoomId);
      if (initial[k]) out[k] = initial[k]!;
    }
    return out;
  });
  const shutKeep = (m: StayExtensionPreview["moves"][number]) => m.fromRate == null || (m.keepFloor != null && !gm);
  const missing = moves.find((m) => {
    const k = rateKey(m.fromRoomId, m.toRoomId);
    return !picked[k] || (picked[k] === "KEEP" && shutKeep(m));
  });
  const allNights = new Set(extraNights.map((n) => String(n).slice(0, 10))).size;
  return (
    <DsDialog
      open
      closeX
      onClose={onClose}
      title={moves.length === 1 ? "The rate for the room that changes type" : "The rate for each room that changes type"}
      footer={
        <>
          <span className="meta">{missing ? `Choose a rate for Room ${missing.toRoomNumber}` : "All chosen"}</span>
          <Button
            className={missing ? undefined : "go"}
            state={missing ? "inert" : "default"}
            title={missing ? `Choose a rate for Room ${missing.toRoomNumber}` : undefined}
            onClick={() => onDone(picked)}
          >
            Go on
          </Button>
        </>
      }
    >
      <p className="meta">A night, before service charge and GST.</p>
      <div className="rate-choices">
        {moves.map((m) => {
          const toType = typeNameOf(m.toRoomId);
          const fromType = typeNameOf(m.fromRoomId);
          const keepShut = shutKeep(m);
          const k = rateKey(m.fromRoomId, m.toRoomId);
          const some = (m.nights?.length ?? 0) > 0 && m.nights!.length < allNights;
          return (
            <div key={k} className="rate-choice">
              <div className="rc-head">
                <b>Room {m.fromRoomNumber}</b>
                {fromType ? <span className="meta"> {fromType}</span> : null}
                <span aria-hidden> → </span>
                <b>Room {m.toRoomNumber}</b>
                {toType ? <span className="meta"> {toType}</span> : null}
                {some ? <span className="meta"> · on {nightsListWords(m.nights!)}</span> : null}
              </div>
              <div className="rc-options" role="radiogroup" aria-label={`Rate for Room ${m.toRoomNumber}`}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={picked[k] === "KEEP"}
                  className={`rc-option${picked[k] === "KEEP" ? " on" : ""}`}
                  disabled={keepShut}
                  onClick={() => setPicked((cur) => ({ ...cur, [k]: "KEEP" }))}
                >
                  <span className="rc-dot" aria-hidden />
                  <span className="rc-words">
                    <b>Keep {m.fromRate != null ? money(m.fromRate, currency) : "their rate"}</b>
                    <span>the rate the guest has now</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={picked[k] === "OWN"}
                  className={`rc-option${picked[k] === "OWN" ? " on" : ""}`}
                  onClick={() => setPicked((cur) => ({ ...cur, [k]: "OWN" }))}
                >
                  <span className="rc-dot" aria-hidden />
                  <span className="rc-words">
                    <b>{m.toRate != null ? money(m.toRate, currency) : "Its own rate"}</b>
                    <span>{toType ? `the ${toType}'s own rate` : "the room's own rate"}</span>
                  </span>
                </button>
              </div>
              {m.keepFloor != null ? (
                <p className={keepShut ? "stop-ink sm" : "warn-ink sm"} role={keepShut ? "alert" : undefined}>
                  Keeping {money(m.fromRate ?? 0, currency)} is below the {toType ?? "room type"}&rsquo;s minimum of {money(m.keepFloor, currency)}
                  {keepShut ? " — only the GM or an admin may keep it." : " — kept on your authority."}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </DsDialog>
  );
}
