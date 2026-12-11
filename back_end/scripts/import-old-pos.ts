/**
 * The old restaurant POS (com.example.pos_system_legphel) into the PMS: its menu with the photos, and
 * its bills as history (2026-12-05, operator: "extract all those data, bills and menu, and other things,
 * even the pictures and post it in our database"; ruled: the test PMS on this computer first, the same
 * import on the hotel's server once the restaurant tables are there; old bills as history only).
 *
 *   npx tsx scripts/import-old-pos.ts <pms-import.json> <photos dir> --outlet "Restaurant"            # dry run
 *   npx tsx scripts/import-old-pos.ts <pms-import.json> <photos dir> --outlet "Restaurant" --commit
 *   options: --outlet "…"  (required: the outlet's name as in Admin › Outlets and tills, or its code, old
 *            name or OUT-… id; none found, or more than one, stops it with the list. A bill file whose
 *            branch is not the outlet's old name is refused)
 *            --till-prefix OLDK --till-name "Old POS (Kharpandi)"  (default: OLD, "Old POS (Main)") —
 *            the till the old bills sit under; another outlet's old POS gets its own (2026-12-10)
 *            --service-charge-bp 0  (default 1000 = 10%) — the outlet's service charge, for bills that kept
 *            only their total (Kharpandi charges none: its old bills are the dishes plus 5% GST)
 *
 * The JSON is made from a copy of the old app's data (docs/claude-notes/pos.md): `menu` in the shape a
 * till sends (TillMenuUpload — the new POS's own codes, so its later "Send the menu" matches), `photos`
 * (item code → file in the photos dir), `bills` (the old app's own figures, in chhetrum).
 *
 * - The menu replaces the outlet's through the till path (items not listed are switched off, never
 *   deleted); photos through storeMenuImage (re-encoded, the same photo again is a no-op).
 * - The bills go in under a till of their own, "Old POS (Main)" (prefix OLD, switched off, never
 *   paired; for another outlet the till named by --till-prefix / --till-name), as closed bills with their lines and, when paid, one payment. Never a chit, never a folio
 *   line: they were settled long ago, and room bills were keyed in at the desk at the time. A bill already
 *   in the PMS is skipped, so it can run again.
 * - Bills from before the old app recorded payments (until late May 2026) keep no payment: their mode
 *   and status are left empty. Where the old app kept only the total, the sub-total is the dishes and
 *   the service charge the outlet's rate of it (10%, or --service-charge-bp); GST is what remains to the
 *   stored total, so every bill adds up to it.
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { Prisma, PrismaClient } from "@prisma/client";
import { allocateReadableId } from "../src/lib/readable-id.js";
import { hotelTodayUtc } from "../src/lib/stay-dates.js";
import { replaceOutletMenuFromTill, storeMenuImage, type TillMenuUpload } from "../src/services/domain/pos-menu-service.js";
import type { RequestTill } from "../src/types/express.js";

const prisma = new PrismaClient();
const argv = process.argv.slice(2);
const COMMIT = argv.includes("--commit");
const OPTION_VALUES = new Set(["--outlet", "--till-prefix", "--till-name", "--service-charge-bp"].flatMap((o) => (argv.includes(o) ? [argv[argv.indexOf(o) + 1]] : [])));
const [jsonPath, photoDir] = argv.filter((a) => !a.startsWith("--") && !OPTION_VALUES.has(a));
const optionOf = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const outletArg = optionOf("--outlet");
const TILL_PREFIX = (optionOf("--till-prefix") ?? "OLD").toUpperCase();
const TILL_NAME = optionOf("--till-name") ?? "Old POS (Main)";
const SC_BP = Number(optionOf("--service-charge-bp") ?? 1000);
if (!Number.isInteger(SC_BP) || SC_BP < 0 || SC_BP > 10000) throw new Error("--service-charge-bp is a whole number of basis points: 1000 = 10%, 0 = none");

type OldLine = { menuId: string; name: string; category: string | null; destination: string | null; unitPrice: number; quantity: number; amount: number };
type OldBill = {
  id: string;
  at: string;
  table: string | null;
  customer: string | null;
  phone: string | null;
  branch: string | null;
  room: string | null;
  reservationRef: string | null;
  status: string | null;
  mode: string | null;
  total: number;
  subTotal: number | null;
  gst: number | null;
  serviceCharge: number | null;
  discount: number | null;
  settled: number | null;
  remaining: number | null;
  lines: OldLine[];
};

const money = (chhetrum: number) => new Prisma.Decimal(chhetrum).div(100);
const blank = (s: string | null | undefined) => (s && s.trim() && s.trim() !== "N/A" ? s.trim() : null);
/** The tablet's local time ("2026-12-05T08:41:47.871446") read in Bhutan. */
const localTime = (s: string) => new Date(`${s.slice(0, 23)}+06:00`);

