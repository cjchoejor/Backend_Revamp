/**
 * Event price-list items (2026-12-10, docs/claude-notes/events-and-catering.md): a party's items on
 * its live package version, or the hotel's own list (no package). Rates are before service charge
 * and GST, to the chhertum.
 *
 * An item is changed in place on the live version — as a room-type override is — and every change
 * is audited with what it was and what it became. A change reaches the events that follow the list:
 * lines not typed by hand, not yet on the bill, on an event with no quotation made. A quoted event
 * keeps its lines' prices. A save of the package as a new version carries the items forward
 * (rate-package-admin-service).
 */
import { CateringItemKind, CateringUnit, Prisma, type PrismaClient } from "@prisma/client";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { writeAdminAuditEvent } from "../../lib/admin/write-admin-audit.js";
import { eventTaxRule, withTaxFigures } from "../../lib/event-price-list.js";

export type CateringItemInput = {
  ratePackageId?: string | null;
  kind: CateringItemKind;
  name: string;
  description?: string | null;
  unit?: CateringUnit;
  rate: number | string;
  covers?: string[];
  includesHall?: boolean;
};

export type CateringItemPatch = Partial<Omit<CateringItemInput, "ratePackageId" | "kind">> & { sortOrder?: number; kind?: CateringItemKind };

function money(v: number | string, what = "The rate"): Prisma.Decimal {
  const d = new Prisma.Decimal(v);
  if (d.isNegative()) throw new ValidationError(`${what} cannot be below zero`);
  if (!d.toDecimalPlaces(2).equals(d)) throw new ValidationError(`${what} has more than two decimals — the smallest amount is Nu 0.01`);
  return d;
}

function cleanCovers(kind: CateringItemKind, covers: string[] | undefined, includesHall: boolean | undefined) {
  if (kind !== CateringItemKind.DAY_PACKAGE) return { covers: [] as string[], includesHall: false };
  const list = (covers ?? []).map((c) => c.trim()).filter(Boolean);
  if (!list.length && !includesHall) throw new ValidationError("Say what the day package covers — the hall, the tea breaks, lunch …");
  return { covers: list, includesHall: !!includesHall };
}

const view = (i: { rate: Prisma.Decimal; covers: string[]; includesHall: boolean; name: string; description: string | null; unit: string; kind: string }) => ({
  name: i.name, kind: i.kind, unit: i.unit, rate: i.rate.toFixed(2), description: i.description, covers: i.covers, includesHall: i.includesHall,
});

/** The items of one list: a package version's, or the hotel's own (ratePackageId null). */
export async function listCateringItems(prisma: PrismaClient, ratePackageId: string | null, includeRetired = false) {
  const rows = await prisma.cateringItem.findMany({
    where: { ratePackageId, ...(includeRetired ? {} : { isActive: true }) },
    orderBy: [{ kind: "asc" }, { sortOrder: "asc" }, { createdAt: "asc" }],
  });
  const rule = await eventTaxRule(prisma);
  return rows.map((r) => ({ ...r, rate: r.rate.toFixed(2), ...withTaxFigures(r.rate, rule) }));
}

async function assertLivePackage(tx: Prisma.TransactionClient, ratePackageId: string) {
  const pkg = await tx.ratePackage.findUnique({ where: { id: ratePackageId }, select: { id: true, name: true, effectiveTo: true } });
  if (!pkg) throw new NotFoundError("RatePackage");
  if (pkg.effectiveTo) throw new ValidationError(`"${pkg.name}" was saved again or retired after this page was opened — open it again`);
  return pkg;
}

