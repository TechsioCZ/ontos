ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "reclaim_failed_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "reclaim_failure" text;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "reclaim_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" ADD CONSTRAINT "commerce_search_slice_lanes_reclaim_attempts_ck" CHECK (("reclaim_failed_attempts" = 0 and "reclaim_failure" is null and "reclaim_retry_at" is null) or (
        "reclaim_failed_attempts" > 0 and "reclaim_failure" in ('CORE_REFUSED', 'MALFORMED_RECORD', 'UNAVAILABLE')
        and "reclaim_retry_at" is not null and "state" = 'RETIRED'));
--> statement-breakpoint
DROP FUNCTION commerce_search.commerce_search_read_retired_lanes(uuid, uuid, text);
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_retired_lanes(uuid, uuid, text, integer)
RETURNS TABLE ("laneId" uuid, "sliceId" uuid, reclamation jsonb, "failedAttempts" integer, "retryAtMs" text, due boolean)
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
    IF $4 IS NULL OR $4 <= 0 THEN RETURN; END IF;
  RETURN QUERY
    SELECT l.lane_id, l.slice_id, l.reclamation, l.reclaim_failed_attempts, floor(extract(epoch FROM l.reclaim_retry_at) * 1000)::bigint::text,
      l.reclaim_retry_at IS NULL OR l.reclaim_retry_at <= clock_timestamp()
    FROM commerce_search.slice_lanes l
    JOIN commerce_search.discovery_slices s ON s.tenant_id = l.tenant_id AND s.slice_id = l.slice_id
    WHERE l.tenant_id = $1 AND l.state = 'RETIRED'
      AND s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id AND s.state = 'RETIRED' AND (l.reclamation ->> 'state') IS DISTINCT FROM 'RECLAIMED'
    ORDER BY l.reclaim_retry_at NULLS FIRST, l.lane_id
    LIMIT $4;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_retired_lanes(uuid, uuid, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_retired_lanes(uuid, uuid, text, integer) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_record_lane_reclamation_attempt(uuid, uuid, text, uuid, text, integer)
RETURNS TABLE ("retryAtMs" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    IF $4 IS NULL OR ($5 IS NULL) <> ($6 IS NULL) OR $6 <= 0 THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.slice_lanes l
    WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = $4
    FOR UPDATE OF l;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.slice_lanes l
    SET reclaim_failed_attempts = CASE WHEN $5 IS NULL THEN 0 ELSE l.reclaim_failed_attempts + 1 END,
        reclaim_failure = $5,
        reclaim_retry_at = CASE WHEN $5 IS NULL THEN NULL
          ELSE date_trunc('milliseconds', clock_timestamp()) + $6 * interval '1 millisecond' END
    FROM commerce_search.discovery_slices s
    WHERE l.tenant_id = $1 AND l.state = 'RETIRED'
      AND s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id AND s.state = 'RETIRED' AND l.lane_id = $4
    RETURNING floor(extract(epoch FROM l.reclaim_retry_at) * 1000)::bigint::text;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_record_lane_reclamation_attempt(uuid, uuid, text, uuid, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_record_lane_reclamation_attempt(uuid, uuid, text, uuid, text, integer) TO ontos_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_write_lane_reclamation(uuid, uuid, text, uuid, jsonb, jsonb)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    IF $4 IS NULL OR $6 IS NULL OR jsonb_typeof($6) <> 'object' THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.slice_lanes l
    WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = $4
    FOR UPDATE OF l;
    IF NOT FOUND THEN RETURN; END IF;
    UPDATE commerce_search.slice_lanes l
    SET reclamation = $6
    FROM commerce_search.discovery_slices s
    WHERE l.tenant_id = $1 AND l.state = 'RETIRED'
      AND s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id AND s.state = 'RETIRED' AND l.lane_id = $4
      AND (l.reclamation IS NOT DISTINCT FROM $5 OR l.reclamation = $6);
    IF NOT FOUND THEN RETURN; END IF;
    IF $6 ->> 'state' = 'RECLAIMED' THEN
      DELETE FROM commerce_search.slice_run_pages p
      WHERE p.tenant_id = $1 AND EXISTS (
        SELECT 1 FROM commerce_search.slice_runs r WHERE r.tenant_id = $1 AND r.run_id = p.run_id AND r.lane_id = $4
      );
      DELETE FROM commerce_search.slice_runs r WHERE r.tenant_id = $1 AND r.lane_id = $4;
    END IF;
  RETURN QUERY
    SELECT true;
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
    INSERT INTO commerce_search.configuration_heads (tenant_id) VALUES ($1)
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
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_record_run_page(uuid, uuid, uuid, integer, jsonb, text, integer, text)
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
      AND r.lease_owner = $8 AND r.lease_expires_at > clock_timestamp() AND EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      JOIN commerce_search.discovery_slices s ON s.tenant_id = l.tenant_id AND s.slice_id = l.slice_id
      WHERE l.tenant_id = r.tenant_id AND l.lane_id = r.lane_id AND l.state <> 'RETIRED' AND s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED'
    )
    ON CONFLICT DO NOTHING
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_finish_run(uuid, uuid, uuid, text, text)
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
      AND ($5 = 'ABANDONED' OR ($5 = 'ACTIVATED' AND EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      JOIN commerce_search.discovery_slices s ON s.tenant_id = l.tenant_id AND s.slice_id = l.slice_id
      WHERE l.tenant_id = r.tenant_id AND l.lane_id = r.lane_id AND l.state <> 'RETIRED' AND s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED'
    )))
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
UPDATE commerce_search.slice_runs r SET status = 'ABANDONED', updated_at = statement_timestamp()
FROM commerce_search.slice_lanes l, commerce_search.discovery_slices s
WHERE r.status = 'RUNNING' AND l.tenant_id = r.tenant_id AND l.lane_id = r.lane_id
  AND s.tenant_id = l.tenant_id AND s.slice_id = l.slice_id AND s.state = 'RETIRED';
