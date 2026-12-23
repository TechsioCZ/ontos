import { scopedGroup, groupOfSlice, registrationPattern } from '../groups/page-choice.sql.ts';
import type { ScopedRoutineParameter } from '@app/core-runtime';

import { BusinessDefaultsCatalog } from '../../configuration/policy/defaults.ts';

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
  name: `commerce_search_${key}`,
  parameters: [...scope, ...inputs] as const,
  result,
  routineKey: `projection.${key}`,
  source: `
BEGIN
  IF ($1 = nullif(current_setting('ontos.tenant_id', true), '')::uuid
      AND $2 = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid) IS NOT TRUE THEN
    RAISE EXCEPTION 'Commerce Search routine scope mismatch' USING ERRCODE = '42501';
  END IF;${lock}
  RETURN QUERY${body};
END;
`,
});

const uuid = { source: 'input', type: 'uuid' } as const;
const text = { source: 'input', type: 'text' } as const;
const integer = { source: 'input', type: 'integer' } as const;
const json = { source: 'input', type: 'jsonb' } as const;
const bigint = { source: 'input', type: 'bigint' } as const;
const timestamp = { source: 'input', type: 'timestamptz' } as const;
const uuids = { source: 'input', type: 'uuid[]' } as const;
const applied = 'applied boolean';
const sliceIdResult = '"sliceId" uuid';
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
// The run's lane and its slice are both live: a run of a retired lane or slice records no build progress.
const liveRunLane = `EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l
      JOIN commerce_search.discovery_slices s ON s.tenant_id = l.tenant_id AND s.slice_id = l.slice_id
      WHERE l.tenant_id = r.tenant_id AND l.lane_id = r.lane_id AND l.state <> 'RETIRED' AND ${liveSlice}
    )`;
// A retired lane of the seller's retired slice, joined as l and s: the only lanes reclamation reads or writes.
const reclaimableLane = `l.tenant_id = $1 AND l.state = 'RETIRED'
      AND ${sliceScope} AND s.slice_id = l.slice_id AND s.state = 'RETIRED'`;
const lockLane = `
    PERFORM 1 FROM commerce_search.slice_lanes l
    WHERE ${laneScope} AND l.lane_id = $4
    FOR UPDATE OF l;
    IF NOT FOUND THEN RETURN; END IF;`;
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

// Membership and seller publication serialize with configuration assessment before touching slices. The head a
// runner creates pins a new Tenant to the current business defaults, the same version a first configuration save pins.
const lockConfigurationHead = `
    INSERT INTO commerce_search.configuration_heads (tenant_id, initial_defaults_version) VALUES ($1, '${BusinessDefaultsCatalog.currentVersion}')
    ON CONFLICT (tenant_id) DO NOTHING;
    PERFORM 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 FOR UPDATE OF h;
    IF NOT FOUND THEN RETURN; END IF;`;
const generationMatches = `
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.configuration_heads h WHERE h.tenant_id = $1 AND h.active_generation = $5
    ) THEN RETURN; END IF;`;

const runnerScope = 'runner.tenant_id = $1 AND runner.selling_legal_entity_id = $2';
const lockRunner = (predicate = runnerScope) => `
    PERFORM 1 FROM commerce_search.projection_runners runner
    WHERE ${predicate}
    FOR UPDATE OF runner;
    IF NOT FOUND THEN RETURN; END IF;`;
const sealLeaseOwner = `${runnerScope} AND runner.lease_owner = $13`;
const successorLeaseOwner = `${runnerScope} AND runner.lease_owner = $6`;
// The runner lease of the delivery named by $3, rechecked with the wall clock after waiting for the row.
const runnerLease = `${runnerScope} AND runner.lease_owner = $3 AND runner.lease_expires_at > clock_timestamp()`;
const requireRunnerLease = `
    IF NOT EXISTS (
      SELECT 1 FROM commerce_search.projection_runners runner WHERE ${runnerLease}
    ) THEN RETURN; END IF;`;
// A released runner lease; an action-created runner row starts released by the empty key.
const releasedLease = "'-infinity'::timestamptz";
const receiptKind = 'RECOVER_FENCE_RECEIPT';
// Pending entries are {request, requestId}. A recovery receipt is the only entry with a top-level kind.
const queueEntries = 'jsonb_array_elements(runner.requested) WITH ORDINALITY AS entry(item, ordinal)';
const isPendingEntry = "entry.item->>'kind' IS NULL";
const isNamedEntry = `(${isPendingEntry} AND EXISTS (
        SELECT 1 FROM unnest($4::uuid[]) AS named(request_id) WHERE named.request_id::text = entry.item->>'requestId'
      ))`;
// Rewrites the locked queue in one statement; receipts and unnamed entries keep their relative order.
const rewriteQueue = (selection: string, order: string) => `
    UPDATE commerce_search.projection_runners runner
    SET requested = coalesce((
      SELECT jsonb_agg(entry.item ORDER BY ${order})
      FROM ${queueEntries}
      WHERE ${selection}
    ), '[]'::jsonb)
    WHERE ${runnerLease}
    RETURNING true`;
const leaseInput = `
    IF $3 IS NULL OR $3 = '' THEN RETURN; END IF;`;
const leasedQueue = `${leaseInput}
    IF $4 IS NULL OR array_position($4, NULL) IS NOT NULL THEN RETURN; END IF;${lockRunner()}${requireRunnerLease}`;
const lockRunningLaneRun = `
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE ${runScope} AND r.lane_id = $3 AND r.status = 'RUNNING'
    FOR UPDATE OF r;`;
const laneRunEpoch = 'r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.recovery_epoch = runner.recovery_epoch';

// Due times cross the routine boundary as exact epoch milliseconds; stored instants are truncated to them.
const epochMs = (instant: string) => `floor(extract(epoch FROM ${instant}) * 1000)::bigint`;
const instantOf = (millis: string) => `(timestamptz 'epoch' + ${millis} * interval '1 millisecond')`;
const dueAt = 'runner.next_reconcile_at';
const noticeGeneration = 'runner.notice_generation';
// The serving evidence of a lane: any reseal, Core revision or generation change replaces it.
const laneEvidenceKey =
  "l.seal_revision::text || ':' || l.core_active_revision::text || ':' || l.core_invalidation_revision::text";
const servingLane = `${liveSlice} AND l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      AND s.serving_lane_id = l.lane_id AND l.state = 'SERVING'`;
// A deterministic version 5 layout UUID, so a repeated rebuild request for one lane snapshot is one entry.
const rebuildRequestId = `(substr(h.digest, 1, 12) || '5' || substr(h.digest, 14, 3) || '8' || substr(h.digest, 18, 15))::uuid::text`;
const runRecordSections = "('base', 'publication', 'patches', 'promotion', 'serving', 'retirement')";
// Build records belong to the live claim; serving records to the activated run of this epoch; a
// retirement record is cleanup of any run of the seller and needs only the seller lease.
const runRecordFence = `CASE $5
        WHEN 'retirement' THEN true
        WHEN 'serving' THEN r.status = 'ACTIVATED' AND r.recovery_epoch = runner.recovery_epoch
        ELSE r.status = 'RUNNING' AND r.recovery_epoch = runner.recovery_epoch
          AND r.lease_owner = $3 AND r.lease_expires_at > clock_timestamp()
      END`;

// Every end of a run and every page it stages clears its stall: the stall is the current one, never a past one.
const clearStall = 'stall_attempts = NULL, stall_code = NULL, stall_owner = NULL, stalled_at = NULL';
// The run named by $4 of the seller, locked after the runner row so a stale write waits and then sees the newer state.
const lockSellerRun = `
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE ${runScope} AND r.run_id = $4
    FOR UPDATE OF r;
    IF NOT FOUND THEN RETURN; END IF;`;

// Take one wall-clock sample after the locks. A local release edge can shorten, never extend, the owner seal.
const sealCut = '(SELECT clock_timestamp() AS checked_at) cut';
const currentSeal = `l.valid_from <= cut.checked_at AND cut.checked_at < l.valid_until
        AND (l.release_deadline IS NULL OR cut.checked_at < l.release_deadline)`;
// An enrolled tuple is exactly these three keys, so containment of one is equality with it.
const tupleObject = (storefront: string, market: string, language: string) =>
  `jsonb_build_object('languageTag', ${language}, 'marketId', ${market}, 'storefrontAppId', ${storefront})`;
