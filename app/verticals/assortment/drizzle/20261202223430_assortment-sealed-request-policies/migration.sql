CREATE POLICY "assortment_admission_entries_scope_request_select" ON "assortment"."assortment_admission_set_entries" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_admission_set_entries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_set_entries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_admission_entries_scope_request_insert" ON "assortment"."assortment_admission_set_entries" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_admission_set_entries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_set_entries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_admission_sets_scope_request_select" ON "assortment"."assortment_admission_sets" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_admission_sets"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_sets"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_admission_sets_scope_request_insert" ON "assortment"."assortment_admission_sets" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_admission_sets"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_admission_sets"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_binding_end_facts_scope_request_select" ON "assortment"."assortment_applicability_binding_end_facts" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_applicability_binding_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_applicability_binding_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_binding_end_facts_scope_request_insert" ON "assortment"."assortment_applicability_binding_end_facts" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_applicability_binding_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_applicability_binding_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_bindings_scope_request_select" ON "assortment"."assortment_applicability_bindings" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_applicability_bindings"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_applicability_bindings"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_bindings_scope_request_insert" ON "assortment"."assortment_applicability_bindings" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_applicability_bindings"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_applicability_bindings"."legal_entity_id" = (select trust.current_legal_entity_id()) and "assortment"."assortment_applicability_bindings"."fixture_scope_version" is null and not starts_with("assortment"."assortment_applicability_bindings"."provenance_ref", 'internal-c14-assortment:'));--> statement-breakpoint
CREATE POLICY "assortment_closed_boundaries_scope_request_select" ON "assortment"."assortment_closed_boundaries" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_closed_boundaries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundaries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_closed_boundaries_scope_request_insert" ON "assortment"."assortment_closed_boundaries" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_closed_boundaries"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundaries"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_boundary_end_facts_scope_request_select" ON "assortment"."assortment_closed_boundary_end_facts" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_closed_boundary_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundary_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_boundary_end_facts_scope_request_insert" ON "assortment"."assortment_closed_boundary_end_facts" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_closed_boundary_end_facts"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_closed_boundary_end_facts"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_collection_revisions_scope_request_select" ON "assortment"."assortment_collection_revisions" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_collection_revisions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_collection_revisions"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_collection_revisions_scope_request_insert" ON "assortment"."assortment_collection_revisions" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_collection_revisions"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_collection_revisions"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_commitment_confirmations_scope_request_select" ON "assortment"."assortment_commitment_confirmations" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_commitment_confirmations"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_commitment_confirmations"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_commitment_confirmations_scope_request_insert" ON "assortment"."assortment_commitment_confirmations" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_commitment_confirmations"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_commitment_confirmations"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_decision_evidence_scope_request_select" ON "assortment"."assortment_decision_evidence" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_decision_evidence"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_decision_evidence"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_decision_evidence_scope_request_insert" ON "assortment"."assortment_decision_evidence" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_decision_evidence"."tenant_id" = (select trust.current_tenant_id()) and "assortment"."assortment_decision_evidence"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
CREATE POLICY "assortment_rule_retirement_facts_scope_request_select" ON "assortment"."assortment_rule_retirement_facts" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_rule_retirement_facts"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "assortment_rule_retirement_facts_scope_request_insert" ON "assortment"."assortment_rule_retirement_facts" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_rule_retirement_facts"."tenant_id" = (select trust.current_tenant_id()) and (select trust.current_legal_entity_id()) is null);--> statement-breakpoint
CREATE POLICY "assortment_rule_revisions_scope_request_select" ON "assortment"."assortment_rule_revisions" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_rule_revisions"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "assortment_rule_revisions_scope_request_insert" ON "assortment"."assortment_rule_revisions" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_rule_revisions"."tenant_id" = (select trust.current_tenant_id()) and (select trust.current_legal_entity_id()) is null and not starts_with("assortment"."assortment_rule_revisions"."provenance_ref", 'internal-c14-assortment:'));--> statement-breakpoint
CREATE POLICY "assortment_stable_rules_scope_request_select" ON "assortment"."assortment_stable_rules" AS PERMISSIVE FOR SELECT TO "assortment_runtime" USING ("assortment"."assortment_stable_rules"."tenant_id" = (select trust.current_tenant_id()));--> statement-breakpoint
CREATE POLICY "assortment_stable_rules_scope_request_insert" ON "assortment"."assortment_stable_rules" AS PERMISSIVE FOR INSERT TO "assortment_runtime" WITH CHECK ("assortment"."assortment_stable_rules"."tenant_id" = (select trust.current_tenant_id()) and (select trust.current_legal_entity_id()) is null and "assortment"."assortment_stable_rules"."stable_code" !~ '^symmy-[0-9a-f]{64}$' and not starts_with("assortment"."assortment_stable_rules"."provenance_ref", 'internal-c14-assortment:'));--> statement-breakpoint
CREATE POLICY "assortment_stable_rules_request_lock" ON "assortment"."assortment_stable_rules" AS PERMISSIVE FOR UPDATE TO "assortment_runtime" USING ("assortment"."assortment_stable_rules"."tenant_id" = (select trust.current_tenant_id())) WITH CHECK (false);--> statement-breakpoint
ALTER POLICY "assortment_bindings_c14_fixture_insert" ON "assortment"."assortment_applicability_bindings" TO public WITH CHECK (current_user <> session_user
      and "assortment"."assortment_applicability_bindings"."tenant_id" = (select trust.current_tenant_id())
      and "assortment"."assortment_applicability_bindings"."provenance_ref" ~ '^internal-c14-assortment:[0-9a-f]{64}$'
      and "assortment"."assortment_applicability_bindings"."legal_entity_id" = (select trust.current_legal_entity_id()));--> statement-breakpoint
ALTER POLICY "assortment_decision_set_fences_owner_routine" ON "assortment"."assortment_decision_set_fences" TO public USING ("assortment"."assortment_decision_set_fences"."tenant_id" = case when session_user = 'assortment_runtime' then (select trust.current_tenant_id()) else nullif(current_setting('ontos.tenant_id', true), '')::uuid end) WITH CHECK ("assortment"."assortment_decision_set_fences"."tenant_id" = case when session_user = 'assortment_runtime' then (select trust.current_tenant_id()) else nullif(current_setting('ontos.tenant_id', true), '')::uuid end);--> statement-breakpoint
ALTER POLICY "assortment_rule_revisions_c14_fixture_insert" ON "assortment"."assortment_rule_revisions" TO public WITH CHECK (current_user <> session_user
      and "assortment"."assortment_rule_revisions"."tenant_id" = (select trust.current_tenant_id())
      and "assortment"."assortment_rule_revisions"."provenance_ref" ~ '^internal-c14-assortment:[0-9a-f]{64}$'
      and true);--> statement-breakpoint
ALTER POLICY "assortment_stable_rules_c14_fixture_insert" ON "assortment"."assortment_stable_rules" TO public WITH CHECK (current_user <> session_user
      and "assortment"."assortment_stable_rules"."tenant_id" = (select trust.current_tenant_id())
      and "assortment"."assortment_stable_rules"."provenance_ref" ~ '^internal-c14-assortment:[0-9a-f]{64}$'
      and true);
--> statement-breakpoint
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
