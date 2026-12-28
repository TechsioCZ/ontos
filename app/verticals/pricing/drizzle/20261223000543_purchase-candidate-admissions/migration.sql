CREATE TABLE "pricing"."purchase_candidate_admissions" (
	"tenant_id" uuid,
	"legal_entity_id" uuid,
	"storefront_id" text,
	"principal_id" uuid,
	"candidate_digest" text,
	"context_ref_hash" text,
	"admitted_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pricing_purchase_candidate_admissions_pk" PRIMARY KEY("tenant_id","legal_entity_id","storefront_id","principal_id","candidate_digest","context_ref_hash"),
	CONSTRAINT "pricing_purchase_candidate_admissions_storefront_ck" CHECK (length("storefront_id") between 1 and 300),
	CONSTRAINT "pricing_purchase_candidate_admissions_candidate_ck" CHECK ("candidate_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "pricing_purchase_candidate_admissions_context_ck" CHECK ("context_ref_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "pricing_purchase_candidate_admissions_period_ck" CHECK ("expires_at" > "admitted_at" and "expires_at" <= "admitted_at" + interval '300 seconds')
);
--> statement-breakpoint
ALTER TABLE "pricing"."purchase_candidate_admissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "pricing_purchase_candidate_admissions_expiry_idx" ON "pricing"."purchase_candidate_admissions" ("tenant_id","legal_entity_id","expires_at");--> statement-breakpoint
CREATE POLICY "pricing_purchase_candidate_admissions_scope_select" ON "pricing"."purchase_candidate_admissions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("pricing"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "pricing"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "pricing_purchase_candidate_admissions_scope_insert" ON "pricing"."purchase_candidate_admissions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("pricing"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "pricing"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "pricing_purchase_candidate_admissions_scope_update" ON "pricing"."purchase_candidate_admissions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("pricing"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "pricing"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("pricing"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "pricing"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "pricing_purchase_candidate_admissions_scope_delete" ON "pricing"."purchase_candidate_admissions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("pricing"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "pricing"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "pricing"."purchase_candidate_admissions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "pricing"."purchase_candidate_admissions" FROM PUBLIC, "ontos_runtime";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "pricing"."purchase_candidate_admissions" TO "ontos_runtime";
