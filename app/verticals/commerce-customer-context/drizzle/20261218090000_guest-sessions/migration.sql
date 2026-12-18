-- Main created this table in 20261210180654_guest-sessions, which demo never applied. Demo takes main's Guest
-- sessions (#1773, #1803), so the same statements run after demo's own history.
CREATE TABLE "commerce_customer_context"."guest_sessions" (
	"guest_session_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"legal_entity_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"storefront_app_id" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"current_revision" integer DEFAULT 1 NOT NULL,
	"action_invocation_id" uuid NOT NULL,
	"actor_principal_id" uuid NOT NULL,
	"reason" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ccc_guest_sessions_scope_id_uk" UNIQUE("tenant_id","legal_entity_id","guest_session_id"),
	CONSTRAINT "ccc_guest_sessions_storefront_ck" CHECK ("storefront_app_id" = btrim("storefront_app_id") and length("storefront_app_id") > 0),
	CONSTRAINT "ccc_guest_sessions_lifetime_ck" CHECK ("expires_at" > "issued_at"),
	CONSTRAINT "ccc_guest_sessions_revision_ck" CHECK ("current_revision" = case when "revoked_at" is null then 1 else 2 end)
);
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."guest_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "ccc_guest_sessions_scope_select" ON "commerce_customer_context"."guest_sessions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_customer_context"."guest_sessions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."guest_sessions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_guest_sessions_scope_insert" ON "commerce_customer_context"."guest_sessions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_customer_context"."guest_sessions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."guest_sessions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_guest_sessions_scope_update" ON "commerce_customer_context"."guest_sessions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_customer_context"."guest_sessions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."guest_sessions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_customer_context"."guest_sessions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."guest_sessions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_guest_sessions_scope_delete" ON "commerce_customer_context"."guest_sessions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_customer_context"."guest_sessions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."guest_sessions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_guest_sessions_scope_owner_routine" ON "commerce_customer_context"."guest_sessions" AS PERMISSIVE FOR ALL TO public USING ("commerce_customer_context"."guest_sessions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."guest_sessions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_customer_context"."guest_sessions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."guest_sessions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
