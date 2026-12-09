"use client";

/**
 * The booking workspace in the new frame (Surface Spec 03 and its 13–14 Sep amendment).
 *
 * header · rail | canvas | side panel · gate bar with one forward move.
 *
 * The canvas's tabs read left to right (2026-10-12, operator): This step › the step's own tabs
 * (Stay's Night audit, Rooms, …) › Other ways · Booking details › the booking's five tabs —
 * Charges & payments · Guest requests · Notes · Documents · History — the same on every step.
 * What those five hold was taken out of the steps, the side panel and the header, so nothing on
 * the booking shows twice.
 *
 * Every rule the old workspace enforced is kept: the readiness lists, the order of the moves, the
 * two commitment boundaries behind their dialogs, park and resume, the key checklist that survives
 * a refresh. The step canvases are the working tools the desk has always used, rendered inside
 * `.desk-root` and re-dressed by the bridge stylesheet; they are redesigned one by one.
 */

import { usePreferenceStandings } from "../steps/guest-preference";
import { useIdStanding } from "../steps/id-waiver";
import { useLiveBooking } from "@/hooks/use-live-booking";
import { getRoomRemovals } from "@/lib/api/leaving-early";
import { useConversation } from "@/hooks/use-conversation";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button, Chip, Dialog, EmptyState, Icon } from "@/design-system";
import { StandingChip, bookingHref } from "@/components/ds/ui";
import { FollowNotice, StayPicker, TripFollowPrompt, tripOf } from "@/components/ds/workspace/return-stay";
import { HeaderDeskTag } from "./header-desk-tag";
import { DeskTagText } from "@/components/ds/desk-tag";
import { useSession } from "@/hooks/use-session";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { useHotelClock } from "@/hooks/use-hotel-clock";
import { getPaymentStatus } from "@/lib/api/reservation-setup";
import { usePaymentStatus } from "@/hooks/use-payment-status";
import { useCheckInPayment } from "@/hooks/use-checkin-payment";
import { useBookingRooms } from "@/hooks/use-booking-rooms";
import { roomNumbersWord, roomsHeldWord, useApartmentOfRooms } from "@/components/ds/steps/s2-shared";
import { usePageTitle } from "@/hooks/use-page-title";
import { useDeskBookings, useRoomsList } from "@/hooks/use-desk-data";
import { getBillingSummary, getEntry, getEntryTimers, getEntryTrace, listEntryCommunications, parkEntry, progressStage, switchStay, unparkEntry, type TimerRecordSummary, replySettled, moveTripToNegotiation, moveTripToSetUp, reserveTrip } from "@/lib/api/entries";
import { closeEntryAtS9 } from "@/lib/api/post-stay";
import { useClosureReadiness } from "@/hooks/use-closure-readiness";
import { useRoomInspections } from "@/hooks/use-room-inspections";
import { useRoomsReleased } from "@/hooks/use-rooms-released";
import { useUnansweredDamage } from "@/components/ds/steps/damage-card";
import { activatePreArrival } from "@/lib/api/pre-arrival";
import { completeCheckInToS7 } from "@/lib/api/check-in";
import { listIdentityProofs } from "@/lib/api/identity-proofs";
import { ApiError } from "@/lib/api/client";
import { DESK_STEPS, guestName } from "@/lib/desk/model";
import {
  AlsoBar,
  FlowProgress,
  FlowTodo,
  OtherWaysSlot,
  StepFlow,
  UnsavedReport,
  anchorFor,
  numberFlow,
  revealCard,
  type FlowItem,
  type StepPane,
  type UnsavedSection,
} from "@/components/ds/steps/kit";
import { Help, QuietScreen } from "@/components/ds/help";
import { findParkTimer } from "@/lib/desk/timers";
import {
  canConfirm,
  canMoveToReserve,
  s3Readiness,
  blockTimeEnded,
  canProgressS1,
  canProgressS2,
  canProgressS5,
  canProgressS7,
  canProgressS8,
  confirmReadiness,
  currentStepOrder,
  deriveFinancials,
  maxReachableOrder,
  preconditionsFor,
  s1Readiness,
  s2Readiness,
  s5Readiness,
  s6Readiness,
  s7Readiness,
  s8Readiness,
  type Precondition,
} from "@/lib/desk/workspace";
import { arrivalNightRoomIds, heldRoomIds, roomsInUseFor } from "@/lib/desk/party-rooms";
import { channelWord, endingOf, factsFromEntry, rowNameOf, standingOf } from "@/lib/ds/status";
import { blockWindowWords, fmtDateTime, fmtDay, money, nightsOf, plural } from "@/lib/ds/format";
import { PHASES, BOUNDARY_STEPS, STEP_NAMES, STEP_NEEDS, stepNoOfStage, type StepNo } from "@/lib/ds/steps";
import { timerLabel } from "@/lib/ds/timers";
import { BackendRailSlotContext } from "@/components/desk/workspace/backend-inline";
import { ReEnterMenu } from "@/components/desk/workspace/re-enter-menu";
import type { EntryDetail } from "@/types/api";
import { CaseCards } from "@/components/ds/steps/case-cards";
import { ArrivalPickDialog } from "@/components/ds/steps/s4-arrival-pick";
import { ActiveRoomMoves } from "@/components/ds/rooms/room-move-dialog";
import { HistoryView } from "@/components/ds/workspace/history-view";
import { EventWorkspace } from "@/components/ds/workspace/event-workspace";
import { DetailsView } from "@/components/ds/workspace/details-view";
import { BOOKING_TABS, ChargesView, DocumentsView, NotesView, RequestsView, type BookingTab } from "@/components/ds/workspace/booking-tabs";
import { GuestsView, useGuestsRecorded } from "@/components/ds/workspace/guests-view";
import { listBookingNotes, listGuestRequests } from "@/lib/api/booking-notes";
import { useStayPrice } from "@/lib/ds/stay-price";
import { HeaderClock, SideTimer, StepDwell } from "@/components/ds/workspace/side-timer";
import { FoldingSide, useSideFolded } from "@/components/ds/workspace/side-panel";
import { S1Inquiry } from "@/components/ds/steps/s1-inquiry";
import { InquirySummaryDialog } from "@/components/ds/steps/s1-summary";
import { useTripAtInquiry } from "@/components/ds/steps/s1-trip-shared";
import { useStaysTogether } from "@/components/ds/steps/s2-together";
import { StepMoved, type StepMovedNote } from "@/components/ds/workspace/step-moved";
import { StayDates } from "@/components/ds/stay-dates";
import { S2Negotiation } from "@/components/ds/steps/s2-negotiation";
import { S3SetUp, ROOMS_LEAD } from "@/components/ds/steps/s3-setup";
import { RoomsTableCard } from "@/components/ds/steps/rooms-table";
import { S4Reserve } from "@/components/ds/steps/s4-reserve";
import { S5Arrival } from "@/components/ds/steps/s5-arrival";
import { S6CheckIn } from "@/components/ds/steps/s6-checkin";
import { S7Stay, S7_PANES } from "@/components/ds/steps/s7-stay";
import { keysDue, keysDueWords } from "@/components/ds/steps/s7-rooms";
import { S6_PANES } from "@/components/ds/steps/s6-checkin";
import { S8CheckOut, S8_PANES } from "@/components/ds/steps/s8-checkout";
import { S9Closed, S9_PANES, inspectionsOwedAtClosed } from "@/components/ds/steps/s9-closed";
import { Overlay, atLeast, useRefreshEntry, useStepPane } from "@/components/ds/steps/kit";
import { ChangeConfiguration } from "@/components/ds/steps/s2-configuration";
import { WaitingForYourAnswer } from "@/components/ds/workspace/waiting-for-you";
import { blockRoomsForReserve, declineEntry } from "@/lib/api/reservation-setup";
const atLeastFom = (level?: string | null) => atLeast(level, "L2");

// The step tools re-render only when their own props change (the parent lifts several UI flags).

const NOOP = () => {};

type View = "step" | "other" | "details" | "guests" | BookingTab;
/** A tab of the booking file: Booking, the five booking tabs, and Guests at Arrival and Check-in (2026-11-24). */
type FileTabKey = "details" | "guests" | BookingTab;

/**
 * A section's changes not saved, as an open item of the checklist (2026-10-27) — only for a section
 * that would otherwise read as done on what is saved: a section still being filled in for the first
 * time is open already, and saying it twice would count it twice.
 */
function withUnsaved(base: Precondition[], unsaved: UnsavedSection[]): Precondition[] {
  const extra = unsaved
    .filter((u) => {
      const own = base.filter((p) => p.card === u.card);
      return own.length > 0 && own.every((p) => p.met);
    })
    .map((u) => ({ label: u.label, met: false, card: u.card, unsaved: true }));
  return [...base, ...extra];
}

/** Inquiry's four sections, by the cards the readiness list names (four since 2026-11-05). */
const INQUIRY_SECTIONS: Record<string, string> = {
  caller: "The caller",
  stay: "The stay",
  house: "The house",
  wrap: "Wrap up",
};

/** Negotiation's two sections (2026-10-27): the table, whose Save prices it, then the quotation. */
const NEGOTIATION_SECTIONS: Record<string, string> = {
  table: "Who sleeps where",
  quotation: "The quotation",
};
/**
 * Set up's sections (2026-10-28, operator: "now lets do the same for stage 3"), in the order the
 * backend takes them: who pays, the bill, the money, then the rooms held.
 */
const SETUP_SECTIONS: Record<string, string> = {
  "billing-model": "Who pays",
  proforma: "The proforma",
  money: "The payment plan",
  hold: "Block the Entry",
};
/**
 * Reserve's sections (2026-10-29): before the click, the facts on record that Reserve signs — the
 * Reserve page's own button is the one that reserves (restored the same day, operator: "the Reserve
 * button in stage 4 is the real button that moves a booking from Set up to stage 4"); after it,
 * the confirmation voucher, sent or not, and its answer when it went out.
 */
const RESERVE_SECTIONS: Record<string, string> = {
  facts: "Before you reserve",
  voucher: "The confirmation voucher",
};
/** Arrival's five sections (2026-10-29), in the order the desk works them; the handoff records itself once the first three are done. */
const ARRIVAL_SECTIONS: Record<string, string> = {
  rooms: "The rooms",
  advance: "The advance · in Payments",
  handoff: "The front-desk handoff",
  present: "The guest is here",
};
/**
 * Check-in's sections (2026-10-29, operator: "now make the same UI change for stage 6"), in the order
 * the desk works them; the VIP notice is a section only on a VIP's booking.
 */
const CHECKIN_SECTIONS: Record<string, string> = {
  identity: "The guests' documents",
  registration: "Registration",
  advance: "The advance",
  vip: "VIP arrival",
  rooms: "The rooms and keys",
};
/**
 * Stay's sections (2026-10-29, operator: "also stage 7") — the day's work. They are numbered but
 * never fold: a stay is worked on every day, in whatever order the day takes.
 */
// The night audit, disputes, faults and the guest table open from the step line since 2026-10-29;
// their lines are read with the bill and the departments.
const STAY_SECTIONS: Record<string, string> = {
  folio: "The bill",
  departments: "The departments",
};
/**
 * Check-out's sections (2026-10-30, operator: "make the new ui changes for stage 8 and 9"), in the
 * order the desk works them: the keys back and every room inspected — a damage found is answered
 * before the bill is settled — then the bill, then the departure handed over. The damage is a
 * section only when an inspection found some.
 */
const CHECKOUT_SECTIONS: Record<string, string> = {
  // The keys, then the rooms — the rooms wait for the keys (2026-10-30, operator).
  keys: "The keys",
  rooms: "The rooms",
  damage: "Damage found",
  settle: "Settling the bill",
  handoff: "The departure handoff",
};
/**
 * Closed's sections (2026-10-30), from the backend's own close checks: the money after the stay,
 * a room whose inspection was put off at check-out, the damage still to charge or waive, and the
 * after-stay handoff — each a section only when the booking has it.
 */
const CLOSED_SECTIONS: Record<string, string> = {
  money: "The money after the stay",
  inspections: "The inspections",
  damage: "Damage found",
};
/** Which section each of the backend's close checks belongs to; the rest are listed apart. */
const CLOSED_CHECK_CARD: Record<string, string> = {
  INVOICES: "money",
  PAYMENTS: "money",
  BILL: "money",
  NO_SHOW: "money",
  FOLIO: "money",
  INSPECTION: "inspections",
  DAMAGE: "damage",
  // The after-stay handoff closes itself once the bill comes to zero (2026-11-10): what is left to do
  // is the money's, so its line sits with the money section, where the payment and write-off are.
  H5: "money",
};
/** The steps drawn in the stage-template layout, with their sections (every step since 2026-10-30). */
const STEP_SECTIONS: Partial<Record<number, Record<string, string>>> = {
  1: INQUIRY_SECTIONS,
  2: NEGOTIATION_SECTIONS,
  3: SETUP_SECTIONS,
  4: RESERVE_SECTIONS,
  5: ARRIVAL_SECTIONS,
  6: CHECKIN_SECTIONS,
  7: STAY_SECTIONS,
  8: CHECKOUT_SECTIONS,
  9: CLOSED_SECTIONS,
};
const isTopLayoutStep = (n: number) => !!STEP_SECTIONS[n];
/**
 * Sections made from another one (2026-10-27): the rooms are chosen for the stay, the quotation is the
 * table priced. While the one it is made from has changes not saved, it does not read as done.
 */
const STEP_DERIVED: Partial<Record<number, Record<string, string>>> = { 1: { house: "stay" }, 2: { quotation: "table" } };

/** The booking file's tabs on the right in the stage-template layout — Booking first. */
// The Stage 1 header's Re-enter and Under the hood buttons, hidden for now (2026-10-27).
const HEAD_TOOLS = false;
const FILE_TABS: ReadonlyArray<readonly [FileTabKey, string]> = [["details", "Booking"], ...BOOKING_TABS];
/**
 * From Arrival on the file has a Guests tab, between Papers and History (2026-11-24, operator: "in stage 5
 * and stage 6 … in the right panel can you add another tab where … the user can see those guest infos";
 * then "to be … between papers and history", and for a booking already in house or later).
 */
const FILE_TABS_WITH_GUESTS: ReadonlyArray<readonly [FileTabKey, string]> = [
  ["details", "Booking"],
  ...BOOKING_TABS.filter(([k]) => k !== "history"),
  ["guests", "Guests"],
  ...BOOKING_TABS.filter(([k]) => k === "history"),
];
// What each tab reads as when the file is narrow (2026-10-27, operator: on a smaller screen the
// tabs ran onto two rows). The full name stays on hover.
const FILE_TAB_SHORT: Record<FileTabKey, string> = {
  details: "Booking",
  guests: "Guests",
  money: "Charges",
  requests: "Requests",
  notes: "Notes",
  docs: "Papers",
  history: "History",
};


/* ------------------------------------------------------------------ */

/**
 * The way back to the step's own page while the booking is being changed on it (2026-10-29,
 * operator: "this needs to be a little more prominent and a back arrow needs to be there"). The
 * step's move waits until the desk is back.
 */
function BackToStep({ name, doing, onBack }: { name: string; doing: string; onBack: () => void }) {
  return (
    <div className="backto changing">
      <Button kind="secondary" onClick={onBack}>
        <span className="back-arrow" aria-hidden>
          ←
        </span>{" "}
        Back to {name}
      </Button>
      <span className="backto-note">
        <b>{doing}</b>
      </span>
    </div>
  );
}

/** A move said on the page of the stay the desk goes on to, rather than the one it left. */
const movedNoteFor = new Map<string, StepMovedNote>();

