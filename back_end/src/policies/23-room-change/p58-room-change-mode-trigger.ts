import { PolicyGateBlockedError } from "../../lib/errors.js";

/**
 * Policy 58 — Room Change Mode Trigger Policy (DEV-SPEC Part 5).
 *
 * Pure gate: room changes must occur through governed paths (no direct RoomAssignment.roomId edits).
 */
export function enforceRoomChangeNotDirectEdit(input: { isDirectEdit: boolean }) {
  if (!input.isDirectEdit) return;
  throw new PolicyGateBlockedError("ROOM_CHANGE_FORBIDDEN_DIRECT_EDIT", "A room is changed through Change booking, not by editing it");
}

const RANK: Record<string, number> = { L1: 1, L2: 2, L3: 3, L4: 4 };

/**
 * Authority for the in-place room change (2026-08-13 operator ruling, superseding the
 * 2026-08-12 stage tiering): the line is WHAT the change does commercially, not which stage
 * it runs from. A SAME-TYPE swap moves the guest to an equivalent room at the identical rate
 * — a logistics decision the desk (L1+) makes at any of S5–S7. A CROSS-TYPE move is an
 * upgrade or downgrade: the stay re-prices at the new type's rate, so FOM and above (L2+)
 * decide it, again at any stage.
 */
export function enforceRoomChangeAuthorityForStage(input: {
  currentStage: string;
  actorLevel: "L1" | "L2" | "L3" | "L4";
  /** true when the replacement room is the SAME room type as the one it replaces. */
  sameType: boolean;
}) {
  const need = input.sameType ? 1 : 2;
  if ((RANK[input.actorLevel] ?? 0) >= need) return;
  throw new PolicyGateBlockedError(
    "AUTH_REQUIRED_L2",
    "A room of another type changes the price, so it is the FOM's call. A room of the same type needs no one's approval",
  );
}

/**
 * Authority for moving a booking to other dates (2026-10-13, operator ruling: "FOM from Set up
 * on"). The stay itself moves — the hotel commits the rooms on other nights and re-issues the
 * guest's papers — so from Set up on it is the FOM's (L2+), like a two-booking switch. At
 * Negotiation the change of configuration keeps its own rule (desk while nothing has been sent,
 * the FOM's approval after); this gate is the walk's, which runs from Set up.
 */
export function enforceDateMoveAuthority(input: { actorLevel: "L1" | "L2" | "L3" | "L4" }) {
  if ((RANK[input.actorLevel] ?? 0) >= 2) return;
  throw new PolicyGateBlockedError(
    "AUTH_REQUIRED_L2",
    "From Set up on, moving a booking to other dates is the FOM's call",
  );
}

/**
 * Authority for a POST-FREEZE RE-PRICE (2026-08-19) — the S2 negotiation table brought to
 * S5–S7, where the operator edits the confirmed booking's compositions and discount in place.
 *
 * The line follows the same principle as the room-change rule above: WHAT the change does
 * commercially, not which stage it runs from. Two kinds:
 *
 *  - **Operational** — occupancy, meal plans, extra beds. These re-price as a CONSEQUENCE of a
 *    changed booking, and the 2026-08-14 ruling already put them in the desk's hands (L1+),
 *    which is where they stay.
 *  - **Commercial** — a negotiated rate, an FOC waiver, a service-charge / GST waiver, or the
 *    booking discount. Editing those on a CONFIRMED booking is a rate revision, and the
 *    backflow table already prices that authority: RATE_REVISION is L2+ before the guest is
 *    in-house (S4→S2) and L3+ once they are (S7→S2, GM only). Routing a rate revision through
 *    the room-change mode must not be a cheaper door into the same act, so this mirrors it.
 *
 * (A cross-type room CHANGE re-prices too, at L2+, but that is a different act: it prices a
 * room the booking did not hold before, at that type's own published rate — nobody is
 * negotiating the rate itself.)
 */
export function enforceRepriceAuthorityForStage(input: {
  currentStage: string;
  actorLevel: "L1" | "L2" | "L3" | "L4";
  /** true when the edit touches a negotiated rate, FOC, an SC/GST waiver, or the discount. */
  touchesCommercialTerms: boolean;
}) {
  if (!input.touchesCommercialTerms) return;
  const inHouse = input.currentStage === "S7";
  const need = inHouse ? 3 : 2;
  if ((RANK[input.actorLevel] ?? 0) >= need) return;
  throw new PolicyGateBlockedError(
    inHouse ? "AUTH_REQUIRED_L3" : "AUTH_REQUIRED_L2",
    inHouse
      ? "While the guest is staying, a rate, a room's package, a waiver or the discount is changed only by the GM. Guests, meals and extra beds can still be changed"
      : "On a reserved booking, a rate, a room's package, a waiver or the discount is changed only by the FOM. Guests, meals and extra beds can still be changed",
  );
}
