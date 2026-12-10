"use client";
import { createEvent } from "@/lib/api/events";

/**
 * New inquiry — `/bookings/new` (SS03 step 1, "looking is recording"; prototype `screens.new`,
 * `V16.intakeCanvas`, `V16.intakeGate`).
 *
 * The five sections of the boss's journey mockup (2026-10-10), one after another: 1 the guest ·
 * 2 who is asking · 3 the stay — empty and editable here, each folding to a line as the desk
 * moves on to the next — then 4 the house and 5 wrap up, which wait: the house can only answer
 * once the lead exists (the search runs against a booking), and wrap up asks for what is still
 * missing once rooms are chosen there. "Start the inquiry · keep the lead" keeps it and opens
 * the booking, where the house is asked.
 *
 * Every rule of the old intake form (components/desk/inquiry/new-inquiry-form.tsx) is kept here:
 * the phone match, the channel mapping, the agency / company pick with its contact persons and
 * packages, the company context, the child bands, the room-count envelope and the hotel's
 * capacity, the bed stock, the hotel's day and the early guest save. A saved inquiry is changed
 * on the booking itself, section by section (2026-10-12 — the separate edit screen is gone, so
 * the step rail never leaves the desk). The figures that decide anything come from the backend;
 * nothing here adds money up.
 */
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button, Icon } from "@/design-system";
import { useSession } from "@/hooks/use-session";
import { useHotelDay } from "@/hooks/use-hotel-day";
import { usePageTitle } from "@/hooks/use-page-title";
import { getAllowedRoomCounts, getChildPolicy } from "@/lib/api/child-policy";
import { useRoomsFollowParty } from "@/hooks/use-rooms-follow-party";
import { createEntry, getEntry } from "@/lib/api/entries";
import { openReturnStayOnArrival } from "@/components/ds/workspace/return-stay";
import {
  captureCorporateContext,
  createInquiry,
  listRatePackagesLookup,
  lookupCallers,
  type CallerMatch,
  type CoordinatorContact,
  type LookupPartyMatch,
} from "@/lib/api/inquiries";
import { checkBedRequest, listRooms } from "@/lib/api/rooms";
import { bookingHref } from "@/components/ds/ui";
import { fmtStay, money, plural } from "@/lib/ds/format";
import { StayDates } from "@/components/ds/stay-dates";
import { RateSheetCard, type RateChoice } from "@/components/ds/rate-sheet";
import {
  ApartmentCountField,
  ApartmentPlanField,
  IntakeApartmentRates,
  apartmentCountProblem,
  apartmentPlanProblem,
  useApartmentCounts,
  useApartmentPlans,
} from "./s1-apartment";
import type { ApartmentPlan } from "@/lib/api/apartments";
import { STEP_NAMES, STEP_NEEDS } from "@/lib/ds/steps";
import type { EntryDetail } from "@/types/api";
import { Choice, Fact, Facts, FlowProgress, StepCanvas, StepCard, StepFlow, SubTabs, anchorFor, atLeast, numberFlow, revealCard, toastRefusal } from "./kit";
import { useMeasuredVar } from "@/hooks/use-stage-head";
import { ApiError } from "@/lib/api/client";
import {
  BED_ORDER,
  CameInTicks,
  ChildChargeNote,
  CallerLine,
  PartyContacts,
  PartySearch,
  PickList,
  RatePackageField,
  packageWord,
  ReqMark,
  contactsProblem,
  contactsProblemShort,
  partyPersonOf,
  USE_TYPES,
  addNightsIso,
  bedWord,
  channelDef,
  defaultContactFor,
  diffNightsIso,
  digits,
  moreRoomsNeedGuests,
  type ChannelKey,
  type PartyKind,
  type UseTypeKey,
} from "./new-inquiry-parts";
import { Help } from "@/components/ds/help";
import { GuestEmailField } from "@/components/ds/guest-email";
import { linkInquiryEmail, type InboxEmail } from "@/lib/api/inbox";
import { DateInput } from "@/components/ds/date-input";
import { PhoneField } from "@/components/ds/phone-field";
import { PersonName } from "@/components/ds/person-name";
import { DeskTagInput, tidyDeskTag } from "@/components/ds/desk-tag";
import { usePhoneRules } from "@/hooks/use-phone-rules";
import { nationalDigits, problemOfPhone } from "@/lib/ds/phone";
import { fullNameOf, titled } from "@/lib/ds/person";

// The sections the intake asks, as the step's line names them; the house and Wrap up are asked on
// the booking once the lead is kept.
const INTAKE_SECTIONS: Record<string, string> = { caller: "The caller", stay: "The stay" };
// The booking file's tabs, as the booking shows them. Every one opens (2026-10-30, operator: they
// were shut until the lead was kept); before then each says what it holds so far.
type IntakeFileTab = "details" | "money" | "requests" | "notes" | "docs" | "history";
const INTAKE_FILE_TABS: ReadonlyArray<[IntakeFileTab, string, string]> = [
  ["details", "Booking", "Booking"],
  ["money", "Charges & payments", "Charges"],
  ["requests", "Guest requests", "Requests"],
  ["notes", "Notes", "Notes"],
  ["docs", "Documents", "Papers"],
  ["history", "History", "History"],
];

// The guest card is a flow card, so its anchor is the flow's (the focus helper below reads it).
const GUEST_CARD_ID = anchorFor("caller");

/** What one kind of party holds while another tick is on: an accidental tick loses nothing. */
type PartySets = Partial<Record<PartyKind, { party: LookupPartyMatch | null; contacts: CoordinatorContact[]; ratePackageIds: string[]; corpRef: string }>>;

