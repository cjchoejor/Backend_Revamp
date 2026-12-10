/**
 * A trip's stays are its room bookings; an event under the same enquiry is a booking of its own and is
 * never counted as a stay (2026-12-10 — adding a hall made the room booking read "stay 2 of 2"). The
 * backend's trip services filter `kind: "ROOMS"` the same way. The enquiry's events are listed apart
 * (the stay picker's "Events").
 */
export function roomStays<T extends { kind?: string | null }>(entries: readonly T[] | null | undefined): T[] {
  return (entries ?? []).filter((e) => e.kind !== "EVENT");
}

export function eventBookings<T extends { kind?: string | null }>(entries: readonly T[] | null | undefined): T[] {
  return (entries ?? []).filter((e) => e.kind === "EVENT");
}
