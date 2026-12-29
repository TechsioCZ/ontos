import { Effect, Fiber, Predicate, References, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { makeCoreSearchIngestion } from '../../src/search/ingestion.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import type { OutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  createCoreSearchQueryRuntime,
  makeInMemoryCoreSearchProjectionStore,
  prepareCoreSearchProjectionChange,
  coreSearchReplacementFingerprint,
  CoreSearchProjectionReplacementSchema,
} from '../../src/search/projection.ts';
import type { CoreSearchGenerationProgress, CoreSearchProjectionRegistration } from '../../src/search/projection.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const generationKey = '20000000-0000-4000-8000-000000000001';
const nextGenerationKey = '20000000-0000-4000-8000-000000000002';
const projection = {
  projectionKey: 'test.items',
  sliceKey: 'store-one/cs',
  writerModuleKey: 'test.discovery',
};
const unit = {
  moduleId: 'test.catalog',
  projection,
  resourceType: 'test.catalog.item',
  tenantId,
};
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-generation-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'core-search-generation-test',
};
const worker = (overrides: Partial<OutboxWorkerHandlerContext> = {}) =>
  attestOutboxWorkerHandlerContext({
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
    topic: 'test.catalog.changed.v1',
    workerKey: 'test.discovery.project-items',
    ...overrides,
  });
const CoverageSchema = Schema.Struct({
  basis: Schema.Literal('owner-current'),
  digest: Schema.String,
  documentCount: Schema.Number,
});
// A test owner adapter, not production coverage evidence. The test exercises Core's mandatory
// validator/fence, while real owner completeness remains the adopter's separate acceptance.
const registration: CoreSearchProjectionRegistration = {
  ...projection,
  sources: [
    {
      moduleId: unit.moduleId,
      resourceType: unit.resourceType,
    },
  ],
  validateCoverage: (input) =>
    Schema.decodeUnknownEffect(CoverageSchema)(input.coverage).pipe(
      Effect.mapError(
        () =>
          new CoreSearchProjectionInvalid({
            code: 'core_search_projection_invalid',
            reason: 'Owner coverage missing',
          }),
      ),
      Effect.flatMap((proof) =>
        proof.digest === input.expectedDigest && proof.documentCount === input.documentCount
          ? Effect.void
          : Effect.fail(
              new CoreSearchProjectionInvalid({
                code: 'core_search_projection_invalid',
                reason: 'Owner coverage differs',
              }),
            ),
      ),
    ),
  workers: [
    {
      producerModuleKey: unit.moduleId,
      topic: 'test.catalog.changed.v1',
      workerKey: 'test.discovery.project-items',
    },
  ],
};
const document = (id: string, title = 'Visible item', projectionVersion = '1') => ({
  archived: false,
  facets: [],
  metadata: [],
  projectionVersion,
  ref: {
    moduleId: unit.moduleId,
    resourceId: id,
    resourceType: unit.resourceType,
    tenantId,
  },
  searchableText: ['public needle'],
  title,
});
const proof = (progress: Pick<CoreSearchGenerationProgress, 'digest' | 'documentCount'>) => ({
  basis: 'owner-current',
  digest: progress.digest,
  documentCount: progress.documentCount,
});
const begin = {
  ...unit,
  expectedActiveRevision: '0',
  expectedInvalidationRevision: '0',
  generationKey,
  kind: 'begin',
  rebuildVersion: '10',
};
const query = {
  ...unit,
  includeArchived: false,
  query: 'needle',
};

