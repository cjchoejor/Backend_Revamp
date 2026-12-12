export type Stage = "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "S7" | "S8" | "S9" | "TERMINAL";

export type EntryStatus = "ACTIVE" | "PARKED" | "CANCELLED" | "CLOSED" | "EXPIRED";

export type ApiErrorBody = {
  error: string;
  message: string;
  blockingCondition?: string;
  details?: Record<string, unknown>;
};

export type AuthenticateResponse = {
  sessionId: string;
  userId: string;
  username: string;
  fullName?: string;
  actorLevel: string;
  terminalId: string;
  authenticatedAt: string;
  jwtToken: string;
  /** The person chooses their own PIN before anything else (2026-12-01). */
  mustChangePin?: boolean;
};

export type EntryListItem = {
  id: string;
  inquiryId: string;
  currentStage: Stage;
  status: EntryStatus;
  version: number;
  checkInDate?: string | null;
  checkOutDate?: string | null;
  guestCount?: number | null;
  adultCount?: number | null;
  childCount?: number | null;
  childAges?: number[] | null;
  /** Number of rooms requested. May be null on legacy entries pre-Phase-D. */
  numberOfRooms?: number | null;
  /** Bed-setup breakdown of the room request ("5 King + 2 Twin"), map bedType → count (2026-08-13). */
  bedTypeRequest?: Record<string, number> | null;
  /** Which of the enquiry's packages prices each room type of this stay — { roomTypeId: ratePackageId } (2026-11-13). */
  ratePackageByRoomType?: Record<string, string> | null;
  /** Set at S1 by Policy 64. GROUP_MASTER = auto-classified as group; NULL = individual. */
  groupBillingMode?: "GROUP_MASTER" | "INDIVIDUAL_FOLIO" | null;
  useType?: string | null;
  /** How an apartment is let (2026-11-25): MONTHLY or WEEKLY; null under a week or not an apartment. */
  apartmentPlan?: string | null;
  /** How many apartments the guest asked for (2026-11-25); an apartment stay only. */
  apartmentCount?: number | null;
  segmentNumber?: number;
  createdAt: string;
  updatedAt: string;
  guestProfile?: GuestProfileName | null;
  inquiry?: { guestProfile?: GuestProfileName | null } | null;
  /** Open mid-stay bills (2026-08-22) — the Today list surfaces a due / overdue interim payment. */
  interimPaymentRequests?: Array<{
    id: string;
    kind: "LONG_STAY" | "EXTENSION";
    state: string;
    dueBy: string | null;
    dueNow: string | number | null;
    remindersSent: number;
    lastReminderAt: string | null;
    promiseKind?: "NOW" | "BY_DATE" | null;
    promisedBy?: string | null;
  }> | null;
};

export type GuestProfileName = {
  id: string;
  /** Mr, Mrs, Ms … as taken at Inquiry, shown wherever the guest is named (2026-11-03). */
  title?: string | null;
  displayName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  vipTier?: string | null;
  nationality?: string | null;
  identityVerifiedAt?: string | null;
  identityVerifiedBy?: string | null;
  identityVerificationPath?: string | null;
};

export type InquiryListItem = {
  id: string;
  guestProfileId: string;
  sourceChannel: string;
  /** Derived on the client — not a DB column on Inquiry. */
  status?: string;
  parkedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  guestProfile?: GuestProfileName | null;
  entries?: {
    id: string;
    status?: string;
    currentStage?: string;
  }[];
};

export type QuotationState = "DRAFT" | "SENT" | "ACCEPTED" | "SUPERSEDED" | "EXPIRED";

export type QuotationSummary = {
  id: string;
  entryId: string;
  segmentId: string;
  versionNumber: number;
  referenceNumber: string;
  state: QuotationState;
  /** Set once the PDF artifact was rendered — the frozen document that went out. */
  pdfStorageKey?: string | null;
  commercialTerms?: Record<string, unknown> | null;
  totalAmount: string | number;
  currency: string;
  validUntil?: string | null;
  sentAt?: string | null;
  sentTo?: string | null;
  acceptedAt?: string | null;
  sealedAt?: string | null;
  createdAt: string;
};

