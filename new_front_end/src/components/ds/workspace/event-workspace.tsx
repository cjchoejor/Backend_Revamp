"use client";

/**
 * An event booking on the desk (2026-12-10, docs/claude-notes/events-and-catering.md): a workshop, a
 * meeting, a wedding lunch, a birthday dinner — its own booking under the enquiry, with the hall in
 * place of rooms. The same nine steps, worked on this page:
 *
 *   Inquiry      the halls and the days            Negotiation  the programme, the quotation
 *   Set up       who pays, any advance             Reserve      the event order
 *   Arrival      the final numbers                 Stay         How many as served, each day on the bill
 *   Check-out    the bill settled                  Closed
 *
 * Every figure is the server's (GET /api/entries/:id/event); nothing is added up here.
 */
import { Fragment, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { ApiError } from "@/lib/api/client";
import { listSpaces } from "@/lib/api/rooms";
import * as api from "@/lib/api/events";
import type { EventDay, EventLineRow, HallHireKind, PriceListItem } from "@/lib/api/events";
import { money, fmtDay, fmtStamp, plural } from "@/lib/ds/format";
import { useMayApprove } from "@/hooks/use-approvals";
import { STEP_NAMES, stepNoOfStage } from "@/lib/ds/steps";
import { timerLabel } from "@/lib/ds/timers";
import { channelWord } from "@/lib/ds/status";
import { DateInput, DateTimeInput, TimeInput } from "@/components/ds/date-input";
import { ChangeBookingMenu, Choice, DsDialog, FlowProgress, PaperDrawer, SendPaperPanel, StepCanvas, StepCard, StepFlow, anchorFor, numberFlow, revealCard, type ChangeBookingItem, type PaperRef } from "@/components/ds/steps/kit";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { usePhoneRules } from "@/hooks/use-phone-rules";
import { useInvoiceRecipient } from "@/hooks/use-invoice-recipient";
import { problemOfPhone } from "@/lib/ds/phone";
import { PhoneField } from "@/components/ds/phone-field";
import { Help, QuietScreen } from "@/components/ds/help";
import { Chip, Icon } from "@/design-system";
import { StayPicker } from "@/components/ds/workspace/return-stay";
import { HeaderClock } from "@/components/ds/workspace/side-timer";
import { BankFields, useBankEntry } from "@/components/ds/bank-fields";
import { ChargesView, NotesView } from "@/components/ds/workspace/booking-tabs";
import { HistoryView } from "@/components/ds/workspace/history-view";
import { CompanyPoAsk } from "@/components/ds/steps/company-po";
import { companyPoWaiting } from "@/lib/desk/company-po";
import type { EntryDetail } from "@/types/api";
import { getEntryTimers, type EntryBillingSummary, type TimerRecordSummary } from "@/lib/api/entries";

const HIRE_WORDS: Array<readonly [HallHireKind, string]> = [
  ["FULL_DAY", "Full day"],
  ["HALF_DAY", "Half day"],
  ["HOURLY", "By the hour"],
] as const;
const HIRE_ONE: Record<HallHireKind, string> = { FULL_DAY: "full day", HALF_DAY: "half day", HOURLY: "by the hour" };
const HALL_STATE: Record<string, string> = { QUOTED: "picked", HELD: "held", CONFIRMED: "confirmed" };
const KIND_GROUP: Record<string, string> = {
  BREAKFAST: "Breakfast", LUNCH: "Lunch", DINNER: "Dinner", REFRESHMENT: "Refreshments", DAY_PACKAGE: "Day packages", EXTRA: "Extras",
};
const METHODS = [
  ["CASH", "Cash"],
  ["BANK_TRANSFER", "Bank transfer"],
  ["CARD", "Card"],
  ["MOBILE_PAYMENT", "Online payment"],
] as const;
const NEXT_STAGE: Record<string, string> = { S1: "S2", S2: "S3", S3: "S4", S4: "S5", S5: "S7", S7: "S8", S8: "S9" };
const MOVE_WORD: Record<string, string> = {
  S1: "Move to Negotiation",
  S2: "Move to Set up",
  S3: "Move to Reserve",
  S4: "Move to Arrival",
  S5: "The event starts",
  S7: "Move to Check-out",
  S8: "Close the event",
};
const dayLong = (ymd: string) =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const dayWithYear = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "—";
const errWords = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : "That did not go through");

function useEventActs(entryId: string) {
  const qc = useQueryClient();
  const refresh = () =>
    qc.invalidateQueries({ predicate: (q) => JSON.stringify(q.queryKey).includes(entryId) || q.queryKey[0] === "halls" });
  return { refresh };
}

// ---------------------------------------------------------------------------------------------

/** What each step is for, on an event (the "?" beside the step's name). */
const EVENT_STEP_NEEDS: Record<number, string> = {
  1: "The event's hall and day, and how to reach them.",
  2: "What they eat and drink, the quotation sent, and their yes.",
  3: "Who pays, and the hall, catering and audio-visual checked before Reserve.",
  4: "The hall is confirmed; the kitchen's order is made.",
  5: "The final numbers, before the day.",
  7: "The event is on: How many changed where it changed, and each day on the bill.",
  8: "The bill settled, or sent to whom pays.",
  9: "The event is closed.",
};
/** The sections' names, as the step line lists them. */
const SECTION_NAMES: Record<string, string> = {
  event: "The event",
  halls: "Halls and days",
  programme: "Meals and refreshments",
  quotation: "The quotation",
  payer: "Who pays",
  check: "Checked before Reserve",
  days: "Each day on the bill",
  settle: "The bill",
};
type EventFileTab = "event" | "money" | "docs" | "notes" | "history";
const EVENT_FILE_TABS: Array<readonly [EventFileTab, string]> = [
  ["event", "Event"],
  ["money", "Charges"],
  ["docs", "Papers"],
  ["notes", "Notes"],
  ["history", "History"],
];

/**
 * The event's page, drawn as a booking's is (2026-12-10, operator: "the UI page for the events is not
 * done well like how we do for the bookings of rooms"): the head with the enquiry and the picker of
 * its bookings, the step's line with its sections and Change booking, the sections numbered and
 * opening in turn, the move floating at the foot, and the booking file on the right with its clocks.
 */
