import { verifyCounterpartyDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-counterparty-discovery-coverage';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import {
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
  guestStorefrontDiscoveryContextOperation,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  CounterpartyStorefrontDiscoveryContextSchema,
  signedInStorefrontDiscoveryContextOperation,
} from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { CommerceSearchCategoryHitSchema } from '@app/commerce-search-contracts/domain/identity';
import { StorefrontProductSearchRequestSchema } from '@app/commerce-search-contracts/storefront-product-search';
import type { StorefrontProductSearchResponseSchema } from '@app/commerce-search-contracts/storefront-product-search';
import { StorefrontSearchRequestSchema } from '@app/commerce-search-contracts/storefront-search';
import type { StorefrontSearchResponseSchema } from '@app/commerce-search-contracts/storefront-search';
import { StorefrontSearchSuggestionsRequestSchema } from '@app/commerce-search-contracts/storefront-search-suggestions';
import type { StorefrontSearchSuggestionsResponseSchema } from '@app/commerce-search-contracts/storefront-search-suggestions';
import type { CoreSearchProjectionStoreService, CoreSearchProjectionUnit, OperationalScope } from '@app/core-runtime';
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
import { REQUEST_DEADLINE_HEADER, withStatedRequestDeadline } from '@app/core-runtime/execution/request-deadline';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ExecutionStandInAnswers, ExecutionStandInStep } from '@app/core-runtime/testing/sdk';
import { Context, DateTime, Deferred, Effect, Fiber, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { Headers } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { storefrontListingQueryOptions } from '../../api/query-live.ts';
import { StorefrontAddressesLookupService } from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import type { StorefrontAddressesLookupServiceContract } from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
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
import { discoveryLexicalScope, facetOptionsOf, laneStructured } from '../../src/projection/lane-build/descriptor.ts';
import { discoveryCodeTarget } from '../../src/projection/document/evidence.ts';
import {
  discoveryProjectionUnit,
  discoveryProjectionWorker,
  discoveryReadRegistration,
} from '../../src/projection/run/registration.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { CursorKeyring } from '../../src/query/cursor-keyring.ts';
import { StorefrontFastPathMemo, StorefrontFastPathMemoLive } from '../../src/query/fast-path.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { runProductListing } from '../../src/query/listing.ts';
import { mixedClassificationMetadata } from '../support/classification-layouts.ts';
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
import type { DiscoveryGroupPointers, DiscoveryLaneKey } from '../../src/query/slice-directory.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import type { CompanyAdmission } from '../../src/services/company-admission.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
/** A company whose stored id is not the canonical lowercase spelling Search keys indexes by. */
const upperCompany = 'CCCCCCCC-0000-4000-8000-0000000000C1';
const proofs = { A: proofOf('a'), B: proofOf('b'), revoked: proofOf('r'), upper: proofOf('u') } as const;
const listingRequest = { facets: 'include', languageTag, pageSize: 1, query: 'table', sort: 'TITLE_ASC' } as const;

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
const thirdProduct = product(id(69));
const privateVariant = {
  moduleId: 'commerce.catalog',
  resourceId: id(62),
  resourceType: 'commerce.catalog.variant',
  tenantId,
} as const;
/** A SKU only company A's lane indexes, distinct from both Product titles. */
const privateSku = 'ZQ-7731-K9';
/** The public Category every audience is shown the same way, without a Product count. */
const publicCategoryHit = Schema.decodeUnknownSync(CommerceSearchCategoryHitSchema)({
  identity: category,
  title: 'Tables',
});
/** A published page every audience is shown the same way, read from a real Content unit beside each lane. */
const guide: PublishedPage = { title: 'Table guide', useKey: 'guide' };
const publicContentHit = publishedContentHit(tenantId, languageTag, guide);

/** Each audience's own lane: only company A's sealed set holds A's private Product. */
const audiences = {
  A: { digest: `v1-${'a'.repeat(64)}`, laneId: id(50), products: [publicProduct, privateProduct] },
  B: { digest: `v1-${'b'.repeat(64)}`, laneId: id(51), products: [publicProduct] },
  guest: { digest: `v1-${'c'.repeat(64)}`, laneId: id(52), products: [publicProduct] },
} as const;
type Audience = keyof typeof audiences;
const titleOf = (ref: ProductRef) => (ref.resourceId === privateProduct.resourceId ? 'Table private' : 'Table public');

const activate = Effect.fnUntraced(function* activate(
  aPrivate: boolean,
  guestOnly: boolean,
  withThird: boolean,
  contentPages: readonly PublishedPage[],
) {
  const { options } = discoveryDefaultsV1;
  const content = yield* contentGroupUnit({ languageTag, options, storefrontAppId, tenantId, unitId: CONTENT_UNIT_ID });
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
  for (const [audience, { laneId, products: sealed }] of Object.entries(audiences)) {
    // Without A's private Product, A's lane holds exactly what B's and the Guest's hold.
    // A Guest-only Product is in the Guest lane while neither company's seal includes it.
    let products: readonly ProductRef[] = sealed;
    if (audience === 'A' && withThird) {
      products = [...sealed, thirdProduct];
    } else if (audience === 'A' && !aPrivate) {
      products = [publicProduct];
    } else if (audience === 'guest' && guestOnly) {
      products = [publicProduct, privateProduct];
    }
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
    const documents = products.map((ref, index) => ({
      archived: false,
      facets: [],
      // A generation of both classification stamps, as one can be until the reconcile pass rebuilds its lane.
      metadata: mixedClassificationMetadata(index),
      projectionVersion: '1',
      ref,
      searchableText: [],
      sourceRevision: '1',
      structured: {
        codes:
          ref.resourceId === privateProduct.resourceId
            ? [
                {
                  kind: 'sku',
                  state: 'current' as const,
                  target: discoveryCodeTarget(true, { kind: 'VARIANT', variantRef: privateVariant }),
                  value: privateSku,
                },
              ]
            : [],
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
    // Core holds the storefront's one Content unit beside every lane; a group read runs beside the lane's page.
    yield* content.publish(memory.projectionStore, contentPages);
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
        return withCategoryPages(lane.memory.structuredStore, () => [categoryIndexHit(publicCategoryHit)]);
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
const sealAnswers = Schema.Literals(['CURRENT', 'RESTRICTED', 'CATCHING_UP', 'STALE', 'UNVERIFIABLE', 'outage']);
type SealAnswer = typeof sealAnswers.Type;

interface Scenario {
  /** Company B is enrolled but Search keeps no index for it. */
  readonly bWithoutIndex?: boolean;
  /**
   * The slices still point at the Content unit an earlier release built: its profile has no `requiresPageEntries`, so
   * its pages carry no required Products, until the runner points them at the unit it builds by itself.
   */
  readonly earlierContentUnit?: boolean;
  /**
   * The storefront address lookup a page with hits makes in production: `answers` confirms a page (an installed
   * Registry answers or times out), `local` proves no request can be issued. Absent, the service is not installed and
   * the page is served with every link temporarily unavailable, without re-proving the release.
   */
  readonly links?: 'answers' | 'local';
  /** The seal sealed under company A's lane moved since a cursor was issued. */
  readonly movedSeal?: boolean;
  /** The storefront configures suggestions without a Product group: only Categories and Content. */
  readonly noProductSuggestions?: boolean;
  /** The grant is revoked after Search's own admission: Assortment's per-page re-admission is refused. */
  readonly revokedAfterAdmission?: boolean;
  /** The relayed storefront client of the request; by default the one storefront every admission names. */
  readonly scope?: OperationalScope;
  readonly seal?: SealAnswer;
  readonly secondSeal?: SealAnswer;
  /** This owner never answers: only the deadline the request's caller stated ends the wait. */
  readonly silentOwner?: 'companyCoverage' | 'signedIn';
}

/** The storefront options of a configuration whose suggestions carry no Product group. */
const noProductSuggestions = {
  lexicon: { layers: [], schemaVersion: 1 },
  merchandising: { layers: [], schemaVersion: 1 },
  options: {
    layers: [{ kind: 'TENANT', options: { autocompleteLimits: { categories: 2, content: 2, products: 0 } } }],
    schemaVersion: 1,
  },
} as const;

const coverageAnswer = (seal: SealAnswer, at: DateTime.Utc) => {
  const validity = {
    validFrom: DateTime.formatIso(at),
    validUntil: DateTime.formatIso(DateTime.add(at, { minutes: 1 })),
  };
  const decode = Schema.decodeUnknownSync(verifyCounterpartyDiscoveryCoverageOperation.response);
  if (seal === 'RESTRICTED') {
    return decode({
      ...validity,
      eligible: [publicProduct],
      policyEpoch: 'changed',
      published: [privateProduct, publicProduct],
      status: seal,
    });
  }
  if (seal === 'CATCHING_UP') {
    return decode({ ...validity, rejectedProductRefs: [privateProduct], status: seal });
  }
  return decode(seal === 'CURRENT' ? { ...validity, status: seal } : { status: seal });
};

// Each read declares exactly these calls (pinned in foundation-contracts.test.ts).
const listingCalls = discoveryQueryCalls('commerce.search.api.storefront-product-search');
const searchCalls = discoveryQueryCalls('commerce.search.api.storefront-search');
const suggestionCalls = discoveryQueryCalls('commerce.search.api.storefront-search-suggestions');

/** An owner that never answers: it marks `reached` once asked and records that its wait was interrupted. */
const unansweredOwner = (reached: Deferred.Deferred<true>, interrupted: string[], owner: string) =>
  Deferred.succeed(reached, true).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() => Effect.sync(() => interrupted.push(owner))),
  );

const callName = (step: ExecutionStandInStep) => (step.kind === 'call' ? [step.name] : []);

/** The repository statements one page made, by name. */
const readsOf = (names: readonly string[]) => {
  const counted: Record<string, number> = {};
  for (const name of names) {
    counted[name] = (counted[name] ?? 0) + 1;
  }
  return counted;
};

const fixture = Effect.fnUntraced(function* fixture({
  aPrivate = true,
  contentPages = [guide],
  guestOnly = false,
  withThird = false,
}: {
  readonly aPrivate?: boolean;
  /** What Content publishes for the storefront and language, built into the Content unit every lane is read beside. */
  readonly contentPages?: readonly PublishedPage[];
  readonly guestOnly?: boolean;
  readonly withThird?: boolean;
} = {}) {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const { pinOf, profileFingerprint, projectionStore, stores } = yield* activate(
    aPrivate,
    guestOnly,
    withThird,
    contentPages,
  );
  // A Guest reads the storefront's B2C pages, a business buyer its B2B pages: each its own Content unit.
  const pointers = yield* groupPointersOf(languageTag, undefined, pageChoiceOf(storefrontApplicationId));
  const companyPointers = yield* groupPointersOf(languageTag, undefined, pageChoiceOf(storefrontApplicationId, 'B2B'));
  const pointersOf = (audience: Audience) => (audience === 'guest' ? pointers : companyPointers);
  const validFrom = DateTime.toDateUtc(DateTime.subtract(now, { seconds: 1 }));
  const validUntil = DateTime.toDateUtc(DateTime.add(now, { minutes: 1 }));
  const earlierOf = (current: typeof pointers) => {
    const { requiresPageEntries: _current, ...earlierProfile } = current.CONTENT.profile;
    return {
      ...current,
      CONTENT: {
        ...current.CONTENT,
        profile: earlierProfile,
        profileFingerprint: coreSearchStructuredProfileFingerprint(earlierProfile),
      },
    };
  };
  const entryOf = (
    audience: Audience,
    movedSeal: boolean,
    configurationGeneration: number,
    groupUnits: DiscoveryGroupPointers = pointersOf(audience),
  ) => {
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
      reclaimFailedAttempts: 0,
      reclaimFailure: null,
      reclaimRetryAt: null,
      reclamation: null,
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
    return Option.some({
      configurationGeneration,
      groupUnits,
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
  const memo = Context.get(services, StorefrontFastPathMemo);
  /** The storefront address lookup of this attempt's page, when the scenario says a deployment has one. */
  let lookup: StorefrontAddressesLookupServiceContract | undefined;
  const deniedAdmission = yield* Schema.decodeUnknownEffect(signedInStorefrontDiscoveryContextOperation.response)({
    outcome: 'DENIED',
  });
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    lookup === undefined
      ? effect.pipe(Effect.provideService(DiscoveryReadStores, stores), Effect.provide(services))
      : effect.pipe(
          Effect.provideService(StorefrontAddressesLookupService, lookup),
          Effect.provideService(DiscoveryReadStores, stores),
          Effect.provide(services),
        );
  return ({
    bWithoutIndex = false,
    earlierContentUnit = false,
    links,
    movedSeal = false,
    noProductSuggestions: configured = false,
    revokedAfterAdmission = false,
    scope: relayed = scope,
    seal = 'CURRENT',
    secondSeal,
    silentOwner,
  }: Scenario = {}) => {
    const groupUnits = (audience: Audience) =>
      earlierContentUnit ? earlierOf(pointersOf(audience)) : pointersOf(audience);
    const reached = Deferred.makeUnsafe<true>();
    const interrupted: string[] = [];
    const unanswered = (owner: NonNullable<Scenario['silentOwner']>) => unansweredOwner(reached, interrupted, owner);
    const lookups: DiscoveryLaneKey[] = [];
    const fastPathReads: string[] = [];
    const verified: {
      readonly counterpartyId: string;
      readonly digest: string;
      readonly productCount: number;
      readonly proof: string;
    }[] = [];
    const generation = configured ? 1 : 0;
    const configurationReads: string[] = [];
    const linkLookups: string[] = [];
    lookup =
      links === undefined
        ? undefined
        : {
            confirm: () =>
              Effect.sync(() => {
                linkLookups.push('confirm');
                return new Map();
              }),
            isLocal: () => links === 'local',
          };
    /** One statement of the configuration repository, named so a page's reads can be counted. */
    const repositoryRead = <A>(name: string, answer: () => Effect.Effect<A>) =>
      Effect.sync(() => configurationReads.push(name)).pipe(Effect.andThen(answer()));
    const transactionServices: DiscoveryQueryServices = {
      configuration: {
        loadActive: () =>
          repositoryRead('loadActive', () =>
            Effect.succeed(configured ? Option.some({ generation, revisionId: 'configured-1' }) : Option.none()),
          ),
        loadHead: () =>
          repositoryRead('loadHead', () =>
            Effect.succeed({ activeGeneration: generation, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
          ),
        loadRetirements: () => repositoryRead('loadRetirements', () => Effect.die('Unexpected retirements')),
        loadRevision: () =>
          repositoryRead('loadRevision', () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION })),
        loadSections: () => repositoryRead('loadSections', () => Effect.succeed(noProductSuggestions)),
      },
      directory: {
        lookup: (key) =>
          Effect.sync(() => {
            lookups.push(key);
            if (key.counterpartyId === undefined) {
              return entryOf('guest', false, generation, groupUnits('guest'));
            }
            // A lane stored under a non-canonical spelling of A's id still never reaches Assortment.
            if (key.counterpartyId === companyA || key.counterpartyId === upperCompany) {
              return entryOf('A', movedSeal, generation, groupUnits('A'));
            }
            return key.counterpartyId === companyB && !bWithoutIndex ? entryOf('B', false, generation) : Option.none();
          }),
      },
      groupHits: ownerGroupChecks(
        {
          categories: () => [publicCategoryHit],
          content: () => contentPages.map((page) => publishedContentHit(tenantId, languageTag, page)),
        },
        pointers,
        companyPointers,
      ),
      storefrontFence: {
        // Only the storefront fast path reads the owner generations; without them it takes the full path.
        generations: () =>
          Effect.sync(() => {
            fastPathReads.push('generations');
            return Option.none();
          }),
        observe: () => Effect.die('A company is never served on the storefront fast path'),
      },
    };
    const answers: ExecutionStandInAnswers<typeof listingCalls> = {
      companyCoverage: (request) =>
        Effect.gen(function* verify() {
          if (silentOwner === 'companyCoverage') {
            return yield* unanswered('companyCoverage');
          }
          verified.push({
            counterpartyId: request.counterpartyId,
            digest: request.seal.digest,
            productCount: request.productRefs.length,
            proof: request.discoveryProof,
          });
          if (seal === 'outage') {
            return { _tag: 'Unavailable', reason: 'Assortment is unavailable', retryable: true } as const;
          }
          // Assortment re-admits the buyer through Customer Context; a grant revoked since Search's own admission
          // makes the seal unverifiable for this buyer.
          const observed = verified.length > 1 ? (secondSeal ?? seal) : seal;
          const answered = revokedAfterAdmission ? 'UNVERIFIABLE' : observed;
          return { _tag: 'Ok', value: coverageAnswer(answered, yield* DateTime.now) } as const;
        }),
      coverage: () =>
        Effect.gen(function* verifyGuest() {
          const at = yield* DateTime.now;
          return {
            _tag: 'Ok',
            value: { status: 'CURRENT', validFrom: at, validUntil: DateTime.add(at, { minutes: 1 }) },
          } as const;
        }),
      guest: () =>
        Effect.gen(function* admitGuest() {
          return { _tag: 'Ok', value: guestAdmission(yield* DateTime.now) } as const;
        }),
      signedIn: (request) =>
        Effect.gen(function* admitBuyer() {
          expect(request).toMatchObject({ channel: 'B2B', marketId });
          if (silentOwner === 'signedIn') {
            return yield* unanswered('signedIn');
          }
          const at = yield* DateTime.now;
          // Customer Context admits the proof's buyer on the storefront it was issued for, whatever relays it.
          if (request.discoveryProof === proofs.A) {
            return { _tag: 'Ok', value: companyAdmission(companyA, at) } as const;
          }
          if (request.discoveryProof === proofs.upper) {
            return { _tag: 'Ok', value: companyAdmission(upperCompany, at) } as const;
          }
          if (request.discoveryProof === proofs.B) {
            return { _tag: 'Ok', value: companyAdmission(companyB, at) } as const;
          }
          return {
            _tag: 'Ok',
            value: deniedAdmission,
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
          scope: relayed,
          transaction: listingOwners.transaction,
        }),
      ).pipe(Effect.map(({ result }) => result));
    const search = (input: typeof StorefrontSearchRequestSchema.Encoded) =>
      provide(
        runStorefrontSearch(Schema.decodeUnknownSync(StorefrontSearchRequestSchema)(input), {
          call: searchOwners.call,
          scope: relayed,
          transaction: searchOwners.transaction,
        }),
      ).pipe(Effect.map(({ result }) => result));
    const suggest = (input: typeof StorefrontSearchSuggestionsRequestSchema.Encoded) =>
      provide(
        runStorefrontSearchSuggestions(Schema.decodeUnknownSync(StorefrontSearchSuggestionsRequestSchema)(input), {
          call: suggestionOwners.call,
          scope: relayed,
          transaction: suggestionOwners.transaction,
        }),
      ).pipe(Effect.map(({ result }) => result));
    /** A listing handed an already admitted company directly, past the read's own admission. */
    const admittedListing = (company: CompanyAdmission) =>
      provide(
        runProductListing(
          listingRequest,
          { ...storefrontListingQueryOptions(listingRequest), requestedMarketId: company.context.marketId },
          { call: listingOwners.call, company, scope: relayed, transaction: listingOwners.transaction },
        ),
      );
    const ownerCalls = () =>
      [...listingOwners.steps, ...searchOwners.steps, ...suggestionOwners.steps].flatMap(callName);
    return {
      admittedListing,
      configurationReads,
      fastPathReads,
      interrupted,
      linkLookups,
      listing,
      lookups,
      memo,
      ownerCalls,
      reached,
      search,
      suggest,
      verified,
    };
  };
});

const buyer = (company: 'A' | 'B' | 'revoked') => ({
  b2b: { counterpartyId: company === 'B' ? companyB : companyA, discoveryProof: proofs[company], marketId },
});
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

/** Which of the test Products an answer names anywhere: as a hit, a suggestion or inside a cursor-free payload. */
const productIds = (value: ReadResult): readonly string[] => {
  const text = JSON.stringify(value);
  return [publicProduct, privateProduct, thirdProduct]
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
    expect(searched).toMatchObject({
      categories: { hits: [publicCategoryHit], state: 'ready' },
      content: { hits: [publicContentHit], state: 'ready' },
      state: 'results',
    });
    const suggested = yield* attempt.suggest({ ...searchRequest, ...buyer('A') });
    expect(productIds(suggested)).toEqual([publicProduct.resourceId, privateProduct.resourceId]);
    // Every page read only A's lane and was verified against A's seal with A's buyer proof.
    expect(
      attempt.lookups.every(({ channel, counterpartyId }) => channel === 'B2B' && counterpartyId === companyA),
    ).toBe(true);
    expect(attempt.verified.length).toBeGreaterThanOrEqual(3);
    for (const verification of attempt.verified) {
      expect(verification).toMatchObject({ counterpartyId: companyA, digest: audiences.A.digest, proof: proofs.A });
    }
    expect(attempt.ownerCalls().filter((name) => name !== 'signedIn' && name !== 'companyCoverage')).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('recounts the same company index under a complete live restriction on all three routes', () =>
  Effect.gen(function* restrictedCompany() {
    const attempt = (yield* fixture())({ seal: 'RESTRICTED' });
    const listing = yield* attempt.listing({ ...listingRequest, ...buyer('A'), pageSize: 2 });
    expect(listing).toMatchObject({
      facets: { groups: [{ values: [{ count: 1, value: category }] }], state: 'ready' },
      products: { total: { kind: 'exact', value: 1 } },
    });
    const full = yield* attempt.search({ ...searchRequest, ...buyer('A') });
    const suggestions = yield* attempt.suggest({ ...searchRequest, ...buyer('A') });
    for (const result of [listing, full, suggestions]) {
      expect(productIds(result)).toEqual([publicProduct.resourceId]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses a company restriction that changes while Core recounts the publication', () =>
  Effect.gen(function* movedRestriction() {
    const attempt = (yield* fixture())({ seal: 'RESTRICTED', secondSeal: 'CURRENT' });
    const failure = yield* Effect.flip(attempt.listing({ ...listingRequest, ...buyer('A'), pageSize: 2 }));
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }).pipe(withStandInDatabaseClock),
);

it.effect('gives every business buyer and a Guest the same public Category and Content groups', () =>
  Effect.gen(function* publicGroups() {
    const attempt = (yield* fixture())();
    for (const audience of [buyer('A'), buyer('B'), {}]) {
      const searched = yield* attempt.search({ ...searchRequest, ...audience });
      expect(searched).toMatchObject({
        categories: { hits: [publicCategoryHit], state: 'ready' },
        content: { hits: [publicContentHit], state: 'ready' },
        state: 'results',
      });
      const suggested = yield* attempt.suggest({ ...searchRequest, ...audience });
      if (suggested.state !== 'suggestions') {
        return yield* Effect.die('Expected suggestions');
      }
      expect(suggested.groups.find(({ group }) => group === 'CATEGORIES')).toMatchObject({
        hits: [{ identity: publicCategoryHit.identity, title: publicCategoryHit.title }],
      });
      expect(suggested.groups.find(({ group }) => group === 'CONTENT')).toMatchObject({
        hits: [{ identity: publicContentHit.identity, title: publicContentHit.title }],
      });
    }
    return yield* Effect.void;
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);

it.effect('never lets a Guest positive entry authorize a company without explicit Assortment equivalence', () =>
  Effect.gen(function* guestToB2b() {
    const attempt = (yield* fixture({ aPrivate: false, guestOnly: true }))();
    const guest = yield* attempt.listing({ ...listingRequest, pageSize: 2 });
    expect(guest).toMatchObject({
      facets: { groups: [{ values: [{ count: 2, value: category }] }], state: 'ready' },
      products: { total: { kind: 'exact', value: 2 } },
    });
    expect(productIds(guest)).toEqual([publicProduct.resourceId, privateProduct.resourceId]);
    // The same Tenant's Guest lane holds the private Product, but neither company reuses it:
    // each company is served only by its own seal, without the hit, suggestion, facet value or count.
    for (const company of ['A', 'B'] as const) {
      const listed = yield* attempt.listing({ ...listingRequest, ...buyer(company), pageSize: 2 });
      expect(listed).toMatchObject({
        facets: { groups: [{ values: [{ count: 1, value: category }] }], state: 'ready' },
        products: { hits: [{ identity: { productRef: publicProduct } }], total: { kind: 'exact', value: 1 } },
      });
      expect(productIds(listed)).toEqual([publicProduct.resourceId]);
      expect(productIds(yield* attempt.search({ ...searchRequest, ...buyer(company) }))).toEqual([
        publicProduct.resourceId,
      ]);
      expect(productIds(yield* attempt.suggest({ ...searchRequest, ...buyer(company) }))).toEqual([
        publicProduct.resourceId,
      ]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  "never reveals company A's private SKU, title or Product to company B or a Guest on suggestions, even after revocation",
  () =>
    Effect.gen(function* privateSkuOnlyForA() {
      const attempt = (yield* fixture())();
      const exactSku = { languageTag, query: privateSku } as const;
      const aSuggested = yield* attempt.suggest({ ...exactSku, ...buyer('A') });
      expect(productIds(aSuggested)).toEqual([privateProduct.resourceId]);
      expect(
        aSuggested.state === 'suggestions' && aSuggested.groups.find(({ group }) => group === 'PRODUCTS'),
      ).toMatchObject({
        group: 'PRODUCTS',
        hits: [{ identity: { kind: 'product', productRef: privateProduct }, title: 'Table private' }],
      });
      // B and a Guest answer exactly the same whether or not A's private Product exists, and name none of it.
      const observe = Effect.fnUntraced(function* observe(aPrivate: boolean) {
        const other = (yield* fixture({ aPrivate }))();
        const answers: ReadResult[] = [];
        for (const audience of [buyer('B'), {}]) {
          answers.push(yield* other.suggest({ ...exactSku, ...audience }));
        }
        return answers;
      });
      const withPrivate = yield* observe(true);
      expect(yield* observe(false)).toStrictEqual(withPrivate);
      for (const answer of withPrivate) {
        const text = JSON.stringify(answer);
        expect(productIds(answer)).not.toContain(privateProduct.resourceId);
        expect(text).not.toContain(privateSku);
        expect(text).not.toContain('Table private');
        expect(text).not.toContain(privateProduct.resourceId);
        expect(text).not.toContain(privateVariant.resourceId);
      }
      const refused = yield* Effect.flip(attempt.suggest({ ...exactSku, ...buyer('revoked') }));
      expect(Schema.is(ReadPermissionDenied)(refused)).toBe(true);
      expect(JSON.stringify(refused)).not.toContain(privateSku);
      expect(JSON.stringify(refused)).not.toContain('Table private');
      expect(JSON.stringify(refused)).not.toContain(privateProduct.resourceId);
    }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);

it.effect('drops the named Products and hides exact totals and facets while the company seal catches up', () =>
  Effect.gen(function* catchingUp() {
    const attempt = (yield* fixture({ withThird: true }))({ seal: 'CATCHING_UP' });
    const listed = yield* attempt.listing({ ...listingRequest, ...buyer('A'), pageSize: 2 });
    expect(productIds(listed)).toEqual([publicProduct.resourceId, thirdProduct.resourceId]);
    expect(listed).toHaveProperty(
      'products.hits',
      [publicProduct, thirdProduct].map((productRef) =>
        expect.objectContaining({ identity: expect.objectContaining({ productRef }) }),
      ),
    );
    expect(listed).toMatchObject({ facets: { state: 'unavailable' }, state: 'results' });
    expect(listed).not.toHaveProperty('products.total');
    expect(productIds(yield* attempt.search({ ...searchRequest, ...buyer('A') }))).toEqual([
      publicProduct.resourceId,
      thirdProduct.resourceId,
    ]);
    expect(productIds(yield* attempt.suggest({ ...searchRequest, ...buyer('A') }))).toEqual([
      publicProduct.resourceId,
      thirdProduct.resourceId,
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  'answers unavailable, never an empty Content group, while a slice points at a Content unit of an earlier release',
  () =>
    Effect.gen(function* earlierContentUnit() {
      const attempts = yield* fixture();
      const attempt = attempts({ earlierContentUnit: true });
      for (const audience of [buyer('A'), {}]) {
        expect(
          Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(attempt.search({ ...searchRequest, ...audience }))),
        ).toBe(true);
        expect(
          Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(attempt.suggest({ ...searchRequest, ...audience }))),
        ).toBe(true);
        // A listing asks no group: it keeps serving from the same lane.
        expect(yield* attempt.listing({ ...listingRequest, ...audience })).toMatchObject({ state: 'results' });
      }
      // Once the runner points the slices at the unit of the current profile, the same reads answer the group again.
      const served = attempts();
      expect(yield* served.search({ ...searchRequest, ...buyer('A') })).toMatchObject({
        content: { hits: [publicContentHit], state: 'ready' },
      });
    }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);

/**
 * The edge states what is left of its route deadline on every business buyer's read, as on a Guest's. A Customer Context
 * or Assortment that does not answer holds the read exactly that long: the waiting owner call is interrupted with it and
 * the answer is the edge's unavailable, never a partial or earlier page.
 */
it.effect("ends a business buyer's read at its caller's deadline while an owner does not answer", () =>
  Effect.gen(function* silentOwners() {
    const attempts = yield* fixture();
    type Attempt = ReturnType<typeof attempts>;
    type Read = ReturnType<Attempt['listing' | 'search' | 'suggest']>;
    const reads: readonly ((attempt: Attempt) => Effect.Effect<Effect.Success<Read>, Effect.Error<Read>>)[] = [
      (attempt) => attempt.listing({ ...listingRequest, ...buyer('A') }),
      (attempt) => attempt.search({ ...searchRequest, ...buyer('A') }),
      (attempt) => attempt.suggest({ ...searchRequest, ...buyer('A') }),
    ];
    for (const owner of ['signedIn', 'companyCoverage'] as const) {
      for (const read of reads) {
        const attempt = attempts({ silentOwner: owner });
        const stated = Headers.fromInput({ [REQUEST_DEADLINE_HEADER]: '300' });
        const fiber = yield* read(attempt).pipe(
          withStatedRequestDeadline(stated, () => 'deadline' as const),
          Effect.forkChild,
        );
        yield* Deferred.await(attempt.reached);
        yield* TestClock.adjust('299 millis');
        expect(attempt.interrupted).toEqual([]);
        yield* TestClock.adjust('1 millis');
        expect(yield* Effect.flip(Fiber.join(fiber))).toBe('deadline');
        expect(attempt.interrupted).toEqual([owner]);
        expect(attempt.ownerCalls().at(-1)).toBe(owner);
      }
    }
  }).pipe(withStandInDatabaseClock),
);

/** Customer Context's admission of a buyer of `counterpartyId`, as Search holds it once admitted. */
const admittedCompany = (counterpartyId: string, at: DateTime.Utc): CompanyAdmission => {
  const answer = companyAdmission(counterpartyId, at);
  if (answer.outcome !== 'ADMITTED' || !Schema.is(CounterpartyStorefrontDiscoveryContextSchema)(answer.context)) {
    throw new Error('Expected a company admission');
  }
  return { context: answer.context, counterpartyId, discoveryProof: proofs.A };
};

/** The same storefront client relayed for a second storefront of the Tenant, and for a foreign Tenant. */
const relayedFor = (overrides: Partial<OperationalScope>) =>
  trustVerifiedGatewayPrincipalContext(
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
      ...overrides,
    },
    'a'.repeat(64),
    undefined,
    { appId: 'commerce-storefront-api', buildMarker: 'company-test', principalId },
  );
const otherScopes = [
  relayedFor({ trustedStorefrontId: 'wholesale-two' }),
  relayedFor({ trustedStorefrontId: storefrontAppId, trustedStorefrontResourceId: id(5) }),
  relayedFor({ legalEntityId: id(12) }),
  relayedFor({ tenantId: id(13) }),
];

const allUnavailable = Effect.fnUntraced(function* allUnavailable(
  attempt: ReturnType<Effect.Success<ReturnType<typeof fixture>>>,
  audience: ReturnType<typeof buyer>,
) {
  for (const answer of [
    Effect.flip(attempt.listing({ ...listingRequest, ...audience })),
    Effect.flip(attempt.search({ ...searchRequest, ...audience })),
    Effect.flip(attempt.suggest({ ...searchRequest, ...audience })),
  ]) {
    expect(Schema.is(ReadHandlerUnavailable)(yield* answer)).toBe(true);
  }
});

it.effect('never serves an admission of one storefront, seller or Tenant to a request relayed for another', () =>
  Effect.gen(function* otherStorefronts() {
    const attempts = yield* fixture();
    for (const relayed of otherScopes) {
      const attempt = attempts({ scope: relayed });
      yield* allUnavailable(attempt, buyer('A'));
      expect(attempt.lookups).toEqual([]);
      // Even handed an admitted company directly, Search keys no lane outside the relayed storefront.
      const forged = yield* Effect.flip(attempt.admittedListing(admittedCompany(companyA, yield* DateTime.now)));
      expect(Schema.is(QueryUnavailable)(forged)).toBe(true);
      expect(attempt.lookups).toEqual([]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('serves nothing to a company whose id is not the canonical spelling, at admission or at release', () =>
  Effect.gen(function* nonCanonical() {
    const attempt = (yield* fixture())();
    yield* allUnavailable(attempt, {
      b2b: { counterpartyId: upperCompany, discoveryProof: proofs.upper, marketId },
    });
    expect(attempt.lookups).toEqual([]);
    // Handed past the admission, the lane is read but its release refuses the spelling before asking Assortment.
    const forged = yield* Effect.flip(attempt.admittedListing(admittedCompany(upperCompany, yield* DateTime.now)));
    expect(Schema.is(QueryUnavailable)(forged)).toBe(true);
    expect(attempt.lookups.map(({ counterpartyId }) => counterpartyId)).toContain(upperCompany);
    expect(attempt.verified).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.effect("leaves company B's and a Guest's complete answers unchanged when A's private Product is added", () =>
  Effect.gen(function* unchangedOthers() {
    const observe = Effect.fnUntraced(function* observe(aPrivate: boolean) {
      const attempt = (yield* fixture({ aPrivate }))();
      const answers: ReadResult[] = [];
      for (const audience of [buyer('B'), {}]) {
        answers.push(
          yield* attempt.listing({ ...listingRequest, ...audience, pageSize: 2 }),
          yield* attempt.search({ ...searchRequest, ...audience }),
          yield* attempt.suggest({ ...searchRequest, ...audience }),
        );
      }
      return answers;
    });
    const without = yield* observe(false);
    expect(yield* observe(true)).toStrictEqual(without);
    expect(without.flatMap(productIds)).not.toContain(privateProduct.resourceId);
  }).pipe(withStandInDatabaseClock),
);

it.effect("answers unavailable when the grant is revoked between Search's admission and Assortment's", () =>
  Effect.gen(function* revokedBetween() {
    const attempt = (yield* fixture())({ revokedAfterAdmission: true });
    yield* allUnavailable(attempt, buyer('A'));
    expect(attempt.ownerCalls()).toEqual([
      'signedIn',
      'companyCoverage',
      'signedIn',
      'companyCoverage',
      'signedIn',
      'companyCoverage',
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect(
  'restarts a stored full-search cursor after a company switch or a moved seal; a stale seal is unavailable',
  () =>
    Effect.gen(function* fullSearchCursor() {
      const attempts = yield* fixture();
      const first = yield* attempts().search({ ...searchRequest, ...buyer('A'), pageSize: 1 });
      if (first.state !== 'results' || !('next' in first.products) || first.products.next === undefined) {
        return yield* Effect.die('Expected a continued company full search');
      }
      const cursor = first.products.next;
      const switched = attempts();
      expect(yield* switched.search({ ...searchRequest, ...buyer('B'), cursor, pageSize: 1 })).toEqual({
        state: 'restart_required',
      });
      expect(switched.lookups.some(({ counterpartyId }) => counterpartyId === companyA)).toBe(false);
      expect(yield* attempts().search({ ...searchRequest, cursor, pageSize: 1 })).toEqual({
        state: 'restart_required',
      });
      expect(
        yield* attempts({ movedSeal: true }).search({ ...searchRequest, ...buyer('A'), cursor, pageSize: 1 }),
      ).toEqual({ state: 'restart_required' });
      const stale = yield* Effect.flip(
        attempts({ seal: 'STALE' }).search({ ...searchRequest, ...buyer('A'), cursor, pageSize: 1 }),
      );
      expect(Schema.is(ReadHandlerUnavailable)(stale)).toBe(true);
      return yield* Effect.void;
    }).pipe(withStandInDatabaseClock),
);

it.effect('verifies suggestions without a Product group against the company seal too', () =>
  Effect.gen(function* groupsOnly() {
    const attempts = yield* fixture();
    const current = attempts({ noProductSuggestions: true });
    const suggested = yield* current.suggest({ ...searchRequest, ...buyer('A') });
    expect(suggested).toMatchObject({ state: 'suggestions' });
    expect(productIds(suggested)).toEqual([]);
    expect(current.verified).toEqual([
      { counterpartyId: companyA, digest: audiences.A.digest, productCount: 1, proof: proofs.A },
    ]);
    for (const seal of ['STALE', 'UNVERIFIABLE'] as const) {
      const refused = yield* Effect.flip(
        attempts({ noProductSuggestions: true, seal }).suggest({ ...searchRequest, ...buyer('A') }),
      );
      expect(Schema.is(ReadHandlerUnavailable)(refused)).toBe(true);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('still enters the storefront fast path for a Guest, and never for a company or its memo', () =>
  Effect.gen(function* guestFastPath() {
    const attempts = yield* fixture();
    const guest = attempts();
    yield* guest.listing({ ...listingRequest, pageSize: 2 });
    yield* guest.search(searchRequest);
    yield* guest.suggest(searchRequest);
    expect(guest.fastPathReads).toEqual(['generations', 'generations', 'generations']);
    const company = attempts();
    const before = yield* Ref.get(company.memo);
    yield* company.listing({ ...listingRequest, ...buyer('A'), pageSize: 2 });
    yield* company.search({ ...searchRequest, ...buyer('A') });
    yield* company.suggest({ ...searchRequest, ...buyer('A') });
    expect(company.fastPathReads).toEqual([]);
    expect(yield* Ref.get(company.memo)).toBe(before);
  }).pipe(withStandInDatabaseClock),
);

/**
 * The serving configuration is a pure function of one immutable revision: the release recheck reads the revision the
 * lane was bound under, which is the one this generation served, so it takes the resolved configuration instead of
 * loading and resolving the same sections a second time. Two reads of the repository remain per page: the bind's
 * head and revision, and the recheck's head that proves the generation has not moved.
 */
it.effect("resolves the serving configuration once per business buyer's page, not once per release check", () =>
  Effect.gen(function* configurationOnce() {
    for (const route of ['list', 'full', 'suggest'] as const) {
      // A cold configuration cache per route, as a process that has not served this generation yet.
      const attempt = (yield* fixture({ aPrivate: true }))({ noProductSuggestions: true });
      if (route === 'list') {
        yield* attempt.listing({ ...listingRequest, ...buyer('A'), pageSize: 2 });
      } else if (route === 'full') {
        yield* attempt.search({ ...searchRequest, ...buyer('A') });
      } else {
        yield* attempt.suggest({ ...searchRequest, ...buyer('A') });
      }
      expect(attempt.ownerCalls()).toEqual(['signedIn', 'companyCoverage']);
      expect(readsOf(attempt.configurationReads)).toEqual({
        loadActive: 2,
        loadHead: 3,
        loadRevision: 1,
        loadSections: 1,
      });
    }
    return yield* Effect.void;
  }).pipe(withStandInDatabaseClock),
);

/**
 * A page with hits asks Storefront Registry for their public addresses after it was released, and the lookup may
 * outlast that release. The page is therefore proved again after it: the owner verification and the recheck run twice
 * for one buyer page, and Assortment re-admits the buyer on its second call. Both checks of the second pass read the
 * revision the lane was bound under, so the configured sections are resolved once for the whole page.
 */
it.effect("proves a business buyer's page once before and once after its address lookup", () =>
  Effect.gen(function* afterLookup() {
    const attempt = (yield* fixture({ aPrivate: true }))({
      links: 'answers',
      noProductSuggestions: true,
      scope: relayedFor({ trustedStorefrontResourceId: storefrontApplicationId }),
    });
    yield* attempt.listing({ ...listingRequest, ...buyer('A'), pageSize: 2 });
    expect(attempt.linkLookups).toEqual(['confirm']);
    expect(attempt.ownerCalls()).toEqual(['signedIn', 'companyCoverage', 'companyCoverage']);
    expect(attempt.verified).toHaveLength(2);
    expect(readsOf(attempt.configurationReads)).toEqual({
      loadActive: 3,
      loadHead: 4,
      loadRevision: 1,
      loadSections: 1,
    });
    return yield* Effect.void;
  }).pipe(withStandInDatabaseClock),
);

/*
 * Content hits never name a hidden Product (#1609, #1627). Content publishes one page whose title is about company A's
 * private Product beside public pages; every lane is read beside the same real Content unit, and the release check
 * verifies the Products a page names with the buyer's own seal. Each audience that may not see the Product is compared
 * with the same audience over a Content unit in which the page does not exist.
 */
const aboutPrivate: PublishedPage = {
  productIds: [privateProduct.resourceId],
  title: 'Table',
  useKey: 'private-table',
};
/** More public pages than Full Search's 24 Content hits, so a page that took a slot would push one out. */
const publicPages: readonly PublishedPage[] = [
  guide,
  ...Array.from({ length: 24 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0');
    return { title: `Table guide ${number}`, useKey: `guide-${number}` };
  }),
];

/** The identity of the first Content hit an answer shows. */
const firstContent = (answer: ReadResult) => {
  if (answer.state === 'suggestions') {
    return answer.groups.find(({ group }) => group === 'CONTENT')?.hits[0]?.identity;
  }
  return answer.state === 'results' && 'content' in answer && answer.content.state === 'ready'
    ? answer.content.hits[0]?.identity
    : undefined;
};

/** What a buyer is shown of the groups and Products, without the sealed continuation each fixture keys anew. */
const shown = (answer: ReadResult) => {
  if (answer.state === 'suggestions') {
    return answer.groups;
  }
  return answer.state === 'results' && 'content' in answer
    ? { categories: answer.categories, content: answer.content, products: answer.products.hits }
    : answer;
};

it.effect("a Content page naming company A's private Product is A's alone and leaves B and a Guest no gap", () =>
  Effect.gen(function* contentNamingPrivate() {
    const withPage = (yield* fixture({ contentPages: [aboutPrivate, ...publicPages] }))();
    const without = (yield* fixture({ contentPages: publicPages }))();
    for (const audience of [buyer('B'), {}]) {
      const request = { ...searchRequest, ...audience };
      expect(shown(yield* withPage.search(request))).toStrictEqual(shown(yield* without.search(request)));
      expect(shown(yield* withPage.suggest(request))).toStrictEqual(shown(yield* without.suggest(request)));
    }
    // B's and the Guest's reads never met a page naming a Product, so none paid for a second check.
    expect(withPage.verified).toStrictEqual(without.verified);
    // A's buyer finds the page first, by its exact title, in both answers; its Product is checked with A's seal.
    const { identity } = publishedContentHit(tenantId, languageTag, aboutPrivate);
    expect(firstContent(yield* withPage.search({ ...searchRequest, ...buyer('A') }))).toStrictEqual(identity);
    expect(firstContent(yield* withPage.suggest({ ...searchRequest, ...buyer('A') }))).toStrictEqual(identity);
    expect(withPage.verified.filter(({ counterpartyId }) => counterpartyId === companyA)).toContainEqual(
      expect.objectContaining({ productCount: 1, proof: proofs.A }),
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect("withholds A's page while A's seal catches up on its Product, and the next page takes its slot", () =>
  Effect.gen(function* contentWhileCatchingUp() {
    // Assortment withdrew A's private Product from A's assortment and answers CATCHING_UP: A's sealed lane still holds
    // it, so Core's read keeps the page and the live check drops it after the read. Full Search reads 24 Content rows,
    // more pages match, and the group is read again withholding the Product, so the next page takes the slot.
    const withPage = (yield* fixture({ contentPages: [aboutPrivate, ...publicPages] }))({ seal: 'CATCHING_UP' });
    const without = (yield* fixture({ contentPages: publicPages }))({ seal: 'CATCHING_UP' });
    const request = { ...searchRequest, ...buyer('A') };
    const searched = yield* withPage.search(request);
    const complete = yield* without.search(request);
    // The whole answer, not only its groups: hits, order, count and the absent total and next page of a catch-up.
    expect(searched).toStrictEqual(complete);
    expect(complete).toHaveProperty('content.hits.length', 24);
    const suggested = yield* withPage.suggest(request);
    expect(suggested).toStrictEqual(yield* without.suggest(request));
    expect(JSON.stringify([searched, suggested])).not.toContain('private-table');
  }).pipe(withStandInDatabaseClock),
);
