ALTER TABLE "symmy_integration"."job_routes" DROP CONSTRAINT "symmy_job_routes_selector_ck", ADD CONSTRAINT "symmy_job_routes_selector_ck" CHECK ((
        "route_key" = 'customerGroupCustomersBatch'
        and "route_code" is not null and char_length("route_code") between 1 and 300
      ) or (
        "route_key" in ('categoriesBatch', 'customersBatch', 'priceListsBatchUpsert', 'productsBatch', 'customerGroupsBatch', 'inventoryStockBatch', 'priceListCustomersBatch', 'invoicesBatch', 'adminCustomers', 'adminOrders', 'adminProducts', 'adminRegions', 'priceLists', 'assortmentRulesFixtureBatch', 'sellerVatDeclarationsFixtureBatch') and "route_code" is null
      ) or (
        "route_key" = 'priceListPricesBatch'
        and ("route_code" is null or (not "active" and char_length("route_code") between 1 and 300))
      ));--> statement-breakpoint
-- A category import creates a child under a parent the same job creates, so a create names its category in a receipt
-- and the child's create or move resolves to its owner command once that receipt is there.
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
  v_gtin_transition boolean := false;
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
    v_admitted_policy := (v_effect.effect#>'{intent,request,source}') - 'policyRef';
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
  IF v_effect.resolved_effect IS NOT NULL THEN RETURN QUERY SELECT v_effect.resolved_effect=p_resolved; RETURN; END IF;
  IF v_effect.owner_executor_principal_id IS NOT NULL THEN RETURN QUERY SELECT false; RETURN; END IF;
  IF NOT COALESCE(((v_effect.effect#>>'{intent,_tag}'='PriceDefineFromGroupEffect' AND p_resolved#>>'{intent,_tag}'='PriceDefine')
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
      OR v_gtin_transition
      OR (v_effect.effect#>>'{intent,request,_tag}'='UpdateProduct' AND p_resolved#>>'{intent,_tag}'='CatalogUpdateProduct')
      OR (v_effect.effect#>>'{intent,request,_tag}'='SetProductLocalizedFacts' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessName')
      OR (v_effect.effect#>>'{intent,request,_tag}'='SetProductSupplementaryFacts' AND p_resolved#>>'{intent,_tag}'='CatalogSetProductSupplementaryFacts')
      OR (v_effect.effect#>>'{intent,request,_tag}'='RemoveProductCategoryAssignment' AND p_resolved#>>'{intent,_tag}'='CatalogRemoveProductCategoryAssignment')
      OR (v_effect.effect#>>'{intent,request,_tag}'='RetireVariantGtin' AND p_resolved#>>'{intent,_tag}'='CatalogRetireGtin')
      OR (v_effect.effect#>>'{intent,request,_tag}'='SetVariantUnit' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessUnit')
      OR (v_effect.effect#>>'{intent,request,_tag}'='HeldCatalogReadiness' AND (
        (v_effect.effect#>>'{intent,request,step}'='AXES' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessAxes') OR
        (v_effect.effect#>>'{intent,request,step}'='CONFIRM' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessConfirm') OR
        (v_effect.effect#>>'{intent,request,step}'='ACTIVATE' AND p_resolved#>>'{intent,_tag}'='CatalogUpdateProduct') OR
        (v_effect.effect#>>'{intent,request,step}'='UNTYPED' AND p_resolved#>>'{intent,_tag}'='CatalogReadinessUntyped')))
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
    OR (v_effect.effect#>>'{intent,_tag}'='CreateCounterpartyProfileFromCounterparty' AND p_resolved#>>'{intent,_tag}'='CreateCounterpartyProfile')), false) THEN
      RAISE EXCEPTION 'unsupported dependent command resolution' USING ERRCODE='22023'; END IF;
  UPDATE symmy_integration.job_effects SET resolved_effect=p_resolved WHERE tenant_id=p_tenant AND effect_id=p_effect;
  RETURN QUERY SELECT true;
END; $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.record_symmy_owner_receipt(p_tenant uuid,p_job uuid,p_effect uuid,p_token uuid,p_version integer,p_receipt jsonb)
RETURNS TABLE(applied boolean) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_effect symmy_integration.job_effects%ROWTYPE; v_expected jsonb; v_optional jsonb := '{}'::jsonb; v_owner text; v_operation text;
BEGIN
  IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id',true),'')::uuid THEN
    RAISE EXCEPTION 'tenant scope mismatch' USING ERRCODE='42501'; END IF;
  SELECT * INTO v_effect FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job AND e.effect_id=p_effect FOR UPDATE;
  IF NOT FOUND OR v_effect.state<>'attempting' OR v_effect.claim_token IS DISTINCT FROM p_token OR v_effect.version<>p_version OR v_effect.lease_until<=clock_timestamp() THEN
    RETURN QUERY SELECT false; RETURN; END IF;
  -- Linked Party/Counterparty references remain Party-owned even in a Commerce profile receipt.
  -- The finite tag determines the exact allowed reference fields; this is not a foreign-ref allowlist.
  CASE p_receipt->>'_tag'
    WHEN 'ReadinessAxes' THEN v_owner:='commerce.catalog'; v_operation:='commerce.catalog.govern-variant-axes'; v_expected:='{}'::jsonb;
    WHEN 'ReadinessVariant' THEN v_owner:='commerce.catalog'; v_operation:='commerce.catalog.confirm-variant-combination'; v_expected:='{}'::jsonb;
    WHEN 'ReadinessProduct' THEN v_owner:='commerce.catalog'; v_operation:='commerce.catalog.update-product'; v_expected:='{}'::jsonb;
    WHEN 'ProductCreated' THEN v_owner:='commerce.catalog'; v_operation:='commerce.catalog.create-product';
      v_expected:='{"productRef":["commerce.catalog","commerce.catalog.product"],"initialVariantRef":["commerce.catalog","commerce.catalog.variant"]}'::jsonb;
    WHEN 'VariantCreated' THEN v_owner:='commerce.catalog'; v_operation:='commerce.catalog.create-variant';
      v_expected:='{"productRef":["commerce.catalog","commerce.catalog.product"],"variantRef":["commerce.catalog","commerce.catalog.variant"]}'::jsonb;
    WHEN 'PriceGroupCreated' THEN v_owner:='pricing.price-group-catalog'; v_operation:='pricing.price-group-catalog.create-price-group';
      v_expected:='{"priceGroupRef":["pricing.price-group-catalog","pricing.price-group-catalog.price-group"]}'::jsonb;
    WHEN 'PartyCreated' THEN v_owner:='party.registry'; v_operation:='party.registry.create-party';
      v_expected:='{"partyRef":["party.registry","party.registry.party"]}'::jsonb;
    WHEN 'PartyMatched' THEN v_owner:='party.registry'; v_operation:='party.registry.match-party';
      v_expected:='{"partyRef":["party.registry","party.registry.party"]}'::jsonb;
    WHEN 'CounterpartyCustomerOnboarded' THEN v_owner:='party.registry'; v_operation:='party.registry.counterparty-customer-onboard';
      v_expected:='{"partyRef":["party.registry","party.registry.party"],"counterpartyRef":["party.registry","party.registry.counterparty"]}'::jsonb;
      v_optional:='{"legalEntityRef":["core.identity","core.identity.legal-entity"],"rolePeriodRef":["party.registry","party.registry.counterparty-role-period"]}'::jsonb;
    WHEN 'PartyContactPointAdded' THEN v_owner:='party.registry'; v_operation:='party.registry.add-contact-point';
      v_expected:='{"partyRef":["party.registry","party.registry.party"],"contactPointRef":["party.registry","party.registry.party-contact-point"]}'::jsonb;
    WHEN 'RetailProfileEnsured' THEN v_owner:='commerce.customer-context'; v_operation:='commerce.customer-context.ensure-retail-customer-profile';
      v_expected:='{"partyRef":["party.registry","party.registry.party"],"profileRef":["commerce.customer-context","commerce.customer-context.retail-customer-profile"]}'::jsonb;
    WHEN 'CounterpartyProfileCreated' THEN v_owner:='commerce.customer-context'; v_operation:='commerce.customer-context.create-counterparty-purchasing-profile';
      v_expected:='{"counterpartyRef":["party.registry","party.registry.counterparty"],"profileRef":["commerce.customer-context","commerce.customer-context.counterparty-purchasing-profile"]}'::jsonb;
    WHEN 'CategoryCreated' THEN v_owner:='commerce.catalog'; v_operation:='commerce.catalog.create-product-category';
      v_expected:='{"categoryRef":["commerce.catalog","commerce.catalog.product-category"]}'::jsonb;
    ELSE RAISE EXCEPTION 'unsupported canonical receipt kind' USING ERRCODE='22023';
  END CASE;
  IF jsonb_typeof(p_receipt) IS DISTINCT FROM 'object'
    OR v_effect.effect#>>'{ref,operation,moduleId}' IS DISTINCT FROM v_owner
    OR (v_effect.effect#>>'{ref,operation,entrypointKey}' IS DISTINCT FROM v_operation
      AND NOT(p_receipt->>'_tag'='PartyMatched'
        AND v_effect.effect#>>'{ref,operation,entrypointKey}'='party.registry.create-party')
      AND NOT(p_receipt->>'_tag'='ProductCreated'
        AND v_effect.effect#>>'{ref,operation,entrypointKey}'='commerce.catalog.bind-initial-variant-source'))
    OR (p_receipt->>'_tag'='ReadinessAxes' AND coalesce(p_receipt->>'axisRevision','') !~ '^[1-9][0-9]*$')
    OR (p_receipt->>'_tag'='ReadinessVariant' AND coalesce(p_receipt->>'variantRevision','') !~ '^[1-9][0-9]*$')
    OR (p_receipt->>'_tag'='ReadinessProduct' AND coalesce(p_receipt->>'productRevision','') !~ '^[1-9][0-9]*$')
    OR EXISTS(SELECT 1 FROM jsonb_each(v_expected || v_optional) expected
      WHERE (v_expected ? expected.key OR p_receipt ? expected.key) AND (jsonb_typeof(p_receipt->expected.key) IS DISTINCT FROM 'object'
        OR p_receipt#>>ARRAY[expected.key,'tenantId'] IS DISTINCT FROM p_tenant::text
        OR p_receipt#>>ARRAY[expected.key,'moduleId'] IS DISTINCT FROM expected.value->>0
        OR p_receipt#>>ARRAY[expected.key,'resourceType'] IS DISTINCT FROM expected.value->>1
        OR jsonb_typeof(p_receipt#>ARRAY[expected.key,'resourceId']) IS DISTINCT FROM 'string'
        OR char_length(p_receipt#>>ARRAY[expected.key,'resourceId']) NOT BETWEEN 1 AND 300))
    OR EXISTS(SELECT 1 FROM jsonb_each(p_receipt) r WHERE jsonb_typeof(r.value)='object' AND r.value ? 'tenantId' AND NOT((v_expected || v_optional) ? r.key))
    OR (p_receipt ? 'legalEntityRef' AND p_receipt#>>'{legalEntityRef,resourceId}' IS DISTINCT FROM
      (SELECT j.legal_entity_id::text FROM symmy_integration.import_jobs j WHERE j.tenant_id=p_tenant AND j.job_id=p_job)) THEN
    RAISE EXCEPTION 'invalid canonical receipt scope' USING ERRCODE='22023'; END IF;
  IF v_effect.owner_receipt IS NOT NULL THEN
    IF v_effect.owner_receipt=p_receipt THEN RETURN QUERY SELECT true; RETURN; END IF;
    IF (v_effect.owner_receipt-'actionInvocationId') IS DISTINCT FROM (p_receipt-'actionInvocationId')
      OR v_effect.owner_receipt ? 'actionInvocationId'
      OR p_receipt->>'actionInvocationId' IS DISTINCT FROM v_effect.owner_invocation_id::text THEN
      RETURN QUERY SELECT false; RETURN; END IF;
  END IF;
  IF v_effect.owner_executor_principal_id IS NULL THEN RETURN QUERY SELECT false; RETURN; END IF;
  UPDATE symmy_integration.job_effects SET owner_receipt=p_receipt WHERE tenant_id=p_tenant AND effect_id=p_effect;
  RETURN QUERY SELECT true;
END; $$;
