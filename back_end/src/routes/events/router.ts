/**
 * Halls, event bookings, and their meals and refreshments (2026-12-10).
 * docs/claude-notes/events-and-catering.md
 */
import { readEventCheck } from "../../policies/27-work-order/p67-conference-verification-required.js";
import { Router } from "express";
import { prisma } from "../../db.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { ValidationError } from "../../lib/errors.js";
import { addUtcDays, hotelTodayUtc } from "../../lib/stay-dates.js";
import { findHallConflicts, hallDiary, hallTakenWords, hallWindow } from "../../services/domain/hall-booking-service.js";
import { z } from "zod";
import { HallHireKind, Stage } from "@prisma/client";
import { validateBody } from "../../middleware/validate-body.js";
import * as ev from "../../services/domain/event-booking-service.js";
import * as papers from "../../services/domain/event-papers-service.js";
import { eventPriceListForEntry } from "../../lib/event-price-list.js";
import { postEventDay } from "../../services/domain/event-posting-service.js";
import { readBillWays, setBillWay } from "../../services/domain/bill-way-service.js";

export const eventsRouter = Router();
const L1 = requireActorLevel("L1");
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const ymdParam = (v: unknown, what: string) => {
  if (typeof v !== "string" || !YMD.test(v)) throw new ValidationError(`${what} is not a date`);
  return new Date(`${v}T00:00:00.000Z`);
};

/** Which hall is taken when: every hall and its bookings, day by day (from–to, both included; at most 62 days). */
eventsRouter.get("/halls/diary", L1, async (req, res, next) => {
  try {
    const from = req.query.from ? ymdParam(req.query.from, "From") : hotelTodayUtc();
    const to = req.query.to ? ymdParam(req.query.to, "To") : addUtcDays(from, 6);
    if (to < from) throw new ValidationError("The end date is before the start date");
    if ((to.getTime() - from.getTime()) / 86_400_000 > 62) throw new ValidationError("Show at most two months at once");
    res.set("Cache-Control", "no-store");
    res.json(await hallDiary(prisma, from, to));
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------------------------
// Event bookings
// ---------------------------------------------------------------------------------------------

const actorOf = (req: { actor?: { actorId: string; level: ev.Actor["actorLevel"] } }): ev.Actor => ({ actorId: req.actor!.actorId, actorLevel: req.actor!.level });
const ymd = z.string().regex(YMD, "The day is not a date");
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, "The time is not a time — type it as 09:30");
const amount = z.union([z.number().nonnegative(), z.string().regex(/^\d+(\.\d{1,2})?$/, "The price is not an amount")]);
const hireKind = z.enum(["FULL_DAY", "HALF_DAY", "HOURLY"]);
const hallDay = z.object({
  date: ymd,
  spaceId: z.string().trim().min(1, "Pick a hall"),
  hireKind,
  startTime: time.optional().nullable(),
  endTime: time.optional().nullable(),
  people: z.number().int().min(1).optional().nullable(),
  setupStyle: z.string().trim().max(60).optional().nullable(),
  rate: amount.optional().nullable(),
});
const createSchema = z.object({
  inquiryId: z.string().trim().min(1).optional().nullable(),
  title: z.string().trim().min(1, "Say what the event is").max(120),
  people: z.number().int().min(1, "Say how many people the event is for"),
  needs: z.string().trim().max(500).optional().nullable(),
  teamNotes: z.string().trim().max(1000).optional().nullable(),
  day: hallDay.optional().nullable(),
});

/** An event of its own, on an enquiry already made (the new-enquiry screen makes the enquiry first). */
eventsRouter.post("/events", L1, validateBody(createSchema), async (req, res, next) => {
  try {
    if (!req.body.inquiryId) throw new ValidationError("Say which enquiry the event belongs to");
    res.status(201).json(await ev.createEventBooking(prisma, actorOf(req), req.body));
  } catch (e) { next(e); }
});

/** Add an event to a booking already made — a guest booked, or in the house, asks for a hall. */
eventsRouter.post("/entries/:id/events", L1, validateBody(createSchema.omit({ inquiryId: true })), async (req, res, next) => {
  try {
    res.status(201).json(await ev.createEventBooking(prisma, actorOf(req), { ...req.body, fromEntryId: String(req.params.id) }));
  } catch (e) { next(e); }
});

/** Everything the desk shows of an event: what it is, its figures, what holds its step, its papers. */
eventsRouter.get("/entries/:id/event", L1, async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const e = await ev.loadEvent(prisma, id);
    const [figures, readiness, due, orderOutOfDate, quotations, folio, check] = await Promise.all([
      ev.eventFigures(prisma, id),
      ev.eventReadiness(prisma, id),
      ev.finalNumbersDueAt(prisma, e),
      papers.eventOrderOutOfDate(prisma, id),
      prisma.quotation.findMany({
        where: { entryId: id }, orderBy: [{ createdAt: "desc" }],
        select: { id: true, referenceNumber: true, versionNumber: true, state: true, totalAmount: true, sentAt: true, sentTo: true, acceptedAt: true, createdAt: true, supersededAt: true },
      }),
      e.folio ? prisma.folio.findUnique({ where: { id: e.folio.id }, select: { id: true, state: true, billingModel: true, outstandingBalance: true } }) : null,
      readEventCheck(prisma, id),
    ]);
    const party = e.inquiry.corporateAccountId ? "CORPORATE" : e.inquiry.travelAgentId ? "TRAVEL_AGENT" : null;
    res.set("Cache-Control", "no-store");
    res.json({
      booking: e.eventBooking,
      figures,
      readiness,
      finalNumbers: { dueAt: due.at?.toISOString() ?? null, own: due.own, givenAt: e.eventBooking!.finalNumbersGivenAt?.toISOString() ?? null, past: !!due.at && due.at < new Date() },
      order: { version: e.eventBooking!.orderVersion, outOfDate: orderOutOfDate },
      quotations: quotations.map((q) => ({ ...q, totalAmount: q.totalAmount.toFixed(2) })),
      folio: folio ? { ...folio, outstandingBalance: folio.outstandingBalance.toFixed(2) } : null,
      payerChoices: party ? ["DIRECT_BILL", "GUEST_PAY"] : ["GUEST_PAY"],
      party,
      check,
    });
  } catch (e) { next(e); }
});

