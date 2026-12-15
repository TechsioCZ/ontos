import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import {
  decodeGuestSearchFenceRow,
  guestSearchFenceVerdict,
} from '@app/catalog-selection-contracts/guest-search-fence';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { SignedInStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import {
  CoreSearchProjectionStore,
  ReadPermissionDenied,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  CoreSearchStructuredStore,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { Context, DateTime, Effect, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { storefrontListingQueryOptions } from '../../api/query-live.ts';
import type { DiscoveryQueryServices } from '../../api/query-live.ts';
import { CommerceSearchCapabilitiesLive } from '../../src/capabilities/registry.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import { discoveryLexicalScope, facetOptionsOf, laneStructured } from '../../src/projection/lane-build/descriptor.ts';
import {
  discoveryProjectionUnit,
  discoveryProjectionWorker,
  discoveryReadRegistration,
} from '../../src/projection/run/registration.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { CursorKeyring } from '../../src/query/cursor-keyring.ts';
import { StorefrontFastPathMemo, StorefrontFastPathMemoLive } from '../../src/query/fast-path.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { runProductListing } from '../../src/query/listing.ts';
import { unavailableCoreQuery } from '../../src/query/order.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import type { ReleasedPopulationReader } from '../../src/query/released-population.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import type { RetailAdmission } from '../../src/services/retail-admission.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const principalId = id(3);
const laneId = id(4);
const policyGeneration = id(5);
const storefrontAppId = 'shop-test';
const languageTag = 'en';
const slice = {
  channel: 'B2C',
  languageTag,
  marketId: id(6),
  sellingLegalEntityId: legalEntityId,
  storefrontAppId,
  tenantId,
} as const;
const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: id(7),
    authContextRef: 'unit:shop',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId: id(8),
    legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: storefrontAppId,
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'retail-test', principalId },
);
const catalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: id(9),
  inventoryEpoch: '1',
  locale: languageTag,
  schemaVersion: '1',
  sourceEpoch: '2',
  tenantId,
});
const classification = { assignments: 1, hierarchy: 1 };
const category = {
  categoryRef: {
    moduleId: 'commerce.catalog',
    resourceId: id(10),
    resourceType: 'commerce.catalog.product-category',
    tenantId,
  },
  kind: 'category',
} as const;
const listing = {
  facets: 'include',
  filters: { categories: [category.categoryRef] },
  languageTag,
  pageSize: 1,
  query: 'table',
  sort: 'TITLE_ASC',
} as const;
const product = (n: number): ProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId: id(n),
  resourceType: 'commerce.catalog.product',
  tenantId,
});
// One hit on this page, one on the next page, one outside the entire matching result.
const products = [product(11), product(12), product(13)];
const indexedResourceIds = products.map(({ resourceId }) => resourceId);
const hidden = product(30);
const calls = discoveryQueryCalls('commerce.search.api.storefront-product-search');

