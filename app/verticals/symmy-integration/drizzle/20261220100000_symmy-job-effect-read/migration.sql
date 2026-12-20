-- One effect of a job, as read_symmy_job_execution states it, so a delivery can re-check the row it claimed
-- without reading the whole job again for every effect.
CREATE FUNCTION symmy_integration.read_symmy_job_effect(p_tenant uuid, p_job uuid, p_effect uuid)
RETURNS TABLE(saved jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT jsonb_build_object(
    'effect', e.effect, 'outcome', e.outcome, 'ownerInvocationId', e.owner_invocation_id,
    'ownerExecutorPrincipalId', e.owner_executor_principal_id, 'ownerRequestHash', e.owner_request_hash,
    'ownerAuthContextRef', e.owner_auth_context_ref, 'ownerReceipt', e.owner_receipt,
    'resolvedEffect', e.resolved_effect,
    'state', CASE WHEN e.state = 'attempting' AND e.lease_until <= clock_timestamp() THEN 'indeterminate' ELSE e.state END,
    'version', e.version
  ) FROM symmy_integration.job_effects e
    JOIN symmy_integration.import_jobs j ON j.tenant_id = e.tenant_id AND j.job_id = e.job_id
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = p_effect AND j.execution_plan IS NOT NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.read_symmy_job_effect(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.read_symmy_job_effect(uuid, uuid, uuid) TO ontos_runtime;
