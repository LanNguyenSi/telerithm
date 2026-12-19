-- Ingest keys are kept only as the SHA-256 (lowercase hex) of the key the sender
-- holds, plus the masked display hint (what sourceKeyHint() in the backend
-- returns). The built-in sha256() of PostgreSQL 11 and later gives the same
-- digest as the backend's hashValue() (SHA-256 of the UTF-8 bytes), so a key
-- issued before this migration keeps authenticating.
--
-- The hint cannot be derived from a hash, so it is filled first, from the clear
-- key, by an SQL port of sourceKeyHint(): the prefix through the first
-- underscore (at most 8 characters), then ****, then the last four characters,
-- or exactly **** when fewer than 8 key characters would stay hidden. Lengths
-- are counted in characters, as the backend counts them for the ASCII keys it
-- generates.
--
-- ALTER COLUMN ... TYPE rewrites the table and rebuilds its indexes, so no row
-- version that holds a clear key stays in the file of the table (a plain UPDATE
-- of the key column would leave them until a vacuum). It does not reach
-- pg_statistic: if the table was analyzed, that catalog keeps sample values of
-- the old key column in dead rows, and VACUUM cannot run inside this
-- migration's transaction, so DEPLOYMENT.md has the operator run VACUUM FULL
-- pg_statistic after the deploy (one run covers this migration and the token
-- hashing one); the write-ahead log can hold the clear values for a while too.
-- The statements are written by hand because Prisma would generate a rename as
-- DROP COLUMN plus ADD COLUMN and lose the data. There is no BEGIN/COMMIT of
-- its own: Prisma runs the file as one script, and a failing statement undoes
-- the whole migration.

-- AlterTable
ALTER TABLE "LogSource" ADD COLUMN "keyHint" TEXT;

UPDATE "LogSource" AS s
SET "keyHint" = CASE
  WHEN char_length(s."apiKey") - char_length(p.prefix) - 4 < 8 THEN '****'
  ELSE p.prefix || '****' || right(s."apiKey", 4)
END
FROM (
  SELECT id,
         CASE
           WHEN position('_' in "apiKey") > 0 THEN left("apiKey", least(position('_' in "apiKey"), 8))
           ELSE ''
         END AS prefix
  FROM "LogSource"
) AS p
WHERE p.id = s.id;

ALTER TABLE "LogSource" ALTER COLUMN "keyHint" SET NOT NULL;

ALTER TABLE "LogSource" ALTER COLUMN "apiKey" TYPE TEXT USING encode(sha256(convert_to("apiKey", 'UTF8')), 'hex');
ALTER TABLE "LogSource" RENAME COLUMN "apiKey" TO "apiKeyHash";
ALTER INDEX "LogSource_apiKey_key" RENAME TO "LogSource_apiKeyHash_key";