const activate = Effect.fnUntraced(function* activate() {
  const { options } = discoveryDefaultsV1;
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options,
  });
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const lexical = yield* discoveryLexicalScope({ language: languageTag, storefrontAppId, tenantId });
  const binding = facetMappingBinding(yield* facetOptionsOf(options));
  const registration = discoveryReadRegistration({
    ...laneStructured({ laneId, tenantId }, profile, lexical),
    facetDictionaryBinding: binding,
  });
  const registrations = [{ ...registration, validateCoverage: () => Effect.void }];
  const memory = yield* makeInMemoryCoreSearchStructuredSearch(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  const worker = attestOutboxWorkerHandlerContext({
    ...discoveryProjectionWorker,
    attemptNumber: 1,
    claimId: laneId,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: unit.projection.writerModuleKey,
    deliveryId: laneId,
    domainEventId: laneId,
    legalEntityScope: 'required',
    messageId: laneId,
    tenantId,
    tenantSequenceNo: 1n,
  });
  const facet = facetKeyOf({ kind: category.kind });
  const term = facetTermOf(category);
  const documents = products.map((ref, index) => {
    const title = index === 2 ? 'Lamp' : `Table ${index}`;
    return {
      archived: false,
      facets: [],
      metadata: [],
      projectionVersion: '1',
      ref,
      searchableText: [],
      sourceRevision: '1',
      structured: {
        codes: [],
        facetDictionary: { binding, entries: [{ facet, payload: coreSearchStableJson(category), term }] },
        facets: [{ facet, values: [{ kind: 'term', value: term }] }],
        fields: [{ role: 't', text: title }],
        members: [],
        metrics: [],
      },
      title,
    };
  });
  const target = { ...unit, generationKey: id(14) };
  const initial = { ...target, expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
  const { readGeneration, rebuildGeneration } = memory.projectionStore;
  yield* rebuildGeneration({ ...initial, kind: 'begin', rebuildVersion: '1' }, worker);
  const { digest, documentCount } = yield* rebuildGeneration({ ...target, documents, kind: 'stage', page: 0 }, worker);
  yield* rebuildGeneration(
    {
      ...initial,
      coverage: { current: true },
      expectedDigest: digest,
      expectedDocumentCount: documentCount,
      kind: 'activate',
    },
    worker,
  );
  const generation = yield* readGeneration(unit, scope);
  const { activeGenerationKey, activeRevision, invalidationRevision, rebuildVersion } = generation;
  expect(generation.stage).toMatchObject({
    activeRevision,
    digest,
    documentCount: products.length,
    generationKey: activeGenerationKey,
    nextPage: 1,
    status: 'active',
  });
  const pin = { activeGenerationKey, activeRevision, digest, documentCount, invalidationRevision, rebuildVersion };
  return { ...memory, generation, pin, profileFingerprint: coreSearchStructuredProfileFingerprint(profile) };
});

interface Scenario {
  readonly approved?: readonly string[];
  readonly cursor?: string;
  readonly disclosure?: 'refused' | 'wrong-generation' | 'revoked' | 'moved' | 'expires';
  readonly fence?: 'classification' | 'policy' | 'catch-up' | 'draft-only' | 'initial-draft';
  readonly filters?: { readonly categories?: readonly (typeof category.categoryRef)[] };
  readonly hiddenProduct?: 'excluded' | 'newly-included' | 'substituted' | 'changed-before-release';
  readonly identity?: 'other-subject' | 'new-evidence';
  readonly inventory?: 'missing' | 'withdrawn' | 'changed';
  readonly renewed?: readonly string[];
}

const admission = (at: DateTime.Utc, identity: Scenario['identity']) => {
  // Vary the subject and the opaque evidence independently: the cursor must bind both.
  const other = identity === 'other-subject';
  const retailProfileId = other ? id(20) : id(21);
  return Schema.decodeUnknownSync(SignedInStorefrontDiscoveryContextSchema)({
    ...slice,
    evaluatedAt: DateTime.formatIso(at),
    evidenceRef: `v1:${(identity === 'new-evidence' ? 'b' : 'c').repeat(64)}`,
    nextApplicabilityBoundary: DateTime.formatIso(DateTime.add(at, { seconds: 30 })),
    principalId: other ? id(22) : id(23),
    retailProfileId,
    storefrontApplicationId: id(24),
    subject: { bindingId: other ? id(25) : id(26), kind: 'RETAIL', profileId: retailProfileId },
    visibility: 'PUBLIC',
  });
};

