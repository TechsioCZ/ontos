import { SignedInDiscoveryDisclosureResponseSchema } from '@app/assortment-contracts/discovery-disclosure';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { SignedInStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { CommerceSearchCategoryHitSchema } from '@app/commerce-search-contracts/domain/identity';
import { StorefrontSearchRequestSchema } from '@app/commerce-search-contracts/storefront-search';
import type { StorefrontSearchResponseSchema } from '@app/commerce-search-contracts/storefront-search';
import { StorefrontSearchSuggestionsRequestSchema } from '@app/commerce-search-contracts/storefront-search-suggestions';
import type { StorefrontSearchSuggestionsResponseSchema } from '@app/commerce-search-contracts/storefront-search-suggestions';
import {
  CoreSearchProjectionStore,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ExecutionStandInAnswers, ExecutionStandInStep } from '@app/core-runtime/testing/sdk';
import { Context, DateTime, Effect, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import type { DiscoveryQueryServices } from '../../api/query-live.ts';
import { runStorefrontSearchSuggestions } from '../../src/api/storefront-search-suggestions.read.ts';
import { runStorefrontSearch } from '../../src/api/storefront-search.read.ts';
import {
  catalogSearchSourceAttestation,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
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
import type { DiscoveryLaneKey } from '../../src/query/slice-directory.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';

/*
 * A signed-in Retail shopper on Full Search and suggestions, through the real storefront reads, Retail admission and
 * query pipeline: Customer Context admits the profile on every request, Assortment discloses each Product of the lane
 * for that profile, and nothing is answered as a Guest.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const principalId = id(3);
const laneId = id(4);
const policyGeneration = id(5);
const marketId = id(6);
const storefrontApplicationId = id(7);
const storefrontAppId = 'shop-retail';
const languageTag = 'en';
const proofOf = (letter: string) => `ccc:discovery:v1:${letter.repeat(16)}.${'q'.repeat(24)}`;
/** Each shopper's opaque proof: two profiles with different ranges, and one whose access was revoked. */
const proofs = { narrow: proofOf('n'), revoked: proofOf('r'), wide: proofOf('w') } as const;
type Shopper = keyof typeof proofs;

const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: id(8),
    authContextRef: 'unit:shop-retail',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId: id(9),
    legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: storefrontAppId,
    trustedStorefrontResourceId: storefrontApplicationId,
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'retail-discovery-test', principalId },
);
const catalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: id(10),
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
    resourceId: id(11),
    resourceType: 'commerce.catalog.product-category',
    tenantId,
  },
  kind: 'category',
} as const;
const product = (resourceId: string): ProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const sharedProduct = product(id(60));
/** Disclosed to the wide shopper only; Assortment excludes it for the narrow one. */
const ownProduct = product(id(61));
const products = [sharedProduct, ownProduct];
const indexedResourceIds = products.map(({ resourceId }) => resourceId);
const titleOf = (ref: ProductRef) => (ref.resourceId === ownProduct.resourceId ? 'Table own' : 'Table shared');
/** The public Category every audience is shown the same way, without a Product count. */
const publicCategoryHit = Schema.decodeUnknownSync(CommerceSearchCategoryHitSchema)({
  identity: category,
  title: 'Tables',
});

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
  const registrations = [
    {
      ...discoveryReadRegistration({
        ...laneStructured({ laneId, tenantId }, profile, lexical),
        facetDictionaryBinding: binding,
      }),
      validateCoverage: () => Effect.void,
    },
  ];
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
  const documents = products.map((ref) => ({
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
      facets: [{ facet, values: [{ kind: 'term' as const, value: term }] }],
      fields: [{ role: 't', text: titleOf(ref) }],
      members: [],
      metrics: [],
    },
    title: titleOf(ref),
  }));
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
  const pin = { activeGenerationKey, activeRevision, digest, documentCount, invalidationRevision, rebuildVersion };
  return { ...memory, generation, pin, profileFingerprint: coreSearchStructuredProfileFingerprint(profile) };
});

/** Customer Context's admission of the shopper behind `proof`, on this B2C storefront, Market and seller. */
const retailAdmission = (
  shopper: Exclude<Shopper, 'revoked'>,
  at: DateTime.Utc,
): SignedInStorefrontDiscoveryContext => {
  const profileId = shopper === 'wide' ? id(20) : id(21);
  return {
    channel: 'B2C',
    evaluatedAt: at,
    evidenceRef: `v1:${(shopper === 'wide' ? 'c' : 'd').repeat(64)}`,
    languageTag,
    marketId,
    nextApplicabilityBoundary: DateTime.add(at, { minutes: 1 }),
    principalId: shopper === 'wide' ? id(22) : id(23),
    retailProfileId: profileId,
    sellingLegalEntityId: legalEntityId,
    storefrontAppId,
    storefrontApplicationId,
    subject: { bindingId: shopper === 'wide' ? id(24) : id(25), kind: 'RETAIL', profileId },
    tenantId,
    visibility: 'PUBLIC',
  };
};

