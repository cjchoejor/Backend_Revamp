/**
 * Money audit — READ-ONLY diagnostic over every folio, payment, frozen figure and derived
 * money surface (2026-08-24). Run any time; writes nothing.
 *
 *   npx tsx scripts/audit-money.ts            # full report
 *   npx tsx scripts/audit-money.ts --verbose  # list every INFO finding too
 *
 * What it checks (one finding per violation, graded CRITICAL / WARN / INFO):
 *
 *   A. Ledger & balance integrity (every folio)
 *      A1 BALANCE_DRIFT        stored outstandingBalance ≠ max(0, Σlines − ΣIN + ΣOUT − ΣWO)
 *      A2 STATE_MONEY          SETTLED folio whose derived balance isn't 0; LIVE folio on a dead entry
 *      A3 OVERPAY_CLAMPED      gross balance < 0 (the max(0,·) clamp hides money owed back)
 *      A4 ORPHAN_COMPANION     SC/GST companion whose named base charge isn't on the ledger
 *      A5 COMPANION_MATH       companion amount ≠ its base × the rate its own description states
 *      A6 FAMILY_TAX           charge + its corrections + all their tax lines don't re-sum
 *      A7 DUPLICATE_NIGHT      two positive room-charge lines, same night, same description
 *      A8 NEGATIVE_ANOMALY     negative plain charge / negative non-correction companion
 *      A9 UNTAXED_ACTIVE_ROOM  audit-stamped room line with no companions on a LIVE/OUTSTANDING
 *                              folio of an ACTIVE entry (the 2026-08-18 backfill should cover these)
 *      A10 LEGACY_RENDER_TAX   room nights whose SC/GST exists only at document render time —
 *                              quantifies how far printed documents exceed the ledger's own billed
 *      A11 TAX_CHOICE          a charge posted with the desk's own choice of service charge and GST
 *                              (2026-10-26, the damage charge) carries a tax it was posted without
 *                              (CRITICAL — the guest is charged what they were told they would not
 *                              be), or lacks one it was posted with; its corrections included
 *   B. Payments: non-positive amounts; refunds exceeding receipts
 *   C. Frozen layer: frozenTotal vs frozenSubtotal × (era tax multipliers) or as the night audit
 *      posts it (room line and meal line taxed night by night, 2026-11-10); audit per-night room
 *      posts vs the frozen room line's share of the night; frozen rows with null dates
 *   Q. A17 (2026-11-10): a quotation's total is not what its rooms' own totals add up to — the
 *      rooms are what the night audit bills, so the guest is quoted a chhertum away from the bill
 *   D. Night coverage: completed stays (S8/S9/CLOSED) missing a room charge for a stay night
 *   E. Interim requests & invoices: dueNow = max(0, ask − received); INTERIM invoice amount =
 *      request.dueNow; PAID backed by linked payments; broken supersede chains
 *      E5 (2026-12-03): a room's own tax invoice — no line on two tax invoices in force, only its
 *      own room's lines and payments, its total equal to its lines
 *   F. Cross-links: credit-extension records and interim-linked payments pointing at real rows
 *   G. Billing-summary reconciliation for ACTIVE entries (billed = Σ lines; base+SC+GST = total;
 *      per-room buckets + unassigned = whole)
 *   A24 (2026-12-10): an event day's hall and programme lines marked posted are on the bill once, at
 *      their own numbers (rate × units; max(promised, served) × rate), with their SC and GST; an
 *      event past Stay has every hall day on the bill
 *   H. Global tallies (printed at the end)
 */
import { evaluateAdvancePaymentCondition } from "../src/services/domain/s3-payment-service.js";
import { resolveCompositionBasis } from "../src/lib/party-seating.js";
import { PrismaClient, Prisma } from "@prisma/client";
import { round2, sumMoney, toDecimal, ZERO } from "../src/lib/money.js";
import {
  CORRECTION_LINE_PREFIX,
  GST_DESCRIPTION_PREFIX,
  SERVICE_CHARGE_DESCRIPTION_PREFIX,
  classifyFolioLine,
  companionBaseDescription,
  companionRateFromDescription,
  isCorrectionCompanionDescription,
} from "../src/lib/folio-tax-lines.js";
import { effectiveCheckOutDate } from "../src/lib/stay-dates.js";
import { buildFolioLedgerView } from "../src/lib/folio-ledger-view.js";
import { frozenCompositionByRoom, splitFrozenRow } from "../src/lib/frozen-room-composition.js";
import { roomStayTax, shareForNight } from "../src/lib/stay-posting.js";
import { buildEntryBillingSummary } from "../src/services/domain/entry-billing-summary-service.js";

const prisma = new PrismaClient();
const VERBOSE = process.argv.includes("--verbose");

type Severity = "CRITICAL" | "WARN" | "INFO";
type Finding = { severity: Severity; code: string; subject: string; detail: string };
const findings: Finding[] = [];
const add = (severity: Severity, code: string, subject: string, detail: string) =>
  findings.push({ severity, code, subject, detail });

const D = (v: Prisma.Decimal | number | string | null | undefined) => toDecimal(v ?? 0);
const money = (v: Prisma.Decimal) => v.toFixed(2);
const near = (a: Prisma.Decimal, b: Prisma.Decimal, tol = 0.01) => a.sub(b).abs().lte(tol);
const ymd = (d: Date) => d.toISOString().slice(0, 10);

