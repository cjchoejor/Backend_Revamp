import { describeEarlierAdvance } from "../../lib/refund-money.js";
import { stayIsFreeOfCharge } from "../../lib/free-stay.js";
import { deleteAdvancePayment, describeRecordedPayments } from "../../services/domain/advance-payment-delete-service.js";
import { whoMayReconcile } from "../../lib/reconcile-permission.js";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../db.js";
import {
  collectableForTarget,
  summariseSettlementTargets,
  sumTargetOutstanding,
} from "../../lib/folio-outstanding-per-target.js";
import * as folioTargetPaymentService from "../../services/domain/folio-target-payment-service.js";
import {
  advancePaymentReconcileRequestSchema,
  correctFolioChargeRequestSchema,
  dispatchInvoiceRequestSchema,
  initiateSettlementRequestSchema,
  recordFolioRefundRequestSchema,
  issueProformaInvoiceRequestSchema,
  postCreditNoteRequestSchema,
  recordTargetPaymentRequestSchema,
  postFolioChargesBodySchema,
  postStayChargeRequestSchema,
  reassignFolioLineBillingModelRequestSchema,
  reassignFolioLinesBulkRequestSchema,
  recordCreditExtensionRequestSchema,
  recordFolioPaymentRequestSchema,
  setAdvancePaymentPlanRequestSchema,
  setAdvanceRequirementRequestSchema,
  setAdvanceTermsRequestSchema,
  recordInvoicePaymentEventRequestSchema,
  updateBillingModelDefaultsRequestSchema,
  writeOffOutstandingBalanceRequestSchema,
  deleteFolioPaymentRequestSchema,
} from "../../dtos/07-folios/request-schemas.js";
import { AuthorizationError, NotFoundError } from "../../lib/errors.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import * as s7FolioLinesService from "../../services/domain/s7-folio-lines-service.js";
import * as s3FolioService from "../../services/domain/s3-folio-service.js";
import * as s3PaymentService from "../../services/domain/s3-payment-service.js";
import * as s8SettlementService from "../../services/domain/s8-settlement-service.js";
import { recordFolioRefund } from "../../services/domain/folio-refund-service.js";
import * as s9Service from "../../services/domain/s9-service.js";
import * as folioDaysService from "../../services/domain/folio-days-service.js";
import * as splitBillingService from "../../services/domain/split-billing-service.js";
import * as payerChangeService from "../../services/domain/payer-change-service.js";
import {
  createInterimPaymentRequest,
  listInterimPayments,
  recordInterimPayment,
  withdrawInterimPaymentRequest,
  recordInterimPaymentPromise,
  setInterimPaymentDueBy,
} from "../../services/domain/interim-payment-service.js";
import { createInterimPaymentRequestSchema, interimPaymentPromiseRequestSchema, recordInterimPaymentRequestSchema, setInterimDueByRequestSchema } from "../../dtos/07-folios/request-schemas.js";
import { Stage } from "@prisma/client";

export const foliosRouter = Router();

foliosRouter.post("/folios/:id/payments", requireActorLevel("L1"), validateBody(recordFolioPaymentRequestSchema), async (req, res, next) => {
  try {
    const { entryId, amount, notes, paymentMethod, bankName, journalNumber } = req.body;
    const rec = await s3FolioService.recordPayment(
      prisma,
      req.params.id,
      req.actor!.actorId,
      { entryId, amount, notes: notes ?? null, paymentMethod: paymentMethod ?? null, bankName: bankName ?? null, journalNumber: journalNumber ?? null },
      req.actor!.level,
    );
    res.status(201).json(rec);
  } catch (e) {
    next(e);
  }
});

