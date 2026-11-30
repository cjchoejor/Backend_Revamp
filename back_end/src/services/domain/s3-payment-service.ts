import { dayWord, stepWord } from "../../lib/plain-words.js";
import { shareTripAdvanceCover, type TripAdvanceRow } from "../../lib/trip-advance-cover.js";
import { nextProformaNumberTx } from "../../lib/document-numbers.js";
import { afterProformaMadeTx } from "./proforma-validity-service.js";
import { paymentsStillHeld, waitingRefundTotal } from "../../lib/refund-money.js";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { FolioState, InvoiceState, InvoiceType, PaymentDirection, PreArrivalTaskType, Prisma, Stage, TaskStatus } from "@prisma/client";
import { ValidationError } from "../../lib/errors.js";
import { getTimerEngine } from "../infrastructure/timer-management-service.js";
import { enforceCreditExtensionConstraints } from "../../policies/18-credit-extension-ceiling/p42-credit-ceiling-mandatory-set.js";
import { enforceAdvancePaymentReconciliationRequiresPayment } from "../../policies/12-advance-payment/p27-advance-payment-reconciliation.js";
import { recomputeFolioOutstandingBalance } from "../../lib/folio-outstanding-from-payment.js";
import { allocateReadableId } from "../../lib/readable-id.js";
import { getRegistryPolicy } from "../../lib/policy-registry-runtime.js";
import { maxZeroSub, pctOf, round2, sumMoneyBy, toDecimal } from "../../lib/money.js";
import { resolveOperativeQuotation } from "../../lib/operative-quotation.js";
import { hotelCalendarYmd, hotelDayEndUtc } from "../../lib/stay-dates.js";
import { retireSupersededReplyWaitsBestEffort } from "../../lib/reply-waits.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";
import { enforceMayReconcile } from "../../lib/reconcile-permission.js";
import { rentScheduleFromTerms } from "../../lib/apartment-rent.js";

/**
 * The advance asked of THIS booking, scoped to the CURRENT segment (2026-08-02 operator ruling).
 * The folio is a per-entry singleton, so a requirement pinned in segment 1 would otherwise survive
 * a re-entry and resurface as segment 2's — but each segment starts afresh. Scoping is by set-time:
 * a `basis.setAt` before the current segment's `startedAt` is a prior segment's decision and
 * returns null (nothing is asked). Requirements stored before `setAt` existed can't be scoped and
 * stay honored. Shared by the payment evaluation, the requirement-change detection, and the
 * proforma composition so all three agree.
 *
 * This is the ONLY source of an advance since 2026-11-05: the hotel-wide
 * `advancePayment.thresholds` and its group multiplier are gone. What is on the folio was set by
 * the desk, or copied from the travel agent's or company's own percentage (`applyPartyAdvanceRuleTx`).
 */
export function resolveOperatorAdvanceRequirement(
  folio: { advanceRequiredAmount: Prisma.Decimal | null; advanceRequiredBasis: unknown },
  currentSegmentStartedAt: Date | null | undefined,
): number | null {
  if (folio.advanceRequiredAmount == null) return null;
  const basis = folio.advanceRequiredBasis as { setAt?: unknown } | null;
  const setAt = typeof basis?.setAt === "string" ? new Date(basis.setAt) : null;
  if (
    setAt &&
    Number.isFinite(setAt.getTime()) &&
    currentSegmentStartedAt &&
    setAt.getTime() < currentSegmentStartedAt.getTime()
  ) {
    return null;
  }
  return Number(folio.advanceRequiredAmount.toString());
}

// ─── Advance payment plan (2026-08-07) ─────────────────────────────────────────────────────
// What the guest SAID about paying the advance, captured with their answer to the proforma:
// the whole amount at once, part now with the rest later, or in installments — and when the
// remainder is coming (a dated promise before check-in, at check-in, or at check-out).
// Advisory facts: the S5/S6 gates still run on money received + credit extension. The plan
// drives the W38 promise timer and the settlement surfaces at S4–S8, and tells the desk which
// credit-extension expiry to suggest for the uncovered remainder.

export type AdvancePaymentPlanKind = "FULL" | "PARTIAL" | "INSTALLMENTS";
/** AT_CHECKOUT is read-side only since 2026-08-08 (operator ruling: the advance settles before
 *  or at check-in — check-out money is normal folio settlement). Stored legacy plans keep it;
 *  new writes are refused. */
export type AdvanceBalanceDueAt = "BEFORE_CHECKIN" | "AT_CHECKIN" | "AT_CHECKOUT";

/**
 * One guest-facing sentence for the plan — printed on the proforma and stated in its email
 * (2026-08-08: "select one and reflect that in the PI"). The date formatter is the caller's
 * (the PDF's `formatDocDate`, the email's `formatDate`) so each document keeps its own style.
 * Null when no plan is recorded — the document then says nothing rather than assuming.
 */
export function describeAdvancePaymentPlan(
  plan: AdvancePaymentPlan | null,
  formatDate: (d: Date) => string,
): string | null {
  if (!plan) return null;
  const promised = plan.promisedBy ? new Date(plan.promisedBy) : null;
  const due =
    plan.balanceDueAt === "BEFORE_CHECKIN" && promised && Number.isFinite(promised.getTime())
      ? `by ${formatDate(promised)}`
      : plan.balanceDueAt === "AT_CHECKIN"
        ? "at check-in"
        : plan.balanceDueAt === "AT_CHECKOUT"
          ? "at check-out"
          : null;
  // FULL carries timing since 2026-08-19 — "the whole amount, but on Friday" is a real answer,
  // and the guest must read the date they gave. Without timing it stays the pay-now sentence.
  if (plan.plan === "FULL") return due ? `Full amount ${due}` : "Full amount at once";
  const head = plan.plan === "PARTIAL" ? "Part now" : "In installments";
  return due ? `${head} — remainder ${due}` : head;
}

export type AdvancePaymentPlan = {
  plan: AdvancePaymentPlanKind;
  balanceDueAt: AdvanceBalanceDueAt | null;
  promisedBy: string | null;
  note: string | null;
  setBy: string;
  setAt: string;
};

/**
 * The guest's payment plan, scoped to the CURRENT segment — same `setAt` scoping as the
 * operator-pinned requirement above: a plan recorded in a sealed segment described a deal
 * that segment superseded, so it does not carry across a re-entry.
 */
export function resolveAdvancePaymentPlan(
  folio: { advancePaymentPlan: unknown },
  currentSegmentStartedAt: Date | null | undefined,
): AdvancePaymentPlan | null {
  const raw = folio.advancePaymentPlan as Partial<AdvancePaymentPlan> | null;
  if (!raw || typeof raw !== "object" || typeof raw.plan !== "string") return null;
  const setAt = typeof raw.setAt === "string" ? new Date(raw.setAt) : null;
  if (
    setAt &&
    Number.isFinite(setAt.getTime()) &&
    currentSegmentStartedAt &&
    setAt.getTime() < currentSegmentStartedAt.getTime()
  ) {
    return null;
  }
  return {
    plan: raw.plan as AdvancePaymentPlanKind,
    balanceDueAt: (raw.balanceDueAt as AdvanceBalanceDueAt | undefined) ?? null,
    promisedBy: typeof raw.promisedBy === "string" ? raw.promisedBy : null,
    note: typeof raw.note === "string" ? raw.note : null,
    setBy: typeof raw.setBy === "string" ? raw.setBy : "",
    setAt: typeof raw.setAt === "string" ? raw.setAt : "",
  };
}

export type TripAdvanceStanding = TripAdvanceRow & { folioId: string; folioOpen: boolean; stage: Stage; stayNo: number };

/**
 * Each live stay of the enquiry as the trip's money sees it, in stay order. Empty unless some stay
 * holds money paid for the trip, so a booking that never had a trip payment reads nothing more.
 */
export async function readTripAdvanceRows(db: PrismaClient | Prisma.TransactionClient, inquiryId: string): Promise<TripAdvanceStanding[]> {
  const paid = await db.paymentRecord.count({ where: { paidForTrip: true, paymentDirection: PaymentDirection.IN, folio: { entry: { inquiryId } } } });
  if (paid === 0) return [];
  const stays = await db.entry.findMany({
    where: { inquiryId, status: { in: ["ACTIVE", "PARKED"] } },
    orderBy: [{ checkInDate: "asc" }, { createdAt: "asc" }],
    select: {
      id: true,
      currentStage: true,
      folio: { include: { payments: true } },
      segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { startedAt: true } },
    },
  });
  // A stay keeps its number when another is cancelled, as the desk shows it.
  const every = await db.entry.findMany({ where: { inquiryId }, orderBy: [{ checkInDate: "asc" }, { createdAt: "asc" }], select: { id: true } });
  const rows: TripAdvanceStanding[] = [];
  for (const st of stays) {
    if (!st.folio) continue;
    const moneyIn = st.folio.payments.filter((p) => p.paymentDirection === PaymentDirection.IN);
    const moneyOut = st.folio.payments.filter((p) => p.paymentDirection === PaymentDirection.OUT);
    const out = sumMoneyBy(moneyOut, "amount");
    rows.push({
      entryId: st.id,
      folioId: st.folio.id,
      folioOpen: st.folio.state === FolioState.PROVISIONAL,
      stage: st.currentStage,
      stayNo: every.findIndex((e) => e.id === st.id) + 1,
      asked: toDecimal(resolveOperatorAdvanceRequirement(st.folio, st.segments[0]?.startedAt ?? null) ?? 0),
      held: maxZeroSub(sumMoneyBy(moneyIn, "amount"), out.add(await waitingRefundTotal(db, st.folio.id))),
      paidForTrip: maxZeroSub(sumMoneyBy(moneyIn.filter((p) => p.paidForTrip), "amount"), sumMoneyBy(moneyOut.filter((p) => !!p.tripTransferRef), "amount")),
    });
  }
  return rows;
}

/**
 * How much of this stay's advance the trip's payment covers (2026-11-09; lib/trip-advance-cover.ts).
 */
