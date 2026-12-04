import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { coreSearchStableDigest, CoreSearchProjectionUnitSchema } from '../../src/search/structured/contracts.ts';
import { coreSearchStructuredEnvironment } from '../../src/search/structured/persistence.ts';
import { Context, DateTime, Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CORE_SEARCH_MAX_COVERED_CHANGE_KEYS,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '../../src/search/catch-up/contracts.ts';
import { makePostgresCoreSearchCatchUpStore } from '../../src/search/catch-up/live.ts';
import { makePostgresCoreSearchProjectionStore, recordCoreSearchRetirement } from '../../src/search/persistence.ts';
import type { CoreSearchPersistenceDatabase } from '../../src/search/persistence.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import { applicationCompositionAuthority, searchProjectionInvalidations } from '../../src/db/schema.ts';
import type { searchIndexEntries } from '../../src/db/schema.ts';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
} from '../../src/search/projection.ts';

const unit = Schema.decodeUnknownSync(CoreSearchProjectionUnitSchema)({
  moduleId: 'catalog',
  projection: {
    projectionKey: 'commerce-discovery',
    sliceKey: 'storefront-cs-cz',
    writerModuleKey: 'commerce-search',
  },
  resourceType: 'product',
  tenantId: '49dae482-e3e8-48a5-bcdf-ed2ac66a47b6',
});
const receipt = {
  changeKey: 'catalog.product-updated:12',
  fingerprint: 'abcdef01'.repeat(8),
  revision: '12',
};
const stage = {
  digest: '0123abcd'.repeat(8),
  documentCount: 2,
  expectedActiveRevision: '3',
  expectedInvalidationRevision: '10',
  generationKey: '3b00bdb6-28fb-43e8-849c-61c735296319',
  nextPage: 1,
  patchReceipts: [receipt],
  rebuildVersion: '21',
};

const retirementRewrite = (patchReceipts: readonly (typeof receipt)[]) => {
  const writes: unknown[] = [];
  const set = ({ stagingJson }: { readonly stagingJson: unknown }) => ({
    where: () => Effect.sync(() => writes.push(stagingJson)),
  });
  const transaction: Parameters<typeof recordCoreSearchRetirement>[0] = Object.assign(Object.create(null), {
    update: () => ({ set }),
  });
  const row: Option.Option.Value<Parameters<typeof recordCoreSearchRetirement>[2]> = {
    activeGenerationKey: 'live',
    activeRevision: 3n,
    coverageVerified: true,
    coveredInvalidationRevision: 10n,
    fingerprint: stage.digest,
    invalidationRevision: 12n,
    latestProjectionVersion: 20n,
    projectionKey: unit.projection.projectionKey,
    rebuildVersion: 20n,
    sliceKey: unit.projection.sliceKey,
    sourceModuleKey: unit.moduleId,
    sourceResourceType: unit.resourceType,
    stagingJson: { ...stage, patchReceipts },
    tenantId: unit.tenantId,
    updatedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-04T00:00:00Z')),
    writerModuleKey: unit.projection.writerModuleKey,
  };
  return {
    row,
    run: recordCoreSearchRetirement(transaction, unit, Option.some(row), Option.some('retiring')),
    writes,
  };
};

const generationExecutor = (
  row: ReturnType<typeof retirementRewrite>['row'],
  writes: unknown[],
  compositionRevision: string,
) => {
  const responses = [
    [{ isolation: 'read committed' }],
    [],
    [{ legal_entity_id: '', tenant_id: unit.tenantId }],
    [],
    [],
  ];
  const execute = () => Effect.sync(() => responses.shift() ?? []);
  const set = ({ stagingJson }: { readonly stagingJson: unknown }) => ({
    where: () => Effect.sync(() => writes.push(stagingJson)),
  });
  const recording = {
    execute,
    insert: () => ({ values: () => ({ onConflictDoNothing: () => Effect.void }) }),
    query: {
      searchProjectionRebuilds: {
        findFirst: () => ({ execute: () => Effect.succeed({ ...row, stagingJson: writes[0] }) }),
      },
    },
    select: () => ({
      from: (table: typeof applicationCompositionAuthority) => ({
        where: () =>
          Effect.succeed(
            table === applicationCompositionAuthority
              ? [{ phase: 'active', revision: compositionRevision, subscriptionsJson: [], unexpired: true }]
              : [],
          ),
      }),
    }),
    update: () => ({ set }),
  };
  const executor: CoreSearchPersistenceDatabase['executor'] = Object.assign(Object.create(null), {
    $client: { transactionService: Context.Service<unknown>('test/CatchUpTransaction') },
    transaction: (
      body: (
        transaction: typeof recording,
      ) => Effect.Effect<unknown, InstanceType<typeof CoreSearchProjectionUnavailable>>,
    ) => body(recording),
  });
  return executor;
};

