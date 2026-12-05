-- Durable, exclusive call boundary of a Delivery Attempt (#1656): forced Tenant isolation, least-privilege grants and
-- append-only guards of the provider binding and the call permit, the two routines that write them, and same-signature
-- replacements of the routines that now share ONE lock order. Typed Drizzle owns the tables, keys, checks and policies in
-- the preceding generated migration. Forward only: no released migration is changed.
--
-- LOCK ORDER, the same everywhere: advisory `communications.intent-handoff:<tenant>:<intent>`, then advisory
-- `communications.provider-observation:<tenant>:<attempt>`, then the attempt row. So evidence, a result, a close, a retry
-- and a call permit of one intent are decided one after another, and none of them can deadlock another.
ALTER TABLE "communications"."delivery_attempt_bindings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "communications"."delivery_attempt_calls" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "communications"."delivery_attempt_bindings", "communications"."delivery_attempt_calls"
FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT ON TABLE "communications"."delivery_attempt_bindings", "communications"."delivery_attempt_calls" TO "ontos_runtime";
--> statement-breakpoint
CREATE TRIGGER "communications_attempt_bindings_append_only" BEFORE UPDATE OR DELETE ON "communications"."delivery_attempt_bindings" FOR EACH ROW EXECUTE FUNCTION "communications"."reject_intake_fact_mutation"();
--> statement-breakpoint
CREATE TRIGGER "communications_attempt_calls_append_only" BEFORE UPDATE OR DELETE ON "communications"."delivery_attempt_calls" FOR EACH ROW EXECUTE FUNCTION "communications"."reject_intake_fact_mutation"();
--> statement-breakpoint
-- The provider binding of one PREPARED attempt, called only in the transaction that begins it. Outcomes: BOUND (written, or
-- already stored exactly so), BINDING_CONFLICT (another content or provider is stored: never overwritten), NOT_PREPARED,
-- MISSING. A field the binding does not have refuses the call, so nothing else can ride along.
CREATE FUNCTION "communications"."worker_bind_attempt"(p_tenant_id uuid, p_intent_id uuid, p_attempt_id uuid, p_binding jsonb)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  attempt_state text;
  existing "communications"."delivery_attempt_bindings"%ROWTYPE;
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  IF jsonb_typeof(p_binding) IS DISTINCT FROM 'object'
    OR (p_binding - array['accountRef', 'configurationRef', 'contentDigest', 'digestKeyRef', 'environment', 'idempotencyKey', 'providerKey']) <> '{}'::jsonb THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A provider binding holds exactly the published fields';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.intent-handoff:' || p_tenant_id::text || ':' || p_intent_id::text, 0));
  SELECT attempt."state" INTO attempt_state FROM "communications"."delivery_attempts" AS attempt
    WHERE attempt."tenant_id" = p_tenant_id AND attempt."intent_id" = p_intent_id AND attempt."attempt_id" = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'MISSING');
    RETURN;
  END IF;
  IF attempt_state <> 'PREPARED' THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'NOT_PREPARED');
    RETURN;
  END IF;
  SELECT * INTO existing FROM "communications"."delivery_attempt_bindings" AS binding
    WHERE binding."tenant_id" = p_tenant_id AND binding."attempt_id" = p_attempt_id;
  IF FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', CASE
      WHEN existing."provider_key" IS NOT DISTINCT FROM (p_binding ->> 'providerKey')
        AND existing."account_ref" IS NOT DISTINCT FROM (p_binding ->> 'accountRef')
        AND existing."environment" IS NOT DISTINCT FROM (p_binding ->> 'environment')
        AND existing."configuration_ref" IS NOT DISTINCT FROM (p_binding ->> 'configurationRef')
        AND existing."idempotency_key" IS NOT DISTINCT FROM (p_binding ->> 'idempotencyKey')
        AND existing."content_digest" IS NOT DISTINCT FROM (p_binding ->> 'contentDigest')
        AND existing."digest_key_ref" IS NOT DISTINCT FROM (p_binding ->> 'digestKeyRef')
      THEN 'BOUND' ELSE 'BINDING_CONFLICT' END);
    RETURN;
  END IF;
  INSERT INTO "communications"."delivery_attempt_bindings" (
    "tenant_id", "attempt_id", "intent_id", "provider_key", "account_ref", "environment", "configuration_ref",
    "idempotency_key", "content_digest", "digest_key_ref", "bound_at")
  VALUES (
    p_tenant_id, p_attempt_id, p_intent_id, p_binding ->> 'providerKey', p_binding ->> 'accountRef', p_binding ->> 'environment',
    p_binding ->> 'configurationRef', p_binding ->> 'idempotencyKey', p_binding ->> 'contentDigest', p_binding ->> 'digestKeyRef',
    clock_timestamp());
  RETURN QUERY SELECT jsonb_build_object('outcome', 'BOUND');
