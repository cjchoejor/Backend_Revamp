/**
 * What a restaurant till uploads (2026-12-04, POS integration; docs/claude-notes/pos.md): its pairing,
 * and every closed bill as the tablet's own BillEvent v1 snapshot (`lib/sync/bill_events.dart` in
 * the POS repo) — settled, paid later, voided, audited. The PMS keeps every bill of every outlet in
 * the `pos` schema; a bill charged to a room goes on to the guest's folio (pos-room-charge-service).
 *
 * Since 2026-12-05 every upload also carries the bill's audit trail as the till keeps it (who did
 * what and when, what changed, why), stored once per record in `pos.bill_audit`; `bill.audited`
 * carries only that (a reprint, a PDF). A bill deleted while held, after its kitchen ticket printed,
 * arrives voided with no payment.
 *
 * A bill with a room picked, or a whole booking (no room, the booking as `reservationRef`), is noted
 * for that booking (2026-12-05, operator): charged to the room → posted to the folio; paid at the
 * till or complimentary → listed on the booking as settled at the restaurant, never on the folio
 * (the till's bill is already its tax bill, and the money the restaurant's). A credit bill is noted
 * once it is paid.
 *
 * The event id (`FNB-20261204-0007-E02`) is the idempotency key: the same event again is answered
 * with the answer it got the first time and changes nothing. Every event carries the WHOLE bill, so
 * any event creates the bill if it is missing — a payment never depends on its bill having arrived
 * first. A bill's status only moves forward.
 *
 * Money on the wire is integer chhetrum; it is stored as Decimal(15,2) by exact division by 100, and
 * checked to add up (lines = gross, gross − discount = net, net + service charge + GST = total) before
 * anything is stored. Times on the wire are the tablet's local time with no offset; `tz` says which.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import {
  PAIRING_CODE_MINUTES,
  hashPairingCode,
  hashTillKey,
  newTillKey,
  normalisePairingCode,
  notePairingFailure,
  pairingLockedFor,
} from "../../lib/pos-till-auth.js";
import { hotelCalendarYmd, hotelTodayUtc } from "../../lib/stay-dates.js";
import type { RequestTill } from "../../types/express.js";
import { placeOutletBill, readChit, tryPostRoomCharge, type ChitView } from "./pos-room-charge-service.js";
import { latestAppRelease } from "./pos-app-release-service.js";

type Db = PrismaClient;

// ── Pairing ────────────────────────────────────────────────────────────────────────────────────

export async function pairTill(
  prisma: Db,
  input: { code: string; deviceName?: string | null; appVersion?: string | null },
  address: string,
) {
  if (pairingLockedFor(address)) {
    throw new PolicyGateBlockedError("PAIRING_LOCKED", "Too many wrong pairing codes — wait 15 minutes, then ask the administrator for a new code");
  }
  const code = normalisePairingCode(input.code ?? "");
  if (code.length !== 8) {
    notePairingFailure(address);
    throw new ValidationError("A pairing code is 8 letters and digits — type it as the PMS shows it");
  }
  const till = await prisma.posTill.findFirst({
    where: { pairingCodeHash: hashPairingCode(code), isActive: true },
    include: { outlet: true },
  });
  if (!till || !till.pairingExpiresAt || till.pairingExpiresAt.getTime() < Date.now()) {
    notePairingFailure(address);
    throw new ValidationError(
      till ? `That code has lapsed (codes last ${PAIRING_CODE_MINUTES} minutes) — ask the administrator for a new one` : "That pairing code is not right — check it, or ask the administrator for a new one",
    );
  }
  if (!till.outlet.isActive) throw new ValidationError(`The outlet "${till.outlet.name}" is switched off in the PMS — ask the administrator`);
  const key = newTillKey();
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.posTill.update({
      where: { id: till.id },
      data: {
        keyHash: hashTillKey(key),
        pairedAt: now,
        revokedAt: null,
        revokedBy: null,
        pairingCodeHash: null,
        pairingExpiresAt: null,
        lastSeenAt: now,
        deviceName: input.deviceName?.trim().slice(0, 80) || null,
        appVersion: input.appVersion?.trim().slice(0, 40) || null,
      },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "POS.TILL_PAIRED",
        actorId: till.id,
        actorLevel: "SYSTEM",
        entityType: "PosTill",
        entityId: till.id,
        operation: "UPDATE",
        payload: { tillId: till.id, name: till.name, outletId: till.outletId, deviceName: input.deviceName ?? null, appVersion: input.appVersion ?? null },
        createdBy: till.id,
      },
    });
  });
  return {
    tillId: till.id,
    key,
    till: { id: till.id, name: till.name, billPrefix: till.billPrefix },
    outlet: outletWire(till.outlet),
  };
}

function outletWire(o: { id: string; code: string; name: string; legacyName: string | null; allowsRoomCharges: boolean; billTitle: string | null; address: string | null; phone: string | null; email: string | null; gstTpn: string | null }) {
  return {
    id: o.id,
    code: o.code,
    name: o.name,
    legacyName: o.legacyName,
    allowsRoomCharges: o.allowsRoomCharges,
    billHeader: { title: o.billTitle, address: o.address, phone: o.phone, email: o.email, gstTpn: o.gstTpn },
  };
}

export async function tillPing(prisma: Db, till: RequestTill) {
  const outlet = await prisma.posOutlet.findUniqueOrThrow({ where: { id: till.outletId } });
  const app = await latestAppRelease(prisma);
  return {
    till: { id: till.tillId, name: till.tillName, billPrefix: till.billPrefix },
    outlet: outletWire(outlet),
    // The newest till app published (2026-12-05): the till offers it when it is newer than its own.
    appUpdate: app ? { id: app.id, versionName: app.versionName, versionCode: app.versionCode } : null,
    hotelToday: hotelCalendarYmd(),
    serverTime: new Date().toISOString(),
  };
}

// ── Bill events ────────────────────────────────────────────────────────────────────────────────

export type BillEventUpload = {
  event: {
    v: number;
    eventId: string;
    type: string;
    occurredAt: string;
    bill: Record<string, unknown>;
    audit?: unknown;
  };
  tz?: string | null;
  sentAt?: string | null;
  appVersion?: string | null;
};

const EVENT_TYPES = new Set(["bill.settled", "bill.paid", "bill.voided", "bill.audited"]);
const AUDIT_ACTION = /^[a-z_]{1,40}$/;
/** Reads as a PMS booking number (ENT-20261205-0001), as the till's in-house list gives it; whether
 * the booking exists is asked of the database. */
