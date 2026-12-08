-- The owner read of the OntOS Search staff index rebuild: every Payment Term of the Tenant (canonical or
-- alias, scheduled, active or retired) with its Legal Entity and current definition, one keyset page in
-- Payment Term id order. It runs only in a tenant-wide transaction (no Legal Entity installed).
CREATE FUNCTION "payment_term_catalog"."staff_index_page"(
  p_tenant_id uuid,
  p_after uuid,
  p_limit integer
)
RETURNS TABLE(legal_entity_id uuid, payload jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM "payment_term_catalog"."assert_operation_scope"(p_tenant_id, NULL);
  IF p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'payment term staff index page size must be positive' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT term.legal_entity_id,
    "payment_term_catalog"."definition_json"(term.tenant_id, term.legal_entity_id, term.payment_term_id, NULL)
  FROM "payment_term_catalog"."payment_terms" AS term
  WHERE term.tenant_id = p_tenant_id
    AND (p_after IS NULL OR term.payment_term_id > p_after)
  ORDER BY term.payment_term_id
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "payment_term_catalog"."staff_index_page"(uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "payment_term_catalog"."staff_index_page"(uuid, uuid, integer) TO "ontos_runtime";
