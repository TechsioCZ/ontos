-- #326 / #1405 INV-COM-12: the invitation's inviting side may read what the owner recorded about the delivery of the
-- invitation's CURRENT message. A resend rotates the proof, so only the newest proof of the invitation speaks for it: the
-- outcome of an earlier proof never states a later send. Only the recorded outcome and the instant it was observed are
-- answered; the proof, its reference, the delivery reference and the outcome codes stay in the table. The routine reads one
-- row of the verified Tenant and Legal Entity and changes nothing.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."read_invitation_delivery_state"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_invitation_id uuid, p_counterparty_resource_id text
)
RETURNS TABLE (communication_outcome text, communication_outcome_observed_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_invitation_id IS NULL OR p_counterparty_resource_id IS NULL THEN
    RAISE EXCEPTION 'invalid scoped invitation delivery state request' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT proof.communication_outcome, proof.communication_outcome_observed_at
    FROM commerce_customer_context.counterparty_invitation_claim_proofs AS proof
   WHERE proof.tenant_id = p_tenant_id
     AND proof.legal_entity_id = p_legal_entity_id
     AND proof.invitation_id = p_invitation_id
     AND proof.counterparty_resource_id = p_counterparty_resource_id
   ORDER BY proof.created_at DESC, proof.counterparty_invitation_claim_proof_id DESC
   LIMIT 1;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_invitation_delivery_state"(uuid, uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_invitation_delivery_state"(uuid, uuid, uuid, text) TO "ontos_runtime";
