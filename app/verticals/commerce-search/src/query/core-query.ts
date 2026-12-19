import { tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import {
  CoreSearchStructuredPageRequestSchema,
  coreSearchStableDigest,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredPageRequest,
  CoreSearchStructuredPageRequestInput,
  CoreSearchStructuredCountRequestSchema,
  CoreSearchStructuredFilterSchema,
} from '@app/core-runtime/search/structured/contracts';
import { Effect, Match, Schema } from 'effect';
import type { DateTime } from 'effect';

import {
  FacetAttributeDefinitionRefSchema,
  compareFacetDecimals,
  facetValueKey,
} from '@app/commerce-search-contracts/domain/facets';
import type { FacetDecimal, FacetValue } from '@app/commerce-search-contracts/domain/facets';
import { isStorefrontPriceSort } from '@app/commerce-search-contracts/domain/storefront-search';
import type { ValidatedMerchandisingRuleSet } from '../configuration/merchandising/rules.ts';
import type { EffectivePolicy } from '../configuration/policy/effective.ts';
import { facetSelectionKeyText, lexicalTierOrder } from '../configuration/policy/schema.ts';
import type { FacetSelectionKey, SearchGroup, SearchOptions } from '../configuration/policy/schema.ts';
import {
  DiscoveryFilterSchema,
  attributeKind,
  axisKind,
  compileDiscoveryFilters,
  facetKeyOf,
  facetTermOf,
  facetUnitOf,
} from '../facets/model.ts';
import type { DiscoveryFacetKey, DiscoveryFacetValue, DiscoveryFilter } from '../facets/model.ts';
import { detectCodes } from './codes.ts';
import { lexicalTokensFitCore } from './lexical-plan.ts';
import type { LexicalPlan } from './lexical-plan.ts';
import { rankAdjustments } from './merchandising.ts';
import type { MerchandisingSelectorTerms } from './merchandising.ts';
import { RELEVANCE, invalidCoreQuery, refuseCoreQuery, resolveDiscoveryOrder, unavailableCoreQuery } from './order.ts';
import type { DiscoveryMetricBindings } from './order.ts';
import { QUERY_PARSE_OPTIONS } from './request.ts';
import type { DiscoveryIntent, ListingIntent } from './request.ts';
import { memberPolicy } from './variant-policy.ts';

export interface DiscoveryRequestBindingInput {
  readonly configGeneration: string;
  readonly laneId: string;
  readonly lexiconRevision: string;
  readonly sealDigest: string;
}

/** Hash the complete tuple, without separator ambiguity or truncation. */
export const discoveryRequestBinding = (input: DiscoveryRequestBindingInput): string =>
  coreSearchStableDigest([input.configGeneration, input.lexiconRevision, input.laneId, input.sealDigest]);

const brand = 'brand';
const category = 'category';
const selectorTerms: MerchandisingSelectorTerms = {
  brandFacet: facetKeyOf({ kind: brand }),
  categoryFacet: facetKeyOf({ kind: category }),
  referenceValue: (ref) =>
    ref.resourceType === 'commerce.catalog.product-category'
      ? facetTermOf({ categoryRef: ref, kind: category })
      : facetTermOf({ brandRef: ref, kind: brand }),
};

const metricRange = 'metric-range';
type MetricRange<A> = Omit<Extract<A, { readonly kind: typeof metricRange }>, 'members'>;
type EncodedCount = typeof CoreSearchStructuredCountRequestSchema.Encoded;
type CountRequest = Exclude<EncodedCount, { readonly kind: typeof metricRange }> | MetricRange<EncodedCount>;
export const unavailableCounts = 'unavailable';

/** Listing predicates and count candidates resolved against the admitted lane and owner evidence.
 * In particular, range unit revisions, hierarchy encoding and allowed count candidates cannot
 * be inferred from caller-supplied refs or request text.
 */
export interface DiscoveryListingTerms {
  /** `unavailable` when no installed source can count the enabled facets: the listing answers without them. */
  readonly counts: readonly CountRequest[] | typeof unavailableCounts;
  readonly filters: readonly DiscoveryFilter[];
  readonly metricFilters: readonly MetricRange<typeof CoreSearchStructuredFilterSchema.Encoded>[];
}

export interface BuildCoreQueryInput {
  readonly after?: CoreSearchStructuredPageRequestInput['after'];
  readonly binding: DiscoveryRequestBindingInput;
  readonly group: SearchGroup;
  readonly include: CoreSearchStructuredPageRequest['include'];
  readonly intent: DiscoveryIntent;
  readonly lexicalPlan: LexicalPlan;
  readonly listingTerms?: DiscoveryListingTerms;
  readonly merchandising?: ValidatedMerchandisingRuleSet;
  readonly metrics: DiscoveryMetricBindings;
  readonly now: DateTime.Utc;
  readonly pageSize: number;
  readonly policy: Pick<EffectivePolicy, 'options' | 'scope'>;
  readonly profileFingerprint: string;
  /**
   * The admitted Retail question releases the customer's own one-unit prices for a complete answer. Only then can the
   * price metric order or narrow it, after Pricing; Core never holds a customer's price.
   */
  readonly retailPriced?: boolean;
  readonly unit: CoreSearchStructuredPageRequestInput['unit'];
}

type Mutable<A> = { -readonly [Key in keyof A]: A[Key] };
type RankInput = Mutable<Parameters<typeof rankAdjustments>[0]>;
type SortInput = Mutable<Parameters<typeof resolveDiscoveryOrder>[0]>;
type PageInput = Mutable<CoreSearchStructuredPageRequestInput>;

const priceFacet = 'PRICE';
const availabilityFacet = 'AVAILABILITY';
const termsKind = 'terms';

export const facetSelection = (selections: SearchOptions['facetSelections'], key: FacetSelectionKey) => {
  const identity = facetSelectionKeyText(key);
  return (
    selections.find((selection) => facetSelectionKeyText(selection.key) === identity) ??
    (key.kind === 'VARIANT_AXIS' ? selections.find((entry) => entry.key.kind === 'VARIANT_AXES') : undefined)
  );
};

const facetEnabled = (selections: SearchOptions['facetSelections'], key: FacetSelectionKey): boolean =>
  facetSelection(selections, key)?.enabled === true;

export const selectionKey = (key: DiscoveryFacetKey): FacetSelectionKey => {
  if ('definitionRef' in key) {
    return { definitionRef: key.definitionRef, kind: key.kind === axisKind ? 'VARIANT_AXIS' : 'DESCRIPTIVE_ATTRIBUTE' };
  }
  return { kind: key.kind === brand ? 'BRAND' : 'CATEGORY' };
};

export const countFacetKey = (facet: string, tenantId: string): DiscoveryFacetKey | undefined => {
  if (facet === brand || facet === category) {
    return { kind: facet };
  }
  const [kind, tenant, resourceId] = facet.split('.');
  if ((kind !== axisKind && kind !== attributeKind) || tenant !== tenantId) {
    return undefined;
  }
  const definitionRef = {
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.attribute-definition',
    tenantId,
  };
  if (!Schema.is(FacetAttributeDefinitionRefSchema)(definitionRef)) {
    return undefined;
  }
  const key: DiscoveryFacetKey = { definitionRef, kind };
  return facetKeyOf(key) === facet ? key : undefined;
};

export const inTenant = (value: DiscoveryFacetValue, tenantId: string): boolean =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      brand: ({ brandRef }) => brandRef.tenantId === tenantId,
      category: ({ categoryRef }) => categoryRef.tenantId === tenantId,
      controlled: ({ valueRef }) => valueRef.tenantId === tenantId,
      measurement: ({ unitRef }) => unitRef.tenantId === tenantId,
      special: () => true,
      text: () => true,
    }),
  );

