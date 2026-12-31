import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { CoreSearchProjectionRegistration } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import { LexicalTooComplex } from '@app/core-runtime/search/lexical/too-complex';
import { LexicalUnsupported } from '@app/core-runtime/search/lexical/unsupported';
import { RetrievalRequestSchema } from '@app/core-runtime/search/retrieval/contracts';
import {
  CoreSearchStructuredStore,
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredCursorInput,
  CoreSearchStructuredGroupPageRequestInput,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Layer, DateTime, Effect, Fiber, Option, Redacted, Schema } from 'effect';
import type { Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, rs } from 'effect-rstest';
import { FacetGroupsSchema } from '@app/commerce-search-contracts/domain/facets';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import {
  CommerceSearchCategoryHitSchema,
  CommerceSearchContentHitSchema,
} from '@app/commerce-search-contracts/domain/identity';
import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import { runFullSearch } from '../../src/query/full-search.ts';
import { runSuggestions } from '../../src/query/suggestions.ts';
import {
  CommerceSearchCapabilitiesLive,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { MerchandisingRuleSchema } from '../../shared/configuration/merchandising.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { DiscoveryFacetValueSchema, facetKeyOf, facetTermOf, facetUnitOf } from '../../src/facets/model.ts';
import type { DiscoveryFacetKey, DiscoveryFacetValue } from '../../src/facets/model.ts';
import { facetOptionsOf } from '../../src/projection/lane-build/descriptor.ts';
import { discoveryProjectionUnit, discoveryProjectionWorker } from '../../src/projection/run/registration.ts';
import type { SearchOptions } from '../../src/configuration/policy/schema.ts';
import { EffectiveConfigurationCacheLive, readEffectiveConfiguration } from '../../src/query/configuration.ts';
import type { EffectiveSearchConfiguration, QueryConfigurationReads } from '../../src/query/configuration.ts';
import type { DiscoveryContext } from '../../src/query/context.ts';
import { buildCoreQuery } from '../../src/query/core-query.ts';
import type { BuildCoreQueryInput } from '../../src/query/core-query.ts';
import { RestartRequired } from '../../src/query/cursor.ts';
import { CursorKeyring, makeCursorKeyring } from '../../src/query/cursor-keyring.ts';
import {
  CompleteListingPlanner,
  readVerifiedDiscoveryPage,
  resolveServingDiscoveryBinding,
  runBoundDiscoveryQuery,
  runDiscoveryQuery,
  withPublicationRestart,
} from '../../src/query/discovery-pipeline.ts';
import type { DiscoveryQueryInput } from '../../src/query/discovery-pipeline.ts';
import type { GroupHitChecks } from '../../src/query/group-readers.ts';
import { resolveLaneListing } from '../../src/query/listing-facets.ts';
import type { ReadLaneFacets } from '../../src/query/listing-facets.ts';
import { DiscoveryResponseSchema, QueryUnavailable, mapDiscoveryOutcome } from '../../src/query/outcome.ts';
import { QueryInvalid, decodeFullSearch, decodeListing, decodeSuggestions } from '../../src/query/request.ts';
import type { DiscoveryIntent } from '../../src/query/request.ts';
import { readBoundLane } from '../../src/query/slice-directory.ts';
import type { SliceDirectory } from '../../src/query/slice-directory.ts';
import { observeGuestRefusal } from '../support/guest-refusal.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import {
  categoryIndexHit,
  contentIndexHit,
  groupPointersOf,
  ownerGroupChecks,
  pageChoiceOf,
  withGroupPages,
} from '../support/group-page-fakes.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const tenantId = id('a');
const legalEntityId = id('b');
const principalId = id('c');
const laneId = id('d');
const storefrontApplicationId = id('0');
const proposedLaneId = id('7');
const proposedRevisionId = 'proposed-revision';
const revisionSelector = { kind: 'revision', revisionId: proposedRevisionId } as const;
const storefrontAppId = Schema.decodeUnknownSync(StorefrontApplicationIdSchema)('shop-test');
const languageTag = 'en';
const productKind = 'product';
const categoryKind = 'category';
const encodeFacet = facetKeyOf({ kind: categoryKind });
const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: id('e'),
    authContextRef: 'unit:shop',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId: id('f'),
    legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: storefrontAppId,
    trustedStorefrontResourceId: storefrontApplicationId,
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'pipeline-test', principalId },
);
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
const installedKeys = makeCursorKeyring({
  activeKeyId: 'unit-key',
  credentials: [{ credential: Redacted.make('synthetic-pipeline-unit-module-credential-0123456789'), id: 'unit-key' }],
});
const requestInput = { facets: 'include', languageTag, pageSize: 1, query: 'table', sort: 'TITLE_ASC' } as const;
const coverageStep = 'coverage';
const catalogStep = 'catalog';
const keyStep = 'key';
const configurationStep = 'configuration';
const revisionStep = 'revision-materialized';
const pairStep = 'pair-complete-relation';
const recheck = ['recheck', 'lane', 'configuration', 'generation'];
const prefix = ['admit', 'lane', 'configuration', 'plan', 'core'];
const configuredPrefix = ['admit', 'lane', 'configuration', 'configuration', 'plan', 'core'];
const current = 'CURRENT';
const stale = 'STALE';
const positiveBucket = (bucket: { readonly count: number }) => ({ ...bucket, count: 1 });
const ownerUnavailable = { _tag: 'Unavailable', reason: 'Owner unavailable', retryable: true } as const;
interface Settings {
  readonly afterCatalog?:
    | 'activation'
    | 'active'
    | 'analyzer'
    | 'configuration'
    | 'generation'
    | 'invalidation'
    | 'lane'
    | 'missing'
    | 'profile'
    | 'seal';
  readonly analyzerMismatch?: boolean;
  readonly attributeBindingsMismatch?: boolean;
  readonly axis?: 'descriptive' | 'foreign' | 'missing' | 'valid';
  readonly catalogStale?: boolean;
  readonly categoryDictionary?: 'available' | 'moved' | 'outage' | 'withdrawn';
  readonly changedDeadline?: number | null;
  readonly completePlan?: 'matches' | 'different' | 'substituted';
  readonly coverageStatus?: typeof stale | 'UNVERIFIABLE';
  readonly deadlineOnly?: boolean;
  readonly dualRanges?: 'binding' | 'equivalent' | 'extrema' | 'units';
  readonly dualRoles?: 'collection' | 'counts' | 'equivalent' | 'values';
  readonly empty?: boolean;
  readonly expires?: 'catalog' | 'coverage' | 'guest' | 'lane' | 'material';
  readonly facetEvidence?: 'foreign' | 'missing';
  readonly groupLimits?: 'default' | 'configured';
  readonly lexicalFailure?: LexicalTooComplex | LexicalUnsupported;
  readonly longTitle?: boolean;
  readonly noCountCandidates?: boolean;
  readonly noKeyring?: boolean;
  readonly ownerDelay?: number;
  readonly profileMismatch?: boolean;
  readonly proposed?: 'bindings' | 'initial-binding' | 'revision' | 'state' | 'stable';
  readonly provenance?: 'moved' | 'reordered' | 'unchanged';
  readonly publication?: 'absent' | 'active' | 'invalidation' | 'wide' | 'window';
  readonly range?: 'foreign' | 'oneBound' | 'positive' | 'unknown' | 'valid';
  readonly recheckDelay?: boolean;
  readonly releaseAfter?: number;
  readonly requestedMarketId?: typeof GuestStorefrontDiscoveryContextSchema.Type.marketId;
  /** A catch-up re-seals the lane once, after the first Catalog answer. */
  readonly reseal?: boolean;
  /** Serve the query as storefront reads do: again when its publication moved under it. */
  readonly restart?: boolean;
  /** The installed sealer itself fails: its encryption key cannot encrypt. */
  readonly sealFailure?: boolean;
  readonly staleContinuation?: 'catalog' | 'coverage';
  readonly unavailableOwner?: 'admit' | 'catalog' | 'coverage';
}

/** The first re-seal of a catch-up moves the lane to its next seal revision; later answers leave it there. */
const resealOnce = <Lane extends { readonly sealRevision: bigint }>(lane: Lane, reseal = false): Lane =>
  reseal && lane.sealRevision === 1n ? { ...lane, sealRevision: 2n } : lane;

const measuredFacet = (resourceId: string, revision: number, unitTenantId: string) =>
  Schema.decodeUnknownSync(DiscoveryFacetValueSchema)({
    amount: '1',
    dimension: 'length',
    kind: 'measurement',
    revision,
    unitRef: {
      moduleId: 'commerce.catalog',
      resourceId,
      resourceType: 'commerce.catalog.unit',
      tenantId: unitTenantId,
    },
  });

const primaryRange = (mode: Settings['range']) => measuredFacet(id('7'), 1, mode === 'foreign' ? id('8') : tenantId);

const descriptiveRange = (mode: Settings['dualRanges']) =>
  measuredFacet(mode === 'units' ? id('8') : id('7'), mode === 'binding' ? 2 : 1, tenantId);

const releaseDeadline = (at: DateTime.Utc, milliseconds?: number) =>
  milliseconds === undefined ? null : DateTime.toDateUtc(DateTime.add(at, { milliseconds }));

const pinnedRules = (
  at: DateTime.Utc,
  ref:
    | {
        readonly moduleId: string;
        readonly resourceId: string;
        readonly resourceType: string;
        readonly tenantId: string;
      }
    | undefined,
  after?: number,
) =>
  after === undefined
    ? []
    : [
        Schema.decodeUnknownSync(
          MerchandisingRuleSchema,
          parse,
        )({
          id: 'scheduled-table-pin',
          kind: 'PIN',
          position: 1,
          priority: 1,
          revision: '1',
          selector: { kind: 'PRODUCT', ref },
          startsAt: DateTime.toEpochMillis(at) + after,
        }),
      ];

const proposedLanePatch = (
  afterCatalog: boolean,
  proposed: Settings['proposed'],
  lane: { readonly attributeRoleBindings: Readonly<Record<string, string>>; readonly state: string },
) => ({
  attributeRoleBindings:
    afterCatalog && proposed === 'bindings' ? { 'a.123456789abc': id('8') } : lane.attributeRoleBindings,
  state: afterCatalog && proposed === 'state' ? 'SERVING' : lane.state,
});

const fixtureLaneId = (proposed: Settings['proposed']) => (proposed === undefined ? laneId : proposedLaneId);
const fixtureLaneState = (proposed: Settings['proposed']) => (proposed === undefined ? 'SERVING' : 'VERIFIED');
const fixtureGeneration = (customFacets: boolean, ruleCount: number, limits: Settings['groupLimits']) =>
  Number(customFacets || ruleCount > 0 || limits === 'configured');
const applyChangedDeadline = <Lane extends { readonly releaseDeadline: ReturnType<typeof releaseDeadline> }>(
  lane: Lane,
  now: DateTime.Utc,
  changed: Settings['changedDeadline'],
) => (changed === undefined ? lane : { ...lane, releaseDeadline: releaseDeadline(now, changed ?? undefined) });

const fixtureDocumentIds = ({ groupLimits, staleContinuation }: Settings) => {
  if (groupLimits !== undefined) {
    return ['3', '4', '5', '6', '7', '8', '9'];
  }
  return staleContinuation === undefined ? ['3', '4'] : ['3', '4', '7'];
};

