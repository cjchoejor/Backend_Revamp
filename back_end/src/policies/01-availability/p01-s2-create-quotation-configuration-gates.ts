import { notAtStepWords } from "../../lib/plain-words.js";
import { Stage } from "@prisma/client";
import { StageGateBlockedError } from "../../lib/errors.js";

/**
 * Policy 1 — availability configuration context for S2 quotation creation (sealed preferred + room type).
 */
export function enforceEntryAtS2ForQuotationCreation(input: { currentStage: Stage }) {
  if (input.currentStage === Stage.S2) return;
  throw new StageGateBlockedError(notAtStepWords("S2", input.currentStage), "NOT_AT_S2");
}

export function enforceSealedPreferredAvailabilityConfigurationForS2Quotation(input: {
  preferred: { sealedAt: Date | null; optionSelected: unknown } | null | undefined;
}) {
  if (input.preferred?.sealedAt != null && input.preferred.optionSelected != null) return;
  throw new StageGateBlockedError("No rooms are chosen for this booking yet — choose the rooms at Inquiry first", "NO_PREFERRED_CONFIGURATION");
}

export function enforceRoomTypeResolvedForS2Quotation(input: { roomTypeId: string | null | undefined }) {
  if (input.roomTypeId && typeof input.roomTypeId === "string") return;
  throw new StageGateBlockedError("The rooms chosen have no room type — choose the rooms again at Inquiry", "MISSING_ROOM_TYPE");
}