export type SpeculativeHoldSummary = {
  id: string;
  entryId: string;
  segmentId: string;
  roomId?: string | null;
  spaceId?: string | null;
  /** Sealed per-night snapshot (2026-08-06) — when present the hold covers EVERY room it
   *  names, each over its own nights; `roomId` is just the anchor. */
  perNightBreakdown?: Array<{ date: string; roomIds: Array<{ roomId: string }> }> | null;
  state: string;
  placedAt: string;
  expiresAt: string;
  ttlSeconds: number;
  releasedAt?: string | null;
  /** Why it ended — `EXPIRY` when it ran out on its own. */
  releaseReason?: string | null;
  room?: { id: string; roomNumber: string } | null;
};

export type SegmentSummary = {
  id: string;
  segmentNumber: number;
  startedAt?: string;
  sealedAt?: string | null;
};

export type AvailabilityOptionSelected =
  /** Legacy single-room seal. */
  | { roomId: string; isDeficient?: boolean }
  /** Multi-room, whole-stay seal. Same rooms all nights. */
  | { roomIds: Array<{ roomId: string; isDeficient: boolean }>; isDeficient?: boolean }
  /** Per-night seal — different rooms allowed on different nights. */
  | {
      perNight: Array<{ date: string; roomIds: Array<{ roomId: string; isDeficient: boolean }> }>;
      isDeficient?: boolean;
    };

export type AvailabilityConfigSummary = {
  id: string;
  /** The pass this search belongs to (null on rows written before passes were recorded). */
  segmentId?: string | null;
  optionSelected: AvailabilityOptionSelected | null;
  isStale: boolean;
  sealedAt: string | null;
  resultSet?: unknown;
  /**
   * The inputs this search ran with — `{ checkInDate, checkOutDate, guestCount, useType, … }`.
   * Persisted server-side on every search, so the desk can restore the search form to what was
   * last actually run instead of snapping back to the entry's intake dates.
   */
  searchCriteria?: unknown;
  createdAt?: string;
};

/**
 * Normalise the three shapes to a distinct flat list of room ids. Handy for display
 * (sticky breadcrumb "N rooms sealed") where the specific per-night assignment is not
 * important. Callers that DO care about per-night should read `optionSelected.perNight`
 * directly.
 */
export function optionSelectedRoomIds(opt: AvailabilityOptionSelected | null | undefined): string[] {
  if (!opt) return [];
  if ("perNight" in opt && Array.isArray(opt.perNight)) {
    const set = new Set<string>();
    for (const n of opt.perNight) for (const r of n.roomIds) set.add(r.roomId);
    return Array.from(set);
  }
  if ("roomIds" in opt && Array.isArray(opt.roomIds)) return opt.roomIds.map((r) => r.roomId);
  if ("roomId" in opt && typeof opt.roomId === "string") return [opt.roomId];
  return [];
}

/**
 * The room a single-room hold (S2 speculative / S3 primary) should target (2026-08-06).
 *
 * `optionSelectedRoomIds(...)[0]` picked whichever room the FIRST night happened to list first —
 * on a per-night seal that can be a room used one night only (chosen precisely because someone
 * else holds it the other nights), so the hold went at the most contested room instead of the
 * booking's anchor. Prefer a room claimed on EVERY night; else the one claimed on the most
 * nights; whole-stay seals are unchanged (every room covers every night).
 */
export function preferredHoldRoomId(opt: AvailabilityOptionSelected | null | undefined): string | null {
  const ids = optionSelectedRoomIds(opt);
  if (ids.length === 0) return null;
  if (!opt || !("perNight" in opt) || !Array.isArray(opt.perNight) || opt.perNight.length === 0) return ids[0];
  const counts = new Map<string, number>();
  for (const n of opt.perNight) for (const r of n.roomIds) counts.set(r.roomId, (counts.get(r.roomId) ?? 0) + 1);
  const everyNight = ids.find((id) => (counts.get(id) ?? 0) === opt.perNight.length);
  if (everyNight) return everyNight;
  let best: string | null = null;
  let bestCount = -1;
  for (const id of ids) {
    const c = counts.get(id) ?? 0;
    if (c > bestCount) {
      best = id;
      bestCount = c;
    }
  }
  return best;
}

