"use client";

/**
 * Step 8 · Check-out — "settle up" (SS03 amendment O1–O5, prototype `stepCanvas[8]`).
 *
 * The order the desk works in (2026-10-30, the stage template): the keys back and every room
 * inspected → any damage found answered → the master bill reviewed and the bill settled → the tax
 * invoice issued and sent → the departure handed over. Each numbered section folds to its line once
 * its own act finishes it; the charges, the disputes and the way back to Stay open from the step line.
 * Taking payment is the last thing that cannot be taken back; it sits behind its dialog.
 *
 * Every figure is the backend's: the billing summary's buckets and totals, the folio's own
 * balance, the payment-status position. The desk compares a typed amount with the balance only
 * to say, before the click, the rule the backend will apply (partial settlement needs the FOM).
 */
import { BankFields, useBankEntry } from "@/components/ds/bank-fields";
import { payerChoiceWord, payerPartyOf } from "@/lib/ds/payer-words";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMayApprove } from "@/hooks/use-approvals";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button, Chip, Icon, Refusal } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { IdsOwed } from "./id-waiver";
import { usePaymentStatus } from "@/hooks/use-payment-status";
import { useRoomInspections } from "@/hooks/use-room-inspections";
import { useRoomsReleased } from "@/hooks/use-rooms-released";
import { RoomInspectionGrid } from "./room-inspections";
import { DamageCard, useUnansweredDamage } from "./damage-card";
import {
  buildH4FulfilmentEvidence,
  fulfilHandoff,
  initiateSettlement,
  reEnterS8ToS7,
  recordKeyReturn,
  recordRoomInspection,
} from "@/lib/api/checkout";
import { openDispute } from "@/lib/api/in-stay";
import { nightsWord, useStayNights } from "./s7-nights";
import { recordCreditExtension } from "@/lib/api/reservation-setup";
import { openFolioDocumentPdf, openInvoicePdf } from "@/lib/api/documents";
import { FolioSendDialog } from "@/components/ds/workspace/folio-papers";
import { deriveFinancials } from "@/lib/desk/workspace";
import { fmtDate, fmtDateTime, fmtStamp, money, plural } from "@/lib/ds/format";
import { PLAN_LABEL, dueLabel } from "@/components/desk/workspace/advance-settlement";
import { FolioLinesTable, spaceNamesFromAllocations } from "@/components/desk/workspace/folio-lines";
import { SplitSettlementBlock } from "@/components/desk/workspace/split-settlement";
import type { EntryDetail } from "@/types/api";
import { sentWords } from "@/hooks/use-invoice-recipient";
import { OverpaidCard } from "./refund-card";
import { TaxInvoiceSendDialog, type TaxInvoiceTarget } from "./tax-invoice-send";
import { AskFomToLeaveOwing, LeaveOwingStatus, useLeaveOwing } from "./s8-leave-owing";
import { ChargeCorrectionAsks } from "./charge-correction-asks";
import { ChitsWaitingCard } from "./pos-chits";
import {
  AnswerLine,
  ChangeBookingMenu,
  DsDialog,
  Fact,
  Facts,
  Live,
  PaperDrawer,
  Choice,
  ReasonDialog,
  SeeRow,
  StageActs,
  StepCanvas,
  StepCard,
  Tool,
  WorkPopup,
  atLeast,
  toastRefusal,
  useFinishWhenDone,
  useFinishWhenMet,
  useOpenAlsoWay,
  useRefreshEntry,
  useStepPane,
  words,
  type ChangeBookingItem,
  type PaperRef,
  OtherWaysTabs,
  InlineWay,
  NotNow,
  ShutWay,
  type StepPane,
} from "./kit";
import {
  BillByPart,
  DEFICIENCY_WORD,
  DisputesCard,
  FOLIO_STATE_WORD,
  HANDOFF_STATE_WORD,
  INVOICE_STATE_WORD,
  ON_ACCOUNT_MODELS,
  useBilling,
  useBookedBy,
  useFolioIndex,
} from "./s8-parts";
import {
  PayerShares,
  ReferenceField,
  defaultSettleMethod,
  settleMethodsFor,
  sharesToSettle,
  useSettlementShares,
  type SettleMethod,
} from "./s8-shares";
import { Help } from "@/components/ds/help";
import { CompanyPoAsk } from "./company-po";
import { companyPoWaiting, isCompanyShare } from "@/lib/desk/company-po";
import { PayLaterNote } from "./s6-balance";
import { CorrectionDialog, CreditNoteDialog, PostChargeDialog } from "./s7-folio";

/* ------------------------------------------------------------------ vocabulary */

const H4_FLAGS = [
  ["RECORDED", "The fault is recorded"],
  ["NOT_APPLICABLE", "No fault on the room"],
  ["RESOLVED", "The fault was put right"],
  ["UNRESOLVED_AT_CHECKOUT", "The fault is still there"],
] as const;

const isSettled = (state?: string | null) => state === "SETTLED" || state === "OUTSTANDING";

function distinctRooms(entry: EntryDetail) {
  return Array.from(new Map((entry.roomAssignments ?? []).map((a) => [a.roomId, a])).values())
    .map((a) => ({ roomId: a.roomId, roomNumber: a.room?.roomNumber ?? a.roomId.slice(0, 6), room: a.room }))
    .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
}

/* ------------------------------------------------------------------ the step */

/**
 * Check-out's pane (2026-10-26, operator: "add this add or correct a charge as a tab in stage 8,
 * it can also show the folio table again in that tab"). The last-morning charges and corrections
 * have a tab of their own, the bill's lines above the form. Like Stay's, the pane is hidden,
 * never unmounted, so a half-typed charge survives a look at This step.
 */
export const S8_PANES: StepPane[] = [{ key: "charges", label: "Add a charge", cards: [] }];

export function S8CheckOut({
  entry,
  past,
  goToStep,
  pane = null,
}: {
  entry: EntryDetail;
  past: boolean;
  goToStep: (n: number) => void;
  /** Which view is open in the page — null is the step itself. */
  pane?: string | null;
}) {
  const { session } = useSession();
  const clock = useHotelClock(60_000);
  const refresh = useRefreshEntry(entry.id);
  const fom = atLeast(session?.actorLevel, "L2");
  const live = !past && entry.currentStage === "S8";
  const folio = entry.folio ?? null;
  const settled = isSettled(folio?.state);
  // The Stay step defaults its "for" to the folio tab opened; Check-out does the same.
  const [chargeTarget, setChargeTarget] = useState("");
  // Going back and raising a dispute open in the middle of the screen, from the step line (2026-10-30).
  const openWay = useOpenAlsoWay();
  const stepPane = useStepPane();
  const [disputesOpen, setDisputesOpen] = useState(false);

  // One way back from Check-out: to Stay. "Re-open to Negotiation" was taken off (2026-10-26) — the
  // guest is still in, and from Negotiation the booking could never reach Check-out again. A price is
  // put right here: a credit note, a correction, or a dispute.
  const backMutation = useMutation({
    mutationFn: (reason: string) => reEnterS8ToS7(session!, entry.id, entry.version, reason),
    onSuccess: () => {
      toast.success("Back at Stay — post the charge there");
      refresh();
      goToStep(7);
    },
    onError: (e) => toastRefusal(e, "The booking could not be taken back"),
  });

  const backForm = () => (
    <InlineWay
      render={() => (
        <ReasonDialog
          open
          onClose={() => undefined}
          title="Back to Stay"
          caseLines={[folio ? `the bill is ${FOLIO_STATE_WORD[folio.state] ?? words(folio.state)}` : "no bill"]}
          lead="The booking goes back to Stay so a missed charge can be posted there. The bill stays open; bring the booking back to Check-out when it is done."
          reasonLabel="Why · recorded on the booking"
          placeholder="minibar found after the bill was reviewed"
          confirmLabel="Back to Stay"
          busy={backMutation.isPending}
          onConfirm={(reason) => backMutation.mutate(reason)}
        />
      )}
    />
  );

  const chargeable = live && folio?.state === "LIVE";
  // A share settled (the agency's voucher) leaves the guest's share to pay — a wrong charge on it is
  // still put right here, by the FOM (2026-11-26, operator: "we need it in stage 8 itself, or else
  // the guest can't check out without paying the wrong charge").
  const correctable = live && isSettled(folio?.state);
  // A pane is hidden, never unmounted — see S8_PANES.
  const at = (k: string | null) => ((pane ?? null) === k ? undefined : true);

  return (
    <StepCanvas past={past}>
      {/* The desk's ask to correct a charge, waiting, and the FOM's last answer — first, on either view
          (2026-11-26). The FOM answers in Waiting for your answer at the top of the booking. */}
      {past ? null : <ChargeCorrectionAsks entry={entry} tz={clock.tz} live={live} />}
      <div className="pane" hidden={at(null)}>
        {/* Checked in without ID (2026-12-01): check-out waits for the IDs, or the GM's word. */}
        <IdsOwed entry={entry} tz={clock.tz} past={past} />
        {past ? null : <CheckoutAttention entry={entry} onDisputes={() => setDisputesOpen(true)} />}
        {/* A restaurant bill still waiting is put right before the bill is settled (2026-12-04). */}
        {past ? null : <ChitsWaitingCard entry={entry} tz={clock.tz} />}
        <Departure entry={entry} live={live} />
        {/* A damage found is answered before the bill is settled (2026-10-26). */}
        <DamageCard entry={entry} live={live} />
        <MasterBill entry={entry} tz={clock.tz} onTab={setChargeTarget} onAddCharge={chargeable || correctable ? () => stepPane.open("charges") : undefined} />
        <HowSettled entry={entry} live={live} tz={clock.tz} onBackToStay={() => openWay("stay")} goToStep={goToStep} />
        <OverpaidCard entry={entry} live={live} />
        <Invoices entry={entry} live={live} tz={clock.tz} />
        <DepartureHandoff entry={entry} live={live} tz={clock.tz} />
      </div>

      {/* The disputes, from the step line — in a pop-up over the work column, the booking file clear. */}
      <WorkPopup open={disputesOpen} title="Disputes" onClose={() => setDisputesOpen(false)}>
        {(entry.disputes ?? []).length ? <DisputesCard entry={entry} tz={clock.tz} /> : <p className="meta">No dispute has been raised on this booking.</p>}
        {live && folio ? (
          <div className="row-acts" style={{ marginTop: 10 }}>
            <Button
              kind="secondary"
              onClick={() => {
                setDisputesOpen(false);
                openWay("dispute");
              }}
            >
              Raise a dispute
            </Button>
          </div>
        ) : null}
      </WorkPopup>

      <div className="pane" hidden={at("charges")}>
        <FolioTableCard entry={entry} onTab={setChargeTarget} chargeable={chargeable} correctable={correctable} target={chargeTarget} setTarget={setChargeTarget} />
      </div>

      {past ? null : (
        <CheckoutActs
          entry={entry}
          live={live}
          onCharges={() => stepPane.open("charges")}
          onDisputes={() => setDisputesOpen(true)}
          onBackToStay={() => openWay("stay")}
        />
      )}

      {/* Going back and raising a dispute open in the middle of the screen (2026-10-30). */}
      <OtherWaysTabs
        tabs={[
          live && !settled
            ? {
                key: "stay",
                label: "Back to Stay",
                inBar: false,
                content: fom ? backForm() : <ShutWay act="Back to Stay" why="Going back to Stay needs the FOM." />,
              }
            : null,
          live && folio
            ? { key: "dispute", label: "Raise a dispute", inBar: false, content: <InlineWay render={(done) => <RaiseDispute entry={entry} open onClose={done} />} /> }
            : null,
        ]}
      />
    </StepCanvas>
  );
}

