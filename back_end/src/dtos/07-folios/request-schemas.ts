import { z } from "zod";

export const recordFolioPaymentRequestSchema = z.object({
  entryId: z.string().min(1),
  amount: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "amount must be positive"),
  notes: z.string().optional(),
  /** How the money came — cash, QR, a transfer (2026-09-18). Omitted keeps the column's CASH default. */
  paymentMethod: z.string().trim().min(1).max(40).optional(),
  /** The bank and its journal number, for a card, QR, transfer or remittance (2026-11-12). */
  bankName: z.string().trim().max(80).optional(),
  journalNumber: z.string().trim().max(60).optional(),
});
export type RecordFolioPaymentRequestDto = z.infer<typeof recordFolioPaymentRequestSchema>;

export const issueProformaInvoiceRequestSchema = z.object({
  entryId: z.string().min(1),
  templateKey: z.string().optional(),
  /**
   * Split-billing bucket (Phase 3, 2026-07-25). At S8/S9 this tags the new FINAL invoice
   * with a specific `billingModel` so the PDF renderer only includes matching folio lines
   * and downstream settlement scopes payments per-bucket. Ignored at S3 (proforma is always
   * whole-folio at fixation time). Omit to fall back to legacy whole-folio behaviour.
   */
  billingModel: z.string().optional(),
});
export type IssueProformaInvoiceRequestDto = z.infer<typeof issueProformaInvoiceRequestSchema>;

export const advancePaymentReconcileRequestSchema = z.object({
  entryId: z.string().min(1),
  note: z.string().optional(),
});
export type AdvancePaymentReconcileRequestDto = z.infer<typeof advancePaymentReconcileRequestSchema>;

export const recordCreditExtensionRequestSchema = z
  .object({
    ceilingAmount: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "ceilingAmount must be positive"),
    reason: z.string().min(1),
    /**
     * Optional time limit (2026-08-01): the extension stops satisfying the advance-payment
     * condition this many hours after approval. Omit/null = no expiry.
     */
    validForHours: z.coerce
      .number()
      .refine((n) => Number.isFinite(n) && n > 0, "validForHours must be positive")
      .optional()
      .nullable(),
    /**
     * Absolute expiry (2026-08-07) — lets the desk align the extension's clock with the
     * guest's payment promise (promised date / check-in / check-out). Wins over validForHours.
     */
    validUntil: z.string().datetime({ offset: true }).optional().nullable(),
  })
  .refine((b) => !(b.validForHours != null && b.validUntil != null), {
    message: "Give the credit's end as hours or as a date, not both",
  });
export type RecordCreditExtensionRequestDto = z.infer<typeof recordCreditExtensionRequestSchema>;

/**
 * The guest's stated advance payment plan (2026-08-07), captured with their answer to the
 * proforma: FULL (whole amount at once), PARTIAL (part now, rest later), INSTALLMENTS
 * (several payments) — plus WHEN the remainder is coming. BEFORE_CHECKIN carries the promised
 * date and arms the W38 deadline timer; AT_CHECKIN / AT_CHECKOUT need no date (the stage is
 * the deadline). CLEAR wipes the plan.
 */
export const setAdvancePaymentPlanRequestSchema = z
  .object({
    plan: z.enum(["FULL", "PARTIAL", "INSTALLMENTS", "CLEAR"]),
    // AT_CHECKOUT removed 2026-08-08 (operator ruling): the advance settles before or at
    // check-in — check-out money is ordinary folio settlement. Stored legacy plans keep the
    // value read-side; new writes are refused here and in the service.
    balanceDueAt: z.enum(["BEFORE_CHECKIN", "AT_CHECKIN"]).optional().nullable(),
    promisedBy: z.string().datetime({ offset: true }).optional().nullable(),
    note: z.string().max(500).optional().nullable(),
  })
  // Only a plan with a REMAINDER must state its timing. FULL may state it too (2026-08-19: the
  // guest paying the whole amount "on Friday" — the date arms the same W38 promise clock) or
  // leave it empty, which means they are paying now.
  .refine((b) => (b.plan === "PARTIAL" || b.plan === "INSTALLMENTS" ? b.balanceDueAt != null : true), {
    message: "Say when the remainder is coming: before check-in, or at check-in",
  })
  .refine((b) => (b.balanceDueAt === "BEFORE_CHECKIN" ? b.promisedBy != null : true), {
    message: "A before-check-in promise needs the date the guest gave",
  })
  .refine((b) => (b.promisedBy != null ? b.balanceDueAt === "BEFORE_CHECKIN" : true), {
    message: "A promised date goes with paying before check-in — pick that, or take the date off",
  });
