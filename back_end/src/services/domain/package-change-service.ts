import { FolioLineType, Prisma, Stage, type PrismaClient } from "@prisma/client";
import { AppError, NotFoundError, OptimisticLockError, ValidationError } from "../../lib/errors.js";
import { enforceMayApprove, mayApprove, readApprovalRoles, type ApprovalAct } from "../../lib/approval-roles.js";
import { listPackagesForParty, resolveRatePackageForBooking } from "../../lib/rate-package-resolution.js";
import { resolveCompositionBasis } from "../../lib/party-seating.js";
import { resolveOperativeQuotation } from "../../lib/operative-quotation.js";
import { dayWord, stepWord } from "../../lib/plain-words.js";
import { hotelCalendarYmd, hotelTodayUtc } from "../../lib/stay-dates.js";
import { round2, toDecimal, ZERO } from "../../lib/money.js";
import { netMoneyOnFolio, raiseRefundRequestTx, waitingRefundTotal } from "../../lib/refund-money.js";
import {
  NIGHT_AUDIT_MEAL_PLAN_DESCRIPTION_PREFIX,
  NIGHT_AUDIT_ROOM_CHARGE_DESCRIPTION_PREFIX,
  PACKAGE_CHANGE_CORRECTION_REASON_PREFIX,
} from "../../lib/folio-tax-lines.js";
import { hydrateRoomAssignmentComposition } from "../../lib/hydrate-room-assignment-composition.js";
import { enforceEntryNotSealedForWorkingAction } from "../../policies/01-availability/p01-entry-progression-stage-gates.js";
import type { RoomCompositionServiceInput } from "./s2-quotation-service.js";

/**
 * CHANGE THE PACKAGE (2026-12-09, operator: "if the user made a mistake while choosing an agent's package
 * and later realises, there is no option to change package"; "sometimes both the user and guest might
 * forget to look at the quotes or packages, and might only notice after check in … we need proper money
 * trailing and updating with the correct packages").
 *
 * The booking moves from one of its agency's (or company's) packages to another of the same party's.
 * A wrong agency is not this: that is changed at Inquiry only (operator, 2026-12-09: "a fatal flaw").
 * The operator's rulings:
 *   - a rate typed by hand keeps its price; a rate that only copied the old package (a room move or a
 *     date move "keeping the price" writes the package's figure onto the room) follows the new one;
 *   - each room's meal plan stays as chosen, priced on the new package;
 *   - papers already made are replaced by their next version and wait for the desk to send or not;
 *   - the stays of a trip change together;
 *   - who may do it is Admin › Rules › Who approves: PACKAGE_CHANGE (Negotiation once the quotation went
 *     out, Set up to Check-in), PACKAGE_CHANGE_IN_HOUSE (Stay);
 *   - money the guest paid above the new total, before Check-in: given back (a refund waiting for the
 *     FOM, like a renegotiation's) or kept on the bill, as the desk chooses. In house it stays on the bill
 *     and goes back at check-out, as any money paid over does: a refund cannot wait while the guest is
 *     in (`lib/refund-money.ts`).
 *
 * In house the change is for EVERY night, not from tonight: the stay is priced again on the new package
 * through the same governed walk every in-place change takes, every room record is frozen again, and each
 * night already charged is corrected by what the night audit would charge for it now less what it would
 * have charged before — so a correction the desk made to a night stays. Nothing posted is rewritten; each
 * correction is its own line with its service charge and GST and its History line. A room the guests left
 * mid-stay has no row of its own on the new quotation, so its nights are named, never guessed at.
 */

type Actor = { actorId: string; actorLevel: "L1" | "L2" | "L3" | "L4" };
type Row = RoomCompositionServiceInput;

const RATE_FIELDS = [
  { key: "negotiatedRoomRate", fig: "room", word: "room rate" },
  { key: "negotiatedExtraBedRate", fig: "extraBed", word: "extra bed" },
  { key: "negotiatedBreakfastRate", fig: "breakfast", word: "breakfast" },
  { key: "negotiatedLunchRate", fig: "lunch", word: "lunch" },
  { key: "negotiatedDinnerRate", fig: "dinner", word: "dinner" },
] as const;

export type PackageFigures = {
  room: number;
  extraBed: number | null;
  breakfast: number | null;
  lunch: number | null;
  dinner: number | null;
  cp: number | null;
  mapLunch: number | null;
  mapDinner: number | null;
  ap: number | null;
};

type StayWay =
  /** Inquiry: only the package list changes — nothing is priced yet. */
  | "INQUIRY"
  /** Negotiation with no quotation: the table prices on the new package when it is saved. */
  | "NO_QUOTE"
  /** Negotiation: the quotation is made again as its next version. */
  | "REQUOTE"
  /** Set up to Stay: the governed walk prices the stay again and comes back to this step. */
  | "WALK"
  /** Ended, or after the stay: its papers and bill stay as they are. */
  | "LEFT";

