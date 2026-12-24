-- A request of any size is cut into several import jobs, and each job row names the request it is one part of. A part
-- the owner refused while it admitted others is a row too: it pins no plan and holds the refusal of its request items.
-- A caller's key names one request, synchronous or durable: every part names the digest of the key, which part of how
-- many it is, and the digest of the whole body. A request has one callback, sent once every part settled or was refused.
--
-- LOCKS. Every pending migration runs in one transaction, so a table lock lasts until the last of them commits. The
-- routines come first and lock no table. One step then takes every table lock of this file, and only the table changes
-- follow it.
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
-- No plan is refused by its size any more: the bounds of 500 items and 32 effects per item go. The lists are gathered
-- in arrays, so pinning costs time in proportion to the plan instead of copying the whole list for every element.
CREATE OR REPLACE FUNCTION symmy_integration.pin_symmy_fixture_plan(
  p_plan jsonb, p_tenant uuid, p_route uuid, p_revision text, p_mapping text
) RETURNS jsonb LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
DECLARE
  v_item jsonb;
  v_effect jsonb;
  v_items jsonb[] := '{}';
  v_effects jsonb[];
  v_item_id uuid;
  v_occurrence_id text;
  v_ref jsonb;
  v_branch jsonb;
  v_branches jsonb[];
