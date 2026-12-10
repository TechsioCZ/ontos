-- #327: forward correction of the Customer Profile reconciliation routines.
--  * The owner catalog is the ten approved owners; Customer Currency Preference is Later-only (#258).
--  * An open case no longer deadlocks: explicit in-case transitions revoke the retiring profiles' Retail Portal
--    bindings, record the address decision and end their Payment Terms; finalization archives them. Ordinary
--    lifecycle and binding writes stay refused.
--  * A completed case stays final: retired profiles redirect, and are neither revived nor reconciled again.
--  * Every in-case ending is bound to its case: only the profile of the case's canonical subject survives, so no two
--    calls can name opposite survivors, and the writing routine checks that under the case and profile locks.
-- record_address_book_reconciliation_receipt changes its signature: it is dropped, recreated and granted again. Every
-- other replaced routine keeps its signature, so its privileges are unchanged.
CREATE FUNCTION "commerce_customer_context"."follow_customer_profile_alias"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_id uuid
) RETURNS uuid
LANGUAGE sql STABLE
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $alias$
  WITH RECURSIVE redirect(profile_id, depth) AS (
    SELECT p_profile_id, 0
    UNION ALL
    SELECT alias.canonical_profile_id, redirect.depth + 1
      FROM redirect
      JOIN customer_profile_aliases alias
        ON alias.tenant_id = p_tenant_id AND alias.legal_entity_id = p_legal_entity_id
       AND alias.alias_profile_id = redirect.profile_id
  )
  SELECT profile_id FROM redirect ORDER BY depth DESC LIMIT 1
$alias$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."follow_customer_profile_alias"(uuid,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
-- Cases still in flight may hold the retired owner. It can only be PENDING there: no receipt for it can be
-- recorded since its retirement, and a completed case's stored outcomes are never rewritten.
ALTER TABLE "commerce_customer_context"."profile_reconciliation_cases" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $retired_owner_preflight$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM "commerce_customer_context"."profile_reconciliation_cases" AS reconciliation
     CROSS JOIN jsonb_array_elements(reconciliation.owner_outcomes) AS item
     WHERE reconciliation.lifecycle<>'COMPLETED'
       AND item->>'owner'='CURRENCY_PREFERENCE' AND item->>'status'<>'PENDING'
  ) THEN
    RAISE EXCEPTION 'Cannot retire the CURRENCY_PREFERENCE owner of an open case that already holds an outcome';
  END IF;
END
$retired_owner_preflight$;
--> statement-breakpoint
UPDATE "commerce_customer_context"."profile_reconciliation_cases" AS reconciliation
   SET owner_outcomes=(
     SELECT jsonb_agg(entry.item ORDER BY entry.position)
       FROM jsonb_array_elements(reconciliation.owner_outcomes) WITH ORDINALITY AS entry(item, position)
      WHERE entry.item->>'owner'<>'CURRENCY_PREFERENCE')
 WHERE reconciliation.lifecycle<>'COMPLETED'
   AND reconciliation.owner_outcomes @> '[{"owner":"CURRENCY_PREFERENCE"}]'::jsonb;
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."profile_reconciliation_cases" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."observe_party_merge_reconciliation"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_merge_id text,
  p_domain_event_id uuid,
  p_message_id uuid,
  p_event_version bigint,
  p_occurred_at timestamptz,
  p_policy_version text,
  p_survivor_party_resource_id text,
  p_absorbed_party_resource_ids text[],
  p_initial_owner_outcomes jsonb,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text,current_event_version bigint,payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_case profile_reconciliation_cases%ROWTYPE;
  v_observation_event_version bigint;
  v_observation_domain_event_id uuid;
  v_observation_message_id uuid;
  v_observation_occurred_at timestamptz;
  v_observation_policy_version text;
  v_observation_survivor text;
  v_observation_absorbed text[];
  v_observation_actor uuid;
  v_profiles uuid[];
  v_cases jsonb;
  v_profile_refs jsonb;
  v_change text;
  v_canonicalized_profile_id uuid;
  v_case_found boolean;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF to_regclass('commerce_customer_context.party_merge_profile_observations') IS NULL THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',p_event_version,NULL::jsonb;
    RETURN;
  END IF;
  IF p_domain_event_id IS NULL OR p_message_id IS NULL OR p_actor_principal_id IS NULL
     OR p_event_version<=0 OR p_occurred_at IS NULL OR nullif(btrim(p_merge_id),'') IS NULL
     OR nullif(btrim(p_policy_version),'') IS NULL OR nullif(btrim(p_survivor_party_resource_id),'') IS NULL
     OR coalesce(cardinality(p_absorbed_party_resource_ids),0)<1
     OR array_position(p_absorbed_party_resource_ids,NULL) IS NOT NULL
     OR EXISTS (SELECT 1 FROM unnest(p_absorbed_party_resource_ids) absorbed WHERE nullif(btrim(absorbed),'') IS NULL)
     OR cardinality(p_absorbed_party_resource_ids)<>(SELECT count(DISTINCT btrim(absorbed)) FROM unnest(p_absorbed_party_resource_ids) absorbed)
     OR btrim(p_survivor_party_resource_id)=ANY(SELECT btrim(absorbed) FROM unnest(p_absorbed_party_resource_ids) absorbed)
     OR jsonb_typeof(p_initial_owner_outcomes)<>'array' OR jsonb_array_length(p_initial_owner_outcomes)<>10
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_initial_owner_outcomes) owner_outcome WHERE owner_outcome->>'status'<>'PENDING')
     OR (SELECT count(DISTINCT owner_outcome->>'owner') FROM jsonb_array_elements(p_initial_owner_outcomes) owner_outcome)<>10
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_initial_owner_outcomes) owner_outcome
        WHERE owner_outcome->>'owner' NOT IN ('PROFILE_LIFECYCLE','CUSTOMER_GROUP_MEMBERSHIP','PRICE_GROUP_ASSIGNMENT','PAYMENT_TERMS','ADDRESS_BOOK','RETAIL_PORTAL_BINDING','COUNTERPARTY_ACCESS','PURCHASE_LIMITS','APPROVAL','CONNECTOR_CORRELATION')
     )
  THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',p_event_version,NULL::jsonb; RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    p_tenant_id::text||':'||p_legal_entity_id::text||':party-merge:'||btrim(p_merge_id),0));

  SELECT observation.event_version,observation.source_domain_event_id,observation.source_message_id,
         observation.occurred_at,observation.policy_version,observation.survivor_party_resource_id,
         observation.absorbed_party_resource_ids,observation.actor_principal_id
    INTO v_observation_event_version,v_observation_domain_event_id,v_observation_message_id,
         v_observation_occurred_at,v_observation_policy_version,v_observation_survivor,
         v_observation_absorbed,v_observation_actor
    FROM party_merge_profile_observations observation
   WHERE observation.tenant_id=p_tenant_id AND observation.legal_entity_id=p_legal_entity_id
     AND observation.merge_resource_id=btrim(p_merge_id)
   ORDER BY observation.event_version DESC LIMIT 1 FOR UPDATE;
  IF FOUND AND v_observation_event_version=p_event_version THEN
    IF v_observation_domain_event_id=p_domain_event_id
       AND v_observation_message_id=p_message_id
       AND v_observation_occurred_at=p_occurred_at
       AND v_observation_policy_version=btrim(p_policy_version)
       AND v_observation_survivor=btrim(p_survivor_party_resource_id)
       AND v_observation_absorbed=ARRAY(SELECT btrim(absorbed) FROM unnest(p_absorbed_party_resource_ids) absorbed ORDER BY btrim(absorbed))
       AND v_observation_actor=p_actor_principal_id THEN
      RETURN QUERY SELECT 'DUPLICATE',v_observation_event_version,NULL::jsonb; RETURN;
    END IF;
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',v_observation_event_version,NULL::jsonb; RETURN;
  END IF;
  IF FOUND AND v_observation_event_version>p_event_version THEN
    RETURN QUERY SELECT 'OUT_OF_ORDER',v_observation_event_version,NULL::jsonb; RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM party_merge_profile_observations observation
     WHERE observation.tenant_id=p_tenant_id AND observation.legal_entity_id=p_legal_entity_id
       AND (observation.source_domain_event_id=p_domain_event_id OR observation.source_message_id=p_message_id)
  ) THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',
      coalesce(v_observation_event_version,p_event_version),NULL::jsonb; RETURN;
  END IF;

  SELECT * INTO v_case FROM profile_reconciliation_cases
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id AND merge_resource_id=btrim(p_merge_id)
   ORDER BY (lifecycle='COMPLETED'),recorded_at DESC LIMIT 1 FOR UPDATE;
  v_case_found:=FOUND;

  SELECT array_agg(DISTINCT rp.retail_customer_profile_id ORDER BY rp.retail_customer_profile_id)
    INTO v_profiles FROM retail_customer_profiles rp
   WHERE rp.tenant_id=p_tenant_id AND rp.legal_entity_id=p_legal_entity_id
     AND rp.party_resource_id=ANY(array_prepend(btrim(p_survivor_party_resource_id),ARRAY(SELECT btrim(absorbed) FROM unnest(p_absorbed_party_resource_ids) absorbed)))
     -- A profile a completed case retired is only a redirect: no later event reopens a case over it.
     AND follow_customer_profile_alias(rp.tenant_id,rp.legal_entity_id,rp.retail_customer_profile_id)
       =rp.retail_customer_profile_id;

  IF v_case_found AND v_case.lifecycle='COMPLETED' AND coalesce(cardinality(v_profiles),0)<2 THEN
    INSERT INTO party_merge_profile_observations(
      tenant_id,legal_entity_id,merge_resource_id,source_domain_event_id,source_message_id,
      event_version,occurred_at,policy_version,survivor_party_resource_id,
      absorbed_party_resource_ids,outcome,canonicalized_profile_id,actor_principal_id
    ) VALUES (
      p_tenant_id,p_legal_entity_id,btrim(p_merge_id),p_domain_event_id,p_message_id,p_event_version,
      p_occurred_at,btrim(p_policy_version),btrim(p_survivor_party_resource_id),ARRAY(SELECT btrim(absorbed) FROM unnest(p_absorbed_party_resource_ids) absorbed ORDER BY btrim(absorbed)),
      'COMPLETED_NO_CHANGE',v_case.canonical_profile_id,p_actor_principal_id
    );
    RETURN QUERY SELECT 'COMPLETED_NO_CHANGE',p_event_version,NULL::jsonb; RETURN;
  END IF;
  IF v_case_found AND v_case.lifecycle='COMPLETED' THEN
    v_case_found:=false;
  END IF;
  IF coalesce(cardinality(v_profiles),0)<2 THEN
    IF coalesce(cardinality(v_profiles),0)=1 THEN
      v_canonicalized_profile_id:=v_profiles[1];
    END IF;
    INSERT INTO party_merge_profile_observations(
      tenant_id,legal_entity_id,merge_resource_id,source_domain_event_id,source_message_id,
      event_version,occurred_at,policy_version,survivor_party_resource_id,
      absorbed_party_resource_ids,outcome,canonicalized_profile_id,actor_principal_id
    ) VALUES (
      p_tenant_id,p_legal_entity_id,btrim(p_merge_id),p_domain_event_id,p_message_id,p_event_version,
      p_occurred_at,btrim(p_policy_version),btrim(p_survivor_party_resource_id),ARRAY(SELECT btrim(absorbed) FROM unnest(p_absorbed_party_resource_ids) absorbed ORDER BY btrim(absorbed)),
      'NO_CONFLICTING_PROFILES',v_canonicalized_profile_id,p_actor_principal_id
    );
    RETURN QUERY SELECT 'NO_CONFLICTING_PROFILES',p_event_version,NULL::jsonb; RETURN;
  END IF;
  -- A binding activation holds its profile shared until it commits, so opening a case waits for it and every
  -- later one sees the case.
  PERFORM 1 FROM customer_profiles
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id AND customer_profile_id=ANY(v_profiles)
   ORDER BY customer_profile_id
     FOR UPDATE;
  IF v_case_found THEN
    IF v_case.action_invocation_id IS NOT NULL THEN
      RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',p_event_version,NULL::jsonb; RETURN;
    END IF;
    INSERT INTO profile_reconciliation_case_members(
      tenant_id,legal_entity_id,profile_reconciliation_case_id,customer_profile_id,member_position,observed_lifecycle
    ) SELECT p_tenant_id,p_legal_entity_id,v_case.profile_reconciliation_case_id,cp.customer_profile_id,
        coalesce((SELECT max(member_position)+1 FROM profile_reconciliation_case_members
          WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
            AND profile_reconciliation_case_id=v_case.profile_reconciliation_case_id),0)
          + row_number() OVER (ORDER BY cp.customer_profile_id)-1,
        cp.lifecycle
      FROM customer_profiles cp WHERE cp.tenant_id=p_tenant_id AND cp.legal_entity_id=p_legal_entity_id
        AND cp.customer_profile_id=ANY(v_profiles)
        AND NOT EXISTS (SELECT 1 FROM profile_reconciliation_case_members m
          WHERE m.tenant_id=p_tenant_id AND m.legal_entity_id=p_legal_entity_id
            AND m.profile_reconciliation_case_id=v_case.profile_reconciliation_case_id
            AND m.customer_profile_id=cp.customer_profile_id);
    UPDATE profile_reconciliation_cases SET last_processed_event_version=p_event_version,
      source_domain_event_id=p_domain_event_id,source_message_id=p_message_id,
      canonical_party_resource_id=btrim(p_survivor_party_resource_id),
      target_subject=jsonb_build_object('kind','RETAIL','partyRef',jsonb_build_object(
        'moduleId','party.registry','resourceId',btrim(p_survivor_party_resource_id),'resourceType','party.registry.party','tenantId',p_tenant_id),
        'sellingLegalEntityRef',jsonb_build_object('moduleId','core.identity','resourceId',p_legal_entity_id,'resourceType','core.identity.legal-entity','tenantId',p_tenant_id)),
      canonicalization_evidence=jsonb_build_object('evidenceKind','PARTY_OWNER_OBSERVATION','sourceOwnerModuleId','party.registry',
        'sourceDomainEventId',p_domain_event_id,'sourceMessageId',p_message_id,
        'sourceEventVersion',p_event_version::text,'policyVersion',btrim(p_policy_version),
        'observedAt',to_char(p_occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
      owner_outcomes=p_initial_owner_outcomes,lifecycle='OPEN',revision=revision+1
     WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
       AND profile_reconciliation_case_id=v_case.profile_reconciliation_case_id;
    v_change:='UPDATED';
  ELSE
    INSERT INTO profile_reconciliation_cases(
      tenant_id,legal_entity_id,profile_kind,source_profile_id,colliding_profile_id,
      canonical_party_resource_id,merge_resource_id,source_correlation_ref,trigger,target_subject,canonicalization_evidence,
      owner_outcomes,last_processed_event_version,lifecycle,revision,action_invocation_id,
      source_domain_event_id,source_message_id,actor_principal_id,reason,recorded_at
    ) VALUES (
      p_tenant_id,p_legal_entity_id,'RETAIL',v_profiles[1],v_profiles[2],btrim(p_survivor_party_resource_id),
      btrim(p_merge_id),btrim(p_merge_id),'PARTY_ALIAS',jsonb_build_object('kind','RETAIL','partyRef',jsonb_build_object(
        'moduleId','party.registry','resourceId',btrim(p_survivor_party_resource_id),'resourceType','party.registry.party','tenantId',p_tenant_id),
        'sellingLegalEntityRef',jsonb_build_object('moduleId','core.identity','resourceId',p_legal_entity_id,'resourceType','core.identity.legal-entity','tenantId',p_tenant_id)),
      jsonb_build_object('evidenceKind','PARTY_OWNER_OBSERVATION','sourceOwnerModuleId','party.registry',
        'sourceDomainEventId',p_domain_event_id,'sourceMessageId',p_message_id,
        'sourceEventVersion',p_event_version::text,'policyVersion',btrim(p_policy_version),
        'observedAt',to_char(p_occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
      p_initial_owner_outcomes,p_event_version,'OPEN',1,NULL,p_domain_event_id,p_message_id,
      p_actor_principal_id,'Party merge observed under policy '||btrim(p_policy_version),p_occurred_at
    ) RETURNING * INTO v_case;
    INSERT INTO profile_reconciliation_case_members(
      tenant_id,legal_entity_id,profile_reconciliation_case_id,customer_profile_id,member_position,observed_lifecycle
    ) SELECT p_tenant_id,p_legal_entity_id,v_case.profile_reconciliation_case_id,cp.customer_profile_id,
        row_number() OVER (ORDER BY cp.customer_profile_id)-1,cp.lifecycle
      FROM customer_profiles cp WHERE cp.tenant_id=p_tenant_id AND cp.legal_entity_id=p_legal_entity_id
        AND cp.customer_profile_id=ANY(v_profiles);
    v_change:='OPENED';
  END IF;
  INSERT INTO party_merge_profile_observations(
    tenant_id,legal_entity_id,merge_resource_id,source_domain_event_id,source_message_id,
    event_version,occurred_at,policy_version,survivor_party_resource_id,
    absorbed_party_resource_ids,outcome,canonicalized_profile_id,actor_principal_id
  ) VALUES (
    p_tenant_id,p_legal_entity_id,btrim(p_merge_id),p_domain_event_id,p_message_id,p_event_version,
    p_occurred_at,btrim(p_policy_version),btrim(p_survivor_party_resource_id),ARRAY(SELECT btrim(absorbed) FROM unnest(p_absorbed_party_resource_ids) absorbed ORDER BY btrim(absorbed)),
    'RECONCILIATIONS_OBSERVED',NULL,p_actor_principal_id
  );
  SELECT jsonb_agg(jsonb_build_object(
    'kind','RETAIL','moduleId','commerce.customer-context','resourceId',cp.customer_profile_id,
    'resourceType','commerce.customer-context.retail-customer-profile','tenantId',p_tenant_id)
    ORDER BY m.member_position) INTO v_profile_refs
   FROM profile_reconciliation_case_members m JOIN customer_profiles cp
     ON cp.tenant_id=m.tenant_id AND cp.legal_entity_id=m.legal_entity_id
    AND cp.customer_profile_id=m.customer_profile_id
   WHERE m.tenant_id=p_tenant_id AND m.legal_entity_id=p_legal_entity_id
     AND m.profile_reconciliation_case_id=v_case.profile_reconciliation_case_id;
  v_cases:=jsonb_build_array(jsonb_build_object(
    'caseRef',jsonb_build_object('moduleId','commerce.customer-context','resourceId',v_case.profile_reconciliation_case_id,'resourceType','commerce.customer-context.profile-reconciliation-case','tenantId',p_tenant_id),
    'change',v_change,'conflictingProfiles',v_profile_refs,'legalEntityId',p_legal_entity_id,
    'ownerOutcomes',v_case.owner_outcomes));
  RETURN QUERY SELECT 'RECONCILIATIONS_OBSERVED',p_event_version,jsonb_build_object('cases',v_cases);
END
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."open_profile_reconciliation"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_ids uuid[],
  p_evidence_ref text,
  p_trigger text,
  p_target_subject jsonb,
  p_canonicalization_evidence jsonb,
  p_detected_at timestamptz,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_case profile_reconciliation_cases%ROWTYPE;
  v_kind text; v_count integer; v_first uuid; v_second uuid; v_subject_id text;
  v_owner_outcomes jsonb := '[{"owner":"PROFILE_LIFECYCLE","status":"PENDING"},{"owner":"CUSTOMER_GROUP_MEMBERSHIP","status":"PENDING"},{"owner":"PRICE_GROUP_ASSIGNMENT","status":"PENDING"},{"owner":"PAYMENT_TERMS","status":"PENDING"},{"owner":"ADDRESS_BOOK","status":"PENDING"},{"owner":"RETAIL_PORTAL_BINDING","status":"PENDING"},{"owner":"COUNTERPARTY_ACCESS","status":"PENDING"},{"owner":"PURCHASE_LIMITS","status":"PENDING"},{"owner":"APPROVAL","status":"PENDING"},{"owner":"CONNECTOR_CORRELATION","status":"PENDING"}]'::jsonb;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL OR p_detected_at IS NULL
     OR nullif(btrim(p_evidence_ref),'') IS NULL OR nullif(btrim(p_reason),'') IS NULL
     OR p_trigger NOT IN ('PARTY_ALIAS','COUNTERPARTY_ALIAS','CREATE_COLLISION','IMPORT_CORRELATION')
     OR jsonb_typeof(p_target_subject)<>'object'
     OR jsonb_typeof(p_canonicalization_evidence)<>'object'
     OR coalesce(cardinality(p_profile_ids),0)<2
     OR cardinality(p_profile_ids)<>(SELECT count(DISTINCT x) FROM unnest(p_profile_ids) x) THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    p_tenant_id::text||':'||p_legal_entity_id::text||':reconciliation:'||btrim(p_evidence_ref),0));
  SELECT count(*),min(profile_kind),max(profile_kind) INTO v_count,v_kind,v_subject_id
    FROM customer_profiles WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
      AND customer_profile_id=ANY(p_profile_ids);
  IF v_count<>cardinality(p_profile_ids) THEN RETURN QUERY SELECT 'PROFILE_NOT_FOUND',NULL::jsonb; RETURN; END IF;
  IF v_kind IS DISTINCT FROM v_subject_id THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;
  IF p_target_subject->>'kind' IS DISTINCT FROM v_kind
     OR (p_trigger IN ('PARTY_ALIAS','COUNTERPARTY_ALIAS')
       AND (p_canonicalization_evidence->>'evidenceKind' IS DISTINCT FROM 'PARTY_OWNER_OBSERVATION'
         OR p_canonicalization_evidence->>'sourceOwnerModuleId' IS DISTINCT FROM 'party.registry'))
     OR (p_canonicalization_evidence->>'evidenceKind' = 'PARTY_OWNER_OBSERVATION' AND (
       nullif(btrim(p_canonicalization_evidence->>'sourceDomainEventId'),'') IS NULL
       OR nullif(btrim(p_canonicalization_evidence->>'sourceMessageId'),'') IS NULL
       OR coalesce(p_canonicalization_evidence->>'sourceEventVersion','') !~ '^[1-9][0-9]*$'))
     OR (p_canonicalization_evidence->>'evidenceKind' = 'AUTHORIZED_OPERATOR_DECISION'
       AND (p_trigger NOT IN ('CREATE_COLLISION','IMPORT_CORRELATION')
         OR nullif(btrim(p_canonicalization_evidence->>'decisionRef'),'') IS NULL))
     OR p_canonicalization_evidence->>'evidenceKind' NOT IN ('PARTY_OWNER_OBSERVATION','AUTHORIZED_OPERATOR_DECISION')
     OR nullif(btrim(p_canonicalization_evidence->>'policyVersion'),'') IS NULL
     OR nullif(btrim(p_canonicalization_evidence->>'observedAt'),'') IS NULL
     OR (v_kind='RETAIL' AND (
       p_target_subject#>>'{partyRef,tenantId}' IS DISTINCT FROM p_tenant_id::text
       OR p_target_subject#>>'{sellingLegalEntityRef,tenantId}' IS DISTINCT FROM p_tenant_id::text
       OR p_target_subject#>>'{sellingLegalEntityRef,resourceId}' IS DISTINCT FROM p_legal_entity_id::text))
     OR (v_kind='COUNTERPARTY' AND
       p_target_subject#>>'{counterpartyRef,tenantId}' IS DISTINCT FROM p_tenant_id::text)
  THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;

  SELECT * INTO v_case FROM profile_reconciliation_cases
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND source_correlation_ref=btrim(p_evidence_ref) AND lifecycle<>'COMPLETED'
   ORDER BY recorded_at LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    IF v_case.lifecycle <> 'OPEN'
       OR v_case.revision <> 1
       OR v_case.trigger IS DISTINCT FROM p_trigger
       OR v_case.action_invocation_id IS DISTINCT FROM p_action_invocation_id
       OR v_case.actor_principal_id IS DISTINCT FROM p_actor_principal_id
       OR v_case.reason IS DISTINCT FROM btrim(p_reason)
       OR v_case.target_subject IS DISTINCT FROM p_target_subject
       OR v_case.canonicalization_evidence IS DISTINCT FROM p_canonicalization_evidence
       OR v_case.recorded_at IS DISTINCT FROM p_detected_at
       OR (SELECT array_agg(m.customer_profile_id ORDER BY m.customer_profile_id)
             FROM profile_reconciliation_case_members m
            WHERE m.tenant_id=p_tenant_id AND m.legal_entity_id=p_legal_entity_id
              AND m.profile_reconciliation_case_id=v_case.profile_reconciliation_case_id)
          IS DISTINCT FROM (SELECT array_agg(profile_id ORDER BY profile_id)
                              FROM unnest(p_profile_ids) profile_id)
    THEN
      RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'RECONCILIATION_ALREADY_OPEN',jsonb_build_object(
      'caseRef',jsonb_build_object('moduleId','commerce.customer-context','resourceId',v_case.profile_reconciliation_case_id,'resourceType','commerce.customer-context.profile-reconciliation-case','tenantId',p_tenant_id),
      'outcome','RECONCILIATION_ALREADY_OPEN','revision',v_case.revision,'state','OPEN'); RETURN;
  END IF;
  -- A binding activation holds its profile shared until it commits, so opening a case waits for it and every
  -- later one sees the case.
  PERFORM 1 FROM customer_profiles
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id AND customer_profile_id=ANY(p_profile_ids)
   ORDER BY customer_profile_id
     FOR UPDATE;
  IF EXISTS (SELECT 1 FROM customer_profile_aliases WHERE tenant_id=p_tenant_id
    AND legal_entity_id=p_legal_entity_id AND alias_profile_id=ANY(p_profile_ids))
  THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;
  v_first:=p_profile_ids[1]; v_second:=p_profile_ids[2];
  v_subject_id:=CASE v_kind WHEN 'RETAIL' THEN p_target_subject#>>'{partyRef,resourceId}'
    ELSE p_target_subject#>>'{counterpartyRef,resourceId}' END;
  IF nullif(btrim(v_subject_id),'') IS NULL THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;
  INSERT INTO profile_reconciliation_cases(
    tenant_id,legal_entity_id,profile_kind,source_profile_id,colliding_profile_id,
    canonical_party_resource_id,merge_resource_id,source_correlation_ref,trigger,target_subject,canonicalization_evidence,
    owner_outcomes,last_processed_event_version,lifecycle,revision,action_invocation_id,
    actor_principal_id,reason,recorded_at
  ) VALUES (
    p_tenant_id,p_legal_entity_id,v_kind,v_first,v_second,v_subject_id,btrim(p_evidence_ref),
    btrim(p_evidence_ref),p_trigger,p_target_subject,p_canonicalization_evidence,
    v_owner_outcomes,0,'OPEN',1,p_action_invocation_id,p_actor_principal_id,btrim(p_reason),p_detected_at
  ) RETURNING * INTO v_case;
  INSERT INTO profile_reconciliation_case_members(
    tenant_id,legal_entity_id,profile_reconciliation_case_id,customer_profile_id,member_position,observed_lifecycle
  ) SELECT p_tenant_id,p_legal_entity_id,v_case.profile_reconciliation_case_id,cp.customer_profile_id,
      u.ordinality-1,cp.lifecycle
    FROM unnest(p_profile_ids) WITH ORDINALITY u(profile_id,ordinality)
    JOIN customer_profiles cp ON cp.tenant_id=p_tenant_id AND cp.legal_entity_id=p_legal_entity_id
      AND cp.customer_profile_id=u.profile_id;
  RETURN QUERY SELECT 'RECONCILIATION_OPENED',jsonb_build_object(
    'caseRef',jsonb_build_object('moduleId','commerce.customer-context','resourceId',v_case.profile_reconciliation_case_id,'resourceType','commerce.customer-context.profile-reconciliation-case','tenantId',p_tenant_id),
    'outcome','RECONCILIATION_OPENED','revision',1,'state','OPEN');
END
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."record_profile_reconciliation_owner_outcome"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_survivor_profile_id uuid,
  p_resulting_state text,
  p_owner text,
  p_status text,
  p_evidence_ref text,
  p_expected_revision integer,
  p_expected_event_version bigint,
  p_correlation_ref text,
  p_observed_at timestamptz,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_case profile_reconciliation_cases%ROWTYPE;
  v_owner_current jsonb;
  v_owner_outcomes jsonb;
  v_lifecycle text;
  v_recorded_status text;
  v_recorded_evidence_ref text;
  v_recorded_event_version bigint;
  v_recorded_case_revision integer;
  v_recorded_observed_at timestamptz;
  v_recorded_action_invocation_id uuid;
  v_recorded_actor_principal_id uuid;
  v_recorded_reason text;
  v_recorded_survivor_profile_id uuid;
  v_recorded_resulting_state text;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF to_regclass('commerce_customer_context.profile_reconciliation_owner_outcomes') IS NULL THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;
  IF p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL OR p_observed_at IS NULL
     OR p_survivor_profile_id IS NULL
     OR p_resulting_state IS NULL OR p_resulting_state NOT IN ('ACTIVE','SUSPENDED','ARCHIVED')
     OR nullif(btrim(p_correlation_ref),'') IS NULL OR nullif(btrim(p_reason),'') IS NULL
     OR p_owner NOT IN ('PROFILE_LIFECYCLE','CUSTOMER_GROUP_MEMBERSHIP','PRICE_GROUP_ASSIGNMENT','PAYMENT_TERMS','ADDRESS_BOOK','RETAIL_PORTAL_BINDING','COUNTERPARTY_ACCESS','PURCHASE_LIMITS','APPROVAL','CONNECTOR_CORRELATION')
     OR p_status NOT IN ('BLOCKED','RESOLVED','NOT_APPLICABLE')
     OR (p_status IN ('RESOLVED','NOT_APPLICABLE') AND nullif(btrim(p_evidence_ref),'') IS NULL)
  THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;

  SELECT * INTO v_case FROM profile_reconciliation_cases
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND profile_reconciliation_case_id=p_case_id FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'RECONCILIATION_NOT_FOUND',NULL::jsonb; RETURN; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM profile_reconciliation_case_members member
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id
       AND member.customer_profile_id=p_survivor_profile_id
  ) THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;

  SELECT recorded.status,recorded.evidence_ref,recorded.event_version,recorded.case_revision,
         recorded.observed_at,recorded.action_invocation_id,recorded.actor_principal_id,recorded.reason,
         recorded.survivor_profile_id,recorded.resulting_state
    INTO v_recorded_status,v_recorded_evidence_ref,v_recorded_event_version,v_recorded_case_revision,
         v_recorded_observed_at,v_recorded_action_invocation_id,v_recorded_actor_principal_id,v_recorded_reason,
         v_recorded_survivor_profile_id,v_recorded_resulting_state
    FROM profile_reconciliation_owner_outcomes recorded
     WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
       AND profile_reconciliation_case_id=p_case_id AND owner=p_owner
       AND correlation_ref=btrim(p_correlation_ref);
  IF FOUND THEN
    IF v_recorded_status IS DISTINCT FROM p_status
       OR v_recorded_evidence_ref IS DISTINCT FROM nullif(btrim(p_evidence_ref),'')
       OR v_recorded_event_version IS DISTINCT FROM p_expected_event_version
       OR v_recorded_case_revision IS DISTINCT FROM p_expected_revision+1
       OR v_recorded_observed_at IS DISTINCT FROM p_observed_at
       OR v_recorded_action_invocation_id IS DISTINCT FROM p_action_invocation_id
       OR v_recorded_actor_principal_id IS DISTINCT FROM p_actor_principal_id
       OR v_recorded_reason IS DISTINCT FROM btrim(p_reason)
       OR v_recorded_survivor_profile_id IS DISTINCT FROM p_survivor_profile_id
       OR v_recorded_resulting_state IS DISTINCT FROM p_resulting_state THEN
      RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN;
    END IF;
    RETURN QUERY SELECT 'OWNER_OUTCOME_ALREADY_RECORDED',jsonb_build_object(
      'caseRef',jsonb_build_object('moduleId','commerce.customer-context','resourceId',p_case_id,'resourceType','commerce.customer-context.profile-reconciliation-case','tenantId',p_tenant_id),
      'lastProcessedEventVersion',v_case.last_processed_event_version::text,
      'ownerOutcomes',v_case.owner_outcomes,'revision',v_case.revision,'state',v_case.lifecycle);
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM profile_reconciliation_owner_outcomes recorded
     WHERE recorded.tenant_id=p_tenant_id AND recorded.legal_entity_id=p_legal_entity_id
       AND recorded.profile_reconciliation_case_id=p_case_id
       AND recorded.event_version=v_case.last_processed_event_version
       AND (recorded.survivor_profile_id IS DISTINCT FROM p_survivor_profile_id
         OR recorded.resulting_state IS DISTINCT FROM p_resulting_state)
  ) THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;

  IF v_case.lifecycle='COMPLETED' OR v_case.revision IS DISTINCT FROM p_expected_revision
     OR v_case.last_processed_event_version IS DISTINCT FROM p_expected_event_version THEN
    RETURN QUERY SELECT 'RECONCILIATION_OUT_OF_ORDER',NULL::jsonb; RETURN;
  END IF;

  SELECT item INTO v_owner_current
    FROM jsonb_array_elements(v_case.owner_outcomes) item
   WHERE item->>'owner'=p_owner;
  IF v_owner_current IS NULL
     OR (v_owner_current->>'status' IN ('RESOLVED','NOT_APPLICABLE')
         AND (v_owner_current->>'status' IS DISTINCT FROM p_status
              OR v_owner_current->>'evidenceRef' IS DISTINCT FROM nullif(btrim(p_evidence_ref),''))) THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN;
  END IF;

  SELECT jsonb_agg(
    CASE WHEN item->>'owner'=p_owner THEN jsonb_strip_nulls(jsonb_build_object(
      'owner',p_owner,'status',p_status,'evidenceRef',nullif(btrim(p_evidence_ref),'')))
    ELSE item END ORDER BY ordinality)
    INTO v_owner_outcomes
    FROM jsonb_array_elements(v_case.owner_outcomes) WITH ORDINALITY entries(item,ordinality);

  v_lifecycle:=CASE
    WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(v_owner_outcomes) item WHERE item->>'status'='BLOCKED')
      THEN 'BLOCKED'
    WHEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_owner_outcomes) item WHERE item->>'status'='PENDING')
      THEN 'READY_TO_COMPLETE'
    ELSE 'OPEN'
  END;

  INSERT INTO profile_reconciliation_owner_outcomes(
    tenant_id,legal_entity_id,profile_reconciliation_case_id,survivor_profile_id,resulting_state,
    owner,status,evidence_ref,
    case_revision,event_version,correlation_ref,observed_at,action_invocation_id,
    actor_principal_id,reason
  ) VALUES (
    p_tenant_id,p_legal_entity_id,p_case_id,p_survivor_profile_id,p_resulting_state,
    p_owner,p_status,nullif(btrim(p_evidence_ref),''),
    v_case.revision+1,v_case.last_processed_event_version,btrim(p_correlation_ref),p_observed_at,
    p_action_invocation_id,p_actor_principal_id,btrim(p_reason)
  );
  UPDATE profile_reconciliation_cases
     SET owner_outcomes=v_owner_outcomes,lifecycle=v_lifecycle,revision=revision+1,
         reason=btrim(p_reason)
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND profile_reconciliation_case_id=p_case_id;

  RETURN QUERY SELECT 'OWNER_OUTCOME_RECORDED',jsonb_build_object(
    'caseRef',jsonb_build_object('moduleId','commerce.customer-context','resourceId',p_case_id,'resourceType','commerce.customer-context.profile-reconciliation-case','tenantId',p_tenant_id),
    'lastProcessedEventVersion',v_case.last_processed_event_version::text,
    'ownerOutcomes',v_owner_outcomes,'revision',v_case.revision+1,'state',v_lifecycle);
