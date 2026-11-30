import { z } from "zod";

export const createGuestProfileRequestSchema = z
  .object({
    title: z.string().trim().max(20).nullable().optional(),
    /** One name, as the desk asks it (2026-11-05); the service splits it. */
    name: z.string().trim().min(1).max(160).optional(),
    firstName: z.string().trim().min(1).optional(),
    /** Optional: some people have one name (2026-11-05). */
    lastName: z.string().trim().optional(),
    email: z.string().trim().optional(),
    phone: z.string().trim().optional(),
    nationality: z.string().trim().optional(),
    clientTier: z.string().trim().optional(),
  })
  .refine((data) => !!(data.name || data.firstName), { message: "The guest's name is needed", path: ["name"] })
  .refine((data) => !data.email || z.string().email().safeParse(data.email).success, {
    message: "That email does not read as an email address",
    path: ["email"],
  });
export type CreateGuestProfileRequestDto = z.infer<typeof createGuestProfileRequestSchema>;

/** Wrap up at Inquiry (2026-10-10): a phone or email the guest gave once rooms were chosen. */
export const addGuestProfileContactRequestSchema = z
  .object({
    phone: z.string().trim().max(40).optional().nullable(),
    email: z.string().trim().max(200).optional().nullable(),
    entryId: z.string().trim().max(64).optional().nullable(),
  })
  .refine((d) => !!d.phone || !!d.email, { message: "Give the phone, the email, or both" })
  .refine((d) => !d.email || z.string().email().safeParse(d.email).success, {
    message: "That email does not read as an email address",
    path: ["email"],
  });
export type AddGuestProfileContactRequestDto = z.infer<typeof addGuestProfileContactRequestSchema>;

export const searchGuestProfilesQuerySchema = z.object({
  q: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});
export type SearchGuestProfilesQueryDto = z.infer<typeof searchGuestProfilesQuerySchema>;

/** Arrival guest-detail table (2026-08-10): typed details for ONE party member. Everything
 *  but the slot key is optional — the operator fills what the document shows. */
export const saveGuestIdentityDetailRequestSchema = z.object({
  subjectKey: z.string().trim().min(1).max(16),
  subjectLabel: z.string().trim().max(160).optional().nullable(),
  /** One of the configured `identity.documentTypes` codes (service validates via p16). */
  documentType: z.string().trim().max(40).optional().nullable(),
  documentNumber: z.string().trim().max(64).optional().nullable(),
  dateOfBirth: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "dateOfBirth must be yyyy-mm-dd")
    .optional()
    .nullable(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional().nullable(),
});
export type SaveGuestIdentityDetailRequestDto = z.infer<typeof saveGuestIdentityDetailRequestSchema>;

/** Confirm / unlock guests' typed details (2026-08-21): a confirmed row is read-only until
 *  it is unlocked again ("Make changes"). Several slots at once — the desk's per-row buttons
 *  send one key, its section-level control sends every filled row. */
export const confirmGuestIdentityDetailsRequestSchema = z.object({
  subjectKeys: z.array(z.string().trim().min(1).max(16)).min(1).max(64),
  confirmed: z.boolean(),
});
export type ConfirmGuestIdentityDetailsRequestDto = z.infer<typeof confirmGuestIdentityDetailsRequestSchema>;

/** Clear one guest's row (2026-10-23): the typed details, the ID photo, or both. */
export const clearGuestIdentitySlotRequestSchema = z
  .object({
    subjectKey: z.string().trim().min(1).max(16),
    details: z.boolean().optional(),
    photo: z.boolean().optional(),
  })
  .refine((b) => b.details || b.photo, { message: "Say what to clear: the details, the photo, or both" });
export type ClearGuestIdentitySlotRequestDto = z.infer<typeof clearGuestIdentitySlotRequestSchema>;

/** Mark one adult of the party as the lead (2026-10-23). */
export const setLeadGuestRequestSchema = z.object({ subjectKey: z.string().trim().min(1).max(16) });

/** Correct the guest's name, phone and email from a booking (2026-11-25); a field left out is kept. */
export const correctGuestDetailsRequestSchema = z
  .object({
    title: z.string().trim().max(20).nullable().optional(),
    name: z.string().trim().max(160).nullable().optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    email: z.string().trim().max(200).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "Say what to change" });

/** Swap two guests' rows (2026-11-25); `dryRun` says what would happen and writes nothing. */
export const swapGuestRowsRequestSchema = z.object({
  a: z.string().trim().min(1).max(16),
  b: z.string().trim().min(1).max(16),
  dryRun: z.boolean().optional(),
});
export type SetLeadGuestRequestDto = z.infer<typeof setLeadGuestRequestSchema>;

/** Mint a phone identity-capture token (2026-08-12): one party slot, or the WHOLE party
 *  (`allSlots` — the phone page lists every guest and files each photo under the slot the
 *  phone user picks, server-validated). */
export const mintIdentityCapturePhoneTokenRequestSchema = z.object({
  subjectKey: z.string().trim().min(1).max(16).optional().nullable(),
  subjectLabel: z.string().trim().max(160).optional().nullable(),
  allSlots: z.boolean().optional(),
});
export type MintIdentityCapturePhoneTokenRequestDto = z.infer<typeof mintIdentityCapturePhoneTokenRequestSchema>;

export const verifyGuestIdentityRequestSchema = z.object({
  entryId: z.string().min(1),
  verificationPath: z.enum(["FIRST_TIME", "RETURNING_VALID", "RETURNING_EXPIRED", "VIP"]),
  documentType: z.string().optional(),
  documentNumber: z.string().optional(),
  issuingCountry: z.string().optional(),
  expiryDate: z.string().optional(),
});
export type VerifyGuestIdentityRequestDto = z.infer<typeof verifyGuestIdentityRequestSchema>;

/** Phone-side identity extraction (2026-08-18): the RAW machine-readable payload the phone
 *  decoded (server re-parses it) + the fields the person on the phone confirmed/corrected. */
export const identityExtractionSuggestedFieldsSchema = z
  .object({
    documentType: z.string().trim().max(40).optional().nullable(),
    documentNumber: z.string().trim().max(64).optional().nullable(),
    documentNumberLast4: z.string().trim().max(4).optional().nullable(),
    fullName: z.string().trim().max(160).optional().nullable(),
    dateOfBirth: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/,"dateOfBirth must be yyyy-mm-dd").optional().nullable(),
    gender: z.string().trim().max(8).optional().nullable(),
    nationality: z.string().trim().max(8).optional().nullable(),
    expiryDate: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/,"expiryDate must be yyyy-mm-dd").optional().nullable(),
  })
  .partial();
export const phoneIdentityExtractionRequestSchema = z.object({
  photoDocumentId: z.string().trim().min(1).max(64),
  mrzLines: z.array(z.string().trim().max(60)).max(3).optional().nullable(),
  qrText: z.string().max(20_000).optional().nullable(),
  fields: identityExtractionSuggestedFieldsSchema.optional().nullable(),
});
export type PhoneIdentityExtractionRequestDto = z.infer<typeof phoneIdentityExtractionRequestSchema>;

/** Desk: apply an OCR suggestion, optionally with the operator's corrections. */
export const applyIdentityOcrSuggestionRequestSchema = z.object({
  overrides: identityExtractionSuggestedFieldsSchema
    .pick({ documentType: true, documentNumber: true, fullName: true, dateOfBirth: true, gender: true })
    .optional()
    .nullable(),
});