type StayPlan = {
  entryId: string;
  stage: Stage;
  step: string;
  status: string;
  way: StayWay;
  /** Why this stay cannot change now — the whole change waits. */
  refusal: string | null;
  /** The act this stay needs from Who approves, if any. */
  act: ApprovalAct | null;
  rows: Row[] | null;
  /** The booking's rows moved onto the new package (only once `to` is known). */
  moved: Row[] | null;
  quotationId: string | null;
  anchorRoomId: string | null;
  typedKept: Array<{ roomNumber: string; what: string; amount: number }>;
  followed: Array<{ roomNumber: string; what: string; amount: number }>;
  roomsMoved: number;
  /** The rooms that were on the old package. */
  movingRoomIds: string[];
  folioId: string | null;
  version: number;
};

const money = (v: Prisma.Decimal | number | string | null | undefined) =>
  `Nu ${Number(round2(toDecimal(v ?? 0)).toString()).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const same = (a: unknown, b: unknown) => a != null && b != null && Number(toDecimal(a as number).toFixed(2)) === Number(toDecimal(b as number).toFixed(2));

async function packageFigures(prisma: PrismaClient, ratePackageId: string, roomTypeId: string): Promise<PackageFigures | null> {
  const r = await resolveRatePackageForBooking(prisma, { ratePackageId, roomTypeId });
  if (!r || r.ratePackageId !== ratePackageId) return null;
  return {
    room: r.roomRate,
    extraBed: r.addOns.extraBed,
    breakfast: r.addOns.breakfast,
    lunch: r.addOns.lunch,
    dinner: r.addOns.dinner,
    cp: r.mealPlanRates.cp,
    mapLunch: r.mealPlanRates.mapLunch,
    mapDinner: r.mealPlanRates.mapDinner,
    ap: r.mealPlanRates.ap,
  };
}

const ENDED = new Set(["CANCELLED", "EXPIRED", "CLOSED"]);

/** Everything the preview and the change read: the party, the packages, each stay of the trip and what happens to it. */
async function planChange(prisma: PrismaClient, entryId: string, fromId: string | null, toId: string | null) {
  const opened = await prisma.entry.findUnique({ where: { id: entryId }, select: { id: true, inquiryId: true } });
  if (!opened) throw new NotFoundError("Entry");
  if (!opened.inquiryId) throw new ValidationError("This booking has no inquiry behind it — its package cannot be changed here");
  const inquiry = await prisma.inquiry.findUnique({
    where: { id: opened.inquiryId },
    select: {
      id: true,
      ratePackageId: true,
      ratePackageIds: true,
      travelAgentId: true,
      corporateAccountId: true,
      travelAgent: { select: { displayName: true } },
      corporateAccount: { select: { displayName: true } },
    },
  });
  if (!inquiry) throw new NotFoundError("Inquiry");
  const party = inquiry.travelAgentId
    ? { kind: "AGENCY" as const, name: inquiry.travelAgent?.displayName ?? "the agency" }
    : inquiry.corporateAccountId
      ? { kind: "COMPANY" as const, name: inquiry.corporateAccount?.displayName ?? "the company" }
      : null;
  const chosen = inquiry.ratePackageIds?.length ? [...inquiry.ratePackageIds] : inquiry.ratePackageId ? [inquiry.ratePackageId] : [];

  const staysRaw = await prisma.entry.findMany({
    where: { inquiryId: inquiry.id },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      status: true,
      currentStage: true,
      version: true,
      ratePackageByRoomType: true,
      segments: { orderBy: { segmentNumber: "desc" }, select: { id: true } },
      quotations: {
        orderBy: { createdAt: "desc" },
        select: { id: true, segmentId: true, state: true, versionNumber: true, createdAt: true, commercialTerms: true, sentAt: true },
      },
      reservation: { select: { frozenCommercialTerms: true } },
      reservations: { select: { confirmedAt: true, frozenCommercialTerms: true } },
      roomAssignments: { select: { roomId: true, startDate: true, endDate: true } },
      folio: { select: { id: true } },
    },
  });

  // Room numbers and types of every room a stay's rows name.
  const roomIds = new Set<string>();
  const basisOf = new Map<string, ReturnType<typeof resolveCompositionBasis<Row>>>();
  for (const s of staysRaw) {
    const basis = resolveCompositionBasis<Row>(s);
    basisOf.set(s.id, basis);
    for (const r of basis.compositions ?? []) roomIds.add(r.roomId);
  }
  const rooms = await prisma.room.findMany({
    where: { id: { in: [...roomIds] } },
    select: { id: true, roomNumber: true, roomTypeId: true, roomType: { select: { name: true } } },
  });
  const roomById = new Map(rooms.map((r) => [r.id, r]));

  // The package that prices each row today: its own, else its type's on the stay, else the booking's.
  const effective = async (row: Row, map: unknown): Promise<string | null> => {
    if (row.ratePackageId && chosen.includes(String(row.ratePackageId))) return String(row.ratePackageId);
    const typeId = roomById.get(row.roomId)?.roomTypeId;
    if (!typeId) return null;
    const r = await resolveRatePackageForBooking(prisma, {
      ratePackageId: inquiry.ratePackageId,
      ratePackageIds: chosen,
      ratePackageByRoomType: map,
      travelAgentId: inquiry.travelAgentId,
      corporateAccountId: inquiry.corporateAccountId,
      roomTypeId: typeId,
    });
    return r?.ratePackageId ?? null;
  };

  // The packages pricing the booking now, with the room types on each.
  const current = new Map<string, Set<string>>();
  for (const id of chosen) current.set(id, new Set());
  const effectiveByStayRow = new Map<string, Array<string | null>>();
  for (const s of staysRaw) {
    if (ENDED.has(s.status)) continue;
    const rows = basisOf.get(s.id)?.compositions ?? [];
    const list: Array<string | null> = [];
    for (const row of rows) {
      const pkg = await effective(row, s.ratePackageByRoomType);
      list.push(pkg);
      if (!pkg) continue;
      const set = current.get(pkg) ?? new Set<string>();
      const typeName = roomById.get(row.roomId)?.roomType?.name;
      if (typeName) set.add(typeName);
      current.set(pkg, set);
    }
    effectiveByStayRow.set(s.id, list);
  }
  const pkgRows = await prisma.ratePackage.findMany({ where: { id: { in: [...current.keys(), ...(toId ? [toId] : [])] } }, select: { id: true, name: true } });
  const pkgName = new Map(pkgRows.map((p) => [p.id, p.name]));
  const choices = party
    ? (await listPackagesForParty(prisma, { travelAgentId: inquiry.travelAgentId, corporateAccountId: inquiry.corporateAccountId })).map((p) => ({
        id: p.id,
        name: p.name,
        isDefault: p.isDefault,
      }))
    : [];

  // The two packages' figures for each room type the moving rows use, for the typed-or-copied test.
  const figCache = new Map<string, PackageFigures | null>();
  const figuresOf = async (pkgId: string, typeId: string) => {
    const k = `${pkgId}|${typeId}`;
    if (!figCache.has(k)) figCache.set(k, await packageFigures(prisma, pkgId, typeId));
    return figCache.get(k) ?? null;
  };

  const today = hotelCalendarYmd();
  const stays: StayPlan[] = [];
  for (const s of staysRaw) {
    const stage = s.currentStage;
    const basis = basisOf.get(s.id)!;
    const rows = basis.compositions ? basis.compositions.map((r) => ({ ...r })) : null;
    const plan: StayPlan = {
      entryId: s.id,
      stage,
      step: stepWord(stage),
      status: s.status,
      way: "LEFT",
      refusal: null,
      act: null,
      rows,
      moved: null,
      quotationId: null,
      anchorRoomId: null,
      typedKept: [],
      followed: [],
      roomsMoved: 0,
      movingRoomIds: [],
      folioId: s.folio?.id ?? null,
      version: s.version,
    };
    stays.push(plan);
    if (ENDED.has(s.status) || stage === Stage.S9) continue;
    if (s.status === "PARKED") {
      plan.refusal = `${s.id} is parked — resume it first, then change the package`;
      continue;
    }
    if (stage === Stage.S8) {
      plan.refusal = `${s.id} is at Check-out — take it back to Stay first, then change the package`;
      continue;
    }
    if (stage === Stage.S1) {
      plan.way = "INQUIRY";
      continue;
    }
    if (stage === Stage.S2) {
      const segmentId = s.segments[0]?.id ?? null;
      const operative = segmentId ? resolveOperativeQuotation(s.quotations as never, segmentId) : null;
      const q = operative as (typeof s.quotations)[number] | null;
      if (!q || !["DRAFT", "SENT", "ACCEPTED"].includes(String(q.state))) {
        plan.way = "NO_QUOTE";
        continue;
      }
      if (q.state === "ACCEPTED") {
        plan.refusal = `The guest accepted ${s.id}'s quotation, so it can't be replaced — move it on to Set up, then change the package there`;
        continue;
      }
      plan.way = "REQUOTE";
      plan.quotationId = q.id;
      // Once the quotation has gone out, changing its price is the FOM's (as any change after a send).
      if (q.state === "SENT" || q.sentAt) plan.act = "PACKAGE_CHANGE";
    } else {
      plan.way = "WALK";
      plan.act = stage === Stage.S7 ? "PACKAGE_CHANGE_IN_HOUSE" : "PACKAGE_CHANGE";
    }
    if (!rows || rows.length === 0) {
      plan.refusal = `${s.id} is priced without a room table, so its package can't be changed here — change its rates with Change configuration`;
      continue;
    }
    // The walk's anchor: a room the stay still holds (in house, the one held longest).
    const rowIds = new Set(rows.map((r) => r.roomId));
    const held = s.roomAssignments
      .filter((a) => rowIds.has(a.roomId))
      .sort((a, b) => (b.endDate?.getTime() ?? Infinity) - (a.endDate?.getTime() ?? Infinity));
    plan.anchorRoomId =
      stage === Stage.S7
        ? (held.find((a) => !a.endDate || a.endDate.toISOString().slice(0, 10) >= today)?.roomId ?? held[0]?.roomId ?? rows[0].roomId)
        : rows[0].roomId;

    if (!fromId || !toId) continue;
    const eff = effectiveByStayRow.get(s.id) ?? [];
    const moved: Row[] = [];
    for (let i = 0; i < rows.length; i++) {
      const row = { ...rows[i] };
      if (eff[i] !== fromId) {
        moved.push(row);
        continue;
      }
      plan.roomsMoved += 1;
      plan.movingRoomIds.push(row.roomId);
      if (row.ratePackageId === fromId) row.ratePackageId = toId;
      const room = roomById.get(row.roomId);
      const typeId = room?.roomTypeId ?? null;
      const old = typeId ? await figuresOf(fromId, typeId) : null;
      const roomNumber = room?.roomNumber ?? row.roomId.slice(0, 6);
      for (const f of RATE_FIELDS) {
        const v = (row as Record<string, unknown>)[f.key];
        if (v == null) continue;
        const pkgFig = old ? (old[f.fig] ?? 0) : null;
        // A rate equal to the old package's own figure only copied the package: it follows the new one.
        if (pkgFig != null && same(v, pkgFig)) {
          (row as Record<string, unknown>)[f.key] = null;
          plan.followed.push({ roomNumber, what: f.word, amount: Number(v) });
        } else {
          plan.typedKept.push({ roomNumber, what: f.word, amount: Number(v) });
        }
      }
      moved.push(row);
    }
    plan.moved = moved;
  }

  return { inquiry, party, chosen, current, pkgName, choices, stays, roomById, figuresOf };
}

