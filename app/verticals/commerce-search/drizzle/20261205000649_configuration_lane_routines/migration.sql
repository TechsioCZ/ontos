CREATE FUNCTION commerce_search.commerce_search_configuration_lane_inventory(uuid)
RETURNS TABLE (slice_id uuid, storefront_app_id text, language_tag text, slice_state text, serving_lane_id uuid, lane_id uuid, profile_fingerprint text, lane_state text, attribute_role_bindings jsonb, metric_layout jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;
  RETURN QUERY
    SELECT s.slice_id, s.storefront_app_id, s.language_tag, s.state, s.serving_lane_id,
           l.lane_id, l.profile_fingerprint, l.state, l.attribute_role_bindings, s.planned_from -> 'metricLayout'
    FROM commerce_search.discovery_slices s
    LEFT JOIN commerce_search.slice_lanes l
      ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED'
    ORDER BY s.slice_id, l.lane_id
    FOR SHARE OF s;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_configuration_lane_inventory(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_configuration_lane_inventory(uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_promote_configuration_lane(uuid, uuid, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.lane_id = $2
    )
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    WITH target AS MATERIALIZED (
      SELECT s.slice_id, s.serving_lane_id, l.lane_id
      FROM commerce_search.discovery_slices s
      JOIN commerce_search.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND l.lane_id = $2 AND l.state = 'VERIFIED' AND l.attribute_role_bindings = $3
    ), retired AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.serving_lane_id
    ), promoted AS (
      UPDATE commerce_search.slice_lanes l SET state = 'SERVING'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.lane_id
      RETURNING l.slice_id, l.lane_id
    )
    UPDATE commerce_search.discovery_slices s SET serving_lane_id = p.lane_id, state = 'ACTIVE'
    FROM promoted p WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND s.slice_id = p.slice_id
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_promote_configuration_lane(uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_promote_configuration_lane(uuid, uuid, jsonb) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_request_configuration_lane(uuid, uuid, uuid, text, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND s.slice_id = $2
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    INSERT INTO commerce_search.slice_lanes (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
    SELECT $1, s.slice_id, $3, $4, 'REQUESTED', $5
    FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND s.slice_id = $2
    ON CONFLICT DO NOTHING
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_request_configuration_lane(uuid, uuid, uuid, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_request_configuration_lane(uuid, uuid, uuid, text, jsonb) TO ontos_runtime;
--> statement-breakpoint
DROP FUNCTION commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb);
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb, integer, text)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $4 IS NULL THEN RETURN; END IF;
    INSERT INTO commerce_search.configuration_heads (tenant_id) VALUES ($1)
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
  RETURN QUERY
    WITH target AS MATERIALIZED (
      SELECT s.slice_id, s.serving_lane_id, l.lane_id
      FROM commerce_search.discovery_slices s
      JOIN commerce_search.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND l.lane_id = $3 AND l.state = 'VERIFIED' AND l.attribute_role_bindings = $4
        AND l.profile_fingerprint = $6
    ), retired AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.serving_lane_id
    ), promoted AS (
      UPDATE commerce_search.slice_lanes l SET state = 'SERVING'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.lane_id
      RETURNING l.slice_id, l.lane_id
    )
    UPDATE commerce_search.discovery_slices s SET serving_lane_id = p.lane_id, state = 'ACTIVE'
    FROM promoted p WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.slice_id = p.slice_id
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb, integer, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb, integer, text) TO ontos_runtime;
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
    INSERT INTO commerce_search.configuration_heads (tenant_id) VALUES ($1)
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.slice_id = $3
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    WITH retired_slice AS (
      UPDATE commerce_search.discovery_slices s
      SET state = 'RETIRED', retired_at = statement_timestamp(), updated_at = statement_timestamp(), serving_lane_id = NULL
      WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.slice_id = $3
      RETURNING s.tenant_id, s.slice_id
    ), retired_lanes AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM retired_slice s
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
    )
    SELECT true FROM retired_slice;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_retire_slice(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_retire_slice(uuid, uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb)
RETURNS TABLE ("sliceId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    INSERT INTO commerce_search.configuration_heads (tenant_id) VALUES ($1)
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    INSERT INTO commerce_search.discovery_slices AS s
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class, state, planned_from)
    VALUES ($1, $2, $3, $4, $5, $6, 'B2C', 'GUEST', 'PLANNED', $7)
    ON CONFLICT (tenant_id, storefront_app_id, market_id, channel, selling_legal_entity_id, language_tag, subject_class)
    DO UPDATE SET state = CASE WHEN s.state = 'RETIRED' THEN 'PLANNED' ELSE s.state END,
        retired_at = NULL, planned_from = EXCLUDED.planned_from, updated_at = statement_timestamp()
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2
    RETURNING s.slice_id;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb) TO ontos_runtime;
