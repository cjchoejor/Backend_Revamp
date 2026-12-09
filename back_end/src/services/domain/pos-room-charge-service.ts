/**
 * Restaurant bills charged to an in-house guest's room (2026-12-04, POS integration; operator: "when
 * in house guest eat in restaurant we now want the data to be directly posted in the new pms's folio
 * for that guest, where in the pos they can select the guest and all and also room number").
 * Story and rulings: docs/claude-notes/pos.md.
 *
 * ⚠️ Money. A till bill becomes ONE charge on the guest's folio through the ordinary `postCharge`,
 * so its service charge and GST lines are made by `chargeTaxFigures` exactly like a charge keyed at
 * the desk. The till's own figures are only COMPARED: when the PMS makes the bill a different figure
 * from the one the guest signed for, the bill is not posted — it waits for the desk.
 *
 * The chit (`pos.room_charges`) is posted straight away when every check passes, and otherwise
 * WAITS on the booking's "Chits waiting" card with the reason in the desk's words:
 *   - no in-house stay for the room (or two, and the till named neither) — NO_STAY
 *   - the booking is no longer at Stay / Check-out, or its bill is settled — BILL_NOT_LIVE
 *   - the outlet's bills may not go to rooms — OUTLET_NOT_ALLOWED
 *   - the PMS's service charge or GST differs from the till's by any amount — FIGURES_DIFFER
 *   - the guest's credit limit (Policy 45) — CREDIT_LIMIT
 *   - anything else `postCharge` refused — REFUSED_BY_PMS (its own words)
 * The till is answered 200 either way: its job is to deliver, the desk's to place what cannot post.
 *
 * Idempotency: `folio_lines.posBillId` is UNIQUE and written as the charge line is created, so a
 * bill can reach a folio once, whatever runs twice. A void never deletes: a posted bill voided at the
 * till waits for the desk to take it off with a correction (its service charge and GST follow), and
 * once the bill is settled that is the FOM's correction ask.
 */
