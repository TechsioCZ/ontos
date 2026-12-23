CREATE OR REPLACE FUNCTION commerce_search.commerce_search_attach_group_units(uuid, uuid, text, jsonb, integer)
RETURNS TABLE ("sliceId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
    
    IF jsonb_typeof($4) IS DISTINCT FROM 'array' THEN RETURN; END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements($4) AS wanted(w)
      WHERE (jsonb_typeof(w->'storefrontAppId') = 'string' AND w->>'storefrontAppId' <> ''
        AND jsonb_typeof(w->'languageTag') = 'string' AND w->>'languageTag' <> ''
        AND jsonb_typeof(w->'profileFingerprint') = 'string' AND w->>'profileFingerprint' <> ''
        AND (w->>'group' = 'CATEGORIES' OR (w->>'group' = 'CONTENT'
          AND w->>'channel' IN ('B2B', 'B2C') AND jsonb_typeof(w->'storefrontApplicationId') = 'string'
          AND w->>'storefrontApplicationId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))) IS NOT TRUE
    ) THEN RETURN; END IF;
    INSERT INTO commerce_search.configuration_heads (tenant_id, initial_defaults_version) VALUES ($1, 'ontos-commerce-search-defaults-v2')
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 AND h.active_generation = $5
    ) THEN RETURN; END IF;
  RETURN QUERY
    WITH wanted AS (SELECT w->>'storefrontAppId' AS storefront, w->>'languageTag' AS language,
        w->>'group' AS grp, w->>'profileFingerprint' AS fingerprint, w->>'channel' AS channel,
        lower(w->>'storefrontApplicationId') AS registration
      FROM jsonb_array_elements($4) AS wanted(w)),
    next AS (
      SELECT s.slice_id,
        CASE WHEN EXISTS (
        SELECT 1 FROM wanted w WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.grp = 'CATEGORIES' OR (w.channel = s.channel AND w.registration = lower(s.planned_from->>'storefrontApplicationId'))) AND w.grp = 'CATEGORIES'
      ) THEN coalesce((
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND (u.group_kind = 'CATEGORIES' OR (u.channel = s.channel AND u.storefront_application_id::text = lower(s.planned_from->>'storefrontApplicationId'))) AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.grp = 'CATEGORIES' OR (w.channel = s.channel AND w.registration = lower(s.planned_from->>'storefrontApplicationId'))) AND w.grp = 'CATEGORIES'
      ), (
        SELECT u.unit_id FROM commerce_search.discovery_group_units u
        WHERE u.tenant_id = s.tenant_id AND u.unit_id = s.category_unit_id AND u.state = 'SERVING'
          AND u.group_kind = 'CATEGORIES' AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = s.storefront_app_id AND u.language_tag = s.language_tag AND (u.group_kind = 'CATEGORIES' OR (u.channel = s.channel AND u.storefront_application_id::text = lower(s.planned_from->>'storefrontApplicationId')))
      )) END AS category,
        CASE WHEN EXISTS (
        SELECT 1 FROM wanted w WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.grp = 'CATEGORIES' OR (w.channel = s.channel AND w.registration = lower(s.planned_from->>'storefrontApplicationId'))) AND w.grp = 'CONTENT'
      ) THEN coalesce((
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND (u.group_kind = 'CATEGORIES' OR (u.channel = s.channel AND u.storefront_application_id::text = lower(s.planned_from->>'storefrontApplicationId'))) AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.grp = 'CATEGORIES' OR (w.channel = s.channel AND w.registration = lower(s.planned_from->>'storefrontApplicationId'))) AND w.grp = 'CONTENT'
      ), (
        SELECT u.unit_id FROM commerce_search.discovery_group_units u
        WHERE u.tenant_id = s.tenant_id AND u.unit_id = s.content_unit_id AND u.state = 'SERVING'
          AND u.group_kind = 'CONTENT' AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = s.storefront_app_id AND u.language_tag = s.language_tag AND ((u.group_kind = 'CATEGORIES' OR (u.channel = s.channel AND u.storefront_application_id::text = lower(s.planned_from->>'storefrontApplicationId'))) OR (u.channel IS NULL AND u.storefront_application_id IS NULL))
      )) END AS content
      FROM commerce_search.discovery_slices s
      WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state = 'ACTIVE'
    )
    UPDATE commerce_search.discovery_slices s
    SET category_unit_id = n.category, content_unit_id = n.content
    FROM next n
    WHERE s.tenant_id = $1 AND s.slice_id = n.slice_id
      AND (s.category_unit_id IS DISTINCT FROM n.category OR s.content_unit_id IS DISTINCT FROM n.content)
    RETURNING s.slice_id;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_retire_group_units(uuid, uuid, text, jsonb)
RETURNS TABLE ("unitId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
    
    IF jsonb_typeof($4) IS DISTINCT FROM 'array' THEN RETURN; END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements($4) AS wanted(w)
      WHERE (jsonb_typeof(w->'storefrontAppId') = 'string' AND w->>'storefrontAppId' <> ''
        AND jsonb_typeof(w->'languageTag') = 'string' AND w->>'languageTag' <> ''
        AND jsonb_typeof(w->'profileFingerprint') = 'string' AND w->>'profileFingerprint' <> ''
        AND (w->>'group' = 'CATEGORIES' OR (w->>'group' = 'CONTENT'
          AND w->>'channel' IN ('B2B', 'B2C') AND jsonb_typeof(w->'storefrontApplicationId') = 'string'
          AND w->>'storefrontApplicationId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))) IS NOT TRUE
    ) THEN RETURN; END IF;
    INSERT INTO commerce_search.configuration_heads (tenant_id, initial_defaults_version) VALUES ($1, 'ontos-commerce-search-defaults-v2')
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
  RETURN QUERY
    WITH wanted AS (SELECT w->>'storefrontAppId' AS storefront, w->>'languageTag' AS language,
        w->>'group' AS grp, w->>'profileFingerprint' AS fingerprint, w->>'channel' AS channel,
        lower(w->>'storefrontApplicationId') AS registration
      FROM jsonb_array_elements($4) AS wanted(w))
    UPDATE commerce_search.discovery_group_units u
    SET state = 'RETIRED', build = NULL, updated_at = statement_timestamp()
    WHERE u.tenant_id = $1 AND u.selling_legal_entity_id = $2 AND u.state <> 'RETIRED' AND ((u.group_kind = 'CATEGORIES' OR (u.channel IS NOT NULL AND u.storefront_application_id IS NOT NULL))
        OR (u.group_kind = 'CONTENT' AND u.channel IS NULL AND u.storefront_application_id IS NULL))
      AND (u.held_until IS NULL OR u.held_until <= clock_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM wanted w
        WHERE w.storefront = u.storefront_app_id AND w.language = u.language_tag AND w.grp = u.group_kind
          AND w.fingerprint = u.profile_fingerprint
          AND (w.grp = 'CATEGORIES' OR (u.channel = w.channel AND u.storefront_application_id::text = w.registration))
      )
      AND NOT EXISTS (
        SELECT 1 FROM commerce_search.discovery_slices s
        WHERE s.tenant_id = u.tenant_id AND s.state <> 'RETIRED'
          AND s.selling_legal_entity_id = u.selling_legal_entity_id
          AND ((u.group_kind = 'CATEGORIES' AND s.category_unit_id = u.unit_id)
            OR (u.group_kind = 'CONTENT' AND s.content_unit_id = u.unit_id))
      )
    RETURNING u.unit_id;
END;
$routine$;
