import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchProjectionUnitSchema,
  CoreSearchStructuredProfileSchema,
} from '../../src/search/structured/contracts.ts';
import type { CoreSearchStructuredProfile } from '../../src/search/structured/contracts.ts';
import { coreSearchStructuredEnvironment } from '../../src/search/structured/persistence.ts';
import type { MorphologyLexicon } from '../../src/search/structured/model.ts';
import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import { Context, DateTime, Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CORE_SEARCH_MAX_COVERED_CHANGE_KEYS,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '../../src/search/catch-up/contracts.ts';
import type { CoreSearchCoveredChange, CoreSearchStagingPatch } from '../../src/search/catch-up/contracts.ts';
import { makePostgresCoreSearchCatchUpStore } from '../../src/search/catch-up/live.ts';
import { makePostgresCoreSearchProjectionStore, recordCoreSearchRetirement } from '../../src/search/persistence.ts';
import type { CoreSearchPersistenceDatabase } from '../../src/search/persistence.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import {
  applicationCompositionAuthority,
  searchIndexEntries,
  searchProjectionInvalidations,
} from '../../src/db/schema.ts';
import type { searchProjectionRebuilds } from '../../src/db/schema.ts';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
} from '../../src/search/projection.ts';
import type { CoreSearchProjectionRegistration } from '../../src/search/projection.ts';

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
    const dated = DateTime.toDateUtc(DateTime.makeUnsafe(1));
    const negativeZero = { n: -0 };
    yield* Effect.forEach(
      [
        store.activateCovered({ ...activation, ...excess }, context),
        store.applyCoveredChange({ ...change, ...excess }, context),
        store.patchStaging({ ...patch, ...excess }, context),
        store.activateCovered(activation, foreign),
        store.applyCoveredChange(change, foreign),
        store.patchStaging(patch, foreign),
        store.activateCovered({ ...activation, coverage: dated }, context),
        store.activateCovered({ ...activation, coverage: negativeZero }, context),
        store.applyCoveredChange({ ...change, coverage: dated }, context),
        store.applyCoveredChange({ ...change, coverage: negativeZero }, context),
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
type CatchUpFailure = CoreSearchProjectionInvalid | InstanceType<typeof CoreSearchProjectionUnavailable>;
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
/** A rebuild row as the store reads it. */
type RebuildRow = typeof initial;
/** An index row the store inserted. */
type IndexInsert = typeof searchIndexEntries.$inferInsert;
/** An index row as the store reads it; a recorded row carries only the columns a scenario needs. */
type IndexRow = IndexInsert | Partial<typeof searchIndexEntries.$inferSelect>;
/** A row the store inserted into either table. */
type InsertedRow = IndexInsert | typeof searchProjectionInvalidations.$inferInsert;
/** The columns a pointer update set. */
type PointerUpdate = Partial<typeof searchProjectionRebuilds.$inferInsert>;
/** What a scenario changes in the store, the commands and the recorded database. */
interface ScenarioOptions {
  /** Run the command inside an ambient SQL transaction of the executor. */
  readonly ambient?: boolean;
  readonly change?: CoreSearchCoveredChange;
  /** Index rows of the active generation above the rebuild floor (activation). */
  readonly documents?: readonly IndexRow[];
  /** The lexicon the deployment resolves; none when absent. */
  readonly lexicon?: MorphologyLexicon;
  readonly patch?: CoreSearchStagingPatch;
  /** A structured registration with this profile, whose scope rows are pinned to it. */
  readonly profile?: CoreSearchStructuredProfile;
  /** The rebuild row every read returns, instead of the scenario row. */
  readonly rebuild?: RebuildRow;
  /** The index row every resource lookup returns, instead of the scenario row. */
  readonly resource?: IndexRow | null;
}
const base = { ...initial, coveredInvalidationRevision: 10n };
const staged = {
  ...stage,
  expectedInvalidationRevision: '11',
  patchReceipts: [{ ...receipt, fingerprint: stagePatchFingerprint }],
};
const fullReceipt = {
  activeRevision: '4',
  digest: staged.digest,
  documentCount: staged.documentCount,
  fingerprint: activationFingerprint,
  generationKey: stage.generationKey,
  nextPage: staged.nextPage,
};
const promoted = {
  ...base,
  activeGenerationKey: stage.generationKey,
  activeRevision: 4n,
  coveredInvalidationRevision: 12n,
};
const snapshots = {
  activation: {
    replay: { ...promoted, stagingJson: { ...staged, coveredActivation: fullReceipt } },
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

/** The transaction service of every catch-up executor: one tag for the store and the tests. */
class OwnedTransaction extends Context.Service<OwnedTransaction, { readonly ambient: true }>()(
  '@app/core-runtime/tests/unit/search-catch-up-live.test/OwnedTransaction',
) {}

/** The store learns no entry id of an inserted row. */
const returningNothing = (statement: Effect.Effect<readonly { readonly ok: boolean }[], CatchUpFailure>) => ({
  execute: () => statement.pipe(Effect.as([])),
});

const catchUpExecutor = (
  operation: CatchUpOperation,
  scenario: ExecutorScenario,
  mutateCaller: () => void,
  options: ScenarioOptions,
) => {
  const attempts: string[] = [];
  const receiptParameters: string[] = [];
  const progressParameters: string[] = [];
  const committed: string[] = [];
  const writes: string[] = [];
  const inserted: IndexInsert[] = [];
  const updates: PointerUpdate[] = [];
  const replay = scenario === 'replay';
  const { row } = snapshots[operation];
  const snapshot = options.rebuild ?? (replay ? snapshots[operation].replay : row);
  const resource = options.resource === undefined ? persistedResource(operation, scenario) : options.resource;
  const scopes =
    options.profile === undefined
      ? []
      : [{ profile_fingerprint: coreSearchStructuredProfileFingerprint(options.profile), scope_id: '7' }];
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
      progressParameters.push(...params.map(String));
      return write('progress', true);
    }
    if (sql.includes('search_structured_entries')) {
      return sql.startsWith('delete') ? write('remove') : read('entries', [{ entries: physicalCount.total }]);
    }
    if (sql.includes('search_structured_scopes')) {
      return read('profile', scopes);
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
      options.documents ??
        (operation === 'activation' ? [{ projectionVersion: 22n, sourceResourceId: 'carry-tombstone' }] : []),
    );
  };
  const recording = {
    delete: () => ({ where: () => write('remove') }),
    execute,
    insert: (table: typeof searchProjectionInvalidations | typeof searchIndexEntries) => ({
      values: (values: InsertedRow) => {
        if (table === searchIndexEntries && 'sourceResourceId' in values) {
          inserted.push(values);
        }
        const statement = write(table === searchProjectionInvalidations ? 'invalidation' : 'mutation');
        return Object.assign(statement, { execute: () => statement, returning: () => returningNothing(statement) });
      },
    }),
    query: {
      searchIndexEntries: {
        findFirst: () => ({
          execute: () => read('resource', resource),
        }),
      },
      searchProjectionRebuilds: { findFirst: () => ({ execute: () => read('rebuild', snapshot) }) },
    },
    select: (fields?: MockSelectFields) => ({
      from: (table: typeof searchProjectionInvalidations | typeof searchIndexEntries) => ({
        where: () => selectRows(table, fields),
      }),
    }),
    update: () => ({
      set: (values: PointerUpdate) => {
        updates.push(values);
        return { where: () => write('pointer', true) };
      },
    }),
  };
  const executor: CoreSearchPersistenceDatabase['executor'] = Object.assign(Object.create(null), {
    $client: { transactionService: OwnedTransaction },
    transaction: (body: (transaction: typeof recording) => Effect.Effect<unknown, CatchUpFailure>) =>
      attempt('transaction').pipe(
        Effect.andThen(body(recording)),
        Effect.tap(() =>
          Effect.sync(() => {
            committed.push(...writes);
          }),
        ),
      ),
  });
  return { attempts, committed, executor, inserted, progressParameters, receiptParameters, updates };
};

const lexicalScope = Schema.decodeUnknownSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'storefront-cs-cz',
  tenantId: unit.tenantId,
});
const slicePin = coreSearchStableJson(lexicalScope);

