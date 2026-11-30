import { ValidationError } from "../../lib/errors.js";

/**
 * Policy 1 — Availability query parameter gate (SIG-S1 §4, §6.3 `AvailabilityService.query()`).
 *
 * Engine receives resolved data; this policy only validates **shape** of the query before DB/engine work.
 */
export function enforceAvailabilityQueryParamsForS1(input: {
  checkInDate: string;
  checkOutDate: string;
  guestCount?: number | null;
}): { checkIn: Date; checkOut: Date; guestCount: number } {
  if (!input.checkInDate?.trim() || !input.checkOutDate?.trim()) {
    throw new ValidationError("Put in the check-in and check-out dates first");
  }
  const checkIn = new Date(input.checkInDate);
  const checkOut = new Date(input.checkOutDate);
  if (Number.isNaN(checkIn.getTime()) || Number.isNaN(checkOut.getTime())) {
    throw new ValidationError("The check-in or check-out date does not read as a date");
  }
  if (checkIn.getTime() >= checkOut.getTime()) {
    throw new ValidationError("The check-out must be after the check-in");
  }
  const gc = input.guestCount;
  if (gc != null) {
    if (!Number.isFinite(gc) || gc < 1) {
      throw new ValidationError("The number of guests must be a whole number above 0");
    }
  }
  return { checkIn, checkOut, guestCount: gc != null && Number.isFinite(gc) ? Math.floor(gc) : 1 };
}
