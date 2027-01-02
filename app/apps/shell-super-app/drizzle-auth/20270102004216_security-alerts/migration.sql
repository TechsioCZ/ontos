CREATE TABLE "auth"."security_alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"raised_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rule" text NOT NULL,
	"severity" text NOT NULL,
	"subject" text NOT NULL,
	"incident" text NOT NULL,
	"account_id" text,
	"first_event_at" timestamp with time zone NOT NULL,
	"last_event_at" timestamp with time zone NOT NULL,
	"event_count" integer NOT NULL,
	"details" jsonb NOT NULL,
	"delivery_state" text NOT NULL,
	"delivery_id" uuid,
	"delivery_kind" text,
	"delivery_attempts" integer DEFAULT 0 NOT NULL,
	"claimed_at" timestamp with time zone,
	"retry_at" timestamp with time zone,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "auth_security_alerts_subject_uk" ON "auth"."security_alerts" ("rule","subject","first_event_at");--> statement-breakpoint
CREATE INDEX "auth_security_alerts_delivery_idx" ON "auth"."security_alerts" ("delivery_state","raised_at");--> statement-breakpoint
CREATE INDEX "auth_security_alerts_claimed_idx" ON "auth"."security_alerts" ("claimed_at");
--> statement-breakpoint
-- Alerts are the alert login's alone. The runtime login, which a compromised application would hold, can neither read
-- what is suspected nor silence it. That login is optional: scripts/postgres/security-alert-login.mts creates it and
-- grants its rights, so this migration must not name it.
REVOKE ALL ON auth.security_alerts FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'ontos_runtime') THEN
    REVOKE ALL ON auth.security_alerts FROM ontos_runtime;
  END IF;
END $$;
--> statement-breakpoint
-- What the alert login may learn about data access, across Tenants: single facts, never a payload, a result, a reply or
-- the raw evidence. SECURITY DEFINER keeps every Core table, grant and policy free of the optional login. PL/pgSQL
-- binds to the Core columns only when it runs, so a later change of Core can break the alerts, never a migration.
CREATE FUNCTION auth.security_alert_reads(since timestamptz, until timestamptz, modules text[], principals uuid[])
RETURNS TABLE (
  tenant_id uuid, principal_id uuid, auth_method text, auth_context_ref text, access_kind text,
  evidence_policy_key text, serving_module_key text, query_hash text, result_count integer, target_module_key text,
  target_resource_type text, target_resource_id text, occurred_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  SELECT event.tenant_id, event.principal_id, event.auth_method, event.auth_context_ref, event.access_kind,
    event.evidence_policy_key, event.serving_module_key, event.query_hash, event.result_count, event.target_module_key,
    event.target_resource_type, event.target_resource_id, event.occurred_at
  FROM core.data_access_events AS event
  WHERE event.occurred_at > since AND event.occurred_at <= until AND event.outcome = 'allowed'
    AND (event.serving_module_key = ANY (modules) OR event.target_module_key = ANY (modules))
    AND (principals IS NULL OR event.principal_id = ANY (principals));
END $$;
--> statement-breakpoint
CREATE FUNCTION auth.security_alert_session_clients(since timestamptz, until timestamptz)
RETURNS TABLE (
  session_id text, device_id text, browser text, platform text, address text,
  first_at timestamptz, last_at timestamptz
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  SELECT substr(seen.reference, length('better-auth-session:') + 1), seen.evidence ->> 'deviceId',
    seen.evidence ->> 'browser', seen.evidence ->> 'platform', min(seen.evidence ->> 'realIp'),
    min(seen.seen_at), max(seen.seen_at)
  FROM (
    SELECT event.auth_context_ref AS reference, event.request_evidence AS evidence, event.occurred_at AS seen_at
    FROM core.data_access_events AS event WHERE event.occurred_at > since AND event.occurred_at <= until
    UNION ALL
    SELECT invocation.auth_context_ref, invocation.request_evidence, invocation.started_at
    FROM core.action_invocations AS invocation WHERE invocation.started_at > since AND invocation.started_at <= until
  ) AS seen
  WHERE starts_with(seen.reference, 'better-auth-session:') AND seen.evidence IS NOT NULL
  GROUP BY 1, 2, 3, 4;
END $$;
--> statement-breakpoint
CREATE FUNCTION auth.security_alert_known_export(
  tenant uuid, principal uuid, policy_key text, before timestamptz, days integer
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN EXISTS (
    SELECT FROM core.data_access_events AS event
    WHERE event.tenant_id = tenant AND event.principal_id = principal AND event.evidence_policy_key = policy_key
      AND event.outcome = 'allowed' AND event.occurred_at < before
      AND event.occurred_at >= before - make_interval(days => days)
  );
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth.security_alert_reads(timestamptz, timestamptz, text[], uuid[]) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth.security_alert_session_clients(timestamptz, timestamptz) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth.security_alert_known_export(uuid, uuid, text, timestamptz, integer) FROM PUBLIC;