const fixture = Effect.fnUntraced(function* fixture() {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const { generation, pin, profileFingerprint, projectionStore, structuredStore } = yield* activate();
  const { activeGenerationKey, activeRevision, invalidationRevision } = pin;
  const lane = {
    analyzerIdentity: 'none',
    attributeRoleBindings: {},
    catalogBasis,
    classificationBasis: formatDiscoveryClassificationBasis(classification),
    coreActiveRevision: BigInt(activeRevision),
    coreInvalidationRevision: BigInt(invalidationRevision),
    coverageDigest: `v1-${'a'.repeat(64)}`,
    coverageSetId: id(15),
    laneId,
    policyEpoch: policyGeneration,
    profileFingerprint,
    releaseDeadline: null,
    sealRevision: 1n,
    sliceBasisKey: `v1:${'a'.repeat(64)}`,
    sliceId: id(16),
    state: 'SERVING',
    successor: null,
    tenantId,
    validFrom: DateTime.toDateUtc(DateTime.subtract(now, { seconds: 1 })),
    validUntil: DateTime.toDateUtc(DateTime.add(now, { minutes: 1 })),
  };
  const entry = Option.some({ configurationGeneration: 0, lane, marketId: slice.marketId, sliceState: 'ACTIVE' });
  // Ephemeral test keys, shared by every request of this storefront, including another customer.
  const binding = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ hash: 'SHA-256', name: 'HMAC' }, false, ['sign']),
  );
  const encryption = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ length: 256, name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
  );
  const services = yield* Layer.build(
    Layer.mergeAll(
      CommerceSearchCapabilitiesLive,
      EffectiveConfigurationCacheLive,
      StorefrontFastPathMemoLive,
      Layer.succeed(CoreSearchProjectionStore, projectionStore),
      Layer.succeed(CursorKeyring, {
        active: { binding: Redacted.make(binding), encryption: Redacted.make(encryption), id: 'test' },
      }),
    ),
  );
  const memo = Context.get(services, StorefrontFastPathMemo);
  const initialMemo = yield* Ref.get(memo);
  return ({
    approved = indexedResourceIds,
    cursor,
    disclosure,
    fence,
    filters = listing.filters,
    hiddenProduct,
    identity,
    inventory,
    renewed = approved,
  }: Scenario = {}) => {
    const constraint = {
      activeGenerationKey,
      activeRevision,
      invalidationRevision,
      publishedResourceIds: indexedResourceIds,
      resourceIds: approved,
    };
    const events: string[] = [];
    const observed = hiddenProduct === undefined ? products : [...products, hidden];
    const afterPage = () => events.includes('page');
    const read: ReleasedPopulationReader['read'] = (input) =>
      Effect.sync(() => {
        events.push('inventory');
        expect(input.generation).toEqual(generation);
        expect(input.catalogBasis).toEqual(catalogBasis);
        expect(input.lane).toMatchObject({
          coreActiveRevision: activeRevision,
          coreInvalidationRevision: invalidationRevision,
          laneId,
          state: 'SERVING',
        });
        if (inventory === 'missing' || (afterPage() && inventory === 'withdrawn')) {
          return Option.none();
        }
        const productRefs = afterPage() && inventory === 'changed' ? [...products.slice(0, 2), product(99)] : observed;
        return Option.some({ indexedResourceIds, pin, productRefs });
      });
    const transactionServices: DiscoveryQueryServices = {
      configuration: {
        loadActive: () => Effect.succeed(Option.none()),
        loadHead: () => Effect.succeed({ activeGeneration: 0 }),
        loadRetirements: () => Effect.die('Unexpected retirements'),
        loadRevision: () => Effect.die('Unexpected revision'),
        loadSections: () => Effect.die('Unexpected sections'),
      },
      directory: {
        lookup: (key) =>
          Effect.sync(() => {
            expect(key).toMatchObject(slice);
            return entry;
          }),
      },
      releasedPopulation: { read },
      storefrontFence: {
        catalogStamp: () => Effect.die('A source stamp alone does not establish current classification or policy'),
        generations: () => Effect.die('Unexpected Guest fast-path admission'),
        observe: (key, selectedLane, catalog) =>
          Effect.sync(() => {
            events.push('fence');
            expect(key).toMatchObject(slice);
            expect(selectedLane).toBe(laneId);
            expect(catalog).toEqual({ productIds: [], sourceEpoch: catalogBasis.sourceEpoch });
            const later = afterPage() ? fence : undefined;
            const change = fence === 'initial-draft' ? 'draft-only' : later;
            const draft = change === 'draft-only';
            const pending = { oldestImpactAt: DateTime.toEpochMillis(now), productIds: [] };
            const impacts = change === 'catch-up' ? pending : null;
            const epoch = change === 'catch-up' ? '3' : catalogBasis.sourceEpoch;
            const observedCatalog = {
              fence: change === 'classification' ? { ...classification, hierarchy: 2 } : classification,
              impacts: draft ? { ...pending, draftInsertCount: 1 } : impacts,
              incarnation: catalogBasis.incarnation,
              inventoryEpoch: draft ? '2' : catalogBasis.inventoryEpoch,
              nextBoundary: null,
              sourceEpoch: draft ? '5' : epoch,
            };
            if (draft) {
              const row = Option.getOrThrow(decodeGuestSearchFenceRow(observedCatalog));
              expect(Option.getOrThrow(guestSearchFenceVerdict(row, catalogBasis, now)).searchBasis).toBe('CURRENT');
            }
            return {
              catalog: observedCatalog,
              entry,
              generations: Option.none(),
              policyEpoch: Option.some(change === 'policy' ? id(27) : policyGeneration),
            };
          }),
      },
    };
    const standIn = makeExecutionStandIn(calls, {
      // Any Guest admission, coverage verification, live decision or fallback is a defect.
      answers: {},
      operationAt: now,
      services: () => transactionServices,
    });
    const context = admission(now, identity);
    const disclose: RetailAdmission['disclose'] = Effect.fnUntraced(function* disclose(refs) {
      events.push('disclose');
      expect(standIn.steps.at(-1)?.kind).toBe('end');
      expect(refs).toEqual(observed);
      if (disclosure === 'refused') {
        return yield* new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Retail disclosure denied' });
      }
      if (afterPage() && disclosure === 'revoked') {
        return yield* unavailableCoreQuery();
      }
      if (disclosure === 'expires') {
        if (!afterPage()) {
          return {
            approvedResourceIds: indexedResourceIds,
            policyGeneration,
            validUntil: DateTime.add(now, { milliseconds: 1 }),
          };
        }
        // A later renewal must not extend the validity of the original decision.
        yield* TestClock.adjust(1);
      }
      const moved = disclosure === 'wrong-generation' || (afterPage() && disclosure === 'moved');
      const includeHidden =
        hiddenProduct === 'newly-included' || (afterPage() && hiddenProduct === 'changed-before-release');
      let approvedResourceIds = afterPage() ? renewed : approved;
      if (hiddenProduct === 'substituted') {
        approvedResourceIds = [...indexedResourceIds.slice(0, 2), hidden.resourceId];
      } else if (includeHidden) {
        approvedResourceIds = [...indexedResourceIds, hidden.resourceId];
      }
      return {
        approvedResourceIds,
        policyGeneration: moved ? id(27) : policyGeneration,
        validUntil: context.nextApplicabilityBoundary,
      };
    });
    const store = CoreSearchStructuredStore.of({
      ...structuredStore,
      queryPage: (...args) =>
        Effect.suspend(() => {
          events.push('page');
          expect(args[2]).toMatchObject(constraint);
          return structuredStore.queryPage(...args);
        }),
      readFacetDictionary: (...args) =>
        Effect.suspend(() => {
          events.push('dictionary');
          expect(args[2]).toMatchObject(constraint);
          return structuredStore.readFacetDictionary(...args);
        }),
    });
    const query = { ...listing, filters };
    const request = cursor === undefined ? query : { ...query, cursor };
    const options = { ...storefrontListingQueryOptions(request), requestedMarketId: context.marketId };
    const result = runProductListing(request, options, {
      call: standIn.call,
      retail: { context, disclose },
      scope,
      transaction: standIn.transaction,
    }).pipe(
      Effect.provideService(DiscoveryReadStores, { forLane: () => Effect.succeed(store) }),
      Effect.provide(services),
      Effect.ensuring(
        Effect.gen(function* noGuestMemo() {
          expect(yield* Ref.get(memo)).toBe(initialMemo);
        }),
      ),
    );
    return { events, result };
  };
});