async function main() {
  const [scRow, gstRow] = await Promise.all([
    prisma.configurationEntry.findFirst({ where: { configKey: "billing.serviceChargeRate", effectiveTo: null }, orderBy: { effectiveFrom: "desc" } }),
    prisma.configurationEntry.findFirst({ where: { configKey: "billing.salesTaxRate", effectiveTo: null }, orderBy: { effectiveFrom: "desc" } }),
  ]);
  const scRate = Number(scRow?.configValue ?? 0.1);
  const gstRate = Number(gstRow?.configValue ?? 0.05);

  const entries = await prisma.entry.findMany({
    include: {
      folio: { include: { lines: true, payments: true } },
      reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true, frozenRate: true, frozenCommercialTerms: true } },
      roomAssignments: { include: { room: { select: { roomNumber: true } } } },
      segments: { orderBy: { segmentNumber: "desc" }, take: 1, select: { id: true } },
      quotations: { select: { id: true, segmentId: true, state: true, versionNumber: true, createdAt: true, commercialTerms: true } },
    },
  });
  const writeOffs = await prisma.writeOffRecord.groupBy({ by: ["folioId"], _sum: { writtenOffAmount: true } });
  const woByFolio = new Map(writeOffs.map((w) => [w.folioId, D(w._sum.writtenOffAmount)]));

  // ── H tallies (accumulated as we walk) ──────────────────────────────────────────────────
  const tally = new Map<string, { count: number; billed: Prisma.Decimal; paidIn: Prisma.Decimal; paidOut: Prisma.Decimal; outstanding: Prisma.Decimal }>();
  let legacyTaxTotal = ZERO;
  let legacyFolios = 0;
  const rateHistogram = new Map<string, number>();

  for (const entry of entries) {
    const folio = entry.folio;
    if (!folio) continue;
    const lines = folio.lines ?? [];
    const payments = folio.payments ?? [];
    const isImported = lines.some((l) => l.description.includes("(imported)"));
    const tag = `${folio.id} (${entry.id} ${entry.status}/${entry.currentStage}, ${folio.state}${isImported ? ", imported" : ""})`;

    // A12 — a room handed out with no priced figures, on a booking priced by the table. The night
    // audit bills such a room at the flat room rate, so its extra bed and meals are never billed
    // (found 2026-11-03: priced Nu 3,118.50, billed Nu 2,079.00 for the night).
    const unpriced = entry.roomAssignments.filter((a) => a.frozenSubtotal == null);
    if (unpriced.length > 0 && (resolveCompositionBasis(entry).compositions?.length ?? 0) > 0) {
      const live = entry.status === "ACTIVE" || entry.status === "PARKED";
      add(
        live ? "CRITICAL" : "WARN",
        "A12_ROOM_NOT_PRICED",
        tag,
        `${unpriced.map((a) => `Room ${a.room.roomNumber}`).join(", ")} handed out with no priced figures on a booking priced by the table — the night audit bills the flat rate ${money(D(entry.reservation?.frozenRate))} for it`,
      );
    }

    // A1 — stored balance vs the recompute rule (mirror of recomputeFolioOutstandingBalance).
    // Imported folios are their own class: the legacy importer brought the CHARGES across but
    // not the old system's payments, and pinned the balance to what legacy said (usually 0).
    // That is import shape, not corruption — but it means any future recompute on such a folio
    // (a correction, a payment event) would resurrect a phantom balance, so it is surfaced.
    const lineSum = sumMoney(lines.map((l) => l.amount));
    const inSum = sumMoney(payments.filter((p) => p.paymentDirection === "IN").map((p) => p.amount));
    const outSum = sumMoney(payments.filter((p) => p.paymentDirection === "OUT").map((p) => p.amount));
    const wo = woByFolio.get(folio.id) ?? ZERO;
    const gross = lineSum.sub(inSum).add(outSum).sub(wo);
    const derived = round2(gross.lt(0) ? ZERO : gross);
    const stored = D(folio.outstandingBalance);
    if (!near(stored, derived)) {
      if (isImported) {
        add("WARN", "A1_IMPORTED_UNBALANCED", tag, `stored ${money(stored)} vs recompute ${money(derived)} — legacy import carries charges without the old system's payments; a future recompute would flip this balance`);
      } else {
        add("CRITICAL", "A1_BALANCE_DRIFT", tag, `stored ${money(stored)} vs derived ${money(derived)} (lines ${money(lineSum)} − in ${money(inSum)} + out ${money(outSum)} − writeOffs ${money(wo)})`);
      }
    }
    // A2 — state vs money (system folios only; imported states mirror the legacy system's word).
    if (folio.state === "SETTLED" && !near(derived, ZERO) && !isImported) {
      add("CRITICAL", "A2_SETTLED_NONZERO", tag, `SETTLED but derived balance ${money(derived)}`);
    }
    if (folio.state === "LIVE" && (entry.status === "EXPIRED" || entry.status === "CANCELLED" || entry.status === "CLOSED")) {
      add("WARN", "A2_LIVE_ON_DEAD_ENTRY", tag, `folio LIVE while the entry is ${entry.status} — stranded ledger`);
    }
    // A3 — payments exceed charges (the max(0,·) clamp hides the credit). Normal for a
    // provisional folio holding an advance before any charge posts; worth eyes on a live or
    // sealed ledger, and a real leak on a dead entry (money came in, the stay never happened).
    if (gross.lt(-0.005)) {
      const isDead = entry.status === "EXPIRED" || entry.status === "CANCELLED";
      const sev: Severity = isDead ? "WARN" : "INFO";
      add(sev, "A3_PAYMENTS_EXCEED_CHARGES", tag, `payments exceed charges by ${money(gross.neg())}${folio.state === "PROVISIONAL" ? " (advance held, no charges yet — normal pre-stay)" : ""}${isDead ? " — the entry is dead; is a refund owed?" : ""}`);
    }

    // ── Companion structure ───────────────────────────────────────────────────────────────
    const charges = lines.filter((l) => classifyFolioLine(l) === "CHARGE");
    const companions = lines.filter((l) => classifyFolioLine(l) !== "CHARGE");
    // A correction's service charge and GST are posted in its own transaction, right after it, so they
    // take the next line numbers (2026-12-09: six corrections made in two seconds, when a package changed,
    // had each picked up the others' taxes under the old "posted within 5 seconds" match).
    const seqOf = (l: { id: string }) => {
      const m = /-L(\d+)$/.exec(l.id);
      return m ? Number(m[1]) : null;
    };
    const correctionOwnerOf = new Map<string, string>();
    {
      let last: { id: string } | null = null;
      const numbered = lines.filter((l) => seqOf(l) != null).sort((a, b) => seqOf(a)! - seqOf(b)!);
      for (const l of numbered) {
        if (l.description.startsWith(CORRECTION_LINE_PREFIX)) last = l;
        else if (isCorrectionCompanionDescription(l.description)) {
          if (last) correctionOwnerOf.set(l.id, last.id);
        } else last = null;
      }
    }
    for (const c of companions) {
      const r = companionRateFromDescription(c.description);
      if (r != null) rateHistogram.set(`${classifyFolioLine(c)} ${(r * 100).toFixed(2)}%`, (rateHistogram.get(`${classifyFolioLine(c)} ${(r * 100).toFixed(2)}%`) ?? 0) + 1);
    }

    // Family = charges grouped by (roomId, ymd, description) — the matching rule every reader uses.
    const familyKey = (roomId: string | null, day: string, desc: string) => `${roomId ?? "-"}|${day}|${desc}`;
    const chargeFamilies = new Map<string, { total: Prisma.Decimal; count: number }>();
    for (const ch of charges) {
      const k = familyKey(ch.roomId, ymd(ch.chargeDate), ch.description);
      const f = chargeFamilies.get(k) ?? { total: ZERO, count: 0 };
      f.total = f.total.add(D(ch.amount));
      f.count += 1;
      chargeFamilies.set(k, f);
    }
    // Companion sums per family — a family can legitimately hold several charge lines with the
    // SAME description on one day (two "water" posts), each with its own companions; only the
    // SUMS are well-defined, so the math check (A5) runs family-level, not per companion line.
    type FamTax = { sc: Prisma.Decimal; gst: Prisma.Decimal; scRate: number | null; gstRate: number | null; scCount: number; gstCount: number };
    const taxByFamily = new Map<string, FamTax>();
    for (const c of companions) {
      const isCorr = isCorrectionCompanionDescription(c.description);
      const base = companionBaseDescription(c.description);
      const kind = classifyFolioLine(c);
      if (isCorr) {
        // A correction companion names the ORIGINAL charge but is dated with the correction —
        // it must sit beside a correction row on the same room + date. Its MATH is covered by
        // the A6 family re-sum below.
        const hasCorrRow = charges.some(
          (ch) => (ch.roomId ?? null) === (c.roomId ?? null) && ymd(ch.chargeDate) === ymd(c.chargeDate) && ch.description.startsWith(CORRECTION_LINE_PREFIX),
        );
        if (!hasCorrRow) add("WARN", "A4_ORPHAN_COMPANION", tag, `correction companion "${c.description}" (${money(D(c.amount))}) has no correction row beside it`);
        continue;
      }
      if (base == null) {
        add("INFO", "A4_COMPANION_NO_BASE_NAMED", tag, `companion "${c.description}" names no base (legacy shape)`);
        continue;
      }
      const k = familyKey(c.roomId, ymd(c.chargeDate), base);
      if (!chargeFamilies.has(k)) {
        add("WARN", "A4_ORPHAN_COMPANION", tag, `${kind} companion for "${base}" on ${ymd(c.chargeDate)} — no such charge that day/room`);
        continue;
      }
      const t2 = taxByFamily.get(k) ?? { sc: ZERO, gst: ZERO, scRate: null, gstRate: null, scCount: 0, gstCount: 0 };
      const rate = companionRateFromDescription(c.description);
      if (kind === "SERVICE_CHARGE") {
        t2.sc = t2.sc.add(D(c.amount));
        t2.scRate = t2.scRate ?? rate;
        t2.scCount += 1;
      } else {
        t2.gst = t2.gst.add(D(c.amount));
        t2.gstRate = t2.gstRate ?? rate;
        t2.gstCount += 1;
      }
      taxByFamily.set(k, t2);
    }
    // A5 — family-level tax math at the rate the companions themselves state. Families whose
    // charge was CORRECTED are excluded here (A6 re-sums those including the correction lines).
    const correctedDescs = new Set(
      charges
        .filter((ch) => ch.description.startsWith(CORRECTION_LINE_PREFIX))
        .map((ch) => lines.find((l) => l.id === /^Correction for ([^:]+):/.exec(ch.description)?.[1]?.trim())?.description)
        .filter((x): x is string => !!x),
    );
    for (const [k, t2] of taxByFamily) {
      const [, , desc] = k.split("|");
      if (correctedDescs.has(desc)) continue;
      const fam = chargeFamilies.get(k)!;
      if (t2.scRate != null) {
        const expected = round2(fam.total.mul(t2.scRate));
        if (!near(t2.sc, expected, 0.01 * Math.max(1, t2.scCount))) {
          add("WARN", "A5_COMPANION_MATH", tag, `"${desc}": ΣSC ${money(t2.sc)} ≠ ${money(expected)} (base ${money(fam.total)} × ${(t2.scRate * 100).toFixed(2)}%)`);
        }
      }
      if (t2.gstRate != null) {
        const expected = round2(fam.total.add(t2.sc).mul(t2.gstRate));
        if (!near(t2.gst, expected, 0.011 * Math.max(1, t2.gstCount))) {
          add("WARN", "A5_COMPANION_MATH", tag, `"${desc}": ΣGST ${money(t2.gst)} ≠ ${money(expected)} (base+SC ${money(fam.total.add(t2.sc))} × ${(t2.gstRate * 100).toFixed(2)}%)`);
        }
      }
    }

    // A6 — corrected families re-sum: original + corrections + every tax line that names the original.
    const corrections = charges.filter((ch) => ch.description.startsWith(CORRECTION_LINE_PREFIX));
    const correctedIds = new Set(
      corrections.map((ch) => /^Correction for ([^:]+):/.exec(ch.description)?.[1]?.trim()).filter((x): x is string => !!x),
    );
    for (const origId of correctedIds) {
      const orig = lines.find((l) => l.id === origId);
      if (!orig) {
        add("WARN", "A6_CORRECTION_ORPHAN", tag, `correction references line ${origId} which is not on this folio`);
        continue;
      }
      const corrOfOrig = corrections.filter((ch) => ch.description.startsWith(`${CORRECTION_LINE_PREFIX}${origId}:`));
      const famNet = D(orig.amount).add(sumMoney(corrOfOrig.map((c) => c.amount)));
      // Each tax line tied to its own night (2026-12-09): every night of a stay is worded alike ("Night audit
      // room charge · Room 5051"), so matching on the wording alone summed every night's taxes against one
      // corrected night and warned on a correct bill. The charge's own taxes share its date; a correction's
      // share the correction's date and are posted with it.
      const taxLines = companions.filter((c) => {
        if (companionBaseDescription(c.description) !== orig.description || (c.roomId ?? null) !== (orig.roomId ?? null)) return false;
        if (!isCorrectionCompanionDescription(c.description)) return ymd(c.chargeDate) === ymd(orig.chargeDate);
        // Posted in the correction's own transaction, straight after it.
        const owner = correctionOwnerOf.get(c.id);
        if (owner) return corrOfOrig.some((k) => k.id === owner);
        // A line with no line number (none since 2026-09-09): a few milliseconds after it.
        return corrOfOrig.some((k) => ymd(k.chargeDate) === ymd(c.chargeDate) && c.postedAt.getTime() >= k.postedAt.getTime() && c.postedAt.getTime() - k.postedAt.getTime() < 5000);
      });
      const scSum = sumMoney(taxLines.filter((c) => classifyFolioLine(c) === "SERVICE_CHARGE").map((c) => c.amount));
      const gstSum = sumMoney(taxLines.filter((c) => classifyFolioLine(c) === "GST").map((c) => c.amount));
      // Rate: what the original's own companion states; families with no tax lines are exempt.
      const origSc = taxLines.find((c) => classifyFolioLine(c) === "SERVICE_CHARGE" && !isCorrectionCompanionDescription(c.description));
      const origGst = taxLines.find((c) => classifyFolioLine(c) === "GST" && !isCorrectionCompanionDescription(c.description));
      const famScRate = origSc ? companionRateFromDescription(origSc.description) : null;
      const famGstRate = origGst ? companionRateFromDescription(origGst.description) : null;
      const tol = 0.02 + 0.01 * corrOfOrig.length;
      if (famScRate != null && !near(scSum, round2(famNet.mul(famScRate)), tol)) {
        add("WARN", "A6_FAMILY_TAX", tag, `"${orig.description}" family: net ${money(famNet)} but ΣSC ${money(scSum)} ≠ ${money(round2(famNet.mul(famScRate)))}`);
      }
      if (famGstRate != null && !near(gstSum, round2(famNet.add(scSum).mul(famGstRate)), tol)) {
        add("WARN", "A6_FAMILY_TAX", tag, `"${orig.description}" family: net+SC ${money(famNet.add(scSum))} but ΣGST ${money(gstSum)} ≠ ${money(round2(famNet.add(scSum).mul(famGstRate)))}`);
      }
    }

    // A11 — a charge's own tax choice (2026-10-26). The FACT tested: a line that says it carries no
    // service charge (or no GST) has none naming it — its corrections' tax lines included — and a
    // line that says it carries one has one, unless that rate is 0 at the hotel.
    for (const ch of charges) {
      if (ch.withServiceCharge == null && ch.withGst == null) continue;
      if (ch.description.startsWith(CORRECTION_LINE_PREFIX)) continue;
      const named = companions.filter(
        (c) => companionBaseDescription(c.description) === ch.description && (c.roomId ?? null) === (ch.roomId ?? null),
      );
      const own = named.filter((c) => !isCorrectionCompanionDescription(c.description) && ymd(c.chargeDate) === ymd(ch.chargeDate));
      // Two charges of one description, room and day share their companions; judge the family only
      // when every member made the same choice.
      const fam = charges.filter((o) => o.description === ch.description && (o.roomId ?? null) === (ch.roomId ?? null) && ymd(o.chargeDate) === ymd(ch.chargeDate));
      const sameChoice = fam.every((o) => o.withServiceCharge === ch.withServiceCharge && o.withGst === ch.withGst);
      const scLines = named.filter((c) => classifyFolioLine(c) === "SERVICE_CHARGE");
      const gstLines = named.filter((c) => classifyFolioLine(c) === "GST");
      if (ch.withServiceCharge === false && sameChoice && scLines.some((c) => !D(c.amount).isZero())) {
        add("CRITICAL", "A11_TAX_CHOICE", tag, `"${ch.description}" (${ch.id}) was posted without service charge, yet ${money(sumMoney(scLines.map((c) => c.amount)))} of it is on the ledger`);
      }
      if (ch.withGst === false && sameChoice && gstLines.some((c) => !D(c.amount).isZero())) {
        add("CRITICAL", "A11_TAX_CHOICE", tag, `"${ch.description}" (${ch.id}) was posted without GST, yet ${money(sumMoney(gstLines.map((c) => c.amount)))} of it is on the ledger`);
      }
      if (ch.withServiceCharge === true && scRate > 0 && !own.some((c) => classifyFolioLine(c) === "SERVICE_CHARGE")) {
        add("WARN", "A11_TAX_CHOICE", tag, `"${ch.description}" (${ch.id}) was posted with service charge, but none names it`);
      }
      if (ch.withGst === true && gstRate > 0 && !own.some((c) => classifyFolioLine(c) === "GST")) {
        add("WARN", "A11_TAX_CHOICE", tag, `"${ch.description}" (${ch.id}) was posted with GST, but none names it`);
      }
    }

    // A7 — duplicate room nights (same day, same description, positive, not corrections).
    for (const [k, f] of chargeFamilies) {
      const [, day, desc] = k.split("|");
      const isRoom = charges.some((ch) => ch.description === desc && (ch.lineType === "ROOM_CHARGE" || ch.lineType === "STAY"));
      if (f.count > 1 && isRoom && f.total.gt(0) && !desc.startsWith(CORRECTION_LINE_PREFIX)) {
        add("WARN", "A7_DUPLICATE_NIGHT", tag, `"${desc}" posted ${f.count}× on ${day} (Σ ${money(f.total)})`);
      }
    }

    // A8 — sign anomalies.
    for (const ch of charges) {
      if (D(ch.amount).lt(0) && ch.lineType !== "CREDIT_NOTE" && !ch.description.startsWith(CORRECTION_LINE_PREFIX)) {
        add("WARN", "A8_NEGATIVE_CHARGE", tag, `negative ${ch.lineType} "${ch.description}" ${money(D(ch.amount))}`);
      }
    }
    for (const c of companions) {
      if (D(c.amount).lt(0) && !isCorrectionCompanionDescription(c.description)) {
        add("WARN", "A8_NEGATIVE_COMPANION", tag, `negative non-correction companion "${c.description}" ${money(D(c.amount))}`);
      }
    }

    // A9/A10 — what the DOCUMENTS print, read through the very ledger view the master bill, the
    // tax invoice and the final-invoice email print from (2026-10-26). This check used to carry
    // its own copy of the view's rule; when the view went wrong (room nights taxed a second time
    // because the per-booking audit leaves no run stamp) the copy went wrong with it and the audit
    // stayed quiet. Reading the real view means a document that disagrees with the ledger is seen.
    const view = buildFolioLedgerView({
      lines: lines.map((l) => ({ ...l, room: null })),
      payments,
      invoiceBucket: null,
      primaryModel: folio.billingModel,
      gstRate,
      svcRate: scRate,
    });
    const ledgerBilled = sumMoney(lines.map((l) => l.amount));
    const printedOver = view.ladder.total.sub(ledgerBilled);
    // The fact itself, not a copy of the rule: a room night whose own SC/GST lines are on the
    // ledger (a companion names it — same room, same night, its description) must never be taxed
    // again at render. Comparing totals alone cannot tell such a night from a genuinely old one.
    const namedByCompanion = new Set(
      companions.flatMap((c) => {
        const base = companionBaseDescription(c.description);
        return base ? [`${c.roomId ?? ""}|${ymd(c.chargeDate)}|${base}`] : [];
      }),
    );
    const taxedTwice = view.charges.filter(
      (c) => c.legacyTaxAtRender && namedByCompanion.has(`${c.line.roomId ?? ""}|${ymd(c.line.chargeDate)}|${c.line.description}`),
    );
    if (taxedTwice.length > 0) {
      add(
        "CRITICAL",
        "A10_TAXED_TWICE",
        tag,
        `${taxedTwice.length} room night(s) carry their SC/GST on the ledger AND the bills add it again — the bills print ${money(view.ladder.total)} against a ledger of ${money(ledgerBilled)}`,
      );
    } else if (!near(view.ladder.total, ledgerBilled)) {
      const legacyOnly = view.legacyRoomNet.gt(0) && near(printedOver, view.legacyServiceCharge.add(view.legacyGst));
      if (legacyOnly) {
        // Room nights audited before the night audit wrote tax lines: the documents add their
        // SC/GST at render, as they always have. Old folios only.
        legacyTaxTotal = legacyTaxTotal.add(printedOver);
        legacyFolios += 1;
        const activeGap = entry.status === "ACTIVE" && (folio.state === "LIVE" || folio.state === "OUTSTANDING");
        add(
          activeGap ? "WARN" : "INFO",
          "A10_LEGACY_RENDER_TAX",
          tag,
          `room nights net ${money(view.legacyRoomNet)} — documents add SC ${money(view.legacyServiceCharge)} + GST ${money(view.legacyGst)} at render that the ledger/balance never charged${payments.length ? ` (folio HAS payments: printed total − payments ≠ payable)` : ""}`,
        );
      } else {
        add(
          "CRITICAL",
          "A10_DOCUMENT_NOT_LEDGER",
          tag,
          `the bills print ${money(view.ladder.total)} but the ledger holds ${money(ledgerBilled)} (${printedOver.gt(0) ? "+" : ""}${money(printedOver)})`,
        );
      }
    }
    const auditRunsWithCompanions = new Set(companions.map((l) => l.nightAuditRecordId).filter((id): id is string => !!id));
    const stampedUntaxed = charges.filter(
      (l) => (l.lineType === "ROOM_CHARGE" || l.lineType === "STAY") && !!l.nightAuditRecordId && !auditRunsWithCompanions.has(l.nightAuditRecordId),
    ).length;
    if (stampedUntaxed > 0 && entry.status === "ACTIVE" && (folio.state === "LIVE" || folio.state === "OUTSTANDING")) {
      add("WARN", "A9_UNTAXED_ACTIVE_ROOM", tag, `${stampedUntaxed} audit-stamped room line(s) with no SC/GST companions on an active folio — backfill gap`);
    }

    // B — payments.
    for (const p of payments) {
      if (D(p.amount).lte(0)) add("CRITICAL", "B1_NONPOSITIVE_PAYMENT", tag, `payment ${p.id} ${p.paymentDirection} ${money(D(p.amount))}`);
    }
    if (outSum.gt(inSum.add(0.005))) add("WARN", "B2_REFUND_EXCEEDS_RECEIPTS", tag, `OUT ${money(outSum)} > IN ${money(inSum)}`);

    // C — frozen layer.
    const frozenComp = frozenCompositionByRoom([entry.reservation?.frozenCommercialTerms ?? null]);
    for (const a of entry.roomAssignments ?? []) {
      if (a.frozenSubtotal == null) continue;
      const sub = D(a.frozenSubtotal);
      const roomNo = a.room?.roomNumber ?? a.roomId.slice(0, 6);
      // The row split as the night audit splits it: the room line and the meal-plan line.
      const rowNights = a.startDate && a.endDate ? Math.max(1, Math.round((a.endDate.getTime() - a.startDate.getTime()) / 86_400_000)) : null;
      const split = splitFrozenRow({ roomId: a.roomId, rowSubtotal: sub, rowNights, composition: frozenComp.get(a.roomId) });
      if (a.frozenTotal != null) {
        const total = D(a.frozenTotal);
        const scOn = a.isFoc ? false : a.serviceChargeApplies !== false;
        const gstOn = a.isFoc ? false : a.gstApplies !== false;
        const flagged = round2(sub.mul(scOn ? 1 + scRate : 1).mul(gstOn ? 1 + gstRate : 1));
        const posted = split
          ? (() => {
              const t = roomStayTax({
                accommodation: split.accommodation,
                meals: split.meals,
                nights: split.nights,
                rule: { serviceChargeApplies: scOn, gstApplies: gstOn, serviceChargeRate: scRate, gstRate },
              });
              return sub.add(t.serviceCharge).add(t.gst);
            })()
          : null;
        const eras = [
          ...(posted ? [{ label: "as the night audit posts it", v: posted }] : []),
          { label: "flags@current rates", v: flagged },
          { label: "net only (pre-tax era)", v: round2(sub) },
          { label: "SC only (GST-off era)", v: round2(sub.mul(1 + scRate)) },
        ];
        const hit = eras.find((e) => near(total, e.v, 0.02));
        if (!hit) {
          add("WARN", "C1_FROZEN_TOTAL_MATH", `${entry.id} ${a.id}`, `room ${roomNo}: frozenTotal ${money(total)} matches no rule from frozenSubtotal ${money(sub)} (flags→${money(flagged)})`);
        } else if (hit.label !== "flags@current rates" && hit.label !== "as the night audit posts it") {
          add("INFO", "C1_FROZEN_ERA", `${entry.id} ${a.id}`, `room ${roomNo}: frozenTotal ${money(total)} = ${hit.label}`);
        }
      }
      if (a.startDate == null || a.endDate == null) {
        add("INFO", "C4_NULL_DATED_FROZEN_ROW", `${entry.id} ${a.id}`, `room ${roomNo}: frozenSubtotal ${money(sub)} on a row with ${a.startDate == null ? "null startDate" : ""}${a.endDate == null ? " null endDate" : ""} — audit falls back to frozenRate for it`);
        continue;
      }
      // C2 — audited per-night room posts vs the frozen room line's share of that night (since
      // 2026-09-11 the meals are their own line, so the room line is the accommodation part; since
      // 2026-11-10 the last night takes what the even shares leave).
      const nights = Math.max(1, Math.round((a.endDate.getTime() - a.startDate.getTime()) / 86_400_000));
      const roomPart = split ? split.accommodation : sub;
      const auditPosts = charges.filter((l) => l.lineType === "ROOM_CHARGE" && l.nightAuditRecordId && l.roomId === a.roomId && l.chargeDate >= a.startDate! && l.chargeDate < a.endDate!);
      // An apartment (2026-11-25): its rent is posted period by period, each on the period's first
      // night, at the period's own figure — not a share every night.
      const rent = frozenComp.get(a.roomId)?.rent ?? null;
      if (rent) {
        for (const p of auditPosts) {
          const period = rent.periods.find((x) => x.from === ymd(p.chargeDate));
          if (!period || !near(D(p.amount), D(period.net), 0.005)) {
            add("WARN", "C2_RENT_VS_FROZEN", `${entry.id} ${a.id}`, `room ${roomNo} ${ymd(p.chargeDate)}: posted ${money(D(p.amount))} where the rent ${period ? `for the period is ${money(D(period.net))}` : "posts nothing"}`);
          }
        }
        const roomLines = charges.filter((l) => l.lineType === "ROOM_CHARGE" && l.roomId === a.roomId);
        if (sumMoney(roomLines.map((l) => l.amount)).gt(sub.add(0.05))) {
          add("WARN", "C2_OVERPOSTED_ROOM", `${entry.id} ${a.id}`, `room ${roomNo}: Σ rent on the bill ${money(sumMoney(roomLines.map((l) => l.amount)))} exceeds frozenSubtotal ${money(sub)}`);
        }
        continue;
      }
      // A night as it stands on the bill: its line and that line's own corrections (2026-12-09 — a package
      // changed in house corrects each night already charged; the record then holds the new figure).
      const netOf = (l: { id: string; amount: Prisma.Decimal | number | string }) =>
        D(l.amount).add(sumMoney(charges.filter((c) => c.description.startsWith(`${CORRECTION_LINE_PREFIX}${l.id}:`)).map((c) => c.amount)));
      for (const p of auditPosts) {
        const index = Math.round((p.chargeDate.getTime() - a.startDate.getTime()) / 86_400_000);
        const perNight = shareForNight(roomPart, nights, index);
        // A room posted with its meals inside it (audited before 2026-09-11) reads against the whole.
        const whole = round2(sub.div(nights));
        const net = netOf(p);
        const reads = (v: Prisma.Decimal) => near(v, perNight, 0.02) || near(v, whole, 0.02);
        if (!reads(D(p.amount)) && !reads(net)) {
          add("WARN", "C2_AUDIT_VS_FROZEN", `${entry.id} ${a.id}`, `room ${roomNo} night ${ymd(p.chargeDate)}: posted ${money(D(p.amount))} vs the room line's share ${money(perNight)} (${money(roomPart)}/${nights})`);
        }
      }
      if (sumMoney(auditPosts.map((p) => p.amount)).gt(sub.add(0.05)) && sumMoney(auditPosts.map(netOf)).gt(sub.add(0.05))) {
        add("WARN", "C2_OVERPOSTED_ROOM", `${entry.id} ${a.id}`, `room ${roomNo}: Σ audited ${money(sumMoney(auditPosts.map(netOf)))} exceeds frozenSubtotal ${money(sub)}`);
      }
    }

    // D — night coverage for completed, system-produced stays.
    const completed = entry.currentStage === "S8" || entry.currentStage === "S9" || entry.status === "CLOSED";
    if (completed && entry.reservation && !isImported && lines.length > 0) {
      const start = entry.reservation.frozenCheckInDate;
      const end = effectiveCheckOutDate(entry) ?? entry.reservation.frozenCheckOutDate;
      const covered = new Set(charges.filter((l) => l.lineType === "ROOM_CHARGE" || l.lineType === "STAY").map((l) => ymd(l.chargeDate)));
      // An apartment's rent line covers every night of its period (2026-11-25).
      for (const [roomId, c] of frozenComp) {
        for (const period of c.rent?.periods ?? []) {
          if (!charges.some((l) => l.lineType === "ROOM_CHARGE" && l.roomId === roomId && ymd(l.chargeDate) === period.from)) continue;
          for (let t = Date.parse(`${period.from}T00:00:00Z`); t < Date.parse(`${period.to}T00:00:00Z`); t += 86_400_000) covered.add(ymd(new Date(t)));
        }
      }
      const missing: string[] = [];
      for (let t = start.getTime(); t < end.getTime(); t += 86_400_000) {
        const day = ymd(new Date(t));
        if (!covered.has(day)) missing.push(day);
      }
      if (missing.length) add("WARN", "D1_NIGHT_UNBILLED", tag, `stay ${ymd(start)}→${ymd(end)}: no room charge for ${missing.join(", ")}`);
    }

    // H tallies.
    const t = tally.get(folio.state) ?? { count: 0, billed: ZERO, paidIn: ZERO, paidOut: ZERO, outstanding: ZERO };
    t.count += 1;
    t.billed = t.billed.add(lineSum);
    t.paidIn = t.paidIn.add(inSum);
    t.paidOut = t.paidOut.add(outSum);
    t.outstanding = t.outstanding.add(stored);
    tally.set(folio.state, t);
  }

  // ── E — interim requests & invoices ────────────────────────────────────────────────────
  const requests = await prisma.interimPaymentRequest.findMany();
  const invoiceIds = new Set((await prisma.invoice.findMany({ select: { id: true } })).map((i) => i.id));
  const interimInvoices = await prisma.invoice.findMany({ where: { invoiceType: "INTERIM" } });
  const invoiceById = new Map(interimInvoices.map((i) => [i.id, i]));
  for (const r of requests) {
    const rTag = `${r.id} (${r.kind} ${r.state}, ${r.entryId})`;
    const ask = r.askMode === "PERCENT" ? round2(D(r.projectedTotal).mul(D(r.askValue)).div(100)) : D(r.askValue);
    const expectedDue = round2(ask.sub(D(r.receivedAtRequest)).lt(0) ? ZERO : ask.sub(D(r.receivedAtRequest)));
    const due = D(r.dueNow);
    if (due.gt(expectedDue.add(0.02))) {
      add("WARN", "E2_DUE_EXCEEDS_ASK", rTag, `dueNow ${money(due)} > ask ${money(ask)} − received ${money(D(r.receivedAtRequest))}`);
    } else if (!near(due, expectedDue, 0.02)) {
      add("INFO", "E2_DUE_CAPPED", rTag, `dueNow ${money(due)} < ask−received ${money(expectedDue)} (capped at what the stay can still owe)`);
    }
    if (r.invoiceId) {
      const inv = invoiceById.get(r.invoiceId);
      if (!inv) add("WARN", "E1_INTERIM_INVOICE_MISSING", rTag, `invoiceId ${r.invoiceId} not found among INTERIM invoices`);
      else if (inv.totalAmount != null && !near(D(inv.totalAmount), due, 0.01)) {
        add("WARN", "E1_INTERIM_AMOUNT", rTag, `invoice ${inv.id} totalAmount ${money(D(inv.totalAmount))} ≠ request dueNow ${money(due)}`);
      }
    }
    if (r.state === "PAID") {
      const linked = await prisma.paymentRecord.aggregate({ where: { interimPaymentRequestId: r.id, paymentDirection: "IN" }, _sum: { amount: true } });
      if (D(linked._sum.amount).lt(due.sub(0.01))) {
        add("WARN", "E3_PAID_UNBACKED", rTag, `state PAID but linked payments ${money(D(linked._sum.amount))} < dueNow ${money(due)}`);
      }
    }
  }
  const allInvoices = await prisma.invoice.findMany({ select: { id: true, invoiceType: true, state: true, totalAmount: true, supersededById: true } });
  for (const inv of allInvoices) {
    if (inv.totalAmount != null && D(inv.totalAmount).lt(0)) add("WARN", "E4_NEGATIVE_INVOICE", inv.id, `${inv.invoiceType} totalAmount ${money(D(inv.totalAmount))}`);
    if (inv.supersededById && !invoiceIds.has(inv.supersededById)) add("WARN", "E4_BROKEN_SUPERSEDE", inv.id, `supersededById ${inv.supersededById} does not exist`);
  }

  // E5 — a room's own tax invoice (2026-12-03). Tested on what is stored, not on the rule that chose the
  // lines: no ledger line is on two tax invoices in force, a room's invoice lists only its own room's
  // lines and payments, and its total is what those lines add up to.
  const roomInvoices = await prisma.invoice.findMany({
    where: { invoiceType: "FINAL", state: { not: "SUPERSEDED" }, roomId: { not: null } },
    select: { id: true, folioId: true, roomId: true, folioLineIds: true, paymentIds: true, totalAmount: true },
  });
  if (roomInvoices.length) {
    const onRoomInvoice = new Map<string, string>();
    const folioLinesOf = new Map<string, Map<string, { roomId: string | null; amount: Prisma.Decimal }>>();
    for (const inv of roomInvoices) {
      if (!folioLinesOf.has(inv.folioId)) {
        const ls = await prisma.folioLine.findMany({ where: { folioId: inv.folioId }, select: { id: true, roomId: true, amount: true } });
        folioLinesOf.set(inv.folioId, new Map(ls.map((l) => [l.id, { roomId: l.roomId, amount: l.amount }])));
      }
      const lines = folioLinesOf.get(inv.folioId)!;
      let total = ZERO;
      for (const id of inv.folioLineIds) {
        const l = lines.get(id);
        if (!l) {
          add("CRITICAL", "E5_ROOM_INVOICE_LINE_MISSING", inv.id, `lists line ${id}, which is not on its bill`);
          continue;
        }
        if (l.roomId !== inv.roomId) add("CRITICAL", "E5_ROOM_INVOICE_WRONG_ROOM", inv.id, `lists line ${id}, which is not on its room`);
        const other = onRoomInvoice.get(id);
        if (other) add("CRITICAL", "E5_LINE_ON_TWO_INVOICES", inv.id, `line ${id} is also on ${other}`);
        onRoomInvoice.set(id, inv.id);
        total = total.add(D(l.amount));
      }
      if (inv.totalAmount != null && !near(D(inv.totalAmount), total, 0.005)) {
        add("CRITICAL", "E5_ROOM_INVOICE_TOTAL", inv.id, `total ${money(D(inv.totalAmount))} ≠ its lines ${money(total)}`);
      }
      if (inv.paymentIds.length) {
        const pays = await prisma.paymentRecord.findMany({ where: { id: { in: inv.paymentIds } }, select: { id: true, roomId: true, folioId: true } });
        for (const p of pays) if (p.roomId !== inv.roomId || p.folioId !== inv.folioId) add("CRITICAL", "E5_ROOM_INVOICE_WRONG_ROOM", inv.id, `lists payment ${p.id}, which is not for its room`);
      }
    }
    // The booking's own invoices printed so far: none of their charges is on a room's own.
    const bookingLines = await prisma.invoiceLine.findMany({
      where: { folioLineId: { in: [...onRoomInvoice.keys()] }, invoice: { invoiceType: "FINAL", state: { not: "SUPERSEDED" }, roomId: null } },
      select: { folioLineId: true, invoiceId: true },
    });
    for (const bl of bookingLines) add("CRITICAL", "E5_LINE_ON_TWO_INVOICES", bl.invoiceId, `line ${bl.folioLineId} is also on ${onRoomInvoice.get(bl.folioLineId!)}`);
  }

  // ── F — cross-links ─────────────────────────────────────────────────────────────────────
  const folioIds = new Set(entries.map((e) => e.folio?.id).filter((x): x is string => !!x));
  for (const ce of await prisma.creditExtensionCeilingRecord.findMany()) {
    if (!folioIds.has(ce.folioId)) add("WARN", "F1_CREDIT_EXT_ORPHAN", ce.id, `folioId ${ce.folioId} has no folio (ceiling ${money(D(ce.ceilingAmount))})`);
  }
  const reqIds = new Set(requests.map((r) => r.id));
  for (const p of await prisma.paymentRecord.findMany({ where: { interimPaymentRequestId: { not: null } }, select: { id: true, interimPaymentRequestId: true } })) {
    if (!reqIds.has(p.interimPaymentRequestId!)) add("WARN", "F2_PAYMENT_REQ_ORPHAN", p.id, `interimPaymentRequestId ${p.interimPaymentRequestId} has no request`);
  }

  // ── G — billing-summary reconciliation for ACTIVE entries with a folio ─────────────────
  for (const entry of entries.filter((e) => e.status === "ACTIVE" && e.folio)) {
    try {
      const s = await buildEntryBillingSummary(prisma, entry.id);
      const fb = s.folio;
      if (!fb) continue;
      const myLines = sumMoney((entry.folio!.lines ?? []).map((l) => l.amount));
      if (fb.billedSoFar != null && !near(D(fb.billedSoFar), myLines, 0.01)) {
        add("WARN", "G1_SUMMARY_BILLED", entry.id, `billing-summary billedSoFar ${fb.billedSoFar} ≠ Σ lines ${money(myLines)}`);
      }
      if (fb.chargeBreakdown && fb.billedSoFar != null && Math.abs(fb.chargeBreakdown.total - fb.billedSoFar) > 0.01) {
        add("WARN", "G2_SUMMARY_BREAKDOWN", entry.id, `base+SC+GST ${fb.chargeBreakdown.total} ≠ billedSoFar ${fb.billedSoFar}`);
      }
      if (fb.perRoomCharges && fb.billedSoFar != null) {
        const buckets = fb.perRoomCharges.reduce((s2, r) => s2 + r.charges, 0) + (fb.unassignedCharges?.charges ?? 0);
        if (Math.abs(buckets - fb.billedSoFar) > 0.01) add("WARN", "G3_SUMMARY_BUCKETS", entry.id, `per-room+unassigned ${buckets.toFixed(2)} ≠ billedSoFar ${fb.billedSoFar}`);
        for (const r of fb.perRoomCharges) {
          if (Math.abs(r.base + r.serviceCharge + r.gst - r.charges) > 0.01) {
            add("WARN", "G4_SUMMARY_ROOM_SPLIT", entry.id, `room ${r.roomNumber}: base+SC+GST ${(r.base + r.serviceCharge + r.gst).toFixed(2)} ≠ charges ${r.charges}`);
          }
        }
      }
    } catch (e) {
      add("WARN", "G0_SUMMARY_ERROR", entry.id, `buildEntryBillingSummary threw: ${(e as Error).message}`);
    }
  }

  // ── Report ──────────────────────────────────────────────────────────────────────────────
  // A13 — a payment deleted is gone (2026-11-05): the history says so, and no row still counts it.
  const deletedPayments = await prisma.traceEvent.findMany({ where: { eventType: "FOLIO.PAYMENT_DELETED" }, select: { entityId: true, entryId: true } });
  if (deletedPayments.length) {
    const stillThere = await prisma.paymentRecord.findMany({ where: { id: { in: deletedPayments.map((t) => t.entityId) } }, select: { id: true, amount: true } });
    for (const row of stillThere) {
      const entryId = deletedPayments.find((t) => t.entityId === row.id)?.entryId ?? "?";
      add("CRITICAL", "A13_DELETED_PAYMENT_STILL_COUNTED", `${row.id} (${entryId})`, `recorded as deleted, yet ${money(D(row.amount))} still counts as received`);
    }
  }

  // A14 — a refund's record against the money itself (2026-11-05): one recorded has its money-out row
  // for the same figure on the same bill, and one waiting never asks for more than the bill holds.
  const refundRows = await prisma.refundRequest.findMany({ include: { entry: { select: { currentStage: true, status: true } } } });
  for (const r of refundRows) {
    const subject = `${r.id} (${r.entryId})`;
    if (r.status === "REFUNDED") {
      const out = r.paymentRecordId ? await prisma.paymentRecord.findUnique({ where: { id: r.paymentRecordId } }) : null;
      if (!out || out.folioId !== r.folioId || out.paymentDirection !== "OUT" || !D(out.amount).eq(D(r.refundedAmount ?? 0))) {
        add("CRITICAL", "A14_REFUND_RECORD", subject, `recorded as refunded ${money(D(r.refundedAmount ?? 0))}, but no money-out row on the bill says so`);
      }
    }
    if (r.status === "WAITING") {
      const [paidIn, paidOut] = await Promise.all([
        prisma.paymentRecord.aggregate({ where: { folioId: r.folioId, paymentDirection: "IN" }, _sum: { amount: true } }),
        prisma.paymentRecord.aggregate({ where: { folioId: r.folioId, paymentDirection: "OUT" }, _sum: { amount: true } }),
      ]);
      const held = D(paidIn._sum.amount ?? 0).sub(D(paidOut._sum.amount ?? 0));
      if (D(r.amountAsked).gt(held)) add("CRITICAL", "A14_REFUND_RECORD", subject, `waiting to refund ${money(D(r.amountAsked))}, but the bill holds ${money(held)}`);
      if (r.entry.status === "ACTIVE" && ["S7", "S8", "S9"].includes(r.entry.currentStage)) {
        add("CRITICAL", "A14_REFUND_RECORD", subject, `waiting to refund on a booking past check-in (${r.entry.currentStage}), whose bill reads this money as its own`);
      }
    }
  }

  // A15 (2026-11-09): a trip's money is counted once. A payment for the trip can cover one stay's
  // advance from another stay's bill, so across the live stays what still reads short can never be
  // less than what the trip was asked and does not hold.
  const tripPaid = await prisma.paymentRecord.findMany({ where: { paidForTrip: true }, select: { folio: { select: { entry: { select: { inquiryId: true } } } } } });
  for (const inquiryId of new Set(tripPaid.map((p) => p.folio.entry.inquiryId))) {
    const stays = await prisma.entry.findMany({ where: { inquiryId, status: { in: ["ACTIVE", "PARKED"] } }, select: { id: true, folio: { select: { id: true } } } });
    let asked = D(0), held = D(0), short = D(0);
    for (const st of stays) {
      if (!st.folio) continue;
      const ev = await evaluateAdvancePaymentCondition(prisma, { entryId: st.id, folioId: st.folio.id });
      asked = asked.add(D(ev.requiredAmount));
      held = held.add(D(ev.totalReceived));
      short = short.add(D(ev.shortfall));
    }
    if (short.lt(asked.sub(held).sub(D(0.005)))) {
      add("CRITICAL", "A15_TRIP_MONEY_COUNTED_TWICE", inquiryId, `the stays read ${money(short)} short, but the trip was asked ${money(asked)} and holds ${money(held)}`);
    }
  }

  // A17 (2026-11-10): a quotation's total is what its rooms' own totals add up to. The rooms are
  // what the night audit bills (each frozen row takes its room's total), so a total that is not
  // their sum quotes the guest a figure the bill will not come to. WARN on a quotation still in
  // play on a live booking, INFO otherwise.
  const quotes = await prisma.quotation.findMany({
    select: { id: true, state: true, totalAmount: true, commercialTerms: true, entry: { select: { status: true } } },
  });
  for (const q of quotes) {
    const ct = (q.commercialTerms as { compositionTotals?: { total?: number; perRoom?: Array<{ total?: number }> } } | null)?.compositionTotals;
    if (!ct?.perRoom?.length || ct.total == null) continue;
    const rooms = sumMoney(ct.perRoom.map((r) => D(r.total ?? 0)));
    if (rooms.eq(D(ct.total))) continue;
    const live = ["ACTIVE", "PARKED"].includes(String(q.entry?.status)) && ["DRAFT", "SENT", "ACCEPTED"].includes(String(q.state));
    add(live ? "WARN" : "INFO", "A17_QUOTE_NOT_ITS_ROOMS", q.id, `total ${money(D(ct.total))}, its rooms add up to ${money(rooms)} (${q.state})`);
  }

  // A16 (2026-11-09): money moved between a trip's stays moves no money. Each reference is exactly one
  // money-out row and one money-in row of the same amount.
  const moved = await prisma.paymentRecord.findMany({ where: { tripTransferRef: { not: null } }, select: { tripTransferRef: true, paymentDirection: true, amount: true } });
  const moveRows = new Map<string, typeof moved>();
  for (const m of moved) moveRows.set(m.tripTransferRef!, [...(moveRows.get(m.tripTransferRef!) ?? []), m]);
  for (const [ref, pair] of moveRows) {
    const out = pair.filter((x) => x.paymentDirection === "OUT"), inn = pair.filter((x) => x.paymentDirection === "IN");
    if (out.length !== 1 || inn.length !== 1 || !D(out[0].amount).eq(D(inn[0].amount))) {
      add("CRITICAL", "A16_TRIP_MOVE_UNBALANCED", ref, `${out.length} out and ${inn.length} in, which do not balance`);
    }
  }

  // A18 (2026-11-24): the agency's money recorded for a voucher is the voucher's own amount, on a
  // voucher. It is never a payment on the guest's bill — the voucher already counted there.
  // A voucher made to cover less by a correction after settlement (2026-11-26) is owed less those.
  const reductions = await prisma.paymentRecord.findMany({
    where: { voucherReducedId: { not: null } },
    select: { id: true, folioId: true, amount: true, paymentDirection: true, paymentMethod: true, voucherReducedId: true, createdAt: true },
  });
  const reducedBy = new Map<string, Prisma.Decimal>();
  for (const r of reductions) reducedBy.set(r.voucherReducedId!, (reducedBy.get(r.voucherReducedId!) ?? D(0)).add(D(r.amount)));
  const collections = await prisma.voucherCollection.findMany({
    select: { id: true, amount: true, recordedAt: true, paymentRecord: { select: { id: true, amount: true, paymentMethod: true, paymentDirection: true } } },
  });
  const collectedAt = new Map(collections.map((c) => [c.paymentRecord.id, c.recordedAt]));
  for (const c of collections) {
    const p = c.paymentRecord;
    const owed = D(p.amount).sub(reducedBy.get(p.id) ?? D(0));
    if (p.paymentMethod !== "VOUCHER" || p.paymentDirection !== "IN") {
      add("CRITICAL", "A18_VOUCHER_MONEY", p.id, `voucher money recorded against a ${p.paymentDirection} ${p.paymentMethod ?? "?"} payment, not a voucher`);
    } else if (!D(c.amount).eq(owed)) {
      add("CRITICAL", "A18_VOUCHER_MONEY", p.id, `voucher ${money(owed)} still covered but ${money(D(c.amount))} recorded as received for it`);
    }
  }
  // A19 (2026-11-26): a voucher made to cover less points at a voucher on the same bill, is never
  // more than the voucher, and comes before the agency's money for it — once the agency has paid,
  // a correction is a refund to the agency, not a smaller voucher.
  const voucherIds = [...new Set(reductions.map((r) => r.voucherReducedId!))];
  const vouchers = voucherIds.length
    ? await prisma.paymentRecord.findMany({ where: { id: { in: voucherIds } }, select: { id: true, folioId: true, amount: true, paymentDirection: true, paymentMethod: true } })
    : [];
  const voucherOf = new Map(vouchers.map((v) => [v.id, v]));
  for (const r of reductions) {
    const v = voucherOf.get(r.voucherReducedId!);
    if (r.paymentDirection !== "OUT" || r.paymentMethod !== "VOUCHER") {
      add("CRITICAL", "A19_VOUCHER_REDUCED", r.id, `a voucher reduction recorded as ${r.paymentDirection} ${r.paymentMethod ?? "?"}`);
    } else if (!v || v.paymentDirection !== "IN" || v.paymentMethod !== "VOUCHER") {
      add("CRITICAL", "A19_VOUCHER_REDUCED", r.id, `reduces ${r.voucherReducedId}, which is not a voucher`);
    } else if (v.folioId !== r.folioId) {
      add("CRITICAL", "A19_VOUCHER_REDUCED", r.id, `reduces a voucher on another bill (${v.folioId})`);
    } else if ((reducedBy.get(v.id) ?? D(0)).gt(D(v.amount))) {
      add("CRITICAL", "A19_VOUCHER_REDUCED", v.id, `reduced by ${money(reducedBy.get(v.id)!)}, more than the voucher's ${money(D(v.amount))}`);
    } else if (collectedAt.has(v.id) && collectedAt.get(v.id)! < r.createdAt) {
      add("CRITICAL", "A19_VOUCHER_REDUCED", r.id, `reduced after the agency's money for it was recorded — that is a refund to the agency`);
    }
  }

  // A20 (2026-11-27): an apartment's extra bed is charged by the night audit from its record — each
  // line on a night the record covers, once, at the record's rate × beds. A line whose record is gone
  // (taken off the night it started) or whose night the record no longer covers (ended that night)
  // must have been put right to nothing.
  const bedLines = await prisma.folioLine.findMany({
    where: { description: { startsWith: "Night audit apartment extra bed" } },
    select: { id: true, folioId: true, amount: true, chargeDate: true, description: true, folio: { select: { entryId: true } } },
  });
  if (bedLines.length) {
    const beds = await prisma.apartmentExtraBed.findMany({ select: { id: true, entryId: true, beds: true, ratePerBed: true, fromDate: true, toDate: true } });
    const corrections = await prisma.folioLine.findMany({
      where: { OR: bedLines.map((l) => ({ description: { startsWith: `Correction for ${l.id}:` } })) },
      select: { description: true, amount: true },
    });
    const correctedBy = new Map<string, Prisma.Decimal>();
    for (const c of corrections) {
      const id = c.description.slice("Correction for ".length).split(":")[0];
      correctedBy.set(id, (correctedBy.get(id) ?? D(0)).add(D(c.amount)));
    }
    const seen = new Set<string>();
    for (const l of bedLines) {
      const tail = l.description.split(" · ").pop() ?? "";
      const rec = beds.find((b) => b.entryId === l.folio?.entryId && b.id.startsWith(tail));
      const net = D(l.amount).add(correctedBy.get(l.id) ?? D(0));
      const night = l.chargeDate?.getTime() ?? 0;
      const covered = !!rec && rec.fromDate.getTime() <= night && night < rec.toDate.getTime();
      if (!covered) {
        if (!net.eq(0)) add("CRITICAL", "A20_APARTMENT_BED", l.id, `a bed line of ${money(net)} on a night no extra bed record covers`);
        continue;
      }
      const key = `${rec!.id}|${night}`;
      if (seen.has(key)) add("CRITICAL", "A20_APARTMENT_BED", l.id, `the bed of ${rec!.id.slice(0, 8)} charged twice on ${l.chargeDate?.toISOString().slice(0, 10)}`);
      seen.add(key);
      const want = round2(D(rec!.ratePerBed).mul(rec!.beds));
      if (!D(l.amount).eq(want)) add("CRITICAL", "A20_APARTMENT_BED", l.id, `${money(D(l.amount))} posted for ${rec!.beds} bed(s) at ${money(D(rec!.ratePerBed))} — ${money(want)} expected`);
    }
  }

  // A21 / A22 (2026-11-28, TEST-ED-LE4-ENT): a room that left the stay (taken off, or leaving early,
  // the rest staying) must leave the booking's plan with its guests. When it did not, the stay
  // extension read the room as still the guests' and moved its guests — who had gone — into two
  // new rooms, priced for three more nights.
  //   A21 (WARN): in house, the plan (the newest sealed pick) names a room on a night none of the
  //       booking's rows hold — the next change would copy it back.
  //   A22 (CRITICAL): on a night of the stay, the rooms the booking holds carry more guests than
  //       the party less the guests of rooms that left — guests charged for who are not there.
  {
    const inHouse = await prisma.entry.findMany({
      where: { status: "ACTIVE", currentStage: { in: ["S7", "S8"] } },
      select: {
        id: true,
        adultCount: true,
        childAges: true,
        guestCount: true,
        checkInDate: true,
        checkOutDate: true,
        actualCheckOutDate: true,
        reservation: { select: { frozenCheckInDate: true, frozenCheckOutDate: true, frozenCommercialTerms: true } },
        roomAssignments: { select: { roomId: true, startDate: true, endDate: true, room: { select: { roomNumber: true } } } },
        roomDepartures: { where: { state: { in: ["LEFT", "SCHEDULED"] } }, select: { roomId: true, roomNumber: true, departureDate: true, feeBasis: true } },
        availabilityConfigs: {
          where: { sealedAt: { not: null }, optionSelected: { not: Prisma.DbNull } },
          orderBy: { sealedAt: "desc" },
          take: 1,
          select: { optionSelected: true },
        },
      },
    });
    for (const e of inHouse) {
      const ci = e.reservation?.frozenCheckInDate ?? e.checkInDate;
      const co = e.actualCheckOutDate ?? e.reservation?.frozenCheckOutDate ?? e.checkOutDate;
      if (!ci || !co || !e.roomAssignments.length) continue;
      const nights: string[] = [];
      for (let t = ci.getTime(); t < co.getTime() && nights.length < 400; t += 86_400_000) nights.push(ymd(new Date(t)));
      const holds = (roomId: string, night: string) => {
        const t = Date.parse(`${night}T00:00:00.000Z`);
        return e.roomAssignments.some((a) => a.roomId === roomId && (a.startDate == null || a.endDate == null || (a.startDate.getTime() <= t && t < a.endDate.getTime())));
      };
      const numberOf = (roomId: string) => e.roomAssignments.find((a) => a.roomId === roomId)?.room.roomNumber ?? roomId.slice(0, 6);

      const opt = e.availabilityConfigs[0]?.optionSelected as { perNight?: Array<{ date?: string; roomIds?: unknown[] }> } | null | undefined;
      if (Array.isArray(opt?.perNight)) {
        const stray: string[] = [];
        for (const n of opt!.perNight!) {
          const night = String(n.date ?? "").slice(0, 10);
          if (!nights.includes(night)) continue;
          for (const r of n.roomIds ?? []) {
            const id = typeof r === "string" ? r : (r as { roomId?: string })?.roomId;
            if (id && !holds(id, night)) stray.push(`Room ${numberOf(id)} on ${night}`);
          }
        }
        if (stray.length) add("WARN", "A21_PLAN_NOT_ROOMS_HELD", e.id, `the plan names ${stray.slice(0, 4).join(", ")}${stray.length > 4 ? ` and ${stray.length - 4} more` : ""}, which the booking does not hold`);
      }

      const comps = ((e.reservation?.frozenCommercialTerms as { roomCompositions?: unknown } | null)?.roomCompositions ?? null) as Array<{
        roomId?: string;
        adultCount?: number;
        cnb6To10Count?: number;
        cnbUnder6Count?: number;
      }> | null;
      if (!Array.isArray(comps) || !comps.length) continue;
      const guestsIn = (roomId: string) => {
        const c = comps.find((x) => x.roomId === roomId);
        return c ? (c.adultCount ?? 0) + (c.cnb6To10Count ?? 0) + (c.cnbUnder6Count ?? 0) : 0;
      };
      const party = (e.adultCount ?? 0) + (e.childAges?.length ?? 0) || (e.guestCount ?? 0);
      for (const night of nights) {
        const held = Array.from(new Set(e.roomAssignments.filter((a) => holds(a.roomId, night)).map((a) => a.roomId)));
        const gone = e.roomDepartures
          .filter((d) => ymd(d.departureDate) <= night && (d.feeBasis as { guestsOfItsOwn?: unknown } | null)?.guestsOfItsOwn !== false)
          .reduce((t, d) => t + guestsIn(d.roomId), 0);
        const inRooms = held.reduce((t, id) => t + guestsIn(id), 0);
        if (inRooms > party - gone) {
          add(
            "CRITICAL",
            "A22_GUESTS_CAME_BACK",
            e.id,
            `on ${night} Rooms ${held.map(numberOf).join(", ")} hold ${inRooms} guests; the booking has ${party - gone} once ${e.roomDepartures
              .filter((d) => ymd(d.departureDate) <= night)
              .map((d) => `Room ${d.roomNumber}`)
              .join(" and ") || "nobody"} left`,
          );
          break;
        }
      }
    }
  }

  // A23 (2026-12-04, the restaurant tills): a till bill charged to a room reaches a folio once, as
  // one charge of the bill's NET, with service charge and GST lines equal to the bill's own — the
  // figures the guest signed at the till. Tested on the stored facts: the bill, the line that carries
  // its number (folio_lines.posBillId), and that line's own companions. A bill voided at the till and
  // taken off comes to nothing with its corrections.
  {
    const posted = await prisma.posRoomCharge.findMany({
      where: { state: "POSTED" },
      select: { billId: true, folioId: true, correctionLineId: true, bill: { select: { net: true, serviceCharge: true, gst: true, total: true, gross: true, discount: true } } },
    });
    const carrying = await prisma.folioLine.findMany({
      where: { posBillId: { not: null } },
      select: { id: true, folioId: true, roomId: true, amount: true, description: true, posBillId: true },
    });
    const lineOf = new Map(carrying.map((l) => [l.posBillId!, l]));
    const postedIds = new Set(posted.map((p) => p.billId));
    for (const l of carrying) {
      if (!postedIds.has(l.posBillId!)) add("CRITICAL", "A23_TILL_BILL", l.posBillId!, `on folio ${l.folioId} as ${l.id}, but its chit does not say it was posted`);
    }
    for (const p of posted) {
      const b = p.bill;
      const l = lineOf.get(p.billId);
      if (!b.gross.sub(b.discount).eq(b.net) || !b.net.add(b.serviceCharge).add(b.gst).eq(b.total)) {
        add("CRITICAL", "A23_TILL_BILL", p.billId, `the bill does not add up: gross ${money(D(b.gross))} − ${money(D(b.discount))} → net ${money(D(b.net))}, + SC ${money(D(b.serviceCharge))} + GST ${money(D(b.gst))} ≠ ${money(D(b.total))}`);
      }
      if (!l) {
        add("CRITICAL", "A23_TILL_BILL", p.billId, `said to be posted, but no folio line carries it`);
        continue;
      }
      if (p.folioId && l.folioId !== p.folioId) add("CRITICAL", "A23_TILL_BILL", p.billId, `posted to ${l.folioId}, but its chit names ${p.folioId}`);
      if (!D(l.amount).eq(D(b.net))) add("CRITICAL", "A23_TILL_BILL", p.billId, `charged ${money(D(l.amount))} on ${l.id}; the bill's net is ${money(D(b.net))}`);
      const comps = await prisma.folioLine.findMany({
        where: { folioId: l.folioId, roomId: l.roomId, description: { endsWith: `) on: ${l.description}` } },
        select: { amount: true, description: true },
      });
      const sc = sumMoney(comps.filter((c) => c.description.startsWith(SERVICE_CHARGE_DESCRIPTION_PREFIX)).map((c) => c.amount));
      const gst = sumMoney(comps.filter((c) => c.description.startsWith(GST_DESCRIPTION_PREFIX)).map((c) => c.amount));
      if (!sc.eq(D(b.serviceCharge))) add("CRITICAL", "A23_TILL_BILL", p.billId, `service charge on the folio ${money(sc)}; on the bill ${money(D(b.serviceCharge))}`);
      if (!gst.eq(D(b.gst))) add("CRITICAL", "A23_TILL_BILL", p.billId, `GST on the folio ${money(gst)}; on the bill ${money(D(b.gst))}`);
      if (p.correctionLineId) {
        const corr = await prisma.folioLine.aggregate({ where: { folioId: l.folioId, description: { startsWith: `${CORRECTION_LINE_PREFIX}${l.id}:` } }, _sum: { amount: true } });
        const left = D(l.amount).add(D(corr._sum.amount));
        if (!left.eq(0)) add("CRITICAL", "A23_TILL_BILL", p.billId, `voided at the till and taken off, yet ${money(left)} of it is still charged`);
      }
    }
  }

  // A24 (2026-12-10, events and catering): every part of an event day marked posted is on its bill
  // once, at the figure its own numbers give — a hall at its rate × its units, a programme line at
  // max(number promised, number served) × its rate, nothing for a row free of charge — with its
  // service charge (none where the row waived it) and GST; and an event past Stay has every day of
  // its halls on the bill. Tests the facts, not the posting code.
  {
    const allocs = await prisma.spaceAllocation.findMany({
      where: { postedAt: { not: null }, entry: { kind: "EVENT" } },
      include: { space: { select: { name: true } }, entry: { select: { id: true, eventProgrammeLines: { select: { eventDate: true, kind: true, cateringItem: { select: { includesHall: true } } } } } } },
    });
    const lines = await prisma.eventProgrammeLine.findMany({ where: { postedAt: { not: null } } });
    const checkPosted = async (tag: string, folioLineId: string | null, expected: Prisma.Decimal, serviceChargeApplies = true) => {
      if (!folioLineId) {
        if (expected.gt(0)) add("CRITICAL", "A24_EVENT_POSTING", tag, `marked posted with nothing on the bill, but it comes to ${money(expected)}`);
        return;
      }
      const l = await prisma.folioLine.findUnique({ where: { id: folioLineId } });
      if (!l) return add("CRITICAL", "A24_EVENT_POSTING", tag, `names bill line ${folioLineId}, which is not on any bill`);
      if (!D(l.amount).eq(expected)) add("CRITICAL", "A24_EVENT_POSTING", tag, `on the bill at ${money(D(l.amount))} (${l.id}); its numbers give ${money(expected)}`);
      const comps = await prisma.folioLine.findMany({
        where: { folioId: l.folioId, chargeDate: l.chargeDate, roomId: null, description: { endsWith: `) on: ${l.description}` } },
        select: { amount: true, description: true },
      });
      const sc = sumMoney(comps.filter((c) => c.description.startsWith(SERVICE_CHARGE_DESCRIPTION_PREFIX)).map((c) => c.amount));
      const gst = sumMoney(comps.filter((c) => c.description.startsWith(GST_DESCRIPTION_PREFIX)).map((c) => c.amount));
      const wantSc = serviceChargeApplies ? D(l.amount).mul(scRate).toDecimalPlaces(2) : D(0);
      const wantGst = D(l.amount).add(wantSc).mul(gstRate).toDecimalPlaces(2);
      if (!sc.eq(wantSc) || !gst.eq(wantGst)) add("CRITICAL", "A24_EVENT_POSTING", tag, `service charge ${money(sc)} and GST ${money(gst)} on the bill; ${money(wantSc)} and ${money(wantGst)} due on ${money(D(l.amount))}`);
    };
    for (const a of allocs) {
      const day = a.eventDate ? a.eventDate.toISOString().slice(0, 10) : "?";
      const inPackage = a.entry.eventProgrammeLines.some((x) => x.eventDate.getTime() === a.eventDate?.getTime() && x.kind === "DAY_PACKAGE" && x.cateringItem?.includesHall);
      const units = a.hireKind === "HOURLY" ? D(a.hours ?? 0) : D(1);
      const expected = inPackage || a.isFoc ? D(0) : D(a.rate ?? 0).mul(units).toDecimalPlaces(2);
      await checkPosted(`${a.entryId} ${a.space.name} ${day}`, a.postedFolioLineId, expected, a.serviceChargeApplies);
    }
    for (const l of lines) {
      const qty = Math.max(l.finalCount ?? l.expected, l.served ?? 0);
      await checkPosted(`${l.entryId} ${l.name} ${l.eventDate.toISOString().slice(0, 10)}`, l.postedFolioLineId, l.isFoc ? D(0) : D(l.rate).mul(qty).toDecimalPlaces(2), l.serviceChargeApplies);
    }
    const pastStay = await prisma.spaceAllocation.findMany({
      where: { postedAt: null, state: { not: "RELEASED" }, entry: { kind: "EVENT", currentStage: { in: ["S8", "S9"] }, status: { notIn: ["CANCELLED", "EXPIRED"] } } },
      select: { entryId: true, eventDate: true, space: { select: { name: true } } },
    });
    for (const a of pastStay) add("CRITICAL", "A24_EVENT_POSTING", `${a.entryId} ${a.space.name}`, `${a.eventDate?.toISOString().slice(0, 10)} is not on the bill, and the event is past Stay`);
  }

  const bySeverity: Record<Severity, Finding[]> = { CRITICAL: [], WARN: [], INFO: [] };
  for (const f of findings) bySeverity[f.severity].push(f);
  console.log(`\n════ MONEY AUDIT — ${new Date().toISOString().slice(0, 16)} ════`);
  console.log(`rates in force: SC ${(scRate * 100).toFixed(2)}% · GST ${(gstRate * 100).toFixed(2)}% (compound on net+SC)`);
  console.log(`companion lines by stated rate: ${[...rateHistogram.entries()].map(([k, v]) => `${k}×${v}`).join(" · ") || "(none)"}`);
  console.log(`\nFolio tallies by state (count · Σ lines · Σ paid in · Σ paid out · Σ stored outstanding):`);
  for (const [state, t] of [...tally.entries()].sort()) {
    console.log(`  ${state.padEnd(16)} ${String(t.count).padStart(4)} · ${money(t.billed).padStart(12)} · ${money(t.paidIn).padStart(12)} · ${money(t.paidOut).padStart(10)} · ${money(t.outstanding).padStart(12)}`);
  }
  console.log(`legacy render-time tax (documents > ledger): ${money(legacyTaxTotal)} across ${legacyFolios} folio(s)\n`);
  for (const sev of ["CRITICAL", "WARN", "INFO"] as const) {
    const list = bySeverity[sev];
    console.log(`── ${sev}: ${list.length} ──`);
    const byCode = new Map<string, Finding[]>();
    for (const f of list) byCode.set(f.code, [...(byCode.get(f.code) ?? []), f]);
    for (const [code, fs] of byCode) {
      console.log(`  ${code} (${fs.length})`);
      const cap = sev === "INFO" && !VERBOSE ? 8 : 50;
      for (const f of fs.slice(0, cap)) console.log(`    · ${f.subject} — ${f.detail}`);
      if (fs.length > cap) console.log(`    … +${fs.length - cap} more (run with --verbose)`);
    }
  }
  console.log(`\nVERDICT: ${bySeverity.CRITICAL.length} critical · ${bySeverity.WARN.length} warnings · ${bySeverity.INFO.length} informational`);
}

main()
  .catch((e) => {
    console.error("AUDIT FAILED:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