/** The act the whole change needs: the strictest any stay needs. */
function actFor(stays: StayPlan[]): ApprovalAct | null {
  if (stays.some((s) => s.act === "PACKAGE_CHANGE_IN_HOUSE")) return "PACKAGE_CHANGE_IN_HOUSE";
  if (stays.some((s) => s.act === "PACKAGE_CHANGE")) return "PACKAGE_CHANGE";
  return null;
}

const WAY_WORDS: Record<StayWay, string> = {
  INQUIRY: "Only its packages change — nothing is priced yet",
  NO_QUOTE: "Priced on the new package when its table is saved",
  REQUOTE: "Its quotation is made again as the next version, for you to send or not",
  WALK: "Priced again on the new package; its papers are made again for you to send or not",
  LEFT: "Has ended — its papers and bill stay as they are",
};

/** GET /entries/:id/package-change — the packages, the stays and, once both packages are named, what changes. */
export async function previewPackageChange(
  prisma: PrismaClient,
  entryId: string,
  actorLevel: string,
  input: { fromPackageId?: string | null; toPackageId?: string | null },
) {
  const fromId = input.fromPackageId?.trim() || null;
  const toId = input.toPackageId?.trim() || null;
  const p = await planChange(prisma, entryId, fromId, toId && fromId ? toId : null);
  const act = actFor(p.stays);
  const roles = act ? await readApprovalRoles(prisma, act) : null;
  const refusal = !p.party
    ? "This booking has no agency or company, so it is priced from the hotel's own rates — there is no package to change"
    : p.stays.find((s) => s.refusal)?.refusal ?? null;

  let compare: unknown = null;
  if (p.party && fromId && toId && fromId !== toId) {
    // Each room type the moving rows use: the old package's figures beside the new one's.
    const types = new Map<string, { roomTypeId: string; name: string; rooms: number }>();
    for (const roomId of p.stays.flatMap((s) => s.movingRoomIds)) {
      const room = p.roomById.get(roomId);
      if (!room?.roomTypeId) continue;
      const t = types.get(room.roomTypeId) ?? { roomTypeId: room.roomTypeId, name: room.roomType?.name ?? "Room", rooms: 0 };
      t.rooms += 1;
      types.set(room.roomTypeId, t);
    }
    const typeRows = [];
    for (const t of types.values()) {
      typeRows.push({ ...t, from: await p.figuresOf(fromId, t.roomTypeId), to: await p.figuresOf(toId, t.roomTypeId) });
    }
    // Money: before Check-in, what the guest has paid; in house, the nights already charged.
    const stays = [];
    for (const s of p.stays) {
      if (s.way !== "WALK" || !s.folioId) continue;
      if (s.stage === Stage.S7) {
        const nights = await prisma.folioLine.findMany({
          where: {
            folioId: s.folioId,
            lineType: FolioLineType.ROOM_CHARGE,
            description: { startsWith: NIGHT_AUDIT_ROOM_CHARGE_DESCRIPTION_PREFIX },
          },
          select: { chargeDate: true },
          distinct: ["chargeDate"],
        });
        stays.push({ entryId: s.entryId, inHouse: true, nightsCharged: nights.length, paid: null });
      } else {
        const paid = (await netMoneyOnFolio(prisma, s.folioId)).sub(await waitingRefundTotal(prisma, s.folioId));
        stays.push({ entryId: s.entryId, inHouse: false, nightsCharged: 0, paid: Number(round2(paid).toString()) });
      }
    }
    compare = {
      types: typeRows,
      typedKept: p.stays.flatMap((s) => s.typedKept.map((k) => ({ entryId: s.entryId, ...k }))),
      followed: p.stays.flatMap((s) => s.followed.map((k) => ({ entryId: s.entryId, ...k }))),
      roomsMoved: p.stays.reduce((n, s) => n + s.roomsMoved, 0),
      stays,
    };
  }

  return {
    entryId,
    party: p.party,
    packages: {
      current: [...p.current.entries()].map(([id, types]) => ({ id, name: p.pkgName.get(id) ?? id, roomTypes: [...types] })),
      choices: p.choices,
    },
    stays: p.stays.map((s) => ({
      entryId: s.entryId,
      stage: s.stage,
      step: s.step,
      status: s.status,
      way: s.way,
      words: s.refusal ?? WAY_WORDS[s.way],
      refusal: s.refusal,
    })),
    act: act && roles ? { key: act, who: roles.words, what: roles.what } : null,
    mayApprove: act ? await mayApprove(prisma, act, actorLevel) : true,
    refusal,
    compare,
  };
}

