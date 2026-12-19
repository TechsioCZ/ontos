import { makeInMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import { Context, DateTime, Effect, Layer, Schema, Struct } from 'effect';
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
import {
  CoreSearchChangeKeySchema,
  CoreSearchQuerySchema,
  CoreSearchProjectionStore,
  makeInMemoryCoreSearchProjectionStore,
} from '../../src/search/projection.ts';
import { CoreSearchResourceIdSchema } from '../../src/search/structured/contracts.ts';
import type { CoreSearchStructuredPage } from '../../src/search/structured/contracts.ts';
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

const projectionRegistrations = (
  registrations: NonNullable<Parameters<typeof makeInMemoryCoreSearchProjectionStore>[0]>,
  unstructured: boolean,
) => (unstructured ? registrations.map(({ structured: _structured, ...registration }) => registration) : registrations);

const fixtureEffect = Effect.fn('CatchUpIntegration.fixture')(function* catchUpFixture(unstructured: boolean) {
  const live: CoreSearchCatchUpStoreService[] = [];
  const memory: Store[] = [];
  const ownerRegistrations: NonNullable<Parameters<typeof makeInMemoryCoreSearchProjectionStore>[0]>[] = [];
  const fixture = yield* structuredFixture({
    makeCoreSearchProjectionStoreLive: (input) => {
      const registrations = projectionRegistrations(input, unstructured);
      return makeCoreSearchProjectionStoreLive(registrations).pipe(
        Layer.merge(makeCoreSearchCatchUpLive(registrations)),
        Layer.build,
        Effect.tap((services) => Effect.sync(() => live.push(Context.get(services, CoreSearchCatchUpStore)))),
        Layer.effectContext,
      );
    },
    makeCoreSearchStructuredStoreLive,
    makeInMemoryCoreSearchProjectionStore: (registrations) =>
      makeInMemoryCoreSearchProjectionStore(projectionRegistrations(registrations ?? [], unstructured)),
    makeInMemoryCoreSearchStructuredSearch: (registrations) => {
      const bindings = projectionRegistrations(registrations, unstructured);
      ownerRegistrations.push(bindings);
      return makeInMemoryCoreSearchCatchUp(bindings).pipe(
        Effect.tap((stores) => Effect.sync(() => memory.push(stores))),
        Effect.orDie,
        Effect.andThen(makeInMemoryCoreSearchStructuredSearch(registrations)),
      );
    },
    makeTestDatabaseFromClient,
  });
  const registrations = ownerRegistrations.at(-1);
  const clean =
    unstructured && registrations !== undefined
      ? yield* makeInMemoryCoreSearchCatchUp(registrations).pipe(
          Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
          Effect.orDie,
        )
      : undefined;
  return { clean, fixture, live: live.at(-1), memory: memory.at(-1) };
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
  effect.pipe(
    Effect.asVoid,
    Effect.flip,
    Effect.map(({ _tag }) => _tag),
  );
const invalid = 'CoreSearchProjectionInvalid';
const firstKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:first');
const secondKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:second');
const thirdKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:third');
const fourthKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:fourth');
const fifthKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:fifth');
const sixthKey = Schema.decodeUnknownSync(CoreSearchChangeKeySchema)('catch-up:sixth');
const coverage = { basis: 'owner-current' };
const laterCoverage = { basis: 'owner-later' };
// Scope IDs and row handles are allocated by each store, so only their local identity can be compared.
const comparable = ({ basis, hits, next, ...page }: CoreSearchStructuredPage) => ({
  ...page,
  basis: { ...basis, scopeId: 'local' },
  hits: hits.map((hit) => Struct.omit(hit, ['key'])),
  next: next === undefined ? undefined : { ...Struct.omit(next, ['key']), scopeId: 'local' },
});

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
    mutations: [{ document: added, kind: 'upsert', projection: unit.projection }],
  });
  const apply =
    (command: typeof upsert) =>
    ({ catchUpStore }: Store) =>
      catchUpStore.applyCoveredChange(command, context);
  expect(
    yield* both((store) =>
      failure(apply({ ...upsert, coverage: { at: DateTime.toDateUtc(DateTime.makeUnsafe(1)) } })(store)),
    ),
  ).toBe(invalid);
  yield* both(apply(upsert));
  yield* both(apply(upsert));
  expect(yield* both((store) => failure(apply({ ...upsert, coverage: laterCoverage })(store)))).toBe(invalid);
  const remove = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
    ...upsert,
    changeKey: secondKey,
    expectedActiveRevision: '2',
    expectedInvalidationRevision: '1',
    mutations: [{ kind: 'delete', projection: unit.projection, projectionVersion: '3', ref: added.ref }],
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
  expect(
    yield* both(({ catchUpStore }) =>
      failure(catchUpStore.activateCovered({ ...command, coverage: laterCoverage }, context)),
    ),
  ).toBe(invalid);
  const page = yield* both(({ structuredStore }) =>
    structuredStore.queryPage(fixture.requestOf(), fixture.scope).pipe(Effect.map(comparable)),
  );
  expect(page.hits.map(({ document }) => document.ref.resourceId)).toEqual(['promoted']);
  expect(page.total).toBe(1);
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
      mutations: [{ document: withPrice('100'), kind: 'upsert', projection: unit.projection }],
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

/**
 * A generation begun again keeps the resident rows of its earlier begin. A patch counts its
 * manifest, not those rows, and the covered activation refuses the generation in both stores.
 */
const rejectResidentRows = Effect.fn('CatchUpIntegration.residentRows')(function* rejectResidentRows(
  fixture: StructuredFixture,
  both: ReturnType<typeof compare>,
) {
  const { context, product, unit } = fixture;
  const original = product('original', 'Original');
  const initial = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationOne);
  yield* both((store) => initial(store).begin('1'));
  const page = yield* both((store) => initial(store).stage([original]));
  yield* both((store) => initial(store).activate(page));
  const fence = { active: '1', invalidation: '0' };
  const resident = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationTwo, fence);
  const superseding = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationThree, fence);
  yield* both((store) => resident(store).begin('4'));
  yield* both((store) => resident(store).stage([product('resident-a', 'Resident A')]));
  yield* both((store) => superseding(store).begin('5'));
  yield* both(({ projectionStore }) =>
    projectionStore.rebuildGeneration(
      {
        ...unit,
        expectedActiveRevision: fence.active,
        expectedDocumentCount: 1,
        expectedInvalidationRevision: fence.invalidation,
        generationKey: generationTwo,
        kind: 'begin',
        rebuildVersion: '6',
      },
      context,
    ),
  );
  yield* both((store) => resident(store).stage([product('staged-b', 'Staged B')]));
  yield* both(({ projectionStore }) => projectionStore.invalidate({ ...unit, changeKey: firstKey }, context));
  const patch = yield* Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
    ...unit,
    changeKey: firstKey,
    deletes: [],
    documents: [product('patched-c', 'Patched C', {}, '7')],
    generationKey: generationTwo,
    kind: 'patch',
  });
  const progress = yield* both(({ catchUpStore }) => catchUpStore.patchStaging(patch, context));
  expect(progress.documentCount).toBe(2);
  const command = yield* Schema.decodeUnknownEffect(CoreSearchCoveredActivationSchema)({
    ...unit,
    coverage,
    coveredChangeKeys: [firstKey],
    coveredInvalidationRevision: '1',
    expectedActiveRevision: fence.active,
    expectedDigest: progress.digest,
    expectedDocumentCount: progress.documentCount,
    expectedInvalidationRevision: fence.invalidation,
    generationKey: generationTwo,
    kind: 'activate',
  });
  const read = ({ projectionStore }: Store) => projectionStore.readGeneration(unit, fixture.scope);
  const before = yield* both(read);
  expect(yield* both(({ catchUpStore }) => failure(catchUpStore.activateCovered(command, context)))).toBe(invalid);
  expect(yield* both(read)).toEqual(before);
  expect(before.activeGenerationKey).toBe(generationOne);
});

