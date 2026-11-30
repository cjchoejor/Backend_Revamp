import { issueWords } from "../../middleware/validate-body.js";
import express, { Router } from "express";
import { networkInterfaces } from "node:os";
import { prisma } from "../../db.js";
import {
  addGuestProfileContactRequestSchema,
  createGuestProfileRequestSchema,
  mintIdentityCapturePhoneTokenRequestSchema,
  confirmGuestIdentityDetailsRequestSchema,
  clearGuestIdentitySlotRequestSchema,
  setLeadGuestRequestSchema,
  swapGuestRowsRequestSchema,
  correctGuestDetailsRequestSchema,
  saveGuestIdentityDetailRequestSchema,
  applyIdentityOcrSuggestionRequestSchema,
  searchGuestProfilesQuerySchema,
  verifyGuestIdentityRequestSchema,
} from "../../dtos/14-guest-profiles/request-schemas.js";
import { requireActorLevel } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate-body.js";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { signIdentityCaptureToken } from "../../lib/identity-capture-token.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import * as guestProfileService from "../../services/domain/guest-profile-service.js";
import * as identityProofService from "../../services/domain/guest-identity-proof-service.js";
import * as identityOcrService from "../../services/domain/identity-ocr-service.js";
import { correctGuestDetails } from "../../services/domain/guest-details-correction-service.js";

export const guestProfilesRouter = Router();

guestProfilesRouter.get("/guest-profiles", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const parsed = searchGuestProfilesQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new ValidationError(issueWords(parsed.error.issues[0]!), parsed.error.flatten());
    const result = await guestProfileService.searchGuestProfiles(prisma, parsed.data);
    res.json(result);
  } catch (e) {
    next(e);
  }
});

// Guests already on file with a phone or an email — the Wrap up dropdown while the desk types
// (`partial`), and the exact check when the guest staying is named (2026-10-28). Registered before
// "/guest-profiles/:id", which would otherwise read "on-file" as an id.
guestProfilesRouter.get("/guest-profiles/on-file", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const q = (k: string) => (typeof req.query[k] === "string" ? (req.query[k] as string).slice(0, 120) : "");
    const guests = await guestProfileService.findGuestsOnFile(prisma, {
      phone: q("phone") || null,
      email: q("email") || null,
      partial: q("partial") !== "false",
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({ guests });
  } catch (e) {
    next(e);
  }
});

guestProfilesRouter.get("/guest-profiles/:id", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const profile = await guestProfileService.getGuestProfileById(prisma, req.params.id);
    res.json(profile);
  } catch (e) {
    next(e);
  }
});

guestProfilesRouter.post(
  "/guest-profiles",
  requireActorLevel("L1"),
  validateBody(createGuestProfileRequestSchema),
  async (req, res, next) => {
    try {
      const created = await guestProfileService.createGuestProfile(
        prisma,
        req.actor!.actorId,
        req.actor!.level,
        req.body,
      );
      res.status(201).json(created);
    } catch (e) {
      next(e);
    }
  },
);

/**
 * Wrap up at Inquiry (2026-10-10): the phone or email the guest gave once rooms were chosen.
 * Fills an empty field only — see `addGuestProfileContact`. L1: the desk on the phone asks.
 */
guestProfilesRouter.post(
  "/guest-profiles/:id/contact",
  requireActorLevel("L1"),
  validateBody(addGuestProfileContactRequestSchema),
  async (req, res, next) => {
    try {
      const out = await guestProfileService.addGuestProfileContact(prisma, req.actor!.actorId, req.actor!.level, req.params.id, req.body);
      res.json(out);
    } catch (e) {
      next(e);
    }
  },
);

/**
 * Guest ID proof upload (2026-08-10) — the request BODY is the raw file bytes (photo or PDF
 * scan), NOT JSON: base64-in-JSON would inflate a phone photo ~33% and trip the app-level
 * json body limit, so the route mounts its own raw parser. The app-level `express.json()`
 * skips non-JSON content types, leaving the body untouched for it. Metadata rides in query
 * params; the file's type is the Content-Type header. L1 — the receptionist holding the
 * document is exactly who captures it.
 */
guestProfilesRouter.post(
  "/entries/:id/identity-proofs",
  requireActorLevel("L1"),
  express.raw({ type: ["image/*", "application/pdf", "application/octet-stream"], limit: "12mb" }),
  async (req, res, next) => {
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new ValidationError(
          "Send the file bytes as the raw request body with Content-Type set to the file's type (e.g. image/jpeg)",
        );
      }
      const q = req.query;
      const created = await identityProofService.storeIdentityProof(prisma, req.params.id, req.actor!.actorId, {
        bytes: req.body,
        mimeType: String(req.headers["content-type"] ?? "").split(";")[0].trim(),
        fileName: typeof q.fileName === "string" && q.fileName.trim() ? q.fileName : null,
        documentType: typeof q.documentType === "string" && q.documentType.trim() ? q.documentType : null,
        note: typeof q.note === "string" && q.note.trim() ? q.note : null,
        subjectKey: typeof q.subjectKey === "string" && q.subjectKey.trim() ? q.subjectKey : null,
        subjectLabel: typeof q.subjectLabel === "string" && q.subjectLabel.trim() ? q.subjectLabel : null,
      });
      // Server-side OCR/QR extraction (2026-08-18) — the desk has no phone-side reading, so
      // the W39 worker suggests fields off the stored bytes; best-effort, never blocks the upload.
      void identityOcrService.enqueueServerExtraction(prisma, created.id, req.actor!.actorId);
      res.status(201).json(created);
    } catch (e) {
      next(e);
    }
  },
);