export function EventWorkspace({ entry, billing, tz }: { entry: EntryDetail; billing: EntryBillingSummary | null; tz: string }) {
  const { session } = useSession();
  const day = useHotelDay();
  const today = day?.today ?? null;
  const q = useQuery({ queryKey: ["event", entry.id], queryFn: () => api.getEvent(session!, entry.id), enabled: !!session, refetchInterval: 30_000 });
  const pl = useQuery({ queryKey: ["event-price-list", entry.id], queryFn: () => api.getEventPriceList(session!, entry.id), enabled: !!session });
  const spaces = useQuery({ queryKey: ["spaces"], queryFn: () => listSpaces(session!), enabled: !!session });
  const timers = useQuery({ queryKey: ["entry-timers", entry.id], queryFn: () => getEntryTimers(session!, entry.id), enabled: !!session, refetchInterval: 30_000 });
  const halls = (spaces.data?.items ?? []).filter((s) => s.spaceType === "HALL" && s.isAvailable);
  const { refresh } = useEventActs(entry.id);
  const [fileTab, setFileTab] = useState<EventFileTab>("money");
  const [cancelOpen, setCancelOpen] = useState(false);

  const ev = q.data;
  const stage = entry.currentStage ?? "S1";
  const stepNo = stepNoOfStage(stage);
  const sealed = entry.status !== "ACTIVE" && entry.status !== "PARKED";
  const next = NEXT_STAGE[stage];
  const party = entry.inquiry?.corporateAccount?.displayName ?? entry.inquiry?.travelAgent?.displayName ?? null;

  const move = useMutation({
    mutationFn: () => api.moveEvent(session!, entry.id, next, entry.version),
    onSuccess: () => {
      toast.success(stage === "S8" ? "The event is closed" : `Moved to ${STEP_NAMES[stepNoOfStage(next) - 1]}`);
      void refresh();
    },
    onError: (e) => toast.error(errWords(e)),
  });

  const items = ev?.readiness.items ?? [];
  const flowItems = useMemo(() => numberFlow(items, { bySection: true }), [items]);
  const goToCard = (card?: string) => {
    if (!card) return;
    let tries = 0;
    const attempt = () => {
      const el = document.getElementById(anchorFor(card));
      if (!el || el.closest("[hidden]")) {
        if (tries++ < 20) window.setTimeout(attempt, 60);
        return;
      }
      revealCard(el);
    };
    window.requestAnimationFrame(attempt);
  };

  if (q.isLoading || !ev) {
    return (
      <div className="ws ws-top ws-cols theme-blue">
        <div className="ws-main">
          <p className="meta" style={{ padding: 24 }}>{q.error ? errWords(q.error) : "Reading the event…"}</p>
        </div>
      </div>
    );
  }
  const f = ev.figures;
  const editable = !sealed && stepNo <= 7;
  const unmet = items.filter((i) => !i.met);
  const held = unmet.filter((i) => !i.card);
  const ready = !sealed && !!next && unmet.length === 0;
  const lineCount = f.days.reduce((n, d) => n + d.lines.length, 0);
  const papersCount = ev.quotations.length + ev.order.version;

  // The file's clocks: the enquiry's own, and the final numbers' time once the event is set up.
  const running = (timers.data?.items ?? []).filter((t) => t.status === "SCHEDULED");
  const clocks: Array<{ t: TimerRecordSummary; label: string }> = running
    .map((t) => ({ t, label: timerLabel(t) }))
    .filter((x): x is { t: TimerRecordSummary; label: string } => !!x.label)
    .sort((a, b) => a.t.firesAt.localeCompare(b.t.firesAt));
  if (!sealed && stepNo >= 3 && stepNo <= 5 && ev.finalNumbers.dueAt && !ev.finalNumbers.givenAt) {
    clocks.push({
      t: { id: "final-numbers", timerType: "FINAL_NUMBERS", timerCode: "FINAL_NUMBERS", stageContext: stage, firesAt: ev.finalNumbers.dueAt, warningAt: null, criticalAt: null, status: "SCHEDULED", createdAt: entry.updatedAt ?? new Date().toISOString() },
      label: "Final numbers due",
    });
  }
  const cameIn = `${channelWord(entry.inquiry?.sourceChannel)}${party ? ` · ${party}` : ""}`;

  const changeItems: ChangeBookingItem[] = sealed
    ? []
    : [
        {
          key: "details",
          label: "Change the event's details",
          note: "What it is, how many people, what they need, and notes for the team.",
          onSelect: () => setFileTab("event"),
        },
        {
          key: "cancel",
          label: "Cancel the event",
          note: "Its halls are given back. Money paid on it is refunded first.",
          danger: true,
          reason: stepNo >= 7 ? "The event has started — it is settled at Check-out" : undefined,
          onSelect: () => setCancelOpen(true),
        },
      ];

  return (
    <StepFlow items={flowItems} on={!sealed} doneBar={false}>
      <div className="ws ws-top ws-cols theme-blue ev-ws">
        <div className="ws-main">
          <div className="ws-topstick">
            <div className="ws-head">
              <div className="who">
                <h2 className="name-i">{ev.booking.title}</h2>
                <span className="refno" title="The enquiry's number">
                  <b>{entry.inquiry?.id ?? entry.inquiryId}</b>
                </span>
                <StayPicker entry={entry} />
                <Chip tone="accent">Event</Chip>
                {entry.status === "CANCELLED" ? <Chip tone="danger">Cancelled</Chip> : entry.status === "CLOSED" ? <Chip>Closed</Chip> : null}
              </div>
              <div className="hacts" />
            </div>
            <div className="stagebar">
              <h3>
                {stepNo} · {STEP_NAMES[stepNo - 1]}
                <Help label={`What ${STEP_NAMES[stepNo - 1]} is for`}>{EVENT_STEP_NEEDS[stepNo] ?? ""}</Help>
              </h3>
              {sealed ? null : <FlowProgress names={SECTION_NAMES} onGo={goToCard} />}
              <span className="stage-right">
                <span className="stage-acts">{changeItems.length ? <ChangeBookingMenu items={changeItems} /> : null}</span>
              </span>
            </div>
          </div>

          <div className="canvas">
            <QuietScreen>
              <StepCanvas past={sealed}>
                {entry.status === "CANCELLED" ? (
                  <div className="notice stop" role="status">
                    <b>This event was cancelled</b>
                    {entry.closedReason ? <> — {entry.closedReason}</> : null}. Its halls were given back.
                  </div>
                ) : null}
                {f.outsideValidity && f.package && stepNo <= 3 && !sealed ? (
                  <div className="notice warn" role="status">
                    <b>
                      The event falls outside {f.package.name}, agreed for {dayWithYear(f.package.validFrom)} to {dayWithYear(f.package.validTo)}.
                    </b>{" "}
                    Check the prices with them before quoting.
                  </div>
                ) : null}

                {stepNo === 1 && !sealed ? (
                  <>
                    <EventDetailsCard entry={entry} ev={ev} editable={editable} flow="event" />
                    <HallsCard entry={entry} ev={ev} halls={halls} editable={editable} today={today} flow="halls" />
                  </>
                ) : null}
                {stepNo === 2 && !sealed ? (
                  <>
                    <ProgrammeCard entry={entry} ev={ev} items={pl.data} editable={editable} today={today} flow="programme" />
                    <QuotationCard entry={entry} ev={ev} flow="quotation" />
                    <HallsCard entry={entry} ev={ev} halls={halls} editable={editable} today={today} />
                    <CheckCard entry={entry} ev={ev} tz={tz} />
                  </>
                ) : null}
                {stepNo === 3 && !sealed ? (
                  <>
                    <PayerCard entry={entry} ev={ev} flow="payer" />
                    <CheckCard entry={entry} ev={ev} tz={tz} flow="check" />
                    <HallsCard entry={entry} ev={ev} halls={halls} editable={editable} today={today} />
                    <ProgrammeCard entry={entry} ev={ev} items={pl.data} editable={editable} today={today} />
                  </>
                ) : null}
                {stepNo === 4 && !sealed ? (
                  <>
                    <OrderCard entry={entry} ev={ev} />
                    {ev.finalNumbers.dueAt ? <FinalNumbersCard entry={entry} ev={ev} /> : null}
                    <ProgrammeCard entry={entry} ev={ev} items={pl.data} editable={editable} today={today} />
                    <HallsCard entry={entry} ev={ev} halls={halls} editable={editable} today={today} />
                    <PayerCard entry={entry} ev={ev} />
                  </>
                ) : null}
                {stepNo === 5 && !sealed ? (
                  <>
                    <FinalNumbersCard entry={entry} ev={ev} />
                    <ProgrammeCard entry={entry} ev={ev} items={pl.data} editable={editable} today={today} />
                    <OrderCard entry={entry} ev={ev} />
                    <HallsCard entry={entry} ev={ev} halls={halls} editable={editable} today={today} />
                    <PayerCard entry={entry} ev={ev} />
                  </>
                ) : null}
                {stepNo === 7 && !sealed ? (
                  <>
                    <DaysOnBillCard entry={entry} ev={ev} today={today} flow="days" />
                    <ProgrammeCard entry={entry} ev={ev} items={pl.data} editable={editable} today={today} />
                    <HallsCard entry={entry} ev={ev} halls={halls} editable={editable} today={today} />
                  </>
                ) : null}
                {stepNo === 8 && !sealed ? (
                  <>
                    <SettleCard entry={entry} ev={ev} flow="settle" />
                    <ProgrammeCard entry={entry} ev={ev} items={pl.data} editable={false} today={today} />
                  </>
                ) : null}
                {(stepNo === 9 || sealed) && entry.status !== "CANCELLED" ? (
                  <>
                    <ClosedCard entry={entry} ev={ev} />
                    <ProgrammeCard entry={entry} ev={ev} items={pl.data} editable={false} today={today} />
                    <HallsCard entry={entry} ev={ev} halls={halls} editable={false} today={today} />
                  </>
                ) : null}
              </StepCanvas>
            </QuietScreen>
          </div>

          {/* The move floats at the work's foot once nothing holds it, as on a booking's page. */}
          <div className="move-dock">
            {ready ? (
              <div className="move-float" role="region" aria-label="Move on">
                <Button className="go" state={move.isPending ? "working" : "default"} workingLabel="Moving…" onClick={() => move.mutate()}>
                  {MOVE_WORD[stage]}
                </Button>
              </div>
            ) : !sealed && next && held.length && unmet.every((i) => !i.card) ? (
              <div className="move-float move-held" role="status">
                To move on: {held.map((i) => i.label).join(" · ")}
              </div>
            ) : null}
          </div>
          <CancelDialog entry={entry} open={cancelOpen} onClose={() => setCancelOpen(false)} />
        </div>

        <aside className="file" aria-label="Booking file">
          <div className="fhead">
            <div className="fclocks">
              {clocks.length ? clocks.map(({ t, label }) => <HeaderClock key={t.id} timer={t} label={label} />) : <span className="meta">No clock running</span>}
            </div>
            <div className="fstay">
              {f.days.length ? (
                f.days.map((d) => (
                  <div key={d.date} className="fstay-row ev-fday">
                    <b>{dayLong(d.date)}</b>
                    <span className="fstay-n">
                      {d.halls.map((h) => `${h.hall}${h.startTime && h.endTime ? ` ${h.startTime}–${h.endTime}` : ""}`).join(" · ") || "no hall"}
                    </span>
                  </div>
                ))
              ) : (
                <span className="meta">No day yet</span>
              )}
              <div className="ffacts-line">
                <span>
                  <b>{plural(ev.booking.people, "person", "people")}</b>
                </span>
                <span>
                  <b>{lineCount ? plural(lineCount, "item") : "No meals yet"}</b>
                </span>
                <span className="camein">{cameIn}</span>
              </div>
            </div>
          </div>
          <div className="ftabs" role="tablist">
            {EVENT_FILE_TABS.map(([k, label]) => (
              <button key={k} type="button" role="tab" className="ftab" title={label} aria-selected={fileTab === k} onClick={() => setFileTab(k)}>
                <span className="ft-long">{label}</span>
                <span className="ft-short">{label}</span>
                {k === "docs" && papersCount ? <span className="tab-n">{papersCount}</span> : null}
              </button>
            ))}
          </div>
          <div className="fbody">
            {fileTab === "event" ? (
              <>
                <EventDetailsCard entry={entry} ev={ev} editable={editable} />
                <EventNumbersCard entry={entry} ev={ev} />
              </>
            ) : fileTab === "money" ? (
              <ChargesView entry={entry} billing={billing} tz={tz} onPaymentHistory={() => setFileTab("history")} forEvent eventPrice={<EventPrice ev={ev} />} />
            ) : fileTab === "docs" ? (
              <EventPapers entry={entry} ev={ev} tz={tz} />
            ) : fileTab === "notes" ? (
              <NotesView entry={entry} tz={tz} />
            ) : (
              <HistoryView entry={entry} tz={tz} onOpenedPass={() => {}} />
            )}
          </div>
        </aside>
      </div>
    </StepFlow>
  );
}

/** Where a closed event's bill ended: settled, or sent to whom pays and still owed. */
function ClosedCard({ entry, ev }: { entry: EntryDetail; ev: api.EventView }) {
  const party = entry.inquiry?.corporateAccount?.displayName ?? entry.inquiry?.travelAgent?.displayName ?? "the account";
  const fo = ev.folio;
  return (
    <StepCard
      title="The event is closed"
      status={
        !fo ? (
          "No bill"
        ) : fo.state === "SETTLED" ? (
          <span className="ok-ink">The bill is settled · {money(ev.figures.totals.total)}</span>
        ) : fo.state === "OUTSTANDING" ? (
          <b className="warn-ink">
            Sent to {party} · {money(fo.outstandingBalance)} still owed
          </b>
        ) : (
          fo.state
        )
      }
    />
  );
}

/** The event's numbers and where it stands, on the file's Event tab. */
function EventNumbersCard({ entry, ev }: { entry: EntryDetail; ev: api.EventView }) {
  const dueWords = ev.finalNumbers.dueAt
    ? new Date(ev.finalNumbers.dueAt).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Thimphu" })
    : null;
  return (
    <StepCard title="Numbers">
      <dl className="ev-facts">
        <dt>Enquiry</dt>
        <dd>{entry.inquiry?.id ?? entry.inquiryId}</dd>
        <dt>Event booking</dt>
        <dd>{entry.id}</dd>
        <dt>Final numbers</dt>
        <dd>{ev.finalNumbers.givenAt ? "given" : dueWords ? `due by ${dueWords}${ev.finalNumbers.own ? " (its own time)" : ""}` : "—"}</dd>
        <dt>Kitchen&rsquo;s order</dt>
        <dd>{ev.order.version ? `version ${ev.order.version}${ev.order.outOfDate ? " — the event changed since" : ""}` : "not made yet"}</dd>
      </dl>
    </StepCard>
  );
}

