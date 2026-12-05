-- A till bill charged to a whole booking has no room; a bill paid at the till with a room or booking
-- picked is listed on the booking (state SETTLED_AT_OUTLET, a text column — no change needed for it).

-- AlterTable
ALTER TABLE "pos"."room_charges" ALTER COLUMN "roomNumber" DROP NOT NULL;
