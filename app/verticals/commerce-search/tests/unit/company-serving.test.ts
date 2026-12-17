import { verifyCounterpartyDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-counterparty-discovery-coverage';
import { verifyGuestDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import {
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
  guestStorefrontDiscoveryContextOperation,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { CommerceSearchCategoryHitSchema } from '@app/commerce-search-contracts/domain/identity';
import { StorefrontProductSearchRequestSchema } from '@app/commerce-search-contracts/storefront-product-search';
import type { StorefrontProductSearchResponseSchema } from '@app/commerce-search-contracts/storefront-product-search';
import { StorefrontSearchRequestSchema } from '@app/commerce-search-contracts/storefront-search';
import type { StorefrontSearchResponseSchema } from '@app/commerce-search-contracts/storefront-search';
import { StorefrontSearchSuggestionsRequestSchema } from '@app/commerce-search-contracts/storefront-search-suggestions';
import type { StorefrontSearchSuggestionsResponseSchema } from '@app/commerce-search-contracts/storefront-search-suggestions';
import type { CoreSearchProjectionStoreService, CoreSearchProjectionUnit } from '@app/core-runtime';
import {
  CoreSearchProjectionStore,
  CoreSearchProjectionUnitSchema,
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
import { DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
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
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import type { DiscoveryLaneKey } from '../../src/query/slice-directory.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const principalId = id(3);
const storefrontAppId = 'wholesale';
const storefrontApplicationId = id(4);
const languageTag = 'en';
const marketId = id(6);
const policyEpoch = id(7);
const basisKey = `v1:${'a'.repeat(64)}`;
const companyA = id(40);
const companyB = id(41);
const proofOf = (letter: string) => `ccc:discovery:v1:${letter.repeat(16)}.${'q'.repeat(24)}`;
const proofs = { A: proofOf('a'), B: proofOf('b'), revoked: proofOf('r') } as const;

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
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'company-test', principalId },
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
/** The public Category every audience is shown the same way, without a Product count. */
const publicCategoryHit = Schema.decodeUnknownSync(CommerceSearchCategoryHitSchema)({
  identity: category,
  title: 'Tables',
});

/** Each audience's own lane: only company A's sealed set holds A's private Product. */
const audiences = {
  A: { digest: `v1-${'a'.repeat(64)}`, laneId: id(50), products: [publicProduct, privateProduct] },
  B: { digest: `v1-${'b'.repeat(64)}`, laneId: id(51), products: [publicProduct] },
  guest: { digest: `v1-${'c'.repeat(64)}`, laneId: id(52), products: [publicProduct] },
} as const;
type Audience = keyof typeof audiences;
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
  // Core keeps one registration per lane: each audience's lane is its own in-memory projection.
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
        return lane.memory.structuredStore;
      }),
  });
  return {
    pinOf: (laneId: string) => laneOf(laneId).generation,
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

const guestAdmission = (at: DateTime.Utc) =>
  Schema.decodeUnknownSync(guestStorefrontDiscoveryContextOperation.response)({
    context: {
      channel: 'B2C',
      evaluatedAt: DateTime.formatIso(at),
      guestEvidence: {
        evidenceRef: {
          moduleId: guestDiscoveryOwner,
          resourceId: basisKey,
          resourceType: guestDiscoveryEvidenceType,
          tenantId,
        },
        ownerModuleId: guestDiscoveryOwner,
      },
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
          channel: 'B2C',
          languageTag,
          marketId,
          sellingLegalEntityId: legalEntityId,
          storefrontAppId,
          tenantId,
        },
      },
      nextApplicabilityBoundary: DateTime.formatIso(DateTime.add(at, { minutes: 1 })),
      sellingLegalEntityId: legalEntityId,
      storefrontAppId,
      subject: { kind: 'GUEST', subjectRef: basisKey },
      tenantId,
    },
    outcome: 'ADMITTED',
  });

/** What Assortment answers for the company seal, or an outage of Assortment itself. */
const sealAnswers = Schema.Literals(['CURRENT', 'CATCHING_UP', 'STALE', 'UNVERIFIABLE', 'outage']);
type SealAnswer = typeof sealAnswers.Type;

interface Scenario {
  /** Company B is enrolled but Search keeps no index for it. */
  readonly bWithoutIndex?: boolean;
  /** The seal sealed under company A's lane moved since a cursor was issued. */
  readonly movedSeal?: boolean;
  readonly seal?: SealAnswer;
}

const coverageAnswer = (seal: SealAnswer, at: DateTime.Utc) => {
  const validity = {
    validFrom: DateTime.formatIso(at),
    validUntil: DateTime.formatIso(DateTime.add(at, { minutes: 1 })),
  };
  const decode = Schema.decodeUnknownSync(verifyCounterpartyDiscoveryCoverageOperation.response);
  if (seal === 'CATCHING_UP') {
    return decode({ ...validity, rejectedProductRefs: [privateProduct], status: seal });
  }
  return decode(seal === 'CURRENT' ? { ...validity, status: seal } : { status: seal });
};