const sameValues = (resolved: readonly DiscoveryFacetValue[], requested: readonly FacetValue[]): boolean => {
  const keys = new Set<string>();
  const measuredBindings = new Map<string, string>();
  for (const value of resolved) {
    const key = facetValueKey(value);
    keys.add(key);
    if (value.kind === 'measurement') {
      const binding = facetUnitOf(value);
      if (measuredBindings.has(key) && measuredBindings.get(key) !== binding) {
        return false;
      }
      measuredBindings.set(key, binding);
    }
  }
  const expected = new Set(requested.map(facetValueKey));
  return keys.size === expected.size && [...keys].every((key) => expected.has(key));
};

const sameBound = (left: FacetDecimal | undefined, right: FacetDecimal | undefined) =>
  left === undefined || right === undefined ? left === right : compareFacetDecimals(left, right) === 0;

/** Built once: a schema made per request is compiled again for every request. */
const decodeDiscoveryFilters = Schema.decodeUnknownEffect(Schema.Array(DiscoveryFilterSchema), QUERY_PARSE_OPTIONS);

const resolveListingFilters = Effect.fn('CommerceSearch.resolveListingFilters')(function* resolveListingFilters(
  listing: ListingIntent,
  terms: DiscoveryListingTerms,
  { options, scope }: BuildCoreQueryInput['policy'],
) {
  const { tenantId } = scope;
  const resolved = yield* decodeDiscoveryFilters(terms.filters).pipe(Effect.mapError(invalidCoreQuery));
  const allowed = (key: DiscoveryFacetKey) => facetEnabled(options.facetSelections, selectionKey(key));
  if (
    resolved.some(
      ({ key, ...filter }) =>
        !allowed(key) ||
        ('definitionRef' in key && key.definitionRef.tenantId !== tenantId) ||
        (filter.kind === termsKind
          ? filter.values.some((value) => !inTenant(value, tenantId))
          : filter.unit.unitRef.tenantId !== tenantId),
    )
  ) {
    return yield* invalidCoreQuery();
  }
  const requested = listing.filters;
  const brands = (requested?.brands ?? []).map((brandRef) => ({ brandRef, kind: brand }) as const);
  const categories = (requested?.categories ?? []).map((categoryRef) => ({ categoryRef, kind: category }) as const);
  const builtIns = [
    { key: { kind: brand }, kind: termsKind, values: brands },
    { key: { kind: category }, kind: termsKind, values: categories },
  ] as const;
  if (
    builtIns.some(
      ({ key, values }) =>
        (values.length > 0 && !allowed(key)) ||
        values.some((value) => !inTenant(value, tenantId)) ||
        !sameValues(
          resolved.flatMap((filter) =>
            filter.kind === termsKind && filter.key.kind === key.kind ? filter.values : [],
          ),
          values,
        ),
    )
  ) {
    return yield* invalidCoreQuery();
  }
  const attributes = resolved.filter((filter) => 'definitionRef' in filter.key);
  const selections = requested?.attributes ?? [];
  const termSelections = selections.filter(({ values }) => values !== undefined);
  const termFilters = attributes.filter((filter) => filter.kind === termsKind);
  const rangeFilters = attributes.filter((filter) => filter.kind !== termsKind);
  const termsMatch = termSelections.every(({ definitionRef }) => {
    const filters = termFilters.filter(
      ({ key }) => 'definitionRef' in key && key.definitionRef.resourceId === definitionRef.resourceId,
    );
    const values = termSelections.flatMap((selection) =>
      selection.definitionRef.resourceId === definitionRef.resourceId ? (selection.values ?? []) : [],
    );
    return (
      new Set(filters.map(({ key }) => facetKeyOf(key))).size === 1 &&
      sameValues(
        filters.flatMap((filter) => filter.values),
        values,
      )
    );
  });
  const rangesMatch = selections
    .filter(({ range }) => range !== undefined)
    .every(({ definitionRef, range }) => {
      const index = rangeFilters.findIndex(
        (filter) =>
          'definitionRef' in filter.key &&
          filter.key.definitionRef.resourceId === definitionRef.resourceId &&
          range !== undefined &&
          range.unitRef.tenantId === tenantId &&
          filter.unit.unitRef.resourceId === range.unitRef.resourceId &&
          sameBound(filter.min, range.min) &&
          sameBound(filter.max, range.max),
      );
      return index !== -1 && rangeFilters.splice(index, 1).length === 1;
    });
  if (
    selections.some(({ definitionRef }) => definitionRef.tenantId !== tenantId) ||
    !termsMatch ||
    termFilters.some(
      ({ key }) =>
        !('definitionRef' in key) ||
        !termSelections.some(({ definitionRef }) => definitionRef.resourceId === key.definitionRef.resourceId),
    ) ||
    !rangesMatch ||
    rangeFilters.length > 0
  ) {
    return yield* invalidCoreQuery();
  }
  return yield* compileDiscoveryFilters([
    ...builtIns.filter(({ values }) => values.length > 0),
    ...resolved.filter(({ key }) => 'definitionRef' in key),
  ]).pipe(Effect.mapError(invalidCoreQuery));
});