const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});

/** Assortment's decision for every Product of the lane: the included ones and the excluded rest. */
const disclosure = (
  admission: SignedInStorefrontDiscoveryContext,
  included: readonly ProductRef[],
  excluded: readonly ProductRef[],
  at: DateTime.Utc,
) => {
  const context = {
    decisionPurpose: 'VISIBILITY',
    subject: {
      kind: 'IDENTIFIED',
      subject: {
        kind: 'RETAIL_CUSTOMER_PROFILE',
        profileRef: ref(
          'commerce.customer-context',
          'commerce.customer-context.retail-customer-profile',
          admission.retailProfileId,
        ),
      },
    },
    trustedContext: {
      channelRef: ref('commerce.channel', 'commerce.channel.channel', admission.channel),
      commerceMarketRef: ref('commerce.market-catalog', 'commerce.market-catalog.market', admission.marketId),
      operationTime: at,
      sellingLegalEntityRef: ref('core.identity', 'core.identity.legal-entity', admission.sellingLegalEntityId),
      storefrontRef: ref(
        'commerce.storefront-registry',
        'commerce.storefront-registry.storefront-application',
        admission.storefrontApplicationId,
      ),
      tenantId,
    },
  };
  return Schema.decodeUnknownSync(Schema.toType(SignedInDiscoveryDisclosureResponseSchema))({
    admission,
    context,
    excludedProductRefs: excluded,
    inclusions: included.map((productRef, index) => ({
      context,
      coverage: {
        context,
        productRef,
        proof: {
          evidenceRef: ref('commerce.assortment', 'commerce.assortment.decision-evidence', id(200 + index)),
          ownerModuleId: 'commerce.assortment',
        },
        state: 'ESTABLISHED',
      },
      decision: 'INCLUDE',
      productRef,
    })),
    policyGeneration,
  });
};

const searchCalls = discoveryQueryCalls('commerce.search.api.storefront-search');
const resourceIdsOf = (refs: readonly ProductRef[]) => refs.map(({ resourceId }) => resourceId);
const suggestionCalls = discoveryQueryCalls('commerce.search.api.storefront-search-suggestions');
const callName = (step: ExecutionStandInStep) => (step.kind === 'call' ? [step.name] : []);

interface Scenario {
  /** Assortment refuses the disclosure: the access was revoked after Customer Context admitted the shopper. */
  readonly disclosureRevoked?: boolean;
}

