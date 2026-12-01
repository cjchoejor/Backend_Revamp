/**
 * The guest's note, answered (2026-12-01, operator, on the hotel's ENT-20261130-0008: Reserve did
 * not appear because the note "As requested by the guest please allocate rooms on 2nd or 3rd floor"
 * waited for a word typed on the Reserve page, and that word was kept only in one browser).
 *
 * When the guest's note (the enquiry's preference) asks for something, Reserve waits until the desk
 * says it is arranged — or that it is done at Arrival, for what can only be done then (the floor of
 * the rooms is chosen when the rooms are given). An answer of "at Arrival" makes the move to
 * Check-in wait until the desk says how it was done.
 *
 * Every answer is a History line (ENTRY.PREFERENCE_ANSWERED) and is read back from there, as the
 * identity check is. Nothing is kept in a browser. An answer stands only for the note it answered:
 * a note changed afterwards is asked about again at Reserve.
 *
 * Only the desk's own presses wait (Reserve the booking, Move to Check-in). The walks that reserve a
 * booking again or bring it back to Check-in after a change do not, so a change can never be
 * stranded half way.
 */
import type { ActorLevel, PrismaClient, Stage } from "@prisma/client";
import { NotFoundError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { stepWord } from "../../lib/plain-words.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import * as auditService from "../infrastructure/audit-service.js";

const LATE = /late|arriv.*night|after 9|after 10/i;
const SPECIAL = /cake|anniversary|birthday|honeymoon|request|special/i;

export type PreferenceAnswerKind = "ARRANGED" | "AT_ARRIVAL";

/** What the note asks, in a few words — null when it asks nothing to arrange. */
export function preferenceAsks(note: string | null | undefined): { label: string } | null {
  const n = note?.trim() ?? "";
  if (!n) return null;
  const late = LATE.test(n);
  const special = SPECIAL.test(n);
  if (late && !special) return { label: "Late arrival" };
  if (late || special) return { label: "The guest's request" };
  return null;
}

type Answer = { answer: PreferenceAnswerKind | "DONE"; how: string | null; byName: string | null; by: string; at: string; note: string };

export type PreferenceStanding = {
  asks: boolean;
  label: string | null;
  note: string | null;
  /** The answer given before Reserve, for the note as it is now. */
  reserve: Answer | null;
  /** How it was done at Arrival, when Reserve's answer was "at Arrival". */
  arrival: Answer | null;
  /** Reserve waits for an answer. */
  reserveOpen: boolean;
  /** The move to Check-in waits: it was to be done at Arrival and is not said done yet. */
  arrivalOpen: boolean;
};

function readAnswer(ev: { payload: unknown; actorId: string; timestamp: Date }): Answer | null {
  const p = (ev.payload as Record<string, unknown> | null) ?? {};
  const answer = p.answer === "ARRANGED" || p.answer === "AT_ARRIVAL" || p.answer === "DONE" ? p.answer : null;
  if (!answer) return null;
  return {
    answer,
    how: typeof p.how === "string" && p.how.trim() ? p.how : null,
    byName: typeof p.byName === "string" ? p.byName : null,
    by: ev.actorId,
    at: ev.timestamp.toISOString(),
    note: typeof p.note === "string" ? p.note : "",
  };
}

export async function readPreferenceStanding(prisma: PrismaClient, entryId: string): Promise<PreferenceStanding> {
  const entry = await prisma.entry.findUnique({ where: { id: entryId }, select: { id: true, inquiry: { select: { notes: true } } } });
  if (!entry) throw new NotFoundError("Entry");
  const note = entry.inquiry?.notes?.trim() || null;
  const asks = preferenceAsks(note);
  const events = await prisma.traceEvent.findMany({
    where: { entryId, eventType: "ENTRY.PREFERENCE_ANSWERED" },
    orderBy: { timestamp: "desc" },
    take: 20,
    select: { payload: true, actorId: true, timestamp: true },
  });
  let reserve: Answer | null = null;
  let arrival: Answer | null = null;
  for (const ev of events) {
    const at = (ev.payload as { at?: unknown } | null)?.at;
    const a = readAnswer(ev);
    if (!a) continue;
    if (at === "RESERVE" && !reserve) reserve = a;
    if (at === "ARRIVAL" && !arrival) arrival = a;
  }
  // An answer stands for the note it answered; a note changed since is asked about again.
  const reserveForNote = reserve && note && reserve.note === note ? reserve : null;
  // "At Arrival" carries whatever the note says now: it was answered before Reserve, and the
  // booking has moved on since. A "done" given before a later "at Arrival" does not count.
  const arrivalForAnswer = reserve?.answer === "AT_ARRIVAL" && arrival && arrival.at >= reserve.at ? arrival : null;
  return {
    asks: !!asks,
    label: asks?.label ?? null,
    note,
    reserve: reserveForNote,
    arrival: arrivalForAnswer,
    reserveOpen: !!asks && !reserveForNote,
    arrivalOpen: reserve?.answer === "AT_ARRIVAL" && !arrivalForAnswer,
  };
}

function quoted(note: string | null): string {
  const n = note ?? "";
  return `“${n.length > 90 ? `${n.slice(0, 90)}…` : n}”`;
}

const BEFORE_ARRIVAL: Stage[] = ["S1", "S2", "S3", "S4"];
const AT_ARRIVAL: Stage[] = ["S4", "S5", "S6"];

export async function answerPreference(
  prisma: PrismaClient,
  actor: { actorId: string; level?: ActorLevel | string | null; displayName?: string | null },
  entryId: string,
  input: { at: "RESERVE" | "ARRIVAL"; answer?: PreferenceAnswerKind; how?: string | null },
) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: { id: true, status: true, currentStage: true, inquiryId: true, inquiry: { select: { notes: true } } },
  });
  if (!entry) throw new NotFoundError("Entry");
  enforceEntryNotSealedForWorkingAction({ status: entry.status });
  const note = entry.inquiry?.notes?.trim() || null;
  if (!preferenceAsks(note)) throw new ValidationError("The guest's note asks nothing to arrange");
  const how = input.how?.trim() || null;
  if (how && how.length > 300) throw new ValidationError("Keep how it was arranged under 300 characters");

  let answer: PreferenceAnswerKind | "DONE";
  if (input.at === "RESERVE") {
    if (!BEFORE_ARRIVAL.includes(entry.currentStage)) {
      throw new ValidationError(`The guest's request is answered before Reserve — this booking is at ${stepWord(entry.currentStage)}`);
    }
    if (input.answer !== "ARRANGED" && input.answer !== "AT_ARRIVAL") throw new ValidationError("Say whether it is arranged, or to be done at Arrival");
    if (input.answer === "ARRANGED" && !how) throw new ValidationError("Say how it was arranged");
    answer = input.answer;
  } else {
    if (!AT_ARRIVAL.includes(entry.currentStage)) {
      throw new ValidationError(`The guest's request is done at Arrival — this booking is at ${stepWord(entry.currentStage)}`);
    }
    const standing = await readPreferenceStanding(prisma, entryId);
    if (!standing.arrivalOpen && standing.reserve?.answer !== "AT_ARRIVAL") throw new ValidationError("Nothing about the guest's request was left for Arrival");
    if (!how) throw new ValidationError("Say how it was done");
    answer = "DONE";
  }

  const staff = await prisma.staffUser.findUnique({ where: { id: actor.actorId }, select: { fullName: true } }).catch(() => null);
  await auditService.emit(prisma as any, { actorId: actor.actorId, actorLevel: (actor.level as ActorLevel) ?? undefined }, {
    eventType: "ENTRY.PREFERENCE_ANSWERED",
    entityType: "Entry",
    entityId: entryId,
    operation: "UPDATE",
    timestamp: new Date(),
    inquiryId: entry.inquiryId,
    entryId,
    stageContext: entry.currentStage,
    payload: { at: input.at, answer, how, note, byName: staff?.fullName ?? actor.displayName ?? null },
  });
  return readPreferenceStanding(prisma, entryId);
}

/** Reserve the booking waits for the guest's note to be answered. */
export async function enforcePreferenceAnsweredForReserve(prisma: PrismaClient, entryId: string) {
  const s = await readPreferenceStanding(prisma, entryId);
  if (!s.reserveOpen) return;
  throw new PolicyGateBlockedError(
    "PREFERENCE_NOT_ANSWERED",
    `The guest asked: ${quoted(s.note)} — say it is arranged, or that it is done at Arrival, then reserve`,
  );
}

/**
 * The move to Check-in waits for a request left for Arrival to be said done. Only at Arrival: a
 * booking at another step hears the step's own refusal first.
 */
export async function enforcePreferenceDoneForCheckIn(prisma: PrismaClient, entryId: string) {
  const at = await prisma.entry.findUnique({ where: { id: entryId }, select: { currentStage: true } });
  if (at?.currentStage !== "S5") return;
  const s = await readPreferenceStanding(prisma, entryId);
  if (!s.arrivalOpen) return;
  throw new PolicyGateBlockedError(
    "PREFERENCE_NOT_DONE",
    `The guest's request was left for Arrival: ${quoted(s.note)} — say how it was done, then move to Check-in`,
  );
}