BEGIN
  IF p_plan IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(p_plan->'items') IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_plan->'items') = 0 THEN
    RAISE EXCEPTION 'invalid fixture plan' USING ERRCODE = '22023';
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_plan->'items') LOOP
    -- An item states at least one owner effect, or nothing but the branches it cannot deliver.
    IF jsonb_typeof(v_item->'effects') IS DISTINCT FROM 'array'
      OR (jsonb_array_length(v_item->'effects') = 0 AND coalesce(jsonb_array_length(
        CASE WHEN jsonb_typeof(v_item->'unsupportedBranches') = 'array' THEN v_item->'unsupportedBranches' END), 0) = 0) THEN
      RAISE EXCEPTION 'invalid fixture effects' USING ERRCODE = '22023';
    END IF;
    v_item_id := gen_random_uuid();
    v_occurrence_id := COALESCE(NULLIF(v_item->>'sourceOccurrenceId',''),gen_random_uuid()::text);
    v_effects := '{}';
    FOR v_effect IN SELECT value FROM jsonb_array_elements(v_item->'effects') LOOP
      v_ref := jsonb_build_object(
        'effectId', gen_random_uuid(), 'mappingVersion', COALESCE(p_plan->>'sourceMappingVersion',p_mapping), 'routeRevision', COALESCE(p_plan->>'sourceRouteRevision',p_revision),
        'operation', jsonb_build_object(
          'moduleId', v_effect#>'{operation,moduleId}',
          'entrypointKey', v_effect#>'{operation,entrypointKey}',
          'schemaVersion', v_effect#>'{operation,schemaVersion}'
        ),
        'occurrence', jsonb_build_object(
          'occurrenceId', v_occurrence_id,
          'record', jsonb_build_object(
            'entityKind', v_item#>'{source,entityKind}', 'issuerId', v_item#>'{source,issuerId}',
            'sourceNamespace', v_item#>'{source,sourceNamespace}',
            'sourceRecordId', v_item#>'{source,sourceRecordId}',
            'route', jsonb_build_object('integrationRouteId', COALESCE(p_plan->'sourceRouteId',to_jsonb(p_route)), 'tenantId', p_tenant)
          )
        )
      );
      IF v_effect ? 'originalTarget' THEN
        IF v_effect#>>'{originalTarget,tenantId}' IS DISTINCT FROM p_tenant::text
          OR v_effect#>>'{originalTarget,moduleId}' IS DISTINCT FROM v_effect#>>'{operation,moduleId}' THEN
          RAISE EXCEPTION 'invalid fixture target scope' USING ERRCODE = '22023';
        END IF;
        v_ref := v_ref || jsonb_build_object('originalTarget', jsonb_build_object(
          'tenantId', p_tenant, 'moduleId', v_effect#>'{originalTarget,moduleId}',
          'resourceType', v_effect#>'{originalTarget,resourceType}',
          'resourceId', v_effect#>'{originalTarget,resourceId}'
        ));
      END IF;
      v_effects := array_append(v_effects, jsonb_build_object(
        'effectKey', v_effect->'effectKey', 'itemId', v_item_id, 'ref', v_ref
      ) || CASE WHEN v_effect ? 'dependsOn' THEN jsonb_build_object('dependsOn',v_effect->'dependsOn') ELSE '{}'::jsonb END
        || CASE WHEN v_effect ? 'intent' THEN jsonb_build_object('intent',v_effect->'intent') ELSE '{}'::jsonb END);
    END LOOP;
    v_branches:='{}';
    IF v_item ? 'unsupportedBranches' THEN
      IF jsonb_typeof(v_item->'unsupportedBranches') IS DISTINCT FROM 'array' OR jsonb_array_length(v_item->'unsupportedBranches')>8 THEN
        RAISE EXCEPTION 'invalid unsupported branches' USING ERRCODE='22023'; END IF;
      FOR v_branch IN SELECT value FROM jsonb_array_elements(v_item->'unsupportedBranches') LOOP
        v_branches:=array_append(v_branches,jsonb_build_object('branchId',gen_random_uuid(),'branchKey',v_branch->'branchKey','kind',v_branch->'kind'));
      END LOOP;
    END IF;
    v_items := array_append(v_items, jsonb_build_object(
      'itemId', v_item_id, 'itemKey', v_item->'itemKey', 'effects', to_jsonb(v_effects)
    ) || CASE WHEN cardinality(v_branches)>0 THEN jsonb_build_object('unsupportedBranches',to_jsonb(v_branches)) ELSE '{}'::jsonb END);
  END LOOP;
  RETURN jsonb_build_object('items', to_jsonb(v_items),'sourceRouteId',COALESCE(p_plan->'sourceRouteId',to_jsonb(p_route)),'sourceRouteRevision',COALESCE(p_plan->>'sourceRouteRevision',p_revision),'sourceMappingVersion',COALESCE(p_plan->>'sourceMappingVersion',p_mapping)) || CASE WHEN p_plan ? 'selector' THEN jsonb_build_object('selector',p_plan->'selector') ELSE '{}'::jsonb END || CASE WHEN p_plan ? 'pricingSourceSystem' THEN jsonb_build_object('pricingSourceSystem',p_plan->'pricingSourceSystem') ELSE '{}'::jsonb END || CASE WHEN p_plan ? 'inventoryBackendId' THEN jsonb_build_object('inventoryBackendId',p_plan->'inventoryBackendId') ELSE '{}'::jsonb END;
