-- A request cut into several jobs has one callback, sent for its handle once every part settled or was refused. The
-- worker reads from the ledger how far the request is, and then what each part ended with.
-- Fail rather than queue behind live work: a lock not granted in 5 seconds, or a statement that outlasts 30, rolls the
-- whole migration back.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
-- Locks no table. The caller's request a job belongs to, for the one callback of that request.
CREATE FUNCTION symmy_integration.read_symmy_job_request(p_tenant uuid, p_job uuid)
RETURNS TABLE(request jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_job symmy_integration.import_jobs%ROWTYPE; v_handle symmy_integration.import_jobs%ROWTYPE;
  v_parts jsonb; v_settled integer; v_recorded integer; v_newest timestamptz;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT j.* INTO v_job FROM symmy_integration.import_jobs j WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
  IF NOT FOUND THEN RETURN; END IF;
  IF v_job.request_part IS NULL THEN
    RETURN QUERY SELECT jsonb_build_object('state', 'SINGLE'); RETURN;
  END IF;
  -- One statement, so one snapshot. A refused part is settled; any other once its plan has no unsettled effect.
  SELECT jsonb_agg(j.job_id ORDER BY j.request_part), count(*), max(j.admitted_at),
    count(*) FILTER (WHERE j.refusal IS NOT NULL OR (j.execution_plan IS NOT NULL AND NOT EXISTS (
      SELECT FROM symmy_integration.job_effects e
      WHERE e.tenant_id = j.tenant_id AND e.job_id = j.job_id AND e.state <> 'settled')))
  INTO v_parts, v_recorded, v_newest, v_settled
  FROM symmy_integration.import_jobs j
  WHERE j.tenant_id = p_tenant AND j.route_id = v_job.route_id AND j.route_key = v_job.route_key
    AND j.principal_id = v_job.principal_id AND j.legal_entity_id IS NOT DISTINCT FROM v_job.legal_entity_id
    AND j.request_digest = v_job.request_digest AND j.request_parts = v_job.request_parts;
  IF v_settled < v_recorded THEN
    RETURN QUERY SELECT jsonb_build_object('state', 'OPEN'); RETURN;
  END IF;
  IF v_recorded < v_job.request_parts THEN
    RETURN QUERY SELECT jsonb_build_object('state', 'INCOMPLETE', 'sinceMs',
      greatest(0, floor(extract(epoch FROM clock_timestamp() - v_newest) * 1000))::bigint); RETURN;
  END IF;
  SELECT j.* INTO v_handle FROM symmy_integration.import_jobs j
  WHERE j.tenant_id = p_tenant AND j.job_id = (v_parts->>0)::uuid;
  IF EXISTS (SELECT FROM symmy_integration.job_notifications n WHERE n.tenant_id = p_tenant
    AND n.job_id = v_handle.job_id AND n.state IN ('delivered', 'exhausted')) THEN
    RETURN QUERY SELECT jsonb_build_object('state', 'NOTIFIED'); RETURN;
  END IF;
  RETURN QUERY SELECT jsonb_build_object('state', 'SETTLED', 'partJobIds', v_parts,
    'lifecyclePolicy', v_handle.lifecycle_policy);
END;
$$;
--> statement-breakpoint
-- Locks no table. One part as its status shows it, or the refusal it was recorded with. The owner commands stay in
-- the database.
CREATE FUNCTION symmy_integration.read_symmy_job_outcomes(p_tenant uuid, p_job uuid)
RETURNS TABLE(job jsonb, refusal jsonb, refused_items integer) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT CASE WHEN j.execution_plan IS NOT NULL THEN jsonb_build_object(
    'jobId', j.job_id, 'legalEntityId', j.legal_entity_id, 'mappingVersion', j.mapping_version,
    'originalPrincipalId', j.principal_id, 'routeId', j.route_id, 'routeRevision', j.route_revision,
    'plan', jsonb_build_object('items', (
      SELECT jsonb_agg(jsonb_set(item.value, '{effects}', coalesce((
        SELECT jsonb_agg(jsonb_build_object('effectKey', pin.value->'effectKey', 'itemId', pin.value->'itemId',
          'ref', pin.value->'ref') ORDER BY pin.ordinality)
        FROM jsonb_array_elements(item.value->'effects') WITH ORDINALITY AS pin(value, ordinality)
      ), '[]'::jsonb)) ORDER BY item.ordinality)
      FROM jsonb_array_elements(j.execution_plan->'items') WITH ORDINALITY AS item(value, ordinality))),
    'effects', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'effect', jsonb_build_object('effectKey', e.effect->'effectKey', 'itemId', e.effect->'itemId',
          'ref', e.effect->'ref'),
        'outcome', e.outcome, 'state', CASE WHEN e.state = 'attempting' AND e.lease_until <= clock_timestamp()
          THEN 'indeterminate' ELSE e.state END, 'version', e.version) ORDER BY e.item_id, e.effect_key)
      FROM symmy_integration.job_effects e WHERE e.tenant_id = j.tenant_id AND e.job_id = j.job_id), '[]'::jsonb)) END,
    j.refusal, j.refused_items
  FROM symmy_integration.import_jobs j
  WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
