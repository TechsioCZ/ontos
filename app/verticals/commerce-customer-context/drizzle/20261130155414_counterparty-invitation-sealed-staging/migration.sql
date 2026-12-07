-- #326 / #1661: the owner stores the sealed invitation proof with its safe staging state, in the transaction that
-- registers the proof and publishes the reference-only delivery message. No external queue is written before commit.
-- No trigger or sweep clears the sealed value: removing it is an owner and Privacy retention decision, and every
-- release refuses a proof that is no longer Current.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."counterparty_invitation_claim_proofs"
  ADD COLUMN "sealed_delivery_material" text;
--> statement-breakpoint
-- Only the sealed envelope can be stored, never a raw proof. Rows staged before this column keep none and are never released.
ALTER TABLE "commerce_customer_context"."counterparty_invitation_claim_proofs"
  ADD CONSTRAINT "ccc_invitation_claim_proofs_sealed_ck" CHECK (
    "sealed_delivery_material" IS NULL
    OR ("delivery_state" = 'STAGED' AND "sealed_delivery_material" ~ '^v1[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$')
  );
--> statement-breakpoint
DROP FUNCTION "commerce_customer_context"."stage_invitation_claim_proof_delivery"(uuid, uuid, uuid, text, uuid);
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."stage_invitation_claim_proof_delivery"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_invitation_id uuid,
  p_proof_reference text, p_issue_action_invocation_id uuid,
  p_secret_digest text, p_sealed_material text
)
RETURNS TABLE (operation_outcome text, proof_reference text, issued_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
DECLARE
  v_invitation commerce_customer_context.counterparty_access_invitations%ROWTYPE;
  v_proof commerce_customer_context.counterparty_invitation_claim_proofs%ROWTYPE;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_secret_digest IS NULL OR p_sealed_material IS NULL THEN
    RAISE EXCEPTION 'invalid scoped invitation proof delivery stage' USING ERRCODE = '42501';
  END IF;
  SELECT invitation.* INTO v_invitation
  FROM commerce_customer_context.counterparty_access_invitations AS invitation
  WHERE invitation.tenant_id = p_tenant_id
    AND invitation.legal_entity_id = p_legal_entity_id
    AND invitation.counterparty_access_invitation_id = p_invitation_id
  FOR UPDATE;
  IF NOT FOUND OR v_invitation.lifecycle <> 'PENDING' THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;
  SELECT proof.* INTO v_proof
  FROM commerce_customer_context.counterparty_invitation_claim_proofs AS proof
  WHERE proof.tenant_id = p_tenant_id AND proof.legal_entity_id = p_legal_entity_id
    AND proof.invitation_id = p_invitation_id AND proof.proof_reference = p_proof_reference
    AND proof.issue_action_invocation_id = p_issue_action_invocation_id
  FOR UPDATE;
  -- The same identity with another proof is a conflict. The seal uses a random nonce, so the proof is compared by its
  -- digest and never by the sealed bytes.
  IF NOT FOUND OR v_proof.lifecycle <> 'ISSUED'
    OR v_proof.expires_at IS DISTINCT FROM v_invitation.expires_at
    OR v_proof.secret_digest IS DISTINCT FROM p_secret_digest THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::timestamptz;
  ELSIF v_invitation.expires_at <= statement_timestamp() THEN
    UPDATE commerce_customer_context.counterparty_invitation_claim_proofs
    SET lifecycle = 'EXPIRED', invalidated_at = statement_timestamp()
    WHERE tenant_id = p_tenant_id AND legal_entity_id = p_legal_entity_id
      AND counterparty_invitation_claim_proof_id = v_proof.counterparty_invitation_claim_proof_id;
    RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::timestamptz;
  ELSIF v_proof.delivery_state = 'STAGED' AND v_proof.sealed_delivery_material IS NOT NULL THEN
    RETURN QUERY SELECT 'REPLAYED'::text, v_proof.proof_reference, v_proof.created_at;
  ELSIF v_proof.delivery_state <> 'PENDING' THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::timestamptz;
  ELSE
    UPDATE commerce_customer_context.counterparty_invitation_claim_proofs
    SET delivery_state = 'STAGED', delivery_attempt_count = delivery_attempt_count + 1,
        delivery_staged_at = statement_timestamp(), sealed_delivery_material = p_sealed_material
    WHERE tenant_id = p_tenant_id AND legal_entity_id = p_legal_entity_id
      AND counterparty_invitation_claim_proof_id = v_proof.counterparty_invitation_claim_proof_id;
    RETURN QUERY SELECT 'STAGED'::text, v_proof.proof_reference, v_proof.created_at;
  END IF;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."stage_invitation_claim_proof_delivery"(uuid, uuid, uuid, text, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."stage_invitation_claim_proof_delivery"(uuid, uuid, uuid, text, uuid, text, text) TO "ontos_runtime";
