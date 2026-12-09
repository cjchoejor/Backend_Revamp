import type { Prisma } from "@prisma/client";
import { FolioLineType } from "@prisma/client";
import { PolicyGateBlockedError } from "../../lib/errors.js";
import { listStayNightOperatingDatesUtc } from "../24-night-audit/p61-night-audits-complete-for-stay-before-settlement.js";

function operatingDateUtc(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
}

function num(d: Prisma.Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d.toString());
}

/** Policy 22 — every amendment in the chain must be explicitly approved (SIG §4.1 / §6.2). */
export function enforceApprovedAmendmentChainForSettlement(
  amendments: Array<{ authorisedBy: string | null; authorityBasis: string | null }>,
) {
  for (const a of amendments) {
    if (!a.authorisedBy?.trim() || !a.authorityBasis?.trim()) {
      throw new PolicyGateBlockedError(
        "AMENDMENT_NOT_APPROVED_FOR_SETTLEMENT",
        "A change made to this booking has no record of who approved it — tell an administrator before settling",
      );
    }
  }
}

/** @deprecated Prefer `amendments.length > 0` to skip numeric basis until amendment deltas are structured. */
export function hasRateOrRoomAmendment(amendments: Array<{ amendmentType: string }>): boolean {
  return amendments.some((a) => /RATE|PRICE|ROOM|NIGHT/i.test(a.amendmentType ?? ""));
}

/** Sum **ROOM_CHARGE** lines whose operating `chargeDate` falls on a stay night (UTC). */
export function sumRoomChargesInStayWindowUtc(
  lines: Array<{ chargeDate: Date; lineType: FolioLineType; amount: Prisma.Decimal }>,
  checkIn: Date,
  checkOut: Date,
): number {
  const nightMillis = new Set(listStayNightOperatingDatesUtc(checkIn, checkOut).map((d) => d.getTime()));
  let sum = 0;
  for (const l of lines) {
    if (l.lineType !== FolioLineType.ROOM_CHARGE) continue;
    const op = operatingDateUtc(l.chargeDate);
    if (nightMillis.has(op.getTime())) sum += num(l.amount);
  }
  return sum;
}

/**
 * Policy 22 (narrow slice) — when **no** amendments exist on the entry, total posted **ROOM_CHARGE**
 * for stay nights must match the frozen basis within tolerance.
 *
 * Two bases (2026-08-17 — found live: a 3-room composition booking failed settlement because
 * the check compared 6 room-nights of room+meals against ONE room's room-only rate):
 *   - **Composition** (`compositionExpectedTotal` non-null): Σ `RoomAssignment.frozenSubtotal`
 *     — each room's frozen net stay total (room + meals), the exact figures the night audit
 *     divides per night. Multi-room and per-night splits reconcile by construction.
 *   - **Legacy flat** (null): `frozenRate × nightCount` — single-room bookings frozen before
 *     the per-room composition track.
 * When **any** amendment exists, skip numeric reconciliation (schema does not carry machine-readable rate deltas).
 */
