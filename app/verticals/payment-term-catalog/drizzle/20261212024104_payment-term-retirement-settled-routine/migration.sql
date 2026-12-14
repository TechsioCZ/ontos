-- #1807 (PR #2239 audit T3-17): once the reservation owner has committed the reservation of a retirement, the term's
-- claim records that this invocation is settled, so a replay of the same request is answered from its saved reply
-- without asking the owner again. Only a claim still held by one of this invocation's own attempts is marked; a
-- later attempt that claimed the term since keeps its claim and the replay asks the owner as before.
CREATE FUNCTION "payment_term_catalog"."mark_retirement_settled"(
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
  v_invocation text := p_input->>'actionInvocationId';
  v_marked integer := 0;
BEGIN
  PERFORM "payment_term_catalog"."assert_operation_scope"(p_tenant_id, p_legal_entity_id);
  IF v_invocation IS NOT NULL AND btrim(v_invocation) <> '' THEN
    UPDATE "payment_term_catalog"."payment_term_retirement_claims"
       SET claim_key = v_invocation || ':settled'
     WHERE tenant_id = p_tenant_id
       AND legal_entity_id = p_legal_entity_id
       AND starts_with(claim_key, v_invocation || ':attempt:');
    GET DIAGNOSTICS v_marked = ROW_COUNT;
  END IF;
  RETURN QUERY SELECT jsonb_build_object('marked', v_marked);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "payment_term_catalog"."mark_retirement_settled"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "payment_term_catalog"."mark_retirement_settled"(uuid, uuid, jsonb) TO "ontos_runtime";