/** Runs one command against a recording executor, without asserting anything about the run. */
const runScenario = Effect.fn('CatchUpTest.runScenario')(function* runScenario(
  operation: CatchUpOperation,
  scenario: ExecutorScenario,
  options: ScenarioOptions = {},
) {
  const coverage = { proof: 'original' };
  const mutateCaller = () => {
    coverage.proof = 'mutated';
  };
  const recorded = catchUpExecutor(operation, scenario, mutateCaller, options);
  const { profile } = options;
  const registration: CoreSearchProjectionRegistration = {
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
  };
  const { activateCovered, applyCoveredChange, patchStaging } = makePostgresCoreSearchCatchUpStore(
    { executor: recorded.executor },
    {
      lexicon: () => options.lexicon,
      registrations: [
        profile === undefined
          ? registration
          : { ...registration, structured: { lexicalScope: () => lexicalScope, profile: () => profile } },
      ],
    },
  );
  const context = catchUpContext();
  const tombstoneChange =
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
  const change = options.change ?? tombstoneChange;
  const commandOf = (): Effect.Effect<unknown, CatchUpFailure> => {
    if (operation === 'activation') {
      return activateCovered(scenario === 'caller-mutation' ? { ...activation, coverage } : activation, context);
    }
    if (operation === 'change') {
      return applyCoveredChange(scenario === 'caller-mutation' ? { ...change, coverage } : change, context);
    }
    return patchStaging(options.patch ?? catchUpCommands.patch, context);
  };
  const command = commandOf();
  const result = yield* Effect.result(
    options.ambient === true ? Effect.provideService(command, OwnedTransaction, { ambient: true }) : command,
  );
  return { ...recorded, result };
});

