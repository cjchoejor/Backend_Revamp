import { dayWord, stepWord } from "../../lib/plain-words.js";
import { PolicyGateBlockedError, StageGateBlockedError, ValidationError } from "../../lib/errors.js";
import { utcDateOnly, ymdUtc } from "../../lib/stay-dates.js";

/**
 * Policy 36 - Early Departure Policy (DEV-SPEC Part 5 Policy 36; SIG-S7 Policy 36 / section 8.9;
 * SIG-S8 section 1.2 entry routes + Policy 36).
 *
 * "Guest departs before confirmed checkout date ... Early Departure mode compresses S7->S8; charges
 * for unstayed nights governed by cancellation/early departure policy against commitment
 * snapshot. GM authority required. Shortened stay charges are calculated against the original
 * commitment snapshot - the rate is not retrospectively renegotiated as a condition of early
 * departure. Configurable: early departure penalty terms per rate plan."
 *
 * Wired 2026-08-22 (was an orphan evaluator): the standard S7->S8 route refuses a departure ahead
 * of the booked checkout (`enforceDepartureNotBeforeBookedCheckout`), and the governed route
 * (`recordEarlyDeparture`) runs the in-house, authority and date-bound gates below.
 */

/** Early departure is only meaningful while in-stay - never after closure. */
export function enforceEarlyDepartureAllowed(input: { currentStage: string }) {
  if (input.currentStage === "S9") {
    throw new PolicyGateBlockedError("EARLY_DEPARTURE_POST_CLOSURE_FORBIDDEN", "This booking is at Closed — the guest has already left");
  }
}

/** The governed route applies to an in-house guest: S7 only (S8 is already checking out). */
export function enforceEarlyDepartureInHouse(input: { currentStage: string }) {
  enforceEarlyDepartureAllowed(input);
  if (input.currentStage !== "S7") {
    throw new PolicyGateBlockedError(
      "EARLY_DEPARTURE_NOT_IN_HOUSE",
      `Leaving early is recorded while the guest is staying — this booking is at ${stepWord(input.currentStage)}`,
    );
  }
}

/** GM (L3+) authority - Part 5 Policy 36 hardcoded rule; the actor level comes from the session. */
export function enforceEarlyDepartureAuthority(input: { actorLevel: string }) {
  if (input.actorLevel === "L3" || input.actorLevel === "L4") return;
  throw new PolicyGateBlockedError(
    "AUTH_REQUIRED_L3",
    "A guest leaving early is the GM's to record — ask the GM",
  );
}

/**
 * The STANDARD S7->S8 route presumes the guest slept every booked night. Before the booked
 * checkout day (hotel calendar) a departure is an early departure and must go through the
 * governed route, which shortens the stay first - after which this gate passes on its own.
 */
export function enforceDepartureNotBeforeBookedCheckout(input: { hotelToday: Date; checkOut: Date | null | undefined }) {
  if (!input.checkOut) return;
  const today = utcDateOnly(input.hotelToday).getTime();
  const booked = utcDateOnly(input.checkOut).getTime();
  if (today >= booked) return;
  throw new StageGateBlockedError(
    `The guest is booked to leave on ${dayWord(input.checkOut)}, and today is ${dayWord(input.hotelToday)} — record it as Leaving early on the Stay step (the GM), then check out`,
    "EARLY_DEPARTURE_REQUIRED",
  );
}

/**
 * The mirror of the rule above, at the other end of the stay (2026-09-18): a guest cannot be
 * checked in before the booked check-in day (hotel calendar). Nothing stopped it — a family
 * booked for 25-29 Sep could be taken through Arrival and checked in on the 18th, the room
 * occupied for a week that was never priced, claimed or audited (the night audit posts only the
 * booked nights) and possibly held by another guest. Arriving earlier is a change of dates:
 * Amend dates re-quotes the extra nights, after which this gate passes on its own.
 */
export function enforceArrivalNotBeforeBookedCheckIn(input: { hotelToday: Date; checkIn: Date | null | undefined }) {
  if (!input.checkIn) return;
  const today = utcDateOnly(input.hotelToday).getTime();
  const booked = utcDateOnly(input.checkIn).getTime();
  if (today >= booked) return;
  throw new StageGateBlockedError(
    `The stay starts on ${dayWord(input.checkIn)}, and today is ${dayWord(input.hotelToday)} — the guest has come early, so change the dates first (Change booking, the FOM), then check in`,
    "ARRIVAL_BEFORE_CHECK_IN",
  );
}

/**
 * The departure date is bound to the stay: on or after check-in, strictly before the booked
 * checkout (otherwise it is not early), and never ahead of the hotel's today (the guest is
 * leaving now - a future shortening is a date amendment, not a departure).
 */
export function enforceEarlyDepartureDateWithinStay(input: {
  checkIn: Date;
  bookedCheckOut: Date;
  departure: Date;
  hotelToday: Date;
  /** A later day before the booked checkout may be named (2026-11-26): the stay is shortened now. */
  allowLater?: boolean;
}) {
  const dep = utcDateOnly(input.departure).getTime();
  const ci = utcDateOnly(input.checkIn).getTime();
  const co = utcDateOnly(input.bookedCheckOut).getTime();
  const today = utcDateOnly(input.hotelToday).getTime();
  if (dep < ci) throw new ValidationError(`${dayWord(input.departure)} is before the guest's check-in (${dayWord(input.checkIn)}) — pick another day`);
  if (dep >= co) {
    throw new ValidationError(
      `${dayWord(input.departure)} is not before the booked check-out (${dayWord(input.bookedCheckOut)}) — that is an ordinary check-out, not leaving early`,
    );
  }
  if (dep > today && !input.allowLater) {
    throw new ValidationError(
      `${dayWord(input.departure)} is after today (${dayWord(input.hotelToday)}) — record it on the day the guest leaves`,
    );
  }
}

/**
 * SIG-S8 section 1.2: "night audit complete for all nights already stayed" - the slept nights must
 * be on the ledger before the stay is shortened, so the figures the guest settles are the audited
 * ones.
 */
export function enforceSleptNightsAuditedForEarlyDeparture(input: { missingNightYmds: string[] }) {
  if (input.missingNightYmds.length === 0) return;
  throw new PolicyGateBlockedError(
    "NIGHT_AUDITS_INCOMPLETE_FOR_EARLY_DEPARTURE",
    `The nights already slept are not on the bill yet (${input.missingNightYmds.map((d) => dayWord(d)).join(", ")}) — post them first`,
    { missingNightYmds: input.missingNightYmds },
  );
}
