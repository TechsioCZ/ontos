-- #325: an Action's owner decision holds its binding shared until it commits. Every grant, revoke and binding
-- transition takes the same row FOR UPDATE, so none of them commits between the decision and the Action's writes.
CREATE FUNCTION "commerce_customer_context"."lock_retail_portal_binding"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_id uuid,
  p_requesting_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  PERFORM 1
    FROM retail_portal_profile_bindings
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND retail_customer_profile_id=p_profile_id AND principal_id=p_requesting_principal_id
   ORDER BY retail_portal_profile_binding_id
     FOR SHARE;
  RETURN QUERY SELECT CASE WHEN FOUND THEN 'BINDING_LOCKED' ELSE 'BINDING_NOT_FOUND' END, NULL::jsonb;
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."lock_retail_portal_binding"(uuid,uuid,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."lock_retail_portal_binding"(uuid,uuid,uuid,uuid) TO "ontos_runtime";
--> statement-breakpoint
-- What an administrator's grant or revoke must name: the binding revision and the latest transition of each code
-- within that activation. A REVOKED binding's activation has none.
CREATE FUNCTION "commerce_customer_context"."read_retail_portal_permission_states"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_binding_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_binding retail_portal_profile_bindings%ROWTYPE;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  SELECT * INTO v_binding
    FROM retail_portal_profile_bindings
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND retail_portal_profile_binding_id=p_binding_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'BINDING_NOT_FOUND',NULL::jsonb;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'BINDING_AVAILABLE',jsonb_build_object(
    'bindingRevision',v_binding.revision,
    'bindingState',v_binding.lifecycle,
    'latest',(
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'permissionCode', current.permission_code,
               'grantRevision', current.revision,
               'state', current.transition)), '[]'::jsonb)
        FROM (
          SELECT DISTINCT ON (history.permission_code)
                 history.permission_code, history.revision, history.transition
            FROM retail_portal_permission_grant_transitions history
           WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
             AND history.retail_portal_profile_binding_id=p_binding_id
             AND history.binding_revision=v_binding.revision
           ORDER BY history.permission_code, history.revision DESC
        ) current));
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_retail_portal_permission_states"(uuid,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_retail_portal_permission_states"(uuid,uuid,uuid) TO "ontos_runtime";
