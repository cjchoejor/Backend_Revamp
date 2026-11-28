import { z } from "zod";
import { discountShape, roomCompositionInputSchema } from "../05-quotations-and-holds/request-schemas.js";

const transitionDataSchema = z
  .object({
    guestPresentConfirmation: z.boolean().optional(),
    keyCount: z.coerce.number().optional(),
    registrationConfirmed: z.boolean().optional(),
    // Which rooms' keys actually went over the desk at check-in (2026-08-11; DECLARED here
    // 2026-08-14 — Zod strips undeclared keys, so the route had been receiving undefined and
    // the per-room key trace recorded null since the feature landed). Arrival-night rooms
    // only; the service refuses ids for rooms the guest moves into later.
    issuedKeyRoomIds: z.array(z.string().min(1)).max(60).optional(),
    // The FOM's words for checking guests in whose dates of birth do not fit their rows (2026-11-25).
    ageMismatchNote: z.string().trim().max(500).optional(),
    reEntryReason: z.string().optional(),
  })
  .optional();

export const confirmReservationRequestSchema = z.object({
  version: z.coerce.number(),
});
export type ConfirmReservationRequestDto = z.infer<typeof confirmReservationRequestSchema>;

export const progressStageRequestSchema = z.object({
  targetStage: z.enum(["S2", "S3", "S4", "S6", "S7", "S8", "S9"]),
  version: z.coerce.number().int().optional(),
  guestPhysicallyPresent: z.boolean().optional(),
  transitionData: transitionDataSchema,
});
export type ProgressStageRequestDto = z.infer<typeof progressStageRequestSchema>;

export const multiBookingAckRequestSchema = z.object({
  note: z.unknown().optional(),
});
export type MultiBookingAckRequestDto = z.infer<typeof multiBookingAckRequestSchema>;

export const conferenceVerifyRequestSchema = z.object({
  checklist: z.unknown().optional(),
});
export type ConferenceVerifyRequestDto = z.infer<typeof conferenceVerifyRequestSchema>;

export const patchPreArrivalTaskRequestSchema = z.object({
  action: z.enum(["COMPLETE", "WAIVE"]),
  waivedReason: z.string().optional(),
});
export type PatchPreArrivalTaskRequestDto = z.infer<typeof patchPreArrivalTaskRequestSchema>;

export const deficientAckSchema = z.object({
  acknowledgementActorId: z.string().min(1),
  acknowledgementAt: z.string().min(1),
  decisionTaken: z.string().min(1),
});

export const createRoomAssignmentRequestSchema = z.object({
  roomId: z.string().min(1),
  notes: z.string().optional(),
  deficientAcknowledgement: deficientAckSchema.optional(),
  reEntryToS1: z.boolean().optional(),
});
export type CreateRoomAssignmentRequestDto = z.infer<typeof createRoomAssignmentRequestSchema>;

export const allocateConferenceSpaceRequestSchema = z.object({
  spaceCode: z.string().min(1),
  attendeeCount: z.coerce.number().refine((n) => Number.isFinite(n) && n >= 1, "attendeeCount must be >= 1"),
  seatingConfig: z.string().min(1),
});
export type AllocateConferenceSpaceRequestDto = z.infer<typeof allocateConferenceSpaceRequestSchema>;

export const ensureProvisionalFolioRequestSchema = z.object({
  billingModel: z.string().min(1),
  /** The desk asks about an advance first, so the proforma waits for the answer (2026-11-05). */
  askAdvanceFirst: z.boolean().optional(),
});
export type EnsureProvisionalFolioRequestDto = z.infer<typeof ensureProvisionalFolioRequestSchema>;

export const placeCommittedHoldRequestSchema = z.object({
  roomId: z.string().min(1),
  commercialJustification: z.string().min(1),
  isFoc: z.boolean().optional(),
  roomsRequested: z.coerce.number().int().optional(),
  focRoomsRequested: z.coerce.number().int().optional(),
});
export type PlaceCommittedHoldRequestDto = z.infer<typeof placeCommittedHoldRequestSchema>;

/**
 * Set (or clear) how long THIS booking's committed hold runs (2026-09-25). The day and time are
 * the HOTEL's wall clock — the desk sends what the operator typed and the server reads it in the
 * hotel's timezone, the same way the expected-arrival time works, so the card prints back exactly
 * what was typed. `clear` gives the booking back to the house window set in the admin console.
 */
