-- #325: a Retail Portal binding no longer projects the Self-Service baseline; it holds explicit atomic grants.
-- Expand step. Nothing an older deployment calls changes its signature. The contract step (dropping
-- `read_retail_portal_binding` and the bindings' authorization columns) waits until no older deployment runs.
REVOKE ALL ON TABLE "commerce_customer_context"."retail_portal_permission_grant_transitions" FROM PUBLIC, "ontos_runtime";
--> statement-breakpoint
CREATE TRIGGER "ccc_portal_permission_grants_append_only"
BEFORE UPDATE OR DELETE ON "commerce_customer_context"."retail_portal_permission_grant_transitions"
FOR EACH ROW EXECUTE FUNCTION "commerce_customer_context"."reject_append_only_mutation"();
--> statement-breakpoint
-- The Self-Service codes of catalog revision `retail-portal-permission-catalog.v1`.
CREATE FUNCTION "commerce_customer_context"."retail_portal_self_service_codes"()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $codes$
  SELECT ARRAY[
    'retail.address_book.manage',
    'retail.address_book.use',
    'retail.aftercare.read',
    'retail.claim.create',
    'retail.consent.manage',
    'retail.history.read',
    'retail.profile.read',
    'retail.repeat_order'
  ]
$codes$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."retail_portal_self_service_codes"() FROM PUBLIC;
--> statement-breakpoint
-- Creating a binding is the enrollment bootstrap: it expands that revision into explicit grants, for an old and
-- a new deployment alike. A retried BIND inserts no binding, and a RECOVER is an update, so neither re-grants.
CREATE FUNCTION "commerce_customer_context"."expand_retail_portal_enrollment_grants"()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
BEGIN
  INSERT INTO retail_portal_permission_grant_transitions(
    tenant_id, legal_entity_id, retail_portal_profile_binding_id, binding_revision, permission_code, revision,
    transition, authority, catalog_revision, effective_at, action_invocation_id, actor_principal_id, reason
  )
  SELECT NEW.tenant_id, NEW.legal_entity_id, NEW.retail_portal_profile_binding_id, NEW.revision, code, 1,
         'GRANTED', 'ENROLLMENT_BIND', 'retail-portal-permission-catalog.v1', clock_timestamp(),
         NEW.action_invocation_id, NEW.actor_principal_id, NEW.reason
    FROM unnest(retail_portal_self_service_codes()) AS code;
  RETURN NULL;
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."expand_retail_portal_enrollment_grants"() FROM PUBLIC;
--> statement-breakpoint
-- This lock holds back every concurrent binding transition until the migration commits, so no binding can be
-- created between the trigger and the backfill.
ALTER TABLE "commerce_customer_context"."retail_portal_profile_bindings" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER "ccc_portal_bindings_enrollment_grants"
AFTER INSERT ON "commerce_customer_context"."retail_portal_profile_bindings"
FOR EACH ROW WHEN (NEW.lifecycle = 'ACTIVE')
EXECUTE FUNCTION "commerce_customer_context"."expand_retail_portal_enrollment_grants"();
--> statement-breakpoint
-- An ACTIVE binding holds exactly the Self-Service baseline today, so recording that changes nobody's rights.
-- A REVOKED binding holds nothing and gets nothing: its later recovery starts without grants.
INSERT INTO "commerce_customer_context"."retail_portal_permission_grant_transitions" (
  "tenant_id", "legal_entity_id", "retail_portal_profile_binding_id", "binding_revision", "permission_code",
  "revision", "transition", "authority", "catalog_revision", "effective_at", "action_invocation_id",
  "actor_principal_id", "reason"
)
SELECT binding."tenant_id", binding."legal_entity_id", binding."retail_portal_profile_binding_id",
       binding."revision", code, 1, 'GRANTED', 'MIGRATED_BASELINE', 'retail-portal-permission-catalog.v1',
       binding."updated_at", binding."action_invocation_id", binding."actor_principal_id",
       'The Active binding already held the Self-Service baseline'
  FROM "commerce_customer_context"."retail_portal_profile_bindings" AS binding
 CROSS JOIN unnest("commerce_customer_context"."retail_portal_self_service_codes"()) AS code
 WHERE binding."lifecycle" = 'ACTIVE';
--> statement-breakpoint
-- Forced only now: a migrator that owns the tables but is no superuser could not backfill a forced one.
ALTER TABLE "commerce_customer_context"."retail_portal_permission_grant_transitions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "commerce_customer_context"."retail_portal_profile_bindings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."mutate_retail_portal_permission"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_binding_id uuid,
  p_permission_code text,
  p_expected_binding_revision integer,
  p_expected_grant_revision integer,
  p_operation text,
  p_catalog_revision text,
  p_reason text,
  p_action_invocation_id uuid,
  p_actor_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_binding retail_portal_profile_bindings%ROWTYPE;
  v_grant_revision integer;
  v_grant_transition text;
  v_effective_at timestamptz;
  v_outcome text;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id, p_legal_entity_id);
  IF p_binding_id IS NULL OR p_expected_binding_revision IS NULL OR p_action_invocation_id IS NULL
     OR p_actor_principal_id IS NULL OR nullif(btrim(p_reason), '') IS NULL
     OR p_operation IS NULL OR p_operation NOT IN ('GRANT', 'REVOKE') THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;

  -- The binding lock serializes every transition of its grants with each other and with the binding's own.
  SELECT * INTO v_binding
    FROM retail_portal_profile_bindings
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND retail_portal_profile_binding_id=p_binding_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'BINDING_NOT_FOUND', NULL::jsonb;
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1
      FROM profile_reconciliation_case_members member
      JOIN profile_reconciliation_cases reconciliation
        USING (tenant_id, legal_entity_id, profile_reconciliation_case_id)
     WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
       AND member.customer_profile_id=v_binding.retail_customer_profile_id
       AND reconciliation.lifecycle<>'COMPLETED'
  ) THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;
  IF v_binding.lifecycle <> 'ACTIVE' THEN
    RETURN QUERY SELECT 'BINDING_NOT_ACTIVE', NULL::jsonb;
    RETURN;
  END IF;
  IF v_binding.revision <> p_expected_binding_revision THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;
  IF p_operation = 'GRANT' AND NOT EXISTS (
    SELECT 1 FROM customer_profiles profile
     WHERE profile.tenant_id=p_tenant_id AND profile.legal_entity_id=p_legal_entity_id
       AND profile.customer_profile_id=v_binding.retail_customer_profile_id AND profile.lifecycle='ACTIVE'
  ) THEN
    RETURN QUERY SELECT 'PROFILE_NOT_ACTIVE', NULL::jsonb;
    RETURN;
  END IF;

  SELECT history.revision, history.transition INTO v_grant_revision, v_grant_transition
    FROM retail_portal_permission_grant_transitions history
   WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
     AND history.retail_portal_profile_binding_id=p_binding_id
     AND history.binding_revision=v_binding.revision AND history.permission_code=p_permission_code
   ORDER BY history.revision DESC
   LIMIT 1;
  IF v_grant_revision IS DISTINCT FROM p_expected_grant_revision
     OR (p_operation = 'GRANT' AND v_grant_transition IS NOT DISTINCT FROM 'GRANTED')
     OR (p_operation = 'REVOKE' AND v_grant_transition IS DISTINCT FROM 'GRANTED') THEN
    RETURN QUERY SELECT 'CURRENT_STATE_CONFLICT', NULL::jsonb;
    RETURN;
  END IF;

  v_grant_revision := coalesce(v_grant_revision, 0) + 1;
  v_effective_at := clock_timestamp();
  INSERT INTO retail_portal_permission_grant_transitions(
    tenant_id, legal_entity_id, retail_portal_profile_binding_id, binding_revision, permission_code, revision,
    transition, authority, catalog_revision, effective_at, action_invocation_id, actor_principal_id, reason
  ) VALUES (
    p_tenant_id, p_legal_entity_id, p_binding_id, v_binding.revision, p_permission_code, v_grant_revision,
    CASE p_operation WHEN 'GRANT' THEN 'GRANTED' ELSE 'REVOKED' END, 'ADMINISTRATION', p_catalog_revision,
    v_effective_at, p_action_invocation_id, p_actor_principal_id, btrim(p_reason)
  );

  v_outcome := CASE p_operation WHEN 'GRANT' THEN 'PERMISSION_GRANTED' ELSE 'PERMISSION_REVOKED' END;
  RETURN QUERY SELECT v_outcome, jsonb_build_object(
    'bindingRef', jsonb_build_object(
      'moduleId', 'commerce.customer-context',
      'resourceId', p_binding_id,
      'resourceType', 'commerce.customer-context.retail-portal-profile-binding',
      'tenantId', p_tenant_id),
    'bindingRevision', v_binding.revision,
    'catalogRevision', p_catalog_revision,
    'effectiveAt', to_char(v_effective_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'grantRevision', v_grant_revision,
    'outcome', v_outcome,
    'permissionCode', p_permission_code,
    'principalRef', jsonb_build_object(
      'moduleId', 'core.identity',
      'resourceId', v_binding.principal_id,
      'resourceType', 'core.identity.principal',
      'tenantId', p_tenant_id),
    'profileRef', jsonb_build_object(
      'moduleId', 'commerce.customer-context',
      'resourceId', v_binding.retail_customer_profile_id,
      'resourceType', 'commerce.customer-context.retail-customer-profile',
      'tenantId', p_tenant_id));
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."mutate_retail_portal_permission"(uuid,uuid,uuid,text,integer,integer,text,text,text,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."mutate_retail_portal_permission"(uuid,uuid,uuid,text,integer,integer,text,text,text,uuid,uuid) TO "ontos_runtime";
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."read_retail_portal_binding_grants"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_binding_id uuid,
  p_requesting_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
DECLARE
  v_binding retail_portal_profile_bindings%ROWTYPE;
  v_case_id uuid;
BEGIN
  PERFORM assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  SELECT * INTO v_binding
    FROM retail_portal_profile_bindings
   WHERE tenant_id=p_tenant_id AND legal_entity_id=p_legal_entity_id
     AND retail_portal_profile_binding_id=p_binding_id
     AND principal_id=p_requesting_principal_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'BINDING_NOT_FOUND',NULL::jsonb;
    RETURN;
  END IF;
  SELECT reconciliation.profile_reconciliation_case_id INTO v_case_id
    FROM profile_reconciliation_case_members member
    JOIN profile_reconciliation_cases reconciliation
      USING (tenant_id,legal_entity_id,profile_reconciliation_case_id)
   WHERE member.tenant_id=p_tenant_id AND member.legal_entity_id=p_legal_entity_id
     AND member.customer_profile_id=v_binding.retail_customer_profile_id
     AND reconciliation.lifecycle<>'COMPLETED'
   ORDER BY reconciliation.recorded_at
   LIMIT 1;
  IF v_case_id IS NOT NULL THEN
    RETURN QUERY SELECT 'BINDING_RECONCILIATION_REQUIRED',jsonb_build_object(
      'bindingId',p_binding_id,'profileId',v_binding.retail_customer_profile_id,'caseId',v_case_id,
      'observedAt',to_char(v_binding.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'revision',v_binding.revision);
    RETURN;
  END IF;
  RETURN QUERY SELECT 'BINDING_AVAILABLE',jsonb_build_object(
    'actorPrincipalId',v_binding.actor_principal_id,
    'actionInvocationId',v_binding.action_invocation_id,
    'authorizationOperation',v_binding.authorization_operation,
    'authorizationState',v_binding.authorization_state,
    'bindingId',v_binding.retail_portal_profile_binding_id,
    'profileId',v_binding.retail_customer_profile_id,
    'principalId',v_binding.principal_id,
    'enrollmentEvidenceRef',v_binding.enrollment_evidence_ref,
    -- The latest transition of each code within the current activation; a REVOKED binding holds none.
    'grantedPermissions',(
      SELECT coalesce(jsonb_agg(latest.permission_code ORDER BY latest.permission_code), '[]'::jsonb)
        FROM (
          SELECT DISTINCT ON (history.permission_code) history.permission_code, history.transition
            FROM retail_portal_permission_grant_transitions history
           WHERE history.tenant_id=p_tenant_id AND history.legal_entity_id=p_legal_entity_id
             AND history.retail_portal_profile_binding_id=v_binding.retail_portal_profile_binding_id
             AND history.binding_revision=v_binding.revision
             AND v_binding.lifecycle='ACTIVE'
           ORDER BY history.permission_code, history.revision DESC
        ) latest
       WHERE latest.transition='GRANTED'),
    'state',v_binding.lifecycle,
    'revision',v_binding.revision,
    'revokedAt',CASE WHEN v_binding.revoked_at IS NULL THEN NULL ELSE to_char(v_binding.revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
    'createdAt',to_char(v_binding.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt',to_char(v_binding.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'reason',coalesce(v_binding.reason,'Binding transition recorded'));
END
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."read_retail_portal_binding_grants"(uuid,uuid,uuid,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."read_retail_portal_binding_grants"(uuid,uuid,uuid,uuid) TO "ontos_runtime";
--> statement-breakpoint
-- An older deployment reads an ACTIVE authorization as the whole baseline. For a binding that no longer holds
-- exactly that set it withholds the authorization, which the older code already treats as unavailable: it denies
-- instead of allowing a revoked or never granted code.
CREATE OR REPLACE FUNCTION "commerce_customer_context"."read_retail_portal_binding"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_binding_id uuid,
  p_requesting_principal_id uuid
) RETURNS TABLE(outcome text, payload jsonb)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $routine$
  SELECT current.outcome,
         CASE
           WHEN current.outcome = 'BINDING_AVAILABLE'
                AND current.payload->>'state' = 'ACTIVE'
                AND current.payload->'grantedPermissions' IS DISTINCT FROM (
                  SELECT jsonb_agg(code ORDER BY code) FROM unnest(retail_portal_self_service_codes()) AS code)
             THEN current.payload - 'grantedPermissions' - 'authorizationOperation' - 'authorizationState'
           ELSE current.payload - 'grantedPermissions'
         END
    FROM read_retail_portal_binding_grants(p_tenant_id, p_legal_entity_id, p_binding_id, p_requesting_principal_id)
      AS current
$routine$;
