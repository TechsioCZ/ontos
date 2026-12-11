ALTER TABLE "commerce_search"."projection_runners" ADD COLUMN "recovery_epoch" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "core_active_revision" bigint;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "core_invalidation_revision" bigint;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "release_deadline" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_runs" ADD COLUMN "recovery_epoch" bigint NOT NULL;--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" DROP CONSTRAINT "commerce_search_slice_lanes_serving_stamps_ck", ADD CONSTRAINT "commerce_search_slice_lanes_serving_stamps_ck" CHECK (("core_active_revision" is null and "core_invalidation_revision" is null
        and "release_deadline" is null and not ("state" in ('VERIFIED', 'SERVING'))) or (
        "state" <> 'REQUESTED'
        and "core_active_revision" is not null and "core_active_revision" >= 0
        and "core_invalidation_revision" is not null and "core_invalidation_revision" >= 0
        and "analyzer_identity" is not null and "catalog_basis" is not null
        and "classification_basis" is not null and "coverage_digest" is not null
        and "coverage_set_id" is not null and "policy_epoch" is not null
        and "slice_basis_key" is not null and "valid_from" is not null
        and "valid_until" is not null and "valid_from" < "valid_until"
      ));
--> statement-breakpoint
DROP FUNCTION commerce_search.commerce_search_seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb);
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb, bigint, bigint, timestamptz)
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
    UPDATE commerce_search.slice_lanes l
    SET state = CASE WHEN l.state = 'SERVING' THEN l.state ELSE 'VERIFIED' END,
        catalog_basis = $4, coverage_set_id = $5, coverage_digest = $6,
        slice_basis_key = $7, policy_epoch = $8, classification_basis = $9,
        valid_from = $10, valid_until = $11, analyzer_identity = $12,
        core_active_revision = $16, core_invalidation_revision = $17,
        release_deadline = $18, seal_revision = l.seal_revision + 1
    WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING') AND $10 < $11 AND l.attribute_role_bindings = $15
      AND $16 IS NOT NULL AND $16 >= 0 AND $17 IS NOT NULL AND $17 >= 0
      AND $14 >= 0 AND l.seal_revision = $14 AND EXISTS (
        SELECT 1 FROM commerce_search.projection_runners runner
        WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $13 AND runner.lease_expires_at > clock_timestamp() AND EXISTS (
          SELECT 1 FROM commerce_search.slice_runs r
          WHERE r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.recovery_epoch = runner.recovery_epoch AND (
            (r.status = 'RUNNING' AND r.lease_owner = $13 AND r.lease_expires_at > clock_timestamp())
            OR (l.state = 'SERVING' AND r.status = 'ACTIVATED')
          )
        )
      )
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb, bigint, bigint, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb, bigint, bigint, timestamptz) TO ontos_runtime;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_claim_slice_run(uuid, uuid, uuid, uuid, uuid, bigint, text, integer)
RETURNS TABLE ("runId" uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.lane_id = $3
    )
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;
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
    INSERT INTO commerce_search.slice_runs AS r
      (tenant_id, lane_id, run_id, generation_key, rebuild_version, status, lease_owner, lease_expires_at, recovery_epoch)
    SELECT $1, l.lane_id, $4, $5, $6, 'RUNNING', $7,
           clock_timestamp() + $8 * interval '1 millisecond', runner.recovery_epoch
    FROM commerce_search.slice_lanes l
    CROSS JOIN commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING') AND $8 > 0
    ON CONFLICT (tenant_id, lane_id) WHERE status = 'RUNNING' DO UPDATE
    SET lease_owner = EXCLUDED.lease_owner, lease_expires_at = clock_timestamp() + $8 * interval '1 millisecond'
    WHERE r.recovery_epoch = EXCLUDED.recovery_epoch
      AND (r.lease_owner = EXCLUDED.lease_owner OR r.lease_expires_at <= clock_timestamp())
    RETURNING r.run_id;
END;
$routine$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION commerce_search.commerce_search_promote_lane(uuid, uuid, uuid, jsonb, integer, text)
RETURNS TABLE (applied boolean)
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
    WITH target AS MATERIALIZED (
      SELECT s.slice_id, s.serving_lane_id, l.lane_id
      FROM commerce_search.discovery_slices s
      JOIN commerce_search.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state <> 'RETIRED' AND l.lane_id = $3 AND l.state = 'VERIFIED' AND l.attribute_role_bindings = $4
        AND l.profile_fingerprint = $6 AND EXISTS (
          SELECT 1 FROM commerce_search.projection_runners runner
          JOIN commerce_search.slice_runs r ON r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.recovery_epoch = runner.recovery_epoch
          WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND r.status IN ('RUNNING', 'ACTIVATED')
        )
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
CREATE FUNCTION commerce_search.commerce_search_recover_seller(uuid, uuid, text, uuid)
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
    INSERT INTO commerce_search.configuration_heads (tenant_id) VALUES ($1)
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
REVOKE ALL ON FUNCTION commerce_search.commerce_search_recover_seller(uuid, uuid, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_recover_seller(uuid, uuid, text, uuid) TO ontos_runtime;
