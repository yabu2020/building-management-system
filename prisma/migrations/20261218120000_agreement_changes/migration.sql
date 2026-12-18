-- CreateEnum
CREATE TYPE "AgreementChangeStatus" AS ENUM ('Pending', 'Approved', 'Rejected');

-- CreateTable
CREATE TABLE "AgreementChange" (
    "id" TEXT NOT NULL,
    "agreementId" TEXT NOT NULL,
    "buildingId" TEXT,
    "status" "AgreementChangeStatus" NOT NULL DEFAULT 'Pending',
    "newMonthlyRentalPrice" DECIMAL(12,2),
    "newEndDate" DATE,
    "newPaymentTermMonths" INTEGER,
    "additionalTermsChanged" BOOLEAN NOT NULL DEFAULT false,
    "newAdditionalTerms" TEXT,
    "oldMonthlyRentalPrice" DECIMAL(12,2),
    "oldEndDate" DATE,
    "oldPaymentTermMonths" INTEGER,
    "oldAdditionalTerms" TEXT,
    "effectiveDate" DATE NOT NULL,
    "firstBillDate" DATE,
    "reason" TEXT NOT NULL,
    "warnings" TEXT[],
    "rejectionReason" TEXT,
    "rentAppliedAt" TIMESTAMP(3),
    "requestedById" TEXT,
    "reviewedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),

    CONSTRAINT "AgreementChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgreementChange_agreementId_status_idx" ON "AgreementChange"("agreementId", "status");

-- CreateIndex
CREATE INDEX "AgreementChange_buildingId_status_idx" ON "AgreementChange"("buildingId", "status");

-- AddForeignKey
ALTER TABLE "AgreementChange" ADD CONSTRAINT "AgreementChange_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgreementChange" ADD CONSTRAINT "AgreementChange_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgreementChange" ADD CONSTRAINT "AgreementChange_agreementId_fkey" FOREIGN KEY ("agreementId") REFERENCES "Agreement"("id") ON DELETE CASCADE ON UPDATE CASCADE;
