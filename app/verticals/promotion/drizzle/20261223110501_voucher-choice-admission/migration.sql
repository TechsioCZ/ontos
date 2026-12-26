CREATE TABLE "promotion"."purchase_candidate_admissions" (
	"admitted_at" timestamp with time zone NOT NULL,
	"candidate_digest" text,
	"context_ref_hash" text,
	"expires_at" timestamp with time zone NOT NULL,
	"legal_entity_id" uuid,
	"principal_id" uuid,
	"storefront_id" text,
	"tenant_id" uuid,
	CONSTRAINT "promotion_purchase_candidate_admissions_pk" PRIMARY KEY("tenant_id","legal_entity_id","storefront_id","principal_id","candidate_digest","context_ref_hash"),
	CONSTRAINT "promotion_purchase_candidate_admissions_storefront_ck" CHECK (length("storefront_id") between 1 and 300),
	CONSTRAINT "promotion_purchase_candidate_admissions_candidate_ck" CHECK ("candidate_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "promotion_purchase_candidate_admissions_context_ck" CHECK ("context_ref_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "promotion_purchase_candidate_admissions_period_ck" CHECK ("expires_at" > "admitted_at" and "expires_at" <= "admitted_at" + interval '300 seconds')
);
--> statement-breakpoint
ALTER TABLE "promotion"."purchase_candidate_admissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "promotion"."voucher_choice_confirmations" (
	"candidate_digest" text,
	"choices_hash" text,
	"confirmed_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"holder_principal_id" uuid,
	"legal_entity_id" uuid,
	"storefront_id" text,
	"tenant_id" uuid,
	CONSTRAINT "promotion_voucher_choice_confirmations_pk" PRIMARY KEY("tenant_id","legal_entity_id","storefront_id","holder_principal_id","candidate_digest","choices_hash"),
	CONSTRAINT "promotion_voucher_choice_confirmations_storefront_ck" CHECK (length("storefront_id") between 1 and 300),
	CONSTRAINT "promotion_voucher_choice_confirmations_candidate_ck" CHECK ("candidate_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "promotion_voucher_choice_confirmations_choices_ck" CHECK ("choices_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "promotion_voucher_choice_confirmations_period_ck" CHECK ("expires_at" > "confirmed_at" and "expires_at" <= "confirmed_at" + interval '300 seconds')
);
--> statement-breakpoint
ALTER TABLE "promotion"."voucher_choice_confirmations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "promotion_purchase_candidate_admissions_expiry_idx" ON "promotion"."purchase_candidate_admissions" ("tenant_id","legal_entity_id","expires_at");--> statement-breakpoint
CREATE INDEX "promotion_voucher_choice_confirmations_expiry_idx" ON "promotion"."voucher_choice_confirmations" ("tenant_id","legal_entity_id","expires_at");--> statement-breakpoint
CREATE POLICY "promotion_purchase_candidate_admissions_scope_select" ON "promotion"."purchase_candidate_admissions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("promotion"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "promotion_purchase_candidate_admissions_scope_insert" ON "promotion"."purchase_candidate_admissions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("promotion"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "promotion_purchase_candidate_admissions_scope_update" ON "promotion"."purchase_candidate_admissions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("promotion"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("promotion"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "promotion_purchase_candidate_admissions_scope_delete" ON "promotion"."purchase_candidate_admissions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("promotion"."purchase_candidate_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."purchase_candidate_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "promotion_voucher_choice_confirmations_scope_select" ON "promotion"."voucher_choice_confirmations" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("promotion"."voucher_choice_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."voucher_choice_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "promotion_voucher_choice_confirmations_scope_insert" ON "promotion"."voucher_choice_confirmations" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("promotion"."voucher_choice_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."voucher_choice_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "promotion_voucher_choice_confirmations_scope_update" ON "promotion"."voucher_choice_confirmations" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("promotion"."voucher_choice_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."voucher_choice_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("promotion"."voucher_choice_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."voucher_choice_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "promotion_voucher_choice_confirmations_scope_delete" ON "promotion"."voucher_choice_confirmations" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("promotion"."voucher_choice_confirmations"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "promotion"."voucher_choice_confirmations"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
-- Owner infrastructure hardening for the short-lived customer admission and workload confirmation records.
ALTER TABLE "promotion"."purchase_candidate_admissions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "promotion"."voucher_choice_confirmations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "promotion"."purchase_candidate_admissions" FROM PUBLIC, "ontos_runtime";--> statement-breakpoint
REVOKE ALL ON TABLE "promotion"."voucher_choice_confirmations" FROM PUBLIC, "ontos_runtime";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "promotion"."purchase_candidate_admissions" TO "ontos_runtime";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "promotion"."voucher_choice_confirmations" TO "ontos_runtime";