describe('catch-up stage receipts in live persistence', () => {
  it.effect('preserves the complete receipt and progress in a retirement marker rewrite', () =>
    Effect.gen(function* preserveReceipt() {
      const { run, writes } = retirementRewrite([receipt]);
      yield* run;
      expect(writes).toEqual([{ ...stage, retiringGenerationKey: 'retiring' }]);
    }),
  );

  it.effect('rejects malformed or oversized stored receipts before any write', () =>
    Effect.gen(function* rejectBadReceipts() {
      const malformed = retirementRewrite([{ ...receipt, fingerprint: 'not-a-digest' }]);
      const oversized = retirementRewrite(
        Array.from({ length: CORE_SEARCH_MAX_COVERED_CHANGE_KEYS + 1 }, () => receipt),
      );
      expect(yield* Effect.flip(malformed.run)).toBeInstanceOf(CoreSearchProjectionUnavailable);
      expect(yield* Effect.flip(oversized.run)).toBeInstanceOf(CoreSearchProjectionUnavailable);
      expect(malformed.writes).toEqual([]);
      expect(oversized.writes).toEqual([]);
    }),
  );
  it.effect('a fresh generation does not inherit receipts from the superseded stage', () =>
    Effect.gen(function* resetReceipts() {
      const { row, run, writes } = retirementRewrite([receipt]);
      yield* run;
      const compositionRevision = 'a'.repeat(64);
      const executor = generationExecutor(row, writes, compositionRevision);
      const worker = {
        producerModuleKey: unit.moduleId,
        topic: 'catalog.product-updated.v1',
        workerKey: 'commerce-search.project-products',
      };
      const store = makePostgresCoreSearchProjectionStore({ executor }, [
        {
          ...unit.projection,
          sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
          validateCoverage: () => Effect.void,
          workers: [worker],
        },
      ]);
      const generationKey = '3b00bdb6-28fb-43e8-849c-61c735296320';
      const progress = yield* store.rebuildGeneration(
        {
          ...unit,
          expectedActiveRevision: row.activeRevision.toString(),
          expectedInvalidationRevision: row.invalidationRevision.toString(),
          generationKey,
          kind: 'begin',
          rebuildVersion: '22',
        },
        attestOutboxWorkerHandlerContext({
          ...worker,
          attemptNumber: 1,
          claimId: 'claim-1',
          compositionRevision,
          consumerModuleKey: unit.projection.writerModuleKey,
          deliveryId: 'delivery-1',
          domainEventId: 'event-1',
          messageId: 'message-1',
          tenantId: unit.tenantId,
          tenantSequenceNo: 1n,
        }),
      );
      expect(progress).toMatchObject({ digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST, documentCount: 0, generationKey });
      expect(writes).toHaveLength(2);
      expect(writes[1]).toMatchObject({ generationKey, retiringGenerationKey: 'retiring' });
      expect(writes[1]).not.toHaveProperty('patchReceipts');
    }),
  );
});

const catchUpWorker = {
  producerModuleKey: unit.moduleId,
  topic: 'catalog.product-updated.v1',
  workerKey: 'commerce-search.project-products',
};
const catchUpContext = (workerKey = catchUpWorker.workerKey) =>
  attestOutboxWorkerHandlerContext({
    ...catchUpWorker,
    attemptNumber: 1,
    claimId: 'claim-1',
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: unit.projection.writerModuleKey,
    deliveryId: 'delivery-1',
    domainEventId: 'event-1',
    messageId: 'message-1',
    tenantId: unit.tenantId,
    tenantSequenceNo: 1n,
    workerKey,
  });
