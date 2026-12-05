-- The worker's own named fields on each profile entry.
ALTER TABLE "WorkExperience" ADD COLUMN "extras" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "Education" ADD COLUMN "extras" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "Certification" ADD COLUMN "extras" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "ProfileActivity" ADD COLUMN "extras" JSONB NOT NULL DEFAULT '[]';
