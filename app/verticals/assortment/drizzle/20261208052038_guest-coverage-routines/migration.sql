-- Coverage evidence is tenant and selling-legal-entity data: the owner role is under RLS too.
ALTER TABLE "assortment"."guest_coverage_builds" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_members" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_pages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "assortment"."guest_coverage_seals" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Only the Assortment request identity reaches coverage rows; the role bootstrap applies its select and insert grants.
REVOKE ALL ON TABLE "assortment"."guest_coverage_builds" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "assortment"."guest_coverage_members" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "assortment"."guest_coverage_pages" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE "assortment"."guest_coverage_seals" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
-- The fence and fixture routines take the sealed request scope from trust for the Assortment request identity.
CREATE OR REPLACE FUNCTION "assortment"."advance_decision_set_fence"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
DECLARE
  affected_tenant uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    affected_tenant := OLD.tenant_id;
  ELSE
    affected_tenant := NEW.tenant_id;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.tenant_id IS DISTINCT FROM NEW.tenant_id THEN
    RAISE EXCEPTION 'Assortment material fact tenant is immutable';
  END IF;
  IF (CASE WHEN SESSION_USER = 'assortment_runtime' THEN trust.current_tenant_id()::text ELSE current_setting('ontos.tenant_id', true) END) IS DISTINCT FROM affected_tenant::text THEN
    RAISE EXCEPTION 'Assortment decision-set fence scope mismatch';
  END IF;

  INSERT INTO "assortment"."assortment_decision_set_fences" (tenant_id)
  VALUES (affected_tenant)
  ON CONFLICT (tenant_id) DO UPDATE
    SET generation = gen_random_uuid(), updated_at = now();

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "assortment"."lock_decision_set_fence"(p_tenant_id uuid)
RETURNS TABLE(generation uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF (CASE WHEN SESSION_USER = 'assortment_runtime' THEN trust.current_tenant_id()::text ELSE current_setting('ontos.tenant_id', true) END) IS DISTINCT FROM p_tenant_id::text THEN
    RAISE EXCEPTION 'Assortment decision-set fence scope mismatch';
  END IF;

  RETURN QUERY
  SELECT fence.generation
    FROM "assortment"."assortment_decision_set_fences" AS fence
   WHERE fence.tenant_id = p_tenant_id
   FOR SHARE;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "assortment"."import_c14_rule_fixture"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid,
  p_source_admission_id uuid,
  p_source_principal_id uuid,
  p_permit uuid,
  p_fixture jsonb
)
RETURNS TABLE(binding_id uuid, revision_id uuid, rule_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = on
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM trust.current_tenant_id()::text
      OR p_legal_entity_id::text IS DISTINCT FROM trust.current_legal_entity_id()::text
      OR trust.lock_source_execution_fence(p_tenant_id, p_source_admission_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'Assortment fixture operation scope mismatch' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
        SELECT FROM "assortment"."c14_rule_fixture_permits" AS permit
        WHERE permit.tenant_id = p_tenant_id
          AND permit.legal_entity_id = p_legal_entity_id
          AND permit.principal_id = p_actor_principal_id
          AND permit.source_principal_id = p_source_principal_id
          AND permit.permit_digest = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_permit::text, 'UTF8')), 'hex')
          AND permit.command_digest = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_fixture::text, 'UTF8')), 'hex')
        FOR SHARE
      ) THEN
    RAISE EXCEPTION 'Assortment fixture operation scope mismatch' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY SELECT written.binding_id, written.revision_id, written.rule_id
    FROM "assortment"."write_c14_rule_fixture"(
      p_tenant_id, p_legal_entity_id, p_action_invocation_id, p_actor_principal_id,
      p_source_admission_id, p_source_principal_id, p_fixture
    ) AS written;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "assortment"."write_c14_rule_fixture"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid,
  p_source_admission_id uuid,
  p_source_principal_id uuid,
  p_fixture jsonb
)
RETURNS TABLE(binding_id uuid, revision_id uuid, rule_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
SET row_security = on
AS $$
DECLARE
  v_stable_code text := p_fixture->>'stableCode';
  v_reason text := p_fixture->>'reason';
  v_effective_from timestamptz;
  v_provenance text;
BEGIN
  IF p_tenant_id IS NULL OR p_legal_entity_id IS NULL
      OR p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL
      OR p_source_admission_id IS NULL OR p_source_principal_id IS NULL
      OR p_tenant_id::text IS DISTINCT FROM trust.current_tenant_id()::text
      OR p_legal_entity_id::text IS DISTINCT FROM trust.current_legal_entity_id()::text
      OR NOT EXISTS (
        SELECT FROM trust.read_source_execution_fence(p_tenant_id, p_source_admission_id) AS source
        WHERE source.action_key = 'integration.symmy.admit-symmy-job'
          AND source.legal_entity_id = p_legal_entity_id
          AND source.original_principal_id = p_source_principal_id
          AND source.fence_state = 'open'
      ) THEN
    RAISE EXCEPTION 'Assortment fixture operation scope mismatch' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(p_fixture) IS DISTINCT FROM 'object'
      OR NOT p_fixture ?& ARRAY['channel', 'effectiveFrom', 'effect', 'fingerprint', 'group', 'market',
                                'product', 'purpose', 'reason', 'scopeVersion', 'stableCode', 'storefront', 'storefrontAppId']
      OR (SELECT count(*) FROM jsonb_each(p_fixture)) <> 13
      OR EXISTS (SELECT FROM jsonb_each(p_fixture) AS field
        WHERE jsonb_typeof(field.value) <> 'string' OR length(btrim(field.value #>> '{}')) NOT BETWEEN 1 AND 500)
      OR p_fixture->>'scopeVersion' IS DISTINCT FROM 'C14_CANONICAL_V1'
      OR p_fixture->>'channel' NOT IN ('B2C', 'B2B')
      OR p_fixture->>'market' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR p_fixture->>'storefront' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR char_length(p_fixture->>'storefrontAppId') > 100
      OR p_fixture->>'storefrontAppId' !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
      OR v_stable_code !~ '^symmy-[0-9a-f]{64}$'
      OR p_fixture->>'effect' NOT IN ('ALLOW', 'DENY')
      OR p_fixture->>'purpose' NOT IN ('VISIBILITY', 'PURCHASE')
      OR p_fixture->>'fingerprint' !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Assortment fixture operation payload is invalid' USING ERRCODE = '22023';
  END IF;

  v_effective_from := (p_fixture->>'effectiveFrom')::timestamptz;
  IF NOT isfinite(v_effective_from) THEN
    RAISE EXCEPTION 'Assortment fixture effective time is invalid' USING ERRCODE = '22023';
  END IF;
  v_provenance := 'internal-c14-assortment:' || substr(v_stable_code, 7);
  rule_id := gen_random_uuid();
  revision_id := gen_random_uuid();
  binding_id := gen_random_uuid();

  INSERT INTO "assortment"."assortment_stable_rules" (
    stable_rule_id, tenant_id, stable_code, action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason
  ) VALUES (
    rule_id, p_tenant_id, v_stable_code, p_action_invocation_id, p_actor_principal_id,
    p_action_invocation_id::text, v_provenance, v_reason
  );
  INSERT INTO "assortment"."assortment_rule_revisions" (
    rule_revision_id, tenant_id, stable_rule_id, revision_number, purpose, effect, selector_kind,
    selector_target_owner_module_id, selector_target_resource_type, selector_target_resource_id,
    semantic_fingerprint, action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason
  ) VALUES (
    revision_id, p_tenant_id, rule_id, 1, p_fixture->>'purpose', p_fixture->>'effect', 'PRODUCT',
    'commerce.catalog', 'commerce.catalog.product', p_fixture->>'product', p_fixture->>'fingerprint',
    p_action_invocation_id, p_actor_principal_id, p_action_invocation_id::text, v_provenance, v_reason
  );
  INSERT INTO "assortment"."assortment_applicability_bindings" (
    applicability_binding_id, tenant_id, legal_entity_id, rule_revision_id, binding_kind, customer_group_resource_id,
    channel_resource_id, market_resource_id, storefront_resource_id, effective_from, fixture_scope_version,
    action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason
  ) VALUES (
    binding_id, p_tenant_id, p_legal_entity_id, revision_id, 'COMMERCE_CUSTOMER_GROUP', p_fixture->>'group',
    p_fixture->>'channel', p_fixture->>'market', p_fixture->>'storefront', v_effective_from, p_fixture->>'scopeVersion',
    p_action_invocation_id, p_actor_principal_id, p_action_invocation_id::text, v_provenance, v_reason
  );
  RETURN NEXT;
EXCEPTION WHEN unique_violation THEN
  -- The function subtransaction rolls back all three inserts on a competing immutable fixture identity.
  RETURN;
END;
$$;
--> statement-breakpoint
ALTER POLICY c14_rule_fixture_permits_owner ON assortment.c14_rule_fixture_permits
  USING (SESSION_USER = CURRENT_USER OR (tenant_id = (select trust.current_tenant_id())
    AND legal_entity_id = (select trust.current_legal_entity_id())));
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION assortment.import_c14_rule_fixture(uuid,uuid,uuid,uuid,uuid,uuid,uuid,jsonb) FROM ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON TABLE assortment.gateway_assertion_redemptions FROM ontos_runtime;
--> statement-breakpoint
-- The released storefront routines keep their bodies, signatures and owner. For the Assortment request identity the
-- scope comes from the sealed trust claims, never from caller-writable settings; the session settings serve only the
-- owner and administrative logins. The role bootstrap grants that identity EXECUTE, and the shared runtime role loses it
-- below: the Assortment BFF is the only caller.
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
  -- Only the sealed coverage build asks for Bindings that start later, after it has locked the fence.
  v_include_scheduled boolean := coalesce(p_payload->'includeScheduled' = 'true'::jsonb, false);
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM (CASE WHEN SESSION_USER = 'assortment_runtime'
        THEN trust.current_tenant_id()::text ELSE current_setting('ontos.tenant_id', true) END)
      OR p_legal_entity_id::text IS DISTINCT FROM (CASE WHEN SESSION_USER = 'assortment_runtime'
        THEN trust.current_legal_entity_id()::text ELSE current_setting('ontos.legal_entity_id', true) END) THEN
    RAISE EXCEPTION 'Assortment guest visibility scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF v_at IS NULL OR NOT isfinite(v_at) THEN
    RAISE EXCEPTION 'Assortment guest visibility operation time is invalid' USING ERRCODE = '22023';
  END IF;
  IF p_payload ? 'includeScheduled' AND jsonb_typeof(p_payload->'includeScheduled') IS DISTINCT FROM 'boolean' THEN
    RAISE EXCEPTION 'Assortment guest visibility schedule selection is invalid' USING ERRCODE = '22023';
  END IF;

  -- No fence lock: a steady stream of anonymous readers must never hold back a policy writer. One statement is one
  -- snapshot, so the generation and the rows are consistent with each other; a policy write bumps the generation in its
  -- own transaction, and the owner reads again before publishing to detect any change.
  --
  -- Every Current SHARED VISIBILITY Binding of the Seller, whatever Commercial Scope it stores: the owner
  -- decides applicability, so a stored scope it cannot recognise is seen and never silently skipped. With
  -- includeScheduled also every one that starts later, so the build can end its validity at that start.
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
    AND (binding.effective_from <= v_at OR v_include_scheduled)
    AND (binding_end.effective_at IS NULL OR binding_end.effective_at > v_at);
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "assortment"."record_guest_browse_context"(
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
    RAISE EXCEPTION 'Assortment guest browse context scope mismatch' USING ERRCODE = '42501';
  END IF;

  INSERT INTO "assortment"."assortment_guest_browse_contexts" (
    guest_browse_context_id, tenant_id, legal_entity_id, channel_resource_id, market_association_revision,
    market_definition_revision_resource_id, market_owner_revision, market_resource_id, storefront_app_id,
    storefront_owner_revision, storefront_resource_id
  ) VALUES (
    p_payload->>'guestBrowseContextId', p_tenant_id, p_legal_entity_id, p_payload->>'channelResourceId',
    (p_payload->>'marketAssociationRevision')::integer, p_payload->>'marketDefinitionRevisionResourceId',
    p_payload->>'marketOwnerRevision', p_payload->>'marketResourceId', p_payload->>'storefrontAppId',
    p_payload->>'storefrontOwnerRevision', p_payload->>'storefrontResourceId'
  )
  ON CONFLICT (tenant_id, legal_entity_id, guest_browse_context_id) DO NOTHING;

  RETURN QUERY
  SELECT jsonb_build_object(
    'channelResourceId', context.channel_resource_id,
    'guestBrowseContextId', context.guest_browse_context_id,
    'marketAssociationRevision', context.market_association_revision,
    'marketDefinitionRevisionResourceId', context.market_definition_revision_resource_id,
    'marketOwnerRevision', context.market_owner_revision,
    'marketResourceId', context.market_resource_id,
    'storefrontAppId', context.storefront_app_id,
    'storefrontOwnerRevision', context.storefront_owner_revision,
    'storefrontResourceId', context.storefront_resource_id
  )
  FROM "assortment"."assortment_guest_browse_contexts" AS context
  WHERE context.tenant_id = p_tenant_id
    AND context.legal_entity_id = p_legal_entity_id
    AND context.guest_browse_context_id = p_payload->>'guestBrowseContextId';
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "assortment"."record_guest_visibility_decision_evidence"(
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
  IF (p_payload #>> '{requestJson,decisionPurpose}') IS DISTINCT FROM 'VISIBILITY'
      OR (p_payload #>> '{requestJson,subject,kind}') IS DISTINCT FROM 'GUEST_PURCHASE_CONTEXT' THEN
    RAISE EXCEPTION 'Only anonymous VISIBILITY evidence is appended here' USING ERRCODE = '22023';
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
REVOKE EXECUTE ON FUNCTION "assortment"."lock_decision_set_fence"(uuid) FROM ontos_runtime;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "assortment"."read_guest_visibility_candidates"(uuid, uuid, jsonb) FROM ontos_runtime;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "assortment"."record_guest_browse_context"(uuid, uuid, jsonb) FROM ontos_runtime;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "assortment"."record_guest_visibility_decision_evidence"(uuid, uuid, jsonb) FROM ontos_runtime;
