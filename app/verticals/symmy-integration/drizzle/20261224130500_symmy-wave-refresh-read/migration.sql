-- A wave refresh is one read however many effects changed. The worker names the effects a later wave still uses and the
-- version it knows of each; the full state of every one that moved past its version comes back beside the compact state
-- of the whole job. Until now each of them was a further read_symmy_job_effect_state call.
-- The name stays: the third argument has a default, so a worker of the release before this one reads as it did.
DROP FUNCTION symmy_integration.read_symmy_job_effect_states(uuid, uuid);
--> statement-breakpoint
CREATE FUNCTION symmy_integration.read_symmy_job_effect_states(
  p_tenant uuid, p_job uuid, p_known jsonb DEFAULT '{}'::jsonb
) RETURNS TABLE(effects jsonb, state text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_job symmy_integration.import_jobs%ROWTYPE;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_known) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid known effect versions' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_job FROM symmy_integration.import_jobs j WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text; RETURN; END IF;
  IF v_job.execution_plan IS NULL THEN RETURN QUERY SELECT NULL::jsonb, 'UNAVAILABLE'::text; RETURN; END IF;
  RETURN QUERY SELECT COALESCE(jsonb_agg(
    jsonb_build_object('effectId', e.effect_id, 'outcome', e.outcome, 'state', now_is.state, 'version', e.version)
    || CASE WHEN p_known ? e.effect_id::text AND p_known->>e.effect_id::text IS DISTINCT FROM e.version::text
      THEN jsonb_build_object('full', jsonb_build_object(
        'effect', e.effect, 'outcome', e.outcome,
        'ownerInvocationId', e.owner_invocation_id,
        'ownerExecutorPrincipalId', e.owner_executor_principal_id,
        'ownerRequestHash', e.owner_request_hash,
        'ownerAuthContextRef', e.owner_auth_context_ref,
        'ownerReceipt', e.owner_receipt,
        'resolvedEffect', e.resolved_effect,
        'state', now_is.state,
        'version', e.version))
      ELSE '{}'::jsonb END
    ORDER BY e.effect_id), '[]'::jsonb), 'FOUND'::text
  FROM symmy_integration.job_effects e
  CROSS JOIN LATERAL (SELECT CASE WHEN e.state = 'attempting' AND e.lease_until <= clock_timestamp()
    THEN 'indeterminate' ELSE e.state END AS state) now_is
  WHERE e.tenant_id = p_tenant AND e.job_id = p_job;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.read_symmy_job_effect_states(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.read_symmy_job_effect_states(uuid, uuid, jsonb) TO ontos_runtime;
