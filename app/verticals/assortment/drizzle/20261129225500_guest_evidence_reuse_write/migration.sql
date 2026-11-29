-- One Decision Evidence row per distinct set of decision facts: equal facts decided again add nothing and change
-- nothing, so an anonymous visitor cannot grow this append-only ledger by repeating a request.
CREATE OR REPLACE FUNCTION "assortment"."record_guest_visibility_decision_evidence"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true)
      OR p_legal_entity_id::text IS DISTINCT FROM current_setting('ontos.legal_entity_id', true) THEN
    RAISE EXCEPTION 'Assortment decision evidence scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF (p_payload #>> '{requestJson,decisionPurpose}') IS DISTINCT FROM 'VISIBILITY'
      OR (p_payload #>> '{requestJson,subject,kind}') IS DISTINCT FROM 'GUEST_PURCHASE_CONTEXT' THEN
    RAISE EXCEPTION 'Only anonymous VISIBILITY evidence is appended here' USING ERRCODE = '22023';
  END IF;
  IF p_payload->>'materialFingerprint' IS NULL THEN
    RAISE EXCEPTION 'Anonymous decision evidence needs its material identity' USING ERRCODE = '22023';
  END IF;

  INSERT INTO "assortment"."assortment_decision_evidence" (
    tenant_id, legal_entity_id, request_fingerprint, outcome, request_json, decision_json, material_fingerprint
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_payload->>'requestFingerprint', p_payload->>'outcome',
    p_payload->'requestJson', p_payload->'decisionJson', p_payload->>'materialFingerprint'
  )
  ON CONFLICT (tenant_id, legal_entity_id, material_fingerprint) DO NOTHING;

  RETURN QUERY
  SELECT jsonb_build_object('decisionEvidenceId', evidence.decision_evidence_id)
  FROM "assortment"."assortment_decision_evidence" AS evidence
  WHERE evidence.tenant_id = p_tenant_id
    AND evidence.legal_entity_id = p_legal_entity_id
    AND evidence.material_fingerprint = p_payload->>'materialFingerprint'
    AND evidence.outcome = p_payload->>'outcome';
END;
$$;