const compileListingTerms = Effect.fn('CommerceSearch.compileListingTerms')(function* compileListingTerms(
  listing: ListingIntent,
  terms: DiscoveryListingTerms,
  { metrics, policy }: BuildCoreQueryInput,
) {
  const enabled = (key: FacetSelectionKey) => facetEnabled(policy.options.facetSelections, key);
  if (terms.metricFilters.some(({ metric }) => metric === metrics.availability)) {
    return yield* enabled({ kind: availabilityFacet })
      ? refuseCoreQuery('AvailabilityFilterUnsupported')
      : invalidCoreQuery();
  }
  // The public listing has no metric-range selection; owner evidence may not introduce one.
  if (terms.metricFilters.length > 0) {
    return yield* invalidCoreQuery();
  }
  // Only the no-selection path can bypass reconciliation. An owner may not invent predicates.
  const filters =
    listing.filters === undefined && Array.isArray(terms.filters) && terms.filters.length === 0
      ? []
      : yield* resolveListingFilters(listing, terms, policy);
  if (listing.facets !== 'include' || terms.counts === unavailableCounts || terms.counts.length === 0) {
    return { counts: [], filters };
  }
  const { members } = memberPolicy(policy.options);
  const counts = yield* Effect.forEach(
    terms.counts,
    (count): Effect.Effect<readonly EncodedCount[], ReturnType<typeof unavailableCoreQuery>> => {
      if (count.kind !== metricRange) {
        const key = countFacetKey(count.facet, policy.scope.tenantId);
        return Effect.succeed(key !== undefined && enabled(selectionKey(key)) ? [count] : []);
      }
      if (count.metric === metrics.availability) {
        return enabled({ kind: availabilityFacet })
          ? refuseCoreQuery('AvailabilityCountUnsupported')
          : Effect.succeed([]);
      }
      if (count.metric === metrics.price) {
        return Effect.succeed(enabled({ kind: priceFacet }) ? [{ ...count, members }] : []);
      }
      return refuseCoreQuery('MetricCountUnsupported');
    },
    { concurrency: 1 },
  );
  return { counts: counts.flat(), filters };
});

