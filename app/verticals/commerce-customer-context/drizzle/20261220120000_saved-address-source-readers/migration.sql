-- A reader admitted to the source's customer profiles also compares the saved addresses the source wrote on them.
CREATE OR REPLACE FUNCTION commerce_customer_context.read_saved_address_source_bindings(p_tenant_id uuid,p_legal_entity_id uuid,p_principal_id uuid,p_input jsonb)
RETURNS TABLE(outcome text,result jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path=pg_catalog,commerce_customer_context,pg_temp
AS $$
DECLARE v_profile_id uuid:=(p_input->'profile'->'profileRef'->>'resourceId')::uuid;v_items jsonb;
BEGIN
  PERFORM commerce_customer_context.assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  PERFORM 1 FROM commerce_customer_context.saved_address_source_routes r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.active AND (r.principal_id=p_principal_id OR EXISTS(SELECT 1 FROM commerce_customer_context.customer_profile_source_routes c
      WHERE c.tenant_id=r.tenant_id AND c.legal_entity_id=r.legal_entity_id AND c.active AND c.issuer=r.issuer AND c.namespace=r.namespace
        AND c.record_type=r.record_type AND p_principal_id=ANY(c.source_reader_principal_ids))) AND r.route_ref=p_input->'route'->>'id' AND r.route_revision=p_input->'route'->>'revision' AND r.mapping_revision=p_input->>'mappingRevision' AND r.issuer=p_input->>'issuer' AND r.namespace=p_input->>'namespace' AND r.record_type=p_input->>'recordType';
  IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb;RETURN;END IF;
  IF p_input->'profile'->'profileRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text OR NOT EXISTS(
    SELECT 1 FROM commerce_customer_context.customer_profiles p
    WHERE p.tenant_id=p_tenant_id AND p.legal_entity_id=p_legal_entity_id AND p.customer_profile_id=v_profile_id AND p.profile_kind=p_input->'profile'->>'kind'
      AND (p.profile_kind='RETAIL' OR EXISTS(SELECT 1 FROM commerce_customer_context.counterparty_purchasing_profiles c WHERE c.tenant_id=p_tenant_id AND c.legal_entity_id=p_legal_entity_id AND c.counterparty_purchasing_profile_id=v_profile_id AND c.counterparty_resource_id=p_input->'profile'->'counterpartyRef'->>'resourceId'))) THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text,NULL::jsonb;RETURN;
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'recordId',b.record_id,
      'sourceOrder',b.source_order,
      'sourceRevision',b.source_revision,
      'savedAddressRef',jsonb_build_object('moduleId','commerce.customer-context','resourceType','commerce.customer-context.saved-address','resourceId',a.saved_address_id::text,'tenantId',p_tenant_id::text),
      'revision',a.revision,
      'lifecycle',a.lifecycle,
      'originKind',a.source_kind,
      'purposes',a.purposes,
      'label',a.label,
      'recipientName',a.recipient_name,
      'companyName',a.organization_name,
      'phone',a.phone_number,
      'postalAddress',CASE WHEN a.source_kind<>'COMMERCE_ONLY' THEN NULL ELSE jsonb_build_object('addressLine1',a.address_line_1,'addressLine2',a.address_line_2,'city',a.locality,'region',a.administrative_area,'postalCode',a.postal_code,'countryCode',a.country_code) END
    )) ORDER BY b.record_id COLLATE "C"),'[]'::jsonb) INTO v_items
  FROM commerce_customer_context.saved_address_source_bindings AS b
  JOIN commerce_customer_context.saved_addresses AS a ON a.tenant_id=b.tenant_id AND a.legal_entity_id=b.legal_entity_id AND a.saved_address_id=b.saved_address_id AND a.customer_profile_id=b.customer_profile_id
  WHERE b.tenant_id=p_tenant_id AND b.legal_entity_id=p_legal_entity_id AND b.customer_profile_id=v_profile_id
    AND b.issuer=p_input->>'issuer' AND b.namespace=p_input->>'namespace' AND b.record_type=p_input->>'recordType';
  RETURN QUERY SELECT 'AVAILABLE'::text,jsonb_build_object('addresses',v_items);
END;$$;
