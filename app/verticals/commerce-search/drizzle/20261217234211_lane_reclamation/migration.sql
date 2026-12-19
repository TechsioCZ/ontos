ALTER TABLE "commerce_search"."slice_lanes" ADD COLUMN "reclamation" jsonb;--> statement-breakpoint
CREATE INDEX "commerce_search_slice_lanes_reclaim_idx" ON "commerce_search"."slice_lanes" ("tenant_id","slice_id") WHERE "state" = 'RETIRED' and ("reclamation" ->> 'state') is distinct from 'RECLAIMED';--> statement-breakpoint
ALTER TABLE "commerce_search"."slice_lanes" ADD CONSTRAINT "commerce_search_slice_lanes_reclamation_ck" CHECK ("reclamation" is null or ("state" = 'RETIRED' and jsonb_typeof("reclamation") = 'object'));
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_read_retired_lanes(uuid, uuid, text)
RETURNS TABLE ("laneId" uuid, "sliceId" uuid, reclamation jsonb)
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
    SELECT l.lane_id, l.slice_id, l.reclamation
    FROM commerce_search.slice_lanes l
    JOIN commerce_search.discovery_slices s ON s.tenant_id = l.tenant_id AND s.slice_id = l.slice_id
    WHERE l.tenant_id = $1 AND l.state = 'RETIRED' AND (l.reclamation ->> 'state') IS DISTINCT FROM 'RECLAIMED'
      AND s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.state = 'RETIRED'
    ORDER BY l.lane_id
    LIMIT 64;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_read_retired_lanes(uuid, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_read_retired_lanes(uuid, uuid, text) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_write_lane_reclamation(uuid, uuid, text, uuid, jsonb, jsonb)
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
  RETURN QUERY
    UPDATE commerce_search.slice_lanes l
    SET reclamation = $6
    FROM commerce_search.discovery_slices s
    WHERE l.tenant_id = $1 AND l.lane_id = $4 AND l.state = 'RETIRED'
      AND s.tenant_id = $1 AND s.selling_legal_entity_id = $2 AND s.slice_id = l.slice_id AND s.state = 'RETIRED'
      AND (l.reclamation IS NOT DISTINCT FROM $5 OR l.reclamation = $6)
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_write_lane_reclamation(uuid, uuid, text, uuid, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_write_lane_reclamation(uuid, uuid, text, uuid, jsonb, jsonb) TO ontos_runtime;
