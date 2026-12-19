CREATE FUNCTION commerce_search.commerce_search_configuration_lane_snapshot(uuid)
RETURNS TABLE (slice_id uuid, storefront_app_id text, language_tag text, slice_state text, serving_lane_id uuid, lane_id uuid, profile_fingerprint text, lane_state text, attribute_role_bindings jsonb, metric_layout jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid AND nullif(current_setting('ontos.legal_entity_id', true), '') IS NULL) IS NOT TRUE THEN RAISE EXCEPTION 'Commerce Search configuration routine scope mismatch' USING ERRCODE = '42501'; END IF;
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
REVOKE ALL ON FUNCTION commerce_search.commerce_search_configuration_lane_snapshot(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_configuration_lane_snapshot(uuid) TO ontos_runtime;
