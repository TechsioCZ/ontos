import { Deferred, Effect, Exit, Fiber, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import type { OutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import {
  LexicalScopeSchema,
  MorphologyDictionary,
  MorphologyIdentitySchema,
} from '../../src/search/lexical/contracts.ts';
import type { LexicalRequestInput, MorphologyDictionaryPort } from '../../src/search/lexical/contracts.ts';
import { CzechMorphologyDictionaryLive } from '../../src/search/lexical/morphology/live.ts';
import { CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore } from '../../src/search/projection.ts';
import type { CoreSearchProjectionRegistration, CoreSearchProjectionUnit } from '../../src/search/projection.ts';
import {
  CORE_SEARCH_TIER_MECHANISMS,
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredProfileInput,
} from '../../src/search/structured/contracts.ts';
import { makeInMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import type { InMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import { StructuredMorphologyLexicons } from '../../src/search/structured/model.ts';
import type { MorphologyLexicon } from '../../src/search/structured/model.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const otherTenantId = '10000000-0000-4000-8000-000000000002';
const generationOne = '20000000-0000-4000-8000-000000000001';
const generationTwo = '20000000-0000-4000-8000-000000000002';
const generationThree = '20000000-0000-4000-8000-000000000003';
const projection = { projectionKey: 'test.products', sliceKey: 'store-one/cs', writerModuleKey: 'test.discovery' };
const unit = { moduleId: 'test.catalog', projection, resourceType: 'test.catalog.product', tenantId };
/** A slice of the same projection whose lexical scope the deployment does not configure. */
const unconfiguredUnit = { ...unit, projection: { ...projection, sliceKey: 'store-two/cs' } };
/** An unstructured registered projection of the same writer and source. */
const plainProjection = { ...projection, projectionKey: 'test.plain' };
const plainUnit = { ...unit, projection: plainProjection };
const legalEntityId = '30000000-0000-4000-8000-000000000001';

const principal = (
  tenant: string,
  binding: Partial<typeof TrustedPrincipalContextSchema.Encoded> = {},
): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-structured-in-memory-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId: tenant,
    ...binding,
  }),
  correlationId: 'core-search-structured-in-memory-test',
});
const scope = principal(tenantId);
const storefront = (trustedStorefrontId: string) => principal(tenantId, { legalEntityId, trustedStorefrontId });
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
    workerKey: 'test.discovery.project-products',
    ...overrides,
  });

const identityInput = {
  analyzerId: 'core.cs-inflection',
  analyzerVersion: '1',
  dictionaryId: 'core.cs-inflection-lexicon',
  dictionaryVersion: '2026-01-01.0a1b2c3d',
};
const profileInput: CoreSearchStructuredProfileInput = {
  analyzer: { identity: identityInput, kind: 'morphology' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: ['price'],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'variant-label', typo: false, weightClass: 'C' },
  ],
};
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)(profileInput);
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
/** The same slice under another index-time profile. */
const otherProfile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({ ...profileInput, exactTitle: false });
const otherProfileFingerprint = coreSearchStructuredProfileFingerprint(otherProfile);

/** Attested folded forms. Lexeme 12 = stěna. */
const forms: ReadonlyMap<string, readonly number[]> = new Map([
  ['stena', [12]],
  ['stenu', [12]],
]);
const lexicon: MorphologyLexicon = {
  identity: Schema.decodeSync(MorphologyIdentitySchema)(identityInput),
  lookup: (folded) => forms.get(folded) ?? [],
};
const lexicalScopeInput = {
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'store-one',
  tenantId,
} as const;
const lexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScopeInput);
const englishScope = Schema.decodeSync(LexicalScopeSchema)({ ...lexicalScopeInput, actualLanguage: 'en' });
const otherStorefrontScope = Schema.decodeSync(LexicalScopeSchema)({ ...lexicalScopeInput, storefrontId: 'store-two' });
const foreignTenantScope = Schema.decodeSync(LexicalScopeSchema)({ ...lexicalScopeInput, tenantId: otherTenantId });

// A test owner adapter: coverage is accepted as stated; the fences under test are Core's.
const registrationOf = (
  overrides: Partial<CoreSearchProjectionRegistration> = {},
): CoreSearchProjectionRegistration => ({
  projectionKey: projection.projectionKey,
  sources: [{ moduleId: unit.moduleId, resourceType: unit.resourceType }],
  structured: {
    lexicalScope: (target) => (target.projection.sliceKey === projection.sliceKey ? lexicalScope : undefined),
    profile: () => profile,
  },
  validateCoverage: () => Effect.void,
  workers: [
    {
      producerModuleKey: unit.moduleId,
      topic: 'test.catalog.changed.v1',
      workerKey: 'test.discovery.project-products',
    },
  ],
  writerModuleKey: projection.writerModuleKey,
  ...overrides,
});
const registration = registrationOf();
const unstructuredRegistration: CoreSearchProjectionRegistration = {
  projectionKey: plainProjection.projectionKey,
  sources: registration.sources,
  validateCoverage: registration.validateCoverage,
  workers: registration.workers,
  writerModuleKey: registration.writerModuleKey,
};

const ready: MorphologyDictionaryPort['readiness'] = { identity: lexicon.identity, kind: 'ready' };
const withMorphology = (
  factory: ReturnType<typeof makeInMemoryCoreSearchStructuredSearch>,
  supplied: MorphologyLexicon | null = lexicon,
  readiness: MorphologyDictionaryPort['readiness'] | null = ready,
) => {
  const configured = factory.pipe(
    Effect.provideService(StructuredMorphologyLexicons, { resolve: () => supplied ?? undefined }),
  );
  return readiness === null
    ? configured
    : configured.pipe(
        Effect.provideService(MorphologyDictionary, { analyze: () => Effect.succeed({ kind: 'unknown' }), readiness }),
      );
};
/** The decorator over a new in-memory projection store of the same registrations, as a consumer builds it. */
const storesOf = (
  registrations: readonly CoreSearchProjectionRegistration[],
  supplied: MorphologyLexicon | null = lexicon,
  readiness: MorphologyDictionaryPort['readiness'] | null = ready,
) =>
  withMorphology(makeInMemoryCoreSearchStructuredSearch(registrations), supplied, readiness).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
const stores = (supplied: MorphologyLexicon | null = lexicon) => storesOf([registration], supplied);

type Member = CoreSearchStructuredDocumentInput['members'][number];
const variant = (key: string, color: string, size: string, price: string): Member => ({
  facets: [
    { facet: 'color', values: [{ kind: 'term', value: color }] },
    { facet: 'size', values: [{ kind: 'term', value: size }] },
  ],
  fields: [{ role: 'variant-label', text: `${color} ${size}` }],
  key,
  metrics: [{ key: 'price', value: { kind: 'known', value: price } }],
});
const product = (
  resourceId: string,
  title: string,
  structured: Partial<CoreSearchStructuredDocumentInput> = {},
  projectionVersion = '1',
) => ({
  archived: false,
  facets: [],
  metadata: [],
  projectionVersion,
  ref: { moduleId: unit.moduleId, resourceId, resourceType: unit.resourceType, tenantId },
  searchableText: [],
  sourceRevision: 'rev-1',
  structured: {
    codes: [],
    facets: [],
    fields: [{ role: 'title', text: title }],
    members: [],
    metrics: [],
    ...structured,
  },
  title,
});

/** Red M at 100 and blue XL at 500: red and XL never meet on one variant. */
const holder = product('p-holder', 'Držák na stěnu', {
  codes: [{ kind: 'sku', state: 'current', target: 'p-holder', value: 'TR-001' }],
  members: [variant('holder-red-m', 'red', 'm', '100'), variant('holder-blue-xl', 'blue', 'xl', '500')],
});
const shelf = product('p-shelf', 'Polička na zeď', { members: [variant('shelf-red-xl', 'red', 'xl', '300')] });
const phone = product('p-phone', 'phone', { metrics: [{ key: 'price', value: { kind: 'known', value: '900' } }] });
const catalog = [holder, shelf, phone];
type ProjectedDocument = Omit<ReturnType<typeof product>, 'structured'>;
/** A document of an unstructured projection: searchable text, no structured content. */
const plain = (resourceId: string, title: string): ProjectedDocument => ({
  archived: false,
  facets: [],
  metadata: [],
  projectionVersion: '1',
  ref: { moduleId: unit.moduleId, resourceId, resourceType: unit.resourceType, tenantId },
  searchableText: [],
  sourceRevision: 'rev-1',
  title,
});

interface Fence {
  readonly active: string;
  readonly invalidation: string;
}
const initialFence: Fence = { active: '0', invalidation: '0' };
const begin = (
  search: InMemoryCoreSearchStructuredSearch,
  generationKey: string,
  rebuildVersion: string,
  fence: Fence = initialFence,
  target: typeof unit = unit,
) =>
  search.projectionStore.rebuildGeneration(
    {
      ...target,
      expectedActiveRevision: fence.active,
      expectedInvalidationRevision: fence.invalidation,
      generationKey,
      kind: 'begin',
      rebuildVersion,
    },
    worker(),
  );
const stage = (
  search: InMemoryCoreSearchStructuredSearch,
  generationKey: string,
  documents: readonly ProjectedDocument[],
  target: typeof unit = unit,
) =>
  search.projectionStore.rebuildGeneration({ ...target, documents, generationKey, kind: 'stage', page: 0 }, worker());
const activate = (
  search: InMemoryCoreSearchStructuredSearch,
  generationKey: string,
  staged: { readonly digest: string; readonly documentCount: number },
  fence: Fence = initialFence,
  target: typeof unit = unit,
) =>
  search.projectionStore.rebuildGeneration(
    {
      ...target,
      coverage: { basis: 'owner-current' },
      expectedActiveRevision: fence.active,
      expectedDigest: staged.digest,
      expectedDocumentCount: staged.documentCount,
      expectedInvalidationRevision: fence.invalidation,
      generationKey,
      kind: 'activate',
    },
    worker(),
  );
const upsert = (search: InMemoryCoreSearchStructuredSearch, changeKey: string, document: ProjectedDocument) =>
  search.projectionStore.applyChange({ changeKey, mutation: { document, kind: 'upsert', projection } }, worker());
