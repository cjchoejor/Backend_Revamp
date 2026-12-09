/**
 * Halls, event bookings, and their meals and refreshments (2026-12-10).
 * docs/claude-notes/events-and-catering.md
 */
import { Router } from "express";
import { prisma } from "../../db.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { ValidationError } from "../../lib/errors.js";
import { addUtcDays, hotelTodayUtc } from "../../lib/stay-dates.js";
import { hallDiary } from "../../services/domain/hall-booking-service.js";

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