/** Each night-audit line already on the bill up to today, and what the night audit would charge for it. */
async function nightPlans(prisma: PrismaClient, entryId: string, dates: string[]) {
  const { planNightForEntries } = await import("../application/s7-night-audit-service.js");
  const out = new Map<string, Map<string, number>>();
  for (const d of dates) {
    const r = await planNightForEntries(prisma, new Date(`${d}T00:00:00.000Z`), { id: entryId }, { includePosted: true });
    const posts = r.plan[0]?.perRoomPosts ?? [];
    out.set(d, new Map(posts.map((x) => [`${x.lineType}|${x.description}`, Number(round2(toDecimal(x.amount)).toString())])));
  }
  return out;
}

async function postedNightLines(prisma: PrismaClient, folioId: string) {
  const todayUtc = hotelTodayUtc();
  return prisma.folioLine.findMany({
    where: {
      folioId,
      chargeDate: { lte: todayUtc },
      lineType: { in: [FolioLineType.ROOM_CHARGE, FolioLineType.F_AND_B] },
      OR: [
        { description: { startsWith: NIGHT_AUDIT_ROOM_CHARGE_DESCRIPTION_PREFIX } },
        { description: { startsWith: NIGHT_AUDIT_MEAL_PLAN_DESCRIPTION_PREFIX } },
      ],
    },
    orderBy: [{ chargeDate: "asc" }, { id: "asc" }],
    select: { id: true, lineType: true, description: true, amount: true, chargeDate: true },
  });
}