/** Begins, stages one page and activates a generation. */
const rebuild = (
  search: InMemoryCoreSearchStructuredSearch,
  generationKey: string,
  documents: readonly ProjectedDocument[],
  rebuildVersion = '10',
  fence: Fence = initialFence,
  target: typeof unit = unit,
) =>
  Effect.gen(function* rebuildGeneration() {
    yield* begin(search, generationKey, rebuildVersion, fence, target);
    const staged = yield* stage(search, generationKey, documents, target);
    return yield* activate(search, generationKey, staged, fence, target);
  });
const checkpoint = (search: InMemoryCoreSearchStructuredSearch, fence: Fence, target: typeof unit = unit) =>
  search.projectionStore.checkpoint(
    {
      ...target,
      coverage: { basis: 'owner-current' },
      expectedActiveRevision: fence.active,
      expectedInvalidationRevision: fence.invalidation,
    },
    worker(),
  );

interface LexicalOptions {
  readonly morphology?: boolean;
  readonly prefix?: boolean;
  readonly typo?: boolean;
}
const slot = (text: string, index: number): LexicalRequestInput['slots'][number] => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});
/** One mandatory token slot per whitespace-separated word of the query. */
const lexicalOf = (query: string, options: LexicalOptions = {}) => {
  const [first = query, ...rest] = query.split(/\s+/u);
  return {
    query,
    request: {
      policy: {
        morphology: options.morphology === true ? { identity: identityInput, kind: 'enabled' } : { kind: 'disabled' },
        prefix: options.prefix ?? true,
        synonyms: false,
        typo: options.typo === true ? { exceptions: [], kind: 'enabled', long: 2, medium: 1 } : { kind: 'disabled' },
      },
      rules: [],
      scope: lexicalScopeInput,
      slots: [slot(first, 0), ...rest.map((text, index) => slot(text, index + 1))],
    } satisfies LexicalRequestInput,
  };
};
const relevance: CoreSearchStructuredPageRequestInput['order'] = {
  adjustments: [],
  classWeights: { A: 1000, B: 300, C: 100, D: 10 },
  kind: 'relevance',
  priorities: CORE_SEARCH_TIER_MECHANISMS,
};
const requestOf = (
  overrides: Partial<CoreSearchStructuredPageRequestInput> = {},
): CoreSearchStructuredPageRequestInput => ({
  binding: 'configuration-1',
  counts: [],
  filters: [],
  include: { matchedMembers: 5, total: true },
  order: { kind: 'name' },
  pageSize: 20,
  profileFingerprint,
  unit,
  ...overrides,
});
const read = (
  search: InMemoryCoreSearchStructuredSearch,
  overrides: Partial<CoreSearchStructuredPageRequestInput> = {},
  principalScope: OperationalScope = scope,
) => search.structuredStore.queryPage(requestOf(overrides), principalScope);
const text = (search: InMemoryCoreSearchStructuredSearch, query: string, options: LexicalOptions = {}) =>
  read(search, { lexical: lexicalOf(query, options), order: relevance });
const ids = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);
const tiers = (page: CoreSearchStructuredPage) =>
  page.hits.map(({ document, tier }) => ({ id: document.ref.resourceId, tier }));
const failureTag = <Value, Failure extends { readonly _tag: string }>(effect: Effect.Effect<Value, Failure>) =>
  Effect.flip(effect).pipe(Effect.map(({ _tag }) => _tag));
const UNAVAILABLE = 'CoreSearchProjectionUnavailable';
const INVALID = 'CoreSearchProjectionInvalid';

const checkMetricPages = (
  search: InMemoryCoreSearchStructuredSearch,
  direction: 'asc' | 'desc',
  pairs: readonly (readonly string[])[],
  pageSize: number,
) =>
  Effect.gen(function* metricPages() {
    const order = { direction, kind: 'metric', members: 'all', metric: 'price' } as const;
    const expected: readonly (readonly string[])[] = pageSize === 1 ? pairs.flat().map((id) => [id]) : pairs;
    const initial: readonly CoreSearchStructuredPage[] = [];
    const pages = yield* Effect.reduce(
      expected,
      () => initial,
      (previous, pageIds) => {
        const after = previous.at(-1)?.next;
        if (previous.length > 0) {
          expect(after).toBeDefined();
        }
        const request = { order, pageSize };
        return read(search, after === undefined ? request : { after, ...request }).pipe(
          Effect.map((page) => {
            expect(ids(page)).toEqual(pageIds);
            return [...previous, page];
          }),
        );
      },
    );
    expect(pages.flatMap(ids)).toEqual(pairs.flat());
    expect(pages.at(-1)?.next).toBeUndefined();
  });

