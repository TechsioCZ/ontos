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
-- A job that has started waits for nobody any more, also when its own steps failed and it comes back: it passed the older
-- jobs for good then. symmy_superseded_steps lets their steps wait only for a job that has started. So of two jobs one
-- at most waits for the other, and the one that does not wait can always go on.
-- No job holds another for ever. A step its owner denied is settled at once and never sent again. A job with a step
-- stopped as denied before its owner was called (state blocked: its route or principal lost the authority) holds nobody,
-- and neither does one whose delivery an operator released. One that keeps failing holds the newer ones for six hours
-- from its first failed attempt, or for a day when it was not tried again since: a long queue may reach the second
-- attempt late. Neither limit ends the hold while a worker runs the job, under a live claim or a live lease of a step.
-- Waiting for another job is no failure. A job whose worker is gone, with a step still marked as attempted
-- under a lease that ended, holds nobody either: it may be far back in the queue, and when it comes back
-- symmy_superseded_steps ends what a newer job has written since.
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
      WHERE j.tenant_id = p_tenant AND j.job_id = p_job AND NOT EXISTS (
        SELECT 1 FROM symmy_integration.job_effects started
        WHERE started.tenant_id = p_tenant AND started.job_id = p_job AND started.state NOT IN ('planned', 'blocked')
      )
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
    CROSS JOIN LATERAL (
      SELECT EXISTS (
          SELECT 1 FROM symmy_integration.job_effects e
          WHERE e.tenant_id = p_tenant AND e.job_id = u.job_id AND e.state = 'attempting' AND e.lease_until > clock_timestamp()
        )
        -- A single owner call may outlast the lease of its step while the worker still renews the job itself.
        OR EXISTS (
          SELECT 1 FROM core.domain_events admitted
          JOIN core.outbox_messages m ON m.tenant_id = admitted.tenant_id AND m.domain_event_id = admitted.domain_event_id
            AND m.topic = 'integration.symmy.job-admitted.v1'
          JOIN core.outbox_deliveries d ON d.outbox_message_id = m.outbox_message_id
            AND d.worker_key = 'integration.symmy.execute-symmy-job'
          WHERE admitted.tenant_id = p_tenant AND admitted.subject_module_key = 'integration.symmy'
            AND admitted.subject_resource_type = 'integration.symmy.import-job'
            AND admitted.subject_resource_id = u.job_id::text
            AND d.status = 'processing' AND d.claim_expires_at > clock_timestamp()
        ) AS runs
    ) worker
    WHERE EXISTS (
        SELECT 1 FROM named n
        JOIN symmy_integration.job_effects e ON e.tenant_id = p_tenant AND e.job_id = n.job_id
          AND e.effect #>> '{ref,occurrence,record,sourceRecordId}' = n.id
        WHERE n.job_id = u.job_id
          AND (e.effect #> '{ref,occurrence,record}') - ARRAY['route', 'sourceRecordId'] = n.source
          AND e.effect #>> '{ref,operation,entrypointKey}' <> 'commerce.customer-context.apply-customer-group-membership-source'
      )
      AND (worker.runs OR NOT (
        EXISTS (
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
        OR EXISTS (
          SELECT 1 FROM symmy_integration.job_effects e
          WHERE e.tenant_id = p_tenant AND e.job_id = u.job_id AND e.state = 'attempting' AND e.lease_until <= clock_timestamp()
        )
      ))
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.symmy_job_waits_for_older(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.symmy_job_waits_for_older(uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
-- What newer jobs make of the given steps. A job let past an older one that kept failing or lost its worker must stay
-- the last word when the older one comes back, also when it changed nothing: an owner that finds the value it holds keeps
-- no trace of who confirmed it last. The ledger does. Each step is compared with the same operation of the newer job for
-- the same record:
--   * accepted there: overtaken, the older step is not written any more (waits = false);
--   * still open there, in doubt included: nobody knows yet, so the older step waits (waits = true);
--   * anything else, such as denied, or not stated there at all: no row, the older step is the one to write.
-- A contact or an address is a record of its own that changes with its value. One the newer job does not name is compared
-- with those of its kind the newer job states for the same customer: contacts of the same type and usage, addresses of
-- the same purposes. An import may leave out what did not change, so another kind says nothing about it: a new e-mail
-- ends no phone, and a new delivery address no billing address. p_customers holds, for each step, the step of its job
-- that names its customer, or the step itself.
-- A step waits only for a job that has started, and such a job waits for no older one (symmy_job_waits_for_older). It
-- waits no longer once that job's delivery is dead or released: its attempts are spent then, after about a day, and
-- nobody would end the wait.
-- A price counts from its start: one planned for later overtakes nothing before that, and a later start outlasts an
-- earlier one. Catalog itself orders texts and lifecycles of a record by the admission of their jobs.
CREATE FUNCTION symmy_integration.symmy_superseded_steps(p_tenant uuid, p_job uuid, p_effects uuid[], p_customers uuid[])
RETURNS TABLE(effect_id uuid, waits boolean) LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH mine AS MATERIALIZED (
    SELECT e.effect_id AS id, e.effect #>> '{ref,operation,entrypointKey}' AS operation,
      (e.effect #> '{ref,occurrence,record}') - 'route' AS record,
      (c.effect #> '{ref,occurrence,record}') - 'route' AS customer,
      e.effect #> '{intent,payload,contactPoint}' AS contact, e.effect #> '{intent,payload,purposes}' AS purposes,
      coalesce(e.effect #>> '{intent,request,payload,effectiveFrom}', e.effect #>> '{intent,payload,effectiveFrom}') AS starts
    FROM unnest(p_effects, p_customers) AS asked(effect_id, customer_id)
    JOIN symmy_integration.job_effects e ON e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = asked.effect_id
    JOIN symmy_integration.job_effects c ON c.tenant_id = p_tenant AND c.job_id = p_job AND c.effect_id = asked.customer_id
  ), newer AS MATERIALIZED (
    SELECT m.id, other.job_id FROM mine m
    JOIN symmy_integration.import_jobs j ON j.tenant_id = p_tenant AND j.job_id = p_job
    -- OFFSET 0 keeps the lookup of each record on its index.
    CROSS JOIN LATERAL (
      SELECT DISTINCT e.job_id FROM symmy_integration.job_effects e
      WHERE e.tenant_id = p_tenant AND e.job_id <> p_job AND e.effect #>> '{ref,occurrence,record,sourceRecordId}'
        IN (m.record ->> 'sourceRecordId', m.customer ->> 'sourceRecordId')
      OFFSET 0
    ) named
    JOIN symmy_integration.import_jobs other ON other.tenant_id = p_tenant AND other.job_id = named.job_id
    WHERE (other.admitted_at, coalesce(other.request_part, 0), other.job_id)
        > (j.admitted_at, coalesce(j.request_part, 0), j.job_id)
      AND EXISTS (
        SELECT 1 FROM symmy_integration.job_effects started
        WHERE started.tenant_id = p_tenant AND started.job_id = other.job_id AND started.state NOT IN ('planned', 'blocked')
      )
  ), matching AS (
    SELECT m.id, n.job_id, its.same_record,
      bool_or(its.same_record) OVER (PARTITION BY m.id, n.job_id) AS names_record,
      e.state NOT IN ('settled', 'blocked') AS is_open,
      e.state = 'settled' AND e.outcome ->> 'status' IN ('accepted_change', 'accepted_no_change', 'duplicate') AS accepted
    FROM newer n
    JOIN mine m ON m.id = n.id
    JOIN symmy_integration.job_effects e ON e.tenant_id = p_tenant AND e.job_id = n.job_id
    CROSS JOIN LATERAL (
      SELECT e.effect #>> '{ref,operation,entrypointKey}' AS operation,
        coalesce(e.effect #>> '{intent,request,payload,effectiveFrom}', e.effect #>> '{intent,payload,effectiveFrom}') AS starts,
        (e.effect #> '{ref,occurrence,record}') - 'route' = m.record AS same_record,
        e.effect #> '{intent,payload,contactPoint}' AS contact, e.effect #> '{intent,payload,purposes}' AS purposes
    ) its
    WHERE CASE
        -- A record of a price is one price, whether a job defines or revises it.
        WHEN m.operation IN ('commerce.pricing.define-price', 'commerce.pricing.revise-price') THEN
          its.operation IN ('commerce.pricing.define-price', 'commerce.pricing.revise-price')
          AND its.starts::timestamptz BETWEEN m.starts::timestamptz AND clock_timestamp()
        ELSE its.operation = m.operation
      END
      AND (its.same_record OR (m.customer <> m.record AND (
        (its.contact ->> 'type' = m.contact ->> 'type'
          AND its.contact ->> 'usage' IS NOT DISTINCT FROM m.contact ->> 'usage')
        OR (its.purposes @> m.purposes AND its.purposes <@ m.purposes)
      ) AND EXISTS (
        SELECT 1 FROM symmy_integration.job_effects customer
        JOIN symmy_integration.import_jobs job ON job.tenant_id = p_tenant AND job.job_id = customer.job_id
        CROSS JOIN LATERAL jsonb_array_elements(job.execution_plan -> 'items') item
        JOIN LATERAL jsonb_array_elements(e.effect -> 'dependsOn') parent ON parent ->> 'itemKey' = item ->> 'itemKey'
        WHERE customer.tenant_id = p_tenant AND customer.job_id = n.job_id
          AND customer.effect #>> '{ref,occurrence,record,sourceRecordId}' = m.customer ->> 'sourceRecordId'
          AND (customer.effect #> '{ref,occurrence,record}') - 'route' = m.customer
          AND item ->> 'itemId' = customer.item_id::text
      )))
  ), judged AS (
    SELECT c.id, c.job_id, bool_or(c.is_open) AS is_open, bool_or(c.accepted) AS accepted
    FROM matching c WHERE c.same_record = c.names_record GROUP BY c.id, c.job_id
  )
  SELECT v.id, NOT bool_or(v.overtaken) FROM (
    SELECT j.id, j.accepted AND NOT j.is_open AS overtaken, j.is_open AND NOT EXISTS (
        SELECT 1 FROM core.domain_events admitted
        JOIN core.outbox_messages m ON m.tenant_id = admitted.tenant_id AND m.domain_event_id = admitted.domain_event_id
          AND m.topic = 'integration.symmy.job-admitted.v1'
        JOIN core.outbox_deliveries d ON d.outbox_message_id = m.outbox_message_id
          AND d.worker_key = 'integration.symmy.execute-symmy-job'
        WHERE admitted.tenant_id = p_tenant AND admitted.subject_module_key = 'integration.symmy'
          AND admitted.subject_resource_type = 'integration.symmy.import-job'
          AND admitted.subject_resource_id = j.job_id::text AND d.status IN ('dead', 'released')
      ) AS undecided
    FROM judged j
  ) v
  WHERE v.overtaken OR v.undecided GROUP BY v.id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.symmy_superseded_steps(uuid, uuid, uuid[], uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.symmy_superseded_steps(uuid, uuid, uuid[], uuid[]) TO ontos_runtime;
--> statement-breakpoint
-- The due job that runs next before its time, and the due time that puts it in front of the Tenant's other due jobs.
-- A job that a release interrupted comes first, whatever it imports: it is nearly finished, and the release gave it a new
-- due time behind everything that waited. Then the longest due job of the class whose turn it is: bulk customer jobs
-- (p_customer_routes) or all others. No row means that job already is the one Core takes next. Only a due job is
-- named, so a back-off and a scheduled wake keep their time.
-- Jobs matched together share one due time. Core then takes them by the sequence of their events and the delivery id,
-- so the same order decides here which job is at the front.
CREATE FUNCTION symmy_integration.symmy_next_job_in_turn(p_tenant uuid, p_customer_routes text[], p_customers boolean)
RETURNS TABLE(job_id uuid, due_at timestamptz) LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH due AS MATERIALIZED (
    SELECT d.outbox_delivery_id, d.available_at, admitted.tenant_sequence_no, m.payload_json ->> 'jobId' AS job
    FROM core.outbox_deliveries d
    JOIN core.outbox_messages m ON m.outbox_message_id = d.outbox_message_id
    JOIN core.domain_events admitted ON admitted.domain_event_id = m.domain_event_id
    WHERE d.worker_key = 'integration.symmy.execute-symmy-job' AND d.status = 'pending'
      AND d.available_at <= clock_timestamp()
      AND m.tenant_id = p_tenant AND m.topic = 'integration.symmy.job-admitted.v1'
  ), candidates AS (
    SELECT j.job_id, due.available_at, due.tenant_sequence_no, due.outbox_delivery_id,
      (j.route_key = ANY(p_customer_routes)) = p_customers AS in_turn,
      -- What a release writes on the attempt it cut off (scripts/application-composition-authority-publication.mts).
      coalesce(last_attempt.error_message IN ('Symmy import interrupted by demo release; queued for successor',
        'Worker interrupted by planned stop; claim refunded'), false) AS interrupted
    FROM due
    JOIN symmy_integration.import_jobs j ON j.tenant_id = p_tenant AND j.job_id = due.job::uuid
    LEFT JOIN LATERAL (
      SELECT a.error_message FROM core.outbox_attempts a WHERE a.outbox_delivery_id = due.outbox_delivery_id
      ORDER BY a.started_at DESC LIMIT 1
    ) last_attempt ON true
  ), chosen AS (
    SELECT c.job_id, c.outbox_delivery_id FROM candidates c WHERE c.interrupted OR c.in_turn
    ORDER BY c.interrupted DESC, c.available_at, c.tenant_sequence_no, c.outbox_delivery_id LIMIT 1
  ), front AS (
    SELECT due.outbox_delivery_id, due.available_at FROM due
    ORDER BY due.available_at, due.tenant_sequence_no, due.outbox_delivery_id LIMIT 1
  )
  SELECT c.job_id, front.available_at - interval '1 millisecond' FROM chosen c CROSS JOIN front
  WHERE c.outbox_delivery_id <> front.outbox_delivery_id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.symmy_next_job_in_turn(uuid, text[], boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.symmy_next_job_in_turn(uuid, text[], boolean) TO ontos_runtime;