/**
 * What needs doing from what opens on the step line — one line each, with the way to it
 * (2026-10-30): an open dispute holds the booking at Check-out.
 */
function CheckoutAttention({ entry, onDisputes }: { entry: EntryDetail; onDisputes: () => void }) {
  const open = (entry.disputes ?? []).filter((d) => d.status === "OPEN" || d.status === "IN_PROGRESS").length;
  if (!open) return null;
  return (
    <div className="stay-attention">
      <div className="att stop" role="alert">
        <b>
          {open} open dispute{open === 1 ? "" : "s"} — the booking stays at Check-out until {open === 1 ? "it is" : "they are"} closed
        </b>
        <Button kind="secondary" onClick={onDisputes}>
          Disputes
        </Button>
      </div>
    </div>
  );
}

/**
 * The step line's right end at Check-out (2026-10-30): the charges and the disputes (Charges ▾, the
 * open disputes as a red count), and the way back to Stay (Change booking ▾, the FOM's — shut once
 * the bill is settled).
 */
function CheckoutActs({
  entry,
  live,
  onCharges,
  onDisputes,
  onBackToStay,
}: {
  entry: EntryDetail;
  live: boolean;
  onCharges: () => void;
  onDisputes: () => void;
  onBackToStay: () => void;
}) {
  const { session } = useSession();
  const fom = atLeast(session?.actorLevel, "L2");
  const folio = entry.folio ?? null;
  const settled = isSettled(folio?.state);
  const openDisputes = (entry.disputes ?? []).filter((d) => d.status === "OPEN" || d.status === "IN_PROGRESS").length;
  const chargeWhy = !folio
    ? "There is no bill on this booking"
    : settled
      ? live
        ? undefined
        : "Only while the booking is at Check-out"
      : folio.state !== "LIVE"
        ? "The bill is not open"
        : !live
          ? "Only while the booking is at Check-out"
          : undefined;
  const charges: ChangeBookingItem[] = [
    {
      key: "charge",
      label: settled ? "Correct a charge" : "Add or correct a charge",
      note: settled
        ? "A share is settled: a wrong charge is put right here by the FOM, or the desk asks the FOM. A new charge goes on the Closed step, under Charges."
        : "The bill's lines, and a charge found this morning — posted while the bill is open.",
      onSelect: chargeWhy ? undefined : onCharges,
      reason: chargeWhy,
    },
    {
      key: "disputes",
      label: "Disputes",
      due: openDisputes ? `${openDisputes} open` : undefined,
      note: openDisputes
        ? `The booking stays at Check-out until ${openDisputes === 1 ? "it is" : "they are"} closed — open it to review or close it.`
        : "A charge the guest questions — raised, reviewed, closed. The booking stays at Check-out while one is open.",
      onSelect: onDisputes,
    },
  ];
  const backWhy = !live
    ? "Only while the booking is at Check-out"
    : settled
      ? "A share is settled — a wrong charge is corrected from Charges; a new one goes on the Closed step"
      : !fom
        ? "The FOM's call"
        : undefined;
  const items: ChangeBookingItem[] = [
    {
      key: "stay",
      label: "Back to Stay",
      note: "The booking goes back to Stay so a missed charge can be posted there. The bill stays open.",
      onSelect: backWhy ? undefined : onBackToStay,
      reason: backWhy,
    },
  ];
  return (
    <StageActs>
      <ChangeBookingMenu
        label="Charges"
        items={charges}
        badge={openDisputes}
        badgeTitle={openDisputes ? `${openDisputes} open dispute${openDisputes === 1 ? "" : "s"} — the booking stays at Check-out until answered` : undefined}
      />
      <ChangeBookingMenu items={items} />
    </StageActs>
  );
}

/* ------------------------------------------------------------------ the last night's audit */

/**
 * Settlement refuses while the last night is unaudited, so the warning sits on the settle card
 * (2026-10-26 — "Is the folio complete?" is gone; Back to Stay lives in Other ways). The Stay
 * step reads the final night's audit with the same query key.
 */
function UnauditedLastNight({
  entry,
  live,
  onBackToStay,
  goToStep,
}: {
  entry: EntryDetail;
  live: boolean;
  onBackToStay: () => void;
  goToStep: (n: number) => void;
}) {
  const { session } = useSession();
  const fom = atLeast(session?.actorLevel, "L2");
  // Every night of the stay, asked of the server (2026-12-04) — the booking read carries only the newest
  // 100 lines, and a night the hotel audited while this booking held no room for it is not on this bill.
  const read = useStayNights(entry, live && !isSettled(entry.folio?.state));
  const missing = read.data?.entryId === entry.id ? read.data.missing : [];
  if (!live || isSettled(entry.folio?.state) || missing.length === 0) return null;
  const one = missing.length === 1;
  return (
    <div style={{ marginBottom: 10 }}>
      <Refusal
        kind="state"
        message={`${capFirst(nightsWord(missing))} ${one ? "is" : "are"} not on this booking's bill — the bill cannot be settled until ${one ? "it is" : "they are"}.`}
        guidance={
          fom
            ? `Take the booking back to Stay and post ${one ? "the night" : "the nights"} in The nights.`
            : `The FOM takes the booking back to Stay to post ${one ? "the night" : "the nights"}.`
        }
        actions={
          fom ? (
            <Button kind="secondary" compact onClick={onBackToStay}>
              Back to Stay
            </Button>
          ) : (
            <Button kind="quiet" compact onClick={() => goToStep(7)}>
              Look at the Stay step
            </Button>
          )
        }
      />
    </div>
  );
}

/* ------------------------------------------------------------------ the departure handoff */

