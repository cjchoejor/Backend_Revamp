/**
 * Reads for the redesigned desk (2026-09-17) — see services/domain/desk-read-service.ts.
 * All L1, all read-only.
 */
import { issueWords } from "../../middleware/validate-body.js";
import { Router } from "express";
import { z } from "zod";
import { EntryStatus, Stage } from "@prisma/client";
import { prisma } from "../../db.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import { ValidationError } from "../../lib/errors.js";
import { guestRepliesOff } from "../../lib/guest-reply-settings.js";
import { hotelDayEndUtc } from "../../lib/stay-dates.js";
import {
  DESK_ACTIVITY_MAX,
  DESK_ALERTS_MAX,
  DESK_LIST_MAX,
  deskMoneyFor,
  deskTimersFor,
  listDeskActivity,
  listDeskAlerts,
  listDeskApprovals,
  listWaitingForFom,
  listDeskBookings,
  listStaffNames,
} from "../../services/domain/desk-read-service.js";
import { buildBillView } from "../../services/domain/bill-view-service.js";

export const deskRouter = Router();
const L1 = requireActorLevel("L1");

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(DESK_LIST_MAX).optional().default(DESK_LIST_MAX),
  status: z.nativeEnum(EntryStatus).optional(),
  stage: z.nativeEnum(Stage).optional(),
  guestProfileId: z.string().min(1).optional(),
});

/** Bookings for Today, Bookings and Billing — names, rooms and standings; no money. */
deskRouter.get("/bookings", L1, async (req, res, next) => {
  try {
    const parsed = listQuery.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(issueWords(parsed.error.issues[0]!), parsed.error.flatten());
    const items = await listDeskBookings(prisma, parsed.data);
    // Which emails' replies are off, so the lists do not say an answer is missing.
    const repliesOff = [...(await guestRepliesOff(prisma)).keys()];
    res.set("Cache-Control", "no-store").json({ items, count: items.length, repliesOff });
  } catch (e) {
    next(e);
  }
});

const moneyBody = z.object({ entryIds: z.array(z.string().min(1)).min(1).max(100) });

/** The money line for many bookings at once — each the booking header's own billing summary. */
deskRouter.post("/bookings/money", L1, validateBody(moneyBody), async (req, res, next) => {
  try {
    const items = await deskMoneyFor(prisma, (req.body as z.infer<typeof moneyBody>).entryIds);
    res.set("Cache-Control", "no-store").json({ items, count: items.length });
  } catch (e) {
    next(e);
  }
});

/** The bill on the Billing page: a booking's, with every other stay of its trip that has one. */
deskRouter.get("/bills/:entryId", L1, async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store").json(await buildBillView(prisma, String(req.params.entryId)));
  } catch (e) {
    next(e);
  }
});

const timersBody = z.object({ entryIds: z.array(z.string().min(1)).min(1).max(100) });

/** The clocks running on many bookings at once — what the list shows against each row. */
deskRouter.post("/bookings/timers", L1, validateBody(timersBody), async (req, res, next) => {
  try {
    const items = await deskTimersFor(prisma, (req.body as z.infer<typeof timersBody>).entryIds);
    res.set("Cache-Control", "no-store").json({ items, count: items.length });
  } catch (e) {
    next(e);
  }
});

/** Staff names for attribution — who recorded what, who holds a booking. */
deskRouter.get("/staff", L1, async (_req, res, next) => {
  try {
    const items = await listStaffNames(prisma);
    res.json({ items, count: items.length });
  } catch (e) {
    next(e);
  }
});

const activityQuery = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
  actorId: z.string().min(1).optional(),
  entryId: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(DESK_ACTIVITY_MAX).optional(),
});

/**
 * What happened on one hotel day, for the desk's read-only Audit. FOM and above: it names who
 * did what across every booking, which is supervision rather than front-desk work.
 */
deskRouter.get("/activity", requireActorLevel("L2"), async (req, res, next) => {
  try {
    const parsed = activityQuery.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(issueWords(parsed.error.issues[0]!), parsed.error.flatten());
    const [y, m, d] = parsed.data.date.split("-").map(Number);
    // Noon UTC falls on the same calendar day at the hotel (UTC+6); the day ends at its midnight.
    const to = hotelDayEndUtc(new Date(Date.UTC(y, m - 1, d, 12)));
    const from = new Date(to.getTime() - 86_400_000);
    const items = await listDeskActivity(prisma, { ...parsed.data, from, to });
    res.set("Cache-Control", "no-store").json({ items, count: items.length, from, to });
  } catch (e) {
    next(e);
  }
});

const alertsQuery = z.object({
  days: z.coerce.number().int().min(1).max(31).optional().default(7),
  limit: z.coerce.number().int().min(1).max(DESK_ALERTS_MAX).optional(),
});

/**
 * The alerts the system sent over the last `days` hotel days, today included (2026-10-23) — the
 * notifications page's second tab. Front desk and up: these alerts are routed to the front desk as
 * well as the FOM and GM, and each says who it was for.
 */
/** Every ask for an approval: those waiting, and those answered in the last `days` (2026-12-01). */
deskRouter.get("/approvals", L1, async (req, res, next) => {
  try {
    const parsed = alertsQuery.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(issueWords(parsed.error.issues[0]!), parsed.error.flatten());
    const to = hotelDayEndUtc(new Date());
    const from = new Date(to.getTime() - parsed.data.days * 86_400_000);
    res.set("Cache-Control", "no-store").json({ ...(await listDeskApprovals(prisma, { from, to })), from, to });
  } catch (e) {
    next(e);
  }
});

/** What waits for the FOM right now (2026-11-26) — the bell asks every few seconds. */
deskRouter.get("/waiting-for-fom", L1, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store").json(await listWaitingForFom(prisma));
  } catch (e) {
    next(e);
  }
});

deskRouter.get("/alerts", L1, async (req, res, next) => {
  try {
    const parsed = alertsQuery.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(issueWords(parsed.error.issues[0]!), parsed.error.flatten());
    const to = hotelDayEndUtc(new Date());
    const from = new Date(to.getTime() - parsed.data.days * 86_400_000);
    const items = await listDeskAlerts(prisma, { from, to, limit: parsed.data.limit });
    res.set("Cache-Control", "no-store").json({ items, count: items.length, from, to, limit: parsed.data.limit ?? DESK_ALERTS_MAX });
  } catch (e) {
    next(e);
  }
});
