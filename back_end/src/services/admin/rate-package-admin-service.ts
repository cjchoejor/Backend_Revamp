/**
 * RatePackageService — admin CRUD for negotiated rate packages.
 *
 * Replaces RateCardService. Rates used to hang off the party one-to-one, so a second negotiated
 * rate meant a second travel-agent row; packages let one agency carry "Off season", "Season" and
 * "Premium" side by side.
 *
 * Append-only versioned, same contract the rate cards had: editing closes the current row with
 * `effectiveTo` and inserts a new one, so a quotation issued last month can still be re-derived
 * from the package that was active then. Room-type overrides are carried forward automatically —
 * an admin adjusting a room rate should not silently lose the per-type exceptions.
 */
import { EntryStatus, Prisma, RatePackageScope, type PrismaClient } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { writeAdminAuditEvent } from "../../lib/admin/write-admin-audit.js";
import { planRatesFromMeals, plansAgainstMeals } from "../../lib/room-composition.js";
import { resolveChargeRates } from "../infrastructure/compute-stay-charges.js";

type DecimalInput = number | string;

export type RatePackageInput = {
  name: string;
  /** The live version being edited (2026-11-24); its name may change on this save. */
  packageId?: string | null;
  roomBaseRate: DecimalInput;
  extraBedRate?: DecimalInput | null;
  cnbPercent?: number | null;
  breakfastRate?: DecimalInput | null;
  lunchRate?: DecimalInput | null;
  dinnerRate?: DecimalInput | null;
  cpRate?: DecimalInput | null;
  mapLunchRate?: DecimalInput | null;
  mapDinnerRate?: DecimalInput | null;
  apRate?: DecimalInput | null;
  currency?: string;
  rateIsTaxInclusive?: boolean;
  isDefault?: boolean;
  notes?: string | null;
  // === Events and catering (2026-12-10). Absent (undefined) keeps the prior version's value. ===
  /** What the party pays for a hall: null = the hotel's own rate, 0 = free, else the agreed rate. */
  hallFullDayRate?: DecimalInput | null;
  hallHalfDayRate?: DecimalInput | null;
  hallHourlyRate?: DecimalInput | null;
  /** How the party's event papers print a price (PAPER_SHOWS). */
  paperShows?: string | null;
  /** The period the price list was agreed for, YYYY-MM-DD. */
  listValidFrom?: string | null;
  listValidTo?: string | null;
};

/** How a party's event papers print a price: the rate only; with service charge; with SC and GST. */
export const PAPER_SHOWS = ["RATE", "WITH_SC", "WITH_SC_GST"] as const;

const HALL_FIELDS = ["hallFullDayRate", "hallHalfDayRate", "hallHourlyRate"] as const;

function ymdDate(v: string | null | undefined, what: string): Date | null {
  if (v == null || v === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new ValidationError(`${what} is not a date`);
  return new Date(`${v}T00:00:00.000Z`);
}

/** Exactly one of these, or neither for the house COMMON package. */
export type PackageOwner = { travelAgentId?: string | null; corporateAccountId?: string | null };

const RATE_FIELDS = [
  "roomBaseRate", "extraBedRate", "breakfastRate", "lunchRate", "dinnerRate",
  "cpRate", "mapLunchRate", "mapDinnerRate", "apRate",
] as const;

function dec(v: DecimalInput | null | undefined): Prisma.Decimal | null {
  if (v == null || v === "") return null;
  const d = new Prisma.Decimal(v);
  if (d.isNegative()) throw new ValidationError("Rates cannot be negative");
  return d;
}

/** Derive the scope from which owner is set, and reject an ambiguous pair up front. */
export function scopeOf(owner: PackageOwner): RatePackageScope {
  const ta = !!owner.travelAgentId;
  const ca = !!owner.corporateAccountId;
  if (ta && ca) throw new ValidationError("A package belongs to a travel agent or a company, not both");
  if (ta) return RatePackageScope.TRAVEL_AGENT;
  if (ca) return RatePackageScope.CORPORATE;
  return RatePackageScope.COMMON;
}

function ownerWhere(owner: PackageOwner) {
  const scope = scopeOf(owner);
  if (scope === RatePackageScope.TRAVEL_AGENT) return { travelAgentId: owner.travelAgentId! };
  if (scope === RatePackageScope.CORPORATE) return { corporateAccountId: owner.corporateAccountId! };
  return { scope: RatePackageScope.COMMON };
}

/** Currently-active packages for a party (or the house COMMON one), default first. */
export async function listPackages(prisma: PrismaClient, owner: PackageOwner) {
  const now = new Date();
  const rows = await prisma.ratePackage.findMany({
    where: {
      ...ownerWhere(owner),
      effectiveFrom: { lte: now },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
    },
    orderBy: [{ isDefault: "desc" }, { name: "asc" }],
    include: {
      overrides: { include: { roomType: { select: { code: true, name: true } } } },
      cateringItems: { where: { isActive: true }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
    },
  });
  return rows.map((p) => ({ ...p, planCheck: plansAgainstMeals(p) }));
}

/** Every version ever, newest first — the audit view. */
export async function listPackageHistory(prisma: PrismaClient, owner: PackageOwner) {
  return prisma.ratePackage.findMany({
    where: ownerWhere(owner),
    orderBy: [{ name: "asc" }, { effectiveFrom: "desc" }],
    include: { overrides: true, cateringItems: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] } },
  });
}

