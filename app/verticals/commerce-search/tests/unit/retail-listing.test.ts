import { makeCatalogSearchPricingWire } from '@app/catalog-selection-contracts/testing/catalog-search-pricing';
import { CatalogRetailSearchPricingResponseSchema } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import {
  decodeGuestSearchFenceRow,
  guestSearchFenceVerdict,
} from '@app/catalog-selection-contracts/guest-search-fence';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { SignedInStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { StorefrontMetricFacetSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import type { StorefrontMetricFacet } from '@app/commerce-search-contracts/domain/storefront-search';
import {
  RetailListingPricingSchema,
  StorefrontProductSearchResponseSchema,
} from '@app/commerce-search-contracts/storefront-product-search';
import {
  CoreSearchProjectionStore,
  ReadPermissionDenied,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  CoreSearchStructuredStore,
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredPage } from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { Clock, Context, DateTime, Deferred, Effect, Exit, Layer, Logger, Option, Redacted, Ref, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { answerStorefrontQuery, storefrontListingQueryOptions } from '../../api/query-live.ts';
import type { DiscoveryQueryServices } from '../../api/query-live.ts';
import { CommerceSearchCapabilitiesLive } from '../../src/capabilities/registry.ts';
import { validateMerchandising } from '../../src/configuration/merchandising/rules.ts';
import { MerchandisingSectionSchema } from '../../shared/configuration/merchandising.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { resolveEffectivePolicy } from '../../src/configuration/policy/effective.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import type { DiscoveryContext } from '../../src/query/context.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import { StorefrontAddressesLookupService } from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import { discoveryLexicalScope, facetOptionsOf, laneStructured } from '../../src/projection/lane-build/descriptor.ts';
import {
  discoveryProjectionUnit,
  discoveryProjectionWorker,
  discoveryReadRegistration,
} from '../../src/projection/run/registration.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import type { EffectiveSearchConfiguration } from '../../src/query/configuration.ts';
import { CursorKeyring } from '../../src/query/cursor-keyring.ts';
import { StorefrontFastPathMemo, StorefrontFastPathMemoLive } from '../../src/query/fast-path.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { runProductListing } from '../../src/query/listing.ts';
import { mixedClassificationMetadata } from '../support/classification-layouts.ts';
import { unavailableCoreQuery } from '../../src/query/order.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { QueryInvalid } from '../../src/query/request.ts';
import type { ReleasedPopulationReader } from '../../src/query/released-population.ts';
import { LINK_DEADLINES, withRelayedStorefrontLinks } from '../../src/query/storefront-links.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import type { RetailAdmission } from '../../src/services/retail-admission.ts';
import { ConfigurationScopeSchema } from '../../shared/configuration/policy.ts';
import type { SearchOptionsPatch } from '../../shared/configuration/policy.ts';
import { observeGuestRefusal } from '../support/guest-refusal.ts';
import type { CatalogStockRosterRead } from '../../src/services/stock-roster.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
    trustedStorefrontResourceId: id(24),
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
const assessedAt = DateTime.makeUnsafe(1_800_000_000_000);
const deadline = DateTime.add(assessedAt, { seconds: 5 });
const renewalTimes = { expires: DateTime.toEpochMillis(deadline), 'last-valid': DateTime.toEpochMillis(deadline) - 1 };
const wire = makeCatalogSearchPricingWire({ amount: '1', assessedAt, tenantId, validUntil: deadline });
const product = (resourceId: string): ProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});
// One hit on this page, one on the next page, one outside the entire matching result.
const products = [product(wire.id(1)), product(wire.productRef.resourceId), product(wire.id(3))];
const indexedResourceIds = products.map(({ resourceId }) => resourceId);
const hidden = product(wire.id(30));
const calls = discoveryQueryCalls('commerce.search.api.storefront-product-search');

const activate = Effect.fnUntraced(function* activate(population: readonly ProductRef[]) {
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
  const documents = population.map((ref, index) => {
    const title = index === 2 ? 'Lamp' : `Table ${index}`;
    return {
      archived: false,
      facets: [],
      // A generation of both classification stamps, as one can be until the reconcile pass rebuilds its lane.
      metadata: mixedClassificationMetadata(index),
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
    documentCount: population.length,
    generationKey: activeGenerationKey,
    nextPage: 1,
    status: 'active',
  });
  let nextRebuildVersion = 1;
  const publishDocuments = Effect.fnUntraced(function* publishDocuments(nextDocuments: typeof documents) {
    const current = yield* readGeneration(unit, scope);
    const nextTarget = { ...unit, generationKey: crypto.randomUUID() };
    const expected = {
      ...nextTarget,
      expectedActiveRevision: current.activeRevision,
      expectedInvalidationRevision: current.invalidationRevision,
    };
    nextRebuildVersion += 1;
    yield* rebuildGeneration({ ...expected, kind: 'begin', rebuildVersion: String(nextRebuildVersion) }, worker);
    const staged = yield* rebuildGeneration(
      { ...nextTarget, documents: nextDocuments, kind: 'stage', page: 0 },
      worker,
    );
    yield* rebuildGeneration(
      {
        ...expected,
        coverage: { current: true },
        expectedDigest: staged.digest,
        expectedDocumentCount: staged.documentCount,
        kind: 'activate',
      },
      worker,
    );
    const next = yield* readGeneration(unit, scope);
    if (next.stage === undefined) {
      return yield* Effect.die('Expected the restored generation to be active');
    }
    const pin = {
      activeGenerationKey: next.activeGenerationKey,
      activeRevision: next.activeRevision,
      digest: next.stage.digest,
      documentCount: next.stage.documentCount,
      invalidationRevision: next.invalidationRevision,
      rebuildVersion: next.rebuildVersion,
    };
    return { generation: next, pin };
  });
  const pin = { activeGenerationKey, activeRevision, digest, documentCount, invalidationRevision, rebuildVersion };
  return {
    ...memory,
    documents,
    generation,
    pin,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    publishDocuments,
  };
});

interface Scenario {
  readonly approved?: readonly string[];
  readonly catalogAssessedAt?: DateTime.Utc;
  readonly cursor?: string;
  readonly disclosure?: 'refused' | 'wrong-generation' | 'revoked' | 'moved' | 'expires';
  readonly duplicateHit?: boolean;
  readonly evaluatedAt?: DateTime.Utc;
  readonly fence?: 'classification' | 'policy' | 'catch-up' | 'draft-only' | 'initial-draft';
  readonly filters?: { readonly categories?: readonly (typeof category.categoryRef)[] };
  readonly finalEntry?: 'missing' | 'lane' | 'seal' | 'digest' | 'configuration' | 'successor';
  readonly handoff?: 'current' | 'expires' | 'last-valid';
  readonly hiddenProduct?: 'excluded' | 'newly-included' | 'substituted' | 'changed-before-release';
  /**
   * How a hypothetical read meets the Catalog call of its page: `meets-catalog` holds each until the other has started,
   * `moved` answers of another publication, `hangs` never answers and Catalog refuses once it has started.
   */
  readonly hypothesis?: 'meets-catalog' | 'moved' | 'hangs';
  readonly identity?: 'new-binding' | 'other-principal' | 'other-profile' | 'new-evidence';
  readonly inventory?: 'missing' | 'withdrawn' | 'changed';
  /** The edge narrows the page by a filter Search cannot evaluate, and asks the facet hypotheses. */
  readonly metricFacets?: true;
  readonly pageSize?: number;
  readonly postRegistryBoundary?: DateTime.Utc;
  readonly pricing?: readonly ProductRef[];
  readonly renewed?: readonly string[];
  readonly sort?: 'RELEVANCE' | 'TITLE_ASC' | 'TITLE_DESC' | 'PRICE_ASC' | 'PRICE_DESC';
  readonly stock?: 'named' | 'too_many' | 'unavailable';
  /**
   * Catalog states the priced Products have more selections than one priced batch holds; `late` answers so only once
   * the pricing deadline has passed, `rolled-back` with the clock stepped back behind the Catalog call.
   */
  readonly tooMany?: true | 'late' | 'rolled-back';
}

const admission = (at: DateTime.Utc, identity: Scenario['identity']) => {
  // Vary the subject and the opaque evidence independently: the cursor must bind both.
  const retailProfileId = identity === 'other-profile' ? id(20) : id(21);
  return Schema.decodeUnknownSync(SignedInStorefrontDiscoveryContextSchema)({
    ...slice,
    evaluatedAt: DateTime.formatIso(at),
    evidenceRef: `v1:${(identity === 'new-evidence' ? 'b' : 'c').repeat(64)}`,
    nextApplicabilityBoundary: DateTime.formatIso(DateTime.add(at, { seconds: 30 })),
    principalId: identity === 'other-principal' ? id(22) : id(23),
    retailProfileId,
    storefrontApplicationId: id(24),
    subject: {
      bindingId: identity === 'new-binding' ? id(25) : id(26),
      kind: 'RETAIL',
      profileId: retailProfileId,
    },
    visibility: 'PUBLIC',
  });
};

const duplicateFirstHit = (page: CoreSearchStructuredPage) => {
  const [first] = page.hits;
  if (first === undefined || page.hits.length !== 2) {
    throw new Error('Expected two exhaustive hits');
  }
  return { ...page, hits: [first, first] };
};

const pricedCatalog = (pricing: Scenario['pricing'], handoff: Scenario['handoff'], at: DateTime.Utc) => {
  if (pricing === undefined || pricing.length === 0) {
    return null;
  }
  const { bare } = makeCatalogSearchPricingWire({ amount: '1', assessedAt: at, tenantId, validUntil: deadline });
  const selections = {
    basis: catalogBasis,
    kind: 'verified',
    products: pricing.map((productRef) => ({
      productRef,
      productRevision: 1,
      selections: handoff ? [bare.choice] : [],
    })),
  };
  return Schema.decodeUnknownSync(CatalogRetailSearchPricingResponseSchema.members[0])({
    kind: 'verified',
    pricing: { ...selections, handoffs: handoff ? [bare.handoff] : [] },
    selections,
  });
};

interface StockAsked {
  readonly expectedBasis: unknown;
  readonly productRefs: readonly unknown[];
}

const stockRosterReader =
  (kind: NonNullable<Scenario['stock']>, asked: StockAsked[]): CatalogStockRosterRead =>
  (productRefs, expectedBasis) =>
    Effect.sync(() => {
      asked.push({ expectedBasis, productRefs });
      if (kind === 'named') {
        return { kind, products: productRefs.map((productRef) => ({ productRef, selections: [] })) };
      }
      return { kind };
    });

/** The request member asking for facet hypotheses, when the scenario's edge asks them. */
const hypothesesAsked = (metricFacets: Scenario['metricFacets']) =>
  metricFacets === undefined ? {} : { metricFacets: 'evaluate' as const };

const stockScenario = (stock: Scenario['stock'], asked: StockAsked[]) => {
  if (stock === undefined) {
    return { options: {}, request: {} };
  }
  return {
    options: { stockRoster: stockRosterReader(stock, asked) },
    request: { stock: 'current' as const },
  };
};

/** An active configuration of the Tenant: a pinned and boosted Product, its own options, or both. */
interface Configured {
  readonly options?: SearchOptionsPatch | undefined;
  readonly promoted?: ProductRef | undefined;
}

const activeConfiguration = ({ options, promoted }: Configured): DiscoveryQueryServices['configuration'] => {
  const empty = { layers: [], schemaVersion: 1 } as const;
  const selector = { kind: 'PRODUCT', ref: promoted };
  const merchandising =
    promoted === undefined
      ? empty
      : Schema.decodeUnknownSync(MerchandisingSectionSchema)({
          layers: [
            {
              kind: 'TENANT',
              rules: [
                { id: 'promoted-pin', kind: 'PIN', position: 1, priority: 1, revision: '1', selector },
                { amount: 100, id: 'promoted-boost', kind: 'BOOST', priority: 0, revision: '1', selector },
              ],
            },
          ],
          schemaVersion: 1,
        });
  const optionLayers =
    options === undefined ? empty : ({ layers: [{ kind: 'TENANT', options }], schemaVersion: 1 } as const);
  return {
    loadActive: () => Effect.succeed(Option.some({ generation: 1, revisionId: id(65) })),
    loadHead: () => Effect.succeed({ activeGeneration: 1, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
    loadRetirements: () => Effect.succeed([]),
    loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
    loadSections: () => Effect.succeed({ lexicon: empty, merchandising, options: optionLayers }),
  };
};

const fixture = Effect.fnUntraced(function* fixture(
  promoted?: ProductRef,
  optionPatch?: SearchOptionsPatch,
  population: readonly ProductRef[] = products,
) {
  const publishedIds = population.map(({ resourceId }) => resourceId);
  const configured =
    promoted === undefined && optionPatch === undefined ? undefined : { options: optionPatch, promoted };
  const configurationGeneration = configured === undefined ? 0 : 1;
  yield* TestClock.setTime(DateTime.toEpochMillis(assessedAt));
  const now = yield* DateTime.now;
  const {
    documents,
    generation: initialGeneration,
    pin: initialPin,
    profileFingerprint,
    projectionStore,
    publishDocuments,
    structuredStore,
  } = yield* activate(population);
  const baseSeal = {
    coverageDigest: `v1-${'a'.repeat(64)}`,
    coverageSetId: id(15),
    policyEpoch: policyGeneration,
  };
  const laneBase = {
    analyzerIdentity: 'none',
    attributeRoleBindings: {},
    catalogBasis,
    classificationBasis: formatDiscoveryClassificationBasis(classification),
    laneId,
    profileFingerprint,
    reclaimFailedAttempts: 0,
    reclaimFailure: null,
    reclaimRetryAt: null,
    reclamation: null,
    releaseDeadline: null,
    sliceBasisKey: `v1:${'a'.repeat(64)}`,
    sliceId: id(16),
    state: 'SERVING',
    tenantId,
    validFrom: DateTime.toDateUtc(DateTime.subtract(now, { seconds: 1 })),
    validUntil: DateTime.toDateUtc(DateTime.add(now, { minutes: 1 })),
  };
  const t2Documents = documents.map((document) => ({
    ...document,
    structured: {
      ...document.structured,
      fields: document.structured.fields.map((field) => ({ ...field, text: `${field.text} (T2)` })),
    },
    title: `${document.title} (T2)`,
  }));
  const servingOf = (
    generation: typeof initialGeneration,
    pin: typeof initialPin,
    seal: typeof baseSeal,
    sealRevision: bigint,
  ) => {
    const { activeGenerationKey, activeRevision, invalidationRevision } = pin;
    const lane = {
      ...laneBase,
      coreActiveRevision: BigInt(activeRevision),
      coreInvalidationRevision: BigInt(invalidationRevision),
      coverageDigest: seal.coverageDigest,
      coverageSetId: seal.coverageSetId,
      policyEpoch: seal.policyEpoch,
      sealRevision,
    };
    const sealed = {
      analyzerIdentity: lane.analyzerIdentity,
      catalogBasis,
      classificationBasis: lane.classificationBasis,
      coreActiveRevision: activeRevision,
      coreInvalidationRevision: invalidationRevision,
      coverageDigest: seal.coverageDigest,
      coverageSetId: seal.coverageSetId,
      generationKey: activeGenerationKey,
      policyEpoch: seal.policyEpoch,
      releaseDeadline: null,
      sealRevision: sealRevision.toString(),
      sliceBasisKey: lane.sliceBasisKey,
      validFrom: lane.validFrom.toISOString(),
      validUntil: lane.validUntil.toISOString(),
    };
    const staged = {
      ...sealed,
      coreActiveRevision: String(BigInt(activeRevision) + 1n),
      coverageDigest: `v1-${'c'.repeat(64)}`,
      coverageSetId: id(82),
      generationKey: id(83),
      sealRevision: String(sealRevision + 1n),
    };
    const directoryRow = {
      configurationGeneration,
      lane: { ...lane, successor: sealed },
      marketId: slice.marketId,
      sliceState: 'ACTIVE',
    };
    return { directoryRow, entry: Option.some(directoryRow), generation, lane, pin, sealed, staged };
  };
  let serving = servingOf(initialGeneration, initialPin, baseSeal, 1n);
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
  const attempt = ({
    approved = publishedIds,
    evaluatedAt = now,
    catalogAssessedAt = evaluatedAt,
    cursor,
    disclosure,
    duplicateHit,
    fence,
    filters = listing.filters,
    finalEntry,
    handoff,
    hiddenProduct,
    hypothesis,
    identity,
    inventory,
    metricFacets,
    pageSize = listing.pageSize,
    postRegistryBoundary,
    pricing,
    renewed = approved,
    sort = listing.sort,
    stock,
    tooMany,
  }: Scenario = {}) => {
    const current = serving;
    const constraint = {
      activeGenerationKey: current.pin.activeGenerationKey,
      activeRevision: current.pin.activeRevision,
      invalidationRevision: current.pin.invalidationRevision,
      publishedResourceIds: publishedIds,
      resourceIds: approved,
    };
    const events: string[] = [];
    const catalogAsked = Deferred.makeUnsafe<true>();
    const hangUntilInterrupted = Effect.never.pipe(
      Effect.onInterrupt(() => Effect.sync(() => events.push('interrupted'))),
    );
    const hypothesisAsked = Deferred.makeUnsafe<true>();
    const observed = hiddenProduct === undefined ? population : [...population, hidden];
    const afterPage = () => events.includes('page');
    const read: ReleasedPopulationReader['read'] = (input) =>
      Effect.sync(() => {
        events.push('inventory');
        expect(input.generation).toEqual(current.generation);
        expect(input.catalogBasis).toEqual(catalogBasis);
        expect(input.lane).toMatchObject({
          coreActiveRevision: current.pin.activeRevision,
          coreInvalidationRevision: current.pin.invalidationRevision,
          laneId,
          state: 'SERVING',
        });
        if (inventory === 'missing' || (afterPage() && inventory === 'withdrawn')) {
          return Option.none();
        }
        const productRefs =
          afterPage() && inventory === 'changed' ? [...products.slice(0, 2), product(wire.id(99))] : observed;
        return Option.some({ indexedResourceIds: publishedIds, pin: current.pin, productRefs });
      });
    const observedEntry =
      finalEntry === 'missing'
        ? Option.none()
        : Option.some({
            ...current.directoryRow,
            configurationGeneration: finalEntry === 'configuration' ? 1 : current.directoryRow.configurationGeneration,
            lane: {
              ...current.lane,
              coverageDigest: finalEntry === 'digest' ? `v1-${'b'.repeat(64)}` : current.lane.coverageDigest,
              laneId: finalEntry === 'lane' ? id(81) : laneId,
              sealRevision: finalEntry === 'seal' ? current.lane.sealRevision + 1n : current.lane.sealRevision,
              successor: finalEntry === 'successor' ? current.staged : { ...current.sealed },
            },
          });
    const transactionServices: DiscoveryQueryServices = {
      configuration:
        configured === undefined
          ? {
              loadActive: () => Effect.succeed(Option.none()),
              loadHead: () =>
                Effect.succeed({ activeGeneration: 0, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
              loadRetirements: () => Effect.die('Unexpected retirements'),
              loadRevision: () => Effect.die('Unexpected revision'),
              loadSections: () => Effect.die('Unexpected sections'),
            }
          : activeConfiguration(configured),
      directory: {
        lookup: (key) =>
          Effect.sync(() => {
            expect(key).toMatchObject(slice);
            return current.entry;
          }),
      },
      releasedPopulation: { read },
      storefrontFence: {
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
              entry: afterPage() ? observedEntry : current.entry,
              generations: Option.none(),
              policyEpoch: Option.some(change === 'policy' ? id(27) : policyGeneration),
            };
          }),
      },
    };
    const standIn = makeExecutionStandIn(calls, {
      // Any Guest admission, coverage verification, live decision or fallback is a defect.
      answers: {},
      operationAt: evaluatedAt,
      services: () => transactionServices,
    });
    const context = admission(evaluatedAt, identity);
    const disclose: RetailAdmission['disclose'] = Effect.fnUntraced(function* disclose(refs) {
      events.push('disclose');
      expect(standIn.steps.at(-1)?.kind).toBe('end');
      expect(refs).toEqual(observed);
      if (disclosure === 'refused') {
        return yield* new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Retail disclosure denied' });
      }
      if (afterPage() && (handoff === 'expires' || handoff === 'last-valid')) {
        yield* TestClock.setTime(renewalTimes[handoff]);
      }
      if (afterPage() && disclosure === 'revoked') {
        return yield* unavailableCoreQuery();
      }
      if (disclosure === 'expires') {
        if (!afterPage()) {
          return {
            approvedResourceIds: publishedIds,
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
        validUntil:
          postRegistryBoundary !== undefined && events.includes('confirmed')
            ? postRegistryBoundary
            : context.nextApplicabilityBoundary,
      };
    });
    const store = CoreSearchStructuredStore.of({
      ...structuredStore,
      queryPage: (...args) =>
        Effect.gen(function* answerPage() {
          const hypothetical = afterPage();
          events.push('page');
          expect(args[2]).toMatchObject(constraint);
          if (hypothetical && hypothesis !== undefined) {
            yield* Deferred.succeed(hypothesisAsked, true);
            if (hypothesis === 'meets-catalog') {
              yield* Deferred.await(catalogAsked);
            }
            if (hypothesis === 'hangs') {
              yield* hangUntilInterrupted;
            }
          }
          const page = yield* structuredStore.queryPage(...args);
          if (hypothetical && hypothesis === 'moved') {
            return { ...page, basis: { ...page.basis, activeRevision: '99' } };
          }
          return duplicateHit === true ? duplicateFirstHit(page) : page;
        }),
      readFacetDictionary: (...args) =>
        Effect.suspend(() => {
          events.push('dictionary');
          expect(args[2]).toMatchObject(constraint);
          return structuredStore.readFacetDictionary(...args);
        }),
    });
    const catalog = pricedCatalog(pricing, handoff, catalogAssessedAt);
    const price: NonNullable<RetailAdmission['pricing']> = (input) =>
      Effect.gen(function* answerCatalog() {
        events.push('catalog');
        expect(standIn.steps.at(-1)?.kind).toBe('end');
        expect(input).toStrictEqual({ amount: '1', expectedBasis: catalogBasis, productRefs: pricing });
        if (!catalog) {
          throw new Error('Unexpected Catalog call for an ineligible page');
        }
        yield* Deferred.succeed(catalogAsked, true);
        if (metricFacets === true && (hypothesis === 'meets-catalog' || hypothesis === 'hangs')) {
          yield* Deferred.await(hypothesisAsked);
        }
        if (hypothesis === 'hangs') {
          return yield* unavailableCoreQuery();
        }
        if (tooMany === 'late') {
          // The Retail context ends here, and with it the page's pricing deadline.
          yield* TestClock.setTime(DateTime.toEpochMillis(context.nextApplicabilityBoundary));
        }
        if (tooMany === 'rolled-back') {
          yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 1);
        }
        return tooMany === undefined ? catalog : ({ kind: 'too_many' } as const);
      });
    const stockAsked: StockAsked[] = [];
    const stockPlan = stockScenario(stock, stockAsked);
    const query = { ...listing, filters, pageSize, sort, ...stockPlan.request, ...hypothesesAsked(metricFacets) };
    const request = cursor === undefined ? query : { ...query, cursor };
    const options = {
      ...storefrontListingQueryOptions(request),
      requestedMarketId: context.marketId,
      ...stockPlan.options,
    };
    const admitted = { context, disclose };
    const queryContext = {
      call: standIn.call,
      retail: pricing === undefined ? admitted : { ...admitted, pricing: price },
      scope,
      transaction: standIn.transaction,
    };
    const result = (
      postRegistryBoundary === undefined
        ? runProductListing(request, options, queryContext)
        : withRelayedStorefrontLinks(
            queryContext,
            languageTag,
            LINK_DEADLINES.listing,
          )((linked) => runProductListing(request, options, linked)).pipe(
            Effect.provideService(StorefrontAddressesLookupService, {
              confirm: () =>
                Effect.sync(() => {
                  events.push('confirmed');
                  return new Map();
                }),
            }),
          )
    ).pipe(
      Effect.provideService(DiscoveryReadStores, { forLane: () => Effect.succeed(store) }),
      Effect.provide(services),
      Effect.ensuring(
        Effect.gen(function* noGuestMemo() {
          expect(yield* Ref.get(memo)).toBe(initialMemo);
        }),
      ),
    );
    return { catalog, context, events, result, stockAsked };
  };
  return Object.assign(attempt, {
    publishT2: () =>
      publishDocuments(t2Documents).pipe(
        Effect.tap(({ generation, pin }) =>
          Effect.sync(() => {
            serving = servingOf(
              generation,
              pin,
              { coverageDigest: `v1-${'d'.repeat(64)}`, coverageSetId: id(17), policyEpoch: policyGeneration },
              2n,
            );
          }),
        ),
      ),
    restoreT1: () =>
      publishDocuments(documents).pipe(
        Effect.tap(({ generation, pin }) =>
          Effect.sync(() => {
            serving = servingOf(generation, pin, baseSeal, 3n);
          }),
        ),
      ),
  });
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
      for (const identity of ['other-principal', 'other-profile', 'new-binding', 'new-evidence'] as const) {
        const foreign = attempt({ cursor, identity });
        expect(yield* foreign.result).toEqual({ state: 'restart_required' });
        expect(foreign.events).not.toContain('dictionary');
        expect(foreign.events).not.toContain('page');
      }
    }).pipe(withStandInDatabaseClock),
);

const hitsOf = (...refs: readonly ProductRef[]) => ({
  products: { hits: refs.map((productRef) => ({ identity: { productRef } })) },
});

it.effect('a Pin and Boost for an indexed but unapproved Product change no visible hit, order, total or facet', () =>
  Effect.gen(function* hiddenPromotion() {
    const query = { hiddenProduct: 'excluded', pageSize: 24, sort: 'RELEVANCE' } as const;
    const first = product(wire.id(1));
    const second = product(wire.productRef.resourceId);
    // The same rules on a visible Product move it first: the promotion is live in this fixture.
    expect(yield* (yield* fixture())(query).result).toMatchObject(hitsOf(first, second));
    expect(yield* (yield* fixture(second))(query).result).toMatchObject(hitsOf(second, first));
    const narrowed = { ...query, approved: indexedResourceIds.slice(1) };
    const baseline = yield* (yield* fixture())(narrowed).result;
    expect(baseline).toMatchObject({
      appliedSort: 'RELEVANCE',
      facets: { groups: [{ values: [{ count: 1, value: category }] }], state: 'ready' },
      products: { hits: [{ identity: { productRef: second } }], total: { kind: 'exact', value: 1 } },
      state: 'results',
    });
    const promoted = yield* (yield* fixture(first))(narrowed).result;
    expect(promoted).toStrictEqual(baseline);
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);

it.effect('makes hidden-only and unknown categories indistinguishable but allows a valid filter with no matches', () =>
  Effect.gen(function* checkCategoryVisibility() {
    const attempt = yield* fixture();
    // A Category whose only Products are hidden is a valid question with nothing to show: an honest empty page, never
    // an outage, and the same page as for a Category that does not exist (#1625 A5, #1628 B3, #1684 E2).
    const hiddenOnly = yield* attempt({ approved: [] }).result;
    const unknown = yield* attempt({
      approved: [],
      filters: { categories: [{ ...category.categoryRef, resourceId: id(31) }] },
    }).result;
    expect(hiddenOnly).toMatchObject({ products: { hits: [], total: { kind: 'exact', value: 0 } }, state: 'results' });
    expect(hiddenOnly).not.toHaveProperty('products.next');
    expect(unknown).toStrictEqual(hiddenOnly);

    // Only the Lamp is approved: its category is visible, but it does not match “table”.
    const page = yield* attempt({ approved: indexedResourceIds.slice(2) }).result;
    expect(page).toMatchObject({ products: { hits: [], total: { kind: 'exact', value: 0 } }, state: 'results' });
    expect(page).not.toHaveProperty('products.next');
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
    }).pipe(withStandInDatabaseClock),
);

it.effect('prices only approved matches in inventory order before renewing the entire Retail publication', () =>
  Effect.gen(function* checkPricing() {
    const attempt = yield* fixture();
    const query = { hiddenProduct: 'excluded', pageSize: 24, sort: 'TITLE_DESC' } as const;
    const ordinary = yield* attempt(query).result;
    expect(ordinary).not.toHaveProperty('retailPricing');
    expect(ordinary).toMatchObject({ products: { hits: [{ title: 'Table 1' }, { title: 'Table 0' }] } });
    const priced = attempt({ ...query, pricing: products.slice(0, 2) });
    expect(yield* priced.result).toStrictEqual({
      ...ordinary,
      retailPricing: {
        catalog: priced.catalog,
        context: priced.context,
        // Named for every priced page, not only for a price order or range: they are what each Product shows.
        priceCohorts: (priced.catalog?.selections.products ?? []).map(({ productRef }) => ({
          productRef,
          selections: [],
        })),
        publication: expect.stringMatching(/^[a-f0-9]{64}$/u),
        validUntil: priced.context.nextApplicabilityBoundary,
      },
    });
    expect(priced.events.filter((event) => event !== 'fence')).toEqual([
      'inventory',
      'disclose',
      'dictionary',
      'page',
      'catalog',
      'disclose',
      'inventory',
    ]);
    const narrowed = attempt({ approved: indexedResourceIds.slice(1), pricing: products.slice(1, 2) });
    expect(yield* narrowed.result).toMatchObject({ retailPricing: { catalog: narrowed.catalog } });
  }).pipe(withStandInDatabaseClock),
);

it.effect('releases a page Catalog states is too many to price without prices, saying so', () =>
  Effect.gen(function* checkTooMany() {
    const attempt = yield* fixture();
    const query = { hiddenProduct: 'excluded', pageSize: 24, sort: 'TITLE_DESC' } as const;
    const ordinary = yield* attempt(query).result;
    const declined = attempt({ ...query, pricing: products.slice(0, 2), tooMany: true });
    expect(yield* declined.result).toStrictEqual({ ...ordinary, retailPricingDeclined: 'TOO_MANY_SELECTIONS' });
    expect(declined.events).toContain('catalog');
    // A statement that arrives after the page's pricing deadline, or on a clock that stepped back, is held to the same
    // freshness as prices: the page is not released.
    const before = yield* Clock.currentTimeMillis;
    for (const tooMany of ['late', 'rolled-back'] as const) {
      const stale = attempt({ ...query, pricing: products.slice(0, 2), tooMany });
      yield* expectUnavailable(stale);
      expect(stale.events).toContain('catalog');
      yield* TestClock.setTime(before);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses a price order the storefront does not offer instead of answering another order', () =>
  Effect.gen(function* checkPriceOrderOffer() {
    const attempt = yield* fixture();
    // The shipped defaults offer no price order; a priced Retail question is refused, never silently relevance-ordered.
    for (const sort of ['PRICE_ASC', 'PRICE_DESC'] as const) {
      const question = { hiddenProduct: 'excluded', pageSize: 24, sort } as const;
      for (const read of [attempt(question), attempt({ ...question, pricing: products.slice(0, 2) })]) {
        const failure = yield* Effect.flip(read.result);
        expect(Schema.is(QueryInvalid)(failure)).toBe(true);
        expect(read.events).not.toContain('catalog');
      }
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('keeps the Retail publication across fresh attempts but binds it to the customer and full approval', () =>
  Effect.gen(function* checkPublication() {
    const attempt = yield* fixture();
    const read = Effect.fnUntraced(function* read(change: Scenario) {
      const evaluatedAt = yield* DateTime.now;
      const page = yield* attempt({
        approved: indexedResourceIds.slice(1),
        evaluatedAt,
        handoff: 'current',
        pageSize: 24,
        pricing: products.slice(1, 2),
        ...change,
      }).result;
      if (
        page.state !== 'results' ||
        !('retailPricing' in page) ||
        !Schema.is(RetailListingPricingSchema)(page.retailPricing)
      ) {
        throw new Error('Expected a priced Retail page');
      }
      expect(page.retailPricing.publication).toMatch(/^[a-f0-9]{64}$/u);
      return { products: page.products, ...page.retailPricing };
    });
    const first = yield* read({});
    yield* TestClock.adjust(1000);
    const fresh = yield* read({});
    expect(fresh.context.evaluatedAt).not.toEqual(first.context.evaluatedAt);
    expect(fresh.context.nextApplicabilityBoundary).not.toEqual(first.context.nextApplicabilityBoundary);
    expect(fresh.catalog.pricing.handoffs[0]?.evidence.assessedAt).toBe(DateTime.formatIso(fresh.context.evaluatedAt));
    expect(fresh.catalog.selections).toStrictEqual(first.catalog.selections);
    expect(fresh.products).toStrictEqual(first.products);
    expect(fresh.publication).toBe(first.publication);
    for (const change of [
      { identity: 'other-principal' },
      { identity: 'other-profile' },
      { identity: 'new-binding' },
      { identity: 'new-evidence' },
      // Drop only the nonmatching Lamp.
      { approved: indexedResourceIds.slice(1, 2) },
    ] as const) {
      const changed = yield* read(change);
      expect(changed.products).toStrictEqual(fresh.products);
      expect(changed.catalog).toStrictEqual(fresh.catalog);
      expect(changed.publication).not.toBe(fresh.publication);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('skips Catalog for empty, partial and continuation pages', () =>
  Effect.gen(function* checkSkipped() {
    const attempt = yield* fixture();
    const first = attempt({ pricing: [] });
    const page = yield* first.result;
    expect(page).not.toHaveProperty('retailPricing');
    expect(first.events).not.toContain('catalog');
    if (page.state !== 'results' || page.products.next === undefined) {
      throw new Error('Expected a cursor');
    }
    for (const query of [{ cursor: page.products.next }, { approved: indexedResourceIds.slice(2) }]) {
      const skipped = attempt({ ...query, pricing: [] });
      expect(yield* skipped.result).toStrictEqual(yield* attempt(query).result);
      expect(skipped.events).not.toContain('catalog');
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('discards Catalog results on expiry, revocation or publication change during release', () =>
  Effect.gen(function* checkPricingRelease() {
    const attempt = yield* fixture();
    for (const change of [{ disclosure: 'revoked' }, { inventory: 'changed' }, { disclosure: 'expires' }] as const) {
      const read = attempt({ ...change, pageSize: 24, pricing: products.slice(0, 2) });
      yield* expectUnavailable(read);
      expect(read.events.filter((event) => ['page', 'catalog', 'disclose'].includes(event))).toEqual([
        'disclose',
        'page',
        'catalog',
        'disclose',
      ]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('serves no late Catalog price change after the customer scope is revoked', () =>
  Effect.gen(function* latePriceChange() {
    const attempt = yield* fixture();
    const query = { hiddenProduct: 'excluded', pageSize: 24, sort: 'TITLE_DESC' } as const;
    const priced = yield* attempt({ ...query, pricing: products.slice(0, 2) }).result;
    if (priced.state !== 'results' || !('retailPricing' in priced)) {
      throw new Error('Expected a priced Retail listing');
    }
    // The shopper's scope is revoked, and Catalog then answers a later price assessment for the same priced Products.
    yield* TestClock.adjust(1000);
    const later = DateTime.add(assessedAt, { seconds: 1 });
    const refused = attempt({
      ...query,
      catalogAssessedAt: later,
      disclosure: 'refused',
      pricing: products.slice(0, 2),
    });
    yield* expectUnavailable(refused);
    expect(refused.events.filter((event) => event !== 'fence')).toEqual(['inventory', 'disclose']);
    const changed = attempt({
      ...query,
      catalogAssessedAt: later,
      disclosure: 'revoked',
      pricing: products.slice(0, 2),
    });
    yield* expectUnavailable(changed);
    expect(changed.events.filter((event) => ['disclose', 'page', 'catalog'].includes(event))).toEqual([
      'disclose',
      'page',
      'catalog',
      'disclose',
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects a missing or moved serving entry only observed at the final fence', () =>
  Effect.gen(function* finalFence() {
    const attempt = yield* fixture();
    for (const finalEntry of ['missing', 'lane', 'seal', 'digest', 'configuration', 'successor'] as const) {
      const read = attempt({ finalEntry, pageSize: 24, pricing: products.slice(0, 2) });
      yield* expectUnavailable(read);
      expect(read.events.filter((event) => ['fence', 'catalog'].includes(event))).toEqual([
        'fence',
        'catalog',
        'fence',
      ]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects duplicate exhaustive hits before dispatching Catalog pricing', () =>
  Effect.gen(function* duplicateHits() {
    const attempt = yield* fixture();
    const read = attempt({ duplicateHit: true, pageSize: 24, pricing: [] });
    yield* expectUnavailable(read);
    expect(read.events).toContain('page');
    expect(read.events).not.toContain('catalog');
  }).pipe(withStandInDatabaseClock),
);

it.effect('requires a one-unit assessment within the Catalog call even while its lease remains valid', () =>
  Effect.gen(function* assessmentWindow() {
    const attempt = yield* fixture();
    yield* TestClock.adjust(1);
    const dispatch = yield* DateTime.now;
    const query = {
      approved: indexedResourceIds.slice(1),
      handoff: 'current',
      pageSize: 24,
      pricing: products.slice(1, 2),
    } as const;
    const current = attempt({ ...query, catalogAssessedAt: dispatch });
    expect(yield* current.result).toMatchObject({ retailPricing: { catalog: current.catalog, validUntil: deadline } });
    for (const milliseconds of [-1, 1]) {
      const outside = attempt({ ...query, catalogAssessedAt: DateTime.add(dispatch, { milliseconds }) });
      yield* expectUnavailable(outside);
      expect(outside.events).toContain('catalog');
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('caps pricing at the exclusive one-unit handoff deadline and rejects renewal at that instant', () =>
  Effect.gen(function* pricingLease() {
    const attempt = yield* fixture();
    const query = { approved: indexedResourceIds.slice(1), pageSize: 24, pricing: products.slice(1, 2) };
    const warnings: unknown[] = [];
    const loggers = new Set([Logger.make((entry) => warnings.push(Logger.formatStructured.log(entry).message))]);
    const current = attempt({ ...query, handoff: 'last-valid' });
    const page = yield* current.result.pipe(Effect.provideService(Logger.CurrentLoggers, loggers));
    expect(page).toMatchObject({ retailPricing: { catalog: current.catalog, validUntil: deadline } });
    expect(Schema.is(StorefrontProductSearchResponseSchema)(page)).toBe(true);
    expect(warnings).toEqual([]);
    yield* TestClock.setTime(DateTime.toEpochMillis(assessedAt));
    const expired = attempt({ ...query, handoff: 'expires' });
    yield* expectUnavailable(expired).pipe(Effect.provideService(Logger.CurrentLoggers, loggers));
    expect(warnings).toEqual([`storefront-read-failure ${scope.correlationId} RetailPricingNotCurrent`]);
    expect(expired.events.filter((event) => ['disclose', 'catalog'].includes(event))).toEqual([
      'disclose',
      'catalog',
      'disclose',
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('requires renewed Retail disclosure after Registry confirmation to cover the emitted pricing deadline', () =>
  Effect.gen(function* registryPricingLease() {
    const attempt = yield* fixture();
    const query = {
      approved: indexedResourceIds.slice(1),
      handoff: 'current',
      pageSize: 24,
      pricing: products.slice(1, 2),
    } as const;
    const adequate = attempt({ ...query, postRegistryBoundary: deadline });
    expect(yield* adequate.result).toMatchObject({
      retailPricing: { catalog: adequate.catalog, validUntil: deadline },
    });
    const shorter = attempt({ ...query, postRegistryBoundary: DateTime.subtract(deadline, { milliseconds: 1 }) });
    yield* expectUnavailable(shorter);
    for (const { events } of [adequate, shorter]) {
      expect(events.filter((event) => ['disclose', 'confirmed', 'catalog'].includes(event))).toEqual([
        'disclose',
        'catalog',
        'disclose',
        'confirmed',
        'disclose',
      ]);
    }
  }).pipe(withStandInDatabaseClock),
);
it.effect(
  'G7 #1703: a T1 index copy restored after the price context changed answers with the current Catalog pricing, never the old one',
  () =>
    Effect.gen(function* restoredPriceContext() {
      const attempt = yield* fixture();
      const query = {
        approved: indexedResourceIds.slice(1),
        hiddenProduct: 'excluded',
        pageSize: 24,
        sort: 'TITLE_DESC',
      } as const;
      const priced = { ...query, handoff: 'current', pricing: products.slice(1, 2) } as const;
      // T1: the index copy and the Catalog pricing of the first customer context.
      const t1 = attempt(priced);
      const pricedPage = (page: Effect.Success<typeof t1.result>) => {
        if (
          page.state !== 'results' ||
          !('retailPricing' in page) ||
          !Schema.is(RetailListingPricingSchema)(page.retailPricing)
        ) {
          throw new Error('Expected a priced Retail page');
        }
        return { pricing: page.retailPricing, products: page.products };
      };
      const first = pricedPage(yield* t1.result);
      const firstPricing = first.pricing;
      expect(first.products.hits.map(({ title }) => title)).toEqual(['Table 1']);
      expect(firstPricing.catalog).toStrictEqual(t1.catalog);
      expect(firstPricing.context).toMatchObject({ principalId: id(23), retailProfileId: id(21) });
      expect(firstPricing.catalog.pricing.handoffs[0]?.evidence.assessedAt).toBe(DateTime.formatIso(assessedAt));

      // T2: the served index moves on, the price context changes to another profile, and Catalog prices it later.
      const t2Generation = yield* attempt.publishT2();
      yield* TestClock.adjust(1000);
      const secondAt = yield* DateTime.now;
      const t2 = attempt({
        ...priced,
        catalogAssessedAt: secondAt,
        evaluatedAt: secondAt,
        identity: 'other-profile',
      });
      const second = pricedPage(yield* t2.result);
      const secondPricing = second.pricing;
      expect(second.products.hits.map(({ title }) => title)).toEqual(['Table 1 (T2)']);
      expect(secondPricing.catalog).toStrictEqual(t2.catalog);
      expect(secondPricing.catalog).not.toStrictEqual(firstPricing.catalog);
      expect(secondPricing.publication).not.toBe(firstPricing.publication);
      expect(secondPricing.context).toMatchObject({ principalId: id(23), retailProfileId: id(20) });
      expect(secondPricing.context.subject).toMatchObject({ profileId: id(20) });

      // T3: the T1 index copy is restored (its old documents and old seal), while the price context has changed again.
      const t3Generation = yield* attempt.restoreT1();
      expect(t3Generation.generation.activeGenerationKey).not.toBe(t2Generation.generation.activeGenerationKey);
      yield* TestClock.adjust(1000);
      const thirdAt = yield* DateTime.now;
      const t3 = attempt({
        ...priced,
        catalogAssessedAt: thirdAt,
        evaluatedAt: thirdAt,
        identity: 'new-binding',
      });
      const third = pricedPage(yield* t3.result);
      const thirdPricing = third.pricing;
      // The restored copy brings the T1 Product documents back, but neither the T1 nor the T2 price context.
      expect(third.products.hits.map(({ title }) => title)).toEqual(['Table 1']);
      expect(thirdPricing.catalog).toStrictEqual(t3.catalog);
      expect(thirdPricing.catalog).not.toStrictEqual(firstPricing.catalog);
      expect(thirdPricing.catalog).not.toStrictEqual(secondPricing.catalog);
      expect(thirdPricing.publication).not.toBe(firstPricing.publication);
      expect(thirdPricing.publication).not.toBe(secondPricing.publication);
      expect(thirdPricing.context).toMatchObject({ principalId: id(23) });
      expect(thirdPricing.context.subject).toMatchObject({ bindingId: id(25) });
      expect(t3.events).toContain('catalog');
      expect(t3.events.filter((event) => event === 'catalog')).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
);

it.effect('refuses listing terms without scope facts and names ScopeFactsMissing on the Guest timing record', () =>
  Effect.gen(function* missingScopeFacts() {
    const unsupportedLanguage = 'de';
    const deScope = yield* Schema.decodeUnknownEffect(ConfigurationScopeSchema)({
      languageTag: unsupportedLanguage,
      storefrontAppId,
      tenantId,
    });
    const policy = yield* resolveEffectivePolicy({
      businessDefaults: discoveryDefaultsV1,
      revisionId: 'options',
      scope: deScope,
      section: { layers: [], schemaVersion: 1 },
    });
    const merchandising = yield* validateMerchandising({ rules: [], tenantId });
    const assembled = {
      ...policy,
      capabilitiesRevision: 'test',
      generation: 0,
      lexicon: [],
      merchandising,
    };
    const configuration: EffectiveSearchConfiguration = {
      ...assembled,
      basis: coreSearchStableJson(assembled),
      lexiconRevision: coreSearchStableDigest(assembled.lexicon),
    };
    const now = DateTime.makeUnsafe(1_800_000_000_000);
    const discovery: DiscoveryContext = {
      configurationGeneration: 0,
      guest: { ...slice, channel: 'B2C', languageTag: unsupportedLanguage },
      lane: {
        analyzerIdentity: 'none',
        attributeRoleBindings: {},
        catalogBasis,
        classificationBasis: formatDiscoveryClassificationBasis(classification),
        coreActiveRevision: '0',
        coreInvalidationRevision: '0',
        coverageDigest: null,
        coverageSetId: null,
        laneId,
        policyEpoch: '1',
        profileFingerprint: 'missing-scope-facts',
        reclaimFailedAttempts: 0,
        reclaimFailure: null,
        reclaimRetryAt: null,
        reclamation: null,
        releaseDeadline: null,
        sealRevision: 1n,
        sliceBasisKey: null,
        sliceId: id(16),
        state: 'SERVING',
        successor: null,
        tenantId,
        validFrom: now,
        validUntil: DateTime.add(now, { minutes: 1 }),
      },
    };
    const observed = yield* observeGuestRefusal(
      storefrontListingQueryOptions(listing)
        .resolveTerms(discovery, configuration)
        .pipe(Effect.provideContext(yield* Layer.build(CommerceSearchCapabilitiesLive))),
    );
    expect(observed.refusal).toBe('ScopeFactsMissing');
    expect(Schema.is(QueryUnavailable)(observed.failure)).toBe(true);
    expect(observed.failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
  }),
);

it.effect('names the page stock roster from Catalog only when stock is asked (#1767)', () =>
  Effect.gen(function* checkStock() {
    const attempt = yield* fixture();
    const named = attempt({ stock: 'named' });
    const page = yield* named.result;
    expect(page.state).toBe('results');
    if (page.state !== 'results') {
      return;
    }
    const productRefs = page.products.hits.map(({ identity }) => identity.productRef);
    expect(named.stockAsked).toEqual([{ expectedBasis: catalogBasis, productRefs }]);
    expect(page.products.stock).toEqual({
      products: productRefs.map((productRef) => ({ productRef, variants: [] })),
      state: 'named',
    });
    for (const kind of ['too_many', 'unavailable'] as const) {
      expect(yield* attempt({ stock: kind }).result).toMatchObject({ products: { stock: { state: kind } } });
    }
    const plain = attempt();
    const unasked = yield* plain.result;
    expect(plain.stockAsked).toEqual([]);
    expect(unasked).not.toHaveProperty('products.stock');
  }).pipe(withStandInDatabaseClock),
);

it.effect('limits price orders to one page of visible matches, not indexed matches (#1696)', () =>
  Effect.gen(function* pricedBoundary() {
    const population = Array.from({ length: 26 }, (_, index) => product(wire.id(100 + index)));
    // Table matches all but the Lamp at index 2. Disclosure hides the last Table for one customer.
    const visible = population.slice(0, -1);
    const pricing = visible.filter((_, index) => index !== 2);
    const allowedSorts = ['RELEVANCE', 'PRICE_ASC', 'PRICE_DESC'] as const;
    const attempt = yield* fixture(undefined, { allowedSorts }, population);
    for (const sort of allowedSorts) {
      const query = { pageSize: 24, pricing, sort };
      const complete = attempt({ ...query, approved: visible.map(({ resourceId }) => resourceId) });
      expect(yield* complete.result).toMatchObject({
        appliedSort: sort,
        products: { total: { value: 24 } },
        sorts: allowedSorts,
      });
      expect(complete.events.filter((event) => event === 'catalog')).toHaveLength(1);
      const over = attempt(query);
      expect(yield* over.result).toMatchObject({ products: { total: { value: 25 } }, sorts: ['RELEVANCE'] });
      expect(over.events).not.toContain('catalog');
    }
    const ordinary = attempt({ pageSize: 24, sort: 'RELEVANCE' });
    expect(yield* ordinary.result).toMatchObject({
      products: { next: expect.any(String), total: { value: 25 } },
      sorts: ['RELEVANCE'],
    });
    expect(ordinary.events).not.toContain('catalog');
  }).pipe(withStandInDatabaseClock),
);

it.effect('offers a price order only beside released prices, and states the price policy (#1687 E5-F16, #1767)', () =>
  Effect.gen(function* checkOffer() {
    const options = {
      allowedSorts: ['RELEVANCE', 'PRICE_ASC', 'TITLE_ASC', 'PRICE_DESC'],
      priceAvailabilityPolicy: 'PRODUCT_LEVEL',
    } as const;
    const attempt = yield* fixture(undefined, options);
    const query = { hiddenProduct: 'excluded', pageSize: 24 } as const;
    // A signed-in question that asks no price cannot be ordered by one, so it is not offered one.
    expect(yield* attempt(query).result).toMatchObject({
      metricScope: 'PRODUCT_LEVEL',
      sorts: ['RELEVANCE', 'TITLE_ASC'],
    });
    expect(yield* attempt({ ...query, pricing: products.slice(0, 2) }).result).toMatchObject({
      metricScope: 'PRODUCT_LEVEL',
      sorts: options.allowedSorts,
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('names the stock of a priced page from its priced roster, asking Catalog once (#1767)', () =>
  Effect.gen(function* checkPricedStock() {
    const attempt = yield* fixture();
    const priced = attempt({ hiddenProduct: 'excluded', pageSize: 24, pricing: products.slice(0, 2), stock: 'named' });
    const page = yield* priced.result;
    // The Variants whose stock each Product shows are those of its price domain: no second roster is read.
    expect(priced.stockAsked).toEqual([]);
    expect(priced.events.filter((event) => event === 'catalog')).toHaveLength(1);
    const roster = priced.catalog?.selections.products ?? [];
    expect(page).toMatchObject({
      products: { stock: { products: roster.map(({ productRef }) => ({ productRef, variants: [] })), state: 'named' } },
      retailPricing: { catalog: priced.catalog },
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('names facet hypotheses only of Products this customer may see, each read under its access (#1599 B5)', () =>
  Effect.gen(function* checkHypothesisAccess() {
    const attempt = yield* fixture();
    // The first table is indexed in the same Category but not approved for this customer.
    const narrowed = attempt({
      approved: indexedResourceIds.slice(1),
      filters: {},
      hiddenProduct: 'excluded',
      metricFacets: true,
      pageSize: 24,
    });
    const page = yield* narrowed.result;
    expect(page).toMatchObject({
      metricFacets: [
        {
          key: { kind: 'category' },
          state: 'evaluated',
          values: [{ products: [{ productRef: products[1] }], value: category }],
        },
      ],
      products: { total: { value: 1 } },
    });
    expect(JSON.stringify(page)).not.toContain(`"resourceId":"${products[0]?.resourceId ?? ''}"`);
    // The fixture checks every page read against this customer's constraint: the hypothesis was one of them.
    expect(narrowed.events.filter((event) => event === 'page')).toHaveLength(2);
  }).pipe(withStandInDatabaseClock),
);

const pricedPage = {
  filters: {},
  hiddenProduct: 'excluded',
  pageSize: 24,
  pricing: products.slice(0, 2),
} as const;
const hypothesesBesidePrices = { ...pricedPage, metricFacets: true } as const;

it.effect('reads the facet hypotheses beside the Catalog call and discloses only after both', () =>
  Effect.gen(function* overlapHypotheses() {
    const attempt = yield* fixture();
    const plain = yield* attempt(hypothesesBesidePrices).result;
    expect(plain).toMatchObject({ metricFacets: [{ state: 'evaluated' }], retailPricing: {} });
    // Each waits for the other to start: this answers only when the two are in flight together.
    const overlapped = attempt({ ...hypothesesBesidePrices, hypothesis: 'meets-catalog' });
    expect(yield* overlapped.result).toStrictEqual(plain);
    const order = overlapped.events.filter((event) => ['catalog', 'disclose', 'page'].includes(event));
    expect(order.slice(0, 2)).toEqual(['disclose', 'page']);
    expect(order.slice(2, 4).toSorted()).toEqual(['catalog', 'page']);
    // The closing disclosure stays the last question of the Read, after every fact it protects.
    expect(order.slice(4)).toEqual(['disclose']);
  }).pipe(withStandInDatabaseClock),
);

it.effect('releases nothing it read beside Catalog when the closing disclosure refuses or changes', () =>
  Effect.gen(function* refuseHypotheses() {
    const attempt = yield* fixture();
    for (const change of [
      { disclosure: 'revoked' },
      { disclosure: 'moved' },
      { renewed: indexedResourceIds.slice(0, 2) },
      { inventory: 'changed' },
    ] as const) {
      const refused = attempt({ ...hypothesesBesidePrices, ...change, hypothesis: 'meets-catalog' });
      yield* expectUnavailable(refused);
      expect(refused.events.filter((event) => event === 'page')).toHaveLength(2);
      expect(refused.events.filter((event) => event === 'disclose')).toHaveLength(2);
    }
    for (const disclosure of ['refused', 'wrong-generation'] as const) {
      const denied = attempt({ ...hypothesesBesidePrices, disclosure });
      yield* expectUnavailable(denied);
      expect(denied.events).not.toContain('page');
      expect(denied.events).not.toContain('catalog');
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('answers a Catalog refusal exactly as without hypotheses, and stops the reads still in flight', () =>
  Effect.gen(function* refusedCatalog() {
    const attempt = yield* fixture();
    const unasked = attempt({ ...pricedPage, hypothesis: 'hangs' });
    const alone = yield* Effect.exit(unasked.result);
    const refused = attempt({ ...hypothesesBesidePrices, hypothesis: 'hangs' });
    const exit = yield* Effect.exit(refused.result);
    expect(Exit.isFailure(exit)).toBe(true);
    // The same causes and the same typed refusal, with no trace of the interrupted reads.
    expect(JSON.stringify(exit)).toBe(JSON.stringify(alone));
    expect(Exit.hasInterrupts(exit)).toBe(false);
    expect(unasked.events).not.toContain('interrupted');
    expect(refused.events.slice(-1)).toEqual(['interrupted']);
    // Refused before the closing disclosure, as a priced page always was.
    expect(refused.events.filter((event) => event === 'disclose')).toHaveLength(1);
  }).pipe(withStandInDatabaseClock),
);

it.effect('names no hypothesis read of another publication, and keeps the verified page', () =>
  Effect.gen(function* movedHypothesis() {
    const attempt = yield* fixture();
    const plain = yield* attempt(pricedPage).result;
    expect(yield* attempt({ ...hypothesesBesidePrices, hypothesis: 'moved' }).result).toStrictEqual(plain);
  }).pipe(withStandInDatabaseClock),
);

/** Each evaluated value's Products and their selections, in identity order: what a count reads, whatever the order. */
const hypothesisProducts = (metricFacets: readonly StorefrontMetricFacet[] = []) =>
  metricFacets
    .flatMap((group) => (group.state === 'evaluated' ? group.values : []))
    .map(({ products: named = [] }) =>
      named.toSorted((left, right) => left.productRef.resourceId.localeCompare(right.productRef.resourceId)),
    );

it.effect('a Pin and Boost reorder a priced page but change no facet hypothesis (#1763, I4 × I5 × I7)', () =>
  Effect.gen(function* promotedHypotheses() {
    const query = {
      filters: {},
      hiddenProduct: 'excluded',
      metricFacets: true,
      pageSize: 24,
      pricing: products.slice(0, 2),
      sort: 'RELEVANCE',
    } as const;
    const first = product(wire.id(1));
    const second = product(wire.productRef.resourceId);
    const plain = yield* (yield* fixture())(query).result;
    const promoted = yield* (yield* fixture(second))(query).result;
    expect(plain).toMatchObject(hitsOf(first, second));
    expect(promoted).toMatchObject(hitsOf(second, first));
    // Membership and every hypothetical cohort are the same: merchandising only orders them.
    expect(plain).toMatchObject({
      metricFacets: [
        { key: { kind: 'category' }, state: 'evaluated', values: [{ products: [{}, {}], value: category }] },
      ],
    });
    const decodeHypotheses = Schema.decodeUnknownEffect(
      Schema.Struct({ metricFacets: Schema.Array(StorefrontMetricFacetSchema) }),
      { onExcessProperty: 'ignore' },
    );
    expect(hypothesisProducts((yield* decodeHypotheses(promoted)).metricFacets)).toStrictEqual(
      hypothesisProducts((yield* decodeHypotheses(plain)).metricFacets),
    );
    expect(promoted).toMatchObject({ metricScope: 'MATCHING_SELECTIONS', products: { total: { value: 2 } } });
  }).pipe(withStandInDatabaseClock),
);

it.effect('keeps stock in hit order when a price-sorted page differs from Catalog inventory order', () =>
  Effect.gen(function* pricedStockOrder() {
    const population = Array.from({ length: 7 }, (_, index) => product(wire.id(100 + index)));
    const visible = population.slice(0, -1);
    const pricing = visible.filter((_, index) => index !== 2);
    const promoted = product(wire.id(105));
    const allowedSorts = ['RELEVANCE', 'PRICE_ASC', 'PRICE_DESC'] as const;
    const attempt = yield* fixture(promoted, { allowedSorts }, population);
    for (const sort of ['PRICE_ASC', 'PRICE_DESC'] as const) {
      const page = yield* attempt({
        approved: visible.map(({ resourceId }) => resourceId),
        filters: {},
        metricFacets: true,
        pageSize: 24,
        pricing,
        sort,
        stock: 'named',
      }).result;
      expect(page).toMatchObject({
        appliedSort: sort,
        products: { hits: [{ identity: { productRef: promoted } }, {}, {}, {}, {}], stock: { state: 'named' } },
        retailPricing: { priceCohorts: pricing.map((productRef) => ({ productRef })) },
      });
      yield* answerStorefrontQuery(Effect.succeed(page), StorefrontProductSearchResponseSchema);
    }
  }).pipe(withStandInDatabaseClock),
);
