import { notAtStepWords } from "../../lib/plain-words.js";
import { FolioState, Stage } from "@prisma/client";
import { StateTransitionError } from "../../lib/errors.js";

/** Policy 31 — S7 charge posting requires LIVE folio. */
export function enforceFolioLiveForS7ChargePosting(input: { folioState: FolioState }) {
  if (input.folioState === FolioState.LIVE) return;
  throw new StateTransitionError("Charges go on the bill once the guest is checked in — this bill is not open");
}

/** Policy 1 — S7 charge posting requires entry at S7. */
export function enforceEntryAtS7ForChargePosting(input: { currentStage: Stage }) {
  if (input.currentStage === Stage.S7) return;
  throw new StateTransitionError(notAtStepWords("S7", input.currentStage), "NOT_AT_S7");
}

/**
 * Policy 1 (S8 extension) — charge posting is valid at S7 *or* S8. SIG-S8 §2.2 permits
 * final-morning charges (breakfast, last-minute services) on the LIVE folio before
 * settlement, using the same postCharge mechanics as S7. The folio-LIVE gate on the same
 * path still blocks any posting once the folio has settled (S8 post-settlement / S9).
 */
export function enforceEntryAtS7OrS8ForChargePosting(input: { currentStage: Stage }) {
  if (input.currentStage === Stage.S7 || input.currentStage === Stage.S8) return;
  throw new StateTransitionError(notAtStepWords(["S7", "S8"], input.currentStage), "NOT_AT_S7_OR_S8");
}

/** Policy 31 — night-audit processing path requires LIVE folio. */
export function enforceFolioLiveForNightAuditProcessing(input: { folioState: FolioState | string }) {
  const s = String(input.folioState);
  if (s === FolioState.LIVE || s === "LIVE") return;
  throw new StateTransitionError("A night is posted once the bill is open — the guest is not checked in");
}
