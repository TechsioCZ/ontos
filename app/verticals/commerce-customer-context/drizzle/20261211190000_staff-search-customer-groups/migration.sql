-- The Customer Groups of the selected Legal Entity as OntOS Search first builds them: a page after a Customer Group
-- id, each as the governed Customer Group document the detail read returns.
CREATE FUNCTION "commerce_customer_context"."staff_search_customer_groups"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_after_customer_group_id text,
  p_limit integer
)
RETURNS TABLE (customer_group_id text, group_json jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'Commerce Customer Context staff search page size is invalid' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT
    customer_group.customer_group_id::text,
    commerce_customer_context.customer_group_document(p_tenant_id, p_legal_entity_id, customer_group.customer_group_id)
  FROM commerce_customer_context.customer_groups AS customer_group
  WHERE customer_group.tenant_id = p_tenant_id
    AND customer_group.legal_entity_id = p_legal_entity_id
    AND (p_after_customer_group_id IS NULL OR customer_group.customer_group_id::text > p_after_customer_group_id)
  ORDER BY customer_group.customer_group_id::text
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."staff_search_customer_groups"(uuid, uuid, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."staff_search_customer_groups"(uuid, uuid, text, integer) TO "ontos_runtime";
