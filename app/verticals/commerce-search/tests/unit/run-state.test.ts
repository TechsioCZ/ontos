import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { ScopedRoutineInvocationError, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CLAIM_SLICE_RUN_REPLACEMENT_SQL,
  COMMERCE_SEARCH_ROUTINE_SQL,
  RECOVER_SELLER_SQL,
  SEAL_LANE_TRANSITION_SQL,
  GROUP_POINTER_GENERATION_SQL,
  runRoutines,
} from '../../src/projection/run/routines.sql.ts';
import { contentPageChoice } from '../../src/projection/groups/page-choice.ts';
import { groupUnitState } from '../../src/projection/groups/units.ts';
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
const companyId = '00000000-0000-4000-8000-0000000000c0';
const sliceB = '00000000-0000-4000-8000-000000000005';
const laneId = '00000000-0000-4000-8000-000000000006';
const runId = '00000000-0000-4000-8000-000000000007';
const runnerId = 'projection-runner';
const duration = 300_000;
const binding = { 'a.123456789abc': '10000000-0000-4000-8000-000000000001' };
const boundJson = (value: Readonly<Record<string, string>> | readonly object[]) =>
  expect.objectContaining({ oid: 3802, value });
const groupUnits = [
  { group: 'CATEGORIES', languageTag: 'cs-CZ', profileFingerprint: 'category-profile', storefrontAppId: 'cz-shop' },
];

const recording = (rows: readonly object[] = []) => {
  const dialect = new PgDialect();
  const statements: ReturnType<PgDialect['sqlToQuery']>[] = [];
  const scoped = (seller: string) =>
    scopedRoutineInvokerFromTransaction(
      (statement) => {
        statements.push(dialect.sqlToQuery(statement));
        return Effect.succeed(rows);
      },
      { legalEntityId: seller, tenantId },
    );
  return { scoped, statements };
};

