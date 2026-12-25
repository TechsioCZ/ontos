-- Approval work still starts pending. A direct Gate delivers a completed, revision-bound proof request.
-- All updates, including attempts to replace a completed set, retain the original one-way guard.
DROP TRIGGER order_finalization_transition ON commerce_order.finalization_intents;
CREATE TRIGGER order_finalization_transition BEFORE INSERT OR UPDATE ON commerce_order.finalization_intents
FOR EACH ROW WHEN (NEW.data->>'version' IS DISTINCT FROM 'order-commitment-proof-set.v2')
EXECUTE FUNCTION commerce_order.guard_finalization_intent_transition();
--> statement-breakpoint
CREATE FUNCTION commerce_order.guard_direct_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, commerce_order, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' OR NEW.stage <> 'PROOF' OR NEW.status <> 'COMPLETE'
    OR NEW.result->>'version' IS DISTINCT FROM NEW.data->>'version'
    OR NEW.result->>'status' IS DISTINCT FROM 'COMPLETE'
    OR NEW.result->>'requestId' IS DISTINCT FROM NEW.intent_id
    OR NEW.result->>'proofSetId' IS DISTINCT FROM NEW.proof_ref
    OR NEW.result->'binding' IS DISTINCT FROM NEW.data->'binding'
    OR NEW.result->'expectedRevision' IS DISTINCT FROM NEW.data->'expectedRevision'
    OR NOT EXISTS (
      SELECT 1 FROM commerce_order.commitment_attempts a
      WHERE a.tenant_id = NEW.tenant_id AND a.legal_entity_id = NEW.legal_entity_id
        AND a.buyer_principal_id IS NOT DISTINCT FROM NEW.buyer_principal_id
        AND a.attempt_id = NEW.attempt_id AND a.attempt_id = NEW.data#>>'{binding,attemptId}'
        AND a.submission_id = NEW.data#>>'{binding,submissionId}'
        AND a.bundle_id = NEW.data#>>'{binding,bundleId}' AND a.bundle_hash = NEW.data#>>'{binding,bundleHash}'
        AND a.revision::text = NEW.data->>'expectedRevision'
        AND a.status IN ('READY','PRECOMMIT_FAILED') AND a.order_id IS NULL
    ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'order_direct_proof_ck', MESSAGE = 'Expected a completed proof request for this direct Attempt';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION commerce_order.guard_direct_proof() FROM PUBLIC;
CREATE TRIGGER order_direct_proof BEFORE INSERT OR UPDATE ON commerce_order.finalization_intents
FOR EACH ROW WHEN (NEW.data->>'version' = 'order-commitment-proof-set.v2')
EXECUTE FUNCTION commerce_order.guard_direct_proof();