export type SetAdvancePaymentPlanRequestDto = z.infer<typeof setAdvancePaymentPlanRequestSchema>;

/**
 * Operator-set advance requirement (2026-08-01): how much the guest has to pay before the
 * booking confirms — a flat amount, a percentage of the operative quotation's total
 * (converted server-side), or CLEAR to fall back to the configured thresholds.
 */
export const setAdvanceRequirementRequestSchema = z
  .object({
    mode: z.enum(["AMOUNT", "PERCENT", "CLEAR"]),
    amount: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "amount must be positive").optional(),
    percent: z.coerce
      .number()
      .refine((n) => Number.isFinite(n) && n > 0 && n <= 100, "The percentage is from above 0 up to 100")
      .optional(),
  })
  .refine((b) => (b.mode === "AMOUNT" ? b.amount != null : true), { message: "Type the amount" })
  .refine((b) => (b.mode === "PERCENT" ? b.percent != null : true), { message: "Type the percentage" });
export type SetAdvanceRequirementRequestDto = z.infer<typeof setAdvanceRequirementRequestSchema>;

/**
 * The advance in one act (2026-10-28): the amount asked, how the guest will pay, or both — saved
 * together so the proforma, which prints both, is issued again once.
 */
export const setAdvanceTermsRequestSchema = z
  .object({
    requirement: setAdvanceRequirementRequestSchema.optional(),
    plan: setAdvancePaymentPlanRequestSchema.optional(),
  })
  .refine((b) => b.requirement != null || b.plan != null, { message: "Give the amount asked, how the guest will pay, or both" });
export type SetAdvanceTermsRequestDto = z.infer<typeof setAdvanceTermsRequestSchema>;

/** Same route serves S7 charges and S9 post-stay charges; only `entryId` is universally required before stage split. */
export const postFolioChargesBodySchema = z
  .object({
    entryId: z.string().min(1),
    lineType: z.string().optional(),
    description: z.string().optional(),
    amount: z.coerce.number().optional(),
    currency: z.string().optional(),
    chargeDate: z.string().optional(),
    postedAt: z.string().optional(),
    isPostStay: z.boolean().optional(),
    /** Per-room folio attribution (2026-08-14) — optional; must be a room of this booking. */
    roomId: z.string().optional(),
    /** Per-space attribution (2026-09-09, PMS-237) — a conference hall's own charges. Mutually exclusive with roomId. */
    spaceId: z.string().optional(),
  })
  .passthrough();
export type PostFolioChargesBodyDto = z.infer<typeof postFolioChargesBodySchema>;
export type PostFolioChargeRequestDto = PostFolioChargesBodyDto;

export const correctFolioChargeRequestSchema = z
  .object({
    entryId: z.string().min(1),
    originalFolioLineId: z.string().min(1),
    reason: z.string().min(1),
    /** Signed delta added as a new line (e.g. −50 to reduce an 800 charge). */
    correctionAmount: z.coerce.number().optional(),
    /** Target net for the original charge line; server computes the delta. Preferred over correctionAmount. */
    correctToAmount: z.coerce.number().optional(),
    correctionDate: z.string().min(1),
  })
  .superRefine((v, ctx) => {
    const hasDelta =
      v.correctionAmount != null && Number.isFinite(v.correctionAmount) && v.correctionAmount !== 0;
    const hasTarget = v.correctToAmount != null && Number.isFinite(v.correctToAmount);
    if (hasDelta && hasTarget) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Give the correction as a change or as the new amount, not both",
      });
      return;
    }
    if (!hasDelta && !hasTarget) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Give the correction: how much to change the charge by, or its new amount",
      });
    }
  });
export type CorrectFolioChargeRequestDto = z.infer<typeof correctFolioChargeRequestSchema>;

/**
 * Money against ONE slice of the folio — a room or a space (2026-09-09, PMS-237). The XOR is
 * refined here AND re-checked in the service, same as the charge body: a caller must never be
 * able to reach a DB constraint violation instead of a sentence.
 */
