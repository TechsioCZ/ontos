-- Provider evidence remediation of PR #2211 (lane 04). Forward only: no earlier routine is changed; both routines keep their
-- signature, owner and grants (`CREATE OR REPLACE`).
--
-- `ingest_provider_observation`:
-- - AD-5 (T3-27): the owner contract names no drop cause. An observation from a producer of the earlier release that still
--   says one is read as the drop it is: the key is removed before anything is compared or stored.
-- - T2-7: a permanent bounce that the earlier mapping recorded as DROPPED_BY_PROVIDER arrives again, when the provider
--   redelivers the same event, as BOUNCED_PERMANENT. That is the same event, so it answers DUPLICATE and the first record stays
--   untouched; every other difference of content is still a CONFLICT, the reverse direction too.
-- - T3-30 (#1652 GOLD F8): an attempt that has neither a provider binding, nor a call permit, nor a provider identity in its own
--   answer has no provider authority, and the first callback must not become one. Its evidence is answered UNBOUND (not
--   assignable) and nothing about the attempt changes.
CREATE OR REPLACE FUNCTION "communications"."ingest_provider_observation"(
  p_tenant_id uuid, p_claimed_tenant_id uuid, p_intent_id uuid, p_attempt_id uuid, p_observation_id uuid,
  p_provider_key text, p_observation_key text, p_provider_ref text, p_kind text, p_observed_at timestamptz, p_evidence jsonb
)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  attempt_state text;
  attempt_evidence jsonb;
  existing "communications"."provider_observations"%ROWTYPE;
  v_evidence jsonb := p_evidence - 'dropCause';
  fingerprint text;
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  IF p_claimed_tenant_id IS DISTINCT FROM p_tenant_id THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'UNBOUND');
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.intent-handoff:' || p_tenant_id::text || ':' || p_intent_id::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.provider-observation:' || p_tenant_id::text || ':' || p_attempt_id::text, 0));
  SELECT attempt."state", attempt."evidence" INTO attempt_state, attempt_evidence FROM "communications"."delivery_attempts" AS attempt
    WHERE attempt."tenant_id" = p_tenant_id AND attempt."intent_id" = p_intent_id AND attempt."attempt_id" = p_attempt_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'UNBOUND');
    RETURN;
  END IF;
  IF attempt_state IN ('NOT_ATTEMPTED', 'MESSAGE_INVALID')
    OR (attempt_state = 'UNAVAILABLE' AND (attempt_evidence ->> 'reason') = 'configuration') THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'NOT_SUBMITTED');
    RETURN;
  END IF;
  SELECT * INTO existing FROM "communications"."provider_observations" AS observation
    WHERE observation."tenant_id" = p_tenant_id AND observation."attempt_id" = p_attempt_id
      AND observation."provider_key" = p_provider_key AND observation."observation_key" = p_observation_key
      AND observation."kind" = p_kind;
  IF FOUND THEN
    -- the same event recorded under the earlier bounce mapping (a drop) and delivered again as the permanent bounce it is
    IF existing."observed_at" = p_observed_at
      AND existing."provider_ref" IS NOT DISTINCT FROM p_provider_ref
      AND (existing."evidence" = v_evidence
        OR ((v_evidence ->> 'failureClass') = 'BOUNCED_PERMANENT'
          AND existing."evidence" = jsonb_set(v_evidence, '{failureClass}', '"DROPPED_BY_PROVIDER"'::jsonb))) THEN
      RETURN QUERY SELECT jsonb_build_object('outcome', 'DUPLICATE');
      RETURN;
    END IF;
    -- the same identity with another content: keep the first untouched and leave a durable trace of the disagreement
    fingerprint := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws('|',
      coalesce(p_provider_ref, ''), v_evidence::text, pg_catalog.to_char(p_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'UTF8')), 'hex');
    INSERT INTO "communications"."provider_observation_conflicts" (
      "conflict_id", "tenant_id", "intent_id", "attempt_id", "observation_id", "provider_key", "observation_key", "kind",
      "observed_at", "content_fingerprint", "recorded_at")
    VALUES (
      gen_random_uuid(), p_tenant_id, p_intent_id, p_attempt_id, existing."observation_id", p_provider_key, p_observation_key, p_kind,
      p_observed_at, fingerprint, clock_timestamp())
    ON CONFLICT ("tenant_id", "observation_id", "content_fingerprint") DO NOTHING;
    RETURN QUERY SELECT jsonb_build_object('outcome', 'CONFLICT');
    RETURN;
  END IF;
  -- the provider the attempt was bound to before its call is the only one that may speak of it (#1656)
  IF EXISTS (
    SELECT 1 FROM "communications"."delivery_attempt_bindings" AS binding
    WHERE binding."tenant_id" = p_tenant_id AND binding."attempt_id" = p_attempt_id AND binding."provider_key" <> p_provider_key) THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'PROVIDER_MISMATCH');
    RETURN;
  END IF;
  -- the provider identity the attempt answered with, or the first observation bound to it, is the only one that may follow
  IF (attempt_evidence ->> 'providerKey') IS NOT NULL AND (attempt_evidence ->> 'providerKey') <> p_provider_key THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'PROVIDER_MISMATCH');
    RETURN;
  END IF;
  IF (attempt_evidence ->> 'providerRef') IS NOT NULL AND p_provider_ref IS NOT NULL AND (attempt_evidence ->> 'providerRef') <> p_provider_ref THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'PROVIDER_MISMATCH');
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "communications"."provider_observations" AS observation
    WHERE observation."tenant_id" = p_tenant_id AND observation."attempt_id" = p_attempt_id
      AND (observation."provider_key" <> p_provider_key
        OR (observation."provider_ref" IS NOT NULL AND p_provider_ref IS NOT NULL AND observation."provider_ref" <> p_provider_ref))) THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'PROVIDER_MISMATCH');
    RETURN;
  END IF;
  -- no binding, no call permit and no provider identity of its own answer: nothing but this callback would name the
  -- provider, so it is not assignable evidence and never the attempt's authority (T3-30)
  IF (attempt_evidence ->> 'providerKey') IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "communications"."delivery_attempt_bindings" AS binding
      WHERE binding."tenant_id" = p_tenant_id AND binding."attempt_id" = p_attempt_id)
    AND NOT EXISTS (
      SELECT 1 FROM "communications"."delivery_attempt_calls" AS permit
      WHERE permit."tenant_id" = p_tenant_id AND permit."attempt_id" = p_attempt_id) THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'UNBOUND');
    RETURN;
  END IF;
  INSERT INTO "communications"."provider_observations" (
    "observation_id", "tenant_id", "intent_id", "attempt_id", "provider_key", "observation_key", "provider_ref", "kind",
    "observed_at", "recorded_at", "evidence")
  VALUES (
    p_observation_id, p_tenant_id, p_intent_id, p_attempt_id, p_provider_key, p_observation_key, p_provider_ref, p_kind,
    p_observed_at, clock_timestamp(), v_evidence);
  RETURN QUERY SELECT jsonb_build_object('outcome', 'RECORDED');
