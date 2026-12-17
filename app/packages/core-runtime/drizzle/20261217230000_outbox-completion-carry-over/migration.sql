-- Completion debt crosses a release with its deliveries. A delivery under a worker key whose descriptor and delivery
-- terms the next release ships unchanged carries over (core-runtime src/outbox/carry-over.ts); when its message
-- carries completion debt of the retiring revision under a subscription whose worker keys are identical in both
-- releases, the debt crosses too, so the next release settles it exactly as the retiring one would have. The
-- publication that promotes the next release moves it in the promote's own transaction.
CREATE OR REPLACE FUNCTION core.enroll_outbox_composition_completion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, core
AS $function$
DECLARE
  authority core.application_composition_authority%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF OLD.completion_original_revision IS NOT NULL THEN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'A completion-bound Outbox Message is immutable evidence' USING ERRCODE = '55000';
      END IF;
      IF ROW(NEW.outbox_message_id, NEW.tenant_id, NEW.domain_event_id, NEW.producer_module_key, NEW.topic,
             NEW.completion_consumer_module_key)
         IS DISTINCT FROM
         ROW(OLD.outbox_message_id, OLD.tenant_id, OLD.domain_event_id, OLD.producer_module_key, OLD.topic,
             OLD.completion_consumer_module_key) THEN
        RAISE EXCEPTION 'Outbox completion identity is immutable' USING ERRCODE = '55000';
      END IF;
      -- The debt's revision changes only when it crosses a release with its deliveries: inside the publication that
      -- holds the exclusive authority lock, to the authority it promoted, following its durable work, which only
      -- core.carry_over_outbox_completion_debt moves.
      IF NEW.completion_original_revision IS DISTINCT FROM OLD.completion_original_revision AND (
           NEW.completion_original_revision IS NULL
           OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid()
               AND l.mode = 'ExclusiveLock' AND l.granted AND l.objsubid = 1
               AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('ontos.application-composition-authority', 0))
           OR NOT EXISTS (
             SELECT 1 FROM core.application_composition_authority a
             WHERE a.authority_key = 'active' AND a.revision = NEW.completion_original_revision AND a.phase = 'active')
           OR NOT EXISTS (
             SELECT 1 FROM core.application_composition_durable_work w
             WHERE w.owner_module_key = NEW.producer_module_key AND w.original_revision = NEW.completion_original_revision
               AND w.work_id = 'outbox:' || NEW.outbox_message_id::text || ':' || NEW.completion_consumer_module_key)
           OR EXISTS (
             SELECT 1 FROM core.application_composition_durable_work w
             WHERE w.owner_module_key = OLD.producer_module_key AND w.original_revision = OLD.completion_original_revision
               AND w.work_id = 'outbox:' || OLD.outbox_message_id::text || ':' || OLD.completion_consumer_module_key)) THEN
        RAISE EXCEPTION 'Outbox completion identity is immutable' USING ERRCODE = '55000';
      END IF;
    ELSIF TG_OP = 'UPDATE' AND ROW(NEW.completion_original_revision, NEW.completion_consumer_module_key)
          IS DISTINCT FROM ROW(OLD.completion_original_revision, OLD.completion_consumer_module_key) THEN
      RAISE EXCEPTION 'Legacy Outbox Messages cannot fabricate an original composition' USING ERRCODE = '55000';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF NEW.completion_original_revision IS NULL AND NEW.completion_consumer_module_key IS NULL THEN RETURN NEW; END IF;
  IF NEW.completion_original_revision IS NULL OR NEW.completion_consumer_module_key IS NULL
     OR NEW.completion_consumer_module_key !~ '^[a-z][a-z0-9]*([.-][a-z0-9]+)*$' THEN
    RAISE EXCEPTION 'Invalid message-bound completion declaration' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('ontos.application-composition-authority', 0));
  SELECT * INTO authority FROM core.application_composition_authority WHERE authority_key = 'active';
  IF NOT FOUND OR authority.revision <> NEW.completion_original_revision
     OR authority.valid_until <= clock_timestamp() OR authority.phase <> 'active'
     OR authority.durable_work_admission <> 'open' THEN
    RAISE EXCEPTION 'Outbox completion admission is unavailable' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM core.domain_events e WHERE e.domain_event_id = NEW.domain_event_id
      AND e.tenant_id = NEW.tenant_id AND e.producer_module_key = NEW.producer_module_key
  ) OR NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(authority.subscriptions_json) s
    WHERE s->>'producerModuleKey' = NEW.producer_module_key AND s->>'topic' = NEW.topic
      AND s->>'consumerModuleKey' = NEW.completion_consumer_module_key
  ) THEN
    RAISE EXCEPTION 'Outbox completion requires an exact registered producer and consumer' USING ERRCODE = '55000';
  END IF;
  PERFORM core.track_application_composition_durable_work(NEW.producer_module_key,
    NEW.completion_original_revision, 'outbox:' || NEW.outbox_message_id::text || ':' || NEW.completion_consumer_module_key, true);
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE FUNCTION core.carry_over_outbox_completion_debt(p_retiring_revision text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, core
AS $function$
DECLARE
  authority core.application_composition_authority%ROWTYPE;
  stray text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid()
      AND l.mode = 'ExclusiveLock' AND l.granted AND l.objsubid = 1
      AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('ontos.application-composition-authority', 0)) THEN
    RAISE EXCEPTION 'Completion debt crosses only inside the publication that holds the exclusive authority lock'
      USING ERRCODE = '55000';
  END IF;
  SELECT * INTO authority FROM core.application_composition_authority WHERE authority_key = 'active';
  IF NOT FOUND OR authority.revision = p_retiring_revision OR authority.phase <> 'active' THEN
    RAISE EXCEPTION 'Completion debt crosses only to the authority that replaced its revision' USING ERRCODE = '55000';
  END IF;
  -- The drain proved every other piece of durable work finished; anything else left here is refused, not moved.
  SELECT w.work_id INTO stray FROM core.application_composition_durable_work w
  WHERE w.original_revision = p_retiring_revision AND NOT EXISTS (
    SELECT 1 FROM core.outbox_messages m
    WHERE m.completion_original_revision = p_retiring_revision AND m.producer_module_key = w.owner_module_key
      AND w.work_id = 'outbox:' || m.outbox_message_id::text || ':' || m.completion_consumer_module_key
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(authority.subscriptions_json) s
        WHERE s->>'producerModuleKey' = m.producer_module_key AND s->>'topic' = m.topic
          AND s->>'consumerModuleKey' = m.completion_consumer_module_key))
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Durable work % of revision % cannot cross to revision %', stray, p_retiring_revision, authority.revision
      USING ERRCODE = '55000';
  END IF;
  -- The durable work first: the message's debt may only follow it (core.enroll_outbox_composition_completion).
  UPDATE core.application_composition_durable_work SET original_revision = authority.revision
    WHERE original_revision = p_retiring_revision;
  UPDATE core.outbox_messages m SET completion_original_revision = authority.revision
  WHERE m.completion_original_revision = p_retiring_revision AND EXISTS (
    SELECT 1 FROM core.application_composition_durable_work w
    WHERE w.original_revision = authority.revision AND w.owner_module_key = m.producer_module_key
      AND w.work_id = 'outbox:' || m.outbox_message_id::text || ':' || m.completion_consumer_module_key);
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION core.carry_over_outbox_completion_debt(text) FROM PUBLIC, ontos_runtime;