export const recordTargetPaymentRequestSchema = z
  .object({
    entryId: z.string().min(1),
    roomId: z.string().min(1).optional(),
    spaceId: z.string().min(1).optional(),
    // Zero is legal since 2026-09-11 — "the advance covers this room, the guest hands over
    // nothing" is a real settlement. The service refuses a call where BOTH cash and advance
    // are zero, which is the case that actually means nothing.
    amount: z.coerce.number().refine((n) => Number.isFinite(n) && n >= 0, "amount cannot be negative"),
    paymentMethod: z.string().min(1).max(40).optional(),
    paymentVerificationRef: z.string().min(1).max(120).optional(),
    bankName: z.string().trim().max(80).optional(),
    journalNumber: z.string().trim().max(60).optional(),
    notes: z.string().max(500).optional(),
    /** Is this room's guest still here? Only meaningful with roomId; see the service. */
    roomStatus: z.enum(["STILL_STAYING", "LEFT"]).optional(),
    departureReason: z.string().min(1).max(300).optional(),
    /**
     * Draw on the advance for this slice (2026-09-11). PERCENT/AMOUNT need `value`; ALL must
     * not carry one, so "use all of it" can never be read as "use 0".
     */
    advanceApplication: z
      .object({
        mode: z.enum(["ALL", "PERCENT", "AMOUNT"]),
        value: z.coerce.number().positive().optional(),
        reason: z.string().min(1).max(300).optional(),
      })
      .refine((a) => a.mode === "ALL" || a.value != null, {
        message: "Say how much of the advance to use",
        path: ["value"],
      })
      .refine((a) => a.mode !== "ALL" || a.value == null, {
        message: "\"All of the advance\" takes no amount — take the figure off, or pick another way",
        path: ["value"],
      })
      .refine((a) => a.mode !== "PERCENT" || (a.value! > 0 && a.value! <= 100), {
        message: "The share of the advance is from 0 to 100%",
        path: ["value"],
      })
      .optional(),
  })
  .refine((v) => !(v.roomStatus && !v.roomId), {
    message: "Only a room can be marked still staying or left — pick the room",
    path: ["roomStatus"],
  })
  .refine((v) => !(v.advanceApplication && !v.roomId && !v.spaceId), {
    message: "Pick the room or hall the advance goes against",
    path: ["advanceApplication"],
  })
  .refine((v) => !(v.roomId && v.spaceId), {
    message: "A payment is for a room or a hall, not both — take one off",
    path: ["spaceId"],
  });
export type RecordTargetPaymentRequestDto = z.infer<typeof recordTargetPaymentRequestSchema>;

export const postCreditNoteRequestSchema = z.object({
  entryId: z.string().min(1),
  description: z.string().min(1),
  amount: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "amount must be positive"),
  currency: z.string().optional(),
  creditDate: z.string().min(1),
  /** Per-room folio attribution (2026-08-14) — optional; must be a room of this booking. */
  roomId: z.string().optional(),
  /** Per-space attribution (2026-09-09, PMS-237) — a conference hall's own charges. Mutually exclusive with roomId. */
  spaceId: z.string().optional(),
});
export type PostCreditNoteRequestDto = z.infer<typeof postCreditNoteRequestSchema>;

export const initiateSettlementRequestSchema = z.object({
  settlementMethod: z.string().min(1),
  billingModelConfirmation: z.string().min(1),
  /**
   * Split-billing target bucket (Phase 3, 2026-07-25). When present, settlement scopes to
   * ONLY the folio lines with this `billingModel`; a per-bucket invoice + per-bucket payment
   * are produced. When omitted → legacy whole-folio behaviour (uses `folio.billingModel`).
   * The value must match one of the folio's line-level `billingModel` values.
   */
  billingModel: z.string().optional(),
  paymentVerificationRef: z.string().optional(),
  /** The bank and its journal number, for a card, QR, transfer or remittance (2026-11-12). */
  bankName: z.string().trim().max(80).optional(),
  journalNumber: z.string().trim().max(60).optional(),
  partialAmount: z.coerce.number().optional(),
  fomAcknowledgementRef: z.string().optional(),
  nightAuditFomAcknowledgementRef: z.string().optional(),
  voucherAmount: z.coerce.number().optional(),
  /** Where the invoice a direct bill / voucher shortfall issues is emailed (2026-09-18). */
  invoiceDispatchedTo: z.string().trim().max(320).optional(),
  holdInvoicesForDesk: z.boolean().optional(),
});
export type InitiateSettlementRequestDto = z.infer<typeof initiateSettlementRequestSchema>;

