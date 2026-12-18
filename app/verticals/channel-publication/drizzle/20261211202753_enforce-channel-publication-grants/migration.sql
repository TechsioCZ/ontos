-- Typed Drizzle owns the tables, constraints and Tenant policies of the preceding generated migration. This migration
-- is handwritten because Drizzle cannot express it: the deferred configuration pointer, forced row-level security, schema
-- and table privileges, the append-only and transition triggers, and the routines the anonymous public path uses.
-- The runtime role gets no TRUNCATE and no DELETE on a table unless its lifecycle removes rows; UPDATE is granted only on
-- the columns the lifecycle changes, so identity columns stay as inserted. Every trigger and routine pins its search_path.
-- The replay ledger carries no Tenant scope, so it has no RLS; the runtime role may only read, insert and expire rows.
ALTER TABLE "channel_publication"."publication_target" ADD CONSTRAINT "publication_target_configuration_fk" FOREIGN KEY ("tenant_id","id","current_configuration_version") REFERENCES "channel_publication"."configuration_version"("tenant_id","target_id","version") ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
REVOKE ALL ON SCHEMA "channel_publication" FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA "channel_publication" TO "ontos_runtime";
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."gateway_assertion_redemptions" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "channel_publication"."gateway_assertion_redemptions" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."publication_target" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."publication_target" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."publication_target" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("intent_state", "activation_epoch", "current_configuration_version", "invalidation_sequence", "generation_sequence", "version") ON TABLE "channel_publication"."publication_target" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."context_evidence" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."context_evidence" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."context_evidence" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."configuration_version" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."configuration_version" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."configuration_version" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."configuration_entry" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."configuration_entry" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."configuration_entry" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("retired_version") ON TABLE "channel_publication"."configuration_entry" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."intent_event" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."intent_event" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."intent_event" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."recipient_registration_claim" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."recipient_registration_claim" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."recipient_registration_claim" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("state", "released_at", "release_attestation_ref", "attested_by_principal_id") ON TABLE "channel_publication"."recipient_registration_claim" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."publication_item" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."publication_item" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."publication_item" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."recipient_offer_key" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."recipient_offer_key" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."recipient_offer_key" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("state", "released_at") ON TABLE "channel_publication"."recipient_offer_key" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."refresh_schedule" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."refresh_schedule" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."refresh_schedule" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("interval_seconds", "next_due_at", "updated_at", "version") ON TABLE "channel_publication"."refresh_schedule" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."generation_attempt" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."generation_attempt" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."generation_attempt" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("state", "lease_expires_at", "lease_holder", "fencing_token", "finished_at", "failure_reason") ON TABLE "channel_publication"."generation_attempt" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."refresh_intent" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."refresh_intent" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."refresh_intent" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("state", "resolved_at", "satisfied_by_attempt_id") ON TABLE "channel_publication"."refresh_intent" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."source_evidence" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."source_evidence" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."source_evidence" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."publication_revision" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."publication_revision" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."publication_revision" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."revision_evidence" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."revision_evidence" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."revision_evidence" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."revision_artifact" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."revision_artifact" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."revision_artifact" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."artifact_chunk" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."artifact_chunk" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "channel_publication"."artifact_chunk" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."issuance" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."issuance" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."issuance" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."published_revision" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."published_revision" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "channel_publication"."published_revision" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("issuance_id", "previous_revision_id", "revision_id", "activation_epoch", "switched_at") ON TABLE "channel_publication"."published_revision" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."invalidation" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."invalidation" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."invalidation" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."withdrawal" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."withdrawal" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."withdrawal" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("state") ON TABLE "channel_publication"."withdrawal" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."withdrawal_path_effect" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."withdrawal_path_effect" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."withdrawal_path_effect" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("effect", "evidence_ref", "recorded_at") ON TABLE "channel_publication"."withdrawal_path_effect" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."recipient_acknowledgement" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."recipient_acknowledgement" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."recipient_acknowledgement" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."change_signal" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."change_signal" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."change_signal" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("handled_at") ON TABLE "channel_publication"."change_signal" TO "ontos_runtime";
--> statement-breakpoint
ALTER TABLE "channel_publication"."owner_position" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "channel_publication"."owner_position" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "channel_publication"."owner_position" TO "ontos_runtime";
--> statement-breakpoint
GRANT UPDATE ("handled_sequence", "updated_at") ON TABLE "channel_publication"."owner_position" TO "ontos_runtime";
--> statement-breakpoint
-- Facts are never rewritten: no role may update or delete a row of an append-only table, the table owner included.
-- TRUNCATE passes no row trigger, so it is refused by statement, also when it arrives by cascade.
CREATE FUNCTION "channel_publication"."reject_immutable_mutation"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'channel publication facts are append-only' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."reject_immutable_mutation"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "context_evidence_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."context_evidence" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "context_evidence_no_truncate" BEFORE TRUNCATE ON "channel_publication"."context_evidence" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "configuration_version_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."configuration_version" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "configuration_version_no_truncate" BEFORE TRUNCATE ON "channel_publication"."configuration_version" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "intent_event_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."intent_event" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "intent_event_no_truncate" BEFORE TRUNCATE ON "channel_publication"."intent_event" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "publication_item_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."publication_item" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "publication_item_no_truncate" BEFORE TRUNCATE ON "channel_publication"."publication_item" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "source_evidence_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."source_evidence" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "source_evidence_no_truncate" BEFORE TRUNCATE ON "channel_publication"."source_evidence" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "publication_revision_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."publication_revision" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "publication_revision_no_truncate" BEFORE TRUNCATE ON "channel_publication"."publication_revision" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "revision_evidence_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."revision_evidence" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "revision_evidence_no_truncate" BEFORE TRUNCATE ON "channel_publication"."revision_evidence" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "revision_artifact_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."revision_artifact" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "revision_artifact_no_truncate" BEFORE TRUNCATE ON "channel_publication"."revision_artifact" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "issuance_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."issuance" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "issuance_no_truncate" BEFORE TRUNCATE ON "channel_publication"."issuance" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "invalidation_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."invalidation" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "invalidation_no_truncate" BEFORE TRUNCATE ON "channel_publication"."invalidation" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "recipient_acknowledgement_append_only" BEFORE UPDATE OR DELETE ON "channel_publication"."recipient_acknowledgement" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "recipient_acknowledgement_no_truncate" BEFORE TRUNCATE ON "channel_publication"."recipient_acknowledgement" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "publication_target_no_truncate" BEFORE TRUNCATE ON "channel_publication"."publication_target" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "published_revision_no_truncate" BEFORE TRUNCATE ON "channel_publication"."published_revision" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "artifact_chunk_no_truncate" BEFORE TRUNCATE ON "channel_publication"."artifact_chunk" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
CREATE TRIGGER "generation_attempt_no_truncate" BEFORE TRUNCATE ON "channel_publication"."generation_attempt" FOR EACH STATEMENT EXECUTE FUNCTION "channel_publication"."reject_immutable_mutation"();
--> statement-breakpoint
-- Context and identity never change, and the counters, the intent and every lifecycle state only move forward.
CREATE FUNCTION "channel_publication"."publication_target_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.id, NEW.output, NEW.storefront_app_id, NEW.storefront_application_id, NEW.channel, NEW.audience,
      NEW.language, NEW.selling_legal_entity_id, NEW.market_id, NEW.currency, NEW.site_host, NEW.site_path_prefix,
      NEW.identity_key, NEW.public_key_digest, NEW.created_at, NEW.created_by_principal_id)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.output, OLD.storefront_app_id, OLD.storefront_application_id, OLD.channel, OLD.audience,
      OLD.language, OLD.selling_legal_entity_id, OLD.market_id, OLD.currency, OLD.site_host, OLD.site_path_prefix,
      OLD.identity_key, OLD.public_key_digest, OLD.created_at, OLD.created_by_principal_id) THEN
    RAISE EXCEPTION 'a publication target context and identity never change' USING ERRCODE = '55000';
  END IF;
  IF NEW.current_configuration_version < OLD.current_configuration_version
     OR NEW.invalidation_sequence < OLD.invalidation_sequence
     OR NEW.generation_sequence < OLD.generation_sequence
     OR NEW.version < OLD.version THEN
    RAISE EXCEPTION 'publication target counters only move forward' USING ERRCODE = '55000';
  END IF;
  IF NEW.intent_state = OLD.intent_state THEN
    IF NEW.activation_epoch <> OLD.activation_epoch THEN
      RAISE EXCEPTION 'an activation epoch changes only with an activation' USING ERRCODE = '55000';
    END IF;
  ELSIF NOT (
    (OLD.intent_state = 'NEVER_ACTIVATED' AND NEW.intent_state = 'ACTIVE' AND NEW.activation_epoch = OLD.activation_epoch + 1)
    OR (OLD.intent_state = 'ACTIVE' AND NEW.intent_state = 'WITHDRAWN' AND NEW.activation_epoch = OLD.activation_epoch)
    OR (OLD.intent_state = 'WITHDRAWN' AND NEW.intent_state = 'ACTIVE' AND NEW.activation_epoch = OLD.activation_epoch + 1)
  ) THEN
    RAISE EXCEPTION 'this change of publication intent is not allowed' USING ERRCODE = '55000';
  END IF;
  -- Every transition rests on the fact that records it, written first in the same transaction.
  IF NEW.intent_state <> OLD.intent_state THEN
    IF NEW.intent_state = 'ACTIVE' THEN
      IF NOT EXISTS (
        SELECT 1 FROM "channel_publication"."intent_event" AS e
        WHERE e.tenant_id = NEW.tenant_id AND e.target_id = NEW.id AND e.activation_epoch = NEW.activation_epoch
          AND e.kind = ANY (CASE OLD.intent_state WHEN 'NEVER_ACTIVATED' THEN ARRAY['ACTIVATED'] ELSE ARRAY['ACTIVATED', 'RECOVERED'] END)
      ) THEN
        RAISE EXCEPTION 'an activation is recorded as an intent event of its epoch first' USING ERRCODE = '55000';
      END IF;
      IF NEW.output <> 'SITEMAP' AND NOT EXISTS (
        SELECT 1 FROM "channel_publication"."recipient_registration_claim" AS c
        WHERE c.tenant_id = NEW.tenant_id AND c.target_id = NEW.id AND c.state = 'HELD'
      ) THEN
        RAISE EXCEPTION 'a feed is activated only while its registration is held' USING ERRCODE = '55000';
      END IF;
    ELSIF NOT EXISTS (
      SELECT 1 FROM "channel_publication"."withdrawal" AS w
      WHERE w.tenant_id = NEW.tenant_id AND w.target_id = NEW.id AND w.activation_epoch = OLD.activation_epoch
    ) THEN
      RAISE EXCEPTION 'a withdrawal of the epoch is recorded first' USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."publication_target_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "publication_target_guard" BEFORE UPDATE ON "channel_publication"."publication_target" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."publication_target_guard"();
