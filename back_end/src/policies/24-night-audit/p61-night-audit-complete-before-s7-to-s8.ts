import { NightAuditRunStatus } from "@prisma/client";
import { PolicyGateBlockedError, StageGateBlockedError } from "../../lib/errors.js";
import { utcDateOnly, ymdUtc } from "../../lib/stay-dates.js";
import { dayWord, daysWord } from "../../lib/plain-words.js";

/**
 * Policy 61 — Night audit (SIG-S7→S8 slice).
 * Last operating date before checkout must have a COMPLETE night audit run.
 */
export function enforceNightAuditCompleteForLastOperatingDateBeforeS7ToS8(input: {
  nightAudit: { runStatus: NightAuditRunStatus | string } | null | undefined;
  /**
   * The booking's own final night is posted — every room it held that night carries its room
   * charge (2026-09-25). A manual run from the desk audits one booking, not the hotel, and
   * leaves no hotel-wide record; the guest it was run for must still be able to check out.
   */
  bookingNightPosted?: boolean;
}) {
  if (input.nightAudit?.runStatus === NightAuditRunStatus.COMPLETE) return;
  if (input.bookingNightPosted === true) return;
  throw new StageGateBlockedError("The last night is not posted yet — post it from the night audit, then move to Check-out", "NIGHT_AUDIT_NOT_COMPLETE");
}

/**
 * Policy 61 — every night of the stay is on this booking's bill before Check-out (2026-12-04).
 *
 * The check above reads the LAST night only, and takes the hotel's run as proof. A stay that ended on
 * 28 Nov and was extended over 28 and 29 Nov on 30 Nov had both nights audited hotel-wide — while this
 * booking held no room for them — and nothing on its bill; it reached Check-out, and settlement refused
 * on a rate mismatch nobody could read (ENT-20261122-0003, Nu 20,328.00 short). Each night is now asked
 * of the booking's own lines (`bookingNightsOnBill`), and the refusal names the nights.
 */
export function enforceEveryStayNightOnBillBeforeS7ToS8(input: { missing: readonly string[]; lastNight: string | null }) {
  if (!input.missing.length) return;
  if (input.missing.length === 1 && input.missing[0] === input.lastNight) {
    throw new StageGateBlockedError(
      `The last night (${dayWord(input.missing[0])}) is not on this booking's bill yet — post it in The nights on Stay, then move to Check-out`,
      "NIGHT_AUDIT_NOT_COMPLETE",
    );
  }
  const n = input.missing.length;
  throw new StageGateBlockedError(
    `The night${n === 1 ? "" : "s"} of ${daysWord(input.missing)} ${n === 1 ? "is" : "are"} not on this booking's bill — post ${n === 1 ? "it" : "them"} in The nights on Stay, then move to Check-out`,
    "STAY_NIGHTS_NOT_ON_BILL",
  );
}

/**
 * A manual run for ONE booking may post tonight (2026-09-25, operator ruling): the guest who
 * settles in the evening and leaves before the morning run needs tonight on the bill. What it
 * may not do is reach ahead of the calendar — a night after today is refused. The hotel-wide run
 * keeps the stricter rule above: it seals the day for everyone, so the day must be over.
 */
export function enforceNightAuditOperatingDateNotAhead(input: { operatingDate: Date; hotelToday: Date }) {
  const op = utcDateOnly(input.operatingDate).getTime();
  const today = utcDateOnly(input.hotelToday).getTime();
  if (op <= today) return;
  throw new PolicyGateBlockedError(
    "NIGHT_AUDIT_DATE_AHEAD",
    `The night of ${dayWord(input.operatingDate)} has not come yet — tonight can be posted, a later night cannot`,
    { operatingDate: ymdUtc(input.operatingDate), hotelToday: ymdUtc(input.hotelToday) },
  );
}

/**
 * Policy 61 - a night audit covers a night that has ENDED on the hotel calendar (2026-08-22).
 *
 * Running it for today or a later date sealed a day that was still open: the desk used it to
 * audit the final night in the morning and check a guest out a day early through the standard
 * route - billing the unstayed night - and, because the NightAuditRecord is hotel-wide and the
 * run is idempotent, the real 02:00 run for that night then found the record and posted NOTHING
 * for every other in-house guest. A guest leaving before the booked checkout is an early
 * departure (Policy 36), recorded on the Stay step; it never needs a future night audited.
 */
export function enforceNightAuditOperatingDateEnded(input: { operatingDate: Date; hotelToday: Date }) {
  const op = utcDateOnly(input.operatingDate).getTime();
  const today = utcDateOnly(input.hotelToday).getTime();
  if (op < today) return;
  throw new PolicyGateBlockedError(
    "NIGHT_AUDIT_DATE_NOT_ENDED",
    `The night of ${dayWord(input.operatingDate)} has not ended yet — it is posted from the next morning. A guest leaving before the booked check-out is Leaving early, on the Stay step`,
    { operatingDate: ymdUtc(input.operatingDate), hotelToday: ymdUtc(input.hotelToday) },
  );
}

