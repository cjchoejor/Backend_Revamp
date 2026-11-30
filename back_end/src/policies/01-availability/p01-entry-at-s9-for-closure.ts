import { notAtStepWords } from "../../lib/plain-words.js";
import { EntryStatus, Stage } from "@prisma/client";
import { StageGateBlockedError, StateTransitionError } from "../../lib/errors.js";

/** Policy 1 — S9 entry closure requires entry at S9. */
export function enforceEntryAtS9ForS9Closure(input: { currentStage: Stage }) {
  if (input.currentStage === Stage.S9) return;
  throw new StageGateBlockedError(notAtStepWords("S9", input.currentStage), "NOT_AT_S9");
}

/** Policy 1 — S9 closure must not run on an already-CLOSED entry. */
export function enforceEntryNotAlreadyClosed(input: { status: EntryStatus }) {
  if (input.status !== EntryStatus.CLOSED) return;
  throw new StateTransitionError("This booking is already closed and sealed");
}
