-- The status of a job on the import page and in staff search, answered by one statement. The plan holds the owner command
-- of every effect, so it is opened only for a job whose every effect was accepted, and without copying its items: no
-- other status depends on it. The answer is unchanged, and the routine keeps its grants. It locks no table.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.read_symmy_job_staff_facts(
  p_tenant uuid, p_job uuid
) RETURNS TABLE(facts jsonb, state text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT jsonb_build_object(
    'jobId', j.job_id, 'legalEntityId', j.legal_entity_id, 'partnerPrincipalId', j.principal_id,
    'routeKey', j.route_key,
    'status', CASE
      WHEN j.execution_plan IS NULL THEN CASE WHEN j.refusal IS NULL THEN 'blocked' ELSE 'completed_none' END
      WHEN a.settled = a.total THEN CASE
        WHEN a.accepted = a.total AND NOT jsonb_path_exists(j.execution_plan,
          '$.items[*] ? (@.unsupportedBranches.type() == "array" && @.unsupportedBranches.size() > 0)')
          THEN 'completed_all'
        WHEN a.accepted > 0 THEN 'completed_partial'
        ELSE 'completed_none' END
      WHEN a.indeterminate > 0 THEN 'indeterminate'
      WHEN a.blocked > 0 THEN 'blocked'
      WHEN a.planned = a.total THEN 'admitted'
      ELSE 'running' END,
    'version', CASE WHEN j.execution_plan IS NULL THEN 1 ELSE a.versions + 1 END
  ), 'FOUND'::text
  FROM symmy_integration.import_jobs j CROSS JOIN LATERAL (
    SELECT count(*) AS total,
      count(*) FILTER (WHERE e.state = 'settled') AS settled,
      count(*) FILTER (WHERE e.outcome IS NULL AND (e.state = 'indeterminate'
        OR (e.state = 'attempting' AND e.lease_until <= clock_timestamp()))) AS indeterminate,
      count(*) FILTER (WHERE e.state = 'blocked') AS blocked,
      count(*) FILTER (WHERE e.state = 'planned') AS planned,
      count(*) FILTER (WHERE e.outcome->>'status' IN ('accepted_change', 'accepted_no_change', 'duplicate')) AS accepted,
      coalesce(sum(e.version), 0) AS versions
    FROM symmy_integration.job_effects e WHERE e.tenant_id = j.tenant_id AND e.job_id = j.job_id
  ) a
  WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text;
  END IF;
END;
$$;--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
