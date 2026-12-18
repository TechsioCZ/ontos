-- The bounded report of a build that produced a candidate (#1742): an issued file leaves items out, and the operator is
-- told which and why. `failure_detail` keeps saying only why an attempt ended without a candidate, so the report of a
-- completed attempt has its own column. It is bounded like the failure detail.
ALTER TABLE "channel_publication"."generation_attempt" ADD COLUMN "build_report" jsonb;--> statement-breakpoint
ALTER TABLE "channel_publication"."generation_attempt" ADD CONSTRAINT "generation_attempt_build_report_ck" CHECK ("build_report" is null or ("state" = 'COMPLETED' and octet_length("build_report"::text) <= 65536));--> statement-breakpoint
-- The runtime role writes the report where it completes the attempt.
GRANT UPDATE ("build_report") ON TABLE "channel_publication"."generation_attempt" TO "ontos_runtime";--> statement-breakpoint
-- The guard of the failure detail, with the report frozen too once the attempt is finished. The rest of the body is
-- unchanged.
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
  IF OLD.state NOT IN ('RUNNING', 'UNKNOWN') AND (NEW.state, NEW.finished_at, NEW.failure_reason, NEW.failure_detail, NEW.build_report) IS DISTINCT FROM (OLD.state, OLD.finished_at, OLD.failure_reason, OLD.failure_detail, OLD.build_report) THEN
    RAISE EXCEPTION 'a finished generation attempt is not changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