--> statement-breakpoint
-- A configuration entry is retired once; nothing else about it changes.
CREATE FUNCTION "channel_publication"."configuration_entry_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.retired_version IS NOT NULL
     OR NEW.retired_version IS NULL
     OR (NEW.tenant_id, NEW.id, NEW.target_id, NEW.kind, NEW.subject_key, NEW.value, NEW.introduced_version)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.id, OLD.target_id, OLD.kind, OLD.subject_key, OLD.value, OLD.introduced_version) THEN
    RAISE EXCEPTION 'a configuration entry is only retired, and only once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."configuration_entry_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "configuration_entry_guard" BEFORE UPDATE ON "channel_publication"."configuration_entry" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."configuration_entry_guard"();
--> statement-breakpoint
-- A registration claim and an offer key are held and then released, never held again or edited. A release needs the
-- operator attestation, which the table constraint requires together with the state.
CREATE FUNCTION "channel_publication"."recipient_registration_claim_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.state <> 'HELD' OR NEW.state <> 'RELEASED'
     OR (NEW.tenant_id, NEW.id, NEW.target_id, NEW.output, NEW.account_key, NEW.source_key, NEW.feed_label, NEW.target_country, NEW.held_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.id, OLD.target_id, OLD.output, OLD.account_key, OLD.source_key, OLD.feed_label, OLD.target_country, OLD.held_at) THEN
    RAISE EXCEPTION 'a registration claim is only released, and only once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."recipient_registration_claim_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "recipient_registration_claim_guard" BEFORE UPDATE ON "channel_publication"."recipient_registration_claim" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."recipient_registration_claim_guard"();
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."recipient_offer_key_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.state <> 'HELD' OR NEW.state <> 'RELEASED'
     OR (NEW.tenant_id, NEW.id, NEW.target_id, NEW.item_id, NEW.namespace, NEW.external_id, NEW.held_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.id, OLD.target_id, OLD.item_id, OLD.namespace, OLD.external_id, OLD.held_at) THEN
    RAISE EXCEPTION 'an offer key is only released, and only once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."recipient_offer_key_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "recipient_offer_key_guard" BEFORE UPDATE ON "channel_publication"."recipient_offer_key" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."recipient_offer_key_guard"();
