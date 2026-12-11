-- The Saved Addresses of the selected Legal Entity as OntOS Search indexes them and decides their staff
-- visibility: a page after a Saved Address id (the first build), or the Saved Addresses of the given ids (the
-- live entry write and the batched staff visibility read). Each row names the address-book profile the address
-- belongs to, so the owner rule of the profile's own grants can decide it.
CREATE FUNCTION "commerce_customer_context"."staff_search_saved_addresses"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_after_saved_address_id text,
  p_saved_address_ids text[],
  p_limit integer
)
RETURNS TABLE (
  saved_address_id text,
  legal_entity_id text,
  profile_kind text,
  customer_profile_id text,
  counterparty_resource_id text,
  label text,
  address_line_1 text,
  city text,
  postal_code text,
  country_code text,
  lifecycle text,
  revision integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'Commerce Customer Context staff search page size is invalid' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT
    address.saved_address_id::text,
    address.legal_entity_id::text,
    profile.profile_kind,
    profile.customer_profile_id::text,
    counterparty.counterparty_resource_id,
    address.label,
    address.address_line_1,
    address.locality,
    address.postal_code,
    address.country_code,
    address.lifecycle,
    address.revision
  FROM commerce_customer_context.saved_addresses AS address
  JOIN commerce_customer_context.customer_profiles AS profile
    ON profile.tenant_id = address.tenant_id
   AND profile.legal_entity_id = address.legal_entity_id
   AND profile.customer_profile_id = address.customer_profile_id
  LEFT JOIN commerce_customer_context.counterparty_purchasing_profiles AS counterparty
    ON profile.profile_kind = 'COUNTERPARTY'
   AND counterparty.tenant_id = profile.tenant_id
   AND counterparty.legal_entity_id = profile.legal_entity_id
   AND counterparty.counterparty_purchasing_profile_id = profile.customer_profile_id
  WHERE address.tenant_id = p_tenant_id
    AND address.legal_entity_id = p_legal_entity_id
    AND (
      (p_saved_address_ids IS NOT NULL AND address.saved_address_id::text = ANY (p_saved_address_ids))
      OR (
        p_saved_address_ids IS NULL
        AND (p_after_saved_address_id IS NULL OR address.saved_address_id::text > p_after_saved_address_id)
      )
    )
  ORDER BY address.saved_address_id::text
  LIMIT p_limit;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "commerce_customer_context"."staff_search_saved_addresses"(uuid, uuid, text, text[], integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "commerce_customer_context"."staff_search_saved_addresses"(uuid, uuid, text, text[], integer) TO "ontos_runtime";
