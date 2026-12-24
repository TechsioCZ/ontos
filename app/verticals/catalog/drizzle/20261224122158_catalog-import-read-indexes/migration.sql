-- Each build takes a SHARE lock on its one table and holds it to the commit: reads go on, writes wait. No live
-- transaction writes two of these tables, so their order cannot deadlock with one.
-- Fail rather than queue in front of live work: a lock not granted in 5 seconds, or a statement that outlasts 30,
-- rolls the whole migration back.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
CREATE INDEX "catalog_source_correlations_product_idx" ON "catalog"."catalog_source_correlations" ("tenant_id","product_id");--> statement-breakpoint
CREATE INDEX "catalog_gtin_assignments_variant_idx" ON "catalog"."commercial_gtin_assignments" ("tenant_id","variant_id");--> statement-breakpoint
CREATE INDEX "catalog_sku_assignment_revisions_invocation_idx" ON "catalog"."commercial_sku_assignment_revisions" ("tenant_id","action_invocation_id");
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
