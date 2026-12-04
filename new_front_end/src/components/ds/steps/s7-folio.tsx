"use client";

/**
 * Stay — the folio and what goes onto it (SS03 amendment T1, T3; prototype `V16.stayBase`,
 * `V16.postOpen`).
 *
 * The folio is the destination: the ledger itself (the old table, which folds each charge's
 * service charge and GST under it and slices by room or space), the backend's own totals, the
 * interim statement. "Post a charge" is shaped as a till's message — outlet · chit · when it was
 * consumed · room · amount — and keyed at the desk until the outlets are integrated. A correction
 * and a credit note are the only other ways a line is added. Nothing here adds money up.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button, Chip } from "@/design-system";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { useSession } from "@/hooks/use-session";
import { getFolioDocuments } from "@/lib/api/documents";
import { getBillingSummary } from "@/lib/api/entries";
import { correctFolioCharge, postCreditNote, postFolioCharge, type SettledCorrectionOutcome } from "@/lib/api/in-stay";
import { askChargeCorrection } from "@/lib/api/charge-corrections";
import { getFolioDayLines, getFolioDays, sliceKey, type FolioSlice } from "@/lib/api/folio-days";
import { fmtDay, money, plural } from "@/lib/ds/format";
import {
  FolioLinesTable,
  chargeTargetSpaces,
  filterLinesByTab,
  isTaxCompanion,
  roomTabsFor,
  spaceNamesFromAllocations,
  spaceTabsFor,
  splitChargeTarget,
  type FolioTab,
} from "@/components/desk/workspace/folio-lines";
import type { EntryDetail, FolioLineSummary } from "@/types/api";
import {
  Choice,
  DsDialog,
  Fact,
  Facts,
  Live,
  PaperDrawer,
  StepCard,
  Tool,
  atLeast,
  toastRefusal,
  useRefreshEntry,
  useStepMode,
  type PaperRef,
} from "./kit";
import { WideDialog } from "./s6-shared";
import { Help } from "@/components/ds/help";
import { DateInput, TimeInput, timeInWords } from "@/components/ds/date-input";
import { getPayer } from "@/lib/api/payer";
import { payerWord } from "./s7-desk";
import { useBookedBy } from "./s8-parts";
import { RefundDialog, type RefundTarget } from "./refund-card";

/**
 * What the charge was, asked in the outlet's own words (2026-10-29, operator: "simply saying 'what' is
 * confusing"). The words go on the bill's line after the outlet and the chit.
 */
const WHAT_WORDS: Record<string, readonly [string, string]> = {
  restaurant: ["What was ordered", "dinner · 2 covers"],
  bar: ["What was ordered", "2 × beer, 1 × juice"],
  roomservice: ["What was ordered", "club sandwich, 1 coffee"],
  minibar: ["What was taken", "2 × Mineral water 1L, 1 × Beer · Druk 11000"],
  laundry: ["What was washed or pressed", "3 shirts washed, 1 suit pressed"],
  transport: ["Where to", "airport drop · Paro"],
  conference: ["What it was for", "Hall A · half day, coffee break for 20"],
  shop: ["What was bought", "1 scarf"],
  other: ["What it was for", "late check-out · 3 hours"],
};

