/**
 * The words a refusal uses, so every message reads the way the front desk would say it
 * (operator ruling 2026-11-30: the fact first, then what to do; no system words).
 *
 * A message never names a stage code (S5), a status (PARKED), a field (checkInDate) or a
 * table (configuration). It names the step as the desk shows it, and a date as "3 Dec".
 */
export const STEP_WORD: Record<string, string> = {
  S1: "Inquiry",
  S2: "Negotiation",
  S3: "Set up",
  S4: "Reserve",
  S5: "Arrival",
  S6: "Check-in",
  S7: "Stay",
  S8: "Check-out",
  S9: "Closed",
  TERMINAL: "ended",
};

export function stepWord(stage: string | null | undefined): string {
  if (!stage) return "another step";
  return STEP_WORD[stage] ?? stage;
}

/** "Arrival", "Arrival or Check-in", "Set up, Reserve or Arrival". */
export function stepsWord(stages: readonly string[]): string {
  const names = stages.map(stepWord);
  if (names.length <= 1) return names[0] ?? "another step";
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A stay date (stored at UTC midnight) or "YYYY-MM-DD" as "3 Dec". */
export function dayWord(d: Date | string | null | undefined): string {
  if (!d) return "an unknown day";
  const date = typeof d === "string" ? new Date(`${d.slice(0, 10)}T00:00:00Z`) : d;
  if (Number.isNaN(date.getTime())) return String(d);
  return `${date.getUTCDate()} ${MONTH[date.getUTCMonth()]}`;
}

/**
 * Several days as the desk says them (2026-12-04): "28 and 29 Nov", "30 Nov and 1 Dec",
 * "28, 29 Nov and 1 Dec" — the month once for days that share it, in date order.
 */
export function daysWord(days: ReadonlyArray<Date | string>): string {
  const dates = days
    .map((d) => (typeof d === "string" ? new Date(`${d.slice(0, 10)}T00:00:00Z`) : d))
    .filter((d) => !Number.isNaN(d.getTime()))
    .sort((a, b) => a.getTime() - b.getTime());
  if (!dates.length) return "no day";
  const parts = dates.map((d, i) => {
    const next = dates[i + 1];
    const sameMonthNext = !!next && next.getUTCMonth() === d.getUTCMonth() && next.getUTCFullYear() === d.getUTCFullYear();
    return sameMonthNext ? String(d.getUTCDate()) : dayWord(d);
  });
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** A stay date as "3 Dec 2026". */
export function dateWord(d: Date | string | null | undefined): string {
  if (!d) return "an unknown day";
  const date = typeof d === "string" ? new Date(`${d.slice(0, 10)}T00:00:00Z`) : d;
  if (Number.isNaN(date.getTime())) return String(d);
  return `${dayWord(date)} ${date.getUTCFullYear()}`;
}

/** How a booking ended, in a few words: "has lapsed", "was cancelled", "is closed". */
export function endedWord(status: string | null | undefined): string {
  if (status === "EXPIRED") return "has lapsed";
  if (status === "CANCELLED") return "was cancelled";
  if (status === "CLOSED") return "is closed";
  return "has ended";
}

/**
 * A refusal for an act done on the wrong step. Sent with blockingCondition `NOT_AT_<stage>`, which
 * tells the desk to read the booking again (lib/api/client.ts), so a page left open while the
 * booking moved on catches up by itself.
 */
export function notAtStepWords(expected: string | readonly string[], current?: string | null): string {
  const where = typeof expected === "string" ? stepWord(expected) : stepsWord(expected);
  if (current && current !== "TERMINAL") {
    return `This is done at ${where} — the booking is at ${stepWord(current)} now. If it moved on another screen, the page now shows where it stands`;
  }
  return `This is done at ${where} — the booking is not there now. If it moved on another screen, the page now shows where it stands`;
}

export function notAtStepCondition(expected: string | readonly string[]): string {
  return `NOT_AT_${typeof expected === "string" ? expected : expected[0]}`;
}