/** The merchandising of a relevance order: its adjustments and, by index, the rule each was compiled from. */
const rankedMerchandising = Effect.fnUntraced(function* rankedMerchandising(
  { group, merchandising, now, policy: { scope } }: BuildCoreQueryInput,
  query: string | undefined,
) {
  if (group === 'PRODUCTS' && merchandising !== undefined) {
    const rankInput: RankInput = {
      languageTag: scope.languageTag,
      now,
      rules: merchandising,
      selectorTerms,
      sort: RELEVANCE,
      tenantId: scope.tenantId,
    };
    if (query !== undefined) {
      rankInput.query = query;
    }
    const ranked = yield* rankAdjustments(rankInput).pipe(
      Effect.catchTag('MerchandisingRejected', () => refuseCoreQuery('MerchandisingUnavailable')),
    );
    if (ranked !== undefined) {
      return ranked;
    }
  }
  return { adjustments: [], ruleIds: [] };
});

const relevanceOrder = Effect.fn('CommerceSearch.relevanceOrder')(function* relevanceOrder(
  input: BuildCoreQueryInput,
  query: string | undefined,
) {
  const { options } = input.policy;
  const { adjustments } = yield* rankedMerchandising(input, query);
  return {
    adjustments,
    classWeights: options.classWeights,
    kind: 'relevance',
    priorities: lexicalTierOrder(options.tierOrder),
  } satisfies CoreSearchStructuredPageRequestInput['order'];
});

