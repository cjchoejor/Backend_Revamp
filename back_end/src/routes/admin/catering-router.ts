/**
 * Event price-list items (2026-12-10): a party's on its package, or the hotel's own list.
 * docs/claude-notes/events-and-catering.md
 */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import * as svc from "../../services/admin/catering-admin-service.js";

export const adminCateringRouter = Router();
const L4 = requireActorLevel("L4");

const money = z.union([z.number().nonnegative(), z.string().regex(/^\d+(\.\d{1,2})?$/, "The rate is not an amount")]);
const kind = z.enum(["BREAKFAST", "LUNCH", "DINNER", "REFRESHMENT", "EXTRA", "DAY_PACKAGE"]);
const unit = z.enum(["PER_HEAD", "PER_PIECE"]);

const createSchema = z.object({
  ratePackageId: z.string().trim().min(1).max(64).optional().nullable(),
  kind,
  name: z.string().trim().min(1, "Give the item a name").max(120),
  description: z.string().trim().max(500).optional().nullable(),
  unit: unit.optional(),
  rate: money,
  covers: z.array(z.string().trim().max(80)).max(20).optional(),
  includesHall: z.boolean().optional(),
});
const patchSchema = createSchema.omit({ ratePackageId: true }).partial().extend({ sortOrder: z.number().int().min(0).max(10000).optional() });

/** ?ratePackageId=X for a party's list; none for the hotel's own. */
adminCateringRouter.get("/catering-items", L4, async (req, res, next) => {
  try {
    const id = typeof req.query.ratePackageId === "string" && req.query.ratePackageId ? req.query.ratePackageId : null;
    res.json({ items: await svc.listCateringItems(prisma, id, req.query.retired === "1") });
  } catch (e) { next(e); }
});

adminCateringRouter.post("/catering-items", L4, validateBody(createSchema), async (req, res, next) => {
  try { res.status(201).json(await svc.createCateringItem(prisma, req.body, req.actor!.actorId)); } catch (e) { next(e); }
});

adminCateringRouter.patch("/catering-items/:id", L4, validateBody(patchSchema), async (req, res, next) => {
  try { res.json(await svc.updateCateringItem(prisma, String(req.params.id), req.body, req.actor!.actorId)); } catch (e) { next(e); }
});

adminCateringRouter.post("/catering-items/:id/retire", L4, async (req, res, next) => {
  try { res.json(await svc.retireCateringItem(prisma, String(req.params.id), req.actor!.actorId)); } catch (e) { next(e); }
});
