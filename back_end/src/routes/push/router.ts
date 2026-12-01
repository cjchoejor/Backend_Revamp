/**
 * Phone notifications (2026-12-01): the hotel's public key for a phone to sign up with, the sign-up
 * itself (one row per device, for the person signed in), taking a device off, and a test to see that
 * it arrives. Anyone signed in may sign a phone up; who is told of an ask is Admin › Rules › Who
 * approves (lib/web-push.ts).
 */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import { pushToStaff, vapidKeys } from "../../lib/web-push.js";

export const pushRouter = Router();

pushRouter.get("/push/key", requireActorLevel("L1"), async (_req, res, next) => {
  try {
    const keys = await vapidKeys(prisma);
    res.set("Cache-Control", "no-store").json({ publicKey: keys.publicKey });
  } catch (e) {
    next(e);
  }
});

/** This person's signed-up devices — the phone compares its own address to say "on" or "off". */
pushRouter.get("/push/subscriptions", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const rows = await prisma.pushSubscription.findMany({
      where: { staffUserId: req.actor!.actorId },
      orderBy: { createdAt: "desc" },
      select: { id: true, endpoint: true, device: true, createdAt: true, lastSentAt: true },
    });
    res.set("Cache-Control", "no-store").json({ items: rows });
  } catch (e) {
    next(e);
  }
});

const subscribeSchema = z.object({
  endpoint: z.string().trim().url().max(2000),
  keys: z.object({ p256dh: z.string().trim().min(1).max(500), auth: z.string().trim().min(1).max(200) }),
  device: z.string().trim().max(80).nullish(),
});

pushRouter.post("/push/subscriptions", requireActorLevel("L1"), validateBody(subscribeSchema), async (req, res, next) => {
  try {
    const { endpoint, keys, device } = req.body as z.infer<typeof subscribeSchema>;
    // A device belongs to whoever signed it up last: the same phone handed to another person moves to them.
    const row = await prisma.pushSubscription.upsert({
      where: { endpoint },
      create: { endpoint, p256dh: keys.p256dh, auth: keys.auth, device: device ?? null, staffUserId: req.actor!.actorId },
      update: { p256dh: keys.p256dh, auth: keys.auth, device: device ?? null, staffUserId: req.actor!.actorId },
      select: { id: true },
    });
    await prisma.traceEvent.create({
      data: {
        eventType: "PUSH.DEVICE_SIGNED_UP",
        actorId: req.actor!.actorId,
        actorLevel: req.actor!.level as never,
        entityType: "PushSubscription",
        entityId: row.id,
        operation: "CREATE",
        timestamp: new Date(),
        payload: { device: device ?? null },
        createdBy: req.actor!.actorId,
      },
    });
    res.status(201).json({ id: row.id });
  } catch (e) {
    next(e);
  }
});

const unsubscribeSchema = z.object({ endpoint: z.string().trim().min(1).max(2000) });

pushRouter.post("/push/subscriptions/remove", requireActorLevel("L1"), validateBody(unsubscribeSchema), async (req, res, next) => {
  try {
    const { endpoint } = req.body as z.infer<typeof unsubscribeSchema>;
    const out = await prisma.pushSubscription.deleteMany({ where: { endpoint, staffUserId: req.actor!.actorId } });
    res.json({ removed: out.count });
  } catch (e) {
    next(e);
  }
});

/** A test notification to this person's own devices. */
pushRouter.post("/push/test", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const out = await pushToStaff(prisma, [req.actor!.actorId], {
      title: "Legphel PMS",
      body: "Notifications are on. You will be told here when an ask waits for your answer.",
      url: "/m",
      tag: "test",
    });
    res.json(out);
  } catch (e) {
    next(e);
  }
});