END;
$$;
--> statement-breakpoint
-- The ONE call permit of an attempt, committed right before the provider is asked. The answers, in this order: MISSING,
-- ALREADY_AUTHORIZED, NOT_PREPARED, UNBOUND, BLOCKED (an attempt of the intent is accepted, an observation evidences a
-- presence, or provider evidence is in unresolved conflict), WINDOW_CLOSED (the lease passed since the attempt was prepared),
-- else the permit is written: AUTHORIZED with the time that is left of the window on THIS clock, which stamped `prepared_at`.
CREATE FUNCTION "communications"."worker_authorize_call"(p_tenant_id uuid, p_intent_id uuid, p_attempt_id uuid, p_lease_ms integer)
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
  IF EXISTS (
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
--> statement-breakpoint
-- The result of a call (#1656): the same states and answers as released, under the one lock order. Same signature and grants.
CREATE OR REPLACE FUNCTION "communications"."worker_finish_attempt"(p_tenant_id uuid, p_attempt_id uuid, p_state text, p_evidence jsonb)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  current_state text;
  intent_of_attempt uuid;
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  IF p_state NOT IN ('ACCEPTED', 'REJECTED', 'UNAVAILABLE', 'INDETERMINATE', 'NOT_ATTEMPTED', 'MESSAGE_INVALID') THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A delivery attempt can only be finished with a provider outcome, NOT_ATTEMPTED or a proven MESSAGE_INVALID';
  END IF;
  -- the intent is looked up without a row lock, so both advisory locks are taken BEFORE the attempt row (one lock order)
  SELECT attempt."intent_id" INTO intent_of_attempt FROM "communications"."delivery_attempts" AS attempt
    WHERE attempt."tenant_id" = p_tenant_id AND attempt."attempt_id" = p_attempt_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'MISSING');
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.intent-handoff:' || p_tenant_id::text || ':' || intent_of_attempt::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.provider-observation:' || p_tenant_id::text || ':' || p_attempt_id::text, 0));
  SELECT attempt."state" INTO current_state FROM "communications"."delivery_attempts" AS attempt
    WHERE attempt."tenant_id" = p_tenant_id AND attempt."attempt_id" = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'MISSING');
    RETURN;
  END IF;
  IF current_state = p_state THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'FINISHED', 'state', current_state);
    RETURN;
  END IF;
  IF current_state <> 'PREPARED' THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'CONFLICT', 'state', current_state);
    RETURN;
  END IF;
  UPDATE "communications"."delivery_attempts" SET "state" = p_state, "evidence" = p_evidence, "finished_at" = clock_timestamp()
    WHERE "tenant_id" = p_tenant_id AND "attempt_id" = p_attempt_id;
  RETURN QUERY SELECT jsonb_build_object('outcome', 'FINISHED', 'state', p_state);
END;
$$;
--> statement-breakpoint
-- The close of an unanswered attempt (#1656): the released rule, under the one lock order. Same signature and grants.
CREATE OR REPLACE FUNCTION "communications"."worker_close_unanswered_attempt"(p_tenant_id uuid, p_attempt_id uuid, p_lease_ms integer)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  current_state text;
  prepared timestamptz;
  intent_of_attempt uuid;
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  IF p_lease_ms IS NULL OR p_lease_ms < 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'The call lease of an attempt must be a non-negative number of milliseconds';
  END IF;
  -- the intent is looked up without a row lock, so both advisory locks are taken BEFORE the attempt row (one lock order)
  SELECT attempt."intent_id" INTO intent_of_attempt FROM "communications"."delivery_attempts" AS attempt
    WHERE attempt."tenant_id" = p_tenant_id AND attempt."attempt_id" = p_attempt_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'MISSING');
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.intent-handoff:' || p_tenant_id::text || ':' || intent_of_attempt::text, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('communications.provider-observation:' || p_tenant_id::text || ':' || p_attempt_id::text, 0));
  SELECT attempt."state", attempt."prepared_at" INTO current_state, prepared FROM "communications"."delivery_attempts" AS attempt
    WHERE attempt."tenant_id" = p_tenant_id AND attempt."attempt_id" = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'MISSING');
    RETURN;
  END IF;
  IF current_state <> 'PREPARED' THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'NOT_PREPARED', 'state', current_state);
    RETURN;
  END IF;
  IF clock_timestamp() < prepared + (p_lease_ms * interval '1 millisecond') THEN
    RETURN QUERY SELECT jsonb_build_object('outcome', 'IN_FLIGHT');
    RETURN;
  END IF;
  UPDATE "communications"."delivery_attempts"
    SET "state" = 'INDETERMINATE', "evidence" = jsonb_build_object('kind', 'INDETERMINATE', 'reason', 'no_answer_recorded'), "finished_at" = clock_timestamp()
    WHERE "tenant_id" = p_tenant_id AND "attempt_id" = p_attempt_id;
  RETURN QUERY SELECT jsonb_build_object('outcome', 'CLOSED');
