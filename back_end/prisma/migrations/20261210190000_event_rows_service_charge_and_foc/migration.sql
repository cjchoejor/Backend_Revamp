-- An event row's own terms (2026-12-10): its service charge waived, or the row free of charge.
ALTER TABLE "space_allocations" ADD COLUMN "serviceChargeApplies" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "isFoc" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "event_programme_lines" ADD COLUMN "serviceChargeApplies" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "isFoc" BOOLEAN NOT NULL DEFAULT false;
