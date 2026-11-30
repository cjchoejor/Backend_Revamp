import { StageGateBlockedError } from "../../lib/errors.js";

/**
 * Policy 16 — Guest Identity Verification / check-in ceremony (SIG-S6 slice).
 * Registration confirmation and key issuance are mandatory before S6→S7 completion.
 */
export function enforceRegistrationConfirmedForCheckInCompletion(input: { registrationConfirmed: boolean | undefined }) {
  if (input.registrationConfirmed === true) return;
  throw new StageGateBlockedError("Confirm the registration first — tick it on the Check-in step", "REGISTRATION_INCOMPLETE");
}

export function enforceKeyCountIssuedForCheckInCompletion(input: { keyCount: number | undefined }) {
  const k = input.keyCount;
  if (k != null && k >= 1 && Number.isInteger(k)) return;
  throw new StageGateBlockedError("Hand over at least one key first — mark it on the room's row", "KEYS_NOT_ISSUED");
}
