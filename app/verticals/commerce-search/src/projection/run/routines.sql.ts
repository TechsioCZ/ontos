import type { ScopedRoutineParameter } from '@app/core-runtime';

const scope = [
  { source: 'tenantId', type: 'uuid' },
  { source: 'legalEntityId', type: 'uuid' },
] as const;

const routine = <const Inputs extends readonly ScopedRoutineParameter[]>(
  key: string,
  inputs: Inputs,
  result: string,
  body: string,
  lock = '',
) => ({
  body,
  lock,
  name: `commerce_search_${key}`,
  parameters: [...scope, ...inputs] as const,
  result,
  routineKey: `projection.${key}`,
});

const uuid = { source: 'input', type: 'uuid' } as const;
const text = { source: 'input', type: 'text' } as const;
const integer = { source: 'input', type: 'integer' } as const;
const json = { source: 'input', type: 'jsonb' } as const;
const bigint = { source: 'input', type: 'bigint' } as const;
const timestamp = { source: 'input', type: 'timestamptz' } as const;
const applied = 'applied boolean';
const sliceScope = 's.tenant_id = $1 AND s.selling_legal_entity_id = $2';
const laneScope = `l.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.discovery_slices s
  WHERE ${sliceScope} AND s.slice_id = l.slice_id
)`;
const runScope = `r.tenant_id = $1 AND EXISTS (
  SELECT 1 FROM commerce_search.slice_lanes l
  WHERE ${laneScope} AND l.lane_id = r.lane_id
)`;

// Check run ownership and expiry only after waiting for the scoped run row.
const lockRun = `
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE ${runScope} AND r.run_id = $3
    FOR UPDATE OF r;
    IF NOT FOUND THEN RETURN; END IF;`;

const liveSlice = `${sliceScope} AND s.state <> 'RETIRED'`;
const sliceById = 's.slice_id = $3';
const sliceByLane = `EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.lane_id = $3
    )`;

// A separate statement gives the mutation a fresh snapshot after waiting for the parent.
const lockLiveSlice = (target: string) => `
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE ${liveSlice} AND ${target}
    FOR UPDATE OF s;
    IF NOT FOUND THEN RETURN; END IF;`;

const runnerScope = 'runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2';
const sealLeaseOwner = `${runnerScope} AND runner.lease_owner = $13`;
const lockSealLease = `
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE ${sealLeaseOwner}
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;`;

