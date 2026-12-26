CREATE TABLE "tax"."purchase_gross_basis_evidence" (
	"candidate_digest" text NOT NULL,
	"evidence_ref" text,
	"holder_hash" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"legal_entity_id" uuid,
	"payload" jsonb NOT NULL,
	"tenant_id" uuid,
	"valid_until" timestamp with time zone NOT NULL,
	CONSTRAINT "tax_purchase_gross_basis_evidence_pk" PRIMARY KEY("tenant_id","legal_entity_id","evidence_ref"),
	CONSTRAINT "tax_purchase_gross_basis_evidence_ref_ck" CHECK ("evidence_ref" ~ '^tax:gross-basis:[0-9a-f]{64}$'),
	CONSTRAINT "tax_purchase_gross_basis_evidence_candidate_ck" CHECK ("candidate_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "tax_purchase_gross_basis_evidence_holder_ck" CHECK ("holder_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "tax_purchase_gross_basis_evidence_period_ck" CHECK ("valid_until" > "issued_at" and "valid_until" <= "issued_at" + interval '300 seconds')
);
--> statement-breakpoint
ALTER TABLE "tax"."purchase_gross_basis_evidence" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "tax_purchase_gross_basis_evidence_expiry_idx" ON "tax"."purchase_gross_basis_evidence" ("tenant_id","legal_entity_id","valid_until");--> statement-breakpoint
CREATE POLICY "tax_purchase_gross_basis_evidence_scope_select" ON "tax"."purchase_gross_basis_evidence" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("tax"."purchase_gross_basis_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."purchase_gross_basis_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tax_purchase_gross_basis_evidence_scope_insert" ON "tax"."purchase_gross_basis_evidence" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("tax"."purchase_gross_basis_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."purchase_gross_basis_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tax_purchase_gross_basis_evidence_scope_update" ON "tax"."purchase_gross_basis_evidence" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("tax"."purchase_gross_basis_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."purchase_gross_basis_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("tax"."purchase_gross_basis_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."purchase_gross_basis_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tax_purchase_gross_basis_evidence_scope_delete" ON "tax"."purchase_gross_basis_evidence" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("tax"."purchase_gross_basis_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "tax"."purchase_gross_basis_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "tax"."purchase_gross_basis_evidence" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
REVOKE ALL ON TABLE "tax"."purchase_gross_basis_evidence" FROM PUBLIC, "ontos_runtime";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "tax"."purchase_gross_basis_evidence" TO "ontos_runtime";
