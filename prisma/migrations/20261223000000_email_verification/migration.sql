-- When the person proved the address is theirs.
ALTER TABLE "User" ADD COLUMN "emailVerifiedAt" TIMESTAMP(3);
-- Accounts from before this existed keep working.
UPDATE "User" SET "emailVerifiedAt" = "createdAt";
