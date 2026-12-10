-- Anonymous browse no longer locks the Tenant decision-set fence. Signature, ownership and grants are unchanged.
CREATE OR REPLACE FUNCTION "assortment"."read_guest_visibility_candidates"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
DECLARE
  v_at timestamptz := (p_payload->>'operationTime')::timestamptz;
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true)
      OR p_legal_entity_id::text IS DISTINCT FROM current_setting('ontos.legal_entity_id', true) THEN
    RAISE EXCEPTION 'Assortment guest visibility scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF v_at IS NULL OR NOT isfinite(v_at) THEN
    RAISE EXCEPTION 'Assortment guest visibility operation time is invalid' USING ERRCODE = '22023';
  END IF;

  -- No fence lock: a steady stream of anonymous readers must never hold back a policy writer. One statement is one
  -- snapshot, so the generation and the rows are consistent with each other; a policy write bumps the generation in its
  -- own transaction, and the owner reads again before publishing to detect any change.
  --
  -- Every Current SHARED VISIBILITY Binding of the Seller, whatever Commercial Scope it stores: the owner
  -- decides applicability, so a stored scope it cannot recognise is seen and never silently skipped.
  RETURN QUERY
  SELECT jsonb_build_object(
    'generation', (
      SELECT fence.generation
      FROM "assortment"."assortment_decision_set_fences" AS fence
      WHERE fence.tenant_id = p_tenant_id
    ),
    'bindings', coalesce(
      jsonb_agg(
        jsonb_build_object(
          'bindingId', binding.applicability_binding_id,
          'bindingEnd', binding_end.effective_at,
          'channelResourceId', binding.channel_resource_id,
          'effectiveFrom', binding.effective_from,
          'marketResourceId', binding.market_resource_id,
          'revisionEffect', revision.effect,
          'revisionId', revision.rule_revision_id,
          'revisionNumber', revision.revision_number,
          'revisionPurpose', revision.purpose,
          'selectorKind', revision.selector_kind,
          'selectorOwnerModuleId', revision.selector_target_owner_module_id,
          'selectorResourceId', revision.selector_target_resource_id,
          'selectorResourceType', revision.selector_target_resource_type,
          'semanticFingerprint', revision.semantic_fingerprint,
          'stableRuleId', rule.stable_rule_id,
          'stableRuleRetiredAt', retirement.effective_at,
          'storefrontResourceId', binding.storefront_resource_id
        )
        ORDER BY rule.stable_rule_id, revision.revision_number, binding.applicability_binding_id
      ),
      '[]'::jsonb
    )
  )
  FROM "assortment"."assortment_applicability_bindings" AS binding
  JOIN "assortment"."assortment_rule_revisions" AS revision
    ON revision.tenant_id = binding.tenant_id
    AND revision.rule_revision_id = binding.rule_revision_id
    AND revision.purpose = 'VISIBILITY'
  JOIN "assortment"."assortment_stable_rules" AS rule
    ON rule.tenant_id = revision.tenant_id AND rule.stable_rule_id = revision.stable_rule_id
  LEFT JOIN "assortment"."assortment_applicability_binding_end_facts" AS binding_end
    ON binding_end.tenant_id = binding.tenant_id
    AND binding_end.legal_entity_id = binding.legal_entity_id
    AND binding_end.applicability_binding_id = binding.applicability_binding_id
  LEFT JOIN "assortment"."assortment_rule_retirement_facts" AS retirement
    ON retirement.tenant_id = rule.tenant_id AND retirement.stable_rule_id = rule.stable_rule_id
  WHERE binding.tenant_id = p_tenant_id
    AND binding.legal_entity_id = p_legal_entity_id
    AND binding.binding_kind = 'SHARED'
    AND binding.effective_from <= v_at
    AND (binding_end.effective_at IS NULL OR binding_end.effective_at > v_at);
END;
$$;