export type InvoiceSummary = {
  id: string;
  entryId: string;
  folioId: string;
  invoiceType: string;
  state: string;
  invoiceNumber?: string | null;
  /** The number every version of a proforma shares (2026-11-07); null on one made before. */
  documentNumber?: string | null;
  versionNumber?: number;
  supersededById?: string | null;
  /** Set once the PDF artifact was rendered — the frozen document that went out. */
  pdfStorageKey?: string | null;
  templateKey?: string | null;
  dispatchedAt?: string | null;
  dispatchedTo?: string | null;
  createdAt: string;
  /** How long a proforma stands (2026-11-05), by the quote's rule. */
  validUntil?: string | null;
  /** Its time ended with the guest still to answer. It is made again; the booking does not lapse. */
  lapsedAt?: string | null;
  /** JSON metadata blob. Group invoices set `{ groupBooking: true, roomCount, guestCount, groupLeader }`. */
  metadata?: Record<string, unknown> | null;
  /** A room's own tax invoice (2026-12-03): the room, and whom it is made out to. */
  roomId?: string | null;
  billToName?: string | null;
};

export type PaymentRecordSummary = {
  id: string;
  amount: string | number;
  paymentDirection: string;
  currency: string;
  receivedAt: string;
  notes?: string | null;
  /** How it was paid (the payload carries every column of the row). */
  paymentMethod?: string | null;
};

export type WriteOffRecordSummary = {
  id: string;
  writtenOffAmount: string | number;
  currency: string;
  reason: string;
  createdAt: string;
};

export type FolioLineSummary = {
  id: string;
  folioId: string;
  lineType: string;
  description: string;
  amount: string | number;
  currency: string;
  chargeDate: string;
  stage: string;
  postedAt: string;
  /** Posted after departure (S9) — a charge the guest's last invoice may not carry. */
  isPostStay?: boolean;
  nightAuditRecordId?: string | null;
  /** Which room this charge belongs to (2026-08-14, per-room folio breakdown). Null = booking-wide. */
  roomId?: string | null;
  /** Which SPACE it belongs to instead (2026-09-09, PMS-237) — a conference room or hall.
   *  A line names a room OR a space, never both (DB check constraint folio_line_target_xor). */
  spaceId?: string | null;
};

/** A conference room / hall this booking holds (2026-09-09, PMS-237) — a charge can name one. */
export type SpaceAllocationSummary = {
  id: string;
  spaceId: string;
  entryId: string;
  state: string;
  space?: { id: string; code: string; name: string; spaceType?: string | null } | null;
};

export type FolioDetail = {
  id: string;
  entryId: string;
  state: string;
  billingModel?: string | null;
  outstandingBalance?: string | number;
  advancePaymentReconciliationComplete?: boolean;
  convertedToLiveAt?: string | null;
  convertedBy?: string | null;
  closedAt?: string | null;
  closedBy?: string | null;
  lines?: FolioLineSummary[];
  invoices?: InvoiceSummary[];
  payments?: PaymentRecordSummary[];
  writeOffRecords?: WriteOffRecordSummary[];
  billingModelTransitions?: Array<{
    id: string;
    segmentId: string;
    fromModel?: string | null;
    toModel: string;
    createdAt: string;
    /** Set when the row moved ONE line; null for a change of the whole bill's payer. */
    folioLineId?: string | null;
    reason?: string | null;
    changeSource?: string | null;
  }>;
};

/** What the guest SAID about paying the advance (2026-08-07) — segment-scoped, advisory. */
export type AdvancePaymentPlanSummary = {
  plan: "FULL" | "PARTIAL" | "INSTALLMENTS";
  balanceDueAt: "BEFORE_CHECKIN" | "AT_CHECKIN" | "AT_CHECKOUT" | null;
  /** ISO deadline of a before-check-in promise (drives the W38 timer + countdown chip). */
  promisedBy: string | null;
  note: string | null;
  setBy: string;
  setAt: string;
  /** Read-time fact: the promised date passed with the money still short. */
  promiseOverdue: boolean;
};

