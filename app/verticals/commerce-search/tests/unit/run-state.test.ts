import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { COMMERCE_SEARCH_ROUTINE_SQL, runRoutines } from '../../src/projection/run/routines.sql.ts';
import {
  claimRunnerLease,
  makeRunState,
  nextSliceVersion,
  promoteLane,
  recordRunPage,
  sealLane,
} from '../../src/projection/run/run-state.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const legalEntityId = '00000000-0000-4000-8000-000000000002';
const otherSeller = '00000000-0000-4000-8000-000000000003';
const sliceA = '00000000-0000-4000-8000-000000000004';
const sliceB = '00000000-0000-4000-8000-000000000005';
const laneId = '00000000-0000-4000-8000-000000000006';
const runId = '00000000-0000-4000-8000-000000000007';
const runnerId = 'projection-runner';
const duration = 300_000;
const binding = { 'a.123456789abc': '10000000-0000-4000-8000-000000000001' };
const boundJson = (value: Readonly<Record<string, string>>) => expect.objectContaining({ oid: 3802, value });

const recording = () => {
  const dialect = new PgDialect();
  const statements: ReturnType<PgDialect['sqlToQuery']>[] = [];
  const scoped = (seller: string) =>
    scopedRoutineInvokerFromTransaction(
      (statement) => {
        statements.push(dialect.sqlToQuery(statement));
        return Effect.succeed([]);
      },
      { legalEntityId: seller, tenantId },
    );
  return { scoped, statements };
};

const functionSql = (name: string) =>
  COMMERCE_SEARCH_ROUTINE_SQL.split(`CREATE FUNCTION commerce_search.${name}(`)[1]?.split('REVOKE ALL')[0];

const sqlFor = (operation: keyof typeof runRoutines) => functionSql(runRoutines[operation].name);

