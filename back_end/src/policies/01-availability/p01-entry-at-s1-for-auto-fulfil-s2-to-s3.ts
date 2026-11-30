import { notAtStepWords } from "../../lib/plain-words.js";
import { Stage } from "@prisma/client";
import { StageGateBlockedError } from "../../lib/errors.js";

/**
 * Policy 1 — stage placement (SIG-S2 auto-fulfilment slice).
 */
export function enforceEntryAtS1ForAutoFulfilS2ToS3(input: { currentStage: Stage }) {
  if (input.currentStage === Stage.S1) return;
  throw new StageGateBlockedError(notAtStepWords("S1", input.currentStage), "NOT_AT_S1");
}
