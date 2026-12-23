DROP FUNCTION commerce_customer_context.list_saved_addresses(uuid, uuid, text, text, text);
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."list_saved_addresses"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_resource_id text,
  p_profile_kind text,
  p_counterparty_resource_id text
)
RETURNS TABLE (
  outcome text,
  saved_address_id text,
  source_kind text,
  label text,
  purposes text[],
  party_resource_id text,
  party_contact_point_resource_id text,
  party_contact_point_revision integer,
  address_line_1 text,
  address_line_2 text,
  city text,
  administrative_area text,
  postal_code text,
  country_code text,
  lifecycle text,
  revision integer,
  cleared_purposes text[],
  recipient_name text,
  organization_name text,
  phone_number text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_profile_id uuid;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;

  SELECT profile.customer_profile_id
    INTO v_profile_id
    FROM commerce_customer_context.customer_profiles AS profile
   WHERE profile.tenant_id = p_tenant_id
     AND profile.legal_entity_id = p_legal_entity_id
     AND profile.customer_profile_id::text = p_profile_resource_id
     AND profile.profile_kind = p_profile_kind
     AND (
       (p_profile_kind = 'RETAIL' AND p_counterparty_resource_id IS NULL AND EXISTS (
         SELECT 1
           FROM commerce_customer_context.retail_customer_profiles AS retail
          WHERE retail.tenant_id = p_tenant_id
            AND retail.legal_entity_id = p_legal_entity_id
            AND retail.retail_customer_profile_id = profile.customer_profile_id
       )) OR
       (p_profile_kind = 'COUNTERPARTY' AND EXISTS (
         SELECT 1
           FROM commerce_customer_context.counterparty_purchasing_profiles AS counterparty
          WHERE counterparty.tenant_id = p_tenant_id
            AND counterparty.legal_entity_id = p_legal_entity_id
            AND counterparty.counterparty_purchasing_profile_id = profile.customer_profile_id
            AND counterparty.counterparty_resource_id = p_counterparty_resource_id
       ))
     );

  IF v_profile_id IS NULL THEN
    RETURN QUERY SELECT
      CASE WHEN p_profile_kind IN ('RETAIL', 'COUNTERPARTY') THEN 'PROFILE_NOT_FOUND' ELSE 'SUBJECT_MISMATCH' END,
      NULL::text, NULL::text, NULL::text, ARRAY[]::text[], NULL::text, NULL::text,
      NULL::integer, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    'FOUND'::text,
    address.saved_address_id::text,
    address.source_kind,
    address.label,
    ARRAY(SELECT jsonb_array_elements_text(address.purposes) ORDER BY 1),
    address.party_resource_id,
    address.party_contact_point_resource_id,
    address.party_contact_point_revision,
    address.address_line_1,
    address.address_line_2,
    address.locality,
    address.administrative_area,
    address.postal_code,
    address.country_code,
    address.lifecycle,
    address.revision,
    ARRAY[]::text[],
    address.recipient_name,
    address.organization_name,
    address.phone_number
  FROM commerce_customer_context.saved_addresses AS address
  WHERE address.tenant_id = p_tenant_id
    AND address.legal_entity_id = p_legal_entity_id
    AND address.customer_profile_id = v_profile_id
    AND address.lifecycle = 'ACTIVE'
  ORDER BY address.created_at, address.saved_address_id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.list_saved_addresses(uuid, uuid, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.list_saved_addresses(uuid, uuid, text, text, text) TO ontos_runtime;
--> statement-breakpoint
DROP FUNCTION commerce_customer_context.read_saved_address(uuid, uuid, text, text, text, text);
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."read_saved_address"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_resource_id text,
  p_profile_kind text,
  p_counterparty_resource_id text,
  p_saved_address_resource_id text
)
RETURNS TABLE (
  outcome text,
  saved_address_id text,
  source_kind text,
  label text,
  purposes text[],
  party_resource_id text,
  party_contact_point_resource_id text,
  party_contact_point_revision integer,
  address_line_1 text,
  address_line_2 text,
  city text,
  administrative_area text,
  postal_code text,
  country_code text,
  lifecycle text,
  revision integer,
  cleared_purposes text[],
  recipient_name text,
  organization_name text,
  phone_number text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_profile_id uuid;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;

  SELECT profile.customer_profile_id
    INTO v_profile_id
    FROM commerce_customer_context.customer_profiles AS profile
   WHERE profile.tenant_id = p_tenant_id
     AND profile.legal_entity_id = p_legal_entity_id
     AND profile.customer_profile_id::text = p_profile_resource_id
     AND profile.profile_kind = p_profile_kind
     AND (
       (p_profile_kind = 'RETAIL' AND p_counterparty_resource_id IS NULL AND EXISTS (
         SELECT 1 FROM commerce_customer_context.retail_customer_profiles AS retail
          WHERE retail.tenant_id = p_tenant_id AND retail.legal_entity_id = p_legal_entity_id
            AND retail.retail_customer_profile_id = profile.customer_profile_id
       )) OR
       (p_profile_kind = 'COUNTERPARTY' AND EXISTS (
         SELECT 1 FROM commerce_customer_context.counterparty_purchasing_profiles AS counterparty
          WHERE counterparty.tenant_id = p_tenant_id AND counterparty.legal_entity_id = p_legal_entity_id
            AND counterparty.counterparty_purchasing_profile_id = profile.customer_profile_id
            AND counterparty.counterparty_resource_id = p_counterparty_resource_id
       ))
     );

  IF v_profile_id IS NULL THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    'FOUND'::text,
    address.saved_address_id::text,
    address.source_kind,
    address.label,
    ARRAY(SELECT jsonb_array_elements_text(address.purposes) ORDER BY 1),
    address.party_resource_id,
    address.party_contact_point_resource_id,
    address.party_contact_point_revision,
    address.address_line_1,
    address.address_line_2,
    address.locality,
    address.administrative_area,
    address.postal_code,
    address.country_code,
    address.lifecycle,
    address.revision,
    ARRAY[]::text[],
    address.recipient_name,
    address.organization_name,
    address.phone_number
  FROM commerce_customer_context.saved_addresses AS address
  WHERE address.tenant_id = p_tenant_id
    AND address.legal_entity_id = p_legal_entity_id
    AND address.customer_profile_id = v_profile_id
    AND address.saved_address_id::text = p_saved_address_resource_id
    AND address.lifecycle = 'ACTIVE';

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
  END IF;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.read_saved_address(uuid, uuid, text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.read_saved_address(uuid, uuid, text, text, text, text) TO ontos_runtime;
--> statement-breakpoint
DROP FUNCTION commerce_customer_context.add_saved_address(uuid, uuid, text, text, text, text, text, text[], text, text, integer, jsonb, text, uuid, uuid);
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."add_saved_address"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_resource_id text,
  p_profile_kind text,
  p_counterparty_resource_id text,
  p_source_kind text,
  p_label text,
  p_purposes text[],
  p_party_resource_id text,
  p_party_contact_point_resource_id text,
  p_party_contact_point_revision integer,
  p_postal_address jsonb,
  p_reason text,
  p_actor_principal_id uuid,
  p_action_invocation_id uuid,
  p_recipient_name text,
  p_company_name text,
  p_phone text
)
RETURNS TABLE (
  outcome text,
  saved_address_id text,
  source_kind text,
  label text,
  purposes text[],
  party_resource_id text,
  party_contact_point_resource_id text,
  party_contact_point_revision integer,
  address_line_1 text,
  address_line_2 text,
  city text,
  administrative_area text,
  postal_code text,
  country_code text,
  lifecycle text,
  revision integer,
  cleared_purposes text[],
  recipient_name text,
  organization_name text,
  phone_number text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_profile_id uuid;
  v_address commerce_customer_context.saved_addresses%ROWTYPE;
  v_purposes text[];
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;

  SELECT array_agg(purpose ORDER BY purpose)
    INTO v_purposes
    FROM (SELECT DISTINCT unnest(p_purposes) AS purpose) AS normalized;
  IF coalesce(array_length(v_purposes, 1), 0) NOT BETWEEN 1 AND 2
    OR EXISTS (SELECT 1 FROM unnest(v_purposes) AS purpose WHERE purpose NOT IN ('BILLING', 'DELIVERY'))
    OR p_label IS DISTINCT FROM nullif(btrim(p_label), '')
    OR p_reason IS NULL
    OR p_reason IS DISTINCT FROM nullif(btrim(p_reason), '')
    OR length(p_reason) > 500
    OR p_recipient_name IS DISTINCT FROM nullif(btrim(p_recipient_name), '')
    OR length(p_recipient_name) > 200
    OR p_company_name IS DISTINCT FROM nullif(btrim(p_company_name), '')
    OR length(p_company_name) > 200
    OR p_phone IS DISTINCT FROM nullif(btrim(p_phone), '')
    OR length(p_phone) NOT BETWEEN 3 AND 100
    OR p_phone !~ '^\+?[()0-9 .-]+$'
    OR (
      p_source_kind = 'PARTY_BACKED' AND
      (p_party_resource_id IS NULL OR p_party_contact_point_resource_id IS NULL OR
       coalesce(p_party_contact_point_revision, 0) < 1 OR p_postal_address IS NOT NULL)
    )
    OR (
      p_source_kind = 'COMMERCE_ONLY' AND
      (p_party_resource_id IS NOT NULL OR p_party_contact_point_resource_id IS NOT NULL OR
       p_party_contact_point_revision IS NOT NULL OR p_postal_address IS NULL OR
       coalesce(p_postal_address->>'addressLine1', '') = '' OR
       coalesce(p_postal_address->>'city', '') = '' OR
       coalesce(p_postal_address->>'postalCode', '') = '' OR
       coalesce(p_postal_address->>'countryCode', '') !~ '^[A-Z]{2}$')
    )
    OR p_source_kind NOT IN ('PARTY_BACKED', 'COMMERCE_ONLY')
  THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::text, NULL::text, ARRAY[]::text[],
      NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT profile.customer_profile_id
    INTO v_profile_id
    FROM commerce_customer_context.customer_profiles AS profile
   WHERE profile.tenant_id = p_tenant_id
     AND profile.legal_entity_id = p_legal_entity_id
     AND profile.customer_profile_id::text = p_profile_resource_id
     AND profile.profile_kind = p_profile_kind
     AND profile.lifecycle <> 'ARCHIVED'
  FOR UPDATE;
  IF v_profile_id IS NULL THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF (p_profile_kind = 'RETAIL' AND (p_counterparty_resource_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM commerce_customer_context.retail_customer_profiles AS retail
       WHERE retail.tenant_id = p_tenant_id AND retail.legal_entity_id = p_legal_entity_id
         AND retail.retail_customer_profile_id = v_profile_id
    ))) OR (p_profile_kind = 'COUNTERPARTY' AND NOT EXISTS (
      SELECT 1 FROM commerce_customer_context.counterparty_purchasing_profiles AS counterparty
       WHERE counterparty.tenant_id = p_tenant_id AND counterparty.legal_entity_id = p_legal_entity_id
         AND counterparty.counterparty_purchasing_profile_id = v_profile_id
         AND counterparty.counterparty_resource_id = p_counterparty_resource_id
    ))
  THEN
    RETURN QUERY SELECT 'SUBJECT_MISMATCH'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT address.*
    INTO v_address
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id = v_profile_id
     AND address.lifecycle = 'ACTIVE'
     AND address.source_kind = p_source_kind
     AND address.purposes = to_jsonb(v_purposes)
     AND address.recipient_name IS NOT DISTINCT FROM p_recipient_name
     AND address.organization_name IS NOT DISTINCT FROM p_company_name
     AND address.phone_number IS NOT DISTINCT FROM p_phone
     AND (
       (p_source_kind = 'PARTY_BACKED'
        AND address.party_resource_id = p_party_resource_id
        AND address.party_contact_point_resource_id = p_party_contact_point_resource_id)
       OR
       (p_source_kind = 'COMMERCE_ONLY'
        AND address.address_line_1 IS NOT DISTINCT FROM p_postal_address->>'addressLine1'
        AND address.address_line_2 IS NOT DISTINCT FROM p_postal_address->>'addressLine2'
        AND address.locality IS NOT DISTINCT FROM p_postal_address->>'city'
        AND address.administrative_area IS NOT DISTINCT FROM p_postal_address->>'region'
        AND address.postal_code IS NOT DISTINCT FROM p_postal_address->>'postalCode'
        AND address.country_code IS NOT DISTINCT FROM p_postal_address->>'countryCode')
     )
   ORDER BY address.created_at
   LIMIT 1;

  IF v_address.saved_address_id IS NOT NULL THEN
    RETURN QUERY SELECT
      CASE
        WHEN v_address.label IS NOT DISTINCT FROM p_label
          AND (p_source_kind = 'COMMERCE_ONLY'
            OR v_address.party_contact_point_revision = p_party_contact_point_revision)
          THEN 'REUSED'
        ELSE 'RECONCILIATION_REQUIRED'
      END,
      v_address.saved_address_id::text, v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;

  SELECT address.*
    INTO v_address
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id
     AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id = v_profile_id
     AND address.last_action_invocation_id = p_action_invocation_id
   ORDER BY address.updated_at DESC
   LIMIT 1;
  IF v_address.saved_address_id IS NOT NULL THEN
    RETURN QUERY SELECT
      'RECONCILIATION_REQUIRED'::text,
      v_address.saved_address_id::text, v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;

  INSERT INTO commerce_customer_context.saved_addresses (
    tenant_id, legal_entity_id, customer_profile_id, source_kind, label, purposes,
    party_resource_id, party_contact_point_resource_id, party_contact_point_revision,
    address_line_1, address_line_2, locality, administrative_area, postal_code, country_code,
    lifecycle, revision, last_action_invocation_id, last_actor_principal_id, last_reason,
    recipient_name, organization_name, phone_number
  ) VALUES (
    p_tenant_id, p_legal_entity_id, v_profile_id, p_source_kind, p_label, to_jsonb(v_purposes),
    p_party_resource_id, p_party_contact_point_resource_id, p_party_contact_point_revision,
    p_postal_address->>'addressLine1', p_postal_address->>'addressLine2',
    p_postal_address->>'city', p_postal_address->>'region', p_postal_address->>'postalCode',
    p_postal_address->>'countryCode', 'ACTIVE', 1, p_action_invocation_id, p_actor_principal_id,
    p_reason, p_recipient_name, p_company_name, p_phone
  ) RETURNING * INTO v_address;

  RETURN QUERY SELECT
    'ADDED'::text, v_address.saved_address_id::text, v_address.source_kind, v_address.label,
    ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
    v_address.party_resource_id, v_address.party_contact_point_resource_id,
    v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
    v_address.locality, v_address.administrative_area, v_address.postal_code,
    v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.add_saved_address(uuid, uuid, text, text, text, text, text, text[], text, text, integer, jsonb, text, uuid, uuid, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.add_saved_address(uuid, uuid, text, text, text, text, text, text[], text, text, integer, jsonb, text, uuid, uuid, text, text, text) TO ontos_runtime;
--> statement-breakpoint
DROP FUNCTION commerce_customer_context.update_saved_address(uuid, uuid, text, text, text, text, integer, boolean, text, boolean, text, boolean, text[], text, text, integer, jsonb, boolean, text, text, text, uuid, uuid);
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."update_saved_address"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_resource_id text,
  p_profile_kind text,
  p_counterparty_resource_id text,
  p_saved_address_resource_id text,
  p_expected_revision integer,
  p_label_supplied boolean,
  p_label text,
  p_origin_supplied boolean,
  p_source_kind text,
  p_purposes_supplied boolean,
  p_purposes text[],
  p_party_resource_id text,
  p_party_contact_point_resource_id text,
  p_party_contact_point_revision integer,
  p_postal_address jsonb,
  p_source_transition_supplied boolean,
  p_source_transition_from_kind text,
  p_source_transition_to_kind text,
  p_reason text,
  p_actor_principal_id uuid,
  p_action_invocation_id uuid,
  p_recipient_supplied boolean,
  p_recipient_name text,
  p_company_supplied boolean,
  p_company_name text,
  p_phone_supplied boolean,
  p_phone text
)
RETURNS TABLE (
  outcome text,
  saved_address_id text,
  source_kind text,
  label text,
  purposes text[],
  party_resource_id text,
  party_contact_point_resource_id text,
  party_contact_point_revision integer,
  address_line_1 text,
  address_line_2 text,
  city text,
  administrative_area text,
  postal_code text,
  country_code text,
  lifecycle text,
  revision integer,
  cleared_purposes text[],
  recipient_name text,
  organization_name text,
  phone_number text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_profile_id uuid;
  v_address commerce_customer_context.saved_addresses%ROWTYPE;
  v_purposes text[];
  v_target_label text;
  v_target_recipient text;
  v_target_company text;
  v_target_phone text;
  v_target_source_kind text;
  v_target_party_id text;
  v_target_contact_id text;
  v_target_contact_revision integer;
  v_target_postal jsonb;
  v_cleared text[] := ARRAY[]::text[];
  v_now timestamptz := clock_timestamp();
  v_default_revision integer;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;

  SELECT profile.customer_profile_id INTO v_profile_id
    FROM commerce_customer_context.customer_profiles AS profile
   WHERE profile.tenant_id = p_tenant_id AND profile.legal_entity_id = p_legal_entity_id
     AND profile.customer_profile_id::text = p_profile_resource_id
     AND profile.profile_kind = p_profile_kind
  FOR UPDATE;
  IF v_profile_id IS NULL THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF (p_profile_kind = 'RETAIL' AND (p_counterparty_resource_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM commerce_customer_context.retail_customer_profiles AS retail
       WHERE retail.tenant_id = p_tenant_id AND retail.legal_entity_id = p_legal_entity_id
         AND retail.retail_customer_profile_id = v_profile_id
    ))) OR (p_profile_kind = 'COUNTERPARTY' AND NOT EXISTS (
      SELECT 1 FROM commerce_customer_context.counterparty_purchasing_profiles AS counterparty
       WHERE counterparty.tenant_id = p_tenant_id AND counterparty.legal_entity_id = p_legal_entity_id
         AND counterparty.counterparty_purchasing_profile_id = v_profile_id
         AND counterparty.counterparty_resource_id = p_counterparty_resource_id
    ))
  THEN
    RETURN QUERY SELECT 'SUBJECT_MISMATCH'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT address.* INTO v_address
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id = v_profile_id
     AND address.saved_address_id::text = p_saved_address_resource_id
  FOR UPDATE;
  IF v_address.saved_address_id IS NULL THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  v_target_label := CASE WHEN p_label_supplied THEN p_label ELSE v_address.label END;
  v_target_recipient := CASE WHEN p_recipient_supplied THEN p_recipient_name ELSE v_address.recipient_name END;
  v_target_company := CASE WHEN p_company_supplied THEN p_company_name ELSE v_address.organization_name END;
  v_target_phone := CASE WHEN p_phone_supplied THEN p_phone ELSE v_address.phone_number END;
  v_target_source_kind := CASE WHEN p_origin_supplied THEN p_source_kind ELSE v_address.source_kind END;
  v_target_party_id := CASE WHEN p_origin_supplied THEN p_party_resource_id ELSE v_address.party_resource_id END;
  v_target_contact_id := CASE WHEN p_origin_supplied THEN p_party_contact_point_resource_id ELSE v_address.party_contact_point_resource_id END;
  v_target_contact_revision := CASE WHEN p_origin_supplied THEN p_party_contact_point_revision ELSE v_address.party_contact_point_revision END;
  v_target_postal := CASE
    WHEN p_origin_supplied THEN p_postal_address
    WHEN v_address.source_kind = 'COMMERCE_ONLY' THEN jsonb_build_object(
      'addressLine1', v_address.address_line_1, 'addressLine2', v_address.address_line_2,
      'city', v_address.locality, 'region', v_address.administrative_area,
      'postalCode', v_address.postal_code, 'countryCode', v_address.country_code)
    ELSE NULL
  END;
  SELECT array_agg(purpose ORDER BY purpose) INTO v_purposes
    FROM (SELECT DISTINCT unnest(CASE WHEN p_purposes_supplied THEN p_purposes ELSE
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes)) END) AS purpose) AS normalized;

  IF v_address.lifecycle = 'REMOVED' THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, v_address.saved_address_id::text,
      v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;
  IF coalesce(array_length(v_purposes, 1), 0) NOT BETWEEN 1 AND 2
    OR p_expected_revision IS NULL
    OR p_expected_revision < 1
    OR EXISTS (SELECT 1 FROM unnest(v_purposes) AS purpose WHERE purpose NOT IN ('BILLING', 'DELIVERY'))
    OR v_target_label IS DISTINCT FROM nullif(btrim(v_target_label), '')
    OR p_reason IS NULL
    OR p_reason IS DISTINCT FROM nullif(btrim(p_reason), '')
    OR length(p_reason) > 500
    OR v_target_recipient IS DISTINCT FROM nullif(btrim(v_target_recipient), '')
    OR length(v_target_recipient) > 200
    OR v_target_company IS DISTINCT FROM nullif(btrim(v_target_company), '')
    OR length(v_target_company) > 200
    OR v_target_phone IS DISTINCT FROM nullif(btrim(v_target_phone), '')
    OR length(v_target_phone) NOT BETWEEN 3 AND 100
    OR v_target_phone !~ '^\+?[()0-9 .-]+$'
    OR (p_source_transition_supplied AND (
      NOT p_origin_supplied
      OR p_source_transition_from_kind NOT IN ('PARTY_BACKED', 'COMMERCE_ONLY')
      OR p_source_transition_to_kind NOT IN ('PARTY_BACKED', 'COMMERCE_ONLY')
      OR p_source_transition_from_kind = p_source_transition_to_kind
      OR p_source_transition_to_kind IS DISTINCT FROM v_target_source_kind
    ))
    OR (NOT p_source_transition_supplied AND (
      p_source_transition_from_kind IS NOT NULL OR p_source_transition_to_kind IS NOT NULL
    ))
    OR (v_target_source_kind = 'PARTY_BACKED' AND
      (v_target_party_id IS NULL OR v_target_contact_id IS NULL OR
       coalesce(v_target_contact_revision, 0) < 1 OR v_target_postal IS NOT NULL))
    OR (v_target_source_kind = 'COMMERCE_ONLY' AND
      (v_target_party_id IS NOT NULL OR v_target_contact_id IS NOT NULL OR
       v_target_contact_revision IS NOT NULL OR v_target_postal IS NULL OR
       coalesce(v_target_postal->>'addressLine1', '') = '' OR
       coalesce(v_target_postal->>'city', '') = '' OR
       coalesce(v_target_postal->>'postalCode', '') = '' OR
       coalesce(v_target_postal->>'countryCode', '') !~ '^[A-Z]{2}$'))
    OR v_target_source_kind NOT IN ('PARTY_BACKED', 'COMMERCE_ONLY')
  THEN
    RETURN QUERY SELECT 'INVALID'::text, v_address.saved_address_id::text,
      v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;

  IF p_origin_supplied
    AND v_target_source_kind IS DISTINCT FROM v_address.source_kind
    AND (
      NOT p_source_transition_supplied
      OR p_source_transition_from_kind IS DISTINCT FROM v_address.source_kind
      OR p_source_transition_to_kind IS DISTINCT FROM v_target_source_kind
    )
  THEN
    RETURN QUERY SELECT 'SOURCE_TRANSITION_REQUIRED'::text, v_address.saved_address_id::text,
      v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;

  IF (
    v_address.label IS NOT DISTINCT FROM v_target_label AND
    v_address.recipient_name IS NOT DISTINCT FROM v_target_recipient AND
    v_address.organization_name IS NOT DISTINCT FROM v_target_company AND
    v_address.phone_number IS NOT DISTINCT FROM v_target_phone AND
    v_address.source_kind = v_target_source_kind AND
    v_address.purposes = to_jsonb(v_purposes) AND
    v_address.party_resource_id IS NOT DISTINCT FROM v_target_party_id AND
    v_address.party_contact_point_resource_id IS NOT DISTINCT FROM v_target_contact_id AND
    v_address.party_contact_point_revision IS NOT DISTINCT FROM v_target_contact_revision AND
    v_address.address_line_1 IS NOT DISTINCT FROM v_target_postal->>'addressLine1' AND
    v_address.address_line_2 IS NOT DISTINCT FROM v_target_postal->>'addressLine2' AND
    v_address.locality IS NOT DISTINCT FROM v_target_postal->>'city' AND
    v_address.administrative_area IS NOT DISTINCT FROM v_target_postal->>'region' AND
    v_address.postal_code IS NOT DISTINCT FROM v_target_postal->>'postalCode' AND
    v_address.country_code IS NOT DISTINCT FROM v_target_postal->>'countryCode'
  ) THEN
    RETURN QUERY SELECT 'UNCHANGED'::text, v_address.saved_address_id::text,
      v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;
  IF v_address.last_action_invocation_id = p_action_invocation_id THEN
    RETURN QUERY SELECT 'REVISION_CONFLICT'::text, v_address.saved_address_id::text,
      v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;
  IF p_expected_revision <> v_address.revision THEN
    RETURN QUERY SELECT 'REVISION_CONFLICT'::text, v_address.saved_address_id::text,
      v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;

  SELECT coalesce(array_agg(default_record.default_kind ORDER BY default_record.default_kind), ARRAY[]::text[])
    INTO v_cleared
    FROM commerce_customer_context.customer_address_defaults AS default_record
   WHERE default_record.tenant_id = p_tenant_id
     AND default_record.legal_entity_id = p_legal_entity_id
     AND default_record.customer_profile_id = v_profile_id
     AND default_record.saved_address_id = v_address.saved_address_id
     AND default_record.lifecycle = 'ACTIVE'
     AND default_record.effective_to IS NULL
     AND NOT (default_record.default_kind = ANY(v_purposes));
  IF array_length(v_cleared, 1) IS NOT NULL THEN
    SELECT greatest(v_now, max(default_record.effective_from) + interval '1 microsecond')
      INTO v_now
      FROM commerce_customer_context.customer_address_defaults AS default_record
     WHERE default_record.tenant_id = p_tenant_id
       AND default_record.legal_entity_id = p_legal_entity_id
       AND default_record.customer_profile_id = v_profile_id
       AND default_record.saved_address_id = v_address.saved_address_id
       AND default_record.lifecycle = 'ACTIVE'
       AND default_record.effective_to IS NULL
       AND NOT (default_record.default_kind = ANY(v_purposes));
    UPDATE commerce_customer_context.customer_address_defaults AS default_record
       SET effective_to = v_now, lifecycle = 'ENDED',
           action_invocation_id = p_action_invocation_id,
           actor_principal_id = p_actor_principal_id,
           reason = p_reason,
           recorded_at = v_now
     WHERE default_record.tenant_id = p_tenant_id
       AND default_record.legal_entity_id = p_legal_entity_id
       AND default_record.customer_profile_id = v_profile_id
       AND default_record.saved_address_id = v_address.saved_address_id
       AND default_record.lifecycle = 'ACTIVE'
       AND default_record.effective_to IS NULL
       AND NOT (default_record.default_kind = ANY(v_purposes));
    SELECT coalesce(setting.current_revision, 0) + 1 INTO v_default_revision
      FROM (SELECT 1) AS seed
      LEFT JOIN commerce_customer_context.customer_setting_revisions AS setting
        ON setting.tenant_id = p_tenant_id AND setting.legal_entity_id = p_legal_entity_id
       AND setting.customer_profile_id = v_profile_id AND setting.setting_kind = 'ADDRESS_DEFAULTS';
    INSERT INTO commerce_customer_context.customer_setting_revisions (
      tenant_id, legal_entity_id, customer_profile_id, setting_kind, current_revision,
      last_action_invocation_id, updated_at
    ) VALUES (
      p_tenant_id, p_legal_entity_id, v_profile_id, 'ADDRESS_DEFAULTS', v_default_revision,
      p_action_invocation_id, v_now
    ) ON CONFLICT (tenant_id, legal_entity_id, customer_profile_id, setting_kind)
      DO UPDATE SET current_revision = excluded.current_revision,
                    last_action_invocation_id = excluded.last_action_invocation_id,
                    updated_at = excluded.updated_at;
  END IF;

  UPDATE commerce_customer_context.saved_addresses AS address
     SET label = v_target_label,
         recipient_name = v_target_recipient,
         organization_name = v_target_company,
         phone_number = v_target_phone,
         purposes = to_jsonb(v_purposes),
         source_kind = v_target_source_kind,
         party_resource_id = v_target_party_id,
         party_contact_point_resource_id = v_target_contact_id,
         party_contact_point_revision = v_target_contact_revision,
         address_line_1 = v_target_postal->>'addressLine1',
         address_line_2 = v_target_postal->>'addressLine2',
         locality = v_target_postal->>'city',
         administrative_area = v_target_postal->>'region',
         postal_code = v_target_postal->>'postalCode',
         country_code = v_target_postal->>'countryCode',
         revision = address.revision + 1,
         updated_at = v_now,
         last_action_invocation_id = p_action_invocation_id,
         last_actor_principal_id = p_actor_principal_id,
         last_reason = p_reason
   WHERE address.saved_address_id = v_address.saved_address_id
  RETURNING * INTO v_address;

  RETURN QUERY SELECT 'UPDATED'::text, v_address.saved_address_id::text,
    v_address.source_kind, v_address.label,
    ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
    v_address.party_resource_id, v_address.party_contact_point_resource_id,
    v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
    v_address.locality, v_address.administrative_area, v_address.postal_code,
    v_address.country_code, v_address.lifecycle, v_address.revision, v_cleared, v_address.recipient_name, v_address.organization_name, v_address.phone_number;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.update_saved_address(uuid, uuid, text, text, text, text, integer, boolean, text, boolean, text, boolean, text[], text, text, integer, jsonb, boolean, text, text, text, uuid, uuid, boolean, text, boolean, text, boolean, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.update_saved_address(uuid, uuid, text, text, text, text, integer, boolean, text, boolean, text, boolean, text[], text, text, integer, jsonb, boolean, text, text, text, uuid, uuid, boolean, text, boolean, text, boolean, text) TO ontos_runtime;
--> statement-breakpoint
DROP FUNCTION commerce_customer_context.remove_saved_address(uuid, uuid, text, text, text, text, integer, text, uuid, uuid);
--> statement-breakpoint
CREATE FUNCTION "commerce_customer_context"."remove_saved_address"(
  p_tenant_id uuid,
  p_legal_entity_id uuid,
  p_profile_resource_id text,
  p_profile_kind text,
  p_counterparty_resource_id text,
  p_saved_address_resource_id text,
  p_expected_revision integer,
  p_reason text,
  p_actor_principal_id uuid,
  p_action_invocation_id uuid
)
RETURNS TABLE (
  outcome text,
  saved_address_id text,
  source_kind text,
  label text,
  purposes text[],
  party_resource_id text,
  party_contact_point_resource_id text,
  party_contact_point_revision integer,
  address_line_1 text,
  address_line_2 text,
  city text,
  administrative_area text,
  postal_code text,
  country_code text,
  lifecycle text,
  revision integer,
  cleared_purposes text[],
  recipient_name text,
  organization_name text,
  phone_number text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, commerce_customer_context, pg_temp
AS $$
DECLARE
  v_profile_id uuid;
  v_address commerce_customer_context.saved_addresses%ROWTYPE;
  v_cleared text[] := ARRAY[]::text[];
  v_now timestamptz := clock_timestamp();
  v_default_revision integer;
BEGIN
  IF p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id', true), '')::uuid
    OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id', true), '')::uuid
  THEN
    RAISE EXCEPTION 'Commerce Customer Context routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_reason IS NULL
    OR p_reason IS DISTINCT FROM nullif(btrim(p_reason), '')
    OR length(p_reason) > 500
    OR p_expected_revision IS NULL
    OR p_expected_revision < 1
  THEN
    RETURN QUERY SELECT 'INVALID'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  SELECT profile.customer_profile_id INTO v_profile_id
    FROM commerce_customer_context.customer_profiles AS profile
   WHERE profile.tenant_id = p_tenant_id AND profile.legal_entity_id = p_legal_entity_id
     AND profile.customer_profile_id::text = p_profile_resource_id
     AND profile.profile_kind = p_profile_kind
  FOR UPDATE;
  IF v_profile_id IS NULL THEN
    RETURN QUERY SELECT 'PROFILE_NOT_FOUND'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF (p_profile_kind = 'RETAIL' AND (p_counterparty_resource_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM commerce_customer_context.retail_customer_profiles AS retail
       WHERE retail.tenant_id = p_tenant_id AND retail.legal_entity_id = p_legal_entity_id
         AND retail.retail_customer_profile_id = v_profile_id
    ))) OR (p_profile_kind = 'COUNTERPARTY' AND NOT EXISTS (
      SELECT 1 FROM commerce_customer_context.counterparty_purchasing_profiles AS counterparty
       WHERE counterparty.tenant_id = p_tenant_id AND counterparty.legal_entity_id = p_legal_entity_id
         AND counterparty.counterparty_purchasing_profile_id = v_profile_id
         AND counterparty.counterparty_resource_id = p_counterparty_resource_id
    ))
  THEN
    RETURN QUERY SELECT 'SUBJECT_MISMATCH'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT address.* INTO v_address
    FROM commerce_customer_context.saved_addresses AS address
   WHERE address.tenant_id = p_tenant_id AND address.legal_entity_id = p_legal_entity_id
     AND address.customer_profile_id = v_profile_id
     AND address.saved_address_id::text = p_saved_address_resource_id
  FOR UPDATE;
  IF v_address.saved_address_id IS NULL THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::text, NULL::text, NULL::text,
      ARRAY[]::text[], NULL::text, NULL::text, NULL::integer, NULL::text, NULL::text,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, 0, ARRAY[]::text[], NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;
  IF v_address.lifecycle = 'REMOVED' THEN
    RETURN QUERY SELECT 'ALREADY_REMOVED'::text, v_address.saved_address_id::text,
      v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;
  IF p_expected_revision <> v_address.revision THEN
    RETURN QUERY SELECT 'REVISION_CONFLICT'::text, v_address.saved_address_id::text,
      v_address.source_kind, v_address.label,
      ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
      v_address.party_resource_id, v_address.party_contact_point_resource_id,
      v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
      v_address.locality, v_address.administrative_area, v_address.postal_code,
      v_address.country_code, v_address.lifecycle, v_address.revision, ARRAY[]::text[], v_address.recipient_name, v_address.organization_name, v_address.phone_number;
    RETURN;
  END IF;

  SELECT coalesce(array_agg(default_record.default_kind ORDER BY default_record.default_kind), ARRAY[]::text[])
    INTO v_cleared
    FROM commerce_customer_context.customer_address_defaults AS default_record
   WHERE default_record.tenant_id = p_tenant_id AND default_record.legal_entity_id = p_legal_entity_id
     AND default_record.customer_profile_id = v_profile_id
     AND default_record.saved_address_id = v_address.saved_address_id
     AND default_record.lifecycle = 'ACTIVE' AND default_record.effective_to IS NULL;
  IF array_length(v_cleared, 1) IS NOT NULL THEN
    SELECT greatest(v_now, max(default_record.effective_from) + interval '1 microsecond') INTO v_now
      FROM commerce_customer_context.customer_address_defaults AS default_record
     WHERE default_record.tenant_id = p_tenant_id AND default_record.legal_entity_id = p_legal_entity_id
       AND default_record.customer_profile_id = v_profile_id
       AND default_record.saved_address_id = v_address.saved_address_id
       AND default_record.lifecycle = 'ACTIVE' AND default_record.effective_to IS NULL;
    UPDATE commerce_customer_context.customer_address_defaults AS default_record
       SET effective_to = v_now, lifecycle = 'ENDED',
           action_invocation_id = p_action_invocation_id,
           actor_principal_id = p_actor_principal_id,
           reason = p_reason,
           recorded_at = v_now
     WHERE default_record.tenant_id = p_tenant_id AND default_record.legal_entity_id = p_legal_entity_id
       AND default_record.customer_profile_id = v_profile_id
       AND default_record.saved_address_id = v_address.saved_address_id
       AND default_record.lifecycle = 'ACTIVE' AND default_record.effective_to IS NULL;
    SELECT coalesce(setting.current_revision, 0) + 1 INTO v_default_revision
      FROM (SELECT 1) AS seed
      LEFT JOIN commerce_customer_context.customer_setting_revisions AS setting
        ON setting.tenant_id = p_tenant_id AND setting.legal_entity_id = p_legal_entity_id
       AND setting.customer_profile_id = v_profile_id AND setting.setting_kind = 'ADDRESS_DEFAULTS';
    INSERT INTO commerce_customer_context.customer_setting_revisions (
      tenant_id, legal_entity_id, customer_profile_id, setting_kind, current_revision,
      last_action_invocation_id, updated_at
    ) VALUES (
      p_tenant_id, p_legal_entity_id, v_profile_id, 'ADDRESS_DEFAULTS', v_default_revision,
      p_action_invocation_id, v_now
    ) ON CONFLICT (tenant_id, legal_entity_id, customer_profile_id, setting_kind)
      DO UPDATE SET current_revision = excluded.current_revision,
                    last_action_invocation_id = excluded.last_action_invocation_id,
                    updated_at = excluded.updated_at;
  END IF;

  UPDATE commerce_customer_context.saved_addresses AS address
     SET lifecycle = 'REMOVED', removed_at = v_now, revision = address.revision + 1,
         updated_at = v_now, last_action_invocation_id = p_action_invocation_id,
         last_actor_principal_id = p_actor_principal_id, last_reason = p_reason
   WHERE address.saved_address_id = v_address.saved_address_id
  RETURNING * INTO v_address;
  RETURN QUERY SELECT 'REMOVED'::text, v_address.saved_address_id::text,
    v_address.source_kind, v_address.label,
    ARRAY(SELECT jsonb_array_elements_text(v_address.purposes) ORDER BY 1),
    v_address.party_resource_id, v_address.party_contact_point_resource_id,
    v_address.party_contact_point_revision, v_address.address_line_1, v_address.address_line_2,
    v_address.locality, v_address.administrative_area, v_address.postal_code,
    v_address.country_code, v_address.lifecycle, v_address.revision, v_cleared, v_address.recipient_name, v_address.organization_name, v_address.phone_number;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.remove_saved_address(uuid, uuid, text, text, text, text, integer, text, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.remove_saved_address(uuid, uuid, text, text, text, text, integer, text, uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_customer_context.authorize_saved_address_source(
 p_tenant_id uuid,p_legal_entity_id uuid,p_actor_id uuid,p_invocation_id uuid,p_action_key text,p_request_hash text,p_input jsonb
) RETURNS TABLE(outcome text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,commerce_customer_context,pg_temp SET row_security=on AS $$
DECLARE v_source jsonb:=p_input->'source'; v_profile_id uuid:=(p_input->'profile'->'profileRef'->>'resourceId')::uuid;
 v_binding commerce_customer_context.saved_address_source_bindings%ROWTYPE;
 v_receipt commerce_customer_context.saved_address_source_receipts%ROWTYPE;
 v_address commerce_customer_context.saved_addresses%ROWTYPE;
BEGIN
 IF p_tenant_id IS NULL OR p_legal_entity_id IS NULL OR p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id',true),'')::uuid OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id',true),'')::uuid THEN RAISE EXCEPTION 'Commerce scope mismatch' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('ccc.saved-address-source:'||p_tenant_id::text||':'||p_legal_entity_id::text||':'||v_profile_id::text||':'||(v_source->'identity'->>'issuer')||':'||(v_source->'identity'->>'namespace')||':'||(v_source->'identity'->>'recordType')||':'||(v_source->'identity'->>'recordId'),0));
 PERFORM 1 FROM commerce_customer_context.saved_address_source_routes r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.active AND r.principal_id=p_actor_id AND r.route_ref=v_source->'identity'->>'routeRef' AND r.route_revision=v_source->>'routeRevision' AND r.mapping_revision=v_source->>'mappingRevision' AND r.issuer=v_source->'identity'->>'issuer' AND r.namespace=v_source->'identity'->>'namespace' AND r.record_type=v_source->'identity'->>'recordType' FOR SHARE;
 IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text; RETURN; END IF;
 IF p_input->'profile'->'profileRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text OR NOT EXISTS(SELECT 1 FROM commerce_customer_context.customer_profiles p WHERE p.tenant_id=p_tenant_id AND p.legal_entity_id=p_legal_entity_id AND p.customer_profile_id=v_profile_id AND p.profile_kind=p_input->'profile'->>'kind' AND p.lifecycle='ACTIVE') THEN RETURN QUERY SELECT 'TARGET_INELIGIBLE'::text; RETURN; END IF;
 SELECT * INTO v_receipt FROM commerce_customer_context.saved_address_source_receipts r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.issuer=v_source->'identity'->>'issuer' AND r.namespace=v_source->'identity'->>'namespace' AND r.effect_id=v_source->>'effectId';
 IF FOUND THEN
  IF v_receipt.actor_principal_id<>p_actor_id OR v_receipt.action_key<>p_action_key OR v_receipt.request_hash<>p_request_hash OR v_receipt.source<>v_source THEN RETURN QUERY SELECT 'SOURCE_CONFLICT'::text; ELSE RETURN QUERY SELECT 'RECOVERY_REQUIRED'::text; END IF; RETURN;
 END IF;
 SELECT * INTO v_binding FROM commerce_customer_context.saved_address_source_bindings b WHERE b.tenant_id=p_tenant_id AND b.legal_entity_id=p_legal_entity_id AND b.customer_profile_id=v_profile_id AND b.issuer=v_source->'identity'->>'issuer' AND b.namespace=v_source->'identity'->>'namespace' AND b.record_type=v_source->'identity'->>'recordType' AND b.record_id=v_source->'identity'->>'recordId';
 IF FOUND THEN
  IF (v_source->>'order')::integer<v_binding.source_order THEN RETURN QUERY SELECT 'SOURCE_STALE'::text; RETURN; END IF;
  IF (v_source->>'order')::integer=v_binding.source_order OR v_source->>'revision'=v_binding.source_revision THEN RETURN QUERY SELECT 'SOURCE_CONFLICT'::text; RETURN; END IF;
  IF p_input->>'operation'='ADD' THEN
   PERFORM 1 FROM commerce_customer_context.saved_addresses a WHERE a.tenant_id=p_tenant_id AND a.legal_entity_id=p_legal_entity_id AND a.saved_address_id=v_binding.saved_address_id AND a.lifecycle='REMOVED';
   IF NOT FOUND THEN RETURN QUERY SELECT 'TARGET_ALREADY_BOUND'::text; RETURN; END IF;
   RETURN QUERY SELECT 'AUTHORIZED'::text; RETURN;
  END IF;
  IF v_binding.saved_address_id IS DISTINCT FROM (p_input->'savedAddressRef'->>'resourceId')::uuid OR v_source->>'nativeAddressId' IS DISTINCT FROM v_binding.saved_address_id::text THEN RETURN QUERY SELECT 'SOURCE_CONFLICT'::text; RETURN; END IF;
  SELECT * INTO v_address FROM commerce_customer_context.saved_addresses a WHERE a.tenant_id=p_tenant_id AND a.legal_entity_id=p_legal_entity_id AND a.saved_address_id=v_binding.saved_address_id AND a.customer_profile_id=v_profile_id FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'TARGET_INELIGIBLE'::text; RETURN; END IF;
  IF p_input->>'operation'='REMOVE' OR NOT (p_input ? 'purposes') THEN
   IF NOT (v_source->'purposes' @> v_address.purposes AND v_source->'purposes' <@ v_address.purposes) THEN RETURN QUERY SELECT 'SOURCE_CONFLICT'::text; RETURN; END IF;
  END IF;
 ELSIF p_input->>'operation'<>'ADD' THEN RETURN QUERY SELECT 'SOURCE_CONFLICT'::text; RETURN;
 END IF;
 RETURN QUERY SELECT 'AUTHORIZED'::text;
END; $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_customer_context.record_saved_address_source_receipt(
 p_tenant_id uuid,p_legal_entity_id uuid,p_actor_id uuid,p_invocation_id uuid,p_action_key text,p_request_hash text,p_auth_context_ref text,p_source jsonb,p_result jsonb
) RETURNS TABLE(outcome text) LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,commerce_customer_context,pg_temp SET row_security=on AS $$
DECLARE v_profile_id uuid:=(p_result->'profile'->'profileRef'->>'resourceId')::uuid;
 v_address_id uuid:=(p_result->'savedAddressRef'->>'resourceId')::uuid;
 v_existing commerce_customer_context.saved_address_source_receipts%ROWTYPE;
BEGIN
 IF p_tenant_id IS NULL OR p_legal_entity_id IS NULL OR p_tenant_id IS DISTINCT FROM nullif(current_setting('ontos.tenant_id',true),'')::uuid OR p_legal_entity_id IS DISTINCT FROM nullif(current_setting('ontos.legal_entity_id',true),'')::uuid THEN RAISE EXCEPTION 'Commerce scope mismatch' USING ERRCODE='42501'; END IF;
 IF p_result-ARRAY['actionInvocationId','operation','outcome','profile','savedAddressRef','revision','clearedDefaults','requestHash']<> '{}'::jsonb OR p_source-ARRAY['identity','effectId','mappingRevision','routeRevision','order','revision','purposes','nativeAddressId']<>'{}'::jsonb OR (p_source->'identity')-ARRAY['issuer','namespace','recordType','recordId','occurrenceId','routeRef']<>'{}'::jsonb THEN RETURN QUERY SELECT 'CONFLICT'::text; RETURN; END IF;
 IF p_result->>'actionInvocationId' IS DISTINCT FROM p_invocation_id::text OR p_result->>'requestHash' IS DISTINCT FROM p_request_hash OR p_result->'profile'->'profileRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text OR p_result->'savedAddressRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text OR p_action_key IS DISTINCT FROM 'commerce.customer-context.'||lower(p_result->>'operation')||'-saved-address' OR p_auth_context_ref IS NULL OR btrim(p_auth_context_ref)='' THEN RETURN QUERY SELECT 'CONFLICT'::text; RETURN; END IF;
 PERFORM 1 FROM commerce_customer_context.saved_address_source_routes r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.active AND r.principal_id=p_actor_id AND r.route_ref=p_source->'identity'->>'routeRef' AND r.route_revision=p_source->>'routeRevision' AND r.mapping_revision=p_source->>'mappingRevision' AND r.issuer=p_source->'identity'->>'issuer' AND r.namespace=p_source->'identity'->>'namespace' AND r.record_type=p_source->'identity'->>'recordType' FOR SHARE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM commerce_customer_context.saved_addresses a WHERE a.tenant_id=p_tenant_id AND a.legal_entity_id=p_legal_entity_id AND a.customer_profile_id=v_profile_id AND a.saved_address_id=v_address_id AND a.revision=(p_result->>'revision')::integer) THEN RETURN QUERY SELECT 'CONFLICT'::text; RETURN; END IF;
 SELECT * INTO v_existing FROM commerce_customer_context.saved_address_source_receipts r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.issuer=p_source->'identity'->>'issuer' AND r.namespace=p_source->'identity'->>'namespace' AND r.effect_id=p_source->>'effectId';
 IF FOUND THEN
  IF v_existing.action_invocation_id=p_invocation_id AND v_existing.actor_principal_id=p_actor_id AND v_existing.action_key=p_action_key AND v_existing.request_hash=p_request_hash AND v_existing.recorded_auth_context_ref=p_auth_context_ref AND v_existing.source=p_source AND v_existing.result=p_result THEN RETURN QUERY SELECT 'RECORDED'::text; ELSE RETURN QUERY SELECT 'CONFLICT'::text; END IF; RETURN;
 END IF;
 IF EXISTS(SELECT 1 FROM commerce_customer_context.saved_address_source_bindings b WHERE b.tenant_id=p_tenant_id AND b.legal_entity_id=p_legal_entity_id AND b.saved_address_id=v_address_id AND (b.issuer<>p_source->'identity'->>'issuer' OR b.namespace<>p_source->'identity'->>'namespace' OR b.record_type<>p_source->'identity'->>'recordType' OR b.record_id<>p_source->'identity'->>'recordId' OR b.customer_profile_id<>v_profile_id)) THEN RETURN QUERY SELECT 'CONFLICT'::text; RETURN; END IF;
 INSERT INTO commerce_customer_context.saved_address_source_bindings(tenant_id,legal_entity_id,issuer,namespace,record_type,record_id,customer_profile_id,saved_address_id,source_order,source_revision) VALUES(p_tenant_id,p_legal_entity_id,p_source->'identity'->>'issuer',p_source->'identity'->>'namespace',p_source->'identity'->>'recordType',p_source->'identity'->>'recordId',v_profile_id,v_address_id,(p_source->>'order')::integer,p_source->>'revision') ON CONFLICT(tenant_id,legal_entity_id,issuer,namespace,record_type,record_id,customer_profile_id) DO UPDATE SET saved_address_id=excluded.saved_address_id,source_order=excluded.source_order,source_revision=excluded.source_revision WHERE (saved_address_source_bindings.saved_address_id=excluded.saved_address_id OR EXISTS(SELECT 1 FROM commerce_customer_context.saved_addresses removed WHERE removed.tenant_id=p_tenant_id AND removed.legal_entity_id=p_legal_entity_id AND removed.saved_address_id=saved_address_source_bindings.saved_address_id AND removed.lifecycle='REMOVED')) AND saved_address_source_bindings.source_order<excluded.source_order AND saved_address_source_bindings.source_revision<>excluded.source_revision;
 IF NOT FOUND THEN RETURN QUERY SELECT 'CONFLICT'::text; RETURN; END IF;
 INSERT INTO commerce_customer_context.saved_address_source_receipts(tenant_id,legal_entity_id,issuer,namespace,effect_id,action_invocation_id,actor_principal_id,action_key,request_hash,recorded_auth_context_ref,source,result) VALUES(p_tenant_id,p_legal_entity_id,p_source->'identity'->>'issuer',p_source->'identity'->>'namespace',p_source->>'effectId',p_invocation_id,p_actor_id,p_action_key,p_request_hash,p_auth_context_ref,p_source,p_result);
 RETURN QUERY SELECT 'RECORDED'::text;