export type RecordedPayment = {
  id: string;
  amount: number;
  method: string | null;
  notes: string | null;
  receivedAt: string;
  stage: string | null;
  recordedByName: string | null;
  canDelete: boolean;
  shutWhy: string | null;
};

export type PaymentStatusSummary = {
  /** Of the advance asked, what the trip's payment covers from another stay's bill (2026-11-09). */
  coveredByTrip?: number;
  satisfied: boolean;
  totalReceived: number;
  requiredAmount: number;
  shortfall: number;
  /** Money alone — true only when received >= required (a credit extension doesn't count). */
  paidInFull?: boolean;
  /** The guest's stated payment plan for this segment, or null when none recorded. */
  paymentPlan?: AdvancePaymentPlanSummary | null;
  /** Whether this person may mark the money reconciled, and who may (the admin console's setting). */
  mayReconcile?: boolean;
  reconcileBy?: string;
  /** The money received, newest first, each saying whether this person may delete it (2026-11-05). */
  recordedPayments?: RecordedPayment[];
  /** Waiting to go back: still on the bill, no longer counted in totalReceived (2026-11-05). */
  refundWaiting?: number;
  /** Money that has gone back. */
  refunded?: number;
  /** Money paid in an earlier pass, and whether the desk still has to answer for it. */
  earlierAdvance?: {
    asked: boolean;
    amount: number;
    payments: Array<{ id: string; amount: number; method: string | null; notes: string | null; receivedAt: string }>;
    paidOn: { id: string; number: string; version: number; sentAt: string | null; stored: boolean } | null;
    answer: { answer: "CARRY" | "REFUND"; answeredAt: string | null } | null;
    refund: {
      id: string;
      status: "WAITING" | "REFUNDED" | "KEPT" | "CANCELLED";
      cause: "RENEGOTIATED" | "LAPSED";
      amountAsked: number;
      refundedAmount: number | null;
      refundMethod: string | null;
      raisedAt: string;
      closedAt: string | null;
      closeNote: string | null;
    } | null;
  };
  /** Every payment so far, oldest first — the installment history. */
  installments?: Array<{ id: string; amount: number; receivedAt: string; stage: string | null; notes?: string | null }>;
  /** Every room of the stay free of charge: Set up asks neither who pays nor about an advance (2026-12-12). */
  freeOfCharge?: boolean;
  creditExtensionActive: boolean;
  ceilingAmount: number | null;
  /** ISO expiry of the credit extension, when the FOM set a time limit (2026-08-01). */
  creditExtensionExpiresAt?: string | null;
  /** True when an extension exists but its clock ran out — it no longer satisfies the condition. */
  creditExtensionExpired?: boolean;
  /** Where requiredAmount came from: set for this booking, the party's own percentage, or nothing asked. */
  requirementSource?: "OPERATOR" | "PARTY" | "RENT" | "NONE";
  /**
   * { mode: "AMOUNT" } or { mode: "PERCENT", percent, baseTotal, quotationId }; from a party, also its name;
   * an apartment's first period of rent (source APARTMENT_RENT, 2026-11-25) carries its plan and the period in words.
   */
  requirementBasis?: {
    mode?: string;
    percent?: number;
    baseTotal?: number;
    quotationId?: string;
    source?: string;
    partyName?: string;
    plan?: "MONTHLY" | "WEEKLY";
    periodWords?: string;
  } | null;
  /**
   * The advance-payment window (2026-08-01): due between proforma dispatch (`opensAt`) and the
   * check-in date (`deadline`). `active` = clock running; `overdue` = check-in passed unpaid.
   */
  advanceWindow?: { opensAt: string | null; deadline: string | null; active: boolean; overdue: boolean } | null;
};

export type CancellationDisclosureSummary = {
  id: string;
  entryId: string;
  noShowTreatmentStatement: string;
  disclosedAt: string;
  /** "SYSTEM" when reaching Set up recorded them (2026-11-05). */
  disclosedBy?: string;
};