export async function createCateringItem(prisma: PrismaClient, input: CateringItemInput, actorId: string) {
  const name = input.name?.trim();
  if (!name) throw new ValidationError("Give the item a name");
  const rate = money(input.rate);
  const { covers, includesHall } = cleanCovers(input.kind, input.covers, input.includesHall);
  return prisma.$transaction(async (tx) => {
    const ratePackageId = input.ratePackageId || null;
    if (ratePackageId) await assertLivePackage(tx, ratePackageId);
    const same = await tx.cateringItem.findFirst({
      where: { ratePackageId, isActive: true, name: { equals: name, mode: "insensitive" } },
      select: { name: true },
    });
    if (same) throw new ValidationError(`"${same.name}" is already on this list — change it instead`);
    const last = await tx.cateringItem.aggregate({ where: { ratePackageId, kind: input.kind }, _max: { sortOrder: true } });
    const created = await tx.cateringItem.create({
      data: {
        ratePackageId, kind: input.kind, name, description: input.description?.trim() || null,
        unit: input.unit ?? CateringUnit.PER_HEAD, rate, covers, includesHall,
        sortOrder: (last._max.sortOrder ?? 0) + 1, createdBy: actorId,
      },
    });
    await writeAdminAuditEvent(tx, {
      actorId, eventType: "ADMIN.CATERING_ITEM_ADDED", entityType: "CateringItem", entityId: created.id, operation: "CREATE",
      payload: { list: ratePackageId ?? "HOTEL", item: view(created) },
    });
    return created;
  });
}

export async function updateCateringItem(prisma: PrismaClient, id: string, patch: CateringItemPatch, actorId: string) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.cateringItem.findUnique({ where: { id } });
    if (!before) throw new NotFoundError("CateringItem");
    if (!before.isActive) throw new ValidationError(`"${before.name}" was taken off the list — add it again instead`);
    if (before.ratePackageId) await assertLivePackage(tx, before.ratePackageId);
    const kind = patch.kind ?? before.kind;
    const name = patch.name === undefined ? before.name : patch.name.trim();
    if (!name) throw new ValidationError("Give the item a name");
    if (name.toLowerCase() !== before.name.toLowerCase()) {
      const same = await tx.cateringItem.findFirst({
        where: { ratePackageId: before.ratePackageId, isActive: true, id: { not: id }, name: { equals: name, mode: "insensitive" } },
        select: { name: true },
      });
      if (same) throw new ValidationError(`"${same.name}" is already on this list`);
    }
    const { covers, includesHall } = cleanCovers(kind, patch.covers ?? before.covers, patch.includesHall ?? before.includesHall);
    const after = await tx.cateringItem.update({
      where: { id },
      data: {
        kind, name,
        description: patch.description === undefined ? before.description : patch.description?.trim() || null,
        unit: patch.unit ?? before.unit,
        rate: patch.rate === undefined ? before.rate : money(patch.rate),
        covers, includesHall,
        sortOrder: patch.sortOrder ?? before.sortOrder,
      },
    });

    // The events following this list take the new figure: lines priced from this item, not typed by
    // hand, not yet on the bill, on an event with no quotation made.
    const following = await tx.eventProgrammeLine.updateMany({
      where: { cateringItemId: id, rateTyped: false, postedFolioLineId: null, entry: { quotations: { none: {} }, status: { in: ["ACTIVE", "PARKED"] } } },
      data: { rate: after.rate, name: after.name, unit: after.unit, kind: after.kind },
    });

    await writeAdminAuditEvent(tx, {
      actorId, eventType: "ADMIN.CATERING_ITEM_CHANGED", entityType: "CateringItem", entityId: id, operation: "UPDATE",
      payload: { list: before.ratePackageId ?? "HOTEL", from: view(before), to: view(after), eventLinesFollowing: following.count },
    });
    return { ...after, eventLinesFollowing: following.count };
  });
}

/** Off the list. Events already priced from it keep their lines. */
export async function retireCateringItem(prisma: PrismaClient, id: string, actorId: string) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.cateringItem.findUnique({ where: { id } });
    if (!before) throw new NotFoundError("CateringItem");
    if (!before.isActive) return before;
    const after = await tx.cateringItem.update({ where: { id }, data: { isActive: false } });
    await writeAdminAuditEvent(tx, {
      actorId, eventType: "ADMIN.CATERING_ITEM_RETIRED", entityType: "CateringItem", entityId: id, operation: "DELETE",
      payload: { list: before.ratePackageId ?? "HOTEL", item: view(before) },
    });
    return after;
  });
}
