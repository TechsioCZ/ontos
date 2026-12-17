-- The plan fixes the original effect (including its random id), not a mutable resolution or just an intent tag.
-- This is a storage integrity check only. No admission, source, or owner request identity is derived from it.
CREATE FUNCTION symmy_integration.symmy_job_effect_pin(p_effect jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
  SELECT CASE
    WHEN p_effect ? 'effectSha256' THEN NULL
    WHEN p_effect ? 'intent' THEN (p_effect - 'intent') || jsonb_build_object(
      'effectSha256', encode(sha256(convert_to(p_effect::text, 'UTF8')), 'hex'))
    ELSE p_effect
  END
$$;
--> statement-breakpoint
-- The organization reader projects business evidence directly from the plan, including on application rollback.
-- Admission supplies only the IDs accepted by that projection, never a whole item, route or customer batch.
CREATE FUNCTION symmy_integration.compact_symmy_job_plan(p_plan jsonb, p_organization_effect_ids jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
  SELECT jsonb_set(p_plan, '{items}', jsonb_agg(
    jsonb_set(item.value, '{effects}', coalesce((
      SELECT jsonb_agg(CASE WHEN p_organization_effect_ids ? (effect.value#>>'{ref,effectId}')
        THEN effect.value ELSE symmy_integration.symmy_job_effect_pin(effect.value) END ORDER BY effect.ordinality)
      FROM jsonb_array_elements(item.value->'effects') WITH ORDINALITY AS effect(value, ordinality)
    ), '[]'::jsonb)) ORDER BY item.ordinality))
  FROM jsonb_array_elements(p_plan->'items') WITH ORDINALITY AS item(value, ordinality)
$$;
--> statement-breakpoint
-- Read the original, never resolved_effect. Historical inline plans and tombstones already stand alone.
CREATE FUNCTION symmy_integration.restore_symmy_job_plan(p_tenant uuid, p_job uuid, p_plan jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE STRICT SECURITY INVOKER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_plan jsonb;
BEGIN
  IF NOT jsonb_path_exists(p_plan, '$.items[*].effects[*].effectSha256') THEN RETURN p_plan; END IF;
  SELECT jsonb_set(p_plan, '{items}', jsonb_agg(
    jsonb_set(item.value, '{effects}', coalesce((
      SELECT jsonb_agg(e.effect ORDER BY pin.ordinality)
      FROM jsonb_array_elements(item.value->'effects') WITH ORDINALITY AS pin(value, ordinality)
      JOIN symmy_integration.job_effects e ON e.tenant_id = p_tenant AND e.job_id = p_job
        AND e.effect_id = (pin.value#>>'{ref,effectId}')::uuid AND e.item_id::text = item.value->>'itemId'
        AND e.effect_key = pin.value->>'effectKey'
    ), '[]'::jsonb)) ORDER BY item.ordinality)) INTO v_plan
  FROM jsonb_array_elements(p_plan->'items') WITH ORDINALITY AS item(value, ordinality);
  -- Compare inline effects in full and pins by digest, using the representation chosen at admission.
  IF symmy_integration.compact_symmy_job_plan(v_plan,
    jsonb_path_query_array(p_plan, '$.items[*].effects[*] ? (exists (@.intent)).ref.effectId')
  ) IS DISTINCT FROM p_plan THEN
    RAISE EXCEPTION 'inconsistent Symmy job effect pin' USING ERRCODE = '22023';
  END IF;
  RETURN v_plan;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.symmy_job_effect_pin(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION symmy_integration.compact_symmy_job_plan(jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION symmy_integration.restore_symmy_job_plan(uuid, uuid, jsonb) FROM PUBLIC, ontos_runtime;
GRANT EXECUTE ON FUNCTION symmy_integration.symmy_job_effect_pin(jsonb) TO ontos_runtime;
GRANT EXECUTE ON FUNCTION symmy_integration.compact_symmy_job_plan(jsonb, jsonb) TO ontos_runtime;
--> statement-breakpoint
-- Load the original admitted route, never a body-derived selector or current route substitution.
CREATE OR REPLACE FUNCTION symmy_integration.read_symmy_job_execution(p_tenant uuid, p_job uuid)
RETURNS TABLE(job jsonb, state text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  -- Purge replaces the plan and the effect keys together. Read both sides from one statement snapshot.
  RETURN QUERY
  SELECT CASE WHEN j.execution_plan IS NOT NULL THEN jsonb_build_object(
      'jobId', j.job_id, 'legalEntityId', j.legal_entity_id, 'lifecyclePolicy', j.lifecycle_policy,
      'mappingVersion', j.mapping_version, 'originalPrincipalId', j.principal_id,
      'plan', symmy_integration.restore_symmy_job_plan(p_tenant, p_job, j.execution_plan),
      'routeId', j.route_id, 'routeKey', j.route_key, 'routeRevision', j.route_revision,
      'effects', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'effect', e.effect, 'outcome', e.outcome, 'ownerInvocationId', e.owner_invocation_id,
        'ownerExecutorPrincipalId', e.owner_executor_principal_id, 'ownerRequestHash', e.owner_request_hash,
        'ownerAuthContextRef', e.owner_auth_context_ref, 'ownerReceipt', e.owner_receipt, 'resolvedEffect', e.resolved_effect,
        'state', CASE WHEN e.state = 'attempting' AND e.lease_until <= clock_timestamp() THEN 'indeterminate' ELSE e.state END,
        'version', e.version
      ) ORDER BY e.item_id, e.effect_key) FROM symmy_integration.job_effects e
        WHERE e.tenant_id = j.tenant_id AND e.job_id = j.job_id), '[]'::jsonb)
    ) END,
    CASE WHEN j.execution_plan IS NULL THEN 'UNAVAILABLE'::text ELSE 'FOUND'::text END
  FROM symmy_integration.import_jobs j WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text; END IF;
END;
$$;
--> statement-breakpoint
-- Keep the membership protocol, ordering and claim locks unchanged. Compare the entire pin under the lock.
CREATE OR REPLACE FUNCTION symmy_integration.claim_symmy_job_effect(
  p_tenant uuid, p_job uuid, p_effect uuid, p_token uuid, p_membership_protocol integer DEFAULT NULL
) RETURNS TABLE(effect jsonb, mode text, version integer) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_effect symmy_integration.job_effects%ROWTYPE; v_mode text; v_lineage text; v_order integer; v_refusal text;
  v_waiting_since timestamptz;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid OR p_token IS NULL THEN
    RAISE EXCEPTION 'invalid execution scope' USING ERRCODE = '42501';
  END IF;
  SELECT e.* INTO v_effect FROM symmy_integration.job_effects e
    JOIN symmy_integration.import_jobs j ON j.tenant_id = e.tenant_id AND j.job_id = e.job_id
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = p_effect
      AND j.execution_plan IS NOT NULL
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(j.execution_plan->'items') i,
        jsonb_array_elements(i->'effects') pinned
        WHERE pinned#>>'{ref,effectId}' = e.effect_id::text
          AND CASE WHEN pinned ? 'effectSha256' THEN
                i->>'itemId' = e.item_id::text AND pinned->>'effectKey' = e.effect_key
                AND pinned = symmy_integration.symmy_job_effect_pin(e.effect)
              ELSE pinned = e.effect END)
    FOR UPDATE OF e;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'blocked'::text, 0; RETURN; END IF;
  IF v_effect.state = 'settled' THEN
    RETURN QUERY SELECT v_effect.effect, 'settled'::text, v_effect.version; RETURN;
  END IF;
  SELECT o.lineage_digest, o.source_order INTO v_lineage, v_order
  FROM symmy_integration.membership_source_orders o
  WHERE o.tenant_id = p_tenant AND o.effect_id = p_effect;
  IF FOUND THEN
    IF p_membership_protocol IS DISTINCT FROM 1 THEN
      RETURN QUERY SELECT NULL::jsonb, 'blocked'::text, v_effect.version; RETURN;
    END IF;
    -- Planned or blocked, the effect was never handed to the owner, so refusing it discards no owner call.
    IF v_effect.state IN ('planned', 'blocked') THEN
      IF NOT symmy_integration.symmy_original_route_active(p_tenant, p_job) THEN
        -- A lineage cannot wait for a route that may or may not return: the effect is refused for good.
        v_refusal := 'denied';
      ELSIF EXISTS (
        SELECT FROM symmy_integration.membership_source_orders earlier
        JOIN symmy_integration.job_effects e ON e.tenant_id = earlier.tenant_id AND e.effect_id = earlier.effect_id
        WHERE earlier.tenant_id = p_tenant AND earlier.lineage_digest = v_lineage AND earlier.source_order < v_order
          AND e.state <> 'settled'
      ) THEN
        -- Only a settled earlier order releases this one. It waits a bounded time from the first claim that found it
        -- waiting, so a worker outage costs it nothing, and is then refused unresolved: neither it nor the delivery
        -- that carries it waits without end, and the earlier order is never skipped.
        UPDATE symmy_integration.membership_source_orders o SET waiting_since = coalesce(o.waiting_since, clock_timestamp())
          WHERE o.tenant_id = p_tenant AND o.effect_id = p_effect RETURNING o.waiting_since INTO v_waiting_since;
        IF clock_timestamp() < v_waiting_since + interval '15 minutes' THEN
          RETURN QUERY SELECT NULL::jsonb, 'waiting'::text, v_effect.version; RETURN;
        END IF;
        v_refusal := 'unresolved';
      END IF;
      IF v_refusal IS NOT NULL THEN
        UPDATE symmy_integration.job_effects e SET state = 'settled',
          outcome = jsonb_build_object('effectId', p_effect, 'owner', e.effect#>>'{ref,operation,moduleId}', 'status', v_refusal),
          claim_token = NULL, lease_until = NULL, version = e.version + 1
          WHERE e.tenant_id = p_tenant AND e.effect_id = p_effect RETURNING e.version INTO v_effect.version;
        RETURN QUERY SELECT v_effect.effect, 'settled'::text, v_effect.version; RETURN;
      END IF;
    END IF;
  END IF;
  IF v_effect.state = 'attempting' AND v_effect.lease_until > clock_timestamp() THEN
    RETURN QUERY SELECT v_effect.effect, 'busy'::text, v_effect.version; RETURN;
  END IF;
  IF v_effect.state IN ('planned', 'blocked') THEN
    IF NOT symmy_integration.symmy_original_route_active(p_tenant, p_job) THEN
      IF v_effect.state <> 'blocked' THEN
        UPDATE symmy_integration.job_effects e SET state = 'blocked',
          outcome = jsonb_build_object('effectId', p_effect, 'owner', e.effect#>>'{ref,operation,moduleId}', 'status', 'denied'),
          version = e.version + 1
          WHERE e.tenant_id = p_tenant AND e.effect_id = p_effect RETURNING e.version INTO v_effect.version;
      END IF;
      RETURN QUERY SELECT v_effect.effect, 'blocked'::text, v_effect.version; RETURN;
    END IF;
    v_mode := 'execute';
  ELSE
    v_mode := 'recover';
  END IF;
  UPDATE symmy_integration.job_effects e SET state = 'attempting', outcome = NULL, claim_token = p_token,
    lease_until = clock_timestamp() + interval '30 seconds', version = e.version + 1
    WHERE e.tenant_id = p_tenant AND e.effect_id = p_effect RETURNING e.version INTO v_effect.version;
  RETURN QUERY SELECT v_effect.effect, v_mode, v_effect.version;
END;
$$;
