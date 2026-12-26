ALTER TABLE "commerce_customer_context"."retail_portal_permission_grant_transitions" DROP CONSTRAINT "ccc_portal_permission_grants_code_ck", ADD CONSTRAINT "ccc_portal_permission_grants_code_ck" CHECK ("permission_code" in ('retail.profile.read', 'retail.settings.payment_term_preference.manage', 'retail.address_book.use', 'retail.address_book.manage', 'retail.history.read', 'retail.repeat_order', 'retail.cart.read', 'retail.cart.prepare', 'retail.purchase.submit', 'retail.aftercare.read', 'retail.claim.create', 'retail.consent.manage', 'retail.notifications.manage'));
--> statement-breakpoint
-- #2113: catalog revision `retail-portal-permission-catalog.v3` adds `retail.purchase.submit`, the submit permission
-- of Checkout, to the Self-Service set. The enrollment bootstrap of a Binding created from now on records it (authority
-- `ENROLLMENT_BIND`, revision v3); the successor of a retired Binding is granted only the codes the retired one still
-- held, so an explicit revocation stays effective. Nothing here writes a grant row: a Binding that already exists,
-- ACTIVE or REVOKED, keeps exactly the grants it holds, and an administrator grants it the submit code explicitly.
CREATE OR REPLACE FUNCTION "commerce_customer_context"."retail_portal_self_service_codes"()
RETURNS text[]
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $codes$
  SELECT ARRAY[
    'retail.address_book.manage',
    'retail.address_book.use',
    'retail.aftercare.read',
    'retail.cart.prepare',
    'retail.cart.read',
    'retail.claim.create',
    'retail.consent.manage',
    'retail.history.read',
    'retail.profile.read',
    'retail.purchase.submit',
    'retail.repeat_order'
  ]
$codes$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "commerce_customer_context"."expand_retail_portal_enrollment_grants"()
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
         'GRANTED', 'ENROLLMENT_BIND', 'retail-portal-permission-catalog.v3', clock_timestamp(),
         NEW.action_invocation_id, NEW.actor_principal_id, NEW.reason
    FROM unnest(retail_portal_self_service_codes()) AS code
   WHERE NOT EXISTS (
     SELECT 1
       FROM retail_portal_profile_bindings retired
      WHERE retired.tenant_id=NEW.tenant_id AND retired.legal_entity_id=NEW.legal_entity_id
        AND retired.principal_id=NEW.principal_id
        AND retired.retail_customer_profile_id<>NEW.retail_customer_profile_id
        AND follow_customer_profile_alias(retired.tenant_id,retired.legal_entity_id,retired.retail_customer_profile_id)
          =NEW.retail_customer_profile_id
        -- Its last activation: a REVOKED binding's revision is the one after it.
        AND (
          SELECT history.transition
            FROM retail_portal_permission_grant_transitions history
           WHERE history.tenant_id=retired.tenant_id AND history.legal_entity_id=retired.legal_entity_id
             AND history.retail_portal_profile_binding_id=retired.retail_portal_profile_binding_id
             AND history.binding_revision=retired.revision-(CASE retired.lifecycle WHEN 'REVOKED' THEN 1 ELSE 0 END)
             AND history.permission_code=code
           ORDER BY history.revision DESC
           LIMIT 1
        ) IS DISTINCT FROM 'GRANTED'
   );
  RETURN NULL;
END
$routine$;
