ALTER TABLE "assortment"."assortment_guest_browse_contexts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER "assortment_guest_browse_contexts_append_only" BEFORE UPDATE OR DELETE ON "assortment"."assortment_guest_browse_contexts" FOR EACH ROW EXECUTE FUNCTION "assortment"."reject_immutable_mutation"();
--> statement-breakpoint
-- Inserts the context once and answers what is stored under its id; an existing row is never changed.
CREATE FUNCTION "assortment"."record_guest_browse_context"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_payload jsonb
)
RETURNS TABLE(payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, assortment, pg_temp
AS $$
BEGIN
  IF p_tenant_id::text IS DISTINCT FROM current_setting('ontos.tenant_id', true)
      OR p_legal_entity_id::text IS DISTINCT FROM current_setting('ontos.legal_entity_id', true) THEN
    RAISE EXCEPTION 'Assortment guest browse context scope mismatch' USING ERRCODE = '42501';
  END IF;

  INSERT INTO "assortment"."assortment_guest_browse_contexts" (
    guest_browse_context_id, tenant_id, legal_entity_id, channel_resource_id, market_association_revision,
    market_definition_revision_resource_id, market_owner_revision, market_resource_id, storefront_app_id,
    storefront_owner_revision, storefront_resource_id
  ) VALUES (
    p_payload->>'guestBrowseContextId', p_tenant_id, p_legal_entity_id, p_payload->>'channelResourceId',
    (p_payload->>'marketAssociationRevision')::integer, p_payload->>'marketDefinitionRevisionResourceId',
    p_payload->>'marketOwnerRevision', p_payload->>'marketResourceId', p_payload->>'storefrontAppId',
    p_payload->>'storefrontOwnerRevision', p_payload->>'storefrontResourceId'
  )
  ON CONFLICT (tenant_id, legal_entity_id, guest_browse_context_id) DO NOTHING;

  RETURN QUERY
  SELECT jsonb_build_object(
    'channelResourceId', context.channel_resource_id,
    'guestBrowseContextId', context.guest_browse_context_id,
    'marketAssociationRevision', context.market_association_revision,
    'marketDefinitionRevisionResourceId', context.market_definition_revision_resource_id,
    'marketOwnerRevision', context.market_owner_revision,
    'marketResourceId', context.market_resource_id,
    'storefrontAppId', context.storefront_app_id,
    'storefrontOwnerRevision', context.storefront_owner_revision,
    'storefrontResourceId', context.storefront_resource_id
  )
  FROM "assortment"."assortment_guest_browse_contexts" AS context
  WHERE context.tenant_id = p_tenant_id
    AND context.legal_entity_id = p_legal_entity_id
    AND context.guest_browse_context_id = p_payload->>'guestBrowseContextId';
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "assortment"."record_guest_browse_context"(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "assortment"."record_guest_browse_context"(uuid, uuid, jsonb) TO "ontos_runtime";
