import { resolveStandsUntil } from "../../lib/quote-validity.js";
import { stopQuoteValidityTx } from "./proforma-validity-service.js";
import { quoteStandsUntil, quoteValidityWindow } from "../../lib/quote-validity.js";
import type { PrismaClient } from "@prisma/client";
import { ActorLevel, InvoiceState, InvoiceType, MealPlanType, QuotationState, Stage } from "@prisma/client";
import { NotFoundError, PolicyGateBlockedError, StateTransitionError, ValidationError } from "../../lib/errors.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { followQuoteValidityTx } from "../../lib/negotiation-expiry.js";
import * as documentGenerationService from "../infrastructure/document-generation-service.js";
import { enforceDiscountApprovalBeforeSend } from "../../policies/09-discount/p23-discount-send-requires-approval.js";
import { enforceDiscountApprovalAuthority, resolveActorDiscountCeilings } from "../../policies/09-discount/p23-discount-approval-authority.js";
import { getRegistryPolicy } from "../../lib/policy-registry-runtime.js";
import { dispatchStageEmailBestEffort } from "../infrastructure/stage-email-helpers.js";
import { renderQuotationEmail } from "../infrastructure/stage-email-templates.js";
import { computeStayCharges, stayBreakdownFromTerms } from "../infrastructure/compute-stay-charges.js";
import { validateDiscountRequestAgainstAuthorityBands } from "../../policies/09-discount/p23-discount-request-constraints.js";
import { enforceAckOpenLoopResolutionRequiresFom } from "../../policies/20-communication-acknowledgement-tracking/p52-ack-open-loop-resolution-requires-fom.js";
import {
  enforceQuotationInDraftToSend,
  enforceQuotationNotLockedByProforma,
  enforceQuotationSentToAccept,
  enforceQuotationSupersedeAllowedState,
} from "../../policies/08-pricing-rate-plan/p07-quotation-lifecycle-state-guards.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import { assertEntryWorkable } from "../../lib/assert-entry-workable.js";
import { resolveRoomTypesFace } from "../../lib/paper-room-types.js";
import {
  enforceEntryAtS2ForQuotationCreation,
  enforceRoomTypeResolvedForS2Quotation,
  enforceSealedPreferredAvailabilityConfigurationForS2Quotation,
} from "../../policies/01-availability/p01-s2-create-quotation-configuration-gates.js";
import { resolveRatePlanPricingForS2Quotation } from "../../policies/08-pricing-rate-plan/p19-rate-plan-resolution-for-s2-quotation.js";
import { enforceQuotationSendTimeGovernanceConfig } from "../../policies/08-pricing-rate-plan/p07-quotation-validity-and-ack-config-s2.js";
import { enforceGroupRateContextForS2Quotation } from "../../policies/26-group-foc-billing/p65-group-rate-context-for-s2-quotation.js";
import {
  mayPriceBelowMsr,
  resolveBelowMsrGmWaiverForS2,
  type BelowFloorRoom,
  type MsrGmWaiverRecord,
} from "../../policies/08-pricing-rate-plan/p19-msr-gm-waiver-below-msr-s2.js";
import { carriedFloorWaiver } from "../../lib/msr-floor.js";
import { enforceFocEntitlementForS2GroupQuotation } from "../../policies/15-foc/p37-foc-entitlement-for-s2-group-quotation.js";
import * as communicationService from "./communication-service.js";
import { allocateReadableId, READABLE_ID_PREFIXES } from "../../lib/readable-id.js";
import { nextQuotationNumberTx, printedQuotationNumber } from "../../lib/document-numbers.js";
import { resolveRatePackageForBooking, type AgentRateBreakdown } from "../../lib/rate-package-resolution.js";
import { loadChildPolicyBundle, computeGroupMealCharge } from "./child-policy-service.js";
import { readOptionSelected, firstRoomId } from "../../lib/option-selected-reader.js";
import { mulMoney, round2, sumMoney, toDecimal } from "../../lib/money.js";
import { generateOrLoadQuotationPdf, renderQuotationPdfFace } from "./quotation-pdf-service.js";
import {
  applyBookingDiscountToTotals,
  autoAddRequiredExtraBeds,
  computeQuotationCompositionTotals,
  type RoomCompositionInput,
  type RoomCompositionRateContext,
} from "../../lib/room-composition.js";
import { resolveChargeRates } from "../infrastructure/compute-stay-charges.js";
import { enforceApartmentRows, rentForBookingRooms, rentRatesOf } from "./apartment-booking-service.js";
import { Prisma } from "@prisma/client";
import { enforceExtraBedForThirdAdult } from "../../policies/34-room-composition/p78-extra-bed-required-for-third-adult.js";
import {
  enforceCompositionCountsConsistent,
  enforceNightOverridesWithinStay,
} from "../../policies/34-room-composition/p79-composition-counts-consistent.js";
import { invalidateQuotationPdfArtifact } from "../../lib/invalidate-quotation-pdf.js";
import { resolveActiveHouseTariff } from "../../lib/house-tariff.js";
import { retireSupersededReplyWaitsBestEffort } from "../../lib/reply-waits.js";

/**
 * Phase C — look up the inquiry's linked TravelAgent or CorporateAccount (if any), then call
 * the rate-resolution helper. Returns null if no party is linked OR the linked party has no
 * active rate card. Callers use this to optionally override the standard rate plan resolution.
 */
async function resolveAgentRateForEntryQuotation(
  prisma: PrismaClient,
  args: {
    inquiryId: string;
    roomTypeId: string;
    asOf?: Date;
    mealPlan?: MealPlanType | null;
    /** The stay's package per room type (2026-11-13). */
    ratePackageByRoomType?: unknown;
  },
): Promise<(AgentRateBreakdown & { ratePackageId: string; packageName: string; resolvedVia: string }) | null> {
  const inq = await prisma.inquiry.findUnique({
    where: { id: args.inquiryId },
    select: { travelAgentId: true, corporateAccountId: true, ratePackageId: true, ratePackageIds: true },
  });
  if (!inq) return null;

  const pkg = await resolveRatePackageForBooking(prisma, {
    ratePackageId: inq.ratePackageId,
    ratePackageIds: inq.ratePackageIds,
    ratePackageByRoomType: args.ratePackageByRoomType,
    travelAgentId: inq.travelAgentId,
    corporateAccountId: inq.corporateAccountId,
    roomTypeId: args.roomTypeId,
    asOf: args.asOf,
  });
  if (!pkg) return null;

  // The package carries all four plan rates; the legacy flat path wants the ONE the caller asked
  // for. Selecting it here keeps `mealPlanRate` populated exactly as the RateCard resolver did —
  // leaving it null would silently switch off the booking-wide meal-plan pricing below.
  const mealPlanRate =
    args.mealPlan === MealPlanType.CP ? pkg.mealPlanRates.cp
    : args.mealPlan === MealPlanType.MAP_LUNCH ? pkg.mealPlanRates.mapLunch
    : args.mealPlan === MealPlanType.MAP_DINNER ? pkg.mealPlanRates.mapDinner
    : args.mealPlan === MealPlanType.AP ? pkg.mealPlanRates.ap
    : null;

  // Adapt to the breakdown shape the pricing path already consumes. `rateCardId` keeps its name
  // for the commercialTerms snapshot's sake but now carries the package id; `partyId`/`partyType`
  // still describe who the rate belongs to, with COMMON reported as such.
  return {
    rateCardId: pkg.ratePackageId,
    partyType: (pkg.scope === "CORPORATE" ? "CORPORATE" : "TRAVEL_AGENT") as AgentRateBreakdown["partyType"],
    partyId: pkg.travelAgentId ?? pkg.corporateAccountId ?? "COMMON",
    roomTypeId: pkg.roomTypeId,
    roomRate: pkg.roomRate,
    roomRateSource: pkg.roomRateSource,
    mealPlan: args.mealPlan ?? null,
    mealPlanRate,
    mealPlanRates: pkg.mealPlanRates,
    perNightTotal: pkg.roomRate + (mealPlanRate ?? 0),
    addOns: pkg.addOns,
    cnbPercent: pkg.cnbPercent,
    currency: pkg.currency,
    ratePackageId: pkg.ratePackageId,
    packageName: pkg.packageName,
    resolvedVia: pkg.resolvedVia,
  };
}

/** Shape mirrors the Zod `roomCompositionInputSchema` DTO. Kept as a local type so the
 *  service doesn't depend on the DTO layer. */
export type RoomCompositionServiceInput = {
  roomId: string;
  startDate?: string;
  endDate?: string;
  occupantCount?: number;
  adultCount?: number;
  cnb6To10Count?: number;
  cnbUnder6Count?: number;
  extraBedCount?: number;
  mealPlanCpCount?: number;
  mealPlanMaplCount?: number;
  mealPlanMapdCount?: number;
  mealPlanApCount?: number;
  mealPlanOthersCount?: number;
  othersBreakfastPax?: number;
  othersLunchPax?: number;
  othersDinnerPax?: number;
  negotiatedRoomRate?: number;
  negotiatedExtraBedRate?: number;
  negotiatedBreakfastRate?: number;
  negotiatedLunchRate?: number;
  negotiatedDinnerRate?: number;
  /** An apartment's rent agreed for this booking, a month or a week, without taxes (2026-11-27). */
  negotiatedRentRate?: number;
  /** This room's own package, when not its room type's (2026-11-13). */
  ratePackageId?: string | null;
  serviceChargeApplies?: boolean;
  gstApplies?: boolean;
  isFoc?: boolean;
  /** Per-night meal-plan overrides — ISO dates inside this room's stay. */
  nightMealOverrides?: Array<{
    date: string;
    mealPlanCpCount?: number;
    mealPlanMaplCount?: number;
    mealPlanMapdCount?: number;
    mealPlanApCount?: number;
    mealPlanOthersCount?: number;
    othersBreakfastPax?: number;
    othersLunchPax?: number;
    othersDinnerPax?: number;
    /** Extra beds on this one night when they differ from the stay-wide count (2026-08-19). */
    extraBedCount?: number;
  }>;
};

/** Input shape shared by `createQuotation` and `supersedeQuotationWithNewDraft`. */
export type QuotationDraftInput = {
  requestedDiscount?: { discountPercent?: number; discountAmount?: number; discountBasis: string } | null;
  notes?: string;
  /** How long the offer stands: days up to check-in, or hours when check-in is today. See `quoteValidityWindow`. */
  validDays?: number;
  validHours?: number;
  currency?: string;
  belowMsrGmWaiver?: { acknowledged: true; rationale: string } | null;
  /**
   * Legacy booking-wide flat model (still supported). Read at the top of
   * `prepareQuotationDraft`; applies when `roomCompositions` is omitted.
   */
  mealPlan?: MealPlanType | null;
  extraBedCount?: number;
  /**
   * Per-room compositions (Phase B, 2026-07-27). When supplied, pricing is computed via
   * per-room iteration (`computeQuotationCompositionTotals`) — including negotiated
   * per-room rates, meal-plan distribution, FOC waivers. When omitted, falls back to the
   * flat `effectiveRate × nights × roomCount` model for backward compat.
   */
  roomCompositions?: RoomCompositionServiceInput[];
  /**
   * When supplied, the requested discount is capped at this actor's ceiling and the call
   * throws `DISCOUNT_AUTHORITY` if it exceeds it. Omit on the plain create path, where the
   * discount is recorded and approved separately via `approveDiscount`.
   */
  actorLevel?: "L1" | "L2" | "L3" | "L4";
};

/**
 * The three composition guards every priced quote must pass, in one place (extracted
 * 2026-08-19). `prepareQuotationDraft` runs them just before pricing; the post-freeze re-price
 * (room-change service) runs the SAME function as a pre-flight, BEFORE its irreversible
 * re-entry — so a composition that would be refused inside the walk is refused while the
 * booking is still untouched, and the two can never disagree about what is priceable.
 *
 * All three are no-ops when their key fields are null, so partially-filled drafts still pass.
 */
export function enforceRoomCompositionsPriceable(
  compositions: RoomCompositionServiceInput[],
  ctx: {
    numberByRoomId: Map<string, string>;
    stayCheckIn: Date | null;
    stayCheckOut: Date | null;
    nights: number;
    /** Each room's own nights on a stay that changes rooms between nights (2026-10-22). */
    nightDatesByRoom?: Map<string, string[]>;
    /** An apartment's rooms (2026-11-25): no extra bed is asked for a third adult there. */
    apartmentRoomIds?: Set<string>;
  },
): void {
  for (const c of compositions) {
    const roomNumber = ctx.numberByRoomId.get(c.roomId) ?? null;
    const ownNights = ctx.nightDatesByRoom?.get(c.roomId) ?? null;
    const nightOverrides = (c.nightMealOverrides ?? []).map((o) => ({ ...o, date: new Date(o.date) }));
    if (!ctx.apartmentRoomIds?.has(c.roomId)) {
      enforceExtraBedForThirdAdult({
        roomNumber,
        adultCount: c.adultCount,
        extraBedCount: c.extraBedCount,
        isFoc: c.isFoc,
      });
    }
    enforceCompositionCountsConsistent({
      roomNumber,
      occupantCount: c.occupantCount,
      adultCount: c.adultCount,
      cnb6To10Count: c.cnb6To10Count,
      cnbUnder6Count: c.cnbUnder6Count,
      mealPlanCpCount: c.mealPlanCpCount,
      mealPlanMaplCount: c.mealPlanMaplCount,
      mealPlanMapdCount: c.mealPlanMapdCount,
      mealPlanApCount: c.mealPlanApCount,
      mealPlanOthersCount: c.mealPlanOthersCount,
      // Each overridden night has to satisfy the occupancy ceiling on its own.
      nightMealOverrides: nightOverrides,
    });
    // Reject a plan pinned to a night outside the stay — it would silently never price.
    enforceNightOverridesWithinStay(
      {
        roomNumber,
        nightMealOverrides: nightOverrides,
        startDate: c.startDate ? new Date(c.startDate) : ctx.stayCheckIn,
        endDate: c.endDate ? new Date(c.endDate) : ctx.stayCheckOut,
        nightDates: ownNights,
      },
      ownNights?.length ?? ctx.nights,
    );
  }
}

/**
 * Shared pricing pipeline for S2 quotation drafts (extracted 2026-07-28 so regeneration /
 * supersede re-runs the EXACT same pipeline as first-time creation — rate-plan resolution,
 * agent rate cards, MSR waiver, discount authority bands, per-room composition validation
 * and totals). Returns everything the create-transaction needs; performs NO writes itself
 * (the MSR-waiver resolution may write its own trace, as before).
 */
