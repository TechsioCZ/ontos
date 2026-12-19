import { RETAIL_PRICING_TOO_MANY } from '@app/commerce-search-contracts/storefront-product-search';
import type { RetailPublishedPricing } from '@app/commerce-search-contracts/storefront-product-search';
import { GuestCoverageSealSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import type { VerifyGuestDiscoveryCoverageRequest } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { CoreSearchProjectionStore } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { CoreSearchCompleteSetReadService } from '@app/core-runtime/search/retrieval/complete-set-read';
import {
  compareCoreSearchText,
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredCount,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageBasis,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredReadConstraint,
  CoreSearchStructuredStoreService,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchPublicGenerationPin } from '@app/core-runtime/search/structured/live';
import { Context, DateTime, Effect, Exit, Option, Predicate, Ref, Schema } from 'effect';
import assert from 'node:assert/strict';
import {
  FacetGroupSchema,
  FacetGroupsSchema,
  compareFacetDecimals,
  facetGroupKey,
  facetValueKey,
} from '@app/commerce-search-contracts/domain/facets';
import type { FacetGroup, FacetKey } from '@app/commerce-search-contracts/domain/facets';
import type { StorefrontListingFacets } from '@app/commerce-search-contracts/domain/storefront-search';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../configuration/policy/profile.ts';
import { facetTermOf, facetUnitOf, groupFacetDictionary } from '../facets/model.ts';
import type { DiscoveryFacetKey, DiscoveryFacetValue } from '../facets/model.ts';
import { discoveryLexicalScope, laneStructured } from '../projection/lane-build/descriptor.ts';
import { discoveryProjectionUnit } from '../projection/run/registration.ts';
import { readEffectiveConfiguration } from './configuration.ts';
import type { ConfigurationSelector, EffectiveSearchConfiguration, QueryConfigurationReads } from './configuration.ts';
import { withDiscoveryContext } from './context.ts';
import type { DiscoveryContext, DiscoveryContextServices, DiscoveryRunContext } from './context.ts';
import { buildCoreQuery, coreQueryAdjustmentRules, unavailableCounts } from './core-query.ts';
import type { BuildCoreQueryInput } from './core-query.ts';
import { CursorKeyring } from './cursor-keyring.ts';
import { DiscoveryReadStores } from './lane-store.ts';
import type { ReadLaneFacets, resolveLaneListing } from './listing-facets.ts';
import type { ActiveCursorKeyring } from './cursor-keyring.ts';
import { authenticateDiscoveryCursor, sealDiscoveryCursor } from './cursor.ts';
import type { CursorBindingInput } from './cursor.ts';
import { RestartRequired } from './errors.ts';
import { planLexical } from './lexical-plan.ts';
import type { LexicalAnalyzer } from './lexical-plan.ts';
import { inGroupTransaction } from './group-readers.ts';
import type { GroupRoutineReads } from './group-readers.ts';
import { noteGuestRefusal, timeGuestPhase } from './guest-timing.ts';
import { invalidCoreQuery } from './order.ts';
import { authorizeRetailPublication, readRetailInventory, retailReleaseWithoutProducts } from './retail-publication.ts';
import { releaseCurrent, sameIdentity, StorefrontReleaseGuard, verifyDiscoveryRelease } from './release.ts';
import type {
  DiscoveryReleaseContext,
  DiscoveryReleaseEvidence,
  DiscoveryReleaseIdentity,
  VerifiedDiscoveryRelease,
} from './release.ts';
import { QUERY_PARSE_OPTIONS } from './request.ts';
import { QueryUnavailable } from './outcome.ts';
import { companyCustomer } from '../services/company-admission.ts';
import { queryUnavailable, readBoundLane } from './slice-directory.ts';
import type { BoundLaneState } from './slice-directory.ts';

interface DiscoveryQueryServices extends DiscoveryContextServices {
  readonly configuration: QueryConfigurationReads;
}

type CompleteInput = Parameters<CoreSearchCompleteSetReadService['read']>[1];
interface CompleteListingPlanCompiler {
  readonly compile: (
    plan: BuildCoreQueryInput,
    scope: OperationalScope,
  ) => Effect.Effect<
    Option.Option<{ readonly completeInput: CompleteInput; readonly listingPlan: BuildCoreQueryInput }>,
    InstanceType<typeof QueryUnavailable>
  >;
}

/** Installed only by the internal complete-listing composition, never on a query request. */
export const CompleteListingPlanner = Context.Service<CompleteListingPlanCompiler, CompleteListingPlanCompiler>()(
  '@app/commerce-search/query/discovery-pipeline/CompleteListingPlanner',
);

type QueryContext = DiscoveryRunContext<DiscoveryQueryServices> & DiscoveryReleaseContext;
type PlanTerms = Pick<BuildCoreQueryInput, 'listingTerms' | 'metrics'> & {
  readonly analyzer: LexicalAnalyzer;
  /** Authorized dictionary for the serving lane, including values outside the current page. */
  readonly facetValues?: readonly { readonly key: DiscoveryFacetKey; readonly value: DiscoveryFacetValue }[];
  readonly protectedIdentityTerms: readonly string[];
  readonly resolveListing?: (read: ReadLaneFacets) => ReturnType<typeof resolveLaneListing>;
};

export interface DiscoveryQueryInput<E, R> extends Pick<
  BuildCoreQueryInput,
  'group' | 'include' | 'intent' | 'pageSize'
> {
  /**
   * The same request's Category and Content reads: the release runs them after coverage
   * (inside the fast path's final fence transaction), and the caller reads their outcome.
   */
  readonly groupReads?: Effect.Effect<unknown>;
  readonly requestedMarketId?: NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']>;
  /** Group-specific predicates and metric authority, resolved for this admitted context. */
  readonly resolveTerms: (
    discovery: DiscoveryContext,
    configuration: EffectiveSearchConfiguration,
  ) => Effect.Effect<PlanTerms, E, R>;
}

const productGroup = 'PRODUCTS';
const servingState = 'SERVING';
const activeSelector: ConfigurationSelector = { kind: 'active' };
const cursorOperation = { full_search: 'full', listing: 'listing', suggestions: 'suggestions' } as const;
const stages = 'QueryProjectionUnavailable';
const emptyQuery = 'empty_query';
const metricRange = 'metric-range';
const earlier = (left: DateTime.Utc, right = left) => (DateTime.isLessThan(right, left) ? right : left);

type FacetDictionary = NonNullable<PlanTerms['facetValues']>;

const publicFacetKey = (key: DiscoveryFacetKey): FacetKey =>
  'definitionRef' in key ? { definitionRef: key.definitionRef, kind: 'attribute' } : key;

interface ResolvedFacet {
  readonly group: FacetGroup;
  readonly unit?: string;
}

const resolveCount = Effect.fn('CommerceSearch.resolveReleaseCount')(function* resolveCount(
  aggregate: CoreSearchStructuredCount,
  entriesOf: (facet: string) => FacetDictionary,
  scope: QueryContext['scope'],
) {
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  // Metrics have no Catalog facet value or unit reference.
  if (aggregate.kind === metricRange) {
    return [];
  }
  const candidates = entriesOf(aggregate.facet);
  if (aggregate.kind === 'terms') {
    if (aggregate.values.length === 0) {
      return [];
    }
    const byTerm = new Map(candidates.map((entry) => [facetTermOf(entry.value), entry]));
    const [first, ...rest] = yield* Effect.forEach(
      aggregate.values,
      (bucket) => {
        const entry = byTerm.get(bucket.value);
        if (entry === undefined || bucket.count <= 0) {
          return unavailable();
        }
        const { key, value } = entry;
        return Effect.succeed({
          key,
          result: {
            count: bucket.count,
            value:
              value.kind === 'measurement' ? { amount: value.amount, kind: value.kind, unitRef: value.unitRef } : value,
          },
        });
      },
      { concurrency: 1 },
    );
    if (first === undefined) {
      return yield* unavailable();
    }
    return [
      {
        group: yield* Schema.decodeUnknownEffect(
          FacetGroupSchema,
          QUERY_PARSE_OPTIONS,
        )({
          key: publicFacetKey(first.key),
          kind: 'values',
          values: [first.result, ...rest.map(({ result }) => result)],
        }).pipe(Effect.catch(unavailable)),
      },
    ];
  }
  const entry = candidates.find(({ value }) => value.kind === 'measurement' && facetUnitOf(value) === aggregate.unit);
  if (entry?.value.kind !== 'measurement') {
    return yield* unavailable();
  }
  const key = publicFacetKey(entry.key);
  if (
    key.kind !== 'attribute' ||
    key.definitionRef.tenantId !== scope.tenantId ||
    entry.value.unitRef.tenantId !== scope.tenantId
  ) {
    return yield* unavailable();
  }
  if (aggregate.min === undefined || aggregate.max === undefined) {
    return aggregate.min === undefined &&
      aggregate.max === undefined &&
      (aggregate.buckets?.every(({ count }) => count === 0) ?? true)
      ? []
      : yield* unavailable();
  }
  return [
    {
      group: yield* Schema.decodeUnknownEffect(
        FacetGroupSchema,
        QUERY_PARSE_OPTIONS,
      )({
        key,
        kind: 'range',
        max: aggregate.max,
        min: aggregate.min,
        unitRef: entry.value.unitRef,
      }).pipe(Effect.catch(unavailable)),
      unit: aggregate.unit,
    },
  ];
});

const equivalentFacets = (left: ResolvedFacet, right: ResolvedFacet): boolean => {
  const a = left.group;
  const b = right.group;
  if (a.kind === 'range' && b.kind === 'range') {
    return (
      left.unit === right.unit && compareFacetDecimals(a.min, b.min) === 0 && compareFacetDecimals(a.max, b.max) === 0
    );
  }
  if (a.kind !== 'values' || b.kind !== 'values' || a.values.length !== b.values.length) {
    return false;
  }
  const counts = new Map(a.values.map(({ count, value }) => [facetValueKey(value), count]));
  return b.values.every(({ count, value }) => counts.get(facetValueKey(value)) === count);
};

const normalizeFacets = (facets: readonly ResolvedFacet[]): readonly FacetGroup[] | undefined => {
  const groups = new Map<string, ResolvedFacet>();
  for (const facet of facets) {
    const key = facetGroupKey(facet.group);
    const previous = groups.get(key);
    if (previous === undefined) {
      groups.set(key, facet);
    } else if (!equivalentFacets(previous, facet)) {
      return undefined;
    }
  }
  return Array.from(groups.values(), ({ group }) => group);
};

const resolveReleaseFacets = Effect.fnUntraced(function* resolveReleaseFacets(
  counts: readonly CoreSearchStructuredCount[],
  dictionary: FacetDictionary,
  scope: QueryContext['scope'],
) {
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  const entriesOf = groupFacetDictionary(dictionary);
  const resolved = yield* Effect.forEach(counts, (aggregate) => resolveCount(aggregate, entriesOf, scope), {
    concurrency: 1,
  });
  const facets = normalizeFacets(resolved.flat());
  if (facets === undefined) {
    return yield* unavailable();
  }
  return yield* Schema.decodeUnknownEffect(
    FacetGroupsSchema,
    QUERY_PARSE_OPTIONS,
  )(facets).pipe(Effect.catch(unavailable));
});

const readReleaseIdentity = Effect.fnUntraced(function* readReleaseIdentity(
  { configurationGeneration, guest, lane }: DiscoveryContext,
  configuration: EffectiveSearchConfiguration,
  scope: QueryContext['scope'],
) {
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  const capabilities = yield* CommerceSearchCapabilities;
  const serving = Option.getOrUndefined(capabilities.scopeEvidence(configuration.scope))?.profileAnalyzer;
  const analyzerIdentity = serving?.kind === 'morphology' ? coreSearchStableDigest(serving.identity) : serving?.kind;
  if (
    analyzerIdentity === undefined ||
    configuration.capabilitiesRevision !== capabilities.revision ||
    configuration.generation !== configurationGeneration ||
    configuration.scope.tenantId !== guest.tenantId ||
    configuration.scope.storefrontAppId !== guest.storefrontAppId ||
    configuration.scope.languageTag !== guest.languageTag ||
    guest.tenantId !== scope.tenantId ||
    guest.sellingLegalEntityId !== scope.legalEntityId ||
    guest.storefrontAppId !== scope.trustedStorefrontId ||
    lane.tenantId !== guest.tenantId ||
    lane.analyzerIdentity !== analyzerIdentity ||
    lane.coverageDigest === null ||
    lane.sealRevision === null ||
    lane.sliceBasisKey === null
  ) {
    return yield* unavailable();
  }
  const catalogBasis = yield* Schema.decodeUnknownEffect(
    CatalogSearchBasisSchema,
    QUERY_PARSE_OPTIONS,
  )(lane.catalogBasis).pipe(Effect.catch(unavailable));
  return {
    analyzerIdentity,
    catalogBasis,
    configurationGeneration: configuration.generation,
    coreActiveRevision: lane.coreActiveRevision,
    coreInvalidationRevision: lane.coreInvalidationRevision,
    laneId: lane.laneId,
    profileFingerprint: lane.profileFingerprint,
    releaseDeadline: lane.releaseDeadline,
    sealDigest: lane.coverageDigest,
    sealRevision: String(lane.sealRevision),
    sliceBasisKey: lane.sliceBasisKey,
  } satisfies DiscoveryReleaseIdentity;
});

const matchesPublication = (
  revisions: Pick<CoreSearchStructuredPageBasis, 'activeRevision' | 'invalidationRevision'>,
  publication: Pick<DiscoveryReleaseIdentity, 'coreActiveRevision' | 'coreInvalidationRevision'>,
): boolean =>
  revisions.activeRevision === publication.coreActiveRevision &&
  revisions.invalidationRevision === publication.coreInvalidationRevision;

/** Internal execution binding; never accepted from a storefront request. */
export interface DiscoveryQueryBinding {
  readonly configuration: EffectiveSearchConfiguration;
  readonly configurationSelector: ConfigurationSelector;
  readonly discovery: DiscoveryContext;
  readonly emitContinuation: boolean;
  readonly expectedState: BoundLaneState;
  readonly requestedMarketId?: DiscoveryQueryInput<never, never>['requestedMarketId'];
}

// What crosses a callback (the group readers, `resolveTerms`, an owner call) is copied there: value records and UTC
// instants. A copy this function made is frozen all the way down, so it is never copied again: the memoized lane and
// configuration are copied once, not on every request. Values this pipeline builds itself (the Core request and page,
// the release evidence and proof, the verified page) are not copied: nothing else holds them. An instant is copied as a
// frozen UTC instant too; effect keeps the calendar parts a frozen instant computes lazily beside it (its
// `sealedCaches`), so freezing one changes nothing it answers.
const sharedCopy = Symbol('frozen observation copy');
const isSharedCopy = <A>(member: A): boolean => !Predicate.isObject(member) || Object.hasOwn(member, sharedCopy);
const frozenCopy = <A extends object, Member>(copy: A, members: readonly Member[]): A => {
  if (members.every(isSharedCopy)) {
    Object.defineProperty(copy, sharedCopy, { value: true });
  }
  return Object.freeze(copy);
};
export const copyObservation = <A>(value: A): A => {
  if (Predicate.isObject(value) && Object.hasOwn(value, sharedCopy)) {
    return value;
  }
  if (Array.isArray(value)) {
    const members = value.map(copyObservation);
    return frozenCopy(Object.assign([], value, members), members);
  }
  if (Predicate.isObject(value)) {
    const entries = Object.entries(value).map(([key, member]) => [key, copyObservation(member)] as const);
    const copy = { ...value, ...Object.fromEntries(entries) };
    if (DateTime.isDateTime(value)) {
      return frozenCopy(Object.assign(DateTime.toUtc(value), copy), []);
    }
    return frozenCopy(
      copy,
      entries.map(([, member]) => member),
    );
  }
  return value;
};

/**
 * A provenance nobody can change: a read-only view whose entries no holder can reach, so a shared configuration's
 * provenance stays what it was built with (a frozen `Map` still accepts `set`).
 */
const readonlyProvenance = <Key, Value>(source: Iterable<readonly [Key, Value]>): ReadonlyMap<Key, Value> => {
  const entries = new Map(source);
  const view: ReadonlyMap<Key, Value> = {
    entries: () => entries.entries(),
    forEach: (visit) => {
      for (const [key, value] of entries) {
        visit(value, key, view);
      }
    },
    get: (key) => entries.get(key),
    has: (key) => entries.has(key),
    keys: () => entries.keys(),
    size: entries.size,
    [Symbol.iterator]: () => entries[Symbol.iterator](),
    values: () => entries.values(),
  };
  return Object.freeze(view);
};

/**
 * The configuration copied once, read-only all the way down (its provenance too): a copy is marked as shared and
 * handed out as it is, so the binding's configuration (copied once per request when it is bound, or once per lane when
 * the fast path keeps it) is never copied again and no holder can change what another holder or a later request reads.
 */
export const copyConfiguration = (configuration: EffectiveSearchConfiguration): EffectiveSearchConfiguration => {
  if (Object.hasOwn(configuration, sharedCopy)) {
    return configuration;
  }
  const { provenance, ...rest } = configuration;
  const copy: EffectiveSearchConfiguration = {
    ...copyObservation(rest),
    provenance: readonlyProvenance(copyObservation([...provenance])),
  };
  Object.defineProperty(copy, sharedCopy, { value: true });
  return Object.freeze(copy);
};

const hasAttributeFilters = (intent: BuildCoreQueryInput['intent']) =>
  intent.kind === 'listing' && (intent.filters?.attributes?.length ?? 0) > 0;

interface VerifiedPageObservation {
  /**
   * Some exactly when the read included adjustments: by index, the kind and merchandising rule id of each adjustment
   * of the order the page was ranked with, which `CoreSearchStructuredHit.adjustments` names by that index.
   */
  readonly adjustmentRules: Option.Option<Effect.Success<ReturnType<typeof coreQueryAdjustmentRules>>>;
  readonly completeInput?: CompleteInput;
  readonly continuation: boolean;
  readonly evidence: DiscoveryReleaseEvidence;
  readonly hasAttributeFilters: boolean;
  readonly identity: DiscoveryReleaseIdentity;
  readonly isAdmittedScope: (scope: OperationalScope) => boolean;
  readonly page: CoreSearchStructuredPage;
  readonly proof: VerifiedDiscoveryRelease;
  readonly rereadIdentity: () => Effect.Effect<DiscoveryReleaseIdentity, InstanceType<typeof QueryUnavailable>>;
  readonly retailPricing?: RetailPublishedPricing;
  /** Catalog verified more selections than one priced batch holds, so this complete answer has no Retail pricing. */
  readonly retailPricingDeclined?: typeof RETAIL_PRICING_TOO_MANY;
  readonly slots: readonly Extract<
    Effect.Success<ReturnType<typeof planLexical>>,
    { kind: 'lexical' }
  >['request']['slots'][number][];
}

const verifiedPageMint = Symbol('verified discovery page mint');

class VerifiedPage {
  readonly #observation: VerifiedPageObservation;

  constructor(mint: typeof verifiedPageMint, observation: VerifiedPageObservation) {
    assert.ok(mint === verifiedPageMint);
    this.#observation = observation;
  }

  static readonly read = (page: VerifiedPage): VerifiedPageObservation => page.#observation;
}

export const readVerifiedDiscoveryPage = VerifiedPage.read;

const readsCategoryTitles = (
  kind: DiscoveryQueryInput<never, never>['intent']['kind'],
  { options }: EffectiveSearchConfiguration,
) =>
  ((kind === 'full_search' && options.fullSearch.categories) ||
    (kind === 'suggestions' && options.autocompleteEnabled && options.autocompleteLimits.categories > 0)) &&
  options.fields.some(({ enabled, key }) => enabled && key.kind === 'CATEGORY_TITLE');

interface ContentReceipt {
  readonly hits: string;
  readonly question: Parameters<GroupRoutineReads['content']>[0];
}

const trackedGroups = (checkCategories: boolean, groups: Effect.Effect<unknown>) => {
  // Content has no publication stamp. Retain the exact question and disclosed hits, never its reader.
  let contentReceipt: ContentReceipt | undefined;
  const read = (services: DiscoveryContextServices) => {
    const owner = services.groups;
    if (owner === undefined) {
      return inGroupTransaction(groups, services);
    }
    const content: GroupRoutineReads['content'] = Effect.fnUntraced(function* readContent(question) {
      const hits = yield* owner.content(question);
      if (hits.length > 0) {
        contentReceipt = { hits: coreSearchStableJson(hits), question };
      }
      return hits;
    });
    return inGroupTransaction(groups, { groups: { categories: owner.categories, content } });
  };
  return { checkCategories, contentReceipt: () => contentReceipt, read };
};

const groupsForRelease = (
  kind: DiscoveryQueryInput<never, never>['intent']['kind'],
  configuration: EffectiveSearchConfiguration,
  groups: DiscoveryQueryInput<never, never>['groupReads'],
) => (groups === undefined ? undefined : trackedGroups(readsCategoryTitles(kind, configuration), groups));

// A lookup can outlast the first proof. Recheck the same attempt, not a newer page or a more generous deadline.
const afterRegistry = Effect.fnUntraced(function* afterRegistry(
  proof: VerifiedDiscoveryRelease,
  pricing: RetailPublishedPricing | undefined,
  groups: ReturnType<typeof groupsForRelease>,
  check: (
    reads?: DiscoveryReleaseContext['groupReads'],
  ) => Effect.Effect<VerifiedDiscoveryRelease, InstanceType<typeof QueryUnavailable>>,
  scope: QueryContext['scope'],
) {
  const receipt = groups?.contentReceipt();
  let contentCurrent = receipt === undefined;
  const read = Effect.fnUntraced(function* recheckContent({ groups: current }: DiscoveryContextServices) {
    if (receipt !== undefined && current !== undefined) {
      const latest = yield* Effect.option(current.content(receipt.question));
      contentCurrent = Option.isSome(latest) && coreSearchStableJson(latest.value) === receipt.hits;
    }
  });
  const fresh = yield* check(groups === undefined ? undefined : { checkCategories: groups.checkCategories, read });
  const now = yield* DateTime.now;
  if (
    !contentCurrent ||
    !releaseCurrent(proof, now, pricing) ||
    !fresh.allowsReleaseAt(now) ||
    (pricing !== undefined && DateTime.isLessThan(fresh.validUntil, pricing.validUntil)) ||
    proof.ownerFence?.policyEpoch !== fresh.ownerFence?.policyEpoch ||
    proof.ownerFence?.sourceEpoch !== fresh.ownerFence?.sourceEpoch ||
    (proof.rejectedProductRefs === undefined) !== (fresh.rejectedProductRefs === undefined) ||
    coreSearchStableJson(proof.rejectedProductRefs ?? []) !== coreSearchStableJson(fresh.rejectedProductRefs ?? [])
  ) {
    return yield* queryUnavailable(scope, stages);
  }
  return yield* Effect.void;
});

const currentCategoryStamp = Effect.fnUntraced(function* currentCategoryStamp(
  services: DiscoveryContextServices,
  scope: OperationalScope,
) {
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  if (services.storefrontFence === undefined) {
    return yield* unavailable();
  }
  const stamp = yield* services.storefrontFence.catalogStamp().pipe(Effect.catch(unavailable));
  return Option.isSome(stamp) ? stamp.value : yield* unavailable();
});

export const resolveServingDiscoveryBinding = Effect.fnUntraced(function* resolveServingDiscoveryBinding(
  { intent, requestedMarketId }: Pick<DiscoveryQueryInput<never, never>, 'intent' | 'requestedMarketId'>,
  context: QueryContext,
) {
  const { fast } = context;
  if (fast !== undefined) {
    // The storefront fast path binds the memoized lane and configuration; its fence statement proves them later.
    if (intent.purpose === emptyQuery) {
      return { kind: emptyQuery } as const;
    }
    if (context.servedMarket !== undefined) {
      yield* Ref.set(context.servedMarket, Option.some(fast.discovery.guest.marketId));
    }
    return {
      configuration: fast.configuration,
      configurationSelector: activeSelector,
      discovery: fast.discovery,
      emitContinuation: intent.kind !== 'suggestions',
      expectedState: servingState,
      requestedMarketId,
    } satisfies DiscoveryQueryBinding;
  }
  return yield* withDiscoveryContext(
    intent.languageTag,
    context,
    () =>
      intent.purpose === emptyQuery
        ? { kind: 'empty', result: { kind: emptyQuery } as const }
        : {
            kind: 'read',
            run: Effect.fnUntraced(function* bindDiscovery(
              initial: DiscoveryContext,
              services: DiscoveryQueryServices,
            ) {
              if (context.servedPublication !== undefined) {
                yield* Ref.set(context.servedPublication, Option.some(initial));
              }
              if (context.servedMarket !== undefined) {
                yield* Ref.set(context.servedMarket, Option.some(initial.guest.marketId));
              }
              // Copied once for the request, as the fast path copies its memoized one: every holder shares it read-only.
              const configuration = copyConfiguration(
                yield* readEffectiveConfiguration(initial, services.configuration, context.scope),
              );
              // Coverage does not return the current Catalog epoch. Bracket it and the subsequent
              // title read in the two transactions already needed to bind and recheck the lane.
              const discovery =
                services.groups !== undefined && readsCategoryTitles(intent.kind, configuration)
                  ? { ...initial, categoryStamp: yield* currentCategoryStamp(services, context.scope) }
                  : initial;
              if (context.servedPublication !== undefined && discovery !== initial) {
                yield* Ref.set(context.servedPublication, Option.some(discovery));
              }
              return {
                configuration,
                configurationSelector: activeSelector,
                discovery,
                emitContinuation: intent.kind !== 'suggestions',
                expectedState: servingState,
                requestedMarketId,
              } satisfies DiscoveryQueryBinding;
            }),
          },
    requestedMarketId,
  );
});

const validateBoundProfile = Effect.fnUntraced(function* validateBoundProfile(
  discovery: DiscoveryContext,
  configuration: EffectiveSearchConfiguration,
  metrics: readonly string[],
  scope: QueryContext['scope'],
  analyzer?: LexicalAnalyzer,
) {
  const { guest, lane } = discovery;
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  const caps = yield* CommerceSearchCapabilities;
  const profileAnalyzer = Option.getOrUndefined(caps.scopeEvidence(configuration.scope))?.profileAnalyzer;
  const [language] = guest.languageTag.split('-');
  if (profileAnalyzer === undefined || (language !== 'en' && language !== 'cs')) {
    return yield* unavailable();
  }
  if (
    analyzer !== undefined &&
    language === 'cs' &&
    configuration.options.morphologyEnabled &&
    (profileAnalyzer.kind !== 'morphology' ||
      analyzer.identity === undefined ||
      coreSearchStableJson(analyzer.identity) !== coreSearchStableJson(profileAnalyzer.identity))
  ) {
    return yield* unavailable();
  }
  const attributeBindings = coreSearchStableJson(
    Object.fromEntries(
      configuration.options.fields.flatMap(({ enabled, key }) =>
        enabled && key.kind === 'ATTRIBUTE' ? [[discoveryFieldRole(key), key.definitionRef.resourceId]] : [],
      ),
    ),
  );
  const profile = yield* discoveryStructuredProfile({
    analyzer: profileAnalyzer,
    group: productGroup,
    language,
    metrics: metrics.toSorted(compareCoreSearchText),
    options: configuration.options,
  }).pipe(Effect.catch(unavailable));
  if (
    coreSearchStructuredProfileFingerprint(profile) !== lane.profileFingerprint ||
    attributeBindings !== coreSearchStableJson(lane.attributeRoleBindings)
  ) {
    return yield* unavailable();
  }
  // The lane's own structured declaration: the profile the worker indexed it under, in the storefront's scope.
  const lexicalScope = yield* discoveryLexicalScope({
    language,
    storefrontAppId: guest.storefrontAppId,
    tenantId: guest.tenantId,
  }).pipe(Effect.catch(unavailable));
  return laneStructured({ laneId: lane.laneId, tenantId: guest.tenantId }, profile, lexicalScope);
});

const releaseContinuation = Effect.fnUntraced(function* releaseContinuation(
  { lane }: DiscoveryContext,
  proof: VerifiedDiscoveryRelease,
  page: CoreSearchStructuredPage,
  binding: CursorBindingInput,
  requestDigest: string,
  keyring: Option.Option<ActiveCursorKeyring>,
  unavailable: (cause?: unknown) => ReturnType<typeof queryUnavailable>,
) {
  const cursor = page.next;
  const validUntil = earlier(earlier(lane.validUntil, proof.validUntil), lane.releaseDeadline ?? lane.validUntil);
  return cursor === undefined || Option.isNone(keyring)
    ? undefined
    : yield* sealDiscoveryCursor({ binding, cursor, requestDigest, validUntil }).pipe(
        Effect.provideContext(Context.make(CursorKeyring, keyring.value)),
        Effect.catch(unavailable),
      );
});

const authorizedTotal = (page: CoreSearchStructuredPage, include: DiscoveryQueryInput<never, never>['include']) =>
  include.total ? page.total : undefined;

export const filterReleasedPage = (
  page: CoreSearchStructuredPage,
  proof: VerifiedDiscoveryRelease,
  completeInput: Option.Option<CompleteInput>,
  include: DiscoveryQueryInput<never, never>['include'],
  countsUnavailable: boolean,
  groups: readonly FacetGroup[],
  unavailable: () => ReturnType<typeof queryUnavailable>,
) => {
  const rejected = proof.rejectedProductRefs;
  if (rejected !== undefined) {
    if (Option.isSome(completeInput)) {
      return unavailable();
    }
    const ids = new Set(rejected.map(({ resourceId }) => resourceId));
    // The rejection list covers page rows only. Even an empty list cannot attest off-page aggregates or a position.
    const { next: _next, total: _total, ...unaggregated } = page;
    return Effect.succeed({
      facets: { state: unavailableCounts } as const,
      page: {
        ...unaggregated,
        counts: [],
        hits: page.hits.filter(({ document }) => !ids.has(document.ref.resourceId)),
      },
      total: null,
    });
  }
  return Effect.succeed({
    facets: countsUnavailable ? ({ state: unavailableCounts } as const) : ({ groups, state: 'ready' } as const),
    page,
    total: authorizedTotal(page, include),
  });
};

const matchesBoundExecution = ({
  configuration,
  configurationSelector,
  discovery: { lane },
  expectedState,
}: DiscoveryQueryBinding) =>
  lane.state === expectedState &&
  (configurationSelector.kind === activeSelector.kind || configurationSelector.revisionId === configuration.revisionId);

interface ReleasableDiscoveryPage {
  readonly facets: StorefrontListingFacets;
  next?: string;
  total?: number;
}

const releasablePage = (
  facets: StorefrontListingFacets,
  next: string | undefined,
  total: number | undefined,
): ReleasableDiscoveryPage => {
  const projection: ReleasableDiscoveryPage = { facets };
  if (next !== undefined) {
    projection.next = next;
  }
  if (total !== undefined) {
    projection.total = total;
  }
  return projection;
};

const resolveFreshSelector = Effect.fnUntraced(function* resolveFreshSelector(
  selector: ConfigurationSelector,
  generation: number,
  repository: QueryConfigurationReads,
  unavailable: (cause?: unknown) => ReturnType<typeof queryUnavailable>,
) {
  if (selector.kind !== activeSelector.kind || generation === 0) {
    return selector;
  }
  const active = Option.getOrUndefined(yield* repository.loadActive().pipe(Effect.catch(unavailable)));
  if (active?.generation !== generation) {
    return yield* unavailable();
  }
  return { kind: 'revision' as const, revisionId: active.revisionId };
});

/** `products` is whether the question asks for a Product group, so whether a Retail shopper's Products are disclosed. */
const prepareBoundPublication = Effect.fnUntraced(function* prepareBoundPublication(
  bound: DiscoveryQueryBinding,
  context: QueryContext,
  products: boolean,
) {
  const { configuration, discovery: original, expectedState, requestedMarketId } = bound;
  const configurationSelector = copyObservation(bound.configurationSelector);
  const discovery = copyObservation(original);
  const { guest, lane } = discovery;
  const { scope, transaction } = context;
  const call: DiscoveryReleaseContext['call'] = context.call;
  const snapshotCall: DiscoveryReleaseContext['call'] = (name, ...args) =>
    call(name, ...copyObservation(args)).pipe(Effect.map(copyObservation));
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  if (!matchesBoundExecution(bound)) {
    return yield* unavailable();
  }
  const readAt = yield* DateTime.now;
  const identity = yield* readReleaseIdentity(discovery, configuration, scope);
  const { catalogBasis } = identity;
  const seal = yield* Schema.decodeUnknownEffect(
    GuestCoverageSealSchema,
    QUERY_PARSE_OPTIONS,
  )({
    catalogBasis: catalogSearchBasisStamp(catalogBasis),
    classificationBasis: lane.classificationBasis,
    digest: lane.coverageDigest,
    policyEpoch: lane.policyEpoch,
    setId: lane.coverageSetId,
    sliceBasisKey: lane.sliceBasisKey,
    validFrom: DateTime.formatIso(lane.validFrom),
    validUntil: DateTime.formatIso(lane.validUntil),
  }).pipe(Effect.catch(unavailable));
  const unit = yield* discoveryProjectionUnit(lane).pipe(Effect.catch(unavailable));
  const admission = context.retail;
  // Assortment decides Products only: a question that asks for none discloses none of the lane.
  const retail = yield* admission === undefined || !products
    ? Effect.void
    : Effect.gen(function* admitPublication() {
        const projection = yield* CoreSearchProjectionStore;
        const generation = yield* projection.readGeneration(unit, scope).pipe(Effect.catch(unavailable));
        const inventory = yield* transaction((services) =>
          readRetailInventory(services, discovery, identity, generation, unit),
        ).pipe(Effect.catch(unavailable));
        const { pin } = inventory.population;
        if (
          admission.pricing !== undefined &&
          (!generation.coverageVerified ||
            !matchesPublication(generation, identity) ||
            pin.activeGenerationKey !== generation.activeGenerationKey ||
            pin.rebuildVersion !== generation.rebuildVersion ||
            pin.activeRevision !== generation.activeRevision ||
            pin.invalidationRevision !== generation.invalidationRevision ||
            requestedMarketId !== guest.marketId)
        ) {
          return yield* unavailable();
        }
        return yield* authorizeRetailPublication(admission, copyObservation(inventory));
      });
  /**
   * A shopper's release is its own, never the Guest's coverage: with Products, Assortment discloses the whole lane again
   * and must approve exactly what the page was read under; without, Customer Context's admission of this request.
   */
  const renewRetail = retail?.renew ?? (admission === undefined ? undefined : retailReleaseWithoutProducts(admission));
  const configurationBasis = configuration.basis;
  const attributeBindings = coreSearchStableJson(lane.attributeRoleBindings);
  /** The same publication as bound: every identity stamp, the seal and the lane's bindings. */
  const checkFresh = Effect.fnUntraced(function* checkFresh(
    fresh: DiscoveryContext,
    freshConfiguration: EffectiveSearchConfiguration,
  ) {
    const freshIdentity = yield* readReleaseIdentity(fresh, freshConfiguration, scope);
    if (
      (freshIdentity.configurationGeneration === identity.configurationGeneration &&
        freshConfiguration.basis !== configurationBasis) ||
      coreSearchStableJson(fresh.lane.attributeRoleBindings) !== attributeBindings ||
      fresh.lane.sliceId !== lane.sliceId ||
      fresh.lane.classificationBasis !== seal.classificationBasis ||
      fresh.lane.coverageSetId !== seal.setId ||
      fresh.lane.policyEpoch !== seal.policyEpoch ||
      DateTime.Order(fresh.lane.validFrom, seal.validFrom) !== 0 ||
      DateTime.Order(fresh.lane.validUntil, seal.validUntil) !== 0
    ) {
      return yield* unavailable();
    }
    return freshIdentity;
  });
  const reread = (groups?: DiscoveryReleaseContext['groupReads']) => {
    const observation = transaction(
      Effect.fnUntraced(function* recheckPublication(
        services: DiscoveryQueryServices,
        { operationAt }: { readonly operationAt: DateTime.Utc },
      ) {
        const observed = yield* readBoundLane(
          guest,
          services.directory,
          scope,
          operationAt,
          identity.laneId,
          expectedState,
        );
        const fresh = { ...observed, guest };
        const selector = yield* resolveFreshSelector(
          configurationSelector,
          observed.configurationGeneration,
          services.configuration,
          unavailable,
        );
        const freshConfiguration = yield* readEffectiveConfiguration(
          fresh,
          services.configuration,
          scope,
          undefined,
          selector,
        );
        const freshIdentity = yield* checkFresh(fresh, freshConfiguration);
        const projection = yield* CoreSearchProjectionStore;
        const generation = yield* projection.readGeneration(unit, scope).pipe(Effect.catch(unavailable));
        if (!generation.coverageVerified || !matchesPublication(generation, freshIdentity)) {
          return yield* unavailable();
        }
        if (
          retail !== undefined &&
          !retail.matches(yield* readRetailInventory(services, fresh, freshIdentity, generation, unit))
        ) {
          return yield* unavailable();
        }
        if (groups !== undefined) {
          if (!sameIdentity(identity, freshIdentity)) {
            return yield* unavailable();
          }
          yield* groups.read(services);
          if (
            discovery.categoryStamp !== undefined &&
            discovery.categoryStamp !== (yield* currentCategoryStamp(services, scope))
          ) {
            return yield* unavailable();
          }
        }
        return freshIdentity;
      }),
    );
    return observation.pipe(Effect.matchEffect({ onFailure: unavailable, onSuccess: Effect.succeed }));
  };
  /**
   * The fast path's recheck of the lane its one fence statement observed: the configuration head must still name the
   * bound configuration, which then stands for the fresh one.
   */
  const fenceRecheck = (observed: DiscoveryContext) =>
    observed.configurationGeneration === configuration.generation
      ? checkFresh({ ...observed, guest }, configuration)
      : unavailable();
  const environment = yield* Effect.context<Effect.Services<ReturnType<typeof reread>>>();
  const rereadIdentity = () => Effect.provideContext(reread(), environment);
  const fenceRecheckIdentity = (observed: DiscoveryContext) =>
    Effect.provideContext(fenceRecheck(observed), environment);
  const verify = Effect.fnUntraced(function* verify(
    productRefs: DiscoveryReleaseEvidence['productRefs'],
    facets: DiscoveryReleaseEvidence['facets'],
    basis: CoreSearchPublicGenerationPin['basis'],
    groupReads?: ReturnType<typeof groupsForRelease>,
  ) {
    const baseEvidence = {
      catalogBasis,
      facets,
      guest,
      identity,
      laneValidUntil: identity.releaseDeadline,
      productRefs,
      readAt,
      seal,
    };
    const evidence: DiscoveryReleaseEvidence =
      requestedMarketId === undefined ? baseEvidence : { ...baseEvidence, requestedMarketId };
    const check = (reads?: DiscoveryReleaseContext['groupReads']) =>
      verifyDiscoveryRelease(
        evidence,
        {
          call: snapshotCall,
          company: context.company,
          deferredAdmission: context.deferredAdmission,
          fast: context.fast === undefined ? undefined : { core: { basis, unit }, handle: context.fast },
          groupReads: reads,
          scope,
        },
        () => Effect.provideContext(reread(reads), environment),
        fenceRecheckIdentity,
        renewRetail,
      );
    const proof = yield* check(groupReads).pipe(timeGuestPhase('release'));
    const guard = Effect.fnUntraced(function* guard(pricing?: RetailPublishedPricing) {
      const capture = yield* StorefrontReleaseGuard;
      const local = DateTime.now.pipe(
        Effect.flatMap((now) => (releaseCurrent(proof, now, pricing) ? Effect.void : queryUnavailable(scope, stages))),
      );
      yield* capture(afterRegistry(proof, pricing, groupReads, check, scope), local);
    });
    return { evidence: proof.rejectedProductRefs === undefined ? evidence : { ...evidence, facets: [] }, guard, proof };
  });
  return { company: context.company, discovery, identity, readAt, rereadIdentity, retail, seal, unit, verify };
});

interface GroupAttempt<A, E> {
  outcome?: Exit.Exit<A, E>;
}

/** Only the release transaction can dispatch the reads. Keep their outcome through the post-read stamp check. */
export const withGroupReads = Effect.fnUntraced(function* withGroupReads<A, E, R, B, F, S>(
  groups: Effect.Effect<A, E, R>,
  release: (read: Effect.Effect<void>) => Effect.Effect<B, F, S>,
  { fast, scope, servedPublication }: QueryContext,
) {
  const attempt: GroupAttempt<A, E> = {};
  const environment = yield* Effect.context<R>();
  const read = Effect.gen(function* captureGroups() {
    attempt.outcome ??= yield* groups.pipe(Effect.provideContext(environment), Effect.exit);
  });
  const released = yield* Effect.exit(release(read));
  const { outcome } = attempt;
  if (outcome !== undefined && Exit.isFailure(outcome)) {
    // A concurrent move still invalidates the memo, but must not replay a failed owner read.
    if (fast !== undefined) {
      yield* fast.cancelRestart;
    }
    if (servedPublication !== undefined) {
      yield* Ref.set(servedPublication, Option.none());
    }
    return yield* Effect.failCause(outcome.cause);
  }
  const result = yield* released;
  if (outcome === undefined) {
    return yield* queryUnavailable(scope, stages);
  }
  return { result, value: outcome.value };
});

/** Verify the bound publication for enabled non-Product groups without reading a Product page. */
export const withBoundOptionalGroupRelease = Effect.fnUntraced(function* withBoundOptionalGroupRelease<A, E, R>(
  binding: DiscoveryQueryBinding & { readonly profileMetrics: readonly string[] },
  context: QueryContext,
  readGroups: () => Effect.Effect<A, E, R>,
) {
  const configuration = copyConfiguration(binding.configuration);
  const { discovery, identity, unit, verify } = yield* prepareBoundPublication(
    { ...binding, configuration },
    context,
    false,
  );
  const { scope } = context;
  yield* validateBoundProfile(discovery, configuration, binding.profileMetrics, scope);
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  const projection = yield* CoreSearchProjectionStore;
  const generation = yield* projection.readGeneration(unit, scope).pipe(Effect.catch(unavailable));
  if (!matchesPublication(generation, identity)) {
    return yield* context.fast?.laneMoved ?? unavailable();
  }
  if (!generation.coverageVerified) {
    return yield* unavailable();
  }
  const {
    result: { guard, proof },
    value,
  } = yield* withGroupReads(
    Effect.suspend(readGroups),
    (read) => verify([], [], generation, groupsForRelease('suggestions', configuration, read)),
    context,
  );
  yield* guard();
  return { proof, value };
});

const bindCompleteInput = Effect.fnUntraced(function* bindCompleteInput(
  plan: BuildCoreQueryInput,
  request: CoreSearchStructuredPageRequest,
  scope: OperationalScope,
) {
  if (plan.intent.kind !== 'listing' || (plan.intent.cursor !== null && plan.intent.cursor !== undefined)) {
    return Option.none<CompleteInput>();
  }
  const planner = yield* Effect.serviceOption(CompleteListingPlanner);
  if (Option.isNone(planner)) {
    return Option.none<CompleteInput>();
  }
  const paired = yield* planner.value.compile(copyObservation(plan), scope);
  if (Option.isNone(paired)) {
    return Option.none<CompleteInput>();
  }
  const completeInput = copyObservation(paired.value.completeInput);
  const compiled = yield* Effect.option(buildCoreQuery(paired.value.listingPlan));
  return compiled.pipe(
    Option.filter((other) => coreSearchStableJson(other) === coreSearchStableJson(request)),
    Option.map(() => completeInput),
  );
});

/** Built once: a schema made per request is compiled again for every request. */
const decodeProductRefs = Schema.decodeUnknownEffect(Schema.Array(ProductRefSchema), QUERY_PARSE_OPTIONS);

/** Resolve only after profile admission. The two Core snapshots must name the same publication and scope. */
const resolveBoundTerms = Effect.fnUntraced(function* resolveBoundTerms(
  { facetValues = [], resolveListing, ...terms }: PlanTerms,
  readFacetDictionary: CoreSearchStructuredStoreService['readFacetDictionary'],
  unit: BuildCoreQueryInput['unit'],
  identity: DiscoveryReleaseIdentity,
  { fast, scope }: QueryContext,
  constraint?: CoreSearchStructuredReadConstraint,
) {
  if (resolveListing === undefined) {
    return { facetValues, scopeId: null, terms };
  }
  const read: ReadLaneFacets = Effect.fnUntraced(function* read(binding: string) {
    const dictionary = yield* readFacetDictionary(
      { binding, profileFingerprint: identity.profileFingerprint, unit },
      scope,
      constraint,
    ).pipe(
      Effect.catchTags({
        CoreSearchProjectionInvalid: (failure) =>
          noteGuestRefusal('FacetDictionaryReadFailed').pipe(Effect.andThen(queryUnavailable(scope, stages, failure))),
        CoreSearchProjectionUnavailable: (failure) =>
          noteGuestRefusal('FacetDictionaryReadFailed').pipe(Effect.andThen(queryUnavailable(scope, stages, failure))),
      }),
    );
    if (!matchesPublication(dictionary.basis, identity)) {
      return yield* (
        fast?.laneMoved ??
        noteGuestRefusal('FacetDictionaryPublicationMoved').pipe(Effect.andThen(queryUnavailable(scope, stages)))
      );
    }
    return dictionary;
  });
  const listing = yield* resolveListing(read);
  return {
    facetValues: listing.facetValues,
    scopeId: listing.scopeId,
    terms: { ...terms, listingTerms: listing.listingTerms },
  };
});

const matchesPagePublication = (
  basis: CoreSearchStructuredPageBasis,
  identity: DiscoveryReleaseIdentity,
  scopeId: string | null,
) => matchesPublication(basis, identity) && (scopeId === null || scopeId === basis.scopeId);

const countsMatch = (counts: CoreSearchStructuredPage['counts'], requests: CoreSearchStructuredPageRequest['counts']) =>
  counts.length === requests.length &&
  counts.every((count, index) => {
    const expected = requests[index];
    if (count.kind === metricRange) {
      return expected?.kind === metricRange && count.metric === expected.metric;
    }
    if (count.kind === 'range') {
      return expected?.kind === 'range' && count.facet === expected.facet && count.unit === expected.unit;
    }
    return expected?.kind === 'terms' && count.facet === expected.facet;
  });

const resolvePageFacets = (
  counts: CoreSearchStructuredPage['counts'],
  requests: CoreSearchStructuredPageRequest['counts'],
  values: FacetDictionary,
  scope: OperationalScope,
) => (countsMatch(counts, requests) ? resolveReleaseFacets(counts, values, scope) : queryUnavailable(scope, stages));

const bindContinuation = Effect.fnUntraced(function* bindContinuation(
  {
    company,
    discovery: { guest, lane },
    identity: { analyzerIdentity: analyzer },
    retail,
    seal,
    unit,
  }: Effect.Success<ReturnType<typeof prepareBoundPublication>>,
  configuration: EffectiveSearchConfiguration,
  intent: DiscoveryQueryInput<never, never>['intent'],
  emitContinuation: boolean,
  scope: OperationalScope,
) {
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  const configGeneration = String(configuration.generation);
  const { lexiconRevision } = configuration;
  const sealDigest = coreSearchStableDigest({ seal: seal.digest, sealRevision: String(lane.sealRevision) });
  const { cursor: token, ...canonicalIntent } =
    emitContinuation && intent.kind !== 'suggestions' ? intent : { ...intent, cursor: null };
  const binding = (
    basis: Pick<CoreSearchStructuredPageBasis, 'activeRevision' | 'invalidationRevision'>,
  ): CursorBindingInput => ({
    group: 'product',
    intent: { intentDigest: coreSearchStableDigest(canonicalIntent) },
    laneId: lane.laneId,
    languageTag: guest.languageTag,
    operation: cursorOperation[intent.kind],
    purpose: intent.purpose === 'browse' ? 'browse' : 'query',
    scope: {
      channel: guest.channel,
      customer: retail?.customer ?? (company === undefined ? { kind: 'guest' } : companyCustomer(company)),
      marketId: guest.marketId,
      sellingLegalEntityId: guest.sellingLegalEntityId,
      storefrontAppId: guest.storefrontAppId,
      tenantId: guest.tenantId,
    },
    stamps: {
      analyzer,
      assortmentBasis:
        retail === undefined ? sealDigest : coreSearchStableDigest({ authority: retail.stamp, sealDigest }),
      catalogBasis: seal.catalogBasis,
      configuration: configGeneration,
      guestBasis: seal.sliceBasisKey,
      invalidationRevision: basis.invalidationRevision,
      lexicon: lexiconRevision,
      projectionGeneration: basis.activeRevision,
    },
  });
  const keyring = emitContinuation ? yield* Effect.serviceOption(CursorKeyring) : Option.none();
  const continuation = Predicate.isNotNullish(token);
  // A replacement may no longer list the selected value. Authenticate before consulting its dictionary.
  const open = yield* continuation
    ? Effect.gen(function* openContinuation() {
        if (Option.isNone(keyring)) {
          return yield* new RestartRequired();
        }
        const projection = yield* CoreSearchProjectionStore;
        const generation = yield* projection.readGeneration(unit, scope).pipe(Effect.catch(unavailable));
        return yield* authenticateDiscoveryCursor({ binding: binding(generation), token }).pipe(
          Effect.provideContext(Context.make(CursorKeyring, keyring.value)),
        );
      })
    : Effect.void;
  return {
    binding,
    constraint: retail?.constraint,
    continuation,
    keyring,
    open,
    planBinding: { configGeneration, laneId: lane.laneId, lexiconRevision, sealDigest },
  };
});

const matchesBoundTarget = (
  { group, intent }: Pick<BuildCoreQueryInput, 'group' | 'intent'>,
  bound: DiscoveryQueryBinding,
  context: QueryContext,
) =>
  group === productGroup &&
  (context.retail?.pricing === undefined || intent.kind === 'listing') &&
  bound.discovery.guest.languageTag === intent.languageTag;

/** Only a complete, nonempty first listing page can ask Catalog about all matched Products. */
const pricingForPage = (
  { discovery, identity, readAt, retail }: Effect.Success<ReturnType<typeof prepareBoundPublication>>,
  page: CoreSearchStructuredPage,
  productRefs: DiscoveryReleaseEvidence['productRefs'],
  firstPage: boolean,
) =>
  retail !== undefined &&
  firstPage &&
  page.next === undefined &&
  page.total === productRefs.length &&
  productRefs.length > 0 &&
  productRefs.length <= 24
    ? retail.price(productRefs, discovery, identity, readAt)
    : Effect.undefined;

/** Released prices, Catalog's statement that the page has too many selections to price, or neither. */
const retailFields = (
  pricing: Effect.Success<ReturnType<typeof pricingForPage>>,
  validUntil: DateTime.Utc,
): Pick<VerifiedPageObservation, 'retailPricing' | 'retailPricingDeclined'> => {
  if (pricing === undefined) {
    return {};
  }
  return pricing === RETAIL_PRICING_TOO_MANY
    ? { retailPricingDeclined: RETAIL_PRICING_TOO_MANY }
    : { retailPricing: pricing(validUntil) };
};

/** Only an admitted Retail question that asked for one-unit prices releases the customer's own prices. */
const releasesRetailPrices = (context: QueryContext) => context.retail?.pricing !== undefined;

/** Only a staff explanation asks Core which adjustments each hit ranked with; no other read names their rules. */
const explainedAdjustmentRules = (
  include: DiscoveryQueryInput<never, never>['include'],
  plan: BuildCoreQueryInput,
  request: Effect.Success<ReturnType<typeof buildCoreQuery>>,
) =>
  include.adjustments === true
    ? coreQueryAdjustmentRules(plan, request).pipe(Effect.map(Option.some))
    : Effect.succeedNone;

export const runBoundDiscoveryQuery = Effect.fnUntraced(function* runBoundDiscoveryQuery<E, R>(
  input: DiscoveryQueryInput<E, R>,
  bound: DiscoveryQueryBinding,
  context: QueryContext,
) {
  const { group, include, intent, pageSize } = input;
  const configuration = copyConfiguration(bound.configuration);
  const { scope } = context;
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  if (!matchesBoundTarget(input, bound, context)) {
    return yield* unavailable();
  }
  const emitContinuation = bound.emitContinuation && intent.kind !== 'suggestions';
  const publication = yield* prepareBoundPublication({ ...bound, configuration }, context, true);
  const { discovery, identity, readAt, rereadIdentity, retail, unit, verify } = publication;
  const initialTerms = yield* input.resolveTerms(copyObservation(discovery), copyConfiguration(configuration));
  const structured = yield* validateBoundProfile(
    discovery,
    configuration,
    Object.values(initialTerms.metrics),
    scope,
    initialTerms.analyzer,
  );
  const lexical = planLexical(
    intent.query ?? '',
    { ...configuration, protectedIdentityTerms: initialTerms.protectedIdentityTerms },
    initialTerms.analyzer,
  ).pipe(Effect.catchTag('QueryUnsupported', unavailable));
  const stores = yield* DiscoveryReadStores;
  const [lexicalPlan, store] = yield* Effect.all([lexical, stores.forLane(structured)], { concurrency: 1 });
  const { binding, constraint, continuation, keyring, open, planBinding } = yield* bindContinuation(
    publication,
    configuration,
    intent,
    emitContinuation,
    scope,
  );
  const { facetValues, scopeId, terms } = yield* resolveBoundTerms(
    initialTerms,
    store.readFacetDictionary,
    unit,
    identity,
    context,
    constraint,
  );
  const plan: BuildCoreQueryInput = {
    ...terms,
    binding: planBinding,
    group,
    include,
    intent,
    lexicalPlan,
    merchandising: configuration.merchandising,
    now: DateTime.toUtc(readAt),
    pageSize,
    policy: { options: configuration.options, scope: configuration.scope },
    profileFingerprint: identity.profileFingerprint,
    retailPriced: releasesRetailPrices(context),
    unit,
  };
  const request = yield* buildCoreQuery(plan);
  if (request.pageSize > 24) {
    return yield* invalidCoreQuery();
  }
  const adjustmentRules = yield* explainedAdjustmentRules(include, plan, request);
  const requestDigest = coreSearchStableDigest(request);
  const pageRequest = open === undefined ? request : { ...request, after: yield* open(requestDigest) };
  const completeInput =
    retail === undefined ? yield* bindCompleteInput(plan, request, scope) : Option.none<CompleteInput>();
  const slots = request.lexical?.request.slots ?? [];
  const page = yield* store.queryPage(pageRequest, scope, constraint).pipe(
    timeGuestPhase('page'),
    Effect.catchTags({
      CoreSearchProjectionInvalid: () =>
        continuation ? Effect.fail(new RestartRequired()) : Effect.fail(invalidCoreQuery()),
      CoreSearchProjectionUnavailable: unavailable,
      LexicalAnalyzerUnavailable: unavailable,
      LexicalInvalid: invalidCoreQuery,
      LexicalTooComplex: invalidCoreQuery,
      LexicalUnsupported: invalidCoreQuery,
    }),
  );
  if (!matchesPagePublication(page.basis, identity, scopeId)) {
    return yield* context.fast === undefined ? unavailable() : context.fast.laneMoved;
  }
  const [productRefs, facets] = yield* Effect.all(
    [
      decodeProductRefs(page.hits.map(({ document }) => document.ref)).pipe(Effect.catch(unavailable)),
      resolvePageFacets(page.counts, request.counts, facetValues, scope),
    ],
    { concurrency: 1 },
  );
  const pricing = yield* pricingForPage(publication, page, productRefs, emitContinuation && !continuation);
  const { evidence, guard, proof } = yield* verify(
    productRefs,
    facets,
    page.basis,
    groupsForRelease(intent.kind, configuration, input.groupReads),
  );
  if (continuation && proof.rejectedProductRefs !== undefined) {
    return yield* new RestartRequired();
  }
  const released = yield* filterReleasedPage(
    page,
    proof,
    completeInput,
    include,
    plan.listingTerms?.counts === unavailableCounts,
    evidence.facets,
    unavailable,
  );
  const next =
    proof.rejectedProductRefs === undefined
      ? yield* releaseContinuation(
          discovery,
          proof,
          released.page,
          binding(released.page.basis),
          requestDigest,
          keyring,
          unavailable,
        )
      : undefined;
  if (!proof.allowsReleaseAt(yield* DateTime.now)) {
    return yield* unavailable();
  }
  const baseObservation = {
    adjustmentRules,
    continuation,
    evidence,
    hasAttributeFilters: hasAttributeFilters(intent),
    identity,
    isAdmittedScope: (candidate: OperationalScope) => candidate === scope,
    page: released.page,
    proof,
    rereadIdentity,
    slots,
  };
  const priceFields = retailFields(pricing, proof.validUntil);
  const observation = { ...baseObservation, ...priceFields };
  yield* guard(priceFields.retailPricing);
  const verifiedPage = new VerifiedPage(
    verifiedPageMint,
    Option.match(completeInput, {
      onNone: () => observation,
      onSome: (complete) => ({ ...observation, completeInput: complete }),
    }),
  );
  return {
    kind: 'page',
    page: releasablePage(released.facets, next, released.total ?? undefined),
    verifiedPage,
  } as const;
});

/** At most this many fresh attempts follow a read that failed while its publication moved. */
const publicationRestarts = 2;

/**
 * Whether the serving publication moved since `bound` was read: another lane or seal now serves the slice, or Core
 * already committed past the bound lane (a catch-up commits Core first and seals the lane right after).
 */
const publicationMoved = (bound: DiscoveryContext, context: QueryContext) =>
  context
    .transaction(
      Effect.fn('CommerceSearch.publicationMoved')(function* observeServingPublication(
        services: DiscoveryQueryServices,
      ) {
        if (
          bound.categoryStamp !== undefined &&
          bound.categoryStamp !== (yield* currentCategoryStamp(services, context.scope))
        ) {
          return true;
        }
        const lane = Option.getOrUndefined(yield* services.directory.lookup(bound.guest))?.lane;
        if (lane === null || lane === undefined) {
          return false;
        }
        if (
          lane.laneId !== bound.lane.laneId ||
          String(lane.sealRevision) !== String(bound.lane.sealRevision) ||
          String(lane.coreActiveRevision) !== bound.lane.coreActiveRevision ||
          String(lane.coreInvalidationRevision) !== bound.lane.coreInvalidationRevision
        ) {
          return true;
        }
        const unit = yield* discoveryProjectionUnit(bound.lane);
        const generation = yield* (yield* CoreSearchProjectionStore).readGeneration(unit, context.scope);
        return !matchesPublication(generation, bound.lane);
      }),
    )
    .pipe(
      (transaction) => (context.retail === undefined ? transaction.pipe(timeGuestPhase('publication')) : transaction),
      Effect.orElseSucceed(() => false),
    );

/**
 * Run a storefront read again when it was refused because the serving publication moved under it. A catch-up advances
 * Core and re-seals the lane while reads are in flight; such a read never releases its page, and the next attempt
 * binds the new publication instead of answering unavailable.
 */
export const withPublicationRestart = <A, E, R>(
  context: QueryContext,
  attempt: (context: QueryContext) => Effect.Effect<A, E, R>,
) => {
  const run = Effect.fnUntraced(function* runAttempt(
    restarts: number,
  ): Effect.fn.Return<A, E, R | CoreSearchProjectionStore> {
    const servedPublication = yield* Ref.make(Option.none<DiscoveryContext>());
    const exit = yield* Effect.exit(attempt({ ...context, servedPublication }));
    const bound = yield* Ref.get(servedPublication);
    if (
      Exit.isSuccess(exit) ||
      restarts === publicationRestarts ||
      Option.isNone(bound) ||
      !exit.pipe(Exit.findErrorOption, Option.exists(Schema.is(QueryUnavailable))) ||
      !(yield* publicationMoved(bound.value, context))
    ) {
      return yield* exit;
    }
    return yield* run(restarts + 1);
  });
  return run(0);
};

export const runDiscoveryQuery = Effect.fnUntraced(function* runDiscoveryQuery<E, R>(
  input: DiscoveryQueryInput<E, R>,
  context: QueryContext,
) {
  const binding = yield* resolveServingDiscoveryBinding(input, context);
  return 'kind' in binding ? binding : yield* runBoundDiscoveryQuery(input, binding, context);
});
