CREATE OR REPLACE FUNCTION "commerce_customer_context"."mutate_retail_portal_permission"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_binding_id uuid,
  p_permission_code text,
  p_expected_binding_revision integer,
  p_expected_grant_revision integer,
  p_operation text,
  p_catalog_revision text,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_binding retail_portal_profile_bindings%ROWTYPE;
  v_locked_profile_id uuid;
  v_grant_revision integer;
  v_grant_transition text;
  v_effective_at timestamptz;
  v_outcome text;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  IF p_binding_id IS NULL OR p_expected_binding_revision IS NULL OR p_action_invocation_id IS NULL
     OR p_actor_principal_id IS NULL OR nullif(btrim(p_reason), '') IS NULL
     OR p_operation IS NULL OR p_operation NOT IN ('GRANT', 'REVOKE') THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;

  -- Match BIND and RECOVER: a grant and its portal assignment must serialize with
  -- opening reconciliation and suspending the profile. Take the profile first;
  -- REVOKE only withdraws rights and does not need to hold it.
  IF p_operation = 'GRANT' THEN
    SELECT profile.customer_profile_id INTO v_locked_profile_id
      FROM customer_profiles profile
      JOIN retail_portal_profile_bindings binding
        ON binding.tenant_id = profile.tenant_id AND binding.legal_entity_id = profile.legal_entity_id
       AND binding.retail_customer_profile_id = profile.customer_profile_id
     WHERE binding.tenant_id = p_tenant_id AND binding.legal_entity_id = p_legal_entity_id
       AND binding.retail_portal_profile_binding_id = p_binding_id
       FOR SHARE OF profile;
    IF NOT FOUND THEN
      RETURN QUERY SELECT 'BINDING_NOT_FOUND', NULL::jsonb;
      RETURN;
    END IF;
  END IF;

  -- The binding lock serializes every transition of its grants with each other and with the binding's own.
  SELECT * INTO v_binding
    FROM retail_portal_profile_bindings
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND retail_portal_profile_binding_id=p_binding_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'BINDING_NOT_FOUND', NULL::jsonb;
    RETURN;
  END IF;
  IF p_operation = 'GRANT' AND v_binding.retail_customer_profile_id IS DISTINCT FROM v_locked_profile_id THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1
      FROM profile_reconciliation_case_members member
      JOIN profile_reconciliation_cases reconciliation
        USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.customer_profile_id=v_binding.retail_customer_profile_id
       AND reconciliation.lifecycle<>'COMPLETED'
  ) THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;
  IF v_binding.lifecycle <> 'ACTIVE' THEN
    RETURN QUERY SELECT 'BINDING_NOT_ACTIVE', NULL::jsonb;
    RETURN;
  END IF;
  IF v_binding.revision <> p_expected_binding_revision THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;
  IF p_operation = 'GRANT' AND NOT EXISTS (
    SELECT 1 FROM customer_profiles profile
     WHERE profile.tenant_id=p_tenant_id AND profile.legal_entity_id=p_legal_entity_id
       AND profile.customer_profile_id=v_binding.retail_customer_profile_id AND profile.lifecycle='ACTIVE'
  ) THEN
    RETURN QUERY SELECT 'PROFILE_NOT_ACTIVE', NULL::jsonb;
    RETURN;
  END IF;

  SELECT history.revision, history.transition INTO v_grant_revision, v_grant_transition
    FROM retail_portal_permission_grant_transitions history
   WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
     AND history.retail_portal_profile_binding_id=p_binding_id
     AND history.binding_revision=v_binding.revision AND history.permission_code=p_permission_code
   ORDER BY history.revision DESC
   LIMIT 1;
  IF v_grant_revision IS DISTINCT FROM p_expected_grant_revision
     OR (p_operation = 'GRANT' AND v_grant_transition IS NOT DISTINCT FROM 'GRANTED')
     OR (p_operation = 'REVOKE' AND v_grant_transition IS DISTINCT FROM 'GRANTED') THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;

  v_grant_revision := coalesce(v_grant_revision, 0) + 1;
  v_effective_at := clock_timestamp();
  INSERT INTO retail_portal_permission_grant_transitions(
    tenant_id, legal_entity_id, retail_portal_profile_binding_id, binding_revision, permission_code, revision,
    transition, authority, catalog_revision, effective_at, action_invocation_id, actor_principal_id, reason
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_binding_id, v_binding.revision, p_permission_code, v_grant_revision,
    CASE p_operation WHEN 'GRANT' THEN 'GRANTED' ELSE 'REVOKED' END, 'ADMINISTRATION', p_catalog_revision,
    v_effective_at, p_action_invocation_id, p_actor_principal_id, btrim(p_reason)
  );

  v_outcome := CASE p_operation WHEN 'GRANT' THEN 'PERMISSION_GRANTED' ELSE 'PERMISSION_REVOKED' END;
  RETURN QUERY SELECT v_outcome, jsonb_build_object(
    'bindingRef', jsonb_build_object(
      'moduleId', 'commerce.customer-context',
      'resourceId', p_binding_id,
      'resourceType', 'commerce.customer-context.retail-portal-profile-binding',
      'tenantId', p_tenant_id),
    'bindingRevision', v_binding.revision,
    'catalogRevision', p_catalog_revision,
    'effectiveAt', to_char(v_effective_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'grantRevision', v_grant_revision,
    'outcome', v_outcome,
    'permissionCode', p_permission_code,
    'principalRef', jsonb_build_object(
      'moduleId', 'core.identity',
      'resourceId', v_binding.principal_id,
      'resourceType', 'core.identity.principal',
      'tenantId', p_tenant_id),
    'profileRef', jsonb_build_object(
      'moduleId', 'commerce.customer-context',
      'resourceId', v_binding.retail_customer_profile_id,
      'resourceType', 'commerce.customer-context.retail-customer-profile',
      'tenantId', p_tenant_id));
END
$routine$;
