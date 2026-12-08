-- A Counterparty access invitation accepted by an already signed-in customer (product owner, 8 December 2026). The invitee
-- must be the person the message went to: the owner keeps, per proof, a digest of the address the released message was sent
-- to, keyed by the raw proof, so only a holder of the secret can test an address against it and the address itself is never
-- kept. The acceptance compares the customer's own verified address with it only after the secret was verified.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."counterparty_invitation_claim_proofs"
  ADD COLUMN "recipient_digest" text;
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."counterparty_invitation_claim_proofs"
  ADD CONSTRAINT "ccc_invitation_claim_proofs_recipient_ck" CHECK (
    "recipient_digest" IS NULL OR ("delivery_state" = 'STAGED' AND "recipient_digest" ~ '^[0-9a-f]{64}$')
  );
--> statement-breakpoint
-- The release of a staged, current proof records the digest of the address it releases to. The first release writes it;
-- a repeated release to the same address is REPLAYED, and one to another address is a CONFLICT that writes nothing. A proof
-- the scope does not hold as a staged current proof is NOT_FOUND.
CREATE FUNCTION "commerce_customer_context"."record_invitation_proof_recipient"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_invitation_id uuid, p_proof_reference text, p_recipient_digest text
)
RETURNS TABLE (operation_outcome text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
DECLARE
  v_proof commerce_customer_context.counterparty_invitation_claim_proofs%ROWTYPE;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_invitation_id IS NULL OR p_proof_reference IS NULL
    OR p_recipient_digest IS NULL OR p_recipient_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid scoped invitation proof recipient' USING ERRCODE = '42501';
  END IF;
  SELECT proof.* INTO v_proof
  FROM commerce_customer_context.counterparty_invitation_claim_proofs AS proof
  WHERE proof.tenant_id = p_tenant_id AND proof.legal_entity_id = p_legal_entity_id
    AND proof.invitation_id = p_invitation_id AND proof.proof_reference = p_proof_reference
    AND proof.delivery_state = 'STAGED' AND proof.lifecycle IN ('ISSUED', 'VERIFIED')
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text;
    RETURN;
  END IF;
  IF v_proof.recipient_digest IS NULL THEN
    UPDATE commerce_customer_context.counterparty_invitation_claim_proofs
    SET recipient_digest = p_recipient_digest
    WHERE counterparty_invitation_claim_proof_id = v_proof.counterparty_invitation_claim_proof_id;
    RETURN QUERY SELECT 'RECORDED'::text;
    RETURN;
  END IF;
  RETURN QUERY SELECT CASE WHEN v_proof.recipient_digest = p_recipient_digest
    THEN 'REPLAYED' ELSE 'CONFLICT' END::text;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."record_invitation_proof_recipient"(uuid, uuid, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."record_invitation_proof_recipient"(uuid, uuid, uuid, text, text) TO "ontos_runtime";
--> statement-breakpoint
-- Whether the address a signed-in customer verified is the one the released message of this proof went to. It is asked
-- only after the secret was verified, and both sides are digests keyed by that secret. A proof without a recorded address
-- (never released, or released before the owner recorded addresses) is a MISMATCH: nobody can be proven its recipient.
CREATE FUNCTION "commerce_customer_context"."verify_invitation_proof_recipient"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_invitation_id uuid, p_proof_reference text, p_recipient_digest text
)
RETURNS TABLE (operation_outcome text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
DECLARE
  v_recipient text;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_invitation_id IS NULL OR p_proof_reference IS NULL
    OR p_recipient_digest IS NULL OR p_recipient_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid scoped invitation proof recipient check' USING ERRCODE = '42501';
  END IF;
  SELECT proof.recipient_digest INTO v_recipient
  FROM commerce_customer_context.counterparty_invitation_claim_proofs AS proof
  WHERE proof.tenant_id = p_tenant_id AND proof.legal_entity_id = p_legal_entity_id
    AND proof.invitation_id = p_invitation_id AND proof.proof_reference = p_proof_reference;
  RETURN QUERY SELECT CASE WHEN v_recipient IS NOT NULL AND v_recipient = p_recipient_digest
    THEN 'MATCH' ELSE 'MISMATCH' END::text;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."verify_invitation_proof_recipient"(uuid, uuid, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."verify_invitation_proof_recipient"(uuid, uuid, uuid, text, text) TO "ontos_runtime";
--> statement-breakpoint
-- An acceptance this same Principal already completed with this same proof and secret: the invitation is CLAIMED by it
-- and the attestation it finished with is the one this proof's consumption issued. It returns the claimed invitation's
-- facts so the repeat answers what the first did, and nothing at all for anyone else, any other proof or a wrong secret.
-- It also names the claim Action invocation that consumed the proof, so the owner can tell whether a repeat is that very
-- request again under its Idempotency-Key. It writes nothing and counts no attempt.
CREATE FUNCTION "commerce_customer_context"."read_invitation_acceptance_replay"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_invitation_id uuid, p_proof_reference text, p_secret_digest text,
  p_claimant_principal_id uuid
)
RETURNS TABLE (
  claim_invocation_id uuid, counterparty_resource_id text, intended_permission_codes jsonb, storefront_resource_id text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_invitation_id IS NULL OR p_proof_reference IS NULL OR p_secret_digest IS NULL
    OR p_claimant_principal_id IS NULL THEN
    RAISE EXCEPTION 'invalid scoped invitation acceptance replay' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT proof.consume_action_invocation_id, proof.counterparty_resource_id, proof.intended_permission_codes,
    proof.storefront_resource_id
  FROM commerce_customer_context.counterparty_access_invitations AS invitation
  JOIN commerce_customer_context.counterparty_invitation_claim_proofs AS proof
    ON proof.tenant_id = invitation.tenant_id AND proof.legal_entity_id = invitation.legal_entity_id
    AND proof.invitation_id = invitation.counterparty_access_invitation_id
  WHERE invitation.tenant_id = p_tenant_id AND invitation.legal_entity_id = p_legal_entity_id
    AND invitation.counterparty_access_invitation_id = p_invitation_id
    AND invitation.lifecycle = 'CLAIMED'
    AND invitation.claimed_by_principal_id = p_claimant_principal_id
    AND proof.proof_reference = p_proof_reference
    AND invitation.claim_proof_reference = proof.attestation_reference
    AND proof.lifecycle = 'CONSUMED'
    AND proof.claimant_principal_id = p_claimant_principal_id
    AND proof.secret_digest = p_secret_digest;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_invitation_acceptance_replay"(uuid, uuid, uuid, text, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_invitation_acceptance_replay"(uuid, uuid, uuid, text, text, uuid) TO "ontos_runtime";
