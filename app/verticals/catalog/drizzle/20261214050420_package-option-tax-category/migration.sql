CREATE TABLE "catalog"."package_option_tax_category_revisions" (
	"tenant_id" uuid,
	"package_definition_id" uuid,
	"revision" integer,
	"category" text NOT NULL,
	"reason" text NOT NULL,
	"evidence_refs" text[] NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"acting_principal_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_package_option_tax_category_revisions_pk" PRIMARY KEY("tenant_id","package_definition_id","revision"),
	CONSTRAINT "catalog_package_option_tax_category_revisions_invocation_uk" UNIQUE("tenant_id","action_invocation_id"),
	CONSTRAINT "catalog_package_option_tax_category_revisions_number_ck" CHECK ("revision" > 0),
	CONSTRAINT "catalog_package_option_tax_category_revisions_category_ck" CHECK ("category" = btrim("category") and length("category") between 1 and 200),
	CONSTRAINT "catalog_package_option_tax_category_revisions_reason_ck" CHECK ("reason" = btrim("reason") and length("reason") between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "catalog"."package_option_tax_category_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "catalog"."package_option_tax_category_revisions" ADD CONSTRAINT "catalog_package_option_tax_category_revisions_package_fk" FOREIGN KEY ("tenant_id","package_definition_id") REFERENCES "catalog"."package_definitions"("tenant_id","package_definition_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "catalog_package_option_tax_category_revisions_tenant_select" ON "catalog"."package_option_tax_category_revisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."package_option_tax_category_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_package_option_tax_category_revisions_tenant_insert" ON "catalog"."package_option_tax_category_revisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."package_option_tax_category_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_package_option_tax_category_revisions_tenant_update" ON "catalog"."package_option_tax_category_revisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."package_option_tax_category_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."package_option_tax_category_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_package_option_tax_category_revisions_tenant_delete" ON "catalog"."package_option_tax_category_revisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."package_option_tax_category_revisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);