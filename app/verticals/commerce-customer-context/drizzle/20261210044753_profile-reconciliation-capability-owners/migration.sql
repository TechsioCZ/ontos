-- #1802: Purchase Approval and the Customer Profile source correlations are Customer Context's own facts, so the module
-- itself verifies the APPROVAL and CONNECTOR_CORRELATION owners of a reconciliation case, and finalization refuses to
-- strand either on a retiring profile.
--  * APPROVAL: a Pending or Approved, unexpired Purchase Approval Request of a retiring profile conflicts.
--  * CONNECTOR_CORRELATION: a retiring profile that an external record is correlated with has no Connector Registry
--    decision to prove it resolved, so that owner stays unavailable and the case stays open. Nothing is re-pointed.
CREATE FUNCTION "commerce_customer_context"."verify_profile_capability_reconciliation_owner"(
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
  v_total_count integer := 0;
  v_loser_count integer := 0;
  v_status text;
  v_provenance_ref text;
  v_evidence_ref text;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  IF p_case_id IS NULL OR p_survivor_profile_id IS NULL
     OR p_owner IS NULL OR p_owner NOT IN ('APPROVAL','CONNECTOR_CORRELATION')
     OR p_resulting_state IS NULL OR p_resulting_state NOT IN ('ACTIVE','SUSPENDED','ARCHIVED')
     OR p_desired_status IS NULL OR p_desired_status NOT IN ('RESOLVED','NOT_APPLICABLE')
     OR p_expected_revision IS NULL OR p_expected_event_version IS NULL
     OR p_effective_at IS NULL OR nullif(btrim(p_reason),'') IS NULL
     OR p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL THEN
    RETURN QUERY SELECT 'OWNER_UNAVAILABLE',NULL::jsonb;
    RETURN;
  END IF;
  -- The open case at this revision, its canonical survivor and the member profile locks.
  IF admit_reconciliation_ending(p_tenant_id,p_legal_entity_id,p_case_id,p_survivor_profile_id,ARRAY[]::uuid[],
       p_expected_revision,p_expected_event_version)<>'ADMITTED' THEN
    RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
    RETURN;
  END IF;
  SELECT * INTO STRICT v_case FROM profile_reconciliation_cases
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id AND profile_reconciliation_case_id=p_case_id;

  IF p_owner='APPROVAL' THEN
    SELECT count(*), count(*) FILTER (WHERE member.customer_profile_id<>p_survivor_profile_id)
      INTO v_total_count,v_loser_count
      FROM profile_reconciliation_case_members member
      JOIN purchase_approval_requests request
        ON request.tenant_id=member.tenant_id AND request.legal_entity_id=member.legal_entity_id
       AND EXISTS (
         SELECT 1 FROM purchase_proposal_revisions proposal
          WHERE proposal.tenant_id=request.tenant_id AND proposal.legal_entity_id=request.legal_entity_id
            AND proposal.proposal_revision_resource_id=request.proposal_revision_resource_id
            AND proposal.profile_resource_ref=member.customer_profile_id::text)
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id
       AND request.status IN ('PENDING','APPROVED')
       AND request.expires_at>least(p_effective_at,clock_timestamp());
    IF v_loser_count<>0 THEN
      RETURN QUERY SELECT 'OWNER_CONFLICT',NULL::jsonb;
      RETURN;
    END IF;
  ELSE
    SELECT count(*), count(*) FILTER (WHERE member.customer_profile_id<>p_survivor_profile_id)
      INTO v_total_count,v_loser_count
      FROM profile_reconciliation_case_members member
      JOIN customer_profile_source_bindings correlation
        ON correlation.tenant_id=member.tenant_id AND correlation.customer_profile_id=member.customer_profile_id
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.profile_reconciliation_case_id=p_case_id;
    IF v_loser_count<>0 THEN
      -- The correlation disproves inapplicability; only a Connector Registry decision could resolve it.
      RETURN QUERY SELECT
        CASE WHEN p_desired_status='NOT_APPLICABLE' THEN 'OWNER_CONFLICT' ELSE 'OWNER_UNAVAILABLE' END,NULL::jsonb;
      RETURN;
    END IF;
  END IF;

  v_status:=CASE WHEN v_total_count=0 THEN 'NOT_APPLICABLE' ELSE 'RESOLVED' END;
  IF v_status<>p_desired_status THEN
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
  RETURN QUERY SELECT 'VERIFIED',jsonb_build_object(
    'owner',p_owner,'status',v_status,'evidenceRef',v_evidence_ref,
    'correlationRef',v_evidence_ref,'survivorProfileId',p_survivor_profile_id,
    'resultingState',p_resulting_state,'provenanceRef',v_provenance_ref
  );
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."verify_profile_capability_reconciliation_owner"(uuid,uuid,uuid,text,uuid,text,text,integer,bigint,timestamptz,text,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."verify_profile_capability_reconciliation_owner"(uuid,uuid,uuid,text,uuid,text,text,integer,bigint,timestamptz,text,uuid,uuid) TO "ontos_runtime";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."list_profile_reconciliation_blockers"(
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
    UNION ALL
    SELECT 'APPROVAL'::text AS owner, 'PURCHASE_APPROVAL_REQUEST'::text AS fact, r.profile_id,
           f.purchase_approval_request_id AS fact_id, f.request_revision AS revision
      FROM purchase_approval_requests f JOIN retiring r ON EXISTS (
             SELECT 1 FROM purchase_proposal_revisions proposal
              WHERE proposal.tenant_id=f.tenant_id AND proposal.legal_entity_id=f.legal_entity_id
                AND proposal.proposal_revision_resource_id=f.proposal_revision_resource_id
                AND proposal.profile_resource_ref=r.profile_id::text)
     WHERE f.tenant_id=p_tenant_id AND f.legal_entity_id=p_legal_entity_id AND f.status IN ('PENDING','APPROVED')
       AND f.expires_at>least(p_effective_at,clock_timestamp())
    UNION ALL
    -- A correlation has no revision of its own; its accepted source order, which starts at zero, stands in.
    SELECT 'CONNECTOR_CORRELATION'::text AS owner, 'PROFILE_SOURCE_CORRELATION'::text AS fact, f.customer_profile_id AS profile_id,
           -- The digest of its key, marked as a version 8 UUID so that every fact ID is a well-formed one.
           overlay(overlay(md5(jsonb_build_array(f.tenant_id,f.issuer,f.namespace,f.record_type,f.record_id)::text)
             PLACING '8' FROM 13 FOR 1) PLACING '8' FROM 17 FOR 1)::uuid AS fact_id,
           f.source_order+1 AS revision
      FROM customer_profile_source_bindings f JOIN retiring r ON r.profile_id=f.customer_profile_id
     WHERE f.tenant_id=p_tenant_id
  )
  SELECT 'BLOCKERS'::text, coalesce(jsonb_agg(jsonb_build_object(
           'fact',facts.fact,'factId',facts.fact_id,'owner',facts.owner,'profileId',facts.profile_id,
           'revision',facts.revision) ORDER BY facts.owner,facts.fact,facts.fact_id),'[]'::jsonb)
    FROM facts;
END
$routine$;
