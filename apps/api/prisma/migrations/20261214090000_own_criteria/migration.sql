-- The employer's marks on their own scoring criteria, per application.
ALTER TABLE "Application" ADD COLUMN "ownMarks" JSONB;