export const setCommittedHoldExpiryRequestSchema = z
  .object({
    date: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD").optional(),
    time: z.string().trim().regex(/^\d{2}:\d{2}$/, "time must be HH:MM").optional(),
    clear: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
    /** Block the rooms to this time now, when no block is running (Set up, 2026-11-05). */
    blockNow: z.boolean().optional(),
  })
  .refine((v) => (v.clear === true ? !v.date && !v.time : !!v.date && !!v.time), {
    message: "Give the day and the time the hold should run to, or clear it back to the house window",
  });
export type SetCommittedHoldExpiryRequestDto = z.infer<typeof setCommittedHoldExpiryRequestSchema>;

export const s3ReEntryRequestSchema = z.object({
  reason: z.string().optional(),
});
export type S3ReEntryRequestDto = z.infer<typeof s3ReEntryRequestSchema>;

// S6 room change — reason is required; the new room is chosen fresh at S1.
export const s6RoomChangeReEnterS1RequestSchema = z.object({
  reason: z.string().min(3, "A reason for the room change is required"),
});

// In-place room change (2026-08-12): swap ONE room of the plan from S5/S6/S7. The backend runs
// the full governed journey (new segment, substituted basis revalidated, silent re-quote, walk
// back to the origin stage); the desk never leaves the page.
// Setup for one new room (2026-08-14): meals/extra bed rewrite the carried composition row
// before the silent quote prices it; bedType is applied to the room registry once the change
// commits. Omitted fields carry unchanged.
const roomChangeSetupShape = {
  bedType: z.string().min(1).optional(),
  extraBedCount: z.number().int().min(0).max(6).optional(),
  mealPlanCpCount: z.number().int().min(0).max(50).optional(),
  mealPlanMaplCount: z.number().int().min(0).max(50).optional(),
  mealPlanMapdCount: z.number().int().min(0).max(50).optional(),
  mealPlanApCount: z.number().int().min(0).max(50).optional(),
};
export const roomChangeRequestSchema = z
  .object({
    fromRoomId: z.string().min(1, "fromRoomId is required"),
    // Either ONE room for every night…
    toRoomId: z.string().min(1).optional(),
    // …or a room per night, S1-table style (2026-08-14) — may name the from-room itself on
    // nights the guest keeps. Must cover exactly the change's nights (service-enforced).
    perNight: z
      .array(z.object({ date: z.string().min(8), roomId: z.string().min(1) }))
      .max(120)
      .optional(),
    // Optional since 2026-11-04: the desk no longer asks why (the record says what changed).
    reason: z.string().trim().max(2000).optional(),
    /** The desk changed the room's type and the system chose the room (2026-10-29). */
    systemChosen: z.boolean().optional(),
    // At Arrival a room another booking holds only as the system's choice is taken: that booking
    // moves to another room of the type first (2026-10-29).
    makeWay: z.boolean().optional(),
    // Simple-swap sugar: setup for the single replacement room — OR, with neither toRoomId nor
    // perNight, a SETUP-ONLY change on the from-room itself (2026-08-19: extra beds / meals
    // re-priced on the same room; the service walks the same governed journey).
    adjustments: z.object(roomChangeSetupShape).optional(),
    // Per-room setups for the per-night form — one entry per distinct new room.
    roomSetups: z
      .array(z.object({ roomId: z.string().min(1), ...roomChangeSetupShape }))
      .max(30)
      .optional(),
    // FULL re-price basis (2026-08-19): the S2 negotiation table's own emission, one row per
    // room of the resulting plan. Replaces the carried compositions outright — the service
    // checks the room set matches and runs the quote's own composition guards before the
    // irreversible re-entry. The SAME row + discount schemas the S2 create/supersede routes
    // use, imported rather than restated so the two surfaces cannot drift.
    roomCompositions: z.array(roomCompositionInputSchema).max(60).optional(),
    /** Omitted carries the prior quote's discount; explicit null clears it. */
    requestedDiscount: discountShape.nullable().optional(),
  })
  .refine(
    (v) => {
      const single = v.toRoomId != null;
      const perNight = Array.isArray(v.perNight) && v.perNight.length > 0;
      const setup = v.adjustments != null && Object.values(v.adjustments).some((x) => x != null);
      // A full composition table (or an explicit discount edit) is a change in its own right.
      const reprice = Array.isArray(v.roomCompositions) && v.roomCompositions.length > 0;
      if (single && perNight) return false;
      return single || perNight || setup || reprice;
    },
    {
      message:
        "Provide toRoomId, perNight, or — to re-price in place — roomCompositions / adjustments; toRoomId and perNight never together",
    },
  );
export type RoomChangeRequestDto = z.infer<typeof roomChangeRequestSchema>;

/**
 * Stay extension (2026-08-21, operator ruling): the guest wants to stay N more nights. The
 * preview and the request share a shape — new checkout, which room holds each extra night
 * (default: the current room), the negotiation table for the extension's rooms, the discount.
 */