export type CommittedHoldSummary = {
  id: string;
  entryId: string;
  roomId?: string | null;
  state: string;
  placedAt: string;
  expiresAt: string;
  commercialJustification?: string;
  releaseReason?: string | null;
};

export type ReservationSummary = {
  id: string;
  entryId: string;
  /** The voucher's own number, VOU-YYYYMMDD-NNNN (2026-10-13). */
  confirmationVoucherNumber?: string | null;
  /** The pass this reservation froze — one per pass. */
  segmentId?: string | null;
  frozenRate: string | number;
  frozenRatePlanId: string;
  frozenBillingModel: string;
  frozenCheckInDate: string;
  frozenCheckOutDate: string;
  frozenGuestCount: number;
  frozenInclusions?: unknown;
  frozenCancellationTerms?: unknown;
  /** The S4 snapshot of the commercial terms — carries `roomCompositions` on composition
   *  bookings; the desk's seating falls back to it when the current segment's quote has none. */
  frozenCommercialTerms?: Record<string, unknown> | null;
  creditCeilingIfExtended?: string | number | null;
  confirmedAt: string;
  confirmedBy: string;
  confirmationVoucherSent: boolean;
  // Confirmation-voucher PDF artifact (write-once, checksum-signed). Returned by the entry-detail
  // endpoint (reservation scalars); null until the PDF has been rendered at least once.
  confirmationVoucherStorageKey?: string | null;
  confirmationVoucherChecksum?: string | null;
  confirmationVoucherChecksumAlgo?: string | null;
  confirmationVoucherRenderedAt?: string | null;
  confirmationVoucherRenderedBy?: string | null;
};

export type HandoffSummary = {
  id: string;
  entryId: string;
  handoffType: string;
  state: string;
  stageContext?: string | null;
  fromRole: string;
  toRole: string;
  assignedAt?: string | null;
  acceptedAt?: string | null;
  fulfilledAt?: string | null;
  closedAt?: string | null;
  slaDeadlineAt?: string | null;
  deficientConditionStatus?: string | null;
  isAutoFulfilled?: boolean;
  /** What closed it — the after-stay handoff carries `resolutionBasis` and, when the system closed it, `autoRecorded`. */
  fulfilmentEvidence?: Record<string, unknown> | null;
  rejectedAt?: string | null;
};

export type VipArrivalNotificationSummary = {
  id: string;
  entryId: string;
  guestProfileId: string;
  vipTier: string;
  roomNumber: string;
  checkInInitiatedAt: string;
  createdAt: string;
};

export type PreArrivalTaskSummary = {
  id: string;
  entryId: string;
  taskType: string;
  status: string;
  targetDate?: string | null;
  waivedReason?: string | null;
  completedAt?: string | null;
};

export type DeficientConditionSummary = {
  id: string;
  roomId: string;
  category: string;
  description: string;
  status: string;
  detectedAt: string;
  resolutionDeadline: string;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  resolutionNotes?: string | null;
};

export type DisputeSummary = {
  id: string;
  entryId: string;
  folioId: string;
  title: string;
  description?: string | null;
  status: string;
  openedAt: string;
  updatedAt?: string;
};

