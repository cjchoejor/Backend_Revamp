/**
 * Each outlet's menu in the PMS (2026-12-04, POS integration; operator: "in our pms we need database
 * to hold these data, data like menu items, also images … make the database in such a way that in
 * the future if new outlet is opened, it can handle that"). Story: docs/claude-notes/pos.md.
 *
 * An outlet's menu is its own: categories (and their sub-categories) and items keyed by the outlet's
 * own item code. For the side-by-side trial the TILL is where the menu is kept up to date, so a till
 * sends its outlet's whole menu (`PUT /api/pos/till/menu`): items it no longer lists are switched off,
 * never deleted (old bills name them). It then sends the photos the PMS does not have yet, one at a
 * time; each is re-encoded (at most 1024 px, JPEG) and kept in the database.
 */
import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import sharp from "sharp";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import type { RequestTill } from "../../types/express.js";

type Db = PrismaClient;

export type TillMenuUpload = {
  categories: Array<{
    name: string;
    sortOrder?: number | null;
    active?: boolean | null;
    subcategories?: Array<{ name: string; sortOrder?: number | null; active?: boolean | null }> | null;
  }>;
  items: Array<{
    code: string;
    name: string;
    category: string;
    subcategory?: string | null;
    /** In chhetrum, like every amount the till sends. */
    price: number;
    description?: string | null;
    available?: boolean | null;
    destination?: string | null;
    sortOrder?: number | null;
    /** SHA-256 of the till's photo for the item, when it has one. */
    imageSha256?: string | null;
  }>;
};

const clean = (s: string | null | undefined, max = 200) => (s ?? "").trim().replace(/\s+/g, " ").slice(0, max);

