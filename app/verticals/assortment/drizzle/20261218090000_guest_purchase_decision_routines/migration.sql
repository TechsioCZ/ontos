-- Main created these routines in 20261210170322_guest_purchase_decision_routines, which demo never applied. Demo takes
-- main's anonymous Storefront purchase eligibility (#1773), whose decision source calls both, so the same statements run
-- after demo's own history.
-- Anonymous PURCHASE of one exact Selection: the same owner-routine boundary as anonymous VISIBILITY (no runtime table
-- privilege), as separate functions so that one purpose is never authority for the other.
CREATE FUNCTION "assortment"."read_guest_purchase_candidates"(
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
  IF p_tenant_id::text IS DISTINCT FROM (CASE WHEN SESSION_USER = 'assortment_runtime'
        THEN trust.current_tenant_id()::text ELSE current_setting('ontos.tenant_id', true) END)
      OR p_legal_entity_id::text IS DISTINCT FROM (CASE WHEN SESSION_USER = 'assortment_runtime'
        THEN trust.current_legal_entity_id()::text ELSE current_setting('ontos.legal_entity_id', true) END) THEN
    RAISE EXCEPTION 'Assortment guest purchase scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF v_at IS NULL OR NOT isfinite(v_at) THEN
    RAISE EXCEPTION 'Assortment guest purchase operation time is invalid' USING ERRCODE = '22023';
  END IF;

  -- No fence lock: a steady stream of anonymous readers must never hold back a policy writer. One statement is one
  -- snapshot, so the generation and the rows are consistent with each other; a policy write bumps the generation in its
  -- own transaction, and the owner reads again before publishing to detect any change.
  --
  -- Every Current SHARED PURCHASE Binding of the Seller, whatever Commercial Scope it stores: the owner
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
    AND revision.purpose = 'PURCHASE'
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
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."read_guest_purchase_candidates"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."read_guest_purchase_candidates"(uuid, uuid, jsonb) TO "assortment_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."record_guest_purchase_decision_evidence"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM (CASE WHEN SESSION_USER = 'assortment_runtime'
        THEN trust.current_tenant_id()::text ELSE current_setting('ontos.tenant_id', true) END)
      OR p_legal_entity_id::text IS DISTINCT FROM (CASE WHEN SESSION_USER = 'assortment_runtime'
        THEN trust.current_legal_entity_id()::text ELSE current_setting('ontos.legal_entity_id', true) END) THEN
    RAISE EXCEPTION 'Assortment decision evidence scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF (p_payload #>> '{requestJson,decisionPurpose}') IS DISTINCT FROM 'PURCHASE'
      OR (p_payload #>> '{requestJson,subject,kind}') IS DISTINCT FROM 'GUEST_PURCHASE_CONTEXT' THEN
    RAISE EXCEPTION 'Only anonymous PURCHASE evidence is appended here' USING ERRCODE = '22023';
  END IF;
  IF p_payload->>'materialFingerprint' IS NULL THEN
    RAISE EXCEPTION 'Anonymous decision evidence needs its material identity' USING ERRCODE = '22023';
  END IF;

  INSERT INTO "assortment"."assortment_decision_evidence" (
    tenant_id, legal_entity_id, request_fingerprint, outcome, request_json, decision_json, material_fingerprint
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_payload->>'requestFingerprint', p_payload->>'outcome',
    p_payload->'requestJson', p_payload->'decisionJson', p_payload->>'materialFingerprint'
  )
  ON CONFLICT (tenant_id, legal_entity_id, material_fingerprint) DO NOTHING;

  RETURN QUERY
  SELECT jsonb_build_object('decisionEvidenceId', evidence.decision_evidence_id)
  FROM "assortment"."assortment_decision_evidence" AS evidence
  WHERE evidence.tenant_id = p_tenant_id
    AND evidence.legal_entity_id = p_legal_entity_id
    AND evidence.material_fingerprint = p_payload->>'materialFingerprint'
    AND evidence.outcome = p_payload->>'outcome';
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."record_guest_purchase_decision_evidence"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."record_guest_purchase_decision_evidence"(uuid, uuid, jsonb) TO "assortment_runtime";