END;
$$;
--> statement-breakpoint
-- Locks no table. The ledger claims the callback of a cut request for its handle alone, and only once every part
-- settled. A job that is a whole request is claimed as before. The rest of the routine is unchanged, and it keeps its
-- grants.
CREATE OR REPLACE FUNCTION symmy_integration.claim_symmy_job_notification(p_tenant uuid,p_job uuid,p_token uuid,p_policy jsonb)
RETURNS TABLE(attempt integer,mode text,version integer) LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,symmy_integration,pg_temp SET row_security=on AS $$
DECLARE v_job symmy_integration.import_jobs%ROWTYPE; v_receipt symmy_integration.job_notifications%ROWTYPE;
BEGIN
 IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id',true),'')::uuid OR p_token IS NULL THEN
  RAISE EXCEPTION 'invalid notification scope' USING ERRCODE='42501'; END IF;
 SELECT j.* INTO v_job FROM symmy_integration.import_jobs j WHERE j.tenant_id=p_tenant AND j.job_id=p_job FOR UPDATE;
 IF NOT FOUND OR v_job.lifecycle_policy IS NULL
  OR v_job.lifecycle_policy->'notificationRequested' IS DISTINCT FROM 'true'::jsonb
  OR v_job.lifecycle_policy->>'policyId' IS DISTINCT FROM p_policy->>'policyId'
  OR v_job.lifecycle_policy->>'revision' IS DISTINCT FROM p_policy->>'revision'
  OR (v_job.request_part IS NULL AND (
    NOT EXISTS(SELECT 1 FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job)
    OR EXISTS(SELECT 1 FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job AND e.state<>'settled')))
  OR (v_job.request_part IS NOT NULL AND (v_job.request_part<>0 OR NOT EXISTS(
    SELECT 1 FROM symmy_integration.read_symmy_job_request(p_tenant,p_job) r WHERE r.request->>'state' IN ('SETTLED','NOTIFIED')))) THEN
  RETURN QUERY SELECT 0,'CONFLICT'::text,0; RETURN; END IF;
 INSERT INTO symmy_integration.job_notifications(tenant_id,job_id,policy_id,policy_revision,recipient_id,
  destination_digest,payload_digest,max_attempts,initial_backoff_ms,max_backoff_ms,timeout_ms,state)
 VALUES(p_tenant,p_job,p_policy->>'policyId',p_policy->>'revision',p_policy->>'recipientId',
  p_policy->>'destinationDigest',p_policy->>'payloadDigest',(p_policy->>'maxAttempts')::integer,
  (p_policy->>'initialBackoffMs')::integer,(p_policy->>'maxBackoffMs')::integer,(p_policy->>'timeoutMs')::integer,'pending')
 ON CONFLICT(tenant_id,job_id) DO NOTHING;
 SELECT n.* INTO v_receipt FROM symmy_integration.job_notifications n WHERE n.tenant_id=p_tenant AND n.job_id=p_job FOR UPDATE;
 IF v_receipt.policy_id IS DISTINCT FROM p_policy->>'policyId' OR v_receipt.policy_revision IS DISTINCT FROM p_policy->>'revision'
  OR v_receipt.recipient_id IS DISTINCT FROM p_policy->>'recipientId'
  OR v_receipt.destination_digest IS DISTINCT FROM p_policy->>'destinationDigest'
  OR v_receipt.payload_digest IS DISTINCT FROM p_policy->>'payloadDigest'
  OR v_receipt.max_attempts IS DISTINCT FROM (p_policy->>'maxAttempts')::integer
  OR v_receipt.initial_backoff_ms IS DISTINCT FROM (p_policy->>'initialBackoffMs')::integer
  OR v_receipt.max_backoff_ms IS DISTINCT FROM (p_policy->>'maxBackoffMs')::integer
  OR v_receipt.timeout_ms IS DISTINCT FROM (p_policy->>'timeoutMs')::integer THEN
  RETURN QUERY SELECT v_receipt.attempt,'CONFLICT'::text,v_receipt.version; RETURN; END IF;
 IF v_receipt.state='delivered' THEN RETURN QUERY SELECT v_receipt.attempt,'DELIVERED'::text,v_receipt.version; RETURN; END IF;
 IF v_receipt.state='exhausted' THEN RETURN QUERY SELECT v_receipt.attempt,'EXHAUSTED'::text,v_receipt.version; RETURN; END IF;
 IF v_receipt.state='attempting' AND v_receipt.lease_until>clock_timestamp() THEN
  RETURN QUERY SELECT v_receipt.attempt,'BUSY'::text,v_receipt.version; RETURN; END IF;
 IF v_receipt.attempt>=v_receipt.max_attempts THEN
  UPDATE symmy_integration.job_notifications n SET state='exhausted',claim_token=NULL,lease_until=NULL,version=n.version+1
   WHERE n.tenant_id=p_tenant AND n.job_id=p_job;
  RETURN QUERY SELECT v_receipt.attempt,'EXHAUSTED'::text,v_receipt.version+1; RETURN; END IF;
 IF v_receipt.next_attempt_at>clock_timestamp() THEN
  RETURN QUERY SELECT v_receipt.attempt,'NOT_DUE'::text,v_receipt.version; RETURN; END IF;
 UPDATE symmy_integration.job_notifications n SET state='attempting',attempt=n.attempt+1,claim_token=p_token,
  lease_until=clock_timestamp()+make_interval(secs => (n.timeout_ms+1000)::double precision/1000),version=n.version+1
  WHERE n.tenant_id=p_tenant AND n.job_id=p_job RETURNING n.* INTO v_receipt;
 RETURN QUERY SELECT v_receipt.attempt,'CLAIMED'::text,v_receipt.version;
END; $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.read_symmy_job_request(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.read_symmy_job_outcomes(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.read_symmy_job_request(uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.read_symmy_job_outcomes(uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
-- An open part is found from its unsettled effects alone, however many settled ones a request has.
-- SHARE on job_effects from here to the commit: reads go on, and writes wait for one scan of the effect rows. It comes
-- last, so they wait as short a time as possible. The migration is one transaction, which rules out CONCURRENTLY.
CREATE INDEX "symmy_job_effects_unsettled_ix" ON "symmy_integration"."job_effects" ("tenant_id","job_id") WHERE "state" <> 'settled';
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
