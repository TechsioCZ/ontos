-- The same phase and version as projectSymmyExecutionJob, without restoring every intent and receipt.
CREATE FUNCTION symmy_integration.read_symmy_job_staff_facts(p_tenant uuid, p_job uuid)
RETURNS TABLE("legalEntityId" uuid, "partnerPrincipalId" uuid, "routeKey" text, status text, version double precision)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT j.legal_entity_id, j.principal_id, j.route_key::text,
    CASE WHEN j.execution_plan IS NULL THEN 'UNAVAILABLE' WHEN a.total = a.settled THEN (
      SELECT
      CASE WHEN settlement.accepted = a.total AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(j.execution_plan->'items') i
        WHERE jsonb_array_length(i->'unsupportedBranches') > 0
      ) THEN 'completed_all' WHEN settlement.accepted > 0 THEN 'completed_partial' ELSE 'completed_none' END
      FROM (
        SELECT count(*) FILTER (WHERE e.outcome->>'status' IN ('accepted_change', 'accepted_no_change', 'duplicate')) AS accepted
        FROM symmy_integration.job_effects e WHERE e.tenant_id = j.tenant_id AND e.job_id = j.job_id
      ) settlement
    )
    WHEN a.uncertain THEN 'indeterminate' WHEN a.blocked THEN 'blocked'
    WHEN a.planned THEN 'admitted' ELSE 'running' END,
    (1 + coalesce(a.versions, 0))::double precision
  -- The tenant/job prefix of symmy_job_effects_item_key_uq bounds the version sum.
  -- Only terminal jobs need receipt JSON and unsupported branches.
  FROM symmy_integration.import_jobs j CROSS JOIN LATERAL (
    SELECT count(*) AS total, count(*) FILTER (WHERE e.state = 'settled') AS settled,
      bool_or(e.outcome IS NULL AND (e.state = 'indeterminate' OR
        (e.state = 'attempting' AND e.lease_until <= clock_timestamp()))) AS uncertain,
      bool_or(e.state = 'blocked') AS blocked, bool_and(e.state = 'planned') AS planned, sum(e.version) AS versions
    FROM symmy_integration.job_effects e WHERE e.tenant_id = j.tenant_id AND e.job_id = j.job_id
  ) a WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.read_symmy_job_staff_facts(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.read_symmy_job_staff_facts(uuid, uuid) TO ontos_runtime;