async function prepareQuotationDraft(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  input: QuotationDraftInput,
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      segments: { orderBy: { segmentNumber: "desc" }, take: 1 },
      availabilityConfigs: { orderBy: { createdAt: "desc" }, take: 25 },
      guestProfile: true,
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  // A lapse leaves the stage at S2, so the gate above passes on a dead booking: one was
  // quoted five minutes after it expired, which armed a fresh validity clock on a read-only
  // record (2026-10-01, operator report). Both createQuotation and supersede come through here.
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  enforceEntryAtS2ForQuotationCreation({ currentStage: entry.currentStage });
  const segmentId = entry.segments[0]?.id;
  if (!segmentId) throw new ValidationError("This booking's record is incomplete — reload the page, and if it stays, tell an administrator");

  const preferredCfg = entry.availabilityConfigs.find((c) => c.sealedAt != null && c.optionSelected != null) ?? null;
  enforceSealedPreferredAvailabilityConfigurationForS2Quotation({ preferred: preferredCfg });
  const preferred = preferredCfg!;
  // Multi-room-safe read: handles legacy single-roomId, whole-stay roomIds, and per-night
  // shapes uniformly. Was previously reading `optionSelected.roomId` directly which broke
  // for the two newer shapes (bug reported 2026-07-13).
  const sealed = readOptionSelected(preferred.optionSelected);
  let roomTypeId: string | undefined = (preferred.searchCriteria as any)?.roomTypeId;
  if (!roomTypeId || typeof roomTypeId !== "string") {
    const anyRoomId = firstRoomId(sealed);
    if (anyRoomId) {
      const selectedRoom = await prisma.room.findUnique({ where: { id: anyRoomId }, select: { roomTypeId: true } });
      roomTypeId = selectedRoom?.roomTypeId;
    }
  }
  enforceRoomTypeResolvedForS2Quotation({ roomTypeId });

  // Room count = number of distinct rooms in the seal. For per-night seals this is the total
  // distinct rooms across all nights, which matches the operator's intent (a room-change
  // mid-stay is still one committed room-night per room per night — the total room-nights =
  // distinctRooms × nights).
  const roomCount = Math.max(1, sealed.distinctRoomIds.length || (entry.numberOfRooms ?? 1));
  // A group ("Group / MICE") prices through the per-room table like any booking (2026-09-18) —
  // the table is where its meals, children, extra beds and negotiated rates are. It used to be
  // sent down the flat group path, which priced the rooms alone: a group of seven on breakfast
  // was quoted with no breakfast, no child rate and no service charge or GST. What that path
  // added is carried here: the volume band for a large group, and the FOC entitlement check.
  const isGroup = entry.useType === "GROUP";
  const groupSize = isGroup ? roomCount : undefined;

  const tier = entry.guestProfile?.clientTier;
  const isDeficientGuestTier = tier === "CAUTION" || tier === "RESTRICTED";
  const stay = entry.checkInDate && entry.checkOutDate ? { checkIn: entry.checkInDate, checkOut: entry.checkOutDate } : undefined;

  // Discount is resolved BEFORE pricing so it actually reduces the resolved rate (fixed
  // 2026-07-28 — previously the requested discount was recorded on commercialTerms but never
  // passed to the pricing engine on the create path, so a quote created with a discount was
  // priced at full rate; only the separate applyDiscount endpoint re-priced, and it did so
  // with a different, room-type-blind rate resolution).
  const requested = input.requestedDiscount ?? null;
  /**
   * Where the discount lands depends on which pricing model runs.
   *
   * COMPOSITION model (what the desk uses): the discount is a deduction off the GRAND TOTAL —
   * meals and extra beds included — taken after the rooms are costed (operator ruling
   * 2026-08-04; see `applyBookingDiscountToTotals`). The rate resolution must therefore NOT
   * pre-apply it, or it would come off twice. This is also the only model that can accept a
   * flat amount, since an amount means nothing until there is a total to measure it against.
   *
   * LEGACY FLAT model (no compositions — API compat for the production frontend and direct API
   * callers): unchanged. The percent is still folded into the resolved room rate before pricing.
   */
  const usingCompositions = Array.isArray(input.roomCompositions) && input.roomCompositions.length > 0;
  // The DTO rejects both-at-once at the route; repeat it here so a direct service caller cannot
  // slip past with two conflicting figures and have one silently ignored.
  if (requested?.discountPercent != null && requested?.discountAmount != null) {
    throw new ValidationError("Give the discount either as a percentage or as an amount, not both");
  }
  if (requested?.discountAmount != null && !usingCompositions) {
    throw new ValidationError("A discount in Nu is taken off the table's rooms — fill in who sleeps where first, or give the discount as a percentage");
  }
  if (requested?.discountPercent != null) {
    await validateDiscountRequestAgainstAuthorityBands(prisma, {
      discountPercent: requested.discountPercent,
      discountBasis: requested.discountBasis,
    });
  }
  // Actor ceiling only applies when the caller identified an actor level (applyDiscount /
  // supersede-with-discount). The plain create path records the request and defers approval
  // to `approveDiscount`, so it passes no cap.
  let actorMaxDiscountPercent: number | undefined;
  if (requested && input.actorLevel) {
    const ceilings = await resolveActorDiscountCeilings(prisma);
    actorMaxDiscountPercent =
      input.actorLevel === "L1" ? ceilings.l1MaxPercent : input.actorLevel === "L2" ? ceilings.l2MaxPercent : ceilings.l3MaxPercent;
  }

  const pricing = await resolveRatePlanPricingForS2Quotation(prisma, {
    isDeficientGuestTier,
    roomTypeId,
    stay,
    groupSize,
    discountPercentOffRequested: usingCompositions ? undefined : requested?.discountPercent,
    actorMaxDiscountPercent,
  });
  if (requested && !pricing.discountWithinAuthorityBounds) {
    throw await discountAboveBandError(prisma, input.actorLevel, requested.discountPercent ?? null);
  }

  // Phase C — if the inquiry is linked to a travel agent or corporate account with an active
  // rate card, override the standard pricing with the negotiated room rate (including per-room-type
  // override if present). Standard pricing stays as a reference inside commercialTerms.standardPricing
  // so the operator can see what the hotel's rate plan would have charged.
  const mealPlan = input.mealPlan ?? null;
  const extraBedCount = Math.max(0, Math.trunc(input.extraBedCount ?? 0));
  const agentRate = entry.inquiryId
    ? await resolveAgentRateForEntryQuotation(prisma, {
        inquiryId: entry.inquiryId,
        roomTypeId: roomTypeId!,
        mealPlan,
        ratePackageByRoomType: entry.ratePackageByRoomType,
      })
    : null;
  /**
   * Which package priced each room type (2026-11-13) — kept on the quotation, so the desk can say a
   * type's package changed since it was quoted, and the record says what each room was priced on.
   */
  const ratePackagesByType: Record<string, { ratePackageId: string; packageName: string }> = {};
  /** And each room priced on a package of its own, by room (2026-11-13). */
  let ratePackagesByRoom: Record<string, { ratePackageId: string; packageName: string }> | null = null;
  /**
   * Rooms whose typed rate is under their type's floor (2026-11-24). The floor is the standard
   * plan's MSR; a party's package (booking-wide, a type's or a room's own) is negotiated and has
   * none — the pipeline's own exemption. A complimentary room is the FOC's call, not this.
   */
  let belowFloorRooms: BelowFloorRoom[] = [];
  if (agentRate && roomTypeId) ratePackagesByType[roomTypeId] = { ratePackageId: agentRate.ratePackageId, packageName: agentRate.packageName };
  // effectiveRate stays the ROOM rate — MSR, discount and S4 freeze semantics depend on it.
  const effectiveRate = agentRate ? agentRate.roomRate : pricing.effectiveRate;
  const resolvedNightlyRate = agentRate ? agentRate.roomRate : pricing.resolvedNightlyRate;
  const currency = agentRate ? agentRate.currency : pricing.currency;
  const resolutionPath = agentRate ? `${pricing.resolutionPath ?? ""} → AGENT_RATE_PACKAGE` : pricing.resolutionPath;

  // Meal + extra-bed pricing (Phase-D, Track A). Only priced when the booking is linked to an
  // agent/corporate rate card (agentRate present). Extra beds are a manual per-night surcharge.
  // For non-contracted bookings these stay label-only.
  //
  // Meals are priced by `computeGroupMealCharge` — the age-band child policy from
  // `registry.child.*` (young child free / child 70% / adult 100% by default, admin-editable).
  // It previously used the rate card's `cnbPercent`, which is the child-NO-BED *room* discount,
  // not a meal rate: docs/Legphel-Child-Policy.md §4 states the child meal rate "applies to the
  // per-person meal component of the plan or package, not the room". That mismatch billed
  // 6–10-year-olds free on any contract with cnbPercent = 0. `cnbPercent` belongs to the
  // separate-bed charge (getSeparateBedCharge), which is still awaiting a confirmed rate.
  //
  // nights: 1 — this figure feeds `perNightTotal`; the stay multiplication happens downstream.
  const childPolicyBundle = await loadChildPolicyBundle(prisma);
  const mealPricing =
    agentRate && mealPlan && agentRate.mealPlanRate != null
      ? computeGroupMealCharge(
          {
            adultCount: entry.adultCount ?? entry.guestCount ?? 0,
            childAges: entry.childAges ?? [],
            adultMealRate: agentRate.mealPlanRate,
            nights: 1,
          },
          childPolicyBundle,
        )
      : null;
  const extraBedRate = agentRate?.addOns.extraBed ?? null;

  const extraBedTotal = extraBedRate != null && extraBedCount > 0 ? extraBedRate * extraBedCount : 0;
  const mealTotal = mealPricing?.total ?? 0;
  // Per-night total the guest is quoted = room + meal component + extra beds.
  const perNightTotal = effectiveRate + mealTotal + extraBedTotal;

  let msrWaiver: MsrGmWaiverRecord | null = await resolveBelowMsrGmWaiverForS2(prisma, {
    // Agent rates are negotiated and not subject to MSR — only flag below-MSR when standard pricing applies.
    belowMsr: agentRate ? false : pricing.belowMsr,
    actorId,
    waiver: input.belowMsrGmWaiver ?? null,
    actorLevel: input.actorLevel,
  });

  const last = await prisma.quotation.findFirst({ where: { entryId, segmentId }, orderBy: { versionNumber: "desc" } });
  const nextVersion = (last?.versionNumber ?? 0) + 1;
  const now = new Date();

  // Per-guest meal breakdown. Uses the base adult meal rate available on the agent rate
  // card (or falls back to derived pricing) and applies child-policy multipliers so young
  // children eat free, kids at reduced rate, adults full. Advisory today — attached to
  // commercialTerms as a `perGuestMealBreakdown` block for reporting / audit. Pricing engines
  // that want to swap the total with this per-guest sum can call the helper directly.
  let perGuestMealBreakdown: unknown = undefined;
  const adultMealRate = agentRate?.addOns?.breakfast ?? null; // conservative default meal-per-person
  if (typeof adultMealRate === "number" && adultMealRate > 0 && (entry.adultCount ?? 0) + (entry.childAges ?? []).length > 0) {
    const nightsForMeals =
      stay && stay.checkIn && stay.checkOut
        ? Math.max(1, Math.round((stay.checkOut.getTime() - stay.checkIn.getTime()) / 86_400_000))
        : 1;
    const breakdown = computeGroupMealCharge(
      {
        adultCount: entry.adultCount ?? 0,
        childAges: entry.childAges ?? [],
        adultMealRate,
        nights: nightsForMeals,
      },
      childPolicyBundle,
    );
    perGuestMealBreakdown = {
      adultMealRate,
      nights: nightsForMeals,
      totalMealCharge: breakdown.total,
      perGuest: breakdown.perGuest,
      source: "registry.child.mealPricing",
    };
  }

  // Nights for pricing math. Fall back to 1 when dates aren't fixed yet so the multiplication
  // still produces a sensible value in draft-quote scenarios.
  const nightsForPricing =
    stay && stay.checkIn && stay.checkOut
      ? Math.max(1, Math.round((stay.checkOut.getTime() - stay.checkIn.getTime()) / 86_400_000))
      : 1;

  // Multi-room pricing block. Semantics:
  //   - `effectiveRate` and `resolvedNightlyRate` = PER-ROOM per-night rate (unchanged semantic)
  //   - `pricingBreakdown` = explicit total that reflects roomCount × nights so downstream
  //     services (S3 advance-payment threshold, S4 confirmation, S9 reconciliation) can
  //     multiply correctly without every consumer re-deriving room count on its own.
  // Decimal-safe: subTotal is a rounded Decimal converted to number at the boundary. Prevents
  // float drift when effectiveRate × nights × roomCount later flows into totalAmount / S3 gate.
  const subTotalDec = round2(mulMoney(mulMoney(effectiveRate, nightsForPricing), roomCount));
  const pricingBreakdown = {
    nightlyRate: effectiveRate,
    nights: nightsForPricing,
    roomCount,
    subTotal: Number(subTotalDec.toFixed(2)),
  };

  // ─── Per-room composition path (Phase B, 2026-07-27) ─────────────────────────
  // When compositions are provided, replace the flat-total pricing with per-room iteration.
  // Rate defaults come from the agent rate card (when linked) or the resolved rate plan;
  // per-room negotiated overrides on each composition take precedence over these defaults.
  // Backward-compat: when `roomCompositions` is empty/undefined, the flat model above is
  // authoritative and nothing here runs.
  let compositionTotals: ReturnType<typeof computeQuotationCompositionTotals> | null = null;
  // Undiscounted reference run — populated only when a discount actually moved the room rate,
  // so the document can print ORIGINAL prices with an explicit deduction (2026-08-02).
  let compositionTotalsPreDiscount: ReturnType<typeof computeQuotationCompositionTotals> | null = null;
  /** The booking discount as applied, once there was a net value to take it off. */
  let compositionDiscount: {
    requestedPercent: number | null;
    requestedAmount: number | null;
    amountOffTotal: number;
    effectivePercent: number;
    netReduction: number;
    appliesTo: "NET";
    basis: string;
  } | null = null;
  /** Rooms whose mandatory extra bed was added automatically (3+ adults, none supplied). */
  let extraBedsAutoAdded: { roomId: string; roomNumber: string | null; extraBedsAdded: number }[] | null = null;
  if (Array.isArray(input.roomCompositions) && input.roomCompositions.length > 0) {
    // Fetch charge rates + hydrate room numbers for the perRoom breakdown.
    const { serviceChargeRate, gstRate } = await resolveChargeRates(prisma);
    const roomIds = input.roomCompositions.map((c) => c.roomId);
    const roomRows = await prisma.room.findMany({
      where: { id: { in: roomIds } },
      select: { id: true, roomNumber: true, roomTypeId: true, roomType: { select: { maxExtraBeds: true } } },
    });
    const numberByRoomId = new Map(roomRows.map((r) => [r.id, r.roomNumber]));
    const maxExtraBedsByRoomId = new Map(roomRows.map((r) => [r.id, r.roomType?.maxExtraBeds ?? null]));

    // Auto-add the mandatory extra bed (2026-08-12, operator ruling — add it instead of
    // refusing the quotation): a non-FOC room with 3+ adults and no extra bed gets one. The
    // corrected list REPLACES input.roomCompositions so validation (p78 below now passes —
    // it stays as belt-and-braces), pricing and the stored commercialTerms all see the same
    // counts, and a supersede carries the bed forward. The correction is recorded on
    // `commercialTerms.extraBedsAutoAdded` so the desk and the document trail can say so.
    // An apartment's rooms take no extra bed (2026-11-25): it is let for its guests, up to its own
    // most, and priced by its rent; a bed typed on one is dropped rather than charged at nothing.
    const apartmentRent = await rentForBookingRooms(prisma, entry, roomIds, rentRatesOf(input.roomCompositions));
    if (apartmentRent.size) {
      input.roomCompositions = input.roomCompositions.map((c) => (apartmentRent.has(c.roomId) ? { ...c, extraBedCount: 0 } : c));
      enforceApartmentRows(input.roomCompositions, apartmentRent);
    }
    const bedNorm = autoAddRequiredExtraBeds(input.roomCompositions, {
      maxExtraBedsForRoom: (c) => (apartmentRent.has(c.roomId) ? 0 : maxExtraBedsByRoomId.get(c.roomId)),
    });
    input.roomCompositions = bedNorm.compositions;
    if (bedNorm.autoAddedIndexes.length > 0) {
      extraBedsAutoAdded = bedNorm.autoAddedIndexes.map((i) => ({
        roomId: bedNorm.compositions[i].roomId,
        roomNumber: numberByRoomId.get(bedNorm.compositions[i].roomId) ?? null,
        extraBedsAdded: 1,
      }));
    }

    // Default meal / extra-bed / meal-plan rates.
    //
    // A booking with NO negotiated package (walk-in, direct, OTA) resolves its add-ons from the
    // hotel's own HouseTariff instead of falling straight to 0. That zero was silently giving
    // away every extra bed and every meal on non-agent bookings — the room priced from the rate
    // plan, and everything on top priced at nothing.
    //
    // Agent / corporate packages deliberately do NOT fall back to the house tariff: a blank
    // field on a negotiated package means "we agreed nothing", and the operator's decision is
    // that it stays free rather than quietly acquiring the rack price. So the house tariff is
    // loaded ONLY when there is no package at all, and the two sources never mix on one booking.
    const houseTariff = agentRate ? null : await resolveActiveHouseTariff(prisma);
    const addOns = agentRate?.addOns ?? null;
    const defaultBreakfast = toDecimal(addOns?.breakfast ?? houseTariff?.breakfastRate ?? 0);
    const defaultLunch = toDecimal(addOns?.lunch ?? houseTariff?.lunchRate ?? 0);
    const defaultDinner = toDecimal(addOns?.dinner ?? houseTariff?.dinnerRate ?? 0);
    const defaultExtraBed = toDecimal(addOns?.extraBed ?? houseTariff?.extraBedRate ?? 0);

    // Meal-PLAN rates. A guest on a plan is charged the plan rate instead of the individual
    // meals it covers; null means unpriced, and computeRoomComposition then falls back to
    // summing that plan's a-la-carte meals — identical to the previous behaviour.
    const planRates = agentRate?.mealPlanRates ?? null;
    const pickPlan = (agentValue: number | null | undefined, houseValue: Prisma.Decimal | null | undefined) => {
      if (agentValue != null) return new Prisma.Decimal(agentValue);
      if (!agentRate && houseValue != null) return houseValue;
      return null;
    };
    const defaultCp = pickPlan(planRates?.cp, houseTariff?.cpRate);
    const defaultMapLunch = pickPlan(planRates?.mapLunch, houseTariff?.mapLunchRate);
    const defaultMapDinner = pickPlan(planRates?.mapDinner, houseTariff?.mapDinnerRate);
    const defaultAp = pickPlan(planRates?.ap, houseTariff?.apRate);
    // Cost the composition from the EFFECTIVE (post-discount) rate, not the resolved base.
    // Fixed 2026-07-28: this previously read `resolvedNightlyRate`, which is the rate BEFORE
    // any discount is applied — so on a composition-priced quote the discount reached
    // `effectiveRate` in commercialTerms but never reached the rooms, and the total came out
    // identical to the undiscounted one (observed on ENT-20260728-0013: effectiveRate 1530,
    // roomRate 1700, total unchanged at 1963.50 across three rounds).
    // `effectiveRate` equals `resolvedNightlyRate` when no discount is in play, so this is a
    // no-op for undiscounted quotes.
    const defaultRoomRate = toDecimal(effectiveRate ?? resolvedNightlyRate ?? 0);
    const defaultRoomRatePreDiscount = toDecimal(resolvedNightlyRate ?? 0);

    /**
     * Rates PER ROOM TYPE (fixed 2026-08-04).
     *
     * Every room used to be costed at `defaultRoomRate` — one rate resolved from whichever room
     * sorted first in the seal (`roomTypeId` above). On a booking mixing types that charged a
     * Suite at the Standard rate, or a Standard at the Executive rate, decided by nothing more
     * than seal order: observed on QUO-20260803-0002, where an Executive (3,000) and four
     * Standards (1,800) were all billed at 2,100 because a Deluxe happened to be first.
     *
     * Each distinct type is now resolved on its own terms — its agent/corporate card if one
     * covers it (including the per-room-type override), else its own rate plan — and each room
     * is costed at its own type's rate. The booking-level `effectiveRate` / `resolvedNightlyRate`
     * are left alone: they are the headline rate for the preferred type and carry MSR, the S4
     * freeze and the legacy flat path, none of which are per room.
     *
     * A type whose rate cannot be resolved (no eligible plan) falls back to the booking rate
     * rather than throwing — resolving a second type must not fail a quote that used to succeed.
     */
    type TypeRates = {
      room: Prisma.Decimal;
      roomPreDiscount: Prisma.Decimal;
      extraBed: Prisma.Decimal;
      breakfast: Prisma.Decimal;
      lunch: Prisma.Decimal;
      dinner: Prisma.Decimal;
      /**
       * The meal-PLAN rates (2026-11-13): a room type on its own package takes that package's
       * plans, as it takes its meals and extra bed. With one package on the booking they are the
       * booking's, the same as before.
       */
      cp: Prisma.Decimal | null;
      mapLunch: Prisma.Decimal | null;
      mapDinner: Prisma.Decimal | null;
      ap: Prisma.Decimal | null;
    };
    const bookingTypeRates: TypeRates = {
      room: defaultRoomRate,
      roomPreDiscount: defaultRoomRatePreDiscount,
      extraBed: defaultExtraBed,
      breakfast: defaultBreakfast,
      lunch: defaultLunch,
      dinner: defaultDinner,
      cp: defaultCp,
      mapLunch: defaultMapLunch,
      mapDinner: defaultMapDinner,
      ap: defaultAp,
    };
    const planOf = (v: number | null | undefined) => (v != null ? new Prisma.Decimal(v) : null);
    const ratesByType = new Map<string, TypeRates>();
    /** Each type's floor: the standard plan's MSR, none on a party's package. */
    const msrByType = new Map<string, number | null>();
    for (const tid of new Set(roomRows.map((r) => r.roomTypeId).filter((t): t is string => !!t))) {
      // The preferred type is already resolved above — reuse it rather than querying twice.
      if (tid === roomTypeId) {
        ratesByType.set(tid, bookingTypeRates);
        msrByType.set(tid, agentRate ? null : (pricing.msrValue ?? null));
        continue;
      }
      msrByType.set(tid, null);
      try {
        const typeAgentRate = entry.inquiryId
          ? await resolveAgentRateForEntryQuotation(prisma, {
              inquiryId: entry.inquiryId,
              roomTypeId: tid,
              mealPlan,
              ratePackageByRoomType: entry.ratePackageByRoomType,
            })
          : null;
        if (typeAgentRate) {
          // Card rates are negotiated, so no discount is folded in — the same rule the
          // booking-level resolution applies (`effectiveRate = agentRate.roomRate`).
          const r = toDecimal(typeAgentRate.roomRate);
          ratesByType.set(tid, {
            room: r,
            roomPreDiscount: r,
            extraBed: toDecimal(typeAgentRate.addOns?.extraBed ?? 0),
            breakfast: toDecimal(typeAgentRate.addOns?.breakfast ?? 0),
            lunch: toDecimal(typeAgentRate.addOns?.lunch ?? 0),
            dinner: toDecimal(typeAgentRate.addOns?.dinner ?? 0),
            // Its own package's plans: a blank plan is summed from that package's meals.
            cp: planOf(typeAgentRate.mealPlanRates?.cp),
            mapLunch: planOf(typeAgentRate.mealPlanRates?.mapLunch),
            mapDinner: planOf(typeAgentRate.mealPlanRates?.mapDinner),
            ap: planOf(typeAgentRate.mealPlanRates?.ap),
          });
          ratePackagesByType[tid] = { ratePackageId: typeAgentRate.ratePackageId, packageName: typeAgentRate.packageName };
          continue;
        }
        // No discount here: under the composition model it comes off the net value once the
        // rooms are costed, so folding it into the rate as well would take it twice.
        const typePricing = await resolveRatePlanPricingForS2Quotation(prisma, {
          isDeficientGuestTier,
          roomTypeId: tid,
          stay,
          groupSize,
        });
        msrByType.set(tid, typePricing.msrValue ?? null);
        ratesByType.set(tid, {
          room: toDecimal(typePricing.effectiveRate ?? typePricing.resolvedNightlyRate ?? 0),
          roomPreDiscount: toDecimal(typePricing.resolvedNightlyRate ?? 0),
          // Only the ROOM rate is per type. An extra bed and a meal are priced by the party's
          // package or, with no party, by the house tariff — booking-wide either way — so this
          // branch carries the booking's own add-on rates rather than zeroing them.
          //
          // They WERE zeroed here (2026-08-04, when each type started resolving its own room
          // rate), which meant that on a booking whose rooms are not all of the preferred type,
          // every other room's extra bed was free and its à-la-carte meals priced at nothing.
          // Plan-priced meals escaped it — the plan rate is booking-wide — but the per-meal
          // rates are what the quotation prints its meal rows from, so five of six rooms also
          // printed no meal row (2026-10-06, operator: "why does the first row show differently
          // in the qty column").
          extraBed: bookingTypeRates.extraBed,
          breakfast: bookingTypeRates.breakfast,
          lunch: bookingTypeRates.lunch,
          dinner: bookingTypeRates.dinner,
          cp: bookingTypeRates.cp,
          mapLunch: bookingTypeRates.mapLunch,
          mapDinner: bookingTypeRates.mapDinner,
          ap: bookingTypeRates.ap,
        });
      } catch (e) {
        if (e instanceof PolicyGateBlockedError) throw e;
        ratesByType.set(tid, bookingTypeRates);
      }
    }
    /**
     * A room on a package of its own (2026-11-13, operator: two rooms of one type on different
     * packages): priced on that package's rates for its type — room, extra bed, meals and meal
     * plans — exactly as a type put on that package is. The package must be one the booking chose.
     */
    const ratesByRoomPackage = new Map<string, TypeRates>();
    const roomPackagesUsed: Record<string, { ratePackageId: string; packageName: string }> = {};
    const roomOwnPackages = input.roomCompositions.filter((c) => c.ratePackageId);
    if (roomOwnPackages.length) {
      const inq = entry.inquiryId
        ? await prisma.inquiry.findUnique({ where: { id: entry.inquiryId }, select: { ratePackageId: true, ratePackageIds: true } })
        : null;
      const chosen = inq?.ratePackageIds?.length ? inq.ratePackageIds : inq?.ratePackageId ? [inq.ratePackageId] : [];
      const baseMap =
        entry.ratePackageByRoomType && typeof entry.ratePackageByRoomType === "object" && !Array.isArray(entry.ratePackageByRoomType)
          ? (entry.ratePackageByRoomType as Record<string, unknown>)
          : {};
      for (const c of roomOwnPackages) {
        const pkgId = String(c.ratePackageId);
        const no = numberByRoomId.get(c.roomId) ?? "this room";
        if (!chosen.includes(pkgId)) {
          throw new ValidationError(
            `Room ${no} is put on a package this booking does not have — choose that package with the caller first, or take the room back to its type's package.`,
          );
        }
        const tid = roomRows.find((r) => r.id === c.roomId)?.roomTypeId;
        if (!tid || !entry.inquiryId) continue;
        const key = `${tid}|${pkgId}`;
        if (!ratesByRoomPackage.has(key)) {
          const own = await resolveAgentRateForEntryQuotation(prisma, {
            inquiryId: entry.inquiryId,
            roomTypeId: tid,
            mealPlan,
            ratePackageByRoomType: { ...baseMap, [tid]: pkgId },
          });
          if (!own || own.ratePackageId !== pkgId) {
            throw new ValidationError(`Room ${no}'s package could not be read — choose it again, or take the room back to its type's package.`);
          }
          const r = toDecimal(own.roomRate);
          ratesByRoomPackage.set(key, {
            room: r,
            roomPreDiscount: r,
            extraBed: toDecimal(own.addOns?.extraBed ?? 0),
            breakfast: toDecimal(own.addOns?.breakfast ?? 0),
            lunch: toDecimal(own.addOns?.lunch ?? 0),
            dinner: toDecimal(own.addOns?.dinner ?? 0),
            cp: planOf(own.mealPlanRates?.cp),
            mapLunch: planOf(own.mealPlanRates?.mapLunch),
            mapDinner: planOf(own.mealPlanRates?.mapDinner),
            ap: planOf(own.mealPlanRates?.ap),
          });
        }
        const name = (await prisma.ratePackage.findUnique({ where: { id: pkgId }, select: { name: true } }))?.name ?? pkgId;
        roomPackagesUsed[c.roomId] = { ratePackageId: pkgId, packageName: name };
      }
    }
    const roomPackageOf = new Map(input.roomCompositions.map((c) => [c.roomId, c.ratePackageId ?? null]));
    const ratesForRoom = (roomId: string): TypeRates => {
      const tid = roomRows.find((r) => r.id === roomId)?.roomTypeId;
      const own = roomPackageOf.get(roomId);
      if (tid && own) {
        const r = ratesByRoomPackage.get(`${tid}|${own}`);
        if (r) return r;
      }
      return (tid ? ratesByType.get(tid) : undefined) ?? bookingTypeRates;
    };
    if (Object.keys(roomPackagesUsed).length) ratePackagesByRoom = roomPackagesUsed;

    // A rate typed under the room type's floor (2026-11-24) — the server's own check; it had been
    // the desk's alone. A room on a package of its own, or complimentary, has no floor here.
    belowFloorRooms = input.roomCompositions.flatMap((c): BelowFloorRoom[] => {
      if (c.negotiatedRoomRate == null || c.ratePackageId || c.isFoc === true) return [];
      const tid = roomRows.find((r) => r.id === c.roomId)?.roomTypeId;
      const floor = tid ? msrByType.get(tid) : null;
      if (!tid || floor == null || !(floor > 0)) return [];
      if (!toDecimal(c.negotiatedRoomRate).lt(toDecimal(floor))) return [];
      return [{ roomId: c.roomId, roomNumber: numberByRoomId.get(c.roomId) ?? c.roomId, roomTypeId: tid, rate: Number(c.negotiatedRoomRate), floor: Number(floor) }];
    });

    /**
     * Nights PER ROOM (fixed 2026-08-12).
     *
     * A per-night seal claims each room only on ITS nights — room 502 for four nights, 307 for
     * the first three, 304 for the last. Every room used to be costed at the booking-wide
     * `nightsForPricing`, so a room covering 3 of 4 nights priced ×4 — overcharging every
     * partial-availability booking, and double-charging the mid-stay room-change split (old
     * room's slept nights + new room's remaining nights would BOTH price the whole stay).
     * Whole-stay and single-room seals have no per-night breakdown, so the map stays empty and
     * every room keeps the booking-wide figure — nothing moves for uniform bookings.
     */
    const perRoomNightCounts = new Map<string, number>();
    /** And WHICH nights (2026-10-22) — a room's per-night meals and beds are placed on these. */
    const perRoomNightDates = new Map<string, string[]>();
    if (sealed.perNight) {
      for (const night of sealed.perNight) {
        for (const rid of night.roomIds) {
          perRoomNightCounts.set(rid, (perRoomNightCounts.get(rid) ?? 0) + 1);
          perRoomNightDates.set(rid, [...(perRoomNightDates.get(rid) ?? []), String(night.date).slice(0, 10)]);
        }
      }
    }

    // Validate each room's composition BEFORE pricing so we reject early with a friendly
    // error (rather than persisting bad data). Both policies are no-ops when key fields
    // are null so partially-filled draft submissions can still succeed.
    enforceRoomCompositionsPriceable(input.roomCompositions, {
      numberByRoomId,
      stayCheckIn: stay?.checkIn ?? null,
      stayCheckOut: stay?.checkOut ?? null,
      nights: nightsForPricing,
      nightDatesByRoom: perRoomNightDates,
      apartmentRoomIds: new Set(apartmentRent.keys()),
    });

    // An apartment let monthly or weekly is priced by its rent, not by the night (2026-11-25); the rent
    // is the server's, from the booking's dates, plan and apartments — never from the desk.
    // A discount comes off an apartment's rent as off any room's net (2026-11-27), period by period.
    const rentByRoom = apartmentRent;
    const rooms = input.roomCompositions.map((c) => {
      const compositionInput: RoomCompositionInput = {
        rent: rentByRoom.get(c.roomId) ?? null,
        nightMealOverrides: (c.nightMealOverrides ?? []).map((o) => ({ ...o, date: new Date(o.date) })),
        nightDates: perRoomNightDates.get(c.roomId) ?? null,
        occupantCount: c.occupantCount,
        adultCount: c.adultCount,
        cnb6To10Count: c.cnb6To10Count,
        cnbUnder6Count: c.cnbUnder6Count,
        extraBedCount: c.extraBedCount,
        mealPlanCpCount: c.mealPlanCpCount,
        mealPlanMaplCount: c.mealPlanMaplCount,
        mealPlanMapdCount: c.mealPlanMapdCount,
        mealPlanApCount: c.mealPlanApCount,
        mealPlanOthersCount: c.mealPlanOthersCount,
        othersBreakfastPax: c.othersBreakfastPax,
        othersLunchPax: c.othersLunchPax,
        othersDinnerPax: c.othersDinnerPax,
        negotiatedRoomRate: c.negotiatedRoomRate != null ? new Prisma.Decimal(c.negotiatedRoomRate) : null,
        negotiatedExtraBedRate: c.negotiatedExtraBedRate != null ? new Prisma.Decimal(c.negotiatedExtraBedRate) : null,
        negotiatedBreakfastRate: c.negotiatedBreakfastRate != null ? new Prisma.Decimal(c.negotiatedBreakfastRate) : null,
        negotiatedLunchRate: c.negotiatedLunchRate != null ? new Prisma.Decimal(c.negotiatedLunchRate) : null,
        negotiatedDinnerRate: c.negotiatedDinnerRate != null ? new Prisma.Decimal(c.negotiatedDinnerRate) : null,
        serviceChargeApplies: c.serviceChargeApplies,
        gstApplies: c.gstApplies,
        isFoc: c.isFoc,
        // Per-room date range: use explicit if supplied, else stay-wide dates.
        startDate: c.startDate ? new Date(c.startDate) : stay?.checkIn ?? null,
        endDate: c.endDate ? new Date(c.endDate) : stay?.checkOut ?? null,
      };
      const tr = ratesForRoom(c.roomId);
      const ctx: RoomCompositionRateContext = {
        defaultRoomRate: tr.room,
        defaultExtraBedRate: tr.extraBed,
        defaultBreakfastRate: tr.breakfast,
        defaultLunchRate: tr.lunch,
        defaultDinnerRate: tr.dinner,
        defaultCpRate: tr.cp,
        defaultMapLunchRate: tr.mapLunch,
        defaultMapDinnerRate: tr.mapDinner,
        defaultApRate: tr.ap,
        serviceChargeRate,
        gstRate,
        // Age-band meal shares (under-6 free, 6–10 at 70% of the adult rate) — the composition
        // path charged every cover the full adult rate until 2026-08-04.
        childMealPricing: childPolicyBundle.mealPricing,
        // Per-room claimed nights on a per-night seal; booking-wide nights otherwise.
        nights: perRoomNightCounts.get(c.roomId) ?? nightsForPricing,
      };
      return {
        input: compositionInput,
        ctx,
        roomId: c.roomId,
        roomNumber: numberByRoomId.get(c.roomId) ?? null,
      };
    });
    compositionTotals = computeQuotationCompositionTotals(rooms);

    // Pre-discount reference run (2026-08-02): when the requested discount moved the room
    // rate, cost the SAME compositions once more from the undiscounted base. The document
    // prints these as the original prices and shows the difference as a deduction. Rooms
    // with a per-room negotiatedRoomRate ignore defaultRoomRate, so they price identically
    // in both runs — accurate: a negotiated rate is not a discounted one.
    /**
     * The booking discount, taken off the NET VALUE now that there is one (2026-11-05).
     *
     * The undiscounted run becomes `compositionTotalsPreDiscount` — the ORIGINAL prices the
     * document prints, with the deduction shown as its own line (2026-08-02 ruling). Rates are
     * not touched: they are what the operator negotiated, so a room still shows the rate that
     * was agreed and the concession appears once, at booking level, where it was given.
     */
    if (requested) {
      const applied = applyBookingDiscountToTotals(compositionTotals, rooms, {
        percent: requested.discountPercent ?? null,
        amount: requested.discountAmount ?? null,
      });
      if (applied) {
        // The ceiling is written in percent, so an amount is measured as its share of the net value
        // before being checked — otherwise a flat figure would slip past the L1/L2/L3 bands.
        const effectivePct = Number(round2(applied.effectivePercent));
        if (requested.discountAmount != null) {
          await validateDiscountRequestAgainstAuthorityBands(prisma, {
            discountPercent: effectivePct,
            discountBasis: requested.discountBasis,
          });
        }
        if (actorMaxDiscountPercent != null && effectivePct > actorMaxDiscountPercent) {
          throw await discountAboveBandError(prisma, input.actorLevel, effectivePct);
        }
        compositionTotalsPreDiscount = compositionTotals;
        compositionTotals = applied.totals;
        compositionDiscount = {
          requestedPercent: requested.discountPercent ?? null,
          requestedAmount: requested.discountAmount ?? null,
          amountOffTotal: Number(round2(applied.amountOffTotal)),
          effectivePercent: effectivePct,
          netReduction: Number(round2(applied.netReduction)),
          // From 2026-11-05: off the net, tax on what is left. A quotation without this was priced
          // with a flat amount off the total, and its stored figures stand as they were.
          appliesTo: "NET",
          basis: requested.discountBasis,
        };
      }
    }
  }

  // ── Discount authority is settled at GENERATION (2026-08-07, operator ruling) ─────────────
  // "Approving after the quotation is generated doesn't make sense": when the caller
  // identified the acting user (the HTTP create/supersede routes now always inject the
  // verified session level), the discount's authority band is decided HERE — the generating
  // actor either holds the authority (the quote is born approved: stamped below, traced by
  // the create/supersede transaction) or generation is refused naming the level required.
  // The per-model ceiling checks above already ran; this last check covers the degenerate
  // paths (e.g. a discount that priced to nothing) so a stamp can never appear unchecked.
  // Bare service callers that omit actorLevel keep the legacy two-step (create unapproved →
  // `approveDiscount`) — the p23 send/S2-exit gate holds either way.
  let discountAuthority: {
    approvedBy: string;
    approvedLevel: "L1" | "L2" | "L3" | "L4";
    approvedAt: string;
    measuredPercent: number | null;
    autoAtGeneration: true;
  } | null = null;
  if (requested && input.actorLevel) {
    const measuredPercent = compositionDiscount?.effectivePercent ?? requested.discountPercent ?? null;
    if (measuredPercent != null) {
      const ceilings = await resolveActorDiscountCeilings(prisma);
      const cap =
        input.actorLevel === "L1"
          ? ceilings.l1MaxPercent
          : input.actorLevel === "L2"
            ? ceilings.l2MaxPercent
            : ceilings.l3MaxPercent;
      if (toDecimal(measuredPercent).gt(toDecimal(cap))) {
        throw await discountAboveBandError(prisma, input.actorLevel, measuredPercent);
      }
      discountAuthority = {
        approvedBy: actorId,
        approvedLevel: input.actorLevel,
        approvedAt: new Date().toISOString(),
        measuredPercent,
        autoAtGeneration: true,
      };
    }
  }

  // Rates under the floor: the GM's or an admin's call, recorded as the waiver — or carried
  // unchanged from an earlier quotation on this booking that one of them already waived (a room
  // swap by the front desk re-prices the same rates; refusing it there would strand the walk).
  if (belowFloorRooms.length > 0 && !msrWaiver) {
    // The GM's or admin's own price is their waiver; below them, a price already agreed carries.
    const carried = mayPriceBelowMsr(input.actorLevel) ? null : await carriedFloorWaiver(prisma, entryId, belowFloorRooms);
    msrWaiver = carried
      ? carried
      : await resolveBelowMsrGmWaiverForS2(prisma, {
          belowMsr: true,
          actorId,
          waiver: input.belowMsrGmWaiver ?? null,
          actorLevel: input.actorLevel,
          rooms: belowFloorRooms,
        });
  } else if (belowFloorRooms.length > 0 && msrWaiver) {
    msrWaiver = { ...msrWaiver, rooms: belowFloorRooms };
  }

  // A group's complimentary rooms are held to its FOC entitlement, as on the group path.
  const focRooms = usingCompositions ? input.roomCompositions!.filter((c) => c.isFoc === true).length : 0;
  if (isGroup && focRooms > 0) {
    await enforceFocEntitlementForS2GroupQuotation(prisma, { entryId, roomsRequested: roomCount, focRoomsRequested: focRooms });
  }

  const commercialTerms = {
    roomTypeId,
    useType: entry.useType,
    ...(isGroup ? { groupSize: roomCount, ...(focRooms > 0 ? { focRoomsRequested: focRooms } : {}) } : {}),
    ...(pricing.appliedGroupBand ? { appliedGroupBand: pricing.appliedGroupBand } : {}),
    resolvedRatePlanId: pricing.resolvedRatePlanId,
    resolvedRatePlanType: pricing.resolvedRatePlanType,
    resolvedNightlyRate,
    effectiveRate,
    msrValue: pricing.msrValue,
    belowMsr: (agentRate ? false : pricing.belowMsr) || belowFloorRooms.length > 0,
    ...(belowFloorRooms.length ? { belowFloorRooms } : {}),
    isDeterrentRateApplied: pricing.isDeterrentRateApplied,
    resolutionPath,
    currency,
    // Meal plan + extra bed (Track A). `inclusions` carries the human-readable label (works even
    // for non-contracted bookings); `mealPlanPricing` / `extraBed` / `perNightTotal` carry the
    // priced breakdown, populated only when an agent/corporate rate card supplied the rates.
    mealPlan,
    inclusions: mealPlan ? [`Meal plan: ${mealPlan}`] : [],
    ...(mealPricing
      ? {
          mealPlanPricing: {
            planRate: agentRate!.mealPlanRate,
            total: mealPricing.total,
            // Chargeable meal units = the age-band multipliers summed (2 adults + one 6–10 child
            // at 70% = 2.7). Kept for downstream consumers that read `units`.
            units: mealPricing.perGuest.reduce((sum, g) => sum + g.multiplier, 0),
            perGuest: mealPricing.perGuest,
            source: "registry.child.mealPricing",
          },
        }
      : {}),
    ...(extraBedCount > 0
      ? { extraBed: { count: extraBedCount, rate: extraBedRate, total: extraBedTotal, priced: extraBedRate != null } }
      : {}),
    roomRate: effectiveRate,
    mealTotal,
    extraBedTotal,
    perNightTotal,
    notes: input.notes?.trim() ? input.notes.trim() : undefined,
    requestedDiscount: requested ? { ...requested } : undefined,
    // The pipeline now genuinely folds the discount into the resolved rate on every path
    // (create / supersede / applyDiscount), so record what was actually applied here rather
    // than leaving it to whichever caller happened to set it — previously only applyDiscount
    // wrote this field, so a superseded round silently dropped it.
    ...(requested ? { discountAppliedPercent: requested.discountPercent } : {}),
    // The generation-time approval (2026-08-07): who held the authority when this quote was
    // generated. Its presence tells every consumer (incl. the desk) that no separate
    // "approve discount" step is pending; the matching S2.DISCOUNT.APPROVED trace is written
    // by the create/supersede transaction.
    ...(discountAuthority ? { discountAuthority } : {}),
    // Multi-room-aware pricing breakdown — always present so downstream can rely on it.
    roomCount,
    pricingBreakdown,
    ...(msrWaiver ? { msrGmWaiver: msrWaiver } : {}),
    ...(perGuestMealBreakdown ? { perGuestMealBreakdown } : {}),
    // Per-room composition track (Phase B, 2026-07-27). When populated, downstream services
    // (S4 confirmation freeze, S5 RoomAssignment hydration, S8 settlement, PDF renderers)
    // should prefer these numbers over the flat pricingBreakdown above.
    ...(input.roomCompositions && input.roomCompositions.length > 0
      ? {
          roomCompositions: input.roomCompositions,
          // Which rooms had their mandatory extra bed added automatically this round
          // (2026-08-12) — informational; the corrected count itself lives on the
          // composition rows above.
          ...(extraBedsAutoAdded ? { extraBedsAutoAdded } : {}),
          compositionTotals: compositionTotals
            ? {
                subtotal: Number(compositionTotals.subtotal.toFixed(2)),
                serviceCharge: Number(compositionTotals.serviceCharge.toFixed(2)),
                gst: Number(compositionTotals.gst.toFixed(2)),
                total: Number(compositionTotals.total.toFixed(2)),
                perRoom: compositionTotals.perRoom.map((r) => ({
                  roomId: r.roomId,
                  roomNumber: r.roomNumber,
                  nights: r.nights,
                  effectiveBreakfastPax: r.effectiveBreakfastPax,
                  effectiveLunchPax: r.effectiveLunchPax,
                  effectiveDinnerPax: r.effectiveDinnerPax,
                  roomRate: Number(r.roomRate.toFixed(2)),
                  extraBedRate: Number(r.extraBedRate.toFixed(2)),
                  breakfastRate: Number(r.breakfastRate.toFixed(2)),
                  lunchRate: Number(r.lunchRate.toFixed(2)),
                  dinnerRate: Number(r.dinnerRate.toFixed(2)),
                  subtotal: Number(r.subtotal.toFixed(2)),
                  // The room's net as the night audit will post it (2026-11-10): the room line
                  // and the meal-plan line, after any booking discount. The night audit reads
                  // these, so the frozen room is split exactly as it was priced.
                  accommodationNet: Number(r.accommodationNet.toFixed(2)),
                  mealsNet: Number(r.mealsNet.toFixed(2)),
                  serviceCharge: Number(r.serviceCharge.toFixed(2)),
                  gst: Number(r.gst.toFixed(2)),
                  total: Number(r.total.toFixed(2)),
                  // Meals across the stay + the night-by-night split. Only differs from
                  // `perNightMeals × nights` when the room has per-date plans; carried so the
                  // desk, the PDFs and the kitchen can show WHICH night differed and by how
                  // much, instead of just a total that doesn't reconcile to the nightly rate.
                  mealsSubtotal: Number(r.mealsSubtotal.toFixed(2)),
                  perNightMeals: Number(r.perNightMeals.toFixed(2)),
                  // Extra beds across the stay (2026-08-19) — `extraBedRate × count × nights`
                  // unless a night overrides the count (in-house setup change), in which case
                  // this is the only honest figure and `extraBedsVaryByNight` says so.
                  extraBedSubtotal: Number(r.extraBedSubtotal.toFixed(2)),
                  extraBedsVaryByNight: r.extraBedsVaryByNight,
                  perNightMealBreakdown: r.perNightMealBreakdown.map((n) => ({
                    date: n.date,
                    meals: Number(n.meals.toFixed(2)),
                    overridden: n.overridden,
                    extraBeds: n.extraBeds,
                  })),
                  // An apartment's rent, period by period (2026-11-25): what the papers print and
                  // what the night audit posts, each period as one line on its first night.
                  ...(r.rent ? { rent: r.rent } : {}),
                })),
              }
            : null,
          // Original (undiscounted) figures for the document's price display — present only
          // when a discount moved the rate. Slim shape: the document needs the per-room
          // originals and the totals, nothing else.
          ...(compositionTotalsPreDiscount
            ? {
                compositionTotalsPreDiscount: {
                  subtotal: Number(compositionTotalsPreDiscount.subtotal.toFixed(2)),
                  serviceCharge: Number(compositionTotalsPreDiscount.serviceCharge.toFixed(2)),
                  gst: Number(compositionTotalsPreDiscount.gst.toFixed(2)),
                  total: Number(compositionTotalsPreDiscount.total.toFixed(2)),
                  perRoom: compositionTotalsPreDiscount.perRoom.map((r) => ({
                    roomId: r.roomId,
                    total: Number(r.total.toFixed(2)),
                  })),
                },
              }
            : {}),
          // The booking discount as actually applied: what was asked for (percent OR flat
          // amount), the money it took off the net value and off the total, and its share of the net,
          // which is what the authority bands are written in. `netReduction` is where it was taken,
          // so tax follows it.
          ...(compositionDiscount ? { compositionDiscount } : {}),
        }
      : {}),
    // Which package priced each room type (2026-11-13), when a party's packages priced the rooms.
    ...(Object.keys(ratePackagesByType).length ? { ratePackagesByType } : {}),
    ...(ratePackagesByRoom ? { ratePackagesByRoom } : {}),
    // Phase C — agent / corporate negotiated rate, when applicable.
    ...(agentRate
      ? {
          agentRate: {
            rateCardId: agentRate.rateCardId,
            partyType: agentRate.partyType,
            partyId: agentRate.partyId,
            roomRate: agentRate.roomRate,
            roomRateSource: agentRate.roomRateSource,
            addOns: agentRate.addOns,
            cnbPercent: agentRate.cnbPercent,
            currency: agentRate.currency,
          },
          // Preserve the standard rate plan resolution as reference even when the agent rate is used.
          standardPricing: {
            resolvedRatePlanId: pricing.resolvedRatePlanId,
            effectiveRate: pricing.effectiveRate,
            msrValue: pricing.msrValue,
            belowMsr: pricing.belowMsr,
          },
        }
      : {}),
  };

  return {
    entry,
    segmentId,
    nextVersion,
    now,
    msrWaiver,
    commercialTerms,
    discountAuthority,
    compositionTotals,
    effectiveRate,
    roomCount,
    currency,
    // Legacy booking-wide add-ons. Only used when `compositionTotals` is null (the flat
    // per-night model); callers fold them into totalAmount once, not × roomCount.
    mealTotal,
    extraBedTotal,
  };
}

