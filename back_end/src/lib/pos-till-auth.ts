/**
 * How a restaurant till proves who it is (2026-12-04, POS integration; docs/claude-notes/pos.md).
 *
 * A till is a tablet, not a person: it has no PIN and no session that idles. The admin creates the
 * till and the screen shows a one-time PAIRING CODE (8 letters and digits, 15 minutes). On the tablet,
 * Settings › PMS takes the PMS address and the code; `POST /api/pos/till/pair` swaps the code for a
 * long random KEY. The PMS keeps only the SHA-256 of the code and of the key — neither is ever shown
 * again or stored as typed.
 *
 * Every till request carries `Authorization: Till <key>`. The key reaches /api/pos/till/* and nothing
 * else: the till router sits before the staff middleware, and a till is never a staff actor — so a
 * till key cannot call a desk route even by mistake, and no staff sign-in reaches a till route.
 * Revoking the till (or pairing it again) ends the old key at once.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import type { RequestHandler } from "express";
import { prisma } from "../db.js";
import { SignInRequiredError } from "./errors.js";

/** No 0/O, 1/I/L: a code read off a screen and typed on a tablet. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export const PAIRING_CODE_MINUTES = 15;

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** "K7QM-3XRA" — what the admin screen shows once. */
export function newPairingCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** The code as typed — spaces, dashes and case ignored — reduced to what was hashed. */
export function normalisePairingCode(typed: string): string {
  return typed.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashPairingCode(code: string): string {
  return sha256Hex(`pair:${normalisePairingCode(code)}`);
}

/** The till's key: 32 random bytes, recognisable by its prefix if it ever turns up in a log. */
export function newTillKey(): string {
  return `till_${randomBytes(32).toString("base64url")}`;
}

export function hashTillKey(key: string): string {
  return sha256Hex(`key:${key.trim()}`);
}

const lastSeenWrite = new Map<string, number>();
const SEEN_THROTTLE_MS = 30_000;

/** Authenticates `Authorization: Till <key>` and sets `req.till`. */
export function authenticateTill(): RequestHandler {
  return async (req, _res, next) => {
    try {
      const header = req.header("authorization") ?? "";
      const m = /^Till\s+(\S+)$/i.exec(header.trim());
      if (!m) throw new SignInRequiredError("TILL_KEY_MISSING", "This till is not paired with the PMS — pair it in Settings › PMS");
      const till = await prisma.posTill.findUnique({
        where: { keyHash: hashTillKey(m[1]) },
        include: { outlet: true },
      });
      if (!till) throw new SignInRequiredError("TILL_KEY_UNKNOWN", "This till is not paired with the PMS any more — pair it again in Settings › PMS");
      if (till.revokedAt || !till.isActive) {
        throw new SignInRequiredError("TILL_REVOKED", "This till was switched off in the PMS — ask the administrator, then pair it again");
      }
      if (!till.outlet.isActive) {
        throw new SignInRequiredError("OUTLET_CLOSED", `The outlet "${till.outlet.name}" is switched off in the PMS — ask the administrator`);
      }
      req.till = {
        tillId: till.id,
        tillName: till.name,
        billPrefix: till.billPrefix,
        outletId: till.outlet.id,
        outletCode: till.outlet.code,
        outletName: till.outlet.name,
        outletLegacyName: till.outlet.legacyName,
        outletLineType: till.outlet.lineType,
        outletAllowsRoomCharges: till.outlet.allowsRoomCharges,
      };
      const now = Date.now();
      const appVersion = req.header("x-app-version")?.trim().slice(0, 40) || null;
      if (now - (lastSeenWrite.get(till.id) ?? 0) > SEEN_THROTTLE_MS || (appVersion && appVersion !== till.appVersion)) {
        lastSeenWrite.set(till.id, now);
        void prisma.posTill
          .update({ where: { id: till.id }, data: { lastSeenAt: new Date(now), ...(appVersion ? { appVersion } : {}) } })
          .catch(() => lastSeenWrite.delete(till.id));
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}

/**
 * Wrong pairing codes per address: five in 15 minutes and that address waits (a code is only 8
 * characters; this keeps guessing out of reach).
 */
const pairFailures = new Map<string, number[]>();
const PAIR_WINDOW_MS = 15 * 60_000;
const PAIR_MAX_FAILURES = 5;

export function pairingLockedFor(address: string): boolean {
  const now = Date.now();
  const recent = (pairFailures.get(address) ?? []).filter((t) => now - t < PAIR_WINDOW_MS);
  pairFailures.set(address, recent);
  return recent.length >= PAIR_MAX_FAILURES;
}

export function notePairingFailure(address: string): void {
  pairFailures.set(address, [...(pairFailures.get(address) ?? []), Date.now()]);
}