// Each read declares exactly these calls (pinned in foundation-contracts.test.ts).
const listingCalls = discoveryQueryCalls('commerce.search.api.storefront-product-search');
const searchCalls = discoveryQueryCalls('commerce.search.api.storefront-search');
const suggestionCalls = discoveryQueryCalls('commerce.search.api.storefront-search-suggestions');

const callName = (step: ExecutionStandInStep) => (step.kind === 'call' ? [step.name] : []);

const fixture = Effect.fnUntraced(function* fixture() {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const { pinOf, profileFingerprint, projectionStore, stores } = yield* activate();
  const validFrom = DateTime.toDateUtc(DateTime.subtract(now, { seconds: 1 }));
  const validUntil = DateTime.toDateUtc(DateTime.add(now, { minutes: 1 }));
  const entryOf = (audience: Audience, movedSeal: boolean) => {
    const { digest, laneId } = audiences[audience];
    const pin = pinOf(laneId);
    const lane = {
      analyzerIdentity: 'none',
      attributeRoleBindings: {},
      catalogBasis,
      classificationBasis: formatDiscoveryClassificationBasis({ assignments: 1, hierarchy: 1 }),
      coreActiveRevision: BigInt(pin.activeRevision),
      coreInvalidationRevision: BigInt(pin.invalidationRevision),
      coverageDigest: movedSeal ? `v1-${'d'.repeat(64)}` : digest,
      coverageSetId: id(70),
      laneId,
      policyEpoch,
      profileFingerprint,
      releaseDeadline: null,
      sealRevision: movedSeal ? 2n : 1n,
      sliceBasisKey: basisKey,
      sliceId: id(71),
      state: 'SERVING',
      successor: null,
      tenantId,
      validFrom,
      validUntil,
    };
    return Option.some({ configurationGeneration: 0, lane, marketId, sliceState: 'ACTIVE' });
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
      Layer.succeed(CoreSearchProjectionStore, projectionStore),
      Layer.succeed(CursorKeyring, {
        active: { binding: Redacted.make(binding), encryption: Redacted.make(encryption), id: 'test' },
      }),
    ),
  );
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(DiscoveryReadStores, stores), Effect.provide(services));
  return ({ bWithoutIndex = false, movedSeal = false, seal = 'CURRENT' }: Scenario = {}) => {
    const lookups: DiscoveryLaneKey[] = [];
    const verified: { readonly counterpartyId: string; readonly digest: string; readonly proof: string }[] = [];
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
            if (key.counterpartyId === undefined) {
              return entryOf('guest', false);
            }
            if (key.counterpartyId === companyA) {
              return entryOf('A', movedSeal);
            }
            return key.counterpartyId === companyB && !bWithoutIndex ? entryOf('B', false) : Option.none();
          }),
      },
      groups: {
        categories: () => Effect.succeed([publicCategoryHit]),
        content: () => Effect.succeed([]),
      },
      storefrontFence: {
        catalogStamp: () => Effect.succeed(Option.some('categories-1')),
        generations: () => Effect.succeed(Option.none()),
        observe: () => Effect.die('A company is never served on the storefront fast path'),
      },
    };
    const answers: ExecutionStandInAnswers<typeof listingCalls> = {
      companyCoverage: (request) =>
        Effect.gen(function* verify() {
          verified.push({
            counterpartyId: request.counterpartyId,
            digest: request.seal.digest,
            proof: request.discoveryProof,
          });
          if (seal === 'outage') {
            return { _tag: 'Unavailable', reason: 'Assortment is unavailable', retryable: true } as const;
          }
          return { _tag: 'Ok', value: coverageAnswer(seal, yield* DateTime.now) } as const;
        }),
      coverage: () =>
        Effect.gen(function* verifyGuest() {
          const at = yield* DateTime.now;
          return {
            _tag: 'Ok',
            value: Schema.decodeUnknownSync(verifyGuestDiscoveryCoverageOperation.response)({
              status: 'CURRENT',
              validFrom: DateTime.formatIso(at),
              validUntil: DateTime.formatIso(DateTime.add(at, { minutes: 1 })),
            }),
          } as const;
        }),
      guest: () =>
        Effect.gen(function* admitGuest() {
          return { _tag: 'Ok', value: guestAdmission(yield* DateTime.now) } as const;
        }),
      signedIn: (request) =>
        Effect.gen(function* admitBuyer() {
          expect(request).toMatchObject({ channel: 'B2B', marketId, storefrontAppId, tenantId });
          const at = yield* DateTime.now;
          if (request.discoveryProof === proofs.A) {
            return { _tag: 'Ok', value: companyAdmission(companyA, at) } as const;
          }
          if (request.discoveryProof === proofs.B) {
            return { _tag: 'Ok', value: companyAdmission(companyB, at) } as const;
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
    const listingOwners = makeExecutionStandIn(listingCalls, script);
    const searchOwners = makeExecutionStandIn(searchCalls, script);
    const suggestionOwners = makeExecutionStandIn(suggestionCalls, script);
    const listing = (input: typeof StorefrontProductSearchRequestSchema.Encoded) =>
      provide(
        runStorefrontProductSearch(Schema.decodeUnknownSync(StorefrontProductSearchRequestSchema)(input), {
          call: listingOwners.call,
          scope,
          transaction: listingOwners.transaction,
        }),
      ).pipe(Effect.map(({ result }) => result));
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
    const ownerCalls = () =>
      [...listingOwners.steps, ...searchOwners.steps, ...suggestionOwners.steps].flatMap(callName);
    return { listing, lookups, ownerCalls, search, suggest, verified };
  };
});

const buyer = (company: 'A' | 'B' | 'revoked') => ({
  b2b: { counterpartyId: company === 'B' ? companyB : companyA, discoveryProof: proofs[company], marketId },
});
const listingRequest = { facets: 'include', languageTag, pageSize: 1, query: 'table', sort: 'TITLE_ASC' } as const;
const searchRequest = { languageTag, query: 'table' } as const;

/** The continuation of a first company listing page. */
const continuationOf = (page: typeof StorefrontProductSearchResponseSchema.Type) =>
  page.state === 'results' && page.products.next !== undefined
    ? Effect.succeed(page.products.next)
    : Effect.die('Expected a continued company listing');

type ReadResult =
  | typeof StorefrontProductSearchResponseSchema.Type
  | typeof StorefrontSearchResponseSchema.Type
  | typeof StorefrontSearchSuggestionsResponseSchema.Type;

/** Which of the two test Products an answer names anywhere: as a hit, a suggestion or inside a cursor-free payload. */
const productIds = (value: ReadResult): readonly string[] => {
  const text = JSON.stringify(value);
  return [publicProduct, privateProduct]
    .map(({ resourceId }) => resourceId)
    .filter((resourceId) => text.includes(resourceId));
};

it.effect("serves company A's buyer A's private Product on listing, full search and suggestions", () =>
  Effect.gen(function* servesCompanyA() {
    const attempt = (yield* fixture())();
    const listed = yield* attempt.listing({ ...listingRequest, ...buyer('A'), pageSize: 2 });
    expect(listed).toMatchObject({
      facets: { groups: [{ values: [{ count: 2, value: category }] }], state: 'ready' },
      products: {
        hits: [
          { identity: { productRef: privateProduct }, title: 'Table private' },
          { identity: { productRef: publicProduct }, title: 'Table public' },
        ],
        total: { kind: 'exact', value: 2 },
      },
      state: 'results',
    });
    expect(listed).not.toHaveProperty('retailPricing');
    const searched = yield* attempt.search({ ...searchRequest, ...buyer('A') });
    expect(productIds(searched)).toEqual([publicProduct.resourceId, privateProduct.resourceId]);
    // Categories and articles are the public results a Guest gets, without any Product count.
    expect(searched).toMatchObject({ categories: { hits: [publicCategoryHit], state: 'ready' }, state: 'results' });
    const suggested = yield* attempt.suggest({ ...searchRequest, ...buyer('A') });
    expect(productIds(suggested)).toEqual([publicProduct.resourceId, privateProduct.resourceId]);
    // Every page read only A's lane and was verified against A's seal with A's buyer proof.
    expect(
      attempt.lookups.every(({ channel, counterpartyId }) => channel === 'B2B' && counterpartyId === companyA),
    ).toBe(true);
    expect(attempt.verified.length).toBeGreaterThanOrEqual(3);
    for (const verification of attempt.verified) {
      expect(verification).toEqual({ counterpartyId: companyA, digest: audiences.A.digest, proof: proofs.A });
    }
    expect(attempt.ownerCalls().filter((name) => name !== 'signedIn' && name !== 'companyCoverage')).toEqual([]);
  }),
);

it.effect("gives company B's buyer and a Guest no hit, suggestion, facet value or count of A's Product", () =>
  Effect.gen(function* others() {
    const attempt = (yield* fixture())();
    for (const audience of [buyer('B'), {}]) {
      const listed = yield* attempt.listing({ ...listingRequest, ...audience, pageSize: 2 });
      expect(listed).toMatchObject({
        facets: { groups: [{ values: [{ count: 1, value: category }] }], state: 'ready' },
        products: { hits: [{ identity: { productRef: publicProduct } }], total: { kind: 'exact', value: 1 } },
      });
      expect(productIds(listed)).toEqual([publicProduct.resourceId]);
      expect(productIds(yield* attempt.search({ ...searchRequest, ...audience }))).toEqual([publicProduct.resourceId]);
      expect(productIds(yield* attempt.suggest({ ...searchRequest, ...audience }))).toEqual([publicProduct.resourceId]);
    }
    // B's buyer read B's lane only; the Guest never named a company. A's lane was never looked up.
    expect(attempt.lookups.some(({ counterpartyId }) => counterpartyId === companyA)).toBe(false);
    expect(
      attempt.verified.every(({ counterpartyId, proof }) => counterpartyId === companyB && proof === proofs.B),
    ).toBe(true);
  }),
);

it.effect('refuses a revoked buyer before any lane is read, even with a still valid session and a stored cursor', () =>
  Effect.gen(function* revoked() {
    const attempt = (yield* fixture())();
    const cursor = yield* continuationOf(yield* attempt.listing({ ...listingRequest, ...buyer('A') }));
    const lookups = attempt.lookups.length;
    const refusals = [
      Effect.flip(attempt.listing({ ...listingRequest, ...buyer('revoked'), cursor })),
      Effect.flip(attempt.search({ ...searchRequest, ...buyer('revoked') })),
      Effect.flip(attempt.suggest({ ...searchRequest, ...buyer('revoked') })),
    ];
    for (const refused of refusals) {
      expect(Schema.is(ReadPermissionDenied)(yield* refused)).toBe(true);
    }
    expect(attempt.lookups).toHaveLength(lookups);
  }),
);

it.effect('restarts a cursor after a company switch or a moved seal and leaks nothing of the first company', () =>
  Effect.gen(function* switched() {
    const attempts = yield* fixture();
    const first = yield* attempts().listing({ ...listingRequest, ...buyer('A') });
    expect(first).toMatchObject({ products: { hits: [{ identity: { productRef: privateProduct } }] } });
    const cursor = yield* continuationOf(first);
    const switchedCompany = attempts();
    expect(yield* switchedCompany.listing({ ...listingRequest, ...buyer('B'), cursor })).toEqual({
      state: 'restart_required',
    });
    expect(switchedCompany.lookups.some(({ counterpartyId }) => counterpartyId === companyA)).toBe(false);
    expect(yield* attempts().listing({ ...listingRequest, cursor })).toEqual({ state: 'restart_required' });
    expect(yield* attempts({ movedSeal: true }).listing({ ...listingRequest, ...buyer('A'), cursor })).toEqual({
      state: 'restart_required',
    });
    // A proof of company B never opens A's lane: naming A with B's proof is refused.
    const crossed = attempts().listing({
      ...listingRequest,
      b2b: { counterpartyId: companyA, discoveryProof: proofs.B, marketId },
    });
    expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(crossed))).toBe(true);
  }),
);