export async function replaceOutletMenuFromTill(prisma: Db, till: RequestTill, upload: TillMenuUpload) {
  const items = upload.items ?? [];
  const cats = upload.categories ?? [];
  if (items.length > 5000) throw new ValidationError("A menu of more than 5,000 items cannot be taken in one go");
  const codes = new Set<string>();
  for (const it of items) {
    const code = clean(it.code, 60);
    if (!code) throw new ValidationError(`The item "${clean(it.name)}" has no code — every item needs its own code`);
    if (codes.has(code.toLowerCase())) throw new ValidationError(`Two items share the code ${code} — every item needs its own`);
    codes.add(code.toLowerCase());
    if (!clean(it.name)) throw new ValidationError(`Item ${code} has no name`);
    if (!clean(it.category, 120)) throw new ValidationError(`Item ${code} has no category`);
    if (!Number.isInteger(it.price) || it.price < 0) throw new ValidationError(`Item ${code}'s price is not a whole amount of chhetrum`);
  }

  const result = await prisma.$transaction(
    async (tx) => {
      // Categories: every one the till names, plus any an item names that the list left out.
      const catNames = new Map<string, { sortOrder: number; active: boolean; subs: Map<string, { sortOrder: number; active: boolean }> }>();
      cats.forEach((c, i) => {
        const name = clean(c.name, 120);
        if (!name) return;
        const subs = new Map<string, { sortOrder: number; active: boolean }>();
        (c.subcategories ?? []).forEach((s, j) => {
          const sn = clean(s.name, 120);
          if (sn) subs.set(sn, { sortOrder: s.sortOrder ?? j, active: s.active !== false });
        });
        catNames.set(name, { sortOrder: c.sortOrder ?? i, active: c.active !== false, subs });
      });
      for (const it of items) {
        const cn = clean(it.category, 120);
        if (!catNames.has(cn)) catNames.set(cn, { sortOrder: catNames.size, active: true, subs: new Map() });
        const sn = clean(it.subcategory, 120);
        const entry = catNames.get(cn)!;
        if (sn && !entry.subs.has(sn)) entry.subs.set(sn, { sortOrder: entry.subs.size, active: true });
      }

      const catIds = new Map<string, string>();
      const subIds = new Map<string, string>();
      for (const [name, c] of catNames) {
        const row = await tx.posMenuCategory.upsert({
          where: { outletId_name: { outletId: till.outletId, name } },
          create: { outletId: till.outletId, name, sortOrder: c.sortOrder, isActive: c.active },
          update: { sortOrder: c.sortOrder, isActive: c.active },
          select: { id: true },
        });
        catIds.set(name, row.id);
        for (const [sn, s] of c.subs) {
          const sub = await tx.posMenuSubcategory.upsert({
            where: { categoryId_name: { categoryId: row.id, name: sn } },
            create: { categoryId: row.id, name: sn, sortOrder: s.sortOrder, isActive: s.active },
            update: { sortOrder: s.sortOrder, isActive: s.active },
            select: { id: true },
          });
          subIds.set(`${name}\u0000${sn}`, sub.id);
        }
      }
      // Categories the till no longer lists are switched off (their old items may still name them).
      const switchedCats = await tx.posMenuCategory.updateMany({
        where: { outletId: till.outletId, id: { notIn: [...catIds.values()] }, isActive: true },
        data: { isActive: false },
      });

      let created = 0;
      let updated = 0;
      const existing = await tx.posMenuItem.findMany({
        where: { outletId: till.outletId },
        select: { id: true, code: true, image: { select: { sha256: true } } },
      });
      const byCode = new Map(existing.map((e) => [e.code.toLowerCase(), e]));
      const needImages: string[] = [];
      for (const [i, it] of items.entries()) {
        const code = clean(it.code, 60);
        const cn = clean(it.category, 120);
        const sn = clean(it.subcategory, 120);
        const data = {
          name: clean(it.name),
          categoryId: catIds.get(cn)!,
          subcategoryId: sn ? subIds.get(`${cn}\u0000${sn}`) ?? null : null,
          description: clean(it.description, 1000) || null,
          price: new Prisma.Decimal(it.price).div(100),
          destination: clean(it.destination, 120) || null,
          isAvailable: it.available !== false,
          isActive: true,
          sortOrder: it.sortOrder ?? i,
          updatedBy: till.tillId,
        };
        const was = byCode.get(code.toLowerCase());
        if (was) {
          await tx.posMenuItem.update({ where: { id: was.id }, data });
          updated++;
        } else {
          await tx.posMenuItem.create({ data: { outletId: till.outletId, code, createdBy: till.tillId, ...data } });
          created++;
        }
        const sha = it.imageSha256?.trim().toLowerCase();
        if (sha && was?.image?.sha256 !== sha) needImages.push(code);
      }
      const switchedOff = await tx.posMenuItem.updateMany({
        where: { outletId: till.outletId, isActive: true, code: { notIn: items.map((it) => clean(it.code, 60)) } },
        data: { isActive: false, updatedBy: till.tillId },
      });
      await tx.traceEvent.create({
        data: {
          eventType: "POS.MENU_RECEIVED",
          actorId: till.tillId,
          actorLevel: "SYSTEM",
          entityType: "PosOutlet",
          entityId: till.outletId,
          operation: "UPDATE",
          payload: { outletId: till.outletId, tillId: till.tillId, items: items.length, created, updated, switchedOff: switchedOff.count, categoriesSwitchedOff: switchedCats.count },
          createdBy: till.tillId,
        },
      });
      return { categories: catIds.size, items: items.length, created, updated, switchedOff: switchedOff.count, needImages };
    },
    { timeout: 120_000, maxWait: 10_000 },
  );
  return result;
}

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/** Stores the photo for one of the till's outlet's items, re-encoded. The same photo again is a no-op. */
export async function storeMenuImage(
  prisma: Db,
  till: RequestTill,
  code: string,
  bytes: Buffer,
  meta: { contentType?: string | null; originalName?: string | null },
) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new ValidationError("No photo came with the upload");
  if (bytes.length > MAX_IMAGE_BYTES) throw new ValidationError("That photo is larger than 12 MB — make it smaller first");
  const item = await prisma.posMenuItem.findUnique({
    where: { outletId_code: { outletId: till.outletId, code } },
    select: { id: true, imageId: true, image: { select: { sha256: true } } },
  });
  if (!item) throw new NotFoundError(`Menu item ${code}`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (item.image?.sha256 === sha256) return { code, stored: false, reason: "already here" };

  let out: Buffer;
  let width: number | undefined;
  let height: number | undefined;
  try {
    const { data, info } = await sharp(bytes)
      .rotate()
      .resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 80, progressive: true })
      .toBuffer({ resolveWithObject: true });
    out = data;
    width = info.width;
    height = info.height;
  } catch {
    throw new ValidationError("That file does not read as a photo — send a JPEG or PNG");
  }
  await prisma.$transaction(async (tx) => {
    const image = await tx.posMenuImage.create({
      data: {
        contentType: "image/jpeg",
        bytes: new Uint8Array(out),
        byteSize: out.length,
        width,
        height,
        sha256,
        originalName: meta.originalName?.trim().slice(0, 200) || null,
        createdBy: till.tillId,
      },
      select: { id: true },
    });
    await tx.posMenuItem.update({ where: { id: item.id }, data: { imageId: image.id, updatedBy: till.tillId } });
    if (item.imageId) await tx.posMenuImage.delete({ where: { id: item.imageId } });
  });
  return { code, stored: true, bytes: out.length, width, height };
}