const executeScenario = Effect.fn('CatchUpTest.executeScenario')(function* executeScenario(
  operation: CatchUpOperation,
  scenario: ExecutorScenario,
  options: ScenarioOptions = {},
) {
  const run = yield* runScenario(operation, scenario, options);
  expect(run.attempts.slice(0, 4)).toEqual(['transaction', 'scope', 'lock', 'rebuild']);
  expect(run.attempts.filter((name) => name === 'transaction')).toHaveLength(1);
  return run;
});

const writesByOperation = {
  activation: ['mutation', 'pointer'],
  change: ['mutation', 'invalidation', 'pointer'],
  patch: ['remove', 'receipt', 'progress'],
};
const allWrites = new Set(Object.values(writesByOperation).flat());
const attemptedWrites = ({ attempts }: { readonly attempts: readonly string[] }) =>
  attempts.filter((name) => allWrites.has(name));
const failureOf = (result: Result.Result<unknown, CatchUpFailure>) =>
  Result.isFailure(result) ? result.failure : undefined;
it.effect('commits each successful catch-up command and attempts no replay writes', () =>
  Effect.forEach(
    operations,
    Effect.fn('CatchUpTest.successAndReplay')(function* successAndReplay(operation) {
      const success = yield* executeScenario(operation, 'success');
      expect(Result.isSuccess(success.result)).toBe(true);
      expect(success.committed).toEqual(writesByOperation[operation]);
      const replay = yield* executeScenario(operation, 'replay');
      expect(Result.isSuccess(replay.result)).toBe(true);
      expect(attemptedWrites(replay)).toEqual([]);
      expect(replay.committed).toEqual([]);
    }),
    { concurrency: 1, discard: true },
  ),
);
it.effect('opens no catch-up transaction inside an ambient SQL transaction', () =>
  Effect.forEach(
    operations,
    Effect.fn('CatchUpTest.ambientTransaction')(function* ambientTransaction(operation) {
      const ambient = yield* runScenario(operation, 'success', { ambient: true });
      expect(failureOf(ambient.result)).toBeInstanceOf(CoreSearchProjectionUnavailable);
      expect(ambient.attempts).toEqual([]);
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
        expect(attemptedWrites(failed)).toEqual(writesByOperation[operation]);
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
    expect(attemptedWrites(absent)).toEqual([]);
    expect(attemptedWrites(atFence)).toEqual([]);
    expect(absent.receiptParameters).toEqual([]);
    expect(atFence.receiptParameters).toEqual([]);
    expect(success.receiptParameters.join(' ')).toContain(receipt.revision);
  }),
);

it.effect('counts the staged manifest from the rows a patch replaces, without reading a count', () =>
  Effect.gen(function* verifyManifestCount() {
    const removal = yield* executeScenario('patch', 'success');
    expect(removal.attempts).not.toContain('count');
    expect(removal.progressParameters[1]).toBe(String(staged.documentCount - 1));
    const insert = yield* Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
      ...catchUpCommands.patch,
      deletes: [],
      documents: [
        {
          archived: false,
          facets: [],
          metadata: [],
          projectionVersion: '22',
          ref: {
            moduleId: unit.moduleId,
            resourceId: 'product-b',
            resourceType: unit.resourceType,
            tenantId: unit.tenantId,
          },
          searchableText: [],
          sourceRevision: 'rev-22',
          title: 'Added product',
        },
      ],
    });
    const addition = yield* executeScenario('patch', 'success', { patch: insert, resource: null });
    expect(addition.committed).toEqual(['mutation', 'receipt', 'progress']);
    expect(addition.attempts).not.toContain('count');
    expect(addition.progressParameters[1]).toBe(String(staged.documentCount + 1));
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
    const run = yield* executeScenario('change', 'tombstone');
    expect(failureOf(run.result)).toBeInstanceOf(CoreSearchProjectionInvalid);
    expect(attemptedWrites(run)).toEqual([]);
  }),
);