const readServing = Effect.fn('CatchUpIntegration.readServing')(function* readServing(fixture: StructuredFixture) {
  const query = yield* Schema.decodeUnknownEffect(CoreSearchQuerySchema)({
    ...fixture.unit,
    includeArchived: false,
    mode: 'browse',
    query: '',
  });
  return ({ projectionStore }: Store) => projectionStore.queryCandidates(query, fixture.scope);
});

const unstructuredProduct = (fixture: StructuredFixture, id: string, version: string) => {
  const { structured: _structured, ...document } = fixture.product(id, id, {}, version);
  return document;
};

const stageUnstructured = (
  { context, unit }: StructuredFixture,
  { projectionStore }: Store,
  generationKey: string,
  documents: readonly ReturnType<typeof unstructuredProduct>[],
) => projectionStore.rebuildGeneration({ ...unit, documents, generationKey, kind: 'stage', page: 0 }, context);

const advanceResidentTombstone = Effect.fn('CatchUpIntegration.advanceResidentTombstone')(
  function* advanceResidentTombstone(fixture: StructuredFixture, both: ReturnType<typeof compare>) {
    const { context, unit } = fixture;
    const x = unstructuredProduct(fixture, 'resource-x', '1');
    const y = unstructuredProduct(fixture, 'resource-y', '5');
    const g = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationOne);
    yield* both((store) => g(store).begin('1'));
    const first = yield* both((store) => stageUnstructured(fixture, store, generationOne, [x]));
    yield* both((store) => g(store).activate(first));
    const remove = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
      changeKey: firstKey,
      coverage,
      expectedActiveRevision: '1',
      expectedInvalidationRevision: '0',
      mutations: [{ kind: 'delete', projection: unit.projection, projectionVersion: '2', ref: x.ref }],
    });
    yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(remove, context));
    const h = ({ projectionStore }: Store) =>
      generationOps(fixture, projectionStore, generationTwo, { active: '2', invalidation: '1' });
    const second = yield* both((store) => h(store).begin('3'));
    yield* both((store) => h(store).activate(second));
    const rebegin = ({ projectionStore }: Store) =>
      generationOps(fixture, projectionStore, generationOne, { active: '3', invalidation: '1' });
    yield* both((store) => rebegin(store).begin('4'));
    yield* both((store) => stageUnstructured(fixture, store, generationOne, [{ ...y, projectionVersion: '4' }]));
    const later = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
      ...remove,
      changeKey: secondKey,
      expectedActiveRevision: '3',
      expectedInvalidationRevision: '1',
      mutations: [{ kind: 'delete', projection: unit.projection, projectionVersion: '5', ref: x.ref }],
    });
    const deleteLater = ({ catchUpStore }: Store) => catchUpStore.applyCoveredChange(later, context);
    expect(yield* both(deleteLater)).toMatchObject({ activeRevision: '4', invalidationRevision: '2' });
    yield* both(deleteLater);
    const patch = yield* Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
      ...unit,
      changeKey: secondKey,
      deletes: [],
      documents: [y],
      generationKey: generationOne,
      kind: 'patch',
    });
    const progress = yield* both(({ catchUpStore }) => catchUpStore.patchStaging(patch, context));
    const promote = yield* Schema.decodeUnknownEffect(CoreSearchCoveredActivationSchema)({
      ...unit,
      coverage,
      coveredChangeKeys: [secondKey],
      coveredInvalidationRevision: '2',
      expectedActiveRevision: '3',
      expectedDigest: progress.digest,
      expectedDocumentCount: 1,
      expectedInvalidationRevision: '1',
      generationKey: generationOne,
      kind: 'activate',
    });
    const activate = ({ catchUpStore }: Store) => catchUpStore.activateCovered(promote, context);
    expect(yield* both(activate)).toMatchObject({ activeRevision: '5', documentCount: 1 });
    yield* both(activate);
    const read = ({ projectionStore }: Store) => projectionStore.readGeneration(unit, fixture.scope);
    const before = yield* both(read);
    const serving = yield* readServing(fixture);
    expect((yield* both(serving)).map(({ ref }) => ref.resourceId)).toEqual([y.ref.resourceId]);
    const stale = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
      ...later,
      changeKey: thirdKey,
      expectedActiveRevision: '5',
      expectedInvalidationRevision: '2',
      mutations: [{ document: { ...x, projectionVersion: '5' }, kind: 'upsert', projection: unit.projection }],
    });
    expect(yield* both(({ catchUpStore }) => failure(catchUpStore.applyCoveredChange(stale, context)))).toBe(invalid);
    expect(yield* both(read)).toEqual(before);
    expect((yield* both(serving)).map(({ ref }) => ref.resourceId)).toEqual([y.ref.resourceId]);
  },
);

