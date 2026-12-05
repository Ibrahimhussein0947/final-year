-- More detail on the worker profile and CV.
ALTER TYPE "ActivityKind" ADD VALUE 'PROJECT';
ALTER TYPE "ActivityKind" ADD VALUE 'MEMBERSHIP';
ALTER TYPE "ActivityKind" ADD VALUE 'INTEREST';
ALTER TYPE "ActivityKind" ADD VALUE 'OTHER';

ALTER TABLE "WorkerProfile" ADD COLUMN "extraDetails" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "WorkExperience" ADD COLUMN "tools" TEXT, ADD COLUMN "peopleSupervised" INTEGER;
ALTER TABLE "Education" ADD COLUMN "startYear" INTEGER, ADD COLUMN "isOngoing" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "achievements" TEXT;
ALTER TABLE "Certification" ADD COLUMN "number" TEXT, ADD COLUMN "expiresOn" TIMESTAMP(3), ADD COLUMN "url" TEXT;
ALTER TABLE "ProfileActivity" ADD COLUMN "location" TEXT, ADD COLUMN "url" TEXT;