export async function readTripAdvanceCover(db: PrismaClient | Prisma.TransactionClient, entryId: string): Promise<Prisma.Decimal> {
  const zero = toDecimal(0);
  const me = await db.entry.findUnique({ where: { id: entryId }, select: { inquiryId: true } });
  if (!me) return zero;
  return shareTripAdvanceCover(await readTripAdvanceRows(db, me.inquiryId)).get(entryId) ?? zero;
}

async function computeAdvancePaymentEvaluation(
  db: PrismaClient | Prisma.TransactionClient,
  input: { entryId: string; folioId: string },
) {
  const folio = await db.folio.findUnique({ where: { id: input.folioId }, include: { payments: true } });
  if (!folio) throw new ValidationError("folioId invalid");
  if (folio.entryId !== input.entryId) throw new ValidationError("entryId/folioId mismatch");

  const entry = await db.entry.findUnique({
    where: { id: input.entryId },
    include: {
      // Current segment's start — scopes what is asked (see helper above).
      segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { startedAt: true } },
    },
  });

  // What is asked of this booking: what is on its bill for this pass, or nothing (2026-11-05). The
  // hotel has no amount of its own any more. A travel agent's or company's percentage reaches here
  // by being copied onto the bill at Set up, so changing it later never moves a live booking.
  const pinned = resolveOperatorAdvanceRequirement(folio, entry?.segments?.[0]?.startedAt ?? null);

  // Decimal-safe sum — reducing Number(p.amount) with `+` produced 4999.999999999999 for
  // three partial payments totalling exactly 5000 and wrongly blocked check-in at the gate.
  const inPayments = (folio.payments ?? []).filter((p) => p.paymentDirection === PaymentDirection.IN);
  const refundedDec = sumMoneyBy((folio.payments ?? []).filter((p) => p.paymentDirection === PaymentDirection.OUT), "amount");
  // Money waiting to go back is still on the bill but no longer counts for this booking, and money
  // that went back is gone (2026-11-05; lib/refund-money.ts). This read money in alone, so once a
  // refund could happen at Set up it would have kept counting the money refunded.
  const refundWaitingDec = await waitingRefundTotal(db, folio.id);
  const totalReceivedDec = maxZeroSub(sumMoneyBy(inPayments, "amount"), refundedDec.add(refundWaitingDec));
  const requiredAmountDec = toDecimal(pinned ?? 0);

  const credit = await db.creditExtensionCeilingRecord.findUnique({ where: { folioId: folio.id } });

  // Advance-payment window (2026-08-01 operator ruling, deadline side): the advance is due
  // BETWEEN the proforma going out and the check-in date. The start is already enforced by
  // p27 (`enforceProformaDispatchedBeforeAdvancePayment` — no money before the bill); the
  // deadline here is a READ-TIME fact like the credit-extension expiry below — no worker,
  // because the S5/S6 arrival gates are the enforcement teeth if check-in arrives unpaid.
  // Superseded proformas don't open the window (a re-issued bill has to go out again).
  const dispatchedProforma = await db.invoice.findFirst({
    where: {
      folioId: folio.id,
      invoiceType: InvoiceType.PROFORMA,
      state: { not: InvoiceState.SUPERSEDED },
      dispatchedAt: { not: null },
    },
    orderBy: { dispatchedAt: "desc" },
    select: { dispatchedAt: true },
  });
  // An extension past its expiry no longer satisfies the condition — enforcement is at read
  // time, so no worker is needed; the clock simply runs out.
  const now = new Date();
  const creditExtensionExpired = !!credit?.expiresAt && credit.expiresAt.getTime() <= now.getTime();
  const creditExtensionActive = !!credit && !creditExtensionExpired;

  // What the trip's payment covers of this stay's advance. It counts towards what is asked; the money
  // itself stays on the bill it was shared to, so `totalReceived` below is still this bill's own.
  const coveredByTripDec = await readTripAdvanceCover(db, input.entryId);
  const countedDec = totalReceivedDec.add(coveredByTripDec);
  const satisfied = creditExtensionActive || countedDec.gte(requiredAmountDec);
  const shortfallDec = maxZeroSub(requiredAmountDec, countedDec);
  // Money alone — `satisfied` can be true on a credit extension while the guest still owes the
  // remainder; `paidInFull` is the fact the promise timer and the settlement ticks care about.
  const paidInFull = countedDec.gte(requiredAmountDec);

  // The guest's stated payment plan (2026-08-07), segment-scoped like the requirement pin.
  // `promiseOverdue` is a read-time fact — the W38 worker traces the lapse, but the desk's red
  // chip must not depend on workers running.
  const plan = resolveAdvancePaymentPlan(folio, entry?.segments?.[0]?.startedAt ?? null);
  const promisedByDate = plan?.promisedBy ? new Date(plan.promisedBy) : null;
  const promiseOverdue =
    !!plan &&
    plan.balanceDueAt === "BEFORE_CHECKIN" &&
    !!promisedByDate &&
    Number.isFinite(promisedByDate.getTime()) &&
    promisedByDate.getTime() <= Date.now() &&
    !paidInFull;

  // Each payment the guest has made so far, oldest first — the installment history the desk
  // shows. Stage tells the story ("2,000 at Set up, 1,500 at Check-in").
  const installments = paymentsStillHeld(inPayments, refundedDec.add(refundWaitingDec)).map(({ row: p, remaining }) => ({
    id: p.id,
    amount: Number(remaining.toFixed(2)),
    receivedAt: p.receivedAt instanceof Date ? p.receivedAt.toISOString() : String(p.receivedAt),
    stage: (p as any).stage ?? null,
    notes: (p as any).notes ?? null,
  }));

  // Window facts. `active` = the clock is running (bill went out, money still due, deadline
  // ahead); `overdue` = check-in date passed with the advance still unmet. A satisfied
  // requirement closes the window — nothing to count down.
  const windowOpensAt = dispatchedProforma?.dispatchedAt ?? null;
  const windowDeadline = entry?.checkInDate ?? null;
  const windowOverdue = !!windowOpensAt && !!windowDeadline && !satisfied && windowDeadline.getTime() <= now.getTime();
  const windowActive = !!windowOpensAt && !!windowDeadline && !satisfied && !windowOverdue;

  // Response uses numbers because downstream JSON consumers (frontend, other services) expect
  // number, not Decimal. Precision loss on the SERIALISED value is fine — the GATE decision above
  // was already made in Decimal.
  return {
    satisfied,
    totalReceived: Number(totalReceivedDec.toFixed(2)),
    // Of the advance asked, what the trip's payment covers from another stay's bill.
    coveredByTrip: Number(coveredByTripDec.toFixed(2)),
    refundWaiting: Number(refundWaitingDec.toFixed(2)),
    refunded: Number(refundedDec.toFixed(2)),
    requiredAmount: Number(requiredAmountDec.toFixed(2)),
    shortfall: Number(shortfallDec.toFixed(2)),
    // Money alone (credit extension NOT counted) — what the settlement surfaces + W38 check.
    paidInFull,
    // What the guest said about paying (FULL / PARTIAL / INSTALLMENTS + when the rest comes),
    // with the read-time promise-overdue fact. Null when nothing recorded this segment.
    paymentPlan: plan ? { ...plan, promiseOverdue } : null,
    // Every payment so far, oldest first — the installment history.
    installments,
    creditExtensionActive,
    ceilingAmount: credit ? Number(credit.ceilingAmount.toString()) : null,
    // Expiry facts so the desk can show the credit-extension countdown honestly. `Expired`
    // distinguishes "there is an extension but its clock ran out" from "no extension".
    creditExtensionExpiresAt: credit?.expiresAt ? credit.expiresAt.toISOString() : null,
    creditExtensionExpired,
    // Where the amount came from: the desk, the travel agent's or company's own percentage, or
    // nothing is asked. Basis carries the percent, base and party for display.
    requirementSource:
      pinned == null
        ? ("NONE" as const)
        : (folio.advanceRequiredBasis as { source?: unknown } | null)?.source === "PARTY"
          ? ("PARTY" as const)
          : (folio.advanceRequiredBasis as { source?: unknown } | null)?.source === "APARTMENT_RENT"
            ? ("RENT" as const)
            : ("OPERATOR" as const),
    requirementBasis: pinned != null ? (folio.advanceRequiredBasis ?? null) : null,
    // The payment window: opens at proforma dispatch (p27 blocks money before it), closes at
    // the check-in date. Deadline facts only — the desk renders the countdown from these.
    advanceWindow: {
      opensAt: windowOpensAt ? windowOpensAt.toISOString() : null,
      deadline: windowDeadline ? windowDeadline.toISOString() : null,
      active: windowActive,
      overdue: windowOverdue,
    },
  };
}

/**
 * Operator-set advance requirement (2026-08-01): pin how much the guest must pay for THIS
 * booking — a flat amount, or a percentage of the operative quotation's total (resolved to an
 * amount HERE, Decimal-safe, so the stored value is unambiguous even if the quote later
 * changes; re-set the requirement to track a renegotiated quote). CLEAR means no advance on this
 * booking. The resolved amount is what the payment evaluation reads and what prints as "Advance
 * due now" on the proforma.
 */
/**
 * The STAY's total a quotation states (2026-09-18). A composition quote's total is the stay; a flat
 * quote's is one night × rooms (the billing summary multiplies it by the nights), so 25% of a flat
 * quote asked for a quarter of ONE night — a two-night group was asked Nu 1,575 of a Nu 12,600 stay.
 * Shared by the requirement setter and the carry across a new pass, so a % reads the same in both.
 */
/**
 * A travel agent's or company's own advance, copied onto the booking's bill (2026-11-05, operator:
 * "set travel agent and corporate's separate advance payment rule where in each of the travel agent
 * we can set the advance percentage"). Called when a booking reaches Set up and when its payer is
 * set, inside the caller's transaction; idempotent.
 *
 * Copied rather than read live, so that setting a percentage on an agency does not suddenly ask an
 * advance of its bookings already reserved, and hold them at the arrival gate. It is worked out on
 * this pass's quotation and reads like any amount on the bill from there, carried or changed the
 * same way. It stands aside for:
 *  - an amount already in force in this pass (the desk's, or one a room-change walk carried);
 *  - the desk's "no advance" on this booking;
 *  - a booking already reserved, unless what lapsed was this rule — a walk must never start asking
 *    for money the booking was not asked for. A renegotiation gets it back at the new price.
 */