const expectWholePopulation = (events: readonly string[]) => {
  for (const guard of ['inventory', 'disclose', 'fence']) {
    expect(events.filter((event) => event === guard || event === 'dictionary' || event === 'page')).toEqual([
      guard,
      'dictionary',
      'page',
      guard,
    ]);
  }
};

type Attempt = ReturnType<Effect.Success<ReturnType<typeof fixture>>>;
const expectUnavailable = Effect.fnUntraced(function* expectUnavailable({ result }: Attempt) {
  const failure = yield* Effect.flip(result);
  expect(Schema.is(QueryUnavailable)(failure)).toBe(true);
  expect(Object.keys(failure).toSorted()).toEqual(['_tag', 'code', 'retryable']);
  return failure;
});

it.effect(
  'discloses the complete Retail population before facets and matching and again before releasing each page',
  () =>
    Effect.gen(function* checkPages() {
      const attempt = yield* fixture();
      const first = attempt();
      const page = yield* first.result;
      expectWholePopulation(first.events);
      expect(page).toMatchObject({
        appliedSort: listing.sort,
        facets: {
          groups: [{ key: { kind: category.kind }, kind: 'values', values: [{ count: 2, value: category }] }],
          state: 'ready',
        },
        products: {
          hits: [{ identity: { productRef: products[0] }, title: 'Table 0' }],
          next: expect.any(String),
          total: { kind: 'exact', value: 2 },
        },
        state: 'results',
      });
      if (page.state !== 'results' || page.products.next === undefined) {
        yield* Effect.die('Expected a nonterminal Retail listing');
        return;
      }
      const { next: cursor } = page.products;
      const second = attempt({ cursor });
      const terminal = yield* second.result;
      expectWholePopulation(second.events);
      expect(terminal).toMatchObject({
        products: { hits: [{ identity: { productRef: products[1] }, title: 'Table 1' }] },
        state: 'results',
      });
      expect(terminal).not.toHaveProperty('products.next');
      const narrowed = attempt({ approved: indexedResourceIds.slice(0, 2), cursor });
      expect(yield* narrowed.result).toEqual({ state: 'restart_required' });
      expect(narrowed.events).not.toContain('page');
      for (const identity of ['other-subject', 'new-evidence'] as const) {
        const foreign = attempt({ cursor, identity });
        expect(yield* foreign.result).toEqual({ state: 'restart_required' });
        expect(foreign.events).not.toContain('dictionary');
        expect(foreign.events).not.toContain('page');
      }
    }),
);

