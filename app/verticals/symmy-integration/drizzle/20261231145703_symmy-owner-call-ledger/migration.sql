-- One round trip per phase of a bounded owner call. Lock effects in UUID order, never in payload order.
-- No table changes. The worker commits claims, pins and answers in three separate scoped transactions.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE FUNCTION symmy_integration.claim_symmy_owner_call(
  p_tenant uuid, p_job uuid, p_effects uuid[], p_token uuid, p_protocol integer
) RETURNS TABLE(effect_id uuid, mode text, active boolean, saved jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_active boolean; v_count integer;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid OR p_token IS NULL THEN
    RAISE EXCEPTION 'invalid execution scope' USING ERRCODE = '42501';
  END IF;
  IF p_protocol IS DISTINCT FROM 2 OR coalesce(cardinality(p_effects), 0) NOT BETWEEN 1 AND 16 THEN
    RAISE EXCEPTION 'invalid owner call claim' USING ERRCODE = '22023';
  END IF;
  -- Ordered memberships must always take the lineage-aware single claim. Purged, foreign, repeated and missing
  -- effects likewise leave the entire claim untouched. No job-wide locks, and only one shared route fence.
  PERFORM e.effect_id FROM symmy_integration.job_effects e
    JOIN symmy_integration.import_jobs j USING (tenant_id, job_id)
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = ANY(p_effects)
      AND j.execution_plan IS NOT NULL AND NOT EXISTS (SELECT FROM symmy_integration.membership_source_orders o
        WHERE o.tenant_id = p_tenant AND o.effect_id = e.effect_id)
    ORDER BY e.effect_id FOR UPDATE OF e;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> cardinality(p_effects) THEN
    RAISE EXCEPTION 'invalid owner call members' USING ERRCODE = '22023';
  END IF;
  v_active := symmy_integration.symmy_original_route_active(p_tenant, p_job);
  RETURN QUERY WITH candidates AS MATERIALIZED (
    SELECT e.effect_id, e.state, CASE
      WHEN e.state = 'settled' THEN 'settled'
      WHEN e.state = 'attempting' AND e.lease_until > clock_timestamp() THEN 'busy'
      WHEN e.state NOT IN ('planned','blocked') THEN 'recover'
      WHEN v_active THEN 'execute' ELSE 'blocked' END AS decision
    FROM symmy_integration.job_effects e
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = ANY(p_effects)
  ), changed AS (
    UPDATE symmy_integration.job_effects e SET version = e.version + 1,
      state = CASE WHEN c.decision = 'blocked' THEN 'blocked' ELSE 'attempting' END,
      outcome = CASE WHEN c.decision = 'blocked' THEN jsonb_build_object(
        'effectId', e.effect_id, 'owner', e.effect#>>'{ref,operation,moduleId}', 'status', 'denied') END,
      claim_token = CASE WHEN c.decision <> 'blocked' THEN p_token END,
      lease_until = CASE WHEN c.decision <> 'blocked' THEN clock_timestamp() + interval '2 minutes' END
    FROM candidates c WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = c.effect_id
      AND (c.decision IN ('execute','recover') OR (c.decision = 'blocked' AND c.state <> 'blocked'))
    RETURNING e.*
  ) SELECT c.effect_id, c.decision, v_active, CASE WHEN e.state = 'attempting' THEN jsonb_build_object(
      'effect', e.effect, 'outcome', e.outcome, 'state', e.state, 'version', e.version,
      'ownerInvocationId', e.owner_invocation_id, 'ownerExecutorPrincipalId', e.owner_executor_principal_id,
      'ownerRequestHash', e.owner_request_hash, 'ownerAuthContextRef', e.owner_auth_context_ref,
      'ownerCall', e.owner_call, 'ownerReceipt', e.owner_receipt, 'resolvedEffect', e.resolved_effect) END
    FROM candidates c LEFT JOIN changed e ON e.effect_id = c.effect_id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.claim_symmy_owner_call(uuid,uuid,uuid[],uuid,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.claim_symmy_owner_call(uuid,uuid,uuid[],uuid,integer) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION symmy_integration.pin_symmy_owner_call(
  p_tenant uuid, p_job uuid, p_token uuid, p_identity jsonb, p_pins jsonb
) RETURNS TABLE(applied boolean) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_count integer; v_call jsonb := p_identity->'ownerCall'; v_ids jsonb := v_call->'effectIds';
  v_executor uuid := (p_identity->>'executorPrincipalId')::uuid;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF v_executor IS NULL OR NOT coalesce(p_identity->>'requestHash' ~ '^[a-f0-9]{64}$', false)
    OR coalesce(char_length(p_identity->>'authContextRef'), 0) NOT BETWEEN 1 AND 500
    OR v_call - ARRAY['effectIds','idempotencyKey'] IS DISTINCT FROM '{}'::jsonb
    OR NOT coalesce(v_call->>'idempotencyKey' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$', false)
    OR jsonb_typeof(v_ids) IS DISTINCT FROM 'array' OR jsonb_array_length(v_ids) NOT BETWEEN 1 AND 16
    OR jsonb_typeof(p_pins) IS DISTINCT FROM 'array' OR jsonb_array_length(p_pins) NOT BETWEEN 1 AND 16 THEN
    RAISE EXCEPTION 'invalid owner call request' USING ERRCODE = '22023';
  END IF;
  -- Validate the entire ordered call once, not once per pin. A resend can hold only a subset, but cannot
  -- install a new pin for a subset. Counting distinct rows also rules out duplicate members.
  IF NOT (SELECT count(DISTINCT e.effect_id) = jsonb_array_length(v_ids)
      AND count(DISTINCT e.effect#>'{ref,operation}') = 1
    FROM jsonb_array_elements_text(v_ids) id(value)
    JOIN symmy_integration.job_effects e ON e.effect_id = id.value::uuid AND e.effect_id::text = id.value
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job) THEN
    RAISE EXCEPTION 'invalid owner call members' USING ERRCODE = '22023';
  END IF;
  PERFORM e.effect_id FROM symmy_integration.job_effects e
    JOIN jsonb_to_recordset(p_pins) p("effectId" uuid, version integer) ON e.effect_id = p."effectId"
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.state = 'attempting'
      AND e.claim_token = p_token AND e.version = p.version AND v_ids ? e.effect_id::text
      AND (e.owner_executor_principal_id IS NULL OR e.owner_executor_principal_id = v_executor)
      AND ((e.owner_request_hash IS NULL AND e.owner_auth_context_ref IS NULL AND e.owner_call IS NULL
          AND v_ids = (SELECT jsonb_agg(pin->'effectId' ORDER BY n) FROM jsonb_array_elements(p_pins) WITH ORDINALITY t(pin,n)))
        OR (e.owner_request_hash = p_identity->>'requestHash' AND e.owner_auth_context_ref = p_identity->>'authContextRef'
          AND e.owner_call = v_call))
    ORDER BY e.effect_id FOR UPDATE OF e;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> jsonb_array_length(p_pins) THEN
    RAISE EXCEPTION 'owner call pin refused' USING ERRCODE = '22023';
  END IF;
  -- Only changed dependent commands need their domain-specific transition check. Keep its canonical validator.
  SELECT count(*) INTO v_count FROM jsonb_to_recordset(p_pins) p("effectId" uuid, version integer, resolved jsonb)
    WHERE CASE WHEN p.resolved IS NULL THEN false ELSE (SELECT r.applied FROM symmy_integration.record_symmy_resolved_effect(
      p_tenant, p_job, p."effectId", p_token, p.version, p.resolved) r) IS NOT TRUE END;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'owner call resolution refused' USING ERRCODE = '22023';
  END IF;
  UPDATE symmy_integration.job_effects e SET owner_executor_principal_id = v_executor,
    owner_request_hash = p_identity->>'requestHash', owner_auth_context_ref = p_identity->>'authContextRef', owner_call = v_call
    FROM jsonb_to_recordset(p_pins) p("effectId" uuid, version integer)
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = p."effectId" AND e.state = 'attempting'
      AND e.claim_token = p_token AND e.version = p.version AND e.lease_until > clock_timestamp();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> jsonb_array_length(p_pins) THEN
    RAISE EXCEPTION 'owner call claim lost' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.pin_symmy_owner_call(uuid,uuid,uuid,jsonb,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.pin_symmy_owner_call(uuid,uuid,uuid,jsonb,jsonb) TO ontos_runtime;
--> statement-breakpoint
-- The same finite outcome vocabulary and identity checks govern both settlement paths.
CREATE FUNCTION symmy_integration.checked_symmy_outcome(p_effect uuid, p_owner text, p_outcome jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER
SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
DECLARE v_status text;
BEGIN
  v_status := p_outcome->>'status';
  IF v_status IS NULL OR v_status NOT IN (
    'accepted_change', 'accepted_no_change', 'duplicate', 'stale', 'unresolved', 'ambiguous', 'denied', 'conflict', 'invalid', 'unsupported', 'unavailable'
  ) OR p_outcome->>'owner' IS DISTINCT FROM p_owner
    OR (p_outcome ? 'effectId' AND p_outcome->>'effectId' IS DISTINCT FROM p_effect::text)
    OR (v_status IN ('accepted_change', 'accepted_no_change', 'duplicate') AND NOT p_outcome ? 'effectId')
    OR (v_status = 'duplicate' AND (p_outcome->>'originalStatus' IS NULL
      OR p_outcome->>'originalStatus' NOT IN ('accepted_change', 'accepted_no_change')))
    OR (v_status = 'unsupported' AND (p_outcome->>'reason' IS NULL
      OR p_outcome->>'reason' NOT IN ('missing_context', 'unsupported_meaning', 'owner_not_activated')))
    OR (p_outcome ? 'originalStatus' AND v_status <> 'duplicate')
    OR (p_outcome ? 'reason' AND v_status <> 'unsupported')
    OR (v_status = 'unsupported' AND p_outcome ? 'effectId')
    OR (p_outcome ? 'reasonCode' AND (v_status <> 'denied' OR p_outcome->>'reasonCode' IS NULL
      OR p_outcome->>'reasonCode' NOT IN (
        'party_evidence_insufficient',
        'party_official_identifier_invalid',
        'party_contact_point_invalid',
        'counterparty_evidence_insufficient',
        'counterparty_scope_mismatch',
        'organization_business_review_required',
        'client_source_privacy_denied',
        'client_source_party_no_longer_eligible',
        'action_policy_denied',
        'action_permission_denied',
        'tax_buyer_vat_import_access_denied',
        'vat_source_not_authoritative',
        'vat_declaration_rejected',
        'customer_context_denied',
        'party_command_denied'
      )))
    OR EXISTS(SELECT 1 FROM jsonb_object_keys(p_outcome) k WHERE k NOT IN (
      'owner', 'status', 'effectId', 'originalStatus', 'reason', 'reasonCode'
    )) THEN
    RAISE EXCEPTION 'invalid effect outcome' USING ERRCODE = '22023';
  END IF;
  RETURN p_outcome;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.checked_symmy_outcome(uuid,text,jsonb) FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.settle_symmy_job_effect(
  p_tenant uuid, p_job uuid, p_effect uuid, p_token uuid, p_version integer, p_outcome jsonb
) RETURNS TABLE(applied boolean) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_effect symmy_integration.job_effects%ROWTYPE;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_effect FROM symmy_integration.job_effects e
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = p_effect FOR UPDATE;
  IF NOT FOUND OR v_effect.state <> 'attempting' OR v_effect.claim_token IS DISTINCT FROM p_token
    OR v_effect.version <> p_version OR v_effect.lease_until <= clock_timestamp() THEN
    RETURN QUERY SELECT false; RETURN;
  END IF;
  UPDATE symmy_integration.job_effects e SET state = 'settled', outcome = symmy_integration.checked_symmy_outcome(
      p_effect, v_effect.effect#>>'{ref,operation,moduleId}', p_outcome),
    claim_token = NULL, lease_until = NULL, version = e.version + 1
    WHERE e.tenant_id = p_tenant AND e.effect_id = p_effect;
  RETURN QUERY SELECT true;
END;
$$;
--> statement-breakpoint
-- A committed answer either settles a held effect or explicitly releases it from its call. Losing any claim
-- aborts the whole write, including the validated receipts. No reply is applied to a different pinned request.
CREATE FUNCTION symmy_integration.answer_symmy_owner_call(
  p_tenant uuid, p_job uuid, p_token uuid, p_proof jsonb, p_answers jsonb
) RETURNS TABLE(applied boolean) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_count integer;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_answers) IS DISTINCT FROM 'array' OR jsonb_array_length(p_answers) NOT BETWEEN 1 AND 16 THEN
    RAISE EXCEPTION 'invalid owner call answers' USING ERRCODE = '22023';
  END IF;
  PERFORM e.effect_id FROM symmy_integration.job_effects e
    JOIN jsonb_to_recordset(p_answers) a("effectId" uuid, version integer, "invocationId" uuid, receipt jsonb,
      outcome jsonb, "release" boolean) ON e.effect_id = a."effectId"
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.state = 'attempting'
      AND e.claim_token = p_token AND e.version = a.version
      AND e.owner_call->>'idempotencyKey' = p_proof->>'idempotencyKey'
      AND e.owner_executor_principal_id = (p_proof->>'originalPrincipalId')::uuid
      AND e.owner_auth_context_ref = p_proof->>'authContextRef' AND e.owner_request_hash = p_proof->>'requestHash'
      AND (a."invocationId" IS NULL OR e.owner_invocation_id IS NULL OR e.owner_invocation_id = a."invocationId")
      AND ((a."release" AND a.outcome IS NULL AND a.receipt IS NULL AND a."invocationId" IS NULL AND e.owner_receipt IS NULL)
        OR (NOT a."release" AND a.outcome IS NOT NULL))
    ORDER BY e.effect_id FOR UPDATE OF e;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> jsonb_array_length(p_answers) THEN
    RAISE EXCEPTION 'owner call answer refused' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_count FROM jsonb_to_recordset(p_answers) a("effectId" uuid, version integer, receipt jsonb)
    WHERE CASE WHEN a.receipt IS NULL THEN false ELSE (SELECT r.applied FROM symmy_integration.record_symmy_owner_receipt(
      p_tenant, p_job, a."effectId", p_token, a.version, a.receipt) r) IS NOT TRUE END;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'owner receipt refused' USING ERRCODE = '22023';
  END IF;
  UPDATE symmy_integration.job_effects e SET claim_token = NULL, lease_until = NULL, version = e.version + 1,
    state = CASE WHEN a."release" THEN 'indeterminate' ELSE 'settled' END,
    outcome = CASE WHEN a."release" THEN jsonb_build_object('effectId', e.effect_id,
        'owner', e.effect#>>'{ref,operation,moduleId}', 'status', 'unavailable')
      ELSE symmy_integration.checked_symmy_outcome(e.effect_id, e.effect#>>'{ref,operation,moduleId}', a.outcome) END,
    owner_invocation_id = CASE WHEN NOT a."release" THEN coalesce(a."invocationId", e.owner_invocation_id) END,
    owner_call = CASE WHEN NOT a."release" THEN e.owner_call END,
    owner_request_hash = CASE WHEN NOT a."release" THEN e.owner_request_hash END,
    owner_auth_context_ref = CASE WHEN NOT a."release" THEN e.owner_auth_context_ref END,
    owner_executor_principal_id = CASE WHEN NOT a."release" THEN e.owner_executor_principal_id END
    FROM jsonb_to_recordset(p_answers) a("effectId" uuid, version integer, "invocationId" uuid, outcome jsonb, "release" boolean)
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = a."effectId" AND e.state = 'attempting'
      AND e.claim_token = p_token AND e.version = a.version AND e.lease_until > clock_timestamp();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> jsonb_array_length(p_answers) THEN
    RAISE EXCEPTION 'owner call claim lost' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.answer_symmy_owner_call(uuid,uuid,uuid,jsonb,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION symmy_integration.answer_symmy_owner_call(uuid,uuid,uuid,jsonb,jsonb) TO ontos_runtime;
