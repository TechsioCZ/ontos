CREATE TABLE "symmy_integration"."variant_sales_terms" (
	"job_id" uuid NOT NULL,
	"tenant_id" uuid,
	"terms" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"variant_id" uuid,
	CONSTRAINT "symmy_variant_sales_terms_pk" PRIMARY KEY("tenant_id","variant_id"),
	CONSTRAINT "symmy_variant_sales_terms_terms_ck" CHECK (jsonb_typeof("terms") = 'object')
);
--> statement-breakpoint
ALTER TABLE "symmy_integration"."variant_sales_terms" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "symmy_variant_sales_terms_tenant_select" ON "symmy_integration"."variant_sales_terms" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("symmy_integration"."variant_sales_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_variant_sales_terms_tenant_insert" ON "symmy_integration"."variant_sales_terms" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("symmy_integration"."variant_sales_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_variant_sales_terms_tenant_update" ON "symmy_integration"."variant_sales_terms" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("symmy_integration"."variant_sales_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("symmy_integration"."variant_sales_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "symmy_variant_sales_terms_tenant_delete" ON "symmy_integration"."variant_sales_terms" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("symmy_integration"."variant_sales_terms"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
-- The ERP sales terms per Catalog Variant: the admission inserts and merges them, the copy into the shop reads them.
ALTER TABLE symmy_integration.variant_sales_terms FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE symmy_integration.variant_sales_terms FROM PUBLIC, ontos_runtime;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE symmy_integration.variant_sales_terms TO ontos_runtime;