// The check before Reserve (Policy 67, 2026-12-10) — who may is set in Admin › Who approves.
const checkSchema = z.object({
  venue: z.boolean().optional(),
  catering: z.boolean().optional(),
  audioVisual: z.boolean().optional(),
  note: z.string().trim().max(500, "The note is longer than 500 characters — shorten it").optional().nullable(),
});
eventsRouter.post("/entries/:id/event/check", L1, validateBody(checkSchema), async (req, res, next) => {
  try { res.json(await ev.checkEvent(prisma, actorOf(req), String(req.params.id), req.body)); } catch (e) { next(e); }
});

eventsRouter.get("/entries/:id/event/price-list", L1, async (req, res, next) => {
  try { res.json(await eventPriceListForEntry(prisma, String(req.params.id))); } catch (e) { next(e); }
});

const detailsSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  people: z.number().int().min(1).optional(),
  needs: z.string().trim().max(500).optional().nullable(),
  teamNotes: z.string().trim().max(1000).optional().nullable(),
  finalNumbersDueAt: z.string().datetime({ message: "The final numbers' time is not a time" }).optional().nullable(),
});
eventsRouter.patch("/entries/:id/event", L1, validateBody(detailsSchema), async (req, res, next) => {
  try { res.json(await ev.updateEventDetails(prisma, actorOf(req), String(req.params.id), req.body)); } catch (e) { next(e); }
});

eventsRouter.post("/entries/:id/event/halls", L1, validateBody(hallDay.extend({ allocationId: z.string().trim().min(1).optional().nullable() })), async (req, res, next) => {
  try { res.json(await ev.setEventHall(prisma, actorOf(req), String(req.params.id), req.body)); } catch (e) { next(e); }
});
// A hall's own terms (2026-12-10): its service charge waived, or the hire free of charge.
eventsRouter.patch("/entries/:id/event/halls/:allocationId", L1, validateBody(z.object({ serviceChargeApplies: z.boolean().optional(), isFoc: z.boolean().optional() })), async (req, res, next) => {
  try { res.json(await ev.setHallTerms(prisma, actorOf(req), String(req.params.id), String(req.params.allocationId), req.body)); } catch (e) { next(e); }
});
eventsRouter.delete("/entries/:id/event/halls/:allocationId", L1, async (req, res, next) => {
  try { res.json(await ev.removeEventHall(prisma, actorOf(req), String(req.params.id), String(req.params.allocationId))); } catch (e) { next(e); }
});

