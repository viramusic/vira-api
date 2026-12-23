-- Case-insensitive unique usernames. Existing duplicates get a stable suffix from their id.
ALTER TABLE "User" ADD COLUMN "usernameKey" TEXT;

UPDATE "User"
SET "usernameKey" = NULLIF(lower(btrim("username")), '');

UPDATE "User"
SET "usernameKey" = 'user-' || lower(substr("id", 1, 12))
WHERE "usernameKey" IS NULL;

WITH ranked AS (
  SELECT "id", "usernameKey",
         ROW_NUMBER() OVER (PARTITION BY "usernameKey" ORDER BY "createdAt", "id") AS rn
  FROM "User"
)
UPDATE "User" u
SET "usernameKey" = ranked."usernameKey" || '~' || lower(substr(u."id", 1, 12))
FROM ranked
WHERE u."id" = ranked."id" AND ranked.rn > 1;

ALTER TABLE "User" ALTER COLUMN "usernameKey" SET NOT NULL;
CREATE UNIQUE INDEX "User_usernameKey_key" ON "User"("usernameKey");
