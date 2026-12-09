import { APPROVAL_KEYS, approvalRolesProblem } from "../approval-roles.js";
import { VIEW_ACCESS_KEYS } from "../view-access.js";
/**
 * ACIG §6.2.25 / §9 — typed validator + ownership registry for keyed configuration.
 *
 * - `owner` identifies which admin service is allowed to write the key. Keys owned by a
 *   domain-specific service must NOT be written through the generic ConfigurationService
 *   (`/api/admin/configuration/:key`); the dedicated surface is the correct path.
 * - `validate` is an optional shape check; it returns an error message or null.
 */

export type ConfigOwner =
  | "ConfigurationService"
  | "RoomInstanceService"
  | "RatePlanService"
  | "CommercialThresholdService"
  | "CancellationPolicyService"
  | "WorkflowConfigurationService"
  | "FinancialConfigurationService"
  | "OperationalScheduleService"
  | "OTAConfigurationService"
  | "AIAgentConfigService"
  | "CommunicationConfigService"
  | "PostStayAndGovernanceService"
  | "ApartmentAdminService";

/** Human-facing route hint shown when a domain-owned key is written via the generic path. */
const OWNER_SURFACE: Record<ConfigOwner, string | null> = {
  ConfigurationService: null,
  RoomInstanceService: "/api/admin/deficient-categories",
  RatePlanService: "/api/admin/rate-plans",
  CommercialThresholdService: "/api/admin/commercial-thresholds/*",
  CancellationPolicyService: "/api/admin/cancellation-policies",
  WorkflowConfigurationService: "/api/admin/workflow",
  FinancialConfigurationService: "/api/admin/financial",
  OperationalScheduleService: "/api/admin/operational",
  OTAConfigurationService: "/api/admin/ota-config/*",
  AIAgentConfigService: "/api/admin/ai-agent-config/*",
  ApartmentAdminService: "/api/admin/apartment-extras/*",
  CommunicationConfigService: "/api/admin/communication-config/*",
  PostStayAndGovernanceService: "/api/admin/post-stay/*",
};

export interface ConfigKeyMeta {
  owner: ConfigOwner;
  validate?: (value: unknown) => string | null;
}

// --- shared validators ----------------------------------------------------

const positiveInt = (value: unknown): string | null => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return "The value must be more than 0";
  return null;
};
const nonNegativeInt = (value: unknown): string | null => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return "The value must be 0 or more";
  return null;
};
const isObject = (value: unknown): string | null =>
  value && typeof value === "object" && !Array.isArray(value) ? null : "The value is not in the form this setting takes — open its form and save it again";
const isArray = (value: unknown): string | null => (Array.isArray(value) ? null : "The value must be a list — open its form and save it again");
const cronString = (value: unknown): string | null => {
  if (typeof value !== "string") return "The time does not read as a time";
  const parts = value.trim().split(/\s+/);
  if (parts.length < 5 || parts.length > 6) return "The time does not read as a time";
  return null;
};
/** A time of day on the hotel's clock ("08:00"), or — an older row — a cron expression (2026-09-25). */
const hotelTimeOrCron = (value: unknown): string | null => {
  if (typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim())) return null;
  const c = cronString(value);
  return c ? "The time must be a time of day on the hotel's clock, like 08:00" : null;
};
const percentage = (value: unknown): string | null => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) return "The value must be a percentage from 0 to 100";
  return null;
};

const own = (owner: ConfigOwner, validate?: ConfigKeyMeta["validate"]): ConfigKeyMeta => ({ owner, validate });

/** A time of day, 24-hour "HH:MM". */
const timeOfDay = (value: unknown): string | null =>
  typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? null : "The time must read like 14:00";

// --- registry -------------------------------------------------------------

