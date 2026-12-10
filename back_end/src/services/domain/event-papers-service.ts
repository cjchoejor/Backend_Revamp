/**
 * An event's papers (2026-12-10, docs/claude-notes/events-and-catering.md).
 *
 * The quotation freezes the event's figures as they stand (eventFigures) into its commercialTerms;
 * a change makes the next version, as a stay's quotation does, and the paper is rendered once, when
 * it is sent, and kept (write-once). The event order — times, numbers, set-up, notes, no money — is
 * made at Reserve and again after any change, each version kept.
 */
import { Prisma, QuotationState, Stage, type PrismaClient } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { nextQuotationNumberTx, paperNumber } from "../../lib/document-numbers.js";
import { buildStorageKey, hashSha256, readDocument, writeDocument } from "../../lib/document-storage.js";
import { formatMoney, loadHotelProfileForRender } from "../../lib/pdf-render-context.js";
import { guestDisplayName } from "../../lib/guest-display-name.js";
import { eventTaxRule, withTaxFigures } from "../../lib/event-price-list.js";
import { hotelLocalTimeOn } from "../../lib/stay-dates.js";
import { renderHtmlToPdf } from "../infrastructure/pdf-render-service.js";
import { mastheadFromHotelProfile } from "../infrastructure/pdf-templates/legphel-document-shell.js";
import { formatDocDateLocal } from "../infrastructure/pdf-templates/legphel-document-format.js";
import { renderEventOrderHtml, renderEventQuotationHtml } from "../infrastructure/pdf-templates/legphel-event-templates.js";
import { sendEmail } from "../infrastructure/email-service.js";
import { eventFigures, loadEvent, type Actor, type EventFigures } from "./event-booking-service.js";

const dayHead = (ymd: string) =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const HIRE_PER: Record<string, string> = { FULL_DAY: "full day", HALF_DAY: "half day", HOURLY: "hour" };

async function trace(tx: PrismaClient | Prisma.TransactionClient, e: { id: string; inquiryId: string; currentStage: Stage }, actor: Actor, eventType: string, payload: Record<string, unknown>) {
  await tx.traceEvent.create({
    data: {
      eventType, actorId: actor.actorId, actorLevel: actor.actorLevel, entityType: "Entry", entityId: e.id, operation: "UPDATE",
      timestamp: new Date(), stageContext: e.currentStage, inquiryId: e.inquiryId, entryId: e.id, payload: payload as Prisma.InputJsonValue, createdBy: actor.actorId,
    },
  });
}

/** Whom the event's papers are made out to: the agency or company, else the guest; and the guest. */
async function addressedTo(db: PrismaClient | Prisma.TransactionClient, entryId: string) {
  const e = await db.entry.findUniqueOrThrow({
    where: { id: entryId },
    select: {
      contactPersonName: true, contactPersonPhone: true,
      guestProfile: { select: { title: true, firstName: true, lastName: true, email: true } },
      inquiry: { select: { id: true, callerTitle: true, callerFirstName: true, callerLastName: true, callerEmail: true, travelAgent: { select: { displayName: true, contactEmail: true } }, corporateAccount: { select: { displayName: true, contactEmail: true } } } },
    },
  });
  const party = e.inquiry.corporateAccount ?? e.inquiry.travelAgent;
  const guest =
    guestDisplayName(e.guestProfile) ||
    guestDisplayName({ title: e.inquiry.callerTitle, firstName: e.inquiry.callerFirstName, lastName: e.inquiry.callerLastName }) ||
    null;
  return {
    to: party?.displayName ?? guest ?? "—",
    forGuest: party ? guest : null,
    email: party?.contactEmail ?? e.guestProfile?.email ?? e.inquiry.callerEmail ?? null,
    coordinator: [e.contactPersonName, e.contactPersonPhone].filter(Boolean).join(", ") || null,
    enquiryId: e.inquiry.id,
  };
}

// ---------------------------------------------------------------------------------------------
// The quotation
// ---------------------------------------------------------------------------------------------

type Terms = { kind: "EVENT"; figures: EventFigures; perUnit: Record<string, { withServiceCharge: string; withGst: string }> };

