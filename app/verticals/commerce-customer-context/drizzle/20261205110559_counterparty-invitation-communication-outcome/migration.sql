-- #1405 INV-COM-12 (HR-12): the owner records what Communications proved about the Communication Request of one invitation
-- proof, as its outcome observer read it from the published outcome feed inside its own Outbox delivery. One proof is one
-- request (its occurrence is the proof reference), so the outcome lives on the proof row. It is an observation only: it
-- changes no invitation or proof lifecycle, starts no resend and issues no proof.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."counterparty_invitation_claim_proofs"
  ADD COLUMN "communication_outcome" text,
  ADD COLUMN "communication_outcome_codes" text,
  ADD COLUMN "communication_outcome_observed_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."counterparty_invitation_claim_proofs"
  ADD CONSTRAINT "ccc_invitation_claim_proofs_communication_outcome_ck" CHECK (
    ("communication_outcome" IS NULL AND "communication_outcome_codes" IS NULL
      AND "communication_outcome_observed_at" IS NULL)
    OR ("communication_outcome" IS NOT NULL
      AND "communication_outcome" IN ('SENT', 'NOT_SENT', 'FAILED', 'PENDING', 'UNCERTAIN', 'NOT_SUBMITTED')
      AND "communication_outcome_observed_at" IS NOT NULL
      AND ("communication_outcome_codes" IS NULL
        OR "communication_outcome_codes" ~ '^[A-Za-z][A-Za-z0-9_]{0,79}(,[A-Za-z][A-Za-z0-9_]{0,79}){0,31}$'))
  );
--> statement-breakpoint
-- Records the latest observation of exactly one proof of the verified Tenant and Legal Entity. A proof the scope does not
-- hold is NOT_FOUND and nothing is written.
CREATE FUNCTION "commerce_customer_context"."record_invitation_communication_outcome"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_invitation_id uuid, p_proof_reference text,
  p_outcome text, p_codes text
)
RETURNS TABLE (operation_outcome text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_invitation_id IS NULL OR p_proof_reference IS NULL OR p_outcome IS NULL THEN
    RAISE EXCEPTION 'invalid scoped invitation communication outcome' USING ERRCODE = '42501';
  END IF;
  UPDATE commerce_customer_context.counterparty_invitation_claim_proofs AS proof
     SET communication_outcome = p_outcome,
         communication_outcome_codes = p_codes,
         communication_outcome_observed_at = clock_timestamp()
   WHERE proof.tenant_id = p_tenant_id
     AND proof.legal_entity_id = p_legal_entity_id
     AND proof.invitation_id = p_invitation_id
     AND proof.proof_reference = p_proof_reference;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'RECORDED'::text;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."record_invitation_communication_outcome"(uuid, uuid, uuid, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."record_invitation_communication_outcome"(uuid, uuid, uuid, text, text, text) TO "ontos_runtime";