END;
$$;
--> statement-breakpoint
-- Staff read a refused part as a job that ended with nothing accepted, not as one that is blocked. The
-- rest of the routine is unchanged, and it keeps its grants.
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
      'routeKey', v_job.route_key,
      'status', CASE WHEN v_job.refusal IS NULL THEN 'blocked' ELSE 'completed_none' END, 'version', 1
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
--> statement-breakpoint
-- The caller's request a job belongs to, for the one callback of that request.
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
-- One part as its status shows it, or the refusal it was recorded with. The owner commands stay in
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
-- The ledger claims the callback of a cut request for its handle alone, and only once every part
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
-- A refused part is purged like a job that pins no effect: there is nothing to erase, its tombstone
-- retains no effect, and its refusal stays what the status of its request answers. Its policy, its retention time and
-- the approval of Privacy are asked for as before. The rest of the routine is unchanged, and it keeps its grants.
CREATE OR REPLACE FUNCTION symmy_integration.purge_symmy_job_intents(p_tenant uuid,p_job uuid,p_policy jsonb,p_authority jsonb)
RETURNS TABLE(status text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,symmy_integration,pg_temp SET row_security=on AS $$
DECLARE v_job symmy_integration.import_jobs%ROWTYPE; v_plan jsonb; v_tombstone symmy_integration.job_retention_tombstones%ROWTYPE;
BEGIN
 IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id',true),'')::uuid THEN
  RAISE EXCEPTION 'invalid retention scope' USING ERRCODE='42501'; END IF;
 SELECT j.* INTO v_job FROM symmy_integration.import_jobs j WHERE j.tenant_id=p_tenant AND j.job_id=p_job FOR UPDATE;
 IF NOT FOUND THEN RETURN QUERY SELECT 'BLOCKED'::text; RETURN; END IF;
 SELECT t.* INTO v_tombstone FROM symmy_integration.job_retention_tombstones t WHERE t.tenant_id=p_tenant AND t.job_id=p_job;
 IF FOUND THEN RETURN QUERY SELECT 'ALREADY_PURGED'::text; RETURN; END IF;
 IF (v_job.lifecycle_policy IS NOT NULL AND (v_job.lifecycle_policy->>'policyId' IS DISTINCT FROM p_policy->>'policyId'
  OR v_job.lifecycle_policy->>'revision' IS DISTINCT FROM p_policy->>'revision'))
  OR p_policy->>'routeId' IS DISTINCT FROM v_job.route_id::text
  OR p_policy->'targetLegalEntityId' IS DISTINCT FROM coalesce(to_jsonb(v_job.legal_entity_id),'null'::jsonb)
  OR nullif(p_policy->>'governanceLegalEntityId','') IS NULL
  OR p_policy->>'governanceLegalEntityId' IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id',true),'')
  OR (v_job.legal_entity_id IS NOT NULL AND p_policy->>'governanceLegalEntityId' IS DISTINCT FROM v_job.legal_entity_id::text)
  OR nullif(p_policy->>'policyId','') IS NULL OR nullif(p_policy->>'revision','') IS NULL
  OR jsonb_typeof(p_policy->'retentionMs') IS DISTINCT FROM 'number'
  OR (p_policy->>'retentionMs')::bigint<=0
  OR v_job.admitted_at+make_interval(secs=>(p_policy->>'retentionMs')::double precision/1000)>clock_timestamp()
  OR p_authority->>'status' IS DISTINCT FROM 'CURRENT_APPROVED'
  OR p_authority->>'resourceRef' IS DISTINCT FROM 'integration.symmy.job:'||p_job::text
  OR p_authority->>'contentScopeRef' IS DISTINCT FROM 'integration.symmy.job:'||p_job::text||'#integration.symmy.job-intent'
  OR nullif(p_authority->>'authorityReceiptRef','') IS NULL OR nullif(p_authority->>'authorityRevision','') IS NULL
  -- A part refused for good pins no plan by its own check constraint. Any other job without one is not understood.
  OR (v_job.refusal IS NULL AND jsonb_typeof(v_job.execution_plan->'items') IS DISTINCT FROM 'array')
  -- A job without effect rows is erasable only when its plan pins none: an ERP batch of customers the owner never named.
  OR (NOT EXISTS(SELECT 1 FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job)
   AND EXISTS(SELECT 1 FROM jsonb_array_elements(v_job.execution_plan->'items') i
    WHERE jsonb_array_length(coalesce(i->'effects','[]'::jsonb))>0)) THEN
  RETURN QUERY SELECT 'BLOCKED'::text; RETURN; END IF;
 -- Claimers lock an effect before publishing its lease. Acquire the same row locks before deciding.
 PERFORM 1 FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job ORDER BY e.effect_id FOR UPDATE;
 -- With the effects locked, an expired ERP claim without a request pin cannot have sent. The transition below
 -- invalidates its token/version before releasing the lock. An in-flight or possibly-sent command still blocks.
 IF EXISTS(SELECT 1 FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job
   AND e.state IN ('attempting','indeterminate') AND NOT (e.state IN ('attempting','indeterminate') AND (e.state='indeterminate' OR e.lease_until <= clock_timestamp())
     AND e.owner_request_hash IS NULL AND e.owner_auth_context_ref IS NULL AND e.owner_invocation_id IS NULL AND e.owner_receipt IS NULL
     AND EXISTS(SELECT FROM symmy_integration.membership_source_orders o WHERE o.tenant_id=e.tenant_id AND o.effect_id=e.effect_id))) THEN
  RETURN QUERY SELECT 'BLOCKED'::text; RETURN; END IF;
 IF v_job.refusal IS NULL THEN
  v_plan:=symmy_integration.erase_symmy_plan_payload(v_job.execution_plan);
  IF v_plan IS NULL THEN RETURN QUERY SELECT 'BLOCKED'::text; RETURN; END IF;
 END IF;
 -- A reserved order cannot disappear. A never-dispatched assignment is definitively denied by erasure;
 -- retaining that terminal outcome releases the next order without ever handing the erased one to Commerce.
 UPDATE symmy_integration.job_effects e SET state='settled',
  outcome=jsonb_build_object('effectId',e.effect_id,'owner',e.effect#>>'{ref,operation,moduleId}','status','denied'),
  claim_token=NULL, lease_until=NULL, version=e.version+1
 FROM symmy_integration.membership_source_orders o
 WHERE e.tenant_id=p_tenant AND e.job_id=p_job AND (e.state IN ('planned','blocked','attempting','indeterminate'))
  AND o.tenant_id=e.tenant_id AND o.effect_id=e.effect_id;
 UPDATE symmy_integration.job_effects e SET effect=symmy_integration.erase_symmy_effect_payload(e.effect), resolved_effect=symmy_integration.erase_symmy_effect_payload(e.resolved_effect), effect_key='erased.'||e.effect_id::text WHERE e.tenant_id=p_tenant AND e.job_id=p_job;
 UPDATE symmy_integration.import_jobs j SET execution_plan=v_plan, fixture_id='ERASED', route_code=NULL,
  lifecycle_policy=coalesce(j.lifecycle_policy,jsonb_build_object('policyId',p_policy->>'policyId','revision',p_policy->>'revision')) WHERE j.tenant_id=p_tenant AND j.job_id=p_job;
 INSERT INTO symmy_integration.job_retention_tombstones(tenant_id,job_id,policy_id,policy_revision,authority_receipt_ref,authority_revision,retained_effect_ids)
 SELECT p_tenant,p_job,p_policy->>'policyId',p_policy->>'revision',p_authority->>'authorityReceiptRef',p_authority->>'authorityRevision',
  coalesce(jsonb_agg(e.effect_id ORDER BY e.effect_id),'[]'::jsonb) FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job;
 RETURN QUERY SELECT 'PURGED'::text;
END; $$;
--> statement-breakpoint
-- Live transactions take these tables in both orders: an admission inserts import_jobs and then job_effects, and a pin of
-- a membership writes job_effects and then reads import_jobs. No order of plain LOCK statements is safe for both, so no
-- attempt waits longer than 200 ms: one that is not granted every table releases those it got, lets live work pass and
-- tries again. PostgreSQL looks for a deadlock after a second by default, so live work is never what is cancelled. After 20
-- seconds the migration gives up and rolls back.
-- ACCESS EXCLUSIVE on import_jobs and sync_admissions for the columns and constraints; SHARE ROW EXCLUSIVE on job_effects
-- for the index and the trigger: its reads go on.
DO $migration$
DECLARE v_give_up timestamptz := clock_timestamp() + interval '20 seconds';
BEGIN
  PERFORM set_config('lock_timeout', '200ms', true);
  LOOP
    BEGIN
      LOCK TABLE symmy_integration.import_jobs IN ACCESS EXCLUSIVE MODE;
      LOCK TABLE symmy_integration.job_effects IN SHARE ROW EXCLUSIVE MODE;
      LOCK TABLE symmy_integration.sync_admissions IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() > v_give_up THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.1 + random() * 0.2);
  END LOOP;
END;
$migration$;
--> statement-breakpoint
-- The columns are nullable and have no default: no row is rewritten, and a job admitted before keeps null in all of them.
-- One statement, so its checks share one scan of the job rows, whose plans are stored out of line and are not read. Null
-- keys are distinct, so jobs that are no part never meet each other. The database itself keeps a refusal to a status and a
-- code: no other key, and no text a person wrote.
ALTER TABLE "symmy_integration"."import_jobs"
  ADD COLUMN "request_digest" text,
  ADD COLUMN "request_part" integer,
  ADD COLUMN "request_parts" integer,
  ADD COLUMN "refusal" jsonb,
  ADD COLUMN "refused_items" integer,
  ADD COLUMN "request_body_digest" text,
  ADD CONSTRAINT "symmy_import_jobs_request_part_uq" UNIQUE("tenant_id","route_id","route_key","request_digest","request_parts","request_part"),
  ADD CONSTRAINT "symmy_import_jobs_request_part_ck" CHECK (("request_digest" is null and "request_part" is null and "request_parts" is null)
        or ("request_digest" is not null and "request_part" is not null and "request_parts" is not null
          and "request_digest" ~ '^[0-9a-f]{64}$' and "request_parts" >= 2
          and "request_part" between 0 and "request_parts" - 1)),
  ADD CONSTRAINT "symmy_import_jobs_refusal_ck" CHECK (("refusal" is null and "refused_items" is null)
        or ("refusal" is not null and "refused_items" is not null and "refused_items" >= 1
          and "request_part" is not null and "execution_plan" is null
          and jsonb_typeof("refusal") = 'object'
          and "refusal" - array['reason', 'status'] = '{}'::jsonb
          and coalesce("refusal"->>'status', '') in ('conflict', 'denied', 'invalid')
          and coalesce("refusal"->>'reason', case when "refusal"->>'status' = 'denied' then '' else 'none' end)
            ~ '^[A-Za-z_]{1,64}$')),
  ADD CONSTRAINT "symmy_import_jobs_request_body_ck" CHECK ("request_body_digest" is null
        or ("request_digest" is not null and "request_body_digest" ~ '^[0-9a-f]{64}$'));
--> statement-breakpoint
-- The same facts for a synchronous admission, in one scan as well.
ALTER TABLE "symmy_integration"."sync_admissions"
  ADD COLUMN "request_body_digest" text,
  ADD COLUMN "request_digest" text,
  ADD COLUMN "request_part" integer,
  ADD COLUMN "request_parts" integer,
  ADD CONSTRAINT "symmy_sync_admissions_request_part_uq" UNIQUE("tenant_id","route_id","request_digest","request_parts","request_part"),
  ADD CONSTRAINT "symmy_sync_admissions_request_part_ck" CHECK (("request_digest" is null and "request_part" is null and "request_parts" is null
          and "request_body_digest" is null)
        or ("request_digest" is not null and "request_part" is not null and "request_parts" is not null
          and "request_body_digest" is not null
          and "request_digest" ~ '^[0-9a-f]{64}$' and "request_body_digest" ~ '^[0-9a-f]{64}$'
          and "request_parts" >= 2 and "request_part" between 0 and "request_parts" - 1));
--> statement-breakpoint
-- Holds for every effect row from here on what a claim used to look up in the whole plan (require_symmy_effect_pins).
CREATE TRIGGER symmy_job_effects_pinned AFTER INSERT ON symmy_integration.job_effects
REFERENCING NEW TABLE AS planned FOR EACH STATEMENT EXECUTE FUNCTION symmy_integration.require_symmy_effect_pins();
--> statement-breakpoint
-- An open part is found from its unsettled effects alone, however many settled ones a request has. One scan of the effect
-- rows. The migration is one transaction, which rules out CONCURRENTLY.
CREATE INDEX "symmy_job_effects_unsettled_ix" ON "symmy_integration"."job_effects" ("tenant_id","job_id") WHERE "state" <> 'settled';
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;
