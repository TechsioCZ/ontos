CREATE TABLE "demo_merchandise"."storefront_feeds" (
	"legal_entity_id" uuid,
	"tenant_id" uuid,
	"feed" text,
	"last_run" jsonb,
	"last_run_started_at" timestamp with time zone,
	"market_id" uuid,
	"revision" integer DEFAULT 0 NOT NULL,
	"run_requested_at" timestamp with time zone,
	"settings" jsonb,
	"storefront_app_id" text,
	CONSTRAINT "storefront_feeds_pkey" PRIMARY KEY("tenant_id","legal_entity_id","storefront_app_id","market_id","feed")
);
--> statement-breakpoint
ALTER TABLE "demo_merchandise"."storefront_feeds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "demo_merchandise_feed_scope_select" ON "demo_merchandise"."storefront_feeds" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("demo_merchandise"."storefront_feeds"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."storefront_feeds"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_feed_scope_insert" ON "demo_merchandise"."storefront_feeds" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("demo_merchandise"."storefront_feeds"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."storefront_feeds"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_feed_scope_update" ON "demo_merchandise"."storefront_feeds" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("demo_merchandise"."storefront_feeds"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."storefront_feeds"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("demo_merchandise"."storefront_feeds"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."storefront_feeds"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_feed_scope_delete" ON "demo_merchandise"."storefront_feeds" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("demo_merchandise"."storefront_feeds"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."storefront_feeds"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "demo_merchandise"."storefront_feeds" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "demo_merchandise"."storefront_feeds" TO ontos_runtime;
