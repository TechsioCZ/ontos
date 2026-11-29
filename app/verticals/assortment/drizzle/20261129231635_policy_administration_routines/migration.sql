-- Ordinary policy administration reads and appends through these owner routines; the runtime role keeps no table
-- privilege. Each asserts the transaction's trusted scope and touches only rows of it. Appends set neither the record
-- identity and time nor the fixture scope version; constraints, append-only guards and fence triggers apply as before.
-- Lifecycle, stale-basis and replay decisions stay in the owner's Action code, inside the same transaction.
CREATE FUNCTION "assortment"."find_policy_stable_rule"(
  p_tenant_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_payload->>'stableRuleId' IS NULL AND p_payload->>'stableCode' IS NULL AND p_payload->>'idempotencyKey' IS NULL THEN
    RAISE EXCEPTION 'Assortment policy lookup needs a key' USING ERRCODE = '22023';
  END IF;

  IF (p_payload->>'lock')::boolean THEN
    PERFORM FROM "assortment"."assortment_stable_rules" AS record
    WHERE record.tenant_id = p_tenant_id
      AND (p_payload->>'stableRuleId' IS NULL OR record.stable_rule_id = (p_payload->>'stableRuleId')::uuid)
      AND (p_payload->>'stableCode' IS NULL OR record.stable_code = p_payload->>'stableCode')
      AND (p_payload->>'idempotencyKey' IS NULL OR record.idempotency_key = p_payload->>'idempotencyKey')
    FOR UPDATE;
  END IF;

  RETURN QUERY
  SELECT jsonb_build_object(
    'stableRuleId', record.stable_rule_id,
    'stableCode', record.stable_code,
    'createdAt', record.created_at,
    'actionInvocationId', record.action_invocation_id,
    'actorPrincipalId', record.actor_principal_id,
    'idempotencyKey', record.idempotency_key,
    'provenanceRef', record.provenance_ref,
    'reason', record.reason
  )
  FROM "assortment"."assortment_stable_rules" AS record
  WHERE record.tenant_id = p_tenant_id
      AND (p_payload->>'stableRuleId' IS NULL OR record.stable_rule_id = (p_payload->>'stableRuleId')::uuid)
      AND (p_payload->>'stableCode' IS NULL OR record.stable_code = p_payload->>'stableCode')
      AND (p_payload->>'idempotencyKey' IS NULL OR record.idempotency_key = p_payload->>'idempotencyKey')
  LIMIT 1;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."find_policy_stable_rule"(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."find_policy_stable_rule"(uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."find_policy_rule_revision"(
  p_tenant_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_payload->>'ruleRevisionId' IS NULL AND p_payload->>'stableRuleId' IS NULL AND p_payload->>'idempotencyKey' IS NULL THEN
    RAISE EXCEPTION 'Assortment policy lookup needs a key' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT jsonb_build_object(
    'ruleRevisionId', record.rule_revision_id,
    'stableRuleId', record.stable_rule_id,
    'revisionNumber', record.revision_number,
    'purpose', record.purpose,
    'effect', record.effect,
    'selectorKind', record.selector_kind,
    'selectorTargetOwnerModuleId', record.selector_target_owner_module_id,
    'selectorTargetResourceId', record.selector_target_resource_id,
    'selectorTargetResourceType', record.selector_target_resource_type,
    'semanticFingerprint', record.semantic_fingerprint,
    'recordedAt', record.recorded_at,
    'actionInvocationId', record.action_invocation_id,
    'actorPrincipalId', record.actor_principal_id,
    'idempotencyKey', record.idempotency_key,
    'provenanceRef', record.provenance_ref,
    'reason', record.reason
  )
  FROM "assortment"."assortment_rule_revisions" AS record
  WHERE record.tenant_id = p_tenant_id
      AND (p_payload->>'ruleRevisionId' IS NULL OR record.rule_revision_id = (p_payload->>'ruleRevisionId')::uuid)
      AND (p_payload->>'stableRuleId' IS NULL OR record.stable_rule_id = (p_payload->>'stableRuleId')::uuid)
      AND (p_payload->>'idempotencyKey' IS NULL OR record.idempotency_key = p_payload->>'idempotencyKey')
  ORDER BY record.revision_number DESC
  LIMIT 1;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."find_policy_rule_revision"(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."find_policy_rule_revision"(uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."find_policy_rule_retirement"(
  p_tenant_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_payload->>'stableRuleId' IS NULL AND p_payload->>'idempotencyKey' IS NULL THEN
    RAISE EXCEPTION 'Assortment policy lookup needs a key' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT jsonb_build_object(
    'stableRuleId', record.stable_rule_id,
    'effectiveAt', record.effective_at,
    'actionInvocationId', record.action_invocation_id,
    'actorPrincipalId', record.actor_principal_id,
    'idempotencyKey', record.idempotency_key,
    'provenanceRef', record.provenance_ref,
    'reason', record.reason
  )
  FROM "assortment"."assortment_rule_retirement_facts" AS record
  WHERE record.tenant_id = p_tenant_id
      AND (p_payload->>'stableRuleId' IS NULL OR record.stable_rule_id = (p_payload->>'stableRuleId')::uuid)
      AND (p_payload->>'idempotencyKey' IS NULL OR record.idempotency_key = p_payload->>'idempotencyKey')
  LIMIT 1;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."find_policy_rule_retirement"(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."find_policy_rule_retirement"(uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."find_policy_binding"(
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
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true)
      OR p_legal_entity_id::text IS DISTINCT FROM current_setting('ontos.legal_entity_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_payload->>'applicabilityBindingId' IS NULL AND p_payload->>'idempotencyKey' IS NULL THEN
    RAISE EXCEPTION 'Assortment policy lookup needs a key' USING ERRCODE = '22023';
  END IF;

  IF (p_payload->>'lock')::boolean THEN
    PERFORM FROM "assortment"."assortment_applicability_bindings" AS record
    WHERE record.tenant_id = p_tenant_id
      AND record.legal_entity_id = p_legal_entity_id
      AND (p_payload->>'applicabilityBindingId' IS NULL OR record.applicability_binding_id = (p_payload->>'applicabilityBindingId')::uuid)
      AND (p_payload->>'idempotencyKey' IS NULL OR record.idempotency_key = p_payload->>'idempotencyKey')
    FOR UPDATE;
  END IF;

  RETURN QUERY
  SELECT jsonb_build_object(
    'applicabilityBindingId', record.applicability_binding_id,
    'ruleRevisionId', record.rule_revision_id,
    'bindingKind', record.binding_kind,
    'customerGroupResourceId', record.customer_group_resource_id,
    'subjectKind', record.subject_kind,
    'subjectResourceId', record.subject_resource_id,
    'channelResourceId', record.channel_resource_id,
    'marketResourceId', record.market_resource_id,
    'storefrontResourceId', record.storefront_resource_id,
    'effectiveFrom', record.effective_from,
    'fixtureScopeVersion', record.fixture_scope_version,
    'actionInvocationId', record.action_invocation_id,
    'actorPrincipalId', record.actor_principal_id,
    'idempotencyKey', record.idempotency_key,
    'provenanceRef', record.provenance_ref,
    'reason', record.reason
  )
  FROM "assortment"."assortment_applicability_bindings" AS record
  WHERE record.tenant_id = p_tenant_id
      AND record.legal_entity_id = p_legal_entity_id
      AND (p_payload->>'applicabilityBindingId' IS NULL OR record.applicability_binding_id = (p_payload->>'applicabilityBindingId')::uuid)
      AND (p_payload->>'idempotencyKey' IS NULL OR record.idempotency_key = p_payload->>'idempotencyKey')
  LIMIT 1;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."find_policy_binding"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."find_policy_binding"(uuid, uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."find_policy_binding_end"(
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
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true)
      OR p_legal_entity_id::text IS DISTINCT FROM current_setting('ontos.legal_entity_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_payload->>'applicabilityBindingId' IS NULL AND p_payload->>'idempotencyKey' IS NULL THEN
    RAISE EXCEPTION 'Assortment policy lookup needs a key' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT jsonb_build_object(
    'applicabilityBindingId', record.applicability_binding_id,
    'effectiveAt', record.effective_at,
    'actionInvocationId', record.action_invocation_id,
    'actorPrincipalId', record.actor_principal_id,
    'idempotencyKey', record.idempotency_key,
    'provenanceRef', record.provenance_ref,
    'reason', record.reason
  )
  FROM "assortment"."assortment_applicability_binding_end_facts" AS record
  WHERE record.tenant_id = p_tenant_id
      AND record.legal_entity_id = p_legal_entity_id
      AND (p_payload->>'applicabilityBindingId' IS NULL OR record.applicability_binding_id = (p_payload->>'applicabilityBindingId')::uuid)
      AND (p_payload->>'idempotencyKey' IS NULL OR record.idempotency_key = p_payload->>'idempotencyKey')
  LIMIT 1;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."find_policy_binding_end"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."find_policy_binding_end"(uuid, uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."append_policy_stable_rule"(
  p_tenant_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  INSERT INTO "assortment"."assortment_stable_rules" AS record (
    tenant_id, stable_code, action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason
  ) VALUES (
    p_tenant_id, p_payload->>'stableCode', (p_payload->>'actionInvocationId')::uuid,
    (p_payload->>'actorPrincipalId')::uuid, p_payload->>'idempotencyKey', p_payload->>'provenanceRef',
    p_payload->>'reason'
  )
  RETURNING jsonb_build_object('stableRuleId', record.stable_rule_id);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."append_policy_stable_rule"(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."append_policy_stable_rule"(uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."append_policy_rule_revision"(
  p_tenant_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  INSERT INTO "assortment"."assortment_rule_revisions" AS record (
    tenant_id, stable_rule_id, revision_number, purpose, effect, selector_kind, selector_target_owner_module_id,
    selector_target_resource_id, selector_target_resource_type, semantic_fingerprint, action_invocation_id,
    actor_principal_id, idempotency_key, provenance_ref, reason
  ) VALUES (
    p_tenant_id, (p_payload->>'stableRuleId')::uuid, (p_payload->>'revisionNumber')::integer, p_payload->>'purpose',
    p_payload->>'effect', p_payload->>'selectorKind', p_payload->>'selectorTargetOwnerModuleId',
    p_payload->>'selectorTargetResourceId', p_payload->>'selectorTargetResourceType',
    p_payload->>'semanticFingerprint', (p_payload->>'actionInvocationId')::uuid,
    (p_payload->>'actorPrincipalId')::uuid, p_payload->>'idempotencyKey', p_payload->>'provenanceRef',
    p_payload->>'reason'
  )
  RETURNING jsonb_build_object('ruleRevisionId', record.rule_revision_id, 'revisionNumber', record.revision_number);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."append_policy_rule_revision"(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."append_policy_rule_revision"(uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."append_policy_rule_retirement"(
  p_tenant_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  INSERT INTO "assortment"."assortment_rule_retirement_facts" AS record (
    tenant_id, stable_rule_id, effective_at, action_invocation_id, actor_principal_id, idempotency_key,
    provenance_ref, reason
  ) VALUES (
    p_tenant_id, (p_payload->>'stableRuleId')::uuid, (p_payload->>'effectiveAt')::timestamptz,
    (p_payload->>'actionInvocationId')::uuid, (p_payload->>'actorPrincipalId')::uuid, p_payload->>'idempotencyKey',
    p_payload->>'provenanceRef', p_payload->>'reason'
  )
  RETURNING jsonb_build_object('stableRuleId', record.stable_rule_id);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."append_policy_rule_retirement"(uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."append_policy_rule_retirement"(uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."append_policy_binding"(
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
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true)
      OR p_legal_entity_id::text IS DISTINCT FROM current_setting('ontos.legal_entity_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  INSERT INTO "assortment"."assortment_applicability_bindings" AS record (
    tenant_id, legal_entity_id, rule_revision_id, binding_kind, customer_group_resource_id, subject_kind,
    subject_resource_id, channel_resource_id, market_resource_id, storefront_resource_id, effective_from,
    action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason
  ) VALUES (
    p_tenant_id, p_legal_entity_id, (p_payload->>'ruleRevisionId')::uuid, p_payload->>'bindingKind',
    p_payload->>'customerGroupResourceId', p_payload->>'subjectKind', p_payload->>'subjectResourceId',
    p_payload->>'channelResourceId', p_payload->>'marketResourceId', p_payload->>'storefrontResourceId',
    (p_payload->>'effectiveFrom')::timestamptz, (p_payload->>'actionInvocationId')::uuid,
    (p_payload->>'actorPrincipalId')::uuid, p_payload->>'idempotencyKey', p_payload->>'provenanceRef',
    p_payload->>'reason'
  )
  RETURNING jsonb_build_object('applicabilityBindingId', record.applicability_binding_id);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."append_policy_binding"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."append_policy_binding"(uuid, uuid, jsonb) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "assortment"."append_policy_binding_end"(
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
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true)
      OR p_legal_entity_id::text IS DISTINCT FROM current_setting('ontos.legal_entity_id', true) THEN
    RAISE EXCEPTION 'Assortment policy scope mismatch' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  INSERT INTO "assortment"."assortment_applicability_binding_end_facts" AS record (
    tenant_id, legal_entity_id, applicability_binding_id, effective_at, action_invocation_id, actor_principal_id,
    idempotency_key, provenance_ref, reason
  ) VALUES (
    p_tenant_id, p_legal_entity_id, (p_payload->>'applicabilityBindingId')::uuid,
    (p_payload->>'effectiveAt')::timestamptz, (p_payload->>'actionInvocationId')::uuid,
    (p_payload->>'actorPrincipalId')::uuid, p_payload->>'idempotencyKey', p_payload->>'provenanceRef',
    p_payload->>'reason'
  )
  RETURNING jsonb_build_object('applicabilityBindingId', record.applicability_binding_id);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."append_policy_binding_end"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."append_policy_binding_end"(uuid, uuid, jsonb) TO "ontos_runtime";
