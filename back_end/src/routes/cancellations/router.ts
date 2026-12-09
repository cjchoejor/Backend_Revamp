import { Router, type RequestHandler } from "express";
import { prisma } from "../../db.js";
import {
  cancelEarlyDepartureRequestSchema,
  cancelS3EntryRequestSchema,
  cancelS5EntryRequestSchema,
  declineEntryRequestSchema,
  recordCancellationDisclosureRequestSchema,
} from "../../dtos/09-cancellations/request-schemas.js";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import * as cancellationService from "../../services/application/cancellation-service.js";
import * as s3DisclosureService from "../../services/domain/s3-cancellation-disclosure-service.js";

export const cancellationsRouter = Router();

/** What cancelling now would charge and refund — nothing written (2026-09-18). */
cancellationsRouter.post("/entries/:id/trip-cancellation-preview", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const stayIds = Array.isArray(req.body?.stayIds) ? (req.body.stayIds as unknown[]).filter((x): x is string => typeof x === "string") : [];
    if (!stayIds.length || stayIds.length > 12) throw new ValidationError("Name the stays.");
    // A waiver is per stay (2026-11-30): waiveIds names the stays whose charge is waived; waive: true is every stay.
    const waiveIds = Array.isArray(req.body?.waiveIds) ? (req.body.waiveIds as unknown[]).filter((x): x is string => typeof x === "string") : [];
    res.json(await cancellationService.previewTripCancellation(prisma, req.params.id, { stayIds, waive: req.body?.waive === true, waiveIds }));
  } catch (e) {
    next(e);
  }
});

cancellationsRouter.get("/entries/:id/cancellation-preview", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(
      await cancellationService.previewCancellation(prisma, req.params.id, {
        penaltyWaiverRequested: req.query.waive === "true",
      }),
    );
  } catch (e) {
    next(e);
  }
});

/**
 * The guest said no — ends a lead at Inquiry or Negotiation (2026-10-01). L1: nothing has been
 * committed, and the front desk is the one on the phone.
 */
cancellationsRouter.post(
  "/entries/:id/decline",
  requireActorLevel("L1"),
  validateBody(declineEntryRequestSchema),
  async (req, res, next) => {
    try {
      res.json(
        await cancellationService.declineEntryBeforeSetup(prisma, req.params.id, req.actor!.actorId, {
          reason: req.body.reason,
          actorLevel: req.actor!.level,
        }),
      );
    } catch (e) {
      next(e);
    }
  },
);

/** An event booking (2026-12-10) is called off from its own page, with its halls given back. */
const refuseEventBooking: RequestHandler<{ id: string }> = async (req, _res, next) => {
  try {
    const e = await prisma.entry.findUnique({ where: { id: String(req.params.id) }, select: { kind: true } });
    if (e?.kind === "EVENT") return next(new ValidationError("This is an event — call it off with Cancel the event on its page"));
    next();
  } catch (err) { next(err); }
};

cancellationsRouter.post(
  "/entries/:id/cancel-at-s3",
  requireActorLevel("L1"),
  refuseEventBooking,
  validateBody(cancelS3EntryRequestSchema),
  async (req, res, next) => {
    try {
      const updated = await cancellationService.cancelEntryAtS3(prisma, req.params.id, req.actor!.actorId, {
        reason: req.body.reason,
        penaltyWaiverRequested: req.body.penaltyWaiverRequested === true,
        actorLevel: req.actor!.level,
        refundMethod: req.body.refundMethod,
        refundReference: req.body.refundReference,
        refundBank: req.body.refundBank,
        refundJournal: req.body.refundJournal,
      });
      res.json(updated);
    } catch (e) {
      next(e);
    }
  },
);

cancellationsRouter.post(
  "/entries/:id/cancel",
  requireActorLevel("L2"),
  refuseEventBooking,
  validateBody(cancelS5EntryRequestSchema),
  async (req, res, next) => {
    try {
      const updated = await cancellationService.cancelEntryAtS5(prisma, req.params.id, req.actor!.actorId, {
        penaltyWaiverRequested: req.body.penaltyWaiverRequested === true,
        reason: req.body.reason,
        actorLevel: req.actor!.level,
        refundMethod: req.body.refundMethod,
        refundReference: req.body.refundReference,
        refundBank: req.body.refundBank,
        refundJournal: req.body.refundJournal,
      });
      res.json(updated);
    } catch (e) {
      next(e);
    }
  },
);

// SIG-S7 section 8.9 / Part 6: the S7 cancellation path is GM (L3) territory - was L2 until 2026-08-22.
// This is the TERMINAL route (guest walks out, booking CANCELLED); a guest who simply leaves before
// the booked checkout is an early departure and goes through POST /entries/:id/early-departure,
// which shortens the stay and settles through S8/S9. Kept for API compatibility.
cancellationsRouter.post(
  "/entries/:id/cancel-early-departure",
  requireActorLevel("L3"),
  refuseEventBooking,
  validateBody(cancelEarlyDepartureRequestSchema),
  async (req, res, next) => {
    try {
      const updated = await cancellationService.cancelEntryEarlyDepartureAfterCheckIn(prisma, req.params.id, req.actor!.actorId, {
        penaltyWaiverRequested: req.body.penaltyWaiverRequested === true,
        actorLevel: req.actor!.level,
      });
      res.json(updated);
    } catch (e) {
      next(e);
    }
  },
);

cancellationsRouter.post(
  "/entries/:id/disclosures/cancellation",
  requireActorLevel("L1"),
  validateBody(recordCancellationDisclosureRequestSchema),
  async (req, res, next) => {
    try {
      const entry = await prisma.entry.findUnique({
        where: { id: req.params.id },
        include: { segments: { orderBy: { segmentNumber: "desc" }, take: 1 } },
      });
      if (!entry) {
        next(new NotFoundError("Entry"));
        return;
      }
      const segmentId = entry.segments[0]?.id;
      if (!segmentId) {
        next(new ValidationError("Entry has no segment"));
        return;
      }
      const out = await s3DisclosureService.recordCancellationDisclosure(
        prisma,
        { entryId: req.params.id, segmentId, noShowTreatmentStatement: req.body.noShowTreatmentStatement, disclosedTerms: req.body.disclosedTerms },
        { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
      );
      res.status(201).json(out);
    } catch (e) {
      next(e);
    }
  },
);