END;
$$;
--> statement-breakpoint
-- Provider evidence (#1656): now under the intent lock too, so it cannot slip between a retry's or a permit's own checks and
-- what they write, and refused when it names another provider than the attempt was bound to. Same signature and grants.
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
    IF existing."observed_at" = p_observed_at AND existing."evidence" = p_evidence
      AND existing."provider_ref" IS NOT DISTINCT FROM p_provider_ref THEN
      RETURN QUERY SELECT jsonb_build_object('outcome', 'DUPLICATE');
      RETURN;
    END IF;
    -- the same identity with another content: keep the first untouched and leave a durable trace of the disagreement
    fingerprint := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws('|',
      coalesce(p_provider_ref, ''), p_evidence::text, pg_catalog.to_char(p_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'UTF8')), 'hex');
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
  INSERT INTO "communications"."provider_observations" (
    "observation_id", "tenant_id", "intent_id", "attempt_id", "provider_key", "observation_key", "provider_ref", "kind",
    "observed_at", "recorded_at", "evidence")
  VALUES (
    p_observation_id, p_tenant_id, p_intent_id, p_attempt_id, p_provider_key, p_observation_key, p_provider_ref, p_kind,
    p_observed_at, clock_timestamp(), p_evidence);
  RETURN QUERY SELECT jsonb_build_object('outcome', 'RECORDED');
