CREATE OR REPLACE FUNCTION commerce_search.commerce_search_configuration_lane_inventory(uuid)
RETURNS TABLE (slice_id uuid, storefront_app_id text, language_tag text, slice_state text, serving_lane_id uuid, lane_id uuid, profile_fingerprint text, lane_state text, attribute_role_bindings jsonb, metric_layout jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' ORDER BY s.slice_id FOR SHARE OF s;
  RETURN QUERY
    SELECT s.slice_id, s.storefront_app_id, s.language_tag, s.state, s.serving_lane_id,
           l.lane_id, l.profile_fingerprint, l.state, l.attribute_role_bindings, s.planned_from -> 'metricLayout'
    FROM commerce_search.discovery_slices s CROSS JOIN (SELECT clock_timestamp() AS checked_at) cut
    LEFT JOIN commerce_search.slice_lanes l
      ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
      AND (l.state = 'REQUESTED' OR (l.valid_from <= cut.checked_at AND cut.checked_at < l.valid_until
        AND (l.release_deadline IS NULL OR cut.checked_at < l.release_deadline)))
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED'
    ORDER BY s.slice_id, l.lane_id;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_promote_configuration_lane(uuid, uuid, jsonb)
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
    PERFORM 1 FROM commerce_search.slice_lanes l
    WHERE l.tenant_id = $1 AND l.lane_id = $2 FOR UPDATE OF l;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    WITH target AS MATERIALIZED (
      SELECT s.slice_id, s.serving_lane_id, l.lane_id
      FROM commerce_search.discovery_slices s
      JOIN commerce_search.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      CROSS JOIN (SELECT clock_timestamp() AS checked_at) cut
      WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND l.lane_id = $2 AND l.state = 'VERIFIED' AND l.attribute_role_bindings = $3
        AND l.valid_from <= cut.checked_at AND cut.checked_at < l.valid_until
        AND (l.release_deadline IS NULL OR cut.checked_at < l.release_deadline)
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
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_request_configuration_lane(uuid, uuid, uuid, text, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND s.slice_id = $2
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
    IF EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l WHERE l.tenant_id = $1 AND l.lane_id = $3
    ) THEN RETURN; END IF;
    UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
    FROM (SELECT clock_timestamp() AS checked_at) cut
    WHERE l.tenant_id = $1 AND l.slice_id = $2 AND l.profile_fingerprint = $4
      AND l.attribute_role_bindings = $5 AND l.state = 'VERIFIED'
      AND (l.valid_from <= cut.checked_at AND cut.checked_at < l.valid_until
        AND (l.release_deadline IS NULL OR cut.checked_at < l.release_deadline)) IS NOT TRUE;
  RETURN QUERY
    INSERT INTO commerce_search.slice_lanes (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
    SELECT $1, s.slice_id, $3, $4, 'REQUESTED', $5
    FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.state <> 'RETIRED' AND s.slice_id = $2
    ON CONFLICT DO NOTHING
    RETURNING true;
END;
$routine$;
