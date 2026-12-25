CREATE TABLE "delivery"."service_decisions" (
	"legal_entity_id" uuid,
	"tenant_id" uuid,
	"id" uuid DEFAULT gen_random_uuid(),
	"target_ref" text NOT NULL,
	"route_revision" text NOT NULL,
	"route_ref" text NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"revision" text NOT NULL,
	CONSTRAINT "service_decisions_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id")
);
--> statement-breakpoint
ALTER TABLE "delivery"."service_decisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "delivery_service_lookup" ON "delivery"."service_decisions" ("tenant_id","legal_entity_id","target_ref","observed_at");--> statement-breakpoint
CREATE POLICY "service_decisions_select" ON "delivery"."service_decisions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("delivery"."service_decisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."service_decisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "service_decisions_insert" ON "delivery"."service_decisions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("delivery"."service_decisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."service_decisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "service_decisions_update" ON "delivery"."service_decisions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("delivery"."service_decisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."service_decisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("delivery"."service_decisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."service_decisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "service_decisions_delete" ON "delivery"."service_decisions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("delivery"."service_decisions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."service_decisions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "delivery"."service_decisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "delivery"."service_decisions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "delivery"."service_decisions" TO ontos_runtime;
