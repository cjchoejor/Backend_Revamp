import { formatMoment } from "../infrastructure/stage-email-helpers.js";
import { endedWord } from "../../lib/plain-words.js";
import { nuWords } from "./checkin-payment-service.js";
import type { PrismaClient } from "@prisma/client";
import { cleanPaymentBank } from "../../lib/payment-bank.js";
import { InvoiceState, InvoiceType, PaymentDirection, Prisma, Stage } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { allocateReadableId } from "../../lib/readable-id.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { applyInboundPaymentToFolioOutstanding } from "../../lib/folio-outstanding-from-payment.js";
import { splitStayAndExtras } from "../../lib/folio-stay-extras.js";
import { round2, sumMoney, toDecimal, ZERO } from "../../lib/money.js";
import {
  enforceInterimGuestAnswerRecordedBeforePayment,
  enforceInterimInvoiceDispatchedBeforePayment,
  enforceInterimPaymentStage,
} from "../../policies/35-interim-payment/p80-interim-payment-gates.js";
import { buildEntryBillingSummary } from "./entry-billing-summary-service.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { hotelTodayUtc } from "../../lib/stay-dates.js";
import { latestDispatchedInForce, retireSupersededReplyWaitsBestEffort } from "../../lib/reply-waits.js";

type Tx = Prisma.TransactionClient;
type Db = PrismaClient | Tx;
type Actor = { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" };

/**
 * Interim payments (2026-08-21, operator ruling): "sometimes when a guest stays for a longer
 * period, the hotel needs to get a certain payment halfway through the stay" — and a stay
 * extension is conditioned on one. The figure is the operator's: a % or a Nu amount of the
 * PROJECTED total — nights slept + nights to come (extension included) + every other charge
 * already on the folio — net of money already received. The backend does the arithmetic and
 * prints it on the INTERIM invoice; the desk shows it, never computes it.
 *
 * Same order as S3's advance: the interim invoice goes out → the guest's answer is recorded →
 * the money is logged (Policy 80). Two triggers: MANUAL (any time) and NIGHT_AUDIT (config
 * `interimPayment.schedule` — every N nights slept, the audit raises a SUGGESTED request for
 * the desk to put a figure on).
 */

export type InterimAsk = { mode: "PERCENT" | "AMOUNT"; value: number };

export type InterimFigures = {
  currency: string;
  checkIn: string | null;
  /** The projected checkout — the NEW date when an extension is being projected. */
  checkOut: string | null;
  nightsTotal: number;
  nightsSlept: number;
  nightsToCome: number;
  /** Whole-stay room total (tax-inclusive, post-discount) — quote/frozen, or the extension projection. */
  projectedRoomTotal: number;
  /** Every non-room charge on the folio so far (F&B, services, extras…), tax included. */
  otherChargesSoFar: number;
  /** = projectedRoomTotal + otherChargesSoFar. */
  projectedTotal: number;
  /** Room nights already posted by the night audit (tax included) — informational. */
  roomChargesPostedSoFar: number;
  billedSoFar: number;
  /** Payments IN − OUT to date (advance + earlier interim payments). */
  receivedSoFar: number;
  outstandingNow: number;
  ask: InterimAsk | null;
  /** What the ask comes to in money (before netting what is already received). */
  askAmount: number | null;
  /** = max(0, askAmount − receivedSoFar), capped at what the stay can still owe. */
  dueNow: number | null;
  /** Left to pay at checkout after the interim payment. */
  balanceAtCheckout: number | null;
  /** "50% of the projected total" / "Nu 20,000.00". */
  askLabel: string | null;
  projectionSource: "QUOTE" | "EXTENSION_PREVIEW" | "LEDGER_RUN_RATE";
};


// ── Mid-stay payment reminder (2026-08-22, operator request: "need a timer for a reminder to get
// that mid-stay payment") ───────────────────────────────────────────────────────────────────
// Every interim bill carries `dueBy` — when the money is expected — and the W41 clock fires
// there while the bill is unpaid: a reminder on the booking (trace + notification), re-armed
// every `repeatEveryHours` up to `maxReminders`. Cancelled the moment the bill is paid,
// withdrawn or lapsed. It gates nothing — Policy 80 and W40 stay the teeth.

export type InterimReminderPolicy = {
  enabled: boolean;
  /** A long-stay bill is due this many hours after it is generated. */
  dueAfterHours: number;
  /** An extension's bill is due this many hours BEFORE its held nights lapse. */
  extensionLeadHours: number;
  /** While unpaid past the due-by, remind again every N hours (0 = once). */
  repeatEveryHours: number;
  /** Cap on reminders raised per bill. */
  maxReminders: number;
};
const REMINDER_DEFAULTS: InterimReminderPolicy = { enabled: true, dueAfterHours: 24, extensionLeadHours: 6, repeatEveryHours: 24, maxReminders: 5 };
const REMINDER_TIMER_CODE = "INTERIM_PAYMENT_REMINDER_W41" as const;

export async function loadInterimReminderPolicy(prisma: PrismaClient): Promise<InterimReminderPolicy> {
  try {
    const raw = await requireActiveConfigValue<Partial<InterimReminderPolicy>>(prisma, "interimPayment.reminder");
    const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d);
    return {
      enabled: raw?.enabled !== false,
      dueAfterHours: num(raw?.dueAfterHours, REMINDER_DEFAULTS.dueAfterHours),
      extensionLeadHours: num(raw?.extensionLeadHours, REMINDER_DEFAULTS.extensionLeadHours),
      repeatEveryHours: num(raw?.repeatEveryHours, REMINDER_DEFAULTS.repeatEveryHours),
      maxReminders: Math.max(1, Math.floor(num(raw?.maxReminders, REMINDER_DEFAULTS.maxReminders))),
    };
  } catch {
    return { ...REMINDER_DEFAULTS };
  }
}

/**
 * When the money is expected. The operator's date wins (must be ahead of now); otherwise the
 * policy's default — a long-stay bill `dueAfterHours` from now, an extension's bill
 * `extensionLeadHours` before its held nights lapse (never less than an hour from now).
 */
export function resolveInterimDueBy(
  policy: InterimReminderPolicy,
  input: { kind: "LONG_STAY" | "EXTENSION"; now: Date; holdExpiresAt?: Date | null; requested?: string | Date | null },
): Date | null {
  if (input.requested) {
    const d = input.requested instanceof Date ? input.requested : new Date(input.requested);
    if (Number.isNaN(d.getTime())) throw new ValidationError("The due time does not read as a date and time");
    if (d.getTime() <= input.now.getTime() + 60_000) throw new ValidationError("The due time has to be later than now");
    return d;
  }
  if (!policy.enabled) return null;
  const H = 3_600_000;
  if (input.kind === "EXTENSION" && input.holdExpiresAt) {
    const lead = input.holdExpiresAt.getTime() - policy.extensionLeadHours * H;
    return new Date(Math.max(lead, input.now.getTime() + H));
  }
  return new Date(input.now.getTime() + policy.dueAfterHours * H);
}

