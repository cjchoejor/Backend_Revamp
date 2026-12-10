-- The company's PO is asked before its bill, not at Inquiry (2026-12-10): "they gave none" is an answer.
ALTER TABLE "inquiries" ADD COLUMN "corporateClientRefNoneAt" TIMESTAMP(3),
ADD COLUMN "corporateClientRefNoneBy" TEXT;
