-- Generated with node -p "JSON.stringify(Intl.supportedValuesOf('currency'))".
-- PostgreSQL has no ISO currency catalog. Check parity with the owner runtime in the migration contract test.
CREATE FUNCTION pricing.canonical_currency_set_v1(p_codes jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
  recognized CONSTANT jsonb := '["AED","AFN","ALL","AMD","ANG","AOA","ARS","AUD","AWG","AZN","BAM","BBD","BDT","BGN","BHD","BIF","BMD","BND","BOB","BRL","BSD","BTN","BWP","BYN","BZD","CAD","CDF","CHF","CLP","CNY","COP","CRC","CUC","CUP","CVE","CZK","DJF","DKK","DOP","DZD","EGP","ERN","ETB","EUR","FJD","FKP","GBP","GEL","GHS","GIP","GMD","GNF","GTQ","GYD","HKD","HNL","HRK","HTG","HUF","IDR","ILS","INR","IQD","IRR","ISK","JMD","JOD","JPY","KES","KGS","KHR","KMF","KPW","KRW","KWD","KYD","KZT","LAK","LBP","LKR","LRD","LSL","LYD","MAD","MDL","MGA","MKD","MMK","MNT","MOP","MRU","MUR","MVR","MWK","MXN","MYR","MZN","NAD","NGN","NIO","NOK","NPR","NZD","OMR","PAB","PEN","PGK","PHP","PKR","PLN","PYG","QAR","RON","RSD","RUB","RWF","SAR","SBD","SCR","SDG","SEK","SGD","SHP","SLE","SLL","SOS","SRD","SSP","STN","SVC","SYP","SZL","THB","TJS","TMT","TND","TOP","TRY","TTD","TWD","TZS","UAH","UGX","USD","UYU","UZS","VES","VND","VUV","WST","XAF","XCD","XCG","XDR","XOF","XPF","XSU","YER","ZAR","ZMW","ZWG","ZWL"]'::jsonb;
  canonical jsonb;
BEGIN
  IF jsonb_typeof(p_codes) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid currency set' USING ERRCODE = '22023';
  END IF;
  SELECT jsonb_agg(code ORDER BY code COLLATE "C") INTO canonical
    FROM (SELECT DISTINCT code COLLATE "C" AS code FROM jsonb_array_elements_text(p_codes) AS item(code)
           WHERE recognized ? code) AS valid;
  IF canonical IS NULL OR jsonb_array_length(canonical) <> jsonb_array_length(p_codes) THEN
    RAISE EXCEPTION 'Invalid currency set' USING ERRCODE = '22023';
  END IF;
  RETURN canonical;
END;
$function$;
REVOKE ALL ON FUNCTION pricing.canonical_currency_set_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pricing.canonical_currency_set_v1(jsonb) TO pricing_management_routine_writer;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION pricing.execute_tenant_currency_support_with_result_v1(
  p_tenant_id uuid, p_input jsonb, p_require_expected_state boolean
)
RETURNS TABLE(payload jsonb) LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $function$
DECLARE
  v_invocation_id uuid;
  v_principal_id uuid;
  v_intent text;
  v_business_command jsonb;
  v_receipt record;
  v_result jsonb;
  v_expected_state jsonb;
  v_expected_observed_at timestamptz;
  v_support_id uuid;
  v_head_id uuid;
  v_schedule_revision integer;
  v_current_count integer;
  v_current jsonb;
  v_future jsonb;
  v_path text[];
  v_actual_expected_state jsonb;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'Pricing Currency Support result scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_input) <> 'object' THEN
    RAISE EXCEPTION 'Pricing Currency Support input is invalid' USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_invocation_id := (p_input ->> 'actionInvocationId')::uuid;
    v_principal_id := (p_input ->> 'actorPrincipalId')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Pricing Currency Support invocation is invalid' USING ERRCODE = '22023';
  END;
  v_intent := p_input ->> 'intent';
  IF v_invocation_id IS NULL OR v_principal_id IS NULL OR v_intent IS NULL
    OR v_intent NOT IN ('ESTABLISH_CURRENT', 'VALUE_ONLY_CURRENT', 'SCHEDULE_REVISION')
  THEN
    RAISE EXCEPTION 'Pricing Currency Support invocation is invalid' USING ERRCODE = '22023';
  END IF;
  -- Both public versions and the legacy adapter share this command boundary.
  -- Sort currency sets only; revision order, fingerprints and all other evidence remain significant.
  p_input := jsonb_set(p_input, '{supportedCurrencies}',
    pricing.canonical_currency_set_v1(p_input -> 'supportedCurrencies'));
  IF p_input #> '{expectedState,current,supportedCurrencies}' IS NOT NULL THEN
    p_input := jsonb_set(p_input, '{expectedState,current,supportedCurrencies}',
      pricing.canonical_currency_set_v1(p_input #> '{expectedState,current,supportedCurrencies}'));
  END IF;
  IF p_input #> '{scheduleAcknowledgement,intendedSupportedCurrencies}' IS NOT NULL THEN
    p_input := jsonb_set(p_input, '{scheduleAcknowledgement,intendedSupportedCurrencies}',
      pricing.canonical_currency_set_v1(p_input #> '{scheduleAcknowledgement,intendedSupportedCurrencies}'));
  END IF;
  FOREACH v_path SLICE 1 IN ARRAY ARRAY[['expectedState','future'],['scheduleAcknowledgement','presentedFuture']] LOOP
    IF jsonb_typeof(p_input #> v_path) = 'array' THEN
      SELECT coalesce(jsonb_agg(jsonb_set(revision, '{supportedCurrencies}',
        pricing.canonical_currency_set_v1(revision -> 'supportedCurrencies')) ORDER BY position_in_schedule), '[]'::jsonb)
        INTO v_future FROM jsonb_array_elements(p_input #> v_path) WITH ORDINALITY AS item(revision, position_in_schedule);
      p_input := jsonb_set(p_input, v_path, v_future);
    END IF;
  END LOOP;
  -- The caller's clock and reconstructed acknowledgement are transport
  -- evidence, not part of the durable business command. A retry may carry a
  -- later trusted clock or reconstruct the same acknowledgement differently.
  v_business_command := p_input - 'trustedOperationAt' - 'scheduleAcknowledgement';

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_tenant_id::text || ':currency-support-result:' || v_invocation_id::text, 0)
  );
  SELECT receipt.* INTO v_receipt
    FROM pricing.currency_support_action_result_receipts AS receipt
   WHERE receipt.tenant_id = p_tenant_id AND receipt.action_invocation_id = v_invocation_id;
  IF FOUND THEN
    IF v_receipt.acting_principal_id = v_principal_id
      AND v_receipt.intent = v_intent AND v_receipt.request_payload = v_business_command
    THEN
      RETURN QUERY SELECT v_receipt.result_payload;
    ELSE
      RETURN QUERY SELECT pg_catalog.jsonb_build_object(
        'changed', false,
        'outcome', 'CURRENT_STATE_CONFLICT',
        'reason', 'IDEMPOTENCY_CONFLICT'
      );
    END IF;
    RETURN;
  END IF;

  -- A pre-journal changed invocation is known to exist, but its original
  -- APPLIED result is not recoverable. Never replay it into a new success.
  IF EXISTS (
    SELECT 1 FROM pricing.currency_support_roots AS root
     WHERE root.tenant_id = p_tenant_id AND root.created_by_action_invocation_id = v_invocation_id
    UNION ALL
    SELECT 1 FROM pricing.currency_support_value_revisions AS revision
     WHERE revision.tenant_id = p_tenant_id AND revision.action_invocation_id = v_invocation_id
    UNION ALL
    SELECT 1 FROM pricing.currency_support_schedule_revisions AS revision
     WHERE revision.tenant_id = p_tenant_id AND revision.action_invocation_id = v_invocation_id
  ) THEN
    RAISE EXCEPTION 'Pricing Currency Support result predates exact receipt authority'
      USING ERRCODE = 'P7602';
  END IF;

  v_expected_state := p_input -> 'expectedState';
  IF p_require_expected_state AND v_expected_state IS NULL THEN
    RAISE EXCEPTION 'Pricing Currency Support expected state is required' USING ERRCODE = '22023';
  END IF;
  IF v_expected_state IS NOT NULL THEN
    IF jsonb_typeof(v_expected_state) <> 'object' THEN
      RAISE EXCEPTION 'Pricing Currency Support expected state is invalid' USING ERRCODE = '22023';
    END IF;
    -- Use the same Tenant lock as the canonical v1 writer. The complete
    -- expected state and subsequent mutation see one serialized schedule.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('pricing:currency-support:' || p_tenant_id::text, 759)
    );
    SELECT root.currency_support_id INTO v_support_id
      FROM pricing.currency_support_roots AS root WHERE root.tenant_id = p_tenant_id;
    IF v_expected_state ->> 'state' = 'ABSENT' THEN
      IF v_expected_state <> '{"state":"ABSENT"}'::jsonb THEN
        RAISE EXCEPTION 'Pricing Currency Support expected state is invalid' USING ERRCODE = '22023';
      END IF;
      IF v_support_id IS NOT NULL THEN
        RETURN QUERY SELECT pg_catalog.jsonb_build_object(
          'changed', false, 'outcome', 'CURRENT_STATE_CONFLICT'
        );
        RETURN;
      END IF;
    ELSIF v_expected_state ->> 'state' = 'PRESENT' THEN
      BEGIN
        v_expected_observed_at := (v_expected_state ->> 'observedAt')::timestamptz;
      EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow THEN
        RAISE EXCEPTION 'Pricing Currency Support expected observation is invalid' USING ERRCODE = '22023';
      END;
      IF v_expected_observed_at IS NULL OR v_expected_observed_at > pg_catalog.statement_timestamp() THEN
        RAISE EXCEPTION 'Pricing Currency Support expected observation is invalid' USING ERRCODE = '22023';
      END IF;
      IF v_support_id IS NULL THEN
        RETURN QUERY SELECT pg_catalog.jsonb_build_object(
          'changed', false, 'outcome', 'CURRENT_STATE_CONFLICT'
        );
        RETURN;
      END IF;
      SELECT head.currency_support_schedule_revision_id, head.schedule_revision
        INTO v_head_id, v_schedule_revision
        FROM pricing.currency_support_schedule_heads AS head
       WHERE head.tenant_id = p_tenant_id AND head.currency_support_id = v_support_id;
      SELECT count(*)::integer,
             min(pricing.currency_support_expected_summary_v1(
               p_tenant_id, v_support_id, entry.currency_support_revision_id,
               entry.effective_from, entry.effective_to
             )::text)::jsonb
        INTO v_current_count, v_current
        FROM pricing.currency_support_schedule_entries AS entry
       WHERE entry.tenant_id = p_tenant_id
         AND entry.currency_support_id = v_support_id
         AND entry.currency_support_schedule_revision_id = v_head_id
         AND entry.effective_from <= v_expected_observed_at
         AND (entry.effective_to IS NULL OR v_expected_observed_at < entry.effective_to);
      SELECT coalesce(pg_catalog.jsonb_agg(
        pricing.currency_support_expected_summary_v1(
          p_tenant_id, v_support_id, entry.currency_support_revision_id,
          entry.effective_from, entry.effective_to
        ) ORDER BY entry.effective_from, entry.currency_support_revision_id
      ), '[]'::jsonb) INTO v_future
        FROM pricing.currency_support_schedule_entries AS entry
       WHERE entry.tenant_id = p_tenant_id
         AND entry.currency_support_id = v_support_id
         AND entry.currency_support_schedule_revision_id = v_head_id
         AND entry.effective_from > v_expected_observed_at;
      v_actual_expected_state := pg_catalog.jsonb_build_object(
        'current', v_current,
        'future', v_future,
        'observedAt', pg_catalog.to_char(v_expected_observed_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'scheduleRevision', v_schedule_revision,
        'state', 'PRESENT',
        'supportRootRef', pg_catalog.jsonb_build_object(
          'moduleId', 'commerce.pricing',
          'resourceId', v_support_id::text,
          'resourceType', 'commerce.pricing.currency-support',
          'tenantId', p_tenant_id::text
        )
      );
      IF v_head_id IS NULL OR v_current_count <> 1 OR v_expected_state <> v_actual_expected_state THEN
        RETURN QUERY SELECT pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
          'actualGeneration', (v_current ->> 'generation')::integer,
          'actualScheduleRevision', v_schedule_revision,
          'changed', false, 'outcome', 'CURRENT_STATE_CONFLICT',
          'supportedCurrencies', v_current -> 'supportedCurrencies'
        ));
        RETURN;
      END IF;
    ELSE
      RAISE EXCEPTION 'Pricing Currency Support expected state is invalid' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT result.payload INTO v_result
    FROM pricing.set_tenant_currency_support_unjournaled_v1(p_tenant_id, p_input) AS result;
  IF v_result IS NULL OR jsonb_typeof(v_result) <> 'object' THEN
    RAISE EXCEPTION 'Pricing Currency Support returned no result' USING ERRCODE = 'P7602';
  END IF;
  IF v_result ->> 'outcome' IN ('APPLIED', 'UNCHANGED') THEN
    INSERT INTO pricing.currency_support_action_result_receipts (
      tenant_id, action_invocation_id, acting_principal_id, intent, request_payload, result_payload
    ) VALUES (p_tenant_id, v_invocation_id, v_principal_id, v_intent, v_business_command, v_result);
  END IF;
  RETURN QUERY SELECT v_result;
END;
$function$;

--> statement-breakpoint
CREATE OR REPLACE FUNCTION pricing.set_tenant_currency_support_unjournaled_v1(
  p_tenant_id uuid,
  p_input jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_observed_at timestamptz := pg_catalog.statement_timestamp();
  v_action_invocation_id uuid;
  v_acting_principal_id uuid;
  v_expected_generation integer;
  v_expected_schedule_revision integer;
  v_effective_from timestamptz;
  v_effective_to timestamptz;
  v_intent text;
  v_reason text;
  v_desired jsonb;
  v_supplied_acknowledgement jsonb;
  v_currency_support_id uuid;
  v_head_revision_id uuid;
  v_schedule_revision integer;
  v_current_count integer;
  v_current record;
  v_expected_revision_id uuid;
  v_expected_from timestamptz;
  v_expected_to timestamptz;
  v_future_count integer;
  v_overlap_count integer;
  v_acknowledgement jsonb;
  v_new_revision_id uuid;
  v_new_schedule_revision_id uuid;
  v_new_generation integer;
  v_new_schedule_revision integer;
  v_previous_revision_id uuid;
  v_result_summary jsonb;
  v_updated_count integer;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'Pricing Currency Support write scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_input IS NULL OR jsonb_typeof(p_input) <> 'object' THEN
    RAISE EXCEPTION 'Pricing Currency Support write input is invalid' USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_action_invocation_id := (p_input ->> 'actionInvocationId')::uuid;
    v_acting_principal_id := (p_input ->> 'actorPrincipalId')::uuid;
    v_expected_generation := (p_input ->> 'expectedGeneration')::integer;
    v_expected_schedule_revision := (p_input ->> 'expectedScheduleRevision')::integer;
    v_effective_from := (p_input ->> 'effectiveFrom')::timestamptz;
    v_effective_to := (p_input #>> '{intendedEffectivePeriod,effectiveTo}')::timestamptz;
    IF p_input ? 'expectedCurrent' THEN
      v_expected_revision_id := (p_input #>> '{expectedCurrent,supportRevisionId}')::uuid;
      v_expected_from := (p_input #>> '{expectedCurrent,effectiveFrom}')::timestamptz;
      v_expected_to := (p_input #>> '{expectedCurrent,effectiveTo}')::timestamptz;
    END IF;
  EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR numeric_value_out_of_range THEN
    RAISE EXCEPTION 'Pricing Currency Support write input is invalid' USING ERRCODE = '22023';
  END;
  v_reason := p_input ->> 'reason';
  v_intent := p_input ->> 'intent';
  v_desired := pricing.canonical_currency_set_v1(p_input -> 'supportedCurrencies');
  v_supplied_acknowledgement := p_input -> 'scheduleAcknowledgement';
  IF v_action_invocation_id IS NULL OR v_acting_principal_id IS NULL
    OR v_expected_generation IS NULL OR v_expected_generation < 0
    OR v_expected_schedule_revision IS NULL OR v_expected_schedule_revision < 0
    OR v_effective_from IS NULL
    OR v_intent IS NULL OR v_intent NOT IN ('ESTABLISH_CURRENT', 'VALUE_ONLY_CURRENT', 'SCHEDULE_REVISION')
    OR p_input ->> 'effectiveFrom' IS DISTINCT FROM p_input #>> '{intendedEffectivePeriod,effectiveFrom}'
    OR (v_effective_to IS NOT NULL AND v_effective_to <= v_effective_from)
    OR v_reason IS NULL OR v_reason <> btrim(v_reason) OR length(v_reason) NOT BETWEEN 1 AND 1000
    OR v_desired IS NULL OR jsonb_typeof(v_desired) <> 'array'
  THEN
    RAISE EXCEPTION 'Pricing Currency Support write input is invalid' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('pricing:currency-support:' || p_tenant_id::text, 759)
  );
  SELECT root.currency_support_id
    INTO v_currency_support_id
    FROM pricing.currency_support_roots AS root
   WHERE root.tenant_id = p_tenant_id;

  IF NOT FOUND THEN
    IF v_intent <> 'ESTABLISH_CURRENT'
      OR v_effective_from > v_observed_at
      OR (v_effective_to IS NOT NULL AND v_observed_at >= v_effective_to)
    THEN
      RETURN QUERY SELECT jsonb_build_object(
        'actualGeneration', 0,
        'actualScheduleRevision', 0,
        'changed', false,
        'outcome', 'EFFECTIVE_TIME_CONFLICT',
        'supportedCurrencies', '[]'::jsonb
      );
      RETURN;
    END IF;
    IF v_expected_generation <> 0 THEN
      RETURN QUERY SELECT jsonb_build_object(
        'actualGeneration', 0,
        'actualScheduleRevision', 0,
        'changed', false,
        'expectedGeneration', v_expected_generation,
        'outcome', 'REVISION_CONFLICT',
        'supportedCurrencies', '[]'::jsonb
      );
      RETURN;
    END IF;
    IF v_expected_schedule_revision <> 0 THEN
      RETURN QUERY SELECT jsonb_build_object(
        'actualGeneration', 0,
        'actualScheduleRevision', 0,
        'changed', false,
        'expectedScheduleRevision', v_expected_schedule_revision,
        'outcome', 'SCHEDULE_CONFLICT',
        'supportedCurrencies', '[]'::jsonb
      );
      RETURN;
    END IF;
    v_currency_support_id := pg_catalog.gen_random_uuid();
    v_new_revision_id := pg_catalog.gen_random_uuid();
    v_new_schedule_revision_id := pg_catalog.gen_random_uuid();
    INSERT INTO pricing.currency_support_roots (
      currency_support_id, tenant_id, created_by_action_invocation_id, created_by_principal_id, created_at
    ) VALUES (
      v_currency_support_id, p_tenant_id, v_action_invocation_id, v_acting_principal_id, v_observed_at
    );
    INSERT INTO pricing.currency_support_value_revisions (
      currency_support_revision_id, tenant_id, currency_support_id, generation, pricing_revision,
      supported_currencies, previous_revision_id, action_invocation_id, acting_principal_id, reason, recorded_at
    ) VALUES (
      v_new_revision_id, p_tenant_id, v_currency_support_id, 1, 'pricing-currency-support:1',
      v_desired, NULL, v_action_invocation_id, v_acting_principal_id, v_reason, v_observed_at
    );
    INSERT INTO pricing.currency_support_schedule_revisions (
      currency_support_schedule_revision_id, tenant_id, currency_support_id, schedule_revision,
      previous_schedule_revision_id, action_invocation_id, acting_principal_id, schedule_acknowledgement,
      reason, recorded_at
    ) VALUES (
      v_new_schedule_revision_id, p_tenant_id, v_currency_support_id, 1,
      NULL, v_action_invocation_id, v_acting_principal_id, NULL, v_reason, v_observed_at
    );
    INSERT INTO pricing.currency_support_schedule_entries (
      tenant_id, currency_support_id, currency_support_revision_id,
      currency_support_schedule_revision_id, schedule_revision, effective_from, effective_to
    ) VALUES (
      p_tenant_id, v_currency_support_id, v_new_revision_id, v_new_schedule_revision_id, 1,
      v_effective_from, v_effective_to
    );
    INSERT INTO pricing.currency_support_schedule_heads (
      tenant_id, currency_support_id, currency_support_schedule_revision_id, schedule_revision
    ) VALUES (p_tenant_id, v_currency_support_id, v_new_schedule_revision_id, 1);
    v_result_summary := pricing.currency_support_scheduled_revision_json_v1(
      p_tenant_id, v_currency_support_id, v_new_revision_id, v_effective_from, v_effective_to
    );
    RETURN QUERY SELECT jsonb_build_object(
      'actualGeneration', 1,
      'actualScheduleRevision', 1,
      'changed', true,
      'current', v_result_summary,
      'generation', 1,
      'outcome', 'APPLIED',
      'pricingRevision', 'pricing-currency-support:1',
      'scheduleRevision', 1,
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', v_desired
    );
    RETURN;
  END IF;

  SELECT head.currency_support_schedule_revision_id, head.schedule_revision
    INTO v_head_revision_id, v_schedule_revision
    FROM pricing.currency_support_schedule_heads AS head
   WHERE head.tenant_id = p_tenant_id
     AND head.currency_support_id = v_currency_support_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object(
      'actualGeneration', 0,
      'actualScheduleRevision', 0,
      'changed', false,
      'outcome', 'CURRENT_STATE_CONFLICT',
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', '[]'::jsonb
    );
    RETURN;
  END IF;
  IF v_intent = 'ESTABLISH_CURRENT' THEN
    RETURN QUERY SELECT jsonb_build_object(
      'actualGeneration', 0,
      'actualScheduleRevision', v_schedule_revision,
      'changed', false,
      'outcome', 'REVISION_CONFLICT',
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', '[]'::jsonb
    );
    RETURN;
  END IF;

  SELECT count(*)::integer
    INTO v_current_count
    FROM pricing.currency_support_schedule_entries AS entry
   WHERE entry.tenant_id = p_tenant_id
     AND entry.currency_support_id = v_currency_support_id
     AND entry.currency_support_schedule_revision_id = v_head_revision_id
     AND entry.effective_from <= v_observed_at
     AND (entry.effective_to IS NULL OR v_observed_at < entry.effective_to);
  IF v_current_count <> 1 THEN
    RETURN QUERY SELECT jsonb_build_object(
      'activeRevisionCount', v_current_count,
      'actualGeneration', 0,
      'actualScheduleRevision', v_schedule_revision,
      'changed', false,
      'outcome', 'CURRENT_STATE_CONFLICT',
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', '[]'::jsonb
    );
    RETURN;
  END IF;

  SELECT entry.currency_support_revision_id,
         entry.effective_from,
         entry.effective_to,
         revision.generation,
         revision.pricing_revision,
         revision.supported_currencies
    INTO v_current
    FROM pricing.currency_support_schedule_entries AS entry
    JOIN pricing.currency_support_value_revisions AS revision
      ON revision.tenant_id = entry.tenant_id
     AND revision.currency_support_id = entry.currency_support_id
     AND revision.currency_support_revision_id = entry.currency_support_revision_id
   WHERE entry.tenant_id = p_tenant_id
     AND entry.currency_support_id = v_currency_support_id
     AND entry.currency_support_schedule_revision_id = v_head_revision_id
     AND entry.effective_from <= v_observed_at
     AND (entry.effective_to IS NULL OR v_observed_at < entry.effective_to);

  IF v_schedule_revision <> v_expected_schedule_revision THEN
    RETURN QUERY SELECT jsonb_build_object(
      'actualGeneration', v_current.generation,
      'actualScheduleRevision', v_schedule_revision,
      'changed', false,
      'expectedScheduleRevision', v_expected_schedule_revision,
      'outcome', 'SCHEDULE_CONFLICT',
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', v_current.supported_currencies
    );
    RETURN;
  END IF;
  IF v_current.generation <> v_expected_generation THEN
    RETURN QUERY SELECT jsonb_build_object(
      'actualGeneration', v_current.generation,
      'actualScheduleRevision', v_schedule_revision,
      'changed', false,
      'expectedGeneration', v_expected_generation,
      'outcome', 'REVISION_CONFLICT',
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', v_current.supported_currencies
    );
    RETURN;
  END IF;
  IF v_expected_revision_id IS NULL
    OR v_expected_revision_id IS DISTINCT FROM v_current.currency_support_revision_id
    OR v_expected_from IS DISTINCT FROM v_current.effective_from
    OR v_expected_to IS DISTINCT FROM v_current.effective_to
  THEN
    RETURN QUERY SELECT jsonb_build_object(
      'actualGeneration', v_current.generation,
      'actualScheduleRevision', v_schedule_revision,
      'changed', false,
      'outcome', CASE WHEN v_supplied_acknowledgement IS NULL
        THEN 'CURRENT_STATE_CONFLICT' ELSE 'SCHEDULE_ACKNOWLEDGEMENT_STALE' END,
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', v_current.supported_currencies
    );
    RETURN;
  END IF;

  SELECT coalesce(max(revision.generation), 0) + 1
    INTO v_new_generation
    FROM pricing.currency_support_value_revisions AS revision
   WHERE revision.tenant_id = p_tenant_id
     AND revision.currency_support_id = v_currency_support_id;

  IF v_intent = 'SCHEDULE_REVISION' THEN
    IF v_effective_from <= v_observed_at THEN
      RETURN QUERY SELECT jsonb_build_object(
        'actualGeneration', v_current.generation,
        'actualScheduleRevision', v_schedule_revision,
        'changed', false,
        'outcome', 'EFFECTIVE_TIME_CONFLICT',
        'reason', 'BOUNDARY_CROSSED',
        'supportId', v_currency_support_id::text,
        'supportedCurrencies', v_current.supported_currencies
      );
      RETURN;
    END IF;
    SELECT count(*)::integer
      INTO v_overlap_count
      FROM pricing.currency_support_schedule_entries AS entry
     WHERE entry.tenant_id = p_tenant_id
       AND entry.currency_support_id = v_currency_support_id
       AND entry.currency_support_schedule_revision_id = v_head_revision_id
       AND pg_catalog.tstzrange(entry.effective_from, entry.effective_to, '[)')
           && pg_catalog.tstzrange(v_effective_from, v_effective_to, '[)');
    IF v_overlap_count > 0 THEN
      RETURN QUERY SELECT jsonb_build_object(
        'actualGeneration', v_current.generation,
        'actualScheduleRevision', v_schedule_revision,
        'changed', false,
        'outcome', 'SCHEDULE_CONFLICT',
        'reason', 'OVERLAPPING_SCHEDULE',
        'supportId', v_currency_support_id::text,
        'supportedCurrencies', v_current.supported_currencies
      );
      RETURN;
    END IF;

    SELECT entry.currency_support_revision_id
      INTO v_previous_revision_id
      FROM pricing.currency_support_schedule_entries AS entry
     WHERE entry.tenant_id = p_tenant_id
       AND entry.currency_support_id = v_currency_support_id
       AND entry.currency_support_schedule_revision_id = v_head_revision_id
       AND entry.effective_from < v_effective_from
     ORDER BY entry.effective_from DESC, entry.currency_support_revision_id
     LIMIT 1;

    v_new_schedule_revision := v_schedule_revision + 1;
    v_new_revision_id := pg_catalog.gen_random_uuid();
    v_new_schedule_revision_id := pg_catalog.gen_random_uuid();
    INSERT INTO pricing.currency_support_value_revisions (
      currency_support_revision_id, tenant_id, currency_support_id, generation, pricing_revision,
      supported_currencies, previous_revision_id, action_invocation_id, acting_principal_id, reason, recorded_at
    ) VALUES (
      v_new_revision_id, p_tenant_id, v_currency_support_id, v_new_generation,
      'pricing-currency-support:' || v_new_generation::text, v_desired,
      v_previous_revision_id, v_action_invocation_id, v_acting_principal_id, v_reason, v_observed_at
    );
    INSERT INTO pricing.currency_support_schedule_revisions (
      currency_support_schedule_revision_id, tenant_id, currency_support_id, schedule_revision,
      previous_schedule_revision_id, action_invocation_id, acting_principal_id, schedule_acknowledgement,
      reason, recorded_at
    ) VALUES (
      v_new_schedule_revision_id, p_tenant_id, v_currency_support_id, v_new_schedule_revision,
      v_head_revision_id, v_action_invocation_id, v_acting_principal_id, NULL, v_reason, v_observed_at
    );
    INSERT INTO pricing.currency_support_schedule_entries (
      tenant_id, currency_support_id, currency_support_revision_id,
      currency_support_schedule_revision_id, schedule_revision, effective_from, effective_to
    )
    SELECT entry.tenant_id,
           entry.currency_support_id,
           entry.currency_support_revision_id,
           v_new_schedule_revision_id,
           v_new_schedule_revision,
           entry.effective_from,
           entry.effective_to
      FROM pricing.currency_support_schedule_entries AS entry
     WHERE entry.tenant_id = p_tenant_id
       AND entry.currency_support_id = v_currency_support_id
       AND entry.currency_support_schedule_revision_id = v_head_revision_id;
    INSERT INTO pricing.currency_support_schedule_entries (
      tenant_id, currency_support_id, currency_support_revision_id,
      currency_support_schedule_revision_id, schedule_revision, effective_from, effective_to
    ) VALUES (
      p_tenant_id, v_currency_support_id, v_new_revision_id,
      v_new_schedule_revision_id, v_new_schedule_revision, v_effective_from, v_effective_to
    );
    UPDATE pricing.currency_support_schedule_heads
       SET currency_support_schedule_revision_id = v_new_schedule_revision_id,
           schedule_revision = v_new_schedule_revision
     WHERE tenant_id = p_tenant_id
       AND currency_support_id = v_currency_support_id
       AND schedule_revision = v_expected_schedule_revision;
    GET DIAGNOSTICS v_updated_count = ROW_COUNT;
    IF v_updated_count <> 1 THEN
      RAISE EXCEPTION 'Pricing Currency Support head compare-and-swap failed' USING ERRCODE = '40001';
    END IF;
    v_result_summary := pricing.currency_support_scheduled_revision_json_v1(
      p_tenant_id,
      v_currency_support_id,
      v_current.currency_support_revision_id,
      v_current.effective_from,
      v_current.effective_to
    );
    RETURN QUERY SELECT jsonb_build_object(
      'actualGeneration', v_new_generation,
      'actualScheduleRevision', v_new_schedule_revision,
      'changed', true,
      'current', v_result_summary,
      'generation', v_current.generation,
      'outcome', 'APPLIED',
      'pricingRevision', v_current.pricing_revision,
      'scheduleRevision', v_new_schedule_revision,
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', v_current.supported_currencies
    );
    RETURN;
  END IF;

  -- Expectations and the exact Current target are always checked before a legitimate no-op.
  IF v_current.supported_currencies = v_desired
    AND v_effective_from = v_current.effective_from
    AND v_effective_to IS NOT DISTINCT FROM v_current.effective_to
  THEN
    v_result_summary := pricing.currency_support_scheduled_revision_json_v1(
      p_tenant_id,
      v_currency_support_id,
      v_current.currency_support_revision_id,
      v_current.effective_from,
      v_current.effective_to
    );
    RETURN QUERY SELECT jsonb_build_object(
      'actualGeneration', v_current.generation,
      'actualScheduleRevision', v_schedule_revision,
      'changed', false,
      'current', v_result_summary,
      'generation', v_current.generation,
      'outcome', 'UNCHANGED',
      'pricingRevision', v_current.pricing_revision,
      'scheduleRevision', v_schedule_revision,
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', v_current.supported_currencies
    );
    RETURN;
  END IF;

  IF v_effective_from < v_current.effective_from
    OR v_effective_from > v_observed_at
    OR (v_current.effective_to IS NOT NULL AND v_effective_from >= v_current.effective_to)
    OR v_effective_to IS DISTINCT FROM v_current.effective_to
  THEN
    RETURN QUERY SELECT jsonb_build_object(
      'actualGeneration', v_current.generation,
      'actualScheduleRevision', v_schedule_revision,
      'changed', false,
      'outcome', 'EFFECTIVE_TIME_CONFLICT',
      'supportId', v_currency_support_id::text,
      'supportedCurrencies', v_current.supported_currencies
    );
    RETURN;
  END IF;

  SELECT count(*)::integer
    INTO v_future_count
    FROM pricing.currency_support_schedule_entries AS entry
   WHERE entry.tenant_id = p_tenant_id
     AND entry.currency_support_id = v_currency_support_id
     AND entry.currency_support_schedule_revision_id = v_head_revision_id
     AND entry.effective_from >= v_current.effective_to;
  IF v_future_count > 0 THEN
    v_acknowledgement := pricing.currency_support_schedule_acknowledgement_v1(
      p_tenant_id,
      v_currency_support_id,
      v_head_revision_id,
      v_schedule_revision,
      v_current.currency_support_revision_id,
      v_effective_from,
      v_desired,
      v_acting_principal_id
    );
    IF v_supplied_acknowledgement IS NULL THEN
      RETURN QUERY SELECT jsonb_build_object(
        'actualGeneration', v_current.generation,
        'actualScheduleRevision', v_schedule_revision,
        'changed', false,
        'outcome', 'SCHEDULE_ACKNOWLEDGEMENT_REQUIRED',
        'scheduleAcknowledgement', v_acknowledgement,
        'supportId', v_currency_support_id::text,
        'supportedCurrencies', v_current.supported_currencies
      );
      RETURN;
    END IF;
    IF v_supplied_acknowledgement <> v_acknowledgement THEN
      RETURN QUERY SELECT jsonb_build_object(
        'actualGeneration', v_current.generation,
        'actualScheduleRevision', v_schedule_revision,
        'changed', false,
        'outcome', 'SCHEDULE_ACKNOWLEDGEMENT_STALE',
        'supportId', v_currency_support_id::text,
        'supportedCurrencies', v_current.supported_currencies
      );
      RETURN;
    END IF;
  END IF;

  v_new_schedule_revision := v_schedule_revision + 1;
  v_new_revision_id := pg_catalog.gen_random_uuid();
  v_new_schedule_revision_id := pg_catalog.gen_random_uuid();
  INSERT INTO pricing.currency_support_value_revisions (
    currency_support_revision_id, tenant_id, currency_support_id, generation, pricing_revision,
    supported_currencies, previous_revision_id, action_invocation_id, acting_principal_id, reason, recorded_at
  ) VALUES (
    v_new_revision_id, p_tenant_id, v_currency_support_id, v_new_generation,
    'pricing-currency-support:' || v_new_generation::text, v_desired,
    v_current.currency_support_revision_id, v_action_invocation_id, v_acting_principal_id, v_reason, v_observed_at
  );
  INSERT INTO pricing.currency_support_schedule_revisions (
    currency_support_schedule_revision_id, tenant_id, currency_support_id, schedule_revision,
    previous_schedule_revision_id, action_invocation_id, acting_principal_id, schedule_acknowledgement,
    reason, recorded_at
  ) VALUES (
    v_new_schedule_revision_id, p_tenant_id, v_currency_support_id, v_new_schedule_revision,
    v_head_revision_id, v_action_invocation_id, v_acting_principal_id, v_supplied_acknowledgement,
    v_reason, v_observed_at
  );

  INSERT INTO pricing.currency_support_schedule_entries (
    tenant_id, currency_support_id, currency_support_revision_id,
    currency_support_schedule_revision_id, schedule_revision, effective_from, effective_to
  )
  SELECT entry.tenant_id,
         entry.currency_support_id,
         entry.currency_support_revision_id,
         v_new_schedule_revision_id,
         v_new_schedule_revision,
         entry.effective_from,
         entry.effective_to
    FROM pricing.currency_support_schedule_entries AS entry
   WHERE entry.tenant_id = p_tenant_id
     AND entry.currency_support_id = v_currency_support_id
     AND entry.currency_support_schedule_revision_id = v_head_revision_id
     AND entry.currency_support_revision_id <> v_current.currency_support_revision_id;

  IF v_current.effective_from < v_effective_from THEN
    INSERT INTO pricing.currency_support_schedule_entries (
      tenant_id, currency_support_id, currency_support_revision_id,
      currency_support_schedule_revision_id, schedule_revision, effective_from, effective_to
    ) VALUES (
      p_tenant_id, v_currency_support_id, v_current.currency_support_revision_id,
      v_new_schedule_revision_id, v_new_schedule_revision, v_current.effective_from, v_effective_from
    );
  END IF;
  INSERT INTO pricing.currency_support_schedule_entries (
    tenant_id, currency_support_id, currency_support_revision_id,
    currency_support_schedule_revision_id, schedule_revision, effective_from, effective_to
  ) VALUES (
    p_tenant_id, v_currency_support_id, v_new_revision_id,
    v_new_schedule_revision_id, v_new_schedule_revision, v_effective_from, v_current.effective_to
  );

  UPDATE pricing.currency_support_schedule_heads
     SET currency_support_schedule_revision_id = v_new_schedule_revision_id,
         schedule_revision = v_new_schedule_revision
   WHERE tenant_id = p_tenant_id
     AND currency_support_id = v_currency_support_id
     AND schedule_revision = v_expected_schedule_revision;
  GET DIAGNOSTICS v_updated_count = ROW_COUNT;
  IF v_updated_count <> 1 THEN
    RAISE EXCEPTION 'Pricing Currency Support head compare-and-swap failed' USING ERRCODE = '40001';
  END IF;

  v_result_summary := pricing.currency_support_scheduled_revision_json_v1(
    p_tenant_id, v_currency_support_id, v_new_revision_id, v_effective_from, v_current.effective_to
  );
  RETURN QUERY SELECT jsonb_build_object(
    'actualGeneration', v_new_generation,
    'actualScheduleRevision', v_new_schedule_revision,
    'changed', true,
    'current', v_result_summary,
    'generation', v_new_generation,
    'outcome', 'APPLIED',
    'pricingRevision', 'pricing-currency-support:' || v_new_generation::text,
    'scheduleRevision', v_new_schedule_revision,
    'supportId', v_currency_support_id::text,
    'supportedCurrencies', v_desired
  );
END;
$function$;

CREATE OR REPLACE FUNCTION pricing.compensate_tenant_currency_support_recovery_v1(
  p_tenant_id uuid,
  p_input jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_observed_at timestamptz := pg_catalog.statement_timestamp();
  v_compensation_invocation_id uuid;
  v_acting_principal_id uuid;
  v_committed_invocation_id uuid;
  v_trusted_operation_at timestamptz;
  v_reason text;
  v_request_payload jsonb;
  v_existing_compensation record;
  v_existing_for_commit record;
  v_committed_receipt record;
  v_support_id uuid;
  v_committed_revision_id uuid;
  v_committed_generation integer;
  v_committed_schedule_revision integer;
  v_committed_effective_from timestamptz;
  v_committed_effective_to timestamptz;
  v_head_revision_id uuid;
  v_head_schedule_revision integer;
  v_current_count integer;
  v_current record;
  v_compensation_schedule_revision_id uuid;
  v_compensation_schedule_revision integer;
  v_updated_count integer;
  v_result jsonb;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid THEN
    RAISE EXCEPTION 'Pricing Currency Support recovery compensation scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_input IS NULL OR pg_catalog.jsonb_typeof(p_input) <> 'object'
    OR p_input
      - 'actionInvocationId'
      - 'actorPrincipalId'
      - 'committedActionInvocationId'
      - 'reason'
      - 'trustedOperationAt' <> '{}'::jsonb
  THEN
    RAISE EXCEPTION 'Pricing Currency Support recovery compensation input is invalid' USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_compensation_invocation_id := (p_input ->> 'actionInvocationId')::uuid;
    v_acting_principal_id := (p_input ->> 'actorPrincipalId')::uuid;
    v_committed_invocation_id := (p_input ->> 'committedActionInvocationId')::uuid;
    v_trusted_operation_at := (p_input ->> 'trustedOperationAt')::timestamptz;
  EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow THEN
    RAISE EXCEPTION 'Pricing Currency Support recovery compensation input is invalid' USING ERRCODE = '22023';
  END;
  v_reason := p_input ->> 'reason';
  IF v_compensation_invocation_id IS NULL OR v_acting_principal_id IS NULL
    OR v_committed_invocation_id IS NULL OR v_trusted_operation_at IS NULL
    OR v_trusted_operation_at > v_observed_at
    OR v_compensation_invocation_id = v_committed_invocation_id
    OR v_reason IS NULL OR v_reason <> pg_catalog.btrim(v_reason)
    OR pg_catalog.length(v_reason) NOT BETWEEN 1 AND 1000
  THEN
    RAISE EXCEPTION 'Pricing Currency Support recovery compensation input is invalid' USING ERRCODE = '22023';
  END IF;
  v_request_payload := p_input - 'trustedOperationAt';

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('pricing:currency-support:' || p_tenant_id::text, 759)
  );

  SELECT receipt.* INTO v_existing_compensation
    FROM pricing.currency_support_recovery_compensation_receipts AS receipt
   WHERE receipt.tenant_id = p_tenant_id
     AND receipt.compensation_action_invocation_id = v_compensation_invocation_id;
  IF FOUND THEN
    IF v_existing_compensation.request_payload = v_request_payload THEN
      RETURN QUERY SELECT v_existing_compensation.result_payload;
    ELSE
      RETURN QUERY SELECT pg_catalog.jsonb_build_object(
        'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
        'reason', 'IDEMPOTENCY_CONFLICT'
      );
    END IF;
    RETURN;
  END IF;

  SELECT receipt.* INTO v_existing_for_commit
    FROM pricing.currency_support_recovery_compensation_receipts AS receipt
   WHERE receipt.tenant_id = p_tenant_id
     AND receipt.committed_action_invocation_id = v_committed_invocation_id;
  IF FOUND THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
      'reason', 'ALREADY_COMPENSATED'
    );
    RETURN;
  END IF;

  SELECT receipt.* INTO v_committed_receipt
    FROM pricing.currency_support_action_result_receipts AS receipt
   WHERE receipt.tenant_id = p_tenant_id
     AND receipt.action_invocation_id = v_committed_invocation_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
      'reason', 'COMMITTED_RESULT_NOT_FOUND'
    );
    RETURN;
  END IF;
  IF v_committed_receipt.intent <> 'ESTABLISH_CURRENT'
    OR v_committed_receipt.request_payload #>> '{expectedState,state}' <> 'ABSENT'
    OR v_committed_receipt.result_payload ->> 'outcome' <> 'APPLIED'
    OR v_committed_receipt.result_payload ->> 'changed' <> 'true'
    OR v_committed_receipt.result_payload #> '{current,supportedCurrencies}' IS DISTINCT FROM (v_committed_receipt.request_payload -> 'supportedCurrencies')
  THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
      'reason', 'COMMITTED_INTENT_MISMATCH'
    );
    RETURN;
  END IF;
  BEGIN
    v_support_id := (v_committed_receipt.result_payload ->> 'supportId')::uuid;
    v_committed_revision_id :=
      (v_committed_receipt.result_payload #>> '{current,supportRevisionId}')::uuid;
    v_committed_generation :=
      (v_committed_receipt.result_payload #>> '{current,generation}')::integer;
    v_committed_schedule_revision :=
      (v_committed_receipt.result_payload ->> 'scheduleRevision')::integer;
    v_committed_effective_from :=
      (v_committed_receipt.result_payload #>> '{current,effectiveFrom}')::timestamptz;
    v_committed_effective_to :=
      (v_committed_receipt.result_payload #>> '{current,effectiveTo}')::timestamptz;
  EXCEPTION WHEN invalid_text_representation OR datetime_field_overflow OR numeric_value_out_of_range THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
      'reason', 'COMMITTED_INTENT_MISMATCH'
    );
    RETURN;
  END;
  IF v_support_id IS NULL OR v_committed_revision_id IS NULL
    OR v_committed_generation IS NULL OR v_committed_generation < 1
    OR v_committed_schedule_revision IS NULL OR v_committed_schedule_revision < 1
    OR v_committed_effective_from IS NULL
  THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
      'reason', 'COMMITTED_INTENT_MISMATCH'
    );
    RETURN;
  END IF;

  SELECT head.currency_support_schedule_revision_id, head.schedule_revision
    INTO v_head_revision_id, v_head_schedule_revision
    FROM pricing.currency_support_schedule_heads AS head
   WHERE head.tenant_id = p_tenant_id
     AND head.currency_support_id = v_support_id
   FOR UPDATE;
  IF NOT FOUND OR v_head_schedule_revision <> v_committed_schedule_revision THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
      'reason', 'CANONICAL_STATE_CHANGED'
    );
    RETURN;
  END IF;

  SELECT count(*)::integer INTO v_current_count
    FROM pricing.currency_support_schedule_entries AS entry
   WHERE entry.tenant_id = p_tenant_id
     AND entry.currency_support_id = v_support_id
     AND entry.currency_support_schedule_revision_id = v_head_revision_id;
  IF v_current_count <> 1 THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
      'reason', 'CANONICAL_STATE_CHANGED'
    );
    RETURN;
  END IF;

  SELECT entry.currency_support_revision_id,
         entry.effective_from,
         entry.effective_to,
         revision.generation,
         revision.supported_currencies,
         revision.action_invocation_id AS revision_action_invocation_id,
         schedule.action_invocation_id AS schedule_action_invocation_id,
         root.created_by_action_invocation_id
    INTO v_current
    FROM pricing.currency_support_schedule_entries AS entry
    JOIN pricing.currency_support_value_revisions AS revision
      ON revision.tenant_id = entry.tenant_id
     AND revision.currency_support_id = entry.currency_support_id
     AND revision.currency_support_revision_id = entry.currency_support_revision_id
    JOIN pricing.currency_support_schedule_revisions AS schedule
      ON schedule.tenant_id = entry.tenant_id
     AND schedule.currency_support_id = entry.currency_support_id
     AND schedule.currency_support_schedule_revision_id = entry.currency_support_schedule_revision_id
    JOIN pricing.currency_support_roots AS root
      ON root.tenant_id = entry.tenant_id
     AND root.currency_support_id = entry.currency_support_id
   WHERE entry.tenant_id = p_tenant_id
     AND entry.currency_support_id = v_support_id
     AND entry.currency_support_schedule_revision_id = v_head_revision_id;
  IF v_current.currency_support_revision_id IS DISTINCT FROM v_committed_revision_id
    OR v_current.generation IS DISTINCT FROM v_committed_generation
    OR v_current.effective_from IS DISTINCT FROM v_committed_effective_from
    OR v_current.effective_to IS DISTINCT FROM v_committed_effective_to
    OR v_current.supported_currencies IS DISTINCT FROM (v_committed_receipt.result_payload #> '{current,supportedCurrencies}')
    OR v_current.revision_action_invocation_id IS DISTINCT FROM v_committed_invocation_id
    OR v_current.schedule_action_invocation_id IS DISTINCT FROM v_committed_invocation_id
    OR v_current.created_by_action_invocation_id IS DISTINCT FROM v_committed_invocation_id
  THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
      'reason', 'CANONICAL_STATE_CHANGED'
    );
    RETURN;
  END IF;
  IF v_trusted_operation_at <= v_committed_effective_from
    OR (v_committed_effective_to IS NOT NULL AND v_trusted_operation_at >= v_committed_effective_to)
  THEN
    RETURN QUERY SELECT pg_catalog.jsonb_build_object(
      'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATION_CONFLICT',
      'reason', 'EFFECTIVE_TIME_INVALID'
    );
    RETURN;
  END IF;

  v_compensation_schedule_revision := v_committed_schedule_revision + 1;
  v_compensation_schedule_revision_id := pg_catalog.gen_random_uuid();
  INSERT INTO pricing.currency_support_schedule_revisions (
    currency_support_schedule_revision_id,
    tenant_id,
    currency_support_id,
    schedule_revision,
    previous_schedule_revision_id,
    action_invocation_id,
    acting_principal_id,
    schedule_acknowledgement,
    reason,
    recorded_at
  ) VALUES (
    v_compensation_schedule_revision_id,
    p_tenant_id,
    v_support_id,
    v_compensation_schedule_revision,
    v_head_revision_id,
    v_compensation_invocation_id,
    v_acting_principal_id,
    NULL,
    v_reason,
    v_observed_at
  );
  INSERT INTO pricing.currency_support_schedule_entries (
    tenant_id,
    currency_support_id,
    currency_support_revision_id,
    currency_support_schedule_revision_id,
    schedule_revision,
    effective_from,
    effective_to
  ) VALUES (
    p_tenant_id,
    v_support_id,
    v_committed_revision_id,
    v_compensation_schedule_revision_id,
    v_compensation_schedule_revision,
    v_committed_effective_from,
    v_trusted_operation_at
  );
  UPDATE pricing.currency_support_schedule_heads
     SET currency_support_schedule_revision_id = v_compensation_schedule_revision_id,
         schedule_revision = v_compensation_schedule_revision
   WHERE tenant_id = p_tenant_id
     AND currency_support_id = v_support_id
     AND currency_support_schedule_revision_id = v_head_revision_id
     AND schedule_revision = v_committed_schedule_revision;
  GET DIAGNOSTICS v_updated_count = ROW_COUNT;
  IF v_updated_count <> 1 THEN
    RAISE EXCEPTION 'Pricing Currency Support compensation head compare-and-swap failed' USING ERRCODE = '40001';
  END IF;

  v_result := pg_catalog.jsonb_build_object(
    'absentFrom', pg_catalog.to_char(
      v_trusted_operation_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
    ),
    'committedActionInvocationId', v_committed_invocation_id::text,
    'committedGeneration', v_committed_generation,
    'committedScheduleRevision', v_committed_schedule_revision,
    'committedSupportRevisionId', v_committed_revision_id::text,
    'compensationScheduleRevision', v_compensation_schedule_revision,
    'outcome', 'CURRENCY_SUPPORT_RECOVERY_COMPENSATED',
    'supportId', v_support_id::text
  );
  INSERT INTO pricing.currency_support_recovery_compensation_receipts (
    tenant_id,
    compensation_action_invocation_id,
    acting_principal_id,
    committed_action_invocation_id,
    currency_support_id,
    committed_currency_support_revision_id,
    previous_schedule_revision_id,
    compensation_schedule_revision_id,
    absent_from,
    request_payload,
    result_payload,
    reason,
    recorded_at
  ) VALUES (
    p_tenant_id,
    v_compensation_invocation_id,
    v_acting_principal_id,
    v_committed_invocation_id,
    v_support_id,
    v_committed_revision_id,
    v_head_revision_id,
    v_compensation_schedule_revision_id,
    v_trusted_operation_at,
    v_request_payload,
    v_result,
    v_reason,
    v_observed_at
  );
  RETURN QUERY SELECT v_result;
END;
$function$;