foliosRouter.post(
  "/folios/:id/invoices",
  requireActorLevel("L1"),
  validateBody(issueProformaInvoiceRequestSchema),
  async (req, res, next) => {
    try {
      const { entryId, templateKey, billingModel } = req.body;
      const entry = await prisma.entry.findUnique({ where: { id: entryId } });
      if (!entry) throw new NotFoundError("Entry");
      // `billingModel` is only meaningful at S8/S9 — the proforma at S3 is always whole-folio
      // per the fixation model.
      const inv =
        entry.currentStage === Stage.S9
          ? await s9Service.issueInvoiceAtS9(prisma, req.params.id, req.actor!.actorId, { entryId, templateKey, billingModel, actorLevel: req.actor!.level })
          : entry.currentStage === Stage.S8
            ? await s8SettlementService.issueInvoiceAtS8(prisma, req.params.id, req.actor!.actorId, { entryId, templateKey, billingModel })
            : await s3FolioService.issueInvoice(prisma, req.params.id, req.actor!.actorId, { entryId, templateKey });
      res.status(201).json(inv);
    } catch (e) {
      next(e);
    }
  },
);

/** A payment recorded by mistake (2026-11-05): L1 for their own, the FOM for anyone's; the service says. */
foliosRouter.post(
  "/folios/:id/payments/:paymentId/delete",
  requireActorLevel("L1"),
  validateBody(deleteFolioPaymentRequestSchema),
  async (req, res, next) => {
    try {
      const { entryId, reason } = req.body;
      const out = await deleteAdvancePayment(
        prisma,
        { folioId: req.params.id, paymentId: req.params.paymentId, entryId, reason },
        { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
      );
      res.json(out);
    } catch (e) {
      next(e);
    }
  },
);

foliosRouter.post(
  "/folios/:id/advance-payment/reconcile",
  requireActorLevel("L1"),
  validateBody(advancePaymentReconcileRequestSchema),
  async (req, res, next) => {
    try {
      const { entryId, note } = req.body;
      const updated = await s3PaymentService.markAdvancePaymentReconciled(
        prisma,
        { entryId, folioId: req.params.id, note },
        { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
      );
      res.json(updated);
    } catch (e) {
      next(e);
    }
  },
);

foliosRouter.get("/entries/:id/payment-status", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const entry = await prisma.entry.findUnique({ where: { id: req.params.id }, include: { folio: true } });
    if (!entry || !entry.folio) {
      next(new NotFoundError("Entry/folio"));
      return;
    }
    const out = await s3PaymentService.getPaymentStatus(prisma, { entryId: entry.id, folioId: entry.folio.id });
    const actor = { actorId: req.actor!.actorId, actorLevel: req.actor!.level };
    const who = await whoMayReconcile(prisma);
    res.json({
      ...out,
      // What this person may do, so the desk draws no rule of its own (2026-11-05).
      mayReconcile: who.levels.includes(actor.actorLevel),
      reconcileBy: who.words,
      recordedPayments: await describeRecordedPayments(prisma, entry.folio.id, actor),
      earlierAdvance: await describeEarlierAdvance(prisma, { entryId: entry.id, folioId: entry.folio.id }),
      // Every room free of charge: Set up asks neither who pays nor about an advance (2026-12-12).
      freeOfCharge: await stayIsFreeOfCharge(prisma, entry.id),
    });
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/entries/:id/credit-extension", requireActorLevel("L2"), validateBody(recordCreditExtensionRequestSchema), async (req, res, next) => {
  try {
    const entry = await prisma.entry.findUnique({ where: { id: req.params.id }, include: { folio: true } });
    if (!entry || !entry.folio) {
      next(new NotFoundError("Entry/folio"));
      return;
    }
    const { ceilingAmount, reason, validForHours, validUntil } = req.body;
    const out = await s3PaymentService.recordCreditExtensionApproval(
      prisma,
      { entryId: entry.id, folioId: entry.folio.id, ceilingAmount, reason, validForHours, validUntil },
      { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
    );
    res.status(201).json(out);
  } catch (e) {
    next(e);
  }
});

/**
 * The guest's advance payment plan (2026-08-07): what they said about paying — full / partial /
 * installments — and when the remainder is coming. BEFORE_CHECKIN arms the W38 promise timer.
 * Advisory (the S5/S6 gates still need money or a credit extension); returns the fresh
 * payment-status so the desk renders the plan without a second round-trip.
 */
foliosRouter.post(
  "/entries/:id/advance-payment-plan",
  requireActorLevel("L1"),
  validateBody(setAdvancePaymentPlanRequestSchema),
  async (req, res, next) => {
    try {
      const entry = await prisma.entry.findUnique({ where: { id: req.params.id }, include: { folio: true } });
      if (!entry || !entry.folio) {
        next(new NotFoundError("Entry/folio"));
        return;
      }
      const { plan, balanceDueAt, promisedBy, note } = req.body;
      const result = await s3PaymentService.setAdvancePaymentPlan(
        prisma,
        { entryId: entry.id, folioId: entry.folio.id, plan, balanceDueAt, promisedBy, note },
        { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
      );
      const status = await s3PaymentService.getPaymentStatus(prisma, { entryId: entry.id, folioId: entry.folio.id });
      // The proforma prints the plan (2026-08-08), so a changed plan re-issued it — the desk
      // toasts "dispatch the new version" off this field, same contract as the requirement route.
      res.json({ ...status, reissuedProforma: result.reissuedProforma ?? null });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * The advance in one act (2026-10-28): the amount asked, how the guest will pay, or both. The
 * proforma prints both, so saved together it is issued again once. Same answer as the two routes
 * below — the fresh payment-status and the re-issued proforma.
 */
foliosRouter.post(
  "/entries/:id/advance-terms",
  requireActorLevel("L1"),
  validateBody(setAdvanceTermsRequestSchema),
  async (req, res, next) => {
    try {
      const entry = await prisma.entry.findUnique({ where: { id: req.params.id }, include: { folio: true } });
      if (!entry || !entry.folio) {
        next(new NotFoundError("Entry/folio"));
        return;
      }
      const { requirement, plan } = req.body;
      const result = await s3PaymentService.setAdvanceTerms(
        prisma,
        { entryId: entry.id, folioId: entry.folio.id, requirement, plan },
        { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
      );
      const status = await s3PaymentService.getPaymentStatus(prisma, { entryId: entry.id, folioId: entry.folio.id });
      res.json({ ...status, reissuedProforma: result.reissuedProforma ?? null });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * Operator-set advance requirement (2026-08-01): pin how much the guest must pay before the
 * booking confirms — a flat amount, or a percentage of the operative quotation's total
 * (converted to an amount server-side, Decimal-safe). CLEAR reverts to the configured
 * thresholds. Overrides the config default in the payment evaluation and prints as
 * "Advance due now" on the proforma. Returns the fresh payment-status so the desk shows
 * the new figure without a second round-trip.
 */
foliosRouter.post(
  "/entries/:id/advance-requirement",
  requireActorLevel("L1"),
  validateBody(setAdvanceRequirementRequestSchema),
  async (req, res, next) => {
    try {
      const entry = await prisma.entry.findUnique({ where: { id: req.params.id }, include: { folio: true } });
      if (!entry || !entry.folio) {
        next(new NotFoundError("Entry/folio"));
        return;
      }
      const { mode, amount, percent } = req.body;
      const result = await s3PaymentService.setAdvanceRequirement(
        prisma,
        { entryId: entry.id, folioId: entry.folio.id, mode, amount, percent },
        { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
      );
      const status = await s3PaymentService.getPaymentStatus(prisma, { entryId: entry.id, folioId: entry.folio.id });
      // `reissuedProforma` is set when the changed requirement superseded a frozen (rendered/
      // dispatched) proforma and minted a fresh DRAFT — the desk toasts it so the operator
      // knows to dispatch the new bill.
      res.json({ ...status, reissuedProforma: result.reissuedProforma });
    } catch (e) {
      next(e);
    }
  },
);

foliosRouter.post("/folios/:id/charges", requireActorLevel("L1"), validateBody(postFolioChargesBodySchema), async (req, res, next) => {
  try {
    const { entryId } = req.body;
    const entry = await prisma.entry.findUnique({ where: { id: entryId }, include: { folio: true } });
    if (!entry) throw new NotFoundError("Entry");

    if (entry.currentStage === Stage.S9) {
      if (req.actor!.level === "L1") {
        next(new AuthorizationError("FOM authority required for S9 post-stay charges"));
        return;
      }
      const { lineType, description, amount, currency, postedAt, isPostStay } = req.body;
      const created = await s9Service.postStayCharge(prisma, req.params.id, req.actor!.actorId, {
        entryId,
        lineType,
        description,
        amount,
        currency,
        postedAt,
        isPostStay,
      } as any);
      res.json(created);
      return;
    }

    const { lineType, description, amount, currency, chargeDate, roomId, spaceId } = req.body;
    // Authority is hierarchical (L4 ≥ L3 ≥ L2) — the credit-ceiling soft-gate bypass belongs
    // to every FOM-or-above actor. L4 was missing (2026-08-17, found live: admin blocked on
    // the tier-2 gate an FOM would have passed).
    const allowSoftGateBypass = ["L2", "L3", "L4"].includes(req.actor!.level);
    const created = await s7FolioLinesService.postCharge(prisma, req.params.id, req.actor!.actorId, {
      entryId,
      lineType,
      description,
      amount,
      currency,
      chargeDate,
      allowSoftGateBypass,
      roomId,

      spaceId,
    } as any);
    res.json(created);
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/folios/:id/corrections", requireActorLevel("L1"), validateBody(correctFolioChargeRequestSchema), async (req, res, next) => {
  try {
    const created = await s7FolioLinesService.correctCharge(prisma, req.params.id, req.actor!.actorId, req.body, { actorLevel: req.actor!.level });
    res.json(created);
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/folios/:id/credit-notes", requireActorLevel("L2"), validateBody(postCreditNoteRequestSchema), async (req, res, next) => {
  try {
    const created = await s7FolioLinesService.postCreditNote(prisma, req.params.id, req.actor!.actorId, req.body);
    res.json(created);
  } catch (e) {
    next(e);
  }
});

foliosRouter.get("/folios/:id", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const folio = await s8SettlementService.getFolio(prisma, req.params.id);
    res.json(folio);
  } catch (e) {
    next(e);
  }
});

/**
 * What each slice of the folio still owes (2026-09-09, PMS-237) — one row per room, per space,
 * and one for the lines that name neither. Pure read; every figure Decimal-summed server-side.
 * `unappliedPayments` is money held against the booking as a whole (the advance), which is why
 * the rows can sum to more than the folio's own balance — `collectable` is each row capped at
 * that balance, and is the figure the desk may actually ask for.
 */
foliosRouter.get("/folios/:id/settlement-targets", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const folio = await s8SettlementService.getFolio(prisma, req.params.id);
    const summary = await summariseSettlementTargets(prisma, folio.id);
    res.set("Cache-Control", "no-store").json({
      folioId: folio.id,
      folioState: folio.state,
      currency: "BTN",
      folioOutstanding: Number(summary.folioOutstanding.toFixed(2)),
      unappliedPayments: Number(summary.unappliedPayments.toFixed(2)),
      targetOutstandingTotal: Number(sumTargetOutstanding(summary.targets).toFixed(2)),
      targets: summary.targets.map((t) => ({
        kind: t.target === "UNASSIGNED" ? "UNASSIGNED" : "roomId" in t.target && t.target.roomId ? "ROOM" : "SPACE",
        roomId: t.target !== "UNASSIGNED" && "roomId" in t.target ? t.target.roomId ?? null : null,
        spaceId: t.target !== "UNASSIGNED" && "spaceId" in t.target ? t.target.spaceId ?? null : null,
        label: t.label,
        charges: Number(t.charges.toFixed(2)),
        paid: Number(t.paid.toFixed(2)),
        advanceApplied: Number(t.advanceApplied.toFixed(2)),
        outstanding: Number(t.outstanding.toFixed(2)),
        collectable: Number(collectableForTarget(t.outstanding, summary.folioOutstanding).toFixed(2)),
        lineCount: t.lineCount,
      })),
    });
  } catch (e) {
    next(e);
  }
});

/**
 * Take money against ONE room or space (2026-09-09, PMS-237). Deliberately NOT settlement —
 * settlement closes a stay and drags the whole S8 apparatus with it. This is a payment that
 * knows what it was for, and it is valid in-house (S7), at check-out (S8) and post-stay (S9).
 */
foliosRouter.post(
  "/folios/:id/target-payments",
  requireActorLevel("L1"),
  validateBody(recordTargetPaymentRequestSchema),
  async (req, res, next) => {
    try {
      const out = await folioTargetPaymentService.recordTargetPayment(
        prisma,
        req.params.id,
        req.actor!.actorId,
        req.body,
        // Verified session level — the room-release gate must never read authority from a body.
        { actorLevel: req.actor!.level },
      );
      res.status(201).json({
        ...out,
        summary: {
          folioOutstanding: Number(out.summary.folioOutstanding.toFixed(2)),
          unappliedPayments: Number(out.summary.unappliedPayments.toFixed(2)),
          targets: out.summary.targets.map((t) => ({
            kind: t.target === "UNASSIGNED" ? "UNASSIGNED" : "roomId" in t.target && t.target.roomId ? "ROOM" : "SPACE",
            roomId: t.target !== "UNASSIGNED" && "roomId" in t.target ? t.target.roomId ?? null : null,
            spaceId: t.target !== "UNASSIGNED" && "spaceId" in t.target ? t.target.spaceId ?? null : null,
            label: t.label,
            charges: Number(t.charges.toFixed(2)),
            paid: Number(t.paid.toFixed(2)),
            advanceApplied: Number(t.advanceApplied.toFixed(2)),
            outstanding: Number(t.outstanding.toFixed(2)),
            collectable: Number(collectableForTarget(t.outstanding, out.summary.folioOutstanding).toFixed(2)),
            lineCount: t.lineCount,
          })),
        },
      });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * The folio's shares by payer — what the guest owes for their own extras apart from the agency's
 * package or the company's account (2026-09-18). The desk settles each share on its own.
 */
foliosRouter.get("/folios/:id/settlement-buckets", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await s8SettlementService.listSettlementBuckets(prisma, req.params.id));
  } catch (e) {
    next(e);
  }
});

/** The slice of the bill a read asks for — `?roomId=`, `?spaceId=` or `?whole=1` (neither named). */
function folioSliceOf(q: Record<string, unknown>): folioDaysService.FolioLinesSlice {
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return { roomId: s(q.roomId), spaceId: s(q.spaceId), whole: q.whole === "1" || q.whole === "true" };
}

/**
 * A bill day by day (2026-12-04): each day's charges, lines and total, newest first. The desk shows
 * them as bars and asks for a day's lines only when it is opened — the booking read carries just the
 * newest 100 lines.
 */
foliosRouter.get("/folios/:id/days", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await folioDaysService.listFolioDays(prisma, req.params.id, folioSliceOf(req.query as Record<string, unknown>)));
  } catch (e) {
    next(e);
  }
});

/** One day's lines of a bill (2026-12-04). */
foliosRouter.get("/folios/:id/days/:date/lines", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await folioDaysService.listFolioLinesOnDay(prisma, req.params.id, req.params.date, folioSliceOf(req.query as Record<string, unknown>)));
  } catch (e) {
    next(e);
  }
});

/**
 * Give back money a guest paid above the bill (2026-09-18) — the FOM's. Capped at what was
 * overpaid; recorded as money out with how and why.
 */
foliosRouter.post("/folios/:id/refunds", requireActorLevel("L2"), validateBody(recordFolioRefundRequestSchema), async (req, res, next) => {
  try {
    const { amount, paymentMethod, reference, reason, bankName, journalNumber, billingModel } = req.body;
    const created = await recordFolioRefund(prisma, req.params.id, { actorId: req.actor!.actorId, actorLevel: req.actor!.level }, {
      amount,
      paymentMethod,
      reference: reference ?? null,
      reason,
      bankName: bankName ?? null,
      journalNumber: journalNumber ?? null,
      billingModel: billingModel ?? null,
    });
    res.status(201).json(created);
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/folios/:id/settle", requireActorLevel("L1"), validateBody(initiateSettlementRequestSchema), async (req, res, next) => {
  try {
    const updated = await s8SettlementService.initiateSettlement(prisma, req.params.id, req.actor!.actorId, req.body, {
      // Verified session level (2026-08-24) — the partial-settlement gate needs the real
      // authority, never a body field an L1 could type.
      actorLevel: req.actor!.level,
    });
    // A "leave owing" request still waiting has nothing left to ask once the bill is settled.
    const { closeLeaveOwingOnSettle } = await import("../../services/domain/leave-owing-service.js");
    await closeLeaveOwingOnSettle(prisma, req.params.id, req.actor!.actorId).catch(() => 0);
    res.json(updated);
  } catch (e) {
    next(e);
  }
});

foliosRouter.get("/folios/:id/invoices", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const inv = await s9Service.listInvoices(prisma, req.params.id);
    res.json(inv);
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/folios/:id/write-off", requireActorLevel("L3"), validateBody(writeOffOutstandingBalanceRequestSchema), async (req, res, next) => {
  try {
    const created = await s9Service.writeOffOutstandingBalance(prisma, req.params.id, req.actor!.actorId, req.body, { actorLevel: req.actor!.level });
    res.json(created);
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/folios/:id/post-stay-charges", requireActorLevel("L2"), validateBody(postStayChargeRequestSchema), async (req, res, next) => {
  try {
    const created = await s9Service.postStayCharge(prisma, req.params.id, req.actor!.actorId, req.body);
    res.json(created);
  } catch (e) {
    next(e);
  }
});

/**
 * Interim payments mid-stay (2026-08-21, operator ruling): a part payment on a long stay, or
 * the payment a stay extension is conditioned on. Figures are server-computed (a % or a Nu
 * amount of the PROJECTED total, net of money received); the INTERIM invoice prints them and
 * is dispatched through `POST /invoices/:id/dispatch`; the money is recorded only after the
 * guest's answer is on file (Policy 80). Manual any time; the night audit raises SUGGESTED
 * rows on the `interimPayment.schedule` rule.
 */
foliosRouter.get("/entries/:id/interim-payments", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await listInterimPayments(prisma, req.params.id));
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/entries/:id/interim-payments", requireActorLevel("L1"), validateBody(createInterimPaymentRequestSchema), async (req, res, next) => {
  try {
    const actor = { actorId: req.actor!.actorId, actorLevel: req.actor!.level as "L1" | "L2" | "L3" | "L4" };
    res.json(
      await createInterimPaymentRequest(prisma, actor, req.params.id, {
        ask: { mode: req.body.askMode, value: Number(req.body.askValue) },
        note: req.body.note,
        dueBy: req.body.dueBy ?? null,
      }),
    );
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/interim-payments/:id/record-payment", requireActorLevel("L1"), validateBody(recordInterimPaymentRequestSchema), async (req, res, next) => {
  try {
    const actor = { actorId: req.actor!.actorId, actorLevel: req.actor!.level as "L1" | "L2" | "L3" | "L4" };
    res.json(await recordInterimPayment(prisma, actor, req.params.id, req.body));
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/interim-payments/:id/withdraw", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const actor = { actorId: req.actor!.actorId, actorLevel: req.actor!.level as "L1" | "L2" | "L3" | "L4" };
    res.json(await withdrawInterimPaymentRequest(prisma, actor, req.params.id, req.body?.reason ?? null));
  } catch (e) {
    next(e);
  }
});

/** Move an interim bill's due-by (2026-08-22) — re-arms the W41 mid-stay payment reminder clock. */
foliosRouter.post("/interim-payments/:id/due-by", requireActorLevel("L1"), validateBody(setInterimDueByRequestSchema), async (req, res, next) => {
  try {
    const actor = { actorId: req.actor!.actorId, actorLevel: req.actor!.level as "L1" | "L2" | "L3" | "L4" };
    res.json(await setInterimPaymentDueBy(prisma, actor, req.params.id, req.body.dueBy));
  } catch (e) {
    next(e);
  }
});

/** The guest's promise on an interim bill (2026-08-22) — a dated one moves the reminder clock. */
foliosRouter.post("/interim-payments/:id/promise", requireActorLevel("L1"), validateBody(interimPaymentPromiseRequestSchema), async (req, res, next) => {
  try {
    const actor = { actorId: req.actor!.actorId, actorLevel: req.actor!.level as "L1" | "L2" | "L3" | "L4" };
    res.json(await recordInterimPaymentPromise(prisma, actor, req.params.id, req.body));
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/invoices/:id/dispatch", requireActorLevel("L1"), validateBody(dispatchInvoiceRequestSchema), async (req, res, next) => {
  try {
    const updated = await s9Service.dispatchInvoice(prisma, req.params.id, req.actor!.actorId, { ...req.body, actorLevel: req.actor?.level });
    res.json(updated);
  } catch (e) {
    next(e);
  }
});

foliosRouter.post(
  "/invoices/:id/record-payment-event",
  requireActorLevel("L2"),
  validateBody(recordInvoicePaymentEventRequestSchema),
  async (req, res, next) => {
    try {
      const updated = await s9Service.recordInvoicePaymentEvent(prisma, req.params.id, req.actor!.actorId, req.body);
      res.json(updated);
    } catch (e) {
      next(e);
    }
  },
);

// ─── Split-billing (Phase 2) ────────────────────────────────────────────────────
// Router-level auth is L1 minimum — the service escalates to L2+ when the folio's entry
// is at S8/S9 (settlement/closure). All three routes go through the same policy
// (`enforceSplitBillingEditAllowed`) which does the stage-aware authority check.

foliosRouter.patch(
  "/folios/:id/billing-model-defaults",
  requireActorLevel("L1"),
  validateBody(updateBillingModelDefaultsRequestSchema),
  async (req, res, next) => {
    try {
      const updated = await splitBillingService.updateBillingModelDefaults(
        prisma,
        req.params.id,
        { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
        req.body,
      );
      res.json(updated);
    } catch (e) {
      next(e);
    }
  },
);

foliosRouter.patch(
  "/folios/:id/lines/:lineId/billing-model",
  requireActorLevel("L1"),
  validateBody(reassignFolioLineBillingModelRequestSchema),
  async (req, res, next) => {
    try {
      const updated = await splitBillingService.reassignFolioLineBillingModel(
        prisma,
        req.params.id,
        req.params.lineId,
        { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
        req.body,
      );
      res.json(updated);
    } catch (e) {
      next(e);
    }
  },
);

foliosRouter.patch(
  "/folios/:id/lines/billing-model-bulk",
  requireActorLevel("L1"),
  validateBody(reassignFolioLinesBulkRequestSchema),
  async (req, res, next) => {
    try {
      const summary = await splitBillingService.reassignFolioLinesBillingModelBulk(
        prisma,
        req.params.id,
        { actorId: req.actor!.actorId, actorLevel: req.actor!.level },
        req.body,
      );
      res.json(summary);
    } catch (e) {
      next(e);
    }
  },
);

/**
 * Who pays, changed while the guest is staying (2026-10-26) — in place on the Stay step, never by
 * sending the booking back to Set up. The FOM; the desk picks whether the charges already on the
 * bill move too; money already received stays with whoever paid it. See payer-change-service.
 */
const payerChangeBody = z.object({
  billingModel: z.string().trim().min(1).max(40),
  moveExisting: z.boolean(),
  reason: z.string().trim().max(1000).nullable().optional(),
});
const payerActor = (req: { actor?: { actorId: string; level: unknown } }) => ({
  actorId: req.actor!.actorId,
  actorLevel: String(req.actor!.level) as "L1" | "L2" | "L3" | "L4",
});

foliosRouter.get("/entries/:id/payer", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await payerChangeService.readPayer(prisma, req.params.id));
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/entries/:id/payer-change/preview", requireActorLevel("L1"), validateBody(payerChangeBody), async (req, res, next) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.json(await payerChangeService.previewPayerChange(prisma, req.params.id, payerActor(req), req.body));
  } catch (e) {
    next(e);
  }
});

foliosRouter.post("/entries/:id/payer-change", requireActorLevel("L2"), validateBody(payerChangeBody), async (req, res, next) => {
  try {
    res.json(await payerChangeService.changePayerInStay(prisma, req.params.id, payerActor(req), req.body));
  } catch (e) {
    next(e);
  }
});
