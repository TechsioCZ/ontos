-- Whether an ICO change lies in the future is this database's question. It was measured against the calling process's
-- clock, so a source whose own clock ran milliseconds ahead of that process was refused. A real future is still refused.
-- CREATE OR REPLACE keeps the owner, the grants, SECURITY DEFINER and the pinned search_path.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_customer_context.change_customer_profile_ico(p_tenant_id uuid, p_legal_entity_id uuid, p_principal_id uuid, p_invocation_id uuid, p_recorded_at timestamptz, p_input jsonb)
RETURNS TABLE (outcome text, result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_id uuid := (p_input->'profileRef'->>'resourceId')::uuid;
  v_state record;
  v_prior commerce_customer_context.customer_profile_ico_assertions%ROWTYPE;
  v_latest commerce_customer_context.customer_profile_ico_assertions%ROWTYPE;
  v_revision integer;
  v_current boolean;
  v_assertion jsonb;
  v_result jsonb;
  v_effective_at timestamptz := (p_input->>'effectiveAt')::timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('ccc.profile-ico:'||p_tenant_id::text,0));
  SELECT * INTO v_state FROM commerce_customer_context.customer_profile_ico_state(p_tenant_id,p_legal_entity_id,jsonb_build_object('profileRef',p_input->'profileRef','authorizationSubject',p_input->'authorizationSubject'));
  IF v_state.outcome <> 'AVAILABLE' THEN RETURN QUERY SELECT v_state.outcome,NULL::jsonb; RETURN; END IF;
  PERFORM 1 FROM commerce_customer_context.customer_profiles WHERE tenant_id=p_tenant_id AND customer_profile_id=v_id AND lifecycle='ACTIVE' FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'PROFILE_INELIGIBLE',NULL::jsonb; RETURN; END IF;
  SELECT * INTO v_prior FROM commerce_customer_context.customer_profile_ico_assertions WHERE tenant_id=p_tenant_id AND effect_id=p_input->>'effectId';
  IF FOUND THEN
    IF v_prior.intent IS DISTINCT FROM p_input THEN RETURN QUERY SELECT 'EFFECT_CONFLICT',NULL::jsonb; RETURN; END IF;
    RETURN QUERY SELECT 'REPLAY',jsonb_build_object('outcome','REPLAY','profileRef',p_input->'profileRef','assertion',v_prior.assertion); RETURN;
  END IF;
  SELECT * INTO v_latest FROM commerce_customer_context.customer_profile_ico_assertions WHERE tenant_id=p_tenant_id AND customer_profile_id=v_id ORDER BY revision DESC LIMIT 1;
  v_revision := coalesce(v_latest.revision,0);
  IF v_revision <> (p_input->>'expectedRevision')::integer THEN RETURN QUERY SELECT 'REVISION_CONFLICT',NULL::jsonb; RETURN; END IF;
  v_current := coalesce(v_latest.is_current,false);
  IF v_effective_at > statement_timestamp() OR (v_latest.effective_at IS NOT NULL AND v_effective_at < v_latest.effective_at)
    OR (p_input->>'operation'='SET' AND v_current)
    OR (p_input->>'operation' IN ('CORRECT','END') AND NOT v_current) THEN
    RETURN QUERY SELECT 'INVALID_TRANSITION',NULL::jsonb; RETURN;
  END IF;
  v_assertion := jsonb_build_object('actorPrincipalId',p_principal_id::text,'effectId',p_input->>'effectId',
    'effectiveAt',p_input->>'effectiveAt','normalizedValue',CASE WHEN p_input->>'operation'='END' THEN NULL ELSE p_input->>'normalizedValue' END,
    'normalizerVersion','CZ:ICO:party-v1','operation',p_input->>'operation',
    'originalInput',p_input->>'originalInput','provenance',p_input->'provenance','reason',p_input->>'reason',
    'recordedAt',to_char(p_recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'revision',v_revision+1);
  UPDATE commerce_customer_context.customer_profile_ico_assertions SET is_current=false,effective_to=v_effective_at
    WHERE tenant_id=p_tenant_id AND customer_profile_id=v_id AND is_current;
  INSERT INTO commerce_customer_context.customer_profile_ico_assertions(tenant_id,customer_profile_id,revision,effect_id,is_current,effective_at,normalized_value,assertion,intent,action_invocation_id,actor_principal_id,recorded_at)
    VALUES(p_tenant_id,v_id,v_revision+1,p_input->>'effectId',p_input->>'operation'<>'END',v_effective_at,
      CASE WHEN p_input->>'operation'='END' THEN NULL ELSE p_input->>'normalizedValue' END,v_assertion,p_input,p_invocation_id,p_principal_id,p_recorded_at);
  v_result := jsonb_build_object('outcome','APPLIED','profileRef',p_input->'profileRef','assertion',v_assertion);
  RETURN QUERY SELECT 'APPLIED',v_result;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_customer_context.change_organization_profile_ico(p_tenant_id uuid,p_legal_entity_id uuid,p_principal_id uuid,p_invocation_id uuid,p_recorded_at timestamptz,p_input jsonb)
RETURNS TABLE(outcome text,result jsonb) LANGUAGE plpgsql SECURITY DEFINER SET row_security=on SET search_path=pg_catalog,commerce_customer_context,pg_temp AS $$
DECLARE v_command jsonb:=p_input->'command';v_id uuid:=(v_command->'profileRef'->>'resourceId')::uuid;v_state record;v_prior commerce_customer_context.customer_profile_ico_assertions%ROWTYPE;v_latest commerce_customer_context.customer_profile_ico_assertions%ROWTYPE;v_row commerce_customer_context.customer_profile_ico_assertions%ROWTYPE;v_revision integer;v_current boolean;v_effective_at timestamptz:=(v_command->>'effectiveAt')::timestamptz;v_assertion jsonb;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('ccc.profile-ico:'||p_tenant_id::text,0));
 SELECT * INTO v_state FROM commerce_customer_context.organization_profile_ico_state(p_tenant_id,p_legal_entity_id,jsonb_build_object('profileRef',v_command->'profileRef','authority',p_input->'authority'));
 IF v_state.outcome<>'AVAILABLE' THEN RETURN QUERY SELECT v_state.outcome,NULL::jsonb;RETURN;END IF;
 PERFORM 1 FROM commerce_customer_context.customer_profiles WHERE tenant_id=p_tenant_id AND customer_profile_id=v_id AND revision=(p_input->'authority'->>'profileRevision')::integer AND lifecycle='ACTIVE' FOR UPDATE;
 IF NOT FOUND THEN RETURN QUERY SELECT 'PROFILE_NOT_ADMISSIBLE',NULL::jsonb;RETURN;END IF;
 SELECT * INTO v_prior FROM commerce_customer_context.customer_profile_ico_assertions WHERE tenant_id=p_tenant_id AND effect_id=v_command->>'effectId';
 IF FOUND THEN
  IF v_prior.intent->'organizationCommand' IS DISTINCT FROM v_command THEN RETURN QUERY SELECT 'EFFECT_CONFLICT',NULL::jsonb;RETURN;END IF;
  RETURN QUERY SELECT 'REPLAY',jsonb_build_object('outcome','REPLAY','assertion',commerce_customer_context.project_organization_profile_ico_receipt(v_prior,v_command->'profileRef',v_prior.recorded_at,true));RETURN;
 END IF;
 SELECT * INTO v_latest FROM commerce_customer_context.customer_profile_ico_assertions WHERE tenant_id=p_tenant_id AND customer_profile_id=v_id ORDER BY revision DESC LIMIT 1;v_revision:=coalesce(v_latest.revision,0);v_current:=coalesce(v_latest.is_current,false);
 IF v_revision<>(v_command->>'expectedRevision')::integer THEN RETURN QUERY SELECT 'REVISION_CONFLICT',NULL::jsonb;RETURN;END IF;
 IF v_effective_at>statement_timestamp() OR (v_latest.effective_at IS NOT NULL AND v_effective_at<v_latest.effective_at) OR (v_command->>'operation'='SET' AND v_current) OR (v_command->>'operation' IN('CORRECT','END') AND NOT v_current) THEN RETURN QUERY SELECT 'INVALID_TRANSITION',NULL::jsonb;RETURN;END IF;
 v_assertion:=jsonb_build_object('partyRef',p_input->'authority'->'partyRef','effectiveAt',v_command->>'effectiveAt','normalizedValue',CASE WHEN v_command->>'operation'='END' THEN NULL ELSE p_input->>'normalizedValue' END,'normalizerVersion',CASE WHEN v_command->>'operation'='END' THEN NULL ELSE 'CZ:ICO:party-v1' END,'operation',v_command->>'operation','originalInput',v_command->>'originalInput','recordedAt',to_char(p_recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'revision',v_revision+1);
 UPDATE commerce_customer_context.customer_profile_ico_assertions SET is_current=false,effective_to=v_effective_at WHERE tenant_id=p_tenant_id AND customer_profile_id=v_id AND is_current;
 INSERT INTO commerce_customer_context.customer_profile_ico_assertions(tenant_id,customer_profile_id,revision,effect_id,is_current,effective_at,normalized_value,assertion,intent,action_invocation_id,actor_principal_id,recorded_at) VALUES(p_tenant_id,v_id,v_revision+1,v_command->>'effectId',v_command->>'operation'<>'END',v_effective_at,CASE WHEN v_command->>'operation'='END' THEN NULL ELSE p_input->>'normalizedValue' END,v_assertion,jsonb_build_object('organizationCommand',v_command,'authority',p_input->'authority'),p_invocation_id,p_principal_id,p_recorded_at) RETURNING * INTO v_row;
 RETURN QUERY SELECT 'APPLIED',jsonb_build_object('outcome','APPLIED','assertion',commerce_customer_context.project_organization_profile_ico_receipt(v_row,v_command->'profileRef',v_row.recorded_at,true));
END $$;