END
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."resolve_profile_reconciliation"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_survivor_profile_id uuid,
  p_expected_revision integer,
  p_expected_event_version bigint,
  p_owner_outcomes jsonb,
  p_resulting_state text,
  p_effective_at timestamptz,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_case profile_reconciliation_cases%ROWTYPE;
  v_profile_kind text;
  v_loser record;
  v_survivor customer_profiles%ROWTYPE;
  v_blockers jsonb;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  SELECT * INTO v_case FROM profile_reconciliation_cases
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND profile_reconciliation_case_id=p_case_id FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'RECONCILIATION_NOT_FOUND',NULL::jsonb; RETURN; END IF;
  IF v_case.lifecycle='COMPLETED' OR v_case.revision IS DISTINCT FROM p_expected_revision
     OR v_case.last_processed_event_version IS DISTINCT FROM p_expected_event_version THEN
    RETURN QUERY SELECT 'RECONCILIATION_OUT_OF_ORDER',NULL::jsonb; RETURN;
  END IF;
  IF p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL OR p_effective_at IS NULL
     OR nullif(btrim(p_reason),'') IS NULL OR p_resulting_state NOT IN ('ACTIVE','SUSPENDED','ARCHIVED')
     OR jsonb_typeof(p_owner_outcomes)<>'array' OR jsonb_array_length(p_owner_outcomes)<>10
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_owner_outcomes) desired
        WHERE desired->>'status' NOT IN ('RESOLVED','NOT_APPLICABLE')
          OR NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(v_case.owner_outcomes) durable
             WHERE durable->>'owner'=desired->>'owner'
               AND durable->>'status'=desired->>'status'
          )
     )
     OR (SELECT count(DISTINCT desired->>'owner') FROM jsonb_array_elements(p_owner_outcomes) desired)<>10
     OR (SELECT count(*) FROM profile_reconciliation_owner_outcomes receipt
          WHERE receipt.tenant_id=p_tenant_id AND receipt.legal_entity_id=p_legal_entity_id
            AND receipt.profile_reconciliation_case_id=p_case_id
            AND receipt.event_version=p_expected_event_version
            AND receipt.survivor_profile_id=p_survivor_profile_id
            AND receipt.resulting_state=p_resulting_state
            AND receipt.status IN ('RESOLVED','NOT_APPLICABLE'))<>10
     OR NOT EXISTS (SELECT 1 FROM profile_reconciliation_case_members WHERE tenant_id=p_tenant_id
       AND legal_entity_id=p_legal_entity_id AND profile_reconciliation_case_id=p_case_id
       AND customer_profile_id=p_survivor_profile_id)
     OR v_case.lifecycle<>'READY_TO_COMPLETE'
     OR jsonb_typeof(v_case.owner_outcomes)<>'array'
     OR jsonb_array_length(v_case.owner_outcomes)<>10
     OR (SELECT count(DISTINCT item->>'owner') FROM jsonb_array_elements(v_case.owner_outcomes) item)<>10
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_case.owner_outcomes) item
       WHERE item->>'owner' NOT IN ('PROFILE_LIFECYCLE','CUSTOMER_GROUP_MEMBERSHIP','PRICE_GROUP_ASSIGNMENT','PAYMENT_TERMS','ADDRESS_BOOK','RETAIL_PORTAL_BINDING','COUNTERPARTY_ACCESS','PURCHASE_LIMITS','APPROVAL','CONNECTOR_CORRELATION')
          OR item->>'status' NOT IN ('RESOLVED','NOT_APPLICABLE')
          OR nullif(btrim(item->>'evidenceRef'),'') IS NULL)
  THEN RETURN QUERY SELECT 'RECONCILIATION_INCOMPLETE',NULL::jsonb; RETURN; END IF;

  FOR v_loser IN
    SELECT m.customer_profile_id
      FROM profile_reconciliation_case_members m
     WHERE m.tenant_id=p_tenant_id AND m.legal_entity_id=p_legal_entity_id
       AND m.profile_reconciliation_case_id=p_case_id
     ORDER BY m.customer_profile_id
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(
      p_tenant_id::text||':'||p_legal_entity_id::text||':profile-alias:'||v_loser.customer_profile_id::text,0));
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM customer_profile_aliases a
     WHERE a.tenant_id=p_tenant_id AND a.legal_entity_id=p_legal_entity_id
       AND (
         (a.alias_profile_id=p_survivor_profile_id)
         OR a.alias_profile_id IN (
           SELECT m.customer_profile_id FROM profile_reconciliation_case_members m
            WHERE m.tenant_id=p_tenant_id AND m.legal_entity_id=p_legal_entity_id
              AND m.profile_reconciliation_case_id=p_case_id
              AND m.customer_profile_id<>p_survivor_profile_id
         )
       )
  ) THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;

  -- A receipt can be older than this transaction, and not every owner refuses writes while the case is open.
  -- Nothing Current may be stranded on a profile this finalization retires.
  PERFORM 1
    FROM profile_reconciliation_case_members m JOIN customer_profiles cp
      ON cp.tenant_id=m.tenant_id AND cp.legal_entity_id=m.legal_entity_id
     AND cp.customer_profile_id=m.customer_profile_id
   WHERE m.tenant_id=p_tenant_id AND m.legal_entity_id=p_legal_entity_id
     AND m.profile_reconciliation_case_id=p_case_id
   ORDER BY m.member_position
     FOR UPDATE OF cp;
  SELECT blockers.payload INTO v_blockers FROM list_profile_reconciliation_blockers(
    p_tenant_id,p_legal_entity_id,p_case_id,p_survivor_profile_id,p_effective_at) AS blockers;
  IF jsonb_array_length(v_blockers)>0 THEN
    RETURN QUERY SELECT 'RECONCILIATION_BLOCKED',NULL::jsonb; RETURN;
  END IF;

  SELECT * INTO v_survivor FROM customer_profiles WHERE tenant_id=p_tenant_id
    AND legal_entity_id=p_legal_entity_id AND customer_profile_id=p_survivor_profile_id FOR UPDATE;
  v_profile_kind:=v_survivor.profile_kind;
  IF v_survivor.lifecycle<>p_resulting_state THEN
    UPDATE customer_profiles SET lifecycle=p_resulting_state,revision=revision+1,updated_at=clock_timestamp()
     WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id AND customer_profile_id=p_survivor_profile_id;
    INSERT INTO customer_profile_lifecycle_history(
      tenant_id,legal_entity_id,customer_profile_id,revision,from_lifecycle,to_lifecycle,recorded_at,
      action_invocation_id,actor_principal_id,reason
    ) VALUES (p_tenant_id,p_legal_entity_id,p_survivor_profile_id,v_survivor.revision+1,
      v_survivor.lifecycle,p_resulting_state,p_effective_at,p_action_invocation_id,p_actor_principal_id,btrim(p_reason));
  END IF;
  FOR v_loser IN
    SELECT cp.* FROM profile_reconciliation_case_members m JOIN customer_profiles cp
      ON cp.tenant_id=m.tenant_id AND cp.legal_entity_id=m.legal_entity_id
     AND cp.customer_profile_id=m.customer_profile_id
     WHERE m.tenant_id=p_tenant_id AND m.legal_entity_id=p_legal_entity_id
       AND m.profile_reconciliation_case_id=p_case_id AND m.customer_profile_id<>p_survivor_profile_id
     FOR UPDATE OF cp
  LOOP
    IF v_loser.lifecycle<>'ARCHIVED' THEN
      UPDATE customer_profiles SET lifecycle='ARCHIVED',revision=revision+1,updated_at=clock_timestamp()
       WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
         AND customer_profile_id=v_loser.customer_profile_id;
      INSERT INTO customer_profile_lifecycle_history(
        tenant_id,legal_entity_id,customer_profile_id,revision,from_lifecycle,to_lifecycle,recorded_at,
        action_invocation_id,actor_principal_id,reason
      ) VALUES (p_tenant_id,p_legal_entity_id,v_loser.customer_profile_id,v_loser.revision+1,
        v_loser.lifecycle,'ARCHIVED',p_effective_at,p_action_invocation_id,p_actor_principal_id,btrim(p_reason));
    END IF;
    INSERT INTO customer_profile_aliases(
      tenant_id,legal_entity_id,alias_profile_id,canonical_profile_id,profile_reconciliation_case_id,
      recorded_at,action_invocation_id,actor_principal_id,reason
    ) VALUES (p_tenant_id,p_legal_entity_id,v_loser.customer_profile_id,p_survivor_profile_id,p_case_id,
      p_effective_at,p_action_invocation_id,p_actor_principal_id,btrim(p_reason));
  END LOOP;
  UPDATE profile_reconciliation_cases SET lifecycle='COMPLETED',resolution_kind='SELECT_CANONICAL',
    canonical_profile_id=p_survivor_profile_id,resulting_state=p_resulting_state,
    revision=revision+1,resolved_at=p_effective_at,reason=btrim(p_reason)
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND profile_reconciliation_case_id=p_case_id;
  RETURN QUERY SELECT 'RECONCILIATION_RESOLVED',jsonb_build_object(
    'caseRef',jsonb_build_object('moduleId','commerce.customer-context','resourceId',p_case_id,'resourceType','commerce.customer-context.profile-reconciliation-case','tenantId',p_tenant_id),
    'outcome','RECONCILIATION_RESOLVED','revision',v_case.revision+1,'state','COMPLETED',
    'survivorProfileRef',jsonb_build_object('kind',v_profile_kind,'moduleId','commerce.customer-context','resourceId',p_survivor_profile_id,'resourceType',CASE v_profile_kind WHEN 'RETAIL' THEN 'commerce.customer-context.retail-customer-profile' ELSE 'commerce.customer-context.counterparty-purchasing-profile' END,'tenantId',p_tenant_id));