const capFirst = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** The H4 handoff, a card of its own (2026-10-26) — it was a box inside "Is the folio complete?". */
function DepartureHandoff({ entry, live, tz }: { entry: EntryDetail; live: boolean; tz: string }) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  // The entry payload lists handoffs newest first — the departure handoff is the newest H4.
  const h4 = (entry.handoffs ?? []).find((h) => h.handoffType === "H4") ?? null;
  const done = !!h4 && (h4.state === "FULFILLED" || h4.isAutoFulfilled === true);
  // The room's fault is asked ONCE, at the inspection (2026-10-26, operator: "isn't these the
  // same?"). The inspection's answer is the record the backend checks — a fault still there needs
  // what the inspector found — so the handoff carries it rather than asking again and possibly
  // disagreeing. One inspection per ROOM since 2026-10-26: the handoff waits for every room the
  // guest leaves, and the most serious answer across them stands.
  const inspQ = useRoomInspections(entry, !done);
  const inspRooms = inspQ.data?.rooms ?? [];
  const allIn = !!inspQ.data?.allRecorded;
  const SEVERITY = ["UNRESOLVED_AT_CHECKOUT", "RESOLVED", "NOT_APPLICABLE"];
  const rank = (f: string) => (SEVERITY.includes(f) ? SEVERITY.indexOf(f) : SEVERITY.length);
  const answers = inspRooms.map((r) => r.deficientFlagStatus).filter((f): f is string => !!f);
  const flag = allIn && answers.length ? [...answers].sort((a, b) => rank(a) - rank(b))[0] : null;
  const putOffRooms = inspRooms.filter((r) => r.state === "PUT_OFF").map((r) => r.roomNumber);
  const flagWords = flag ? (H4_FLAGS.find(([v]) => v === flag)?.[1] ?? words(flag)) : null;
  const many = inspRooms.length > 1;
  const finish = useFinishWhenDone("handoff");
  const fulfil = useMutation({
    mutationFn: () => {
      if (!flag) throw new Error(many ? "Inspect every room first — their answer is the handoff's" : "Record the inspection first — its answer is the handoff's");
      return fulfilHandoff(session!, h4!.id, buildH4FulfilmentEvidence(flag));
    },
    onSuccess: () => {
      toast.success("The departure handoff is done");
      refresh();
      finish();
    },
    onError: (e) => toastRefusal(e, "The departure handoff could not be completed"),
  });
  const doneAt = h4?.fulfilledAt ?? null;
  const reason = !live
    ? "only while the booking is at Check-out"
    : !flag
      ? many
        ? "inspect every room in The rooms first"
        : "record the inspection in The rooms first"
      : undefined;

  return (
    <StepCard
      flow="handoff"
      title="The departure handoff"
      summary={`Done${doneAt ? ` · ${fmtStamp(doneAt, tz)}` : ""}${h4?.isAutoFulfilled ? " · recorded by itself" : ""}`}
      status={
        done ? (
          <span className="ok-ink">
            Done{doneAt ? ` · ${fmtStamp(doneAt, tz)}` : ""}
            {h4?.isAutoFulfilled ? " · recorded by itself, a same-day departure" : ""}
          </span>
        ) : h4 ? (
          <span className="warn-ink">
            {flag
              ? `${capFirst(HANDOFF_STATE_WORD[h4.state] ?? words(h4.state))} — ready to mark done`
              : many
                ? `Waiting for every room's inspection — ${inspQ.data?.inspectedCount ?? 0} of ${inspRooms.length} done`
                : "Waiting for the room's inspection — its answer is carried here"}
          </span>
        ) : (
          <span className="warn-ink">Not raised — it is raised when the booking leaves Stay</span>
        )
      }
      meta="Charges posted, every room inspected or put off, any damage assessed — the last check before the booking closes. The fault is the inspections' own answer: the most serious one across the rooms."
    >
      {h4 && !done ? (
        <div className="row-acts" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <span className="sm">
            {flagWords ? (
              <>
                {many ? <>The rooms&rsquo; fault, from the inspections: </> : <>The room&rsquo;s fault, from the inspection: </>}
                <b>{flagWords}</b>
                {putOffRooms.length ? (
                  <span className="meta">
                    {" "}
                    · put off to after departure{many ? `: Room ${putOffRooms.join(", ")}` : ""}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="warn-ink">The inspection is not recorded yet.</span>
            )}
          </span>
          <Button
            className={reason ? undefined : "go"}
            state={fulfil.isPending ? "working" : reason ? "inert" : "default"}
            title={reason}
            workingLabel="Recording…"
            onClick={() => fulfil.mutate()}
          >
            Mark the handoff done
          </Button>
        </div>
      ) : null}
    </StepCard>
  );
}

/* ------------------------------------------------------------------ the master bill */

/** The bill's lines, its room / space tabs and their server-summed footers — shown on the master
 * bill and again on the Add a charge tab. A tab opened here becomes the next charge's "For". */
export function BillLines({ entry, onTab }: { entry: EntryDetail; onTab: (target: string) => void }) {
  const billing = useBilling(entry);
  const fo = billing.data?.folio ?? null;
  const cur = billing.data?.currency ?? entry.folio?.lines?.[0]?.currency ?? "BTN";
  const roomNumberById = useMemo(
    () => new Map((entry.roomAssignments ?? []).map((a) => [a.roomId, a.room?.roomNumber ?? a.roomId.slice(0, 6)])),
    [entry.roomAssignments],
  );
  if (!entry.folio) return null;
  return (
    <Tool inert={false}>
      <FolioLinesTable
        entryId={entry.id}
        folioId={entry.folio.id}
        roomNumberById={roomNumberById}
        perRoomCharges={fo?.perRoomCharges ?? null}
        perSpaceCharges={fo?.perSpaceCharges ?? null}
        spaceNameById={spaceNamesFromAllocations(entry.spaceAllocations)}
        unassignedCharges={fo?.unassignedCharges ?? null}
        chargeBreakdown={fo?.chargeBreakdown ?? null}
        balance={fo?.outstandingBalance ?? entry.folio?.outstandingBalance ?? null}
        currency={cur}
        emptyText="No charges on this bill"
        onTabChange={(t) => onTab(typeof t === "string" ? "" : "spaceId" in t ? `space:${t.spaceId}` : `room:${t.roomId}`)}
      />
    </Tool>
  );
}

type BillFolio = NonNullable<NonNullable<ReturnType<typeof useBilling>["data"]>["folio"]>;

/** Billed · received · still owed, read across the desk ("UIappeal", 2026-10-26). Every figure is
 * the billing summary's; the "still owed" cell takes its colour from the balance it shows. */
export function BillFigures({ fo, cur }: { fo: BillFolio | null; cur: string }) {
  if (!fo) return null;
  const owed = Number(fo.outstandingBalance);
  const tone = owed > 0 ? "due" : owed < 0 ? "over" : "clear";
  const owedLabel = owed > 0 ? "Still owed" : owed < 0 ? "Paid over the bill" : "Nothing owed";
  return (
    <div className="bill-band" role="group" aria-label="The bill's figures">
      <div className="bb-cell">
        <span className="bb-k">Billed</span>
        <span className="bb-v money">{money(fo.billedSoFar, cur)}</span>
      </div>
      <div className="bb-cell">
        <span className="bb-k">Received</span>
        <span className="bb-v money">{money(fo.paymentsReceived, cur)}</span>
      </div>
      {fo.refunded != null && Number(fo.refunded) !== 0 ? (
        <div className="bb-cell">
          <span className="bb-k">Refunded</span>
          <span className="bb-v money">{money(fo.refunded, cur)}</span>
        </div>
      ) : null}
      {fo.writtenOff != null && Number(fo.writtenOff) !== 0 ? (
        <div className="bb-cell">
          <span className="bb-k">Written off</span>
          <span className="bb-v money">{money(fo.writtenOff, cur)}</span>
        </div>
      ) : null}
      <div className={`bb-cell owed ${tone}`} role={owed > 0 ? "status" : undefined}>
        <span className="bb-k">{owedLabel}</span>
        <span className="bb-v money">{money(fo.outstandingBalance, cur)}</span>
      </div>
    </div>
  );
}

/**
 * The folio again, on the Add a charge tab — so a charge is posted with the bill in view. Its acts
 * are Stay's (2026-10-30, operator: "post charge and correct charge to be made into buttons like
 * this in stage 7, after clicking showing pop up"): Post a charge, Correct a charge and the FOM's
 * credit note, each in its own pop-up — the same forms, so the two steps cannot word them apart.
 */
function FolioTableCard({
  entry,
  onTab,
  chargeable,
  correctable = false,
  target,
  setTarget,
}: {
  entry: EntryDetail;
  onTab: (target: string) => void;
  /** The bill is open at Check-out — a charge can still go on it. */
  chargeable: boolean;
  /** A share is settled at Check-out — a wrong charge is still corrected, by the FOM (2026-11-26). */
  correctable?: boolean;
  target: string;
  setTarget: (v: string) => void;
}) {
  const { session } = useSession();
  const fom = atLeast(session?.actorLevel, "L2");
  // Correcting a settled bill: whoever the admin console lets (2026-11-26).
  const corr = useMayApprove("CHARGE_CORRECTION", fom);
  const billing = useBilling(entry);
  const fo = billing.data?.folio ?? null;
  const cur = billing.data?.currency ?? entry.folio?.lines?.[0]?.currency ?? "BTN";
  const folio = entry.folio ?? null;
  const [open, setOpen] = useState<null | "post" | "correct" | "credit">(null);
  const shut = !folio
    ? "There is no bill on this booking."
    : isSettled(folio.state)
      ? "A share of the bill is settled — a wrong charge is still corrected here: by the FOM, or the desk asks the FOM. A new charge goes on the Closed step, under Charges."
      : folio.state !== "LIVE"
        ? `The bill is ${FOLIO_STATE_WORD[folio.state] ?? words(folio.state)} — charges can be added only while it is open.`
        : null;
  return (
    <StepCard
      title="The folio"
      status={shut ? <span className="warn-ink">{shut}</span> : fo ? `${plural(fo.lineCount, "line")} on the bill` : undefined}
      meta="A charge on the bill is never edited — a correction adds a line beside it that puts it right, and its service charge and GST move with it."
    >
      <BillFigures fo={fo} cur={cur} />
      <div style={{ marginTop: 12 }}>
        <BillLines entry={entry} onTab={onTab} />
      </div>
      {folio ? (
        <Live>
          <div className="folio-acts">
            <Button className={chargeable ? "go" : undefined} icon="pen" state={chargeable ? "default" : "inert"} reason={shut ?? undefined} onClick={() => setOpen("post")}>
              Post a charge
            </Button>
            {correctable ? (
              corr.may ? (
                <Button className="go" onClick={() => setOpen("correct")}>
                  Correct a charge
                </Button>
              ) : (
                // Once a share is settled it is the FOM's — the front desk asks, and the FOM answers
                // from the bell (2026-11-26).
                <Button className="go" onClick={() => setOpen("correct")}>
                  Ask the FOM to correct a charge
                </Button>
              )
            ) : (
              <Button kind="secondary" state={chargeable ? "default" : "inert"} title={shut ?? undefined} onClick={() => setOpen("correct")}>
                Correct a charge
              </Button>
            )}
            <Button
              kind="secondary"
              state={chargeable && fom ? "default" : "inert"}
              reason={fom ? undefined : "a credit note is the FOM's"}
              title={shut ?? undefined}
              onClick={() => setOpen("credit")}
            >
              Credit note
            </Button>
          </div>
          <PostChargeDialog entry={entry} open={open === "post"} onClose={() => setOpen(null)} target={target} setTarget={setTarget} />
          <CorrectionDialog entry={entry} open={open === "correct"} onClose={() => setOpen(null)} ask={correctable && !corr.may} />
          <CreditNoteDialog entry={entry} open={open === "credit"} onClose={() => setOpen(null)} />
        </Live>
      ) : null}
    </StepCard>
  );
}

function MasterBill({
  entry,
  tz,
  onTab,
  onAddCharge,
}: {
  entry: EntryDetail;
  tz: string;
  onTab: (target: string) => void;
  /** Opens the Add a charge tab — only while the bill is open at Check-out. */
  onAddCharge?: () => void;
}) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const billing = useBilling(entry);
  const index = useFolioIndex(entry);
  const [paper, setPaper] = useState<PaperRef | null>(null);
  // The lines wait for "Show the lines" (2026-10-30, operator).
  const [showLines, setShowLines] = useState(false);
  const doc = index.data?.documents.find((d) => d.kind === "master-bill") ?? null;
  // Sent by email or on WhatsApp like any other paper (2026-11-10).
  const [sending, setSending] = useState(false);
  const fo = billing.data?.folio ?? null;
  const cur = billing.data?.currency ?? entry.folio?.lines?.[0]?.currency ?? "BTN";
  const frozen = doc?.state === "FROZEN";
  const print = () => {
    if (!session) return;
    openFolioDocumentPdf(session, entry.id, "master-bill")
      .then(() => refresh())
      .catch((e) => toastRefusal(e, "The master bill could not be printed"));
  };
  // The facts stay on screen; what the paper is goes behind the card's "?".
  const status = frozen
    ? `Frozen when the bill was settled${doc?.frozenAt ? `, ${fmtStamp(doc.frozenAt, tz)}` : ""}${doc?.reprintCount ? ` · printed ${plural(doc.reprintCount, "time")}` : ""}`
    : `As at ${index.data ? fmtStamp(index.data.asAt, tz) : "now"}`;
  const meta = "A statement — not a tax invoice.";

  return (
    <StepCard
      title="Master bill · reviewed with the guest"
      meta={meta}
      status={status}
      acts={
        <>
          <Button
            kind="secondary"
            compact
            icon="eye"
            state={doc?.available ? "default" : "inert"}
            title={doc?.available ? undefined : doc?.unavailableReason ?? "the master bill is not available yet"}
            onClick={() => setPaper({ kind: "folio", entryId: entry.id, doc: "master-bill", label: "Master bill", refreshKey: `${entry.updatedAt}|${index.data?.asAt ?? ""}` })}
          >
            Preview
          </Button>
          <Button
            kind="quiet"
            compact
            icon="print"
            state={doc?.available ? "default" : "inert"}
            title={doc?.available ? undefined : doc?.unavailableReason ?? "the master bill is not available yet"}
            onClick={print}
          >
            {frozen ? "Print a copy" : "Print master bill"}
          </Button>
          <Button
            kind="quiet"
            compact
            icon="send"
            state={doc?.available ? "default" : "inert"}
            title={doc?.available ? undefined : doc?.unavailableReason ?? "the master bill is not available yet"}
            onClick={() => setSending(true)}
          >
            {doc?.sent ? "Send again" : "Send"}
          </Button>
          {onAddCharge ? (
            <Button kind="secondary" compact onClick={onAddCharge}>
              Add or correct a charge
            </Button>
          ) : null}
          <Help label="About the master bill">What a guest gets who wants paper before paying, or who pays nothing here.</Help>
        </>
      }
    >
      <BillByPart billing={billing.data} loading={billing.isLoading} />
      <BillFigures fo={fo} cur={cur} />
      <div className="bill-lines-row">
        <span className="bl-n">{fo ? `${plural(fo.lineCount, "line")} on the bill` : "—"}</span>
        <Button kind="quiet" compact onClick={() => setShowLines((v) => !v)}>
          {showLines ? "Hide the lines" : "Show the lines"}
        </Button>
      </div>
      {showLines ? <BillLines entry={entry} onTab={onTab} /> : null}
      <PaperDrawer paper={paper} onClose={() => setPaper(null)} />
      {sending && doc ? <FolioSendDialog entry={entry} doc={doc} refreshKey={`${entry.updatedAt}|${index.data?.asAt ?? ""}`} onClose={() => setSending(false)} /> : null}
    </StepCard>
  );
}

/* ------------------------------------------------------------------ how the bill is settled */

