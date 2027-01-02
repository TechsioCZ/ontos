-- A company's price class is assigned to the exact profile, at the exact revision, this job's profile effect returned.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.record_symmy_resolved_effect(p_tenant uuid,p_job uuid,p_effect uuid,p_token uuid,p_version integer,p_resolved jsonb)
RETURNS TABLE(applied boolean) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE
  v_effect symmy_integration.job_effects%ROWTYPE;
  v_count integer;
  v_expected_policy jsonb;
  v_admitted_policy jsonb;
  v_product_receipt jsonb;
  v_variant_receipt jsonb;
  v_variant_ref jsonb;
  v_complete_transition boolean := false;
  v_gtin_transition boolean := false;
  v_name_transition boolean := false;
  v_name_payload jsonb;
  v_name_assertion jsonb;
  v_name_source jsonb;
  v_name_parent_effect jsonb;
  v_name_parent_receipt jsonb;
  v_name_parent_assertion jsonb;
  v_name_party_ref jsonb;
  v_name_selector jsonb;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id',true),'')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE='42501'; END IF;
  SELECT * INTO v_effect FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job AND e.effect_id=p_effect FOR UPDATE;
  IF NOT FOUND OR v_effect.state<>'attempting' OR v_effect.claim_token IS DISTINCT FROM p_token OR v_effect.version IS DISTINCT FROM p_version OR v_effect.lease_until<=clock_timestamp() THEN
    RETURN QUERY SELECT false; RETURN; END IF;
  IF jsonb_typeof(p_resolved) IS DISTINCT FROM 'object'
    OR (p_resolved-'intent'-'ref') IS DISTINCT FROM (v_effect.effect-'intent'-'ref')
    OR ((p_resolved->'ref')-'originalTarget') IS DISTINCT FROM ((v_effect.effect->'ref')-'originalTarget')
    OR (v_effect.effect#>'{ref,originalTarget}' IS NOT NULL AND p_resolved#>'{ref,originalTarget}' IS DISTINCT FROM v_effect.effect#>'{ref,originalTarget}')
    OR (p_resolved#>'{ref,originalTarget}' IS NOT NULL AND
      (p_resolved#>>'{ref,originalTarget,tenantId}' IS DISTINCT FROM p_tenant::text OR p_resolved#>>'{ref,originalTarget,moduleId}' IS DISTINCT FROM v_effect.effect#>>'{ref,operation,moduleId}')) THEN
      RAISE EXCEPTION 'resolved effect changes original identity' USING ERRCODE='22023'; END IF;
  IF jsonb_typeof(v_effect.effect->'intent') IS DISTINCT FROM 'object'
    OR jsonb_typeof(v_effect.effect#>'{intent,_tag}') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_resolved->'intent') IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_resolved#>'{intent,_tag}') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'invalid dependent command intent' USING ERRCODE='22023'; END IF;
  IF v_effect.effect#>>'{intent,request,_tag}' = 'ProvisionSourceStockItem' THEN
    v_expected_policy := p_resolved#>'{intent,payload,expectedPolicy}';
    v_admitted_policy := (v_effect.effect#>'{intent,request,source}') - 'policyRef' - 'additionalUnits';
    IF v_effect.effect#>'{intent,request,unitRef}' IS NOT NULL THEN
      IF v_effect.effect#>'{intent,request,unitRef}' IS DISTINCT FROM v_admitted_policy->'unitRef'
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(v_effect.effect#>'{intent,request,source,additionalUnits}') AS unit
          WHERE unit->'unitRef' = v_effect.effect#>'{intent,request,unitRef}'
        ) THEN RAISE EXCEPTION 'provisioning resolution changes admitted source' USING ERRCODE='22023'; END IF;
      v_admitted_policy := jsonb_set(v_admitted_policy, '{unitRef}', v_effect.effect#>'{intent,request,unitRef}');
    END IF;
    IF p_resolved#>>'{intent,_tag}' IS DISTINCT FROM 'InventoryProvision'
      OR p_resolved#>'{intent,source}' IS DISTINCT FROM v_effect.effect#>'{intent,request,source}'
      OR p_resolved#>'{intent,payload,itemKey}' IS DISTINCT FROM v_effect.effect#>'{intent,request,itemKey}'
      OR p_resolved#>'{intent,payload,policyRef}' IS DISTINCT FROM v_effect.effect#>'{intent,request,source,policyRef}'
      OR p_resolved#>'{ref,originalTarget}' IS DISTINCT FROM v_effect.effect#>'{intent,request,source,policyRef}'
      OR jsonb_typeof(v_expected_policy) IS DISTINCT FROM 'object'
      OR (v_expected_policy-'locations') IS DISTINCT FROM (v_admitted_policy-'locations')
      OR jsonb_typeof(v_expected_policy->'locations') IS DISTINCT FROM 'array'
      OR jsonb_typeof(v_admitted_policy->'locations') IS DISTINCT FROM 'array'
      OR (SELECT jsonb_agg(location ORDER BY location) FROM jsonb_array_elements(v_expected_policy->'locations') AS location)
        IS DISTINCT FROM
        (SELECT jsonb_agg(location ORDER BY location) FROM jsonb_array_elements(v_admitted_policy->'locations') AS location)
    THEN RAISE EXCEPTION 'provisioning resolution changes admitted source' USING ERRCODE='22023'; END IF;
  END IF;
  -- The only GTIN resolution is the admitted candidate on this job's exact settled parent receipts.
  -- candidateJson is JSON text inside a JSONB string; never cast it to JSONB (invalid candidates may contain NUL).
  IF v_effect.effect#>>'{intent,_tag}'='CatalogProductDependentEffect'
    AND v_effect.effect#>>'{intent,request,_tag}'='ConfirmVariantGtin' THEN
    IF v_effect.effect#>'{ref,operation}' IS DISTINCT FROM jsonb_build_object(
        'moduleId','commerce.catalog','entrypointKey','commerce.catalog.confirm-gtin','schemaVersion','1')
      OR v_effect.effect#>>'{ref,occurrence,record,entityKind}' IS DISTINCT FROM 'VARIANT' THEN
      RAISE EXCEPTION 'GTIN resolution changes admitted owner operation' USING ERRCODE='22023'; END IF;
    SELECT count(*), (jsonb_agg(parent.owner_receipt))->0 INTO v_count,v_product_receipt
    FROM symmy_integration.job_effects parent
    JOIN symmy_integration.import_jobs job ON job.tenant_id=parent.tenant_id AND job.job_id=parent.job_id
    CROSS JOIN LATERAL jsonb_array_elements(job.execution_plan->'items') item
    WHERE parent.tenant_id=p_tenant AND parent.job_id=p_job
      AND parent.item_id::text=item->>'itemId'
      AND item->>'itemKey'=v_effect.effect#>>'{intent,parent,itemKey}'
      AND parent.effect_key=v_effect.effect#>>'{intent,parent,effectKey}'
      AND parent.state='settled' AND parent.outcome->>'status' IN ('accepted_change','accepted_no_change','duplicate')
      AND parent.effect#>>'{ref,operation,moduleId}'='commerce.catalog'
      AND parent.effect#>>'{ref,operation,entrypointKey}' IN ('commerce.catalog.create-product','commerce.catalog.bind-initial-variant-source')
      AND parent.owner_receipt->>'_tag'='ProductCreated'
      AND ((v_effect.effect->'dependsOn') @> jsonb_build_array(v_effect.effect#>'{intent,parent}')
        OR (parent.item_id=v_effect.item_id AND (v_effect.effect->'dependsOn') @> jsonb_build_array(parent.effect_key)));
    IF v_count<>1 OR v_product_receipt#>>'{productRef,tenantId}' IS DISTINCT FROM p_tenant::text
      OR v_product_receipt#>>'{productRef,moduleId}' IS DISTINCT FROM 'commerce.catalog'
      OR v_product_receipt#>>'{productRef,resourceType}' IS DISTINCT FROM 'commerce.catalog.product' THEN
      RAISE EXCEPTION 'GTIN resolution has no exact Product parent receipt' USING ERRCODE='22023'; END IF;
    v_variant_ref := v_product_receipt->'initialVariantRef';
    -- A further Variant Catalog already holds has no create in this job, so the admitted command names it.
    IF v_effect.effect#>'{intent,variantParent}' IS NULL AND v_effect.effect#>'{intent,variantRef}' IS NOT NULL THEN
      v_variant_ref := v_effect.effect#>'{intent,variantRef}';
    END IF;
    IF v_effect.effect#>'{intent,variantParent}' IS NOT NULL THEN
      SELECT count(*), (jsonb_agg(parent.owner_receipt))->0 INTO v_count,v_variant_receipt
      FROM symmy_integration.job_effects parent
      JOIN symmy_integration.import_jobs job ON job.tenant_id=parent.tenant_id AND job.job_id=parent.job_id
      CROSS JOIN LATERAL jsonb_array_elements(job.execution_plan->'items') item
      WHERE parent.tenant_id=p_tenant AND parent.job_id=p_job
        AND parent.item_id::text=item->>'itemId'
        AND item->>'itemKey'=v_effect.effect#>>'{intent,variantParent,itemKey}'
        AND parent.effect_key=v_effect.effect#>>'{intent,variantParent,effectKey}'
        AND parent.state='settled' AND parent.outcome->>'status' IN ('accepted_change','accepted_no_change','duplicate')
        AND parent.effect#>>'{ref,operation,moduleId}'='commerce.catalog'
        AND parent.effect#>>'{ref,operation,entrypointKey}'='commerce.catalog.create-variant'
        AND parent.owner_receipt->>'_tag'='VariantCreated'
        AND ((v_effect.effect->'dependsOn') @> jsonb_build_array(v_effect.effect#>'{intent,variantParent}')
          OR (parent.item_id=v_effect.item_id AND (v_effect.effect->'dependsOn') @> jsonb_build_array(parent.effect_key)));
      IF v_count<>1 OR v_variant_receipt->'productRef' IS DISTINCT FROM v_product_receipt->'productRef' THEN
        RAISE EXCEPTION 'GTIN resolution has no exact Variant parent receipt' USING ERRCODE='22023'; END IF;
      v_variant_ref := v_variant_receipt->'variantRef';
    END IF;
    IF v_variant_ref->>'tenantId' IS DISTINCT FROM p_tenant::text
      OR v_variant_ref->>'moduleId' IS DISTINCT FROM 'commerce.catalog'
      OR v_variant_ref->>'resourceType' IS DISTINCT FROM 'commerce.catalog.variant'
      OR jsonb_typeof(v_variant_ref->'resourceId') IS DISTINCT FROM 'string'
      OR v_effect.effect#>'{ref,originalTarget}' IS NOT NULL
      OR p_resolved#>'{ref,originalTarget}' IS DISTINCT FROM v_variant_ref
      OR jsonb_typeof(p_resolved#>'{intent,payload,code}') IS DISTINCT FROM 'string'
      OR p_resolved#>>'{intent,payload,code}' !~ '^(?:[0-9]{8}|[0-9]{12}|[0-9]{13}|[0-9]{14})$'
      OR v_effect.effect#>>'{intent,request,payload,candidateJson}' IS DISTINCT FROM (p_resolved#>'{intent,payload,code}')::text
      OR p_resolved->'intent' IS DISTINCT FROM jsonb_build_object(
        '_tag','CatalogConfirmGtin','productRef',v_product_receipt->'productRef',
        'payload',((v_effect.effect#>'{intent,request,payload}') - 'candidateJson') || jsonb_build_object(
          'code',p_resolved#>'{intent,payload,code}',
          'expectedRevision',COALESCE(v_effect.effect#>'{intent,request,payload,expectedRevision}','0'::jsonb),
          'target',jsonb_build_object('kind','VARIANT','tenantId',p_tenant,'variantId',v_variant_ref->'resourceId')))
    THEN RAISE EXCEPTION 'GTIN resolution changes admitted candidate or exact target' USING ERRCODE='22023'; END IF;
    v_gtin_transition := true;
  END IF;
  -- Company-name resolution is a separate occurrence, not an extra write hidden in CREATE/MATCH.
  -- The selector and revision are optimistic owner metadata, never source ownership or write authority.
  -- Party rederives their currentness and the name's source lineage under its own native writer locks.
  IF v_effect.effect#>>'{intent,_tag}'='UpdateOrganizationNameFromParty' THEN
    IF v_effect.resolved_effect IS NULL AND (
      v_effect.owner_executor_principal_id IS NOT NULL OR v_effect.owner_invocation_id IS NOT NULL
      OR v_effect.owner_request_hash IS NOT NULL OR v_effect.owner_auth_context_ref IS NOT NULL
      OR v_effect.owner_receipt IS NOT NULL
      OR NOT symmy_integration.symmy_original_route_active(p_tenant,p_job)
    ) THEN RETURN QUERY SELECT false; RETURN; END IF;
    IF v_effect.effect#>'{ref,operation}' IS DISTINCT FROM jsonb_build_object(
        'moduleId','party.registry','entrypointKey','party.registry.update-party','schemaVersion','1')
      OR v_effect.effect#>'{ref,originalTarget}' IS NOT NULL
      OR v_effect.effect#>>'{ref,occurrence,record,route,tenantId}' IS DISTINCT FROM p_tenant::text
      OR (v_effect.effect->'intent') - ARRAY['_tag','fromPartyEffect','payload'] IS DISTINCT FROM '{}'::jsonb
      OR jsonb_typeof(v_effect.effect#>'{intent,fromPartyEffect}') IS DISTINCT FROM 'object'
      OR (v_effect.effect#>'{intent,fromPartyEffect}') - ARRAY['itemKey','effectKey'] IS DISTINCT FROM '{}'::jsonb
      OR jsonb_typeof(v_effect.effect#>'{intent,fromPartyEffect,itemKey}') IS DISTINCT FROM 'string'
      OR jsonb_typeof(v_effect.effect#>'{intent,fromPartyEffect,effectKey}') IS DISTINCT FROM 'string'
    THEN RAISE EXCEPTION 'name resolution changes admitted owner or dependency' USING ERRCODE='22023'; END IF;
    v_name_payload := v_effect.effect#>'{intent,payload}';
    IF jsonb_typeof(v_name_payload) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'name resolution has no bounded payload' USING ERRCODE='22023'; END IF;
    IF v_name_payload ?| ARRAY['partyRef','expectedRevision','expectedSourceNameAssertion']
      OR v_name_payload - ARRAY['businessName','partyType','provenanceMethod','provenanceSource','subjectEvidence','validFrom'] IS DISTINCT FROM '{}'::jsonb
      OR jsonb_typeof(v_name_payload->'businessName') IS DISTINCT FROM 'string'
      OR NOT coalesce(char_length(v_name_payload->>'businessName') BETWEEN 1 AND 300
        AND btrim(v_name_payload->>'businessName')=v_name_payload->>'businessName',false)
      OR (v_name_payload ? 'partyType' AND v_name_payload->>'partyType' IS DISTINCT FROM 'ORGANIZATION')
      OR v_name_payload->>'provenanceMethod' IS DISTINCT FROM 'CLIENT_SOURCE_ASSERTION'
      OR jsonb_typeof(v_name_payload->'validFrom') IS DISTINCT FROM 'string'
      OR jsonb_array_length(CASE WHEN jsonb_typeof(v_name_payload->'subjectEvidence')='array'
        THEN v_name_payload->'subjectEvidence' ELSE '[]'::jsonb END)<>1
    THEN RAISE EXCEPTION 'name resolution is not a name-only admitted template' USING ERRCODE='22023'; END IF;
    v_name_source := jsonb_build_object(
      'issuer',v_effect.effect#>'{ref,occurrence,record,issuerId}',
      'namespace',v_effect.effect#>'{ref,occurrence,record,sourceNamespace}',
      'recordType',v_effect.effect#>'{ref,occurrence,record,entityKind}',
      'routeRef',v_effect.effect#>'{ref,occurrence,record,route,integrationRouteId}');
    v_name_assertion := v_name_payload#>'{subjectEvidence,0}';
    IF jsonb_typeof(v_name_assertion) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'name resolution has no exact source assertion' USING ERRCODE='22023'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_each(v_name_source) AS fact(key,value)
        WHERE jsonb_typeof(value) IS DISTINCT FROM 'string'
          OR char_length(value#>>'{}') NOT BETWEEN 1 AND 200 OR btrim(value#>>'{}')<>value#>>'{}')
      OR v_name_assertion - ARRAY['kind','observedSubject','occurrenceId','recordId','source','sourceObservedAt','statement','subjectKey'] IS DISTINCT FROM '{}'::jsonb
      OR v_name_assertion->>'kind' IS DISTINCT FROM 'CLIENT_SOURCE_ASSERTION'
      OR v_name_assertion->>'observedSubject' IS DISTINCT FROM 'ORGANIZATION'
      OR v_name_assertion->>'statement' IS DISTINCT FROM 'The qualified source record explicitly declares an organization.'
      OR v_name_assertion->'source' IS DISTINCT FROM v_name_source
      OR v_name_payload->>'provenanceSource' IS DISTINCT FROM v_name_source->>'routeRef'
      OR jsonb_typeof(v_name_assertion->'sourceObservedAt') IS DISTINCT FROM 'string'
      OR jsonb_typeof(v_name_assertion->'recordId') IS DISTINCT FROM 'string'
      OR NOT coalesce(char_length(v_name_assertion->>'recordId') BETWEEN 1 AND 200
        AND btrim(v_name_assertion->>'recordId')=v_name_assertion->>'recordId',false)
      OR v_name_assertion->>'recordId' IS DISTINCT FROM v_effect.effect#>>'{ref,occurrence,record,sourceRecordId}'
      OR v_name_assertion->>'subjectKey' IS DISTINCT FROM v_name_assertion->>'recordId'
      OR jsonb_typeof(v_name_assertion->'occurrenceId') IS DISTINCT FROM 'string'
      OR NOT coalesce(char_length(v_name_assertion->>'occurrenceId') BETWEEN 1 AND 200
        AND btrim(v_name_assertion->>'occurrenceId')=v_name_assertion->>'occurrenceId',false)
      OR v_name_assertion->>'occurrenceId' IS DISTINCT FROM v_effect.effect#>>'{ref,occurrence,occurrenceId}'
    THEN RAISE EXCEPTION 'name resolution changes qualified source assertion' USING ERRCODE='22023'; END IF;
    SELECT count(*), (jsonb_agg(parent.effect))->0, (jsonb_agg(parent.owner_receipt))->0
    INTO v_count,v_name_parent_effect,v_name_parent_receipt
    FROM symmy_integration.job_effects parent
    JOIN symmy_integration.import_jobs job ON job.tenant_id=parent.tenant_id AND job.job_id=parent.job_id
    CROSS JOIN LATERAL jsonb_array_elements(job.execution_plan->'items') item
    WHERE parent.tenant_id=p_tenant AND parent.job_id=p_job
      AND parent.item_id::text=item->>'itemId'
      AND item->>'itemKey'=v_effect.effect#>>'{intent,fromPartyEffect,itemKey}'
      AND parent.effect_key=v_effect.effect#>>'{intent,fromPartyEffect,effectKey}'
      AND parent.state='settled' AND parent.outcome->>'status' IN ('accepted_change','accepted_no_change','duplicate')
      AND parent.outcome->>'effectId'=parent.effect_id::text AND parent.outcome->>'owner'='party.registry'
      AND parent.owner_executor_principal_id IS NOT NULL AND parent.owner_invocation_id IS NOT NULL
      AND coalesce(parent.owner_request_hash ~ '^[a-f0-9]{64}$',false)
      AND coalesce(char_length(parent.owner_auth_context_ref)>0,false)
      AND (NOT parent.owner_receipt ? 'actionInvocationId'
        OR parent.owner_receipt->>'actionInvocationId'=parent.owner_invocation_id::text)
      AND parent.owner_receipt->>'_tag' IN ('PartyCreated','PartyMatched')
      AND parent.owner_receipt - ARRAY['_tag','partyRef','actionInvocationId']='{}'::jsonb
      AND (parent.effect#>'{ref,operation}'=jsonb_build_object(
          'moduleId','party.registry','entrypointKey','party.registry.create-party','schemaVersion','1')
        AND parent.effect#>>'{intent,_tag}'='PartyCreate'
        OR parent.effect#>'{ref,operation}'=jsonb_build_object(
          'moduleId','party.registry','entrypointKey','party.registry.match-party','schemaVersion','1')
        AND parent.effect#>>'{intent,_tag}'='PartyMatch')
      AND ((v_effect.effect->'dependsOn') @> jsonb_build_array(v_effect.effect#>'{intent,fromPartyEffect}')
        OR (parent.item_id=v_effect.item_id AND (v_effect.effect->'dependsOn') @> jsonb_build_array(parent.effect_key)));
    IF v_count<>1 THEN
      RAISE EXCEPTION 'name resolution has no unique acknowledged Party parent' USING ERRCODE='22023'; END IF;
    v_name_party_ref := v_name_parent_receipt->'partyRef';
    v_name_parent_assertion := v_name_parent_effect#>'{intent,payload,candidate,subjectEvidence,0}';
    IF v_name_party_ref IS DISTINCT FROM jsonb_build_object('moduleId','party.registry',
        'resourceType','party.registry.party','tenantId',p_tenant,'resourceId',v_name_party_ref->'resourceId')
      OR NOT coalesce(v_name_party_ref->>'resourceId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',false)
      OR v_name_parent_effect#>'{ref,occurrence,record}' IS DISTINCT FROM v_effect.effect#>'{ref,occurrence,record}'
      OR v_name_parent_effect#>'{ref,mappingVersion}' IS DISTINCT FROM v_effect.effect#>'{ref,mappingVersion}'
      OR v_name_parent_effect#>'{ref,routeRevision}' IS DISTINCT FROM v_effect.effect#>'{ref,routeRevision}'
      OR v_name_parent_effect#>>'{ref,occurrence,occurrenceId}' IS NOT DISTINCT FROM v_name_assertion->>'occurrenceId'
      OR v_name_parent_effect#>>'{intent,payload,candidate,partyType}' IS DISTINCT FROM 'ORGANIZATION'
      OR v_name_parent_effect#>'{intent,payload,candidate,evidenceRefs}' IS DISTINCT FROM '[]'::jsonb
      OR jsonb_typeof(v_name_parent_effect#>'{intent,payload,candidate,businessName}') IS DISTINCT FROM 'string'
      OR v_name_parent_effect#>'{intent,payload,candidate,provenance}' IS DISTINCT FROM jsonb_build_object(
        'method','CLIENT_SOURCE_ASSERTION','source',v_name_source->>'routeRef')
      OR jsonb_array_length(CASE WHEN jsonb_typeof(v_name_parent_effect#>'{intent,payload,candidate,subjectEvidence}')='array'
        THEN v_name_parent_effect#>'{intent,payload,candidate,subjectEvidence}' ELSE '[]'::jsonb END)<>1
      OR v_name_parent_assertion->>'kind' IS DISTINCT FROM 'CLIENT_SOURCE_ASSERTION'
      OR v_name_parent_assertion->>'observedSubject' IS DISTINCT FROM 'ORGANIZATION'
      OR v_name_parent_assertion->>'statement' IS DISTINCT FROM 'The qualified source record explicitly declares an organization.'
      OR v_name_parent_assertion->'source' IS DISTINCT FROM v_name_source
      OR v_name_parent_assertion->>'recordId' IS DISTINCT FROM v_name_assertion->>'recordId'
      OR v_name_parent_assertion->>'subjectKey' IS DISTINCT FROM v_name_assertion->>'recordId'
      OR v_name_parent_assertion->>'occurrenceId' IS DISTINCT FROM v_name_parent_effect#>>'{ref,occurrence,occurrenceId}'
      OR jsonb_typeof(v_name_parent_assertion->'occurrenceId') IS DISTINCT FROM 'string'
      OR jsonb_typeof(v_name_parent_assertion->'sourceObservedAt') IS DISTINCT FROM 'string'
      OR (v_name_parent_effect#>'{intent,payload}') - ARRAY['candidate'] IS DISTINCT FROM '{}'::jsonb
      OR (v_name_parent_effect#>'{intent,payload,candidate}') - ARRAY['businessName','evidenceRefs','officialIdentifiers','partyType','provenance','subjectEvidence','validFrom'] IS DISTINCT FROM '{}'::jsonb
      OR v_name_parent_assertion - ARRAY['kind','observedSubject','occurrenceId','recordId','source','sourceObservedAt','statement','subjectKey'] IS DISTINCT FROM '{}'::jsonb
    THEN RAISE EXCEPTION 'name resolution changes exact organization parent identity' USING ERRCODE='22023'; END IF;
    v_name_selector := p_resolved#>'{intent,payload,expectedSourceNameAssertion}';
    IF jsonb_typeof(v_name_selector) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'name resolution requires an exact native assertion selector' USING ERRCODE='22023'; END IF;
    IF v_name_selector - ARRAY['assertionId','assertionRevision'] IS DISTINCT FROM '{}'::jsonb
      OR jsonb_typeof(v_name_selector->'assertionId') IS DISTINCT FROM 'string'
      OR NOT coalesce(v_name_selector->>'assertionId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',false)
      OR jsonb_typeof(v_name_selector->'assertionRevision') IS DISTINCT FROM 'string'
      OR NOT coalesce(v_name_selector->>'assertionRevision' ~ '^[a-f0-9]{64}$',false)
      OR jsonb_typeof(p_resolved#>'{intent,payload,expectedRevision}') IS DISTINCT FROM 'number'
      OR NOT coalesce(p_resolved#>>'{intent,payload,expectedRevision}' ~ '^[1-9][0-9]*$',false)
      OR p_resolved#>'{ref,originalTarget}' IS DISTINCT FROM v_name_party_ref
      OR p_resolved->'intent' IS DISTINCT FROM jsonb_build_object('_tag','PartyUpdate','payload',
        v_name_payload || jsonb_build_object('partyRef',v_name_party_ref,
          'expectedRevision',p_resolved#>'{intent,payload,expectedRevision}',
          'expectedSourceNameAssertion',v_name_selector))
    THEN RAISE EXCEPTION 'name resolution changes admitted payload or exact native target' USING ERRCODE='22023'; END IF;
    v_name_transition := true;
  END IF;
  -- A COMPLETE is a single-variant Product's own dependent effect. The indexed sibling is its only
  -- creation witness. No other item's receipt and no current Catalog text can replace it on retry.
  IF v_effect.effect#>>'{ref,operation,entrypointKey}' = 'commerce.catalog.complete-source-products-bulk'
    OR p_resolved#>>'{intent,_tag}' = 'CatalogReadinessComplete' THEN
    DECLARE
      request jsonb := v_effect.effect#>'{intent,request}';
      parent_ref jsonb := v_effect.effect#>'{intent,parent}';
      creation jsonb;
      source jsonb;
      record_ref jsonb := v_effect.effect#>'{ref,occurrence,record}';
      resumed boolean;
    BEGIN
      IF v_effect.effect_key <> 'readiness-complete'
        OR v_effect.effect#>'{ref,operation}' IS DISTINCT FROM jsonb_build_object('moduleId','commerce.catalog',
          'entrypointKey','commerce.catalog.complete-source-products-bulk','schemaVersion','1')
        OR record_ref->>'entityKind' IS DISTINCT FROM 'PRODUCT'
        OR record_ref#>>'{route,tenantId}' IS DISTINCT FROM p_tenant::text
        OR v_effect.effect#>'{ref,originalTarget}' IS NOT NULL
        OR v_effect.effect#>>'{intent,_tag}' IS DISTINCT FROM 'CatalogProductDependentEffect'
        OR v_effect.effect->'intent' ?| ARRAY['variantParent','variantRef']
        OR parent_ref->>'effectKey' IS DISTINCT FROM 'product-create'
        OR jsonb_typeof(parent_ref->'itemKey') IS DISTINCT FROM 'string'
        OR NOT coalesce((v_effect.effect->'dependsOn') @> jsonb_build_array(parent_ref),false)
        OR request->>'_tag' IS DISTINCT FROM 'CatalogReadiness' OR request->>'step' IS DISTINCT FROM 'COMPLETE'
        OR request->>'kind' IS DISTINCT FROM 'AXIS_FREE_UNTYPED'
        OR request#>>'{unitRef,tenantId}' IS DISTINCT FROM p_tenant::text
        OR request#>>'{unitRef,moduleId}' IS DISTINCT FROM 'commerce.catalog'
        OR request#>>'{unitRef,resourceType}' IS DISTINCT FROM 'commerce.catalog.product-unit'
        OR jsonb_typeof(request#>'{unitRef,resourceId}') IS DISTINCT FROM 'string'
        OR jsonb_typeof(request->'divisible') IS DISTINCT FROM 'boolean'
        OR jsonb_typeof(request->'evidenceRefs') IS DISTINCT FROM 'array' OR request->'evidenceRefs' = '[]'::jsonb
        OR jsonb_typeof(request->'locale') IS DISTINCT FROM 'string' OR jsonb_typeof(request->'name') IS DISTINCT FROM 'string'
      THEN RAISE EXCEPTION 'invalid admitted Product completion' USING ERRCODE='22023'; END IF;
      SELECT parent.effect#>'{intent,payload}', parent.owner_receipt, parent.outcome->>'status'='duplicate'
        INTO creation,v_product_receipt,resumed
      FROM symmy_integration.job_effects parent
      WHERE parent.tenant_id=p_tenant AND parent.job_id=p_job AND parent.item_id=v_effect.item_id
        AND parent.effect_key='product-create' AND parent.state='settled'
        AND parent.outcome->>'status' IN ('accepted_change','duplicate') AND parent.owner_invocation_id IS NOT NULL
        AND parent.effect#>'{ref,occurrence}'=v_effect.effect#>'{ref,occurrence}'
        AND parent.effect#>'{ref,operation}'=jsonb_build_object('moduleId','commerce.catalog',
          'entrypointKey','commerce.catalog.create-product','schemaVersion','2')
        AND parent.effect#>>'{intent,_tag}'='CatalogCreateProduct' AND parent.owner_receipt->>'_tag'='ProductCreated';
      IF NOT FOUND OR v_product_receipt ? 'lifecycle'
        OR v_product_receipt#>>'{productRef,tenantId}' IS DISTINCT FROM p_tenant::text
        OR v_product_receipt#>>'{productRef,moduleId}' IS DISTINCT FROM 'commerce.catalog'
        OR v_product_receipt#>>'{productRef,resourceType}' IS DISTINCT FROM 'commerce.catalog.product'
        OR v_product_receipt#>>'{initialVariantRef,tenantId}' IS DISTINCT FROM p_tenant::text
        OR v_product_receipt#>>'{initialVariantRef,moduleId}' IS DISTINCT FROM 'commerce.catalog'
        OR v_product_receipt#>>'{initialVariantRef,resourceType}' IS DISTINCT FROM 'commerce.catalog.variant'
        OR jsonb_typeof(v_product_receipt->'productRevision') IS DISTINCT FROM 'number'
        OR jsonb_typeof(v_product_receipt->'variantRevision') IS DISTINCT FROM 'number'
        OR v_product_receipt->>'productRevision' !~ '^[1-9][0-9]*$' OR v_product_receipt->>'variantRevision' !~ '^[1-9][0-9]*$'
        OR jsonb_typeof(v_product_receipt->'actionInvocationId') IS DISTINCT FROM 'string'
        OR (resumed AND jsonb_typeof(v_product_receipt->'creation') IS DISTINCT FROM 'object')
      THEN RAISE EXCEPTION 'Product completion requires the original draft receipt' USING ERRCODE='22023'; END IF;
      source := creation->'sourceCorrelation';
      IF jsonb_typeof(source) IS DISTINCT FROM 'object'
        OR source->>'issuerId' IS DISTINCT FROM record_ref->>'issuerId'
        OR source->>'recordNamespace' IS DISTINCT FROM record_ref->>'sourceNamespace'
        OR source->>'recordId' IS DISTINCT FROM record_ref->>'sourceRecordId'
        OR source->>'routeScope' IS DISTINCT FROM record_ref#>>'{route,integrationRouteId}'
        OR source->>'mappingRevision' IS DISTINCT FROM v_effect.effect#>>'{ref,mappingVersion}'
        OR source->>'sourceOccurrenceId' IS DISTINCT FROM v_effect.effect#>>'{ref,occurrence,occurrenceId}'
      THEN RAISE EXCEPTION 'Product completion changes qualified source' USING ERRCODE='22023'; END IF;
      IF resumed THEN
        creation := (creation - ARRAY['name','description']) || (v_product_receipt->'creation');
      END IF;
      IF p_resolved#>'{ref,originalTarget}' IS DISTINCT FROM v_product_receipt->'productRef'
        OR p_resolved->'intent' IS DISTINCT FROM jsonb_build_object('_tag','CatalogReadinessComplete',
          'payload', (request - ARRAY['_tag','kind','step']) || jsonb_build_object(
            'productRef',v_product_receipt->'productRef','variantRef',v_product_receipt->'initialVariantRef',
            'expectedProductRevision',v_product_receipt->'productRevision',
            'expectedVariantRevision',v_product_receipt->'variantRevision',
            'reason','Symmy product import','sourceProduct',creation))
      THEN RAISE EXCEPTION 'Product completion changes admitted facts or target' USING ERRCODE='22023'; END IF;
      v_complete_transition := true;
    END;
  END IF;
  IF v_effect.resolved_effect IS NOT NULL THEN RETURN QUERY SELECT v_effect.resolved_effect=p_resolved; RETURN; END IF;
  IF v_effect.owner_executor_principal_id IS NOT NULL THEN RETURN QUERY SELECT false; RETURN; END IF;
  IF NOT COALESCE((v_name_transition OR (v_effect.effect#>>'{intent,_tag}'='PriceDefineFromGroupEffect' AND p_resolved#>>'{intent,_tag}'='PriceDefine')
    OR (v_effect.effect#>>'{intent,_tag}'='PriceGroupCreateAtCatalogHead' AND p_resolved#>>'{intent,_tag}'='PriceGroupCreate')
    OR (v_effect.effect#>>'{intent,_tag}'='CatalogCreateVariantFromProductEffect' AND p_resolved#>>'{intent,_tag}'='CatalogCreateVariant')
    OR (v_effect.effect#>>'{intent,_tag}'='CatalogProductDependentEffect' AND (
      (v_effect.effect#>>'{intent,request,_tag}'='AddProductCategoryAssignment'
        AND p_resolved#>>'{intent,_tag}'='CatalogAddProductCategoryAssignment'
        AND p_resolved#>>'{intent,payload,categoryRef,tenantId}'=p_tenant::text
        AND p_resolved#>>'{ref,originalTarget,tenantId}'=p_tenant::text
        AND p_resolved#>>'{ref,originalTarget,moduleId}'='commerce.catalog'
        AND p_resolved#>>'{ref,originalTarget,resourceType}'='commerce.catalog.product'
        AND p_resolved#>'{intent,payload}' = ((v_effect.effect#>'{intent,request,payload}') ||
          jsonb_build_object('productRef',p_resolved#>'{ref,originalTarget}')))
      OR v_gtin_transition OR v_complete_transition
      OR (v_effect.effect#>>'{intent,request,_tag}'='UpdateProduct' AND p_resolved#>>'{intent,_tag}'='CatalogUpdateProduct')
      OR (v_effect.effect#>>'{intent,request,_tag}'='SetProductLocalizedFacts'
        AND p_resolved#>>'{intent,_tag}'='CatalogSetProductLocalizedFacts'
        AND p_resolved#>>'{ref,originalTarget,resourceType}'='commerce.catalog.product'
        AND p_resolved#>'{intent,payload,productRef}' = p_resolved#>'{ref,originalTarget}'
        AND (p_resolved#>'{intent,payload}') - 'productRef' - 'expectedRevision' = v_effect.effect#>'{intent,request,payload}')
      OR (v_effect.effect#>>'{intent,request,_tag}'='AssignVariantSku'
        AND p_resolved#>>'{intent,_tag}'='CatalogAssignVariantSku'
        AND p_resolved#>>'{ref,originalTarget,resourceType}'='commerce.catalog.variant'
        AND p_resolved#>'{intent,payload,target}' = jsonb_build_object('kind','VARIANT','tenantId',p_tenant,
          'variantId',p_resolved#>>'{ref,originalTarget,resourceId}')
        AND p_resolved#>'{intent,payload,expectedRevision}' = '0'::jsonb
        AND (p_resolved#>'{intent,payload}') - 'target' - 'expectedRevision' - 'sourceCorrelation' = v_effect.effect#>'{intent,request,payload}')
      OR (v_effect.effect#>>'{intent,request,_tag}'='SetProductSupplementaryFacts' AND p_resolved#>>'{intent,_tag}'='CatalogSetProductSupplementaryFacts')
      OR (v_effect.effect#>>'{intent,request,_tag}'='SetProductCategories'
        AND p_resolved#>>'{intent,_tag}'='CatalogSetProductCategories'
        AND p_resolved#>>'{ref,originalTarget,resourceType}'='commerce.catalog.product'
        AND p_resolved#>'{intent,payload}' = ((v_effect.effect#>'{intent,request,payload}') ||
          jsonb_build_object('productRef',p_resolved#>'{ref,originalTarget}')))
      OR (v_effect.effect#>>'{intent,request,_tag}'='RetireVariantGtin' AND p_resolved#>>'{intent,_tag}'='CatalogRetireGtin')
      OR (v_effect.effect#>>'{intent,request,_tag}'='SetVariantUnit' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessUnit')
      OR (v_effect.effect#>>'{intent,request,_tag}'='HeldCatalogReadiness' AND (
        (v_effect.effect#>>'{intent,request,step}'='AXES' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessAxes') OR
        (v_effect.effect#>>'{intent,request,step}'='CONFIRM' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessConfirm') OR
        (v_effect.effect#>>'{intent,request,step}'='ACTIVATE' AND p_resolved#>>'{intent,_tag}'='CatalogUpdateProduct') OR
        (v_effect.effect#>>'{intent,request,step}'='UNTYPED' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessUntyped') OR
        (v_effect.effect#>>'{intent,request,step}'='RETIRE' AND p_resolved#>>'{intent,_tag}'='CatalogRetireProduct'
          AND p_resolved#>'{intent,payload,productRef}' = p_resolved#>'{ref,originalTarget}'
          AND p_resolved#>>'{ref,originalTarget,resourceType}'='commerce.catalog.product')))
      OR (v_effect.effect#>>'{intent,request,_tag}'='SetVariantLocalizedFacts' AND p_resolved#>>'{intent,_tag}'='CatalogSetVariantLocalizedFacts')
      OR (v_effect.effect#>>'{intent,request,_tag}'='ProvisionSourceStockItem' AND p_resolved#>>'{intent,_tag}'='InventoryProvision')
      OR (v_effect.effect#>>'{intent,request,_tag}'='CatalogReadiness' AND (
        (v_effect.effect#>>'{intent,request,step}'='AXES' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessAxes') OR
        (v_effect.effect#>>'{intent,request,step}'='CONFIRM' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessConfirm') OR
        (v_effect.effect#>>'{intent,request,step}'='NAME' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessName') OR
        (v_effect.effect#>>'{intent,request,step}'='ACTIVATE' AND p_resolved#>>'{intent,_tag}'='CatalogUpdateProduct') OR
        (v_effect.effect#>>'{intent,request,step}'='UNIT' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessUnit') OR
        (v_effect.effect#>>'{intent,request,step}'='UNTYPED' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessUntyped')))
      OR (v_effect.effect#>>'{intent,request,_tag}'='DefinePrice' AND p_resolved#>>'{intent,_tag}'='PriceDefine')))
    OR (v_effect.effect#>>'{intent,_tag}'='CatalogCategoryCreateUnderParent' AND p_resolved#>>'{intent,_tag}'='CatalogCategoryCreate'
      AND p_resolved#>>'{intent,payload,parentRef,tenantId}'=p_tenant::text
      AND (p_resolved#>'{intent,payload}') - 'parentRef' = v_effect.effect#>'{intent,payload}')
    OR (v_effect.effect#>>'{intent,_tag}'='CatalogCategoryMoveUnderParent' AND p_resolved#>>'{intent,_tag}'='CatalogCategoryMove'
      AND p_resolved#>>'{intent,payload,parentRef,tenantId}'=p_tenant::text
      AND (p_resolved#>'{intent,payload}') - 'parentRef' = v_effect.effect#>'{intent,payload}')
    OR (v_effect.effect#>>'{intent,_tag}'='EnsureRetailProfileFromParty' AND p_resolved#>>'{intent,_tag}'='EnsureRetailProfile')
    OR (v_effect.effect#>>'{intent,_tag}'='OnboardCounterpartyCustomerFromParty' AND p_resolved#>>'{intent,_tag}'='OnboardCounterpartyCustomer')
    OR (v_effect.effect#>>'{intent,_tag}'='AddPartyContactPointFromParty' AND p_resolved#>>'{intent,_tag}'='AddPartyContactPoint')
    OR (v_effect.effect#>>'{intent,_tag}'='AlignPartyNamesFromParty' AND p_resolved#>>'{intent,_tag}'='PartyUpdate')
    OR (v_effect.effect#>>'{intent,_tag}'='ReplaceOfficialIdentifierFromParty' AND p_resolved#>>'{intent,_tag}'='ReplaceOfficialIdentifier')
    OR (v_effect.effect#>>'{intent,_tag}'='SetCustomerProfileNoteFromProfileEffect' AND p_resolved#>>'{intent,_tag}'='SetCustomerProfileNote')
    OR (v_effect.effect#>>'{intent,_tag}'='AddSavedRetailAddressFromOwnerReceipts' AND p_resolved#>>'{intent,_tag}'='AddSavedAddress')
    OR (v_effect.effect#>>'{intent,_tag}'='AddSavedCounterpartyAddressFromOwnerReceipts' AND p_resolved#>>'{intent,_tag}'='AddSavedAddress')
    OR (v_effect.effect#>>'{intent,_tag}'='AddSavedRetailAddressFromProfileEffect' AND p_resolved#>>'{intent,_tag}'='AddSavedAddress')
    OR (v_effect.effect#>>'{intent,_tag}'='AddSavedCounterpartyAddressFromProfileEffect' AND p_resolved#>>'{intent,_tag}'='AddSavedAddress')
    OR (v_effect.effect#>>'{intent,_tag}'='OrganizationCustomerProfileIcoFromProfileEffect' AND p_resolved#>>'{intent,_tag}'='OrganizationCustomerProfileIco')
    OR (v_effect.effect#>>'{intent,_tag}'='ImportBuyerVatStatusFromCounterparty'
      AND v_effect.effect#>'{ref,operation}'=jsonb_build_object('moduleId','commerce.tax',
        'entrypointKey','commerce.tax.import-buyer-vat-status','schemaVersion','1')
      AND v_effect.effect#>>'{ref,occurrence,record,entityKind}'='CUSTOMER'
      AND p_resolved#>>'{intent,_tag}'='ImportBuyerVatStatus'
      AND p_resolved->'ref'=v_effect.effect->'ref'
      AND p_resolved#>>'{intent,payload,sourceEffectId}'=p_effect::text
      AND (p_resolved#>'{intent,payload}') - 'sourceEffectId' - 'counterpartyRef' = v_effect.effect#>'{intent,payload}'
      AND EXISTS (
        SELECT 1 FROM symmy_integration.job_effects onboard
        JOIN symmy_integration.job_effects profile ON (profile.tenant_id, profile.job_id, profile.item_id) =
          (onboard.tenant_id, onboard.job_id, onboard.item_id)
        WHERE onboard.tenant_id=p_tenant AND onboard.job_id=p_job AND onboard.item_id=v_effect.item_id
          AND onboard.effect_key=v_effect.effect#>>'{intent,fromCounterpartyEffect,effectKey}'
          AND profile.effect_key='counterparty-profile'
          AND (v_effect.effect->'dependsOn') @> jsonb_build_array(onboard.effect_key,profile.effect_key)
          AND onboard.state='settled' AND profile.state='settled'
          AND onboard.outcome->>'status' IN ('accepted_change','accepted_no_change','duplicate')
          AND profile.outcome->>'status' IN ('accepted_change','accepted_no_change','duplicate')
          AND onboard.effect#>>'{ref,operation,entrypointKey}'='party.registry.counterparty-customer-onboard'
          AND profile.effect#>>'{ref,operation,entrypointKey}'='commerce.customer-context.create-counterparty-purchasing-profile'
          AND onboard.owner_receipt->>'_tag'='CounterpartyCustomerOnboarded'
          AND profile.owner_receipt->>'_tag'='CounterpartyProfileCreated'
          AND onboard.owner_receipt->'counterpartyRef'=profile.owner_receipt->'counterpartyRef'
          AND onboard.owner_receipt#>>'{counterpartyRef,tenantId}'=p_tenant::text
          AND onboard.owner_receipt#>>'{counterpartyRef,resourceId}'=p_resolved#>>'{intent,payload,counterpartyRef}'))
    OR (v_effect.effect#>>'{intent,_tag}'='AssignCounterpartyPriceGroupFromProfileEffect'
      AND v_effect.effect#>'{ref,operation}'=jsonb_build_object('moduleId','commerce.customer-context',
        'entrypointKey','commerce.customer-context.assign-counterparty-price-group','schemaVersion','1')
      AND p_resolved#>>'{intent,_tag}'='AssignCounterpartyPriceGroup'
      AND (p_resolved#>'{intent,payload}') - 'counterpartyRef' - 'expectedProfileRevision' - 'profile'
        = v_effect.effect#>'{intent,payload}'
      AND p_resolved#>'{intent,authorizationSubject}'=jsonb_build_object('kind','COUNTERPARTY',
        'counterpartyRef',p_resolved#>'{intent,payload,counterpartyRef}')
      AND EXISTS (
        SELECT 1 FROM symmy_integration.job_effects profile
        WHERE profile.tenant_id=p_tenant AND profile.job_id=p_job AND profile.item_id=v_effect.item_id
          AND profile.effect_key=v_effect.effect#>>'{intent,fromProfileEffect,effectKey}'
          AND (v_effect.effect->'dependsOn') @> jsonb_build_array(profile.effect_key)
          AND profile.state='settled'
          AND profile.outcome->>'status' IN ('accepted_change','accepted_no_change','duplicate')
          AND profile.owner_receipt->>'_tag'='CounterpartyProfileCreated'
          AND profile.owner_receipt->'counterpartyRef'=p_resolved#>'{intent,payload,counterpartyRef}'
          AND profile.owner_receipt->'revision'=p_resolved#>'{intent,payload,expectedProfileRevision}'
          AND profile.owner_receipt->'profileRef'=p_resolved#>'{ref,originalTarget}'
          AND (profile.owner_receipt->'profileRef') || '{"kind":"COUNTERPARTY"}'::jsonb
            = p_resolved#>'{intent,payload,profile}'))
    OR (v_effect.effect#>>'{intent,_tag}'='CreateCounterpartyProfileFromCounterparty' AND p_resolved#>>'{intent,_tag}'='CreateCounterpartyProfile')), false) THEN
      RAISE EXCEPTION 'unsupported dependent command resolution' USING ERRCODE='22023'; END IF;
  UPDATE symmy_integration.job_effects SET resolved_effect=p_resolved WHERE tenant_id=p_tenant AND effect_id=p_effect;
  RETURN QUERY SELECT true;
END; $$;