export type RoomAssignmentSummary = {
  id: string;
  entryId: string;
  roomId: string;
  /** Date-scoped assignment window (multi-room / per-night bookings). Null for whole-stay. */
  startDate?: string | null;
  endDate?: string | null;
  deficientAtAssignment?: boolean;
  acknowledgementActorId?: string | null;
  acknowledgementAt?: string | null;
  /** Per-room key lifecycle (2026-08-14): issued on the day the guest enters THIS room;
   *  a mid-stay room change swaps keys (return old → issue new, backend hard gate). */
  keyIssuedAt?: string | null;
  keyIssuedBy?: string | null;
  keyReturnedAt?: string | null;
  keyReturnedBy?: string | null;
  /** Declared lost — at Stay or the S8 key return — and no longer out with the guest. */
  keyLostAt?: string | null;
  keyLostBy?: string | null;
  /** What happened to it, asked room by room (2026-10-30). */
  keyLostNote?: string | null;
  room?: {
    id: string;
    roomNumber: string;
    physicalState?: string;
    currentClaimState?: string;
    expectedReadyAt?: string | null;
    deficientConditionRecords?: DeficientConditionSummary[];
  };
  // Per-room composition (Phase A of per-room track, 2026-07-27). Populated when the
  // quotation was built via per-room composition; null on legacy bookings.
  occupantCount?: number | null;
  adultCount?: number | null;
  cnb6To10Count?: number | null;
  cnbUnder6Count?: number | null;
  extraBedCount?: number | null;
  mealPlanCpCount?: number;
  mealPlanMaplCount?: number;
  mealPlanMapdCount?: number;
  mealPlanApCount?: number;
  mealPlanOthersCount?: number;
  othersBreakfastPax?: number | null;
  othersLunchPax?: number | null;
  othersDinnerPax?: number | null;
  negotiatedRoomRate?: string | number | null;
  negotiatedExtraBedRate?: string | number | null;
  negotiatedBreakfastRate?: string | number | null;
  negotiatedLunchRate?: string | number | null;
  negotiatedDinnerRate?: string | number | null;
  ratePackageId?: string | null;
  serviceChargeApplies?: boolean;
  gstApplies?: boolean;
  isFoc?: boolean;
  frozenSubtotal?: string | number | null;
  frozenTotal?: string | number | null;
};

export type KeyReturnSummary = {
  id: string;
  entryId: string;
  roomId: string;
  keyCountIssued: number;
  keyCountReturned: number;
  /** Keys declared lost at the return (2026-10-26), and which rooms' they were. */
  keyCountLost?: number;
  lostRoomIds?: string[];
  countReconciled: boolean;
  reconciliationNote?: string | null;
  returnedAt: string;
};

export type RoomInspectionSummary = {
  id: string;
  entryId: string;
  roomId: string;
  inspectedAt: string;
  isDeferred: boolean;
  deficientFlagStatus: string;
  damageFound: boolean;
  damageNotes?: string | null;
};

export type AgentProfileSummary = {
  id: string;
  displayName?: string | null;
  commissionRate?: string | number | null;
  commissionBasis?: string | null;
};

export type CommissionDueSummary = {
  id: string;
  entryId: string;
  agentProfileId: string;
  commissionRate?: string | number | null;
  commissionBasis?: string | null;
  calculatedAmount?: string | number | null;
  currency: string;
  status: string;
  createdAt: string;
};

export type FollowUpTaskSummary = {
  id: string;
  entryId: string;
  dueAt: string;
  completedAt?: string | null;
  notes?: string | null;
  createdAt: string;
};

export type NoShowDeterminationSummary = {
  id: string;
  entryId: string;
  determinationPath: string;
  decisionReason?: string | null;
  createdAt: string;
};

/**
 * What a booking split off another carried (2026-10-14): read by each step to fill itself in as the
 * booking reaches it — never enforced; every step still asks and checks as for any booking.
 */
export type EntryCarryOver = {
  fromEntryId: string;
  fromInquiryId: string;
  at: string;
  reason: string;
  target: "SAME_ENQUIRY" | "NEW_ENQUIRY";
  rooms: Array<{ fromRoomId: string; fromRoomNumber: string; roomId: string; roomNumber: string; priceMode: "KEEP" | "NEW_DATES" }>;
  /** The rooms' rows, on their new rooms — the Negotiation table's starting point. */
  compositions: unknown[];
  discount: { discountPercent?: number; discountAmount?: number; discountBasis?: string } | null;
  billingModel: string | null;
  cancellation: { noShowTreatmentStatement: string; disclosedTerms?: unknown } | null;
  guestAgreedNote?: string | null;
};

