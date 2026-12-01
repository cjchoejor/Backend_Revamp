-- The person chooses their own PIN, and five wrong PINs lock the sign-in for 15 minutes (2026-12-01).
ALTER TABLE "staff_users" ADD COLUMN "mustChangePin" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "staff_users" ADD COLUMN "failedPinAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "staff_users" ADD COLUMN "lockedUntil" TIMESTAMP(3);
ALTER TABLE "staff_users" ADD COLUMN "pinChangedAt" TIMESTAMP(3);