END; $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_customer_context.customer_profile_source_item(p_tenant_id uuid,p_legal_entity_id uuid,p_binding jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path=pg_catalog,commerce_customer_context,pg_temp
AS $$
DECLARE v_profile record;v_ref jsonb;v_subject jsonb;v_note jsonb;
BEGIN
  IF p_binding->>'profile_kind'='RETAIL' AND p_binding->>'legal_entity_id'<>p_legal_entity_id::text THEN RETURN NULL;END IF;
  SELECT * INTO v_profile FROM commerce_customer_context.read_customer_profile(p_tenant_id,p_legal_entity_id,(p_binding->>'customer_profile_id')::uuid,p_binding->>'profile_kind');
  IF v_profile.outcome<>'PROFILE_AVAILABLE' THEN RETURN NULL;END IF;
  v_ref:=jsonb_build_object('moduleId','commerce.customer-context','resourceId',p_binding->>'customer_profile_id','resourceType',CASE WHEN p_binding->>'profile_kind'='RETAIL' THEN 'commerce.customer-context.retail-customer-profile' ELSE 'commerce.customer-context.counterparty-purchasing-profile' END,'tenantId',p_tenant_id::text,'kind',p_binding->>'profile_kind');
  IF p_binding->>'profile_kind'='RETAIL' THEN
    IF v_profile.payload->'subject'->>'partyResourceId' IS DISTINCT FROM p_binding->>'party_resource_id' THEN RETURN NULL;END IF;
    v_subject:=jsonb_build_object('kind','RETAIL','partyRef',jsonb_build_object('moduleId','party.registry','resourceType','party.registry.party','resourceId',p_binding->>'party_resource_id','tenantId',p_tenant_id::text),'sellingLegalEntityRef',jsonb_build_object('moduleId','core.identity','resourceType','core.identity.legal-entity','resourceId',p_legal_entity_id::text,'tenantId',p_tenant_id::text));
  ELSE
    IF v_profile.payload->'subject'->>'counterpartyResourceId' IS DISTINCT FROM p_binding->'source_intent'->'subject'->'counterpartyRef'->>'resourceId' THEN RETURN NULL;END IF;
    v_subject:=jsonb_build_object('kind','COUNTERPARTY','counterpartyRef',p_binding->'source_intent'->'subject'->'counterpartyRef');
  END IF;
  SELECT CASE WHEN p.note IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('note',p.note) END INTO v_note FROM commerce_customer_context.customer_profiles p WHERE p.tenant_id=p_tenant_id AND p.legal_entity_id=p_legal_entity_id AND p.customer_profile_id=(p_binding->>'customer_profile_id')::uuid;
  RETURN coalesce(v_note,'{}'::jsonb)||jsonb_build_object('partySourceReference',p_binding->'source_intent'->'partySourceReference','source',p_binding->'source_intent'->'source','partyRef',jsonb_build_object('moduleId','party.registry','resourceType','party.registry.party','resourceId',p_binding->>'party_resource_id','tenantId',p_tenant_id::text),'profile',jsonb_build_object('profileRef',v_ref,'subject',v_subject,'revision',v_profile.payload->'revision','state',v_profile.payload->'state'));
END;$$;
--> statement-breakpoint
CREATE FUNCTION commerce_customer_context.set_customer_profile_note(p_tenant_id uuid,p_legal_entity_id uuid,p_principal_id uuid,p_input jsonb)
RETURNS TABLE(outcome text,changed boolean) LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path=pg_catalog,commerce_customer_context,pg_temp
AS $$
DECLARE v_source jsonb:=p_input->'source';v_profile commerce_customer_context.customer_profiles%ROWTYPE;v_note text:=p_input->>'note';
BEGIN
  PERFORM commerce_customer_context.assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  PERFORM 1 FROM commerce_customer_context.customer_profile_source_routes r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.route_id=v_source->'route'->>'id' AND r.route_revision=v_source->'route'->>'revision' AND r.mapping_revision=v_source->>'mappingRevision' AND r.issuer=v_source->>'issuer' AND r.namespace=v_source->>'namespace' AND r.record_type=v_source->>'recordType' AND r.principal_id=p_principal_id AND r.active FOR SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,false;RETURN;END IF;
  SELECT p.* INTO v_profile FROM commerce_customer_context.customer_profiles p
    JOIN commerce_customer_context.customer_profile_source_bindings b ON b.tenant_id=p.tenant_id AND b.customer_profile_id=p.customer_profile_id AND b.profile_kind=p.profile_kind
    WHERE p.tenant_id=p_tenant_id AND p.legal_entity_id=p_legal_entity_id
      AND p.customer_profile_id=(p_input->'profileRef'->>'resourceId')::uuid AND p.profile_kind=p_input->'profileRef'->>'kind'
      AND p_input->'profileRef'->>'tenantId'=p_tenant_id::text
      AND b.issuer=v_source->>'issuer' AND b.namespace=v_source->>'namespace' AND b.record_type=v_source->>'recordType' AND b.record_id=v_source->>'recordId'
    FOR UPDATE OF p;
  IF NOT FOUND OR v_profile.lifecycle='ARCHIVED' THEN RETURN QUERY SELECT 'PROFILE_INELIGIBLE'::text,false;RETURN;END IF;
  IF v_profile.note IS NOT DISTINCT FROM v_note THEN RETURN QUERY SELECT 'APPLIED'::text,false;RETURN;END IF;
  UPDATE commerce_customer_context.customer_profiles SET note=v_note,updated_at=clock_timestamp() WHERE customer_profile_id=v_profile.customer_profile_id;
  RETURN QUERY SELECT 'APPLIED'::text,true;
END;$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.set_customer_profile_note(uuid,uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.set_customer_profile_note(uuid,uuid,uuid,jsonb) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_customer_context.read_customer_profile_source_facts(p_tenant_id uuid,p_legal_entity_id uuid,p_principal_id uuid,p_input jsonb)
RETURNS TABLE(outcome text,result jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path=pg_catalog,commerce_customer_context,pg_temp
AS $$
DECLARE v_items jsonb;v_now timestamptz:=clock_timestamp();
BEGIN
  PERFORM commerce_customer_context.assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  PERFORM 1 FROM commerce_customer_context.customer_profile_source_routes r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.route_id=p_input->'route'->>'id' AND r.route_revision=p_input->'route'->>'revision' AND r.mapping_revision=p_input->>'mappingRevision' AND r.issuer=p_input->>'issuer' AND r.namespace=p_input->>'namespace' AND r.record_type=p_input->>'recordType' AND (r.principal_id=p_principal_id OR p_principal_id=ANY(r.source_reader_principal_ids)) AND r.active FOR SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb;RETURN;END IF;
  SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'profileRef',requested.ref,
      'recordId',binding.record_id,
      'partyRef',jsonb_build_object('moduleId','party.registry','resourceType','party.registry.party','resourceId',binding.party_resource_id,'tenantId',p_tenant_id::text),
      'counterpartyRef',CASE WHEN company.counterparty_resource_id IS NULL THEN NULL ELSE jsonb_build_object('moduleId','party.registry','resourceType','party.registry.counterparty','resourceId',company.counterparty_resource_id,'tenantId',p_tenant_id::text) END,
      'ico',ico.normalized_value,
      'note',profile.note,
      'priceGroupAssignment',CASE WHEN assigned.customer_price_group_assignment_id IS NULL THEN NULL ELSE jsonb_build_object(
        'assignmentRef',jsonb_build_object('moduleId','commerce.customer-context','resourceType','commerce.customer-context.customer-price-group-assignment','resourceId',assigned.customer_price_group_assignment_id::text,'tenantId',p_tenant_id::text),
        'revision',assigned.revision,
        'priceGroupRef',jsonb_build_object('moduleId',assigned.price_group_module_id,'resourceType',assigned.price_group_resource_type,'resourceId',assigned.price_group_resource_id,'tenantId',p_tenant_id::text),
        'effectiveFrom',to_char(assigned.effective_from AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'effectiveTo',to_char(assigned.effective_to AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END
    )) ORDER BY requested.position),'[]'::jsonb) INTO v_items
  FROM (SELECT DISTINCT ON (element.value->>'resourceId') element.value AS ref,element.ordinality AS position
          FROM jsonb_array_elements(p_input->'profileRefs') WITH ORDINALITY AS element
         ORDER BY element.value->>'resourceId',element.ordinality) AS requested
  JOIN commerce_customer_context.customer_profiles AS profile
    ON profile.tenant_id=p_tenant_id AND profile.legal_entity_id=p_legal_entity_id
      AND profile.customer_profile_id=(requested.ref->>'resourceId')::uuid AND profile.profile_kind=requested.ref->>'kind'
      AND requested.ref->>'tenantId'=p_tenant_id::text
  CROSS JOIN LATERAL (SELECT b.record_id,b.party_resource_id FROM commerce_customer_context.customer_profile_source_bindings AS b
    WHERE b.tenant_id=p_tenant_id AND b.customer_profile_id=profile.customer_profile_id AND b.profile_kind=profile.profile_kind
      AND b.issuer=p_input->>'issuer' AND b.namespace=p_input->>'namespace' AND b.record_type=p_input->>'recordType'
      AND (b.profile_kind='COUNTERPARTY' OR b.legal_entity_id=p_legal_entity_id)
    ORDER BY b.recorded_at DESC,b.record_id COLLATE "C" LIMIT 1) AS binding
  LEFT JOIN commerce_customer_context.counterparty_purchasing_profiles AS company
    ON company.tenant_id=p_tenant_id AND company.legal_entity_id=p_legal_entity_id AND company.counterparty_purchasing_profile_id=profile.customer_profile_id
  LEFT JOIN commerce_customer_context.customer_profile_ico_assertions AS ico
    ON ico.tenant_id=p_tenant_id AND ico.customer_profile_id=profile.customer_profile_id AND ico.is_current
  LEFT JOIN LATERAL (SELECT a.* FROM commerce_customer_context.customer_price_group_assignments AS a
    WHERE a.tenant_id=p_tenant_id AND a.legal_entity_id=p_legal_entity_id AND a.customer_profile_id=profile.customer_profile_id
      AND a.lifecycle='ACTIVE' AND a.effective_from<=v_now AND (a.effective_to IS NULL OR v_now<a.effective_to)
    ORDER BY a.effective_from DESC,a.customer_price_group_assignment_id DESC LIMIT 1) AS assigned ON true;
  RETURN QUERY SELECT 'AVAILABLE'::text,jsonb_build_object('items',v_items);
END;$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.read_customer_profile_source_facts(uuid,uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.read_customer_profile_source_facts(uuid,uuid,uuid,jsonb) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_customer_context.read_saved_address_source_bindings(p_tenant_id uuid,p_legal_entity_id uuid,p_principal_id uuid,p_input jsonb)
RETURNS TABLE(outcome text,result jsonb) LANGUAGE plpgsql SECURITY DEFINER
SET row_security = on
SET search_path=pg_catalog,commerce_customer_context,pg_temp
AS $$
DECLARE v_profile_id uuid:=(p_input->'profile'->'profileRef'->>'resourceId')::uuid;v_items jsonb;
BEGIN
  PERFORM commerce_customer_context.assert_profile_operation_scope(p_tenant_id,p_legal_entity_id);
  PERFORM 1 FROM commerce_customer_context.saved_address_source_routes r WHERE r.tenant_id=p_tenant_id AND r.legal_entity_id=p_legal_entity_id AND r.active AND r.principal_id=p_principal_id AND r.route_ref=p_input->'route'->>'id' AND r.route_revision=p_input->'route'->>'revision' AND r.mapping_revision=p_input->>'mappingRevision' AND r.issuer=p_input->>'issuer' AND r.namespace=p_input->>'namespace' AND r.record_type=p_input->>'recordType';
  IF NOT FOUND THEN RETURN QUERY SELECT 'SOURCE_AUTHORITY_DENIED'::text,NULL::jsonb;RETURN;END IF;
  IF p_input->'profile'->'profileRef'->>'tenantId' IS DISTINCT FROM p_tenant_id::text OR NOT EXISTS(
    SELECT 1 FROM commerce_customer_context.customer_profiles p
    WHERE p.tenant_id=p_tenant_id AND p.legal_entity_id=p_legal_entity_id AND p.customer_profile_id=v_profile_id AND p.profile_kind=p_input->'profile'->>'kind'
      AND (p.profile_kind='RETAIL' OR EXISTS(SELECT 1 FROM commerce_customer_context.counterparty_purchasing_profiles c WHERE c.tenant_id=p_tenant_id AND c.legal_entity_id=p_legal_entity_id AND c.counterparty_purchasing_profile_id=v_profile_id AND c.counterparty_resource_id=p_input->'profile'->'counterpartyRef'->>'resourceId'))) THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text,NULL::jsonb;RETURN;
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
      'recordId',b.record_id,
      'sourceOrder',b.source_order,
      'sourceRevision',b.source_revision,
      'savedAddressRef',jsonb_build_object('moduleId','commerce.customer-context','resourceType','commerce.customer-context.saved-address','resourceId',a.saved_address_id::text,'tenantId',p_tenant_id::text),
      'revision',a.revision,
      'lifecycle',a.lifecycle,
      'originKind',a.source_kind,
      'purposes',a.purposes,
      'label',a.label,
      'recipientName',a.recipient_name,
      'companyName',a.organization_name,
      'phone',a.phone_number,
      'postalAddress',CASE WHEN a.source_kind<>'COMMERCE_ONLY' THEN NULL ELSE jsonb_build_object('addressLine1',a.address_line_1,'addressLine2',a.address_line_2,'city',a.locality,'region',a.administrative_area,'postalCode',a.postal_code,'countryCode',a.country_code) END
    )) ORDER BY b.record_id COLLATE "C"),'[]'::jsonb) INTO v_items
  FROM commerce_customer_context.saved_address_source_bindings AS b
  JOIN commerce_customer_context.saved_addresses AS a ON a.tenant_id=b.tenant_id AND a.legal_entity_id=b.legal_entity_id AND a.saved_address_id=b.saved_address_id AND a.customer_profile_id=b.customer_profile_id
  WHERE b.tenant_id=p_tenant_id AND b.legal_entity_id=p_legal_entity_id AND b.customer_profile_id=v_profile_id
    AND b.issuer=p_input->>'issuer' AND b.namespace=p_input->>'namespace' AND b.record_type=p_input->>'recordType';
  RETURN QUERY SELECT 'AVAILABLE'::text,jsonb_build_object('addresses',v_items);
END;$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_customer_context.read_saved_address_source_bindings(uuid,uuid,uuid,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_customer_context.read_saved_address_source_bindings(uuid,uuid,uuid,jsonb) TO ontos_runtime;