/**
 * The refusal for a discount above the generating actor's approval band — it says who can give it
 * (2026-09-18). Two of the three checks said only "exceeds the acting user's maximum discount
 * authority", which leaves the desk guessing whom to call.
 */
async function discountAboveBandError(
  prisma: PrismaClient,
  actorLevel: "L1" | "L2" | "L3" | "L4" | undefined,
  measuredPercent: number | null,
) {
  const ceilings = await resolveActorDiscountCeilings(prisma);
  const pct = measuredPercent != null ? ` (${Number(round2(measuredPercent))}% of the net value)` : "";
  const aboveFom = measuredPercent != null && toDecimal(measuredPercent).gt(toDecimal(ceilings.l2MaxPercent));
  const aboveGm = measuredPercent != null && toDecimal(measuredPercent).gt(toDecimal(ceilings.l3MaxPercent));
  const who =
    aboveGm || actorLevel === "L3" || actorLevel === "L4"
      ? `it is above the most anyone may give (${ceilings.l3MaxPercent}%) — make it smaller`
      : `${aboveFom ? "the GM" : "the FOM or the GM"} has to save this quote`;
  return new PolicyGateBlockedError("DISCOUNT_AUTHORITY", `This discount${pct} is more than you may give — ${who}`);
}

/**
 * When a quotation's validity ends (2026-08-06, operator ruling: it is chosen when the quote is
 * GENERATED — under the generate-vs-send rule the generated quote IS the offer, so its clock starts at
 * creation and sending does not restart it). With nothing asked it runs as long as it may. Asking for
 * more than `quoteValidityWindow` allows is refused, naming the most it can be.
 */