const namedTuple = tupleObject('$3', '$4', '$5');
const tupleItem = 'known.item';
const requestedCandidate = `l.tenant_id = $1 AND l.slice_id = $3 AND l.profile_fingerprint = $5
      AND l.attribute_role_bindings = $6 AND l.state = 'VERIFIED'`;

// The seller's group units (D26): only the lease owner named by $3 writes them, after waiting for the runner row.
const groupLease = `${leaseInput}${lockRunner()}${requireRunnerLease}`;
const groupScope = 'u.tenant_id = $1 AND u.selling_legal_entity_id = $2';
const groupUnit = `${groupScope} AND u.unit_id = $4 AND ${scopedGroup}`;
// The group units the seller's configuration asks for: the parameter is a JSON array of {storefrontAppId, languageTag,
// group, profileFingerprint}, a Content unit with the {channel, storefrontApplicationId} of its page choice.
// Fail the whole operation before interpreting a missing choice as a removal, even in a mixed batch.
const requireWanted = (parameter: string) => `
    IF jsonb_typeof(${parameter}) IS DISTINCT FROM 'array' THEN RETURN; END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(${parameter}) AS wanted(w)
      WHERE (jsonb_typeof(w->'storefrontAppId') = 'string' AND w->>'storefrontAppId' <> ''
        AND jsonb_typeof(w->'languageTag') = 'string' AND w->>'languageTag' <> ''
        AND jsonb_typeof(w->'profileFingerprint') = 'string' AND w->>'profileFingerprint' <> ''
        AND (w->>'group' = 'CATEGORIES' OR (w->>'group' = 'CONTENT'
          AND w->>'channel' IN ('B2B', 'B2C') AND jsonb_typeof(w->'storefrontApplicationId') = 'string'
          AND w->>'storefrontApplicationId' ~* '${registrationPattern}'))) IS NOT TRUE
    ) THEN RETURN; END IF;`;
const wantedGroups = (parameter: string) => `SELECT w->>'storefrontAppId' AS storefront, w->>'languageTag' AS language,
        w->>'group' AS grp, w->>'profileFingerprint' AS fingerprint, w->>'channel' AS channel,
        lower(w->>'storefrontApplicationId') AS registration
      FROM jsonb_array_elements(${parameter}) AS wanted(w)`;
// A wanted unit w is one of slice s: its storefront and language, and a Content unit only of the slice's channel and of
// the registration the slice's owner basis names.
const wantedOfSlice = `w.storefront = s.storefront_app_id AND w.language = s.language_tag
          AND (w.grp = 'CATEGORIES' OR (w.channel = s.channel AND w.registration = lower(s.planned_from->>'storefrontApplicationId')))`;
// The SERVING unit of the seller of slice s that the wanted profile of one group names for the slice's storefront and
// language; none while it does not serve or when the group is not wanted.
const wantedServingUnit = (group: string) => `(
        SELECT u.unit_id FROM wanted w JOIN commerce_search.discovery_group_units u
          ON u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
          AND ${groupOfSlice} AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
        WHERE ${wantedOfSlice} AND w.grp = '${group}'
      )`;
// The pointer of one group of slice s as the runner keeps it between promotions, under the configuration generation
// the wanted units were computed from: the SERVING unit of the wanted profile; while that one does not serve yet, the
// current pointer as long as it serves; none when the configuration does not ask for the group. This fills a pointer
// (a slice that served before its groups had units) and moves one when the wanted profile changed without a new lane
// or activation (a release that changes a group profile, or its analyzer, alone); the old unit then retires.
// Only retain an already attached legacy ID. It is not a candidate for selection or reading.
const retainedContent = `(${groupOfSlice} OR (u.channel IS NULL AND u.storefront_application_id IS NULL))`;
const groupPointer = (group: string, column: string) => `CASE WHEN EXISTS (
        SELECT 1 FROM wanted w WHERE ${wantedOfSlice} AND w.grp = '${group}'
      ) THEN coalesce(${wantedServingUnit(group)}, (
        SELECT u.unit_id FROM commerce_search.discovery_group_units u
        WHERE u.tenant_id = s.tenant_id AND u.unit_id = s.${column} AND u.state = 'SERVING'
          AND u.group_kind = '${group}' AND u.selling_legal_entity_id = s.selling_legal_entity_id
          AND u.storefront_app_id = s.storefront_app_id AND u.language_tag = s.language_tag AND ${group === 'CONTENT' ? retainedContent : groupOfSlice}
      )) END`;
// Every wanted group of slice s has a SERVING unit of its profile.
const wantedGroupsServe = `NOT EXISTS (
          SELECT 1 FROM wanted w
          WHERE ${wantedOfSlice} AND NOT EXISTS (
            SELECT 1 FROM commerce_search.discovery_group_units u
            WHERE u.tenant_id = s.tenant_id AND u.selling_legal_entity_id = s.selling_legal_entity_id
              AND u.storefront_app_id = w.storefront AND u.language_tag = w.language AND u.group_kind = w.grp
              AND ${groupOfSlice} AND u.profile_fingerprint = w.fingerprint AND u.state = 'SERVING'
          )
        )`;
const groupNaturalKey = `${groupScope} AND u.storefront_app_id = $5 AND u.language_tag = $6
        AND u.group_kind = $7 AND u.profile_fingerprint = $8 AND u.state <> 'RETIRED'`;