/**
 * Create a package, or a new VERSION of an existing one when the name already exists for this
 * owner. Superseding closes the prior row rather than editing it, so historical quotes stay
 * re-derivable, and carries its room-type overrides forward.
 *
 * Renaming (2026-11-24, operator: "make the name of the package in admin console editable"): with
 * `packageId` the save is a new version of THAT package whatever it is now called — the new name is
 * used from this version on, earlier versions and the quotations made on them keep theirs. A name
 * another live package of this owner already has is refused. The old version names its successor
 * (`supersededById`), which is how a renamed package still reads as one.
 */
export async function savePackage(
  prisma: PrismaClient,
  owner: PackageOwner,
  input: RatePackageInput,
  actorId: string,
) {
  const name = input.name?.trim();
  if (!name) throw new ValidationError("Give the package a name");
  const scope = scopeOf(owner);

  if (scope === RatePackageScope.TRAVEL_AGENT) {
    const exists = await prisma.travelAgent.findUnique({ where: { id: owner.travelAgentId! }, select: { id: true } });
    if (!exists) throw new NotFoundError("TravelAgent");
  } else if (scope === RatePackageScope.CORPORATE) {
    const exists = await prisma.corporateAccount.findUnique({ where: { id: owner.corporateAccountId! }, select: { id: true } });
    if (!exists) throw new NotFoundError("CorporateAccount");
  }

  const rates = Object.fromEntries(RATE_FIELDS.map((f) => [f, dec(input[f])])) as Record<
    (typeof RATE_FIELDS)[number],
    Prisma.Decimal | null
  >;
  if (rates.roomBaseRate == null) throw new ValidationError("Type the room rate");
  if (input.paperShows != null && !(PAPER_SHOWS as readonly string[]).includes(input.paperShows)) {
    throw new ValidationError("Say how their papers show a price: the rate, with service charge, or with service charge and GST");
  }
  const validFrom = input.listValidFrom === undefined ? undefined : ymdDate(input.listValidFrom, "Valid from");
  const validTo = input.listValidTo === undefined ? undefined : ymdDate(input.listValidTo, "Valid to");
  if (validFrom && validTo && validTo < validFrom) throw new ValidationError("The price list's end date is before its start date");

  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const prior = input.packageId
      ? await tx.ratePackage.findFirst({ where: { ...ownerWhere(owner), id: input.packageId }, include: { overrides: true, cateringItems: { where: { isActive: true } } } })
      : await tx.ratePackage.findFirst({
          where: { ...ownerWhere(owner), name, effectiveTo: null },
          include: { overrides: true, cateringItems: { where: { isActive: true } } },
          orderBy: { effectiveFrom: "desc" },
        });
    if (input.packageId && !prior) throw new NotFoundError("RatePackage");
    if (input.packageId && prior?.effectiveTo) {
      throw new ValidationError(`"${prior.name}" was saved again or retired after this page was opened — open it again`);
    }
    const renamedFrom = prior && prior.name !== name ? prior.name : null;
    if (renamedFrom) {
      const taken = await tx.ratePackage.findFirst({
        where: { ...ownerWhere(owner), effectiveTo: null, id: { not: prior!.id }, name: { equals: name, mode: "insensitive" } },
        select: { name: true },
      });
      if (taken) throw new ValidationError(`There is already a package named "${taken.name}" here — pick another name`);
    }
    if (prior) await tx.ratePackage.update({ where: { id: prior.id }, data: { effectiveTo: now } });

    const created = await tx.ratePackage.create({
      data: {
        scope,
        travelAgentId: scope === RatePackageScope.TRAVEL_AGENT ? owner.travelAgentId! : null,
        corporateAccountId: scope === RatePackageScope.CORPORATE ? owner.corporateAccountId! : null,
        name,
        isDefault: input.isDefault ?? prior?.isDefault ?? false,
        roomBaseRate: rates.roomBaseRate!,
        extraBedRate: rates.extraBedRate,
        cnbPercent: input.cnbPercent ?? prior?.cnbPercent ?? null,
        breakfastRate: rates.breakfastRate,
        lunchRate: rates.lunchRate,
        dinnerRate: rates.dinnerRate,
        cpRate: rates.cpRate,
        mapLunchRate: rates.mapLunchRate,
        mapDinnerRate: rates.mapDinnerRate,
        apRate: rates.apRate,
        currency: input.currency?.trim() || prior?.currency || "BTN",
        rateIsTaxInclusive: input.rateIsTaxInclusive ?? prior?.rateIsTaxInclusive ?? false,
        hallFullDayRate: input.hallFullDayRate === undefined ? prior?.hallFullDayRate ?? null : dec(input.hallFullDayRate),
        hallHalfDayRate: input.hallHalfDayRate === undefined ? prior?.hallHalfDayRate ?? null : dec(input.hallHalfDayRate),
        hallHourlyRate: input.hallHourlyRate === undefined ? prior?.hallHourlyRate ?? null : dec(input.hallHourlyRate),
        paperShows: input.paperShows === undefined ? prior?.paperShows ?? null : input.paperShows,
        listValidFrom: validFrom === undefined ? prior?.listValidFrom ?? null : validFrom,
        listValidTo: validTo === undefined ? prior?.listValidTo ?? null : validTo,
        effectiveFrom: now,
        notes: input.notes?.trim() || null,
        createdBy: actorId,
      },
    });

    if (prior) await tx.ratePackage.update({ where: { id: prior.id }, data: { supersededById: created.id } });

    // Carry the prior version's per-room-type overrides forward — an admin editing the base rate
    // should not silently lose them.
    for (const o of prior?.overrides ?? []) {
      await tx.roomTypePackageOverride.create({
        data: { ratePackageId: created.id, roomTypeId: o.roomTypeId, roomBaseRate: o.roomBaseRate, notes: o.notes, createdBy: actorId },
      });
    }

    // The price list's event items travel with the version too (2026-12-10). An event not yet
    // quoted follows the new version's items; a quoted one keeps its lines' prices.
    const itemMoved = new Map<string, string>();
    for (const it of prior?.cateringItems ?? []) {
      const copy = await tx.cateringItem.create({
        data: {
          ratePackageId: created.id, kind: it.kind, name: it.name, description: it.description, unit: it.unit,
          rate: it.rate, covers: it.covers, includesHall: it.includesHall, sortOrder: it.sortOrder, createdBy: actorId,
        },
      });
      itemMoved.set(it.id, copy.id);
    }
    if (itemMoved.size) {
      const lines = await tx.eventProgrammeLine.findMany({
        where: { cateringItemId: { in: [...itemMoved.keys()] }, postedFolioLineId: null, entry: { quotations: { none: {} } } },
        select: { id: true, cateringItemId: true },
      });
      for (const l of lines) {
        await tx.eventProgrammeLine.update({ where: { id: l.id }, data: { cateringItemId: itemMoved.get(l.cateringItemId!)! } });
      }
    }

    /**
     * A booking with no quotation yet has agreed no rates, so it moves to this version at once
     * (2026-11-04, operator: "where it hasn't yet generated a quotation, it should pull those
     * rates"). A booking with one keeps the version it was quoted on. The rate sits on the enquiry,
     * so a trip with one stay already quoted keeps its rates for its other stays too.
     */
    const live = { status: { in: [EntryStatus.ACTIVE, EntryStatus.PARKED] } };
    let bookingsFollowing = 0;
    let bookingsKept = 0;
    if (prior) {
      // A booking may hold several packages, and give one to a room type (2026-11-13): the version
      // moves wherever it is named — the primary, the list, and each stay's choice per room type.
      const onPrior = { OR: [{ ratePackageId: prior.id }, { ratePackageIds: { has: prior.id } }] };
      const notQuoted = { ...onPrior, entries: { none: { quotations: { some: {} } } } };
      bookingsFollowing = await tx.entry.count({ where: { ...live, inquiry: notQuoted } });
      const moving = await tx.inquiry.findMany({ where: notQuoted, select: { id: true, ratePackageId: true, ratePackageIds: true } });
      const swap = (id: string) => (id === prior.id ? created.id : id);
      for (const inq of moving) {
        await tx.inquiry.update({
          where: { id: inq.id },
          data: {
            ratePackageId: inq.ratePackageId ? swap(inq.ratePackageId) : null,
            ratePackageIds: [...new Set(inq.ratePackageIds.map(swap))],
          },
        });
        const stays = await tx.entry.findMany({
          where: { inquiryId: inq.id, ratePackageByRoomType: { not: Prisma.DbNull } },
          select: { id: true, ratePackageByRoomType: true },
        });
        for (const s of stays) {
          const map = (s.ratePackageByRoomType ?? {}) as Record<string, string>;
          if (!Object.values(map).includes(prior.id)) continue;
          const next = Object.fromEntries(Object.entries(map).map(([t, id]) => [t, swap(id)]));
          await tx.entry.update({ where: { id: s.id }, data: { ratePackageByRoomType: next } });
        }
      }
      bookingsKept = await tx.entry.count({ where: { ...live, inquiry: onPrior } });
    }

    // Only one default per owner.
    if (created.isDefault) {
      await tx.ratePackage.updateMany({
        where: { ...ownerWhere(owner), id: { not: created.id }, effectiveTo: null },
        data: { isDefault: false },
      });
    }

    const changed: string[] = RATE_FIELDS.filter((f) => String(prior?.[f] ?? "") !== String(rates[f] ?? ""));
    for (const f of HALL_FIELDS) if (String(prior?.[f] ?? "") !== String(created[f] ?? "")) changed.push(f);
    if ((prior?.paperShows ?? null) !== created.paperShows) changed.push("paperShows");
    if (String(prior?.listValidFrom ?? "") !== String(created.listValidFrom ?? "")) changed.push("listValidFrom");
    if (String(prior?.listValidTo ?? "") !== String(created.listValidTo ?? "")) changed.push("listValidTo");
    await writeAdminAuditEvent(tx, {
      actorId,
      eventType: prior ? "ADMIN.RATE_PACKAGE_VERSION_CREATED" : "ADMIN.RATE_PACKAGE_CREATED",
      entityType: "RatePackage",
      entityId: created.id,
      operation: "CREATE",
      payload: {
        scope, name,
        travelAgentId: created.travelAgentId,
        corporateAccountId: created.corporateAccountId,
        priorPackageId: prior?.id ?? null,
        renamedFrom,
        changedFields: changed,
        overridesCarriedForward: prior?.overrides.length ?? 0,
        eventItemsCarriedForward: itemMoved.size,
        hallRates: { from: prior ? HALL_FIELDS.map((f) => prior[f]?.toString() ?? null) : null, to: HALL_FIELDS.map((f) => created[f]?.toString() ?? null) },
        bookingsFollowing,
        bookingsKept,
      },
    });

    const saved = await tx.ratePackage.findUniqueOrThrow({ where: { id: created.id }, include: { overrides: true, cateringItems: { where: { isActive: true } } } });
    return { ...saved, planCheck: plansAgainstMeals(saved), bookingsFollowing, bookingsKept, renamedFrom };
  });
}

