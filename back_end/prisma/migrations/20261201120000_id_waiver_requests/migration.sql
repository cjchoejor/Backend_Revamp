-- The desk asks to check guests in without their ID documents, or to let them check out with the
-- documents still missing; the GM or an admin answers (2026-12-01).
CREATE TABLE "id_waiver_requests" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "segmentId" TEXT,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'REQUESTED',
    "reason" TEXT NOT NULL,
    "missing" JSONB NOT NULL,
    "leadVerified" BOOLEAN NOT NULL DEFAULT false,
    "requestedBy" TEXT NOT NULL,
    "requestedLevel" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decisionNote" TEXT,
    "decidedBy" TEXT,
    "decidedLevel" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "id_waiver_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "id_waiver_kind_check" CHECK ("kind" IN ('CHECK_IN', 'CHECK_OUT')),
    CONSTRAINT "id_waiver_status_check" CHECK ("status" IN ('REQUESTED', 'APPROVED', 'REJECTED', 'WITHDRAWN'))
);
CREATE INDEX "id_waiver_requests_entryId_kind_status_idx" ON "id_waiver_requests"("entryId", "kind", "status");
ALTER TABLE "id_waiver_requests" ADD CONSTRAINT "id_waiver_requests_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
