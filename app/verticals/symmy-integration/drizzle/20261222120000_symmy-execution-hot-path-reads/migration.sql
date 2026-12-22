-- The execution hot path reads only the state it needs instead of loading the whole plan and every effect on every
-- transition: one effect row for authority and original-invocation proof, and the aggregate phase/version for the
-- staff entry. Both routines keep the tenant scope check and expose no plan payload.

CREATE OR REPLACE FUNCTION symmy_integration.read_symmy_job_effect_state(
  p_tenant uuid, p_job uuid, p_effect uuid
) RETURNS TABLE(effect_state jsonb, state text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_job symmy_integration.import_jobs%ROWTYPE; v_effect symmy_integration.job_effects%ROWTYPE;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_job FROM symmy_integration.import_jobs j WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text; RETURN; END IF;
  IF v_job.execution_plan IS NULL THEN RETURN QUERY SELECT NULL::jsonb, 'UNAVAILABLE'::text; RETURN; END IF;
  SELECT * INTO v_effect FROM symmy_integration.job_effects e
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = p_effect;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text; RETURN; END IF;
  RETURN QUERY SELECT jsonb_build_object(
    'effect', v_effect.effect, 'outcome', v_effect.outcome,
    'ownerInvocationId', v_effect.owner_invocation_id,
    'ownerExecutorPrincipalId', v_effect.owner_executor_principal_id,
    'ownerRequestHash', v_effect.owner_request_hash,
    'ownerAuthContextRef', v_effect.owner_auth_context_ref,
    'ownerReceipt', v_effect.owner_receipt,
    'resolvedEffect', v_effect.resolved_effect,
    'state', CASE WHEN v_effect.state = 'attempting' AND v_effect.lease_until <= clock_timestamp()
      THEN 'indeterminate' ELSE v_effect.state END,
    'version', v_effect.version
  ), 'FOUND'::text;
END;
$$;
--> statement-breakpoint
-- The staff entry facts of one job: the phase projectSymmyExecutionJob computes from the settled/accepted counts and
-- the sum of effect versions. No item, plan or effect payload leaves the database.
CREATE OR REPLACE FUNCTION symmy_integration.read_symmy_job_staff_facts(
  p_tenant uuid, p_job uuid
) RETURNS TABLE(facts jsonb, state text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE
  v_job symmy_integration.import_jobs%ROWTYPE;
  v_total integer;
  v_settled integer;
  v_indeterminate integer;
  v_blocked integer;
  v_planned integer;
  v_accepted integer;
  v_versions integer;
  v_unsupported integer;
  v_phase text;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_job FROM symmy_integration.import_jobs j WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text; RETURN; END IF;
  IF v_job.execution_plan IS NULL THEN
    RETURN QUERY SELECT jsonb_build_object(
      'jobId', v_job.job_id, 'legalEntityId', v_job.legal_entity_id, 'partnerPrincipalId', v_job.principal_id,
      'routeKey', v_job.route_key, 'status', 'blocked', 'version', 1
    ), 'FOUND'::text;
    RETURN;
  END IF;
  SELECT
    count(*)::integer,
    (count(*) FILTER (WHERE COALESCE(CASE WHEN e.state = 'attempting' AND e.lease_until <= clock_timestamp()
      THEN 'indeterminate' ELSE e.state END, '') = 'settled'))::integer,
    (count(*) FILTER (WHERE CASE WHEN e.state = 'attempting' AND e.lease_until <= clock_timestamp()
      THEN 'indeterminate' ELSE e.state END = 'indeterminate' AND e.outcome IS NULL))::integer,
    (count(*) FILTER (WHERE e.state = 'blocked'))::integer,
    (count(*) FILTER (WHERE COALESCE(CASE WHEN e.state = 'attempting' AND e.lease_until <= clock_timestamp()
      THEN 'indeterminate' ELSE e.state END, '') = 'planned'))::integer,
    (count(*) FILTER (WHERE e.outcome->>'status' IN ('accepted_change', 'accepted_no_change', 'duplicate')))::integer,
    COALESCE(sum(e.version), 0)::integer
  INTO v_total, v_settled, v_indeterminate, v_blocked, v_planned, v_accepted, v_versions
  FROM symmy_integration.job_effects e
  WHERE e.tenant_id = p_tenant AND e.job_id = p_job;
  SELECT COALESCE(sum(COALESCE(jsonb_array_length(
    CASE WHEN jsonb_typeof(item->'unsupportedBranches') = 'array' THEN item->'unsupportedBranches' END), 0)), 0)::integer
  INTO v_unsupported
  FROM jsonb_array_elements(v_job.execution_plan->'items') item;
  IF v_settled = v_total THEN
    IF v_accepted = v_total + v_unsupported THEN
      v_phase := 'completed_all';
    ELSIF v_accepted > 0 THEN
      v_phase := 'completed_partial';
    ELSE
      v_phase := 'completed_none';
    END IF;
  ELSIF v_indeterminate > 0 THEN
    v_phase := 'indeterminate';
  ELSIF v_blocked > 0 THEN
    v_phase := 'blocked';
  ELSIF v_planned = v_total THEN
    v_phase := 'admitted';
  ELSE
    v_phase := 'running';
  END IF;
  RETURN QUERY SELECT jsonb_build_object(
    'jobId', v_job.job_id, 'legalEntityId', v_job.legal_entity_id, 'partnerPrincipalId', v_job.principal_id,
    'routeKey', v_job.route_key, 'status', v_phase, 'version', v_versions + 1
  ), 'FOUND'::text;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.read_symmy_job_effect_state(uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION symmy_integration.read_symmy_job_staff_facts(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION symmy_integration.read_symmy_job_effect_state(uuid, uuid, uuid) TO ontos_runtime;
GRANT EXECUTE ON FUNCTION symmy_integration.read_symmy_job_staff_facts(uuid, uuid) TO ontos_runtime;
-- A claimed effect now holds a 2 minute lease, matching the worker delivery lease: a 16-item batch with a bounded
-- four-effect pool no longer loses its claim (and repeats owner work) after 30 seconds of valid execution.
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
        jsonb_array_elements(i->'effects') pinned WHERE pinned = e.effect)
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
    lease_until = clock_timestamp() + interval '2 minutes', version = e.version + 1
    WHERE e.tenant_id = p_tenant AND e.effect_id = p_effect RETURNING e.version INTO v_effect.version;
  RETURN QUERY SELECT v_effect.effect, v_mode, v_effect.version;
END;
$$;
--> statement-breakpoint
-- The compact state of every effect of one job for a wave refresh: id, outcome, normalized state and version. The
-- pinned effect payloads stay in the worker's initial read instead of being re-transferred after every wave.
CREATE OR REPLACE FUNCTION symmy_integration.read_symmy_job_effect_states(
  p_tenant uuid, p_job uuid
) RETURNS TABLE(effects jsonb, state text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_job symmy_integration.import_jobs%ROWTYPE;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_job FROM symmy_integration.import_jobs j WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text; RETURN; END IF;
  IF v_job.execution_plan IS NULL THEN RETURN QUERY SELECT NULL::jsonb, 'UNAVAILABLE'::text; RETURN; END IF;
  RETURN QUERY SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'effectId', e.effect_id,
    'outcome', e.outcome,
    'state', CASE WHEN e.state = 'attempting' AND e.lease_until <= clock_timestamp()
      THEN 'indeterminate' ELSE e.state END,
    'version', e.version
  ) ORDER BY e.effect_id), '[]'::jsonb), 'FOUND'::text
  FROM symmy_integration.job_effects e
  WHERE e.tenant_id = p_tenant AND e.job_id = p_job;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.read_symmy_job_effect_states(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.read_symmy_job_effect_states(uuid, uuid) TO ontos_runtime;