const fixture = Effect.fnUntraced(function* fixture() {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const { generation, pin, profileFingerprint, projectionStore, structuredStore } = yield* activate();
  const lane = {
    analyzerIdentity: 'none',
    attributeRoleBindings: {},
    catalogBasis,
    classificationBasis: formatDiscoveryClassificationBasis(classification),
    coreActiveRevision: BigInt(pin.activeRevision),
    coreInvalidationRevision: BigInt(pin.invalidationRevision),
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
  const entry = Option.some({ configurationGeneration: 0, lane, marketId, sliceState: 'ACTIVE' });
  const binding = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ hash: 'SHA-256', name: 'HMAC' }, false, ['sign']),
  );
  const encryption = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ length: 256, name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
  );
  const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
  const services = yield* Layer.build(
    Layer.mergeAll(
      commerceSearchCapabilitiesLayer(
        {
          ...commerceSearchCapabilityStates,
          'catalog.category-public': installed,
          'content.publication': installed,
        },
        [],
        catalogSearchSourceAttestation,
      ),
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
  const stores = DiscoveryReadStores.of({ forLane: () => Effect.succeed(structuredStore) });
  // No signed-in request reads or fills the anonymous memo of the storefront fast path.
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(DiscoveryReadStores, stores),
      Effect.provide(services),
      Effect.ensuring(
        Effect.gen(function* noGuestMemo() {
          expect(yield* Ref.get(memo)).toBe(initialMemo);
        }),
      ),
    );
  return ({ disclosureRevoked = false }: Scenario = {}) => {
    const lookups: DiscoveryLaneKey[] = [];
    const disclosed: { readonly products: readonly string[]; readonly proof: string }[] = [];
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
            lookups.push(key);
            return entry;
          }),
      },
      groups: {
        categories: () => Effect.succeed([publicCategoryHit]),
        content: () => Effect.succeed([]),
      },
      releasedPopulation: {
        read: (input) =>
          Effect.sync(() => {
            expect(input.generation).toEqual(generation);
            return Option.some({ indexedResourceIds, pin, productRefs: products });
          }),
      },
      storefrontFence: {
        catalogStamp: () => Effect.succeed(Option.some('categories-1')),
        generations: () => Effect.die('A signed-in Retail shopper is never served on the storefront fast path'),
        observe: (_key, selectedLane, catalog) =>
          Effect.sync(() => {
            expect(selectedLane).toBe(laneId);
            expect(catalog).toEqual({ productIds: [], sourceEpoch: catalogBasis.sourceEpoch });
            return {
              catalog: {
                fence: classification,
                impacts: null,
                incarnation: catalogBasis.incarnation,
                inventoryEpoch: catalogBasis.inventoryEpoch,
                nextBoundary: null,
                sourceEpoch: catalogBasis.sourceEpoch,
              },
              entry,
              generations: Option.none(),
              policyEpoch: Option.some(policyGeneration),
            };
          }),
      },
    };
    const answers: ExecutionStandInAnswers<typeof searchCalls> = {
      disclosure: (request) =>
        Effect.gen(function* disclose() {
          const at = yield* DateTime.now;
          // A signed-in shopper is never disclosed through the Guest form of the request.
          if (!('discoveryProof' in request)) {
            return yield* Effect.die('Expected the signed-in disclosure request');
          }
          const proof = request.discoveryProof;
          disclosed.push({ products: resourceIdsOf(request.productRefs), proof });
          if (disclosureRevoked) {
            return { _tag: 'Forbidden', reason: 'Retail access revoked' } as const;
          }
          const shopper = proof === proofs.wide ? 'wide' : 'narrow';
          const admission = retailAdmission(shopper, at);
          return {
            _tag: 'Ok',
            value:
              shopper === 'wide'
                ? disclosure(admission, products, [], at)
                : disclosure(admission, [sharedProduct], [ownProduct], at),
          } as const;
        }),
      signedIn: (request) =>
        Effect.gen(function* admit() {
          expect(request).toMatchObject({ channel: 'B2C', languageTag, marketId, storefrontAppId, tenantId });
          const at = yield* DateTime.now;
          if (request.discoveryProof === proofs.wide || request.discoveryProof === proofs.narrow) {
            const shopper = request.discoveryProof === proofs.wide ? 'wide' : 'narrow';
            return { _tag: 'Ok', value: { context: retailAdmission(shopper, at), outcome: 'ADMITTED' } } as const;
          }
          return {
            _tag: 'Ok',
            value: Schema.decodeUnknownSync(signedInStorefrontDiscoveryContextOperation.response)({
              outcome: 'DENIED',
            }),
          } as const;
        }),
    };
    const script = { answers, operationAt: now, services: () => transactionServices };
    const searchOwners = makeExecutionStandIn(searchCalls, script);
    const suggestionOwners = makeExecutionStandIn(suggestionCalls, script);
    const search = (input: typeof StorefrontSearchRequestSchema.Encoded) =>
      provide(
        runStorefrontSearch(Schema.decodeUnknownSync(StorefrontSearchRequestSchema)(input), {
          call: searchOwners.call,
          scope,
          transaction: searchOwners.transaction,
        }),
      ).pipe(Effect.map(({ result }) => result));
    const suggest = (input: typeof StorefrontSearchSuggestionsRequestSchema.Encoded) =>
      provide(
        runStorefrontSearchSuggestions(Schema.decodeUnknownSync(StorefrontSearchSuggestionsRequestSchema)(input), {
          call: suggestionOwners.call,
          scope,
          transaction: suggestionOwners.transaction,
        }),
      ).pipe(Effect.map(({ result }) => result));
    const ownerCalls = () => [...searchOwners.steps, ...suggestionOwners.steps].flatMap(callName);
    return { disclosed, lookups, ownerCalls, search, suggest };
  };
});

const shopper = (who: Shopper) => ({ retail: { discoveryProof: proofs[who], marketId } });
const searchRequest = { languageTag, query: 'table' } as const;

type ReadResult = typeof StorefrontSearchResponseSchema.Type | typeof StorefrontSearchSuggestionsResponseSchema.Type;

/** Which of the two test Products an answer names anywhere: as a hit, a suggestion or inside the payload. */
const productIds = (value: ReadResult): readonly string[] => {
  const text = JSON.stringify(value);
  return indexedResourceIds.filter((resourceId) => text.includes(resourceId));
};

