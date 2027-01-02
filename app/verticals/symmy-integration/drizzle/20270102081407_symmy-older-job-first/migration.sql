-- The release builds this index CONCURRENTLY before this migration (scripts/migration-convergence-live-index.mts), so here it is a no-op
-- on a database in use. A new database builds it on an empty table; a large one without it stops here in five seconds
-- instead of holding up every import.
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "symmy_job_effects_record_ix" ON "symmy_integration"."job_effects" ("tenant_id",("effect" #>> '{ref,occurrence,record,sourceRecordId}'),"job_id");--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
-- Whether a job must wait because an older job that names one of its source records is not finished. The older job goes
-- first whatever delayed it, a failed attempt included, so an older value never lands on a newer one. The whole older
-- job counts and not its open steps alone: the contacts and addresses of a customer are records of their own, and one
-- of them written late would still change what the newer job left, such as which contact is preferred.
-- The order is total, so two jobs never wait for each other. A record is its kind, issuer, namespace and id, so a price
-- or a product never waits for a customer. Two kinds of steps are left out. Group memberships have an order of their own
-- in membership_source_orders, which may differ from the admission's. A planned price that is not in force yet waits
-- for its date and not for a worker, so it holds nobody.
-- No job holds another for ever. A step its owner denied is settled at once and never sent again. A job with a step
-- stopped as denied before its owner was called (state blocked: its route or principal lost the authority) holds nobody,
-- and neither does one whose delivery an operator released. One that keeps failing holds the newer ones for six hours
-- from its first failed attempt, or for a day when it was not tried again since: a long queue may reach the second
-- attempt late. Waiting for an older job is no failure.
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
  ), named AS MATERIALIZED (
    -- OFFSET 0 keeps the lookup of each record on its index. Most jobs it finds are finished, so their steps are read last.
    SELECT r.id, r.source, other.job_id FROM records r
    CROSS JOIN LATERAL (
      SELECT DISTINCT e.job_id FROM symmy_integration.job_effects e
      WHERE e.tenant_id = p_tenant AND e.effect #>> '{ref,occurrence,record,sourceRecordId}' = r.id AND e.job_id <> p_job
      OFFSET 0
    ) other
  ), unfinished AS MATERIALIZED (
    SELECT older.job_id FROM (SELECT DISTINCT n.job_id FROM named n) candidate
    CROSS JOIN mine
    JOIN symmy_integration.import_jobs older ON older.tenant_id = p_tenant AND older.job_id = candidate.job_id
    WHERE (older.admitted_at, coalesce(older.request_part, 0), older.job_id) < (mine.admitted_at, mine.part, mine.job_id)
      AND EXISTS (
        SELECT 1 FROM symmy_integration.job_effects o
        CROSS JOIN LATERAL (
          SELECT coalesce(o.effect #> '{intent,request,payload}', o.effect #> '{intent,payload}') AS payload
        ) command
        WHERE o.tenant_id = p_tenant AND o.job_id = older.job_id AND o.state <> 'settled'
          AND o.effect #>> '{ref,operation,entrypointKey}' <> 'commerce.customer-context.apply-customer-group-membership-source'
          AND NOT coalesce(o.state = 'planned' AND o.resolved_effect IS NULL
            AND o.effect #>> '{ref,operation,entrypointKey}' = 'commerce.pricing.define-price'
            AND command.payload #>> '{sourceAssertion,lineage,kind}' = 'INITIAL'
            AND (command.payload ->> 'effectiveFrom')::timestamptz > clock_timestamp(), false)
      )
      AND NOT EXISTS (
        SELECT 1 FROM symmy_integration.job_effects stopped
        WHERE stopped.tenant_id = p_tenant AND stopped.job_id = older.job_id AND stopped.state = 'blocked'
      )
  )
  SELECT EXISTS (
    SELECT 1 FROM unfinished u
    WHERE EXISTS (
        SELECT 1 FROM named n
        JOIN symmy_integration.job_effects e ON e.tenant_id = p_tenant AND e.job_id = n.job_id
          AND e.effect #>> '{ref,occurrence,record,sourceRecordId}' = n.id
        WHERE n.job_id = u.job_id
          AND (e.effect #> '{ref,occurrence,record}') - ARRAY['route', 'sourceRecordId'] = n.source
          AND e.effect #>> '{ref,operation,entrypointKey}' <> 'commerce.customer-context.apply-customer-group-membership-source'
      )
      AND NOT EXISTS (
        SELECT 1 FROM core.domain_events admitted
        JOIN core.outbox_messages m ON m.tenant_id = admitted.tenant_id AND m.domain_event_id = admitted.domain_event_id
          AND m.topic = 'integration.symmy.job-admitted.v1'
        JOIN core.outbox_deliveries d ON d.outbox_message_id = m.outbox_message_id
          AND d.worker_key = 'integration.symmy.execute-symmy-job'
        CROSS JOIN LATERAL (
          SELECT min(a.started_at) AS since, count(*) AS times FROM core.outbox_attempts a
          WHERE a.outbox_delivery_id = d.outbox_delivery_id AND a.finished_at IS NOT NULL
            -- What Core writes for a wake the worker asked for and for a long job it continues.
            AND a.error_message NOT IN ('Outbox Worker deferred until its durable due time',
              'Worker reached claim duration; continuing')
        ) failed
        WHERE admitted.tenant_id = p_tenant AND admitted.subject_module_key = 'integration.symmy'
          AND admitted.subject_resource_type = 'integration.symmy.import-job'
          AND admitted.subject_resource_id = u.job_id::text
          AND (d.status = 'released' OR failed.since < clock_timestamp()
            - CASE WHEN failed.times > 1 THEN interval '6 hours' ELSE interval '24 hours' END)
      )
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.symmy_job_waits_for_older(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.symmy_job_waits_for_older(uuid, uuid) TO ontos_runtime;