describe('structured reads of the active generation', () => {
  it.effect('checks owner evidence for the entire corpus even when a typo matches only one hit', () =>
    Effect.gen(function* constrainedReads() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, catalog);
      const { queryPage, readFacetDictionary } = search.structuredStore;
      const request = requestOf({ lexical: lexicalOf('phnoe', { prefix: false, typo: true }), order: relevance });
      const dictionary = { binding: 'b'.repeat(64), profileFingerprint, unit };
      const approved = {
        activeGenerationKey: generationOne,
        activeRevision: '1',
        invalidationRevision: '0',
        publishedResourceIds: ['p-phone', 'p-shelf', 'p-holder'],
        resourceIds: ['p-phone', 'p-shelf', 'p-holder'],
      };
      expect(ids(yield* queryPage(request, scope, approved))).toEqual(['p-phone']);
      expect(yield* readFacetDictionary(dictionary, scope, approved)).toEqual(
        yield* readFacetDictionary(dictionary, scope),
      );
      const shelfOnly = { ...approved, resourceIds: ['p-shelf'] };
      for (const hidden of [
        request,
        requestOf({ lexical: lexicalOf('phone'), order: relevance }),
        requestOf({ codes: { compatibility: 'strict', prefix: false, probes: ['TR-001'] } }),
      ]) {
        expect(ids(yield* queryPage(hidden, scope, shelfOnly))).toEqual([]);
      }
      const counted = yield* queryPage(
        requestOf({ counts: [{ facet: 'color', kind: 'terms', limit: 10 }] }),
        scope,
        shelfOnly,
      );
      expect(counted.total).toBe(1);
      expect(counted.counts).toEqual([{ facet: 'color', kind: 'terms', values: [{ count: 1, value: 'red' }] }]);
      const { next } = yield* queryPage(requestOf({ pageSize: 1 }), scope, approved);
      expect(next).toBeDefined();
      if (next !== undefined) {
        const continuation = requestOf({ after: next, pageSize: 1 });
        expect(
          yield* failureTag(queryPage(continuation, scope, { ...approved, resourceIds: ['p-holder', 'p-shelf'] })),
        ).toBe(INVALID);
        expect(
          ids(yield* queryPage(continuation, scope, { ...approved, resourceIds: approved.resourceIds.toReversed() })),
        ).toEqual(['p-phone']);
      }
      for (const constraint of [
        { ...approved, activeGenerationKey: generationTwo },
        { ...approved, activeRevision: '2' },
        { ...approved, invalidationRevision: '1' },
        { ...approved, publishedResourceIds: ['p-phone'], resourceIds: ['p-phone'] },
        { ...approved, publishedResourceIds: ['p-phone', 'p-shelf', 'p-shelf'], resourceIds: [] },
        { ...approved, publishedResourceIds: ['p-phone', 'p-shelf', 'extra'], resourceIds: [] },
        { ...approved, resourceIds: [...approved.resourceIds, 'extra'] },
        { ...approved, resourceIds: ['p-phone', 'p-shelf', 'p-Holder'] },
        { ...approved, resourceIds: ['p-phone', 'p-shelf', 'p-shelf'] },
      ]) {
        expect(yield* failureTag(queryPage(request, scope, constraint))).toBe(UNAVAILABLE);
        expect(yield* failureTag(readFacetDictionary(dictionary, scope, constraint))).toBe(UNAVAILABLE);
      }
      const wirePage = { ...request, constraint: approved };
      const wireDictionary = { ...dictionary, constraint: approved };
      expect(yield* failureTag(queryPage(wirePage, scope))).toBe(INVALID);
      expect(yield* failureTag(readFacetDictionary(wireDictionary, scope))).toBe(INVALID);
    }),
  );

  it.effect('publishes only approved facet metadata and preserves a known empty dictionary', () =>
    Effect.gen(function* approvedDictionary() {
      const binding = 'b'.repeat(64);
      const search = yield* storesOf([
        registrationOf({
          structured: { facetDictionaryBinding: binding, lexicalScope: () => lexicalScope, profile: () => profile },
        }),
      ]);
      const publishedResourceIds = ['red', 'blue'];
      const facet = 'color';
      const entry = (term: string) => ({ facet, payload: term, term });
      yield* rebuild(
        search,
        generationOne,
        publishedResourceIds.map((term) =>
          product(term, term, {
            facetDictionary: { binding, entries: [entry(term)] },
            facets: [{ facet, values: [{ kind: 'term', value: term }] }],
          }),
        ),
      );
      for (const resourceIds of [['red'], []]) {
        const constraint = {
          activeGenerationKey: generationOne,
          activeRevision: '1',
          invalidationRevision: '0',
          publishedResourceIds,
          resourceIds,
        };
        const dictionary = yield* search.structuredStore.readFacetDictionary(
          { binding, profileFingerprint, unit },
          scope,
          constraint,
        );
        expect(dictionary.entries).toEqual(resourceIds.map(entry));
        const page = yield* search.structuredStore.queryPage(requestOf(), scope, constraint);
        expect(ids(page)).toEqual(resourceIds);
        expect(page.total).toBe(resourceIds.length);
      }
    }),
  );

  it.effect('requires a nonempty publication of at most 30 resources even for an exact match', () =>
    Effect.gen(function* boundedApproval() {
      for (const size of [0, 30, 31]) {
        const search = yield* stores();
        const resourceIds = Array.from({ length: size }, (_, i) => `resource-${i}`);
        const started = yield* begin(search, generationOne, '1');
        const staged =
          size === 0
            ? started
            : yield* stage(
                search,
                generationOne,
                resourceIds.map((id) => product(id, id)),
              );
        yield* activate(search, generationOne, staged);
        const constrained = search.structuredStore.queryPage(requestOf(), scope, {
          activeGenerationKey: generationOne,
          activeRevision: '1',
          invalidationRevision: '0',
          publishedResourceIds: resourceIds,
          resourceIds,
        });
        if (size === 30) {
          expect((yield* constrained).total).toBe(size);
        } else {
          expect(yield* failureTag(constrained)).toBe(UNAVAILABLE);
        }
      }
    }),
  );

  it.effect('answers text through the builder, the compiler and the evaluator', () =>
    Effect.gen(function* lexicalRead() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, catalog);

      // Every slot, any order, word prefix is direct.
      const direct = yield* text(search, 'STEN drzak');
      expect(tiers(direct)).toEqual([{ id: 'p-holder', tier: 'direct' }]);
      expect(direct.total).toBe(1);
      expect(direct.basis).toEqual({
        activeRevision: '1',
        fingerprint: direct.basis.fingerprint,
        invalidationRevision: '0',
        scopeId: '1',
      });
      expect(yield* text(search, 'sten chybi')).toMatchObject({ hits: [], total: 0 });

      // Only an attested inflection matches, through the lexicon the store was given.
      const inflected = yield* text(search, 'stena', { morphology: true, prefix: false });
      expect(tiers(inflected)).toEqual([{ id: 'p-holder', tier: 'morphology' }]);
      expect(ids(yield* text(search, 'stena', { prefix: false }))).toEqual([]);

      // The typo dictionary is the vocabulary of the active generation.
      const typo = yield* text(search, 'phnoe', { prefix: false, typo: true });
      expect(tiers(typo)).toEqual([{ id: 'p-phone', tier: 'typo' }]);
      expect(ids(yield* text(search, 'phnoe', { prefix: false }))).toEqual([]);
    }),
  );

  it.effect('keeps filters on one member and counts prospectively', () =>
    Effect.gen(function* memberFilters() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, catalog);

      // The holder has red and XL, on different variants.
      const coherent = yield* read(search, {
        filters: [
          { facet: 'color', kind: 'terms', values: ['red'] },
          { facet: 'size', kind: 'terms', values: ['xl'] },
        ],
      });
      expect(ids(coherent)).toEqual(['p-shelf']);
      expect(coherent.hits[0]?.matchedMembers).toEqual(['shelf-red-xl']);

      // A count of a value is the real result with that value added to its own facet.
      const counted = yield* read(search, {
        counts: [
          { facet: 'color', kind: 'terms', limit: 10 },
          { facet: 'size', kind: 'terms', limit: 10 },
        ],
        filters: [{ facet: 'color', kind: 'terms', values: ['red'] }],
      });
      expect(ids(counted)).toEqual(['p-holder', 'p-shelf']);
      expect(counted.total).toBe(2);
      expect(counted.counts).toEqual([
        {
          facet: 'color',
          kind: 'terms',
          // Blue joins red in the facet's own selection: both products carry one of them.
          values: [
            { count: 2, value: 'blue' },
            { count: 2, value: 'red' },
          ],
        },
        {
          facet: 'size',
          kind: 'terms',
          // The holder's XL variant is blue, so XL with red counts the shelf only.
          values: [
            { count: 1, value: 'm' },
            { count: 1, value: 'xl' },
          ],
        },
      ]);
    }),
  );

  it.effect('pages through equal and unknown metrics by resource id in both directions', () =>
    Effect.gen(function* metricTies() {
      const search = yield* stores();
      const priced = (id: string, title: string, value: string) =>
        product(id, title, { metrics: [{ key: 'price', value: { kind: 'known', value } }] });
      yield* rebuild(search, generationOne, [
        priced('t1', 'Zeta', '100'),
        priced('t2', 'Alfa', '100'),
        product('t3', 'Yota'),
        product('t4', 'Beta'),
        priced('t5', 'Omega', '50'),
      ]);

      const ascending = [['t5', 't1'], ['t2', 't3'], ['t4']];
      const descending = [['t1', 't2'], ['t5', 't3'], ['t4']];
      yield* checkMetricPages(search, 'asc', ascending, 1);
      yield* checkMetricPages(search, 'asc', ascending, 2);
      yield* checkMetricPages(search, 'desc', descending, 1);
      yield* checkMetricPages(search, 'desc', descending, 2);
    }),
  );

  it.effect('orders by the minimum metric, protects a current code and pages by keyset', () =>
    Effect.gen(function* orders() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, catalog);

      const cheapest = yield* read(search, {
        order: { direction: 'asc', kind: 'metric', members: 'all', metric: 'price' },
      });
      expect(cheapest.hits.map(({ document, metric }) => [document.ref.resourceId, metric?.value])).toEqual([
        ['p-holder', '100'],
        ['p-shelf', '300'],
        ['p-phone', '900'],
      ]);

      const coded = yield* read(search, {
        codes: { compatibility: 'strict', prefix: false, probes: ['TR-001'] },
        order: relevance,
      });
      expect(ids(coded)).toEqual(['p-holder']);
      expect(coded.hits[0]?.protected).toBe(true);
      expect(coded.hits[0]?.codeMatches).toEqual([{ kind: 'sku', state: 'current', target: 'p-holder' }]);

      // A pin puts an ordinary text hit first, and never ahead of the current code (R7).
      const pinned: Partial<CoreSearchStructuredPageRequestInput> = {
        lexical: lexicalOf('na'),
        order: { ...relevance, adjustments: [{ kind: 'pin', order: 0, resourceId: 'p-shelf' }] },
      };
      const unpinned = yield* text(search, 'na');
      expect(ids(unpinned)).toEqual(['p-holder', 'p-shelf']);
      expect(ids(yield* read(search, pinned))).toEqual(['p-shelf', 'p-holder']);
      const contested = yield* read(search, {
        ...pinned,
        codes: { compatibility: 'strict', prefix: false, probes: ['TR-001'] },
      });
      expect(contested.hits.map(({ document, protected: kept }) => [document.ref.resourceId, kept])).toEqual([
        ['p-holder', true],
        ['p-shelf', false],
      ]);

      // Folded title keys in code point order: "drzak…", "phone", "policka…".
      const first = yield* read(search, { pageSize: 2 });
      expect(ids(first)).toEqual(['p-holder', 'p-phone']);
      expect(first.total).toBe(3);
      const { next } = first;
      expect(next).toBeDefined();
      if (next === undefined) {
        return;
      }
      const last = yield* read(search, { after: next, pageSize: 2 });
      expect(ids(last)).toEqual(['p-shelf']);
      expect(last.next).toBeUndefined();
    }),
  );
});

/** Two group units beside the Products: other projections of the same slice, with the same profile. */
const groupUnitOf = (projectionKey: string) => ({ ...unit, projection: { ...projection, projectionKey } });
const categoriesUnit = groupUnitOf('test.categories');
const contentUnit = groupUnitOf('test.content');
const groupRegistrations = [
  registration,
  registrationOf({ projectionKey: categoriesUnit.projection.projectionKey }),
  registrationOf({ projectionKey: contentUnit.projection.projectionKey }),
];
const groupOf = (target: typeof unit, query: string, options: LexicalOptions = {}, pageSize = 2) => ({
  binding: 'configuration-1',
  lexical: lexicalOf(query, options),
  order: relevance,
  pageSize,
  profileFingerprint,
  unit: target,
});
const groupIds = (page: CoreSearchStructuredPage) =>
  (page.groups ?? []).map(({ hits }) => hits.map(({ ref }) => ref.resourceId));

describe('group pages beside a page', () => {
  it.effect('reads each group unit in the snapshot of the page, by its own vocabulary and page size', () =>
    Effect.gen(function* groupPages() {
      const search = yield* storesOf(groupRegistrations);
      yield* rebuild(search, generationOne, catalog);
      yield* rebuild(
        search,
        generationOne,
        [product('c-phones', 'Telefony'), product('c-holders', 'Držáky na telefony'), product('c-cases', 'Pouzdra')],
        '10',
        initialFence,
        categoriesUnit,
      );
      yield* rebuild(
        search,
        generationOne,
        [product('a-guide', 'Jak vybrat telefon')],
        '10',
        initialFence,
        contentUnit,
      );
      const request = requestOf({ lexical: lexicalOf('phone'), order: relevance });

      const page = yield* search.structuredStore.queryPage(request, scope, undefined, [
        groupOf(categoriesUnit, 'telefony'),
        groupOf(contentUnit, 'telefony'),
      ]);
      expect(ids(page)).toEqual(['p-phone']);
      // The exact title first, each group cut at its own page size; Content's "telefon" is not "telefony".
      expect(groupIds(page)).toEqual([['c-phones', 'c-holders'], []]);
      expect(page.groups?.[0]?.basis).toMatchObject({ activeRevision: '1', invalidationRevision: '0' });

      // A typo finds a group through the group unit's own typo vocabulary, not the Products'.
      const typo = yield* search.structuredStore.queryPage(request, scope, undefined, [
        groupOf(categoriesUnit, 'pouzdar', { prefix: false, typo: true }),
      ]);
      expect(groupIds(typo)).toEqual([['c-cases']]);

      // No group named, no groups answered.
      expect((yield* search.structuredStore.queryPage(request, scope)).groups).toBeUndefined();
    }),
  );

  it.effect('fails the whole read for a group unit that does not serve, and refuses a malformed group list', () =>
    Effect.gen(function* groupGate() {
      const search = yield* storesOf(groupRegistrations);
      yield* rebuild(search, generationOne, catalog);
      yield* rebuild(search, generationOne, [product('c-phones', 'Telefony')], '10', initialFence, categoriesUnit);
      const request = requestOf({ lexical: lexicalOf('phone'), order: relevance });
      const withGroups = (groups: readonly ReturnType<typeof groupOf>[]) =>
        search.structuredStore.queryPage(request, scope, undefined, groups);

      expect(
        yield* failureTag(withGroups([groupOf(categoriesUnit, 'telefony'), groupOf(contentUnit, 'telefony')])),
      ).toBe(UNAVAILABLE);
      expect(
        yield* failureTag(
          withGroups([{ ...groupOf(categoriesUnit, 'telefony'), profileFingerprint: otherProfileFingerprint }]),
        ),
      ).toBe(UNAVAILABLE);
      const group = groupOf(categoriesUnit, 'telefony');
      expect(yield* failureTag(withGroups([group, group]))).toBe(INVALID);
      expect(yield* failureTag(withGroups([group, groupOf(contentUnit, 'x'), groupOf(unit, 'x')]))).toBe(INVALID);
      expect(yield* failureTag(withGroups([{ ...group, pageSize: 25 }]))).toBe(INVALID);
    }),
  );
});

