/**
 * The hotel's three halls (2026-12-10, operator: "conference 1, 40 people, conference 2, 20 people,
 * conference 3 12 people"). docs/claude-notes/events-and-catering.md
 *
 *   npx tsx scripts/setup-conference-halls.ts            # dry run: says what it would do
 *   npx tsx scripts/setup-conference-halls.ts --commit   # does it
 *
 * Conference 1 takes the place of the old "Hall A" (code HALL-A) when there is one and no other
 * Conference 1, so a hall already on a booking keeps its bookings; Conference 2 and 3 are added if
 * missing. Names and sizes only — the rates are typed in Admin › Events and catering › Halls. Any
 * other space (the hotel's "Mini Conference") is listed and left alone. Re-runnable.
 */
import { PrismaClient } from "@prisma/client";

const HALLS = [
  { code: "CONF-1", name: "Conference 1", capacity: 40, sortOrder: 1 },
  { code: "CONF-2", name: "Conference 2", capacity: 20, sortOrder: 2 },
  { code: "CONF-3", name: "Conference 3", capacity: 12, sortOrder: 3 },
];

async function main() {
  const commit = process.argv.includes("--commit");
  const prisma = new PrismaClient();
  try {
    const all = await prisma.space.findMany({ orderBy: { code: "asc" } });
    const plan: string[] = [];
    for (const h of HALLS) {
      const byCode = all.find((s) => s.code === h.code);
      const byName = all.find((s) => s.name.toLowerCase() === h.name.toLowerCase());
      const hallA = h.code === "CONF-1" ? all.find((s) => s.code === "HALL-A") : undefined;
      const target = byCode ?? byName ?? hallA;
      if (target) {
        const changes = [
          target.code !== h.code ? `code ${target.code} → ${h.code}` : null,
          target.name !== h.name ? `name "${target.name}" → "${h.name}"` : null,
          target.capacity !== h.capacity ? `people ${target.capacity} → ${h.capacity}` : null,
          target.sortOrder !== h.sortOrder ? `order ${target.sortOrder} → ${h.sortOrder}` : null,
          target.spaceType !== "HALL" ? `kind ${target.spaceType} → HALL` : null,
        ].filter(Boolean);
        plan.push(changes.length ? `${h.name}: ${changes.join(", ")}` : `${h.name}: already set up`);
        if (commit && changes.length) {
          await prisma.space.update({
            where: { id: target.id },
            data: { code: h.code, name: h.name, capacity: h.capacity, defaultCapacity: h.capacity, sortOrder: h.sortOrder, spaceType: "HALL" },
          });
        }
      } else {
        plan.push(`${h.name}: added, for ${h.capacity} people`);
        if (commit) {
          await prisma.space.create({
            data: { code: h.code, name: h.name, spaceType: "HALL", capacity: h.capacity, defaultCapacity: h.capacity, sortOrder: h.sortOrder, seatingConfigurations: [], isAvailable: true },
          });
        }
      }
    }
    const ours = new Set(["CONF-1", "CONF-2", "CONF-3", "HALL-A"]);
    const others = all.filter((s) => !ours.has(s.code) && !HALLS.some((h) => h.name.toLowerCase() === s.name.toLowerCase()));
    for (const o of others) plan.push(`left alone: ${o.name} (${o.code}, ${o.capacity} people)`);
    if (commit && plan.some((p) => !p.endsWith("already set up") && !p.startsWith("left alone"))) {
      await prisma.traceEvent.create({
        data: {
          eventType: "ADMIN.HALLS_SET_UP", actorId: "SYSTEM", actorLevel: "L4", entityType: "Space", entityId: "CONF-1",
          operation: "UPDATE", payload: { script: "setup-conference-halls.ts", plan }, timestamp: new Date(), createdBy: "SYSTEM",
        },
      });
    }
    console.log(plan.join("\n"));
    console.log(commit ? "\nDone." : "\nDry run — nothing written. Run again with --commit.");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
