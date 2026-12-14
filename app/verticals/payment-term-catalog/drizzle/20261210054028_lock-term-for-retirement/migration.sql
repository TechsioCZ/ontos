-- #1807: a retirement holds its term's row from before it reserves until its transaction ends, so a reservation an
-- earlier attempt left behind is provably not that of a retirement still in progress.
CREATE FUNCTION "payment_term_catalog"."lock_term_for_retirement"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_payment_term_id uuid
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM "payment_term_catalog"."assert_operation_scope"(p_tenant_id, p_legal_entity_id);
  PERFORM 1
  FROM "payment_term_catalog"."payment_terms"
  WHERE tenant_id = p_tenant_id
    AND legal_entity_id = p_legal_entity_id
    AND payment_term_id = p_payment_term_id
  FOR UPDATE;
  RETURN QUERY SELECT jsonb_build_object('locked', FOUND);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "payment_term_catalog"."lock_term_for_retirement"(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "payment_term_catalog"."lock_term_for_retirement"(uuid, uuid, uuid) TO "ontos_runtime";