/**
 * Phone capture handoff (2026-08-12): mint the short-lived scoped token the desk encodes into
 * a QR code so a phone — with no staff session — can photograph one guest's ID and upload it.
 * L1: the operator handing the phone over is exactly who authorises the capture; every upload
 * made with the token is attributed to them. Fails early on sealed/profile-less bookings so
 * the QR never leads to a dead capture page. `lanIps` lets the desk build a phone-reachable
 * URL when it is itself browsing via localhost.
 */
guestProfilesRouter.post(
  "/entries/:id/identity-proofs/phone-token",
  requireActorLevel("L1"),
  validateBody(mintIdentityCapturePhoneTokenRequestSchema),
  async (req, res, next) => {
    try {
      const entry = await prisma.entry.findUnique({
        where: { id: req.params.id },
        select: { id: true, status: true, guestProfileId: true },
      });
      if (!entry) throw new NotFoundError("Entry");
      enforceEntryNotSealedForWorkingAction({ status: entry.status });
      if (!entry.guestProfileId) {
        throw new ValidationError("This booking has no guest profile to attach ID proofs to");
      }
      const allSlots = req.body.allSlots === true;
      const { token, expiresAt } = signIdentityCaptureToken({
        entryId: entry.id,
        // All-guests mode carries no pinned slot — the phone names one per photo and the
        // upload route validates it against the entry's derived party.
        subjectKey: allSlots ? null : (req.body.subjectKey ?? null),
        subjectLabel: allSlots ? null : (req.body.subjectLabel ?? null),
        allSlots,
        mintedBy: req.actor!.actorId,
      });
      // Non-internal IPv4 addresses of this machine — the desk swaps them in for
      // localhost so the QR points somewhere a phone on the hotel Wi-Fi can reach.
      const lanIps = Object.values(networkInterfaces())
        .flatMap((addrs) => addrs ?? [])
        .filter((a) => a.family === "IPv4" && !a.internal)
        .map((a) => a.address);
      res.status(201).json({ token, expiresAt, lanIps });
    } catch (e) {
      next(e);
    }
  },
);

/** Arrival guest-detail table: save one party member's typed details (upsert per slot). */
guestProfilesRouter.put(
  "/entries/:id/identity-details",
  requireActorLevel("L1"),
  validateBody(saveGuestIdentityDetailRequestSchema),
  async (req, res, next) => {
    try {
      const saved = await identityProofService.saveGuestIdentityDetail(prisma, req.params.id, req.actor!.actorId, req.body);
      res.json(saved);
    } catch (e) {
      next(e);
    }
  },
);

/** Confirm (or unlock) guests' typed details — a confirmed row refuses further edits. */
guestProfilesRouter.post(
  "/entries/:id/identity-details/confirm",
  requireActorLevel("L1"),
  validateBody(confirmGuestIdentityDetailsRequestSchema),
  async (req, res, next) => {
    try {
      const outcome = await identityProofService.setGuestIdentityDetailConfirmation(
        prisma,
        req.params.id,
        req.actor!.actorId,
        req.body,
      );
      res.json(outcome);
    } catch (e) {
      next(e);
    }
  },
);

/** Mark one adult of the party as the lead (2026-10-23). */
guestProfilesRouter.post(
  "/entries/:id/identity-details/lead",
  requireActorLevel("L1"),
  validateBody(setLeadGuestRequestSchema),
  async (req, res, next) => {
    try {
      res.json(await identityProofService.setLeadGuest(prisma, req.params.id, req.actor!.actorId, req.body));
    } catch (e) {
      next(e);
    }
  },
);

/** Correct the guest's name, phone and email — the shared record, said on every booking it reaches (2026-11-25). */
guestProfilesRouter.post(
  "/entries/:id/guest/details",
  requireActorLevel("L1"),
  validateBody(correctGuestDetailsRequestSchema),
  async (req, res, next) => {
    try {
      res.json(
        await correctGuestDetails(prisma, req.params.id, { actorId: req.actor!.actorId, actorLevel: req.actor!.level as "L1" | "L2" | "L3" | "L4" }, req.body),
      );
    } catch (e) {
      next(e);
    }
  },
);

/** Swap two guests' rows — everything recorded on each moves to the other (2026-11-25). */
guestProfilesRouter.post(
  "/entries/:id/identity-details/swap",
  requireActorLevel("L1"),
  validateBody(swapGuestRowsRequestSchema),
  async (req, res, next) => {
    try {
      res.json(await identityProofService.swapGuestRows(prisma, req.params.id, req.actor!.actorId, req.body, req.actor!.level));
    } catch (e) {
      next(e);
    }
  },
);

