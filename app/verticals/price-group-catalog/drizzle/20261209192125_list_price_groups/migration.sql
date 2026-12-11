-- One page of the Tenant's Price Groups in Price Group id order, after `p_after_price_group_id` when given, or the
-- one Price Group `p_price_group_id`: the staff LIST read and the OntOS Search staff entries show each with its
-- latest definition revision. `version` is the last catalog revision that changed the Price Group, so it grows with
-- every create, definition revision and retirement.
CREATE FUNCTION price_group_catalog.list_price_groups(
  p_tenant_id uuid, p_after_price_group_id uuid, p_price_group_id uuid, p_limit integer
)
RETURNS TABLE(payload jsonb) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
  PERFORM price_group_catalog.assert_operation_scope(p_tenant_id);
  RETURN QUERY
  SELECT jsonb_build_object(
    'businessCode', price_group.business_code,
    'classificationPurpose', definition.classification_purpose,
    'description', definition.description,
    'displayName', definition.display_name,
    'lifecycleState', price_group.lifecycle_state,
    'priceGroupId', price_group.price_group_id,
    'version', (
      SELECT max(ledger.catalog_revision) FROM price_group_catalog.price_group_catalog_ledger AS ledger
      WHERE ledger.tenant_id = price_group.tenant_id AND ledger.price_group_id = price_group.price_group_id
    )::text
  )
  FROM price_group_catalog.price_groups AS price_group
  CROSS JOIN LATERAL (
    SELECT revision.display_name, revision.description, revision.classification_purpose
    FROM price_group_catalog.price_group_definition_revisions AS revision
    WHERE revision.tenant_id = price_group.tenant_id AND revision.price_group_id = price_group.price_group_id
    ORDER BY revision.revision_number DESC
    LIMIT 1
  ) AS definition
  WHERE price_group.tenant_id = p_tenant_id
    AND (p_price_group_id IS NULL OR price_group.price_group_id = p_price_group_id)
    AND (p_after_price_group_id IS NULL OR price_group.price_group_id > p_after_price_group_id)
  ORDER BY price_group.price_group_id
  LIMIT greatest(1, least(p_limit, 201));
END $function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION price_group_catalog.list_price_groups(uuid, uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION price_group_catalog.list_price_groups(uuid, uuid, uuid, integer) TO ontos_runtime;