it.effect('registered projections retain source provenance and reject owner impersonation or copied claims', () =>
  Effect.gen(function* verifySearchGenerationScenario1() {
    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    const denied = yield* Effect.flip(
      store.rebuildGeneration(begin, {
        ...worker(),
      }),
    );
    expect(Predicate.isTagged(denied, 'CoreSearchProjectionInvalid')).toBe(true);
    const foreign = yield* Effect.flip(
      store.rebuildGeneration(
        begin,
        worker({
          consumerModuleKey: 'test.foreign',
        }),
      ),
    );
    expect(Predicate.isTagged(foreign, 'CoreSearchProjectionInvalid')).toBe(true);
    const impersonation = yield* Effect.flip(
      store.apply(
        {
          document: document('item-1'),
          kind: 'upsert',
        },
        worker(),
      ),
    );
    expect(Predicate.isTagged(impersonation, 'CoreSearchProjectionInvalid')).toBe(true);
    yield* store.rebuildGeneration(begin, worker());
    const staged = yield* store.rebuildGeneration(
      {
        ...unit,
        documents: [document('item-1')],
        generationKey,
        kind: 'stage',
        page: 0,
      },
      worker(),
    );
    expect(
      Predicate.isTagged(yield* Effect.flip(runtime.search(query, scope)), 'CoreSearchProjectionUnavailable'),
    ).toBe(true);
    const invalidProof = yield* Effect.flip(
      store.rebuildGeneration(
        {
          ...unit,
          coverage: {
            complete: true,
          },
          expectedActiveRevision: '0',
          expectedDigest: staged.digest,
          expectedDocumentCount: 1,
          expectedInvalidationRevision: '0',
          generationKey,
          kind: 'activate',
        },
        worker(),
      ),
    );
    expect(Predicate.isTagged(invalidProof, 'CoreSearchProjectionInvalid')).toBe(true);
    const activate = {
      ...unit,
      coverage: proof(staged),
      expectedActiveRevision: '0',
      expectedDigest: staged.digest,
      expectedDocumentCount: 1,
      expectedInvalidationRevision: '0',
      generationKey,
      kind: 'activate',
    };
    const active = yield* store.rebuildGeneration(activate, worker());
    expect(yield* store.rebuildGeneration(activate, worker())).toEqual(active);
    const result = yield* runtime.searchPage(
      {
        pageSize: 1,
        query,
      },
      scope,
    );
    expect(result.total).toBe(1);
    expect(result.hits[0]?.ref).toEqual(document('item-1').ref);
  }),
);

it.effect('unknown inventory count can stage over ten thousand documents without activating a partial page', () =>
  Effect.gen(function* verifySearchGenerationScenario2() {
    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    let staged = yield* store.rebuildGeneration(begin, worker());
    expect(yield* store.rebuildGeneration(begin, worker())).toEqual(staged);
    for (let page = 0; page < 11; page += 1) {
      const documents = Array.from(
        {
          length: page === 10 ? 1 : 1000,
        },
        (_, index) => document(`item-${page * 1000 + index}`),
      );
      const command = {
        ...unit,
        documents,
        generationKey,
        kind: 'stage',
        page,
      };
      staged = yield* store.rebuildGeneration(command, worker());
      // Retry the first full page and the short final page beyond the 10,000-document boundary.
      if (page === 0 || page === 10) {
        expect(yield* store.rebuildGeneration(command, worker())).toEqual(staged);
      }
    }
    expect(staged.documentCount).toBe(10_001);
    const incomplete = yield* Effect.flip(
      store.rebuildGeneration(
        {
          ...unit,
          coverage: proof(staged),
          expectedActiveRevision: '0',
          expectedDigest: staged.digest,
          expectedDocumentCount: 15_000,
          expectedInvalidationRevision: '0',
          generationKey,
          kind: 'activate',
        },
        worker(),
      ),
    );
    expect(Predicate.isTagged(incomplete, 'CoreSearchProjectionInvalid')).toBe(true);
    yield* store.rebuildGeneration(
      {
        ...unit,
        coverage: proof(staged),
        expectedActiveRevision: '0',
        expectedDigest: staged.digest,
        expectedDocumentCount: 10_001,
        expectedInvalidationRevision: '0',
        generationKey,
        kind: 'activate',
      },
      worker(),
    );
    const page = yield* runtime.searchPage(
      {
        pageSize: 2,
        query,
      },
      scope,
    );
    expect(page.total).toBe(10_001);
    expect(page.hits).toHaveLength(2);
    expect(page.next).toBeDefined();
    const second = yield* runtime.searchPage(
      {
        after: page.next,
        pageSize: 2,
        query,
      },
      scope,
    );
    expect(second.total).toBe(10_001);
    expect(second.hits[0]?.ref.resourceId).not.toBe(page.hits[0]?.ref.resourceId);
  }),
);