const BOOKING_REF = /^[A-Z][A-Z0-9]*(-[A-Z0-9]+)+$/;
const MODES = new Set(["CASH", "SCAN", "CARD", "COMPLIMENTARY", "CREDIT", "ROOM"]);
const PAY_STATUSES = new Set(["PAID", "CREDIT", "PENDING", "COMPLIMENTARY"]);

const reject = (what: string): never => {
  throw new ValidationError(`The bill could not be taken: ${what}`);
};

function int(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) reject(`${what} is not a whole amount of chhetrum`);
  return v as number;
}

function str(v: unknown, what: string, opts: { optional?: boolean; max?: number } = {}): string | null {
  if (v == null || v === "") {
    if (opts.optional) return null;
    reject(`${what} is missing`);
  }
  if (typeof v !== "string") reject(`${what} is not text`);
  return (v as string).slice(0, opts.max ?? 500);
}

/** chhetrum → Decimal, exactly. */
function money(chhetrum: number): Prisma.Decimal {
  return new Prisma.Decimal(chhetrum).div(100);
}

/** The tablet's local "2026-12-04T13:05:22.123" read in its time zone; a value with its own offset is kept. */
function localTime(v: unknown, tz: string, what: string): Date {
  const s = str(v, what)!;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(s);
  const d = new Date(hasZone ? s : `${s}${tz}`);
  if (Number.isNaN(d.getTime())) reject(`${what} does not read as a time`);
  return d;
}