export function NewInquiryCanvas() {
  const router = useRouter();
  // Started from a free night on the house chart (2026-10-12): `?checkIn=&nights=&room=` fill the
  // stay, and the room is carried to the booking, where the house is asked and it is picked.
  const params = useSearchParams();
  const fromChart = useMemo(() => {
    const ci = params.get("checkIn") ?? "";
    const n = parseInt(params.get("nights") ?? "", 10);
    const room = params.get("room")?.trim() || null;
    const by: "type" | "number" = params.get("by") === "number" ? "number" : "type";
    return {
      checkIn: /^\d{4}-\d{2}-\d{2}$/.test(ci) ? ci : null,
      nights: Number.isFinite(n) && n >= 1 && n <= 60 ? String(n) : null,
      room,
      by,
    };
  }, [params]);
  const queryClient = useQueryClient();
  const { session } = useSession();
  // The hotel's day, from the server — never the machine's. Null until it answers.
  const today = useHotelDay()?.today ?? null;
  // The head, measured onto the screen so a card scrolled to lands below it.
  const headRef = useMeasuredVar("--ws-head-h");

  const phoneRules = usePhoneRules();

  /* ---------------------------------------------------------------- how they came in, and who */
  // One section since 2026-11-05 (operator: "i need to combine these two sections"). Nothing ticked
  // is Direct voice: they rang the hotel.
  const [channelKey, setChannelKey] = useState<ChannelKey | null>(null);
  // No default (2026-09-25, operator): the kind of stay is the desk's to pick, like how the
  // booking came in. It used to open on Leisure and a channel then re-filled it, so the field
  // read as answered before anyone had answered it. The intake gate already holds the submit.
  const [useType, setUseType] = useState<string>("");
  const [party, setPartyNow] = useState<LookupPartyMatch | null>(null);
  // Who to ring at the agency or company, first one first. The first is the booking's contact
  // unless someone else is named as arriving.
  const [contacts, setContacts] = useState<CoordinatorContact[]>([]);
  const partyContact = contacts[0] ?? null;
  // Which negotiated package; null resolves the party's default, then the hotel's common one.
  /** Every package ticked, the primary first (2026-11-13). */
  const [ratePackageIds, setRatePackageIds] = useState<string[]>([]);
  // Policy 17 — a company booking records their reference and coordinator before it leaves Inquiry.
  const [corpRef, setCorpRef] = useState("");

  /* ---------------------------------------------------------------- the guest */
  // One Name, split by the backend (2026-11-05). One value for the phone: "+975 17882104".
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  // Their own email in the hotel's mailbox (2026-11-12): linked once the lead is kept.
  const [pickedEmail, setPickedEmail] = useState<InboxEmail | null>(null);
  // The caller (2026-10-12): who rang, which is not always the guest. Title and name can wait for
  // Wrap up; a phone or an email cannot (an OTA booking needs neither).
  const [callerTitle, setCallerTitle] = useState("");
  // The desk's own note to tell same-named guests apart (2026-11-25) — rides on the start.
  const [deskTag, setDeskTag] = useState("");
  const [onWhatsApp, setOnWhatsApp] = useState<boolean | null>(null);
  // A caller found in the caller list (2026-10-27) — never a guest: the guest staying is named at
  // Wrap up. `beforePick` is the form as it stood, so "Not this caller" puts it back.
  const [selectedCaller, setSelectedCaller] = useState<CallerMatch | null>(null);
  const beforePick = useRef<{
    callerTitle: string;
    name: string;
    phone: string;
    email: string;
    onWhatsApp: boolean | null;
    channelKey: ChannelKey | null;
    party: LookupPartyMatch | null;
    contacts: CoordinatorContact[];
    ratePackageIds: string[];
    corpRef: string;
    set: PartySets;
  } | null>(null);
  // Who leads the party on the day. Blank → the agency's contact person, else the guest.
  const [arrivingTitle, setArrivingTitle] = useState("");
  const [arrivingName, setArrivingName] = useState("");
  const [arrivingPhone, setArrivingPhone] = useState("");

  /* ---------------------------------------------------------------- the stay */
  const [checkIn, setCheckIn] = useState(() => fromChart.checkIn ?? "");
  const [checkOut, setCheckOut] = useState("");
  // Nights lead; check-out follows check-in + nights, and a picked check-out sets the nights.
  const [nights, setNights] = useState(() => fromChart.nights ?? "1");
  // Both start at nothing (2026-11-03, operator): the party is asked, never assumed.
  const [rooms, setRooms] = useState("0");
  const [adults, setAdults] = useState("0");
  const [children, setChildren] = useState("0");
  const [ages, setAges] = useState<string[]>([]);
  // "5 King + 2 Twin" — optional, may be partial.
  const [beds, setBeds] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState("");
  // How an apartment is let (2026-11-25): monthly or weekly, beside the dates.
  const [aptPlan, setAptPlan] = useState<ApartmentPlan | "">("");
  // How many apartments the guest wants (2026-11-25, operator): asked in place of the rooms.
  const [aptCount, setAptCount] = useState("");
  // The booking file's open tab — Booking until the desk picks another. A tick, a party or a package
  // picked brings it to Charges › Package (2026-11-05, operator).
  const [fileTab, setFileTab] = useState<IntakeFileTab>("details");
  const [fileSub, setFileSub] = useState("price");
  const showPackage = () => {
    setFileTab("money");
    setFileSub("package");
  };
  // A check-in brought from the house chart is a typed date — the hotel's today never replaces it.
  const checkInDefaulted = useRef(!!fromChart.checkIn);

  /* ---------------------------------------------------------------- channel and party */
  const channel = channelDef(channelKey ?? "DIRECT_VOICE")!;
  const partyKind = channel.party;
  const needsCorp = channel.channel === "CORPORATE";

  // Land the cursor on the search when a tick opens it.
  const focusNext = useRef(false);
  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    document.getElementById(GUEST_CARD_ID)?.querySelector<HTMLElement>("input.input:not([disabled]):not([readonly]):not([type=date])")?.focus();
  }, [channelKey]);

  // A party belongs to one kind — a travel agent must never ride into a company booking. So each kind
  // keeps its own party, people, package and reference while another tick is on (2026-11-05, operator:
  // a box clicked by accident must not lose what was input), and they come back with its tick.
  const partySets = useRef<PartySets>({});
  const movePartyKind = (from: PartyKind | null, to: PartyKind | null) => {
    if (from === to) return;
    if (from) partySets.current = { ...partySets.current, [from]: { party, contacts, ratePackageIds, corpRef } };
    const back = to ? partySets.current[to] : null;
    setPartyNow(back?.party ?? null);
    setContacts(back?.contacts ?? []);
    setRatePackageIds(back?.ratePackageIds ?? []);
    setCorpRef(back?.corpRef ?? "");
  };
  const pickChannel = (k: ChannelKey | null) => {
    const to = channelDef(k ?? "DIRECT_VOICE")?.party ?? null;
    movePartyKind(partyKind, to);
    setChannelKey(k);
    if (to && !partySets.current[to]?.party) focusNext.current = true;
    showPackage();
  };

  // A new party brings its own contact: the first person on file, else the party's own name and number
  // (2026-11-05, operator), and a company its first contract reference (spec §2.6.2). The same party
  // back, with someone just filed on it, keeps what the booking holds.
  const setParty = (p: LookupPartyMatch | null) => {
    setPartyNow(p);
    if (p?.id === party?.id) return;
    setContacts(p ? [defaultContactFor(p)] : []);
    setRatePackageIds([]);
    setCorpRef(p?.contractRefs?.[0] ?? "");
    if (p) showPackage();
  };

  const packagesQuery = useQuery({
    queryKey: ["lookup-rate-packages", partyKind, party?.id],
    queryFn: () =>
      listRatePackagesLookup(session!, partyKind === "TRAVEL_AGENT" ? { travelAgentId: party!.id } : { corporateAccountId: party!.id }),
    enabled: !!session && !!party?.id && !!partyKind,
  });
  const packages = packagesQuery.data?.items ?? null;
  // Preselect the party's default so the choice shown is the one pricing would make anyway.
  useEffect(() => {
    // Nothing is carried over from another party's list; while this one loads, wait.
    if (!party?.id) {
      setRatePackageIds([]);
      return;
    }
    if (!packages) return;
    if (packages.length === 0) {
      setRatePackageIds([]);
      return;
    }
    setRatePackageIds((cur) => {
      const kept = cur.filter((id) => packages.some((p) => p.id === id));
      if (kept.length) return kept;
      const usual = packages.find((p) => p.isDefault)?.id;
      return usual ? [usual] : [];
    });
  }, [party?.id, packages]);
  const chosenPackages = ratePackageIds.map((id) => packages?.find((p) => p.id === id)).filter((p): p is NonNullable<typeof p> => !!p);
  const chosenPackage = chosenPackages[0] ?? null;
  // The rates the booking will be priced on, in words (the Rate package field's own reading).
  const ratesWord = !party
    ? "Published rates"
    : packagesQuery.isLoading
      ? "Reading their packages…"
      : !packages || packages.length === 0
        ? "The hotel's common package"
        : chosenPackages.length > 1
          ? `${packageWord(packages, ratePackageIds, "")} · ${party.displayName}'s packages — ${chosenPackages[0].name} prices any room type not given its own`
          : chosenPackage
          ? `${chosenPackage.name} · ${party.displayName}'s package — ${money(chosenPackage.roomBaseRate, chosenPackage.currency)} a night`
          : `Not chosen — pricing takes ${party.displayName}'s newest package`;

  /* ---------------------------------------------------------------- dates */
  // Check-in defaults to the hotel's today, once; a typed date is never replaced, and the
  // once-only latch keeps the minute poll from resetting it at midnight.
  useEffect(() => {
    if (!today || checkInDefaulted.current) return;
    checkInDefaulted.current = true;
    setCheckIn((cur) => cur || today);
  }, [today]);
  useEffect(() => {
    if (!checkIn) return;
    const n = Math.max(1, parseInt(nights || "1", 10) || 1);
    const next = addNightsIso(checkIn, n);
    if (next) setCheckOut(next);
  }, [checkIn, nights]);
  const onCheckOut = (v: string) => {
    setCheckOut(v);
    if (checkIn && v) {
      const d = diffNightsIso(checkIn, v);
      if (d >= 1) setNights(String(d));
    }
  };
  const checkOutMin = (checkIn && addNightsIso(checkIn, 1)) || today || undefined;
  const stayNights = checkIn && checkOut ? diffNightsIso(checkIn, checkOut) : 0;
  const datesSet = !!checkIn && !!checkOut && stayNights >= 1;
  const checkInPast = !!(today && checkIn && checkIn < today);
  const dateProblem =
    !checkIn && !checkOut
      ? null
      : !checkIn
        ? "put in the check-in as well"
        : !checkOut
          ? "put in the check-out, or the nights"
          : stayNights < 1
            ? "the check-out must be after the check-in"
            : !today
              ? "checking today's date at the hotel…"
              : checkInPast
                ? "the check-in is before today at the hotel"
                : null;

  /* ---------------------------------------------------------------- the party's ages */
  const adultsN = parseInt(adults || "0", 10) || 0;
  const childN = parseInt(children || "0", 10) || 0;
  useEffect(() => {
    setAges((prev) => {
      if (prev.length === childN) return prev;
      const next = prev.slice(0, childN);
      while (next.length < childN) next.push("");
      return next;
    });
  }, [childN]);

  const policyQuery = useQuery({
    queryKey: ["lookup", "child-policy"],
    queryFn: () => getChildPolicy(session!),
    enabled: !!session,
  });
  const policy = policyQuery.data ?? null;
  // The fallbacks only enforce; the note prints no number until the policy has loaded.
  const minAdult = policy?.unaccompaniedMinor.minimumAge ?? 18;
  const maxChildAge = Math.max(0, minAdult - 1);
  const youngMax = policy?.ageBands.youngChildMaxAge ?? 5;
  const childMax = policy?.ageBands.childMaxAge ?? 10;
  const agesComplete =
    childN === 0 || (ages.length === childN && ages.every((a) => a.trim() !== "" && Number(a) >= 0 && Number(a) <= maxChildAge));
  // 11–17 (as configured): a child charged at the adult rate. Gated on the policy having loaded.
  const adultBand = useMemo(() => {
    const out = new Set<number>();
    if (!policy) return out;
    ages.forEach((raw, i) => {
      const n = parseInt(raw || "", 10);
      if (Number.isFinite(n) && n > childMax && n <= maxChildAge) out.add(i);
    });
    return out;
  }, [ages, childMax, maxChildAge, policy]);
  // 18+ (as configured): not a child at all — refused here and by the server.
  const overAge = useMemo(() => {
    const out = new Set<number>();
    ages.forEach((raw, i) => {
      const n = parseInt(raw || "", 10);
      if (Number.isFinite(n) && n >= minAdult) out.add(i);
    });
    return out;
  }, [ages, minAdult]);

  /* ---------------------------------------------------------------- rooms */
  const parsedAges = ages.map((a) => parseInt(a || "", 10)).filter((n) => Number.isFinite(n));
  const envelopeQuery = useQuery({
    queryKey: ["lookup", "allowed-room-counts", adultsN, parsedAges.join(",")],
    queryFn: () => getAllowedRoomCounts(session!, { adults: adultsN, childAges: parsedAges }),
    enabled: !!session && adultsN > 0 && agesComplete,
  });
  const envelope = envelopeQuery.data ?? null;
  const roomRange = envelope?.allowedRoomCounts ?? { min: adultsN > 0 ? 1 : 0, max: adultsN };
  const exceedsHotel = envelope?.exceedsHotelCapacity ?? false;
  const allowedRooms = useMemo(
    () =>
      roomRange.min > 0 && roomRange.max >= roomRange.min ? Array.from({ length: roomRange.max - roomRange.min + 1 }, (_, i) => roomRange.min + i) : [],
    [roomRange.min, roomRange.max],
  );
  const roomsN = parseInt(rooms || "0", 10) || 0;

  /* ---------------------------------------------------------------- beds */
  // The setups and their ceilings come from the live room registry: how many rooms can be made
  // up in each setup (any room can take any setup unless the admin console narrows it).
  const catalogQuery = useQuery({ queryKey: ["rooms"], queryFn: () => listRooms(session!), enabled: !!session });
  const catalog = catalogQuery.data?.items;
  const bedOptions = useMemo(() => {
    const achievable = new Map<string, number>();
    for (const r of catalog ?? []) {
      const setups = r.allowedBedTypes?.length ? r.allowedBedTypes : r.bedType ? [r.bedType] : [];
      for (const t of setups) achievable.set(t, (achievable.get(t) ?? 0) + 1);
    }
    return [...achievable.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => {
        const ia = BED_ORDER.indexOf(a.type);
        const ib = BED_ORDER.indexOf(b.type);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.type.localeCompare(b.type);
      });
  }, [catalog]);
  const bedRequest = useMemo(() => {
    const out: Record<string, number> = {};
    for (const [t, v] of Object.entries(beds)) {
      const n = parseInt(v || "", 10);
      if (Number.isFinite(n) && n > 0) out[t] = n;
    }
    return out;
  }, [beds]);
  const bedSum = Object.values(bedRequest).reduce((a, b) => a + b, 0);
  // Whether the hotel can give every asked setup its own room is the SERVER's check — the same
  // one the booking is refused by on save — so the form never re-derives the rule.
  const bedRequestKey = JSON.stringify(bedRequest);
  const bedCheck = useQuery({
    queryKey: ["bed-request-check", bedRequestKey],
    queryFn: () => checkBedRequest(session!, bedRequest),
    enabled: !!session && bedSum > 0,
    placeholderData: (prev) => prev,
  });
  const bedShortfall =
    bedSum > 0 && bedCheck.data && !bedCheck.data.satisfiable ? { message: bedCheck.data.message ?? "" } : null;
  const bedsOverRooms = bedSum > 0 && bedSum > roomsN;
  const bedsOk = bedSum === 0 || (!bedsOverRooms && !bedShortfall);
  // The bed setup only ever RAISES the room count; a smaller sum is a partial preference.
  useEffect(() => {
    if (bedSum <= 0) return;
    const current = parseInt(rooms || "0", 10) || 0;
    if (bedSum > current && allowedRooms.includes(bedSum)) setRooms(String(bedSum));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bedSum, allowedRooms]);
  // No adults, no rooms: the count goes back to nothing with them.
  useEffect(() => {
    if (adultsN < 1) setRooms("0");
  }, [adultsN]);
  // After the bed effect above, which reads the count from before this answer: this one wins.
  useRoomsFollowParty({ env: envelope, partyEdited: true, rooms: roomsN, bedAsk: bedSum, apply: (n) => setRooms(String(n)) });

  /* ---------------------------------------------------------------- the caller list */
  // Typing a number (or, with no number, an email) lists who has rung with it before — earlier
  // callers and the agencies' and companies' people — never guests (2026-10-27, operator).
  const phoneDigits = nationalDigits(phoneRules, phone);
  const callerQ = phoneDigits.length >= 4 ? phoneDigits : email.trim().includes("@") ? email.trim() : "";
  const [callerTerm, setCallerTerm] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setCallerTerm(callerQ), 350);
    return () => clearTimeout(t);
  }, [callerQ]);
  const callerLookupOn = !selectedCaller && callerTerm.length >= 4;
  const callerQuery = useQuery({
    queryKey: ["desk-callers", callerTerm],
    queryFn: () => lookupCallers(session!, callerTerm),
    enabled: !!session && callerLookupOn,
  });
  const callerMatches = callerLookupOn ? (callerQuery.data?.matches ?? []) : [];

  const adoptCaller = (m: CallerMatch) => {
    beforePick.current = { callerTitle, name, phone, email, onWhatsApp, channelKey, party, contacts, ratePackageIds, corpRef, set: partySets.current };
    setSelectedCaller(m);
    // An agency's or a company's caller is the party itself (2026-10-27, operator): nothing more is
    // asked of the caller, and the contact person is listed with the party.
    const person = partyPersonOf(m);
    setCallerTitle(m.party ? "" : (m.title ?? ""));
    setName(m.party ? "" : fullNameOf(m.firstName, m.lastName));
    const mail = m.party ? (m.party.contactEmail ?? m.email) : m.email;
    if (mail) setEmail(mail);
    if (m.onWhatsApp != null) setOnWhatsApp(m.onWhatsApp);
    // The number on record replaces the fragment typed to find them.
    if (m.phone) setPhone(m.phone);
    if (m.party) {
      // The person at the party; for its own line, the first person on its list.
      movePartyKind(partyKind, m.party.kind);
      if (partyKind !== m.party.kind) setChannelKey(m.party.kind === "TRAVEL_AGENT" ? "AGENT" : "CORPORATE");
      setPartyNow(m.party);
      setContacts([person ?? defaultContactFor(m.party)]);
      if (partyKind !== m.party.kind || party?.id !== m.party.id) {
        setRatePackageIds([]);
        setCorpRef(m.party.contractRefs?.[0] ?? "");
      }
      showPackage();
      toast.success(`${m.kind === "TRAVEL_AGENT" ? "Travel agent" : "Company"} caller — ${m.party.displayName} is filled in`);
    } else {
      toast.success("The caller is filled in from the last time they rang");
    }
  };
  const notThisCaller = () => {
    const b = beforePick.current;
    setSelectedCaller(null);
    if (!b) return;
    beforePick.current = null;
    setCallerTitle(b.callerTitle);
    setName(b.name);
    setPhone(b.phone);
    setEmail(b.email);
    setOnWhatsApp(b.onWhatsApp);
    // What the pick filled goes back too.
    setChannelKey(b.channelKey);
    setPartyNow(b.party);
    setContacts(b.contacts);
    setRatePackageIds(b.ratePackageIds);
    setCorpRef(b.corpRef);
    partySets.current = b.set;
  };

  const fullPhone = phone;
  const phoneBad = problemOfPhone(phoneRules, phone);
  // The caller's name with their title (nobody writes the title into the name now).
  const typedGuestName = titled(callerTitle, name);
  // A typed email the backend would refuse is a blocker here, not a "bad request" after the click.
  const emailBad = email.trim() !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const isOta = channelKey === "OTA";
  // Through an agency or a company nothing is asked of the caller: the party is reached on a contact
  // person's number or email, else its own. Otherwise someone must be reachable from the first call —
  // a phone or an email (not on an OTA booking), and "on WhatsApp?" answered whenever there is a phone.
  const contactsBad = partyKind ? contactsProblem(contacts, phoneRules) : null;
  const partyReached = !!party && (contacts.some((c) => c.phone || c.email?.trim()) || (party.contactNumbers?.length ?? 0) > 0 || !!party.contactEmail);
  const callerReachable = partyKind ? partyReached : !!fullPhone || !!email.trim() || isOta;
  const whatsAppAnswered = !!partyKind || !fullPhone || onWhatsApp !== null;
  const partyWord = partyKind === "TRAVEL_AGENT" ? "the travel agent" : "the company";
  const guestOk = partyKind ? partyReached && !contactsBad : callerReachable && whatsAppAnswered && !emailBad && !phoneBad;

  usePageTitle(party?.displayName || typedGuestName || null, "New inquiry");

  /* ---------------------------------------------------------------- who is arriving */
  const arrivingFallbackName = partyContact ? titled(partyContact.title, partyContact.name) : typedGuestName;
  const arrivingFallbackPhone = partyContact?.phone?.trim() || fullPhone || "";
  const arrivingBad = problemOfPhone(phoneRules, arrivingPhone);
  const arrivingFallbackWord = partyContact?.name?.trim()
    ? `${partyContact.name.trim()}${party ? ` at ${party.displayName}` : ""}`
    : typedGuestName
      ? `${typedGuestName}, the caller`
      : "the caller";

  /* ---------------------------------------------------------------- what stops the save */
  // The company's PO may wait (2026-12-10, operator: "make it optional and ask before the bill") —
  // it is asked before the company's bill. A contact person is still needed.
  const corpComplete = !needsCorp || !!partyContact?.name?.trim();
  // An event (a hall, 2026-12-10) has no rooms: only how many people, and the day.
  const isEvent = useType === "EVENT";
  const partyOk = isEvent
    ? adultsN >= 1
    : adultsN >= 1 && agesComplete && !exceedsHotel && bedsOk && (allowedRooms.length === 0 || allowedRooms.includes(roomsN));
  const partyHow =
    adultsN < 1
      ? "at least one adult"
      : overAge.size > 0
        ? `an age of ${minAdult} or more goes under Adults`
        : !agesComplete
          ? "every child's age"
          : exceedsHotel
            ? "more guests than the hotel can sleep"
            : bedShortfall
              ? "more beds of one kind than the hotel has"
              : bedsOverRooms
                ? "the beds add up to more rooms than the party allows"
                : allowedRooms.length > 0 && !allowedRooms.includes(roomsN)
                  ? "a room count the party allows"
                  : undefined;
  const isApartment = useType === "APARTMENT";
  const aptPlans = useApartmentPlans(isApartment ? checkIn : null, isApartment ? checkOut : null);
  const aptProblem = isApartment ? apartmentPlanProblem(aptPlan, aptPlans.data ?? null) : null;
  const aptCounts = useApartmentCounts(isApartment ? adultsN + childN : 0);
  const aptCountProblem = isApartment && adultsN > 0 ? apartmentCountProblem(aptCount, aptCounts.data ?? null) : null;
  // An apartment's rooms are its apartments', picked on the booking (2026-11-25); how many is asked here.
  const roomsGuestsSet = partyOk && (isEvent ? true : isApartment ? !aptProblem && !!aptCount && !aptCountProblem : roomsN >= 1);

  const saveBlockers: string[] = [];
  // "What kind of stay" opens unanswered, and the backend refuses a booking without one — so the
  // button waits for it rather than sending a request that comes back "invalid".
  if (!useType) saveBlockers.push("what kind of stay it is");
  if (partyKind && !party) saveBlockers.push(partyWord);
  else if (partyKind && !partyReached) saveBlockers.push(`a contact person with a phone or an email — ${party!.displayName} has none on file`);
  else if (!partyKind && !callerReachable) saveBlockers.push("the caller's phone or email");
  else if (!whatsAppAnswered) saveBlockers.push("whether the caller's number is on WhatsApp");
  if (contactsBad) saveBlockers.push(contactsBad);
  if (!partyKind && phoneBad) saveBlockers.push(`the phone: ${phoneBad}`);
  if (arrivingBad) saveBlockers.push(`who is arriving: ${arrivingBad}`);
  if (!partyKind && emailBad) saveBlockers.push("an email address that reads as one — or leave it empty");
  if (!corpComplete) saveBlockers.push("a contact person at the company");
  if (!partyOk && partyHow) saveBlockers.push(partyHow);
  if (dateProblem) saveBlockers.push(dateProblem);
  if (aptCountProblem) saveBlockers.push(aptCountProblem);
  if (aptProblem) saveBlockers.push(aptProblem);

  /* ---------------------------------------------------------------- the save */
  const [navigating, setNavigating] = useState(false);
  // "Add a return stay" keeps the lead the same way, and the booking opens with its box up (2026-11-03).
  const returnStayNext = useRef(false);
  // A retry after a refused entry reuses the inquiry already made, so a refusal never leaves
  // a second lead behind for the same guest and the same request.
  const madeInquiry = useRef<{ key: string; id: string } | null>(null);
  // A confirmed duplicate (Policy 12): the booking it clashes with, and the FOM's way through —
  // a deliberate second booking goes ahead with a reason on record (2026-09-18).
  const [dupe, setDupe] = useState<{ entryId: string | null } | null>(null);
  const [dupeKind, setDupeKind] = useState<"ACKNOWLEDGE" | "DISMISS">("ACKNOWLEDGE");
  const [dupeReason, setDupeReason] = useState("");
  const dupeResolution = useRef<{ resolution: "ACKNOWLEDGE" | "DISMISS"; reason: string } | null>(null);
  const fomHere = atLeast(session?.actorLevel, "L2");

  const run = useMutation({
    mutationFn: async (): Promise<EntryDetail> => {
      if (!session) throw new Error("Not signed in");
      const a = Math.max(1, adultsN);
      const c = Math.max(0, childN);
      const agesOut = c > 0 && parsedAges.length === c ? parsedAges : undefined;

      // The guest staying is named at Wrap up (2026-10-12). The caller list finds callers, never a
      // guest (2026-10-27), so nothing names one here.
      const guestProfileId: string | null = null;
      const inquiryBody = {
        guestProfileId,
        // Through an agency or a company the party is the caller; the backend records it so.
        caller: partyKind
          ? null
          : {
              title: callerTitle || null,
              name: name.trim() || null,
              phone: fullPhone || null,
              email: email.trim() || null,
              onWhatsApp: fullPhone ? onWhatsApp : null,
            },
        partyContacts: partyKind ? contacts : undefined,
        sourceChannel: channel.channel,
        cameInAs: channel.cameInAs,
        notes: notes.trim() || undefined,
        deskTag: tidyDeskTag(deskTag) || null,
        proposedCheckIn: checkIn || undefined,
        proposedCheckOut: checkOut || undefined,
        travelAgentId: partyKind === "TRAVEL_AGENT" ? (party?.id ?? null) : null,
        corporateAccountId: partyKind === "CORPORATE" ? (party?.id ?? null) : null,
        ratePackageId: party?.id ? (ratePackageIds[0] ?? null) : null,
        ratePackageIds: party?.id ? ratePackageIds : null,
        ...(dupeResolution.current ? { duplicateResolution: dupeResolution.current } : {}),
      };
      const key = JSON.stringify(inquiryBody);
      let inquiryId = madeInquiry.current?.key === key ? madeInquiry.current.id : null;
      if (!inquiryId) {
        const inquiry = await createInquiry(session, inquiryBody);
        inquiryId = inquiry.id;
        madeInquiry.current = { key, id: inquiryId };
      }
      if (pickedEmail) {
        // Best effort: the lead is kept either way, and the email can be picked on the booking.
        await linkInquiryEmail(session, inquiryId, pickedEmail.messageId).catch((e) =>
          toastRefusal(e, "The lead is kept, but their email could not be linked — pick it on the booking"),
        );
      }
      if (needsCorp) {
        await captureCorporateContext(session, inquiryId, {
          corporateClientRef: corpRef.trim() || null,
          // For a company the contact person IS the coordinator — named once, not twice.
          corporateCoordinator: partyContact?.name?.trim() ?? "",
        });
      }
      // An event of its own (2026-12-10): the enquiry, then the event booking; its hall, days and
      // meals are worked on the event's page.
      if (useType === "EVENT") {
        const who = partyKind ? (party?.displayName ?? "") : name.trim();
        const made = await createEvent(session, { inquiryId, title: notes.trim() ? notes.trim().slice(0, 120) : `Event${who ? ` for ${who}` : ""}`, people: a + c });
        madeInquiry.current = null;
        return getEntry(session, made.entryId);
      }
      // The booking's contact: who is arriving when named; else the agency's person; else the
      // guest. The party's email only rides along with the party's own person.
      const overridden = arrivingName.trim() !== "";
      const entry = await createEntry(session, {
        inquiryId,
        useType,
        guestProfileId: guestProfileId ?? undefined,
        checkInDate: checkIn || undefined,
        checkOutDate: checkOut || undefined,
        guestCount: a + c,
        adultCount: a,
        childCount: c,
        childAges: agesOut,
        numberOfRooms: isApartment ? 1 : Math.max(1, roomsN),
        bedTypeRequest: !isApartment && bedSum > 0 ? bedRequest : undefined,
        apartmentPlan: isApartment ? aptPlan || null : undefined,
        apartmentCount: isApartment && aptCount ? Number(aptCount) : undefined,
        otaSource: channel.channel === "OTA",
        contactPersonName: (titled(arrivingTitle, arrivingName) || arrivingFallbackName) || undefined,
        contactPersonPhone: (arrivingPhone || arrivingFallbackPhone) || undefined,
        contactPersonEmail: (!overridden && partyContact?.email?.trim()) || undefined,
      });
      madeInquiry.current = null;
      return entry;
    },
    onSuccess: (entry) => {
      const id = entry.id;
      for (const k of [["entry", id], ["entries"], ["desk-bookings"], ["entry-trace", id], ["entry-timers", id], ["inquiry", entry.inquiryId]]) {
        void queryClient.invalidateQueries({ queryKey: k });
      }
      // Warm the booking while the route loads, with the house's answer already in it.
      if (session) void queryClient.prefetchQuery({ queryKey: ["entry", id], queryFn: () => getEntry(session, id) });
      toast.success(`${id} kept · the lead is on record`);
      setNavigating(true);
      if (returnStayNext.current) openReturnStayOnArrival(id);
      // The house is asked as the booking opens — no second press of Ask the house.
      router.push(
        entry.kind === "EVENT"
          ? `/bookings/${id}`
          : fromChart.room ? `${bookingHref(id, 1)}&room=${encodeURIComponent(fromChart.room)}&by=${fromChart.by}` : `${bookingHref(id, 1)}&ask=1`,
      );
    },
    onError: (e) => {
      const body = e instanceof ApiError ? e.body : undefined;
      if (body?.blockingCondition === "DUPLICATE_INQUIRY_CONFIRMED") {
        const det = (body.details ?? {}) as { conflictingEntryId?: string };
        setDupe({ entryId: det.conflictingEntryId ?? null });
        dupeResolution.current = null;
        return;
      }
      toastRefusal(e, "The inquiry could not be started");
    },
  });
  const busy = run.isPending || navigating;

  // A contact whose phone or email does not read as one names itself on the list too (2026-11-25).
  const contactsShort = partyKind ? contactsProblemShort(contacts, phoneRules) : null;
  const guestLineLabel = partyKind
    ? (contactsShort ?? `${partyWord === "the company" ? "The company" : "The travel agent"}, and who to ring`)
    : "The caller · a phone or an email";
  // The checklist, in the order the page is worked; the side panel numbers it onto the cards
  // (2026-09-25 — it sat at the foot of the page as a bare list). The house is asked on the
  // booking, once the lead is kept, so that item belongs to the booking's own list.
  // In the order of the boss's journey mockup (2026-10-10): the guest first, then who is asking,
  // then the stay.
  const flowItems = numberFlow([
    { label: guestLineLabel, met: guestOk, card: "caller" },
    { label: "Use type", met: !!useType, card: "caller" },
    ...(needsCorp ? [{ label: "A contact person at the company", met: corpComplete, card: "caller" }] : []),
    { label: "Dates set", met: datesSet && !dateProblem, card: "stay" },
    { label: isApartment ? "Guests, how many apartments, and how they are let" : "Rooms and guests set", met: roomsGuestsSet, card: "stay" },
  ], { bySection: true });
  const nextUp = flowItems.find((i) => !i.met) ?? null;
  const goToCard = (card?: string) => {
    if (!card) return;
    const el = document.getElementById(anchorFor(card));
    if (el) revealCard(el);
  };

  const primaryLabel = "Done · Start the inquiry";
  const saveReason = saveBlockers.length ? `first: ${saveBlockers.join(" · ")}` : null;

  /* ---------------------------------------------------------------- render */
  // The stage-template layout, as the booking's Inquiry step has it (2026-10-27, operator: "I
  // refreshed and it turned back to the old UI" — this screen still had the side panel): the clocks
  // and the facts in the header, the journey and the sections as lines under it, the sections on the
  // left, the booking file on the right, and where the step stands in the bar at the foot.
  const callerName = typedGuestName;
  const useTypeWord = useType ? (USE_TYPES.find(([k]) => k === useType)?.[1] ?? useType) : null;
  return (
    <StepFlow items={flowItems} on fold="on-move" confirm>
    <div className="ws ws-top ws-cols theme-blue">
      {/* Two columns from the topbar down, as on the booking (2026-10-27): the work on the left with
          its head and its bar, the file on the right with the stay's facts above its tabs. */}
      <div className="ws-main">
      <div className="ws-topstick" ref={headRef}>
        <div className="ws-head">
          {/* One line, as on the booking: the enquiry's number comes once the lead is kept. */}
          <div className="who">
            <h2 className="ink-2">
              New inquiry
              <Help label="About a new inquiry">There is no other way to see whether rooms are free: looking is recording. The lead is kept — taken or not.</Help>
            </h2>
            <span className="refno" title="The enquiry's number is given once the lead is kept">
              <b className="ink-3">—</b>
            </span>
          </div>
        </div>
        <div className="stagebar">
          <h3>
            1 · {STEP_NAMES[0]}
            <Help label={`What ${STEP_NAMES[0]} is for`}>{STEP_NEEDS[1]}</Help>
          </h3>
          <FlowProgress names={INTAKE_SECTIONS} onGo={goToCard} />
        </div>
      </div>

        <div className="canvas">
          <StepCanvas past={false}>
              <div className="stack">
                {fromChart.room || fromChart.checkIn ? (
                  <p className="chart-from">
                    <b>From the house chart</b>
                    {fromChart.room ? <> · Room {fromChart.room}{fromChart.by === "number" ? " itself, by number" : " · by its room type"}</> : null}
                    {fromChart.checkIn ? <> · <StayDates checkIn={fromChart.checkIn} checkOut={addNightsIso(fromChart.checkIn, Math.max(1, parseInt(fromChart.nights ?? "1", 10)))} /></> : null}
                    <span> — fill in the caller; the room is picked on the booking, once the house is asked</span>
                  </p>
                ) : null}
                {/* ------------------------------------------------ the caller */}
                {/* One section since 2026-11-05 (operator: "i need to combine these two sections"): how
                    they came in as ticks (none is Direct voice), then either the caller, or, through
                    an agency or a company, a search by name and its contact persons, with nothing
                    more asked of the caller. The guest STAYING is named at Wrap up. */}
                <StepCard
                  flow="caller"
                  title="The caller"
                  summary={
                    <>
                      <b>{party ? party.displayName : typedGuestName || "name to come"}</b>
                      {party ? (
                        contacts.length ? <> · {contacts.map((c) => titled(c.title, c.name)).join(", ")}</> : null
                      ) : (
                        <>
                          {fullPhone ? <> · {fullPhone}{onWhatsApp === true ? " · on WhatsApp" : onWhatsApp === false ? " · not on WhatsApp" : ""}</> : null}
                          {email.trim() ? <> · {email.trim()}</> : null}
                        </>
                      )}
                      <> · {channel.label}</>
                      {pickedEmail ? <> · replying in their email</> : null}
                      {chosenPackage ? <> · {chosenPackage.name}</> : party ? null : <> · published rates</>}
                      {useType ? <> · {USE_TYPES.find(([k]) => k === useType)?.[1] ?? useType}</> : null}
                      {needsCorp && corpRef.trim() ? <> · {corpRef.trim()}</> : null}
                    </>
                  }
                >
                  <div className="form2">
                    <div className="wide">
                      <CameInTicks value={channelKey} onChange={pickChannel} />
                    </div>
                    <div className="wide">
                      <GuestEmailField
                        thread={pickedEmail}
                        suggest={email.trim() || party?.displayName || undefined}
                        onPick={(m) => {
                          setPickedEmail(m);
                          // A direct caller with no email typed yet: theirs is the one they wrote from.
                          if (!partyKind && !email.trim() && m.fromAddress) setEmail(m.fromAddress);
                        }}
                        onClear={() => setPickedEmail(null)}
                      />
                    </div>

                    {selectedCaller && partyKind ? (
                      <div className="wide bind bound" style={{ display: "grid", gap: 6 }}>
                        <span className="sm" style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                          <Icon name="check" /> <CallerLine caller={selectedCaller} />
                        </span>
                        <div className="row-acts">
                          <Button kind="quiet" compact onClick={notThisCaller}>
                            Not this caller
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    {partyKind ? (
                      <div className={`wide caller-party${party ? "" : " solo"}`}>
                        <div className="caller-party-who">
                          <PartySearch kind={partyKind} party={party} setParty={setParty} />
                          {party ? <PartyContacts kind={partyKind} party={party} setParty={setParty} contacts={contacts} setContacts={setContacts} /> : null}
                          {!party ? <span className="hint warn-ink">search {partyWord} by name</span> : null}
                          {party && !partyReached ? (
                            <span className="hint stop-ink">{party.displayName} has no phone or email on file — add a contact person with one</span>
                          ) : null}
                        </div>
                        {party ? (
                          <div className="caller-party-rate">
                            <RatePackageField
                              packages={packages}
                              loading={packagesQuery.isLoading}
                              values={ratePackageIds}
                              onChange={(ids) => {
                                setRatePackageIds(ids);
                                showPackage();
                              }}
                              word="The hotel's common package"
                            />
                            {needsCorp ? (
                              <div className="field">
                                <label>
                                  Their PO or authorisation
                                  <Help label="About the PO">
                                    The company&rsquo;s purchase order or approval number. It prints on their tax invoice. Leave it if they have none
                                    yet — it is asked before their bill.
                                  </Help>
                                </label>
                                {(party.contractRefs ?? []).length > 0 ? (
                                  <select className="input" value={corpRef} onChange={(e) => setCorpRef(e.target.value)}>
                                    <option value="">— pick their reference —</option>
                                    {(party.contractRefs ?? []).map((r) => (
                                      <option key={r} value={r}>
                                        {r}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <input className="input" value={corpRef} placeholder="PO, account or authorisation" onChange={(e) => setCorpRef(e.target.value)} />
                                )}
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <>
                        <div className="field">
                          <label>
                            Phone
                            {/* Either one will do, so the empty one stops asking once the other is in. */}
                            {!isOta && (fullPhone || !email.trim()) ? <ReqMark /> : null}
                            <Help label="About the phone">Typing it finds who has rung with it before — a caller, or an agency&rsquo;s or a company&rsquo;s person.</Help>
                          </label>
                          <PhoneField value={phone} onChange={setPhone} />
                          {!callerReachable ? <span className="hint stop-ink">a phone or an email is needed to start</span> : null}
                        </div>
                        <div className="field">
                          <label>
                            Email
                            {!isOta && (email.trim() || !fullPhone) ? <ReqMark /> : null}
                            <Help label="About the email">Optional when there is a phone. With no phone, typing it finds who has rung with it before.</Help>
                          </label>
                          <input className="input" type="email" value={email} placeholder="name@example.com" onChange={(e) => setEmail(e.target.value)} />
                          {emailBad ? (
                            <span className="hint stop-ink">that does not read as an email address</span>
                          ) : !callerReachable ? (
                            <span className="hint stop-ink">or the email</span>
                          ) : null}
                        </div>
                        {fullPhone ? (
                          <div className="wide field">
                            <label>
                              On WhatsApp?
                              <Help label="About WhatsApp">The quote and the confirmation can go there.</Help>
                            </label>
                            <Choice
                              options={[
                                ["YES", "Yes"],
                                ["NO", "No"],
                              ]}
                              value={onWhatsApp === null ? null : onWhatsApp ? "YES" : "NO"}
                              onChange={(v) => setOnWhatsApp(v === "YES")}
                            />
                            {onWhatsApp === null ? <span className="hint warn-ink">ask them</span> : null}
                          </div>
                        ) : null}
                        {callerMatches.length > 0 ? (
                          <div className="wide">
                            <PickList
                              head={`${callerMatches.length === 1 ? "Someone has" : "People have"} rung with this ${callerTerm.includes("@") ? "email" : "number"} before`}
                              rows={callerMatches.map((m) => ({ key: m.key, main: <CallerLine caller={m} />, onPick: () => adoptCaller(m) }))}
                            />
                          </div>
                        ) : null}
                        {selectedCaller ? (
                          <div className="wide bind bound" style={{ display: "grid", gap: 6 }}>
                            <span className="sm" style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
                              <Icon name="check" /> <CallerLine caller={selectedCaller} />
                            </span>
                            <div className="row-acts">
                              <Help label="About the caller found">
                                Only the caller is filled in. The guest staying is named at Wrap up, where the guests this caller brought before come first.
                              </Help>
                              <Button kind="quiet" compact onClick={notThisCaller}>
                                Not this caller
                              </Button>
                            </div>
                          </div>
                        ) : null}
                        <div className="wide">
                          <PersonName
                            title={callerTitle}
                            name={name}
                            onTitle={setCallerTitle}
                            onName={setName}
                            namePlaceholder="can wait for Wrap up"
                            tag={{ value: deskTag, onChange: setDeskTag }}
                          />
                        </div>
                      </>
                    )}

                    {partyKind ? (
                      <div className="wide caller-tag-row">
                        <DeskTagInput value={deskTag} onChange={setDeskTag} />
                      </div>
                    ) : null}
                    <div className="wide field">
                      <label>What kind of stay</label>
                      <Choice
                        options={USE_TYPES}
                        value={useType as UseTypeKey}
                        onChange={(v) => setUseType(v)}
                      />
                      {useType === "APARTMENT" ? (
                        <Help label="About an apartment stay">Let by the month or the week, asked with the dates. The apartments themselves are chosen in The house, on the booking.</Help>
                      ) : useType === "CONFERENCE" ? (
                        <Help label="About a conference">The rooms for a conference. Its hall is its own booking: on the booking, Change booking › Add an event.</Help>
                      ) : useType === "EVENT" ? (
                        <Help label="About an event">A hall and its meals and refreshments, no rooms: a meeting, a wedding lunch, a birthday dinner. The booking opens on the event&rsquo;s page, where its days, hall and programme are set. The note below becomes its name.</Help>
                      ) : null}
                    </div>
                  </div>
                </StepCard>

                {/* ------------------------------------------------ the stay */}
                <StepCard
                  title="The stay"
                  flow="stay"
                  flowAfter="caller"
                  flowAfterOnly
                  doneAction={{
                    label: primaryLabel,
                    onClick: () => {
                      returnStayNext.current = false;
                      run.mutate();
                    },
                    state: busy ? "working" : saveReason ? "inert" : "default",
                    title: saveReason ?? undefined,
                    workingLabel: navigating ? "Opening the booking…" : "Keeping the lead…",
                  }}
                  summary={
                    <>
                      {datesSet ? <StayDates checkIn={checkIn} checkOut={checkOut} /> : <b>no dates</b>}
                      {datesSet ? <> · {plural(stayNights, "night")}</> : null} · {plural(adultsN, "adult")}
                      {childN > 0 ? <>, {plural(childN, "child", "children")}{agesComplete ? ` (${ages.join(", ")})` : ""}</> : null} ·{" "}
                      {isApartment ? (aptCount ? plural(Number(aptCount), "apartment") : "apartments not said") : plural(roomsN, "room")}
                      {bedSum > 0 ? <> · {Object.entries(bedRequest).map(([t, n]) => `${n} ${bedWord(t)}`).join(" + ")} asked</> : null}
                    </>
                  }
                >
                  <div className="form3">
                    <div className="field">
                      <label>Check-in</label>
                      <DateInput
                        className={`input${checkInPast ? " invalid" : ""}`}
                        value={checkIn}
                        min={today ?? undefined}
                        onChange={(e) => setCheckIn(e.target.value)}
                        onBlur={() => {
                          if (today && checkIn && checkIn < today) setCheckIn(today);
                        }}
                      />
                      {dateProblem ? (
                        <span className="hint warn-ink">{dateProblem}</span>
                      ) : !today ? (
                        <span className="hint">checking today&rsquo;s date at the hotel…</span>
                      ) : null}
                    </div>
                    {/* The nights sit between the two dates, as on the boss's mockup (2026-10-10). */}
                    <div className="field">
                      <label>
                        Nights
                        <Help label="About nights">The check-out follows.</Help>
                      </label>
                      <input
                        className="input"
                        inputMode="numeric"
                        value={nights}
                        placeholder="1"
                        onChange={(e) => setNights(digits(e.target.value))}
                      />
                    </div>
                    <div className="field">
                      <label>Check-out</label>
                      <DateInput
                        className="input"
                        value={checkOut}
                        min={checkOutMin}
                        onChange={(e) => onCheckOut(e.target.value)}
                        onBlur={() => {
                          if (checkIn && checkOut && diffNightsIso(checkIn, checkOut) < 1) onCheckOut(addNightsIso(checkIn, 1));
                        }}
                      />
                    </div>
                    <div className="field">
                      <label>Adults{adultsN < 1 ? <ReqMark /> : null}</label>
                      <input
                        className="input"
                        inputMode="numeric"
                        value={adults}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => setAdults(digits(e.target.value).replace(/^0+(?=\d)/, ""))}
                      />
                    </div>
                    <div className="field">
                      <label>
                        Children
                        <Help label="About children">Under {policy ? minAdult : "the adult age"}.</Help>
                      </label>
                      <input
                        className="input"
                        inputMode="numeric"
                        value={children}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => setChildren(digits(e.target.value, 2).replace(/^0+(?=\d)/, ""))}
                      />
                    </div>
                    {isApartment ? (
                      <>
                        <ApartmentCountField count={aptCount} guests={adultsN + childN} follow={adultsN > 0} onCount={setAptCount} />
                        <ApartmentPlanField
                          checkIn={checkIn}
                          checkOut={checkOut}
                          plan={aptPlan}
                          onPlan={(p) => {
                            setAptPlan(p);
                            // The packages' weekly and monthly rates on the right (2026-11-25, operator).
                            if (p) {
                              setFileTab("money");
                              setFileSub("package");
                            }
                          }}
                        />
                      </>
                    ) : isEvent ? null : (
                    <div className="field">
                      <label>
                        Rooms{roomsN < 1 ? <ReqMark /> : null}
                        <Help label="About the room count">
                          {envelope
                            ? `Starts at two guests to a room. ${roomRange.min === roomRange.max ? roomRange.min : `${roomRange.min}–${roomRange.max}`} for ${plural(envelope.chargeableOccupants, "chargeable guest")}, up to ${envelope.maxCapacityUsed} a room. The room type is ours to pick.`
                            : "A count — the room type is ours to pick."}
                        </Help>
                      </label>
                      <select
                        className="input"
                        value={rooms}
                        disabled={allowedRooms.length === 0}
                        onChange={(e) => setRooms(e.target.value)}
                      >
                        {/* A count not on the list reads as not chosen: a select would show its first option instead. */}
                        {allowedRooms.includes(roomsN) ? null : <option value={rooms} hidden={allowedRooms.length > 0}>—</option>}
                        {allowedRooms.map((n) => (
                          <option key={n} value={String(n)}>
                            {plural(n, "room")}
                          </option>
                        ))}
                        {/* The next counts, shut, saying what they need (2026-10-28). */}
                        {envelope && allowedRooms.length
                          ? moreRoomsNeedGuests(roomRange.max, envelope.hotelRoomCount, childMax + 1).map((o) => (
                              <option key={o.n} value={String(o.n)} disabled>
                                {o.label}
                              </option>
                            ))
                          : null}
                      </select>
                      {exceedsHotel && envelope ? (
                        <span className="error">
                          <Icon name="alert" />
                          This party cannot be put up: {plural(envelope.chargeableOccupants, "chargeable guest")}, and the hotel&rsquo;s{" "}
                          {plural(envelope.hotelRoomCount, "room")} sleep at most {envelope.hotelMaxOccupants}. Make the party smaller or split the booking.
                        </span>
                      ) : (
                        envelope ? null : adultsN < 1 ? (
                          <span className="hint">put in the adults first</span>
                        ) : !agesComplete ? (
                          <span className="hint">put in every child&rsquo;s age first</span>
                        ) : null
                      )}
                    </div>
                    )}
                    {childN > 0 ? (
                      <div className="wide field">
                        <label>Their age{childN === 1 ? "" : "s"}</label>
                        <div className="row-acts" style={{ alignItems: "flex-start" }}>
                          {ages.map((a, i) => {
                            const over = overAge.has(i);
                            const band = !over && adultBand.has(i);
                            return (
                              <span key={i} style={{ display: "grid", gap: 3, justifyItems: "start" }}>
                                <input
                                  className={`input narrow${over ? " invalid" : ""}`}
                                  style={band ? { borderColor: "var(--warning)" } : undefined}
                                  inputMode="numeric"
                                  aria-label={`Child ${i + 1}'s age`}
                                  aria-invalid={over || undefined}
                                  placeholder={`#${i + 1}`}
                                  value={a}
                                  onChange={(e) => {
                                    const v = digits(e.target.value);
                                    setAges((prev) => prev.map((x, j) => (j === i ? v : x)));
                                  }}
                                />
                                {over ? (
                                  <span className="meta" style={{ color: "var(--danger)" }}>
                                    an adult
                                  </span>
                                ) : band ? (
                                  <span className="meta warn-ink">adult rate</span>
                                ) : null}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    ) : null}
                    <div className="wide">
                      <ChildChargeNote
                        ages={childN > 0 ? ages : []}
                        adultBand={childN > 0 ? adultBand : new Set()}
                        overAge={childN > 0 ? overAge : new Set()}
                        loaded={!!policy}
                        youngMax={youngMax}
                        childMax={childMax}
                        minAdult={minAdult}
                        adultMealPercent={policy?.mealPricing.adultPercent ?? null}
                        childMealPercent={policy?.mealPricing.childPercent ?? null}
                      />
                    </div>
                    {bedOptions.length && !isApartment && !isEvent ? (
                      <div className="wide field">
                        <label>
                          Beds asked for · optional
                          <Help label="About the beds asked for">
                            A tally — which room is which is settled on the table at Negotiation, where it is shared out from this ask.
                          </Help>
                        </label>
                        <div className="row-acts">
                          {bedOptions.map(({ type, count }) => (
                            <span
                              key={type}
                              className="chip count-in"
                              title={`The hotel can set up at most ${count} ${bedWord(type)} room${count === 1 ? "" : "s"}`}
                            >
                              {bedWord(type)}
                              <span className="qual">up to {count}</span>
                              <input
                                className="input"
                                inputMode="numeric"
                                placeholder="0"
                                aria-label={`${bedWord(type)} rooms asked for`}
                                value={beds[type] ?? ""}
                                onChange={(e) => {
                                  const v = digits(e.target.value, 2);
                                  setBeds((prev) => ({ ...prev, [type]: v }));
                                }}
                              />
                            </span>
                          ))}
                        </div>
                        {bedShortfall ? (
                          <span className="error">
                            <Icon name="alert" />
                            The hotel cannot set up these beds — {bedShortfall.message}.
                          </span>
                        ) : bedsOverRooms ? (
                          <span className="error">
                            <Icon name="alert" />
                            The beds add up to {plural(bedSum, "room")}, and the party allows at most {roomRange.max} — take some off or grow the party.
                          </span>

                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="field" style={{ marginTop: 12 }}>
                    <label>
                      {isEvent ? "What the event is" : <>The guest&rsquo;s preference · optional</>}
                      {isEvent ? null : <Help label="About the preference">Kept on the booking, under Guest requests. Notes and to-dos go in its Notes tab.</Help>}
                    </label>
                    <textarea
                      className="input"
                      rows={2}
                      maxLength={2000}
                      value={notes}
                      placeholder={isEvent ? "Engagement lunch, board meeting, workshop" : "e.g. high floor, quiet room, honeymoon — allergic to nuts"}
                      onChange={(e) => setNotes(e.target.value)}
                    />
                  </div>
                  {isEvent ? null : (
                  <div className="row-acts" style={{ marginTop: 10 }}>
                    <Button
                      kind="quiet"
                      compact
                      state="inert"
                      title="Whether the party is billed as a group is decided by its size when the lead is kept; a GM can change it on the booking"
                    >
                      Travelling as a party
                    </Button>
                    <Button kind="quiet" compact state="inert" title="Not possible yet — a booking has one bill. At check-out it can be paid room by room.">
                      One bill each
                    </Button>
                    <Button
                      kind="secondary"
                      compact
                      state={busy ? "inert" : saveReason ? "inert" : "default"}
                      title={saveReason ?? "Keeps this stay, then adds the return stay on the same enquiry"}
                      onClick={() => {
                        returnStayNext.current = true;
                        run.mutate();
                      }}
                    >
                      Add a return stay
                    </Button>
                  </div>
                  )}
                </StepCard>

              {/* ------------------------------------------------ the house */}
                <StepCard
                  flow="house"
                  title={datesSet ? <>The house · <StayDates checkIn={checkIn} checkOut={checkOut} /></> : "The house"}
                  meta="The house is asked on the booking, where the free rooms for these dates and what they cost, night by night and for the stay, appear while you are still on the phone."
                  heldFor={<b>Start the inquiry</b>}
                />

                {/* ------------------------------------------------ wrap up */}
                <StepCard
                  title="Wrap up"
                  meta="Once the rooms are chosen on the booking, it names the guest who is staying (the caller, or someone else), takes the caller's name if it was not given here, and who is arriving. A booking moves on to Negotiation only once the guest staying is named."
                  heldFor="the rooms are chosen on the booking" 
                >
                  <div className="form2 rule-above">
                    <div className="field">
                      <PersonName
                        title={arrivingTitle}
                        name={arrivingName}
                        onTitle={setArrivingTitle}
                        onName={setArrivingName}
                        nameLabel="Who is arriving"
                        namePlaceholder={`blank — ${arrivingFallbackWord}`}
                      />
                    </div>
                    <div className="field">
                      <label>
                        Their phone
                        <Help label="About their phone">Needed before arrival.</Help>
                      </label>
                      <PhoneField value={arrivingPhone} onChange={setArrivingPhone} ariaLabel="Who is arriving's phone" />
                      {!arrivingPhone && arrivingFallbackPhone ? <span className="hint">if left empty: {arrivingFallbackPhone}</span> : null}
                    </div>
                  </div>
                </StepCard>
              </div>
          </StepCanvas>

      {dupe ? (
        <section className="card">
          <h4>This guest already holds a booking over these nights</h4>
          <p className="sm" style={{ marginTop: 6 }}>
            {dupe.entryId ? <Link href={`/bookings/${dupe.entryId}`}>{dupe.entryId}</Link> : "Another booking"} overlaps these dates for the
            same guest. If it is the same stay, open that booking instead. If this is a deliberate second booking — another room for
            them, the tour leader&rsquo;s own night — the FOM goes ahead with a reason, kept on the record.
          </p>
          <div className="form2" style={{ marginTop: 8 }}>
            <div className="field">
              <label>What it is</label>
              <select className="input" value={dupeKind} onChange={(e) => setDupeKind(e.target.value as "ACKNOWLEDGE" | "DISMISS")}>
                <option value="ACKNOWLEDGE">A deliberate second booking</option>
                <option value="DISMISS">Not a duplicate — a different stay</option>
              </select>
            </div>
            <div className="field">
              <label>Why it goes ahead</label>
              <input className="input" value={dupeReason} placeholder="the tour leader's own room for the last night" onChange={(e) => setDupeReason(e.target.value)} />
            </div>
          </div>
          <div className="row-acts" style={{ marginTop: 8 }}>
            <Button
              state={busy ? "working" : fomHere && dupeReason.trim() ? "default" : "inert"}
              reason={!fomHere ? "Needs the FOM — a confirmed duplicate is theirs to resolve" : !dupeReason.trim() ? "say why it goes ahead" : undefined}
              workingLabel="Keeping the lead…"
              onClick={() => {
                dupeResolution.current = { resolution: dupeKind, reason: dupeReason.trim() };
                run.mutate();
              }}
            >
              Go ahead with this booking
            </Button>
          </div>
        </section>
      ) : null}
        </div>

      {/* No bar at the foot (2026-10-28): what is next is the step line's "now: …" and its list. */}
      </div>

        {/* The booking file: nothing is kept yet, so it shows what has been put in so far — the
            stay's facts at its head, as on the booking. */}
        <aside className="file" aria-label="Booking file">
          <div className="fhead">
            <div className="fclocks">
              <span className="meta">No clock running</span>
            </div>
            <div className="fstay">
              {datesSet ? <StayDates checkIn={checkIn} checkOut={checkOut} /> : <span className="meta">No dates yet</span>}
              <div className="ffacts-line">
                {datesSet ? (
                  <span>
                    <b>{plural(stayNights, "night")}</b>
                  </span>
                ) : null}
                <span>
                  <b>
                    {isApartment
                      ? aptCount
                        ? plural(Number(aptCount), "apartment")
                        : "Apartments not set"
                      : roomsN
                        ? plural(roomsN, "room")
                        : "Rooms not set"}
                  </b>
                </span>
                <span className="camein">
                  {channel.label}
                  {party ? ` · ${party.displayName}` : ""}
                </span>
              </div>
            </div>
          </div>
          <div className="ftabs" role="tablist">
            {INTAKE_FILE_TABS.map(([key, label, short]) => (
              <button
                key={key}
                type="button"
                role="tab"
                className="ftab"
                aria-selected={fileTab === key}
                title={label}
                onClick={() => setFileTab(key)}
              >
                <span className="ft-long">{label}</span>
                <span className="ft-short">{short}</span>
              </button>
            ))}
          </div>
          <div className="fbody">
            {fileTab !== "details" ? (
              <IntakeFilePanel
                tab={fileTab}
                sub={fileSub}
                onSub={setFileSub}
                ratesWord={ratesWord}
                rates={{
                  travelAgentId: partyKind === "TRAVEL_AGENT" ? (party?.id ?? null) : null,
                  corporateAccountId: partyKind === "CORPORATE" ? (party?.id ?? null) : null,
                  ratePackageId: party ? (ratePackageIds[0] ?? null) : null,
                  ratePackageIds: party ? ratePackageIds : [],
                }}
                checkIn={checkIn}
                checkOut={checkOut}
                apartmentPlan={isApartment ? aptPlan : null}
                notes={notes}
                setNotes={setNotes}
              />
            ) : (
            <dl className="pv">
              <dt>The caller</dt>
              <dd>
                {partyKind ? (
                  party ? party.displayName : <span className="warn-ink">{partyWord} is not picked yet</span>
                ) : (
                  <>
                    {callerName || <span className="meta">no name yet</span>}
                    {fullPhone ? <div>{fullPhone}{onWhatsApp ? " · on WhatsApp" : ""}</div> : null}
                    {email.trim() ? <div>{email.trim()}</div> : null}
                    {!fullPhone && !email.trim() ? <div className={isOta ? "meta" : "warn-ink"}>{isOta ? "an OTA booking" : "no phone or email yet"}</div> : null}
                  </>
                )}
              </dd>
              <dt>Came in as</dt>
              <dd>{channel.label}</dd>
              {party ? (
                <>
                  <dt>Who to ring</dt>
                  <dd>
                    {contacts.length ? (
                      contacts.map((c, i) => (
                        <div key={i}>
                          {titled(c.title, c.name)}
                          {c.phone ? <span className="meta"> · {c.phone}</span> : null}
                        </div>
                      ))
                    ) : (
                      <span className="warn-ink">nobody yet</span>
                    )}
                  </dd>
                </>
              ) : null}
              <dt>Kind of stay</dt>
              <dd>{useTypeWord ?? <span className="warn-ink">not said yet</span>}</dd>
              <dt>The stay</dt>
              <dd>
                {datesSet ? (
                  <>
                    <StayDates checkIn={checkIn} checkOut={checkOut} />
                    <div>{plural(stayNights, "night")}</div>
                  </>
                ) : (
                  <span className="warn-ink">no dates yet</span>
                )}
              </dd>
              <dt>Guests</dt>
              <dd>
                {adultsN < 1 ? <span className="warn-ink">no adults yet</span> : plural(adultsN, "adult")}
                {childN ? `, ${plural(childN, "child", "children")}` : ""}
                {childN && ages.some((a) => a.trim()) ? <div className="meta">ages {ages.map((a) => a.trim() || "?").join(", ")}</div> : null}
              </dd>
              <dt>Rooms</dt>
              <dd>
                {roomsN || "—"}
                {bedSum > 0 ? <div className="meta">{Object.entries(bedRequest).map(([t, n]) => `${n} ${bedWord(t)}`).join(" + ")} asked</div> : null}
              </dd>
              {fromChart.room ? (
                <>
                  <dt>From the chart</dt>
                  <dd>Room {fromChart.room}{fromChart.by === "number" ? " itself, by number" : " · by its room type"}</dd>
                </>
              ) : null}
            </dl>
            )}
          </div>
        </aside>
    </div>
    </StepFlow>
  );
}

/**
 * The booking file's other tabs on the new inquiry (2026-10-30). Nothing is kept yet, so each says
 * what it holds so far; the preference is the one thing already typed, and can be written here too
 * (it is the same field as the stay's).
 */
function IntakeFilePanel({
  tab,
  sub,
  onSub,
  ratesWord,
  rates,
  checkIn,
  checkOut,
  apartmentPlan,
  notes,
  setNotes,
}: {
  tab: Exclude<IntakeFileTab, "details">;
  sub: string;
  onSub: (key: string) => void;
  ratesWord: string;
  rates: RateChoice;
  checkIn: string;
  checkOut: string;
  /** An apartment stay: how it is let (or "" not said yet); null when the stay is not an apartment. */
  apartmentPlan: ApartmentPlan | "" | null;
  notes: string;
  setNotes: (v: string) => void;
}) {
  if (tab === "money")
    return (
      <SubTabs
        label="Charges"
        value={sub}
        onPick={onSub}
        tabs={[
          {
            key: "price",
            label: "The price",
            content: (
              <StepCard
                title="The price"
                status={<span className="warn-ink"><b>Nothing priced yet — no rooms chosen</b></span>}
                meta="The rooms are chosen at The house, once the inquiry is started. Their bill shows here then."
              >
                <Facts>
                  <Fact k="Rates">{ratesWord}</Fact>
                </Facts>
              </StepCard>
            ),
          },
          {
            key: "money",
            label: "Money received",
            content: <StepCard title="Money received" status={<b>Nothing received</b>} meta="An advance is asked for at Set up." />,
          },
          {
            key: "package",
            label: "Package",
            // An apartment stay's packages are the apartment packages (2026-11-25, operator).
            content:
              apartmentPlan !== null ? (
                <IntakeApartmentRates checkIn={checkIn} checkOut={checkOut} plan={apartmentPlan} />
              ) : (
                <RateSheetCard choice={rates} checkIn={checkIn} checkOut={checkOut} />
              ),
          },
        ]}
      />
    );
  if (tab === "requests")
    return (
      <>
        <StepCard
          title="Preference"
          status={notes.trim() ? <b>noted</b> : undefined}
          meta="What the guest likes — a high floor, a quiet room. The same field as the stay's preference; it is kept with the inquiry."
        >
          <textarea
            className="input"
            rows={3}
            maxLength={2000}
            value={notes}
            placeholder="e.g. high floor, quiet room, honeymoon — allergic to nuts"
            onChange={(e) => setNotes(e.target.value)}
          />
        </StepCard>
        <StepCard
          title="Requests"
          status={<b>Nothing asked yet</b>}
          meta="Something to arrange — a pickup, a cake, an early room. Requests are taken once the inquiry is started."
        />
      </>
    );
  if (tab === "notes")
    return (
      <StepCard
        title="Notes and to-dos"
        status={<b>Nothing kept yet</b>}
        meta="Notes and to-dos are written once the inquiry is started. What you type with an act — a park, a cancel — is kept here too."
      />
    );
  if (tab === "docs")
    return (
      <StepCard
        title="Papers"
        status={<b>No papers yet</b>}
        meta="The quotation is made at Negotiation, the proforma and bills from Set up."
      />
    );
  return (
    <StepCard
      title="History"
      status={<b>Nothing on the record yet</b>}
      meta="The history starts when the inquiry is started — every act from then on is listed here."
    />
  );
}

