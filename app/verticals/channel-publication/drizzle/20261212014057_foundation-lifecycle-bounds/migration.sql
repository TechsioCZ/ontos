-- A target is created in the one state its lifecycle starts from: a sitemap exists active in its first epoch, a feed
-- exists never activated in epoch zero, and every counter starts at its beginning. The guard on UPDATE only judges a
-- change, so without this a runtime caller could insert a feed already active at epoch 99 with no activation event and
-- no held registration, or a withdrawn target that claims a generation sequence it never produced. A combination that
-- no target may hold at all (an unknown output, a sitemap without a host) is still refused by its CHECK; this trigger
-- only fixes where a valid target begins.
CREATE FUNCTION "channel_publication"."publication_target_start"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.intent_state IS DISTINCT FROM (CASE WHEN NEW.output = 'SITEMAP' THEN 'ACTIVE' ELSE 'NEVER_ACTIVATED' END)
     OR NEW.activation_epoch IS DISTINCT FROM (CASE WHEN NEW.output = 'SITEMAP' THEN 1 ELSE 0 END)
     OR NEW.generation_sequence <> 0 OR NEW.invalidation_sequence <> 0
     OR NEW.current_configuration_version <> 1 OR NEW.version <> 1 THEN
    RAISE EXCEPTION 'a publication target starts in its initial state' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."publication_target_start"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "publication_target_start" BEFORE INSERT ON "channel_publication"."publication_target" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."publication_target_start"();
--> statement-breakpoint
-- The switch rule of the foundation, with one more fact it reads: a withdrawal recorded for the target's current epoch
-- ends the epoch even while the target row still says ACTIVE. The withdrawal Action writes the row, the event and the
-- target change in one transaction, so the two never differ for a committed reader; this closes the case of a caller
-- that commits the withdrawal row alone, and states it with the reason the domain already has (`TARGET_NOT_ACTIVE`).
-- The rest of the body is unchanged.
CREATE OR REPLACE FUNCTION "channel_publication"."switch_refusals"(p_tenant_id uuid, p_target_id uuid, p_revision_id uuid, p_expected_previous uuid)
RETURNS text[]
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t "channel_publication"."publication_target"%ROWTYPE;
  r "channel_publication"."publication_revision"%ROWTYPE;
  current_pointer "channel_publication"."published_revision"%ROWTYPE;
  published_sequence bigint;
  reasons text[] := ARRAY[]::text[];