/** Clear one guest's row — the typed details, the ID photo, or both (2026-10-23). */
guestProfilesRouter.post(
  "/entries/:id/identity-details/clear",
  requireActorLevel("L1"),
  validateBody(clearGuestIdentitySlotRequestSchema),
  async (req, res, next) => {
    try {
      res.json(await identityProofService.clearGuestIdentitySlot(prisma, req.params.id, req.actor!.actorId, req.body));
    } catch (e) {
      next(e);
    }
  },
);

guestProfilesRouter.get("/entries/:id/identity-proofs", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const [list, suggestions] = await Promise.all([
      identityProofService.listIdentityProofsForEntry(prisma, req.params.id),
      // OCR/QR suggestions per photo (2026-08-18) — the desk renders the unapplied ones under
      // the guest's row; Apply goes through the same detail save as typing.
      identityOcrService.listOcrSuggestionsForEntry(prisma, req.params.id),
    ]);
    // A desk with this guest table open and IDs still to capture: the page reader is loaded now,
    // so the first CID read does not wait twenty seconds for it to start (2026-10-29, operator:
    // "it is really slow, 30 s to a minute"). Each read keeps it loaded ten more minutes; it never
    // holds this answer up.
    if (list.coverage && !list.coverage.satisfied && !identityOcrService.serverOcrDisabled()) {
      void import("../../lib/identity-ocr/layout-ocr.js")
        .then((m) => m.warmLayoutOcr())
        .catch((err) => console.warn("[identity-proofs] layout model warm-up:", err instanceof Error ? err.message : err));
    }
    res.json({ ...list, suggestions });
  } catch (e) {
    next(e);
  }
});

/** Re-run the server-side extraction for one photo (L1; queued on W39, answers 202). */
guestProfilesRouter.post("/identity-proofs/:id/ocr", requireActorLevel("L1"), async (req, res, next) => {
  try {
    if (identityOcrService.serverOcrDisabled()) {
      res.status(409).json({ error: "OCR_DISABLED", message: "Server-side OCR is switched off (OCR_DISABLE=true)" });
      return;
    }
    // Marked queued before the answer, so the desk's next read shows the reading under way.
    await identityOcrService.markOcrQueued(prisma, req.params.id);
    const engine = await (await import("../../services/infrastructure/timer-management-service.js")).getTimerEngine();
    await engine.schedule("IDENTITY_OCR_W39", { photoDocumentId: req.params.id, actorId: req.actor!.actorId, force: true }, { startAfter: new Date() });
    res.status(202).json({ queued: true, photoDocumentId: req.params.id });
  } catch (e) {
    next(e);
  }
});

/** Apply an OCR/QR suggestion to the guest-detail row (with optional operator corrections). */
guestProfilesRouter.post(
  "/identity-ocr-suggestions/:id/apply",
  requireActorLevel("L1"),
  validateBody(applyIdentityOcrSuggestionRequestSchema),
  async (req, res, next) => {
    try {
      const overrides = Object.fromEntries(
        Object.entries(req.body?.overrides ?? {}).filter(([, v]) => typeof v === "string" && v.trim()),
      ) as Record<string, string>;
      res.json(await identityOcrService.applyOcrSuggestion(prisma, req.actor!.actorId, req.params.id, overrides));
    } catch (e) {
      next(e);
    }
  },
);

guestProfilesRouter.post("/identity-ocr-suggestions/:id/dismiss", requireActorLevel("L1"), async (req, res, next) => {
  try {
    res.json(await identityOcrService.dismissOcrSuggestion(prisma, req.actor!.actorId, req.params.id));
  } catch (e) {
    next(e);
  }
});

guestProfilesRouter.get("/identity-proofs/:id/file", requireActorLevel("L1"), async (req, res, next) => {
  try {
    const f = await identityProofService.readIdentityProofFile(prisma, req.params.id);
    res.setHeader("Content-Type", f.mimeType);
    res.setHeader("Content-Disposition", `inline; filename="${f.fileName.replace(/"/g, "")}"`);
    // A guest's ID must never land in a shared cache.
    res.setHeader("Cache-Control", "private, no-store");
    res.send(f.bytes);
  } catch (e) {
    next(e);
  }
});

guestProfilesRouter.post(
  "/guest-profiles/:id/verify-identity",
  requireActorLevel("L1"),
  validateBody(verifyGuestIdentityRequestSchema),
  async (req, res, next) => {
    try {
      const { entryId, verificationPath, documentType, documentNumber, issuingCountry, expiryDate } = req.body;
      const updated = await guestProfileService.recordVerification(prisma, req.params.id, req.actor!.actorId, {
        entryId,
        verificationPath,
        documentType,
        documentNumber,
        issuingCountry,
        expiryDate,
      }, req.actor!.level as "L1" | "L2" | "L3" | "L4");
      res.json(updated);
    } catch (e) {
      next(e);
    }
  },
);