function HowSettled({
  entry,
  live,
  tz,
  onBackToStay,
  goToStep,
}: {
  entry: EntryDetail;
  live: boolean;
  tz: string;
  onBackToStay: () => void;
  goToStep: (n: number) => void;
}) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const fom = atLeast(session?.actorLevel, "L2");
  const folio = entry.folio ?? null;
  const pay = usePaymentStatus(entry.id, { enabled: !!folio });
  const billing = useBilling(entry);
  const fin = deriveFinancials(entry, { paymentStatus: pay.data });
  const booked = useBookedBy(entry);
  const cur = billing.data?.currency ?? fin.currency;
  const balance = fin.outstanding;
  const settled = isSettled(folio?.state);
  // The bill's own balance says whether anything is left — the state alone can read OUTSTANDING at zero.
  const stillOwed = folio?.state === "OUTSTANDING" && balance != null && Number(balance) > 0;
  const folioLive = folio?.state === "LIVE";
  const ps = pay.data;
  const creditActive = !!ps?.creditExtensionActive;
  const creditExpired = !!ps?.creditExtensionExpired && !creditActive;
  const [byPart, setByPart] = useState(false);
  // The bill waits for every damage found to have an answer (Policy 81, 2026-10-26).
  const damage = useUnansweredDamage(entry);
  const damageWhy = damage.unanswered.length
    ? `answer the damage found in ${damage.unanswered.length > 1 ? `Rooms ${damage.unanswered.join(", ")}` : `Room ${damage.unanswered[0]}`} first`
    : undefined;

  // More than one payer still to settle → the bill settles share by share (2026-09-18).
  const sharesQ = useSettlementShares(entry, !!folio);
  const shares = sharesToSettle(sharesQ.data?.buckets, folio?.state);

  const model0 = folio?.billingModel ?? null;
  const companyBooked = booked.kind === "Company";
  const [method, setMethodRaw] = useState<SettleMethod>(defaultSettleMethod(model0, companyBooked));
  // The default follows the billing model until the operator picks — never over a choice.
  const methodTouched = useRef(false);
  useEffect(() => {
    if (!methodTouched.current) setMethodRaw(defaultSettleMethod(model0, companyBooked));
  }, [model0, companyBooked]);
  const setMethod = (m: SettleMethod) => {
    methodTouched.current = true;
    setMethodRaw(m);
  };
  const [ref, setRef] = useState("");
  const [paidNow, setPaidNow] = useState("");
  const [fomAck, setFomAck] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  // The amount starts at the whole balance (the common case); typing a smaller figure makes the
  // settlement partial. Latched on the first keystroke so a refetch never overwrites it.
  const paidTouched = useRef(false);
  useEffect(() => {
    if (paidTouched.current) return;
    if (balance != null && balance > 0) setPaidNow(String(balance));
  }, [balance]);

  const [ceiling, setCeiling] = useState("");
  const ceilingTouched = useRef(false);
  useEffect(() => {
    if (ceilingTouched.current) return;
    if (balance != null && balance > 0) setCeiling(String(balance));
  }, [balance]);
  const [creditWhy, setCreditWhy] = useState("");
  const [creditOpen, setCreditOpen] = useState(false);
  const [payWithin, setPayWithin] = useState("");

  // The backend's partial-settlement rule, said before the click (it enforces it regardless):
  // a guest-pay settlement that leaves part of the balance unpaid needs the FOM, or a credit
  // extension on file that covers what is left. Comparisons against server figures only —
  // nothing derived here is ever shown.
  const balanceNum = balance ?? 0;
  const guestPays = method !== "DIRECT_BILL" && method !== "VOUCHER";
  // Leave owing (2026-11-26, operator: "when we click on let the guest owing, we can't check out"):
  // the FOM, or a credit extension on file, lets the guest go with part — or nothing — paid. The card
  // asks it outright, and with nothing paid it asks no method or receipt. Once a credit extension
  // covering the whole balance is on file it starts on "leaves owing", which is why it was approved.
  const [owing, setOwingRaw] = useState(false);
  const owingTouched = useRef(false);
  const coversAll = creditActive && ps?.ceilingAmount != null && balance != null && ps.ceilingAmount >= balance;
  useEffect(() => {
    if (owingTouched.current || !coversAll) return;
    setOwingRaw(true);
    paidTouched.current = true;
    setPaidNow("");
  }, [coversAll]);
  const chooseOwing = (v: boolean) => {
    owingTouched.current = true;
    setOwingRaw(v);
    paidTouched.current = true;
    setPaidNow(v ? "" : balance != null && balance > 0 ? String(balance) : "");
  };
  const mayLeaveOwing = guestPays && balance != null && balance > 0 && (fom || creditActive);
  // The desk asks the FOM to let the guest leave owing (2026-11-26); the FOM answers on this card.
  const leaveOwing = useLeaveOwing(entry, folioLive && guestPays && balance != null && balance > 0);
  const owingNow = owing && mayLeaveOwing;
  const typed = paidNow.trim() === "" ? (owingNow ? 0 : Number.NaN) : Number.parseFloat(paidNow);
  // Paid in full before Check-out — by the advance, a mid-stay payment — leaves nothing to take:
  // the card says so and closes the bill with no money (2026-11-12, operator: "if payment is fully
  // done, then it should show payment is done, nothing is owed"). The server's balance decides.
  // Whoever pays (2026-11-27, found on the hotel's ENT-20261127-0006: an agency's bill at nil, the guest
  // left the same evening, offered only "the agent's voucher" for Nu 0.00 with Settle shut).
  const paidInFull = balance != null && balanceNum <= 0;
  const partial = guestPays && !paidInFull && Number.isFinite(typed) && typed >= 0 && balanceNum > 0 && typed < balanceNum;
  const creditCovers = partial && creditActive && ps?.ceilingAmount != null && ps.ceilingAmount >= balanceNum - typed;
  const partialLocked = partial && !fom && !creditCovers;
  // The FOM's sign-off is asked only where the backend asks for it (Policy 46): the booking was
  // reserved on the FOM's credit for an advance still not paid in full, the balance is now above
  // that credit, and nobody signed it off at Arrival. Server figures compared, nothing shown derived.
  const ceilingRaw = entry.reservation?.creditCeilingIfExtended;
  const ceilingNum = ceilingRaw == null ? null : Number(ceilingRaw);
  const overCeiling =
    ceilingNum != null &&
    Number.isFinite(ceilingNum) &&
    ceilingNum > 0 &&
    ps?.paidInFull !== true &&
    balanceNum > ceilingNum &&
    !entry.creditCeilingTier2AcknowledgedAt;

  const bank = useBankEntry();
  // The voucher covers what is owed — on one payer's bill, the agency's share — and is not typed
  // (2026-11-24, operator: "it should only pull the voucher amount covered … and not editable").
  // A bill with the guest's own charges on it splits into shares above, so this is only the package.
  const voucherTyped = balanceNum;
  const voucherValid = balanceNum > 0;
  const invoicesParty = method === "DIRECT_BILL" || method === "VOUCHER";

  const finish = useFinishWhenDone("settle");
  const settle = useMutation({
    mutationFn: () => {
      if (!folio?.id || !folio.billingModel) throw new Error("The bill or its billing model is missing");
      const body: Parameters<typeof initiateSettlement>[2] = { settlementMethod: method, billingModelConfirmation: folio.billingModel };
      // A voucher takes no reference (2026-11-24: its number was kept nowhere anyone reads).
      if (ref.trim() && method !== "DIRECT_BILL" && method !== "VOUCHER" && !bank.needs(method)) body.paymentVerificationRef = ref.trim();
      if (takesMoney) Object.assign(body, bank.body(method));
      if (method === "VOUCHER") {
        // The backend requires what the voucher covers; anything it leaves is invoiced to the agency.
        // A bill at nil closes with no voucher: nothing is recorded and nothing is invoiced.
        body.voucherAmount = voucherValid ? voucherTyped : 0;
      } else if (guestPays && !paidInFull && Number.isFinite(typed) && typed >= 0) {
        // Zero is a real answer: the guest pays nothing now and the balance leaves on credit.
        // The amount is always typed (it starts at the balance); a direct bill takes no money at
        // the desk, and a bill paid in full takes none (2026-11-12).
        body.partialAmount = typed;
      }
      // The invoice this issues is read and sent from the tax invoice below, as every paper is
      // (2026-11-24, operator): nothing is emailed by the settlement itself.
      if (invoicesParty) body.holdInvoicesForDesk = true;
      if (fomAck.trim()) body.fomAcknowledgementRef = fomAck.trim();
      return initiateSettlement(session!, folio.id, body);
    },
    onSuccess: () => {
      setConfirmOpen(false);
      toast.success(
        paidInFull
          ? "The bill is closed — nothing was owed; the rooms go to housekeeping"
          : partial
          ? "Settled in part — the rest stays owed and is collected after the stay; the rooms are released"
          : method === "DIRECT_BILL"
            ? `Settled — the balance is invoiced to ${booked.payer}. Read the invoice and send it from the tax invoice below`
            : method === "VOUCHER"
              ? `Settled — the voucher covers the bill; Billing › Vouchers keeps it until ${booked.payer} pays`
              : "Settled — the bill is closed and the rooms go to housekeeping",
      );
      refresh([["settlement-targets"]]);
      finish();
    },
    onError: (e) => toastRefusal(e, "The settlement did not go through"),
  });
  const creditExt = useMutation({
    mutationFn: () => {
      const days = Number.parseFloat(payWithin);
      const body: Parameters<typeof recordCreditExtension>[2] = { ceilingAmount: Number(ceiling), reason: creditWhy.trim() };
      if (payWithin.trim() !== "" && Number.isFinite(days) && days > 0) body.validForHours = days * 24;
      return recordCreditExtension(session!, entry.id, body);
    },
    onSuccess: () => {
      setCreditOpen(false);
      // The approval is for the guest to leave owing: the card turns to it (2026-11-26).
      owingTouched.current = true;
      setOwingRaw(true);
      paidTouched.current = true;
      setPaidNow("");
      toast.success("Credit extension approved — press Settle to let the guest leave owing");
      refresh();
    },
    onError: (e) => toastRefusal(e, "The credit extension was not recorded"),
  });

  const plan = ps?.paymentPlan ?? null;
  const planShort = !!plan && ps?.paidInFull === false;
  const model = folio?.billingModel ?? null;
  const chargedToAccount = !!model && ON_ACCOUNT_MODELS.has(model);
  const guest = booked.guest;

  const methods = settleMethodsFor(model, booked.kind === "Travel agent", !!booked.party);
  // Cash carries a reference and money through a bank its bank and journal number, whenever money
  // is taken — the backend refuses them without. Paid now is always typed (2026-11-12, operator:
  // "it should not even be clickable if there is nothing written in the paid now field").
  const takesMoney = guestPays && !paidInFull && Number.isFinite(typed) && typed > 0;
  const paidWait =
    !guestPays || paidInFull
      ? undefined
      : owingNow && Number.isFinite(typed) && typed >= balanceNum - 0.004
        ? "that pays the whole balance — choose The guest pays now"
      : !Number.isFinite(typed) || typed < 0
        ? "type what the guest pays now"
        : typed > balanceNum + 0.004
          ? `more than the ${money(balance, cur)} still owed`
          : undefined;
  // The company's bill waits for its PO, or the word that they gave none (2026-12-10).
  const poWaiting = !paidInFull && balanceNum > 0 && companyPoWaiting(entry, folio?.billingModel);
  const settleReason = !folioLive
    ? "the bill must be live to settle"
    : damageWhy
      ? damageWhy
      : poWaiting
      ? "their PO first"
      : partialLocked
      ? "a part-payment needs the FOM or a credit extension"
      : !folio?.billingModel
        ? "the bill has no billing model"
        : method === "VOUCHER" && !voucherValid && !paidInFull
          ? "put in what the voucher covers"
          : paidWait
            ? paidWait
          : !methods.some(([v]) => v === method)
            ? "this billing model does not settle that way"
            : method === "CASH" && takesMoney && !ref.trim()
              ? "cash needs its payment reference"
              : takesMoney && bank.missing(method)
                ? bank.missing(method)!
              : overCeiling && !fom
                ? "the balance is above the credit the FOM allowed — the FOM settles this one"
                : overCeiling && !fomAck.trim()
                  ? "the balance is above the credit allowed — write the FOM's sign-off"
                  : undefined;

  return (
    <StepCard
      flow="settle"
      title="How the bill is settled"
      meta="One bill by the model; part by part when each room or hall pays its own; free to change until the bill is settled — after that, the tax invoice decides."
      summary={
        stillOwed
          ? `Settled in part · ${money(balance, cur)} still owed, collected after the stay`
          : `Settled${folio?.closedAt ? ` · the bill closed ${fmtStamp(folio.closedAt, tz)}` : ""} · the rooms released`
      }
    >
      <UnauditedLastNight entry={entry} live={live} onBackToStay={onBackToStay} goToStep={goToStep} />
      <PayLaterNote entry={entry} at="checkout" />
      <div className="row-acts">
        <Chip tone="accent">who pays · {model ? payerChoiceWord(model, payerPartyOf(entry)) : "not set"}</Chip>
        {entry.groupBillingMode === "GROUP_MASTER" ? <Chip tone="quiet">one bill for the party</Chip> : null}
        {folio && !paidInFull && !shares ? (
          <SeeRow
            label="Settle part by part"
            note="each room or space pays its own part — the money is filed against it; the bill stays one"
            onClick={() => setByPart(true)}
          />
        ) : null}
        <Live>
          <SeeRow
            label="Settle by proportion"
            note="whatever split was agreed — 60 / 40 — each invoice its share of everything"
            reason="Not possible yet — use Settle part by part instead"
            notYet
          />
        </Live>
      </div>

      {planShort && plan ? (
        <div className="notice inert" style={{ marginTop: 10 }}>
          <span className="sm">
            The guest&rsquo;s advance plan was <b>{PLAN_LABEL[plan.plan] ?? words(plan.plan)}</b>
            {plan.balanceDueAt ? ` · ${dueLabel(plan.plan, plan.balanceDueAt)}` : ""} — the advance is still short <b className="money">{money(ps?.shortfall, cur)}</b>. The unpaid part is inside the balance below; settling collects it with the rest.
          </span>
        </div>
      ) : null}

      {/* In a pop-up over the work column (2026-10-30, operator: "settle part by part can show a pop up"). */}
      {folio ? (
        <WorkPopup open={byPart} title="Settle part by part" onClose={() => setByPart(false)}>
          <Tool>
            <SplitSettlementBlock entry={entry} folioId={folio.id} unfolded />
          </Tool>
        </WorkPopup>
      ) : null}

      {!folio ? (
        <p className="meta" style={{ marginTop: 10 }}>
          There is no bill on this booking.
        </p>
      ) : shares ? (
        <PayerShares entry={entry} shares={shares} live={live} currency={cur} onSettled={() => finish()} />
      ) : settled ? (
        <div className="bind bound" style={{ marginTop: 12 }}>
          {/* an OUTSTANDING bill with nothing left on it (an import, a later payment) reads as settled */}
          <span className="state">
            <Icon name="lock" />
            in force
          </span>
          <div className="sm">
            <b>{stillOwed ? "Settled in part — the rest is still owed" : "Settled"}</b>
            {folio.closedAt ? <span className="meta"> · the bill closed {fmtStamp(folio.closedAt, tz)}</span> : null}
          </div>
          {stillOwed ? (
            <div className="meta" style={{ marginTop: 4 }}>
              Still owed {money(balance, cur)} — collected after the stay, at Closed.
            </div>
          ) : null}
          {folio.state === "OUTSTANDING" && ps?.creditExtensionActive ? (
            <div className="meta">
              Credit extended — up to {money(ps.ceilingAmount, cur)}
              {ps.creditExtensionExpiresAt ? ` · pay by ${fmtDateTime(ps.creditExtensionExpiresAt, tz)}` : " · no time limit"}
            </div>
          ) : null}
        </div>
      ) : (
        <>
          <Facts wide style={{ marginTop: 12 }}>
            <Fact k="Billed so far">
              {billing.data?.folio?.chargeBreakdown ? (
                <>
                  <b className="money">{money(billing.data.folio.chargeBreakdown.total, cur)}</b>
                  <span className="meta">
                    {" "}
                    · charges {money(billing.data.folio.chargeBreakdown.base, cur)} · service charge {money(billing.data.folio.chargeBreakdown.serviceCharge, cur)} · GST{" "}
                    {money(billing.data.folio.chargeBreakdown.gst, cur)}
                  </span>
                </>
              ) : null}
            </Fact>
            <Fact k="Received">{fin.advanceReceived != null ? <span className="money">{money(fin.advanceReceived, cur)}</span> : null}</Fact>
            <Fact k="Still owed">{balance != null ? <b className="money">{money(balance, cur)}</b> : null}</Fact>
            {chargedToAccount && !paidInFull ? <Fact k="The guest">pays nothing at the desk — the balance is invoiced to {booked.payer}</Fact> : null}
          </Facts>

          {creditActive ? (
            <div className="notice inert" style={{ marginTop: 10 }}>
              <span className="sm">
                Credit extension on file — covers up to <b className="money">{money(ps?.ceilingAmount, cur)}</b>
                {ps?.creditExtensionExpiresAt ? <> · pay by <b>{fmtDateTime(ps.creditExtensionExpiresAt, tz)}</b></> : " · no time limit"}. A part-payment within it can be
                settled at any desk; the rest is collected after the stay.
              </span>
            </div>
          ) : null}
          {creditExpired ? (
            <p className="sm warn-ink" style={{ marginTop: 8 }}>
              The credit extension on file has run out — it no longer covers a part-payment. The FOM approves it again (Change the credit extension), or settles it.
            </p>
          ) : null}

          <Live>
            {paidInFull ? (
              <div className="notice paid" role="status" data-paid-in-full style={{ marginTop: 12 }}>
                <span className="paid-mark" aria-hidden>
                  ✓
                </span>
                <span>
                  {Number(billing.data?.folio?.chargeBreakdown?.total ?? 0) === 0 ? (
                    <>
                      <b>Nothing is owed — nothing was charged.</b>{" "}
                      <span className="rest">Closing the bill takes no money and sends no invoice; it releases the rooms to housekeeping.</span>
                    </>
                  ) : (
                    <>
                      <b>Paid in full — nothing is owed.</b>{" "}
                      <span className="rest">
                        {money(fin.advanceReceived, cur)} received against a bill of {money(billing.data?.folio?.chargeBreakdown?.total ?? null, cur)}. Closing the bill takes no money; it
                        releases the rooms to housekeeping.
                      </span>
                    </>
                  )}
                </span>
              </div>
            ) : (
              <>
            {mayLeaveOwing ? (
              <div className="field settle-owing" style={{ marginTop: 12 }} data-owing-choice>
                <label>
                  Does the guest pay now?
                  <Help label="About leaving owing">
                    {creditActive
                      ? "The credit extension on file lets the guest leave with part of the bill, or none of it, paid. The rest stays on the bill and is collected after the stay, on the Closed step."
                      : "As the FOM you can let the guest leave with part of the bill, or none of it, paid. The rest stays on the bill and is collected after the stay, on the Closed step."}
                  </Help>
                </label>
                <Choice
                  options={[
                    ["NOW", "The guest pays now"],
                    ["OWING", "The guest leaves owing"],
                  ]}
                  value={owingNow ? "OWING" : "NOW"}
                  onChange={(v) => chooseOwing(v === "OWING")}
                />
              </div>
            ) : null}
            {owingNow ? (
              <div className="form3 settle-row" style={{ marginTop: 12 }}>
                <div className="field">
                  <label>
                    Paid now · Nu. <span className="meta">· optional</span>
                  </label>
                  <input
                    className="input money"
                    inputMode="decimal"
                    value={paidNow}
                    placeholder="0 — nothing now"
                    onChange={(e) => {
                      paidTouched.current = true;
                      setPaidNow(e.target.value);
                    }}
                  />
                  <span className="hint">
                    {typed > 0 ? "part now — the rest stays owed" : <>nothing now — the <b className="money">{money(balance, cur)}</b> stays owed</>}
                  </span>
                </div>
                {typed > 0 ? (
                  <>
                    <div className="field">
                      <label>How they pay</label>
                      <select className="input" value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
                        {methods
                          .filter(([v]) => v !== "VOUCHER" && v !== "DIRECT_BILL")
                          .map(([v, l]) => (
                            <option key={v} value={v}>
                              {l}
                            </option>
                          ))}
                      </select>
                    </div>
                    {bank.needs(method) ? null : <ReferenceField method={method} value={ref} onChange={setRef} takesMoney={takesMoney} />}
                  </>
                ) : null}
              </div>
            ) : (
            <>
            {/* How they pay · the reference · the amount, in one line (2026-10-30, operator). */}
            <div className="form3 settle-row" style={{ marginTop: 12 }}>
              <div className="field">
                <label>
                  How they pay
                  {model === "DIRECT_BILL" ? (
                    <Help label="About a direct bill">A direct-bill stay settles only by invoicing {booked.payer}.</Help>
                  ) : null}
                </label>
                <select className="input" value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
                  {methods.map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </select>
              </div>
              {method === "DIRECT_BILL" || method === "VOUCHER" || bank.needs(method) ? null : (
                <ReferenceField method={method} value={ref} onChange={setRef} takesMoney={takesMoney} />
              )}
              {method === "VOUCHER" ? (
                <div className="field">
                  <label>
                    The voucher covers
                    <Help label="About the voucher">
                      What {booked.payer} pays for — the package. It counts as paid here; Billing › Vouchers keeps it until their money comes in.
                    </Help>
                  </label>
                  <span className="settle-fixed money" data-voucher-covers>
                    {money(balance, cur)}
                  </span>
                </div>
              ) : method === "DIRECT_BILL" ? null : (
                <div className="field">
                  <label>Paid now · Nu.</label>
                  <input
                    className="input money"
                    inputMode="decimal"
                    value={paidNow}
                    placeholder="what the guest pays now"
                    onChange={(e) => {
                      paidTouched.current = true;
                      setPaidNow(e.target.value);
                    }}
                  />
                  {partial ? (
                    <span className="hint warn-ink">less than the {money(balance, cur)} balance — the rest stays owed, collected after the stay</span>
                  ) : null}
                </div>
              )}
            </div>
            </>
            )}
            {takesMoney ? <BankFields entry={bank} method={method} /> : null}
            {overCeiling && fom ? (
            <div className="form2 settle-row" style={{ marginTop: 10 }}>
              {overCeiling && fom ? (
                <div className="field">
                  <label>
                    FOM&rsquo;s sign-off · the balance is above the credit allowed
                    <Help label="About the sign-off">
                      The booking was reserved on the FOM&rsquo;s credit, the advance was never paid in full, and the balance is now above that credit. Write a reference for the sign-off — it is kept on the settlement.
                    </Help>
                  </label>
                  <input className="input" value={fomAck} placeholder="e.g. approved by the FOM on the phone" onChange={(e) => setFomAck(e.target.value)} />
                  <span className="hint warn-ink">
                    Balance {money(balance, cur)} · credit allowed {money(ceilingNum, cur)}
                  </span>
                </div>
              ) : null}
            </div>
            ) : null}
            {partialLocked ? (
              <div style={{ marginTop: 10 }}>
                <Refusal
                  kind="authority"
                  message={`Leaving part of the ${money(balance, cur)} balance unpaid needs the FOM.`}
                  guidance={`Ask the FOM below — they let the guest leave owing, or settle it themselves${creditExpired ? ". The credit extension on file has run out" : creditActive ? ". The credit extension on file does not cover it" : ""}.`}
                />
              </div>
            ) : null}
              </>
            )}
            {!paidInFull && isCompanyShare(folio?.billingModel) ? (
              <div style={{ marginTop: 10 }}>
                <CompanyPoAsk entry={entry} waiting={poWaiting} />
              </div>
            ) : null}
            {!paidInFull ? (
              <LeaveOwingStatus entry={entry} standing={leaveOwing.data} cur={cur} tz={tz} live={live} fom={fom} guest={guest} onDecided={refresh} />
            ) : null}
            <div className="row-acts" style={{ marginTop: 12 }}>
              <Button
                className={live && !settleReason ? "go" : undefined}
                icon="lock"
                state={live && !settleReason ? "default" : "inert"}
                reason={live ? settleReason : "only while the booking is at Check-out"}
                onClick={() => setConfirmOpen(true)}
              >
                {/* Only money at the desk is "taken" — a voucher or an account settles with nothing
                    handed over (2026-11-26, operator: "it's not actually taking payment"). */}
                {paidInFull ? "Close the bill" : invoicesParty ? "Settle" : owingNow ? (typed > 0 ? <>Take payment &amp; leave the rest owing</> : "Settle — leave it owing") : <>Take payment &amp; settle</>}
              </Button>
              {!fom && !paidInFull && guestPays ? (
                <AskFomToLeaveOwing entry={entry} standing={leaveOwing.data} cur={cur} live={live} guest={guest} onDone={refresh} />
              ) : null}
              {fom && !paidInFull ? (
                <Button kind="secondary" state={live ? "default" : "inert"} onClick={() => setCreditOpen(true)}>
                  {creditActive || creditExpired ? "Change the credit extension" : "Let the guest leave owing"}
                </Button>
              ) : null}
            </div>

            {/* The FOM's credit extension, in a pop-up (2026-10-30, operator: "credit extension to be made
                into a button, when clicked, it should show a pop up"). */}
            <DsDialog
              open={creditOpen}
              onClose={() => setCreditOpen(false)}
              title={creditActive || creditExpired ? "Change the credit extension" : "Let the guest leave owing — a credit extension"}
              caseLines={[<b key="g">{guest}</b>, `${entry.id} · balance ${money(balance, cur)}`]}
              help="The FOM's approval covers what is left, so a part-payment (even nothing) can settle and the rest is collected after the stay."
              busy={creditExt.isPending}
              footer={
                <>
                  <NotNow onClick={() => setCreditOpen(false)} busy={creditExt.isPending} />
                  <Button
                    className={live && ceiling.trim() && creditWhy.trim() ? "go" : undefined}
                    state={creditExt.isPending ? "working" : live && ceiling.trim() && creditWhy.trim() ? "default" : "inert"}
                    reason={!ceiling.trim() ? "put in the amount it covers" : !creditWhy.trim() ? "write why first" : undefined}
                    workingLabel="Approving…"
                    onClick={() => creditExt.mutate()}
                  >
                    {creditActive || creditExpired ? "Approve it again" : "Approve the credit extension"}
                  </Button>
                </>
              }
            >
              {creditActive || creditExpired ? (
                <p className="sm" style={{ marginTop: 0 }}>
                  On file: covers up to <b className="money">{money(ps?.ceilingAmount, cur)}</b>
                  {ps?.creditExtensionExpiresAt ? <> · pay by {fmtDateTime(ps.creditExtensionExpiresAt, tz)}</> : " · no time limit"}
                  {creditExpired ? " · it has run out" : ""}. A new approval replaces it.
                </p>
              ) : null}
              <div className="form2">
                <div className="field">
                  <label>Covers up to · Nu.</label>
                  <input
                    className="input money"
                    inputMode="decimal"
                    value={ceiling}
                    onChange={(e) => {
                      ceilingTouched.current = true;
                      setCeiling(e.target.value);
                    }}
                  />
                </div>
                <div className="field">
                  <label>
                    Pay within · days · optional
                    <Help label="About the time limit">Past it the cover lapses and the balance reads overdue. Empty means no time limit.</Help>
                  </label>
                  <input className="input narrow" inputMode="numeric" value={payWithin} placeholder="7" onChange={(e) => setPayWithin(e.target.value.replace(/[^\d.]/g, ""))} />
                </div>
                <div className="wide field">
                  <label>Why</label>
                  <input className="input" value={creditWhy} placeholder="bank transfer promised by Friday" onChange={(e) => setCreditWhy(e.target.value)} />
                </div>
              </div>
            </DsDialog>
          </Live>
        </>
      )}

      <DsDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={paidInFull ? "Close the bill" : invoicesParty ? "Settle the bill" : owingNow ? "Settle and leave the rest owing" : "Take payment and settle"}
        caseLines={[<b key="g">{guest}</b>, `${entry.id} · balance ${money(balance, cur)}`]}
        busy={settle.isPending}
        footer={
          <>
            <Button kind="quiet" state={settle.isPending ? "inert" : "default"} onClick={() => setConfirmOpen(false)}>
              Not yet
            </Button>
            <Button icon="lock" state={settle.isPending ? "working" : "default"} workingLabel="Settling…" onClick={() => settle.mutate()}>
              {paidInFull ? "Close the bill" : invoicesParty || (owingNow && !(typed > 0)) ? "Settle" : "Take payment"}
            </Button>
          </>
        }
      >
        <p className="sm">This cannot be undone. What becomes binding:</p>
        <ul className="plain-list sm" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
          <li>
            {paidInFull ? (
              <>Nothing is owed — no money is taken.</>
            ) : partial && !(typed > 0) ? (
              <>
                Nothing is taken now — the <b className="money">{money(balance, cur)}</b> balance stays owed and is collected after the stay.
                {fom ? " Your authority as FOM covers it." : creditCovers ? " The credit extension on file covers it." : ""}
              </>
            ) : partial ? (
              <>
                The guest pays <b className="money">{money(typed, cur)}</b> now — the rest of the {money(balance, cur)} balance stays owed and is collected after the stay.
                {fom ? " Your authority as FOM covers it." : creditCovers ? " The credit extension on file covers it." : ""}
              </>
            ) : method === "VOUCHER" ? (
              <>
                The agency&rsquo;s voucher covers the <b className="money">{money(balance, cur)}</b> balance. It counts as paid on this bill, and
                Billing › Vouchers keeps it until {booked.payer}&rsquo;s money comes in.
              </>
            ) : method === "DIRECT_BILL" ? (
              <>
                The balance of <b className="money">{money(balance, cur)}</b> is invoiced to {booked.payer}. Nothing is sent yet: you read the
                invoice and send it from the tax invoice below.
              </>
            ) : (
              <>
                The balance of <b className="money">{money(balance, cur)}</b> is taken in full.
              </>
            )}
          </li>
          <li>The bill closes — nothing more can be posted to it here.</li>
          <li>The rooms are released to housekeeping.</li>
        </ul>
      </DsDialog>
    </StepCard>
  );
}