export async function makeEventQuotation(prisma: PrismaClient, actor: Actor, entryId: string) {
  const figures = await eventFigures(prisma, entryId);
  if (figures.stage !== Stage.S2) throw new ValidationError("An event's quotation is made at Negotiation");
  if (!figures.days.length) throw new ValidationError("Add the hall and its days first");
  const rule = await eventTaxRule(prisma);
  const perUnit: Terms["perUnit"] = {};
  for (const d of figures.days) {
    // Each row's own terms (2026-12-10): a waived service charge shows none.
    for (const h of d.halls) perUnit[h.allocationId] = withTaxFigures(h.rate, { ...rule, serviceChargeApplies: rule.serviceChargeApplies && h.serviceChargeApplies !== false });
    for (const l of d.lines) perUnit[l.id] = withTaxFigures(l.rate, { ...rule, serviceChargeApplies: rule.serviceChargeApplies && l.serviceChargeApplies !== false });
  }
  return prisma.$transaction(async (tx) => {
    const e = await loadEvent(tx, entryId);
    const seg = await tx.segment.findFirst({ where: { entryId }, orderBy: { segmentNumber: "desc" }, select: { id: true } });
    if (!seg) throw new NotFoundError("Segment");
    const now = new Date();
    const num = await nextQuotationNumberTx(tx, entryId, now);
    const firstDay = figures.days[0].date;
    const created = await tx.quotation.create({
      data: {
        id: num.id, referenceNumber: num.referenceNumber, versionNumber: num.versionNumber, entryId, segmentId: seg.id,
        state: QuotationState.DRAFT, commercialTerms: { kind: "EVENT", figures, perUnit } as unknown as Prisma.InputJsonValue,
        totalAmount: new Prisma.Decimal(figures.totals.total), currency: "BTN",
        validUntil: hotelLocalTimeOn(new Date(`${firstDay}T00:00:00.000Z`), "00:00"), createdBy: actor.actorId,
      },
    });
    const older = await tx.quotation.findMany({ where: { entryId, id: { not: created.id }, supersededAt: null, state: { not: QuotationState.SUPERSEDED } }, select: { id: true } });
    if (older.length) {
      await tx.quotation.updateMany({ where: { id: { in: older.map((o) => o.id) } }, data: { state: QuotationState.SUPERSEDED, supersededAt: now, supersededById: created.id } });
    }
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    await trace(tx, e, actor, "EVENT.QUOTATION_MADE", { quotationId: created.id, total: figures.totals.total, replaced: older.map((o) => o.id) });
    return created;
  });
}

async function quotationPaper(prisma: PrismaClient, q: { id: string; entryId: string; referenceNumber: string; versionNumber: number; commercialTerms: Prisma.JsonValue; validUntil: Date | null; createdAt: Date }) {
  const terms = q.commercialTerms as unknown as Terms;
  if (terms?.kind !== "EVENT") throw new ValidationError("This quotation is a stay's, not an event's");
  const f = terms.figures;
  const hotel = await loadHotelProfileForRender(prisma);
  const who = await addressedTo(prisma, q.entryId);
  const pct = (r: number) => `${Number((r * 100).toFixed(2))}%`;
  const number = paperNumber(q.referenceNumber, q.versionNumber);
  const html = renderEventQuotationHtml({
    masthead: mastheadFromHotelProfile(hotel),
    number,
    date: formatDocDateLocal(q.createdAt),
    validUntil: q.validUntil ? formatDocDateLocal(new Date(q.validUntil.getTime() - 1)) : null,
    to: who.to,
    forGuest: who.forGuest,
    title: f.title,
    people: f.people,
    paperShows: f.package?.paperShows ?? null,
    bookingRef: q.entryId,
    days: f.days.map((d) => ({
      day: dayHead(d.date),
      rows: [
        ...d.halls.map((h) => ({
          item: `${h.hall}`,
          detail: `${h.startTime}–${h.endTime}${h.setupStyle ? ` · ${h.setupStyle}` : ""}${h.inDayPackage ? " · in the day package" : ""}`,
          per: HIRE_PER[h.hireKind ?? ""] ?? "",
          qty: h.hireKind === "HOURLY" ? Number(h.units).toString() : "1",
          rate: h.isFoc ? "Free of charge" : Number(h.rate) === 0 ? "Free" : formatMoney(h.rate),
          withSc: h.isFoc || Number(h.rate) === 0 ? "—" : formatMoney(terms.perUnit[h.allocationId]?.withServiceCharge),
          withGst: h.isFoc || Number(h.rate) === 0 ? "—" : formatMoney(terms.perUnit[h.allocationId]?.withGst),
          amount: Number(h.net) === 0 ? "—" : formatMoney(h.net),
        })),
        ...d.lines.map((l) => ({
          item: `${l.time ? `${l.time} ` : ""}${l.name}`,
          detail: l.kind === "DAY_PACKAGE" ? (l.covers.join(", ") || null) : l.forWhom,
          per: l.unit === "PER_PIECE" ? "piece" : "head",
          qty: String(l.billed),
          rate: l.isFoc ? "Free of charge" : formatMoney(l.rate),
          withSc: l.isFoc ? "—" : formatMoney(terms.perUnit[l.id]?.withServiceCharge),
          withGst: l.isFoc ? "—" : formatMoney(terms.perUnit[l.id]?.withGst),
          amount: l.isFoc ? "—" : formatMoney(l.net),
        })),
      ],
    })),
    totals: {
      net: formatMoney(f.totals.net),
      serviceCharge: formatMoney(f.totals.serviceCharge),
      gst: formatMoney(f.totals.gst),
      total: formatMoney(f.totals.total),
      serviceChargeLabel: `Service charge @ ${pct(f.rates.serviceChargeRate)}`,
      gstLabel: `GST @ ${pct(f.rates.gstRate)} of net + service charge`,
    },
  });
  return { html, number, email: who.email };
}