const checkCoverageRefs = (
  settings: Settings,
  refs: readonly unknown[],
  pages: readonly CoreSearchStructuredPage[],
) => {
  if (settings.groupLimits === undefined) {
    expect(refs).toHaveLength(settings.empty === true ? 0 : 1);
    return;
  }
  expect(refs).toEqual(pages.at(-1)?.hits.map(({ document }) => document.ref));
};

const fixtureProfile = (proposed: Settings['proposed']) => {
  const definitionRef = {
    moduleId: 'commerce.catalog',
    resourceId: id('9'),
    resourceType: 'commerce.catalog.attribute-definition',
    tenantId,
  } as const;
  const attributeField = {
    enabled: true,
    key: { definitionRef, kind: 'ATTRIBUTE' },
    typo: false,
    weightClass: 'D',
  } as const;
  const attributeRole = discoveryFieldRole(attributeField.key);
  const initialBindings =
    proposed === undefined
      ? {}
      : {
          [attributeRole]:
            proposed === 'initial-binding' ? definitionRef.resourceId.replace(/9$/u, '8') : definitionRef.resourceId,
        };
  const options =
    proposed === undefined
      ? discoveryDefaultsV1.options
      : {
          ...discoveryDefaultsV1.options,
          fields: [...discoveryDefaultsV1.options.fields, attributeField],
        };
  return { attributeField, definitionRef, initialBindings, options };
};

const proposedFields = <Field>(proposed: Settings['proposed'], field: Field): readonly Field[] =>
  proposed === undefined ? [] : [field];

const fixtureRules = (now: DateTime.Utc, ref: Parameters<typeof pinnedRules>[1], settings: Settings) =>
  pinnedRules(now, ref, settings.deadlineOnly === true ? undefined : settings.releaseAfter);

const fixtureAttributeBindings = (bindings: Readonly<Record<string, string>>, mismatch = false) =>
  mismatch ? { ...bindings, unrelated: id('8') } : bindings;

const decodeRetrieval = Schema.decodeUnknownSync(RetrievalRequestSchema);
const compileFixtureComplete = Effect.fnUntraced(function* compileFixtureComplete(
  listingPlan: BuildCoreQueryInput,
  admittedTenantId: typeof tenantId,
) {
  const listing = yield* buildCoreQuery(listingPlan).pipe(Effect.orDie);
  expect(listingPlan.listingTerms?.filters).toEqual([]);
  expect(listingPlan.listingTerms?.metricFilters).toEqual([]);
  const retrieval = decodeRetrieval({
    consumer: 'commerce-search',
    groups: [listingPlan.group],
    hardPredicates: [],
    mode: 'RANK_ONLY',
    paths: ['lexical'],
    requestBinding: coreSearchStableDigest(listing),
    requiredTextSlots: listing.lexical?.request.slots.map(({ id: slotId }) => slotId) ?? [],
    tenantId: admittedTenantId,
  });
  const [completeGroup] = retrieval.groups;
  return { group: completeGroup, ownerSort: { kind: 'none' }, request: retrieval } as const;
});

const fixtureDictionary = Effect.fnUntraced(function* fixtureDictionary(
  settings: Settings,
  options: Parameters<typeof facetOptionsOf>[0],
) {
  if (settings.categoryDictionary === undefined) {
    return {};
  }
  return { facetDictionaryBinding: facetMappingBinding(yield* facetOptionsOf(options)) };
});

interface OwnerGroups {
  categories: CommerceSearchCategoryHit[];
  content: CommerceSearchContentHit[];
}

const queryCapabilities = (settings: Settings) => {
  const installed = { adapterRevision: 'tests', kind: 'installed' } as const;
  return settings.groupLimits === undefined
    ? CommerceSearchCapabilitiesLive
    : commerceSearchCapabilitiesLayer({
        ...commerceSearchCapabilityStates,
        'catalog.category-public': installed,
        'content.publication': installed,
      });
};

