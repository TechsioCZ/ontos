-- Main created these routines in 20261210180659_guest-session-routines, which demo never applied.
-- #1803: Guest sessions are reached only through these owner routines. A session is read for exactly the Tenant, company
-- and Storefront that recorded it, and revocation is final.
ALTER TABLE "commerce_customer_context"."guest_sessions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE "commerce_customer_context"."guest_sessions" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."issue_guest_session"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_storefront_app_id text, p_issued_at timestamptz, p_expires_at timestamptz,
  p_action_invocation_id uuid, p_actor_principal_id uuid
)
RETURNS TABLE (guest_session_id uuid, issued_at timestamptz, expires_at timestamptz, revision integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL THEN
    RAISE EXCEPTION 'invalid scoped guest session issue' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  INSERT INTO commerce_customer_context.guest_sessions AS session (
    tenant_id, legal_entity_id, storefront_app_id, issued_at, expires_at, action_invocation_id, actor_principal_id
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_storefront_app_id, p_issued_at, p_expires_at, p_action_invocation_id,
    p_actor_principal_id
  )
  RETURNING session.guest_session_id, session.issued_at, session.expires_at, session.current_revision;
END;
$function$;
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."read_guest_session"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_storefront_app_id text, p_guest_session_id uuid
)
RETURNS TABLE (issued_at timestamptz, expires_at timestamptz, revoked boolean, revision integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_storefront_app_id IS NULL OR p_guest_session_id IS NULL THEN
    RAISE EXCEPTION 'invalid scoped guest session request' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT session.issued_at, session.expires_at, session.revoked_at IS NOT NULL, session.current_revision
    FROM commerce_customer_context.guest_sessions AS session
   WHERE session.tenant_id = p_tenant_id
     AND session.legal_entity_id = p_legal_entity_id
     AND session.storefront_app_id = p_storefront_app_id
     AND session.guest_session_id = p_guest_session_id;
END;
$function$;
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."revoke_guest_session"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_guest_session_id uuid, p_revoked_at timestamptz,
  p_action_invocation_id uuid, p_actor_principal_id uuid
)
RETURNS TABLE (outcome text, revision integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
DECLARE
  v_revision integer;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR p_guest_session_id IS NULL OR p_revoked_at IS NULL
    OR p_action_invocation_id IS NULL OR p_actor_principal_id IS NULL THEN
    RAISE EXCEPTION 'invalid scoped guest session revocation' USING ERRCODE = '42501';
  END IF;
  UPDATE commerce_customer_context.guest_sessions AS session
     SET revoked_at = p_revoked_at, current_revision = 2, action_invocation_id = p_action_invocation_id,
         actor_principal_id = p_actor_principal_id, recorded_at = now()
   WHERE session.tenant_id = p_tenant_id
     AND session.legal_entity_id = p_legal_entity_id
     AND session.guest_session_id = p_guest_session_id
     AND session.revoked_at IS NULL
  RETURNING session.current_revision INTO v_revision;
  IF FOUND THEN
    RETURN QUERY SELECT 'REVOKED'::text, v_revision;
    RETURN;
  END IF;
  RETURN QUERY
  SELECT 'ALREADY_REVOKED'::text, session.current_revision
    FROM commerce_customer_context.guest_sessions AS session
   WHERE session.tenant_id = p_tenant_id
     AND session.legal_entity_id = p_legal_entity_id
     AND session.guest_session_id = p_guest_session_id;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."issue_guest_session"(uuid, uuid, text, timestamptz, timestamptz, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_guest_session"(uuid, uuid, text, uuid) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."revoke_guest_session"(uuid, uuid, uuid, timestamptz, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."issue_guest_session"(uuid, uuid, text, timestamptz, timestamptz, uuid, uuid) TO "ontos_runtime";
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_guest_session"(uuid, uuid, text, uuid) TO "ontos_runtime";
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."revoke_guest_session"(uuid, uuid, uuid, timestamptz, uuid, uuid) TO "ontos_runtime";
