SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
-- Two routines asked a question whose answer they already had. Each change stays inside its routine: arguments, answers,
-- receipts, locks, clocks and guards are what they were, so calls of the replaced and the new bodies may overlap.
--   The claim of a Price or Commercial Fee invocation was read twice under the invocation lock, once to match the
--   command and once to exist. Its primary key allows one row, so one read answers both.
--   A new source assertion was read back only for the id it had just been inserted with.
-- Patch the deployed routines without rewriting the historical migrations that own them.
DO $migration$
DECLARE
  v_patch record;
  v_definition text;
BEGIN
  FOR v_patch IN
    SELECT * FROM (VALUES
      ('pricing.execute_price_fee_action_with_result_v1(uuid,uuid,jsonb,text)',
       $was$  SELECT true INTO v_existing_claim
    FROM pricing.price_fee_action_invocation_claims AS claim
   WHERE claim.tenant_id = p_tenant_id
     AND claim.legal_entity_id = p_legal_entity_id
     AND claim.action_invocation_id = v_invocation_id
     AND claim.acting_principal_id = v_principal_id
     AND claim.action_kind = p_action_kind
     AND claim.canonical_request_payload = v_canonical_input;
  IF NOT FOUND AND EXISTS (
    SELECT 1 FROM pricing.price_fee_action_invocation_claims AS claim
     WHERE claim.tenant_id = p_tenant_id
       AND claim.legal_entity_id = p_legal_entity_id
       AND claim.action_invocation_id = v_invocation_id
  ) THEN$was$,
       $now$  SELECT claim.acting_principal_id = v_principal_id
         AND claim.action_kind = p_action_kind
         AND claim.canonical_request_payload = v_canonical_input
    INTO v_existing_claim
    FROM pricing.price_fee_action_invocation_claims AS claim
   WHERE claim.tenant_id = p_tenant_id
     AND claim.legal_entity_id = p_legal_entity_id
     AND claim.action_invocation_id = v_invocation_id;
  IF FOUND AND v_existing_claim IS NOT TRUE THEN$now$),
      ('pricing.bind_price_source_provenance_v1(uuid,uuid,uuid,uuid,jsonb)',
       $was$    SELECT provenance.* INTO v_existing FROM pricing.price_source_assertions AS provenance
     WHERE provenance.source_assertion_id = v_delivered_assertion_id;
    v_created := true;$was$,
       $now$    -- The delivery below needs only the id.
    v_existing.source_assertion_id := v_delivered_assertion_id;
    v_created := true;$now$)
    ) AS patch(routine, deployed, replacement)
  LOOP
    v_definition := pg_catalog.pg_get_functiondef(v_patch.routine::pg_catalog.regprocedure);
    IF pg_catalog.array_length(pg_catalog.string_to_array(v_definition, v_patch.deployed), 1) IS DISTINCT FROM 2 THEN
      RAISE EXCEPTION '% does not match the expected deployed contract', v_patch.routine USING ERRCODE = '55000';
    END IF;
    EXECUTE pg_catalog.replace(v_definition, v_patch.deployed, v_patch.replacement);
  END LOOP;
END;
$migration$;
--> statement-breakpoint
SET LOCAL statement_timeout TO DEFAULT;--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
