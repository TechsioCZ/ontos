import { verifyCounterpartyDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-counterparty-discovery-coverage';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { DiscoveryProductHit } from '@app/commerce-search-contracts/domain/discovery-result';
import { CommerceSearchCategoryHitSchema } from '@app/commerce-search-contracts/domain/identity';
import type { CommerceSearchCategoryHit } from '@app/commerce-search-contracts/domain/identity';
import type { StorefrontSearchLink } from '@app/commerce-search-contracts/domain/storefront-link';
import type {
  StorefrontFullSearchResponse,
  StorefrontListingResponse,
  StorefrontSuggestionsResponse,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { StorefrontProductSearchRequestSchema } from '@app/commerce-search-contracts/storefront-product-search';
import { StorefrontSearchRequestSchema } from '@app/commerce-search-contracts/storefront-search';
import { StorefrontSearchSuggestionsRequestSchema } from '@app/commerce-search-contracts/storefront-search-suggestions';
import type { CoreSearchProjectionStoreService, CoreSearchProjectionUnit } from '@app/core-runtime';
import {
  CoreSearchProjectionStore,
  CoreSearchProjectionUnitSchema,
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
import type { ExecutionStandInAnswers } from '@app/core-runtime/testing/sdk';
import { DateTime, Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import type { DiscoveryQueryServices } from '../../api/query-live.ts';
import { runStorefrontProductSearch } from '../../src/api/storefront-product-search.read.ts';
import { runStorefrontSearchSuggestions } from '../../src/api/storefront-search-suggestions.read.ts';
import { runStorefrontSearch } from '../../src/api/storefront-search.read.ts';
import {
  catalogSearchSourceAttestation,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import { StorefrontAddressesLookupService } from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import type { ConfirmLinksRequest } from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import { discoveryLexicalScope, facetOptionsOf, laneStructured } from '../../src/projection/lane-build/descriptor.ts';
import {
  discoveryProjectionUnit,
  discoveryProjectionWorker,
  discoveryReadRegistration,
} from '../../src/projection/run/registration.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { CursorKeyring } from '../../src/query/cursor-keyring.ts';
import { StorefrontFastPathMemoLive } from '../../src/query/fast-path.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import {
  categoryIndexHit,
  groupPointersOf,
  ownerGroupChecks,
  pageChoiceOf,
  withGroupPages,
} from '../support/group-page-fakes.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const principalId = id(3);
const storefrontAppId = 'wholesale';
const storefrontApplicationId = id(4);
/** The language the buyer asks in and Customer Context admits them in. */
const languageTag = 'en';
const marketId = id(6);
const policyEpoch = id(7);
const basisKey = `v1:${'a'.repeat(64)}`;
const companyA = id(40);
const companyB = id(41);
const proofOf = (letter: string) => `ccc:discovery:v1:${letter.repeat(16)}.${'q'.repeat(24)}`;
const proofs = { A: proofOf('a'), B: proofOf('b'), revoked: proofOf('r') } as const;

/** The business-buyer storefront the edge relays, with the Registry application it was registered as. */
const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: id(8),
    authContextRef: 'unit:wholesale',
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
  { appId: 'commerce-storefront-api', buildMarker: 'company-link-test', principalId },
);
const catalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: id(10),
  inventoryEpoch: '1',
  locale: languageTag,
  schemaVersion: '1',
  sourceEpoch: '2',
  tenantId,
});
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
const publicProduct = product(id(60));
const privateProduct = product(id(61));
const publicCategoryHit = Schema.decodeUnknownSync(CommerceSearchCategoryHitSchema)({
  identity: category,
  title: 'Tables',
});

/** Each company's own lane: only company A's sealed set holds A's private Product. */
const audiences = {
  A: { digest: `v1-${'a'.repeat(64)}`, laneId: id(50), products: [publicProduct, privateProduct] },
  B: { digest: `v1-${'b'.repeat(64)}`, laneId: id(51), products: [publicProduct] },
} as const;
const titleOf = (ref: ProductRef) => (ref.resourceId === privateProduct.resourceId ? 'Table private' : 'Table public');

const activate = Effect.fnUntraced(function* activate() {
  const { options } = discoveryDefaultsV1;
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options,
  });
  const lexical = yield* discoveryLexicalScope({ language: languageTag, storefrontAppId, tenantId });
  const binding = facetMappingBinding(yield* facetOptionsOf(options));
  const facet = facetKeyOf({ kind: category.kind });
  const term = facetTermOf(category);
  const lanes: {
    readonly generation: Effect.Success<ReturnType<CoreSearchProjectionStoreService['readGeneration']>>;
    readonly laneId: string;
    readonly memory: Effect.Success<ReturnType<typeof makeInMemoryCoreSearchStructuredSearch>>;
    readonly unit: CoreSearchProjectionUnit;
  }[] = [];
  for (const { laneId, products } of Object.values(audiences)) {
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
    const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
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
    const target = { ...unit, generationKey: laneId };
    const initial = { ...target, expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
    yield* memory.projectionStore.rebuildGeneration({ ...initial, kind: 'begin', rebuildVersion: '1' }, worker);
    const staged = yield* memory.projectionStore.rebuildGeneration(
      { ...target, documents, kind: 'stage', page: 0 },
      worker,
    );
    yield* memory.projectionStore.rebuildGeneration(
      {
        ...initial,
        coverage: { current: true },
        expectedDigest: staged.digest,
        expectedDocumentCount: staged.documentCount,
        kind: 'activate',
      },
      worker,
    );
    lanes.push({ generation: yield* memory.projectionStore.readGeneration(unit, scope), laneId, memory, unit });
  }
  const laneOf = (sliceKey: string) => {
    const lane = lanes.find(({ laneId }) => laneId === sliceKey);
    if (lane === undefined) {
      throw new Error('Expected an activated lane');
    }
    return lane;
  };
  const [first] = lanes;
  if (first === undefined) {
    return yield* Effect.die('Expected activated lanes');
  }
  const projectionStore: CoreSearchProjectionStoreService = {
    ...first.memory.projectionStore,
    readGeneration: (input, readScope) =>
      Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema)(input).pipe(
        Effect.orDie,
        Effect.flatMap((unit) =>
          laneOf(unit.projection.sliceKey).memory.projectionStore.readGeneration(unit, readScope),
        ),
      ),
  };
  const stores = DiscoveryReadStores.of({
    forLane: (structured) =>
      Effect.sync(() => {
        const lane = lanes.find(({ unit }) => structured.profile(unit) !== undefined);
        if (lane === undefined) {
          throw new Error('Expected a lane of this test');
        }
        return withGroupPages(lane.memory.structuredStore, (group) =>
          group === 'CATEGORIES' ? [categoryIndexHit(publicCategoryHit)] : [],
        );
      }),
  });
  return {
    pinOf: (laneId: string) => laneOf(laneId).generation,
    profile,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    projectionStore,
    stores,
  };
});