const stayExtensionShape = {
  newCheckOutDate: z.string().min(8),
  /** A room per extra night (default: the room the guest is in on the last night). */
  perNight: z.array(z.object({ date: z.string().min(8), roomId: z.string().min(1) })).max(120).optional(),
  /**
   * Which current room `perNight` replaces on a multi-room booking (2026-08-22). Without it
   * the service picks the current room that is NOT free over the extra nights; the desk always
   * names it so a pick can never be paired with the wrong room.
   */
  replaceRoomId: z.string().min(1).optional(),
  /**
   * Our guest moving out of SEVERAL rooms on the old checkout day (2026-11-25, operator: a group whose
   * rooms are taken on the extra nights): each current room that moves, and the free room it moves to.
   * Takes the place of `perNight` + `replaceRoomId`, which say one move.
   */
  moves: z
    .array(
      z.object({
        fromRoomId: z.string().min(1),
        toRoomId: z.string().min(1),
        /** A move to another room type keeps the rate the guest has (true) or takes the new room's own rate. */
        keepRate: z.boolean().optional(),
        /**
         * The extra nights this move covers ("YYYY-MM-DD"), 2026-11-28 (operator: "move our guest can be
         * different rooms per night as well"). Omitted: every extra night. A room may move to several
         * rooms on different nights, and stays in its own room on the nights no move names.
         */
        nights: z.array(z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "a date")).max(120).optional(),
      }),
    )
    .max(60)
    .optional(),
  /** The S2 table for the rooms carrying the extension (full basis for those rooms). */
  roomCompositions: z.array(roomCompositionInputSchema).max(60).optional(),
  requestedDiscount: discountShape.nullable().optional(),
};
export const stayExtensionPreviewRequestSchema = z.object({
  ...stayExtensionShape,
  /** The interim ask to project (optional in the preview). */
  askMode: z.enum(["PERCENT", "AMOUNT"]).optional(),
  askValue: z.coerce.number().optional(),
});
export type StayExtensionPreviewRequestDto = z.infer<typeof stayExtensionPreviewRequestSchema>;

export const stayExtensionRequestSchema = z
  .object({
    ...stayExtensionShape,
    reason: z.string().trim().max(500).optional(),
    askMode: z.enum(["PERCENT", "AMOUNT"]),
    askValue: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "askValue must be positive"),
    note: z.string().trim().max(500).optional(),
    /** When the extension's payment is expected (ISO datetime, ahead of now). Omitted = `interimPayment.reminder` default (before the held nights lapse). */
    dueBy: z.string().trim().min(10).max(40).optional(),
  })
  .refine((v) => v.askMode !== "PERCENT" || v.askValue <= 100, { message: "A percentage ask is at most 100" });
export type StayExtensionRequestDto = z.infer<typeof stayExtensionRequestSchema>;

/** Extend the stay in one press: paid at the desk now, or nothing now and paid at check-out (2026-11-25). */
export const stayExtensionNowRequestSchema = z
  .object({
    ...stayExtensionShape,
    payAt: z.enum(["NOW", "CHECKOUT"]),
    askMode: z.enum(["PERCENT", "AMOUNT"]).optional(),
    askValue: z.coerce.number().refine((n) => Number.isFinite(n) && n > 0, "askValue must be positive").optional(),
    paymentMethod: z.string().trim().max(40).optional(),
    bankName: z.string().trim().max(80).optional(),
    journalNumber: z.string().trim().max(60).optional(),
    notes: z.string().trim().max(500).optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.askMode !== "PERCENT" || v.askValue == null || v.askValue <= 100, { message: "A percentage ask is at most 100" });

export const stayExtensionCommitRequestSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});
export type StayExtensionCommitRequestDto = z.infer<typeof stayExtensionCommitRequestSchema>;

/** Seat every guest / fill every empty room (2026-08-21) — an optional reason for the trail. */
export const partySeatingRepairRequestSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});
export type PartySeatingRepairRequestDto = z.infer<typeof partySeatingRepairRequestSchema>;

export const approveFocGmRequestSchema = z.object({
  note: z.string().optional(),
});
export type ApproveFocGmRequestDto = z.infer<typeof approveFocGmRequestSchema>;

export const confirmCoordinatorRequestSchema = z.object({
  coordinatorName: z.string().min(1),
  authorityScope: z.string().min(1),
  notes: z.string().optional(),
});
export type ConfirmCoordinatorRequestDto = z.infer<typeof confirmCoordinatorRequestSchema>;

