import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { NotFoundError } from "../../lib/errors.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import { readMenuImage, readOutletMenu } from "../../services/domain/pos-menu-service.js";
import { listDashboardBills, posDashboard, readDashboardBill } from "../../services/domain/pos-dashboard-service.js";
import { enforceMayView } from "../../lib/view-access.js";
import {
  listChitsForEntry,
  listChitsNeedingTheDesk,
  listInHouseRooms,
  postChitFromDesk,
  refuseChit,
  takeOffVoidedChit,
} from "../../services/domain/pos-room-charge-service.js";

/**
 * The desk's side of the restaurant tills (2026-12-04, POS integration; docs/claude-notes/pos.md):
 * the Chits waiting card, a bill's dishes, the outlets' menus. Staff sign-in, like every desk route.
 */
export const posDeskRouter = Router();

const actorOf = (req: { actor?: { actorId: string; level: string } }) => ({
  actorId: req.actor!.actorId,
  actorLevel: req.actor!.level as "L1" | "L2" | "L3" | "L4",
});

/**
 * The POS tab's dashboard (2026-12-07): sales, how it was paid, the dishes and the tills for a day or a
 * range, one outlet or all. Only for those Admin › Outlets and tills › Who sees POS lets in.
 */
posDeskRouter.get("/pos/dashboard", requireActorLevel("L1"), async (req, res, next) => {
  try {
    await enforceMayView(prisma, "POS_DASHBOARD", req.actor?.level);
    const q = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
    res.set("Cache-Control", "no-store");
    res.json(await posDashboard(prisma, { from: q(req.query.from), to: q(req.query.to), outletId: q(req.query.outlet) }));
  } catch (e) {
    next(e);
  }
});

/** The POS tab's Bills (2026-12-07): the bills of a day or a range, one outlet or all; and one in full. */
posDeskRouter.get("/pos/bills", requireActorLevel("L1"), async (req, res, next) => {
  try {
    await enforceMayView(prisma, "POS_DASHBOARD", req.actor?.level);
    const q = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
    res.set("Cache-Control", "no-store");
    res.json(
      await listDashboardBills(prisma, {
        from: q(req.query.from),
        to: q(req.query.to),
        outletId: q(req.query.outlet),
        kind: q(req.query.kind),
        mode: q(req.query.mode),
        find: q(req.query.find),
        take: Number(q(req.query.take)) || null,
      }),
    );
  } catch (e) {
    next(e);
  }
});

posDeskRouter.get("/pos/bills/:id", requireActorLevel("L1"), async (req, res, next) => {
  try {
    await enforceMayView(prisma, "POS_DASHBOARD", req.actor?.level);
    res.set("Cache-Control", "no-store");
    res.json(await readDashboardBill(prisma, req.params.id));
  } catch (e) {
    next(e);
  }
});

/** A booking's restaurant bills: waiting, posted, refused, voided at the till. */
posDeskRouter.get("/entries/:id/pos-charges", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ chits: await listChitsForEntry(prisma, req.params.id) });
  } catch (e) {
    next(e);
  }
});

/** Hotel-wide: the restaurant bills waiting for the desk. */
posDeskRouter.get("/pos/room-charges/waiting", requireActorLevel("L1"), async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ chits: await listChitsNeedingTheDesk(prisma) });
  } catch (e) {
    next(e);
  }
});

/** Who is in house — the stays a waiting bill can be posted to. */
posDeskRouter.get("/pos/in-house", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const room = typeof req.query.room === "string" ? req.query.room : null;
    res.json({ rooms: await listInHouseRooms(prisma, { roomNumber: room }) });
  } catch (e) {
    next(e);
  }
});

posDeskRouter.post(
  "/pos/room-charges/:billId/post",
  requireActorLevel("L1"),
  validateBody(
    z.object({
      entryId: z.string().trim().max(64).nullable().optional(),
      roomNumber: z.string().trim().max(20).nullable().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await postChitFromDesk(prisma, actorOf(req), req.params.billId, req.body));
    } catch (e) {
      next(e);
    }
  },
);

posDeskRouter.post(
  "/pos/room-charges/:billId/refuse",
  requireActorLevel("L2"),
  validateBody(z.object({ reason: z.string().trim().min(1, "Say why the bill is refused").max(1000) })),
  async (req, res, next) => {
    try {
      res.json(await refuseChit(prisma, actorOf(req), req.params.billId, req.body.reason));
    } catch (e) {
      next(e);
    }
  },
);

/** A bill the till voided after it posted: off the folio with a correction (or the FOM's, once settled). */
posDeskRouter.post("/pos/room-charges/:billId/take-off", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.json(await takeOffVoidedChit(prisma, actorOf(req), req.params.billId));
  } catch (e) {
    next(e);
  }
});

/** A till bill in full, dish by dish, with the till's audit trail. */
posDeskRouter.get("/pos/bills/:id", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const bill = await prisma.posBill.findUnique({
      where: { id: req.params.id },
      include: {
        lines: { orderBy: { position: "asc" } },
        payments: { orderBy: { at: "asc" } },
        audit: { orderBy: [{ at: "asc" }, { id: "asc" }] },
        outlet: { select: { id: true, code: true, name: true } },
        till: { select: { id: true, name: true } },
        roomCharge: true,
        folioLine: { select: { id: true, folioId: true } },
      },
    });
    if (!bill) throw new NotFoundError("Restaurant bill");
    res.json(bill);
  } catch (e) {
    next(e);
  }
});

/** An outlet's menu with its photos' ids (Admin › Outlets & tills reads it). */
posDeskRouter.get("/pos/outlets/:id/menu", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await readOutletMenu(prisma, req.params.id));
  } catch (e) {
    next(e);
  }
});

posDeskRouter.get("/pos/menu-images/:id", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const img = await readMenuImage(prisma, req.params.id);
    res.set("Content-Type", img.contentType);
    res.set("Cache-Control", "private, max-age=86400");
    res.set("ETag", `"${img.etag}"`);
    res.send(img.bytes);
  } catch (e) {
    next(e);
  }
});
