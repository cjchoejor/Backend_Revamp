import { classifyFolioLine, CORRECTION_LINE_PREFIX } from "./folio-tax-lines.js";
import { parentChargeOf, type LedgerLineLike, type LedgerPaymentLike } from "./folio-ledger-view.js";
import type { Prisma, PrismaClient } from "@prisma/client";
import { PolicyGateBlockedError } from "./errors.js";
import { sumMoney, toDecimal, type MoneyLike } from "./money.js";

/**
 * A ROOM'S OWN TAX INVOICE (2026-12-03, operator: "sometimes during stay or check out, customers …
 * ask for different invoice per room … with the guest name directed to the person staying in that
 * room"; ruled the same day: each room its own numbered tax invoice; on an agency's or a company's
 * booking the desk chooses between what the guest pays and everything on the room).
 *
 * One rule, read by every tax invoice: no ledger line is on two tax invoices in force.
 *
 *   - A room's invoice carries the lines it was issued with (`Invoice.folioLineIds`): that room's
 *     charges not on another room's invoice yet, each with its own service charge and GST — only the
 *     guest's own charges when it carries what the guest pays. It lists the payments taken for that
 *     room (`paymentIds`) and the advance put against it (`advanceApplicationIds`), fixed at issue.
 *   - The booking's invoice (and a payer's share invoice) carries every line no room's invoice in
 *     force carries. A payment taken for a room that has its own invoice belongs to that room, so it
 *     is not on the booking's; the advance put against such a room is the booking's money answering
 *     for that room, so the booking's invoice shows it going out ("Advance used on Room 203's own
 *     invoice") — Σ of every invoice's payments is the bill's own payments.
 *
 * Pure: no I/O, Decimal throughout.
 */

export const ROOM_INVOICE_SHARES = ["GUEST", "WHOLE_ROOM"] as const;
export type RoomInvoiceShare = (typeof ROOM_INVOICE_SHARES)[number];

/** The guest's own share of a bill (lib/folio-outstanding-per-billing-model.ts). */
export const GUEST_PAYER = "GUEST_PAY";

export function isRoomInvoiceShare(v: unknown): v is RoomInvoiceShare {
  return typeof v === "string" && (ROOM_INVOICE_SHARES as readonly string[]).includes(v);
}

/** What an invoice row needs for the rule. */
export type InvoiceScopeRow = {
  id: string;
  invoiceType: string;
  state: string;
  roomId: string | null;
  folioLineIds: string[];
  paymentIds: string[];
  advanceApplicationIds: string[];
};

export type AdvanceApplicationLike = {
  id: string;
  roomId: string | null;
  amount: MoneyLike;
  reversalOfId: string | null;
  appliedAt: Date;
  room?: { roomNumber: string } | null;
};

export type ScopedPaymentLike = LedgerPaymentLike & { roomId?: string | null };

/** A room's tax invoice that stands: issued (any state but replaced). */
export function isRoomInvoiceInForce(i: Pick<InvoiceScopeRow, "invoiceType" | "state" | "roomId">): boolean {
  return i.invoiceType === "FINAL" && i.state !== "SUPERSEDED" && !!i.roomId;
}

/** Everything the rooms' own invoices in force carry. */
export function roomInvoiceCoverage(invoices: readonly InvoiceScopeRow[], exceptId?: string | null) {
  const inForce = invoices.filter((i) => isRoomInvoiceInForce(i) && i.id !== exceptId);
  return {
    invoices: inForce,
    lineIds: new Set(inForce.flatMap((i) => i.folioLineIds)),
    paymentIds: new Set(inForce.flatMap((i) => i.paymentIds)),
    applicationIds: new Set(inForce.flatMap((i) => i.advanceApplicationIds)),
    roomIds: new Set(inForce.map((i) => i.roomId as string)),
  };
}

/** Who a line is for: its own payer, else the bill's. */
export function payerOfLine(line: { billingModel?: string | null }, primaryModel: string | null): string | null {
  return line.billingModel?.trim() || primaryModel?.trim() || null;
}