export type EntryDetail = EntryListItem & {
  /** ROOMS for a stay; EVENT for a hall and its meals and refreshments (2026-12-10). */
  kind?: "ROOMS" | "EVENT";
  eventBooking?: { entryId: string; title: string; people: number; needs: string | null; teamNotes: string | null; orderVersion: number } | null;
  /** The booking these rooms were split off (2026-10-14) — a soft link. */
  splitFromEntryId?: string | null;
  carryOver?: EntryCarryOver | null;
  /** The stay of this enquiry this one copies, until it is priced or changed by hand (2026-11-03). */
  followsEntryId?: string | null;
  /** "Same as this stay": worked in one table with that stay at Negotiation (2026-11-09). */
  sameSetupAs?: string | null;
  /** Who is arriving / who booked it — the booking's own contact (the agency's person on an agency booking). */
  contactPersonName?: string | null;
  contactPersonPhone?: string | null;
  /**
   * How long THIS booking's committed hold runs, when the desk set it itself (2026-09-25).
   * Null = the house window from the admin console. Remembered on the booking, so a hold placed
   * again later runs to the same moment.
   */
  holdExpiresAtOverride?: string | null;
  holdExpiryOverrideSetBy?: string | null;
  holdExpiryOverrideSetAt?: string | null;
  reservation?: ReservationSummary | null;
  /** Every confirmation's voucher, newest first — each re-confirmation is a new voucher (2026-10-13). */
  reservations?: Array<{
    id: string;
    segmentId: string | null;
    confirmedAt: string;
    confirmationVoucherNumber: string | null;
    confirmationVoucherStorageKey: string | null;
  }>;
  folio?: FolioDetail | null;
  cancellationDisclosure?: CancellationDisclosureSummary | null;
  committedHold?: CommittedHoldSummary | null;
  creditCeilingTier2AcknowledgedAt?: string | null;
  handoffs?: HandoffSummary[];
  preArrivalTasks?: PreArrivalTaskSummary[];
  roomAssignments?: RoomAssignmentSummary[];
  /** The conference rooms / halls this booking holds (2026-09-09, PMS-237). */
  spaceAllocations?: SpaceAllocationSummary[];
  availabilityConfigs?: AvailabilityConfigSummary[];
  segments?: SegmentSummary[];
  /** The open dwell record — when the booking entered its current step (2026-09-29). */
  stageDwellRecords?: Array<{ stage: string; enteredAt: string; mode: string }>;
  quotations?: QuotationSummary[];
  speculativeHolds?: SpeculativeHoldSummary[];
  /**
   * Configuration changes prepared at the desk that need the FOM (2026-09-30), newest first.
   * `REQUESTED` is the one waiting; the rest are history the card prints under it.
   */
  negotiationAmendmentRequests?: Array<{
    id: string;
    state: "REQUESTED" | "APPROVED" | "REJECTED" | "WITHDRAWN" | "SUPERSEDED";
    summary: string;
    reason: string;
    requestedBy: string;
    requestedAt: string;
    decidedBy?: string | null;
    decidedAt?: string | null;
    decisionNote?: string | null;
    appliedAmendmentId?: string | null;
  }>;
  vipArrivalNotifications?: VipArrivalNotificationSummary[];
  disputes?: DisputeSummary[];
  keyReturnRecords?: KeyReturnSummary[];
  roomInspectionRecords?: RoomInspectionSummary[];
  commissionDueRecords?: CommissionDueSummary[];
  followUpTasks?: FollowUpTaskSummary[];
  noShowDetermination?: NoShowDeterminationSummary | null;
  inquiry?: {
    /** The enquiry's own number — the trip's file number when it holds more than one stay. */
    id?: string;
    notes?: string | null;
    /**
     * Every stay of this trip (2026-09-25), oldest first. A return stay is a second booking under
     * the same enquiry, so this is how each booking knows about the other.
     */
    entries?: TripStaySummary[] | null;
    /** Who called (2026-10-12): the caller is recorded on the enquiry; the guest is named at Wrap up. */
    callerTitle?: string | null;
    callerFirstName?: string | null;
    callerLastName?: string | null;
    callerPhone?: string | null;
    callerEmail?: string | null;
    callerOnWhatsApp?: boolean | null;
    /** The desk's own note to tell same-named guests apart — "BOLD/MOA" (2026-11-25). Never on a paper. */
    deskTag?: string | null;
    /** The agency's or company's own person, kept here once a guest is named (2026-11-03). */
    partyContactName?: string | null;
    partyContactPhone?: string | null;
    partyContactEmail?: string | null;
    ratePackageId?: string | null;
    /** Every package chosen, the primary first (2026-11-13). */
    ratePackageIds?: string[] | null;
    corporateClientRef?: string | null;
    /** The company gave no PO (2026-12-10) — the PO is asked before the company's bill, not at Inquiry. */
    corporateClientRefNoneAt?: string | null;
    /** Every contact person on the enquiry, first one first (2026-11-05). Null on one from before. */
    partyContacts?: Array<{ title?: string | null; name: string; phone?: string | null; email?: string | null }> | null;
    guestProfileId?: string | null;
    /** Full Inquiry scalars come through the entry include; declared as needed. */
    sourceChannel?: string | null;
    /** How the guest came in (WALK_IN · DIRECT_VOICE · DIRECT_ONLINE · OTA · TRAVEL_AGENT · CORPORATE · GROUP_MICE). */
    cameInAs?: string | null;
    travelAgentId?: string | null;
    corporateAccountId?: string | null;
    /** Who booked (2026-09-29): the agency or the company with its own contact, off the entry payload. */
    travelAgent?: BookingPartySummary | null;
    corporateAccount?: BookingPartySummary | null;
    agentProfile?: AgentProfileSummary | null;
    /** "The same booking twice?" still to answer (2026-11-24); empty when none. */
    duplicateFlags?: Array<{ id: string }>;
    /** The guest's own email the papers reply inside (2026-11-12); null when none was linked. */
    emailThreadMessageId?: string | null;
    emailThreadSubject?: string | null;
    emailThreadFrom?: string | null;
    emailThreadFromName?: string | null;
    emailThreadReceivedAt?: string | null;
  } | null;
  closedAt?: string | null;
  closedBy?: string | null;
  /** How it ended, and what was said (2026-10-01) — see `endingOf` in lib/ds/status.ts. */
  closedAs?: string | null;
  closedReason?: string | null;
  walkInCompressed?: boolean;
  keysIssuedCount?: number | null;
  keysIssuedAt?: string | null;
  registrationCompletedAt?: string | null;
  /** Early departure (2026-08-22, Policy 36): the day the guest actually left when the stay was shortened. */
  actualCheckOutDate?: string | null;
  earlyDeparture?: EarlyDepartureSummary | null;
  /** Rooms that left the stay before its end — taken off, or leaving early (2026-11-28). */
  roomDepartures?: Array<{ id: string; roomId: string; roomNumber: string; departureDate: string; state: string; kind: string; feeBasis?: { guestsOfItsOwn?: boolean } | null }>;
};

