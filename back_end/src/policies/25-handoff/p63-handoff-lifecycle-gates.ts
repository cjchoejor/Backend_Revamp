import { HandoffState } from "@prisma/client";
import { PolicyGateBlockedError, StageGateBlockedError, ValidationError } from "../../lib/errors.js";

/**
 * Policy 63 — Handoff Lifecycle
 * Minimal gates for this backend slice: mandatory checklist items on accept, and fulfilment evidence shape.
 */

/** S7→S8: H4 must be initiated unless same-day departure auto-fulfil path applies. */
export function enforceH4InitiatedBeforeS7ToS8UnlessSameDayDeparture(input: {
  h4Valid: boolean;
  isSameDayDeparture: boolean;
}) {
  if (input.h4Valid) return;
  if (input.isSameDayDeparture) return;
  throw new StageGateBlockedError("Tell the departments the guest is leaving (the departure handoff) before moving to Check-out", "H4_NOT_INITIATED");
}

/** S9 closure: H5 cannot remain in CREATED/ACCEPTED unless auto-fulfilled. */
export function enforceH5NotBlockingS9Closure(input: {
  h5: { state: HandoffState | string; isAutoFulfilled?: boolean | null } | null | undefined;
}) {
  if (!input.h5 || input.h5.isAutoFulfilled) return;
  const s = String(input.h5.state);
  if (s === HandoffState.CREATED || s === HandoffState.ACCEPTED) {
    throw new StageGateBlockedError("The after-stay handoff is not finished yet — it closes once nothing is owed", "H5_NOT_FULFILLED");
  }
}

/** Non-throwing probe for aggregate S8→S9 gate collection. */
export function peekH4S8ExitFailure(input: {
  h4: { state: HandoffState | string; isAutoFulfilled?: boolean | null } | null | undefined;
}): { blockingCondition: string; message: string } | null {
  if (!input.h4) {
    return { blockingCondition: "H4_NOT_PRESENT", message: "H4 is required at checkout" };
  }
  if (input.h4.isAutoFulfilled) return null;
  if (input.h4.state === HandoffState.FULFILLED) return null;
  return { blockingCondition: "H4_NOT_FULFILLED", message: "H4 must be fulfilled before S8 exit" };
}

/** S8→S9: H4 must exist and be fulfilled (or auto-fulfilled). */
export function enforceH4FulfilledOrAutoBeforeS8Exit(input: {
  h4: { state: HandoffState | string; isAutoFulfilled?: boolean | null } | null | undefined;
}) {
  const peek = peekH4S8ExitFailure(input);
  if (!peek) return;
  throw new StageGateBlockedError(peek.message, peek.blockingCondition);
}

/** S8→S9: H5 record must exist after checkout handoff build. */
export function enforceH5PresentForS8ToS9(input: { h5: unknown | null | undefined }) {
  if (input.h5) return;
  throw new StageGateBlockedError("The after-stay handoff has not been started", "H5_NOT_CREATED");
}

/** S6 check-in completion: H2/H3 in REJECTED require FOM rerouting before exit. */
export function enforceH2H3NotRejectedAtS6CheckIn(input: {
  h2State: HandoffState | null | undefined;
  h3State: HandoffState | null | undefined;
}) {
  if (input.h2State === HandoffState.REJECTED || input.h3State === HandoffState.REJECTED) {
    throw new StageGateBlockedError("Housekeeping or the kitchen turned the handoff down — the FOM sends it again", "HANDOFF_REJECTED");
  }
}

export function enforceMandatoryChecklistItemsCompleted(input: {
  handoffType: string;
  mandatoryItemCodes: string[];
  checklistCompletion: Record<string, boolean> | undefined;
}) {
  const completion = input.checklistCompletion;
  if (!completion || typeof completion !== "object") {
    throw new ValidationError("checklistCompletion object is required");
  }

  // Aggregate all missing codes into a single error so the frontend can render each one
  // (and auto-recover if the user simply loaded a stale checklist config). Previously we
  // failed fast on the first missing code, which meant a client that saw an empty
  // checklist got only the FIRST missing item back — hard to diagnose from the UI.
  const missing = input.mandatoryItemCodes.filter((code) => !completion[code]);
  if (missing.length > 0) {
    const err = new PolicyGateBlockedError(
      `${input.handoffType}_CHECKLIST_INCOMPLETE`,
      `Tick every item on the checklist first — still open: ${missing.join(", ")}`,
    );
    // Attach the full missing list on the error so the frontend can inspect it and
    // re-render the checklist with the correct items.
    (err as unknown as { details?: unknown }).details = { missingCodes: missing };
    throw err;
  }
}

export function enforceHandoffFulfilmentEvidence(input: {
  handoffType: "H1" | "H4" | "H5";
  fulfilmentEvidence: Record<string, unknown> | undefined;
}) {
  const ev = input.fulfilmentEvidence ?? {};
  const requiredKeys =
    input.handoffType === "H4"
      ? ["chargesPostedConfirmation", "roomInspectionStatus", "damageAssessmentStatus", "deficientFlagFinalStatus"]
      : input.handoffType === "H5"
        ? ["resolutionBasis"]
        : ["roomAssignmentId", "readinessConfirmed", "paymentStatusConfirmed", "ceilingProximityAddressed"];

  for (const key of requiredKeys) {
    if (ev[key] === undefined || ev[key] === null) {
      throw new PolicyGateBlockedError(
        input.handoffType === "H4"
          ? "H4_FULFILMENT_EVIDENCE_INCOMPLETE"
          : input.handoffType === "H5"
            ? "H5_FULFILMENT_EVIDENCE_INCOMPLETE"
            : "FULFILMENT_EVIDENCE_INCOMPLETE",
        `The handoff needs ${HANDOFF_EVIDENCE_WORD[key] ?? "one more answer"} first`,
      );
    }
  }

  if (input.handoffType === "H1" && ev.readinessConfirmed !== true) {
    throw new PolicyGateBlockedError("ROOM_NOT_READY", "The room is not ready yet — the handoff waits for it");
  }

  return ev;
}

/** What a handoff's fulfilment needs, in the desk's words (2026-11-30). */
const HANDOFF_EVIDENCE_WORD: Record<string, string> = {
  chargesPostedConfirmation: "the charges posted",
  roomInspectionStatus: "the room inspection",
  damageAssessmentStatus: "the answer on any damage",
  deficientFlagFinalStatus: "the answer on the room's fault",
  resolutionBasis: "what settled the bill",
  roomAssignmentId: "the room",
  readinessConfirmed: "the room ready",
  paymentStatusConfirmed: "the payment",
  ceilingProximityAddressed: "the credit ceiling",
};
