import { makeInMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import { Context, Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  CoreSearchCatchUpStore,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '../../src/search/catch-up/contracts.ts';
import type { CoreSearchCatchUpStoreService } from '../../src/search/catch-up/contracts.ts';
import { makeCoreSearchCatchUpLive } from '../../src/search/catch-up/live.ts';
import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import { CoreSearchChangeKeySchema, makeInMemoryCoreSearchProjectionStore } from '../../src/search/projection.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
import { makeInMemoryCoreSearchCatchUp } from '../../src/testing/search-catch-up-in-memory.ts';
import { makeTestDatabaseFromClient } from '../support/database.ts';
import { installSearchTestAuthority } from '../support/search-authority.ts';
import {
  generationOne,
  generationOps,
  generationThree,
  generationTwo,
  price,
  structuredFixture,
  structuredTestLayer,
} from '../support/structured-fixtures.ts';
import type { StructuredFixture } from '../support/structured-fixtures.ts';

const fixtureEffect = Effect.fn('CatchUpIntegration.fixture')(function* catchUpFixture() {
  const live: CoreSearchCatchUpStoreService[] = [];
  const memory: Store[] = [];
  const fixture = yield* structuredFixture({
    makeCoreSearchProjectionStoreLive: (registrations) =>
      Layer.effectContext(
        Layer.build(
          Layer.merge(makeCoreSearchProjectionStoreLive(registrations), makeCoreSearchCatchUpLive(registrations)),
        ).pipe(Effect.tap((services) => Effect.sync(() => live.push(Context.get(services, CoreSearchCatchUpStore))))),
      ),
    makeCoreSearchStructuredStoreLive,
    makeInMemoryCoreSearchProjectionStore,
    makeInMemoryCoreSearchStructuredSearch: (registrations) =>
      makeInMemoryCoreSearchCatchUp(registrations).pipe(
        Effect.tap((stores) => Effect.sync(() => memory.push(stores))),
        Effect.orDie,
        Effect.andThen(makeInMemoryCoreSearchStructuredSearch(registrations)),
      ),
    makeTestDatabaseFromClient,
  });
  return { fixture, live: live.at(-1), memory: memory.at(-1) };
});

type Store = StructuredFixture['postgres'] & { readonly catchUpStore: CoreSearchCatchUpStoreService };
const compare =
  (live: Store, memory: Store) =>
  <A, E>(run: (store: Store) => Effect.Effect<A, E>) =>
    Effect.gen(function* compareResult() {
      const postgres = yield* run(live);
      expect(postgres).toEqual(yield* run(memory));
      return postgres;
    });
const failure = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  Effect.flip(Effect.asVoid(effect)).pipe(Effect.map(({ _tag }) => _tag));
const invalid = 'CoreSearchProjectionInvalid';
const firstKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:first');
const secondKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:second');
const thirdKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:third');
const fourthKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:fourth');
const fifthKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:fifth');
const sixthKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:sixth');
const coverage = { basis: 'owner-current' };

const exerciseChanges = Effect.fn('CatchUpIntegration.changes')(function* exerciseChanges(
  fixture: StructuredFixture,
  both: ReturnType<typeof compare>,
) {
  const { context, product, unit } = fixture;
  const original = product('original', 'Original');
  const initial = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationOne);
  yield* both((store) => initial(store).begin('1'));
  const page = yield* both((store) => initial(store).stage([original]));
  yield* both((store) => initial(store).activate(page));
  const added = product('added', 'Added', {}, '2');
  const upsert = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
    changeKey: firstKey,
    coverage,
    expectedActiveRevision: '1',
    expectedInvalidationRevision: '0',
    mutation: { document: added, kind: 'upsert', projection: unit.projection },
  });
  const apply =
    (command: typeof upsert) =>
    ({ catchUpStore }: Store) =>
      catchUpStore.applyCoveredChange(command, context);
  yield* both(apply(upsert));
  yield* both(apply(upsert));
  const remove = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
    ...upsert,
    changeKey: secondKey,
    expectedActiveRevision: '2',
    expectedInvalidationRevision: '1',
    mutation: { kind: 'delete', projection: unit.projection, projectionVersion: '3', ref: added.ref },
  });
  yield* both(apply(remove));
  yield* both(apply(remove));
  expect(yield* both((store) => failure(apply({ ...remove, changeKey: firstKey })(store)))).toBe(invalid);
  expect(yield* both((store) => failure(apply({ ...remove, changeKey: thirdKey })(store)))).toBe(invalid);
  return original;
});