export async function resolveQuotationValidity(
  prisma: PrismaClient,
  entryId: string,
  ask: { validDays?: number; validHours?: number },
  now: Date,
): Promise<{ validUntil: Date }> {
  return resolveStandsUntil(prisma, entryId, ask, now, "quote");
}

/** Arm the W15 validity clock on a freshly created DRAFT — same record shape `sendQuotation`
 *  writes, so the desk's timer feed labels and counts it identically ("Quote validity"). */
async function armDraftValidityTimerTx(
  tx: Prisma.TransactionClient,
  q: { id: string; entryId: string },
  validUntil: Date,
  actorId: string,
) {
  const engine = await getTimerEngine();
  const jobId = await engine.schedule("QUOTATION_VALIDITY_W15", { quotationId: q.id }, { startAfter: validUntil });
  await tx.timerRecord.create({
    data: {
      entryId: q.entryId,
      entityType: "Quotation",
      entityId: q.id,
      timerType: "QUOTATION_VALIDITY_W15",
      timerCode: "QUOTATION_VALIDITY_W15",
      stageContext: Stage.S2,
      dueAt: validUntil,
      firesAt: validUntil,
      status: "SCHEDULED",
      createdBy: actorId,
      pgBossJobId: jobId,
      payload: { quotationId: q.id },
    },
  });
}

