import {
  CoreSearchCatchUpStore,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '@app/core-runtime/search/catch-up/contracts';
import type { CoreSearchCatchUpStoreService } from '@app/core-runtime/search/catch-up/contracts';
import { makeCoreSearchCatchUpLive } from '@app/core-runtime/search/catch-up/live';
import { processRepresentation as publishedProcessRepresentation } from '@app/core-runtime/search/representations/processing';
import { CoreSearchRepresentationStoreTag as PublishedRepresentationStoreTag } from '@app/core-runtime/search/representations/store';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { Context, DateTime, Effect, Layer, Result, Schema } from 'effect';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import { CoreDatabase } from '../../src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import { LexicalScopeSchema } from '../../src/search/lexical/contracts.ts';
import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import type { CoreSearchPersistenceDatabase } from '../../src/search/persistence.ts';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
} from '../../src/search/projection.ts';
import type {
  CoreSearchProjectionRegistration,
  CoreSearchProjectionStoreService,
  CoreSearchProjectionUnavailableError,
} from '../../src/search/projection.ts';
import { processRepresentation } from '../../src/search/representations/processing.ts';
import { CoreSearchRepresentationStoreTag } from '../../src/search/representations/store.ts';
import {
  CoreSearchProjectionUnitSchema,
  CoreSearchStructuredProfileSchema,
  CoreSearchStructuredStore,
} from '../../src/search/structured/contracts.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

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
const changeKey = 'catalog.product-updated:12';
const generationKey = '3b00bdb6-28fb-43e8-849c-61c735296319';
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
const context = catchUpContext();
const foreign = catchUpContext('another.worker');
const resourceRef = {
  moduleId: unit.moduleId,
  resourceId: 'product-a',
  resourceType: unit.resourceType,
  tenantId: unit.tenantId,
};
const catchUpCommands = {
  activation: Schema.decodeUnknownSync(CoreSearchCoveredActivationSchema)({
    ...unit,
    coverage: {},
    coveredChangeKeys: [changeKey],
    coveredInvalidationRevision: '12',
    expectedActiveRevision: '3',
    expectedDigest: '0123abcd'.repeat(8),
    expectedDocumentCount: 2,
    expectedInvalidationRevision: '10',
    generationKey,
    kind: 'activate',
  }),
  change: Schema.decodeUnknownSync(CoreSearchCoveredChangeSchema)({
    changeKey,
    coverage: {},
    expectedActiveRevision: '3',
    expectedInvalidationRevision: '10',
    mutations: [{ kind: 'delete', projection: unit.projection, projectionVersion: '22', ref: resourceRef }],
  }),
  patch: Schema.decodeUnknownSync(CoreSearchStagingPatchSchema)({
    ...unit,
    changeKey,
    deletes: [resourceRef],
    documents: [],
    generationKey,
    kind: 'patch',
  }),
};
const lexicalScope = Schema.decodeUnknownSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'storefront-cs-cz',
  tenantId: unit.tenantId,
});
const profile = Schema.decodeUnknownSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [{ key: 'title', typo: false, weightClass: 'A' }],
});
const unstructuredRegistration: CoreSearchProjectionRegistration = {
  ...unit.projection,
  sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
  validateCoverage: () => Effect.void,
  workers: [catchUpWorker],
};
const structuredRegistration: CoreSearchProjectionRegistration = {
  ...unstructuredRegistration,
  structured: { lexicalScope: () => lexicalScope, profile: () => profile },
};
const unstructuredPort = [
  'apply',
  'applyChange',
  'checkpoint',
  'invalidate',
  'queryCandidates',
  'queryPage',
  'readGeneration',
  'readGenerationForWorker',
  'readRebuildPageForWorker',
  'rebuildGeneration',
  'replace',
];
const invalidTag = 'CoreSearchProjectionInvalid';

type CatchUpFailure = CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError;
type CatchUpCommand = (
  store: CoreSearchCatchUpStoreService,
  workerContext?: typeof context,
) => Effect.Effect<unknown, CatchUpFailure>;