export async function applyPartyAdvanceRuleTx(
  tx: Prisma.TransactionClient,
  input: { entryId: string; folioId: string; segmentId: string; actorId: string; now: Date },
): Promise<{ applied: boolean; amount: number | null; percent: number | null }> {
  const none = { applied: false, amount: null, percent: null };
  const rent = await applyApartmentRentAdvanceTx(tx, input);
  if (rent.apartment) return { applied: rent.applied, amount: rent.amount, percent: null };
  const entry = await tx.entry.findUnique({
    where: { id: input.entryId },
    select: {
      checkInDate: true,
      checkOutDate: true,
      currentReservationId: true,
      inquiryId: true,
      inquiry: {
        select: {
          travelAgent: { select: { displayName: true, advancePercent: true } },
          corporateAccount: { select: { displayName: true, advancePercent: true } },
        },
      },
    },
  });
  const party = entry?.inquiry?.travelAgent ?? entry?.inquiry?.corporateAccount ?? null;
  const percent = party?.advancePercent != null ? Number(party.advancePercent.toString()) : 0;
  if (!entry || !party || !(percent > 0)) return none;

  const [folio, pass] = await Promise.all([
    tx.folio.findUnique({ where: { id: input.folioId }, select: { advanceRequiredAmount: true, advanceRequiredBasis: true } }),
    tx.segment.findUnique({ where: { id: input.segmentId }, select: { startedAt: true } }),
  ]);
  if (!folio) return none;
  if (resolveOperatorAdvanceRequirement(folio, pass?.startedAt ?? null) != null) return none;
  const lastBasis = (folio.advanceRequiredBasis ?? null) as { mode?: unknown; source?: unknown } | null;
  if (lastBasis?.mode === "NONE") return none;
  if (entry.currentReservationId && lastBasis?.source !== "PARTY") return none;

  const quotations = await tx.quotation.findMany({ where: { entryId: input.entryId, segmentId: input.segmentId }, orderBy: { createdAt: "desc" } });
  const quote = resolveOperativeQuotation(quotations, input.segmentId) ?? quotations.find((q) => q.state !== "SUPERSEDED") ?? null;
  if (!quote) return none;

  const baseTotal = quotationStayTotal(quote, entry);
  const amount = round2(pctOf(baseTotal, percent));
  const basis = {
    mode: "PERCENT",
    source: "PARTY",
    partyName: party.displayName,
    percent,
    baseTotal: Number(baseTotal.toFixed(2)),
    quotationId: quote.id,
    setBy: "SYSTEM",
    setAt: input.now.toISOString(),
  };
  await tx.folio.update({
    where: { id: input.folioId },
    data: { advanceRequiredAmount: amount, advanceRequiredBasis: basis as Prisma.InputJsonValue },
  });
  await tx.traceEvent.create({
    data: {
      eventType: "ADVANCE_PAYMENT.PARTY_RULE_APPLIED",
      actorId: input.actorId,
      actorLevel: "SYSTEM",
      entityType: "Folio",
      entityId: input.folioId,
      operation: "UPDATE",
      timestamp: input.now,
      stageContext: Stage.S3,
      inquiryId: entry.inquiryId,
      entryId: input.entryId,
      payload: { entryId: input.entryId, folioId: input.folioId, requiredAmount: Number(amount.toFixed(2)), basis } as Prisma.InputJsonValue,
      createdBy: input.actorId,
    },
  });
  return { applied: true, amount: Number(amount.toFixed(2)), percent };
}

/**
 * An apartment let by the month or the week asks its first period's rent as the advance (2026-11-25,
 * operator: "the money is asked like rent, at the start of each period"). The rent of the first month
 * or week with its service charge and GST, read from this pass's quotation exactly as the bill will
 * post it; each later period is asked when it starts (the night audit's prompt). It replaces a
 * travel agent's or company's percentage on such a booking, and stands aside on the same terms as
 * that rule: an amount in force, the desk's "no advance", a booking already reserved on another rule.
 * `apartment: false` means this is not such a booking and the party rule decides.
 */
async function applyApartmentRentAdvanceTx(
  tx: Prisma.TransactionClient,
  input: { entryId: string; folioId: string; segmentId: string; actorId: string; now: Date },
): Promise<{ apartment: boolean; applied: boolean; amount: number | null }> {
  const entry = await tx.entry.findUnique({
    where: { id: input.entryId },
    select: { useType: true, apartmentPlan: true, currentReservationId: true, inquiryId: true },
  });
  if (!entry || String(entry.useType) !== "APARTMENT" || !entry.apartmentPlan) return { apartment: false, applied: false, amount: null };
  const quotations = await tx.quotation.findMany({ where: { entryId: input.entryId, segmentId: input.segmentId }, orderBy: { createdAt: "desc" } });
  const quote = resolveOperativeQuotation(quotations, input.segmentId) ?? quotations.find((q) => q.state !== "SUPERSEDED") ?? null;
  const schedule = rentScheduleFromTerms(quote?.commercialTerms ?? null);
  if (!quote || schedule.length === 0) return { apartment: false, applied: false, amount: null };
  const skip = { apartment: true, applied: false, amount: null };

  const [folio, pass] = await Promise.all([
    tx.folio.findUnique({ where: { id: input.folioId }, select: { advanceRequiredAmount: true, advanceRequiredBasis: true } }),
    tx.segment.findUnique({ where: { id: input.segmentId }, select: { startedAt: true } }),
  ]);
  if (!folio) return skip;
  if (resolveOperatorAdvanceRequirement(folio, pass?.startedAt ?? null) != null) return skip;
  const lastBasis = (folio.advanceRequiredBasis ?? null) as { mode?: unknown; source?: unknown } | null;
  if (lastBasis?.mode === "NONE") return skip;
  if (entry.currentReservationId && lastBasis?.source !== "APARTMENT_RENT") return skip;

  const first = schedule[0];
  const amount = round2(first.total);
  const basis = {
    mode: "AMOUNT",
    source: "APARTMENT_RENT",
    plan: first.plan,
    periodFrom: first.from,
    periodTo: first.to,
    periodWords: first.words,
    periods: schedule.length,
    amount: Number(amount.toFixed(2)),
    quotationId: quote.id,
    setBy: "SYSTEM",
    setAt: input.now.toISOString(),
  };
  await tx.folio.update({
    where: { id: input.folioId },
    data: { advanceRequiredAmount: amount, advanceRequiredBasis: basis as Prisma.InputJsonValue },
  });
  await tx.traceEvent.create({
    data: {
      eventType: "ADVANCE_PAYMENT.RENT_RULE_APPLIED",
      actorId: input.actorId,
      actorLevel: "SYSTEM",
      entityType: "Folio",
      entityId: input.folioId,
      operation: "UPDATE",
      timestamp: input.now,
      stageContext: Stage.S3,
      inquiryId: entry.inquiryId,
      entryId: input.entryId,
      payload: { entryId: input.entryId, folioId: input.folioId, requiredAmount: basis.amount, basis } as Prisma.InputJsonValue,
      createdBy: input.actorId,
    },
  });
  return { apartment: true, applied: true, amount: basis.amount };
}

function quotationStayTotal(
  operative: { totalAmount: unknown; commercialTerms: unknown },
  entry: { checkInDate: Date | null; checkOutDate: Date | null } | null | undefined,
): Prisma.Decimal {
  const opTerms = (operative.commercialTerms ?? null) as Record<string, unknown> | null;
  const flatQuote =
    !(Array.isArray(opTerms?.roomCompositions) && (opTerms!.roomCompositions as unknown[]).length > 0) && opTerms?.compositionTotals == null;
  const flatNights =
    Number((opTerms?.pricingBreakdown as { nights?: unknown } | null)?.nights) ||
    (entry?.checkInDate && entry?.checkOutDate
      ? Math.max(1, Math.round((entry.checkOutDate.getTime() - entry.checkInDate.getTime()) / 86_400_000))
      : 1);
  return flatQuote
    ? toDecimal(operative.totalAmount as unknown as string).mul(flatNights)
    : toDecimal(operative.totalAmount as unknown as string);
}

/**
 * The W38 promise clock for a dated "before check-in" promise — one live clock per booking (the
 * caller cancels what was armed before). Shared by the plan setter and the carry across a new pass.
 */
export async function armAdvancePromiseDeadlineTx(
  tx: Prisma.TransactionClient,
  input: { entryId: string; folioId: string; promisedBy: string; stage: Stage; actorId: string },
) {
  const firesAt = new Date(input.promisedBy);
  const timerRecordId = randomUUID();
  const engine = await getTimerEngine();
  const jobId = await engine.schedule(
    "ADVANCE_PROMISE_DEADLINE_W38",
    { entryId: input.entryId, folioId: input.folioId, timerRecordId },
    { startAfter: firesAt },
  );
  await tx.timerRecord.create({
    data: {
      id: timerRecordId,
      entryId: input.entryId,
      entityType: "Folio",
      entityId: input.folioId,
      timerType: "ADVANCE_PROMISE_DEADLINE_W38",
      timerCode: "ADVANCE_PROMISE_DEADLINE_W38",
      stageContext: input.stage,
      firesAt,
      dueAt: firesAt,
      status: "SCHEDULED",
      payload: { entryId: input.entryId, folioId: input.folioId, promisedBy: input.promisedBy },
      pgBossJobId: jobId,
      createdBy: input.actorId,
    },
  });
}