const fixture = Effect.fnUntraced(function* fixture(settings: Settings = {}) {
  yield* TestClock.setTime(1_800_000_000_000);
  const now = yield* DateTime.now;
  const from = DateTime.subtract(now, { seconds: 1 });
  const until = DateTime.add(now, { minutes: 1 });
  const expiresAt = DateTime.toEpochMillis(until);
  const releasedAt = DateTime.add(now, { milliseconds: 4 });
  const expectedCatalogBasis =
    settings.expires === 'catalog'
      ? {
          ...catalogBasis,
          nextBoundary: DateTime.formatIso(releasedAt).replace('Z', '500Z'),
        }
      : catalogBasis;
  const guest = yield* Schema.decodeUnknownEffect(
    GuestStorefrontDiscoveryContextSchema,
    parse,
  )({
    ...tuple,
    evaluatedAt: DateTime.formatIso(now),
    guestEvidence: {
      evidenceRef: {
        moduleId: guestDiscoveryOwner,
        resourceId: basisKey,
        resourceType: guestDiscoveryEvidenceType,
        tenantId,
      },
      ownerModuleId: guestDiscoveryOwner,
    },
    materialBasis: {
      basisKey,
      interval: { validUntil: DateTime.formatIso(settings.expires === 'material' ? releasedAt : until) },
      revisions: {
        marketAssociationId: laneId,
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: laneId,
        registryOwnerRevision: '1',
      },
      storefrontApplicationId,
      tuple,
    },
    nextApplicabilityBoundary: DateTime.formatIso(settings.expires === 'guest' ? releasedAt : until),
    subject: { kind: 'GUEST', subjectRef: basisKey },
  });
  const { attributeField, definitionRef, initialBindings, options } = fixtureProfile(settings.proposed);
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options,
  });
  const pointers = yield* groupPointersOf(languageTag, options, pageChoiceOf(storefrontApplicationId));
  const ownerGroups: OwnerGroups = { categories: [], content: [] };
  const groupRequests: CoreSearchStructuredGroupPageRequestInput[] = [];
  const groupPages = (group: 'CATEGORIES' | 'CONTENT') =>
    group === 'CATEGORIES'
      ? ownerGroups.categories.map((hit) => categoryIndexHit(hit))
      : ownerGroups.content.map(contentIndexHit);
  const selectedLaneId = fixtureLaneId(settings.proposed);
  const unit = yield* discoveryProjectionUnit({ laneId: selectedLaneId, tenantId });
  const {
    moduleId,
    projection: { projectionKey, writerModuleKey },
    resourceType,
  } = unit;
  const { topic, workerKey } = discoveryProjectionWorker;
  const dictionaryOptions = yield* fixtureDictionary(settings, options);
  const { facetDictionaryBinding: dictionaryBinding } = dictionaryOptions;
  const registration: CoreSearchProjectionRegistration = {
    projectionKey,
    sources: [{ moduleId, resourceType }],
    structured: {
      ...dictionaryOptions,
      lexicalScope: () => lexicalScope,
      profile: () => profile,
    },
    validateCoverage: () => Effect.void,
    workers: [{ producerModuleKey: moduleId, topic, workerKey }],
    writerModuleKey,
  };
  const registrations = [registration];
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
  const fence = { expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
  const generation = { ...unit, generationKey: id('1') };
  yield* memory.projectionStore.rebuildGeneration(
    { ...generation, ...fence, kind: 'begin', rebuildVersion: '1' },
    worker,
  );
  const category = {
    categoryRef: {
      moduleId: 'commerce.catalog',
      resourceId: id('2'),
      resourceType: 'commerce.catalog.product-category',
      tenantId: settings.facetEvidence === 'foreign' || settings.dualRoles === 'collection' ? id('8') : tenantId,
    },
    kind: categoryKind,
  } as const;
  const axisKey = { definitionRef, kind: 'axis' } as const;
  const axisValue = {
    kind: 'controlled',
    valueRef: {
      moduleId: 'commerce.catalog',
      resourceId: id('7'),
      resourceType: 'commerce.catalog.controlled-attribute-value',
      tenantId: settings.axis === 'foreign' ? id('8') : tenantId,
    },
  } as const;
  const secondAxisValue = { ...axisValue, valueRef: { ...axisValue.valueRef, resourceId: id('8') } };
  const rangeKey = { definitionRef, kind: 'attribute' } as const;
  const measurement = primaryRange(settings.range);
  const descriptiveMeasurement = descriptiveRange(settings.dualRanges);
  if (measurement.kind !== 'measurement' || descriptiveMeasurement.kind !== 'measurement') {
    return yield* Effect.die('Expected measured facet evidence');
  }
  const unitKey = facetUnitOf(measurement);
  const rangeDictionary = [
    { key: axisKey, value: measurement },
    { key: rangeKey, value: descriptiveMeasurement },
  ];
  const categoryValue = facetTermOf(category);
  const documentIds = fixtureDocumentIds(settings);
  const roleTerms = (includeSecond: boolean) =>
    (includeSecond ? [axisValue, secondAxisValue] : [axisValue]).map((value) => ({
      kind: 'term' as const,
      value: facetTermOf(value),
    }));
  const documentFacets = (digit: string) => {
    if (settings.dualRanges !== undefined) {
      return rangeDictionary.map(({ key, value }) => ({
        facet: facetKeyOf(key),
        values: [{ kind: 'number' as const, unit: facetUnitOf(value), value: digit }],
      }));
    }
    if (settings.dualRoles === undefined) {
      return settings.axis === undefined
        ? [{ facet: encodeFacet, values: [{ kind: 'term' as const, value: categoryValue }] }]
        : [{ facet: facetKeyOf(axisKey), values: roleTerms(false) }];
    }
    if (settings.dualRoles === 'collection') {
      return [
        { facet: encodeFacet, values: [{ kind: 'term' as const, value: categoryValue }] },
        { facet: facetKeyOf(axisKey), values: roleTerms(true) },
      ];
    }
    return [
      { facet: facetKeyOf(axisKey), values: roleTerms(true) },
      {
        facet: facetKeyOf(rangeKey),
        values: roleTerms(settings.dualRoles === 'equivalent' || (settings.dualRoles === 'counts' && digit === '3')),
      },
    ];
  };
  const dualRoleDictionary = () => {
    const dictionary = [axisKey, rangeKey].flatMap((key) =>
      [axisValue, secondAxisValue].map((value) => ({ key, value })),
    );
    return settings.dualRoles === 'collection'
      ? ([...dictionary, { key: { kind: categoryKind }, value: category }] as const)
      : dictionary;
  };
  const singleRoleDictionary = () =>
    settings.axis === undefined
      ? ([{ key: { kind: categoryKind }, value: category }] as const)
      : [{ key: settings.axis === 'descriptive' ? rangeKey : axisKey, value: axisValue }];
  const categoryDictionary = (withdrawn: boolean) =>
    dictionaryBinding === undefined
      ? {}
      : {
          facetDictionary: {
            binding: dictionaryBinding,
            entries: withdrawn
              ? []
              : [{ facet: encodeFacet, payload: coreSearchStableJson(category), term: categoryValue }],
          },
        };
  const documents = documentIds.map((digit) => {
    const matchingTitle = settings.longTitle === true ? `${'é'.repeat(275)} table ${digit}` : `Table ${digit}`;
    const title = digit === '9' ? 'Chair' : matchingTitle;
    return {
      archived: false,
      facets: [],
      metadata: [],
      projectionVersion: '1',
      ref: { moduleId, resourceId: id(digit), resourceType, tenantId },
      searchableText: [],
      sourceRevision: '1',
      structured: {
        codes: [],
        ...categoryDictionary(false),
        facets: documentFacets(digit),
        fields: [{ role: 't', text: title }],
        members: [],
        metrics: [],
      },
      title,
    };
  });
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
  const invalidate = memory.projectionStore.invalidate({ ...unit, changeKey: id('9') }, worker);
  const firstPublication = yield* memory.projectionStore.readGeneration(unit, scope);
  if (settings.publication === 'window') {
    const next = { ...unit, generationKey: id('9') };
    const expected = {
      expectedActiveRevision: firstPublication.activeRevision,
      expectedInvalidationRevision: firstPublication.invalidationRevision,
    };
    yield* memory.projectionStore.rebuildGeneration(
      { ...next, ...expected, kind: 'begin', rebuildVersion: '2' },
      worker,
    );
    const nextStage = yield* memory.projectionStore.rebuildGeneration(
      {
        ...next,
        documents: documents.map((document) => ({
          ...document,
          projectionVersion: '2',
          structured:
            settings.categoryDictionary === 'withdrawn'
              ? { ...document.structured, ...categoryDictionary(true), facets: [] }
              : document.structured,
        })),
        kind: 'stage',
        page: 0,
      },
      worker,
    );
    yield* memory.projectionStore.rebuildGeneration(
      {
        ...next,
        ...expected,
        coverage: { current: true },
        expectedDigest: nextStage.digest,
        expectedDocumentCount: nextStage.documentCount,
        kind: 'activate',
      },
      worker,
    );
  }
  const published = yield* memory.projectionStore.readGeneration(unit, scope);
  const steps: string[] = [];
  const requests: CoreSearchStructuredPageRequestInput[] = [];
  const cursors: (CoreSearchStructuredCursorInput | undefined)[] = [];
  const record = <A>(name: string, value: A) =>
    Effect.sync(() => {
      steps.push(name);
      return value;
    });
  const keyring = yield* installedKeys;
  const tracedKeys = {
    get active() {
      steps.push(keyStep);
      return settings.sealFailure === true ? { ...keyring.active, encryption: keyring.active.binding } : keyring.active;
    },
  };
  const providerPages: CoreSearchStructuredPage[] = [];
  const store = CoreSearchStructuredStore.of({
    ...memory.structuredStore,
    queryPage: (request, requestScope) =>
      Effect.gen(function* observeCore() {
        steps.push('core');
        requests.push(request);
        if (settings.lexicalFailure !== undefined) {
          return yield* settings.lexicalFailure;
        }
        const page = yield* memory.structuredStore.queryPage(request, requestScope);
        providerPages.push(page);
        if (settings.range === 'oneBound' || settings.range === 'positive') {
          return {
            ...page,
            counts: page.counts.map((count) => {
              if (count.kind !== 'range') {
                return count;
              }
              return settings.range === 'oneBound'
                ? { ...count, min: '1' }
                : { ...count, buckets: count.buckets?.map(positiveBucket) ?? [] };
            }),
          };
        }
        cursors.push(page.next);
        if (settings.dualRanges === 'equivalent' || settings.dualRanges === 'extrema') {
          return {
            ...page,
            counts: page.counts.map((count) =>
              count.kind === 'range' &&
              count.facet === facetKeyOf(rangeKey) &&
              count.min !== undefined &&
              count.max !== undefined
                ? { ...count, max: settings.dualRanges === 'extrema' ? '5' : `${count.max}.00`, min: `${count.min}.0` }
                : count,
            ),
          };
        }
        return settings.dualRoles === 'equivalent'
          ? {
              ...page,
              counts: page.counts.map((count) =>
                count.kind === 'terms' && count.facet === facetKeyOf(rangeKey)
                  ? { ...count, values: count.values.toReversed() }
                  : count,
              ),
            }
          : page;
      }),
    readFacetDictionary: (request, requestScope) =>
      Effect.gen(function* observeDictionary() {
        steps.push('dictionary');
        if (settings.categoryDictionary === 'outage') {
          return yield* new CoreSearchProjectionUnavailable({
            code: 'core_search_projection_unavailable',
            reason: 'dictionary unavailable',
          });
        }
        const dictionary = yield* memory.structuredStore.readFacetDictionary(request, requestScope);
        return settings.categoryDictionary === 'moved'
          ? {
              ...dictionary,
              basis: { ...dictionary.basis, activeRevision: String(BigInt(dictionary.basis.activeRevision) + 1n) },
            }
          : dictionary;
      }),
  });
  let catalogAnswered = false;
  let configurationChanged = false;
  let activeRevision: bigint | null = BigInt(firstPublication.activeRevision);
  if (settings.publication === 'absent') {
    activeRevision = null;
  } else if (settings.publication === 'wide') {
    activeRevision = 9_007_199_254_740_993n;
  } else if (settings.publication === 'active') {
    activeRevision += 1n;
  }
  let lane = {
    analyzerIdentity: settings.analyzerMismatch === true ? 'obsolete-analyzer' : 'none',
    attributeRoleBindings: fixtureAttributeBindings(initialBindings, settings.attributeBindingsMismatch),
    catalogBasis: expectedCatalogBasis,
    classificationBasis: 'classifications-1',
    coreActiveRevision: activeRevision,
    coreInvalidationRevision:
      BigInt(firstPublication.invalidationRevision) + (settings.publication === 'invalidation' ? 1n : 0n),
    coverageDigest: `v1-${'a'.repeat(64)}`,
    coverageSetId: id('5'),
    laneId: selectedLaneId,
    policyEpoch: '1',
    profileFingerprint:
      settings.profileMismatch === true ? 'b'.repeat(64) : coreSearchStructuredProfileFingerprint(profile),
    reclaimFailedAttempts: 0,
    reclaimFailure: null,
    reclaimRetryAt: null,
    reclamation: null,
    releaseDeadline: releaseDeadline(now, settings.releaseAfter),
    sealRevision: 1n,
    sliceBasisKey: basisKey,
    sliceId: id('6'),
    state: fixtureLaneState(settings.proposed),
    successor: null,
    tenantId,
    validFrom: DateTime.toDateUtc(from),
    validUntil: DateTime.toDateUtc(settings.expires === 'lane' ? releasedAt : until),
  };
  const hasCustomFacets = () =>
    settings.range !== undefined || settings.dualRoles !== undefined || settings.dualRanges !== undefined;
  const rules = fixtureRules(now, documents[0]?.ref, settings);
  const configurationGeneration = fixtureGeneration(hasCustomFacets(), rules.length, settings.groupLimits);
  let policy: Pick<SearchOptions, 'priceAvailabilityPolicy' | 'variantPolicy'> = {
    priceAvailabilityPolicy: 'MATCHING_SELECTIONS',
    variantPolicy: 'STRICT_COMPATIBILITY',
  };
  let policyGeneration = 0;
  const activeGeneration = () =>
    configurationGeneration + (catalogAnswered && settings.afterCatalog === 'activation' ? 1 : 0) + policyGeneration;
  const revisionId = () => `configuration-${activeGeneration()}`;
  const { requestedMarketId } = settings;
  const transactions: string[] = [];
  const emptySection = { layers: [], schemaVersion: 1 } as const;
  const standIn = makeExecutionStandIn<
    {
      readonly configuration: QueryConfigurationReads;
      readonly directory: SliceDirectory;
      readonly groupHits: GroupHitChecks;
    },
    typeof calls
  >(calls, {
    answers: {
      coverage: (request) =>
        Effect.gen(function* coverageAnswer() {
          checkCoverageRefs(settings, request.productRefs, providerPages);
          expect(Object.keys(request).toSorted()).toEqual([
            'channel',
            'languageTag',
            'marketId',
            'productRefs',
            ...(requestedMarketId === undefined ? [] : ['requestedMarketId']),
            'seal',
          ]);
          expect(request.seal).toEqual({
            catalogBasis: catalogSearchBasisStamp(expectedCatalogBasis),
            classificationBasis: lane.classificationBasis,
            digest: lane.coverageDigest,
            policyEpoch: lane.policyEpoch,
            setId: lane.coverageSetId,
            sliceBasisKey: lane.sliceBasisKey,
            validFrom: from,
            validUntil: settings.expires === 'lane' ? releasedAt : until,
          });
          expect(request.marketId).toBe(guest.marketId);
          expect(request.requestedMarketId).toBe(requestedMarketId);
          const status =
            requests.length > 1 && settings.staleContinuation === coverageStep ? stale : settings.coverageStatus;
          const evaluatedAt = DateTime.add(yield* DateTime.now, { milliseconds: settings.ownerDelay ?? 2 });
          yield* TestClock.setTime(DateTime.toEpochMillis(evaluatedAt));
          if (settings.unavailableOwner === coverageStep) {
            return yield* record(coverageStep, ownerUnavailable);
          }
          // Assortment's fresh admission, then (only for a current population) Catalog's nested fence observation.
          yield* record(coverageStep, null);
          if (status !== undefined) {
            return { _tag: 'Ok' as const, value: { status } };
          }
          const observedAt = DateTime.add(yield* DateTime.now, { milliseconds: settings.ownerDelay ?? 2 });
          yield* TestClock.setTime(DateTime.toEpochMillis(observedAt));
          if (settings.unavailableOwner === catalogStep) {
            return yield* record(catalogStep, ownerUnavailable);
          }
          const basisChanged =
            settings.catalogStale === true || (requests.length > 1 && settings.staleContinuation === catalogStep);
          if (settings.afterCatalog === 'invalidation') {
            yield* invalidate.pipe(Effect.orDie);
          }
          catalogAnswered = true;
          lane = resealOnce(applyChangedDeadline(lane, now, settings.changedDeadline), settings.reseal);
          return yield* record(catalogStep, {
            _tag: 'Ok' as const,
            value: basisChanged
              ? ({ status: stale } as const)
              : ({
                  status: current,
                  validFrom: evaluatedAt,
                  // Assortment's fresh admission ends CURRENT at the Guest's boundary and material end.
                  validUntil:
                    settings.expires === coverageStep || settings.expires === 'guest' || settings.expires === 'material'
                      ? releasedAt
                      : until,
                } as const),
          });
        }),
      guest: (request) => {
        const payload = { channel: tuple.channel, languageTag, storefrontAppId, tenantId };
        expect(request).toStrictEqual(
          requestedMarketId === undefined ? payload : { ...payload, marketId: requestedMarketId },
        );
        catalogAnswered = false;
        if (settings.unavailableOwner === 'admit') {
          return record('admit', ownerUnavailable);
        }
        return record('admit', { _tag: 'Ok', value: { context: guest, outcome: 'ADMITTED' } });
      },
    },
    operationAt: now,
    services: () => ({
      configuration: {
        loadActive: () => Effect.succeed(Option.some({ generation: activeGeneration(), revisionId: revisionId() })),
        loadHead: () =>
          record('configuration', {
            activeGeneration:
              activeGeneration() + (catalogAnswered && settings.afterCatalog === 'configuration' ? 1 : 0),
            initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
          }),
        loadRetirements: () => Effect.die('Unexpected retirements read'),
        loadRevision: (selectedRevision) => {
          if (catalogAnswered && settings.afterCatalog === 'activation') {
            expect(selectedRevision).toBe(revisionId());
            return record(revisionStep, { businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION });
          }
          return Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION });
        },
        loadSections: (selectedRevision) => {
          const limits =
            settings.groupLimits === 'configured'
              ? { autocompleteLimits: { categories: 1, content: 3, products: 4 } }
              : {};
          const moved = catalogAnswered && settings.provenance === 'moved';
          const flag = {
            synonymsEnabled:
              selectedRevision !== proposedRevisionId ||
              configurationChanged ||
              (catalogAnswered && settings.proposed === 'revision'),
          };
          const tenantOptions = {
            ...limits,
            facetSelections: [
              { enabled: true, key: { definitionRef, kind: 'DESCRIPTIVE_ATTRIBUTE' }, order: 5 },
              ...(settings.dualRoles === undefined && settings.dualRanges === undefined
                ? []
                : ([{ enabled: true, key: { definitionRef, kind: 'VARIANT_AXIS' }, order: 6 }] as const)),
            ],
            fields: proposedFields(settings.proposed, attributeField),
            ...Object.fromEntries(moved ? [] : Object.entries(flag)),
          } as const;
          const activatedTenantOptions = policyGeneration === 0 ? tenantOptions : { ...tenantOptions, ...policy };
          return Effect.succeed({
            lexicon: emptySection,
            merchandising: { layers: [{ kind: 'TENANT', rules }], schemaVersion: 1 },
            options: {
              layers: [
                {
                  kind: 'TENANT',
                  options: activatedTenantOptions,
                },
                ...(moved ? ([{ kind: 'STOREFRONT', options: flag, storefrontAppId }] as const) : []),
              ],
              schemaVersion: 1,
            },
          } as const);
        },
      },
      directory: {
        lookup: (_guest, selection) => {
          if (settings.proposed !== undefined) {
            expect(selection).toEqual({ expectedState: 'VERIFIED', laneId: proposedLaneId });
          }
          const change = catalogAnswered ? settings.afterCatalog : undefined;
          const observed = {
            ...lane,
            ...proposedLanePatch(catalogAnswered, settings.proposed, lane),
            analyzerIdentity: change === 'analyzer' ? 'changed' : lane.analyzerIdentity,
            laneId: change === 'lane' ? id('8') : lane.laneId,
            profileFingerprint: change === 'profile' ? 'b'.repeat(64) : lane.profileFingerprint,
            sealRevision: change === 'seal' ? 2n : lane.sealRevision,
          };
          return record(
            'lane',
            change === 'missing'
              ? Option.none()
              : Option.some({
                  configurationGeneration: activeGeneration(),
                  groupUnits: pointers,
                  lane: observed,
                  marketId: tuple.marketId,
                  sliceState: 'ACTIVE',
                }),
          );
        },
      },
      groupHits: ownerGroupChecks(
        {
          categories: () => ownerGroups.categories,
          content: () => ownerGroups.content,
          observed: () =>
            Effect.sync(() => {
              steps.push('groups');
            }),
        },
        pointers,
      ),
    }),
  });
  const projection = CoreSearchProjectionStore.of({
    ...memory.projectionStore,
    readGeneration: (projectionUnit, operationalScope) =>
      Effect.gen(function* observeGeneration() {
        if (catalogAnswered) {
          steps.push('generation');
          if (settings.recheckDelay === true) {
            yield* TestClock.setTime(expiresAt);
          }
        }
        if (catalogAnswered && settings.afterCatalog === 'generation') {
          return yield* new CoreSearchProjectionUnavailable({
            code: 'core_search_projection_unavailable',
            reason: 'generation observation failed',
          });
        }
        const observed = yield* memory.projectionStore.readGeneration(projectionUnit, operationalScope);
        return catalogAnswered && settings.afterCatalog === 'active'
          ? { ...observed, activeRevision: (BigInt(observed.activeRevision) + 1n).toString() }
          : observed;
      }),
  });
  const roleKeys = () =>
    settings.dualRoles === 'collection' ? [{ kind: categoryKind } as const, axisKey] : [axisKey, rangeKey];
  const dualRoleCounts = roleKeys().map((key) => ({ facet: facetKeyOf(key), kind: 'terms', limit: 3 }) as const);
  const compiledInputs: Effect.Success<ReturnType<typeof compileFixtureComplete>>[] = [];
  let facetKeyReads = 0;
  const countKeyReads = (
    entries: readonly { readonly key: DiscoveryFacetKey; readonly value: DiscoveryFacetValue }[],
  ): typeof entries =>
    entries.map((entry) =>
      Object.defineProperty({ ...entry }, 'key', {
        enumerable: true,
        get: () => {
          facetKeyReads += 1;
          return entry.key;
        },
      }),
    );
  const makeQuery = (intent: DiscoveryIntent, total = true, group: 'CATEGORIES' | 'PRODUCTS' = 'PRODUCTS') => {
    const input = {
      group,
      include: { matchedMembers: 0, total },
      intent,
      pageSize: intent.kind === 'suggestions' ? 1 : 24,
      resolveTerms: ({ lane: serving }: DiscoveryContext, configuration: EffectiveSearchConfiguration) => {
        if (settings.publication === 'wide') {
          expect(serving.coreActiveRevision).toBe('9007199254740993');
        }
        const facetValues = settings.dualRoles === undefined ? singleRoleDictionary() : dualRoleDictionary();
        const singleDictionary = settings.range === undefined ? facetValues : [{ key: rangeKey, value: measurement }];
        const dictionary = settings.dualRanges === undefined ? singleDictionary : rangeDictionary;
        const terms = {
          analyzer: { capability: { kind: 'not_installed' } },
          facetValues:
            settings.facetEvidence === 'missing' || settings.range === 'unknown' || settings.axis === 'missing'
              ? []
              : countKeyReads(dictionary),
          metrics: {},
          protectedIdentityTerms: [],
        } as const;
        if (intent.kind === 'listing' && intent.filters !== undefined) {
          return record('plan', {
            ...terms,
            resolveListing: (read: ReadLaneFacets) => resolveLaneListing(intent, configuration, read),
          });
        }
        const facet = settings.axis === undefined ? encodeFacet : facetKeyOf(axisKey);
        const count =
          settings.range === undefined
            ? ({ facet, kind: 'terms', limit: 3 } as const)
            : ({ buckets: ['1'], facet: facetKeyOf(rangeKey), kind: 'range', unit: unitKey } as const);
        const termCandidates = settings.dualRoles === undefined ? [count] : dualRoleCounts;
        const candidates =
          settings.dualRanges === undefined
            ? termCandidates
            : rangeDictionary.map(
                ({ key, value }) => ({ facet: facetKeyOf(key), kind: 'range', unit: facetUnitOf(value) }) as const,
              );
        return record(
          'plan',
          intent.kind === 'listing'
            ? {
                ...terms,
                listingTerms: {
                  counts: settings.noCountCandidates === true ? [] : candidates,
                  filters: [],
                  metricFilters: [],
                },
              }
            : terms,
        );
      },
    };
    const context: Parameters<typeof runDiscoveryQuery>[1] = {
      call: standIn.call,
      scope,
      transaction: (body) =>
        Effect.sync(() => {
          transactions.push('transaction');
          if (catalogAnswered) {
            steps.push('recheck');
          }
        }).pipe(Effect.andThen(standIn.transaction(body))),
    };
    const request: DiscoveryQueryInput<never, never> =
      requestedMarketId === undefined ? input : { ...input, requestedMarketId };
    if (settings.completePlan !== 'substituted') {
      return { context, request };
    }
    const forgedRequest = {
      ...request,
      planCompleteListing: Effect.fnUntraced(function* substituteComplete(listingPlan: BuildCoreQueryInput) {
        const complete = yield* compileFixtureComplete(listingPlan, tenantId);
        return yield* record(
          pairStep,
          Option.some({
            completeInput: { ...complete, request: { ...complete.request, requestBinding: 'foreign-relation' } },
            listingPlan,
          }),
        );
      }),
    };
    return { context, request: forgedRequest };
  };
  const capabilities = queryCapabilities(settings);
  const searchCapabilities = yield* Layer.build(capabilities);
  const provideQuery = <A, E, R>(query: Effect.Effect<A, E, R>) => {
    const withPlanner =
      settings.completePlan === 'matches' || settings.completePlan === 'different'
        ? query.pipe(
            Effect.provideService(CompleteListingPlanner, {
              compile: Effect.fnUntraced(function* compile(listingPlan, admittedScope) {
                expect(admittedScope).toBe(scope);
                const complete = yield* compileFixtureComplete(listingPlan, tenantId);
                compiledInputs.push(complete);
                return yield* record(
                  pairStep,
                  Option.some({
                    completeInput: complete,
                    listingPlan:
                      settings.completePlan === 'matches'
                        ? listingPlan
                        : { ...listingPlan, profileFingerprint: 'b'.repeat(64) },
                  }),
                );
              }),
            }),
          )
        : query;
    const provided = Effect.scopedWith(
      Effect.fnUntraced(function* readWithFreshCache(cacheScope: Scope.Scope) {
        return yield* withPlanner.pipe(
          Effect.provideService(CoreSearchProjectionStore, projection),
          Effect.provideService(
            DiscoveryReadStores,
            DiscoveryReadStores.of({
              forLane: () => Effect.succeed(withGroupPages(store, groupPages, groupRequests)),
            }),
          ),
          Effect.provideContext(searchCapabilities),
          Effect.provideContext(yield* Layer.buildWithScope(EffectiveConfigurationCacheLive, cacheScope)),
        );
      }),
    );
    return settings.noKeyring === true ? provided : provided.pipe(Effect.provideService(CursorKeyring, tracedKeys));
  };
  const runResult = (intent: DiscoveryIntent, total = true, group: 'CATEGORIES' | 'PRODUCTS' = 'PRODUCTS') => {
    const { context, request } = makeQuery(intent, total, group);
    const runProposed = Effect.gen(function* runProposed() {
      const binding = yield* standIn.transaction(
        Effect.fnUntraced(function* resolveProposed(services, { operationAt }) {
          const observed = yield* readBoundLane(
            guest,
            services.directory,
            scope,
            operationAt,
            proposedLaneId,
            'VERIFIED',
          );
          const discovery = { ...observed, guest };
          const configuration = yield* readEffectiveConfiguration(
            discovery,
            services.configuration,
            scope,
            undefined,
            revisionSelector,
          );
          return {
            configuration:
              settings.provenance === 'reordered'
                ? { ...configuration, provenance: new Map([...configuration.provenance].toReversed()) }
                : configuration,
            configurationSelector: revisionSelector,
            discovery,
            emitContinuation: false,
            expectedState: 'VERIFIED',
          } as const;
        }),
      );
      return yield* runBoundDiscoveryQuery(request, binding, context);
    });
    return provideQuery(
      Effect.gen(function* executeQuery() {
        if (settings.proposed !== undefined) {
          return yield* runProposed;
        }
        return settings.restart === true
          ? yield* withPublicationRestart(context, (attempt) => runDiscoveryQuery(request, attempt))
          : yield* runDiscoveryQuery(request, context);
      }),
    );
  };
  const runOptional = (intent: DiscoveryIntent) =>
    provideQuery(
      Effect.gen(function* executeOptional() {
        const { context, request } = makeQuery(intent);
        const binding = yield* resolveServingDiscoveryBinding(request, context);
        if ('kind' in binding) {
          return yield* Effect.die('Expected admitted optional group binding');
        }
        const released = yield* runBoundDiscoveryQuery(
          { ...request, groups: { CATEGORIES: 2, CONTENT: 2 }, pageSize: 1 },
          binding,
          context,
        );
        const { proof } = readVerifiedDiscoveryPage(released.verifiedPage);
        return { proof, value: 'optional groups' };
      }),
    );
  const run = (intent: DiscoveryIntent, total = true, group: 'CATEGORIES' | 'PRODUCTS' = 'PRODUCTS') =>
    Effect.map(runResult(intent, total, group), (result) => {
      if (result.kind !== 'page') {
        return result;
      }
      const { page: raw } = readVerifiedDiscoveryPage(result.verifiedPage);
      const { facets: answered, next, total: exact } = result.page;
      // A listing whose counts have an installed source answers its groups as ready.
      const facets = answered.state === 'ready' ? answered.groups : answered;
      const projected = { counts: raw.counts, facets, hits: raw.hits, kind: result.kind };
      const withTotal = exact === undefined ? projected : { ...projected, total: exact };
      return next === undefined ? withTotal : { ...withTotal, next };
    });
  const intent = yield* decodeListing(settings.empty === true ? { ...requestInput, query: 'unmatched' } : requestInput);
  const publish = Effect.sync(() => {
    lane = {
      ...lane,
      coreActiveRevision: BigInt(published.activeRevision),
      coreInvalidationRevision: BigInt(published.invalidationRevision),
    };
  });
  return {
    changeConfiguration: Effect.sync(() => {
      configurationChanged = true;
    }),
    changePolicy: (patch: Partial<typeof policy>) =>
      Effect.sync(() => {
        policy = { ...policy, ...patch };
        policyGeneration += 1;
      }),
    compiledInputs,
    cursors,
    expiresAt,
    facetKeyReads: () => facetKeyReads,
    groupRequests,
    intent,
    invalidate,
    makeQuery,
    ownerGroups,
    provideQuery,
    providerPages,
    publish,
    requests,
    run,
    runOptional,
    runResult,
    startedAt: DateTime.toEpochMillis(now),
    steps,
    transactions,
    updateLane: (patch: Partial<typeof lane>) =>
      Effect.sync(() => {
        lane = { ...lane, ...patch };
      }),
  };
});

