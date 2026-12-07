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
  searchProjectionInvalidations,
  searchProjectionRebuilds,
} from '../../src/db/schema.ts';
import type { searchIndexEntries } from '../../src/db/schema.ts';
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
    mutations: [
      {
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
    ],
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

/** The transaction service of every catch-up executor: one tag for the store and the tests. */
class OwnedTransaction extends Context.Service<OwnedTransaction, { readonly ambient: true }>()(
  '@app/core-runtime/tests/unit/search-catch-up-live.test/OwnedTransaction',
) {}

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
            validateCoverage: () =>
              Effect.sync(() => {
                attempts.push('owner');
              }),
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
    const ownerProof: unknown = Object.assign(Object.create(OwnedTransaction.prototype), { basis: 'owner-current' });
    let getterReads = 0;
    const accessor = <A extends object>(command: A): A =>
      Object.defineProperty({ ...command }, 'coverage', {
        enumerable: true,
        get: () => {
          getterReads += 1;
          return {};
        },
      });
    const sibling = <A extends object>(command: A, key: string): A =>
      Object.defineProperty({ ...command }, key, {
        enumerable: true,
        get(this: A & { coverage?: { basis: string } }) {
          getterReads += 1;
          if (this.coverage !== undefined) {
            this.coverage.basis = 'rebound';
          }
          return 'bad';
        },
      });
    const proof = { basis: 'original' };
    yield* Effect.forEach(
      [
        store.activateCovered({ ...activation, ...excess }, context),
        store.applyCoveredChange({ ...change, ...excess }, context),
        store.patchStaging({ ...patch, ...excess }, context),
        store.activateCovered(activation, foreign),
        store.applyCoveredChange(change, foreign),
        store.patchStaging(patch, foreign),
        store.activateCovered({ ...activation, coverage: ownerProof }, context),
        store.activateCovered(accessor(activation), context),
        store.activateCovered(sibling({ ...activation, coverage: proof }, 'generationKey'), context),
        store.applyCoveredChange(sibling({ ...change, coverage: proof }, 'changeKey'), context),
        store.applyCoveredChange({ ...change, coverage: { nested: sibling({}, 'value') } }, context),
        store.patchStaging({ ...patch, projection: sibling(patch.projection, 'sliceKey') }, context),
        store.patchStaging(
          { ...patch, projection: Object.assign(Object.create(OwnedTransaction.prototype), patch.projection) },
          context,
        ),
        store.applyCoveredChange({ ...change, coverage: ownerProof }, context),
        store.applyCoveredChange(accessor(change), context),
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
    expect(proof.basis).toBe('original');
    expect(getterReads).toBe(0);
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
  'owner-projection-mutation',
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
  readonly authority?: 'expired' | 'superseded';
  readonly change?: CoreSearchCoveredChange;
  /** Index rows of the active generation above the rebuild floor (activation). */
  readonly documents?: readonly IndexRow[];
  readonly entryId?: string;
  /** The lexicon the deployment resolves; none when absent. */
  readonly lexicon?: MorphologyLexicon;
  readonly ordinary?: 'applyChange' | 'invalidate';
  readonly patch?: CoreSearchStagingPatch;
  /** A structured registration with this profile, whose scope rows are pinned to it. */
  readonly profile?: CoreSearchStructuredProfile;
  /** The rebuild row every read returns, instead of the scenario row. */
  readonly rebuild?: RebuildRow | null;
  readonly receiptFingerprint?: string | null;
  /** The index row every resource lookup returns, instead of the scenario row. */
  readonly resource?: IndexRow | null;
  readonly resources?: ReadonlyMap<string, IndexRow>;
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

/** The store learns no entry id of an inserted row. */
const returningNothing = (statement: Effect.Effect<readonly { readonly ok: boolean }[], CatchUpFailure>) => ({
  execute: () => statement.pipe(Effect.as([])),
});

const executable = <A>(statement: Effect.Effect<A, CatchUpFailure>) =>
  Object.assign(statement, { execute: () => statement });

const returningEntry = (
  statement: Effect.Effect<readonly { readonly ok: boolean }[], CatchUpFailure>,
  entryId: string,
) => ({ execute: () => statement.pipe(Effect.as([{ entryId }])) });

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
  const structuredWrites: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
  const writes: string[] = [];
  const inserted: IndexInsert[] = [];
  const lockKeys: unknown[] = [];
  const resourceReads: string[] = [];
  const ledgerWrites: (typeof searchProjectionInvalidations.$inferInsert)[] = [];
  const scopeQueries: (readonly unknown[])[] = [];
  const updates: PointerUpdate[] = [];
  const pointerPredicates: ReturnType<PgDialect['sqlToQuery']>[] = [];
  const replay = scenario === 'replay';
  const { row } = snapshots[operation];
  const defaultSnapshot = replay ? snapshots[operation].replay : row;
  const snapshot = options.rebuild === undefined ? defaultSnapshot : options.rebuild;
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
  const recordStructuredWrite = (
    sql: string,
    params: readonly unknown[],
  ): Option.Option<Effect.Effect<unknown, CatchUpFailure>> => {
    if (options.entryId === undefined || !sql.includes('search_structured_')) {
      return Option.none();
    }
    if (sql.startsWith('insert') || sql.startsWith('delete') || sql.startsWith('update')) {
      structuredWrites.push({ params, sql });
    }
    if (sql.includes('search_structured_typo_terms') && sql.startsWith('select')) {
      return Option.some(read('typo-lookup', [{ term: 'priced', term_id: 8 }]));
    }
    if (sql.includes('search_structured_typo_terms') && sql.startsWith('insert')) {
      return Option.some(write('typo-add').pipe(Effect.as([{ term: 'priced', term_id: 8 }])));
    }
    if (sql.includes('search_structured_typo_terms') && sql.startsWith('update')) {
      return Option.some(write('typo-remove'));
    }
    if (sql.includes('search_structured_entries') && sql.startsWith('delete')) {
      return Option.some(write('remove').pipe(Effect.as(options.resource === null ? [] : [{ typo_term_ids: [8] }])));
    }
    if (sql.startsWith('insert')) {
      return Option.some(write('structured-insert'));
    }
    return Option.none();
  };
  const execute = (statement: SQL) => {
    const { params, sql } = dialect.sqlToQuery(statement);
    if (sql.includes('transaction_isolation')) {
      return read('isolation', [{ isolation: 'read committed' }]);
    }
    if (sql.includes('pg_advisory_xact_lock_shared')) {
      return read('authority-lock', []);
    }
    if (sql.includes('set_config')) {
      return read('scope', [{ legal_entity_id: '', tenant_id: unit.tenantId }]);
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      lockKeys.push(params[0]);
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
    const structured = recordStructuredWrite(sql, params);
    if (Option.isSome(structured)) {
      return structured.value;
    }
    if (sql.includes('search_structured_entries')) {
      return sql.startsWith('delete') ? write('remove') : read('entries', [{ entries: physicalCount.total }]);
    }
    if (sql.startsWith('select') && sql.includes('search_structured_scopes')) {
      scopeQueries.push(params);
      return read('profile', scopes);
    }
    return read('coverage', [{ changeKey: receipt.changeKey, revision: receipt.revision }]);
  };
  const selectRows = (
    table: typeof applicationCompositionAuthority | typeof searchProjectionInvalidations | typeof searchIndexEntries,
    fields: MockSelectFields = {},
  ) => {
    if (table === searchProjectionInvalidations) {
      if (scenario === 'caller-mutation') {
        mutateCaller();
      }
      if (options.receiptFingerprint !== undefined) {
        return read('ledger', [
          {
            coveredAdvanced: false,
            coveredFingerprint: options.receiptFingerprint,
            fingerprint: options.receiptFingerprint,
            revision: 12n,
          },
        ]);
      }
      if (operation === 'change') {
        return read(
          'ledger',
          replay ? [{ fingerprint: coreSearchStableDigest(options.change ?? catchUpCommands.change) }] : [],
        );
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
    insert: (
      table: typeof searchProjectionInvalidations | typeof searchIndexEntries | typeof searchProjectionRebuilds,
    ) => ({
      values: (values: InsertedRow) => {
        if (table === searchProjectionRebuilds) {
          return { onConflictDoNothing: () => write('ensure') };
        }
        if ('sourceResourceId' in values) {
          inserted.push(values);
        } else {
          ledgerWrites.push(values);
        }
        const statement = write(table === searchProjectionInvalidations ? 'invalidation' : 'mutation');
        return Object.assign(executable(statement), {
          returning: () =>
            options.entryId === undefined ? returningNothing(statement) : returningEntry(statement, options.entryId),
        });
      },
    }),
    query: {
      searchIndexEntries: {
        findFirst: ({ where: { sourceResourceId } }: { readonly where: { readonly sourceResourceId: string } }) => ({
          execute: () => {
            resourceReads.push(sourceResourceId);
            return read(
              'resource',
              options.resources === undefined ? resource : options.resources.get(sourceResourceId),
            );
          },
        }),
      },
      searchProjectionRebuilds: { findFirst: () => ({ execute: () => read('rebuild', snapshot) }) },
    },
    select: (fields?: MockSelectFields) => ({
      from: (
        table:
          | typeof applicationCompositionAuthority
          | typeof searchProjectionInvalidations
          | typeof searchIndexEntries,
      ) => ({
        where: () =>
          table === applicationCompositionAuthority
            ? read('authority', [
                {
                  phase: 'active',
                  revision: options.authority === 'superseded' ? 'b'.repeat(64) : catchUpContext().compositionRevision,
                  subscriptionsJson: [],
                  unexpired: options.authority !== 'expired',
                },
              ])
            : selectRows(table, fields),
      }),
    }),
    update: () => ({
      set: (values: PointerUpdate) => {
        updates.push(values);
        const statement = write('pointer', true);
        return {
          where: (predicate: SQL) => {
            pointerPredicates.push(dialect.sqlToQuery(predicate));
            return executable(statement);
          },
        };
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
  return {
    attempts,
    committed,
    executor,
    inserted,
    ledgerWrites,
    lockKeys,
    pointerPredicates,
    progressParameters,
    receiptParameters,
    resourceReads,
    scopeQueries,
    structuredWrites,
    updates,
  };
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
  const checkFrozenOwnerUnit = (ownerUnit: typeof unit) => {
    expect(Object.isFrozen(ownerUnit)).toBe(true);
    expect(Object.isFrozen(ownerUnit.projection)).toBe(true);
    expect(Reflect.set(ownerUnit.projection, 'sliceKey', 'mutated-slice')).toBe(false);
    expect(ownerUnit.projection).toEqual(unit.projection);
  };
  const seen: (typeof unit)[] = [];
  const checkpoints: string[] = [];
  const registration: CoreSearchProjectionRegistration = {
    ...unit.projection,
    sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
    validateCoverage: (command) =>
      scenario === 'owner-denial'
        ? Effect.fail(denied)
        : Effect.sync(() => {
            checkpoints.push(command.kind);
            if (scenario === 'owner-projection-mutation') {
              checkFrozenOwnerUnit(command);
              expect(command.projection).not.toBe(seen.at(-1)?.projection);
            }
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
          : {
              ...registration,
              structured: {
                lexicalScope: (ownerUnit) => {
                  if (scenario === 'owner-projection-mutation') {
                    checkFrozenOwnerUnit(ownerUnit);
                    expect(seen.at(-1)).toBe(ownerUnit);
                  }
                  return lexicalScope;
                },
                profile: (ownerUnit) => {
                  if (scenario === 'owner-projection-mutation') {
                    checkFrozenOwnerUnit(ownerUnit);
                    seen.push(ownerUnit);
                  }
                  return profile;
                },
              },
            },
      ],
    },
  );
  const context = catchUpContext();
  const tombstoneChange =
    scenario === 'tombstone'
      ? yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
          ...catchUpCommands.change,
          mutations: [
            {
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
          ],
        }).pipe(Effect.orDie)
      : catchUpCommands.change;
  const change = options.change ?? tombstoneChange;
  const commandOf = (): Effect.Effect<unknown, CatchUpFailure> => {
    if (options.ordinary !== undefined) {
      const ordinary = makePostgresCoreSearchProjectionStore({ executor: recorded.executor }, [registration]);
      const {
        changeKey,
        mutations: [mutation],
      } = change;
      return options.ordinary === 'applyChange'
        ? ordinary.applyChange({ changeKey, mutation }, context)
        : ordinary.invalidate({ ...unit, changeKey }, context);
    }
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
  return { ...recorded, checkpoints, result };
});

const executeScenario = Effect.fn('CatchUpTest.executeScenario')(function* executeScenario(
  operation: CatchUpOperation,
  scenario: ExecutorScenario,
  options: ScenarioOptions = {},
) {
  const run = yield* runScenario(operation, scenario, options);
  expect(run.attempts.slice(0, 7)).toEqual([
    'transaction',
    'isolation',
    'authority-lock',
    'authority',
    'scope',
    'lock',
    operation === 'change' ? 'ledger' : 'rebuild',
  ]);
  expect(run.attempts.filter((name) => name === 'transaction')).toHaveLength(1);
  return run;
});

const writesByOperation = {
  activation: ['mutation', 'pointer'],
  change: ['mutation', 'invalidation', 'pointer'],
  patch: ['remove', 'receipt', 'progress'],
};
const allWrites = new Set([
  ...Object.values(writesByOperation).flat(),
  'ensure',
  'structured-insert',
  'typo-add',
  'typo-remove',
]);
const attemptedWrites = ({ attempts }: { readonly attempts: readonly string[] }) =>
  attempts.filter((name) => allWrites.has(name));
const failureOf = (result: Result.Result<unknown, CatchUpFailure>) =>
  Result.isFailure(result) ? result.failure : undefined;
it.effect('rejects cross-kind change key reuse before any DML or checkpoint', () =>
  Effect.gen(function* crossKindKeys() {
    const covered = yield* runScenario('change', 'success', { rebuild: null, receiptFingerprint: null });
    const invalidate = yield* runScenario('change', 'success', {
      ordinary: 'invalidate',
      receiptFingerprint: 'a'.repeat(64),
    });
    const applyChange = yield* runScenario('change', 'success', {
      ordinary: 'applyChange',
      receiptFingerprint: 'a'.repeat(64),
    });
    yield* Effect.forEach(
      [covered, invalidate, applyChange],
      (run) =>
        Effect.sync(() => {
          expect(failureOf(run.result)).toBeInstanceOf(CoreSearchProjectionInvalid);
          expect(run.attempts).toEqual([
            'transaction',
            'isolation',
            'authority-lock',
            'authority',
            'scope',
            'lock',
            'ledger',
          ]);
          expect(attemptedWrites(run)).toEqual([]);
          expect(run.committed).toEqual([]);
          expect(run.checkpoints).toEqual([]);
        }),
      { discard: true },
    );
    const reused = yield* runScenario('change', 'success', { ordinary: 'invalidate', receiptFingerprint: null });
    expect(reused.result).toEqual(Result.succeed({ invalidationRevision: '12' }));
    expect(attemptedWrites(reused)).toEqual([]);
    const fresh = yield* runScenario('change', 'success', { ordinary: 'invalidate' });
    expect(fresh.result).toEqual(Result.succeed({ invalidationRevision: '11' }));
    expect(fresh.attempts.slice(5)).toEqual(['lock', 'ledger', 'ensure', 'rebuild', 'invalidation', 'pointer']);
    expect(fresh.committed).toEqual(['ensure', 'invalidation', 'pointer']);
  }),
);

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
it.effect('rejects expired or superseded worker authority before catch-up work', () =>
  Effect.forEach(
    operations.flatMap((operation) =>
      (['expired', 'superseded'] as const).map((authority) => ({ authority, operation })),
    ),
    ({ authority, operation }) =>
      runScenario(operation, 'success', { authority }).pipe(
        Effect.tap((run) =>
          Effect.sync(() => {
            expect(failureOf(run.result)).toBeInstanceOf(CoreSearchProjectionUnavailable);
            expect(run.attempts).toEqual(['transaction', 'isolation', 'authority-lock', 'authority']);
            expect(run.committed).toEqual([]);
            expect(run.checkpoints).toEqual([]);
          }),
        ),
      ),
    { discard: true },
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
    mutations: [
      {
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
    ],
  });
/** The live generation is active and the stage carries its slice pin. */
const activeStructured = {
  ...snapshots.change.row,
  stagingJson: { ...stage, activeLexicalScope: slicePin, patchReceipts: [] },
};
const rowIdentity = ({
  projectionKey,
  sliceKey,
  sourceModuleKey,
  sourceResourceType,
  tenantId,
  writerModuleKey,
}: IndexInsert | typeof searchProjectionInvalidations.$inferInsert) => [
  tenantId,
  sourceModuleKey,
  sourceResourceType,
  writerModuleKey,
  projectionKey,
  sliceKey,
];
it.effect('uses the locked projection when owner callbacks attempt to mutate retained inputs', () =>
  Effect.forEach(
    ['activation', 'change'] as const,
    Effect.fn('CatchUpTest.ownerProjectionMutation')(function* ownerProjectionMutation(operation) {
      const rebuild =
        operation === 'activation' ? { ...base, stagingJson: { ...staged, lexicalScope: slicePin } } : activeStructured;
      const run = yield* executeScenario(operation, 'owner-projection-mutation', { profile: profileP, rebuild });
      expect(Result.isSuccess(run.result)).toBe(true);
      expect(run.committed).toContain('pointer');
      expect(run.lockKeys).toHaveLength(1);
      const lockUnit = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String, Schema.String, Schema.String]),
        ),
      )(run.lockKeys[0]);
      expect(lockUnit).toEqual([
        unit.tenantId,
        unit.moduleId,
        unit.resourceType,
        unit.projection.writerModuleKey,
        unit.projection.projectionKey,
        unit.projection.sliceKey,
      ]);
      expect(run.scopeQueries.length).toBeGreaterThan(0);
      expect(run.scopeQueries.map((params) => params.slice(0, 6))).toEqual(run.scopeQueries.map(() => lockUnit));
      expect(run.inserted.map(rowIdentity)).toEqual([lockUnit]);
      expect(run.ledgerWrites.map(rowIdentity)).toEqual(operation === 'change' ? [lockUnit] : []);
      expect(run.pointerPredicates).toEqual([
        expect.objectContaining({
          params: lockUnit,
        }),
      ]);
      const columns = [
        'tenant_id',
        'source_module_key',
        'source_resource_type',
        'writer_module_key',
        'projection_key',
        'slice_key',
      ];
      const [pointer] = run.pointerPredicates;
      expect(columns.map((column, index) => pointer?.sql.includes(`"${column}" = $${index + 1}`))).toEqual(
        columns.map(() => true),
      );
    }),
    { concurrency: 1, discard: true },
  ),
);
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
  it.effect('commits mixed covered members and their linked structured writes in one transition', () =>
    Effect.gen(function* structuredWritesAndRemoval() {
      const entryId = stage.generationKey;
      const profile = yield* Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema)({
        ...profileP,
        roles: [{ key: 'title', typo: true, weightClass: 'A' }],
      });
      const baseChange = priced('100');
      if (baseChange.mutations[0].kind !== 'upsert') {
        expect.unreachable('the priced command is an upsert');
        return;
      }
      const change = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
        ...baseChange,
        mutations: [
          {
            ...baseChange.mutations[0],
            document: {
              ...baseChange.mutations[0].document,
              projectionVersion: '24',
              structured: {
                codes: [{ kind: 'sku', memberKey: 'member-a', state: 'current', target: 'product-a', value: 'SKU-A' }],
                facets: [],
                fields: [{ role: 'title', text: 'priced' }],
                members: [{ facets: [], fields: [], key: 'member-a', metrics: [] }],
                metrics: [],
              },
            },
          },
        ],
      });
      const options = { entryId, profile, rebuild: activeStructured };
      const mixed = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
        ...change,
        mutations: [
          ...change.mutations,
          {
            ...catchUpCommands.change.mutations[0],
            projectionVersion: '23',
            ref: {
              moduleId: unit.moduleId,
              resourceId: 'product-b',
              resourceType: unit.resourceType,
              tenantId: unit.tenantId,
            },
          },
        ],
      });
      const upsert = yield* executeScenario('change', 'success', { ...options, change: mixed, resource: null });
      expect(Result.isSuccess(upsert.result)).toBe(true);
      expect(upsert.attempts.filter((name) => name === 'lock')).toHaveLength(1);
      expect(upsert.checkpoints).toEqual(['checkpoint']);
      expect(upsert.ledgerWrites).toEqual([
        expect.objectContaining({
          coveredAdvanced: true,
          coveredFingerprint: coreSearchStableDigest(mixed),
          revision: 11n,
        }),
      ]);
      const cut = {
        activeRevision: 4n,
        coveredInvalidationRevision: 11n,
        invalidationRevision: 11n,
        latestProjectionVersion: 24n,
      };
      expect(upsert.updates).toEqual([expect.objectContaining(cut)]);
      expect(upsert.inserted.map(({ sourceResourceId }) => sourceResourceId)).toEqual(['product-a', 'product-b']);
      const [, resident] = upsert.inserted;
      if (resident === undefined) {
        expect.unreachable('the covered delete inserted a tombstone');
        return;
      }
      const partlyAdvancing = yield* executeScenario('change', 'success', {
        ...options,
        change: mixed,
        resource: null,
        resources: new Map([['product-b', resident]]),
      });
      expect(Result.isSuccess(partlyAdvancing.result)).toBe(true);
      expect(partlyAdvancing.resourceReads.at(-1)).toBe('product-b');
      expect(partlyAdvancing.inserted.map(({ sourceResourceId }) => sourceResourceId)).toEqual(['product-a']);
      expect(partlyAdvancing.ledgerWrites).toEqual(upsert.ledgerWrites);
      expect(partlyAdvancing.checkpoints).toEqual(['checkpoint']);
      expect(partlyAdvancing.updates).toEqual([expect.objectContaining(cut)]);
      const replay = yield* executeScenario('change', 'replay', {
        ...options,
        change: mixed,
        rebuild: {
          ...snapshots.change.replay,
          coverageVerified: true,
          latestProjectionVersion: 24n,
          stagingJson: activeStructured.stagingJson,
        },
      });
      expect(Result.isSuccess(replay.result)).toBe(true);
      expect(replay.result).toEqual(upsert.result);
      expect(attemptedWrites(replay)).toEqual([]);
      expect(replay.checkpoints).toEqual([]);
      expect(replay.committed).toEqual([]);
      const stale = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
        ...mixed,
        mutations: [mixed.mutations[0], { ...mixed.mutations[1], projectionVersion: '1' }],
      });
      const late = yield* executeScenario('change', 'success', {
        ...options,
        change: stale,
        resource: null,
      });
      expect(failureOf(late.result)).toBeInstanceOf(CoreSearchProjectionInvalid);
      expect(late.inserted.map(({ sourceResourceId }) => sourceResourceId)).toEqual(['product-a']);
      expect(late.committed).toEqual([]);
      expect(late.checkpoints).toEqual([]);
      expect(upsert.inserted[0]).toMatchObject({
        generationKey: activeStructured.activeGenerationKey,
        structuredScopeId: 7n,
      });
      for (const table of ['search_structured_entries', 'search_structured_members', 'search_structured_codes']) {
        const statement = upsert.structuredWrites.find(({ sql }) => sql.startsWith('insert') && sql.includes(table));
        expect(statement?.params.map(String)).toEqual(expect.arrayContaining([unit.tenantId, '7', `{${entryId}}`]));
      }
      const added = upsert.structuredWrites.find(({ sql }) => sql.includes('t.doc_frequency + excluded.doc_frequency'));
      expect(added?.params.map(String)).toEqual(
        expect.arrayContaining([unit.tenantId, '7', '{"priced"}', '{8}', '{1}']),
      );
      const [row] = upsert.inserted;
      if (row === undefined) {
        expect.unreachable('the covered upsert inserted its row');
        return;
      }
      const deletion = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
        ...catchUpCommands.change,
        changeKey: 'delete-structured',
        expectedActiveRevision: '4',
        expectedInvalidationRevision: '11',
        mutations: [{ ...catchUpCommands.change.mutations[0], projectionVersion: '25' }],
      });
      const removed = yield* executeScenario('change', 'success', {
        ...options,
        change: deletion,
        rebuild: {
          ...activeStructured,
          activeRevision: 4n,
          coveredInvalidationRevision: 11n,
          invalidationRevision: 11n,
        },
        resource: { ...row, searchIndexEntryId: entryId },
      });
      expect(Result.isSuccess(removed.result)).toBe(true);
      expect(removed.committed).toContain('pointer');
      // The member and code foreign keys cascade from the entry deletion.
      const entryDelete = removed.structuredWrites.find(
        ({ sql }) => sql.startsWith('delete') && sql.includes('search_structured_entries'),
      );
      expect(entryDelete?.params.map(String)).toEqual(expect.arrayContaining([unit.tenantId, '7', entryId]));
      const decrement = removed.structuredWrites.find(({ sql }) => sql.includes('-1 as delta'));
      expect(decrement?.params.slice(0, 2).map(String)).toEqual(['{}', '{8}']);
      expect(decrement?.params.slice(2).map(String)).toEqual(expect.arrayContaining([unit.tenantId, '7']));
    }),
  );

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