/** Interim payment request at S7 (2026-08-21): the ask as a % or a Nu amount of the projected total. */
export const createInterimPaymentRequestSchema = z
  .object({
    askMode: z.enum(["PERCENT", "AMOUNT"]),
    askValue: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "askValue must be positive"),
    note: z.string().trim().max(500).optional(),
    /** When the money is expected (ISO datetime, ahead of now). Omitted = the `interimPayment.reminder` default. */
    dueBy: z.string().trim().min(10).max(40).optional(),
  })
  .refine((v) => v.askMode !== "PERCENT" || v.askValue <= 100, { message: "A percentage is at most 100" });
export type CreateInterimPaymentRequestDto = z.infer<typeof createInterimPaymentRequestSchema>;

/** Move an interim bill's due-by (2026-08-22) — re-arms the W41 reminder clock. */
export const setInterimDueByRequestSchema = z.object({
  dueBy: z.string().trim().min(10).max(40),
});
export type SetInterimDueByRequestDto = z.infer<typeof setInterimDueByRequestSchema>;

/** The guest's promise on an interim bill (2026-08-22): paying at the desk, or by a dated time. */
export const interimPaymentPromiseRequestSchema = z
  .object({
    kind: z.enum(["NOW", "BY_DATE"]),
    promisedBy: z.string().trim().min(10).max(40).optional(),
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.kind !== "BY_DATE" || !!v.promisedBy, { message: "Pick the date and time the guest promised" });
export type InterimPaymentPromiseRequestDto = z.infer<typeof interimPaymentPromiseRequestSchema>;

export const recordInterimPaymentRequestSchema = z.object({
  amount: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "amount must be positive"),
  paymentMethod: z.string().trim().max(40).optional(),
  /** The bank and its journal number, for a card, QR, transfer or remittance (2026-11-12). */
  bankName: z.string().trim().max(80).optional(),
  journalNumber: z.string().trim().max(60).optional(),
  notes: z.string().trim().max(500).optional(),
});
export type RecordInterimPaymentRequestDto = z.infer<typeof recordInterimPaymentRequestSchema>;

/** Money a guest paid above the bill, given back (2026-09-18). */
export const recordFolioRefundRequestSchema = z.object({
  amount: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "amount must be positive"),
  paymentMethod: z.string().trim().min(1).max(40),
  reference: z.string().trim().max(120).optional(),
  /** The bank and its journal number, for a card, QR, transfer or remittance (2026-11-12). */
  bankName: z.string().trim().max(80).optional(),
  journalNumber: z.string().trim().max(60).optional(),
  reason: z.string().trim().min(1).max(500),
  /** Whose share it goes back from (2026-11-26). Left out: the bill as a whole. */
  billingModel: z.string().trim().max(40).optional(),
});
export type RecordFolioRefundRequestDto = z.infer<typeof recordFolioRefundRequestSchema>;

/** An advance from an earlier pass: on the new proforma, or refunded (2026-11-05). */
export const answerEarlierAdvanceRequestSchema = z.object({
  answer: z.enum(["CARRY", "REFUND"]),
  note: z.string().trim().max(1000).nullable().optional(),
});

/** Money going back, as the FOM or GM made it. Bank details are required by the service unless cash. */
export const recordRefundRequestSchema = z.object({
  method: z.enum(["CASH", "BANK_TRANSFER", "CARD", "MOBILE_PAYMENT"]),
  amount: z.number().positive(),
  bankName: z.string().trim().max(120).nullable().optional(),
  accountNumber: z.string().trim().max(60).nullable().optional(),
  journalNumber: z.string().trim().max(60).nullable().optional(),
  note: z.string().trim().max(1000).nullable().optional(),
});

export const keepRefundRequestSchema = z.object({
  reason: z.string().trim().min(1, "Say why the money is not going back").max(1000),
});

export const dispatchInvoiceRequestSchema = z.object({
  dispatchedTo: z.string().optional(),
  /** EMAIL (the default) emails it; WHATSAPP records it as sent on WhatsApp to the number in
   *  `dispatchedTo`, and emails nothing (2026-11-10). */
  channel: z.enum(["EMAIL", "WHATSAPP"]).optional(),
  /** A proforma sent with every night named, instead of a run as its first and last (2026-10-30). */
  nightsEach: z.boolean().optional(),
  /** A proforma sent WITH the room types on an agency's or a company's booking (2026-11-13, lib/paper-room-types.ts). */
  showRoomTypes: z.boolean().optional(),
  /** Send it again (2026-12-03): an invoice already sent goes out again — the same stored paper. */
  again: z.boolean().optional(),
});
export type DispatchInvoiceRequestDto = z.infer<typeof dispatchInvoiceRequestSchema>;