const replayOf = (stagingJson: RebuildRow['stagingJson']) =>
  executeScenario('activation', 'replay', { rebuild: { ...promoted, stagingJson } });

describe('covered activation receipts', () => {
  it.effect('replays a receipt of exactly the active revision and fingerprint from the promoted stage', () =>
    Effect.gen(function* replayRuledReceipt() {
      const run = yield* replayOf({
        ...staged,
        coveredActivation: { activeRevision: fullReceipt.activeRevision, fingerprint: activationFingerprint },
      });
      expect(run.result).toEqual(
        Result.succeed({
          activeRevision: '4',
          digest: staged.digest,
          documentCount: staged.documentCount,
          generationKey: stage.generationKey,
          nextPage: staged.nextPage,
          status: 'active',
        }),
      );
      expect(attemptedWrites(run)).toEqual([]);
    }),
  );
  it.effect('replays the stored progress after a later begin replaced the stage', () =>
    Effect.gen(function* replayAcrossBegin() {
      const run = yield* replayOf({
        ...staged,
        coveredActivation: fullReceipt,
        digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST,
        documentCount: 0,
        generationKey: '3b00bdb6-28fb-43e8-849c-61c735296321',
        nextPage: 0,
        patchReceipts: [],
      });
      expect(run.result).toEqual(
        Result.succeed({
          activeRevision: fullReceipt.activeRevision,
          digest: fullReceipt.digest,
          documentCount: fullReceipt.documentCount,
          generationKey: fullReceipt.generationKey,
          nextPage: fullReceipt.nextPage,
          status: 'active',
        }),
      );
      expect(attemptedWrites(run)).toEqual([]);
    }),
  );
  it.effect('treats a receipt with only part of its progress as unavailable', () =>
    Effect.gen(function* rejectPartialReceipt() {
      const { digest: _digest, ...partial } = fullReceipt;
      const run = yield* replayOf({ ...staged, coveredActivation: partial });
      expect(failureOf(run.result)).toBeInstanceOf(CoreSearchProjectionUnavailable);
      expect(attemptedWrites(run)).toEqual([]);
      expect(run.committed).toEqual([]);
    }),
  );
});

const identityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const lexicon: MorphologyLexicon = {
  identity: Schema.decodeUnknownSync(MorphologyIdentitySchema)(identityInput),
  lookup: () => [],
};
const profileOf = (weightClass: 'A' | 'B', morphology = false) =>
  Schema.decodeUnknownSync(CoreSearchStructuredProfileSchema)({
    analyzer: morphology ? { identity: identityInput, kind: 'morphology' } : { kind: 'none' },
    exactTitle: true,
    formatVersion: 1,
    language: 'cs',
    metrics: ['price'],
    roles: [{ key: 'title', typo: false, weightClass }],
  });
/** Two compatible profiles of one slice whose fingerprints differ, and one with a morphology analyzer. */
const profileP = profileOf('A');
const profileQ = profileOf('B');
const morphology = profileOf('A', true);
const priced = (amount: string) =>
  Schema.decodeUnknownSync(CoreSearchCoveredChangeSchema)({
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
        structured: {
          codes: [],
          facets: [],
          fields: [{ role: 'title', text: 'Priced product' }],
          members: [],
          metrics: [{ key: 'price', value: { kind: 'known', value: amount } }],
        },
        title: 'Priced product',
      },
      kind: 'upsert',
      projection: unit.projection,
    },
  });