it.effect('paged lexical search matches whole tokens and phrase alternatives without using denied text', () =>
  Effect.gen(function* verifyLexicalPage() {
    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.rebuildGeneration(begin, worker());
    const progress = yield* store.rebuildGeneration(
      {
        ...unit,
        documents: [
          { ...document('exact', 'Červená růže'), sourceRevision: '14' },
          { ...document('other-exact', 'Žlutá rose'), facets: [{ key: 'test.colour', values: ['yellow'] }] },
          document('substring', 'Červená růženec'),
        ],
        generationKey,
        kind: 'stage',
        page: 0,
      },
      worker(),
    );
    yield* store.rebuildGeneration(
      {
        ...unit,
        coverage: proof(progress),
        expectedActiveRevision: '0',
        expectedDigest: progress.digest,
        expectedDocumentCount: 3,
        expectedInvalidationRevision: '0',
        generationKey,
        kind: 'activate',
      },
      worker(),
    );
    const request = {
      countFacets: [{ key: 'test.colour', value: 'yellow' }],
      lexicalSlots: [
        { alternatives: [{ kind: 'token', text: 'public' }], id: 'public' },
        {
          alternatives: [
            { kind: 'token', text: 'rose' },
            { kind: 'phrase', text: 'cervena ruze' },
          ],
          id: 'flower',
        },
      ],
      pageSize: 1,
      query: { ...query, query: 'public rose' },
    };
    const result = yield* runtime.searchPage(request, scope);
    expect(result.total).toBe(2);
    expect(result.hits.map(({ ref }) => ref.resourceId)).toEqual(['exact']);
    expect(result.facetCounts).toEqual([{ count: 1, key: 'test.colour', value: 'yellow' }]);
    const next = yield* runtime.searchPage({ ...request, after: result.next }, scope);
    expect(next.hits.map(({ ref }) => ref.resourceId)).toEqual(['other-exact']);
    expect(next.facetCounts).toEqual(result.facetCounts);
    const changed = yield* Effect.flip(
      runtime.searchPage(
        {
          ...request,
          after: result.next,
          countFacets: [{ key: 'test.colour', value: 'red' }],
        },
        scope,
      ),
    );
    expect(Predicate.isTagged(changed, 'CoreSearchProjectionInvalid')).toBe(true);
    const hidden = yield* runtime.searchPage(request, scope, { hiddenTextFields: ['title'] });
    expect(hidden.total).toBe(0);
    expect(hidden.facetCounts).toEqual([{ count: 0, key: 'test.colour', value: 'yellow' }]);
    const titleOnly = {
      lexicalSlots: [{ alternatives: [{ kind: 'token', text: 'ruze' }], id: 'flower' }],
      pageSize: 1,
      query: { ...query, query: 'ruze' },
    };
    const titleEvidence = [{ resourceId: 'exact', sourceRevision: '14', title: 'Červená růže' }];
    const requiredStore = makeInMemoryCoreSearchProjectionStore([{ ...registration, requiresTitleEvidence: true }]);
    const requiredRuntime = yield* createCoreSearchQueryRuntime.pipe(
      Effect.provideService(CoreSearchProjectionStore, requiredStore),
    );
    const writerContext = worker();
    expect((yield* requiredStore.readGenerationForWorker(unit, writerContext)).activeRevision).toBe('0');
    const copiedContext = yield* Effect.flip(requiredStore.readGenerationForWorker(unit, { ...writerContext }));
    expect(Predicate.isTagged(copiedContext, 'CoreSearchProjectionInvalid')).toBe(true);
    yield* requiredStore.rebuildGeneration(begin, writerContext);
    const staged = yield* requiredStore.rebuildGeneration(
      {
        ...unit,
        documents: [{ ...document('exact', 'Červená růže'), sourceRevision: '14' }],
        generationKey,
        kind: 'stage',
        page: 0,
      },
      writerContext,
    );
    yield* requiredStore.rebuildGeneration(
      {
        ...unit,
        coverage: proof(staged),
        expectedActiveRevision: '0',
        expectedDigest: staged.digest,
        expectedDocumentCount: 1,
        expectedInvalidationRevision: '0',
        generationKey,
        kind: 'activate',
      },
      writerContext,
    );
    const noEvidence = yield* Effect.flip(requiredRuntime.searchPage(titleOnly, scope));
    expect(Predicate.isTagged(noEvidence, 'CoreSearchProjectionUnavailable')).toBe(true);
    const legacy = yield* Effect.flip(requiredRuntime.search(titleOnly.query, scope));
    expect(Predicate.isTagged(legacy, 'CoreSearchProjectionUnavailable')).toBe(true);
    expect((yield* requiredRuntime.searchPage(titleOnly, scope, { titleEvidence })).total).toBe(1);
    const admitted = yield* runtime.searchPage(titleOnly, scope, { titleEvidence });
    expect(admitted.total).toBe(1);
    expect(admitted.hits.map(({ ref, sourceRevision }) => [ref.resourceId, sourceRevision])).toEqual([['exact', '14']]);
    expect(
      (yield* runtime.searchPage(
        { ...titleOnly, lexicalSlots: [{ alternatives: [{ kind: 'token', text: 'public' }], id: 'body' }] },
        scope,
        { titleEvidence },
      )).total,
    ).toBe(0);
    const stale = yield* Effect.flip(
      runtime.searchPage(titleOnly, scope, {
        titleEvidence: [{ resourceId: 'exact', sourceRevision: '15', title: 'Červená růže' }],
      }),
    );
    expect(Predicate.isTagged(stale, 'CoreSearchProjectionUnavailable')).toBe(true);
  }),
);