END;
$$;
--> statement-breakpoint
-- The one read of the step (#1656): each attempt now with its binding and its call permit time, each observation with its
-- basis. Same signature and grants; only what the document holds grows.
CREATE OR REPLACE FUNCTION "communications"."worker_read_intent"(p_tenant_id uuid, p_intent_id uuid)
RETURNS TABLE(result jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM "communications"."assert_worker_scope"(p_tenant_id);
  RETURN QUERY
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'intent', jsonb_build_object(
      'intentId', intent."intent_id",
      'intentKey', intent."intent_key",
      'status', intent."status",
      'slotKey', intent."slot_key",
      'recipientRole', intent."recipient_role",
      'purpose', intent."purpose",
      'typeId', intent."type_id",
      'typeRevision', intent."type_revision",
      'originalBinding', intent."original_binding",
      'handoffPin', intent."handoff_pin",
      'endpointPin', intent."endpoint_pin",
      'processingScope', intent."processing_scope",
      'languageDecision', intent."language_decision"),
    'request', jsonb_build_object(
      'requestId', request."request_id",
      'payload', request."payload"),
    'attempts', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'attemptId', attempt."attempt_id",
        'attemptNumber', attempt."attempt_number",
        'state', attempt."state",
        'reason', attempt."evidence" ->> 'reason',
        'preparedAt', to_char(attempt."prepared_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'finishedAt', to_char(attempt."finished_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'authorizedAt', to_char(permit."authorized_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'binding', CASE WHEN binding."attempt_id" IS NULL THEN NULL ELSE jsonb_build_object(
          'providerKey', binding."provider_key",
          'accountRef', binding."account_ref",
          'environment', binding."environment",
          'configurationRef', binding."configuration_ref",
          'idempotencyKey', binding."idempotency_key",
          'contentDigest', binding."content_digest",
          'digestKeyRef', binding."digest_key_ref") END)
        ORDER BY attempt."attempt_number")
      FROM "communications"."delivery_attempts" AS attempt
      LEFT JOIN "communications"."delivery_attempt_bindings" AS binding
        ON binding."tenant_id" = attempt."tenant_id" AND binding."attempt_id" = attempt."attempt_id"
      LEFT JOIN "communications"."delivery_attempt_calls" AS permit
        ON permit."tenant_id" = attempt."tenant_id" AND permit."attempt_id" = attempt."attempt_id"
      WHERE attempt."tenant_id" = intent."tenant_id" AND attempt."intent_id" = intent."intent_id"), '[]'::jsonb),
    'observations', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'observationId', observation."observation_id",
        'attemptId', observation."attempt_id",
        'kind', observation."kind",
        'failureClass', observation."evidence" ->> 'failureClass',
        'basis', observation."evidence" ->> 'basis',
        'observedAt', to_char(observation."observed_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'recordedAt', to_char(observation."recorded_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'recordedSeq', observation."recorded_seq")
        ORDER BY observation."recorded_seq")
      FROM "communications"."provider_observations" AS observation
      WHERE observation."tenant_id" = intent."tenant_id" AND observation."intent_id" = intent."intent_id"), '[]'::jsonb),
    'conflicts', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'conflictId', conflict."conflict_id",
        'observationId', conflict."observation_id",
        'attemptId', conflict."attempt_id",
        'kind', conflict."kind",
        'observedAt', to_char(conflict."observed_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'recordedAt', to_char(conflict."recorded_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'recordedSeq', conflict."recorded_seq",
        'resolvedAt', to_char(resolution."resolved_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        ORDER BY conflict."recorded_seq")
      FROM "communications"."provider_observation_conflicts" AS conflict
      LEFT JOIN "communications"."provider_observation_conflict_resolutions" AS resolution
        ON resolution."tenant_id" = conflict."tenant_id" AND resolution."conflict_id" = conflict."conflict_id"
      WHERE conflict."tenant_id" = intent."tenant_id" AND conflict."intent_id" = intent."intent_id"), '[]'::jsonb),
    'stops', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'evaluationSeq', stop."evaluation_seq",
        'proven', stop."proven",
        'recordedAt', to_char(stop."recorded_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'reasons', coalesce((SELECT jsonb_agg(jsonb_build_object('category', reason."value" ->> 'category', 'cause', reason."value" ->> 'cause')) FROM jsonb_array_elements(stop."reasons") AS reason("value")), '[]'::jsonb))
        ORDER BY stop."evaluation_seq")
      FROM "communications"."intent_handoff_stops" AS stop
      WHERE stop."tenant_id" = intent."tenant_id" AND stop."intent_id" = intent."intent_id"), '[]'::jsonb),
    'recoveries', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'evaluationSeq', evaluation."evaluation_seq",
        'basisAttemptId', evaluation."basis_attempt_id",
        'outcome', evaluation."outcome",
        'code', evaluation."code",
        'proven', evaluation."proven",
        'recordedAt', to_char(evaluation."evaluated_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        ORDER BY evaluation."evaluation_seq")
      FROM "communications"."intent_recovery_evaluations" AS evaluation
      WHERE evaluation."tenant_id" = intent."tenant_id" AND evaluation."intent_id" = intent."intent_id"), '[]'::jsonb),
    'documents', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'position', pin."position",
        'document', jsonb_build_object('moduleId', pin."document_module", 'resourceType', pin."document_type", 'resourceId', pin."document_id"),
        'assetRef', jsonb_build_object('moduleId', pin."asset_module", 'resourceType', pin."asset_type", 'resourceId', pin."asset_id"),
        'classification', pin."classification",
        'form', pin."form",
        'revision', pin."revision")
        ORDER BY pin."position")
      FROM "communications"."intent_document_pins" AS pin
      WHERE pin."tenant_id" = intent."tenant_id" AND pin."intent_id" = intent."intent_id"), '[]'::jsonb)))
  FROM "communications"."message_intents" AS intent
  JOIN "communications"."communication_requests" AS request
    ON request."tenant_id" = intent."tenant_id" AND request."request_id" = intent."request_id"
  WHERE intent."tenant_id" = p_tenant_id AND intent."intent_id" = p_intent_id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION
  "communications"."worker_bind_attempt"(uuid, uuid, uuid, jsonb),
  "communications"."worker_authorize_call"(uuid, uuid, uuid, integer)
FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  "communications"."worker_bind_attempt"(uuid, uuid, uuid, jsonb),
  "communications"."worker_authorize_call"(uuid, uuid, uuid, integer)
TO "ontos_runtime";