END
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."reconcile_profile_reconciliation_owner"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_owner text,
  p_survivor_profile_id uuid,
  p_resulting_state text,
  p_desired_status text,
  p_expected_revision integer,
  p_expected_event_version bigint,
  p_effective_at timestamptz,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text,payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_case profile_reconciliation_cases%ROWTYPE;
  v_status text;
  v_evidence_ref text;
  v_existing_status text;
  v_existing_evidence_ref text;
  v_existing_correlation_ref text;
  v_existing_event_version bigint;
  v_existing_survivor_profile_id uuid;
  v_existing_resulting_state text;
  v_has_existing boolean := false;
  v_total_count integer := 0;
  v_survivor_count integer := 0;
  v_loser_count integer := 0;
  v_lifecycle_mismatches integer := 0;
  v_provenance_ref text;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);

  -- APPROVAL and CONNECTOR_CORRELATION deliberately remain external owner capabilities.  They
  -- are returned as OWNER_UNAVAILABLE here and become the exact typed UNAVAILABLE result in the
  -- application adapter; this routine must never synthesize evidence for either owner.
  IF p_case_id IS NULL OR p_survivor_profile_id IS NULL OR p_owner IS NULL
     OR p_owner NOT IN (
       'PROFILE_LIFECYCLE','CUSTOMER_GROUP_MEMBERSHIP','PRICE_GROUP_ASSIGNMENT',
       'PAYMENT_TERMS','ADDRESS_BOOK','RETAIL_PORTAL_BINDING',
       'COUNTERPARTY_ACCESS','PURCHASE_LIMITS','APPROVAL','CONNECTOR_CORRELATION'
     )
     OR p_resulting_state IS NULL OR p_resulting_state NOT IN ('ACTIVE','SUSPENDED','ARCHIVED')
     OR p_desired_status IS NULL OR p_desired_status NOT IN ('RESOLVED','NOT_APPLICABLE')
     OR p_expected_revision IS NULL OR p_expected_event_version IS NULL
     OR p_effective_at IS NULL OR nullif(btrim(p_reason),'') IS NULL
     OR p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL THEN
    RETURN QUERY SELECT 'OWNER_UNAVAILABLE',NULL::jsonb;
    RETURN;
  END IF;
  IF p_owner IN ('APPROVAL','CONNECTOR_CORRELATION') THEN
    RETURN QUERY SELECT 'OWNER_UNAVAILABLE',NULL::jsonb;
    RETURN;
  END IF;

  SELECT * INTO v_case FROM profile_reconciliation_cases
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND profile_reconciliation_case_id=p_case_id
   FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (
       SELECT 1 FROM profile_reconciliation_case_members member
        WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
          AND member.profile_reconciliation_case_id=p_case_id
          AND member.customer_profile_id=p_survivor_profile_id
     ) THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;

  -- The owner receipt is also a proof of the exact canonical target selected for this case.  Do
  -- not let a malformed or cross-scope target become evidence merely because owner-local facts
  -- happen to be empty.
  IF v_case.profile_kind NOT IN ('RETAIL','COUNTERPARTY')
     OR nullif(btrim(v_case.source_correlation_ref),'') IS NULL
     OR jsonb_typeof(v_case.target_subject) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_case.canonicalization_evidence) IS DISTINCT FROM 'object'
     OR nullif(btrim(v_case.canonicalization_evidence->>'evidenceKind'),'') IS NULL
     OR v_case.canonicalization_evidence->>'evidenceKind' NOT IN ('PARTY_OWNER_OBSERVATION','AUTHORIZED_OPERATOR_DECISION')
     OR (v_case.canonicalization_evidence->>'evidenceKind'='AUTHORIZED_OPERATOR_DECISION'
       AND nullif(btrim(v_case.canonicalization_evidence->>'decisionRef'),'') IS NULL)
     OR (v_case.canonicalization_evidence->>'evidenceKind'='PARTY_OWNER_OBSERVATION'
       AND (v_case.canonicalization_evidence->>'sourceOwnerModuleId' IS DISTINCT FROM 'party.registry'
         OR nullif(btrim(v_case.canonicalization_evidence->>'sourceDomainEventId'),'') IS NULL
         OR nullif(btrim(v_case.canonicalization_evidence->>'sourceMessageId'),'') IS NULL
         OR coalesce(v_case.canonicalization_evidence->>'sourceEventVersion','') !~ '^[1-9][0-9]*$'))
     OR nullif(btrim(v_case.canonicalization_evidence->>'policyVersion'),'') IS NULL
     OR nullif(btrim(v_case.canonicalization_evidence->>'observedAt'),'') IS NULL
     OR v_case.target_subject->>'kind' IS DISTINCT FROM v_case.profile_kind
     OR (
       v_case.profile_kind='RETAIL'
       AND (
         v_case.target_subject->'partyRef'->>'moduleId' IS DISTINCT FROM 'party.registry'
         OR v_case.target_subject->'partyRef'->>'resourceType' IS DISTINCT FROM 'party.registry.party'
         OR v_case.target_subject->'partyRef'->>'resourceId' IS DISTINCT FROM v_case.canonical_party_resource_id
         OR v_case.target_subject->'partyRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text
         OR v_case.target_subject->'sellingLegalEntityRef'->>'moduleId' IS DISTINCT FROM 'core.identity'
         OR v_case.target_subject->'sellingLegalEntityRef'->>'resourceType' IS DISTINCT FROM 'core.identity.legal-entity'
         OR v_case.target_subject->'sellingLegalEntityRef'->>'resourceId' IS DISTINCT FROM p_legal_entity_id::text
         OR v_case.target_subject->'sellingLegalEntityRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text
         OR NOT EXISTS (
           SELECT 1
             FROM retail_customer_profiles retail
            WHERE retail.tenant_id=p_tenant_id AND retail.legal_entity_id=p_legal_entity_id
              AND retail.retail_customer_profile_id=p_survivor_profile_id
              AND retail.party_resource_id=v_case.canonical_party_resource_id
         )
       )
     )
     OR (
       v_case.profile_kind='COUNTERPARTY'
       AND (
         v_case.target_subject->'counterpartyRef'->>'moduleId' IS DISTINCT FROM 'party.registry'
         OR v_case.target_subject->'counterpartyRef'->>'resourceType' IS DISTINCT FROM 'party.registry.counterparty'
         OR v_case.target_subject->'counterpartyRef'->>'resourceId' IS DISTINCT FROM v_case.canonical_party_resource_id
         OR v_case.target_subject->'counterpartyRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text
         OR NOT EXISTS (
           SELECT 1
             FROM counterparty_purchasing_profiles counterparty
            WHERE counterparty.tenant_id=p_tenant_id AND counterparty.legal_entity_id=p_legal_entity_id
              AND counterparty.counterparty_purchasing_profile_id=p_survivor_profile_id
              AND counterparty.counterparty_resource_id=v_case.canonical_party_resource_id
         )
       )
     ) THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;

  -- Lock every profile participating in the case before reading any owner projection.  The
  -- profile transition/Resolve routines use the same lock order, making retries deterministic.
  PERFORM 1
    FROM profile_reconciliation_case_members member
    JOIN customer_profiles profile
      ON profile.tenant_id=member.tenant_id AND profile.legal_entity_id=member.legal_entity_id
     AND profile.customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id
   ORDER BY member.member_position
   FOR UPDATE OF profile;

  SELECT recorded.status,recorded.evidence_ref,recorded.correlation_ref,recorded.event_version,
         recorded.survivor_profile_id,recorded.resulting_state
    INTO v_existing_status,v_existing_evidence_ref,v_existing_correlation_ref,v_existing_event_version,
         v_existing_survivor_profile_id,v_existing_resulting_state
    FROM profile_reconciliation_owner_outcomes recorded
   WHERE recorded.tenant_id=p_tenant_id AND recorded.legal_entity_id=p_legal_entity_id
     AND recorded.profile_reconciliation_case_id=p_case_id AND recorded.owner=p_owner
     AND recorded.status IN ('RESOLVED','NOT_APPLICABLE')
     AND recorded.event_version=v_case.last_processed_event_version
   ORDER BY recorded.case_revision DESC
   LIMIT 1;
  v_has_existing:=FOUND;

  IF NOT v_has_existing AND (v_case.lifecycle='COMPLETED'
     OR v_case.revision IS DISTINCT FROM p_expected_revision
     OR v_case.last_processed_event_version IS DISTINCT FROM p_expected_event_version) THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;

  IF p_owner='PROFILE_LIFECYCLE' THEN
    -- Finalization is the one in-case lifecycle transition: it applies the survivor state and archives every
    -- other member atomically, so nothing has to be archived beforehand. It may keep or narrow the survivor
    -- state; reactivation stays with its own governed Action.
    SELECT count(*) INTO v_lifecycle_mismatches
      FROM customer_profiles profile
     WHERE profile.tenant_id=p_tenant_id AND profile.legal_entity_id=p_legal_entity_id
       AND profile.customer_profile_id=p_survivor_profile_id
       AND NOT (profile.lifecycle=p_resulting_state
         OR (profile.lifecycle='ACTIVE' AND p_resulting_state IN ('SUSPENDED','ARCHIVED'))
         OR (profile.lifecycle='SUSPENDED' AND p_resulting_state='ARCHIVED'));
    IF v_lifecycle_mismatches<>0 THEN
      RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
      RETURN;
    END IF;
    v_status:='RESOLVED';

  ELSIF p_owner='RETAIL_PORTAL_BINDING' THEN
    IF v_case.profile_kind<>'RETAIL' THEN
      v_status:='NOT_APPLICABLE';
    ELSE
      PERFORM 1
        FROM profile_reconciliation_case_members member
        JOIN retail_portal_profile_bindings binding
          ON binding.tenant_id=member.tenant_id AND binding.legal_entity_id=member.legal_entity_id
         AND binding.retail_customer_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id
       ORDER BY member.member_position, binding.revision
       FOR UPDATE OF binding;
      -- The survivor keeps its own bindings; those of every other member are retired first, by explicit decision.
      SELECT count(*), count(*) FILTER (WHERE binding.retail_customer_profile_id<>p_survivor_profile_id)
        INTO v_total_count, v_loser_count
        FROM profile_reconciliation_case_members member
        JOIN retail_portal_profile_bindings binding
          ON binding.tenant_id=member.tenant_id AND binding.legal_entity_id=member.legal_entity_id
         AND binding.retail_customer_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id AND binding.lifecycle='ACTIVE';
      IF v_loser_count<>0 THEN
        RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
        RETURN;
      END IF;
      v_status:=CASE WHEN v_total_count=0 THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;
    END IF;

  ELSIF p_owner='CUSTOMER_GROUP_MEMBERSHIP' THEN
    PERFORM 1
      FROM profile_reconciliation_case_members member
      JOIN customer_group_memberships membership
        ON membership.tenant_id=member.tenant_id AND membership.legal_entity_id=member.legal_entity_id
       AND membership.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id
     ORDER BY member.member_position, membership.revision
     FOR UPDATE OF membership;
    SELECT count(*) FILTER (WHERE membership.lifecycle='ACTIVE' AND membership.effective_to IS NULL),
           count(*) FILTER (WHERE membership.lifecycle='ACTIVE' AND membership.effective_to IS NULL
                             AND membership.customer_profile_id<>p_survivor_profile_id)
      INTO v_total_count,v_loser_count
      FROM profile_reconciliation_case_members member
      JOIN customer_group_memberships membership
        ON membership.tenant_id=member.tenant_id AND membership.legal_entity_id=member.legal_entity_id
       AND membership.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id;
    IF v_loser_count<>0 THEN
      RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
      RETURN;
    END IF;
    v_status:=CASE WHEN v_total_count=0 THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;

  ELSIF p_owner='PRICE_GROUP_ASSIGNMENT' THEN
    PERFORM 1
      FROM profile_reconciliation_case_members member
      JOIN customer_price_group_assignments assignment
        ON assignment.tenant_id=member.tenant_id AND assignment.legal_entity_id=member.legal_entity_id
       AND assignment.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id
     ORDER BY member.member_position, assignment.revision
     FOR UPDATE OF assignment;
    SELECT count(*) FILTER (WHERE assignment.lifecycle='ACTIVE' AND assignment.effective_to IS NULL),
           count(*) FILTER (WHERE assignment.lifecycle='ACTIVE' AND assignment.effective_to IS NULL
                             AND assignment.customer_profile_id=p_survivor_profile_id),
           count(*) FILTER (WHERE assignment.lifecycle='ACTIVE' AND assignment.effective_to IS NULL
                             AND assignment.customer_profile_id<>p_survivor_profile_id)
      INTO v_total_count,v_survivor_count,v_loser_count
      FROM profile_reconciliation_case_members member
      JOIN customer_price_group_assignments assignment
        ON assignment.tenant_id=member.tenant_id AND assignment.legal_entity_id=member.legal_entity_id
       AND assignment.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id;
    IF v_loser_count<>0 OR v_survivor_count>1 THEN
      RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
      RETURN;
    END IF;
    v_status:=CASE WHEN v_total_count=0 THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;

  ELSIF p_owner='PAYMENT_TERMS' THEN
    -- Read the two Payment Terms projections separately.  A join between preferences and
    -- entitlements would multiply rows and could turn one valid fact into a false conflict.
    PERFORM 1
      FROM profile_reconciliation_case_members member
      JOIN customer_payment_term_entitlements entitlement
        ON entitlement.tenant_id=member.tenant_id AND entitlement.legal_entity_id=member.legal_entity_id
       AND entitlement.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id
     ORDER BY member.member_position, entitlement.revision
     FOR UPDATE OF entitlement;
    PERFORM 1
      FROM profile_reconciliation_case_members member
      JOIN customer_payment_term_preferences preference
        ON preference.tenant_id=member.tenant_id AND preference.legal_entity_id=member.legal_entity_id
       AND preference.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id
     ORDER BY member.member_position, preference.revision
     FOR UPDATE OF preference;
    SELECT count(*) FILTER (WHERE preference.lifecycle='ACTIVE' AND preference.effective_to IS NULL),
           count(*) FILTER (WHERE preference.lifecycle='ACTIVE' AND preference.effective_to IS NULL
                             AND preference.customer_profile_id=p_survivor_profile_id),
           count(*) FILTER (WHERE preference.lifecycle='ACTIVE' AND preference.effective_to IS NULL
                             AND preference.customer_profile_id<>p_survivor_profile_id)
      INTO v_total_count,v_survivor_count,v_loser_count
      FROM profile_reconciliation_case_members member
      JOIN customer_payment_term_preferences preference
        ON preference.tenant_id=member.tenant_id AND preference.legal_entity_id=member.legal_entity_id
       AND preference.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id;
    SELECT v_total_count + count(*) FILTER (WHERE entitlement.lifecycle='ACTIVE' AND entitlement.effective_to IS NULL),
           v_survivor_count + count(*) FILTER (WHERE entitlement.lifecycle='ACTIVE' AND entitlement.effective_to IS NULL
                             AND entitlement.customer_profile_id=p_survivor_profile_id),
           v_loser_count + count(*) FILTER (WHERE entitlement.lifecycle='ACTIVE' AND entitlement.effective_to IS NULL
                             AND entitlement.customer_profile_id<>p_survivor_profile_id)
      INTO v_total_count,v_survivor_count,v_loser_count
      FROM profile_reconciliation_case_members member
      JOIN customer_payment_term_entitlements entitlement
        ON entitlement.tenant_id=member.tenant_id AND entitlement.legal_entity_id=member.legal_entity_id
       AND entitlement.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id;
    IF v_loser_count<>0 OR v_survivor_count>1 THEN
      RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
      RETURN;
    END IF;
    v_status:=CASE WHEN v_total_count=0 THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;

  ELSIF p_owner='ADDRESS_BOOK' THEN
    PERFORM 1
      FROM profile_reconciliation_case_members member
      JOIN saved_addresses address
        ON address.tenant_id=member.tenant_id AND address.legal_entity_id=member.legal_entity_id
       AND address.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id
     ORDER BY member.member_position, address.revision
     FOR UPDATE OF address;
    PERFORM 1
      FROM profile_reconciliation_case_members member
      JOIN customer_address_defaults defaults
        ON defaults.tenant_id=member.tenant_id AND defaults.legal_entity_id=member.legal_entity_id
       AND defaults.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id
     ORDER BY member.member_position, defaults.revision
     FOR UPDATE OF defaults;
    SELECT count(*) FILTER (WHERE address.lifecycle='ACTIVE'),
           count(*) FILTER (WHERE address.lifecycle='ACTIVE'
                             AND address.customer_profile_id<>p_survivor_profile_id)
      INTO v_total_count,v_loser_count
      FROM profile_reconciliation_case_members member
      JOIN saved_addresses address
        ON address.tenant_id=member.tenant_id AND address.legal_entity_id=member.legal_entity_id
       AND address.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id;
    SELECT v_total_count + count(*) FILTER (WHERE defaults.lifecycle='ACTIVE' AND defaults.effective_to IS NULL),
           v_loser_count + count(*) FILTER (WHERE defaults.lifecycle='ACTIVE' AND defaults.effective_to IS NULL
                                             AND defaults.customer_profile_id<>p_survivor_profile_id)
      INTO v_total_count,v_loser_count
      FROM profile_reconciliation_case_members member
      JOIN customer_address_defaults defaults
        ON defaults.tenant_id=member.tenant_id AND defaults.legal_entity_id=member.legal_entity_id
       AND defaults.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id;
    IF v_loser_count<>0 THEN
      RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
      RETURN;
    END IF;
    v_status:=CASE WHEN v_total_count=0 THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;

  ELSIF p_owner='COUNTERPARTY_ACCESS' THEN
    IF v_case.profile_kind<>'COUNTERPARTY' THEN
      v_status:='NOT_APPLICABLE';
    ELSE
      -- COUNTERPARTY_ACCESS is an exact survivor-profile reconciliation.  We intentionally do
      -- never merge grants from the absorbed profiles: every live tuple must already belong to the
      -- selected survivor, and duplicate survivor tuples are a conflict rather than evidence to
      -- merge.  This keeps a loser grant from silently widening the survivor's authorization set.
      PERFORM 1
        FROM profile_reconciliation_case_members member
        JOIN counterparty_commerce_access_grants grant_row
          ON grant_row.tenant_id=member.tenant_id AND grant_row.legal_entity_id=member.legal_entity_id
         AND grant_row.counterparty_purchasing_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id
       ORDER BY member.member_position, grant_row.revision
       FOR UPDATE OF grant_row;
      PERFORM 1
        FROM profile_reconciliation_case_members member
        JOIN counterparty_access_invitations invitation
          ON invitation.tenant_id=member.tenant_id AND invitation.legal_entity_id=member.legal_entity_id
         AND invitation.counterparty_purchasing_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id
         AND invitation.lifecycle IN ('PENDING','CLAIMING','RECONCILIATION_REQUIRED')
       ORDER BY member.member_position, invitation.revision
       FOR UPDATE OF invitation;
      SELECT count(*) FILTER (WHERE grant_row.lifecycle IN ('PENDING_GRANT','ACTIVE','PENDING_REVOKE','RECONCILIATION_REQUIRED')),
             count(*) FILTER (WHERE grant_row.lifecycle IN ('PENDING_GRANT','ACTIVE','PENDING_REVOKE','RECONCILIATION_REQUIRED')
                               AND grant_row.counterparty_purchasing_profile_id<>p_survivor_profile_id)
        INTO v_total_count,v_loser_count
        FROM profile_reconciliation_case_members member
        JOIN counterparty_commerce_access_grants grant_row
          ON grant_row.tenant_id=member.tenant_id AND grant_row.legal_entity_id=member.legal_entity_id
         AND grant_row.counterparty_purchasing_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id;
      -- Count invitation claims independently from grants. Joining the two projections would
      -- multiply rows and effectively combine Permissions across profiles during reconciliation.
      SELECT v_total_count + count(*) FILTER (
               WHERE invitation.lifecycle IN ('PENDING','CLAIMING','RECONCILIATION_REQUIRED')
             ),
             v_loser_count + count(*) FILTER (
               WHERE invitation.lifecycle IN ('PENDING','CLAIMING','RECONCILIATION_REQUIRED')
                 AND invitation.counterparty_purchasing_profile_id<>p_survivor_profile_id
             )
        INTO v_total_count,v_loser_count
        FROM profile_reconciliation_case_members member
        JOIN counterparty_access_invitations invitation
          ON invitation.tenant_id=member.tenant_id AND invitation.legal_entity_id=member.legal_entity_id
         AND invitation.counterparty_purchasing_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id;
      IF EXISTS (
        SELECT 1
          FROM counterparty_commerce_access_grants grant_row
          JOIN profile_reconciliation_case_members member
            ON member.tenant_id=grant_row.tenant_id
           AND member.legal_entity_id=grant_row.legal_entity_id
           AND member.customer_profile_id=grant_row.counterparty_purchasing_profile_id
         WHERE grant_row.tenant_id=p_tenant_id AND grant_row.legal_entity_id=p_legal_entity_id
           AND member.profile_reconciliation_case_id=p_case_id
           AND grant_row.lifecycle IN ('PENDING_GRANT','ACTIVE','PENDING_REVOKE','RECONCILIATION_REQUIRED')
           AND grant_row.counterparty_purchasing_profile_id<>p_survivor_profile_id
      ) THEN
        RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
        RETURN;
      END IF;
      IF EXISTS (
        SELECT 1
          FROM counterparty_commerce_access_grants survivor_grant
         WHERE survivor_grant.tenant_id=p_tenant_id AND survivor_grant.legal_entity_id=p_legal_entity_id
           AND survivor_grant.counterparty_purchasing_profile_id=p_survivor_profile_id
           AND survivor_grant.lifecycle IN ('PENDING_GRANT','ACTIVE','PENDING_REVOKE','RECONCILIATION_REQUIRED')
           AND EXISTS (
             SELECT 1 FROM counterparty_commerce_access_grants duplicate_grant
              WHERE duplicate_grant.tenant_id=survivor_grant.tenant_id
                AND duplicate_grant.legal_entity_id=survivor_grant.legal_entity_id
                AND duplicate_grant.counterparty_purchasing_profile_id=p_survivor_profile_id
                AND duplicate_grant.principal_id=survivor_grant.principal_id
                AND duplicate_grant.permission_code=survivor_grant.permission_code
                AND duplicate_grant.storefront_resource_id IS NOT DISTINCT FROM survivor_grant.storefront_resource_id
                AND duplicate_grant.lifecycle IN ('PENDING_GRANT','ACTIVE','PENDING_REVOKE','RECONCILIATION_REQUIRED')
                AND duplicate_grant.counterparty_commerce_access_grant_id<>survivor_grant.counterparty_commerce_access_grant_id
           )
      ) THEN
        RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
        RETURN;
      END IF;
      IF v_loser_count<>0 THEN
        RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
        RETURN;
      END IF;
      v_status:=CASE WHEN v_total_count=0 THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;
    END IF;

  ELSIF p_owner='PURCHASE_LIMITS' THEN
    IF v_case.profile_kind<>'COUNTERPARTY' THEN
      v_status:='NOT_APPLICABLE';
    ELSE
      -- Purchase Limit mutations serialize on the Counterparty Purchasing Profile and then on
      -- the current policy row.  Take the same locks before deriving the owner receipt so a
      -- concurrent SET/CLEAR cannot change the facts between verification and recording.
      PERFORM 1
        FROM profile_reconciliation_case_members member
        JOIN counterparty_purchasing_profiles purchasing_profile
          ON purchasing_profile.tenant_id=member.tenant_id
         AND purchasing_profile.legal_entity_id=member.legal_entity_id
         AND purchasing_profile.counterparty_purchasing_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id
       ORDER BY member.member_position
       FOR UPDATE OF purchasing_profile;
      PERFORM 1
        FROM profile_reconciliation_case_members member
        JOIN counterparty_purchase_limit_defaults defaults
          ON defaults.tenant_id=member.tenant_id
         AND defaults.legal_entity_id=member.legal_entity_id
         AND defaults.counterparty_purchasing_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id
         AND defaults.is_current
       ORDER BY member.member_position, defaults.revision
       FOR UPDATE OF defaults;
      PERFORM 1
        FROM profile_reconciliation_case_members member
        JOIN principal_purchase_limit_overrides overrides
          ON overrides.tenant_id=member.tenant_id
         AND overrides.legal_entity_id=member.legal_entity_id
         AND overrides.counterparty_purchasing_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id
         AND overrides.is_current
       ORDER BY member.member_position, overrides.revision
       FOR UPDATE OF overrides;
      SELECT count(*) FILTER (WHERE defaults.is_current
                               AND defaults.policy_kind<>'CLEARED'),
             count(*) FILTER (WHERE defaults.is_current
                               AND defaults.policy_kind<>'CLEARED'
                               AND defaults.counterparty_purchasing_profile_id<>p_survivor_profile_id)
        INTO v_total_count,v_loser_count
        FROM profile_reconciliation_case_members member
        JOIN counterparty_purchase_limit_defaults defaults
          ON defaults.tenant_id=member.tenant_id AND defaults.legal_entity_id=member.legal_entity_id
         AND defaults.counterparty_purchasing_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id;
      SELECT v_total_count + count(*) FILTER (WHERE overrides.is_current
                                               AND overrides.policy_kind<>'CLEARED'),
             v_loser_count + count(*) FILTER (WHERE overrides.is_current
                                               AND overrides.policy_kind<>'CLEARED'
                                               AND overrides.counterparty_purchasing_profile_id<>p_survivor_profile_id)
        INTO v_total_count,v_loser_count
        FROM profile_reconciliation_case_members member
        JOIN principal_purchase_limit_overrides overrides
          ON overrides.tenant_id=member.tenant_id AND overrides.legal_entity_id=member.legal_entity_id
         AND overrides.counterparty_purchasing_profile_id=member.customer_profile_id
       WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
         AND member.profile_reconciliation_case_id=p_case_id;
      IF v_loser_count<>0 THEN
        RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
        RETURN;
      END IF;
      v_status:=CASE WHEN v_total_count=0 THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;
    END IF;
  END IF;

  IF v_status IS DISTINCT FROM p_desired_status THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;
  v_provenance_ref:='profile-case:v1:'||md5(
    p_tenant_id::text||':'||p_legal_entity_id::text||':'||p_case_id::text||':'||
    v_case.source_correlation_ref||':'||v_case.canonical_party_resource_id||':'||
    v_case.target_subject::text||':'||v_case.canonicalization_evidence::text
  );
  v_evidence_ref:='profile-owner:v2:'||lower(p_owner)||':'||p_case_id::text||':'||
    p_survivor_profile_id::text||':'||lower(p_resulting_state)||':'||
    v_case.last_processed_event_version::text||':'||lower(v_status)||':'||v_provenance_ref;

  IF v_has_existing THEN
    IF v_existing_status IS DISTINCT FROM v_status
       OR v_existing_evidence_ref IS DISTINCT FROM v_evidence_ref
       OR v_existing_correlation_ref IS DISTINCT FROM v_evidence_ref
       OR v_existing_event_version IS DISTINCT FROM p_expected_event_version
       OR v_existing_survivor_profile_id IS DISTINCT FROM p_survivor_profile_id
       OR v_existing_resulting_state IS DISTINCT FROM p_resulting_state THEN
      RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'VERIFIED',jsonb_build_object(
      'owner',p_owner,'status',v_existing_status,'evidenceRef',v_existing_evidence_ref,
      'correlationRef',v_existing_correlation_ref,'survivorProfileId',p_survivor_profile_id,
      'resultingState',p_resulting_state,'provenanceRef',v_provenance_ref
    );
    RETURN;
  END IF;

  RETURN QUERY SELECT 'VERIFIED',jsonb_build_object(
    'owner',p_owner,'status',v_status,'evidenceRef',v_evidence_ref,
    'correlationRef',v_evidence_ref,'survivorProfileId',p_survivor_profile_id,
    'resultingState',p_resulting_state,'provenanceRef',v_provenance_ref
  );
END
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."ensure_retail_profile"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_party_resource_id text,
  p_party_resource_revision text,
  p_attribution_kind text,
  p_effective_at timestamptz,
  p_trigger text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_profile customer_profiles%ROWTYPE;
  v_canonical_profile_ids uuid[];
  v_merge_outcome text;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  IF p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL OR p_effective_at IS NULL
     OR p_party_resource_id IS NULL OR btrim(p_party_resource_id) = ''
     OR p_attribution_kind IS NULL
     OR p_attribution_kind NOT IN ('AUTHENTICATED', 'GUEST_ACCEPTANCE', 'RECONCILED')
     OR p_trigger IS NULL
     OR p_trigger NOT IN ('AUTHORIZED_ONBOARDING', 'ENSURE_BEFORE_ORDER_ACCEPTANCE', 'GUEST_RETAIL_ATTRIBUTION')
  THEN
    RETURN QUERY SELECT 'SUBJECT_NOT_RESOLVED_OR_INVALID', NULL::jsonb;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    p_tenant_id::text || ':' || p_legal_entity_id::text || ':retail:' || btrim(p_party_resource_id), 0));

  IF EXISTS (
    SELECT 1
      FROM profile_reconciliation_cases c
     WHERE c.tenant_id=p_tenant_id AND c.legal_entity_id=p_legal_entity_id
       AND c.profile_kind='RETAIL'
       AND c.canonical_party_resource_id=btrim(p_party_resource_id)
       AND c.lifecycle<>'COMPLETED'
  ) THEN
    RETURN QUERY SELECT 'PROFILE_RECONCILIATION_REQUIRED',NULL::jsonb;
    RETURN;
  END IF;

  -- A completed case settles the observation that opened it.
  SELECT CASE WHEN observation.outcome='RECONCILIATIONS_OBSERVED' AND EXISTS (
           SELECT 1 FROM profile_reconciliation_cases settled
            WHERE settled.tenant_id=p_tenant_id AND settled.legal_entity_id=p_legal_entity_id
              AND settled.merge_resource_id=observation.merge_resource_id AND settled.lifecycle='COMPLETED'
              AND settled.last_processed_event_version>=observation.event_version)
         THEN 'COMPLETED_NO_CHANGE' ELSE observation.outcome END INTO v_merge_outcome
    FROM party_merge_profile_observations observation
   WHERE observation.tenant_id=p_tenant_id AND observation.legal_entity_id=p_legal_entity_id
     AND (observation.survivor_party_resource_id=btrim(p_party_resource_id)
       OR btrim(p_party_resource_id)=ANY(observation.absorbed_party_resource_ids))
   ORDER BY observation.event_version DESC
   LIMIT 1;
  IF FOUND AND v_merge_outcome='RECONCILIATIONS_OBSERVED' THEN
    RETURN QUERY SELECT 'PROFILE_RECONCILIATION_REQUIRED',NULL::jsonb;
    RETURN;
  END IF;

  SELECT array_agg(DISTINCT follow_customer_profile_alias(p_tenant_id,p_legal_entity_id,canonical_profile_id))
    INTO v_canonical_profile_ids
    FROM (
      SELECT c.canonical_profile_id
        FROM profile_reconciliation_cases c
       WHERE c.tenant_id=p_tenant_id AND c.legal_entity_id=p_legal_entity_id
         AND c.profile_kind='RETAIL'
         AND c.canonical_party_resource_id=btrim(p_party_resource_id)
         AND c.lifecycle='COMPLETED' AND c.canonical_profile_id IS NOT NULL
      UNION ALL
      SELECT o.canonicalized_profile_id
        FROM party_merge_profile_observations o
       WHERE o.tenant_id=p_tenant_id AND o.legal_entity_id=p_legal_entity_id
         AND (o.survivor_party_resource_id=btrim(p_party_resource_id)
           OR btrim(p_party_resource_id)=ANY(o.absorbed_party_resource_ids))
         AND o.canonicalized_profile_id IS NOT NULL
    ) canonical_mappings;
  IF coalesce(cardinality(v_canonical_profile_ids),0)>1 THEN
    RETURN QUERY SELECT 'PROFILE_RECONCILIATION_REQUIRED',NULL::jsonb; RETURN;
  END IF;

  IF coalesce(cardinality(v_canonical_profile_ids),0)=1 THEN
    SELECT cp.* INTO v_profile FROM customer_profiles cp
     WHERE cp.tenant_id=p_tenant_id AND cp.legal_entity_id=p_legal_entity_id
       AND cp.customer_profile_id=v_canonical_profile_ids[1]
     FOR UPDATE;
  ELSE
    SELECT cp.* INTO v_profile
    FROM retail_customer_profiles rp
    JOIN customer_profiles cp
      ON cp.tenant_id = rp.tenant_id
     AND cp.legal_entity_id = rp.legal_entity_id
     AND cp.customer_profile_id = follow_customer_profile_alias(rp.tenant_id, rp.legal_entity_id, rp.retail_customer_profile_id)
    WHERE rp.tenant_id = p_tenant_id
      AND rp.legal_entity_id = p_legal_entity_id
      AND rp.party_resource_id = btrim(p_party_resource_id)
    FOR UPDATE OF cp;
  END IF;

  IF FOUND THEN
    IF EXISTS (
      SELECT 1 FROM profile_reconciliation_case_members m
      JOIN profile_reconciliation_cases c
        ON c.tenant_id = m.tenant_id AND c.legal_entity_id = m.legal_entity_id
       AND c.profile_reconciliation_case_id = m.profile_reconciliation_case_id
      WHERE m.tenant_id = p_tenant_id AND m.legal_entity_id = p_legal_entity_id
        AND m.customer_profile_id = v_profile.customer_profile_id
        AND c.lifecycle <> 'COMPLETED'
    ) THEN
      RETURN QUERY SELECT 'PROFILE_RECONCILIATION_REQUIRED', NULL::jsonb;
      RETURN;
    END IF;
    RETURN QUERY SELECT
      ('PROFILE_ALREADY_EXISTS_' || v_profile.lifecycle)::text,
      jsonb_build_object(
        'outcome', 'PROFILE_ALREADY_EXISTS_' || v_profile.lifecycle,
        'profileRef', jsonb_build_object('moduleId','commerce.customer-context','resourceId',v_profile.customer_profile_id,'resourceType','commerce.customer-context.retail-customer-profile','tenantId',p_tenant_id),
        'revision', v_profile.revision,
        'state', v_profile.lifecycle
      );
    RETURN;
  END IF;

  INSERT INTO customer_profiles(tenant_id, legal_entity_id, profile_kind, lifecycle, revision)
  VALUES (p_tenant_id, p_legal_entity_id, 'RETAIL', 'ACTIVE', 1)
  RETURNING * INTO v_profile;

  INSERT INTO retail_customer_profiles(
    retail_customer_profile_id, tenant_id, legal_entity_id, party_resource_id,
    party_resource_revision, attribution_kind
  ) VALUES (
    v_profile.customer_profile_id, p_tenant_id, p_legal_entity_id, btrim(p_party_resource_id),
    nullif(btrim(p_party_resource_revision), ''), p_attribution_kind
  );

  INSERT INTO customer_profile_lifecycle_history(
    tenant_id, legal_entity_id, customer_profile_id, revision, from_lifecycle, to_lifecycle,
    recorded_at, action_invocation_id, actor_principal_id, reason
  ) VALUES (
    p_tenant_id, p_legal_entity_id, v_profile.customer_profile_id, 1, NULL, 'ACTIVE',
    p_effective_at, p_action_invocation_id, p_actor_principal_id, 'Created by ' || p_trigger
  );

  RETURN QUERY SELECT 'PROFILE_CREATED', jsonb_build_object(
    'outcome','PROFILE_CREATED',
    'profileRef',jsonb_build_object('moduleId','commerce.customer-context','resourceId',v_profile.customer_profile_id,'resourceType','commerce.customer-context.retail-customer-profile','tenantId',p_tenant_id),
    'revision',1,
    'state','ACTIVE'
  );