/** JSON with its keys sorted, so a stored payload (jsonb reorders keys) compares with a resent one. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

type ParsedBill = {
  id: string;
  status: "SETTLED" | "VOIDED";
  serviceType: string;
  tableNo: string | null;
  roomNo: string | null;
  reservationRef: string | null;
  customerName: string | null;
  customerPhone: string | null;
  branchName: string | null;
  servedBy: string;
  openedAt: Date;
  voidedAt: Date | null;
  voidReason: string | null;
  discountPercentBp: number;
  discountFixed: number;
  totals: { gross: number; discount: number; net: number; serviceCharge: number; gst: number; total: number; serviceChargeBp: number; gstBp: number };
  /// Null only on a bill deleted while held: it was never closed.
  settlement: { mode: string; status: string; amountSettled: number; amountDue: number; settledAt: Date; paidAt: Date | null } | null;
  lines: Array<{ id: string; menuItemId: string; name: string; category: string | null; destination: string | null; unitPrice: number; quantity: number; amount: number }>;
};

function parseBill(till: RequestTill, ev: BillEventUpload["event"], tz: string): ParsedBill {
  const b = ev.bill as Record<string, unknown>;
  const id = str(b.id, "the bill number")!;
  const prefix = till.billPrefix;
  if (!new RegExp(`^${prefix}-\\d{8}-\\d{4,}$`).test(id)) {
    reject(`bill ${id} does not carry this till's prefix ${prefix} — check Settings › Branch & bill on the till`);
  }
  if (!new RegExp(`^${id}-E\\d{2,}$`).test(ev.eventId)) reject(`the upload ${ev.eventId} is not one of bill ${id}'s`);
  const rawStatus = str(b.status, "the bill's status")!;
  if (rawStatus !== "settled" && rawStatus !== "voided") reject(`bill ${id} is ${rawStatus} — only closed bills are sent`);
  if (ev.type === "bill.voided" ? rawStatus !== "voided" : ev.type !== "bill.audited" && rawStatus !== "settled") {
    reject(`bill ${id} is ${rawStatus} but the upload says ${ev.type}`);
  }
  const t = (b.totals ?? {}) as Record<string, unknown>;
  const totals = {
    gross: int(t.gross, "the gross"),
    discount: int(t.discount, "the discount"),
    net: int(t.net, "the net"),
    serviceCharge: int(t.serviceCharge, "the service charge"),
    gst: int(t.gst, "the GST"),
    total: int(t.total, "the total"),
    serviceChargeBp: int(t.serviceChargeBp ?? 0, "the service charge rate"),
    gstBp: int(t.gstBp ?? 0, "the GST rate"),
  };
  const rawLines = Array.isArray(b.lines) ? (b.lines as Array<Record<string, unknown>>) : reject("it has no lines");
  const lines = rawLines.map((l, i) => {
    const lineId = str(l.id, `line ${i + 1}'s id`)!;
    if (!lineId.startsWith(`${id}-L`)) reject(`line ${lineId} is not one of bill ${id}'s`);
    const unitPrice = int(l.unitPrice, `${lineId}'s price`);
    const quantity = int(l.quantity, `${lineId}'s quantity`);
    const amount = int(l.amount, `${lineId}'s amount`);
    if (unitPrice * quantity !== amount) reject(`${lineId}: ${quantity} × ${unitPrice / 100} is not ${amount / 100}`);
    return {
      id: lineId,
      menuItemId: str(l.menuItemId, `${lineId}'s item`)!,
      name: str(l.name, `${lineId}'s name`, { max: 200 })!,
      category: str(l.category, `${lineId}'s category`, { optional: true, max: 120 }),
      destination: str(l.destination, `${lineId}'s destination`, { optional: true, max: 120 }),
      unitPrice,
      quantity,
      amount,
    };
  });
  const sumLines = lines.reduce((a, l) => a + l.amount, 0);
  if (sumLines !== totals.gross) reject(`its lines come to ${sumLines / 100} but its gross says ${totals.gross / 100}`);
  if (totals.discount > totals.gross || totals.gross - totals.discount !== totals.net) reject("gross − discount is not the net");
  if (totals.net + totals.serviceCharge + totals.gst !== totals.total) reject("net + service charge + GST is not the total");

  const s = b.settlement as Record<string, unknown> | null;
  // Only a bill deleted while it was held has no payment: it was never closed.
  if (!s && rawStatus !== "voided") reject(`bill ${id} has no payment`);
  let settlement: ParsedBill["settlement"] = null;
  const roomNo = str(b.roomNo, "the room", { optional: true, max: 20 });
  // A whole booking: no room, the booking itself named (ENT-…).
  const reservationRef = str(b.reservationRef, "the stay", { optional: true, max: 64 });
  const bookingRef = reservationRef && BOOKING_REF.test(reservationRef) ? reservationRef : null;
  if (s) {
    const mode = str(s.mode, "the payment mode")!;
    if (!MODES.has(mode)) reject(`the payment mode ${mode} is not one the PMS knows`);
    const status = str(s.status, "the payment status")!;
    if (!PAY_STATUSES.has(status)) reject(`the payment status ${status} is not one the PMS knows`);
    const amountSettled = int(s.amountSettled, "the amount paid");
    const amountDue = int(s.amountDue, "the amount owing");
    if (amountSettled + amountDue !== totals.total) reject("paid + owing is not the total");
    if (mode === "ROOM" && !roomNo && !bookingRef) reject("it is charged to a room but names no room and no booking");
    settlement = {
      mode,
      status: status === "PENDING" ? "CREDIT" : status,
      amountSettled,
      amountDue,
      settledAt: localTime(s.settledAt, tz, "when the bill was closed"),
      paidAt: s.paidAt ? localTime(s.paidAt, tz, "when it was paid") : null,
    };
  }

  return {
    id,
    status: rawStatus === "voided" ? "VOIDED" : "SETTLED",
    serviceType: str(b.serviceType, "the service type", { optional: true, max: 40 }) ?? "Dine In",
    tableNo: str(b.tableNo, "the table", { optional: true, max: 40 }),
    roomNo,
    reservationRef,
    customerName: str(b.customerName, "the customer", { optional: true, max: 160 }),
    customerPhone: str(b.customerPhone, "the phone", { optional: true, max: 40 }),
    branchName: str(b.branchName, "the branch", { optional: true, max: 120 }),
    servedBy: str(b.createdBy, "who made the bill", { optional: true, max: 80 }) ?? "the till",
    openedAt: localTime(b.createdAt, tz, "when the bill was opened"),
    voidedAt: b.voidedAt ? localTime(b.voidedAt, tz, "when the bill was voided") : null,
    voidReason: str(b.voidReason, "why it was voided", { optional: true, max: 500 }),
    discountPercentBp: int(b.discountPercentBp ?? 0, "the discount rate"),
    discountFixed: int(b.discountFixed ?? 0, "the fixed discount"),
    totals,
    settlement,
    lines,
  };
}

type ParsedAudit = { id: string; action: string; at: Date; by: string; reason: string | null; details: Prisma.InputJsonValue };

/** The bill's audit trail as the till sent it (none from a till older than 3.2.0). */
function parseAudit(billId: string, raw: unknown, tz: string): ParsedAudit[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return reject("its history is not a list");
  if (raw.length > 1000) reject("its history is too long");
  return raw.map((a, i) => {
    const r = (a ?? {}) as Record<string, unknown>;
    const id = str(r.id, `history record ${i + 1}'s id`)!;
    if (!new RegExp(`^${billId}-A\\d{2,}$`).test(id)) reject(`history record ${id} is not one of bill ${billId}'s`);
    const action = str(r.action, `${id}'s kind`)!;
    if (!AUDIT_ACTION.test(action)) reject(`${id}: "${action}" is not a kind of record the PMS knows`);
    const details = r.details ?? {};
    if (typeof details !== "object" || Array.isArray(details)) reject(`${id}'s details are not a record`);
    if (JSON.stringify(details).length > 20000) reject(`${id}'s details are too long`);
    return {
      id,
      action,
      at: localTime(r.at, tz, `when ${id} was done`),
      by: str(r.by, `who did ${id}`, { optional: true, max: 80 }) ?? "the till",
      reason: str(r.reason, `${id}'s reason`, { optional: true, max: 500 }),
      details: details as Prisma.InputJsonValue,
    };
  });
}

