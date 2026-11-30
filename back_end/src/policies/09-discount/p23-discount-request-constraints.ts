import type { PrismaClient } from "@prisma/client";
import { MissingConfigurationError, PolicyGateBlockedError, ValidationError } from "../../lib/errors.js";
import { requireActiveConfigValue } from "../../lib/config-store.js";

export async function validateDiscountRequestAgainstAuthorityBands(
  prisma: PrismaClient,
  input: { discountPercent: number; discountBasis: string },
) {
  if (!Number.isFinite(input.discountPercent) || input.discountPercent <= 0 || input.discountPercent > 100) {
    throw new ValidationError("A discount is from above 0% up to 100%");
  }
  if (!input.discountBasis?.trim()) throw new ValidationError("Say why the discount is given");

  const maxGm = await requireActiveConfigValue<number>(prisma, "discount.gm.maxPercentage").catch(() => {
    throw new MissingConfigurationError("discount.gm.maxPercentage");
  });
  if (input.discountPercent > maxGm) {
    throw new PolicyGateBlockedError("DISCOUNT_REQUIRES_GM", `A ${input.discountPercent}% discount is above the GM's limit (${maxGm}%) — make it smaller`);
  }
}