/** Cancel every SCHEDULED reminder clock owned by one interim bill (best-effort). */
export async function cancelInterimPaymentReminder(prisma: PrismaClient, requestId: string, cancelledBy: string, reason: string) {
  const timers = await prisma.timerRecord.findMany({
    where: { entityType: "InterimPaymentRequest", entityId: requestId, timerCode: REMINDER_TIMER_CODE, status: "SCHEDULED" },
  });
  if (timers.length === 0) return 0;
  const engine = await getTimerEngine();
  const now = new Date();
  await Promise.all(timers.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId).catch(() => {}) : Promise.resolve())));
  await prisma.timerRecord.updateMany({
    where: { id: { in: timers.map((t) => t.id) } },
    data: { status: "CANCELLED", cancelledAt: now, cancelledBy, cancelledReason: reason },
  });
  await prisma.interimPaymentRequest.updateMany({
    where: { id: requestId, reminderTimerRecordId: { in: timers.map((t) => t.id) } },
    data: { reminderTimerRecordId: null },
  });
  return timers.length;
}

/** The extension's bill — looked up by the extension id (lapse / withdrawal paths). */
export async function cancelInterimReminderForExtension(prisma: PrismaClient, stayExtensionRequestId: string, cancelledBy: string, reason: string) {
  const req = await prisma.interimPaymentRequest.findUnique({ where: { stayExtensionRequestId }, select: { id: true } });
  if (!req) return 0;
  return cancelInterimPaymentReminder(prisma, req.id, cancelledBy, reason);
}

/** A new ask replaces the older open ones (REPLACED_BY_NEW_ASK) — their clocks go with them. */
async function cancelStaleInterimRemindersForEntry(prisma: PrismaClient, entryId: string, keepRequestId: string, cancelledBy: string) {
  const stale = await prisma.timerRecord.findMany({
    where: { entryId, timerCode: REMINDER_TIMER_CODE, status: "SCHEDULED", entityType: "InterimPaymentRequest", NOT: { entityId: keepRequestId } },
    select: { entityId: true },
  });
  for (const id of new Set(stale.map((t) => t.entityId))) await cancelInterimPaymentReminder(prisma, id, cancelledBy, "REPLACED_BY_NEW_ASK").catch(() => {});
}

/**
 * Arm (or re-arm) the W41 reminder clock for one bill. Post-transaction and best-effort, like
 * the W40 hold clock: a pg-boss hiccup never rolls the bill back. `firesAt` defaults to the
 * bill's `dueBy`; a repeat reminder passes its own moment.
 */
export async function armInterimPaymentReminder(prisma: PrismaClient, input: { requestId: string; actorId: string; firesAt?: Date | null }) {
  const req = await prisma.interimPaymentRequest.findUnique({ where: { id: input.requestId }, select: { id: true, entryId: true, dueBy: true, state: true } });
  if (!req) return null;
  if (req.state !== "REQUESTED" && req.state !== "BILLED") return null;
  const firesAt = input.firesAt ?? req.dueBy;
  if (!firesAt) return null;
  await cancelInterimPaymentReminder(prisma, req.id, input.actorId, "RE_ARMED");
  const engine = await getTimerEngine();
  const timer = await prisma.timerRecord.create({
    data: {
      entryId: req.entryId,
      entityType: "InterimPaymentRequest",
      entityId: req.id,
      timerType: REMINDER_TIMER_CODE,
      timerCode: REMINDER_TIMER_CODE,
      stageContext: Stage.S7,
      dueAt: firesAt,
      firesAt,
      status: "SCHEDULED",
      createdBy: input.actorId,
      payload: { interimPaymentRequestId: req.id, dueBy: req.dueBy?.toISOString() ?? null },
    },
  });
  const jobId = await engine.schedule(REMINDER_TIMER_CODE, { interimPaymentRequestId: req.id, timerRecordId: timer.id }, { startAfter: firesAt });
  await prisma.timerRecord.update({ where: { id: timer.id }, data: { pgBossJobId: jobId } });
  await prisma.interimPaymentRequest.update({ where: { id: req.id }, data: { reminderTimerRecordId: timer.id } });
  return timer;
}

export type InterimPaymentPromise = { kind: "NOW" | "BY_DATE"; promisedBy?: string | null; note?: string | null };

/**
 * "by 25 Aug 2026 — “will transfer after lunch”" / "at the desk" — the guest's promise in one
 * line, shared by the interim document, its email and the desk so they cannot word it apart.
 */
export function describeInterimPromise(
  req: { promiseKind: string | null; promisedBy: Date | null; promiseNote: string | null },
  formatDate: (d: Date) => string,
): string | null {
  if (!req.promiseKind) return null;
  const note = req.promiseNote?.trim() ? ` — “${req.promiseNote.trim()}”` : "";
  if (req.promiseKind === "BY_DATE" && req.promisedBy) return `by ${formatDate(req.promisedBy)}${note}`;
  return `at the desk${note}`;
}

/**
 * The guest's promise (2026-08-22, operator request — "before sending the interim bill, put the
 * option to put when they are going to pay, a promised time like S3's advance"). Recorded
 * before the bill goes out (desk order, not a gate — the S3 plan is advisory too). A dated
 * promise BECOMES the bill's due-by, so the W41 reminder fires at the guest's own time;
 * "paying at the desk" leaves the default due-by standing in case it slips. An extension's
 * promise cannot land after its held nights lapse (W40 would release them first).
 */
