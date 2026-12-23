CREATE OR REPLACE FUNCTION core.carry_over_outbox_completion_debt(p_retiring_revision text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, core
AS $function$
DECLARE
  authority core.application_composition_authority%ROWTYPE;
  stray text;
  message_ids uuid[];
  moved bigint;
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
  -- Resolve the ledger against the message primary key BEFORE moving it. The successor has no
  -- work in the statistics yet: joining on the concatenated work ID after the move made PostgreSQL
  -- scan the entire message history once per transferred job. A UUID is a lookup hint only; the
  -- full work identity, retiring revision and successor subscription must all match.
  SELECT array_agg(m.outbox_message_id), min(w.work_id) FILTER (WHERE m.outbox_message_id IS NULL)
    INTO message_ids, stray
  FROM core.application_composition_durable_work w
  LEFT JOIN core.outbox_messages m
    ON m.outbox_message_id = substring(w.work_id FROM '^outbox:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):')::uuid
   AND m.completion_original_revision = p_retiring_revision AND m.producer_module_key = w.owner_module_key
   AND w.work_id = 'outbox:' || m.outbox_message_id::text || ':' || m.completion_consumer_module_key
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(authority.subscriptions_json) s
     WHERE s->>'producerModuleKey' = m.producer_module_key AND s->>'topic' = m.topic
       AND s->>'consumerModuleKey' = m.completion_consumer_module_key)
  WHERE w.original_revision = p_retiring_revision;
  IF stray IS NOT NULL THEN
    RAISE EXCEPTION 'Durable work % of revision % cannot cross to revision %', stray, p_retiring_revision, authority.revision
      USING ERRCODE = '55000';
  END IF;
  IF message_ids IS NULL THEN RETURN; END IF;

  -- The enrollment trigger requires the new ledger row and the absence of the old one.
  UPDATE core.application_composition_durable_work SET original_revision = authority.revision
    WHERE original_revision = p_retiring_revision;
  GET DIAGNOSTICS moved = ROW_COUNT;
  IF moved <> cardinality(message_ids) THEN
    RAISE EXCEPTION 'Completion ledger changed during handover' USING ERRCODE = '55000';
  END IF;
  UPDATE core.outbox_messages SET completion_original_revision = authority.revision
    WHERE outbox_message_id = ANY(message_ids) AND completion_original_revision = p_retiring_revision;
  GET DIAGNOSTICS moved = ROW_COUNT;
  IF moved <> cardinality(message_ids) THEN
    RAISE EXCEPTION 'Completion messages changed during handover' USING ERRCODE = '55000';
  END IF;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION core.carry_over_outbox_completion_debt(text) FROM PUBLIC, ontos_runtime;
