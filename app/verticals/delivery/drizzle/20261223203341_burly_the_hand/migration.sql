CREATE SCHEMA "delivery";
--> statement-breakpoint
CREATE TABLE "delivery"."configuration_audit" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"invocation" uuid,
	"actor" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"target" text NOT NULL,
	"changes" text[] NOT NULL,
	"previous" integer NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "configuration_audit_pkey" PRIMARY KEY("tenant_id","legal_entity_id","invocation")
);
--> statement-breakpoint
ALTER TABLE "delivery"."configuration_audit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "delivery"."configurations" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"state" jsonb NOT NULL,
	CONSTRAINT "configurations_pkey" PRIMARY KEY("tenant_id","legal_entity_id")
);
--> statement-breakpoint
ALTER TABLE "delivery"."configurations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "delivery"."health_observations" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"id" uuid DEFAULT gen_random_uuid(),
	"observation" jsonb NOT NULL,
	CONSTRAINT "health_observations_pkey" PRIMARY KEY("tenant_id","legal_entity_id","id")
);
--> statement-breakpoint
ALTER TABLE "delivery"."health_observations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "configuration_audit_select" ON "delivery"."configuration_audit" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("delivery"."configuration_audit"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configuration_audit"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_audit_insert" ON "delivery"."configuration_audit" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("delivery"."configuration_audit"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configuration_audit"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_audit_update" ON "delivery"."configuration_audit" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("delivery"."configuration_audit"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configuration_audit"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("delivery"."configuration_audit"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configuration_audit"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configuration_audit_delete" ON "delivery"."configuration_audit" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("delivery"."configuration_audit"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configuration_audit"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configurations_select" ON "delivery"."configurations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("delivery"."configurations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configurations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configurations_insert" ON "delivery"."configurations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("delivery"."configurations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configurations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configurations_update" ON "delivery"."configurations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("delivery"."configurations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configurations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("delivery"."configurations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configurations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "configurations_delete" ON "delivery"."configurations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("delivery"."configurations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."configurations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "health_observations_select" ON "delivery"."health_observations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("delivery"."health_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."health_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "health_observations_insert" ON "delivery"."health_observations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("delivery"."health_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."health_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "health_observations_update" ON "delivery"."health_observations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("delivery"."health_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."health_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("delivery"."health_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."health_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "health_observations_delete" ON "delivery"."health_observations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("delivery"."health_observations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "delivery"."health_observations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE "delivery"."configurations" FORCE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE "delivery"."configuration_audit" FORCE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE "delivery"."health_observations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT USAGE ON SCHEMA "delivery" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "delivery"."configurations", "delivery"."configuration_audit", "delivery"."health_observations" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "delivery"."configurations" TO ontos_runtime;
--> statement-breakpoint
GRANT INSERT ON TABLE "delivery"."configuration_audit" TO ontos_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "delivery"."health_observations" TO ontos_runtime;