export type BillEventOutcome = {
  eventId: string;
  billId: string;
  stored: true;
  duplicate: boolean;
  roomCharge: { state: string; reason: string | null; words: string | null; folioLineId: string | null } | null;
};

function chitWire(c: ChitView | null): BillEventOutcome["roomCharge"] {
  return c ? { state: c.state, reason: c.waitingReason, words: c.waitingWords, folioLineId: c.folioLineId } : null;
}

export async function receiveBillEvent(prisma: Db, till: RequestTill, body: BillEventUpload): Promise<BillEventOutcome> {
  const ev = body.event;
  if (!ev || typeof ev !== "object") reject("the upload has no event");
  if (ev.v !== 1) reject(`the upload is version ${ev.v}; this PMS reads version 1`);
  if (!EVENT_TYPES.has(ev.type)) reject(`${ev.type} is not a kind of upload the PMS knows`);
  if (typeof ev.eventId !== "string" || !ev.eventId) reject("the upload has no id");
  const tz = body.tz && /^[+-]\d{2}:\d{2}$/.test(body.tz) ? body.tz : "+06:00";

  // The same upload again: the first answer, nothing changed.
  const seen = await prisma.posBillEvent.findUnique({ where: { id: ev.eventId } });
  if (seen) return replay(prisma, till, seen, ev);

  const bill = parseBill(till, ev, tz);
  const audit = parseAudit(bill.id, ev.audit, tz);
  const occurredAt = localTime(ev.occurredAt, tz, "when it happened");
  const at = new Date();
  const skew = body.sentAt ? Math.round((new Date(body.sentAt).getTime() - at.getTime()) / 1000) : null;

  let chitToTry = false;
  let outletToPlace = false;
  try {
    await prisma.$transaction(async (tx) => {
      const existing = await tx.posBill.findUnique({ where: { id: bill.id }, select: { tillId: true, status: true } });
      if (existing && existing.tillId !== till.tillId) reject(`bill ${bill.id} was sent by another till`);
      const status = existing?.status === "VOIDED" ? "VOIDED" : bill.status;
      const t = bill.totals;
      const s = bill.settlement;
      const columns = {
        status,
        serviceType: bill.serviceType,
        tableNo: bill.tableNo,
        roomNo: bill.roomNo,
        reservationRef: bill.reservationRef,
        customerName: bill.customerName,
        customerPhone: bill.customerPhone,
        branchName: bill.branchName,
        servedBy: bill.servedBy,
        gross: money(t.gross),
        discount: money(t.discount),
        net: money(t.net),
        serviceCharge: money(t.serviceCharge),
        gst: money(t.gst),
        total: money(t.total),
        discountPercentBp: bill.discountPercentBp,
        discountFixed: money(bill.discountFixed),
        serviceChargeBp: t.serviceChargeBp,
        gstBp: t.gstBp,
        paymentMode: s?.mode ?? null,
        paymentStatus: s?.status ?? null,
        amountSettled: money(s?.amountSettled ?? 0),
        amountDue: money(s?.amountDue ?? 0),
        openedAt: bill.openedAt,
        settledAt: s?.settledAt ?? null,
        paidAt: s?.paidAt ?? null,
        voidedAt: bill.voidedAt,
        voidReason: bill.voidReason,
        billDay: hotelTodayUtc(s?.settledAt ?? bill.voidedAt ?? bill.openedAt),
        lastEventId: ev.eventId,
      };
      if (existing) {
        await tx.posBill.update({ where: { id: bill.id }, data: columns });
      } else {
        await tx.posBill.create({ data: { id: bill.id, tillId: till.tillId, outletId: till.outletId, ...columns } });
      }
      // Lines are fixed once a bill is closed; an event that arrives first brings them.
      await tx.posBillLine.createMany({
        data: bill.lines.map((l, i) => ({
          id: l.id,
          billId: bill.id,
          position: i,
          menuItemId: l.menuItemId,
          name: l.name,
          category: l.category,
          destination: l.destination,
          unitPrice: money(l.unitPrice),
          quantity: l.quantity,
          amount: money(l.amount),
        })),
        skipDuplicates: true,
      });

      // What closed it: money, or its stand-in. A credit bill takes nothing until it is paid.
      if (ev.type === "bill.settled" && s && s.mode !== "CREDIT") {
        const amount = s.mode === "ROOM" ? money(t.total) : money(s.amountSettled);
        await tx.posPayment.create({ data: { id: ev.eventId, billId: bill.id, mode: s.mode, amount, at: s.settledAt } });
      }
      if (ev.type === "bill.paid" && s) {
        const before = await tx.posPayment.aggregate({ where: { billId: bill.id }, _sum: { amount: true } });
        const fresh = money(s.amountSettled).sub(before._sum.amount ?? 0);
        if (fresh.gt(0)) await tx.posPayment.create({ data: { id: ev.eventId, billId: bill.id, mode: s.mode, amount: fresh, at: s.paidAt ?? occurredAt } });
      }

      // A room or a whole booking picked: the chit. Charged to it → posted after this commits; paid
      // at the till or complimentary → listed on the booking (never the folio). A credit bill is noted
      // once it is paid (its bill.paid comes through here too).
      const bookingRef =
        bill.reservationRef && BOOKING_REF.test(bill.reservationRef) && (await tx.entry.findUnique({ where: { id: bill.reservationRef }, select: { id: true } }))
          ? bill.reservationRef
          : null;
      const forGuest = !!(bill.roomNo || bookingRef || (s?.mode === "ROOM" && bill.reservationRef));
      const chit = forGuest || s?.mode === "ROOM" ? await tx.posRoomCharge.findUnique({ where: { billId: bill.id } }) : null;
      if (!chit && status === "SETTLED" && s && forGuest && s.mode !== "CREDIT") {
        const atOutlet = s.mode !== "ROOM";
        await tx.posRoomCharge.create({
          data: {
            billId: bill.id,
            roomNumber: bill.roomNo,
            entryId: bookingRef,
            guestName: bill.customerName,
            state: atOutlet ? "SETTLED_AT_OUTLET" : "WAITING",
            waitingReason: atOutlet ? null : "NOT_TRIED",
            waitingWords: atOutlet ? null : "Not tried yet",
          },
        });
        if (atOutlet) outletToPlace = true;
        else chitToTry = true;
      } else if (chit && status === "VOIDED") {
        if (chit.state === "WAITING" || chit.state === "SETTLED_AT_OUTLET") {
          await tx.posRoomCharge.update({ where: { billId: bill.id }, data: { state: "WITHDRAWN", waitingReason: null, waitingWords: null } });
          if (chit.state === "SETTLED_AT_OUTLET" && chit.entryId) {
            await tx.traceEvent.create({
              data: {
                eventType: "POS.VOIDED_AT_TILL",
                actorId: till.tillId,
                actorLevel: "SYSTEM",
                entityType: "PosBill",
                entityId: bill.id,
                operation: "UPDATE",
                entryId: chit.entryId,
                payload: { billId: bill.id, outlet: till.outletName, roomNumber: chit.roomNumber, total: money(t.total).toFixed(2), servedBy: bill.servedBy, reason: bill.voidReason, settledAtOutlet: true, tillName: `${till.outletName} till (${till.tillName})` },
                createdBy: till.tillId,
              },
            });
          }
        } else if (chit.state === "POSTED" && !chit.voidedAtTill) {
          await tx.posRoomCharge.update({ where: { billId: bill.id }, data: { voidedAtTill: bill.voidedAt ?? at } });
          await tx.traceEvent.create({
            data: {
              eventType: "POS.VOIDED_AT_TILL",
              actorId: till.tillId,
              actorLevel: "SYSTEM",
              entityType: "PosBill",
              entityId: bill.id,
              operation: "UPDATE",
              entryId: chit.entryId,
              payload: { billId: bill.id, outlet: till.outletName, roomNumber: chit.roomNumber, total: money(t.total).toFixed(2), servedBy: bill.servedBy, reason: bill.voidReason, tillName: `${till.outletName} till (${till.tillName})` },
              createdBy: till.tillId,
            },
          });
        }
      } else if (chit?.state === "WAITING") {
        chitToTry = true;
      } else if (chit?.state === "SETTLED_AT_OUTLET" && !chit.folioId) {
        outletToPlace = true;
      }

      // The till's audit trail: each record once, never changed.
      if (audit.length > 0) {
        await tx.posBillAudit.createMany({
          data: audit.map((a) => ({ id: a.id, billId: bill.id, action: a.action, at: a.at, by: a.by, reason: a.reason, details: a.details, receivedAt: at })),
          skipDuplicates: true,
        });
      }

      await tx.posBillEvent.create({
        data: {
          id: ev.eventId,
          billId: bill.id,
          tillId: till.tillId,
          type: ev.type,
          occurredAt,
          payload: ev as unknown as Prisma.InputJsonValue,
          outcome: { stored: true } as Prisma.InputJsonValue,
          receivedAt: at,
        },
      });
      if (skew != null && Number.isFinite(skew)) {
        await tx.posTill.update({ where: { id: till.tillId }, data: { clockSkewSeconds: skew } });
      }
    });
  } catch (e) {
    // The same upload arrived twice at once: the other copy stored it.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const stored = await prisma.posBillEvent.findUnique({ where: { id: ev.eventId } });
      if (stored) return replay(prisma, till, stored, ev);
    }
    throw e;
  }

  const poster = { actorId: till.tillId, actorLevel: "SYSTEM" as const, tillName: `${till.outletName} till (${till.tillName})` };
  const chit = chitToTry
    ? await tryPostRoomCharge(prisma, bill.id, poster)
    : outletToPlace
      ? await placeOutletBill(prisma, bill.id, poster)
      : await prisma.posRoomCharge.findUnique({ where: { billId: bill.id } }).then((c) => (c ? readChit(prisma, bill.id) : null));
  const outcome: BillEventOutcome = { eventId: ev.eventId, billId: bill.id, stored: true, duplicate: false, roomCharge: chitWire(chit) };
  await prisma.posBillEvent.update({ where: { id: ev.eventId }, data: { outcome: outcome as unknown as Prisma.InputJsonValue } });
  return outcome;
}

