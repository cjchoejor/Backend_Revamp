import { endedWord, notAtStepWords } from "../../lib/plain-words.js";
import { EntryStatus, Stage } from "@prisma/client";
import { StateTransitionError } from "../../lib/errors.js";

/** Policy 1 — S1 lifecycle: park / unpark / S1→S2 must not operate on EXPIRED entries. */
export function enforceEntryNotExpiredForS1Lifecycle(input: { status: EntryStatus }) {
  if (input.status !== EntryStatus.EXPIRED) return;
  throw new StateTransitionError("This booking has lapsed — it is a read-only record now", "ENTRY_SEALED_READ_ONLY");
}

/** Policy 1 — park requires ACTIVE entry. */
export function enforceEntryActiveForPark(input: { status: EntryStatus }) {
  if (input.status === EntryStatus.ACTIVE) return;
  throw new StateTransitionError(
    input.status === EntryStatus.PARKED ? "This booking is already parked" : `This booking ${endedWord(input.status)} — it cannot be parked`,
  );
}

/** Policy 1 — unpark requires PARKED entry. */
export function enforceEntryParkedForUnpark(input: { status: EntryStatus }) {
  if (input.status === EntryStatus.PARKED) return;
  throw new StateTransitionError(
    input.status === EntryStatus.ACTIVE ? "This booking is not parked — there is nothing to resume" : `This booking ${endedWord(input.status)} — it cannot be resumed`,
  );
}

/** Policy 1 — S1→S2 progression requires non-expired entry at S1. */
export function enforceEntryAtS1ForS1ToS2Progression(input: { status: EntryStatus; currentStage: Stage }) {
  enforceEntryNotExpiredForS1Lifecycle(input);
  if (input.currentStage === Stage.S1) return;
  throw new StateTransitionError(notAtStepWords("S1", input.currentStage), "NOT_AT_S1");
}