/**
 * What a room's invoice issued now would carry: the room's lines on no room's invoice yet (only the
 * guest's own charges, each with its tax, when `share` is GUEST), the payments for the room and the
 * advance put against it that no room's invoice lists yet.
 */
export function pickRoomInvoiceScope<L extends LedgerLineLike, P extends { id: string; roomId?: string | null }, A extends AdvanceApplicationLike>(input: {
  lines: readonly L[];
  payments: readonly P[];
  applications: readonly A[];
  invoices: readonly InvoiceScopeRow[];
  roomId: string;
  share: RoomInvoiceShare;
  primaryModel: string | null;
}): { lines: L[]; payments: P[]; applications: A[] } {
  const cov = roomInvoiceCoverage(input.invoices);
  const roomLines = input.lines.filter((l) => l.roomId === input.roomId);
  const free = roomLines.filter((l) => !cov.lineIds.has(l.id));
  let lines: L[];
  if (input.share === "WHOLE_ROOM") {
    lines = free;
  } else {
    const isGuests = (l: L) => payerOfLine(l, input.primaryModel) === GUEST_PAYER;
    // A tax line goes with the charge it was posted for, so a charge's family is never split.
    const roomCharges = roomLines
      .filter((l) => classifyFolioLine(l) === "CHARGE")
      .map((line) => ({ line, isCorrection: (line.description ?? "").startsWith(CORRECTION_LINE_PREFIX) }));
    lines = free.filter((l) => {
      if (classifyFolioLine(l) === "CHARGE") return isGuests(l);
      const parent = parentChargeOf(l, roomCharges);
      return parent ? isGuests(parent.line) : isGuests(l);
    });
  }
  return {
    lines,
    payments: input.payments.filter((p) => p.roomId === input.roomId && !cov.paymentIds.has(p.id)),
    applications: input.applications.filter((a) => a.roomId === input.roomId && !cov.applicationIds.has(a.id)),
  };
}

/** The advance put against a room, net of reversals. */
export function netApplied(applications: readonly AdvanceApplicationLike[]) {
  return sumMoney(applications.map((a) => (a.reversalOfId ? toDecimal(a.amount).neg() : toDecimal(a.amount))));
}

function latest(applications: readonly AdvanceApplicationLike[]): Date {
  return applications.reduce((m, a) => (a.appliedAt.getTime() > m.getTime() ? a.appliedAt : m), applications[0]!.appliedAt);
}

/** Printed in a payment row's method: the advance put against this room / used on a room's own invoice. */
export const ADVANCE_FOR_THIS_ROOM = "ADVANCE_FOR_THIS_ROOM";
export const ADVANCE_TO_ROOM_INVOICE = "ADVANCE_TO_ROOM_INVOICE";

/**
 * The lines and payments one tax invoice reads off its folio.
 *   - A room's invoice: exactly what it was issued with, and the advance it lists as one row.
 *   - Any other tax invoice: what no room's invoice in force carries, with the advance those rooms
 *     took shown going out of the booking's payments, one row a room.
 * `hasRoomInvoices` tells the caller not to make up figures for an invoice left with no charges.
 */
