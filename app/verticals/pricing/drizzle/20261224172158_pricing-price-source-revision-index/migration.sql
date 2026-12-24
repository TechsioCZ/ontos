-- The foreign-key check of a delivery names the assertion it needs. Led by the Price, this index cost PostgreSQL the same
-- as the unique keys that find that assertion, and where it won, as in a database restored from a dump, the check read
-- the earlier assertions of the Price too. Led by the Revision, it serves only lookups that name a Revision.
--
-- Fail rather than queue in front of live work: a lock not granted in 5 seconds, or a statement that outlasts 30,
-- rolls the whole migration back. DROP INDEX makes reads of the source assertions wait too, until the commit.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
DROP INDEX "pricing"."pricing_price_source_assertions_revision_idx";--> statement-breakpoint
CREATE INDEX "pricing_price_source_assertions_revision_idx" ON "pricing"."price_source_assertions" ("tenant_id","legal_entity_id","price_revision_id","price_id");--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