--> statement-breakpoint
-- The schedule moves forward and keeps its target.
CREATE FUNCTION "channel_publication"."refresh_schedule_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.version < OLD.version OR (NEW.tenant_id, NEW.target_id) IS DISTINCT FROM (OLD.tenant_id, OLD.target_id) THEN
    RAISE EXCEPTION 'a refresh schedule only moves forward' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."refresh_schedule_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "refresh_schedule_guard" BEFORE UPDATE ON "channel_publication"."refresh_schedule" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."refresh_schedule_guard"();
--> statement-breakpoint
-- An attempt takes the next generation sequence of its target in the insert itself, so two writers never share one,
-- and may only be started for the target's active epoch and effective configuration.
CREATE FUNCTION "channel_publication"."generation_attempt_start"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  target_row "channel_publication"."publication_target"%ROWTYPE;
BEGIN
  UPDATE "channel_publication"."publication_target" AS t
     SET generation_sequence = NEW.generation_sequence
   WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.target_id
     AND t.generation_sequence = NEW.generation_sequence - 1
  RETURNING t.* INTO target_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a generation attempt takes the next sequence of its target' USING ERRCODE = '55000';
  END IF;
  IF target_row.intent_state <> 'ACTIVE'
     OR target_row.activation_epoch <> NEW.activation_epoch
     OR target_row.current_configuration_version <> NEW.configuration_version
     OR NEW.invalidation_sequence_seen > target_row.invalidation_sequence THEN
    RAISE EXCEPTION 'a generation attempt is built for the active epoch and effective configuration' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."generation_attempt_start"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "generation_attempt_start" BEFORE INSERT ON "channel_publication"."generation_attempt" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."generation_attempt_start"();
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."generation_attempt_guard"()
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
  IF OLD.state NOT IN ('RUNNING', 'UNKNOWN') AND (NEW.state, NEW.finished_at, NEW.failure_reason) IS DISTINCT FROM (OLD.state, OLD.finished_at, OLD.failure_reason) THEN
    RAISE EXCEPTION 'a finished generation attempt is not changed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."generation_attempt_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "generation_attempt_guard" BEFORE UPDATE ON "channel_publication"."generation_attempt" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."generation_attempt_guard"();
