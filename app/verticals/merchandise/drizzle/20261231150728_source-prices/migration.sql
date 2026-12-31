-- Which price of Pricing the shop took last of each Catalog variant, and when the ERP stated its terms: a copy that read
-- earlier cannot write later, and a price ends in the shop only when this very one ended.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE TABLE "demo_merchandise"."source_price_observations" (
	"legal_entity_id" uuid,
	"tenant_id" uuid,
	"catalog_variant_id" text,
	"observed_at" timestamp with time zone,
	"price_id" uuid,
	"price_key" text,
	"price_minor" bigint,
	"removed" boolean DEFAULT false NOT NULL,
	"revision" integer,
	"terms_stated_at" timestamp with time zone,
	CONSTRAINT "source_price_observations_pkey" PRIMARY KEY("tenant_id","legal_entity_id","catalog_variant_id"),
	CONSTRAINT "demo_merchandise_source_price_whole_ck" CHECK (num_nonnulls("price_id", "price_key", "price_minor", "revision") in (0, 4)
        and ("price_id" is null or "observed_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "demo_merchandise"."source_price_observations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "demo_merchandise_source_price_scope_select" ON "demo_merchandise"."source_price_observations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("demo_merchandise"."source_price_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."source_price_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_source_price_scope_insert" ON "demo_merchandise"."source_price_observations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("demo_merchandise"."source_price_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."source_price_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_source_price_scope_update" ON "demo_merchandise"."source_price_observations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("demo_merchandise"."source_price_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."source_price_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("demo_merchandise"."source_price_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."source_price_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_source_price_scope_delete" ON "demo_merchandise"."source_price_observations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("demo_merchandise"."source_price_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."source_price_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "demo_merchandise"."source_price_observations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "demo_merchandise"."source_price_observations" TO ontos_runtime;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
