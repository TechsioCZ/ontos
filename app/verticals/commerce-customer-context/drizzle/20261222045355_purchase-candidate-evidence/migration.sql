CREATE TABLE "commerce_customer_context"."purchase_candidate_evidence" (
	"evidence_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"legal_entity_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"basis" jsonb NOT NULL,
	"candidate_digest" text NOT NULL,
	"context_digest" text NOT NULL,
	"holder_kind" text NOT NULL,
	"holder_ref" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"operation" text NOT NULL,
	"outcome_digest" text NOT NULL,
	"storefront_id" uuid NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	CONSTRAINT "ccc_purchase_candidate_evidence_scope_id_uk" UNIQUE("tenant_id","legal_entity_id","evidence_id"),
	CONSTRAINT "ccc_purchase_candidate_evidence_kind_ck" CHECK ("kind" in ('QUANTITY', 'CURRENCY', 'PAYMENT_TERMS')),
	CONSTRAINT "ccc_purchase_candidate_evidence_operation_ck" CHECK ("operation" in ('READ', 'PREPARE')),
	CONSTRAINT "ccc_purchase_candidate_evidence_holder_ck" CHECK ("holder_kind" in ('GUEST', 'RETAIL_PROFILE', 'COUNTERPARTY') and length("holder_ref") between 1 and 400),
	CONSTRAINT "ccc_purchase_candidate_evidence_digests_ck" CHECK ("candidate_digest" ~ '^[0-9a-f]{64}$' and "context_digest" ~ '^[0-9a-f]{64}$' and "outcome_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ccc_purchase_candidate_evidence_period_ck" CHECK ("valid_until" > "issued_at"),
	CONSTRAINT "ccc_purchase_candidate_evidence_basis_ck" CHECK (jsonb_typeof("basis") = 'object' and octet_length("basis"::text) <= 262144)
);
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."purchase_candidate_evidence" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "ccc_purchase_candidate_evidence_scope_select" ON "commerce_customer_context"."purchase_candidate_evidence" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_customer_context"."purchase_candidate_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."purchase_candidate_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_purchase_candidate_evidence_scope_insert" ON "commerce_customer_context"."purchase_candidate_evidence" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_customer_context"."purchase_candidate_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."purchase_candidate_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_purchase_candidate_evidence_scope_update" ON "commerce_customer_context"."purchase_candidate_evidence" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_customer_context"."purchase_candidate_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."purchase_candidate_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_customer_context"."purchase_candidate_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."purchase_candidate_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_purchase_candidate_evidence_scope_delete" ON "commerce_customer_context"."purchase_candidate_evidence" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_customer_context"."purchase_candidate_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."purchase_candidate_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "ccc_purchase_candidate_evidence_scope_owner_routine" ON "commerce_customer_context"."purchase_candidate_evidence" AS PERMISSIVE FOR ALL TO public USING ("commerce_customer_context"."purchase_candidate_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."purchase_candidate_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_customer_context"."purchase_candidate_evidence"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_customer_context"."purchase_candidate_evidence"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
-- E29 #1950, #1959, #1960: what Customer Context answered for one purchase candidate is evidence. The runtime reads it for
-- exactly its Tenant and company through the routines below and appends it; it never changes or deletes it.
ALTER TABLE "commerce_customer_context"."purchase_candidate_evidence" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_customer_context"."purchase_candidate_evidence" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
CREATE TRIGGER "ccc_purchase_candidate_evidence_append_only"
BEFORE UPDATE OR DELETE ON "commerce_customer_context"."purchase_candidate_evidence"
FOR EACH ROW EXECUTE FUNCTION "commerce_customer_context"."reject_append_only_mutation"();
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."record_purchase_candidate_evidence"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_storefront_id uuid, p_kind text, p_candidate_digest text,
  p_context_digest text, p_operation text, p_holder_kind text, p_holder_ref text, p_outcome_digest text,
  p_issued_at timestamptz, p_valid_until timestamptz, p_basis jsonb
)
RETURNS TABLE (evidence_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_storefront_id IS NULL THEN
    RAISE EXCEPTION 'invalid scoped purchase candidate evidence' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  INSERT INTO commerce_customer_context.purchase_candidate_evidence AS evidence (
    tenant_id, legal_entity_id, storefront_id, kind, candidate_digest, context_digest, operation, holder_kind,
    holder_ref, outcome_digest, issued_at, valid_until, basis
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_storefront_id, p_kind, p_candidate_digest, p_context_digest, p_operation,
    p_holder_kind, p_holder_ref, p_outcome_digest, p_issued_at, p_valid_until, p_basis
  )
  RETURNING evidence.evidence_id;
END;
$function$;
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."read_purchase_candidate_evidence"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_kind text, p_evidence_id uuid
)
RETURNS TABLE (
  storefront_id uuid, candidate_digest text, context_digest text, operation text, holder_kind text, holder_ref text,
  outcome_digest text, issued_at timestamptz, valid_until timestamptz, basis jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_kind IS NULL OR p_evidence_id IS NULL THEN
    RAISE EXCEPTION 'invalid scoped purchase candidate evidence request' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT evidence.storefront_id, evidence.candidate_digest, evidence.context_digest, evidence.operation,
         evidence.holder_kind, evidence.holder_ref, evidence.outcome_digest, evidence.issued_at, evidence.valid_until,
         evidence.basis
    FROM commerce_customer_context.purchase_candidate_evidence AS evidence
   WHERE evidence.tenant_id = p_tenant_id
     AND evidence.legal_entity_id = p_legal_entity_id
     AND evidence.kind = p_kind
     AND evidence.evidence_id = p_evidence_id;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."record_purchase_candidate_evidence"(uuid, uuid, uuid, text, text, text, text, text, text, text, timestamptz, timestamptz, jsonb) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_purchase_candidate_evidence"(uuid, uuid, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."record_purchase_candidate_evidence"(uuid, uuid, uuid, text, text, text, text, text, text, text, timestamptz, timestamptz, jsonb) TO "ontos_runtime";
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_purchase_candidate_evidence"(uuid, uuid, text, uuid) TO "ontos_runtime";
