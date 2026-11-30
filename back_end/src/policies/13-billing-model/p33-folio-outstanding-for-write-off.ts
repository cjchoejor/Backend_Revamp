import { FolioState } from "@prisma/client";
import { StateTransitionError } from "../../lib/errors.js";

/** Policy 33 — write-off requires OUTSTANDING folio. */
export function enforceFolioOutstandingForWriteOff(input: { folioState: FolioState }) {
  if (input.folioState === FolioState.OUTSTANDING) return;
  throw new StateTransitionError("Only a settled bill with money still owed can be written off");
}