describe('fences', () => {
  it.effect('pages a pinned rebuild in staged order only for its registered worker', () =>
    Effect.gen(function* readRebuildPages() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, [shelf, { ...holder, sourceRevision: 'rev-2' }, phone]);
      const page = { expectedActiveRevision: '1', expectedInvalidationRevision: '0', limit: 2, offset: 0, unit };
      const context = worker();
      const readPage = (overrides: Partial<typeof page>, reader = context) =>
        search.projectionStore.readRebuildPageForWorker({ ...page, ...overrides }, reader);
      expect(yield* readPage({})).toEqual([
        { resourceId: 'p-shelf', sourceRevision: 'rev-1' },
        { resourceId: 'p-holder', sourceRevision: 'rev-2' },
      ]);
      expect(yield* readPage({ offset: 2 })).toEqual([{ resourceId: 'p-phone', sourceRevision: 'rev-1' }]);
      expect(yield* readPage({ offset: 3 })).toEqual([]);
      for (const bounds of [{ limit: 201 }, { limit: 0 }, { offset: -1 }, { offset: 0.5 }, { offset: 2_147_483_648 }]) {
        expect(yield* failureTag(readPage(bounds))).toBe(INVALID);
      }
      yield* Effect.flip(readPage({ expectedActiveRevision: '0' }));
      yield* Effect.flip(readPage({ expectedInvalidationRevision: '1' }));
      expect(yield* failureTag(readPage({}, worker({ workerKey: 'test.discovery.other' })))).toBe(INVALID);
    }),
  );

  it.effect('serves a staged generation only after activation and then only that generation', () =>
    Effect.gen(function* activation() {
      const search = yield* stores();
      yield* begin(search, generationOne, '10');
      yield* stage(search, generationOne, catalog);
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);

      const oldTitle = 'phonb phonc phond phonf phong phonh';
      yield* rebuild(search, generationTwo, [product('p-old-a', oldTitle), product('p-old-b', oldTitle)]);
      expect(ids(yield* read(search))).toEqual(['p-old-a', 'p-old-b']);

      // A staged successor is invisible; the active generation keeps answering.
      const fence = { active: '1', invalidation: '0' };
      yield* begin(search, generationThree, '20', fence);
      yield* stage(search, generationThree, [shelf, phone]);
      const before = yield* read(search);
      expect(ids(before)).toEqual(['p-old-a', 'p-old-b']);
      expect(before.basis.scopeId).toBe('2');

      yield* rebuild(search, generationThree, [shelf, phone], '20', fence);
      const after = yield* read(search);
      expect(ids(after)).toEqual(['p-phone', 'p-shelf']);
      expect(after.basis).toMatchObject({ activeRevision: '2', scopeId: '3' });
      // The typo vocabulary of the superseded generation is gone with it.
      expect(ids(yield* text(search, 'phonk', { prefix: false, typo: true }))).toEqual(['p-phone']);
    }),
  );

  it.effect('closes reads on invalidation and reopens them with the change at the checkpoint', () =>
    Effect.gen(function* invalidation() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, catalog);
      const first = yield* read(search, { pageSize: 1 });
      expect(first.next).toBeDefined();

      yield* search.projectionStore.invalidate({ ...unit, changeKey: 'change-1' }, worker());
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);
      const fence = yield* search.projectionStore.applyChange(
        {
          changeKey: 'change-1',
          mutation: { document: product('p-new', 'Nový držák', {}, '11'), kind: 'upsert', projection },
        },
        worker(),
      );
      expect(fence).toEqual({ invalidationRevision: '1' });
      expect(yield* failureTag(text(search, 'drzak'))).toBe(UNAVAILABLE);

      yield* checkpoint(search, { active: '2', invalidation: '1' });
      const changed = yield* text(search, 'drzak');
      expect(ids(changed).toSorted()).toEqual(['p-holder', 'p-new']);
      expect(changed.basis).toMatchObject({ activeRevision: '2', invalidationRevision: '1', scopeId: '1' });
      // A cursor of the earlier basis cannot continue.
      const { next } = first;
      expect(next === undefined ? undefined : yield* failureTag(read(search, { after: next, pageSize: 1 }))).toBe(
        INVALID,
      );

      yield* search.projectionStore.applyChange(
        {
          changeKey: 'change-2',
          mutation: { kind: 'delete', projection, projectionVersion: '12', ref: holder.ref },
        },
        worker(),
      );
      yield* checkpoint(search, { active: '3', invalidation: '2' });
      expect(ids(yield* text(search, 'drzak'))).toEqual(['p-new']);
      expect(
        ids(yield* read(search, { codes: { compatibility: 'strict', prefix: false, probes: ['TR-001'] } })),
      ).toEqual([]);
    }),
  );

  it.effect('keeps the index unchanged when the projection store refuses a change', () =>
    Effect.gen(function* refusedChange() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, catalog);
      // A registered change at or below the rebuild version is stale.
      const refused = yield* failureTag(
        search.projectionStore.applyChange(
          {
            changeKey: 'change-1',
            mutation: { document: product('p-stale', 'Starý držák', {}, '10'), kind: 'upsert', projection },
          },
          worker(),
        ),
      );
      expect(refused).toBe(INVALID);
      // The change is known, so reads stay closed until a checkpoint covers it.
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);
      yield* checkpoint(search, { active: '1', invalidation: '1' });
      expect(ids(yield* text(search, 'drzak'))).toEqual(['p-holder']);
    }),
  );

  it.effect('refuses a foreign profile, tenant, slice scope and a malformed request', () =>
    Effect.gen(function* readGate() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, catalog);

      expect(yield* failureTag(read(search, { profileFingerprint: otherProfileFingerprint }))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search, {}, principal(otherTenantId)))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search, { unit: unconfiguredUnit }))).toBe(UNAVAILABLE);

      const malformed = yield* Effect.flip(read(search, { lexical: lexicalOf('tajny dotaz'), pageSize: 0 }));
      expect(Predicate.isTagged(malformed, INVALID)).toBe(true);
      // The submitted request, and with it the customer's query, is not retained.
      expect(Predicate.isTagged(malformed, INVALID) ? malformed.cause : undefined).toEqual({
        kind: expect.any(String),
      });
    }),
  );

  it.effect('never indexes or reads a morphology profile without its lexicon', () =>
    Effect.gen(function* missingLexicon() {
      const search = yield* stores(null);
      const started = yield* begin(search, generationOne, '10');
      expect(yield* failureTag(stage(search, generationOne, catalog))).toBe(UNAVAILABLE);
      const state = yield* search.projectionStore.readGenerationForWorker(unit, worker());
      expect(state.stage).toMatchObject({ documentCount: 0, nextPage: 0 });

      // An empty generation needs no lexicon to build; reading it still does.
      expect((yield* activate(search, generationOne, started)).status).toBe('active');
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);
      expect(
        yield* failureTag(read(search, { codes: { compatibility: 'strict', prefix: false, probes: ['TR-001'] } })),
      ).toBe(UNAVAILABLE);
    }),
  );

  it.effect('resolves the morphology lexicon before rejecting a duplicate on a new page', () =>
    Effect.gen(function* lexiconBeforeDuplicate() {
      let resolved: MorphologyLexicon | null = lexicon;
      const search = yield* makeInMemoryCoreSearchStructuredSearch([registration]).pipe(
        Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore([registration])),
        Effect.provideService(StructuredMorphologyLexicons, { resolve: () => resolved ?? undefined }),
      );
      yield* begin(search, generationOne, '10');
      yield* stage(search, generationOne, [phone]);
      resolved = null;
      const next = search.projectionStore.rebuildGeneration(
        { ...unit, documents: [phone], generationKey: generationOne, kind: 'stage', page: 1 },
        worker(),
      );
      expect(yield* failureTag(next)).toBe(UNAVAILABLE);
      resolved = lexicon;
      expect(yield* failureTag(next)).toBe(INVALID);
    }),
  );

  it.effect('resolves the morphology lexicon before rejecting a newer staged document', () =>
    Effect.gen(function* lexiconBeforeDocumentVersion() {
      const search = yield* stores(null);
      yield* begin(search, generationOne, '10');
      expect(yield* failureTag(stage(search, generationOne, [{ ...phone, projectionVersion: '11' }]))).toBe(
        UNAVAILABLE,
      );
    }),
  );

  it.effect('rejects a foreign-tenant staged document before indexing any document on the page', () =>
    Effect.gen(function* validateStagedTenant() {
      const lookups: string[] = [];
      const recording: MorphologyLexicon = {
        identity: lexicon.identity,
        lookup: (folded) => {
          lookups.push(folded);
          return lexicon.lookup(folded);
        },
      };
      const search = yield* stores(recording);
      yield* begin(search, generationOne, '10');
      const foreign = { ...phone, ref: { ...phone.ref, tenantId: otherTenantId } };
      expect(yield* failureTag(stage(search, generationOne, [holder, foreign]))).toBe(INVALID);
      expect(lookups).toEqual([]);
    }),
  );

  it.effect('validates a fresh upsert before resolving the morphology lexicon', () =>
    Effect.gen(function* validationBeforeLexicon() {
      const search = yield* stores(null);
      const started = yield* begin(search, generationOne, '10');
      yield* activate(search, generationOne, started);
      const document = { ...phone, projectionVersion: '11' };
      expect(yield* failureTag(upsert(search, 'invalid-phone', { ...document, title: ' ' }))).toBe(INVALID);
      expect(yield* failureTag(upsert(search, 'valid-phone', document))).toBe(UNAVAILABLE);
    }),
  );

  it.effect('rejects a superseded change key before resolving the lexicon', () =>
    Effect.gen(function* supersededChange() {
      const search = yield* stores(null);
      const started = yield* begin(search, generationOne, '10');
      yield* activate(search, generationOne, started);
      yield* search.projectionStore.invalidate({ ...unit, changeKey: 'change-a' }, worker());
      yield* search.projectionStore.invalidate({ ...unit, changeKey: 'change-b' }, worker());
      expect(yield* failureTag(upsert(search, 'change-a', { ...phone, projectionVersion: '11' }))).toBe(INVALID);
    }),
  );

  it.effect('checks persisted live rows and tombstones before resolving the lexicon', () => {
    const kinds = ['upsert', 'delete'] as const;
    return Effect.forEach(
      kinds,
      (kind) =>
        Effect.gen(function* persistedVersionBeforeLexicon() {
          let resolved: MorphologyLexicon | null = kind === 'upsert' ? lexicon : null;
          const search = yield* makeInMemoryCoreSearchStructuredSearch([registration]).pipe(
            Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore([registration])),
            Effect.provideService(StructuredMorphologyLexicons, { resolve: () => resolved ?? undefined }),
          );
          const started = yield* begin(search, generationOne, '10');
          yield* activate(search, generationOne, started);
          yield* kind === 'upsert'
            ? upsert(search, 'persist-phone', { ...phone, projectionVersion: '12' })
            : search.projectionStore.applyChange(
                { changeKey: 'persist-phone', mutation: { kind, projection, projectionVersion: '12', ref: phone.ref } },
                worker(),
              );
          resolved = null;
          expect(yield* failureTag(upsert(search, 'older-phone', { ...phone, projectionVersion: '11' }))).toBe(INVALID);
          expect(yield* failureTag(upsert(search, 'newer-phone', { ...phone, projectionVersion: '13' }))).toBe(
            UNAVAILABLE,
          );
        }),
      { discard: true },
    );
  });

  it.effect('rejects a page exceeding declared coverage before resolving the lexicon', () =>
    Effect.gen(function* coverageBeforeLexicon() {
      const search = yield* stores(null);
      yield* search.projectionStore.rebuildGeneration(
        {
          ...unit,
          expectedActiveRevision: initialFence.active,
          expectedDocumentCount: 0,
          expectedInvalidationRevision: initialFence.invalidation,
          generationKey: generationOne,
          kind: 'begin',
          rebuildVersion: '10',
        },
        worker(),
      );
      expect(yield* failureTag(stage(search, generationOne, [phone]))).toBe(INVALID);
    }),
  );

  it.effect('rejects a stale upsert version before resolving the lexicon', () =>
    Effect.gen(function* rebuildVersionBeforeLexicon() {
      const search = yield* stores(null);
      const started = yield* begin(search, generationOne, '10');
      yield* activate(search, generationOne, started);
      expect(yield* failureTag(upsert(search, 'stale-phone', { ...phone, projectionVersion: '10' }))).toBe(INVALID);
      expect(yield* failureTag(upsert(search, 'new-phone', { ...phone, projectionVersion: '11' }))).toBe(UNAVAILABLE);
    }),
  );

  it.effect('refuses another storefront of the tenant for text, browse and code-only reads', () =>
    Effect.gen(function* foreignStorefront() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, catalog);
      const foreign = storefront('store-two');
      const codes = { codes: { compatibility: 'strict', prefix: false, probes: ['TR-001'] } } as const;

      expect(yield* failureTag(read(search, {}, foreign))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search, codes, foreign))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search, { lexical: lexicalOf('drzak'), order: relevance }, foreign))).toBe(
        UNAVAILABLE,
      );
      // Counts and totals are part of the refused answer, not only the hits.
      expect(yield* failureTag(read(search, { counts: [{ facet: 'color', kind: 'terms', limit: 10 }] }, foreign))).toBe(
        UNAVAILABLE,
      );

      const own = storefront('store-one');
      expect(ids(yield* read(search, {}, own))).toEqual(['p-holder', 'p-phone', 'p-shelf']);
      expect(ids(yield* read(search, codes, own))).toEqual(['p-holder']);
    }),
  );

  it.effect('refuses writes to an unconfigured slice or a scope of another tenant or language', () =>
    Effect.forEach([englishScope, foreignTenantScope, undefined], (configured) =>
      Effect.gen(function* invalidBinding() {
        const search = yield* storesOf([
          registrationOf({
            structured: { lexicalScope: () => configured, profile: () => profile },
          }),
        ]);
        expect(yield* failureTag(begin(search, generationOne, '10'))).toBe(INVALID);
      }),
    ),
  );

  it.layer(CzechMorphologyDictionaryLive)('Czech morphology', (suite) => {
    suite.effect('builds and reads with the public Czech morphology layer', () =>
      Effect.gen(function* liveMorphology() {
        const dictionary = yield* MorphologyDictionary;
        expect(dictionary.readiness.kind).toBe('ready');
        if (dictionary.readiness.kind !== 'ready') {
          return;
        }
        const configured = yield* Schema.decodeEffect(CoreSearchStructuredProfileSchema)({
          ...profileInput,
          analyzer: { identity: dictionary.readiness.identity, kind: 'morphology' },
        });
        const registrations = [
          registrationOf({ structured: { lexicalScope: () => lexicalScope, profile: () => configured } }),
        ];
        const search = yield* makeInMemoryCoreSearchStructuredSearch(registrations).pipe(
          Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
        );
        yield* rebuild(search, generationOne, [phone]);
        yield* checkpoint(search, { active: '1', invalidation: '0' });
        expect(
          ids(yield* read(search, { profileFingerprint: coreSearchStructuredProfileFingerprint(configured) })),
        ).toEqual(['p-phone']);
      }),
    );
  });

  const nonReadyDictionaries = [
    null,
    { kind: 'unavailable', reason: 'not-loaded' },
    { identity: { ...identityInput, analyzerVersion: 'other' }, kind: 'ready' },
  ] as const;
  it.effect('requires matching dictionary readiness for both browse and text', () =>
    Effect.all(
      nonReadyDictionaries.map((readiness) =>
        Effect.gen(function* unavailableReadiness() {
          const search = yield* storesOf([registration], lexicon, readiness);
          yield* rebuild(search, generationOne, [phone]);
          expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);
          expect(yield* failureTag(text(search, 'phone'))).toBe(UNAVAILABLE);
        }),
      ),
    ),
  );

  it.effect('indexes a slice whose profile the registration keys by the complete projection unit', () =>
    Effect.gen(function* unitKeyedProfile() {
      const profiles = new Map([[coreSearchStableJson(unit), profile]]);
      const seen: CoreSearchProjectionUnit[] = [];
      const keyed = registrationOf({
        structured: {
          lexicalScope: () => lexicalScope,
          profile: (target) => {
            seen.push(target);
            return profiles.get(coreSearchStableJson(target));
          },
        },
      });
      const search = yield* storesOf([keyed]);
      yield* rebuild(search, generationOne, catalog);
      expect(ids(yield* text(search, 'drzak'))).toEqual(['p-holder']);
      // The resolver only ever sees the four-field unit, never a command.
      expect(new Set(seen.map((target) => Object.keys(target).toSorted().join(',')))).toEqual(
        new Set(['moduleId,projection,resourceType,tenantId']),
      );
      // A slice the registration has no profile for is refused, not silently left unindexed.
      expect(yield* failureTag(begin(search, generationTwo, '10', initialFence, unconfiguredUnit))).toBe(INVALID);
    }),
  );

  it.effect('refuses a checkpoint once the registered profile differs from the active generation', () =>
    Effect.gen(function* profileDrift() {
      let current = profile;
      const search = yield* storesOf([
        registrationOf({ structured: { lexicalScope: () => lexicalScope, profile: () => current } }),
      ]);
      yield* rebuild(search, generationOne, catalog);
      yield* search.projectionStore.invalidate({ ...unit, changeKey: 'change-1' }, worker());
      current = otherProfile;

      expect(yield* failureTag(checkpoint(search, { active: '1', invalidation: '1' }))).toBe(INVALID);
      const fenced = yield* search.projectionStore.readGenerationForWorker(unit, worker());
      expect(fenced).toMatchObject({ coveredInvalidationRevision: '0', invalidationRevision: '1' });
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search, { profileFingerprint: otherProfileFingerprint }))).toBe(UNAVAILABLE);

      // The profile the generation was built under reopens it.
      current = profile;
      yield* checkpoint(search, { active: '1', invalidation: '1' });
      expect(ids(yield* read(search))).toEqual(['p-holder', 'p-phone', 'p-shelf']);
    }),
  );

  it.effect('closes reads when the registered profile changes after activation', () =>
    Effect.gen(function* profileChange() {
      let current = profile;
      const search = yield* storesOf([
        registrationOf({ structured: { lexicalScope: () => lexicalScope, profile: () => current } }),
      ]);
      yield* rebuild(search, generationOne, catalog);
      expect(ids(yield* read(search))).toHaveLength(3);
      current = otherProfile;
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search, { profileFingerprint: otherProfileFingerprint }))).toBe(UNAVAILABLE);
    }),
  );

  it.effect('keeps serving the same scope when an activation is replayed', () =>
    Effect.gen(function* replayedActivation() {
      const search = yield* stores();
      yield* begin(search, generationOne, '10');
      const staged = yield* stage(search, generationOne, catalog);
      const first = yield* activate(search, generationOne, staged);
      const before = yield* read(search);
      expect(yield* activate(search, generationOne, staged)).toEqual(first);
      const after = yield* read(search);
      expect(after.basis).toEqual(before.basis);
      expect(after.basis.scopeId).toBe('1');
      expect(ids(after)).toEqual(ids(before));
    }),
  );

  it.effect('refuses an activation replay after the registered storefront changes', () =>
    Effect.gen(function* reboundActivationReplay() {
      let current = lexicalScope;
      const search = yield* storesOf([
        registrationOf({ structured: { lexicalScope: () => current, profile: () => profile } }),
      ]);
      yield* begin(search, generationOne, '10');
      const staged = yield* stage(search, generationOne, [phone]);
      yield* activate(search, generationOne, staged);

      current = otherStorefrontScope;
      const refused = yield* Effect.flip(activate(search, generationOne, staged));
      expect(Predicate.isTagged(refused, INVALID)).toBe(true);
      expect(refused.reason).toBe(
        'Core Search structured slice differs from the one pinned to this generation; rebuild the slice',
      );
      expect(yield* search.projectionStore.readGenerationForWorker(unit, worker())).toMatchObject({
        activeGenerationKey: generationOne,
        activeRevision: '1',
      });
      expect(yield* failureTag(read(search, {}, storefront('store-two')))).toBe(UNAVAILABLE);
      current = lexicalScope;
      expect(ids(yield* read(search))).toEqual(['p-phone']);
    }),
  );

  it.effect('authenticates the worker before the lexicon or the page of a slice is used', () =>
    Effect.gen(function* foreignWorker() {
      const lookups: string[] = [];
      const counting: MorphologyLexicon = {
        identity: lexicon.identity,
        lookup: (folded) => {
          lookups.push(folded);
          return lexicon.lookup(folded);
        },
      };
      const search = yield* stores(counting);
      yield* begin(search, generationOne, '10');
      const foreign = worker({ consumerModuleKey: 'test.foreign' });
      const refused = search.projectionStore.rebuildGeneration(
        { ...unit, documents: catalog, generationKey: generationOne, kind: 'stage', page: 0 },
        foreign,
      );
      expect(yield* failureTag(refused)).toBe(INVALID);
      expect(lookups).toEqual([]);

      const staged = yield* stage(search, generationOne, catalog);
      yield* activate(search, generationOne, staged);
      const indexed = lookups.length;
      expect(indexed).toBeGreaterThan(0);
      const changed = search.projectionStore.applyChange(
        {
          changeKey: 'change-1',
          mutation: { document: product('p-new', 'Nová stěna', {}, '11'), kind: 'upsert', projection },
        },
        foreign,
      );
      expect(yield* failureTag(changed)).toBe(INVALID);
      expect(lookups).toHaveLength(indexed);
    }),
  );

  it.effect('commits the change it indexed when the caller alters its input behind a waiting checkpoint', () =>
    Effect.gen(function* detachedChange() {
      const entered = yield* Deferred.make<null>();
      const release = yield* Deferred.make<null>();
      let suspended = false;
      const gated = registrationOf({
        validateCoverage: () =>
          suspended ? Deferred.succeed(entered, null).pipe(Effect.andThen(Deferred.await(release))) : Effect.void,
      });
      const search = yield* storesOf([gated]);
      yield* rebuild(search, generationOne, [phone]);

      // The checkpoint holds the unit while its owner validates coverage.
      suspended = true;
      const checking = yield* checkpoint(search, { active: '1', invalidation: '0' }).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const first = product('p-a', 'Alfa držák', {}, '11');
      const input = { changeKey: 'change-1', mutation: { document: first, kind: 'upsert' as const, projection } };
      const changing = yield* search.projectionStore.applyChange(input, worker()).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      input.mutation.document = product('p-b', 'Beta držák', {}, '11');
      suspended = false;
      yield* Deferred.succeed(release, null);
      yield* Fiber.join(checking);
      expect(yield* Fiber.join(changing)).toEqual({ invalidationRevision: '1' });

      yield* checkpoint(search, { active: '2', invalidation: '1' });
      expect(ids(yield* text(search, 'drzak'))).toEqual(['p-a']);
      // The projection store holds the same document: the submitted change is a replay for it.
      yield* upsert(search, 'change-1', first);
      const state = yield* search.projectionStore.readGenerationForWorker(unit, worker());
      expect(state).toMatchObject({ activeRevision: '2', latestProjectionVersion: '11' });
    }),
  );

  it.effect('stages the page it indexed when the caller alters its documents behind a waiting activation', () =>
    Effect.gen(function* detachedPage() {
      const entered = yield* Deferred.make<null>();
      const release = yield* Deferred.make<null>();
      let suspended = false;
      const gated = registrationOf({
        validateCoverage: () =>
          suspended ? Deferred.succeed(entered, null).pipe(Effect.andThen(Deferred.await(release))) : Effect.void,
      });
      const search = yield* storesOf([gated]);
      yield* rebuild(search, generationOne, [phone]);
      yield* search.projectionStore.invalidate({ ...unit, changeKey: 'change-1' }, worker());
      const fence = { active: '1', invalidation: '1' };
      yield* begin(search, generationTwo, '20', fence);

      suspended = true;
      const checking = yield* checkpoint(search, fence).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const documents = [shelf];
      const staging = yield* stage(search, generationTwo, documents).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      documents[0] = holder;
      suspended = false;
      yield* Deferred.succeed(release, null);
      yield* Fiber.join(checking);
      const staged = yield* Fiber.join(staging);

      // The digest the store reports is the one of the page that was submitted and indexed.
      const expected = yield* storesOf([registration]);
      yield* begin(expected, generationTwo, '20');
      expect(staged.digest).toBe((yield* stage(expected, generationTwo, [shelf])).digest);
      yield* activate(search, generationTwo, staged, fence);
      expect(ids(yield* read(search))).toEqual(['p-shelf']);
    }),
  );

  it.effect('refuses a write that cannot be detached from its caller', () =>
    Effect.gen(function* uncloneable() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, [phone]);
      const opaque = { basis: () => 'owner-current' };
      const refused = search.projectionStore.checkpoint(
        { ...unit, coverage: opaque, expectedActiveRevision: '1', expectedInvalidationRevision: '0' },
        worker(),
      );
      expect(yield* failureTag(refused)).toBe(INVALID);

      // A change that cannot be copied still names itself: reads close for it.
      const change = search.projectionStore.applyChange(
        {
          changeKey: 'change-1',
          mutation: { document: { ...product('p-a', 'Alfa', {}, '11'), extra: opaque }, kind: 'upsert', projection },
        },
        worker(),
      );
      expect(yield* failureTag(change)).toBe(INVALID);
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);
      const state = yield* search.projectionStore.readGenerationForWorker(unit, worker());
      expect(state).toMatchObject({ activeRevision: '1', invalidationRevision: '1' });
    }),
  );

  it.effect('keeps the index with the projection store when an activation is interrupted', () =>
    Effect.gen(function* interrupted() {
      const entered = yield* Deferred.make<null>();
      let suspended = false;
      const gated = registrationOf({
        validateCoverage: () =>
          suspended ? Deferred.succeed(entered, null).pipe(Effect.andThen(Effect.never)) : Effect.void,
      });
      const search = yield* storesOf([gated]);
      yield* rebuild(search, generationOne, [phone]);
      const fence = { active: '1', invalidation: '0' };
      yield* begin(search, generationTwo, '20', fence);
      const staged = yield* stage(search, generationTwo, [shelf]);

      suspended = true;
      const activating = yield* activate(search, generationTwo, staged, fence).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(activating);
      suspended = false;

      // Nothing was activated: the first generation answers, and the staged one still can be.
      expect(ids(yield* read(search))).toEqual(['p-phone']);
      expect((yield* activate(search, generationTwo, staged, fence)).status).toBe('active');
      expect(ids(yield* read(search))).toEqual(['p-shelf']);
    }),
  );

  it.effect('fences staging and changes when the registered storefront drifts', () =>
    Effect.gen(function* storefrontDrift() {
      let current = lexicalScope;
      const search = yield* storesOf([
        registrationOf({
          structured: { lexicalScope: () => current, profile: () => profile },
        }),
      ]);
      yield* begin(search, generationOne, '10');
      current = otherStorefrontScope;
      expect(yield* failureTag(begin(search, generationOne, '10'))).toBe(INVALID);
      expect(yield* failureTag(stage(search, generationOne, [shelf]))).toBe(INVALID);
      current = lexicalScope;
      const staged = yield* stage(search, generationOne, [phone]);
      yield* activate(search, generationOne, staged);
      current = otherStorefrontScope;
      expect(yield* failureTag(upsert(search, 'foreign-change', product('foreign', 'Foreign', {}, '11')))).toBe(
        INVALID,
      );
      current = lexicalScope;
      yield* checkpoint(search, { active: '1', invalidation: '1' });
      expect(ids(yield* read(search, {}, storefront('store-one')))).toEqual(['p-phone']);
    }),
  );

  it.effect('checks the storefront pin on a staged page replay without resolving the lexicon', () =>
    Effect.gen(function* replayStorefrontDrift() {
      let current = lexicalScope;
      let resolved: MorphologyLexicon | null = lexicon;
      const registrations = [registrationOf({ structured: { lexicalScope: () => current, profile: () => profile } })];
      const search = yield* makeInMemoryCoreSearchStructuredSearch(registrations).pipe(
        Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
        Effect.provideService(StructuredMorphologyLexicons, { resolve: () => resolved ?? undefined }),
      );
      yield* begin(search, generationOne, '10');
      const staged = yield* stage(search, generationOne, [phone]);
      resolved = null;
      current = otherStorefrontScope;
      expect(yield* failureTag(stage(search, generationOne, [phone]))).toBe(INVALID);
      current = lexicalScope;
      expect(yield* stage(search, generationOne, [phone])).toEqual(staged);
    }),
  );

  it.effect('isolates two same-language units by storefront', () =>
    Effect.gen(function* distinctStorefronts() {
      const search = yield* storesOf([
        registrationOf({
          structured: {
            lexicalScope: (target) =>
              target.projection.sliceKey === projection.sliceKey ? lexicalScope : otherStorefrontScope,
            profile: () => profile,
          },
        }),
      ]);
      yield* rebuild(search, generationOne, [phone]);
      yield* rebuild(search, generationTwo, [shelf], '10', initialFence, unconfiguredUnit);
      const second = { unit: unconfiguredUnit };
      expect(ids(yield* read(search, {}, storefront('store-one')))).toEqual(['p-phone']);
      expect(ids(yield* read(search, second, storefront('store-two')))).toEqual(['p-shelf']);
      expect(yield* failureTag(read(search, {}, storefront('store-two')))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search, second, storefront('store-one')))).toBe(UNAVAILABLE);
    }),
  );

  it.effect('keeps reads closed when indexing a change dies or the change is interrupted', () =>
    Effect.gen(function* stoppedChanges() {
      const crashing = yield* stores({
        identity: lexicon.identity,
        lookup: (folded) => {
          if (folded === 'defect') {
            return expect.unreachable('test lexicon defect');
          }
          return lexicon.lookup(folded);
        },
      });
      yield* rebuild(crashing, generationOne, [phone]);
      const outcome = yield* Effect.exit(upsert(crashing, 'crash', product('p-crash', 'Defect', {}, '11')));
      expect(Exit.hasDies(outcome)).toBe(true);

      const inner = makeInMemoryCoreSearchProjectionStore([registration]);
      const entered = yield* Deferred.make<null>();
      const interruptible = yield* withMorphology(makeInMemoryCoreSearchStructuredSearch([registration])).pipe(
        Effect.provideService(CoreSearchProjectionStore, {
          ...inner,
          invalidate: (input, context) =>
            inner.invalidate(input, context).pipe(
              Effect.tap(() => Deferred.succeed(entered, null)),
              Effect.andThen(Effect.never),
            ),
        }),
      );
      yield* rebuild(interruptible, generationOne, [phone]);
      const changing = yield* upsert(interruptible, 'interrupt', product('p-interrupt', 'Interrupted', {}, '11')).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(changing);

      yield* Effect.forEach([crashing, interruptible], (search) =>
        Effect.gen(function* closedFence() {
          expect(yield* search.projectionStore.readGeneration(unit, scope)).toMatchObject({
            activeRevision: '1',
            coveredInvalidationRevision: '0',
            invalidationRevision: '1',
          });
          expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);
        }),
      );
    }),
  );

  it.effect('closes reads when the owner binds the slice to another storefront', () =>
    Effect.gen(function* rebound() {
      let current = lexicalScope;
      const search = yield* storesOf([
        registrationOf({ structured: { lexicalScope: () => current, profile: () => profile } }),
      ]);
      yield* rebuild(search, generationOne, catalog);
      expect(ids(yield* read(search, {}, storefront('store-one')))).toHaveLength(3);

      // Same unit, another storefront: the documents of the first one are not its documents.
      current = otherStorefrontScope;
      const counts = { counts: [{ facet: 'color', kind: 'terms', limit: 10 }] } as const;
      expect(yield* failureTag(read(search, {}, storefront('store-two')))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search, counts, storefront('store-two')))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search, {}, storefront('store-one')))).toBe(UNAVAILABLE);
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);

      // A generation begun under the new binding is the new storefront's.
      yield* rebuild(search, generationTwo, [shelf], '20', { active: '1', invalidation: '0' });
      expect(ids(yield* read(search, {}, storefront('store-two')))).toEqual(['p-shelf']);
      expect(yield* failureTag(read(search, {}, storefront('store-one')))).toBe(UNAVAILABLE);
    }),
  );

  it.effect('returns hits a reader cannot use to change the index', () =>
    Effect.gen(function* detachedHits() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, catalog);
      const pristine = yield* read(search);
      const first = yield* read(search);
      const [hit] = first.hits;
      expect(hit).toBeDefined();
      if (hit === undefined) {
        return;
      }
      Object.assign(hit.document, { title: 'Změněno' });
      Object.assign(hit.document.ref, { resourceId: 'p-changed' });
      Object.assign(hit, { matchedMembers: ['changed'] });

      const second = yield* read(search);
      expect(second).toEqual(pristine);
      expect(second.basis).toEqual(first.basis);
      expect(second.hits[0]?.document).toMatchObject({ ref: holder.ref, title: holder.title });
    }),
  );

  it.effect('never serves an index the projection store has moved past', () =>
    Effect.gen(function* bypassedWrite() {
      const inner = makeInMemoryCoreSearchProjectionStore([registration]);
      const search = yield* withMorphology(makeInMemoryCoreSearchStructuredSearch([registration])).pipe(
        Effect.provideService(CoreSearchProjectionStore, inner),
      );
      yield* rebuild(search, generationOne, catalog);
      expect(ids(yield* read(search))).toHaveLength(3);

      // A worker that writes to the undecorated store: the index no longer is the active revision.
      yield* inner.applyChange(
        {
          changeKey: 'change-1',
          mutation: { kind: 'delete', projection, projectionVersion: '11', ref: holder.ref },
        },
        worker(),
      );
      const fence = { active: '2', invalidation: '1' };
      expect(yield* failureTag(checkpoint(search, fence))).toBe(INVALID);
      yield* inner.checkpoint(
        {
          ...unit,
          coverage: { basis: 'owner-current' },
          expectedActiveRevision: '2',
          expectedInvalidationRevision: '1',
        },
        worker(),
      );
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);

      // The next generation through the decorator is served again.
      yield* rebuild(search, generationTwo, [shelf], '20', fence);
      expect(ids(yield* read(search))).toEqual(['p-shelf']);
    }),
  );

  it.effect('keeps both documents of two concurrent changes', () =>
    Effect.gen(function* concurrentChanges() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, [phone]);
      yield* Effect.all(
        [
          upsert(search, 'change-a', product('p-a', 'Alfa držák', {}, '11')),
          upsert(search, 'change-b', product('p-b', 'Beta držák', {}, '12')),
        ],
        { concurrency: 2 },
      );
      yield* checkpoint(search, { active: '3', invalidation: '2' });
      const page = yield* read(search);
      expect(ids(page).toSorted()).toEqual(['p-a', 'p-b', 'p-phone']);
      expect(page.basis).toMatchObject({ activeRevision: '3', invalidationRevision: '2' });
    }),
  );

  it.effect('refuses an oversized page before resolving a missing morphology lexicon', () =>
    Effect.gen(function* budgetBeforeLexicon() {
      const search = yield* stores(null);
      yield* begin(search, generationOne, '10');
      const members = Array.from({ length: 1000 }, (_, index): Member => ({
        facets: [],
        fields: [],
        key: `member-${index}`,
        metrics: [],
      }));
      const wide = Array.from({ length: 21 }, (_, index) => product(`p-wide-${index}`, 'Sada', { members }));
      expect(yield* failureTag(stage(search, generationOne, wide))).toBe(INVALID);
      expect(yield* failureTag(stage(search, generationOne, wide.slice(0, 20)))).toBe(UNAVAILABLE);
      expect((yield* search.projectionStore.readGenerationForWorker(unit, worker())).stage).toMatchObject({
        documentCount: 0,
        nextPage: 0,
      });
    }),
  );

  it.effect('refuses a page over the member budget without staging it', () =>
    Effect.gen(function* pageBudget() {
      const search = yield* stores();
      yield* begin(search, generationOne, '10');
      const members = Array.from({ length: 1000 }, (_, index): Member => ({
        facets: [],
        fields: [],
        key: `member-${index}`,
        metrics: [],
      }));
      const wide = Array.from({ length: 21 }, (_, index) => product(`p-wide-${index}`, 'Sada', { members }));
      expect(yield* failureTag(stage(search, generationOne, wide))).toBe(INVALID);
      const state = yield* search.projectionStore.readGenerationForWorker(unit, worker());
      expect(state.stage).toMatchObject({ documentCount: 0, nextPage: 0 });
      // A page within the budget is staged.
      expect((yield* stage(search, generationOne, wide.slice(0, 20))).documentCount).toBe(20);
    }),
  );
});