const catchUpCommands = {
  activation: Schema.decodeUnknownSync(CoreSearchCoveredActivationSchema)({
    ...unit,
    coverage: {},
    coveredChangeKeys: [receipt.changeKey],
    coveredInvalidationRevision: '12',
    expectedActiveRevision: '3',
    expectedDigest: stage.digest,
    expectedDocumentCount: 2,
    expectedInvalidationRevision: '10',
    generationKey: stage.generationKey,
    kind: 'activate',
  }),
  change: Schema.decodeUnknownSync(CoreSearchCoveredChangeSchema)({
    changeKey: receipt.changeKey,
    coverage: {},
    expectedActiveRevision: '3',
    expectedInvalidationRevision: '10',
    mutation: {
      kind: 'delete',
      projection: unit.projection,
      projectionVersion: '22',
      ref: {
        moduleId: unit.moduleId,
        resourceId: 'product-a',
        resourceType: unit.resourceType,
        tenantId: unit.tenantId,
      },
    },
  }),
  patch: Schema.decodeUnknownSync(CoreSearchStagingPatchSchema)({
    ...unit,
    changeKey: receipt.changeKey,
    deletes: [
      { moduleId: unit.moduleId, resourceId: 'product-a', resourceType: unit.resourceType, tenantId: unit.tenantId },
    ],
    documents: [],
    generationKey: stage.generationKey,
    kind: 'patch',
  }),
};

it.effect('rejects excess properties and foreign workers before opening any catch-up transaction', () =>
  Effect.gen(function* rejectBeforeTransaction() {
    const attempts: string[] = [];
    const executor: CoreSearchPersistenceDatabase['executor'] = Object.assign(Object.create(null), {
      $client: { transactionService: Context.Service<unknown>('test/CatchUpOwnedTransaction') },
      transaction: () => Effect.sync(() => attempts.push('transaction')),
    });
    const environment = yield* coreSearchStructuredEnvironment();
    const store = makePostgresCoreSearchCatchUpStore(
      { executor },
      {
        ...environment,
        registrations: [
          {
            ...unit.projection,
            sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
            validateCoverage: () => Effect.void,
            workers: [catchUpWorker],
          },
        ],
      },
    );
    const context = catchUpContext();
    const foreign = catchUpContext('another.worker');
    const excess = { unexpected: true };
    const { activation, change, patch } = catchUpCommands;
    yield* Effect.forEach(
      [
        store.activateCovered({ ...activation, ...excess }, context),
        store.applyCoveredChange({ ...change, ...excess }, context),
        store.patchStaging({ ...patch, ...excess }, context),
        store.activateCovered(activation, foreign),
        store.applyCoveredChange(change, foreign),
        store.patchStaging(patch, foreign),
      ],
      (
        command: Effect.Effect<
          unknown,
          CoreSearchProjectionInvalid | InstanceType<typeof CoreSearchProjectionUnavailable>
        >,
      ) =>
        Effect.flip(Effect.asVoid(command)).pipe(
          Effect.tap((failure) =>
            Effect.sync(() => expect(Schema.is(CoreSearchProjectionInvalid)(failure)).toBe(true)),
          ),
        ),
      { concurrency: 1, discard: true },
    );
    expect(attempts).toEqual([]);
  }),
);