--> statement-breakpoint
-- A refresh request ends satisfied or rejected, or stays unresolved until it is verified; a resolved one is final.
CREATE FUNCTION "channel_publication"."refresh_intent_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.id, NEW.target_id, NEW.kind, NEW.business_intent_key, NEW.activation_epoch, NEW.requested_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.target_id, OLD.kind, OLD.business_intent_key, OLD.activation_epoch, OLD.requested_at) THEN
    RAISE EXCEPTION 'a refresh intent keeps what was requested' USING ERRCODE = '55000';
  END IF;
  IF NEW.state <> OLD.state AND NOT (
    (OLD.state = 'REQUESTED' AND NEW.state IN ('SATISFIED', 'REJECTED', 'UNRESOLVED'))
    OR (OLD.state = 'UNRESOLVED' AND NEW.state IN ('SATISFIED', 'REJECTED'))
  ) THEN
    RAISE EXCEPTION 'a refresh intent state only moves forward' USING ERRCODE = '55000';
  END IF;
  IF OLD.state IN ('SATISFIED', 'REJECTED') THEN
    RAISE EXCEPTION 'a resolved refresh intent is final' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."refresh_intent_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "refresh_intent_guard" BEFORE UPDATE ON "channel_publication"."refresh_intent" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."refresh_intent_guard"();
--> statement-breakpoint
-- A revision is built by a completed attempt and rests on completeness evidence of that same attempt.
CREATE FUNCTION "channel_publication"."publication_revision_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "channel_publication"."generation_attempt" AS a
    WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.attempt_id AND a.state = 'COMPLETED'
  ) THEN
    RAISE EXCEPTION 'a revision is built by a completed attempt' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "channel_publication"."source_evidence" AS e
    WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.completeness_evidence_id AND e.attempt_id = NEW.attempt_id
      AND e.role = 'COMPLETENESS' AND e.completeness = 'COMPLETE'
  ) THEN
    RAISE EXCEPTION 'a revision rests on completeness evidence of its own attempt' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."publication_revision_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "publication_revision_guard" BEFORE INSERT ON "channel_publication"."publication_revision" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."publication_revision_guard"();
--> statement-breakpoint
-- An invalidation takes the next sequence of its target in the insert itself.
CREATE FUNCTION "channel_publication"."invalidation_sequence_assign"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE "channel_publication"."publication_target" AS t
     SET invalidation_sequence = NEW.sequence
   WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.target_id AND t.invalidation_sequence = NEW.sequence - 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'an invalidation takes the next sequence of its target' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."invalidation_sequence_assign"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "invalidation_sequence_assign" BEFORE INSERT ON "channel_publication"."invalidation" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."invalidation_sequence_assign"();
--> statement-breakpoint
-- A withdrawal and its path effects only move toward proven.
CREATE FUNCTION "channel_publication"."withdrawal_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.id, NEW.target_id, NEW.activation_epoch, NEW.business_intent_key)
     IS DISTINCT FROM (OLD.tenant_id, OLD.id, OLD.target_id, OLD.activation_epoch, OLD.business_intent_key)
     OR (OLD.state = 'ACCEPTED' AND NEW.state NOT IN ('ACCEPTED', 'PARTIALLY_VERIFIED', 'COMPLETE'))
     OR (OLD.state = 'PARTIALLY_VERIFIED' AND NEW.state NOT IN ('PARTIALLY_VERIFIED', 'COMPLETE'))
     OR (OLD.state = 'COMPLETE' AND NEW.state <> 'COMPLETE') THEN
    RAISE EXCEPTION 'a withdrawal only moves toward complete' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."withdrawal_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "withdrawal_guard" BEFORE UPDATE ON "channel_publication"."withdrawal" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."withdrawal_guard"();
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."withdrawal_path_effect_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.withdrawal_id, NEW.path) IS DISTINCT FROM (OLD.tenant_id, OLD.withdrawal_id, OLD.path)
     OR (OLD.effect = 'PROVEN_STOPPED' AND NEW.effect <> 'PROVEN_STOPPED') THEN
    RAISE EXCEPTION 'a proven withdrawal path stays proven' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."withdrawal_path_effect_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "withdrawal_path_effect_guard" BEFORE UPDATE ON "channel_publication"."withdrawal_path_effect" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."withdrawal_path_effect_guard"();