/* ------------------------------------------------------------------ the invoices, by payer */

function Invoices({ entry, live, tz }: { entry: EntryDetail; live: boolean; tz: string }) {
  const { session } = useSession();
  const billing = useBilling(entry);
  const index = useFolioIndex(entry);
  const booked = useBookedBy(entry);
  // Read, then send — the box with the paper beside it, by email or WhatsApp (2026-11-24, operator).
  // `null` target: the draft, issued on the press; an invoice: sent as it is.
  const [sending, setSending] = useState<{ target: TaxInvoiceTarget | null; again?: boolean } | null>(null);
  const [paper, setPaper] = useState<PaperRef | null>(null);
  if (!entry.folio) return null;
  const tax = index.data?.documents.find((d) => d.kind === "tax-invoice") ?? null;
  const sealed = !!index.data?.sealedAt;
  const issued = tax?.state === "ISSUED" && tax.invoice ? tax.invoice : null;
  const fo = billing.data?.folio ?? null;
  const cb = fo?.chargeBreakdown ?? null;
  const cur = billing.data?.currency ?? "BTN";
  const hasParty = !!booked.party;

  const stateChip = issued ? (
    <Chip tone={issued.state === "DRAFT" ? "warning" : "success"} icon={issued.state === "DRAFT" ? undefined : "check"}>
      {issued.invoiceNumber ?? issued.id} · {INVOICE_STATE_WORD[issued.state] ?? words(issued.state)}
    </Chip>
  ) : tax?.state === "DRAFT" ? (
    <Chip tone="warning">draft · not issued</Chip>
  ) : (
    <Chip tone="quiet">{tax ? "not available" : "reading…"}</Chip>
  );

  const issueReason = !live
    ? "only while the booking is at Check-out"
    : !tax?.available
      ? tax?.unavailableReason ?? "the tax invoice is not available yet"
      : !sealed
        ? "settle the bill first — the tax invoice issues once, when the supply is settled"
        : undefined;

  const main = (
    <StepCard
      title={`Tax invoice · ${booked.payer}`}
      right={stateChip}
      meta={`${tax?.purpose ?? "A draft until the bill is settled — its particulars become the one original."}${issued ? "" : " Issuing it sends it in the same act, by email or WhatsApp — read it first with Preview."}`}
      acts={
        <>
          {issued ? (
            <>
              <Button kind="secondary" compact icon="eye" onClick={() => setPaper({ kind: "invoice", id: issued.id, issued: true, label: `Tax invoice ${issued.invoiceNumber ?? issued.id}` })}>
                Preview
              </Button>
              <Button
                kind="quiet"
                compact
                icon="file"
                onClick={() => session && openInvoicePdf(session, issued.id).catch((e) => toastRefusal(e, "The PDF could not be opened"))}
              >
                PDF
              </Button>
              {issued.state === "DRAFT" ? (
                <Live>
                  <Button className="go" icon="send" compact onClick={() => setSending({ target: issued })}>
                    Send
                  </Button>
                </Live>
              ) : issued.state !== "SUPERSEDED" ? (
                // The same stored paper again, as many times as asked (2026-12-03).
                <Live>
                  <Button kind="quiet" icon="send" compact onClick={() => setSending({ target: issued, again: true })}>
                    Send again
                  </Button>
                </Live>
              ) : null}
            </>
          ) : (
            <>
              <Button
                kind="secondary"
                compact
                icon="eye"
                state={tax?.available ? "default" : "inert"}
                title={tax?.available ? undefined : tax?.unavailableReason ?? undefined}
                onClick={() => setPaper({ kind: "folio", entryId: entry.id, doc: "tax-invoice", label: "Tax invoice · draft", refreshKey: `${entry.updatedAt}|${index.data?.asAt ?? ""}` })}
              >
                Preview draft
              </Button>
              <Live>
                <Button className={issueReason ? undefined : "go"} state={issueReason ? "inert" : "default"} reason={issueReason} onClick={() => setSending({ target: null })}>
                  Issue and send
                </Button>
              </Live>
            </>
          )}
        </>
      }
    >
      <div className="meta">{booked.kind}</div>
      <div className="sm" style={{ display: "grid", gap: 4, marginTop: 8 }}>
        <div className="row-acts" style={{ justifyContent: "space-between" }}>
          <span>Billed so far{fo ? ` · ${plural(fo.lineCount, "line")}` : ""}</span>
          <span className="money">{money(fo?.billedSoFar, cur)}</span>
        </div>
        {cb ? (
          <div className="meta">
            net {money(cb.base, cur)} · service charge {money(cb.serviceCharge, cur)} · GST {money(cb.gst, cur)}
          </div>
        ) : null}
        <div className="row-acts" style={{ justifyContent: "space-between" }}>
          <span>Received</span>
          <span className="money">{money(fo?.paymentsReceived, cur)}</span>
        </div>
        {fo?.refunded != null && fo.refunded !== 0 ? (
          <div className="row-acts" style={{ justifyContent: "space-between" }}>
            <span>Refunded</span>
            <span className="money">{money(fo.refunded, cur)}</span>
          </div>
        ) : null}
        {fo?.writtenOff != null && fo.writtenOff !== 0 ? (
          <div className="row-acts" style={{ justifyContent: "space-between" }}>
            <span>Written off</span>
            <span className="money">{money(fo.writtenOff, cur)}</span>
          </div>
        ) : null}
        <div className="row-acts" style={{ justifyContent: "space-between", borderTop: "2px solid var(--ink)", paddingTop: 6 }}>
          <b>Balance due on this invoice</b>
          <b className="money">{money(fo?.outstandingBalance, cur)}</b>
        </div>
      </div>
      {issued && issued.state !== "DRAFT" ? (
        <div style={{ marginTop: 10 }}>
          <div className="meta">
            Sent {issued.dispatchedAt ? fmtStamp(issued.dispatchedAt, tz) : ""} · {sentWords(issued.dispatchedTo, entry, booked.party)}
          </div>
          <AnswerLine entryId={entry.id} type="FINAL_INVOICE" what="the tax invoice" tz={tz} />
        </div>
      ) : issued ? (
        <p className="sm warn-ink" style={{ marginTop: 8 }}>
          Issued {issued.issuedAt ? fmtStamp(issued.issuedAt, tz) : ""} and not sent yet — read it with Preview, then Send. The record can&rsquo;t be
          sealed until it has gone out.
        </p>
      ) : null}
      <PaperDrawer paper={paper} onClose={() => setPaper(null)} />
      {sending ? (
        <TaxInvoiceSendDialog entry={entry} target={sending.target} again={sending.again} onClose={() => setSending(null)} onSent={() => setSending(null)} />
      ) : null}
    </StepCard>
  );

  if (!hasParty) return main;
  // The agency pays the rooms, the guest their own extras (O1, BE-41). Today the folio issues one
  // tax invoice; the second, per-payer draft is shown so the desk sees where it will go.
  return (
    <div className="grid2">
      {main}
      <StepCard
        title={`Extras · ${booked.guest}`}
        right={<Chip tone="quiet">not a separate invoice yet</Chip>}
        meta={`A tax invoice of the guest's own extras — food, laundry, the minibar — apart from the rooms billed to ${booked.party ?? "the account"}. It can't be made yet.`}
      >
        <p className="sm">
          Today the bill issues <b>one</b> tax invoice to {booked.payer}. Until the split exists, take the guest&rsquo;s part with <b>Settle part by part</b> above.
        </p>
        <Live>
          <div className="row-acts" style={{ marginTop: 10 }}>
            <Button kind="secondary" compact icon="eye" state="inert" title="Not possible yet — there is one tax invoice for the whole bill">
              Preview draft
            </Button>
            <Button state="inert" title="Not possible yet — take the guest's part with Settle part by part, above">
              Record payment · issue · send
            </Button>
          </div>
        </Live>
      </StepCard>
    </div>
  );
}

