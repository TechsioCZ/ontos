CREATE OR REPLACE FUNCTION symmy_integration.settle_symmy_job_effect(
  p_tenant uuid, p_job uuid, p_effect uuid, p_token uuid, p_version integer, p_outcome jsonb
) RETURNS TABLE(applied boolean) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, symmy_integration, pg_temp SET row_security = on AS $$
DECLARE v_effect symmy_integration.job_effects%ROWTYPE; v_status text;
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
  v_status := p_outcome->>'status';
  IF v_status IS NULL OR v_status NOT IN (
    'accepted_change', 'accepted_no_change', 'duplicate', 'stale', 'unresolved', 'ambiguous', 'denied', 'conflict', 'invalid', 'unsupported', 'unavailable'
  ) OR p_outcome->>'owner' IS DISTINCT FROM v_effect.effect#>>'{ref,operation,moduleId}'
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
  UPDATE symmy_integration.job_effects e SET state = 'settled', outcome = p_outcome,
    claim_token = NULL, lease_until = NULL, version = e.version + 1
    WHERE e.tenant_id = p_tenant AND e.effect_id = p_effect;
  RETURN QUERY SELECT true;
END;
$$;
