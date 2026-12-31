import { SignedInDiscoveryDisclosureResponseSchema } from '@app/assortment-contracts/discovery-disclosure';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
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
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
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
import { SignedInSelectionDenied } from '../../shared/domain/signed-in-selection-denied.ts';
import {
  StorefrontFastPathMemo,
  StorefrontFastPathMemoLive,
  withStorefrontFastPath,
} from '../../src/query/fast-path.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import type { DiscoveryLaneKey } from '../../src/query/slice-directory.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import type { RetailAdmission } from '../../src/services/retail-admission.ts';
import { contentGroupUnit, publishedContentHit } from '../support/content-group-unit.ts';
import type { PublishedPage } from '../support/content-group-unit.ts';
import {
  categoryIndexHit,
  CONTENT_UNIT_ID,
  groupPointersOf,
  ownerGroupChecks,
  pageChoiceOf,
  withCategoryPages,
} from '../support/group-page-fakes.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
/** A published page every audience is shown the same way, read from a real Content unit beside the lane. */
const guide: PublishedPage = { title: 'Table guide', useKey: 'guide' };
const publicContentHit = publishedContentHit(tenantId, languageTag, guide);

const activate = Effect.fnUntraced(function* activate(contentPages: readonly PublishedPage[]) {
  const { options } = discoveryDefaultsV1;
  const content = yield* contentGroupUnit({
    languageTag,
    options,
    pageChoice: pageChoiceOf(storefrontApplicationId),
    storefrontAppId,
    tenantId,
    unitId: CONTENT_UNIT_ID,
  });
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
    content.registration,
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
  // Core holds the storefront's Content unit beside the lane; a group read runs beside the lane's page.
  yield* content.publish(memory.projectionStore, contentPages);
  const generation = yield* readGeneration(unit, scope);
  const { activeGenerationKey, activeRevision, invalidationRevision, rebuildVersion } = generation;
  const pin = { activeGenerationKey, activeRevision, digest, documentCount, invalidationRevision, rebuildVersion };
  return { ...memory, generation, pin, profile, profileFingerprint: coreSearchStructuredProfileFingerprint(profile) };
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
  /** What Customer Context admits instead of the shopper's own storefront and Market. */
  readonly admittedAs?: Partial<SignedInStorefrontDiscoveryContext>;
  /** Assortment refuses the disclosure: the access was revoked after Customer Context admitted the shopper. */
  readonly disclosureRevoked?: boolean;
  /** Customer Context refuses the storefront workload's call itself: a grant missing in deployment. */
  readonly signedInForbidden?: boolean;
}

interface Configured {
  /** What Content publishes for the storefront and language, built into the Content unit the lane is read beside. */
  readonly contentPages?: readonly PublishedPage[];
  /** The Tenant's options over the defaults, served as configuration generation 1. */
  readonly patch?: { readonly autocompleteLimits?: { readonly products?: number } };
}

const emptySection = { layers: [], schemaVersion: 1 } as const;

const fixture = Effect.fnUntraced(function* fixture({ contentPages = [guide], patch }: Configured = {}) {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const configurationGeneration = patch === undefined ? 0 : 1;
  const { generation, pin, profileFingerprint, projectionStore, structuredStore } = yield* activate(contentPages);
  const pointers = yield* groupPointersOf(languageTag, undefined, pageChoiceOf(storefrontApplicationId));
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
    reclaimFailedAttempts: 0,
    reclaimFailure: null,
    reclaimRetryAt: null,
    reclamation: null,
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
  const until = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
  const tuple = { channel: 'B2C', languageTag, marketId, sellingLegalEntityId: legalEntityId, storefrontAppId };
  const guestContext = yield* Schema.decodeUnknownEffect(GuestStorefrontDiscoveryContextSchema)({
    ...tuple,
    evaluatedAt: DateTime.formatIso(now),
    guestEvidence: {
      evidenceRef: ref(guestDiscoveryOwner, guestDiscoveryEvidenceType, lane.sliceBasisKey),
      ownerModuleId: guestDiscoveryOwner,
    },
    materialBasis: {
      basisKey: lane.sliceBasisKey,
      interval: { validUntil: until },
      revisions: {
        marketAssociationId: laneId,
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: laneId,
        registryOwnerRevision: '1',
      },
      storefrontApplicationId,
      tuple: { ...tuple, tenantId },
    },
    nextApplicabilityBoundary: until,
    subject: { kind: 'GUEST', subjectRef: lane.sliceBasisKey },
    tenantId,
  });
  const guestBasis = guestContext.materialBasis;
  if (guestBasis === undefined) {
    return yield* Effect.die('Missing Guest fixture material basis');
  }
  const entry = Option.some({
    configurationGeneration,
    groupUnits: pointers,
    lane,
    marketId,
    sliceState: 'ACTIVE',
  });
  const binding = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ hash: 'SHA-256', name: 'HMAC' }, false, ['sign']),
  );
  const encryption = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ length: 256, name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
  );
  const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
  const readServices = Layer.mergeAll(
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
  );
  const services = yield* Layer.build(Layer.merge(readServices, StorefrontFastPathMemoLive));
  // A Guest's read without the anonymous memo takes the full path: the Guest is admitted and the release verified.
  const guestServices = yield* Layer.build(readServices);
  const memo = Context.get(services, StorefrontFastPathMemo);
  const initialMemo = yield* Ref.get(memo);
  const stores = DiscoveryReadStores.of({
    forLane: () => Effect.succeed(withCategoryPages(structuredStore, () => [categoryIndexHit(publicCategoryHit)])),
  });
  const deniedAdmission = yield* Schema.decodeUnknownEffect(signedInStorefrontDiscoveryContextOperation.response)({
    outcome: 'DENIED',
  });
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
  return ({ admittedAs = {}, disclosureRevoked = false, signedInForbidden = false }: Scenario = {}) => {
    const lookups: DiscoveryLaneKey[] = [];
    const disclosed: { readonly products: readonly string[]; readonly proof: string }[] = [];
    /** Proofs whose profile access Customer Context has since revoked. */
    const revoked = new Set<string>([proofs.revoked]);
    const transactionServices: DiscoveryQueryServices = {
      configuration:
        patch === undefined
          ? {
              loadActive: () => Effect.succeed(Option.none()),
              loadHead: () =>
                Effect.succeed({ activeGeneration: 0, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
              loadRetirements: () => Effect.die('Unexpected retirements'),
              loadRevision: () => Effect.die('Unexpected revision'),
              loadSections: () => Effect.die('Unexpected sections'),
            }
          : {
              loadActive: () => Effect.succeed(Option.some({ generation: 1, revisionId: 'options' })),
              loadHead: () =>
                Effect.succeed({ activeGeneration: 1, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
              loadRetirements: () => Effect.succeed([]),
              loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
              loadSections: () =>
                Effect.succeed({
                  lexicon: emptySection,
                  merchandising: emptySection,
                  options: { layers: [{ kind: 'TENANT', options: patch }], schemaVersion: 1 },
                }),
            },
      directory: {
        lookup: (key) =>
          Effect.sync(() => {
            lookups.push(key);
            return entry;
          }),
      },
      groupHits: ownerGroupChecks(
        {
          categories: () => [publicCategoryHit],
          content: () => contentPages.map((page) => publishedContentHit(tenantId, languageTag, page)),
        },
        pointers,
      ),
      releasedPopulation: {
        read: (input) =>
          Effect.sync(() => {
            expect(input.generation).toEqual(generation);
            return Option.some({ indexedResourceIds, pin, productRefs: products });
          }),
      },
      storefrontFence: {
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
      coverage: () =>
        Effect.gen(function* verifyGuest() {
          const at = yield* DateTime.now;
          return {
            _tag: 'Ok',
            value: { status: 'CURRENT', validFrom: at, validUntil: DateTime.add(at, { minutes: 1 }) },
          } as const;
        }),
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
      guest: (request) =>
        Effect.gen(function* admitGuest() {
          expect(request).toEqual({ channel: 'B2C', languageTag, storefrontAppId, tenantId });
          const at = yield* DateTime.now;
          const validUntil = DateTime.add(at, { minutes: 1 });
          const context = {
            ...guestContext,
            evaluatedAt: at,
            materialBasis: { ...guestBasis, interval: { validUntil } },
            nextApplicabilityBoundary: validUntil,
          };
          return { _tag: 'Ok', value: { context, outcome: 'ADMITTED' } } as const;
        }),
      signedIn: (request) =>
        Effect.gen(function* admit() {
          expect(request).toMatchObject({ channel: 'B2C', languageTag, marketId, storefrontAppId, tenantId });
          const at = yield* DateTime.now;
          if (signedInForbidden) {
            return { _tag: 'Forbidden', reason: 'Storefront workload not granted' } as const;
          }
          if (
            !revoked.has(request.discoveryProof) &&
            (request.discoveryProof === proofs.wide || request.discoveryProof === proofs.narrow)
          ) {
            const shopper = request.discoveryProof === proofs.wide ? 'wide' : 'narrow';
            const context = { ...retailAdmission(shopper, at), ...admittedAs };
            return { _tag: 'Ok', value: { context, outcome: 'ADMITTED' } } as const;
          }
          return {
            _tag: 'Ok',
            value: deniedAdmission,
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
    /** A Guest's Full Search: no Retail selection, after the shopper signed out. */
    const guestSearch = (input: typeof StorefrontSearchRequestSchema.Encoded) =>
      runStorefrontSearch(Schema.decodeUnknownSync(StorefrontSearchRequestSchema)(input), {
        call: searchOwners.call,
        scope,
        transaction: searchOwners.transaction,
      }).pipe(
        Effect.provideService(DiscoveryReadStores, stores),
        Effect.provide(guestServices),
        Effect.map(({ result }) => result),
      );
    /** The storefront fast path asked to serve an admitted shopper: only the full read may answer. */
    const fastPath = (retail: RetailAdmission) =>
      provide(
        withStorefrontFastPath(
          languageTag,
          { call: searchOwners.call, retail, scope, transaction: searchOwners.transaction },
          marketId,
          () => Effect.die('A signed-in Retail shopper never takes the fast attempt'),
          Effect.succeed('full' as const),
        ),
      );
    const ownerCalls = () => [...searchOwners.steps, ...suggestionOwners.steps].flatMap(callName);
    const revoke = (who: Shopper) => revoked.add(proofs[who]);
    return { disclosed, fastPath, guestSearch, lookups, ownerCalls, revoke, search, suggest };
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

/** How often each owner was called, whichever of the two reads called it. */
const callCounts = ({ ownerCalls }: { readonly ownerCalls: () => readonly string[] }) =>
  Object.fromEntries(Object.entries(Object.groupBy(ownerCalls(), (name) => name)).map(([n, c]) => [n, c?.length]));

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
      content: { hits: [publicContentHit], state: 'ready' },
      products: { total: { kind: 'exact', value: 2 } },
      state: 'results',
    });
    expect(productIds(wide)).toEqual(indexedResourceIds);
    expect(productIds(yield* attempt.suggest({ ...searchRequest, ...shopper('wide') }))).toEqual(indexedResourceIds);
    // The Product Assortment excludes for this shopper is in no hit, total or suggestion; Categories stay public.
    const narrow = yield* attempt.search({ ...searchRequest, ...shopper('narrow') });
    expect(narrow).toMatchObject({
      categories: { hits: [publicCategoryHit], state: 'ready' },
      content: { hits: [publicContentHit], state: 'ready' },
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
  }).pipe(withStandInDatabaseClock),
);

it.effect('answers a Guest the same public Category and Content groups without any Retail admission call', () =>
  Effect.gen(function* guestGroups() {
    const attempt = (yield* fixture())();
    const answer = yield* attempt.guestSearch(searchRequest);
    expect(answer).toMatchObject({
      categories: { hits: [publicCategoryHit], state: 'ready' },
      content: { hits: [publicContentHit], state: 'ready' },
      state: 'results',
    });
    expect(attempt.ownerCalls()).toEqual(['coverage']);
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses a revoked shopper on the very next request before any lane is read, never as a Guest', () =>
  Effect.gen(function* revoked() {
    const attempt = (yield* fixture())();
    for (const refused of [
      Effect.flip(attempt.search({ ...searchRequest, ...shopper('revoked') })),
      Effect.flip(attempt.suggest({ ...searchRequest, ...shopper('revoked') })),
    ]) {
      // The shopper's own refusal, typed apart from the storefront's 403.
      expect(Schema.is(SignedInSelectionDenied)(yield* refused)).toBe(true);
    }
    expect(attempt.lookups).toEqual([]);
    expect(attempt.ownerCalls()).toEqual(['signedIn', 'signedIn']);
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses a shopper revoked between a suggestion and a Full Search, before any lane is read', () =>
  Effect.gen(function* revokedBetween() {
    const attempt = (yield* fixture())();
    expect(productIds(yield* attempt.suggest({ ...searchRequest, ...shopper('wide') }))).toEqual(indexedResourceIds);
    const lanesRead = attempt.lookups.length;
    const before = callCounts(attempt);
    attempt.revoke('wide');
    const refused = yield* Effect.flip(attempt.search({ ...searchRequest, ...shopper('wide') }));
    expect(Schema.is(SignedInSelectionDenied)(refused)).toBe(true);
    expect(attempt.lookups).toHaveLength(lanesRead);
    expect(callCounts(attempt)).toEqual({ ...before, signedIn: (before['signedIn'] ?? 0) + 1 });
  }).pipe(withStandInDatabaseClock),
);

it.effect("keeps a refusal of the storefront workload's call the storefront's, never the shopper's", () =>
  Effect.gen(function* storefrontRefused() {
    const attempt = (yield* fixture())({ signedInForbidden: true });
    for (const refused of [
      Effect.flip(attempt.search({ ...searchRequest, ...shopper('wide') })),
      Effect.flip(attempt.suggest({ ...searchRequest, ...shopper('wide') })),
    ]) {
      const failure = yield* refused;
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
      expect(Schema.is(SignedInSelectionDenied)(failure)).toBe(false);
    }
    expect(attempt.lookups).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('answers unavailable, never another storefront or Market, when the admission names either', () =>
  Effect.gen(function* foreignAdmission() {
    const prepared = yield* fixture();
    for (const admittedAs of [
      { marketId: id(90) },
      { storefrontAppId: 'shop-other' },
      { storefrontApplicationId: id(91) },
    ]) {
      const attempt = prepared({ admittedAs });
      for (const refused of [
        Effect.flip(attempt.search({ ...searchRequest, ...shopper('wide') })),
        Effect.flip(attempt.suggest({ ...searchRequest, ...shopper('wide') })),
      ]) {
        expect(Schema.is(ReadHandlerUnavailable)(yield* refused)).toBe(true);
      }
      expect(attempt.lookups).toEqual([]);
      expect(attempt.ownerCalls()).toEqual(['signedIn', 'signedIn']);
    }
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  "restarts a shopper's Full Search cursor replayed as a Guest after sign-out and answers nothing of its range",
  () =>
    Effect.gen(function* signedOut() {
      const attempt = (yield* fixture())();
      const first = yield* attempt.search({ ...searchRequest, ...shopper('wide'), pageSize: 1 });
      if (first.state !== 'results' || first.products.next === undefined) {
        yield* Effect.die('Expected a continued Full Search');
        return;
      }
      const { next: cursor } = first.products;
      const before = callCounts(attempt);
      const replayed = yield* attempt.guestSearch({ ...searchRequest, cursor, pageSize: 1 });
      expect(replayed).toEqual({ state: 'restart_required' });
      expect(productIds(replayed)).toEqual([]);
      // The Guest is admitted as a Guest: nothing of the shopper's admission or disclosure is asked again.
      expect(callCounts(attempt)).toEqual({ ...before, guest: 1 });
    }).pipe(withStandInDatabaseClock),
);

it.effect('discloses no Product of the lane to a shopper whose suggestions ask for none', () =>
  Effect.gen(function* noProducts() {
    const attempt = (yield* fixture({ patch: { autocompleteLimits: { products: 0 } } }))();
    for (const who of ['wide', 'narrow'] as const) {
      const answer = yield* attempt.suggest({ ...searchRequest, ...shopper(who) });
      expect(answer).toMatchObject({
        groups: [
          { group: 'CATEGORIES', hits: [publicCategoryHit] },
          { group: 'CONTENT', hits: [publicContentHit] },
        ],
        state: 'suggestions',
      });
      expect(productIds(answer)).toEqual([]);
    }
    // Suggestions with a Products limit of 0 read a 1-hit Product page that is never shown; each shopper's lane is
    // disclosed whole at admission and again at release, and no Product reaches the answer.
    expect(attempt.ownerCalls()).toEqual([
      'signedIn',
      'disclosure',
      'disclosure',
      'signedIn',
      'disclosure',
      'disclosure',
    ]);
    expect(attempt.disclosed).toEqual([
      { products: indexedResourceIds, proof: proofs.wide },
      { products: indexedResourceIds, proof: proofs.wide },
      { products: indexedResourceIds, proof: proofs.narrow },
      { products: indexedResourceIds, proof: proofs.narrow },
    ]);
    expect(lookups(attempt)).toEqual([{ channel: 'B2C', marketId }]);
    const refused = yield* Effect.flip(attempt.suggest({ ...searchRequest, ...shopper('revoked') }));
    expect(Schema.is(SignedInSelectionDenied)(refused)).toBe(true);
  }).pipe(withStandInDatabaseClock),
);

it.effect('never serves an admitted shopper from the storefront fast path, even with a memo and a relay', () =>
  Effect.gen(function* noFastPath() {
    const attempt = (yield* fixture())();
    const retail: RetailAdmission = {
      context: retailAdmission('wide', yield* DateTime.now),
      disclose: () => Effect.die('The fast path never discloses for a shopper'),
    };
    expect(yield* attempt.fastPath(retail)).toBe('full');
    expect(attempt.ownerCalls()).toEqual([]);
  }),
);

/*
 * Content hits never name a hidden Product (#1609, #1627) for a Retail shopper: the Content unit is read beside the
 * shopper's own approved Products (the read constraint), and the Products a page names are renewed with the shopper's
 * disclosure. The narrow shopper's answers are compared with a Content unit in which the page does not exist.
 */
const aboutOwn: PublishedPage = { productIds: [ownProduct.resourceId], title: 'Table', useKey: 'own-table' };
const publicPages: readonly PublishedPage[] = [
  guide,
  ...Array.from({ length: 24 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0');
    return { title: `Table guide ${number}`, useKey: `guide-${number}` };
  }),
];
/** What a shopper is shown of the groups and Products, without the sealed continuation each fixture keys anew. */
const shownOf = (answer: ReadResult) => {
  if (answer.state === 'suggestions') {
    return answer.groups;
  }
  return answer.state === 'results' && 'content' in answer
    ? { categories: answer.categories, content: answer.content, products: answer.products.hits }
    : answer;
};

it.effect("a Content page naming a Product outside a Retail shopper's approval is no hit and leaves no gap", () =>
  Effect.gen(function* retailContent() {
    const withPage = (yield* fixture({ contentPages: [aboutOwn, ...publicPages] }))();
    const without = (yield* fixture({ contentPages: publicPages }))();
    const narrow = { ...searchRequest, ...shopper('narrow') };
    expect(shownOf(yield* withPage.search(narrow))).toStrictEqual(shownOf(yield* without.search(narrow)));
    expect(shownOf(yield* withPage.suggest(narrow))).toStrictEqual(shownOf(yield* without.suggest(narrow)));
    // The shopper Assortment approves the Product for finds the page first.
    const wide = yield* withPage.search({ ...searchRequest, ...shopper('wide') });
    expect(
      wide.state === 'results' && 'content' in wide && wide.content.state === 'ready' && wide.content.hits[0],
    ).toMatchObject({ identity: publishedContentHit(tenantId, languageTag, aboutOwn).identity });
  }).pipe(withStandInDatabaseClock),
);