/** Make one package the party's default; clears the flag on its siblings. */
export async function setDefaultPackage(prisma: PrismaClient, packageId: string, actorId: string) {
  const pkg = await prisma.ratePackage.findUnique({ where: { id: packageId } });
  if (!pkg) throw new NotFoundError("RatePackage");
  return prisma.$transaction(async (tx) => {
    const owner: PackageOwner = { travelAgentId: pkg.travelAgentId, corporateAccountId: pkg.corporateAccountId };
    await tx.ratePackage.updateMany({ where: { ...ownerWhere(owner), effectiveTo: null }, data: { isDefault: false } });
    const updated = await tx.ratePackage.update({ where: { id: packageId }, data: { isDefault: true } });
    await writeAdminAuditEvent(tx, {
      actorId, eventType: "ADMIN.RATE_PACKAGE_DEFAULT_SET", entityType: "RatePackage", entityId: packageId,
      operation: "UPDATE", payload: { name: pkg.name, scope: pkg.scope },
    });
    return updated;
  });
}

/**
 * Retire a package by closing it, never deleting. Quotations reference it and an inquiry may
 * still point at it; a deleted row would orphan both.
 */
export async function retirePackage(prisma: PrismaClient, packageId: string, actorId: string) {
  const pkg = await prisma.ratePackage.findUnique({ where: { id: packageId } });
  if (!pkg) throw new NotFoundError("RatePackage");
  if (pkg.effectiveTo) throw new ValidationError("This package is already retired");
  return prisma.$transaction(async (tx) => {
    const updated = await tx.ratePackage.update({ where: { id: packageId }, data: { effectiveTo: new Date(), isDefault: false } });
    await writeAdminAuditEvent(tx, {
      actorId, eventType: "ADMIN.RATE_PACKAGE_RETIRED", entityType: "RatePackage", entityId: packageId,
      operation: "UPDATE", payload: { name: pkg.name, scope: pkg.scope },
    });
    return updated;
  });
}

