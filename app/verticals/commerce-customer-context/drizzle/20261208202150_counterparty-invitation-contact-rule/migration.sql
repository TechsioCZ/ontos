-- #1405, owner decision 2026-12-02 "Invitation inviters" (T2-9): a portal (customer) administrator may use only a
-- contact tied to the Counterparty's company, staff keep the Party-read rule. The proof records which rule admitted its
-- delivery contact, so the release asks the company tie again only of a tie-admitted proof. Every proof staged before this
-- migration was admitted by the tie rule, which the column default states. Nothing else of a proof changes.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."counterparty_invitation_claim_proofs"
  ADD COLUMN "contact_rule" text DEFAULT 'COMPANY_TIE' NOT NULL;
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."counterparty_invitation_claim_proofs"
  ADD CONSTRAINT "ccc_invitation_claim_proofs_contact_rule_ck" CHECK ("contact_rule" IN ('COMPANY_TIE', 'PARTY_READ'));
--> statement-breakpoint
DROP FUNCTION "commerce_customer_context"."stage_invitation_claim_proof_delivery"(uuid, uuid, uuid, text, uuid, text, text);
--> statement-breakpoint
-- The rule is written once, with the sealed value; a replay keeps the rule the first staging recorded.
CREATE FUNCTION "commerce_customer_context"."stage_invitation_claim_proof_delivery"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_invitation_id uuid,
  p_proof_reference text, p_issue_action_invocation_id uuid,
  p_secret_digest text, p_sealed_material text, p_contact_rule text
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
    OR p_secret_digest IS NULL OR p_sealed_material IS NULL OR p_contact_rule IS NULL THEN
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
        delivery_staged_at = statement_timestamp(), sealed_delivery_material = p_sealed_material,
        contact_rule = p_contact_rule
    WHERE tenant_id = p_tenant_id AND legal_entity_id = p_legal_entity_id
      AND counterparty_invitation_claim_proof_id = v_proof.counterparty_invitation_claim_proof_id;
    RETURN QUERY SELECT 'STAGED'::text, v_proof.proof_reference, v_proof.created_at;
  END IF;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."stage_invitation_claim_proof_delivery"(uuid, uuid, uuid, text, uuid, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."stage_invitation_claim_proof_delivery"(uuid, uuid, uuid, text, uuid, text, text, text) TO "ontos_runtime";
--> statement-breakpoint
-- The release names the rule of a releasable proof only, like every other fact of it.
DROP FUNCTION "commerce_customer_context"."read_invitation_proof_release"(uuid, uuid, uuid, text, uuid, text, text);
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
  sealed_delivery_material text,
  contact_rule text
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
      v_proof.inviter_principal_id, v_proof.sealed_delivery_material, v_proof.contact_rule;
  ELSE
    RETURN QUERY SELECT v_verdict, NULL::text, NULL::text, NULL::timestamptz, NULL::uuid, NULL::text, NULL::text;
  END IF;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_invitation_proof_release"(uuid, uuid, uuid, text, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_invitation_proof_release"(uuid, uuid, uuid, text, uuid, text, text) TO "ontos_runtime";