it.effect('failed changes leave durable invalidations and late coverage cannot clear newer changes', () =>
  Effect.gen(function* verifySearchGenerationScenario3() {
    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    const bad = {
      ...document('item-1'),
      facets: [
        {
          key: 'test.colour',
          values: ['red'],
        },
        {
          key: 'test.colour',
          values: ['blue'],
        },
      ],
    };
    expect(
      Predicate.isTagged(
        yield* Effect.flip(
          store.applyChange(
            {
              changeKey: 'change-1',
              mutation: {
                document: bad,
                kind: 'upsert',
                projection,
              },
            },
            worker(),
          ),
        ),
        'CoreSearchProjectionInvalid',
      ),
    ).toBe(true);
    expect((yield* store.readGeneration(unit, scope)).invalidationRevision).toBe('1');
    expect(
      Predicate.isTagged(
        yield* Effect.flip(
          runtime.searchPage(
            {
              pageSize: 2,
              query,
            },
            scope,
          ),
        ),
        'CoreSearchProjectionUnavailable',
      ),
    ).toBe(true);
    yield* store.applyChange(
      {
        changeKey: 'change-1',
        mutation: {
          document: document('item-1'),
          kind: 'upsert',
          projection,
        },
      },
      worker(),
    );
    const before = yield* store.readGeneration(unit, scope);
    yield* store.invalidate(
      {
        ...unit,
        changeKey: 'change-2',
      },
      worker(),
    );
    const late = yield* Effect.flip(
      store.checkpoint(
        {
          ...unit,
          coverage: {
            basis: 'owner-current',
            digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST,
            documentCount: 1,
          },
          expectedActiveRevision: before.activeRevision,
          expectedInvalidationRevision: before.invalidationRevision,
        },
        worker(),
      ),
    );
    expect(Predicate.isTagged(late, 'CoreSearchProjectionInvalid')).toBe(true);
    expect((yield* store.readGeneration(unit, scope)).coveredInvalidationRevision).toBe('0');
    expect(
      (yield* store.invalidate(
        {
          ...unit,
          changeKey: 'change-1',
        },
        worker(),
      )).invalidationRevision,
    ).toBe('1');
    expect((yield* store.readGeneration(unit, scope)).invalidationRevision).toBe('2');
  }),
);

it.effect('rebuild supersession and invalidation fences preserve concurrent state and invalidate continuations', () =>
  Effect.gen(function* verifySearchGenerationScenario4() {
    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    yield* store.rebuildGeneration(begin, worker());
    const staged = yield* store.rebuildGeneration(
      {
        ...unit,
        documents: [document('one'), document('two')],
        generationKey,
        kind: 'stage',
        page: 0,
      },
      worker(),
    );
    yield* store.rebuildGeneration(
      {
        ...unit,
        coverage: proof(staged),
        expectedActiveRevision: '0',
        expectedDigest: staged.digest,
        expectedDocumentCount: 2,
        expectedInvalidationRevision: '0',
        generationKey,
        kind: 'activate',
      },
      worker(),
    );
    const first = yield* runtime.searchPage(
      {
        pageSize: 1,
        query,
      },
      scope,
    );
    yield* store.rebuildGeneration(
      {
        ...begin,
        expectedActiveRevision: '1',
        generationKey: nextGenerationKey,
        rebuildVersion: '20',
      },
      worker(),
    );
    yield* store.invalidate(
      {
        ...unit,
        changeKey: 'withdrawal-1',
      },
      worker(),
    );
    const late = yield* Effect.flip(
      store.rebuildGeneration(
        {
          ...unit,
          documents: [document('one')],
          generationKey: nextGenerationKey,
          kind: 'stage',
          page: 0,
        },
        worker(),
      ),
    );
    expect(Predicate.isTagged(late, 'CoreSearchProjectionInvalid')).toBe(true);
    const retryGeneration = '20000000-0000-4000-8000-000000000003';
    const retry = yield* store.rebuildGeneration(
      {
        ...begin,
        expectedActiveRevision: '1',
        expectedInvalidationRevision: '1',
        generationKey: retryGeneration,
        rebuildVersion: '21',
      },
      worker(),
    );
    expect(retry.documentCount).toBe(0);
    const active = yield* store.rebuildGeneration(
      {
        ...unit,
        coverage: proof(retry),
        expectedActiveRevision: '1',
        expectedDigest: retry.digest,
        expectedDocumentCount: 0,
        expectedInvalidationRevision: '1',
        generationKey: retryGeneration,
        kind: 'activate',
      },
      worker(),
    );
    expect(active.activeRevision).toBe('2');
    const staleCursor = yield* Effect.flip(
      runtime.searchPage(
        {
          after: first.next,
          pageSize: 1,
          query,
        },
        scope,
      ),
    );
    expect(Predicate.isTagged(staleCursor, 'CoreSearchProjectionInvalid')).toBe(true);
    expect(
      (yield* runtime.searchPage(
        {
          pageSize: 1,
          query,
        },
        scope,
      )).total,
    ).toBe(0);
  }),
);