/** Customer Context's admission of the person acting for `counterpartyId` on this B2B storefront. */
const companyAdmission = (counterpartyId: string, at: DateTime.Utc) =>
  Schema.decodeUnknownSync(signedInStorefrontDiscoveryContextOperation.response)({
    context: {
      channel: 'B2B',
      evaluatedAt: DateTime.formatIso(at),
      evidenceRef: `v1:${'e'.repeat(64)}`,
      languageTag,
      marketId,
      materialBasis: {
        basisKey,
        interval: {},
        revisions: {
          marketAssociationId: 'association-1',
          marketAssociationRevision: 1,
          marketDefinitionRevisionId: 'definition-1',
          registryOwnerRevision: 'registry-1',
        },
        storefrontApplicationId,
        tuple: {
          channel: 'B2B',
          languageTag,
          marketId,
          sellingLegalEntityId: legalEntityId,
          storefrontAppId,
          tenantId,
        },
      },
      nextApplicabilityBoundary: DateTime.formatIso(DateTime.add(at, { minutes: 1 })),
      principalId: id(20),
      sellingLegalEntityId: legalEntityId,
      storefrontAppId,
      storefrontApplicationId,
      subject: { counterpartyId, kind: 'COUNTERPARTY', profileId: id(21) },
      tenantId,
    },
    outcome: 'ADMITTED',
  });

