CREATE TABLE "catalog"."product_inventory_epochs" (
	"tenant_id" uuid PRIMARY KEY,
	"epoch" bigint NOT NULL,
	CONSTRAINT "catalog_product_inventory_epochs_positive_ck" CHECK ("epoch" > 0)
);
--> statement-breakpoint
ALTER TABLE "catalog"."product_inventory_epochs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "catalog_product_inventory_epochs_tenant_select" ON "catalog"."product_inventory_epochs" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."product_inventory_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_inventory_epochs_tenant_insert" ON "catalog"."product_inventory_epochs" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."product_inventory_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_inventory_epochs_tenant_update" ON "catalog"."product_inventory_epochs" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."product_inventory_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."product_inventory_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_inventory_epochs_tenant_delete" ON "catalog"."product_inventory_epochs" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."product_inventory_epochs"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);