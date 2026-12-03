-- A room's own tax invoice (2026-12-03): the room it is for, the ledger lines, payments and advance
-- it carries (fixed at issue), the name it is made out to, and whether it carries only what the
-- guest pays or everything on the room. All empty on every invoice made before this.
ALTER TABLE "invoices"
  ADD COLUMN "roomId" TEXT,
  ADD COLUMN "folioLineIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "paymentIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "advanceApplicationIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "billToName" TEXT,
  ADD COLUMN "roomShare" TEXT;

ALTER TABLE "invoices"
  ADD CONSTRAINT "invoices_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "rooms"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "invoices_folioId_roomId_idx" ON "invoices"("folioId", "roomId");
