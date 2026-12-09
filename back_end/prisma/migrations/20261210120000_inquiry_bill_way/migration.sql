-- How an enquiry's bills go when it has rooms and an event (2026-12-10): one bill for everything,
-- a room bill and a food bill, or each guest their own room with the event to the party.
-- docs/claude-notes/events-and-catering.md

-- CreateEnum
CREATE TYPE "BillWay" AS ENUM ('ONE_BILL', 'ROOMS_AND_FOOD', 'EACH_GUEST');

-- AlterTable
ALTER TABLE "inquiries" ADD COLUMN     "billWay" "BillWay",
ADD COLUMN     "billWaySetAt" TIMESTAMP(3),
ADD COLUMN     "billWaySetBy" TEXT;
