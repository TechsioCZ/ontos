import { Deferred, Effect, Fiber, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import {
  CORE_SEARCH_MAX_COVERED_CHANGE_KEYS,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '../../src/search/catch-up/contracts.ts';
import type { CoreSearchCoveredActivation } from '../../src/search/catch-up/contracts.ts';
import {
  CoreSearchApplyChangeSchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
} from '../../src/search/projection.ts';
import type { CoreSearchCoverageValidation, CoreSearchProjectionRegistration } from '../../src/search/projection.ts';
import { LexicalScopeSchema, MorphologyIdentitySchema } from '../../src/search/lexical/contracts.ts';
import {
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
  CoreSearchProjectionUnitSchema,
} from '../../src/search/structured/contracts.ts';
import type { CoreSearchStructuredDocumentInput } from '../../src/search/structured/contracts.ts';
import { StructuredMorphologyLexicons } from '../../src/search/structured/model.ts';
import type { MorphologyLexicon } from '../../src/search/structured/model.ts';
import { makeInMemoryCoreSearchCatchUp } from '../../src/testing/search-catch-up-in-memory.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const generationOne = '20000000-0000-4000-8000-000000000001';
const generationTwo = '20000000-0000-4000-8000-000000000002';
const unit = Schema.decodeSync(CoreSearchProjectionUnitSchema)({
  moduleId: 'test.catalog',
  projection: { projectionKey: 'test.products', sliceKey: 'store-one/cs', writerModuleKey: 'test.discovery' },
  resourceType: 'test.catalog.product',
  tenantId,
});
const { projection } = unit;
const processor = 'test.discovery.project-products';
const topic = 'test.catalog.changed.v1';
const worker = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: 'claim-1',
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: projection.writerModuleKey,
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  legalEntityScope: 'forbidden',
  messageId: 'message-1',
  producerModuleKey: unit.moduleId,
  tenantId,
  tenantSequenceNo: 1n,
  topic,
  workerKey: processor,
});
const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-catch-up-in-memory-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'core-search-catch-up-in-memory-test',
};
const profileInput = {
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 1,
  language: 'cs',
  metrics: [],
  roles: [{ key: 'title', typo: false, weightClass: 'A' }],
} as const;
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)(profileInput);
/** Two compatible profiles with a price metric whose fingerprints differ only by a weight class. */
const pricedProfile = (weightClass: 'A' | 'B') =>
  Schema.decodeSync(CoreSearchStructuredProfileSchema)({
    ...profileInput,
    metrics: ['price'],
    roles: [{ key: 'title', typo: false, weightClass }],
  });
const identityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const morphologyProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  ...profileInput,
  analyzer: { identity: identityInput, kind: 'morphology' },
});
const lexicon: MorphologyLexicon = {
  identity: Schema.decodeSync(MorphologyIdentitySchema)(identityInput),
  lookup: () => [],
};
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-one',
  tenantId,
});
const otherLexicalScope = Schema.decodeSync(LexicalScopeSchema)({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-two',
  tenantId,
});
const registrationOf = (
  validateCoverage: CoreSearchProjectionRegistration['validateCoverage'],
  resolveScope = () => lexicalScope,
): CoreSearchProjectionRegistration => ({
  projectionKey: projection.projectionKey,
  sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
  structured: { lexicalScope: resolveScope, profile: () => profile },
  validateCoverage,
  workers: [{ producerModuleKey: unit.moduleId, topic, workerKey: processor }],
  writerModuleKey: projection.writerModuleKey,
});
const stores = (
  validateCoverage: CoreSearchProjectionRegistration['validateCoverage'] = () => Effect.void,
  resolveScope = () => lexicalScope,
) => {
  const registrations = [registrationOf(validateCoverage, resolveScope)];
  return makeInMemoryCoreSearchCatchUp(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
};
/** Stores of a unit whose profile and lexicon the test switches between calls. */
const switchingStores = (
  profileOf: () => typeof profile,
  resolveLexicon: () => MorphologyLexicon | null = () => null,
) => {
  const registrations = [
    { ...registrationOf(() => Effect.void), structured: { lexicalScope: () => lexicalScope, profile: profileOf } },
  ];
  return makeInMemoryCoreSearchCatchUp(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
    Effect.provideService(StructuredMorphologyLexicons, { resolve: () => resolveLexicon() ?? undefined }),
  );
};
type Search = Effect.Success<ReturnType<typeof stores>>;
const product = (
  resourceId: string,
  title: string,
  projectionVersion: string,
  metrics: CoreSearchStructuredDocumentInput['metrics'] = [],
) =>
  Schema.decodeSync(CoreSearchProjectionDocumentSchema)({
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion,
    ref: { moduleId: unit.moduleId, resourceId, resourceType: unit.resourceType, tenantId },
    searchableText: [],
    sourceRevision: projectionVersion,
    structured: { codes: [], facets: [], fields: [{ role: 'title', text: title }], members: [], metrics },
    title,
  });
const shelf = product('p-shelf', 'Polička', '1');
/** The lamp at its version with a known price. */
const priced = (amount: string) =>
  product('p-lamp', 'Lampa', '3', [{ key: 'price', value: { kind: 'known', value: amount } }]);
const lamp = product('p-lamp', 'Lampa', '3');
const holder = product('p-holder', 'Držák', '4');
const parseKey = Schema.decodeSync(CoreSearchApplyChangeSchema.fields.changeKey);
const changeKey = parseKey('catalog:product-created');
const secondKey = parseKey('catalog:product-retired');
const read = (search: Search) =>
  search.structuredStore
    .queryPage(
      {
        binding: 'configuration-1',
        counts: [],
        filters: [],
        include: { matchedMembers: 0, total: true },
        order: { kind: 'name' },
        pageSize: 20,
        profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
        unit,
      },
      scope,
    )
    .pipe(Effect.map((page) => page.hits.map(({ document }) => document.ref.resourceId)));
const stage = (
  search: Search,
  generationKey: string,
  rebuildVersion: string,
  expectedActiveRevision: string,
  expectedInvalidationRevision: string,
) =>
  Effect.gen(function* stageSearch() {
    const fence = { ...unit, expectedActiveRevision, expectedInvalidationRevision, generationKey };
    yield* search.projectionStore.rebuildGeneration({ ...fence, kind: 'begin', rebuildVersion }, worker);
    const progress = yield* search.projectionStore.rebuildGeneration(
      {
        ...unit,
        documents: [shelf],
        generationKey,
        kind: 'stage',
        page: 0,
      },
      worker,
    );
    return {
      ...fence,
      coverage: { kind: 'baseline' },
      expectedDigest: progress.digest,
      expectedDocumentCount: progress.documentCount,
      kind: 'activate',
    } as const;
  });
const bootstrap = (search: Search, invalidationRevision = '0') =>
  stage(search, generationOne, '1', '0', invalidationRevision).pipe(
    Effect.flatMap((activation) => search.projectionStore.rebuildGeneration(activation, worker)),
  );
const covered = (expectedInvalidationRevision = '0') =>
  Schema.decodeSync(CoreSearchCoveredChangeSchema)({
    changeKey,
    coverage: { kind: 'fresh-owner-observation' },
    expectedActiveRevision: '1',
    expectedInvalidationRevision,
    mutation: { document: lamp, kind: 'upsert', projection },
  });
const patch = Schema.decodeSync(CoreSearchStagingPatchSchema)({
  ...unit,
  changeKey,
  deletes: [],
  documents: [lamp, holder],
  generationKey: generationTwo,
  kind: 'patch',
});
const isOwnerInterval = Schema.is(Schema.Struct({ keys: Schema.Array(Schema.String), terminal: Schema.String }));
const badCoverage = () =>
  new CoreSearchProjectionInvalid({ code: 'core_search_projection_invalid', reason: 'Wrong owner proof' });

const expectInvalid = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* assertInvalid() {
    const failure = yield* Effect.flip(effect);
    expect(Schema.is(CoreSearchProjectionInvalid)(failure)).toBe(true);
  });

const retire = (search: Search) => search.structuredStore.retireGenerations({ maxRows: 100, unit }, worker);
const noCountPatch = (offset: number) => ({
  ...patch,
  changeKey: parseKey(`patch:${offset}`),
  deletes: [holder.ref],
  documents: [],
});
const removeShelf = { ...patch, changeKey: secondKey, deletes: [shelf.ref], documents: [] };
const activationAt = (
  staged: Effect.Success<ReturnType<typeof stage>>,
  progress: { readonly digest: string; readonly documentCount: number },
  keys: readonly string[],
) =>
  Schema.decodeSync(CoreSearchCoveredActivationSchema)({
    ...staged,
    coveredChangeKeys: keys,
    coveredInvalidationRevision: keys.length.toString(),
    expectedDigest: progress.digest,
    expectedDocumentCount: progress.documentCount,
  });

