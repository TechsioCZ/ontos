-- An invitation without a chosen end lives the full 7 days on this database's clock. The caller no longer names "now plus
-- 7 days" from its own clock, which was refused as soon as that clock ran ahead. A chosen end keeps both limits.
-- CREATE OR REPLACE keeps the owner, the grants, SECURITY DEFINER and the pinned search_path.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."create_access_invitation"(
  p_tenant_id uuid, p_legal_entity_id uuid, p_counterparty_resource_id text,
  p_delivery_method text, p_delivery_reference text, p_permission_codes text[],
  p_storefront_resource_id text, p_expires_at timestamptz, p_actor_principal_id uuid,
  p_action_invocation_id uuid, p_reason text
)
RETURNS TABLE (
  claimed_at timestamptz, claimed_by_principal_id uuid, counterparty_resource_id text,
  created_at timestamptz, delivery_method text, delivery_reference text, expires_at timestamptz,
  grant_progress jsonb, invitation_id uuid, invited_by uuid, operation_outcome text,
  reason text, requested_permission_codes jsonb, revision integer, state text,
  storefront_resource_id text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
DECLARE v_profile_id uuid; v_invitation_id uuid; v_outcome text;
  v_expires_at timestamptz := coalesce(p_expires_at, date_trunc('milliseconds', statement_timestamp()) + interval '7 days');
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
    OR v_expires_at <= statement_timestamp() OR v_expires_at > statement_timestamp() + interval '7 days'
    OR cardinality(p_permission_codes) NOT BETWEEN 1 AND 64
    OR cardinality(p_permission_codes) <> (SELECT count(DISTINCT code) FROM unnest(p_permission_codes) AS code) THEN
    RAISE EXCEPTION 'invalid scoped invitation request' USING ERRCODE = '23514';
  END IF;
  SELECT profile.counterparty_purchasing_profile_id INTO v_profile_id
  FROM commerce_customer_context.counterparty_purchasing_profiles AS profile
  WHERE profile.tenant_id = p_tenant_id AND profile.legal_entity_id = p_legal_entity_id
    AND profile.counterparty_resource_id = p_counterparty_resource_id FOR UPDATE;
  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'counterparty profile is unavailable in scope' USING ERRCODE = 'P0002';
  END IF;
  SELECT invitation.counterparty_access_invitation_id INTO v_invitation_id
  FROM commerce_customer_context.counterparty_access_invitations AS invitation
  WHERE invitation.tenant_id = p_tenant_id AND invitation.legal_entity_id = p_legal_entity_id
    AND invitation.counterparty_purchasing_profile_id = v_profile_id
    AND invitation.delivery_reference = p_delivery_reference AND invitation.lifecycle = 'PENDING'
  FOR UPDATE;
  IF v_invitation_id IS NOT NULL THEN
    v_outcome := 'ALREADY_PENDING';
  ELSE
    INSERT INTO commerce_customer_context.counterparty_access_invitations (
      tenant_id, legal_entity_id, counterparty_purchasing_profile_id, delivery_method,
      delivery_reference, requested_permission_codes, storefront_resource_id, lifecycle,
      revision, expires_at, actor_principal_id, action_invocation_id, reason
    ) VALUES (
      p_tenant_id, p_legal_entity_id, v_profile_id, p_delivery_method,
      p_delivery_reference, to_jsonb(p_permission_codes), p_storefront_resource_id, 'PENDING',
      1, v_expires_at, p_actor_principal_id, p_action_invocation_id, p_reason
    ) RETURNING counterparty_access_invitation_id INTO v_invitation_id;
    INSERT INTO commerce_customer_context.access_mutation_journal (
      tenant_id, legal_entity_id, counterparty_purchasing_profile_id, mutation_kind,
      resource_id, revision, safe_facts, actor_principal_id, action_invocation_id, reason
    ) VALUES (
      p_tenant_id, p_legal_entity_id, v_profile_id, 'INVITE', v_invitation_id, 1,
      jsonb_build_object('requestedState', 'PENDING', 'deliveryMethod', p_delivery_method,
        'permissionCount', cardinality(p_permission_codes), 'invitationRef',
        jsonb_build_object('moduleId', 'commerce.customer-context',
          'resourceId', v_invitation_id::text,
          'resourceType', 'commerce.customer-context.counterparty-access-invitation',
          'tenantId', p_tenant_id::text)),
      p_actor_principal_id, p_action_invocation_id, p_reason
    ) ON CONFLICT (tenant_id, action_invocation_id, mutation_kind, resource_id) DO NOTHING;
    v_outcome := 'CREATED';
  END IF;
  RETURN QUERY
  SELECT invitation.claimed_at, invitation.claimed_by_principal_id,
    invitation.counterparty_resource_id, invitation.created_at, invitation.delivery_method,
    invitation.delivery_reference, invitation.expires_at, invitation.grant_progress,
    invitation.invitation_id, invitation.invited_by, v_outcome, invitation.reason,
    invitation.requested_permission_codes, invitation.revision, invitation.state,
    invitation.storefront_resource_id
  FROM commerce_customer_context.read_access_invitation(
    p_tenant_id, p_legal_entity_id, v_invitation_id,
    p_counterparty_resource_id, p_storefront_resource_id
  ) AS invitation;
END;
$function$;