/** One Core database whose every transaction is recorded and refused by the driver. */
const refusingDatabase = () => {
  const attempts: string[] = [];
  const executor: CoreSearchPersistenceDatabase['executor'] = Object.assign(Object.create(null), {
    $client: { transactionService: Context.Service<unknown>('test/CatchUpCompositionTransaction') },
    transaction: () =>
      Effect.sync(() => attempts.push('transaction')).pipe(
        Effect.andThen(Effect.fail(new SqlError({ reason: new UnknownError({ cause: 'synthetic driver refusal' }) }))),
      ),
  });
  return { attempts, database: Layer.succeed(CoreDatabase, { executor }) };
};

/** The three Live stores of one deployment, resolved from one merged layer over one database. */
const liveDeployment = Effect.fn('CatchUpCompositionTest.liveDeployment')(function* liveDeployment(
  registrations: readonly CoreSearchProjectionRegistration[],
) {
  const { attempts, database } = refusingDatabase();
  const layer = Layer.mergeAll(
    makeCoreSearchProjectionStoreLive(registrations),
    makeCoreSearchStructuredStoreLive(registrations),
    makeCoreSearchCatchUpLive(registrations),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(database, Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT)),
    ),
  );
  const services = yield* layer.pipe(Layer.build, Effect.scoped);
  return {
    attempts,
    catchUpStore: Context.get(services, CoreSearchCatchUpStore),
    projectionStore: Context.get(services, CoreSearchProjectionStore),
    structuredStore: Context.get(services, CoreSearchStructuredStore),
  };
});

/** The in-memory catch-up over its own in-memory projection owner. */
const memoryDeployment = (registrations: readonly CoreSearchProjectionRegistration[]) =>
  makeInMemoryCoreSearchCatchUp(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );

const outcomeOf = (command: Effect.Effect<unknown, CatchUpFailure>) =>
  Effect.result(command).pipe(Effect.map((result) => (Result.isFailure(result) ? result.failure._tag : 'succeeded')));

/** Each valid catch-up command defaults to the registered worker. */
const validCommands: readonly CatchUpCommand[] = [
  (store, workerContext = context) => store.applyCoveredChange(catchUpCommands.change, workerContext),
  (store, workerContext = context) => store.patchStaging(catchUpCommands.patch, workerContext),
  (store, workerContext = context) => store.activateCovered(catchUpCommands.activation, workerContext),
];