export const runRoutines = {
  claimRunnerLease: routine(
    'claim_runner_lease',
    [text, integer],
    applied,
    `
    WITH claimed_at AS MATERIALIZED (SELECT clock_timestamp() AS instant)
    UPDATE commerce_search.projection_runners runner
    SET lease_owner = $3,
        lease_expires_at = c.instant + $4 * interval '1 millisecond',
        heartbeat_at = c.instant
    FROM claimed_at c
    WHERE ${runnerScope}
      AND (runner.lease_owner = $3 OR runner.lease_expires_at <= c.instant)
    RETURNING true`,
    // A competing insert can block even if it rolls back. Publish only after locking the row.
    `
    IF $4 IS NULL OR $4 <= 0 OR $3 IS NULL OR $3 = '' THEN RETURN; END IF;
    INSERT INTO commerce_search.projection_runners
      (tenant_id, selling_legal_entity_id, lease_owner, lease_expires_at, heartbeat_at)
    VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 millisecond', clock_timestamp())
    ON CONFLICT (tenant_id, selling_legal_entity_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE ${runnerScope}
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;`,
  ),
  claimSliceRun: routine(
    'claim_slice_run',
    [uuid, uuid, uuid, bigint, text, integer],
    '"runId" uuid',
    `
    INSERT INTO commerce_search.slice_runs AS r
      (tenant_id, lane_id, run_id, generation_key, rebuild_version, status, lease_owner, lease_expires_at)
    SELECT $1, l.lane_id, $4, $5, $6, 'RUNNING', $7,
           clock_timestamp() + $8 * interval '1 millisecond'
    FROM commerce_search.slice_lanes l
    WHERE ${laneScope} AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING') AND $8 > 0
    ON CONFLICT (tenant_id, lane_id) WHERE status = 'RUNNING' DO UPDATE
    SET lease_owner = EXCLUDED.lease_owner, lease_expires_at = clock_timestamp() + $8 * interval '1 millisecond'
    WHERE r.lease_owner = EXCLUDED.lease_owner OR r.lease_expires_at <= clock_timestamp()
    RETURNING r.run_id`,
    lockLiveSlice(sliceByLane),
  ),
  finishRun: routine(
    'finish_run',
    [uuid, text, text],
    applied,
    `
    UPDATE commerce_search.slice_runs r SET status = $5, updated_at = statement_timestamp()
    WHERE ${runScope} AND r.run_id = $3 AND r.lease_owner = $4
      AND r.lease_expires_at > clock_timestamp() AND r.status = 'RUNNING'
      AND $5 IN ('ACTIVATED', 'ABANDONED')
    RETURNING true`,
    lockRun,
  ),
  nextSliceVersion: routine(
    'next_slice_version',
    [uuid],
    'version text',
    `
    UPDATE commerce_search.discovery_slices s
    SET version_counter = s.version_counter + 1
    WHERE ${sliceScope} AND s.slice_id = $3
    RETURNING s.version_counter::text`,
  ),
  promoteLane: routine(
    'promote_lane',
    [uuid, json],
    applied,
    `
    WITH target AS MATERIALIZED (
      SELECT s.slice_id, s.serving_lane_id, l.lane_id
      FROM commerce_search.discovery_slices s
      JOIN commerce_search.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      WHERE ${liveSlice} AND l.lane_id = $3 AND l.state = 'VERIFIED' AND l.attribute_role_bindings = $4
    ), retired AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.serving_lane_id
    ), promoted AS (
      UPDATE commerce_search.slice_lanes l SET state = 'SERVING'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.lane_id
      RETURNING l.slice_id, l.lane_id
    )
    UPDATE commerce_search.discovery_slices s SET serving_lane_id = p.lane_id, state = 'ACTIVE'
    FROM promoted p WHERE ${liveSlice} AND s.slice_id = p.slice_id
    RETURNING true`,
    lockLiveSlice(sliceByLane),
  ),
  recordRunPage: routine(
    'record_run_page',
    [uuid, integer, { ...json, nullable: true }, text, integer, text],
    applied,
    `
    INSERT INTO commerce_search.slice_run_pages
      (tenant_id, run_id, page_index, cursor_after, fingerprint, document_count)
    SELECT $1, r.run_id, $4, $5, $6, $7
    FROM commerce_search.slice_runs r
    WHERE ${runScope} AND r.run_id = $3 AND r.status = 'RUNNING' AND $4 >= 0 AND $7 >= 0
      AND r.lease_owner = $8 AND r.lease_expires_at > clock_timestamp()
    ON CONFLICT DO NOTHING
    RETURNING true`,
    lockRun,
  ),
  requestLane: routine(
    'request_lane',
    [uuid, uuid, text, json],
    applied,
    `
    INSERT INTO commerce_search.slice_lanes (tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings)
    SELECT $1, s.slice_id, $4, $5, 'REQUESTED', $6
    FROM commerce_search.discovery_slices s
    WHERE ${liveSlice} AND ${sliceById}
    ON CONFLICT DO NOTHING
    RETURNING true`,
    lockLiveSlice(sliceById),
  ),
  retireSlice: routine(
    'retire_slice',
    [uuid],
    applied,
    `
    WITH retired_slice AS (
      UPDATE commerce_search.discovery_slices s
      SET state = 'RETIRED', retired_at = statement_timestamp(), updated_at = statement_timestamp(), serving_lane_id = NULL
      WHERE ${liveSlice} AND ${sliceById}
      RETURNING s.tenant_id, s.slice_id
    ), retired_lanes AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM retired_slice s
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
    )
    SELECT true FROM retired_slice`,
    lockLiveSlice(sliceById),
  ),
  sealLane: routine(
    'seal_lane',
    [uuid, json, uuid, text, text, text, text, timestamp, timestamp, text, text, bigint, json],
    applied,
    `
    UPDATE commerce_search.slice_lanes l
    SET state = CASE WHEN l.state = 'SERVING' THEN l.state ELSE 'VERIFIED' END,
        catalog_basis = $4, coverage_set_id = $5, coverage_digest = $6,
        slice_basis_key = $7, policy_epoch = $8, classification_basis = $9,
        valid_from = $10, valid_until = $11, analyzer_identity = $12,
        seal_revision = l.seal_revision + 1
    WHERE ${laneScope} AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING') AND $10 < $11 AND l.attribute_role_bindings = $15
      AND $14 >= 0 AND l.seal_revision = $14 AND EXISTS (
        SELECT 1 FROM commerce_search.projection_runners runner
        WHERE ${sealLeaseOwner} AND runner.lease_expires_at > clock_timestamp()
      )
    RETURNING true`,
    `${lockSealLease}${lockLiveSlice(sliceByLane)}`,
  ),
  upsertSlicePlan: routine(
    'upsert_slice_plan',
    [uuid, text, text, text, json],
    '"sliceId" uuid',
    `
    INSERT INTO commerce_search.discovery_slices AS s
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class, state, planned_from)
    VALUES ($1, $2, $3, $4, $5, $6, 'B2C', 'GUEST', 'PLANNED', $7)
    ON CONFLICT (tenant_id, storefront_app_id, market_id, channel, selling_legal_entity_id, language_tag, subject_class)
    DO UPDATE SET state = CASE WHEN s.state = 'RETIRED' THEN 'PLANNED' ELSE s.state END,
        retired_at = NULL, planned_from = EXCLUDED.planned_from, updated_at = statement_timestamp()
    WHERE ${sliceScope}
    RETURNING s.slice_id`,
  ),
} as const;

export const COMMERCE_SEARCH_ROUTINE_SQL = Object.values(runRoutines)
  .map((definition) => {
    const types = definition.parameters.map(({ type }) => type).join(', ');
    const signature = `commerce_search.${definition.name}(${types})`;
    return `CREATE FUNCTION ${signature}
RETURNS TABLE (${definition.result})
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;${definition.lock}
  RETURN QUERY${definition.body};
END;
$routine$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`;
  })
  .join('\n--> statement-breakpoint\n');
