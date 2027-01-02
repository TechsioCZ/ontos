-- #2493: the approval of a B2B registration invites the applicant on its own capability, without the approver holding
-- access management on the company. Its proof records `B2B_APPROVAL`, and the owner asks that record when the inviter has
-- no grant on the company. Nobody gains anything here: no proof carries the new rule until the approval Action runs.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."counterparty_invitation_claim_proofs"
  DROP CONSTRAINT "ccc_invitation_claim_proofs_contact_rule_ck",
  ADD CONSTRAINT "ccc_invitation_claim_proofs_contact_rule_ck" CHECK ("contact_rule" IN ('COMPANY_TIE', 'PARTY_READ', 'B2B_APPROVAL'));
--> statement-breakpoint
-- Any proof of the invitation counts: a resend rotates the proof, never who decided the invitation.
CREATE FUNCTION "commerce_customer_context"."read_invitation_b2b_approval"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_invitation_id uuid
)
RETURNS TABLE (approved boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid THEN
    RAISE EXCEPTION 'invalid scoped invitation approval read' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT EXISTS (
    SELECT 1
    FROM commerce_customer_context.counterparty_invitation_claim_proofs AS proof
    WHERE proof.tenant_id = p_tenant_id
      AND proof.legal_entity_id = p_legal_entity_id
      AND proof.invitation_id = p_invitation_id
      AND proof.contact_rule = 'B2B_APPROVAL'
  );
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_invitation_b2b_approval"(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_invitation_b2b_approval"(uuid, uuid, uuid) TO "ontos_runtime";