--> statement-breakpoint
-- An activation or withdrawal event names the epoch its target stands at or moves to; a withdrawal names the epoch it
-- ends and only an activated or withdrawn target has one.
CREATE FUNCTION "channel_publication"."intent_event_bind"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t "channel_publication"."publication_target"%ROWTYPE;
BEGIN
  SELECT * INTO t FROM "channel_publication"."publication_target" AS x WHERE x.tenant_id = NEW.tenant_id AND x.id = NEW.target_id;
  IF NEW.kind = 'WITHDRAWN' THEN
    IF t.intent_state NOT IN ('ACTIVE', 'WITHDRAWN') OR NEW.activation_epoch <> t.activation_epoch THEN
      RAISE EXCEPTION 'a withdrawal event names the epoch its target stands at' USING ERRCODE = '55000';
    END IF;
  ELSIF NOT (
    (t.intent_state <> 'ACTIVE' AND NEW.activation_epoch = t.activation_epoch + 1)
    OR (t.intent_state = 'ACTIVE' AND NEW.activation_epoch = t.activation_epoch)
  ) THEN
    RAISE EXCEPTION 'an activation event names the epoch it opens' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."intent_event_bind"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "intent_event_bind" BEFORE INSERT ON "channel_publication"."intent_event" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."intent_event_bind"();
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."withdrawal_bind"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "channel_publication"."publication_target" AS t
    WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.target_id
      AND t.intent_state IN ('ACTIVE', 'WITHDRAWN') AND t.activation_epoch = NEW.activation_epoch
  ) THEN
    RAISE EXCEPTION 'a withdrawal names the epoch its target stands at' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."withdrawal_bind"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "withdrawal_bind" BEFORE INSERT ON "channel_publication"."withdrawal" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."withdrawal_bind"();
--> statement-breakpoint
-- The evidence and the artifacts of a revision are closed once it is issued, and evidence belongs to the attempt that
-- built the revision.
CREATE FUNCTION "channel_publication"."revision_evidence_bind"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM "channel_publication"."publication_revision" AS r
    JOIN "channel_publication"."source_evidence" AS e ON e.tenant_id = r.tenant_id AND e.attempt_id = r.attempt_id
    WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.revision_id AND e.id = NEW.evidence_id
  ) THEN
    RAISE EXCEPTION 'revision evidence belongs to the attempt that built the revision' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM "channel_publication"."issuance" AS i WHERE i.tenant_id = NEW.tenant_id AND i.revision_id = NEW.revision_id) THEN
    RAISE EXCEPTION 'the evidence of an issued revision is closed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."revision_evidence_bind"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "revision_evidence_bind" BEFORE INSERT ON "channel_publication"."revision_evidence" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."revision_evidence_bind"();
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."revision_artifact_bind"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "channel_publication"."issuance" AS i WHERE i.tenant_id = NEW.tenant_id AND i.revision_id = NEW.revision_id) THEN
    RAISE EXCEPTION 'the artifacts of an issued revision are closed' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."revision_artifact_bind"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "revision_artifact_bind" BEFORE INSERT ON "channel_publication"."revision_artifact" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."revision_artifact_bind"();
--> statement-breakpoint
-- The canonical key of the domain (`canonicalKey`): each component percent-encoded as `encodeURIComponent` does, joined
-- by `|`. The offer key namespace is checked against it, so a key can never be held in a namespace its target's
-- registration does not name. The trigger runs as the runtime role, which therefore may execute it.
CREATE FUNCTION "channel_publication"."canonical_key"(p_components text[])
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  result text := '';
  component text;
  encoded bytea;
  position integer;
  octet integer;
  first boolean := true;
