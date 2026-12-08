-- The close of a bound attempt that never got its call permit (#1656, #1658). Forward only: no earlier routine is changed.
-- `worker_authorize_call` writes the one permit under the intent lock and never after `prepared_at + lease` on the database
-- clock, and the call follows only a COMMITTED permit. So a bound PREPARED attempt with no row in `delivery_attempt_calls`
-- once that window has closed provably asked no provider: it is finished NOT_ATTEMPTED / CALL_NOT_AUTHORIZED, the refusal
-- being the closed window. The decision reads only the durable permit table and the database clock, never a worker's own
-- state, so a lost acknowledgement of a permit (its row exists) keeps the attempt an unknown effect. An attempt without a
-- binding (written before the call permit existed) is never closed here. The answers, in this order: MISSING, NOT_PREPARED,
-- UNBOUND, PERMITTED, IN_FLIGHT (the window is still open), else CLOSED. Both locks are taken in the one lock order.
CREATE FUNCTION "communications"."worker_close_unpermitted_attempt"(p_tenant_id uuid, p_intent_id uuid, p_attempt_id uuid, p_lease_ms integer)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  attempt_state text;
  prepared timestamptz;
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  IF p_lease_ms IS NULL OR p_lease_ms < 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'The call lease of an attempt must be a non-negative number of milliseconds';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.intent-handoff:' || p_tenant_id::text || ':' || p_intent_id::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.provider-observation:' || p_tenant_id::text || ':' || p_attempt_id::text, 0));
  SELECT attempt."state", attempt."prepared_at" INTO attempt_state, prepared FROM "communications"."delivery_attempts" AS attempt
    WHERE attempt."tenant_id" = p_tenant_id AND attempt."intent_id" = p_intent_id AND attempt."attempt_id" = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'MISSING');
    RETURN;
  END IF;
  IF attempt_state <> 'PREPARED' THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'NOT_PREPARED', 'state', attempt_state);
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "communications"."delivery_attempt_bindings" AS binding
      WHERE binding."tenant_id" = p_tenant_id AND binding."attempt_id" = p_attempt_id) THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'UNBOUND');
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM "communications"."delivery_attempt_calls" AS permit
      WHERE permit."tenant_id" = p_tenant_id AND permit."attempt_id" = p_attempt_id) THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'PERMITTED');
    RETURN;
  END IF;
  IF clock_timestamp() < prepared + (p_lease_ms * interval '1 millisecond') THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'IN_FLIGHT');
    RETURN;
  END IF;
  UPDATE "communications"."delivery_attempts"
    SET "state" = 'NOT_ATTEMPTED',
      "evidence" = jsonb_build_object('kind', 'NOT_ATTEMPTED', 'reason', 'CALL_NOT_AUTHORIZED', 'refusal', 'WINDOW_CLOSED'),
      "finished_at" = clock_timestamp()
    WHERE "tenant_id" = p_tenant_id AND "attempt_id" = p_attempt_id;
  RETURN QUERY SELECT jsonb_build_object('outcome', 'CLOSED');
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "communications"."worker_close_unpermitted_attempt"(uuid, uuid, uuid, integer) FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "communications"."worker_close_unpermitted_attempt"(uuid, uuid, uuid, integer) TO "ontos_runtime";
