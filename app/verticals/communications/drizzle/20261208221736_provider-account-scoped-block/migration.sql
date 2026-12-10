-- AD-4 (T2-6; #1655 GOLD F9, #1604 GOLD AC7/F10): a provider block of an endpoint is a fact of the provider account and
-- environment (`provider_key`) that reported it, also for the message that is about to be sent. A permanent bounce reported
-- through account X blocks sends through X only; a send through Y is not blocked by it, a delivery through Y does not lift it,
-- and a later delivery through X does. Forward only: both routines keep their signature, owner and grants (`CREATE OR REPLACE`).
--
-- `worker_read_handoff_context` no longer answers one block of ANY account. It answers, per member intent, every provider
-- account whose latest DELIVERY_PROVEN / BOUNCED_PERMANENT about the original endpoint is the bounce (`providerBlocks`), with
-- the endpoint matched exactly as `match-suppression-contact-evidence` does. Which account sends is known once the message is
-- bound, so the caller applies the blocks of that account before any attempt exists.
CREATE OR REPLACE FUNCTION "communications"."worker_read_handoff_context"(p_tenant_id uuid, p_intent_id uuid)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  RETURN QUERY
  SELECT jsonb_build_object('intents', coalesce(jsonb_agg(jsonb_build_object(
    'intentId', member."intent_id",
    'slotKey', member."slot_key",
    'providerBlocks', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('providerKey', latest."provider_key", 'observationId', latest."observation_id")
        ORDER BY latest."provider_key"), '[]'::jsonb)
      FROM (
        SELECT DISTINCT ON (observation."provider_key")
          observation."provider_key", observation."observation_id", observation."kind"
        FROM "communications"."provider_observations" AS observation
        JOIN "communications"."message_intents" AS earlier
          ON earlier."tenant_id" = observation."tenant_id" AND earlier."intent_id" = observation."intent_id"
        WHERE observation."tenant_id" = member."tenant_id"
          AND member."endpoint_pin" IS NOT NULL
          AND earlier."endpoint_pin" IS NOT NULL
          AND (earlier."endpoint_pin" -> 'contactRef') = (member."endpoint_pin" -> 'contactRef')
          AND (earlier."endpoint_pin" ->> 'channel') = (member."endpoint_pin" ->> 'channel')
          AND (earlier."endpoint_pin" ->> 'contactRevision') IS NOT DISTINCT FROM (member."endpoint_pin" ->> 'contactRevision')
          AND (earlier."original_binding" -> 'originalContact' -> 'evidence')
            IS NOT DISTINCT FROM (member."original_binding" -> 'originalContact' -> 'evidence')
          AND (observation."kind" = 'DELIVERY_PROVEN'
            OR (observation."kind" = 'DELIVERY_FAILED' AND (observation."evidence" ->> 'failureClass') = 'BOUNCED_PERMANENT'))
        ORDER BY observation."provider_key", observation."recorded_seq" DESC) AS latest
      WHERE latest."kind" = 'DELIVERY_FAILED'))
    ORDER BY member."intent_id"), '[]'::jsonb))
  FROM "communications"."message_intents" AS member
  JOIN "communications"."message_intents" AS self
    ON self."tenant_id" = member."tenant_id" AND self."request_id" = member."request_id" AND self."type_id" = member."type_id"
  WHERE self."tenant_id" = p_tenant_id AND self."intent_id" = p_intent_id;
END;
$$;
--> statement-breakpoint
-- `worker_authorize_call`: everything of `enforce-call-permit-stops` unchanged, in the same order, plus the one provider check
-- that a bounce ingested after the step read the blocks would otherwise miss. After the earlier BLOCKED checks it refuses with
-- BLOCKED and `providerBlockRef` when, for the original endpoint of the intent, the latest DELIVERY_PROVEN or BOUNCED_PERMANENT
-- observation reported through the BINDING's `provider_key` is the bounce; no permit is written. The lock order of D22 is kept:
-- the intent lock, then the observation lock of the attempt, then the attempt row. That observation lock is keyed on THIS
-- attempt, so it orders the check only against observations of this same attempt: a bounce ingested on another intent's attempt
-- that commits after the block SELECT and before this permit commits is not seen. Closing that window would need a lock per
-- endpoint; it is a known, accepted gap.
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
  bound_key text;
  block_ref uuid;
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
  IF EXISTS (SELECT 1 FROM "communications"."delivery_attempt_calls" AS permit
      WHERE permit."tenant_id" = p_tenant_id AND permit."attempt_id" = p_attempt_id) THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'ALREADY_AUTHORIZED');
    RETURN;
  END IF;
  IF attempt_state <> 'PREPARED' THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'NOT_PREPARED');
    RETURN;
  END IF;
  SELECT binding."provider_key" INTO bound_key FROM "communications"."delivery_attempt_bindings" AS binding
    WHERE binding."tenant_id" = p_tenant_id AND binding."attempt_id" = p_attempt_id;
  IF NOT FOUND THEN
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
  SELECT latest."observation_id" INTO block_ref
  FROM (
    SELECT observation."observation_id", observation."kind"
    FROM "communications"."provider_observations" AS observation
    JOIN "communications"."message_intents" AS earlier
      ON earlier."tenant_id" = observation."tenant_id" AND earlier."intent_id" = observation."intent_id"
    JOIN "communications"."message_intents" AS member
      ON member."tenant_id" = p_tenant_id AND member."intent_id" = p_intent_id
    WHERE observation."tenant_id" = p_tenant_id
      AND observation."provider_key" = bound_key
      AND member."endpoint_pin" IS NOT NULL
      AND earlier."endpoint_pin" IS NOT NULL
      AND (earlier."endpoint_pin" -> 'contactRef') = (member."endpoint_pin" -> 'contactRef')
      AND (earlier."endpoint_pin" ->> 'channel') = (member."endpoint_pin" ->> 'channel')
      AND (earlier."endpoint_pin" ->> 'contactRevision') IS NOT DISTINCT FROM (member."endpoint_pin" ->> 'contactRevision')
      AND (earlier."original_binding" -> 'originalContact' -> 'evidence')
        IS NOT DISTINCT FROM (member."original_binding" -> 'originalContact' -> 'evidence')
      AND (observation."kind" = 'DELIVERY_PROVEN'
        OR (observation."kind" = 'DELIVERY_FAILED' AND (observation."evidence" ->> 'failureClass') = 'BOUNCED_PERMANENT'))
    ORDER BY observation."recorded_seq" DESC
    LIMIT 1) AS latest
  WHERE latest."kind" = 'DELIVERY_FAILED';
  IF block_ref IS NOT NULL THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'BLOCKED', 'providerBlockRef', block_ref);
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