export async function recordInterimPaymentPromise(prisma: PrismaClient, actor: Actor, requestId: string, input: InterimPaymentPromise) {
  const req = await prisma.interimPaymentRequest.findUnique({
    where: { id: requestId },
    include: { entry: { select: { inquiryId: true } }, stayExtensionRequest: { select: { state: true, holdExpiresAt: true } } },
  });
  if (!req) throw new NotFoundError("InterimPaymentRequest");
  if (req.state !== "REQUESTED" && req.state !== "BILLED") {
    throw new ValidationError(`This mid-stay bill is ${interimStateWord(req.state)} — nothing is promised against it`);
  }
  const now = new Date();
  let promisedBy: Date | null = null;
  if (input.kind === "BY_DATE") {
    if (!input.promisedBy) throw new ValidationError("Pick the date and time the guest promised");
    promisedBy = new Date(input.promisedBy);
    if (Number.isNaN(promisedBy.getTime())) throw new ValidationError("The promised time does not read as a date and time");
    if (promisedBy.getTime() <= now.getTime() + 60_000) throw new ValidationError("The promised time has to be later than now");
    const ext = req.stayExtensionRequest;
    if (ext && (ext.state === "REQUESTED" || ext.state === "BILLED") && promisedBy.getTime() > ext.holdExpiresAt.getTime()) {
      throw new ValidationError(
        `The extra nights are let go at ${formatMoment(ext.holdExpiresAt)} if unpaid — the promised time has to be before then, or cancel the extension and ask for it nearer the time`,
      );
    }
  }
  const updated = await prisma.interimPaymentRequest.update({
    where: { id: req.id },
    data: {
      promiseKind: input.kind,
      promisedBy,
      promiseNote: input.note?.trim() || null,
      promiseRecordedAt: now,
      promiseRecordedBy: actor.actorId,
      ...(promisedBy ? { dueBy: promisedBy } : {}),
    },
  });
  await prisma.traceEvent.create({
    data: {
      eventType: "INTERIM_PAYMENT.PROMISE_RECORDED",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "InterimPaymentRequest",
      entityId: req.id,
      operation: "UPDATE",
      timestamp: now,
      stageContext: Stage.S7,
      inquiryId: req.entry.inquiryId,
      entryId: req.entryId,
      payload: {
        entryId: req.entryId,
        kind: input.kind,
        promisedBy: promisedBy?.toISOString() ?? null,
        note: input.note?.trim() || null,
        priorPromiseKind: req.promiseKind,
        priorPromisedBy: req.promisedBy?.toISOString() ?? null,
        dueBy: updated.dueBy?.toISOString() ?? null,
        billedAlready: req.state === "BILLED",
      } as Prisma.InputJsonValue,
      createdBy: actor.actorId,
    },
  });
  if (promisedBy) await armInterimPaymentReminder(prisma, { requestId: req.id, actorId: actor.actorId }).catch(() => {});
  return updated;
}

/** Move a bill's due-by (desk: "the guest says Friday") — re-arms the reminder clock. */
export async function setInterimPaymentDueBy(prisma: PrismaClient, actor: Actor, requestId: string, dueBy: string) {
  const req = await prisma.interimPaymentRequest.findUnique({ where: { id: requestId }, include: { entry: { select: { inquiryId: true } } } });
  if (!req) throw new NotFoundError("InterimPaymentRequest");
  if (req.state !== "REQUESTED" && req.state !== "BILLED") {
    throw new ValidationError(`This mid-stay bill is ${interimStateWord(req.state)} — its due time no longer applies`);
  }
  const now = new Date();
  const policy = await loadInterimReminderPolicy(prisma);
  const next = resolveInterimDueBy(policy, { kind: req.kind, now, requested: dueBy });
  const updated = await prisma.interimPaymentRequest.update({ where: { id: req.id }, data: { dueBy: next } });
  await prisma.traceEvent.create({
    data: {
      eventType: "INTERIM_PAYMENT.DUE_BY_SET",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "InterimPaymentRequest",
      entityId: req.id,
      operation: "UPDATE",
      timestamp: now,
      stageContext: Stage.S7,
      inquiryId: req.entry.inquiryId,
      entryId: req.entryId,
      payload: { entryId: req.entryId, priorDueBy: req.dueBy?.toISOString() ?? null, dueBy: next?.toISOString() ?? null } as Prisma.InputJsonValue,
      createdBy: actor.actorId,
    },
  });
  if (next) await armInterimPaymentReminder(prisma, { requestId: req.id, actorId: actor.actorId }).catch(() => {});
  return updated;
}

const DAY_MS = 86_400_000;
const n2 = (d: Prisma.Decimal): number => Number(round2(d));
const isoDay = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);


