CREATE OR REPLACE FUNCTION "commerce_customer_context"."persist_market_bootstrap_policy_state"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_expected_generation bigint, p_payload jsonb
) RETURNS TABLE(result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp SET row_security = on
AS $$
DECLARE
  v_revision jsonb;
  v_applicable_from timestamptz;
  v_applicable_to timestamptz;
BEGIN
  IF p_payload #>> '{state,field}' IS DISTINCT FROM 'MARKET_BOOTSTRAP'
     OR jsonb_typeof(p_payload #> '{state,revisions}') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Market bootstrap policy payload is invalid'
      USING ERRCODE = '23514', CONSTRAINT = 'ccc_market_bootstrap_policy_payload';
  END IF;
  PERFORM commerce_customer_context.lock_customer_commerce_policy_generation(
    p_tenant_id, p_legal_entity_id, 'MARKET_BOOTSTRAP', p_expected_generation, p_payload);
  IF EXISTS (
    SELECT 1 FROM market_bootstrap_policy_revisions existing
     WHERE existing.tenant_id = p_tenant_id AND existing.legal_entity_id = p_legal_entity_id
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(p_payload #> '{state,revisions}') item
          WHERE (item->>'revisionId')::uuid = existing.policy_revision_id)) THEN
    RAISE EXCEPTION 'Market bootstrap policy state cannot discard history'
      USING ERRCODE = '55000', CONSTRAINT = 'ccc_market_bootstrap_policy_history_complete';
  END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(p_payload #> '{state,revisions}')) <>
     (SELECT count(DISTINCT item->>'revisionId') FROM jsonb_array_elements(p_payload #> '{state,revisions}') item) THEN
    RAISE EXCEPTION 'Market bootstrap policy state contains duplicate revisions'
      USING ERRCODE = '23505', CONSTRAINT = 'ccc_market_bootstrap_policy_revision_duplicate';
  END IF;
  FOR v_revision IN
    SELECT item.value
      FROM jsonb_array_elements(p_payload #> '{state,revisions}') item
     ORDER BY EXISTS (
       SELECT 1 FROM market_bootstrap_policy_revisions existing
        WHERE existing.policy_revision_id = (item.value->>'revisionId')::uuid) DESC
  LOOP
    IF (v_revision->>'tenantId')::uuid IS DISTINCT FROM p_tenant_id
       OR (v_revision #>> '{scope,sellingLegalEntityId}')::uuid IS DISTINCT FROM p_legal_entity_id
       OR (v_revision #>> '{value,defaultSellingLegalEntityId}')::uuid IS DISTINCT FROM p_legal_entity_id THEN
      RAISE EXCEPTION 'Market bootstrap policy revision scope is invalid'
        USING ERRCODE = '42501', CONSTRAINT = 'ccc_market_bootstrap_policy_scope';
    END IF;
    SELECT applicable_from, applicable_to INTO v_applicable_from, v_applicable_to
      FROM commerce_customer_context.derive_customer_commerce_policy_applicability(v_revision, p_payload);
    -- Write new or changed revisions only. Row triggers fire for an identical row too, so rewriting the
    -- retained history would hit a Market retirement reservation that this change does not touch.
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM market_bootstrap_policy_revisions existing
       WHERE existing.policy_revision_id = (v_revision->>'revisionId')::uuid
         AND (
           existing.tenant_id, existing.legal_entity_id, existing.scope_kind, existing.channel_id,
           existing.commerce_market_id, existing.storefront_id, existing.effective_from, existing.effective_to,
           existing.applicable_from, existing.applicable_to, existing.lifecycle, existing.idempotency_key,
           existing.action_invocation_id, existing.actor_principal_id, existing.reason,
           existing.default_channel_id, existing.default_commerce_market_id,
           existing.default_selling_legal_entity_id
         ) IS NOT DISTINCT FROM (
           p_tenant_id, p_legal_entity_id, v_revision #>> '{scope,kind}', v_revision #>> '{scope,channelId}',
           v_revision #>> '{scope,commerceMarketId}', v_revision #>> '{scope,storefrontId}',
           (v_revision->>'effectiveFrom')::timestamptz, nullif(v_revision->>'effectiveTo', '')::timestamptz,
           v_applicable_from, v_applicable_to, v_revision->>'lifecycle', v_revision->>'idempotencyKey',
           (v_revision->>'actionInvocationId')::uuid, (v_revision->>'actorPrincipalId')::uuid,
           v_revision->>'reason', v_revision #>> '{value,defaultChannelId}',
           v_revision #>> '{value,defaultCommerceMarketId}',
           (v_revision #>> '{value,defaultSellingLegalEntityId}')::uuid
         )
    );
    INSERT INTO market_bootstrap_policy_revisions (
      policy_revision_id, tenant_id, legal_entity_id, scope_kind, channel_id, commerce_market_id,
      storefront_id, effective_from, effective_to, applicable_from, applicable_to, lifecycle, idempotency_key,
      action_invocation_id, actor_principal_id, reason, default_channel_id,
      default_commerce_market_id, default_selling_legal_entity_id
    ) VALUES (
      (v_revision->>'revisionId')::uuid, p_tenant_id, p_legal_entity_id,
      v_revision #>> '{scope,kind}', v_revision #>> '{scope,channelId}',
      v_revision #>> '{scope,commerceMarketId}', v_revision #>> '{scope,storefrontId}',
      (v_revision->>'effectiveFrom')::timestamptz,
      nullif(v_revision->>'effectiveTo', '')::timestamptz, v_applicable_from, v_applicable_to,
      v_revision->>'lifecycle',
      v_revision->>'idempotencyKey', (v_revision->>'actionInvocationId')::uuid,
      (v_revision->>'actorPrincipalId')::uuid, v_revision->>'reason',
      v_revision #>> '{value,defaultChannelId}',
      v_revision #>> '{value,defaultCommerceMarketId}',
      (v_revision #>> '{value,defaultSellingLegalEntityId}')::uuid
    ) ON CONFLICT (policy_revision_id) DO UPDATE SET
      tenant_id = excluded.tenant_id, legal_entity_id = excluded.legal_entity_id,
      scope_kind = excluded.scope_kind, channel_id = excluded.channel_id,
      commerce_market_id = excluded.commerce_market_id, storefront_id = excluded.storefront_id,
      effective_from = excluded.effective_from, effective_to = excluded.effective_to,
      applicable_from = excluded.applicable_from, applicable_to = excluded.applicable_to,
      lifecycle = excluded.lifecycle, idempotency_key = excluded.idempotency_key,
      action_invocation_id = excluded.action_invocation_id,
      actor_principal_id = excluded.actor_principal_id, reason = excluded.reason,
      default_channel_id = excluded.default_channel_id,
      default_commerce_market_id = excluded.default_commerce_market_id,
      default_selling_legal_entity_id = excluded.default_selling_legal_entity_id;
  END LOOP;
  PERFORM commerce_customer_context.store_customer_commerce_policy_generation(
    p_tenant_id, p_legal_entity_id, 'MARKET_BOOTSTRAP', p_expected_generation, p_payload);
  DELETE FROM market_bootstrap_policy_candidate_revisions
   WHERE tenant_id = p_tenant_id AND selling_legal_entity_id = p_legal_entity_id;
  INSERT INTO market_bootstrap_policy_candidate_revisions (
    policy_revision_id, tenant_id, selling_legal_entity_id, scope_kind, channel_id, storefront_id,
    effective_from, effective_to, lifecycle, activated_at, retired_at, default_channel_id,
    default_commerce_market_id
  )
  SELECT policy_revision_id, tenant_id, legal_entity_id, scope_kind, channel_id, storefront_id,
         effective_from, effective_to, lifecycle, applicable_from, applicable_to,
         default_channel_id, default_commerce_market_id
    FROM market_bootstrap_policy_revisions revision
   WHERE tenant_id = p_tenant_id AND legal_entity_id = p_legal_entity_id;
  INSERT INTO market_bootstrap_policy_candidate_generations (
    tenant_id, selling_legal_entity_id, generation, predicate_ref, owner_revision,
    declared_scope_ref, observed_at, next_applicability_boundary
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_expected_generation + 1,
    'commerce.customer-context.policy.market_bootstrap.current:' || p_tenant_id::text || ':' || p_legal_entity_id::text,
    'MARKET_BOOTSTRAP:' || p_tenant_id::text || ':' || p_legal_entity_id::text || ':' || (p_expected_generation + 1)::text,
    'commerce.customer-context.policy.market_bootstrap.all:' || p_tenant_id::text || ':' || p_legal_entity_id::text,
    (p_payload #>> '{completeness,observedAt}')::timestamptz,
    nullif(p_payload #>> '{completeness,nextApplicabilityBoundary}', '')::timestamptz
  )
  ON CONFLICT (tenant_id, selling_legal_entity_id) DO UPDATE SET
    generation = excluded.generation,
    predicate_ref = excluded.predicate_ref,
    owner_revision = excluded.owner_revision,
    declared_scope_ref = excluded.declared_scope_ref,
    observed_at = excluded.observed_at,
    next_applicability_boundary = excluded.next_applicability_boundary;
  RETURN QUERY SELECT jsonb_build_object('applied', true);
END;
$$;