async function createQuotationInner(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  input: QuotationDraftInput,
) {
  const {
    segmentId,
    nextVersion,
    now,
    msrWaiver,
    commercialTerms,
    discountAuthority,
    compositionTotals,
    effectiveRate,
    roomCount,
    currency,
    mealTotal,
    extraBedTotal,
  } = await prepareQuotationDraft(prisma, entryId, actorId, input);

  // Validity starts NOW — at generation, not at send (2026-08-06 operator ruling).
  const validity = await resolveQuotationValidity(prisma, entryId, input, now);

  return prisma.$transaction(async (tx) => {
    // The booking's number, its next version (2026-11-07): a new booking takes a number, every
    // later quotation of it keeps that number as a new version.
    const num = await nextQuotationNumberTx(tx, entryId);
    const created = await tx.quotation.create({
      data: {
        // The readable number is the primary key on a first version (QUO-YYYYMMDD-NNNN) and
        // `QUO-…-vN` on a later one, so downstream FKs (QuotationLine.quotationId) stay readable.
        id: num.id,
        entryId,
        segmentId,
        versionNumber: num.versionNumber,
        referenceNumber: num.referenceNumber,
        state: QuotationState.DRAFT,
        validUntil: validity.validUntil,
        commercialTerms: commercialTerms as any,
        // totalAmount, two regimes:
        //   - Per-room compositions supplied → the composition STAY-TOTAL (tax-inclusive sum
        //     across rooms × nights) — what the guest actually pays for the whole stay.
        //   - Otherwise the legacy per-night figure: per-room rate × roomCount plus the
        //     booking-wide meal/extra-bed add-ons (added once, NOT × roomCount — they're
        //     already computed for all guests). Downstream × nights = the stay total.
        // Both Decimal-safe so 4999.99 × 3 rooms doesn't drift.
        totalAmount: compositionTotals
          ? round2(compositionTotals.total)
          : round2(sumMoney([mulMoney(effectiveRate, roomCount), mealTotal, extraBedTotal])),
        currency: input.currency?.trim() ? input.currency.trim() : currency?.trim() ? currency : "BTN",
        createdBy: actorId,
      },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "QUOTATION.CREATED",
        actorId,
        actorLevel: msrWaiver ? ActorLevel.L3 : ActorLevel.L1,
        entityType: "Quotation",
        entityId: created.id,
        operation: "CREATE",
        timestamp: now,
        stageContext: Stage.S2,
        inquiryId: null,
        entryId,
        payload: {
          quotationId: created.id,
          entryId,
          segmentId,
          versionNumber: created.versionNumber,
          validUntil: validity.validUntil.toISOString(),
          msrGmWaiver: Boolean(msrWaiver),
        },
        createdBy: actorId,
      },
    });
    // The countdown is real from this moment — W15 expires a lapsed DRAFT, and the desk's
    // timer feed shows "Quote validity" alongside the other clocks.
    await armDraftValidityTimerTx(tx, { id: created.id, entryId }, validity.validUntil, actorId);
    // The Negotiation clock follows the offer: never a lapse while the guest holds it (2026-09-29; 2026-11-05).
    await followQuoteValidityTx(tx, await getTimerEngine(), { entryId, validUntil: validity.validUntil, actorId });
    // Discount approved AT generation (2026-08-07): the generating actor held the authority
    // (checked in prepareQuotationDraft), so the approval trace lands with the creation and
    // the p23 send / S2-exit gate is satisfied from birth — no post-hoc approval step.
    if (discountAuthority) {
      await tx.traceEvent.create({
        data: {
          eventType: "S2.DISCOUNT.APPROVED",
          actorId,
          actorLevel: discountAuthority.approvedLevel,
          entityType: "Quotation",
          entityId: created.id,
          operation: "APPROVE",
          timestamp: now,
          stageContext: Stage.S2,
          entryId,
          payload: {
            quotationId: created.id,
            discountPercent: discountAuthority.measuredPercent,
            autoAtGeneration: true,
          },
          createdBy: actorId,
        },
      });
    }
    if (msrWaiver) {
      await tx.traceEvent.create({
        data: {
          eventType: "QUOTATION.MSR_GM_WAIVED",
          actorId,
          actorLevel: (msrWaiver.level as ActorLevel | undefined) ?? ActorLevel.L3,
          entityType: "Quotation",
          entityId: created.id,
          operation: "APPROVE",
          timestamp: now,
          stageContext: Stage.S2,
          inquiryId: null,
          entryId,
          payload: { quotationId: created.id, msrGmWaiver: msrWaiver as any },
          createdBy: actorId,
        },
      });
    }
    return created;
  });
}

/** SIG-S2 §6.1 — group quotation path (Policies 19, 37, 65). */
export async function createGroupQuotation(
  prisma: PrismaClient,
  entryId: string,
  actorId: string,
  input: {
    requestedDiscount?: { discountPercent?: number; discountAmount?: number; discountBasis: string } | null;
    notes?: string;
    currency?: string;
    focRoomsRequested?: number;
    belowMsrGmWaiver?: { acknowledged: true; rationale: string } | null;
  },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    include: {
      segments: { orderBy: { segmentNumber: "desc" }, take: 1 },
      availabilityConfigs: { orderBy: { createdAt: "desc" }, take: 25 },
      guestProfile: true,
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  enforceEntryAtS2ForQuotationCreation({ currentStage: entry.currentStage });
  enforceGroupRateContextForS2Quotation({ useType: entry.useType, guestCount: entry.guestCount });

  const segmentId = entry.segments[0]?.id;
  if (!segmentId) throw new ValidationError("This booking's record is incomplete — reload the page, and if it stays, tell an administrator");

  const preferredCfg = entry.availabilityConfigs.find((c) => c.sealedAt != null && c.optionSelected != null) ?? null;
  enforceSealedPreferredAvailabilityConfigurationForS2Quotation({ preferred: preferredCfg });
  const preferred = preferredCfg!;
  // Multi-room-safe: same helper as the single-party path.
  const sealed = readOptionSelected(preferred.optionSelected);
  let roomTypeId: string | undefined = (preferred.searchCriteria as any)?.roomTypeId;
  if (!roomTypeId || typeof roomTypeId !== "string") {
    const anyRoomId = firstRoomId(sealed);
    if (anyRoomId) {
      const selectedRoom = await prisma.room.findUnique({ where: { id: anyRoomId }, select: { roomTypeId: true } });
      roomTypeId = selectedRoom?.roomTypeId;
    }
  }
  enforceRoomTypeResolvedForS2Quotation({ roomTypeId });

  // For group quotations, roomsRequested was historically guestCount — but with the new
  // multi-room selection the operator can explicitly seal N rooms independent of guest
  // count. Prefer the sealed room count when >0, fall back to entry.numberOfRooms, fall
  // back to guestCount (legacy behavior).
  const roomsRequested = Math.max(
    1,
    sealed.distinctRoomIds.length > 0 ? sealed.distinctRoomIds.length : entry.numberOfRooms ?? Number(entry.guestCount ?? 1),
  );
  const focN = input.focRoomsRequested;
  if (focN != null && Number.isFinite(focN) && focN >= 1) {
    await enforceFocEntitlementForS2GroupQuotation(prisma, {
      entryId,
      roomsRequested,
      focRoomsRequested: Math.floor(focN),
    });
  }

  const tier = entry.guestProfile?.clientTier;
  const isDeficientGuestTier = tier === "CAUTION" || tier === "RESTRICTED";
  const stay = entry.checkInDate && entry.checkOutDate ? { checkIn: entry.checkInDate, checkOut: entry.checkOutDate } : undefined;
  const pricing = await resolveRatePlanPricingForS2Quotation(prisma, { groupSize: roomsRequested, isDeficientGuestTier, roomTypeId, stay });
  const msrWaiver = await resolveBelowMsrGmWaiverForS2(prisma, {
    belowMsr: pricing.belowMsr,
    actorId,
    waiver: input.belowMsrGmWaiver ?? null,
  });

  const requested = input.requestedDiscount ?? null;
  // Group quotations price flat, with no composition table — so there is no grand total for a
  // flat amount to be measured against. Percent only here.
  if (requested?.discountAmount != null) {
    throw new ValidationError("A group's discount is given as a percentage, not in Nu");
  }
  if (requested?.discountPercent != null) {
    await validateDiscountRequestAgainstAuthorityBands(prisma, {
      discountPercent: requested.discountPercent,
      discountBasis: requested.discountBasis,
    });
  }

  const last = await prisma.quotation.findFirst({ where: { entryId, segmentId }, orderBy: { versionNumber: "desc" } });
  const nextVersion = (last?.versionNumber ?? 0) + 1;

  const commercialTerms = {
    roomTypeId,
    useType: entry.useType,
    groupSize: roomsRequested,
    path: "GROUP",
    resolvedRatePlanId: pricing.resolvedRatePlanId,
    resolvedRatePlanType: pricing.resolvedRatePlanType,
    resolvedNightlyRate: pricing.resolvedNightlyRate,
    effectiveRate: pricing.effectiveRate,
    msrValue: pricing.msrValue,
    appliedGroupBand: pricing.appliedGroupBand,
    resolutionPath: pricing.resolutionPath,
    currency: pricing.currency,
    belowMsr: pricing.belowMsr,
    isDeterrentRateApplied: pricing.isDeterrentRateApplied,
    inclusions: [],
    notes: input.notes?.trim() ? input.notes.trim() : undefined,
    requestedDiscount: requested ? { ...requested } : undefined,
    focRoomsRequested: focN != null && Number.isFinite(focN) ? Math.floor(focN) : undefined,
    // Same multi-room-aware pricing breakdown as the single-party path.
    roomCount: roomsRequested,
    pricingBreakdown: (() => {
      const nights = stay && stay.checkIn && stay.checkOut
        ? Math.max(1, Math.round((stay.checkOut.getTime() - stay.checkIn.getTime()) / 86_400_000))
        : 1;
      // Decimal-safe subtotal (rate × nights × rooms).
      const subTotalDec = round2(mulMoney(mulMoney(pricing.effectiveRate, nights), roomsRequested));
      return {
        nightlyRate: pricing.effectiveRate,
        nights,
        roomCount: roomsRequested,
        subTotal: Number(subTotalDec.toFixed(2)),
      };
    })(),
    ...(msrWaiver ? { msrGmWaiver: msrWaiver } : {}),
  };

  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const num = await nextQuotationNumberTx(tx, entryId, now);
    const created = await tx.quotation.create({
      data: {
        // Readable ID as primary key — see comment in createQuotation above.
        id: num.id,
        entryId,
        segmentId,
        versionNumber: num.versionNumber,
        referenceNumber: num.referenceNumber,
        state: QuotationState.DRAFT,
        commercialTerms: commercialTerms as any,
        // Group quotations: same shape as single-party — totalAmount = per-room rate × roomCount.
        // Decimal-safe.
        totalAmount: round2(mulMoney(pricing.effectiveRate, roomsRequested)),
        currency: input.currency?.trim() ? input.currency.trim() : pricing.currency?.trim() ? pricing.currency : "BTN",
        createdBy: actorId,
      },
    });
    await tx.traceEvent.create({
      data: {
        eventType: "QUOTATION.GROUP_CREATED",
        actorId,
        actorLevel: msrWaiver ? ActorLevel.L3 : ActorLevel.L1,
        entityType: "Quotation",
        entityId: created.id,
        operation: "CREATE",
        timestamp: now,
        stageContext: Stage.S2,
        inquiryId: null,
        entryId,
        payload: { quotationId: created.id, entryId, segmentId, groupSize: roomsRequested, msrGmWaiver: Boolean(msrWaiver) },
        createdBy: actorId,
      },
    });
    if (msrWaiver) {
      await tx.traceEvent.create({
        data: {
          eventType: "QUOTATION.MSR_GM_WAIVED",
          actorId,
          actorLevel: ActorLevel.L3,
          entityType: "Quotation",
          entityId: created.id,
          operation: "APPROVE",
          timestamp: now,
          stageContext: Stage.S2,
          inquiryId: null,
          entryId,
          payload: { quotationId: created.id, msrGmWaiver: msrWaiver, path: "GROUP" },
          createdBy: actorId,
        },
      });
    }
    return created;
  });
}