export const CONFIG_KEY_REGISTRY: Record<string, ConfigKeyMeta> = {
  // Expiry / workflow — historically owned by WorkflowConfigurationService, but the /admin/workflow
  // page was deleted (it duplicated Timers-Workers) and the workflow router never exposed a
  // ConfigurationEntry write endpoint for these keys, so ownership left them un-editable. They now
  // flow through the generic /api/admin/configuration/:key endpoint that the Timers-Workers page
  // uses. Validators are preserved.
  // expiry.s1.defaultTtlSeconds accepts either a raw number (uniform TTL) OR
  // { DEFAULT: number, [perSource]: number } (per-source overrides), so no shape validator.
  "expiry.s1.defaultTtlSeconds": { owner: "ConfigurationService" },
  "expiry.s2.speculativeHoldTtlSeconds": { validate: positiveInt, owner: "ConfigurationService" },
  "expiry.s3.committedHoldTtlSeconds": { validate: positiveInt, owner: "ConfigurationService" },
  "expiry.defaults": { validate: isObject, owner: "ConfigurationService" },
  // Park-expiry threshold (Part 13 §Seeded Defaults — 30 days from park date). Accepts a raw
  // number OR { DEFAULT: number }, matching how `resolveParkExpiryDays` reads it — so no shape
  // validator, same as expiry.s1.defaultTtlSeconds above.
  "expiry.parking.followUpDays": { owner: "ConfigurationService" },
  // Papers to an agency or a company with their room types (2026-11-13, lib/paper-room-types.ts):
  // { enabled, levels }. Off, or nobody ticked, means they always go without.
  "papers.roomTypesForParties": { validate: isObject, owner: "ConfigurationService" },
  // Apartments (2026-11-27): the hotel's list of items an apartment may hold, and the apartments'
  // extra bed rate — written through Apartments on the admin console, never the generic route.
  "apartment.amenityItems": { validate: isArray, owner: "ApartmentAdminService" },
  "apartment.extraBedRate": { validate: isObject, owner: "ApartmentAdminService" },
  // Interim payments (2026-08-21): the night audit's schedule rule for long stays —
  // { enabled, everyNights, minimumOutstanding }. Manual requests never consult it.
  "interimPayment.schedule": { validate: isObject, owner: "ConfigurationService" },
  "interimPayment.reminder": { validate: isObject, owner: "ConfigurationService" },
  // How long a requested stay extension keeps its extra nights claimed while unpaid (W40).
  "stayExtension.holdTtlSeconds": { validate: positiveInt, owner: "ConfigurationService" },
  // Early departure fee (2026-08-22, Policy 36 "early departure penalty terms per rate plan") -
  // { basis: NONE | FLAT_AMOUNT | UNSTAYED_NIGHTS | PERCENT_OF_UNSTAYED, amount, nights, percent,
  //   perRatePlan: { <ratePlanId>: { same shape } } }.
  "earlyDeparture.penalty": { validate: isObject, owner: "ConfigurationService" },
  "ownership.assignmentRules": { validate: isArray, owner: "ConfigurationService" },
  "billingModel.availablePerSource": { validate: isObject, owner: "ConfigurationService" },

  // Commercial thresholds (CommercialThresholdService)
  "discount.fom.maxPercentage": own("CommercialThresholdService", percentage),
  "discount.gm.maxPercentage": own("CommercialThresholdService", percentage),
  "creditCeiling.clientTier.thresholds": own("CommercialThresholdService", isObject),
  "creditCeiling.proximityThresholds": own("CommercialThresholdService", isObject),
  "foc.configuration": own("CommercialThresholdService"),
  "overbooking.maxAllowedRooms": own("CommercialThresholdService", nonNegativeInt),
  "confirmation.authorityThresholds": own("CommercialThresholdService", isObject),
  "speculativeHold.placementThresholds": own("CommercialThresholdService", isObject),
  "writeOff.authority.thresholds": own("CommercialThresholdService", isObject),

  // Rate plans (RatePlanService)
  "availability.walkIn.ratePlanId": own("RatePlanService"),

  // Cancellation (CancellationPolicyService)
  "cancellation.policyTiers": own("CancellationPolicyService"),

  // Financial (FinancialConfigurationService)
  "advancePayment.followUpWindowSeconds": own("FinancialConfigurationService", positiveInt),
  "advancePayment.escalationWindowSeconds": own("FinancialConfigurationService", positiveInt),
  // Who else may mark the money reconciled; the GM and admins always can (2026-11-05).
  "advancePayment.reconciliation.alsoAllowed": own("FinancialConfigurationService", (value) =>
    Array.isArray(value) && value.every((v) => v === "L1" || v === "L2") ? null : "Pick who else may sign it off: the front desk, the FOM, or both",
  ),
  // Who may approve what (2026-11-26; lib/approval-roles.ts) — { L1, L2, L3 } true or false, an admin always may.
  ...Object.fromEntries(
    APPROVAL_KEYS.map((k) => [k, own("ConfigurationService", approvalRolesProblem)]),
  ),
  // Who may see what (2026-12-07; lib/view-access.ts) — the same { L1, L2, L3 } toggles.
  ...Object.fromEntries(
    VIEW_ACCESS_KEYS.map((k) => [k, own("ConfigurationService", approvalRolesProblem)]),
  ),
  // The banks a card, QR, transfer or remittance can go through (2026-11-12; lib/payment-bank.ts).
  "payment.banks": own("FinancialConfigurationService", (value) =>
    Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v.trim().length > 0 && v.trim().length <= 80)
      ? new Set(value.map((v: string) => v.trim().toLowerCase())).size === value.length
        ? null
        : "A bank is on the list twice"
      : "The list needs at least one bank, each with a name",
  ),
  "proformaInvoice.templates": own("FinancialConfigurationService", isObject),
  "damage.rateList": own("FinancialConfigurationService"),
  "payment.followUpIntervalDays": own("FinancialConfigurationService", positiveInt),
  "dispute.fomOverride.maxFrequency": own("FinancialConfigurationService", nonNegativeInt),
  "billing.salesTaxRate": own("FinancialConfigurationService"),
  "billing.serviceChargeRate": own("FinancialConfigurationService"),

  // Operational schedule (OperationalScheduleService)
  "nightAudit.scheduleTime": own("OperationalScheduleService", hotelTimeOrCron),
  "nightAudit.expectedChargesRules": own("OperationalScheduleService"),
  "checkout.cutoffTime": own("OperationalScheduleService"),
  "checkIn.standardTime": own("OperationalScheduleService", timeOfDay),
  // Events and catering (2026-12-10): when an event's final numbers are due.
  "events.finalNumbersDue": own("ConfigurationService", (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return "Open the form and save it again";
    const v = value as { daysBefore?: unknown; time?: unknown };
    if (!Number.isInteger(v.daysBefore) || (v.daysBefore as number) < 0 || (v.daysBefore as number) > 60) return "The days before the first day are a whole number from 0 to 60";
    if (typeof v.time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v.time)) return "The time is not a time — type it as 17:00";
    return null;
  }),
  "room_assignment_priority_rules": own("OperationalScheduleService"),

  // OTA (OTAConfigurationService)
  "ota.sourceFlagConfig": own("OTAConfigurationService"),
  "ota.inbox.pollingIntervalSeconds": own("OTAConfigurationService", positiveInt),
  "ota.conflictTriggerRules": own("OTAConfigurationService"),
  "noShow.cutoffMinutes": own("OTAConfigurationService", nonNegativeInt),
  "noShow.penaltyStructure": own("OTAConfigurationService"),

  // AI agent (AIAgentConfigService)
  "ai.agentConfig": own("AIAgentConfigService", isObject),
  "processingLock.ttl.perChannel": own("AIAgentConfigService", isObject),
  "voiceNote.reviewSlaPerChannel": own("AIAgentConfigService"),
  "voiceNote.escalationRouting": own("AIAgentConfigService"),

  // Communication (CommunicationConfigService)
  "communication.channels": own("CommunicationConfigService", isObject),
  "acknowledgement.windowPerType": own("CommunicationConfigService", isObject),
  "guestReply.quotation": own("CommunicationConfigService", isObject),
  "guestReply.proforma": own("CommunicationConfigService", isObject),
  "guestReply.confirmationVoucher": own("CommunicationConfigService", isObject),
  "guestReply.preArrivalMessage": own("CommunicationConfigService", isObject),
  "guestReply.interimBill": own("CommunicationConfigService", isObject),
  "guestReply.taxInvoice": own("CommunicationConfigService", isObject),

  // Post-stay & governance (PostStayAndGovernanceService)
  "feedback.platformLinks": own("PostStayAndGovernanceService"),
  "government.submissionConfig": own("PostStayAndGovernanceService"),
  "commission.calculationBasis": own("PostStayAndGovernanceService"),
  "identity.documentTypes": own("PostStayAndGovernanceService", isArray),
  "identity.retentionPeriodDays": own("PostStayAndGovernanceService", isObject),

  // Deficient categories (RoomInstanceService)
  "deficientCondition.categories": own("RoomInstanceService", isArray),

  // Generic surfaces owned by ConfigurationService
  "stageDwell.thresholds": own("ConfigurationService", isObject),
  "deficientResolution.deadlineHours": own("ConfigurationService", positiveInt),
  "guestRequest.kinds": own("ConfigurationService", isArray),
  "lostFound.retention.warningOffsetDays": own("ConfigurationService", nonNegativeInt),
  "availability.staleness.ttlSeconds": own("ConfigurationService", positiveInt),
  "availability.bookablePhysicalStates": own("ConfigurationService", isArray),
  "availability.shadowInventory.visibilityRules": own("ConfigurationService"),
  "paymentMilestone.scheduleTemplates": own("ConfigurationService"),
  "paymentMilestone.warningOffsetDays": own("ConfigurationService", nonNegativeInt),
  "ai.confidenceThreshold.autoApprove": own("ConfigurationService"),
  "ai.correctionLog.maximumSize": own("ConfigurationService", positiveInt),
};

export function getConfigKeyMeta(configKey: string): ConfigKeyMeta | undefined {
  return CONFIG_KEY_REGISTRY[configKey];
}

/**
 * A validator's answer as a sentence for the admin console (2026-11-30). The approval settings'
 * checks live in lib/approval-roles.ts and answer in short codes; they are read here.
 */
export function settingProblemWords(problem: string): string {
  if (/^must be \{ L1, L2, L3 \}/.test(problem) || /^L[1-3] must be true or false$/.test(problem) || /^unknown role/.test(problem)) {
    return "Each role is May or May not — open the setting and save it again";
  }
  return problem.charAt(0).toUpperCase() + problem.slice(1);
}

export function ownerSurfaceHint(owner: ConfigOwner): string | null {
  return OWNER_SURFACE[owner];
}
