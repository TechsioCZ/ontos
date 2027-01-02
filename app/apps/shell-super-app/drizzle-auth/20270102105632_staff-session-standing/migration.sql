-- Whether one staff sign-in still stands: what another owner may learn of it, and nothing else. The caller names a
-- session it was handed in a verified staff context and the instant its own work began; it gets one word, never a user,
-- an address or a token. A session that is gone is told apart from a password change, which ends it too, by the trail.
-- Anything unknown answers SESSION_ENDED.
CREATE FUNCTION auth.staff_session_standing(p_session_id text, p_since timestamptz) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH known AS (
    SELECT coalesce(
      (SELECT live.user_id FROM auth.session AS live WHERE live.id = p_session_id),
      (SELECT event.user_id FROM auth.staff_security_events AS event
        WHERE event.session_id = p_session_id AND event.user_id IS NOT NULL
        ORDER BY event.occurred_at DESC LIMIT 1)
    ) AS user_id
  )
  SELECT CASE
    WHEN EXISTS (
      SELECT FROM auth.staff_security_events AS event, known
      WHERE event.occurred_at >= p_since
        AND ((event.user_id = known.user_id AND event.kind IN ('credential_changed', 'credential_removed'))
          OR event.kind = 'credentials_truncated')
    ) THEN 'CREDENTIAL_CHANGED'
    WHEN EXISTS (
      SELECT FROM auth.session AS live WHERE live.id = p_session_id AND live.expires_at > clock_timestamp()
    ) THEN 'STANDING'
    ELSE 'SESSION_ENDED'
  END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth.staff_session_standing(text, timestamptz) FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'ontos_runtime') THEN
    GRANT EXECUTE ON FUNCTION auth.staff_session_standing(text, timestamptz) TO ontos_runtime;
  END IF;
END $$;