/** One numbered question of the charge form — a tick once it is answered (the advance box's look). */
function ChargeStep({ n, done, title, help, children }: { n: number; done: boolean; title: string; help?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className={`qstep${done ? " done" : ""}`}>
      <span className="qn" aria-hidden="true">
        {done ? "✓" : n}
      </span>
      <div>
        <div className="qstep-title">
          {title}
          {help}
        </div>
        {children}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ vocabulary */

/** The outlets a charge comes from (T1). The backend knows three kinds of charge; the outlet
 *  decides which, and names itself on the line. */
export const OUTLETS = [
  { id: "restaurant", label: "Restaurant", lineType: "F_AND_B", prefix: "R" },
  { id: "bar", label: "Bar", lineType: "F_AND_B", prefix: "B" },
  { id: "roomservice", label: "Room service", lineType: "F_AND_B", prefix: "RS" },
  { id: "minibar", label: "Minibar", lineType: "F_AND_B", prefix: "MB" },
  { id: "laundry", label: "Laundry", lineType: "SERVICE", prefix: "L" },
  { id: "transport", label: "Transport", lineType: "SERVICE", prefix: "T" },
  { id: "conference", label: "Conference and events", lineType: "SERVICE", prefix: "C" },
  { id: "shop", label: "Shop", lineType: "OTHER", prefix: "S" },
  { id: "other", label: "Something else", lineType: null, prefix: "X" },
] as const;
export type OutletId = (typeof OUTLETS)[number]["id"];

const KIND_WORD: Record<string, string> = {
  ROOM_CHARGE: "Room",
  F_AND_B: "Food and beverage",
  SERVICE: "Service",
  OTHER: "Other",
  CREDIT_NOTE: "Credit note",
};
const KINDS = [
  ["F_AND_B", "Food and beverage"],
  ["SERVICE", "Service"],
  ["OTHER", "Other"],
] as const;
type Kind = (typeof KINDS)[number][0];

const FOLIO_WORD: Record<string, string> = {
  PROVISIONAL: "not live yet",
  LIVE: "live",
  OUTSTANDING: "owing",
  SETTLED: "settled",
  CLOSED: "closed",
};

/* ------------------------------------------------------------------ shared reads */

export function useBillingSummary(entry: EntryDetail) {
  const { session } = useSession();
  return useQuery({
    queryKey: ["billing-summary", entry.id, entry.updatedAt],
    queryFn: () => getBillingSummary(session!, entry.id),
    enabled: !!session && !!entry.folio?.id,
    refetchInterval: 30_000,
  });
}

/** Every room the plan ever held (a vacated room's minibar is still real), numbered. */
export function useChargeTargets(entry: EntryDetail) {
  return useMemo(() => {
    const byRoom = new Map<string, string>();
    for (const a of entry.roomAssignments ?? []) if (!byRoom.has(a.roomId)) byRoom.set(a.roomId, a.room?.roomNumber ?? a.roomId.slice(0, 6));
    const rooms = Array.from(byRoom, ([roomId, roomNumber]) => ({ roomId, roomNumber })).sort((a, b) =>
      a.roomNumber.localeCompare(b.roomNumber, "en", { numeric: true }),
    );
    const spaces = chargeTargetSpaces(entry.spaceAllocations);
    return { rooms, spaces, roomNumberById: byRoom, spaceNameById: spaceNamesFromAllocations(entry.spaceAllocations) };
  }, [entry.roomAssignments, entry.spaceAllocations]);
}

/** "for Room 201" / "for Hall A" / "for the booking itself". */
function targetWord(line: { roomId?: string | null; spaceId?: string | null }, t: ReturnType<typeof useChargeTargets>) {
  if (line.roomId) return `Room ${t.roomNumberById.get(line.roomId) ?? "?"}`;
  if (line.spaceId) return t.spaceNameById.get(line.spaceId) ?? "the space";
  return "no room or space";
}

/** The one place a charge is filed against a room, a space, or neither — same list, same values
 *  (`room:<id>` / `space:<id>`) as the old desk's select. */
const PICK_FIRST = "__pick__";
const WHOLE_BOOKING = "__whole__";

/**
 * The room a charge is for. With `pickFirst` it starts empty and asks to be picked (2026-11-10,
 * operator: "show an empty field in the room section where it should prompt the user to pick one
 * first"); no room at all is then a choice of its own, never a default.
 */
function TargetSelect({
  value,
  onChange,
  targets,
  pickFirst,
}: {
  value: string;
  onChange: (v: string) => void;
  targets: ReturnType<typeof useChargeTargets>;
  pickFirst?: { picked: boolean; onPicked: () => void };
}) {
  const shown = pickFirst ? (pickFirst.picked ? value || WHOLE_BOOKING : PICK_FIRST) : value;
  return (
    <select
      className={`input${pickFirst && !pickFirst.picked ? " pick-first" : ""}`}
      value={shown}
      aria-label="The room"
      onChange={(e) => {
        const v = e.target.value;
        if (v === PICK_FIRST) return;
        onChange(v === WHOLE_BOOKING ? "" : v);
        pickFirst?.onPicked();
      }}
    >
      {pickFirst ? (
        <>
          {!pickFirst.picked ? (
            <option value={PICK_FIRST} disabled>
              Pick the room…
            </option>
          ) : null}
          <option value={WHOLE_BOOKING}>No room · the whole booking</option>
        </>
      ) : (
        <option value="">No room / space</option>
      )}
      {targets.rooms.map((r) => (
        <option key={r.roomId} value={`room:${r.roomId}`}>
          Room {r.roomNumber}
        </option>
      ))}
      {targets.spaces.length ? (
        <optgroup label="Spaces">
          {targets.spaces.map((sp) => (
            <option key={sp.spaceId} value={`space:${sp.spaceId}`}>
              {sp.spaceName}
            </option>
          ))}
        </optgroup>
      ) : null}
    </select>
  );
}

/* ------------------------------------------------------------------ the folio */

export function FolioCard({
  entry,
  onTab,
  onInterimPayment,
  target,
  setTarget,
}: {
  entry: EntryDetail;
  onTab: (target: string) => void;
  onInterimPayment: () => void;
  /** The room or space the next charge goes to — an open tab on the folio. */
  target: string;
  setTarget: (v: string) => void;
}) {
  const { session } = useSession();
  const { past } = useStepMode();
  const folio = entry.folio ?? null;
  const lines = folio?.lines ?? [];
  const billing = useBillingSummary(entry);
  const f = billing.data?.folio ?? null;
  const cur = billing.data?.currency ?? lines[0]?.currency ?? "BTN";
  const targets = useChargeTargets(entry);
  const elevated = atLeast(session?.actorLevel, "L2");
  const folioLive = folio?.state === "LIVE";

  const docs = useQuery({
    queryKey: ["folio-documents", entry.id, entry.currentStage, folio?.state ?? null],
    queryFn: () => getFolioDocuments(session!, entry.id),
    enabled: !!session && !!folio && folio.state !== "PROVISIONAL",
  });
  const interim = docs.data?.documents.find((d) => d.kind === "interim-statement") ?? null;
  const [paper, setPaper] = useState<PaperRef | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const [crediting, setCrediting] = useState(false);
  // One Post a charge, inside the bill (2026-10-29, operator: "post charge needs one concrete button
  // which is prominent, maybe inside the folio section") — where it's from is the form's first question.
  const [charging, setCharging] = useState(false);

  return (
    <StepCard
      flow="folio"
      title={`The folio · ${FOLIO_WORD[folio?.state ?? ""] ?? "not open"}`}
      right={f ? <Chip tone="quiet">{plural(f.lineCount, "line")}</Chip> : null}
      meta="A charge on the bill is never edited — a correction adds a line beside it that puts it right, and its service charge and GST move with it. Every charge gets its service charge and GST on lines of their own."
    >
      {!folio ? (
        <span className="meta">No folio on this booking.</span>
      ) : (
        <>
          <Tool inert={false}>
            <FolioLinesTable
              entryId={entry.id}
              folioId={folio.id}
              roomNumberById={targets.roomNumberById}
              perRoomCharges={f?.perRoomCharges ?? null}
              perSpaceCharges={f?.perSpaceCharges ?? null}
              spaceNameById={targets.spaceNameById}
              unassignedCharges={f?.unassignedCharges ?? null}
              chargeBreakdown={f?.chargeBreakdown ?? null}
              balance={folio.outstandingBalance ?? null}
              currency={cur}
              emptyText="Nothing posted yet · the room charge posts with each night's audit"
              onTabChange={(t: FolioTab) => onTab(typeof t === "string" ? "" : "spaceId" in t ? `space:${t.spaceId}` : `room:${t.roomId}`)}
            />
          </Tool>
          <div className="row-acts" style={{ marginTop: 8, justifyContent: "space-between", alignItems: "baseline" }}>
            <span className="meta">
              received {money(f?.paymentsReceived ?? null, cur)}
              {f?.refunded ? ` · refunded ${money(f.refunded, cur)}` : ""}
              {f?.writtenOff ? ` · written off ${money(f.writtenOff, cur)}` : ""} · balance {money(f?.outstandingBalance ?? folio.outstandingBalance ?? null, cur)}
            </span>
            <span>
              <span className="meta">billed so far </span>
              <b className="money">{money(f?.billedSoFar ?? null, cur)}</b>
            </span>
          </div>
          <div className="folio-acts">
            <Live>
              <Button
                className={folioLive ? "go" : undefined}
                icon="pen"
                state={folioLive ? "default" : "inert"}
                reason={folioLive ? undefined : "charges post once the folio is live — at check-in"}
                onClick={() => setCharging(true)}
              >
                Post a charge
              </Button>
            </Live>
            <Button
              kind="secondary"
              icon="file"
              state={interim?.available ? "default" : "inert"}
              reason={interim && !interim.available ? interim.unavailableReason ?? undefined : undefined}
              onClick={() =>
                setPaper({ kind: "folio", entryId: entry.id, doc: "interim-statement", label: interim?.title ?? "Interim statement", refreshKey: entry.updatedAt })
              }
            >
              Interim statement
            </Button>
            <Live>
              <Button kind="secondary" onClick={onInterimPayment}>
                Interim payment
              </Button>
              <Button
                kind="secondary"
                state={folioLive ? "default" : "inert"}
                title={folioLive ? undefined : "the folio takes corrections while it is live"}
                onClick={() => setCorrecting(true)}
              >
                Correct a charge
              </Button>
              <Button
                kind="secondary"
                state={elevated && folioLive ? "default" : "inert"}
                reason={elevated ? undefined : "a credit note is the FOM's"}
                title={folioLive ? undefined : "the folio takes credit notes while it is live"}
                onClick={() => setCrediting(true)}
              >
                Credit note
              </Button>
            </Live>
          </div>
        </>
      )}
      <PaperDrawer paper={paper} onClose={() => setPaper(null)} />
      {folio && !past ? (
        <>
          <PostChargeDialog entry={entry} open={charging} onClose={() => setCharging(false)} target={target} setTarget={setTarget} />
          <CorrectionDialog entry={entry} open={correcting} onClose={() => setCorrecting(false)} />
          <CreditNoteDialog entry={entry} open={crediting} onClose={() => setCrediting(false)} />
        </>
      ) : null}
    </StepCard>
  );
}

/* ------------------------------------------------------------------ post a charge */

export function PostChargeDialog({
  entry,
  open,
  onClose,
  target,
  setTarget,
}: {
  entry: EntryDetail;
  open: boolean;
  onClose: () => void;
  target: string;
  setTarget: (v: string) => void;
}) {
  const [outlet, setOutletState] = useState<OutletId | null>(null);
  // Closing the form forgets where it was from, so the next charge starts with the question.
  const setOutlet = (o: OutletId | null) => {
    setOutletState(o);
    if (o === null) onClose();
  };
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const hotelToday = useHotelDay()?.today ?? null;
  const targets = useChargeTargets(entry);
  const o = OUTLETS.find((x) => x.id === outlet) ?? null;

  // The room is picked first, and opens the date below (2026-11-10, operator: "remove the chit
  // number field … prompt the user to pick one first there to open the field below"). A room tab of
  // the folio that chose the room already counts as picked.
  const [roomPicked, setRoomPicked] = useState(false);
  useEffect(() => {
    if (open) setRoomPicked(target !== "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const [consumedOn, setConsumedOn] = useState("");
  const [at, setAt] = useState("");
  const [what, setWhat] = useState("");
  const [amount, setAmount] = useState("");
  const [servedBy, setServedBy] = useState("");
  const [kind, setKind] = useState<Kind>("OTHER");
  const [receipt, setReceipt] = useState<FolioLineSummary | null>(null);

  // The consumption day starts as the hotel's today, once it is known — never the machine's.
  const latched = useRef(false);
  useEffect(() => {
    if (latched.current || !hotelToday) return;
    latched.current = true;
    setConsumedOn(hotelToday);
  }, [hotelToday]);

  const lineType: Kind = (o?.lineType as Kind | null) ?? kind;
  const amt = Number.parseFloat(amount);
  const missing = !o
    ? "choose the outlet"
    : !roomPicked
      ? "the room — or no room, the whole booking"
      : !what.trim()
        ? "what it was"
        : !Number.isFinite(amt) || amt === 0
          ? "a net amount"
          : null;
  const description = () => {
    if (!o) return what.trim();
    const parts = [o.id === "other" ? null : o.label, what.trim(), at.trim() ? `at ${timeInWords(at)}` : null, servedBy.trim() ? `served by ${servedBy.trim()}` : null];
    return parts.filter(Boolean).join(" · ");
  };

  const post = useMutation({
    mutationFn: () => {
      if (!entry.folio?.id) throw new Error("There is no folio to post to");
      return postFolioCharge(session!, entry.folio.id, {
        entryId: entry.id,
        lineType,
        description: description(),
        amount: amt,
        chargeDate: consumedOn ? `${consumedOn}T12:00:00.000Z` : undefined,
        ...splitChargeTarget(target),
      });
    },
    onSuccess: (line) => {
      refresh();
      setReceipt(line);
      setOutlet(null);
      setAt("");
      setWhat("");
      setAmount("");
      setServedBy("");
    },
    onError: (e) => toastRefusal(e, "The charge could not be posted"),
  });

  // Who this kind of charge goes to — the server's Who-pays map, read, never worked out here.
  const booked = useBookedBy(entry);
  const payer = useQuery({
    queryKey: ["payer", entry.id, entry.updatedAt],
    queryFn: () => getPayer(session!, entry.id),
    enabled: !!session && !!entry.folio && open,
  });
  const payerModel = payer.data?.map?.[lineType] ?? payer.data?.current ?? entry.folio?.billingModel ?? null;
  const goesTo = payerModel ? `Goes to ${payerWord(payerModel, booked.party)}` : "Goes to the payer set under Who pays";
  const whatWords = (o ? WHAT_WORDS[o.id] : null) ?? (["What it was for", ""] as const);
  const billDone = !!o && roomPicked && !!consumedOn;
  const whatDone = !!what.trim() && Number.isFinite(amt) && amt !== 0;

  return (
    <>
      <WideDialog
        open={open}
        onClose={() => setOutlet(null)}
        register="commit"
        title="Post a charge"
        width={720}
        help="Type it in from the paper bill: where it's from, the room, when it was had and the amount." 
        busy={post.isPending}
        footer={
          <>
            <Button kind="quiet" state={post.isPending ? "inert" : "default"} onClick={() => setOutlet(null)}>
              Cancel
            </Button>
            <Button
              className={missing ? undefined : "go"}
              state={post.isPending ? "working" : missing ? "inert" : "default"}
              title={missing ?? undefined}
              workingLabel="Posting…"
              onClick={() => post.mutate()}
            >
              Post
            </Button>
          </>
        }
      >
        {/* Step by step (2026-10-29, operator): where it's from, then the room and when, then what it was
            and the amount, then who it goes to — each question once the one before it is answered. */}
        <div className="qsteps">
          <ChargeStep n={1} done={!!o} title="Where is it from?">
            <Choice options={OUTLETS.map((x) => [x.id, x.label] as const)} value={outlet} onChange={(v) => setOutletState(v)} />
          </ChargeStep>
          {o ? (
            <ChargeStep n={2} done={billDone} title="The room and when">
              <div className="form2">
                <div className="field">
                  <label>
                    Room
                    <Help label="About the room">The room the charge belongs to — or no room, the whole booking.</Help>
                  </label>
                  <TargetSelect
                    value={target}
                    onChange={setTarget}
                    targets={targets}
                    pickFirst={{ picked: roomPicked, onPicked: () => setRoomPicked(true) }}
                  />
                  {!roomPicked ? <span className="hint">Pick the room first</span> : null}
                </div>
              </div>
              {roomPicked ? (
              <div className="form2" style={{ marginTop: 8 }}>
                <div className="field">
                  <label>
                    Consumed on
                    <Help label="About the date">The day it was had, not the day you type it. A day the night audit has already closed can&rsquo;t take new charges.</Help>
                  </label>
                  <DateInput
                    className="input"
                    value={consumedOn}
                    max={hotelToday ?? undefined}
                    disabled={!hotelToday}
                    title={hotelToday ? undefined : "checking today's date at the hotel…"}
                    onChange={(e) => setConsumedOn(e.target.value)}
                  />
                  {consumedOn ? <span className="hint">{fmtDay(consumedOn)}</span> : null}
                </div>
                <div className="field">
                  <label>At · optional</label>
                  <TimeInput className="input" value={at} onChange={(e) => setAt(e.target.value)} />
                </div>
              </div>
              ) : null}
            </ChargeStep>
          ) : null}
          {o && billDone ? (
            <ChargeStep n={3} done={whatDone} title="What it was, and the amount">
              <div className="form2">
                {o.id === "other" ? (
                  <div className="wide field">
                    <label>
                      Kind of charge
                      <Help label="About the kind">One of the kinds a tax invoice carries.</Help>
                    </label>
                    <Choice options={KINDS} value={kind} onChange={setKind} />
                  </div>
                ) : null}
                <div className="wide field">
                  <label>
                    {whatWords[0]}
                    {o.id === "minibar" ? (
                      <Help label="About the minibar">
                        Count what was taken in the room. There is no minibar price list yet, so type the total below.
                      </Help>
                    ) : null}
                  </label>
                  <input className="input" value={what} placeholder={whatWords[1]} onChange={(e) => setWhat(e.target.value)} />
                </div>
                <div className="field">
                  <label>
                    Net amount · Nu.
                    <Help label="About the amount">Before service charge and GST — they post alongside, at the rates the hotel has set.</Help>
                  </label>
                  <input className="input money" inputMode="decimal" value={amount} placeholder="1,250.00" onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} />
                </div>
                <div className="field">
                  <label>Served by · optional</label>
                  <input className="input" value={servedBy} placeholder="the waiter or the driver" onChange={(e) => setServedBy(e.target.value)} />
                </div>
              </div>
            </ChargeStep>
          ) : null}
          {o && billDone && whatDone ? (
            <ChargeStep
              n={4}
              done
              title="Who it goes to"
              help={
                <Help label="About who pays">
                  Each kind of charge goes to the payer set under Who pays — the guest, or the agency or company on account. A single charge
                  can&rsquo;t be sent to another payer; change Who pays for the stay instead.
                </Help>
              }
            >
              <span className="sm">
                <b>{goesTo}</b>
              </span>
            </ChargeStep>
          ) : null}
        </div>
        <div className="meta" style={{ marginTop: 8 }}>
          Kind: <b>{KIND_WORD[lineType] ?? "Other"}</b> · the line reads &ldquo;{description() || "…"}&rdquo;
        </div>
      </WideDialog>
      <DsDialog
        open={!!receipt}
        onClose={() => setReceipt(null)}
        register="report"
        title="Charge posted"
        footer={
          <Button kind="secondary" onClick={() => setReceipt(null)}>
            Done
          </Button>
        }
      >
        {receipt ? (
          <Facts>
            <Fact k="Amount">
              <b className="money">{money(receipt.amount, receipt.currency)}</b>
            </Fact>
            <Fact k="What">{receipt.description}</Fact>
            <Fact k="Kind">{KIND_WORD[receipt.lineType] ?? "Other"}</Fact>
            <Fact k="Filed against">{targetWord(receipt, targets)}</Fact>
            <Fact k="Dated">{fmtDay(receipt.chargeDate)}</Fact>
          </Facts>
        ) : null}
      </DsDialog>
    </>
  );
}

/* ------------------------------------------------------------------ correct a charge */

const tabOf = (k: string): FolioTab =>
  k === "ALL" || k === "WHOLE" ? k : k.startsWith("space:") ? { spaceId: k.slice(6) } : { roomId: k.slice(5) };

/** What followed a correction on a settled bill, said in toasts (2026-11-26). */
export function toastSettledOutcome(o: SettledCorrectionOutcome) {
  for (const v of o.voucherReduced) toast.success(`${o.payer.name}'s voucher now covers ${money(v.amount)} less — nothing is handed over`);
  for (const r of o.invoicesReplaced) toast.success(`Tax invoice ${r.newId} replaces ${r.oldRef} — send it from the Tax invoice tab`);
  // "Again" only when the bill had been settled — a share still owing was never paid (2026-11-26).
  if (o.owedNow > 0) toast.warning(o.stateBefore === "SETTLED" ? `${money(o.owedNow)} is owed again on the bill — take the payment` : `${money(o.owedNow)} is now owed on the bill`);
}

export function CorrectionDialog({
  entry,
  open,
  onClose,
  ask = false,
}: {
  entry: EntryDetail;
  open: boolean;
  onClose: () => void;
  /** The front desk on a settled bill (2026-11-26): the same form asks the FOM instead of posting. */
  ask?: boolean;
}) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const qc = useQueryClient();
  // A settled bill is corrected too (2026-11-26): the FOM's, and what follows is the server's — the
  // agency's voucher covering less, the refund to record straight away, a tax invoice replaced.
  const settled = !!entry.folio && entry.folio.state !== "LIVE";
  const [refundFor, setRefundFor] = useState<RefundTarget | null>(null);
  const [refundLead, setRefundLead] = useState<string | null>(null);
  const targets = useChargeTargets(entry);
  const billing = useBillingSummary(entry);
  const fo = billing.data?.folio ?? null;

  // The tabs come from the server's buckets, which count every line (2026-12-04) — the booking read
  // carries only the newest 100 lines, so a charge from the first nights of a long stay was never
  // offered here. A tab's charges are read day by day, as the bill's own table reads them.
  const roomTabs = useMemo(() => roomTabsFor([], targets.roomNumberById, fo?.perRoomCharges ?? null), [targets.roomNumberById, fo]);
  const spaceTabs = useMemo(() => spaceTabsFor([], fo?.perSpaceCharges ?? null, targets.spaceNameById), [fo, targets.spaceNameById]);
  const hasRoomless = !!fo?.unassignedCharges;
  const tabs = useMemo(
    () =>
      [
        ["ALL", "All charges"] as const,
        ...roomTabs.map((r) => [`room:${r.roomId}`, `Room ${r.roomNumber}`] as const),
        ...spaceTabs.map((s) => [`space:${s.spaceId}`, s.spaceName] as const),
        ...(hasRoomless ? ([["WHOLE", "No room / space"]] as const) : []),
      ] as ReadonlyArray<readonly [string, string]>,
    [roomTabs, spaceTabs, hasRoomless],
  );

  const [tab, setTab] = useState("ALL");
  const [picked, setPicked] = useState<FolioLineSummary | null>(null);
  const lineId = picked?.id ?? "";
  const [mode, setMode] = useState<"adjust" | "setNet">("adjust");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  useEffect(() => {
    if (!open) return;
    setPicked(null);
    setValue("");
    setReason("");
  }, [open]);

  const pickTab = (k: string) => {
    setTab(k);
    if (picked && filterLinesByTab([picked], tabOf(k)).length === 0) setPicked(null);
  };
  const num = Number.parseFloat(value);
  const missing = !lineId
    ? "pick the charge that is wrong"
    : !Number.isFinite(num) || (mode === "adjust" && num === 0)
      ? mode === "adjust"
        ? "a non-zero adjustment"
        : "the net amount to set it to"
      : !reason.trim()
        ? "the reason"
        : null;

  const askFom = useMutation({
    mutationFn: () => askChargeCorrection(session!, entry.id, { originalLineId: lineId, mode: mode === "setNet" ? "SET_NET" : "ADJUST", value: num, reason: reason.trim() }),
    onSuccess: (data) => {
      qc.setQueryData(["charge-corrections", entry.id], data);
      toast.success("The FOM has been asked — their answer shows on the bill");
      refresh([["charge-corrections", entry.id]]);
      onClose();
    },
    onError: (e) => toastRefusal(e, "Could not ask the FOM"),
  });
  const save = useMutation({
    mutationFn: () => {
      if (!entry.folio?.id) throw new Error("There is no folio");
      const body: Parameters<typeof correctFolioCharge>[2] = {
        entryId: entry.id,
        originalFolioLineId: lineId,
        reason: reason.trim(),
        correctionDate: new Date().toISOString(),
      };
      if (mode === "setNet") body.correctToAmount = num;
      else body.correctionAmount = num;
      return correctFolioCharge(session!, entry.folio.id, body);
    },
    onSuccess: (line) => {
      toast.success("Correction posted — its service charge and GST moved with it");
      const o = line.afterSettlement;
      if (o) {
        toastSettledOutcome(o);
        if (o.refundDue) {
          // Straight to the refund (2026-11-26, operator ruling).
          setRefundLead(`The correction leaves ${o.refundDue.payerName} ${money(o.refundDue.amount)} paid above their share. Record the refund now.`);
          setRefundFor({
            billingModel: o.refundDue.billingModel,
            amount: o.refundDue.amount,
            payerName: o.refundDue.payerName,
            wayItCame: o.refundDue.wayItCame,
            why: reason.trim(),
          });
        }
      }
      refresh([["billing-summary"], ["folio-documents"], ["vouchers"]]);
      onClose();
    },
    onError: (e) => toastRefusal(e, "The correction could not be posted"),
  });

  return (
    <>
    <WideDialog
      open={open}
      onClose={onClose}
      register="commit"
      title={ask ? "Ask the FOM to correct a charge" : "Correct a charge"}
      caseLines={picked ? [`${picked.description} · ${money(picked.amount, picked.currency)}`] : undefined}
      help="A charge on the bill can't be edited or deleted. The correction adds a second line beside it, so the bill shows both the mistake and the fix; the charge's service charge and GST move with it, at the rates it was charged at." 
      width={780}
      busy={save.isPending}
      footer={
        <>
          <Button kind="quiet" state={save.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          {ask ? (
            <Button
              className={missing ? undefined : "go"}
              state={askFom.isPending ? "working" : missing ? "inert" : "default"}
              reason={missing ? `first: ${missing}` : undefined}
              workingLabel="Asking…"
              onClick={() => askFom.mutate()}
            >
              Ask the FOM
            </Button>
          ) : (
            <Button state={save.isPending ? "working" : missing ? "inert" : "default"} title={missing ?? undefined} workingLabel="Posting…" onClick={() => save.mutate()}>
              Post the correction
            </Button>
          )}
        </>
      }
    >
      {ask ? (
        <div className="notice next" role="status" style={{ marginBottom: 10 }}>
          <span>
            <b>A share of the bill is settled, so the FOM corrects it.</b> Pick the charge, the right figure and why. The FOM, the GM or an admin sees it in their
            bell and corrects it, or turns it down with words you read here.
          </span>
        </div>
      ) : settled ? (
        <div className="notice next" role="status" style={{ marginBottom: 10 }}>
          <span>
            <b>The bill is settled.</b> The correction goes on the share it belongs to. Money paid above that share is refunded next; an agency&rsquo;s voucher not paid
            for yet covers less; a tax invoice that went out is replaced by a new one, the old one kept as it was.
          </span>
        </div>
      ) : null}
      {tabs.length > 1 ? <Choice options={tabs} value={tab} onChange={pickTab} /> : null}
      {entry.folio ? (
        <CorrectableDays
          entry={entry}
          folioId={entry.folio.id}
          tab={tab}
          pickedId={lineId}
          onPick={setPicked}
          targets={targets}
        />
      ) : null}
      <div className="form2" style={{ marginTop: 12 }}>
        <div className="wide field">
          <label>How</label>
          <Choice
            options={[
              ["adjust", "Adjust by an amount"],
              ["setNet", "Set the net to"],
            ]}
            value={mode}
            onChange={(v) => {
              setMode(v);
              setValue("");
            }}
          />
        </div>
        <div className="field">
          <label>{mode === "adjust" ? "Adjust by · Nu. (– to reduce)" : "Set the net to · Nu."}</label>
          <input className="input money" inputMode="decimal" value={value} placeholder={mode === "adjust" ? "-50.00" : "100.00"} onChange={(e) => setValue(e.target.value.replace(/[^\d.-]/g, ""))} />
        </div>
        <div className="field">
          <label>Reason</label>
          <input className="input" value={reason} placeholder="charged twice at the bar" onChange={(e) => setReason(e.target.value)} />
        </div>
      </div>
    </WideDialog>
    <RefundDialog
      entry={entry}
      open={!!refundFor}
      onClose={() => setRefundFor(null)}
      target={refundFor}
      lead={refundLead ? <div className="notice next" role="status"><span>{refundLead}</span></div> : undefined}
    />
    </>
  );
}

/** A charge that can be corrected: not a tax line (it moves with its charge), not an earlier correction. */
function isCorrectable(l: FolioLineSummary) {
  const d = l.description.toLowerCase();
  return !isTaxCompanion(l) && !d.startsWith("sales tax") && !d.startsWith("correction for");
}

function sliceOfTab(k: string): FolioSlice {
  const t = tabOf(k);
  return t === "ALL" ? {} : t === "WHOLE" ? { whole: true } : "spaceId" in t ? { spaceId: t.spaceId } : { roomId: t.roomId };
}

/**
 * The charges to pick from, day by day (2026-12-04): one bar a day, newest first and open; a day's
 * charges are read when its bar is opened. The booking read carried only the newest 100 lines, so on a
 * long stay the first nights' charges could not be corrected at all.
 */
function CorrectableDays({
  entry,
  folioId,
  tab,
  pickedId,
  onPick,
  targets,
}: {
  entry: EntryDetail;
  folioId: string;
  tab: string;
  pickedId: string;
  onPick: (l: FolioLineSummary) => void;
  targets: ReturnType<typeof useChargeTargets>;
}) {
  const { session } = useSession();
  const slice = sliceOfTab(tab);
  const sk = sliceKey(slice);
  const days = useQuery({
    queryKey: ["folio-days", entry.id, folioId, sk],
    queryFn: () => getFolioDays(session!, folioId, slice),
    enabled: !!session,
    placeholderData: (prev) => prev,
  });
  const list = days.data?.days ?? [];
  const [openState, setOpenState] = useState<Record<string, boolean>>({});
  const isOpen = (d: string) => openState[`${sk}|${d}`] ?? d === list[0]?.date;
  const showRoom = tab === "ALL";
  const cols = showRoom ? 5 : 4;
  return (
    <div style={{ maxHeight: 300, overflow: "auto", marginTop: 8 }} data-correct-days>
      <table className="table compact">
        <thead>
          <tr>
            <th />
            {showRoom ? <th>Room / space</th> : null}
            <th>Charge</th>
            <th>Kind</th>
            <th className="num">Net</th>
          </tr>
        </thead>
        {days.isLoading && !days.data ? (
          <tbody>
            <tr className="static">
              <td colSpan={cols} className="meta">
                Reading the bill…
              </td>
            </tr>
          </tbody>
        ) : list.length === 0 ? (
          <tbody>
            <tr className="static">
              <td colSpan={cols} className="meta">
                Nothing posted here yet
              </td>
            </tr>
          </tbody>
        ) : (
          list.map((d) => (
            <CorrectableDay
              key={`${sk}|${d.date}`}
              entryId={entry.id}
              folioId={folioId}
              date={d.date}
              slice={slice}
              sk={sk}
              open={isOpen(d.date)}
              onToggle={() => setOpenState((s) => ({ ...s, [`${sk}|${d.date}`]: !isOpen(d.date) }))}
              cols={cols}
              showRoom={showRoom}
              pickedId={pickedId}
              onPick={onPick}
              targets={targets}
            />
          ))
        )}
      </table>
    </div>
  );
}

function CorrectableDay({
  entryId,
  folioId,
  date,
  slice,
  sk,
  open,
  onToggle,
  cols,
  showRoom,
  pickedId,
  onPick,
  targets,
}: {
  entryId: string;
  folioId: string;
  date: string;
  slice: FolioSlice;
  sk: string;
  open: boolean;
  onToggle: () => void;
  cols: number;
  showRoom: boolean;
  pickedId: string;
  onPick: (l: FolioLineSummary) => void;
  targets: ReturnType<typeof useChargeTargets>;
}) {
  const { session } = useSession();
  const read = useQuery({
    queryKey: ["folio-day-lines", entryId, folioId, date, sk],
    queryFn: () => getFolioDayLines(session!, folioId, date, slice),
    enabled: !!session && open,
    placeholderData: (prev) => prev,
  });
  const charges = (read.data ?? []).filter(isCorrectable);
  return (
    <tbody data-correct-day={date}>
      <tr className="static">
        <td colSpan={cols} style={{ padding: 0 }}>
          <button type="button" className="folio-day-bar" aria-expanded={open} onClick={onToggle}>
            <span aria-hidden>{open ? "▾" : "▸"}</span>
            <b>{fmtDay(date)}</b>
          </button>
        </td>
      </tr>
      {!open ? null : !read.data ? (
        <tr className="static">
          <td colSpan={cols} className="meta">
            {read.isError ? "This day could not be read — fold it and open it again" : "Reading the day's charges…"}
          </td>
        </tr>
      ) : charges.length === 0 ? (
        <tr className="static">
          <td colSpan={cols} className="meta">
            Nothing to correct on this day
          </td>
        </tr>
      ) : (
        charges.map((l) => (
          <tr key={l.id} className={`pickable${pickedId === l.id ? " selected" : ""}`} onClick={() => onPick(l)}>
            <td style={{ width: 28 }}>
              <input type="radio" name="s7-correct-line" checked={pickedId === l.id} onChange={() => onPick(l)} />
            </td>
            {showRoom ? <td className={l.roomId || l.spaceId ? undefined : "meta"}>{targetWord(l, targets)}</td> : null}
            <td>
              {l.description}
              <span className="meta"> · {l.nightAuditRecordId ? "the night audit" : "the desk"}</span>
            </td>
            <td className="meta">{KIND_WORD[l.lineType] ?? "Other"}</td>
            <td className="num money">{money(l.amount, l.currency)}</td>
          </tr>
        ))
      )}
    </tbody>
  );
}

/* ------------------------------------------------------------------ credit note */

export function CreditNoteDialog({ entry, open, onClose }: { entry: EntryDetail; open: boolean; onClose: () => void }) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const targets = useChargeTargets(entry);
  const [what, setWhat] = useState("");
  const [amount, setAmount] = useState("");
  const [target, setTarget] = useState("");
  useEffect(() => {
    if (!open) return;
    setWhat("");
    setAmount("");
  }, [open]);
  const amt = Number.parseFloat(amount);
  const missing = !what.trim() ? "what the credit is for" : !Number.isFinite(amt) || amt <= 0 ? "an amount above zero" : null;
  const save = useMutation({
    mutationFn: () => {
      if (!entry.folio?.id) throw new Error("There is no folio");
      return postCreditNote(session!, entry.folio.id, {
        entryId: entry.id,
        description: what.trim(),
        amount: amt,
        creditDate: new Date().toISOString(),
        ...splitChargeTarget(target),
      });
    },
    onSuccess: (line) => {
      toast.success(`Credit note posted · ${money(line.amount, line.currency)} · ${targetWord(line, targets)}`);
      refresh();
      onClose();
    },
    onError: (e) => toastRefusal(e, "The credit note could not be posted"),
  });
  return (
    <DsDialog
      open={open}
      onClose={onClose}
      register="commit"
      title="Post a credit note"
      busy={save.isPending}
      help="A credit takes money off what the guest owes and stays on the bill as its own line — its service charge and GST come off beside it. Only the FOM can give one." 
      footer={
        <>
          <Button kind="quiet" state={save.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button state={save.isPending ? "working" : missing ? "inert" : "default"} title={missing ?? undefined} workingLabel="Posting…" onClick={() => save.mutate()}>
            Post the credit note
          </Button>
        </>
      }
    >
      <div className="form2">
        <div className="wide field">
          <label>What it is for</label>
          <input className="input" value={what} placeholder="goodwill for the late room" onChange={(e) => setWhat(e.target.value)} />
        </div>
        <div className="field">
          <label>Amount · Nu. · before service charge and GST</label>
          <input className="input money" inputMode="decimal" value={amount} placeholder="500.00" onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} />
        </div>
        <div className="field">
          <label>Against</label>
          <TargetSelect value={target} onChange={setTarget} targets={targets} />
        </div>
      </div>

    </DsDialog>
  );
}

/* ------------------------------------------------------------------ chits waiting */

export function ChitsWaitingCard() {
  const { past } = useStepMode();
  if (past) return null;
  return (
    <StepCard title="Chits waiting">
      <span className="sm">
        Nothing waiting.
        <Help label="About chits">When the restaurant or bar till is connected, its bills arrive here and the desk only accepts them.</Help>
      </span>
      <div className="row-acts" style={{ marginTop: 8 }}>
        <Button kind="quiet" compact state="inert">
          Key it in
        </Button>
        <Help label="Not available yet">Not possible yet — no till is connected. Type a paper chit in through Post a charge.</Help>
      </div>
    </StepCard>
  );
}
