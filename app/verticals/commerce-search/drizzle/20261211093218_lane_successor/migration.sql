ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "successor" jsonb;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_stage_lane_successor(uuid, uuid, uuid, jsonb, bigint, text)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $6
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
    SET successor = $4
    WHERE l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id
) AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING')
      AND jsonb_typeof($4) = 'object' AND $5 >= 0 AND l.seal_revision = $5 AND EXISTS (
        SELECT 1 FROM commerce_search.projection_runners runner
        WHERE runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2 AND runner.lease_owner = $6 AND runner.lease_expires_at > clock_timestamp() AND EXISTS (
          SELECT 1 FROM commerce_search.slice_runs r
          WHERE r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.recovery_epoch = runner.recovery_epoch AND (
            (r.status = 'RUNNING' AND r.lease_owner = $6 AND r.lease_expires_at > clock_timestamp())
            OR (l.state = 'SERVING' AND r.status = 'ACTIVATED')
          )
        )
      )
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_stage_lane_successor(uuid, uuid, uuid, jsonb, bigint, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_stage_lane_successor(uuid, uuid, uuid, jsonb, bigint, text) TO ontos_runtime;