describe('Core Search catch-up composition', () => {
  it.effect('publishes the representation store and processing subpaths as the source modules', () =>
    Effect.sync(() => {
      expect(PublishedRepresentationStoreTag).toBe(CoreSearchRepresentationStoreTag);
      expect(publishedProcessRepresentation).toBe(processRepresentation);
    }),
  );

  it.effect('the Live layer needs a registered projection and a matching worker', () =>
    Effect.gen(function* liveNeedsRegistration() {
      const unregistered = yield* liveDeployment([]);
      const unregisteredOutcomes = yield* Effect.forEach(
        validCommands,
        (command) => outcomeOf(command(unregistered.catchUpStore)),
        { concurrency: 1 },
      );
      expect(unregisteredOutcomes).toEqual([invalidTag, invalidTag, invalidTag]);
      expect(unregistered.attempts).toEqual([]);

      const structured = yield* liveDeployment([structuredRegistration]);
      const unstructured = yield* liveDeployment([unstructuredRegistration]);
      yield* Effect.forEach(
        [structured, unstructured],
        Effect.fn('CatchUpCompositionTest.checkRegistration')(function* checkRegistration(registered) {
          const wrongWorkerOutcomes = yield* Effect.forEach(
            validCommands,
            (command) => outcomeOf(command(registered.catchUpStore, foreign)),
            { concurrency: 1 },
          );
          expect(wrongWorkerOutcomes).toEqual([invalidTag, invalidTag, invalidTag]);
          expect(registered.attempts).toEqual([]);

          yield* Effect.forEach(
            validCommands,
            Effect.fn('CatchUpCompositionTest.oneAttempt')(function* oneAttempt(command) {
              const before = registered.attempts.length;
              const failure = yield* command(registered.catchUpStore).pipe(Effect.asVoid, Effect.flip);
              expect(failure).toBeInstanceOf(CoreSearchProjectionUnavailable);
              expect(registered.attempts.length - before).toBe(1);
            }),
            { concurrency: 1, discard: true },
          );
          expect(registered.attempts).toEqual(['transaction', 'transaction', 'transaction']);
        }),
        { concurrency: 1, discard: true },
      );
      expect(Object.keys(structured.structuredStore).toSorted()).toEqual([
        'queryPage',
        'readFacetDictionary',
        'retireGenerations',
      ]);
    }),
  );

  it.effect('in-memory and Live satisfy the same catch-up contract', () =>
    Effect.gen(function* sameContract() {
      const excess = { unexpected: true };
      const { activation, change, patch } = catchUpCommands;
      const dated = DateTime.toDateUtc(DateTime.makeUnsafe(1));
      const negativeZero = { n: -0 };
      const rows: readonly CatchUpCommand[] = [
        (store) => store.activateCovered({ ...activation, ...excess }, context),
        (store) => store.applyCoveredChange({ ...change, ...excess }, context),
        (store) => store.patchStaging({ ...patch, ...excess }, context),
        (store) => store.activateCovered(activation, foreign),
        (store) => store.applyCoveredChange(change, foreign),
        (store) => store.patchStaging(patch, foreign),
        (store) => store.applyCoveredChange({ ...change, coverage: dated }, context),
        (store) => store.applyCoveredChange({ ...change, coverage: negativeZero }, context),
        (store) => store.activateCovered({ ...activation, coverage: dated }, context),
        (store) => store.activateCovered({ ...activation, coverage: negativeZero }, context),
      ];
      const live = yield* liveDeployment([structuredRegistration]);
      const unregisteredLive = yield* liveDeployment([]);
      const memory: CoreSearchCatchUpStoreService = (yield* memoryDeployment([structuredRegistration])).catchUpStore;
      const liveStore: CoreSearchCatchUpStoreService = live.catchUpStore;
      const unregisteredMemory: CoreSearchCatchUpStoreService = (yield* memoryDeployment([])).catchUpStore;
      const unregisteredLiveStore: CoreSearchCatchUpStoreService = unregisteredLive.catchUpStore;
      const compare = Effect.fn('CatchUpCompositionTest.compare')(function* compare(
        stores: readonly [CoreSearchCatchUpStoreService, CoreSearchCatchUpStoreService],
        command: CatchUpCommand,
      ) {
        const [memoryStore, store] = stores;
        const memoryOutcome = yield* outcomeOf(command(memoryStore));
        const liveOutcome = yield* outcomeOf(command(store));
        expect(liveOutcome).toBe(memoryOutcome);
        expect(memoryOutcome).toBe(invalidTag);
      });
      yield* Effect.forEach(rows, (command) => compare([memory, liveStore], command), {
        concurrency: 1,
        discard: true,
      });
      yield* Effect.forEach(validCommands, (command) => compare([unregisteredMemory, unregisteredLiveStore], command), {
        concurrency: 1,
        discard: true,
      });
      expect(live.attempts).toEqual([]);
      expect(unregisteredLive.attempts).toEqual([]);

      const foreignOwner = yield* Effect.flip(
        makeInMemoryCoreSearchCatchUp([structuredRegistration]).pipe(
          Effect.provideService(CoreSearchProjectionStore, live.projectionStore),
        ),
      );
      expect(foreignOwner).toBeInstanceOf(CoreSearchProjectionInvalid);
    }),
  );

  it.effect('the unstructured projection port is unchanged', () =>
    Effect.gen(function* unchangedPort() {
      const live = yield* liveDeployment([structuredRegistration]);
      const memory = yield* memoryDeployment([structuredRegistration]);
      const ports: readonly CoreSearchProjectionStoreService[] = [live.projectionStore, memory.projectionStore];
      const keys = ports.map((port) => Object.keys(port).toSorted());
      expect(keys).toEqual([unstructuredPort, unstructuredPort]);
      const catchUpMethods = new Set(['activateCovered', 'applyCoveredChange', 'patchStaging']);
      expect(keys.flat().filter((key) => catchUpMethods.has(key))).toEqual([]);
    }),
  );
});