describe('projection run state', () => {
  it.effect('uses verified scope and binds only the selected operation inputs', () =>
    Effect.gen(function* verifyBindings() {
      const { scoped, statements } = recording();
      const invoker = scoped(legalEntityId);
      const state = makeRunState(invoker);
      const conflictingScope = { legalEntityId: otherSeller, tenantId: sliceB };
      const page = {
        ...conflictingScope,
        cursorAfter: null,
        documentCount: 0,
        fingerprint: 'empty',
        pageIndex: 0,
        runId,
        runnerId,
      };
      const seal = {
        ...conflictingScope,
        analyzerIdentity: 'analyzer',
        attributeRoleBindings: binding,
        catalogBasis: yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)(
          {
            incarnation: sliceA,
            inventoryEpoch: '1',
            locale: 'cs-CZ',
            nextBoundary: '2026-12-02T00:00:00.000000Z',
            schemaVersion: '1',
            sourceEpoch: '3',
            tenantId,
          },
          { onExcessProperty: 'error' },
        ),
        classificationBasis: 'classification-2',
        coverageDigest: 'digest',
        coverageSetId: sliceB,
        expectedSealRevision: '0',
        laneId,
        policyEpoch: 'policy-41',
        runnerId,
        sliceBasisKey: 'basis',
        validFrom: '2026-12-01T00:00:00Z',
        validUntil: '2026-12-02T00:00:00Z',
      };
      const lease = { ...conflictingScope, leaseDurationMs: duration, runnerId };
      const slice = { ...conflictingScope, sliceId: sliceA };
      const lane = { ...conflictingScope, attributeRoleBindings: binding, laneId };
      const plan = {
        ...slice,
        languageTag: 'cs-CZ',
        marketId: 'Český-trh:Retail',
        plannedFrom: { basis: 'eligible' },
        storefrontAppId: 'cz-shop',
      };
      const claim = { ...lane, ...lease, generationKey: sliceB, rebuildVersion: '17', runId };
      yield* Effect.all([
        state.claimRunnerLease(lease),
        state.nextSliceVersion(slice),
        state.recordRunPage(page),
        state.sealLane(seal),
        state.promoteLane(lane),
        state.upsertSlicePlan(plan),
        state.retireSlice(slice),
        state.requestLane({ ...lane, ...slice, profileFingerprint: 'profile' }),
        state.claimSliceRun(claim),
        state.finishRun({ ...conflictingScope, runId, runnerId, status: 'ACTIVATED' }),
        claimRunnerLease(invoker, lease),
        nextSliceVersion(invoker, slice),
        recordRunPage(invoker, page),
        sealLane(invoker, seal),
        promoteLane(invoker, lane),
      ]);
      yield* Effect.all([
        state.sealLane({ ...seal, expectedSealRevision: '-1' }),
        state.sealLane({ ...seal, expectedSealRevision: '0x1' }),
        state.sealLane({ ...seal, expectedSealRevision: '9223372036854775808' }),
      ]);
      const names = [
        runRoutines.claimRunnerLease,
        runRoutines.nextSliceVersion,
        runRoutines.recordRunPage,
        runRoutines.sealLane,
        runRoutines.promoteLane,
        runRoutines.upsertSlicePlan,
        runRoutines.retireSlice,
        runRoutines.requestLane,
        runRoutines.claimSliceRun,
        runRoutines.finishRun,
      ].map(({ name }) => name);
      expect(statements.slice(0, 5)).toEqual(statements.slice(10));
      expect(statements.slice(0, 10).map(({ sql }) => names.find((name) => sql.includes(`"${name}"`)))).toEqual(names);
      expect(statements.slice(0, 10).map(({ params }) => params)).toEqual([
        [tenantId, legalEntityId, runnerId, duration],
        [tenantId, legalEntityId, sliceA],
        [tenantId, legalEntityId, runId, 0, null, 'empty', 0, runnerId],
        [
          tenantId,
          legalEntityId,
          laneId,
          expect.objectContaining({ oid: 3802, value: seal.catalogBasis }),
          sliceB,
          'digest',
          'basis',
          seal.policyEpoch,
          seal.classificationBasis,
          seal.validFrom,
          seal.validUntil,
          'analyzer',
          runnerId,
          seal.expectedSealRevision,
          boundJson(binding),
        ],
        [tenantId, legalEntityId, laneId, boundJson(binding)],
        [
          tenantId,
          legalEntityId,
          sliceA,
          plan.storefrontAppId,
          plan.marketId,
          plan.languageTag,
          expect.objectContaining({ oid: 3802, value: plan.plannedFrom }),
        ],
        [tenantId, legalEntityId, sliceA],
        [tenantId, legalEntityId, sliceA, laneId, 'profile', boundJson(binding)],
        [tenantId, legalEntityId, laneId, runId, sliceB, '17', runnerId, duration],
        [tenantId, legalEntityId, runId, runnerId, 'ACTIVATED'],
      ]);
      for (const { parameters } of Object.values(runRoutines)) {
        expect(parameters.map(({ source }) => source)).toEqual([
          'tenantId',
          'legalEntityId',
          ...parameters.slice(2).map(() => 'input'),
        ]);
      }
    }),
  );

  it.effect('claims independently by seller and allows a competing owner only at or after expiry', () =>
    Effect.gen(function* verifyLeaseCas() {
      const { scoped, statements } = recording();
      yield* Effect.all([
        makeRunState(scoped(legalEntityId)).claimRunnerLease({ leaseDurationMs: duration, runnerId: 'original' }),
        makeRunState(scoped(legalEntityId)).claimRunnerLease({ leaseDurationMs: duration, runnerId: 'competing' }),
        makeRunState(scoped(otherSeller)).claimRunnerLease({ leaseDurationMs: duration, runnerId: 'competing' }),
      ]);
      expect(statements.map(({ params }) => params.slice(0, 3))).toEqual([
        [tenantId, legalEntityId, 'original'],
        [tenantId, legalEntityId, 'competing'],
        [tenantId, otherSeller, 'competing'],
      ]);
      expect(sqlFor('claimRunnerLease')).toMatch(
        /ON CONFLICT \(tenant_id, selling_legal_entity_id\) DO NOTHING;\s+PERFORM 1 FROM commerce_search\.projection_runners runner\s+WHERE runner\.tenant_id = \$1 AND runner\.selling_legal_entity_id = \$2\s+FOR UPDATE OF runner;[\s\S]*RETURN QUERY\s+WITH claimed_at AS MATERIALIZED \(SELECT clock_timestamp\(\) AS instant\)/u,
      );
      expect(sqlFor('claimRunnerLease')).toMatch(
        /lease_expires_at = c\.instant \+ \$4 \* interval '1 millisecond',\s+heartbeat_at = c\.instant[\s\S]*AND \(runner\.lease_owner = \$3 OR runner\.lease_expires_at <= c\.instant\)\s+RETURNING true/u,
      );
    }),
  );

  it('starts the slice-run lease duration after waiting for the parent or conflicting run', () => {
    const claim = sqlFor('claimSliceRun');
    // Even if the parent wait exceeds the duration, the insert samples the clock after the wait.
    expect(claim).toMatch(
      /FOR UPDATE OF s;[\s\S]*RETURN QUERY\s+INSERT INTO commerce_search\.slice_runs[\s\S]*clock_timestamp\(\) \+ \$8 \* interval '1 millisecond'\s+FROM commerce_search\.slice_lanes/u,
    );
    // PostgreSQL evaluates the conflict predicate and update after locking the conflicting row.
    expect(claim).toMatch(
      /DO UPDATE\s+SET lease_owner = EXCLUDED\.lease_owner, lease_expires_at = clock_timestamp\(\) \+ \$8 \* interval '1 millisecond'\s+WHERE r\.lease_owner = EXCLUDED\.lease_owner OR r\.lease_expires_at <= clock_timestamp\(\)\s+RETURNING r\.run_id/u,
    );
  });

  it.effect('interleaves A, B, A without advancing any counter other than the selected slice', () =>
    Effect.gen(function* verifySliceCounters() {
      const { scoped, statements } = recording();
      const state = makeRunState(scoped(legalEntityId));
      yield* Effect.all([sliceA, sliceB, sliceA].map((sliceId) => state.nextSliceVersion({ sliceId })));
      expect(statements.map(({ params }) => params)).toEqual(
        [sliceA, sliceB, sliceA].map((id) => [tenantId, legalEntityId, id]),
      );
      expect(sqlFor('nextSliceVersion')).toMatch(
        /UPDATE commerce_search\.discovery_slices s\s+SET version_counter = s\.version_counter \+ 1\s+WHERE s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2 AND s\.slice_id = \$3\s+RETURNING s\.version_counter::text/u,
      );
    }),
  );

  it('rejects missing or mismatched transaction scope before every mutation', () => {
    for (const { name } of Object.values(runRoutines)) {
      expect(functionSql(name)).toMatch(
        /SECURITY DEFINER SET search_path = pg_catalog, pg_temp\s+AS \$routine\$\s+BEGIN\s+IF \(\$1 = nullif\(current_setting\('ontos\.tenant_id', true\), ''\)::uuid\s+AND \$2 = nullif\(current_setting\('ontos\.legal_entity_id', true\), ''\)::uuid\) IS NOT TRUE THEN\s+RAISE EXCEPTION [^;]+;\s+END IF;[\s\S]*RETURN QUERY/u,
      );
    }
  });

  it('re-enrolls a retired slice without replacing its identity or advancing its version', () => {
    expect(sqlFor('upsertSlicePlan')).toMatch(
      /^uuid, uuid, uuid, text, text, text, jsonb\)[\s\S]*DO UPDATE SET state = CASE WHEN s\.state = 'RETIRED' THEN 'PLANNED' ELSE s\.state END,\s+retired_at = NULL, planned_from = EXCLUDED\.planned_from, updated_at = statement_timestamp\(\)\s+WHERE s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2\s+RETURNING s\.slice_id/u,
    );
  });

  it.effect('requests a fresh lane for the same profile on re-enrollment', () =>
    Effect.gen(function* verifyReenrollmentBindings() {
      const { scoped, statements } = recording();
      const state = makeRunState(scoped(legalEntityId));
      const freshLane = '00000000-0000-4000-8000-000000000008';
      const request = { attributeRoleBindings: binding, laneId, profileFingerprint: 'profile', sliceId: sliceA };
      yield* state.requestLane(request);
      yield* state.retireSlice({ sliceId: sliceA });
      yield* state.upsertSlicePlan({
        languageTag: 'cs-CZ',
        marketId: 'Český-trh:Retail',
        plannedFrom: { basis: 'eligible' },
        sliceId: sliceB,
        storefrontAppId: 'cz-shop',
      });
      yield* state.requestLane({ ...request, laneId: freshLane });
      const rejected = yield* state.promoteLane({ attributeRoleBindings: binding, laneId });
      yield* state.requestLane({ ...request, attributeRoleBindings: {} });
      expect(rejected).toEqual([]);
      expect(statements[0]?.params).toEqual([
        tenantId,
        legalEntityId,
        sliceA,
        laneId,
        request.profileFingerprint,
        boundJson(binding),
      ]);
      expect(statements[3]?.params).toEqual([
        tenantId,
        legalEntityId,
        sliceA,
        freshLane,
        request.profileFingerprint,
        boundJson(binding),
      ]);
      expect(statements[4]?.params).toEqual([tenantId, legalEntityId, laneId, boundJson(binding)]);
      expect(statements[5]?.params.at(-1)).toEqual(boundJson({}));
    }),
  );

  it('locks the live scoped parent before mutating its lanes and retires all of them', () => {
    for (const operation of ['claimSliceRun', 'promoteLane', 'requestLane', 'retireSlice', 'sealLane'] as const) {
      expect(sqlFor(operation)).toMatch(
        /PERFORM 1 FROM commerce_search\.discovery_slices s\s+WHERE s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2 AND s\.state <> 'RETIRED'[\s\S]*?FOR UPDATE OF s;\s+IF NOT FOUND THEN RETURN; END IF;[\s\S]*?RETURN QUERY/u,
      );
    }
    expect(sqlFor('retireSlice')).toMatch(
      /SET state = 'RETIRED',[\s\S]*serving_lane_id = NULL[\s\S]*UPDATE commerce_search\.slice_lanes l SET state = 'RETIRED'\s+FROM retired_slice s\s+WHERE l\.tenant_id = s\.tenant_id AND l\.slice_id = s\.slice_id AND l\.state <> 'RETIRED'/u,
    );
    expect(sqlFor('claimSliceRun')).toContain("l.state IN ('REQUESTED', 'SERVING')");
    expect(sqlFor('requestLane')).toMatch(
      /INSERT INTO commerce_search\.slice_lanes \(tenant_id, slice_id, lane_id, profile_fingerprint, state, attribute_role_bindings\)\s+SELECT \$1, s\.slice_id, \$4, \$5, 'REQUESTED', \$6[\s\S]*ON CONFLICT DO NOTHING/u,
    );
  });

  it('binds the attribute role map last and compares it as plain jsonb', () => {
    expect(sqlFor('requestLane')).toMatch(
      /^uuid, uuid, uuid, uuid, text, jsonb\)\s+RETURNS TABLE \(applied boolean\)/u,
    );
    expect(sqlFor('promoteLane')).toMatch(/^uuid, uuid, uuid, jsonb\)\s+RETURNS TABLE \(applied boolean\)/u);
    expect(COMMERCE_SEARCH_ROUTINE_SQL).not.toContain('attribute_role_bindings::text');
  });

  it('fences sealing with the live runner lease and expected revision without promoting', () => {
    const seal = sqlFor('sealLane');
    expect(seal).toMatch(
      /^uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb\)\s+RETURNS TABLE \(applied boolean\)/u,
    );
    expect(seal).toContain('l.attribute_role_bindings = $15');
    expect(seal?.split('SET state')[1]?.split('WHERE ')[0]).not.toContain('attribute_role_bindings');
    expect(seal).toMatch(
      /WHERE runner\.tenant_id = \$1 AND runner\.selling_legal_entity_id = \$2 AND runner\.lease_owner = \$13\s+FOR UPDATE OF runner;[\s\S]*RETURN QUERY\s+UPDATE/u,
    );
    expect(seal).toContain("SET state = CASE WHEN l.state = 'SERVING' THEN l.state ELSE 'VERIFIED' END");
    expect(seal).toContain('policy_epoch = $8, classification_basis = $9');
    expect(seal).toContain("l.state IN ('REQUESTED', 'SERVING') AND $10 < $11");
    expect(seal).toContain('seal_revision = l.seal_revision + 1');
    expect(seal).toContain('l.seal_revision = $14');
    expect(seal).toContain('runner.lease_owner = $13 AND runner.lease_expires_at > clock_timestamp()');
    expect(seal).not.toContain('serving_lane_id');
    expect(seal).not.toContain("'ACTIVE'");
  });

  it('installs the pointer and activates a live parent only on verified-lane promotion', () => {
    const promote = sqlFor('promoteLane');
    expect(promote).toMatch(
      /s\.state <> 'RETIRED' AND l\.lane_id = \$3 AND l\.state = 'VERIFIED' AND l\.attribute_role_bindings = \$4/u,
    );
    expect(promote).toContain('l.lane_id = t.serving_lane_id');
    // An empty VERIFIED target cannot produce a success row: the function returns only
    // the scoped pointer update, which requires a row from the target's lane update.
    expect(promote).toMatch(
      /RETURN QUERY\s+WITH target AS MATERIALIZED \([\s\S]*promoted AS \(\s+UPDATE commerce_search\.slice_lanes l SET state = 'SERVING'\s+FROM target t WHERE l\.tenant_id = \$1 AND l\.slice_id = t\.slice_id AND l\.lane_id = t\.lane_id\s+RETURNING l\.slice_id, l\.lane_id\s+\)\s+UPDATE commerce_search\.discovery_slices s SET serving_lane_id = p\.lane_id, state = 'ACTIVE'\s+FROM promoted p WHERE s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2 AND s\.state <> 'RETIRED' AND s\.slice_id = p\.slice_id\s+RETURNING true;\s+END;/u,
    );
  });

  it('locks the scoped run before checking its lease for page and finish mutations', () => {
    const scopedLock =
      /PERFORM 1 FROM commerce_search\.slice_runs r\s+WHERE r\.tenant_id = \$1 AND EXISTS \([\s\S]*?s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2 AND s\.slice_id = l\.slice_id\s+\) AND l\.lane_id = r\.lane_id\s+\) AND r\.run_id = \$3\s+FOR UPDATE OF r;\s+IF NOT FOUND THEN RETURN; END IF;\s+RETURN QUERY/u;
    const page = sqlFor('recordRunPage');
    const finish = sqlFor('finishRun');
    expect(page).toMatch(scopedLock);
    expect(finish).toMatch(scopedLock);
    expect(page).toMatch(
      /RETURN QUERY\s+INSERT INTO commerce_search\.slice_run_pages[\s\S]*\) AND r\.run_id = \$3 AND r\.status = 'RUNNING' AND \$4 >= 0 AND \$7 >= 0\s+AND r\.lease_owner = \$8 AND r\.lease_expires_at > clock_timestamp\(\)\s+ON CONFLICT DO NOTHING\s+RETURNING true;/u,
    );
    expect(finish).toMatch(
      /RETURN QUERY\s+UPDATE commerce_search\.slice_runs r SET status = \$5[\s\S]*\) AND r\.run_id = \$3 AND r\.lease_owner = \$4\s+AND r\.lease_expires_at > clock_timestamp\(\) AND r\.status = 'RUNNING'\s+AND \$5 IN \('ACTIVATED', 'ABANDONED'\)\s+RETURNING true;/u,
    );
  });

  it('scopes child identifiers to their owning slice and never touches notices', () => {
    for (const operation of ['claimSliceRun', 'finishRun', 'promoteLane', 'recordRunPage', 'sealLane'] as const) {
      expect(sqlFor(operation)).toContain('s.tenant_id = $1 AND s.selling_legal_entity_id = $2');
    }
    expect(COMMERCE_SEARCH_ROUTINE_SQL).not.toMatch(/notice|disclosure_stale/iu);
    for (const { name } of Object.values(runRoutines)) {
      expect(COMMERCE_SEARCH_ROUTINE_SQL).toMatch(
        new RegExp(`REVOKE ALL ON FUNCTION commerce_search\\.${name}\\([^)]*\\) FROM PUBLIC;`, 'u'),
      );
    }
  });
});
