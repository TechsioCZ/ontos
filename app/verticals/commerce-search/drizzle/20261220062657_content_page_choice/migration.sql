ALTER TABLE "commerce_search"."discovery_group_units" ADD COLUMN "channel" text;--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_group_units" ADD COLUMN "storefront_application_id" uuid;--> statement-breakpoint
ALTER TABLE "commerce_search"."discovery_group_units" ADD CONSTRAINT "commerce_search_discovery_group_units_page_choice_ck" CHECK (("channel" is null) = ("storefront_application_id" is null) and ("channel" is null or ("group_kind" = 'CONTENT' and "channel" in ('B2C', 'B2B'))));
--> statement-breakpoint
DROP FUNCTION commerce_search.commerce_search_request_group_unit(uuid, uuid, text, uuid, text, text, text, text, jsonb, text);
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_request_group_unit(uuid, uuid, text, uuid, text, text, text, text, jsonb, text, text, uuid)
RETURNS TABLE (applied boolean)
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
  RETURN QUERY
    INSERT INTO commerce_search.discovery_group_units (
      tenant_id, selling_legal_entity_id, unit_id, storefront_app_id, language_tag, group_kind, profile_fingerprint,
      profile, analyzer_identity, state, build, channel, storefront_application_id
    )
    SELECT $1, $2, $4, $5, $6, $7, $8, $9, $10, 'REQUESTED', '{}'::jsonb, $11, $12
    WHERE ($7 = 'CONTENT') = ($11 IS NOT NULL AND $12 IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM commerce_search.discovery_group_units u WHERE u.tenant_id = $1 AND u.selling_legal_entity_id = $2 AND u.storefront_app_id = $5 AND u.language_tag = $6
        AND u.group_kind = $7 AND u.profile_fingerprint = $8 AND u.state <> 'RETIRED')
    ON CONFLICT DO NOTHING
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_request_group_unit(uuid, uuid, text, uuid, text, text, text, text, jsonb, text, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_request_group_unit(uuid, uuid, text, uuid, text, text, text, text, jsonb, text, text, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_read_group_units(uuid, uuid)
RETURNS TABLE (unit jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT jsonb_build_object(
      'analyzerIdentity', u.analyzer_identity, 'build', u.build,
      'coreActiveRevision', u.core_active_revision::text, 'coreInvalidationRevision', u.core_invalidation_revision::text,
      'coveredAtMs', floor(extract(epoch FROM u.covered_at) * 1000)::bigint::text, 'coveredPosition', u.covered_position::text,
      'groupKind', u.group_kind, 'incarnation', u.incarnation, 'languageTag', u.language_tag,
      'nextEdgeMs', floor(extract(epoch FROM u.next_edge) * 1000)::bigint::text, 'profile', u.profile, 'profileFingerprint', u.profile_fingerprint,
      'skippedCount', u.skipped_count, 'state', u.state, 'storefrontAppId', u.storefront_app_id, 'unitId', u.unit_id,
      'channel', u.channel, 'storefrontApplicationId', u.storefront_application_id
    )
    FROM commerce_search.discovery_group_units u
    WHERE u.tenant_id = $1 AND u.selling_legal_entity_id = $2 AND u.state <> 'RETIRED'
    ORDER BY u.unit_id;
END;
$routine$;
--> statement-breakpoint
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
        w->>'storefrontApplicationId' AS registration
      FROM jsonb_array_elements($4) AS wanted(w)),
    next AS (
      SELECT s.slice_id,
        CASE WHEN EXISTS (
        SELECT 1 FROM wanted w WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.channel IS NULL OR (w.channel = s.channel AND w.registration = s.planned_from->>'storefrontApplicationId')) AND w.grp = 'CATEGORIES'
      ) THEN coalesce((
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.channel IS NULL OR (w.channel = s.channel AND w.registration = s.planned_from->>'storefrontApplicationId')) AND w.grp = 'CATEGORIES'
      ), (
        SELECT u.unit_id FROM commerce_search.discovery_group_units u
        WHERE u.tenant_id = s.tenant_id AND u.unit_id = s.category_unit_id AND u.state = 'SERVING'
      )) END AS category,
        CASE WHEN EXISTS (
        SELECT 1 FROM wanted w WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.channel IS NULL OR (w.channel = s.channel AND w.registration = s.planned_from->>'storefrontApplicationId')) AND w.grp = 'CONTENT'
      ) THEN coalesce((
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.channel IS NULL OR (w.channel = s.channel AND w.registration = s.planned_from->>'storefrontApplicationId')) AND w.grp = 'CONTENT'
      ), (
        SELECT u.unit_id FROM commerce_search.discovery_group_units u
        WHERE u.tenant_id = s.tenant_id AND u.unit_id = s.content_unit_id AND u.state = 'SERVING'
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
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb, integer, text, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $4 IS NULL OR jsonb_typeof($7) IS DISTINCT FROM 'array' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    INSERT INTO commerce_search.configuration_heads (tenant_id, initial_defaults_version) VALUES ($1, 'ontos-commerce-search-defaults-v2')
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 AND h.active_generation = $5
    ) THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.lane_id = $3
    )
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.slice_lanes l
    JOIN commerce_search.discovery_slices s ON s.tenant_id = l.tenant_id AND s.slice_id = l.slice_id
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.lane_id = $3
    ) AND l.lane_id IN ($3, s.serving_lane_id)
    ORDER BY l.lane_id FOR UPDATE OF l;
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.lane_id = $3 AND r.status = 'RUNNING'
    FOR UPDATE OF r;
  RETURN QUERY
    WITH wanted AS (SELECT w->>'storefrontAppId' AS storefront, w->>'languageTag' AS language,
        w->>'group' AS grp, w->>'profileFingerprint' AS fingerprint, w->>'channel' AS channel,
        w->>'storefrontApplicationId' AS registration
      FROM jsonb_array_elements($7) AS wanted(w)),
    target AS MATERIALIZED (
      SELECT s.slice_id, s.serving_lane_id, l.lane_id,
        (
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.channel IS NULL OR (w.channel = s.channel AND w.registration = s.planned_from->>'storefrontApplicationId')) AND w.grp = 'CATEGORIES'
      ) AS category, (
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.channel IS NULL OR (w.channel = s.channel AND w.registration = s.planned_from->>'storefrontApplicationId')) AND w.grp = 'CONTENT'
      ) AS content
      FROM commerce_search.discovery_slices s
      JOIN commerce_search.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      CROSS JOIN (SELECT clock_timestamp() AS checked_at) cut
      WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND l.lane_id = $3 AND l.state = 'VERIFIED' AND l.attribute_role_bindings = $4
        AND l.profile_fingerprint = $6 AND l.valid_from <= cut.checked_at AND cut.checked_at < l.valid_until
        AND (l.release_deadline IS NULL OR cut.checked_at < l.release_deadline)
        AND EXISTS (
          SELECT 1 FROM commerce_search.projection_runners runner
          JOIN commerce_search.slice_runs r ON r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.recovery_epoch = runner.recovery_epoch
          WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND r.status IN ('RUNNING', 'ACTIVATED')
        )
        AND NOT EXISTS (
          SELECT 1 FROM wanted w
          WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.channel IS NULL OR (w.channel = s.channel AND w.registration = s.planned_from->>'storefrontApplicationId')) AND NOT EXISTS (
            SELECT 1 FROM commerce_search.discovery_group_units u
            WHERE u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
              AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
              AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
          )
        )
    ), retired AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.serving_lane_id
    ), promoted AS (
      UPDATE commerce_search.slice_lanes l SET state = 'SERVING'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.lane_id
      RETURNING l.slice_id, l.lane_id
    )
    UPDATE commerce_search.discovery_slices s
    SET serving_lane_id = p.lane_id, state = 'ACTIVE', category_unit_id = t.category, content_unit_id = t.content
    FROM promoted p JOIN target t ON t.slice_id = p.slice_id
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.slice_id = p.slice_id
    RETURNING true;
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
  RETURN QUERY
    WITH wanted AS (SELECT w->>'storefrontAppId' AS storefront, w->>'languageTag' AS language,
        w->>'group' AS grp, w->>'profileFingerprint' AS fingerprint, w->>'channel' AS channel,
        w->>'storefrontApplicationId' AS registration
      FROM jsonb_array_elements($4) AS wanted(w))
    UPDATE commerce_search.discovery_group_units u
    SET state = 'RETIRED', build = NULL, updated_at = statement_timestamp()
    WHERE u.tenant_id = $1 AND u.selling_legal_entity_id = $2 AND u.state <> 'RETIRED'
      AND (u.held_until IS NULL OR u.held_until <= clock_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM wanted w
        WHERE w.storefront = u.storefront_app_id AND w.language = u.language_tag AND w.grp = u.group_kind
          AND w.fingerprint = u.profile_fingerprint
      )
      AND NOT EXISTS (
        SELECT 1 FROM commerce_search.discovery_slices s
        WHERE s.tenant_id = u.tenant_id AND s.state <> 'RETIRED'
          AND (s.category_unit_id = u.unit_id OR s.content_unit_id = u.unit_id)
      )
    RETURNING u.unit_id;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_read_slices(uuid, uuid)
