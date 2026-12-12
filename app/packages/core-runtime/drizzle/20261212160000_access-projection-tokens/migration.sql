CREATE TABLE "core"."access_projection_tokens" (
	"projection_token" text NOT NULL,
	"tenant_id" uuid PRIMARY KEY,
	CONSTRAINT "access_projection_tokens_token_ck" CHECK (length("projection_token") between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "core"."access_projection_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "core"."access_projection_tokens" ADD CONSTRAINT "access_projection_tokens_tenant_id_tenants_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "core"."tenants"("tenant_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "access_projection_tokens_select" ON "core"."access_projection_tokens" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "access_projection_tokens_insert" ON "core"."access_projection_tokens" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "access_projection_tokens_update" ON "core"."access_projection_tokens" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid) WITH CHECK ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "access_projection_tokens_delete" ON "core"."access_projection_tokens" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("core"."access_projection_tokens"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "access_projection_tokens_gateway_request_select" ON "core"."access_projection_tokens" AS PERMISSIVE FOR SELECT TO "assortment_runtime", "party_registry_runtime" USING ("core"."access_projection_tokens"."tenant_id" = (select trust.current_tenant_id()));