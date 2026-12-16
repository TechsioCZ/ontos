CREATE OR REPLACE FUNCTION "commerce_customer_context"."retire_reconciliation_retail_bindings"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_survivor_profile_id uuid,
  p_expected_revision integer,
  p_expected_event_version bigint,
  p_dispositions jsonb,
  p_effective_at timestamptz,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_admission text;
  v_binding retail_portal_profile_bindings%ROWTYPE;
  v_expected jsonb;
  v_current jsonb;
  v_retired jsonb := '[]'::jsonb;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF p_case_id IS NULL OR p_survivor_profile_id IS NULL OR p_effective_at IS NULL
     OR p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL
     OR nullif(btrim(p_reason),'') IS NULL OR jsonb_typeof(p_dispositions) IS DISTINCT FROM 'array'
  THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;

  -- No retiring profile is named: every member other than the survivor retires its bindings.
  v_admission:=admit_reconciliation_ending(p_tenant_id,p_legal_entity_id,p_case_id,p_survivor_profile_id,
    ARRAY[]::uuid[],p_expected_revision,p_expected_event_version);
  IF v_admission<>'ADMITTED' THEN RETURN QUERY SELECT v_admission,NULL::jsonb; RETURN; END IF;

  PERFORM 1
    FROM profile_reconciliation_case_members member
    JOIN retail_portal_profile_bindings binding
      ON binding.tenant_id=member.tenant_id AND binding.legal_entity_id=member.legal_entity_id
     AND binding.retail_customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id AND member.customer_profile_id<>p_survivor_profile_id
   ORDER BY binding.retail_portal_profile_binding_id
     FOR UPDATE OF binding;

  SELECT coalesce(jsonb_agg(jsonb_build_array(binding.retail_portal_profile_binding_id::text,binding.revision)
           ORDER BY binding.retail_portal_profile_binding_id::text),'[]'::jsonb)
    INTO v_current
    FROM profile_reconciliation_case_members member
    JOIN retail_portal_profile_bindings binding
      ON binding.tenant_id=member.tenant_id AND binding.legal_entity_id=member.legal_entity_id
     AND binding.retail_customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id AND member.customer_profile_id<>p_survivor_profile_id
     AND binding.lifecycle='ACTIVE';
  SELECT coalesce(jsonb_agg(jsonb_build_array(lower(item->>'bindingId'),(item->>'expectedRevision')::integer)
           ORDER BY lower(item->>'bindingId')),'[]'::jsonb)
    INTO v_expected
    FROM jsonb_array_elements(p_dispositions) item;
  IF v_current='[]'::jsonb OR v_current IS DISTINCT FROM v_expected THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN;
  END IF;

  FOR v_binding IN
    SELECT binding.* FROM retail_portal_profile_bindings binding
     WHERE binding.tenant_id=p_tenant_id AND binding.legal_entity_id=p_legal_entity_id
       AND binding.retail_portal_profile_binding_id::text IN (SELECT entry->>0 FROM jsonb_array_elements(v_current) entry)
     ORDER BY binding.retail_portal_profile_binding_id
  LOOP
    UPDATE retail_portal_profile_bindings
       SET lifecycle='REVOKED',authorization_operation='revoke',authorization_state='REVOKED',
           revision=revision+1,revoked_at=p_effective_at,action_invocation_id=p_action_invocation_id,
           actor_principal_id=p_actor_principal_id,reason=btrim(p_reason),updated_at=clock_timestamp()
     WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
       AND retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id;
    INSERT INTO retail_portal_profile_binding_history(
      tenant_id,legal_entity_id,retail_portal_profile_binding_id,revision,from_lifecycle,to_lifecycle,
      effective_at,enrollment_evidence_ref,action_invocation_id,actor_principal_id,reason
    ) VALUES (p_tenant_id,p_legal_entity_id,v_binding.retail_portal_profile_binding_id,v_binding.revision+1,
      'ACTIVE','REVOKED',p_effective_at,v_binding.enrollment_evidence_ref,p_action_invocation_id,
      p_actor_principal_id,btrim(p_reason));
    v_retired:=v_retired||jsonb_build_object(
      'activationRevision',v_binding.revision,'bindingId',v_binding.retail_portal_profile_binding_id,
      'principalId',v_binding.principal_id,'profileId',v_binding.retail_customer_profile_id,
      'profileGrantRevision',(
        SELECT CASE WHEN history.transition='GRANTED' THEN history.revision END
          FROM retail_portal_permission_grant_transitions history
         WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
           AND history.retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id
           AND history.binding_revision=v_binding.revision
           AND history.permission_code='retail.profile.read'
         ORDER BY history.revision DESC
         LIMIT 1
      ),
      'revision',v_binding.revision+1);
  END LOOP;
  RETURN QUERY SELECT 'RECONCILIATION_RETAIL_BINDINGS_RETIRED',jsonb_build_object('retiredBindings',v_retired);