BEGIN
  SELECT * INTO t FROM "channel_publication"."publication_target" WHERE tenant_id = p_tenant_id AND id = p_target_id;
  SELECT * INTO r FROM "channel_publication"."publication_revision" WHERE tenant_id = p_tenant_id AND id = p_revision_id AND target_id = p_target_id;
  IF t.id IS NULL OR r.id IS NULL THEN
    RETURN ARRAY['REVISION_UNKNOWN'];
  END IF;
  SELECT * INTO current_pointer FROM "channel_publication"."published_revision" WHERE tenant_id = p_tenant_id AND target_id = p_target_id;
  IF t.intent_state <> 'ACTIVE' OR EXISTS (
    SELECT 1 FROM "channel_publication"."withdrawal" AS w
    WHERE w.tenant_id = t.tenant_id AND w.target_id = t.id AND w.activation_epoch = t.activation_epoch
  ) THEN
    reasons := reasons || 'TARGET_NOT_ACTIVE'::text;
  ELSIF t.activation_epoch <> r.activation_epoch THEN
    reasons := reasons || 'ACTIVATION_EPOCH_CHANGED'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "channel_publication"."generation_attempt" AS a WHERE a.tenant_id = r.tenant_id AND a.id = r.attempt_id AND a.state = 'COMPLETED') THEN
    reasons := reasons || 'NOT_COMPLETED'::text;
  END IF;
  IF r.configuration_version <> t.current_configuration_version THEN
    reasons := reasons || 'CONFIGURATION_SUPERSEDED'::text;
  END IF;
  IF r.invalidation_sequence_seen < t.invalidation_sequence THEN
    reasons := reasons || 'INVALIDATED_AFTER_EVIDENCE'::text;
  END IF;
  IF r.valid_until IS NOT NULL AND r.valid_until <= clock_timestamp() THEN
    reasons := reasons || 'EVIDENCE_EXPIRED'::text;
  END IF;
  -- The bytes are whole: one primary artifact, and every artifact holds exactly its declared chunks and length. Chunk
  -- numbers lie below the declared count and are unique, so an equal count means chunks 0 .. n-1.
  IF NOT EXISTS (
    SELECT 1 FROM "channel_publication"."revision_artifact" AS a
    WHERE a.tenant_id = r.tenant_id AND a.revision_id = r.id AND a.is_primary
  ) OR EXISTS (
    SELECT 1 FROM "channel_publication"."revision_artifact" AS a
    WHERE a.tenant_id = r.tenant_id AND a.revision_id = r.id
      AND (SELECT count(*) FROM "channel_publication"."artifact_chunk" AS c WHERE c.tenant_id = a.tenant_id AND c.artifact_id = a.id) <> a.chunk_count
  ) OR EXISTS (
    SELECT 1 FROM "channel_publication"."revision_artifact" AS a
    WHERE a.tenant_id = r.tenant_id AND a.revision_id = r.id
      AND (SELECT coalesce(sum(octet_length(c.bytes)), 0) FROM "channel_publication"."artifact_chunk" AS c WHERE c.tenant_id = a.tenant_id AND c.artifact_id = a.id) <> a.byte_length
  ) THEN
    reasons := reasons || 'ARTIFACTS_INCOMPLETE'::text;
  END IF;
  IF t.output <> 'SITEMAP' AND NOT EXISTS (
    SELECT 1 FROM "channel_publication"."recipient_registration_claim" AS c
    WHERE c.tenant_id = t.tenant_id AND c.target_id = t.id AND c.state = 'HELD'
  ) THEN
    reasons := reasons || 'REGISTRATION_NOT_HELD'::text;
  END IF;
  IF current_pointer.target_id IS NOT NULL THEN
    SELECT generation_sequence INTO published_sequence FROM "channel_publication"."publication_revision"
     WHERE tenant_id = p_tenant_id AND id = current_pointer.revision_id;
    IF r.generation_sequence <= published_sequence THEN
      reasons := reasons || 'OLDER_THAN_PUBLISHED'::text;
    END IF;
  END IF;
  IF p_expected_previous IS DISTINCT FROM current_pointer.revision_id THEN
    reasons := reasons || 'PUBLISHED_REVISION_CHANGED'::text;
  END IF;
  RETURN reasons;
END;
$$;
--> statement-breakpoint
-- The pointer trigger of the foundation. `switch_refusals` already compares the caller's expected previous revision
-- with the pointer it reads, and that pointer is the OLD row on an UPDATE, so the trigger's own comparison named
-- `PUBLISHED_REVISION_CHANGED` a second time. It is kept as a guard for the case the function cannot see (an INSERT that
-- names a previous revision) and adds the reason only when the function did not state it, so the message lists each
-- reason once.
CREATE OR REPLACE FUNCTION "channel_publication"."published_revision_switch"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  refusals text[];
  expected uuid;
BEGIN
  -- The target row is locked first: a concurrent withdrawal or activation commits before the switch is judged, and
  -- a judged switch commits before the next one is judged.
  PERFORM 1 FROM "channel_publication"."publication_target" AS t
   WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.target_id FOR NO KEY UPDATE;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.tenant_id, NEW.target_id) IS DISTINCT FROM (OLD.tenant_id, OLD.target_id) THEN
      RAISE EXCEPTION 'a published pointer keeps its target' USING ERRCODE = '55000';
    END IF;
    expected := OLD.revision_id;
  END IF;
  refusals := "channel_publication"."switch_refusals"(NEW.tenant_id, NEW.target_id, NEW.revision_id, NEW.previous_revision_id);
  IF NEW.previous_revision_id IS DISTINCT FROM expected AND NOT ('PUBLISHED_REVISION_CHANGED' = ANY (refusals)) THEN
    refusals := refusals || 'PUBLISHED_REVISION_CHANGED'::text;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM "channel_publication"."publication_revision" AS r
    JOIN "channel_publication"."issuance" AS i ON i.tenant_id = r.tenant_id AND i.revision_id = r.id
    WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.revision_id AND i.id = NEW.issuance_id
      AND r.activation_epoch = NEW.activation_epoch AND i.activation_epoch = NEW.activation_epoch
      AND i.previous_revision_id IS NOT DISTINCT FROM NEW.previous_revision_id
  ) THEN
    refusals := refusals || 'ISSUANCE_MISMATCH'::text;
  END IF;
  IF cardinality(refusals) > 0 THEN
    RAISE EXCEPTION '%', array_to_string(refusals, ',') USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
