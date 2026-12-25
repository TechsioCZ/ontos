-- Effects of one job that call the same owner Action are sent to its bulk form, up to sixteen in one call. Every effect of
-- the call is pinned to it before it is sent: the key of the call and the effects it carries, in the order of its items.
-- An effect sent alone keeps none and is recovered under its own id, as every effect pinned before this migration is.
--
-- LOCKS. The routines come first and lock no table; the one new column holds no value, so its table lock is short.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- The request of a bulk call is pinned with the call, once, as the request of a single call is.
CREATE OR REPLACE FUNCTION symmy_integration.record_symmy_owner_request(p_tenant uuid, p_job uuid, p_effect uuid, p_token uuid, p_version integer, p_identity jsonb)
 RETURNS TABLE(applied boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'symmy_integration', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE v_count integer; v_call jsonb := nullif(p_identity->'ownerCall','null'::jsonb);
BEGIN
 IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id',true),'')::uuid THEN
   RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE='42501'; END IF;
 IF jsonb_typeof(p_identity) IS DISTINCT FROM 'object' OR p_identity->>'requestHash' !~ '^[a-f0-9]{64}$'
   OR char_length(p_identity->>'authContextRef') NOT BETWEEN 1 AND 500 THEN
   RAISE EXCEPTION 'invalid original request identity' USING ERRCODE='22023'; END IF;
 IF v_call IS NOT NULL AND (jsonb_typeof(v_call) IS DISTINCT FROM 'object' OR v_call-ARRAY['effectIds','idempotencyKey'] IS DISTINCT FROM '{}'::jsonb
   OR NOT coalesce(v_call->>'idempotencyKey' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$',false)
   OR jsonb_typeof(v_call->'effectIds') IS DISTINCT FROM 'array') THEN
   RAISE EXCEPTION 'invalid bulk owner call' USING ERRCODE='22023'; END IF;
 -- The call names this effect, and each of its effects once; every one is an effect of this job for the same owner Action.
 IF v_call IS NOT NULL AND NOT (jsonb_array_length(v_call->'effectIds') BETWEEN 1 AND 16 AND (v_call->'effectIds') ? p_effect::text
   AND jsonb_array_length(v_call->'effectIds')=(SELECT count(*) FROM symmy_integration.job_effects own
     JOIN symmy_integration.job_effects member ON member.tenant_id=own.tenant_id AND member.job_id=own.job_id
       AND member.effect#>'{ref,operation}'=own.effect#>'{ref,operation}'
     WHERE own.tenant_id=p_tenant AND own.job_id=p_job AND own.effect_id=p_effect
       AND (v_call->'effectIds') ? member.effect_id::text)) THEN
   RAISE EXCEPTION 'a bulk owner call names effects it does not carry' USING ERRCODE='22023'; END IF;
 UPDATE symmy_integration.job_effects e SET owner_request_hash=p_identity->>'requestHash',owner_auth_context_ref=p_identity->>'authContextRef',
   owner_call=v_call
 WHERE e.tenant_id=p_tenant AND e.job_id=p_job AND e.effect_id=p_effect AND e.state='attempting'
   AND e.claim_token=p_token AND e.version=p_version AND e.lease_until>clock_timestamp() AND e.owner_executor_principal_id IS NOT NULL
   AND ((e.owner_request_hash IS NULL AND e.owner_auth_context_ref IS NULL) OR
     (e.owner_request_hash=p_identity->>'requestHash' AND e.owner_auth_context_ref=p_identity->>'authContextRef'
       AND e.owner_call IS NOT DISTINCT FROM v_call));
 GET DIAGNOSTICS v_count=ROW_COUNT;
 RETURN QUERY SELECT v_count=1;
END; $function$;
--> statement-breakpoint
-- The owner answered this effect of a committed bulk call as rolled back, or Core holds no saved reply for the call: the
-- effect leaves the call and is sent again in another one. Its resolved command stays. A recorded receipt never leaves.
CREATE FUNCTION symmy_integration.release_symmy_owner_call(p_tenant uuid, p_job uuid, p_effect uuid, p_token uuid, p_version integer)
 RETURNS TABLE(applied boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'symmy_integration', 'pg_temp'
 SET row_security TO 'on'
AS $function$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  UPDATE symmy_integration.job_effects e SET state = 'indeterminate', claim_token = NULL, lease_until = NULL,
    outcome = jsonb_build_object('effectId', p_effect, 'owner', e.effect#>>'{ref,operation,moduleId}', 'status', 'unavailable'),
    owner_call = NULL, owner_request_hash = NULL, owner_auth_context_ref = NULL, owner_invocation_id = NULL,
    owner_executor_principal_id = NULL, version = e.version + 1
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = p_effect
      AND e.state = 'attempting' AND e.claim_token = p_token AND e.version = p_version
      AND e.lease_until > clock_timestamp() AND e.owner_call IS NOT NULL AND e.owner_receipt IS NULL;
  RETURN QUERY SELECT FOUND;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.release_symmy_owner_call(uuid,uuid,uuid,uuid,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.release_symmy_owner_call(uuid,uuid,uuid,uuid,integer) TO ontos_runtime;
--> statement-breakpoint
-- The three reads of an effect's state name its call beside its request. They are unchanged otherwise.
CREATE OR REPLACE FUNCTION symmy_integration.read_symmy_job_execution(p_tenant uuid, p_job uuid)
 RETURNS TABLE(job jsonb, state text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'symmy_integration', 'pg_temp'
 SET row_security TO 'on'
AS $function$
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  -- Purge replaces the plan and the effect keys together. Read both sides from one statement snapshot.
  RETURN QUERY
  SELECT CASE WHEN j.execution_plan IS NOT NULL THEN jsonb_build_object(
      'jobId', j.job_id, 'legalEntityId', j.legal_entity_id, 'lifecyclePolicy', j.lifecycle_policy,
      'mappingVersion', j.mapping_version, 'originalPrincipalId', j.principal_id,
      'plan', symmy_integration.restore_symmy_job_plan(p_tenant, p_job, j.execution_plan),
      'routeId', j.route_id, 'routeKey', j.route_key, 'routeRevision', j.route_revision,
      'effects', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'effect', e.effect, 'outcome', e.outcome, 'ownerInvocationId', e.owner_invocation_id,
        'ownerExecutorPrincipalId', e.owner_executor_principal_id, 'ownerRequestHash', e.owner_request_hash,
        'ownerAuthContextRef', e.owner_auth_context_ref, 'ownerCall', e.owner_call, 'ownerReceipt', e.owner_receipt, 'resolvedEffect', e.resolved_effect,
        'state', CASE WHEN e.state = 'attempting' AND e.lease_until <= clock_timestamp() THEN 'indeterminate' ELSE e.state END,
        'version', e.version
      ) ORDER BY e.item_id, e.effect_key) FROM symmy_integration.job_effects e
        WHERE e.tenant_id = j.tenant_id AND e.job_id = j.job_id), '[]'::jsonb)
    ) END,
    CASE WHEN j.execution_plan IS NULL THEN 'UNAVAILABLE'::text ELSE 'FOUND'::text END
  FROM symmy_integration.import_jobs j WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text; END IF;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.read_symmy_job_effect_state(p_tenant uuid, p_job uuid, p_effect uuid)
 RETURNS TABLE(effect_state jsonb, state text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'symmy_integration', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE v_job symmy_integration.import_jobs%ROWTYPE; v_effect symmy_integration.job_effects%ROWTYPE;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_job FROM symmy_integration.import_jobs j WHERE j.tenant_id = p_tenant AND j.job_id = p_job;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text; RETURN; END IF;
  IF v_job.execution_plan IS NULL THEN RETURN QUERY SELECT NULL::jsonb, 'UNAVAILABLE'::text; RETURN; END IF;
  SELECT * INTO v_effect FROM symmy_integration.job_effects e
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = p_effect;
  IF NOT FOUND THEN RETURN QUERY SELECT NULL::jsonb, 'MISSING'::text; RETURN; END IF;
  RETURN QUERY SELECT jsonb_build_object(
    'effect', v_effect.effect, 'outcome', v_effect.outcome,
    'ownerInvocationId', v_effect.owner_invocation_id,
    'ownerExecutorPrincipalId', v_effect.owner_executor_principal_id,
    'ownerRequestHash', v_effect.owner_request_hash,
    'ownerAuthContextRef', v_effect.owner_auth_context_ref,
    'ownerCall', v_effect.owner_call,
    'ownerReceipt', v_effect.owner_receipt,
    'resolvedEffect', v_effect.resolved_effect,
    'state', CASE WHEN v_effect.state = 'attempting' AND v_effect.lease_until <= clock_timestamp()
      THEN 'indeterminate' ELSE v_effect.state END,
    'version', v_effect.version
  ), 'FOUND'::text;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.read_symmy_job_effect_states(p_tenant uuid, p_job uuid, p_known jsonb DEFAULT '{}'::jsonb)
 RETURNS TABLE(effects jsonb, state text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'symmy_integration', 'pg_temp'
 SET row_security TO 'on'
AS $function$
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
        'ownerCall', e.owner_call,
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
$function$;
--> statement-breakpoint
ALTER TABLE "symmy_integration"."job_effects" ADD COLUMN "owner_call" jsonb;
