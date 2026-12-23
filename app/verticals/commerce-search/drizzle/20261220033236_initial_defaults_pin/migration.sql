ALTER TABLE "commerce_search"."configuration_heads" ADD COLUMN "initial_defaults_version" text DEFAULT 'ontos-commerce-search-defaults-v1' NOT NULL;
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
        w->>'group' AS grp, w->>'profileFingerprint' AS fingerprint
      FROM jsonb_array_elements($7) AS wanted(w)),
    target AS MATERIALIZED (
      SELECT s.slice_id, s.serving_lane_id, l.lane_id,
        (
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag AND w.grp = 'CATEGORIES'
      ) AS category, (
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag AND w.grp = 'CONTENT'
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
          WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag AND NOT EXISTS (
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
        w->>'group' AS grp, w->>'profileFingerprint' AS fingerprint
      FROM jsonb_array_elements($4) AS wanted(w)),
    next AS (
      SELECT s.slice_id,
        CASE WHEN EXISTS (
        SELECT 1 FROM wanted w WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag AND w.grp = 'CATEGORIES'
      ) THEN coalesce((
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag AND w.grp = 'CATEGORIES'
      ), (
        SELECT u.unit_id FROM commerce_search.discovery_group_units u
        WHERE u.tenant_id = s.tenant_id AND u.unit_id = s.category_unit_id AND u.state = 'SERVING'
      )) END AS category,
        CASE WHEN EXISTS (
        SELECT 1 FROM wanted w WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag AND w.grp = 'CONTENT'
      ) THEN coalesce((
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE w.storefront = s.storefront_app_id AND w.language = s.language_tag AND w.grp = 'CONTENT'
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
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_recover_seller(uuid, uuid, text, uuid)
RETURNS TABLE (recovery_epoch text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $4 IS NULL THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
    RETURN QUERY
    SELECT entry.receipt->>'recoveryEpoch'
    FROM commerce_search.projection_runners runner
    CROSS JOIN LATERAL jsonb_array_elements(runner.requested) AS entry(receipt)
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
      AND entry.receipt->>'kind' = 'RECOVER_FENCE_RECEIPT' AND entry.receipt->>'requestId' = $4::text;
    IF FOUND THEN RETURN; END IF;
    INSERT INTO commerce_search.configuration_heads (tenant_id, initial_defaults_version) VALUES ($1, 'ontos-commerce-search-defaults-v2')
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 ORDER BY s.slice_id FOR UPDATE OF s;
    PERFORM 1 FROM commerce_search.slice_lanes l
    WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) ORDER BY l.lane_id FOR UPDATE OF l;
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.status = 'RUNNING' ORDER BY r.run_id FOR UPDATE OF r;
  RETURN QUERY
    WITH fenced AS (
      UPDATE commerce_search.projection_runners runner
      SET recovery_epoch = runner.recovery_epoch + 1,
          requested = runner.requested || jsonb_build_array(jsonb_build_object(
            'kind', 'RECOVER_FENCE_RECEIPT', 'requestId', $4, 'recoveryEpoch', (runner.recovery_epoch + 1)::text
          ))
      WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
      RETURNING runner.recovery_epoch
    ), closed AS (
      UPDATE commerce_search.discovery_slices s
      SET serving_lane_id = NULL, state = CASE WHEN s.state = 'ACTIVE' THEN 'PLANNED' ELSE s.state END
      FROM fenced WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.serving_lane_id IS NOT NULL
    ), retired AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM fenced WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND (
        l.state IN ('SERVING', 'VERIFIED') OR (l.state = 'REQUESTED' AND EXISTS (
          SELECT 1 FROM commerce_search.slice_runs r
          WHERE r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id
        ))
      )
    ), abandoned AS (
      UPDATE commerce_search.slice_runs r SET status = 'ABANDONED', updated_at = statement_timestamp()
      FROM fenced WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.status = 'RUNNING'
    )
    SELECT fenced.recovery_epoch::text FROM fenced;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_retire_slice(uuid, uuid, uuid)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    INSERT INTO commerce_search.configuration_heads (tenant_id, initial_defaults_version) VALUES ($1, 'ontos-commerce-search-defaults-v2')
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.slice_id = $3
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.slice_runs r
    JOIN commerce_search.slice_lanes l ON l.tenant_id = r.tenant_id AND l.lane_id = r.lane_id
    WHERE r.tenant_id = $1 AND l.slice_id = $3 AND r.status = 'RUNNING'
    ORDER BY r.run_id FOR UPDATE OF r;
  RETURN QUERY
    WITH retired_slice AS (
      UPDATE commerce_search.discovery_slices s
      SET state = 'RETIRED', retired_at = statement_timestamp(), updated_at = statement_timestamp(), serving_lane_id = NULL,
          category_unit_id = NULL, content_unit_id = NULL
      WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.slice_id = $3
      RETURNING s.tenant_id, s.slice_id
    ), retired_lanes AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM retired_slice s
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
    ), abandoned AS (
      UPDATE commerce_search.slice_runs r SET status = 'ABANDONED', updated_at = statement_timestamp()
      FROM retired_slice s, commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
        AND r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.status = 'RUNNING'
    )
    SELECT true FROM retired_slice;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb, uuid)
RETURNS TABLE ("sliceId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    INSERT INTO commerce_search.configuration_heads (tenant_id, initial_defaults_version) VALUES ($1, 'ontos-commerce-search-defaults-v2')
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    INSERT INTO commerce_search.discovery_slices AS s
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class,
       counterparty_id, state, planned_from)
    VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $8 IS NULL THEN 'B2C' ELSE 'B2B' END,
      CASE WHEN $8 IS NULL THEN 'GUEST' ELSE 'COUNTERPARTY' END, $8, 'PLANNED', $7)
    ON CONFLICT ON CONSTRAINT commerce_search_discovery_slices_natural_uk
    DO UPDATE SET state = CASE WHEN s.state = 'RETIRED' THEN 'PLANNED' ELSE s.state END,
        retired_at = NULL, planned_from = EXCLUDED.planned_from, updated_at = statement_timestamp()
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2
    RETURNING s.slice_id;
END;
$routine$;
