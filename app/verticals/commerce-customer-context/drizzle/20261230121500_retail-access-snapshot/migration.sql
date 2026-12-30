-- One scoped statement for the profile, reconciliation and current grant projection.
CREATE FUNCTION commerce_customer_context.read_retail_access_snapshot(
  p_tenant_id uuid, p_legal_entity_id uuid, p_profile_id uuid, p_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
SET row_security = on
AS $routine$
  SELECT principal.outcome,
         CASE WHEN principal.payload ? 'bindingId' THEN
           principal.payload || jsonb_build_object('binding', (
             SELECT to_jsonb(grants) FROM read_retail_portal_binding_grants(
               p_tenant_id, p_legal_entity_id, (principal.payload->>'bindingId')::uuid, p_principal_id
             ) AS grants
           ))
         ELSE principal.payload END
    FROM resolve_retail_principal(p_tenant_id, p_legal_entity_id, p_profile_id, p_principal_id) AS principal
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.read_retail_access_snapshot(uuid,uuid,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.read_retail_access_snapshot(uuid,uuid,uuid,uuid) TO ontos_runtime;
