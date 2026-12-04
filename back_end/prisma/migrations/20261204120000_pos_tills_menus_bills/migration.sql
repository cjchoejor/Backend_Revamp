-- Restaurant tills (POS), 2026-12-04: schema "pos" with outlets, tills, menus (with images), bills,
-- bill lines, payments, upload events and room charges; and folio_lines."posBillId", the till bill a
-- charge came from (unique: one bill can never post twice). Nothing else in "public" changes.

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "pos";

-- AlterTable
ALTER TABLE "folio_lines" ADD COLUMN     "posBillId" TEXT;

-- CreateTable
CREATE TABLE "pos"."outlets" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "legacyName" TEXT,
    "lineType" "FolioLineType" NOT NULL DEFAULT 'F_AND_B',
    "allowsRoomCharges" BOOLEAN NOT NULL DEFAULT true,
    "billTitle" TEXT,
    "address" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "gstTpn" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedBy" TEXT,

    CONSTRAINT "outlets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."tills" (
    "id" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "billPrefix" TEXT NOT NULL,
    "keyHash" TEXT,
    "pairingCodeHash" TEXT,
    "pairingExpiresAt" TIMESTAMP(3),
    "pairedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedBy" TEXT,
    "lastSeenAt" TIMESTAMP(3),
    "appVersion" TEXT,
    "deviceName" TEXT,
    "clockSkewSeconds" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."menu_categories" (
    "id" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "menu_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."menu_subcategories" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "menu_subcategories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."menu_items" (
    "id" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "subcategoryId" TEXT,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "price" DECIMAL(15,2) NOT NULL,
    "destination" TEXT,
    "isAvailable" BOOLEAN NOT NULL DEFAULT true,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "imageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedBy" TEXT,

    CONSTRAINT "menu_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."menu_images" (
    "id" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "sha256" TEXT NOT NULL,
    "originalName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,

    CONSTRAINT "menu_images_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."bills" (
    "id" TEXT NOT NULL,
    "tillId" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "serviceType" TEXT NOT NULL,
    "tableNo" TEXT,
    "roomNo" TEXT,
    "reservationRef" TEXT,
    "customerName" TEXT,
    "customerPhone" TEXT,
    "branchName" TEXT,
    "servedBy" TEXT NOT NULL,
    "gross" DECIMAL(15,2) NOT NULL,
    "discount" DECIMAL(15,2) NOT NULL,
    "net" DECIMAL(15,2) NOT NULL,
    "serviceCharge" DECIMAL(15,2) NOT NULL,
    "gst" DECIMAL(15,2) NOT NULL,
    "total" DECIMAL(15,2) NOT NULL,
    "discountPercentBp" INTEGER NOT NULL DEFAULT 0,
    "discountFixed" DECIMAL(15,2) NOT NULL DEFAULT 0,
    "serviceChargeBp" INTEGER NOT NULL,
    "gstBp" INTEGER NOT NULL,
    "paymentMode" TEXT NOT NULL,
    "paymentStatus" TEXT NOT NULL,
    "amountSettled" DECIMAL(15,2) NOT NULL,
    "amountDue" DECIMAL(15,2) NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL,
    "settledAt" TIMESTAMP(3) NOT NULL,
    "paidAt" TIMESTAMP(3),
    "voidedAt" TIMESTAMP(3),
    "voidReason" TEXT,
    "billDay" DATE NOT NULL,
    "lastEventId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."bill_lines" (
    "id" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "menuItemId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT,
    "destination" TEXT,
    "unitPrice" DECIMAL(15,2) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,

    CONSTRAINT "bill_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."payments" (
    "id" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "amount" DECIMAL(15,2) NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."bill_events" (
    "id" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "tillId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "payload" JSONB NOT NULL,
    "outcome" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bill_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pos"."room_charges" (
    "billId" TEXT NOT NULL,
    "roomNumber" TEXT NOT NULL,
    "roomId" TEXT,
    "entryId" TEXT,
    "folioId" TEXT,
    "guestName" TEXT,
    "state" TEXT NOT NULL,
    "waitingReason" TEXT,
    "waitingWords" TEXT,
    "postNote" TEXT,
    "postedAt" TIMESTAMP(3),
    "postedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,
    "decisionNote" TEXT,
    "voidedAtTill" TIMESTAMP(3),
    "correctionLineId" TEXT,
    "correctionAskId" TEXT,
    "voidDecidedAt" TIMESTAMP(3),
    "voidDecidedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "room_charges_pkey" PRIMARY KEY ("billId")
);

-- CreateIndex
CREATE UNIQUE INDEX "outlets_code_key" ON "pos"."outlets"("code");

-- CreateIndex
CREATE UNIQUE INDEX "outlets_legacyName_key" ON "pos"."outlets"("legacyName");

-- CreateIndex
CREATE UNIQUE INDEX "tills_billPrefix_key" ON "pos"."tills"("billPrefix");

-- CreateIndex
CREATE UNIQUE INDEX "tills_keyHash_key" ON "pos"."tills"("keyHash");

-- CreateIndex
CREATE INDEX "tills_outletId_idx" ON "pos"."tills"("outletId");

-- CreateIndex
CREATE UNIQUE INDEX "menu_categories_outletId_name_key" ON "pos"."menu_categories"("outletId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "menu_subcategories_categoryId_name_key" ON "pos"."menu_subcategories"("categoryId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "menu_items_imageId_key" ON "pos"."menu_items"("imageId");

-- CreateIndex
CREATE INDEX "menu_items_categoryId_idx" ON "pos"."menu_items"("categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "menu_items_outletId_code_key" ON "pos"."menu_items"("outletId", "code");

-- CreateIndex
CREATE INDEX "menu_images_sha256_idx" ON "pos"."menu_images"("sha256");

-- CreateIndex
CREATE INDEX "bills_outletId_billDay_idx" ON "pos"."bills"("outletId", "billDay");

-- CreateIndex
CREATE INDEX "bills_tillId_billDay_idx" ON "pos"."bills"("tillId", "billDay");

-- CreateIndex
CREATE INDEX "bills_roomNo_idx" ON "pos"."bills"("roomNo");

-- CreateIndex
CREATE INDEX "bills_reservationRef_idx" ON "pos"."bills"("reservationRef");

-- CreateIndex
CREATE INDEX "bill_lines_billId_idx" ON "pos"."bill_lines"("billId");

-- CreateIndex
CREATE INDEX "payments_billId_idx" ON "pos"."payments"("billId");

-- CreateIndex
CREATE INDEX "bill_events_billId_idx" ON "pos"."bill_events"("billId");

-- CreateIndex
CREATE INDEX "room_charges_state_idx" ON "pos"."room_charges"("state");

-- CreateIndex
CREATE INDEX "room_charges_entryId_idx" ON "pos"."room_charges"("entryId");

-- CreateIndex
CREATE UNIQUE INDEX "folio_lines_posBillId_key" ON "folio_lines"("posBillId");

-- AddForeignKey
ALTER TABLE "folio_lines" ADD CONSTRAINT "folio_lines_posBillId_fkey" FOREIGN KEY ("posBillId") REFERENCES "pos"."bills"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."tills" ADD CONSTRAINT "tills_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "pos"."outlets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."menu_categories" ADD CONSTRAINT "menu_categories_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "pos"."outlets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."menu_subcategories" ADD CONSTRAINT "menu_subcategories_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "pos"."menu_categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."menu_items" ADD CONSTRAINT "menu_items_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "pos"."outlets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."menu_items" ADD CONSTRAINT "menu_items_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "pos"."menu_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."menu_items" ADD CONSTRAINT "menu_items_subcategoryId_fkey" FOREIGN KEY ("subcategoryId") REFERENCES "pos"."menu_subcategories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."menu_items" ADD CONSTRAINT "menu_items_imageId_fkey" FOREIGN KEY ("imageId") REFERENCES "pos"."menu_images"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."bills" ADD CONSTRAINT "bills_tillId_fkey" FOREIGN KEY ("tillId") REFERENCES "pos"."tills"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."bills" ADD CONSTRAINT "bills_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "pos"."outlets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."bill_lines" ADD CONSTRAINT "bill_lines_billId_fkey" FOREIGN KEY ("billId") REFERENCES "pos"."bills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."payments" ADD CONSTRAINT "payments_billId_fkey" FOREIGN KEY ("billId") REFERENCES "pos"."bills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."bill_events" ADD CONSTRAINT "bill_events_billId_fkey" FOREIGN KEY ("billId") REFERENCES "pos"."bills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pos"."room_charges" ADD CONSTRAINT "room_charges_billId_fkey" FOREIGN KEY ("billId") REFERENCES "pos"."bills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

