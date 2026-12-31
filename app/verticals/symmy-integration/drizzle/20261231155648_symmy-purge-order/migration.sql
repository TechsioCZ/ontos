SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint
-- A claim locks its effect and then writes the record of the shop copy, whose foreign key takes a key share lock of the
-- job. The purge locked the job against that first and the effects after it, so the two could wait for each other. It
-- changes no key of the job: the weaker lock still keeps two purges apart and lets the record in. As before, the text a
-- created product was given goes from its owner's receipt, which keeps the ids. Nothing else changes.
CREATE OR REPLACE FUNCTION symmy_integration.purge_symmy_job_intents(p_tenant uuid,p_job uuid,p_policy jsonb,p_authority jsonb)
RETURNS TABLE(status text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,symmy_integration,pg_temp SET row_security=on AS $$
DECLARE v_job symmy_integration.import_jobs%ROWTYPE; v_plan jsonb; v_tombstone symmy_integration.job_retention_tombstones%ROWTYPE;
BEGIN
 IF p_tenant IS DISTINCT FROM nullif(current_setting('ontos.tenant_id',true),'')::uuid THEN
  RAISE EXCEPTION 'invalid retention scope' USING ERRCODE='42501'; END IF;
 SELECT j.* INTO v_job FROM symmy_integration.import_jobs j WHERE j.tenant_id=p_tenant AND j.job_id=p_job FOR NO KEY UPDATE;
 IF NOT FOUND THEN RETURN QUERY SELECT 'BLOCKED'::text; RETURN; END IF;
 SELECT t.* INTO v_tombstone FROM symmy_integration.job_retention_tombstones t WHERE t.tenant_id=p_tenant AND t.job_id=p_job;
 IF FOUND THEN RETURN QUERY SELECT 'ALREADY_PURGED'::text; RETURN; END IF;
 IF (v_job.lifecycle_policy IS NOT NULL AND (v_job.lifecycle_policy->>'policyId' IS DISTINCT FROM p_policy->>'policyId'
  OR v_job.lifecycle_policy->>'revision' IS DISTINCT FROM p_policy->>'revision'))
  OR p_policy->>'routeId' IS DISTINCT FROM v_job.route_id::text
  OR p_policy->'targetLegalEntityId' IS DISTINCT FROM coalesce(to_jsonb(v_job.legal_entity_id),'null'::jsonb)
  OR nullif(p_policy->>'governanceLegalEntityId','') IS NULL
  OR p_policy->>'governanceLegalEntityId' IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id',true),'')
  OR (v_job.legal_entity_id IS NOT NULL AND p_policy->>'governanceLegalEntityId' IS DISTINCT FROM v_job.legal_entity_id::text)
  OR nullif(p_policy->>'policyId','') IS NULL OR nullif(p_policy->>'revision','') IS NULL
  OR jsonb_typeof(p_policy->'retentionMs') IS DISTINCT FROM 'number'
  OR (p_policy->>'retentionMs')::bigint<=0
  OR v_job.admitted_at+make_interval(secs=>(p_policy->>'retentionMs')::double precision/1000)>clock_timestamp()
  OR p_authority->>'status' IS DISTINCT FROM 'CURRENT_APPROVED'
  OR p_authority->>'resourceRef' IS DISTINCT FROM 'integration.symmy.job:'||p_job::text
  OR p_authority->>'contentScopeRef' IS DISTINCT FROM 'integration.symmy.job:'||p_job::text||'#integration.symmy.job-intent'
  OR nullif(p_authority->>'authorityReceiptRef','') IS NULL OR nullif(p_authority->>'authorityRevision','') IS NULL
  -- A part refused for good pins no plan by its own check constraint. Any other job without one is not understood.
  OR (v_job.refusal IS NULL AND jsonb_typeof(v_job.execution_plan->'items') IS DISTINCT FROM 'array')
  -- A job without effect rows is erasable only when its plan pins none: an ERP batch of customers the owner never named.
  OR (NOT EXISTS(SELECT 1 FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job)
   AND EXISTS(SELECT 1 FROM jsonb_array_elements(v_job.execution_plan->'items') i
    WHERE jsonb_array_length(coalesce(i->'effects','[]'::jsonb))>0)) THEN
  RETURN QUERY SELECT 'BLOCKED'::text; RETURN; END IF;
 -- Claimers lock an effect before publishing its lease. Acquire the same row locks before deciding.
 PERFORM 1 FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job ORDER BY e.effect_id FOR UPDATE;
 -- With the effects locked, an expired ERP claim without a request pin cannot have sent. The transition below
 -- invalidates its token/version before releasing the lock. An in-flight or possibly-sent command still blocks.
 IF EXISTS(SELECT 1 FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job
   AND e.state IN ('attempting','indeterminate') AND NOT (e.state IN ('attempting','indeterminate') AND (e.state='indeterminate' OR e.lease_until <= clock_timestamp())
     AND e.owner_request_hash IS NULL AND e.owner_auth_context_ref IS NULL AND e.owner_invocation_id IS NULL AND e.owner_receipt IS NULL
     AND EXISTS(SELECT FROM symmy_integration.membership_source_orders o WHERE o.tenant_id=e.tenant_id AND o.effect_id=e.effect_id))) THEN
  RETURN QUERY SELECT 'BLOCKED'::text; RETURN; END IF;
 IF v_job.refusal IS NULL THEN
  v_plan:=symmy_integration.erase_symmy_plan_payload(v_job.execution_plan);
  IF v_plan IS NULL THEN RETURN QUERY SELECT 'BLOCKED'::text; RETURN; END IF;
 END IF;
 -- A reserved order cannot disappear. A never-dispatched assignment is definitively denied by erasure;
 -- retaining that terminal outcome releases the next order without ever handing the erased one to Commerce.
 UPDATE symmy_integration.job_effects e SET state='settled',
  outcome=jsonb_build_object('effectId',e.effect_id,'owner',e.effect#>>'{ref,operation,moduleId}','status','denied'),
  claim_token=NULL, lease_until=NULL, version=e.version+1
 FROM symmy_integration.membership_source_orders o
 WHERE e.tenant_id=p_tenant AND e.job_id=p_job AND (e.state IN ('planned','blocked','attempting','indeterminate'))
  AND o.tenant_id=e.tenant_id AND o.effect_id=e.effect_id;
 UPDATE symmy_integration.job_effects e SET effect=symmy_integration.erase_symmy_effect_payload(e.effect), resolved_effect=symmy_integration.erase_symmy_effect_payload(e.resolved_effect), owner_receipt=CASE WHEN e.owner_receipt->>'_tag'='ProductCreated' THEN e.owner_receipt-'creation' ELSE e.owner_receipt END, effect_key='erased.'||e.effect_id::text WHERE e.tenant_id=p_tenant AND e.job_id=p_job;
 UPDATE symmy_integration.import_jobs j SET execution_plan=v_plan, fixture_id='ERASED', route_code=NULL,
  lifecycle_policy=coalesce(j.lifecycle_policy,jsonb_build_object('policyId',p_policy->>'policyId','revision',p_policy->>'revision')) WHERE j.tenant_id=p_tenant AND j.job_id=p_job;
 INSERT INTO symmy_integration.job_retention_tombstones(tenant_id,job_id,policy_id,policy_revision,authority_receipt_ref,authority_revision,retained_effect_ids)
 SELECT p_tenant,p_job,p_policy->>'policyId',p_policy->>'revision',p_authority->>'authorityReceiptRef',p_authority->>'authorityRevision',
  coalesce(jsonb_agg(e.effect_id ORDER BY e.effect_id),'[]'::jsonb) FROM symmy_integration.job_effects e WHERE e.tenant_id=p_tenant AND e.job_id=p_job;
 RETURN QUERY SELECT 'PURGED'::text;
END; $$;
--> statement-breakpoint
-- What an erased import named is forgotten here too, and nothing it left to copy is lost. Records that only it names go, and
-- one copy of every product takes their place. A request for that copy that stands already can be listing the products just
-- now, past those: it gets a new id, which that list does not settle, so another one follows. A record that names its
-- Catalog product, or that has a code of another source, keeps that name alone, under a new id: a run that read it before
-- cannot bring the code back. Only the company of the import is touched; stock that names none is every company's.
CREATE FUNCTION symmy_integration.forget_shop_copies(p_tenant uuid, p_company uuid, p_principal uuid, p_source uuid, p_codes text[])
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  WITH unnamed AS (
    DELETE FROM symmy_integration.shop_copies c
    WHERE c.tenant_id = p_tenant AND c.principal_id = p_principal
      AND (p_company IS NULL OR c.legal_entity_id = p_company)
      AND (c.job_id = p_source OR c.admission_id = p_source
        OR (c.job_id IS NULL AND c.asked_at IS NULL AND c.catalog_product_id IS NULL AND c.codes <@ p_codes))
    RETURNING c.legal_entity_id
  ), asking AS (
    SELECT DISTINCT u.legal_entity_id FROM unnamed u
  ), renewed AS (
    UPDATE symmy_integration.shop_copies c SET copy_id = gen_random_uuid() FROM asking a
    WHERE c.tenant_id = p_tenant AND c.principal_id = p_principal AND c.legal_entity_id = a.legal_entity_id
      AND c.job_id IS NULL AND c.catalog_product_id IS NULL AND c.codes IS NULL AND c.state = 'due'
      AND c.retry_at <= clock_timestamp()
    RETURNING c.legal_entity_id
  )
  INSERT INTO symmy_integration.shop_copies (tenant_id, legal_entity_id, principal_id)
  SELECT p_tenant, a.legal_entity_id, p_principal FROM asking a
  WHERE NOT EXISTS (SELECT 1 FROM renewed r WHERE r.legal_entity_id = a.legal_entity_id);
  -- Stock another import asked for keeps its code until that import is erased.
  UPDATE symmy_integration.shop_copies c
  SET copy_id = gen_random_uuid(), codes = nullif(ARRAY(SELECT code FROM unnest(c.codes) code WHERE code <> ALL (p_codes)), '{}')
  WHERE c.tenant_id = p_tenant AND c.principal_id = p_principal
    AND (p_company IS NULL OR c.legal_entity_id = p_company) AND c.asked_at IS NULL AND c.codes && p_codes;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.forget_shop_copies(uuid,uuid,uuid,uuid,text[]) FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION symmy_integration.requeue_erased_job_copies() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  -- The codes as a copy reads them from the steps: a source value, or the whole record id when that is a digest.
  PERFORM symmy_integration.forget_shop_copies(NEW.tenant_id, NEW.legal_entity_id, NEW.principal_id, NEW.job_id, ARRAY(
    SELECT coalesce(substring(named.id FROM '^(?:product|variant):[^:]+:(.+)$'), named.id) FROM (
      SELECT jsonb_path_query(OLD.execution_plan, '$.**.sourceRecordId') #>> '{}' AS id
      UNION SELECT jsonb_path_query(OLD.execution_plan, '$.**.initialVariantRecordId') #>> '{}'
    ) named WHERE named.id IS NOT NULL
    UNION SELECT jsonb_path_query(OLD.execution_plan, '$.** ? (@._tag == "AssignVariantSku").payload.code ? (@.type() == "string")') #>> '{}'
  ));
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION symmy_integration.requeue_erased_stock_copies() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, symmy_integration, pg_temp AS $$
BEGIN
  PERFORM symmy_integration.forget_shop_copies(NEW.tenant_id, NEW.legal_entity_id, NEW.principal_id, NEW.admission_id, ARRAY(
    SELECT item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}'
    FROM jsonb_array_elements(OLD.execution_plan -> 'items') item
    WHERE item #>> '{effects,0,intent,payload,items,0,itemExternalKey,externalValue}' IS NOT NULL
  ));
  RETURN NULL;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION symmy_integration.requeue_erased_stock_copies() FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE TRIGGER symmy_erased_stock_copies AFTER UPDATE OF retention_receipt ON symmy_integration.sync_admissions
FOR EACH ROW WHEN (OLD.retention_receipt IS NULL AND NEW.retention_receipt IS NOT NULL
  AND NEW.route_key = 'inventoryStockBatch')
EXECUTE FUNCTION symmy_integration.requeue_erased_stock_copies();
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
