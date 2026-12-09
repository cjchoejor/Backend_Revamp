/**
 * How an enquiry's bills go (2026-12-10, docs/claude-notes/events-and-catering.md) when it has rooms
 * and an event: one bill for everything, a room bill and a food bill, or each guest their own room
 * with the event to the party. Picked for each enquiry, no default (operator: "sometimes the rooms
 * are paid by the people staying in it and sometimes the corporate").
 *
 * The bills are drawn from what is on the bookings' bills (the one ledger view every bill reads,
 * lib/folio-ledger-view.ts), never worked out ahead: each way is the same lines grouped otherwise,
 * so the three always add up to the same total. Each booking's priced figure is shown beside, for
 * what is still to come.
 */
import { InvoiceState, InvoiceType, Prisma, type BillWay, type PrismaClient } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { buildFolioLedgerView } from "../../lib/folio-ledger-view.js";
import { guestDisplayName } from "../../lib/guest-display-name.js";
import { resolveChargeRates } from "../infrastructure/compute-stay-charges.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { buildEntryBillingSummary } from "./entry-billing-summary-service.js";
import type { Actor } from "./event-booking-service.js";

const ZERO = new Prisma.Decimal(0);
type Money = { net: Prisma.Decimal; serviceCharge: Prisma.Decimal; gst: Prisma.Decimal; total: Prisma.Decimal };
const zero = (): Money => ({ net: ZERO, serviceCharge: ZERO, gst: ZERO, total: ZERO });
const add = (a: Money, b: Money): Money => ({ net: a.net.add(b.net), serviceCharge: a.serviceCharge.add(b.serviceCharge), gst: a.gst.add(b.gst), total: a.total.add(b.total) });
const out = (m: Money) => ({ net: m.net.toFixed(2), serviceCharge: m.serviceCharge.toFixed(2), gst: m.gst.toFixed(2), total: m.total.toFixed(2) });

export const BILL_WAYS: Record<BillWay, string> = {
  ONE_BILL: "One bill for everything",
  ROOMS_AND_FOOD: "A room bill and a food bill",
  EACH_GUEST: "Each guest their own room; the event on a bill of its own",
};

type BillOut = { key: string; title: string; to: string; parts: Array<{ what: string; total: string }> } & ReturnType<typeof out>;

