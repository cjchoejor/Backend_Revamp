import type { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { AuthorizationError, PolicyGateBlockedError, SignInRequiredError, ValidationError } from "../../lib/errors.js";
import { enforceValidPin } from "../../policies/29-session-management/p69-session-management-and-pin-authentication.js";
import { allocateReadableId } from "../../lib/readable-id.js";

/**
 * JWT authentication for staff sessions.
 *
 * Login is `{ username, pin, terminalId }`. Username is the unique handle set by the admin on
 * StaffUser; the 4-digit PIN is bcrypt-hashed per user. Compared to the old PIN-only flow this
 * lets multiple staff share a PIN (10k global space would collide fast) and lets bcrypt-compare
 * against ONE row instead of scanning every active user.
 *
 * Boot-time secret check: refuses to boot in production without a real JWT_SECRET. Dev fallback
 * logged loudly so it's obvious when a deploy skipped the env var.
 */

const DEV_SECRET = "dev-jwt-secret";

function resolveJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.trim() && secret !== DEV_SECRET) return secret;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "JWT_SECRET must be set to a non-default value in production. Refusing to boot with the dev fallback.",
    );
  }
  // Dev: use the fallback but WARN once at boot so we don't ship it to prod unnoticed.
  if (!(globalThis as any).__legphelJwtDevWarned) {
    // eslint-disable-next-line no-console
    console.warn("[auth] JWT_SECRET is unset or default. Using dev fallback — NOT SAFE for production.");
    (globalThis as any).__legphelJwtDevWarned = true;
  }
  return DEV_SECRET;
}

export type SessionJwtPayload = {
  sessionId: string;
  userId: string;
  username: string;
  actorLevel: string;
  terminalId: string;
};

function signJwt(payload: SessionJwtPayload) {
  return jwt.sign(payload, resolveJwtSecret(), { expiresIn: "12h" });
}

/** Verify a JWT and return the payload, or throw SignInRequiredError (401) on any failure. */
export function verifySessionJwt(token: string): SessionJwtPayload {
  try {
    const decoded = jwt.verify(token, resolveJwtSecret()) as jwt.JwtPayload;
    if (
      typeof decoded !== "object" ||
      typeof decoded.sessionId !== "string" ||
      typeof decoded.userId !== "string" ||
      typeof decoded.username !== "string" ||
      typeof decoded.actorLevel !== "string" ||
      typeof decoded.terminalId !== "string"
    ) {
      throw new SignInRequiredError("TOKEN_MALFORMED");
    }
    return {
      sessionId: decoded.sessionId,
      userId: decoded.userId,
      username: decoded.username,
      actorLevel: decoded.actorLevel,
      terminalId: decoded.terminalId,
    };
  } catch (e) {
    if (e instanceof SignInRequiredError) throw e;
    throw new SignInRequiredError(e instanceof jwt.TokenExpiredError ? "TOKEN_EXPIRED" : "TOKEN_INVALID");
  }
}

