-- The till's audit trail of a bill, and a bill deleted while held (after its kitchen ticket).

-- AlterTable
ALTER TABLE "pos"."bills" ALTER COLUMN "paymentMode" DROP NOT NULL,
ALTER COLUMN "paymentStatus" DROP NOT NULL,
ALTER COLUMN "settledAt" DROP NOT NULL;

-- CreateTable
CREATE TABLE "pos"."bill_audit" (
    "id" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "by" TEXT NOT NULL,
    "reason" TEXT,
    "details" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bill_audit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bill_audit_billId_at_idx" ON "pos"."bill_audit"("billId", "at");

-- AddForeignKey
ALTER TABLE "pos"."bill_audit" ADD CONSTRAINT "bill_audit_billId_fkey" FOREIGN KEY ("billId") REFERENCES "pos"."bills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