/** The distinct channel and Market of every lane a run looked up. */
const lookups = ({ lookups: keys }: { readonly lookups: readonly DiscoveryLaneKey[] }) => [
  ...new Map(
    keys.map(({ channel, marketId: market }) => [`${channel}:${market}`, { channel, marketId: market }]),
  ).values(),
];

it.effect('answers each signed-in Retail shopper exactly its disclosed range on Full Search and suggestions', () =>
  Effect.gen(function* servesRetail() {
    const attempt = (yield* fixture())();
    const wide = yield* attempt.search({ ...searchRequest, ...shopper('wide') });
    expect(wide).toMatchObject({
      categories: { hits: [publicCategoryHit], state: 'ready' },
      products: { total: { kind: 'exact', value: 2 } },
      state: 'results',
    });
    expect(productIds(wide)).toEqual(indexedResourceIds);
    expect(productIds(yield* attempt.suggest({ ...searchRequest, ...shopper('wide') }))).toEqual(indexedResourceIds);
    // The Product Assortment excludes for this shopper is in no hit, total or suggestion; Categories stay public.
    const narrow = yield* attempt.search({ ...searchRequest, ...shopper('narrow') });
    expect(narrow).toMatchObject({
      categories: { hits: [publicCategoryHit], state: 'ready' },
      products: {
        hits: [{ identity: { productRef: sharedProduct }, title: 'Table shared' }],
        total: { kind: 'exact', value: 1 },
      },
      state: 'results',
    });
    expect(productIds(narrow)).toEqual([sharedProduct.resourceId]);
    expect(productIds(yield* attempt.suggest({ ...searchRequest, ...shopper('narrow') }))).toEqual([
      sharedProduct.resourceId,
    ]);
    // Only the admitted shopper's B2C lane was read, every Product was disclosed with that shopper's own proof, and no
    // Guest admission, Guest coverage or company call was made.
    expect(lookups(attempt)).toEqual([{ channel: 'B2C', marketId }]);
    expect(new Set(attempt.disclosed.map(({ products: refs }) => refs.join(',')))).toEqual(
      new Set([indexedResourceIds.join(',')]),
    );
    expect(new Set(attempt.disclosed.map(({ proof }) => proof))).toEqual(new Set([proofs.wide, proofs.narrow]));
    expect(new Set(attempt.ownerCalls())).toEqual(new Set(['signedIn', 'disclosure']));
  }),
);

it.effect('refuses a revoked shopper on the very next request before any lane is read, never as a Guest', () =>
  Effect.gen(function* revoked() {
    const attempt = (yield* fixture())();
    for (const refused of [
      Effect.flip(attempt.search({ ...searchRequest, ...shopper('revoked') })),
      Effect.flip(attempt.suggest({ ...searchRequest, ...shopper('revoked') })),
    ]) {
      expect(Schema.is(ReadPermissionDenied)(yield* refused)).toBe(true);
    }
    expect(attempt.lookups).toEqual([]);
    expect(attempt.ownerCalls()).toEqual(['signedIn', 'signedIn']);
  }),
);

it.effect('answers unavailable, never a Guest answer, when Assortment refuses the admitted shopper', () =>
  Effect.gen(function* refusedDisclosure() {
    const attempt = (yield* fixture())({ disclosureRevoked: true });
    for (const refused of [
      Effect.flip(attempt.search({ ...searchRequest, ...shopper('wide') })),
      Effect.flip(attempt.suggest({ ...searchRequest, ...shopper('wide') })),
    ]) {
      expect(Schema.is(ReadHandlerUnavailable)(yield* refused)).toBe(true);
    }
    expect(new Set(attempt.ownerCalls())).toEqual(new Set(['signedIn', 'disclosure']));
  }),
);

it.effect("restarts a Full Search cursor presented by another shopper and leaks nothing of the first one's page", () =>
  Effect.gen(function* foreignCursor() {
    const attempt = (yield* fixture())();
    const first = yield* attempt.search({ ...searchRequest, ...shopper('wide'), pageSize: 1 });
    if (first.state !== 'results' || first.products.next === undefined) {
      yield* Effect.die('Expected a continued Full Search');
      return;
    }
    const { next: cursor } = first.products;
    // The same shopper continues to the other Product of its range.
    const second = yield* attempt.search({ ...searchRequest, ...shopper('wide'), cursor, pageSize: 1 });
    expect([...productIds(first), ...productIds(second)].toSorted()).toEqual([...indexedResourceIds].toSorted());
    // A shopper whose range excludes a Product of the first page gets a restart, not the continuation.
    expect(yield* attempt.search({ ...searchRequest, ...shopper('narrow'), cursor, pageSize: 1 })).toEqual({
      state: 'restart_required',
    });
  }),
);
