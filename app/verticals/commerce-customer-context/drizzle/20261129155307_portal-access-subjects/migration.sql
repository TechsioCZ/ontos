-- #325/#1419: which Retail Customer Profiles one Principal may currently read in the scoped Selling Legal Entity,
-- for a channel that does not know any profile yet. Each ACTIVE binding of the Principal is answered by the owner's
-- own binding projection, so a profile is listed only with a Current `retail.profile.read` grant, and while any of
-- those bindings is under an open reconciliation case none is listed in its place (#327).
CREATE FUNCTION "commerce_customer_context"."list_retail_portal_principal_profiles"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  RETURN QUERY
    WITH own AS (
      SELECT binding.retail_customer_profile_id AS profile_id, profile.lifecycle, current_binding.outcome,
             current_binding.payload
        FROM retail_portal_profile_bindings binding
        JOIN customer_profiles profile
          ON profile.tenant_id=binding.tenant_id AND profile.legal_entity_id=binding.legal_entity_id
         AND profile.customer_profile_id=binding.retail_customer_profile_id
       CROSS JOIN LATERAL read_retail_portal_binding_grants(
         p_tenant_id, p_legal_entity_id, binding.retail_portal_profile_binding_id, p_principal_id
       ) AS current_binding
       WHERE binding.tenant_id=p_tenant_id AND binding.legal_entity_id=p_legal_entity_id
         AND binding.principal_id=p_principal_id AND binding.lifecycle='ACTIVE'
    )
    SELECT CASE
             WHEN coalesce(bool_or(own.outcome='BINDING_RECONCILIATION_REQUIRED'), false)
               THEN 'PRINCIPAL_PROFILES_RECONCILIATION_REQUIRED'
             ELSE 'PRINCIPAL_PROFILES_AVAILABLE'
           END,
           CASE
             WHEN coalesce(bool_or(own.outcome='BINDING_RECONCILIATION_REQUIRED'), false) THEN NULL
             ELSE jsonb_build_object('profiles', coalesce(
               jsonb_agg(jsonb_build_object('profileId', own.profile_id, 'state', own.lifecycle) ORDER BY own.profile_id)
                 FILTER (WHERE own.payload->'grantedPermissions' ? 'retail.profile.read'),
               '[]'::jsonb))
           END
      FROM own;
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."list_retail_portal_principal_profiles"(uuid,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."list_retail_portal_principal_profiles"(uuid,uuid,uuid) TO "ontos_runtime";