it.effect('two registered consumers and neighbouring slices never replace each other', () =>
  Effect.gen(function* verifySearchGenerationScenario5() {
    const secondProjection = {
      ...projection,
      projectionKey: 'test.other-items',
      writerModuleKey: 'test.other',
    };
    const secondRegistration: CoreSearchProjectionRegistration = {
      ...registration,
      ...secondProjection,
      workers: [
        {
          producerModuleKey: unit.moduleId,
          topic: 'test.catalog.changed.v1',
          workerKey: 'test.other.project-items',
        },
      ],
    };
    const store = makeInMemoryCoreSearchProjectionStore([registration, secondRegistration]);
    const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
    for (const physical of [
      projection,
      {
        ...projection,
        sliceKey: 'store-two/en',
      },
      secondProjection,
    ]) {
      const ctx = worker({
        consumerModuleKey: physical.writerModuleKey,
        workerKey:
          physical.writerModuleKey === 'test.other' ? 'test.other.project-items' : 'test.discovery.project-items',
      });
      const scopedUnit = {
        ...unit,
        projection: physical,
      };
      yield* store.rebuildGeneration(
        {
          ...begin,
          ...scopedUnit,
        },
        ctx,
      );
      const staged = yield* store.rebuildGeneration(
        {
          ...scopedUnit,
          documents: [document('same-source')],
          generationKey,
          kind: 'stage',
          page: 0,
        },
        ctx,
      );
      yield* store.rebuildGeneration(
        {
          ...scopedUnit,
          coverage: proof(staged),
          expectedActiveRevision: '0',
          expectedDigest: staged.digest,
          expectedDocumentCount: 1,
          expectedInvalidationRevision: '0',
          generationKey,
          kind: 'activate',
        },
        ctx,
      );
    }
    const clear = yield* store.rebuildGeneration(
      {
        ...begin,
        expectedActiveRevision: '1',
        generationKey: nextGenerationKey,
        rebuildVersion: '20',
      },
      worker(),
    );
    yield* store.rebuildGeneration(
      {
        ...unit,
        coverage: proof(clear),
        expectedActiveRevision: '1',
        expectedDigest: clear.digest,
        expectedDocumentCount: 0,
        expectedInvalidationRevision: '0',
        generationKey: nextGenerationKey,
        kind: 'activate',
      },
      worker(),
    );
    expect(
      (yield* runtime.searchPage(
        {
          pageSize: 2,
          query,
        },
        scope,
      )).total,
    ).toBe(0);
    for (const physical of [
      {
        ...projection,
        sliceKey: 'store-two/en',
      },
      secondProjection,
    ]) {
      const result = yield* runtime.searchPage(
        {
          pageSize: 2,
          query: {
            ...query,
            projection: physical,
          },
        },
        scope,
      );
      expect(result.total).toBe(1);
      expect(result.hits[0]?.ref.moduleId).toBe('test.catalog');
    }
  }),
);