BEGIN
  FOREACH component IN ARRAY p_components LOOP
    IF NOT first THEN
      result := result || '|';
    END IF;
    first := false;
    encoded := convert_to(component, 'UTF8');
    FOR position IN 0 .. length(encoded) - 1 LOOP
      octet := get_byte(encoded, position);
      IF (octet BETWEEN 48 AND 57) OR (octet BETWEEN 65 AND 90) OR (octet BETWEEN 97 AND 122)
         OR octet IN (45, 95, 46, 33, 126, 42, 39, 40, 41) THEN
        result := result || chr(octet);
      ELSE
        result := result || '%' || upper(lpad(to_hex(octet), 2, '0'));
      END IF;
    END LOOP;
  END LOOP;
  RETURN result;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."canonical_key"(text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "channel_publication"."canonical_key"(text[]) TO "ontos_runtime";
--> statement-breakpoint
-- An offer key belongs to an offer item of a feed target and is held in exactly the namespace the target's held
-- registration names: the account for the Czech comparison shops, the account, the language and the feed label for
-- Google. Keys are unique per Tenant, which is the scope of a recipient account.
CREATE FUNCTION "channel_publication"."recipient_offer_key_bind"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  item_kind text;
  t "channel_publication"."publication_target"%ROWTYPE;
  c "channel_publication"."recipient_registration_claim"%ROWTYPE;
  expected text;
BEGIN
  SELECT i.kind INTO item_kind FROM "channel_publication"."publication_item" AS i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.item_id AND i.target_id = NEW.target_id;
  IF item_kind IS DISTINCT FROM 'OFFER' THEN
    RAISE EXCEPTION 'an offer key belongs to an offer item' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO t FROM "channel_publication"."publication_target" AS x WHERE x.tenant_id = NEW.tenant_id AND x.id = NEW.target_id;
  SELECT * INTO c FROM "channel_publication"."recipient_registration_claim" AS x
   WHERE x.tenant_id = NEW.tenant_id AND x.target_id = NEW.target_id AND x.state = 'HELD';
  IF c.id IS NULL THEN
    RAISE EXCEPTION 'an offer key is held under the held registration of its target' USING ERRCODE = '55000';
  END IF;
  expected := CASE WHEN t.output = 'GOOGLE_MERCHANT'
    THEN "channel_publication"."canonical_key"(ARRAY[c.account_key, t.language, coalesce(c.feed_label, '')])
    ELSE "channel_publication"."canonical_key"(ARRAY[c.account_key]) END;
  IF NEW.namespace <> expected THEN
    RAISE EXCEPTION 'an offer key is held in the namespace of its registration' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."recipient_offer_key_bind"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "recipient_offer_key_bind" BEFORE INSERT ON "channel_publication"."recipient_offer_key" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."recipient_offer_key_bind"();
--> statement-breakpoint
-- A change signal is handled once, and the position of an owner only moves forward.
CREATE FUNCTION "channel_publication"."change_signal_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.handled_at IS NOT NULL OR NEW.handled_at IS NULL
     OR (NEW.tenant_id, NEW.id, NEW.owner, NEW.storefront_application_id, NEW.scope_kind, NEW.item_key, NEW.owner_position, NEW.signal_sequence)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.id, OLD.owner, OLD.storefront_application_id, OLD.scope_kind, OLD.item_key, OLD.owner_position, OLD.signal_sequence) THEN
    RAISE EXCEPTION 'a change signal is only handled, and only once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."change_signal_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "change_signal_guard" BEFORE UPDATE ON "channel_publication"."change_signal" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."change_signal_guard"();
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."owner_position_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.handled_sequence < OLD.handled_sequence
     OR (NEW.tenant_id, NEW.owner, NEW.storefront_application_id) IS DISTINCT FROM (OLD.tenant_id, OLD.owner, OLD.storefront_application_id) THEN
    RAISE EXCEPTION 'an owner position only moves forward' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."owner_position_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "owner_position_guard" BEFORE UPDATE ON "channel_publication"."owner_position" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."owner_position_guard"();
--> statement-breakpoint
-- The one rule that makes a revision the published one, as a function so the trigger and the tests share it. It lists
-- every refusal with the vocabulary of the domain decision `decideSwitch`: nothing publishes a candidate that is
-- unfinished, built for another epoch or configuration, older than a known invalidation, past its evidence bound, older
-- than what is published, unregistered, without its complete bytes, or built against a published revision that is no
-- longer the current one. The domain's NOT_VALIDATED, COMPLETENESS_NOT_ESTABLISHED and CONTEXT_NOT_VERIFIED have no
-- database counterpart on purpose: a revision row exists only after validation and only on the complete evidence of its
-- own attempt (publication_revision_guard and its completeness key), and the context is verified before an attempt starts.
-- The function is invoked by the runtime role inside the pointer trigger, so the runtime role may execute it.
CREATE FUNCTION "channel_publication"."switch_refusals"(p_tenant_id uuid, p_target_id uuid, p_revision_id uuid, p_expected_previous uuid)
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
  IF t.intent_state <> 'ACTIVE' THEN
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
REVOKE ALL ON FUNCTION "channel_publication"."switch_refusals"(uuid, uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "channel_publication"."switch_refusals"(uuid, uuid, uuid, uuid) TO "ontos_runtime";
--> statement-breakpoint
-- The pointer is the issued state. It is set or switched only when every condition of the switch holds in the same
-- statement, and removed only for a withdrawn target.
CREATE FUNCTION "channel_publication"."published_revision_switch"()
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
  IF NEW.previous_revision_id IS DISTINCT FROM expected THEN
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
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."published_revision_switch"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "published_revision_switch" BEFORE INSERT OR UPDATE ON "channel_publication"."published_revision" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."published_revision_switch"();
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."published_revision_removal"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "channel_publication"."publication_target" AS t
    WHERE t.tenant_id = OLD.tenant_id AND t.id = OLD.target_id AND t.intent_state = 'WITHDRAWN'
  ) THEN
    RAISE EXCEPTION 'an issued document is removed only by withdrawing its target' USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."published_revision_removal"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "published_revision_removal" BEFORE DELETE ON "channel_publication"."published_revision" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."published_revision_removal"();
