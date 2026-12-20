-- The ledger names the writing principal, not the source record, and two sources may run under one principal. So a
-- source may end an ICO only when the requesting route's principal wrote the current assertion and no other source
-- record, of any issuer, is bound to the profile. The revision of the ICO is stated so the end is fenced on it.
CREATE OR REPLACE FUNCTION commerce_customer_context.read_customer_profile_source_facts(p_tenant_id uuid,p_legal_entity_id uuid,p_principal_id uuid,p_input jsonb)
RETURNS TABLE(outcome text,result jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path=pg_catalog,commerce_customer_context,pg_temp
AS $$
DECLARE v_items jsonb;v_now timestamptz:=clock_timestamp();v_writer uuid;
BEGIN
  PERFORM commerce_customer_context.assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  SELECT r.principal_id INTO v_writer FROM commerce_customer_context.customer_profile_source_routes r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.route_id=p_input->'route'->>'id' AND r.route_revision=p_input->'route'->>'revision' AND r.mapping_revision=p_input->>'mappingRevision' AND r.issuer=p_input->>'issuer' AND r.namespace=p_input->>'namespace' AND r.record_type=p_input->>'recordType' AND (r.principal_id=p_principal_id OR p_principal_id=ANY(r.source_reader_principal_ids)) AND r.active FOR SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb;RETURN;END IF;
  SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'profileRef',requested.ref,
      'recordId',binding.record_id,
      'partyRef',jsonb_build_object('moduleId','party.registry','resourceType','party.registry.party','resourceId',binding.party_resource_id,'tenantId',p_tenant_id::text),
      'counterpartyRef',CASE WHEN company.counterparty_resource_id IS NULL THEN NULL ELSE jsonb_build_object('moduleId','party.registry','resourceType','party.registry.counterparty','resourceId',company.counterparty_resource_id,'tenantId',p_tenant_id::text) END,
      'ico',ico.normalized_value,
      'icoRevision',ico.revision,
      'icoSetBySource',CASE WHEN ico.actor_principal_id=v_writer AND ico.intent ? 'organizationCommand' AND NOT EXISTS(
        SELECT 1 FROM commerce_customer_context.customer_profile_source_bindings AS other
        WHERE other.tenant_id=p_tenant_id AND other.customer_profile_id=profile.customer_profile_id AND other.profile_kind=profile.profile_kind
          AND NOT (other.issuer=p_input->>'issuer' AND other.namespace=p_input->>'namespace'
            AND other.record_type=p_input->>'recordType' AND other.record_id=binding.record_id)) THEN true ELSE NULL END,
      'note',profile.note,
      'priceGroupAssignment',CASE WHEN assigned.customer_price_group_assignment_id IS NULL THEN NULL ELSE jsonb_build_object(
        'assignmentRef',jsonb_build_object('moduleId','commerce.customer-context','resourceType','commerce.customer-context.customer-price-group-assignment','resourceId',assigned.customer_price_group_assignment_id::text,'tenantId',p_tenant_id::text),
        'revision',assigned.revision,
        'priceGroupRef',jsonb_build_object('moduleId',assigned.price_group_module_id,'resourceType',assigned.price_group_resource_type,'resourceId',assigned.price_group_resource_id,'tenantId',p_tenant_id::text),
        'effectiveFrom',to_char(assigned.effective_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'effectiveTo',to_char(assigned.effective_to AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END
    )) ORDER BY requested.position),'[]'::jsonb) INTO v_items
  FROM (SELECT DISTINCT ON (element.value->>'resourceId') element.value AS ref,element.ordinality AS position
          FROM jsonb_array_elements(p_input->'profileRefs') WITH ORDINALITY AS element
         ORDER BY element.value->>'resourceId',element.ordinality) AS requested
  JOIN commerce_customer_context.customer_profiles AS profile
    ON profile.tenant_id=p_tenant_id AND profile.legal_entity_id=p_legal_entity_id
      AND profile.customer_profile_id=(requested.ref->>'resourceId')::uuid AND profile.profile_kind=requested.ref->>'kind'
      AND requested.ref->>'tenantId'=p_tenant_id::text
  CROSS JOIN LATERAL (SELECT b.record_id,b.party_resource_id FROM commerce_customer_context.customer_profile_source_bindings AS b
    WHERE b.tenant_id=p_tenant_id AND b.customer_profile_id=profile.customer_profile_id AND b.profile_kind=profile.profile_kind
      AND b.issuer=p_input->>'issuer' AND b.namespace=p_input->>'namespace' AND b.record_type=p_input->>'recordType'
      AND (b.profile_kind='COUNTERPARTY' OR b.legal_entity_id=p_legal_entity_id)
    ORDER BY b.recorded_at DESC,b.record_id COLLATE "C" LIMIT 1) AS binding
  LEFT JOIN commerce_customer_context.counterparty_purchasing_profiles AS company
    ON company.tenant_id=p_tenant_id AND company.legal_entity_id=p_legal_entity_id AND company.counterparty_purchasing_profile_id=profile.customer_profile_id
  LEFT JOIN commerce_customer_context.customer_profile_ico_assertions AS ico
    ON ico.tenant_id=p_tenant_id AND ico.customer_profile_id=profile.customer_profile_id AND ico.is_current
  LEFT JOIN LATERAL (SELECT a.* FROM commerce_customer_context.customer_price_group_assignments AS a
    WHERE a.tenant_id=p_tenant_id AND a.legal_entity_id=p_legal_entity_id AND a.customer_profile_id=profile.customer_profile_id
      AND a.lifecycle='ACTIVE' AND a.effective_from<=v_now AND (a.effective_to IS NULL OR v_now<a.effective_to)
    ORDER BY a.effective_from DESC,a.customer_price_group_assignment_id DESC LIMIT 1) AS assigned ON true;
  RETURN QUERY SELECT 'AVAILABLE'::text,jsonb_build_object('items',v_items);
END;$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.read_customer_profile_source_facts(uuid,uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.read_customer_profile_source_facts(uuid,uuid,uuid,jsonb) TO ontos_runtime;
