import { Prisma, type PrismaClient } from "@prisma/client";
import { NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { allocateReadableId } from "../../lib/readable-id.js";
import { buildFolioLedgerView } from "../../lib/folio-ledger-view.js";
import { guestDisplayName } from "../../lib/guest-display-name.js";
import { resolveLeadSubjectKey } from "../../lib/lead-guest.js";
import { loadHotelProfileForRender } from "../../lib/pdf-render-context.js";
import { stepWord } from "../../lib/plain-words.js";
import { effectiveCheckOutDate, hotelTodayUtc } from "../../lib/stay-dates.js";
import {
  isRoomInvoiceInForce,
  payerOfLine,
  pickRoomInvoiceScope,
  type RoomInvoiceShare,
} from "../../lib/room-tax-invoices.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { resolveChargeRates } from "../infrastructure/compute-stay-charges.js";
import {
  buildFinalInvoiceFigures,
  composeTaxInvoiceHtml,
  generateOrLoadInvoicePdf,
  roomShareWords,
  type FinalInvoiceFigures,
  type RoomInvoiceFaceMeta,
} from "./invoice-pdf-service.js";
import { phoneCaptureRoster } from "./guest-identity-proof-service.js";
import { summariseSettlementTargets } from "../../lib/folio-outstanding-per-target.js";
import { roomInvoiceListed, type RoomInvoiceListed } from "./folio-statement-service.js";

/**
 * A ROOM'S OWN TAX INVOICE (2026-12-03, operator: "sometimes during stay or check out, customers when
 * they come, they ask for different invoice per room … with the guest name directed to the person
 * staying in that room"; ruled: each room its own numbered tax invoice; on an agency's or a company's
 * booking a switch between what the guest pays and everything on the room; made from "Who's paying
 * for what", where a guest pays for one room).
 *
 * At Stay, Check-out and after the stay. A room's invoice carries that room's charges no room's
 * invoice carries yet, each with its own service charge and GST, and lists the payments for the
 * room and the advance put against it; the booking's own tax invoice carries the rest
 * (lib/room-tax-invoices.ts). It is made before the booking's own: once the booking's invoice is
 * issued, it already carries the room's charges.
 *
 * Issued once, with its own number; its paper is made at the press and kept (write-once). It goes
 * out from its own row, by email or recorded as sent on WhatsApp, like the booking's.
 */

const STAGES = new Set(["S7", "S8", "S9"]);
const GENERIC_SLOT = /^(Adult|Guest) \d+$|^Child \d+ \(\d+y\)$/;

const CONTEXT_INCLUDE = {
  guestProfile: true,
  inquiry: { include: { travelAgent: { select: { displayName: true } }, corporateAccount: { select: { displayName: true } } } },
  roomAssignments: { select: { roomId: true, startDate: true, endDate: true, room: { select: { roomNumber: true } } } },
  folio: {
    include: {
      lines: { include: { room: { select: { roomNumber: true } } } },
      payments: true,
      invoices: { include: { room: { select: { roomNumber: true } } }, orderBy: { createdAt: "asc" as const } },
      advanceApplications: { include: { room: { select: { roomNumber: true } } } },
    },
  },
} satisfies Prisma.EntryInclude;

type Context = Prisma.EntryGetPayload<{ include: typeof CONTEXT_INCLUDE }>;
type Folio = NonNullable<Context["folio"]>;

async function loadContext(db: PrismaClient | Prisma.TransactionClient, entryId: string): Promise<Context> {
  const entry = await db.entry.findUnique({ where: { id: entryId }, include: CONTEXT_INCLUDE });
  if (!entry) throw new NotFoundError("Entry");
  return entry;
}

function partyOf(entry: Context): string | null {
  return entry.inquiry?.travelAgent?.displayName ?? entry.inquiry?.corporateAccount?.displayName ?? null;
}

/** The rooms the booking held or charged, numeric order. */
function roomsOf(entry: Context): Array<{ roomId: string; roomNumber: string }> {
  const m = new Map<string, string>();
  for (const a of entry.roomAssignments) if (a.room?.roomNumber) m.set(a.roomId, a.room.roomNumber);
  for (const l of entry.folio?.lines ?? []) if (l.roomId && l.room?.roomNumber) m.set(l.roomId, l.room.roomNumber);
  return [...m.entries()]
    .map(([roomId, roomNumber]) => ({ roomId, roomNumber }))
    .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
}

/** The room's own nights: its first night to the morning after its last. */
function roomStay(entry: Context, roomId: string): { checkIn: Date | null; checkOut: Date | null } {
  const rows = entry.roomAssignments.filter((a) => a.roomId === roomId);
  const stayIn = entry.checkInDate ?? null;
  const stayOut = effectiveCheckOutDate(entry) ?? entry.checkOutDate ?? null;
  if (rows.length === 0) return { checkIn: stayIn, checkOut: stayOut };
  const starts = rows.map((r) => (r.startDate ?? stayIn)?.getTime()).filter((t): t is number => t != null);
  const ends = rows.map((r) => (r.endDate ?? stayOut)?.getTime()).filter((t): t is number => t != null);
  let checkOut = ends.length ? new Date(Math.max(...ends)) : stayOut;
  // A stay that ended early ends there for every room.
  if (checkOut && stayOut && checkOut.getTime() > stayOut.getTime()) checkOut = stayOut;
  return { checkIn: starts.length ? new Date(Math.min(...starts)) : stayIn, checkOut };
}

export type RoomGuest = { key: string; name: string; named: boolean; lead: boolean };

/** What `roomGuests` reads off a booking. */
export type RoomGuestsSource = Pick<
  Context,
  "id" | "guestProfile" | "contactPersonName" | "leadGuestSubjectKey" | "adultCount" | "childAges" | "guestCount"
>;

/**
 * Who sleeps in the room, from the guest table (the same seating the desk and the phone use), keyed
 * by room number. Also the restaurant till's in-house list (2026-12-04), so the till names the same
 * guests the desk does.
 */
export async function roomGuests(prisma: PrismaClient, entry: RoomGuestsSource): Promise<Map<string, RoomGuest[]>> {
  const roster = await phoneCaptureRoster(prisma, entry.id).catch(() => []);
  const leadKey = resolveLeadSubjectKey(entry);
  const bookingGuest = guestDisplayName(entry.guestProfile) || entry.contactPersonName?.trim() || null;
  const byNumber = new Map<string, RoomGuest[]>();
  for (const slot of roster) {
    const typed = !GENERIC_SLOT.test(slot.label);
    const lead = slot.key === leadKey;
    const name = typed ? slot.label : lead && bookingGuest ? bookingGuest : slot.label;
    const guest: RoomGuest = { key: slot.key, name, named: typed || (lead && !!bookingGuest), lead };
    const numbers = [slot.room?.roomNumber, ...slot.laterRooms.map((r) => r.room.roomNumber)].filter((n): n is string => !!n);
    for (const n of new Set(numbers)) byNumber.set(n, [...(byNumber.get(n) ?? []), guest]);
  }
  return byNumber;
}

function guestsWords(guests: readonly RoomGuest[]): string | null {
  const adults = guests.filter((g) => g.key.startsWith("A")).length;
  const children = guests.filter((g) => g.key.startsWith("K")).length;
  if (adults + children === 0) return null;
  const a = adults ? `${adults} adult${adults === 1 ? "" : "s"}` : null;
  const c = children ? `${children} ${children === 1 ? "child" : "children"}` : null;
  return [a, c].filter(Boolean).join(" · ");
}

/** The lead when they sleep in the room, else the first guest with a name. */
function defaultBillTo(guests: readonly RoomGuest[]): string | null {
  return guests.find((g) => g.lead && g.named)?.name ?? guests.find((g) => g.named)?.name ?? null;
}

type Plan = {
  roomId: string;
  roomNumber: string;
  share: RoomInvoiceShare;
  scope: ReturnType<typeof pickRoomInvoiceScope<Folio["lines"][number], Folio["payments"][number], Folio["advanceApplications"][number]>>;
  figures: FinalInvoiceFigures;
  /** Why it cannot be issued now — null when it can. */
  refusal: { code: string; words: string } | null;
};

/** What a room's invoice issued now would carry, and whether it may be issued. */
function planRoomInvoice(
  entry: Context,
  roomId: string,
  roomNumber: string,
  share: RoomInvoiceShare,
  rates: { gstRate: number; svcRate: number },
): Plan {
  const folio = entry.folio!;
  const primary = folio.billingModel ?? null;
  const scope = pickRoomInvoiceScope({
    lines: folio.lines,
    payments: folio.payments,
    applications: folio.advanceApplications,
    invoices: folio.invoices,
    roomId,
    share,
    primaryModel: primary,
  });
  const figures = buildFinalInvoiceFigures(
    {
      billingModel: null,
      roomId,
      folioLineIds: scope.lines.map((l) => l.id),
      paymentIds: scope.payments.map((p) => p.id),
      advanceApplicationIds: scope.applications.map((a) => a.id),
      folio,
    },
    { gstRate: rates.gstRate, svcRate: rates.svcRate, nights: 1, nightlyRate: 0 },
  );
  const charges = figures.rows.length;
  let refusal: Plan["refusal"] = null;

  // A folio from before tax lines were kept beside each charge, or an imported one, is invoiced whole:
  // its tax is worked out over the whole bill, so a room's share of it cannot be printed apart.
  const whole = buildFolioLedgerView({ lines: folio.lines, payments: [], invoiceBucket: null, primaryModel: primary, gstRate: rates.gstRate, svcRate: rates.svcRate });
  const bookingInvoices = folio.invoices.filter((i) => i.invoiceType === "FINAL" && i.state !== "SUPERSEDED" && !i.roomId);
  const onBookingInvoice = bookingInvoices.find(
    (i) => !i.billingModel || scope.lines.some((l) => payerOfLine(l, primary) === i.billingModel),
  );
  if (whole.legacyRoomNet.gt(0) || whole.legacyCombinedTax.gt(0)) {
    refusal = {
      code: "ROOM_INVOICE_OLD_BILL",
      words: "This bill has nights charged before tax was kept beside each charge, so its tax is worked out over the whole bill — issue one tax invoice for the booking",
    };
  } else if (onBookingInvoice) {
    refusal = {
      code: "ROOM_INVOICE_AFTER_BOOKING_INVOICE",
      words: `The booking's tax invoice ${onBookingInvoice.invoiceNumber ?? onBookingInvoice.id} already carries Room ${roomNumber}'s charges — a room's own invoice is made before the booking's`,
    };
  } else if (charges === 0) {
    const roomLines = folio.lines.filter((l) => l.roomId === roomId);
    const onRoomInvoices = folio.invoices.filter((i) => isRoomInvoiceInForce(i) && i.roomId === roomId);
    refusal =
      roomLines.length === 0
        ? { code: "ROOM_INVOICE_NOTHING_CHARGED", words: `Nothing is charged to Room ${roomNumber} yet` }
        : onRoomInvoices.length && roomLines.every((l) => onRoomInvoices.some((i) => i.folioLineIds.includes(l.id)))
          ? {
              code: "ROOM_INVOICE_ALL_INVOICED",
              words: `Every charge on Room ${roomNumber} is on ${onRoomInvoices.map((i) => i.invoiceNumber ?? i.id).join(" and ")} — nothing new has been charged since`,
            }
          : share === "GUEST"
            ? {
                code: "ROOM_INVOICE_NOTHING_FOR_GUEST",
                words: `Nothing on Room ${roomNumber} is for the guest to pay — ${partyOf(entry) ?? "the agency or company"} pays it all. Choose "Everything on the room" to make it out to the guest anyway`,
              }
            : { code: "ROOM_INVOICE_NOTHING_LEFT", words: `Nothing on Room ${roomNumber} is left to invoice` };
  }
  return { roomId, roomNumber, share, scope, figures, refusal };
}

function gate(entry: Context) {
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  if (!STAGES.has(entry.currentStage)) {
    throw new PolicyGateBlockedError(
      "NOT_AT_S7",
      `A room's own tax invoice is made during the stay, at check-out or after it — the booking is at ${stepWord(entry.currentStage)} now`,
    );
  }
  if (!entry.folio) throw new ValidationError("This booking has no bill yet.");
  if (entry.folio.state === "PROVISIONAL") throw new ValidationError("The bill goes live at check-in — nothing is charged before that.");
}

function shareFor(entry: Context, asked: RoomInvoiceShare | null | undefined): RoomInvoiceShare {
  // A direct booking: the guest pays everything, so the two are the same.
  if (!partyOf(entry)) return "WHOLE_ROOM";
  if (!asked) throw new ValidationError(`Choose what the invoice carries — what the guest pays, or everything on the room (${partyOf(entry)} booked)`);
  return asked;
}

// ---------------------------------------------------------------------------------------------
// The list — every room, who is in it, what is left to invoice and the invoices it has.
// ---------------------------------------------------------------------------------------------

export type RoomInvoiceRoom = {
  roomId: string;
  roomNumber: string;
  guests: Array<{ key: string; name: string; named: boolean; lead: boolean }>;
  guestsWords: string | null;
  defaultBillTo: string | null;
  /** What an invoice issued now would carry, by what it carries (only WHOLE_ROOM on a direct booking). */
  left: Array<{ share: RoomInvoiceShare; total: number; charges: number; refusal: string | null; code: string | null }>;
  invoices: RoomInvoiceListed[];
};

export type RoomInvoicesView = {
  entryId: string;
  folioId: string | null;
  stage: string;
  /** The agency or company that booked — the switch between what the guest pays and everything. */
  party: string | null;
  /** The advance held for the booking and put against no room — a room's invoice shows only what is put against it. */
  unappliedAdvance: number;
  /** Whether a room's invoice may be made on this booking now; else why not. */
  available: boolean;
  unavailableReason: string | null;
  rooms: RoomInvoiceRoom[];
};

export async function listRoomInvoices(prisma: PrismaClient, entryId: string): Promise<RoomInvoicesView> {
  const entry = await loadContext(prisma, entryId);
  const party = partyOf(entry);
  let unavailableReason: string | null = null;
  try {
    gate(entry);
  } catch (e) {
    unavailableReason = (e as Error).message;
  }
  const folio = entry.folio;
  if (!folio) return { entryId, folioId: null, stage: entry.currentStage, party, available: false, unavailableReason, unappliedAdvance: 0, rooms: [] };
  const { unappliedPayments } = await summariseSettlementTargets(prisma, folio.id);
  const { gstRate, serviceChargeRate: svcRate } = await resolveChargeRates(prisma);
  const guestsByNumber = await roomGuests(prisma, entry);
  const shares: RoomInvoiceShare[] = party ? ["GUEST", "WHOLE_ROOM"] : ["WHOLE_ROOM"];
  const rooms = roomsOf(entry).map(({ roomId, roomNumber }) => {
    const guests = guestsByNumber.get(roomNumber) ?? [];
    return {
      roomId,
      roomNumber,
      guests,
      guestsWords: guestsWords(guests),
      defaultBillTo: defaultBillTo(guests),
      left: shares.map((share) => {
        const plan = planRoomInvoice(entry, roomId, roomNumber, share, { gstRate, svcRate });
        return {
          share,
          total: plan.figures.ladder.total,
          charges: plan.figures.rows.length,
          refusal: unavailableReason ?? plan.refusal?.words ?? null,
          code: plan.refusal?.code ?? null,
        };
      }),
      invoices: folio.invoices.filter((i) => isRoomInvoiceInForce(i) && i.roomId === roomId).map(roomInvoiceListed),
    } satisfies RoomInvoiceRoom;
  });
  return {
    entryId,
    folioId: folio.id,
    stage: entry.currentStage,
    party,
    available: unavailableReason == null,
    unavailableReason,
    unappliedAdvance: Number(unappliedPayments.toFixed(2)),
    rooms,
  };
}

// ---------------------------------------------------------------------------------------------
// The draft — how the room's invoice will read, before it is issued.
// ---------------------------------------------------------------------------------------------

export type RoomInvoiceAsk = { roomId: string; share?: RoomInvoiceShare | null; billToName?: string | null };

function roomOf(entry: Context, roomId: string) {
  const room = roomsOf(entry).find((r) => r.roomId === roomId);
  if (!room) throw new ValidationError("That room is not on this booking — pick one of its rooms");
  return room;
}

function faceMeta(entry: Context, roomId: string, roomNumber: string, guests: readonly RoomGuest[]): RoomInvoiceFaceMeta {
  const stay = roomStay(entry, roomId);
  return {
    roomNumber,
    guests: guestsWords(guests),
    checkIn: stay.checkIn?.toISOString() ?? null,
    checkOut: stay.checkOut?.toISOString() ?? null,
    partyBooked: !!partyOf(entry),
    // Charges still to post on the room: money paid ahead reads as paid ahead, not as a refund.
    stillPosting: entry.currentStage === "S7" && !!stay.checkOut && stay.checkOut.getTime() > hotelTodayUtc().getTime(),
  };
}

export async function renderRoomInvoiceDraftHtml(prisma: PrismaClient, entryId: string, ask: RoomInvoiceAsk): Promise<{ html: string }> {
  const entry = await loadContext(prisma, entryId);
  gate(entry);
  const room = roomOf(entry, ask.roomId);
  const share = shareFor(entry, ask.share ?? "GUEST");
  const [hotel, { gstRate, serviceChargeRate: svcRate }, guestsByNumber] = await Promise.all([
    loadHotelProfileForRender(prisma),
    resolveChargeRates(prisma),
    roomGuests(prisma, entry),
  ]);
  const plan = planRoomInvoice(entry, room.roomId, room.roomNumber, share, { gstRate, svcRate });
  const guests = guestsByNumber.get(room.roomNumber) ?? [];
  const meta = faceMeta(entry, room.roomId, room.roomNumber, guests);
  const checkIn = meta.checkIn ? new Date(meta.checkIn) : null;
  const checkOut = meta.checkOut ? new Date(meta.checkOut) : null;
  const html = composeTaxInvoiceHtml({
    hotel,
    figures: plan.figures,
    parties: { billedTo: ask.billToName?.trim() || defaultBillTo(guests) || "—", forGuest: null, customerTpn: null, yourRef: null },
    bookingRef: entry.id,
    folioId: entry.folio!.id,
    guests: meta.guests,
    stay: { checkIn, checkOut, nights: checkIn && checkOut ? Math.round((checkOut.getTime() - checkIn.getTime()) / 86_400_000) : null },
    roomNumbers: [room.roomNumber],
    issued: null,
    asAt: new Date(),
    gstRate,
    svcRate,
    currency: entry.folio!.lines[0]?.currency ?? "BTN",
    roomInvoice: { roomNumber: room.roomNumber, shareWords: roomShareWords(share, meta.partyBooked), stillPosting: meta.stillPosting },
  });
  return { html };
}

// ---------------------------------------------------------------------------------------------
// Issue — its own number, its lines fixed, its paper made and kept.
// ---------------------------------------------------------------------------------------------

export const ROOM_INVOICE_ISSUED_EVENT = "INVOICE.ROOM_INVOICE_ISSUED";

export async function issueRoomInvoice(
  prisma: PrismaClient,
  entryId: string,
  actor: { actorId: string; actorLevel: string },
  ask: RoomInvoiceAsk,
): Promise<RoomInvoiceListed> {
  const billTo = ask.billToName?.trim() ?? "";
  if (!billTo) throw new ValidationError("Type the name the invoice is made out to — the guest staying in the room");
  if (billTo.length > 120) throw new ValidationError("The name is too long — keep it under 120 letters");
  const first = await loadContext(prisma, entryId);
  gate(first);
  const room = roomOf(first, ask.roomId);
  const share = shareFor(first, ask.share);
  const [{ gstRate, serviceChargeRate: svcRate }, guestsByNumber] = await Promise.all([resolveChargeRates(prisma), roomGuests(prisma, first)]);
  const guests = guestsByNumber.get(room.roomNumber) ?? [];
  const now = new Date();

  const invoiceId = await prisma.$transaction(async (tx) => {
    // One room's invoice at a time on a bill: two desks pressing at once would put a charge on two.
    await tx.$queryRaw`SELECT id FROM folios WHERE id = ${first.folio!.id} FOR UPDATE`;
    const entry = await loadContext(tx, entryId);
    gate(entry);
    const plan = planRoomInvoice(entry, room.roomId, room.roomNumber, share, { gstRate, svcRate });
    if (plan.refusal) throw new PolicyGateBlockedError(plan.refusal.code, plan.refusal.words);
    const id = await allocateReadableId(tx, "INVOICE" as const, now);
    const meta = faceMeta(entry, room.roomId, room.roomNumber, guests);
    await tx.invoice.create({
      data: {
        id,
        folioId: entry.folio!.id,
        entryId,
        invoiceType: "FINAL",
        state: "DRAFT",
        templateKey: "final-v1",
        roomId: room.roomId,
        folioLineIds: plan.scope.lines.map((l) => l.id),
        paymentIds: plan.scope.payments.map((p) => p.id),
        advanceApplicationIds: plan.scope.applications.map((a) => a.id),
        billToName: billTo,
        roomShare: share,
        totalAmount: new Prisma.Decimal(plan.figures.ladder.total.toFixed(2)),
        issuedAt: now,
        issuedBy: actor.actorId,
        metadata: { basis: "ROOM_INVOICE", stage: entry.currentStage, roomFace: meta } as Prisma.InputJsonValue,
      },
    });
    await tx.traceEvent.create({
      data: {
        eventType: ROOM_INVOICE_ISSUED_EVENT,
        actorId: actor.actorId,
        actorLevel: actor.actorLevel as never,
        entityType: "Invoice",
        entityId: id,
        operation: "CREATE",
        timestamp: now,
        stageContext: entry.currentStage as never,
        inquiryId: entry.inquiryId,
        entryId,
        payload: {
          invoiceId: id,
          roomId: room.roomId,
          roomNumber: room.roomNumber,
          billTo,
          share,
          total: plan.figures.ladder.total,
          net: plan.figures.ladder.net,
          serviceCharge: plan.figures.ladder.serviceCharge,
          gst: plan.figures.ladder.gst,
          paid: plan.figures.advanceAmount,
          balance: plan.figures.totalPayable,
          folioLineIds: plan.scope.lines.map((l) => l.id),
          paymentIds: plan.scope.payments.map((p) => p.id),
          advanceApplicationIds: plan.scope.applications.map((a) => a.id),
        },
        createdBy: actor.actorId,
      } as Prisma.TraceEventUncheckedCreateInput,
    });
    return id;
  });

  // The paper is made now and kept: what the guest receives is what was issued.
  await generateOrLoadInvoicePdf(prisma, invoiceId, actor.actorId).catch(() => null);
  const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { room: { select: { roomNumber: true } } } });
  return roomInvoiceListed(row);
}