/** The event's papers — its quotations and the kitchen's orders — on the file's Papers tab. */
function EventPapers({ entry, ev, tz }: { entry: EntryDetail; ev: api.EventView; tz: string }) {
  const [paper, setPaper] = useState<PaperRef | null>(null);
  const stateWord: Record<string, string> = { DRAFT: "made, not sent", SENT: "sent", ACCEPTED: "accepted", EXPIRED: "lapsed", SUPERSEDED: "replaced" };
  const orders = Array.from({ length: ev.order.version }, (_, i) => ev.order.version - i);
  return (
    <>
      <StepCard title="Quotations" status={ev.quotations.length ? plural(ev.quotations.length, "version") : "None made yet"}>
        {ev.quotations.length ? (
          <ul className="ev-papers">
            {ev.quotations.map((qq) => (
              <li key={qq.id}>
                <span>
                  <b>{qq.referenceNumber}{qq.versionNumber > 1 ? ` · v${qq.versionNumber}` : ""}</b> · {money(qq.totalAmount)} ·{" "}
                  <span className={qq.state === "ACCEPTED" ? "ok-ink" : qq.state === "SUPERSEDED" || qq.supersededAt ? "meta" : undefined}>{qq.supersededAt ? "replaced" : stateWord[qq.state] ?? qq.state}</span>
                  <span className="meta"> · {fmtStamp(qq.sentAt ?? qq.createdAt, tz)}</span>
                </span>
                <Button kind="quiet" compact icon="eye" onClick={() => setPaper({ kind: "event-quotation", id: qq.id, label: `Quotation ${qq.referenceNumber}${qq.versionNumber > 1 ? ` · v${qq.versionNumber}` : ""}` })}>
                  Preview
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </StepCard>
      <StepCard title="The kitchen's order" status={ev.order.version ? plural(ev.order.version, "version") : "Not made yet"}>
        {orders.length ? (
          <ul className="ev-papers">
            {orders.map((v) => (
              <li key={v}>
                <span>
                  <b>Version {v}</b>
                  {v === ev.order.version && ev.order.outOfDate ? <span className="warn-ink"> · the event changed since</span> : null}
                </span>
                <Button kind="quiet" compact icon="eye" onClick={() => setPaper({ kind: "event-order", entryId: entry.id, version: v, label: `The kitchen's order · version ${v}` })}>
                  Preview
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </StepCard>
      <PaperDrawer paper={paper} onClose={() => setPaper(null)} />
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// The event: what it is
// ---------------------------------------------------------------------------------------------

function EventDetailsCard({ entry, ev, editable, flow }: { entry: EntryDetail; ev: api.EventView; editable: boolean; flow?: string }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const [open, setOpen] = useState(false);
  const [d, setD] = useState({ title: ev.booking.title, people: String(ev.booking.people), needs: ev.booking.needs ?? "", teamNotes: ev.booking.teamNotes ?? "" });
  useEffect(() => {
    if (!open) setD({ title: ev.booking.title, people: String(ev.booking.people), needs: ev.booking.needs ?? "", teamNotes: ev.booking.teamNotes ?? "" });
  }, [ev.booking, open]);
  const save = useMutation({
    mutationFn: () => {
      const people = Number(d.people);
      if (!d.title.trim()) throw new Error("Say what the event is");
      if (!Number.isInteger(people) || people < 1) throw new Error("Say how many people");
      return api.updateEventDetails(session!, entry.id, { title: d.title.trim(), people, needs: d.needs.trim() || null, teamNotes: d.teamNotes.trim() || null });
    },
    onSuccess: () => { toast.success("Saved"); setOpen(false); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  return (
    <StepCard
      flow={flow}
      title="The event"
      status={`${ev.booking.title} · ${plural(ev.booking.people, "person", "people")}`}
      acts={editable && !open ? <Button kind="secondary" compact onClick={() => setOpen(true)}>Edit</Button> : null}
    >
      {open ? (
        <div className="ev-form">
          <label className="field">
            <span>What it is</span>
            <input className="input" value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} />
          </label>
          <label className="field narrow">
            <span>People</span>
            <input className="input" type="number" min={1} value={d.people} onChange={(e) => setD({ ...d, people: e.target.value })} />
          </label>
          <label className="field wide">
            <span>They need</span>
            <input className="input" value={d.needs} placeholder="Projector and screen, 2 microphones, flip chart" onChange={(e) => setD({ ...d, needs: e.target.value })} />
          </label>
          <label className="field wide">
            <span>Notes for the kitchen and the hall team</span>
            <input className="input" value={d.teamNotes} placeholder="6 vegetarian, banner on the back wall" onChange={(e) => setD({ ...d, teamNotes: e.target.value })} />
          </label>
          <div className="ev-form-acts">
            <Button kind="quiet" compact onClick={() => setOpen(false)}>Cancel</Button>
            <Button kind="primary" compact className="go" onClick={() => save.mutate()} state={save.isPending ? "inert" : "default"}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
      ) : (
        <dl className="ev-facts">
          <dt>They need</dt>
          <dd>{ev.booking.needs ?? "—"}</dd>
          <dt>For the team</dt>
          <dd>{ev.booking.teamNotes ?? "—"}</dd>
          {ev.figures.package ? (
            <>
              <dt>Priced from</dt>
              <dd>{ev.figures.package.name}</dd>
            </>
          ) : (
            <>
              <dt>Priced from</dt>
              <dd>The hotel&rsquo;s list</dd>
            </>
          )}
        </dl>
      )}
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------
// Halls and days
// ---------------------------------------------------------------------------------------------

type HallDraft = { allocationId: string | null; date: string; spaceId: string; hireKind: HallHireKind; startTime: string; endTime: string; people: string; setupStyle: string; rate: string };

function HallsCard({ entry, ev, halls, editable, today, flow }: { entry: EntryDetail; ev: api.EventView; halls: Array<{ id: string; name: string; capacity: number }>; editable: boolean; today: string | null; flow?: string }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const blank = (): HallDraft => ({
    allocationId: null, date: ev.figures.days.length ? ev.figures.days[ev.figures.days.length - 1].date : today ?? "", spaceId: halls[0]?.id ?? "",
    hireKind: "FULL_DAY", startTime: "", endTime: "", people: String(ev.booking.people), setupStyle: "", rate: "",
  });
  const [draft, setDraft] = useState<HallDraft | null>(null);
  const [check, setCheck] = useState<api.HallCheck | null>(null);
  const [checkErr, setCheckErr] = useState<string | null>(null);

  // The hall's answer as it is typed: free or taken, does the party fit, what it costs this booking.
  useEffect(() => {
    if (!draft || !session || !draft.date || !draft.spaceId) return;
    if (draft.hireKind === "HOURLY" && (!draft.startTime || !draft.endTime)) { setCheck(null); setCheckErr(null); return; }
    let stale = false;
    const t = window.setTimeout(async () => {
      try {
        const r = await api.checkHall(session, {
          date: draft.date, spaceId: draft.spaceId, hireKind: draft.hireKind, startTime: draft.startTime || null, endTime: draft.endTime || null,
          people: Number(draft.people) || null, entryId: entry.id,
        });
        if (!stale) { setCheck(r); setCheckErr(null); }
      } catch (e) {
        if (!stale) { setCheck(null); setCheckErr(errWords(e)); }
      }
    }, 300);
    return () => { stale = true; window.clearTimeout(t); };
  }, [draft, session, entry.id]);

  const save = useMutation({
    mutationFn: () => {
      if (!draft) throw new Error("Nothing to save");
      return api.setEventHall(session!, entry.id, {
        allocationId: draft.allocationId, date: draft.date, spaceId: draft.spaceId, hireKind: draft.hireKind,
        startTime: draft.startTime || null, endTime: draft.endTime || null, people: Number(draft.people) || null,
        setupStyle: draft.setupStyle.trim() || null, rate: draft.rate.trim() === "" ? (draft.allocationId ? undefined : null) : draft.rate.trim(),
      } as api.HallDayInput);
    },
    onSuccess: () => { toast.success(draft?.allocationId ? "Hall changed" : "Hall added"); setDraft(null); setCheck(null); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  const remove = useMutation({
    mutationFn: (allocationId: string) => api.removeEventHall(session!, entry.id, allocationId),
    onSuccess: () => { toast.success("Hall taken off"); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });

  const rows = ev.figures.days.flatMap((d) => d.halls.map((h) => ({ d, h })));
  const capacity = halls.find((h) => h.id === draft?.spaceId)?.capacity ?? 0;
  const people = Number(draft?.people ?? 0);
  const tooMany = !!draft && capacity > 0 && people > capacity;

  return (
    <StepCard
      flow={flow}
      title="Halls and days"
      status={rows.length ? `${plural(ev.figures.days.length, "day")} · ${[...new Set(rows.map((r) => r.h.hall))].join(", ")}` : <b className="stop-ink">No hall yet</b>}
      acts={editable && !draft ? <Button kind="secondary" compact onClick={() => setDraft(blank())}>Add a day</Button> : null}
    >
      {rows.length ? (
        <table className="ev-table">
          <thead>
            <tr>
              <th>Day</th><th>Hall</th><th>Hire</th><th>Time</th><th>Set up as</th><th className="num">People</th><th className="num">Hall hire</th><th />
            </tr>
          </thead>
          <tbody>
            {rows.map(({ d, h }) => (
              <tr key={h.allocationId}>
                <td>{dayLong(d.date)}</td>
                <td>
                  {h.hall} <span className="meta">· {HALL_STATE[h.state] ?? h.state}</span>
                </td>
                <td>{h.hireKind ? HIRE_ONE[h.hireKind] : "—"}{h.hireKind === "HOURLY" ? ` · ${Number(h.units)} h` : ""}</td>
                <td>{h.startTime}–{h.endTime}</td>
                <td>{h.setupStyle ?? "—"}</td>
                <td className="num">{h.people ?? "—"}</td>
                <td className="num">
                  {h.inDayPackage ? <span className="ok-ink">In the day package</span> : Number(h.rate) === 0 ? <span className="ok-ink">Free</span> : money(h.net)}
                  {h.rateTyped ? <span className="meta"> · typed</span> : null}
                </td>
                <td className="acts">
                  {editable && !h.posted ? (
                    <>
                      <Button kind="quiet" compact onClick={() => setDraft({
                        allocationId: h.allocationId, date: d.date, spaceId: h.spaceId, hireKind: h.hireKind ?? "FULL_DAY",
                        startTime: h.startTime ?? "", endTime: h.endTime ?? "", people: String(h.people ?? ""), setupStyle: h.setupStyle ?? "", rate: h.rateTyped ? h.rate : "",
                      })}>Change</Button>
                      <Button kind="quiet" compact onClick={() => remove.mutate(h.allocationId)}>Remove</Button>
                    </>
                  ) : h.posted ? <span className="meta">on the bill</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      {draft ? (
        <div className="ev-form">
          <label className="field">
            <span>Day</span>
            <DateInput value={draft.date} min={today ?? undefined} onChange={(e) => setDraft({ ...draft, date: e.target.value })} />
          </label>
          <label className="field">
            <span>Hall</span>
            <select className="input" value={draft.spaceId} onChange={(e) => setDraft({ ...draft, spaceId: e.target.value })}>
              {halls.map((h) => (
                <option key={h.id} value={h.id}>{h.name} · {h.capacity} people</option>
              ))}
            </select>
          </label>
          <div className="field wide">
            <span>Hire</span>
            <Choice options={HIRE_WORDS} value={draft.hireKind} onChange={(k) => setDraft({ ...draft, hireKind: k, startTime: k === "FULL_DAY" ? "" : draft.startTime, endTime: k === "FULL_DAY" ? "" : draft.endTime })} />
          </div>
          {draft.hireKind !== "FULL_DAY" ? (
            <>
              {draft.hireKind === "HALF_DAY" ? (
                <div className="field wide">
                  <span>Which half</span>
                  <Choice
                    options={[["AM", "Morning 09:00–13:00"], ["PM", "Afternoon 14:00–18:00"], ["EVE", "Evening 18:00–22:00"]] as const}
                    value={draft.startTime === "14:00" ? "PM" : draft.startTime === "18:00" ? "EVE" : draft.startTime === "09:00" || !draft.startTime ? "AM" : null}
                    onChange={(k) => setDraft({ ...draft, startTime: k === "AM" ? "09:00" : k === "PM" ? "14:00" : "18:00", endTime: k === "AM" ? "13:00" : k === "PM" ? "18:00" : "22:00" })}
                  />
                </div>
              ) : null}
              <label className="field narrow">
                <span>From</span>
                <TimeInput value={draft.startTime} onChange={(e) => setDraft({ ...draft, startTime: e.target.value })} aria-label="From" />
              </label>
              <label className="field narrow">
                <span>To</span>
                <TimeInput value={draft.endTime} onChange={(e) => setDraft({ ...draft, endTime: e.target.value })} aria-label="To" />
              </label>
            </>
          ) : null}
          <label className="field narrow">
            <span>People</span>
            <input className="input" type="number" min={1} value={draft.people} onChange={(e) => setDraft({ ...draft, people: e.target.value })} />
          </label>
          <label className="field">
            <span>Set up as</span>
            <input className="input" value={draft.setupStyle} placeholder="Classroom, U-shape, round tables" onChange={(e) => setDraft({ ...draft, setupStyle: e.target.value })} />
          </label>
          <label className="field narrow">
            <span>Price agreed</span>
            <input className="input" inputMode="decimal" value={draft.rate} placeholder="from the list" onChange={(e) => setDraft({ ...draft, rate: e.target.value })} />
          </label>
          <div className="ev-check wide" role={check && !check.free ? "alert" : "status"}>
            {tooMany ? (
              <b className="stop-ink">The hall takes {capacity} people — {people} are asked</b>
            ) : checkErr ? (
              <b className="stop-ink">{checkErr}</b>
            ) : check ? (
              <b className={check.free ? "ok-ink" : "stop-ink"}>
                {check.words}
                {check.free && !draft.rate.trim()
                  ? check.rate
                    ? Number(check.rate.amount) === 0
                      ? " · free"
                      : ` · ${money(check.rate.amount)} (${check.rate.from === "PARTY" ? "their price" : "the hotel's rate"})`
                    : " · no price set this way — type the price agreed"
                  : ""}
              </b>
            ) : draft.hireKind === "HOURLY" ? (
              <span className="meta">Pick the times</span>
            ) : null}
          </div>
          <div className="ev-form-acts">
            <Button kind="quiet" compact onClick={() => { setDraft(null); setCheck(null); }}>Cancel</Button>
            <Button
              kind="primary"
              compact
              className="go"
              state={save.isPending || tooMany || (check != null && !check.free) ? "inert" : "default"}
              onClick={() => save.mutate()}
            >
              {save.isPending ? "Saving…" : draft.allocationId ? "Save the change" : "Add the day"}
            </Button>
          </div>
        </div>
      ) : null}
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------
// Meals and refreshments
// ---------------------------------------------------------------------------------------------

type LineDraft = { eventDate: string; time: string; itemId: string; name: string; kind: string; unit: string; rate: string; forWhom: string; expected: string; sc: boolean; foc: boolean };

function ProgrammeCard({ entry, ev, items, editable, today, flow }: { entry: EntryDetail; ev: api.EventView; items: api.EventPriceList | undefined; editable: boolean; today: string | null; flow?: string }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const days = ev.figures.days;
  const t = ev.figures.totals;
  const [draft, setDraft] = useState<LineDraft | null>(null);
  const [copy, setCopy] = useState<{ from: string; to: string } | null>(null);
  const all = useMemo(() => [...(items?.own ?? []), ...(items?.hotel ?? [])], [items]);
  const pick = (id: string): PriceListItem | undefined => all.find((i) => i.id === id);

  const add = useMutation({
    mutationFn: () => {
      if (!draft) throw new Error("Nothing to add");
      const expected = Number(draft.expected);
      if (!Number.isInteger(expected) || expected < 1) throw new Error("Say how many");
      if (draft.itemId === "OWN") {
        if (!draft.name.trim()) throw new Error("Give the line a name");
        if (!draft.rate.trim()) throw new Error("Type its price");
      }
      return api.addEventLine(session!, entry.id, {
        eventDate: draft.eventDate, time: draft.time || null,
        cateringItemId: draft.itemId && draft.itemId !== "OWN" ? draft.itemId : null,
        name: draft.itemId === "OWN" ? draft.name.trim() : null,
        kind: draft.itemId === "OWN" ? (draft.kind as api.CateringKind) : null,
        unit: draft.itemId === "OWN" ? (draft.unit as api.CateringUnit) : null,
        rate: draft.rate.trim() || null, forWhom: draft.forWhom.trim() || null, expected,
        serviceChargeApplies: draft.sc, isFoc: draft.foc,
      });
    },
    onSuccess: () => { toast.success("Added"); setDraft((d) => (d ? { ...d, itemId: "", name: "", rate: "", time: "", sc: true, foc: false } : d)); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  const removeLine = useMutation({
    mutationFn: (lineId: string) => api.removeEventLine(session!, entry.id, lineId),
    onSuccess: () => { toast.success("Taken off"); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  // One count a line (2026-12-10, operator: "i dont think we need this expected and final here, during
  // stay if there's reduction we can just reduce there"): How many is what is billed. Typing it keeps
  // that count alone — any final or served number written before is cleared — so the bill is the
  // number in the box.
  const count = useMutation({
    mutationFn: (p: { lineId: string; n: number }) => api.updateEventLine(session!, entry.id, p.lineId, { expected: p.n, finalCount: null, served: null }),
    onSuccess: () => void refresh(),
    onError: (e) => toast.error(errWords(e)),
  });
  // A row's own terms, as a room's on the negotiation table (2026-12-10): its service charge, and free
  // of charge. GST is always charged. Agreed before the event starts.
  const lineTerms = useMutation({
    mutationFn: (p: { lineId: string; body: { serviceChargeApplies?: boolean; isFoc?: boolean } }) => api.updateEventLine(session!, entry.id, p.lineId, p.body),
    onSuccess: () => void refresh(),
    onError: (e) => toast.error(errWords(e)),
  });
  const hallTerms = useMutation({
    mutationFn: (p: { allocationId: string; body: { serviceChargeApplies?: boolean; isFoc?: boolean } }) => api.setHallTerms(session!, entry.id, p.allocationId, p.body),
    onSuccess: () => void refresh(),
    onError: (e) => toast.error(errWords(e)),
  });
  const copyM = useMutation({
    mutationFn: () => api.copyEventDay(session!, entry.id, copy!.from, copy!.to),
    onSuccess: () => { toast.success("Day copied"); setCopy(null); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });

  const lineCount = days.reduce((n, d) => n + d.lines.length, 0);
  const blankFor = (date: string): LineDraft => ({ eventDate: date, time: "", itemId: "", name: "", kind: "EXTRA", unit: "PER_HEAD", rate: "", forWhom: "Everyone", expected: String(ev.booking.people), sc: true, foc: false });
  // The terms are agreed before the event starts (the server's own gate: assertTermsOpen).
  const termsOpen = editable && stepNoOfStage(entry.currentStage ?? "S1") <= 5;
  const termsLocked = termsOpen ? undefined : "Agreed before the event began";
  const ck = (key: string, checked: boolean, can: boolean, onChange: (v: boolean) => void, title?: string) => (
    <td key={key} className="ck" title={title}>
      <input type="checkbox" checked={checked} disabled={!can} aria-label={key} onChange={(e) => onChange(e.target.checked)} />
    </td>
  );
  const gstCell = (key: string) => (
    <td key={key} className="ck" title="GST is charged on every row">
      <input type="checkbox" checked disabled aria-label={key} />
    </td>
  );
  const set = (patch: Partial<LineDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const ready = !!draft && !!draft.itemId && (draft.itemId !== "OWN" || (!!draft.name.trim() && !!draft.rate.trim()));
  const COLS = 9;

  return (
    <StepCard
      flow={flow}
      title="Meals and refreshments"
      status={lineCount ? `${plural(lineCount, "item")} over ${plural(days.length, "day")}` : days.length ? "Nothing on the programme yet — a hall alone is fine" : "Add the days first"}
      acts={editable && days.length > 1 ? <Button kind="quiet" compact onClick={() => setCopy({ from: days[0].date, to: days[1].date })}>Copy a day</Button> : null}
    >
      {days.length ? (
        // Drawn as the room booking's Negotiation table (2026-12-10): a band a day, its hall and its
        // items one row each, the counts typed in their boxes, the total under it.
        <div className="desk-root tool">
          <div className="rct">
            <div className="rct-scroll">
              <table className="rct-t ev-rct">
                <thead>
                  <tr className="grp">
                    <th colSpan={3}>The item</th>
                    <th />
                    <th colSpan={5}>Charges</th>
                  </tr>
                  <tr>
                    <th className="l">Time</th>
                    <th className="l">Item</th>
                    <th className="l">For</th>
                    <th>How many</th>
                    <th>Rate</th>
                    <th title="Before service charge and GST">Amount</th>
                    <th title="Service charge">SC</th>
                    <th>GST</th>
                    <th title="Free of charge">FOC</th>
                  </tr>
                </thead>
                {days.map((d) => {
                  const adding = !!draft && draft.eventDate === d.date;
                  const own = adding && draft!.itemId === "OWN";
                  const picked = adding ? pick(draft!.itemId) : undefined;
                  const open = editable && !d.posted;
                  return (
                    <tbody key={d.date} className="rct-stay">
                      <tr className="nightband stayhead">
                        <td colSpan={COLS}>
                          <div className="nb-in">
                            <b className="nb-date">{dayLong(d.date)}</b>
                            <span className="nb-meta">{plural(d.lines.length, "item")}</span>
                            <span className="st-right">
                              {d.posted ? <span className="chip ok">On the bill</span> : null}
                              <span className="st-total">{money(d.net)}</span>
                            </span>
                          </div>
                        </td>
                      </tr>
                      {d.halls.map((h) => (
                        <tr key={h.allocationId} className="ev-hall-row">
                          <td className="l">{h.startTime && h.endTime ? `${h.startTime}–${h.endTime}` : "All day"}</td>
                          <td className="l">
                            <b>{h.hall}</b> · hall, {h.hireKind ? HIRE_ONE[h.hireKind] : "hire"}
                          </td>
                          <td className="l">{plural(h.people ?? ev.booking.people, "person", "people")}</td>
                          <td className="mut">—</td>
                          <td className="num">{h.inDayPackage ? <span className="ok-ink">in the day package</span> : Number(h.rate) === 0 ? <span className="ok-ink">free</span> : money(h.rate)}</td>
                          <td className="num">{h.isFoc ? <span className="ok-ink">FOC</span> : h.inDayPackage || Number(h.rate) === 0 ? <span className="ok-ink">free</span> : money(h.net)}</td>
                          {ck(`SC · ${h.hall}`, h.serviceChargeApplies, termsOpen && !h.posted, (v) => hallTerms.mutate({ allocationId: h.allocationId, body: { serviceChargeApplies: v } }), termsLocked)}
                          {gstCell(`GST · ${h.hall}`)}
                          {ck(`FOC · ${h.hall}`, h.isFoc, termsOpen && !h.posted, (v) => hallTerms.mutate({ allocationId: h.allocationId, body: { isFoc: v } }), termsLocked)}
                        </tr>
                      ))}
                      {d.lines.map((l) => (
                        <tr key={l.id}>
                          <td className="l">{l.time ?? "All day"}</td>
                          <td className="l ev-item">
                            <b>{l.name}</b>
                            {l.kind === "DAY_PACKAGE" && l.covers.length ? <span className="ev-sub">{l.covers.join(", ")}</span> : null}
                            {open && !l.posted ? (
                              <button type="button" className="ev-x" aria-label={`Take ${l.name} off`} title="Take it off" onClick={() => removeLine.mutate(l.id)}>
                                ×
                              </button>
                            ) : null}
                          </td>
                          <td className="l">{l.forWhom ?? "—"}</td>
                          <td className={l.unit === "PER_HEAD" && l.billed > ev.booking.people ? "warn" : undefined} title={l.unit === "PER_HEAD" && l.billed > ev.booking.people ? `More than the event's ${ev.booking.people} people` : undefined}>
                            <CountCell value={l.billed} editable={open && !l.posted} label={`How many · ${l.name}`} onSave={(n) => count.mutate({ lineId: l.id, n })} />
                          </td>
                          <td className="num">
                            {money(l.rate)}
                            {l.rateTyped ? <span className="ev-sub">typed</span> : null}
                          </td>
                          <td className="num">{l.isFoc ? <span className="ok-ink">FOC</span> : money(l.net)}</td>
                          {ck(`SC · ${l.name}`, l.serviceChargeApplies, termsOpen && !l.posted, (v) => lineTerms.mutate({ lineId: l.id, body: { serviceChargeApplies: v } }), termsLocked)}
                          {gstCell(`GST · ${l.name}`)}
                          {ck(`FOC · ${l.name}`, l.isFoc, termsOpen && !l.posted, (v) => lineTerms.mutate({ lineId: l.id, body: { isFoc: v } }), termsLocked)}
                        </tr>
                      ))}
                      {adding && draft ? (
                        <tr
                          className="ev-draft"
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT" && ready && !add.isPending) add.mutate();
                            if (e.key === "Escape") setDraft(null);
                          }}
                        >
                          <td className="l">
                            <TimeInput value={draft.time} onChange={(e) => set({ time: e.target.value })} aria-label="Time" placeholder="All day" />
                          </td>
                          <td className="l">
                            <select className="input" aria-label="Item" value={draft.itemId} autoFocus onChange={(e) => set({ itemId: e.target.value })}>
                              <option value="">Pick from the list…</option>
                              {items?.own.length ? (
                                <optgroup label={items.package?.name ?? "Their list"}>
                                  {items.own.map((i) => <option key={i.id} value={i.id}>{KIND_GROUP[i.kind]} · {i.name} · {money(i.rate)} {i.unit === "PER_PIECE" ? "a piece" : "a head"}</option>)}
                                </optgroup>
                              ) : null}
                              <optgroup label="The hotel's list">
                                {(items?.hotel ?? []).map((i) => <option key={i.id} value={i.id}>{KIND_GROUP[i.kind]} · {i.name} · {money(i.rate)} {i.unit === "PER_PIECE" ? "a piece" : "a head"}</option>)}
                              </optgroup>
                              <option value="OWN">Something not on a list…</option>
                            </select>
                            {own ? (
                              <div className="ev-own">
                                <input className="input" type="text" aria-label="Its name" placeholder="Its name" value={draft.name} onChange={(e) => set({ name: e.target.value })} />
                                <select className="input" aria-label="Per" value={draft.unit} onChange={(e) => set({ unit: e.target.value })}>
                                  <option value="PER_HEAD">a head</option>
                                  <option value="PER_PIECE">a piece</option>
                                </select>
                                <select className="input" aria-label="Kind" value={draft.kind} onChange={(e) => set({ kind: e.target.value })}>
                                  {Object.entries(KIND_GROUP).filter(([k]) => k !== "DAY_PACKAGE").map(([k, w]) => <option key={k} value={k}>{w}</option>)}
                                </select>
                              </div>
                            ) : null}
                            {picked?.kind === "DAY_PACKAGE" ? (
                              <span className="ev-sub">One price a head for the day: {[picked.includesHall ? "the hall" : null, ...picked.covers].filter(Boolean).join(", ")}</span>
                            ) : null}
                          </td>
                          <td className="l">
                            <input className="input ev-for" type="text" aria-label="For" value={draft.forWhom} placeholder="Everyone" onChange={(e) => set({ forWhom: e.target.value })} />
                          </td>
                          <td>
                            <input type="text" inputMode="numeric" aria-label="How many" value={draft.expected} onFocus={(e) => e.target.select()} onMouseUp={(e) => e.preventDefault()} onChange={(e) => set({ expected: e.target.value.replace(/[^\d]/g, "") })} />
                          </td>
                          <td>
                            <input
                              type="text"
                              className="wide"
                              inputMode="decimal"
                              aria-label="Price"
                              value={draft.rate}
                              placeholder={picked ? Number(picked.rate).toFixed(2) : own ? "price" : ""}
                              onChange={(e) => set({ rate: e.target.value })}
                            />
                          </td>
                          <td className="acts">
                            <Button
                              className={ready ? "go" : undefined}
                              compact
                              state={add.isPending ? "working" : ready ? "default" : "inert"}
                              title={ready ? undefined : own ? "give it a name and a price" : "pick the item"}
                              workingLabel="Adding…"
                              onClick={() => add.mutate()}
                            >
                              Add
                            </Button>
                            <Button kind="secondary" compact onClick={() => setDraft(null)}>
                              Done
                            </Button>
                          </td>
                          {ck("SC · the new item", draft.sc, termsOpen, (v) => set({ sc: v }))}
                          {gstCell("GST · the new item")}
                          {ck("FOC · the new item", draft.foc, termsOpen, (v) => set({ foc: v }))}
                        </tr>
                      ) : null}
                      {open && !adding ? (
                        <tr className="rct-fullrow">
                          <td colSpan={COLS}>
                            <div className="rct-full-in">
                              <Button kind="secondary" compact onClick={() => setDraft(blankFor(d.date))}>
                                Add an item
                              </Button>
                              {!d.lines.length ? <span className="meta">Nothing on this day yet.</span> : null}
                            </div>
                          </td>
                        </tr>
                      ) : !d.lines.length && !adding ? (
                        <tr className="rct-fullrow">
                          <td colSpan={COLS} className="meta">
                            Nothing on this day.
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  );
                })}
                <tfoot>
                  <tr className="sumrow">
                    <td className="room">Σ</td>
                    <td colSpan={4} />
                    <td className="money">{money(t.net)}</td>
                    <td className="money" title="Service charge">{money(t.serviceCharge)}</td>
                    <td className="money" title="GST">{money(t.gst)}</td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
            {/* The total the table is for — every figure the server's own (eventFigures). */}
            <div className="rct-live">
              <span className="k">Event total</span>
              <span className="parts">
                <i>Net</i> {money(t.net)} <i>+ SC</i> {money(t.serviceCharge)} <i>+ GST</i> {money(t.gst)}
              </span>
              <b className="tot">{money(t.total)}</b>
              <span className="ln" />
            </div>
          </div>
        </div>
      ) : null}

      <DsDialog
        open={!!copy}
        onClose={() => setCopy(null)}
        closeX
        title="Copy a day"
        footer={
          <>
            <Button kind="quiet" onClick={() => setCopy(null)}>Cancel</Button>
            <Button kind="primary" className="go" state={copyM.isPending ? "inert" : "default"} onClick={() => copyM.mutate()}>Copy</Button>
          </>
        }
      >
        {copy ? (
          <div className="ev-form">
            <label className="field">
              <span>Copy</span>
              <select className="input" value={copy.from} onChange={(e) => setCopy({ ...copy, from: e.target.value })}>
                {days.map((d) => <option key={d.date} value={d.date}>{dayLong(d.date)}</option>)}
              </select>
            </label>
            <label className="field">
              <span>Onto</span>
              <select className="input" value={copy.to} onChange={(e) => setCopy({ ...copy, to: e.target.value })}>
                {days.filter((d) => d.date !== copy.from && !d.posted).map((d) => <option key={d.date} value={d.date}>{dayLong(d.date)}</option>)}
              </select>
            </label>
          </div>
        ) : null}
      </DsDialog>
    </StepCard>
  );
}

/** How many — a box like the room table's, saved when left or on Enter. */
function CountCell({ value, editable, label, onSave }: { value: number; editable: boolean; label: string; onSave: (n: number) => void }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  if (!editable) return <span className="ev-count">{value}</span>;
  return (
    <input
      type="text"
      inputMode="numeric"
      aria-label={label}
      value={v}
      // A click takes the whole number, so what is typed replaces it (a "12" typed into "18" was 1128).
      onFocus={(e) => e.target.select()}
      onMouseUp={(e) => e.preventDefault()}
      onChange={(e) => setV(e.target.value.replace(/[^\d]/g, ""))}
      onBlur={() => {
        const n = Number(v);
        if (v.trim() !== "" && Number.isInteger(n) && n !== value) onSave(n);
        else setV(String(value));
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") {
          setV(String(value));
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
}

// ---------------------------------------------------------------------------------------------
// The quotation
// ---------------------------------------------------------------------------------------------

const QUOTE_WORD: Record<string, { word: string; tone: "success" | "warning" | "quiet" | "default" }> = {
  DRAFT: { word: "made · not sent", tone: "warning" },
  SENT: { word: "sent · awaiting the answer", tone: "warning" },
  ACCEPTED: { word: "accepted", tone: "success" },
  SUPERSEDED: { word: "replaced", tone: "quiet" },
  EXPIRED: { word: "lapsed", tone: "warning" },
};
const QUOTE_ANSWERS = [
  ["WRITTEN", "They wrote to us"],
  ["VERBAL", "They told us"],
] as const;
const QUOTE_CHANNELS = [
  ["EMAIL", "Email"],
  ["WHATSAPP", "WhatsApp"],
] as const;
const quoteNumber = (q: api.EventQuotationRow) => `${q.referenceNumber}${q.versionNumber > 1 ? ` · v${q.versionNumber}` : ""}`;

/**
 * The event's quotation, worked as a booking's is (2026-12-10, operator: "the quotation needs some
 * working, like how it done in room booking, even the view opens a new tab instead"): its number and
 * version with where it stands, Preview in the drawer beside the page, Send in a box with the paper
 * beside it, the guest's answer recorded on the card, and its earlier versions under it.
 */
function QuotationCard({ entry, ev, flow }: { entry: EntryDetail; ev: api.EventView; flow?: string }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const tz = useHotelClock(60_000).tz;
  const current = ev.quotations.find((x) => x.state !== "SUPERSEDED" && !x.supersededAt) ?? null;
  const earlier = ev.quotations.filter((x) => x.id !== current?.id);
  const [paper, setPaper] = useState<PaperRef | null>(null);
  const [sending, setSending] = useState(false);
  const [answerOpen, setAnswerOpen] = useState(false);
  const [how, setHow] = useState<"WRITTEN" | "VERBAL" | null>(null);
  const [said, setSaid] = useState("");
  const live = entry.currentStage === "S2" && entry.status === "ACTIVE";
  const changed = !!current && Number(current.totalAmount).toFixed(2) !== ev.figures.totals.total;

  const make = useMutation({
    mutationFn: () => api.makeEventQuotation(session!, entry.id),
    onSuccess: () => {
      toast.success(current ? "A new version of the quotation is made" : "The quotation is made");
      void refresh();
    },
    onError: (e) => toast.error(errWords(e)),
  });
  const accept = useMutation({
    mutationFn: () => api.acceptEventQuotation(session!, current!.id, { method: how ?? "WRITTEN", note: said.trim() || null }),
    onSuccess: () => {
      toast.success(`${quoteNumber(current!)} accepted — the answer is on record`);
      setAnswerOpen(false);
      setHow(null);
      setSaid("");
      void refresh();
    },
    onError: (e) => toast.error(errWords(e)),
  });
  const answerReady = how === "WRITTEN" || (how === "VERBAL" && said.trim().length > 0);
  const view = (q: api.EventQuotationRow) => setPaper({ kind: "event-quotation", id: q.id, label: `Quotation ${quoteNumber(q)}` });

  if (!current) {
    return (
      <StepCard
        flow={flow}
        flowAfter={flow ? "programme" : undefined}
        title="The quotation"
        icon="file"
        status={<b className="stop-ink">Not made yet</b>}
        acts={
          live ? (
            <Button className="go" compact state={make.isPending ? "working" : "default"} workingLabel="Making it…" onClick={() => make.mutate()}>
              Make the quotation
            </Button>
          ) : null
        }
      >
        <p className="meta">It is made from the halls and the meals as they stand, priced from {ev.figures.package?.name ?? "the hotel's list"}.</p>
      </StepCard>
    );
  }
  const state = QUOTE_WORD[current.state] ?? { word: current.state.toLowerCase(), tone: "default" as const };
  return (
    <StepCard
      flow={flow}
      flowAfter={flow ? "programme" : undefined}
      title={`Quotation · ${current.referenceNumber} · v${current.versionNumber}`}
      icon="file"
      right={
        <Chip tone={state.tone} icon={current.state === "ACCEPTED" ? "check" : undefined}>
          {state.word}
        </Chip>
      }
      acts={
        <>
          <Button kind="secondary" compact icon="eye" onClick={() => view(current)}>
            Preview
          </Button>
          {live && changed ? (
            <Button kind="secondary" compact state={make.isPending ? "working" : "default"} workingLabel="Making it…" onClick={() => make.mutate()}>
              Make it again
            </Button>
          ) : null}
          {live && current.state === "DRAFT" ? (
            <Button className={changed ? undefined : "go"} compact icon="send" state={changed ? "inert" : "default"} reason={changed ? "make it again first" : undefined} onClick={() => setSending(true)}>
              Send
            </Button>
          ) : null}
        </>
      }
    >
      <div className="sm">
        Made {fmtStamp(current.createdAt, tz)} · <span className="money">{money(current.totalAmount)}</span> quoted
      </div>
      <div className="sm" style={{ marginTop: 6, display: "grid", gap: 3 }}>
        {current.sentAt ? (
          <span>
            <Icon name="send" /> Sent {fmtStamp(current.sentAt, tz)}
            {current.sentTo ? <span className="meta"> · to {current.sentTo}</span> : null}
          </span>
        ) : null}
        {changed ? (
          <b className="stop-ink" role="alert">
            The event changed since this quotation — it is {money(ev.figures.totals.total)} now. Make it again before sending.
          </b>
        ) : null}
      </div>

      {current.state === "SENT" || current.state === "ACCEPTED" ? (
        <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--line)", display: "grid", gap: 6 }}>
          <b className="sm">The guest&rsquo;s answer</b>
          {current.state === "ACCEPTED" ? (
            <span className="sm ok-ink">
              <Icon name="check" /> Accepted{current.acceptedAt ? ` · ${fmtStamp(current.acceptedAt, tz)}` : ""}
            </span>
          ) : !answerOpen ? (
            <>
              <span className="sm">
                <Icon name="clock" /> Awaiting their answer
              </span>
              {live ? (
                <div className="row-acts">
                  <Button className="go" compact onClick={() => setAnswerOpen(true)}>
                    Record the answer
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <div className="bind provisional" style={{ display: "grid", gap: 8 }}>
              <div className="field">
                <label>How did they accept?</label>
                <Choice options={QUOTE_ANSWERS} value={how} onChange={setHow} />
              </div>
              {how ? (
                <div className="field">
                  <label>{how === "VERBAL" ? "What they said · the words are the record" : "A note · optional"}</label>
                  <textarea
                    className="input"
                    rows={2}
                    value={said}
                    onChange={(e) => setSaid(e.target.value)}
                    placeholder={how === "VERBAL" ? "'yes, go ahead with the lunch for 20'" : "Email from the Ministry, 10 Dec"}
                  />
                </div>
              ) : null}
              <div className="row-acts">
                <Button kind="quiet" compact onClick={() => setAnswerOpen(false)}>
                  Not now
                </Button>
                <Button
                  className={answerReady ? "go" : undefined}
                  compact
                  state={accept.isPending ? "working" : answerReady ? "default" : "inert"}
                  reason={answerReady ? undefined : how === "VERBAL" ? "write what they said first" : "choose how they answered first"}
                  onClick={() => accept.mutate()}
                >
                  Record the acceptance
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {earlier.length ? (
        <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--line)" }}>
          <b className="sm">Earlier versions</b>
          <ul className="ev-papers">
            {earlier.map((q) => (
              <li key={q.id}>
                <span>
                  {quoteNumber(q)} · {money(q.totalAmount)} <span className="meta">· {(QUOTE_WORD[q.supersededAt ? "SUPERSEDED" : q.state] ?? { word: q.state }).word} · {fmtStamp(q.sentAt ?? q.createdAt, tz)}</span>
                </span>
                <Button kind="quiet" compact icon="eye" onClick={() => view(q)}>
                  Preview
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <PaperDrawer paper={paper} onClose={() => setPaper(null)} />
      {sending ? <EventQuotationSendDialog entry={entry} q={current} onClose={() => setSending(false)} onSent={() => { setSending(false); void refresh(); }} /> : null}
    </StepCard>
  );
}

/** The event's quotation sent from a box with the paper beside it, as a booking's quotation is. */
function EventQuotationSendDialog({ entry, q, onClose, onSent }: { entry: EntryDetail; q: api.EventQuotationRow; onClose: () => void; onSent: () => void }) {
  const { session } = useSession();
  const phoneRules = usePhoneRules();
  const recipient = useInvoiceRecipient(entry);
  const [channel, setChannel] = useState<"EMAIL" | "WHATSAPP">("EMAIL");
  const [to, setTo] = useState("");
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (touched) return;
    setTo(channel === "EMAIL" ? recipient.defaultTo : recipient.phone);
  }, [channel, touched, recipient.defaultTo, recipient.phone]);
  const typed = to.trim();
  const emailish = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed);
  const numberBad = channel === "WHATSAPP" ? problemOfPhone(phoneRules, typed) : null;
  const ok = channel === "WHATSAPP" ? typed.length > 0 && !numberBad : emailish;
  const send = useMutation({
    mutationFn: () => api.sendEventQuotation(session!, q.id, { channel, to: typed || null }),
    onSuccess: () => {
      toast.success(channel === "EMAIL" ? `${quoteNumber(q)} sent by email to ${typed}` : `${quoteNumber(q)} recorded as sent on WhatsApp to ${typed}`);
      onSent();
    },
    onError: (e) => toast.error(errWords(e)),
  });
  const hint =
    channel === "WHATSAPP"
      ? "send it on WhatsApp yourself — the desk records the send with this number"
      : !typed
        ? recipient.party
          ? `No email for ${recipient.party} or its contact person — type the address`
          : "no email on file — type one"
        : !emailish
          ? "that is not an email address"
          : recipient.defaultWhose && typed === recipient.defaultTo
            ? recipient.defaultWhose
            : "the send is recorded on the booking with this address";
  return (
    <DsDialog
      open
      onClose={onClose}
      closeX
      busy={send.isPending}
      beside={<SendPaperPanel paper={{ kind: "event-quotation", id: q.id, label: `Quotation ${quoteNumber(q)}` }} />}
      title={`Send quotation ${quoteNumber(q)}`}
      caseLines={[`Version ${q.versionNumber}`, `${money(q.totalAmount)} quoted`]}
      footer={
        <>
          <Button kind="quiet" state={send.isPending ? "inert" : "default"} onClick={onClose}>
            Not now
          </Button>
          <Button kind="secondary" icon="print" onClick={() => api.openEventPdf(session!, `/api/event-quotations/${q.id}/pdf`).catch((e) => toast.error(errWords(e)))}>
            Print instead
          </Button>
          <Button
            className={ok ? "go" : undefined}
            icon="send"
            state={send.isPending ? "working" : ok ? "default" : "inert"}
            reason={ok ? undefined : channel === "WHATSAPP" ? (numberBad ?? "put in the WhatsApp number") : "type an email address"}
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
          options={QUOTE_CHANNELS}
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
    </DsDialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Who pays, and money before the event
// ---------------------------------------------------------------------------------------------

function PayerCard({ entry, ev, flow }: { entry: EntryDetail; ev: api.EventView; flow?: string }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const bank = useBankEntry();
  const [payOpen, setPayOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [methodPay, setMethodPay] = useState<string>("CASH");
  const party = entry.inquiry?.corporateAccount?.displayName ?? entry.inquiry?.travelAgent?.displayName ?? null;
  const setPayer = useMutation({
    mutationFn: (p: "DIRECT_BILL" | "GUEST_PAY") => api.setEventPayer(session!, entry.id, p),
    onSuccess: () => { toast.success("Saved"); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  const pay = useMutation({
    mutationFn: async () => {
      const n = Number(amount);
      if (!(n > 0)) throw new Error("Type the amount");
      const missing = bank.missing(methodPay);
      if (missing) throw new Error(`For ${METHODS.find((m) => m[0] === methodPay)?.[1].toLowerCase()}, ${missing}`);
      const { apiRequest } = await import("@/lib/api/client");
      return apiRequest(`/api/folios/${ev.folio!.id}/payments`, {
        method: "POST", session: session!, body: { entryId: entry.id, amount: n, paymentMethod: methodPay, ...bank.body(methodPay) },
      });
    },
    onSuccess: () => { toast.success("Payment recorded"); setPayOpen(false); setAmount(""); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  const stepNo = stepNoOfStage(entry.currentStage ?? "S1");
  const options = ev.payerChoices.map((p) => [p, p === "DIRECT_BILL" ? `${party ?? "The account"} pays` : "The guest pays"] as const);
  return (
    <StepCard
      flow={flow}
      title="Who pays"
      status={ev.folio?.billingModel ? (ev.folio.billingModel === "DIRECT_BILL" ? `${party ?? "The account"} — the bill goes to them` : "The guest") : <b className="stop-ink">Not said yet</b>}
      acts={ev.folio && ev.folio.state === "PROVISIONAL" && stepNo >= 3 && stepNo <= 6 ? <Button kind="secondary" compact onClick={() => setPayOpen(true)}>Take a payment</Button> : null}
    >
      {stepNo === 3 ? <Choice options={options} value={(ev.folio?.billingModel as "DIRECT_BILL" | "GUEST_PAY" | null) ?? null} onChange={(p) => setPayer.mutate(p)} /> : null}
      <DsDialog
        open={payOpen}
        onClose={() => setPayOpen(false)}
        closeX
        title="Take a payment"
        footer={
          <>
            <Button kind="quiet" onClick={() => setPayOpen(false)}>Cancel</Button>
            <Button kind="primary" className="go" state={pay.isPending ? "inert" : "default"} onClick={() => pay.mutate()}>Record it</Button>
          </>
        }
      >
        <div className="ev-form">
          <label className="field narrow">
            <span>Amount</span>
            <input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <div className="field wide">
            <span>How</span>
            <Choice options={METHODS} value={methodPay as (typeof METHODS)[number][0]} onChange={setMethodPay} />
          </div>
          <div className="wide">
            <BankFields entry={bank} method={methodPay} />
          </div>
        </div>
      </DsDialog>
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------
// The event order
// ---------------------------------------------------------------------------------------------

function OrderCard({ entry, ev }: { entry: EntryDetail; ev: api.EventView }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const [paper, setPaper] = useState<PaperRef | null>(null);
  const make = useMutation({
    mutationFn: () => api.makeEventOrder(session!, entry.id),
    onSuccess: (r) => { toast.success(`Event order version ${r.version} made`); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  const v = ev.order.version;
  return (
    <StepCard
      title="The kitchen's order"
      status={
        v ? (
          ev.order.outOfDate ? <b className="stop-ink">Version {v} — the event changed since</b> : <>Version {v}, for the kitchen and the hall team</>
        ) : (
          <b className="stop-ink">Not made yet</b>
        )
      }
      acts={
        <>
          {v ? (
            <Button kind="secondary" compact icon="eye" onClick={() => setPaper({ kind: "event-order", entryId: entry.id, version: v, label: `The kitchen's order · version ${v}` })}>
              Preview
            </Button>
          ) : null}
          {!v || ev.order.outOfDate ? (
            <Button kind="primary" className="go" compact state={make.isPending ? "inert" : "default"} onClick={() => make.mutate()}>
              {v ? `Make version ${v + 1}` : "Make the event order"}
            </Button>
          ) : null}
        </>
      }
    >
      <PaperDrawer paper={paper} onClose={() => setPaper(null)} />
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------
// Final numbers
// ---------------------------------------------------------------------------------------------

function FinalNumbersCard({ entry, ev }: { entry: EntryDetail; ev: api.EventView }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const tz = useHotelClock(60_000).tz;
  const due = ev.finalNumbers.dueAt;
  const [ownOpen, setOwnOpen] = useState(false);
  const [ownAt, setOwnAt] = useState("");
  const setOwn = useMutation({
    // The box is on the hotel's clock (Bhutan, UTC+6), whatever the computer's own zone.
    mutationFn: () => api.updateEventDetails(session!, entry.id, { finalNumbersDueAt: ownAt ? new Date(`${ownAt}:00+06:00`).toISOString() : null }),
    onSuccess: () => { toast.success("Saved"); setOwnOpen(false); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  // The numbers as they stand in the table, marked final (2026-12-10: one count a line, How many).
  const given = useMutation({
    mutationFn: () => api.giveFinalNumbers(session!, entry.id, []),
    onSuccess: () => { toast.success("The numbers are final"); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  const dueWords = due ? new Date(due).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Thimphu" }) : "—";
  const done = !!ev.finalNumbers.givenAt;
  return (
    <StepCard
      title="The final numbers"
      status={
        done ? (
          <span className="ok-ink">Final · {fmtStamp(ev.finalNumbers.givenAt, tz)}</span>
        ) : (
          <b className={ev.finalNumbers.past ? "stop-ink" : "warn-ink"}>
            Due by {dueWords}
            {ev.finalNumbers.own ? " (this event's own time)" : ""}
            {ev.finalNumbers.past ? " — past" : ""}
          </b>
        )
      }
      acts={
        <>
          <Button kind="quiet" compact onClick={() => setOwnOpen(true)}>Change the time</Button>
          {done ? null : (
            <Button className="go" compact state={given.isPending ? "working" : "default"} workingLabel="Saving…" onClick={() => given.mutate()}>
              The numbers are final
            </Button>
          )}
        </>
      }
    >
      {done ? null : <p className="sm">If their numbers changed, change How many in the table below, then mark them final.</p>}
      <DsDialog
        open={ownOpen}
        onClose={() => setOwnOpen(false)}
        closeX
        title="When the final numbers are due"
        footer={
          <>
            <Button kind="quiet" onClick={() => setOwnOpen(false)}>Cancel</Button>
            <Button kind="secondary" onClick={() => { setOwnAt(""); setOwn.mutate(); }}>Use the hotel&rsquo;s time</Button>
            <Button kind="primary" className="go" state={!ownAt || setOwn.isPending ? "inert" : "default"} onClick={() => setOwn.mutate()}>Save</Button>
          </>
        }
      >
        <label className="field">
          <span>Due by</span>
          <DateTimeInput value={ownAt} onChange={(e) => setOwnAt(e.target.value)} aria-label="Due by" />
        </label>
      </DsDialog>
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------
// Stay: each day on the bill
// ---------------------------------------------------------------------------------------------

function DaysOnBillCard({ entry, ev, today, flow }: { entry: EntryDetail; ev: api.EventView; today: string | null; flow?: string }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const post = useMutation({
    mutationFn: (day: string) => api.postEventDay(session!, entry.id, day),
    onSuccess: (r) => { toast.success(`${dayLong(r.day)} is on the bill`); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  const waiting = ev.figures.days.filter((d) => !d.posted);
  return (
    <StepCard
      flow={flow}
      title="Each day on the bill"
      status={waiting.length ? <b className="warn-ink">{plural(waiting.length, "day")} not on the bill yet</b> : <span className="ok-ink">Every day is on the bill</span>}
    >
      <ul className="ev-days-bill">
        {ev.figures.days.map((d) => (
          <li key={d.date}>
            <span>{dayLong(d.date)}</span>
            <span className="num">{money(d.total)}</span>
            {d.posted ? (
              <span className="chip ok">On the bill</span>
            ) : today && d.date <= today ? (
              <Button kind="primary" compact className="go" state={post.isPending ? "inert" : "default"} onClick={() => post.mutate(d.date)}>
                Put it on the bill
              </Button>
            ) : (
              <span className="meta">from {fmtDay(d.date)}</span>
            )}
          </li>
        ))}
      </ul>
      <p className="meta">If fewer or more were served, change How many in the table first. The night audit puts a day on the bill by itself once the day has ended.</p>
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------
// Negotiation and Set up: the check before Reserve (Policy 67, moved here from the room booking on
// 2026-12-10, operator: "move it onto the event booking"). Who may check is Admin › Who approves.
// ---------------------------------------------------------------------------------------------

function CheckCard({ entry, ev, tz, flow }: { entry: EntryDetail; ev: api.EventView; tz: string; flow?: string }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const rule = useMayApprove("EVENT_CHECK", session?.actorLevel === "L2" || session?.actorLevel === "L3" || session?.actorLevel === "L4");
  const [open, setOpen] = useState(false);
  const [venue, setVenue] = useState(false);
  const [catering, setCatering] = useState(false);
  const [av, setAv] = useState(false);
  const [note, setNote] = useState("");
  useEffect(() => {
    if (!open) return;
    setVenue(false);
    setCatering(false);
    setAv(false);
    setNote("");
  }, [open]);
  const c = ev.check;
  const halls = ev.figures.days.flatMap((d) => d.halls.map((h) => ({ key: h.allocationId, words: `${h.hall} · ${fmtDay(d.date)}${h.startTime && h.endTime ? ` · ${h.startTime}–${h.endTime}` : ""}` })));
  const lines = ev.figures.days.reduce((n, d) => n + d.lines.length, 0);
  const run = useMutation({
    mutationFn: () => api.checkEvent(session!, entry.id, { venue, catering, audioVisual: av, note: note.trim() || null }),
    onSuccess: () => {
      toast.success("Checked — the event can be reserved");
      setOpen(false);
      void refresh();
    },
    onError: (e) => toast.error(errWords(e)),
  });
  const all = venue && catering && av;
  const done = c.checked && !c.stale;
  // It holds Reserve at Set up; at Negotiation it may be done early, and is not yet owed.
  const due = entry.currentStage === "S3";
  const tick = (label: string, v: boolean, set: (x: boolean) => void) => (
    <label className="sm" style={{ display: "flex", gap: 8, alignItems: "center", cursor: "pointer" }}>
      <input type="checkbox" checked={v} onChange={(e) => set(e.target.checked)} />
      {label}
    </label>
  );
  return (
    <StepCard
      flow={flow}
      title="Checked before Reserve"
      status={
        done ? (
          <span className="ok-ink">Checked by {c.by} · {fmtStamp(c.at, tz)}</span>
        ) : c.stale ? (
          <b className={due ? "stop-ink" : undefined} role={due ? "alert" : undefined}>The hall or the programme changed after it was checked — check it again</b>
        ) : due ? (
          <b className="stop-ink">Not checked yet — the hall, catering and audio-visual</b>
        ) : (
          <span>Checked at Set up, before Reserve — or now</span>
        )
      }
      acts={
        <Button
          kind={done || !due ? "secondary" : "primary"}
          className={done || !due || !rule.may ? undefined : "go"}
          compact
          state={rule.may ? "default" : "inert"}
          reason={rule.may ? undefined : `${rule.words.charAt(0).toUpperCase()}${rule.words.slice(1)} check it`}
          onClick={() => setOpen(true)}
        >
          {done ? "Check again" : "Check"}
        </Button>
      }
    >
      {done && c.note ? <p className="sm">Note: {c.note}</p> : null}
      <DsDialog
        open={open}
        onClose={() => setOpen(false)}
        closeX
        busy={run.isPending}
        title="Check the event before Reserve"
        caseLines={[entry.id, ev.booking.title]}
        footer={
          <>
            <Button kind="quiet" state={run.isPending ? "inert" : "default"} onClick={() => setOpen(false)}>
              Not now
            </Button>
            <Button
              kind="primary"
              className={all ? "go" : undefined}
              state={run.isPending ? "working" : all ? "default" : "inert"}
              reason={all ? undefined : "tick all three first"}
              workingLabel="Saving…"
              onClick={() => run.mutate()}
            >
              Checked
            </Button>
          </>
        }
      >
        <ul className="plain-list sm" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
          {halls.length ? halls.map((h) => <li key={h.key}>{h.words}</li>) : <li className="stop-ink">No hall yet</li>}
          <li>
            {plural(ev.booking.people, "person", "people")} · {plural(lines, "item")} on the programme
          </li>
          {ev.booking.needs ? <li>They asked for: {ev.booking.needs}</li> : null}
        </ul>
        <div style={{ display: "grid", gap: 6, marginTop: 10 }}>
          {tick("The hall is confirmed — the day, the time and the seating", venue, setVenue)}
          {tick("Catering is confirmed against the programme", catering, setCatering)}
          {tick("Audio-visual is confirmed, or none is needed", av, setAv)}
        </div>
        <div className="field" style={{ marginTop: 10 }}>
          <label>Note · optional</label>
          <input className="input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="who confirmed, what was agreed" />
        </div>
      </DsDialog>
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------
// Check-out: settle
// ---------------------------------------------------------------------------------------------

function SettleCard({ entry, ev, flow }: { entry: EntryDetail; ev: api.EventView; flow?: string }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const bank = useBankEntry();
  const [methodPay, setMethodPay] = useState<string>("CASH");
  const [ref, setRef] = useState("");
  const direct = ev.folio?.billingModel === "DIRECT_BILL";
  const party = entry.inquiry?.corporateAccount?.displayName ?? entry.inquiry?.travelAgent?.displayName ?? "the account";
  const settled = ev.folio && (ev.folio.state === "SETTLED" || ev.folio.state === "OUTSTANDING");
  // The company's bill waits for its PO, or the word that they gave none (2026-12-10).
  const owes = Number(ev.folio?.outstandingBalance ?? 0) > 0;
  const poWaiting = owes && companyPoWaiting(entry, ev.folio?.billingModel);
  const settle = useMutation({
    mutationFn: async () => {
      const { apiRequest } = await import("@/lib/api/client");
      if (!direct) {
        const missing = bank.missing(methodPay);
        if (missing) throw new Error(`For ${METHODS.find((m) => m[0] === methodPay)?.[1].toLowerCase()}, ${missing}`);
        if (methodPay === "CASH" && !ref.trim()) throw new Error("Type the cash receipt number");
      }
      return apiRequest(`/api/folios/${ev.folio!.id}/settle`, {
        method: "POST", session: session!,
        body: direct
          ? { settlementMethod: "DIRECT_BILL", billingModelConfirmation: "DIRECT_BILL", holdInvoicesForDesk: true }
          : { settlementMethod: methodPay, billingModelConfirmation: ev.folio!.billingModel ?? "GUEST_PAY", paymentVerificationRef: ref.trim() || undefined, ...bank.body(methodPay) },
      });
    },
    onSuccess: () => { toast.success(direct ? `The bill is made out to ${party}` : "Settled"); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  return (
    <StepCard
      flow={flow}
      title="The bill"
      status={settled ? <span className="ok-ink">{ev.folio!.state === "SETTLED" ? "Settled" : `Sent to ${party}, ${money(ev.folio!.outstandingBalance)} owed`}</span> : <b className="warn-ink">{money(ev.folio?.outstandingBalance)} to settle</b>}
    >
      {!settled ? (
        direct ? (
          <div className="ev-form">
            <p className="wide">The bill goes to <b>{party}</b>: its invoice is made and kept in Documents to send.</p>
            <div className="wide"><CompanyPoAsk entry={entry} waiting={poWaiting} /></div>
            <div className="ev-form-acts">
              <Button
                kind="primary"
                className={poWaiting ? undefined : "go"}
                state={settle.isPending || poWaiting ? "inert" : "default"}
                reason={poWaiting ? "their PO first" : undefined}
                onClick={() => settle.mutate()}
              >
                Make out the bill to {party}
              </Button>
            </div>
          </div>
        ) : (
          <div className="ev-form">
            <div className="field wide">
              <span>How they pay</span>
              <Choice options={METHODS} value={methodPay as (typeof METHODS)[number][0]} onChange={setMethodPay} />
            </div>
            {methodPay === "CASH" ? (
              <label className="field">
                <span>Receipt number</span>
                <input className="input" value={ref} onChange={(e) => setRef(e.target.value)} />
              </label>
            ) : null}
            <div className="wide"><BankFields entry={bank} method={methodPay} /></div>
            <div className="ev-form-acts">
              <Button kind="primary" className="go" state={settle.isPending ? "inert" : "default"} onClick={() => settle.mutate()}>Settle {money(ev.folio?.outstandingBalance)}</Button>
            </div>
          </div>
        )
      ) : null}
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------
// The total
// ---------------------------------------------------------------------------------------------

/**
 * The event's price, drawn as a booking's price is (2026-12-10): the total in the blue band, then
 * each day's hall and items, the net, the service charge, the GST and the total — every figure the
 * server's own (`eventFigures`). On the file's Charges › The price, and on the Closed step.
 */
function EventPrice({ ev }: { ev: api.EventView }) {
  const f = ev.figures;
  const t = f.totals;
  const pct = (r: number) => `${Number((r * 100).toFixed(2))}%`;
  const quoted = ev.quotations.find((x) => x.state !== "SUPERSEDED" && !x.supersededAt) ?? null;
  return (
    <StepCard
      title="The price"
      className="price-card"
      status={
        !quoted ? (
          "As on the programme"
        ) : Number(quoted.totalAmount).toFixed(2) === t.total ? (
          `As quoted · ${quoted.referenceNumber}${quoted.versionNumber > 1 ? ` v${quoted.versionNumber}` : ""}`
        ) : (
          // The event moved on since its quotation: the figure is the programme's, not what was quoted.
          <b className="warn-ink">
            As on the programme now — {quoted.referenceNumber}
            {quoted.versionNumber > 1 ? ` v${quoted.versionNumber}` : ""} quoted {money(quoted.totalAmount)}
          </b>
        )
      }
    >
      <div className="bigfig">
        <span className="meta">Event total</span>
        <b>{money(t.total)}</b>
      </div>
      {f.days.length ? (
        <table className="ev-table ev-price">
          <thead>
            <tr>
              <th>Description</th>
              <th className="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {f.days.map((d) => (
              <Fragment key={d.date}>
                {d.halls.map((h) => (
                  <tr key={h.allocationId}>
                    <td>
                      <b>
                        {h.hall} · {h.hireKind ? HIRE_ONE[h.hireKind] : "hire"}
                      </b>
                      <div className="meta">
                        {fmtDay(d.date)}
                        {h.startTime && h.endTime ? ` · ${h.startTime}–${h.endTime}` : ""}
                        {h.isFoc ? " · free of charge" : !h.serviceChargeApplies ? " · no service charge" : ""}
                      </div>
                    </td>
                    <td className="num">{h.isFoc ? <span className="ok-ink">FOC</span> : h.inDayPackage ? <span className="ok-ink">in the day package</span> : Number(h.rate) === 0 ? <span className="ok-ink">free</span> : money(h.net)}</td>
                  </tr>
                ))}
                {d.lines.map((l) => (
                  <tr key={l.id}>
                    <td>
                      <b>{l.name}</b>
                      <div className="meta">
                        {fmtDay(d.date)}
                        {l.time ? ` · ${l.time}` : ""} · {l.billed} × {money(l.rate)}
                        {l.isFoc ? " · free of charge" : !l.serviceChargeApplies ? " · no service charge" : ""}
                      </div>
                    </td>
                    <td className="num">{l.isFoc ? <span className="ok-ink">FOC</span> : money(l.net)}</td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td className="num">Net value</td>
              <td className="num">{money(t.net)}</td>
            </tr>
            <tr>
              <td className="num">Service charge {pct(f.rates.serviceChargeRate)} of net value</td>
              <td className="num">{money(t.serviceCharge)}</td>
            </tr>
            <tr>
              <td className="num">GST @ {pct(f.rates.gstRate)} of net + service charge</td>
              <td className="num">{money(t.gst)}</td>
            </tr>
            <tr className="ev-price-total">
              <td className="num">
                <b>Total</b>
              </td>
              <td className="num">
                <b>{money(t.total)}</b>
              </td>
            </tr>
          </tfoot>
        </table>
      ) : (
        <p className="meta">No day yet.</p>
      )}
    </StepCard>
  );
}

// ---------------------------------------------------------------------------------------------
// Calling it off
// ---------------------------------------------------------------------------------------------

function CancelDialog({ entry, open, onClose }: { entry: EntryDetail; open: boolean; onClose: () => void }) {
  const { session } = useSession();
  const { refresh } = useEventActs(entry.id);
  const [reason, setReason] = useState("");
  const m = useMutation({
    mutationFn: () => {
      if (!reason.trim()) throw new Error("Say why the event is called off");
      return api.cancelEvent(session!, entry.id, reason.trim());
    },
    onSuccess: () => { toast.success("The event is cancelled and its halls given back"); onClose(); void refresh(); },
    onError: (e) => toast.error(errWords(e)),
  });
  return (
    <DsDialog
      open={open}
      onClose={onClose}
      closeX
      title="Cancel the event"
      register="report"
      footer={
        <>
          <Button kind="quiet" onClick={onClose}>Keep it</Button>
          <Button kind="danger" state={m.isPending ? "inert" : "default"} onClick={() => m.mutate()}>Cancel the event</Button>
        </>
      }
    >
      <label className="field">
        <span>Why</span>
        <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="The workshop was moved to Paro" />
      </label>
    </DsDialog>
  );
}