/**
 * Carry the desk's advance decisions across a NEW PASS that is not a renegotiation (2026-10-12).
 *
 * The pinned advance requirement and the guest's payment plan are segment-scoped on purpose — a
 * re-entry that RENEGOTIATES starts afresh. But a room-change walk (room change,
 * room move, stay extension, setup change, seating repair) also opens a pass, and there the money
 * question was never reopened: the walk's re-freeze carries the advance condition for that very
 * reason. Without this carry the pins were silently dropped after every walk,
 * so the advance asked of the guest could change because a room did.
 *
 * Re-stamps whatever was in force in the pass the walk left: an AMOUNT stays as it was; a PERCENT
 * is re-resolved against the new pass's quotation (that is what "30%" means); a dated "before
 * check-in" promise gets its W38 clock back (`runBackflow` cancelled it). Nothing is carried that
 * was not in force, and nothing is touched when the pass did not change.
 */
export async function carryAdvancePinsAcrossNewPass(
  prisma: PrismaClient,
  input: { entryId: string; priorSegmentStartedAt: Date; actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" }; cause: string },
): Promise<{ requirementCarried: boolean; planCarried: boolean; requiredAmount: number | null }> {
  const none = { requirementCarried: false, planCarried: false, requiredAmount: null };
  const entry = await prisma.entry.findUnique({
    where: { id: input.entryId },
    include: { folio: true, segments: { orderBy: { segmentNumber: "desc" }, take: 1 }, quotations: true },
  });
  const folio = entry?.folio;
  const newSegment = entry?.segments[0];
  if (!entry || !folio || !newSegment) return none;
  if (newSegment.startedAt.getTime() <= input.priorSegmentStartedAt.getTime()) return none;

  // The money stays with the booking too, so the desk is not asked about it at Set up (2026-11-05).
  await prisma.folio.update({
    where: { id: folio.id },
    data: {
      earlierAdvanceAnswer: {
        segmentId: newSegment.id,
        answer: "CARRY",
        cause: input.cause,
        answeredAt: new Date().toISOString(),
        answeredBy: input.actor.actorId,
      },
    },
  });

  const requirementInForce = resolveOperatorAdvanceRequirement(folio, input.priorSegmentStartedAt) != null;
  const requirementNow = resolveOperatorAdvanceRequirement(folio, newSegment.startedAt) != null;
  const planInForce = resolveAdvancePaymentPlan(folio, input.priorSegmentStartedAt);
  const planNow = resolveAdvancePaymentPlan(folio, newSegment.startedAt);
  const carryRequirement = requirementInForce && !requirementNow;
  const carryPlan = !!planInForce && !planNow;
  if (!carryRequirement && !carryPlan) return none;

  const now = new Date();
  const stampAt = newSegment.startedAt.toISOString();
  const data: Prisma.FolioUpdateInput = {};
  let requiredAmount: Prisma.Decimal | null = null;
  let basisOut: Record<string, unknown> | null = null;
  if (carryRequirement) {
    basisOut = {
      ...((folio.advanceRequiredBasis ?? {}) as Record<string, unknown>),
      setAt: stampAt,
      carriedAt: now.toISOString(),
      carriedCause: input.cause,
    };
    requiredAmount = folio.advanceRequiredAmount ? toDecimal(folio.advanceRequiredAmount.toString()) : null;
    const percent = typeof basisOut.percent === "number" ? basisOut.percent : null;
    if (basisOut.mode === "PERCENT" && percent != null) {
      const operative = resolveOperativeQuotation(entry.quotations, newSegment.id);
      if (operative) {
        const base = quotationStayTotal(operative, entry);
        requiredAmount = round2(pctOf(base, percent));
        basisOut.baseTotal = Number(base.toFixed(2));
        basisOut.quotationId = operative.id;
      }
    }
    data.advanceRequiredAmount = requiredAmount;
    data.advanceRequiredBasis = basisOut as Prisma.InputJsonValue;
  }
  const planOut = carryPlan
    ? { ...((folio.advancePaymentPlan ?? {}) as Record<string, unknown>), setAt: stampAt, carriedAt: now.toISOString(), carriedCause: input.cause }
    : null;
  if (planOut) data.advancePaymentPlan = planOut as Prisma.InputJsonValue;

  await prisma.$transaction(async (tx) => {
    await tx.folio.update({ where: { id: folio.id }, data });
    if (planOut && planInForce?.balanceDueAt === "BEFORE_CHECKIN" && planInForce.promisedBy && new Date(planInForce.promisedBy).getTime() > now.getTime()) {
      await cancelScheduledAdvancePromiseDeadlinesForEntry(tx, input.entryId, input.actor.actorId, "PLAN_CARRIED_TO_NEW_PASS");
      await armAdvancePromiseDeadlineTx(tx, {
        entryId: input.entryId,
        folioId: folio.id,
        promisedBy: planInForce.promisedBy,
        stage: entry.currentStage,
        actorId: input.actor.actorId,
      });
    }
    for (const [eventType, payload] of [
      ...(carryRequirement
        ? [["ADVANCE_PAYMENT.REQUIREMENT_CARRIED", { requiredAmount: requiredAmount ? Number(requiredAmount.toFixed(2)) : null, basis: basisOut }] as const]
        : []),
      ...(planOut ? [["ADVANCE_PAYMENT.PLAN_CARRIED", { plan: planInForce }] as const] : []),
    ]) {
      await tx.traceEvent.create({
        data: {
          eventType,
          actorId: input.actor.actorId,
          actorLevel: input.actor.actorLevel,
          entityType: "Folio",
          entityId: folio.id,
          operation: "UPDATE",
          timestamp: now,
          stageContext: entry.currentStage,
          entryId: input.entryId,
          payload: { entryId: input.entryId, folioId: folio.id, cause: input.cause, segmentNumber: newSegment.segmentNumber, ...payload } as Prisma.InputJsonValue,
          createdBy: input.actor.actorId,
        },
      });
    }
  });
  return { requirementCarried: carryRequirement, planCarried: carryPlan, requiredAmount: requiredAmount ? Number(requiredAmount.toFixed(2)) : null };
}

type AdvanceActor = { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" };

/** How much the guest is asked to pay as an advance — a flat amount, a percent of the quotation, or the hotel's default. */
export type AdvanceRequirementInput = { mode: "AMOUNT" | "PERCENT" | "CLEAR"; amount?: number; percent?: number };

/** What the guest said about paying the advance. */
export type AdvancePlanInput = {
  plan: AdvancePaymentPlanKind | "CLEAR";
  balanceDueAt?: AdvanceBalanceDueAt | null;
  promisedBy?: string | Date | null;
  note?: string | null;
};

/**
 * The amount asked, worked out and checked — nothing written. `changed` says whether the figure
 * actually moves, which is what re-issues the proforma: setting the same figure again must not
 * spawn a new document version. The prior is the segment-scoped EFFECTIVE requirement (a prior
 * segment's pin counts as "nothing set"), so re-pinning any amount after a re-entry registers as a
 * change and re-issues correctly.
 */
async function resolveRequirementChange(
  prisma: PrismaClient,
  folio: { advanceRequiredAmount: Prisma.Decimal | null; advanceRequiredBasis: Prisma.JsonValue | null },
  entryId: string,
  input: AdvanceRequirementInput,
  actor: AdvanceActor,
  now: Date,
  segmentStartedAt: Date | null,
): Promise<{ requiredDec: Prisma.Decimal | null; basis: Record<string, unknown> | null; changed: boolean }> {
  let requiredDec: Prisma.Decimal | null = null;
  let basis: Record<string, unknown> | null = null;

  if (input.mode === "AMOUNT") {
    if (!Number.isFinite(input.amount) || (input.amount ?? 0) <= 0) throw new ValidationError("Type the amount asked — above zero");
    requiredDec = round2(toDecimal(input.amount!));
    basis = { mode: "AMOUNT", setBy: actor.actorId, setAt: now.toISOString() };
  } else if (input.mode === "PERCENT") {
    if (!Number.isFinite(input.percent) || (input.percent ?? 0) <= 0 || (input.percent ?? 0) > 100) {
      throw new ValidationError("The percentage is from above 0 up to 100");
    }
    // Percentage of the operative quotation's total (the current segment's commercial basis).
    const entry = await prisma.entry.findUnique({
      where: { id: entryId },
      include: { segments: { orderBy: { segmentNumber: "desc" }, take: 1 }, quotations: true },
    });
    const segmentId = entry?.segments[0]?.id;
    const operative = segmentId ? resolveOperativeQuotation(entry!.quotations, segmentId) : null;
    if (!operative) {
      throw new ValidationError("No quotation to base a percentage on — create the quote first, or set a flat amount");
    }
    const baseTotalDec = quotationStayTotal(operative, entry);
    requiredDec = round2(pctOf(baseTotalDec, input.percent!));
    basis = {
      mode: "PERCENT",
      percent: input.percent,
      baseTotal: Number(baseTotalDec.toFixed(2)),
      quotationId: operative.id,
      setBy: actor.actorId,
      setAt: now.toISOString(),
    };
  } else {
    // "No advance on this booking": nothing asked, and said, so that the travel agent's or company's
    // own percentage does not come back on the next arrival at Set up.
    basis = { mode: "NONE", setBy: actor.actorId, setAt: now.toISOString() };
  }

  const priorEffective = resolveOperatorAdvanceRequirement(folio, segmentStartedAt);
  const priorStr = priorEffective != null ? toDecimal(priorEffective).toFixed(2) : null;
  const nextStr = requiredDec != null ? requiredDec.toFixed(2) : null;
  return { requiredDec, basis, changed: priorStr !== nextStr };
}

/** Writes the amount asked and its trace, inside the caller's transaction. */
async function writeRequirementTx(
  tx: Prisma.TransactionClient,
  input: { entryId: string; folioId: string; mode: AdvanceRequirementInput["mode"]; requiredDec: Prisma.Decimal | null; basis: Record<string, unknown> | null; now: Date },
  actor: AdvanceActor,
) {
  const updated = await tx.folio.update({
    where: { id: input.folioId },
    data: { advanceRequiredAmount: input.requiredDec, advanceRequiredBasis: input.basis === null ? Prisma.DbNull : (input.basis as any) },
  });
  await tx.traceEvent.create({
    data: {
      eventType: input.mode === "CLEAR" ? "ADVANCE_PAYMENT.REQUIREMENT_CLEARED" : "ADVANCE_PAYMENT.REQUIREMENT_SET",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "Folio",
      entityId: input.folioId,
      operation: "UPDATE",
      timestamp: input.now,
      stageContext: Stage.S3,
      entryId: input.entryId,
      payload: {
        entryId: input.entryId,
        folioId: input.folioId,
        mode: input.mode,
        requiredAmount: input.requiredDec ? Number(input.requiredDec.toFixed(2)) : null,
        basis: input.basis as any,
      },
      createdBy: actor.actorId,
    },
  });
  return updated;
}

async function setAdvanceRequirementInner(
  prisma: PrismaClient,
  input: { entryId: string; folioId: string } & AdvanceRequirementInput,
  actor: AdvanceActor,
) {
  const { entryId, folioId, ...requirement } = input;
  const out = await setAdvanceTermsInner(prisma, { entryId, folioId, requirement }, actor);
  return { folio: out.folio, reissuedProforma: out.reissuedProforma };
}

/**
 * Supersede every live proforma and mint a fresh DRAFT, inside the caller's transaction —
 * the Class-1 supersession run whenever something the proforma PRINTS has changed: the
 * advance figure (2026-08-01) or the guest's payment plan (2026-08-08). One helper so the
 * two setters cannot drift.
 *
 * Two triggers for a fresh issue:
 *   1. `changed` (operator rulings, unconditional) — every change mints a fresh proforma,
 *      superseding whatever was live: a dispatched issue (the guest's bill now misstates
 *      the deal) AND a never-rendered DRAFT (it recomposes on demand, but the desk treats
 *      each set as a new issue). Setting the SAME value again doesn't spam versions.
 *   2. Post-re-entry restart — NO live proforma exists at all. A re-entry supersedes every
 *      pending proforma (`supersedePendingInvoicesTx`) and the folio singleton survives into
 *      the new segment, so `ensureProvisionalFolio…` never mints a starter again. Without
 *      this branch the S3 flow dead-ends (nothing to dispatch → bill-before-money locks
 *      payments). Fires even when the value is unchanged.
 *
 * Callers that supersede FROZEN artifacts must run `freezeUnrenderedProformasForEntry`
 * BEFORE their transaction (2026-08-02 ruling — old versions retain their figures).
 */
export async function reissueProformaTx(
  tx: Prisma.TransactionClient,
  input: {
    entryId: string;
    folioId: string;
    changed: boolean;
    /** metadata.basis + the supersede traces' reason when `changed` fired the re-issue. */
    basisWhenChanged: string;
    /** Extra fields for the fresh DRAFT's metadata (e.g. the new requirement / plan). */
    extraMetadata?: Record<string, unknown>;
    now: Date;
    /** How long it stands, when the desk said; else the longest (2026-11-05). */
    validity?: { validDays?: number; validHours?: number };
  },
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
): Promise<{ newInvoiceId: string; supersededIds: string[]; versionNumber: number } | null> {
  const { entryId, folioId, changed, basisWhenChanged, now } = input;
  const proformas = await tx.invoice.findMany({
    where: { folioId, invoiceType: InvoiceType.PROFORMA },
    orderBy: { versionNumber: "desc" },
  });
  const live = proformas.filter((i) => i.state !== InvoiceState.SUPERSEDED);
  if (!changed && live.length > 0) return null;
  const supersedeLive = changed && live.length > 0;
  const basis = changed ? basisWhenChanged : "REISSUED_AFTER_REENTRY";
  const supersededIds = supersedeLive ? live.map((i) => i.id) : [];
  // The same number as the proforma it replaces, its next version (2026-11-07).
  const num = await nextProformaNumberTx(tx, entryId, folioId, now);
  const nextVersion = num.versionNumber;
  const created = await tx.invoice.create({
    data: {
      id: num.id,
      documentNumber: num.documentNumber,
      folioId,
      entryId,
      invoiceType: InvoiceType.PROFORMA,
      state: InvoiceState.DRAFT,
      versionNumber: nextVersion,
      templateKey: (live[0] ?? proformas[0])?.templateKey ?? "proforma-v1",
      issuedAt: now,
      issuedBy: actor.actorId,
      metadata: {
        basis,
        supersedes: supersededIds,
        ...(input.extraMetadata ?? {}),
      },
    },
  });
  await afterProformaMadeTx(tx, { invoiceId: created.id, entryId, actorId: actor.actorId, now, ask: input.validity });
  if (supersedeLive) {
    await tx.invoice.updateMany({
      where: { id: { in: supersededIds } },
      data: { state: InvoiceState.SUPERSEDED, supersededById: created.id },
    });
    for (const old of live) {
      await tx.traceEvent.create({
        data: {
          eventType: "INVOICE.SUPERSEDED",
          actorId: actor.actorId,
          actorLevel: actor.actorLevel,
          entityType: "Invoice",
          entityId: old.id,
          operation: "UPDATE",
          timestamp: now,
          stageContext: Stage.S3,
          entryId,
          payload: { entryId, invoiceId: old.id, supersededById: created.id, reason: basisWhenChanged },
          createdBy: actor.actorId,
        },
      });
    }
  }
  await tx.traceEvent.create({
    data: {
      eventType: "INVOICE.CREATED",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "Invoice",
      entityId: created.id,
      operation: "CREATE",
      timestamp: now,
      stageContext: Stage.S3,
      entryId,
      payload: { folioId, invoiceId: created.id, invoiceType: "PROFORMA", basis },
      createdBy: actor.actorId,
    },
  });
  return { newInvoiceId: created.id, supersededIds, versionNumber: nextVersion };
}

/**
 * Every pass has a proforma of its own (2026-10-29, operator, on ENT-20261029-0032: a change made
 * at Reserve made the quotation and the voucher again, but the proforma in force was still the
 * earlier pass's, printing the old price — "if there's a change it should be created new papers
 * till the current stage it is … check similar bugs along all stages").
 *
 * Called where a pass reaches Set up (Negotiation → Set up, and the payer set at Set up). When the
 * live proforma belongs to an EARLIER pass (made before this pass began) it is replaced — the same
 * supersession as a change of the advance, linked, the old version kept with the figures it was
 * made with (the re-entry froze any never-rendered one before the pass began). When none stands,
 * one is made; when this pass already has its own, nothing happens. The new one is a draft: it
 * goes to the guest only when the desk sends it.
 *
 * This supersedes the 2026-10-06 limit ("the proforma is not re-issued by these walks"): it was
 * about a fresh unsent proforma blocking money or check-in, and no gate does — bill-before-money
 * and answer-before-money are Set-up rules, the freeze counts a bill that went out even once
 * replaced, and the answer it asks for is the one in force in this pass.
 *
 * Deliberately on ARRIVAL at Set up, never at the re-entry itself (2026-09-25): a proforma of the
 * new pass locks that pass's negotiation table (the 2026-08-06 "the PI finalises the quotation"
 * rule), so making it while the booking is at Negotiation would forbid the very re-pricing the
 * re-entry was for.
 */
export async function ensureProformaOfThisPassTx(
  tx: Prisma.TransactionClient,
  input: { entryId: string; folioId: string; passStartedAt: Date | null; basis?: string; now?: Date },
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
) {
  const { live, ofThisPass } = await liveProformasTx(tx, input.folioId, input.passStartedAt);
  if (ofThisPass) return null;
  return reissueProformaTx(
    tx,
    {
      entryId: input.entryId,
      folioId: input.folioId,
      changed: live.length > 0,
      basisWhenChanged: "NEW_PASS",
      ...(input.basis ? { extraMetadata: { madeAt: input.basis } } : {}),
      now: input.now ?? new Date(),
    },
    actor,
  );
}

async function liveProformasTx(tx: Prisma.TransactionClient, folioId: string, passStartedAt: Date | null) {
  const live = await tx.invoice.findMany({
    where: { folioId, invoiceType: InvoiceType.PROFORMA, state: { not: InvoiceState.SUPERSEDED } },
    select: { id: true, createdAt: true },
  });
  return { live, ofThisPass: passStartedAt ? live.some((i) => i.createdAt.getTime() >= passStartedAt.getTime()) : live.length > 0 };
}

/**
 * Whether this pass's proforma should wait for the desk's answer about an advance (2026-11-05,
 * operator: "if the user clicks on pay advance then wait until the set the advance is completed then
 * only generate the proforma, if the user click not paying advance then it can generate the
 * proforma"). The proforma prints the advance, so one made before the answer would be replaced at
 * once. Only when nothing is asked yet, nothing is in, no credit stands, and this pass has no bill.
 */
export async function proformaAwaitsAdvanceAnswerTx(
  tx: Prisma.TransactionClient,
  input: { entryId: string; folioId: string; passStartedAt: Date | null },
): Promise<boolean> {
  const advance = await computeAdvancePaymentEvaluation(tx, { entryId: input.entryId, folioId: input.folioId });
  if (advance.requiredAmount > 0 || advance.totalReceived > 0 || advance.creditExtensionActive) return false;
  return !(await liveProformasTx(tx, input.folioId, input.passStartedAt)).ofThisPass;
}

/** Stages where the advance can still be planned/collected — S3 (setup) through S6 (check-in);
 *  from S7 the folio is LIVE and money flows through in-stay charges / S8 settlement. */
const ADVANCE_COLLECTION_STAGES: ReadonlySet<Stage> = new Set([Stage.S3, Stage.S4, Stage.S5, Stage.S6]);

/** Mirror of `cancelScheduledAdvancePaymentFollowUpForEntry` for the W38 promise deadline. */
export async function cancelScheduledAdvancePromiseDeadlinesForEntry(
  tx: Prisma.TransactionClient,
  entryId: string,
  cancelledBy: string,
  reason: string,
) {
  const now = new Date();
  const timers = await tx.timerRecord.findMany({
    where: { entryId, timerType: "ADVANCE_PROMISE_DEADLINE_W38", status: "SCHEDULED" },
    select: { id: true, pgBossJobId: true },
  });
  if (timers.length === 0) return { cancelled: 0 } as const;
  const engine = await getTimerEngine();
  await Promise.all(timers.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
  await tx.timerRecord.updateMany({
    where: { id: { in: timers.map((t) => t.id) } },
    data: { status: "CANCELLED", cancelledAt: now, cancelledBy, cancelledReason: reason },
  });
  return { cancelled: timers.length } as const;
}

/**
 * Once the advance is genuinely settled (or FOM explicitly reconciled it), the S5 handoff's
 * "Payment reconciliation" tick should not sit PENDING waiting for someone to notice — flip it
 * COMPLETE with a trace saying why. No-op when the task doesn't exist yet (tasks are seeded at
 * S4 confirmation) or was already worked.
 */
export async function autoCompletePaymentReconciliationTaskTx(
  tx: Prisma.TransactionClient,
  entryId: string,
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
  cause: "ADVANCE_PAID_IN_FULL" | "ADVANCE_RECONCILED",
) {
  const now = new Date();
  const pending = await tx.preArrivalTask.findFirst({
    where: { entryId, taskType: PreArrivalTaskType.PAYMENT_RECONCILIATION, status: TaskStatus.PENDING },
    select: { id: true },
  });
  if (!pending) return { completed: false } as const;
  await tx.preArrivalTask.update({
    where: { id: pending.id },
    data: { status: TaskStatus.COMPLETE, completedAt: now, completedBy: actor.actorId },
  });
  // Ticking the task for money paid in full reconciles the advance, exactly as pressing the
  // task's Done does (2026-09-18). The task went COMPLETE while the folio's reconciled flag stayed
  // false, so the Arrival gate "Advance reconciled" stayed shut with no Done left to press.
  if (cause === "ADVANCE_PAID_IN_FULL") {
    const folio = await tx.folio.findUnique({ where: { entryId }, select: { id: true, advancePaymentReconciliationComplete: true } });
    if (folio && !folio.advancePaymentReconciliationComplete) {
      await tx.folio.update({ where: { id: folio.id }, data: { advancePaymentReconciliationComplete: true } });
      await tx.traceEvent.create({
        data: {
          eventType: "ADVANCE_PAYMENT.S5_RECONCILIATION_AUTO",
          actorId: actor.actorId,
          actorLevel: actor.actorLevel,
          entityType: "Folio",
          entityId: folio.id,
          operation: "UPDATE",
          timestamp: now,
          entryId,
          payload: { entryId, folioId: folio.id, cause, auto: true },
          createdBy: actor.actorId,
        },
      });
    }
  }
  await tx.traceEvent.create({
    data: {
      eventType: "PRE_ARRIVAL_TASK.COMPLETED",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "PreArrivalTask",
      entityId: pending.id,
      operation: "UPDATE",
      timestamp: now,
      entryId,
      payload: { entryId, taskType: "PAYMENT_RECONCILIATION", auto: true, cause },
      createdBy: actor.actorId,
    },
  });
  return { completed: true } as const;
}

/**
 * Record what the guest SAID about paying the advance (2026-08-07): FULL (the whole amount at
 * once), PARTIAL (part now, rest later) or INSTALLMENTS (several payments) — and for the
 * non-full plans, WHEN the remainder is coming:
 *
 *  - BEFORE_CHECKIN + a `promisedBy` date → a real W38 deadline timer is armed; if the money
 *    hasn't arrived by then the lapse is traced and the desk shows the promise overdue.
 *  - AT_CHECKIN → no timer. The S5/S6 arrival gates are the enforcement teeth — the plan tells
 *    the desk to collect at that desk, and which credit-extension expiry to suggest.
 *  - AT_CHECKOUT is REFUSED since 2026-08-08 (operator ruling): the advance settles before or
 *    at check-in; money due at check-out is ordinary folio settlement, not an advance plan.
 *    Legacy stored plans keep the value read-side.
 *
 * Since 2026-08-08 the plan is captured BEFORE the proforma goes out and the proforma PRINTS
 * it ("Payment plan: Part now — remainder by …"), so at S3 a plan CHANGE re-issues the
 * proforma exactly like a requirement change does (shared `reissueProformaTx`; the desk
 * re-dispatches, and the bill-before-money guard re-locks payments until it goes out). The
 * canonical case: the PI went out saying "full amount", the guest replies they can't pay full
 * right now — recording the new plan mints the corrected PI to send. At S4–S6 the plan still
 * updates (advisory + W38) but no proforma is re-issued — post-freeze the voucher is the
 * binding document.
 *
 * Advisory, deliberately NOT a gate: the booking still needs the money or an FOM credit
 * extension to pass S5/S6, exactly as before. CLEAR wipes the plan (guest changed their mind).
 * Segment-scoped by `setAt` — a re-entry starts with no plan.
 */
async function setAdvancePaymentPlanInner(
  prisma: PrismaClient,
  input: { entryId: string; folioId: string } & AdvancePlanInput,
  actor: AdvanceActor,
) {
  const { entryId, folioId, ...plan } = input;
  const out = await setAdvanceTermsInner(prisma, { entryId, folioId, plan }, actor);
  return { folio: out.folio, plan: out.plan, reissuedProforma: out.reissuedProforma };
}

/**
 * The payment plan, worked out and checked — nothing written. `changed` says whether it MATERIALLY
 * changed: the proforma prints plan + timing, so those three fields decide the re-issue; a
 * note-only edit re-saves without minting a new document version. The prior is the segment-scoped
 * EFFECTIVE plan (a prior segment's plan counts as "nothing").
 */
async function resolvePlanChange(
  prisma: PrismaClient,
  folio: { advancePaymentPlan: Prisma.JsonValue | null },
  entryId: string,
  input: AdvancePlanInput,
  actor: AdvanceActor,
  now: Date,
  segmentStartedAt: Date | null,
): Promise<{ stored: AdvancePaymentPlan | null; changed: boolean; stage: Stage }> {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { id: true, status: true, currentStage: true, checkInDate: true },
  });
  if (!entry) throw new ValidationError("entryId invalid");
  if (entry.status !== "ACTIVE") {
    throw new ValidationError(
      entry.status === "PARKED" ? "This booking is parked — resume it first" : "This booking has ended — its payment plan can't be changed",
    );
  }
  if (!ADVANCE_COLLECTION_STAGES.has(entry.currentStage)) {
    throw new ValidationError(
      `How the guest pays the advance is set from Set up to Check-in — the booking is at ${stepWord(entry.currentStage)} now, so money goes on the bill`,
    );
  }

  let stored: AdvancePaymentPlan | null = null;

  if (input.plan !== "CLEAR") {
    const balanceDueAt = input.balanceDueAt ?? null;
    let promisedByIso: string | null = null;

    // 2026-08-08 operator ruling: the advance settles before or at check-in. See the doc above.
    if (balanceDueAt === "AT_CHECKOUT") {
      throw new ValidationError(
        "The advance is settled before or at check-in — money due at check-out is ordinary folio settlement, not an advance plan",
      );
    }

    // Timing is the SAME question for all three plans — "when is that money coming?" — and only
    // its answer's subject differs (the whole amount on FULL, the remainder on the other two).
    // FULL may leave it empty, meaning the guest is paying now; PARTIAL / INSTALLMENTS must say,
    // because a remainder with no due point is not a plan (2026-08-19 operator request: "if the
    // guest decides to pay at once, need a time for this also to note down when he promised to
    // pay" — a full payer saying "I'll send the whole thing on Friday" had nowhere to be
    // recorded, and no W38 clock; that promise now arms the same timer).
    const subject = input.plan === "FULL" ? "the payment" : "the remainder";
    if (!balanceDueAt) {
      if (input.plan !== "FULL") {
        throw new ValidationError("Say when the remainder is coming: before check-in, or at check-in");
      }
      if (input.promisedBy) {
        throw new ValidationError(
          "A promised date goes with \"before check-in\" — pick that, or take the date off if the guest is paying now",
        );
      }
    } else if (balanceDueAt === "BEFORE_CHECKIN") {
      if (!input.promisedBy) {
        throw new ValidationError(`A before-check-in promise needs the date the guest gave for ${subject}`);
      }
      const promised = input.promisedBy instanceof Date ? input.promisedBy : new Date(input.promisedBy);
      if (!Number.isFinite(promised.getTime())) throw new ValidationError("The promised date does not read as a date — pick it again");
      if (promised.getTime() <= now.getTime()) {
        throw new ValidationError("The promised date is already in the past — pick a future date");
      }
      // The advance window closes when the guest ARRIVES — but we never store an arrival
      // instant, only the check-in DAY (`checkInDate` is that day's midnight). Comparing an
      // instant against it therefore treated the whole check-in day as "already arrived"
      // (2026-09-11 operator report): a guest checking in this afternoon who promises to
      // transfer at 5pm was refused at 16:44, because midnight had long passed. The question
      // is a calendar one, so ask it in calendar terms, in the hotel's own timezone.
      const checkIn = entry.checkInDate ?? null;
      const checkInDay = checkIn ? hotelCalendarYmd(checkIn) : null;
      if (checkInDay && checkInDay < hotelCalendarYmd(now)) {
        throw new ValidationError(
          `The check-in day (${dayWord(checkInDay)}) has already passed — record ${subject} as due at the check-in desk instead`,
        );
      }
      // A promise beyond the check-in day is "before check-in" in name only, so clamp it to
      // the end of that day rather than rejecting — the guest's words were "before check-in".
      // Clamping to the stored midnight (the old rule) would have thrown every same-day
      // promise INTO THE PAST and fired W38 immediately, so the ceiling has to be the day's
      // end, resolved through the hotel's timezone (the stored UTC midnight is already 06:00 in
      // Bhutan, so +24h would overshoot the day by six hours).
      const dayEnd = checkIn ? hotelDayEndUtc(checkIn) : null;
      const clamped = dayEnd && promised.getTime() > dayEnd.getTime() ? dayEnd : promised;
      promisedByIso = clamped.toISOString();
    } else if (input.promisedBy) {
      throw new ValidationError("An at-check-in plan doesn't take a date — the desk itself is the deadline");
    }

    stored = {
      plan: input.plan,
      balanceDueAt,
      promisedBy: promisedByIso,
      note: input.note?.trim() || null,
      setBy: actor.actorId,
      setAt: now.toISOString(),
    };
  }

  const prior = resolveAdvancePaymentPlan(folio, segmentStartedAt);
  const changed =
    (prior?.plan ?? null) !== (stored?.plan ?? null) ||
    (prior?.balanceDueAt ?? null) !== (stored?.balanceDueAt ?? null) ||
    (prior?.promisedBy ?? null) !== (stored?.promisedBy ?? null);
  return { stored, changed, stage: entry.currentStage };
}

/** Writes the payment plan, its promise clock and its trace, inside the caller's transaction. */
async function writePlanTx(
  tx: Prisma.TransactionClient,
  input: { entryId: string; folioId: string; stored: AdvancePaymentPlan | null; stage: Stage; now: Date },
  actor: AdvanceActor,
) {
  const { stored } = input;
  const updated = await tx.folio.update({
    where: { id: input.folioId },
    data: { advancePaymentPlan: stored === null ? Prisma.DbNull : (stored as any) },
  });

  // One live promise clock at most: whatever was armed before this plan is superseded by it.
  await cancelScheduledAdvancePromiseDeadlinesForEntry(tx, input.entryId, actor.actorId, stored ? "PLAN_REPLACED" : "PLAN_CLEARED");

  if (stored?.balanceDueAt === "BEFORE_CHECKIN" && stored.promisedBy) {
    await armAdvancePromiseDeadlineTx(tx, {
      entryId: input.entryId,
      folioId: input.folioId,
      promisedBy: stored.promisedBy,
      stage: input.stage,
      actorId: actor.actorId,
    });
  }

  await tx.traceEvent.create({
    data: {
      eventType: stored ? "ADVANCE_PAYMENT.PLAN_RECORDED" : "ADVANCE_PAYMENT.PLAN_CLEARED",
      actorId: actor.actorId,
      actorLevel: actor.actorLevel,
      entityType: "Folio",
      entityId: input.folioId,
      operation: "UPDATE",
      timestamp: input.now,
      stageContext: input.stage,
      entryId: input.entryId,
      payload: {
        entryId: input.entryId,
        folioId: input.folioId,
        plan: stored?.plan ?? null,
        balanceDueAt: stored?.balanceDueAt ?? null,
        promisedBy: stored?.promisedBy ?? null,
        note: stored?.note ?? null,
      },
      createdBy: actor.actorId,
    },
  });
  return updated;
}

/**
 * The advance — the amount asked, how the guest will pay, or both — in ONE act (2026-10-28,
 * operator: "change the amount asked and record how they'll pay should be inside one button").
 * The amount setter and the plan setter both run through here, so the three cannot drift.
 *
 * Both are checked before anything is written, so neither half lands when the other is refused.
 * The proforma prints both, and a change to either re-issues it (`reissueProformaTx`); saved
 * together they re-issue it ONCE — two acts in a row minted two versions, the first rendered to
 * PDF and replaced at once, never sent. The plan re-issues only at Set up (post-freeze the
 * voucher is the binding document); the amount re-issues whenever it moves, as before.
 */
async function setAdvanceTermsInner(
  prisma: PrismaClient,
  input: { entryId: string; folioId: string; requirement?: AdvanceRequirementInput; plan?: AdvancePlanInput },
  actor: AdvanceActor,
) {
  if (!input.requirement && !input.plan) {
    throw new ValidationError("Nothing to set — give the amount asked, how the guest will pay, or both");
  }
  const folio = await prisma.folio.findUnique({ where: { id: input.folioId } });
  if (!folio) throw new ValidationError("folioId invalid");
  if (folio.entryId !== input.entryId) throw new ValidationError("entryId/folioId mismatch");

  const now = new Date();
  const currentSegment = await prisma.segment.findFirst({
    where: { entryId: input.entryId },
    orderBy: { segmentNumber: "desc" },
    select: { startedAt: true },
  });
  const segStart = currentSegment?.startedAt ?? null;

  const req = input.requirement ? await resolveRequirementChange(prisma, folio, input.entryId, input.requirement, actor, now, segStart) : null;
  const pl = input.plan ? await resolvePlanChange(prisma, folio, input.entryId, input.plan, actor, now, segStart) : null;

  const planReissues = !!pl && pl.stage === Stage.S3;
  const changed = !!req?.changed || (planReissues && !!pl?.changed);

  // Freeze what the outgoing versions LOOKED LIKE before the change lands (2026-08-02,
  // operator ruling): a superseded proforma without a stored artifact recomposes from
  // current data, so old versions silently adopted every later figure. Rendering their PDFs
  // NOW — before the folio update — captures the figures that were actually on the table.
  // Dynamic import: invoice-pdf-service statically imports this module (evaluation +
  // requirement resolver), so a static import back would create a cycle.
  if (changed) {
    const { freezeUnrenderedProformasForEntry } = await import("./invoice-pdf-service.js");
    await freezeUnrenderedProformasForEntry(prisma, input.entryId, actor.actorId);
  }

  return prisma.$transaction(async (tx) => {
    let updated = folio;
    if (req) {
      updated = await writeRequirementTx(
        tx,
        { entryId: input.entryId, folioId: input.folioId, mode: input.requirement!.mode, requiredDec: req.requiredDec, basis: req.basis, now },
        actor,
      );
    }
    if (pl) {
      updated = await writePlanTx(tx, { entryId: input.entryId, folioId: input.folioId, stored: pl.stored, stage: pl.stage, now }, actor);
    }

    // ── Class-1 supersession (2026-08-01 / 2026-08-08) ───────────────────────────────────
    // "Advance due now" and the payment plan are printed on the proforma, so a change to either
    // makes the live proformas misstate the deal — shared re-issue helper, run once.
    const basisWhenChanged =
      req?.changed && planReissues && pl?.changed
        ? "ADVANCE_TERMS_CHANGED"
        : req?.changed
          ? "ADVANCE_REQUIREMENT_CHANGED"
          : "ADVANCE_PAYMENT_PLAN_CHANGED";
    const reissued =
      req || planReissues
        ? await reissueProformaTx(
            tx,
            {
              entryId: input.entryId,
              folioId: input.folioId,
              changed,
              basisWhenChanged,
              extraMetadata: {
                ...(req ? { requiredAmount: req.requiredDec ? Number(req.requiredDec.toFixed(2)) : null } : {}),
                ...(planReissues
                  ? { paymentPlan: pl!.stored?.plan ?? null, balanceDueAt: pl!.stored?.balanceDueAt ?? null, promisedBy: pl!.stored?.promisedBy ?? null }
                  : {}),
              },
              now,
            },
            actor,
          )
        : null;

    return {
      folio: updated,
      plan: pl?.stored ?? null,
      reissuedProforma: reissued,
      requirementChanged: !!req?.changed,
      planChanged: !!pl?.changed,
    };
  });
}

export async function evaluateAdvancePaymentCondition(
  prisma: PrismaClient,
  input: { entryId: string; folioId: string; now?: Date },
) {
  return computeAdvancePaymentEvaluation(prisma, input);
}

/** Reads folio/payments on `tx`, including uncommitted rows. */
export async function evaluateAdvancePaymentConditionTx(
  _prisma: PrismaClient,
  tx: Prisma.TransactionClient,
  input: { entryId: string; folioId: string; now?: Date },
) {
  return computeAdvancePaymentEvaluation(tx, input);
}

/** SIG §6.4 — façade name for API / callers. */
export async function getPaymentStatus(prisma: PrismaClient, input: { entryId: string; folioId: string; now?: Date }) {
  return evaluateAdvancePaymentCondition(prisma, input);
}

/**
 * The two reminders about an advance still to come, counted from `now`: on sending the proforma, and
 * again when a deleted payment leaves the advance short. They write to History; nothing is emailed.
 */
export async function armAdvanceFollowUpTx(
  tx: Prisma.TransactionClient,
  input: { entryId: string; invoiceId: string; stage: Stage; now: Date; actorId: string },
) {
  const { entryId, invoiceId, stage, now, actorId } = input;
  const engine = await getTimerEngine();
  // Policy registry override: `registry.advancePaymentFollowUp.windowSeconds` (when enabled) replaces
  // the legacy `advancePayment.followUpWindowSeconds`. Escalation window remains ConfigurationEntry-driven.
  const advancePolicy = await getRegistryPolicy(tx as any, "registry.advancePaymentFollowUp.windowSeconds");
  const registryFollowUp =
    advancePolicy && advancePolicy.enabled !== false && typeof advancePolicy.seconds === "number" ? (advancePolicy.seconds as number) : null;
  const followUpSeconds = registryFollowUp ?? Number(await requireActiveConfigValue<number>(tx as any, "advancePayment.followUpWindowSeconds"));
  const escalationSeconds = Number(await requireActiveConfigValue<number>(tx as any, "advancePayment.escalationWindowSeconds"));
  const tiers = [
    { tier: 1, at: new Date(now.getTime() + followUpSeconds * 1000), id: randomUUID() },
    { tier: 2, at: new Date(now.getTime() + escalationSeconds * 1000), id: randomUUID() },
  ];
  const rows = [];
  for (const t of tiers) {
    const payload = { entryId, invoiceId, tier: t.tier, timerRecordId: t.id };
    const jobId = await engine.schedule("ADVANCE_PAYMENT_FOLLOW_UP_W34", payload, { startAfter: t.at });
    rows.push({
      id: t.id,
      entryId,
      entityType: "Invoice",
      entityId: invoiceId,
      timerType: "ADVANCE_PAYMENT_FOLLOW_UP_W34",
      timerCode: "ADVANCE_PAYMENT_FOLLOW_UP_W34",
      stageContext: stage,
      dueAt: t.at,
      firesAt: t.at,
      status: "SCHEDULED",
      createdBy: actorId,
      pgBossJobId: jobId,
      payload,
    });
  }
  await tx.timerRecord.createMany({ data: rows as any });
}

export async function cancelScheduledAdvancePaymentFollowUpForEntry(
  tx: Prisma.TransactionClient,
  entryId: string,
  cancelledBy: string,
  reason: string,
) {
  const now = new Date();
  const timers = await tx.timerRecord.findMany({
    where: { entryId, timerType: "ADVANCE_PAYMENT_FOLLOW_UP_W34", status: "SCHEDULED" },
    select: { id: true, pgBossJobId: true },
  });
  if (timers.length === 0) return { cancelled: 0 } as const;
  const engine = await getTimerEngine();
  await Promise.all(timers.map((t) => (t.pgBossJobId ? engine.cancel(t.pgBossJobId) : Promise.resolve())));
  await tx.timerRecord.updateMany({
    where: { id: { in: timers.map((t) => t.id) } },
    data: { status: "CANCELLED", cancelledAt: now, cancelledBy, cancelledReason: reason },
  });
  return { cancelled: timers.length } as const;
}

/**
 * Advisory: given a base tier-derived ceiling amount, return the recommended ceiling to
 * suggest to the approving actor. For group entries (Policy 64 → GROUP_MASTER) the
 * `registry.groupBooking.creditCeilingBoost` policy multiplies the base — a 20-room group
 * needs a proportionally higher ceiling than a single guest. Approvers can still enter any
 * value at `recordCreditExtensionApproval` — this is a suggestion, not a lock.
 */
export async function recommendCreditCeilingForEntry(
  prisma: PrismaClient,
  entryId: string,
  baseCeilingAmount: number,
): Promise<{ recommended: number; boostApplied: { multiplierPercent: number; baseAmount: number } | null }> {
  if (!Number.isFinite(baseCeilingAmount) || baseCeilingAmount <= 0) {
    return { recommended: baseCeilingAmount, boostApplied: null };
  }
  const entry = await prisma.entry.findUnique({ where: { id: entryId }, select: { groupBillingMode: true } });
  if (entry?.groupBillingMode !== "GROUP_MASTER") {
    return { recommended: baseCeilingAmount, boostApplied: null };
  }
  const boostPolicy = await getRegistryPolicy(prisma, "registry.groupBooking.creditCeilingBoost");
  if (!boostPolicy || boostPolicy.enabled === false || typeof boostPolicy.multiplierPercent !== "number") {
    return { recommended: baseCeilingAmount, boostApplied: null };
  }
  const mult = Math.max(0, boostPolicy.multiplierPercent as number) / 100;
  const boosted = baseCeilingAmount * mult;
  if (boosted <= baseCeilingAmount) return { recommended: baseCeilingAmount, boostApplied: null };
  return {
    recommended: boosted,
    boostApplied: { multiplierPercent: boostPolicy.multiplierPercent as number, baseAmount: baseCeilingAmount },
  };
}

export async function recordCreditExtensionApproval(
  prisma: PrismaClient,
  input: {
    entryId: string;
    folioId: string;
    ceilingAmount: number;
    reason: string;
    validForHours?: number | null;
    /** Absolute expiry (2026-08-07) — lets the desk align the extension with the guest's
     *  promise ("covered until the check-in date"). Wins over validForHours when both given. */
    validUntil?: string | Date | null;
  },
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
) {
  enforceCreditExtensionConstraints({ actorLevel: actor.actorLevel, ceilingAmount: input.ceilingAmount, reason: input.reason });

  const now = new Date();
  // Optional time limit (2026-08-01): the extension satisfies the advance condition only
  // until this instant — enforced at read time in the payment evaluation. Null = open-ended.
  let expiresAt: Date | null = null;
  if (input.validUntil != null) {
    const parsed = input.validUntil instanceof Date ? input.validUntil : new Date(input.validUntil);
    if (!Number.isFinite(parsed.getTime())) throw new ValidationError("The credit's end date does not read as a date — pick it again");
    if (parsed.getTime() <= now.getTime()) throw new ValidationError("The credit's end date has already passed — pick a later one");
    expiresAt = parsed;
  } else if (input.validForHours != null && Number.isFinite(input.validForHours) && input.validForHours > 0) {
    expiresAt = new Date(now.getTime() + input.validForHours * 3_600_000);
  }

  return prisma.$transaction(async (tx) => {
    // Stage context follows the entry (2026-08-24): the same approval serves the S3 advance
    // gate AND the S8 partial-settlement gate, so the trace must say where it happened —
    // hardcoding S3 mislabelled a checkout-credit approval.
    const entryRow = await tx.entry.findUnique({ where: { id: input.entryId }, select: { currentStage: true } });
    const stageContext = (entryRow?.currentStage as Stage | undefined) ?? Stage.S3;
    // Pre-allocate a readable ID; if upsert hits the update path it's discarded harmlessly.
    const crId = await allocateReadableId(tx, "CREDIT_EXTENSION" as const, now);
    const rec = await tx.creditExtensionCeilingRecord.upsert({
      where: { folioId: input.folioId },
      create: {
        id: crId,
        folioId: input.folioId,
        entryId: input.entryId,
        ceilingAmount: input.ceilingAmount,
        approvedBy: actor.actorId,
        approvedAt: now,
        reason: input.reason.trim(),
        expiresAt,
      },
      update: {
        ceilingAmount: input.ceilingAmount,
        approvedBy: actor.actorId,
        approvedAt: now,
        reason: input.reason.trim(),
        // A re-approval resets the clock (or removes it when no duration is given).
        expiresAt,
      },
    });

    await cancelScheduledAdvancePaymentFollowUpForEntry(tx, input.entryId, actor.actorId, "CREDIT_EXTENSION_APPROVED");

    await tx.traceEvent.create({
      data: {
        eventType: "CREDIT_EXTENSION.APPROVED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "CreditExtensionCeilingRecord",
        entityId: rec.id,
        operation: "CREATE",
        timestamp: now,
        stageContext,
        entryId: input.entryId,
        payload: {
          entryId: input.entryId,
          folioId: input.folioId,
          ceilingAmount: input.ceilingAmount,
          expiresAt: expiresAt ? expiresAt.toISOString() : null,
          stage: entryRow?.currentStage ?? null,
        },
        createdBy: actor.actorId,
      },
    });

    return rec;
  });
}

export async function markAdvancePaymentReconciled(
  prisma: PrismaClient,
  input: { entryId: string; folioId: string; note?: string },
  actor: { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" },
) {
  await enforceMayReconcile(prisma, actor.actorLevel);
  const folio = await prisma.folio.findUnique({ where: { id: input.folioId }, include: { payments: true } });
  if (!folio) throw new ValidationError("folioId invalid");
  if (folio.entryId !== input.entryId) throw new ValidationError("entryId/folioId mismatch");

  const totalIn = (folio.payments ?? [])
    .filter((p) => p.paymentDirection === PaymentDirection.IN)
    .reduce((sum, p) => sum + Number(p.amount.toString()), 0);
  const billingModel = String((folio as any).billingModel ?? "").trim();
  const isDirectBillLike = billingModel === "DIRECT_BILL" || billingModel === "GOVERNMENT";
  // A stay covered by the trip's payment has money behind it, on another stay's bill.
  const covered = Number((await readTripAdvanceCover(prisma, input.entryId)).toFixed(2));
  enforceAdvancePaymentReconciliationRequiresPayment({ isDirectBillLike, totalInPayments: totalIn + covered });

  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const updated = await tx.folio.update({
      where: { id: input.folioId },
      data: { advancePaymentReconciliationComplete: true },
    });

    await tx.traceEvent.create({
      data: {
        eventType: "ADVANCE_PAYMENT.RECONCILED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "Folio",
        entityId: input.folioId,
        operation: "UPDATE",
        timestamp: now,
        stageContext: Stage.S3,
        entryId: input.entryId,
        payload: { entryId: input.entryId, folioId: input.folioId, note: input.note ?? null, totalReceived: totalIn },
        createdBy: actor.actorId,
      },
    });

    await cancelScheduledAdvancePaymentFollowUpForEntry(tx, input.entryId, actor.actorId, "ADVANCE_PAYMENT_RECONCILED");

    // Reconciling IS the settlement decision — the S5 handoff's "Payment reconciliation" tick
    // must not sit PENDING after it (2026-08-07).
    await autoCompletePaymentReconciliationTaskTx(tx, input.entryId, actor, "ADVANCE_RECONCILED");

    await recomputeFolioOutstandingBalance(tx, input.folioId);

    return updated;
  });
}