const expectReleaseOrder = (steps: readonly string[], seal: boolean) => {
  expect(steps).toEqual([...prefix, coverageStep, catalogStep, ...recheck, ...(seal ? [keyStep] : [])]);
};
type QueryFailure = Effect.Error<ReturnType<Effect.Success<ReturnType<typeof fixture>>['run']>>;
const expectUnavailable = (failure: QueryFailure) => {
  expect(Schema.is(QueryUnavailable)(failure)).toBe(true);
  expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
  expect(failure).not.toHaveProperty('hits');
  expect(failure).not.toHaveProperty('counts');
  expect(failure).not.toHaveProperty('facets');
  expect(failure).not.toHaveProperty('total');
  expect(failure).not.toHaveProperty('next');
  expect(failure).not.toHaveProperty('verifiedPage');
};

describe('shared discovery pipeline', () => {
  it.effect('releases a relevance page only before the separate scheduled pin deadline', () =>
    Effect.forEach(
      [0, 1, 2],
      (ownerDelay) =>
        Effect.gen(function* checkScheduledPin() {
          const { requests, runResult, steps } = yield* fixture({ ownerDelay, releaseAfter: 2 });
          const intent = yield* decodeFullSearch({ languageTag, pageSize: 1, query: 'table' });
          if (ownerDelay === 0) {
            expect(yield* runResult(intent)).toMatchObject({ kind: 'page', page: { next: expect.any(String) } });
          } else {
            expectUnavailable(yield* Effect.flip(runResult(intent)));
            expect(steps).not.toContain(keyStep);
          }
          expect(requests).toHaveLength(1);
          expect(steps).toContain(coverageStep);
          expect(steps).toContain(catalogStep);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('expires a sealed cursor at the local deadline independently of the lane release gate', () =>
    Effect.gen(function* checkCursorDeadline() {
      const { intent, requests, runResult, startedAt, steps, updateLane } = yield* fixture({
        deadlineOnly: true,
        ownerDelay: 0,
        releaseAfter: 2,
      });
      const first = yield* runResult(intent);
      if (first.kind !== 'page' || first.page.next === undefined) {
        yield* Effect.die('Expected a cursor before the local deadline');
        return;
      }
      const continued = yield* decodeListing({ ...requestInput, cursor: first.page.next });
      // Remove only the local release gate. The cursor binding and issued seal have not changed.
      yield* updateLane({ releaseDeadline: null });
      yield* TestClock.setTime(startedAt + 1);
      expect(yield* runResult(continued)).toMatchObject({ kind: 'page' });
      yield* TestClock.setTime(startedAt + 2);
      const before = steps.length;
      expect(yield* Effect.flip(runResult(continued))).toBeInstanceOf(RestartRequired);
      expect(steps.slice(before)).toContain(keyStep);
      expect(requests).toHaveLength(2);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects a deadline-only change after Catalog, including null transitions', () =>
    Effect.forEach(
      [{ changedDeadline: 30 }, { changedDeadline: null, releaseAfter: 20 }, { changedDeadline: 30, releaseAfter: 20 }],
      (settings) =>
        Effect.gen(function* checkDeadlineDrift() {
          const { intent, runResult, steps } = yield* fixture(settings);
          expectUnavailable(yield* Effect.flip(runResult(intent)));
          expect(steps).toContain(catalogStep);
          expect(steps).not.toContain(keyStep);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps the raw terminal fact and original proof private, and rereads the same binding without owners', () =>
    Effect.forEach(
      [false, true],
      (empty) =>
        Effect.gen(function* checkObservation() {
          const { intent, requests, runResult, steps, updateLane } = yield* fixture({ empty, noKeyring: true });
          const result = yield* runResult(intent);
          if (result.kind !== 'page') {
            yield* Effect.die('Expected a verified page');
            return;
          }
          const observation = readVerifiedDiscoveryPage(result.verifiedPage);
          expect(observation.page.total).toBe(empty ? 0 : 2);
          expect(observation.page.next === undefined).toBe(empty);
          expect(observation.slots).toHaveLength(1);
          expect(observation.identity).toEqual(observation.evidence.identity);
          expect(Object.keys(result.verifiedPage)).toEqual([]);
          expect(Object.keys(result.page).toSorted()).toEqual(['facets', 'total']);
          expect(yield* observation.rereadIdentity()).toEqual(observation.identity);
          const before = steps.length;
          yield* updateLane({ coreActiveRevision: 999n });
          expectUnavailable(yield* Effect.flip(observation.rereadIdentity()));
          expect(steps.slice(before)).toEqual(recheck);
          expect(requests).toHaveLength(1);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('binds only a paired complete listing whose compiled request matches the Product read', () =>
    Effect.forEach(
      ['matches', 'different'] as const,
      (completePlan) =>
        Effect.gen(function* checkPair() {
          const { compiledInputs, requests, runResult, steps } = yield* fixture({ completePlan });
          const intent = yield* decodeListing({ ...requestInput, sort: 'RELEVANCE' });
          const result = yield* runResult(intent);
          if (result.kind !== 'page') {
            yield* Effect.die('Expected the paired Product listing');
            return;
          }
          expect(steps.slice(0, prefix.length + 1)).toEqual([...prefix.slice(0, -1), pairStep, 'core']);
          expect(requests).toHaveLength(1);
          const observation = readVerifiedDiscoveryPage(result.verifiedPage);
          if (completePlan === 'matches') {
            const [complete] = compiledInputs;
            if (complete === undefined) {
              yield* Effect.die('Expected the trusted compiler input');
              return;
            }
            const requestBinding = coreSearchStableDigest(requests[0]);
            expect(observation.completeInput).toEqual(complete);
            expect(observation.completeInput?.request.requestBinding).toBe(requestBinding);
            Reflect.set(complete.request, 'requestBinding', 'foreign-relation');
            expect(readVerifiedDiscoveryPage(result.verifiedPage).completeInput?.request.requestBinding).toBe(
              requestBinding,
            );
          } else {
            expect(observation).not.toHaveProperty('completeInput');
          }
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('does not trust a request callback that substitutes only the complete relation', () =>
    Effect.gen(function* rejectSubstitution() {
      const trusted = yield* fixture({ completePlan: 'matches' });
      const untrusted = yield* fixture({ completePlan: 'substituted' });
      const intent = yield* decodeListing({ ...requestInput, sort: 'RELEVANCE' });
      const trustedResult = yield* trusted.runResult(intent);
      const result = yield* untrusted.runResult(intent);
      if (result.kind !== 'page' || trustedResult.kind !== 'page') {
        return yield* Effect.die('Expected both Product listing reads');
      }
      expect(trusted.requests).toHaveLength(1);
      expect(untrusted.requests).toEqual(trusted.requests);
      expect(untrusted.steps).not.toContain(pairStep);
      expect(readVerifiedDiscoveryPage(trustedResult.verifiedPage)).toHaveProperty('completeInput');
      expect(readVerifiedDiscoveryPage(result.verifiedPage)).not.toHaveProperty('completeInput');
      return yield* Effect.void;
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('materializes the named revision and compares complete provenance by path', () =>
    Effect.forEach(
      ['moved', 'reordered', 'unchanged'] as const,
      (provenance) =>
        Effect.gen(function* checkProvenance() {
          const { intent, runResult, steps } = yield* fixture({ proposed: 'stable', provenance });
          const result = runResult(intent);
          if (provenance === 'moved') {
            expectUnavailable(yield* Effect.flip(result));
            expect(steps).not.toContain(keyStep);
            expect(steps).not.toContain('generation');
          } else {
            expect(yield* result).toMatchObject({ kind: 'page' });
            expect(steps.at(-1)).toBe('generation');
          }
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'verifies optional-only groups once beside a one-hit Product page that is never shown, with no cursor',
    () =>
      Effect.gen(function* checkOptionalOnly() {
        const { intent, requests, runOptional, startedAt, steps } = yield* fixture({
          deadlineOnly: true,
          releaseAfter: 30,
        });
        const { proof, value } = yield* runOptional(intent);
        expect(value).toBe('optional groups');
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({ pageSize: 1 });
        expect(requests[0]).not.toHaveProperty('after');
        expect(steps).toEqual([...prefix, coverageStep, catalogStep, ...recheck, 'groups', keyStep]);
        expect(proof.allowsReleaseAt(DateTime.makeUnsafe(startedAt + 29))).toBe(true);
        expect(proof.allowsReleaseAt(DateTime.makeUnsafe(startedAt + 30))).toBe(false);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds optional groups when the bound profile or attribute roles do not match', () =>
    Effect.forEach(
      [{ profileMismatch: true }, { attributeBindingsMismatch: true }],
      (settings) =>
        Effect.gen(function* checkOptionalProfile() {
          const { intent, requests, runOptional, steps } = yield* fixture(settings);
          expectUnavailable(yield* Effect.flip(runOptional(intent)));
          expect(requests).toHaveLength(0);
          expect(steps).toEqual(prefix.slice(0, 4));
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('does not allow a genuine handle’s constructor to mint a replacement page', () =>
    Effect.gen(function* rejectReplacement() {
      const { intent, runResult } = yield* fixture();
      const result = yield* runResult(intent);
      if (result.kind !== 'page') {
        yield* Effect.die('Expected a genuine verified page');
        return;
      }
      const observation = readVerifiedDiscoveryPage(result.verifiedPage);
      const replacement = { ...observation, page: { ...observation.page, hits: [] } };
      const prototype: unknown = Object.getPrototypeOf(result.verifiedPage);
      if (!Schema.is(Schema.ObjectKeyword)(prototype)) {
        yield* Effect.die('Expected the verified-page prototype');
        return;
      }
      const Constructor = prototype.constructor;
      expect(Constructor).toBeInstanceOf(Function);
      expect(() => Reflect.construct(Constructor, [replacement])).toThrow();
      expect(() => Reflect.construct(Constructor, [Symbol('outside mint'), replacement])).toThrow();
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rereads Core-only and named-configuration-only changes without rerunning the request', () =>
    Effect.forEach(
      ['core', 'configuration'] as const,
      (change) =>
        Effect.gen(function* checkLaterDrift() {
          const { changeConfiguration, intent, invalidate, requests, runResult, steps } = yield* fixture({
            proposed: 'stable',
          });
          const result = yield* runResult(intent);
          if (result.kind !== 'page') {
            yield* Effect.die('Expected a verified proposed page');
            return;
          }
          const observation = readVerifiedDiscoveryPage(result.verifiedPage);
          expect(yield* observation.rereadIdentity()).toEqual(observation.identity);
          yield* change === 'core' ? invalidate : changeConfiguration;
          const before = steps.length;
          expectUnavailable(yield* Effect.flip(observation.rereadIdentity()));
          expect(steps.slice(before)).toEqual([
            'recheck',
            'lane',
            'configuration',
            'configuration',
            ...(change === 'core' ? ['generation'] : []),
          ]);
          expect(requests).toHaveLength(1);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('executes a named revision against its exact VERIFIED unit without admitting or using a continuation', () =>
    Effect.forEach(
      ['stable', 'initial-binding', 'bindings', 'revision', 'state'] as const,
      (proposed) =>
        Effect.gen(function* checkBoundRun() {
          const { intent, requests, runResult, steps } = yield* fixture({ proposed });
          const withCursor = { ...intent, cursor: 'not-an-openable-cursor' };
          if (proposed === 'stable') {
            const result = yield* runResult(withCursor);
            if (result.kind !== 'page') {
              yield* Effect.die('Expected a verified proposed page');
              return;
            }
            expect(result.page).not.toHaveProperty('next');
            const observation = readVerifiedDiscoveryPage(result.verifiedPage);
            expect(observation.page.next).toBeDefined();
            expect(observation.continuation).toBe(false);
          } else {
            expectUnavailable(yield* Effect.flip(runResult(withCursor)));
          }
          if (proposed === 'initial-binding') {
            expect(requests).toHaveLength(0);
            expect(steps).not.toContain(coverageStep);
            expect(steps).not.toContain(catalogStep);
            return;
          }
          expect(requests).toHaveLength(1);
          expect(requests[0]).toMatchObject({
            lexical: { request: { policy: { synonyms: false } } },
            unit: { projection: { sliceKey: proposedLaneId } },
          });
          expect(requests[0]).not.toHaveProperty('after');
          expect(steps).not.toContain('admit');
          expect(steps).not.toContain(keyStep);
          expect(steps.filter((step) => step === coverageStep || step === catalogStep)).toEqual([
            coverageStep,
            catalogStep,
          ]);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('releases the exact page and re-admits an unchanged Core keyset decoded from the public token', () =>
    Effect.gen(function* checkRoundTrip() {
      const { cursors, intent, requests, run, runResult, steps } = yield* fixture();
      const page = yield* run(intent);
      expect(page).toMatchObject({
        counts: [{ values: [{ count: 2 }] }],
        hits: [expect.anything()],
        kind: 'page',
        next: expect.any(String),
        total: 2,
      });
      expectReleaseOrder(steps, true);
      expect(requests[0]).toMatchObject({ counts: [{ facet: encodeFacet }], include: { total: true }, pageSize: 1 });
      if (page.kind !== 'page' || !('next' in page)) {
        yield* Effect.die('Expected a nonterminal page');
        return;
      }
      const response = yield* mapDiscoveryOutcome(intent, {
        appliedSort: requestInput.sort,
        kind: 'listing',
        metricScope: 'MATCHING_SELECTIONS',
        products: {
          hits: page.hits.map(({ document }) => ({
            identity: { kind: productKind, productRef: document.ref },
            matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
            title: document.title,
          })),
          next: page.next,
          total: { kind: 'exact', value: 2 },
        },
        sorts: ['RELEVANCE', 'TITLE_ASC', 'TITLE_DESC'],
      });
      const wire = yield* Schema.decodeUnknownEffect(DiscoveryResponseSchema, parse)(response);
      if (wire.state !== 'results' || wire.products.next === undefined) {
        yield* Effect.die('Expected a public continuation');
        return;
      }
      const continuation = yield* decodeListing({ ...requestInput, cursor: wire.products.next });
      const firstSteps = steps.length;
      const terminal = yield* runResult(continuation);
      if (terminal.kind !== 'page') {
        yield* Effect.die('Expected a terminal continuation page');
        return;
      }
      const observation = readVerifiedDiscoveryPage(terminal.verifiedPage);
      expect(observation).toMatchObject({ continuation: true, page: { hits: [expect.anything()], total: 2 } });
      expect(observation.page.next).toBeUndefined();
      expect(terminal.page).not.toHaveProperty('next');
      expect(requests[1]?.after).toEqual(cursors[0]);
      expect(steps.slice(firstSteps)).toEqual([
        'admit',
        'lane',
        'configuration',
        'plan',
        keyStep,
        'core',
        coverageStep,
        catalogStep,
        ...recheck,
      ]);
      const changed = yield* decodeListing({ ...requestInput, cursor: wire.products.next, query: 'changed intent' });
      const rejected = yield* Effect.flip(run(changed));
      expect(yield* mapDiscoveryOutcome(changed, rejected)).toEqual({ state: 'restart_required' });
      expect(requests).toHaveLength(2);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('restarts a withdrawn category continuation, answers it afresh as empty and keeps dictionary outages', () =>
    Effect.gen(function* withdrawnCategory() {
      const filters = {
        categories: [
          {
            moduleId: 'commerce.catalog',
            resourceId: id('2'),
            resourceType: 'commerce.catalog.product-category',
            tenantId,
          },
        ],
      };
      const intent = yield* decodeListing({ ...requestInput, filters });
      const original = yield* fixture({ categoryDictionary: 'available', ownerDelay: 0 });
      const first = yield* original.run(intent);
      if (!('next' in first)) {
        yield* Effect.die('Expected a filtered continuation');
        return;
      }
      const continued = yield* decodeListing({ ...requestInput, cursor: first.next, filters });
      expect(yield* original.run(continued)).toMatchObject({ hits: [expect.anything()], total: 2 });
      // Same public intent but a different compiled request (total omitted) cannot reuse the keyset.
      expect(yield* Effect.flip(original.run(continued, false))).toBeInstanceOf(RestartRequired);
      expect(original.requests).toHaveLength(2);

      const outage = yield* fixture({ categoryDictionary: 'outage', restart: true });
      const observed = yield* observeGuestRefusal(outage.runResult(continued));
      expect(observed.refusal).toBe('FacetDictionaryReadFailed');
      expectUnavailable(observed.failure);
      expect(outage.steps).toContain('dictionary');
      expect(outage.requests).toHaveLength(0);

      // The replacement no longer carries the Category on any released Product.
      const replacement = yield* fixture({
        categoryDictionary: 'withdrawn',
        empty: true,
        publication: 'window',
        restart: true,
      });
      yield* replacement.publish;
      const failure = yield* Effect.flip(replacement.run(continued));
      expect(yield* mapDiscoveryOutcome(continued, failure)).toEqual({ state: 'restart_required' });
      expect(replacement.steps).not.toContain('dictionary');
      expect(replacement.requests).toHaveLength(0);
      // Asked afresh it is a valid filter with nothing to show: a complete empty page, not an outage (#1625, #1684).
      expect(yield* replacement.run(intent)).toMatchObject({ hits: [], total: 0 });
      expect(replacement.steps).toContain('dictionary');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'names a moved facet dictionary publication as FacetDictionaryPublicationMoved on the Guest timing record',
    () =>
      Effect.gen(function* movedCategoryDictionary() {
        const filters = {
          categories: [
            {
              moduleId: 'commerce.catalog',
              resourceId: id('2'),
              resourceType: 'commerce.catalog.product-category',
              tenantId,
            },
          ],
        };
        const intent = yield* decodeListing({ ...requestInput, filters });
        // Without restart the context has no fast handle, so the moved publication takes the non-fast refusal path.
        const moved = yield* fixture({ categoryDictionary: 'moved' });
        const observed = yield* observeGuestRefusal(moved.runResult(intent));
        expect(observed.refusal).toBe('FacetDictionaryPublicationMoved');
        expectUnavailable(observed.failure);
        expect(moved.steps).toContain('dictionary');
        expect(moved.requests).toHaveLength(0);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('forwards only an explicit market selection through admission and coverage', () =>
    Effect.gen(function* checkMarketSelection() {
      const defaulted = yield* fixture();
      expect(yield* defaulted.run(defaulted.intent)).toMatchObject({ kind: 'page', next: expect.any(String) });
      expectReleaseOrder(defaulted.steps, true);

      const explicit = yield* fixture({ requestedMarketId: tuple.marketId });
      expect(yield* explicit.run(explicit.intent)).toMatchObject({ kind: 'page', next: expect.any(String) });
      expectReleaseOrder(explicit.steps, true);

      const mismatch = yield* fixture({ requestedMarketId: 'other-market' });
      expectUnavailable(yield* Effect.flip(mismatch.run(mismatch.intent)));
      expect(mismatch.steps).toEqual(['admit']);
      expect(mismatch.transactions).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('ends a decoded blank query immediately after guest admission', () =>
    Effect.gen(function* checkBlank() {
      const { requests, run, steps, transactions } = yield* fixture();
      const blank = yield* decodeFullSearch({ languageTag, pageSize: 1, query: '  \t  ' });
      expect(yield* run(blank)).toStrictEqual({ kind: 'empty_query' });
      expect(steps).toEqual(['admit']);
      expect(transactions).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('checks both owners on zero hits and omits unrequested aggregates', () =>
    Effect.gen(function* checkEmpty() {
      const { intent, requests, run, steps } = yield* fixture({ empty: true });
      const result = yield* run({ ...intent, facets: 'omit' }, false);
      expect(result).toMatchObject({ counts: [], hits: [], kind: 'page' });
      expect(result).not.toHaveProperty('total');
      expect(requests[0]).toMatchObject({ counts: [], include: { total: false }, pageSize: 1 });
      expectReleaseOrder(steps, false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('discards hits, totals, facets and next for stale or unverifiable owner stamps', () =>
    Effect.forEach(
      [
        { coverageStatus: stale },
        { catalogStale: true },
        { coverageStatus: 'UNVERIFIABLE', empty: true },
      ] satisfies readonly Settings[],
      (settings) =>
        Effect.gen(function* checkReleaseFailure() {
          const { intent, run, steps } = yield* fixture(settings);
          expectUnavailable(yield* Effect.flip(run(intent)));
          expect(steps).toEqual([...prefix, coverageStep, ...(settings.catalogStale === true ? [catalogStep] : [])]);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects a stale continuation after forwarding the unchanged Core cursor, without resealing', () =>
    Effect.forEach(
      [catalogStep, coverageStep] as const,
      (staleContinuation) =>
        Effect.gen(function* checkStaleContinuation() {
          const { cursors, intent, requests, run, steps } = yield* fixture({ staleContinuation });
          const first = yield* run(intent);
          if (!('next' in first)) {
            yield* Effect.die('Expected continuation before the owner stamp changed');
            return;
          }
          const continuation = yield* decodeListing({ ...requestInput, cursor: first.next });
          expectUnavailable(yield* Effect.flip(run(continuation)));
          expect(requests[1]?.after).toEqual(cursors[0]);
          expect(cursors[1]).toBeDefined();
          expect(steps.filter((step) => step === keyStep)).toHaveLength(2);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds nonterminal pages at hard ends and at a fractional Catalog edge', () =>
    Effect.forEach(
      ['catalog', 'coverage', 'guest', 'lane', 'material'] as const,
      (expires) =>
        Effect.gen(function* checkHorizon() {
          const { cursors, intent, run, steps } = yield* fixture({ expires });
          expectUnavailable(yield* Effect.flip(run(intent)));
          expect(cursors[0]).toBeDefined();
          expectReleaseOrder(steps, false);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('halts at the first unavailable owner and emits no partial output', () =>
    Effect.forEach(
      ['admit', catalogStep, coverageStep] as const,
      (unavailableOwner) =>
        Effect.gen(function* checkOwnerFailure() {
          const { intent, run, steps } = yield* fixture({ unavailableOwner });
          expectUnavailable(yield* Effect.flip(run(intent)));
          const order = [...prefix, coverageStep, catalogStep];
          expect(steps).toEqual(order.slice(0, order.indexOf(unavailableOwner) + 1));
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds populated and empty pages while Core is ahead of the published lane', () =>
    Effect.forEach(
      [false, true],
      (empty) =>
        Effect.gen(function* checkPublicationWindow() {
          const { intent, publish, run, steps } = yield* fixture({ empty, publication: 'window' });
          expectUnavailable(yield* Effect.flip(run(intent)));
          expect(steps).toEqual(prefix);
          yield* publish;
          steps.length = 0;
          expect(yield* run(intent)).toMatchObject({ kind: 'page', total: empty ? 0 : 2 });
          expectReleaseOrder(steps, !empty);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects missing counters and independent revision mismatches before the verifier calls', () =>
    Effect.forEach(
      ['absent', 'active', 'invalidation', 'wide'] as const,
      (publication) =>
        Effect.gen(function* checkCounters() {
          const { intent, run, steps } = yield* fixture({ publication });
          expectUnavailable(yield* Effect.flip(run(intent)));
          expect(steps).toEqual(publication === 'absent' ? prefix.slice(0, 2) : prefix);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('checks the newly observed publication after both owners answer CURRENT', () =>
    Effect.forEach(
      [
        'active',
        'analyzer',
        'configuration',
        'generation',
        'invalidation',
        'lane',
        'missing',
        'profile',
        'seal',
      ] as const,
      (afterCatalog) =>
        Effect.gen(function* checkFreshness() {
          const { intent, run, steps } = yield* fixture({ afterCatalog });
          expectUnavailable(yield* Effect.flip(run(intent)));
          expect(steps.slice(0, prefix.length + 4)).toEqual([...prefix, coverageStep, catalogStep, 'recheck', 'lane']);
          expect(steps).not.toContain(keyStep);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('answers from the new publication when a catch-up re-seals the lane during the read', () =>
    Effect.gen(function* checkRestart() {
      const resealed = yield* fixture({ reseal: true, restart: true });
      expect(yield* resealed.run(resealed.intent)).toMatchObject({ kind: 'page', total: 2 });
      // The first attempt is refused at its recheck, the moved seal is observed, and the second attempt is released.
      expect(resealed.steps.filter((step) => step === 'admit')).toHaveLength(2);
      const refused = [...prefix, coverageStep, catalogStep, ...recheck, 'recheck', 'lane', 'admit'];
      expect(resealed.steps.slice(0, refused.length)).toEqual(refused);

      // A refusal on an unchanged publication is answered as it is.
      const profile = yield* fixture({ afterCatalog: 'profile', restart: true });
      expectUnavailable(yield* Effect.flip(profile.run(profile.intent)));
      expect(profile.steps.filter((step) => step === 'admit')).toHaveLength(1);

      // Core ahead of the lane is a publication in progress; the read is retried a bounded number of times.
      const window = yield* fixture({ publication: 'window', restart: true });
      expectUnavailable(yield* Effect.flip(window.run(window.intent)));
      expect(window.steps.filter((step) => step === 'admit')).toHaveLength(3);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds a nonterminal page after a coherent configuration activation', () =>
    Effect.gen(function* checkActivation() {
      const activated = yield* fixture({ afterCatalog: 'activation' });
      expectUnavailable(yield* Effect.flip(activated.run(activated.intent)));
      expect(activated.cursors[0]).toBeDefined();
      expect(activated.steps).toEqual([
        ...prefix,
        coverageStep,
        catalogStep,
        ...recheck.slice(0, -1),
        revisionStep,
        configurationStep,
        'generation',
      ]);
      expect(activated.steps).not.toContain(keyStep);

      const inconsistent = yield* fixture({ afterCatalog: 'configuration' });
      expectUnavailable(yield* Effect.flip(inconsistent.run(inconsistent.intent)));
      expect(inconsistent.steps).toEqual([...prefix, coverageStep, catalogStep, ...recheck.slice(0, -1)]);

      const unchanged = yield* fixture();
      expect(yield* unchanged.run(unchanged.intent)).toMatchObject({ kind: 'page', next: expect.any(String) });
      expectReleaseOrder(unchanged.steps, true);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('samples release only after the local recheck finishes', () =>
    Effect.gen(function* checkLateRecheck() {
      const { intent, run, steps } = yield* fixture({ recheckDelay: true });
      expectUnavailable(yield* Effect.flip(run(intent)));
      expectReleaseOrder(steps, false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('mints no verified observation when cursor sealing fails', () =>
    Effect.gen(function* checkFailedSeal() {
      const { intent, runResult, steps } = yield* fixture();
      yield* Effect.acquireUseRelease(
        Effect.sync(() => rs.spyOn(globalThis.crypto.subtle, 'encrypt').mockRejectedValue(new Error('Sealing failed'))),
        () =>
          runResult(intent).pipe(
            Effect.flip,
            Effect.tap((failure) => Effect.sync(() => expectUnavailable(failure))),
          ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      expectReleaseOrder(steps, true);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds the whole page when successful encryption finishes at the hard end', () =>
    Effect.gen(function* checkLateSeal() {
      const { expiresAt, intent, run, steps } = yield* fixture();
      const entered = Promise.withResolvers<boolean>();
      const resume = Promise.withResolvers<boolean>();
      const encrypt = globalThis.crypto.subtle.encrypt.bind(globalThis.crypto.subtle);
      yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          rs.spyOn(globalThis.crypto.subtle, 'encrypt').mockImplementation(async (...args) => {
            const bytes = await encrypt(...args);
            entered.resolve(true);
            await resume.promise;
            return bytes;
          }),
        ),
        () =>
          Effect.gen(function* holdEncryption() {
            const query = yield* Effect.forkChild(Effect.flip(run(intent)));
            yield* Effect.promise(() => entered.promise);
            expectReleaseOrder(steps, true);
            yield* TestClock.setTime(expiresAt);
            resume.resolve(true);
            expectUnavailable(yield* Fiber.join(query));
          }),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('does not open or seal an oversized suggestions continuation', () =>
    Effect.gen(function* checkSuggestions() {
      const { cursors, run, steps } = yield* fixture({ longTitle: true });
      const suggestions = yield* decodeSuggestions({ languageTag, query: 'table' });
      const result = yield* run(suggestions);
      expect(result).toMatchObject({ hits: [expect.anything()], kind: 'page' });
      expect(result).not.toHaveProperty('next');
      expect(cursors[0]).toBeDefined();
      expectReleaseOrder(steps, false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('merges reordered equivalent role counts into one valid public group', () =>
    Effect.gen(function* checkEquivalentCounts() {
      const { facetKeyReads, intent, run, steps } = yield* fixture({ dualRoles: 'equivalent' });
      const page = yield* run(intent);
      // 4 entries grouped once, plus one read per released value (2 counts x 2 values).
      // A filter of the whole dictionary per count would read 2 x 4 + 4 = 12.
      expect(facetKeyReads()).toBe(8);
      expect(page).toMatchObject({
        counts: [{ values: [{ count: 2 }, { count: 2 }] }, { values: [{ count: 2 }, { count: 2 }] }],
        facets: [{ key: { kind: 'attribute' }, kind: 'values', values: [{ count: 2 }, { count: 2 }] }],
        kind: 'page',
        next: expect.any(String),
      });
      if (page.kind !== 'page') {
        yield* Effect.die('Expected released facets');
        return;
      }
      expect(yield* Schema.decodeUnknownEffect(FacetGroupsSchema, parse)(page.facets)).toEqual(page.facets);
      // The release recheck reads the revision the lane was bound under, which is this generation's: it proves the
      // generation with one head read and takes the configuration the bind already resolved.
      expect(steps).toEqual([...configuredPrefix, coverageStep, catalogStep, ...recheck, keyStep]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('withholds different prospective counts or different bucket sets for one public key', () =>
    Effect.forEach(
      ['counts', 'values'] as const,
      (dualRoles) =>
        Effect.gen(function* checkConflictingCounts() {
          const { cursors, intent, run, steps } = yield* fixture({ dualRoles });
          expectUnavailable(yield* Effect.flip(run(intent)));
          expect(cursors[0]).toBeDefined();
          expect(steps).toEqual(configuredPrefix);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects a mixed-tenant facet collection even when its groups have distinct keys', () =>
    Effect.gen(function* checkCollection() {
      const { cursors, intent, requests, run, steps } = yield* fixture({ dualRoles: 'collection' });
      const failure = yield* Effect.flip(run(intent));
      expectUnavailable(failure);
      const cause: unknown = Object.getOwnPropertyDescriptor(failure, 'cause')?.value;
      expect(Redacted.isRedacted(cause) ? Redacted.value(cause) : undefined).toMatchObject({
        message: expect.stringContaining('Every facet group of an answer must belong to one Tenant'),
      });
      expect(cursors[0]).toBeDefined();
      expect(requests[0]?.counts).toHaveLength(2);
      expect(steps).toEqual(configuredPrefix);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('resolves a populated axis bucket only through its exact internal facet key', () =>
    Effect.gen(function* checkAxis() {
      const valid = yield* fixture({ axis: 'valid' });
      expect(yield* valid.run(valid.intent)).toMatchObject({
        facets: [{ key: { kind: 'attribute' }, kind: 'values', values: [{ count: 2, value: { kind: 'controlled' } }] }],
        kind: 'page',
      });
      expectReleaseOrder(valid.steps, true);
      yield* Effect.forEach(
        ['descriptive', 'foreign', 'missing'] as const,
        (axis) =>
          Effect.gen(function* checkRejectedAxis() {
            const rejected = yield* fixture({ axis });
            expectUnavailable(yield* Effect.flip(rejected.run(rejected.intent)));
            expect(rejected.steps).toEqual(prefix);
          }),
        { discard: true },
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reconciles populated ranges only when their public identity and exact facts agree', () =>
    Effect.forEach(
      ['equivalent', 'extrema', 'binding', 'units'] as const,
      (dualRanges) =>
        Effect.gen(function* checkPopulatedRanges() {
          const { cursors, intent, requests, run, steps } = yield* fixture({ dualRanges });
          if (dualRanges === 'extrema' || dualRanges === 'binding') {
            expectUnavailable(yield* Effect.flip(run(intent)));
            expect(steps).toEqual(configuredPrefix);
          } else {
            const page = yield* run(intent);
            if (page.kind !== 'page') {
              yield* Effect.die('Expected released ranges');
              return;
            }
            expect(page.counts).toMatchObject([
              { max: '4', min: '3' },
              dualRanges === 'equivalent' ? { max: '4.00', min: '3.0' } : { max: '4', min: '3' },
            ]);
            const publicRange = { key: { kind: 'attribute' }, kind: 'range', max: '4', min: '3' };
            const first = { ...publicRange, unitRef: { resourceId: id('7') } };
            const second = { ...publicRange, unitRef: { resourceId: id('8') } };
            expect(page.facets).toMatchObject(dualRanges === 'equivalent' ? [first] : [first, second]);
            expect(yield* Schema.decodeUnknownEffect(FacetGroupsSchema, parse)(page.facets)).toEqual(page.facets);
            expect(page).toHaveProperty('next', expect.any(String));
            expect(steps).toEqual([...configuredPrefix, coverageStep, catalogStep, ...recheck, keyStep]);
          }
          expect(requests[0]?.counts).toHaveLength(2);
          expect(cursors[0]).toBeDefined();
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('accepts empty authorized ranges but rejects missing authority or inconsistent extrema', () =>
    Effect.forEach(
      ['valid', 'foreign', 'oneBound', 'positive', 'unknown'] as const,
      (range) =>
        Effect.gen(function* checkEmptyRange() {
          const { intent, run, steps } = yield* fixture({ empty: true, range });
          if (range === 'valid') {
            expect(yield* run(intent)).toMatchObject({
              counts: [{ buckets: [{ count: 0 }, { count: 0 }] }],
              facets: [],
              hits: [],
              total: 0,
            });
            expect(steps).toEqual([...configuredPrefix, coverageStep, catalogStep, ...recheck]);
          } else {
            expectUnavailable(yield* Effect.flip(run(intent)));
            expect(steps).toEqual(configuredPrefix);
          }
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('maps profile and analyzer mismatches to unavailable before release', () =>
    Effect.forEach(
      [{ profileMismatch: true }, { analyzerMismatch: true }],
      (settings) =>
        Effect.gen(function* checkMismatch() {
          const { intent, run, steps } = yield* fixture(settings);
          expectUnavailable(yield* Effect.flip(run(intent)));
          expect(steps).toEqual('analyzerMismatch' in settings ? prefix.slice(0, 3) : prefix.slice(0, -1));
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('maps unsupported and too-complex Core lexical requests to QueryInvalid', () =>
    Effect.forEach(
      [new LexicalTooComplex({ code: 'work' }), new LexicalUnsupported({ code: 'morphology-language' })],
      (lexicalFailure) =>
        Effect.gen(function* checkLexicalFailure() {
          const { intent, run, steps } = yield* fixture({ lexicalFailure });
          expect(Schema.is(QueryInvalid)(yield* Effect.flip(run(intent)))).toBe(true);
          expect(steps).toEqual(prefix);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('fails closed on a foreign or unresolved facet bucket', () =>
    Effect.forEach(
      ['foreign', 'missing'] as const,
      (facetEvidence) =>
        Effect.gen(function* checkFacetEvidence() {
          const { cursors, intent, run, steps } = yield* fixture({ facetEvidence });
          expectUnavailable(yield* Effect.flip(run(intent)));
          expect(cursors[0]).toBeDefined();
          expect(steps).toEqual(prefix);
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('releases a nonterminal page without next when no cursor capability is installed', () =>
    Effect.gen(function* checkMissingKeyring() {
      const { cursors, intent, run, steps } = yield* fixture({ noKeyring: true });
      const page = yield* run(intent);
      expect(page).toMatchObject({ counts: [{ values: [{ count: 2 }] }], hits: [expect.anything()], total: 2 });
      expect(page).not.toHaveProperty('next');
      expect(cursors[0]).toBeDefined();
      expectReleaseOrder(steps, false);
    }).pipe(withStandInDatabaseClock),
  );

  // A group reads twice its limit (at most 24 candidates) so that a hit its owner does not confirm can be replaced;
  // the customer still gets the limit, and every served suggestion is a Full Search hit in the same order.
  for (const [groupLimits, products, categories, content, categoryRead, contentRead] of [
    ['default', 5, 2, 2, 4, 4],
    ['configured', 4, 1, 3, 2, 6],
  ] as const) {
    it.effect(`UNIT_REFERENCE #1708 H5-R08 Full and autocomplete share membership with ${groupLimits} limits`, () =>
      Effect.gen(function* checkGroupLimits() {
        const { groupRequests, makeQuery, ownerGroups, provideQuery, requests } = yield* fixture({ groupLimits });
        const query = { languageTag, query: 'table' };
        const { context, request } = makeQuery(yield* decodeFullSearch(query));
        const options = { resolveTerms: request.resolveTerms };
        const digits = ['1', '2', '3', '4'];
        const categoryHits = digits.map((digit) =>
          Schema.decodeUnknownSync(CommerceSearchCategoryHitSchema)({
            identity: {
              categoryRef: {
                moduleId: 'commerce.catalog',
                resourceId: id(digit),
                resourceType: 'commerce.catalog.product-category',
                tenantId,
              },
              kind: categoryKind,
            },
            title: `Table category ${digit}`,
          }),
        );
        const contentHits = digits.map((digit) =>
          Schema.decodeUnknownSync(CommerceSearchContentHitSchema)({
            identity: {
              contentRef: {
                moduleId: 'commerce.content',
                resourceId: id(digit),
                resourceType: 'commerce.content.content',
                tenantId,
              },
              kind: 'content',
              language: languageTag,
              pageUse: `discovery-${digit}`,
              publicationRevision: '1',
              publicationScope: { kind: 'TENANT' },
              representationId: 'page',
            },
            title: `Table page ${digit}`,
          }),
        );
        ownerGroups.categories = categoryHits;
        ownerGroups.content = contentHits;
        const full = yield* provideQuery(runFullSearch(query, options, context));
        const suggestions = yield* provideQuery(runSuggestions(query, options, context));
        const hits = ['3', '4', '5', '6', '7', '8'].map((digit) =>
          expect.objectContaining({
            identity: { kind: 'product', productRef: expect.objectContaining({ resourceId: id(digit), tenantId }) },
            title: `Table ${digit}`,
          }),
        );
        expect(full).toMatchObject({
          categories: { hits: categoryHits, state: 'ready' },
          content: { hits: contentHits, state: 'ready' },
          products: { hits, state: 'ready' },
          state: 'results',
        });
        expect(suggestions).toEqual({
          groups: [
            { group: 'PRODUCTS', hits: hits.slice(0, products) },
            { group: 'CATEGORIES', hits: categoryHits.slice(0, categories) },
            { group: 'CONTENT', hits: contentHits.slice(0, content) },
          ],
          state: 'suggestions',
        });
        expect(requests.map(({ pageSize }) => pageSize)).toEqual([24, products]);
        expect(groupRequests.map(({ pageSize }) => pageSize)).toEqual([24, 24, categoryRead, contentRead]);
      }).pipe(withStandInDatabaseClock),
    );
  }

  it.effect('does not query matching Products for a Category group', () =>
    Effect.gen(function* checkGroupIsolation() {
      const { intent, requests, run } = yield* fixture();
      const search = yield* decodeFullSearch({ languageTag, pageSize: 1, query: intent.query });
      expectUnavailable(yield* Effect.flip(run(search, true, 'CATEGORIES')));
      expect(requests).toEqual([]);
      expect(yield* run(search)).toMatchObject({ hits: [expect.anything()], total: 2 });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects a changed facet mode even when both modes compile to the same Core request', () =>
    Effect.gen(function* checkCanonicalIntent() {
      const { intent, requests, run } = yield* fixture({ noCountCandidates: true });
      const omitted = { ...intent, facets: 'omit' } as const;
      const page = yield* run(omitted);
      yield* run(intent);
      expect(requests[0]).toEqual(requests[1]);
      expect(requests[0]?.counts).toEqual([]);
      if (!('next' in page)) {
        yield* Effect.die('Expected cursor for omitted facet mode');
        return;
      }
      const changed = yield* decodeListing({ ...requestInput, cursor: page.next });
      const rejected = yield* Effect.flip(run(changed));
      expect(yield* mapDiscoveryOutcome(changed, rejected)).toEqual({ state: 'restart_required' });
      expect(requests).toHaveLength(2);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('restarts a continuation across a material variant or price policy activation', () =>
    Effect.forEach(
      [
        { priceAvailabilityPolicy: 'MATCHING_SELECTIONS', variantPolicy: 'BROAD_PRODUCT' },
        { priceAvailabilityPolicy: 'PRODUCT_LEVEL', variantPolicy: 'STRICT_COMPATIBILITY' },
      ] as const,
      (patch) =>
        Effect.gen(function* checkPolicyActivation() {
          const { changePolicy, intent, requests, run } = yield* fixture();
          const first = yield* run(intent);
          if (!('next' in first)) {
            yield* Effect.die('Expected a nonterminal page before the policy activation');
            return;
          }
          yield* changePolicy(patch);
          const continuation = yield* decodeListing({ ...requestInput, cursor: first.next });
          const rejected = yield* Effect.flip(run(continuation));
          expect(yield* mapDiscoveryOutcome(continuation, rejected)).toEqual({ state: 'restart_required' });
          expect(requests).toHaveLength(1);
          const restarted = yield* run(intent);
          expect(restarted).toMatchObject({ hits: [expect.anything()], total: 2 });
          expect(requests).toHaveLength(2);
        }),
      { concurrency: 1, discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('does not turn a page into a successful terminal page when sealing fails', () =>
    Effect.gen(function* checkSealFailure() {
      const { cursors, intent, run, steps } = yield* fixture({ sealFailure: true });
      expectUnavailable(yield* Effect.flip(run(intent)));
      expect(cursors[0]).toBeDefined();
      expectReleaseOrder(steps, true);
    }).pipe(withStandInDatabaseClock),
  );
});
