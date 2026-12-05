import express, { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { authenticateTill } from "../../lib/pos-till-auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import { pairTill, readBillForTill, receiveBillEvent, tillPing } from "../../services/domain/pos-bill-service.js";
import { listMenuOutlets, readMenuImage, readOutletMenu, replaceOutletMenuFromTill, storeMenuImage } from "../../services/domain/pos-menu-service.js";
import { listInHouseRooms } from "../../services/domain/pos-room-charge-service.js";
import { latestAppRelease, readAppReleaseFile } from "../../services/domain/pos-app-release-service.js";
import { NotFoundError, PolicyGateBlockedError } from "../../lib/errors.js";

/**
 * The restaurant tills' own routes (2026-12-04, POS integration; docs/claude-notes/pos.md), mounted at
 * /api/pos/till BEFORE the staff middleware: a till carries `Authorization: Till <key>`, never a staff
 * sign-in, and its key reaches nothing outside this router. Pairing is the one route without a key.
 */
export const posTillRouter = Router();

posTillRouter.post(
  "/pair",
  validateBody(
    z.object({
      code: z.string().trim().min(1).max(20),
      deviceName: z.string().trim().max(80).nullable().optional(),
      appVersion: z.string().trim().max(40).nullable().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json(await pairTill(prisma, req.body, req.ip ?? "unknown"));
    } catch (e) {
      next(e);
    }
  },
);

posTillRouter.use(authenticateTill());

posTillRouter.get("/ping", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await tillPing(prisma, req.till!));
  } catch (e) {
    next(e);
  }
});

/** Who is in house: every room with a guest, or one room (`?room=204`), with the guests' names. */
posTillRouter.get("/in-house", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    if (!req.till!.outletAllowsRoomCharges) {
      throw new PolicyGateBlockedError("OUTLET_NOT_ALLOWED", `${req.till!.outletName}'s bills are not charged to rooms`);
    }
    const room = typeof req.query.room === "string" ? req.query.room : null;
    res.json({ rooms: await listInHouseRooms(prisma, { roomNumber: room }) });
  } catch (e) {
    next(e);
  }
});

posTillRouter.post(
  "/bill-events",
  validateBody(
    z.object({
      event: z
        .object({
          v: z.number().int(),
          eventId: z.string().trim().min(1).max(80),
          type: z.string().trim().min(1).max(40),
          occurredAt: z.string().trim().min(1).max(40),
          bill: z.record(z.unknown()),
        })
        .passthrough(),
      tz: z.string().trim().max(10).nullable().optional(),
      sentAt: z.string().trim().max(40).nullable().optional(),
      appVersion: z.string().trim().max(40).nullable().optional(),
    }),
  ),
  async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      res.json(await receiveBillEvent(prisma, req.till!, req.body));
    } catch (e) {
      next(e);
    }
  },
);

posTillRouter.get("/bills/:id", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await readBillForTill(prisma, req.till!, req.params.id));
  } catch (e) {
    next(e);
  }
});

/** The outlet's menu as the PMS holds it (for a till to fetch). */
/** The open outlets whose menu this till may fetch (Fetch menu from server, 2026-12-05). */
posTillRouter.get("/outlets", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ outlets: await listMenuOutlets(prisma, req.till!.outletId) });
  } catch (e) {
    next(e);
  }
});

/** This till's outlet's menu, or another open outlet's (`?outlet=OUT-…`), as the PMS holds it. */
posTillRouter.get("/menu", async (req, res, next) => {
  try {
    const asked = typeof req.query.outlet === "string" && req.query.outlet.trim() ? req.query.outlet.trim() : req.till!.outletId;
    if (asked !== req.till!.outletId) {
      const open = await prisma.posOutlet.findFirst({ where: { id: asked, isActive: true }, select: { id: true } });
      if (!open) throw new NotFoundError("Outlet");
    }
    res.set("Cache-Control", "no-store");
    res.json(await readOutletMenu(prisma, asked, { activeOnly: true }));
  } catch (e) {
    next(e);
  }
});