const lineSchema = z.object({
  eventDate: ymd,
  time: time.optional().nullable(),
  cateringItemId: z.string().trim().min(1).optional().nullable(),
  name: z.string().trim().max(120).optional().nullable(),
  kind: z.enum(["BREAKFAST", "LUNCH", "DINNER", "REFRESHMENT", "EXTRA", "DAY_PACKAGE"]).optional().nullable(),
  unit: z.enum(["PER_HEAD", "PER_PIECE"]).optional().nullable(),
  rate: amount.optional().nullable(),
  forWhom: z.string().trim().max(80).optional().nullable(),
  expected: z.number().int().min(1, "Say how many"),
  notes: z.string().trim().max(300).optional().nullable(),
  serviceChargeApplies: z.boolean().optional().nullable(),
  isFoc: z.boolean().optional().nullable(),
});
eventsRouter.post("/entries/:id/event/lines", L1, validateBody(lineSchema), async (req, res, next) => {
  try { res.status(201).json(await ev.addProgrammeLine(prisma, actorOf(req), String(req.params.id), req.body)); } catch (e) { next(e); }
});
const linePatch = z.object({
  time: time.optional().nullable(),
  expected: z.number().int().min(1).optional(),
  finalCount: z.number().int().min(0).optional().nullable(),
  served: z.number().int().min(0).optional().nullable(),
  rate: amount.optional().nullable(),
  forWhom: z.string().trim().max(80).optional().nullable(),
  notes: z.string().trim().max(300).optional().nullable(),
  serviceChargeApplies: z.boolean().optional(),
  isFoc: z.boolean().optional(),
});
eventsRouter.patch("/entries/:id/event/lines/:lineId", L1, validateBody(linePatch), async (req, res, next) => {
  try { res.json(await ev.updateProgrammeLine(prisma, actorOf(req), String(req.params.id), String(req.params.lineId), req.body)); } catch (e) { next(e); }
});
eventsRouter.delete("/entries/:id/event/lines/:lineId", L1, async (req, res, next) => {
  try { res.json(await ev.removeProgrammeLine(prisma, actorOf(req), String(req.params.id), String(req.params.lineId))); } catch (e) { next(e); }
});
eventsRouter.post("/entries/:id/event/lines/copy-day", L1, validateBody(z.object({ from: ymd, to: ymd })), async (req, res, next) => {
  try { res.json(await ev.copyProgrammeDay(prisma, actorOf(req), String(req.params.id), req.body.from, req.body.to)); } catch (e) { next(e); }
});

eventsRouter.post(
  "/entries/:id/event/final-numbers",
  L1,
  // The numbers may be marked final as they stand (2026-12-10): the desk keeps one count a line, How many.
  validateBody(z.object({ lines: z.array(z.object({ id: z.string().trim().min(1), finalCount: z.number().int().min(0) })).default([]) })),
  async (req, res, next) => {
    try { res.json(await ev.giveFinalNumbers(prisma, actorOf(req), String(req.params.id), req.body.lines)); } catch (e) { next(e); }
  },
);

eventsRouter.post("/entries/:id/event/payer", L1, validateBody(z.object({ payer: z.enum(["DIRECT_BILL", "GUEST_PAY"]) })), async (req, res, next) => {
  try { res.json(await ev.setEventPayer(prisma, actorOf(req), String(req.params.id), req.body.payer)); } catch (e) { next(e); }
});

eventsRouter.post("/entries/:id/event/quotation", L1, async (req, res, next) => {
  try { res.status(201).json(await papers.makeEventQuotation(prisma, actorOf(req), String(req.params.id))); } catch (e) { next(e); }
});
eventsRouter.post(
  "/event-quotations/:id/send",
  L1,
  validateBody(z.object({ channel: z.enum(["EMAIL", "WHATSAPP"]), to: z.string().trim().max(200).optional().nullable() })),
  async (req, res, next) => {
    try { res.json(await papers.sendEventQuotation(prisma, actorOf(req), String(req.params.id), req.body)); } catch (e) { next(e); }
  },
);
eventsRouter.post(
  "/event-quotations/:id/accept",
  L1,
  validateBody(z.object({ method: z.enum(["WRITTEN", "VERBAL"]), note: z.string().trim().max(500).optional().nullable() })),
  async (req, res, next) => {
    try { res.json(await papers.acceptEventQuotation(prisma, actorOf(req), String(req.params.id), req.body)); } catch (e) { next(e); }
  },
);
eventsRouter.get("/event-quotations/:id/pdf", L1, async (req, res, next) => {
  try {
    const p = await papers.eventQuotationPdf(prisma, String(req.params.id));
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="Quotation ${p.number}.pdf"`);
    res.send(p.bytes);
  } catch (e) { next(e); }
});

eventsRouter.post("/entries/:id/event/order", L1, async (req, res, next) => {
  try { res.status(201).json(await papers.makeEventOrder(prisma, actorOf(req), String(req.params.id))); } catch (e) { next(e); }
});
eventsRouter.get("/entries/:id/event/order/:version/pdf", L1, async (req, res, next) => {
  try {
    const v = Number(req.params.version);
    if (!Number.isInteger(v) || v < 1) throw new ValidationError("No such version of the event order");
    const bytes = await papers.eventOrderPdf(prisma, String(req.params.id), v);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="Event order ${req.params.id} v${v}.pdf"`);
    res.send(bytes);
  } catch (e) { next(e); }
});