/* ------------------------------------------------------------------ the departure */

function Departure({ entry, live }: { entry: EntryDetail; live: boolean }) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const booked = useBookedBy(entry);
  const rooms = useMemo(() => distinctRooms(entry), [entry]);
  const keyReturn = (entry.keyReturnRecords ?? [])[0] ?? null;
  const keysIssued = entry.keysIssuedCount ?? 0;

  /* ---- keys, room by room when the stamps exist ---- */
  const keyPlan = useMemo(() => {
    const byRoom = new Map<string, NonNullable<EntryDetail["roomAssignments"]>>();
    for (const a of entry.roomAssignments ?? []) byRoom.set(a.roomId, [...(byRoom.get(a.roomId) ?? []), a]);
    return Array.from(byRoom.entries())
      .map(([roomId, rs]) => ({
        roomId,
        roomNumber: rs[0].room?.roomNumber ?? roomId.slice(0, 6),
        outstanding: rs.some((r) => r.keyIssuedAt && !r.keyReturnedAt && !r.keyLostAt),
        backEarlier: rs.some((r) => r.keyReturnedAt) && !rs.some((r) => r.keyIssuedAt && !r.keyReturnedAt && !r.keyLostAt),
        lost: rs.some((r) => r.keyLostAt),
        lostNote: rs.find((r) => r.keyLostAt)?.keyLostNote ?? null,
        returnedAt: rs.map((r) => r.keyReturnedAt ?? "").sort().pop() || null,
      }))
      .filter((k) => k.outstanding || k.backEarlier || k.lost)
      .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
  }, [entry.roomAssignments]);
  const roomWise = keyPlan.length > 0;
  const outstandingKeys = keyPlan.filter((k) => k.outstanding);
  // Each room's key is RETURNED or LOST (2026-10-26, operator: "tell the system which room's key
  // exactly is missing"). A lost key says what happened, in a pop-up, and the reason stays with that
  // room (2026-10-30, operator); every room is answered before the keys are recorded.
  const [keyState, setKeyState] = useState<Record<string, "back" | "lost">>({});
  const [lostNotes, setLostNotes] = useState<Record<string, string>>({});
  const [askLost, setAskLost] = useState<{ roomId: string; roomNumber: string } | null>(null);
  const marked = outstandingKeys.filter((k) => keyState[k.roomId] === "back");
  const lostKeys = outstandingKeys.filter((k) => keyState[k.roomId] === "lost");
  const unanswered = outstandingKeys.filter((k) => !keyState[k.roomId]);
  const toggleKey = (roomId: string, v: "back" | "lost") =>
    setKeyState((p) => {
      const next = { ...p };
      if (next[roomId] === v) delete next[roomId];
      else next[roomId] = v;
      return next;
    });
  // Lost asks why first; pressed again it takes the answer back.
  const pressLost = (k: { roomId: string; roomNumber: string }) => {
    if (keyState[k.roomId] === "lost") toggleKey(k.roomId, "lost");
    else setAskLost(k);
  };
  const notLost = outstandingKeys.filter((k) => keyState[k.roomId] !== "lost");
  const allReturned = notLost.length > 0 && notLost.every((k) => keyState[k.roomId] === "back");
  const setAllReturned = () =>
    setKeyState((p) => {
      const next = { ...p };
      for (const k of notLost) {
        if (allReturned) delete next[k.roomId];
        else next[k.roomId] = "back";
      }
      return next;
    });
  const [count, setCount] = useState(String(keysIssued || 1));
  // The record-the-keys act is the section's own; it is green once it can be pressed.
  const [lostCount, setLostCount] = useState("0");
  const lostN = Number.parseInt(lostCount || "0", 10) || 0;
  const [keyNote, setKeyNote] = useState("");
  const countN = Number.parseInt(count, 10);
  // A booking keyed by count (no room stamps) keeps the counts and the one note.
  const anyLost = lostN > 0;
  const short = countN !== keysIssued || anyLost;
  const notePrompt = anyLost ? "what happened to the lost key" : "a key has not come back — say what happened";

  const keys = useMutation({
    mutationFn: () => {
      if (roomWise) {
        const ids = marked.map((k) => k.roomId);
        const lostIds = lostKeys.map((k) => k.roomId);
        return recordKeyReturn(session!, entry.id, {
          keyCountReturned: ids.length,
          ...(ids.length ? { returnedRoomIds: ids } : {}),
          ...(lostIds.length
            ? { lostRooms: lostKeys.map((k) => ({ roomId: k.roomId, note: (lostNotes[k.roomId] ?? "").trim() })), keyCountLost: lostIds.length }
            : {}),
        });
      }
      if (!Number.isInteger(countN) || countN < 0) throw new Error("Put in how many keys came back");
      return recordKeyReturn(session!, entry.id, {
        keyCountReturned: countN,
        ...(lostN > 0 ? { keyCountLost: lostN } : {}),
        ...(short ? { reconciliationNote: keyNote.trim() } : {}),
      });
    },
    onSuccess: () => {
      toast.success("The keys are on record");
      refresh();
    },
    onError: (e) => toastRefusal(e, "The key return could not be recorded"),
  });


  // The backend reads it off the booking's own record (2026-11-24) — a room cleaned or taken by the next guest
  // after this booking settled stays released. The flags stand in only until it answers.
  const releasedRead = useRoomsReleased(entry).data;
  const released = releasedRead
    ? releasedRead.allReleased
    : rooms.length > 0 && rooms.every((r) => r.room?.currentClaimState === "DEPARTED_DIRTY" || r.room?.currentClaimState === "DEPARTED_CLEAN");
  const onAccount = !!entry.folio?.billingModel && ON_ACCOUNT_MODELS.has(entry.folio.billingModel);

  // Each section folds once its own presses finish it; the rooms open after the keys (2026-10-30).
  useFinishWhenMet("keys");
  useFinishWhenMet("rooms");
  const insp = useRoomInspections(entry);
  const inspRooms = insp.data?.rooms ?? [];
  const doneRooms = inspRooms.filter((r) => r.state === "DONE");
  const putOff = inspRooms.filter((r) => r.state === "PUT_OFF").length;
  const damaged = inspRooms.filter((r) => r.damageFound).length;
  // Once recorded, every room's key is counted — one taken back during the stay included (2026-10-30:
  // a three-room booking read "2 of 2 returned").
  const returnedRooms = keyPlan.filter((k) => !k.outstanding && !k.lost);
  const lostRooms = keyPlan.filter((k) => !k.outstanding && k.lost);
  const earlierRooms = keyReturn
    ? returnedRooms.filter((k) => !!k.returnedAt && new Date(k.returnedAt).getTime() < new Date(keyReturn.returnedAt).getTime() - 1000)
    : [];
  const keysLine = !keyReturn
    ? ""
    : roomWise
      ? lostRooms.length
        ? `${returnedRooms.length} of ${plural(keyPlan.length, "key")} returned · ${lostRooms.length} lost`
        : keyPlan.length > 1
          ? `All ${keyPlan.length} keys returned`
          : "The key returned"
      : keyReturn.keyCountLost
        ? `${keyReturn.keyCountReturned} of ${keyReturn.keyCountIssued} keys returned · ${keyReturn.keyCountLost} lost`
        : "Keys returned";
  const roomsLine =
    inspRooms.length === 1
      ? inspRooms[0].state === "PUT_OFF"
        ? `Room ${inspRooms[0].roomNumber}'s inspection put off`
        : `Room ${inspRooms[0].roomNumber} inspected · ${damaged ? "damage found" : "nothing found"}`
      : inspRooms.length
        ? `${plural(doneRooms.length, "room")} inspected${putOff ? ` · ${putOff} put off` : ""}${damaged ? ` · damage in ${damaged}` : " · nothing found"}`
        : "";
  const leavesWith = onAccount
    ? `They leave with the master bill — charged to ${booked.payer}, nothing due from them at the desk.`
    : "They leave with their tax invoice, sent — and printed if they want paper.";

  const roomsWord = (ks: Array<{ roomNumber: string }>) => (ks.length > 1 ? `Rooms ${ks.map((k) => k.roomNumber).join(", ")}` : `Room ${ks[0]?.roomNumber ?? ""}`);

  // Two sections (2026-10-30, operator: "after keys are returned, it should then show the rooms
  // section, prompting the user to do this step as well; before that minimise it"): the keys, then
  // the rooms, which waits under its title until the keys are on record.
  return (
    <>
    <StepCard
      flow="keys"
      title="The keys"
      meta="Each room's key returned or lost — a lost key says what happened, kept with its room. Nothing is charged for a lost key."
      summary={keysLine}
    >
          {keyReturn && roomWise ? (
            <div style={{ display: "grid", gap: 4 }}>
              <span>
                {lostRooms.length ? (
                  <Chip tone="warning" icon="key">
                    {lostRooms.length === 1 ? "a key lost" : `${lostRooms.length} keys lost`}
                  </Chip>
                ) : (
                  <Chip tone="success" icon="check">
                    returned
                  </Chip>
                )}{" "}
                {returnedRooms.length} of {plural(keyPlan.length, "key")} returned
                {earlierRooms.length ? <span className="meta"> · {roomsWord(earlierRooms)} during the stay</span> : null}
              </span>
              {lostRooms.map((k) => (
                <span key={k.roomId} className="sm warn-ink">
                  Room {k.roomNumber}&rsquo;s key lost{k.lostNote ? <> — &ldquo;{k.lostNote}&rdquo;</> : null}
                </span>
              ))}
            </div>
          ) : keyReturn ? (
            <span>
              {keyReturn.keyCountLost ? (
                <Chip tone="warning" icon="key">
                  {keyReturn.keyCountLost === 1 ? "a key lost" : `${keyReturn.keyCountLost} keys lost`}
                </Chip>
              ) : (
                <Chip tone="success" icon="check">
                  returned
                </Chip>
              )}{" "}
              {keyReturn.keyCountReturned} of {keyReturn.keyCountIssued} returned
              <span className="meta">
                {keyReturn.countReconciled && !keyReturn.keyCountLost ? " · all accounted for" : keyReturn.reconciliationNote ? ` · “${keyReturn.reconciliationNote}”` : ""}
              </span>
            </span>
          ) : roomWise ? (
            <div style={{ display: "grid", gap: 6 }}>
              <span className="row-acts" style={{ justifyContent: "space-between", alignItems: "center" }}>
                <span>
                  {outstandingKeys.length} out
                  <span className="meta">
                    {" "}
                    · {marked.length} returned{lostKeys.length ? ` · ${lostKeys.length} lost` : ""}
                    {unanswered.length ? ` · ${unanswered.length} not answered` : ""}
                  </span>
                </span>
                {live && notLost.length > 1 ? (
                  <Button kind="secondary" compact icon={allReturned ? undefined : "check"} onClick={setAllReturned}>
                    {allReturned ? "Clear" : "All returned"}
                  </Button>
                ) : null}
              </span>
              {keyPlan.map((k) => (
                <div key={k.roomId} style={{ display: "grid", gap: 2 }}>
                  <div className="row-acts sm">
                    <span style={{ minWidth: 90 }}>Room {k.roomNumber}</span>
                    {k.outstanding ? (
                      live ? (
                        <span className="row-acts" role="group" aria-label={`Room ${k.roomNumber}'s key`}>
                          <Button
                            kind={keyState[k.roomId] === "back" ? "primary" : "secondary"}
                            compact
                            icon={keyState[k.roomId] === "back" ? "check" : undefined}
                            aria-pressed={keyState[k.roomId] === "back"}
                            onClick={() => toggleKey(k.roomId, "back")}
                          >
                            Returned
                          </Button>
                          <Button
                            kind={keyState[k.roomId] === "lost" ? "danger" : "secondary"}
                            compact
                            icon={keyState[k.roomId] === "lost" ? "check" : undefined}
                            aria-pressed={keyState[k.roomId] === "lost"}
                            onClick={() => pressLost(k)}
                          >
                            Lost
                          </Button>
                        </span>
                      ) : (
                        <span className="meta">key out</span>
                      )
                    ) : k.lost ? (
                      <Chip tone="warning" icon="key">
                        lost
                      </Chip>
                    ) : (
                      <Chip tone="quiet" icon="check">
                        returned earlier
                      </Chip>
                    )}
                  </div>
                  {k.outstanding && keyState[k.roomId] === "lost" && lostNotes[k.roomId] ? (
                    <span className="sm warn-ink" style={{ paddingLeft: 98 }}>
                      Lost — &ldquo;{lostNotes[k.roomId]}&rdquo;
                    </span>
                  ) : !k.outstanding && k.lost && k.lostNote ? (
                    <span className="sm warn-ink" style={{ paddingLeft: 98 }}>
                      Lost — &ldquo;{k.lostNote}&rdquo;
                    </span>
                  ) : null}
                </div>
              ))}
              <Live>
                <div className="row-acts">
                  <Button
                    className={live && unanswered.length === 0 ? "go" : undefined}
                    state={keys.isPending ? "working" : live && unanswered.length === 0 ? "default" : "inert"}
                    reason={!live ? "only while the booking is at Check-out" : unanswered.length ? "answer every room's key — Returned or Lost" : undefined}
                    workingLabel="Recording…"
                    onClick={() => keys.mutate()}
                  >
                    Record the keys
                  </Button>
                </div>
              </Live>
              <ReasonDialog
                open={!!askLost}
                onClose={() => setAskLost(null)}
                title={askLost ? `Room ${askLost.roomNumber}'s key is lost` : "A lost key"}
                lead="What happened is kept with this room. Nothing is charged for it."
                reasonLabel="What happened to it"
                placeholder="dropped on the hike to Taktsang"
                confirmLabel="Mark it lost"
                onConfirm={(reason) => {
                  if (!askLost) return;
                  setLostNotes((p) => ({ ...p, [askLost.roomId]: reason.trim() }));
                  setKeyState((p) => ({ ...p, [askLost.roomId]: "lost" }));
                  setAskLost(null);
                }}
              />
            </div>
          ) : (
            <div style={{ display: "grid", gap: 6 }}>
              <span>
                {keysIssued} out <span className="meta">· from check-in</span>
              </span>
              <Live>
                <div className="row-acts">
                  <span className="count-in sm">
                    returned
                    <input className="input" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value.replace(/\D/g, ""))} disabled={!live} />
                  </span>
                  <span className="count-in sm">
                    lost
                    <input className="input" inputMode="numeric" value={lostCount} onChange={(e) => setLostCount(e.target.value.replace(/\D/g, ""))} disabled={!live} />
                  </span>
                  {short && live ? (
                    <input className="input" style={{ flex: 1, minWidth: 200 }} value={keyNote} placeholder={notePrompt} onChange={(e) => setKeyNote(e.target.value)} />
                  ) : null}
                  <Button
                    kind="secondary"
                    compact
                    state={keys.isPending ? "working" : live && count.trim() !== "" && (!short || keyNote.trim()) ? "default" : "inert"}
                    title={!live ? "only while the booking is at Check-out" : short && !keyNote.trim() ? "the count differs — write what happened first" : undefined}
                    workingLabel="Recording…"
                    onClick={() => keys.mutate()}
                  >
                    Keys returned
                  </Button>
                </div>
              </Live>
            </div>
          )}
    </StepCard>
    <StepCard
      flow="rooms"
      flowAfter="keys"
      flowAfterOnly
      title="The rooms"
      meta={`Each room inspected, or put off to after the departure. ${leavesWith} A printed receipt for the payment can't be made yet — the tax invoice shows what was paid. The stay stays on ${booked.guest}'s record; closing the booking seals it.`}
      status={released ? <span className="ok-ink">Released to housekeeping</span> : "Released to housekeeping when the bill is settled"}
      summary={roomsLine}
    >
      <RoomInspectionGrid entry={entry} live={live} />
    </StepCard>
    </>
  );
}