export const schedulePaymentMilestonesRequestSchema = z.object({
  templateKey: z.string().min(1),
  dueAt: z.string().optional(),
});
export type SchedulePaymentMilestonesRequestDto = z.infer<typeof schedulePaymentMilestonesRequestSchema>;

/** Early departure (2026-08-22, Policy 36) - preview the figures for a departure date (default: today). */
export const earlyDeparturePreviewRequestSchema = z.object({
  departureDate: z.string().trim().min(10).max(40).optional(),
  /** Some rooms leave, the rest stay (2026-11-26). Empty or every room in use = the whole booking. */
  roomIds: z.array(z.string().trim().min(1).max(64)).max(60).optional(),
});
export type EarlyDeparturePreviewRequestDto = z.infer<typeof earlyDeparturePreviewRequestSchema>;

/** Early departure (2026-08-22, Policy 36) - record it (GM): shortens the stay, posts or waives the fee, moves to Check-out. */
export const earlyDepartureRequestSchema = z
  .object({
    departureDate: z.string().trim().min(10).max(40).optional(),
    reason: z.string().trim().min(1, "A reason for the early departure is required").max(500),
    waiveFee: z.boolean().optional(),
    waiveReason: z.string().trim().max(300).optional(),
    roomIds: z.array(z.string().trim().min(1).max(64)).max(60).optional(),
    /** Some rooms leaving: their charges stay on the booking's bill, or they pay their own share. */
    billing: z.enum(["TOGETHER", "OWN"]).optional(),
    /** REMOVED — the hotel booked the room by mistake: no fee, the charges stay with the booking (2026-11-26). */
    kind: z.enum(["LEAVING", "REMOVED"]).optional(),
  })
  .refine((v) => !v.waiveFee || !!v.waiveReason?.trim(), { message: "Waiving the fee needs a reason", path: ["waiveReason"] });
/** The desk asks for a room booked by mistake to come off the stay (2026-11-26). */
export const roomRemovalAskRequestSchema = z.object({
  roomIds: z.array(z.string().trim().min(1).max(64)).min(1).max(60),
  departureDate: z.string().trim().min(10).max(40).optional(),
  reason: z.string().trim().min(1, "Say what went wrong").max(500),
});
export const roomRemovalDecideRequestSchema = z.object({
  decision: z.enum(["APPROVE", "REJECT"]),
  note: z.string().trim().max(500).optional().nullable(),
});
/**
 * Rooms added to a stay in house (2026-11-26 / 2026-11-27): when the new guests come and go, then each
 * group of rooms leaving on one day with its guests and its table. The older single form (the rooms with
 * the group's dates) is still taken.
 */
const ymd = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "a date");
export const addRoomPreviewRequestSchema = z.object({ arrive: ymd.optional().nullable(), leave: ymd.optional().nullable() }).passthrough();
const addRoomStaySchema = z.object({
  checkOut: ymd.optional().nullable(),
  roomIds: z.array(z.string().trim().min(1).max(64)).min(1).max(20),
  adults: z.number().int().min(0).max(60),
  childAges: z.array(z.number().int().min(0).max(17)).max(30).default([]),
  roomCompositions: z.array(roomCompositionInputSchema).min(1).max(20),
  guest: z
    .object({ title: z.string().trim().max(20).optional().nullable(), name: z.string().trim().min(1).max(120), phone: z.string().trim().max(40).optional().nullable() })
    .optional()
    .nullable(),
});
export const addRoomRequestSchema = z
  .object({
    arrive: ymd.optional().nullable(),
    hereNow: z.boolean().optional(),
    stays: z.array(addRoomStaySchema).min(1).max(10).optional(),
    roomIds: z.array(z.string().trim().min(1).max(64)).min(1).max(20).optional(),
    adults: z.number().int().min(0).max(60).optional(),
    childAges: z.array(z.number().int().min(0).max(17)).max(30).optional(),
    roomCompositions: z.array(roomCompositionInputSchema).min(1).max(20).optional(),
    reason: z.string().trim().max(500).optional().nullable(),
  })
  .refine((v) => !!v.stays?.length || (!!v.roomIds?.length && !!v.roomCompositions?.length), { message: "Name the rooms to add", path: ["stays"] });
/** Guest rows the add-room flow wrote and the desk then left (2026-11-26). */
export const addRoomDiscardGuestsRequestSchema = z.object({ subjectKeys: z.array(z.string().trim().min(2).max(8)).min(1).max(60) });
/** A room recorded to leave on a later day, released on the day (2026-11-26). */
export const roomDepartureReleaseRequestSchema = z.object({ keyReturned: z.boolean().optional() });
export type EarlyDepartureRequestDto = z.infer<typeof earlyDepartureRequestSchema>;

