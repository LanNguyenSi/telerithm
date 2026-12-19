-- Session and invite tokens are kept only as the SHA-256 (lowercase hex) of the
-- value the client holds. The built-in sha256() of PostgreSQL 11 and later gives
-- the same digest as the backend's hashValue() (SHA-256 of the UTF-8 bytes), so
-- a session or an invite created before this migration keeps working.
--
-- ALTER COLUMN ... TYPE rewrites the table, so no row version that holds a clear
-- token stays in the data files (a plain UPDATE would leave them until a
-- vacuum). The statements are written by hand because Prisma would generate a
-- rename as DROP COLUMN plus ADD COLUMN and lose the data. There is no
-- BEGIN/COMMIT of its own: Prisma runs the file as one script, and a failing
-- statement undoes the whole migration.

-- AlterTable
ALTER TABLE "Session" ALTER COLUMN "token" TYPE TEXT USING encode(sha256(convert_to("token", 'UTF8')), 'hex');
ALTER TABLE "Session" RENAME COLUMN "token" TO "tokenHash";
ALTER INDEX "Session_token_key" RENAME TO "Session_tokenHash_key";

-- AlterTable
ALTER TABLE "TeamInvite" ALTER COLUMN "token" TYPE TEXT USING encode(sha256(convert_to("token", 'UTF8')), 'hex');
ALTER TABLE "TeamInvite" RENAME COLUMN "token" TO "tokenHash";
ALTER INDEX "TeamInvite_token_key" RENAME TO "TeamInvite_tokenHash_key";
