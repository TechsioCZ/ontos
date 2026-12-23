ALTER TABLE "commerce_search"."slice_runs" ADD COLUMN "stall_attempts" integer;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_runs" ADD COLUMN "stall_code" text;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_runs" ADD COLUMN "stall_owner" text;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_runs" ADD COLUMN "stalled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_runs" ADD CONSTRAINT "commerce_search_slice_runs_stall_ck" CHECK (("stall_attempts" is null and "stall_code" is null and "stall_owner" is null
        and "stalled_at" is null) or ("status" = 'RUNNING' and "stall_attempts" > 0
        and "stall_code" in ('CONFLICT', 'INTERNAL', 'INVALID', 'NOT_FOUND', 'REFUSED', 'TIMEOUT', 'UNAVAILABLE', 'UNKNOWN') and "stalled_at" is not null
        and ("stall_owner" is null or "stall_owner" in ('assortment', 'catalog', 'commerce-customer-context'))));
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_run_stall(uuid, uuid, uuid)
RETURNS TABLE ("failedAttempts" integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.stall_attempts FROM commerce_search.slice_runs r
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $3;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_run_stall(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_run_stall(uuid, uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_record_run_stall(uuid, uuid, text, uuid, integer, text, text)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    IF $4 IS NULL OR $6 IS NULL OR $5 <= 0 THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()
    ) THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $4
    FOR UPDATE OF r;
    IF NOT FOUND THEN RETURN; END IF;
  RETURN QUERY
    UPDATE commerce_search.slice_runs r
    SET stall_attempts = coalesce($5, 0) + 1, stall_code = $6, stall_owner = $7, stalled_at = statement_timestamp()
    FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp() AND r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = r.lane_id
) AND r.run_id = $4 AND r.status = 'RUNNING'
      AND r.recovery_epoch = runner.recovery_epoch AND r.lease_owner = $3 AND r.lease_expires_at > clock_timestamp()
      AND r.stall_attempts IS NOT DISTINCT FROM $5
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_record_run_stall(uuid, uuid, text, uuid, integer, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_record_run_stall(uuid, uuid, text, uuid, integer, text, text) TO ontos_runtime;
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
    WITH staged AS (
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
      RETURNING run_id
    ), progressed AS (
      UPDATE commerce_search.slice_runs r SET stall_attempts = NULL, stall_code = NULL, stall_owner = NULL, stalled_at = NULL
      FROM staged WHERE r.tenant_id = $1 AND r.run_id = staged.run_id AND r.stall_attempts IS NOT NULL
    )
    SELECT true FROM staged;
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
    UPDATE commerce_search.slice_runs r SET status = $5, updated_at = statement_timestamp(), stall_attempts = NULL, stall_code = NULL, stall_owner = NULL, stalled_at = NULL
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
      UPDATE commerce_search.slice_runs r SET status = 'ABANDONED', updated_at = statement_timestamp(), stall_attempts = NULL, stall_code = NULL, stall_owner = NULL, stalled_at = NULL
      FROM retired_slice s, commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
        AND r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.status = 'RUNNING'
    )
    SELECT true FROM retired_slice;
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
      UPDATE commerce_search.slice_runs r SET status = 'ABANDONED', updated_at = statement_timestamp(), stall_attempts = NULL, stall_code = NULL, stall_owner = NULL, stalled_at = NULL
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
