-- The customer accounts of the shop that staff may act for: exactly the accounts the portal session admission accepts
-- (`read_retail_enrollment_account_party`), of one Party, of the buyers of one Counterparty, or one exact Principal.
-- A staff Principal has no completed customer enrollment, so it is never one of them.
CREATE FUNCTION "commerce_customer_context"."list_customer_portal_accounts"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_principal_id uuid,
  p_counterparty_resource_id text,
  p_party_resource_id text
) RETURNS TABLE(principal_id uuid, provider_subject_id text, company_buyer boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  RETURN QUERY
    SELECT account.principal_id, account.provider_subject_id, account.company_buyer
      FROM (
        SELECT DISTINCT binding.principal_id, attempt.provider_subject_id, retail.party_resource_id,
               EXISTS (
                 SELECT 1
                   FROM counterparty_commerce_access_grants grant_row
                   JOIN counterparty_purchasing_profiles company
                     ON company.tenant_id=grant_row.tenant_id AND company.legal_entity_id=grant_row.legal_entity_id
                    AND company.counterparty_purchasing_profile_id=grant_row.counterparty_purchasing_profile_id
                  WHERE grant_row.tenant_id=p_tenant_id AND grant_row.legal_entity_id=p_legal_entity_id
                    AND grant_row.principal_id=binding.principal_id AND grant_row.lifecycle='ACTIVE'
                    AND grant_row.permission_code='counterparty.profile.read'
                    AND (p_counterparty_resource_id IS NULL
                         OR company.counterparty_resource_id=p_counterparty_resource_id)
               ) AS company_buyer
          FROM retail_portal_profile_bindings binding
          JOIN portal_enrollment_owner_operations binding_operation
            ON binding_operation.tenant_id=binding.tenant_id
           AND binding_operation.owner_module_key='commerce.customer-context'
           AND binding_operation.transition_key='commerce.customer-context.bind-retail-portal-profile'
           AND binding_operation.status='SUCCEEDED'
           AND binding_operation.result_reference=binding.retail_portal_profile_binding_id::text
          JOIN portal_enrollment_attempts attempt
            ON attempt.tenant_id=binding.tenant_id AND attempt.target_legal_entity_id=binding.legal_entity_id
           AND attempt.portal_enrollment_attempt_id=binding_operation.portal_enrollment_attempt_id
           AND attempt.authentication_namespace_id='ontos.commerce.portal.better-auth.v1'
           AND attempt.subject_type='user' AND attempt.state='COMPLETE'
          JOIN portal_enrollment_owner_operations core_activation
            ON core_activation.tenant_id=attempt.tenant_id
           AND core_activation.portal_enrollment_attempt_id=attempt.portal_enrollment_attempt_id
           AND core_activation.owner_module_key='core.identity'
           AND core_activation.transition_key='core.principal-binding.activate'
           AND core_activation.status='SUCCEEDED'
           AND core_activation.result_reference=binding.auth_binding_id::text
          JOIN retail_customer_profiles retail
            ON retail.tenant_id=binding.tenant_id AND retail.legal_entity_id=binding.legal_entity_id
           AND retail.retail_customer_profile_id=binding.retail_customer_profile_id
          JOIN customer_profiles profile
            ON profile.tenant_id=retail.tenant_id AND profile.legal_entity_id=retail.legal_entity_id
           AND profile.customer_profile_id=retail.retail_customer_profile_id AND profile.lifecycle='ACTIVE'
         WHERE binding.tenant_id=p_tenant_id AND binding.legal_entity_id=p_legal_entity_id
           AND binding.lifecycle='ACTIVE' AND binding.authorization_state='ACTIVE'
           AND binding.authorization_operation='grant'
           AND (p_principal_id IS NULL OR binding.principal_id=p_principal_id)
      ) account
     WHERE p_principal_id IS NOT NULL
        OR account.party_resource_id=p_party_resource_id
        OR (p_counterparty_resource_id IS NOT NULL AND account.company_buyer)
     ORDER BY account.principal_id
     LIMIT 100;
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."list_customer_portal_accounts"(uuid,uuid,uuid,text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."list_customer_portal_accounts"(uuid,uuid,uuid,text,text) TO "ontos_runtime";