import { NightAuditRunStatus, Prisma, type FolioLineType, type PrismaClient, type Stage } from "@prisma/client";
import { AppError, NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { guestDisplayName } from "../../lib/guest-display-name.js";
import { dayWord, stepWord } from "../../lib/plain-words.js";
import { roomIdsInUse } from "../../lib/rooms-in-use.js";
import { effectiveCheckOutDate, hotelClockHm, hotelTodayUtc, ymdUtc } from "../../lib/stay-dates.js";
import { resolveChargeRates } from "../infrastructure/compute-stay-charges.js";
import { askChargeCorrection } from "./charge-correction-request-service.js";
import { roomGuests } from "./room-invoice-service.js";
import { chargeTaxFigures, correctCharge, postCharge } from "./s7-folio-lines-service.js";

type Db = PrismaClient;
type Level = "L1" | "L2" | "L3" | "L4";
/** Who posts: a till straight away (named, for History), or a person at the desk. */
export type PosPoster = { actorId: string; actorLevel: Level | "SYSTEM"; tillName?: string };

const IN_HOUSE_STAGES = ["S7", "S8"] as const;

function nu(v: Prisma.Decimal | number): string {
  return `Nu ${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// ── Who is in house ────────────────────────────────────────────────────────────────────────────

export type InHouseRoom = {
  roomNumber: string;
  roomId: string;
  entryId: string;
  folioId: string;
  /** Stay · Check-out */
  step: string;
  checkIn: string | null;
  checkOut: string | null;
  /** The booking's own guest (the contact person when none is named). */
  bookingName: string | null;
  /** The guests who sleep in this room, by name where the desk has typed one; the rest counted. */
  guests: string[];
  /** The name the till puts on the bill: the first guest named in this room, else the booking's guest. */
  guestName: string | null;
  /** A word for the till: "Checking out today — the bill may be settled soon". */
  note: string | null;
};

const IN_HOUSE_SELECT = {
  id: true,
  currentStage: true,
  checkInDate: true,
  checkOutDate: true,
  actualCheckOutDate: true,
  contactPersonName: true,
  leadGuestSubjectKey: true,
  adultCount: true,
  childAges: true,
  guestCount: true,
  guestProfile: true,
  reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true } },
  folio: { select: { id: true, state: true } },
  roomAssignments: { select: { roomId: true, startDate: true, endDate: true, room: { select: { roomNumber: true } } } },
} satisfies Prisma.EntrySelect;

/**
 * The rooms with a guest in house now: bookings at Stay or Check-out, still ACTIVE, with a LIVE bill,
 * each room the booking is in today (`roomIdsInUse` — the same rule as the desk's lists). One row per
 * room per booking, by room number; `roomNumber` narrows it to one room.
 */
export async function listInHouseRooms(prisma: Db, opts: { roomNumber?: string | null } = {}): Promise<InHouseRoom[]> {
  const wanted = opts.roomNumber?.trim() || null;
  const entries = await prisma.entry.findMany({
    where: {
      status: "ACTIVE",
      currentStage: { in: [...IN_HOUSE_STAGES] },
      folio: { state: "LIVE" },
      ...(wanted ? { roomAssignments: { some: { room: { roomNumber: wanted } } } } : {}),
    },
    select: IN_HOUSE_SELECT,
  });
  const today = hotelTodayUtc();
  const out: InHouseRoom[] = [];
  for (const e of entries) {
    if (!e.folio) continue;
    const checkout = effectiveCheckOutDate(e);
    const ids = roomIdsInUse(e.currentStage, e.roomAssignments, { checkout, hotelToday: today });
    const names = await roomGuests(prisma, e as never).catch(() => new Map<string, Array<{ name: string; named: boolean }>>());
    const bookingName = guestDisplayName(e.guestProfile) || e.contactPersonName?.trim() || null;
    for (const roomId of ids) {
      const roomNumber = e.roomAssignments.find((a) => a.roomId === roomId)?.room.roomNumber;
      if (!roomNumber || (wanted && roomNumber !== wanted)) continue;
      const inRoom = names.get(roomNumber) ?? [];
      const named = inRoom.filter((g) => g.named).map((g) => g.name);
      const unnamed = inRoom.length - named.length;
      // Nobody in the room named yet: the room is the booking's guest's party.
      const guests = named.length
        ? [...named, ...(unnamed > 0 ? [`${unnamed} more guest${unnamed === 1 ? "" : "s"}`] : [])]
        : [
            ...(bookingName ? [`${bookingName}'s booking`] : []),
            ...(unnamed > 0 ? [`${unnamed} guest${unnamed === 1 ? "" : "s"}`] : []),
          ];
      const out_ = checkout ? ymdUtc(checkout) : null;
      const todayYmd = ymdUtc(today);
      out.push({
        roomNumber,
        roomId,
        entryId: e.id,
        folioId: e.folio.id,
        step: stepWord(e.currentStage),
        checkIn: e.reservation?.frozenCheckInDate ? ymdUtc(e.reservation.frozenCheckInDate) : e.checkInDate ? ymdUtc(e.checkInDate) : null,
        checkOut: checkout ? ymdUtc(checkout) : null,
        bookingName,
        guests: guests.length ? guests : bookingName ? [bookingName] : [],
        guestName: named[0] ?? bookingName,
        note:
          e.currentStage === "S8"
            ? "Checking out — charge it now, before the bill is settled"
            : out_ && out_ < todayYmd
              ? `Was due to leave ${dayWord(checkout)} and is still in`
              : out_ === todayYmd
                ? "Leaves today"
                : null,
      });
    }
  }
  return out.sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }) || a.entryId.localeCompare(b.entryId));
}

// ── The chit ───────────────────────────────────────────────────────────────────────────────────

const CHIT_INCLUDE = {
  bill: { include: { lines: { orderBy: { position: "asc" as const } }, outlet: true, folioLine: { select: { id: true, folioId: true } } } },
} satisfies Prisma.PosRoomChargeInclude;
type Chit = Prisma.PosRoomChargeGetPayload<{ include: typeof CHIT_INCLUDE }>;

