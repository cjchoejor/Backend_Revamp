import type { Prisma, PrismaClient } from "@prisma/client";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Policy 67 — the check before an event is reserved (Atlas Cat 06 group 27, §5.2.27; SIG-S4 §1.5 exit
 * condition 8: "hall confirmed, seating confirmed, F&B confirmed against work order, special requests
 * reviewed").
 *
 * On the EVENT booking since 2026-12-10 (operator: "move it onto the event booking"): the hall, the
 * meals and the kitchen's order live on the event's own booking, so that is where they are checked.
 * A room booking whose kind of stay is Conference is no longer asked — it holds only rooms. Who may
 * check is set in Admin › Who approves (`EVENT_CHECK`). The event's readiness lists it at Set up and
 * the move to Reserve refuses without it (`eventReadiness` / `moveEvent`).
 *
 * The check stands for the event as it was checked: a hall added, changed or removed, a line of the
 * programme added, changed or removed, a day copied, or the number of people or what they asked for
 * changed after it, and it must be checked again.
 */
export const EVENT_CHECKED = "CONFERENCE.VERIFIED";

const CHANGES = [
  "EVENT.HALL_ADDED",
  "EVENT.HALL_CHANGED",
  "EVENT.HALL_REMOVED",
  "EVENT.PROGRAMME_LINE_ADDED",
  "EVENT.PROGRAMME_LINE_CHANGED",
  "EVENT.PROGRAMME_LINE_REMOVED",
  "EVENT.PROGRAMME_DAY_COPIED",
  "EVENT.DETAILS_CHANGED",
];

export type EventCheck = {
  checked: boolean;
  /** Checked, but the hall, the programme, the people or their needs changed since. */
  stale: boolean;
  at: string | null;
  by: string | null;
  note: string | null;
  changedAt: string | null;
};

/** Does a details change touch what was checked — the people or what they asked for? */
function detailsTouchCheck(payload: unknown): boolean {
  const p = (payload ?? {}) as { from?: Record<string, unknown>; to?: Record<string, unknown> };
  return (p.from?.people ?? null) !== (p.to?.people ?? null) || (p.from?.needs ?? null) !== (p.to?.needs ?? null);
}

export async function readEventCheck(db: Db, entryId: string): Promise<EventCheck> {
  const last = await db.traceEvent.findFirst({
    where: { entryId, eventType: EVENT_CHECKED },
    orderBy: { timestamp: "desc" },
    select: { timestamp: true, actorId: true, payload: true },
  });
  if (!last) return { checked: false, stale: false, at: null, by: null, note: null, changedAt: null };
  const after = await db.traceEvent.findMany({
    where: { entryId, eventType: { in: CHANGES }, timestamp: { gt: last.timestamp } },
    orderBy: { timestamp: "desc" },
    select: { eventType: true, timestamp: true, payload: true },
  });
  const change = after.find((c) => c.eventType !== "EVENT.DETAILS_CHANGED" || detailsTouchCheck(c.payload));
  const staff = await db.staffUser.findUnique({ where: { id: last.actorId }, select: { fullName: true } }).catch(() => null);
  const note = (last.payload as { note?: unknown } | null)?.note;
  return {
    checked: true,
    stale: !!change,
    at: last.timestamp.toISOString(),
    by: staff?.fullName ?? last.actorId,
    note: typeof note === "string" && note.trim() ? note.trim() : null,
    changedAt: change ? change.timestamp.toISOString() : null,
  };
}