const recoveryStateFor = (rows: readonly object[]) => makeRunState(recording(rows).scoped(legalEntityId), { runnerId });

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
      const deadlineIso = '2026-12-01T00:00:02.000Z';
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
        coreActiveRevision: '0',
        coreInvalidationRevision: '9223372036854775807',
        coverageDigest: 'digest',
        coverageSetId: sliceB,
        expectedSealRevision: '1',
        laneId,
        policyEpoch: 'policy-41',
        releaseDeadline: DateTime.makeUnsafe(deadlineIso),
        runnerId,
        sliceBasisKey: 'basis',
        validFrom: '2026-12-01T00:00:00Z',
        validUntil: '2026-12-02T00:00:00Z',
      };
      const lease = { ...conflictingScope, leaseDurationMs: duration, runnerId };
      const slice = { ...conflictingScope, sliceId: sliceA };
      const lane = {
        ...conflictingScope,
        attributeRoleBindings: binding,
        expectedConfigurationGeneration: 7,
        expectedProfileFingerprint: 'profile',
        groupUnits: groupUnits.map((unit) => ({ ...unit, pageChoice: Option.none() })),
        laneId,
      };
      const plan = {
        ...slice,
        counterpartyId: companyId,
        languageTag: 'cs-CZ',
        marketId: 'Český-trh:Retail',
        plannedFrom: { basis: 'eligible', metricLayout: { metricBindings: {}, metrics: [] } },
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
      const rejectedCoreRevisions = yield* Effect.all(
        ['-1', '01', '9223372036854775808'].flatMap((invalid) => [
          state.sealLane({ ...seal, coreActiveRevision: invalid }),
          state.sealLane({ ...seal, coreInvalidationRevision: invalid }),
        ]),
      );
      expect(rejectedCoreRevisions).toEqual([[], [], [], [], [], []]);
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
          seal.coreActiveRevision,
          seal.coreInvalidationRevision,
          deadlineIso,
        ],
        [
          tenantId,
          legalEntityId,
          laneId,
          boundJson(binding),
          7,
          'profile',
          boundJson(groupUnits.map((unit) => ({ ...unit, channel: null, storefrontApplicationId: null }))),
        ],
        [
          tenantId,
          legalEntityId,
          sliceA,
          plan.storefrontAppId,
          plan.marketId,
          plan.languageTag,
          expect.objectContaining({ oid: 3802, value: plan.plannedFrom }),
          companyId,
        ],
        [tenantId, legalEntityId, sliceA],
        [tenantId, legalEntityId, sliceA, laneId, 'profile', boundJson(binding)],
        [tenantId, legalEntityId, laneId, runId, sliceB, '17', runnerId, duration],
        [tenantId, legalEntityId, runId, runnerId, 'ACTIVATED'],
      ]);
      yield* state.sealLane({ ...seal, expectedSealRevision: '0', releaseDeadline: null });
      const originalSealParams = statements[3]?.params ?? [];
      expect(statements.at(-1)?.params).toEqual([
        ...originalSealParams.slice(0, 13),
        '0',
        ...originalSealParams.slice(14, 17),
        null,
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
        /lease_expires_at = c\.instant \+ \$4 \* interval '1 millisecond',\s+heartbeat_at = c\.instant[\s\S]*AND \(runner\.lease_owner = \$3 OR \(runner\.lease_expires_at <= c\.instant AND \(\s+runner\.lease_expires_at <> '-infinity'::timestamptz OR runner\.lease_owner COLLATE "C" < \$3 COLLATE "C"\s+\)\)\)\s+RETURNING true/u,
      );
    }),
  );

  it.effect('binds recovery to verified scope and the construction-time runner', () =>
    Effect.gen(function* verifyRecoveryBindings() {
      const recoveryEpoch = '9007199254740993';
      const requestId = 'aaaaaaaa-0000-4000-8000-000000000001';
      const { scoped, statements } = recording([{ recovery_epoch: recoveryEpoch }]);
      const invoker = scoped(legalEntityId);
      const state = makeRunState(invoker, { runnerId });
      const request = { legalEntityId: otherSeller, requestId, runnerId: 'ignored', tenantId: sliceB };
      expect(yield* state.recoverSeller(request)).toBe(recoveryEpoch);
      yield* Effect.flip(makeRunState(invoker).recoverSeller(request));
      yield* Effect.flip(state.recoverSeller({ requestId: requestId.toUpperCase() }));
      yield* Effect.flip(state.recoverSeller({ requestId: runnerId }));
      expect(statements.map(({ params }) => params)).toEqual([[tenantId, legalEntityId, runnerId, requestId]]);
      expect(statements[0]?.sql).toContain('"commerce_search"."commerce_search_recover_seller"');
    }),
  );

  it.effect('never acknowledges recovery without exactly one positive canonical bigint receipt', () =>
    Effect.gen(function* verifyRecoveryReceipts() {
      const request = { requestId: runId };
      const row = { recovery_epoch: '9223372036854775807' };
      expect(yield* recoveryStateFor([row]).recoverSeller(request)).toBe(row.recovery_epoch);
      const invalid = [
        [],
        [row, row],
        ...['0', '-1', '+1', '01', '9223372036854775808', 1, null].map((epoch) => [{ recovery_epoch: epoch }]),
      ];
      yield* Effect.all(invalid.map((rows) => Effect.flip(recoveryStateFor(rows).recoverSeller(request))));
    }),
  );

  it.effect('propagates a failed scoped recovery invocation', () =>
    Effect.gen(function* verifyFailedRecovery() {
      const invoker = scopedRoutineInvokerFromTransaction(
        () =>
          Effect.fail(new EffectDrizzleQueryError({ cause: new Error('transaction failed'), params: [], query: '' })),
        { legalEntityId, tenantId },
      );
      const failure = yield* Effect.flip(makeRunState(invoker, { runnerId }).recoverSeller({ requestId: runId }));
      expect(Schema.is(ScopedRoutineInvocationError)(failure) && failure.code).toBe('scoped_routine_invocation_failed');
    }),
  );

  it('checks the live recovery lease before replay and again after locking the seller parents and children', () => {
    const recovery = sqlFor('recoverSeller');
    expect(recovery).toMatch(
      /FOR UPDATE OF runner;[\s\S]*runner\.lease_owner = \$3 AND runner\.lease_expires_at > clock_timestamp\(\)[\s\S]*RETURN QUERY\s+SELECT entry\.receipt->>'recoveryEpoch'[\s\S]*'RECOVER_FENCE_RECEIPT' AND entry\.receipt->>'requestId' = \$4::text;\s+IF FOUND THEN RETURN; END IF;[\s\S]*FOR UPDATE OF h;[\s\S]*ORDER BY s\.slice_id FOR UPDATE OF s;[\s\S]*FOR UPDATE OF l;[\s\S]*FOR UPDATE OF r;[\s\S]*WITH fenced AS \([\s\S]*runner\.lease_owner = \$3 AND runner\.lease_expires_at > clock_timestamp\(\)/u,
    );
    expect(recovery).toContain('requested = runner.requested || jsonb_build_array');
    // A BUILDING parent with a restored pointer must lose the pointer but keep its state.
    expect(recovery).toMatch(
      /SET serving_lane_id = NULL, state = CASE WHEN s\.state = 'ACTIVE' THEN 'PLANNED' ELSE s\.state END\s+FROM fenced WHERE s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2 AND s\.state <> 'RETIRED' AND s\.serving_lane_id IS NOT NULL\s*\)/u,
    );
    expect(recovery).toMatch(
      /UPDATE commerce_search\.slice_lanes l SET state = 'RETIRED'\s+FROM fenced WHERE l\.tenant_id = \$1 AND EXISTS \(\s+SELECT 1 FROM commerce_search\.discovery_slices s\s+WHERE s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2 AND s\.slice_id = l\.slice_id\s*\) AND \(\s+l\.state IN \('SERVING', 'VERIFIED'\) OR \(l\.state = 'REQUESTED' AND EXISTS \(\s+SELECT 1 FROM commerce_search\.slice_runs r\s+WHERE r\.tenant_id = l\.tenant_id AND r\.lane_id = l\.lane_id\s*\)\)\s*\)\s*\), abandoned AS/u,
    );
    expect(recovery).toMatch(
      /UPDATE commerce_search\.slice_runs r SET status = 'ABANDONED'[\s\S]*?FROM fenced WHERE r\.tenant_id = \$1 AND EXISTS \([\s\S]*?s\.selling_legal_entity_id = \$2 AND s\.slice_id = l\.slice_id[\s\S]*?l\.lane_id = r\.lane_id[\s\S]*?r\.status = 'RUNNING'/u,
    );
    expect(recovery).not.toMatch(/planned_from|version_counter|slice_run_pages|core_active_revision/u);
  });

  it('renders only the new recovery routine with its exact ABI and runtime grant', () => {
    const name = `commerce_search.${runRoutines.recoverSeller.name}`;
    const signature = `${name}(uuid, uuid, text, uuid)`;
    expect(RECOVER_SELLER_SQL).toBe(
      [
        `CREATE FUNCTION ${name}(${sqlFor('recoverSeller')?.split('--> statement-breakpoint')[0]?.trimEnd()}`,
        `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`,
        `GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`,
      ].join('\n--> statement-breakpoint\n'),
    );
    expect(RECOVER_SELLER_SQL).toContain(`${signature}\nRETURNS TABLE (recovery_epoch text)`);
  });

  it('starts the slice-run lease duration after waiting for the parent or conflicting run', () => {
    const claim = sqlFor('claimSliceRun');
    // A missing runner or parent short-circuits; a vanished RUNNING row falls through to the insert.
    expect(claim).toMatch(
      /WHERE runner\.tenant_id = \$1 AND runner\.selling_legal_entity_id = \$2\s+FOR UPDATE OF runner;\s+IF NOT FOUND THEN RETURN; END IF;\s+PERFORM 1 FROM commerce_search\.discovery_slices/u,
    );
    expect(claim).toContain('lease_expires_at, recovery_epoch)');
    expect(claim).toMatch(
      /FOR UPDATE OF s;\s+IF NOT FOUND THEN RETURN; END IF;\s+PERFORM 1 FROM commerce_search\.slice_runs r\s+WHERE r\.tenant_id = \$1 AND EXISTS \([\s\S]*?s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2[\s\S]*?AND l\.lane_id = r\.lane_id\s+\) AND r\.lane_id = \$3 AND r\.status = 'RUNNING'\s+FOR UPDATE OF r;\s+RETURN QUERY\s+INSERT INTO commerce_search\.slice_runs[^;]*?clock_timestamp\(\) \+ \$8 \* interval '1 millisecond', runner\.recovery_epoch\s+FROM commerce_search\.slice_lanes/u,
    );
    // PostgreSQL evaluates the conflict predicate and update after locking the conflicting row.
    expect(claim).toMatch(
      /DO UPDATE\s+SET lease_owner = EXCLUDED\.lease_owner, lease_expires_at = clock_timestamp\(\) \+ \$8 \* interval '1 millisecond'\s+WHERE r\.recovery_epoch = EXCLUDED\.recovery_epoch\s+AND \(r\.lease_owner = EXCLUDED\.lease_owner OR r\.lease_expires_at <= clock_timestamp\(\)\)\s+RETURNING r\.run_id/u,
    );
  });

  it('renders only the slice-run claim replacement without rewriting its ACL', () => {
    const { name } = runRoutines.claimSliceRun;
    const definition = sqlFor('claimSliceRun')?.split('--> statement-breakpoint')[0]?.trimEnd();
    expect(CLAIM_SLICE_RUN_REPLACEMENT_SQL).toBe(`CREATE OR REPLACE FUNCTION commerce_search.${name}(${definition}`);
    expect(CLAIM_SLICE_RUN_REPLACEMENT_SQL).toContain(
      `${name}(uuid, uuid, uuid, uuid, uuid, bigint, text, integer)\nRETURNS TABLE ("runId" uuid)`,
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

  it('locks the tenant configuration head after admission and before seller membership or publication', () => {
    for (const operation of ['upsertSlicePlan', 'retireSlice'] as const) {
      expect(sqlFor(operation)).toMatch(
        /END IF;\s+INSERT INTO commerce_search\.configuration_heads \(tenant_id, initial_defaults_version\) VALUES \(\$1, 'ontos-commerce-search-defaults-v2'\)\s+ON CONFLICT \(tenant_id\) DO NOTHING;\s+PERFORM 1 FROM commerce_search\.configuration_heads h WHERE h\.tenant_id = \$1 FOR UPDATE OF h;[\s\S]*RETURN QUERY/u,
      );
    }
  });

  it('guards scope and rejects SQL NULL before initializing the head, then fences seller promotion', () => {
    const promotion = sqlFor('promoteLane');
    expect(promotion).toMatch(
      /USING ERRCODE = '42501';\s+END IF;\s+IF \$4 IS NULL THEN RETURN; END IF;\s+IF jsonb_typeof\(\$7\) IS DISTINCT FROM 'array' THEN RETURN; END IF;\s+IF EXISTS \(\s+SELECT 1 FROM jsonb_array_elements\(\$7\) AS wanted\(w\)[^;]*w->>'channel' IN \('B2B', 'B2C'\)[^;]*IS NOT TRUE\s+\) THEN RETURN; END IF;\s+PERFORM 1 FROM commerce_search\.projection_runners runner\s+WHERE runner\.tenant_id = \$1 AND runner\.selling_legal_entity_id = \$2\s+FOR UPDATE OF runner;\s+IF NOT FOUND THEN RETURN; END IF;\s+INSERT INTO commerce_search\.configuration_heads/u,
    );
    expect(promotion).toMatch(
      /FOR UPDATE OF runner;\s+IF NOT FOUND THEN RETURN; END IF;\s+INSERT INTO commerce_search\.configuration_heads \(tenant_id, initial_defaults_version\) VALUES \(\$1, 'ontos-commerce-search-defaults-v2'\)\s+ON CONFLICT \(tenant_id\) DO NOTHING;\s+PERFORM 1 FROM commerce_search\.configuration_heads h WHERE h\.tenant_id = \$1 FOR UPDATE OF h;\s+IF NOT FOUND THEN RETURN; END IF;\s+IF NOT EXISTS \(\s+SELECT 1 FROM commerce_search\.configuration_heads h WHERE h\.tenant_id = \$1 AND h\.active_generation = \$5\s+\) THEN RETURN; END IF;\s+PERFORM 1 FROM commerce_search\.discovery_slices s[^;]*FOR UPDATE OF s;/u,
    );
    expect(promotion).toMatch(
      /FOR UPDATE OF s;\s+IF NOT FOUND THEN RETURN; END IF;\s+PERFORM 1 FROM commerce_search\.slice_lanes l[^;]*l\.lane_id IN \(\$3, s\.serving_lane_id\)\s+ORDER BY l\.lane_id FOR UPDATE OF l;\s+PERFORM 1 FROM commerce_search\.slice_runs r[^;]*FOR UPDATE OF r;\s+RETURN QUERY\s+WITH wanted AS \([^;]*\),\s+target AS MATERIALIZED/u,
    );
    expect(promotion).toContain('l.profile_fingerprint = $6');
    expect(promotion).toContain(
      'r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.recovery_epoch = runner.recovery_epoch',
    );
    expect(promotion).toContain("AND r.status IN ('RUNNING', 'ACTIVATED')");
  });

  it('recreates the runner attach with its configuration generation, its definer rights and its grants', () => {
    const name = `commerce_search.${runRoutines.attachGroupUnits.name}`;
    const signature = `${name}(uuid, uuid, text, jsonb, integer)`;
    expect(GROUP_POINTER_GENERATION_SQL).toBe(
      [
        `DROP FUNCTION ${name}(uuid, uuid, text, jsonb);`,
        `CREATE FUNCTION ${name}(${sqlFor('attachGroupUnits')?.split('--> statement-breakpoint')[0]?.trimEnd()}`,
        `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`,
        `GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`,
      ].join('\n--> statement-breakpoint\n'),
    );
    expect(GROUP_POINTER_GENERATION_SQL).toContain(
      'LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp',
    );
  });

  /*
   * Point 4 of the C12 review: the runner computes the wanted units from the configuration generation it read, then
   * points the slices in a later transaction. An activation that commits in between points the slices itself; the
   * runner's attach must then change nothing. It takes the configuration head after the runner row (the promotion's
   * lock order) and compares the generation it was given.
   */
  it('moves group pointers in attach only while the generation it computed them from is still active', () => {
    const attach = sqlFor('attachGroupUnits');
    expect(runRoutines.attachGroupUnits.parameters.map(({ type }) => type)).toEqual([
      'uuid',
      'uuid',
      'text',
      'jsonb',
      'integer',
    ]);
    expect(attach).toMatch(
      /FOR UPDATE OF runner;\s+IF NOT FOUND THEN RETURN; END IF;\s+IF NOT EXISTS \(\s+SELECT 1 FROM commerce_search\.projection_runners runner WHERE [^;]*runner\.lease_owner = \$3[^;]*\) THEN RETURN; END IF;\s+IF jsonb_typeof\(\$4\) IS DISTINCT FROM 'array' THEN RETURN; END IF;\s+IF EXISTS \(\s+SELECT 1 FROM jsonb_array_elements\(\$4\) AS wanted\(w\)[^;]*w->>'channel' IN \('B2B', 'B2C'\)[^;]*IS NOT TRUE\s+\) THEN RETURN; END IF;\s+INSERT INTO commerce_search\.configuration_heads/u,
    );
    expect(attach).toMatch(
      /INSERT INTO commerce_search\.configuration_heads \(tenant_id, initial_defaults_version\) VALUES \(\$1, 'ontos-commerce-search-defaults-v2'\)\s+ON CONFLICT \(tenant_id\) DO NOTHING;\s+PERFORM 1 FROM commerce_search\.configuration_heads h WHERE h\.tenant_id = \$1 FOR UPDATE OF h;\s+IF NOT FOUND THEN RETURN; END IF;\s+IF NOT EXISTS \(\s+SELECT 1 FROM commerce_search\.configuration_heads h WHERE h\.tenant_id = \$1 AND h\.active_generation = \$5\s+\) THEN RETURN; END IF;\s+RETURN QUERY/u,
    );
  });

  it.effect('passes the Content choice through lane promotion', () =>
    Effect.gen(function* promotionChoice() {
      const { scoped, statements } = recording();
      const unit = { group: 'CONTENT', languageTag: 'cs', profileFingerprint: 'profile', storefrontAppId: 'shop' };
      const pageChoice = contentPageChoice('B2C', sliceA);
      yield* makeRunState(scoped(legalEntityId)).promoteLane({
        attributeRoleBindings: binding,
        expectedConfigurationGeneration: 7,
        expectedProfileFingerprint: 'profile',
        groupUnits: [{ ...unit, pageChoice }],
        laneId,
      });
      expect(statements.at(-1)?.params.at(-1)).toEqual(
        boundJson([{ channel: 'B2C', ...unit, storefrontApplicationId: sliceA }]),
      );
    }),
  );

  it.effect('passes the generation the wanted units were computed under to attach', () =>
    Effect.gen(function* attachGeneration() {
      const { scoped, statements } = recording();
      yield* groupUnitState(scoped(legalEntityId), 'runner').attachUnits([], 7);
      expect(statements.at(-1)?.params.slice(2)).toEqual(['runner', boundJson([]), 7]);
    }),
  );

  /*
   * D26 design section 4: a lane promotes only while every group unit the active configuration names for its slice
   * serves, and the slice then points at exactly those. The runner's attach fills or clears a pointer and, under the
   * same generation, moves it to the serving unit of a changed wanted profile (point 5 of the C12 review): a release
   * can change a group profile or analyzer without a new Product lane or an activation. Its retirement keeps a unit a
   * pending configuration holds.
   */
  it('promotes a lane only with serving group units, which attach moves and retirement keeps while held', () => {
    const promote = sqlFor('promoteLane');
    expect(promote).toMatch(
      /AND NOT EXISTS \(\s+SELECT 1 FROM wanted w\s+WHERE w\.storefront = s\.storefront_app_id AND w\.language = s\.language_tag\s+AND \(w\.grp = 'CATEGORIES' OR \(w\.channel = s\.channel AND w\.registration = lower\(s\.planned_from->>'storefrontApplicationId'\)\)\) AND NOT EXISTS \([^;]*u\.profile_fingerprint = w\.fingerprint AND u\.state = 'SERVING'\s+\)\s+\)\s+\), retired AS/u,
    );
    expect(promote).toContain('category_unit_id = t.category, content_unit_id = t.content');
    expect(promote).toContain("w.grp = 'CATEGORIES'");
    expect(promote).toContain("w.grp = 'CONTENT'");
    const attach = sqlFor('attachGroupUnits');
    // The serving unit of the wanted profile wins; the current pointer stays only while that one is not serving yet.
    expect(attach).toMatch(
      /THEN coalesce\(\(\s+SELECT u\.unit_id FROM wanted w JOIN commerce_search\.discovery_group_units u[^;]*u\.profile_fingerprint = w\.fingerprint AND u\.state = 'SERVING'\s+WHERE w\.storefront = s\.storefront_app_id AND w\.language = s\.language_tag\s+AND \(w\.grp = 'CATEGORIES' OR \(w\.channel = s\.channel AND w\.registration = lower\(s\.planned_from->>'storefrontApplicationId'\)\)\) AND w\.grp = 'CATEGORIES'\s+\), \(\s+SELECT u\.unit_id FROM commerce_search\.discovery_group_units u\s+WHERE u\.tenant_id = s\.tenant_id AND u\.unit_id = s\.category_unit_id AND u\.state = 'SERVING'\s+AND u\.group_kind = 'CATEGORIES'[^;]*u\.channel = s\.channel AND u\.storefront_application_id::text = lower\(s\.planned_from->>'storefrontApplicationId'\)\)\)\s+\)\) END/u,
    );
    expect(sqlFor('retireGroupUnits')).toContain('AND (u.held_until IS NULL OR u.held_until <= clock_timestamp())');
    // A Content unit is the one of the slice's own page choice: its channel and the registration its basis names.
    expect(sqlFor('requestGroupUnit')).toContain("WHERE ($7 = 'CONTENT') = ($11 IS NOT NULL AND $12 IS NOT NULL)");
    expect(sqlFor('readSlices')).toContain(
      "CASE WHEN s.planned_from ? 'storefrontApplicationId' THEN s.planned_from->>'basisKey' END",
    );
  });

  it('releases only the stale VERIFIED key on a new request for the same slice, profile and bindings', () => {
    expect(sqlFor('requestLane')).toMatch(
      /UPDATE commerce_search\.slice_lanes l SET state = 'RETIRED'\s+FROM \(SELECT clock_timestamp\(\) AS checked_at\) cut\s+WHERE l\.tenant_id = \$1 AND l\.slice_id = \$3 AND l\.profile_fingerprint = \$5\s+AND l\.attribute_role_bindings = \$6 AND l\.state = 'VERIFIED' AND \(l\.valid_from <= cut\.checked_at AND cut\.checked_at < l\.valid_until\s+AND \(l\.release_deadline IS NULL OR cut\.checked_at < l\.release_deadline\)\) IS NOT TRUE;/u,
    );
  });

  it.effect('refuses enrollment when the bound metric is missing from the owner layout', () =>
    Effect.gen(function* invalidMetricLayout() {
      const { scoped, statements } = recording();
      const result = yield* Effect.flip(
        makeRunState(scoped(legalEntityId)).upsertSlicePlan({
          counterpartyId: null,
          languageTag: 'cs-CZ',
          marketId: 'Český-trh:Retail',
          plannedFrom: { basis: 'eligible', metricLayout: { metricBindings: { price: 'price' }, metrics: [] } },
          sliceId: sliceA,
          storefrontAppId: 'cz-shop',
        }),
      );
      expect(Schema.isSchemaError(result)).toBe(true);
      expect(statements).toEqual([]);
    }),
  );

  it('plans the Guest slice without a company and a company slice only on B2B for exactly one Counterparty', () => {
    expect(sqlFor('upsertSlicePlan')).toContain(
      `VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $8 IS NULL THEN 'B2C' ELSE 'B2B' END,
      CASE WHEN $8 IS NULL THEN 'GUEST' ELSE 'COUNTERPARTY' END, $8, 'PLANNED', $7)`,
    );
    expect(runRoutines.upsertSlicePlan.parameters.at(-1)).toEqual({ nullable: true, source: 'input', type: 'uuid' });
  });

  it('queues a lane rebuild that names its exact slice, so no other slice of the tuple is rebuilt', () => {
    expect(sqlFor('requestLaneRebuild')).toContain(
      `'request', t.request, 'requestId', t.request_id, 'sliceId', t.slice_id`,
    );
  });

  it('re-enrolls a retired slice without replacing its identity or advancing its version', () => {
    expect(sqlFor('upsertSlicePlan')).toMatch(
      /^uuid, uuid, uuid, text, text, text, jsonb, uuid\)[\s\S]*ON CONFLICT ON CONSTRAINT commerce_search_discovery_slices_natural_uk\s+DO UPDATE SET state = CASE WHEN s\.state = 'RETIRED' THEN 'PLANNED' ELSE s\.state END,\s+retired_at = NULL, planned_from = EXCLUDED\.planned_from, updated_at = statement_timestamp\(\)\s+WHERE s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2\s+RETURNING s\.slice_id/u,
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
        counterpartyId: null,
        languageTag: 'cs-CZ',
        marketId: 'Český-trh:Retail',
        plannedFrom: { basis: 'eligible', metricLayout: { metricBindings: {}, metrics: [] } },
        sliceId: sliceB,
        storefrontAppId: 'cz-shop',
      });
      yield* state.requestLane({ ...request, laneId: freshLane });
      yield* state.promoteLane({
        attributeRoleBindings: binding,
        expectedConfigurationGeneration: 7,
        expectedProfileFingerprint: 'profile',
        groupUnits: [],
        laneId,
      });
      yield* state.requestLane({ ...request, attributeRoleBindings: {} });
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
      expect(statements[4]?.params).toEqual([
        tenantId,
        legalEntityId,
        laneId,
        boundJson(binding),
        7,
        'profile',
        boundJson([]),
      ]);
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

  it('compares the full attribute role map as plain jsonb', () => {
    expect(sqlFor('requestLane')).toMatch(
      /^uuid, uuid, uuid, uuid, text, jsonb\)\s+RETURNS TABLE \(applied boolean\)/u,
    );
    expect(sqlFor('promoteLane')).toMatch(
      /^uuid, uuid, uuid, jsonb, integer, text, jsonb\)\s+RETURNS TABLE \(applied boolean\)/u,
    );
    expect(COMMERCE_SEARCH_ROUTINE_SQL).not.toContain('attribute_role_bindings::text');
  });

  it('fences sealing with the live runner lease and expected revision without promoting', () => {
    const seal = sqlFor('sealLane');
    expect(seal).toMatch(
      /^uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb, bigint, bigint, timestamptz\)\s+RETURNS TABLE \(applied boolean\)/u,
    );
    expect(runRoutines.sealLane.parameters.at(-1)).toEqual({ nullable: true, source: 'input', type: 'timestamptz' });
    expect(seal).toContain('valid_from = $10, valid_until = $11, analyzer_identity = $12');
    expect(seal).toContain('l.attribute_role_bindings = $15');
    expect(seal?.split('SET state')[1]?.split('WHERE ')[0]).not.toContain('attribute_role_bindings');
    expect(seal).toMatch(
      /WHERE runner\.tenant_id = \$1 AND runner\.selling_legal_entity_id = \$2 AND runner\.lease_owner = \$13\s+FOR UPDATE OF runner;[\s\S]*RETURN QUERY\s+UPDATE/u,
    );
    expect(seal).toContain("SET state = CASE WHEN l.state = 'SERVING' THEN l.state ELSE 'VERIFIED' END");
    expect(seal).toContain('policy_epoch = $8, classification_basis = $9');
    expect(seal).toContain("l.state IN ('REQUESTED', 'SERVING') AND $10 < $11");
    expect(seal).toMatch(
      /core_active_revision = \$16, core_invalidation_revision = \$17,\s+release_deadline = \$18, seal_revision = l\.seal_revision \+ 1\s+WHERE/u,
    );
    expect(seal).toContain('AND $16 IS NOT NULL AND $16 >= 0 AND $17 IS NOT NULL AND $17 >= 0');
    // A stale predecessor must leave every row unchanged, including the deadline.
    // Row locks (`FOR UPDATE OF`) are not writes.
    expect(seal?.match(/\b(?:UPDATE(?!\s+OF\b)|INSERT\s+INTO|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE)\b/giu)).toEqual([
      'UPDATE',
    ]);
    expect(seal).toMatch(
      /RETURN QUERY\s+UPDATE commerce_search\.slice_lanes l\b[^;]*AND \$14 >= 0 AND l\.seal_revision = \$14 AND EXISTS \([^;]*\)\s+RETURNING true;/u,
    );
    expect(seal).toContain('runner.lease_owner = $13 AND runner.lease_expires_at > clock_timestamp()');
    expect(seal).toContain(
      'r.tenant_id = l.tenant_id AND r.lane_id = l.lane_id AND r.recovery_epoch = runner.recovery_epoch',
    );
    expect(seal).toContain("r.status = 'RUNNING' AND r.lease_owner = $13 AND r.lease_expires_at > clock_timestamp()");
    expect(seal).toContain("OR (l.state = 'SERVING' AND r.status = 'ACTIVATED')");
    expect(seal).not.toContain('serving_lane_id');
    expect(seal).not.toContain("'ACTIVE'");
  });

  it('replaces the seal signature and restricts execution to the runtime role', () => {
    const name = `commerce_search.${runRoutines.sealLane.name}`;
    const oldTypes =
      'uuid, uuid, uuid, jsonb, uuid, text, text, text, text, timestamptz, timestamptz, text, text, bigint, jsonb';
    const signature = `${name}(${oldTypes}, bigint, bigint, timestamptz)`;
    expect(SEAL_LANE_TRANSITION_SQL).toBe(
      [
        `DROP FUNCTION ${name}(${oldTypes});`,
        `CREATE FUNCTION ${name}(${sqlFor('sealLane')?.split('--> statement-breakpoint')[0]?.trimEnd()}`,
        `REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`,
        `GRANT EXECUTE ON FUNCTION ${signature} TO ontos_runtime;`,
      ].join('\n--> statement-breakpoint\n'),
    );
  });

  it('admits only a current verified lane before retiring the serving lane and moving the pointer', () => {
    const promote = sqlFor('promoteLane');
    expect(promote).toMatch(
      /s\.state <> 'RETIRED' AND l\.lane_id = \$3 AND l\.state = 'VERIFIED' AND l\.attribute_role_bindings = \$4/u,
    );
    expect(promote).toContain('l.lane_id = t.serving_lane_id');
    expect(promote).not.toMatch(/core_(?:active|invalidation)_revision/u);
    expect(promote?.match(/clock_timestamp\(\)/gu)).toHaveLength(1);
    expect(promote).toMatch(
      /target AS MATERIALIZED \([^;]*CROSS JOIN \(SELECT clock_timestamp\(\) AS checked_at\) cut[^;]*AND l\.valid_from <= cut\.checked_at AND cut\.checked_at < l\.valid_until\s+AND \(l\.release_deadline IS NULL OR cut\.checked_at < l\.release_deadline\)[^;]*retired AS \(\s+UPDATE commerce_search\.slice_lanes l SET state = 'RETIRED'\s+FROM target t/u,
    );
    // An empty VERIFIED target cannot produce a success row: the function returns only
    // the scoped pointer update, which requires a row from the target's lane update.
    expect(promote).toMatch(
      /RETURN QUERY\s+WITH wanted AS \([\s\S]*target AS MATERIALIZED \([\s\S]*promoted AS \(\s+UPDATE commerce_search\.slice_lanes l SET state = 'SERVING'\s+FROM target t WHERE l\.tenant_id = \$1 AND l\.slice_id = t\.slice_id AND l\.lane_id = t\.lane_id\s+RETURNING l\.slice_id, l\.lane_id\s+\)\s+UPDATE commerce_search\.discovery_slices s\s+SET serving_lane_id = p\.lane_id, state = 'ACTIVE', category_unit_id = t\.category, content_unit_id = t\.content\s+FROM promoted p JOIN target t ON t\.slice_id = p\.slice_id\s+WHERE s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2 AND s\.state <> 'RETIRED' AND s\.slice_id = p\.slice_id\s+RETURNING true;\s+END;/u,
    );
  });

  it('locks the scoped run before checking its lease for page and finish mutations', () => {
    const scopedLock =
      /PERFORM 1 FROM commerce_search\.slice_runs r\s+WHERE r\.tenant_id = \$1 AND EXISTS \([\s\S]*?s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2 AND s\.slice_id = l\.slice_id\s+\) AND l\.lane_id = r\.lane_id\s+\) AND r\.run_id = \$3\s+FOR UPDATE OF r;\s+IF NOT FOUND THEN RETURN; END IF;\s+RETURN QUERY/u;
    const page = sqlFor('recordRunPage');
    const finish = sqlFor('finishRun');
    expect(page).toMatch(scopedLock);
    expect(finish).toMatch(scopedLock);
    // A run of a retired lane or slice records no page and no activation (#1703); abandoning stays its owner's to record.
    const liveRunLane =
      /EXISTS \(\s+SELECT 1 FROM commerce_search\.slice_lanes l\s+JOIN commerce_search\.discovery_slices s ON s\.tenant_id = l\.tenant_id AND s\.slice_id = l\.slice_id\s+WHERE l\.tenant_id = r\.tenant_id AND l\.lane_id = r\.lane_id AND l\.state <> 'RETIRED' AND s\.tenant_id = \$1 AND s\.selling_legal_entity_id = \$2 AND s\.state <> 'RETIRED'\s+\)/u
        .source;
    expect(page).toMatch(
      new RegExp(
        String.raw`RETURN QUERY\s+WITH staged AS \(\s+INSERT INTO commerce_search\.slice_run_pages[\s\S]*\) AND r\.run_id = \$3 AND r\.status = 'RUNNING' AND \$4 >= 0 AND \$7 >= 0\s+AND r\.lease_owner = \$8 AND r\.lease_expires_at > clock_timestamp\(\) AND ${liveRunLane}\s+ON CONFLICT DO NOTHING\s+RETURNING run_id\s+\), progressed AS \(\s+UPDATE commerce_search\.slice_runs r SET stall_attempts = NULL, stall_code = NULL, stall_owner = NULL, stalled_at = NULL\s+FROM staged WHERE r\.tenant_id = \$1 AND r\.run_id = staged\.run_id AND r\.stall_attempts IS NOT NULL\s+\)\s+SELECT true FROM staged;`,
        'u',
      ),
    );
    expect(finish).toMatch(
      new RegExp(
        String.raw`RETURN QUERY\s+UPDATE commerce_search\.slice_runs r SET status = \$5[\s\S]*\) AND r\.run_id = \$3 AND r\.lease_owner = \$4\s+AND r\.lease_expires_at > clock_timestamp\(\) AND r\.status = 'RUNNING'\s+AND \(\$5 = 'ABANDONED' OR \(\$5 = 'ACTIVATED' AND ${liveRunLane}\)\)\s+RETURNING true;`,
        'u',
      ),
    );
  });

  it('scopes child identifiers to their owning slice and counts notices only at notice intake', () => {
    for (const operation of ['claimSliceRun', 'finishRun', 'promoteLane', 'recordRunPage', 'sealLane'] as const) {
      expect(sqlFor(operation)).toContain('s.tenant_id = $1 AND s.selling_legal_entity_id = $2');
    }
    expect(COMMERCE_SEARCH_ROUTINE_SQL).not.toMatch(/commerce_search\.\w*notice|disclosure_stale/iu);
    const generationWriters = Object.entries(runRoutines).flatMap(([operation, { source }]) =>
      /(?<!\.)notice_generation = /u.test(source) ? [operation] : [],
    );
    expect(generationWriters).toEqual(['noteRunnerWake']);
    for (const { name } of Object.values(runRoutines)) {
      expect(COMMERCE_SEARCH_ROUTINE_SQL).toMatch(
        new RegExp(`REVOKE ALL ON FUNCTION commerce_search\\.${name}\\([^)]*\\) FROM PUBLIC;`, 'u'),
      );
    }
  });
});
