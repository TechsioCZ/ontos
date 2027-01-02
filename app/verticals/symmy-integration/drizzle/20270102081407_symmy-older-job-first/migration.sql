CREATE INDEX "symmy_job_effects_record_ix" ON "symmy_integration"."job_effects" ("tenant_id",("effect" #>> '{ref,occurrence,record,sourceRecordId}'),"job_id");--> statement-breakpoint
-- Whether a job must wait because an older job that names one of its source records is not finished. The older job goes
-- first whatever delayed it, a failed attempt included, so an older value never lands on a newer one. The whole older
-- job counts and not its open steps alone: the contacts and addresses of a customer are records of their own, and one
-- of them written late would still change what the newer job left, such as which contact is preferred.
-- The order is total, so two jobs never wait for each other. Two kinds of steps are left out. Group memberships have
-- an order of their own in membership_source_orders, which may differ from the admission's. A planned price that is not
-- in force yet waits for its date and not for a worker, so it holds nobody.
CREATE FUNCTION symmy_integration.symmy_job_waits_for_older(p_tenant uuid, p_job uuid)
RETURNS TABLE(waits boolean) LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH mine AS MATERIALIZED (
    SELECT j.admitted_at, coalesce(j.request_part, 0) AS part, j.job_id FROM symmy_integration.import_jobs j
      WHERE j.tenant_id = p_tenant AND j.job_id = p_job
  ), records AS MATERIALIZED (
    SELECT DISTINCT e.effect #>> '{ref,occurrence,record,sourceRecordId}' AS id,
      (e.effect #> '{ref,occurrence,record}') - ARRAY['route', 'sourceRecordId'] AS source
    FROM symmy_integration.job_effects e
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job
      AND e.effect #>> '{ref,operation,entrypointKey}' <> 'commerce.customer-context.apply-customer-group-membership-source'
  )
  SELECT EXISTS (
    SELECT 1 FROM mine CROSS JOIN records r
    -- OFFSET 0 keeps the lookup of each record on its index.
    CROSS JOIN LATERAL (
      SELECT DISTINCT e.job_id FROM symmy_integration.job_effects e
      WHERE e.tenant_id = p_tenant AND e.effect #>> '{ref,occurrence,record,sourceRecordId}' = r.id
        AND e.job_id <> p_job
        AND (e.effect #> '{ref,occurrence,record}') - ARRAY['route', 'sourceRecordId'] = r.source
        AND e.effect #>> '{ref,operation,entrypointKey}' <> 'commerce.customer-context.apply-customer-group-membership-source'
      OFFSET 0
    ) named
    JOIN symmy_integration.import_jobs older ON older.tenant_id = p_tenant AND older.job_id = named.job_id
    WHERE (older.admitted_at, coalesce(older.request_part, 0), older.job_id) < (mine.admitted_at, mine.part, mine.job_id)
      AND EXISTS (
        SELECT 1 FROM symmy_integration.job_effects o
        CROSS JOIN LATERAL (
          SELECT coalesce(o.effect #> '{intent,request,payload}', o.effect #> '{intent,payload}') AS payload
        ) command
        WHERE o.tenant_id = p_tenant AND o.job_id = older.job_id AND o.state <> 'settled'
          AND NOT coalesce(o.state = 'planned' AND o.resolved_effect IS NULL
            AND o.effect #>> '{ref,operation,entrypointKey}' = 'commerce.pricing.define-price'
            AND command.payload #>> '{sourceAssertion,lineage,kind}' = 'INITIAL'
            AND (command.payload ->> 'effectiveFrom')::timestamptz > clock_timestamp(), false)
      )
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.symmy_job_waits_for_older(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.symmy_job_waits_for_older(uuid, uuid) TO ontos_runtime;
