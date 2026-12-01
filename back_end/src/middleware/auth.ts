import type { RequestHandler } from "express";
import { runWithRequestActor } from "../lib/request-actor-context.js";
import { AuthorizationError, PolicyGateBlockedError, SignInRequiredError, ValidationError } from "../lib/errors.js";
import { verifySessionJwt } from "../services/infrastructure/session-service.js";
import { prisma } from "../db.js";
import type { ActorLevel, RequestActor } from "../types/actor.js";

export type { ActorLevel, RequestActor };

const rank: Record<ActorLevel, number> = { L1: 1, L2: 2, L3: 3, L4: 4 };

/**
 * Auth middleware.
 *
 * Primary path: `Authorization: Bearer <jwt>`. Verifies signature, looks up the SessionRecord,
 * enforces status === ACTIVE, and populates `req.actor` from the DB row — never from headers.
 *
 * Legacy path (guarded by `AUTH_ALLOW_HEADER_FALLBACK=true`): the old X-Actor-Id / X-Actor-Level
 * behaviour. Kept temporarily so the friend's production frontend can migrate at its own pace.
 * The variable defaults to OFF. Delete this whole branch once both frontends ship Bearer tokens.
 *
 * Also throttles `SessionRecord.lastActiveAt` writes to at most once per 30 s per session so
 * every-request auth doesn't hammer the DB.
 */

const lastActiveTouchAt = new Map<string, number>();
const TOUCH_THROTTLE_MS = 30_000;

async function touchSessionLastActive(sessionId: string, now: Date): Promise<void> {
  const last = lastActiveTouchAt.get(sessionId) ?? 0;
  if (now.getTime() - last < TOUCH_THROTTLE_MS) return;
  lastActiveTouchAt.set(sessionId, now.getTime());
  await prisma.sessionRecord.update({ where: { id: sessionId }, data: { lastActiveAt: now } }).catch(() => {
    // If update fails, drop the entry from the throttle cache so the next request retries.
    lastActiveTouchAt.delete(sessionId);
  });
}

function parseHeaderFallback(actorId: string | undefined, levelRaw: string | undefined): RequestActor | null {
  if (!actorId) return null;
  const allowed: ActorLevel[] = ["L1", "L2", "L3", "L4"];
  const level = (allowed.includes(levelRaw as ActorLevel) ? levelRaw : null) as ActorLevel | null;
  if (!level) return null;
  return { actorId, level };
}

export function parseActorHeaders(): RequestHandler {
  const allowHeaderFallback = String(process.env.AUTH_ALLOW_HEADER_FALLBACK ?? "").toLowerCase() === "true";

  return async (req, _res, next) => {
    try {
      // --- Primary: Bearer token ---
      const authHeader = req.header("authorization") ?? req.header("Authorization");
      if (authHeader && /^Bearer\s+/i.test(authHeader)) {
        const token = authHeader.replace(/^Bearer\s+/i, "").trim();
        if (!token) throw new SignInRequiredError("TOKEN_MISSING");

        const payload = verifySessionJwt(token);
        const session = await prisma.sessionRecord.findUnique({
          where: { id: payload.sessionId },
          include: { user: { select: { id: true, actorLevel: true, isActive: true, username: true, mustChangePin: true } } },
        });
        if (!session) throw new SignInRequiredError("SESSION_NOT_FOUND");
        if (session.status !== "ACTIVE") throw new SignInRequiredError(`SESSION_${session.status}`);
        if (!session.user || !session.user.isActive) throw new SignInRequiredError("STAFF_INACTIVE", "This sign-in is no longer on the staff list — ask an admin");
        // A PIN the admin gave is changed before anything else (2026-12-01).
        if (session.user.mustChangePin && req.path !== "/me/pin") {
          throw new PolicyGateBlockedError("PIN_CHANGE_REQUIRED", "Choose your own PIN first — sign in again and you will be asked for it");
        }
        // DB is authoritative for level — token could be stale if the admin changed it.
        req.actor = { actorId: session.user.id, level: session.user.actorLevel as ActorLevel };
        // Fire-and-forget lastActive touch; the caller shouldn't wait on it.
        void touchSessionLastActive(session.id, new Date());
        // The rest of the request runs knowing its verified actor (request-actor-context).
        runWithRequestActor(req.actor, () => next());
        return;
      }

      // --- Legacy: X-Actor-* headers (temporary bridge) ---
      if (allowHeaderFallback) {
        const actorId = req.header("x-actor-id")?.trim();
        const levelRaw = req.header("x-actor-level")?.trim().toUpperCase();
        const parsed = parseHeaderFallback(actorId, levelRaw);
        if (!parsed) {
          next(new ValidationError("Missing X-Actor-Id/X-Actor-Level headers (legacy path)"));
          return;
        }
        req.actor = parsed;
        runWithRequestActor(parsed, () => next());
        return;
      }

      next(new SignInRequiredError("TOKEN_MISSING"));
    } catch (e) {
      next(e);
    }
  };
}

export function requireActorLevel(min: ActorLevel): RequestHandler {
  return (req, _res, next) => {
    const actor = req.actor;
    if (!actor) {
      next(new SignInRequiredError("TOKEN_MISSING"));
      return;
    }
    if (rank[actor.level as ActorLevel] < rank[min]) {
      // Who may do it, in the desk's words (2026-11-30).
      const who: Record<ActorLevel, string> = { L1: "the front desk", L2: "the FOM", L3: "the GM", L4: "an administrator" };
      next(new AuthorizationError(min === "L4" ? "Only an administrator can do this" : `This needs ${who[min]} or above — ask them`));
      return;
    }
    next();
  };
}