export async function readBillWays(prisma: PrismaClient, entryId: string) {
  const entry = await prisma.entry.findUnique({ where: { id: entryId }, select: { inquiryId: true } });
  if (!entry) throw new NotFoundError("Entry");
  const inquiry = await prisma.inquiry.findUniqueOrThrow({
    where: { id: entry.inquiryId },
    select: {
      id: true, billWay: true, billWaySetAt: true, billWaySetBy: true,
      callerTitle: true, callerFirstName: true, callerLastName: true,
      travelAgent: { select: { displayName: true } }, corporateAccount: { select: { displayName: true } },
    },
  });
  const party = inquiry.corporateAccount?.displayName ?? inquiry.travelAgent?.displayName ?? null;
  const caller = guestDisplayName({ title: inquiry.callerTitle, firstName: inquiry.callerFirstName, lastName: inquiry.callerLastName }) || null;
  const bookings = await prisma.entry.findMany({
    where: { inquiryId: inquiry.id, OR: [{ status: { in: ["ACTIVE", "PARKED", "CLOSED"] } }, { folio: { lines: { some: {} } } }] },
    orderBy: { createdAt: "asc" },
    include: {
      folio: { include: { lines: { include: { room: { select: { roomNumber: true } } } } } },
      eventBooking: { select: { title: true } },
      guestProfile: { select: { title: true, firstName: true, lastName: true } },
    },
  });
  const rates = await resolveChargeRates(prisma);
  const viewOf = (lines: NonNullable<(typeof bookings)[number]["folio"]>["lines"], primary: string | null) =>
    buildFolioLedgerView({ lines, payments: [], invoiceBucket: null, primaryModel: primary, gstRate: rates.gstRate, svcRate: rates.serviceChargeRate });
  const bucket = (c: { base: Prisma.Decimal; serviceCharge: Prisma.Decimal; gst: Prisma.Decimal; total: Prisma.Decimal }): Money => ({ net: c.base, serviceCharge: c.serviceCharge, gst: c.gst, total: c.total });

  const rows = [];
  let rooms = zero(), food = zero(), all = zero();
  const each: BillOut[] = [];
  const oneParts: BillOut["parts"] = [];
  for (const b of bookings) {
    const label = b.kind === "EVENT" ? `Event · ${b.eventBooking?.title ?? b.id}` : `Rooms · ${b.id}`;
    const guest = guestDisplayName(b.guestProfile) || caller;
    let billed = zero();
    if (b.folio && b.folio.lines.length) {
      const v = viewOf(b.folio.lines, b.folio.billingModel);
      const rest = add(add(bucket(v.components.F_AND_B), bucket(v.components.SERVICES)), bucket(v.components.CREDITS));
      // The bill is the ledger's own ladder; whatever the components do not carry (a legacy room
      // night's tax worked out at render) belongs to the rooms.
      billed = { net: v.ladder.net, serviceCharge: v.ladder.serviceCharge, gst: v.ladder.gst, total: v.ladder.total };
      const room: Money = { net: billed.net.sub(rest.net), serviceCharge: billed.serviceCharge.sub(rest.serviceCharge), gst: billed.gst.sub(rest.gst), total: billed.total.sub(rest.total) };
      rooms = add(rooms, room);
      food = add(food, rest);
      if (b.kind === "EVENT") {
        each.push({ key: `event:${b.id}`, title: label, to: party ?? guest ?? "—", parts: [{ what: label, total: billed.total.toFixed(2) }], ...out(billed) });
      } else {
        // Each room's own lines (its charges and their tax follow it), and what no room carries.
        const byRoom = new Map<string, typeof b.folio.lines>();
        for (const l of b.folio.lines) if (l.roomId) byRoom.set(l.roomId, [...(byRoom.get(l.roomId) ?? []), l]);
        let roomsSum = zero();
        for (const [, lines] of [...byRoom].sort((x, y) => (x[1][0].room?.roomNumber ?? "").localeCompare(y[1][0].room?.roomNumber ?? "", "en", { numeric: true }))) {
          const rv = viewOf(lines, b.folio.billingModel);
          const m: Money = { net: rv.ladder.net, serviceCharge: rv.ladder.serviceCharge, gst: rv.ladder.gst, total: rv.ladder.total };
          roomsSum = add(roomsSum, m);
          each.push({ key: `room:${b.id}:${lines[0].roomId}`, title: `Room ${lines[0].room?.roomNumber ?? "?"}`, to: guest ?? "the guest in it", parts: [{ what: `${b.id}`, total: m.total.toFixed(2) }], ...out(m) });
        }
        const restOfBooking: Money = {
          net: billed.net.sub(roomsSum.net), serviceCharge: billed.serviceCharge.sub(roomsSum.serviceCharge), gst: billed.gst.sub(roomsSum.gst), total: billed.total.sub(roomsSum.total),
        };
        if (!restOfBooking.total.isZero()) {
          each.push({ key: `rest:${b.id}`, title: `${b.id}, not on a room`, to: guest ?? "the guest", parts: [{ what: b.id, total: restOfBooking.total.toFixed(2) }], ...out(restOfBooking) });
        }
      }
      all = add(all, billed);
      oneParts.push({ what: label, total: billed.total.toFixed(2) });
    }
    const summary = await buildEntryBillingSummary(prisma, b.id).catch(() => null);
    rows.push({
      entryId: b.id, kind: b.kind, label, stage: b.currentStage, status: b.status, payer: b.folio?.billingModel ?? null,
      priced: summary?.stayTotal.amount != null ? new Prisma.Decimal(summary.stayTotal.amount).toFixed(2) : null,
      billed: out(billed),
    });
  }
  const to = party ?? caller ?? "—";
  const ways: Record<BillWay, BillOut[]> = {
    ONE_BILL: [{ key: "one", title: "One bill", to, parts: oneParts, ...out(all) }],
    ROOMS_AND_FOOD: [
      { key: "rooms", title: "Room bill", to, parts: [], ...out(rooms) },
      { key: "food", title: "Food and hall bill", to, parts: [], ...out(food) },
    ],
    EACH_GUEST: each,
  };
  // The fact the three ways stand on: every way adds up to the same total.
  const sums = (Object.keys(ways) as BillWay[]).map((k) => ways[k].reduce((s, x) => s.add(new Prisma.Decimal(x.total)), ZERO));
  return {
    enquiryId: inquiry.id,
    way: inquiry.billWay,
    wayWords: inquiry.billWay ? BILL_WAYS[inquiry.billWay] : null,
    setAt: inquiry.billWaySetAt?.toISOString() ?? null,
    bookings: rows,
    ways,
    billedTotal: all.total.toFixed(2),
    agree: sums.every((s) => s.equals(all.total)),
  };
}

export async function setBillWay(prisma: PrismaClient, actor: Actor, entryId: string, way: BillWay) {
  return prisma.$transaction(async (tx) => {
    const e = await tx.entry.findUnique({ where: { id: entryId }, select: { id: true, status: true, currentStage: true, inquiryId: true } });
    if (!e) throw new NotFoundError("Entry");
    enforceEntryNotSealedForWorkingAction({ status: e.status });
    const issued = await tx.invoice.findFirst({
      where: { invoiceType: InvoiceType.FINAL, state: { notIn: [InvoiceState.DRAFT, InvoiceState.SUPERSEDED] }, folio: { entry: { inquiryId: e.inquiryId } } },
      select: { id: true },
    });
    if (issued) throw new ValidationError(`A bill is already sent (${issued.id}) — how the bills go can't change now`);
    const before = await tx.inquiry.findUniqueOrThrow({ where: { id: e.inquiryId }, select: { billWay: true } });
    const after = await tx.inquiry.update({ where: { id: e.inquiryId }, data: { billWay: way, billWaySetAt: new Date(), billWaySetBy: actor.actorId } });
    await tx.traceEvent.create({
      data: {
        eventType: "INQUIRY.BILL_WAY_SET", actorId: actor.actorId, actorLevel: actor.actorLevel, entityType: "Inquiry", entityId: e.inquiryId,
        operation: "UPDATE", timestamp: new Date(), stageContext: e.currentStage, inquiryId: e.inquiryId, entryId: e.id,
        payload: { from: before.billWay, to: way, words: BILL_WAYS[way] } as Prisma.InputJsonValue, createdBy: actor.actorId,
      },
    });
    await tx.entry.updateMany({ where: { inquiryId: e.inquiryId }, data: { version: { increment: 1 } } });
    return after;
  });
}