export function describeInterimAsk(ask: InterimAsk | null, currency = "BTN"): string | null {
  if (!ask) return null;
  if (ask.mode === "PERCENT") return `${ask.value}% of the projected total`;
  return `${currency === "BTN" ? "Nu" : currency} ${ask.value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * The figures behind an interim ask — all Decimal-safe, all from the ledger + the booking's
 * priced basis. `projection` (stay extension) swaps the whole-stay room total and checkout for
 * the extended ones; without it the stay total is what the booking is priced on today.
 */
export async function computeInterimFigures(
  prisma: PrismaClient,
  entryId: string,
  opts?: { projection?: { checkOut: Date; roomTotal: number } | null; ask?: InterimAsk | null },
): Promise<InterimFigures> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      checkInDate: true,
      checkOutDate: true,
      reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true } },
      folio: { select: { id: true, lines: true, payments: true, outstandingBalance: true } },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  const summary = await buildEntryBillingSummary(prisma, entryId);
  const currency = summary.currency ?? "BTN";

  const checkIn = entry.reservation?.frozenCheckInDate ?? entry.checkInDate ?? null;
  const checkOut = opts?.projection?.checkOut ?? entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate ?? null;
  const nightsTotal = checkIn && checkOut ? Math.max(0, Math.round((checkOut.getTime() - checkIn.getTime()) / DAY_MS)) : 0;
  const today = hotelTodayUtc();
  const nightsSlept = checkIn ? Math.max(0, Math.min(nightsTotal, Math.round((today.getTime() - checkIn.getTime()) / DAY_MS))) : 0;
  const nightsToCome = Math.max(0, nightsTotal - nightsSlept);

  // The posted part of the quoted stay = what the night audit posted for each night — the room
  // charge, the meal plan's own line (since 2026-09-11) — and the SC/GST beside each. The quoted
  // stay total already holds all of it, so none of it may count again as "other charges".
  // Everything else on the ledger — F&B ordered, services, extras and their own tax — is carried
  // as-is. (2026-10-26: this read the audit-run stamp to find the tax, which the per-booking audit
  // does not write, and counted the meal-plan line as an extra; both pushed the projected total —
  // and so the ask — above what the stay costs.)
  // One rule with the billing summary's "added during the stay" (2026-11-10): lib/folio-stay-extras.
  const split = splitStayAndExtras(entry.folio?.lines ?? []);
  const roomPosted = split.stayPosted;
  const billed = split.billed;
  const otherCharges = split.extrasTotal;

  let projectedRoom: Prisma.Decimal;
  let projectionSource: InterimFigures["projectionSource"];
  if (opts?.projection) {
    projectedRoom = toDecimal(opts.projection.roomTotal);
    projectionSource = "EXTENSION_PREVIEW";
  } else if (summary.stayTotal.amount != null) {
    projectedRoom = toDecimal(summary.stayTotal.amount);
    projectionSource = "QUOTE";
  } else {
    // Legacy booking with no priced quote: run the posted nights' average forward.
    const perNight = nightsSlept > 0 ? roomPosted.div(nightsSlept) : ZERO;
    projectedRoom = roomPosted.add(perNight.mul(nightsToCome));
    projectionSource = "LEDGER_RUN_RATE";
  }
  const projectedTotal = round2(projectedRoom.add(otherCharges));

  const payments = entry.folio?.payments ?? [];
  const paidIn = sumMoney(payments.filter((p) => p.paymentDirection === "IN").map((p) => p.amount));
  const paidOut = sumMoney(payments.filter((p) => p.paymentDirection === "OUT").map((p) => p.amount));
  const received = round2(paidIn.sub(paidOut));

  const ask = opts?.ask ?? null;
  let askAmount: Prisma.Decimal | null = null;
  let dueNow: Prisma.Decimal | null = null;
  let balanceAtCheckout: Prisma.Decimal | null = null;
  if (ask) {
    if (!Number.isFinite(ask.value) || ask.value <= 0) throw new ValidationError("The amount asked must be above zero");
    if (ask.mode === "PERCENT" && ask.value > 100) throw new ValidationError("A percentage ask is at most 100%");
    askAmount = ask.mode === "PERCENT" ? round2(projectedTotal.mul(ask.value).div(100)) : round2(toDecimal(ask.value));
    const stillOwed = projectedTotal.sub(received);
    const raw = askAmount.sub(received);
    dueNow = round2(raw.lt(ZERO) ? ZERO : raw.gt(stillOwed) ? (stillOwed.lt(ZERO) ? ZERO : stillOwed) : raw);
    const bal = projectedTotal.sub(received).sub(dueNow);
    balanceAtCheckout = round2(bal.lt(ZERO) ? ZERO : bal);
  }

  return {
    currency,
    checkIn: isoDay(checkIn),
    checkOut: isoDay(checkOut),
    nightsTotal,
    nightsSlept,
    nightsToCome,
    projectedRoomTotal: n2(projectedRoom),
    otherChargesSoFar: n2(otherCharges),
    projectedTotal: n2(projectedTotal),
    roomChargesPostedSoFar: n2(roomPosted),
    billedSoFar: n2(billed),
    receivedSoFar: n2(received),
    outstandingNow: summary.folio?.outstandingBalance ?? n2(toDecimal(entry.folio?.outstandingBalance ?? 0)),
    ask,
    askAmount: askAmount ? n2(askAmount) : null,
    dueNow: dueNow ? n2(dueNow) : null,
    balanceAtCheckout: balanceAtCheckout ? n2(balanceAtCheckout) : null,
    askLabel: describeInterimAsk(ask, currency),
    projectionSource,
  };
}

const OPEN_STATES = ["SUGGESTED", "REQUESTED", "BILLED"] as const;

async function loadEntryForInterim(db: Db, entryId: string) {
  const entry = await db.entry.findUnique({
    where: { id: entryId },
    select: {
      id: true,
      status: true,
      currentStage: true,
      inquiryId: true,
      folio: { select: { id: true, state: true } },
      segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { id: true } },
    },
  });
  if (!entry) throw new NotFoundError("Entry");
  if (!entry.folio) throw new ValidationError("This booking has no bill yet");
  return entry as typeof entry & { folio: NonNullable<typeof entry.folio> };
}

/**
 * Inside a transaction: mint the request + its INTERIM invoice (DRAFT). A SUGGESTED request
 * (night-audit prompt) of the same kind is converted in place; any other open LONG_STAY
 * request is withdrawn and its invoice superseded — one open ask at a time.
 */
export async function createInterimPaymentRequestTx(
  tx: Tx,
  actor: Actor,
  input: {
    entryId: string;
    kind: "LONG_STAY" | "EXTENSION";
    ask: InterimAsk;
    figures: InterimFigures;
    note?: string | null;
    stayExtensionRequestId?: string | null;
    promptedBy?: "MANUAL" | "NIGHT_AUDIT";
    /** When the money is expected — the W41 reminder clock fires here (null = no clock). */
    dueBy?: Date | null;
  },
) {
  const entry = await loadEntryForInterim(tx, input.entryId);
  enforceInterimPaymentStage({ currentStage: entry.currentStage, folioState: entry.folio.state });
  if (entry.status !== "ACTIVE") throw new ValidationError(entry.status === "PARKED" ? "This booking is parked — resume it first" : `This booking ${endedWord(entry.status)} — it is a read-only record`);
  if (input.figures.dueNow == null || input.figures.askAmount == null) throw new ValidationError("Put a figure on what the guest pays now");
  if (input.figures.dueNow <= 0) {
    throw new ValidationError(
      `Nothing is due now — the guest has already paid ${nuWords(input.figures.receivedSoFar)} of the ${nuWords(input.figures.askAmount)} asked`,
    );
  }
  const now = new Date();

  // One open LONG_STAY ask at a time: the night audit's SUGGESTED row becomes this request;
  // an older REQUESTED/BILLED one is withdrawn (its bill superseded) in favour of the new figure.
  let reuseId: string | null = null;
  if (input.kind === "LONG_STAY") {
    const open = await tx.interimPaymentRequest.findMany({
      where: { entryId: input.entryId, kind: "LONG_STAY", state: { in: [...OPEN_STATES] } },
      orderBy: { createdAt: "desc" },
    });
    for (const r of open) {
      if (r.state === "SUGGESTED" && !reuseId) {
        reuseId = r.id;
        continue;
      }
      await tx.interimPaymentRequest.update({
        where: { id: r.id },
        data: { state: "WITHDRAWN", closedAt: now, closedReason: "REPLACED_BY_NEW_ASK" },
      });
      if (r.invoiceId) {
        await tx.invoice.updateMany({
          where: { id: r.invoiceId, state: { in: [InvoiceState.DRAFT, InvoiceState.DISPATCHED] } },
          data: { state: InvoiceState.SUPERSEDED },
        });
      }
    }
  }

  const invoiceId = await allocateReadableId(tx, "INVOICE" as const, now);
  const figuresJson = input.figures as unknown as Prisma.InputJsonValue;
  const data = {
    folioId: entry.folio.id,
    segmentId: entry.segments[0]?.id ?? null,
    kind: input.kind,
    state: "REQUESTED" as const,
    promptedBy: input.promptedBy ?? ("MANUAL" as const),
    askMode: input.ask.mode,
    askValue: new Prisma.Decimal(input.ask.value.toFixed(2)),
    projectedTotal: new Prisma.Decimal(input.figures.projectedTotal.toFixed(2)),
    receivedAtRequest: new Prisma.Decimal(input.figures.receivedSoFar.toFixed(2)),
    dueNow: new Prisma.Decimal(input.figures.dueNow.toFixed(2)),
    figures: figuresJson,
    invoiceId,
    stayExtensionRequestId: input.stayExtensionRequestId ?? null,
    note: input.note?.trim() || null,
    dueBy: input.dueBy ?? null,
    requestedBy: actor.actorId,
    requestedAt: now,
  };
  const invoice = await tx.invoice.create({
    data: {
      id: invoiceId,
      folioId: entry.folio.id,
      entryId: input.entryId,
      invoiceType: InvoiceType.INTERIM,
      state: InvoiceState.DRAFT,
      templateKey: "interim-v1",
      issuedAt: now,
      issuedBy: actor.actorId,
      totalAmount: new Prisma.Decimal(input.figures.dueNow.toFixed(2)),
      metadata: { basis: input.kind === "EXTENSION" ? "STAY_EXTENSION" : "INTERIM", kind: input.kind } as Prisma.InputJsonValue,
    },
  });
  const request = reuseId
    ? await tx.interimPaymentRequest.update({ where: { id: reuseId }, data })
    : await tx.interimPaymentRequest.create({ data: { ...data, entryId: input.entryId } });
  await tx.invoice.update({
    where: { id: invoice.id },
    data: { metadata: { ...(invoice.metadata as object | null), interimPaymentRequestId: request.id } as Prisma.InputJsonValue },
  });
  await tx.traceEvent.create({
    data: {
      eventType: "INTERIM_PAYMENT.REQUESTED",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "InterimPaymentRequest",
      entityId: request.id,
      operation: reuseId ? "UPDATE" : "CREATE",
      timestamp: now,
      stageContext: Stage.S7,
      inquiryId: entry.inquiryId,
      entryId: input.entryId,
      payload: {
        entryId: input.entryId,
        kind: input.kind,
        ask: input.ask,
        projectedTotal: input.figures.projectedTotal,
        receivedSoFar: input.figures.receivedSoFar,
        dueNow: input.figures.dueNow,
        invoiceId,
        stayExtensionRequestId: input.stayExtensionRequestId ?? null,
      } as Prisma.InputJsonValue,
      createdBy: actor.actorId,
    },
  });
  return { request, invoice };
}

/** Manual LONG_STAY ask from the Stay step. */
async function createInterimPaymentRequestInner(
  prisma: PrismaClient,
  actor: Actor,
  entryId: string,
  input: { ask: InterimAsk; note?: string | null; dueBy?: string | null },
) {
  const figures = await computeInterimFigures(prisma, entryId, { ask: input.ask });
  const policy = await loadInterimReminderPolicy(prisma);
  const dueBy = resolveInterimDueBy(policy, { kind: "LONG_STAY", now: new Date(), requested: input.dueBy ?? null });
  const out = await prisma.$transaction((tx) =>
    createInterimPaymentRequestTx(tx, actor, { entryId, kind: "LONG_STAY", ask: input.ask, figures, note: input.note, dueBy }),
  );
  // Reminder clock (W41) — post-tx and best-effort, like the extension's W40 hold clock.
  await cancelStaleInterimRemindersForEntry(prisma, entryId, out.request.id, actor.actorId).catch(() => {});
  if (dueBy) await armInterimPaymentReminder(prisma, { requestId: out.request.id, actorId: actor.actorId }).catch(() => {});
  // The caller sees the row as armed (reminderTimerRecordId), not the pre-clock snapshot.
  const request = (await prisma.interimPaymentRequest.findUnique({ where: { id: out.request.id } })) ?? out.request;
  return { ...out, request };
}

/** Called by `dispatchInvoice` when an INTERIM invoice goes out: REQUESTED → BILLED. */
export async function markInterimInvoiceDispatchedTx(tx: Tx, invoiceId: string, now: Date) {
  const req = await tx.interimPaymentRequest.findUnique({ where: { invoiceId } });
  if (!req) return null;
  if (req.state === "REQUESTED") {
    await tx.interimPaymentRequest.update({ where: { id: req.id }, data: { state: "BILLED", billedAt: now } });
    if (req.stayExtensionRequestId) {
      await tx.stayExtensionRequest.updateMany({
        where: { id: req.stayExtensionRequestId, state: "REQUESTED" },
        data: { state: "BILLED" },
      });
    }
  }
  return req;
}

/**
 * The money. Gates (Policy 80): in-house, live folio, the interim invoice dispatched, the
 * guest's answer recorded. Partial payments accumulate; the request flips to PAID — and the
 * extension it belongs to with it — once the linked payments reach `dueNow`.
 */
export async function recordInterimPayment(
  prisma: PrismaClient,
  actor: Actor,
  requestId: string,
  input: { amount: number; paymentMethod?: string | null; bankName?: string | null; journalNumber?: string | null; notes?: string | null },
  /**
   * Paid at the desk (2026-11-25, operator: on Extend the stay, "if paying, we need the proper payment
   * fields"): the guest is in front of the desk, so a bill not sent yet is recorded as handed over
   * there — nothing is emailed, and no answer is asked, since paying is the answer. Internal only.
   */
  opts?: { atDesk?: boolean },
) {
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new ValidationError("Type an amount above zero");
  const out = await prisma.$transaction(async (tx) => {
    const req = await tx.interimPaymentRequest.findUnique({
      where: { id: requestId },
      include: { invoice: true, payments: true, entry: { select: { id: true, status: true, currentStage: true, inquiryId: true } }, folio: true },
    });
    if (!req) throw new NotFoundError("InterimPaymentRequest");
    if (req.state === "PAID") throw new ValidationError("This mid-stay payment is already received in full");
    if (req.state === "WITHDRAWN" || req.state === "LAPSED") throw new ValidationError(`This mid-stay bill was ${interimStateWord(req.state)}`);
    if (req.state === "SUGGESTED") throw new ValidationError("Put a figure on the mid-stay payment first — no bill is made yet");
    enforceInterimPaymentStage({ currentStage: req.entry.currentStage, folioState: req.folio.state });
    let handedOverAtDesk = false;
    if (opts?.atDesk && req.invoice && req.invoice.state === InvoiceState.DRAFT) {
      const at = new Date();
      await tx.invoice.update({
        where: { id: req.invoice.id },
        data: {
          state: InvoiceState.DISPATCHED,
          dispatchedAt: at,
          dispatchedBy: actor.actorId,
          dispatchedTo: null,
          metadata: { ...((req.invoice.metadata as object | null) ?? {}), handedOverAtDesk: true, dispatchedBy: actor.actorId, dispatchedAt: at.toISOString() } as Prisma.InputJsonValue,
        },
      });
      await markInterimInvoiceDispatchedTx(tx, req.invoice.id, at);
      await tx.traceEvent.create({
        data: {
          eventType: "INTERIM_PAYMENT.BILL_HANDED_OVER_AT_DESK",
          actorId: actor.actorId,
          actorLevel: actor.actorLevel,
          entityType: "Invoice",
          entityId: req.invoice.id,
          operation: "UPDATE",
          timestamp: at,
          stageContext: Stage.S7,
          inquiryId: req.entry.inquiryId,
          entryId: req.entryId,
          payload: { invoiceId: req.invoice.id, interimPaymentRequestId: req.id, stayExtensionRequestId: req.stayExtensionRequestId, emailed: false } as Prisma.InputJsonValue,
          createdBy: actor.actorId,
        },
      });
      handedOverAtDesk = true;
    }
    enforceInterimInvoiceDispatchedBeforePayment({
      invoice: handedOverAtDesk ? { state: InvoiceState.DISPATCHED, dispatchedAt: new Date() } : req.invoice ? { state: req.invoice.state, dispatchedAt: req.invoice.dispatchedAt } : null,
    });
    if (!handedOverAtDesk) {
      // The interim bill in force — a replaced one's answer is never demanded (2026-10-13).
      const latestComm = await latestDispatchedInForce(tx, {
        entryId: req.entryId,
        commType: "INTERIM_INVOICE",
        since: req.requestedAt,
      });
      // The interim invoice is always dispatched through `dispatchInvoice`, which mints the
      // communication — a missing one means the bill never went out (caught above).
      enforceInterimGuestAnswerRecordedBeforePayment({
        latestDispatchedInterimComm: latestComm ?? { acknowledgementStatus: "PENDING" },
      });
    }

    const now = new Date();
    const bank = await cleanPaymentBank(tx, { method: input.paymentMethod?.trim() || "CASH", bankName: input.bankName, journalNumber: input.journalNumber });
    const paymentId = await allocateReadableId(tx, "PAYMENT" as const, now);
    const payment = await tx.paymentRecord.create({
      data: {
        id: paymentId,
        folioId: req.folioId,
        entryId: req.entryId,
        invoiceId: req.invoiceId,
        interimPaymentRequestId: req.id,
        amount: new Prisma.Decimal(input.amount.toFixed(2)),
        currency: "BTN",
        paymentMethod: input.paymentMethod?.trim() || "CASH",
        bankName: bank.bankName,
        journalNumber: bank.journalNumber,
        paymentDirection: PaymentDirection.IN,
        receivedAt: now,
        recordedBy: actor.actorId,
        stage: Stage.S7,
        notes: input.notes?.trim() || null,
      },
    });
    await applyInboundPaymentToFolioOutstanding(tx, req.folioId, input.amount);

    const linked = sumMoney([...req.payments.map((p) => p.amount), payment.amount]);
    const due = toDecimal(req.dueNow ?? 0);
    const paidInFull = linked.gte(due);
    const updated = await tx.interimPaymentRequest.update({
      where: { id: req.id },
      data: paidInFull ? { state: "PAID", paidAt: now } : {},
    });
    if (paidInFull && req.invoiceId) {
      await tx.invoice.updateMany({
        where: { id: req.invoiceId, state: InvoiceState.DISPATCHED },
        data: { state: InvoiceState.PAYMENT_TRACKED },
      });
    }
    if (paidInFull && req.stayExtensionRequestId) {
      await tx.stayExtensionRequest.updateMany({
        where: { id: req.stayExtensionRequestId, state: { in: ["REQUESTED", "BILLED"] } },
        data: { state: "PAID" },
      });
    }
    await tx.traceEvent.create({
      data: {
        eventType: "FOLIO.PAYMENT_RECORDED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "PaymentRecord",
        entityId: payment.id,
        operation: "CREATE",
        timestamp: now,
        stageContext: Stage.S7,
        inquiryId: req.entry.inquiryId,
        entryId: req.entryId,
        payload: {
          folioId: req.folioId,
          entryId: req.entryId,
          amount: input.amount,
          stage: Stage.S7,
          kind: "INTERIM",
          interimKind: req.kind,
          interimPaymentRequestId: req.id,
          stayExtensionRequestId: req.stayExtensionRequestId,
          receivedAgainstAsk: n2(linked),
          dueNow: n2(due),
          paidInFull,
        } as Prisma.InputJsonValue,
        createdBy: actor.actorId,
      },
    });
    return { payment, request: updated, paidInFull, receivedAgainstAsk: n2(linked), remaining: n2(due.sub(linked).lt(ZERO) ? ZERO : due.sub(linked)) };
  });
  // The reminder clock has done its job once the money is in.
  if (out.paidInFull) await cancelInterimPaymentReminder(prisma, requestId, actor.actorId, "INTERIM_PAID").catch(() => {});
  return out;
}

async function withdrawInterimPaymentRequestInner(prisma: PrismaClient, actor: Actor, requestId: string, reason?: string | null) {
  const out = await prisma.$transaction(async (tx) => {
    const req = await tx.interimPaymentRequest.findUnique({ where: { id: requestId }, include: { entry: { select: { inquiryId: true } } } });
    if (!req) throw new NotFoundError("InterimPaymentRequest");
    if (req.state === "PAID") throw new ValidationError("A paid mid-stay bill cannot be withdrawn — the money is on the bill");
    if (req.state === "WITHDRAWN" || req.state === "LAPSED") return req;
    if (req.stayExtensionRequestId) {
      const ext = await tx.stayExtensionRequest.findUnique({ where: { id: req.stayExtensionRequestId }, select: { state: true } });
      if (ext && (ext.state === "REQUESTED" || ext.state === "BILLED" || ext.state === "PAID")) {
        throw new ValidationError("This bill is for a stay extension — cancel the extension instead");
      }
    }
    const now = new Date();
    const updated = await tx.interimPaymentRequest.update({
      where: { id: req.id },
      data: { state: "WITHDRAWN", closedAt: now, closedReason: reason?.trim() || "WITHDRAWN_BY_DESK" },
    });
    if (req.invoiceId) {
      await tx.invoice.updateMany({
        where: { id: req.invoiceId, state: { in: [InvoiceState.DRAFT, InvoiceState.DISPATCHED] } },
        data: { state: InvoiceState.SUPERSEDED },
      });
    }
    await tx.traceEvent.create({
      data: {
        eventType: "INTERIM_PAYMENT.WITHDRAWN",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "InterimPaymentRequest",
        entityId: req.id,
        operation: "UPDATE",
        timestamp: now,
        stageContext: Stage.S7,
        inquiryId: req.entry.inquiryId,
        entryId: req.entryId,
        payload: { entryId: req.entryId, reason: reason ?? null } as Prisma.InputJsonValue,
        createdBy: actor.actorId,
      },
    });
    return updated;
  });
  await cancelInterimPaymentReminder(prisma, requestId, actor.actorId, "INTERIM_WITHDRAWN").catch(() => {});
  return out;
}

/** Inside a transaction (extension lapse / withdrawal): close the extension's bill. */
export async function closeInterimForExtensionTx(tx: Tx, stayExtensionRequestId: string, state: "LAPSED" | "WITHDRAWN", reason: string) {
  const req = await tx.interimPaymentRequest.findUnique({ where: { stayExtensionRequestId } });
  if (!req || req.state === "PAID" || req.state === "WITHDRAWN" || req.state === "LAPSED") return req;
  const now = new Date();
  const updated = await tx.interimPaymentRequest.update({ where: { id: req.id }, data: { state, closedAt: now, closedReason: reason } });
  if (req.invoiceId) {
    await tx.invoice.updateMany({
      where: { id: req.invoiceId, state: { in: [InvoiceState.DRAFT, InvoiceState.DISPATCHED] } },
      data: { state: InvoiceState.SUPERSEDED },
    });
  }
  return updated;
}

/**
 * Night-audit hook (config `interimPayment.schedule`): every `everyNights` nights slept, raise
 * a SUGGESTED LONG_STAY request — the desk puts the figure on it. Skipped on the stay's last
 * night (settlement is tomorrow), while any request is open, when a request was already
 * raised or paid this cycle, or when the outstanding balance is under `minimumOutstanding`.
 */
export async function maybePromptInterimPaymentTx(
  tx: Tx,
  input: { entryId: string; folioId: string; operatingDate: Date; actorId: string },
) {
  // An apartment let by the month or the week asks its rent at the start of each period instead
  // (2026-11-25) — never on the every-few-nights rule as well.
  const rent = await maybePromptRentTx(tx, input);
  if (rent.apartment) return rent.created;
  type Schedule = { enabled?: boolean; everyNights?: number; minimumOutstanding?: number };
  let schedule: Schedule = { enabled: true, everyNights: 7, minimumOutstanding: 0 };
  try {
    const cfg = await requireActiveConfigValue<Schedule>(tx as unknown as PrismaClient, "interimPayment.schedule");
    if (cfg && typeof cfg === "object") schedule = { ...schedule, ...cfg };
  } catch {
    /* unseeded → defaults */
  }
  const every = Number(schedule.everyNights ?? 7);
  if (schedule.enabled === false || !Number.isFinite(every) || every < 1) return null;

  const entry = await tx.entry.findUnique({
    where: { id: input.entryId },
    select: {
      id: true,
      inquiryId: true,
      status: true,
      currentStage: true,
      checkInDate: true,
      checkOutDate: true,
      reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true } },
      folio: { select: { state: true, outstandingBalance: true } },
      segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { id: true } },
    },
  });
  if (!entry?.folio || entry.status !== "ACTIVE" || entry.currentStage !== Stage.S7) return null;
  const checkIn = entry.reservation?.frozenCheckInDate ?? entry.checkInDate;
  const checkOut = entry.reservation?.frozenCheckOutDate ?? entry.checkOutDate;
  if (!checkIn || !checkOut) return null;
  const nightsTotal = Math.max(0, Math.round((checkOut.getTime() - checkIn.getTime()) / DAY_MS));
  // The audit for `operatingDate` posts THAT night — after it the guest has slept it.
  const nightsSlept = Math.round((input.operatingDate.getTime() - checkIn.getTime()) / DAY_MS) + 1;
  if (nightsSlept < every || nightsSlept >= nightsTotal) return null;
  if (nightsSlept % every !== 0) return null;
  const minimum = Number(schedule.minimumOutstanding ?? 0);
  if (Number.isFinite(minimum) && toDecimal(entry.folio.outstandingBalance).lt(toDecimal(minimum))) return null;

  const open = await tx.interimPaymentRequest.findFirst({
    where: { entryId: input.entryId, state: { in: [...OPEN_STATES] } },
    select: { id: true },
  });
  if (open) return null;
  const recent = await tx.interimPaymentRequest.findFirst({
    where: { entryId: input.entryId, kind: "LONG_STAY", state: "PAID", nightsSleptAtPrompt: { gt: nightsSlept - every } },
    select: { id: true },
  });
  if (recent) return null;

  const now = new Date();
  const created = await tx.interimPaymentRequest.create({
    data: {
      entryId: input.entryId,
      folioId: input.folioId,
      segmentId: entry.segments[0]?.id ?? null,
      kind: "LONG_STAY",
      state: "SUGGESTED",
      promptedBy: "NIGHT_AUDIT",
      nightsSleptAtPrompt: nightsSlept,
      requestedBy: null,
      requestedAt: now,
    },
  });
  await tx.traceEvent.create({
    data: {
      eventType: "INTERIM_PAYMENT.DUE_PROMPTED",
      actorId: "SYSTEM",
      actorLevel: "SYSTEM",
      entityType: "InterimPaymentRequest",
      entityId: created.id,
      operation: "CREATE",
      timestamp: now,
      stageContext: Stage.S7,
      inquiryId: entry.inquiryId,
      entryId: input.entryId,
      payload: {
        entryId: input.entryId,
        nightsSlept,
        nightsTotal,
        everyNights: every,
        outstandingBalance: Number(toDecimal(entry.folio.outstandingBalance).toFixed(2)),
        operatingDate: input.operatingDate.toISOString().slice(0, 10),
      } as Prisma.InputJsonValue,
      createdBy: "SYSTEM",
    },
  });
  return created;
}

/**
 * The rent of an apartment, asked like rent (2026-11-25, operator: "the money is asked like rent, at
 * the start of each period"). The first month or week is the advance at Set up; each later one is
 * raised here, by the audit of the night before it starts, so it is on the Stay step the morning the
 * period begins. The ask is the rent THROUGH that period with its service charge and GST, exactly as
 * the booking was priced (the reservation's frozen terms): when the bill is made, what was already
 * received comes off it, so a period left unpaid is caught up and an advance paid ahead is counted.
 * Raised once per period; an open ask already on the desk is replaced by it when its bill is made.
 * `apartment: false` → not such a booking, and the every-few-nights rule decides.
 */
async function maybePromptRentTx(
  tx: Tx,
  input: { entryId: string; folioId: string; operatingDate: Date; actorId: string },
): Promise<{ apartment: boolean; created: Awaited<ReturnType<Tx["interimPaymentRequest"]["create"]>> | null }> {
  const entry = await tx.entry.findUnique({
    where: { id: input.entryId },
    select: {
      inquiryId: true,
      status: true,
      currentStage: true,
      useType: true,
      apartmentPlan: true,
      checkInDate: true,
      reservation: { select: { frozenCheckInDate: true, frozenCommercialTerms: true } },
      segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { id: true } },
    },
  });
  if (!entry || String(entry.useType) !== "APARTMENT" || !entry.apartmentPlan) return { apartment: false, created: null };
  const { rentScheduleFromTerms } = await import("../../lib/apartment-rent.js");
  const schedule = rentScheduleFromTerms(entry.reservation?.frozenCommercialTerms ?? null);
  if (schedule.length === 0) return { apartment: false, created: null };
  const none = { apartment: true, created: null };
  if (entry.status !== "ACTIVE" || entry.currentStage !== Stage.S7) return none;

  const next = new Date(input.operatingDate.getTime() + DAY_MS).toISOString().slice(0, 10);
  const index = schedule.findIndex((x) => x.from === next);
  if (index < 1) return none;
  const period = schedule[index];
  const checkIn = entry.reservation?.frozenCheckInDate ?? entry.checkInDate;
  const nightsSlept = checkIn ? Math.round((input.operatingDate.getTime() - checkIn.getTime()) / DAY_MS) + 1 : 0;
  // Once a period: the prompt for this night is never raised twice (a night posted again, a catch-up).
  const already = await tx.interimPaymentRequest.findFirst({
    where: { entryId: input.entryId, kind: "LONG_STAY", nightsSleptAtPrompt: nightsSlept },
    select: { id: true },
  });
  if (already) return none;

  const through = round2(schedule.slice(0, index + 1).reduce((t, x) => t.add(x.total), ZERO));
  const words = `The rent for ${period.words}`;
  const now = new Date();
  // An older night-audit prompt still waiting for a figure is this one, now with its figure.
  const waiting = await tx.interimPaymentRequest.findFirst({
    where: { entryId: input.entryId, kind: "LONG_STAY", state: "SUGGESTED" },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  const data = {
    askMode: "AMOUNT",
    askValue: new Prisma.Decimal(through.toFixed(2)),
    note: words,
    nightsSleptAtPrompt: nightsSlept,
    requestedAt: now,
  };
  const created = waiting
    ? await tx.interimPaymentRequest.update({ where: { id: waiting.id }, data })
    : await tx.interimPaymentRequest.create({
        data: {
          ...data,
          entryId: input.entryId,
          folioId: input.folioId,
          segmentId: entry.segments[0]?.id ?? null,
          kind: "LONG_STAY",
          state: "SUGGESTED",
          promptedBy: "NIGHT_AUDIT",
          requestedBy: null,
        },
      });
  await tx.traceEvent.create({
    data: {
      eventType: "INTERIM_PAYMENT.RENT_DUE",
      actorId: "SYSTEM",
      actorLevel: "SYSTEM",
      entityType: "InterimPaymentRequest",
      entityId: created.id,
      operation: waiting ? "UPDATE" : "CREATE",
      timestamp: now,
      stageContext: Stage.S7,
      inquiryId: entry.inquiryId,
      entryId: input.entryId,
      payload: {
        entryId: input.entryId,
        plan: period.plan,
        periodFrom: period.from,
        periodTo: period.to,
        periodWords: period.words,
        periodRent: Number(period.total.toFixed(2)),
        rentThroughPeriod: Number(through.toFixed(2)),
        period: index + 1,
        periods: schedule.length,
        operatingDate: input.operatingDate.toISOString().slice(0, 10),
      } as Prisma.InputJsonValue,
      createdBy: "SYSTEM",
    },
  });
  return { apartment: true, created };
}

/** The Stay step's view: every request (newest first) + today's figures with no ask. */
export async function listInterimPayments(prisma: PrismaClient, entryId: string) {
  const [requests, figures, scheduledReminders, reminderPolicy] = await Promise.all([
    prisma.interimPaymentRequest.findMany({
      where: { entryId },
      orderBy: { createdAt: "desc" },
      include: {
        invoice: { select: { id: true, state: true, dispatchedAt: true, dispatchedTo: true, totalAmount: true, pdfStorageKey: true } },
        payments: { select: { id: true, amount: true, receivedAt: true, paymentMethod: true } },
      },
    }),
    computeInterimFigures(prisma, entryId).catch(() => null),
    prisma.timerRecord.findMany({
      where: { entryId, timerCode: REMINDER_TIMER_CODE, status: "SCHEDULED" },
      select: { entityId: true, firesAt: true },
    }),
    loadInterimReminderPolicy(prisma),
  ]);
  const nextByRequest = new Map(scheduledReminders.map((t) => [t.entityId, t.firesAt]));
  const nowMs = Date.now();
  return {
    entryId,
    figures,
    reminderPolicy,
    requests: requests.map((r) => ({
      ...r,
      // Mid-stay payment reminder (2026-08-22) — server-computed, the desk renders it.
      reminder: {
        dueBy: r.dueBy?.toISOString() ?? null,
        nextReminderAt: nextByRequest.get(r.id)?.toISOString() ?? null,
        remindersSent: r.remindersSent,
        lastReminderAt: r.lastReminderAt?.toISOString() ?? null,
        overdue: (r.state === "REQUESTED" || r.state === "BILLED") && !!r.dueBy && r.dueBy.getTime() < nowMs,
      },
      askValue: r.askValue != null ? Number(r.askValue) : null,
      projectedTotal: r.projectedTotal != null ? Number(r.projectedTotal) : null,
      receivedAtRequest: r.receivedAtRequest != null ? Number(r.receivedAtRequest) : null,
      dueNow: r.dueNow != null ? Number(r.dueNow) : null,
      receivedAgainstAsk: n2(sumMoney(r.payments.map((p) => p.amount))),
      payments: r.payments.map((p) => ({ ...p, amount: Number(p.amount) })),
      invoice: r.invoice ? { ...r.invoice, totalAmount: r.invoice.totalAmount != null ? Number(r.invoice.totalAmount) : null } : null,
    })),
  };
}

/**
 * createInterimPaymentRequest, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function createInterimPaymentRequest(...args: Parameters<typeof createInterimPaymentRequestInner>): ReturnType<typeof createInterimPaymentRequestInner> {
  const out = await createInterimPaymentRequestInner(...args);
  const entryId = args[2];
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[1].actorId);
  return out;
}

/**
 * withdrawInterimPaymentRequest, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function withdrawInterimPaymentRequest(...args: Parameters<typeof withdrawInterimPaymentRequestInner>): ReturnType<typeof withdrawInterimPaymentRequestInner> {
  const out = await withdrawInterimPaymentRequestInner(...args);
  const entryId = (await args[0].interimPaymentRequest.findUnique({ where: { id: args[2] }, select: { entryId: true } }))?.entryId;
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[1].actorId);
  return out;
}

/** Where a mid-stay bill stands, in the desk's words (2026-11-30). */
function interimStateWord(state: string): string {
  const w: Record<string, string> = {
    SUGGESTED: "only suggested",
    REQUESTED: "made",
    BILLED: "sent",
    PAID: "paid",
    WITHDRAWN: "withdrawn",
    LAPSED: "lapsed",
  };
  return w[state] ?? "closed";
}