export async function authenticate(prisma: PrismaClient, input: { username: string; pin: string; terminalId: string }) {
  if (!input.username?.trim()) throw new ValidationError("Type your username");
  if (!input.pin?.trim()) throw new ValidationError("Type your PIN");
  if (!input.terminalId?.trim()) throw new ValidationError("This screen did not say which desk it is — reload the page and sign in again");

  const username = input.username.trim();
  const user = await prisma.staffUser.findUnique({ where: { username } });
  const now = new Date();
  // Five wrong PINs in a row lock the sign-in for 15 minutes (2026-12-01, before the site faces the
  // internet: a 4-digit PIN has only 10,000 possibilities). The admin can unlock it sooner.
  if (user && user.isActive && user.lockedUntil && user.lockedUntil.getTime() > now.getTime()) {
    throw new PolicyGateBlockedError("PIN_LOCKED", LOCKED_WORDS);
  }
  // Uniform failure: don't leak whether username was wrong vs PIN was wrong (timing side channel
  // still exists — bcrypt short-circuits when no user — a follow-up could do a dummy compare).
  const ok = user && user.isActive ? await bcrypt.compare(input.pin, user.pinHash) : false;
  if (!ok) {
    if (user && user.isActive) {
      const tries = user.failedPinAttempts + 1;
      const lock = tries >= PIN_TRIES;
      await prisma.staffUser.update({
        where: { id: user.id },
        data: lock ? { failedPinAttempts: 0, lockedUntil: new Date(now.getTime() + PIN_LOCK_MINUTES * 60_000) } : { failedPinAttempts: tries },
      });
      if (lock) {
        await traceStaff(prisma, user.id, user.actorLevel, "STAFF.PIN_LOCKED", { minutes: PIN_LOCK_MINUTES, tries: PIN_TRIES });
        throw new PolicyGateBlockedError("PIN_LOCKED", LOCKED_WORDS);
      }
    }
    throw new AuthorizationError(`That username and PIN did not match. After ${PIN_TRIES} wrong PINs the sign-in locks for ${PIN_LOCK_MINUTES} minutes`);
  }
  enforceValidPin({ isPinValid: true });
  if (user!.failedPinAttempts || user!.lockedUntil) {
    await prisma.staffUser.update({ where: { id: user!.id }, data: { failedPinAttempts: 0, lockedUntil: null } });
  }

  const sessionId = await allocateReadableId(prisma, "SESSION" as const);
  const session = await prisma.sessionRecord.create({
    data: {
      id: sessionId,
      userId: user!.id,
      terminalId: input.terminalId,
      status: "ACTIVE",
      authenticatedAt: new Date(),
      lastActiveAt: new Date(),
    },
  });

  await prisma.sessionEventRecord.create({
    data: { sessionId: session.id, eventType: "LOGIN", incomingActorId: user!.id, terminalId: input.terminalId, occurredAt: new Date() },
  });

  const jwtToken = signJwt({
    sessionId: session.id,
    userId: user!.id,
    username: user!.username,
    actorLevel: user!.actorLevel,
    terminalId: input.terminalId,
  });
  await prisma.sessionRecord.update({ where: { id: session.id }, data: { jwtToken } });

  return {
    sessionId: session.id,
    userId: user!.id,
    username: user!.username,
    fullName: user!.fullName,
    actorLevel: user!.actorLevel,
    terminalId: input.terminalId,
    authenticatedAt: session.authenticatedAt.toISOString(),
    jwtToken,
    /** The person chooses their own PIN before anything else (2026-12-01). */
    mustChangePin: user!.mustChangePin,
  };
}

const PIN_TRIES = 5;
const PIN_LOCK_MINUTES = 15;
const LOCKED_WORDS = `This sign-in is locked for ${PIN_LOCK_MINUTES} minutes after ${PIN_TRIES} wrong PINs — wait, or ask the admin to unlock it`;

async function traceStaff(prisma: PrismaClient, staffId: string, level: string, eventType: string, payload: Record<string, unknown>) {
  await prisma.traceEvent
    .create({
      data: {
        eventType,
        actorId: staffId,
        actorLevel: level as never,
        entityType: "StaffUser",
        entityId: staffId,
        operation: "UPDATE",
        timestamp: new Date(),
        payload: payload as never,
        createdBy: staffId,
      },
    })
    .catch(() => undefined);
}

/** A PIN anyone would try first: one digit four times, or a run like 1234 or 4321. */
function easyPin(pin: string): boolean {
  if (/^(\d)\1{3}$/.test(pin)) return true;
  const d = pin.split("").map(Number);
  const up = d.every((x, i) => i === 0 || x === (d[i - 1] + 1) % 10);
  const down = d.every((x, i) => i === 0 || x === (d[i - 1] + 9) % 10);
  return up || down;
}

/**
 * The person chooses their own PIN (2026-12-01): at the first sign-in, after the admin resets it, or
 * whenever they like from their menu. The current PIN proves it is them; the new one is 4 digits,
 * not the current one and not one anyone would try first. No one else ever learns it.
 */