export type ChitView = {
  billId: string;
  outletName: string;
  /** Null when the till charged the whole booking. */
  roomNumber: string | null;
  guestName: string | null;
  /** Dine In · Takeaway · Delivery · Room Service */
  serviceType: string;
  /** How the till closed it: CASH · SCAN · CARD · COMPLIMENTARY · ROOM … */
  paymentMode: string | null;
  /** PAID · CREDIT · COMPLIMENTARY */
  paymentStatus: string | null;
  entryId: string | null;
  state: string;
  waitingReason: string | null;
  waitingWords: string | null;
  postNote: string | null;
  net: string;
  serviceCharge: string;
  gst: string;
  total: string;
  settledAt: string;
  /** The hotel day the bill was closed, YYYY-MM-DD (the day its row sits under on the bill). */
  billDay: string;
  servedBy: string;
  items: Array<{ name: string; quantity: number; amount: string }>;
  folioLineId: string | null;
  postedAt: string | null;
  postedBy: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  voidedAtTill: string | null;
  voidReason: string | null;
  correctionLineId: string | null;
  correctionAskId: string | null;
  /** A posted bill the till has voided, not yet taken off. */
  voidWaiting: boolean;
};

function viewOf(c: Chit): ChitView {
  return {
    billId: c.billId,
    outletName: c.bill.outlet.name,
    roomNumber: c.roomNumber,
    guestName: c.guestName,
    serviceType: c.bill.serviceType,
    paymentMode: c.bill.paymentMode,
    paymentStatus: c.bill.paymentStatus,
    entryId: c.entryId,
    state: c.state,
    waitingReason: c.waitingReason,
    waitingWords: c.waitingWords,
    postNote: c.postNote,
    net: c.bill.net.toFixed(2),
    serviceCharge: c.bill.serviceCharge.toFixed(2),
    gst: c.bill.gst.toFixed(2),
    total: c.bill.total.toFixed(2),
    settledAt: (c.bill.settledAt ?? c.bill.openedAt).toISOString(),
    billDay: ymdUtc(c.bill.billDay),
    servedBy: c.bill.servedBy,
    items: c.bill.lines.map((l) => ({ name: l.name, quantity: l.quantity, amount: l.amount.toFixed(2) })),
    folioLineId: c.bill.folioLine?.id ?? null,
    postedAt: c.postedAt?.toISOString() ?? null,
    postedBy: c.postedBy,
    decidedAt: c.decidedAt?.toISOString() ?? null,
    decidedBy: c.decidedBy,
    decisionNote: c.decisionNote,
    voidedAtTill: c.voidedAtTill?.toISOString() ?? null,
    voidReason: c.bill.voidReason,
    correctionLineId: c.correctionLineId,
    correctionAskId: c.correctionAskId,
    voidWaiting: c.state === "POSTED" && !!c.voidedAtTill && !c.correctionLineId && !c.correctionAskId,
  };
}

async function loadChit(prisma: Db | Prisma.TransactionClient, billId: string): Promise<Chit> {
  const c = await prisma.posRoomCharge.findUnique({ where: { billId }, include: CHIT_INCLUDE });
  if (!c) throw new NotFoundError("Restaurant bill");
  return c;
}

export async function readChit(prisma: Db, billId: string): Promise<ChitView> {
  return viewOf(await loadChit(prisma, billId));
}

/** The folio line's words: the desk's own pattern ("Restaurant · what · at 13:05 · served by …"). */
function chargeDescription(c: Chit, eatenOnClosedDay: Date | null): string {
  const b = c.bill;
  const parts = b.lines.filter((l) => l.quantity > 0).map((l) => `${l.name} ×${l.quantity}`);
  let items = "";
  let shown = 0;
  for (const p of parts) {
    const next = items ? `${items}, ${p}` : p;
    if (next.length > 90 && shown > 0) break;
    items = next;
    shown++;
  }
  if (shown < parts.length) items += ` + ${parts.length - shown} more`;
  const at = hotelClockHm(b.settledAt ?? b.openedAt);
  const when = eatenOnClosedDay ? `eaten ${dayWord(eatenOnClosedDay)} at ${at}` : `at ${at}`;
  const off = b.discount.gt(0) ? `${nu(b.discount)} off` : null;
  // The service type (2026-12-05, operator: "when posted to the folio it should also include the service type").
  return [b.outlet.name, b.serviceType, items, off, `bill ${b.id}`, when, `served by ${b.servedBy}`].filter(Boolean).join(" · ");
}

