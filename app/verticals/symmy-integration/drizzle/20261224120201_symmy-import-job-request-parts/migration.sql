-- A request of any size is cut into several import jobs, and each job row names the request it is one part of. A part
-- the owner refused while it admitted others is a row too: it pins no plan and holds the refusal of its request items.
-- Fail rather than queue behind live work: a lock not granted in 5 seconds, or a statement that outlasts 30, rolls the
-- whole migration back.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
-- No plan is refused by its size any more: the bounds of 500 items and 32 effects per item go. The lists are gathered
-- in arrays, so pinning costs time in proportion to the plan instead of copying the whole list for every element.
-- Locks no table. It comes first, so the table below is locked for as short a time as possible.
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
-- ACCESS EXCLUSIVE on import_jobs from here to the commit. The columns are nullable and have no default, so adding
-- them changes the catalog only: no row is read or rewritten, and a job admitted before keeps null in all of them.
ALTER TABLE "symmy_integration"."import_jobs" ADD COLUMN "request_digest" text;--> statement-breakpoint
ALTER TABLE "symmy_integration"."import_jobs" ADD COLUMN "request_part" integer;--> statement-breakpoint
ALTER TABLE "symmy_integration"."import_jobs" ADD COLUMN "request_parts" integer;--> statement-breakpoint
ALTER TABLE "symmy_integration"."import_jobs" ADD COLUMN "refusal" jsonb;--> statement-breakpoint
ALTER TABLE "symmy_integration"."import_jobs" ADD COLUMN "refused_items" integer;--> statement-breakpoint
-- ACCESS EXCLUSIVE as above, and SHARE on the table while the index is built: one scan of the job rows, whose plans
-- are stored out of line and are not read. Null keys are distinct, so jobs that are no part never meet each other.
ALTER TABLE "symmy_integration"."import_jobs" ADD CONSTRAINT "symmy_import_jobs_request_part_uq" UNIQUE("tenant_id","route_id","route_key","request_digest","request_parts","request_part");--> statement-breakpoint
-- ACCESS EXCLUSIVE as above: one more scan, and every existing row passes on its three nulls.
ALTER TABLE "symmy_integration"."import_jobs" ADD CONSTRAINT "symmy_import_jobs_request_part_ck" CHECK (("request_digest" is null and "request_part" is null and "request_parts" is null)
        or ("request_digest" is not null and "request_part" is not null and "request_parts" is not null
          and "request_digest" ~ '^[0-9a-f]{64}$' and "request_parts" >= 2
          and "request_part" between 0 and "request_parts" - 1));
--> statement-breakpoint
-- ACCESS EXCLUSIVE as above: one more scan, and every existing row passes on its two nulls. The database itself keeps
-- a refusal to a status and a code: no other key, and no text a person wrote.
ALTER TABLE "symmy_integration"."import_jobs" ADD CONSTRAINT "symmy_import_jobs_refusal_ck" CHECK (("refusal" is null and "refused_items" is null)
        or ("refusal" is not null and "refused_items" is not null and "refused_items" >= 1
          and "request_part" is not null and "execution_plan" is null
          and jsonb_typeof("refusal") = 'object'
          and "refusal" - array['reason', 'status'] = '{}'::jsonb
          and coalesce("refusal"->>'status', '') in ('conflict', 'denied', 'invalid')
          and coalesce("refusal"->>'reason', case when "refusal"->>'status' = 'denied' then '' else 'none' end)
            ~ '^[A-Za-z_]{1,64}$'));
--> statement-breakpoint
-- Locks no table. Staff read a refused part as a job that ended with nothing accepted, not as one that is blocked. The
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
SET LOCAL statement_timeout TO DEFAULT;
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
