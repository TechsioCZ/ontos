CREATE TABLE "availability"."cart_evidence_bindings" (
	"candidate_digest" text NOT NULL,
	"cart_evidence_binding_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"context_digest" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"outcome" text NOT NULL,
	"request" jsonb NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_ref" text NOT NULL,
	"tenant_id" uuid NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	CONSTRAINT "availability_cart_evidence_bindings_scope_id_uk" UNIQUE("tenant_id","legal_entity_id","cart_evidence_binding_id"),
	CONSTRAINT "availability_cart_evidence_bindings_candidate_ck" CHECK ("candidate_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "availability_cart_evidence_bindings_context_ck" CHECK ("context_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "availability_cart_evidence_bindings_operation_ck" CHECK ("operation" in ('READ', 'PREPARE')),
	CONSTRAINT "availability_cart_evidence_bindings_outcome_ck" CHECK ("outcome" in ('AVAILABLE', 'UNAVAILABLE')),
	CONSTRAINT "availability_cart_evidence_bindings_subject_ck" CHECK ("subject_kind" in ('GUEST', 'RETAIL_PROFILE', 'COUNTERPARTY') and length("subject_ref") between 1 and 400),
	CONSTRAINT "availability_cart_evidence_bindings_period_ck" CHECK ("valid_until" > "issued_at"),
	CONSTRAINT "availability_cart_evidence_bindings_request_ck" CHECK (jsonb_typeof("request") = 'object' and octet_length("request"::text) <= 131072)
);
--> statement-breakpoint
ALTER TABLE "availability"."cart_evidence_bindings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "availability_cart_evidence_bindings_scope_select" ON "availability"."cart_evidence_bindings" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("availability"."cart_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."cart_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "availability_cart_evidence_bindings_scope_insert" ON "availability"."cart_evidence_bindings" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("availability"."cart_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."cart_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "availability_cart_evidence_bindings_scope_update" ON "availability"."cart_evidence_bindings" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("availability"."cart_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."cart_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("availability"."cart_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."cart_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "availability_cart_evidence_bindings_scope_delete" ON "availability"."cart_evidence_bindings" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("availability"."cart_evidence_bindings"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "availability"."cart_evidence_bindings"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
-- A binding is evidence of what Availability answered for one candidate: the runtime reads and appends it and never changes it.
GRANT SELECT, INSERT ON TABLE availability.cart_evidence_bindings TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION availability.reject_cart_evidence_binding_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'availability cart evidence bindings are append-only' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER cart_evidence_bindings_append_only BEFORE UPDATE OR DELETE ON availability.cart_evidence_bindings FOR EACH ROW EXECUTE FUNCTION availability.reject_cart_evidence_binding_mutation();
--> statement-breakpoint
ALTER TABLE availability.cart_evidence_bindings FORCE ROW LEVEL SECURITY;