export const runRoutines = {
  // Removes exactly the named pending entries under the live lease; receipts and other work stay in order.
  acknowledgeRequests: routine(
    'acknowledge_requests',
    [text, uuids],
    applied,
    rewriteQueue(`NOT ${isNamedEntry}`, 'entry.ordinal'),
    leasedQueue,
  ),
  // A released lease passes only to a newer runner key (keys order by the delivery's message sequence), so
  // an older continuation that wakes after a newer delivery took the seller over completes instead of
  // deferring again: one seller keeps one continuation. A lease that merely expired, because its delivery
  // stopped before releasing, may be taken by any delivery of the seller. This release's runner claims only
  // here; `claim_runner_lease` is the retired runner's claim and never grants (RUNNER_CLAIM_FENCE_SQL).
  claimRunnerLease: routine(
    'acquire_runner_lease',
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
      AND (runner.lease_owner = $3 OR (runner.lease_expires_at <= c.instant AND (
        runner.lease_expires_at <> ${releasedLease} OR runner.lease_owner COLLATE "C" < $3 COLLATE "C"
      )))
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
      (tenant_id, lane_id, run_id, generation_key, rebuild_version, status, lease_owner, lease_expires_at, recovery_epoch)
    SELECT $1, l.lane_id, $4, $5, $6, 'RUNNING', $7,
           clock_timestamp() + $8 * interval '1 millisecond', runner.recovery_epoch
    FROM commerce_search.slice_lanes l
    CROSS JOIN commerce_search.projection_runners runner
    WHERE ${runnerScope} AND ${laneScope} AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING') AND $8 > 0
    ON CONFLICT (tenant_id, lane_id) WHERE status = 'RUNNING' DO UPDATE
    SET lease_owner = EXCLUDED.lease_owner, lease_expires_at = clock_timestamp() + $8 * interval '1 millisecond'
    WHERE r.recovery_epoch = EXCLUDED.recovery_epoch
      AND (r.lease_owner = EXCLUDED.lease_owner OR r.lease_expires_at <= clock_timestamp())
    RETURNING r.run_id`,
    // If the conflicting run finishes while we wait, the fresh insert must still get a full lease.
    `${lockRunner()}${lockLiveSlice(sliceByLane)}${lockRunningLaneRun}`,
  ),
  // The claim the runner of every release before RUNNER_CLAIM_FENCE_SQL calls, kept under its signature and result so
  // that runner still finds it while it retires, and answered with no row: the retiring runner reads that as a lease
  // another delivery holds and completes its delivery without touching anything else. A later release drops it.
  retiredRunnerLeaseClaim: routine(
    'claim_runner_lease',
    [text, integer],
    applied,
    `
    SELECT true WHERE false`,
  ),
  // The governed action's durable admission, in the action transaction and without a lease. A missing
  // runner row starts with an already expired lease. A known request ID, pending or receipted, is kept as is.
  enqueueRequest: routine(
    'enqueue_request',
    [uuid, json],
    'queued boolean',
    `
    WITH appended AS (
      UPDATE commerce_search.projection_runners runner
      SET requested = runner.requested || jsonb_build_array(jsonb_build_object('request', $4, 'requestId', $3::text))
      WHERE ${runnerScope} AND NOT EXISTS (
        SELECT 1 FROM ${queueEntries} WHERE entry.item->>'requestId' = $3::text
      )
      RETURNING true
    )
    SELECT EXISTS (SELECT 1 FROM appended)`,
    `
    IF $3 IS NULL OR $4 IS NULL OR jsonb_typeof($4) <> 'object' OR ($4 ? 'kind') IS NOT TRUE THEN RETURN; END IF;
    INSERT INTO commerce_search.projection_runners
      (tenant_id, selling_legal_entity_id, lease_owner, lease_expires_at, heartbeat_at)
    VALUES ($1, $2, '', ${releasedLease}, clock_timestamp())
    ON CONFLICT (tenant_id, selling_legal_entity_id) DO NOTHING;${lockRunner()}`,
  ),
  // A run activates only while its lane and slice are live; abandoning a run is always its owner's to record.
  finishRun: routine(
    'finish_run',
    [uuid, text, text],
    applied,
    `
    UPDATE commerce_search.slice_runs r SET status = $5, updated_at = statement_timestamp(), ${clearStall}
    WHERE ${runScope} AND r.run_id = $3 AND r.lease_owner = $4
      AND r.lease_expires_at > clock_timestamp() AND r.status = 'RUNNING'
      AND ($5 = 'ABANDONED' OR ($5 = 'ACTIVATED' AND ${liveRunLane}))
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
  // Notice intake: a hint counts one more notice generation and advances the seller's reconciliation due time,
  // without a lease, a request or a runner row of its own. Owner stamps decide what changed when the pass runs;
  // the generation tells a pass that already observed an overdue schedule that it must check again.
  noteRunnerWake: routine(
    'note_runner_wake',
    [],
    '"dueAtMs" text',
    `
    UPDATE commerce_search.projection_runners runner
    SET next_reconcile_at = least(${dueAt}, date_trunc('milliseconds', clock_timestamp())),
        notice_generation = ${noticeGeneration} + 1
    WHERE ${runnerScope}
    RETURNING ${epochMs(dueAt)}::text`,
    lockRunner(),
  ),
  // Promote a sealed lane together with the slice's group pointers (D26 section 4): $7 names the group units the active
  // configuration asks for. The lane serves only once each of them serves, and the slice then points at exactly those
  // units and at none for a group not asked for; until then the slice keeps what it serves.
  promoteLane: routine(
    'promote_lane',
    [uuid, json, integer, text, json],
    applied,
    `
    WITH wanted AS (${wantedGroups('$7')}),
    target AS MATERIALIZED (
      SELECT s.slice_id, s.serving_lane_id, l.lane_id,
        ${wantedServingUnit('CATEGORIES')} AS category, ${wantedServingUnit('CONTENT')} AS content
      FROM commerce_search.discovery_slices s
      JOIN commerce_search.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
      CROSS JOIN ${sealCut}
      WHERE ${liveSlice} AND l.lane_id = $3 AND l.state = 'VERIFIED' AND l.attribute_role_bindings = $4
        AND l.profile_fingerprint = $6 AND ${currentSeal}
        AND EXISTS (
          SELECT 1 FROM commerce_search.projection_runners runner
          JOIN commerce_search.slice_runs r ON ${laneRunEpoch}
          WHERE ${runnerScope} AND r.status IN ('RUNNING', 'ACTIVATED')
        )
        AND ${wantedGroupsServe}
    ), retired AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.serving_lane_id
    ), promoted AS (
      UPDATE commerce_search.slice_lanes l SET state = 'SERVING'
      FROM target t WHERE l.tenant_id = $1 AND l.slice_id = t.slice_id AND l.lane_id = t.lane_id
      RETURNING l.slice_id, l.lane_id
    )
    UPDATE commerce_search.discovery_slices s
    SET serving_lane_id = p.lane_id, state = 'ACTIVE', category_unit_id = t.category, content_unit_id = t.content
    FROM promoted p JOIN target t ON t.slice_id = p.slice_id
    WHERE ${liveSlice} AND s.slice_id = p.slice_id
    RETURNING true`,
    // Neither the incoming nor the outgoing lane may introduce a lock wait after the freshness check.
    `
    IF $4 IS NULL THEN RETURN; END IF;${requireWanted('$7')}${lockRunner()}${lockConfigurationHead}${generationMatches}${lockLiveSlice(sliceByLane)}
    PERFORM 1 FROM commerce_search.slice_lanes l
    JOIN commerce_search.discovery_slices s ON s.tenant_id = l.tenant_id AND s.slice_id = l.slice_id
    WHERE ${liveSlice} AND ${sliceByLane} AND l.lane_id IN ($3, s.serving_lane_id)
    ORDER BY l.lane_id FOR UPDATE OF l;${lockRunningLaneRun}`,
  ),
  // Exact status of one claim of one lane, terminal claims included.
  readClaimStatus: routine(
    'read_claim_status',
    [uuid, uuid],
    '"claimStatus" text',
    `
    SELECT r.status FROM commerce_search.slice_runs r
    WHERE ${runScope} AND r.lane_id = $3 AND r.run_id = $4`,
  ),
  // Point every serving slice of the seller at the serving unit of each group its configuration asks for, and clear the
  // pointer of a group it no longer asks for, only while $5 is still the active configuration generation: the runner
  // computed $4 from that generation, so an activation that committed meanwhile (and pointed the slices itself) is
  // never undone. Answers the slices it changed.
  attachGroupUnits: routine(
    'attach_group_units',
    [text, json, integer],
    sliceIdResult,
    `
    WITH wanted AS (${wantedGroups('$4')}),
    next AS (
      SELECT s.slice_id,
        ${groupPointer('CATEGORIES', 'category_unit_id')} AS category,
        ${groupPointer('CONTENT', 'content_unit_id')} AS content
      FROM commerce_search.discovery_slices s
      WHERE ${sliceScope} AND s.state = 'ACTIVE'
    )
    UPDATE commerce_search.discovery_slices s
    SET category_unit_id = n.category, content_unit_id = n.content
    FROM next n
    WHERE s.tenant_id = $1 AND s.slice_id = n.slice_id
      AND (s.category_unit_id IS DISTINCT FROM n.category OR s.content_unit_id IS DISTINCT FROM n.content)
    RETURNING s.slice_id`,
    `${groupLease}
    ${requireWanted('$4')}${lockConfigurationHead}${generationMatches}`,
  ),
  // The seller's live group units, one document each, in unit order.
  readGroupUnits: routine(
    'read_group_units',
    [],
    'unit jsonb',
    `
    SELECT jsonb_build_object(
      'analyzerIdentity', u.analyzer_identity, 'build', u.build,
      'coreActiveRevision', u.core_active_revision::text, 'coreInvalidationRevision', u.core_invalidation_revision::text,
      'coveredAtMs', ${epochMs('u.covered_at')}::text, 'coveredPosition', u.covered_position::text,
      'groupKind', u.group_kind, 'incarnation', u.incarnation, 'languageTag', u.language_tag,
      'nextEdgeMs', ${epochMs('u.next_edge')}::text, 'profile', u.profile, 'profileFingerprint', u.profile_fingerprint,
      'skippedCount', u.skipped_count, 'state', u.state, 'storefrontAppId', u.storefront_app_id, 'unitId', u.unit_id,
      'channel', u.channel, 'storefrontApplicationId', u.storefront_application_id
    )
    FROM commerce_search.discovery_group_units u
    WHERE ${groupScope} AND u.state <> 'RETIRED' AND ${scopedGroup}
    ORDER BY u.unit_id`,
  ),
  readLaneSlice: routine(
    'read_lane_slice',
    [uuid],
    '"sliceId" uuid, "sliceState" text',
    `
    SELECT s.slice_id, s.state
    FROM commerce_search.discovery_slices s
    JOIN commerce_search.slice_lanes l ON l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
    WHERE ${sliceScope} AND l.lane_id = $3`,
  ),
  // After a recovery fence no slice serves; a slice that serves again was published in the current epoch.
  readPendingSlices: routine(
    'read_pending_slices',
    [],
    sliceIdResult,
    `
    SELECT s.slice_id FROM commerce_search.discovery_slices s
    WHERE ${liveSlice} AND s.serving_lane_id IS NULL
    ORDER BY s.slice_id`,
  ),
  // The serving lanes the reconciliation pass checks, read in the leased runner transaction.
  readReconcileLanes: routine(
    'read_reconcile_lanes',
    [],
    `"laneId" uuid, "catalogBasis" jsonb, "coverageSetId" uuid, "coverageDigest" text, "sliceBasisKey" text,
      "validUntilMs" text, "releaseDeadlineMs" text, "evidenceKey" text, "languageTag" text, "marketId" text,
      "storefrontAppId" text, "counterpartyId" uuid`,
    `
    SELECT l.lane_id, l.catalog_basis, l.coverage_set_id, l.coverage_digest, l.slice_basis_key,
      ${epochMs('l.valid_until')}::text, ${epochMs('l.release_deadline')}::text, ${laneEvidenceKey},
      s.language_tag, s.market_id, s.storefront_app_id, s.counterparty_id
    FROM commerce_search.discovery_slices s, commerce_search.slice_lanes l
    WHERE ${servingLane}
    ORDER BY l.lane_id`,
  ),
  // The seller's reconciliation checkpoint, its due time and the notice generation the pass observes, only
  // while $3 holds the live lease.
  readReconcileSchedule: routine(
    'read_reconcile_schedule',
    [text],
    'pass jsonb, "dueAtMs" text, "noticeGeneration" text',
    `
    SELECT runner.reconcile_pass, ${epochMs(dueAt)}::text, ${noticeGeneration}::text
    FROM commerce_search.projection_runners runner
    WHERE ${runnerLease}`,
    `${leaseInput}${lockRunner()}${requireRunnerLease}`,
  ),
  // One row with the pending entries in queue order, only while $3 holds the live lease; the row lock is kept.
  readRequests: routine(
    'read_requests',
    [text],
    'requested jsonb',
    `
    SELECT coalesce((
      SELECT jsonb_agg(entry.item ORDER BY entry.ordinal) FROM ${queueEntries} WHERE ${isPendingEntry}
    ), '[]'::jsonb)
    FROM commerce_search.projection_runners runner
    WHERE ${runnerLease}`,
    `${leaseInput}${lockRunner()}${requireRunnerLease}`,
  ),
  readRunPages: routine(
    'read_run_pages',
    [uuid],
    '"pageIndex" integer, "cursorAfter" jsonb, "pageFingerprint" text, "documentCount" integer',
    `
    SELECT p.page_index, p.cursor_after, p.fingerprint, p.document_count
    FROM commerce_search.slice_run_pages p
    WHERE p.tenant_id = $1 AND p.run_id = $3 AND EXISTS (
      SELECT 1 FROM commerce_search.slice_runs r WHERE ${runScope} AND r.run_id = p.run_id
    )
    ORDER BY p.page_index`,
  ),
  // The write-ahead records of one exact run of the seller, with the epoch it was claimed in; terminal runs included.
  readRunRecord: routine(
    'read_run_record',
    [uuid],
    '"laneId" uuid, status text, "recoveryEpoch" text, current boolean, records jsonb',
    `
    SELECT r.lane_id, r.status, r.recovery_epoch::text, r.recovery_epoch = runner.recovery_epoch,
      coalesce(r.owner_cursor, '{}'::jsonb)
    FROM commerce_search.slice_runs r
    JOIN commerce_search.projection_runners runner ON ${runnerScope}
    WHERE ${runScope} AND r.run_id = $3`,
  ),
  // The lane work of the seller in one document: the Tenant's active search configuration (its generation and,
  // after the first activation, the active revision's options section), every live slice with its non-retired
  // lanes, their seal, and the RUNNING run of each lane at the seller's current recovery epoch.
  readLaneWork: routine(
    'read_lane_work',
    [],
    'work jsonb',
    `
    SELECT jsonb_build_object(
      'activeGeneration', coalesce(h.active_generation, 0),
      'initialDefaultsVersion', h.initial_defaults_version,
      'configuration', (
        SELECT jsonb_build_object(
          'businessDefaultsVersion', rv.business_defaults_version, 'options', sec.body, 'revisionId', rv.revision_id,
          'merchandising', (
            SELECT msec.body FROM commerce_search.configuration_sections msec
            WHERE msec.tenant_id = rv.tenant_id AND msec.kind = rv.merchandising_kind
              AND msec.fingerprint = rv.merchandising_fingerprint
          )
        )
        FROM commerce_search.configuration_activations a
        JOIN commerce_search.configuration_revisions rv ON rv.tenant_id = a.tenant_id AND rv.revision_id = a.revision_id
        JOIN commerce_search.configuration_sections sec
          ON sec.tenant_id = rv.tenant_id AND sec.kind = rv.options_kind AND sec.fingerprint = rv.options_fingerprint
        WHERE a.tenant_id = $1 AND a.generation = h.active_generation
      ),
      'slices', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'channel', s.channel, 'counterpartyId', s.counterparty_id,
          'languageTag', s.language_tag, 'marketId', s.market_id, 'servingLaneId', s.serving_lane_id,
          'sliceId', s.slice_id, 'state', s.state, 'storefrontAppId', s.storefront_app_id,
          'storefrontApplicationId', s.planned_from->>'storefrontApplicationId',
          'lanes', coalesce((
            SELECT jsonb_agg(jsonb_build_object(
              'attributeRoleBindings', l.attribute_role_bindings, 'catalogBasis', l.catalog_basis,
              'coreActiveRevision', l.core_active_revision::text,
              'coreInvalidationRevision', l.core_invalidation_revision::text,
              'coverageDigest', l.coverage_digest, 'coverageSetId', l.coverage_set_id, 'laneId', l.lane_id,
              'profileFingerprint', l.profile_fingerprint, 'sealRevision', l.seal_revision::text,
              'sliceBasisKey', l.slice_basis_key, 'state', l.state,
              'validFromMs', ${epochMs('l.valid_from')}::text, 'validUntilMs', ${epochMs('l.valid_until')}::text,
              'run', (
                SELECT jsonb_build_object(
                  'generationKey', r.generation_key, 'rebuildVersion', r.rebuild_version::text, 'runId', r.run_id
                )
                FROM commerce_search.slice_runs r
                WHERE ${laneRunEpoch} AND r.status = 'RUNNING'
              )
            ) ORDER BY l.lane_id)
            FROM commerce_search.slice_lanes l
            WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
          ), '[]'::jsonb)
        ) ORDER BY s.slice_id)
        FROM commerce_search.discovery_slices s
        WHERE ${liveSlice}
      ), '[]'::jsonb)
    )
    FROM commerce_search.projection_runners runner
    LEFT JOIN commerce_search.configuration_heads h ON h.tenant_id = runner.tenant_id
    WHERE ${runnerScope}`,
  ),
  // Every tuple an ENROLL of the seller was acknowledged for, slice or no slice, in tuple order.
  readDiscoveryTuples: routine(
    'read_discovery_tuples',
    [],
    '"languageTag" text, "marketId" text, "storefrontAppId" text',
    `
    SELECT ${tupleItem}->>'languageTag', ${tupleItem}->>'marketId', ${tupleItem}->>'storefrontAppId'
    FROM commerce_search.projection_runners runner
    CROSS JOIN LATERAL jsonb_array_elements(runner.discovery_tuples) AS known(item)
    WHERE ${runnerScope}
    ORDER BY 3, 2, 1`,
  ),
  // Stored slices of the seller for the planner; the owner basis key is the one recorded with the plan, and only with the
  // registration it names: a plan that recorded none has no recorded basis, so the next owner answer records it.
  readSlices: routine(
    'read_slices',
    [],
    '"sliceId" uuid, "basisKey" text, retired boolean, key jsonb',
    `
    SELECT s.slice_id, CASE WHEN s.planned_from ? 'storefrontApplicationId' THEN s.planned_from->>'basisKey' END,
      s.state = 'RETIRED', jsonb_build_object(
      'channel', s.channel, 'languageTag', s.language_tag, 'marketId', s.market_id,
      'sellingLegalEntityId', s.selling_legal_entity_id, 'storefrontAppId', s.storefront_app_id,
      'subjectClass', s.subject_class, 'tenantId', s.tenant_id
    ) || CASE WHEN s.counterparty_id IS NULL THEN '{}'::jsonb
      ELSE jsonb_build_object('counterpartyId', s.counterparty_id) END
    FROM commerce_search.discovery_slices s
    WHERE ${sliceScope}
    ORDER BY s.slice_id`,
  ),
  // Remembers the tuple of an acknowledged ENROLL once, in the enrollment's own transaction.
  recordDiscoveryTuple: routine(
    'record_discovery_tuple',
    [text, text, text],
    applied,
    `
    UPDATE commerce_search.projection_runners runner
    SET discovery_tuples = CASE WHEN runner.discovery_tuples @> jsonb_build_array(${namedTuple})
      THEN runner.discovery_tuples ELSE runner.discovery_tuples || jsonb_build_array(${namedTuple}) END
    WHERE ${runnerScope}
    RETURNING true`,
    `
    IF $3 IS NULL OR $4 IS NULL OR $5 IS NULL THEN RETURN; END IF;${lockRunner()}`,
  ),
  // The checkpoint of a group unit's rebuild: `{}` asks for a new generation, null clears a finished or dropped one.
  recordGroupBuild: routine(
    'record_group_build',
    [text, uuid, { ...json, nullable: true }],
    applied,
    `
    UPDATE commerce_search.discovery_group_units u SET build = $5, updated_at = statement_timestamp()
    WHERE ${groupUnit} AND u.state <> 'RETIRED'
    RETURNING true`,
    groupLease,
  ),
  // One catch-up turn of a serving unit: its Core revisions, the owner position and instant it now covers (never an
  // earlier position), the next effective edge and the rows it skipped.
  recordGroupCatchUp: routine(
    'record_group_catch_up',
    [text, uuid, bigint, bigint, bigint, timestamp, { ...timestamp, nullable: true }, integer],
    applied,
    `
    UPDATE commerce_search.discovery_group_units u
    SET core_active_revision = $5, core_invalidation_revision = $6, covered_position = $7,
        covered_at = greatest(u.covered_at, $8), next_edge = $9, skipped_count = u.skipped_count + $10,
        updated_at = statement_timestamp()
    WHERE ${groupUnit} AND u.state = 'SERVING' AND u.build IS NULL AND $7 >= u.covered_position AND $10 >= 0
    RETURNING true`,
    groupLease,
  ),
  recordRunPage: routine(
    'record_run_page',
    [uuid, integer, { ...json, nullable: true }, text, integer, text],
    applied,
    `
    WITH staged AS (
      INSERT INTO commerce_search.slice_run_pages
        (tenant_id, run_id, page_index, cursor_after, fingerprint, document_count)
      SELECT $1, r.run_id, $4, $5, $6, $7
      FROM commerce_search.slice_runs r
      WHERE ${runScope} AND r.run_id = $3 AND r.status = 'RUNNING' AND $4 >= 0 AND $7 >= 0
        AND r.lease_owner = $8 AND r.lease_expires_at > clock_timestamp() AND ${liveRunLane}
      ON CONFLICT DO NOTHING
      RETURNING run_id
    ), progressed AS (
      UPDATE commerce_search.slice_runs r SET ${clearStall}
      FROM staged WHERE r.tenant_id = $1 AND r.run_id = staged.run_id AND r.stall_attempts IS NOT NULL
    )
    SELECT true FROM staged`,
    lockRun,
  ),
  // Receipt replay needs only the seller lock. A new request also locks configuration,
  // parents and children before rechecking the wall-clock lease in the fenced update.
  recoverSeller: routine(
    'recover_seller',
    [text, uuid],
    'recovery_epoch text',
    `
    WITH fenced AS (
      UPDATE commerce_search.projection_runners runner
      SET recovery_epoch = runner.recovery_epoch + 1,
          requested = runner.requested || jsonb_build_array(jsonb_build_object(
            'kind', '${receiptKind}', 'requestId', $4, 'recoveryEpoch', (runner.recovery_epoch + 1)::text
          ))
      WHERE ${runnerLease}
      RETURNING runner.recovery_epoch
    ), closed AS (
      UPDATE commerce_search.discovery_slices s
      SET serving_lane_id = NULL, state = CASE WHEN s.state = 'ACTIVE' THEN 'PLANNED' ELSE s.state END
      FROM fenced WHERE ${sliceScope} AND s.state <> 'RETIRED' AND s.serving_lane_id IS NOT NULL
    ), retired AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM fenced WHERE ${laneScope} AND (
        l.state IN ('SERVING', 'VERIFIED') OR (l.state = 'REQUESTED' AND EXISTS (
          SELECT 1 FROM commerce_search.slice_runs r
          WHERE r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id
        ))
      )
    ), abandoned AS (
      UPDATE commerce_search.slice_runs r SET status = 'ABANDONED', updated_at = statement_timestamp(), ${clearStall}
      FROM fenced WHERE ${runScope} AND r.status = 'RUNNING'
    )
    SELECT fenced.recovery_epoch::text FROM fenced`,
    `
    IF $4 IS NULL THEN RETURN; END IF;${lockRunner()}${requireRunnerLease}
    RETURN QUERY
    SELECT entry.receipt->>'recoveryEpoch'
    FROM commerce_search.projection_runners runner
    CROSS JOIN LATERAL jsonb_array_elements(runner.requested) AS entry(receipt)
    WHERE ${runnerScope}
      AND entry.receipt->>'kind' = '${receiptKind}' AND entry.receipt->>'requestId' = $4::text;
    IF FOUND THEN RETURN; END IF;${lockConfigurationHead}
    PERFORM 1 FROM commerce_search.discovery_slices s
    WHERE ${sliceScope} ORDER BY s.slice_id FOR UPDATE OF s;
    PERFORM 1 FROM commerce_search.slice_lanes l
    WHERE ${laneScope} ORDER BY l.lane_id FOR UPDATE OF l;
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE ${runScope} AND r.status = 'RUNNING' ORDER BY r.run_id FOR UPDATE OF r;`,
  ),
  // Seller-fenced release at the end of a delivery: only the lease owner releases, and it reads the
  // queue and the latched due time under the same row lock, so no admission or notice before it is missed.
  // The released marker keeps the owner as the seller's continuation until a newer runner key claims.
  releaseRunnerLease: routine(
    'release_runner_lease',
    [text],
    'pending boolean, "dueAtMs" text',
    `
    UPDATE commerce_search.projection_runners runner
    SET lease_expires_at = ${releasedLease}
    WHERE ${runnerScope} AND runner.lease_owner = $3
    RETURNING EXISTS (SELECT 1 FROM ${queueEntries} WHERE ${isPendingEntry}), ${epochMs(dueAt)}::text`,
    `${leaseInput}${lockRunner()}`,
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
    // Only a stale VERIFIED lane blocks a new build without being claimable itself. Keep SERVING in place.
    `${lockLiveSlice(sliceById)}
    IF EXISTS (
      SELECT 1 FROM commerce_search.slice_lanes l WHERE l.tenant_id = $1 AND l.lane_id = $4
    ) THEN RETURN; END IF;
    PERFORM 1 FROM commerce_search.slice_lanes l
    WHERE ${requestedCandidate} FOR UPDATE OF l;
    UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
    FROM ${sealCut}
    WHERE ${requestedCandidate} AND (${currentSeal}) IS NOT TRUE;`,
  ),
  // Queue one REBUILD of the lane's slice under the live lease, only while the lane still serves with
  // this exact evidence. The request ID is derived from the lane snapshot, so a repeat is one entry. Success
  // is the append itself or the identical entry already pending under the same fence, never the lane alone.
  // The entry names its slice: the rebuild of one company's (or the Guest) lane never rebuilds another slice
  // of the same tuple.
  // A new group unit of the seller, unless a live one of the same storefront, language, group and shape exists. A
  // Content unit records the channel and registration of its page choice ($11, $12); a Category unit records neither.
  requestGroupUnit: routine(
    'request_group_unit',
    [text, uuid, text, text, text, text, json, text, { ...text, nullable: true }, { ...uuid, nullable: true }],
    applied,
    `
    INSERT INTO commerce_search.discovery_group_units (
      tenant_id, selling_legal_entity_id, unit_id, storefront_app_id, language_tag, group_kind, profile_fingerprint,
      profile, analyzer_identity, state, build, channel, storefront_application_id
    )
    SELECT $1, $2, $4, $5, $6, $7, $8, $9, $10, 'REQUESTED', '{}'::jsonb, $11, $12
    WHERE ($7 = 'CONTENT') = ($11 IS NOT NULL AND $12 IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM commerce_search.discovery_group_units u WHERE ${groupNaturalKey})
    ON CONFLICT DO NOTHING
    RETURNING true`,
    groupLease,
  ),
  requestLaneRebuild: routine(
    'request_lane_rebuild',
    [text, uuid, text],
    'requested boolean',
    `
    WITH target AS MATERIALIZED (
      SELECT jsonb_build_object(
          'kind', 'REBUILD', 'languageTag', s.language_tag, 'marketId', s.market_id,
          'storefrontAppId', s.storefront_app_id
        ) AS request, ${rebuildRequestId} AS request_id, s.slice_id
      FROM commerce_search.discovery_slices s, commerce_search.slice_lanes l
      CROSS JOIN LATERAL (SELECT md5(l.lane_id::text || ':' || $5) AS digest) h
      WHERE ${servingLane} AND l.lane_id = $4 AND ${laneEvidenceKey} = $5
    ), appended AS (
      UPDATE commerce_search.projection_runners runner
      SET requested = runner.requested || jsonb_build_array(jsonb_build_object(
        'request', t.request, 'requestId', t.request_id, 'sliceId', t.slice_id
      ))
      FROM target t
      WHERE ${runnerLease} AND NOT EXISTS (
        SELECT 1 FROM ${queueEntries} WHERE entry.item->>'requestId' = t.request_id
      )
      RETURNING true
    ), pending AS (
      SELECT true FROM commerce_search.projection_runners runner, target t
      WHERE ${runnerLease} AND EXISTS (
        SELECT 1 FROM ${queueEntries}
        WHERE ${isPendingEntry}
          AND entry.item = jsonb_build_object('request', t.request, 'requestId', t.request_id, 'sliceId', t.slice_id)
      )
    )
    SELECT EXISTS (SELECT 1 FROM appended) OR EXISTS (SELECT 1 FROM pending)`,
    `${leaseInput}
    IF $4 IS NULL OR $5 IS NULL THEN RETURN; END IF;${lockRunner()}${requireRunnerLease}`,
  ),
  // Retiring a slice retires its lanes and abandons their running builds in the same statement, so a build cut short
  // records no page and no activation of the retired slice afterwards.
  retireSlice: routine(
    'retire_slice',
    [uuid],
    applied,
    `
    WITH retired_slice AS (
      UPDATE commerce_search.discovery_slices s
      SET state = 'RETIRED', retired_at = statement_timestamp(), updated_at = statement_timestamp(), serving_lane_id = NULL,
          category_unit_id = NULL, content_unit_id = NULL
      WHERE ${liveSlice} AND ${sliceById}
      RETURNING s.tenant_id, s.slice_id
    ), retired_lanes AS (
      UPDATE commerce_search.slice_lanes l SET state = 'RETIRED'
      FROM retired_slice s
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id AND l.state <> 'RETIRED'
    ), abandoned AS (
      UPDATE commerce_search.slice_runs r SET status = 'ABANDONED', updated_at = statement_timestamp(), ${clearStall}
      FROM retired_slice s, commerce_search.slice_lanes l
      WHERE l.tenant_id = s.tenant_id AND l.slice_id = s.slice_id
        AND r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.status = 'RUNNING'
    )
    SELECT true FROM retired_slice`,
    `${lockConfigurationHead}${lockLiveSlice(sliceById)}
    PERFORM 1 FROM commerce_search.slice_runs r
    JOIN commerce_search.slice_lanes l ON l.tenant_id = r.tenant_id AND l.lane_id = r.lane_id
    WHERE r.tenant_id = $1 AND l.slice_id = $3 AND r.status = 'RUNNING'
    ORDER BY r.run_id FOR UPDATE OF r;`,
  ),
  // Moves the named pending entries to the tail in their relative order, so later work gets a turn.
  rotateRequests: routine(
    'rotate_requests',
    [text, uuids],
    applied,
    rewriteQueue('true', `${isNamedEntry}, entry.ordinal`),
    leasedQueue,
  ),
  // RECOVER: every live group unit of the seller rebuilds from empty; each keeps serving until its rebuild activates.
  rebuildGroupUnits: routine(
    'rebuild_group_units',
    [text],
    '"unitId" uuid',
    `
    UPDATE commerce_search.discovery_group_units u SET build = '{}'::jsonb, updated_at = statement_timestamp()
    WHERE ${groupScope} AND u.state <> 'RETIRED' AND ${scopedGroup}
    RETURNING u.unit_id`,
    groupLease,
  ),
  // Retire every live unit the configuration no longer asks for that no live slice points at and that no pending
  // configuration holds. A hold is a column of the unit row itself, so a hold committed while this update waits for
  // the row is seen when PostgreSQL rechecks the row.
  // Serialize with generation publication. A legacy Content pointer still protects its unit by ID, even without a choice.
  retireGroupUnits: routine(
    'retire_group_units',
    [text, json],
    '"unitId" uuid',
    `
    WITH wanted AS (${wantedGroups('$4')})
    UPDATE commerce_search.discovery_group_units u
    SET state = 'RETIRED', build = NULL, updated_at = statement_timestamp()
    WHERE ${groupScope} AND u.state <> 'RETIRED' AND (${scopedGroup}
        OR (u.group_kind = 'CONTENT' AND u.channel IS NULL AND u.storefront_application_id IS NULL))
      AND (u.held_until IS NULL OR u.held_until <= clock_timestamp())
      AND NOT EXISTS (
        SELECT 1 FROM wanted w
        WHERE w.storefront = u.storefront_app_id AND w.language = u.language_tag AND w.grp = u.group_kind
          AND w.fingerprint = u.profile_fingerprint
          AND (w.grp = 'CATEGORIES' OR (u.channel = w.channel AND u.storefront_application_id::text = w.registration))
      )
      AND NOT EXISTS (
        SELECT 1 FROM commerce_search.discovery_slices s
        WHERE s.tenant_id = u.tenant_id AND s.state <> 'RETIRED'
          AND s.selling_legal_entity_id = u.selling_legal_entity_id
          AND ((u.group_kind = 'CATEGORIES' AND s.category_unit_id = u.unit_id)
            OR (u.group_kind = 'CONTENT' AND s.content_unit_id = u.unit_id))
      )
    RETURNING u.unit_id`,
    `${groupLease}
    ${requireWanted('$4')}${lockConfigurationHead}${requireRunnerLease}`,
  ),
  // A rebuilt group unit serves its new generation from the owner position its traversal started at.
  sealLane: routine(
    'seal_lane',
    [
      uuid,
      json,
      uuid,
      text,
      text,
      text,
      text,
      timestamp,
      timestamp,
      text,
      text,
      bigint,
      json,
      bigint,
      bigint,
      { ...timestamp, nullable: true },
    ],
    applied,
    `
    UPDATE commerce_search.slice_lanes l
    SET state = CASE WHEN l.state = 'SERVING' THEN l.state ELSE 'VERIFIED' END,
        catalog_basis = $4, coverage_set_id = $5, coverage_digest = $6,
        slice_basis_key = $7, policy_epoch = $8, classification_basis = $9,
        valid_from = $10, valid_until = $11, analyzer_identity = $12,
        core_active_revision = $16, core_invalidation_revision = $17,
        release_deadline = $18, seal_revision = l.seal_revision + 1
    WHERE ${laneScope} AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING') AND $10 < $11 AND l.attribute_role_bindings = $15
      AND $16 IS NOT NULL AND $16 >= 0 AND $17 IS NOT NULL AND $17 >= 0
      AND $14 >= 0 AND l.seal_revision = $14 AND EXISTS (
        SELECT 1 FROM commerce_search.projection_runners runner
        WHERE ${sealLeaseOwner} AND runner.lease_expires_at > clock_timestamp() AND EXISTS (
          SELECT 1 FROM commerce_search.slice_runs r
          WHERE ${laneRunEpoch} AND (
            (r.status = 'RUNNING' AND r.lease_owner = $13 AND r.lease_expires_at > clock_timestamp())
            OR (l.state = 'SERVING' AND r.status = 'ACTIVATED')
          )
        )
      )
    RETURNING true`,
    `${lockRunner(sealLeaseOwner)}${lockLiveSlice(sliceByLane)}${lockRunningLaneRun}`,
  ),
  serveGroupUnit: routine(
    'serve_group_unit',
    [
      text,
      uuid,
      bigint,
      bigint,
      bigint,
      timestamp,
      { ...timestamp, nullable: true },
      { ...text, nullable: true },
      integer,
    ],
    applied,
    `
    UPDATE commerce_search.discovery_group_units u
    SET state = 'SERVING', build = NULL, core_active_revision = $5, core_invalidation_revision = $6,
        covered_position = $7, covered_at = $8, next_edge = $9, incarnation = $10, skipped_count = $11,
        updated_at = statement_timestamp()
    WHERE ${groupUnit} AND u.state <> 'RETIRED' AND u.build IS NOT NULL AND $11 >= 0
    RETURNING true`,
    groupLease,
  ),
  // Stages the publication the runner seals next, under the same lease, run and seal-revision fence as seal_lane.
  // $4 the successor, $5 the expected seal revision, $6 the runner lease owner.
  stageLaneSuccessor: routine(
    'stage_lane_successor',
    [uuid, json, bigint, text],
    applied,
    `
    UPDATE commerce_search.slice_lanes l
    SET successor = $4
    WHERE ${laneScope} AND l.lane_id = $3 AND l.state IN ('REQUESTED', 'SERVING')
      AND jsonb_typeof($4) = 'object' AND $5 >= 0 AND l.seal_revision = $5 AND EXISTS (
        SELECT 1 FROM commerce_search.projection_runners runner
        WHERE ${successorLeaseOwner} AND runner.lease_expires_at > clock_timestamp() AND EXISTS (
          SELECT 1 FROM commerce_search.slice_runs r
          WHERE ${laneRunEpoch} AND (
            (r.status = 'RUNNING' AND r.lease_owner = $6 AND r.lease_expires_at > clock_timestamp())
            OR (l.state = 'SERVING' AND r.status = 'ACTIVATED')
          )
        )
      )
    RETURNING true`,
    `${lockRunner(successorLeaseOwner)}${lockLiveSlice(sliceByLane)}${lockRunningLaneRun}`,
  ),
  // $8 is the one company a B2B slice serves; none plans the B2C Guest slice.
  upsertSlicePlan: routine(
    'upsert_slice_plan',
    [uuid, text, text, text, json, { ...uuid, nullable: true }],
    sliceIdResult,
    `
    INSERT INTO commerce_search.discovery_slices AS s
      (tenant_id, selling_legal_entity_id, slice_id, storefront_app_id, market_id, language_tag, channel, subject_class,
       counterparty_id, state, planned_from)
    VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $8 IS NULL THEN 'B2C' ELSE 'B2B' END,
      CASE WHEN $8 IS NULL THEN 'GUEST' ELSE 'COUNTERPARTY' END, $8, 'PLANNED', $7)
    ON CONFLICT ON CONSTRAINT commerce_search_discovery_slices_natural_uk
    DO UPDATE SET state = CASE WHEN s.state = 'RETIRED' THEN 'PLANNED' ELSE s.state END,
        retired_at = NULL, planned_from = EXCLUDED.planned_from, updated_at = statement_timestamp()
    WHERE ${sliceScope}
    RETURNING s.slice_id`,
    lockConfigurationHead,
  ),
  // Stores the whole reconciliation pass, stamped with the notice generation $6 it observed before its checks,
  // under the live lease. Only while $6 is still the seller's generation may the due time move later; after a
  // newer notice the stored pass names the older generation, so the next pass re-enrolls every lane at once.
  writeReconcilePass: routine(
    'write_reconcile_pass',
    [text, json, bigint, bigint],
    '"dueAtMs" text, "noticeGeneration" text',
    `
    UPDATE commerce_search.projection_runners runner
    SET reconcile_pass = jsonb_set($4, '{noticeGeneration}', to_jsonb($6::text)),
        next_reconcile_at = CASE
          WHEN ${noticeGeneration} = $6 THEN ${instantOf('$5')}
          ELSE least(${dueAt}, ${instantOf('$5')})
        END
    WHERE ${runnerLease} AND $6 <= ${noticeGeneration}
    RETURNING ${epochMs(dueAt)}::text, ${noticeGeneration}::text`,
    `${leaseInput}
    IF $4 IS NULL OR jsonb_typeof($4) <> 'object' OR $5 IS NULL OR $6 IS NULL OR $6 < 0 THEN RETURN; END IF;${lockRunner()}${requireRunnerLease}`,
  ),
  // The retired lanes of the seller's retired slices whose Core unit is not reclaimed yet, at most $4 under the live
  // lease. Lanes due now come first, those never failed before those whose backoff ended; a failing lane waits behind
  // them until its retry instant, so it never holds the batch. A revived slice keeps its retired lanes out of the batch
  // until it retires again.
  readRetiredLanes: routine(
    'read_retired_lanes',
    [text, integer],
    '"laneId" uuid, "sliceId" uuid, reclamation jsonb, "failedAttempts" integer, "retryAtMs" text, due boolean',
    `
    SELECT l.lane_id, l.slice_id, l.reclamation, l.reclaim_failed_attempts, ${epochMs('l.reclaim_retry_at')}::text,
      l.reclaim_retry_at IS NULL OR l.reclaim_retry_at <= clock_timestamp()
    FROM commerce_search.slice_lanes l
    JOIN commerce_search.discovery_slices s ON s.tenant_id = l.tenant_id AND s.slice_id = l.slice_id
    WHERE ${reclaimableLane} AND (l.reclamation ->> 'state') IS DISTINCT FROM 'RECLAIMED'
    ORDER BY l.reclaim_retry_at NULLS FIRST, l.lane_id
    LIMIT $4`,
    `${groupLease}
    IF $4 IS NULL OR $4 <= 0 THEN RETURN; END IF;`,
  ),
  // The outcome of one retired lane's reclamation step under the live lease: a failure, named by $5, counts one more
  // failed attempt and keeps the lane out of the batch for $6 milliseconds; a step that worked (null) clears them.
  recordLaneReclamationAttempt: routine(
    'record_lane_reclamation_attempt',
    [text, uuid, { ...text, nullable: true }, { ...integer, nullable: true }],
    '"retryAtMs" text',
    `
    UPDATE commerce_search.slice_lanes l
    SET reclaim_failed_attempts = CASE WHEN $5 IS NULL THEN 0 ELSE l.reclaim_failed_attempts + 1 END,
        reclaim_failure = $5,
        reclaim_retry_at = CASE WHEN $5 IS NULL THEN NULL
          ELSE date_trunc('milliseconds', clock_timestamp()) + $6 * interval '1 millisecond' END
    FROM commerce_search.discovery_slices s
    WHERE ${reclaimableLane} AND l.lane_id = $4
    RETURNING ${epochMs('l.reclaim_retry_at')}::text`,
    `${leaseInput}
    IF $4 IS NULL OR ($5 IS NULL) <> ($6 IS NULL) OR $6 <= 0 THEN RETURN; END IF;${lockRunner()}${requireRunnerLease}${lockLane}`,
  ),
  // A compare-and-set of one retired lane's reclamation under the live lease, only while its slice is retired.
  // Writing the stored value again is an exact replay, which also proves the slice is still retired. The write that
  // ends the reclamation deletes the lane's runs and their pages with it: their records and cursors name the Products
  // of the company's assortment.
  writeLaneReclamation: routine(
    'write_lane_reclamation',
    [text, uuid, { ...json, nullable: true }, json],
    applied,
    `
    SELECT true`,
    `${leaseInput}
    IF $4 IS NULL OR $6 IS NULL OR jsonb_typeof($6) <> 'object' THEN RETURN; END IF;${lockRunner()}${requireRunnerLease}${lockLane}
    UPDATE commerce_search.slice_lanes l
    SET reclamation = $6
    FROM commerce_search.discovery_slices s
    WHERE ${reclaimableLane} AND l.lane_id = $4
      AND (l.reclamation IS NOT DISTINCT FROM $5 OR l.reclamation = $6);
    IF NOT FOUND THEN RETURN; END IF;
    IF $6 ->> 'state' = 'RECLAIMED' THEN
      DELETE FROM commerce_search.slice_run_pages p
      WHERE p.tenant_id = $1 AND EXISTS (
        SELECT 1 FROM commerce_search.slice_runs r WHERE r.tenant_id = $1 AND r.run_id = p.run_id AND r.lane_id = $4
      );
      DELETE FROM commerce_search.slice_runs r WHERE r.tenant_id = $1 AND r.lane_id = $4;
    END IF;`,
  ),
  // The stall of one run of the seller: its failed attempts since its last staged page, null when it is not stalled.
  readRunStall: routine(
    'read_run_stall',
    [uuid],
    '"failedAttempts" integer',
    `
    SELECT r.stall_attempts FROM commerce_search.slice_runs r
    WHERE ${runScope} AND r.run_id = $3`,
  ),
  // One more failed attempt of the RUNNING run $4 of the current epoch, recorded only by its live lease owner $3 and
  // only over the failed attempts $5 it read: the class $6 and owner $7 of the failure. It moves neither the records,
  // the pages nor the lease, so a write a stale runner lost never replaces a newer runner's state.
  recordRunStall: routine(
    'record_run_stall',
    [text, uuid, { ...integer, nullable: true }, text, { ...text, nullable: true }],
    applied,
    `
    UPDATE commerce_search.slice_runs r
    SET stall_attempts = coalesce($5, 0) + 1, stall_code = $6, stall_owner = $7, stalled_at = statement_timestamp()
    FROM commerce_search.projection_runners runner
    WHERE ${runnerLease} AND ${runScope} AND r.run_id = $4 AND r.status = 'RUNNING'
      AND r.recovery_epoch = runner.recovery_epoch AND r.lease_owner = $3 AND r.lease_expires_at > clock_timestamp()
      AND r.stall_attempts IS NOT DISTINCT FROM $5
    RETURNING true`,
    `${leaseInput}
    IF $4 IS NULL OR $6 IS NULL OR $5 <= 0 THEN RETURN; END IF;${lockRunner()}${requireRunnerLease}${lockSellerRun}`,
  ),
  // Typed write-ahead records of one run in slice_runs.owner_cursor: a compare-and-set of one section
  // under the seller lease and the section's fence. Writing the stored value again is an exact replay.
  writeRunRecord: routine(
    'write_run_record',
    [text, uuid, text, { ...json, nullable: true }, json],
    applied,
    `
    UPDATE commerce_search.slice_runs r
    SET owner_cursor = jsonb_set(coalesce(r.owner_cursor, '{}'::jsonb), ARRAY[$5], $7),
        updated_at = statement_timestamp()
    FROM commerce_search.projection_runners runner
    WHERE ${runnerLease} AND ${runScope} AND r.run_id = $4 AND ${runRecordFence}
      AND ((r.owner_cursor -> $5) IS NOT DISTINCT FROM $6 OR (r.owner_cursor -> $5) = $7)
    RETURNING true`,
    `${leaseInput}
    IF $4 IS NULL OR $5 IS NULL OR $7 IS NULL OR $5 NOT IN ${runRecordSections} THEN RETURN; END IF;${lockRunner()}${requireRunnerLease}
    PERFORM 1 FROM commerce_search.slice_runs r
    WHERE ${runScope} AND r.run_id = $4
    FOR UPDATE OF r;
    IF NOT FOUND THEN RETURN; END IF;`,
  ),
} as const;

const replaceKeepAcl = 'replace-keep-acl';

const renderRoutine = (
  definition: (typeof runRoutines)[keyof typeof runRoutines],
  mode: 'create' | typeof replaceKeepAcl = 'create',
) => {
  const types = definition.parameters.map(({ type }) => type).join(', ');
  const signature = `commerce_search.${definition.name}(${types})`;
  const definitionSql = `CREATE${mode === 'create' ? '' : ' OR REPLACE'} FUNCTION ${signature}
RETURNS TABLE (${definition.result})
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $routine$${definition.source}$routine$;`;
  if (mode === replaceKeepAcl) {
    return definitionSql;
  }
  return `${definitionSql}
--> statement-breakpoint
REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`;
};

const statementBreakpoint = '\n--> statement-breakpoint\n';
export const COMMERCE_SEARCH_ROUTINE_SQL = Object.values(runRoutines)
  .map((definition) => renderRoutine(definition))
  .join(statementBreakpoint);

export const SEAL_LANE_TRANSITION_SQL = [
  'DROP FUNCTION commerce_search.commerce_search_seal_lane(uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb);',
  renderRoutine(runRoutines.sealLane),
].join(statementBreakpoint);

export const CLAIM_SLICE_RUN_REPLACEMENT_SQL = renderRoutine(runRoutines.claimSliceRun, replaceKeepAcl);
export const RECOVER_SELLER_SQL = renderRoutine(runRoutines.recoverSeller);

/**
 * The enrolled tuples of each seller. Every slice stored so far was planned from an acknowledged ENROLL of its tuple,
 * so those tuples are the seller's enrolled tuples until now; from here on each acknowledged ENROLL records its own.
 */
export const DISCOVERY_TUPLE_ROUTINE_SQL = [
  `UPDATE commerce_search.projection_runners runner
SET discovery_tuples = coalesce((
  SELECT jsonb_agg(DISTINCT ${tupleObject('s.storefront_app_id', 's.market_id', 's.language_tag')})
  FROM commerce_search.discovery_slices s
  WHERE s.tenant_id = runner.tenant_id AND s.selling_legal_entity_id = runner.selling_legal_entity_id
), '[]'::jsonb);`,
  renderRoutine(runRoutines.recordDiscoveryTuple),
  renderRoutine(runRoutines.readDiscoveryTuples),
].join(statementBreakpoint);

/** The successor publication a runner stages before its Core commit, created once after the lane build. */
export const LANE_SUCCESSOR_ROUTINE_SQL = renderRoutine(runRoutines.stageLaneSuccessor);

/** The lane work carries the active merchandising section so the build can bound release at its schedule edges. */
export const LANE_WORK_MERCHANDISING_SQL = renderRoutine(runRoutines.readLaneWork, replaceKeepAcl);

/**
 * The runner's group pointers under the configuration generation they were computed from (C12 review points 4 and 5):
 * attach takes that generation, so its signature changes and it is recreated with its grants.
 */
export const GROUP_POINTER_GENERATION_SQL = [
  'DROP FUNCTION commerce_search.commerce_search_attach_group_units(uuid, uuid, text, jsonb);',
  renderRoutine(runRoutines.attachGroupUnits),
].join(statementBreakpoint);

/**
 * The stall of a running run (#1697 section D) in its own columns, never in the run's records: its routines, and every
 * routine that stages a page or ends a run, which clears it.
 */
export const RUN_STALL_SQL = [
  renderRoutine(runRoutines.readRunStall),
  renderRoutine(runRoutines.recordRunStall),
  ...[runRoutines.recordRunPage, runRoutines.finishRun, runRoutines.retireSlice, runRoutines.recoverSeller].map(
    (definition) => renderRoutine(definition, replaceKeepAcl),
  ),
].join(statementBreakpoint);

/**
 * The hand-over from the runner of an earlier release (#1599 install compatibility). An install migrates while the
 * previous release still serves, and that release's runner cannot decode this release's runner routines. Its claim is
 * the first Search routine of every turn, and a claim that grants no lease completes the delivery, so the old claim
 * answers no row from here on: the retiring runner stops cleanly at its next wake (no failure, no dead delivery), and
 * this release claims through `acquire_runner_lease`. Every lease is released so that no turn the migration cut short
 * keeps this release's runner out; a released lease passes only to a newer runner key, which every request this
 * release publishes has.
 */
export const RUNNER_CLAIM_FENCE_SQL = [
  renderRoutine(runRoutines.retiredRunnerLeaseClaim, replaceKeepAcl),
  renderRoutine(runRoutines.claimRunnerLease),
  `-- #1599: the previous release's Search runner retires here. claim_runner_lease never grants again, so a runner of a
-- release before this migration completes its delivery at its next wake (no failure, no dead delivery), and this
-- release claims through acquire_runner_lease. After go-live each seller's runner is restarted by one RECONCILE through
-- request-search-projection-work (ops/zerops-stable/README.md, "Search runner hand-over").
-- Drop claim_runner_lease only in a release installed after one that applied this migration on every environment.
-- When main's next Commerce Search migration reaches demo, the chain has two leaves: join them with a snapshot-only
-- migration whose prevIds are both heads (app/docs/architecture/MERGING.md, V27); never edit this folder.
UPDATE commerce_search.projection_runners SET lease_expires_at = ${releasedLease}
WHERE lease_expires_at <> ${releasedLease};`,
].join(statementBreakpoint);

export const CONTENT_CHOICE_FENCES_SQL = [
  runRoutines.readGroupUnits,
  runRoutines.attachGroupUnits,
  runRoutines.promoteLane,
  runRoutines.retireGroupUnits,
  runRoutines.rebuildGroupUnits,
  runRoutines.recordGroupBuild,
  runRoutines.recordGroupCatchUp,
  runRoutines.serveGroupUnit,
]
  .map((definition) => renderRoutine(definition, replaceKeepAcl))
  .join(statementBreakpoint);

export const RETIRE_LEGACY_CONTENT_SQL = [runRoutines.attachGroupUnits, runRoutines.retireGroupUnits]
  .map((definition) => renderRoutine(definition, replaceKeepAcl))
  .join(statementBreakpoint);