const listingCalls = discoveryQueryCalls('commerce.search.api.storefront-product-search');
const searchCalls = discoveryQueryCalls('commerce.search.api.storefront-search');
const suggestionCalls = discoveryQueryCalls('commerce.search.api.storefront-search-suggestions');

/** The Registry's Current address of every target it is asked for; every ask is kept. */
const addressOf = (reference: string) => `https://wholesale.example.test/en/${reference.replace(':', '/')}`;
const registryLinks = () => {
  const asked: ConfirmLinksRequest[] = [];
  const service = StorefrontAddressesLookupService.of({
    confirm: (request) =>
      Effect.sync(() => {
        asked.push(request);
        return new Map<string, StorefrontSearchLink>(
          request.targets.map(({ reference }) => [reference, { state: 'available', url: addressOf(reference) }]),
        );
      }),
  });
  return { asked, service };
};

const fixture = Effect.fnUntraced(function* fixture() {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const { pinOf, profileFingerprint, projectionStore, stores } = yield* activate();
  const pointers = yield* groupPointersOf(languageTag, undefined, pageChoiceOf(storefrontApplicationId, 'B2B'));
  const validFrom = DateTime.toDateUtc(DateTime.subtract(now, { seconds: 1 }));
  const validUntil = DateTime.toDateUtc(DateTime.add(now, { minutes: 1 }));
  const entryOf = (audience: keyof typeof audiences) => {
    const { digest, laneId } = audiences[audience];
    const pin = pinOf(laneId);
    const lane = {
      analyzerIdentity: 'none',
      attributeRoleBindings: {},
      catalogBasis,
      classificationBasis: formatDiscoveryClassificationBasis({ assignments: 1, hierarchy: 1 }),
      coreActiveRevision: BigInt(pin.activeRevision),
      coreInvalidationRevision: BigInt(pin.invalidationRevision),
      coverageDigest: digest,
      coverageSetId: id(70),
      laneId,
      policyEpoch,
      profileFingerprint,
      reclaimFailedAttempts: 0,
      reclaimFailure: null,
      reclaimRetryAt: null,
      reclamation: null,
      releaseDeadline: null,
      sealRevision: 1n,
      sliceBasisKey: basisKey,
      sliceId: id(71),
      state: 'SERVING',
      successor: null,
      tenantId,
      validFrom,
      validUntil,
    };
    return Option.some({
      configurationGeneration: 0,
      groupUnits: pointers,
      lane,
      marketId,
      sliceState: 'ACTIVE',
    });
  };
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
  const transactionServices: DiscoveryQueryServices = {
    configuration: {
      loadActive: () => Effect.succeed(Option.none()),
      loadHead: () => Effect.succeed({ activeGeneration: 0, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
      loadRetirements: () => Effect.die('Unexpected retirements'),
      loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
      loadSections: () => Effect.die('Unexpected configuration sections'),
    },
    directory: {
      lookup: (key) =>
        Effect.sync(() => {
          if (key.counterpartyId === companyA) {
            return entryOf('A');
          }
          return key.counterpartyId === companyB ? entryOf('B') : Option.none();
        }),
    },
    groupHits: ownerGroupChecks(
      {
        categories: () => [publicCategoryHit],
        content: () => [],
      },
      pointers,
    ),
    storefrontFence: {
      generations: () => Effect.succeed(Option.none()),
      observe: () => Effect.die('A company is never served on the storefront fast path'),
    },
  };
  const answers: ExecutionStandInAnswers<typeof listingCalls> = {
    companyCoverage: () =>
      Effect.gen(function* verify() {
        const at = yield* DateTime.now;
        return {
          _tag: 'Ok',
          value: Schema.decodeUnknownSync(verifyCounterpartyDiscoveryCoverageOperation.response)({
            status: 'CURRENT',
            validFrom: DateTime.formatIso(at),
            validUntil: DateTime.formatIso(DateTime.add(at, { minutes: 1 })),
          }),
        } as const;
      }),
    coverage: () => Effect.die('A company is never verified as a Guest'),
    guest: () => Effect.die('A company is never admitted as a Guest'),
    signedIn: (request) =>
      Effect.gen(function* admitBuyer() {
        const at = yield* DateTime.now;
        if (request.discoveryProof === proofs.A) {
          return { _tag: 'Ok', value: companyAdmission(companyA, at) } as const;
        }
        if (request.discoveryProof === proofs.B) {
          return { _tag: 'Ok', value: companyAdmission(companyB, at) } as const;
        }
        return {
          _tag: 'Ok',
          value: Schema.decodeUnknownSync(signedInStorefrontDiscoveryContextOperation.response)({ outcome: 'DENIED' }),
        } as const;
      }),
  };
  const script = { answers, operationAt: now, services: () => transactionServices };
  return () => {
    const registry = registryLinks();
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(StorefrontAddressesLookupService, registry.service),
        Effect.provideService(DiscoveryReadStores, stores),
        Effect.provide(services),
      );
    const listingOwners = makeExecutionStandIn(listingCalls, script);
    const searchOwners = makeExecutionStandIn(searchCalls, script);
    const suggestionOwners = makeExecutionStandIn(suggestionCalls, script);
    const reads = {
      listing: (input: typeof StorefrontProductSearchRequestSchema.Encoded) =>
        provide(
          runStorefrontProductSearch(Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)(input), {
            call: listingOwners.call,
            scope,
            transaction: listingOwners.transaction,
          }),
        ).pipe(Effect.map(({ result }) => result)),
      search: (input: typeof StorefrontSearchRequestSchema.Encoded) =>
        provide(
          runStorefrontSearch(Schema.decodeUnknownSync(StorefrontSearchRequestSchema)(input), {
            call: searchOwners.call,
            scope,
            transaction: searchOwners.transaction,
          }),
        ).pipe(Effect.map(({ result }) => result)),
      suggest: (input: typeof StorefrontSearchSuggestionsRequestSchema.Encoded) =>
        provide(
          runStorefrontSearchSuggestions(Schema.decodeUnknownSync(StorefrontSearchSuggestionsRequestSchema)(input), {
            call: suggestionOwners.call,
            scope,
            transaction: suggestionOwners.transaction,
          }),
        ).pipe(Effect.map(({ result }) => result)),
    };
    return { asked: registry.asked, reads };
  };
});