/**
 * Field-level diff between two commercialTerms blobs for the supersede audit trail
 * (2026-07-28). Shallow-compares every top-level key; when `roomCompositions` differs,
 * additionally produces a per-room breakdown of exactly which fields moved (keyed by
 * roomId) so an auditor can read "room 202: mealPlanCpCount 1→2" without JSON-diffing
 * the snapshots by hand.
 */
function diffQuotationTerms(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): {
  changedFields: string[];
  changes: Record<string, { before: unknown; after: unknown }>;
  roomCompositionChanges?: Record<string, Record<string, { before: unknown; after: unknown }>>;
} {
  const b = before ?? {};
  const a = after ?? {};
  const keys = new Set([...Object.keys(b), ...Object.keys(a)]);
  const changedFields: string[] = [];
  const changes: Record<string, { before: unknown; after: unknown }> = {};
  for (const k of keys) {
    if (JSON.stringify((b as any)[k]) !== JSON.stringify((a as any)[k])) {
      changedFields.push(k);
      // Snapshots of large sub-objects (roomCompositions, compositionTotals) are still
      // included — trace payloads are JSONB and these are the fields the auditor cares about.
      changes[k] = { before: (b as any)[k] ?? null, after: (a as any)[k] ?? null };
    }
  }

  let roomCompositionChanges: Record<string, Record<string, { before: unknown; after: unknown }>> | undefined;
  if (changedFields.includes("roomCompositions")) {
    const beforeRooms = new Map(
      (Array.isArray((b as any).roomCompositions) ? (b as any).roomCompositions : []).map((r: any) => [r.roomId, r]),
    );
    const afterRooms = new Map(
      (Array.isArray((a as any).roomCompositions) ? (a as any).roomCompositions : []).map((r: any) => [r.roomId, r]),
    );
    roomCompositionChanges = {};
    for (const roomId of new Set([...beforeRooms.keys(), ...afterRooms.keys()])) {
      const br = (beforeRooms.get(roomId) ?? {}) as Record<string, unknown>;
      const ar = (afterRooms.get(roomId) ?? {}) as Record<string, unknown>;
      const fieldKeys = new Set([...Object.keys(br), ...Object.keys(ar)]);
      const roomDiff: Record<string, { before: unknown; after: unknown }> = {};
      for (const fk of fieldKeys) {
        if (fk === "roomId") continue;
        if (JSON.stringify(br[fk]) !== JSON.stringify(ar[fk])) {
          roomDiff[fk] = { before: br[fk] ?? null, after: ar[fk] ?? null };
        }
      }
      if (Object.keys(roomDiff).length > 0) roomCompositionChanges[String(roomId)] = roomDiff;
    }
  }

  return { changedFields, changes, ...(roomCompositionChanges ? { roomCompositionChanges } : {}) };
}

/**
 * Regenerate the quotation as a fresh DRAFT version (SIG-S2 renegotiation round).
 *
 * 2026-07-28 rebuild: instead of copying the prior version's commercialTerms verbatim,
 * this now re-runs the FULL pricing pipeline (`prepareQuotationDraft` — the same one
 * `createQuotation` uses) with the renegotiated inputs, so discount changes AND per-room
 * composition changes (meal plans, extra beds, negotiated rates, FOC) re-price correctly.
 *
 * Merge semantics (regenerate = prior + deltas):
 *  - `roomCompositions` omitted → prior version's compositions carry forward unchanged.
 *  - `requestedDiscount` omitted → prior's carries forward; explicit `null` clears it.
 *  - `notes` omitted → prior's notes carry forward.
 *
 * The prior version: marked SUPERSEDED, linked to the successor via `supersededById`, all
 * its timers cancelled — INCLUDING the CommunicationRecord-anchored ACKNOWLEDGEMENT_WINDOW_W22
 * from its send (previously leaked as a ghost "Awaiting guest reply" chip, same class of bug
 * fixed in acceptQuotation).
 *
 * Audit: the `S2.QUOTATION.SUPERSEDED` trace carries a field-level diff (`changedFields`,
 * per-field before/after, and per-room composition changes) so the DB records exactly what
 * was renegotiated, by whom, and when.
 *
 * The new DRAFT then goes through the normal send flow — fresh QUO-… reference number, fresh
 * PDF render, fresh email + acknowledgement window.
 */
async function supersedeQuotationWithNewDraftInner(
  prisma: PrismaClient,
  quotationId: string,
  actorId: string,
  input: {
    notes?: string;
    requestedDiscount?: { discountPercent?: number; discountAmount?: number; discountBasis: string } | null;
    /** Validity of the regenerated draft — same rules as create; omitted → default, re-anchored to now. */
    validDays?: number;
    validHours?: number;
    currency?: string;
    belowMsrGmWaiver?: { acknowledged: true; rationale: string } | null;
    roomCompositions?: RoomCompositionServiceInput[];
    /** Legacy booking-wide model. Omit to carry the prior version's forward. */
    mealPlan?: MealPlanType | null;
    extraBedCount?: number;
    /** Verified session level (route-injected) — enables generation-time discount approval. */
    actorLevel?: "L1" | "L2" | "L3" | "L4";
  },
) {
  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) throw new NotFoundError("Quotation");
  enforceQuotationSupersedeAllowedState({ state: q.state });
  // Once this segment carries a live proforma (minted at S3 setup), the quote's terms are being
  // billed — renegotiation moves to the S3→S2 re-entry, never in-place (2026-08-06 ruling).
  enforceQuotationNotLockedByProforma({
    liveProformaId: (await findLiveProformaForCurrentSegment(prisma, q.entryId))?.id ?? null,
  });

  const priorTerms = (q.commercialTerms ?? {}) as Record<string, unknown>;

  // Regenerate = prior + deltas. Carry forward what the caller didn't touch so a
  // discount-only renegotiation doesn't silently drop the per-room composition (and vice versa).
  const mergedInput: QuotationDraftInput = {
    notes: input.notes?.trim() ? input.notes.trim() : ((priorTerms.notes as string | undefined) ?? undefined),
    requestedDiscount:
      input.requestedDiscount === undefined
        ? ((priorTerms.requestedDiscount as { discountPercent: number; discountBasis: string } | undefined) ?? null)
        : input.requestedDiscount,
    currency: input.currency,
    belowMsrGmWaiver: input.belowMsrGmWaiver ?? null,
    // Legacy booking-wide model must carry forward too — otherwise regenerating a quote that
    // was priced on `mealPlan` / `extraBedCount` silently drops those charges from the total.
    mealPlan: input.mealPlan !== undefined ? input.mealPlan : ((priorTerms.mealPlan as MealPlanType | null | undefined) ?? null),
    extraBedCount:
      input.extraBedCount !== undefined
        ? input.extraBedCount
        : ((priorTerms.extraBed as { count?: number } | undefined)?.count ?? 0),
    roomCompositions:
      input.roomCompositions !== undefined
        ? input.roomCompositions
        : ((priorTerms.roomCompositions as RoomCompositionServiceInput[] | undefined) ?? undefined),
    actorLevel: input.actorLevel,
  };

  // Full re-price with the same pipeline createQuotation uses (validations included).
  const prep = await prepareQuotationDraft(prisma, q.entryId, actorId, mergedInput);

  // Freeze the outgoing version's document before it is marked SUPERSEDED (2026-08-02,
  // operator ruling): a superseded version without a stored PDF can only recompose — and
  // while a quotation's own commercialTerms are immutable, the composition still reads live
  // context (entry dates, current tax config on the flat path). Rendering now pins the
  // document to exactly what this version said. Best-effort — a render failure degrades to
  // recomposition, never blocks the renegotiation.
  if (!q.pdfStorageKey) {
    try {
      await generateOrLoadQuotationPdf(prisma, q.id, actorId);
    } catch {
      /* recomposition fallback remains */
    }
  }

  const now = new Date();
  // A new round is a new offer: its validity re-anchors to now (explicit ask or default),
  // never inheriting the outgoing version's remaining clock.
  const validity = await resolveQuotationValidity(prisma, q.entryId, input, now);

  return prisma.$transaction(async (tx) => {
    // Cancel every timer belonging to the prior version — both the Quotation-anchored ones
    // (validity + ack tracker) and the CommunicationRecord-anchored acknowledgement window
    // from its send (the "Awaiting guest reply" chip).
    const engine = await getTimerEngine();
    const commClause = q.communicationRecordId
      ? [{ entityType: "CommunicationRecord", entityId: q.communicationRecordId, status: "SCHEDULED" as const }]
      : [];
    const timers = await tx.timerRecord.findMany({
      where: {
        OR: [{ entityType: "Quotation", entityId: quotationId, status: "SCHEDULED" }, ...commClause],
      },
      select: { id: true, pgBossJobId: true },
    });
    await Promise.all(timers.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
    await tx.timerRecord.updateMany({
      where: { id: { in: timers.map((t) => t.id) } },
      data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actorId, cancelledReason: "QUOTATION_SUPERSEDED" },
    });

    const prior = await tx.quotation.update({
      where: { id: quotationId },
      data: { state: QuotationState.SUPERSEDED, supersededAt: now },
    });

    // The same number as the quotation it replaces, its next version (2026-11-07).
    const num = await nextQuotationNumberTx(tx, prior.entryId, now);
    const created = await tx.quotation.create({
      data: {
        // Readable ID as primary key — see comment in createQuotation above.
        id: num.id,
        entryId: prior.entryId,
        segmentId: prior.segmentId,
        versionNumber: num.versionNumber,
        referenceNumber: num.referenceNumber,
        state: QuotationState.DRAFT,
        validUntil: validity.validUntil,
        commercialTerms: prep.commercialTerms as any,
        // Re-priced total (same rule as createQuotation): composition stay-total when
        // compositions present, else legacy per-night × roomCount PLUS the booking-wide
        // meal / extra-bed add-ons (added once, not × roomCount). Omitting the add-ons here
        // would silently under-price any legacy-model quote on regeneration.
        totalAmount: prep.compositionTotals
          ? round2(prep.compositionTotals.total)
          : round2(sumMoney([mulMoney(prep.effectiveRate, prep.roomCount), prep.mealTotal, prep.extraBedTotal])),
        currency: input.currency?.trim() ? input.currency.trim() : prep.currency?.trim() ? prep.currency : prior.currency,
        supersededById: null,
        createdBy: actorId,
      },
    });

    await tx.quotation.update({ where: { id: prior.id }, data: { supersededById: created.id } });

    // The new draft's validity clock, armed like create's — the prior version's was cancelled above.
    await armDraftValidityTimerTx(tx, { id: created.id, entryId: prior.entryId }, validity.validUntil, actorId);
    await followQuoteValidityTx(tx, await getTimerEngine(), { entryId: prior.entryId, validUntil: validity.validUntil, actorId });

    // Discount approved AT generation — same rule as createQuotation (2026-08-07): a
    // regenerated round with a discount is a fresh offer, approved by whoever generated it.
    if (prep.discountAuthority) {
      await tx.traceEvent.create({
        data: {
          eventType: "S2.DISCOUNT.APPROVED",
          actorId,
          actorLevel: prep.discountAuthority.approvedLevel,
          entityType: "Quotation",
          entityId: created.id,
          operation: "APPROVE",
          timestamp: now,
          stageContext: Stage.S2,
          entryId: prior.entryId,
          payload: {
            quotationId: created.id,
            discountPercent: prep.discountAuthority.measuredPercent,
            autoAtGeneration: true,
          },
          createdBy: actorId,
        },
      });
    }

    // Field-level audit of exactly what the renegotiation changed.
    const diff = diffQuotationTerms(priorTerms, prep.commercialTerms as Record<string, unknown>);
    await tx.traceEvent.create({
      data: {
        eventType: "S2.QUOTATION.SUPERSEDED",
        actorId,
        actorLevel: prep.msrWaiver ? ActorLevel.L3 : ActorLevel.L1,
        entityType: "Quotation",
        entityId: prior.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: Stage.S2,
        entryId: prior.entryId,
        payload: {
          priorQuotationId: prior.id,
          newQuotationId: created.id,
          priorVersion: prior.versionNumber,
          newVersion: num.versionNumber,
          priorTotalAmount: prior.totalAmount?.toString?.() ?? null,
          newTotalAmount: created.totalAmount?.toString?.() ?? null,
          ...diff,
        } as any,
        createdBy: actorId,
      },
    });
    // Priced below the house's minimum (2026-11-24): the waiver, as on a first quotation.
    if (prep.msrWaiver) {
      await tx.traceEvent.create({
        data: {
          eventType: "QUOTATION.MSR_GM_WAIVED",
          actorId,
          actorLevel: (prep.msrWaiver.level as ActorLevel | undefined) ?? (input.actorLevel as ActorLevel | undefined) ?? ActorLevel.L3,
          entityType: "Quotation",
          entityId: created.id,
          operation: "APPROVE",
          timestamp: now,
          stageContext: Stage.S2,
          entryId: prior.entryId,
          payload: { quotationId: created.id, msrGmWaiver: prep.msrWaiver as any, path: "SUPERSEDE" },
          createdBy: actorId,
        },
      });
    }

    return created;
  });
}

export async function approveDiscount(prisma: PrismaClient, quotationId: string, actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" }) {
  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) throw new NotFoundError("Quotation");
  const discount = (q.commercialTerms as any)?.requestedDiscount;
  if (!discount) throw new ValidationError("This quotation has no discount to approve");
  // A flat-amount discount has no discountPercent — authority is measured by its share of the
  // net value, which the pricing run stored as compositionDiscount.effectivePercent. Without
  // the fallback an amount-based request would be gated against NaN.
  const pct = Number(
    discount.discountPercent ?? (q.commercialTerms as any)?.compositionDiscount?.effectivePercent,
  );
  if (!Number.isFinite(pct)) throw new ValidationError("This quotation's discount can't be measured — save the table again, then approve it");
  await enforceDiscountApprovalAuthority(prisma, { actorLevel: actor.actorLevel, discountPercent: pct });

  const now = new Date();
  await prisma.traceEvent.create({
    data: {
      eventType: "S2.DISCOUNT.APPROVED",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "Quotation",
      entityId: quotationId,
      operation: "APPROVE",
      timestamp: now,
      stageContext: Stage.S2,
      entryId: q.entryId,
      payload: {
        quotationId,
        discountPercent: pct,
        discountAmount: discount.discountAmount ?? null,
        discountBasis: discount.discountBasis ?? null,
      },
      createdBy: actor.actorId,
    },
  });
  return { ok: true } as const;
}

