-- Fail instead of queuing an exclusive schema lock in front of live Catalog traffic.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
ALTER TABLE "catalog"."commercial_sku_assignment_revisions" ADD COLUMN "previous_source_product_id" uuid;--> statement-breakpoint
ALTER TABLE "catalog"."commercial_sku_assignment_revisions" ADD COLUMN "previous_source_variant_id" uuid;--> statement-breakpoint
ALTER TABLE "catalog"."commercial_sku_assignment_revisions" ADD COLUMN "source_root_product_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_sku_source_successor_uk" ON "catalog"."commercial_sku_assignment_revisions" ("tenant_id","previous_source_variant_id") WHERE "previous_source_variant_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_sku_source_predecessor_uk" ON "catalog"."commercial_sku_assignment_revisions" ("tenant_id","variant_id") WHERE "previous_source_variant_id" is not null;--> statement-breakpoint
ALTER TABLE "catalog"."commercial_sku_assignment_revisions" ADD CONSTRAINT "catalog_sku_previous_source_variant_fk" FOREIGN KEY ("tenant_id","previous_source_product_id","previous_source_variant_id") REFERENCES "catalog"."product_variants"("tenant_id","product_id","variant_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."commercial_sku_assignment_revisions" ADD CONSTRAINT "catalog_sku_source_root_product_fk" FOREIGN KEY ("tenant_id","source_root_product_id") REFERENCES "catalog"."products"("tenant_id","product_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."commercial_sku_assignment_revisions" ADD CONSTRAINT "catalog_sku_source_continuation_ck" CHECK (("previous_source_product_id" is null and "previous_source_variant_id" is null and "source_root_product_id" is null)
        or ("change_kind" = 'CORRECT' and "package_definition_id" is null and "previous_source_product_id" is not null
          and "previous_source_variant_id" is not null and "source_root_product_id" is not null
          and "previous_source_product_id" <> "product_id" and "source_root_product_id" <> "product_id"));--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
