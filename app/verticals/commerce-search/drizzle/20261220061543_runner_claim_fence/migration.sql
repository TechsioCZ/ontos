CREATE OR REPLACE FUNCTION commerce_search.commerce_search_claim_runner_lease(uuid, uuid, text, integer)
RETURNS TABLE (applied boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT true WHERE false;
END;
$routine$;
--> statement-breakpoint
CREATE FUNCTION commerce_search.commerce_search_acquire_runner_lease(uuid, uuid, text, integer)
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
      AND (runner.lease_owner = $3 OR (runner.lease_expires_at <= c.instant AND (
        runner.lease_expires_at <> '-infinity'::timestamptz OR runner.lease_owner COLLATE "C" < $3 COLLATE "C"
      )))
    RETURNING true;
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION commerce_search.commerce_search_acquire_runner_lease(uuid, uuid, text, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION commerce_search.commerce_search_acquire_runner_lease(uuid, uuid, text, integer) TO ontos_runtime;
--> statement-breakpoint
-- #1599: the previous release's Search runner retires here. claim_runner_lease never grants again, so a runner of a
-- release before this migration completes its delivery at its next wake (no failure, no dead delivery), and this
-- release claims through acquire_runner_lease. After go-live each seller's runner is restarted by one RECONCILE through
-- request-search-projection-work (ops/zerops-stable/README.md, "Search runner hand-over").
-- Drop claim_runner_lease only in a release installed after one that applied this migration on every environment.
-- When main's next Commerce Search migration reaches demo, the chain has two leaves: join them with a snapshot-only
-- migration whose prevIds are both heads (app/docs/architecture/MERGING.md, V27); never edit this folder.
UPDATE commerce_search.projection_runners SET lease_expires_at = '-infinity'::timestamptz
WHERE lease_expires_at <> '-infinity'::timestamptz;