--> statement-breakpoint
-- Bytes exist for the published revision and for one in-flight candidate only. A chunk is never rewritten, and the
-- published revision keeps its bytes until the pointer moved or the target was withdrawn.
CREATE FUNCTION "channel_publication"."artifact_chunk_guard"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  declared_count integer;
  published uuid;
BEGIN
  -- Writers of one target are serialized on its row, so two candidates can never both pass the rule below.
  PERFORM 1 FROM "channel_publication"."publication_target" AS t
   WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.target_id FOR NO KEY UPDATE;
  IF EXISTS (
    SELECT 1 FROM "channel_publication"."issuance" AS i WHERE i.tenant_id = NEW.tenant_id AND i.revision_id = NEW.revision_id
  ) THEN
    RAISE EXCEPTION 'the bytes of an issued revision are closed' USING ERRCODE = '55000';
  END IF;
  SELECT a.chunk_count INTO declared_count FROM "channel_publication"."revision_artifact" AS a
   WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.artifact_id;
  IF NEW.chunk_number >= declared_count THEN
    RAISE EXCEPTION 'a chunk lies within the chunk count its artifact declares' USING ERRCODE = '55000';
  END IF;
  SELECT p.revision_id INTO published FROM "channel_publication"."published_revision" AS p
   WHERE p.tenant_id = NEW.tenant_id AND p.target_id = NEW.target_id;
  IF NEW.revision_id IS DISTINCT FROM published AND EXISTS (
    SELECT 1 FROM "channel_publication"."artifact_chunk" AS c
    WHERE c.tenant_id = NEW.tenant_id AND c.target_id = NEW.target_id AND c.revision_id <> NEW.revision_id
      AND c.revision_id IS DISTINCT FROM published
  ) THEN
    RAISE EXCEPTION 'only the published revision and one candidate keep bytes' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."artifact_chunk_guard"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "artifact_chunk_guard" BEFORE INSERT ON "channel_publication"."artifact_chunk" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."artifact_chunk_guard"();
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."artifact_chunk_immutable"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'a stored chunk is never rewritten' USING ERRCODE = '55000';
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."artifact_chunk_immutable"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "artifact_chunk_immutable" BEFORE UPDATE ON "channel_publication"."artifact_chunk" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."artifact_chunk_immutable"();
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."artifact_chunk_removal"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "channel_publication"."published_revision" AS p
    WHERE p.tenant_id = OLD.tenant_id AND p.target_id = OLD.target_id AND p.revision_id = OLD.revision_id
  ) THEN
    RAISE EXCEPTION 'the published revision keeps its bytes' USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."artifact_chunk_removal"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "artifact_chunk_removal" BEFORE DELETE ON "channel_publication"."artifact_chunk" FOR EACH ROW EXECUTE FUNCTION "channel_publication"."artifact_chunk_removal"();