/**
 * setAdvanceRequirement, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function setAdvanceRequirement(...args: Parameters<typeof setAdvanceRequirementInner>): ReturnType<typeof setAdvanceRequirementInner> {
  const out = await setAdvanceRequirementInner(...args);
  const entryId = args[1].entryId;
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2].actorId);
  return out;
}

/**
 * setAdvancePaymentPlan, then stop waiting for replies to the papers it replaced — a guest's reply is awaited only
 * for the paper in force (2026-10-13; lib/reply-waits.ts).
 */
export async function setAdvancePaymentPlan(...args: Parameters<typeof setAdvancePaymentPlanInner>): ReturnType<typeof setAdvancePaymentPlanInner> {
  const out = await setAdvancePaymentPlanInner(...args);
  const entryId = args[1].entryId;
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2].actorId);
  return out;
}

/**
 * setAdvanceTerms — the amount and the plan in one act — then stop waiting for replies to the papers it replaced
 * (2026-10-28; lib/reply-waits.ts).
 */
export async function setAdvanceTerms(...args: Parameters<typeof setAdvanceTermsInner>): ReturnType<typeof setAdvanceTermsInner> {
  const out = await setAdvanceTermsInner(...args);
  const entryId = args[1].entryId;
  if (entryId) await retireSupersededReplyWaitsBestEffort(args[0], entryId, args[2].actorId);
  return out;
}
