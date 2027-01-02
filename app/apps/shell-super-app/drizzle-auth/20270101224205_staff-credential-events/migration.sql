-- Lock in the order of every application transaction (api/auth/db/credential-sessions.ts) and before any change, so
-- neither side waits for the other. This mode admits reads: signed-in people keep working, and sign-ins wait at most
-- this long. On a busy database the migration gives up with 55P03, rolled back whole; the migrator then tries again.
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
LOCK TABLE auth.account, auth.session IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
ALTER TABLE "auth"."staff_security_events" ADD COLUMN "initiator_user_id" text;--> statement-breakpoint
ALTER TABLE "auth"."staff_security_events" ADD COLUMN "database_role" text;--> statement-breakpoint
ALTER TABLE "auth"."staff_security_events" ADD COLUMN "database_client" inet;--> statement-breakpoint
ALTER TABLE "auth"."staff_security_events" ADD COLUMN "database_application" text;--> statement-breakpoint
-- SECURITY DEFINER: a login that may end sessions or change passwords cannot avoid the event, and needs no right to
-- write the trail. session_user still names that login.
-- The two ontos.* settings are what the application states about the cause, transaction-local. Once used on a
-- connection they read back as '', never as NULL. Evidence that is no JSON object is dropped, not raised: it must not
-- block a password change or a revocation. No password, hash, token or account row is ever recorded.
CREATE FUNCTION auth.record_staff_credential_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  stated_evidence text := current_setting('ontos.request_evidence', true);
  evidence jsonb;
  initiator text := nullif(current_setting('ontos.initiator_user_id', true), '');
  application text := nullif(current_setting('application_name', true), '');
  changed record;
BEGIN
  IF pg_input_is_valid(stated_evidence, 'jsonb') AND jsonb_typeof(stated_evidence::jsonb) = 'object' THEN
    evidence := stated_evidence::jsonb;
  END IF;

  IF TG_OP = 'TRUNCATE' THEN
    INSERT INTO auth.staff_security_events
      (kind, request_evidence, initiator_user_id, database_role, database_client, database_application)
    VALUES
      (CASE TG_TABLE_NAME WHEN 'session' THEN 'sessions_truncated' ELSE 'credentials_truncated' END,
       evidence, initiator, session_user, inet_client_addr(), application);
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'session' THEN
    IF TG_OP = 'INSERT' THEN changed := NEW; ELSE changed := OLD; END IF;
    INSERT INTO auth.staff_security_events
      (kind, user_id, session_id, tenant_id, impersonator_id, expires_at,
       request_evidence, initiator_user_id, database_role, database_client, database_application)
    VALUES (
      CASE
        WHEN TG_OP = 'INSERT' THEN 'session_created'
        WHEN changed.expires_at <= clock_timestamp() THEN 'session_expired'
        ELSE 'session_deleted'
      END,
      changed.user_id, changed.id, changed.active_tenant_id, changed.impersonated_by, changed.expires_at,
      evidence, initiator, session_user, inet_client_addr(), application
    );
    RETURN NULL;
  END IF;

  -- A password moved to another user is removed from one and created for the other.
  INSERT INTO auth.staff_security_events
    (kind, user_id, request_evidence, initiator_user_id, database_role, database_client, database_application)
  SELECT change.kind, change.user_id, evidence, initiator, session_user, inet_client_addr(), application
  FROM (VALUES
    ('credential_removed', OLD.user_id,
      OLD.password IS NOT NULL AND (NEW.password IS NULL OR NEW.user_id <> OLD.user_id)),
    ('credential_created', NEW.user_id,
      NEW.password IS NOT NULL AND (OLD.password IS NULL OR NEW.user_id <> OLD.user_id)),
    ('credential_changed', NEW.user_id,
      NEW.password <> OLD.password AND NEW.user_id = OLD.user_id)
  ) AS change (kind, user_id, happened)
  WHERE change.happened;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth.record_staff_credential_event() FROM PUBLIC;
--> statement-breakpoint
-- Replacing the trigger keeps the lock above; dropping it would also shut out every read.
CREATE OR REPLACE TRIGGER auth_staff_session_lifecycle AFTER INSERT OR DELETE ON auth.session
FOR EACH ROW EXECUTE FUNCTION auth.record_staff_credential_event();
--> statement-breakpoint
DROP FUNCTION auth.record_staff_session_lifecycle();
--> statement-breakpoint
CREATE TRIGGER auth_staff_sessions_truncated AFTER TRUNCATE ON auth.session
FOR EACH STATEMENT EXECUTE FUNCTION auth.record_staff_credential_event();
--> statement-breakpoint
CREATE TRIGGER auth_staff_credential_lifecycle AFTER INSERT OR DELETE ON auth.account
FOR EACH ROW EXECUTE FUNCTION auth.record_staff_credential_event();
--> statement-breakpoint
CREATE TRIGGER auth_staff_credential_changed AFTER UPDATE ON auth.account
FOR EACH ROW WHEN (OLD.password IS DISTINCT FROM NEW.password OR OLD.user_id IS DISTINCT FROM NEW.user_id)
EXECUTE FUNCTION auth.record_staff_credential_event();
--> statement-breakpoint
CREATE TRIGGER auth_staff_credentials_truncated AFTER TRUNCATE ON auth.account
FOR EACH STATEMENT EXECUTE FUNCTION auth.record_staff_credential_event();
--> statement-breakpoint
SET LOCAL lock_timeout TO DEFAULT;
