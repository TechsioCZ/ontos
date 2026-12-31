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
  CoreSearchStructuredGroupPageRequestInput,
  CoreSearchStructuredPage,
  CoreSearchStructuredPageBasis,
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredReadConstraint,
  CoreSearchStructuredStoreService,
} from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchPublicGenerationPin } from '@app/core-runtime/search/structured/live';
import { Array as Arr, Context, DateTime, Effect, Exit, Option, Predicate, Ref, Schema } from 'effect';
import assert from 'node:assert/strict';
import {
  FacetGroupSchema,
  FacetGroupsSchema,
  compareFacetDecimals,
  facetGroupKey,
  facetValueKey,
} from '@app/commerce-search-contracts/domain/facets';
import type { FacetGroup } from '@app/commerce-search-contracts/domain/facets';
import type { StorefrontListingFacets } from '@app/commerce-search-contracts/domain/storefront-search';
import { readNow } from './read-clock.ts';
import { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import { discoveryFieldRole, discoveryStructuredProfile } from '../configuration/policy/profile.ts';
import { facetTermOf, facetUnitOf, groupFacetDictionary } from '../facets/model.ts';
import type { DiscoveryFacetKey, DiscoveryFacetValue } from '../facets/model.ts';
import { discoveryLexicalScope, laneStructured } from '../projection/lane-build/descriptor.ts';
import { contentPageChoice } from '../projection/groups/page-choice.ts';
import { groupUnitsOfOptions } from '../projection/groups/units.ts';
import { discoveryProjectionUnit } from '../projection/run/registration.ts';
import { readEffectiveConfiguration } from './configuration.ts';
import type { ConfigurationSelector, EffectiveSearchConfiguration, QueryConfigurationReads } from './configuration.ts';
import { withDiscoveryContext } from './context.ts';
import type { DiscoveryContext, DiscoveryContextServices, DiscoveryRunContext } from './context.ts';
import { buildCoreQuery, coreQueryAdjustmentRules, discoveryRequestBinding, unavailableCounts } from './core-query.ts';
import type { BuildCoreQueryInput } from './core-query.ts';
import { CursorKeyring } from './cursor-keyring.ts';
import { DiscoveryReadStores } from './lane-store.ts';
import type { ReadLaneFacets, resolveLaneListing } from './listing-facets.ts';
import type { ActiveCursorKeyring } from './cursor-keyring.ts';
import { authenticateDiscoveryCursor, sealDiscoveryCursor } from './cursor.ts';
import type { CursorBindingInput } from './cursor.ts';
import { RestartRequired } from './errors.ts';
import { planLexical } from './lexical-plan.ts';
import type { LexicalAnalyzer, LexicalPlan } from './lexical-plan.ts';
import {
  admitContentReferences,
  groupRelease,
  LIVE_REFILL_READS,
  planGroupPages,
  presentGroupHits,
  wantedGroupPointers,
} from './group-readers.ts';
import type { DiscoveryGroupAsk, GroupPagePlan, GroupRelease, ReleasedGroups } from './group-readers.ts';
import { noteGuestRefusal, timeGuestPhase } from './guest-timing.ts';
import { publicFacetKey, publicFacetValue, readFacetHypotheses } from './metric-facet-hypotheses.ts';
import type { FacetHypothesis } from './metric-facet-hypotheses.ts';
import { invalidCoreQuery, unavailableCoreQuery } from './order.ts';
import { authorizeRetailPublication, readRetailInventory, retailReleaseWithoutProducts } from './retail-publication.ts';
import { releaseRefusal, sameIdentity, StorefrontReleaseGuard, verifyDiscoveryRelease } from './release.ts';
import type {
  DiscoveryReleaseContext,
  DiscoveryReleaseEvidence,
  DiscoveryReleaseIdentity,
  ReleaseGuard,
  VerifiedDiscoveryRelease,
} from './release.ts';
import { QUERY_PARSE_OPTIONS } from './request.ts';
import { logProductSearchFailure } from '../services/guest-admission.ts';
import { QueryUnavailable } from './outcome.ts';
import { companyCustomer } from '../services/company-admission.ts';
import { corePageUnavailable, queryUnavailable, readBoundLane } from './slice-directory.ts';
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
   * The Category and Content groups read beside the Product page from the slice's group units, in the page's Core
   * snapshot; released by the keyed owner check.
   */
  readonly groups?: DiscoveryGroupAsk;
  /**
   * Read, for each counted facet value of a complete first page released whole, the hypothetical answer with that value
   * added (`readFacetHypotheses`), for an edge that narrows the page by a filter Search cannot evaluate.
   */
  readonly metricFacets?: true;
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
          result: { count: bucket.count, value: publicFacetValue(value) },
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
    // Option carries its tag on the prototype, not among the copied fields.
    if (Option.isOption(value)) {
      Object.setPrototypeOf(copy, Reflect.getPrototypeOf(value));
    }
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
  readonly localRelease: ReleaseGuard;
  /** The facet hypotheses the read asked for, when its page was complete, released whole and counted. */
  readonly metricFacets?: readonly FacetHypothesis[];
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

// A lookup can outlast the first proof. Recheck the same attempt, not a newer page or a more generous deadline.
const afterRegistry = Effect.fnUntraced(function* afterRegistry(
  proof: VerifiedDiscoveryRelease,
  pricing: RetailPublishedPricing | undefined,
  groups: GroupRelease | undefined,
  check: (reads?: GroupRelease) => Effect.Effect<VerifiedDiscoveryRelease, InstanceType<typeof QueryUnavailable>>,
  scope: QueryContext['scope'],
) {
  const fresh = yield* check(groups);
  const now = yield* readNow;
  if (
    (groups !== undefined && Option.isNone(groups.released())) ||
    releaseRefusal(proof, now, pricing) !== undefined ||
    !fresh.allowsReleaseAt(now) ||
    (pricing !== undefined && DateTime.isLessThan(fresh.validUntil, pricing.validUntil)) ||
    coreSearchStableJson(proof.companyFilter ?? null) !== coreSearchStableJson(fresh.companyFilter ?? null) ||
    proof.ownerFence?.policyEpoch !== fresh.ownerFence?.policyEpoch ||
    proof.ownerFence?.sourceEpoch !== fresh.ownerFence?.sourceEpoch ||
    (proof.rejectedProductRefs === undefined) !== (fresh.rejectedProductRefs === undefined) ||
    coreSearchStableJson(proof.rejectedProductRefs ?? []) !== coreSearchStableJson(fresh.rejectedProductRefs ?? [])
  ) {
    return yield* queryUnavailable(scope, stages);
  }
  return yield* Effect.void;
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
              return {
                configuration,
                configurationSelector: activeSelector,
                discovery: initial,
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

const admittedHits = (page: CoreSearchStructuredPage, rejected: DiscoveryReleaseEvidence['productRefs']) => {
  const ids = new Set(rejected.map(({ resourceId }) => resourceId));
  return page.hits.filter(({ document }) => !ids.has(document.ref.resourceId));
};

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
    // The rejection list covers page rows only. Even an empty list cannot attest off-page aggregates or a position.
    const { next: _next, total: _total, ...unaggregated } = page;
    return Effect.succeed({
      facets: { state: unavailableCounts } as const,
      page: {
        ...unaggregated,
        counts: [],
        hits: admittedHits(page, rejected),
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
  const readAt = yield* readNow;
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
        ).pipe(Effect.catch((error) => queryUnavailable(scope, 'RetailInventoryUnavailable', error)));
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
  const reread = (groups?: GroupRelease) => {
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
        if (retail !== undefined) {
          const current = yield* readRetailInventory(services, fresh, freshIdentity, generation, unit).pipe(
            Effect.catch((error) => queryUnavailable(scope, 'RetailInventoryRecheckFailed', error)),
          );
          if (!retail.matches(current)) {
            return yield* queryUnavailable(scope, 'RetailInventoryRecheckFailed');
          }
        }
        if (groups !== undefined) {
          if (!sameIdentity(identity, freshIdentity)) {
            return yield* unavailable();
          }
          yield* groups.read(services);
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
    groupReads?: GroupRelease,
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
    const check = (groups?: GroupRelease) =>
      verifyDiscoveryRelease(
        evidence,
        {
          call: snapshotCall,
          company: context.company,
          deferredAdmission: context.deferredAdmission,
          fast: context.fast === undefined ? undefined : { core: { basis, unit }, handle: context.fast },
          groupReads: groups === undefined ? undefined : { read: (services) => groups.read(services) },
          scope,
        },
        () => Effect.provideContext(reread(groups), environment),
        fenceRecheckIdentity,
        renewRetail,
      );
    const proof = yield* check(groupReads).pipe(timeGuestPhase('release'));
    const guard = (pricing?: RetailPublishedPricing) => {
      const local = readNow.pipe(
        Effect.flatMap((now) => {
          const refusal = releaseRefusal(proof, now, pricing);
          return refusal === undefined ? Effect.void : queryUnavailable(scope, refusal);
        }),
      );
      return { afterLookup: afterRegistry(proof, pricing, groupReads, check, scope), local };
    };
    return { evidence: proof.rejectedProductRefs === undefined ? evidence : { ...evidence, facets: [] }, guard, proof };
  });
  return { company: context.company, discovery, identity, readAt, rereadIdentity, retail, seal, unit, verify };
});

interface CompanyRead {
  readonly constraint: CoreSearchStructuredReadConstraint;
  readonly proof: VerifiedDiscoveryRelease;
}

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
  companyRead: CompanyRead | undefined,
) {
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  const configGeneration = String(configuration.generation);
  const { lexiconRevision } = configuration;
  const stamps = { seal: seal.digest, sealRevision: String(lane.sealRevision) };
  const sealDigest = coreSearchStableDigest(
    companyRead === undefined ? stamps : { ...stamps, companyFilter: companyRead.proof.companyFilter },
  );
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
    constraint: companyRead?.constraint ?? retail?.constraint,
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

const planBoundGroups = Effect.fnUntraced(function* planBoundGroups(input: {
  readonly ask: DiscoveryGroupAsk | undefined;
  readonly configuration: EffectiveSearchConfiguration;
  readonly discovery: DiscoveryContext;
  readonly lexicalPlan: LexicalPlan;
  readonly requestBinding: string;
  readonly scope: QueryContext['scope'];
}): Effect.fn.Return<Option.Option<GroupPagePlan>, InstanceType<typeof QueryUnavailable>, CommerceSearchCapabilities> {
  const { ask, configuration, discovery, lexicalPlan, requestBinding, scope } = input;
  if (ask === undefined) {
    return Option.none();
  }
  const capabilities = yield* CommerceSearchCapabilities;
  const analyzer = Option.getOrUndefined(capabilities.scopeEvidence(configuration.scope))?.profileAnalyzer;
  // The asking storefront's pages: its channel and the registration the Shell verified its client for, never a
  // request parameter. Without a verified registration no Content unit is wanted, so the group is not ready.
  const pageChoice = contentPageChoice(discovery.guest.channel, scope.trustedStorefrontResourceId);
  const wanted =
    analyzer === undefined
      ? []
      : yield* groupUnitsOfOptions({
          analyzer,
          installed: yield* capabilities.read,
          options: configuration.options,
          pageChoice,
          scope: configuration.scope,
        }).pipe(Effect.catch((error) => queryUnavailable(scope, stages, error)));
  const plan = yield* planGroupPages({
    ask,
    binding: requestBinding,
    groupUnits: wantedGroupPointers(discovery.groupUnits, wanted),
    guest: discovery.guest,
    lexicalPlan,
    options: configuration.options,
  }).pipe(Effect.catch((error) => queryUnavailable(scope, stages, error)));
  return Option.some(plan);
});

/**
 * The presented groups of the first read and the live release check of the Products its Content hits name. A Content
 * read the check left short is read again beside the same publication (`reread`), every named Product the check
 * rejected withheld by Core; `catchingUp` is set when those refills could not complete it.
 */
const presentBoundGroups = Effect.fnUntraced(function* presentBoundGroups<ER, RR>(
  groupPlan: GroupPagePlan | undefined,
  page: CoreSearchStructuredPage,
  { discovery, verify }: Effect.Success<ReturnType<typeof prepareBoundPublication>>,
  scope: QueryContext['scope'],
  reread: (
    groups: readonly CoreSearchStructuredGroupPageRequestInput[],
  ) => Effect.Effect<CoreSearchStructuredPage, ER, RR>,
) {
  if (groupPlan === undefined) {
    return { catchingUp: false, guards: [] };
  }
  const { tenantId } = discovery.guest;
  const presented = yield* presentGroupHits(groupPlan, page.groups, tenantId).pipe(
    Effect.catch((error) => queryUnavailable(scope, stages, error)),
  );
  const { catchingUp, groups, guards } = yield* admitContentReferences(
    { pages: page.groups, plan: groupPlan, presented, tenantId },
    Effect.fnUntraced(function* verifyNamedProducts(batch: readonly string[]) {
      const refs = yield* decodeProductRefs(
        batch.map((resourceId) => ({
          moduleId: 'commerce.catalog',
          resourceId,
          resourceType: 'commerce.catalog.product',
          tenantId: discovery.guest.tenantId,
        })),
      ).pipe(Effect.catch((error) => queryUnavailable(scope, stages, error)));
      const { guard, proof } = yield* verify(refs, [], page.basis);
      return { guard: guard(), rejected: (proof.rejectedProductRefs ?? []).map(({ resourceId }) => resourceId) };
    }),
    reread,
  );
  return { catchingUp, guards, release: groupRelease(groups, discovery.guest) };
});

const releasedGroupHits = Effect.fnUntraced(function* releasedGroupHits(
  release: GroupRelease | undefined,
): Effect.fn.Return<Option.Option<ReleasedGroups>, InstanceType<typeof QueryUnavailable>> {
  if (release === undefined) {
    return Option.none();
  }
  const groups = Option.getOrUndefined(release.released());
  if (groups === undefined) {
    return yield* unavailableCoreQuery();
  }
  return Option.some(groups);
});

/**
 * The proof an answer is released under: a Content group its refills left short catches up as a dropped Product does,
 * so the answer has no total and no next page.
 */
const answerProof = (proof: VerifiedDiscoveryRelease, contentCatchingUp: boolean): VerifiedDiscoveryRelease =>
  contentCatchingUp && proof.rejectedProductRefs === undefined ? { ...proof, rejectedProductRefs: [] } : proof;

const groupPageRequests = (plan: GroupPagePlan | undefined) =>
  plan === undefined || plan.requests.length === 0 ? undefined : plan.requests;

/**
 * The facet hypotheses a read asked for (`readFacetHypotheses`), only of a complete first page whose facets were
 * counted: any other page has no exact prospective count to name.
 */
const facetHypothesesOf = (
  {
    asked,
    continuation,
    counted,
    include,
  }: {
    readonly asked: true | undefined;
    readonly continuation: boolean;
    readonly counted: boolean;
    readonly include: DiscoveryQueryInput<never, never>['include'];
  },
  page: CoreSearchStructuredPage,
  hypotheses: Pick<Parameters<typeof readFacetHypotheses>[0], 'dictionary' | 'read' | 'request'>,
) =>
  asked === true &&
  !continuation &&
  counted &&
  page.next === undefined &&
  authorizedTotal(page, include) === page.hits.length
    ? readFacetHypotheses({ ...hypotheses, counts: page.counts, page })
    : Effect.succeedNone;

/** A page released with Products dropped is not the page its hypotheses were read of, so it names none. */
const releasedHypotheses = (
  hypotheses: Effect.Success<ReturnType<typeof facetHypothesesOf>>,
  { rejectedProductRefs }: VerifiedDiscoveryRelease,
) => (rejectedProductRefs === undefined ? hypotheses : Option.none());

const companyRestriction = Effect.fnUntraced(function* companyRestriction(
  { identity, unit }: Effect.Success<ReturnType<typeof prepareBoundPublication>>,
  firstProof: VerifiedDiscoveryRelease,
  companyRead: CompanyRead | undefined,
  scope: OperationalScope,
  continuation: boolean,
) {
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  if (firstProof.companyFilter !== undefined && companyRead === undefined) {
    // Discard the entire unconstrained read. Core verifies the exact publication and applies the live
    // subset before matching, dictionary lookup, counting and pagination on the second and final pass.
    if (continuation) {
      return yield* new RestartRequired();
    }
    const projection = yield* CoreSearchProjectionStore;
    const generation = yield* projection.readGeneration(unit, scope).pipe(Effect.catch(unavailable));
    if (!generation.coverageVerified || !matchesPublication(generation, identity)) {
      return yield* unavailable();
    }
    const { activeGenerationKey, activeRevision, invalidationRevision } = generation;
    const { publishedResourceIds, resourceIds } = firstProof.companyFilter;
    return Option.some<CompanyRead>({
      constraint: { activeGenerationKey, activeRevision, invalidationRevision, publishedResourceIds, resourceIds },
      proof: firstProof,
    });
  }
  if (
    companyRead !== undefined &&
    (firstProof.rejectedProductRefs !== undefined ||
      !companyRead.proof.allowsReleaseAt(yield* readNow) ||
      coreSearchStableJson(firstProof.companyFilter ?? null) !==
        coreSearchStableJson(companyRead.proof.companyFilter ?? null))
  ) {
    return yield* unavailable();
  }
  return Option.none<CompanyRead>();
});

const continuationRestriction = Effect.fnUntraced(function* continuationRestriction(
  publication: Effect.Success<ReturnType<typeof prepareBoundPublication>>,
  intent: DiscoveryQueryInput<never, never>['intent'],
  scope: OperationalScope,
  previous: CompanyRead | undefined,
) {
  if (previous !== undefined) {
    return Option.some(previous);
  }
  if (publication.company === undefined || intent.kind === 'suggestions' || !Predicate.isNotNullish(intent.cursor)) {
    return Option.none<CompanyRead>();
  }
  const projection = yield* CoreSearchProjectionStore;
  const generation = yield* projection
    .readGeneration(publication.unit, scope)
    .pipe(Effect.catch((error) => queryUnavailable(scope, stages, error)));
  const { proof } = yield* publication.verify([], [], generation);
  return yield* companyRestriction(publication, proof, undefined, scope, false);
});

const readBoundPage = Effect.fnUntraced(function* readBoundPage<E, R>(
  input: DiscoveryQueryInput<E, R>,
  bound: DiscoveryQueryBinding,
  context: QueryContext,
  previous?: CompanyRead,
) {
  const { group, include, intent, pageSize } = input;
  const configuration = copyConfiguration(bound.configuration);
  const { scope } = context;
  const unavailable = (cause?: unknown) => queryUnavailable(scope, stages, cause);
  const emitContinuation = bound.emitContinuation && intent.kind !== 'suggestions';
  const publication = yield* prepareBoundPublication({ ...bound, configuration }, context, true);
  const { discovery, identity, readAt, rereadIdentity, unit, verify } = publication;
  const companyRead = Option.getOrUndefined(yield* continuationRestriction(publication, intent, scope, previous));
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
  const lexicalPlan = yield* lexical;
  const { binding, constraint, continuation, keyring, open, planBinding } = yield* bindContinuation(
    publication,
    configuration,
    intent,
    emitContinuation,
    scope,
    companyRead,
  );
  const groupPlan = Option.getOrUndefined(
    yield* planBoundGroups({
      ask: input.groups,
      configuration,
      discovery,
      lexicalPlan,
      requestBinding: discoveryRequestBinding(planBinding),
      scope,
    }),
  );
  const stores = yield* DiscoveryReadStores;
  const store = yield* stores.forLane(structured, groupPlan?.registrations ?? []);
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
    constraint === undefined ? yield* bindCompleteInput(plan, request, scope) : Option.none<CompleteInput>();
  const slots = request.lexical?.request.slots ?? [];
  const movedPublication = () => (context.fast === undefined ? unavailable() : context.fast.laneMoved);
  const refusedContinuation = () =>
    continuation ? Effect.fail(new RestartRequired()) : Effect.fail(invalidCoreQuery());
  const queryCore = (
    candidateRequest: Parameters<CoreSearchStructuredStoreService['queryPage']>[0],
    // Core refuses a refill's continuation of this request's own read only when the publication moved in between.
    refused: typeof movedPublication | typeof refusedContinuation,
    groups?: ReturnType<typeof groupPageRequests>,
  ) =>
    store.queryPage(candidateRequest, scope, constraint, groups).pipe(
      timeGuestPhase('page'),
      Effect.catchTags({
        CoreSearchProjectionInvalid: refused,
        CoreSearchProjectionUnavailable: (error) => corePageUnavailable(scope, error),
        LexicalAnalyzerUnavailable: (error) => queryUnavailable(scope, 'CorePageLexical', error),
        LexicalInvalid: invalidCoreQuery,
        LexicalTooComplex: invalidCoreQuery,
        LexicalUnsupported: invalidCoreQuery,
      }),
    );
  const readPage = Effect.fnUntraced(function* readPage(...asked: Parameters<typeof queryCore>) {
    const page = yield* queryCore(...asked);
    if (!matchesPagePublication(page.basis, identity, scopeId)) {
      return yield* movedPublication();
    }
    return page;
  });
  // Hypothetical reads run beside each other and beside an owner call, where no owner transaction may open: a moved
  // publication only leaves them out here, and the release below decides what the move means for the page.
  const readHypothesis = (candidate: CoreSearchStructuredPageRequest) =>
    queryCore(candidate, unavailable).pipe(
      Effect.option,
      Effect.map(Option.filter(({ basis }) => matchesPagePublication(basis, identity, scopeId))),
    );
  const firstPage = yield* readPage(pageRequest, refusedContinuation, groupPageRequests(groupPlan));
  // A Content refill reads its group beside the smallest page of the same request, whose Products it never uses.
  const besideRefill = { ...request, counts: [], include: { matchedMembers: 0, total: false }, pageSize: 1 };
  const { catchingUp, guards, release } = yield* presentBoundGroups(
    groupPlan,
    firstPage,
    publication,
    scope,
    (groups) => readPage(besideRefill, movedPublication, groups),
  );
  const [productRefs, facets] = yield* Effect.all(
    [
      decodeProductRefs(firstPage.hits.map(({ document }) => document.ref)).pipe(Effect.catch(unavailable)),
      resolvePageFacets(firstPage.counts, request.counts, facetValues, scope),
    ],
    { concurrency: 1 },
  );
  const countsUnavailable = plan.listingTerms?.counts === unavailableCounts;
  // Neither needs the other, and both are facts of the page: the release that follows is decided after them.
  const [pricing, hypotheses] = yield* Effect.all(
    [
      pricingForPage(publication, firstPage, productRefs, emitContinuation && !continuation).pipe(
        Effect.tapError(() => logProductSearchFailure(scope, 'PagePricingUnavailable')),
      ),
      facetHypothesesOf({ asked: input.metricFacets, continuation, counted: !countsUnavailable, include }, firstPage, {
        dictionary: facetValues,
        read: readHypothesis,
        request,
      }),
    ],
    { concurrency: 2 },
  );
  const initialProof = yield* verify(productRefs, facets, firstPage.basis, release);
  const restriction = yield* companyRestriction(publication, initialProof.proof, companyRead, scope, continuation);
  if (Option.isSome(restriction)) {
    return { kind: 'restrict', read: restriction.value } as const;
  }
  // Recheck the retained prefix together with each refill so one final fence covers every returned row.
  const initial = { page: firstPage, verified: initialProof };
  const refill = Effect.fnUntraced(function* refill(current: typeof initial) {
    const rejected = current.verified.proof.rejectedProductRefs;
    if (rejected === undefined || current.page.next === undefined) {
      return current;
    }
    const retained = admittedHits(current.page, rejected);
    const missing = current.page.hits.length - retained.length;
    if (missing === 0) {
      return current;
    }
    const following = yield* readPage({ ...request, after: current.page.next, pageSize: missing }, movedPublication);
    const hits = [...retained, ...following.hits.slice(0, missing)];
    const refs = yield* decodeProductRefs(hits.map(({ document }) => document.ref)).pipe(Effect.catch(unavailable));
    const verified = yield* verify(refs, [], following.basis, release);
    if (verified.proof.rejectedProductRefs === undefined) {
      return yield* queryUnavailable(scope, 'WithdrawalProofChanged');
    }
    return { page: { ...following, hits }, verified };
  });
  const {
    page,
    verified: { evidence, guard, proof },
  } =
    continuation || Option.isSome(completeInput)
      ? initial
      : yield* Effect.reduce(Arr.range(1, LIVE_REFILL_READS), () => initial, refill);
  const answered = answerProof(proof, catchingUp);
  if (continuation && answered.rejectedProductRefs !== undefined) {
    return yield* new RestartRequired();
  }
  const released = yield* filterReleasedPage(
    page,
    answered,
    completeInput,
    include,
    countsUnavailable,
    evidence.facets,
    () => queryUnavailable(scope, 'WithdrawalCompleteInput'),
  );
  const next =
    answered.rejectedProductRefs === undefined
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
  if (!proof.allowsReleaseAt(yield* readNow)) {
    return yield* unavailable();
  }
  const priceFields = retailFields(pricing, proof.validUntil);
  const pageGuard = guard(priceFields.retailPricing);
  const baseObservation = {
    adjustmentRules,
    continuation,
    evidence,
    hasAttributeFilters: hasAttributeFilters(intent),
    identity,
    isAdmittedScope: (candidate: OperationalScope) => candidate === scope,
    localRelease: pageGuard.local,
    page: released.page,
    proof,
    rereadIdentity,
    slots,
  };
  const observation = Option.match(releasedHypotheses(hypotheses, answered), {
    onNone: () => ({ ...baseObservation, ...priceFields }),
    onSome: (metricFacets) => ({ ...baseObservation, ...priceFields, metricFacets }),
  });
  const capture = yield* StorefrontReleaseGuard;
  const checks = [...guards, pageGuard];
  yield* capture(
    Effect.forEach(checks, (check) => check.afterLookup, { concurrency: 1, discard: true }),
    Effect.forEach(checks, (check) => check.local, { concurrency: 1, discard: true }),
  );
  const groups = Option.getOrUndefined(yield* releasedGroupHits(release));
  const verifiedPage = new VerifiedPage(
    verifiedPageMint,
    Option.match(completeInput, {
      onNone: () => observation,
      onSome: (complete) => ({ ...observation, completeInput: complete }),
    }),
  );
  return {
    groups,
    kind: 'page',
    page: releasablePage(released.facets, next, released.total ?? undefined),
    verifiedPage,
  } as const;
});

export const runBoundDiscoveryQuery = Effect.fnUntraced(function* runBoundDiscoveryQuery<E, R>(
  input: DiscoveryQueryInput<E, R>,
  bound: DiscoveryQueryBinding,
  context: QueryContext,
) {
  if (!matchesBoundTarget(input, bound, context)) {
    return yield* queryUnavailable(context.scope, stages);
  }
  const first = yield* readBoundPage(input, bound, context);
  if (first.kind === 'page') {
    return first;
  }
  const final = yield* readBoundPage(input, bound, context, first.read);
  if (final.kind !== 'page') {
    return yield* queryUnavailable(context.scope, stages);
  }
  return final;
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