/** The live generation is active and the stage carries its slice pin. */
const activeStructured = {
  ...snapshots.change.row,
  stagingJson: { ...stage, activeLexicalScope: slicePin, patchReceipts: [] },
};
const decodeStructuredFingerprint = Schema.decodeUnknownSync(
  Schema.Struct({ facetsJson: Schema.Struct({ structuredFingerprint: Schema.String }) }),
);
const fingerprintOf = (row: IndexRow) => decodeStructuredFingerprint(row).facetsJson.structuredFingerprint;
/** The index row a covered upsert of `change` inserts under `profile`, as the store wrote it. */
const insertedRow = Effect.fn('CatchUpTest.insertedRow')(function* insertedRow(
  profile: CoreSearchStructuredProfile,
  change: CoreSearchCoveredChange,
  entryId: string,
) {
  const run = yield* executeScenario('change', 'success', {
    change,
    lexicon,
    profile,
    rebuild: activeStructured,
    resource: null,
  });
  // No entry id comes back from the recorded insert, so the structured write stops there.
  expect(failureOf(run.result)).toBeInstanceOf(CoreSearchProjectionUnavailable);
  const [row] = run.inserted;
  if (row === undefined) {
    return expect.unreachable('the covered upsert inserts its index row');
  }
  return { ...row, searchIndexEntryId: entryId };
});
const promoteWith = (active: IndexRow, resource: IndexRow) =>
  executeScenario('activation', 'success', {
    documents: [active],
    profile: profileQ,
    rebuild: { ...base, stagingJson: { ...staged, lexicalScope: slicePin } },
    resource,
  });

describe('structured catch-up compares content, not the profile', () => {
  it.effect('writes the same structured fingerprint for the same content under different profiles', () =>
    Effect.gen(function* compareFingerprints() {
      expect(coreSearchStructuredProfileFingerprint(profileP)).not.toBe(
        coreSearchStructuredProfileFingerprint(profileQ),
      );
      const underP = yield* insertedRow(profileP, priced('100'), 'active-entry');
      const underQ = yield* insertedRow(profileQ, priced('100'), 'staged-entry');
      const changed = yield* insertedRow(profileQ, priced('200'), 'staged-entry');
      expect(fingerprintOf(underP)).toBe(fingerprintOf(underQ));
      expect(fingerprintOf(changed)).not.toBe(fingerprintOf(underQ));
      const accepted = yield* promoteWith(underP, underQ);
      expect(Result.isSuccess(accepted.result)).toBe(true);
      expect(accepted.committed).toEqual(['pointer']);
      const refused = yield* promoteWith(underP, changed);
      expect(failureOf(refused.result)).toMatchObject({
        reason: 'Core Search covered promotion would change content at a persisted resource version',
      });
      expect(attemptedWrites(refused)).toEqual([]);
    }),
  );

  it.effect('commits an unchanged covered upsert without resolving a lexicon', () =>
    Effect.gen(function* unchangedWithoutLexicon() {
      const current = yield* insertedRow(morphology, priced('100'), 'current-entry');
      const options = { profile: morphology, rebuild: activeStructured, resource: current };
      const unchanged = yield* executeScenario('change', 'success', { ...options, change: priced('100') });
      expect(Result.isSuccess(unchanged.result)).toBe(true);
      expect(unchanged.committed).toEqual(['invalidation', 'pointer']);
      expect(unchanged.updates).toEqual([
        expect.objectContaining({ activeRevision: 3n, coveredInvalidationRevision: 11n, invalidationRevision: 11n }),
      ]);
      const differing = yield* executeScenario('change', 'success', { ...options, change: priced('200') });
      expect(failureOf(differing.result)).toBeInstanceOf(CoreSearchProjectionInvalid);
      expect(attemptedWrites(differing)).toEqual([]);
    }),
  );

  it.effect('resolves the lexicon of a staged generation before a delete-only patch removes anything', () =>
    Effect.gen(function* deleteNeedsLexicon() {
      const stagedStructured = {
        ...staged,
        documentCount: 0,
        expectedDocumentCount: 0,
        lexicalScope: slicePin,
        patchReceipts: [],
      };
      const missing = yield* executeScenario('patch', 'success', {
        profile: morphology,
        rebuild: { ...base, stagingJson: stagedStructured },
      });
      expect(failureOf(missing.result)).toBeInstanceOf(CoreSearchProjectionUnavailable);
      expect(attemptedWrites(missing)).toEqual([]);
      expect(missing.committed).toEqual([]);
      const replayed = yield* executeScenario('patch', 'success', {
        profile: morphology,
        rebuild: { ...base, stagingJson: { ...stagedStructured, patchReceipts: staged.patchReceipts } },
      });
      expect(Result.isSuccess(replayed.result)).toBe(true);
      expect(attemptedWrites(replayed)).toEqual([]);
    }),
  );
});