const dialect = new PgDialect();
const stagePatchFingerprint = coreSearchStableDigest({
  deletes: catchUpCommands.patch.deletes,
  documents: catchUpCommands.patch.documents,
});
const activation = { ...catchUpCommands.activation, expectedInvalidationRevision: '11' };
const activationFingerprint = coreSearchStableDigest(activation);
const changeFingerprint = coreSearchStableDigest(catchUpCommands.change);
const physicalCount = { total: 2, version: 21n };
const initial = retirementRewrite([]).row;
const error = new CoreSearchProjectionUnavailable({
  code: 'core_search_projection_unavailable',
  reason: 'Injected SQL failure',
});
const denied = new CoreSearchProjectionInvalid({
  code: 'core_search_projection_invalid',
  reason: 'Owner denied coverage',
});
const operations = ['activation', 'change', 'patch'] as const;
type CatchUpOperation = (typeof operations)[number];
const ScenarioSchema = Schema.Literals([
  'caller-mutation',
  'failure',
  'ledger-absent',
  'ledger-at-fence',
  'owner-denial',
  'replay',
  'success',
  'tombstone',
]);
type ExecutorScenario = typeof ScenarioSchema.Type;
interface MockSelectFields {
  readonly total?: SQL;
  readonly version?: SQL;
}
const base = { ...initial, coveredInvalidationRevision: 10n };
const staged = {
  ...stage,
  expectedInvalidationRevision: '11',
  patchReceipts: [{ ...receipt, fingerprint: stagePatchFingerprint }],
};
const snapshots = {
  activation: {
    replay: {
      ...base,
      activeGenerationKey: stage.generationKey,
      activeRevision: 4n,
      coveredInvalidationRevision: 12n,
      stagingJson: {
        ...staged,
        coveredActivation: {
          activeRevision: '4',
          digest: staged.digest,
          documentCount: staged.documentCount,
          fingerprint: activationFingerprint,
          generationKey: stage.generationKey,
          nextPage: staged.nextPage,
        },
      },
    },
    row: { ...base, stagingJson: staged },
  },
  change: {
    replay: { ...base, activeRevision: 4n, coveredInvalidationRevision: 11n, invalidationRevision: 11n },
    row: { ...base, invalidationRevision: 10n },
  },
  patch: { replay: { ...base, stagingJson: staged }, row: { ...base, stagingJson: { ...staged, patchReceipts: [] } } },
};

const persistedResource = (operation: CatchUpOperation, scenario: ExecutorScenario) => {
  if (scenario === 'tombstone') {
    return { deleted: true, facetsJson: { schemaVersion: '1' }, projectionVersion: 22n };
  }
  return operation === 'patch' ? { searchIndexEntryId: '4' } : null;
};

