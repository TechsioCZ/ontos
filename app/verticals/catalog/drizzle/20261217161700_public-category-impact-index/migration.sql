-- Category catch-up (catalog.public_category_changes) reads the CATEGORY-keyed impacts above an epoch through this
-- partial index, so one statement with many Product impacts neither costs it a scan nor makes it restart. Additive:
-- existing rows are only indexed.
CREATE INDEX "catalog_search_source_impacts_category_epoch_idx" ON "catalog"."search_source_impacts" ("tenant_id","epoch","impact_seq") WHERE "shared_kind" = 'CATEGORY';
