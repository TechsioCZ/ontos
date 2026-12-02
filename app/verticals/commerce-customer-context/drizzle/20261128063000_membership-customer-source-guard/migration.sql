SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '30s';
--> statement-breakpoint
SET LOCAL row_security = off;
--> statement-breakpoint
LOCK TABLE commerce_customer_context.customer_group_membership_source_routes, commerce_customer_context.customer_group_membership_source_receipts IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
DO $migration$ BEGIN
 IF EXISTS (SELECT FROM commerce_customer_context.customer_group_membership_source_routes WHERE starts_with(source_namespace, 'erp-membership-v1:')) OR EXISTS (SELECT FROM commerce_customer_context.customer_group_membership_source_receipts WHERE starts_with(source_namespace, 'erp-membership-v1:')) THEN
   RAISE EXCEPTION 'Reserved ERP membership namespace already has Commerce routes or order history' USING ERRCODE = '55000';
 END IF;
END; $migration$;
--> statement-breakpoint
RESET row_security;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_customer_context.apply_customer_group_membership_source(
  p_tenant_id uuid, p_legal_entity_id uuid, p_actor_principal_id uuid,
  p_invocation_id uuid, p_recorded_at timestamptz, p_payload jsonb
)
RETURNS TABLE (outcome text, result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
SET row_security = on
AS $$
DECLARE
  v_prior_kind text := current_setting('ontos.ccc_membership_processing_kind', true);
  v_prior_code text := current_setting('ontos.ccc_membership_reason_code', true);
  v_kind text := CASE WHEN p_payload->>'processingKind' = 'ORG_BUSINESS_REFERENCE'
    THEN 'ORG_BUSINESS_REFERENCE' ELSE 'PERSON' END;
  v_code text;
  v_admission uuid := (p_payload->>'_sourceAdmission')::uuid;
  v_proof text := p_payload->>'_eligibilityProof';
  v_payload jsonb := p_payload - '_sourceAdmission' - '_eligibilityProof';
  v_group jsonb := p_payload->'groupSource';
  v_signature bytea;
  v_outcome text;
  v_result jsonb;
  v_receipt_kind text;
  v_customer jsonb := p_payload->'customerSource';
  v_current jsonb;
  v_read_outcome text;
BEGIN
  p_payload := v_payload;
  IF starts_with(p_payload#>>'{manager,sourceNamespace}','erp-membership-v1:') AND NOT trust.hold_admitted_source_effect(p_tenant_id,p_legal_entity_id,v_admission,'integration.symmy.admit-symmy-job','commerce.customer-context.apply-customer-group-membership-source',p_payload) THEN
    RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN;
  END IF;
  -- This namespace belongs to ERP assignment, never to an unfenced direct writer.
  IF starts_with(p_payload #>> '{manager,sourceNamespace}', 'erp-membership-v1:') OR v_customer IS NOT NULL OR v_group IS NOT NULL THEN
    IF NOT coalesce(starts_with(p_payload #>> '{manager,sourceNamespace}', 'erp-membership-v1:'),false) OR v_customer IS NULL OR v_group IS NULL OR p_payload->>'operation' IS DISTINCT FROM 'ASSIGN'
      OR p_payload #>> '{manager,issuer}' IS DISTINCT FROM v_customer->>'issuer' THEN
      RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN;
    END IF;
    -- A genuine admission proves the exact payload but not today's Privacy decisions. Only the Commerce
    -- receiver has this domain-separated signing key; the request role cannot mint a proof. The Action
    -- signs after both checks under the Privacy interlock. XID prevents reuse after releasing that lock;
    -- Core's commitment binds the one allocated effect id to its exact payload.
    IF v_proof IS NULL THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN; END IF;
    v_signature := public.hmac(convert_to(concat_ws('|',pg_current_xact_id()::text,p_tenant_id,p_legal_entity_id,
      p_actor_principal_id,p_invocation_id,v_admission,p_payload#>>'{source,effectId}'),'UTF8'),
      convert_to(trust.scope_mac('commerce.customer-context.erp-membership-decision.v1'),'UTF8'),'sha256');
    IF sha256(convert_to(v_proof,'UTF8')) IS DISTINCT FROM sha256(convert_to(encode(v_signature,'hex'),'UTF8')) THEN
      -- A misconfigured receiver is an operational failure, not a terminal business denial.
      RAISE EXCEPTION 'Invalid Commerce decision attestation' USING ERRCODE='28000';
    END IF;
    -- The admission fixes the effect ID; only the running native invocation under that Core key can write it.
    IF NOT EXISTS (SELECT FROM core.action_invocations i WHERE i.tenant_id=p_tenant_id
        AND i.legal_entity_id=p_legal_entity_id AND i.principal_id=p_actor_principal_id
        AND i.action_invocation_id=p_invocation_id AND i.status='running'
        AND i.action_key='commerce.customer-context.apply-customer-group-membership-source'
        AND i.idempotency_key=p_payload#>>'{source,effectId}') THEN
      RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN;
    END IF;
    -- This is the authoritative group check, including recovery after pin-before-send. Lock the
    -- selected route and binding first, then use the owner's existing CURRENT reader projection.
    PERFORM 1 FROM commerce_customer_context.customer_group_definition_source_routes r
      JOIN commerce_customer_context.customer_group_definition_source_bindings b ON b.tenant_id=r.tenant_id
        AND b.legal_entity_id=r.legal_entity_id AND b.issuer=r.issuer AND b.namespace=r.namespace
      WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.active
        AND r.route_id=v_group#>>'{route,id}' AND r.route_revision=v_group#>>'{route,revision}'
        AND r.issuer=v_group->>'issuer' AND r.namespace=v_group->>'namespace'
        AND b.record_id=v_group->>'recordId' FOR SHARE OF r,b;
    IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN; END IF;
    SELECT r.outcome,r.result INTO v_read_outcome,v_current FROM commerce_customer_context.read_customer_group_definition_source(
      p_tenant_id,p_legal_entity_id,p_actor_principal_id,v_group || jsonb_build_object('mode','CURRENT')) r;
    IF v_read_outcome IS DISTINCT FROM 'FOUND' OR v_current->>'_tag' IS DISTINCT FROM 'CURRENT'
      OR v_current#>'{group,groupRef}' IS DISTINCT FROM p_payload->'groupRef'
      OR NOT coalesce(v_current->'source' @> v_group,false) THEN
      RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN;
    END IF;
    -- The owner's CURRENT read locks the active route (including reader identity) until this write commits.
    SELECT r.outcome,r.result INTO v_read_outcome,v_current FROM commerce_customer_context.read_customer_profile_source(
      p_tenant_id,p_legal_entity_id,p_actor_principal_id,v_customer || jsonb_build_object('mode','CURRENT')) r;
    IF v_read_outcome IS DISTINCT FROM 'AVAILABLE' OR v_current->>'_tag' IS DISTINCT FROM 'CURRENT' THEN
      RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb; RETURN;
    END IF;
    -- Lock the exact binding and reproject its source after any competing update completes.
    SELECT commerce_customer_context.customer_profile_source_item(p_tenant_id,p_legal_entity_id,to_jsonb(b)) INTO v_current
      FROM commerce_customer_context.customer_profile_source_bindings b
      WHERE b.tenant_id=p_tenant_id AND b.issuer=v_customer->>'issuer' AND b.namespace=v_customer->>'namespace'
        AND b.record_type=v_customer->>'recordType' AND b.record_id=v_customer->>'recordId'
        AND b.customer_profile_id=(p_payload #>> '{profile,profileRef,resourceId}')::uuid
        AND b.profile_kind=p_payload #>> '{profile,profileKind}' FOR SHARE;
    IF NOT FOUND OR v_current->'source' IS DISTINCT FROM v_customer OR v_current #>> '{profile,state}' IS DISTINCT FROM 'ACTIVE' THEN
      RETURN QUERY SELECT 'TARGET_INELIGIBLE'::text,NULL::jsonb; RETURN;
    END IF;
  END IF;
  -- A committed Action refusal must never commit partial native work. Roll the classified writer's
  -- subtransaction back on any ERP domain rejection; exceptions outside that contract still retry.
  BEGIN
    -- Caller-controlled session settings can never choose the native processing class.
    PERFORM set_config('ontos.ccc_membership_processing_kind', v_kind, true);
    PERFORM set_config('ontos.ccc_membership_reason_code', '', true);
    IF v_kind = 'ORG_BUSINESS_REFERENCE' THEN
      v_code := CASE p_payload->>'operation'
        WHEN 'ASSIGN' THEN 'SOURCE_MEMBERSHIP_ASSERTED'
        WHEN 'REMOVE' THEN 'SOURCE_MEMBERSHIP_WITHDRAWN'
        WHEN 'COMPLETE' THEN 'SOURCE_COMPLETE_SET_RECONCILED'
        WHEN 'PARTIAL' THEN 'SOURCE_PARTIAL_SET_ASSERTED' END;
      IF p_payload #>> '{profile,profileKind}' IS DISTINCT FROM 'COUNTERPARTY'
        OR p_payload ? 'reason' OR v_code IS NULL OR p_payload->>'reasonCode' IS DISTINCT FROM v_code THEN
        v_outcome := 'SOURCE_CONFLICT';
        v_result := NULL;
      ELSE
        PERFORM set_config('ontos.ccc_membership_reason_code', v_code, true);
        -- The native ledger receives the explicit finite code, never an inferred business reason.
        v_payload := p_payload || jsonb_build_object('reason', v_code);
        SELECT admitted.outcome, admitted.result INTO v_outcome, v_result
        FROM commerce_customer_context.apply_membership_source_classified_internal(
          p_tenant_id, p_legal_entity_id, p_actor_principal_id, p_invocation_id, p_recorded_at, v_payload
        ) AS admitted;
      END IF;
    ELSIF p_payload ? 'processingKind' OR p_payload ? 'reasonCode' THEN
      v_outcome := 'SOURCE_CONFLICT';
      v_result := NULL;
    ELSE
      SELECT admitted.outcome, admitted.result INTO v_outcome, v_result
        FROM commerce_customer_context.apply_membership_source_classified_internal(
        p_tenant_id, p_legal_entity_id, p_actor_principal_id, p_invocation_id, p_recorded_at, v_payload
      ) AS admitted;
    END IF;
    IF v_outcome IN ('APPLIED', 'REPLAY') THEN
      SELECT receipt.processing_kind INTO v_receipt_kind
      FROM commerce_customer_context.customer_group_membership_source_receipts AS receipt
      WHERE receipt.tenant_id = p_tenant_id AND receipt.legal_entity_id = p_legal_entity_id
        AND receipt.customer_profile_id = (p_payload #>> '{profile,profileRef,resourceId}')::uuid
        AND receipt.issuer = p_payload #>> '{manager,issuer}'
        AND receipt.source_namespace = p_payload #>> '{manager,sourceNamespace}'
        AND receipt.effect_id = p_payload #>> '{source,effectId}';
      IF v_receipt_kind IS DISTINCT FROM v_kind THEN
        v_outcome := 'SOURCE_CONFLICT';
        v_result := NULL;
      END IF;
    END IF;
    IF v_customer IS NOT NULL AND v_outcome NOT IN ('APPLIED','REPLAY') THEN
      RAISE EXCEPTION USING ERRCODE='CME01', MESSAGE='ERP membership rejected';
    END IF;
  EXCEPTION WHEN SQLSTATE 'CME01' THEN
    v_result := NULL;
  END;
  PERFORM set_config('ontos.ccc_membership_processing_kind', COALESCE(v_prior_kind, ''), true);
  PERFORM set_config('ontos.ccc_membership_reason_code', COALESCE(v_prior_code, ''), true);
  RETURN QUERY SELECT v_outcome, CASE WHEN v_kind = 'ORG_BUSINESS_REFERENCE'
    AND v_outcome IN ('APPLIED', 'REPLAY') THEN
      commerce_customer_context.project_organization_membership_result(v_result, v_code)
    ELSE v_result END;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('ontos.ccc_membership_processing_kind', COALESCE(v_prior_kind, ''), true);
  PERFORM set_config('ontos.ccc_membership_reason_code', COALESCE(v_prior_code, ''), true);
  RAISE;
END;
$$;
