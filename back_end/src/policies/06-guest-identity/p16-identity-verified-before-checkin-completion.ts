import { StageGateBlockedError } from "../../lib/errors.js";

/**
 * Policy 16 — Guest Identity Verification (SIG-S6).
 * Check-in completion requires a recorded verification on `GuestProfile`.
 */
export function enforceIdentityVerifiedBeforeCheckInCompletion(input: { identityVerifiedAt: Date | null | undefined }) {
  if (input.identityVerifiedAt) return;
  throw new StageGateBlockedError("The lead guest's ID check is not recorded — confirm the guest details on the guest table first", "IDENTITY_NOT_VERIFIED");
}
