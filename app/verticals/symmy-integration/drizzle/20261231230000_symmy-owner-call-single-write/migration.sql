SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- A pin wrote the resolved command of an effect and then its request, and an answer the receipt and then the outcome: two
-- versions of one row in one transaction, of which nobody could see the first. The commands and receipts of a new product
-- are now stored by the write that follows. Locks, claims, leases, proofs and the stored evidence stay as they were.
CREATE OR REPLACE FUNCTION symmy_integration.pin_symmy_owner_call(
  p_tenant uuid, p_job uuid, p_token uuid, p_identity jsonb, p_pins jsonb
) RETURNS TABLE(applied boolean) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_count integer; v_call jsonb := p_identity->'ownerCall'; v_ids jsonb := v_call->'effectIds';
  v_executor uuid := (p_identity->>'executorPrincipalId')::uuid;
  v_effect symmy_integration.job_effects%ROWTYPE; v_pin record; v_resolved jsonb; v_applied boolean;
  v_expected_policy jsonb; v_admitted_policy jsonb;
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
  -- Every changed dependent command passes its transition check before anything is stored. A new product's own commands
  -- are checked here on their first pin, so that the command and the pins are one write. A command stored before, a pin
  -- that is not the first and every other kind keep the canonical validator, which stores what it accepts.
  FOR v_pin IN SELECT p."effectId" AS effect_id, p.version AS effect_version, p.resolved AS command
    FROM jsonb_to_recordset(p_pins) p("effectId" uuid, version integer, resolved jsonb) WHERE p.resolved IS NOT NULL
  LOOP
    v_resolved := v_pin.command;
    SELECT * INTO v_effect FROM symmy_integration.job_effects e
      WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = v_pin.effect_id;
    IF NOT coalesce(v_effect.resolved_effect IS NULL AND v_effect.owner_executor_principal_id IS NULL
      AND v_effect.effect#>>'{intent,_tag}' = 'CatalogProductDependentEffect'
      AND v_effect.effect#>>'{intent,request,_tag}' IN
        ('AssignVariantSku', 'CatalogReadiness', 'DefinePrice', 'ProvisionSourceStockItem')
      AND v_effect.effect#>>'{ref,operation,entrypointKey}' IS DISTINCT FROM 'commerce.catalog.complete-source-products-bulk'
      AND v_resolved#>>'{intent,_tag}' IS DISTINCT FROM 'CatalogReadinessComplete', false) THEN
      SELECT r.applied INTO v_applied FROM symmy_integration.record_symmy_resolved_effect(
        p_tenant, p_job, v_pin.effect_id, p_token, v_pin.effect_version, v_resolved) r;
      IF v_applied IS NOT TRUE THEN
        RAISE EXCEPTION 'owner call resolution refused' USING ERRCODE = '22023';
      END IF;
      CONTINUE;
    END IF;
    IF (v_effect.lease_until > clock_timestamp()) IS NOT TRUE THEN
      RAISE EXCEPTION 'owner call resolution refused' USING ERRCODE = '22023';
    END IF;
    -- canonical
    IF jsonb_typeof(v_resolved) IS DISTINCT FROM 'object'
      OR (v_resolved-'intent'-'ref') IS DISTINCT FROM (v_effect.effect-'intent'-'ref')
      OR ((v_resolved->'ref')-'originalTarget') IS DISTINCT FROM ((v_effect.effect->'ref')-'originalTarget')
      OR (v_effect.effect#>'{ref,originalTarget}' IS NOT NULL AND v_resolved#>'{ref,originalTarget}' IS DISTINCT FROM v_effect.effect#>'{ref,originalTarget}')
      OR (v_resolved#>'{ref,originalTarget}' IS NOT NULL AND
        (v_resolved#>>'{ref,originalTarget,tenantId}' IS DISTINCT FROM p_tenant::text OR v_resolved#>>'{ref,originalTarget,moduleId}' IS DISTINCT FROM v_effect.effect#>>'{ref,operation,moduleId}')) THEN
        RAISE EXCEPTION 'resolved effect changes original identity' USING ERRCODE='22023'; END IF;
    IF jsonb_typeof(v_effect.effect->'intent') IS DISTINCT FROM 'object'
      OR jsonb_typeof(v_effect.effect#>'{intent,_tag}') IS DISTINCT FROM 'string'
      OR jsonb_typeof(v_resolved->'intent') IS DISTINCT FROM 'object'
      OR jsonb_typeof(v_resolved#>'{intent,_tag}') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'invalid dependent command intent' USING ERRCODE='22023'; END IF;
    -- end canonical
    -- canonical
    IF v_effect.effect#>>'{intent,request,_tag}' = 'ProvisionSourceStockItem' THEN
      v_expected_policy := v_resolved#>'{intent,payload,expectedPolicy}';
      v_admitted_policy := (v_effect.effect#>'{intent,request,source}') - 'policyRef' - 'additionalUnits';
      IF v_effect.effect#>'{intent,request,unitRef}' IS NOT NULL THEN
        IF v_effect.effect#>'{intent,request,unitRef}' IS DISTINCT FROM v_admitted_policy->'unitRef'
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(v_effect.effect#>'{intent,request,source,additionalUnits}') AS unit
            WHERE unit->'unitRef' = v_effect.effect#>'{intent,request,unitRef}'
          ) THEN RAISE EXCEPTION 'provisioning resolution changes admitted source' USING ERRCODE='22023'; END IF;
        v_admitted_policy := jsonb_set(v_admitted_policy, '{unitRef}', v_effect.effect#>'{intent,request,unitRef}');
      END IF;
      IF v_resolved#>>'{intent,_tag}' IS DISTINCT FROM 'InventoryProvision'
        OR v_resolved#>'{intent,source}' IS DISTINCT FROM v_effect.effect#>'{intent,request,source}'
        OR v_resolved#>'{intent,payload,itemKey}' IS DISTINCT FROM v_effect.effect#>'{intent,request,itemKey}'
        OR v_resolved#>'{intent,payload,policyRef}' IS DISTINCT FROM v_effect.effect#>'{intent,request,source,policyRef}'
        OR v_resolved#>'{ref,originalTarget}' IS DISTINCT FROM v_effect.effect#>'{intent,request,source,policyRef}'
        OR jsonb_typeof(v_expected_policy) IS DISTINCT FROM 'object'
        OR (v_expected_policy-'locations') IS DISTINCT FROM (v_admitted_policy-'locations')
        OR jsonb_typeof(v_expected_policy->'locations') IS DISTINCT FROM 'array'
        OR jsonb_typeof(v_admitted_policy->'locations') IS DISTINCT FROM 'array'
        OR (SELECT jsonb_agg(location ORDER BY location) FROM jsonb_array_elements(v_expected_policy->'locations') AS location)
          IS DISTINCT FROM
          (SELECT jsonb_agg(location ORDER BY location) FROM jsonb_array_elements(v_admitted_policy->'locations') AS location)
      THEN RAISE EXCEPTION 'provisioning resolution changes admitted source' USING ERRCODE='22023'; END IF;
    END IF;
    -- end canonical
    IF NOT coalesce(false
    -- canonical
        OR (v_effect.effect#>>'{intent,request,_tag}'='AssignVariantSku'
          AND v_resolved#>>'{intent,_tag}'='CatalogAssignVariantSku'
          AND v_resolved#>>'{ref,originalTarget,resourceType}'='commerce.catalog.variant'
          AND v_resolved#>'{intent,payload,target}' = jsonb_build_object('kind','VARIANT','tenantId',p_tenant,
            'variantId',v_resolved#>>'{ref,originalTarget,resourceId}')
          AND v_resolved#>'{intent,payload,expectedRevision}' = '0'::jsonb
          AND (v_resolved#>'{intent,payload}') - 'target' - 'expectedRevision' - 'sourceCorrelation' = v_effect.effect#>'{intent,request,payload}')
    -- end canonical
    -- canonical
        OR (v_effect.effect#>>'{intent,request,_tag}'='ProvisionSourceStockItem' AND v_resolved#>>'{intent,_tag}'='InventoryProvision')
    -- end canonical
    -- canonical
        OR (v_effect.effect#>>'{intent,request,_tag}'='CatalogReadiness' AND (
          (v_effect.effect#>>'{intent,request,step}'='AXES' AND v_resolved#>>'{intent,_tag}'='CatalogReadinessAxes') OR
          (v_effect.effect#>>'{intent,request,step}'='CONFIRM' AND v_resolved#>>'{intent,_tag}'='CatalogReadinessConfirm') OR
          (v_effect.effect#>>'{intent,request,step}'='NAME' AND v_resolved#>>'{intent,_tag}'='CatalogReadinessName') OR
          (v_effect.effect#>>'{intent,request,step}'='ACTIVATE' AND v_resolved#>>'{intent,_tag}'='CatalogUpdateProduct') OR
          (v_effect.effect#>>'{intent,request,step}'='UNIT' AND v_resolved#>>'{intent,_tag}'='CatalogReadinessUnit') OR
          (v_effect.effect#>>'{intent,request,step}'='UNTYPED' AND v_resolved#>>'{intent,_tag}'='CatalogReadinessUntyped')))
        OR (v_effect.effect#>>'{intent,request,_tag}'='DefinePrice' AND v_resolved#>>'{intent,_tag}'='PriceDefine')
    -- end canonical
    , false) THEN
      RAISE EXCEPTION 'unsupported dependent command resolution' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  UPDATE symmy_integration.job_effects e SET owner_executor_principal_id = v_executor,
    owner_request_hash = p_identity->>'requestHash', owner_auth_context_ref = p_identity->>'authContextRef', owner_call = v_call,
    resolved_effect = coalesce(e.resolved_effect, p.resolved)
    FROM jsonb_to_recordset(p_pins) p("effectId" uuid, version integer, resolved jsonb)
    WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = p."effectId" AND e.state = 'attempting'
      AND e.claim_token = p_token AND e.version = p.version AND e.lease_until > clock_timestamp()
      -- A retry may omit the command only when the previous pin already stored it.
      AND (e.effect#>>'{ref,operation,entrypointKey}' IS DISTINCT FROM 'commerce.catalog.complete-source-products-bulk'
        OR e.resolved_effect#>>'{intent,_tag}'='CatalogReadinessComplete');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> jsonb_array_length(p_pins) THEN
    RAISE EXCEPTION 'owner call claim lost' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT true;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.answer_symmy_owner_call(
  p_tenant uuid, p_job uuid, p_token uuid, p_proof jsonb, p_answers jsonb
) RETURNS TABLE(applied boolean) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_count integer; v_effect symmy_integration.job_effects%ROWTYPE; v_answer record; v_applied boolean;
  v_receipt jsonb; v_expected jsonb; v_optional jsonb := '{}'::jsonb; v_owner text; v_operation text;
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
      AND (e.effect#>>'{ref,operation,entrypointKey}' IS DISTINCT FROM 'commerce.catalog.complete-source-products-bulk'
        OR (p_proof->>'actionKey'='commerce.catalog.complete-source-products-bulk'
          AND e.resolved_effect#>>'{intent,_tag}'='CatalogReadinessComplete'
          AND CASE WHEN a.outcome->>'status' IN ('accepted_change','accepted_no_change') THEN
            a."invocationId" IS NOT NULL AND a.receipt->>'_tag'='ReadinessCompleted'
            AND a.receipt->'changed'=to_jsonb(a.outcome->>'status'='accepted_change')
          ELSE a.receipt IS NULL AND e.owner_receipt IS NULL AND a."invocationId" IS NULL
            AND a.outcome->>'status' IS DISTINCT FROM 'duplicate' END))
      AND (a."invocationId" IS NULL OR e.owner_invocation_id IS NULL OR e.owner_invocation_id = a."invocationId")
      AND ((a."release" AND a.outcome IS NULL AND a.receipt IS NULL AND a."invocationId" IS NULL AND e.owner_receipt IS NULL)
        OR (NOT a."release" AND a.outcome IS NOT NULL))
    ORDER BY e.effect_id FOR UPDATE OF e;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> jsonb_array_length(p_answers) THEN
    RAISE EXCEPTION 'owner call answer refused' USING ERRCODE = '22023';
  END IF;
  -- Every receipt is checked before any effect settles. The first receipt of a created product and of its readiness steps
  -- is checked here and stored with the outcome. A receipt stored before and every other kind keep the canonical routine.
  FOR v_answer IN SELECT a."effectId" AS effect_id, a.version AS effect_version, a.receipt AS receipt
    FROM jsonb_to_recordset(p_answers) a("effectId" uuid, version integer, receipt jsonb) WHERE a.receipt IS NOT NULL
  LOOP
    v_receipt := v_answer.receipt;
    SELECT * INTO v_effect FROM symmy_integration.job_effects e
      WHERE e.tenant_id = p_tenant AND e.job_id = p_job AND e.effect_id = v_answer.effect_id;
    IF NOT coalesce(v_effect.owner_receipt IS NULL AND v_effect.owner_executor_principal_id IS NOT NULL
      AND v_receipt->>'_tag' IN ('ProductCreated', 'ReadinessAxes', 'ReadinessProduct', 'ReadinessVariant'), false) THEN
      SELECT r.applied INTO v_applied FROM symmy_integration.record_symmy_owner_receipt(
        p_tenant, p_job, v_answer.effect_id, p_token, v_answer.effect_version, v_receipt) r;
      IF v_applied IS NOT TRUE THEN
        RAISE EXCEPTION 'owner receipt refused' USING ERRCODE = '22023';
      END IF;
      CONTINUE;
    END IF;
    IF (v_effect.lease_until > clock_timestamp()) IS NOT TRUE THEN
      RAISE EXCEPTION 'owner receipt refused' USING ERRCODE = '22023';
    END IF;
    CASE v_receipt->>'_tag'
    -- canonical
      WHEN 'ReadinessAxes' THEN v_owner:='commerce.catalog'; v_operation:='commerce.catalog.govern-variant-axes'; v_expected:='{}'::jsonb;
      WHEN 'ReadinessVariant' THEN v_owner:='commerce.catalog'; v_operation:='commerce.catalog.confirm-variant-combination'; v_expected:='{}'::jsonb;
      WHEN 'ReadinessProduct' THEN v_owner:='commerce.catalog'; v_operation:='commerce.catalog.update-product'; v_expected:='{}'::jsonb;
      WHEN 'ProductCreated' THEN
        -- A resumed draft may carry exactly its original text. This evidence is not an alternate
        -- source, target or command; earlier six-step jobs need not carry it at all.
        IF v_receipt ? 'creation' AND (
          jsonb_typeof(v_receipt->'creation') IS DISTINCT FROM 'object'
          OR (v_receipt->'creation') - ARRAY['name','description'] IS DISTINCT FROM '{}'::jsonb
          OR (v_receipt#>'{creation,name}' IS NOT NULL AND (jsonb_typeof(v_receipt#>'{creation,name}') <> 'string'
            OR char_length(btrim(v_receipt#>>'{creation,name}')) NOT BETWEEN 1 AND 240))
          OR (v_receipt#>'{creation,description}' IS NOT NULL AND (jsonb_typeof(v_receipt#>'{creation,description}') <> 'string'
            OR char_length(v_receipt#>>'{creation,description}') > 4000)))
        THEN RAISE EXCEPTION 'invalid original draft text' USING ERRCODE='22023'; END IF;
        v_owner:='commerce.catalog'; v_operation:='commerce.catalog.create-product';
        v_expected:='{"productRef":["commerce.catalog","commerce.catalog.product"],"initialVariantRef":["commerce.catalog","commerce.catalog.variant"]}'::jsonb;
    -- end canonical
    END CASE;
    -- canonical
    IF jsonb_typeof(v_receipt) IS DISTINCT FROM 'object'
      OR v_effect.effect#>>'{ref,operation,moduleId}' IS DISTINCT FROM v_owner
      OR (v_effect.effect#>>'{ref,operation,entrypointKey}' IS DISTINCT FROM v_operation
        AND NOT(v_receipt->>'_tag'='PartyMatched'
          AND v_effect.effect#>>'{ref,operation,entrypointKey}'='party.registry.create-party')
        AND NOT(v_receipt->>'_tag'='ProductCreated'
          AND v_effect.effect#>>'{ref,operation,entrypointKey}'='commerce.catalog.bind-initial-variant-source'))
      OR (v_receipt->>'_tag'='ReadinessAxes' AND coalesce(v_receipt->>'axisRevision','') !~ '^[1-9][0-9]*$')
      OR (v_receipt->>'_tag'='ReadinessVariant' AND coalesce(v_receipt->>'variantRevision','') !~ '^[1-9][0-9]*$')
      OR (v_receipt->>'_tag'='ReadinessProduct' AND coalesce(v_receipt->>'productRevision','') !~ '^[1-9][0-9]*$')
      OR EXISTS(SELECT 1 FROM jsonb_each(v_expected || v_optional) expected
        WHERE (v_expected ? expected.key OR v_receipt ? expected.key) AND (jsonb_typeof(v_receipt->expected.key) IS DISTINCT FROM 'object'
          OR v_receipt#>>ARRAY[expected.key,'tenantId'] IS DISTINCT FROM p_tenant::text
          OR v_receipt#>>ARRAY[expected.key,'moduleId'] IS DISTINCT FROM expected.value->>0
          OR v_receipt#>>ARRAY[expected.key,'resourceType'] IS DISTINCT FROM expected.value->>1
          OR jsonb_typeof(v_receipt#>ARRAY[expected.key,'resourceId']) IS DISTINCT FROM 'string'
          OR char_length(v_receipt#>>ARRAY[expected.key,'resourceId']) NOT BETWEEN 1 AND 300))
      OR EXISTS(SELECT 1 FROM jsonb_each(v_receipt) r WHERE jsonb_typeof(r.value)='object' AND r.value ? 'tenantId' AND NOT((v_expected || v_optional) ? r.key))
      OR (v_receipt ? 'legalEntityRef' AND v_receipt#>>'{legalEntityRef,resourceId}' IS DISTINCT FROM
        (SELECT j.legal_entity_id::text FROM symmy_integration.import_jobs j WHERE j.tenant_id=p_tenant AND j.job_id=p_job)) THEN
      RAISE EXCEPTION 'invalid canonical receipt scope' USING ERRCODE='22023'; END IF;
    -- end canonical
  END LOOP;
  UPDATE symmy_integration.job_effects e SET claim_token = NULL, lease_until = NULL, version = e.version + 1,
    state = CASE WHEN a."release" THEN 'indeterminate' ELSE 'settled' END,
    outcome = CASE WHEN a."release" THEN jsonb_build_object('effectId', e.effect_id,
        'owner', e.effect#>>'{ref,operation,moduleId}', 'status', 'unavailable')
      ELSE symmy_integration.checked_symmy_outcome(e.effect_id, e.effect#>>'{ref,operation,moduleId}', a.outcome) END,
    owner_receipt = coalesce(e.owner_receipt, a.receipt),
    owner_invocation_id = CASE WHEN NOT a."release" THEN coalesce(a."invocationId", e.owner_invocation_id) END,
    owner_call = CASE WHEN NOT a."release" THEN e.owner_call END,
    owner_request_hash = CASE WHEN NOT a."release" THEN e.owner_request_hash END,
    owner_auth_context_ref = CASE WHEN NOT a."release" THEN e.owner_auth_context_ref END,
    owner_executor_principal_id = CASE WHEN NOT a."release" THEN e.owner_executor_principal_id END
    FROM jsonb_to_recordset(p_answers) a("effectId" uuid, version integer, "invocationId" uuid, receipt jsonb,
      outcome jsonb, "release" boolean)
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
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