const catchUpExecutor = (operation: CatchUpOperation, scenario: ExecutorScenario, mutateCaller: () => void) => {
  const attempts: string[] = [];
  const receiptParameters: string[] = [];
  const committed: string[] = [];
  const writes: string[] = [];
  const replay = scenario === 'replay';
  const { row } = snapshots[operation];
  const snapshot = replay ? snapshots[operation].replay : row;
  const attempt = (name: string) =>
    Effect.sync(() => {
      attempts.push(name);
    });
  const write = (name: string, last = false) =>
    attempt(name).pipe(
      Effect.andThen(
        last && scenario === 'failure'
          ? Effect.fail(error)
          : Effect.sync(() => {
              writes.push(name);
              return [{ ok: true }];
            }),
      ),
    );
  const read = <A>(name: string, value: A) => attempt(name).pipe(Effect.as(value));
  const execute = (statement: SQL) => {
    const { params, sql } = dialect.sqlToQuery(statement);
    if (sql.includes('set_config')) {
      return read('scope', [{ legal_entity_id: '', tenant_id: unit.tenantId }]);
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      return read('lock', []);
    }
    if (scenario === 'caller-mutation') {
      mutateCaller();
    }
    if (sql.includes('jsonb_set')) {
      receiptParameters.push(...params.map(String));
      return write('receipt');
    }
    if (sql.includes('jsonb_build_object')) {
      return write('progress', true);
    }
    if (sql.includes('search_structured_scopes')) {
      return read('profile', []);
    }
    return read('coverage', [{ changeKey: receipt.changeKey, revision: receipt.revision }]);
  };
  const selectRows = (
    table: typeof searchProjectionInvalidations | typeof searchIndexEntries,
    fields: MockSelectFields = {},
  ) => {
    if (table === searchProjectionInvalidations) {
      if (scenario === 'caller-mutation') {
        mutateCaller();
      }
      if (operation === 'change') {
        return read('ledger', replay ? [{ fingerprint: changeFingerprint }] : []);
      }
      if (operation === 'patch' && scenario !== 'ledger-absent') {
        return read('ledger', [{ revision: scenario === 'ledger-at-fence' ? 11n : 12n }]);
      }
      return read('ledger', []);
    }
    if ('total' in fields || 'version' in fields) {
      return read('count', [physicalCount]);
    }
    return read(
      'documents',
      operation === 'activation' ? [{ projectionVersion: 22n, sourceResourceId: 'carry-tombstone' }] : [],
    );
  };
  const recording = {
    delete: () => ({ where: () => write('remove') }),
    execute,
    insert: (table: typeof searchProjectionInvalidations | typeof searchIndexEntries) => ({
      values: () => {
        const statement = write(table === searchProjectionInvalidations ? 'invalidation' : 'mutation');
        return Object.assign(statement, { execute: () => statement });
      },
    }),
    query: {
      searchIndexEntries: {
        findFirst: () => ({
          execute: () => read('resource', persistedResource(operation, scenario)),
        }),
      },
      searchProjectionRebuilds: { findFirst: () => ({ execute: () => read('rebuild', snapshot) }) },
    },
    select: (fields?: MockSelectFields) => ({
      from: (table: typeof searchProjectionInvalidations | typeof searchIndexEntries) => ({
        where: () => selectRows(table, fields),
      }),
    }),
    update: () => ({ set: () => ({ where: () => write('pointer', true) }) }),
  };
  const executor: CoreSearchPersistenceDatabase['executor'] = Object.assign(Object.create(null), {
    $client: { transactionService: Context.Service<unknown>('test/CatchUpOwnedTransaction') },
    transaction: (
      body: (
        transaction: typeof recording,
      ) => Effect.Effect<unknown, CoreSearchProjectionInvalid | InstanceType<typeof CoreSearchProjectionUnavailable>>,
    ) =>
      attempt('transaction').pipe(
        Effect.andThen(body(recording)),
        Effect.tap(() =>
          Effect.sync(() => {
            committed.push(...writes);
          }),
        ),
      ),
  });
  return { attempts, committed, executor, receiptParameters };
};

const executeScenario = Effect.fn('CatchUpTest.executeScenario')(function* executeScenario(
  operation: CatchUpOperation,
  scenario: ExecutorScenario,
) {
  const coverage = { proof: 'original' };
  const mutateCaller = () => {
    coverage.proof = 'mutated';
  };
  const { attempts, committed, executor, receiptParameters } = catchUpExecutor(operation, scenario, mutateCaller);
  const environment = yield* coreSearchStructuredEnvironment();
  const { activateCovered, applyCoveredChange, patchStaging } = makePostgresCoreSearchCatchUpStore(
    { executor },
    {
      ...environment,
      registrations: [
        {
          ...unit.projection,
          sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
          validateCoverage: (command) =>
            scenario === 'owner-denial'
              ? Effect.fail(denied)
              : Effect.sync(() => {
                  if (scenario === 'caller-mutation') {
                    expect(coverage.proof).toBe('mutated');
                    expect(command.coverage).toEqual({ proof: 'original' });
                  }
                }),
          workers: [catchUpWorker],
        },
      ],
    },
  );
  const context = catchUpContext();
  const change =
    scenario === 'tombstone'
      ? yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
          ...catchUpCommands.change,
          mutation: {
            document: {
              archived: false,
              facets: [],
              metadata: [],
              projectionVersion: '22',
              ref: {
                moduleId: unit.moduleId,
                resourceId: 'product-a',
                resourceType: unit.resourceType,
                tenantId: unit.tenantId,
              },
              searchableText: [],
              sourceRevision: 'rev-22',
              title: 'Same version',
            },
            kind: 'upsert',
            projection: unit.projection,
          },
        }).pipe(Effect.orDie)
      : catchUpCommands.change;
  const commands = {
    activation: Effect.asVoid(
      activateCovered(scenario === 'caller-mutation' ? { ...activation, coverage } : activation, context),
    ),
    change: Effect.asVoid(
      applyCoveredChange(scenario === 'caller-mutation' ? { ...change, coverage } : change, context),
    ),
    patch: Effect.asVoid(patchStaging(catchUpCommands.patch, context)),
  };
  const result = yield* Effect.result(commands[operation]);
  expect(attempts.slice(0, 4)).toEqual(['transaction', 'scope', 'lock', 'rebuild']);
  expect(attempts.filter((name) => name === 'transaction')).toHaveLength(1);
  return { attempts, committed, receiptParameters, result };
});