END
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."mutate_retail_portal_binding"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_id uuid,
  p_principal_id uuid,
  p_auth_binding_id uuid,
  p_enrollment_evidence_ref text,
  p_expected_state text,
  p_expected_revision integer,
  p_operation text,
  p_effective_at timestamptz,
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
  v_profile_state text;
  v_next_state text;
  v_next_revision integer;
  v_existing boolean := false;
  v_effective_at timestamptz;
  v_previous_state text;
  v_idempotent boolean := false;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  IF p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL OR p_auth_binding_id IS NULL
     OR p_profile_id IS NULL OR p_principal_id IS NULL OR p_effective_at IS NULL
     OR nullif(btrim(p_enrollment_evidence_ref), '') IS NULL OR nullif(btrim(p_reason), '') IS NULL
     OR p_operation IS NULL OR p_operation NOT IN ('BIND','RECOVER','REVOKE') THEN
    RETURN QUERY SELECT 'ENROLLMENT_EVIDENCE_INSUFFICIENT', NULL::jsonb;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    p_tenant_id::text || ':' || p_legal_entity_id::text || ':binding:' ||
    p_profile_id::text || ':' || p_principal_id::text, 0));

  -- An activation holds its profile shared until it commits: opening a case takes the row FOR UPDATE, so each sees the
  -- other. A REVOKE only removes rights, and locking here would invert the binding-then-profile order of other Actions.
  IF p_operation IN ('BIND','RECOVER') THEN
    PERFORM 1 FROM customer_profiles
     WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id AND customer_profile_id=p_profile_id
       FOR SHARE;
  END IF;

  SELECT cp.lifecycle INTO v_profile_state
    FROM retail_customer_profiles rp
    JOIN customer_profiles cp
      ON cp.tenant_id=rp.tenant_id AND cp.legal_entity_id=rp.legal_entity_id
     AND cp.customer_profile_id=rp.retail_customer_profile_id
   WHERE rp.tenant_id=p_tenant_id AND rp.legal_entity_id=p_legal_entity_id
     AND rp.retail_customer_profile_id=p_profile_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND', NULL::jsonb;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1
      FROM profile_reconciliation_case_members member
      JOIN profile_reconciliation_cases reconciliation
        USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.customer_profile_id=p_profile_id AND reconciliation.lifecycle<>'COMPLETED'
  ) THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;
  IF p_operation IN ('BIND','RECOVER') AND v_profile_state <> 'ACTIVE' THEN
    RETURN QUERY SELECT 'PROFILE_NOT_ACTIVE', NULL::jsonb;
    RETURN;
  END IF;

  SELECT * INTO v_binding
    FROM retail_portal_profile_bindings
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND retail_customer_profile_id=p_profile_id AND principal_id=p_principal_id
  ORDER BY revision DESC, created_at DESC
  LIMIT 1
  FOR UPDATE;
  v_existing := FOUND;

  IF v_existing
     AND p_operation <> 'BIND'
     AND v_binding.action_invocation_id = p_action_invocation_id
     AND v_binding.auth_binding_id = p_auth_binding_id
     AND v_binding.enrollment_evidence_ref = btrim(p_enrollment_evidence_ref)
     AND ((p_operation='RECOVER' AND v_binding.lifecycle='ACTIVE')
       OR (p_operation='REVOKE' AND v_binding.lifecycle='REVOKED')) THEN
    v_idempotent := true;
    v_next_state := v_binding.lifecycle;
    v_next_revision := v_binding.revision;
    SELECT history.effective_at INTO v_effective_at
      FROM retail_portal_profile_binding_history history
     WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
       AND history.retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id
       AND history.revision=v_binding.revision;
    v_effective_at := coalesce(v_effective_at, p_effective_at);
  END IF;

  IF p_operation = 'BIND' THEN
    IF p_expected_state IS NOT NULL OR p_expected_revision IS NOT NULL THEN
      RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
      RETURN;
    END IF;
    IF v_existing THEN
      IF v_binding.lifecycle='ACTIVE'
         AND v_binding.auth_binding_id=p_auth_binding_id
         AND v_binding.enrollment_evidence_ref=btrim(p_enrollment_evidence_ref)
         AND v_binding.action_invocation_id=p_action_invocation_id THEN
        v_next_state := 'ACTIVE';
        v_next_revision := v_binding.revision;
        SELECT history.effective_at INTO v_effective_at
          FROM retail_portal_profile_binding_history history
         WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
           AND history.retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id
           AND history.revision=v_binding.revision;
        v_effective_at := coalesce(v_effective_at, p_effective_at);
      ELSE
        RETURN QUERY SELECT 'BINDING_CONFLICT', NULL::jsonb;
        RETURN;
      END IF;
    ELSE
      INSERT INTO retail_portal_profile_bindings(
        tenant_id, legal_entity_id, retail_customer_profile_id, principal_id, auth_binding_id,
        enrollment_evidence_ref, lifecycle, authorization_operation, authorization_state,
        revision, revoked_at, action_invocation_id, actor_principal_id, reason
      ) VALUES (
        p_tenant_id,p_legal_entity_id,p_profile_id,p_principal_id,p_auth_binding_id,
        btrim(p_enrollment_evidence_ref),'ACTIVE','grant','ACTIVE',
        1,NULL,p_action_invocation_id,p_actor_principal_id,btrim(p_reason)
      ) RETURNING * INTO v_binding;
      v_next_state := 'ACTIVE';
      v_next_revision := 1;
      INSERT INTO retail_portal_profile_binding_history(
        tenant_id,legal_entity_id,retail_portal_profile_binding_id,revision,from_lifecycle,
        to_lifecycle,effective_at,enrollment_evidence_ref,action_invocation_id,actor_principal_id,reason
      ) VALUES (
        p_tenant_id,p_legal_entity_id,v_binding.retail_portal_profile_binding_id,1,NULL,'ACTIVE',
        p_effective_at,btrim(p_enrollment_evidence_ref),p_action_invocation_id,p_actor_principal_id,btrim(p_reason)
      );
    END IF;
  ELSE
    IF NOT v_existing THEN
      RETURN QUERY SELECT 'BINDING_NOT_FOUND', NULL::jsonb;
      RETURN;
    END IF;
    IF NOT v_idempotent THEN
      IF v_binding.auth_binding_id IS DISTINCT FROM p_auth_binding_id
         OR v_binding.lifecycle IS DISTINCT FROM p_expected_state
         OR v_binding.revision IS DISTINCT FROM p_expected_revision THEN
        RETURN QUERY SELECT CASE
          WHEN v_binding.auth_binding_id IS DISTINCT FROM p_auth_binding_id THEN 'BINDING_CONFLICT'
          ELSE 'CURRENT_STATE_CONFLICT' END, NULL::jsonb;
        RETURN;
      END IF;
      IF (p_operation='RECOVER' AND p_expected_state<>'REVOKED')
         OR (p_operation='REVOKE' AND p_expected_state<>'ACTIVE') THEN
        RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
        RETURN;
      END IF;
      v_previous_state := v_binding.lifecycle;
      v_next_state := CASE p_operation WHEN 'RECOVER' THEN 'ACTIVE' ELSE 'REVOKED' END;
      v_next_revision := v_binding.revision + 1;
      UPDATE retail_portal_profile_bindings
         SET lifecycle=v_next_state,
             authorization_operation=CASE WHEN p_operation='REVOKE' THEN 'revoke' ELSE 'grant' END,
             authorization_state=v_next_state,
             revision=v_next_revision,
             revoked_at=CASE WHEN v_next_state='REVOKED' THEN p_effective_at ELSE NULL END,
             enrollment_evidence_ref=btrim(p_enrollment_evidence_ref),
             action_invocation_id=p_action_invocation_id,
             actor_principal_id=p_actor_principal_id,
             reason=btrim(p_reason),
             updated_at=clock_timestamp()
       WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
         AND retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id
       RETURNING * INTO v_binding;
      v_effective_at := p_effective_at;
      INSERT INTO retail_portal_profile_binding_history(
        tenant_id,legal_entity_id,retail_portal_profile_binding_id,revision,from_lifecycle,
        to_lifecycle,effective_at,enrollment_evidence_ref,action_invocation_id,actor_principal_id,reason
      ) VALUES (
        p_tenant_id,p_legal_entity_id,v_binding.retail_portal_profile_binding_id,v_next_revision,
        v_previous_state,v_next_state,p_effective_at,btrim(p_enrollment_evidence_ref),
        p_action_invocation_id,p_actor_principal_id,btrim(p_reason));
    END IF;
  END IF;

  v_effective_at := coalesce(v_effective_at, p_effective_at);

  RETURN QUERY SELECT
    CASE p_operation WHEN 'BIND' THEN 'BINDING_ACTIVATED'
                    WHEN 'RECOVER' THEN 'BINDING_RECOVERED'
                    ELSE 'BINDING_REVOKED' END,
    jsonb_build_object(
      'bindingRef',jsonb_build_object(
        'moduleId','commerce.customer-context',
        'resourceId',v_binding.retail_portal_profile_binding_id,
        'resourceType','commerce.customer-context.retail-portal-profile-binding',
        'tenantId',p_tenant_id),
      'effectiveAt',to_char(v_effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'outcome',CASE p_operation WHEN 'BIND' THEN 'BINDING_ACTIVATED'
                                 WHEN 'RECOVER' THEN 'BINDING_RECOVERED'
                                 ELSE 'BINDING_REVOKED' END,
      'profileGrantRevision',(
        SELECT CASE WHEN history.transition='GRANTED' THEN history.revision END
          FROM retail_portal_permission_grant_transitions history
         WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
           AND history.retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id
           AND history.binding_revision=CASE p_operation WHEN 'REVOKE' THEN v_next_revision-1 ELSE v_next_revision END
           AND history.permission_code='retail.profile.read'
         ORDER BY history.revision DESC
         LIMIT 1
      ),
      'revision',v_next_revision,
      'state',v_binding.lifecycle,
      'authorizationOperation',v_binding.authorization_operation,
      'authorizationState',v_binding.authorization_state
    );
END
$routine$;