async function main() {
  if (!jsonPath || !photoDir) throw new Error('usage: import-old-pos.ts <pms-import.json> <photos dir> --outlet "Kharpandi canteen" [--commit] [--till-prefix OLDK --till-name "Old POS (Kharpandi)"]');
  const data = JSON.parse(readFileSync(jsonPath, "utf8")) as { menu: TillMenuUpload; photos: Record<string, string>; bills: OldBill[] };
  const db = (await prisma.$queryRawUnsafe<Array<{ d: string }>>("select current_database() as d"))[0].d;

  // The outlet, named as it reads in Admin › Outlets and tills (or its code, old name or OUT-… id). Never
  // guessed: a wrong or missing name used to fall back to the Restaurant, putting another outlet's old
  // bills in the Restaurant's sales (2026-12-11).
  const outlets = await prisma.posOutlet.findMany({ orderBy: { createdAt: "asc" } });
  const outletList = outlets.map((o) => `  "${o.name}" (code ${o.code}${o.legacyName ? `, old name "${o.legacyName}"` : ""}, ${o.id}${o.isActive ? "" : ", switched off"})`).join("\n");
  if (!outletArg) throw new Error(`Name the outlet the old bills belong to: --outlet "…". The outlets on ${db}:\n${outletList}`);
  const wanted = outletArg.trim().toLowerCase();
  const matches = outlets.filter((o) => [o.id, o.code, o.name, o.legacyName].some((v) => v != null && v.trim().toLowerCase() === wanted));
  if (matches.length === 0) throw new Error(`No outlet is called "${outletArg}". The outlets on ${db}:\n${outletList}`);
  if (matches.length > 1) throw new Error(`"${outletArg}" fits more than one outlet — give its code or OUT-… id:\n${matches.map((o) => `  "${o.name}" (code ${o.code}, ${o.id})`).join("\n")}`);
  const outlet = matches[0];
  // The old app names its branch on every bill; an outlet whose old name says otherwise is the wrong one.
  const branches = [...new Set(data.bills.map((b) => b.branch).filter((b): b is string => !!b))];
  if (outlet.legacyName && branches.length > 0 && !branches.includes(outlet.legacyName)) {
    throw new Error(`These bills are from "${branches.join('", "')}", but "${outlet.name}"'s old name is "${outlet.legacyName}" — check the outlet (Admin › Outlets and tills)`);
  }
  if (!outlet.legacyName) console.log(`note: "${outlet.name}" has no old name; the bills say they are from "${branches.join('", "')}"`);

  const existing = new Set((await prisma.posBill.findMany({ where: { id: { in: data.bills.map((b) => b.id) } }, select: { id: true } })).map((b) => b.id));
  const fresh = data.bills.filter((b) => !existing.has(b.id));
  const photoFiles = Object.entries(data.photos).filter(([, f]) => existsSync(path.join(photoDir, f)));
  console.log(`database ${db} · outlet ${outlet.id} ${outlet.name} · the old bills under till prefix ${TILL_PREFIX} ("${TILL_NAME}") · service charge ${SC_BP / 100}% where a bill kept only its total`);
  console.log(`menu: ${data.menu.categories.length} categories, ${data.menu.items.length} items, ${photoFiles.length} photos`);
  console.log(`bills: ${data.bills.length} in the file, ${existing.size} already in the PMS, ${fresh.length} to add (${fresh.reduce((n, b) => n + b.lines.length, 0)} lines)`);
  if (!COMMIT) {
    console.log("(dry run — pass --commit)");
    return;
  }

  // The till the old bills (and this menu) belong to: switched off, never paired.
  let till = await prisma.posTill.findUnique({ where: { billPrefix: TILL_PREFIX } });
  if (till && till.outletId !== outlet.id) {
    throw new Error(`The till with prefix ${TILL_PREFIX} (${till.name}) belongs to another outlet — give this outlet's old POS its own: --till-prefix … --till-name "…"`);
  }
  if (!till) {
    till = await prisma.$transaction(async (tx) => {
      const id = await allocateReadableId(tx, "POS_TILL");
      return tx.posTill.create({ data: { id, outletId: outlet.id, name: TILL_NAME, billPrefix: TILL_PREFIX, isActive: false, createdBy: "SYSTEM" } });
    });
  }
  const ctx: RequestTill = {
    tillId: till.id,
    tillName: till.name,
    billPrefix: till.billPrefix,
    outletId: outlet.id,
    outletCode: outlet.code,
    outletName: outlet.name,
    outletLegacyName: outlet.legacyName,
    outletLineType: outlet.lineType,
    outletAllowsRoomCharges: outlet.allowsRoomCharges,
  };

  // ── The menu and its photos ──
  const menuResult = await replaceOutletMenuFromTill(prisma, ctx, data.menu);
  console.log("menu replaced:", JSON.stringify(menuResult).slice(0, 300));
  let stored = 0;
  for (const [code, file] of photoFiles) {
    const bytes = readFileSync(path.join(photoDir, file));
    const r = await storeMenuImage(prisma, ctx, code, bytes, { contentType: null, originalName: file });
    if (r.stored) stored++;
  }
  console.log(`photos stored: ${stored} (of ${photoFiles.length}; the rest were already there)`);

  // ── The bills, as history ──
  const MODE: Record<string, string> = { CASH: "CASH", SCAN: "SCAN", CARD: "CARD", COMPLIMENTARY: "COMPLIMENTARY", CREDIT: "CREDIT" };
  let added = 0;
  for (let i = 0; i < fresh.length; i += 200) {
    const chunk = fresh.slice(i, i + 200);
    const bills: Prisma.PosBillCreateManyInput[] = [];
    const lines: Prisma.PosBillLineCreateManyInput[] = [];
    const payments: Prisma.PosPaymentCreateManyInput[] = [];
    for (const b of chunk) {
      const at = localTime(b.at);
      const dishes = b.lines.reduce((n, l) => n + l.amount, 0);
      const gross = b.subTotal ?? dishes;
      const discount = b.discount ?? 0;
      const net = gross - discount;
      const sc = b.serviceCharge ?? Math.round((net * SC_BP) / 10000);
      // The old app kept unrounded figures (GST 50.405 on a total of 1,058.505): rounded apart, GST and
      // the total can land a chhertum apart. The total is what was paid, so GST takes the chhertum.
      const gst = b.gst == null || Math.abs(net + sc + b.gst - b.total) <= 1 ? b.total - net - sc : b.gst;
      const status = b.status === "PENDING" ? "CREDIT" : b.status;
      const mode = b.mode ? (MODE[b.mode] ?? b.mode) : null;
      const owing = status === "CREDIT";
      bills.push({
        id: b.id,
        tillId: till.id,
        outletId: outlet.id,
        status: "SETTLED",
        serviceType: "Dine In",
        tableNo: blank(b.table),
        roomNo: blank(b.room),
        reservationRef: blank(b.reservationRef),
        customerName: blank(b.customer),
        customerPhone: blank(b.phone),
        branchName: blank(b.branch),
        servedBy: "the old POS",
        gross: money(gross),
        discount: money(discount),
        net: money(net),
        serviceCharge: money(sc),
        gst: money(gst),
        total: money(b.total),
        discountPercentBp: 0,
        discountFixed: money(discount),
        serviceChargeBp: SC_BP,
        gstBp: 500,
        paymentMode: mode,
        paymentStatus: status,
        amountSettled: money(status ? (owing ? (b.settled ?? 0) : (b.settled ?? b.total)) : 0),
        amountDue: money(owing ? (b.remaining ?? b.total) : 0),
        openedAt: at,
        settledAt: at,
        billDay: hotelTodayUtc(at),
        lastEventId: "IMPORT-OLD-POS",
      });
      b.lines.forEach((l, n) =>
        lines.push({
          id: `${b.id}-L${String(n + 1).padStart(2, "0")}`,
          billId: b.id,
          position: n,
          menuItemId: l.menuId || "?",
          name: l.name,
          category: l.category,
          destination: l.destination,
          unitPrice: money(l.unitPrice),
          quantity: l.quantity,
          amount: money(l.amount),
        }),
      );
      if (mode && !owing) payments.push({ id: `${b.id}-IMPORT`, billId: b.id, mode, amount: money(b.settled ?? b.total), at });
    }
    await prisma.$transaction([
      prisma.posBill.createMany({ data: bills, skipDuplicates: true }),
      prisma.posBillLine.createMany({ data: lines, skipDuplicates: true }),
      prisma.posPayment.createMany({ data: payments, skipDuplicates: true }),
    ]);
    added += chunk.length;
  }
  await prisma.traceEvent.create({
    data: {
      eventType: "POS.OLD_POS_IMPORTED",
      actorId: "SYSTEM",
      actorLevel: "SYSTEM",
      entityType: "PosOutlet",
      entityId: outlet.id,
      operation: "CREATE",
      payload: { till: till.id, menuItems: data.menu.items.length, photos: stored, bills: added, skipped: existing.size },
      createdBy: "SYSTEM",
    },
  });
  console.log(`bills added: ${added} under ${till.id} ${till.name}`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