const rejectUnrepresentable = Effect.fn('CatchUpIntegration.rejectUnrepresentable')(function* rejectUnrepresentable(
  fixture: StructuredFixture,
  both: ReturnType<typeof compare>,
  clean: Store,
) {
  const { context, unit } = fixture;
  const successful = <A, E>(run: (store: Store) => Effect.Effect<A, E>) =>
    both(run).pipe(Effect.tap((actual) => run(clean).pipe(Effect.map((expected) => expect(actual).toEqual(expected)))));
  const physical = fixture.admin.unsafe(
    `with unit as (
       select $1::uuid as tenant_id, $2::text as source_module_key, $3::text as source_resource_type,
              $4::text as writer_module_key, $5::text as projection_key, $6::text as slice_key
     ) select
       (select jsonb_agg(to_jsonb(ledger) order by revision, change_key)
        from core.search_projection_invalidations ledger natural join unit) as ledger,
       (select staging_json from core.search_projection_rebuilds natural join unit) as stage,
       (select jsonb_agg(to_jsonb(entry) order by source_resource_id)
        from core.search_index_entries entry natural join unit where generation_key = $7) as staged_entries`,
    [
      unit.tenantId,
      unit.moduleId,
      unit.resourceType,
      unit.projection.writerModuleKey,
      unit.projection.projectionKey,
      unit.projection.sliceKey,
      generationTwo,
    ],
  );
  const original = unstructuredProduct(fixture, 'original', '1');
  const g = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationOne);
  yield* successful((store) => g(store).begin('1'));
  const first = yield* successful((store) => stageUnstructured(fixture, store, generationOne, [original]));
  yield* successful((store) => g(store).activate(first));
  const h = ({ projectionStore }: Store) =>
    generationOps(fixture, projectionStore, generationTwo, { active: '1', invalidation: '0' });
  yield* successful((store) => h(store).begin('3'));
  yield* successful((store) => stageUnstructured(fixture, store, generationTwo, [original]));
  const valid = { ...unstructuredProduct(fixture, 'boundary', '4'), title: 'X'.repeat(300) };
  const invalidTitleId = yield* Schema.decodeUnknownEffect(CoreSearchResourceIdSchema)('invalid-title');
  const invalidBodyId = yield* Schema.decodeUnknownEffect(CoreSearchResourceIdSchema)('invalid-body');
  const invalidDocuments = [
    { resourceId: invalidTitleId, searchableText: [], title: ' ' },
    {
      resourceId: invalidBodyId,
      searchableText: Array.from({ length: 45 }, () => 'ﬃ'.repeat(300)),
      title: valid.title,
    },
  ];
  const command = yield* Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
    changeKey: firstKey,
    coverage,
    expectedActiveRevision: '1',
    expectedInvalidationRevision: '0',
    mutations: [{ document: valid, kind: 'upsert', projection: unit.projection }],
  });
  if (command.mutations[0].kind !== 'upsert') {
    expect.unreachable('the covered command is an upsert');
    return;
  }
  const [mutation] = command.mutations;
  const read = ({ projectionStore }: Store) => projectionStore.readGeneration(unit, fixture.scope);
  const serving = yield* readServing(fixture);
  const workerProgress = ({ projectionStore }: Store) => projectionStore.readGenerationForWorker(unit, context);
  const stageBeforeChange = yield* successful(workerProgress);
  const initial = yield* both(read);
  const originalServing = yield* both(serving);
  yield* Effect.forEach(
    invalidDocuments,
    (input) =>
      Effect.gen(function* rejectCoveredDocument() {
        const before = yield* physical;
        const document = {
          ...mutation.document,
          ref: {
            ...mutation.document.ref,
            resourceId: input.resourceId,
          },
          searchableText: input.searchableText,
          title: input.title,
        };
        expect(
          yield* both(({ catchUpStore }) =>
            failure(
              catchUpStore.applyCoveredChange(
                {
                  ...command,
                  mutations: [{ ...mutation, document }],
                },
                context,
              ),
            ),
          ),
        ).toBe(invalid);
        expect(yield* physical).toEqual(before);
        expect(yield* successful(workerProgress)).toEqual(stageBeforeChange);
        expect(yield* both(read)).toEqual(initial);
        expect(yield* both(serving)).toEqual(originalServing);
      }),
    { discard: true },
  );
  expect(yield* successful(({ catchUpStore }) => catchUpStore.applyCoveredChange(command, context))).toMatchObject({
    activeRevision: '2',
    invalidationRevision: '1',
  });
  const patch = yield* Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
    ...unit,
    changeKey: firstKey,
    deletes: [],
    documents: [valid],
    generationKey: generationTwo,
    kind: 'patch',
  });
  const [document] = patch.documents;
  if (document === undefined) {
    expect.unreachable('the boundary patch has one document');
    return;
  }
  const beforePatch = yield* both(read);
  const stageBeforePatch = yield* successful(workerProgress);
  const readOrderedServing = (store: Store) =>
    serving(store).pipe(
      Effect.map((documents) => documents.toSorted((a, b) => a.ref.resourceId.localeCompare(b.ref.resourceId))),
    );
  const beforeServing = yield* both(readOrderedServing);
  yield* Effect.forEach(
    invalidDocuments,
    ({ resourceId, searchableText, title }) =>
      Effect.gen(function* rejectPatchDocument() {
        const before = yield* physical;
        expect(
          yield* both(({ catchUpStore }) =>
            failure(
              catchUpStore.patchStaging(
                {
                  ...patch,
                  documents: [
                    {
                      ...document,
                      ref: {
                        ...document.ref,
                        resourceId,
                      },
                      searchableText,
                      title,
                    },
                  ],
                },
                context,
              ),
            ),
          ),
        ).toBe(invalid);
        expect(yield* physical).toEqual(before);
        expect(yield* successful(workerProgress)).toEqual(stageBeforePatch);
        expect(yield* both(read)).toEqual(beforePatch);
        expect(yield* both(readOrderedServing)).toEqual(beforeServing);
      }),
    { discard: true },
  );
  const progress = yield* successful(({ catchUpStore }) => catchUpStore.patchStaging(patch, context));
  expect(progress.documentCount).toBe(2);
  yield* successful(({ catchUpStore }) => catchUpStore.patchStaging(patch, context));
  const activation = yield* Schema.decodeUnknownEffect(CoreSearchCoveredActivationSchema)({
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
  yield* successful(({ catchUpStore }) => catchUpStore.activateCovered(activation, context));
  expect((yield* successful(readOrderedServing)).map(({ ref }) => ref.resourceId)).toEqual(['boundary', 'original']);
});

