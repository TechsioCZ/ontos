-- #1807: a retirement reserves at the reservation owner before its transaction, so the term records which attempt
-- may settle it. Claiming waits for a retirement of the term that is in progress, and a retirement commits only
-- while it still holds the claim it reserved under.
ALTER TABLE "payment_term_catalog"."payment_term_retirement_claims" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "payment_term_catalog"."payment_term_retirement_claims" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "payment_term_catalog"."claim_terms_for_retirement"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_input jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_claim_key text := p_input->>'claimKey';
  v_term_ids uuid[];
  v_claimed integer;
BEGIN
  PERFORM "payment_term_catalog"."assert_operation_scope"(p_tenant_id, p_legal_entity_id);
  SELECT array_agg(term_id::uuid) INTO v_term_ids
    FROM jsonb_array_elements_text(p_input->'paymentTermIds') AS item(term_id);
  -- Ordered, so two claims over the same aliases cannot deadlock.
  PERFORM 1
  FROM "payment_term_catalog"."payment_terms"
  WHERE tenant_id = p_tenant_id
    AND legal_entity_id = p_legal_entity_id
    AND payment_term_id = ANY(v_term_ids)
  ORDER BY payment_term_id
  FOR UPDATE;
  INSERT INTO "payment_term_catalog"."payment_term_retirement_claims"
    (tenant_id, legal_entity_id, payment_term_id, claim_key, claimed_at)
  SELECT p_tenant_id, p_legal_entity_id, term.payment_term_id, v_claim_key, now()
  FROM "payment_term_catalog"."payment_terms" AS term
  WHERE term.tenant_id = p_tenant_id
    AND term.legal_entity_id = p_legal_entity_id
    AND term.payment_term_id = ANY(v_term_ids)
  ON CONFLICT (tenant_id, legal_entity_id, payment_term_id)
    DO UPDATE SET claim_key = excluded.claim_key, claimed_at = excluded.claimed_at;
  GET DIAGNOSTICS v_claimed = ROW_COUNT;
  RETURN QUERY SELECT jsonb_build_object('claimed', v_claimed);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "payment_term_catalog"."claim_terms_for_retirement"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "payment_term_catalog"."claim_terms_for_retirement"(uuid, uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "payment_term_catalog"."lock_term_for_retirement"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_payment_term_id uuid
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_claim_key text;
BEGIN
  PERFORM "payment_term_catalog"."assert_operation_scope"(p_tenant_id, p_legal_entity_id);
  PERFORM 1
  FROM "payment_term_catalog"."payment_terms"
  WHERE tenant_id = p_tenant_id
    AND legal_entity_id = p_legal_entity_id
    AND payment_term_id = p_payment_term_id
  FOR UPDATE;
  SELECT claim_key INTO v_claim_key
  FROM "payment_term_catalog"."payment_term_retirement_claims"
  WHERE tenant_id = p_tenant_id
    AND legal_entity_id = p_legal_entity_id
    AND payment_term_id = p_payment_term_id;
  RETURN QUERY SELECT jsonb_build_object('claimKey', v_claim_key);
END;
$$;
