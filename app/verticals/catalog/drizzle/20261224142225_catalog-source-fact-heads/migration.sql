CREATE TABLE "catalog"."catalog_source_fact_heads" (
	"tenant_id" uuid,
	"issuer_id" text,
	"route_scope" text,
	"record_namespace" text,
	"entity_kind" text,
	"record_id" text,
	"fact" text,
	"source_order" bigint NOT NULL,
	"fact_revision" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_source_fact_heads_pk" PRIMARY KEY("tenant_id","issuer_id","route_scope","record_namespace","entity_kind","record_id","fact"),
	CONSTRAINT "catalog_source_fact_heads_order_ck" CHECK ("source_order" > 0),
	CONSTRAINT "catalog_source_fact_heads_revision_ck" CHECK ("fact_revision" > 0),
	CONSTRAINT "catalog_source_fact_heads_fact_ck" CHECK ("fact" = 'LIFECYCLE' or "fact" ~ '^TEXT:[^[:space:]]{2,64}$')
);
--> statement-breakpoint
ALTER TABLE "catalog"."catalog_source_fact_heads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "catalog"."catalog_source_fact_heads" ADD CONSTRAINT "catalog_source_fact_heads_correlation_fk" FOREIGN KEY ("tenant_id","issuer_id","route_scope","record_namespace","entity_kind","record_id") REFERENCES "catalog"."catalog_source_correlations"("tenant_id","issuer_id","route_scope","record_namespace","entity_kind","record_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "catalog_source_fact_heads_tenant_select" ON "catalog"."catalog_source_fact_heads" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("catalog"."catalog_source_fact_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_source_fact_heads_tenant_insert" ON "catalog"."catalog_source_fact_heads" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("catalog"."catalog_source_fact_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_source_fact_heads_tenant_update" ON "catalog"."catalog_source_fact_heads" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("catalog"."catalog_source_fact_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("catalog"."catalog_source_fact_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "catalog_source_fact_heads_tenant_delete" ON "catalog"."catalog_source_fact_heads" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("catalog"."catalog_source_fact_heads"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);