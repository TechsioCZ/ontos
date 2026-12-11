CREATE FUNCTION commerce_search.commerce_search_claim_runner_lease(uuid, uuid, text, integer)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $4 IS NULL OR $4 <= 0 OR $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    INSERT INTO commerce_search.projection_runners
      (tenant_id, selling_legal_entity_id, lease_owner, lease_expires_at, heartbeat_at)
    VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 millisecond', clock_timestamp())
    ON CONFLICT (tenant_id, selling_legal_entity_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    WITH claimed_at AS MATERIALIZED (SELECT clock_timestamp() AS instant)
    UPDATE commerce_search.projection_runners runner
    SET lease_owner = $3,
        lease_expires_at = c.instant + $4 * interval '1 millisecond',
        heartbeat_at = c.instant
    FROM claimed_at c
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
      AND (runner.lease_owner = $3 OR runner.lease_expires_at <= c.instant)
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_claim_runner_lease(uuid, uuid, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_claim_runner_lease(uuid, uuid, text, integer) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_claim_slice_run(uuid, uuid, uuid, uuid, uuid, bigint, text, integer)
RETURNS TABLE ("runId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.lane_id = $3
    )
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    INSERT INTO commerce_search.slice_runs AS r
      (tenant_id, lane_id, run_id, generation_key, rebuild_version, status, lease_owner, lease_expires_at)
    SELECT $1, l.lane_id, $4, $5, $6, 'RUNNING', $7,
           clock_timestamp() + $8 * interval '1 millisecond'
    FROM commerce_search.slice_lanes l
    WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING') AND $8 > 0
    ON CONFLICT (tenant_id, lane_id) WHERE status = 'RUNNING' DO UPDATE
    SET lease_owner = EXCLUDED.lease_owner, lease_expires_at = clock_timestamp() + $8 * interval '1 millisecond'
    WHERE r.lease_owner = EXCLUDED.lease_owner OR r.lease_expires_at <= clock_timestamp()
    RETURNING r.run_id;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_claim_slice_run(uuid, uuid, uuid, uuid, uuid, bigint, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_claim_slice_run(uuid, uuid, uuid, uuid, uuid, bigint, text, integer) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_finish_run(uuid, uuid, uuid, text, text)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $3
    FOR UPDATE OF r;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.slice_runs r SET status = $5, updated_at = statement_timestamp()
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $3 AND r.lease_owner = $4
      AND r.lease_expires_at > clock_timestamp() AND r.status = 'RUNNING'
      AND $5 IN ('ACTIVATED', 'ABANDONED')
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_finish_run(uuid, uuid, uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_finish_run(uuid, uuid, uuid, text, text) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_next_slice_version(uuid, uuid, uuid)
RETURNS TABLE (version text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    UPDATE commerce_search.discovery_slices s
    SET version_counter = s.version_counter + 1
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = $3
    RETURNING s.version_counter::text;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_next_slice_version(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_next_slice_version(uuid, uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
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
REVOKE ALL ON FUNCTION commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_record_run_page(uuid, uuid, uuid, integer, jsonb, text, integer, text)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $3
    FOR UPDATE OF r;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    INSERT INTO commerce_search.slice_run_pages
      (tenant_id, run_id, page_index, cursor_after, fingerprint, document_count)
    SELECT $1, r.run_id, $4, $5, $6, $7
    FROM commerce_search.slice_runs r
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $3 AND r.status = 'RUNNING' AND $4 >= 0 AND $7 >= 0
      AND r.lease_owner = $8 AND r.lease_expires_at > clock_timestamp()
    ON CONFLICT DO NOTHING
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_record_run_page(uuid, uuid, uuid, integer, jsonb, text, integer, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_record_run_page(uuid, uuid, uuid, integer, jsonb, text, integer, text) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_request_lane(uuid, uuid, uuid, uuid, text, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.slice_id = $3
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    INSERT INTO commerce_search.slice_lanes (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
    SELECT $1, s.slice_id, $4, $5, 'REQUESTED', $6
    FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND s.slice_id = $3
    ON CONFLICT DO NOTHING
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_request_lane(uuid, uuid, uuid, uuid, text, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_request_lane(uuid, uuid, uuid, uuid, text, jsonb) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_retire_slice(uuid, uuid, uuid)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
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
CREATE FUNCTION commerce_search.commerce_search_seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $13
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.lane_id = $3
    )
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.slice_lanes l
    SET state = CASE WHEN l.state = 'SERVING' THEN l.state ELSE 'VERIFIED' END,
        catalog_basis = $4, coverage_set_id = $5, coverage_digest = $6,
        slice_basis_key = $7, policy_epoch = $8, classification_basis = $9,
        valid_from = $10, valid_until = $11, analyzer_identity = $12,
        seal_revision = l.seal_revision + 1
    WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING') AND $10 < $11 AND l.attribute_role_bindings = $15
      AND $14 >= 0 AND l.seal_revision = $14 AND EXISTS (
        SELECT 1 FROM commerce_search.projection_runners runner
        WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $13 AND runner.lease_expires_at > clock_timestamp()
      )
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_upsert_slice_plan(uuid, uuid, uuid, text, text, text, jsonb)
RETURNS TABLE ("sliceId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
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