/**
 * SIG-S2 §6.1 — Policy 23: apply a discount to a DRAFT quotation, re-pricing in place.
 *
 * 2026-07-28 rebuild. The previous implementation had four defects that together produced a
 * quotation whose stored total, whose commercialTerms, and whose already-rendered PDF all
 * disagreed with each other:
 *
 *  1. It ignored per-room composition entirely — recomputing `totalAmount` as
 *     `effectiveRate × roomCount` (a PRE-TAX NIGHTLY figure) and overwriting a
 *     composition-derived stay total that was tax-INCLUSIVE. The two numbers weren't
 *     comparable quantities, so the "discount" could appear to raise or slash the price
 *     arbitrarily.
 *  2. It left `commercialTerms.compositionTotals` untouched, so the row carried a stale
 *     pre-discount breakdown alongside the new total.
 *  3. It re-resolved the rate plan WITHOUT `roomTypeId` / `stay`, silently selecting a
 *     different (room-type-blind, season-blind) plan than creation had used — the base rate
 *     could move on its own before the discount was even applied.
 *  4. It never invalidated the rendered PDF, so a quote previewed before the discount was
 *     emailed to the guest showing the old price.
 *
 * Now it re-runs `prepareQuotationDraft` — the same pipeline `createQuotation` and
 * `supersedeQuotationWithNewDraft` use — with the prior version's compositions plus the new
 * discount, then writes the result in place and detaches any stale PDF.
 */
/**
 * The live PROFORMA of the entry's CURRENT segment, if any. Once it exists the quotation is
 * FINAL (2026-08-06, operator ruling) — the proforma bills the quote's terms, so in-place
 * renegotiation (supersede / applyDiscount) is blocked and the formal path is the S3→S2
 * re-entry. Segment-windowed because a sealed segment's superseded paperwork must not lock
 * the fresh segment's negotiation.
 */
async function findLiveProformaForCurrentSegment(prisma: PrismaClient, entryId: string) {
  const seg = await prisma.segment.findFirst({
    where: { entryId },
    orderBy: { segmentNumber: "desc" },
    select: { startedAt: true },
  });
  return prisma.invoice.findFirst({
    where: {
      entryId,
      invoiceType: InvoiceType.PROFORMA,
      state: { not: InvoiceState.SUPERSEDED },
      supersededById: null,
      ...(seg?.startedAt ? { createdAt: { gte: seg.startedAt } } : {}),
    },
    select: { id: true },
  });
}

export async function applyDiscount(
  prisma: PrismaClient,
  quotationId: string,
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
  input: { discountPercent: number; discountBasis: string; belowMsrGmWaiver?: { acknowledged: true; rationale: string } | null },
) {
  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) throw new NotFoundError("Quotation");
  if (q.state !== QuotationState.DRAFT) {
    throw new StateTransitionError("A discount is changed only before the quotation is sent — save the table again to make a new version");
  }
  // Same lock as supersede — a discount re-prices the quote in place, which the issued
  // proforma would no longer reflect.
  enforceQuotationNotLockedByProforma({
    liveProformaId: (await findLiveProformaForCurrentSegment(prisma, q.entryId))?.id ?? null,
  });
  await enforceDiscountApprovalAuthority(prisma, { actorLevel: actor.actorLevel, discountPercent: input.discountPercent });

  const priorTerms = (q.commercialTerms ?? {}) as Record<string, unknown>;
  const priorTotal = Number(q.totalAmount);

  // Re-price through the shared pipeline: correct rate plan (room type + season aware),
  // discount folded into the rate, per-room compositions carried forward and re-costed with
  // the discounted room rate, service charge and GST recomputed on the new base.
  const prep = await prepareQuotationDraft(prisma, q.entryId, actor.actorId, {
    notes: (priorTerms.notes as string | undefined) ?? undefined,
    requestedDiscount: { discountPercent: input.discountPercent, discountBasis: input.discountBasis },
    belowMsrGmWaiver: input.belowMsrGmWaiver ?? null,
    roomCompositions: (priorTerms.roomCompositions as RoomCompositionServiceInput[] | undefined) ?? undefined,
    actorLevel: actor.actorLevel,
  });

  const commercialTerms = {
    ...prep.commercialTerms,
    discountAppliedPercent: input.discountPercent,
  };
  // Same rule as createQuotation — the legacy branch must keep the booking-wide meal /
  // extra-bed add-ons, or re-pricing a discount silently drops them from the total.
  const newTotal = prep.compositionTotals
    ? round2(prep.compositionTotals.total)
    : round2(sumMoney([mulMoney(prep.effectiveRate, prep.roomCount), prep.mealTotal, prep.extraBedTotal]));

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const updated = await tx.quotation.update({
      where: { id: quotationId },
      data: {
        totalAmount: newTotal,
        currency: prep.currency?.trim() ? prep.currency : q.currency,
        commercialTerms: commercialTerms as any,
      },
    });

    // The price moved — any PDF rendered from the old numbers (e.g. the desk's preview
    // button) must not be what the guest receives. Detaching bumps the render revision so
    // the next render writes a fresh artifact rather than colliding with write-once storage.
    await invalidateQuotationPdfArtifact(tx, quotationId);

    // The authority check passed above, so this application IS the approval (2026-08-07 —
    // same generation-time rule as create/supersede); the p23 send/S2-exit gate is satisfied.
    if (prep.discountAuthority) {
      await tx.traceEvent.create({
        data: {
          eventType: "S2.DISCOUNT.APPROVED",
          actorId: actor.actorId,
          actorLevel: prep.discountAuthority.approvedLevel,
          entityType: "Quotation",
          entityId: quotationId,
          operation: "APPROVE",
          timestamp: now,
          stageContext: Stage.S2,
          entryId: q.entryId,
          payload: {
            quotationId,
            discountPercent: prep.discountAuthority.measuredPercent,
            autoAtGeneration: true,
          },
          createdBy: actor.actorId,
        },
      });
    }

    const msrWaiver = prep.msrWaiver;
    await tx.traceEvent.create({
      data: {
        eventType: "QUOTATION.DISCOUNT_APPLIED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "Quotation",
        entityId: quotationId,
        operation: "UPDATE",
        timestamp: now,
        stageContext: Stage.S2,
        inquiryId: null,
        entryId: q.entryId,
        payload: {
          quotationId,
          discountPercent: input.discountPercent,
          discountBasis: input.discountBasis,
          priorTotal,
          newTotal: Number(newTotal.toFixed(2)),
          pricedFrom: prep.compositionTotals ? "PER_ROOM_COMPOSITION" : "FLAT_RATE",
          resolvedNightlyRate: (prep.commercialTerms as any).resolvedNightlyRate,
          effectiveRate: prep.effectiveRate,
          msrValue: (prep.commercialTerms as any).msrValue,
          msrGmWaiver: Boolean(msrWaiver),
          ...(prep.compositionTotals
            ? {
                compositionSubtotal: Number(prep.compositionTotals.subtotal.toFixed(2)),
                compositionServiceCharge: Number(prep.compositionTotals.serviceCharge.toFixed(2)),
                compositionGst: Number(prep.compositionTotals.gst.toFixed(2)),
              }
            : {}),
        } as any,
        createdBy: actor.actorId,
      },
    });
    if (msrWaiver) {
      await tx.traceEvent.create({
        data: {
          eventType: "QUOTATION.MSR_GM_WAIVED",
          actorId: actor.actorId,
          actorLevel: ActorLevel.L3,
          entityType: "Quotation",
          entityId: quotationId,
          operation: "APPROVE",
          timestamp: now,
          stageContext: Stage.S2,
          inquiryId: null,
          entryId: q.entryId,
          payload: { quotationId, context: "DISCOUNT_APPLIED", msrGmWaiver: msrWaiver },
          createdBy: actor.actorId,
        },
      });
    }
    return updated;
  });
}

/** SIG-S2 §6.1 — worker entrypoint for quotation expiry (Policy 7). */
/** A live proforma made in this quotation's pass. */
async function proformaStandsForQuote(db: PrismaClient | Prisma.TransactionClient, q: { entryId: string; segmentId: string | null }) {
  const seg = q.segmentId ? await db.segment.findUnique({ where: { id: q.segmentId }, select: { startedAt: true } }) : null;
  const made = await db.invoice.findFirst({
    where: { entryId: q.entryId, invoiceType: InvoiceType.PROFORMA, state: { not: InvoiceState.SUPERSEDED }, ...(seg ? { createdAt: { gte: seg.startedAt } } : {}) },
    select: { id: true },
  });
  return !!made;
}

export async function expireQuotation(
  prisma: PrismaClient,
  input: { quotationId?: string; timerRecordId?: string },
) {
  const now = new Date();
  const quotationId = typeof input.quotationId === "string" ? input.quotationId : undefined;
  if (!quotationId) return { skipped: true, reason: "MISSING_QUOTATION_ID" } as const;

  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) return { skipped: true, reason: "QUOTATION_NOT_FOUND" } as const;
  // DRAFT expires too since validity starts at generation (2026-08-06) — the generated quote is
  // the offer whether or not it was emailed. ACCEPTED / SUPERSEDED / EXPIRED still skip.
  if (q.state !== QuotationState.SENT && q.state !== QuotationState.DRAFT) {
    return { skipped: true, reason: "NOT_EXPIRABLE_STATE" } as const;
  }
  if (q.validUntil && q.validUntil > now) return { skipped: true, reason: "NOT_DUE" } as const;

  // Once a proforma of this pass is made the quote no longer runs out (2026-11-05, operator: "when a
  // proforma is generated, the qoute validity should stop"). It lapsed 18 minutes after the guest paid.
  if (await proformaStandsForQuote(prisma, q)) {
    await prisma.timerRecord.updateMany({
      where: { entityType: "Quotation", entityId: quotationId, status: "SCHEDULED", timerType: { in: ["QUOTATION_ACK_TRACKER", "QUOTATION_VALIDITY_W15"] } },
      data: { status: "CANCELLED", cancelledAt: now, cancelledBy: "SYSTEM", cancelledReason: "PROFORMA_GENERATED" },
    });
    return { skipped: true, reason: "PROFORMA_GENERATED" } as const;
  }

  const engine = await getTimerEngine();
  await prisma.$transaction(async (tx) => {
    await tx.quotation.update({
      where: { id: quotationId },
      data: { state: QuotationState.EXPIRED, expiredAt: now },
    });

    if (typeof input.timerRecordId === "string") {
      await tx.timerRecord.updateMany({
        where: { id: input.timerRecordId, status: "SCHEDULED" },
        data: { status: "FIRED", firedAt: now },
      });
    }

    const sched = await tx.timerRecord.findMany({
      where: {
        entityType: "Quotation",
        entityId: quotationId,
        status: "SCHEDULED",
        timerType: { in: ["QUOTATION_ACK_TRACKER", "QUOTATION_VALIDITY_W15"] },
      },
      select: { id: true, pgBossJobId: true },
    });
    await Promise.all(sched.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
    await tx.timerRecord.updateMany({
      where: { id: { in: sched.map((t) => t.id) } },
      data: { status: "CANCELLED", cancelledAt: now, cancelledBy: "SYSTEM", cancelledReason: "QUOTATION_EXPIRED" },
    });

    await tx.traceEvent.create({
      data: {
        eventType: "S2.QUOTATION_EXPIRED",
        actorId: "SYSTEM",
        actorLevel: "SYSTEM",
        entityType: "Quotation",
        entityId: quotationId,
        operation: "EXPIRE",
        timestamp: now,
        stageContext: Stage.S2,
        inquiryId: null,
        entryId: q.entryId,
        payload: { quotationId, entryId: q.entryId, validUntil: q.validUntil?.toISOString() ?? null },
        createdBy: "SYSTEM",
      },
    });
  });

  return { skipped: false, quotationId } as const;
}