it.effect('filters before paging, totals and facets even when no indexed Product is approved', () =>
  Effect.gen(function* checkSubset() {
    const attempt = yield* fixture();
    const narrowed = attempt({ approved: indexedResourceIds.slice(1), hiddenProduct: 'excluded' });
    const page = yield* narrowed.result;
    expectWholePopulation(narrowed.events);
    expect(page).toMatchObject({
      facets: { groups: [{ values: [{ count: 1, value: category }] }], state: 'ready' },
      products: { hits: [{ identity: { productRef: products[1] } }], total: { kind: 'exact', value: 1 } },
      state: 'results',
    });
    expect(page).not.toHaveProperty('products.next');
    const empty = attempt({ approved: [], filters: {}, hiddenProduct: 'excluded' });
    const result = yield* empty.result;
    expectWholePopulation(empty.events);
    expect(result).toMatchObject({ products: { hits: [], total: { kind: 'exact', value: 0 } }, state: 'results' });
    expect(result).not.toHaveProperty('products.next');
  }),
);

it.effect('makes hidden-only and unknown categories indistinguishable but allows a valid filter with no matches', () =>
  Effect.gen(function* checkCategoryVisibility() {
    const attempt = yield* fixture();
    const hiddenOnly = yield* expectUnavailable(attempt({ approved: [] }));
    const unknown = yield* expectUnavailable(
      attempt({ approved: [], filters: { categories: [{ ...category.categoryRef, resourceId: id(31) }] } }),
    );
    expect(unknown).toStrictEqual(hiddenOnly);

    // Only the Lamp is approved: its category is visible, but it does not match “table”.
    const page = yield* attempt({ approved: indexedResourceIds.slice(2) }).result;
    expect(page).toMatchObject({ products: { hits: [], total: { kind: 'exact', value: 0 } }, state: 'results' });
    expect(page).not.toHaveProperty('products.next');
  }),
);