it.effect('drops the named Products and hides exact totals and facets while the company seal catches up', () =>
  Effect.gen(function* catchingUp() {
    const attempt = (yield* fixture())({ seal: 'CATCHING_UP' });
    const listed = yield* attempt.listing({ ...listingRequest, ...buyer('A'), pageSize: 2 });
    expect(productIds(listed)).toEqual([publicProduct.resourceId]);
    expect(listed).toMatchObject({ facets: { state: 'unavailable' }, state: 'results' });
    expect(listed).not.toHaveProperty('products.total');
    expect(productIds(yield* attempt.search({ ...searchRequest, ...buyer('A') }))).toEqual([publicProduct.resourceId]);
    expect(productIds(yield* attempt.suggest({ ...searchRequest, ...buyer('A') }))).toEqual([publicProduct.resourceId]);
  }),
);

it.effect('answers unavailable, never an empty result, for a stale or unverifiable seal, an outage or no index', () =>
  Effect.gen(function* unavailable() {
    const attempts = yield* fixture();
    const cases: readonly [Scenario, 'A' | 'B'][] = [
      [{ seal: 'STALE' }, 'A'],
      [{ seal: 'UNVERIFIABLE' }, 'A'],
      [{ seal: 'outage' }, 'A'],
      [{ bWithoutIndex: true }, 'B'],
    ];
    for (const [scenario, company] of cases) {
      const attempt = attempts(scenario);
      for (const answer of [
        Effect.flip(attempt.listing({ ...listingRequest, ...buyer(company) })),
        Effect.flip(attempt.search({ ...searchRequest, ...buyer(company) })),
        Effect.flip(attempt.suggest({ ...searchRequest, ...buyer(company) })),
      ]) {
        expect(Schema.is(ReadHandlerUnavailable)(yield* answer)).toBe(true);
      }
    }
  }),
);
