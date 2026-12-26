CREATE TABLE "availability"."purchase_admissions" (
	"candidate_digest" text,
	"context_ref_hash" text,
	"expires_at" timestamp with time zone NOT NULL,
	"legal_entity_id" uuid,
	"principal_id" uuid,
	"storefront_id" text,
	"tenant_id" uuid,
	CONSTRAINT "availability_purchase_admissions_pk" PRIMARY KEY("tenant_id","legal_entity_id","storefront_id","principal_id","candidate_digest","context_ref_hash"),
	CONSTRAINT "availability_purchase_admissions_candidate_ck" CHECK ("candidate_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "availability_purchase_admissions_context_ck" CHECK ("context_ref_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "availability_purchase_admissions_storefront_ck" CHECK (length("storefront_id") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "availability"."purchase_admissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "availability_purchase_admissions_expiry_idx" ON "availability"."purchase_admissions" ("expires_at");--> statement-breakpoint
CREATE POLICY "availability_purchase_admissions_scope_select" ON "availability"."purchase_admissions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("availability"."purchase_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."purchase_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "availability_purchase_admissions_scope_insert" ON "availability"."purchase_admissions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("availability"."purchase_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."purchase_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "availability_purchase_admissions_scope_update" ON "availability"."purchase_admissions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("availability"."purchase_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."purchase_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("availability"."purchase_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."purchase_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "availability_purchase_admissions_scope_delete" ON "availability"."purchase_admissions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("availability"."purchase_admissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."purchase_admissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
-- An admission is the customer's own short-lived record: the runtime reads and appends it and only moves its expiry.
GRANT SELECT, INSERT ON TABLE availability.purchase_admissions TO ontos_runtime;
--> statement-breakpoint
GRANT UPDATE (expires_at) ON TABLE availability.purchase_admissions TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE availability.purchase_admissions FORCE ROW LEVEL SECURITY;