/** One stay of a trip — the enquiry's other bookings, carried on every booking's payload. */
export type BookingPartySummary = {
  id: string;
  displayName: string;
  contactNumbers: string[];
  contactEmail: string | null;
  /** The party's people on file, for "Add another contact" (2026-11-05). */
  coordinators?: Array<{ title?: string | null; name: string; phone?: string | null; email?: string | null }> | null;
  contractRefs?: string[] | null;
};

export type TripStaySummary = {
  id: string;
  updatedAt?: string | null;
  checkInDate?: string | null;
  checkOutDate?: string | null;
  currentStage?: string | null;
  status?: string | null;
  numberOfRooms?: number | null;
  /** ROOMS for a stay; EVENT for an event booking on the same enquiry (2026-12-10). */
  kind?: "ROOMS" | "EVENT";
  eventBooking?: { title: string; people: number } | null;
};

/** The one record of a stay shortened at the desk (2026-08-22) — rides on the entry payload. */
export type EarlyDepartureSummary = {
  id: string;
  entryId: string;
  originalCheckOutDate: string;
  departureDate: string;
  bookedNights: number;
  sleptNights: number;
  unstayedNights: number;
  forgoneRoomSubtotal: string | number;
  forgoneRoomTotal: string | number;
  feeAmount: string | number;
  feeWaived: boolean;
  feeFolioLineId?: string | null;
  reason: string;
  recordedAt: string;
  recordedBy: string;
  recordedByLevel: string;
};

export type ListResponse<T> = {
  items: T[];
  count: number;
};