/**
 * Each adjustment of the order `buildCoreQuery` built `request` with from `input`, by index, with the merchandising
 * rule it was compiled from: the rule ids of the same compilation, from the same rules, instant, language and query.
 * An order without adjustments names none; a rule id missing for an index is refused, never skipped.
 */
export const coreQueryAdjustmentRules = Effect.fn('CommerceSearch.coreQueryAdjustmentRules')(
  function* coreQueryAdjustmentRules(input: BuildCoreQueryInput, request: CoreSearchStructuredPageRequest) {
    const { intent } = input;
    const { order } = request;
    if (order.kind !== 'relevance' || order.adjustments.length === 0) {
      return [];
    }
    const { ruleIds } = yield* rankedMerchandising(input, intent.purpose === 'text' ? intent.query : undefined);
    if (ruleIds.length !== order.adjustments.length) {
      return yield* unavailableCoreQuery();
    }
    const named: { readonly adjustment: (typeof order.adjustments)[number]; readonly ruleId: string }[] = [];
    for (const [index, adjustment] of order.adjustments.entries()) {
      const ruleId = ruleIds[index];
      if (ruleId === undefined) {
        return yield* unavailableCoreQuery();
      }
      named.push({ adjustment, ruleId });
    }
    return named;
  },
);

const textEvidence = Effect.fn('CommerceSearch.coreTextEvidence')(function* textEvidence(input: BuildCoreQueryInput) {
  const { group, intent, lexicalPlan, policy } = input;
  const query = intent.purpose === 'text' ? intent.query : undefined;
  const lexical =
    lexicalPlan.kind === 'lexical' ? { query: lexicalPlan.query, request: lexicalPlan.request } : undefined;
  // Whole-input exact code eligibility is decided apart from lexical representability.
  const [probe, ...otherProbes] = group === 'PRODUCTS' && query !== undefined ? detectCodes(query) : [];
  const { compatibility } = memberPolicy(policy.options);
  // A code is also found by its prefix as it is typed, under the same setting as a word prefix.
  const codes =
    probe === undefined
      ? undefined
      : { compatibility, prefix: policy.options.wordPrefixEnabled, probes: [probe, ...otherProbes] as const };
  const consistent = Match.value(lexicalPlan).pipe(
    Match.discriminatorsExhaustive('kind')({
      lexical: (planned) => planned.query === query?.trim(),
      'no-terms': () => query === undefined || tokenizeLexicalText(query.trim()).length === 0,
      // A token Core cannot prepare leaves only the exact code probe of the whole input, never a cut token.
      unrepresentable: () =>
        query !== undefined && !lexicalTokensFitCore(tokenizeLexicalText(query.trim())) && codes !== undefined,
    }),
  );
  if (!consistent) {
    return yield* invalidCoreQuery();
  }
  const hasTextEvidence = lexical !== undefined || codes !== undefined;
  if (intent.purpose === 'text' && !hasTextEvidence) {
    return yield* invalidCoreQuery();
  }
  return { codes, hasTextEvidence, lexical, query };
});