type OrdinaryEvidence = Extract<
  CoreSearchCoverageValidation,
  { readonly coveredChangeKeys?: never; readonly kind: 'activate' }
>;
type CheckpointEvidence = Extract<CoreSearchCoverageValidation, { readonly kind: 'checkpoint' }>;
type Interval = Pick<CoreSearchCoveredActivation, 'coveredChangeKeys' | 'coveredInvalidationRevision'>;
type HalfInterval = Omit<OrdinaryEvidence, keyof Interval> & Pick<Interval, 'coveredChangeKeys'>;
type CheckpointWithInterval = Omit<CheckpointEvidence, keyof Interval> & Interval;

describe('in-memory Core Search catch-up', () => {
  it.effect('keeps the previous generation readable while validating a covered change', () =>
    Effect.gen(function* atomicallyPublishes() {
      const started = yield* Deferred.make<null>();
      const resume = yield* Deferred.make<null>();
      const search = yield* stores((proof) =>
        proof.kind === 'checkpoint'
          ? Deferred.succeed(started, null).pipe(Effect.andThen(Deferred.await(resume)))
          : Effect.void,
      );
      yield* bootstrap(search);
      const pending = yield* search.catchUpStore.applyCoveredChange(covered(), worker).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      expect(yield* read(search)).toEqual([shelf.ref.resourceId]);
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toMatchObject({
        coveredInvalidationRevision: '0',
        invalidationRevision: '0',
      });
      yield* Deferred.succeed(resume, null);
      expect(yield* Fiber.join(pending)).toMatchObject({
        activeRevision: '2',
        coveredInvalidationRevision: '1',
        invalidationRevision: '1',
      });
      expect(yield* read(search)).toEqual([lamp.ref.resourceId, shelf.ref.resourceId]);
    }),
  );

  it.effect('rejects a mismatched covered change version without consuming its key', () =>
    Effect.gen(function* rejectsObservationMismatch() {
      const search = yield* stores();
      yield* bootstrap(search);
      const before = yield* search.projectionStore.readGenerationForWorker(unit, worker);
      const command = covered();
      yield* expectInvalid(
        search.catchUpStore.applyCoveredChange({ ...command, expectedProjectionVersion: '4' }, worker),
      );
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(before);
      expect(yield* read(search)).toEqual([shelf.ref.resourceId]);
      const committed = yield* search.catchUpStore.applyCoveredChange(
        { ...command, expectedProjectionVersion: lamp.projectionVersion },
        worker,
      );
      expect(committed).toMatchObject({ coveredInvalidationRevision: '1', invalidationRevision: '1' });
      expect(yield* read(search)).toEqual([lamp.ref.resourceId, shelf.ref.resourceId]);
    }),
  );

  it.effect('leaves no receipt or read fence on owner failure and rejects conflicting or malformed replays', () =>
    Effect.gen(function* replays() {
      const search = yield* stores((proof) =>
        proof.kind === 'checkpoint' && proof.coverage === 'rejected' ? Effect.fail(badCoverage()) : Effect.void,
      );
      yield* bootstrap(search);
      const command = covered();
      yield* expectInvalid(search.catchUpStore.applyCoveredChange({ ...command, coverage: 'rejected' }, worker));
      expect(yield* read(search)).toEqual([shelf.ref.resourceId]);
      const committed = yield* search.catchUpStore.applyCoveredChange(command, worker);
      expect(yield* search.catchUpStore.applyCoveredChange(covered(), worker)).toEqual(committed);
      yield* expectInvalid(search.catchUpStore.applyCoveredChange({ ...command, coverage: 'different' }, worker));
      const otherMutation = yield* Schema.decodeEffect(CoreSearchCoveredChangeSchema)({
        ...command,
        mutation: { document: holder, kind: 'upsert', projection },
      });
      yield* expectInvalid(search.catchUpStore.applyCoveredChange(otherMutation, worker));
      const malformed = { ...command, excess: true };
      yield* expectInvalid(search.catchUpStore.applyCoveredChange(malformed, worker));
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(committed);
    }),
  );

  it.effect(
    'requires a patch for each intervening invalidation and verifies the owner proof for the locked interval',
    () =>
      Effect.gen(function* activatesCovered() {
        const keys = [changeKey, secondKey];
        const search = yield* stores((proof) => {
          if (proof.kind !== 'activate' || proof.generationKey !== generationTwo) {
            return Effect.void;
          }
          if (proof.coveredInvalidationRevision === undefined) {
            return Effect.fail(badCoverage());
          }
          const verifiedKeys: readonly string[] = proof.coveredChangeKeys;
          const terminal: string = proof.coveredInvalidationRevision;
          return proof.expectedInvalidationRevision === '10' &&
            terminal === '12' &&
            verifiedKeys.join('/') === keys.join('/') &&
            isOwnerInterval(proof.coverage) &&
            proof.coverage.terminal === proof.coveredInvalidationRevision &&
            proof.coverage.keys.join('/') === keys.join('/')
            ? Effect.void
            : Effect.fail(badCoverage());
        });
        yield* Effect.forEach(
          Array.from({ length: 10 }, (_, offset) => offset),
          (offset) => search.projectionStore.invalidate({ ...unit, changeKey: `baseline:${offset}` }, worker),
          { concurrency: 1, discard: true },
        );
        yield* bootstrap(search, '10');
        const staged = yield* stage(search, generationTwo, '2', '1', '10');
        yield* search.catchUpStore.applyCoveredChange(covered('10'), worker);
        const patched = yield* search.catchUpStore.patchStaging(patch, worker);
        expect(patched).toMatchObject({ documentCount: 3, nextPage: 1 });
        expect(patched.digest).not.toBe(staged.expectedDigest);
        expect(yield* search.catchUpStore.patchStaging(patch, worker)).toEqual(patched);
        const excessPatch = { ...patch, excess: true };
        yield* expectInvalid(search.catchUpStore.patchStaging(excessPatch, worker));
        yield* expectInvalid(
          search.catchUpStore.patchStaging({ ...patch, documents: patch.documents.slice(0, 1) }, worker),
        );
        yield* search.projectionStore.invalidate({ ...unit, changeKey: secondKey }, worker);
        const activation = yield* Schema.decodeEffect(CoreSearchCoveredActivationSchema)({
          ...staged,
          coverage: { keys, terminal: '12' },
          coveredChangeKeys: keys,
          coveredInvalidationRevision: '12',
          expectedDigest: patched.digest,
          expectedDocumentCount: 3,
        });
        yield* expectInvalid(search.catchUpStore.activateCovered(activation, worker));
        const removal = yield* Schema.decodeEffect(CoreSearchStagingPatchSchema)({
          ...patch,
          changeKey: secondKey,
          deletes: [shelf.ref],
          documents: [],
        });
        const finalPatch = yield* search.catchUpStore.patchStaging(removal, worker);
        const ready = {
          ...activation,
          expectedDigest: finalPatch.digest,
          expectedDocumentCount: finalPatch.documentCount,
        };
        yield* expectInvalid(
          search.catchUpStore.activateCovered({ ...ready, coverage: { keys, terminal: '10' } }, worker),
        );
        yield* expectInvalid(
          search.catchUpStore.activateCovered(
            { ...ready, coveredChangeKeys: [patch.changeKey, patch.changeKey] },
            worker,
          ),
        );
        yield* expectInvalid(
          search.catchUpStore.activateCovered(
            { ...ready, coverage: { keys: [changeKey, 'catalog:other'], terminal: '12' } },
            worker,
          ),
        );
        const excessActivation = { ...ready, excess: true };
        yield* expectInvalid(search.catchUpStore.activateCovered(excessActivation, worker));
        expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toMatchObject({
          activeGenerationKey: generationOne,
          coveredInvalidationRevision: '11',
        });
        expect(yield* search.catchUpStore.activateCovered(ready, worker)).toMatchObject({
          documentCount: 2,
          generationKey: generationTwo,
          status: 'active',
        });
        expect(yield* read(search)).toEqual([holder.ref.resourceId, lamp.ref.resourceId]);
      }),
  );

  it('requires both interval fields and excludes them from checkpoint evidence', () => {
    expect(true satisfies HalfInterval extends CoreSearchCoverageValidation ? false : true).toBe(true);
    expect(true satisfies CheckpointWithInterval extends CoreSearchCoverageValidation ? false : true).toBe(true);
  });

  it.effect('rejects any late patch but promotes the same changes in ledger order', () =>
    Effect.forEach(
      [false, true],
      (inOrder) =>
        Effect.gen(function* patchInOrder() {
          const search = yield* stores();
          yield* bootstrap(search);
          const staged = yield* stage(search, generationTwo, '2', '1', '0');
          yield* search.projectionStore.invalidate({ ...unit, changeKey }, worker);
          yield* search.projectionStore.invalidate({ ...unit, changeKey: secondKey }, worker);
          const upsert = { ...patch, documents: [product(shelf.ref.resourceId, shelf.title, '3')] };
          if (inOrder) {
            yield* search.catchUpStore.patchStaging(upsert, worker);
          }
          const deleted = yield* search.catchUpStore.patchStaging(removeShelf, worker);
          const activation = activationAt(staged, deleted, [changeKey, secondKey]);
          if (inOrder) {
            expect(yield* search.catchUpStore.patchStaging(upsert, worker)).toEqual(deleted);
            yield* search.catchUpStore.activateCovered(activation, worker);
            expect(yield* read(search)).toEqual([]);
          } else {
            yield* expectInvalid(
              search.catchUpStore.patchStaging({ ...patch, deletes: [], documents: [holder] }, worker),
            );
            expect(yield* search.catchUpStore.patchStaging(removeShelf, worker)).toEqual(deleted);
            yield* expectInvalid(search.catchUpStore.activateCovered(activation, worker));
            expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toMatchObject({
              activeGenerationKey: generationOne,
            });
          }
        }),
      { discard: true },
    ),
  );

  it.effect('promotes an absent resource with its actual active delete version, not a higher global floor', () =>
    Effect.gen(function* preservesTombstone() {
      const search = yield* stores();
      yield* bootstrap(search);
      const staged = yield* stage(search, generationTwo, '2', '1', '0');
      yield* search.catchUpStore.applyCoveredChange(
        {
          ...covered(),
          changeKey: secondKey,
          mutation: { kind: 'delete', projection, projectionVersion: '5', ref: shelf.ref },
        },
        worker,
      );
      const progress = yield* search.catchUpStore.patchStaging(removeShelf, worker);
      yield* search.catchUpStore.activateCovered(activationAt(staged, progress, [secondKey]), worker);
      const current = yield* search.projectionStore.readGenerationForWorker(unit, worker);
      const update = {
        ...covered(current.invalidationRevision),
        expectedActiveRevision: current.activeRevision,
      };
      yield* expectInvalid(
        search.catchUpStore.applyCoveredChange(
          {
            ...update,
            mutation: { document: product(shelf.ref.resourceId, shelf.title, '4'), kind: 'upsert', projection },
          },
          worker,
        ),
      );
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(current);
      expect(yield* read(search)).toEqual([]);
      yield* search.catchUpStore.applyCoveredChange(
        {
          ...update,
          mutation: { document: holder, kind: 'upsert', projection },
        },
        worker,
      );
      expect(yield* read(search)).toEqual([holder.ref.resourceId]);
    }),
  );

  it.effect('checks the active storefront even when a fresh covered key has no index write', () =>
    Effect.gen(function* noWriteBinding() {
      let resolvedScope = lexicalScope;
      const search = yield* stores(undefined, () => resolvedScope);
      yield* bootstrap(search);
      const first = covered();
      const before = yield* search.catchUpStore.applyCoveredChange(first, worker);
      const fresh = {
        ...first,
        changeKey: secondKey,
        expectedActiveRevision: before.activeRevision,
        expectedInvalidationRevision: before.invalidationRevision,
      };
      resolvedScope = otherLexicalScope;
      expect(yield* search.catchUpStore.applyCoveredChange(first, worker)).toEqual(before);
      yield* expectInvalid(search.catchUpStore.applyCoveredChange(fresh, worker));
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(before);
      resolvedScope = lexicalScope;
      const after = yield* search.catchUpStore.applyCoveredChange(fresh, worker);
      const nextInvalidationRevision = (BigInt(before.invalidationRevision) + 1n).toString();
      expect(after).toEqual({
        ...before,
        coveredInvalidationRevision: nextInvalidationRevision,
        invalidationRevision: nextInvalidationRevision,
      });
    }),
  );

  it.effect('rejects covered promotion that would replace a persisted live document with an older one', () =>
    Effect.gen(function* preventsVersionRegression() {
      const search = yield* stores();
      yield* bootstrap(search);
      const staged = yield* stage(search, generationTwo, '2', '1', '0');
      const current = yield* search.catchUpStore.applyCoveredChange(
        {
          ...covered(),
          mutation: { document: product(lamp.ref.resourceId, lamp.title, '5'), kind: 'upsert', projection },
        },
        worker,
      );
      const progress = yield* search.catchUpStore.patchStaging({ ...patch, documents: [lamp] }, worker);
      const before = yield* search.projectionStore.readGenerationForWorker(unit, worker);
      const hits = yield* read(search);
      yield* expectInvalid(search.catchUpStore.activateCovered(activationAt(staged, progress, [changeKey]), worker));
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(before);
      expect(yield* read(search)).toEqual(hits);
      expect(yield* retire(search)).toEqual({ deletedRows: 0, done: true });
      yield* expectInvalid(
        search.catchUpStore.applyCoveredChange(
          {
            ...covered(current.invalidationRevision),
            changeKey: secondKey,
            expectedActiveRevision: current.activeRevision,
            mutation: { document: product(lamp.ref.resourceId, lamp.title, '4'), kind: 'upsert', projection },
          },
          worker,
        ),
      );
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(before);
    }),
  );

  it.effect('preserves equal-version content across covered promotion, including deletes', () =>
    Effect.forEach(
      ['deleted', 'different', 'equivalent'] as const,
      (scenario) =>
        Effect.gen(function* preservesContent() {
          const keys = [secondKey];
          const ownerProof = { keys, terminal: '1' };
          const search = yield* stores((proof) => {
            if (proof.kind !== 'activate' || proof.coveredChangeKeys === undefined) {
              return Effect.void;
            }
            return proof.expectedInvalidationRevision === '0' &&
              proof.coveredInvalidationRevision === ownerProof.terminal &&
              proof.coveredChangeKeys.join('/') === keys.join('/') &&
              isOwnerInterval(proof.coverage) &&
              proof.coverage.terminal === ownerProof.terminal &&
              proof.coverage.keys.join('/') === keys.join('/')
              ? Effect.void
              : Effect.fail(badCoverage());
          });
          yield* bootstrap(search);
          expect(yield* read(search)).toEqual([shelf.ref.resourceId]);
          const staged = yield* stage(search, generationTwo, '2', '1', '0');
          const live = product(shelf.ref.resourceId, shelf.title, '5');
          const before = yield* search.catchUpStore.applyCoveredChange(
            {
              ...covered(),
              changeKey: secondKey,
              mutation:
                scenario === 'deleted'
                  ? { kind: 'delete', projection, projectionVersion: live.projectionVersion, ref: live.ref }
                  : { document: live, kind: 'upsert', projection },
            },
            worker,
          );
          const replacement = product(live.ref.resourceId, scenario === 'different' ? lamp.title : live.title, '5');
          const progress = yield* search.catchUpStore.patchStaging(
            { ...patch, changeKey: secondKey, documents: [replacement] },
            worker,
          );
          const activation = { ...activationAt(staged, progress, keys), coverage: ownerProof };
          if (scenario === 'equivalent') {
            expect(yield* search.catchUpStore.activateCovered(activation, worker)).toMatchObject({
              generationKey: generationTwo,
              status: 'active',
            });
          } else {
            yield* expectInvalid(search.catchUpStore.activateCovered(activation, worker));
            expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toMatchObject({
              activeGenerationKey: before.activeGenerationKey,
              activeRevision: before.activeRevision,
              coveredInvalidationRevision: before.coveredInvalidationRevision,
              invalidationRevision: before.invalidationRevision,
            });
          }
          expect(yield* read(search)).toEqual(scenario === 'deleted' ? [] : [shelf.ref.resourceId]);
        }),
      { discard: true },
    ),
  );

  it.effect('validates missing interval receipts at the owner boundary before preparing an index', () =>
    Effect.gen(function* ownerBoundary() {
      const registrations = [registrationOf(() => Effect.void)];
      const owner = makeInMemoryCoreSearchProjectionStore(registrations);
      const search = yield* makeInMemoryCoreSearchCatchUp(registrations).pipe(
        Effect.provideService(CoreSearchProjectionStore, owner),
      );
      yield* bootstrap(search);
      const staged = yield* stage(search, generationTwo, '2', '1', '0');
      yield* owner.invalidate({ ...unit, changeKey }, worker);
      const before = yield* owner.readGenerationForWorker(unit, worker);
      let prepared = 0;
      yield* owner.withCatchUpTransitions((transitions) =>
        expectInvalid(
          transitions.activateCovered(
            Schema.decodeSync(CoreSearchCoveredActivationSchema)({
              ...staged,
              coveredChangeKeys: [changeKey],
              coveredInvalidationRevision: '1',
            }),
            worker,
            () => {
              prepared += 1;
              return Result.succeed(() => {
                prepared += 1;
              });
            },
            () => Result.succeed(true),
          ),
        ),
      );
      expect(prepared).toBe(0);
      expect(yield* owner.readGenerationForWorker(unit, worker)).toEqual(before);
      yield* expectInvalid(
        makeInMemoryCoreSearchCatchUp(registrations).pipe(
          Effect.provideService(CoreSearchProjectionStore, search.projectionStore),
        ),
      );
    }),
  );

  it.effect('checks the storefront pin for new patches, promotion and exact activation retries', () =>
    Effect.gen(function* pinAndReplay() {
      let resolvedScope = lexicalScope;
      const search = yield* stores(undefined, () => resolvedScope);
      yield* bootstrap(search);
      const staged = yield* stage(search, generationTwo, '2', '1', '0');
      yield* search.catchUpStore.applyCoveredChange(covered(), worker);
      const unpatched = yield* search.projectionStore.readGenerationForWorker(unit, worker);
      resolvedScope = otherLexicalScope;
      yield* expectInvalid(search.catchUpStore.patchStaging(patch, worker));
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(unpatched);
      resolvedScope = lexicalScope;
      const progress = yield* search.catchUpStore.patchStaging(patch, worker);
      expect(progress.documentCount).toBe(3);
      const activation = activationAt(staged, progress, [changeKey]);
      const before = yield* search.projectionStore.readGenerationForWorker(unit, worker);
      resolvedScope = otherLexicalScope;
      yield* expectInvalid(search.catchUpStore.activateCovered(activation, worker));
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(before);
      expect(yield* retire(search)).toEqual({ deletedRows: 0, done: true });
      resolvedScope = lexicalScope;
      const promoted = yield* search.catchUpStore.activateCovered(activation, worker);
      const committed = yield* search.projectionStore.readGenerationForWorker(unit, worker);
      const hits = yield* read(search);
      expect(hits).toHaveLength(3);
      expect((yield* retire(search)).deletedRows).toBeGreaterThan(0);
      expect(yield* search.catchUpStore.activateCovered(activation, worker)).toEqual(promoted);
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(committed);
      expect(yield* read(search)).toEqual(hits);
      expect(yield* retire(search)).toEqual({ deletedRows: 0, done: true });
      yield* expectInvalid(
        search.catchUpStore.activateCovered({ ...activation, coverage: { kind: 'changed' } }, worker),
      );
      yield* expectInvalid(
        search.catchUpStore.activateCovered({ ...activation, coveredChangeKeys: [secondKey] }, worker),
      );
      resolvedScope = otherLexicalScope;
      yield* expectInvalid(search.catchUpStore.activateCovered(activation, worker));
      resolvedScope = lexicalScope;
      const next = yield* stage(
        search,
        '20000000-0000-4000-8000-000000000003',
        '6',
        committed.activeRevision,
        committed.invalidationRevision,
      );
      expect(yield* search.catchUpStore.activateCovered(activation, worker)).toEqual(promoted);
      yield* search.projectionStore.rebuildGeneration(next, worker);
      yield* expectInvalid(search.catchUpStore.activateCovered(activation, worker));
    }),
  );

  it.effect('caps distinct staging receipts without blocking an exact replay at the limit', () =>
    Effect.gen(function* receiptLimit() {
      const registrations = [registrationOf(() => Effect.void)];
      const owner = makeInMemoryCoreSearchProjectionStore(registrations);
      const search = yield* makeInMemoryCoreSearchCatchUp(registrations).pipe(
        Effect.provideService(CoreSearchProjectionStore, owner),
      );
      yield* bootstrap(search);
      yield* stage(search, generationTwo, '2', '1', '0');
      const record = (offset: number) =>
        owner.invalidate({ ...unit, changeKey: noCountPatch(offset).changeKey }, worker);
      const offsets = Array.from({ length: CORE_SEARCH_MAX_COVERED_CHANGE_KEYS }, (_, offset) => offset);
      const committed = yield* Effect.forEach((offset: number) =>
        record(offset).pipe(Effect.andThen(search.catchUpStore.patchStaging(noCountPatch(offset), worker))),
      )(offsets);
      const atLimit = committed.at(-1);
      expect(atLimit).toMatchObject({ documentCount: 1 });
      expect(yield* search.catchUpStore.patchStaging(noCountPatch(0), worker)).toEqual(atLimit);
      yield* record(offsets.length);
      const overflow = { ...noCountPatch(offsets.length), documents: [lamp] };
      const before = yield* owner.readGenerationForWorker(unit, worker);
      let prepared = 0;
      yield* owner.withCatchUpTransitions((transitions) =>
        expectInvalid(
          transitions.patchStaging(overflow, worker, () => {
            prepared += 1;
            return Result.succeed(() => {
              prepared += 1;
            });
          }),
        ),
      );
      expect(prepared).toBe(0);
      yield* expectInvalid(search.catchUpStore.patchStaging(overflow, worker));
      expect(yield* owner.readGenerationForWorker(unit, worker)).toEqual(before);
      expect(yield* search.catchUpStore.patchStaging(noCountPatch(0), worker)).toEqual(atLimit);
    }),
  );

  it.effect('promotes equal content at an equal version written under another compatible profile', () =>
    Effect.forEach(
      ['100', '200'],
      (stagedPrice) =>
        Effect.gen(function* comparesContent() {
          const profileP = pricedProfile('A');
          const profileQ = pricedProfile('B');
          expect(coreSearchStructuredProfileFingerprint(profileP)).not.toBe(
            coreSearchStructuredProfileFingerprint(profileQ),
          );
          let current = profileP;
          const search = yield* switchingStores(() => current);
          yield* bootstrap(search);
          current = profileQ;
          const staged = yield* stage(search, generationTwo, '2', '1', '0');
          current = profileP;
          yield* search.catchUpStore.applyCoveredChange(
            { ...covered(), mutation: { document: priced('100'), kind: 'upsert', projection } },
            worker,
          );
          current = profileQ;
          const progress = yield* search.catchUpStore.patchStaging(
            { ...patch, documents: [priced(stagedPrice)] },
            worker,
          );
          const activation = activationAt(staged, progress, [changeKey]);
          if (stagedPrice === '100') {
            expect(yield* search.catchUpStore.activateCovered(activation, worker)).toMatchObject({
              generationKey: generationTwo,
              status: 'active',
            });
          } else {
            expect(yield* Effect.flip(search.catchUpStore.activateCovered(activation, worker))).toMatchObject({
              reason: 'Core Search covered promotion would change content at a persisted resource version',
            });
          }
        }),
      { discard: true },
    ),
  );

  it.effect('resolves the lexicon of a structured staged generation for a delete-only patch', () =>
    Effect.gen(function* deleteNeedsLexicon() {
      let resolved: MorphologyLexicon | null = lexicon;
      const search = yield* switchingStores(
        () => morphologyProfile,
        () => resolved,
      );
      yield* bootstrap(search);
      yield* stage(search, generationTwo, '2', '1', '0');
      yield* search.projectionStore.invalidate({ ...unit, changeKey: secondKey }, worker);
      const before = yield* search.projectionStore.readGenerationForWorker(unit, worker);
      resolved = null;
      expect(yield* Effect.flip(search.catchUpStore.patchStaging(removeShelf, worker))).toBeInstanceOf(
        CoreSearchProjectionUnavailable,
      );
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(before);
      resolved = lexicon;
      expect(yield* search.catchUpStore.patchStaging(removeShelf, worker)).toMatchObject({ documentCount: 0 });
    }),
  );

  it.effect('commits an unchanged covered upsert without a lexicon', () =>
    Effect.gen(function* unchangedWithoutLexicon() {
      let resolved: MorphologyLexicon | null = lexicon;
      const search = yield* switchingStores(
        () => morphologyProfile,
        () => resolved,
      );
      yield* bootstrap(search);
      const first = yield* search.catchUpStore.applyCoveredChange(covered(), worker);
      resolved = null;
      const fresh = {
        ...covered(first.invalidationRevision),
        changeKey: secondKey,
        expectedActiveRevision: first.activeRevision,
      };
      const unchanged = yield* search.catchUpStore.applyCoveredChange(fresh, worker);
      const nextInvalidationRevision = (BigInt(first.invalidationRevision) + 1n).toString();
      expect(unchanged).toEqual({
        ...first,
        coveredInvalidationRevision: nextInvalidationRevision,
        invalidationRevision: nextInvalidationRevision,
      });
      yield* expectInvalid(
        search.catchUpStore.applyCoveredChange(
          {
            ...fresh,
            changeKey: parseKey('catalog:product-renamed'),
            expectedInvalidationRevision: unchanged.invalidationRevision,
            mutation: {
              document: product(lamp.ref.resourceId, 'Lampička', lamp.projectionVersion),
              kind: 'upsert',
              projection,
            },
          },
          worker,
        ),
      );
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker)).toEqual(unchanged);
    }),
  );
});
