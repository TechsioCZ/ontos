-- #326 / #1662: the owner's one read-only judgement of whether the sealed proof of an exact invitation operation may
-- leave. It reads committed owner rows only, so work that is not committed is never judged invalid: it is UNCONFIRMED.
-- It writes and locks nothing; whether the inviter still holds authority is asked of the owner grants separately.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."read_invitation_proof_release"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_invitation_id uuid,
  p_proof_reference text, p_issue_action_invocation_id uuid,
  p_counterparty_resource_id text, p_storefront_resource_id text
)
RETURNS TABLE (
  verdict text,
  delivery_method text,
  delivery_reference text,
  expires_at timestamptz,
  inviter_principal_id uuid,
  sealed_delivery_material text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
DECLARE
  v_invitation commerce_customer_context.counterparty_access_invitations%ROWTYPE;
  v_proof commerce_customer_context.counterparty_invitation_claim_proofs%ROWTYPE;
  v_counterparty_resource_id text;
  v_verdict text;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid THEN
    RAISE EXCEPTION 'invalid scoped invitation proof release read' USING ERRCODE = '42501';
  END IF;

  SELECT proof.* INTO v_proof
  FROM commerce_customer_context.counterparty_invitation_claim_proofs AS proof
  WHERE proof.tenant_id = p_tenant_id AND proof.legal_entity_id = p_legal_entity_id
    AND proof.proof_reference = p_proof_reference;
  IF NOT FOUND THEN
    v_verdict := 'UNCONFIRMED';
  ELSIF v_proof.invitation_id IS DISTINCT FROM p_invitation_id
    OR v_proof.issue_action_invocation_id IS DISTINCT FROM p_issue_action_invocation_id
    OR v_proof.counterparty_resource_id IS DISTINCT FROM p_counterparty_resource_id
    OR v_proof.storefront_resource_id IS DISTINCT FROM p_storefront_resource_id THEN
    v_verdict := 'BINDING_MISMATCH';
  ELSE
    SELECT invitation.* INTO v_invitation
    FROM commerce_customer_context.counterparty_access_invitations AS invitation
    WHERE invitation.tenant_id = p_tenant_id AND invitation.legal_entity_id = p_legal_entity_id
      AND invitation.counterparty_access_invitation_id = v_proof.invitation_id;
    SELECT profile.counterparty_resource_id INTO v_counterparty_resource_id
    FROM commerce_customer_context.counterparty_purchasing_profiles AS profile
    WHERE profile.tenant_id = p_tenant_id AND profile.legal_entity_id = p_legal_entity_id
      AND profile.counterparty_purchasing_profile_id = v_invitation.counterparty_purchasing_profile_id;

    IF v_counterparty_resource_id IS DISTINCT FROM v_proof.counterparty_resource_id
      OR v_invitation.storefront_resource_id IS DISTINCT FROM v_proof.storefront_resource_id
      OR v_invitation.delivery_method IS DISTINCT FROM v_proof.delivery_method
      OR v_invitation.delivery_reference IS DISTINCT FROM v_proof.delivery_reference
      OR v_invitation.actor_principal_id IS DISTINCT FROM v_proof.inviter_principal_id
      OR v_invitation.expires_at IS DISTINCT FROM v_proof.expires_at THEN
      v_verdict := 'BINDING_MISMATCH';
    ELSIF v_invitation.lifecycle = 'REVOKED' THEN
      v_verdict := 'REVOKED';
    -- A redeemed proof has reached a claimant; there is nothing left to deliver.
    ELSIF v_invitation.lifecycle = 'CLAIMED' OR v_proof.lifecycle IN ('VERIFIED', 'CONSUMED') THEN
      v_verdict := 'CLAIMED';
    ELSIF v_invitation.lifecycle = 'PENDING' AND v_proof.lifecycle = 'REVOKED' THEN
      v_verdict := 'SUPERSEDED';
    ELSIF v_invitation.lifecycle = 'EXPIRED' OR v_proof.lifecycle = 'EXPIRED'
      OR v_proof.expires_at <= statement_timestamp() THEN
      v_verdict := 'EXPIRED';
    ELSIF v_invitation.lifecycle = 'PENDING' AND v_proof.lifecycle = 'ISSUED'
      AND v_proof.delivery_state = 'STAGED' AND v_proof.sealed_delivery_material IS NOT NULL THEN
      v_verdict := 'RELEASABLE';
    ELSE
      -- Nothing proves the proof invalid, and nothing proves it deliverable.
      v_verdict := 'UNCONFIRMED';
    END IF;
  END IF;

  -- Only a releasable proof discloses its delivery binding, inviter and sealed value.
  IF v_verdict = 'RELEASABLE' THEN
    RETURN QUERY SELECT v_verdict, v_proof.delivery_method, v_proof.delivery_reference, v_proof.expires_at,
      v_proof.inviter_principal_id, v_proof.sealed_delivery_material;
  ELSE
    RETURN QUERY SELECT v_verdict, NULL::text, NULL::text, NULL::timestamptz, NULL::uuid, NULL::text;
  END IF;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_invitation_proof_release"(uuid, uuid, uuid, text, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_invitation_proof_release"(uuid, uuid, uuid, text, uuid, text, text) TO "ontos_runtime";