async function wait(
  prisma: Db,
  c: Chit,
  reason: string,
  words: string,
  by: PosPoster,
  extra: { entryId?: string | null; folioId?: string | null; roomId?: string | null } = {},
): Promise<ChitView> {
  const changed = c.waitingReason !== reason || c.waitingWords !== words;
  await prisma.$transaction(async (tx) => {
    await tx.posRoomCharge.update({
      where: { billId: c.billId },
      data: {
        state: "WAITING",
        waitingReason: reason,
        waitingWords: words,
        ...(extra.entryId !== undefined ? { entryId: extra.entryId } : {}),
        ...(extra.folioId !== undefined ? { folioId: extra.folioId } : {}),
        ...(extra.roomId !== undefined ? { roomId: extra.roomId } : {}),
      },
    });
    if (changed) {
      const entryId = extra.entryId ?? c.entryId ?? null;
      await tx.traceEvent.create({
        data: {
          eventType: "POS.ROOM_CHARGE_WAITING",
          actorId: by.actorId,
          actorLevel: by.actorLevel,
          entityType: "PosBill",
          entityId: c.billId,
          operation: "UPDATE",
          entryId,
          payload: { billId: c.billId, outlet: c.bill.outlet.name, roomNumber: c.roomNumber, total: c.bill.total.toFixed(2), reason, words, tillName: by.tillName ?? null },
          createdBy: by.actorId,
        },
      });
    }
  });
  return readChit(prisma, c.billId);
}

/**
 * Tries to put a WAITING chit on its guest's folio. `override` is the desk choosing the stay (and room)
 * for a chit the till could not place. Any other state is left as it is and read back.
 */