/** In house: every room record frozen again from the new quotation, over its own nights. */
async function freezeEveryRecordAgain(prisma: PrismaClient, entryId: string) {
  const entry = await prisma.entry.findUnique({
    where: { id: entryId },
    select: {
      reservation: { select: { frozenCommercialTerms: true } },
      roomAssignments: { select: { id: true, roomId: true, startDate: true, endDate: true, room: { select: { roomNumber: true } } } },
    },
  });
  const terms = (entry?.reservation?.frozenCommercialTerms ?? null) as {
    roomCompositions?: Array<{ roomId?: string }>;
    compositionTotals?: { perRoom?: Array<{ roomId?: string; nights?: number }> };
  } | null;
  const onQuote = new Set((terms?.roomCompositions ?? []).map((r) => r.roomId).filter((x): x is string => !!x));
  const pricedNights = new Map((terms?.compositionTotals?.perRoom ?? []).map((r) => [r.roomId, r.nights ?? null]));
  const rows = entry?.roomAssignments ?? [];
  const leftOut: Array<{ roomNumber: string; from: string | null; to: string | null }> = [];
  let frozen = 0;
  for (const row of rows) {
    if (!onQuote.has(row.roomId)) {
      leftOut.push({ roomNumber: row.room.roomNumber, from: row.startDate?.toISOString().slice(0, 10) ?? null, to: row.endDate?.toISOString().slice(0, 10) ?? null });
      continue;
    }
    const rowNights = row.startDate && row.endDate ? Math.max(1, Math.round((row.endDate.getTime() - row.startDate.getTime()) / 86_400_000)) : null;
    const whole = rows.filter((r) => r.roomId === row.roomId).length === 1 && (rowNights == null || rowNights === pricedNights.get(row.roomId));
    const fields = await hydrateRoomAssignmentComposition(
      prisma,
      entryId,
      row.roomId,
      whole ? undefined : { nights: rowNights ?? undefined, startDate: row.startDate ?? undefined },
    );
    if (!fields) continue;
    await prisma.$transaction(async (tx) => {
      await tx.roomNightMealPlan.deleteMany({ where: { roomAssignmentId: row.id } });
      await tx.roomAssignment.update({ where: { id: row.id }, data: fields as Prisma.RoomAssignmentUpdateInput });
    });
    frozen += 1;
  }
  return { frozen, leftOut };
}