/** The quotation's paper: the stored one once sent, else drawn as it stands (not kept). */
export async function eventQuotationPdf(prisma: PrismaClient, quotationId: string) {
  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) throw new NotFoundError("Quotation");
  if (q.pdfStorageKey) return { bytes: await readDocument(q.pdfStorageKey), number: paperNumber(q.referenceNumber, q.versionNumber) };
  const p = await quotationPaper(prisma, q);
  return { bytes: await renderHtmlToPdf(p.html, { fitToPage: true }), number: p.number };
}

export async function sendEventQuotation(
  prisma: PrismaClient,
  actor: Actor,
  quotationId: string,
  input: { channel: "EMAIL" | "WHATSAPP"; to?: string | null },
) {
  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) throw new NotFoundError("Quotation");
  const e = await loadEvent(prisma, q.entryId);
  if (e.currentStage !== Stage.S2) throw new ValidationError("An event's quotation is sent at Negotiation");
  if (q.state === QuotationState.SUPERSEDED) throw new ValidationError("A newer quotation replaced this one — send that one");
  if (q.state === QuotationState.ACCEPTED) throw new ValidationError("This quotation was already accepted");
  const p = await quotationPaper(prisma, q);
  const to = input.to?.trim() || p.email;
  if (input.channel === "EMAIL" && !to) throw new ValidationError("There is no email to send it to — type one, or send it on WhatsApp");

  // Rendered once and kept: what was sent is what is stored.
  let storageKey = q.pdfStorageKey;
  let bytes: Buffer;
  if (storageKey) bytes = await readDocument(storageKey);
  else {
    bytes = await renderHtmlToPdf(p.html, { fitToPage: true });
    storageKey = buildStorageKey("event-quotation", q.id);
    await writeDocument(storageKey, bytes);
  }
  let emailStatus: string | null = null;
  if (input.channel === "EMAIL") {
    const r = await sendEmail(prisma, {
      to: to!,
      subject: `Quotation ${p.number} · ${e.eventBooking!.title}`,
      text: `Please find our quotation ${p.number} for ${e.eventBooking!.title} attached.`,
      html: `<p>Please find our quotation <b>${p.number}</b> for <b>${e.eventBooking!.title}</b> attached.</p>`,
      threadEntryId: e.id,
      attachments: [{ filename: `Quotation ${p.number}.pdf`, content: bytes, contentType: "application/pdf" }],
      paperKind: "quotation",
    });
    emailStatus = r.status;
    if (r.status === "error") throw new ValidationError(`The email did not go: ${r.message}`);
  }
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const updated = await tx.quotation.update({
      where: { id: q.id },
      data: {
        state: QuotationState.SENT, sentAt: now, sentTo: input.channel === "EMAIL" ? to : `WhatsApp${to ? ` ${to}` : ""}`,
        pdfStorageKey: storageKey, pdfChecksum: hashSha256(bytes), pdfRenderedAt: q.pdfRenderedAt ?? now, pdfRenderedBy: q.pdfRenderedBy ?? actor.actorId,
      },
    });
    await tx.entry.update({ where: { id: e.id }, data: { version: { increment: 1 } } });
    await trace(tx, e, actor, "EVENT.QUOTATION_SENT", { quotationId: q.id, channel: input.channel, to: to ?? null, emailStatus });
    return updated;
  });
}

export async function acceptEventQuotation(prisma: PrismaClient, actor: Actor, quotationId: string, input: { method: "WRITTEN" | "VERBAL"; note?: string | null }) {
  return prisma.$transaction(async (tx) => {
    const q = await tx.quotation.findUnique({ where: { id: quotationId } });
    if (!q) throw new NotFoundError("Quotation");
    const e = await loadEvent(tx, q.entryId);
    if (e.currentStage !== Stage.S2) throw new ValidationError("An event's quotation is accepted at Negotiation");
    if (q.state !== QuotationState.SENT) throw new ValidationError(q.state === QuotationState.DRAFT ? "Send the quotation first" : "This quotation is not the one standing — accept the newest");
    const updated = await tx.quotation.update({ where: { id: q.id }, data: { state: QuotationState.ACCEPTED, acceptedAt: new Date(), acceptedBy: actor.actorId } });
    await tx.entry.update({ where: { id: e.id }, data: { version: { increment: 1 } } });
    await trace(tx, e, actor, "EVENT.QUOTATION_ACCEPTED", { quotationId: q.id, method: input.method, note: input.note?.trim() || null });
    return updated;
  });
}