const queryOrder = Effect.fn('CommerceSearch.queryOrder')(function* queryOrder(
  input: BuildCoreQueryInput,
  listing: ListingIntent | undefined,
  hasTextEvidence: boolean,
  query: string | undefined,
) {
  const {
    group,
    intent,
    metrics,
    policy: { options },
  } = input;
  const browseWithoutRanking = listing?.purpose === 'browse' && !hasTextEvidence;
  if (listing !== undefined && isStorefrontPriceSort(listing.sort)) {
    const { sort } = listing;
    if (input.retailPriced !== true || !options.allowedSorts.some((allowed) => allowed === sort)) {
      return yield* invalidCoreQuery();
    }
    // The complete answer is ordered by the customer's prices once Pricing released them; Core only finds it.
    return hasTextEvidence
      ? yield* relevanceOrder(input, query)
      : ({ direction: 'asc', kind: 'name' } satisfies CoreSearchStructuredPageRequestInput['order']);
  }
  const sortInput: SortInput = { browseWithoutRanking, hasTextEvidence, metrics, options };
  if (listing?.sort !== undefined) {
    sortInput.explicitSort = listing.sort;
  }
  const resolvedOrder =
    group === 'PRODUCTS' && intent.kind !== 'suggestions' ? yield* resolveDiscoveryOrder(sortInput) : undefined;
  if (
    browseWithoutRanking &&
    resolvedOrder?.sort === RELEVANCE &&
    (yield* relevanceOrder(input, query)).adjustments.length > 0
  ) {
    return yield* refuseCoreQuery('RelevanceBrowseAdjusted');
  }
  return resolvedOrder !== undefined && 'order' in resolvedOrder
    ? resolvedOrder.order
    : yield* relevanceOrder(input, query);
});

/** Compile a single request to Core. Membership, prospective counts and ordering all share its relation. */
export const buildCoreQuery = Effect.fn('CommerceSearch.buildCoreQuery')(function* buildCoreQuery(
  input: BuildCoreQueryInput,
) {
  const { after, group, intent, listingTerms, policy, unit } = input;
  const { scope } = policy;
  if (
    intent.purpose === 'empty_query' ||
    scope.tenantId !== unit.tenantId ||
    scope.languageTag !== intent.languageTag
  ) {
    return yield* invalidCoreQuery();
  }
  const listing = intent.kind === 'listing' ? intent : undefined;
  if (listing === undefined ? listingTerms !== undefined : group !== 'PRODUCTS' || listingTerms === undefined) {
    return yield* invalidCoreQuery();
  }
  // A price range narrows only a priced Retail answer, and only where the Price facet is offered.
  if (
    listing?.filters?.price !== undefined &&
    (input.retailPriced !== true || !facetEnabled(policy.options.facetSelections, { kind: priceFacet }))
  ) {
    return yield* invalidCoreQuery();
  }

  const { codes, hasTextEvidence, lexical, query } = yield* textEvidence(input);
  const order = yield* queryOrder(input, listing, hasTextEvidence, query);
  const { counts, filters } =
    listing === undefined || listingTerms === undefined
      ? { counts: [], filters: [] }
      : yield* compileListingTerms(listing, listingTerms, input);
  const pageSize = 'pageSize' in intent ? (intent.pageSize ?? input.pageSize) : input.pageSize;
  const request: PageInput = {
    binding: discoveryRequestBinding(input.binding),
    counts,
    filters,
    include: input.include,
    order,
    pageSize,
    profileFingerprint: input.profileFingerprint,
    unit,
  };
  if (after !== undefined) {
    request.after = after;
  }
  if (codes !== undefined) {
    request.codes = codes;
  }
  if (lexical !== undefined) {
    request.lexical = lexical;
  }
  return yield* Schema.decodeUnknownEffect(
    CoreSearchStructuredPageRequestSchema,
    QUERY_PARSE_OPTIONS,
  )(request).pipe(Effect.mapError(invalidCoreQuery));
});