export type PackageChangeStayResult = {
  entryId: string;
  step: string;
  way: StayWay;
  done: boolean;
  /** Where a walk stopped, or what refused, in the desk's words. */
  stopped: string | null;
  priorTotal: number | null;
  newTotal: number | null;
  quotation: { from: string | null; to: string | null } | null;
  heldPapers: Array<{ kind: string; documentId: string }>;
  nights: Array<{ date: string; lineId: string; description: string; before: number; after: number; delta: number }>;
  nightsDelta: number;
  leftOut: Array<{ roomNumber: string; from: string | null; to: string | null }>;
  money: { paid: number; newTotal: number; over: number; choice: "REFUND" | "KEEP" | "AT_CHECKOUT"; refundRequestId: string | null } | null;
};

/** POST /entries/:id/package-change */
export async function changeBookingPackage(
  prisma: PrismaClient,
  actor: Actor,
  input: {
    entryId: string;
    fromPackageId: string;
    toPackageId: string;
    reason?: string | null;
    /** Money paid above the new total before Check-in: give it back, or keep it on the bill. */
    moneyOver?: "REFUND" | "KEEP" | null;
    expectedVersion?: number | null;
  },
) {
  const fromId = input.fromPackageId?.trim();
  const toId = input.toPackageId?.trim();
  if (!fromId || !toId) throw new ValidationError("Pick the package to change and the one to change it to");
  if (fromId === toId) throw new ValidationError("That is the package the booking is on — pick another");
  const why = input.reason?.trim() || null;

  const p = await planChange(prisma, input.entryId, fromId, toId);
  if (!p.party) throw new ValidationError("This booking has no agency or company, so it is priced from the hotel's own rates — there is no package to change");
  if (!p.current.has(fromId)) throw new ValidationError("The booking is not on that package — open the booking again");
  const to = p.choices.find((c) => c.id === toId);
  if (!to) {
    throw new ValidationError(
      `That package is not one of ${p.party.name}'s current packages — pick one of theirs. A booking made for the wrong agency or company is changed at Inquiry only`,
    );
  }
  const fromName = p.pkgName.get(fromId) ?? fromId;
  const toName = to.name;
  const refused = p.stays.find((s) => s.refusal);
  if (refused) throw new ValidationError(refused.refusal!);
  const act = actFor(p.stays);
  if (act) await enforceMayApprove(prisma, act, actor.actorLevel);
  const opened = p.stays.find((s) => s.entryId === input.entryId)!;
  if (input.expectedVersion != null && opened.version !== input.expectedVersion) {
    throw new OptimisticLockError();
  }
  const working = p.stays.filter((s) => s.way !== "LEFT");
  for (const s of working) {
    const e = await prisma.entry.findUnique({ where: { id: s.entryId }, select: { status: true } });
    enforceEntryNotSealedForWorkingAction({ status: e!.status });
  }
  if (!working.some((s) => s.roomsMoved > 0 || s.way === "INQUIRY" || s.way === "NO_QUOTE")) {
    throw new ValidationError(`No room of this booking is on ${fromName} — nothing would change`);
  }

  // Nothing is written until every stay's walk has been checked.
  const { changeRoomToNewSegment } = await import("./room-change-service.js");
  const packageChange = { fromPackageId: fromId, toPackageId: toId, fromName, toName };
  for (const s of working) {
    if (s.way !== "WALK" || !s.moved || !s.anchorRoomId) continue;
    await changeRoomToNewSegment(prisma, actor, {
      entryId: s.entryId,
      fromRoomId: s.anchorRoomId,
      roomCompositions: s.moved,
      packageChange,
      reason: why ?? undefined,
      dryRun: true,
    });
  }

  // In house: what the night audit would charge each night already on the bill, before the change.
  const before = new Map<string, { lines: Awaited<ReturnType<typeof postedNightLines>>; plans: Map<string, Map<string, number>> }>();
  for (const s of working) {
    if (s.stage !== Stage.S7 || !s.folioId) continue;
    const lines = await postedNightLines(prisma, s.folioId);
    const dates = [...new Set(lines.map((l) => l.chargeDate.toISOString().slice(0, 10)))];
    before.set(s.entryId, { lines, plans: await nightPlans(prisma, s.entryId, dates) });
  }

  // The packages: the booking's list (the primary first) and each stay's types that were on the old one.
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const inq = await tx.inquiry.findUnique({ where: { id: p.inquiry.id }, select: { ratePackageId: true, ratePackageIds: true } });
    const list = inq?.ratePackageIds?.length ? [...inq.ratePackageIds] : inq?.ratePackageId ? [inq.ratePackageId] : [];
    const replaced = (list.length ? list : [fromId]).map((id) => (id === fromId ? toId : id));
    const primary = !inq?.ratePackageId || inq.ratePackageId === fromId ? toId : inq.ratePackageId;
    const ids = [primary, ...replaced.filter((id) => id !== primary)].filter((id, i, a) => a.indexOf(id) === i);
    await tx.inquiry.update({ where: { id: p.inquiry.id }, data: { ratePackageId: primary, ratePackageIds: ids } });
    for (const s of p.stays) {
      if (ENDED.has(s.status)) continue;
      const e = await tx.entry.findUnique({ where: { id: s.entryId }, select: { ratePackageByRoomType: true } });
      const map = e?.ratePackageByRoomType && typeof e.ratePackageByRoomType === "object" && !Array.isArray(e.ratePackageByRoomType)
        ? (e.ratePackageByRoomType as Record<string, unknown>)
        : null;
      if (!map || !Object.values(map).includes(fromId)) continue;
      const next = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v === fromId ? toId : v]));
      await tx.entry.update({ where: { id: s.entryId }, data: { ratePackageByRoomType: next as Prisma.InputJsonValue } });
    }
  });

  const results: PackageChangeStayResult[] = [];
  const { supersedeQuotationWithNewDraft } = await import("./s2-quotation-service.js");
  for (const s of p.stays) {
    const r: PackageChangeStayResult = {
      entryId: s.entryId,
      step: s.step,
      way: s.way,
      done: true,
      stopped: null,
      priorTotal: null,
      newTotal: null,
      quotation: null,
      heldPapers: [],
      nights: [],
      nightsDelta: 0,
      leftOut: [],
      money: null,
    };
    results.push(r);
    if (s.way === "LEFT") continue;
    try {
      if (s.way === "REQUOTE" && s.quotationId && s.moved) {
        const prior = await prisma.quotation.findUnique({ where: { id: s.quotationId }, select: { totalAmount: true } });
        const next = await supersedeQuotationWithNewDraft(prisma, s.quotationId, actor.actorId, {
          roomCompositions: s.moved,
          actorLevel: actor.actorLevel,
        });
        const nextId = (next as { id?: string } | null)?.id ?? null;
        const nextRow = nextId ? await prisma.quotation.findUnique({ where: { id: nextId }, select: { totalAmount: true } }) : null;
        r.quotation = { from: s.quotationId, to: nextId };
        r.priorTotal = prior?.totalAmount != null ? Number(prior.totalAmount) : null;
        r.newTotal = nextRow?.totalAmount != null ? Number(nextRow.totalAmount) : null;
      } else if (s.way === "WALK" && s.moved && s.anchorRoomId) {
        const out = await changeRoomToNewSegment(prisma, actor, {
          entryId: s.entryId,
          fromRoomId: s.anchorRoomId,
          roomCompositions: s.moved,
          packageChange,
          reason: why ?? undefined,
        });
        r.priorTotal = out.pricing.priorTotal;
        r.newTotal = out.pricing.newTotal;
        r.heldPapers = out.heldDocuments.map((h) => ({ kind: h.kind, documentId: h.documentId }));
        if (out.walk.blocked) {
          r.done = false;
          r.stopped = `stopped at ${stepWord(out.walk.reachedStage)}: ${out.walk.blocked.message}`;
        }
        if (s.stage === Stage.S7 && !out.walk.blocked && s.folioId) {
          // Every record frozen again, then each night already charged put right by the difference.
          const frozen = await freezeEveryRecordAgain(prisma, s.entryId);
          r.leftOut = frozen.leftOut;
          const b = before.get(s.entryId);
          if (b && b.lines.length) {
            const dates = [...new Set(b.lines.map((l) => l.chargeDate.toISOString().slice(0, 10)))];
            const after = await nightPlans(prisma, s.entryId, dates);
            const { correctCharge } = await import("./s7-folio-lines-service.js");
            const todayYmd = hotelCalendarYmd();
            const reason = `${PACKAGE_CHANGE_CORRECTION_REASON_PREFIX}${fromName} → ${toName}${why ? ` (${why})` : ""}`;
            let total = ZERO;
            for (const line of b.lines) {
              const date = line.chargeDate.toISOString().slice(0, 10);
              const key = `${line.lineType}|${line.description}`;
              const was = b.plans.get(date)?.get(key);
              const now2 = after.get(date)?.get(key);
              if (was == null || now2 == null) continue;
              const delta = round2(toDecimal(now2).sub(toDecimal(was)));
              if (delta.isZero()) continue;
              const corrections = await prisma.folioLine.findMany({
                where: { folioId: s.folioId, description: { startsWith: `Correction for ${line.id}:` } },
                select: { amount: true },
              });
              const net = round2(corrections.reduce((a, c) => a.add(toDecimal(c.amount)), toDecimal(line.amount)));
              // Never below zero: a night the desk had already taken down that far goes to zero.
              const target = net.add(delta).lt(0) ? ZERO : net.add(delta);
              const change = round2(target.sub(net));
              if (change.isZero()) continue;
              await correctCharge(
                prisma,
                s.folioId,
                actor.actorId,
                {
                  entryId: s.entryId,
                  originalFolioLineId: line.id,
                  reason,
                  ...(target.isZero() ? { correctToAmount: 0 } : { correctionAmount: Number(change.toString()) }),
                  correctionDate: todayYmd,
                },
                { actorLevel: actor.actorLevel, cause: "PACKAGE_CHANGED" },
              );
              total = total.add(change);
              r.nights.push({
                date,
                lineId: line.id,
                description: line.description,
                before: Number(net.toString()),
                after: Number(target.toString()),
                delta: Number(change.toString()),
              });
            }
            r.nightsDelta = Number(round2(total).toString());
          }
        }
        // Before Check-in: money paid above the new total, given back or kept, as the desk chose.
        if (s.stage !== Stage.S7 && !out.walk.blocked && s.folioId && r.newTotal != null) {
          const paid = (await netMoneyOnFolio(prisma, s.folioId)).sub(await waitingRefundTotal(prisma, s.folioId));
          const over = round2(paid.sub(toDecimal(r.newTotal)));
          if (over.gt(0)) {
            const choice = input.moneyOver === "REFUND" ? "REFUND" : "KEEP";
            let refundRequestId: string | null = null;
            if (choice === "REFUND") {
              const e = await prisma.entry.findUnique({ where: { id: s.entryId }, select: { inquiryId: true, currentStage: true } });
              const row = await prisma.$transaction((tx) =>
                raiseRefundRequestTx(tx, {
                  entryId: s.entryId,
                  folioId: s.folioId!,
                  inquiryId: e?.inquiryId ?? null,
                  amount: over,
                  // A package change is a price renegotiated; the note names it (the table's own rule allows
                  // only RENEGOTIATED and LAPSED).
                  cause: "RENEGOTIATED",
                  stage: e?.currentStage ?? null,
                  note: `The package changed from ${fromName} to ${toName}: ${money(paid)} paid against a new total of ${money(r.newTotal)}`,
                  actor,
                  now: new Date(),
                }),
              );
              refundRequestId = row.id;
            }
            r.money = { paid: Number(round2(paid).toString()), newTotal: r.newTotal, over: Number(over.toString()), choice, refundRequestId };
          }
        }
      }
    } catch (e) {
      r.done = false;
      // A refusal is already in the desk's words; anything else is logged and said plainly.
      const known = e instanceof AppError;
      if (!known) console.error(`[package-change] ${s.entryId}:`, e);
      r.stopped = known
        ? (e as Error).message
        : "The package changed, but the rest of this stay's change could not be finished — tell an administrator";
    }

    const e = await prisma.entry.findUnique({ where: { id: s.entryId }, select: { inquiryId: true, currentStage: true } });
    await prisma.traceEvent.create({
      data: {
        eventType: "ENTRY.PACKAGE_CHANGED",
        actorId: actor.actorId,
        actorLevel: actor.actorLevel,
        entityType: "Entry",
        entityId: s.entryId,
        operation: "UPDATE",
        timestamp: new Date(),
        stageContext: e?.currentStage ?? s.stage,
        inquiryId: e?.inquiryId ?? null,
        entryId: s.entryId,
        payload: {
          from: { id: fromId, name: fromName },
          to: { id: toId, name: toName },
          reason: why,
          step: s.stage,
          way: s.way,
          act,
          trip: p.stays.length > 1 ? p.stays.map((x) => x.entryId) : null,
          roomsMoved: s.roomsMoved,
          typedKept: s.typedKept,
          followed: s.followed,
          pricing: { priorTotal: r.priorTotal, newTotal: r.newTotal },
          quotation: r.quotation,
          heldPapers: r.heldPapers,
          nights: r.nights,
          nightsDelta: r.nightsDelta,
          leftOut: r.leftOut,
          money: r.money,
          done: r.done,
          stopped: r.stopped,
        } as unknown as Prisma.InputJsonValue,
        createdBy: actor.actorId,
      },
    });
  }

  return { entryId: input.entryId, from: { id: fromId, name: fromName }, to: { id: toId, name: toName }, stays: results, at: now.toISOString() };
}

/** "28 Nov–3 Dec" for a room left out. */
export function leftOutWords(l: { roomNumber: string; from: string | null; to: string | null }) {
  return `Room ${l.roomNumber}${l.from ? `, ${dayWord(l.from)}${l.to ? ` to ${dayWord(l.to)}` : ""}` : ""}`;
}
