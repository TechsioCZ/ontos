CREATE TABLE "auth"."staff_security_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"kind" text NOT NULL,
	"failure_code" text,
	"subject_digest" text,
	"user_id" text,
	"session_id" text,
	"tenant_id" uuid,
	"impersonator_id" text,
	"expires_at" timestamp with time zone,
	"request_evidence" jsonb
);
--> statement-breakpoint
CREATE INDEX "auth_staff_security_events_session_idx" ON "auth"."staff_security_events" ("session_id","occurred_at");--> statement-breakpoint
CREATE INDEX "auth_staff_security_events_user_idx" ON "auth"."staff_security_events" ("user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "auth_staff_security_events_time_idx" ON "auth"."staff_security_events" ("occurred_at");
--> statement-breakpoint
REVOKE ALL ON auth.staff_security_events FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'ontos_runtime') THEN
    REVOKE ALL ON auth.staff_security_events FROM ontos_runtime;
    GRANT INSERT ON auth.staff_security_events TO ontos_runtime;
  END IF;
END $$;
--> statement-breakpoint
-- Include impersonation, bulk revocations and cascades that bypass the provider hooks.
-- An actual deletion is not necessarily a sign-out; passive expiration is not a deletion.
CREATE FUNCTION auth.record_staff_session_lifecycle() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO auth.staff_security_events (kind, user_id, session_id, tenant_id, impersonator_id, expires_at)
    VALUES ('session_created', NEW.user_id, NEW.id, NEW.active_tenant_id, NEW.impersonated_by, NEW.expires_at);
  ELSE
    INSERT INTO auth.staff_security_events (kind, user_id, session_id, tenant_id, impersonator_id, expires_at)
    VALUES ('session_deleted', OLD.user_id, OLD.id, OLD.active_tenant_id, OLD.impersonated_by, OLD.expires_at);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth.record_staff_session_lifecycle() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER auth_staff_session_lifecycle AFTER INSERT OR DELETE ON auth.session
FOR EACH ROW EXECUTE FUNCTION auth.record_staff_session_lifecycle();