/** Set (or replace) a per-room-type room rate on a package. */
export async function setRoomTypeOverride(
  prisma: PrismaClient,
  packageId: string,
  input: { roomTypeId: string; roomBaseRate: DecimalInput; notes?: string | null },
  actorId: string,
) {
  const pkg = await prisma.ratePackage.findUnique({ where: { id: packageId } });
  if (!pkg) throw new NotFoundError("RatePackage");
  const rate = dec(input.roomBaseRate);
  if (rate == null) throw new ValidationError("Type the room rate");
  return prisma.roomTypePackageOverride.upsert({
    where: { ratePackageId_roomTypeId: { ratePackageId: packageId, roomTypeId: input.roomTypeId } },
    create: { ratePackageId: packageId, roomTypeId: input.roomTypeId, roomBaseRate: rate, notes: input.notes?.trim() || null, createdBy: actorId },
    update: { roomBaseRate: rate, notes: input.notes?.trim() || null },
  });
}

export async function deleteRoomTypeOverride(prisma: PrismaClient, overrideId: string) {
  const row = await prisma.roomTypePackageOverride.findUnique({ where: { id: overrideId } });
  if (!row) throw new NotFoundError("RoomTypePackageOverride");
  return prisma.roomTypePackageOverride.delete({ where: { id: overrideId } });
}