export function DsWorkspace({ entryId }: { entryId: string }) {
  const { session, isLoading: sessionLoading } = useSession();
  const router = useRouter();
  const pathname = usePathname() ?? "";
  const params = useSearchParams();
  const queryClient = useQueryClient();
  // What changes on this booking elsewhere — an answer on a phone, another screen — shows by itself (2026-12-01).
  useLiveBooking(entryId);
  const refreshEntry = useRefreshEntry(entryId);
  const hotelToday = useHotelDay()?.today ?? null;
  const clock = useHotelClock(30_000);
  const [sideFolded, setSideFolded] = useSideFolded();

  const entryQuery = useQuery({
    queryKey: ["entry", entryId],
    queryFn: () => getEntry(session!, entryId),
    enabled: !!session && !sessionLoading,
    // A booking is often worked from two screens: re-read it on return and every half minute, so a
    // change made on the other screen (a room move, a new quotation) shows here too (2026-10-13).
    refetchOnWindowFocus: true,
    refetchInterval: 30_000,
  });
  const entry = entryQuery.data ?? null;
  // A trip at Inquiry: its other stays are worked on this page and move with it (2026-11-07).
  const tripAtInquiry = useTripAtInquiry(entry);
  const together = useStaysTogether(entry);
  const reservingTogether = together.active && entry?.currentStage === "S3";
  // Another screen moved this booking on (client.ts raises the event on a stale refusal): re-read it.
  useEffect(() => {
    const onStale = () => refreshEntry();
    window.addEventListener("desk:stale-booking", onStale);
    return () => window.removeEventListener("desk:stale-booking", onStale);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entryId]);

  // The list row carries what the entry payload does not: the custodian's name, the booker's name.
  const listRow = useDeskBookings().data?.items.find((r) => r.id === entryId) ?? null;
  // The room registry, to name the rooms a booking holds before Arrival assigns them.
  const roomList = useRoomsList().data?.items;
  // An apartment booking's rooms are its apartment (2026-11-27).
  const aptOf = useApartmentOfRooms(entry);
  // A room the system chose and may still move reads "Deluxe Double · room 1" until Arrival.
  const bookingRoomNames = useBookingRooms(entry);

  // Viewing the stays together at Set up, the other stays' money and answers hold the move too (2026-11-09).
  const setUpOthers = reservingTogether ? together.others : [];
  const otherPayReads = useQueries({
    queries: setUpOthers.map((o) => ({ queryKey: ["payment-status", o.id], queryFn: () => getPaymentStatus(session!, o.id), enabled: !!session && !!o.folio, retry: false })),
  });
  const otherCommReads = useQueries({
    queries: setUpOthers.map((o) => ({ queryKey: ["entry-communications", o.id], queryFn: () => listEntryCommunications(session!, o.id), enabled: !!session })),
  });
  const paymentStatusQuery = usePaymentStatus(entryId, { enabled: !!entry?.folio });
  const paymentSatisfied = paymentStatusQuery.data?.satisfied;
  const totalReceived = paymentStatusQuery.data?.totalReceived ?? null;
  const requiredAmount = paymentStatusQuery.data?.requiredAmount ?? null;
  const earlierAdvanceAsked = !!paymentStatusQuery.data?.earlierAdvance?.asked;

  const billingQuery = useQuery({
    queryKey: ["billing-summary", entryId, entry?.updatedAt ?? ""],
    queryFn: () => getBillingSummary(session!, entryId),
    enabled: !!session && !sessionLoading && !!entry,
    refetchInterval: 30_000,
  });
  const billing = billingQuery.data ?? null;
  // The price as it stands — the Negotiation table or the Inquiry picks while nothing is saved, so
  // the header and Charges & payments show what is chosen and follow every change (2026-10-12).
  const stayPrice = useStayPrice(entry, billing);

  const commsQuery = useQuery({
    queryKey: ["entry-communications", entryId],
    queryFn: () => listEntryCommunications(session!, entryId),
    enabled: !!session && !sessionLoading,
  });
  const communications = commsQuery.data?.items ?? null;

  const identityProofsQuery = useQuery({
    queryKey: ["identity-proofs", entryId],
    queryFn: () => listIdentityProofs(session!, entryId),
    enabled: !!session && !sessionLoading && entry?.currentStage === "S6",
  });
  const guestDetailsCoverage = identityProofsQuery.data?.coverage ?? null;
  // Verified at THIS stay — the check-in gate's own reading (2026-09-18).
  const stayIdentityVerified = !!identityProofsQuery.data?.verification;
  // Rows whose date of birth puts the guest in another price band (2026-11-25): check-in waits for
  // them, or for the FOM's words — the server's own check (`ageCheck.blocks`).
  const ageMismatchRows = (identityProofsQuery.data?.items ?? [])
    .filter((i) => i.entryId === entry?.id && !i.hasFile && i.ageCheck?.blocks && i.subjectKey)
    .map((i) => {
      const k = i.subjectKey!;
      const slot = /^K(\d+)$/.exec(k) ? `Child ${Number(k.slice(1)) + 1}` : /^A(\d+)$/.exec(k) ? `Adult ${Number(k.slice(1)) + 1}` : k;
      return i.subjectLabel?.trim() && !/^(Adult|Child|Guest) \d+/.test(i.subjectLabel.trim()) ? `${i.subjectLabel.trim()} on ${slot}` : slot;
    });
  const ageMismatches = ageMismatchRows.length ? { rows: ageMismatchRows, fomMay: atLeastFom(session?.actorLevel) } : null;
  const [ageMismatchNote, setAgeMismatchNote] = useState("");
  // The rest of the bill promised at check-in (2026-10-29) — the gate's own reading.
  const checkInBalance = useCheckInPayment(entryId, entry?.updatedAt, { enabled: entry?.currentStage === "S6" && !!entry?.folio }).data ?? null;

  // The five tabs say how much is in them (the mockup's counts): open requests, notes and open
  // to-dos — a to-do past its time in red.
  const requestsQuery = useQuery({
    queryKey: ["guest-requests", entryId],
    queryFn: () => listGuestRequests(session!, entryId),
    enabled: !!session && !sessionLoading,
  });
  const notesQuery = useQuery({
    queryKey: ["booking-notes", entryId],
    queryFn: () => listBookingNotes(session!, entryId),
    enabled: !!session && !sessionLoading,
    refetchInterval: 60_000,
  });
  // Replies by email nobody has read yet put a "new" on the Papers tab (2026-11-12).
  const conversation = useConversation(entryId);

  const timersQuery = useQuery({
    queryKey: ["entry-timers", entryId],
    queryFn: () => getEntryTimers(session!, entryId),
    enabled: !!session && !sessionLoading,
    refetchInterval: 30_000,
  });
  const traceQuery = useQuery({
    queryKey: ["entry-trace", entryId, entry?.updatedAt ?? ""],
    queryFn: () => getEntryTrace(session!, entryId, 100),
    enabled: !!session && !sessionLoading && !!entry,
  });

  // The seal's own checks, from the backend (2026-09-18) — the desk's copy had drifted from them.
  const closureQuery = useClosureReadiness(entryId, entry?.currentStage === "S9" && entry?.status !== "CLOSED");
  const closure = closureQuery.data ?? null;
  // Each room's inspection at Check-out (2026-10-26 — one inspection per room).
  const inspections = useRoomInspections(entry, entry?.currentStage === "S8").data ?? null;
  const damage = useUnansweredDamage(entry, entry?.currentStage === "S8");
  // Has the guest left every room — the booking's own record, the rule the move to Closed uses (2026-11-24).
  const roomsReleased = useRoomsReleased(entry, entry?.currentStage === "S8").data ?? null;

  const parked = entry?.status === "PARKED";
  const parkTimer = findParkTimer(timersQuery.data?.items);

  // The step being looked at lives in the address (?step=N), so a link can open a booking at the
  // step that needs attention and Back returns to it.
  const stepParam = Number(params.get("step"));
  const viewParam = params.get("view");
  const VIEWS: readonly View[] = ["other", "details", "guests", "money", "requests", "notes", "docs", "history"];
  const view: View = VIEWS.includes(viewParam as View) ? (viewParam as View) : "step";
  // History opens on a lens when another tab sends the desk there (Charges & payments → its log).
  const lensParam = params.get("lens");
  const [selected, setSelectedState] = useState<number | null>(stepParam >= 1 && stepParam <= 9 ? stepParam : null);
  const setView = (v: View, step?: number, lens?: string) => {
    const p = new URLSearchParams(params.toString());
    if (v === "step") p.delete("view");
    else p.set("view", v);
    if (lens) p.set("lens", lens);
    else p.delete("lens");
    if (step) p.set("step", String(step));
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
  // A step's own pane — Stay's Night audit, Room change, … (2026-09-25). Null is This step.
  const paneParam = params.get("pane");
  const stepPane = useStepPane();
  const openChangeStay = useCallback(() => stepPane.open("change"), [stepPane]);
  const setPane = (key: string | null) => {
    const p = new URLSearchParams(params.toString());
    p.delete("view");
    if (key) p.set("pane", key);
    else p.delete("pane");
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
  const setSelected = (n: number) => {
    setSelectedState(n);
    const p = new URLSearchParams(params.toString());
    p.set("step", String(n));
    p.delete("view");
    // A pane or a way belongs to the step it was opened on (2026-10-28).
    p.delete("pane");
    p.delete("way");
    p.delete("also");
    router.replace(`${pathname}?${p.toString()}`, { scroll: false });
  };
  // The step tools call setSelected with a plain number; keep the reference stable for memo.
  const setSelectedRef = useRef(setSelected);
  setSelectedRef.current = setSelected;
  const stableSetSelected = useMemo(() => (n: number) => setSelectedRef.current(n), []);
  // The latest goToCard, for Waiting for your answer: it moves to a step, then to a card on it.
  const goToCardRef = useRef<(card?: string) => void>(() => undefined);

  const currentOrder = entry ? currentStepOrder(entry) : 1;
  const readyToConfirm = entry ? canConfirm(entry, { paymentSatisfied, totalReceived, requiredAmount, communications, earlierAdvanceAsked }) : false;
  // A finished Set up opens the Reserve page, where the booking is reserved (2026-10-29).
  const readyToMoveOn = entry ? canMoveToReserve(entry, { paymentSatisfied, totalReceived, requiredAmount, communications, earlierAdvanceAsked }) : false;
  // Set up's reads still on their way decide nothing: the Reserve page held in the address must not
  // drop to Set up for a moment on arrival (2026-11-09).
  const setUpReadsKnown = !entry?.folio || (!paymentStatusQuery.isLoading && !commsQuery.isLoading);
  const maxReach = !entry ? 1 : entry.currentStage === "S3" && setUpReadsKnown && !readyToMoveOn ? Math.min(maxReachableOrder(entry), 3) : maxReachableOrder(entry);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [checkInOpen, setCheckInOpen] = useState(false);
  const [closeOpen, setCloseOpen] = useState(false);
  const [guestPresent, setGuestPresent] = useState(false);
  // The registration tick survives a refresh until check-in records it, like the key checklist
  // (2026-09-18) — a reload mid check-in used to clear it silently and lock "Check in" again.
  const registrationStoreKey = `desk:registration:${entryId}`;
  const [registrationConfirmed, setRegistrationConfirmedState] = useState(false);
  useEffect(() => {
    try {
      setRegistrationConfirmedState(localStorage.getItem(registrationStoreKey) === "1");
    } catch {
      /* non-fatal */
    }
  }, [registrationStoreKey]);
  const setRegistrationConfirmed = useMemo(
    () => (v: boolean) => {
      setRegistrationConfirmedState(v);
      try {
        if (v) localStorage.setItem(registrationStoreKey, "1");
        else localStorage.removeItem(registrationStoreKey);
      } catch {
        /* non-fatal */
      }
    },
    [registrationStoreKey],
  );
  const [nightAuditOk, setNightAuditOk] = useState(false);
  const [parkOpen, setParkOpen] = useState(false);
  const [parkReason, setParkReason] = useState("");
  const [parkExitFlow, setParkExitFlow] = useState(false);
  const [exitLeaving, setExitLeaving] = useState<"park" | "plain" | null>(null);
  const pendingExitRef = useRef<string | null>(null);
  // The booking header stays put under the topbar (2026-09-29, operator: "so they know which
  // guest they are working on"). The sticky columns and the sticky house card sit below it, so
  // its height — the facts line wraps — is measured onto the workspace as `--ws-head-h` and the
  // stylesheet offsets them by it. A callback ref, since the header mounts after the loading state.
  const headObserver = useRef<ResizeObserver | null>(null);
  const headRef = useCallback((head: HTMLDivElement | null) => {
    headObserver.current?.disconnect();
    headObserver.current = null;
    if (!head) return;
    const ws = head.closest<HTMLElement>(".ws");
    if (!ws) return;
    const apply = () => ws.style.setProperty("--ws-head-h", `${head.offsetHeight}px`);
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(apply);
    ro.observe(head);
    headObserver.current = ro;
  }, []);
  const [railSlot, setRailSlot] = useState<HTMLElement | null>(null);
  // Where the step's "other ways" render — the tab beside This step (2026-09-25).
  const [otherSlot, setOtherSlot] = useState<HTMLElement | null>(null);
  // Where the stage layout's other ways render as buttons: the step line's right-hand end, beside
  // Change booking (2026-10-28, operator: "bring Park and Cancel booking here, then we eliminate the
  // bottom bar completely"). The form a way opens is a pop-up in the middle of the screen.
  const [alsoButtons, setAlsoButtons] = useState<HTMLElement | null>(null);
  // The right-hand end of the step's line — where the step's "Change booking" sits (2026-10-27).
  const [stageActs, setStageActs] = useState<HTMLElement | null>(null);

  /* ---- the per-room key checklist (survives a refresh until check-in stamps it) ---- */
  // A guest's request left for Arrival holds the move to Check-in until it is said done (2026-12-01).
  const [prefAtArrival] = usePreferenceStandings(entry ? [entry] : [], entry?.currentStage === "S5");
  // The guests' IDs (2026-12-01): an approved check-in without them stands for the ID lines at
  // Check-in; checked in without them, Check-out waits for them or the GM's word.
  const idStanding = useIdStanding(entry ?? null, entry?.currentStage === "S6" || entry?.currentStage === "S8").data ?? null;
  const idWaived = !!idStanding?.checkIn.approved;
  const idsAtCheckout = idStanding?.checkedInWithout ? { met: idStanding.checkOutMet } : null;
  // A room removal waiting for an answer holds the move to Check-out (2026-12-01); the same read as
  // the Stay page's ask.
  const removalsQ = useQuery({
    queryKey: ["room-removals", entry?.id ?? ""],
    queryFn: () => getRoomRemovals(session!, entry!.id),
    enabled: !!session && entry?.currentStage === "S7",
    staleTime: 0,
  });
  const removalWaiting = removalsQ.data?.waiting?.roomNumbers ?? null;
  const prefArrivalOpen = prefAtArrival?.data?.arrivalOpen === true;
  const [reserveExtras, setReserveExtras] = useState<string[]>([]);

  const reportReserveExtras = useMemo(
    () => (items: string[]) => setReserveExtras((prev) => (prev.join("|") === items.join("|") ? prev : items)),
    [],
  );
  /** Inquiry's sections with changes on screen not saved yet (2026-10-27) — see `useFlowUnsaved`. */
  const [unsavedSections, setUnsavedSections] = useState<UnsavedSection[]>([]);
  const reportUnsaved = useMemo(
    () => (items: UnsavedSection[]) =>
      setUnsavedSections((prev) => (JSON.stringify(prev) === JSON.stringify(items) ? prev : items)),
    [],
  );
  /** Negotiation's own open items — the table's changes not priced yet (2026-10-19). */
  const [negotiationExtras, setNegotiationExtras] = useState<string[]>([]);
  const reportNegotiationExtras = useMemo(
    () => (items: string[]) => setNegotiationExtras((prev) => (prev.join("|") === items.join("|") ? prev : items)),
    [],
  );
  const [issuedKeyRooms, setIssuedKeyRooms] = useState<Record<string, boolean>>({});
  const toggleKeyRoom = useMemo(() => (roomId: string) => setIssuedKeyRooms((prev) => ({ ...prev, [roomId]: !prev[roomId] })), []);
  const setKeyRooms = useMemo(
    () => (roomIds: string[], issued: boolean) =>
      setIssuedKeyRooms((prev) => {
        const next = { ...prev };
        for (const id of roomIds) next[id] = issued;
        return next;
      }),
    [],
  );
  const keyStoreKey = `desk:keys-issued:${entryId}`;
  const keyHydratedRef = useRef(false);
  useEffect(() => {
    keyHydratedRef.current = false;
  }, [keyStoreKey]);
  useEffect(() => {
    if (!entry || keyHydratedRef.current) return;
    keyHydratedRef.current = true;
    const planRooms = new Set((entry.roomAssignments ?? []).map((a) => a.roomId));
    const stored: Record<string, boolean> = {};
    try {
      const raw = localStorage.getItem(keyStoreKey);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (parsed && typeof parsed === "object") {
        for (const [roomId, issued] of Object.entries(parsed as Record<string, unknown>)) {
          if (issued === true && planRooms.has(roomId)) stored[roomId] = true;
        }
      }
    } catch {
      /* the marks just won't survive navigation */
    }
    for (const a of entry.roomAssignments ?? []) {
      if (a.keyIssuedAt && !a.keyReturnedAt) stored[a.roomId] = true;
    }
    setIssuedKeyRooms((prev) => ({ ...stored, ...prev }));
  }, [entry, keyStoreKey]);
  useEffect(() => {
    if (!keyHydratedRef.current) return;
    try {
      const marked = Object.keys(issuedKeyRooms).filter((id) => issuedKeyRooms[id]);
      if (marked.length) localStorage.setItem(keyStoreKey, JSON.stringify(Object.fromEntries(marked.map((id) => [id, true]))));
      else localStorage.removeItem(keyStoreKey);
    } catch {
      /* non-fatal */
    }
  }, [keyStoreKey, issuedKeyRooms]);

  /* ---- the moves ---- */
  // A move starts and stops clocks, opens handoffs and sends papers, so everything the steps
  // read is refreshed — the side timers kept showing the last step's clocks (e.g. "Arrival window
  // opens · overdue" after Arrival had opened) until their 30-second poll.
  const afterMove = (updated: EntryDetail) => {
    queryClient.setQueryData(["entry", updated.id], updated);
    refreshEntry([["expected-arrival", updated.id], ["competing-claims", updated.id], ["identity-proofs", updated.id]]);
  };
  const fail = (fallback: string) => (e: unknown) => toast.error(e instanceof ApiError ? e.message : fallback);

  const confirmMutation = useMutation({
    // Viewing the stays together, Reserve reserves them all, each through its own checks (2026-11-09).
    mutationFn: async () => {
      if (reservingTogether) {
        const r = await reserveTrip(session!, entry!.id, entry!.version);
        return { updated: await getEntry(session!, entry!.id), notMoved: r.notMoved, moved: r.moved };
      }
      const updated = await progressStage(session!, entry!.id, { targetStage: "S4", version: entry!.version });
      return { updated, notMoved: [] as Array<{ entryId: string; message: string }>, moved: [entry!.id] };
    },
    onSuccess: ({ updated, notMoved, moved: reserved }) => {
      afterMove(updated);
      setConfirmOpen(false);
      setSelected(4);
      refreshEntry(reserved.filter((id) => id !== updated.id).map((id) => ["entry", id]));
      for (const n of notMoved) toast.warning(`Stay ${together.stayNoOf(n.entryId)} was not reserved — ${n.message}`);
      // Said in the middle of the screen, as the other moves are (2026-10-29).
      const g = updated.guestProfile ?? updated.inquiry?.guestProfile ?? null;
      setMoved({
        title: reserved.length > 1 ? `${plural(reserved.length, "stay")} reserved` : "The booking is reserved",
        from: "Set up",
        to: "Reserve",
        who: [[g?.title, g?.firstName, g?.lastName].filter(Boolean).join(" ") || null, updated.id].filter(Boolean).join(" · "),
        next: (commsQuery.data?.repliesOff ?? []).includes("CONFIRMATION_VOUCHER")
          ? "Next: send the confirmation voucher or not, then Move to Arrival."
          : "Next: send the confirmation voucher or not — if it goes out, record the guest's answer — then Move to Arrival.",
      });
    },
    // A refusal closes the dialog (2026-09-18): it stayed open over the page, hiding the very
    // control the refusal points to (Acknowledge an overlap…, the missing line to fix).
    onError: (e) => {
      setConfirmOpen(false);
      fail("Reserving failed")(e);
    },
  });
  /**
   * Move to Reserve blocks the rooms and says so in the middle of the screen, until it is read
   * (2026-11-05, operator: "it should also prominently inform the user that the rooms are blocked for
   * 1hr ... and to reserve the rooms before the time frame ends"). The time is the server's: the
   * admin console's, or the one set for this booking. A refusal leaves the desk at Set up.
   */
  const blockMutation = useMutation({
    mutationFn: async () => {
      const out = await blockRoomsForReserve(session!, entry!.id);
      // Viewing the stays together, the other stays' rooms are blocked with it (2026-11-09).
      if (reservingTogether) {
        for (const o of together.others) {
          await blockRoomsForReserve(session!, o.id).catch((e) =>
            toast.warning(`Stay ${together.stayNoOf(o.id)}'s rooms were not blocked — ${e instanceof ApiError ? e.message : "it could not be done"}`),
          );
        }
      }
      return out;
    },
    onSuccess: async (out) => {
      await queryClient.invalidateQueries({ queryKey: ["entry", entry!.id] });
      for (const o of together.others) void queryClient.invalidateQueries({ queryKey: ["entry", o.id] });
      refreshEntry();
      setSelected(4);
      const g = entry!.guestProfile ?? entry!.inquiry?.guestProfile ?? null;
      const until = fmtDateTime(out.expiresAt, clock.tz);
      const subject = reservingTogether ? `The rooms of ${together.label.toLowerCase()} are blocked` : out.roomCount === 1 ? "The room is blocked" : "The rooms are blocked";
      setMoved({
        title: out.placed && out.source === "HOUSE" ? `${subject} for ${blockWindowWords(out.houseWindowMinutes)}` : `${subject} until ${until}`,
        who: [out.placed && out.source === "HOUSE" ? `Until ${until}` : null, [g?.title, g?.firstName, g?.lastName].filter(Boolean).join(" ") || null, entry!.id].filter(Boolean).join(" · "),
        next: "Reserve the booking before then. If the time ends first, the FOM and GM are told and they decide.",
        sticky: true,
      });
    },
    onError: fail("The rooms could not be blocked"),
  });
  const closeMutation = useMutation({
    mutationFn: () => closeEntryAtS9(session!, entry!.id),
    onSuccess: (updated) => {
      afterMove(updated);
      setCloseOpen(false);
    },
    onError: fail("Closing failed"),
  });
  /** The look back before Negotiation (2026-10-22): Continue opens it, its Confirm moves the booking. */
  const [summaryOpen, setSummaryOpen] = useState(false);
  /** A move said in the middle of the screen (2026-10-27) — the Inquiry's move to Negotiation. */
  const [moved, setMoved] = useState<StepMovedNote | null>(null);
  useEffect(() => {
    const note = movedNoteFor.get(entryId);
    if (!note) return;
    movedNoteFor.delete(entryId);
    setMoved(note);
  }, [entryId]);
  const closeMoved = useCallback(() => setMoved(null), []);
  const advanceMutation = useMutation({
    mutationFn: (vars: { targetStage: string; guestPhysicallyPresent?: boolean; announce?: boolean }) =>
      progressStage(session!, entry!.id, { targetStage: vars.targetStage, version: entry!.version, guestPhysicallyPresent: vars.guestPhysicallyPresent }),
    onSuccess: (updated, vars) => {
      afterMove(updated);
      const n = currentStepOrder(updated);
      setSelected(n);
      // A move announced in the middle of the screen needs no toast as well.
      if (!vars.announce) toast.success(`Moved to ${STEP_NAMES[n - 1]}.`);
    },
    onError: fail("Couldn't move forward"),
  });
  /** Every stay of a trip at Inquiry to Negotiation, this one first (2026-11-07). */
  const tripMoveMutation = useMutation({
    mutationFn: () => moveTripToNegotiation(session!, entry!.id, entry!.version),
    onSuccess: (r) => {
      for (const id of r.moved) void queryClient.invalidateQueries({ queryKey: ["entry", id] });
      refreshEntry();
      if (r.notMoved.length) {
        toast.warning(`${plural(r.notMoved.length, "stay")} did not move`, {
          description: r.notMoved.map((x) => `${x.entryId}: ${x.message}`).join(" · "),
          duration: 15000,
        });
      }
    },
    onError: fail("Couldn't move forward"),
  });
  /** The stays worked in one table, on to Set up together, this one first (2026-11-09). */
  const tripSetUpMutation = useMutation({
    mutationFn: () => moveTripToSetUp(session!, entry!.id, entry!.version),
    onSuccess: (r) => {
      for (const id of r.moved) void queryClient.invalidateQueries({ queryKey: ["entry", id] });
      refreshEntry();
      if (r.notMoved.length) {
        toast.warning(`${plural(r.notMoved.length, "stay")} did not move`, {
          description: r.notMoved.map((x) => `${x.entryId}: ${x.message}`).join(" · "),
          duration: 15000,
        });
      }
    },
    onError: fail("Couldn't move forward"),
  });
  const activateMutation = useMutation({
    mutationFn: () => activatePreArrival(session!, entry!.id),
    onSuccess: (updated) => {
      afterMove(updated);
      setSelected(5);
      const g = updated.guestProfile ?? updated.inquiry?.guestProfile ?? null;
      setMoved({
        title: "Reserve is done",
        from: "Reserve",
        to: "Arrival",
        who: [[g?.title, g?.firstName, g?.lastName].filter(Boolean).join(" ") || null, updated.id].filter(Boolean).join(" · "),
        next: "Next: the rooms, the pre-arrival tasks and the advance — then the guest is checked in.",
      });
    },
    onError: fail("Couldn't open Arrival yet"),
  });
  // Viewing the stays together, the desk picks which go on to Arrival (2026-11-09). Each goes through
  // its own route and checks; a stay refused is named and stays at Reserve. The open stay goes last,
  // since its page changes when it moves.
  const [arrivalPickOpen, setArrivalPickOpen] = useState(false);
  const movingToArrivalTogether = together.active && entry?.currentStage === "S4";
  const arrivalTripMutation = useMutation({
    mutationFn: async (ids: string[]) => {
      const moved: string[] = [];
      const notMoved: Array<{ entryId: string; message: string }> = [];
      let updated: EntryDetail | null = null;
      for (const id of [...ids].sort((a, b) => Number(a === entry!.id) - Number(b === entry!.id))) {
        try {
          const out = await activatePreArrival(session!, id);
          moved.push(id);
          if (id === entry!.id) updated = out;
        } catch (e) {
          notMoved.push({ entryId: id, message: e instanceof ApiError ? e.message : "It could not be moved." });
        }
      }
      return { moved, notMoved, updated };
    },
    onSuccess: ({ moved, notMoved, updated }, ids) => {
      const stayWord = (id: string) => `Stay ${together.stayNoOf(id)}`;
      for (const n of notMoved) toast.warning(`${stayWord(n.entryId)} stayed at Reserve — ${n.message}`);
      if (!moved.length) return;
      setArrivalPickOpen(false);
      refreshEntry([["trip-together"], ...moved.filter((id) => id !== entry!.id).map((id) => ["entry", id])]);
      // The desk goes on with the stay it picked first (2026-11-09, operator: "it should let the user
      // go with the flow and open the one that was selected first"), whichever stay was open.
      const lead = ids.find((id) => moved.includes(id))!;
      const leadEntry = lead === entry!.id ? (updated ?? entry!) : (together.others.find((o) => o.id === lead) ?? entry!);
      const g = leadEntry.guestProfile ?? leadEntry.inquiry?.guestProfile ?? null;
      const left = together.stayIds.filter((id) => !moved.includes(id));
      const note: StepMovedNote = {
        title: moved.length > 1 ? `${plural(moved.length, "stay")} moved to Arrival` : "Reserve is done",
        from: "Reserve",
        to: "Arrival",
        who: [[g?.title, g?.firstName, g?.lastName].filter(Boolean).join(" ") || null, lead].filter(Boolean).join(" · "),
        next: left.length
          ? `${left.map(stayWord).join(" and ")} carries on at Reserve. From here each stay has its own page.`
          : "From here each stay has its own page. Next: the rooms and the advance — then the guest is checked in.",
      };
      if (updated) afterMove(updated);
      if (lead === entry!.id) {
        setSelected(5);
        setMoved(note);
        return;
      }
      // Another stay's page is a new page: it says the move when it opens.
      movedNoteFor.set(lead, note);
      router.push(bookingHref(lead, 5));
    },
    onError: fail("Couldn't open Arrival yet"),
  });
  const checkInMutation = useMutation({
    mutationFn: () => {
      const dayOne = arrivalNightRoomIds(entry!);
      const issued = Array.from(new Set((entry!.roomAssignments ?? []).map((a) => a.roomId))).filter((id) => dayOne.has(id) && issuedKeyRooms[id]);
      return completeCheckInToS7(session!, entry!.id, entry!.version, {
        keyCount: Math.max(1, issued.length),
        registrationConfirmed: true,
        issuedKeyRoomIds: issued,
        ageMismatchNote: ageMismatches ? ageMismatchNote.trim() || undefined : undefined,
      });
    },
    onSuccess: (updated) => {
      afterMove(updated);
      setCheckInOpen(false);
      setSelected(7);
      try {
        localStorage.removeItem(keyStoreKey);
        localStorage.removeItem(registrationStoreKey);
      } catch {
        /* non-fatal */
      }
      // Said in the middle of the screen, as every move from Inquiry on is (2026-10-29).
      const g = updated.guestProfile ?? updated.inquiry?.guestProfile ?? null;
      setMoved({
        title: "The guest is checked in",
        from: "Check-in",
        to: "Stay",
        who: [[g?.title, g?.firstName, g?.lastName].filter(Boolean).join(" ") || null, updated.id].filter(Boolean).join(" · "),
        next: "Next: the bill grows with each charge, the nights are audited, and the departments are told.",
      });
    },
    onError: fail("Check-in failed"),
  });
  const parkMutation = useMutation({
    // A reason passed in is the inline form's (Negotiation's Other ways); the dialog's is in state.
    mutationFn: (reason?: string) => parkEntry(session!, entry!.id, (reason ?? parkReason).trim()),
    onSuccess: (updated) => {
      afterMove(updated);
      void queryClient.invalidateQueries({ queryKey: ["entry-timers", updated.id] });
      toast.success("Parked — it keeps its place.");
      if (parkExitFlow) {
        setExitLeaving("park");
        const dest = pendingExitRef.current ?? "/bookings";
        pendingExitRef.current = null;
        router.push(dest);
      } else {
        setParkOpen(false);
        setParkReason("");
      }
    },
    onError: fail("Couldn't park this booking"),
  });
  /**
   * The guest said no (2026-10-01). Offered at Inquiry and Negotiation only — from Set up the
   * booking carries money and the priced cancellation is the way out. The dialog lives here
   * rather than in each step so the two canvases cannot word the same act differently.
   */
  const declineMutation = useMutation({
    mutationFn: (reason: string) => declineEntry(session!, entry!.id, reason),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["entry", entry!.id] });
      void queryClient.invalidateQueries({ queryKey: ["entry-timers", entry!.id] });
      void queryClient.invalidateQueries({ queryKey: ["desk-bookings"] });
      toast.success(
        res.roomsReleased > 0
          ? `Turned down — ${plural(res.roomsReleased, "room")} back on the board.`
          : "Turned down — the record says why.",
      );
    },
    onError: fail("Couldn't turn this booking down"),
  });

  const unparkMutation = useMutation({
    mutationFn: () => unparkEntry(session!, entry!.id),
    onSuccess: (updated) => {
      afterMove(updated);
      void queryClient.invalidateQueries({ queryKey: ["entry-timers", updated.id] });
      toast.success("Resumed — back on the active desk.");
    },
    onError: fail("Couldn't resume this booking"),
  });

  // Land on the step the booking is at — a finished Set up is reserved from Set up itself (2026-10-29).
  useEffect(() => {
    if (!entry || selected !== null) return;
    setSelectedState(currentStepOrder(entry));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry, selected]);

  // Every step view starts at the top. A booking tab does too on the rail layout, where it replaces
  // the canvas — but not on the Stage 1 layout, where it opens in the booking file BESIDE the work
  // (and the bar's other ways open above the bar): there the page stays exactly where it is
  // (2026-10-27, operator: "the working screen was scrolled down, and when I clicked Charges &
  // payments in the booking file, the working screen scrolled").
  // A step the booking cannot reach yet, asked for in the address, shows the step it is at — the Reserve
  // review a finished Set up used to open (`?step=4`) is gone (2026-10-29).
  const viewing = selected != null && selected > maxReach ? currentOrder : (selected ?? currentOrder);
  // The Guests tab of the booking file once the booking has reached Arrival, whatever step is on screen
  // (2026-11-24 — at Stay, Check-out and Closed the guests recorded are still the booking's), and its count.
  const guestsTab = ["S5", "S6", "S7", "S8", "S9"].includes(entry?.currentStage ?? "");
  const guestsRecorded = useGuestsRecorded(entry ?? null, guestsTab);
  // A pane or a way left in the address belongs to the step it was opened on: when the step changes —
  // a re-entry sending the booking back, the booking moving on — it goes (2026-10-28: Set up's way
  // left in the address opened Park on Inquiry by itself).
  const lastViewing = useRef(viewing);
  useEffect(() => {
    if (lastViewing.current === viewing) return;
    lastViewing.current = viewing;
    // The address may not yet show the change of step (setSelected's own write lands later on a
    // heavy page), so this write carries the step as it now is — one that left the old step in it
    // replaced setSelected's and put Set up back in the address after a re-entry to Inquiry.
    const t = window.setTimeout(() => {
      const p = new URLSearchParams(window.location.search);
      if (!p.has("pane") && !p.has("way") && !p.has("also")) return;
      p.delete("pane");
      p.delete("way");
      p.delete("also");
      p.delete("view");
      p.set("step", String(viewing));
      router.replace(`${pathname}?${p.toString()}`, { scroll: false });
    }, 80);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewing]);
  const lastPlace = useRef({ viewing, view });
  useEffect(() => {
    const prev = lastPlace.current;
    lastPlace.current = { viewing, view };
    if (prev.viewing === viewing && isTopLayoutStep(viewing)) return;
    window.scrollTo({ top: 0 });
  }, [viewing, view]);

  const fin = useMemo(() => (entry ? deriveFinancials(entry, { paymentStatus: paymentStatusQuery.data }) : null), [entry, paymentStatusQuery.data]);
  const guestNamed = entry ? guestName(entry.guestProfile ?? entry.inquiry?.guestProfile ?? null) : null;
  // Until the guest staying is named (Wrap up, 2026-10-12) the booking goes by its caller.
  const name = entry ? (guestNamed !== "Guest" ? guestNamed : rowNameOf({ guestProfile: null, inquiry: entry.inquiry ?? null })) : null;
  const nameIsGuest = guestNamed !== null && guestNamed !== "Guest";
  usePageTitle(entry ? (name ?? entry.id) : null);

  /**
   * The other stays of this trip (2026-10-06, operator: "the user has to constantly switch between
   * stays, and it keeps asking if I want to park or not while switching — can it not ask that,
   * maybe from the backend it can park it on its own"). A link to one of them is not leaving the
   * enquiry, so it does not ask: `POST /entries/:id/switch-stay` parks this stay when it sits at
   * Inquiry or Negotiation ("Switching stays to make configurations") and resumes the other when a
   * switch parked it. A park somebody made on purpose is never undone by a switch.
   */
  const tripKey = (entry?.inquiry?.entries ?? [])
    .map((s) => s.id)
    .filter((id) => id !== entryId)
    .join(",");
  const tripSiblingOf = (href: string): string | null => {
    const m = /^\/bookings\/([^/?#]+)/.exec(href);
    return m && tripKey.split(",").includes(m[1]) ? m[1] : null;
  };
  const switchingRef = useRef(false);
  // The Reserve page is a page ahead of the booking, held only in the address: a stay stays at Set up
  // until Reserve is pressed. Moving between the stays keeps the desk on it, or the next stay reads as
  // a step behind and coming back drops this one too (2026-11-09, operator).
  const aheadStep = entry?.currentStage === "S3" && viewing === 4 ? 4 : null;
  useEffect(() => {
    if (!session || !tripKey) return;
    const siblings = tripKey.split(",");
    const onTripClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement).closest?.("a[href^='/']") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank") return;
      const href = a.getAttribute("href") ?? "";
      const m = /^\/bookings\/([^/?#]+)/.exec(href);
      const to = m && siblings.includes(m[1]) ? m[1] : null;
      if (!to) return;
      e.preventDefault();
      e.stopPropagation();
      if (a.dataset.viewAlone) together.setView("one");
      if (switchingRef.current) return;
      switchingRef.current = true;
      void (async () => {
        try {
          const out = await switchStay(session, entryId, to);
          const said = [
            out.parked ? `${entryId} parked while you work on ${to}` : null,
            out.resumed ? `${to} resumed` : null,
          ].filter(Boolean);
          if (said.length) toast.success(said.join(" · "));
          if (out.parkRefused) toast.warning(`${entryId} was left as it was — ${out.parkRefused}`);
          if (out.resumeRefused) toast.warning(`${to} stays parked — ${out.resumeRefused}`);
          for (const id of [entryId, to]) {
            for (const k of [["entry", id], ["entry-timers", id], ["entry-trace", id]]) void queryClient.invalidateQueries({ queryKey: k });
          }
          void queryClient.invalidateQueries({ queryKey: ["desk-bookings"] });
        } catch (err) {
          toast.error(`Moved to ${to}, but ${entryId} could not be parked — ${err instanceof Error ? err.message : "try parking it by hand"}`);
        } finally {
          switchingRef.current = false;
          router.push(aheadStep && !/[?&]step=/.test(href) ? bookingHref(to, aheadStep) : href);
        }
      })();
    };
    document.addEventListener("click", onTripClick, true);
    return () => document.removeEventListener("click", onTripClick, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, entryId, tripKey, aheadStep]);

  // Leaving an unfinished inquiry or negotiation offers the park on the way out — Back, the bar,
  // any link that leaves this booking.
  const parkPromptable = !!entry && entry.status === "ACTIVE" && (entry.currentStage === "S1" || entry.currentStage === "S2");
  useEffect(() => {
    if (!parkPromptable) return;
    window.history.pushState({ deskParkGuard: entryId }, "");
    const onPop = () => {
      window.history.pushState({ deskParkGuard: entryId }, "");
      pendingExitRef.current = "/bookings";
      setParkExitFlow(true);
      setParkOpen(true);
    };
    const onClickCapture = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement).closest?.("a[href^='/']") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank") return;
      const href = a.getAttribute("href") ?? "";
      if (href.startsWith(bookingHref(entryId)) || href.startsWith("/api/")) return;
      // another stay of this trip — the switch handles it, with no question
      if (tripSiblingOf(href)) return;
      e.preventDefault();
      e.stopPropagation();
      pendingExitRef.current = href;
      setParkExitFlow(true);
      setParkOpen(true);
    };
    window.addEventListener("popstate", onPop);
    document.addEventListener("click", onClickCapture, true);
    return () => {
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("click", onClickCapture, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parkPromptable, entryId, tripKey]);

  // The park question closes without choosing (2026-11-03, operator: "this needs a close button like
  // a X on the top right … or else the user wouldn't know how to close without choosing the two
  // options"). The X, Escape and a press outside all stay on the booking, and nothing is parked.
  const parkBusy = parkMutation.isPending || !!exitLeaving;
  const closePark = () => {
    pendingExitRef.current = null;
    setParkOpen(false);
  };
  useEffect(() => {
    if (!parkOpen || parkBusy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePark();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parkOpen, parkBusy]);

  if (sessionLoading || entryQuery.isLoading) {
    return (
      <div className="page">
        <div className="skeleton" aria-busy="true">
          <span style={{ width: "40%" }} />
          <span style={{ width: "90%" }} />
          <span style={{ width: "70%" }} />
        </div>
      </div>
    );
  }
  // An event booking (2026-12-10) has a page of its own: the hall in place of rooms, its own steps.
  if (entry && entry.kind === "EVENT") {
    return <EventWorkspace entry={entry} billing={billing} tz={clock.tz} />;
  }
  if (entryQuery.isError || !entry || !fin) {
    return (
      <div className="page">
        <EmptyState title="Couldn't open this booking">
          {entryQuery.error instanceof ApiError ? entryQuery.error.message : "The hotel server did not answer."}
          <div style={{ marginTop: 10 }}>
            <Link className="btn btn-secondary compact" href="/bookings">
              Back to Bookings
            </Link>
          </div>
        </EmptyState>
      </div>
    );
  }

  const step = DESK_STEPS[viewing - 1];
  const atStep = stepNoOfStage(entry.currentStage);
  const sealed = entry.status === "CLOSED" || entry.status === "CANCELLED" || entry.status === "EXPIRED" || entry.currentStage === "TERMINAL";
  const parkable = !sealed && entry.status === "ACTIVE";
  /** A parked lead may be turned down too — the guest ringing back to decline is what a park waits for. */
  const declinable =
    !sealed && (entry.status === "ACTIVE" || entry.status === "PARKED") && (entry.currentStage === "S1" || entry.currentStage === "S2");
  const promptParkOnExit = parkable && (entry.currentStage === "S1" || entry.currentStage === "S2");

  const confirmStepActive = viewing === 4 && !fin.frozen && entry.currentStage === "S3";
  const confirmedS4Active = viewing === 4 && fin.frozen && entry.currentStage === "S4";
  const live = (key: string, stage: string) => step.key === key && entry.currentStage === stage && viewing === currentOrder;
  const inquiryStepActive = live("inquiry", "S1");
  const quoteStepActive = live("quote", "S2");
  const setupStepActive = live("setup", "S3");
  const arrivalStepActive = live("arrival", "S5");
  const checkInStepActive = live("checkin", "S6");
  const stayStepActive = live("stay", "S7");
  const checkOutStepActive = live("checkout", "S8");
  const closedStepActive = step.key === "closed" && entry.currentStage === "S9" && entry.status !== "CLOSED" && viewing === currentOrder;

  const allAssignedRoomIds = Array.from(new Set((entry.roomAssignments ?? []).map((a) => a.roomId)));
  const dayOneRooms = arrivalNightRoomIds(entry);
  const checkInRoomIds = allAssignedRoomIds.filter((id) => dayOneRooms.has(id));
  const moveDayRoomCount = allAssignedRoomIds.length - checkInRoomIds.length;
  const issuedKeyCount = checkInRoomIds.filter((id) => issuedKeyRooms[id]).length;
  const keysValid = checkInRoomIds.length > 0 && issuedKeyCount === checkInRoomIds.length;
  const canCheckIn =
    s6Readiness(entry, { guestDetails: guestDetailsCoverage, identityVerified: stayIdentityVerified, balance: checkInBalance, refundWaiting: paymentStatusQuery.data?.refundWaiting, ageMismatches, idWaived }).every((c) => c.met) &&
    registrationConfirmed &&
    keysValid;

  const segStart = (entry.segments ?? [])[0]?.startedAt ?? null;
  // Sending the voucher is the desk's choice; once it went out, its answer is not (2026-10-29,
  // operator). The newest voucher of this pass that went out and is in force — the backend's own
  // reading (latestDispatchedInForce) — must be answered; when none went out there is nothing to answer.
  const voucherSent = (communications ?? [])
    .filter(
      (c) =>
        c.commType === "CONFIRMATION_VOUCHER" &&
        c.direction === "OUTBOUND" &&
        c.sendStatus === "DISPATCHED" &&
        c.inForce !== false &&
        (!segStart || (c.createdAt ?? "") >= segStart),
    )
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
  const voucherAnswerRecorded = !voucherSent || replySettled(voucherSent);
  const voucherReplyOff = (commsQuery.data?.repliesOff ?? []).includes("CONFIRMATION_VOUCHER") || voucherSent?.acknowledgementStatus === "NOT_ASKED";

  // A no-show says so — the imported ones sit EXPIRED at the end, and read "Expired" (2026-09-18).
  // Since 2026-10-01 the ending itself is on the row, so this reads the same words the lists do
  // (the stage could not say: the cancellation routes wipe it to TERMINAL), and adds what the
  // operator said, which only the record has room for.
  const ending = endingOf(entry.closedAs);
  const endedSaid = (entry.closedReason ?? "").trim();
  const sealedOutcome = ending
    ? `${ending.word}${ending.qualifier ? ` — ${ending.qualifier}` : ""}${endedSaid ? `: “${endedSaid}”` : ""} — a read-only record`
    : entry.status === "CANCELLED"
      ? "Cancelled — a read-only record"
      : entry.folio?.state === "NO_SHOW_CLOSED"
        ? entry.status === "CLOSED"
          ? "A no-show, closed and sealed — a read-only record"
          : "A no-show — a read-only record"
        : entry.status === "EXPIRED" || entry.currentStage === "TERMINAL"
          ? `${entry.currentStage === "S2" ? "The negotiation lapsed" : entry.currentStage === "S1" ? "The inquiry lapsed" : "Expired"} — a read-only record`
          : "Closed and sealed — a read-only record";
  // An ending without a stay is said in red, on the step and in the bar (2026-10-27, operator: "if it
  // is lapsed it should show in red or prominent way"). A booking closed after its stay stays quiet,
  // and so does one folded into the guest's other booking.
  const endedEarly =
    (entry.status === "CANCELLED" || entry.status === "EXPIRED" || entry.folio?.state === "NO_SHOW_CLOSED") && entry.closedAs !== "COMBINED";
  const sealedHead = sealedOutcome.replace(/ — a read-only record$/, "");
  const sealedNotice = endedEarly ? (
    <div className="notice ended" role="status">
      <span className="ended-mark" aria-hidden="true">
        !
      </span>
      <span>
        <b>{sealedHead}</b>
        <span className="rest">
          {entry.closedAt ? ` · ${fmtDateTime(entry.closedAt, clock.tz)}` : ""} · a read-only record — nothing on it can be changed
        </span>
      </span>
    </div>
  ) : (
    <div className="notice inert">
      <span className="sm">{sealedOutcome}</span>
    </div>
  );

  // A trip at Inquiry: each other stay's own items — its caller is the enquiry's, shared (2026-11-07).
  const tripInquiryItems: Precondition[] =
    inquiryStepActive && tripAtInquiry.combined
      ? tripAtInquiry.loaded
        ? tripAtInquiry.others.flatMap((o) => {
            const n = tripAtInquiry.stayNoOf(o.id);
            return s1Readiness(o)
              .filter((c) => !c.met && c.card !== "caller")
              .map((c) => ({ label: tripItemLabel(n, c.label), met: false, card: c.card }));
          })
        : [{ label: "Reading the trip's other stays", met: false, card: "house" }]
      : [];

  // Every other stay viewed together, by its own list (2026-11-09, operator: "it should do it for both stays together").
  const otherStayItems = (read: typeof s3Readiness): Precondition[] =>
    setUpOthers.flatMap((o, i) => {
      const p = otherPayReads[i]?.data;
      return read(o, {
        paymentSatisfied: p?.satisfied,
        totalReceived: p?.totalReceived ?? null,
        requiredAmount: p?.requiredAmount ?? null,
        communications: otherCommReads[i]?.data?.items,
        earlierAdvanceAsked: !!p?.earlierAdvance?.asked,
      })
        .filter((c) => !c.met)
        .map((c) => ({ label: tripItemLabel(together.stayNoOf(o.id), c.label), met: false, card: c.card, todo: c.todo ? tripItemLabel(together.stayNoOf(o.id), c.todo) : undefined }));
    });
  const setUpOtherItems = otherStayItems(s3Readiness);
  // Viewed together, Reserve signs for every stay, so it waits for every stay (2026-11-09).
  const ready = readyToConfirm && reserveExtras.length === 0 && otherStayItems(confirmReadiness).length === 0;

  const preconds0: Precondition[] = sealed
    ? []
    : confirmStepActive
      ? [...confirmReadiness(entry, { paymentSatisfied, totalReceived, requiredAmount, communications, earlierAdvanceAsked }), ...otherStayItems(confirmReadiness), ...reserveExtras.map((label) => ({ label, met: false }))]
      : setupStepActive
        ? [...withUnsaved(s3Readiness(entry, { paymentSatisfied, totalReceived, requiredAmount, communications, earlierAdvanceAsked }), unsavedSections), ...setUpOtherItems]
      : inquiryStepActive
        ? [...withUnsaved(s1Readiness(entry), unsavedSections), ...tripInquiryItems]
        : quoteStepActive
          ? [...s2Readiness(entry), ...negotiationExtras.map((label) => ({ label, met: false, card: "table" }))]
          : arrivalStepActive
            ? [
                ...s5Readiness(entry, hotelToday, { guestPresent }),
                ...(prefArrivalOpen ? [{ label: "The guest's request done", met: false, todo: "Do the guest's request — it was left for Arrival" }] : []),
              ]
            : checkInStepActive
              ? s6Readiness(entry, {
                  refundWaiting: paymentStatusQuery.data?.refundWaiting,
                  ageMismatches,
                  idWaived,
                  guestDetails: guestDetailsCoverage,
                  identityVerified: stayIdentityVerified,
                  balance: checkInBalance,
                  registrationConfirmed,
                  keys: {
                    label:
                      checkInRoomIds.length > 1 || moveDayRoomCount > 0
                        ? `Every arrival-night key marked (${issuedKeyCount} of ${checkInRoomIds.length})${moveDayRoomCount > 0 ? ` · ${moveDayRoomCount} on the move day` : ""}`
                        : "Room key marked",
                    met: keysValid,
                  },
                })
              : stayStepActive
                ? (() => {
                    // The nights come right after the bill, as on the page (2026-10-29).
                    const r = s7Readiness(entry, hotelToday, { removalWaiting });
                    return [
                      ...r.filter((x) => !x.card || x.card === "folio"),
                      { label: "Every night on the bill", met: nightAuditOk, card: "folio" },
                      ...r.filter((x) => x.card && x.card !== "folio"),
                    ];
                  })()
                : checkOutStepActive
                  ? s8Readiness(entry, { inspections, damage, roomsReleased, ids: idsAtCheckout })
                  : closedStepActive
                    ? closure
                      ? (() => {
                          // Each check in its section, the sections in the page's order (2026-10-30). A
                          // section the page does not draw — every room inspected at check-out, no
                          // after-stay handoff — leaves its check listed apart.
                          const order = Object.keys(CLOSED_SECTIONS);
                          const drawn = (card?: string) =>
                            card === "inspections"
                              ? inspectionsOwedAtClosed(entry, closure.inspections?.rooms ?? [])
                              : !!card;
                          const items: Precondition[] = closure.checks.map((c) => {
                            const card = CLOSED_CHECK_CARD[c.code];
                            return { label: c.label, met: c.met, card: drawn(card) ? card : undefined };
                          });
                          const rank = (p: Precondition) => (p.card ? order.indexOf(p.card) : order.length);
                          return [...items.sort((a, b) => rank(a) - rank(b)), { label: "Sealing needs the FOM", met: atLeastFom(session?.actorLevel) }];
                        })()
                      : [{ label: "Checking what is left before the close…", met: false }]
                    : confirmedS4Active
                      ? [{ label: voucherReplyOff ? "The confirmation voucher — sending it is up to you" : "The guest's answer to the voucher, if it was sent", met: voucherAnswerRecorded }]
                      : viewing < currentOrder
                        ? []
                        : preconditionsFor(entry, step, hotelToday);
  // Reserve shows Set up's checklist, but Set up's cards are not on this page — so every item is
  // the one section "Before you reserve", the facts card that names each of them with its Fix
  // (2026-10-29); after the click the voucher's answer is the voucher's section.
  const preconds: Precondition[] = confirmStepActive
    ? preconds0.map((p) => ({ label: p.label, met: p.met, card: "facts" }))
    : confirmedS4Active
      ? preconds0.map((p) => ({ ...p, card: "voucher" }))
      : preconds0;
  const unmet = preconds.filter((p) => !p.met).length;
  // The step's numbered to-do: the items that have a section on this page, in the order they are
  // done. The rail prints it, and each card takes its own number from it (2026-09-25).
  // Stage 1 is laid out as five numbered sections (2026-10-10), so it numbers by section; so does
  // Negotiation, in its two (2026-10-27), and Set up, in its six (2026-10-28).
  const sectioned =
    inquiryStepActive ||
    quoteStepActive ||
    setupStepActive ||
    confirmStepActive ||
    confirmedS4Active ||
    arrivalStepActive ||
    checkInStepActive ||
    stayStepActive ||
    checkOutStepActive ||
    closedStepActive;
  // From Set up on, each section is finished by its own act — no Done to press (2026-10-28).
  const noDoneBar =
    setupStepActive || confirmStepActive || confirmedS4Active || arrivalStepActive || checkInStepActive || stayStepActive || checkOutStepActive || closedStepActive;
  // A finished section folds to its line — except at Stay, whose sections are the day's work (2026-10-29).
  const foldDone = sectioned && !stayStepActive;
  const derived = STEP_DERIVED[viewing] ?? {};
  const flowItems: FlowItem[] = numberFlow(preconds, { bySection: sectioned });
  const inherited = preconds.filter((p) => !p.card);
  const nextUp = flowItems.find((i) => !i.met) ?? null;
  // Stage 1 in the stage-template layout (2026-10-27, operator: "do the changes for stage one only
  // and we'll see"): the clocks in the header, the journey and the step's sections as lines under
  // it, the step always on the left, the booking file — Booking · Charges & payments · Guest
  // requests · Notes · Documents · History — always on the right, and the step's other ways in
  // the fixed bar at the foot. The other steps keep the rail, the tabs and the side panel.
  // Negotiation joined it on 2026-10-27 (operator: "lets move on to stage 2 and do the same changes").
  // Set up joined it on 2026-10-28 (operator: "now lets do the same for stage 3"); its Rooms tab became
  // Change booking's "Move a room".
  const topLayout = isTopLayoutStep(viewing);
  const sections = STEP_SECTIONS[viewing] ?? {};
  const goToCard = (card?: string) => {
    if (!card) return;
    // A section that lives behind a step-line button (Payments, 2026-11-07) is opened by it.
    if (!window.dispatchEvent(new CustomEvent("desk:go-to-card", { detail: card, cancelable: true }))) return;
    // A section asked for from the step line leaves Set up's rooms view first (2026-10-28).
    if (topLayout && paneParam) setPane(null);
    // The card may live in one of the step's panes: open that pane first, then scroll once the
    // card is actually on screen (the pane arrives with the next render). In the stage-template
    // layout the step is always on screen, so the file on the right keeps its tab.
    const owner = panes.find((p) => p.cards.includes(card))?.key ?? null;
    if (!topLayout && (view !== "step" || owner !== pane)) {
      if (owner !== pane) setPane(owner);
      else setView("step", viewing);
    }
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
  goToCardRef.current = goToCard;

  const viewingPast = (viewing < currentOrder || (sealed && step.key !== "closed")) && !confirmStepActive;
  // The panes this step declares — Stay's Night audit, Room change, … — and which one is open.
  // Check-in gained a Rooms tab of its own (2026-10-06) — the rooms moved out of the Room card.
  // The Closed step keeps its tail open on a sealed booking (a payment, a late charge, a tax
  // invoice), so its tabs show on a CLOSED record too — never on a cancelled or expired one.
  const panes: StepPane[] = (() => {
    if (viewingPast) return [];
    if (step.key === "closed") return entry.folio && entry.status !== "CANCELLED" && entry.status !== "EXPIRED" ? S9_PANES : [];
    if (sealed) return [];
    if (step.key === "stay") return S7_PANES;
    if (step.key === "checkin") return S6_PANES;
    if (step.key === "checkout") return S8_PANES;
    return [];
  })();
  const pane = panes.some((p) => p.key === paneParam) ? paneParam : null;
  // Set up's rooms in the page (2026-10-28, operator: "it should just show in the current page like how
  // we had in the rooms tab in our previous UI") — opened from Change booking's "Move a room"; the
  // step's sections stay mounted, hidden, so nothing half-typed is lost.
  // Reserve's rooms open the same way (2026-10-29) — its Rooms tab became Change booking's "Move a room".
  const roomsInPage = topLayout && (setupStepActive || confirmStepActive || confirmedS4Active || arrivalStepActive) && !sealed && paneParam === "rooms";
  // Change booking › "Change the dates, rooms or guests" (2026-10-29, operator: "for the user it should
  // still happen in that current stage"): the editor in the page; the booking walks back through
  // Negotiation and returns here.
  const changeInPage = topLayout && (setupStepActive || confirmedS4Active || arrivalStepActive) && !sealed && paneParam === "change";
  // Check-in's and Stay's own views in the page (2026-10-29) — the step draws them itself; the way back
  // is said above them, and the step's move waits for its own page. Check-out's charges and Closed's
  // late charge and tax invoice open the same way (2026-10-30) — Closed's on a sealed record too.
  const stepViewInPage = topLayout && !!pane && (checkInStepActive || stayStepActive || checkOutStepActive || step.key === "closed");
  const inPage = roomsInPage || changeInPage || stepViewInPage;
  // The keys owed today on a move day — counted on Stay's Keys tab (2026-10-26).
  const keysOwedNow = step.key === "stay" && !viewingPast ? keysDue(entry, hotelToday) : { collect: [], handOver: [] };
  const keysOwedCount = keysOwedNow.collect.length + keysOwedNow.handOver.length;
  const keysOwed = keysDueWords(keysOwedNow);

  const gotoStep = (n: number) => {
    if (n > maxReach) {
      toast.info("That step comes later — finish this one first.");
      return;
    }
    setSelected(n);
  };

  const handleExit = () => {
    if (promptParkOnExit) {
      pendingExitRef.current = "/bookings";
      setParkExitFlow(true);
      setParkOpen(true);
    } else router.push("/bookings");
  };

  /* ---- the forward move: one button, its reason beside it ---- */
  const inert = unmet > 0;
  const firstNote = inert ? `${plural(unmet, "thing")} first` : undefined;
  let forward: ReactNode;
  // Whether the step's own move may be pressed — null when the bar holds something that is not the
  // move (Sealed, Resume, Go to). On the stage layout the move leaves the bar and floats into the
  // work column's bottom-right corner only once it is ready (2026-10-28, operator).
  let moveReady: boolean | null = null;
  // Set up's move stands on the page all the time (2026-11-05), and says what it waits for.
  let moveFirst: { words: string; card?: string } | null = null;
  if (sealed || (step.key === "closed" && entry.status === "CLOSED")) {
    forward = (
      <Chip tone="quiet" icon="lock">
        Sealed
      </Chip>
    );
  } else if (parked) {
    forward = (
      <Button state={unparkMutation.isPending ? "working" : "default"} workingLabel="Resuming…" onClick={() => unparkMutation.mutate()}>
        Resume
      </Button>
    );
  } else if (confirmStepActive) {
    // Green once it can be pressed and floating in, as from Inquiry to Set up (2026-10-29).
    moveReady = ready;
    forward = (
      <Button className="go" state={ready ? "default" : "inert"} reason={ready ? undefined : firstNote} onClick={() => setConfirmOpen(true)}>
        Reserve the booking
      </Button>
    );
  } else if (inquiryStepActive) {
    // A section with changes not saved holds the move, as the Negotiation table's do (2026-10-27).
    // On a trip at Inquiry every stay moves together, so every stay's own items hold it (2026-11-07).
    const ok = canProgressS1(entry) && !preconds.some((p) => p.unsaved) && tripInquiryItems.length === 0;
    moveReady = ok;
    forward = (
      <Button className="go" state={ok ? "default" : "inert"} reason={ok ? undefined : firstNote} onClick={() => setSummaryOpen(true)}>
        Continue
      </Button>
    );
  } else if (quoteStepActive) {
    const ok = canProgressS2(entry) && negotiationExtras.length === 0;
    moveReady = ok;
    // Green once it can be pressed, and the move is said in the middle of the screen, as at
    // Inquiry (2026-10-27).
    forward = (
      <Button
        className="go"
        state={advanceMutation.isPending || tripSetUpMutation.isPending ? "working" : ok ? "default" : "inert"}
        reason={ok ? undefined : firstNote}
        workingLabel="Moving…"
        onClick={() =>
          together.active
            ? tripSetUpMutation.mutate(undefined, {
                onSuccess: (r) => {
                  setSelected(3);
                  setMoved({
                    title: "Negotiation is done",
                    from: "Negotiation",
                    to: "Set up",
                    who: [name, entry.inquiry?.id ?? entry.id].filter(Boolean).join(" · "),
                    next: `${plural(r.moved.length, "stay")} at Set up — who pays, the proforma and the advance.`,
                  });
                },
              })
            : advanceMutation.mutate(
            { targetStage: "S3", announce: true },
            {
              onSuccess: () =>
                setMoved({
                  title: "Negotiation is done",
                  from: "Negotiation",
                  to: "Set up",
                  who: [name, entry.id].filter(Boolean).join(" · "),
                  next: "Next: who pays, the proforma and the advance.",
                }),
            },
          )
        }
      >
        Move to Set up
      </Button>
    );
  } else if (setupStepActive) {
    // Set up's move opens the Reserve page; the booking stays at Set up until Reserve the booking is
    // pressed there (restored 2026-10-29). Green once it can be pressed; a section with changes not
    // saved holds it (2026-10-28).
    // The block ended and the guest confirmed later (2026-12-01): for the FOM or GM, Move to Reserve
    // blocks the rooms again for the hotel's time and goes on, when the ended block is all that holds it.
    const endedStays = [entry, ...setUpOthers].filter((x) => blockTimeEnded(x));
    const reblock =
      endedStays.length > 0 &&
      atLeastFom(session?.actorLevel) &&
      s3Readiness(entry, { paymentSatisfied, totalReceived, requiredAmount, communications, earlierAdvanceAsked }).every((c) => c.met || /^The block's time ended/.test(c.label)) &&
      !preconds.some((p) => p.unsaved) &&
      setUpOtherItems.every((c) => /The block's time ended/.test(c.label));
    const ok = (readyToMoveOn && !preconds.some((p) => p.unsaved) && setUpOtherItems.length === 0) || reblock;
    moveReady = ok;
    const first = ok ? null : preconds.find((p) => !p.met) ?? null;
    if (first) {
      const short = paymentStatusQuery.data?.shortfall ?? 0;
      moveFirst = {
        card: first.card,
        words:
          first.card === "money" && short > 0
            ? `${money(short)} of the advance is still to come. Record it, or extend credit`
            : first.unsaved
              ? first.label.replace(/^Changes to (.*) saved$/, "Save the changes to $1")
              : first.todo ?? first.label,
      };
    }
    forward = (
      <Button
        className="go"
        state={blockMutation.isPending ? "working" : ok ? "default" : "inert"}
        workingLabel="Blocking the rooms…"
        reason={
          reblock
            ? "the block ended — blocks the rooms again and opens Reserve"
            : ok
              ? "blocks the rooms and opens Reserve; the booking stays at Set up until you reserve it"
              : undefined
        }
        onClick={() => blockMutation.mutate()}
      >
        Move to Reserve
      </Button>
    );
  } else if (confirmedS4Active) {
    moveReady = voucherAnswerRecorded;
    forward = (
      <Button
        className="go"
        state={activateMutation.isPending || arrivalTripMutation.isPending ? "working" : voucherAnswerRecorded ? "default" : "inert"}
        reason={voucherAnswerRecorded ? undefined : "the voucher went to the guest — record their answer first"}
        workingLabel="Opening…"
        onClick={() => (movingToArrivalTogether ? setArrivalPickOpen(true) : activateMutation.mutate())}
      >
        Move to Arrival
      </Button>
    );
  } else if (arrivalStepActive) {
    const ok = canProgressS5(entry, guestPresent, hotelToday) && !prefArrivalOpen;
    moveReady = ok;
    forward = (
      <Button
        className="go"
        state={advanceMutation.isPending ? "working" : ok ? "default" : "inert"}
        reason={ok ? undefined : firstNote}
        workingLabel="Moving…"
        onClick={() =>
          advanceMutation.mutate(
            { targetStage: "S6", guestPhysicallyPresent: true, announce: true },
            {
              onSuccess: () =>
                setMoved({
                  title: "Arrival is done",
                  from: "Arrival",
                  to: "Check-in",
                  who: [name, entry.id].filter(Boolean).join(" · "),
                  next: "Next: the guests' documents, the registration and the keys.",
                }),
            },
          )
        }
      >
        Move to Check-in
      </Button>
    );
  } else if (checkInStepActive) {
    // Green once it can be pressed and floating in, as from Inquiry to Arrival (2026-10-29).
    moveReady = canCheckIn;
    forward = (
      <Button className="go" state={canCheckIn ? "default" : "inert"} reason={canCheckIn ? undefined : firstNote} onClick={() => setCheckInOpen(true)}>
        Check in
      </Button>
    );
  } else if (stayStepActive) {
    const ok = canProgressS7(entry, nightAuditOk, hotelToday, { removalWaiting });
    moveReady = ok;
    forward = (
      <Button
        className="go"
        state={advanceMutation.isPending ? "working" : ok ? "default" : "inert"}
        reason={ok ? undefined : firstNote}
        workingLabel="Moving…"
        onClick={() =>
          advanceMutation.mutate(
            { targetStage: "S8", announce: true },
            {
              onSuccess: () =>
                setMoved({
                  title: "Stay is done",
                  from: "Stay",
                  to: "Check-out",
                  who: [name, entry.id].filter(Boolean).join(" · "),
                  next: "Next: the bill settled, the keys back, the rooms inspected and the departure handed over.",
                }),
            },
          )
        }
      >
        Move to Check-out
      </Button>
    );
  } else if (checkOutStepActive) {
    // Green once it can be pressed and floating in, and the move is said in the middle of the
    // screen, as from Inquiry to Stay (2026-10-30).
    const ok = canProgressS8(entry, { inspections, damage, roomsReleased, ids: idsAtCheckout });
    moveReady = ok;
    forward = (
      <Button
        className="go"
        state={advanceMutation.isPending ? "working" : ok ? "default" : "inert"}
        reason={ok ? undefined : firstNote}
        workingLabel="Moving…"
        onClick={() =>
          advanceMutation.mutate(
            { targetStage: "S9", announce: true },
            {
              onSuccess: () =>
                setMoved({
                  title: "Check-out is done",
                  from: "Check-out",
                  to: "Closed",
                  who: [name, entry.id].filter(Boolean).join(" · "),
                  next: "Next: anything still owed collected, the tax invoice sent, then the record closed and sealed.",
                }),
            },
          )
        }
      >
        Move to Closed
      </Button>
    );
  } else if (closedStepActive) {
    const ok = !!closure?.canClose && atLeastFom(session?.actorLevel);
    moveReady = ok;
    forward = (
      <Button className="go" icon="lock" state={closeMutation.isPending ? "working" : ok ? "default" : "inert"} reason={ok ? undefined : firstNote} workingLabel="Sealing…" onClick={() => setCloseOpen(true)}>
        Close &amp; seal the record
      </Button>
    );
  } else if (viewing !== currentOrder) {
    forward = (
      <Button kind="secondary" onClick={() => setSelected(currentOrder)}>
        Go to {STEP_NAMES[currentOrder - 1]}
      </Button>
    );
  } else {
    forward = null;
  }

  /* ---- the canvas ---- */
  /** Park and turn down from Other ways' own tabs, the reason typed there (2026-10-17). */
  const parkNow = (reason: string) => parkMutation.mutate(reason);
  const declineNow = (reason: string) => declineMutation.mutate(reason);
  /** Each step is drawn by its own canvas (components/ds/steps). */
  const nativeBody = (): ReactNode | null => {
    switch (step.key) {
      case "inquiry":
        return (
          <S1Inquiry
            entry={entry}
            past={viewingPast}
            parkNow={parkable ? parkNow : undefined}
            parking={parkMutation.isPending}
            declineNow={declinable ? declineNow : undefined}
            declining={declineMutation.isPending}
          />
        );
      case "quote":
        return (
          <S2Negotiation
            entry={entry}
            past={viewingPast}
            parkNow={parkable ? parkNow : undefined}
            parking={parkMutation.isPending}
            declineNow={declinable ? declineNow : undefined}
            declining={declineMutation.isPending}
            onOpenItems={quoteStepActive ? reportNegotiationExtras : undefined}
          />
        );
      case "setup":
        return (
          <S3SetUp
            entry={entry}
            past={viewingPast}
            parkNow={parkable ? parkNow : undefined}
            parking={parkMutation.isPending}
            goToStep={viewingPast ? NOOP : stableSetSelected}
            onChangeStay={viewingPast ? undefined : openChangeStay}
          />
        );
      case "confirm":
        return (
          <S4Reserve
            entry={entry}
            past={viewingPast}
            parkNow={parkable ? parkNow : undefined}
            parking={parkMutation.isPending}
            goToStep={gotoStep}
            reserve={confirmStepActive ? { onClick: () => setConfirmOpen(true), ready, reason: ready ? undefined : firstNote } : null}
            onOpenItems={confirmStepActive ? reportReserveExtras : undefined}
            onChangeStay={confirmedS4Active ? openChangeStay : undefined}
          />
        );
      case "arrival":
        return (
          <S5Arrival
            entry={entry}
            past={viewingPast}
            parkNow={parkable ? parkNow : undefined}
            parking={parkMutation.isPending}
            guestPresent={guestPresent}
            setGuestPresent={arrivalStepActive ? setGuestPresent : NOOP}
            onChangeStay={arrivalStepActive ? openChangeStay : undefined}
          />
        );
      case "checkin":
        return (
          <S6CheckIn
            entry={entry}
            past={viewingPast}
            issuedKeyRooms={issuedKeyRooms}
            toggleKeyRoom={checkInStepActive ? toggleKeyRoom : NOOP}
            setKeyRooms={checkInStepActive ? setKeyRooms : NOOP}
            registrationConfirmed={registrationConfirmed}
            setRegistrationConfirmed={checkInStepActive ? setRegistrationConfirmed : NOOP}
            pane={pane}
          />
        );
      case "stay":
        return (
          <S7Stay
            entry={entry}
            past={viewingPast}
            setNightAuditOk={stayStepActive ? setNightAuditOk : NOOP}
            goToStep={viewingPast ? NOOP : stableSetSelected}
            pane={pane}
          />
        );
      case "checkout":
        return <S8CheckOut entry={entry} past={viewingPast} goToStep={viewingPast ? NOOP : stableSetSelected} pane={pane} />;
      case "closed":
        // The seal is the step's move, floating in once it can be pressed (2026-10-30).
        return <S9Closed entry={entry} past={viewingPast} pane={pane} />;
      default:
        return null;
    }
  };
  const native = <UnsavedReport onChange={reportUnsaved}>{nativeBody()}</UnsavedReport>;

  /* ---- the five tabs' counts ---- */
  // (The booking's email conversation is read above, with the other reads: `conversation`.)
  const tabCount = (k: BookingTab): ReactNode => {
    if (k === "requests") {
      const open = requestsQuery.data?.counts.open ?? 0;
      return open ? (
        <span className="tab-n req" title={`${open} ${open === 1 ? "request" : "requests"} still to arrange`}>
          {open}
        </span>
      ) : null;
    }
    if (k === "notes") {
      // Two colours (2026-11-26, operator): the notes in blue, the to-dos still open in amber —
      // red, and saying so, once one is past its time.
      const c = notesQuery.data?.counts;
      if (!c) return null;
      const onTime = c.openTodos - c.overdueTodos;
      return (
        <>
          {c.notes ? (
            <span className="tab-n note" title={`${c.notes} ${c.notes === 1 ? "note" : "notes"}`}>
              {c.notes}
            </span>
          ) : null}
          {onTime > 0 ? (
            <span className="tab-n todo" title={`${onTime} to-do${onTime === 1 ? "" : "s"} still open`}>
              {onTime}
            </span>
          ) : null}
          {c.overdueTodos ? (
            <span className="tab-n stop" title={`${c.overdueTodos} to-do${c.overdueTodos === 1 ? "" : "s"} past its time`}>
              {c.overdueTodos} late
            </span>
          ) : null}
        </>
      );
    }
    if (k === "docs") {
      const n = (entry.quotations ?? []).length + (entry.folio?.invoices ?? []).length + (entry.reservation ? 1 : 0);
      const fresh = conversation.data?.unseen ?? 0;
      return (
        <>
          {n ? <span className="tab-n">{n}</span> : null}
          {fresh ? <span className="tab-n warn" title="A reply by email nobody has read yet">{fresh} new</span> : null}
        </>
      );
    }
    return null;
  };

  /* ---- the header ---- */
  const standing = standingOf(
    factsFromEntry(entry, billing?.folio?.outstandingBalance ?? null, listRow ? bookerName(listRow) : null, hotelToday),
    hotelToday,
  );
  const co = entry.actualCheckOutDate ?? entry.checkOutDate;
  const nights = nightsOf(entry.checkInDate, co);
  // The trip: this enquiry's other stays, when the guest left and came back (2026-09-25).
  const trip = tripOf(entry);
  // The rooms the guest is in NOW — a room left behind by a mid-stay move is not one of them.
  const roomNumbers = Array.from(
    new Set(
      roomsInUseFor(entry, hotelToday)
        .map((a) => a.room?.roomNumber)
        .filter((x): x is string => !!x),
    ),
  ).sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );
  // Before Arrival assigns them, the rooms the booking holds are named from its newest pick — a
  // room move re-seals it, so the header follows the move (2026-10-13).
  // "held" only when something holds them — a committed hold or a live provisional block
  // (2026-10-19, operator: a booking whose rooms another guest reserved first read "206 · held").
  // An UPGRADED block holds nothing of its own: its claim passed to the committed hold.
  const roomsActuallyHeld =
    entry.committedHold?.state === "PLACED" ||
    entry.committedHold?.state === "CONFIRMED" ||
    (entry.speculativeHolds ?? []).some((h) => h.state === "PLACED");
  // A room the system chose and may still move is named by its type, not its number.
  const heldIds = roomNumbers.length ? [] : heldRoomIds(entry).filter((id) => roomList?.some((r) => r.id === id));
  const heldRoomsWord = heldIds.length
    ? roomsHeldWord(
        heldIds.map((id) => {
          const r = roomList?.find((x) => x.id === id);
          return { number: r?.roomNumber ?? null, typeName: r?.roomType?.name ?? null, quiet: bookingRoomNames.named.has(id), apartment: aptOf.byId.get(id) ?? null };
        }),
      ).replace(/^Rooms? /, "")
    : "";
  const cur = billing?.currency ?? fin.currency;
  const totalKind =
    billing?.headline.kind === "BILLED_SO_FAR"
      ? "billed so far"
      : billing?.stayTotal?.earlyDeparture || billing?.stayTotal?.roomsLeaving?.length
        ? "shortened stay"
        : billing?.headline.frozen
          ? "as confirmed"
          : "indicative";
  const fromScreen = stayPrice.source === "TABLE" || stayPrice.source === "PICKS";
  const headline = fromScreen ? stayPrice.amount : billing ? billing.headline.amount : fin.frozen ? null : fin.indicativeTotal;
  const booker = listRow ? bookerName(listRow) : null;

  // How many rooms, and how the booking came in — the stage layout's file head reads them too.
  const roomsCount = roomNumbers.length || entry.numberOfRooms || null;
  const cameInAs = `${channelWord(entry.inquiry?.sourceChannel)}${booker ? ` · ${booker}` : ""}`;
  const headInner = (
    <>
          <div>
            <a
              href="/bookings"
              className="backlink"
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                handleExit();
              }}
            >
              <Icon name="chev" /> Back to Bookings
            </a>
            <div className="who">
              <h2 className={nameIsGuest ? undefined : "name-i"}>{name}</h2>
              <HeaderDeskTag entry={entry} />
              <StandingChip standing={standing} />
              {entry.guestProfile?.vipTier ? (
                <Chip tone="accent" tier>
                  VIP
                </Chip>
              ) : null}
              {entry.groupBillingMode === "GROUP_MASTER" ? <Chip>Group</Chip> : null}
            </div>
            <div className="facts">
              <span>
                {entry.id}
                {trip.stays.length > 1 ? ` · stay ${trip.position} of ${trip.stays.length}` : ""}
              </span>
              <span>
                Enquiry <b>{entry.inquiry?.id ?? "—"}</b>
              </span>
              {trip.others.length ? (
                <span>
                  Also this trip{" "}
                  {trip.others.slice(0, 2).map((s, i) => (
                    <span key={s.id}>
                      {i ? ", " : ""}
                      <Link href={bookingHref(s.id)}><StayDates checkIn={s.checkInDate} checkOut={s.checkOutDate} /></Link>
                    </span>
                  ))}
                  {trip.others.length > 2 ? ` and ${trip.others.length - 2} more` : ""}
                </span>
              ) : null}
              <span>
                <StayDates checkIn={entry.checkInDate} checkOut={co} />
                {nights ? <> · <b>{plural(nights, "night")}</b></> : null}
              </span>
              {aptOf.byNo.size ? (
                // An apartment booking names its apartments, never the rooms behind them (2026-11-27).
                <span>
                  <b>
                    {roomNumbers.length
                      ? roomNumbersWord(roomNumbers, aptOf.byNo)
                      : heldRoomsWord || plural(entry.apartmentCount ?? 1, "apartment")}
                  </b>
                  {roomNumbers.length ? "" : heldRoomsWord ? ` · ${roomsActuallyHeld ? "held" : "picked, not held"}` : " · not picked yet"}
                </span>
              ) : (
              <span>
                Rooms <b>{roomNumbers.length || entry.numberOfRooms || "—"}</b>
                {roomNumbers.length
                  ? ` · ${roomNumbers.join(", ")}`
                  : heldRoomsWord
                    ? ` · ${heldRoomsWord} · ${roomsActuallyHeld ? "held" : "picked, not held"}`
                    : " · not yet assigned"}
              </span>
              )}
              <span>{cameInAs}</span>
              <span>
                Custodian <b>{listRow?.custodianName ?? "—"}</b>
              </span>
            </div>
          </div>
          <div className="total">
            {/* The figure opens Charges & payments (2026-10-12) — the breakdown lives there now. */}
            <button
              type="button"
              className="figure money"
              aria-pressed={view === "money"}
              onClick={() => {
                void billingQuery.refetch();
                setView(view === "money" ? "step" : "money", viewing);
              }}
            >
              {money(headline, cur)}
            </button>
            <div className={`kind${fromScreen && stayPrice.unsaved ? " warn-ink" : ""}`}>
              {fromScreen
                ? stayPrice.source === "PICKS"
                  ? `rooms only · ${stayPrice.unsaved ? "picked, not saved" : "indicative"}`
                  : stayPrice.unsaved
                    ? "on the table · not saved"
                    : "on the table · indicative"
                : totalKind}{" "}
              · charges &amp; payments
            </div>
          </div>
    </>
  );
  const gateStatus = (
    <>
          {parked ? (
            <div className="sm ink-2">
              Parked · <b>Resume to continue</b>
            </div>
          ) : sealed ? (
            endedEarly ? (
              <div className="sm stop-ink">
                <b>{sealedHead}</b> — a read-only record
              </div>
            ) : (
              <div className="sm ink-2">{sealedOutcome}</div>
            )
          ) : preconds.length ? (
            // The full list lives in the side panel, numbered (2026-09-25) — the bar says what is
            // next and takes you to it, so the move and the reason for waiting sit together.
            <div className="gate">
              {nextUp ? (
                <button type="button" className="item unmet" onClick={() => goToCard(nextUp.card)}>
                  <Icon name="circle" />
                  <span>
                    Next · <b>{nextUp.n}</b> {nextUp.label}
                  </span>
                </button>
              ) : unmet > 0 ? (
                <div className="item unmet">
                  <Icon name="circle" />
                  <span>{preconds.find((p) => !p.met)?.label}</span>
                </div>
              ) : (
                <div className="item met">
                  <Icon name="check" />
                  <span>everything this step needs is done</span>
                </div>
              )}
            </div>
          ) : viewing < currentOrder ? (
            <span className="meta">The booking is at {STEP_NAMES[currentOrder - 1]}</span>
          ) : (
            <span />
          )}
    </>
  );
  // Reserve's voucher is sent, or not, on its own card (2026-10-29) — not asked twice on that step.
  const dialogs = (
    <>
        <StepMoved note={moved} onClose={closeMoved} />


        {arrivalPickOpen && movingToArrivalTogether ? (
          <ArrivalPickDialog
            stays={[entry, ...together.others].sort((a, b) => together.stayNoOf(a.id) - together.stayNoOf(b.id))}
            stayNoOf={together.stayNoOf}
            busy={arrivalTripMutation.isPending}
            onClose={() => setArrivalPickOpen(false)}
            onMove={(ids) => arrivalTripMutation.mutate(ids)}
          />
        ) : null}
        <CommitDialog
          open={confirmOpen}
          title={reservingTogether ? `Reserve ${together.label.toLowerCase()} together` : "Reserve the booking"}
          caseLines={[<b key="n">{name}</b>, <span key="stay">{entry.id} · <StayDates checkIn={entry.checkInDate} checkOut={entry.checkOutDate} /></span>]}
          lines={[
            ...(reservingTogether ? ["Every stay is reserved with this press, each through its own checks. A stay that cannot be is named and stays at Set up."] : []),
            reservingTogether ? "Each stay's price freezes — the guest is held to it." : fin.indicativeTotal !== null ? `The price freezes at ${money(fin.indicativeTotal, fin.currency)} — the guest is held to it.` : "The price freezes — the guest is held to it.",
            "The rooms lock — no longer offerable to anyone else.",
            "The confirmation voucher is made — nothing is sent; you send it next, or not.",
            "Any later change opens a new pass; it never edits what is frozen.",
          ]}
          confirmLabel="Reserve"
          pending={confirmMutation.isPending}
          onConfirm={() => confirmMutation.mutate()}
          onClose={() => setConfirmOpen(false)}
        />
        <CommitDialog
          open={checkInOpen}
          title="Check in and open the folio"
          caseLines={[<b key="n">{name}</b>, `${entry.id} · ${roomNumbers.length ? roomNumbersWord(roomNumbers, aptOf.byNo) : ""}`]}
          lines={["The folio goes live — from here it can only grow.", "The rooms become occupied and the keys are handed over.", "Charges begin posting against the live folio."]}
          confirmLabel="Check in & go live"
          pending={checkInMutation.isPending}
          onConfirm={() => checkInMutation.mutate()}
          onClose={() => setCheckInOpen(false)}
          waitFor={ageMismatches && !ageMismatchNote.trim() ? "Say why first" : null}
        >
          {ageMismatches ? (
            <div className="field" style={{ marginTop: 10 }}>
              <p className="stop-ink sm" role="alert" style={{ margin: "0 0 6px" }}>
                A date of birth does not fit its guest's row: {ageMismatches.rows.join(", ")}. The best way is to put it right first — the date, a swap of
                the two guests' rows, or the child's age.
              </p>
              <label>Why check them in as they are</label>
              <textarea
                className="input"
                rows={2}
                value={ageMismatchNote}
                placeholder="e.g. booked as six adults, one is a child of four — the party cannot be changed now"
                onChange={(e) => setAgeMismatchNote(e.target.value)}
              />
            </div>
          ) : null}
        </CommitDialog>
        <InquirySummaryDialog
          entry={entry}
          open={summaryOpen && inquiryStepActive}
          busy={advanceMutation.isPending || tripMoveMutation.isPending}
          onClose={() => setSummaryOpen(false)}
          alsoMoving={tripAtInquiry.others}
          stayNoOf={tripAtInquiry.stayNoOf}
          onConfirm={() =>
            tripAtInquiry.combined
              ? tripMoveMutation.mutate(undefined, {
                  onSuccess: (r) => {
                    setSummaryOpen(false);
                    setSelected(2);
                    setMoved({
                      title: "The inquiry is made",
                      from: "Inquiry",
                      to: "Negotiation",
                      who: [name, entry.inquiry?.id ?? entry.id].filter(Boolean).join(" · "),
                      next: `${plural(r.moved.length, "stay")} at Negotiation — set who sleeps where and price each stay, then make the trip's quotation.`,
                    });
                  },
                })
              : advanceMutation.mutate(
              { targetStage: "S2", announce: true },
              {
                onSuccess: () => {
                  setSummaryOpen(false);
                  setMoved({
                    title: "The inquiry is made",
                    from: "Inquiry",
                    to: "Negotiation",
                    who: [name, entry.id].filter(Boolean).join(" · "),
                    next: "Next: set who sleeps where, price the rooms and send the quotation.",
                  });
                },
              },
            )
          }
        />
        <CommitDialog
          open={closeOpen}
          title="Close and seal the record"
          caseLines={[<b key="n">{name}</b>, entry.id]}
          lines={[
            "The booking is closed — the record becomes read-only.",
            "A later correction is added as a new layer, never a change to what is sealed.",
            "Post-stay follow-up passes to the system (feedback, payment follow-up, retention).",
          ]}
          confirmLabel="Close & seal"
          pending={closeMutation.isPending}
          onConfirm={() =>
            // Said in the middle of the screen, as a step move is (2026-10-30).
            closeMutation.mutate(undefined, {
              onSuccess: () =>
                setMoved({
                  title: "The record is closed and sealed",
                  who: [name, entry.id].filter(Boolean).join(" · "),
                  next: "The system sends the feedback request, follows up anything still owed and keeps the record. A payment, a late charge or a tax invoice can still be recorded here.",
                }),
            })
          }
          onClose={() => setCloseOpen(false)}
        />

        {parkOpen ? (
          <Overlay>
            <div
              className="scrim open"
              onClick={(e) => {
                if (e.target !== e.currentTarget || parkBusy) return;
                closePark();
              }}
            >
              <Dialog
                register="commit"
                onClose={parkBusy ? undefined : closePark}
                title={parkExitFlow ? "Park this booking before you leave?" : "Park this booking"}
                caseLines={[<b key="n">{name}</b>, entry.id]}
                footer={
                  <>
                    {parkExitFlow ? (
                      <Button
                        kind="quiet"
                        state={exitLeaving === "plain" ? "working" : parkMutation.isPending || exitLeaving ? "inert" : "default"}
                        workingLabel="Leaving…"
                        onClick={() => {
                          setExitLeaving("plain");
                          const dest = pendingExitRef.current ?? "/bookings";
                          pendingExitRef.current = null;
                          router.push(dest);
                        }}
                      >
                        Leave without parking
                      </Button>
                    ) : (
                      <Button kind="quiet" onClick={() => setParkOpen(false)}>
                        Not now
                      </Button>
                    )}
                    <Button
                      state={parkMutation.isPending || exitLeaving === "park" ? "working" : !parkReason.trim() || exitLeaving ? "inert" : "default"}
                      workingLabel={exitLeaving === "park" ? "Leaving…" : "Parking…"}
                      onClick={() => parkMutation.mutate(undefined)}
                    >
                      {parkExitFlow ? "Park & leave" : "Park"}
                    </Button>
                  </>
                }
              >
                <p className="sm">
                  Parking pauses the booking without losing its place — it stays at {STEP_NAMES[atStep - 1]}, its expiry waits, and it can be resumed any time. Nothing is
                  cancelled or released.
                </p>
                <div className="field">
                  <label htmlFor="park-reason">Reason</label>
                  <textarea
                    id="park-reason"
                    className="input"
                    style={{ height: 72, paddingTop: 8 }}
                    value={parkReason}
                    onChange={(e) => setParkReason(e.target.value)}
                    placeholder="e.g. waiting on the guest to confirm dates"
                    maxLength={500}
                  />
                </div>
              </Dialog>
            </div>
          </Overlay>
        ) : null}
    </>
  );

  if (topLayout) {
    const headerClocks = runningClocks(entry, timersQuery.data?.items ?? [], (paymentStatusQuery.data?.paymentPlan?.plan ?? "FULL") !== "FULL", clock.now);
    // The booking file opens on Charges & payments (2026-10-28, operator: "always make the charges tab
    // be shown in default in all stages"); Booking is a click away.
    const fileTab: FileTabKey = view === "step" || view === "other" || (view === "guests" && !guestsTab) ? "money" : view;
    // Every section done and still no move: what holds it belongs to no section, so nothing on the page
    // would say why. Said where the move would be (2026-11-05, when "Before you move on" went).
    const heldBy = moveReady === false && !viewingPast && !sealed && !inPage && flowItems.every((i) => i.met) ? inherited.filter((p) => !p.met) : [];
    // A step looked back at (from a later step's rail, or a closed booking's) offers the way back to
    // the step the booking is at — the journey line that did this is gone (2026-10-27).
    const backTo = viewingPast && viewing !== currentOrder ? currentOrder : null;
    return (
      <BackendRailSlotContext.Provider value={railSlot}>
        {/* Set up's sections are finished by their own acts — no Done (2026-10-28). */}
        <StepFlow items={flowItems} on={!viewingPast && !sealed} fold={foldDone ? "done" : null} derived={derived} doneBar={!noDoneBar}>
          {/* Two columns from the topbar down (2026-10-27, operator and the boss, after the template: the
              screen divided in two — the work, its head and its bar on the left, with the bell and the
              signed-in person at the left's top right and the move at its foot on the right; the
              booking file on the right from under the date and time to the foot, its clocks first,
              then the stay's dates, nights, rooms and how it came in, then its tabs). */}
          <div className="ws ws-top ws-cols theme-blue">
            <div className="ws-main">
              {/* The head and the step's line stay put under the topbar, at full size; their height is
                  measured onto --ws-head-h so a card scrolled to lands below them. */}
              <div className="ws-topstick" ref={headRef}>
                <div className={`ws-head${endedEarly ? " ended" : ""}`}>
                  {/* One line (2026-10-27, operator's picture): the name, the enquiry's number in the box
                      where the standing chip was, then the booking's number. Leaving goes by the topbar's
                      Bookings tab or Back, which ask about parking as the link here did; the trip's
                      other stays are on the Booking tab. */}
                  <div className="who">
                    <h2 className={nameIsGuest ? undefined : "name-i"}>{name}</h2>
                    {/* The desk's own note to tell same-named guests apart, greyed (2026-11-25). */}
                    <HeaderDeskTag entry={entry} />
                    <span className="refno" title="The enquiry's number">
                      <b>{entry.inquiry?.id ?? "—"}</b>
                    </span>
                    {/* At Inquiry a trip's stays are worked on one page: the enquiry's number alone (2026-11-07). */}
                    {entry.currentStage === "S1" ? null : <StayPicker entry={entry} />}
                    {entry.guestProfile?.vipTier ? (
                      <Chip tone="accent" tier>
                        VIP
                      </Chip>
                    ) : null}
                    {entry.groupBillingMode === "GROUP_MASTER" ? <Chip>Group</Chip> : null}
                  </div>
                  <div className="hacts">
                    {parked ? (
                      <Button kind="secondary" state={unparkMutation.isPending ? "working" : "default"} workingLabel="Resuming…" onClick={() => unparkMutation.mutate()}>
                        Resume
                      </Button>
                    ) : null}
                    {parked && parkTimer ? <span className="meta">parked · expires {fmtDateTime(parkTimer.firesAt, clock.tz)}</span> : null}
                    {/* Hidden for now (2026-10-27, operator: "hide these buttons, I don't think we need it
                        anyway") — Re-enter and Under the hood; flip HEAD_TOOLS to bring them back. */}
                    {HEAD_TOOLS ? (
                      <>
                        <span className="desk-root">
                          <ReEnterMenu entry={entry} />
                        </span>
                        <Button kind="quiet" compact onClick={() => router.push(`${bookingHref(entry.id)}/backend`)}>
                          Under the hood
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>
                <div className="stagebar">
                  <h3>
                    {viewing} · {STEP_NAMES[viewing - 1]}
                    <Help label={`What ${STEP_NAMES[viewing - 1]} is for`}>{STEP_NEEDS[viewing as StepNo]}</Help>
                  </h3>
                  {viewingPast || sealed ? null : <FlowProgress names={sections} onGo={goToCard} />}
                  <span className="stage-right">
                    <span className="also-btns" ref={setAlsoButtons} />
                    <span className="stage-acts" ref={setStageActs} />
                    {/* A parked booking's Resume sits here too — the bar it lived in is gone. */}
                    {parked && !sealed ? forward : null}
                  </span>
                </div>
              </div>

              <div className="canvas">
                {/* What waits for the FOM's answer on this booking, first (2026-11-26). */}
                {!sealed ? (
                  <WaitingForYourAnswer
                    entry={entry}
                    row={listRow}
                    tz={clock.tz}
                    onGo={({ step: to, card }) => {
                      if (to !== viewing) setSelected(to);
                      window.setTimeout(() => goToCardRef.current(card), to !== viewing ? 250 : 0);
                    }}
                  />
                ) : null}
                {entry.earlyDeparture ? (
                  <div className="notice inert">
                    <span className="sm">
                      {/* A departure recorded for a later day is still to come (2026-11-26). */}
                      <b>
                        {hotelToday && entry.earlyDeparture.departureDate.slice(0, 10) > hotelToday ? "Leaves early on" : "Left early on"}{" "}
                        {fmtDay(entry.earlyDeparture.departureDate)}
                      </b>
                    </span>
                  </div>
                ) : null}
                <QuietScreen>
                  {viewingPast ? (
                    sealed ? (
                      sealedNotice
                    ) : (
                      <div className="notice inert">
                        <span className="sm">
                          {`This step was passed on the way to ${STEP_NAMES[currentOrder - 1]} — what it shows is what was decided then; nothing here can be changed. To change it, work from the step the booking is at now.`}
                        </span>
                      </div>
                    )
                  ) : null}
                  {backTo ? (
                    <div className="backto">
                      <Button kind="secondary" compact onClick={() => setSelected(backTo)}>
                        Back to {STEP_NAMES[backTo - 1]}
                      </Button>
                    </div>
                  ) : null}
                  {!sealed ? <ActiveRoomMoves entryId={entry.id} tz={clock.tz} /> : null}
                  {!sealed && !viewingPast ? <FollowNotice entry={entry} /> : null}
                  {!sealed ? <TripFollowPrompt entry={entry} /> : null}
                  <CaseCards
                    entry={entry}
                    step={viewing}
                    events={traceQuery.data?.items ?? []}
                    tz={clock.tz}
                    park={parked ? { reason: listRow?.parkReason ?? null, followUpAt: listRow?.parkFollowUpAt ?? null, lapsesAt: parkTimer?.firesAt ?? null } : null}
                    onResume={parked ? () => unparkMutation.mutate() : undefined}
                    resuming={unparkMutation.isPending}
                  />
                  {roomsInPage ? (
                    <div className="rooms-in-page">
                      <BackToStep name={STEP_NAMES[viewing - 1]} doing="Moving a room" onBack={() => stepPane.close()} />
                      <RoomsTableCard entry={entry} title="The rooms" lead={ROOMS_LEAD} />
                    </div>
                  ) : null}
                  {changeInPage ? (
                    <div className="rooms-in-page">
                      <BackToStep name={STEP_NAMES[viewing - 1]} doing="Changing the dates, rooms or guests" onBack={() => stepPane.close()} />
                      <div className="card">
                        <ChangeConfiguration entry={entry} inPlace onClose={() => stepPane.close()} onDone={() => stepPane.close()} />
                      </div>
                    </div>
                  ) : null}
                  {stepViewInPage ? (
                    <BackToStep name={STEP_NAMES[viewing - 1]} doing={panes.find((p) => p.key === pane)?.label ?? ""} onBack={() => stepPane.close()} />
                  ) : null}
                  <div hidden={roomsInPage || changeInPage}>
                    <AlsoBar buttons={alsoButtons} panel={null} stage={stageActs}>
                      <OtherWaysSlot node={null}>{native}</OtherWaysSlot>
                    </AlsoBar>
                  </div>
                </QuietScreen>
                {/* the old side column's "what runs here" target — kept mounted, not shown */}
                <div ref={setRailSlot} hidden />
              </div>

              {/* No bar at the foot any more (2026-10-28, operator: "eliminate the bottom bar
                  completely") — the step's other ways sit on the step line, what is still to do is
                  the step line's list. What stays is a dock with no height,
                  sticky at the work column's foot: once everything is done the move floats there,
                  in the bottom-right corner, and stays put while the page scrolls. */}
              <div className="move-dock">
                {/* While the booking is being changed (Move a room, Change the dates, rooms or
                    guests) the step's move waits for its own page (2026-10-29). */}
                {moveReady && !inPage ? (
                  <div className="move-float" role="region" aria-label="Move on">
                    {forward}
                  </div>
                ) : moveFirst && !inPage ? (
                  <div className="move-float move-waiting" role="region" aria-label="Move on" title={moveFirst.words}>
                    {forward}
                  </div>
                ) : heldBy.length ? (
                  <div className="move-float move-held" role="status">
                    To move on: {heldBy.map((p) => p.label).join(" · ")}
                  </div>
                ) : null}
              </div>
              {dialogs}
            </div>

            <aside className="file" aria-label="Booking file">
              {/* The file's head: the clocks under the date and time, then the stay — the two dates,
                  the nights, how many rooms, how it came in. No price here (2026-10-27, operator: "remove
                  the indicative price on the top right corner"): it is under Charges › The price. */}
              <div className="fhead">
                <div className="fclocks">
                  {headerClocks.length ? (
                    headerClocks.map(({ t, label }) => <HeaderClock key={t.id} timer={t} label={label} />)
                  ) : (
                    <span className="meta">No clock running</span>
                  )}
                </div>
                <div className="fstay">
                  {together.active || (tripAtInquiry.combined && tripAtInquiry.loaded) ? (
                    <>
                      {[entry, ...(together.active ? together.others : tripAtInquiry.others)]
                        .sort((a, b) => (together.active ? together.stayNoOf(a.id) - together.stayNoOf(b.id) : tripAtInquiry.stayNoOf(a.id) - tripAtInquiry.stayNoOf(b.id)))
                        .map((e) => {
                          const n = nightsOf(e.checkInDate, e.checkOutDate);
                          return (
                            <div key={e.id} className="fstay-row">
                              <b>Stay {together.active ? together.stayNoOf(e.id) : tripAtInquiry.stayNoOf(e.id)}</b>
                              <StayDates checkIn={e.checkInDate} checkOut={e.checkOutDate} />
                              <span className="fstay-n">
                                {n ? plural(n, "night") : e.checkInDate && e.checkOutDate ? "No night" : "No dates yet"} ·{" "}
                                {e.useType === "APARTMENT"
                                  ? e.apartmentCount
                                    ? plural(e.apartmentCount, "apartment")
                                    : "Apartments not set"
                                  : e.numberOfRooms
                                    ? plural(e.numberOfRooms, "room")
                                    : "Rooms not set"}
                              </span>
                            </div>
                          );
                        })}
                      <div className="ffacts-line">
                        <span className="camein">{cameInAs}</span>
                        {entry.inquiry?.deskTag ? <DeskTagText tag={entry.inquiry.deskTag} className="ffacts-tag" /> : null}
                      </div>
                    </>
                  ) : (
                    <>
                      <StayDates checkIn={entry.checkInDate} checkOut={co} />
                      <div className="ffacts-line">
                        <span>
                          {/* Left early with no night slept (2026-11-27): the dates are there, the nights are none. */}
                          <b>{nights ? plural(nights, "night") : entry.checkInDate && co ? "No night slept" : "No dates yet"}</b>
                        </span>
                        <span>
                          {/* An apartment stay counts its apartments, a 2 BHK one (2026-11-25). */}
                          <b>
                            {entry.useType === "APARTMENT"
                              ? entry.apartmentCount
                                ? plural(entry.apartmentCount, "apartment")
                                : "Apartments not set"
                              : roomsCount
                                ? plural(roomsCount, "room")
                                : "Rooms not set"}
                          </b>
                        </span>
                        <span className="camein">{cameInAs}</span>
                        {/* The desk's own tag, on every tab of the file (2026-11-25). */}
                        {entry.inquiry?.deskTag ? <DeskTagText tag={entry.inquiry.deskTag} className="ffacts-tag" /> : null}
                      </div>
                    </>
                  )}
                </div>
              </div>
              <div className="ftabs" role="tablist">
                {(guestsTab ? FILE_TABS_WITH_GUESTS : FILE_TABS).map(([k, label]) => (
                  <button key={k} type="button" role="tab" className="ftab" title={label} aria-selected={fileTab === k} onClick={() => setView(k, viewing)}>
                    <span className="ft-long">{label}</span>
                    <span className="ft-short">{FILE_TAB_SHORT[k]}</span>
                    {k === "details" ? null : k === "guests" ? (
                      guestsRecorded ? (
                        <span className={`tab-n${guestsRecorded.done ? " ok" : " soft-warn"}`}>
                          {guestsRecorded.filled}/{guestsRecorded.total}
                        </span>
                      ) : null
                    ) : (
                      tabCount(k)
                    )}
                  </button>
                ))}
              </div>
              <div className="fbody">
                {fileTab === "guests" ? (
                  <GuestsView entry={entry} />
                ) : fileTab === "details" ? (
                  <DetailsView
                    entry={entry}
                    booker={booker}
                    custodian={listRow?.custodianName ?? null}
                  />
                ) : fileTab === "money" ? (
                  <ChargesView entry={entry} billing={billing ?? null} tz={clock.tz} onPaymentHistory={() => setView("history", viewing, "money")} />
                ) : fileTab === "requests" ? (
                  <RequestsView entry={entry} sealed={sealed} tz={clock.tz} />
                ) : fileTab === "notes" ? (
                  <NotesView entry={entry} tz={clock.tz} />
                ) : fileTab === "docs" ? (
                  <DocumentsView entry={entry} communications={communications ?? []} tz={clock.tz} sealed={sealed} onGo={(n) => gotoStep(n)} />
                ) : (
                  <HistoryView
                    key={lensParam ?? "all"}
                    entry={entry}
                    tz={clock.tz}
                    initialLens={lensParam}
                    onOpenedPass={(stage) => setSelected(stepNoOfStage(stage))}
                  />
                )}
              </div>
            </aside>
          </div>
        </StepFlow>
      </BackendRailSlotContext.Provider>
    );
  }

  return (
    <BackendRailSlotContext.Provider value={railSlot}>
      <div className="ws">
        <div className="ws-head" ref={headRef}>
          {headInner}
        </div>

        <div className={`ws-body${sideFolded ? " side-folded" : ""}`}>
          {/* The column carries the ink down to the gate bar; the nav inside it sticks (2026-09-29). */}
          <div className="rail-col">
          <nav className="rail" aria-label="Journey">
            {PHASES.map(([phase, steps]) => (
              <div key={phase} style={{ display: "contents" }}>
                <div className={`phase${steps.includes(viewing as StepNo) ? " current" : ""}`}>{phase}</div>
                {steps.map((n) => {
                  const cls = [
                    "step",
                    n === viewing && view === "step" ? "current" : n <= atStep || n <= maxReach ? "reached" : "unreachable",
                    BOUNDARY_STEPS.has(n) ? "boundary" : "",
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    <a
                      key={n}
                      className={cls}
                      href={`${bookingHref(entry.id)}?step=${n}`}
                      aria-current={n === viewing && view === "step" ? "step" : undefined}
                      onClick={(e) => {
                        e.preventDefault();
                        gotoStep(n);
                      }}
                    >
                      <span className="n">{n === 9 && sealed ? <Icon name="lock" /> : n}</span>
                      <span>{STEP_NAMES[n - 1]}</span>
                    </a>
                  );
                })}
              </div>
            ))}
            <div className="legend">
              <span>
                <i />
                cannot be undone
              </span>
              <span>
                Pass {entry.segmentNumber ?? 1} ·{" "}
                <a
                  href="#"
                  onClick={(e) => {
                    e.preventDefault();
                    setView("history", viewing);
                  }}
                >
                  {(entry.segmentNumber ?? 1) > 1 ? "prior passes" : "history"}
                </a>
              </span>
              <span className="desk-root rail-legacy" style={{ marginTop: 6 }}>
                <ReEnterMenu entry={entry} />
              </span>
              <span style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                {parked ? (
                  <Button kind="quiet" compact state={unparkMutation.isPending ? "working" : "default"} onClick={() => unparkMutation.mutate()}>
                    Resume
                  </Button>
                ) : parkable ? (
                  <Button
                    kind="quiet"
                    compact
                    onClick={() => {
                      setParkExitFlow(false);
                      setParkOpen(true);
                    }}
                  >
                    Park
                  </Button>
                ) : null}
                <Button kind="quiet" compact onClick={() => router.push(`${bookingHref(entry.id)}/backend`)}>
                  Under the hood
                </Button>
              </span>
              {parked && parkTimer ? <span>parked · expires {fmtDateTime(parkTimer.firesAt, clock.tz)}</span> : null}
            </div>
          </nav>
          </div>

          <div className="canvas">
            <div className="canvas-tabs" role="tablist">
              {/* Two groups (2026-10-12): the step's own tabs, then the booking's five — so on Stay,
                  which carries the most, the five wrap together rather than splitting. */}
              <div className="tabgroup">
              <button type="button" className="tab" role="tab" aria-selected={view === "step" && !pane} onClick={() => (pane ? setPane(null) : setView("step", viewing))}>
                This step
              </button>
              {panes.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  className="tab"
                  role="tab"
                  aria-selected={view === "step" && pane === p.key}
                  title={p.key === "keys" && keysOwed.length ? keysOwed.join(" · ") : undefined}
                  onClick={() => setPane(p.key)}
                >
                  {p.label}
                  {p.key === "keys" && keysOwedCount ? <span className="tab-n stop">{keysOwedCount}</span> : null}
                </button>
              ))}
              {viewingPast || sealed ? null : (
                <button type="button" className="tab" role="tab" aria-selected={view === "other"} onClick={() => setView("other", viewing)}>
                  Other ways
                </button>
              )}
              <button type="button" className="tab" role="tab" aria-selected={view === "details"} onClick={() => setView("details", viewing)}>
                Booking details
              </button>
              </div>
              <div className="tabgroup booking">
                {BOOKING_TABS.map(([k, label]) => (
                  <button key={k} type="button" className="tab" role="tab" aria-selected={view === k} onClick={() => setView(k, viewing)}>
                    {label}
                    {tabCount(k)}
                  </button>
                ))}
              </div>
            </div>

            {entry.earlyDeparture ? (
              <div className="notice inert">
                <span className="sm">
                  <b>Left early on {fmtDay(entry.earlyDeparture.departureDate)}</b> — booked to {fmtDay(entry.earlyDeparture.originalCheckOutDate)} ·{" "}
                  {entry.earlyDeparture.sleptNights} of {plural(entry.earlyDeparture.bookedNights, "night")} slept ·{" "}
                  {entry.earlyDeparture.feeWaived
                    ? "fee waived"
                    : Number(entry.earlyDeparture.feeAmount) > 0
                      ? `fee ${money(entry.earlyDeparture.feeAmount)} on the folio`
                      : "no fee"}
                </span>
              </div>
            ) : null}

            {view === "details" ? (
              <DetailsView
                entry={entry}
                booker={booker}
                custodian={listRow?.custodianName ?? null}
              />
            ) : view === "money" ? (
              <ChargesView entry={entry} billing={billing ?? null} tz={clock.tz} onPaymentHistory={() => setView("history", viewing, "money")} />
            ) : view === "requests" ? (
              <RequestsView entry={entry} sealed={sealed} tz={clock.tz} />
            ) : view === "notes" ? (
              <NotesView entry={entry} tz={clock.tz} />
            ) : view === "docs" ? (
              <DocumentsView entry={entry} communications={communications ?? []} tz={clock.tz} sealed={sealed} onGo={(n) => gotoStep(n)} />
            ) : view === "history" ? (
              <HistoryView
                key={lensParam ?? "all"}
                entry={entry}
                tz={clock.tz}
                initialLens={lensParam}
                onOpenedPass={(stage) => setSelected(stepNoOfStage(stage))}
              />
            ) : null}
            {/* This step and Other ways are the same canvas: the step's own cards here, its other
                ways portalled into the pane below (2026-09-25). The canvas stays mounted while any
                other tab is open (2026-10-12), so a look at Charges & payments never loses what the
                operator has half-typed into the step — the Negotiation table above all. */}
            {/* Explanations on request — every step since 2026-10-20 (the context's default). */}
            <QuietScreen>
            <div hidden={view !== "step" && view !== "other"}>
                <h3>
                  {STEP_NAMES[viewing - 1]}{" "}
                  <span className="need">
                    {view === "other" ? "what else it can do" : pane ? panes.find((p) => p.key === pane)?.label.toLowerCase() : STEP_NEEDS[viewing as StepNo]}
                  </span>
                </h3>
                {viewingPast ? (
                  sealed ? (
                    sealedNotice
                  ) : (
                    <div className="notice inert">
                      <span className="sm">
                        {`This step was passed on the way to ${STEP_NAMES[currentOrder - 1]} — what it shows is what was decided then; nothing here can be changed. To change it, work from the step the booking is at now.`}
                      </span>
                    </div>
                  )
                ) : null}
                <div hidden={view !== "step"}>
                {!sealed ? <ActiveRoomMoves entryId={entry.id} tz={clock.tz} /> : null}
                <CaseCards
                    entry={entry}
                    step={viewing}
                    events={traceQuery.data?.items ?? []}
                    tz={clock.tz}
                    park={parked ? { reason: listRow?.parkReason ?? null, followUpAt: listRow?.parkFollowUpAt ?? null, lapsesAt: parkTimer?.firesAt ?? null } : null}
                    onResume={parked ? () => unparkMutation.mutate() : undefined}
                    resuming={unparkMutation.isPending}
                  />
                </div>
                <StepFlow items={flowItems} on={!viewingPast && !sealed} fold={inquiryStepActive ? "done" : null} derived={derived}>
                  <OtherWaysSlot node={otherSlot}>
                    <div hidden={view !== "step"}>{native}</div>
                  </OtherWaysSlot>
                </StepFlow>
                <div hidden={view !== "other"}>
                  <div ref={setOtherSlot} />

                </div>
            </div>
            </QuietScreen>
            {/* the old side column's "what runs here" target — kept mounted, not shown */}
            <div ref={setRailSlot} hidden />
          </div>

          <SidePanel
            entry={entry}
            sealed={sealed}
            onGo={(n) => gotoStep(n)}
            todo={view === "step" && !viewingPast && !sealed ? flowItems : []}
            todoInherited={view === "step" && !viewingPast && !sealed ? inherited : []}
            onGoToCard={goToCard}
            timers={timersQuery.data?.items ?? []}
            folded={sideFolded}
            onFold={setSideFolded}
            promiseIsForTheRest={(paymentStatusQuery.data?.paymentPlan?.plan ?? "FULL") !== "FULL"}
          />
        </div>

        <div className="gatebar">
          {gateStatus}
          <div className="acts">{forward}</div>
        </div>
        {dialogs}
      </div>
    </BackendRailSlotContext.Provider>
  );
}

/** Who recorded an event, in words — the system is "system", a person is their name. */
function bookerName(row: { inquiry: { travelAgent: { displayName: string } | null; corporateAccount: { displayName: string } | null } | null }): string | null {
  return row.inquiry?.travelAgent?.displayName ?? row.inquiry?.corporateAccount?.displayName ?? null;
}

/* ------------------------------------------------------------------ */

function CommitDialog({
  open,
  title,
  caseLines,
  lines,
  confirmLabel,
  pending,
  onConfirm,
  onClose,
  children,
  waitFor,
}: {
  open: boolean;
  title: string;
  caseLines: ReactNode[];
  lines: string[];
  confirmLabel: string;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
  /** More the act needs, under its lines (2026-11-25: the FOM's words for dates that do not fit). */
  children?: ReactNode;
  /** Why the act waits, when it does. */
  waitFor?: string | null;
}) {
  if (!open) return null;
  return (
    <Overlay>
      <div className="scrim open" onClick={(e) => e.target === e.currentTarget && !pending && onClose()}>
        <Dialog
          register="commit"
          title={title}
          caseLines={caseLines}
          footer={
            <>
              <Button kind="quiet" state={pending ? "inert" : "default"} onClick={onClose}>
                Not yet
              </Button>
              <Button
                className={waitFor ? undefined : "go"}
                icon="lock"
                state={pending ? "working" : waitFor ? "inert" : "default"}
                reason={waitFor ?? undefined}
                workingLabel="Working…"
                onClick={onConfirm}
              >
                {confirmLabel}
              </Button>
            </>
          }
        >
          <p className="sm">This cannot be undone. What becomes binding:</p>
          <ul className="plain-list sm" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
            {lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          {children}
        </Dialog>
      </div>
    </Overlay>
  );
}

function SidePanel({
  entry,
  sealed,
  onGo,
  todo,
  todoInherited,
  onGoToCard,
  timers,
  folded,
  onFold,
  promiseIsForTheRest,
}: {
  entry: EntryDetail;
  sealed: boolean;
  onGo: (step: number) => void;
  todo: FlowItem[];
  todoInherited: Precondition[];
  onGoToCard: (card?: string) => void;
  timers: TimerRecordSummary[];
  folded: boolean;
  onFold: (folded: boolean) => void;
  /** The payment plan is part now, the rest later (or instalments): the promise clock is the rest's. */
  promiseIsForTheRest: boolean;
}) {
  const running = runningClocks(entry, timers, promiseIsForTheRest);
  const dwell = entry.stageDwellRecords?.[0];
  return (
    <FoldingSide folded={folded} onFold={onFold} clocks={running} todo={todo} also={todoInherited}>
      <div>
        <h4>Timers</h4>
        <div className="list">
          {running.length ? (
            running.map(({ t, label }) => <SideTimer key={t.id} timer={t} label={label} />)
          ) : (
            <span className="meta">nothing running</span>
          )}
          {dwell && !sealed ? <StepDwell since={dwell.enteredAt} /> : null}
        </div>
      </div>
      <FlowTodo items={todo} also={todoInherited} onGo={onGoToCard} />
    </FoldingSide>
  );
}

/**
 * The booking's running clocks as the desk names them, soonest first — one list for the side panel
 * and the header (2026-10-27), so the two cannot read a clock differently.
 */
function runningClocks(entry: EntryDetail, timers: TimerRecordSummary[], promiseIsForTheRest: boolean, now: number = Date.now()): Array<{ t: TimerRecordSummary; label: string }> {
  // The housekeeping (H2) and kitchen (H3) handoffs share one clock code; name them apart by
  // the handoff each clock is on, or both read "Housekeeping to accept".
  const handoffTypeById = new Map((entry.handoffs ?? []).map((h) => [h.id, h.handoffType]));
  const labelOf = (t: TimerRecordSummary) => {
    if (t.timerCode === "H2_H3_ACCEPTANCE_W25" && t.entityId) {
      const kind = handoffTypeById.get(t.entityId);
      if (kind === "H3") return "Kitchen to accept";
      if (kind === "H2") return "Housekeeping to accept";
    }
    // On a part-now plan the clock runs until the REST is in — a part payment does not stop it
    // (2026-10-23, operator: "I paid the advance, why didn't the timer stop").
    if (t.timerCode === "ADVANCE_PROMISE_DEADLINE_W38" && promiseIsForTheRest) return "Rest of the advance promised by";
    return timerLabel(t);
  };
  const sorted = timers
    .filter((t) => t.status === "SCHEDULED")
    // The no-show cut-off is not a countdown until its grace starts — the guest's expected
    // arrival (2026-10-29, operator: "no show cut off timer shouldn't show unless the 2 hr mark
    // has been reached"). The arrival card still says when it falls.
    .filter((t) => !t.showsFrom || new Date(t.showsFrom).getTime() <= now)
    .map((t) => ({ t, label: labelOf(t) }))
    .filter((x): x is { t: (typeof timers)[number]; label: string } => !!x.label)
    .sort((a, b) => a.t.firesAt.localeCompare(b.t.firesAt));
  // One reminder per night of the stay: only the next is worth a row (2026-10-13, operator: "why
  // is the night audit timer showing for all the days, instead of just the upcoming date").
  const nightClocks = sorted.filter((x) => x.t.timerCode === "NIGHT_AUDIT_STAY_NIGHT_W37");
  const laterNights = nightClocks.length - 1;
  // One housekeeping clock per room released at check-out, all with one label — they read as the
  // same clock three times (2026-10-26, operator). Each names its room, and rooms due at the same
  // moment share one row: "Rooms 302, 303, 304 cleaned by".
  const roomNumberById = new Map((entry.roomAssignments ?? []).map((a) => [a.roomId, a.room?.roomNumber ?? a.roomId.slice(0, 6)]));
  const cleanGroups = new Map<string, string[]>();
  for (const x of sorted) {
    if (x.t.timerCode !== "HOUSEKEEPING_SLA_W24") continue;
    const at = x.t.firesAt.slice(0, 16);
    const room = (x.t.entityId && roomNumberById.get(x.t.entityId)) || null;
    cleanGroups.set(at, [...(cleanGroups.get(at) ?? []), ...(room ? [room] : [])]);
  }
  const cleanSeen = new Set<string>();
  return sorted
    .filter((x) => x.t.timerCode !== "NIGHT_AUDIT_STAY_NIGHT_W37" || x === nightClocks[0])
    .filter((x) => {
      if (x.t.timerCode !== "HOUSEKEEPING_SLA_W24") return true;
      const at = x.t.firesAt.slice(0, 16);
      if (cleanSeen.has(at)) return false;
      cleanSeen.add(at);
      return true;
    })
    .map((x) => {
      if (x === nightClocks[0] && laterNights > 0) {
        return { ...x, label: `${x.label} · then ${laterNights} more ${laterNights === 1 ? "night" : "nights"}` };
      }
      if (x.t.timerCode === "HOUSEKEEPING_SLA_W24") {
        const rooms = [...new Set(cleanGroups.get(x.t.firesAt.slice(0, 16)) ?? [])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        return { ...x, label: rooms.length ? `${rooms.length > 1 ? "Rooms" : "Room"} ${rooms.join(", ")} cleaned by` : "Room cleaned by" };
      }
      return x;
    })
    .slice(0, 8);
}

/** A trip's other stay's own item at Inquiry, named with its stay. */
function tripItemLabel(n: number, label: string): string {
  if (label === "Preferred room selected") return `Stay ${n}'s rooms chosen`;
  if (label === "Availability searched") return `Stay ${n} · the house asked`;
  if (label === "The guest staying, named") return `Stay ${n} · the guest named`;
  return `Stay ${n} · ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}
