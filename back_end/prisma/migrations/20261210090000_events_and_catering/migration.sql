-- Events and catering (2026-12-10): price-list items on packages and the hotel's own list,
-- the hotel's rates for a hall, a hall booked on one day of an event booking, the event booking
-- (Entry.kind EVENT) and its programme. docs/claude-notes/events-and-catering.md


-- CreateEnum
CREATE TYPE "EntryKind" AS ENUM ('ROOMS', 'EVENT');

-- CreateEnum
CREATE TYPE "CateringItemKind" AS ENUM ('BREAKFAST', 'LUNCH', 'DINNER', 'REFRESHMENT', 'EXTRA', 'DAY_PACKAGE');

-- CreateEnum
CREATE TYPE "CateringUnit" AS ENUM ('PER_HEAD', 'PER_PIECE');

-- CreateEnum
CREATE TYPE "HallHireKind" AS ENUM ('FULL_DAY', 'HALF_DAY', 'HOURLY');

-- AlterTable
ALTER TABLE "entries" ADD COLUMN     "kind" "EntryKind" NOT NULL DEFAULT 'ROOMS';

-- AlterTable
ALTER TABLE "rate_packages" ADD COLUMN     "hallFullDayRate" DECIMAL(10,2),
ADD COLUMN     "hallHalfDayRate" DECIMAL(10,2),
ADD COLUMN     "hallHourlyRate" DECIMAL(10,2),
ADD COLUMN     "listValidFrom" TIMESTAMP(3),
ADD COLUMN     "listValidTo" TIMESTAMP(3),
ADD COLUMN     "paperShows" TEXT;

-- AlterTable
ALTER TABLE "space_allocations" ADD COLUMN     "endTime" TEXT,
ADD COLUMN     "eventDate" TIMESTAMP(3),
ADD COLUMN     "hireKind" "HallHireKind",
ADD COLUMN     "hours" DECIMAL(5,2),
ADD COLUMN     "people" INTEGER,
ADD COLUMN     "postedAt" TIMESTAMP(3),
ADD COLUMN     "postedFolioLineId" TEXT,
ADD COLUMN     "rate" DECIMAL(10,2),
ADD COLUMN     "rateTyped" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "releasedAt" TIMESTAMP(3),
ADD COLUMN     "setupStyle" TEXT,
ADD COLUMN     "startTime" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "spaces" ADD COLUMN     "comesWith" TEXT,
ADD COLUMN     "fullDayRate" DECIMAL(10,2),
ADD COLUMN     "halfDayRate" DECIMAL(10,2),
ADD COLUMN     "hourlyRate" DECIMAL(10,2),
ADD COLUMN     "sortOrder" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "turnaroundMinutes" INTEGER NOT NULL DEFAULT 60;

-- CreateTable
CREATE TABLE "catering_items" (
    "id" TEXT NOT NULL,
    "ratePackageId" TEXT,
    "kind" "CateringItemKind" NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "unit" "CateringUnit" NOT NULL DEFAULT 'PER_HEAD',
    "rate" DECIMAL(10,2) NOT NULL,
    "covers" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "includesHall" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "catering_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "event_bookings" (
    "entryId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "people" INTEGER NOT NULL,
    "needs" TEXT,
    "teamNotes" TEXT,
    "finalNumbersDueAt" TIMESTAMP(3),
    "finalNumbersGivenAt" TIMESTAMP(3),
    "finalNumbersGivenBy" TEXT,
    "startedAt" TIMESTAMP(3),
    "orderVersion" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "event_bookings_pkey" PRIMARY KEY ("entryId")
);

-- CreateTable
CREATE TABLE "event_programme_lines" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "eventDate" TIMESTAMP(3) NOT NULL,
    "time" TEXT,
    "cateringItemId" TEXT,
    "kind" "CateringItemKind" NOT NULL,
    "name" TEXT NOT NULL,
    "unit" "CateringUnit" NOT NULL DEFAULT 'PER_HEAD',
    "forWhom" TEXT,
    "expected" INTEGER NOT NULL,
    "finalCount" INTEGER,
    "served" INTEGER,
    "rate" DECIMAL(10,2) NOT NULL,
    "rateTyped" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "postedFolioLineId" TEXT,
    "postedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "event_programme_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "catering_items_ratePackageId_isActive_idx" ON "catering_items"("ratePackageId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "event_programme_lines_postedFolioLineId_key" ON "event_programme_lines"("postedFolioLineId");

-- CreateIndex
CREATE INDEX "event_programme_lines_entryId_eventDate_idx" ON "event_programme_lines"("entryId", "eventDate");

-- CreateIndex
CREATE UNIQUE INDEX "space_allocations_postedFolioLineId_key" ON "space_allocations"("postedFolioLineId");

-- CreateIndex
CREATE INDEX "space_allocations_spaceId_eventDate_idx" ON "space_allocations"("spaceId", "eventDate");

-- AddForeignKey
ALTER TABLE "catering_items" ADD CONSTRAINT "catering_items_ratePackageId_fkey" FOREIGN KEY ("ratePackageId") REFERENCES "rate_packages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_bookings" ADD CONSTRAINT "event_bookings_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_programme_lines" ADD CONSTRAINT "event_programme_lines_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_programme_lines" ADD CONSTRAINT "event_programme_lines_cateringItemId_fkey" FOREIGN KEY ("cateringItemId") REFERENCES "catering_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
