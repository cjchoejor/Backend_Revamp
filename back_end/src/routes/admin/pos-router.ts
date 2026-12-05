import express, { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import * as svc from "../../services/admin/pos-admin-service.js";
import { listAppReleases, publishAppRelease, withdrawAppRelease } from "../../services/domain/pos-app-release-service.js";

/**
 * Admin › Outlets & tills (2026-12-04, POS integration). The operator's own request, not an ACIG
 * section; docs/claude-notes/pos.md.
 */
export const adminPosRouter = Router();

const L4 = requireActorLevel("L4");

const outletSchema = z.object({
  code: z.string().trim().max(20).optional(),
  name: z.string().trim().max(80).optional(),
  legacyName: z.string().trim().max(120).nullable().optional(),
  lineType: z.enum(["F_AND_B", "SERVICE", "OTHER"]).optional(),
  allowsRoomCharges: z.boolean().optional(),
  billTitle: z.string().trim().max(120).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  email: z.string().trim().max(160).nullable().optional(),
  gstTpn: z.string().trim().max(40).nullable().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
});

adminPosRouter.get("/pos/outlets", L4, async (_req, res, next) => {
  try {
    res.json({ outlets: await svc.listOutlets(prisma) });
  } catch (e) {
    next(e);
  }
});

adminPosRouter.post("/pos/outlets", L4, validateBody(outletSchema), async (req, res, next) => {
  try {
    res.status(201).json(await svc.createOutlet(prisma, req.actor!.actorId, req.body));
  } catch (e) {
    next(e);
  }
});

adminPosRouter.patch("/pos/outlets/:id", L4, validateBody(outletSchema), async (req, res, next) => {
  try {
    res.json(await svc.updateOutlet(prisma, req.actor!.actorId, req.params.id, req.body));
  } catch (e) {
    next(e);
  }
});

adminPosRouter.get("/pos/tills", L4, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ tills: await svc.listTills(prisma) });
  } catch (e) {
    next(e);
  }
});

adminPosRouter.post(
  "/pos/tills",
  L4,
  validateBody(
    z.object({
      outletId: z.string().trim().min(1).max(64),
      name: z.string().trim().min(1, "Type the till's name").max(80),
      billPrefix: z.string().trim().min(2).max(4),
    }),
  ),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      res.status(201).json(await svc.createTill(prisma, req.actor!.actorId, req.body));
    } catch (e) {
      next(e);
    }
  },
);

adminPosRouter.patch(
  "/pos/tills/:id",
  L4,
  validateBody(
    z.object({
      name: z.string().trim().max(80).optional(),
      billPrefix: z.string().trim().max(4).optional(),
      isActive: z.boolean().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await svc.updateTill(prisma, req.actor!.actorId, req.params.id, req.body));
    } catch (e) {
      next(e);
    }
  },
);

adminPosRouter.post("/pos/tills/:id/pairing-code", L4, async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await svc.issuePairingCode(prisma, req.actor!.actorId, req.params.id));
  } catch (e) {
    next(e);
  }
});

adminPosRouter.post("/pos/tills/:id/revoke", L4, async (req, res, next) => {
  try {
    res.json(await svc.revokeTill(prisma, req.actor!.actorId, req.params.id));
  } catch (e) {
    next(e);
  }
});

/** Delete a till or an outlet that has no bills (2026-12-05); one with bills is refused in words. */
adminPosRouter.delete("/pos/tills/:id", L4, async (req, res, next) => {
  try {
    res.json(await svc.deleteTill(prisma, req.actor!.actorId, req.params.id));
  } catch (e) {
    next(e);
  }
});

adminPosRouter.delete("/pos/outlets/:id", L4, async (req, res, next) => {
  try {
    res.json(await svc.deleteOutlet(prisma, req.actor!.actorId, req.params.id));
  } catch (e) {
    next(e);
  }
});

// ── The till app's versions (2026-12-05: updates through the PMS) ──

adminPosRouter.get("/pos/app-releases", L4, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ releases: await listAppReleases(prisma) });
  } catch (e) {
    next(e);
  }
});

/** Publish a new version: the APK as the body; the version is read from the file itself. */
adminPosRouter.post(
  "/pos/app-releases",
  L4,
  express.raw({ type: ["application/vnd.android.package-archive", "application/octet-stream"], limit: "200mb" }),
  async (req, res, next) => {
    try {
      const notes = req.header("x-release-notes");
      res.status(201).json(await publishAppRelease(prisma, req.actor!.actorId, req.body as Buffer, notes ? decodeURIComponent(notes) : null));
    } catch (e) {
      next(e);
    }
  },
);

adminPosRouter.post("/pos/app-releases/:id/withdraw", L4, async (req, res, next) => {
  try {
    res.json(await withdrawAppRelease(prisma, req.actor!.actorId, req.params.id));
  } catch (e) {
    next(e);
  }
});

