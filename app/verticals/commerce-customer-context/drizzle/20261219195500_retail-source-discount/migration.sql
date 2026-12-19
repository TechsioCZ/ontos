-- The admitted portal profile is the same one Pricing used. No email, ICO or checkout claim selects a rate.
CREATE FUNCTION commerce_customer_context.read_profile_dealer_discount(
  p_tenant_id uuid, p_legal_entity_id uuid, p_principal_id uuid, p_binding_id uuid, p_profile_id uuid, p_kind text
) RETURNS TABLE(dealer_discount_bps integer)
LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  IF p_kind = 'RETAIL' THEN
    PERFORM 1 FROM retail_portal_profile_bindings b
    WHERE b.tenant_id=p_tenant_id AND b.legal_entity_id=p_legal_entity_id
      AND b.retail_customer_profile_id=p_profile_id AND b.principal_id=p_principal_id
      AND b.auth_binding_id=p_binding_id AND b.lifecycle='ACTIVE'
      AND b.authorization_state='ACTIVE' AND b.authorization_operation='grant';
  ELSIF p_kind = 'COUNTERPARTY' THEN
    PERFORM 1 FROM list_counterparty_portal_principal_subjects(p_tenant_id,p_legal_entity_id,p_principal_id,NULL) s
    WHERE s.outcome='PRINCIPAL_COUNTERPARTIES_AVAILABLE' AND jsonb_array_length(s.payload->'counterparties')=1
      AND s.payload#>>'{counterparties,0,profileId}'=p_profile_id::text
      AND s.payload#>>'{counterparties,0,state}'='ACTIVE'
      AND s.payload#>'{counterparties,0,permissions}' ? 'counterparty.profile.read';
  ELSE
    RETURN;
  END IF;
  IF NOT FOUND THEN RETURN; END IF;
  -- No assertion means zero. Conflicting authorities must fail the quote, not silently pick a discount.
  RETURN QUERY SELECT coalesce((SELECT (b.source_intent->>'dealerDiscountBps')::integer
     FROM customer_profile_source_bindings b
     JOIN customer_profile_source_routes r ON r.tenant_id=b.tenant_id AND r.legal_entity_id=b.legal_entity_id
       AND r.active AND r.issuer=b.issuer AND r.namespace=b.namespace AND r.record_type=b.record_type
       AND r.route_id=b.source_intent#>>'{source,route,id}'
       AND r.route_revision=b.source_intent#>>'{source,route,revision}'
       AND r.mapping_revision=b.source_intent#>>'{source,mappingRevision}'
     WHERE b.tenant_id=p_tenant_id AND b.legal_entity_id=p_legal_entity_id
       AND b.customer_profile_id=p_profile_id AND b.profile_kind=p_kind AND b.source_intent ? 'dealerDiscountBps'), 0);
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.read_profile_dealer_discount(uuid,uuid,uuid,uuid,uuid,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.read_profile_dealer_discount(uuid,uuid,uuid,uuid,uuid,text) TO ontos_runtime;