END
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."read_retail_profile_by_party"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_party_resource_id text
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_profile customer_profiles%ROWTYPE;
  v_case_id uuid;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  IF p_party_resource_id IS NULL OR btrim(p_party_resource_id) = '' THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND', NULL::jsonb;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM profile_reconciliation_cases c
     WHERE c.tenant_id = p_tenant_id AND c.legal_entity_id = p_legal_entity_id
       AND c.profile_kind = 'RETAIL'
       AND c.canonical_party_resource_id = btrim(p_party_resource_id)
       AND c.lifecycle <> 'COMPLETED'
  ) THEN
    RETURN QUERY SELECT 'PROFILE_RECONCILIATION_REQUIRED', NULL::jsonb;
    RETURN;
  END IF;

  SELECT cp.* INTO v_profile
    FROM retail_customer_profiles rp
    JOIN customer_profiles cp
      ON cp.tenant_id = rp.tenant_id
     AND cp.legal_entity_id = rp.legal_entity_id
     AND cp.customer_profile_id = follow_customer_profile_alias(rp.tenant_id, rp.legal_entity_id, rp.retail_customer_profile_id)
   WHERE rp.tenant_id = p_tenant_id
     AND rp.legal_entity_id = p_legal_entity_id
     AND rp.party_resource_id = btrim(p_party_resource_id);
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND', NULL::jsonb;
    RETURN;
  END IF;

  SELECT c.profile_reconciliation_case_id INTO v_case_id
    FROM profile_reconciliation_case_members m
    JOIN profile_reconciliation_cases c
      USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
   WHERE m.tenant_id = p_tenant_id AND m.legal_entity_id = p_legal_entity_id
     AND m.customer_profile_id = v_profile.customer_profile_id
     AND c.lifecycle <> 'COMPLETED'
   ORDER BY c.recorded_at
   LIMIT 1;
  IF v_case_id IS NOT NULL THEN
    RETURN QUERY SELECT 'PROFILE_RECONCILIATION_REQUIRED', NULL::jsonb;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'PROFILE_AVAILABLE', jsonb_build_object(
    'outcome', 'PROFILE_ALREADY_EXISTS_' || v_profile.lifecycle,
    'profileRef', jsonb_build_object(
      'moduleId', 'commerce.customer-context',
      'resourceId', v_profile.customer_profile_id,
      'resourceType', 'commerce.customer-context.retail-customer-profile',
      'tenantId', p_tenant_id),
    'revision', v_profile.revision,
    'state', v_profile.lifecycle
  );
