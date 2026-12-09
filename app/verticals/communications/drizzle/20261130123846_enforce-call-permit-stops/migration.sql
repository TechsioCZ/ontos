-- The call permit honours every stop the retry begin honours (#1656): a proven stop recorded between the begin of an attempt
-- and its permit blocks the call. `worker_authorize_call` only, same signature and grants. Forward only: no earlier migration
-- is changed. The answers, in this order: MISSING, ALREADY_AUTHORIZED, NOT_PREPARED, UNBOUND, BLOCKED (the intent is no longer
-- pending, a proven handoff stop or a proven recovery stop exists, an attempt of the intent is accepted, an observation
-- evidences a presence, or provider evidence is in unresolved conflict), WINDOW_CLOSED, else AUTHORIZED. All of it is read
-- under the intent lock, which every writer of these facts takes.
CREATE OR REPLACE FUNCTION "communications"."worker_authorize_call"(p_tenant_id uuid, p_intent_id uuid, p_attempt_id uuid, p_lease_ms integer)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  attempt_state text;
  prepared timestamptz;
  window_end timestamptz;
  decided_at timestamptz;
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  IF p_lease_ms IS NULL OR p_lease_ms < 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'The call lease of an attempt must be a non-negative number of milliseconds';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.intent-handoff:' || p_tenant_id::text || ':' || p_intent_id::text, 0));
  SELECT attempt."state", attempt."prepared_at" INTO attempt_state, prepared FROM "communications"."delivery_attempts" AS attempt
    WHERE attempt."tenant_id" = p_tenant_id AND attempt."intent_id" = p_intent_id AND attempt."attempt_id" = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'MISSING');
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM "communications"."delivery_attempt_calls" AS permit
      WHERE permit."tenant_id" = p_tenant_id AND permit."attempt_id" = p_attempt_id) THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'ALREADY_AUTHORIZED');
    RETURN;
  END IF;
  IF attempt_state <> 'PREPARED' THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'NOT_PREPARED');
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "communications"."delivery_attempt_bindings" AS binding
      WHERE binding."tenant_id" = p_tenant_id AND binding."attempt_id" = p_attempt_id) THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'UNBOUND');
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "communications"."message_intents" AS intent
    WHERE intent."tenant_id" = p_tenant_id AND intent."intent_id" = p_intent_id AND intent."status" = 'PENDING_HANDOFF')
    OR EXISTS (
    SELECT 1 FROM "communications"."intent_handoff_stops" AS stop
    WHERE stop."tenant_id" = p_tenant_id AND stop."intent_id" = p_intent_id AND stop."proven")
    OR EXISTS (
    SELECT 1 FROM "communications"."intent_recovery_evaluations" AS evaluation
    WHERE evaluation."tenant_id" = p_tenant_id AND evaluation."intent_id" = p_intent_id AND evaluation."outcome" = 'STOPPED' AND evaluation."proven")
    OR EXISTS (
    SELECT 1 FROM "communications"."delivery_attempts" AS attempt
    WHERE attempt."tenant_id" = p_tenant_id AND attempt."intent_id" = p_intent_id AND attempt."state" = 'ACCEPTED')
    OR EXISTS (
    SELECT 1 FROM "communications"."provider_observations" AS observation
    WHERE observation."tenant_id" = p_tenant_id AND observation."intent_id" = p_intent_id
      AND observation."kind" IN ('ACCEPTANCE_PROVEN', 'DELIVERY_FAILED', 'DELIVERY_PROVEN'))
    OR EXISTS (
    SELECT 1 FROM "communications"."provider_observation_conflicts" AS conflict
    WHERE conflict."tenant_id" = p_tenant_id AND conflict."intent_id" = p_intent_id
      AND NOT EXISTS (
        SELECT 1 FROM "communications"."provider_observation_conflict_resolutions" AS resolution
        WHERE resolution."tenant_id" = conflict."tenant_id" AND resolution."conflict_id" = conflict."conflict_id")) THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'BLOCKED');
    RETURN;
  END IF;
  decided_at := clock_timestamp();
  window_end := prepared + (p_lease_ms * interval '1 millisecond');
  IF decided_at >= window_end THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'WINDOW_CLOSED');
    RETURN;
  END IF;
  INSERT INTO "communications"."delivery_attempt_calls" ("tenant_id", "attempt_id", "intent_id", "authorized_at")
  VALUES (p_tenant_id, p_attempt_id, p_intent_id, decided_at);
  RETURN QUERY SELECT jsonb_build_object(
    'outcome', 'AUTHORIZED',
    'remainingMs', floor(extract(epoch FROM (window_end - decided_at)) * 1000)::bigint);
END;
$$;