END;
$$;
--> statement-breakpoint
-- `worker_read_handoff_context`, AD-4 (T2-6; #1655 GOLD F9, #1604 GOLD AC7/F10): a provider block is a fact of the provider
-- account and environment (`provider_key`) that reported it. The latest DELIVERY_PROVEN / BOUNCED_PERMANENT is taken WITHIN
-- each provider key, so a proven delivery through account Y never lifts a bounce reported through account X, and a later
-- delivery through X still lifts X's own. Everything else is `match-suppression-contact-evidence` unchanged: the original
-- endpoint and contact evidence must match, and a provider's own drop never blocks. Which account the next send will use is
-- not known when this is read, so a block of ANY account still stops it here; scoping that half to the sending account
-- belongs to the caller that knows the sender (lane report, BLOCKED).
CREATE OR REPLACE FUNCTION "communications"."worker_read_handoff_context"(p_tenant_id uuid, p_intent_id uuid)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  RETURN QUERY
  SELECT jsonb_build_object('intents', coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'intentId', member."intent_id",
    'slotKey', member."slot_key",
    'providerBlockRef', (
      SELECT latest."observation_id"
      FROM (
        SELECT DISTINCT ON (observation."provider_key") observation."observation_id", observation."kind", observation."recorded_seq"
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
      WHERE latest."kind" = 'DELIVERY_FAILED'
      ORDER BY latest."recorded_seq" DESC
      LIMIT 1)))
    ORDER BY member."intent_id"), '[]'::jsonb))
  FROM "communications"."message_intents" AS member
  JOIN "communications"."message_intents" AS self
    ON self."tenant_id" = member."tenant_id" AND self."request_id" = member."request_id" AND self."type_id" = member."type_id"
  WHERE self."tenant_id" = p_tenant_id AND self."intent_id" = p_intent_id;
END;
$$;
