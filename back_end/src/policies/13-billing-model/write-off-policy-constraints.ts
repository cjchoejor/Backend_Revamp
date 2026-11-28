import type { PrismaClient } from "@prisma/client";
import { PolicyGateBlockedError } from "../../lib/errors.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";

/**
 * SIG-S9 §8.8 — Write-Off Policy (route table name; §4 envelope lists other P-numbers only).
 *
 * The limit for one write-off (`writeOff.authority.thresholds.L3`) is the GM's. An admin, the
 * highest authority, writes off any amount (2026-11-28, operator: "admin should also be able to
 * write it off, admin is the highest person"). The level is the verified session's, never the body's.
 */
export async function enforceWriteOffConstraints(
  prisma: PrismaClient,
  input: { amount: number; reason: string; actorLevel?: string | null },
) {
  if (!input.reason?.trim()) throw new PolicyGateBlockedError("WRITE_OFF_REASON_REQUIRED", "Say why the money will not be collected");
  if (input.actorLevel === "L4") return;

  const cfg = (await requireActiveConfigValue<Record<string, number> | undefined>(prisma, "writeOff.authority.thresholds")) ?? {};
  const max = typeof cfg.L3 === "number" ? cfg.L3 : 0;
  if (max > 0 && input.amount > max) {
    const nu = (n: number) => `Nu ${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    throw new PolicyGateBlockedError(
      "WRITE_OFF_EXCEEDS_AUTHORITY_BAND",
      `${nu(input.amount)} is more than the GM may write off at once (${nu(max)}) — an admin may write off more`,
    );
  }
}
