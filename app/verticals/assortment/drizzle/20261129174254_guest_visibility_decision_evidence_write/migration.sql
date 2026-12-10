-- Appends the Decision Evidence of one anonymous VISIBILITY decision; runtime keeps no table privilege.
CREATE FUNCTION "assortment"."record_guest_visibility_decision_evidence"(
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

  RETURN QUERY
  INSERT INTO "assortment"."assortment_decision_evidence" AS evidence (
    tenant_id, legal_entity_id, request_fingerprint, outcome, request_json, decision_json
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_payload->>'requestFingerprint', p_payload->>'outcome',
    p_payload->'requestJson', p_payload->'decisionJson'
  )
  RETURNING jsonb_build_object('decisionEvidenceId', evidence.decision_evidence_id);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."record_guest_visibility_decision_evidence"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."record_guest_visibility_decision_evidence"(uuid, uuid, jsonb) TO "ontos_runtime";