END
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."transition_profile"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_id uuid,
  p_profile_kind text,
  p_expected_state text,
  p_expected_revision integer,
  p_target_state text,
  p_effective_at timestamptz,
  p_reason text,
  p_dependencies_satisfied boolean,
  p_reconfirmation_satisfied boolean,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_profile customer_profiles%ROWTYPE;
  v_canonical_profile_ids uuid[];
  v_resource_type text;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  IF p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL OR p_effective_at IS NULL
     OR p_dependencies_satisfied IS NULL OR p_reconfirmation_satisfied IS NULL
     OR nullif(btrim(p_reason), '') IS NULL THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;

  SELECT * INTO v_profile FROM customer_profiles
  WHERE tenant_id = p_tenant_id AND legal_entity_id = p_legal_entity_id
    AND customer_profile_id = p_profile_id AND profile_kind = p_profile_kind
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND', NULL::jsonb;
    RETURN;
  END IF;
  IF v_profile.lifecycle IS DISTINCT FROM p_expected_state
     OR v_profile.revision IS DISTINCT FROM p_expected_revision THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM profile_reconciliation_case_members m
    JOIN profile_reconciliation_cases c USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
    WHERE m.tenant_id = p_tenant_id AND m.legal_entity_id = p_legal_entity_id
      AND m.customer_profile_id = p_profile_id AND c.lifecycle <> 'COMPLETED'
  ) THEN
    RETURN QUERY SELECT 'PROFILE_RECONCILIATION_REQUIRED', NULL::jsonb;
    RETURN;
  END IF;
  -- A retired profile is a permanent redirect; reviving it would leave two Current profiles for one subject.
  IF follow_customer_profile_alias(p_tenant_id, p_legal_entity_id, p_profile_id) <> p_profile_id THEN
    RETURN QUERY SELECT 'INVALID_LIFECYCLE_TRANSITION', NULL::jsonb;
    RETURN;
  END IF;
  IF NOT ((p_expected_state = 'ACTIVE' AND p_target_state IN ('SUSPENDED','ARCHIVED'))
       OR (p_expected_state = 'SUSPENDED' AND p_target_state IN ('ACTIVE','ARCHIVED'))
       OR (p_expected_state = 'ARCHIVED' AND p_target_state = 'ACTIVE')) THEN
    RETURN QUERY SELECT 'INVALID_LIFECYCLE_TRANSITION', NULL::jsonb;
    RETURN;
  END IF;
  IF p_target_state = 'ACTIVE' AND (NOT p_dependencies_satisfied OR NOT p_reconfirmation_satisfied) THEN
    RETURN QUERY SELECT 'REACTIVATION_RECONFIRMATION_REQUIRED', NULL::jsonb;
    RETURN;
  END IF;

  UPDATE customer_profiles
  SET lifecycle = p_target_state, revision = revision + 1, updated_at = clock_timestamp()
  WHERE tenant_id = p_tenant_id AND legal_entity_id = p_legal_entity_id
    AND customer_profile_id = p_profile_id;
  INSERT INTO customer_profile_lifecycle_history(
    tenant_id, legal_entity_id, customer_profile_id, revision, from_lifecycle, to_lifecycle,
    recorded_at, action_invocation_id, actor_principal_id, reason
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_profile_id, v_profile.revision + 1,
    v_profile.lifecycle, p_target_state, p_effective_at, p_action_invocation_id,
    p_actor_principal_id, btrim(p_reason)
  );

  v_resource_type := CASE p_profile_kind WHEN 'RETAIL'
    THEN 'commerce.customer-context.retail-customer-profile'
    ELSE 'commerce.customer-context.counterparty-purchasing-profile' END;
  RETURN QUERY SELECT
    CASE p_target_state WHEN 'ACTIVE' THEN 'PROFILE_REACTIVATED'
      WHEN 'SUSPENDED' THEN 'PROFILE_SUSPENDED' ELSE 'PROFILE_ARCHIVED' END,
    jsonb_build_object(
      'effectiveAt', to_char(p_effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'outcome', CASE p_target_state WHEN 'ACTIVE' THEN 'PROFILE_REACTIVATED'
        WHEN 'SUSPENDED' THEN 'PROFILE_SUSPENDED' ELSE 'PROFILE_ARCHIVED' END,
      'previousState', v_profile.lifecycle,
      'profileRef', jsonb_build_object('kind',p_profile_kind,'moduleId','commerce.customer-context','resourceId',p_profile_id,'resourceType',v_resource_type,'tenantId',p_tenant_id),
      'revision', v_profile.revision + 1,
      'state', p_target_state
    );
END
$routine$;
--> statement-breakpoint
-- What a retiring profile still holds. A receipt can be older than the finalizing transaction, and not every owner
-- refuses writes while the case is open: nothing listed here may be stranded.
CREATE FUNCTION "commerce_customer_context"."list_profile_reconciliation_blockers"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_survivor_profile_id uuid,
  p_effective_at timestamptz
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  RETURN QUERY
  WITH retiring AS (
    SELECT member.customer_profile_id AS profile_id
      FROM profile_reconciliation_case_members member
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id
       AND member.customer_profile_id<>p_survivor_profile_id
  ), facts AS (
    SELECT 'CUSTOMER_GROUP_MEMBERSHIP'::text AS owner, 'CUSTOMER_GROUP_MEMBERSHIP'::text AS fact, f.customer_profile_id AS profile_id,
           f.customer_group_membership_id AS fact_id, f.revision
      FROM customer_group_memberships f JOIN retiring r ON r.profile_id=f.customer_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.lifecycle IN ('ACTIVE','ENDED')
       AND (f.effective_to IS NULL OR f.effective_to>least(p_effective_at,clock_timestamp()))
    UNION ALL
    SELECT 'PRICE_GROUP_ASSIGNMENT'::text AS owner, 'PRICE_GROUP_ASSIGNMENT'::text AS fact, f.customer_profile_id AS profile_id,
           f.customer_price_group_assignment_id AS fact_id, f.revision
      FROM customer_price_group_assignments f JOIN retiring r ON r.profile_id=f.customer_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.lifecycle IN ('ACTIVE','ENDED')
       AND (f.effective_to IS NULL OR f.effective_to>least(p_effective_at,clock_timestamp()))
    UNION ALL
    SELECT 'PAYMENT_TERMS'::text AS owner, 'PAYMENT_TERM_PREFERENCE'::text AS fact, f.customer_profile_id AS profile_id,
           f.customer_payment_term_preference_id AS fact_id, f.revision
      FROM customer_payment_term_preferences f JOIN retiring r ON r.profile_id=f.customer_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.lifecycle IN ('ACTIVE','ENDED')
       AND (f.effective_to IS NULL OR f.effective_to>least(p_effective_at,clock_timestamp()))
    UNION ALL
    SELECT 'PAYMENT_TERMS'::text AS owner, 'PAYMENT_TERM_ENTITLEMENT'::text AS fact, f.customer_profile_id AS profile_id,
           f.customer_payment_term_entitlement_id AS fact_id, f.revision
      FROM customer_payment_term_entitlements f JOIN retiring r ON r.profile_id=f.customer_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.lifecycle IN ('ACTIVE','ENDED')
       AND (f.effective_to IS NULL OR f.effective_to>least(p_effective_at,clock_timestamp()))
    UNION ALL
    SELECT 'ADDRESS_BOOK'::text AS owner, 'SAVED_ADDRESS'::text AS fact, f.customer_profile_id AS profile_id,
           f.saved_address_id AS fact_id, f.revision
      FROM saved_addresses f JOIN retiring r ON r.profile_id=f.customer_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.lifecycle='ACTIVE'
    UNION ALL
    SELECT 'ADDRESS_BOOK'::text AS owner, 'ADDRESS_DEFAULT'::text AS fact, f.customer_profile_id AS profile_id,
           f.customer_address_default_id AS fact_id, f.revision
      FROM customer_address_defaults f JOIN retiring r ON r.profile_id=f.customer_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.lifecycle='ACTIVE' AND f.effective_to IS NULL
    UNION ALL
    SELECT 'RETAIL_PORTAL_BINDING'::text AS owner, 'RETAIL_PORTAL_BINDING'::text AS fact, f.retail_customer_profile_id AS profile_id,
           f.retail_portal_profile_binding_id AS fact_id, f.revision
      FROM retail_portal_profile_bindings f JOIN retiring r ON r.profile_id=f.retail_customer_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.lifecycle='ACTIVE'
    UNION ALL
    SELECT 'COUNTERPARTY_ACCESS'::text AS owner, 'COUNTERPARTY_ACCESS_GRANT'::text AS fact, f.counterparty_purchasing_profile_id AS profile_id,
           f.counterparty_commerce_access_grant_id AS fact_id, f.revision
      FROM counterparty_commerce_access_grants f JOIN retiring r ON r.profile_id=f.counterparty_purchasing_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.lifecycle IN ('PENDING_GRANT','ACTIVE','PENDING_REVOKE','RECONCILIATION_REQUIRED')
    UNION ALL
    SELECT 'COUNTERPARTY_ACCESS'::text AS owner, 'COUNTERPARTY_ACCESS_INVITATION'::text AS fact, f.counterparty_purchasing_profile_id AS profile_id,
           f.counterparty_access_invitation_id AS fact_id, f.revision
      FROM counterparty_access_invitations f JOIN retiring r ON r.profile_id=f.counterparty_purchasing_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.lifecycle IN ('PENDING','CLAIMING','RECONCILIATION_REQUIRED')
    UNION ALL
    SELECT 'PURCHASE_LIMITS'::text AS owner, 'PURCHASE_LIMIT_DEFAULT'::text AS fact, f.counterparty_purchasing_profile_id AS profile_id,
           f.counterparty_purchase_limit_default_id AS fact_id, f.revision
      FROM counterparty_purchase_limit_defaults f JOIN retiring r ON r.profile_id=f.counterparty_purchasing_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.is_current AND f.policy_kind<>'CLEARED'
    UNION ALL
    SELECT 'PURCHASE_LIMITS'::text AS owner, 'PRINCIPAL_PURCHASE_LIMIT_OVERRIDE'::text AS fact, f.counterparty_purchasing_profile_id AS profile_id,
           f.principal_purchase_limit_override_id AS fact_id, f.revision
      FROM principal_purchase_limit_overrides f JOIN retiring r ON r.profile_id=f.counterparty_purchasing_profile_id
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.is_current AND f.policy_kind<>'CLEARED'
  )
  SELECT 'BLOCKERS'::text, coalesce(jsonb_agg(jsonb_build_object(
           'fact',facts.fact,'factId',facts.fact_id,'owner',facts.owner,'profileId',facts.profile_id,
           'revision',facts.revision) ORDER BY facts.owner,facts.fact,facts.fact_id),'[]'::jsonb)
    FROM facts;
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."list_profile_reconciliation_blockers"(uuid,uuid,uuid,uuid,timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."list_profile_reconciliation_blockers"(uuid,uuid,uuid,uuid,timestamptz) TO "ontos_runtime";
--> statement-breakpoint
-- What every in-case ending requires, held under the case and member profile locks Resolve takes in the same order: an
-- open case at the expected revision, a survivor that is the profile of the canonical subject (the only one the owner
-- verifiers accept, so opposite calls cannot both pass), a retiring member, and agreement with recorded receipts.
CREATE FUNCTION "commerce_customer_context"."admit_reconciliation_ending"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_survivor_profile_id uuid,
  p_retiring_profile_ids uuid[],
  p_expected_revision integer,
  p_expected_event_version bigint
) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $admit$
DECLARE
  v_case profile_reconciliation_cases%ROWTYPE;
BEGIN
  SELECT * INTO v_case FROM profile_reconciliation_cases
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND profile_reconciliation_case_id=p_case_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'RECONCILIATION_NOT_FOUND'; END IF;
  IF v_case.lifecycle='COMPLETED' OR v_case.revision IS DISTINCT FROM p_expected_revision
     OR v_case.last_processed_event_version IS DISTINCT FROM p_expected_event_version THEN
    RETURN 'RECONCILIATION_OUT_OF_ORDER';
  END IF;
  PERFORM 1
    FROM profile_reconciliation_case_members member
    JOIN customer_profiles profile
      ON profile.tenant_id=member.tenant_id AND profile.legal_entity_id=member.legal_entity_id
     AND profile.customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id
   ORDER BY member.member_position
     FOR UPDATE OF profile;
  IF NOT EXISTS (
       SELECT 1 FROM profile_reconciliation_case_members member
        WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
          AND member.profile_reconciliation_case_id=p_case_id
          AND member.customer_profile_id=p_survivor_profile_id
     ) OR NOT (
       EXISTS (SELECT 1 FROM retail_customer_profiles retail
                WHERE v_case.profile_kind='RETAIL' AND retail.tenant_id=p_tenant_id
                  AND retail.legal_entity_id=p_legal_entity_id
                  AND retail.retail_customer_profile_id=p_survivor_profile_id
                  AND retail.party_resource_id=v_case.canonical_party_resource_id)
       OR EXISTS (SELECT 1 FROM counterparty_purchasing_profiles counterparty
                   WHERE v_case.profile_kind='COUNTERPARTY' AND counterparty.tenant_id=p_tenant_id
                     AND counterparty.legal_entity_id=p_legal_entity_id
                     AND counterparty.counterparty_purchasing_profile_id=p_survivor_profile_id
                     AND counterparty.counterparty_resource_id=v_case.canonical_party_resource_id)
     ) OR EXISTS (
       SELECT 1 FROM unnest(p_retiring_profile_ids) retiring(profile_id)
        WHERE retiring.profile_id IS NULL OR retiring.profile_id=p_survivor_profile_id OR NOT EXISTS (
          SELECT 1 FROM profile_reconciliation_case_members member
           WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
             AND member.profile_reconciliation_case_id=p_case_id
             AND member.customer_profile_id=retiring.profile_id)
     ) OR EXISTS (
       SELECT 1 FROM profile_reconciliation_owner_outcomes receipt
        WHERE receipt.tenant_id=p_tenant_id AND receipt.legal_entity_id=p_legal_entity_id
          AND receipt.profile_reconciliation_case_id=p_case_id
          AND receipt.event_version=v_case.last_processed_event_version
          AND receipt.survivor_profile_id<>p_survivor_profile_id
     )
  THEN RETURN 'CURRENT_STATE_CONFLICT'; END IF;
  RETURN 'ADMITTED';
END
$admit$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."admit_reconciliation_ending"(uuid,uuid,uuid,uuid,uuid[],integer,bigint) FROM PUBLIC;
--> statement-breakpoint
-- The in-case binding transition: each Active binding of a retiring profile is revoked by an explicit disposition
-- naming it and its revision, and never moved. The set must be exact.
CREATE FUNCTION "commerce_customer_context"."retire_reconciliation_retail_bindings"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_survivor_profile_id uuid,
  p_expected_revision integer,
  p_expected_event_version bigint,
  p_dispositions jsonb,
  p_effective_at timestamptz,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_admission text;
  v_binding retail_portal_profile_bindings%ROWTYPE;
  v_expected jsonb;
  v_current jsonb;
  v_retired jsonb := '[]'::jsonb;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF p_case_id IS NULL OR p_survivor_profile_id IS NULL OR p_effective_at IS NULL
     OR p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL
     OR nullif(btrim(p_reason),'') IS NULL OR jsonb_typeof(p_dispositions) IS DISTINCT FROM 'array'
  THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;

  -- No retiring profile is named: every member other than the survivor retires its bindings.
  v_admission:=admit_reconciliation_ending(p_tenant_id,p_legal_entity_id,p_case_id,p_survivor_profile_id,
    ARRAY[]::uuid[],p_expected_revision,p_expected_event_version);
  IF v_admission<>'ADMITTED' THEN RETURN QUERY SELECT v_admission,NULL::jsonb; RETURN; END IF;

  PERFORM 1
    FROM profile_reconciliation_case_members member
    JOIN retail_portal_profile_bindings binding
      ON binding.tenant_id=member.tenant_id AND binding.legal_entity_id=member.legal_entity_id
     AND binding.retail_customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id AND member.customer_profile_id<>p_survivor_profile_id
   ORDER BY binding.retail_portal_profile_binding_id
     FOR UPDATE OF binding;

  SELECT coalesce(jsonb_agg(jsonb_build_array(binding.retail_portal_profile_binding_id::text,binding.revision)
           ORDER BY binding.retail_portal_profile_binding_id::text),'[]'::jsonb)
    INTO v_current
    FROM profile_reconciliation_case_members member
    JOIN retail_portal_profile_bindings binding
      ON binding.tenant_id=member.tenant_id AND binding.legal_entity_id=member.legal_entity_id
     AND binding.retail_customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id AND member.customer_profile_id<>p_survivor_profile_id
     AND binding.lifecycle='ACTIVE';
  SELECT coalesce(jsonb_agg(jsonb_build_array(lower(item->>'bindingId'),(item->>'expectedRevision')::integer)
           ORDER BY lower(item->>'bindingId')),'[]'::jsonb)
    INTO v_expected
    FROM jsonb_array_elements(p_dispositions) item;
  IF v_current='[]'::jsonb OR v_current IS DISTINCT FROM v_expected THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN;
  END IF;

  FOR v_binding IN
    SELECT binding.* FROM retail_portal_profile_bindings binding
     WHERE binding.tenant_id=p_tenant_id AND binding.legal_entity_id=p_legal_entity_id
       AND binding.retail_portal_profile_binding_id::text IN (SELECT entry->>0 FROM jsonb_array_elements(v_current) entry)
     ORDER BY binding.retail_portal_profile_binding_id
  LOOP
    UPDATE retail_portal_profile_bindings
       SET lifecycle='REVOKED',authorization_operation='revoke',authorization_state='REVOKED',
           revision=revision+1,revoked_at=p_effective_at,action_invocation_id=p_action_invocation_id,
           actor_principal_id=p_actor_principal_id,reason=btrim(p_reason),updated_at=clock_timestamp()
     WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
       AND retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id;
    INSERT INTO retail_portal_profile_binding_history(
      tenant_id,legal_entity_id,retail_portal_profile_binding_id,revision,from_lifecycle,to_lifecycle,
      effective_at,enrollment_evidence_ref,action_invocation_id,actor_principal_id,reason
    ) VALUES (p_tenant_id,p_legal_entity_id,v_binding.retail_portal_profile_binding_id,v_binding.revision+1,
      'ACTIVE','REVOKED',p_effective_at,v_binding.enrollment_evidence_ref,p_action_invocation_id,
      p_actor_principal_id,btrim(p_reason));
    v_retired:=v_retired||jsonb_build_object(
      'activationRevision',v_binding.revision,'bindingId',v_binding.retail_portal_profile_binding_id,
      'principalId',v_binding.principal_id,'profileId',v_binding.retail_customer_profile_id,
      'revision',v_binding.revision+1);
  END LOOP;
  RETURN QUERY SELECT 'RECONCILIATION_RETAIL_BINDINGS_RETIRED',jsonb_build_object('retiredBindings',v_retired);
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."retire_reconciliation_retail_bindings"(uuid,uuid,uuid,uuid,integer,bigint,jsonb,timestamptz,text,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."retire_reconciliation_retail_bindings"(uuid,uuid,uuid,uuid,integer,bigint,jsonb,timestamptz,text,uuid,uuid) TO "ontos_runtime";
--> statement-breakpoint
-- The in-case address transition: exactly the Active addresses and defaults of one retiring profile, named with their
-- revisions, are ended through the ordinary removal (which ends the defaults pointing at them). Nothing is moved.
CREATE FUNCTION "commerce_customer_context"."end_reconciliation_address_facts"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_survivor_profile_id uuid,
  p_losing_profile_id uuid,
  p_expected_revision integer,
  p_expected_event_version bigint,
  p_addresses jsonb,
  p_defaults jsonb,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_admission text;
  v_current_addresses jsonb;
  v_current_defaults jsonb;
  v_profile_kind text;
  v_counterparty_resource_id text;
  v_profile jsonb;
  v_address jsonb;
  v_result record;
  v_removed jsonb := '[]'::jsonb;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL OR nullif(btrim(p_reason),'') IS NULL
     OR jsonb_typeof(p_addresses) IS DISTINCT FROM 'array' OR jsonb_typeof(p_defaults) IS DISTINCT FROM 'array'
  THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;
  v_admission:=admit_reconciliation_ending(p_tenant_id,p_legal_entity_id,p_case_id,p_survivor_profile_id,
    ARRAY[p_losing_profile_id],p_expected_revision,p_expected_event_version);
  IF v_admission<>'ADMITTED' THEN RETURN QUERY SELECT v_admission,NULL::jsonb; RETURN; END IF;

  -- The admission holds the profile lock every address and default write takes.
  SELECT coalesce(jsonb_agg(jsonb_build_array(address.saved_address_id::text,address.revision)
           ORDER BY address.saved_address_id::text),'[]'::jsonb)
    INTO v_current_addresses
    FROM saved_addresses address
   WHERE address.tenant_id=p_tenant_id AND address.legal_entity_id=p_legal_entity_id
     AND address.customer_profile_id=p_losing_profile_id AND address.lifecycle='ACTIVE';
  SELECT coalesce(jsonb_agg(jsonb_build_array(defaults.customer_address_default_id::text,defaults.revision)
           ORDER BY defaults.customer_address_default_id::text),'[]'::jsonb)
    INTO v_current_defaults
    FROM customer_address_defaults defaults
   WHERE defaults.tenant_id=p_tenant_id AND defaults.legal_entity_id=p_legal_entity_id
     AND defaults.customer_profile_id=p_losing_profile_id AND defaults.lifecycle='ACTIVE'
     AND defaults.effective_to IS NULL;
  IF v_current_addresses='[]'::jsonb
     OR v_current_addresses IS DISTINCT FROM (
       SELECT coalesce(jsonb_agg(jsonb_build_array(lower(item->>'factId'),(item->>'expectedRevision')::integer)
                ORDER BY lower(item->>'factId')),'[]'::jsonb) FROM jsonb_array_elements(p_addresses) item)
     OR v_current_defaults IS DISTINCT FROM (
       SELECT coalesce(jsonb_agg(jsonb_build_array(lower(item->>'factId'),(item->>'expectedRevision')::integer)
                ORDER BY lower(item->>'factId')),'[]'::jsonb) FROM jsonb_array_elements(p_defaults) item)
  THEN RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT',NULL::jsonb; RETURN; END IF;

  SELECT profile.profile_kind,counterparty.counterparty_resource_id
    INTO v_profile_kind,v_counterparty_resource_id
    FROM customer_profiles profile
    LEFT JOIN counterparty_purchasing_profiles counterparty
      ON counterparty.tenant_id=profile.tenant_id AND counterparty.legal_entity_id=profile.legal_entity_id
     AND counterparty.counterparty_purchasing_profile_id=profile.customer_profile_id
   WHERE profile.tenant_id=p_tenant_id AND profile.legal_entity_id=p_legal_entity_id
     AND profile.customer_profile_id=p_losing_profile_id;
  v_profile:=jsonb_strip_nulls(jsonb_build_object(
    'kind',v_profile_kind,
    'profileRef',jsonb_build_object('moduleId','commerce.customer-context','resourceId',p_losing_profile_id,
      'resourceType',CASE v_profile_kind WHEN 'RETAIL' THEN 'commerce.customer-context.retail-customer-profile'
        ELSE 'commerce.customer-context.counterparty-purchasing-profile' END,'tenantId',p_tenant_id),
    'counterpartyRef',CASE WHEN v_counterparty_resource_id IS NOT NULL THEN
      jsonb_build_object('moduleId','party.registry','resourceId',v_counterparty_resource_id,
        'resourceType','party.registry.counterparty','tenantId',p_tenant_id) END));
  FOR v_address IN SELECT value FROM jsonb_array_elements(v_current_addresses) LOOP
    SELECT * INTO STRICT v_result FROM remove_saved_address(p_tenant_id,p_legal_entity_id,p_losing_profile_id::text,
      v_profile_kind,v_counterparty_resource_id,v_address->>0,(v_address->>1)::integer,btrim(p_reason),
      p_actor_principal_id,p_action_invocation_id);
    IF v_result.outcome<>'REMOVED' THEN
      RAISE EXCEPTION 'A locked retiring Saved Address could not be removed: %', v_result.outcome;
    END IF;
    v_removed:=v_removed||jsonb_build_object('clearedDefaults',to_jsonb(v_result.cleared_purposes),
      'profile',v_profile,'revision',v_result.revision,'savedAddressRef',jsonb_build_object(
        'moduleId','commerce.customer-context','resourceId',v_address->>0,
        'resourceType','commerce.customer-context.saved-address','tenantId',p_tenant_id));
  END LOOP;
  RETURN QUERY SELECT 'RECONCILIATION_ADDRESS_FACTS_ENDED',jsonb_build_object('removed',v_removed);
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."end_reconciliation_address_facts"(uuid,uuid,uuid,uuid,uuid,integer,bigint,jsonb,jsonb,text,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."end_reconciliation_address_facts"(uuid,uuid,uuid,uuid,uuid,integer,bigint,jsonb,jsonb,text,uuid,uuid) TO "ontos_runtime";
--> statement-breakpoint
-- A binding activation reads the profile's state and open cases under the profile lock.
CREATE OR REPLACE FUNCTION "commerce_customer_context"."mutate_retail_portal_binding"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_id uuid,
  p_principal_id uuid,
  p_auth_binding_id uuid,
  p_enrollment_evidence_ref text,
  p_expected_state text,
  p_expected_revision integer,
  p_operation text,
  p_effective_at timestamptz,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_binding retail_portal_profile_bindings%ROWTYPE;
  v_profile_state text;
  v_next_state text;
  v_next_revision integer;
  v_existing boolean := false;
  v_effective_at timestamptz;
  v_previous_state text;
  v_idempotent boolean := false;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  IF p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL OR p_auth_binding_id IS NULL
     OR p_profile_id IS NULL OR p_principal_id IS NULL OR p_effective_at IS NULL
     OR nullif(btrim(p_enrollment_evidence_ref), '') IS NULL OR nullif(btrim(p_reason), '') IS NULL
     OR p_operation IS NULL OR p_operation NOT IN ('BIND','RECOVER','REVOKE') THEN
    RETURN QUERY SELECT 'ENROLLMENT_EVIDENCE_INSUFFICIENT', NULL::jsonb;
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    p_tenant_id::text || ':' || p_legal_entity_id::text || ':binding:' ||
    p_profile_id::text || ':' || p_principal_id::text, 0));

  -- An activation holds its profile shared until it commits: opening a case takes the row FOR UPDATE, so each sees the
  -- other. A REVOKE only removes rights, and locking here would invert the binding-then-profile order of other Actions.
  IF p_operation IN ('BIND','RECOVER') THEN
    PERFORM 1 FROM customer_profiles
     WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id AND customer_profile_id=p_profile_id
       FOR SHARE;
  END IF;

  SELECT cp.lifecycle INTO v_profile_state
    FROM retail_customer_profiles rp
    JOIN customer_profiles cp
      ON cp.tenant_id=rp.tenant_id AND cp.legal_entity_id=rp.legal_entity_id
     AND cp.customer_profile_id=rp.retail_customer_profile_id
   WHERE rp.tenant_id=p_tenant_id AND rp.legal_entity_id=p_legal_entity_id
     AND rp.retail_customer_profile_id=p_profile_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND', NULL::jsonb;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1
      FROM profile_reconciliation_case_members member
      JOIN profile_reconciliation_cases reconciliation
        USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.customer_profile_id=p_profile_id AND reconciliation.lifecycle<>'COMPLETED'
  ) THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;
  IF p_operation IN ('BIND','RECOVER') AND v_profile_state <> 'ACTIVE' THEN
    RETURN QUERY SELECT 'PROFILE_NOT_ACTIVE', NULL::jsonb;
    RETURN;
  END IF;

  SELECT * INTO v_binding
    FROM retail_portal_profile_bindings
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND retail_customer_profile_id=p_profile_id AND principal_id=p_principal_id
  ORDER BY revision DESC, created_at DESC
  LIMIT 1
  FOR UPDATE;
  v_existing := FOUND;

  IF v_existing
     AND p_operation <> 'BIND'
     AND v_binding.action_invocation_id = p_action_invocation_id
     AND v_binding.auth_binding_id = p_auth_binding_id
     AND v_binding.enrollment_evidence_ref = btrim(p_enrollment_evidence_ref)
     AND ((p_operation='RECOVER' AND v_binding.lifecycle='ACTIVE')
       OR (p_operation='REVOKE' AND v_binding.lifecycle='REVOKED')) THEN
    v_idempotent := true;
    v_next_state := v_binding.lifecycle;
    v_next_revision := v_binding.revision;
    SELECT history.effective_at INTO v_effective_at
      FROM retail_portal_profile_binding_history history
     WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
       AND history.retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id
       AND history.revision=v_binding.revision;
    v_effective_at := coalesce(v_effective_at, p_effective_at);
  END IF;

  IF p_operation = 'BIND' THEN
    IF p_expected_state IS NOT NULL OR p_expected_revision IS NOT NULL THEN
      RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
      RETURN;
    END IF;
    IF v_existing THEN
      IF v_binding.lifecycle='ACTIVE'
         AND v_binding.auth_binding_id=p_auth_binding_id
         AND v_binding.enrollment_evidence_ref=btrim(p_enrollment_evidence_ref)
         AND v_binding.action_invocation_id=p_action_invocation_id THEN
        v_next_state := 'ACTIVE';
        v_next_revision := v_binding.revision;
        SELECT history.effective_at INTO v_effective_at
          FROM retail_portal_profile_binding_history history
         WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
           AND history.retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id
           AND history.revision=v_binding.revision;
        v_effective_at := coalesce(v_effective_at, p_effective_at);
      ELSE
        RETURN QUERY SELECT 'BINDING_CONFLICT', NULL::jsonb;
        RETURN;
      END IF;
    ELSE
      INSERT INTO retail_portal_profile_bindings(
        tenant_id, legal_entity_id, retail_customer_profile_id, principal_id, auth_binding_id,
        enrollment_evidence_ref, lifecycle, authorization_operation, authorization_state,
        revision, revoked_at, action_invocation_id, actor_principal_id, reason
      ) VALUES (
        p_tenant_id,p_legal_entity_id,p_profile_id,p_principal_id,p_auth_binding_id,
        btrim(p_enrollment_evidence_ref),'ACTIVE','grant','ACTIVE',
        1,NULL,p_action_invocation_id,p_actor_principal_id,btrim(p_reason)
      ) RETURNING * INTO v_binding;
      v_next_state := 'ACTIVE';
      v_next_revision := 1;
      INSERT INTO retail_portal_profile_binding_history(
        tenant_id,legal_entity_id,retail_portal_profile_binding_id,revision,from_lifecycle,
        to_lifecycle,effective_at,enrollment_evidence_ref,action_invocation_id,actor_principal_id,reason
      ) VALUES (
        p_tenant_id,p_legal_entity_id,v_binding.retail_portal_profile_binding_id,1,NULL,'ACTIVE',
        p_effective_at,btrim(p_enrollment_evidence_ref),p_action_invocation_id,p_actor_principal_id,btrim(p_reason)
      );
    END IF;
  ELSE
    IF NOT v_existing THEN
      RETURN QUERY SELECT 'BINDING_NOT_FOUND', NULL::jsonb;
      RETURN;
    END IF;
    IF NOT v_idempotent THEN
      IF v_binding.auth_binding_id IS DISTINCT FROM p_auth_binding_id
         OR v_binding.lifecycle IS DISTINCT FROM p_expected_state
         OR v_binding.revision IS DISTINCT FROM p_expected_revision THEN
        RETURN QUERY SELECT CASE
          WHEN v_binding.auth_binding_id IS DISTINCT FROM p_auth_binding_id THEN 'BINDING_CONFLICT'
          ELSE 'CURRENT_STATE_CONFLICT' END, NULL::jsonb;
        RETURN;
      END IF;
      IF (p_operation='RECOVER' AND p_expected_state<>'REVOKED')
         OR (p_operation='REVOKE' AND p_expected_state<>'ACTIVE') THEN
        RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
        RETURN;
      END IF;
      v_previous_state := v_binding.lifecycle;
      v_next_state := CASE p_operation WHEN 'RECOVER' THEN 'ACTIVE' ELSE 'REVOKED' END;
      v_next_revision := v_binding.revision + 1;
      UPDATE retail_portal_profile_bindings
         SET lifecycle=v_next_state,
             authorization_operation=CASE WHEN p_operation='REVOKE' THEN 'revoke' ELSE 'grant' END,
             authorization_state=v_next_state,
             revision=v_next_revision,
             revoked_at=CASE WHEN v_next_state='REVOKED' THEN p_effective_at ELSE NULL END,
             enrollment_evidence_ref=btrim(p_enrollment_evidence_ref),
             action_invocation_id=p_action_invocation_id,
             actor_principal_id=p_actor_principal_id,
             reason=btrim(p_reason),
             updated_at=clock_timestamp()
       WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
         AND retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id
       RETURNING * INTO v_binding;
      v_effective_at := p_effective_at;
      INSERT INTO retail_portal_profile_binding_history(
        tenant_id,legal_entity_id,retail_portal_profile_binding_id,revision,from_lifecycle,
        to_lifecycle,effective_at,enrollment_evidence_ref,action_invocation_id,actor_principal_id,reason
      ) VALUES (
        p_tenant_id,p_legal_entity_id,v_binding.retail_portal_profile_binding_id,v_next_revision,
        v_previous_state,v_next_state,p_effective_at,btrim(p_enrollment_evidence_ref),
        p_action_invocation_id,p_actor_principal_id,btrim(p_reason));
    END IF;
  END IF;

  v_effective_at := coalesce(v_effective_at, p_effective_at);

  RETURN QUERY SELECT
    CASE p_operation WHEN 'BIND' THEN 'BINDING_ACTIVATED'
                    WHEN 'RECOVER' THEN 'BINDING_RECOVERED'
                    ELSE 'BINDING_REVOKED' END,
    jsonb_build_object(
      'bindingRef',jsonb_build_object(
        'moduleId','commerce.customer-context',
        'resourceId',v_binding.retail_portal_profile_binding_id,
        'resourceType','commerce.customer-context.retail-portal-profile-binding',
        'tenantId',p_tenant_id),
      'effectiveAt',to_char(v_effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'outcome',CASE p_operation WHEN 'BIND' THEN 'BINDING_ACTIVATED'
                                 WHEN 'RECOVER' THEN 'BINDING_RECOVERED'
                                 ELSE 'BINDING_REVOKED' END,
      'revision',v_next_revision,
      'state',v_binding.lifecycle,
      'authorizationOperation',v_binding.authorization_operation,
      'authorizationState',v_binding.authorization_state
    );
END
$routine$;
--> statement-breakpoint
-- A Principal that held a binding of a profile retired into this one gets only the codes it still held there: a code
-- withdrawn before the retirement comes back only through an explicit grant.
CREATE OR REPLACE FUNCTION "commerce_customer_context"."expand_retail_portal_enrollment_grants"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
BEGIN
  INSERT INTO retail_portal_permission_grant_transitions(
    tenant_id, legal_entity_id, retail_portal_profile_binding_id, binding_revision, permission_code, revision,
    transition, authority, catalog_revision, effective_at, action_invocation_id, actor_principal_id, reason
  )
  SELECT NEW.tenant_id, NEW.legal_entity_id, NEW.retail_portal_profile_binding_id, NEW.revision, code, 1,
         'GRANTED', 'ENROLLMENT_BIND', 'retail-portal-permission-catalog.v1', clock_timestamp(),
         NEW.action_invocation_id, NEW.actor_principal_id, NEW.reason
    FROM unnest(retail_portal_self_service_codes()) AS code
   WHERE NOT EXISTS (
     SELECT 1
       FROM retail_portal_profile_bindings retired
      WHERE retired.tenant_id=NEW.tenant_id AND retired.legal_entity_id=NEW.legal_entity_id
        AND retired.principal_id=NEW.principal_id
        AND retired.retail_customer_profile_id<>NEW.retail_customer_profile_id
        AND follow_customer_profile_alias(retired.tenant_id,retired.legal_entity_id,retired.retail_customer_profile_id)
          =NEW.retail_customer_profile_id
        -- Its last activation: a REVOKED binding's revision is the one after it.
        AND (
          SELECT history.transition
            FROM retail_portal_permission_grant_transitions history
           WHERE history.tenant_id=retired.tenant_id AND history.legal_entity_id=retired.legal_entity_id
             AND history.retail_portal_profile_binding_id=retired.retail_portal_profile_binding_id
             AND history.binding_revision=retired.revision-(CASE retired.lifecycle WHEN 'REVOKED' THEN 1 ELSE 0 END)
             AND history.permission_code=code
           ORDER BY history.revision DESC
           LIMIT 1
        ) IS DISTINCT FROM 'GRANTED'
   );
  RETURN NULL;
END
$routine$;
--> statement-breakpoint
-- While a case is open only removals persist, and they persist for a retiring profile in any lifecycle state.
CREATE OR REPLACE FUNCTION "commerce_customer_context"."persist_customer_payment_terms"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_input jsonb
)
RETURNS TABLE(outcome text, current_revision integer, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_action_invocation_id uuid := (p_input->>'actionInvocationId')::uuid;
  v_changed boolean := (p_input->>'changed')::boolean;
  v_counterparty_resource_id text := p_input->>'counterpartyResourceId';
  v_current_revision integer;
  v_desired jsonb := p_input->'state';
  v_desired_revision integer := (p_input->'state'->>'revision')::integer;
  v_entitlement jsonb;
  v_existing commerce_customer_context.customer_payment_term_entitlements%ROWTYPE;
  v_exists boolean;
  v_known boolean;
  v_proved_legacy boolean;
  v_retained_intent jsonb;
  v_lifecycle text;
  v_original_end timestamptz;
  v_ended_at timestamptz;
  v_cancelled_at timestamptz;
  v_expected_revision integer := (p_input->>'expectedRevision')::integer;
  v_principal_id uuid := (p_input->>'principalId')::uuid;
  v_profile commerce_customer_context.customer_profiles%ROWTYPE;
  v_profile_id uuid := (p_input->>'profileResourceId')::uuid;
  v_profile_kind text := p_input->>'profileKind';
  v_reconciling boolean;
  v_reason text := p_input->>'reason';
  v_preference jsonb;
  v_setting commerce_customer_context.customer_setting_revisions%ROWTYPE;
BEGIN
  PERFORM commerce_customer_context.assert_customer_payment_terms_scope(
    p_tenant_id, p_legal_entity_id
  );
  IF jsonb_typeof(p_input) IS DISTINCT FROM 'object'
    OR v_action_invocation_id IS NULL
    OR v_changed IS NULL
    OR v_expected_revision IS NULL
    OR v_principal_id IS NULL
    OR v_profile_id IS NULL
    OR v_profile_kind IS NULL
    OR v_profile_kind NOT IN ('COUNTERPARTY', 'RETAIL')
    OR (v_profile_kind = 'COUNTERPARTY' AND (
      v_counterparty_resource_id IS NULL OR length(btrim(v_counterparty_resource_id)) = 0
    ))
    OR jsonb_typeof(v_desired) IS DISTINCT FROM 'object'
    OR jsonb_typeof(v_desired->'entitlements') IS DISTINCT FROM 'array'
    OR jsonb_typeof(v_desired->'preferences') IS DISTINCT FROM 'array'
    OR v_desired_revision IS NULL
  THEN
    RAISE EXCEPTION 'invalid customer payment terms persistence input' USING ERRCODE = '22023';
  END IF;
  SELECT profile.* INTO v_profile
  FROM commerce_customer_context.customer_profiles AS profile
  WHERE profile.tenant_id = p_tenant_id
    AND profile.legal_entity_id = p_legal_entity_id
    AND profile.customer_profile_id = v_profile_id
  FOR UPDATE;
  IF NOT FOUND OR v_profile.profile_kind <> v_profile_kind THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, NULL::integer, NULL::jsonb;
    RETURN;
  END IF;
  -- Read under the profile lock: opening a case takes it too.
  v_reconciling := EXISTS (
    SELECT 1
      FROM profile_reconciliation_case_members member
      JOIN profile_reconciliation_cases reconciliation
        USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.customer_profile_id=v_profile_id AND reconciliation.lifecycle<>'COMPLETED'
  );
  IF v_profile.lifecycle <> 'ACTIVE' AND NOT v_reconciling THEN
    RETURN QUERY SELECT 'PROFILE_INELIGIBLE'::text, v_profile.revision, NULL::jsonb;
    RETURN;
  END IF;
  IF v_profile_kind = 'COUNTERPARTY' AND NOT EXISTS (
    SELECT 1
    FROM commerce_customer_context.counterparty_purchasing_profiles AS counterparty_profile
    WHERE counterparty_profile.tenant_id = p_tenant_id
      AND counterparty_profile.legal_entity_id = p_legal_entity_id
      AND counterparty_profile.counterparty_purchasing_profile_id = v_profile_id
      AND counterparty_profile.counterparty_resource_id = v_counterparty_resource_id
  ) THEN
    RETURN QUERY SELECT 'PROFILE_COUNTERPARTY_MISMATCH'::text, v_profile.revision, NULL::jsonb;
    RETURN;
  END IF;
  IF v_profile_kind = 'RETAIL' AND (
    v_counterparty_resource_id IS NOT NULL OR NOT EXISTS (
      SELECT 1
      FROM commerce_customer_context.retail_customer_profiles AS retail_profile
      WHERE retail_profile.tenant_id = p_tenant_id
        AND retail_profile.legal_entity_id = p_legal_entity_id
        AND retail_profile.retail_customer_profile_id = v_profile_id
    )
  ) THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, v_profile.revision, NULL::jsonb;
    RETURN;
  END IF;

  IF v_reason IS NULL OR length(btrim(v_reason)) = 0 OR length(v_reason) > 500
    OR v_desired->'profileRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text
    OR v_desired->'profileRef'->>'resourceId' IS DISTINCT FROM v_profile_id::text
    OR v_desired->'profileRef'->>'moduleId' IS DISTINCT FROM 'commerce.customer-context'
    OR v_desired->'profileRef'->>'resourceType' IS DISTINCT FROM (CASE
      WHEN v_profile_kind = 'RETAIL' THEN 'commerce.customer-context.retail-customer-profile'
      ELSE 'commerce.customer-context.counterparty-purchasing-profile'
    END)
  THEN
    RAISE EXCEPTION 'invalid customer payment terms state' USING ERRCODE = '22023';
  END IF;

  INSERT INTO commerce_customer_context.customer_setting_revisions (
    tenant_id, legal_entity_id, customer_profile_id, setting_kind, current_revision
  ) VALUES (
    p_tenant_id, p_legal_entity_id, v_profile_id, 'PAYMENT_TERMS', 1
  ) ON CONFLICT (tenant_id, legal_entity_id, customer_profile_id, setting_kind) DO NOTHING;
  SELECT setting.* INTO v_setting
  FROM commerce_customer_context.customer_setting_revisions AS setting
  WHERE setting.tenant_id = p_tenant_id
    AND setting.legal_entity_id = p_legal_entity_id
    AND setting.customer_profile_id = v_profile_id
    AND setting.setting_kind = 'PAYMENT_TERMS'
  FOR UPDATE;
  v_current_revision := v_setting.current_revision;

  -- Core owns the durable request hash. This owner guard makes an immediate duplicate invocation
  -- return committed state before the caller's stale expected revision is considered.
  IF v_setting.last_action_invocation_id = v_action_invocation_id THEN
    RETURN QUERY SELECT
      'UNCHANGED'::text,
      v_current_revision,
      commerce_customer_context.customer_payment_terms_state_json(
        p_tenant_id, p_legal_entity_id, v_profile_id, v_profile_kind
      );
    RETURN;
  END IF;
  IF v_expected_revision <> v_current_revision THEN
    RETURN QUERY SELECT 'REVISION_CONFLICT'::text, v_current_revision, NULL::jsonb;
    RETURN;
  END IF;
  IF NOT v_changed THEN
    IF v_desired_revision <> v_current_revision THEN
      RAISE EXCEPTION 'unchanged payment terms revision mismatch' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT
      'UNCHANGED'::text,
      v_current_revision,
      commerce_customer_context.customer_payment_terms_state_json(
        p_tenant_id, p_legal_entity_id, v_profile_id, v_profile_kind
      );
    RETURN;
  END IF;
  IF v_desired_revision <> v_current_revision + 1 THEN
    RAISE EXCEPTION 'changed payment terms revision mismatch' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_desired->'entitlements') AS candidate
    WHERE jsonb_typeof(candidate) IS DISTINCT FROM 'object'
      OR candidate->'entitlementRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text
      OR candidate->'entitlementRef'->>'moduleId' IS DISTINCT FROM 'commerce.customer-context'
      OR candidate->'entitlementRef'->>'resourceType' IS DISTINCT FROM 'commerce.customer-context.customer-payment-term-entitlement'
      OR candidate->'paymentTermRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text
      OR candidate->'paymentTermRef'->>'moduleId' IS DISTINCT FROM 'payment.term-catalog'
      OR candidate->'paymentTermRef'->>'resourceType' IS DISTINCT FROM 'payment.term-catalog.payment-term'
      OR candidate->>'status' IS NULL
      OR candidate->>'status' NOT IN ('ACTIVE', 'CANCELLED')
      OR (candidate->>'status' = 'CANCELLED' AND candidate->>'cancelledAt' IS NULL)
      OR (candidate->>'status' = 'ACTIVE' AND candidate ? 'cancelledAt')
  ) OR EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_desired->'preferences') AS candidate
    WHERE jsonb_typeof(candidate) IS DISTINCT FROM 'object'
      OR candidate->'paymentTermRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text
      OR candidate->'paymentTermRef'->>'moduleId' IS DISTINCT FROM 'payment.term-catalog'
      OR candidate->'paymentTermRef'->>'resourceType' IS DISTINCT FROM 'payment.term-catalog.payment-term'
  ) THEN
    RAISE EXCEPTION 'cross-scope customer payment terms reference' USING ERRCODE = '22023';
  END IF;

  -- While a reconciliation case is open, Payment Terms may only be ended, never added or extended.
  IF v_reconciling AND (EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_desired->'entitlements') AS candidate
     WHERE NOT EXISTS (
       SELECT 1 FROM commerce_customer_context.customer_payment_term_entitlements AS existing
        WHERE existing.tenant_id = p_tenant_id AND existing.legal_entity_id = p_legal_entity_id
          AND existing.customer_profile_id = v_profile_id
          AND existing.customer_payment_term_entitlement_id = (candidate->'entitlementRef'->>'resourceId')::uuid
          AND coalesce(nullif(candidate->>'effectiveTo', '')::timestamptz, 'infinity'::timestamptz)
            <= coalesce(existing.effective_to, 'infinity'::timestamptz)
     )
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_desired->'preferences') AS candidate
     WHERE NOT EXISTS (
       SELECT 1 FROM commerce_customer_context.customer_payment_term_preferences AS existing
        WHERE existing.tenant_id = p_tenant_id AND existing.legal_entity_id = p_legal_entity_id
          AND existing.customer_profile_id = v_profile_id
          AND existing.lifecycle IN ('ACTIVE', 'ENDED')
          AND existing.payment_term_resource_id = candidate->'paymentTermRef'->>'resourceId'
          AND existing.effective_from = (candidate->>'effectiveFrom')::timestamptz
          AND coalesce(nullif(candidate->>'effectiveTo', '')::timestamptz, 'infinity'::timestamptz)
            <= coalesce(existing.effective_to, 'infinity'::timestamptz)
     )
  )) THEN
    RETURN QUERY SELECT 'PROFILE_RECONCILIATION_REQUIRED'::text, v_current_revision, NULL::jsonb;
    RETURN;
  END IF;

  -- New schedules are explicit. Unknown historical finite rows retain every fact unchanged.
  FOR v_entitlement IN SELECT value FROM jsonb_array_elements(v_desired->'entitlements') LOOP
    v_known := v_entitlement ? 'originalEffectiveTo';
    v_original_end := nullif(v_entitlement->>'originalEffectiveTo', '')::timestamptz;
    v_ended_at := nullif(v_entitlement->>'endedAt', '')::timestamptz;
    v_cancelled_at := nullif(v_entitlement->>'cancelledAt', '')::timestamptz;
    v_lifecycle := CASE WHEN v_entitlement->>'status' = 'CANCELLED' THEN 'CANCELLED'
      WHEN v_ended_at IS NOT NULL THEN 'ENDED' ELSE 'ACTIVE' END;

    IF (v_entitlement ? 'endedAt' AND (v_ended_at IS NULL OR v_entitlement->>'status' <> 'ACTIVE'))
      OR (v_entitlement ? 'cancelledAt' AND v_cancelled_at IS NULL)
      OR (v_known AND jsonb_typeof(v_entitlement->'originalEffectiveTo') NOT IN ('null', 'string'))
      OR (v_known AND jsonb_typeof(v_entitlement->'originalEffectiveTo') = 'string' AND v_original_end IS NULL) THEN
      RAISE EXCEPTION 'invalid explicit payment term removal provenance' USING ERRCODE = '22023';
    END IF;

    SELECT existing.* INTO v_existing
    FROM commerce_customer_context.customer_payment_term_entitlements AS existing
    WHERE existing.tenant_id = p_tenant_id AND existing.legal_entity_id = p_legal_entity_id
      AND existing.customer_profile_id = v_profile_id
      AND existing.customer_payment_term_entitlement_id = (v_entitlement->'entitlementRef'->>'resourceId')::uuid;
    v_exists := FOUND;

    IF NOT v_known THEN
      IF NOT v_exists OR v_existing.grant_schedule_known
        OR v_existing.effective_to IS DISTINCT FROM nullif(v_entitlement->>'effectiveTo', '')::timestamptz
        OR v_entitlement->>'status' IS DISTINCT FROM
          (CASE WHEN v_existing.lifecycle = 'CANCELLED' THEN 'CANCELLED' ELSE 'ACTIVE' END)
        OR v_ended_at IS NOT NULL
        OR (v_existing.lifecycle = 'CANCELLED' AND v_cancelled_at IS DISTINCT FROM v_existing.recorded_at)
        OR (v_existing.lifecycle <> 'CANCELLED' AND v_cancelled_at IS NOT NULL) THEN
        RAISE EXCEPTION 'unknown legacy payment term removal provenance cannot change' USING ERRCODE = '22023';
      END IF;
      v_lifecycle := v_existing.lifecycle;
      -- Legacy cancelledAt is decoded from recorded_at; do not backfill or relabel that row.
      v_cancelled_at := NULL;
    ELSIF v_exists THEN
      v_proved_legacy := false;
      IF NOT v_existing.grant_schedule_known AND v_existing.lifecycle = 'ENDED'
        AND v_lifecycle = 'CANCELLED' AND v_cancelled_at IS NOT NULL
        AND v_cancelled_at <= v_existing.effective_from AND v_ended_at IS NULL
        AND v_original_end IS NOT NULL
        AND v_existing.effective_to IS NOT DISTINCT FROM v_original_end
        AND v_existing.effective_to IS NOT DISTINCT FROM nullif(v_entitlement->>'effectiveTo', '')::timestamptz
      THEN
        -- Called after profile/setting FOR UPDATE and expected-revision CAS. No caller
        -- JSON, proof token, or guessed originalEffectiveTo can substitute for Core evidence.
        v_retained_intent := commerce_customer_context.legacy_payment_term_grant_intent_v1(
          p_tenant_id, p_legal_entity_id, v_profile_id,
          v_existing.customer_payment_term_entitlement_id, v_current_revision
        );
        v_proved_legacy := v_retained_intent IS NOT NULL
          AND (v_retained_intent->>'originalEffectiveTo')::timestamptz = v_original_end;
      END IF;
      IF (v_existing.grant_schedule_known AND v_existing.original_effective_to IS DISTINCT FROM v_original_end)
        OR (NOT v_existing.grant_schedule_known AND NOT (
          (v_existing.lifecycle = 'ACTIVE' AND v_existing.effective_to IS NULL AND v_original_end IS NULL)
          OR v_proved_legacy
        )) THEN
        RAISE EXCEPTION 'immutable original payment term grant schedule changed' USING ERRCODE = '22023';
      END IF;
      IF v_existing.lifecycle IN ('ENDED', 'CANCELLED') AND NOT v_proved_legacy AND (
        v_existing.lifecycle IS DISTINCT FROM v_lifecycle
        OR v_existing.effective_to IS DISTINCT FROM nullif(v_entitlement->>'effectiveTo', '')::timestamptz
        OR v_existing.ended_at IS DISTINCT FROM v_ended_at
        OR v_existing.cancelled_at IS DISTINCT FROM v_cancelled_at
      ) THEN
        RAISE EXCEPTION 'immutable explicit payment term removal changed' USING ERRCODE = '22023';
      END IF;
    END IF;

    IF v_exists AND (
      v_existing.payment_term_resource_id IS DISTINCT FROM v_entitlement->'paymentTermRef'->>'resourceId'
      OR v_existing.payment_term_semantic_revision IS DISTINCT FROM v_entitlement->>'semanticRevisionId'
      OR v_existing.effective_from IS DISTINCT FROM (v_entitlement->>'effectiveFrom')::timestamptz
    ) THEN
      RAISE EXCEPTION 'immutable payment term entitlement identity changed' USING ERRCODE = '22023';
    END IF;
    INSERT INTO commerce_customer_context.customer_payment_term_entitlements (
      customer_payment_term_entitlement_id, tenant_id, legal_entity_id, customer_profile_id,
      payment_term_resource_id, payment_term_semantic_revision, effective_from, effective_to,
      lifecycle, grant_schedule_known, original_effective_to, ended_at, cancelled_at,
      revision, action_invocation_id, actor_principal_id, reason, recorded_at
    ) VALUES (
      (v_entitlement->'entitlementRef'->>'resourceId')::uuid,
      p_tenant_id, p_legal_entity_id, v_profile_id,
      v_entitlement->'paymentTermRef'->>'resourceId', v_entitlement->>'semanticRevisionId',
      (v_entitlement->>'effectiveFrom')::timestamptz,
      nullif(v_entitlement->>'effectiveTo', '')::timestamptz,
      v_lifecycle, v_known, v_original_end, v_ended_at, v_cancelled_at,
      v_desired_revision, v_action_invocation_id, v_principal_id, v_reason, now()
    ) ON CONFLICT (customer_payment_term_entitlement_id) DO UPDATE SET
      effective_to = excluded.effective_to, lifecycle = excluded.lifecycle,
      grant_schedule_known = excluded.grant_schedule_known, original_effective_to = excluded.original_effective_to,
      ended_at = excluded.ended_at, cancelled_at = excluded.cancelled_at,
      revision = excluded.revision, action_invocation_id = excluded.action_invocation_id,
      actor_principal_id = excluded.actor_principal_id, reason = excluded.reason, recorded_at = excluded.recorded_at
    WHERE customer_payment_term_entitlements.tenant_id = p_tenant_id
      AND customer_payment_term_entitlements.legal_entity_id = p_legal_entity_id
      AND customer_payment_term_entitlements.customer_profile_id = v_profile_id
      AND (
        customer_payment_term_entitlements.effective_to IS DISTINCT FROM excluded.effective_to
        OR customer_payment_term_entitlements.lifecycle IS DISTINCT FROM excluded.lifecycle
      );
  END LOOP;
  IF (
    SELECT count(*)
    FROM commerce_customer_context.customer_payment_term_entitlements AS existing
    WHERE existing.tenant_id = p_tenant_id
      AND existing.legal_entity_id = p_legal_entity_id
      AND existing.customer_profile_id = v_profile_id
  ) <> jsonb_array_length(v_desired->'entitlements') THEN
    RAISE EXCEPTION 'customer payment term entitlement history cannot be removed' USING ERRCODE = '22023';
  END IF;

  -- Omitted preferences are future facts cancelled before effectiveness; effective history is
  -- retained as ENDED rows and every new or changed preference is attributed.
  UPDATE commerce_customer_context.customer_payment_term_preferences AS existing
  SET lifecycle = 'CANCELLED', revision = v_desired_revision,
      action_invocation_id = v_action_invocation_id, actor_principal_id = v_principal_id,
      reason = v_reason, recorded_at = now()
  WHERE existing.tenant_id = p_tenant_id
    AND existing.legal_entity_id = p_legal_entity_id
    AND existing.customer_profile_id = v_profile_id
    AND (
      existing.lifecycle = 'ACTIVE'
      OR (
        -- A finite preference is ENDED at creation, even before its start. Only the
        -- current exact support-removal invocation may cancel this omitted future fact.
        existing.lifecycle = 'ENDED'
        AND existing.effective_to IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM commerce_customer_context.customer_payment_term_entitlements AS removed
          WHERE removed.tenant_id = p_tenant_id
            AND removed.legal_entity_id = p_legal_entity_id
            AND removed.customer_profile_id = v_profile_id
            AND removed.payment_term_resource_id = existing.payment_term_resource_id
            AND removed.action_invocation_id = v_action_invocation_id
            AND removed.grant_schedule_known
            AND removed.effective_from <= existing.effective_from
            AND (removed.original_effective_to IS NULL OR existing.effective_to <= removed.original_effective_to)
            AND (
              (removed.lifecycle = 'CANCELLED' AND removed.cancelled_at <= existing.effective_from)
              OR (removed.lifecycle = 'ENDED' AND removed.ended_at <= existing.effective_from)
            )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM commerce_customer_context.customer_payment_term_entitlements AS covering
          WHERE covering.tenant_id = p_tenant_id
            AND covering.legal_entity_id = p_legal_entity_id
            AND covering.customer_profile_id = v_profile_id
            AND covering.payment_term_resource_id = existing.payment_term_resource_id
            AND covering.lifecycle IN ('ACTIVE', 'ENDED')
            AND covering.effective_from <= existing.effective_from
            AND (covering.effective_to IS NULL OR existing.effective_to <= covering.effective_to)
        )
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_desired->'preferences') AS desired
      WHERE desired->'paymentTermRef'->>'resourceId' = existing.payment_term_resource_id
        AND (desired->>'effectiveFrom')::timestamptz = existing.effective_from
    );
  FOR v_preference IN SELECT value FROM jsonb_array_elements(v_desired->'preferences') LOOP
    UPDATE commerce_customer_context.customer_payment_term_preferences AS existing
    SET effective_to = nullif(v_preference->>'effectiveTo', '')::timestamptz,
        lifecycle = CASE WHEN v_preference ? 'effectiveTo' THEN 'ENDED' ELSE 'ACTIVE' END,
        revision = v_desired_revision, action_invocation_id = v_action_invocation_id,
        actor_principal_id = v_principal_id, reason = v_reason, recorded_at = now()
    WHERE existing.tenant_id = p_tenant_id
      AND existing.legal_entity_id = p_legal_entity_id
      AND existing.customer_profile_id = v_profile_id
      AND existing.lifecycle IN ('ACTIVE', 'ENDED')
      AND existing.payment_term_resource_id = v_preference->'paymentTermRef'->>'resourceId'
      AND existing.effective_from = (v_preference->>'effectiveFrom')::timestamptz
      AND (
        existing.effective_to IS DISTINCT FROM nullif(v_preference->>'effectiveTo', '')::timestamptz
        OR existing.lifecycle IS DISTINCT FROM (
          CASE WHEN v_preference ? 'effectiveTo' THEN 'ENDED' ELSE 'ACTIVE' END
        )
      );
    IF NOT FOUND AND NOT EXISTS (
      SELECT 1
      FROM commerce_customer_context.customer_payment_term_preferences AS existing
      WHERE existing.tenant_id = p_tenant_id
        AND existing.legal_entity_id = p_legal_entity_id
        AND existing.customer_profile_id = v_profile_id
        AND existing.lifecycle IN ('ACTIVE', 'ENDED')
        AND existing.payment_term_resource_id = v_preference->'paymentTermRef'->>'resourceId'
        AND existing.effective_from = (v_preference->>'effectiveFrom')::timestamptz
    ) THEN
      INSERT INTO commerce_customer_context.customer_payment_term_preferences (
        tenant_id, legal_entity_id, customer_profile_id, payment_term_resource_id,
        effective_from, effective_to, lifecycle, revision, action_invocation_id,
        actor_principal_id, reason
      ) VALUES (
        p_tenant_id, p_legal_entity_id, v_profile_id,
        v_preference->'paymentTermRef'->>'resourceId',
        (v_preference->>'effectiveFrom')::timestamptz,
        nullif(v_preference->>'effectiveTo', '')::timestamptz,
        CASE WHEN v_preference ? 'effectiveTo' THEN 'ENDED' ELSE 'ACTIVE' END,
        v_desired_revision, v_action_invocation_id, v_principal_id, v_reason
      );
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM commerce_customer_context.customer_payment_term_preferences AS preference
    WHERE preference.tenant_id = p_tenant_id
      AND preference.legal_entity_id = p_legal_entity_id
      AND preference.customer_profile_id = v_profile_id
      AND preference.lifecycle IN ('ACTIVE', 'ENDED')
      AND NOT EXISTS (
        SELECT 1
        FROM commerce_customer_context.customer_payment_term_entitlements AS entitlement
        WHERE entitlement.tenant_id = p_tenant_id
          AND entitlement.legal_entity_id = p_legal_entity_id
          AND entitlement.customer_profile_id = v_profile_id
          AND entitlement.payment_term_resource_id = preference.payment_term_resource_id
          AND entitlement.lifecycle IN ('ACTIVE', 'ENDED')
          AND entitlement.effective_from <= preference.effective_from
          AND (entitlement.effective_to IS NULL OR (
            preference.effective_to IS NOT NULL
            AND preference.effective_to <= entitlement.effective_to
          ))
      )
  ) THEN
    RAISE EXCEPTION 'payment term preference is not covered by an entitlement' USING ERRCODE = '23514';
  END IF;

  UPDATE commerce_customer_context.customer_setting_revisions
  SET current_revision = v_desired_revision,
      last_action_invocation_id = v_action_invocation_id,
      updated_at = now()
  WHERE tenant_id = p_tenant_id
    AND legal_entity_id = p_legal_entity_id
    AND customer_profile_id = v_profile_id
    AND setting_kind = 'PAYMENT_TERMS';
  RETURN QUERY SELECT
    'APPLIED'::text,
    v_desired_revision,
    commerce_customer_context.customer_payment_terms_state_json(
      p_tenant_id, p_legal_entity_id, v_profile_id, v_profile_kind
    );