export async function tryPostRoomCharge(
  prisma: Db,
  billId: string,
  by: PosPoster,
  override: { entryId?: string | null; roomNumber?: string | null } = {},
): Promise<ChitView> {
  const c = await loadChit(prisma, billId);
  if (c.state !== "WAITING") return viewOf(c);
  const bill = c.bill;

  if (bill.status === "VOIDED") {
    await prisma.posRoomCharge.update({ where: { billId }, data: { state: "WITHDRAWN", waitingReason: null, waitingWords: null } });
    return readChit(prisma, billId);
  }
  if (bill.folioLine) {
    // Already on a folio (a run that crashed after posting): say so and stop.
    await prisma.posRoomCharge.update({ where: { billId }, data: { state: "POSTED", folioId: bill.folioLine.folioId, waitingReason: null, waitingWords: null } });
    return readChit(prisma, billId);
  }
  if (!bill.outlet.allowsRoomCharges) {
    return wait(prisma, c, "OUTLET_NOT_ALLOWED", `${bill.outlet.name}'s bills are not charged to rooms — ask the administrator, or refuse it`, by);
  }
  if (!bill.net.gt(0)) {
    await prisma.posRoomCharge.update({ where: { billId }, data: { state: "NO_CHARGE", waitingReason: null, waitingWords: null } });
    return readChit(prisma, billId);
  }

  // The stay: the one the desk names, else the one the till checked, else the room's only stay. With
  // no room (the till picked the whole booking) the charge goes on the booking as a whole.
  const roomNumber = override.roomNumber?.trim() || c.roomNumber || null;
  let entryId = override.entryId?.trim() || c.entryId || null;
  if (!entryId) {
    if (!roomNumber) {
      return wait(prisma, c, "NO_STAY", "The till named no room and no booking — post it to the right booking, or refuse it", by);
    }
    const stays = [...new Set((await listInHouseRooms(prisma, { roomNumber })).map((r) => r.entryId))];
    if (stays.length !== 1) {
      return wait(
        prisma,
        c,
        "NO_STAY",
        stays.length === 0
          ? `Nobody is staying in room ${roomNumber} — post it to the right booking, or refuse it`
          : `Two bookings are in room ${roomNumber} — pick the right one`,
        by,
      );
    }
    entryId = stays[0];
  }
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      status: true,
      currentStage: true,
      folio: { select: { id: true, state: true } },
      roomAssignments: { select: { roomId: true, room: { select: { roomNumber: true } } } },
    },
  });
  if (!entry) {
    return wait(prisma, c, "NO_STAY", `The booking ${entryId} could not be found — post it to the right booking, or refuse it`, by, { entryId: null });
  }
  if (entry.status !== "ACTIVE" || !(IN_HOUSE_STAGES as readonly string[]).includes(entry.currentStage) || !entry.folio || entry.folio.state !== "LIVE") {
    const words =
      entry.folio && entry.folio.state !== "LIVE" && entry.status === "ACTIVE"
        ? `The guest's bill on ${entry.id} is already settled — the FOM can post it as a charge after the stay`
        : `${entry.id} is at ${stepWord(entry.currentStage)}${entry.status !== "ACTIVE" ? ` (${entry.status.toLowerCase()})` : ""} — a restaurant bill goes on the bill at Stay or Check-out`;
    return wait(prisma, c, "BILL_NOT_LIVE", words, by, { entryId: entry.id, folioId: entry.folio?.id ?? null });
  }
  const folioId = entry.folio.id;
  const roomId = roomNumber ? (entry.roomAssignments.find((a) => a.room.roomNumber === roomNumber)?.roomId ?? null) : null;
  const roomNote = roomId || !roomNumber ? null : `Room ${roomNumber} is not one of ${entry.id}'s rooms — posted to the booking as a whole`;

  // The figures: the PMS's own rule, with service charge and GST on or off as the till charged them.
  const rates = await resolveChargeRates(prisma);
  const withSc = bill.serviceChargeBp > 0;
  const withGst = bill.gstBp > 0;
  const fig = chargeTaxFigures(bill.net, { serviceChargeRate: withSc ? rates.serviceChargeRate : 0, gstRate: withGst ? rates.gstRate : 0 });
  if (!fig.serviceCharge.eq(bill.serviceCharge) || !fig.gst.eq(bill.gst)) {
    return wait(
      prisma,
      c,
      "FIGURES_DIFFER",
      `The till's bill is ${nu(bill.total)} (service charge ${nu(bill.serviceCharge)}, GST ${nu(bill.gst)}); the PMS makes it ${nu(fig.total)} (service charge ${nu(fig.serviceCharge)}, GST ${nu(fig.gst)}) — check the till's tax rates`,
      by,
      { entryId: entry.id, folioId, roomId },
    );
  }

  // The day: the hotel day the bill was closed. A day the night audit has closed is posted today,
  // its words keeping the day it was eaten (Policy 61's own advice).
  const today = hotelTodayUtc();
  // A room charge comes only from a closed bill, so settledAt is there; openedAt is a backstop.
  let chargeDay = hotelTodayUtc(bill.settledAt ?? bill.openedAt);
  if (chargeDay.getTime() > today.getTime()) chargeDay = today;
  let eatenOnClosedDay: Date | null = null;
  const audit = await prisma.nightAuditRecord.findUnique({ where: { operatingDate: chargeDay }, select: { runStatus: true } });
  if (audit?.runStatus === NightAuditRunStatus.COMPLETE && chargeDay.getTime() !== today.getTime()) {
    eatenOnClosedDay = chargeDay;
    chargeDay = today;
  }
  const description = chargeDescription(c, eatenOnClosedDay);
  const dayNote = eatenOnClosedDay ? `${dayWord(eatenOnClosedDay)} was already closed by the night audit — posted today` : null;
  const postNote = [roomNote, dayNote].filter(Boolean).join(" · ") || null;
  const now = new Date();

  try {
    await postCharge(
      prisma,
      folioId,
      by.actorId,
      {
        entryId: entry.id,
        lineType: bill.outlet.lineType as FolioLineType,
        description,
        amount: Number(bill.net.toFixed(2)),
        chargeDate: ymdUtc(chargeDay),
        roomId: roomId ?? undefined,
        allowSoftGateBypass: by.actorLevel === "L2" || by.actorLevel === "L3" || by.actorLevel === "L4",
      },
      {
        taxes: { serviceCharge: withSc, gst: withGst },
        posBillId: bill.id,
        onPostedTx: async (tx, line) => {
          await tx.posRoomCharge.update({
            where: { billId },
            data: {
              state: "POSTED",
              entryId: entry.id,
              folioId,
              roomId,
              roomNumber,
              waitingReason: null,
              waitingWords: null,
              postNote,
              postedAt: now,
              postedBy: by.actorId,
            },
          });
          await tx.traceEvent.create({
            data: {
              eventType: "POS.ROOM_CHARGE_POSTED",
              actorId: by.actorId,
              actorLevel: by.actorLevel,
              entityType: "PosBill",
              entityId: bill.id,
              operation: "CREATE",
              // On the booking: its History words it (and skips the folio line's own), and the open
              // booking's stamp moves, so the desk sees the charge without a refresh.
              entryId: entry.id,
              stageContext: entry.currentStage,
              payload: {
                billId: bill.id,
                outlet: bill.outlet.name,
                items: bill.lines.filter((l) => l.quantity > 0).map((l) => `${l.name} ×${l.quantity}`).join(", "),
                servedBy: bill.servedBy,
                tillName: by.tillName ?? null,
                entryId: entry.id,
                folioId,
                folioLineId: line.id,
                roomNumber,
                net: bill.net.toFixed(2),
                serviceCharge: fig.serviceCharge.toFixed(2),
                gst: fig.gst.toFixed(2),
                total: fig.total.toFixed(2),
                chargeDate: ymdUtc(chargeDay),
                postNote,
              },
              createdBy: by.actorId,
            },
          });
        },
      },
    );
  } catch (e) {
    // The same bill posted by a run beside this one: the unique index stopped this one.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const again = await loadChit(prisma, billId);
      if (again.bill.folioLine) {
        if (again.state !== "POSTED") {
          await prisma.posRoomCharge.update({ where: { billId }, data: { state: "POSTED", folioId: again.bill.folioLine.folioId, waitingReason: null, waitingWords: null } });
        }
        return readChit(prisma, billId);
      }
    }
    if (e instanceof AppError) {
      const code = e.body.blockingCondition ?? "";
      const words = e.body.message;
      const reason = code.startsWith("CREDIT_CEILING") ? "CREDIT_LIMIT" : "REFUSED_BY_PMS";
      return wait(prisma, c, reason, reason === "CREDIT_LIMIT" ? `The guest's credit limit is reached — the FOM can accept it. (${words})` : words, by, {
        entryId: entry.id,
        folioId,
        roomId,
      });
    }
    throw e;
  }
  return readChit(prisma, billId);
}

