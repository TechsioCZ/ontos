-- #332, #1412: one page of the ACTIVE Retail Portal bindings of the scoped Selling Legal Entity, so an operator can give
-- the people bound before Privacy's Consent Subject portal role was granted at activation (or while no release carried
-- Privacy) their assignment. The listed bindings stay locked until
-- the caller commits, so none is revoked between the listing and the assignment written for it.
CREATE FUNCTION "commerce_customer_context"."list_active_retail_portal_bindings"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_after_binding_id uuid,
  p_limit integer
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'page limit out of range' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    WITH page AS (
      SELECT binding.retail_portal_profile_binding_id AS binding_id, binding.principal_id, binding.revision
        FROM retail_portal_profile_bindings binding
       WHERE binding.tenant_id=p_tenant_id AND binding.legal_entity_id=p_legal_entity_id
         AND binding.lifecycle='ACTIVE'
         AND (p_after_binding_id IS NULL OR binding.retail_portal_profile_binding_id > p_after_binding_id)
       ORDER BY binding.retail_portal_profile_binding_id
       LIMIT p_limit
         FOR SHARE
    )
    SELECT 'ACTIVE_BINDINGS_LISTED'::text,
           jsonb_build_object('bindings', coalesce(
             jsonb_agg(
               jsonb_build_object('bindingId', page.binding_id, 'principalId', page.principal_id,
                                  'revision', page.revision)
               ORDER BY page.binding_id
             ),
             '[]'::jsonb))
      FROM page;
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."list_active_retail_portal_bindings"(uuid,uuid,uuid,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."list_active_retail_portal_bindings"(uuid,uuid,uuid,integer) TO "ontos_runtime";
