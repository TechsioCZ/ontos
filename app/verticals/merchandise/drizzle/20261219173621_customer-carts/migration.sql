CREATE TABLE "demo_merchandise"."customer_carts" (
	"legal_entity_id" uuid,
	"tenant_id" uuid,
	"customer_account_id" text,
	"market_id" uuid,
	"revision" integer NOT NULL,
	"collection" jsonb NOT NULL,
	CONSTRAINT "customer_carts_pkey" PRIMARY KEY("tenant_id","legal_entity_id","customer_account_id","market_id")
);
--> statement-breakpoint
ALTER TABLE "demo_merchandise"."customer_carts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "demo_merchandise_cart_scope_select" ON "demo_merchandise"."customer_carts" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("demo_merchandise"."customer_carts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."customer_carts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_cart_scope_insert" ON "demo_merchandise"."customer_carts" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("demo_merchandise"."customer_carts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."customer_carts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_cart_scope_update" ON "demo_merchandise"."customer_carts" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("demo_merchandise"."customer_carts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."customer_carts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("demo_merchandise"."customer_carts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."customer_carts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_cart_scope_delete" ON "demo_merchandise"."customer_carts" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("demo_merchandise"."customer_carts"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."customer_carts"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "demo_merchandise"."customer_carts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "demo_merchandise"."customer_carts" TO ontos_runtime;