/**
 * A bill paid at the till (cash, scan, card) or given complimentary, with a room or a whole booking
 * picked (2026-12-05, operator: "even if its paid, or scanned card, complimentary, it should be shown
 * in the folio if the room is picked … reflected as paid … so the guest isnt charge again"; ruled the
 * same day: listed on the booking, not added to what the guest owes). It never touches the folio: the
 * till's bill is already its own tax bill, and the money is the restaurant's. This finds the booking
 * it belongs to (the one the till picked, else the room's only stay) and says so on its History.
 */
export async function placeOutletBill(prisma: Db, billId: string, by: PosPoster): Promise<ChitView> {
  const c = await loadChit(prisma, billId);
  // Placed once: the booking's folio is noted with it (a booking in house always has one).
  if (c.state !== "SETTLED_AT_OUTLET" || c.folioId) return viewOf(c);
  let entryId: string | null = c.entryId;
  if (!entryId && c.roomNumber) {
    const stays = [...new Set((await listInHouseRooms(prisma, { roomNumber: c.roomNumber })).map((r) => r.entryId))];
    if (stays.length === 1) entryId = stays[0];
  }
  if (!entryId) return viewOf(c);
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { id: true, currentStage: true, folio: { select: { id: true } }, roomAssignments: { select: { roomId: true, room: { select: { roomNumber: true } } } } },
  });
  if (!entry?.folio) return viewOf(c);
  const folioId = entry.folio.id;
  const roomId = c.roomNumber ? (entry.roomAssignments.find((a) => a.room.roomNumber === c.roomNumber)?.roomId ?? null) : null;
  await prisma.$transaction(async (tx) => {
    const n = await tx.posRoomCharge.updateMany({
      where: { billId, folioId: null, state: "SETTLED_AT_OUTLET" },
      data: { entryId: entry.id, folioId, roomId },
    });
    if (n.count === 1) await noteOutletBillTx(tx, c, entry.id, entry.currentStage, by);
  });
  return readChit(prisma, billId);
}

