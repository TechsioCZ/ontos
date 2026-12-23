CREATE TABLE "catalog"."product_supplementary_fact_revisions" (
	"tenant_id" uuid,
	"product_id" uuid,
	"revision" integer,
	"internal_description" text,
	"warranty_months" integer,
	"volume_unit" text,
	"reason" text NOT NULL,
	"evidence_refs" text[] NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_product_supplementary_fact_revisions_pk" PRIMARY KEY("tenant_id","product_id","revision"),
	CONSTRAINT "catalog_product_supplementary_fact_revisions_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "catalog_product_supplementary_fact_revisions_number_ck" CHECK ("revision" > 0),
	CONSTRAINT "catalog_product_supplementary_fact_revisions_reason_ck" CHECK ("reason" = btrim("reason") and length("reason") between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "catalog"."product_supplementary_fact_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "catalog"."product_supplementary_facts" (
	"tenant_id" uuid,
	"product_id" uuid,
	"current_revision" integer NOT NULL,
	"internal_description" text,
	"warranty_months" integer,
	"volume_unit" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_product_supplementary_facts_pk" PRIMARY KEY("tenant_id","product_id"),
	CONSTRAINT "catalog_product_supplementary_facts_revision_ck" CHECK ("current_revision" > 0),
	CONSTRAINT "catalog_product_supplementary_facts_internal_description_ck" CHECK ("internal_description" is null or ("internal_description" = btrim("internal_description") and length("internal_description") between 1 and 4000)),
	CONSTRAINT "catalog_product_supplementary_facts_warranty_ck" CHECK ("warranty_months" is null or "warranty_months" between 0 and 600),
	CONSTRAINT "catalog_product_supplementary_facts_volume_unit_ck" CHECK ("volume_unit" is null or ("volume_unit" = btrim("volume_unit") and length("volume_unit") between 1 and 80))
);
--> statement-breakpoint
ALTER TABLE "catalog"."product_supplementary_facts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "catalog"."product_localized_fact_revisions" ADD COLUMN "short_description" text;--> statement-breakpoint
ALTER TABLE "catalog"."product_localized_facts" ADD COLUMN "short_description" text;--> statement-breakpoint
ALTER TABLE "catalog"."product_supplementary_fact_revisions" ADD CONSTRAINT "catalog_product_supplementary_fact_revisions_fact_fk" FOREIGN KEY ("tenant_id","product_id") REFERENCES "catalog"."product_supplementary_facts"("tenant_id","product_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."product_supplementary_facts" ADD CONSTRAINT "catalog_product_supplementary_facts_product_fk" FOREIGN KEY ("tenant_id","product_id") REFERENCES "catalog"."products"("tenant_id","product_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "catalog"."product_localized_fact_revisions" ADD CONSTRAINT "catalog_product_localized_fact_revisions_short_description_ck" CHECK ("short_description" is null or ("short_description" = btrim("short_description") and length("short_description") between 1 and 1000));--> statement-breakpoint
ALTER TABLE "catalog"."product_localized_facts" ADD CONSTRAINT "catalog_product_localized_facts_short_description_ck" CHECK ("short_description" is null or ("short_description" = btrim("short_description") and length("short_description") between 1 and 1000));--> statement-breakpoint
CREATE POLICY "catalog_product_supplementary_fact_revisions_tenant_select" ON "catalog"."product_supplementary_fact_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."product_supplementary_fact_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_supplementary_fact_revisions_tenant_insert" ON "catalog"."product_supplementary_fact_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."product_supplementary_fact_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_supplementary_fact_revisions_tenant_update" ON "catalog"."product_supplementary_fact_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."product_supplementary_fact_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."product_supplementary_fact_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_supplementary_fact_revisions_tenant_delete" ON "catalog"."product_supplementary_fact_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."product_supplementary_fact_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_supplementary_facts_tenant_select" ON "catalog"."product_supplementary_facts" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."product_supplementary_facts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_supplementary_facts_tenant_insert" ON "catalog"."product_supplementary_facts" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."product_supplementary_facts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_supplementary_facts_tenant_update" ON "catalog"."product_supplementary_facts" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."product_supplementary_facts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."product_supplementary_facts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_product_supplementary_facts_tenant_delete" ON "catalog"."product_supplementary_facts" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."product_supplementary_facts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);