/**
 * The till sends its outlet's whole menu. Its own JSON type, so the app-wide 100 KB JSON parser leaves
 * it alone and this route can take a menu of several hundred items.
 */
const MENU_TYPE = "application/vnd.legphel.menu+json";
posTillRouter.put(
  "/menu",
  express.json({ type: [MENU_TYPE, "application/json"], limit: "4mb" }),
  validateBody(
    z.object({
      categories: z
        .array(
          z.object({
            name: z.string().max(200),
            sortOrder: z.number().int().nullable().optional(),
            active: z.boolean().nullable().optional(),
            subcategories: z
              .array(z.object({ name: z.string().max(200), sortOrder: z.number().int().nullable().optional(), active: z.boolean().nullable().optional() }))
              .nullable()
              .optional(),
          }),
        )
        .max(500),
      items: z
        .array(
          z.object({
            code: z.string().max(80),
            name: z.string().max(300),
            category: z.string().max(200),
            subcategory: z.string().max(200).nullable().optional(),
            price: z.number().int().min(0),
            description: z.string().max(2000).nullable().optional(),
            available: z.boolean().nullable().optional(),
            destination: z.string().max(200).nullable().optional(),
            sortOrder: z.number().int().nullable().optional(),
            imageSha256: z.string().regex(/^[0-9a-fA-F]{64}$/).nullable().optional(),
          }),
        )
        .max(5000),
    }),
  ),
  async (req, res, next) => {
    try {
      res.json(await replaceOutletMenuFromTill(prisma, req.till!, req.body));
    } catch (e) {
      next(e);
    }
  },
);

/** One item's photo, as raw bytes. */
posTillRouter.put(
  "/menu/items/:code/image",
  express.raw({ type: ["image/*", "application/octet-stream"], limit: "12mb" }),
  async (req, res, next) => {
    try {
      res.json(
        await storeMenuImage(prisma, req.till!, req.params.code, req.body as Buffer, {
          contentType: req.header("content-type") ?? null,
          originalName: req.header("x-file-name") ?? null,
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);

/** The newest till app the PMS offers, or null (2026-12-05: updates through the PMS). */
posTillRouter.get("/app-update", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ latest: await latestAppRelease(prisma) });
  } catch (e) {
    next(e);
  }
});

/**
 * That version's APK; the till checks its SHA-256 before handing it to Android's installer.
 * `Range: bytes=N-` gives the rest from byte N (2026-12-05): a download cut off part way (the emulator
 * did, at about 24 of 28 MB; a weak mobile signal would) carries on instead of starting again.
 */
posTillRouter.get("/app-update/:id/apk", async (req, res, next) => {
  try {
    const f = await readAppReleaseFile(prisma, req.params.id);
    const total = f.bytes.length;
    res.set("Content-Type", "application/vnd.android.package-archive");
    res.set("Accept-Ranges", "bytes");
    res.set("X-Sha256", f.sha256);
    res.set("Content-Disposition", `attachment; filename="legphel-pos-${f.versionName}.apk"`);
    res.set("Cache-Control", "no-store");
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? "").trim());
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
      if (start >= total || start > end) {
        res.status(416).set("Content-Range", `bytes */${total}`).end();
        return;
      }
      res.status(206);
      res.set("Content-Range", `bytes ${start}-${end}/${total}`);
      res.set("Content-Length", String(end - start + 1));
      res.end(f.bytes.subarray(start, end + 1));
      return;
    }
    res.set("Content-Length", String(total));
    res.send(f.bytes);
  } catch (e) {
    next(e);
  }
});

posTillRouter.get("/menu/images/:id", async (req, res, next) => {
  try {
    // Any outlet's photo: a till may fetch another outlet's menu with its photos (2026-12-05).
    const img = await readMenuImage(prisma, req.params.id);
    res.set("Content-Type", img.contentType);
    res.set("Cache-Control", "private, max-age=86400");
    res.set("ETag", `"${img.etag}"`);
    res.send(img.bytes);
  } catch (e) {
    next(e);
  }
});