it.effect('registered cross-owner ingestion uses the consuming writer without changing source ResourceRef', () =>
  Effect.gen(function* verifySearchGenerationScenario6() {
    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    const ingestion = makeCoreSearchIngestion(store, [
      {
        consumerModuleKey: projection.writerModuleKey,
        producerModuleKey: unit.moduleId,
        topic: 'test.catalog.changed.v1',
        workerKey: 'test.discovery.project-items',
      },
    ]);
    yield* ingestion.ingest(
      {
        consumerModuleKey: projection.writerModuleKey,
        mutation: {
          document: document('cross-owner'),
          kind: 'upsert',
          projection,
        },
        producerModuleKey: unit.moduleId,
        projectionVersion: '1',
        tenantId,
        topic: 'test.catalog.changed.v1',
        workerKey: 'test.discovery.project-items',
      },
      worker(),
    );
    const state = yield* store.readGeneration(unit, scope);
    expect(state.activeRevision).toBe('1');
    expect(state.invalidationRevision).toBe('1');
    expect(state.coveredInvalidationRevision).toBe('0');
    expect(state.coverageVerified).toBe(false);
  }),
);

it.effect('technical version high-water is independent of the active CAS counter and cannot regress on rebuild', () =>
  Effect.gen(function* verifySearchGenerationScenario7() {
    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    yield* store.applyChange(
      {
        changeKey: 'technical-change-1',
        mutation: {
          document: document('item-1', 'Current', '100'),
          kind: 'upsert',
          projection,
        },
      },
      worker(),
    );
    const current = yield* store.readGeneration(unit, scope);
    expect(current.activeRevision).toBe('1');
    expect(current.latestProjectionVersion).toBe('100');
    expect(current.rebuildVersion).toBe('0');
    const regressing = yield* Effect.flip(
      store.rebuildGeneration(
        {
          ...begin,
          expectedActiveRevision: '1',
          expectedInvalidationRevision: '1',
          rebuildVersion: '20',
        },
        worker(),
      ),
    );
    expect(Predicate.isTagged(regressing, 'CoreSearchProjectionInvalid')).toBe(true);
    const staleChange = yield* Effect.flip(
      store.applyChange(
        {
          changeKey: 'technical-change-2',
          mutation: {
            document: document('item-1', 'Stale', '99'),
            kind: 'upsert',
            projection,
          },
        },
        worker(),
      ),
    );
    expect(Predicate.isTagged(staleChange, 'CoreSearchProjectionInvalid')).toBe(true);
    const after = yield* store.readGeneration(unit, scope);
    expect(after.latestProjectionVersion).toBe('100');
    expect(after.activeRevision).toBe('1');
    expect(after.invalidationRevision).toBe('2');
    const staged = yield* store.rebuildGeneration(
      {
        ...begin,
        expectedActiveRevision: '1',
        expectedInvalidationRevision: '2',
        rebuildVersion: '101',
      },
      worker(),
    );
    expect(staged.status).toBe('staging');
  }),
);

it.effect('authenticated identity invalidates before a malformed body is decoded, including ingestion', () =>
  Effect.gen(function* verifyInvalidationBeforeBodyDecode() {
    for (const ingress of ['applyChange', 'ingestion']) {
      const store = makeInMemoryCoreSearchProjectionStore([registration]);
      const runtime = yield* createCoreSearchQueryRuntime.pipe(Effect.provideService(CoreSearchProjectionStore, store));
      yield* store.rebuildGeneration(begin, worker());
      const staged = yield* store.rebuildGeneration(
        {
          ...unit,
          documents: [document('item-1')],
          generationKey,
          kind: 'stage',
          page: 0,
        },
        worker(),
      );
      yield* store.rebuildGeneration(
        {
          ...unit,
          coverage: proof(staged),
          expectedActiveRevision: '0',
          expectedDigest: staged.digest,
          expectedDocumentCount: 1,
          expectedInvalidationRevision: '0',
          generationKey,
          kind: 'activate',
        },
        worker(),
      );
      const malformed = {
        ...document('item-1', 'x'.repeat(301), '11'),
      };
      const ingestion = makeCoreSearchIngestion(store, [
        {
          consumerModuleKey: projection.writerModuleKey,
          producerModuleKey: unit.moduleId,
          topic: 'test.catalog.changed.v1',
          workerKey: 'test.discovery.project-items',
        },
      ]);
      const send = (target: typeof malformed) =>
        ingress === 'applyChange'
          ? store
              .applyChange(
                {
                  changeKey: 'malformed-body',
                  mutation: {
                    document: target,
                    kind: 'upsert',
                    projection,
                  },
                },
                worker(),
              )
              .pipe(Effect.asVoid)
          : ingestion.ingest(
              {
                consumerModuleKey: projection.writerModuleKey,
                mutation: {
                  document: target,
                  kind: 'upsert',
                  projection,
                },
                producerModuleKey: unit.moduleId,
                projectionVersion: '11',
                tenantId,
                topic: 'test.catalog.changed.v1',
                workerKey: 'test.discovery.project-items',
              },
              worker(),
            );
      const foreign = {
        ...malformed,
        ref: {
          ...malformed.ref,
          tenantId: '10000000-0000-4000-8000-000000000002',
        },
      };
      expect(Predicate.isTagged(yield* Effect.flip(send(foreign)), 'CoreSearchProjectionInvalid')).toBe(true);
      expect((yield* store.readGeneration(unit, scope)).invalidationRevision).toBe('0');
      expect(
        (yield* runtime.searchPage(
          {
            pageSize: 1,
            query,
          },
          scope,
        )).total,
      ).toBe(1);
      const failure = yield* Effect.flip(send(malformed));
      expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
      const state = yield* store.readGeneration(unit, scope);
      expect(state.invalidationRevision).toBe('1');
      expect(state.coveredInvalidationRevision).toBe('0');
      expect(state.latestProjectionVersion).toBe('10');
      expect(
        Predicate.isTagged(
          yield* Effect.flip(
            runtime.searchPage(
              {
                pageSize: 1,
                query,
              },
              scope,
            ),
          ),
          'CoreSearchProjectionUnavailable',
        ),
      ).toBe(true);
    }
  }),
);

