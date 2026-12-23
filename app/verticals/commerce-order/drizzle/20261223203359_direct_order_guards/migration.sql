ALTER TABLE commerce_order.order_cancellations FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON commerce_order.order_cancellations TO ontos_runtime;
CREATE TRIGGER order_cancellations_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON commerce_order.order_cancellations
FOR EACH STATEMENT EXECUTE FUNCTION commerce_order.reject_immutable_commitment_change();
--> statement-breakpoint
-- The nullable buyer belongs only to a Guest. A technical caller can never fill its place.
CREATE FUNCTION commerce_order.guard_order_path() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, commerce_order, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'commitment_attempts' THEN
    IF (TG_OP = 'UPDATE' AND NEW.submission_id IS DISTINCT FROM OLD.submission_id)
      OR NOT EXISTS (
        SELECT 1 FROM commerce_order.acceptance_bundles b
        WHERE b.tenant_id = NEW.tenant_id AND b.legal_entity_id = NEW.legal_entity_id
          AND b.bundle_id = NEW.bundle_id AND b.bundle_hash = NEW.bundle_hash
          AND b.buyer_principal_id IS NOT DISTINCT FROM NEW.buyer_principal_id
          AND (b.snapshot#>>'{purchase,submissionId}') IS NOT DISTINCT FROM NEW.submission_id
          AND (NEW.submission_id IS NULL OR (
            b.snapshot#>>'{purchase,tenantId}' = NEW.tenant_id::text
            AND b.snapshot#>>'{purchase,legalEntityId}' = NEW.legal_entity_id::text
            AND (b.snapshot#>>'{purchase,buyer,kind}' = 'GUEST') = (NEW.buyer_principal_id IS NULL)
          ))
      ) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'order_attempt_path_binding_ck', MESSAGE = 'Attempt differs from Bundle';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM commerce_order.commitment_attempts a
    WHERE a.tenant_id = NEW.tenant_id AND a.legal_entity_id = NEW.legal_entity_id
      AND a.attempt_id = NEW.attempt_id AND a.submission_id IS NOT DISTINCT FROM NEW.submission_id
      AND (NEW.submission_id IS NULL OR (
        a.status IN ('READY','PRECOMMIT_FAILED')
        AND NEW.snapshot#>>'{binding,attemptId}' = a.attempt_id
        AND NEW.snapshot#>>'{binding,bundleId}' = a.bundle_id
        AND NEW.snapshot#>>'{binding,bundleHash}' = a.bundle_hash
        AND NEW.snapshot#>>'{orderRef,resourceId}' = NEW.order_id
        AND NEW.snapshot->>'orderNumber' = NEW.order_number
        AND (NEW.snapshot->>'expectedRevision')::integer = a.revision
      ))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'order_commit_path_binding_ck', MESSAGE = 'Order differs from Attempt';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER order_attempt_path BEFORE INSERT OR UPDATE ON commerce_order.commitment_attempts
FOR EACH ROW EXECUTE FUNCTION commerce_order.guard_order_path();
CREATE TRIGGER order_commit_path BEFORE INSERT ON commerce_order.committed_orders
FOR EACH ROW EXECUTE FUNCTION commerce_order.guard_order_path();
REVOKE ALL ON FUNCTION commerce_order.guard_order_path() FROM PUBLIC;