/**
 * The figures the package form fills in as it is typed (2026-11-03, operator): nothing is saved.
 *  - `meals`: each meal plan at the sum of the meals it covers, the form's starting figure.
 *  - `withTaxes`: a rate the manager has with service charge and GST in it, taken back to the rate
 *    without them. The bill adds service charge to the rate, then GST on the two, so the rate is the
 *    figure divided by both. `comesTo` is what the rounded rate adds back up to.
 */
export async function workOutPackageRates(
  prisma: PrismaClient,
  input: {
    meals?: { breakfast?: number | string | null; lunch?: number | string | null; dinner?: number | string | null };
    withTaxes?: Record<string, number | string>;
  },
) {
  const { gstRate, serviceChargeRate } = await resolveChargeRates(prisma);
  const factor = new Prisma.Decimal(1).add(serviceChargeRate).mul(new Prisma.Decimal(1).add(gstRate));
  const withoutTaxes: Record<string, string> = {};
  const comesTo: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.withTaxes ?? {})) {
    const rate = new Prisma.Decimal(value).div(factor).toDecimalPlaces(2);
    withoutTaxes[key] = rate.toFixed(2);
    comesTo[key] = rate.mul(factor).toDecimalPlaces(2).toFixed(2);
  }
  const meal = (v: number | string | null | undefined) => (v == null || v === "" ? null : new Prisma.Decimal(v));
  const planRates = input.meals
    ? planRatesFromMeals({ breakfast: meal(input.meals.breakfast), lunch: meal(input.meals.lunch), dinner: meal(input.meals.dinner) })
    : null;
  return { serviceChargeRate, gstRate, planRates, withoutTaxes, comesTo };
}