export const recordInvoicePaymentEventRequestSchema = z.object({
  nextState: z.enum(["PAYMENT_TRACKED", "RECONCILED"]),
  paymentRef: z.string().optional(),
  // SIG-S9 §8.6 payload (kept optional for backward compatibility with earlier tests).
  amount: z.coerce.number().optional(),
  paymentMethod: z.string().optional(),
  receivedAt: z.string().optional(),
  referenceNumber: z.string().optional(),
  proofAttachmentId: z.string().optional(),
  /** The bank and its journal number, for a card, QR, transfer or remittance (2026-11-12). */
  bankName: z.string().trim().max(80).optional(),
  journalNumber: z.string().trim().max(60).optional(),
});
export type RecordInvoicePaymentEventRequestDto = z.infer<typeof recordInvoicePaymentEventRequestSchema>;

export const writeOffOutstandingBalanceRequestSchema = z.object({
  amount: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "amount must be positive"),
  // Leave semantic enforcement to policy (`WRITE_OFF_REASON_REQUIRED`) for consistent 409 behaviour.
  reason: z.string(),
});
export type WriteOffOutstandingBalanceRequestDto = z.infer<typeof writeOffOutstandingBalanceRequestSchema>;

export const postStayChargeRequestSchema = z.object({
  entryId: z.string().min(1),
  lineType: z.string().min(1),
  description: z.string().min(1),
  amount: z.coerce.number(),
  currency: z.string().optional(),
  postedAt: z.string().min(1),
  isPostStay: z.literal(true),
});
export type PostStayChargeRequestDto = z.infer<typeof postStayChargeRequestSchema>;

// ─── Split-billing (Phase 2) ────────────────────────────────────────────────────
// Values must match `SPLIT_BILLING_ALLOWED_VALUES` in the policy file. Kept as a plain
// string enum here to avoid an import cycle between DTOs and services; the service
// re-validates via `enforceSplitBillingValueAllowed`.
const splitBillingModelSchema = z.enum(["GUEST_PAY", "DIRECT_BILL", "GOVERNMENT"]);
const folioLineTypeSchema = z.enum(["ROOM_CHARGE", "F_AND_B", "SERVICE", "OTHER", "CREDIT_NOTE"]);

/**
 * Update the folio's per-line-type default map. Partial — only the keys you send get merged
 * into the existing map. `reason` is optional (defaults update is a system-level operator
 * choice, not tied to a specific guest event).
 */
export const updateBillingModelDefaultsRequestSchema = z.object({
  defaults: z.record(folioLineTypeSchema, splitBillingModelSchema).refine(
    (obj) => Object.keys(obj).length > 0,
    "At least one line-type default must be supplied",
  ),
  reason: z.string().optional(),
});
export type UpdateBillingModelDefaultsRequestDto = z.infer<typeof updateBillingModelDefaultsRequestSchema>;

/** Reassign ONE folio line to a different billing model. `reason` mandatory — this is a
 *  per-line override with money implications; audit trail requires context. */
export const reassignFolioLineBillingModelRequestSchema = z.object({
  billingModel: splitBillingModelSchema,
  reason: z.string().min(1, "reason is required"),
});
export type ReassignFolioLineBillingModelRequestDto = z.infer<typeof reassignFolioLineBillingModelRequestSchema>;

/** Reassign many folio lines at once. Same reason required; applies to all updates in this
 *  batch (typical use: "agent agreed to cover F&B — flip all F_AND_B lines for this stay"). */
export const reassignFolioLinesBulkRequestSchema = z.object({
  updates: z
    .array(
      z.object({
        folioLineId: z.string().min(1),
        billingModel: splitBillingModelSchema,
      }),
    )
    .min(1, "At least one update is required"),
  reason: z.string().min(1, "reason is required"),
});
export type ReassignFolioLinesBulkRequestDto = z.infer<typeof reassignFolioLinesBulkRequestSchema>;

export const deleteFolioPaymentRequestSchema = z.object({
  entryId: z.string().min(1),
  reason: z.string().trim().min(1, "Say why the payment is being deleted").max(500),
});