eventsRouter.post(
  "/entries/:id/event/move",
  L1,
  validateBody(z.object({ to: z.enum(["S2", "S3", "S4", "S5", "S7", "S8", "S9"]), version: z.number().int().optional() })),
  async (req, res, next) => {
    try { res.json(await ev.moveEvent(prisma, actorOf(req), String(req.params.id), { to: req.body.to as Stage, version: req.body.version })); } catch (e) { next(e); }
  },
);
eventsRouter.post("/entries/:id/event/cancel", L1, validateBody(z.object({ reason: z.string().trim().min(1, "Say why the event is called off").max(500) })), async (req, res, next) => {
  try { res.json(await ev.cancelEvent(prisma, actorOf(req), String(req.params.id), req.body.reason)); } catch (e) { next(e); }
});

/** Before a hall is picked: is it free then, does the party fit, and what it costs this booking. */
eventsRouter.post(
  "/halls/check",
  L1,
  validateBody(hallDay.extend({ entryId: z.string().trim().min(1).optional().nullable() }).omit({ rate: true })),
  async (req, res, next) => {
    try {
      const b = req.body as z.infer<typeof hallDay> & { entryId?: string | null };
      const space = await prisma.space.findUnique({ where: { id: b.spaceId } });
      if (!space) throw new ValidationError("Pick a hall");
      const date = new Date(`${b.date}T00:00:00.000Z`);
      const w = hallWindow(b.hireKind as HallHireKind, b.startTime, b.endTime);
      const clashes = await findHallConflicts(prisma, { spaceId: space.id, eventDate: date, startTime: w.startTime, endTime: w.endTime, excludeEntryId: b.entryId ?? undefined });
      const dayW = date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
      const fits = !b.people || space.capacity === 0 || b.people <= space.capacity;
      const { eventPackageForEntry, hallRateFor } = await import("../../lib/event-price-list.js");
      const pkg = b.entryId ? await eventPackageForEntry(prisma, b.entryId) : null;
      const rate = hallRateFor(space, b.hireKind as HallHireKind, pkg);
      res.json({
        free: clashes.length === 0 && space.isAvailable && !space.isDeficient,
        words: !space.isAvailable ? `${space.name} is not in use` : space.isDeficient ? `${space.name} has a fault reported` : clashes.length ? hallTakenWords(space.name, dayW, clashes, space.turnaroundMinutes) : `${space.name} is free on ${dayW} from ${w.startTime} to ${w.endTime}`,
        fits,
        capacity: space.capacity,
        startTime: w.startTime,
        endTime: w.endTime,
        units: w.units.toFixed(2),
        rate: rate ? { rate: rate.rate.toFixed(2), from: rate.from, amount: rate.rate.mul(w.units).toDecimalPlaces(2).toFixed(2) } : null,
      });
    } catch (e) { next(e); }
  },
);

/** A day of the event on the bill — from the day itself on (the night audit does it once the day has ended). */
eventsRouter.post("/entries/:id/event/post-day", L1, validateBody(z.object({ day: ymd })), async (req, res, next) => {
  try { res.json(await postEventDay(prisma, actorOf(req), String(req.params.id), req.body.day, "DESK")); } catch (e) { next(e); }
});

/** How the enquiry's bills go — one, rooms and food apart, or each guest their own — and the bills as they stand each way. */
eventsRouter.get("/entries/:id/bill-way", L1, async (req, res, next) => {
  try { res.set("Cache-Control", "no-store"); res.json(await readBillWays(prisma, String(req.params.id))); } catch (e) { next(e); }
});
eventsRouter.post("/entries/:id/bill-way", L1, validateBody(z.object({ way: z.enum(["ONE_BILL", "ROOMS_AND_FOOD", "EACH_GUEST"]) })), async (req, res, next) => {
  try { res.json(await setBillWay(prisma, actorOf(req), String(req.params.id), req.body.way)); } catch (e) { next(e); }
});
