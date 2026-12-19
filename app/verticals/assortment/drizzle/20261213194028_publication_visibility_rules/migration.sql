-- The public publication read of Channel Publication (D27): the Current SHARED VISIBILITY Bindings of the stated
-- Selling Legal Entities of one Tenant, the decision-set generation and the next instant a SHARED VISIBILITY Binding
-- starts or ends by the clock. The read is Tenant-scoped, because a sitemap spans every seller of one Storefront.
-- One statement is one snapshot, so the generation and the rows are consistent with each other; no fence lock, so a
-- publication build never holds back a policy writer. Nothing of a subject, Customer Group or Counterparty is returned.
CREATE OR REPLACE FUNCTION "assortment"."read_publication_visibility_rules"(
  p_tenant_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
DECLARE
  v_at timestamptz := (p_payload->>'operationTime')::timestamptz;
BEGIN
  IF SESSION_USER IS DISTINCT FROM 'assortment_runtime'
      OR p_tenant_id IS DISTINCT FROM trust.current_tenant_id() THEN
    RAISE EXCEPTION 'Assortment publication visibility scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF v_at IS NULL
      OR NOT isfinite(v_at)
      OR jsonb_typeof(p_payload->'sellingLegalEntityIds') IS DISTINCT FROM 'array'
      OR jsonb_array_length(p_payload->'sellingLegalEntityIds') > 50 THEN
    RAISE EXCEPTION 'Assortment publication visibility request is invalid' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT jsonb_build_object(
    'generation', (
      SELECT fence.generation::text
      FROM "assortment"."assortment_decision_set_fences" AS fence
      WHERE fence.tenant_id = p_tenant_id
    ),
    'nextBoundary', (
      SELECT min(edge.boundary_at)
      FROM "assortment"."assortment_applicability_bindings" AS binding
      JOIN "assortment"."assortment_rule_revisions" AS revision
        ON revision.tenant_id = binding.tenant_id
        AND revision.rule_revision_id = binding.rule_revision_id
        AND revision.purpose = 'VISIBILITY'
      LEFT JOIN "assortment"."assortment_applicability_binding_end_facts" AS binding_end
        ON binding_end.tenant_id = binding.tenant_id
        AND binding_end.legal_entity_id = binding.legal_entity_id
        AND binding_end.applicability_binding_id = binding.applicability_binding_id
      CROSS JOIN LATERAL (VALUES (binding.effective_from), (binding_end.effective_at)) AS edge(boundary_at)
      WHERE binding.tenant_id = p_tenant_id
        AND binding.binding_kind = 'SHARED'
        AND edge.boundary_at > v_at
    ),
    'bindings', (
      SELECT coalesce(
        jsonb_agg(
          jsonb_build_object(
            'bindingId', binding.applicability_binding_id,
            'bindingEnd', binding_end.effective_at,
            'channelResourceId', binding.channel_resource_id,
            'effectiveFrom', binding.effective_from,
            'legalEntityId', binding.legal_entity_id,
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
          ORDER BY binding.legal_entity_id, rule.stable_rule_id, revision.revision_number,
            binding.applicability_binding_id
        ),
        '[]'::jsonb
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
        AND binding.legal_entity_id = ANY (
          ARRAY(
            SELECT requested.value::uuid
            FROM jsonb_array_elements_text(p_payload->'sellingLegalEntityIds') AS requested
          )
        )
        AND binding.binding_kind = 'SHARED'
        AND binding.effective_from <= v_at
        AND (binding_end.effective_at IS NULL OR binding_end.effective_at > v_at)
    )
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."read_publication_visibility_rules"(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."read_publication_visibility_rules"(uuid, jsonb) FROM ontos_runtime;
