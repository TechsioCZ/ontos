CREATE TABLE "demo_merchandise"."abandoned_submissions" (
	"legal_entity_id" uuid,
	"tenant_id" uuid,
	"abandoned_at" timestamp with time zone NOT NULL,
	"client_request_id" text,
	CONSTRAINT "abandoned_submissions_pkey" PRIMARY KEY("tenant_id","legal_entity_id","client_request_id")
);
--> statement-breakpoint
ALTER TABLE "demo_merchandise"."abandoned_submissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "demo_merchandise_abandoned_submission_scope_select" ON "demo_merchandise"."abandoned_submissions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("demo_merchandise"."abandoned_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."abandoned_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_abandoned_submission_scope_insert" ON "demo_merchandise"."abandoned_submissions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("demo_merchandise"."abandoned_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."abandoned_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_abandoned_submission_scope_update" ON "demo_merchandise"."abandoned_submissions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("demo_merchandise"."abandoned_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."abandoned_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("demo_merchandise"."abandoned_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."abandoned_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "demo_merchandise_abandoned_submission_scope_delete" ON "demo_merchandise"."abandoned_submissions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("demo_merchandise"."abandoned_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "demo_merchandise"."abandoned_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "demo_merchandise"."abandoned_submissions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "demo_merchandise"."abandoned_submissions" TO ontos_runtime;