/** The History line of a bill settled at the till for this booking. */
async function noteOutletBillTx(tx: Prisma.TransactionClient, c: Chit, entryId: string, stage: Stage | null, by: PosPoster) {
  const b = c.bill;
  await tx.traceEvent.create({
    data: {
      eventType: "POS.SETTLED_AT_OUTLET",
      actorId: by.actorId,
      actorLevel: by.actorLevel,
      entityType: "PosBill",
      entityId: b.id,
      operation: "CREATE",
      entryId,
      stageContext: stage ?? undefined,
      payload: {
        billId: b.id,
        outlet: b.outlet.name,
        serviceType: b.serviceType,
        roomNumber: c.roomNumber,
        items: b.lines.filter((l) => l.quantity > 0).map((l) => `${l.name} ×${l.quantity}`).join(", "),
        total: b.total.toFixed(2),
        paymentMode: b.paymentMode,
        paymentStatus: b.paymentStatus,
        servedBy: b.servedBy,
        tillName: by.tillName ?? null,
      },
      createdBy: by.actorId,
    },
  });
}

// ── The desk ───────────────────────────────────────────────────────────────────────────────────

/** A booking's chits: waiting, posted, refused, voided. */
export async function listChitsForEntry(prisma: Db, entryId: string): Promise<ChitView[]> {
  const rows = await prisma.posRoomCharge.findMany({ where: { entryId }, include: CHIT_INCLUDE, orderBy: { createdAt: "desc" } });
  return rows.map(viewOf);
}

/** Hotel-wide: what waits for the desk (chits not posted, and posted bills voided at the till). */
export async function listChitsNeedingTheDesk(prisma: Db): Promise<ChitView[]> {
  const rows = await prisma.posRoomCharge.findMany({
    where: {
      OR: [{ state: "WAITING" }, { state: "POSTED", voidedAtTill: { not: null }, correctionLineId: null, correctionAskId: null }],
    },
    include: CHIT_INCLUDE,
    orderBy: { createdAt: "asc" },
  });
  return rows.map(viewOf);
}

/** The desk posts a waiting chit — to the stay it names, or the one already on the chit. */
export async function postChitFromDesk(
  prisma: Db,
  actor: { actorId: string; actorLevel: Level },
  billId: string,
  input: { entryId?: string | null; roomNumber?: string | null },
): Promise<ChitView> {
  const c = await loadChit(prisma, billId);
  if (c.state !== "WAITING") throw new ValidationError(`Bill ${billId} is not waiting — it is ${c.state.toLowerCase()}`);
  if (input.entryId || input.roomNumber) {
    // The desk's choice replaces the till's: a fresh try, with the reason it waited cleared.
    await prisma.posRoomCharge.update({
      where: { billId },
      data: {
        ...(input.entryId ? { entryId: input.entryId.trim() } : {}),
        ...(input.roomNumber ? { roomNumber: input.roomNumber.trim() } : {}),
      },
    });
  }
  const view = await tryPostRoomCharge(prisma, billId, actor, input);
  if (view.state === "WAITING") {
    throw new PolicyGateBlockedError(view.waitingReason ?? "NOT_POSTED", view.waitingWords ?? `Bill ${billId} could not be posted`);
  }
  return view;
}

/** The FOM refuses a chit: the guest says it is not theirs, or the room was wrong. Nothing is posted. */
export async function refuseChit(prisma: Db, actor: { actorId: string; actorLevel: Level }, billId: string, reason: string): Promise<ChitView> {
  const why = reason?.trim();
  if (!why) throw new ValidationError("Say why the bill is refused — the restaurant reads it");
  const c = await loadChit(prisma, billId);
  if (c.state !== "WAITING") throw new ValidationError(`Bill ${billId} is not waiting — it is ${c.state.toLowerCase()}`);
  const at = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.posRoomCharge.update({
      where: { billId },
      data: { state: "REFUSED", decidedAt: at, decidedBy: actor.actorId, decisionNote: why },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "POS.ROOM_CHARGE_REFUSED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "PosBill",
        entityId: billId,
        operation: "UPDATE",
        entryId: c.entryId,
        payload: { billId, outlet: c.bill.outlet.name, roomNumber: c.roomNumber, total: c.bill.total.toFixed(2), reason: why },
        createdBy: actor.actorId,
      },
    });
  });
  return readChit(prisma, billId);
}