const buyer = (company: keyof typeof proofs) => ({
  b2b: { counterpartyId: company === 'B' ? companyB : companyA, discoveryProof: proofs[company], marketId },
});
const searchRequest = { languageTag, query: 'table' } as const;
const listingRequest = { facets: 'include', languageTag, pageSize: 2, query: 'table', sort: 'TITLE_ASC' } as const;

const productReference = ({ resourceId }: ProductRef) => `product:${resourceId}`;
const categoryReference = `category:${category.categoryRef.resourceId}`;

type LinkedHit = readonly [reference: string, link: StorefrontSearchLink | undefined];
const productLinks = (hits: readonly DiscoveryProductHit[]): LinkedHit[] =>
  hits.map(({ identity, link }) => [productReference(identity.productRef), link]);
const categoryLinks = (hits: readonly CommerceSearchCategoryHit[]): LinkedHit[] =>
  hits.map(({ identity, link }) => [`category:${identity.categoryRef.resourceId}`, link]);

/** Every Product and Category hit of an answer, as the reference of its target and the link it carries. */
const linkedHits = (
  answer: StorefrontFullSearchResponse | StorefrontListingResponse | StorefrontSuggestionsResponse,
): readonly LinkedHit[] =>
  Match.value(answer).pipe(
    Match.when({ state: 'suggestions' }, ({ groups }) =>
      groups.flatMap((group) =>
        Match.value(group).pipe(
          Match.discriminatorsExhaustive('group')({
            CATEGORIES: ({ hits }) => categoryLinks(hits),
            CONTENT: () => [],
            PRODUCTS: ({ hits }) => productLinks(hits),
          }),
        ),
      ),
    ),
    Match.when({ state: 'results' }, (results) => [
      ...productLinks(results.products.hits),
      ...('categories' in results && results.categories.state === 'ready'
        ? categoryLinks(results.categories.hits)
        : []),
    ]),
    Match.orElse(() => []),
  );