export function scopeForTaxInvoice<L extends LedgerLineLike, P extends ScopedPaymentLike>(
  inv: Partial<Pick<InvoiceScopeRow, "id" | "roomId" | "folioLineIds" | "paymentIds" | "advanceApplicationIds">>,
  folio: {
    lines: readonly L[];
    payments: readonly P[];
    invoices?: readonly InvoiceScopeRow[] | null;
    advanceApplications?: readonly AdvanceApplicationLike[] | null;
  },
): { lines: L[]; payments: Array<P | LedgerPaymentLike>; isRoomInvoice: boolean; hasRoomInvoices: boolean } {
  const applications = folio.advanceApplications ?? [];
  if (inv.roomId) {
    const lineIds = new Set(inv.folioLineIds ?? []);
    const paymentIds = new Set(inv.paymentIds ?? []);
    const appIds = new Set(inv.advanceApplicationIds ?? []);
    const apps = applications.filter((a) => appIds.has(a.id));
    const payments: Array<P | LedgerPaymentLike> = folio.payments.filter((p) => paymentIds.has(p.id));
    const net = apps.length ? netApplied(apps) : null;
    if (net && !net.isZero()) {
      payments.push({
        id: "",
        amount: net.abs(),
        paymentDirection: net.gt(0) ? "IN" : "OUT",
        billingModel: null,
        paymentMethod: ADVANCE_FOR_THIS_ROOM,
        receivedAt: latest(apps),
        createdAt: latest(apps),
      });
    }
    return { lines: folio.lines.filter((l) => lineIds.has(l.id)), payments, isRoomInvoice: true, hasRoomInvoices: true };
  }
  const cov = roomInvoiceCoverage(folio.invoices ?? [], inv.id ?? null);
  if (cov.invoices.length === 0) return { lines: [...folio.lines], payments: [...folio.payments], isRoomInvoice: false, hasRoomInvoices: false };
  const payments: Array<P | LedgerPaymentLike> = folio.payments.filter((p) => !(p.roomId && cov.roomIds.has(p.roomId)));
  const byRoom = new Map<string, AdvanceApplicationLike[]>();
  for (const a of applications) {
    if (!a.roomId || !cov.roomIds.has(a.roomId)) continue;
    byRoom.set(a.roomId, [...(byRoom.get(a.roomId) ?? []), a]);
  }
  for (const apps of byRoom.values()) {
    const net = netApplied(apps);
    if (net.isZero()) continue;
    payments.push({
      id: "",
      amount: net.abs(),
      // The advance answering for a room with its own invoice leaves the booking's payments.
      paymentDirection: net.gt(0) ? "OUT" : "IN",
      billingModel: null,
      paymentMethod: ADVANCE_TO_ROOM_INVOICE,
      paymentVerificationRef: apps[0]!.room?.roomNumber ? `Room ${apps[0]!.room.roomNumber}` : null,
      receivedAt: latest(apps),
      createdAt: latest(apps),
    });
  }
  return { lines: folio.lines.filter((l) => !cov.lineIds.has(l.id)), payments, isRoomInvoice: false, hasRoomInvoices: true };
}

/**
 * The booking's own tax invoice (or a payer's share invoice) must have something to carry once the
 * rooms' own invoices are out (2026-12-03): with every charge on them it would be an empty invoice.
 */
/**
 * How many ledger lines are left for the booking's own tax invoice (or a payer's share invoice) once
 * the rooms' own invoices carry theirs — null when no room has its own invoice.
 */
export async function bookingInvoiceLinesLeft(
  db: PrismaClient | Prisma.TransactionClient,
  folioId: string,
  bucket: string | null,
): Promise<number | null> {
  const folio = await db.folio.findUnique({
    where: { id: folioId },
    select: {
      billingModel: true,
      lines: { select: { id: true, billingModel: true } },
      invoices: { select: { id: true, invoiceType: true, state: true, roomId: true, folioLineIds: true, paymentIds: true, advanceApplicationIds: true } },
    },
  });
  if (!folio) return null;
  const onRooms = new Set(folio.invoices.filter((i) => isRoomInvoiceInForce(i)).flatMap((i) => i.folioLineIds));
  if (onRooms.size === 0) return null;
  return folio.lines.filter((l) => !onRooms.has(l.id) && (!bucket || payerOfLine(l, folio.billingModel) === bucket)).length;
}

/**
 * The booking's own tax invoice (or a payer's share invoice) must have something to carry once the
 * rooms' own invoices are out (2026-12-03): with every charge on them it would be an empty invoice.
 */
export async function enforceBookingInvoiceHasCharges(
  db: PrismaClient | Prisma.TransactionClient,
  folioId: string,
  bucket: string | null,
): Promise<void> {
  if ((await bookingInvoiceLinesLeft(db, folioId, bucket)) === 0) {
    throw new PolicyGateBlockedError(
      "ALL_ON_ROOM_INVOICES",
      bucket
        ? "Every charge for this payer is on the rooms' own tax invoices — there is nothing left for another invoice"
        : "Every charge on the bill is on the rooms' own tax invoices — there is nothing left for the booking's",
    );
  }
}