/**
 * The desk takes a voided bill off the folio: a correction to nil (its service charge and GST move
 * with it). On a live bill that is the desk's own correction; once the bill is settled it is the FOM's
 * — an FOM or above corrects it here, the front desk's press asks the FOM.
 */
export async function takeOffVoidedChit(prisma: Db, actor: { actorId: string; actorLevel: Level }, billId: string): Promise<ChitView> {
  const c = await loadChit(prisma, billId);
  if (c.state !== "POSTED" || !c.voidedAtTill) throw new ValidationError(`Bill ${billId} was not voided at the till`);
  if (c.correctionLineId || c.correctionAskId) throw new ValidationError(`Bill ${billId} has already been taken off`);
  const line = c.bill.folioLine;
  if (!line || !c.entryId) throw new ValidationError(`Bill ${billId} is not on any bill`);
  const folio = await prisma.folio.findUnique({ where: { id: line.folioId }, select: { state: true } });
  const reason = `bill ${billId} voided at the till by ${c.bill.servedBy}${c.bill.voidReason ? `: ${c.bill.voidReason}` : ""}`;
  const at = new Date();
  const record = async (tx: Prisma.TransactionClient, data: { correctionLineId?: string; correctionAskId?: string }, alreadyCorrectedAtDesk = false) => {
    await tx.posRoomCharge.update({ where: { billId }, data: { ...data, voidDecidedAt: at, voidDecidedBy: actor.actorId } });
    await tx.traceEvent.create({
      data: {
        eventType: data.correctionLineId ? "POS.ROOM_CHARGE_TAKEN_OFF" : "POS.ROOM_CHARGE_TAKE_OFF_ASKED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "PosBill",
        entityId: billId,
        operation: "UPDATE",
        entryId: c.entryId,
        payload: { billId, outlet: c.bill.outlet.name, roomNumber: c.roomNumber, total: c.bill.total.toFixed(2), folioLineId: line.id, ...data, ...(alreadyCorrectedAtDesk ? { alreadyCorrectedAtDesk: true } : {}) },
        createdBy: actor.actorId,
      },
    });
  };
  // Already brought to nil at the desk with Correct a charge (2026-12-05, found on the hotel's server:
  // two test bills corrected by hand, then Take it off refused — "nothing to correct" — and the card
  // stayed up). Nothing more is posted: the correction that did it is linked and the card is done.
  // What the charge stands at is the charge plus every correction of it, as correctCharge reads it.
  const corrections = await prisma.folioLine.findMany({
    where: { folioId: line.folioId, description: { startsWith: `Correction for ${line.id}:` } },
    select: { id: true, amount: true },
    orderBy: [{ postedAt: "desc" }, { id: "desc" }],
  });
  if (corrections.length) {
    const charge = await prisma.folioLine.findUnique({ where: { id: line.id }, select: { amount: true } });
    const standing = corrections.reduce((sum, l) => sum.add(l.amount), new Prisma.Decimal(charge?.amount ?? 0));
    if (standing.isZero()) {
      await prisma.$transaction((tx) => record(tx, { correctionLineId: corrections[0].id }, true));
      return readChit(prisma, billId);
    }
  }
  const live = folio?.state === "LIVE";
  if (live || actor.actorLevel !== "L1") {
    await correctCharge(
      prisma,
      line.folioId,
      actor.actorId,
      { entryId: c.entryId, originalFolioLineId: line.id, reason, correctToAmount: 0, correctionDate: ymdUtc(hotelTodayUtc()) },
      { actorLevel: actor.actorLevel, cause: "TILL_VOID", onPostedTx: async (tx, correction) => record(tx, { correctionLineId: correction.id }) },
    );
  } else {
    await askChargeCorrection(prisma, actor, { entryId: c.entryId, originalLineId: line.id, mode: "SET_NET", value: 0, reason });
    const ask = await prisma.chargeCorrectionRequest.findFirst({
      where: { entryId: c.entryId, originalLineId: line.id, status: "REQUESTED" },
      orderBy: { requestedAt: "desc" },
      select: { id: true },
    });
    await prisma.$transaction((tx) => record(tx, { correctionAskId: ask?.id ?? "asked" }));
  }
  return readChit(prisma, billId);
}