const sorted = (values: readonly string[]) => values.toSorted();

it.effect("links a company buyer's hits with the Registry's addresses, asked for that buyer's page only", () =>
  Effect.gen(function* companyLinks() {
    const attempts = yield* fixture();
    for (const [company, products, categories] of [
      ['A', [publicProduct, privateProduct], [categoryReference]],
      ['B', [publicProduct], [categoryReference]],
    ] as const) {
      const attempt = attempts();
      const answers = [
        yield* attempt.reads.listing({ ...listingRequest, ...buyer(company) }),
        yield* attempt.reads.search({ ...searchRequest, ...buyer(company) }),
        yield* attempt.reads.suggest({ ...searchRequest, ...buyer(company) }),
      ];
      // One ask per page, for the relayed application, in the language Customer Context admitted, for the Market the
      // company's lane was served from and the seller the edge relayed.
      expect(attempt.asked).toHaveLength(3);
      for (const ask of attempt.asked) {
        expect(ask).toMatchObject({
          language: languageTag,
          market: { marketId, sellingLegalEntityId: legalEntityId },
          storefrontAppId,
          storefrontApplicationId,
          tenantId,
        });
      }
      const productTargets = sorted(products.map(productReference));
      const [listingAsk, searchAsk, suggestAsk] = attempt.asked.map(({ targets }) =>
        sorted(targets.map(({ reference }) => reference)),
      );
      // The listing has no Category group; full search and suggestions ask for the public Category too.
      expect(listingAsk).toStrictEqual(productTargets);
      expect(searchAsk).toStrictEqual(sorted([...productTargets, ...categories]));
      expect(suggestAsk).toStrictEqual(sorted([...productTargets, ...categories]));
      // Each hit carries exactly the address the Registry gave its own target, and no other.
      for (const answer of answers) {
        const hits = linkedHits(answer);
        expect(hits.length).toBeGreaterThan(0);
        for (const [reference, link] of hits) {
          expect(link).toStrictEqual({ state: 'available', url: addressOf(reference) });
        }
      }
      expect(sorted(answers.flatMap((answer) => linkedHits(answer).map(([reference]) => reference)))).toStrictEqual(
        sorted([...productTargets, ...productTargets, ...productTargets, ...categories, ...categories]),
      );
    }
  }),
);

it.effect('asks no address at all for a buyer whose company Customer Context refuses', () =>
  Effect.gen(function* refusedLinks() {
    const attempt = (yield* fixture())();
    yield* Effect.flip(attempt.reads.listing({ ...listingRequest, ...buyer('revoked') }));
    yield* Effect.flip(attempt.reads.search({ ...searchRequest, ...buyer('revoked') }));
    yield* Effect.flip(attempt.reads.suggest({ ...searchRequest, ...buyer('revoked') }));
    // Not even A's private Product's address is looked up for someone who is not A's buyer.
    expect(attempt.asked).toStrictEqual([]);
  }),
);