async function replay(
  prisma: Db,
  till: RequestTill,
  seen: { id: string; billId: string; tillId: string; payload: Prisma.JsonValue },
  ev: BillEventUpload["event"],
): Promise<BillEventOutcome> {
  if (seen.tillId !== till.tillId || canonical(seen.payload) !== canonical(ev)) {
    throw new PolicyGateBlockedError(
      "EVENT_ID_REUSED",
      `The PMS already has ${ev.eventId} with different contents — this till's bill numbers clash with another's; check its bill prefix`,
    );
  }
  // A chit left untried by a run that stopped half-way is tried now.
  const waiting = await prisma.posRoomCharge.findUnique({ where: { billId: seen.billId }, select: { state: true, waitingReason: true } });
  const chit =
    waiting?.state === "WAITING" && waiting.waitingReason === "NOT_TRIED"
      ? await tryPostRoomCharge(prisma, seen.billId, { actorId: till.tillId, actorLevel: "SYSTEM", tillName: `${till.outletName} till (${till.tillName})` })
      : waiting
        ? await readChit(prisma, seen.billId)
        : null;
  return { eventId: seen.id, billId: seen.billId, stored: true, duplicate: true, roomCharge: chitWire(chit) };
}

/** Where a bill stands in the PMS — for the till's Order History. Its own outlet's bills only. */
export async function readBillForTill(prisma: Db, till: RequestTill, billId: string) {
  const bill = await prisma.posBill.findUnique({ where: { id: billId }, select: { id: true, outletId: true, status: true, total: true, paymentMode: true, paymentStatus: true } });
  if (!bill || bill.outletId !== till.outletId) throw new NotFoundError("Restaurant bill");
  const chit = await prisma.posRoomCharge.findUnique({ where: { billId } }).then((c) => (c ? readChit(prisma, billId) : null));
  return { billId: bill.id, status: bill.status, total: bill.total.toFixed(2), paymentMode: bill.paymentMode, paymentStatus: bill.paymentStatus, roomCharge: chitWire(chit) };
}