/* ------------------------------------------------------------------ raise a dispute */

function RaiseDispute({ entry, open, onClose }: { entry: EntryDetail; open: boolean; onClose: () => void }) {
  const { session } = useSession();
  const refresh = useRefreshEntry(entry.id);
  const [title, setTitle] = useState("");
  useEffect(() => {
    if (open) setTitle("");
  }, [open]);
  const raise = useMutation({
    mutationFn: (description: string) => openDispute(session!, { entryId: entry.id, folioId: entry.folio!.id, title: title.trim(), description }),
    onSuccess: () => {
      toast.success("The dispute is on record — the booking stays at Check-out until it is answered");
      onClose();
      refresh();
    },
    onError: (e) => toastRefusal(e, "The dispute could not be raised"),
  });
  if (!entry.folio) return null;
  return (
    <ReasonDialog
      open={open}
      onClose={onClose}
      title="Raise a dispute"
      lead="What the guest queried and what they say about it. An open dispute keeps the booking at Check-out, with no override; the FOM reviews it, the GM closes it."
      reasonLabel="The guest's words"
      placeholder="we were one cover, not two"
      confirmLabel="Raise the dispute"
      extraValid={!!title.trim()}
      busy={raise.isPending}
      onConfirm={(reason) => raise.mutate(reason)}
    >
      <div className="field">
        <label>What was queried</label>
        <input className="input" value={title} placeholder="dinner · 2 covers · 11 Sep" onChange={(e) => setTitle(e.target.value)} />
      </div>
    </ReasonDialog>
  );
}