it.effect('a checkpoint cannot verify a registered unit that has never been persisted', () =>
  Effect.gen(function* verifyMissingUnitCheckpoint() {
    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    const failure = yield* Effect.flip(
      store.checkpoint(
        {
          ...unit,
          coverage: { basis: 'owner-current', digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST, documentCount: 0 },
          expectedActiveRevision: '0',
          expectedInvalidationRevision: '0',
        },
        worker(),
      ),
    );
    expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
    expect((yield* store.readGeneration(unit, scope)).coverageVerified).toBe(false);
    // A real begin creates the same unit row as PostgreSQL, even before activation or invalidation.
    yield* store.rebuildGeneration(begin, worker());
    const state = yield* store.checkpoint(
      {
        ...unit,
        coverage: { basis: 'owner-current', digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST, documentCount: 0 },
        expectedActiveRevision: '0',
        expectedInvalidationRevision: '0',
      },
      worker(),
    );
    expect(state.coverageVerified).toBe(true);
  }),
);

it.effect('an authenticated change is detached from caller mutation across the fence yield', () =>
  Effect.gen(function* verifyImmutableAuthenticatedChange() {
    const source = {
      changeKey: 'immutable-change',
      mutation: { document: document('original'), kind: 'upsert', projection: { ...projection } },
    };
    const authenticated = yield* prepareCoreSearchProjectionChange(source);
    yield* Effect.yieldNow;
    source.changeKey = 'swapped-change';
    source.mutation.document.ref.resourceId = 'swapped-resource';
    source.mutation.document.title = 'x'.repeat(301);
    source.mutation.projection.sliceKey = 'swapped-slice';
    const decoded = yield* authenticated.decode;
    expect(authenticated.changeKey).toBe('immutable-change');
    expect(authenticated.projection.sliceKey).toBe(projection.sliceKey);
    expect(decoded.kind === 'upsert' && decoded.document.ref.resourceId).toBe('original');
    expect(decoded.kind === 'upsert' && decoded.document.title).toBe('Visible item');
    expect(Object.isFrozen(authenticated.ref)).toBe(true);
    expect(Object.isFrozen(authenticated.projection)).toBe(true);
  }),
);