export function enforceRoomChargeSumMatchesFrozenRateBasis(input: {
  frozenRatePerNight: number;
  stayNightCount: number;
  totalRoomChargesInStayWindow: number;
  /** When true, skip numeric check (any amendment on record — deltas not structured in schema). */
  skipNumericReconciliation: boolean;
  relativeTolerance: number;
  /** Σ RoomAssignment.frozenSubtotal when the booking has per-room composition; null = legacy. */
  compositionExpectedTotal?: number | null;
  /**
   * Σ the ACCOMMODATION half of the composition — room + extra bed, meals excluded (2026-09-11).
   *
   * The ledger legitimately carries two shapes. Before the split, one ROOM_CHARGE line per
   * night carried room AND meals together, so `compositionExpectedTotal` was the right
   * expectation. Since the night audit posts the meal plan as its own F&B line, Σ ROOM_CHARGE
   * is the accommodation alone. A folio can even hold both — audited across the change.
   *
   * So the check accepts EITHER basis. That is not a loosening: its job is to catch a room
   * billed at the wrong RATE, and both figures are frozen, neither is caller-supplied, and the
   * gap between them is the meals — which are still on the folio either way, just under a
   * different line type. Demanding one shape would refuse settlement on every booking audited
   * on the other side of the change.
   */
  compositionAccommodationTotal?: number | null;
  /**
   * Every room on the per-room basis is free of charge (2026-12-06, the hotel's ENT-20261205-0009: a
   * Suite given free from Negotiation could never be settled). The basis then totals 0, and a total of
   * 0 used to read as "no per-room figures", so the check fell back to the reservation's rate × nights
   * (Nu 4,500.00, the Suite's own rate, which a free room keeps) against Nu 0.00 on the bill. A zero
   * basis stands only when the rooms are marked free; a zero on a room not marked free still falls back
   * to rate × nights, which catches a room whose figures were never filled in.
   */
  compositionFreeOfCharge?: boolean;
  /**
   * The room charges with the desk's own corrections left out (2026-12-09): a correction made at the desk or
   * by the FOM is deliberate, has its reason and its History record, and a night corrected during the stay
   * left the bill impossible to settle — the refusal told the desk to correct the night it had just
   * corrected. The bill passes when the nights as they stand OR the nights as the run posted them (and the
   * system put right) match what was reserved; a night the run posted at another rate still refuses.
   */
  totalRoomChargesBeforeDeskCorrections?: number;
}) {
  if (input.skipNumericReconciliation) return;
  const composition =
    input.compositionExpectedTotal != null &&
    Number.isFinite(input.compositionExpectedTotal) &&
    (input.compositionExpectedTotal > 0 || (input.compositionExpectedTotal === 0 && input.compositionFreeOfCharge === true));
  if (!composition) {
    if (input.stayNightCount <= 0) return;
    if (!Number.isFinite(input.frozenRatePerNight) || input.frozenRatePerNight < 0) return;
  }

  const expected = composition
    ? (input.compositionExpectedTotal as number)
    : input.frozenRatePerNight * input.stayNightCount;
  const totals = [input.totalRoomChargesInStayWindow];
  if (input.totalRoomChargesBeforeDeskCorrections != null && Number.isFinite(input.totalRoomChargesBeforeDeskCorrections)) {
    totals.push(input.totalRoomChargesBeforeDeskCorrections);
  }
  const within = (target: number) =>
    totals.some((total) => Math.abs(total - target) <= Math.max(0.01, Math.abs(target) * input.relativeTolerance));
  if (within(expected)) return;
  // The accommodation-only basis — a folio whose meals are their own F&B line.
  const accommodation = input.compositionAccommodationTotal;
  if (
    composition &&
    accommodation != null &&
    Number.isFinite(accommodation) &&
    accommodation > 0 &&
    within(accommodation)
  ) {
    return;
  }
  const tol = Math.max(0.01, Math.abs(expected) * input.relativeTolerance);
  void tol;

  if (composition && expected === 0) {
    throw new PolicyGateBlockedError(
      "SETTLEMENT_RATE_BASIS_MISMATCH",
      `The rooms are free of charge, but Nu ${input.totalRoomChargesInStayWindow.toFixed(2)} is charged for them on the bill — put the wrong charge right, then settle`,
    );
  }
  throw new PolicyGateBlockedError(
    "SETTLEMENT_RATE_BASIS_MISMATCH",
    composition
      ? `The room charges on the bill (Nu ${input.totalRoomChargesInStayWindow.toFixed(2)}) don't match what the rooms were reserved at (Nu ${expected.toFixed(2)}${
          accommodation != null && accommodation > 0 ? `, or Nu ${accommodation.toFixed(2)} with the meals on their own lines` : ""
        }) — check the nights posted, put a wrong one right, then settle`
      : `The room charges on the bill (Nu ${input.totalRoomChargesInStayWindow.toFixed(2)}) don't match what the stay was reserved at (Nu ${expected.toFixed(2)} = Nu ${input.frozenRatePerNight.toFixed(2)} × ${input.stayNightCount} night${input.stayNightCount === 1 ? "" : "s"}) — check the nights posted, put a wrong one right, then settle`,
  );
}
