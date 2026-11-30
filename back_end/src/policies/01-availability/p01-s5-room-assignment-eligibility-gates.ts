import { RoomPhysicalState, Stage } from "@prisma/client";
import { PolicyGateBlockedError, StageGateBlockedError } from "../../lib/errors.js";
import { notAtStepWords } from "../../lib/plain-words.js";

/** Policy 1 — room assignment entry stage (S5 path or re-entry from S6/S1). */
export function enforceRoomAssignmentEntryStage(input: {
  currentStage: Stage;
  reEntryToS1?: boolean;
}) {
  const atS5 = input.currentStage === Stage.S5;
  const reEntry =
    input.reEntryToS1 === true && (input.currentStage === Stage.S6 || input.currentStage === Stage.S1);
  if (atS5 || reEntry) return;
  throw new StageGateBlockedError(notAtStepWords("S5", input.currentStage), "NOT_AT_S5");
}

/** Policy 1 — at most one room assignment on normal S5 path (immutable in this slice). */
export function enforceNoExistingRoomAssignmentOnS5Path(input: { currentStage: Stage; hasExistingAssignment: boolean }) {
  if (input.currentStage !== Stage.S5) return;
  if (!input.hasExistingAssignment) return;
  throw new PolicyGateBlockedError("ROOM_ASSIGNMENT_IMMUTABLE", "The rooms are already handed out — change a room through Change booking › Move a room");
}

/** Policy 26 — committed hold must exist for room assignment against confirmed inventory. */
export function enforceCommittedHoldPresentForRoomAssignment(input: { hold: unknown | null | undefined }) {
  if (input.hold) return;
  throw new StageGateBlockedError("The rooms are not blocked for this booking — block them at Set up first", "NO_COMMITTED_HOLD");
}

/** Policy 1 — assigned room must match hold room type. */
export function enforceRoomTypeMatchesHoldForAssignment(input: { roomRoomTypeId: string; holdRoomTypeId: string }) {
  if (input.roomRoomTypeId === input.holdRoomTypeId) return;
  throw new PolicyGateBlockedError("ROOM_TYPE_MISMATCH", "That room is another room type than the one reserved — pick a room of the same type, or change the room type through Change booking");
}

/** Policy 1 — arrival date must be derivable for assignment eligibility. */
export function enforceArrivalDatePresentForRoomAssignment(input: { arrival: Date | null | undefined }) {
  if (input.arrival) return;
  throw new StageGateBlockedError("This booking has no check-in date — put the dates in first", "NO_ARRIVAL_DATE");
}

/** Policy 1 — room physical state must allow assignment relative to arrival (incl. scheduled maintenance). */
export function enforceRoomPhysicallyAssignableForS5(input: {
  physicalState: RoomPhysicalState;
  expectedReadyAt: Date | null;
  arrival: Date;
}) {
  const { physicalState, expectedReadyAt, arrival } = input;
  const valid =
    physicalState === RoomPhysicalState.AVAILABLE_CLEAN ||
    physicalState === RoomPhysicalState.AVAILABLE_INSPECTED ||
    physicalState === RoomPhysicalState.DIRTY ||
    (physicalState === RoomPhysicalState.UNDER_MAINTENANCE && expectedReadyAt != null && expectedReadyAt <= arrival);

  if (valid) return;

  if (physicalState === RoomPhysicalState.UNDER_MAINTENANCE && !expectedReadyAt) {
    throw new PolicyGateBlockedError(
      "UNDER_MAINTENANCE_WITHOUT_SCHEDULE",
      "That room is under maintenance with no date it will be ready — pick another room",
    );
  }
  throw new PolicyGateBlockedError(
    "ROOM_NOT_ASSIGNABLE_PHYSICAL_STATE",
    physicalState === RoomPhysicalState.UNDER_MAINTENANCE
      ? "That room is under maintenance until after the guest arrives — pick another room"
      : "That room cannot be given to a guest now — pick another room",
  );
}
