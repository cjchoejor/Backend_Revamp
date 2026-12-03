import type { RequestHandler } from "express";
import type { ZodIssue, ZodTypeAny } from "zod";
import type { z } from "zod";
import { ValidationError } from "../lib/errors.js";

/** The fields a request names, as the desk would say them (2026-11-30). */
const FIELD_WORD: Record<string, string> = {
  billToName: "the name on the invoice",
  reason: "the reason",
  note: "the note",
  notes: "the notes",
  name: "the name",
  firstName: "the first name",
  lastName: "the last name",
  title: "the title",
  phone: "the phone number",
  email: "the email",
  checkInDate: "the check-in date",
  checkOutDate: "the check-out date",
  proposedCheckIn: "the check-in date",
  proposedCheckOut: "the check-out date",
  newCheckOutDate: "the new check-out date",
  newCheckInDate: "the new check-in date",
  adultCount: "the number of adults",
  childCount: "the number of children",
  childAges: "the children's ages",
  guestCount: "the number of guests",
  numberOfRooms: "the number of rooms",
  amount: "the amount",
  partialAmount: "the amount paid now",
  percent: "the percentage",
  value: "the figure",
  paymentMethod: "how it was paid",
  bankName: "the bank",
  journalNumber: "the journal number",
  paymentVerificationRef: "the receipt reference",
  roomId: "the room",
  roomIds: "the rooms",
  toRoomId: "the room to move to",
  fromRoomId: "the room",
  date: "the date",
  dueBy: "the due date",
  promisedBy: "the promised date",
  validDays: "how many days the quote stands",
  validHours: "how many hours the quote stands",
  useType: "the kind of stay",
  cameInAs: "how they came in",
  travelAgentId: "the travel agent",
  corporateAccountId: "the company",
  ratePackageId: "the rate package",
  documentType: "the document type",
  documentNumber: "the document number",
  dateOfBirth: "the date of birth",
  version: "the booking's version",
  time: "the arrival time",
  subjectKey: "the guest's row",
  method: "how the guest answered",
  pin: "the PIN",
  username: "the username",
};

function fieldWords(path: (string | number)[]): string {
  const keys = path.filter((p): p is string => typeof p === "string");
  const last = keys[keys.length - 1];
  if (!last) return "something sent";
  return FIELD_WORD[last] ?? last.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * One refusal in words for the first thing wrong with a request. A message written into the
 * schema itself (a refine's own words) is used as it is.
 */
export function issueWords(issue: ZodIssue): string {
  const f = fieldWords(issue.path);
  switch (issue.code) {
    case "invalid_type":
      return issue.received === "undefined" || issue.received === "null" ? `${cap(f)} is missing` : `${cap(f)} does not read right`;
    case "too_small":
      if (issue.type === "string") return Number(issue.minimum) <= 1 ? `${cap(f)} is empty — type it` : `${cap(f)} is too short`;
      if (issue.type === "array") return Number(issue.minimum) <= 1 ? `Pick at least one for ${f}` : `${cap(f)}: pick at least ${issue.minimum}`;
      return `${cap(f)} must be at least ${issue.minimum}`;
    case "too_big":
      if (issue.type === "string") return `${cap(f)} is too long — keep it under ${issue.maximum} characters`;
      if (issue.type === "array") return `${cap(f)}: at most ${issue.maximum}`;
      return `${cap(f)} must be at most ${issue.maximum}`;
    case "invalid_enum_value":
    case "invalid_literal":
    case "invalid_union":
    case "invalid_union_discriminator":
      return `${cap(f)} is not one of the choices`;
    case "invalid_string":
      if (issue.validation === "email") return `${cap(f)} does not read as an email address`;
      // A schema's own words for its pattern (a username, a PIN) are used as they are.
      if (issue.message && !/^(Invalid|Required|Expected)/.test(issue.message)) return issue.message;
      return `${cap(f)} does not read right`;
    case "invalid_date":
      return `${cap(f)} does not read as a date`;
    case "not_multiple_of":
      return `${cap(f)} must be a whole number`;
    case "unrecognized_keys":
      return "The request carries something this does not take — reload the page and try again";
    case "custom":
    default:
      return issue.message && !/^(Invalid|Required|Expected)/.test(issue.message) ? issue.message : `${cap(f)} does not read right`;
  }
}

/**
 * Parses `req.body` with the given Zod schema. On success, replaces `req.body` with the parsed value.
 * On failure, forwards `ValidationError` with the first problem in words and Zod `flatten()` details.
 */
export function validateBody<S extends ZodTypeAny>(schema: S): RequestHandler {
  return (req, _res, next) => {
    const raw = req.body;
    const candidate = raw === undefined || raw === null ? {} : raw;
    const parsed = schema.safeParse(candidate);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      next(new ValidationError(first ? issueWords(first) : "Something sent does not read right — reload the page and try again", parsed.error.flatten()));
      return;
    }
    (req as { body: z.infer<S> }).body = parsed.data;
    next();
  };
}