const retiredUnit = Schema.decodeSync(CoreSearchProjectionUnitSchema)(unit);
const plainRetiredUnit = Schema.decodeSync(CoreSearchProjectionUnitSchema)(plainUnit);

describe('generation retirement', () => {
  it.effect('deletes a superseded generation in bounded batches and leaves the active one readable', () =>
    Effect.gen(function* superseded() {
      const search = yield* stores();
      const retire = (maxRows: number, context = worker()) =>
        search.structuredStore.retireGenerations({ maxRows, unit: retiredUnit }, context);
      yield* rebuild(search, generationOne, catalog);
      expect(yield* retire(100)).toEqual({ deletedRows: 0, done: true });

      yield* rebuild(search, generationTwo, [phone], '20', { active: '1', invalidation: '0' });
      /*
       * Generation one, as the SQL writer lays it out: 1 code, 4 members (two, one and a virtual
       * one), 2 level-3 value segments (the uniform color and size of the shelf), 7 per-key
       * summaries (color, size and price of the holder and of the shelf, price of the phone), 4 typo
       * terms (drzak, stenu, policka, phone), 4 value keys, 3 structured entries, 3 index entries and
       * the scope row: 29 rows. The scope row is the last one, alone in the last batch.
       */
      expect(yield* retire(7)).toEqual({ deletedRows: 7, done: false });
      expect(yield* retire(7)).toEqual({ deletedRows: 7, done: false });
      expect(yield* retire(7)).toEqual({ deletedRows: 7, done: false });
      expect(yield* retire(7)).toEqual({ deletedRows: 7, done: false });
      expect(yield* retire(7)).toEqual({ deletedRows: 1, done: true });
      expect(yield* retire(7)).toEqual({ deletedRows: 0, done: true });
      expect(ids(yield* read(search))).toEqual(['p-phone']);

      expect(yield* failureTag(retire(0))).toBe(INVALID);
      expect(yield* failureTag(retire(10_001))).toBe(INVALID);
      expect(yield* failureTag(retire(7, worker({ consumerModuleKey: 'test.foreign' })))).toBe(INVALID);
    }),
  );

  it.effect('retires a sourced virtual-member entry by the rows the SQL writer lays out', () =>
    Effect.gen(function* sourcedVirtualMember() {
      const search = yield* stores();
      const retire = (maxRows: number) =>
        search.structuredStore.retireGenerations({ maxRows, unit: retiredUnit }, worker());
      // One sourced title field, no code, no facet, a title too short for the typo vocabulary.
      const boxed = product('p-box', 'Box', {
        fields: [
          {
            role: 'title',
            source: { fact: 'box-title', grants: { display: true, match: true }, revision: '1' },
            text: 'Box',
          },
        ],
      });
      yield* rebuild(search, generationOne, [boxed]);
      const fence = { active: '2', invalidation: '0' };
      yield* rebuild(search, generationTwo, [phone], '20', { active: '1', invalidation: '0' });
      // The occurrence, the virtual member, the price summary and the entry fill the first batch.
      expect(yield* retire(4)).toEqual({ deletedRows: 4, done: false });
      // The key is not new again while its index row and scope row remain.
      expect(yield* failureTag(begin(search, generationOne, '30', fence))).toBe(UNAVAILABLE);
      expect(yield* retire(4)).toEqual({ deletedRows: 2, done: true });
      yield* begin(search, generationOne, '30', fence);
    }),
  );

  it.effect('deletes a staging generation abandoned by a new begin', () =>
    Effect.gen(function* abandoned() {
      const search = yield* stores();
      yield* begin(search, generationOne, '10');
      yield* stage(search, generationOne, [phone]);
      const retire = search.structuredStore.retireGenerations({ maxRows: 100, unit: retiredUnit }, worker());
      // The staging generation is not retired while it is the one being staged.
      expect(yield* retire).toEqual({ deletedRows: 0, done: true });
      // Replaying its begin keeps it.
      yield* begin(search, generationOne, '10');
      expect(yield* retire).toEqual({ deletedRows: 0, done: true });

      yield* begin(search, generationTwo, '10');
      // One member, the price summary, one typo term, one structured entry, one index entry and the scope row.
      expect(yield* retire).toEqual({ deletedRows: 6, done: true });
    }),
  );

  it.effect('keeps a generation resident under its key until it is retired', () =>
    Effect.gen(function* resident() {
      const search = yield* stores();
      const retire = (maxRows: number) =>
        search.structuredStore.retireGenerations({ maxRows, unit: retiredUnit }, worker());
      yield* begin(search, generationOne, '10');
      yield* stage(search, generationOne, [phone]);
      yield* begin(search, generationTwo, '10');
      // The first key again, before retirement: its rows are the staging generation's once more.
      yield* begin(search, generationOne, '10');
      // Only the scope row of the abandoned second generation is retirable.
      expect(yield* retire(100)).toEqual({ deletedRows: 1, done: true });

      // The resident index row of the phone is a duplicate, as it is for the SQL stage.
      expect(yield* failureTag(stage(search, generationOne, [phone]))).toBe(INVALID);
      const staged = yield* stage(search, generationOne, [shelf]);
      expect(staged).toMatchObject({ documentCount: 1, nextPage: 1 });
      // The generation holds two entries, not the one staged document.
      expect(yield* failureTag(activate(search, generationOne, staged))).toBe(INVALID);
      expect(yield* failureTag(read(search))).toBe(UNAVAILABLE);

      yield* begin(search, generationThree, '10');
      /*
       * Generation one: two members, two level-3 value segments and three summaries of the shelf,
       * the price summary of the phone, two typo terms, two value keys, two structured entries, two
       * index entries and the scope row. A key whose retirement started cannot be begun.
       */
      expect(yield* retire(1)).toEqual({ deletedRows: 1, done: false });
      expect(yield* failureTag(begin(search, generationOne, '10'))).toBe(UNAVAILABLE);
      expect(yield* retire(100)).toEqual({ deletedRows: 16, done: true });

      // Retired to the last row, the key is new again and gets a new scope.
      yield* begin(search, generationOne, '10');
      const again = yield* stage(search, generationOne, [phone]);
      expect((yield* activate(search, generationOne, again)).status).toBe('active');
      const page = yield* read(search);
      expect(ids(page)).toEqual(['p-phone']);
      expect(page.basis.scopeId).toBe('4');
    }),
  );

  it.effect('retries a partially retired two-row generation only once retirement finishes', () =>
    Effect.gen(function* partiallyRetired() {
      const search = yield* storesOf([unstructuredRegistration]);
      const retire = () => search.structuredStore.retireGenerations({ maxRows: 1, unit: plainRetiredUnit }, worker());
      yield* rebuild(
        search,
        generationOne,
        [plain('p-first', 'First'), plain('p-second', 'Second')],
        '10',
        initialFence,
        plainUnit,
      );
      const fence = { active: '1', invalidation: '0' };
      yield* rebuild(search, generationTwo, [plain('p-third', 'Third')], '20', fence, plainUnit);
      const resume = begin(search, generationOne, '30', { active: '2', invalidation: '0' }, plainUnit);
      let reads = 0;
      const changingBound = {
        get maxRows() {
          reads += 1;
          return reads <= 3 ? 1 : 2;
        },
        unit: plainRetiredUnit,
      };
      expect(yield* search.structuredStore.retireGenerations(changingBound, worker())).toEqual({
        deletedRows: 1,
        done: false,
      });
      expect(yield* failureTag(begin(search, generationOne, '30', fence, plainUnit))).toBe(INVALID);
      expect(yield* failureTag(resume)).toBe(UNAVAILABLE);
      expect(yield* retire()).toEqual({ deletedRows: 1, done: true });
      expect((yield* resume).status).toBe('staging');
    }),
  );

  it.effect('activates an empty manifest when a resumed generation holds only a tombstone', () =>
    Effect.forEach([unit, plainUnit], (target) =>
      Effect.gen(function* tombstoneCoverage() {
        const search = yield* storesOf([registration, unstructuredRegistration]);
        const document = target === unit ? phone : plain('p-phone', 'phone');
        yield* rebuild(search, generationOne, [document], '10', initialFence, target);
        yield* search.projectionStore.applyChange(
          {
            changeKey: 'delete-phone',
            mutation: {
              kind: 'delete',
              projection: target.projection,
              projectionVersion: '11',
              ref: document.ref,
            },
          },
          worker(),
        );
        const secondFence = { active: '2', invalidation: '1' };
        const second = yield* begin(search, generationTwo, '20', secondFence, target);
        yield* activate(search, generationTwo, second, secondFence, target);
        const fence = { active: '3', invalidation: '1' };
        const started = yield* begin(search, generationOne, '30', fence, target);
        expect(started.documentCount).toBe(0);
        const activated = yield* activate(search, generationOne, started, fence, target);
        expect(activated).toMatchObject({ activeRevision: '4', documentCount: 0, status: 'active' });
        if (target === unit) {
          expect(ids(yield* read(search))).toEqual([]);
          // The tombstone remains a physical row for duplicate detection and retirement.
          const thirdFence = { active: '4', invalidation: '1' };
          const third = yield* begin(search, generationThree, '40', thirdFence);
          yield* activate(search, generationThree, third, thirdFence);
          yield* begin(search, generationOne, '50', { active: '5', invalidation: '1' });
          expect(yield* failureTag(stage(search, generationOne, [phone]))).toBe(INVALID);
        }
      }),
    ),
  );

  it.effect('counts the physical rows a generation holds after an update and a delete', () =>
    Effect.gen(function* physicalRows() {
      const search = yield* stores();
      yield* rebuild(search, generationOne, [phone]);
      yield* upsert(
        search,
        'change-1',
        product(
          'p-phone',
          'tablet',
          {
            facets: [
              { facet: 'color', values: [{ kind: 'term', value: 'red' }] },
              { facet: 'weight', values: [{ kind: 'number', unit: 'kg', value: '2' }] },
            ],
          },
          '11',
        ),
      );
      yield* search.projectionStore.applyChange(
        { changeKey: 'change-2', mutation: { kind: 'delete', projection, projectionVersion: '12', ref: phone.ref } },
        worker(),
      );
      yield* rebuild(search, generationTwo, [shelf], '20', { active: '3', invalidation: '2' });

      /*
       * Generation one holds no searchable document, and still: 2 typo terms (phone at frequency
       * zero, tablet), 2 keys (the term value and the numeric facet with its unit), the tombstone
       * index entry and the scope row.
       */
      const batches = [1, 2, 3, 4, 5, 6].map(() =>
        search.structuredStore.retireGenerations({ maxRows: 1, unit: retiredUnit }, worker()),
      );
      expect(yield* Effect.all(batches, { concurrency: 1 })).toEqual([
        { deletedRows: 1, done: false },
        { deletedRows: 1, done: false },
        { deletedRows: 1, done: false },
        { deletedRows: 1, done: false },
        { deletedRows: 1, done: false },
        { deletedRows: 1, done: true },
      ]);
      expect(yield* search.structuredStore.retireGenerations({ maxRows: 1, unit: retiredUnit }, worker())).toEqual({
        deletedRows: 0,
        done: true,
      });
    }),
  );

  it.effect('retires the index rows of an unstructured registered projection', () =>
    Effect.gen(function* unstructured() {
      const search = yield* storesOf([registration, unstructuredRegistration]);
      const retire = search.structuredStore.retireGenerations({ maxRows: 2, unit: plainRetiredUnit }, worker());
      yield* rebuild(
        search,
        generationOne,
        [plain('p-one', 'Jedna'), plain('p-two', 'Dva')],
        '10',
        initialFence,
        plainUnit,
      );
      expect(yield* retire).toEqual({ deletedRows: 0, done: true });

      // An abandoned staging generation and the superseded active one: index rows only, no scope row.
      const fence = { active: '1', invalidation: '0' };
      yield* begin(search, generationTwo, '20', fence, plainUnit);
      yield* stage(search, generationTwo, [plain('p-three', 'Tři')], plainUnit);
      yield* rebuild(search, generationThree, [plain('p-four', 'Čtyři')], '20', fence, plainUnit);
      expect(yield* retire).toEqual({ deletedRows: 2, done: false });
      expect(yield* retire).toEqual({ deletedRows: 1, done: true });
      expect(yield* retire).toEqual({ deletedRows: 0, done: true });
      // Its reads stay off the structured store.
      expect(yield* failureTag(read(search, { unit: plainUnit }))).toBe(UNAVAILABLE);
    }),
  );

  it.effect('reports retired rows once when retirement meets an activation waiting for its owner', () =>
    Effect.gen(function* interleaved() {
      const entered = yield* Deferred.make<null>();
      const release = yield* Deferred.make<null>();
      let suspended = false;
      const gated = registrationOf({
        validateCoverage: () =>
          suspended ? Deferred.succeed(entered, null).pipe(Effect.andThen(Deferred.await(release))) : Effect.void,
      });
      const search = yield* storesOf([gated]);
      const retire = search.structuredStore.retireGenerations({ maxRows: 100, unit: retiredUnit }, worker());
      yield* rebuild(search, generationOne, [phone]);
      yield* rebuild(search, generationTwo, [shelf], '20', { active: '1', invalidation: '0' });
      const fence = { active: '2', invalidation: '0' };
      yield* begin(search, generationThree, '30', fence);
      const staged = yield* stage(search, generationThree, [holder]);

      suspended = true;
      const activating = yield* activate(search, generationThree, staged, fence).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      const retiring = yield* retire.pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, null);
      expect((yield* Fiber.join(activating)).status).toBe('active');

      /*
       * Generation one: the virtual member, the price summary, one typo term, the entry, the index
       * entry and the scope row. Generation two: one member, two level-3 value segments and three
       * summaries, one typo term, two value keys, the entry, the index entry and the scope row. Each
       * is deleted exactly once.
       */
      expect(yield* Fiber.join(retiring)).toEqual({ deletedRows: 18, done: true });
      expect(yield* retire).toEqual({ deletedRows: 0, done: true });
      expect(ids(yield* read(search))).toEqual(['p-holder']);
    }),
  );
});
