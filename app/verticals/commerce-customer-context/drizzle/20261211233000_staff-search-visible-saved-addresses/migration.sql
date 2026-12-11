-- The Saved Addresses the given principal may see in OntOS staff search, as an owner-published read function
-- (DATABASE_TRUST_BOUNDARIES, "Owner-published read functions"): Core's staff page statement calls it inside its own
-- snapshot, so a Saved Address the principal may not open never leaves PostgreSQL and every count is exact. It answers
-- only the Tenant and Legal Entity of the session scope the caller's transaction installed, never an argument; without
-- a selected Legal Entity it answers nothing.
--
-- The rule is the Saved Address detail read's owner rule for a staff caller (no trusted Storefront): an ACTIVE address
-- of a COUNTERPARTY address book is visible when the principal holds an ACTIVE, Counterparty-wide (no Storefront)
-- `counterparty.address_book.use` grant of that Counterparty in the Legal Entity. A RETAIL address book is decided by
-- the profile's own Retail Portal binding, which a staff member is not; it is never visible in staff search.
CREATE FUNCTION "commerce_customer_context"."staff_search_visible_saved_addresses"(p_principal_id uuid)
RETURNS SETOF text
LANGUAGE sql
STABLE
PARALLEL SAFE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $function$
  SELECT address.saved_address_id::text
  FROM commerce_customer_context.saved_addresses AS address
  JOIN commerce_customer_context.customer_profiles AS profile
    ON profile.tenant_id = address.tenant_id
   AND profile.legal_entity_id = address.legal_entity_id
   AND profile.customer_profile_id = address.customer_profile_id
  JOIN commerce_customer_context.counterparty_purchasing_profiles AS counterparty
    ON counterparty.tenant_id = profile.tenant_id
   AND counterparty.legal_entity_id = profile.legal_entity_id
   AND counterparty.counterparty_purchasing_profile_id = profile.customer_profile_id
  WHERE address.tenant_id = nullif(pg_catalog.current_setting('ontos.tenant_id', true), '')::uuid
    AND address.legal_entity_id = nullif(pg_catalog.current_setting('ontos.legal_entity_id', true), '')::uuid
    AND address.lifecycle = 'ACTIVE'
    AND profile.profile_kind = 'COUNTERPARTY'
    AND counterparty.counterparty_resource_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM commerce_customer_context.counterparty_commerce_access_grants AS grant_row
      JOIN commerce_customer_context.counterparty_purchasing_profiles AS granted
        ON granted.tenant_id = grant_row.tenant_id
       AND granted.legal_entity_id = grant_row.legal_entity_id
       AND granted.counterparty_purchasing_profile_id = grant_row.counterparty_purchasing_profile_id
      WHERE grant_row.tenant_id = address.tenant_id
        AND grant_row.legal_entity_id = address.legal_entity_id
        AND granted.counterparty_resource_id = counterparty.counterparty_resource_id
        AND grant_row.principal_id = p_principal_id
        AND grant_row.permission_code = 'counterparty.address_book.use'
        AND grant_row.storefront_resource_id IS NULL
        AND grant_row.lifecycle = 'ACTIVE'
    )
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."staff_search_visible_saved_addresses"(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."staff_search_visible_saved_addresses"(uuid) TO "ontos_runtime";
