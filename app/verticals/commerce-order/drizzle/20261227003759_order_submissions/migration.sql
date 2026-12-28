CREATE TABLE "commerce_order"."order_submissions" (
	"legal_entity_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"submission_id" text NOT NULL,
	"cart_id" text,
	"intent" jsonb,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"received_by" text NOT NULL,
	"stopped_by" text,
	CONSTRAINT "order_submission_reference_uk" UNIQUE("tenant_id","legal_entity_id","reference"),
	CONSTRAINT "order_submission_cart_uk" UNIQUE("tenant_id","legal_entity_id","cart_id"),
	CONSTRAINT "order_submission_shape_ck" CHECK (case when "reference" = "submission_id"
      then "cart_id" is not null and "intent" is not null
      else "cart_id" is null and "intent" is null and "stopped_by" is null end)
);
--> statement-breakpoint
ALTER TABLE "commerce_order"."order_submissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "order_submission_select" ON "commerce_order"."order_submissions" AS PERMISSIVE FOR SELECT TO "ontos_runtime" USING ("commerce_order"."order_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_submission_insert" ON "commerce_order"."order_submissions" AS PERMISSIVE FOR INSERT TO "ontos_runtime" WITH CHECK ("commerce_order"."order_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_submission_update" ON "commerce_order"."order_submissions" AS PERMISSIVE FOR UPDATE TO "ontos_runtime" USING ("commerce_order"."order_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) WITH CHECK ("commerce_order"."order_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "order_submission_delete" ON "commerce_order"."order_submissions" AS PERMISSIVE FOR DELETE TO "ontos_runtime" USING ("commerce_order"."order_submissions"."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and "commerce_order"."order_submissions"."legal_entity_id" = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE commerce_order.order_submissions FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE(stopped_by) ON commerce_order.order_submissions TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_order.guard_submission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, commerce_order, pg_temp AS $$
BEGIN
  IF OLD.stopped_by IS NOT NULL OR NEW.stopped_by IS NULL
     OR (to_jsonb(NEW) - 'stopped_by') <> (to_jsonb(OLD) - 'stopped_by')
     OR EXISTS (SELECT 1 FROM commerce_order.commitment_attempts a
       WHERE a.tenant_id = OLD.tenant_id AND a.legal_entity_id = OLD.legal_entity_id
         AND a.submission_id = OLD.submission_id) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'order_submission_transition_ck', MESSAGE = 'Submission cannot be stopped';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER order_submission_transition BEFORE UPDATE ON commerce_order.order_submissions
FOR EACH ROW EXECUTE FUNCTION commerce_order.guard_submission();
CREATE TRIGGER order_submission_no_delete BEFORE DELETE OR TRUNCATE ON commerce_order.order_submissions
FOR EACH STATEMENT EXECUTE FUNCTION commerce_order.reject_immutable_commitment_change();
REVOKE ALL ON FUNCTION commerce_order.guard_submission() FROM PUBLIC;
--> statement-breakpoint
-- A direct insert takes the same lock as STOP. No replacement can reuse a closed submission.
CREATE FUNCTION commerce_order.guard_attempt_submission() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, commerce_order, pg_temp AS $$
BEGIN
  PERFORM 1 FROM commerce_order.order_submissions s
    WHERE s.tenant_id = NEW.tenant_id AND s.legal_entity_id = NEW.legal_entity_id
      AND s.reference = NEW.submission_id AND s.submission_id = NEW.submission_id
      AND s.stopped_by IS NULL FOR UPDATE;
  IF NOT FOUND OR EXISTS (
    SELECT 1 FROM commerce_order.commitment_attempts a
    WHERE a.tenant_id = NEW.tenant_id AND a.legal_entity_id = NEW.legal_entity_id
      AND a.submission_id = NEW.submission_id AND a.attempt_id <> NEW.attempt_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'order_attempt_submission_ck', MESSAGE = 'No open submission';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER order_attempt_submission BEFORE INSERT ON commerce_order.commitment_attempts
FOR EACH ROW WHEN (NEW.submission_id IS NOT NULL) EXECUTE FUNCTION commerce_order.guard_attempt_submission();
REVOKE ALL ON FUNCTION commerce_order.guard_attempt_submission() FROM PUBLIC;
--> statement-breakpoint
-- Run after the action, its staff entry, event and outbox have all finished writing.
CREATE FUNCTION commerce_order.guard_commit_deadline() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, commerce_order, pg_temp AS $$
DECLARE
  deadline timestamptz := (NEW.snapshot->>'commitDeadline')::timestamptz;
BEGIN
  IF deadline IS NULL OR NOT isfinite(deadline) OR clock_timestamp() >= deadline THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'order_commit_deadline_ck', MESSAGE = 'The purchase guarantees expired before commit';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER order_commit_deadline AFTER INSERT ON commerce_order.committed_orders
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.submission_id IS NOT NULL)
EXECUTE FUNCTION commerce_order.guard_commit_deadline();
REVOKE ALL ON FUNCTION commerce_order.guard_commit_deadline() FROM PUBLIC;
