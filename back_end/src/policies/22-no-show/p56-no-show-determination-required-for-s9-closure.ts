import { FolioState } from "@prisma/client";
import { StageGateBlockedError } from "../../lib/errors.js";

/**
 * Policy 56 — No-show determination (SIG-S9 closure slice).
 */
export function enforceNoShowDeterminationPresentForS9Closure(input: {
  folioState: FolioState;
  noShowDetermination: unknown | null | undefined;
}) {
  if (input.folioState !== FolioState.NO_SHOW_CLOSED) return;
  if (input.noShowDetermination) return;
  throw new StageGateBlockedError("This no-show has no record of why — record the no-show on the Arrival step first", "NO_SHOW_DETERMINATION_MISSING");
}
