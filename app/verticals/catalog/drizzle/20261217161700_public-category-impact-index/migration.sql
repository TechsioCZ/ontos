-- Category catch-up (catalog.public_category_changes) reads the CATEGORY-keyed impacts above an epoch through this
-- partial index, so one statement with many Product impacts neither costs it a scan nor makes it restart. Additive:
-- existing rows are only indexed.
-- A migration batch runs in one transaction, and an earlier migration of the batch may leave impacts whose deferred
-- settle trigger has not fired yet; PostgreSQL refuses to build an index over a table with pending trigger events
-- (55006). Settle them first, then give the trigger back its deferred mode for the rest of the batch.
SET CONSTRAINTS "catalog"."catalog_search_source_impacts_settle" IMMEDIATE;
--> statement-breakpoint
CREATE INDEX "catalog_search_source_impacts_category_epoch_idx" ON "catalog"."search_source_impacts" ("tenant_id","epoch","impact_seq") WHERE "shared_kind" = 'CATEGORY';
--> statement-breakpoint
SET CONSTRAINTS "catalog"."catalog_search_source_impacts_settle" DEFERRED;
