import { z } from "zod";
import { CAME_IN_AS_VALUES } from "../../lib/inquiry-came-in-as.js";

/** Who called (2026-10-12). The service decides what is required; the shape is all here. */
export const callerRequestSchema = z.object({
  title: z.string().trim().max(20).nullable().optional(),
  /** One name, as the desk asks it (2026-11-05); the service splits it. */
  name: z.string().trim().max(160).nullable().optional(),
  firstName: z.string().trim().max(80).nullable().optional(),
  lastName: z.string().trim().max(80).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  email: z.string().trim().max(200).nullable().optional(),
  onWhatsApp: z.boolean().nullable().optional(),
});

/** A contact person on a booking through an agency or a company (2026-11-05). */
export const partyContactSchema = z.object({
  title: z.string().trim().max(20).nullable().optional(),
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(50).nullable().optional(),
  email: z.string().trim().email().max(200).nullable().optional().or(z.literal("")),
});

export const createInquiryRequestSchema = z
  .object({
    /** The guest staying, when already known; usually named later, at Wrap up. */
    guestProfileId: z.string().min(1).nullable().optional(),
    caller: callerRequestSchema.nullable().optional(),
    /** Who to ring at the agency or company, first one first. Booked through one, the party is the caller. */
    partyContacts: z.array(partyContactSchema).max(20).optional(),
    /** One of the five channels custodian assignment knows. Optional when `cameInAs` is sent — it follows from it. */
    sourceChannel: z.string().min(1).optional(),
    /** How the guest came in (2026-09-18): WALK_IN · DIRECT_VOICE · DIRECT_ONLINE · OTA · TRAVEL_AGENT · CORPORATE · GROUP_MICE. */
    cameInAs: z.enum(CAME_IN_AS_VALUES).optional(),
    notes: z.string().optional(),
    /** The desk's own note to tell same-named guests apart — "BOLD/MOA" (2026-11-25). Never on a paper. */
    deskTag: z.string().max(200).nullable().optional(),
    /** When both set, Policy 12 runs server-side overlap detection against other inquiries for the same guest profile. */
    proposedCheckIn: z.string().optional(),
    proposedCheckOut: z.string().optional(),
    duplicateCheck: z
      .object({
        isDuplicate: z.boolean(),
        conflictingInquiryId: z.string().optional(),
      })
      .optional(),
    /**
     * The FOM's answer to a confirmed duplicate (SIG-S1 §6.1, Policy 12 — 2026-09-18): go ahead
     * with a recorded reason (ACKNOWLEDGE), or record that it is not a true duplicate (DISMISS).
     * FOM or above, read from the verified session. Without it a confirmed duplicate still blocks.
     */
    duplicateResolution: z
      .object({
        resolution: z.enum(["ACKNOWLEDGE", "DISMISS"]),
        reason: z.string().trim().min(1).max(500),
      })
      .optional(),
    /** Phase C — optional link to a TravelAgent (Phase B model). Mutually exclusive with corporateAccountId. */
    travelAgentId: z.string().min(1).nullable().optional(),
    /** Phase C — optional link to a CorporateAccount (Phase B model). Mutually exclusive with travelAgentId. */
    corporateAccountId: z.string().min(1).nullable().optional(),
    /**
     * Which negotiated package this booking is quoted on. Omit to let pricing use the party's
     * default package, then the COMMON one. The service verifies it belongs to the party — a
     * package from another agency would price the wrong rate.
     */
    ratePackageId: z.string().min(1).nullable().optional(),
    /** Every package chosen, the primary first (2026-11-13). */
    ratePackageIds: z.array(z.string().min(1)).max(20).nullable().optional(),
  })
  .refine((v) => !!(v.sourceChannel || v.cameInAs), {
    message: "Say how the guest came in",
    path: ["cameInAs"],
  })
  .refine((v) => !(v.travelAgentId && v.corporateAccountId), {
    message: "A booking comes through a travel agent or a company, not both — take one of the two off",
    path: ["travelAgentId"],
  });
export type CreateInquiryRequestDto = z.infer<typeof createInquiryRequestSchema>;

export const assignInquiryCustodianRequestSchema = z.object({
  newCustodianId: z.string().min(1),
});
export type AssignInquiryCustodianRequestDto = z.infer<typeof assignInquiryCustodianRequestSchema>;

export const parkInquiryRequestSchema = z.object({
  // SIG-S1 §3.3 / DEV-SPEC Part 10 — an inquiry-level park reason is required (max 500 chars).
  reason: z.string().trim().min(1, "A reason is required to park an inquiry.").max(500),
});
export type ParkInquiryRequestDto = z.infer<typeof parkInquiryRequestSchema>;

export const captureCorporateContextRequestSchema = z.object({
  // The company's PO is asked before its bill, not here (2026-12-10) — it may be left out.
  corporateClientRef: z.string().trim().max(200).optional().nullable(),
  corporateCoordinator: z.string().min(1),
});
export type CaptureCorporateContextRequestDto = z.infer<typeof captureCorporateContextRequestSchema>;

/** `PATCH /inquiries/:id/notes` — edit the free-text special-preference note (empty string clears it). */
export const updateInquiryNotesRequestSchema = z.object({
  notes: z.string().max(2000),
});
export const setInquiryDeskTagRequestSchema = z.object({ deskTag: z.string().max(200).nullable() });

export type UpdateInquiryNotesRequestDto = z.infer<typeof updateInquiryNotesRequestSchema>;

export const resolveDuplicateFlagRequestSchema = z.object({
  resolutionType: z.enum(["MERGE", "ACKNOWLEDGE", "DISMISS"]),
  resolutionReason: z.string().optional(),
  mergedIntoInquiryId: z.string().optional(),
});
export type ResolveDuplicateFlagRequestDto = z.infer<typeof resolveDuplicateFlagRequestSchema>;

/** `GET /inquiries` — query string. */
export const listInquiriesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  guestProfileId: z.string().min(1).optional(),
});
export type ListInquiriesQueryDto = z.infer<typeof listInquiriesQuerySchema>;
