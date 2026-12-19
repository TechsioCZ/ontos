-- What the operator is told about an attempt that ended without a candidate (#1734, #1737): the builder's own detail and
-- a bounded copy of its report, next to the reason the attempt already stores. The text form is bounded so a report can
-- never grow with the inventory; the lifecycle fits what it stores to this bound and counts what it left out. No
-- constraint on `failure_reason` exists, so the reasons `ALL_OFFERS_WITHHELD`, `UNBOUNDED_EVIDENCE`,
-- `PUBLIC_DOCUMENT_NOT_ALLOWED:<kinds>` and `<REASON>:<code>` are all stored as they are.
ALTER TABLE "channel_publication"."generation_attempt" ADD COLUMN "failure_detail" jsonb;--> statement-breakpoint
ALTER TABLE "channel_publication"."generation_attempt" ADD CONSTRAINT "generation_attempt_failure_detail_ck" CHECK ("failure_detail" is null or octet_length("failure_detail"::text) <= 65536);--> statement-breakpoint
-- The runtime role rewrites the detail where it rewrites the reason: when it ends the attempt.
GRANT UPDATE ("failure_detail") ON TABLE "channel_publication"."generation_attempt" TO "ontos_runtime";--> statement-breakpoint
-- The guard of the foundation, with the detail frozen together with the reason once the attempt is finished. The rest of
-- the body is unchanged.
CREATE OR REPLACE FUNCTION "channel_publication"."generation_attempt_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.id, NEW.target_id, NEW.generation_sequence, NEW.activation_epoch, NEW.configuration_version,
      NEW.invalidation_sequence_seen, NEW.started_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.target_id, OLD.generation_sequence, OLD.activation_epoch, OLD.configuration_version,
      OLD.invalidation_sequence_seen, OLD.started_at) THEN
    RAISE EXCEPTION 'a generation attempt keeps its basis' USING ERRCODE = '55000';
  END IF;
  IF NEW.fencing_token < OLD.fencing_token THEN
    RAISE EXCEPTION 'a fencing token only moves forward' USING ERRCODE = '55000';
  END IF;
  IF NEW.state <> OLD.state AND NOT (
    (OLD.state = 'RUNNING' AND NEW.state IN ('COMPLETED', 'FAILED', 'SUPERSEDED', 'UNKNOWN'))
    OR (OLD.state = 'UNKNOWN' AND NEW.state IN ('COMPLETED', 'FAILED', 'SUPERSEDED'))
  ) THEN
    RAISE EXCEPTION 'a generation attempt state only moves forward' USING ERRCODE = '55000';
  END IF;
  IF OLD.state NOT IN ('RUNNING', 'UNKNOWN') AND (NEW.state, NEW.finished_at, NEW.failure_reason, NEW.failure_detail) IS DISTINCT FROM (OLD.state, OLD.finished_at, OLD.failure_reason, OLD.failure_detail) THEN
    RAISE EXCEPTION 'a finished generation attempt is not changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
