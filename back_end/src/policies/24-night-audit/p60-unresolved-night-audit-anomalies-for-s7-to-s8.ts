import { StageGateBlockedError } from "../../lib/errors.js";

/**
 * SIG-S7 §1.3 “open obligations” surrogate: unresolved night-audit anomalies tied to the entry
 * block progression to checkout prep (S8).
 */
export function enforceNoUnresolvedNightAuditAnomaliesForS7ToS8(input: { unresolvedCount: number }) {
  if (input.unresolvedCount <= 0) return;
  throw new StageGateBlockedError(
    "The night audit flagged a problem on this booking's bill that is not settled yet — put it right before moving to Check-out",
    "NIGHT_AUDIT_ANOMALY_UNRESOLVED",
  );
}

/** Same anomaly gate at **S8→S9** (closure prep) per SIG-S8 follow-up matrix. */
export function enforceNoUnresolvedNightAuditAnomaliesForS8ToS9(input: { unresolvedCount: number }) {
  if (input.unresolvedCount <= 0) return;
  throw new StageGateBlockedError(
    "The night audit flagged a problem on this booking's bill that is not settled yet — put it right before moving to Closed",
    "NIGHT_AUDIT_ANOMALY_UNRESOLVED",
  );
}