--> statement-breakpoint
-- The public path. A fetcher is anonymous and its Tenant is not known before the key is resolved, so persistence is
-- reached only through these SECURITY DEFINER routines: they refuse inside an operational scope, pin their search_path,
-- hash the key themselves and answer only for the published revision of an active target. The tables carry forced row
-- level security and give the runtime role no way to read another Tenant's rows. The routine owner reads through its own
-- SELECT policies, which exist for it alone.
CREATE FUNCTION "channel_publication"."assert_no_operational_scope"()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF coalesce(current_setting('ontos.tenant_id', true), '') <> ''
     OR coalesce(current_setting('ontos.legal_entity_id', true), '') <> '' THEN
    RAISE EXCEPTION 'public document routines run without an operational scope' USING ERRCODE = '42501';
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."assert_no_operational_scope"() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."public_serving_decision"(p_digest bytea)
RETURNS TABLE(tenant_id uuid, target_id uuid, revision_id uuid, serve boolean, reason text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t "channel_publication"."publication_target"%ROWTYPE;
  p "channel_publication"."published_revision"%ROWTYPE;
  r "channel_publication"."publication_revision"%ROWTYPE;
BEGIN
  SELECT * INTO t FROM "channel_publication"."publication_target" AS x WHERE x.public_key_digest = p_digest;
  IF t.id IS NULL THEN
    RETURN;
  END IF;
  -- A withdrawn target is known and gone, which is not the same as a document that is not issued yet.
  IF t.intent_state = 'WITHDRAWN' THEN
    RETURN QUERY SELECT t.tenant_id, t.id, NULL::uuid, false, 'WITHDRAWN'::text;
    RETURN;
  END IF;
  SELECT * INTO p FROM "channel_publication"."published_revision" AS x WHERE x.tenant_id = t.tenant_id AND x.target_id = t.id;
  IF p.target_id IS NULL THEN
    RETURN QUERY SELECT t.tenant_id, t.id, NULL::uuid, false, 'NOT_ISSUED'::text;
    RETURN;
  END IF;
  SELECT * INTO r FROM "channel_publication"."publication_revision" AS x WHERE x.tenant_id = p.tenant_id AND x.id = p.revision_id;
  IF t.intent_state <> 'ACTIVE' OR t.activation_epoch <> p.activation_epoch THEN
    RETURN QUERY SELECT t.tenant_id, t.id, p.revision_id, false, 'NOT_ACTIVE'::text;
  ELSIF r.invalidation_sequence_seen < t.invalidation_sequence THEN
    RETURN QUERY SELECT t.tenant_id, t.id, p.revision_id, false, 'INVALIDATED'::text;
  ELSIF r.valid_until IS NOT NULL AND r.valid_until <= clock_timestamp() THEN
    RETURN QUERY SELECT t.tenant_id, t.id, p.revision_id, false, 'EVIDENCE_EXPIRED'::text;
  ELSE
    RETURN QUERY SELECT t.tenant_id, t.id, p.revision_id, true, NULL::text;
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."public_serving_decision"(bytea) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."find_public_document"(p_public_key text, p_artifact_name text DEFAULT NULL)
RETURNS TABLE(tenant_id uuid, target_id uuid, revision_id uuid, serve boolean, reason text, artifact_id uuid, artifact_name text, byte_length bigint, chunk_count integer, sha256 bytea, valid_until timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  d record;
BEGIN
  PERFORM "channel_publication"."assert_no_operational_scope"();
  IF p_public_key IS NULL OR p_public_key !~ '^[A-Za-z0-9_-]{32,128}$' THEN
    RETURN;
  END IF;
  SELECT * INTO d FROM "channel_publication"."public_serving_decision"(sha256(convert_to(p_public_key, 'UTF8')));
  IF d.target_id IS NULL THEN
    RETURN;
  END IF;
  IF NOT d.serve THEN
    RETURN QUERY SELECT d.tenant_id, d.target_id, d.revision_id, false, d.reason, NULL::uuid, NULL::text, NULL::bigint, NULL::integer, NULL::bytea, NULL::timestamptz;
    RETURN;
  END IF;
  RETURN QUERY
    SELECT d.tenant_id, d.target_id, d.revision_id, true, NULL::text, a.id, a.name, a.byte_length, a.chunk_count, a.sha256, r.valid_until
    FROM "channel_publication"."revision_artifact" AS a
    JOIN "channel_publication"."publication_revision" AS r ON r.tenant_id = a.tenant_id AND r.id = a.revision_id
    WHERE a.tenant_id = d.tenant_id AND a.revision_id = d.revision_id
      AND CASE WHEN p_artifact_name IS NULL THEN a.is_primary ELSE a.name = p_artifact_name END;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION "channel_publication"."read_public_document_chunk"(p_public_key text, p_revision_id uuid, p_artifact_id uuid, p_chunk_number integer)
RETURNS TABLE(bytes bytea)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  d record;
BEGIN
  PERFORM "channel_publication"."assert_no_operational_scope"();
  IF p_public_key IS NULL OR p_public_key !~ '^[A-Za-z0-9_-]{32,128}$' THEN
    RETURN;
  END IF;
  SELECT * INTO d FROM "channel_publication"."public_serving_decision"(sha256(convert_to(p_public_key, 'UTF8')));
  IF d.target_id IS NULL OR NOT d.serve OR d.revision_id IS DISTINCT FROM p_revision_id THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT c.bytes
    FROM "channel_publication"."artifact_chunk" AS c
    WHERE c.tenant_id = d.tenant_id AND c.target_id = d.target_id AND c.revision_id = d.revision_id
      AND c.artifact_id = p_artifact_id AND c.chunk_number = p_chunk_number;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."find_public_document"(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "channel_publication"."find_public_document"(text, text) TO "ontos_runtime";
--> statement-breakpoint
REVOKE ALL ON FUNCTION "channel_publication"."read_public_document_chunk"(text, uuid, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "channel_publication"."read_public_document_chunk"(text, uuid, uuid, integer) TO "ontos_runtime";
--> statement-breakpoint
-- The routine owner reads the tables the public path needs through policies that exist for it alone. Forced row
-- level security applies to an owner that is not a superuser, so without them the routines would see nothing.
DO $$
DECLARE
  routine_owner text := current_user;
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['publication_target', 'published_revision', 'publication_revision', 'revision_artifact', 'artifact_chunk']
  LOOP
    EXECUTE format('CREATE POLICY %I ON "channel_publication".%I FOR SELECT TO %I USING (true)', table_name || '_public_routines_select', table_name, routine_owner);
  END LOOP;
END;
$$;
