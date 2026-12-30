-- A storefront listing leaves out the few source variants that are no main product. Without this index it opened the
-- document of every product of the company to find them, on every listing, search and navigation read.
-- Bound both the wait for the table and the time the build can hold up writers.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE INDEX "demo_merchandise_products_orphan" ON "demo_merchandise"."products" ("tenant_id","legal_entity_id","id") WHERE "document"->>'sourceBaseProduct' = 'false';--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
