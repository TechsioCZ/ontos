-- Custom SQL migration file, put your code below! --
-- The owner state the OntOS Search staff entry of a Price Group is derived from (F-3, F-8): its
-- immutable business code and every accepted definition revision in revision order. The writer of
-- a Price Group change reads it in the business transaction of the change (`priceGroupIds`); the
-- rebuild reads the Tenant's Price Groups as keyset pages in Price Group id order (`after`, `limit`).
CREATE FUNCTION price_group_catalog.read_price_group_staff_index_entries(p_tenant_id uuid, p_input jsonb)
RETURNS TABLE(payload jsonb) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
  v_ids uuid[];
  v_after uuid;
  v_limit integer;
BEGIN
  PERFORM price_group_catalog.assert_operation_scope(p_tenant_id);
  IF jsonb_typeof(p_input) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid Price Group staff index selection' USING ERRCODE = '22023';
  END IF;
  IF p_input ? 'priceGroupIds' THEN
    IF p_input ?| ARRAY['after', 'limit']
      OR jsonb_typeof(p_input->'priceGroupIds') IS DISTINCT FROM 'array'
      OR jsonb_array_length(p_input->'priceGroupIds') NOT BETWEEN 1 AND 100 THEN
      RAISE EXCEPTION 'Invalid Price Group staff index selection' USING ERRCODE = '22023';
    END IF;
    v_ids := ARRAY(SELECT element::uuid FROM jsonb_array_elements_text(p_input->'priceGroupIds') AS element);
  ELSE
    v_limit := (p_input->>'limit')::integer;
    IF v_limit IS NULL OR v_limit NOT BETWEEN 1 AND 500 THEN
      RAISE EXCEPTION 'Invalid Price Group staff index page' USING ERRCODE = '22023';
    END IF;
    v_after := (p_input->>'after')::uuid;
  END IF;
  RETURN QUERY
    SELECT jsonb_build_object(
      'businessCode', price_group.business_code,
      'priceGroupId', price_group.price_group_id,
      'revisions', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'classificationPurpose', definition.classification_purpose,
          'definitionRevisionId', definition.definition_revision_id,
          'description', definition.description,
          'displayName', definition.display_name,
          'revisionNumber', definition.revision_number
        ) ORDER BY definition.revision_number)
        FROM price_group_catalog.price_group_definition_revisions AS definition
        WHERE definition.tenant_id = p_tenant_id AND definition.price_group_id = price_group.price_group_id
      ), '[]'::jsonb),
      'tenantId', price_group.tenant_id
    )
    FROM price_group_catalog.price_groups AS price_group
    WHERE price_group.tenant_id = p_tenant_id
      AND (v_ids IS NULL OR price_group.price_group_id = ANY (v_ids))
      AND (v_ids IS NOT NULL OR v_after IS NULL OR price_group.price_group_id > v_after)
    ORDER BY price_group.price_group_id
    LIMIT v_limit;
END $function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION price_group_catalog.read_price_group_staff_index_entries(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION price_group_catalog.read_price_group_staff_index_entries(uuid, jsonb) TO ontos_runtime;
