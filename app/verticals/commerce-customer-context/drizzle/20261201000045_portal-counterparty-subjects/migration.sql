-- #328/#1419: which Counterparties one Principal may currently act for in the scoped Selling Legal Entity, for a
-- channel that does not know any Counterparty yet. Only the Principal's own ACTIVE Counterparty Commerce Access
-- grants count, as the owner rule counts them: Counterparty-wide ones and those of the scope's trusted Storefront.
-- While any of those Counterparty profiles is under an open reconciliation case none is listed in its place (#327).
CREATE FUNCTION "commerce_customer_context"."list_counterparty_portal_principal_subjects"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_principal_id uuid,
  p_storefront_resource_id text
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  RETURN QUERY
    WITH own AS (
      SELECT profile.counterparty_purchasing_profile_id AS profile_id,
             profile.counterparty_resource_id AS counterparty_id,
             parent.lifecycle,
             jsonb_agg(DISTINCT grant_row.permission_code ORDER BY grant_row.permission_code) AS permissions,
             EXISTS (
               SELECT 1
                 FROM profile_reconciliation_case_members member
                 JOIN profile_reconciliation_cases reconciliation
                   USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
                WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
                  AND member.customer_profile_id=profile.counterparty_purchasing_profile_id
                  AND reconciliation.lifecycle<>'COMPLETED'
             ) AS reconciling
        FROM counterparty_commerce_access_grants grant_row
        JOIN counterparty_purchasing_profiles profile
          ON profile.tenant_id=grant_row.tenant_id AND profile.legal_entity_id=grant_row.legal_entity_id
         AND profile.counterparty_purchasing_profile_id=grant_row.counterparty_purchasing_profile_id
        JOIN customer_profiles parent
          ON parent.tenant_id=profile.tenant_id AND parent.legal_entity_id=profile.legal_entity_id
         AND parent.customer_profile_id=profile.counterparty_purchasing_profile_id
       WHERE grant_row.tenant_id=p_tenant_id AND grant_row.legal_entity_id=p_legal_entity_id
         AND grant_row.principal_id=p_principal_id AND grant_row.lifecycle='ACTIVE'
         AND (grant_row.storefront_resource_id IS NULL OR grant_row.storefront_resource_id=p_storefront_resource_id)
       GROUP BY profile.counterparty_purchasing_profile_id, profile.counterparty_resource_id, parent.lifecycle
    )
    SELECT CASE
             WHEN coalesce(bool_or(own.reconciling), false) THEN 'PRINCIPAL_COUNTERPARTIES_RECONCILIATION_REQUIRED'
             ELSE 'PRINCIPAL_COUNTERPARTIES_AVAILABLE'
           END,
           CASE
             WHEN coalesce(bool_or(own.reconciling), false) THEN NULL
             ELSE jsonb_build_object('counterparties', coalesce(
               jsonb_agg(
                 jsonb_build_object(
                   'counterpartyId', own.counterparty_id,
                   'permissions', own.permissions,
                   'profileId', own.profile_id,
                   'state', own.lifecycle
                 ) ORDER BY own.profile_id
               ), '[]'::jsonb))
           END
      FROM own;
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."list_counterparty_portal_principal_subjects"(uuid,uuid,uuid,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."list_counterparty_portal_principal_subjects"(uuid,uuid,uuid,text) TO "ontos_runtime";
