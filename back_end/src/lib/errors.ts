export type ErrorBody = {
  error: string;
  message: string;
  blockingCondition?: string;
  details?: unknown;
};

export class AppError extends Error {
  status: number;
  body: ErrorBody;

  constructor(status: number, body: ErrorBody) {
    super(body.message);
    this.status = status;
    this.body = body;
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, { error: "ValidationError", message, details });
  }
}

export class AuthorizationError extends AppError {
  constructor(message = "Your role cannot do this — ask the FOM or the GM") {
    super(403, { error: "AuthorizationError", message });
  }
}

/**
 * The caller's sign-in no longer works (2026-11-12): no token, a token that has expired or does not
 * read, a session that was signed out or locked, or a person taken off the staff list. 401, not 403:
 * "sign in again" is a different answer from "your role may not do this", and the desk acts on it.
 * `blockingCondition` says which, for the record; the desk shows the one sentence.
 */
export class SignInRequiredError extends AppError {
  constructor(blockingCondition: string, message = "Your sign-in has ended — sign in again") {
    super(401, { error: "SignInRequired", message, blockingCondition });
  }
}

/** What a not-found refusal names, in the desk's words (2026-11-30). */
const THING_WORD: Record<string, string> = {
  Entry: "booking",
  "Entry/folio": "bill",
  Folio: "bill",
  FolioLine: "charge",
  Invoice: "bill",
  Room: "room",
  RoomType: "room type",
  "Room type": "room type",
  RoomAssignment: "room on this booking",
  Quotation: "quotation",
  StaffUser: "staff member",
  Inquiry: "enquiry",
  TravelAgent: "travel agent",
  "Travel agent": "travel agent",
  CorporateAccount: "company",
  Role: "role",
  AvailabilityConfiguration: "room search",
  Space: "hall or space",
  Reservation: "reservation",
  RatePlanRegistry: "rate plan",
  RatePackage: "rate package",
  Segment: "pass",
  SeasonCalendar: "season",
  PackageRegistry: "stay package",
  ModeConfiguration: "mode",
  InterimPaymentRequest: "mid-stay payment",
  GuestProfile: "guest",
  DeficientConditionRecord: "fault report",
  ConfigurationEntry: "setting",
  CancellationPolicyRegistry: "cancellation policy",
  ProcessingLockRecord: "lock",
  Handoff: "handoff",
  DisputeRecord: "dispute",
  WorkOrder: "work order",
  WorkOrderTemplate: "work order form",
  StayExtensionRequest: "stay extension",
  RoomRemovalRequest: "request to remove a room",
  CommittedHold: "block on the rooms",
  SpeculativeHold: "provisional block",
  NegotiationAmendmentRequest: "change waiting for approval",
  ChargeCorrectionRequest: "request to correct a charge",
  HotelProfile: "hotel profile",
  FeedbackSurveyTemplate: "feedback survey",
  VipNotificationRoutingConfig: "VIP alert setting",
  RoomTypePackageOverride: "room type's package rate",
  "OCR suggestion": "reading of the ID photo",
  CommunicationRecord: "paper",
  "Held document": "paper waiting to be sent",
  "Identity proof file": "ID photo",
  "Identity proof photo": "ID photo",
};

function thingWords(resource: string): string {
  const exact = THING_WORD[resource];
  if (exact) return exact;
  const m = resource.match(/^(\S+)\s+(.*)$/);
  if (m && THING_WORD[m[1]]) return `${THING_WORD[m[1]]} ${m[2]}`;
  // CamelCase → words, as a last resort ("TripVoucher" → "trip voucher").
  return resource.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

export class NotFoundError extends AppError {
  constructor(resource: string) {
    super(404, {
      error: "NotFoundError",
      message: `That ${thingWords(resource)} could not be found — it may have been removed, or changed on another screen`,
    });
  }
}

export class PolicyGateBlockedError extends AppError {
  constructor(blockingCondition: string, message: string, details?: unknown) {
    super(409, {
      error: "PolicyGateBlockedError",
      message,
      blockingCondition,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export class StateTransitionError extends AppError {
  constructor(message: string, blockingCondition?: string, details?: unknown) {
    super(409, { error: "StateTransitionError", message, blockingCondition, details });
  }
}

export class StageGateBlockedError extends AppError {
  constructor(message: string, blockingCondition?: string) {
    super(409, { error: "StageGateBlockedError", message, blockingCondition });
  }
}

export type StageGateFailureItem = { blockingCondition: string; message: string };

/** Multiple S8→S9 (or similar) stage gates failed — `details.failures` lists each blocker. */
export class StageGatesBlockedError extends AppError {
  constructor(failures: StageGateFailureItem[]) {
    const list = failures.length ? failures : [{ blockingCondition: "UNKNOWN", message: "Stage transition blocked" }];
    const body: ErrorBody = {
      error: "StageGatesBlockedError",
      message:
        list.length === 1
          ? list[0].message
          : `S8→S9 blocked by ${list.length} stage gates — see details.failures`,
      blockingCondition: list.length === 1 ? list[0].blockingCondition : "MULTIPLE_STAGE_GATES",
      details: { failures: list },
    };
    super(409, body);
  }
}

export class OptimisticLockError extends AppError {
  constructor() {
    super(409, {
      error: "OptimisticLockError",
      message: "This booking was changed on another screen a moment ago — the page now shows it as it stands; check it, then try again",
    });
  }
}

export class MissingConfigurationError extends AppError {
  constructor(configKey: string) {
    super(422, {
      error: "MissingConfigurationError",
      message: `A hotel setting this needs is not set (${configKey}) — an administrator sets it in the admin console`,
      blockingCondition: configKey,
    });
  }
}

/** ACIG §4.4/§6.1A.1 — a RequiredControlCheck violation. Surfaces as HTTP 422. */
export class ConfigurationViolationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(422, {
      error: "ConfigurationViolationError",
      message,
      ...(details !== undefined ? { details } : {}),
    });
  }
}