RETURNS TABLE ("sliceId" uuid, "basisKey" text, retired boolean, key jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT s.slice_id, CASE WHEN s.planned_from ? 'storefrontApplicationId' THEN s.planned_from->>'basisKey' END,
      s.state = 'RETIRED', jsonb_build_object(
      'channel', s.channel, 'languageTag', s.language_tag, 'marketId', s.market_id,
      'sellingLegalEntityId', s.selling_legal_entity_id, 'storefrontAppId', s.storefront_app_id,
      'subjectClass', s.subject_class, 'tenantId', s.tenant_id
    ) || CASE WHEN s.counterparty_id IS NULL THEN '{}'::jsonb
      ELSE jsonb_build_object('counterpartyId', s.counterparty_id) END
    FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2
    ORDER BY s.slice_id;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_read_lane_work(uuid, uuid)
RETURNS TABLE (work jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT jsonb_build_object(
      'activeGeneration', coalesce(h.active_generation, 0),
      'initialDefaultsVersion', h.initial_defaults_version,
      'configuration', (
        SELECT jsonb_build_object(
          'businessDefaultsVersion', rv.business_defaults_version, 'options', sec.body, 'revisionId', rv.revision_id,
          'merchandising', (
            SELECT msec.body FROM commerce_search.configuration_sections msec
            WHERE msec.tenant_id = rv.tenant_id AND msec.kind = rv.merchandising_kind
              AND msec.fingerprint = rv.merchandising_fingerprint
          )
        )
        FROM commerce_search.configuration_activations a
        JOIN commerce_search.configuration_revisions rv ON rv.tenant_id = a.tenant_id AND rv.revision_id = a.revision_id
        JOIN commerce_search.configuration_sections sec
          ON sec.tenant_id = rv.tenant_id AND sec.kind = rv.options_kind AND sec.fingerprint = rv.options_fingerprint
        WHERE a.tenant_id = $1 AND a.generation = h.active_generation
      ),
      'slices', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'channel', s.channel, 'counterpartyId', s.counterparty_id,
          'languageTag', s.language_tag, 'marketId', s.market_id, 'servingLaneId', s.serving_lane_id,
          'sliceId', s.slice_id, 'state', s.state, 'storefrontAppId', s.storefront_app_id,
          'storefrontApplicationId', s.planned_from->>'storefrontApplicationId',
          'lanes', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'attributeRoleBindings', l.attribute_role_bindings, 'catalogBasis', l.catalog_basis,
              'coreActiveRevision', l.core_active_revision::text,
              'coreInvalidationRevision', l.core_invalidation_revision::text,
              'coverageDigest', l.coverage_digest, 'coverageSetId', l.coverage_set_id, 'laneId', l.lane_id,
              'profileFingerprint', l.profile_fingerprint, 'sealRevision', l.seal_revision::text,
              'sliceBasisKey', l.slice_basis_key, 'state', l.state,
              'validFromMs', floor(extract(epoch FROM l.valid_from) * 1000)::bigint::text, 'validUntilMs', floor(extract(epoch FROM l.valid_until) * 1000)::bigint::text,
              'run', (
                SELECT jsonb_build_object(
                  'generationKey', r.generation_key, 'rebuildVersion', r.rebuild_version::text, 'runId', r.run_id
                )
                FROM commerce_search.slice_runs r
                WHERE r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.recovery_epoch = runner.recovery_epoch AND r.status = 'RUNNING'
              )
            ) ORDER BY l.lane_id)
            FROM commerce_search.slice_lanes l
            WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
          ), '[]'::jsonb)
        ) ORDER BY s.slice_id)
        FROM commerce_search.discovery_slices s
        WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED'
      ), '[]'::jsonb)
    )
    FROM commerce_search.projection_runners runner
    LEFT JOIN commerce_search.configuration_heads h ON h.tenant_id = runner.tenant_id
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2;
END;
$routine$;
--> statement-breakpoint
DROP FUNCTION commerce_search.commerce_search_configuration_group_units(uuid);
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_configuration_group_units(uuid)
RETURNS TABLE (slice_id uuid, channel text, storefront_application_id text, unit_id uuid, group_kind text, profile_fingerprint text, unit_state text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;
  RETURN QUERY
    SELECT s.slice_id, s.channel, s.planned_from->>'storefrontApplicationId', u.unit_id, u.group_kind,
      u.profile_fingerprint, u.state
    FROM commerce_search.discovery_slices s
    LEFT JOIN commerce_search.discovery_group_units u
      ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
      AND u.storefront_app_id = s.storefront_app_id AND u.language_tag = s.language_tag AND u.state <> 'RETIRED'
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED'
    ORDER BY s.slice_id, u.unit_id;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_configuration_group_units(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_configuration_group_units(uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_request_configuration_group_unit(uuid, uuid, uuid, text, text, jsonb, text)
RETURNS TABLE ("unitId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND s.slice_id = $2 FOR SHARE OF s;
    IF NOT FOUND OR ($3 IS NOT NULL AND $4 IN ('CATEGORIES', 'CONTENT') AND $5 IS NOT NULL AND $7 IS NOT NULL
      AND jsonb_typeof($6) = 'object') IS NOT TRUE THEN RETURN; END IF;
    UPDATE commerce_search.discovery_group_units u SET held_until = greatest(coalesce(u.held_until, '-infinity'::timestamptz), clock_timestamp() + interval '1 day')
    FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND s.slice_id = $2 AND u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
        AND u.storefront_app_id = s.storefront_app_id AND u.language_tag = s.language_tag
        AND u.group_kind = $4 AND u.profile_fingerprint = $5 AND u.state <> 'RETIRED';
    IF NOT FOUND THEN
      INSERT INTO commerce_search.discovery_group_units (
        tenant_id, selling_legal_entity_id, unit_id, storefront_app_id, language_tag, group_kind, profile_fingerprint,
        profile, analyzer_identity, state, build, held_until, channel, storefront_application_id
      )
      SELECT s.tenant_id, s.selling_legal_entity_id, $3, s.storefront_app_id, s.language_tag, $4, $5, $6, $7,
        'REQUESTED', '{}'::jsonb, clock_timestamp() + interval '1 day',
        CASE WHEN $4 = 'CONTENT' THEN s.channel END,
        CASE WHEN $4 = 'CONTENT' THEN (s.planned_from->>'storefrontApplicationId')::uuid END
      FROM commerce_search.discovery_slices s
      WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND s.slice_id = $2 AND ($4 <> 'CONTENT' OR s.planned_from ? 'storefrontApplicationId')
      ON CONFLICT DO NOTHING;
    END IF;
  RETURN QUERY
    SELECT u.unit_id FROM commerce_search.discovery_slices s JOIN commerce_search.discovery_group_units u ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
        AND u.storefront_app_id = s.storefront_app_id AND u.language_tag = s.language_tag
        AND u.group_kind = $4 AND u.profile_fingerprint = $5 AND u.state <> 'RETIRED'
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND s.slice_id = $2;
END;
$routine$;