it.effect('rejects a changed off-page approval at renewal even within the same policy generation', () =>
  Effect.gen(function* checkRenewal() {
    const attempt = yield* fixture();
    const changed = attempt({ renewed: indexedResourceIds.slice(0, 2) });
    yield* expectUnavailable(changed);
    expect(changed.events.filter((event) => event === 'disclose' || event === 'page')).toEqual([
      'disclose',
      'page',
      'disclose',
    ]);
  }),
);

it.effect('checks excluded Products too and refuses an approved Product absent from the published generation', () =>
  Effect.gen(function* checkMixedCatalog() {
    const attempt = yield* fixture();
    const mixed = attempt({ hiddenProduct: 'excluded' });
    expect(yield* mixed.result).toMatchObject({
      products: { hits: [{ identity: { productRef: products[0] } }], total: { kind: 'exact', value: 2 } },
      state: 'results',
    });
    expectWholePopulation(mixed.events);
    for (const hiddenProduct of ['newly-included', 'substituted'] as const) {
      const refused = attempt({ hiddenProduct });
      yield* expectUnavailable(refused);
      expect(refused.events.filter((event) => event !== 'fence')).toEqual(['inventory', 'disclose']);
    }
    const changed = attempt({ hiddenProduct: 'changed-before-release' });
    yield* expectUnavailable(changed);
    expect(changed.events.filter((event) => event === 'disclose' || event === 'page')).toEqual([
      'disclose',
      'page',
      'disclose',
    ]);
  }),
);

it.effect('does not open a dictionary or page without inventory and a fresh disclosure, even after success', () =>
  Effect.gen(function* checkRefusal() {
    const attempt = yield* fixture();
    yield* attempt().result;
    const missing = attempt({ inventory: 'missing' });
    yield* expectUnavailable(missing);
    expect(missing.events.filter((event) => event !== 'fence')).toEqual(['inventory']);
    for (const disclosure of ['refused', 'wrong-generation'] as const) {
      const refused = attempt({ disclosure });
      yield* expectUnavailable(refused);
      expect(refused.events.filter((event) => event !== 'fence')).toEqual(['inventory', 'disclose']);
    }
  }),
);

it.effect('discards hits, totals, facets and the cursor on refusal, a policy change or expiry during renewal', () =>
  Effect.gen(function* checkDisclosure() {
    const attempt = yield* fixture();
    for (const disclosure of ['revoked', 'moved', 'expires'] as const) {
      const read = attempt({ disclosure });
      yield* expectUnavailable(read);
      expect(read.events.filter((event) => event === 'disclose' || event === 'page')).toEqual([
        'disclose',
        'page',
        'disclose',
      ]);
    }
  }),
);

it.effect(
  'does not release on missing or substituted off-page inventory, a moved policy or stale Catalog metadata',
  () =>
    Effect.gen(function* checkRelease() {
      const attempt = yield* fixture();
      const initial = attempt({ fence: 'initial-draft' });
      yield* expectUnavailable(initial);
      expect(initial.events).toEqual(['inventory', 'fence']);
      for (const change of [
        { inventory: 'withdrawn' },
        { inventory: 'changed' },
        { fence: 'policy' },
        { fence: 'classification' },
        { fence: 'catch-up' },
        { fence: 'draft-only' },
      ] as const) {
        const read = attempt(change);
        yield* expectUnavailable(read);
        expect(read.events).toContain('page');
      }
    }),
);