const exercisePromotion = Effect.fn('CatchUpIntegration.promotion')(function* exercisePromotion(
  fixture: StructuredFixture,
  both: ReturnType<typeof compare>,
  original: ReturnType<StructuredFixture['product']>,
) {
  const { context, product, unit } = fixture;
  const staged = ({ projectionStore }: Store) =>
    generationOps(fixture, projectionStore, generationTwo, { active: '3', invalidation: '2' });
  yield* both((store) => staged(store).begin('4'));
  yield* both((store) => staged(store).stage([original]));
  const invalidate =
    (changeKey: typeof thirdKey) =>
    ({ projectionStore }: Store) =>
      projectionStore.invalidate({ ...unit, changeKey }, context);
  yield* both(invalidate(thirdKey));
  yield* both(invalidate(fourthKey));
  expect(yield* both((store) => failure(staged(store).stage([original])))).toBe(invalid);
  const patch = yield* Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
    ...unit,
    changeKey: thirdKey,
    deletes: [],
    documents: [product('promoted', 'Promoted', {}, '5')],
    generationKey: generationTwo,
    kind: 'patch',
  });
  const later = yield* Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
    ...patch,
    changeKey: fourthKey,
    deletes: [original.ref],
    documents: [],
  });
  const apply =
    (command: typeof patch) =>
    ({ catchUpStore }: Store) =>
      catchUpStore.patchStaging(command, context);
  const read = ({ projectionStore }: Store) => projectionStore.readGeneration(unit, fixture.scope);
  const before = yield* both(read);
  const wrongUnit = { ...unit, projection: { ...unit.projection, sliceKey: 'other-store/cs' } };
  const checkMissing = (changeKey: typeof thirdKey) => both((store) => failure(apply({ ...patch, changeKey })(store)));
  expect(yield* checkMissing(fifthKey)).toBe(invalid);
  yield* both(({ projectionStore }) => projectionStore.invalidate({ ...wrongUnit, changeKey: firstKey }, context));
  yield* both(({ projectionStore }) => projectionStore.invalidate({ ...wrongUnit, changeKey: secondKey }, context));
  expect(
    yield* both(({ projectionStore }) => projectionStore.invalidate({ ...wrongUnit, changeKey: fifthKey }, context)),
  ).toEqual({ invalidationRevision: '3' });
  expect(yield* checkMissing(fifthKey)).toBe(invalid);
  expect(yield* checkMissing(secondKey)).toBe(invalid);
  expect(yield* both(read)).toEqual(before);
  yield* both(apply(patch));
  const progress = yield* both(apply(later));
  yield* both(apply(patch));
  const command = yield* Schema.decodeUnknownEffect(CoreSearchCoveredActivationSchema)({
    ...unit,
    coverage,
    coveredChangeKeys: [thirdKey, fourthKey],
    coveredInvalidationRevision: '4',
    expectedActiveRevision: '3',
    expectedDigest: progress.digest,
    expectedDocumentCount: progress.documentCount,
    expectedInvalidationRevision: '2',
    generationKey: generationTwo,
    kind: 'activate',
  });
  const activate = ({ catchUpStore }: Store) => catchUpStore.activateCovered(command, context);
  yield* both(activate);
  yield* both(activate);
  const hits = yield* both(({ structuredStore }) =>
    structuredStore
      .queryPage(fixture.requestOf(), fixture.scope)
      .pipe(Effect.map((page) => page.hits.map(({ document }) => document))),
  );
  expect(hits.map(({ ref }) => ref.resourceId)).toEqual(['promoted']);
  const next = ({ projectionStore }: Store) =>
    generationOps(fixture, projectionStore, generationThree, { active: '4', invalidation: '4' });
  yield* both((store) => next(store).begin('6'));
  yield* both((store) => next(store).stage([original]));
  yield* both(activate);
  yield* both(invalidate(fifthKey));
  yield* both(invalidate(sixthKey));
  const latePatch = yield* Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
    ...later,
    changeKey: sixthKey,
    generationKey: generationThree,
  });
  const unpatched = yield* both(apply(latePatch));
  expect(yield* both((store) => failure(apply({ ...latePatch, changeKey: fifthKey })(store)))).toBe(invalid);
  expect(
    yield* both(({ catchUpStore }) =>
      failure(
        catchUpStore.activateCovered(
          {
            ...command,
            coveredChangeKeys: [fifthKey, sixthKey],
            coveredInvalidationRevision: '6',
            expectedActiveRevision: '4',
            expectedDigest: unpatched.digest,
            expectedDocumentCount: 0,
            expectedInvalidationRevision: '4',
            generationKey: unpatched.generationKey,
          },
          context,
        ),
      ),
    ),
  ).toBe(invalid);
});

