import { CatalogSearchGrantedTextSchema } from '@app/catalog-selection-contracts/catalog-search-member';
import { formatDiscoveryClassificationBasis } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildResponseSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  CoreSearchProjectionStore,
  CoreSearchQueryRuntime,
  CoreSearchResourceRefSchema,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
  ReadPermissionDenied,
} from '@app/core-runtime';
import type {
  CoreSearchProjectionRegistration,
  CoreSearchProjectionStoreService,
  CoreSearchStructuredStoreService,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  RetrievalGroupSchema,
  RetrievalHardPredicateSchema,
  RetrievalMergedHitSchema,
  RetrievalSourceBasisSchema,
} from '@app/core-runtime/search/retrieval/contracts';
import {
  CoreSearchStructuredScopeIdSchema,
  CoreSearchStructuredStore,
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredCursorAfter,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredGroupPageRequestInput,
  CoreSearchStructuredHit,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ExecutionStandInScript } from '@app/core-runtime/testing/sdk';
import { Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Logger, Option, Redacted, Ref, Schema } from 'effect';
import type { Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { commerceSearchCapabilitiesLayer, commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import type { CommerceSearchCapabilityStates } from '../../shared/configuration/capabilities.ts';
import {
  CommerceSearchCategoryHitSchema,
  CommerceSearchContentHitSchema,
} from '@app/commerce-search-contracts/domain/identity';
import type { SearchOptionsPatch } from '../../shared/configuration/policy.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { SUGGESTION_LIMIT_MAXIMA } from '../../src/configuration/policy/effective.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { facetKeyOf } from '../../src/facets/model.ts';
import {
  SearchCostRecorder,
  recordSearchCost,
} from '../../../../packages/core-runtime/tests/support/search-cost-recorder.ts';
import { searchConsumerCredentialLayer } from '../../src/integrations/storefront-addresses/search-consumer-credential.ts';
import {
  StorefrontAddressesLookupService,
  StorefrontAddressesLookupServiceLive,
} from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import { registryNetwork } from '../support/fake-network.ts';
import { contentGroupUnit, publishedContentHit } from '../support/content-group-unit.ts';
import type { PublishedPage } from '../support/content-group-unit.ts';
import {
  categoryIndexHit,
  CONTENT_UNIT_ID,
  contentIndexHit,
  groupPointersOf,
  ownerGroupChecks,
  TEST_STOREFRONT_REGISTRATION,
  withCategoryPages,
  withGroupPages,
} from '../support/group-page-fakes.ts';
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { LINK_DEADLINES, withRelayedStorefrontLinks } from '../../src/query/storefront-links.ts';
import { buildDiscoveryDocument } from '../../src/projection/document/build.ts';
import { withPreviousClassificationLayout } from '../support/classification-layouts.ts';
import { discoveryMemberKey, discoveryTextFactSource } from '../../src/projection/document/evidence.ts';
import { discoveryProjectionUnit, discoveryProjectionWorker } from '../../src/projection/run/registration.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import type { EffectiveSearchConfiguration, QueryConfigurationReads } from '../../src/query/configuration.ts';
import { CursorKeyring, makeCursorKeyring } from '../../src/query/cursor-keyring.ts';
import { openDiscoveryCursor, sealDiscoveryCursor } from '../../src/query/cursor.ts';
import { StorefrontFastPathMemo, StorefrontFastPathMemoLive } from '../../src/query/fast-path.ts';
import { runFullSearch } from '../../src/query/full-search.ts';
import { unavailableCoreQuery } from '../../src/query/order.ts';
import { withGuestTiming } from '../../src/query/guest-timing.ts';
import { LIVE_REFILL_READS } from '../../src/query/group-readers.ts';
import type { GroupHitChecks, GroupHitQuestion } from '../../src/query/group-readers.ts';
import {
  assembleProducts,
  productQueryInput,
  publicReasons,
  readListingClassification,
  readListingClassificationRoot,
  commerceCompleteListingPlannerLayer,
  runCompleteListingPage,
  runProductListing,
} from '../../src/query/listing.ts';
import {
  CompleteListingPlanner,
  readVerifiedDiscoveryPage,
  runDiscoveryQuery,
} from '../../src/query/discovery-pipeline.ts';
import { discoveryRefKey } from '../../src/query/j-consumer/evidence.ts';
import { traverseCommerceClassification } from '../../src/query/j-consumer/relations.ts';
import { decodeListing } from '../../src/query/request.ts';
import { DiscoveryResponseSchema, QueryUnavailable } from '../../src/query/outcome.ts';
import type { DiscoveryGroupPointers, SliceDirectory, StorefrontFenceReads } from '../../src/query/slice-directory.ts';
import { runSuggestions } from '../../src/query/suggestions.ts';
import type { CatalogStockRosterRead } from '../../src/services/stock-roster.ts';
import { detectCodes } from '../../src/query/codes.ts';
import { observeGuestRefusal } from '../support/guest-refusal.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (digit: string) =>
  digit.length > 1
    ? `eeeeeeee-eeee-4eee-8eee-${digit.padStart(12, '0')}`
    : `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const tenantId = id('a');
const legalEntityId = id('b');
const principalId = id('c');
const laneId = id('d');
const storefrontAppId = 'shop-test';
/** The registration the Shell verified the test storefront's client for: its Content unit holds its pages. */
const storefrontApplicationId = TEST_STOREFRONT_REGISTRATION;
const languageTag = 'en';
const categoryKind = 'category';
const encodeFacet = facetKeyOf({ kind: categoryKind });
const admitScope = (trustedStorefrontId: string, registration?: string) =>
  trustVerifiedGatewayPrincipalContext(
    {
      authBindingId: id('e'),
      authContextRef: 'unit:shop',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key',
      correlationId: id('f'),
      legalEntityId,
      principalId,
      tenantId,
      trustedStorefrontId,
      ...(registration === undefined ? undefined : { trustedStorefrontResourceId: registration }),
    },
    'a'.repeat(64),
    undefined,
    { appId: 'commerce-storefront-api', buildMarker: 'pipeline-test', principalId },
  );
const scope = admitScope(storefrontAppId, storefrontApplicationId);
const tuple = {
  channel: 'B2C',
  languageTag,
  marketId: 'online',
  sellingLegalEntityId: legalEntityId,
  storefrontAppId,
  tenantId,
} as const;
const parse = { onExcessProperty: 'error' } as const;
const basisKey = `v1:${'a'.repeat(64)}`;
const catalogBasis = Schema.decodeUnknownSync(
  CatalogSearchBasisSchema,
  parse,
)({
  incarnation: laneId,
  inventoryEpoch: '1',
  locale: languageTag,
  schemaVersion: '1',
  sourceEpoch: '2',
  tenantId,
});
const lexicalScope = Schema.decodeUnknownSync(
  LexicalScopeSchema,
  parse,
)({
  actualLanguage: languageTag,
  consumer: 'commerce-search',
  storefrontId: storefrontAppId,
  tenantId,
});
const calls = discoveryQueryCalls('commerce.search.api.storefront-product-search');
const query = { languageTag, query: 'table' };
const brandOnlyQuery = { ...query, query: 'woodcraft' };
const emptySection = { layers: [], schemaVersion: 1 } as const;
const disabledOptions = {
  autocompleteLimits: { categories: 0, content: 0 },
  fullSearch: { categories: false, content: false },
} as const;

const catalogRef = <Kind extends string>(kind: Kind, digit: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: id(digit),
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const redVariant = catalogRef('variant', '6');
const redTarget = { kind: 'VARIANT', variantRef: redVariant };
const publicRedTarget = { kind: 'variant', variantRef: redVariant };
const definitionRef = catalogRef('attribute-definition', '8');
const attributeA = catalogRef('attribute-definition', 'a');
const attributeB = catalogRef('attribute-definition', 'b');
const attributeKey = (ref: typeof attributeA) => ({ definitionRef: ref, kind: 'ATTRIBUTE' }) as const;
const redQuery = { ...query, query: 'red' };
const blue = { kind: 'text', text: 'blue' } as const;
const blueFilter = { key: { definitionRef, kind: 'axis' }, kind: 'terms', values: [blue] } as const;

const packageOptionRef = catalogRef('package-definition', '5');
const packageLevelRef = catalogRef('package-definition', '6');
const packageOption = { contentRevision: 5, definitionRef: packageOptionRef, roleRevision: 2 };
const packageLevel = { contentRevision: 3, definitionRef: packageLevelRef };
const packageSku = 'PACK-12';
const packageGtin = '4006381333931';

const CodeScenarioSchema = Schema.Literals([
  'ambiguous',
  'hidden-target',
  'long-sku',
  'lookup',
  'sibling-text',
  'brand-and-sibling',
]);
type CodeScenario = typeof CodeScenarioSchema.Type;
/** 129 code points in one token: one more than Core prepares lexically, well inside the Catalog SKU domain. */
const longSku = `SKU-${'7'.repeat(125)}`;
/** The codes of a fixture Variant: every code kind on the first, a SKU equal to its package GTIN on the second when ambiguous. */
const memberCodes = (
  memberIndex: number,
  variantRef: typeof redVariant,
  uses: readonly string[],
  codeScenario: CodeScenario | undefined,
) => {
  if (memberIndex === 0) {
    const shortSku = codeScenario === 'sibling-text' || codeScenario === 'brand-and-sibling' ? 'BLUE' : 'RED-01';
    const currentSku = codeScenario === 'long-sku' ? longSku : shortSku;
    return [
      {
        _tag: 'CURRENT_SKU',
        comparisonKey: currentSku,
        displayCode: currentSku,
        sourceRevision: 1,
        target: redTarget,
        uses,
      },
      {
        _tag: 'CONFIRMED_GTIN',
        digits: packageGtin,
        sourceRevision: 3,
        target: { ...packageLevel, kind: 'PACKAGE_LEVEL' },
        uses,
      },
      {
        _tag: 'CURRENT_SKU',
        comparisonKey: packageSku,
        displayCode: packageSku,
        sourceRevision: 1,
        target: { ...packageOption, kind: 'PACKAGE_OPTION' },
        uses,
      },
      {
        _tag: 'HISTORICAL_SKU',
        comparisonKey: 'OLD-01',
        displayCode: 'OLD-01',
        sourceRevision: 1,
        target: redTarget,
        uses,
      },
    ];
  }
  // Catalog reserves a normalized SKU once per Product, but SKU and GTIN are separate namespaces: a
  // SKU spelled like the first Variant's package GTIN is a second, legal source of the same probe.
  return codeScenario === 'ambiguous' && memberIndex === 1
    ? [
        {
          _tag: 'CURRENT_SKU',
          comparisonKey: packageGtin,
          displayCode: packageGtin,
          sourceRevision: 1,
          target: { kind: 'VARIANT', variantRef },
          uses,
        },
      ]
    : [];
};

/** Occurrence decisions Core returns with a page: one per role of a slot, one for the code matches. */
const pageEvidenceRows = (hits: readonly CoreSearchStructuredHit[]) =>
  hits.reduce(
    (rows, hit) =>
      rows +
      (hit.slots ?? []).reduce((total, slot) => total + (slot.occurrences?.length ?? 0), 0) +
      (hit.codeOccurrence === undefined ? 0 : 1),
    0,
  );

/** Reports the occurrence evidence of a page to the cost recorder recording the execution, if any. */
const reportEvidenceRows = ({ hits }: { readonly hits: readonly CoreSearchStructuredHit[] }) =>
  Effect.serviceOption(SearchCostRecorder).pipe(
    Effect.flatMap((recorder) =>
      Option.isSome(recorder) ? recorder.value.evidenceRows(pageEvidenceRows(hits)) : Effect.void,
    ),
  );

const titlesOf = (hits: readonly { readonly title: string }[]) => hits.map(({ title }) => title);

const pageLimitsOf = (pages: readonly CoreSearchStructuredGroupPageRequestInput[]) =>
  pages.map(({ pageSize, unit }) => ({
    group: unit.resourceType === 'commerce.catalog.product-category' ? 'CATEGORIES' : 'CONTENT',
    limit: pageSize,
  }));

/** The slice's serving group pointers, or none for a slice that serves no group units. */
const groupUnitsFor = (pointers: DiscoveryGroupPointers, missing: boolean) => (missing ? {} : pointers);

interface CatalogState {
  catchUp: readonly string[] | undefined;
  catchUpEpoch?: string;
  categories: readonly (typeof CommerceSearchCategoryHitSchema.Type)[];
  categoryDelayMs?: number;
  categoryReads: number;
  content?: readonly (typeof CommerceSearchContentHitSchema.Type)[];
  contentReads: number;
  /** One failure mode is consumed by each keyed owner check. */
  groupCheckFailures?: ('die' | 'fail' | 'interrupt')[];
  oldestImpactAt?: number;
  /** What the owner confirms now, when it differs from what the index holds. */
  ownerCategories?: readonly (typeof CommerceSearchCategoryHitSchema.Type)[];
  ownerContent?: readonly (typeof CommerceSearchContentHitSchema.Type)[];
  recordGroupEvents?: boolean;
  withdrawDuringGroupRead?: boolean;
  withdrawProductDuringVerification?: string;
}

const articleHit = (title: string, index: number) =>
  Schema.decodeUnknownSync(CommerceSearchContentHitSchema)({
    identity: {
      contentRef: {
        moduleId: 'commerce.content',
        resourceId: id(String(index + 1)),
        resourceType: 'commerce.content.content',
        tenantId,
      },
      kind: 'content',
      language: languageTag,
      pageUse: `discovery-${index + 1}`,
      publicationRevision: '1',
      publicationScope: { kind: 'TENANT' },
      representationId: 'page',
    },
    title,
  });

const categoryHit = (digit: string) =>
  Schema.decodeUnknownSync(CommerceSearchCategoryHitSchema)({
    identity: { categoryRef: catalogRef('product-category', digit), kind: categoryKind },
    title: `Table category ${digit}`,
  });

const categoryPagesOf = (catalogState: CatalogState) => catalogState.categories.map((hit) => categoryIndexHit(hit));

/**
 * The Content of a fixture: a real Content unit beside the lane built from `pages`, read by Core and confirmed by the
 * owner for exactly those pages; without pages, the test's own Content hits and owner state.
 */
const contentUnitFor = Effect.fnUntraced(function* contentUnitFor(pages: readonly PublishedPage[] | undefined) {
  if (pages === undefined) {
    return {
      owned: () => Option.none<readonly (typeof CommerceSearchContentHitSchema.Type)[]>(),
      publish: () => Effect.void,
      registrations: [],
      store: (
        store: CoreSearchStructuredStoreService,
        catalogState: CatalogState,
        seen: CoreSearchStructuredGroupPageRequestInput[],
      ) =>
        withGroupPages(
          store,
          (group) =>
            group === 'CATEGORIES' ? categoryPagesOf(catalogState) : (catalogState.content ?? []).map(contentIndexHit),
          seen,
        ),
    };
  }
  const unit = yield* contentGroupUnit({
    languageTag,
    options: discoveryDefaultsV1.options,
    storefrontAppId,
    tenantId,
    unitId: CONTENT_UNIT_ID,
  });
  return {
    owned: () => Option.some(pages.map((page) => publishedContentHit(tenantId, languageTag, page))),
    publish: (projection: CoreSearchProjectionStoreService) => unit.publish(projection, pages),
    registrations: [unit.registration],
    store: (store: CoreSearchStructuredStoreService, catalogState: CatalogState) =>
      withCategoryPages(store, () => categoryPagesOf(catalogState)),
  };
});

const fixture = Effect.fnUntraced(function* fixture({
  ambiguousCategory = false,
  ambiguousMember,
  attributeScenario,
  catchUp,
  codeScenario,
  contentPages,
  guestDurationMs = 60_000,
  liveDecision = 'admits-all',
  matchOnly = false,
  missingGroupPointers,
  moveCoreAfterPage,
  patch,
  policyEpoch = '1',
  previousLayoutDocuments,
  productIndexes,
  releaseDeadlineMs,
  resealDuringCoverage = false,
  sealDurationMs = 60_000,
  stale = false,
  states = commerceSearchCapabilityStates,
  titleUses = ['MATCH'],
  topK,
  withVariants = false,
}: {
  readonly ambiguousCategory?: boolean;
  /** The Variant (by member index) whose axis also says `red oak`, granted MATCH only: a second reason on one Variant. */
  readonly ambiguousMember?: number;
  /** `crowded`: one displayable red Variant and eight red Variants whose identity is not displayable. */
  readonly attributeScenario?: 'product' | 'distinct' | 'competing' | 'saturated' | 'visible-pair' | 'crowded';
  /** Catalog moved past the seal by a keyed suffix touching these Products: coverage and fence both catch up. */
  readonly catchUp?: readonly string[];
  /** `lookup`: the Variant's codes are granted LOOKUP and DISPLAY but not MATCH; `hidden-target`: the Variant's identity is not displayable; `ambiguous`: a second, undisplayable Variant has a SKU spelled like the package GTIN. */
  readonly codeScenario?: CodeScenario;
  /** What Content publishes, built into a real Content unit beside the lane; absent, the test's own Content hits. */
  readonly contentPages?: readonly PublishedPage[];
  readonly guestDurationMs?: number;
  /**
   * Assortment's live decision for a page whose seal its policy moved past: every presented Product admitted, these
   * Products withheld, or a decision at another generation than the fence observed.
   */
  readonly liveDecision?: 'admits-all' | 'other-generation' | { readonly withholds: readonly string[] };
  readonly matchOnly?: boolean;
  /** Models a slice that points at no serving group units. */
  readonly missingGroupPointers?: boolean;
  /** Activate the next Core generation after this page read without resealing the serving lane. */
  readonly moveCoreAfterPage?: number;
  readonly patch?: SearchOptionsPatch;
  /** Assortment's live decision-set generation the storefront fence observes (the lane's seal names '1'). */
  readonly policyEpoch?: string;
  /** Positions of the generation's documents still stamped as the previous release projected them (`v2`). */
  readonly previousLayoutDocuments?: readonly number[];
  readonly productIndexes?: readonly number[];
  readonly releaseDeadlineMs?: number;
  readonly resealDuringCoverage?: boolean;
  readonly sealDurationMs?: number;
  readonly stale?: boolean;
  readonly states?: CommerceSearchCapabilityStates;
  /** The uses Catalog's publication gate decided for every Product title; MATCH alone is never shown. */
  readonly titleUses?: readonly ('DISPLAY' | 'MATCH')[];
  readonly topK?: number;
  readonly withVariants?: boolean;
} = {}) {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const from = DateTime.subtract(now, { seconds: 1 });
  const until = DateTime.add(now, { minutes: 1 });
  const guestBoundary = DateTime.add(now, { milliseconds: guestDurationMs });
  const guestAnswer = {
    basisKey,
    delayMs: 0,
    denied: false,
    marketId: tuple.marketId,
    suspendDuringDecision: false,
    unavailable: false,
  };
  const serving = { basisKey, marketId: tuple.marketId, sealRevision: 1n, withdrawn: false };
  const guest = () =>
    Schema.decodeUnknownSync(
      GuestStorefrontDiscoveryContextSchema,
      parse,
    )({
      ...tuple,
      evaluatedAt: DateTime.formatIso(now),
      guestEvidence: {
        evidenceRef: {
          moduleId: guestDiscoveryOwner,
          resourceId: guestAnswer.basisKey,
          resourceType: guestDiscoveryEvidenceType,
          tenantId,
        },
        ownerModuleId: guestDiscoveryOwner,
      },
      marketId: guestAnswer.marketId,
      materialBasis: {
        basisKey: guestAnswer.basisKey,
        interval: { validUntil: DateTime.formatIso(until) },
        revisions: {
          marketAssociationId: laneId,
          marketAssociationRevision: 1,
          marketDefinitionRevisionId: laneId,
          registryOwnerRevision: '1',
        },
        storefrontApplicationId,
        tuple: { ...tuple, marketId: guestAnswer.marketId },
      },
      nextApplicabilityBoundary: DateTime.formatIso(guestBoundary),
      subject: { kind: 'GUEST', subjectRef: guestAnswer.basisKey },
    });
  const variantRefs = [redVariant, catalogRef('variant', '7')];
  const extraMembers = { crowded: 7, saturated: 49 } as const;
  const memberRefs =
    attributeScenario === 'saturated' || attributeScenario === 'crowded'
      ? [
          ...variantRefs,
          ...Array.from({ length: extraMembers[attributeScenario] }, (_, offset) => ({
            ...redVariant,
            resourceId: `ffffffff-ffff-4fff-8fff-${String(offset).padStart(12, '0')}`,
          })),
        ]
      : variantRefs;
  const hasAxis = (memberIndex: number) =>
    memberIndex === 0 ||
    (attributeScenario !== 'distinct' && (attributeScenario !== 'saturated' || memberIndex === memberRefs.length - 1));
  const attributeProduct = (index: number) => attributeScenario === 'product' && index === 0;
  const hasAttributes = (members: readonly unknown[]) => members.length > 0 || attributeScenario === 'product';
  const lexicalAttributeRefs = attributeScenario === undefined ? [] : [attributeA, attributeB];
  const fields = lexicalAttributeRefs.map(
    (ref) =>
      ({
        enabled: true,
        key: attributeKey(ref),
        typo: false,
        weightClass: 'D',
      }) as const,
  );
  const attributeRoleBindings = Object.fromEntries(
    fields.map(({ key }) => [discoveryFieldRole(key), key.definitionRef.resourceId]),
  );
  const effectivePatch = attributeScenario === undefined ? patch : { ...patch, fields };
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options: { ...discoveryDefaultsV1.options, fields: [...discoveryDefaultsV1.options.fields, ...fields] },
  });
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const {
    moduleId,
    projection: { projectionKey, writerModuleKey },
    resourceType,
  } = unit;
  const { topic, workerKey } = discoveryProjectionWorker;
  const registration: CoreSearchProjectionRegistration = {
    projectionKey,
    sources: [{ moduleId, resourceType }],
    structured: { lexicalScope: () => lexicalScope, profile: () => profile },
    validateCoverage: () => Effect.void,
    workers: [{ producerModuleKey: moduleId, topic, workerKey }],
    writerModuleKey,
  };
  const content = yield* contentUnitFor(contentPages);
  const registrations = [registration, ...content.registrations];
  const memory = yield* makeInMemoryCoreSearchStructuredSearch(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  const worker = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: laneId,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: writerModuleKey,
    deliveryId: laneId,
    domainEventId: laneId,
    legalEntityScope: 'required',
    messageId: laneId,
    producerModuleKey: moduleId,
    tenantId,
    tenantSequenceNo: 1n,
    topic,
    workerKey,
  });
  const categoryKey = { kind: categoryKind } as const;
  const brandText = (index: number) => {
    if (codeScenario === 'brand-and-sibling' && index === 0) {
      return 'blue';
    }
    return matchOnly ? brandOnlyQuery.query : query.query;
  };
  const codeUses = codeScenario === 'lookup' ? ['DISPLAY', 'LOOKUP'] : ['DISPLAY', 'MATCH', 'LOOKUP'];
  const identityUses = (memberIndex: number) =>
    (memberIndex === 0 || attributeScenario === 'visible-pair') && codeScenario !== 'hidden-target'
      ? ['DISPLAY', 'MATCH']
      : ['MATCH'];
  const facetValues = ['2', '3'].map((digit) => ({
    key: categoryKey,
    value: {
      categoryRef: {
        moduleId: 'commerce.catalog',
        resourceId: id(digit),
        resourceType: 'commerce.catalog.product-category',
        tenantId,
      },
      kind: categoryKind,
    } as const,
  }));
  const buildDocument = Effect.fnUntraced(function* buildFixtureDocument(
    { value }: (typeof facetValues)[number],
    index: number,
  ) {
    const title = `Table ${index}`;
    const productRef = { moduleId, resourceId: id(String(index + 4)), resourceType, tenantId };
    const buildId = yield* Schema.decodeUnknownEffect(GuestCoverageBuildIdSchema)(laneId);
    const family = { digest: 'c'.repeat(64), state: 'PRESENT' };
    const empty = { ...family, state: 'ESTABLISHED_EMPTY' };
    const uses = ['DISPLAY', 'MATCH'];
    const attribute = (ref: typeof attributeA, text: string, sourceLevel: 'PRODUCT' | 'VARIANT') => ({
      definitionRef: ref,
      definitionRevision: 1,
      scope: 'B2C_GUEST_DISCOVERY',
      sourceLevel,
      sourceRevision: 1,
      uses,
      value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text },
    });
    const variants =
      withVariants && index === 0
        ? memberRefs.map((variantRef, memberIndex) => ({
            axes: hasAxis(memberIndex)
              ? [
                  {
                    definitionRef,
                    definitionRevision: 1,
                    values: [
                      {
                        uses: [...uses, 'FACET'],
                        value: {
                          kind: 'TEXT',
                          language: { kind: 'NONLINGUISTIC' },
                          text: memberIndex === 0 || attributeScenario !== undefined ? 'red' : 'blue',
                        },
                      },
                      ...(ambiguousMember === memberIndex
                        ? [
                            {
                              uses: ['MATCH'],
                              value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: 'red oak' },
                            },
                          ]
                        : []),
                    ],
                  },
                ]
              : [],
            codes: memberCodes(memberIndex, variantRef, codeUses, codeScenario),
            effectiveValues:
              attributeScenario !== undefined && memberIndex !== 0 ? [attribute(attributeB, 'red', 'VARIANT')] : [],
            identityUses: identityUses(memberIndex),
            lifecycle: 'ACTIVE',
            packages:
              memberIndex === 0
                ? [
                    { ...packageOption, role: 'SELECTABLE_OPTION', uses },
                    { ...packageLevel, role: 'PACKAGE_LEVEL', uses },
                  ]
                : [],
            productRef,
            revision: 1,
            variantRef,
          }))
        : [];
    const document = yield* buildDiscoveryDocument({
      binding: {
        fingerprint: coreSearchStructuredProfileFingerprint(profile),
        lexicalScope,
        profile,
        slicePin: coreSearchStableJson(lexicalScope),
      },
      coverage: {
        buildId,
        pageOrdinal: 0,
        receipt: yield* Schema.decodeUnknownEffect(GuestCoverageBuildResponseSchema)({
          buildId,
          includedProductRefs: [productRef],
          outcome: 'STAGED',
          pageOrdinal: 0,
          step: 'PAGE',
        }),
        step: 'PAGE',
      },
      facetOptions: {
        attributes: [],
        axes: withVariants ? [{ definitionRef, enabled: true }] : [],
        brand: false,
        categories: true,
        variantAxes: withVariants,
      },
      languageTag,
      lexicalAttributeRefs,
      projectionVersion: '1',
      row: {
        _tag: 'CANDIDATE',
        brand: {
          brandRef: { moduleId, resourceId: id('9'), resourceType: 'commerce.catalog.brand', tenantId },
          kind: 'ASSIGNED',
          label: {
            locale: languageTag,
            revision: 1,
            text: brandText(index),
            uses: matchOnly ? ['MATCH'] : uses,
          },
          revision: 1,
          uses,
        },
        categories: {
          ancestors:
            matchOnly && index === 0
              ? [
                  {
                    ancestorRef: catalogRef('product-category', '8'),
                    uses: ['DISPLAY'],
                    viaDirectCategories: [value.categoryRef],
                  },
                ]
              : [],
          direct:
            ambiguousCategory && index === 0
              ? [
                  {
                    categoryRef: value.categoryRef,
                    label: { locale: languageTag, revision: 1, text: 'desk', uses },
                    uses,
                  },
                  {
                    categoryRef: catalogRef('product-category', '8'),
                    label: { locale: languageTag, revision: 1, text: 'desk', uses: ['MATCH'] },
                    uses,
                  },
                ]
              : [
                  {
                    categoryRef: value.categoryRef,
                    label: { locale: languageTag, revision: 1, text: `Category ${index}`, uses: ['FACET'] },
                    uses: matchOnly ? ['DISPLAY', 'FACET'] : ['FACET'],
                  },
                  ...(matchOnly && index === 0
                    ? [{ categoryRef: catalogRef('product-category', '3'), uses: ['FACET'] }]
                    : []),
                ],
        },
        docDigest: 'b'.repeat(64),
        lifecycle: 'ACTIVE',
        locale: languageTag,
        productRef,
        productValues: attributeProduct(index)
          ? [attribute(attributeA, 'green', 'PRODUCT'), attribute(attributeB, 'red', 'PRODUCT')]
          : [],
        title: { locale: languageTag, revision: 1, text: title, uses: titleUses },
        validUntil: { kind: 'UNBOUNDED' },
        variants,
        vector: {
          attributes: hasAttributes(variants) ? family : empty,
          brand: family,
          classification: family,
          codes: variants.length === 0 ? empty : family,
          localized: { revision: 1, state: 'PRESENT' },
          measurementUnits: empty,
          members: variants.length === 0 ? empty : family,
          packages: variants.length === 0 ? empty : family,
          product: 1,
          publicFields: family,
        },
      },
    });
    if (document?.structured === undefined) {
      return yield* Effect.die('Fixture must build a structured Product');
    }
    return document;
  });
  /** The classification stamp key of every document, per published generation. */
  const classificationStamps: (string | undefined)[][] = [];
  const publish = Effect.fnUntraced(function* publish(
    rebuildVersion: string,
    offset: number,
    activeRevision: string,
    invalidationRevision: string,
  ) {
    const generation = { ...unit, generationKey: id(rebuildVersion) };
    const fence = { expectedActiveRevision: activeRevision, expectedInvalidationRevision: invalidationRevision };
    yield* memory.projectionStore.rebuildGeneration({ ...generation, ...fence, kind: 'begin', rebuildVersion }, worker);
    const documents = yield* Effect.forEach(
      productIndexes ?? [0, 1],
      (index, position) =>
        buildDocument(Option.getOrThrow(Option.fromUndefinedOr(facetValues[index % 2])), index + offset).pipe(
          Effect.map((document) =>
            previousLayoutDocuments?.includes(position) === true
              ? withPreviousClassificationLayout(document)
              : document,
          ),
        ),
      { concurrency: 1 },
    );
    classificationStamps.push(
      documents.map(
        ({ metadata }) =>
          metadata.find(({ key }) => /^commerce\.classification\.v\d\.(?:basis|digest)$/u.test(key))?.key,
      ),
    );
    const staged = yield* memory.projectionStore.rebuildGeneration(
      { ...generation, documents, kind: 'stage', page: 0 },
      worker,
    );
    yield* memory.projectionStore.rebuildGeneration(
      {
        ...generation,
        ...fence,
        coverage: { current: true },
        expectedDigest: staged.digest,
        expectedDocumentCount: staged.documentCount,
        kind: 'activate',
      },
      worker,
    );
    return yield* memory.projectionStore.readGeneration(unit, scope);
  });
  let publication = yield* publish('1', 0, '0', '0');
  yield* content.publish(memory.projectionStore);
  let unsealedCore: typeof publication | undefined;
  const moveCoreBeforeReseal = Effect.gen(function* moveCoreBeforeReseal() {
    unsealedCore = yield* publish('2', 2, publication.activeRevision, publication.invalidationRevision).pipe(
      Effect.orDie,
    );
  });
  const generationPins: Parameters<StorefrontFenceReads['observe']>[3][] = [];
  const pageBases: unknown[] = [];
  const coverageStatuses: string[] = [];
  const replaceGeneration = Effect.gen(function* replaceGeneration() {
    publication = yield* publish('2', 2, publication.activeRevision, publication.invalidationRevision);
  });
  const requests: CoreSearchStructuredPageRequestInput[] = [];
  const localLaneReads: Parameters<SliceDirectory['lookup']>[0][] = [];
  const fencedLanes: { laneId: string; marketId: string }[] = [];
  /** Owner calls, lane reads and Core page reads of the execution, in the order they ran. */
  const events: string[] = [];
  /** An owner call at its actual boundary, counted by the cost recorder when one records the execution. */
  const ownerCall = <A>(name: string, answer: Effect.Effect<A>) =>
    Effect.serviceOption(SearchCostRecorder).pipe(
      Effect.flatMap((recorder) => {
        const run = Effect.sync(() => events.push(`call:${name}`)).pipe(Effect.andThen(answer));
        return Option.isSome(recorder) ? recorder.value.ownerCall(name)(run) : run;
      }),
    );
  /** The active configuration head; a test advances it to model an activation, which promotes the lane with it. */
  const configuration = { generation: Number(effectivePatch !== undefined), sectionLoads: 0 };
  /** The fence statements of the fast path, with the Catalog arguments each named. */
  const fenceStatements: { readonly productIds: readonly string[]; readonly sourceEpoch: string }[] = [];
  /** The owner generations the fence observes; a test moves one to model an owner write between requests. */
  const ownerGenerations = { guest: '1', markets: '1', registry: '1' };
  interface PauseGate {
    pause?: Effect.Effect<void>;
  }
  const nextFence: PauseGate = {};
  /** Runs once, inside the next Guest call before it answers. */
  const nextGuest: PauseGate = {};
  const nextGenerationRead: PauseGate & { delayMs: number; missing: boolean } = { delayMs: 0, missing: false };
  const pointers = yield* groupPointersOf(languageTag);
  const groupQuestions: GroupHitQuestion[] = [];
  const groupRequests: CoreSearchStructuredGroupPageRequestInput[] = [];
  const laneEntry = () =>
    Option.some({
      configurationGeneration: configuration.generation,
      groupUnits: groupUnitsFor(pointers, missingGroupPointers === true),
      lane: {
        analyzerIdentity: 'none',
        attributeRoleBindings,
        catalogBasis,
        classificationBasis: formatDiscoveryClassificationBasis({ assignments: 1, hierarchy: 1 }),
        coreActiveRevision: BigInt(publication.activeRevision),
        coreInvalidationRevision: BigInt(publication.invalidationRevision),
        coverageDigest: `v1-${'a'.repeat(64)}`,
        coverageSetId: id('5'),
        laneId,
        policyEpoch: '1',
        profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
        reclaimFailedAttempts: 0,
        reclaimFailure: null,
        reclaimRetryAt: null,
        reclamation: null,
        releaseDeadline:
          releaseDeadlineMs === undefined
            ? null
            : DateTime.toDateUtc(DateTime.add(now, { milliseconds: releaseDeadlineMs })),
        sealRevision: serving.sealRevision,
        sliceBasisKey: serving.basisKey,
        sliceId: id('6'),
        state: 'SERVING',
        successor: null,
        tenantId,
        validFrom: DateTime.toDateUtc(from),
        validUntil: DateTime.toDateUtc(DateTime.add(now, { milliseconds: sealDurationMs })),
      },
      marketId: serving.marketId,
      sliceState: 'ACTIVE',
    });
  // Catalog's public titles can change while the serving Product lane still contains the old Category facets.
  const catalogState: CatalogState = { catchUp, categories: [], categoryReads: 0, contentReads: 0 };
  const observedSourceEpoch = () =>
    catalogState.catchUp === undefined ? catalogBasis.sourceEpoch : (catalogState.catchUpEpoch ?? '3');
  const applyWithdrawal = () => {
    if (catalogState.withdrawProductDuringVerification !== undefined) {
      catalogState.categories = [];
      catalogState.catchUp = [catalogState.withdrawProductDuringVerification];
    }
  };
  const catchUpImpacts = (productIds: readonly string[]) => ({
    oldestImpactAt: catalogState.oldestImpactAt ?? DateTime.toEpochMillis(now),
    productIds: productIds.filter((productId) => catalogState.catchUp?.includes(productId) === true),
  });
  const withheld = new Set(
    liveDecision === 'admits-all' || liveDecision === 'other-generation' ? [] : liveDecision.withholds,
  );
  const script: ExecutionStandInScript<
    {
      readonly configuration: QueryConfigurationReads;
      readonly directory: SliceDirectory;
      readonly groupHits: GroupHitChecks;
      readonly storefrontFence: StorefrontFenceReads;
    },
    typeof calls
  > = {
    answers: {
      // The combined verifier: a stale Catalog basis observed inside it makes the whole population STALE.
      coverage: (input) =>
        ownerCall(
          'coverage',
          // Assortment's fresh admission ends CURRENT at the Guest's applicability boundary.
          DateTime.now.pipe(
            Effect.map((validFrom) => {
              applyWithdrawal();
              if (resealDuringCoverage) {
                serving.sealRevision = 2n;
              }
              if (
                stale ||
                (catalogState.oldestImpactAt !== undefined &&
                  DateTime.toEpochMillis(validFrom) >= catalogState.oldestImpactAt + 300_000)
              ) {
                return { _tag: 'Ok', value: { status: 'STALE' } } as const;
              }
              const validUntil = DateTime.min(until, guestBoundary);
              if (policyEpoch !== '1') {
                // Assortment's policy moved past the seal: it decides the page live and drops what it withholds.
                return {
                  _tag: 'Ok',
                  value: {
                    rejectedProductRefs: input.productRefs.filter(({ resourceId }) => withheld.has(resourceId)),
                    status: 'CATCHING_UP',
                    validFrom,
                    validUntil,
                  },
                } as const;
              }
              const impacted = catalogState.catchUp;
              const answer =
                impacted === undefined
                  ? ({ _tag: 'Ok', value: { status: 'CURRENT', validFrom, validUntil } } as const)
                  : ({
                      _tag: 'Ok',
                      value: {
                        rejectedProductRefs: input.productRefs.filter(({ resourceId }) =>
                          impacted.includes(resourceId),
                        ),
                        status: 'CATCHING_UP',
                        validFrom,
                        validUntil,
                      },
                    } as const);
              coverageStatuses.push(answer.value.status);
              return answer;
            }),
          ),
        ),
      decideNow: (input) =>
        ownerCall(
          'decideNow',
          Effect.sync(() => {
            applyWithdrawal();
            if (guestAnswer.suspendDuringDecision) {
              ownerGenerations.registry = '2';
              guestAnswer.denied = true;
            }
            return {
              _tag: 'Ok',
              value: {
                eligibleProductIds: input.productRefs
                  .map(({ resourceId }) => resourceId)
                  .filter((productId) => !withheld.has(productId)),
                policyEpoch: liveDecision === 'other-generation' ? `${policyEpoch}0` : policyEpoch,
                status: 'DECIDED',
              },
            } as const;
          }),
        ),
      guest: () =>
        ownerCall(
          'guest',
          Effect.gen(function* guestResponse() {
            const { pause } = nextGuest;
            delete nextGuest.pause;
            if (pause !== undefined) {
              yield* pause;
            }
            if (guestAnswer.delayMs > 0) {
              yield* TestClock.adjust(guestAnswer.delayMs);
            }
            if (guestAnswer.denied) {
              return { _tag: 'Ok', value: { outcome: 'DENIED' } } as const;
            }
            return guestAnswer.unavailable
              ? ({ _tag: 'Ok', value: { outcome: 'UNAVAILABLE', retryable: true } } as const)
              : ({ _tag: 'Ok', value: { context: guest(), outcome: 'ADMITTED' } } as const);
          }),
        ),
    },
    operationAt: now,
    services: () => ({
      configuration: {
        loadActive: () =>
          Effect.sync(() => Option.some({ generation: configuration.generation, revisionId: 'options' })),
        loadHead: () =>
          Effect.sync(() => ({
            activeGeneration: configuration.generation,
            initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
          })),
        loadRetirements: () => Effect.succeed([]),
        loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadSections: () =>
          Effect.sync(() => {
            configuration.sectionLoads += 1;
            return {
              lexicon: emptySection,
              merchandising: emptySection,
              options:
                effectivePatch === undefined
                  ? emptySection
                  : { layers: [{ kind: 'TENANT', options: effectivePatch }], schemaVersion: 1 },
            };
          }),
      },
      directory: {
        lookup: (key) =>
          Effect.sync(() => {
            localLaneReads.push(key);
            events.push('lane');
            // An open lookup cannot identify a unique slice while the new default Market lacks a lane.
            return (key.marketId ?? guestAnswer.marketId) === serving.marketId ? laneEntry() : Option.none();
          }),
      },
      groupHits: ownerGroupChecks(
        {
          categories: () => catalogState.ownerCategories ?? catalogState.categories,
          content: () =>
            Option.getOrElse(content.owned(), () => catalogState.ownerContent ?? catalogState.content ?? []),
          observed: (question) =>
            Effect.gen(function* observeGroups() {
              groupQuestions.push(question);
              if (catalogState.recordGroupEvents === true) {
                events.push('groupHits');
              }
              if (question.categories !== undefined) {
                catalogState.categoryReads += 1;
              }
              if (question.content !== undefined) {
                catalogState.contentReads += 1;
              }
              if (catalogState.categoryDelayMs !== undefined) {
                yield* TestClock.adjust(catalogState.categoryDelayMs);
              }
              if (catalogState.withdrawDuringGroupRead === true) {
                catalogState.categories = [];
                catalogState.catchUp = [id('5')];
              }
              const failure = catalogState.groupCheckFailures?.shift();
              if (failure === 'fail') {
                return yield* Effect.fail(
                  new EffectDrizzleQueryError({ cause: new Error('group check failed'), params: [], query: '' }),
                );
              }
              if (failure === 'die') {
                return yield* Effect.die(new Error('group check defect'));
              }
              if (failure === 'interrupt') {
                return yield* Effect.interrupt;
              }
              return yield* Effect.void;
            }),
        },
        pointers,
      ),
      storefrontFence: {
        generations: () =>
          Effect.gen(function* readGenerations() {
            events.push('generations');
            const { delayMs, missing, pause } = nextGenerationRead;
            nextGenerationRead.delayMs = 0;
            nextGenerationRead.missing = false;
            delete nextGenerationRead.pause;
            if (pause !== undefined) {
              yield* pause;
            }
            if (delayMs > 0) {
              yield* TestClock.adjust(delayMs);
            }
            return missing ? Option.none<typeof ownerGenerations>() : Option.some({ ...ownerGenerations });
          }),
        observe: (key, observedLaneId, catalog, pin) =>
          Effect.sync(() => {
            generationPins.push(pin);
            const live = unsealedCore ?? publication;
            const current =
              live.activeRevision === pin.basis.activeRevision &&
              live.invalidationRevision === pin.basis.invalidationRevision;
            events.push('fence');
            fencedLanes.push({ laneId: observedLaneId, marketId: key.marketId });
            if (policyEpoch === '1') {
              applyWithdrawal();
            }
            fenceStatements.push(catalog);
            return {
              catalog: {
                fence: stale ? { assignments: 2, hierarchy: 1 } : { assignments: 1, hierarchy: 1 },
                impacts: catalogState.catchUp === undefined ? null : catchUpImpacts(catalog.productIds),
                incarnation: catalogBasis.incarnation,
                inventoryEpoch: catalogBasis.inventoryEpoch,
                nextBoundary: null,
                sourceEpoch: observedSourceEpoch(),
              },
              entry:
                current && !serving.withdrawn && key.marketId === serving.marketId && observedLaneId === laneId
                  ? laneEntry()
                  : Option.none(),
              generations: Option.some({ ...ownerGenerations }),
              policyEpoch: Option.some(policyEpoch),
            };
          }).pipe(
            Effect.tap(() => {
              const { pause } = nextFence;
              delete nextFence.pause;
              return pause ?? Effect.void;
            }),
          ),
      },
    }),
  };
  const standIn = makeExecutionStandIn(calls, script);
  const noteCoreMoved = Effect.sync(() => events.push('core-moved'));
  const coreStore = CoreSearchStructuredStore.of({
    ...memory.structuredStore,
    queryPage: (request, readScope, _constraint, groups) =>
      Effect.suspend(() => {
        requests.push(request);
        events.push('page');
        // Occurrence evidence is read for page rows only.
        const result = memory.structuredStore.queryPage(request, readScope, undefined, groups).pipe(
          Effect.tap(reportEvidenceRows),
          Effect.tap((page) => {
            pageBases.push(page.basis);
            return pageBases.length === moveCoreAfterPage
              ? moveCoreBeforeReseal.pipe(Effect.tap(noteCoreMoved))
              : Effect.void;
          }),
        );
        if (topK === undefined) {
          return result;
        }
        // Model a bounded candidate provider: the ranked prefix has neither an exact total nor a continuation.
        return result.pipe(Effect.map(({ basis, counts, hits }) => ({ basis, counts, hits: hits.slice(0, topK) })));
      }),
  });
  const store = CoreSearchStructuredStore.of(content.store(coreStore, catalogState, groupRequests));
  const context = { call: standIn.call, scope, transaction: standIn.transaction };
  const terms = {
    analyzer: { capability: { kind: 'not_installed' } },
    facetValues,
    metrics: {},
    protectedIdentityTerms: [],
  } as const;
  const options = { resolveTerms: () => Effect.succeed(terms) };
  const listingOptions = {
    resolveTerms: () =>
      Effect.succeed({
        ...terms,
        listingTerms: {
          counts: [{ facet: encodeFacet, kind: 'terms', limit: 3 }],
          filters: [],
          metricFilters: [],
        },
      } as const),
    total: true,
  };
  const searchCapabilities = yield* Layer.build(commerceSearchCapabilitiesLayer(states));
  const provide = <A, E, R>(read: Effect.Effect<A, E, R>) =>
    Effect.scopedWith(
      Effect.fnUntraced(function* readWithFreshCache(cacheScope: Scope.Scope) {
        return yield* read.pipe(
          Effect.provideService(CoreSearchProjectionStore, memory.projectionStore),
          Effect.provideService(DiscoveryReadStores, DiscoveryReadStores.of({ forLane: () => Effect.succeed(store) })),
          Effect.provideContext(searchCapabilities),
          Effect.provideContext(yield* Layer.buildWithScope(EffectiveConfigurationCacheLive, cacheScope)),
        );
      }),
    );
  return {
    catalogState,
    classificationStamps,
    configuration,
    context,
    coverageStatuses,
    events,
    facetValues,
    fencedLanes,
    fenceStatements,
    generationPins,
    groupQuestions,
    groupRequests,
    guestAnswer,
    listingOptions,
    localLaneReads,
    moveCoreBeforeReseal,
    // Concurrent requests see the same owner facts, but Core governs their transactions independently.
    newRequest: () => {
      const { call, transaction } = makeExecutionStandIn(calls, script);
      return { call, scope, transaction };
    },
    nextFence,
    nextGenerationRead,
    nextGuest,
    options,
    ownerGenerations,
    pageBases,
    profile,
    provide,
    replaceGeneration,
    requests,
    serving,
    steps: standIn.steps,
    unit,
  };
});

const expectUnavailable = <Failure>(failure: Failure) => expect(Schema.is(QueryUnavailable)(failure)).toBe(true);
/**
 * A served configuration always has Products on and every group either on or off by an explicit setting. A test that
 * exercises a group off with no explicit source, or Products off, supplies those options on a real configuration.
 */
const withFullSearchOptions = (
  configuration: EffectiveSearchConfiguration,
  {
    categories,
    content,
    products,
  }: { readonly categories?: boolean; readonly content?: boolean; readonly products?: boolean },
): EffectiveSearchConfiguration => {
  const fullSearch = {
    categories: categories ?? configuration.options.fullSearch.categories,
    content: content ?? configuration.options.fullSearch.content,
    products: configuration.options.fullSearch.products,
  };
  if (products !== undefined) {
    Object.assign(fullSearch, { products });
  }
  return { ...configuration, options: { ...configuration.options, fullSearch } };
};
const corroborateBrandMembers = (
  observation: ReturnType<typeof readVerifiedDiscoveryPage>,
  category?: ReturnType<typeof catalogRef<'product-category'>>,
) => {
  const predicates =
    category === undefined
      ? []
      : [
          Schema.decodeUnknownSync(RetrievalHardPredicateSchema)({
            id: 'public-category',
            kind: 'owner-rule',
            ownerModuleId: category.moduleId,
            rule: category.resourceId,
            ruleRevision: '1',
          }),
        ];
  const brand = catalogRef('brand', '9');
  const basis = Schema.decodeUnknownSync(RetrievalSourceBasisSchema)({
    field: 'BRAND_NAME',
    locale: languageTag,
    origin: 'owner-source',
    ref: brand,
    representationId: `${discoveryRefKey(brand)}:BRAND_NAME`,
    representationRevision: '1',
    revision: '1',
    use: 'MATCH',
  });
  const brandGrant = {
    basis: { ...basis, origin: 'owner-source' },
    kind: 'lexical',
    locator: { kind: 'entity' },
    mechanism: 'direct',
    slots: ['slot-0'],
  } as const;
  const members = observation.page.hits.map((hit) => {
    const { ref } = hit.document;
    const evidence = [brandGrant];
    return Schema.decodeUnknownSync(RetrievalMergedHitSchema)({
      evidence,
      membership: 'lexical',
      paths: [{ coherentSubject: ref, evidence, membership: 'lexical', satisfiedPredicates: predicates }],
      ref,
      revision: 'b'.repeat(64),
    });
  });
  const reads = members.map(({ ref }) => ({
    coherentSubject: ref,
    evidenceGrants: [{ evidence: brandGrant }],
    group: Schema.decodeUnknownSync(RetrievalGroupSchema)('PRODUCTS'),
    predicateResults: predicates.map((predicate) => ({
      coherentSubject: ref,
      predicate,
      status: 'satisfied' as const,
    })),
    ref,
    revision: Schema.decodeUnknownSync(RetrievalMergedHitSchema.fields.revision)('b'.repeat(64)),
  }));
  return { members, reads };
};

type ClassificationInput = Parameters<typeof readListingClassificationRoot>[1];
const claimDefinition = (
  complete: ClassificationInput['complete'],
  field: 'ATTRIBUTE' | 'VARIANT_AXIS_VALUE',
  ref: typeof redVariant | ReturnType<typeof catalogRef<'product'>>,
  definition: typeof attributeA,
): ClassificationInput => {
  const product = catalogRef('product', '4');
  const revision = Schema.decodeUnknownSync(RetrievalMergedHitSchema.fields.revision)('b'.repeat(64));
  const basis = Schema.decodeUnknownSync(RetrievalSourceBasisSchema)({
    field,
    locale: 'und',
    origin: 'owner-source',
    ref,
    representationId: coreSearchStableDigest([ref, field, definition]),
    representationRevision: '1',
    revision: '1',
    use: 'MATCH',
  });
  const evidence = {
    basis: { ...basis, origin: 'owner-source' },
    kind: 'lexical',
    locator: { kind: 'entity' },
    mechanism: 'direct',
    slots: ['slot-0'],
  } as const;
  const member = Schema.decodeUnknownSync(RetrievalMergedHitSchema)({
    evidence: [evidence],
    membership: 'lexical',
    paths: [{ coherentSubject: ref, evidence: [evidence], membership: 'lexical', satisfiedPredicates: [] }],
    ref: product,
    revision,
  });
  return {
    allowsCategory: () => false,
    authority: {
      consumer: complete.request.consumer,
      reads: [
        {
          coherentSubject: evidence.basis.ref,
          evidenceGrants: [{ evidence }],
          group: complete.group,
          predicateResults: [],
          ref: member.ref,
          revision,
        },
      ],
      requestBinding: complete.request.requestBinding,
      tenantId: complete.request.tenantId,
    },
    budget: { depth: 2, durationMs: 100, fanout: 2, nodes: 5, reads: 2 },
    complete,
    coreScopeId: Schema.decodeUnknownSync(CoreSearchStructuredScopeIdSchema)('1'),
    members: [member],
    roots: [member.ref],
    scope,
  };
};

/** An answer whose continuations are reduced to their presence: each is sealed afresh, so no two answers share one. */
const sealedContinuationsAsPresence = <Answer>(answer: Answer): Schema.Json =>
  Schema.decodeUnknownSync(Schema.Json)(
    JSON.parse(JSON.stringify(answer, (key: string, field: Schema.Json) => (key === 'next' ? 'sealed' : field))),
  );

const withListingPlanner = Effect.provideServiceEffect(
  CompleteListingPlanner,
  Layer.build(commerceCompleteListingPlannerLayer).pipe(Effect.map(Context.get(CompleteListingPlanner))),
);
const withKeyring = Effect.provideServiceEffect(
  CursorKeyring,
  makeCursorKeyring({
    activeKeyId: 'query-groups',
    credentials: [
      { credential: Redacted.make('synthetic-query-groups-test-credential-0123456789'), id: 'query-groups' },
    ],
  }),
);
const listing = { ...query, facets: 'include', pageSize: 1, sort: 'TITLE_ASC' } as const;

describe('commerce discovery groups', () => {
  it.effect('fails the default broad operations closed but releases the narrower listing and off-page facet', () =>
    Effect.gen(function* checkDefaults() {
      const { context, listingOptions, options, provide, requests, steps } = yield* fixture({
        missingGroupPointers: true,
      });
      const fullRefusal = yield* observeGuestRefusal(provide(runFullSearch(query, options, context)));
      expect(fullRefusal.refusal).toBe('GroupReaderMissing');
      expect(fullRefusal.failure).toEqual(unavailableCoreQuery());
      expectUnavailable(yield* Effect.flip(provide(runSuggestions(query, options, context))));
      expect(requests).toEqual([]);
      const response = yield* provide(runProductListing(listing, listingOptions, context)).pipe(withKeyring);
      expect(Schema.is(DiscoveryResponseSchema)(response)).toBe(true);
      expect(response).toMatchObject({
        appliedSort: 'TITLE_ASC',
        facets: {
          groups: [
            {
              key: { kind: categoryKind },
              kind: 'values',
            },
          ],
          state: 'ready',
        },
        products: {
          hits: [
            {
              identity: { productRef: { resourceId: id('4'), tenantId } },
              matchReasons: [{ field: 'BRAND_NAME', kind: 'text', mechanism: 'direct' }],
              title: 'Table 0',
            },
          ],
          next: expect.any(String),
          total: { kind: 'exact', value: 2 },
        },
        state: 'results',
      });
      const facets = response.state === 'results' && 'facets' in response ? response.facets : undefined;
      const buckets = facets?.state === 'ready' ? facets.groups[0] : undefined;
      const values = buckets?.kind === 'values' ? buckets.values : undefined;
      expect(values).toHaveLength(2);
      expect(values).toEqual(
        expect.arrayContaining([
          { count: 1, value: { categoryRef: catalogRef('product-category', '2'), kind: categoryKind } },
          { count: 1, value: { categoryRef: catalogRef('product-category', '3'), kind: categoryKind } },
        ]),
      );
      // Full Search and suggestions fail closed before any coverage verification, so each answers admitted-first;
      // the released listing is admitted by its coverage verification alone.
      expect(steps.filter((step) => step.kind === 'call' && step.name === 'guest')).toEqual(
        Array.from({ length: 2 }, () => ({
          input: { channel: tuple.channel, languageTag, storefrontAppId, tenantId },
          kind: 'call',
          name: 'guest',
        })),
      );
      expect(steps.flatMap((step) => (step.kind === 'call' ? [step.name] : []))).toEqual([
        'guest',
        'guest',
        'coverage',
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('attributes a role to the only coherent Variant and distinguishes current from historical targets', () =>
    Effect.gen(function* checkMemberEvidence() {
      const { context, listingOptions, provide } = yield* fixture({ withVariants: true });
      const read = (text: string) => provide(runProductListing({ ...listing, query: text }, listingOptions, context));
      const hit = { identity: { kind: 'product', productRef: catalogRef('product', '4') }, title: 'Table 0' };
      const exactHits = (response: Effect.Success<ReturnType<typeof read>>) =>
        response.state === 'results' && 'appliedSort' in response ? response.products.hits : undefined;
      expect(exactHits(yield* read('red'))).toEqual([
        {
          ...hit,
          matchReasons: [{ field: 'VARIANT_AXIS_VALUE', kind: 'text', mechanism: 'direct', variantRef: redVariant }],
        },
      ]);
      expect(exactHits(yield* read('RED-01'))).toEqual([
        {
          ...hit,
          exactTarget: publicRedTarget,
          matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: publicRedTarget }],
        },
      ]);
      expect(exactHits(yield* read('OLD-01'))).toEqual([
        { ...hit, matchReasons: [{ codeKind: 'sku', kind: 'historical_code', originalTarget: publicRedTarget }] },
      ]);
      const optionTarget = { kind: 'package_option', packageDefinitionRef: packageOptionRef, variantRef: redVariant };
      expect(exactHits(yield* read(packageSku))).toEqual([
        {
          ...hit,
          exactTarget: optionTarget,
          matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: optionTarget }],
        },
      ]);
      expect(exactHits(yield* read(packageGtin))).toEqual([
        {
          ...hit,
          matchReasons: [
            {
              codeKind: 'gtin',
              kind: 'current_code',
              target: {
                kind: 'package_level',
                packageDefinitionRef: packageLevelRef,
              },
            },
          ],
        },
      ]);
      // H5-R05: one changed digit must not match either package code above.
      expect(exactHits(yield* read('PACK-13'))).toEqual([]);
      expect(exactHits(yield* read('4006381333932'))).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps the same Current SKU choice in Full Search and suggestions, but not for a prefix', () =>
    Effect.gen(function* exactNavigation() {
      const { context, options, provide } = yield* fixture({ patch: disabledOptions, withVariants: true });
      const product = { identity: { kind: 'product', productRef: catalogRef('product', '4') }, title: 'Table 0' };
      const option = { kind: 'package_option', packageDefinitionRef: packageOptionRef, variantRef: redVariant };
      for (const [text, exactTarget] of [
        ['RED-01', publicRedTarget],
        [packageSku, option],
      ] as const) {
        const request = { languageTag, query: text };
        const hits = [
          { ...product, exactTarget, matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: exactTarget }] },
        ];
        const full = yield* provide(runFullSearch(request, options, context));
        expect(full.state === 'results' && 'categories' in full && full.products.hits).toEqual(hits);
        expect(yield* provide(runSuggestions(request, options, context))).toEqual({
          groups: [{ group: 'PRODUCTS', hits }],
          state: 'suggestions',
        });
      }
      const prefix = yield* provide(runSuggestions({ languageTag, query: 'PACK-1' }, options, context));
      expect(prefix).toEqual({
        groups: [{ group: 'PRODUCTS', hits: [{ ...product, matchReasons: [] }] }],
        state: 'suggestions',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('releases a code reason only for a Catalog MATCH grant and an exact target only for a shown choice', () =>
    Effect.gen(function* checkCodeGrants() {
      const read = Effect.fnUntraced(function* readCode(codeScenario: CodeScenario | undefined, text: string) {
        const { context, listingOptions, provide } = yield* fixture(
          codeScenario === undefined ? { withVariants: true } : { codeScenario, withVariants: true },
        );
        const response = yield* provide(runProductListing({ ...listing, query: text }, listingOptions, context));
        return response.state === 'results' && 'appliedSort' in response ? response.products.hits : undefined;
      });
      const product = { identity: { kind: 'product', productRef: catalogRef('product', '4') }, title: 'Table 0' };
      const optionTarget = { kind: 'package_option', packageDefinitionRef: packageOptionRef, variantRef: redVariant };
      // LOOKUP + MATCH + DISPLAY: the reason, and the exact selectable target.
      expect(yield* read(undefined, 'RED-01')).toEqual([
        {
          ...product,
          exactTarget: publicRedTarget,
          matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: publicRedTarget }],
        },
      ]);
      // LOOKUP + DISPLAY: the exact hit stays, with neither a reason nor an indirectly derived target.
      expect(yield* read('lookup', 'RED-01')).toEqual([{ ...product, matchReasons: [] }]);
      expect(yield* read('lookup', packageSku)).toEqual([{ ...product, matchReasons: [] }]);
      expect(yield* read('lookup', packageGtin)).toEqual([{ ...product, matchReasons: [] }]);
      expect(yield* read('lookup', 'OLD-01')).toEqual([{ ...product, matchReasons: [] }]);
      // A target that may not be shown is not released for exact navigation.
      expect(yield* read('hidden-target', 'RED-01')).toEqual([
        { ...product, matchReasons: [{ codeKind: 'sku', kind: 'current_code' }] },
      ]);
      expect(yield* read('hidden-target', packageSku)).toEqual([
        { ...product, matchReasons: [{ codeKind: 'sku', kind: 'current_code' }] },
      ]);
      // A historical SKU is indexed only where its original target may be shown.
      expect(yield* read(undefined, 'OLD-01')).toEqual([
        { ...product, matchReasons: [{ codeKind: 'sku', kind: 'historical_code', originalTarget: publicRedTarget }] },
      ]);
      expect(yield* read('hidden-target', 'OLD-01')).toEqual([]);
      // A competing, undisplayable Variant whose SKU is spelled like the GTIN makes the probe ambiguous:
      // the hit stays, with no reason and no exact target; the unique SKU of the same fixture keeps its reason.
      expect(yield* read('ambiguous', packageGtin)).toEqual([{ ...product, matchReasons: [] }]);
      expect(yield* read('ambiguous', 'RED-01')).toEqual([
        {
          ...product,
          exactTarget: publicRedTarget,
          matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: publicRedTarget }],
        },
      ]);
      expect(yield* read(undefined, packageSku)).toEqual([
        {
          ...product,
          exactTarget: optionTarget,
          matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: optionTarget }],
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('decides title and brand per role and discloses only the independently displayable brand', () =>
    Effect.gen(function* checkRoles() {
      const { context, listingOptions, provide } = yield* fixture();
      const intent = yield* decodeListing(query);
      const result = yield* provide(runDiscoveryQuery(productQueryInput(intent, listingOptions, 24, true), context));
      if (result.kind !== 'page') {
        yield* Effect.die('Expected a Product page');
        return;
      }
      const observation = readVerifiedDiscoveryPage(result.verifiedPage);
      const title = discoveryFieldRole({ kind: 'PRODUCT_TITLE' });
      const brand = discoveryFieldRole({ kind: 'BRAND_NAME' });
      expect(
        observation.page.hits.map(({ slots }) =>
          slots?.map(({ occurrences, roles }) => ({
            decisions: occurrences?.map((decision) =>
              decision.kind === 'unique' ? decision.occurrence.grants.display : decision.kind,
            ),
            roles,
          })),
        ),
      ).toEqual(Array.from({ length: 2 }, () => [{ decisions: [false, true], roles: [title, brand] }]));
      expect((yield* assembleProducts(observation)).map(({ matchReasons }) => matchReasons)).toEqual(
        Array.from({ length: 2 }, () => [{ field: 'BRAND_NAME', kind: 'text', mechanism: 'direct' }]),
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('probes a legal storefront query whose uppercase form exceeds the query bound', () =>
    Effect.gen(function* checkLongProbe() {
      const text = 'ß'.repeat(110);
      expect(detectCodes(text)).toEqual(['SS'.repeat(110)]);
      expect(detectCodes('ß'.repeat(121))).toEqual([]);
      expect(detectCodes(`a\u0001b`)).toEqual([`A\u0001B`]);
      expect(detectCodes(`a\u0000b`)).toEqual([]);
      const { context, listingOptions, provide, requests } = yield* fixture();
      yield* Effect.exit(provide(runProductListing({ ...query, query: text }, listingOptions, context)));
      expect(requests.map(({ codes }) => codes)).toEqual([
        { compatibility: 'strict', prefix: true, probes: ['SS'.repeat(110)] },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reads one direct structured page per operation, after admission and before the release checks', () =>
    Effect.gen(function* checkHotPathCost() {
      const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
      const states = {
        ...commerceSearchCapabilityStates,
        'catalog.category-public': installed,
        'content.publication': installed,
      };
      const generic = { search: () => Effect.die('generic search'), searchPage: () => Effect.die('generic search') };
      const operations = {
        full: (selected: Effect.Success<ReturnType<typeof fixture>>) =>
          runFullSearch(query, selected.options, selected.context),
        listing: (selected: Effect.Success<ReturnType<typeof fixture>>) =>
          runProductListing(query, selected.listingOptions, selected.context),
        suggestions: (selected: Effect.Success<ReturnType<typeof fixture>>) =>
          runSuggestions(query, selected.options, selected.context),
      };
      const measured = yield* Effect.forEach(
        Object.entries(operations),
        ([name, operation]) =>
          Effect.gen(function* measureOperation() {
            const selected = yield* fixture({ patch: disabledOptions, states });
            const { exit, ledger } = yield* recordSearchCost(
              selected.provide(operation(selected)).pipe(Effect.provideService(CoreSearchQueryRuntime, generic)),
            );
            const answer = yield* exit;
            const groups = 'groups' in answer ? answer.groups : [];
            const hits =
              'products' in answer ? titlesOf(answer.products.hits) : groups.flatMap((group) => titlesOf(group.hits));
            return {
              begins: selected.steps.filter(({ kind }) => kind === 'begin').length,
              events: selected.events,
              hits,
              ledger: {
                causalDepth: ledger.causalDepth,
                commits: ledger.commits,
                evidenceRows: ledger.evidenceRows,
                mints: ledger.mints,
                ownerCalls: ledger.ownerCalls,
                ownerCallTargets: ledger.ownerCallTargets,
                redemptions: ledger.redemptions,
                statements: ledger.statements,
                transactions: ledger.transactions,
              },
              name,
              pages: selected.requests.length,
            };
          }),
        { concurrency: 1 },
      );
      const ordered = ['lane', 'page', 'call:coverage', 'lane'];
      expect(measured).toEqual(
        Object.keys(operations).map((name) => ({
          // Binding, then the final release recheck after the last owner answer; nothing else opens.
          begins: 2,
          events: ordered,
          hits: ['Table 0', 'Table 1'],
          ledger: {
            // The one combined coverage proof (P-4) admits the Guest of this unambiguous lane (P-5): one hop.
            causalDepth: 1,
            commits: 0,
            evidenceRows: 4,
            mints: 0,
            ownerCalls: 1,
            ownerCallTargets: [{ count: 1, key: 'coverage' }],
            redemptions: 0,
            statements: 0,
            transactions: 0,
          },
          name,
          pages: 1,
        })),
      );
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('seals a worst-width Core row-handle continuation within the Commerce token bound', () =>
    Effect.gen(function* checkCursorWidth() {
      const largest = '9223372036854775807';
      const cursor = coreSearchStructuredCursorAfter(
        { activeRevision: largest, fingerprint: 'f'.repeat(64), invalidationRevision: largest, scopeId: largest },
        { rowId: 'ffffffff-ffff-4fff-bfff-ffffffffffff' },
      );
      const binding = {
        group: 'product',
        intent: { intentDigest: 'a'.repeat(64), requestDigest: 'b'.repeat(64) },
        laneId,
        languageTag,
        operation: 'listing',
        purpose: 'query',
        scope: {
          channel: tuple.channel,
          customer: { kind: 'guest' },
          marketId: tuple.marketId,
          sellingLegalEntityId: legalEntityId,
          storefrontAppId,
          tenantId,
        },
        stamps: {
          analyzer: 'none',
          assortmentBasis: 'c'.repeat(64),
          catalogBasis: 'd'.repeat(64),
          configuration: largest,
          guestBasis: basisKey,
          invalidationRevision: largest,
          lexicon: 'e'.repeat(64),
          projectionGeneration: largest,
        },
      } as const;
      const token = yield* sealDiscoveryCursor({ binding, cursor });
      expect(token.length).toBeLessThanOrEqual(1024);
      expect(yield* openDiscoveryCursor({ binding, token })).toEqual(cursor);
    }).pipe(withKeyring),
  );

  it.effect('answers a 129-character current SKU through the filtered storefront release with its exact target', () =>
    Effect.gen(function* checkLongSku() {
      const { context, listingOptions, provide } = yield* fixture({ codeScenario: 'long-sku', withVariants: true });
      const category = catalogRef('product-category', '2');
      const categoryFilter = {
        key: { kind: categoryKind },
        kind: 'terms',
        values: [{ categoryRef: category, kind: categoryKind }],
      } as const;
      const run = (text: string) =>
        provide(
          runProductListing(
            { ...listing, filters: { categories: [category] }, query: text },
            {
              ...listingOptions,
              resolveTerms: () =>
                listingOptions.resolveTerms().pipe(
                  Effect.map((terms) => ({
                    ...terms,
                    listingTerms: { ...terms.listingTerms, filters: [categoryFilter] },
                  })),
                ),
            },
            context,
          ),
        );
      const product = { identity: { kind: 'product', productRef: catalogRef('product', '4') }, title: 'Table 0' };
      const exact = yield* run(longSku);
      expect(exact.state === 'results' && 'appliedSort' in exact ? exact.products.hits : undefined).toEqual([
        {
          ...product,
          exactTarget: publicRedTarget,
          matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: publicRedTarget }],
        },
      ]);
      // A nonmatching code of the same length is a released, verified zero, never a match of everything.
      const other = yield* run(`SKU-${'8'.repeat(125)}`);
      expect(other).toMatchObject({ products: { hits: [], total: { kind: 'exact', value: 0 } }, state: 'results' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps an unfiltered exact SKU on its Variant across broad listing, Full Search and suggestions', () =>
    Effect.gen(function* checkBroadNavigation() {
      const { context, listingOptions, options, provide } = yield* fixture({
        patch: { ...disabledOptions, variantPolicy: 'BROAD_PRODUCT' },
        withVariants: true,
      });
      const request = { languageTag, query: 'RED-01' };
      const hits = [
        {
          exactTarget: publicRedTarget,
          identity: { kind: 'product', productRef: catalogRef('product', '4') },
          matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: publicRedTarget }],
          title: 'Table 0',
        },
      ];
      const page = yield* provide(runProductListing(request, listingOptions, context));
      expect(page.state === 'results' && 'appliedSort' in page && page.products.hits).toEqual(hits);
      const full = yield* provide(runFullSearch(request, options, context));
      expect(full.state === 'results' && 'categories' in full && full.products.hits).toEqual(hits);
      expect(yield* provide(runSuggestions(request, options, context))).toEqual({
        groups: [{ group: 'PRODUCTS', hits }],
        state: 'suggestions',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers the stock roster of a Full Search page and a Guest listing', () =>
    Effect.gen(function* checkStockRoster() {
      const { context, listingOptions, options, provide } = yield* fixture({
        patch: { ...disabledOptions, variantPolicy: 'BROAD_PRODUCT' },
        withVariants: true,
      });
      const asked: unknown[][] = [];
      const stockRoster: CatalogStockRosterRead = (productRefs) =>
        Effect.sync(() => {
          asked.push([...productRefs]);
          return { kind: 'named', products: productRefs.map((productRef) => ({ productRef, selections: [] })) };
        });
      const request = { languageTag, query: 'RED-01', stock: 'current' as const };
      const expected = { products: [{ productRef: catalogRef('product', '4'), variants: [] }], state: 'named' };
      const page = yield* provide(runProductListing(request, { ...listingOptions, stockRoster }, context));
      expect(page.state === 'results' && page.products.stock).toEqual(expected);
      const full = yield* provide(runFullSearch(request, { ...options, stockRoster }, context));
      expect(full.state === 'results' && 'categories' in full && full.products.stock).toEqual(expected);
      expect(asked).toEqual([[catalogRef('product', '4')], [catalogRef('product', '4')]]);
      const plain = { languageTag, query: 'RED-01' };
      const plainPage = yield* provide(runProductListing(plain, { ...listingOptions, stockRoster }, context));
      expect(plainPage).not.toHaveProperty('products.stock');
      const plainFull = yield* provide(runFullSearch(plain, { ...options, stockRoster }, context));
      expect(plainFull).not.toHaveProperty('products.stock');
      expect(asked).toHaveLength(2);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds the broad target when the SKU also matches text on an undisclosed sibling Variant', () =>
    Effect.gen(function* checkSiblingText() {
      const { context, listingOptions, provide } = yield* fixture({
        codeScenario: 'sibling-text',
        patch: { variantPolicy: 'BROAD_PRODUCT' },
        withVariants: true,
      });
      const page = yield* provide(runProductListing({ languageTag, query: 'BLUE' }, listingOptions, context));
      expect(page.state === 'results' && 'appliedSort' in page && page.products.hits).toEqual([
        {
          identity: { kind: 'product', productRef: catalogRef('product', '4') },
          matchReasons: [
            { field: 'VARIANT_AXIS_VALUE', kind: 'text', level: 'member', mechanism: 'direct' },
            { codeKind: 'sku', kind: 'current_code', target: publicRedTarget },
          ],
          title: 'Table 0',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  for (const variantPolicy of ['BROAD_PRODUCT', 'STRICT_COMPATIBILITY'] as const) {
    it.effect(`withholds the ${variantPolicy} SKU when a Product brand masks sibling text`, () =>
      Effect.gen(function* checkMixedWitnesses() {
        const { context, listingOptions, options, provide } = yield* fixture({
          codeScenario: 'brand-and-sibling',
          patch: { ...disabledOptions, variantPolicy },
          withVariants: true,
        });
        const request = { languageTag, query: 'BLUE' };
        const hits = [
          {
            identity: { kind: 'product', productRef: catalogRef('product', '4') },
            matchReasons: [
              { field: 'BRAND_NAME', kind: 'text', mechanism: 'direct' },
              { codeKind: 'sku', kind: 'current_code', target: publicRedTarget },
            ],
            title: 'Table 0',
          },
        ];
        const page = yield* provide(runProductListing(request, listingOptions, context));
        expect(page.state === 'results' && 'appliedSort' in page && page.products.hits).toEqual(hits);
        const full = yield* provide(runFullSearch(request, options, context));
        expect(full.state === 'results' && 'categories' in full && full.products.hits).toEqual(hits);
        expect(yield* provide(runSuggestions(request, options, context))).toEqual({
          groups: [{ group: 'PRODUCTS', hits }],
          state: 'suggestions',
        });
      }).pipe(withStandInDatabaseClock),
    );
  }

  it.effect('does not preselect a broad SKU when an undisclosed Variant satisfies the attribute filter', () =>
    Effect.gen(function* checkConflictingWitness() {
      const { context, listingOptions, provide } = yield* fixture({
        patch: { variantPolicy: 'BROAD_PRODUCT' },
        withVariants: true,
      });
      const response = yield* provide(
        runProductListing(
          { ...listing, filters: { attributes: [{ definitionRef, values: [blue] }] }, query: 'RED-01' },
          {
            ...listingOptions,
            resolveTerms: () =>
              listingOptions.resolveTerms().pipe(
                Effect.map((terms) => ({
                  ...terms,
                  listingTerms: { ...terms.listingTerms, filters: [blueFilter] },
                })),
              ),
          },
          context,
        ),
      );
      expect(response.state === 'results' && 'appliedSort' in response ? response.products.hits : undefined).toEqual([
        {
          identity: { kind: 'product', productRef: catalogRef('product', '4') },
          matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: publicRedTarget }],
          title: 'Table 0',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('retains a displayable Product without disclosing a MATCH-only label', () =>
    Effect.gen(function* checkMatchOnly() {
      const { context, listingOptions, provide } = yield* fixture({ matchOnly: true });
      const response = yield* provide(runProductListing(listing, listingOptions, context));
      expect(response).toMatchObject({ products: { total: { kind: 'exact', value: 2 } } });
      expect(response).toMatchObject({
        state: 'results',
      });
      expect(response.state === 'results' && 'appliedSort' in response ? response.products.hits : undefined).toEqual([
        {
          identity: {
            kind: 'product',
            productRef: {
              moduleId: 'commerce.catalog',
              resourceId: id('4'),
              resourceType: 'commerce.catalog.product',
              tenantId,
            },
          },
          matchReasons: [],
          title: 'Table 0',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('does not choose the displayable source when two Category labels occupy the same role', () =>
    Effect.gen(function* checkAmbiguousCategory() {
      const { context, listingOptions, provide } = yield* fixture({ ambiguousCategory: true });
      const result = yield* provide(runProductListing({ ...query, query: 'desk' }, listingOptions, context));
      expect(result).toMatchObject({
        products: {
          hits: [
            {
              identity: { kind: 'product', productRef: catalogRef('product', '4') },
              matchReasons: [],
              title: 'Table 0',
            },
          ],
          total: { kind: 'exact', value: 1 },
        },
        state: 'results',
      });
      expect(result.state === 'results' && 'appliedSort' in result && result.products.hits[0]).not.toHaveProperty(
        'exactTarget',
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('does not disclose the better-disclosed source for an ambiguous matched Variant role', () =>
    Effect.gen(function* checkAmbiguousMember() {
      const { context, listingOptions, provide } = yield* fixture({ ambiguousMember: 0, withVariants: true });
      const result = yield* provide(runProductListing({ ...query, query: 'red' }, listingOptions, context));
      expect(result.state === 'results' && 'appliedSort' in result && result.products.hits).toEqual([
        {
          identity: { kind: 'product', productRef: catalogRef('product', '4') },
          matchReasons: [],
          title: 'Table 0',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('certifies only the actual descriptive definition without exposing its identity', () =>
    Effect.gen(function* checkDefinitionProof() {
      const { context, listingOptions, provide } = yield* fixture({ attributeScenario: 'product' });
      const page = yield* provide(runCompleteListingPage(redQuery, listingOptions, context)).pipe(withListingPlanner);
      const observation = readVerifiedDiscoveryPage(page.verifiedPage);
      const complete = Option.getOrThrow(Option.fromUndefinedOr(observation.completeInput));
      const product = catalogRef('product', '4');
      expect(observation.page.hits.map(({ slots }) => slots?.map(({ roles }) => roles))).toEqual([
        [[discoveryFieldRole(attributeKey(attributeB))]],
      ]);
      expect(yield* assembleProducts(observation)).toMatchObject([
        { matchReasons: [{ field: 'ATTRIBUTE', kind: 'text', mechanism: 'direct' }] },
      ]);
      expect(
        yield* readListingClassificationRoot(page, claimDefinition(complete, 'ATTRIBUTE', product, attributeA)),
      ).toEqual({ kind: 'unavailable' });
      expect(
        (yield* readListingClassificationRoot(page, claimDefinition(complete, 'ATTRIBUTE', product, attributeB))).kind,
      ).toBe('ready');
    }).pipe(withStandInDatabaseClock),
  );

  // A red Variant the shopper may not see changes nothing in the answer: not the named Variants,
  // their number or order, however many of them there are or however many sources they match by.
  it.effect.each([
    ['visible-pair', { attributeScenario: 'visible-pair', withVariants: true }],
    ['competing', { attributeScenario: 'competing', withVariants: true }],
    ['crowded', { attributeScenario: 'crowded', withVariants: true }],
    ['competing by two sources', { ambiguousMember: 1, attributeScenario: 'competing', withVariants: true }],
  ] as const)('names only displayable matching red Variants without preselection (%s)', ([, input]) =>
    Effect.gen(function* matchingVariants() {
      const { attributeScenario } = input;
      const { context, listingOptions, provide } = yield* fixture(input);
      const result = yield* provide(runProductListing(redQuery, listingOptions, context));
      const refs = attributeScenario === 'visible-pair' ? [redVariant, catalogRef('variant', '7')] : [redVariant];
      expect(result.state === 'results' && 'appliedSort' in result && result.products.hits).toStrictEqual([
        {
          identity: { kind: 'product', productRef: catalogRef('product', '4') },
          matchReasons: refs.map((variantRef) => ({
            field: 'VARIANT_AXIS_VALUE',
            kind: 'text',
            mechanism: 'direct',
            variantRef,
          })),
          title: 'Table 0',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect.each(['distinct', 'competing', 'saturated'] as const)(
    'resolves a reported axis role across qualifying members (%s)',
    (attributeScenario) =>
      Effect.gen(function* checkMemberProof() {
        const { context, listingOptions, provide } = yield* fixture({ attributeScenario, withVariants: true });
        const page = yield* provide(runCompleteListingPage(redQuery, listingOptions, context)).pipe(withListingPlanner);
        const observation = readVerifiedDiscoveryPage(page.verifiedPage);
        const complete = Option.getOrThrow(Option.fromUndefinedOr(observation.completeInput));
        const field = 'VARIANT_AXIS_VALUE';
        expect(observation.page.hits.map(({ slots }) => slots?.map(({ roles }) => roles))).toEqual([
          [[discoveryFieldRole({ kind: field })]],
        ]);
        const hit = Option.getOrThrow(Option.fromUndefinedOr(observation.page.hits[0]));
        expect(hit.matchedMembers).toHaveLength(attributeScenario === 'saturated' ? 50 : 2);
        const unique = attributeScenario === 'distinct';
        // Core decides the role over every qualifying member, also those past the matched-member cap.
        expect(hit.slots?.map(({ occurrences }) => occurrences?.map(({ kind }) => kind))).toEqual([
          [unique ? 'unique' : 'ambiguous'],
        ]);
        const response = yield* provide(runProductListing(redQuery, listingOptions, context));
        expect(response.state === 'results' && 'appliedSort' in response && response.products.hits).toEqual([
          {
            identity: { kind: 'product', productRef: catalogRef('product', '4') },
            matchReasons: [{ field, kind: 'text', mechanism: 'direct', variantRef: redVariant }],
            title: 'Table 0',
          },
        ]);
        expect(
          (yield* readListingClassificationRoot(page, claimDefinition(complete, field, redVariant, definitionRef)))
            .kind,
        ).toBe('ready');
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('cannot rewrap a verified capped page with a larger trusted member limit', () =>
    Effect.gen(function* checkMemberLimit() {
      const { context, listingOptions, provide } = yield* fixture({
        attributeScenario: 'competing',
        withVariants: true,
      });
      const completePage = yield* provide(runCompleteListingPage(redQuery, listingOptions, context)).pipe(
        withListingPlanner,
      );
      const intent = yield* decodeListing(redQuery);
      const input = productQueryInput(intent, listingOptions, 24, true);
      const capped = yield* provide(
        runDiscoveryQuery({ ...input, include: { ...input.include, matchedMembers: 1 } }, context),
      ).pipe(withListingPlanner);
      if (capped.kind !== 'page') {
        yield* Effect.die('Expected capped Product page');
        return;
      }
      const observation = readVerifiedDiscoveryPage(capped.verifiedPage);
      const complete = Option.getOrThrow(Option.fromUndefinedOr(observation.completeInput));
      const hit = Option.getOrThrow(Option.fromUndefinedOr(observation.page.hits[0]));
      const field = 'VARIANT_AXIS_VALUE';
      expect(hit.matchedMembers).toHaveLength(1);
      expect(hit.slots?.map(({ roles }) => roles)).toEqual([[discoveryFieldRole({ kind: field })]]);
      // The capped member list is not evidence: the competing Variant still makes the role ambiguous.
      expect(hit.slots?.map(({ occurrences }) => occurrences)).toEqual([
        [{ kind: 'ambiguous', occurrences: [expect.any(Object), expect.any(Object)] }],
      ]);
      expect(yield* assembleProducts(observation)).toEqual([
        {
          identity: { kind: 'product', productRef: catalogRef('product', '4') },
          matchReasons: [{ field, kind: 'text', mechanism: 'direct', variantRef: redVariant }],
          title: 'Table 0',
        },
      ]);
      expect(() => Reflect.construct(completePage.constructor, [capped.verifiedPage, 50])).toThrow();
      const classify = (variant: typeof redVariant) =>
        readListingClassificationRoot(capped.verifiedPage, claimDefinition(complete, field, variant, definitionRef));
      expect((yield* classify(redVariant)).kind).toBe('ready');
      expect(yield* classify(catalogRef('variant', '7'))).toEqual({ kind: 'unavailable' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds the exact-title reason from an actual Catalog projection without title grants', () =>
    Effect.gen(function* checkExactTitle() {
      const { context, listingOptions, provide } = yield* fixture({ matchOnly: true });
      const intent = yield* decodeListing({ ...query, query: 'Table 0' });
      const result = yield* provide(runDiscoveryQuery(productQueryInput(intent, listingOptions, 24, true), context));
      if (result.kind !== 'page') {
        yield* Effect.die('Expected exact-title page');
        return;
      }
      const observation = readVerifiedDiscoveryPage(result.verifiedPage);
      expect(observation.page.hits.map(({ tier }) => tier)).toEqual(['exact_title']);
      expect(yield* assembleProducts(observation)).toEqual([
        {
          identity: { kind: 'product', productRef: catalogRef('product', '4') },
          matchReasons: [],
          title: 'Table 0',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('explains an exact title only from the title the Catalog candidate granted for DISPLAY and MATCH', () =>
    Effect.gen(function* checkGrantedTitle() {
      const { context, listingOptions, provide } = yield* fixture({ matchOnly: true, titleUses: ['DISPLAY', 'MATCH'] });
      const intent = yield* decodeListing({ ...query, query: 'Table 0' });
      const result = yield* provide(runDiscoveryQuery(productQueryInput(intent, listingOptions, 24, true), context));
      if (result.kind !== 'page') {
        yield* Effect.die('Expected exact-title page');
        return;
      }
      const observation = readVerifiedDiscoveryPage(result.verifiedPage);
      expect(observation.page.hits.map(({ tier }) => tier)).toEqual(['exact_title']);
      expect(yield* assembleProducts(observation)).toEqual([
        {
          identity: { kind: 'product', productRef: catalogRef('product', '4') },
          matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'exact_title' }],
          title: 'Table 0',
        },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it('maps independently granted title evidence in the Core exact-title tier', () => {
    const field = { kind: 'PRODUCT_TITLE' } as const;
    const role = discoveryFieldRole(field);
    const ref = Schema.decodeUnknownSync(CoreSearchResourceRefSchema)(catalogRef('product', '4'));
    const sourceRevision = 'c'.repeat(64);
    const { locale, revision, text, uses } = Schema.decodeUnknownSync(CatalogSearchGrantedTextSchema)({
      locale: languageTag,
      revision: 1,
      text: 'Granted table',
      uses: ['DISPLAY', 'MATCH'],
    });
    // The fact source the Commerce projection writes for a Product title read through its own grant.
    const source = discoveryTextFactSource({ field: field.kind, grants: [uses], locale, owner: ref, revision });
    const occurrence = {
      ...source,
      members: { from: 0, to: 0 },
      target: { from: 0, kind: 'field', level: 'product', role, to: 1, value: 0 },
    } as const;
    const hit = {
      codeMatches: [],
      document: { archived: false, facets: [], metadata: [], ref, sourceRevision, title: text },
      key: { rowId: id('7') },
      matchedMembers: [],
      pinned: false,
      protected: false,
      slots: [{ mechanism: 'direct', occurrences: [{ kind: 'unique', occurrence }], roles: [role] }],
      tier: 'exact_title',
    } as const;
    expect(publicReasons(hit, ['slot-0'])).toEqual({
      reasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'exact_title' }],
      undisclosed: false,
    });
    // Two title sources of one role are ambiguous: no reason, and the hit stays undisclosed.
    const ambiguous = {
      ...hit,
      slots: [
        {
          ...hit.slots[0],
          occurrences: [{ kind: 'ambiguous', occurrences: [occurrence, { ...occurrence, revision: '2' }] }],
        },
      ],
    } as const;
    expect(publicReasons(ambiguous, ['slot-0'])).toEqual({ reasons: [], undisclosed: true });
    // A title without its own DISPLAY grant (the publisher's gate) is a witness that is never shown.
    const gated = discoveryTextFactSource({ field: field.kind, grants: [], locale, owner: ref, revision });
    const hidden = {
      ...hit,
      slots: [{ ...hit.slots[0], occurrences: [{ kind: 'unique', occurrence: { ...occurrence, ...gated } }] }],
    } as const;
    expect(publicReasons(hidden, ['slot-0'])).toEqual({ reasons: [], undisclosed: true });
  });

  it('sets aside every Variant the shopper may not see before it decides which Variants to name', () => {
    const field = { kind: 'VARIANT_AXIS_VALUE' } as const;
    const role = discoveryFieldRole(field);
    const ref = Schema.decodeUnknownSync(CoreSearchResourceRefSchema)(catalogRef('product', '4'));
    const red = (variantRef: typeof redVariant, ordinal: number, identityUses: readonly ('DISPLAY' | 'MATCH')[]) =>
      ({
        ...discoveryTextFactSource({
          definition: definitionRef,
          field: field.kind,
          grants: [['DISPLAY', 'MATCH']],
          member: discoveryMemberKey(variantRef, identityUses),
          owner: variantRef,
          revision: 1,
        }),
        members: { from: ordinal, to: ordinal },
        target: { from: 0, kind: 'field', level: 'member', role, to: 0, value: 0 },
      }) as const;
    const hit = (decision: NonNullable<CoreSearchStructuredHit['codeOccurrence']>) => ({
      codeMatches: [],
      document: { archived: false, facets: [], metadata: [], ref, sourceRevision: 'c'.repeat(64), title: 'Table 0' },
      key: { rowId: id('7') },
      matchedMembers: [],
      pinned: false,
      protected: false,
      slots: [{ mechanism: 'direct' as const, occurrences: [decision], roles: [role] }],
      tier: 'direct' as const,
    });
    // Nine red Variants the shopper may not see come first in document order, one of them by two sources.
    const hiddenRed = (ordinal: number) =>
      red({ ...redVariant, resourceId: `ffffffff-ffff-4fff-8fff-${String(ordinal).padStart(12, '0')}` }, ordinal, [
        'MATCH',
      ]);
    const hidden = Array.from({ length: 9 }, (_, ordinal) => hiddenRed(ordinal));
    const twice = { ...hiddenRed(0), grants: { display: false, match: true } };
    const shown = red(redVariant, 9, ['DISPLAY', 'MATCH']);
    const alone = publicReasons(hit({ kind: 'unique', occurrence: shown }), ['slot-0']);
    expect(alone).toEqual({
      reasons: [{ field: field.kind, kind: 'text', mechanism: 'direct', variantRef: redVariant }],
      undisclosed: false,
    });
    expect(publicReasons(hit({ kind: 'ambiguous', occurrences: [...hidden, twice, shown] }), ['slot-0'])).toEqual(
      alone,
    );
  });

  it.effect('does not read cursor credentials on a nonterminal suggestions page', () =>
    Effect.gen(function* checkNoCursor() {
      const { context, options, provide, requests } = yield* fixture({
        patch: { autocompleteLimits: { categories: 0, content: 0, products: 1 } },
      });
      const { active } = yield* CursorKeyring;
      let accesses = 0;
      const response = yield* provide(runSuggestions(query, options, context)).pipe(
        Effect.provideService(CursorKeyring, {
          get active() {
            accesses += 1;
            return active;
          },
        }),
      );
      expect(response).toEqual({
        groups: [{ group: 'PRODUCTS', hits: [expect.objectContaining({ title: 'Table 0' })] }],
        state: 'suggestions',
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ counts: [], include: { matchedMembers: 50, total: false }, pageSize: 1 });
      expect(requests[0]).not.toHaveProperty('after');
      expect(accesses).toBe(0);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('honors distinct explicit suppressions and makes one bounded Product suggest read', () =>
    Effect.gen(function* checkDisabled() {
      const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
      const states = {
        ...commerceSearchCapabilityStates,
        'catalog.category-public': installed,
        'content.publication': installed,
      };
      const { context, groupQuestions, groupRequests, listingOptions, options, profile, provide, requests, unit } =
        yield* fixture({
          patch: { ...disabledOptions, classWeights: { B: 713 } },
          states,
        });
      yield* provide(runProductListing(query, { ...listingOptions, total: false }, context));
      const full = yield* provide(runFullSearch(query, options, context));
      expect(full).toMatchObject({
        categories: { state: 'disabled' },
        content: { state: 'disabled' },
        products: { hits: [{ title: 'Table 0' }, { title: 'Table 1' }] },
        state: 'results',
      });
      const suggestions = yield* provide(runSuggestions(query, options, context));
      expect(suggestions).toEqual({ groups: [{ group: 'PRODUCTS', hits: expect.any(Array) }], state: 'suggestions' });
      // Disabled groups read no group page and ask no owner.
      expect(groupRequests).toEqual([]);
      expect(groupQuestions).toEqual([]);
      expect(requests).toHaveLength(3);
      expect(requests[0]).toEqual({
        binding: coreSearchStableDigest([
          '1',
          coreSearchStableDigest([]),
          laneId,
          coreSearchStableDigest({ seal: `v1-${'a'.repeat(64)}`, sealRevision: '1' }),
        ]),
        codes: { compatibility: 'strict', prefix: true, probes: ['TABLE'] },
        counts: [],
        filters: [],
        include: { matchedMembers: 50, total: false },
        lexical: {
          query: 'table',
          request: {
            policy: {
              morphology: { kind: 'disabled' },
              prefix: true,
              synonyms: true,
              typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
            },
            rules: [],
            scope: { actualLanguage: 'en', consumer: 'commerce-search', storefrontId: storefrontAppId, tenantId },
            slots: [{ alternatives: [{ kind: 'token', text: 'table' }], id: 'slot-0' }],
          },
        },
        order: {
          adjustments: [],
          classWeights: { A: 1000, B: 713, C: 200, D: 100 },
          kind: 'relevance',
          priorities: ['exact_title', 'direct', 'morphology', 'synonym', 'typo', 'historical_code'],
        },
        pageSize: 24,
        profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
        unit,
      });
      expect(requests[1]).toEqual(requests[0]);
      expect(requests[2]).toEqual({
        ...requests[0],
        counts: [],
        include: { matchedMembers: 50, total: false },
        pageSize: 5,
      });
      expect(requests.at(-1)).not.toHaveProperty('after');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds Full Search for each missing dependency and for a failed owner check', () =>
    Effect.gen(function* checkReadiness() {
      const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
      const states = {
        ...commerceSearchCapabilityStates,
        'catalog.category-public': installed,
        'content.publication': installed,
      };
      const category = yield* Schema.decodeUnknownEffect(CommerceSearchCategoryHitSchema)({
        identity: {
          categoryRef: {
            moduleId: 'commerce.catalog',
            resourceId: id('2'),
            resourceType: 'commerce.catalog.product-category',
            tenantId,
          },
          kind: categoryKind,
        },
        title: 'Furniture',
      });
      const missing = ['catalog.category-public', 'content.publication'] as const;
      const testMissing = Effect.fnUntraced(function* testMissing(key: (typeof missing)[number]) {
        const { catalogState, context, options, provide, requests } = yield* fixture({
          states: { ...states, [key]: { kind: 'not_installed' } },
        });
        catalogState.categories = [category];
        const observed = yield* observeGuestRefusal(provide(runFullSearch(query, options, context)));
        expect(observed.refusal).toBe('GroupReaderMissing');
        expect(observed.failure).toEqual(unavailableCoreQuery());
        expect(requests).toEqual([]);
      });
      yield* Effect.forEach(missing, testMissing, { concurrency: 1 });
      const ready = yield* fixture({ states });
      ready.catalogState.categories = [category];
      ready.catalogState.groupCheckFailures = ['fail'];
      const readFailure = yield* observeGuestRefusal(ready.provide(runFullSearch(query, ready.options, ready.context)));
      expect(readFailure.refusal).toBe('GroupReadFailed');
      expect(readFailure.failure).toEqual(unavailableCoreQuery());
      const foreign = yield* Schema.decodeUnknownEffect(CommerceSearchCategoryHitSchema)({
        ...category,
        identity: { ...category.identity, categoryRef: { ...category.identity.categoryRef, tenantId: id('1') } },
      });
      ready.catalogState.categories = [foreign];
      // Presenting drops a Core hit of another tenant: the answer carries no trace of the foreign Category.
      const full = yield* ready.provide(runFullSearch(query, ready.options, ready.context));
      expect(full).toMatchObject({ categories: { hits: [], state: 'ready' }, state: 'results' });
      const suggestions = yield* ready.provide(runSuggestions(query, ready.options, ready.context));
      expect(suggestions).toEqual({
        groups: [
          { group: 'PRODUCTS', hits: expect.any(Array) },
          { group: 'CATEGORIES', hits: [] },
          { group: 'CONTENT', hits: [] },
        ],
        state: 'suggestions',
      });
      expect(JSON.stringify(full)).not.toContain(foreign.identity.categoryRef.resourceId);
      expect(JSON.stringify(full)).not.toContain(foreign.identity.categoryRef.tenantId);
      expect(JSON.stringify(suggestions)).not.toContain(foreign.identity.categoryRef.resourceId);
      expect(JSON.stringify(suggestions)).not.toContain(foreign.identity.categoryRef.tenantId);
      // An owner's answer is checked after it arrives: the Product page was read while the groups were asked.
      expect(ready.requests).toHaveLength(3);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'answers an independent group owner failure beside the coverage call without running the search again',
    () =>
      Effect.gen(function* checkOwnerFailure() {
        const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
        const { catalogState, context, events, options, provide } = yield* fixture({
          states: {
            ...commerceSearchCapabilityStates,
            'catalog.category-public': installed,
            'content.publication': installed,
          },
        });
        catalogState.recordGroupEvents = true;
        catalogState.groupCheckFailures = ['fail'];
        const observed = yield* observeGuestRefusal(provide(runFullSearch(query, options, context)));
        expect(observed.refusal).toBe('GroupReadFailed');
        expect(observed.failure).toEqual(unavailableCoreQuery());
        // The coverage call admits the Guest before the groups are read. No transaction spans a call.
        // One keyed statement checks both groups; owner refusal ends the request without searching the page again.
        expect(events).toEqual(['lane', 'page', 'call:coverage', 'lane', 'groupHits', 'lane']);
        expect(events.indexOf('groupHits')).toBeGreaterThan(events.indexOf('call:coverage'));
        expect(events.filter((event) => event === 'groupHits')).toHaveLength(1);
        expect(events.filter((event) => event === 'page')).toHaveLength(1);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps 5/2/2 autocomplete quotas separate from Full Search settings', () =>
    Effect.gen(function* checkQuotas() {
      const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
      const states = {
        ...commerceSearchCapabilityStates,
        'catalog.category-public': installed,
        'content.publication': installed,
      };
      const { catalogState, context, groupRequests, options, provide, requests } = yield* fixture({
        patch: { fullSearch: disabledOptions.fullSearch, groupOrder: ['CONTENT', 'PRODUCTS', 'CATEGORIES'] },
        states,
      });
      const category = yield* Schema.decodeUnknownEffect(CommerceSearchCategoryHitSchema)({
        identity: {
          categoryRef: {
            moduleId: 'commerce.catalog',
            resourceId: id('2'),
            resourceType: 'commerce.catalog.product-category',
            tenantId,
          },
          kind: categoryKind,
        },
        title: 'Furniture',
      });
      const texts = ['First', 'Second', 'Third'].map(articleHit);
      const first = texts.slice(0, 1);
      catalogState.categories = [category];
      catalogState.content = texts;
      const response = yield* provide(runSuggestions(query, options, context));
      expect(response).toEqual({
        groups: [
          { group: 'CONTENT', hits: texts.slice(0, 2) },
          {
            group: 'PRODUCTS',
            hits: [expect.objectContaining({ title: 'Table 0' }), expect.objectContaining({ title: 'Table 1' })],
          },
          { group: 'CATEGORIES', hits: [category] },
        ],
        state: 'suggestions',
      });
      expect(pageLimitsOf(groupRequests)).toEqual([
        { group: 'CATEGORIES', limit: 4 },
        { group: 'CONTENT', limit: 4 },
      ]);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ counts: [], include: { total: false }, pageSize: 5 });
      const { active } = yield* CursorKeyring;
      let optionalKeyringReads = 0;
      const countedKeyring = {
        get active() {
          optionalKeyringReads += 1;
          return active;
        },
        find: () =>
          Effect.sync(() => {
            optionalKeyringReads += 1;
            return Option.none();
          }),
      };
      const quotaCases = [
        {
          expected: ['CONTENT'],
          limits: { categories: 0, content: 1, products: 0 },
          seen: [{ group: 'CONTENT', limit: 2 }],
        },
        {
          expected: ['CATEGORIES'],
          limits: { categories: 1, content: 0, products: 0 },
          seen: [{ group: 'CATEGORIES', limit: 2 }],
        },
        { expected: [], limits: { categories: 0, content: 0, products: 0 }, seen: [] },
      ];
      yield* Effect.forEach(
        quotaCases,
        (quota) =>
          Effect.gen(function* checkOptionalSuppression() {
            const selected = yield* fixture({ patch: { autocompleteLimits: quota.limits }, states });
            selected.catalogState.categories = [category];
            selected.catalogState.content = texts;
            const selectedResponse = yield* selected
              .provide(runSuggestions(query, selected.options, selected.context))
              .pipe(Effect.provideService(CursorKeyring, countedKeyring));
            expect(selectedResponse).toEqual({
              groups: quota.expected.map((group) => ({ group, hits: group === 'CONTENT' ? first : [category] })),
              state: 'suggestions',
            });
            expect(pageLimitsOf(selected.groupRequests)).toEqual(quota.seen);
            expect(selected.requests.map(({ pageSize }) => pageSize)).toEqual(quota.expected.length === 0 ? [] : [1]);
          }),
        { discard: true },
      );
      const zeroProducts = yield* fixture({
        guestDurationMs: 1000,
        patch: { autocompleteLimits: { products: 0 } },
        states,
      });
      zeroProducts.catalogState.categories = [category];
      zeroProducts.catalogState.content = texts;
      const nonProduct = runSuggestions(query, zeroProducts.options, zeroProducts.context);
      expect(
        yield* zeroProducts.provide(nonProduct).pipe(Effect.provideService(CursorKeyring, countedKeyring)),
      ).toEqual({
        groups: [
          { group: 'CATEGORIES', hits: [category] },
          { group: 'CONTENT', hits: texts.slice(0, 2) },
        ],
        state: 'suggestions',
      });
      const foreignTenant = id('8');
      const foreignCategory = {
        ...category,
        identity: { ...category.identity, categoryRef: { ...category.identity.categoryRef, tenantId: foreignTenant } },
      };
      zeroProducts.catalogState.categories = [foreignCategory];
      const foreign = yield* zeroProducts
        .provide(runSuggestions(query, zeroProducts.options, zeroProducts.context))
        .pipe(Effect.provideService(CursorKeyring, countedKeyring));
      expect(foreign).toEqual({
        groups: [
          { group: 'CATEGORIES', hits: [] },
          { group: 'CONTENT', hits: texts.slice(0, 2) },
        ],
        state: 'suggestions',
      });
      expect(JSON.stringify(foreign)).not.toContain(foreignTenant);
      zeroProducts.catalogState.categories = [category];
      zeroProducts.catalogState.ownerCategories = [{ ...category, title: 'Furniture and tables' }];
      expect(
        yield* zeroProducts
          .provide(runSuggestions(query, zeroProducts.options, zeroProducts.context))
          .pipe(Effect.provideService(CursorKeyring, countedKeyring)),
      ).toEqual({
        groups: [
          { group: 'CATEGORIES', hits: [{ ...category, title: 'Furniture and tables' }] },
          { group: 'CONTENT', hits: texts.slice(0, 2) },
        ],
        state: 'suggestions',
      });
      delete zeroProducts.catalogState.ownerCategories;
      const yieldedNow = yield* DateTime.now;
      const mutatingOptions: Parameters<typeof runSuggestions<never, never>>[1] = {
        resolveTerms: (discovery) => {
          try {
            Object.assign(discovery.guest, {
              nextApplicabilityBoundary: DateTime.formatIso(DateTime.add(yieldedNow, { seconds: 30 })),
            });
          } catch {
            // A handler cannot add a field to the request's frozen guest observation.
          }
          return zeroProducts.options.resolveTerms();
        },
      };
      const categoryReadsBeforeBoundary = zeroProducts.catalogState.categoryReads;
      zeroProducts.catalogState.categoryDelayMs = 1000;
      const replacedBoundary = zeroProducts
        .provide(runSuggestions(query, mutatingOptions, zeroProducts.context))
        .pipe(Effect.provideService(CursorKeyring, countedKeyring));
      expectUnavailable(yield* Effect.flip(replacedBoundary));
      expect(zeroProducts.catalogState.categoryReads - categoryReadsBeforeBoundary).toBe(1);
      delete zeroProducts.catalogState.categoryDelayMs;
      yield* TestClock.setTime(DateTime.toEpochMillis(yieldedNow));
      zeroProducts.catalogState.categoryDelayMs = 1000;
      const delayed = zeroProducts.provide(runSuggestions(query, zeroProducts.options, zeroProducts.context));
      expectUnavailable(yield* Effect.flip(delayed.pipe(Effect.provideService(CursorKeyring, countedKeyring))));
      expect(zeroProducts.requests.map(({ pageSize }) => pageSize)).toEqual([1, 1, 1, 1, 1]);
      delete zeroProducts.catalogState.categoryDelayMs;
      yield* Effect.forEach(
        [999, 1000, 1001],
        (elapsed) =>
          Effect.gen(function* checkDeadline() {
            const bounded = yield* fixture({
              patch: { autocompleteLimits: { content: 0, products: 0 } },
              releaseDeadlineMs: 1000,
              states,
            });
            bounded.catalogState.categories = [category];
            bounded.catalogState.categoryDelayMs = elapsed;
            const read = bounded
              .provide(runSuggestions(query, bounded.options, bounded.context))
              .pipe(Effect.provideService(CursorKeyring, countedKeyring));
            if (elapsed < 1000) {
              expect(yield* read).toEqual({
                groups: [{ group: 'CATEGORIES', hits: [category] }],
                state: 'suggestions',
              });
            } else {
              expectUnavailable(yield* Effect.flip(read));
            }
            expect(bounded.requests.map(({ pageSize }) => pageSize)).toEqual([1]);
          }),
        { discard: true },
      );
      const shortSeal = yield* fixture({
        patch: { autocompleteLimits: { categories: 0, products: 0 } },
        sealDurationMs: 1000,
        states,
      });
      shortSeal.catalogState.categories = [category];
      shortSeal.catalogState.content = texts;
      shortSeal.catalogState.categoryDelayMs = 1000;
      const shortSealRead = shortSeal
        .provide(runSuggestions(query, shortSeal.options, shortSeal.context))
        .pipe(Effect.provideService(CursorKeyring, countedKeyring));
      expectUnavailable(yield* Effect.flip(shortSealRead));
      expect(shortSeal.requests.map(({ pageSize }) => pageSize)).toEqual([1]);
      expect(optionalKeyringReads).toBe(0);
      const readyFullSearch = yield* fixture({ states });
      readyFullSearch.catalogState.categories = [category];
      readyFullSearch.catalogState.content = texts;
      const full = yield* readyFullSearch.provide(
        runFullSearch(query, readyFullSearch.options, readyFullSearch.context),
      );
      expect(full).toMatchObject({
        categories: { hits: [category], state: 'ready' },
        content: { hits: texts, state: 'ready' },
        state: 'results',
      });
      const suggested = yield* readyFullSearch.provide(
        runSuggestions(query, readyFullSearch.options, readyFullSearch.context),
      );
      expect(suggested).toEqual({
        groups: [
          {
            group: 'PRODUCTS',
            hits: [expect.objectContaining({ title: 'Table 0' }), expect.objectContaining({ title: 'Table 1' })],
          },
          { group: 'CATEGORIES', hits: [category] },
          { group: 'CONTENT', hits: texts.slice(0, 2) },
        ],
        state: 'suggestions',
      });
      const askedLanguages = readyFullSearch.groupQuestions.map((question) => question.languageTag);
      expect(askedLanguages.length).toBeGreaterThan(0);
      expect(askedLanguages.every((asked) => asked === languageTag)).toBe(true);
      const releasedContent = [
        ...(full.state === 'results' && 'content' in full && full.content.state === 'ready' ? full.content.hits : []),
        ...(suggested.state === 'suggestions'
          ? suggested.groups.flatMap((group) => (group.group === 'CONTENT' ? group.hits : []))
          : []),
      ];
      expect(releasedContent.length).toBe(texts.length + texts.slice(0, 2).length);
      expect(releasedContent.every((hit) => hit.identity.language === languageTag)).toBe(true);
      // The language question is asked beside each Product page's coverage call.
      expect(readyFullSearch.requests).toHaveLength(2);
      // H5-R05: even a plausible title and representation cannot substitute for publication evidence.
      const live = yield* fixture({ states });
      live.catalogState.categories = [category];
      live.catalogState.content = texts;
      live.catalogState.ownerContent = first.map((hit) => ({
        ...hit,
        identity: { ...hit.identity, publicationRevision: '2' },
      }));
      const liveFull = yield* live.provide(runFullSearch(query, live.options, live.context));
      expect(liveFull).toMatchObject({
        categories: { hits: [category], state: 'ready' },
        content: { hits: [], state: 'ready' },
        state: 'results',
      });
      const liveSuggestions = yield* live.provide(runSuggestions(query, live.options, live.context));
      expect(liveSuggestions).toEqual({
        groups: [
          {
            group: 'PRODUCTS',
            hits: [expect.objectContaining({ title: 'Table 0' }), expect.objectContaining({ title: 'Table 1' })],
          },
          { group: 'CATEGORIES', hits: [category] },
          { group: 'CONTENT', hits: [] },
        ],
        state: 'suggestions',
      });
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('orders Full Search groups as configured, changing nothing else in the answer or its reads', () =>
    Effect.gen(function* configuredOrder() {
      const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
      const states = {
        ...commerceSearchCapabilityStates,
        'catalog.category-public': installed,
        'content.publication': installed,
      };
      const category = yield* Schema.decodeUnknownEffect(CommerceSearchCategoryHitSchema)({
        identity: {
          categoryRef: {
            moduleId: 'commerce.catalog',
            resourceId: id('2'),
            resourceType: 'commerce.catalog.product-category',
            tenantId,
          },
          kind: categoryKind,
        },
        title: 'Furniture',
      });
      // Content is empty and still has its configured place: the order never depends on what a group holds.
      const reordered = ['CONTENT', 'PRODUCTS', 'CATEGORIES'] as const;
      const answer = Effect.fnUntraced(function* answer(patch?: { readonly groupOrder: typeof reordered }) {
        const selected = yield* fixture(patch === undefined ? { states } : { patch, states });
        selected.catalogState.categories = [category];
        const full = yield* selected.provide(runFullSearch(query, selected.options, selected.context));
        const suggestions = yield* selected.provide(runSuggestions(query, selected.options, selected.context));
        return { full, requests: selected.requests, suggestions };
      });
      const standard = yield* answer();
      const configured = yield* answer({ groupOrder: reordered });
      const groupOrder = ['PRODUCTS', 'CATEGORIES', 'CONTENT'];
      expect(standard.full).toMatchObject({ groupOrder });
      expect(configured.full).toMatchObject({ groupOrder: reordered });
      // A default storefront answers exactly the keyed groups it answered before, plus the default order.
      expect(Object.keys(standard.full).toSorted()).toEqual([
        'categories',
        'content',
        'groupOrder',
        'products',
        'state',
      ]);
      expect(standard.full).toMatchObject({
        categories: { hits: [category], state: 'ready' },
        content: { hits: [], state: 'ready' },
        state: 'results',
      });
      expect({ ...configured.full, groupOrder }).toEqual(standard.full);
      // The same Core requests; only the configuration binding differs, as for any configuration change.
      const unbound = (requests: typeof standard.requests) =>
        requests.map(({ binding: _binding, ...request }) => request);
      expect(unbound(configured.requests)).toEqual(unbound(standard.requests));
      expect(configured.requests).toHaveLength(standard.requests.length);
      // Suggestions keep following the same configured order, as their own ordered list.
      expect(
        standard.suggestions.state === 'suggestions' && standard.suggestions.groups.map(({ group }) => group),
      ).toEqual(groupOrder);
      expect(
        configured.suggestions.state === 'suggestions' && configured.suggestions.groups.map(({ group }) => group),
      ).toEqual(reordered);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'serves a generation mixing the previous and the current classification stamp like a single-layout one',
    () =>
      Effect.gen(function* mixedClassificationLayouts() {
        // After the per-Product digest release a generation can hold documents of both stamps until the reconcile
        // pass has rebuilt its lane: the listing with its facets and total, its warm repeat, Full Search and
        // suggestions answer exactly what they answer on a generation of the current layout alone.
        const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
        const states = {
          ...commerceSearchCapabilityStates,
          'catalog.category-public': installed,
          'content.publication': installed,
        };
        const answer = Effect.fnUntraced(function* answer(previousLayoutDocuments: readonly number[]) {
          const selected = yield* fixture({ previousLayoutDocuments, states });
          const listed = (pageSize: number) =>
            selected
              .provide(runProductListing({ ...listing, pageSize }, selected.listingOptions, selected.context))
              .pipe(withKeyring);
          const cold = yield* listed(1);
          const warm = yield* listed(1);
          const whole = yield* listed(2);
          const full = yield* selected.provide(runFullSearch(query, selected.options, selected.context));
          const suggestions = yield* selected.provide(runSuggestions(query, selected.options, selected.context));
          return {
            answers: [cold, warm, whole, full, suggestions].map(sealedContinuationsAsPresence),
            layouts: selected.classificationStamps,
          };
        });
        const single = yield* answer([]);
        const mixed = yield* answer([1]);
        const [v3, v2] = ['commerce.classification.v3.digest', 'commerce.classification.v2.basis'];
        expect([single.layouts, mixed.layouts]).toEqual([[[v3, v3]], [[v3, v2]]]);
        expect(mixed.answers).toEqual(single.answers);
        expect(single.answers[0]).toMatchObject({
          facets: { state: 'ready' },
          products: { next: 'sealed', total: { kind: 'exact', value: 2 } },
          state: 'results',
        });
        // Both documents are served: the one stamped either way is listed beside the other.
        expect(single.answers[2]).toMatchObject({
          products: { hits: [{ title: 'Table 0' }, { title: 'Table 1' }], total: { kind: 'exact', value: 2 } },
        });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('suppresses an explicitly disabled autocomplete operation and zero Product quota without Core', () =>
    Effect.gen(function* checkSuppression() {
      const off = yield* fixture({ patch: { autocompleteEnabled: false } });
      expect(yield* off.provide(runSuggestions(query, off.options, off.context))).toEqual({ state: 'disabled' });
      expect(off.requests).toEqual([]);
      const zero = yield* fixture({ patch: { autocompleteLimits: { categories: 0, content: 0, products: 0 } } });
      expect(yield* zero.provide(runSuggestions(query, zero.options, zero.context))).toEqual({
        groups: [],
        state: 'suggestions',
      });
      expect(zero.requests).toEqual([]);
      const oversized = yield* fixture({ patch: { autocompleteLimits: { categories: 0, content: 0, products: 25 } } });
      expectUnavailable(
        yield* Effect.flip(oversized.provide(runSuggestions(query, oversized.options, oversized.context))),
      );
      expect(oversized.requests).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses an already-active revision above a suggestion limit bound for every group', () =>
    Effect.gen(function* checkTightenedBounds() {
      const zeros = { categories: 0, content: 0, products: 0 };
      const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
      const states = {
        ...commerceSearchCapabilityStates,
        'catalog.category-public': installed,
        'content.publication': installed,
      };
      yield* Effect.forEach(
        ['categories', 'content', 'products'] as const,
        (group) =>
          Effect.gen(function* checkBound() {
            const over = yield* fixture({
              patch: { autocompleteLimits: { ...zeros, [group]: SUGGESTION_LIMIT_MAXIMA[group] + 1 } },
              states,
            });
            expectUnavailable(yield* Effect.flip(over.provide(runSuggestions(query, over.options, over.context))));
            expect(over.requests).toEqual([]);
            const atBound = yield* fixture({
              patch: { autocompleteLimits: { ...zeros, [group]: SUGGESTION_LIMIT_MAXIMA[group] } },
              states,
            });
            expect((yield* atBound.provide(runSuggestions(query, atBound.options, atBound.context))).state).toBe(
              'suggestions',
            );
          }),
        { discard: true },
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('certifies the bound terminal MATCH-only listing only with its original scope and independent grants', () =>
    Effect.gen(function* checkCompleteRoot() {
      const { context, listingOptions, localLaneReads, provide, requests, steps } = yield* fixture({ matchOnly: true });
      const category = catalogRef('product-category', '2');
      const filtered = { ...brandOnlyQuery, filters: { categories: [category] } };
      const options = {
        resolveTerms: () =>
          listingOptions.resolveTerms().pipe(
            Effect.map((terms) => ({
              ...terms,
              listingTerms: {
                ...terms.listingTerms,
                filters: [
                  {
                    key: { kind: categoryKind },
                    kind: 'terms',
                    values: [{ categoryRef: category, kind: categoryKind }],
                  },
                ],
              } as const,
            })),
          ),
      };
      const page = yield* provide(runCompleteListingPage(filtered, options, context)).pipe(withListingPlanner);
      const observation = readVerifiedDiscoveryPage(page.verifiedPage);
      const complete = Option.getOrThrow(Option.fromUndefinedOr(observation.completeInput));
      const { request } = complete;
      expect(observation.page.hits.map(({ slots }) => slots?.map(({ roles }) => roles))).toEqual([
        [[discoveryFieldRole({ kind: 'BRAND_NAME' })]],
      ]);
      expect(yield* assembleProducts(observation)).toEqual([
        { identity: { kind: 'product', productRef: catalogRef('product', '4') }, matchReasons: [], title: 'Table 0' },
      ]);
      const { members, reads } = corroborateBrandMembers(observation, category);
      const disclosure: string[] = [];
      const input = {
        allowsCategory: (ref: ReturnType<typeof catalogRef<'product-category'>>) => {
          disclosure.push(ref.resourceId);
          return ref.resourceId === id('2');
        },
        authority: {
          consumer: request.consumer,
          reads,
          requestBinding: request.requestBinding,
          tenantId: request.tenantId,
        },
        budget: { depth: 2, durationMs: 100, fanout: 2, nodes: 5, reads: 2 },
        complete,
        coreScopeId: yield* Schema.decodeUnknownEffect(CoreSearchStructuredScopeIdSchema)('1'),
        members,
        roots: members.map(({ ref }) => ref),
        scope,
      };
      const initialLaneReads = localLaneReads.length;
      const ownerCalls = steps.filter(({ kind }) => kind === 'call');
      expect(yield* readListingClassification(page, { ...input, scope: admitScope('other-storefront') })).toEqual({
        kind: 'unavailable',
      });
      expect(
        yield* readListingClassification(page, {
          ...input,
          complete: { ...complete, request: { ...request, requiredTextSlots: ['other-slot'] } },
        }),
      ).toEqual({ kind: 'unavailable' });
      expect(
        yield* readListingClassification(page, { ...input, authority: { ...input.authority, reads: [] } }),
      ).toEqual({ kind: 'unavailable' });
      const wrongCategory = corroborateBrandMembers(observation, catalogRef('product-category', '8'));
      expect(
        yield* readListingClassification(page, {
          ...input,
          authority: { ...input.authority, reads: wrongCategory.reads },
        }),
      ).toEqual({ kind: 'unavailable' });
      expect(disclosure).toEqual([]);
      expect(localLaneReads).toHaveLength(initialLaneReads);
      const root = yield* readListingClassificationRoot(page, input);
      expect(localLaneReads).toHaveLength(initialLaneReads + 1);
      const foreign = yield* readListingClassificationRoot(page, input);
      if (root.kind !== 'ready' || foreign.kind !== 'ready') {
        yield* Effect.die('Expected two independently verified reader/result bindings');
        return;
      }
      const index = { allowsCategory: input.allowsCategory, result: root.result };
      expect(
        yield* traverseCommerceClassification(
          root.request,
          { ...index, result: { ...root.result } },
          input.roots,
          input.budget,
        ),
      ).toEqual({ kind: 'unavailable' });
      expect(yield* traverseCommerceClassification(foreign.request, index, input.roots, input.budget)).toEqual({
        kind: 'unavailable',
      });
      expect(disclosure).toEqual([]);
      expect(yield* readListingClassification(page, input)).toEqual({
        categories: [catalogRef('product-category', '2')],
        kind: 'available',
      });
      expect(new Set(disclosure)).toEqual(new Set([id('2')]));
      expect(yield* readListingClassification(page, { ...input, allowsCategory: () => false })).toEqual({
        categories: [],
        kind: 'available',
      });

      expect(steps.filter(({ kind }) => kind === 'call')).toEqual(ownerCalls);
      expect(requests).toHaveLength(1);
      const broadIntent = yield* decodeListing(brandOnlyQuery);
      const broad = yield* provide(
        runDiscoveryQuery(productQueryInput(broadIntent, listingOptions, 24, true), context),
      );
      if (broad.kind !== 'page') {
        yield* Effect.die('Expected ordinary broad listing');
        return;
      }
      const broadPage = yield* provide(runCompleteListingPage(brandOnlyQuery, listingOptions, context)).pipe(
        withListingPlanner,
      );
      const broadComplete = Option.getOrThrow(
        Option.fromUndefinedOr(readVerifiedDiscoveryPage(broadPage.verifiedPage).completeInput),
      );
      expect(broadComplete.request.requestBinding).not.toEqual(request.requestBinding);
      expect(broadComplete.request.hardPredicates).toEqual([]);
      const rejected = [
        broadComplete,
        { ...complete, request: { ...request, hardPredicates: [] } },
        { ...complete, ownerSort: { direction: 'asc', kind: 'owner-metric', metric: 'price' } as const },
        { ...complete, request: { ...request, mode: 'EXPAND' as const } },
      ];
      const afterBroad = [...steps];
      const disclosureAfterBound = [...disclosure];
      yield* Effect.forEach(
        rejected,
        (other) =>
          readListingClassification(page, { ...input, complete: other }).pipe(
            Effect.tap((result) => Effect.sync(() => expect(result).toEqual({ kind: 'unavailable' }))),
          ),
        { discard: true },
      );
      expect(yield* readListingClassification(broad.verifiedPage, input)).toEqual({ kind: 'unavailable' });
      expect(steps).toEqual(afterBroad);
      expect(disclosure).toEqual(disclosureAfterBound);
      expect(requests).toHaveLength(3);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('does not bind a lexical-only listing under an enabled semantic EXPAND policy', () =>
    Effect.gen(function* checkExpand() {
      const expanded = yield* fixture({
        matchOnly: true,
        patch: { membershipMode: 'EXPAND', semanticEnabled: true },
        states: {
          ...commerceSearchCapabilityStates,
          'semantic.text-embedding': { adapterRevision: 'tests', kind: 'installed' },
        },
      });
      const read = expanded
        .provide(runCompleteListingPage(brandOnlyQuery, expanded.listingOptions, expanded.context))
        .pipe(withListingPlanner);
      expectUnavailable(yield* Effect.flip(read));
      expect(expanded.requests).toHaveLength(0);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects nonterminal, inbound continuation, and limited Product reads for complete traversal', () =>
    Effect.gen(function* checkIncompleteRoots() {
      const standard = yield* fixture({ matchOnly: true });
      const limitedProvider = yield* fixture({ matchOnly: true, topK: 1 });
      const { context, requests, steps } = standard;
      const read = Effect.fnUntraced(function* readPage(selected: typeof standard, pageSize: number, cursor?: string) {
        const intent = yield* decodeListing(
          cursor === undefined ? { ...brandOnlyQuery, pageSize } : { ...brandOnlyQuery, cursor, pageSize },
        );
        const result = yield* selected
          .provide(
            runDiscoveryQuery(productQueryInput(intent, selected.listingOptions, pageSize, true), selected.context),
          )
          .pipe(withListingPlanner);
        if (result.kind !== 'page') {
          return yield* Effect.die('Expected verified Product page');
        }
        return result;
      });
      const nonterminal = yield* read(standard, 1);
      const observation = readVerifiedDiscoveryPage(nonterminal.verifiedPage);
      expect(nonterminal.page.next).toBeUndefined();
      expect(observation.page.next).toBeDefined();
      expect(observation.page.total).toBe(2);
      const complete = Option.getOrThrow(Option.fromUndefinedOr(observation.completeInput));
      const withCursor = yield* read(standard, 1).pipe(withKeyring);
      const cursor = Option.getOrThrow(Option.fromUndefinedOr(withCursor.page.next));
      const continuation = yield* read(standard, 1, cursor).pipe(withKeyring);
      const continued = readVerifiedDiscoveryPage(continuation.verifiedPage);
      expect(continued.continuation).toBe(true);
      expect(continued.page.next).toBeUndefined();
      expect(continued.completeInput).toBeUndefined();
      const limited = yield* read(limitedProvider, 24);
      const limitedObservation = readVerifiedDiscoveryPage(limited.verifiedPage);
      const limitedBinding = Option.getOrThrow(Option.fromUndefinedOr(limitedObservation.completeInput));
      expect(limitedObservation.page.total).toBeUndefined();
      expect(limitedObservation.page.next).toBeUndefined();
      expect(limitedObservation.page.hits).toHaveLength(1);
      expect(limitedProvider.requests[0]?.include.total).toBe(true);
      const terminal = yield* read(standard, 24);
      const terminalBinding = Option.getOrThrow(
        Option.fromUndefinedOr(readVerifiedDiscoveryPage(terminal.verifiedPage).completeInput),
      );
      const firstSteps = [...steps];
      const limitedSteps = [...limitedProvider.steps];
      const check = (page: typeof nonterminal, bound: typeof complete) => {
        const observed = readVerifiedDiscoveryPage(page.verifiedPage);
        const { members, reads } = corroborateBrandMembers(observed);
        expect(members).not.toEqual([]);
        return readListingClassification(page.verifiedPage, {
          allowsCategory: () => false,
          authority: {
            consumer: bound.request.consumer,
            reads,
            requestBinding: bound.request.requestBinding,
            tenantId: bound.request.tenantId,
          },
          budget: { depth: 2, durationMs: 100, fanout: 2, nodes: 5, reads: 2 },
          complete: bound,
          coreScopeId: Schema.decodeUnknownSync(CoreSearchStructuredScopeIdSchema)('1'),
          members,
          roots: members.map(({ ref }) => ref),
          scope: context.scope,
        });
      };
      expect(yield* check(terminal, terminalBinding)).toEqual({ categories: [], kind: 'available' });
      expect(yield* check(nonterminal, complete)).toEqual({ kind: 'unavailable' });
      expect(yield* check(continuation, complete)).toEqual({ kind: 'unavailable' });
      expect(yield* check(limited, limitedBinding)).toEqual({ kind: 'unavailable' });
      expect(steps.filter(({ kind }) => kind === 'call')).toEqual(firstSteps.filter(({ kind }) => kind === 'call'));
      expect(limitedProvider.steps).toEqual(limitedSteps);
      expect(limitedProvider.requests).toHaveLength(1);
      expect(requests).toHaveLength(4);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects stale listings and admits an empty Full Search without opening Core', () =>
    Effect.gen(function* checkRelease() {
      const { context, listingOptions, options, provide, requests, steps } = yield* fixture({ stale: true });
      expect(yield* provide(runFullSearch({ ...query, query: ' ' }, options, context))).toEqual({
        state: 'empty_query',
      });
      expect(requests).toEqual([]);
      expect(steps).toEqual([
        { input: { channel: tuple.channel, languageTag, storefrontAppId, tenantId }, kind: 'call', name: 'guest' },
      ]);
      expectUnavailable(
        yield* Effect.flip(
          provide(runProductListing(listing, { ...listingOptions, requestedMarketId: tuple.marketId }, context)),
        ),
      );
      expect(steps).toContainEqual({
        input: { channel: tuple.channel, languageTag, marketId: tuple.marketId, storefrontAppId, tenantId },
        kind: 'call',
        name: 'guest',
      });
    }).pipe(withStandInDatabaseClock),
  );
});

const captureTiming = () => {
  const entries: unknown[] = [];
  const logger = Logger.make((options) => {
    const { annotations } = Logger.formatStructured.log(options);
    if ('totalMillis' in annotations && 'operation' in annotations) {
      entries.push(annotations);
    }
  });
  return { entries, record: Effect.provideService(Logger.CurrentLoggers, new Set([logger])) };
};

/** `count` public pages titled `Table guide NN` from `first` on; none names a Product. */
const tableGuides = (first: number, count: number): readonly PublishedPage[] =>
  Array.from({ length: count }, (_, index) => {
    const number = String(first + index).padStart(2, '0');
    return { title: `Table guide ${number}`, useKey: `guide-${number}` };
  });
/** A published page whose title unit names one Product. */
const naming = (title: string, useKey: string, productId: string): PublishedPage => ({
  productIds: [productId],
  title,
  useKey,
});

describe('storefront fast path', () => {
  const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
  const groupStates = {
    ...commerceSearchCapabilityStates,
    'catalog.category-public': installed,
    'content.publication': installed,
  };
  const generic = { search: () => Effect.die('generic search'), searchPage: () => Effect.die('generic search') };
  type Selected = Effect.Success<ReturnType<typeof fixture>>;
  const operations = {
    full: (selected: Selected) => runFullSearch(query, selected.options, selected.context),
    listing: (selected: Selected) => runProductListing(query, selected.listingOptions, selected.context),
    suggestions: (selected: Selected) => runSuggestions(query, selected.options, selected.context),
  };
  type Operation = (typeof operations)[keyof typeof operations];
  const answer = (selected: Selected, operation: Operation, memo?: Effect.Success<typeof StorefrontFastPathMemo>) => {
    const read = selected.provide(operation(selected)).pipe(Effect.provideService(CoreSearchQueryRuntime, generic));
    return Effect.exit(memo === undefined ? read : read.pipe(Effect.provideService(StorefrontFastPathMemo, memo)));
  };
  const makeMemo = Layer.build(StorefrontFastPathMemoLive).pipe(Effect.map(Context.get(StorefrontFastPathMemo)));
  const scenarios = {
    catchingUp: { catchUp: [id('5')] },
    current: {},
    policyMoved: { policyEpoch: '2' },
    stale: { stale: true },
  } as const;

  it.effect('refuses an enabled semantic policy before releasing lexical-only results or counts', () =>
    Effect.gen(function* checkSemanticPolicy() {
      for (const membershipMode of ['EXPAND', 'RANK_ONLY'] as const) {
        const selected = yield* fixture({
          patch: { autocompleteLimits: { products: 0 }, membershipMode, semanticEnabled: true },
          states: { ...groupStates, 'semantic.rerank': installed, 'semantic.text-embedding': installed },
        });
        const memo = yield* makeMemo;
        for (const operation of Object.values(operations)) {
          for (const cache of [undefined, memo]) {
            const result = yield* answer(selected, operation, cache);
            expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
          }
        }
        expect(selected.requests).toHaveLength(0);
      }
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('answers exactly what the full release check answers, on the same fixtures', () =>
    Effect.forEach(
      Object.entries(scenarios),
      ([scenario, options]) =>
        Effect.forEach(
          Object.entries(operations),
          ([name, operation]) =>
            Effect.gen(function* compare() {
              const full = yield* answer(
                yield* fixture({ ...options, patch: disabledOptions, states: groupStates }),
                operation,
              );
              const fast = yield* answer(
                yield* fixture({ ...options, patch: disabledOptions, states: groupStates }),
                operation,
                yield* makeMemo,
              );
              expect(Exit.isSuccess(fast), `${scenario} ${name}`).toBe(Exit.isSuccess(full));
              if (Exit.isSuccess(full) && Exit.isSuccess(fast)) {
                expect(fast.value, `${scenario} ${name}`).toEqual(full.value);
              }
              if (Exit.isFailure(full)) {
                expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(fast)));
              }
            }),
          { discard: true },
        ),
      { discard: true },
    ).pipe(withKeyring, withStandInDatabaseClock),
  );

  /** The Guest's answer over a real Content unit of `pages`, its events and how many Core reads it made. */
  const answerOver = Effect.fnUntraced(function* answerOver(
    pages: readonly PublishedPage[],
    operation: Operation,
    fast: boolean,
    scenario: Omit<NonNullable<Parameters<typeof fixture>[0]>, 'contentPages' | 'states'> = {},
  ) {
    const selected = yield* fixture({ ...scenario, contentPages: pages, states: groupStates });
    const exit = yield* answer(selected, operation, fast ? yield* makeMemo : undefined);
    return { events: selected.events, exit, reads: selected.requests.length };
  });

  it.effect('a Content page naming a Product outside the Guest lane leaves no gap on the fast and the full path', () =>
    Effect.gen(function* guestContent() {
      // More public pages than Full Search's 24 Content hits, so a page that took a slot would push one out.
      const publicPages = tableGuides(1, 25);
      // `id('9')` is in no generation this Guest is served; `id('4')` is the lane's `Table 0`.
      const hidden = naming('Table', 'hidden-table', id('9'));
      const shown = naming('Table', 'shown-table', id('4'));
      for (const operation of [operations.full, operations.suggestions]) {
        for (const fast of [false, true]) {
          const withPage = yield* answerOver([hidden, ...publicPages], operation, fast);
          const without = yield* answerOver(publicPages, operation, fast);
          expect(Exit.isSuccess(withPage.exit)).toBe(true);
          expect(withPage.exit).toStrictEqual(without.exit);
          // The memoized read took the fast path: it fenced the lane in one statement.
          expect(withPage.events.includes('fence')).toBe(fast);
          // Core withheld the page inside its one read: nothing was dropped after it, so nothing was read again.
          expect([withPage.reads, without.reads]).toEqual([1, 1]);
          // A page naming a Product the Guest is served is the first Content hit on either path.
          const allowed = yield* answerOver([shown, ...publicPages], operation, fast);
          expect(JSON.stringify(allowed.exit)).toContain('shown-table');
        }
      }
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('a page naming a Product withdrawn live leaves no gap: the group is read again without it', () =>
    Effect.gen(function* liveWithdrawal() {
      // `id('4')` is the lane's `Table 0`, so Core's sealed read keeps the page and the live release check drops it
      // after the read: Assortment's moved policy withholds it from the Guest now, or Catalog withdrew it and the lane
      // has not caught up. Full Search reads 24 Content rows, so the dropped page left no spare row behind it.
      const withdrawn = naming('Table', 'withdrawn-table', id('4'));
      const publicPages = tableGuides(1, 25);
      const live = [{ liveDecision: { withholds: [id('4')] }, policyEpoch: '2' }, { catchUp: [id('4')] }] as const;
      for (const scenario of live) {
        for (const operation of [operations.full, operations.suggestions]) {
          for (const fast of [false, true]) {
            const withPage = yield* answerOver([withdrawn, ...publicPages], operation, fast, scenario);
            const without = yield* answerOver(publicPages, operation, fast, scenario);
            expect(Exit.isSuccess(withPage.exit)).toBe(true);
            expect(withPage.exit).toStrictEqual(without.exit);
            expect(JSON.stringify(withPage.exit)).not.toContain('withdrawn-table');
            expect(withPage.events.includes('fence')).toBe(fast);
            // The drop emptied a slot of a full read: one more read beside the same publication withheld the Product.
            expect([withPage.reads, without.reads]).toEqual([2, 1]);
          }
        }
      }
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('a third withdrawn page after two refills answers the catch-up outcome, never a complete group', () =>
    Effect.gen(function* refillBound() {
      // Each withdrawn page surfaces only once the one before it is withheld: the first read meets `Table` (Table 0),
      // the first refill `Table guide 24` (Table 1), the second `Table guide 25` (Table 2). No third refill runs.
      const withdrawn = [
        naming('Table', 'withdrawn-0', id('4')),
        naming('Table guide 24', 'withdrawn-1', id('5')),
        naming('Table guide 25', 'withdrawn-2', id('6')),
      ];
      const publicPages = [...tableGuides(1, 23), ...tableGuides(26, 2)];
      const scenario = {
        liveDecision: { withholds: [id('4'), id('5'), id('6')] },
        policyEpoch: '2',
        productIndexes: [0, 1, 2, 3],
      } as const;
      for (const fast of [false, true]) {
        const withPage = yield* answerOver([...withdrawn, ...publicPages], operations.full, fast, scenario);
        const without = yield* answerOver(publicPages, operations.full, fast, scenario);
        const answered = yield* withPage.exit;
        const complete = yield* without.exit;
        expect(withPage.reads).toBe(1 + LIVE_REFILL_READS);
        // The answer says it is catching up: no total and no next page. Its Content hits are the verified prefix of
        // the answer without the withdrawn pages, one short of it, and name none of them.
        expect(answered).toMatchObject({ products: { hits: [{ title: 'Table 3' }] }, state: 'results' });
        expect(answered).not.toHaveProperty('products.total');
        expect(answered).not.toHaveProperty('products.next');
        const [shortHits, completeHits] = [answered, complete].map((result) =>
          result.state === 'results' && 'content' in result && result.content.state === 'ready'
            ? result.content.hits
            : [],
        );
        expect(completeHits).toHaveLength(24);
        expect(shortHits).toStrictEqual(completeHits?.slice(0, 23));
        expect(JSON.stringify(answered)).not.toContain('withdrawn-');
      }
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('a query with nothing withdrawn reads Core once and asks the owners what it asked before', () =>
    Effect.gen(function* plainCost() {
      for (const operation of [operations.full, operations.suggestions]) {
        for (const fast of [false, true]) {
          const plain = yield* answerOver(tableGuides(1, 25), operation, fast);
          expect(Exit.isSuccess(plain.exit)).toBe(true);
          expect(plain.reads).toBe(1);
          // One coverage check on the full path; the fast path admits its fresh memo and fences once. No named Product
          // is checked and no group is read again.
          const owners = plain.events.filter(
            (event) => event === 'page' || event === 'fence' || event.startsWith('call:'),
          );
          expect(owners).toEqual(fast ? ['call:guest', 'page', 'fence'] : ['page', 'call:coverage']);
        }
      }
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('names an implicitly disabled Full Search group and disabled Products on the Guest timing record', () =>
    Effect.gen(function* implicitGroupRefusals() {
      const cases = [
        ['GroupDisabledImplicitly', { categories: false }],
        ['ProductsDisabled', { products: false }],
      ] as const;
      for (const [tag, patch] of cases) {
        const selected = yield* fixture({ states: groupStates });
        const memo = yield* makeMemo;
        const read = () =>
          selected
            .provide(runFullSearch(query, selected.options, selected.context))
            .pipe(Effect.provideService(StorefrontFastPathMemo, memo));
        expect(yield* read()).toMatchObject({ state: 'results' });
        yield* Ref.update(memo, (memos) => ({
          ...memos,
          lanes: new Map(
            [...memos.lanes].map(
              ([key, lane]) =>
                [key, { ...lane, configuration: withFullSearchOptions(lane.configuration, patch) }] as const,
            ),
          ),
        }));
        const observed = yield* observeGuestRefusal(read());
        expect(observed.refusal).toBe(tag);
        expect(observed.failure).toEqual(unavailableCoreQuery());
      }
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('a revoked first Product takes no slot on any one-hit surface', () =>
    Effect.gen(function* compareFirstPages() {
      const read = Effect.fnUntraced(function* read(productIndexes: readonly number[]) {
        const { context, listingOptions, options, provide } = yield* fixture({
          catchUp: [id('4')],
          patch: { autocompleteLimits: { categories: 0, content: 0, products: 1 } },
          productIndexes,
        });
        return [
          yield* provide(runProductListing(listing, listingOptions, context)),
          yield* provide(runFullSearch({ ...query, pageSize: 1 }, options, context)),
          yield* provide(runSuggestions(query, options, context)),
        ];
      });
      const visible = yield* read([1]);
      const hits = [expect.objectContaining({ title: 'Table 1' })];
      expect(visible).toMatchObject([
        { products: { hits } },
        { products: { hits } },
        { groups: [{ group: 'PRODUCTS', hits }] },
      ]);
      expect(yield* read([0, 1])).toEqual(visible);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('stops after two rejected refills without claiming completeness or an outage', () =>
    Effect.gen(function* boundedRefill() {
      const { context, listingOptions, provide, requests } = yield* fixture({
        catchUp: [id('4'), id('5'), id('6')],
        productIndexes: [0, 1, 2, 3],
      });
      const result = yield* provide(runProductListing(listing, listingOptions, context));
      expect(requests.map(({ pageSize }) => pageSize)).toEqual([1, 1, 1]);
      expect(result).toHaveProperty('products', { hits: [] });
      expect(result).toHaveProperty('facets', { state: 'unavailable' });
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('fences the kept hits again with their refill, so a Product withdrawn in between is not served', () =>
    Effect.gen(function* withdrawBeforeRefill() {
      const selected = yield* fixture({ catchUp: [id('4')], productIndexes: [0, 1, 2] });
      selected.nextFence.pause = Effect.sync(() => {
        selected.catalogState.catchUp = [id('4'), id('5')];
      });
      const full = () => runFullSearch({ ...query, pageSize: 2 }, selected.options, selected.context);
      const result = yield* yield* answer(selected, full, yield* makeMemo);
      expect(result).toMatchObject({ products: { hits: [{ title: 'Table 2' }] }, state: 'results' });
      expect(selected.requests.map(({ pageSize }) => pageSize)).toEqual([2, 1]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('restarts, never answering an invalid query, when Core moves between a first page and its refill', () =>
    Effect.gen(function* moveBeforeRefill() {
      const selected = yield* fixture({ catchUp: [id('4')] });
      selected.nextFence.pause = Effect.gen(function* catchUpCommits() {
        yield* selected.replaceGeneration;
        selected.serving.sealRevision = 2n;
      }).pipe(Effect.orDie);
      const listed = () => runProductListing(listing, selected.listingOptions, selected.context);
      const result = yield* yield* answer(selected, listed, yield* makeMemo);
      expect(result).toMatchObject({ products: { hits: [{ title: 'Table 2' }] }, state: 'results' });
      expect(selected.requests.map(({ after }) => after === undefined)).toEqual([true, false, true]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('refills all three suggestion groups in released order on both serving paths', () =>
    Effect.forEach(
      ['fast', 'coverage'],
      (path) =>
        Effect.gen(function* refillGroups() {
          const selected = yield* fixture({
            patch: { autocompleteLimits: { categories: 2, content: 2, products: 2 } },
            productIndexes: [0, 1, 2],
            states: groupStates,
          });
          const memo = path === 'fast' ? yield* makeMemo : undefined;
          const { catalogState } = selected;
          catalogState.categories = ['2', '3', '4'].map(categoryHit);
          catalogState.content = ['First', 'Second', 'Third'].map(articleHit);
          catalogState.ownerCategories = catalogState.categories.slice(1);
          catalogState.ownerContent = catalogState.content.slice(1);
          catalogState.catchUp = [id('4')];
          const hits = [expect.objectContaining({ title: 'Table 1' }), expect.objectContaining({ title: 'Table 2' })];
          expect(yield* yield* answer(selected, operations.full, memo)).toMatchObject({ products: { hits } });
          expect(yield* yield* answer(selected, operations.suggestions, memo)).toEqual({
            groups: [
              { group: 'PRODUCTS', hits },
              { group: 'CATEGORIES', hits: catalogState.ownerCategories },
              { group: 'CONTENT', hits: catalogState.ownerContent },
            ],
            state: 'suggestions',
          });
        }),
      { discard: true },
    ).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('answers an undisclosed SKU or package GTIN exactly like an unknown code', () =>
    Effect.gen(function* hiddenCodes() {
      const { context, listingOptions, options, provide } = yield* fixture({
        liveDecision: { withholds: [id('4')] },
        policyEpoch: '2',
        withVariants: true,
      });
      const read = Effect.fnUntraced(function* read(code: string) {
        const request = { languageTag, query: code };
        return [
          yield* provide(runProductListing({ ...listing, ...request }, listingOptions, context)),
          yield* provide(runFullSearch(request, options, context)),
          yield* provide(runSuggestions(request, options, context)),
        ];
      });
      const unknown = yield* read('NOPE-99');
      const sku = 'RED-01';
      const hidden = [yield* read(sku), yield* read(packageGtin)];
      expect(hidden).toEqual([unknown, unknown]);
      const payload = JSON.stringify(hidden);
      expect(payload).not.toContain(id('4'));
      expect(payload).not.toContain(sku);
      expect(payload).not.toContain(packageGtin);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('serves all three maximum suggestion quotas together in configured order', () =>
    Effect.gen(function* maximumSuggestions() {
      const productIndexes = Array.from({ length: 25 }, (_, index) => index);
      const { catalogState, context, options, provide } = yield* fixture({
        patch: { autocompleteLimits: SUGGESTION_LIMIT_MAXIMA, groupOrder: ['CONTENT', 'CATEGORIES', 'PRODUCTS'] },
        productIndexes,
        states: groupStates,
      });
      catalogState.categories = productIndexes.map((index) => categoryHit(String(index + 1)));
      catalogState.content = productIndexes.map((index) => articleHit(`Article ${index}`, index));
      const result = yield* provide(runSuggestions(query, options, context));
      expect(result).toEqual({
        groups: [
          { group: 'CONTENT', hits: catalogState.content.slice(0, 24) },
          { group: 'CATEGORIES', hits: catalogState.categories.slice(0, 24) },
          { group: 'PRODUCTS', hits: expect.any(Array) },
        ],
        state: 'suggestions',
      });
      expect(result.state === 'suggestions' && result.groups.map(({ hits }) => hits.length)).toEqual([24, 24, 24]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('drops the Products of an unapplied Catalog change and answers the rest while catching up', () =>
    Effect.forEach(
      ['fast', 'coverage'],
      (path) =>
        Effect.gen(function* checkCatchUp() {
          const selected = yield* fixture({ states: groupStates });
          const memo = path === 'fast' ? yield* makeMemo : undefined;
          const { catalogState, context, listingOptions, options } = selected;
          const products = () =>
            answer(selected, () => runProductListing({ ...listing, pageSize: 2 }, listingOptions, context), memo);
          const full = () => answer(selected, () => runFullSearch(query, { ...options, total: true }, context), memo);
          const suggestions = () => answer(selected, () => runSuggestions(query, options, context), memo);
          const retained = categoryHit('2');
          const removed = categoryHit('3');
          catalogState.categories = [retained, removed];
          const before = yield* yield* products();
          expect(before).toMatchObject({
            facets: {
              groups: [{ values: expect.arrayContaining([{ count: 1, value: removed.identity }]) }],
              state: 'ready',
            },
            products: { total: { kind: 'exact', value: 2 } },
          });
          expect(yield* yield* full()).toMatchObject({
            categories: { hits: [retained, removed], state: 'ready' },
            products: { total: { value: 2 } },
          });
          expect(yield* yield* suggestions()).toMatchObject({
            groups: expect.arrayContaining([{ group: 'CATEGORIES', hits: [retained, removed] }]),
          });

          const initialFences = selected.fenceStatements.length;
          // Withdraw Category 3, which only Table 1 belongs to. Keep the same lane and warm memo.
          catalogState.categories = [retained];
          catalogState.catchUp = [id('5')];
          const remaining = [expect.objectContaining({ title: 'Table 0' })];
          const page = yield* yield* products();
          expect(page).toMatchObject({ products: { hits: remaining }, state: 'results' });
          expect(page).toHaveProperty('facets', { state: 'unavailable' });
          expect(page).not.toHaveProperty('products.total');
          const search = yield* yield* full();
          expect(search).toMatchObject({
            categories: { hits: [retained], state: 'ready' },
            products: { hits: remaining },
            state: 'results',
          });
          expect(search).not.toHaveProperty('products.total');
          expect(yield* yield* suggestions()).toEqual({
            groups: [
              { group: 'PRODUCTS', hits: remaining },
              { group: 'CATEGORIES', hits: [retained] },
              { group: 'CONTENT', hits: [] },
            ],
            state: 'suggestions',
          });
          const both = { productIds: [id('4'), id('5')], sourceEpoch: '2' };
          expect(selected.fenceStatements.slice(initialFences)).toEqual(path === 'fast' ? [both, both, both] : []);
        }),
      { discard: true },
    ).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect.each([
    ['fast', 'listing'],
    ['fast', 'full'],
    ['coverage', 'listing'],
    ['coverage', 'full'],
  ] as const)('hides an off-page Catalog impact and restarts a pre-catch-up cursor (%s %s)', ([path, operation]) =>
    Effect.gen(function* checkContinuation() {
      const selected = yield* fixture({ states: groupStates });
      const memo = path === 'fast' ? yield* makeMemo : undefined;
      const { context, listingOptions, options } = selected;
      const read = (cursor?: string) => {
        const page = cursor === undefined ? { pageSize: 1 } : { cursor, pageSize: 1 };
        return answer(
          selected,
          () =>
            operation === 'listing'
              ? runProductListing({ ...listing, ...page }, listingOptions, context)
              : runFullSearch({ ...query, ...page }, { ...options, total: true }, context),
          memo,
        );
      };
      const first = yield* yield* read();
      const safe = [expect.objectContaining({ title: 'Table 0' })];
      expect(first).toMatchObject({ products: { hits: safe, total: { value: 2 } } });
      const cursor = Option.getOrThrow(Option.fromUndefinedOr('products' in first ? first.products.next : undefined));
      expect(yield* yield* read(cursor)).toMatchObject({ products: { hits: [{ title: 'Table 1' }] } });

      // Only page two changed. An empty rejection list on page one cannot authorize a count or a next page.
      selected.catalogState.catchUp = [id('5')];
      const page = yield* yield* read();
      expect(page).toMatchObject({ products: { hits: safe }, state: 'results' });
      expect(page).not.toHaveProperty('products.total');
      if (operation === 'listing') {
        expect(page).toHaveProperty('facets', { state: 'unavailable' });
      }
      const continuation = yield* yield* read(cursor);
      expect({ continuation, hasNext: 'products' in page && 'next' in page.products }).toEqual({
        continuation: { state: 'restart_required' },
        hasNext: false,
      });
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('re-reads Content on a continuation and never releases Content withdrawn after the first page', () =>
    Effect.gen(function* checkWithdrawnContent() {
      const selected = yield* fixture({ states: groupStates });
      const { catalogState, context, options } = selected;
      const contentId = id('3');
      const content = yield* Schema.decodeUnknownEffect(CommerceSearchContentHitSchema)({
        identity: {
          contentRef: {
            moduleId: 'commerce.content',
            resourceId: contentId,
            resourceType: 'commerce.content.content',
            tenantId,
          },
          kind: 'content',
          language: languageTag,
          pageUse: 'about',
          publicationRevision: '1',
          publicationScope: { kind: 'TENANT' },
          representationId: 'page',
        },
        title: 'Table guide',
      });
      catalogState.content = [content];
      const first = yield* selected.provide(
        runFullSearch({ ...query, pageSize: 1 }, { ...options, total: true }, context),
      );
      expect(first).toMatchObject({
        content: { hits: [content], state: 'ready' },
        products: { hits: [expect.objectContaining({ title: 'Table 0' })], total: { kind: 'exact', value: 2 } },
        state: 'results',
      });
      if (first.state !== 'results') {
        yield* Effect.die('Expected a continuable Full Search page');
        return;
      }
      const cursor = first.products.next;
      if (cursor === undefined) {
        yield* Effect.die('Expected a Full Search continuation');
        return;
      }

      // Content withdraws the page between the two requests; the continuation re-reads its owner, never the cursor.
      catalogState.content = [];
      const second = yield* selected.provide(
        runFullSearch({ ...query, cursor, pageSize: 1 }, { ...options, total: true }, context),
      );
      expect(second).toMatchObject({
        content: { hits: [], state: 'ready' },
        products: { hits: [expect.objectContaining({ title: 'Table 1' })], total: { kind: 'exact', value: 2 } },
        state: 'results',
      });
      expect(second).not.toHaveProperty('products.next');
      expect(catalogState.contentReads).toBe(2);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  /*
   * Hop gate (P-8 as amended 2026-12-11), deterministic: the recording stand-in counts the owner calls and the Search
   * transactions of a request; Core's page runs in its own snapshot outside them. Warm, a storefront read makes no
   * owner call (so no mint), one Core page and ONE Search transaction with ONE fence statement, and writes no
   * evidence. The governed opener of that transaction and the Core page statements are counted at the PostgreSQL wire
   * by `packages/core-runtime/tests/unit/search-hop-gates.test.ts`.
   */
  it.effect('serves a warm storefront read with one Core page, one fence transaction and no owner call', () =>
    Effect.forEach(
      Object.entries(operations),
      ([name, operation]) =>
        Effect.gen(function* measureFastPath() {
          const selected = yield* fixture({ patch: disabledOptions, states: groupStates });
          const memo = yield* makeMemo;
          const cold = yield* recordSearchCost(
            selected
              .provide(operation(selected))
              .pipe(
                Effect.provideService(CoreSearchQueryRuntime, generic),
                Effect.provideService(StorefrontFastPathMemo, memo),
              ),
          );
          yield* cold.exit;
          const coldEvents = selected.events.splice(0);
          const coldBegins = selected.steps.filter(({ kind }) => kind === 'begin').length;
          const warm = yield* recordSearchCost(
            selected
              .provide(operation(selected))
              .pipe(
                Effect.provideService(CoreSearchQueryRuntime, generic),
                Effect.provideService(StorefrontFastPathMemo, memo),
              ),
          );
          yield* warm.exit;
          const ledger = ({ mints, ownerCalls, ownerCallTargets }: typeof warm.ledger) => ({
            mints,
            ownerCalls,
            ownerCallTargets,
          });
          expect({
            cold: {
              begins: coldBegins,
              events: coldEvents,
              ledger: ledger(cold.ledger),
            },
            name,
            warm: {
              begins: selected.steps.filter(({ kind }) => kind === 'begin').length - coldBegins,
              events: selected.events,
              ledger: ledger(warm.ledger),
            },
          }).toEqual({
            // Cold: the three owner generations, then one Guest admission (the only owner hop), the lane, the page
            // and the fence.
            cold: {
              begins: 3,
              events: ['generations', 'call:guest', 'lane', 'page', 'fence'],
              ledger: { mints: 0, ownerCalls: 1, ownerCallTargets: [{ count: 1, key: 'guest' }] },
            },
            name,
            warm: {
              begins: 1,
              events: ['page', 'fence'],
              ledger: { mints: 0, ownerCalls: 0, ownerCallTargets: [] },
            },
          });
        }),
      { discard: true },
    ).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('times the deferred Guest call when missing generations and stale coverage prevent reuse', () =>
    Effect.gen(function* deferredTiming() {
      const selected = yield* fixture({ stale: true });
      selected.nextGenerationRead.missing = true;
      selected.nextGenerationRead.delayMs = 5;
      selected.guestAnswer.delayMs = 11;
      const { entries, record } = captureTiming();
      const result = yield* answer(selected, operations.listing, yield* makeMemo).pipe(
        withGuestTiming(selected.context.scope, 'listing'),
        record,
      );
      expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
      expect(selected.events.filter((event) => event.startsWith('call:'))).toEqual(['call:coverage', 'call:guest']);
      expect(entries).toMatchObject([
        { admissionCalls: 2, admissionMillis: 16, generationsMillis: 5, guestContextMillis: 11, operation: 'listing' },
      ]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('times Guest admission and lane only on the cold request, but page and release on both', () =>
    Effect.gen(function* guestTiming() {
      const selected = yield* fixture({ patch: disabledOptions, states: groupStates });
      const memo = yield* makeMemo;
      const { entries, record } = captureTiming();
      const read = () =>
        answer(selected, operations.full, memo).pipe(withGuestTiming(selected.context.scope, 'full'), record);
      selected.nextGenerationRead.delayMs = 7;
      selected.guestAnswer.delayMs = 13;
      const cold = yield* yield* read();
      const warm = yield* yield* read();
      const shared = {
        correlationId: id('f'),
        operation: 'full',
        pageCalls: 1,
        pageMillis: expect.any(Number),
        releaseCalls: 1,
        releaseMillis: expect.any(Number),
        totalMillis: expect.any(Number),
      };
      expect(entries).toStrictEqual([
        {
          ...shared,
          admissionCalls: 1,
          admissionMillis: 20,
          generationsMillis: 7,
          guestContextMillis: 13,
          laneMillis: expect.any(Number),
        },
        shared,
      ]);
      expect(JSON.stringify([cold, warm])).not.toMatch(
        /(?:admission|page|release)Calls|(?:admission|generations|guestContext|lane|links|memoWait|page|publication|recheck|release|total)Millis/u,
      );
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect(
    'decides the page live with Assortment when its policy moved past the seal, dropping what it withholds',
    () =>
      Effect.gen(function* checkLiveDecision() {
        const moved = yield* fixture({ liveDecision: { withholds: [id('5')] }, policyEpoch: '2' });
        const answered = yield* yield* answer(moved, operations.listing, yield* makeMemo);
        expect('products' in answered ? titlesOf(answered.products.hits) : []).toEqual(['Table 0']);
        // Only a successful live owner decision needs a second fence before release, not a coverage call.
        expect(moved.events).toEqual(['generations', 'call:guest', 'lane', 'page', 'fence', 'call:decideNow', 'fence']);
      }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('hides a Product withdrawn by Catalog while live Assortment admits the entire page', () =>
    Effect.gen(function* withdrawDuringDecision() {
      const selected = yield* fixture({ liveDecision: 'admits-all', policyEpoch: '2' });
      selected.catalogState.withdrawProductDuringVerification = id('5');
      const result = yield* yield* answer(
        selected,
        () => runProductListing({ ...listing, pageSize: 2 }, selected.listingOptions, selected.context),
        yield* makeMemo,
      );
      // The changed source epoch must restart the whole page, not reuse the original Catalog observation.
      expect(selected.events.slice(0, 7)).toEqual([
        'generations',
        'call:guest',
        'lane',
        'page',
        'fence',
        'call:decideNow',
        'fence',
      ]);
      expect(selected.requests).toHaveLength(2);
      expect(result).toMatchObject({
        facets: { state: 'unavailable' },
        products: { hits: [expect.objectContaining({ title: 'Table 0' })] },
        state: 'results',
      });
      expect(result).not.toHaveProperty('products.total');
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('drops the exact Variant suggestion when Catalog withdraws its Product during live admission', () =>
    Effect.gen(function* withdrawExactVariant() {
      const selected = yield* fixture({
        liveDecision: 'admits-all',
        patch: disabledOptions,
        policyEpoch: '2',
        withVariants: true,
      });
      const memo = yield* makeMemo;
      const request = { languageTag, query: 'RED-01' };
      const read = () => answer(selected, () => runSuggestions(request, selected.options, selected.context), memo);
      const hit = {
        exactTarget: publicRedTarget,
        identity: { kind: 'product', productRef: catalogRef('product', '4') },
        matchReasons: [{ codeKind: 'sku', kind: 'current_code', target: publicRedTarget }],
        title: 'Table 0',
      };
      const expected = { groups: [{ group: 'PRODUCTS', hits: [hit] }], state: 'suggestions' };
      expect(yield* yield* read()).toEqual(expected);
      // The withdrawal must remove a hit that also survives a warm read of this memo.
      expect(yield* yield* read()).toEqual(expected);

      const start = selected.events.length;
      selected.catalogState.withdrawProductDuringVerification = id('4');
      const result = yield* yield* read();
      expect(selected.events.slice(start)).toContain('call:decideNow');
      expect(result).toEqual({ groups: [{ group: 'PRODUCTS', hits: [] }], state: 'suggestions' });
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect.each(['fast', 'coverage', 'live'] as const)(
    'does not serve a Category withdrawn during Product verification (%s)',
    (path) =>
      Effect.gen(function* withdrawInFlight() {
        for (const kind of ['full', 'suggestions']) {
          const selected = yield* fixture({ policyEpoch: path === 'live' ? '2' : '1', states: groupStates });
          const { catalogState, context, options } = selected;
          catalogState.categories = [categoryHit('3')];
          catalogState.withdrawProductDuringVerification = id('5');
          const memo = path === 'coverage' ? undefined : yield* makeMemo;
          if (kind === 'full') {
            const result = yield* yield* answer(selected, () => runFullSearch(query, options, context), memo);
            expect(result).toMatchObject({ categories: { hits: [], state: 'ready' } });
          } else {
            const result = yield* yield* answer(selected, () => runSuggestions(query, options, context), memo);
            expect(result).toMatchObject({ groups: expect.arrayContaining([{ group: 'CATEGORIES', hits: [] }]) });
          }
          expect(catalogState.categories).toEqual([]);
          if (path === 'live') {
            expect(catalogState).toMatchObject({ categoryReads: 1, contentReads: 1 });
          }
        }
      }).pipe(withKeyring, withStandInDatabaseClock),
  );

  for (const kind of ['full', 'suggestions', 'optional'] as const) {
    const patch = kind === 'optional' ? { autocompleteLimits: { products: 0 } } : {};
    const run = ({ context, options }: Selected) =>
      kind === 'full' ? runFullSearch(query, options, context) : runSuggestions(query, options, context);
    it.effect(`restarts ${kind} before dispatching owners when coverage overlaps a same-lane reseal`, () =>
      Effect.gen(function* resealDuringCoverage() {
        const selected = yield* fixture({ patch, resealDuringCoverage: true, states: groupStates });
        yield* yield* answer(selected, () => run(selected));
        expect(selected.events.filter((event) => event === 'call:coverage')).toHaveLength(2);
        expect(selected.catalogState).toMatchObject({ categoryReads: 1, contentReads: 1 });
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
    it.effect(`skips ${kind} owners when the fence withdraws a warm lane`, () =>
      Effect.gen(function* withdrawnWarmLane() {
        const selected = yield* fixture({ patch, states: groupStates });
        const memo = yield* makeMemo;
        const read = () => answer(selected, () => run(selected), memo);
        yield* yield* read();
        expect(selected.catalogState).toMatchObject({ categoryReads: 1, contentReads: 1 });
        selected.serving.withdrawn = true;
        const result = yield* read();
        expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
        expect(selected.localLaneReads.length).toBeGreaterThan(1);
        expect(selected.catalogState).toMatchObject({ categoryReads: 1, contentReads: 1 });
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
    it.effect.each(['fast', 'coverage'] as const)(
      `preserves a one-shot ${kind} owner check failure across a concurrent withdrawal (%s)`,
      (path) =>
        Effect.gen(function* failedOwner() {
          for (const defect of [false, true]) {
            const selected = yield* fixture({ patch, states: groupStates });
            selected.catalogState.withdrawDuringGroupRead = true;
            selected.catalogState.groupCheckFailures = [defect ? 'die' : 'fail'];
            const memo = path === 'fast' ? yield* makeMemo : undefined;
            const result = yield* answer(selected, () => run(selected), memo);
            if (defect) {
              if (path === 'coverage') {
                expect(Exit.hasDies(result)).toBe(true);
                expect(selected.groupQuestions).toHaveLength(1);
                expect(selected.catalogState.categoryReads).toBe(1);
              } else {
                expect(Exit.isSuccess(result)).toBe(true);
                expect(selected.groupQuestions).toHaveLength(2);
                expect(selected.catalogState).toMatchObject({ categoryReads: 2, contentReads: 2 });
              }
            } else {
              expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
              expect(selected.groupQuestions).toHaveLength(1);
              expect(selected.catalogState.categoryReads).toBe(1);
            }
          }
        }).pipe(withKeyring, withStandInDatabaseClock),
    );
    it.effect(`answers ${kind} unavailable and releases neither group when the keyed owner check fails`, () =>
      Effect.gen(function* failedCategory() {
        const selected = yield* fixture({ patch, states: groupStates });
        selected.catalogState.groupCheckFailures = ['fail'];
        const result = yield* answer(selected, () => run(selected), yield* makeMemo);
        expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
        expect(selected.catalogState.categoryReads).toBe(1);
        expect(selected.catalogState.contentReads).toBe(1);
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
    it.effect.each(['fast', 'coverage'] as const)(
      `does not dispatch ${kind} groups when Catalog coverage refuses release (%s)`,
      (path) =>
        Effect.gen(function* staleGroups() {
          const selected = yield* fixture({ patch, stale: true, states: groupStates });
          const { catalogState } = selected;
          const memo = path === 'fast' ? yield* makeMemo : undefined;
          const result = yield* answer(selected, () => run(selected), memo);
          expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
          expect(catalogState).toMatchObject({ categoryReads: 0, contentReads: 0 });
        }).pipe(withKeyring, withStandInDatabaseClock),
    );
    it.effect(`does not dispatch ${kind} groups on a stale fast admission`, () =>
      Effect.gen(function* staleAdmission() {
        const selected = yield* fixture({ patch, states: groupStates });
        const { catalogState } = selected;
        const memo = yield* makeMemo;
        const read = () => answer(selected, () => run(selected), memo);
        yield* yield* read();
        selected.ownerGenerations.registry = '2';
        selected.guestAnswer.denied = true;
        expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(yield* read())))).toBe(true);
        expect(catalogState).toMatchObject({ categoryReads: 1, contentReads: 1 });
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
    it.effect.each(['fast', 'coverage'] as const)(
      `propagates ${kind} owner check interruption even when a Category is withdrawn (%s)`,
      (path) =>
        Effect.gen(function* interruptedGroups() {
          for (const withdraw of [false, true]) {
            const selected = yield* fixture({ patch, states: groupStates });
            const { catalogState } = selected;
            catalogState.withdrawDuringGroupRead = withdraw;
            catalogState.groupCheckFailures = ['interrupt'];
            const memo = path === 'fast' ? yield* makeMemo : undefined;
            const result = yield* answer(selected, () => run(selected), memo);
            if (path === 'coverage') {
              expect(Exit.hasInterrupts(result)).toBe(true);
              expect(selected.groupQuestions).toHaveLength(1);
              expect(catalogState.categoryReads).toBe(1);
            } else {
              expect(Exit.isSuccess(result)).toBe(true);
              expect(selected.groupQuestions).toHaveLength(2);
              expect(catalogState).toMatchObject({ categoryReads: 2, contentReads: 2 });
            }
          }
        }).pipe(withKeyring, withStandInDatabaseClock),
    );
  }

  it.effect.each(['fast', 'coverage'] as const)(
    'retries optional-only suggestions inside the release transaction when a Category disappears (%s)',
    (path) =>
      Effect.gen(function* optionalOnly() {
        const selected = yield* fixture({ patch: { autocompleteLimits: { products: 0 } }, states: groupStates });
        const { catalogState, context, options } = selected;
        catalogState.categories = [categoryHit('3')];
        catalogState.withdrawDuringGroupRead = true;
        const memo = path === 'fast' ? yield* makeMemo : undefined;
        const result = yield* yield* answer(selected, () => runSuggestions(query, options, context), memo);
        expect(result).toEqual({
          groups: [
            { group: 'CATEGORIES', hits: [] },
            { group: 'CONTENT', hits: [] },
          ],
          state: 'suggestions',
        });
        expect(catalogState.categoryReads).toBe(1);
        expect(selected.requests.map(({ pageSize }) => pageSize)).toEqual([1]);
      }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect.each(['fast', 'coverage', 'live'] as const)(
    'restarts mixed Catalog snapshots when a Category disappears at the title read (%s)',
    (path) =>
      Effect.gen(function* withdrawAtTitleRead() {
        for (const kind of ['full', 'suggestions']) {
          const selected = yield* fixture({ policyEpoch: path === 'live' ? '2' : '1', states: groupStates });
          const { catalogState, context, options } = selected;
          catalogState.categories = [categoryHit('3')];
          catalogState.withdrawDuringGroupRead = true;
          const memo = path === 'coverage' ? undefined : yield* makeMemo;
          const remaining = [
            expect.objectContaining({ title: 'Table 0' }),
            expect.objectContaining({ title: 'Table 1' }),
          ];
          if (kind === 'full') {
            const result = yield* yield* answer(
              selected,
              () => runFullSearch(query, { ...options, total: true }, context),
              memo,
            );
            expect(result).toMatchObject({
              categories: { hits: [], state: 'ready' },
              products: { hits: remaining },
            });
            if (path !== 'live') {
              expect(result).toMatchObject({ products: { total: { kind: 'exact', value: 2 } } });
            }
            expect(result).not.toHaveProperty('products.nextCursor');
          } else {
            const result = yield* yield* answer(selected, () => runSuggestions(query, options, context), memo);
            expect(result).toMatchObject({
              groups: expect.arrayContaining([
                { group: 'PRODUCTS', hits: remaining },
                { group: 'CATEGORIES', hits: [] },
              ]),
            });
          }
        }
      }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('returns to coverage only when Catalog catch-up expires during group reads', () =>
    Effect.gen(function* catchUpDuringGroups() {
      for (const delay of [undefined, 1000]) {
        const selected = yield* fixture({ catchUp: [id('5')], states: groupStates });
        const { catalogState, context, events, options } = selected;
        catalogState.oldestImpactAt = DateTime.toEpochMillis(yield* DateTime.now) - 299_500;
        if (delay !== undefined) {
          catalogState.categoryDelayMs = delay;
        }
        const result = yield* answer(selected, () => runFullSearch(query, options, context), yield* makeMemo);
        expect(catalogState).toMatchObject({ categoryReads: 1, contentReads: 1 });
        expect(events).toContain('fence');
        if (delay === undefined) {
          expect(events).not.toContain('call:coverage');
          expect(yield* result).toMatchObject({ products: { hits: [{ title: 'Table 0' }] } });
        } else {
          expect(events).toContain('call:coverage');
          expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
        }
      }
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('stops a Storefront suspended while Assortment is deciding the page live', () =>
    Effect.gen(function* suspendInFlight() {
      const selected = yield* fixture({ policyEpoch: '2' });
      selected.guestAnswer.suspendDuringDecision = true;
      const result = yield* answer(selected, operations.listing, yield* makeMemo);
      expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(result)))).toBe(true);
      expect(selected.events.slice(-4)).toEqual(['call:decideNow', 'fence', 'generations', 'call:guest']);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  it.effect('takes the full path when Assortment decided at another generation than the fence observed', () =>
    Effect.gen(function* checkFallback() {
      const moved = yield* fixture({ liveDecision: 'other-generation', policyEpoch: '2' });
      yield* yield* answer(moved, operations.listing, yield* makeMemo);
      // The live decision is no answer for this page: the full path's coverage proof answers.
      expect(moved.events).toEqual([
        'generations',
        'call:guest',
        'lane',
        'page',
        'fence',
        'call:decideNow',
        'lane',
        'page',
        'call:coverage',
        'lane',
      ]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  const renewedBasis = `v1:${'b'.repeat(64)}`;
  for (const [reason, change] of [
    ['market', { marketId: 'outlet' }],
    ['basis', { basisKey: renewedBasis }],
    ['owner generation and slice', { basisKey: renewedBasis, marketId: 'outlet' }],
  ] as const) {
    it.effect(`releases only the new publication when Guest renewal changes ${reason}`, () =>
      Effect.gen(function* reloadRenewedLane() {
        const selected = yield* fixture();
        const memo = yield* makeMemo;
        const read = () => answer(selected, operations.listing, memo);
        expect(yield* yield* read()).toMatchObject({
          products: { hits: [{ title: 'Table 0' }, { title: 'Table 1' }] },
        });
        const movedAtFence = reason === 'owner generation and slice';
        if (movedAtFence) {
          selected.ownerGenerations.markets = '2';
        } else {
          yield* TestClock.adjust('56 seconds');
        }
        Object.assign(selected.guestAnswer, change);
        Object.assign(selected.serving, change, { sealRevision: 2n });
        selected.catalogState.catchUp = [id('5')];
        const start = selected.events.length;
        const renewed = { products: { hits: [{ title: 'Table 0' }] }, state: 'results' };
        expect(yield* yield* read()).toMatchObject(renewed);
        expect(yield* yield* read()).toMatchObject(renewed);
        const { marketId } = selected.guestAnswer;
        expect(selected.localLaneReads).toMatchObject([tuple, { ...tuple, marketId }]);
        const original = { laneId, marketId: tuple.marketId };
        expect(selected.fencedLanes).toEqual([
          original,
          ...(movedAtFence ? [original] : []),
          { laneId, marketId },
          { laneId, marketId },
        ]);
        expect(selected.events.slice(start)).toEqual([
          ...(movedAtFence ? ['page', 'fence'] : []),
          'generations',
          'call:guest',
          'lane',
          'page',
          'fence',
          'page',
          'fence',
        ]);
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
  }
  it.effect('renews a warm optional-only lane when Core replaces its generation', () =>
    Effect.gen(function* renewOptionalLane() {
      const selected = yield* fixture({ patch: { autocompleteLimits: { products: 0 } }, states: groupStates });
      const { context, options } = selected;
      const memo = yield* makeMemo;
      const read = () => answer(selected, () => runSuggestions(query, options, context), memo);
      yield* yield* read();
      yield* selected.replaceGeneration;
      selected.serving.sealRevision = 2n;
      expect(yield* yield* read()).toMatchObject({ state: 'suggestions' });
      expect(selected.catalogState).toMatchObject({ categoryReads: 2, contentReads: 2 });
      expect(selected.requests.map(({ pageSize }) => pageSize)).toEqual([1, 1, 1]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect(
    "reads both group pages under the request's one configuration, and nothing Core receives reaches a later request",
    () =>
      Effect.forEach(
        ['fast', 'cold'] as const,
        (path) =>
          Effect.gen(function* readsOneConfiguration() {
            const selected = yield* fixture({ states: groupStates });
            const memo = path === 'fast' ? yield* makeMemo : undefined;
            const suggest = () => runSuggestions(query, selected.options, selected.context);
            const first = yield* answer(selected, suggest, memo);
            const snapshot = structuredClone(selected.groupRequests.slice(0, 2));
            const [initial] = selected.groupRequests;
            if (initial === undefined) {
              yield* Effect.die('Expected two group page requests');
              return;
            }
            yield* Effect.ignore(
              Effect.try(() => Object.assign(initial.order, { classWeights: { A: 1, B: 1, C: 1, D: 1 } })),
            );
            yield* Effect.ignore(Effect.try(() => Object.assign(initial.lexical.request.policy, { prefix: false })));
            const second = yield* answer(selected, suggest, memo);
            expect(Exit.isSuccess(first), path).toBe(true);
            expect(second, path).toEqual(first);
            expect(selected.groupRequests, path).toHaveLength(4);
            expect(structuredClone(selected.groupRequests.slice(2, 4)), path).toEqual(snapshot);
            const [categories, content] = snapshot;
            expect(categories, path).toBeDefined();
            expect(content, path).toBeDefined();
            expect(categories?.binding, path).toBe(content?.binding);
            expect(categories?.order.classWeights, path).toEqual(content?.order.classWeights);
            expect(categories?.order.priorities, path).toEqual(content?.order.priorities);
          }).pipe(withKeyring),
        { discard: true },
      ).pipe(withStandInDatabaseClock),
  );
  it.effect('withholds warm Category-only suggestions when Catalog withdraws the hit during link confirmation', () =>
    Effect.gen(function* withdrawDuringConfirmation() {
      const selected = yield* fixture({
        catchUp: [id('5')],
        patch: { autocompleteLimits: { content: 0, products: 0 } },
        states: groupStates,
      });
      const { catalogState, options } = selected;
      const category = categoryHit('3');
      const categoryId = category.identity.categoryRef.resourceId;
      const reference = `category:${categoryId}`;
      catalogState.categories = [category];
      const memo = yield* makeMemo;
      const context = { ...selected.context, scope: admitScope(storefrontAppId, storefrontApplicationId) };
      const link = { state: 'available', url: 'https://shop.example.test/categories/table' } as const;
      const confirmations: boolean[] = [];
      const read = (withdraw: boolean) =>
        answer(
          selected,
          () =>
            withRelayedStorefrontLinks(
              context,
              languageTag,
              LINK_DEADLINES.suggestions,
            )((linked) => runSuggestions(query, options, linked)),
          memo,
        ).pipe(
          Effect.provideService(StorefrontAddressesLookupService, {
            confirm: ({ targets }) =>
              Effect.sync(() => {
                expect(targets).toEqual([{ reference, target: { categoryId, kind: 'PRODUCT_CATEGORY' } }]);
                selected.events.push('confirmed');
                confirmations.push(withdraw);
                if (withdraw) {
                  catalogState.categories = [];
                  // Both fences see the same Product impacts. Only the Catalog source epoch changes.
                  catalogState.catchUpEpoch = '4';
                }
                return new Map([[reference, link]]);
              }),
          }),
        );
      yield* yield* read(false);
      expect(yield* yield* read(false)).toMatchObject({
        groups: [{ group: 'CATEGORIES', hits: [{ ...category, link }] }],
        state: 'suggestions',
      });
      const start = selected.events.length;
      const result = yield* read(true);
      expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
      expect(selected.events.slice(start)).toEqual(['page', 'fence', 'confirmed', 'fence']);
      expect(confirmations).toEqual([false, false, true]);
      expect(selected.requests.map(({ pageSize }) => pageSize)).toEqual([1, 1, 1]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('withholds warm Content-only suggestions when the publication changes during link confirmation', () =>
    Effect.gen(function* republishDuringConfirmation() {
      const selected = yield* fixture({
        catchUp: [id('5')],
        patch: { autocompleteLimits: { categories: 0, products: 0 } },
        states: groupStates,
      });
      const { catalogState, events, options } = selected;
      const contentId = id('3');
      const publication = (publicationRevision: string) =>
        Schema.decodeUnknownSync(CommerceSearchContentHitSchema)({
          identity: {
            contentRef: {
              moduleId: 'commerce.content',
              resourceId: contentId,
              resourceType: 'commerce.content.content',
              tenantId,
            },
            kind: 'content',
            language: languageTag,
            pageUse: 'about',
            publicationRevision,
            publicationScope: { kind: 'TENANT' },
            representationId: 'page',
          },
          title: 'Table guide',
        });
      const hit = publication('1');
      catalogState.content = [hit];
      const memo = yield* makeMemo;
      const context = { ...selected.context, scope: admitScope(storefrontAppId, storefrontApplicationId) };
      yield* yield* answer(selected, () => runSuggestions(query, options, context), memo);
      const reference = `content:${contentId}/about/tenant`;
      const link = { state: 'available', url: 'https://shop.example.test/about' } as const;
      const read = (republish: boolean) =>
        answer(
          selected,
          () =>
            withRelayedStorefrontLinks(
              context,
              languageTag,
              LINK_DEADLINES.suggestions,
            )((linked) => runSuggestions(query, options, linked)),
          memo,
        ).pipe(
          Effect.provideService(StorefrontAddressesLookupService, {
            confirm: ({ targets }) =>
              Effect.sync(() => {
                expect(targets).toEqual([
                  { reference, target: { contentId, kind: 'CONTENT', scope: { kind: 'TENANT' }, useKey: 'about' } },
                ]);
                events.push('confirmed');
                if (republish) {
                  catalogState.content = [publication('2')];
                }
                return new Map([[reference, link]]);
              }),
          }),
        );
      const start = events.length;
      const reads = catalogState.contentReads;
      expect(yield* yield* read(false)).toMatchObject({
        groups: [{ group: 'CONTENT', hits: [{ ...hit, link }] }],
        state: 'suggestions',
      });
      expect(events.slice(start)).toEqual(['page', 'fence', 'confirmed', 'fence']);
      expect(catalogState.contentReads - reads).toBe(2);
      const next = events.length;
      const result = yield* read(true);
      expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
      expect(events.slice(next)).toEqual(['page', 'fence', 'confirmed', 'fence']);
      expect(catalogState.contentReads - reads).toBe(4);
      expect(selected.requests.map(({ pageSize }) => pageSize)).toEqual([1, 1, 1]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('keeps one warm fence only when the installed Registry consumer makes no contact', () =>
    Effect.gen(function* warmLinkedListing() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      const context = { ...selected.context, scope: admitScope(storefrontAppId, storefrontApplicationId) };
      const wire = registryNetwork([]);
      const linkedListing = () =>
        withRelayedStorefrontLinks(
          context,
          languageTag,
          LINK_DEADLINES.listing,
        )((linked) => runProductListing(query, selected.listingOptions, linked));
      const read = (keyTenant: string) =>
        Effect.gen(function* readLinks() {
          const links = yield* Layer.build(
            StorefrontAddressesLookupServiceLive.pipe(
              Layer.provide(
                searchConsumerCredentialLayer({
                  keys: [{ apiKey: Redacted.make('offline'), principalId, tenantId: keyTenant }],
                  shellUrl: 'https://shell.example.test',
                }),
              ),
            ),
          );
          return yield* answer(selected, linkedListing, memo).pipe(Effect.provideContext(links));
        }).pipe(wire.transport);
      const foreign = id('9');
      yield* yield* read(foreign);
      const start = selected.events.length;
      const hit = { link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } };
      const expected = { products: { hits: [hit, hit] }, state: 'results' };
      expect(yield* yield* read(foreign)).toMatchObject(expected);
      expect(selected.events.slice(start)).toEqual(['page', 'fence']);
      expect(wire.seen).toHaveLength(0);
      const attempted = selected.events.length;
      expect(yield* yield* read(tenantId)).toMatchObject(expected);
      expect(wire.seen).toHaveLength(1);
      expect(selected.events.slice(attempted)).toEqual(['page', 'fence', 'fence']);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('withholds the warm signed listing when Core moves during link confirmation before lane reseal', () =>
    Effect.gen(function* moveDuringConfirmation() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      const context = { ...selected.context, scope: admitScope(storefrontAppId, storefrontApplicationId) };
      const read = () =>
        answer(
          selected,
          () =>
            withRelayedStorefrontLinks(
              context,
              languageTag,
              LINK_DEADLINES.listing,
            )((linked) => runProductListing(query, selected.listingOptions, linked)),
          memo,
        );
      yield* yield* read();
      const start = selected.events.length;
      const result = yield* read().pipe(
        Effect.provideService(StorefrontAddressesLookupService, {
          confirm: () =>
            Effect.gen(function* confirm() {
              yield* selected.moveCoreBeforeReseal;
              selected.events.push('confirmed');
              return new Map();
            }),
        }),
      );
      expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
      expect(selected.events.slice(start)).toEqual(['page', 'fence', 'confirmed', 'fence']);
      const pin = { basis: selected.pageBases.at(-1), unit: selected.unit };
      expect(selected.generationPins.slice(-2)).toEqual([pin, pin]);
      expect(selected.serving.sealRevision).toBe(1n);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('withholds warm hits when Core moves after the page read but the original lane is still sealed', () =>
    Effect.gen(function* moveBeforeFence() {
      const selected = yield* fixture({ moveCoreAfterPage: 2 });
      const memo = yield* makeMemo;
      const read = () => answer(selected, operations.listing, memo);
      expect(yield* yield* read()).toMatchObject({ products: { hits: [{ title: 'Table 0' }, { title: 'Table 1' }] } });

      const start = selected.events.length;
      const result = yield* read();
      expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
      expect(selected.events.slice(start, start + 3)).toEqual(['page', 'core-moved', 'fence']);
      expect(selected.generationPins[1]).toEqual({ basis: selected.pageBases[1], unit: selected.unit });
      expect(selected.serving.sealRevision).toBe(1n);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  for (const [status, scenario] of Object.entries({ CATCHING_UP: scenarios.catchingUp, CURRENT: scenarios.current })) {
    it.effect(`admits the signed registration with one ${status} coverage call and no Guest call`, () =>
      Effect.gen(function* admitRegistration() {
        const selected = yield* fixture(scenario);
        const result = yield* yield* answer(selected, () =>
          runProductListing(query, selected.listingOptions, {
            ...selected.context,
            scope: admitScope(storefrontAppId, storefrontApplicationId),
          }),
        );
        expect(result).toMatchObject({ state: 'results' });
        expect(selected.coverageStatuses).toEqual([status]);
        expect(selected.events.filter((event) => event.startsWith('call:'))).toEqual(['call:coverage']);
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
  }

  it.effect('never reuses a warm Guest admission across registrations of the same storefront', () =>
    Effect.gen(function* isolateRegistrations() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      const read = (registration: string) =>
        answer(
          selected,
          () =>
            runProductListing(query, selected.listingOptions, {
              ...selected.context,
              scope: admitScope(storefrontAppId, registration),
            }),
          memo,
        );
      yield* yield* read(storefrontApplicationId);
      yield* yield* read(storefrontApplicationId);
      expect(selected.events.filter((event) => event === 'call:guest')).toHaveLength(1);
      const other = yield* read(id('9'));
      expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(other)));
      expect(selected.events.filter((event) => event === 'call:guest')).toHaveLength(2);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );

  for (const [moved, operation] of [
    ['Registry generation', operations.full],
    ['lane seal', operations.listing],
  ] as const) {
    it.effect(`does not evict a refreshed ${moved} when an older fence returns late`, () =>
      Effect.gen(function* delayedFence() {
        const selected = yield* fixture({ patch: disabledOptions, states: groupStates });
        const memo = yield* makeMemo;
        const read = () => answer(selected, operation, memo);
        const products = { products: { hits: [{ title: 'Table 0' }, { title: 'Table 1' }] } };
        expect(yield* yield* read()).toMatchObject(products);
        const observed = yield* Deferred.make<boolean>();
        const resume = yield* Deferred.make<boolean>();
        selected.nextFence.pause = Deferred.succeed(observed, true).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.asVoid,
        );
        if (moved === 'Registry generation') {
          selected.ownerGenerations.registry = '2';
        } else {
          selected.serving.sealRevision = 2n;
        }
        const delayed = yield* answer({ ...selected, context: selected.newRequest() }, operation, memo).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(observed);
        expect(yield* yield* read()).toMatchObject(products);
        const guestCalls = () => selected.events.filter((event) => event === 'call:guest').length;
        expect(guestCalls()).toBe(moved === 'Registry generation' ? 2 : 1);
        const laneReads = selected.localLaneReads.length;
        if (moved === 'lane seal') {
          expect(laneReads).toBe(2);
        }
        const start = selected.events.length;
        yield* Deferred.succeed(resume, true);
        expect(yield* yield* Fiber.join(delayed)).toMatchObject(products);
        expect(selected.events.slice(start)).toEqual(['page', 'fence']);
        expect(yield* yield* read()).toMatchObject(products);
        expect(guestCalls()).toBe(moved === 'Registry generation' ? 2 : 1);
        expect(selected.localLaneReads).toHaveLength(laneReads);
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
  }
  for (const owners of ['unchanged owners', 'moved Registry generation'] as const) {
    it.effect(`does not evict a refreshed lane when an older Core lane rejection returns late with ${owners}`, () =>
      Effect.gen(function* delayedLaneRejection() {
        const selected = yield* fixture();
        const memo = yield* makeMemo;
        const read = () => answer(selected, operations.listing, memo);
        const resealed = { products: { hits: [{ title: 'Table 2' }, { title: 'Table 3' }] } };
        yield* yield* read();
        yield* selected.replaceGeneration;
        selected.serving.sealRevision = 2n;
        if (owners === 'moved Registry generation') {
          selected.ownerGenerations.registry = '2';
        }
        // The delayed read's page meets the replaced Core generation; it stops in the lane rejection's owner read.
        const observed = yield* Deferred.make<boolean>();
        const resume = yield* Deferred.make<boolean>();
        selected.nextGenerationRead.pause = Deferred.succeed(observed, true).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.asVoid,
        );
        const delayed = yield* answer({ ...selected, context: selected.newRequest() }, operations.listing, memo).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(observed);
        expect(yield* yield* read()).toMatchObject(resealed);
        const guestCalls = () => selected.events.filter((event) => event === 'call:guest').length;
        expect(guestCalls()).toBe(owners === 'moved Registry generation' ? 2 : 1);
        const laneReads = selected.localLaneReads.length;
        expect(laneReads).toBe(2);
        const start = selected.events.length;
        yield* Deferred.succeed(resume, true);
        expect(yield* yield* Fiber.join(delayed)).toMatchObject(resealed);
        expect(selected.events.slice(start)).toEqual(['page', 'fence']);
        expect(yield* yield* read()).toMatchObject(resealed);
        expect(guestCalls()).toBe(owners === 'moved Registry generation' ? 2 : 1);
        expect(selected.localLaneReads).toHaveLength(laneReads);
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
  }
  it.effect('serves the next read when a read is interrupted right after it takes the Guest admission to make', () =>
    Effect.gen(function* interruptTakenAdmission() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      // Interrupt the read in the very step that takes the admission part, before anything else of it runs.
      const cell = memo.ref;
      let state = cell.current;
      let armed = true;
      Object.defineProperty(cell, 'current', {
        configurable: true,
        get: () => state,
        set: (next: typeof state) => {
          const taken = next.asking.size > state.asking.size;
          state = next;
          if (armed && taken) {
            armed = false;
            Fiber.getCurrent()?.interruptUnsafe();
          }
        },
      });
      const interrupted = yield* answer(selected, operations.listing, memo).pipe(Effect.forkChild);
      expect(Exit.hasInterrupts(yield* Fiber.await(interrupted))).toBe(true);
      expect(armed).toBe(false);
      expect(selected.events).toEqual([]);
      expect((yield* Ref.get(memo)).asking.size).toBe(0);
      expect(yield* yield* answer(selected, operations.listing, memo)).toMatchObject({
        products: { hits: [{ title: 'Table 0' }, { title: 'Table 1' }] },
      });
      expect(selected.events).toEqual(['generations', 'call:guest', 'lane', 'page', 'fence']);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('reuses Guest admission but reloads the resealed lane when only Core moves', () =>
    Effect.gen(function* replaceCoreOnly() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      const read = () => answer(selected, operations.listing, memo);
      expect(yield* yield* read()).toMatchObject({ products: { hits: [{ title: 'Table 0' }, { title: 'Table 1' }] } });
      yield* selected.replaceGeneration;
      selected.serving.sealRevision = 2n;
      const start = selected.events.length;
      expect(yield* yield* read()).toMatchObject({ products: { hits: [{ title: 'Table 2' }, { title: 'Table 3' }] } });
      expect(selected.events.slice(start)).toEqual(['page', 'generations', 'lane', 'page', 'fence']);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('stops after two restarts when Core stays ahead of the serving lane', () =>
    Effect.gen(function* repeatedCoreMismatch() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      const read = () => answer(selected, operations.listing, memo);
      yield* yield* read();
      yield* selected.moveCoreBeforeReseal;
      const start = selected.events.length;
      expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(yield* read())));
      expect(selected.events.slice(start)).toEqual([
        'page',
        'generations',
        'lane',
        'page',
        'generations',
        'lane',
        'page',
        'generations',
      ]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('does not reuse Guest authority before its local start even when the owner clock is earlier', () =>
    Effect.gen(function* clockRollback() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      const read = () => answer(selected, operations.listing, memo);
      const ownerTime = yield* DateTime.now;
      yield* TestClock.adjust(1000);
      yield* yield* read();
      selected.guestAnswer.denied = true;
      yield* TestClock.setTime(DateTime.toEpochMillis(ownerTime));
      const start = selected.events.length;
      expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(yield* read())))).toBe(true);
      expect(selected.events.slice(start)).toEqual(['generations', 'call:guest']);
      yield* TestClock.adjust(1000);
      expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(yield* read())))).toBe(true);
      expect(selected.events.slice(start)).toEqual(['generations', 'call:guest', 'generations', 'call:guest']);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  for (const reason of [
    'Registry suspension',
    'Guest change',
    'missing generations',
    'elapsed Guest boundary',
  ] as const) {
    it.effect(`requires fresh Guest authority when Core replacement overlaps ${reason}`, () =>
      Effect.gen(function* refuseCoreRetry() {
        const selected = yield* fixture({ guestDurationMs: 1000 });
        const memo = yield* makeMemo;
        const read = () => answer(selected, operations.listing, memo);
        yield* yield* read();
        yield* selected.replaceGeneration;
        selected.serving.sealRevision = 2n;
        selected.guestAnswer.denied = true;
        if (reason === 'Registry suspension') {
          selected.ownerGenerations.registry = '2';
        } else if (reason === 'Guest change') {
          selected.ownerGenerations.guest = '2';
        } else if (reason === 'missing generations') {
          selected.nextGenerationRead.missing = true;
        } else {
          selected.nextGenerationRead.delayMs = 1000;
        }
        const start = selected.events.length;
        const before = yield* DateTime.now;
        const result = yield* read();
        expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(result)))).toBe(true);
        expect(selected.events.slice(start)).toEqual(['page', 'generations', 'generations', 'call:guest']);
        // Even a clock correction back inside the old window must not revive the discarded admission.
        if (reason === 'elapsed Guest boundary') {
          yield* TestClock.setTime(DateTime.toEpochMillis(before));
          expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(yield* read())))).toBe(
            true,
          );
          expect(selected.events.slice(-2)).toEqual(['generations', 'call:guest']);
        }
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
  }
  // The owner writes that end a warm Guest admission: Storefront Registry's for a revoked client binding or a retired
  // application, Market Catalog's for a retired Market or an ended storefront association. Each advances its owner's
  // generation in the write's own transaction; the fence reads it in the statement that releases the page.
  for (const [change, owner] of [
    ['a revoked client binding or a retired application', 'registry'],
    ['a retired Market or an ended storefront association', 'markets'],
  ] as const) {
    it.effect.each(['listing', 'full', 'suggestions'] as const)(
      `refuses the next warm Guest %s after ${change}`,
      (operation) =>
        Effect.gen(function* refuseAfterOwnerChange() {
          const selected = yield* fixture({ patch: disabledOptions, states: groupStates });
          const memo = yield* makeMemo;
          const read = () => answer(selected, operations[operation], memo);
          yield* yield* read();
          // Customer Context would refuse the Guest now, yet nothing asks it while the generations stand: the owner's
          // generation is the only signal that ends a warm admission.
          selected.guestAnswer.denied = true;
          yield* yield* read();
          selected.ownerGenerations[owner] = '2';
          const start = selected.events.length;
          const refused = yield* read();
          expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(refused)))).toBe(true);
          expect(selected.events.slice(start)).toContain('call:guest');
        }).pipe(withKeyring, withStandInDatabaseClock),
    );
    // Answers no fence statement decides: a blank question, suggestions switched off or limited to nothing.
    const blank = { ...query, query: ' ' };
    const blankListing = { ...listing, query: ' ' };
    const memoOnly = {
      'blank full search': [
        disabledOptions,
        (selected: Selected) => runFullSearch(blank, selected.options, selected.context),
      ],
      'blank suggestions': [
        disabledOptions,
        (selected: Selected) => runSuggestions(blank, selected.options, selected.context),
      ],
      'listing with a blank query and no filter': [
        disabledOptions,
        (selected: Selected) => runProductListing(blankListing, selected.listingOptions, selected.context),
      ],
      'suggestions limited to nothing': [
        { autocompleteLimits: { categories: 0, content: 0, products: 0 } },
        (selected: Selected) => runSuggestions(query, selected.options, selected.context),
      ],
      'suggestions switched off': [
        { autocompleteEnabled: false },
        (selected: Selected) => runSuggestions(query, selected.options, selected.context),
      ],
    } as const;
    for (const [variant, [patch, operation]] of Object.entries(memoOnly)) {
      it.effect(`refuses the next warm Guest ${variant} after ${change}`, () =>
        Effect.gen(function* refuseMemoOnlyAnswer() {
          const selected = yield* fixture({ patch, states: groupStates });
          const memo = yield* makeMemo;
          const read = () => answer(selected, operation, memo);
          const first = yield* yield* read();
          const warm = selected.events.length;
          // Warm and unchanged: answered from the memo with one generation read, no owner asked.
          expect(yield* yield* read()).toEqual(first);
          expect(selected.events.slice(warm)).toEqual(['generations']);
          selected.guestAnswer.denied = true;
          selected.ownerGenerations[owner] = '2';
          const refused = yield* read();
          expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(refused)))).toBe(true);
        }).pipe(withKeyring, withStandInDatabaseClock),
      );
    }
  }
  it.effect.each(['listing', 'full', 'suggestions'] as const)(
    'answers the next warm Guest %s under the configuration activated since its memo',
    (operation) =>
      Effect.gen(function* answerUnderActivation() {
        const selected = yield* fixture({ patch: disabledOptions, states: groupStates });
        const memo = yield* makeMemo;
        const read = () => answer(selected, operations[operation], memo);
        const first = yield* yield* read();
        const loaded = selected.configuration.sectionLoads;
        // A warm read reuses the configuration its lane memo was made with.
        expect(yield* yield* read()).toEqual(first);
        expect(selected.configuration.sectionLoads).toBe(loaded);
        // The activation moves the head and promotes the lane in one transaction; the next read's fence sees it,
        // drops the memo and answers under the configuration read at the new generation.
        selected.configuration.generation += 1;
        expect(yield* yield* read()).toEqual(first);
        expect(selected.configuration.sectionLoads).toBeGreaterThan(loaded);
        const reloaded = selected.configuration.sectionLoads;
        expect(yield* yield* read()).toEqual(first);
        expect(selected.configuration.sectionLoads).toBe(reloaded);
      }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('renews Guest admission when Core replaces the generation before the warm page reaches its fence', () =>
    Effect.gen(function* renewAfterCoreReplacement() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      const read = () => answer(selected, operations.listing, memo);
      expect(yield* yield* read()).toMatchObject({ products: { hits: [{ title: 'Table 0' }, { title: 'Table 1' }] } });

      yield* selected.replaceGeneration;
      selected.ownerGenerations.markets = '2';
      selected.guestAnswer.basisKey = renewedBasis;
      Object.assign(selected.serving, { basisKey: renewedBasis, sealRevision: 2n });

      const changed = selected.events.length;
      const renewed = yield* yield* read();
      expect(selected.events.slice(changed)).toEqual([
        'page',
        'generations',
        'generations',
        'call:guest',
        'lane',
        'page',
        'fence',
      ]);
      const start = selected.events.length;
      const warm = yield* yield* read();
      expect(selected.events.slice(start)).toEqual(['page', 'fence']);
      const fresh = yield* yield* answer(selected, operations.listing, yield* makeMemo);
      expect(fresh).toMatchObject({
        products: { hits: [{ title: 'Table 2' }, { title: 'Table 3' }] },
        state: 'results',
      });
      expect(renewed).toEqual(fresh);
      expect(warm).toEqual(fresh);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  for (const missingAt of ['lookup', 'fence'] as const) {
    it.effect(`refuses a renewed Guest lane missing at ${missingAt}`, () =>
      Effect.gen(function* missingRenewedLane() {
        const selected = yield* fixture();
        const memo = yield* makeMemo;
        yield* yield* answer(selected, operations.listing, memo);
        yield* TestClock.adjust('56 seconds');
        Object.assign(selected.guestAnswer, { marketId: 'outlet' });
        if (missingAt === 'fence') {
          Object.assign(selected.serving, { marketId: 'outlet', sealRevision: 2n, withdrawn: true });
        }
        const result = yield* answer(selected, operations.listing, memo);
        expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(result)));
        expect(selected.localLaneReads[1]).toMatchObject({ ...tuple, marketId: 'outlet' });
        if (missingAt === 'lookup') {
          expect(selected.requests).toHaveLength(1);
        } else {
          expect(selected.fencedLanes[1]).toEqual({ laneId, marketId: 'outlet' });
        }
      }).pipe(withKeyring, withStandInDatabaseClock),
    );
  }
  it.effect('never revives a refused Guest admission when its next renewal cannot be answered', () =>
    Effect.gen(function* rejectRenewal() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      yield* yield* answer(selected, operations.listing, memo);
      yield* TestClock.adjust('56 seconds');
      selected.guestAnswer.denied = true;
      const refusal = yield* answer(selected, operations.listing, memo);
      expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(refusal)))).toBe(true);
      selected.guestAnswer.denied = false;
      selected.guestAnswer.unavailable = true;
      const outage = yield* answer(selected, operations.listing, memo);
      expectUnavailable(Option.getOrUndefined(Exit.findErrorOption(outage)));
      expect(selected.events.filter((event) => event === 'page')).toHaveLength(1);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('retires only the admission a refused renewal observed, not one another read stored meanwhile', () =>
    Effect.gen(function* refuseObservedRenewal() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      expect(Exit.isSuccess(yield* answer(selected, operations.listing, memo))).toBe(true);
      yield* TestClock.adjust('56 seconds');
      const elsewhere = yield* makeMemo;
      expect(Exit.isSuccess(yield* answer(selected, operations.listing, elsewhere))).toBe(true);
      const fresh = (yield* Ref.get(elsewhere)).admissions;
      expect(fresh.size).toBe(1);
      // While Customer Context answers the renewal, a read that admitted on its own (a waiter whose maker kept
      // nothing) stores its fresh admission in the slot.
      selected.nextGuest.pause = Ref.update(memo, (memos) => ({ ...memos, admissions: fresh }));
      selected.guestAnswer.denied = true;
      const refusal = yield* answer(selected, operations.listing, memo);
      expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(refusal)))).toBe(true);
      expect([...(yield* Ref.get(memo)).admissions]).toEqual([...fresh]);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect('keeps the standing admission when Customer Context cannot answer its renewal ahead of the end', () =>
    Effect.gen(function* checkRenewalOutage() {
      const selected = yield* fixture();
      const memo = yield* makeMemo;
      expect(Exit.isSuccess(yield* answer(selected, operations.listing, memo))).toBe(true);
      // In the admission's last five seconds of reuse the renewal meets an outage: the read is answered on the
      // admission that still stands.
      yield* TestClock.adjust('56 seconds');
      selected.guestAnswer.unavailable = true;
      expect(Exit.isSuccess(yield* answer(selected, operations.listing, memo))).toBe(true);
      expect(selected.events.filter((event) => event === 'call:guest')).toHaveLength(2);
    }).pipe(withKeyring, withStandInDatabaseClock),
  );
  it.effect(
    'stops a suspended Storefront at the next request: a moved Registry generation admits the Guest again',
    () =>
      Effect.gen(function* checkSuspension() {
        const selected = yield* fixture();
        const memo = yield* makeMemo;
        expect(Exit.isSuccess(yield* answer(selected, operations.listing, memo))).toBe(true);
        expect(Exit.isSuccess(yield* answer(selected, operations.listing, memo))).toBe(true);
        // Warm: one admission so far. Storefront Registry suspends the application: its generation moves and Customer
        // Context now denies the Guest. The very next request sees the move in its fence and admits again.
        selected.ownerGenerations.registry = '2';
        selected.guestAnswer.denied = true;
        const suspended = yield* answer(selected, operations.listing, memo);
        expect(Schema.is(ReadPermissionDenied)(Option.getOrUndefined(Exit.findErrorOption(suspended)))).toBe(true);
        expect(selected.events.filter((event) => event === 'call:guest')).toHaveLength(2);
      }).pipe(withKeyring, withStandInDatabaseClock),
  );
});
