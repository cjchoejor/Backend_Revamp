import { PolicyGateBlockedError, StateTransitionError } from "../../lib/errors.js";

/**
 * Policy 56 — No-Show Detection and Determination Policy (S5).
 * SIG-S5: determination requires cutoff reached + at least one contact attempt.
 */
export function enforceNoShowDeterminationPrereqs(input: {
  hasCutoffReached: boolean;
  contactAttemptCount: number;
}) {
  if (input.contactAttemptCount < 1) {
    throw new PolicyGateBlockedError("CONTACT_ATTEMPTS_REQUIRED", "Try to reach the guest first, and note the call or message");
  }
  if (!input.hasCutoffReached) {
    throw new PolicyGateBlockedError("CUTOFF_NOT_REACHED", "The no-show cut-off has not come yet — a no-show is recorded only after it");
  }
}

/** Policy 56 — at most one no-show determination per entry in this slice. */
export function enforceNoShowDeterminationNotAlreadyRecorded(input: { hasExistingDetermination: boolean }) {
  if (!input.hasExistingDetermination) return;
  throw new StateTransitionError("This booking is already recorded as a no-show");
}

