CREATE TABLE "assortment"."assortment_purchase_evidence_bindings" (
	"purchase_evidence_binding_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"tenant_id" uuid NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"decision_evidence_id" uuid NOT NULL,
	"component_evidence_ids" jsonb NOT NULL,
	"outcome" text NOT NULL,
	"candidate_digest" text NOT NULL,
	"context_digest" text NOT NULL,
	"operation" text NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_ref" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	CONSTRAINT "assortment_purchase_evidence_bindings_scope_id_uk" UNIQUE("tenant_id","legal_entity_id","purchase_evidence_binding_id"),
	CONSTRAINT "assortment_purchase_evidence_bindings_candidate_ck" CHECK ("candidate_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "assortment_purchase_evidence_bindings_context_ck" CHECK ("context_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "assortment_purchase_evidence_bindings_outcome_ck" CHECK ("outcome" in ('ELIGIBLE', 'INELIGIBLE')),
	CONSTRAINT "assortment_purchase_evidence_bindings_components_ck" CHECK (jsonb_typeof("component_evidence_ids") = 'array'),
	CONSTRAINT "assortment_purchase_evidence_bindings_operation_ck" CHECK ("operation" in ('READ', 'PREPARE')),
	CONSTRAINT "assortment_purchase_evidence_bindings_subject_ck" CHECK ("subject_kind" in ('GUEST', 'RETAIL_PROFILE', 'COUNTERPARTY')),
	CONSTRAINT "assortment_purchase_evidence_bindings_period_ck" CHECK ("valid_until" > "issued_at")
);
--> statement-breakpoint
ALTER TABLE "assortment"."assortment_purchase_evidence_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "assortment"."assortment_purchase_evidence_bindings" ADD CONSTRAINT "assortment_purchase_evidence_bindings_decision_fk" FOREIGN KEY ("tenant_id","legal_entity_id","decision_evidence_id") REFERENCES "assortment"."assortment_decision_evidence"("tenant_id","legal_entity_id","decision_evidence_id") ON DELETE RESTRICT;--> statement-breakpoint
CREATE POLICY "assortment_purchase_evidence_bindings_scope_select" ON "assortment"."assortment_purchase_evidence_bindings" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("assortment"."assortment_purchase_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_purchase_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "assortment_purchase_evidence_bindings_scope_insert" ON "assortment"."assortment_purchase_evidence_bindings" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("assortment"."assortment_purchase_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_purchase_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "assortment_purchase_evidence_bindings_scope_update" ON "assortment"."assortment_purchase_evidence_bindings" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("assortment"."assortment_purchase_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_purchase_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("assortment"."assortment_purchase_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_purchase_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "assortment_purchase_evidence_bindings_scope_delete" ON "assortment"."assortment_purchase_evidence_bindings" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("assortment"."assortment_purchase_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "assortment"."assortment_purchase_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "assortment_purchase_evidence_bindings_scope_request_select" ON "assortment"."assortment_purchase_evidence_bindings" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_purchase_evidence_bindings"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_purchase_evidence_bindings"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_purchase_evidence_bindings_scope_request_insert" ON "assortment"."assortment_purchase_evidence_bindings" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_purchase_evidence_bindings"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_purchase_evidence_bindings"."legal_entity_id" = (select trust.current_legal_entity_id()));
--> statement-breakpoint
CREATE FUNCTION "assortment"."reject_purchase_evidence_binding_mutation"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'assortment purchase evidence bindings are append-only' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "assortment_purchase_evidence_bindings_append_only"
  BEFORE UPDATE OR DELETE ON "assortment"."assortment_purchase_evidence_bindings"
  FOR EACH ROW EXECUTE FUNCTION "assortment"."reject_purchase_evidence_binding_mutation"();