const writesByOperation = {
  activation: ['mutation', 'pointer'],
  change: ['mutation', 'invalidation', 'pointer'],
  patch: ['remove', 'receipt', 'progress'],
};
const allWrites = new Set(Object.values(writesByOperation).flat());
it.effect('commits each successful catch-up command and attempts no replay writes', () =>
  Effect.forEach(
    operations,
    Effect.fn('CatchUpTest.successAndReplay')(function* successAndReplay(operation) {
      const success = yield* executeScenario(operation, 'success');
      expect(Result.isSuccess(success.result)).toBe(true);
      expect(success.committed).toEqual(writesByOperation[operation]);
      const replay = yield* executeScenario(operation, 'replay');
      expect(Result.isSuccess(replay.result)).toBe(true);
      expect(replay.attempts.filter((name) => allWrites.has(name))).toEqual([]);
      expect(replay.committed).toEqual([]);
    }),
    { concurrency: 1, discard: true },
  ),
);
it.effect('rolls back attempted writes and never attempts the pointer update after owner rejection', () =>
  Effect.gen(function* verifyRollback() {
    yield* Effect.forEach(
      operations,
      Effect.fn('CatchUpTest.checkRollback')(function* checkRollback(operation) {
        const failed = yield* executeScenario(operation, 'failure');
        expect(Result.isFailure(failed.result)).toBe(true);
        expect(failed.attempts.filter((name) => allWrites.has(name))).toEqual(writesByOperation[operation]);
        expect(failed.committed).toEqual([]);
      }),
      { concurrency: 1, discard: true },
    );
    const rejected = yield* executeScenario('activation', 'owner-denial');
    expect(rejected.result).toEqual(Result.fail(denied));
    expect(rejected.attempts).not.toContain('pointer');
    expect(rejected.committed).toEqual([]);
  }),
);

it.effect('admits only patches with ledger evidence above the stage begin fence', () =>
  Effect.gen(function* verifyLedgerEvidence() {
    const absent = yield* executeScenario('patch', 'ledger-absent');
    const atFence = yield* executeScenario('patch', 'ledger-at-fence');
    const success = yield* executeScenario('patch', 'success');
    expect(absent.result).toEqual(atFence.result);
    expect(Result.isFailure(absent.result)).toBe(true);
    expect(absent.attempts.filter((name) => allWrites.has(name))).toEqual([]);
    expect(atFence.attempts.filter((name) => allWrites.has(name))).toEqual([]);
    expect(absent.receiptParameters).toEqual([]);
    expect(atFence.receiptParameters).toEqual([]);
    expect(success.receiptParameters.join(' ')).toContain(receipt.revision);
  }),
);

it.effect('validates the private proof snapshot after an intervening caller mutation', () =>
  Effect.gen(function* verifyProofSnapshot() {
    expect(Result.isSuccess((yield* executeScenario('change', 'caller-mutation')).result)).toBe(true);
    expect(Result.isSuccess((yield* executeScenario('activation', 'caller-mutation')).result)).toBe(true);
  }),
);

it.effect('rejects an equal-version unstructured upsert over a tombstone without decoding its payload', () =>
  Effect.gen(function* verifyTombstoneConflict() {
    const { attempts, result } = yield* executeScenario('change', 'tombstone');
    expect(Result.isFailure(result) && Schema.is(CoreSearchProjectionInvalid)(result.failure)).toBe(true);
    expect(attempts.filter((name) => allWrites.has(name))).toEqual([]);
  }),
);
