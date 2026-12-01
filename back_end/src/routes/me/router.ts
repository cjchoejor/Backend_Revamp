/**
 * The person signed in, about themselves (2026-12-01): choose their own PIN — at the first sign-in,
 * after the admin reset it, or whenever they like. The only route open to someone who must choose
 * their PIN before anything else (middleware/auth.ts).
 */
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import { changeOwnPin } from "../../services/infrastructure/session-service.js";

export const meRouter = Router();

const changePinSchema = z.object({
  currentPin: z.string().trim().min(1, "Type your current PIN").max(12),
  newPin: z.string().trim().regex(/^\d{4}$/, "A PIN is 4 digits"),
});

meRouter.post("/me/pin", requireActorLevel("L1"), validateBody(changePinSchema), async (req, res, next) => {
  try {
    res.json(await changeOwnPin(prisma, req.actor!.actorId, req.body as z.infer<typeof changePinSchema>));
  } catch (e) {
    next(e);
  }
});