END;
$$;
--> statement-breakpoint
-- The writing half of an in-case Payment Term ending: the case is admitted in the transaction that persists it.
CREATE FUNCTION "commerce_customer_context"."persist_reconciliation_payment_terms"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_survivor_profile_id uuid,
  p_expected_case_revision integer,
  p_expected_event_version bigint,
  p_input jsonb
)
RETURNS TABLE(outcome text, current_revision integer, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_admission text;
BEGIN
  PERFORM commerce_customer_context.assert_customer_payment_terms_scope(
    p_tenant_id, p_legal_entity_id
  );
  v_admission := commerce_customer_context.admit_reconciliation_ending(
    p_tenant_id, p_legal_entity_id, p_case_id, p_survivor_profile_id,
    ARRAY[(p_input->>'profileResourceId')::uuid], p_expected_case_revision, p_expected_event_version
  );
  IF v_admission <> 'ADMITTED' THEN
    RETURN QUERY SELECT v_admission, NULL::integer, NULL::jsonb;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM commerce_customer_context.persist_customer_payment_terms(
    p_tenant_id, p_legal_entity_id, p_input
  );
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."persist_reconciliation_payment_terms"(uuid,uuid,uuid,uuid,integer,bigint,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."persist_reconciliation_payment_terms"(uuid,uuid,uuid,uuid,integer,bigint,jsonb) TO "ontos_runtime";
--> statement-breakpoint
-- The state a removal starts from, for a profile of an open case that is not Active.
CREATE FUNCTION "commerce_customer_context"."read_reconciliation_payment_terms"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_customer_profile_id uuid,
  p_profile_kind text,
  p_counterparty_resource_id text
)
RETURNS TABLE(outcome text, current_revision integer, payload jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_profile commerce_customer_context.customer_profiles%ROWTYPE;
BEGIN
  PERFORM commerce_customer_context.assert_customer_payment_terms_scope(
    p_tenant_id, p_legal_entity_id
  );
  IF p_profile_kind IS NULL OR p_profile_kind NOT IN ('COUNTERPARTY', 'RETAIL') THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, NULL::integer, NULL::jsonb;
    RETURN;
  END IF;
  SELECT profile.* INTO v_profile
  FROM commerce_customer_context.customer_profiles AS profile
  WHERE profile.tenant_id = p_tenant_id
    AND profile.legal_entity_id = p_legal_entity_id
    AND profile.customer_profile_id = p_customer_profile_id;
  IF NOT FOUND OR v_profile.profile_kind <> p_profile_kind THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, NULL::integer, NULL::jsonb;
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM commerce_customer_context.profile_reconciliation_case_members AS member
      JOIN commerce_customer_context.profile_reconciliation_cases AS reconciliation
        USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
     WHERE member.tenant_id = p_tenant_id AND member.legal_entity_id = p_legal_entity_id
       AND member.customer_profile_id = p_customer_profile_id AND reconciliation.lifecycle <> 'COMPLETED'
  ) THEN
    RETURN QUERY SELECT 'PROFILE_INELIGIBLE'::text, v_profile.revision, NULL::jsonb;
    RETURN;
  END IF;
  IF p_profile_kind = 'COUNTERPARTY' AND NOT EXISTS (
    SELECT 1
    FROM commerce_customer_context.counterparty_purchasing_profiles AS counterparty_profile
    WHERE counterparty_profile.tenant_id = p_tenant_id
      AND counterparty_profile.legal_entity_id = p_legal_entity_id
      AND counterparty_profile.counterparty_purchasing_profile_id = p_customer_profile_id
      AND counterparty_profile.counterparty_resource_id = p_counterparty_resource_id
  ) THEN
    RETURN QUERY SELECT 'PROFILE_COUNTERPARTY_MISMATCH'::text, v_profile.revision, NULL::jsonb;
    RETURN;
  END IF;
  IF p_profile_kind = 'RETAIL' AND (
    p_counterparty_resource_id IS NOT NULL OR NOT EXISTS (
      SELECT 1
      FROM commerce_customer_context.retail_customer_profiles AS retail_profile
      WHERE retail_profile.tenant_id = p_tenant_id
        AND retail_profile.legal_entity_id = p_legal_entity_id
        AND retail_profile.retail_customer_profile_id = p_customer_profile_id
    )
  ) THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, v_profile.revision, NULL::jsonb;
    RETURN;
  END IF;
  RETURN QUERY SELECT
    'PRESENT'::text,
    coalesce((state.payload->>'revision')::integer, 1),
    state.payload
  FROM (
    SELECT commerce_customer_context.customer_payment_terms_state_json(
      p_tenant_id, p_legal_entity_id, p_customer_profile_id, p_profile_kind
    ) AS payload
  ) AS state;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_reconciliation_payment_terms"(uuid,uuid,uuid,text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_reconciliation_payment_terms"(uuid,uuid,uuid,text,text) TO "ontos_runtime";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."verify_payment_terms_reconciliation_owner"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_id uuid,
  p_owner text,
  p_survivor_profile_id uuid,
  p_resulting_state text,
  p_desired_status text,
  p_expected_revision integer,
  p_expected_event_version bigint,
  p_effective_at timestamptz,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid,
  p_policy_version text
) RETURNS TABLE(outcome text,payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_case profile_reconciliation_cases%ROWTYPE;
  v_member_facts jsonb;
  v_receipt jsonb;
  v_total_entitlements integer;
  v_total_preferences integer;
  v_current_preferences integer;
  v_survivor_current_preferences integer;
  v_non_survivor_current_preferences integer;
  v_horizon_entitlements integer;
  v_horizon_preferences integer;
  v_status text;
  v_evidence_ref text;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF p_case_id IS NULL OR p_owner IS DISTINCT FROM 'PAYMENT_TERMS'
     OR p_survivor_profile_id IS NULL
     OR p_resulting_state IS NULL OR p_resulting_state NOT IN ('ACTIVE','SUSPENDED','ARCHIVED')
     OR p_desired_status IS NULL OR p_desired_status NOT IN ('RESOLVED','NOT_APPLICABLE')
     OR p_expected_revision IS NULL OR p_expected_event_version IS NULL
     OR p_effective_at IS NULL
     OR p_reason IS NULL OR length(btrim(p_reason)) = 0 OR length(p_reason) > 1000
     OR p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL
     OR p_policy_version IS DISTINCT FROM 'customer-payment-terms-reconciliation.v1'
  THEN
    RETURN QUERY SELECT 'OWNER_UNAVAILABLE',NULL::jsonb;
    RETURN;
  END IF;

  SELECT * INTO v_case
    FROM profile_reconciliation_cases
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND profile_reconciliation_case_id=p_case_id
   FOR UPDATE;
  IF NOT FOUND OR v_case.lifecycle='COMPLETED'
     OR v_case.revision IS DISTINCT FROM p_expected_revision
     OR v_case.last_processed_event_version IS DISTINCT FROM p_expected_event_version
     OR NOT EXISTS (
       SELECT 1 FROM profile_reconciliation_case_members member
        WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
          AND member.profile_reconciliation_case_id=p_case_id
          AND member.customer_profile_id=p_survivor_profile_id
     )
  THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;

  -- Profile lifecycle Actions and Payment Terms Actions lock these same rows.  Keeping all locks
  -- in the verifier transaction prevents an owner receipt from being based on moving facts.
  PERFORM 1
    FROM profile_reconciliation_case_members member
    JOIN customer_profiles profile
      ON profile.tenant_id=member.tenant_id
     AND profile.legal_entity_id=member.legal_entity_id
     AND profile.customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id
   ORDER BY member.member_position
   FOR UPDATE OF profile;

  PERFORM 1
    FROM profile_reconciliation_case_members member
    JOIN customer_payment_term_entitlements entitlement
      ON entitlement.tenant_id=member.tenant_id
     AND entitlement.legal_entity_id=member.legal_entity_id
     AND entitlement.customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id
   FOR UPDATE OF entitlement;

  PERFORM 1
    FROM profile_reconciliation_case_members member
    JOIN customer_payment_term_preferences preference
      ON preference.tenant_id=member.tenant_id
     AND preference.legal_entity_id=member.legal_entity_id
     AND preference.customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id
   FOR UPDATE OF preference;

  -- A durable Payment Terms aggregate must be independently valid before its profile can be
  -- resolved.  This catches future overlaps as well as currently effective overlaps.
  IF EXISTS (
    SELECT 1
      FROM customer_payment_term_entitlements left_entitlement
      JOIN customer_payment_term_entitlements right_entitlement
        ON right_entitlement.tenant_id=left_entitlement.tenant_id
       AND right_entitlement.legal_entity_id=left_entitlement.legal_entity_id
       AND right_entitlement.customer_profile_id=left_entitlement.customer_profile_id
       AND right_entitlement.payment_term_resource_id=left_entitlement.payment_term_resource_id
       AND right_entitlement.customer_payment_term_entitlement_id > left_entitlement.customer_payment_term_entitlement_id
     JOIN profile_reconciliation_case_members member
       ON member.tenant_id=left_entitlement.tenant_id
      AND member.legal_entity_id=left_entitlement.legal_entity_id
      AND member.customer_profile_id=left_entitlement.customer_profile_id
      AND member.profile_reconciliation_case_id=p_case_id
     WHERE left_entitlement.tenant_id=p_tenant_id
       AND left_entitlement.legal_entity_id=p_legal_entity_id
       AND left_entitlement.lifecycle IN ('ACTIVE','ENDED')
       AND right_entitlement.lifecycle IN ('ACTIVE','ENDED')
       AND left_entitlement.effective_from < coalesce(right_entitlement.effective_to,'infinity'::timestamptz)
       AND right_entitlement.effective_from < coalesce(left_entitlement.effective_to,'infinity'::timestamptz)
  ) OR EXISTS (
    SELECT 1
      FROM customer_payment_term_preferences preference
     JOIN profile_reconciliation_case_members member
       ON member.tenant_id=preference.tenant_id
      AND member.legal_entity_id=preference.legal_entity_id
      AND member.customer_profile_id=preference.customer_profile_id
      AND member.profile_reconciliation_case_id=p_case_id
     WHERE preference.tenant_id=p_tenant_id
       AND preference.legal_entity_id=p_legal_entity_id
       AND preference.lifecycle IN ('ACTIVE','ENDED')
       AND NOT EXISTS (
         SELECT 1
           FROM customer_payment_term_entitlements entitlement
          WHERE entitlement.tenant_id=preference.tenant_id
            AND entitlement.legal_entity_id=preference.legal_entity_id
            AND entitlement.customer_profile_id=preference.customer_profile_id
            AND entitlement.payment_term_resource_id=preference.payment_term_resource_id
            AND entitlement.lifecycle IN ('ACTIVE','ENDED')
            AND entitlement.effective_from <= preference.effective_from
            AND (entitlement.effective_to IS NULL OR (
              preference.effective_to IS NOT NULL
              AND preference.effective_to <= entitlement.effective_to
            ))
       )
  )
  THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;

  SELECT count(*)
    INTO v_total_entitlements
    FROM customer_payment_term_entitlements entitlement
    JOIN profile_reconciliation_case_members member
      ON member.tenant_id=entitlement.tenant_id
     AND member.legal_entity_id=entitlement.legal_entity_id
     AND member.customer_profile_id=entitlement.customer_profile_id
     AND member.profile_reconciliation_case_id=p_case_id
   WHERE entitlement.tenant_id=p_tenant_id AND entitlement.legal_entity_id=p_legal_entity_id;
  SELECT count(*)
    INTO v_horizon_entitlements
    FROM customer_payment_term_entitlements entitlement
    JOIN profile_reconciliation_case_members member
      ON member.tenant_id=entitlement.tenant_id
     AND member.legal_entity_id=entitlement.legal_entity_id
     AND member.customer_profile_id=entitlement.customer_profile_id
     AND member.profile_reconciliation_case_id=p_case_id
   WHERE entitlement.tenant_id=p_tenant_id AND entitlement.legal_entity_id=p_legal_entity_id
     AND entitlement.lifecycle IN ('ACTIVE','ENDED')
     AND (entitlement.effective_to IS NULL OR entitlement.effective_to > p_effective_at);
  SELECT count(*)
    INTO v_total_preferences
    FROM customer_payment_term_preferences preference
    JOIN profile_reconciliation_case_members member
      ON member.tenant_id=preference.tenant_id
     AND member.legal_entity_id=preference.legal_entity_id
     AND member.customer_profile_id=preference.customer_profile_id
     AND member.profile_reconciliation_case_id=p_case_id
   WHERE preference.tenant_id=p_tenant_id AND preference.legal_entity_id=p_legal_entity_id
     AND preference.lifecycle IN ('ACTIVE','ENDED');
  SELECT count(*)
    INTO v_current_preferences
    FROM customer_payment_term_preferences preference
    JOIN profile_reconciliation_case_members member
      ON member.tenant_id=preference.tenant_id
     AND member.legal_entity_id=preference.legal_entity_id
     AND member.customer_profile_id=preference.customer_profile_id
     AND member.profile_reconciliation_case_id=p_case_id
   WHERE preference.tenant_id=p_tenant_id AND preference.legal_entity_id=p_legal_entity_id
     AND preference.lifecycle IN ('ACTIVE','ENDED')
     AND preference.effective_from <= p_effective_at
     AND (preference.effective_to IS NULL OR preference.effective_to > p_effective_at);
  SELECT count(*)
    INTO v_survivor_current_preferences
    FROM customer_payment_term_preferences preference
   WHERE preference.tenant_id=p_tenant_id AND preference.legal_entity_id=p_legal_entity_id
     AND preference.customer_profile_id=p_survivor_profile_id
     AND preference.lifecycle IN ('ACTIVE','ENDED')
     AND preference.effective_from <= p_effective_at
     AND (preference.effective_to IS NULL OR preference.effective_to > p_effective_at);
  v_non_survivor_current_preferences:=v_current_preferences-v_survivor_current_preferences;

  SELECT count(*) FILTER (WHERE preference.lifecycle IN ('ACTIVE','ENDED'))
    INTO v_horizon_preferences
    FROM profile_reconciliation_case_members member
    JOIN customer_payment_term_preferences preference
      ON preference.tenant_id=member.tenant_id
     AND preference.legal_entity_id=member.legal_entity_id
     AND preference.customer_profile_id=member.customer_profile_id
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id
     AND (preference.effective_to IS NULL OR preference.effective_to > p_effective_at);

  -- The verifier never silently chooses a preference from an absorbed profile.  A single current
  -- survivor preference is already an explicit durable choice; all other current preferences block
  -- resolution until a dedicated Payment Terms Action records the choice.
  IF v_current_preferences > 1 OR v_non_survivor_current_preferences > 0 THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;

  -- A retiring profile may hold no current or future entitlement: it is ended first, never carried over.
  IF EXISTS (
    SELECT 1
      FROM profile_reconciliation_case_members member
      JOIN customer_payment_term_entitlements entitlement
        ON entitlement.tenant_id=member.tenant_id AND entitlement.legal_entity_id=member.legal_entity_id
       AND entitlement.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id AND member.customer_profile_id<>p_survivor_profile_id
       AND entitlement.lifecycle IN ('ACTIVE','ENDED')
       AND (entitlement.effective_to IS NULL OR entitlement.effective_to>least(p_effective_at,clock_timestamp()))
  ) THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;

  v_status:=CASE WHEN v_total_entitlements + v_total_preferences = 0
                 THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;
  IF v_status IS DISTINCT FROM p_desired_status THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'profileId',member.customer_profile_id,
    'entitlements',coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'entitlementId',entitlement.customer_payment_term_entitlement_id,
        'effectiveFrom',to_char(entitlement.effective_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'effectiveTo',CASE WHEN entitlement.effective_to IS NULL THEN NULL ELSE to_char(entitlement.effective_to AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
        'lifecycle',entitlement.lifecycle,
        'paymentTermResourceId',entitlement.payment_term_resource_id,
        'semanticRevision',entitlement.payment_term_semantic_revision,
        'revision',entitlement.revision
      ) ORDER BY entitlement.effective_from,entitlement.customer_payment_term_entitlement_id)
      FROM customer_payment_term_entitlements entitlement
      WHERE entitlement.tenant_id=member.tenant_id
        AND entitlement.legal_entity_id=member.legal_entity_id
        AND entitlement.customer_profile_id=member.customer_profile_id
    ),'[]'::jsonb),
    'preferences',coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'effectiveFrom',to_char(preference.effective_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'effectiveTo',CASE WHEN preference.effective_to IS NULL THEN NULL ELSE to_char(preference.effective_to AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
        'lifecycle',preference.lifecycle,
        'paymentTermResourceId',preference.payment_term_resource_id,
        'revision',preference.revision
      ) ORDER BY preference.effective_from,preference.customer_payment_term_preference_id)
      FROM customer_payment_term_preferences preference
      WHERE preference.tenant_id=member.tenant_id
        AND preference.legal_entity_id=member.legal_entity_id
        AND preference.customer_profile_id=member.customer_profile_id
        AND preference.lifecycle IN ('ACTIVE','ENDED')
    ),'[]'::jsonb)
  ) ORDER BY member.member_position),'[]'::jsonb)
    INTO v_member_facts
    FROM profile_reconciliation_case_members member
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.profile_reconciliation_case_id=p_case_id;

  v_receipt:=jsonb_build_object(
    'actionInvocationId',p_action_invocation_id,
    'actorPrincipalId',p_actor_principal_id,
    'caseId',p_case_id,
    'caseRevision',v_case.revision,
    'currentPreferenceCount',v_current_preferences,
    'effectiveAt',to_char(p_effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'eventVersion',v_case.last_processed_event_version::text,
    'futureOverlapInventory',jsonb_build_object(
      'entitlements',v_horizon_entitlements,
      'preferences',v_horizon_preferences
    ),
    'memberFacts',v_member_facts,
    'owner',p_owner,
    'policyVersion',p_policy_version,
    'reason',p_reason,
    'resultingState',p_resulting_state,
    'status',v_status,
    'survivorProfileId',p_survivor_profile_id,
    'totalEntitlements',v_total_entitlements,
    'totalPreferences',v_total_preferences
  );
  v_evidence_ref:='payment-terms-owner:'||p_policy_version||':'||md5(v_receipt::text);
  RETURN QUERY SELECT 'VERIFIED',jsonb_build_object(
    'owner',p_owner,'status',v_status,'evidenceRef',v_evidence_ref,
    'correlationRef',v_evidence_ref
  );
END
$routine$;
--> statement-breakpoint
DROP FUNCTION "commerce_customer_context"."record_address_book_reconciliation_receipt"(
  uuid, uuid, uuid, uuid, integer, bigint, uuid[], timestamptz, text, text, text, text,
  text, text, text, uuid, uuid
);
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."record_address_book_reconciliation_receipt"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_reconciliation_case_id uuid,
  p_survivor_profile_id uuid,
  p_case_revision_at_receipt integer,
  p_event_version bigint,
  p_effective_at timestamptz,
  p_resulting_state text,
  p_reason text,
  p_actor_principal_id uuid,
  p_action_invocation_id uuid
)
RETURNS TABLE (
  outcome text,
  status text,
  evidence_ref text,
  correlation_ref text,
  receipt_id text,
  before_facts_sha256 text,
  after_facts_sha256 text,
  postcondition_sha256 text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_case commerce_customer_context.profile_reconciliation_cases%ROWTYPE;
  v_existing commerce_customer_context.address_book_reconciliation_receipts%ROWTYPE;
  v_expected_member_profile_ids uuid[];
  v_member_count integer;
  v_address_count integer;
  v_active_address_count integer;
  v_default_count integer;
  v_active_default_count integer;
  v_survivor_address_count integer;
  v_survivor_default_count integer;
  v_losing_address_facts text;
  v_losing_default_facts text;
  v_survivor_address_facts text;
  v_survivor_default_facts text;
  v_before_facts text;
  v_after_facts text;
  v_postcondition text;
  v_before_facts_sha256 text;
  v_after_facts_sha256 text;
  v_postcondition_sha256 text;
  v_owner_decision_ref text;
  v_evidence_ref text;
  v_correlation_ref text;
  v_policy_version constant text := 'address-book-reconciliation.v2';
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_profile_reconciliation_case_id IS NULL OR p_survivor_profile_id IS NULL
    OR p_case_revision_at_receipt IS NULL OR p_case_revision_at_receipt < 1
    OR p_event_version IS NULL OR p_event_version < 0
    OR p_effective_at IS NULL
    OR p_resulting_state IS NULL OR p_resulting_state NOT IN ('ACTIVE', 'SUSPENDED', 'ARCHIVED')
    OR p_reason IS NULL
    OR p_reason IS DISTINCT FROM nullif(btrim(p_reason), '')
    OR length(p_reason) > 500
    OR p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL
  THEN
    RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT reconciliation.* INTO v_case
    FROM commerce_customer_context.profile_reconciliation_cases AS reconciliation
   WHERE reconciliation.tenant_id = p_tenant_id
     AND reconciliation.legal_entity_id = p_legal_entity_id
     AND reconciliation.profile_reconciliation_case_id = p_profile_reconciliation_case_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF p_case_revision_at_receipt IS DISTINCT FROM v_case.revision
    OR p_event_version IS DISTINCT FROM v_case.last_processed_event_version
    OR v_case.lifecycle NOT IN ('OPEN', 'BLOCKED', 'READY_TO_COMPLETE')
  THEN
    RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT coalesce(array_agg(member.customer_profile_id ORDER BY member.member_position), ARRAY[]::uuid[]), count(*)::integer
    INTO v_expected_member_profile_ids, v_member_count
    FROM commerce_customer_context.profile_reconciliation_case_members AS member
   WHERE member.tenant_id = p_tenant_id AND member.legal_entity_id = p_legal_entity_id
     AND member.profile_reconciliation_case_id = p_profile_reconciliation_case_id;
  IF v_member_count < 2 OR NOT (p_survivor_profile_id = ANY(v_expected_member_profile_ids)) THEN
    RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- Serialize every member before deriving the receipt. The hashes below are an observation
  -- of this transaction's exact owner state, never caller-supplied proof.
  PERFORM profile.customer_profile_id
    FROM commerce_customer_context.profile_reconciliation_case_members AS member
    JOIN commerce_customer_context.customer_profiles AS profile
      ON profile.tenant_id = member.tenant_id
     AND profile.legal_entity_id = member.legal_entity_id
     AND profile.customer_profile_id = member.customer_profile_id
   WHERE member.tenant_id = p_tenant_id
     AND member.legal_entity_id = p_legal_entity_id
     AND member.profile_reconciliation_case_id = p_profile_reconciliation_case_id
   ORDER BY member.member_position
   FOR UPDATE OF profile;

  SELECT
    count(*)::integer,
    count(*) FILTER (WHERE address.lifecycle = 'ACTIVE')::integer
    INTO v_address_count, v_active_address_count
    FROM commerce_customer_context.saved_addresses AS address
    JOIN commerce_customer_context.profile_reconciliation_case_members AS member
      ON member.tenant_id = address.tenant_id
     AND member.legal_entity_id = address.legal_entity_id
     AND member.customer_profile_id = address.customer_profile_id
     AND member.profile_reconciliation_case_id = p_profile_reconciliation_case_id
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND member.customer_profile_id <> p_survivor_profile_id;

  SELECT
    count(*)::integer,
    count(*) FILTER (
      WHERE default_record.lifecycle = 'ACTIVE' AND default_record.effective_to IS NULL
    )::integer
    INTO v_default_count, v_active_default_count
    FROM commerce_customer_context.customer_address_defaults AS default_record
    JOIN commerce_customer_context.profile_reconciliation_case_members AS member
      ON member.tenant_id = default_record.tenant_id
     AND member.legal_entity_id = default_record.legal_entity_id
     AND member.customer_profile_id = default_record.customer_profile_id
     AND member.profile_reconciliation_case_id = p_profile_reconciliation_case_id
   WHERE default_record.tenant_id = p_tenant_id
     AND default_record.legal_entity_id = p_legal_entity_id
     AND member.customer_profile_id <> p_survivor_profile_id;

  IF v_active_address_count > 0 OR v_active_default_count > 0 THEN
    RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT count(*)::integer
    INTO v_survivor_address_count
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id = p_survivor_profile_id;
  SELECT count(*) FILTER (
      WHERE default_record.lifecycle = 'ACTIVE' AND default_record.effective_to IS NULL
    )::integer
    INTO v_survivor_default_count
    FROM commerce_customer_context.customer_address_defaults AS default_record
   WHERE default_record.tenant_id = p_tenant_id
     AND default_record.legal_entity_id = p_legal_entity_id
     AND default_record.customer_profile_id = p_survivor_profile_id;

  SELECT coalesce(string_agg(format(
      '%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s',
      address.saved_address_id, address.customer_profile_id, address.source_kind,
      address.party_resource_id, address.party_contact_point_resource_id,
      address.party_contact_point_revision, address.label, address.purposes,
      address.address_line_1, address.address_line_2, address.locality,
      address.administrative_area, address.postal_code, address.country_code,
      address.lifecycle, address.revision
    ), '|' ORDER BY address.saved_address_id), 'NO_ADDRESSES')
    INTO v_losing_address_facts
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id = ANY(v_expected_member_profile_ids)
     AND address.customer_profile_id <> p_survivor_profile_id;
  SELECT coalesce(string_agg(format(
      '%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s',
      defaults.customer_address_default_id, defaults.customer_profile_id,
      defaults.default_kind, defaults.saved_address_id, defaults.effective_from,
      defaults.effective_to, defaults.lifecycle, defaults.revision,
      defaults.action_invocation_id, defaults.actor_principal_id, defaults.reason
    ), '|' ORDER BY defaults.customer_address_default_id), 'NO_DEFAULTS')
    INTO v_losing_default_facts
    FROM commerce_customer_context.customer_address_defaults AS defaults
   WHERE defaults.tenant_id = p_tenant_id
     AND defaults.legal_entity_id = p_legal_entity_id
     AND defaults.customer_profile_id = ANY(v_expected_member_profile_ids)
     AND defaults.customer_profile_id <> p_survivor_profile_id;
  SELECT coalesce(string_agg(format(
      '%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s',
      address.saved_address_id, address.customer_profile_id, address.source_kind,
      address.party_resource_id, address.party_contact_point_resource_id,
      address.party_contact_point_revision, address.label, address.purposes,
      address.address_line_1, address.address_line_2, address.locality,
      address.administrative_area, address.postal_code, address.country_code,
      address.lifecycle, address.revision
    ), '|' ORDER BY address.saved_address_id), 'NO_ADDRESSES')
    INTO v_survivor_address_facts
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id = p_survivor_profile_id;
  SELECT coalesce(string_agg(format(
      '%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s',
      defaults.customer_address_default_id, defaults.customer_profile_id,
      defaults.default_kind, defaults.saved_address_id, defaults.effective_from,
      defaults.effective_to, defaults.lifecycle, defaults.revision,
      defaults.action_invocation_id, defaults.actor_principal_id, defaults.reason
    ), '|' ORDER BY defaults.customer_address_default_id), 'NO_DEFAULTS')
    INTO v_survivor_default_facts
    FROM commerce_customer_context.customer_address_defaults AS defaults
   WHERE defaults.tenant_id = p_tenant_id
     AND defaults.legal_entity_id = p_legal_entity_id
     AND defaults.customer_profile_id = p_survivor_profile_id;

  v_before_facts := format(
    'address-book-before:v3|case=%s|members=%s|losing-address-facts=%s|losing-default-facts=%s|losing-addresses=%s|losing-active-addresses=%s|losing-defaults=%s|losing-active-defaults=%s',
    p_profile_reconciliation_case_id,
    array_to_string(v_expected_member_profile_ids, ','),
    v_losing_address_facts,
    v_losing_default_facts,
    v_address_count,
    v_active_address_count,
    v_default_count,
    v_active_default_count
  );
  v_after_facts := format(
    'address-book-after:v3|case=%s|survivor=%s|survivor-address-facts=%s|survivor-default-facts=%s|survivor-addresses=%s|survivor-active-defaults=%s|case-revision=%s|event-version=%s|resulting-state=%s',
    p_profile_reconciliation_case_id,
    p_survivor_profile_id,
    v_survivor_address_facts,
    v_survivor_default_facts,
    v_survivor_address_count,
    v_survivor_default_count,
    p_case_revision_at_receipt,
    p_event_version,
    p_resulting_state
  );
  v_postcondition := format(
    'address-book-postcondition:v3|before=%s|after=%s|policy-version=%s|effective-at=%s|resulting-state=%s|reason=%s',
    v_before_facts, v_after_facts, v_policy_version, p_effective_at, p_resulting_state, p_reason
  );
  v_before_facts_sha256 := encode(sha256(convert_to(v_before_facts, 'UTF8')), 'hex');
  v_after_facts_sha256 := encode(sha256(convert_to(v_after_facts, 'UTF8')), 'hex');
  v_postcondition_sha256 := encode(sha256(convert_to(v_postcondition, 'UTF8')), 'hex');
  v_owner_decision_ref := format(
    'address-book-decision:%s:%s',
    p_profile_reconciliation_case_id,
    p_action_invocation_id
  );
  SELECT receipt.* INTO v_existing
    FROM commerce_customer_context.address_book_reconciliation_receipts AS receipt
   WHERE receipt.tenant_id = p_tenant_id AND receipt.legal_entity_id = p_legal_entity_id
     AND receipt.profile_reconciliation_case_id = p_profile_reconciliation_case_id
     AND receipt.action_invocation_id = p_action_invocation_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_existing.survivor_profile_id IS DISTINCT FROM p_survivor_profile_id
      OR v_existing.disposition IS DISTINCT FROM 'EXPLICIT_RECONCILIATION'
      OR v_existing.terminal_status IS DISTINCT FROM 'RESOLVED'
      OR v_existing.member_profile_ids IS DISTINCT FROM v_expected_member_profile_ids
      OR v_existing.case_revision_at_receipt IS DISTINCT FROM p_case_revision_at_receipt
      OR v_existing.event_version IS DISTINCT FROM p_event_version
      OR v_existing.effective_at IS DISTINCT FROM p_effective_at
      OR v_existing.policy_version IS DISTINCT FROM v_policy_version
      OR v_existing.resulting_state IS DISTINCT FROM p_resulting_state
      OR v_existing.before_facts_sha256 IS DISTINCT FROM v_before_facts_sha256
      OR v_existing.after_facts_sha256 IS DISTINCT FROM v_after_facts_sha256
      OR v_existing.postcondition_sha256 IS DISTINCT FROM v_postcondition_sha256
      OR v_existing.owner_decision_ref IS DISTINCT FROM v_owner_decision_ref
      OR v_existing.reason IS DISTINCT FROM p_reason
      OR v_existing.actor_principal_id IS DISTINCT FROM p_actor_principal_id
    THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
        NULL::text, NULL::text, NULL::text, NULL::text;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'VERIFIED'::text, v_existing.terminal_status, v_existing.evidence_ref,
      v_existing.correlation_ref, v_existing.address_book_reconciliation_receipt_id::text,
      v_existing.before_facts_sha256, v_existing.after_facts_sha256, v_existing.postcondition_sha256;
    RETURN;
  END IF;

  v_evidence_ref := format('address-book-reconciliation:%s:%s', p_profile_reconciliation_case_id, v_postcondition_sha256);
  v_correlation_ref := format('address-book-owner:%s:%s:%s', p_profile_reconciliation_case_id, p_case_revision_at_receipt, v_postcondition_sha256);
  INSERT INTO commerce_customer_context.address_book_reconciliation_receipts (
    tenant_id, legal_entity_id, profile_reconciliation_case_id, survivor_profile_id,
    disposition, terminal_status, member_profile_ids, case_revision_at_receipt, event_version,
    effective_at, policy_version, resulting_state, before_facts_sha256, after_facts_sha256,
    postcondition_sha256, owner_decision_ref, evidence_ref, correlation_ref,
    action_invocation_id, actor_principal_id, reason
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_profile_reconciliation_case_id, p_survivor_profile_id,
    'EXPLICIT_RECONCILIATION', 'RESOLVED', v_expected_member_profile_ids, p_case_revision_at_receipt,
    p_event_version, p_effective_at, v_policy_version, p_resulting_state,
    v_before_facts_sha256, v_after_facts_sha256, v_postcondition_sha256,
    v_owner_decision_ref, v_evidence_ref, v_correlation_ref,
    p_action_invocation_id, p_actor_principal_id, p_reason
  ) RETURNING address_book_reconciliation_receipt_id
    INTO v_existing.address_book_reconciliation_receipt_id;
  RETURN QUERY SELECT 'VERIFIED'::text, 'RESOLVED'::text, v_evidence_ref, v_correlation_ref,
    v_existing.address_book_reconciliation_receipt_id::text, v_before_facts_sha256,
    v_after_facts_sha256, v_postcondition_sha256;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."record_address_book_reconciliation_receipt"(uuid,uuid,uuid,uuid,integer,bigint,timestamptz,text,text,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."record_address_book_reconciliation_receipt"(uuid,uuid,uuid,uuid,integer,bigint,timestamptz,text,text,uuid,uuid) TO "ontos_runtime";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."verify_address_book_reconciliation"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_case_resource_id text,
  p_survivor_profile_resource_id text,
  p_expected_case_revision integer,
  p_expected_event_version bigint,
  p_effective_at timestamptz,
  p_resulting_state text,
  p_reason text,
  p_actor_principal_id uuid,
  p_action_invocation_id uuid,
  p_policy_version text
)
RETURNS TABLE (
  outcome text,
  status text,
  evidence_ref text,
  correlation_ref text,
  receipt_id text,
  before_facts_sha256 text,
  after_facts_sha256 text,
  postcondition_sha256 text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_case commerce_customer_context.profile_reconciliation_cases%ROWTYPE;
  v_existing commerce_customer_context.address_book_reconciliation_receipts%ROWTYPE;
  v_explicit commerce_customer_context.address_book_reconciliation_receipts%ROWTYPE;
  v_member_profile_ids uuid[];
  v_member_count integer;
  v_address_count integer;
  v_active_address_count integer;
  v_default_count integer;
  v_active_default_count integer;
  v_survivor_address_count integer;
  v_survivor_default_count integer;
  v_losing_address_facts text;
  v_losing_default_facts text;
  v_survivor_address_facts text;
  v_survivor_default_facts text;
  v_before_facts text;
  v_after_facts text;
  v_postcondition text;
  v_before_facts_sha256 text;
  v_after_facts_sha256 text;
  v_postcondition_sha256 text;
  v_disposition text;
  v_status text;
  v_owner_decision_ref text;
  v_evidence_ref text;
  v_correlation_ref text;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_expected_case_revision IS NULL
    OR p_expected_case_revision < 1
    OR p_expected_event_version IS NULL
    OR p_expected_event_version < 0
    OR p_survivor_profile_resource_id IS NULL
    OR p_survivor_profile_resource_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    OR p_effective_at IS NULL
    OR p_resulting_state IS NULL
    OR p_resulting_state NOT IN ('ACTIVE', 'SUSPENDED', 'ARCHIVED')
    OR p_reason IS NULL
    OR p_reason IS DISTINCT FROM nullif(btrim(p_reason), '')
    OR length(p_reason) > 500
    OR p_actor_principal_id IS NULL
    OR p_action_invocation_id IS NULL
    OR p_policy_version IS DISTINCT FROM 'address-book-reconciliation.v2'
  THEN
    RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT reconciliation.*
    INTO v_case
    FROM commerce_customer_context.profile_reconciliation_cases AS reconciliation
   WHERE reconciliation.tenant_id = p_tenant_id
     AND reconciliation.legal_entity_id = p_legal_entity_id
     AND reconciliation.profile_reconciliation_case_id::text = p_case_resource_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF p_expected_case_revision IS DISTINCT FROM v_case.revision
    OR p_expected_event_version IS DISTINCT FROM v_case.last_processed_event_version
    OR v_case.lifecycle NOT IN ('OPEN', 'BLOCKED', 'READY_TO_COMPLETE')
  THEN
    RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT
    coalesce(array_agg(member.customer_profile_id ORDER BY member.member_position), ARRAY[]::uuid[]),
    count(*)::integer
    INTO v_member_profile_ids, v_member_count
    FROM commerce_customer_context.profile_reconciliation_case_members AS member
   WHERE member.tenant_id = p_tenant_id
     AND member.legal_entity_id = p_legal_entity_id
     AND member.profile_reconciliation_case_id = v_case.profile_reconciliation_case_id;
  IF v_member_count < 2
    OR NOT EXISTS (
      SELECT 1
        FROM unnest(v_member_profile_ids) AS member(member_id)
       WHERE member.member_id::text = p_survivor_profile_resource_id
    )
  THEN
    RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- Lock all member profiles before reading Address Book state. This keeps the proof stable
  -- until the enclosing Resolve Action records its durable owner outcome.
  PERFORM profile.customer_profile_id
    FROM commerce_customer_context.profile_reconciliation_case_members AS member
    JOIN commerce_customer_context.customer_profiles AS profile
      ON profile.tenant_id = member.tenant_id
     AND profile.legal_entity_id = member.legal_entity_id
     AND profile.customer_profile_id = member.customer_profile_id
   WHERE member.tenant_id = p_tenant_id
     AND member.legal_entity_id = p_legal_entity_id
     AND member.profile_reconciliation_case_id = v_case.profile_reconciliation_case_id
   ORDER BY member.member_position
   FOR UPDATE OF profile;

  SELECT
    count(*)::integer,
    count(*) FILTER (WHERE address.lifecycle = 'ACTIVE')::integer
    INTO v_address_count, v_active_address_count
    FROM commerce_customer_context.saved_addresses AS address
    JOIN commerce_customer_context.profile_reconciliation_case_members AS member
      ON member.tenant_id = address.tenant_id
     AND member.legal_entity_id = address.legal_entity_id
     AND member.customer_profile_id = address.customer_profile_id
     AND member.profile_reconciliation_case_id = v_case.profile_reconciliation_case_id
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND member.customer_profile_id::text <> p_survivor_profile_resource_id;

  SELECT
    count(*)::integer,
    count(*) FILTER (
      WHERE default_record.lifecycle = 'ACTIVE' AND default_record.effective_to IS NULL
    )::integer
    INTO v_default_count, v_active_default_count
    FROM commerce_customer_context.customer_address_defaults AS default_record
    JOIN commerce_customer_context.profile_reconciliation_case_members AS member
      ON member.tenant_id = default_record.tenant_id
     AND member.legal_entity_id = default_record.legal_entity_id
     AND member.customer_profile_id = default_record.customer_profile_id
     AND member.profile_reconciliation_case_id = v_case.profile_reconciliation_case_id
   WHERE default_record.tenant_id = p_tenant_id
     AND default_record.legal_entity_id = p_legal_entity_id
     AND member.customer_profile_id::text <> p_survivor_profile_resource_id;

  IF v_active_address_count > 0 OR v_active_default_count > 0 THEN
    RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT count(*)::integer
    INTO v_survivor_address_count
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id::text = p_survivor_profile_resource_id;
  SELECT count(*) FILTER (
      WHERE default_record.lifecycle = 'ACTIVE' AND default_record.effective_to IS NULL
    )::integer
    INTO v_survivor_default_count
    FROM commerce_customer_context.customer_address_defaults AS default_record
   WHERE default_record.tenant_id = p_tenant_id
     AND default_record.legal_entity_id = p_legal_entity_id
     AND default_record.customer_profile_id::text = p_survivor_profile_resource_id;

  SELECT coalesce(string_agg(format(
      '%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s',
      address.saved_address_id, address.customer_profile_id, address.source_kind,
      address.party_resource_id, address.party_contact_point_resource_id,
      address.party_contact_point_revision, address.label, address.purposes,
      address.address_line_1, address.address_line_2, address.locality,
      address.administrative_area, address.postal_code, address.country_code,
      address.lifecycle, address.revision
    ), '|' ORDER BY address.saved_address_id), 'NO_ADDRESSES')
    INTO v_losing_address_facts
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id IN (SELECT unnest(v_member_profile_ids))
     AND address.customer_profile_id <> p_survivor_profile_resource_id::uuid;
  SELECT coalesce(string_agg(format(
      '%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s',
      defaults.customer_address_default_id, defaults.customer_profile_id,
      defaults.default_kind, defaults.saved_address_id, defaults.effective_from,
      defaults.effective_to, defaults.lifecycle, defaults.revision,
      defaults.action_invocation_id, defaults.actor_principal_id, defaults.reason
    ), '|' ORDER BY defaults.customer_address_default_id), 'NO_DEFAULTS')
    INTO v_losing_default_facts
    FROM commerce_customer_context.customer_address_defaults AS defaults
   WHERE defaults.tenant_id = p_tenant_id
     AND defaults.legal_entity_id = p_legal_entity_id
     AND defaults.customer_profile_id IN (SELECT unnest(v_member_profile_ids))
     AND defaults.customer_profile_id <> p_survivor_profile_resource_id::uuid;
  SELECT coalesce(string_agg(format(
      '%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s',
      address.saved_address_id, address.customer_profile_id, address.source_kind,
      address.party_resource_id, address.party_contact_point_resource_id,
      address.party_contact_point_revision, address.label, address.purposes,
      address.address_line_1, address.address_line_2, address.locality,
      address.administrative_area, address.postal_code, address.country_code,
      address.lifecycle, address.revision
    ), '|' ORDER BY address.saved_address_id), 'NO_ADDRESSES')
    INTO v_survivor_address_facts
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id = p_survivor_profile_resource_id::uuid;
  SELECT coalesce(string_agg(format(
      '%s:%s:%s:%s:%s:%s:%s:%s:%s:%s:%s',
      defaults.customer_address_default_id, defaults.customer_profile_id,
      defaults.default_kind, defaults.saved_address_id, defaults.effective_from,
      defaults.effective_to, defaults.lifecycle, defaults.revision,
      defaults.action_invocation_id, defaults.actor_principal_id, defaults.reason
    ), '|' ORDER BY defaults.customer_address_default_id), 'NO_DEFAULTS')
    INTO v_survivor_default_facts
    FROM commerce_customer_context.customer_address_defaults AS defaults
   WHERE defaults.tenant_id = p_tenant_id
     AND defaults.legal_entity_id = p_legal_entity_id
     AND defaults.customer_profile_id = p_survivor_profile_resource_id::uuid;

  v_before_facts := format(
    'address-book-before:v3|case=%s|members=%s|losing-address-facts=%s|losing-default-facts=%s|losing-addresses=%s|losing-active-addresses=%s|losing-defaults=%s|losing-active-defaults=%s',
    v_case.profile_reconciliation_case_id,
    array_to_string(v_member_profile_ids, ','),
    v_losing_address_facts,
    v_losing_default_facts,
    v_address_count,
    v_active_address_count,
    v_default_count,
    v_active_default_count
  );
  v_disposition := CASE
    WHEN v_address_count = 0 AND v_default_count = 0 THEN 'NOT_APPLICABLE'
    ELSE 'ALREADY_SATISFIED'
  END;
  v_status := CASE WHEN v_disposition = 'NOT_APPLICABLE' THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;
  v_after_facts := format(
    'address-book-after:v3|case=%s|survivor=%s|survivor-address-facts=%s|survivor-default-facts=%s|survivor-addresses=%s|survivor-active-defaults=%s|case-revision=%s|event-version=%s|resulting-state=%s',
    v_case.profile_reconciliation_case_id,
    p_survivor_profile_resource_id,
    v_survivor_address_facts,
    v_survivor_default_facts,
    v_survivor_address_count,
    v_survivor_default_count,
    v_case.revision,
    p_expected_event_version,
    p_resulting_state
  );
  v_postcondition := format(
    'address-book-postcondition:v3|before=%s|after=%s|policy-version=%s|effective-at=%s|resulting-state=%s|reason=%s',
    v_before_facts, v_after_facts, p_policy_version, p_effective_at, p_resulting_state, p_reason
  );
  v_before_facts_sha256 := encode(sha256(convert_to(v_before_facts, 'UTF8')), 'hex');
  v_after_facts_sha256 := encode(sha256(convert_to(v_after_facts, 'UTF8')), 'hex');
  v_postcondition_sha256 := encode(sha256(convert_to(v_postcondition, 'UTF8')), 'hex');

  -- Inactive historical facts are not self-proving. They require an earlier explicit owner
  -- reconciliation receipt; this Resolve verifier is allowed to append only the terminal
  -- ALREADY_SATISFIED receipt for the current action.
  IF v_address_count > 0 OR v_default_count > 0 THEN
    SELECT receipt.*
      INTO v_explicit
      FROM commerce_customer_context.address_book_reconciliation_receipts AS receipt
     WHERE receipt.tenant_id = p_tenant_id
       AND receipt.legal_entity_id = p_legal_entity_id
       AND receipt.profile_reconciliation_case_id = v_case.profile_reconciliation_case_id
       AND receipt.disposition = 'EXPLICIT_RECONCILIATION'
     ORDER BY receipt.recorded_at DESC, receipt.address_book_reconciliation_receipt_id DESC
     LIMIT 1
     FOR UPDATE;
    IF NOT FOUND
      OR v_explicit.terminal_status IS DISTINCT FROM 'RESOLVED'
      OR v_explicit.survivor_profile_id IS DISTINCT FROM p_survivor_profile_resource_id::uuid
      OR v_explicit.member_profile_ids IS DISTINCT FROM v_member_profile_ids
      OR v_explicit.case_revision_at_receipt IS DISTINCT FROM p_expected_case_revision
      OR v_explicit.event_version IS DISTINCT FROM p_expected_event_version
      OR v_explicit.policy_version IS DISTINCT FROM p_policy_version
      OR v_explicit.resulting_state IS DISTINCT FROM p_resulting_state
      OR v_explicit.before_facts_sha256 IS DISTINCT FROM v_before_facts_sha256
      OR v_explicit.after_facts_sha256 IS DISTINCT FROM v_after_facts_sha256
    THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
        NULL::text, v_before_facts_sha256, v_after_facts_sha256, v_postcondition_sha256;
      RETURN;
    END IF;
  END IF;

  -- A previously recorded receipt is usable only when its stored hashes still agree
  -- with this exact locked state and request. Replaying a stale receipt is a conflict.
  SELECT receipt.*
    INTO v_existing
    FROM commerce_customer_context.address_book_reconciliation_receipts AS receipt
   WHERE receipt.tenant_id = p_tenant_id
     AND receipt.legal_entity_id = p_legal_entity_id
     AND receipt.profile_reconciliation_case_id = v_case.profile_reconciliation_case_id
     AND receipt.action_invocation_id = p_action_invocation_id
     AND receipt.survivor_profile_id = p_survivor_profile_resource_id::uuid
     AND receipt.case_revision_at_receipt = p_expected_case_revision
     AND receipt.event_version = p_expected_event_version
     AND receipt.policy_version = p_policy_version
     AND receipt.resulting_state = p_resulting_state
   ORDER BY receipt.recorded_at DESC, receipt.address_book_reconciliation_receipt_id DESC
   LIMIT 1
   FOR UPDATE;
  IF FOUND THEN
    IF v_existing.disposition NOT IN ('NOT_APPLICABLE', 'ALREADY_SATISFIED')
      OR v_existing.member_profile_ids IS DISTINCT FROM v_member_profile_ids
      OR v_existing.effective_at IS DISTINCT FROM p_effective_at
      OR v_existing.reason IS DISTINCT FROM p_reason
      OR v_existing.actor_principal_id IS DISTINCT FROM p_actor_principal_id
      OR v_existing.before_facts_sha256 IS DISTINCT FROM v_before_facts_sha256
      OR v_existing.after_facts_sha256 IS DISTINCT FROM v_after_facts_sha256
      OR v_existing.postcondition_sha256 IS DISTINCT FROM v_postcondition_sha256
    THEN
      RETURN QUERY SELECT 'CONFLICT'::text, NULL::text, NULL::text, NULL::text,
        NULL::text, v_existing.before_facts_sha256, v_after_facts_sha256, v_postcondition_sha256;
      RETURN;
    END IF;
    RETURN QUERY SELECT 'VERIFIED'::text, v_existing.terminal_status, v_existing.evidence_ref,
      v_existing.correlation_ref, v_existing.address_book_reconciliation_receipt_id::text,
      v_existing.before_facts_sha256, v_existing.after_facts_sha256, v_existing.postcondition_sha256;
    RETURN;
  END IF;

  v_owner_decision_ref := CASE
    WHEN v_disposition = 'EXPLICIT_RECONCILIATION'
      THEN format('address-book-decision:%s:%s', v_case.profile_reconciliation_case_id, p_action_invocation_id)
    ELSE NULL
  END;
  v_evidence_ref := format(
    'address-book-reconciliation:%s:%s', v_case.profile_reconciliation_case_id, v_postcondition_sha256
  );
  v_correlation_ref := format(
    'address-book-owner:%s:%s:%s', v_case.profile_reconciliation_case_id, v_case.revision, v_postcondition_sha256
  );

  INSERT INTO commerce_customer_context.address_book_reconciliation_receipts (
    tenant_id, legal_entity_id, profile_reconciliation_case_id, survivor_profile_id,
    disposition, terminal_status, member_profile_ids, case_revision_at_receipt, event_version,
    effective_at, policy_version, resulting_state, before_facts_sha256, after_facts_sha256,
    postcondition_sha256, owner_decision_ref, evidence_ref, correlation_ref,
    action_invocation_id, actor_principal_id, reason
  ) VALUES (
    p_tenant_id, p_legal_entity_id, v_case.profile_reconciliation_case_id,
    p_survivor_profile_resource_id::uuid, v_disposition, v_status, v_member_profile_ids,
    v_case.revision, p_expected_event_version, p_effective_at, p_policy_version,
    p_resulting_state, v_before_facts_sha256, v_after_facts_sha256, v_postcondition_sha256,
    v_owner_decision_ref, v_evidence_ref, v_correlation_ref,
    p_action_invocation_id, p_actor_principal_id, p_reason
  ) RETURNING address_book_reconciliation_receipt_id
    INTO v_existing.address_book_reconciliation_receipt_id;
  RETURN QUERY SELECT 'VERIFIED'::text, v_status, v_evidence_ref, v_correlation_ref,
    v_existing.address_book_reconciliation_receipt_id::text, v_before_facts_sha256,
    v_after_facts_sha256, v_postcondition_sha256;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."remove_membership_locked"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_customer_group_membership_id uuid,
  p_customer_group_id uuid,
  p_customer_profile_id uuid,
  p_profile_kind text,
  p_effective_at timestamptz,
  p_reason text,
  p_recorded_at timestamptz,
  p_actor_principal_id uuid,
  p_action_invocation_id uuid
)
RETURNS TABLE (outcome text, changed boolean, membership_json jsonb, profile_state text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_membership commerce_customer_context.customer_group_memberships%ROWTYPE;
  v_metadata jsonb;
  v_removal_effective_at timestamptz;
  v_cancel boolean;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_profile_kind NOT IN ('RETAIL', 'COUNTERPARTY') OR p_effective_at IS NULL
    OR p_recorded_at IS NULL OR btrim(p_reason) = ''
  THEN
    RAISE EXCEPTION 'Invalid Customer Group removal command' USING ERRCODE = '22023';
  END IF;

  SELECT membership.* INTO v_membership
  FROM commerce_customer_context.customer_group_memberships AS membership
  JOIN commerce_customer_context.customer_profiles AS profile
    ON profile.tenant_id = membership.tenant_id
   AND profile.legal_entity_id = membership.legal_entity_id
   AND profile.customer_profile_id = membership.customer_profile_id
   AND profile.profile_kind = p_profile_kind
  WHERE membership.tenant_id = p_tenant_id
    AND membership.legal_entity_id = p_legal_entity_id
    AND membership.customer_group_membership_id = p_customer_group_membership_id
    AND membership.customer_group_id = p_customer_group_id
    AND membership.customer_profile_id = p_customer_profile_id
  FOR UPDATE OF membership;
  IF v_membership.customer_group_membership_id IS NULL THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, false, NULL::jsonb, NULL::text;
    RETURN;
  END IF;

  v_metadata := v_membership.reason::jsonb;
  IF v_metadata->'removal' IS NOT NULL AND jsonb_typeof(v_metadata->'removal') <> 'null' THEN
    v_removal_effective_at := (v_metadata->'removal'->>'effectiveAt')::timestamptz;
  END IF;
  -- An end still ahead is brought forward for a profile of an open reconciliation case, which could not complete
  -- before it. Every other repeated removal stays a replay or a conflict.
  IF v_removal_effective_at IS NOT NULL AND NOT (
     v_membership.lifecycle = 'ENDED' AND v_removal_effective_at > p_recorded_at
     AND p_effective_at < v_removal_effective_at AND EXISTS (
       SELECT 1
         FROM commerce_customer_context.profile_reconciliation_case_members AS member
         JOIN commerce_customer_context.profile_reconciliation_cases AS reconciliation
           USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
        WHERE member.tenant_id = p_tenant_id AND member.legal_entity_id = p_legal_entity_id
          AND member.customer_profile_id = p_customer_profile_id AND reconciliation.lifecycle <> 'COMPLETED'
     )
  ) THEN
    RETURN QUERY SELECT
      CASE WHEN v_removal_effective_at = p_effective_at THEN 'REMOVED' ELSE 'REMOVAL_CONFLICT' END,
      false,
      commerce_customer_context.customer_group_membership_document(p_tenant_id, p_legal_entity_id, p_customer_group_membership_id),
      NULL::text;
    RETURN;
  END IF;
  IF v_membership.effective_to IS NOT NULL AND v_membership.effective_to <= p_effective_at THEN
    RETURN QUERY SELECT 'ALREADY_ENDED'::text, false,
      commerce_customer_context.customer_group_membership_document(p_tenant_id, p_legal_entity_id, p_customer_group_membership_id), NULL::text;
    RETURN;
  END IF;

  v_cancel := p_effective_at <= v_membership.effective_from;
  UPDATE commerce_customer_context.customer_group_memberships
  SET effective_to = CASE WHEN v_cancel THEN effective_to ELSE p_effective_at END,
      lifecycle = CASE WHEN v_cancel THEN 'CANCELLED' ELSE 'ENDED' END,
      revision = revision + 1,
      action_invocation_id = p_action_invocation_id,
      actor_principal_id = p_actor_principal_id,
      recorded_at = p_recorded_at,
      reason = jsonb_set(
        v_metadata,
        '{removal}',
        jsonb_build_object(
          'effectiveAt', to_char(p_effective_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'kind', CASE WHEN v_cancel THEN 'EXPLICIT_CANCEL' ELSE 'EXPLICIT_END' END,
          'reason', p_reason,
          'recordedAt', to_char(p_recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
      )::text
  WHERE customer_group_membership_id = p_customer_group_membership_id;
  INSERT INTO commerce_customer_context.customer_setting_revisions (
    tenant_id, legal_entity_id, customer_profile_id, setting_kind, current_revision,
    last_action_invocation_id, updated_at
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_customer_profile_id, 'GROUP_MEMBERSHIP', 1,
    p_action_invocation_id, p_recorded_at
  )
  ON CONFLICT (tenant_id, legal_entity_id, customer_profile_id, setting_kind)
  DO UPDATE SET current_revision = commerce_customer_context.customer_setting_revisions.current_revision + 1,
                last_action_invocation_id = excluded.last_action_invocation_id,
                updated_at = excluded.updated_at;

  RETURN QUERY SELECT 'REMOVED'::text, true,
    commerce_customer_context.customer_group_membership_document(p_tenant_id, p_legal_entity_id, p_customer_group_membership_id), NULL::text;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."remove_price_group_assignment"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_id text,
  p_profile_kind text,
  p_counterparty_resource_id text,
  p_assignment_id text,
  p_effective_at timestamptz,
  p_expected_revision integer,
  p_reason text,
  p_recorded_at timestamptz,
  p_actor_principal_id uuid,
  p_action_invocation_id uuid
)
RETURNS TABLE (
  outcome text,
  changed boolean,
  current_revision integer,
  assignment_id text,
  price_group_module_id text,
  price_group_resource_type text,
  price_group_resource_id text,
  catalog_revision integer,
  compatibility_contract_id text,
  compatibility_contract_revision integer,
  definition_revision integer,
  effective_from timestamptz,
  effective_to timestamptz,
  lifecycle text,
  revision integer,
  reason text,
  recorded_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
SET row_security = on
AS $$
DECLARE
  v_profile commerce_customer_context.customer_profiles%ROWTYPE;
  v_assignment commerce_customer_context.customer_price_group_assignments%ROWTYPE;
BEGIN
  IF current_setting('ontos.tenant_id', true) IS DISTINCT FROM p_tenant_id::text
     OR current_setting('ontos.legal_entity_id', true) IS DISTINCT FROM p_legal_entity_id::text
  THEN
    RETURN QUERY SELECT 'SCOPE_MISMATCH'::text, false, 0, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::integer, NULL::text, NULL::integer, NULL::integer,
      NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::integer, NULL::text,
      NULL::timestamptz;
    RETURN;
  END IF;

  IF p_effective_at < p_recorded_at THEN
    RETURN QUERY SELECT 'RETROACTIVE_SCHEDULE'::text, false, 0, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::integer, NULL::text, NULL::integer, NULL::integer,
      NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::integer, NULL::text,
      NULL::timestamptz;
    RETURN;
  END IF;

  SELECT profile.*
  INTO v_profile
  FROM commerce_customer_context.customer_profiles AS profile
  WHERE profile.tenant_id = p_tenant_id
    AND profile.legal_entity_id = p_legal_entity_id
    AND profile.customer_profile_id::text = p_profile_id
    AND profile.profile_kind = p_profile_kind
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, false, 0, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::integer, NULL::text, NULL::integer, NULL::integer,
      NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::integer, NULL::text,
      NULL::timestamptz;
    RETURN;
  END IF;

  IF (p_profile_kind = 'RETAIL' AND (
      p_counterparty_resource_id IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM commerce_customer_context.retail_customer_profiles AS retail
        WHERE retail.tenant_id = p_tenant_id
          AND retail.legal_entity_id = p_legal_entity_id
          AND retail.retail_customer_profile_id = v_profile.customer_profile_id
      )
    ))
    OR (p_profile_kind = 'COUNTERPARTY' AND NOT EXISTS (
      SELECT 1 FROM commerce_customer_context.counterparty_purchasing_profiles AS counterparty
      WHERE counterparty.tenant_id = p_tenant_id
        AND counterparty.legal_entity_id = p_legal_entity_id
        AND counterparty.counterparty_purchasing_profile_id = v_profile.customer_profile_id
        AND p_counterparty_resource_id IS NOT NULL
        AND counterparty.counterparty_resource_id = p_counterparty_resource_id
    ))
    OR p_profile_kind NOT IN ('RETAIL', 'COUNTERPARTY')
  THEN
    RETURN QUERY SELECT 'PROFILE_MISMATCH'::text, false, 0, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::integer, NULL::text, NULL::integer, NULL::integer,
      NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::integer, NULL::text,
      NULL::timestamptz;
    RETURN;
  END IF;

  SELECT assignment.*
  INTO v_assignment
  FROM commerce_customer_context.customer_price_group_assignments AS assignment
  WHERE assignment.tenant_id = p_tenant_id
    AND assignment.legal_entity_id = p_legal_entity_id
    AND assignment.customer_price_group_assignment_id::text = p_assignment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'ASSIGNMENT_NOT_FOUND'::text, false, 0, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::integer, NULL::text, NULL::integer, NULL::integer,
      NULL::timestamptz, NULL::timestamptz, NULL::text, NULL::integer, NULL::text,
      NULL::timestamptz;
    RETURN;
  END IF;

  IF v_assignment.customer_profile_id <> v_profile.customer_profile_id THEN
    RETURN QUERY SELECT 'PROFILE_MISMATCH'::text, false, v_assignment.revision,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- A cancelled assignment retains the requested cancellation instant in effective_to. Only the
  -- exact same schedule is replay-equivalent; changing it is an explicit removal conflict.
  IF v_assignment.lifecycle = 'CANCELLED' THEN
    IF v_assignment.effective_to IS DISTINCT FROM p_effective_at THEN
      RETURN QUERY SELECT 'REMOVAL_CONFLICT'::text, false, v_assignment.revision,
        NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
        NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
        NULL::integer, NULL::text, NULL::timestamptz;
    ELSE
      RETURN QUERY SELECT 'REMOVED'::text, false, v_assignment.revision,
        v_assignment.customer_price_group_assignment_id::text, v_assignment.price_group_module_id,
        v_assignment.price_group_resource_type, v_assignment.price_group_resource_id,
        v_assignment.catalog_revision, v_assignment.compatibility_contract_id,
        v_assignment.compatibility_contract_revision, v_assignment.definition_revision,
        v_assignment.effective_from, v_assignment.effective_to, v_assignment.lifecycle,
        v_assignment.revision, v_assignment.reason, v_assignment.recorded_at;
    END IF;
    RETURN;
  END IF;

  -- An ended assignment replays only at the already-retained boundary. An ACTIVE assignment that
  -- was created with this exact finite boundary is already absent from the requested instant, so
  -- removing it there is business-equivalent too and must not publish a changed-only removal fact.
  IF v_assignment.lifecycle IN ('ACTIVE', 'ENDED')
     AND v_assignment.effective_to = p_effective_at
  THEN
    RETURN QUERY SELECT 'REMOVED'::text, false, v_assignment.revision,
      v_assignment.customer_price_group_assignment_id::text, v_assignment.price_group_module_id,
      v_assignment.price_group_resource_type, v_assignment.price_group_resource_id,
      v_assignment.catalog_revision, v_assignment.compatibility_contract_id,
      v_assignment.compatibility_contract_revision, v_assignment.definition_revision,
      v_assignment.effective_from, v_assignment.effective_to, v_assignment.lifecycle,
      v_assignment.revision, v_assignment.reason, v_assignment.recorded_at;
    RETURN;
  END IF;

  IF v_assignment.revision <> p_expected_revision THEN
    RETURN QUERY SELECT 'REVISION_CONFLICT'::text, false, v_assignment.revision,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- An end still ahead is brought forward for a profile of an open reconciliation case, which could not complete
  -- before it.
  IF NOT (v_assignment.lifecycle = 'ACTIVE' OR (v_assignment.lifecycle = 'ENDED' AND EXISTS (
       SELECT 1
         FROM commerce_customer_context.profile_reconciliation_case_members AS member
         JOIN commerce_customer_context.profile_reconciliation_cases AS reconciliation
           USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
        WHERE member.tenant_id = p_tenant_id AND member.legal_entity_id = p_legal_entity_id
          AND member.customer_profile_id = v_profile.customer_profile_id AND reconciliation.lifecycle <> 'COMPLETED'
     )))
     OR (v_assignment.effective_to IS NOT NULL AND p_effective_at > v_assignment.effective_to)
  THEN
    RETURN QUERY SELECT 'REMOVAL_CONFLICT'::text, false, v_assignment.revision,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::integer, NULL::text,
      NULL::integer, NULL::integer, NULL::timestamptz, NULL::timestamptz, NULL::text,
      NULL::integer, NULL::text, NULL::timestamptz;
    RETURN;
  END IF;

  -- Preserve assignment-creation attribution; the Remove Action owns immutable transition evidence.
  UPDATE commerce_customer_context.customer_price_group_assignments AS assignment
  SET effective_to = p_effective_at,
      lifecycle = CASE
        WHEN p_effective_at <= assignment.effective_from THEN 'CANCELLED'
        ELSE 'ENDED'
      END,
      revision = assignment.revision + 1
  WHERE assignment.tenant_id = p_tenant_id
    AND assignment.legal_entity_id = p_legal_entity_id
    AND assignment.customer_price_group_assignment_id = v_assignment.customer_price_group_assignment_id
  RETURNING * INTO v_assignment;

  RETURN QUERY SELECT 'REMOVED'::text, true, v_assignment.revision,
    v_assignment.customer_price_group_assignment_id::text, v_assignment.price_group_module_id,
    v_assignment.price_group_resource_type, v_assignment.price_group_resource_id,
    v_assignment.catalog_revision, v_assignment.compatibility_contract_id,
    v_assignment.compatibility_contract_revision, v_assignment.definition_revision,
    v_assignment.effective_from, v_assignment.effective_to, v_assignment.lifecycle,
    v_assignment.revision, v_assignment.reason, v_assignment.recorded_at;
END;
$$;