// ---------------------------------------------------------------------------------------------
// The event order — for the kitchen and the hall team, no prices
// ---------------------------------------------------------------------------------------------

export async function makeEventOrder(prisma: PrismaClient, actor: Actor, entryId: string) {
  const e = await loadEvent(prisma, entryId);
  if (!["S4", "S5", "S6", "S7"].includes(e.currentStage)) throw new ValidationError("The event order is made once the event is reserved");
  const f = await eventFigures(prisma, entryId);
  const who = await addressedTo(prisma, entryId);
  const hotel = await loadHotelProfileForRender(prisma);
  const version = e.eventBooking!.orderVersion + 1;
  const now = new Date();
  const html = renderEventOrderHtml({
    masthead: mastheadFromHotelProfile(hotel),
    version,
    bookingRef: entryId,
    enquiryRef: who.enquiryId,
    title: f.title,
    people: f.people,
    who: who.forGuest ? `${who.to} · ${who.forGuest}` : who.to,
    coordinator: who.coordinator,
    madeAt: formatDocDateLocal(now),
    needs: e.eventBooking!.needs,
    teamNotes: e.eventBooking!.teamNotes,
    days: f.days.map((d) => ({
      day: dayHead(d.date),
      rows: [
        ...d.halls.map((h) => ({ time: h.startTime ?? "", what: `${h.hall} set up${h.setupStyle ? `: ${h.setupStyle}` : ""} until ${h.endTime}`, people: String(h.people ?? ""), where: h.hall })),
        ...d.lines.map((l) => ({
          time: l.time ?? "All day",
          what: l.kind === "DAY_PACKAGE" && l.covers.length ? `${l.name}: ${l.covers.join(", ")}` : l.name,
          people: String(l.finalCount ?? l.expected),
          where: [l.forWhom, l.notes].filter(Boolean).join(" · "),
        })),
      ].sort((a, b) => (a.time === "All day" ? "99" : a.time).localeCompare(b.time === "All day" ? "99" : b.time)),
    })),
  });
  const bytes = await renderHtmlToPdf(html, { fitToPage: true });
  const storageKey = buildStorageKey("event-order", `${entryId}-v${version}`, now);
  await writeDocument(storageKey, bytes);
  await prisma.$transaction(async (tx) => {
    await tx.eventBooking.update({ where: { entryId }, data: { orderVersion: version } });
    await tx.entry.update({ where: { id: entryId }, data: { version: { increment: 1 } } });
    await trace(tx, e, actor, "EVENT.ORDER_MADE", { version, storageKey, checksum: hashSha256(bytes) });
  });
  return { version, storageKey };
}

/** A version of the event order, as it was made. */
export async function eventOrderPdf(prisma: PrismaClient, entryId: string, version: number) {
  const t = await prisma.traceEvent.findFirst({
    where: { entryId, eventType: "EVENT.ORDER_MADE", payload: { path: ["version"], equals: version } },
    orderBy: { timestamp: "desc" },
    select: { payload: true },
  });
  const key = (t?.payload as { storageKey?: string } | null)?.storageKey;
  if (!key) throw new NotFoundError("Document");
  return readDocument(key);
}

/** Whether something changed on the event since its newest order was made. */
export async function eventOrderOutOfDate(prisma: PrismaClient, entryId: string) {
  const made = await prisma.traceEvent.findFirst({ where: { entryId, eventType: "EVENT.ORDER_MADE" }, orderBy: { timestamp: "desc" }, select: { timestamp: true } });
  if (!made) return false;
  const change = await prisma.traceEvent.findFirst({
    where: {
      entryId, timestamp: { gt: made.timestamp },
      eventType: { in: ["EVENT.HALL_ADDED", "EVENT.HALL_CHANGED", "EVENT.HALL_REMOVED", "EVENT.PROGRAMME_LINE_ADDED", "EVENT.PROGRAMME_LINE_CHANGED", "EVENT.PROGRAMME_LINE_REMOVED", "EVENT.PROGRAMME_DAY_COPIED", "EVENT.FINAL_NUMBERS_GIVEN", "EVENT.DETAILS_CHANGED"] },
    },
    select: { id: true },
  });
  return !!change;
}