it.effect('uncloneable or excess body data invalidates before rejection through both registered ingresses', () =>
  Effect.gen(function* verifyStrictChangeBoundary() {
    for (const ingress of ['applyChange', 'ingestion']) {
      for (const body of [
        { ...document('item-1'), title: () => 'uncloneable' },
        { ...document('item-1'), undeclared: 'must not be stripped' },
      ]) {
        const store = makeInMemoryCoreSearchProjectionStore([registration]);
        const ingestion = makeCoreSearchIngestion(store, [
          {
            consumerModuleKey: projection.writerModuleKey,
            producerModuleKey: unit.moduleId,
            topic: 'test.catalog.changed.v1',
            workerKey: 'test.discovery.project-items',
          },
        ]);
        const mutation = { document: body, kind: 'upsert', projection };
        const change =
          ingress === 'applyChange'
            ? store.applyChange({ changeKey: 'strict-body', mutation }, worker()).pipe(Effect.asVoid)
            : ingestion.ingest(
                {
                  consumerModuleKey: projection.writerModuleKey,
                  mutation,
                  producerModuleKey: unit.moduleId,
                  projectionVersion: '1',
                  tenantId,
                  topic: 'test.catalog.changed.v1',
                  workerKey: 'test.discovery.project-items',
                },
                worker(),
              );
        const failure = yield* Effect.flip(change);
        expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
        const state = yield* store.readGeneration(unit, scope);
        expect(state.invalidationRevision).toBe('1');
        expect(state.activeRevision).toBe('0');
      }
    }
  }),
);

it.effect('an ingestion version mismatch leaves one durable fence and applies no document', () =>
  Effect.gen(function* verifyIngestionVersionFence() {
    const store = makeInMemoryCoreSearchProjectionStore([registration]);
    const ingestion = makeCoreSearchIngestion(store, [
      {
        consumerModuleKey: projection.writerModuleKey,
        producerModuleKey: unit.moduleId,
        topic: 'test.catalog.changed.v1',
        workerKey: 'test.discovery.project-items',
      },
    ]);
    const failure = yield* Effect.flip(
      ingestion.ingest(
        {
          consumerModuleKey: projection.writerModuleKey,
          mutation: { document: document('item-1'), kind: 'upsert', projection },
          producerModuleKey: unit.moduleId,
          projectionVersion: '2',
          tenantId,
          topic: 'test.catalog.changed.v1',
          workerKey: 'test.discovery.project-items',
        },
        worker(),
      ),
    );
    expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
    const state = yield* store.readGeneration(unit, scope);
    expect(state.invalidationRevision).toBe('1');
    expect(state.activeRevision).toBe('0');
  }),
);

it.effect('a yielding memory stage cannot overwrite a superseding generation or invalidation', () =>
  Effect.gen(function* verifyStageCompareAndSwap() {
    for (const concurrent of ['begin', 'invalidate']) {
      const store = makeInMemoryCoreSearchProjectionStore([registration]);
      yield* store.rebuildGeneration(begin, worker());
      const stage = yield* store
        .rebuildGeneration(
          {
            ...unit,
            documents: Array.from({ length: 1000 }, (_, index) => document(`race-${index}`)),
            generationKey,
            kind: 'stage',
            page: 0,
          },
          worker(),
        )
        .pipe(
          Effect.result,
          Effect.provideService(References.MaxOpsBeforeYield, 50),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* concurrent === 'begin'
        ? store.rebuildGeneration({ ...begin, generationKey: nextGenerationKey, rebuildVersion: '20' }, worker())
        : store.invalidate({ ...unit, changeKey: 'during-stage' }, worker());
      const result = yield* Fiber.join(stage);
      expect(Result.isFailure(result)).toBe(true);
      const state = yield* store.readGeneration(unit, scope);
      expect(state.stage?.generationKey).toBe(concurrent === 'begin' ? nextGenerationKey : generationKey);
      expect(state.stage?.documentCount).toBe(0);
      expect(state.invalidationRevision).toBe(concurrent === 'begin' ? '0' : '1');
    }
  }),
);

it.effect('replacement fingerprints pin a total Unicode order independently of document input order', () =>
  Effect.gen(function* verifyCanonicalReplacementVectors() {
    const vectors = [
      { fingerprint: '15775155de910bced54c9048fc37117b2d72d396b0414ac1e24e03094de9844b', ids: ['é', 'e\u0301'] },
      {
        fingerprint: '0e4e79919a2dc20a902dcfdba8db6e00feb7b7cc79c8029e77b010ebf16def07',
        ids: ['a', 'A', '😀', '\uE000'],
      },
    ];
    for (const { fingerprint, ids } of vectors) {
      for (const ordered of [ids, ids.toReversed()]) {
        const replacement = yield* Schema.decodeUnknownEffect(CoreSearchProjectionReplacementSchema)({
          documents: ordered.map((id) => document(id)),
          moduleId: unit.moduleId,
          rebuildVersion: '10',
          resourceType: unit.resourceType,
          tenantId,
        });
        expect(coreSearchReplacementFingerprint(replacement)).toBe(fingerprint);
      }
    }
  }),
);