export async function changeOwnPin(prisma: PrismaClient, actorId: string, input: { currentPin: string; newPin: string }) {
  const user = await prisma.staffUser.findUnique({ where: { id: actorId } });
  if (!user || !user.isActive) throw new AuthorizationError("You are signed out — sign in again");
  if (!(await bcrypt.compare(input.currentPin ?? "", user.pinHash))) throw new AuthorizationError("Your current PIN is not right");
  const pin = (input.newPin ?? "").trim();
  if (!/^\d{4}$/.test(pin)) throw new ValidationError("A PIN is 4 digits");
  if (pin === input.currentPin) {
    throw new ValidationError(user.mustChangePin ? "Choose your own PIN — not the one the admin gave you" : "That is your PIN now — choose a new one");
  }
  if (easyPin(pin)) throw new ValidationError("Choose a PIN that is harder to guess — not one digit four times, or a run like 1234");
  const pinHash = await bcrypt.hash(pin, 10);
  await prisma.staffUser.update({
    where: { id: user.id },
    data: { pinHash, mustChangePin: false, pinChangedAt: new Date(), failedPinAttempts: 0, lockedUntil: null },
  });
  await traceStaff(prisma, user.id, user.actorLevel, "STAFF.PIN_CHANGED_BY_SELF", { firstTime: user.mustChangePin });
  return { changed: true };
}

export async function pinSwitch(prisma: PrismaClient, input: { outgoingActorId: string; incomingUsername: string; incomingPin: string; terminalId: string }) {
  if (!input.outgoingActorId?.trim()) throw new ValidationError("Say who is handing over");
  if (!input.incomingUsername?.trim()) throw new ValidationError("Type the username of who is taking over");
  if (!input.incomingPin?.trim()) throw new ValidationError("Type the PIN of who is taking over");
  if (!input.terminalId?.trim()) throw new ValidationError("This screen did not say which desk it is — reload the page and sign in again");

  const outgoing = await prisma.staffUser.findUnique({ where: { id: input.outgoingActorId } });
  if (!outgoing) throw new AuthorizationError("The person handing over is not signed in on this desk");

  const res = await authenticate(prisma, { username: input.incomingUsername, pin: input.incomingPin, terminalId: input.terminalId });
  await prisma.sessionEventRecord.create({
    data: { sessionId: res.sessionId, eventType: "PIN_SWITCH", outgoingActorId: input.outgoingActorId, incomingActorId: res.userId, terminalId: input.terminalId, occurredAt: new Date() },
  });
  return res;
}

export async function manualLock(prisma: PrismaClient, input: { sessionId: string; actorId: string }) {
  if (!input.sessionId?.trim()) throw new ValidationError("You are signed out — sign in again");
  if (!input.actorId?.trim()) throw new ValidationError("You are signed out — sign in again");

  const session = await prisma.sessionRecord.findUnique({ where: { id: input.sessionId } });
  if (!session) throw new AuthorizationError("You are signed out — sign in again");

  const now = new Date();
  await prisma.sessionRecord.update({ where: { id: input.sessionId }, data: { status: "MANUALLY_LOCKED", manuallyLockedAt: now } });
  await prisma.sessionEventRecord.create({ data: { sessionId: input.sessionId, eventType: "MANUAL_LOCK", outgoingActorId: input.actorId, terminalId: session.terminalId, occurredAt: now } });
  return { sessionId: input.sessionId, status: "MANUALLY_LOCKED", manuallyLockedAt: now.toISOString() };
}

export async function hardLogout(prisma: PrismaClient, input: { sessionId: string }) {
  if (!input.sessionId?.trim()) throw new ValidationError("You are signed out — sign in again");
  const session = await prisma.sessionRecord.findUnique({ where: { id: input.sessionId } });
  if (!session) throw new AuthorizationError("You are signed out — sign in again");

  const now = new Date();
  await prisma.sessionRecord.update({ where: { id: input.sessionId }, data: { status: "HARD_LOGGED_OUT", hardLoggedOutAt: now } });
  await prisma.sessionEventRecord.create({ data: { sessionId: input.sessionId, eventType: "HARD_LOGOUT", terminalId: session.terminalId, occurredAt: now } });
  return { sessionId: input.sessionId, status: "HARD_LOGGED_OUT", hardLoggedOutAt: now.toISOString() };
}