it.layer(structuredTestLayer, { excludeTestServices: true })('catch-up PostgreSQL differential', (suite) => {
  suite.effect('matches memory on covered changes, patch receipts and published structured documents', () =>
    Effect.gen(function* compareCatchUpStores() {
      yield* installSearchTestAuthority();
      const { fixture, live, memory } = yield* fixtureEffect(false);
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
      const { fixture, live, memory } = yield* fixtureEffect(false);
      expect(live).toBeDefined();
      expect(memory).toBeDefined();
      if (live !== undefined && memory !== undefined) {
        yield* rejectStructuredVersionConflict(fixture, compare({ ...fixture.postgres, catchUpStore: live }, memory));
      }
    }),
  );
  suite.effect('counts the staged manifest and refuses resident rows of an earlier begin', () =>
    Effect.gen(function* verifyResidentRows() {
      yield* installSearchTestAuthority();
      const { fixture, live, memory } = yield* fixtureEffect(false);
      expect(live).toBeDefined();
      expect(memory).toBeDefined();
      if (live !== undefined && memory !== undefined) {
        yield* rejectResidentRows(fixture, compare({ ...fixture.postgres, catchUpStore: live }, memory));
      }
    }),
  );
  suite.effect('advances an older resident tombstone during covered promotion', () =>
    Effect.gen(function* verifyResidentTombstone() {
      yield* installSearchTestAuthority();
      const { fixture, live, memory } = yield* fixtureEffect(true);
      if (live === undefined || memory === undefined) {
        expect.unreachable('both catch-up stores exist');
        return;
      }
      yield* advanceResidentTombstone(fixture, compare({ ...fixture.postgres, catchUpStore: live }, memory));
    }),
  );
  suite.effect('rejects unrepresentable catch-up documents without consuming ledger or stage state', () =>
    Effect.gen(function* verifyDocumentAdmission() {
      yield* installSearchTestAuthority();
      const { clean, fixture, live, memory } = yield* fixtureEffect(true);
      if (clean === undefined || live === undefined || memory === undefined) {
        expect.unreachable('both catch-up stores exist');
        return;
      }
      yield* rejectUnrepresentable(fixture, compare({ ...fixture.postgres, catchUpStore: live }, memory), clean);
    }),
  );
});