const rejectStructuredVersionConflict = Effect.fn('CatchUpIntegration.structuredVersionConflict')(
  function* rejectStructuredVersionConflict(fixture: StructuredFixture, both: ReturnType<typeof compare>) {
    const { context, product, unit } = fixture;
    const withPrice = (value: string) =>
      product(
        'priced',
        'Priced product',
        {
          metrics: [{ key: price, value: { kind: 'known', value } }],
        },
        '5',
      );
    const original = product('original', 'Original');
    const initial = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationOne);
    yield* both((store) => initial(store).begin('1'));
    const page = yield* both((store) => initial(store).stage([original]));
    yield* both((store) => initial(store).activate(page));
    const next = ({ projectionStore }: Store) =>
      generationOps(fixture, projectionStore, generationTwo, { active: '1', invalidation: '0' });
    yield* both((store) => next(store).begin('4'));
    yield* both((store) => next(store).stage([original]));
    const change = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
      changeKey: firstKey,
      coverage,
      expectedActiveRevision: '1',
      expectedInvalidationRevision: '0',
      mutation: { document: withPrice('100'), kind: 'upsert', projection: unit.projection },
    });
    yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(change, context));
    const patch = yield* Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
      ...unit,
      changeKey: firstKey,
      deletes: [],
      documents: [withPrice('200')],
      generationKey: generationTwo,
      kind: 'patch',
    });
    const read = ({ projectionStore }: Store) => projectionStore.readGeneration(unit, fixture.scope);
    const before = yield* both(read);
    const members = Array.from({ length: 1000 }, (_, i) => ({
      facets: [],
      fields: [{ role: 'variant-label', text: 'Variant' }],
      key: `variant-${i}`,
      metrics: [],
    }));
    const oversized = yield* Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
      ...patch,
      documents: Array.from({ length: 21 }, (_, i) => product(`oversized-${i}`, 'Oversized', { members }, '5')),
    });
    expect(yield* both(({ catchUpStore }) => failure(catchUpStore.patchStaging(oversized, context)))).toBe(invalid);
    expect(yield* both(read)).toEqual(before);
    const progress = yield* both(({ catchUpStore }) => catchUpStore.patchStaging(patch, context));
    const command = yield* Schema.decodeUnknownEffect(CoreSearchCoveredActivationSchema)({
      ...unit,
      coverage,
      coveredChangeKeys: [firstKey],
      coveredInvalidationRevision: '1',
      expectedActiveRevision: '1',
      expectedDigest: progress.digest,
      expectedDocumentCount: progress.documentCount,
      expectedInvalidationRevision: '0',
      generationKey: generationTwo,
      kind: 'activate',
    });
    const state = yield* both(read);
    expect(yield* both(({ catchUpStore }) => failure(catchUpStore.activateCovered(command, context)))).toBe(invalid);
    expect(state.activeGenerationKey).toBe(generationOne);
    expect(yield* both(read)).toEqual(state);
  },
);

it.layer(structuredTestLayer, { excludeTestServices: true })('catch-up PostgreSQL differential', (suite) => {
  suite.effect('matches memory on covered changes, patch receipts and published structured documents', () =>
    Effect.gen(function* compareCatchUpStores() {
      yield* installSearchTestAuthority();
      const { fixture, live, memory } = yield* fixtureEffect();
      expect(live).toBeDefined();
      expect(memory).toBeDefined();
      if (live !== undefined && memory !== undefined) {
        const both = compare({ ...fixture.postgres, catchUpStore: live }, memory);
        const original = yield* exerciseChanges(fixture, both);
        yield* exercisePromotion(fixture, both, original);
      }
    }),
  );
  suite.effect('does not publish a changed structured price at the same technical version', () =>
    Effect.gen(function* verifyConflict() {
      yield* installSearchTestAuthority();
      const { fixture, live, memory } = yield* fixtureEffect();
      expect(live).toBeDefined();
      expect(memory).toBeDefined();
      if (live !== undefined && memory !== undefined) {
        yield* rejectStructuredVersionConflict(fixture, compare({ ...fixture.postgres, catchUpStore: live }, memory));
      }
    }),
  );
});