/**
 * The outlets whose menu a till may fetch (2026-12-05, operator: Fetch menu "should fetch from our
 * server, when user clicks on it, can it list the branches it wishes to fetch the menu of"): every open
 * outlet, with how many items and photos its menu has; the till's own is marked.
 */
export async function listMenuOutlets(prisma: Db, ownOutletId: string) {
  const outlets = await prisma.posOutlet.findMany({
    where: { isActive: true },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    select: { id: true, code: true, name: true },
  });
  const counts = await prisma.posMenuItem.groupBy({ by: ["outletId"], where: { isActive: true }, _count: { _all: true, imageId: true } });
  const byOutlet = new Map(counts.map((c) => [c.outletId, c._count]));
  return outlets.map((o) => ({
    ...o,
    items: byOutlet.get(o.id)?._all ?? 0,
    photos: byOutlet.get(o.id)?.imageId ?? 0,
    own: o.id === ownOutletId,
  }));
}

/** An outlet's menu: categories in order, each with its sub-categories and items. */
export async function readOutletMenu(prisma: Db, outletId: string, opts: { activeOnly?: boolean } = {}) {
  const outlet = await prisma.posOutlet.findUnique({ where: { id: outletId }, select: { id: true, code: true, name: true } });
  if (!outlet) throw new NotFoundError("Outlet");
  const active = opts.activeOnly ? { isActive: true } : {};
  const categories = await prisma.posMenuCategory.findMany({
    where: { outletId, ...active },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    include: {
      subcategories: { where: active, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] },
      items: {
        where: active,
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        include: { subcategory: { select: { name: true } }, image: { select: { id: true, width: true, height: true, byteSize: true } } },
      },
    },
  });
  return {
    outlet,
    categories: categories.map((c) => ({
      id: c.id,
      name: c.name,
      isActive: c.isActive,
      subcategories: c.subcategories.map((s) => ({ id: s.id, name: s.name, isActive: s.isActive })),
      items: c.items.map((i) => ({
        id: i.id,
        code: i.code,
        name: i.name,
        description: i.description,
        subcategory: i.subcategory?.name ?? null,
        price: i.price.toFixed(2),
        destination: i.destination,
        isAvailable: i.isAvailable,
        isActive: i.isActive,
        imageId: i.image?.id ?? null,
      })),
    })),
  };
}

export async function readMenuImage(prisma: Db, imageId: string, outletId?: string) {
  const img = await prisma.posMenuImage.findUnique({
    where: { id: imageId },
    select: { contentType: true, bytes: true, sha256: true, item: { select: { outletId: true } } },
  });
  if (!img || (outletId && img.item?.outletId !== outletId)) throw new NotFoundError("Menu photo");
  return { contentType: img.contentType, bytes: Buffer.from(img.bytes), etag: img.sha256 };
}
