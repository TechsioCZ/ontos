CREATE TABLE "catalog"."catalog_category_source_correlations" (
	"tenant_id" uuid,
	"issuer_id" text,
	"route_scope" text,
	"record_namespace" text,
	"record_id" text,
	"mapping_revision" text NOT NULL,
	"category_id" uuid NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_category_source_correlations_pk" PRIMARY KEY("tenant_id","issuer_id","route_scope","record_namespace","record_id"),
	CONSTRAINT "catalog_category_source_correlations_parts_ck" CHECK ("issuer_id" = btrim("issuer_id") and length("issuer_id") between 1 and 300 and "route_scope" = btrim("route_scope") and length("route_scope") between 1 and 300 and "record_namespace" = btrim("record_namespace") and length("record_namespace") between 1 and 300 and "record_id" = btrim("record_id") and length("record_id") between 1 and 300 and "mapping_revision" = btrim("mapping_revision") and length("mapping_revision") between 1 and 300)
);
--> statement-breakpoint
ALTER TABLE "catalog"."catalog_category_source_correlations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "catalog"."product_categories" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "catalog"."product_categories" ADD COLUMN "hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "catalog"."product_category_events" ADD COLUMN "previous_position" integer;--> statement-breakpoint
ALTER TABLE "catalog"."product_category_events" ADD COLUMN "next_position" integer;--> statement-breakpoint
ALTER TABLE "catalog"."product_category_events" ADD COLUMN "previous_hidden" boolean;--> statement-breakpoint
ALTER TABLE "catalog"."product_category_events" ADD COLUMN "next_hidden" boolean;--> statement-breakpoint
ALTER TABLE "catalog"."product_supplementary_fact_revisions" ADD COLUMN "tax_category" text;--> statement-breakpoint
ALTER TABLE "catalog"."product_supplementary_facts" ADD COLUMN "tax_category" text;--> statement-breakpoint
DROP INDEX "catalog"."catalog_product_category_events_category_revision_uk";--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_product_category_events_category_revision_uk" ON "catalog"."product_category_events" ("tenant_id","category_id","category_revision") WHERE "change_kind" in ('CREATED', 'RENAMED', 'REVISED', 'MOVED', 'RETIRED');--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_category_source_correlations_category_uk" ON "catalog"."catalog_category_source_correlations" ("tenant_id","issuer_id","route_scope","record_namespace","category_id");--> statement-breakpoint
ALTER TABLE "catalog"."catalog_category_source_correlations" ADD CONSTRAINT "catalog_category_source_correlations_category_fk" FOREIGN KEY ("tenant_id","category_id") REFERENCES "catalog"."product_categories"("tenant_id","category_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."product_categories" ADD CONSTRAINT "catalog_product_categories_position_ck" CHECK ("position" >= 0);--> statement-breakpoint
ALTER TABLE "catalog"."product_supplementary_facts" ADD CONSTRAINT "catalog_product_supplementary_facts_tax_category_ck" CHECK ("tax_category" is null or ("tax_category" = btrim("tax_category") and length("tax_category") between 1 and 200));--> statement-breakpoint
ALTER TABLE "catalog"."product_category_events" DROP CONSTRAINT "catalog_product_category_events_kind_ck", ADD CONSTRAINT "catalog_product_category_events_kind_ck" CHECK ("change_kind" in ('CREATED', 'RENAMED', 'REVISED', 'MOVED', 'RETIRED', 'ASSIGNED', 'UNASSIGNED'));--> statement-breakpoint
ALTER TABLE "catalog"."product_category_events" DROP CONSTRAINT "catalog_product_category_events_snapshot_ck", ADD CONSTRAINT "catalog_product_category_events_snapshot_ck" CHECK ("change_kind" not in ('CREATED', 'RENAMED', 'REVISED', 'MOVED', 'RETIRED') or ("next_name" is not null and "next_lifecycle_state" is not null));--> statement-breakpoint
CREATE POLICY "catalog_category_source_correlations_tenant_select" ON "catalog"."catalog_category_source_correlations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."catalog_category_source_correlations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_category_source_correlations_tenant_insert" ON "catalog"."catalog_category_source_correlations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."catalog_category_source_correlations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_category_source_correlations_tenant_update" ON "catalog"."catalog_category_source_correlations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."catalog_category_source_correlations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."catalog_category_source_correlations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_category_source_correlations_tenant_delete" ON "catalog"."catalog_category_source_correlations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."catalog_category_source_correlations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);