-- Rolling the access to the bank back to how 0220 left the schema (#1461).
--
-- What it costs an installation that runs it: every access of a business to
-- its bank with its sealed PIN. What was fetched stays, the transactions and
-- the statements belong to the books.
--
-- Run as the superuser, like every rollback. The audit log keeps its entries
-- about the table, the same choice as in every earlier rollback. The enum
-- value cannot be dropped, so the type is built again without it, as in the
-- rollback of 0054.

DROP TABLE "bank_accesses";--> statement-breakpoint
DELETE FROM "secrets" WHERE "purpose" = 'bank_pin';--> statement-breakpoint
ALTER TYPE "public"."secret_purpose" RENAME TO "secret_purpose_before";--> statement-breakpoint
CREATE TYPE "public"."secret_purpose" AS ENUM('smtp_password', 'site_access', 'imap_password');--> statement-breakpoint
ALTER TABLE "secrets" ALTER COLUMN "purpose" TYPE "public"."secret_purpose" USING "purpose"::text::"public"."secret_purpose";--> statement-breakpoint
DROP TYPE "public"."secret_purpose_before";
