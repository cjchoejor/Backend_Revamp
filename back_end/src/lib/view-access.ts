import type { Prisma, PrismaClient } from "@prisma/client";
import { levelsFrom, rolesInWords, type Level } from "./approval-roles.js";
import { getActiveConfigEntry } from "./config-store.js";
import { AuthorizationError } from "./errors.js";

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Who may see what (2026-12-07, operator: "when signed in as GM or Admin (make settings for it on
 * admin console on how can view it) they can see another tab which is, POS").
 *
 * One setting per area, `access.<area>.roles` = `{ L1: bool, L2: bool, L3: bool }`, the same shape as
 * the approval toggles (lib/approval-roles.ts). An admin (L4) always may. No saved setting means the
 * area's defaults. The desk reads the same answer through `GET /api/lookups/view-access`, so a tab is
 * shown exactly when its reads are allowed.
 */
export type ViewArea = "POS_DASHBOARD";

export const VIEW_AREAS: Record<ViewArea, { key: string; defaults: Level[]; what: string }> = {
  POS_DASHBOARD: { key: "access.posDashboard.roles", defaults: ["L3"], what: "The POS tab (the outlets' sales and tills)" },
};

export const VIEW_ACCESS_KEYS = Object.values(VIEW_AREAS).map((a) => a.key);

function asLevel(level: string | null | undefined): Level {
  return level === "L2" || level === "L3" || level === "L4" ? level : "L1";
}

export async function readViewAccess(db: Db, area: ViewArea): Promise<{ levels: Level[]; words: string; what: string }> {
  const def = VIEW_AREAS[area];
  const row = await getActiveConfigEntry(db as PrismaClient, def.key).catch(() => null);
  const levels = levelsFrom(row?.configValue, def.defaults);
  return { levels, words: rolesInWords(levels), what: def.what };
}

export async function mayView(db: Db, area: ViewArea, level: string | null | undefined): Promise<boolean> {
  return (await readViewAccess(db, area)).levels.includes(asLevel(level));
}

/** Refused in words: "The POS tab … is for the GM or an admin. An admin can change who may see it …". */
export async function enforceMayView(db: Db, area: ViewArea, level: string | null | undefined): Promise<void> {
  const r = await readViewAccess(db, area);
  if (!r.levels.includes(asLevel(level))) {
    throw new AuthorizationError(`${r.what} is for ${r.words}. An admin can change who may see it in Admin › Outlets and tills › Who sees POS.`);
  }
}

/** For the desk: may this person see each area. */
export async function listViewAccess(db: Db, level: string | null | undefined): Promise<Record<ViewArea, { may: boolean; words: string }>> {
  const out = {} as Record<ViewArea, { may: boolean; words: string }>;
  for (const area of Object.keys(VIEW_AREAS) as ViewArea[]) {
    const r = await readViewAccess(db, area);
    out[area] = { may: r.levels.includes(asLevel(level)), words: r.words };
  }
  return out;
}
