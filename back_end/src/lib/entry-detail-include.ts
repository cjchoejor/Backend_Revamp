import type { Prisma, PrismaClient } from "@prisma/client";

/** Shared include for entry workspace GET / activation responses. */
export const entryDetailInclude = {
  reservation: true,
  // Every confirmation's voucher, newest first — each re-confirmation is a new voucher with its own
  // number, and Documents lists them all (2026-10-13).
  reservations: {
    orderBy: { confirmedAt: "desc" as const },
    select: { id: true, segmentId: true, confirmedAt: true, confirmationVoucherNumber: true, confirmationVoucherStorageKey: true },
  },
  folio: {
    include: {
      lines: { orderBy: { postedAt: "desc" as const }, take: 100 },
      invoices: { orderBy: { createdAt: "desc" as const } },
      payments: { orderBy: { createdAt: "desc" as const } },
      writeOffRecords: { orderBy: { createdAt: "desc" as const } },
      billingModelTransitions: { orderBy: { createdAt: "desc" as const }, take: 10 },
    },
  },
  /** The conference rooms / halls this booking holds — a charge can name one (PMS-237). */
  spaceAllocations: {
    where: { state: { not: "RELEASED" as const } },
    include: { space: { select: { id: true, code: true, name: true, spaceType: true } } },
    orderBy: { createdAt: "asc" as const },
  },
  eventBooking: true,
  disputes: { orderBy: { openedAt: "desc" as const }, take: 20 },
  cancellationDisclosure: true,
  guestProfile: true,
  handoffs: { orderBy: { createdAt: "desc" as const } },
  preArrivalTasks: { orderBy: { createdAt: "asc" as const } },
  roomAssignments: {
    include: {
      room: {
        include: {
          deficientConditionRecords: { orderBy: { detectedAt: "desc" as const } },
        },
      },
    },
    orderBy: { createdAt: "desc" as const },
  },
  availabilityConfigs: { orderBy: { createdAt: "desc" as const } },
  /** When the booking entered its current step — the desk prints "At this step · 2h 10m" (2026-09-29). */
  stageDwellRecords: { where: { exitedAt: null }, orderBy: { enteredAt: "desc" as const }, take: 1, select: { stage: true, enteredAt: true, mode: true } },
  segments: { orderBy: { segmentNumber: "desc" as const }, take: 5 },
  // Newest by when it was made: every pass numbers its quotations from 1, so versions tie across passes.
  quotations: { orderBy: { createdAt: "desc" as const } },
  speculativeHolds: {
    orderBy: { placedAt: "desc" as const },
    include: { room: { select: { id: true, roomNumber: true } } },
  },
  committedHold: true,
  vipArrivalNotifications: { orderBy: { createdAt: "desc" as const }, take: 3 },
  keyReturnRecords: { orderBy: { createdAt: "desc" as const }, take: 3 },
  roomInspectionRecords: { orderBy: { createdAt: "desc" as const }, take: 30 },
  commissionDueRecords: { orderBy: { createdAt: "desc" as const }, take: 5 },
  followUpTasks: { orderBy: { createdAt: "desc" as const }, take: 5 },
  noShowDetermination: true,
  // Mid-stay money (2026-08-21): open interim asks + extension requests ride on the entry so
  // the Stay step can show the prompt and the extension's state without a second round-trip.
  interimPaymentRequests: {
    orderBy: { createdAt: "desc" as const },
    take: 10,
    include: {
      invoice: { select: { id: true, state: true, dispatchedAt: true, totalAmount: true } },
      payments: { select: { id: true, amount: true, receivedAt: true } },
    },
  },
  stayExtensionRequests: { orderBy: { createdAt: "desc" as const }, take: 5 },
  /** Configuration changes waiting for the FOM, and the last few decided (2026-09-30). */
  negotiationAmendmentRequests: { orderBy: { createdAt: "desc" as const }, take: 5 },
  // Early departure (2026-08-22): the one record of a shortened stay - the desk prints its facts
  // on every step from Stay onward.
  earlyDeparture: true,
  // Rooms that left the stay before its end, with their guests (2026-11-28) — the desk's table
  // counts the party night by night without them.
  roomDepartures: {
    where: { state: { in: ["LEFT", "SCHEDULED"] } },
    orderBy: { departureDate: "asc" as const },
    select: { id: true, roomId: true, roomNumber: true, departureDate: true, state: true, kind: true, feeBasis: true },
  },
  inquiry: {
    include: {
      agentProfile: { select: { id: true, displayName: true, commissionRate: true, commissionBasis: true } },
      /**
       * Who booked (2026-09-29): the agency or the company, with its own contact, so Booking
       * details can print who to ring about the booking without a second call.
       */
      travelAgent: { select: { id: true, displayName: true, contactNumbers: true, contactEmail: true, coordinators: true } },
      corporateAccount: { select: { id: true, displayName: true, contactNumbers: true, contactEmail: true, coordinators: true, contractRefs: true } },
      /**
       * Every booking on this enquiry — the trip (2026-09-25). A return stay is a second booking
       * under the same enquiry, so the desk reads the other stays from here: no second call, and
       * the enquiry number is the trip's file number.
       */
      entries: {
        select: {
          id: true,
          checkInDate: true,
          checkOutDate: true,
          currentStage: true,
          updatedAt: true,
          status: true,
          numberOfRooms: true,
          // An event booking on the same enquiry (2026-12-10) is named by what it is.
          kind: true,
          eventBooking: { select: { title: true, people: true } },
        },
        orderBy: { checkInDate: "asc" as const },
      },
      /**
       * "The same booking twice?" still to answer (2026-11-24) — the step's list shows the item only
       * while one is open; the desk reads the other booking from `GET …/duplicate-check`.
       */
      duplicateFlags: { where: { status: "OPEN" as const }, select: { id: true } },
    },
  },
} satisfies Prisma.EntryInclude;

type Db = PrismaClient | Prisma.TransactionClient;

/** Full entry graph for stage workspaces (folio lines, payments, handoffs, …). */
export async function loadEntryDetail(db: Db, entryId: string) {
  return db.entry.findUniqueOrThrow({
    where: { id: entryId },
    include: entryDetailInclude,
  });
}
