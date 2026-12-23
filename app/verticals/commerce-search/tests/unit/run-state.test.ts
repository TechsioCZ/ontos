import { contentPageChoice } from '../../src/projection/groups/page-choice.ts';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { ScopedRoutineInvocationError, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { runRoutines } from '../../src/projection/run/routines.sql.ts';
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

describe('projection run state', () => {
  it('binds the attach generation and nullable company and seal deadline inputs', () => {
    expect(runRoutines.attachGroupUnits.parameters.map(({ type }) => type)).toEqual([
      'uuid',
      'uuid',
      'text',
      'jsonb',
      'integer',
    ]);
    expect(runRoutines.upsertSlicePlan.parameters.at(-1)).toEqual({ nullable: true, source: 'input', type: 'uuid' });
    expect(runRoutines.sealLane.parameters.at(-1)).toEqual({ nullable: true, source: 'input', type: 'timestamptz' });
  });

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

  it.effect('binds lease claims to the seller and requesting runner', () =>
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

  it.effect('binds interleaved counter requests to the selected slice', () =>
    Effect.gen(function* verifySliceCounters() {
      const { scoped, statements } = recording();
      const state = makeRunState(scoped(legalEntityId));
      yield* Effect.all([sliceA, sliceB, sliceA].map((sliceId) => state.nextSliceVersion({ sliceId })));
      expect(statements.map(({ params }) => params)).toEqual(
        [sliceA, sliceB, sliceA].map((id) => [tenantId, legalEntityId, id]),
      );
    }),
  );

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
});