async function sendQuotationInner(
  prisma: PrismaClient,
  quotationId: string,
  actorId: string,
  input: {
    validDays?: number;
    validHours?: number;
    sentTo?: string;
    channel?: string;
    recipientAddress?: string;
    /**
     * Attach the copy with no money on it (2026-10-06, operator: "sometimes guest needs to be
     * sent quotation without the price ... maybe a check box while sending it"). The offer
     * itself is unchanged — same quotation, same number, same validity, and the stored PDF is
     * still the priced one; only what the guest receives differs, and the trace says so.
     */
    hidePrices?: boolean;
    /** Name every night on the copy sent (2026-10-30) — the stored PDF writes runs short. */
    nightsEach?: boolean;
    /**
     * Send it WITH the room types on an agency's or a company's booking (2026-11-13); left out, the
     * booking's own default — no room types for an agency or a company (lib/paper-room-types.ts).
     */
    showRoomTypes?: boolean;
    /** Who is sending, from the verified session — the setting names the roles that may show room types. */
    actorLevel?: string | null;
    /**
     * Sent as part of the trip's combined paper (2026-11-07): recorded as sent like any other, but
     * not emailed on its own — the trip's paper is the one email. Internal; never on an HTTP body.
     */
    viaTripPaper?: { id: string; number: string };
  },
) {
  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) throw new NotFoundError("Quotation");
  await assertEntryWorkable(prisma, q.entryId);
  enforceQuotationInDraftToSend({ state: q.state });
  // Without room types on an agency's or a company's booking, unless the desk may and asked (2026-11-13).
  const hideRoomTypes = await resolveRoomTypesFace(prisma, q.entryId, input.showRoomTypes, input.actorLevel);

  await enforceQuotationSendTimeGovernanceConfig(prisma);

  const discount = (q.commercialTerms as any)?.requestedDiscount;
  await enforceDiscountApprovalBeforeSend(prisma, { quotationId, hasDiscount: Boolean(discount) });

  // Validity is set at GENERATION since 2026-08-06 (operator ruling) — sending does not restart
  // the clock. A draft that carries a future `validUntil` keeps it; an explicit `validDays`
  // still wins (API compat — the same rule as create), and a legacy draft with no window at all
  // resolves the default, anchored to now.
  const now = new Date();
  const validUntil =
    input.validDays == null && input.validHours == null && q.validUntil && q.validUntil > now
      ? q.validUntil
      : (await resolveQuotationValidity(prisma, q.entryId, input, now)).validUntil;

  const updated = await prisma.$transaction(async (tx) => {
    const updatedRow = await tx.quotation.update({
      where: { id: quotationId },
      data: { state: QuotationState.SENT, sentAt: now, validUntil, sentTo: input.sentTo ?? input.recipientAddress ?? null },
    });

    const doc = await documentGenerationService.generateQuotationDocument(tx as any, {
      quotationId,
      entryId: q.entryId,
      referenceNumber: q.referenceNumber,
    });

    const engine = await getTimerEngine();
    // The draft already carries a validity clock (armed at create) — cancel it before arming
    // the send-time one, so exactly ONE live "Quote validity" countdown ever exists.
    const staleValidity = await tx.timerRecord.findMany({
      where: { entityType: "Quotation", entityId: quotationId, timerType: "QUOTATION_VALIDITY_W15", status: "SCHEDULED" },
      select: { id: true, pgBossJobId: true },
    });
    await Promise.all(staleValidity.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
    await tx.timerRecord.updateMany({
      where: { id: { in: staleValidity.map((t) => t.id) } },
      data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actorId, cancelledReason: "REARMED_ON_SEND" },
    });
    const validityJobId = await engine.schedule(
      "QUOTATION_VALIDITY_W15",
      { quotationId },
      { startAfter: validUntil },
    );
    await followQuoteValidityTx(tx, engine, { entryId: q.entryId, validUntil, actorId });
    const ackWindow = await requireActiveConfigValue<Record<string, number>>(tx as any, "acknowledgement.windowPerType");
    const quotationAckSeconds = Number((ackWindow as any)?.quotation ?? 86400);
    const ackFireAt = new Date(now.getTime() + quotationAckSeconds * 1000);
    const ackJobId = await engine.schedule(
      "QUOTATION_ACK_TRACKER",
      { quotationId },
      { startAfter: ackFireAt },
    );

    const comm = await communicationService.sendOutboundQuotationCommunication(tx, {
      entryId: q.entryId,
      actorId,
      channel: input.channel === "WHATSAPP" ? "WHATSAPP" : "EMAIL",
      contentSummary: "Quotation document dispatched",
      acknowledgementTimeoutAt: ackFireAt,
      payload: {
        quotationId,
        recipient: input.sentTo ?? input.recipientAddress ?? null,
        channel: input.channel ?? null,
        documentStorageReference: doc.storageReference,
        documentTemplateKey: doc.templateKey,
      },
    });

    const commAckJobId = await engine.schedule("ACKNOWLEDGEMENT_WINDOW_W22", { communicationRecordId: comm.id }, { startAfter: ackFireAt });
    await tx.communicationRecord.update({
      where: { id: comm.id },
      data: {
        payload: {
          quotationId,
          recipient: input.sentTo ?? input.recipientAddress ?? null,
          channel: input.channel ?? null,
          documentStorageReference: doc.storageReference,
          documentTemplateKey: doc.templateKey,
          pgBossJobId: commAckJobId,
        } as any,
      },
    });

    await tx.timerRecord.create({
      data: {
        entryId: q.entryId,
        entityType: "CommunicationRecord",
        entityId: comm.id,
        timerType: "ACKNOWLEDGEMENT_WINDOW_W22",
        timerCode: "ACKNOWLEDGEMENT_WINDOW_W22",
        // Which outbound message this window waits on — the desk labels the timer from it
        // ("Awaiting quotation guest reply"). S4/S5 senders already stamp theirs.
        stageContext: Stage.S2,
        dueAt: ackFireAt,
        firesAt: ackFireAt,
        status: "SCHEDULED",
        createdBy: actorId,
        pgBossJobId: commAckJobId,
        payload: { communicationRecordId: comm.id },
      },
    });

    await tx.quotation.update({
      where: { id: quotationId },
      data: { communicationRecordId: comm.id },
    });

    await tx.timerRecord.create({
      data: {
        entryId: q.entryId,
        entityType: "Quotation",
        entityId: quotationId,
        timerType: "QUOTATION_VALIDITY_W15",
        timerCode: "QUOTATION_VALIDITY_W15",
        dueAt: validUntil,
        firesAt: validUntil,
        status: "SCHEDULED",
        createdBy: actorId,
        pgBossJobId: validityJobId,
        payload: { quotationId },
      },
    });
    await tx.timerRecord.create({
      data: {
        entryId: q.entryId,
        entityType: "Quotation",
        entityId: quotationId,
        timerType: "QUOTATION_ACK_TRACKER",
        timerCode: "QUOTATION_ACK_TRACKER",
        dueAt: ackFireAt,
        firesAt: ackFireAt,
        status: "SCHEDULED",
        createdBy: actorId,
        pgBossJobId: ackJobId,
        payload: { quotationId },
      },
    });
    // Sent after its proforma was made (from the Papers tab): it has done its work, so no clock runs.
    if (await proformaStandsForQuote(tx, q)) await stopQuoteValidityTx(tx, { entryId: q.entryId, actorId, now });

    await tx.traceEvent.create({
      data: {
        eventType: "QUOTATION.SENT",
        actorId,
        actorLevel: "L1",
        entityType: "Quotation",
        entityId: quotationId,
        operation: "TRANSITION",
        timestamp: now,
        stageContext: Stage.S2,
        inquiryId: null,
        entryId: q.entryId,
        payload: {
          quotationId,
          validUntil: validUntil.toISOString(),
          communicationRecordId: comm.id,
          documentStorageReference: doc.storageReference,
          // What the guest actually received — the record keeps the priced document either way.
          pricesShown: input.hidePrices !== true,
          nightsShown: input.nightsEach === true ? "EACH" : "SHORT",
          roomTypesShown: !hideRoomTypes,
        },
        createdBy: actorId,
      },
    });

    return updatedRow;
  });

  // Phase 3 — outbound quotation email (best-effort, post-tx). It goes where the desk said
  // (2026-09-19): the address typed on an EMAIL send (an agency's or a company's, or a corrected
  // one), else the guest's own — it used to go to the guest's address whatever was typed, the
  // quotation twin of issue 41. A send the desk records as made on WhatsApp is not also emailed.
  const channel = (input.channel ?? "EMAIL").toUpperCase();
  if (channel === "EMAIL" && !input.viaTripPaper) {
    const typed = (input.recipientAddress ?? input.sentTo ?? "").trim();
    await sendQuotationEmailBestEffort(
      prisma,
      quotationId,
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed) ? typed : null,
      input.hidePrices === true,
      input.nightsEach === true,
      hideRoomTypes,
    );
  }

  return updated;
}

async function sendQuotationEmailBestEffort(
  prisma: PrismaClient,
  quotationId: string,
  toAddress: string | null = null,
  hidePrices = false,
  nightsEach = false,
  hideRoomTypes = false,
) {
  const q = await prisma.quotation.findUnique({
    where: { id: quotationId },
    include: { entry: { include: { guestProfile: true } } },
  });
  if (!q || !q.entry) return;
  const entry = q.entry;
  const terms = (q.commercialTerms as any) ?? {};
  const nightly = Number(terms.nightlyRate ?? terms.rate ?? terms.effectiveRate ?? 0);
  const currency = terms.currency ?? "BTN";
  const ci = entry.checkInDate ?? q.validUntil ?? new Date();
  const co = entry.checkOutDate ?? new Date(ci.getTime() + 86400_000);
  const nights = Math.max(1, Math.round((co.getTime() - ci.getTime()) / 86400_000));
  // Multi-room: read roomCount from commercialTerms (populated by createQuotation +
  // createGroupQuotation) or fall back to entry.numberOfRooms. Falls back to 1 for legacy
  // pre-multi-room quotations that don't have the field.
  const roomCount = Math.max(1, Number((terms as any).roomCount) || entry.numberOfRooms || 1);
  // What the paper prints, not rate × nights × rooms, which left out meals, beds and each room's own rate.
  const priced = stayBreakdownFromTerms(terms);
  const breakdown = priced ?? (await computeStayCharges(prisma, nightly, nights, roomCount));
  // Who the quote goes to — the invoices' rule (2026-09-19): the address typed at the desk, else
  // the agency or company that booked (the quote carries their rates — it is never sent to the
  // traveller by default), else the guest. Lazy import: s9-service pulls in half the domain.
  const { resolveInvoiceRecipient } = await import("./s9-service.js");
  const recipient = await resolveInvoiceRecipient(prisma, entry.id, toAddress);

  const content = renderQuotationEmail({
    guestDisplayName: recipient.greetName,
    inquiryReadableId: entry.inquiryId,
    quotationRef: q.referenceNumber ? await printedQuotationNumber(prisma, q) : q.id,
    checkInDate: ci,
    checkOutDate: co,
    guestCount: entry.guestCount ?? 1,
    nightlyRate: priced ? null : nightly,
    currency,
    breakdown,
    validUntil: q.validUntil ?? new Date(),
    ratePlanName: terms.ratePlanName ?? null,
  });

  // Generate the quotation PDF and attach it to the outbound email. Rendering is idempotent
  // — if the quotation was previously sent (retry / redispatch), the stored PDF is served
  // rather than re-rendered. Failure to render is non-fatal: the email still goes out with
  // the text body only, and the operator can retry via the manual endpoint.
  try {
    // The priced PDF is rendered and stored either way — it is the record of what was offered.
    // When the desk asked for a copy without prices, THAT is what the guest receives.
    const artifact = await generateOrLoadQuotationPdf(prisma, q.id, q.createdBy ?? "SYSTEM");
    // An agency's or a company's copy names no room type (2026-11-13): drawn fresh, never stored.
    const attached =
      hidePrices || nightsEach || hideRoomTypes
        ? await renderQuotationPdfFace(prisma, q.id, { hidePrices, nightsMode: nightsEach ? "EACH" : "SHORT", hideRoomTypes })
        : { bytes: artifact.bytes, referenceNumber: artifact.invoiceNumber };
    content.attachments = [
      {
        filename: `${attached.referenceNumber}-quotation${hidePrices ? "-no-prices" : ""}${nightsEach ? "-each-night" : ""}.pdf`,
        content: attached.bytes,
        contentType: "application/pdf",
      },
    ];
  } catch (e) {
    // Non-fatal: trace the render failure so ops sees it, then continue sending the text-only email.
    await prisma.traceEvent.create({
      data: {
        eventType: "QUOTATION.PDF_RENDER_FAILED",
        actorId: q.createdBy ?? "SYSTEM",
        actorLevel: "SYSTEM",
        entityType: "Quotation",
        entityId: q.id,
        operation: "ALERT",
        timestamp: new Date(),
        entryId: entry.id,
        payload: { quotationId: q.id, error: (e as Error)?.message ?? String(e) },
        createdBy: q.createdBy ?? "SYSTEM",
      } as any,
    }).catch(() => {});
  }

  await dispatchStageEmailBestEffort(
    {
      prisma,
      entryId: entry.id,
      actorId: q.createdBy ?? "SYSTEM",
      inquiryId: entry.inquiryId,
      guestEmail: recipient.to,
      stage: Stage.S2,
      eventTypePrefix: "QUOTATION_EMAIL",
    },
    content,
  );
}

export async function acceptQuotation(
  prisma: PrismaClient,
  quotationId: string,
  actorId: string,
  input: { acceptanceMethod?: "WRITTEN" | "VERBAL"; verbatimNote?: string } | undefined,
) {
  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) throw new NotFoundError("Quotation");
  await assertEntryWorkable(prisma, q.entryId);
  enforceQuotationSentToAccept({ state: q.state });
  const now = new Date();

  const method = input?.acceptanceMethod ?? "WRITTEN";
  if (method !== "WRITTEN" && method !== "VERBAL") throw new ValidationError("Say how the guest answered: they wrote to us, or they told us");
  if (method === "VERBAL" && !input?.verbatimNote?.trim()) throw new ValidationError("Write down what the guest said");

  return prisma.$transaction(async (tx) => {
    const updated = await tx.quotation.update({
      where: { id: quotationId },
      data: { state: QuotationState.ACCEPTED, acceptedAt: now, acceptedBy: actorId },
    });

    if (q.communicationRecordId) {
      await tx.communicationRecord.updateMany({
        where: { id: q.communicationRecordId },
        data: { acknowledgementStatus: "RECEIVED", acknowledgementReceivedAt: now },
      });
    }

    await tx.traceEvent.create({
      data: {
        eventType: "QUOTATION.ACCEPTED",
        actorId,
        actorLevel: "L1",
        entityType: "Quotation",
        entityId: quotationId,
        operation: "TRANSITION",
        timestamp: now,
        stageContext: Stage.S2,
        inquiryId: null,
        entryId: q.entryId,
        payload: { quotationId, entryId: q.entryId, acceptanceMethod: method, verbatimNote: method === "VERBAL" ? input?.verbatimNote?.trim() : null },
        createdBy: actorId,
      },
    });

    // Cancel every timer this acceptance resolves:
    //   1. Timers anchored on the Quotation itself (QUOTATION_ACK_TRACKER, QUOTATION_VALIDITY_W15)
    //   2. The email-anchored ACKNOWLEDGEMENT_WINDOW_W22 pointing at the outbound quotation
    //      CommunicationRecord — previously left running, which the desk UI faithfully rendered
    //      as a ghost "Awaiting guest reply" row long after the quote was accepted (fixed 2026-07-28).
    const commClause = q.communicationRecordId
      ? [{ entityType: "CommunicationRecord", entityId: q.communicationRecordId, status: "SCHEDULED" as const }]
      : [];
    const timers = await tx.timerRecord.findMany({
      where: {
        OR: [
          { entityType: "Quotation", entityId: quotationId, status: "SCHEDULED" },
          ...commClause,
        ],
      },
      select: { id: true, pgBossJobId: true },
    });

    const engine = await getTimerEngine();
    await Promise.all(
      timers
        .map((t) => t.pgBossJobId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
        .map((id) => engine.cancel(id)),
    );

    await tx.timerRecord.updateMany({
      where: { id: { in: timers.map((t) => t.id) } },
      data: { status: "CANCELLED", cancelledAt: now, cancelledBy: actorId, cancelledReason: "QUOTATION_ACCEPTED" },
    });
    return updated;
  });
}

export async function resolveAckOpenLoop(
  prisma: PrismaClient,
  quotationId: string,
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
  input:
    | { resolutionType?: "VERBAL_ACCEPTED" | "WRITTEN_ACCEPTED" | "CUSTODIAN_DECISION"; note?: string; decisionReason?: string }
    | undefined,
) {
  const q = await prisma.quotation.findUnique({ where: { id: quotationId } });
  if (!q) throw new NotFoundError("Quotation");

  const resolutionType = input?.resolutionType ?? "CUSTODIAN_DECISION";
  if (!["VERBAL_ACCEPTED", "WRITTEN_ACCEPTED", "CUSTODIAN_DECISION"].includes(resolutionType)) {
    throw new ValidationError("Say how the reply window is closed: the guest agreed in words, in writing, or the desk decided");
  }
  if (resolutionType === "CUSTODIAN_DECISION" && !input?.decisionReason?.trim()) {
    throw new ValidationError("Say why the desk closes the reply window");
  }

  // Custodian resolution is an authority action (FOM+).
  enforceAckOpenLoopResolutionRequiresFom({ actorLevel: actor.actorLevel });

  const now = new Date();
  await prisma.traceEvent.create({
    data: {
      eventType: "S2.QUOTATION_ACK_OPEN_LOOP_RESOLVED",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "Quotation",
      entityId: quotationId,
      operation: "UPDATE",
      timestamp: now,
      stageContext: Stage.S2,
      inquiryId: null,
      entryId: q.entryId,
      payload: {
        quotationId,
        entryId: q.entryId,
        resolutionType,
        note: input?.note?.trim() ? input.note.trim() : null,
        decisionReason: resolutionType === "CUSTODIAN_DECISION" ? input?.decisionReason?.trim() : null,
      },
      createdBy: actor.actorId,
    },
  });

  return { ok: true, quotationId };
}

/**
 * createQuotation, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function createQuotation(...args: Parameters<typeof createQuotationInner>): ReturnType<typeof createQuotationInner> {
  const out = await createQuotationInner(...args);
  const entryId = args[1];
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2]);
  return out;
}

/**
 * supersedeQuotationWithNewDraft, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function supersedeQuotationWithNewDraft(...args: Parameters<typeof supersedeQuotationWithNewDraftInner>): ReturnType<typeof supersedeQuotationWithNewDraftInner> {
  const out = await supersedeQuotationWithNewDraftInner(...args);
  const entryId = (await args[0].quotation.findUnique({ where: { id: args[1] }, select: { entryId: true } }))?.entryId;
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2]);
  return out;
}

/**
 * sendQuotation, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function sendQuotation(...args: Parameters<typeof sendQuotationInner>): ReturnType<typeof sendQuotationInner> {
  const out = await sendQuotationInner(...args);
  const entryId = (await args[0].quotation.findUnique({ where: { id: args[1] }, select: { entryId: true } }))?.entryId;
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2]);
  return out;
}

