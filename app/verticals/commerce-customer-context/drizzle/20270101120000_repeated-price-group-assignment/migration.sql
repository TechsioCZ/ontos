SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."assign_price_group"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_id text,
  p_profile_kind text,
  p_counterparty_resource_id text,
  p_price_group_module_id text,
  p_price_group_resource_type text,
  p_price_group_resource_id text,
  p_catalog_revision integer,
  p_compatibility_contract_id text,
  p_compatibility_contract_revision integer,
  p_definition_revision integer,
  p_effective_from timestamptz,
  p_effective_to timestamptz,
  p_expected_profile_revision integer,
  p_reason text,
  p_recorded_at timestamptz,
  p_actor_principal_id uuid,
  p_action_invocation_id uuid
)
RETURNS TABLE (
  outcome text,
  changed boolean,
  replaced_assignment_id text,
  profile_state text,
  assignment_id text,
  price_group_module_id text,
  price_group_resource_type text,
  price_group_resource_id text,
  catalog_revision integer,
  compatibility_contract_id text,
  compatibility_contract_revision integer,
  definition_revision integer,
  effective_from timestamptz,
  effective_to timestamptz,
  lifecycle text,
  revision integer,
  reason text,
  recorded_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
SET row_security = on
AS $$
DECLARE
  v_profile commerce_customer_context.customer_profiles%ROWTYPE;
  v_profile_state text;
  v_profile_revision integer;
  v_existing commerce_customer_context.customer_price_group_assignments%ROWTYPE;
  v_inserted commerce_customer_context.customer_price_group_assignments%ROWTYPE;
  v_replaced_assignment_id uuid;
BEGIN
  IF current_setting('ontos.tenant_id', true) IS DISTINCT FROM p_tenant_id::text
     OR current_setting('ontos.legal_entity_id', true) IS DISTINCT FROM p_legal_entity_id::text
  THEN
    RETURN QUERY SELECT 'SCOPE_MISMATCH'::text, false, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF p_effective_from < p_recorded_at THEN
    RETURN QUERY SELECT 'RETROACTIVE_SCHEDULE'::text, false, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT profile.*
  INTO v_profile
  FROM commerce_customer_context.customer_profiles AS profile
  WHERE profile.tenant_id = p_tenant_id
    AND profile.legal_entity_id = p_legal_entity_id
    AND profile.customer_profile_id = commerce_customer_context.resource_uuid(p_profile_id)
    AND profile.profile_kind = p_profile_kind
  FOR UPDATE;

  IF NOT FOUND
     OR (p_profile_kind = 'RETAIL' AND (
       p_counterparty_resource_id IS NOT NULL OR NOT EXISTS (
         SELECT 1 FROM commerce_customer_context.retail_customer_profiles AS retail
         WHERE retail.tenant_id = p_tenant_id
           AND retail.legal_entity_id = p_legal_entity_id
           AND retail.retail_customer_profile_id = v_profile.customer_profile_id
       )
     ))
     OR (p_profile_kind = 'COUNTERPARTY' AND NOT EXISTS (
       SELECT 1 FROM commerce_customer_context.counterparty_purchasing_profiles AS counterparty
       WHERE counterparty.tenant_id = p_tenant_id
         AND counterparty.legal_entity_id = p_legal_entity_id
         AND counterparty.counterparty_purchasing_profile_id = v_profile.customer_profile_id
         AND p_counterparty_resource_id IS NOT NULL
         AND counterparty.counterparty_resource_id = p_counterparty_resource_id
     ))
     OR p_profile_kind NOT IN ('RETAIL', 'COUNTERPARTY')
  THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, false, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  SELECT history.to_lifecycle, history.revision
  INTO v_profile_state, v_profile_revision
  FROM commerce_customer_context.customer_profile_lifecycle_history AS history
  WHERE history.tenant_id = p_tenant_id
    AND history.legal_entity_id = p_legal_entity_id
    AND history.customer_profile_id = v_profile.customer_profile_id
    AND history.recorded_at <= p_effective_from
  ORDER BY history.recorded_at DESC, history.revision DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, false, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_profile_state <> 'ACTIVE' OR EXISTS (
    SELECT 1
    FROM commerce_customer_context.profile_reconciliation_cases AS reconciliation
    WHERE reconciliation.tenant_id = p_tenant_id
      AND reconciliation.legal_entity_id = p_legal_entity_id
      AND reconciliation.recorded_at <= p_effective_from
      AND (reconciliation.resolved_at IS NULL OR p_effective_from < reconciliation.resolved_at)
      AND (
        reconciliation.source_profile_id = v_profile.customer_profile_id
        OR reconciliation.colliding_profile_id = v_profile.customer_profile_id
        OR reconciliation.canonical_profile_id = v_profile.customer_profile_id
      )
  ) THEN
    RETURN QUERY SELECT 'PROFILE_INELIGIBLE'::text, false, NULL::text,
      CASE WHEN v_profile_state = 'ACTIVE' THEN 'RECONCILIATION_REQUIRED' ELSE v_profile_state END,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- Equivalent business state wins before CAS so independent retries remain idempotent. An assignment that starts now
  -- and has no end is that state too while the same open-ended assignment is in force: the ERP repeats the price class
  -- of a company with every import, and a repeat must not end and recreate it.
  SELECT assignment.*
  INTO v_existing
  FROM commerce_customer_context.customer_price_group_assignments AS assignment
  WHERE assignment.tenant_id = p_tenant_id
    AND assignment.legal_entity_id = p_legal_entity_id
    AND assignment.customer_profile_id = v_profile.customer_profile_id
    AND assignment.lifecycle IN ('ACTIVE', 'ENDED')
    AND assignment.price_group_module_id = p_price_group_module_id
    AND assignment.price_group_resource_type = p_price_group_resource_type
    AND assignment.price_group_resource_id = p_price_group_resource_id
    AND assignment.catalog_revision = p_catalog_revision
    AND assignment.compatibility_contract_id = p_compatibility_contract_id
    AND assignment.compatibility_contract_revision = p_compatibility_contract_revision
    AND assignment.definition_revision = p_definition_revision
    AND (
      assignment.effective_from = p_effective_from
      OR (p_effective_from = p_recorded_at AND p_effective_to IS NULL
        AND assignment.lifecycle = 'ACTIVE' AND assignment.effective_from < p_effective_from)
    )
    AND assignment.effective_to IS NOT DISTINCT FROM p_effective_to
  ORDER BY assignment.customer_price_group_assignment_id
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    RETURN QUERY SELECT 'UNCHANGED'::text, false, NULL::text, NULL::text,
      v_existing.customer_price_group_assignment_id::text, v_existing.price_group_module_id,
      v_existing.price_group_resource_type, v_existing.price_group_resource_id,
      v_existing.catalog_revision, v_existing.compatibility_contract_id,
      v_existing.compatibility_contract_revision, v_existing.definition_revision,
      v_existing.effective_from, v_existing.effective_to, v_existing.lifecycle,
      v_existing.revision, v_existing.reason, v_existing.recorded_at;
    RETURN;
  END IF;

  IF v_profile_revision <> p_expected_profile_revision THEN
    RETURN QUERY SELECT 'PROFILE_REVISION_CONFLICT'::text, false, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- The profile lock serializes all assignment writers. The single predecessor whose bounded or
  -- open period covers the replacement instant is truncated, or cancelled when both periods start
  -- together; every other overlap is an explicit conflict.
  SELECT assignment.customer_price_group_assignment_id
  INTO v_replaced_assignment_id
  FROM commerce_customer_context.customer_price_group_assignments AS assignment
  WHERE assignment.tenant_id = p_tenant_id
    AND assignment.legal_entity_id = p_legal_entity_id
    AND assignment.customer_profile_id = v_profile.customer_profile_id
    AND assignment.lifecycle IN ('ACTIVE', 'ENDED')
    AND assignment.effective_from <= p_effective_from
    AND (assignment.effective_to IS NULL OR p_effective_from < assignment.effective_to)
  ORDER BY assignment.effective_from DESC
  LIMIT 1
  FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM commerce_customer_context.customer_price_group_assignments AS assignment
    WHERE assignment.tenant_id = p_tenant_id
      AND assignment.legal_entity_id = p_legal_entity_id
      AND assignment.customer_profile_id = v_profile.customer_profile_id
      AND assignment.lifecycle IN ('ACTIVE', 'ENDED')
      AND assignment.customer_price_group_assignment_id IS DISTINCT FROM v_replaced_assignment_id
      AND tstzrange(assignment.effective_from, coalesce(assignment.effective_to, 'infinity'::timestamptz), '[)')
          && tstzrange(p_effective_from, coalesce(p_effective_to, 'infinity'::timestamptz), '[)')
  ) THEN
    RETURN QUERY SELECT 'OVERLAP'::text, false, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_replaced_assignment_id IS NOT NULL THEN
    -- Preserve the predecessor's original attribution. The replacing Action's immutable audit and
    -- outbox evidence records this transition without rewriting the historical source fact.
    UPDATE commerce_customer_context.customer_price_group_assignments AS assignment
    SET effective_to = p_effective_from,
        lifecycle = CASE
          WHEN assignment.effective_from = p_effective_from THEN 'CANCELLED'
          ELSE 'ENDED'
        END,
        revision = assignment.revision + 1
    WHERE assignment.tenant_id = p_tenant_id
      AND assignment.legal_entity_id = p_legal_entity_id
      AND assignment.customer_price_group_assignment_id = v_replaced_assignment_id;
  END IF;

  INSERT INTO commerce_customer_context.customer_price_group_assignments (
    tenant_id, legal_entity_id, customer_profile_id, price_group_module_id,
    price_group_resource_type, price_group_resource_id, catalog_revision,
    compatibility_contract_id, compatibility_contract_revision, definition_revision,
    effective_from, effective_to, lifecycle, revision, action_invocation_id,
    actor_principal_id, reason, recorded_at
  ) VALUES (
    p_tenant_id, p_legal_entity_id, v_profile.customer_profile_id, p_price_group_module_id,
    p_price_group_resource_type, p_price_group_resource_id, p_catalog_revision,
    p_compatibility_contract_id, p_compatibility_contract_revision, p_definition_revision,
    p_effective_from, p_effective_to, 'ACTIVE', 1, p_action_invocation_id,
    p_actor_principal_id, p_reason, p_recorded_at
  )
  RETURNING * INTO v_inserted;

  RETURN QUERY SELECT 'ASSIGNED'::text, true, v_replaced_assignment_id::text, NULL::text,
    v_inserted.customer_price_group_assignment_id::text, v_inserted.price_group_module_id,
    v_inserted.price_group_resource_type, v_inserted.price_group_resource_id,
    v_inserted.catalog_revision, v_inserted.compatibility_contract_id,
    v_inserted.compatibility_contract_revision, v_inserted.definition_revision,
    v_inserted.effective_from, v_inserted.effective_to, v_inserted.lifecycle,
    v_inserted.revision, v_inserted.reason, v_inserted.recorded_at;
END;
$$;
