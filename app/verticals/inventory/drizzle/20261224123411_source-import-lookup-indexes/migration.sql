-- Both builds take a SHARE lock: reads go on, and writes to the one table wait while its index is built (measured
-- under 100 ms for 21,422 rows). Fail rather than queue behind live work: a lock not granted in 5 seconds, or a
-- statement that outlasts 30, rolls the whole migration back.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
CREATE INDEX "inventory_external_stock_correlations_external_value_idx" ON "inventory"."external_stock_correlations" ("tenant_id","external_value","identifier_kind");--> statement-breakpoint
CREATE INDEX "inventory_source_import_ledger_unresolved_idx" ON "inventory"."source_import_ledger" ("tenant_id","assertion_id") WHERE "status" = 'INDETERMINATE';
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
