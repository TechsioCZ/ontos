-- A source that created a Price Group may restate it whole: purpose, business code and a start still ahead.
ALTER TABLE "price_group_catalog"."price_group_definition_revisions" DROP CONSTRAINT "price_group_catalog_definitions_continuity_ck", ADD CONSTRAINT "price_group_catalog_definitions_continuity_ck" CHECK (("revision_number" = 1 and "compared_definition_revision_id" is null and "semantic_continuity_decision" is null) or ("revision_number" > 1 and "semantic_continuity_decision" in ('SAME_MEANING', 'SOURCE_CORRECTION') and "compared_definition_revision_id" = "previous_definition_revision_id"));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "price_group_catalog"."guard_price_group_update"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  schedule_operation text;
  schedule_group_id uuid;
  schedule_trusted_at timestamptz;
  source_revision boolean;
BEGIN
  source_revision := NEW.current_definition_schedule_revision IS DISTINCT FROM OLD.current_definition_schedule_revision
    AND EXISTS (
      SELECT 1 FROM price_group_catalog.price_group_source_correlations AS source
       WHERE source.tenant_id = OLD.tenant_id AND source.price_group_id = OLD.price_group_id
    );
  SELECT ledger.trusted_effective_at INTO schedule_trusted_at
    FROM price_group_catalog.price_group_catalog_ledger AS ledger
   WHERE ledger.tenant_id = NEW.tenant_id
     AND ledger.catalog_revision = NEW.current_definition_schedule_revision
     AND ledger.operation_kind = 'CREATE_DEFINITION_REVISION';
  IF NOT coalesce(source_revision AND schedule_trusted_at IS NOT NULL, false)
    AND (OLD.business_code IS DISTINCT FROM NEW.business_code
      OR OLD.canonical_meaning IS DISTINCT FROM NEW.canonical_meaning
      OR OLD.active_from IS DISTINCT FROM NEW.active_from) THEN
    RAISE EXCEPTION 'Price Group identity and creation evidence are immutable'
      USING ERRCODE = '55000';
  END IF;
  -- A start that has been reached is history; only a start still ahead may be restated.
  IF OLD.active_from IS DISTINCT FROM NEW.active_from
    AND (OLD.active_from <= schedule_trusted_at OR NEW.active_from < schedule_trusted_at) THEN
    RAISE EXCEPTION 'A reached Price Group start is immutable' USING ERRCODE = '55000';
  END IF;

  IF OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
    OR OLD.price_group_id IS DISTINCT FROM NEW.price_group_id
    OR OLD.meaning_fingerprint IS DISTINCT FROM NEW.meaning_fingerprint
    OR OLD.created_at_catalog_revision IS DISTINCT FROM NEW.created_at_catalog_revision
    OR OLD.created_by_action_invocation_id IS DISTINCT FROM NEW.created_by_action_invocation_id
    OR OLD.created_by_principal_id IS DISTINCT FROM NEW.created_by_principal_id
    OR OLD.creation_reason IS DISTINCT FROM NEW.creation_reason
    OR OLD.recorded_at IS DISTINCT FROM NEW.recorded_at THEN
    RAISE EXCEPTION 'Price Group identity and creation evidence are immutable'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.lifecycle_state = 'RETIRED'
    AND (NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state
      OR NEW.retired_effective_at IS DISTINCT FROM OLD.retired_effective_at) THEN
    RAISE EXCEPTION 'RETIRED Price Group is terminal'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.current_definition_schedule_revision IS DISTINCT FROM OLD.current_definition_schedule_revision THEN
    IF NEW.current_definition_schedule_revision <= OLD.current_definition_schedule_revision THEN
      RAISE EXCEPTION 'Price Group definition schedule revision must advance'
        USING ERRCODE = '23514';
    END IF;
    SELECT ledger.operation_kind, ledger.price_group_id
      INTO schedule_operation, schedule_group_id
      FROM price_group_catalog.price_group_catalog_ledger AS ledger
     WHERE ledger.tenant_id = NEW.tenant_id
       AND ledger.catalog_revision = NEW.current_definition_schedule_revision;
    IF schedule_operation NOT IN ('CREATE_DEFINITION_REVISION', 'RETIRE_PRICE_GROUP')
      OR schedule_group_id <> NEW.price_group_id THEN
      RAISE EXCEPTION 'Price Group schedule must bind its exact revision or retirement ledger entry'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.lifecycle_state = 'ACTIVE' THEN
    IF NEW.retired_effective_at IS NOT NULL THEN
      RAISE EXCEPTION 'ACTIVE Price Group cannot carry retirement evidence'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.lifecycle_state = 'RETIRED' THEN
    IF NEW.retired_effective_at IS NULL THEN
      RAISE EXCEPTION 'RETIRED Price Group requires an effective instant'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'unsupported Price Group lifecycle transition'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "price_group_catalog"."create_definition_revision_with_continuity"(
  p_tenant_id uuid,
  p_input jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_group price_group_catalog.price_groups%ROWTYPE;
  v_existing price_group_catalog.price_group_catalog_ledger%ROWTYPE;
  v_price_group_id uuid := (p_input#>>'{expectedCurrent,priceGroupRef,resourceId}')::uuid;
  v_definition_revision_id uuid := nullif(p_input->>'definitionRevisionId', '')::uuid;
  v_group_expected bigint := (p_input#>>'{expectedCurrent,catalogRevision}')::bigint;
  v_expected_schedule bigint;
  v_retirement_catalog_revision bigint;
  v_fence_expected bigint;
  v_accepted bigint;
  v_replay_expected_catalog_revision bigint;
  v_previous uuid;
  v_revision bigint;
  v_candidates uuid[];
  v_contract jsonb;
  v_definition jsonb;
  v_effective_to timestamptz := nullif(p_input->>'effectiveTo', '')::timestamptz;
  v_decision text := p_input#>>'{semanticDecision,decision}';
  v_compared uuid := nullif(p_input#>>'{semanticDecision,comparedDefinitionRevisionId}', '')::uuid;
  v_correction boolean := coalesce(p_input#>>'{semanticDecision,decision}' = 'SOURCE_CORRECTION', false);
  v_business_code text := p_input->>'businessCode';
  v_canonical_meaning text;
  v_requested_fingerprint text;
  v_conflicting_group uuid;
  v_conflicting_fingerprint text;
  v_not_started boolean := false;
  v_lineage uuid;
BEGIN
  PERFORM price_group_catalog.assert_operation_scope(p_tenant_id);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_tenant_id::text, 334));

  -- Only the source that created the Price Group may restate it whole, and it cannot restate the past.
  IF v_correction THEN
    IF NOT EXISTS (
      SELECT 1 FROM price_group_catalog.price_group_source_correlations AS source
       WHERE source.tenant_id = p_tenant_id AND source.price_group_id = v_price_group_id
         AND source.issuer = p_input#>>'{sourceCorrelation,issuer}'
         AND source.route_id = p_input#>>'{sourceCorrelation,routeId}'
         AND source.namespace = p_input#>>'{sourceCorrelation,namespace}'
         AND source.record_key = p_input#>>'{sourceCorrelation,recordKey}'
    ) THEN
      RETURN QUERY SELECT jsonb_build_object('_tag', 'not_found'); RETURN;
    END IF;
    IF (p_input->>'effectiveFrom')::timestamptz < (p_input->>'trustedEffectiveAt')::timestamptz THEN
      p_input := jsonb_set(p_input, '{effectiveFrom}', p_input->'trustedEffectiveAt');
    END IF;
    v_canonical_meaning := price_group_catalog.canonical_price_group_meaning(p_input->>'classificationPurpose');
    v_requested_fingerprint := price_group_catalog.price_group_meaning_fingerprint(v_canonical_meaning);
  END IF;

  SELECT * INTO v_existing FROM price_group_catalog.price_group_catalog_ledger
  WHERE tenant_id = p_tenant_id AND action_invocation_id = (p_input->>'actionInvocationId')::uuid;
  IF FOUND THEN
    v_definition_revision_id := coalesce(v_definition_revision_id, v_existing.definition_revision_id);
    SELECT max(interval.schedule_catalog_revision)
      INTO v_replay_expected_catalog_revision
    FROM price_group_catalog.price_group_definition_effective_intervals AS interval
    WHERE interval.tenant_id = p_tenant_id
      AND interval.price_group_id = v_price_group_id
      AND interval.schedule_catalog_revision < v_existing.catalog_revision;
    IF v_existing.operation_kind = 'CREATE_DEFINITION_REVISION'
      AND v_existing.price_group_id = v_price_group_id
      AND v_existing.definition_revision_id = v_definition_revision_id
      AND v_existing.acting_principal_id = (p_input->>'actingPrincipalId')::uuid
      AND v_existing.trusted_effective_at = (p_input->>'trustedEffectiveAt')::timestamptz
      AND v_existing.reason = p_input->>'reason'
      AND v_replay_expected_catalog_revision = v_group_expected
      AND EXISTS (
        SELECT 1 FROM price_group_catalog.price_groups AS price_group
        WHERE price_group.tenant_id = p_tenant_id
          AND price_group.price_group_id = v_price_group_id
          AND price_group.meaning_fingerprint = p_input#>>'{expectedCurrent,meaningFingerprint}'
          AND (v_business_code IS NULL OR price_group.business_code = v_business_code)
      )
      AND EXISTS (
        SELECT 1 FROM price_group_catalog.price_group_definition_revisions AS definition
        WHERE definition.tenant_id = p_tenant_id
          AND definition.price_group_id = v_price_group_id
          AND definition.definition_revision_id = v_definition_revision_id
          AND (v_correction OR (
            definition.previous_definition_revision_id = (p_input#>>'{expectedCurrent,definitionRevisionId}')::uuid
            AND definition.compared_definition_revision_id = v_compared))
          AND definition.semantic_continuity_decision = v_decision
          AND definition.display_name = p_input->>'displayName'
          AND definition.description = p_input->>'description'
          AND definition.classification_purpose = p_input->>'classificationPurpose'
      )
      AND EXISTS (
        SELECT 1 FROM price_group_catalog.price_group_definition_revisions AS predecessor
        WHERE predecessor.tenant_id = p_tenant_id
          AND predecessor.price_group_id = v_price_group_id
          AND predecessor.definition_revision_id = (p_input#>>'{expectedCurrent,definitionRevisionId}')::uuid
          AND predecessor.revision_number = (p_input#>>'{expectedCurrent,definitionRevisionNumber}')::bigint
          AND predecessor.meaning_fingerprint = p_input#>>'{expectedCurrent,meaningFingerprint}'
      )
      AND EXISTS (
        SELECT 1 FROM price_group_catalog.price_group_definition_effective_intervals AS interval
        WHERE interval.tenant_id = p_tenant_id
          AND interval.price_group_id = v_price_group_id
          AND interval.definition_revision_id = v_definition_revision_id
          AND interval.schedule_catalog_revision = v_existing.catalog_revision
          AND interval.effective_from = (p_input->>'effectiveFrom')::timestamptz
          AND interval.effective_to IS NOT DISTINCT FROM v_effective_to
      )
      AND (
        SELECT count(*) FROM price_group_catalog.price_group_compatibility_support AS support
        WHERE support.tenant_id = p_tenant_id
          AND support.price_group_id = v_price_group_id
          AND support.definition_revision_id = v_definition_revision_id
      ) = jsonb_array_length(p_input->'compatibilityContracts')
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_input->'compatibilityContracts') AS requested(contract)
        WHERE NOT EXISTS (
          SELECT 1 FROM price_group_catalog.price_group_compatibility_support AS support
          WHERE support.tenant_id = p_tenant_id
            AND support.price_group_id = v_price_group_id
            AND support.definition_revision_id = v_definition_revision_id
            AND support.contract_id = requested.contract->>'contractId'
            AND support.contract_version = (requested.contract->>'version')::bigint
        )
      )
    THEN
      v_definition := price_group_catalog.definition_json(
        p_tenant_id, v_price_group_id, v_definition_revision_id, v_existing.catalog_revision
      );
      RETURN QUERY SELECT jsonb_build_object('_tag', 'replayed', 'definition', v_definition);
    ELSE
      RETURN QUERY SELECT jsonb_build_object('_tag', 'idempotency_conflict');
    END IF;
    RETURN;
  END IF;

  IF (p_input->>'effectiveFrom')::timestamptz < (p_input->>'trustedEffectiveAt')::timestamptz THEN
    RETURN QUERY SELECT jsonb_build_object(
      '_tag', 'effective_period_conflict',
      'effectiveFrom', p_input->>'effectiveFrom',
      'trustedEffectiveAt', p_input->>'trustedEffectiveAt'
    );
    RETURN;
  END IF;

  SELECT * INTO v_group FROM price_group_catalog.price_groups
  WHERE tenant_id = p_tenant_id AND price_group_id = v_price_group_id FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT jsonb_build_object('_tag', 'not_found'); RETURN; END IF;
  IF (v_group.retired_effective_at IS NULL AND v_effective_to IS NOT NULL)
    OR (v_group.retired_effective_at IS NOT NULL AND (
      (p_input->>'trustedEffectiveAt')::timestamptz >= v_group.retired_effective_at
      OR (p_input->>'effectiveFrom')::timestamptz >= v_group.retired_effective_at
      OR v_effective_to IS DISTINCT FROM v_group.retired_effective_at
    )) THEN
    RETURN QUERY SELECT jsonb_build_object(
      '_tag', 'effective_period_conflict',
      'effectiveFrom', p_input->>'effectiveFrom',
      'trustedEffectiveAt', p_input->>'trustedEffectiveAt',
      'reason', CASE WHEN v_group.retired_effective_at IS NULL
        THEN 'An ACTIVE Price Group definition schedule must remain open-ended'
        ELSE 'A scheduled-retirement definition must end exactly at the retirement boundary' END
    );
    RETURN;
  END IF;

  v_expected_schedule := v_group.current_definition_schedule_revision;
  IF v_group.retired_effective_at IS NOT NULL THEN
    SELECT retirement.accepted_catalog_revision
      INTO v_retirement_catalog_revision
    FROM price_group_catalog.price_group_retirements AS retirement
    WHERE retirement.tenant_id = p_tenant_id
      AND retirement.price_group_id = v_price_group_id;
    IF v_retirement_catalog_revision IS NULL THEN
      RETURN QUERY SELECT jsonb_build_object(
        '_tag', 'currentness_failure',
        'reason', 'UNVERIFIABLE_CURRENTNESS',
        'candidateDefinitionRevisionIds', '[]'::jsonb
      );
      RETURN;
    END IF;

  END IF;
  IF v_expected_schedule <> v_group_expected
    OR v_group.meaning_fingerprint <> p_input#>>'{expectedCurrent,meaningFingerprint}' THEN
    RETURN QUERY SELECT jsonb_build_object('_tag', 'catalog_conflict'); RETURN;
  END IF;
  SELECT array_agg(interval.definition_revision_id ORDER BY interval.definition_revision_id)
    INTO v_candidates
  FROM price_group_catalog.price_group_definition_effective_intervals AS interval
  WHERE interval.tenant_id = p_tenant_id
    AND interval.price_group_id = v_price_group_id
    AND interval.schedule_catalog_revision = v_expected_schedule
    AND interval.effective_from <= (p_input->>'trustedEffectiveAt')::timestamptz
    AND (interval.effective_to IS NULL OR (p_input->>'trustedEffectiveAt')::timestamptz < interval.effective_to);
  -- Nothing has been in effect yet, so a correction restates the first definition rather than following it.
  v_not_started := v_correction AND v_group.active_from > (p_input->>'trustedEffectiveAt')::timestamptz;
  IF v_not_started THEN
    SELECT array_agg(first.definition_revision_id) INTO v_candidates FROM (
      SELECT interval.definition_revision_id
        FROM price_group_catalog.price_group_definition_effective_intervals AS interval
       WHERE interval.tenant_id = p_tenant_id AND interval.price_group_id = v_price_group_id
         AND interval.schedule_catalog_revision = v_expected_schedule
       ORDER BY interval.effective_from
       LIMIT 1
    ) AS first;
  END IF;
  IF coalesce(cardinality(v_candidates), 0) = 0 THEN
    RETURN QUERY SELECT jsonb_build_object('_tag', 'currentness_failure',
      'reason', 'ZERO_CURRENT_DEFINITIONS', 'candidateDefinitionRevisionIds', '[]'::jsonb); RETURN;
  ELSIF cardinality(v_candidates) > 1 THEN
    RETURN QUERY SELECT jsonb_build_object('_tag', 'currentness_failure',
      'reason', 'MULTIPLE_CURRENT_DEFINITIONS', 'candidateDefinitionRevisionIds', to_jsonb(v_candidates)); RETURN;
  END IF;
  v_previous := v_candidates[1];
  SELECT revision_number INTO v_revision
  FROM price_group_catalog.price_group_definition_revisions
  WHERE tenant_id = p_tenant_id AND price_group_id = v_price_group_id
    AND definition_revision_id = v_previous;
  IF v_previous <> (p_input#>>'{expectedCurrent,definitionRevisionId}')::uuid
    OR v_revision <> (p_input#>>'{expectedCurrent,definitionRevisionNumber}')::bigint THEN
    RETURN QUERY SELECT jsonb_build_object('_tag', 'catalog_conflict'); RETURN;
  END IF;
  IF v_decision = 'MATERIAL_CHANGE' THEN
    RETURN QUERY SELECT jsonb_build_object('_tag', 'material_meaning_change'); RETURN;
  END IF;
  IF v_decision NOT IN ('SAME_MEANING', 'SOURCE_CORRECTION') OR v_compared IS DISTINCT FROM v_previous THEN
    RETURN QUERY SELECT jsonb_build_object('_tag', 'catalog_conflict'); RETURN;
  END IF;

  v_lineage := v_previous;
  IF v_correction THEN
    -- A correction may replace a definition already scheduled for later, so it follows the latest numbered one.
    SELECT definition.definition_revision_id, definition.revision_number INTO v_lineage, v_revision
      FROM price_group_catalog.price_group_definition_revisions AS definition
     WHERE definition.tenant_id = p_tenant_id AND definition.price_group_id = v_price_group_id
     ORDER BY definition.revision_number DESC
     LIMIT 1;
    v_business_code := coalesce(v_business_code, v_group.business_code);
    IF EXISTS (
      SELECT 1 FROM price_group_catalog.price_groups AS other
       WHERE other.tenant_id = p_tenant_id AND other.price_group_id <> v_price_group_id
         AND other.business_code = v_business_code
    ) THEN
      RETURN QUERY SELECT jsonb_build_object('_tag', 'business_code_conflict', 'conflictingCode', v_business_code);
      RETURN;
    END IF;
    SELECT other.price_group_id, other.meaning_fingerprint INTO v_conflicting_group, v_conflicting_fingerprint
      FROM price_group_catalog.price_groups AS other
     WHERE other.tenant_id = p_tenant_id AND other.price_group_id <> v_price_group_id
       AND (other.canonical_meaning = v_canonical_meaning OR other.meaning_fingerprint = v_requested_fingerprint)
     LIMIT 1;
    IF FOUND THEN
      RETURN QUERY SELECT jsonb_build_object(
        '_tag', 'semantic_identity_conflict',
        'existingPriceGroupId', v_conflicting_group,
        'existingMeaningFingerprint', v_conflicting_fingerprint,
        'requestedMeaningFingerprint', v_requested_fingerprint
      );
      RETURN;
    END IF;
  END IF;

  v_definition_revision_id := coalesce(v_definition_revision_id, gen_random_uuid());
  v_revision := v_revision + 1;
  SELECT coalesce(max(catalog_revision), 0) INTO v_fence_expected
  FROM price_group_catalog.price_group_catalog_ledger WHERE tenant_id = p_tenant_id;
  v_accepted := v_fence_expected + 1;
  INSERT INTO price_group_catalog.price_group_catalog_ledger (
    tenant_id, expected_catalog_revision, catalog_revision, operation_kind, price_group_id,
    definition_revision_id, action_invocation_id, acting_principal_id, trusted_effective_at, reason
  ) VALUES (
    p_tenant_id, v_fence_expected, v_accepted, 'CREATE_DEFINITION_REVISION', v_price_group_id,
    v_definition_revision_id, (p_input->>'actionInvocationId')::uuid,
    (p_input->>'actingPrincipalId')::uuid, (p_input->>'trustedEffectiveAt')::timestamptz, p_input->>'reason'
  );
  INSERT INTO price_group_catalog.price_group_definition_revisions (
    definition_revision_id, tenant_id, price_group_id, revision_number,
    previous_definition_revision_id, compared_definition_revision_id, semantic_continuity_decision,
    display_name, description, classification_purpose, meaning_fingerprint,
    accepted_catalog_revision, action_invocation_id, acting_principal_id, reason
  ) VALUES (
    v_definition_revision_id, p_tenant_id, v_price_group_id, v_revision,
    v_lineage, v_lineage, v_decision, p_input->>'displayName', p_input->>'description',
    p_input->>'classificationPurpose', v_group.meaning_fingerprint, v_accepted,
    (p_input->>'actionInvocationId')::uuid, (p_input->>'actingPrincipalId')::uuid, p_input->>'reason'
  );
  INSERT INTO price_group_catalog.price_group_definition_effective_intervals (
    tenant_id, price_group_id, definition_revision_id, schedule_catalog_revision,
    effective_from, effective_to, action_invocation_id, acting_principal_id, reason
  )
  SELECT interval.tenant_id, interval.price_group_id, interval.definition_revision_id, v_accepted,
    interval.effective_from,
    CASE WHEN interval.effective_to IS NULL OR interval.effective_to > (p_input->>'effectiveFrom')::timestamptz
      THEN (p_input->>'effectiveFrom')::timestamptz ELSE interval.effective_to END,
    (p_input->>'actionInvocationId')::uuid, (p_input->>'actingPrincipalId')::uuid, p_input->>'reason'
  FROM price_group_catalog.price_group_definition_effective_intervals AS interval
  WHERE interval.tenant_id = p_tenant_id AND interval.price_group_id = v_price_group_id
    AND interval.schedule_catalog_revision = v_group.current_definition_schedule_revision
    AND interval.effective_from < (p_input->>'effectiveFrom')::timestamptz
    AND NOT v_not_started;
  INSERT INTO price_group_catalog.price_group_definition_effective_intervals (
    tenant_id, price_group_id, definition_revision_id, schedule_catalog_revision,
    effective_from, effective_to, action_invocation_id, acting_principal_id, reason
  ) VALUES (
    p_tenant_id, v_price_group_id, v_definition_revision_id, v_accepted,
    (p_input->>'effectiveFrom')::timestamptz, v_effective_to,
    (p_input->>'actionInvocationId')::uuid, (p_input->>'actingPrincipalId')::uuid, p_input->>'reason'
  );
  FOR v_contract IN SELECT value FROM jsonb_array_elements(p_input->'compatibilityContracts') LOOP
    INSERT INTO price_group_catalog.price_group_compatibility_support (
      tenant_id, price_group_id, definition_revision_id, contract_id, contract_version,
      declared_at_catalog_revision, action_invocation_id, acting_principal_id, reason
    ) VALUES (
      p_tenant_id, v_price_group_id, v_definition_revision_id, v_contract->>'contractId',
      (v_contract->>'version')::bigint, v_accepted, (p_input->>'actionInvocationId')::uuid,
      (p_input->>'actingPrincipalId')::uuid, p_input->>'reason'
    );
  END LOOP;
  UPDATE price_group_catalog.price_groups SET current_definition_schedule_revision = v_accepted,
    business_code = CASE WHEN v_correction THEN v_business_code ELSE business_code END,
    canonical_meaning = CASE WHEN v_correction THEN v_canonical_meaning ELSE canonical_meaning END,
    active_from = CASE WHEN v_not_started THEN (p_input->>'effectiveFrom')::timestamptz ELSE active_from END
  WHERE tenant_id = p_tenant_id AND price_group_id = v_price_group_id;
  v_definition := price_group_catalog.definition_json(
    p_tenant_id, v_price_group_id, v_definition_revision_id, v_accepted
  );
  RETURN QUERY SELECT jsonb_build_object('_tag', 'accepted', 'definition', v_definition);
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION price_group_catalog.read_price_group_source_associations(p_tenant_id uuid, p_input jsonb)
RETURNS TABLE(payload jsonb) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
  PERFORM price_group_catalog.assert_operation_scope(p_tenant_id);
  IF (p_input->>'limit')::integer NOT BETWEEN 1 AND 100 OR (p_input->>'offset')::integer < 0 THEN
    RAISE EXCEPTION 'Invalid pagination' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY WITH filtered AS MATERIALIZED (
    SELECT source.* FROM price_group_catalog.price_group_source_correlations AS source
    WHERE source.tenant_id = p_tenant_id AND source.issuer = p_input->>'issuer'
      AND source.route_id = p_input->>'routeId' AND source.namespace = p_input->>'namespace'
      AND (NOT p_input ? 'recordKey' OR source.record_key = p_input->>'recordKey')
  ), page AS (
    SELECT * FROM filtered ORDER BY record_key COLLATE "C", price_group_id LIMIT (p_input->>'limit')::integer OFFSET (p_input->>'offset')::integer
  ) SELECT jsonb_build_object(
    'count',(SELECT count(*) FROM filtered),'limit',(p_input->>'limit')::integer,'offset',(p_input->>'offset')::integer,
    'associations',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'priceGroupRef',jsonb_build_object('moduleId','pricing.price-group-catalog','resourceType','pricing.price-group-catalog.price-group','tenantId',p_tenant_id,'resourceId',page.price_group_id),
      'group',jsonb_build_object(
        'businessCode',price_group.business_code,
        'catalogRevision',price_group.current_definition_schedule_revision,
        'definition',price_group_catalog.definition_json(p_tenant_id,page.price_group_id,shown.definition_revision_id,price_group.current_definition_schedule_revision),
        'lifecycle',jsonb_build_object(
          'activeFrom',to_char(price_group.active_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'retiredAt',CASE WHEN price_group.lifecycle_state = 'RETIRED' AND price_group.retired_effective_at <= statement_timestamp()
            THEN to_char(price_group.retired_effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
          'state',CASE WHEN price_group.lifecycle_state = 'RETIRED' AND price_group.retired_effective_at <= statement_timestamp()
            THEN 'RETIRED' ELSE 'ACTIVE' END),
        'meaningFingerprint',price_group.meaning_fingerprint
      ) || coalesce((
        SELECT jsonb_build_object('upcoming',price_group_catalog.definition_json(p_tenant_id,page.price_group_id,later.definition_revision_id,price_group.current_definition_schedule_revision))
        FROM price_group_catalog.price_group_definition_effective_intervals AS later
        WHERE later.tenant_id = p_tenant_id AND later.price_group_id = page.price_group_id
          AND later.schedule_catalog_revision = price_group.current_definition_schedule_revision
          AND later.effective_from > statement_timestamp()
          AND later.definition_revision_id <> shown.definition_revision_id
        ORDER BY later.effective_from DESC LIMIT 1
      ),'{}'::jsonb),
      'sourceCorrelation',jsonb_build_object('issuer',page.issuer,'routeId',page.route_id,'namespace',page.namespace,'recordKey',page.record_key,'mappingVersion',page.mapping_version)
    ) ORDER BY page.record_key COLLATE "C", page.price_group_id)
    FROM page
    JOIN price_group_catalog.price_groups AS price_group
      ON price_group.tenant_id = p_tenant_id AND price_group.price_group_id = page.price_group_id
    CROSS JOIN LATERAL (
      -- In effect now; otherwise the terminal one of a retired group, or the first one still ahead.
      SELECT interval.definition_revision_id
        FROM price_group_catalog.price_group_definition_effective_intervals AS interval
       WHERE interval.tenant_id = p_tenant_id AND interval.price_group_id = page.price_group_id
         AND interval.schedule_catalog_revision = price_group.current_definition_schedule_revision
       ORDER BY
         (interval.effective_from <= statement_timestamp()
           AND (interval.effective_to IS NULL OR statement_timestamp() < interval.effective_to)) DESC,
         (interval.effective_from <= statement_timestamp()) DESC,
         CASE WHEN interval.effective_from <= statement_timestamp() THEN interval.effective_from END DESC,
         interval.effective_from
       LIMIT 1
    ) AS shown),'[]'::jsonb));
END $function$;
