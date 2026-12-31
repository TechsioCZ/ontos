/**
 * The three public discovery questions of Commerce Search behind the edge (`search.list`, `search.full`,
 * `search.suggestions`; ADR-0037, decision 8, proposed). A fourth question, `search.preview`, relays
 * a staff member's single-use Guest preview receipt (#1772 I9) with the exact request it was issued for.
 * On the B2C Channel every discovery question can select a Retail profile
 * of the signed-in customer, and only a Product listing can ask for its prices; on the B2B Channel every question
 * selects one company. The boundary verifies that customer's session, then Customer Context proves the selection under
 * the customer credential.
 * Search always receives the storefront workload, never a customer credential. The question
 * travels only as the JSON body of that call: never in a URL, a header, the correlation id, a span or a log.
 *
 * The public question is mapped member by member to Search's request, and Search's answer is projected field by field
 * to the edge's own schemas: nothing of the owner's contract is passed through.
 */
import { issueStorefrontDiscoveryProofOperation } from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof';
import type { StorefrontPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import type { IssueStorefrontDiscoveryProofRequest } from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof';
import { executeIssueStorefrontDiscoveryProofWithAuthorization } from '@app/commerce-customer-context-contracts/issue-storefront-discovery-proof/client';
import { GuestPreviewRequestSchema } from '@app/commerce-search-contracts/guest-preview';
import type { GuestPreviewResponseSchema } from '@app/commerce-search-contracts/guest-preview';
import { executeGuestPreviewWithAuthorization } from '@app/commerce-search-contracts/guest-preview/client';
import type {
  StorefrontChannelRequestContext,
  StorefrontCustomerChannelContext,
  StorefrontOwnerDelegation,
} from '@app/commerce-storefront-api-contracts/channel-request';
import {
  StorefrontProductSearchRequestSchema,
  StorefrontProductSearchResponseSchema,
  StorefrontSearchPreviewResponseSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '@app/commerce-storefront-api-contracts/search';
import type {
  StorefrontProductSearchRequest,
  StorefrontProductSearchResponse,
  StorefrontProductSearchResults,
  StorefrontSearchAttributeFilter,
  StorefrontSearchCompany,
  StorefrontSearchAttributeValue,
  StorefrontSearchCategory,
  StorefrontSearchContent,
  StorefrontSearchExactTarget,
  StorefrontSearchFacet,
  StorefrontSearchFacetKey,
  StorefrontSearchFacetValue,
  StorefrontSearchFacets,
  StorefrontSearchLink,
  StorefrontSearchMatch,
  StorefrontSearchPreviewExplained,
  StorefrontSearchPreviewRequest,
  StorefrontSearchPreviewResponse,
  StorefrontSearchProduct,
  StorefrontSearchRequest,
  StorefrontSearchResponse,
  StorefrontSearchRetail,
  StorefrontSearchSort,
  StorefrontSearchStockFilter,
  StorefrontSearchSuggestionsRequest,
  StorefrontSearchSuggestionsResponse,
} from '@app/commerce-storefront-api-contracts/search';
import type { DiscoveryProductHit } from '@app/commerce-search-contracts/domain/discovery-result';
import type { FacetGroup, FacetKey, FacetValue } from '@app/commerce-search-contracts/domain/facets';
import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import type { MatchReason } from '@app/commerce-search-contracts/domain/match-reasons';
import {
  STOREFRONT_SEARCH_PARSE_OPTIONS,
  StorefrontListingRequestSchema,
  asksForPrice,
  isStorefrontPriceSort,
} from '@app/commerce-search-contracts/domain/storefront-search';
import type { StorefrontSearchLink as StorefrontSearchLinkOfSearch } from '@app/commerce-search-contracts/domain/storefront-link';
import type {
  StorefrontFullSearchRequest,
  StorefrontFullSearchResponse,
  StorefrontListingFacets,
  StorefrontListingRequest,
  StorefrontListingResponse,
  StorefrontMetricFacet,
  StorefrontMetricScope,
  StorefrontSortKey,
  StorefrontStockRoster,
  StorefrontSuggestionsRequest,
  StorefrontSuggestionsResponse,
} from '@app/commerce-search-contracts/domain/storefront-search';
import type { ExactTarget } from '@app/commerce-search-contracts/domain/target-hint';
import { StorefrontProductSearchRequestSchema as SearchListingRequestSchema } from '@app/commerce-search-contracts/storefront-product-search';
import type { RetailListingPricing } from '@app/commerce-search-contracts/storefront-product-search';
import { executeStorefrontProductSearchWithAuthorization } from '@app/commerce-search-contracts/storefront-product-search/client';
import { StorefrontSearchRequestSchema as SearchFullRequestSchema } from '@app/commerce-search-contracts/storefront-search';
import { StorefrontSearchSuggestionsRequestSchema as SearchSuggestionsRequestSchema } from '@app/commerce-search-contracts/storefront-search-suggestions';
import { executeStorefrontSearchSuggestionsWithAuthorization } from '@app/commerce-search-contracts/storefront-search-suggestions/client';
import { executeStorefrontSearchWithAuthorization } from '@app/commerce-search-contracts/storefront-search/client';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { RequestDeadline } from '@app/core-runtime/execution/request-deadline';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Clock, DateTime, Effect, Match, MutableRef, Option, Record, Schema } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import {
  callCustomerOwner,
  callStorefrontOwner,
  notePartialReason,
  publicRead,
  refuseOwnerFailure,
  storefrontChannelBoundaryLive,
  timeGuestSearch,
} from './channel-gateway.ts';
import { AdmittedRouteDeadline, channelRouteOwnerAttempts, listingQuestionOwnerAttempts } from './channel-routes.ts';
import { discoveryTransport, listingRoute, RetailReadWindow } from './discovery-transport.ts';
import type { SearchRouteKey } from './discovery-transport.ts';
import { mapSearchReadFailure, searchStateRefusals, searchUnavailable } from './search-outcome-mapping.ts';
import { readListingStock, stockAnsweredBy } from './listing-stock.ts';
import type { NamedRoster } from './listing-stock.ts';
import { passingListing, stockedRetailListing } from './listing-live-filters.ts';
import { inStockCount, liveFacets } from './listing-metric-facets.ts';
import type { LiveCounting, LiveFacets } from './listing-metric-facets.ts';
import type { StockedRetailListing } from './listing-live-filters.ts';
import { stockedFullSearch, stockedListing, stockQuestionTooLarge, withInStockCount } from './listing-stock-answer.ts';
import type { ListingStockInput, StockRefusal } from './listing-stock-answer.ts';
import { beginOwnerWork } from './overlapped-owner-work.ts';
import { purchaseContextFor } from './purchasing-context.ts';
import { attachRetailPrices, orderRetailPrices, rangedProducts, retailPriceDomains } from './retail-display-prices.ts';
import { sameRetailListing } from './retail-listing-identity.ts';
import {
  customerPriceContext,
  PRICING_ANSWER_RESERVE_MILLIS,
  readRetailPricingAlternatives,
  retailHop,
} from './retail-pricing-alternatives.ts';
import { finishByOf, ownerCall } from './visible-product.ts';

export const searchChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.search',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** The member when its value is stated, otherwise none: an optional member is never `undefined`. */
const stated = <const Key extends string, Value>(key: Key, value: Value | undefined): Partial<Record<Key, Value>> =>
  value === undefined ? {} : Record.singleton(key, value);

/** The Catalog reference of a public identifier, in the Tenant of the storefront token. */
const catalogRef = <const ResourceType extends string>(
  resourceType: ResourceType,
  resourceId: string,
  tenantId: string,
) => ({ moduleId: 'commerce.catalog', resourceId, resourceType, tenantId }) as const;

const ownerSorts = {
  PRICE_ASC: 'PRICE_ASC',
  PRICE_DESC: 'PRICE_DESC',
  RELEVANCE: 'RELEVANCE',
  TITLE_ASC: 'TITLE_ASC',
  TITLE_DESC: 'TITLE_DESC',
} as const satisfies Record<StorefrontSearchSort, StorefrontSortKey>;

const publicSorts = {
  PRICE_ASC: 'PRICE_ASC',
  PRICE_DESC: 'PRICE_DESC',
  RELEVANCE: 'RELEVANCE',
  TITLE_ASC: 'TITLE_ASC',
  TITLE_DESC: 'TITLE_DESC',
} as const satisfies Record<StorefrontSortKey, StorefrontSearchSort>;

const ownerAttributeValue =
  (tenantId: string) =>
  (value: StorefrontSearchAttributeValue): FacetValue =>
    Match.value(value).pipe(
      Match.discriminatorsExhaustive('kind')({
        controlled: ({ kind, valueId }) => ({
          kind,
          valueRef: catalogRef('commerce.catalog.controlled-attribute-value', valueId, tenantId),
        }),
        measurement: ({ amount, kind, unitId }) => ({
          amount,
          kind,
          unitRef: catalogRef('commerce.catalog.unit', unitId, tenantId),
        }),
        special: ({ kind, state }) => ({ kind, state }),
        text: ({ kind, text }) => ({ kind, text }),
      }),
    );

const ownerAttributeFilter = (tenantId: string) => (filter: StorefrontSearchAttributeFilter) => ({
  definitionRef: catalogRef('commerce.catalog.attribute-definition', filter.attributeId, tenantId),
  ...stated(
    'range',
    filter.range === undefined
      ? undefined
      : {
          ...stated('max', filter.range.max),
          ...stated('min', filter.range.min),
          unitRef: catalogRef('commerce.catalog.unit', filter.range.unitId, tenantId),
        },
  ),
  ...stated('values', filter.values?.map(ownerAttributeValue(tenantId))),
});

/** Whether Search answers the facet groups of a Product search. */
const facetsRequest = (facets: boolean) => (facets ? ('include' as const) : ('omit' as const));

/**
 * Whether the edge narrows the answer by a filter Search cannot evaluate: the customer's price range or a stock filter.
 * Its facet counts are then those of each value's hypothetical answer under the same filters (`metricFacets`).
 */
const narrowsLive = (filters: StorefrontProductSearchRequest['filters']) =>
  filters?.price !== undefined || filters?.stock !== undefined;

/** The Product search as Search asks it: `locale` is its language tag, `limit` its page size. */
export const productSearchQuestion = (
  { cursor, facets, filters, limit, locale, query, sort, stock }: StorefrontProductSearchRequest,
  tenantId: string,
): StorefrontListingRequest => ({
  ...stated('cursor', cursor),
  ...stated('facets', facets === undefined ? undefined : facetsRequest(facets)),
  ...stated(
    'filters',
    filters === undefined
      ? undefined
      : {
          ...stated('attributes', filters.attributes?.map(ownerAttributeFilter(tenantId))),
          ...stated(
            'brands',
            filters.brandIds?.map((brandId) => catalogRef('commerce.catalog.brand', brandId, tenantId)),
          ),
          ...stated(
            'categories',
            filters.categoryIds?.map((categoryId) =>
              catalogRef('commerce.catalog.product-category', categoryId, tenantId),
            ),
          ),
          ...stated(
            'price',
            filters.price === undefined
              ? undefined
              : {
                  ...stated('max', filters.price.max),
                  ...stated('min', filters.price.min),
                },
          ),
        },
  ),
  languageTag: locale,
  ...stated('metricFacets', facets === true && narrowsLive(filters) ? ('evaluate' as const) : undefined),
  ...stated('pageSize', limit),
  ...stated('query', query),
  ...stated('sort', sort === undefined ? undefined : ownerSorts[sort]),
  ...stated('stock', stock === undefined ? undefined : ('current' as const)),
});

/** The Full Search as Search asks it. */
export const searchQuestion = ({
  cursor,
  limit,
  locale,
  query,
  stock,
}: StorefrontSearchRequest): StorefrontFullSearchRequest => ({
  ...stated('cursor', cursor),
  languageTag: locale,
  ...stated('pageSize', limit),
  query,
  ...stated('stock', stock === undefined ? undefined : ('current' as const)),
});

/** The suggestions question as Search asks it. */
export const suggestionsQuestion = ({
  locale,
  query,
}: StorefrontSearchSuggestionsRequest): StorefrontSuggestionsRequest => ({
  languageTag: locale,
  query,
});

const textMechanisms = {
  direct: 'DIRECT',
  exact_title: 'EXACT_TITLE',
  morphology: 'MORPHOLOGY',
  prefix: 'PREFIX',
  synonym: 'SYNONYM',
  typo: 'TYPO',
} as const;

const codeKinds = { gtin: 'GTIN', sku: 'SKU' } as const;
const filterKinds = { attribute: 'ATTRIBUTE', brand: 'BRAND', category: 'CATEGORY' } as const;

/** Reasons explain the match, but only the separately released exactTarget can request a preselection. */
type ProjectedMatch = readonly [key: string, match: StorefrontSearchMatch];

/** The public match and its deduplication key, in one dispatch of the owner's reason. */
const projectMatch: (reason: MatchReason) => ProjectedMatch = Match.type<MatchReason>().pipe(
  Match.discriminatorsExhaustive('kind')({
    applied_filter: ({ filter }): ProjectedMatch => {
      const projected = filterKinds[filter];
      return [`filter:${projected}`, { filter: projected, kind: 'filter' }];
    },
    current_code: ({ codeKind }): ProjectedMatch => {
      const code = codeKinds[codeKind];
      return [`code:${code}:false`, { code, historical: false, kind: 'code' }];
    },
    historical_code: ({ codeKind }): ProjectedMatch => {
      const code = codeKinds[codeKind];
      return [`code:${code}:true`, { code, historical: true, kind: 'code' }];
    },
    text: ({ field, mechanism }): ProjectedMatch => {
      const projected = textMechanisms[mechanism];
      return [`text:${field}:${projected}`, { field, kind: 'text', mechanism: projected }];
    },
  }),
);

/** Reasons that differ only in the Variant they name are one public match. */
const projectMatches = (reasons: readonly MatchReason[]): readonly StorefrontSearchMatch[] => {
  if (reasons.length <= 1) {
    return reasons.map((reason) => projectMatch(reason)[1]);
  }
  return [...new Map(reasons.map(projectMatch)).values()];
};

const projectExactTarget: (target: ExactTarget) => StorefrontSearchExactTarget = Match.type<ExactTarget>().pipe(
  Match.discriminatorsExhaustive('kind')({
    package_option: ({ packageDefinitionRef, variantRef }) => ({
      kind: 'package' as const,
      packageId: packageDefinitionRef.resourceId,
      variantId: variantRef.resourceId,
    }),
    variant: ({ kind, variantRef }) => ({ kind, variantId: variantRef.resourceId }),
  }),
);

const projectLink = (link: StorefrontSearchLinkOfSearch | undefined): StorefrontSearchLink =>
  link?.state === 'available'
    ? {
        state: 'available',
        url: link.url,
        ...stated('navigationHint', link.navigationHint),
      }
    : { reason: link?.reason ?? 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' };

const projectProduct = ({
  exactTarget,
  identity,
  link,
  matchReasons,
  title,
}: DiscoveryProductHit): StorefrontSearchProduct => ({
  ...stated('exactTarget', exactTarget === undefined ? undefined : projectExactTarget(exactTarget)),
  link: projectLink(link),
  matches: projectMatches(matchReasons),
  name: title,
  productId: identity.productRef.resourceId,
});

const projectCategory = ({ identity, link, title }: CommerceSearchCategoryHit): StorefrontSearchCategory => ({
  categoryId: identity.categoryRef.resourceId,
  link: projectLink(link),
  name: title,
});

const projectContent = ({ identity, link, title }: CommerceSearchContentHit): StorefrontSearchContent => ({
  contentId: identity.contentRef.resourceId,
  language: identity.language,
  link: projectLink(link),
  name: title,
  useKey: identity.pageUse,
});

type ProductPage = Extract<StorefrontListingResponse, { readonly state: 'results' }>['products'];
type SearchProjectionContext = Pick<StorefrontChannelRequestContext, 'refuse' | 'tenantId'>;

/** Search binds each target to its Product's Tenant. Bind that Tenant to the token before dropping the references. */
const projectProducts = (
  hits: readonly DiscoveryProductHit[],
  channel: SearchProjectionContext,
): Effect.Effect<readonly StorefrontSearchProduct[], Effect.Error<ReturnType<typeof channel.refuse>>> => {
  const items: StorefrontSearchProduct[] = [];
  for (const hit of hits) {
    if (hit.identity.productRef.tenantId !== channel.tenantId) {
      return refuseOwnerFailure(channel, searchUnavailable);
    }
    items.push(projectProduct(hit));
  }
  return Effect.succeed(items);
};

const projectProductPage = ({ hits, next, total }: ProductPage, channel: SearchProjectionContext) =>
  projectProducts(hits, channel).pipe(
    Effect.map((items) => ({
      items,
      ...stated('nextCursor', next),
      ...stated('total', total?.value),
    })),
  );

const projectFacetKey: (key: FacetKey) => StorefrontSearchFacetKey = Match.type<FacetKey>().pipe(
  Match.discriminatorsExhaustive('kind')({
    attribute: ({ definitionRef, kind }) => ({ attributeId: definitionRef.resourceId, kind }),
    brand: ({ kind }) => ({ kind }),
    category: ({ kind }) => ({ kind }),
  }),
);

const projectFacetValue: (value: FacetValue) => StorefrontSearchFacetValue = Match.type<FacetValue>().pipe(
  Match.discriminatorsExhaustive('kind')({
    brand: ({ brandRef, kind }) => ({ brandId: brandRef.resourceId, kind }),
    category: ({ categoryRef, kind }) => ({ categoryId: categoryRef.resourceId, kind }),
    controlled: ({ kind, valueRef }) => ({ kind, valueId: valueRef.resourceId }),
    measurement: ({ amount, kind, unitRef }) => ({ amount, kind, unitId: unitRef.resourceId }),
    special: ({ kind, state }) => ({ kind, state }),
    text: ({ kind, text }) => ({ kind, text }),
  }),
);

const projectFacet: (group: FacetGroup) => StorefrontSearchFacet = Match.type<FacetGroup>().pipe(
  Match.discriminatorsExhaustive('kind')({
    range: ({ key, kind, max, min, unitRef }) => ({
      key: projectFacetKey(key),
      kind,
      max,
      min,
      unitId: unitRef.resourceId,
    }),
    values: ({ key, kind, values }) => ({
      key: projectFacetKey(key),
      kind,
      values: values.map(({ count, value }) => ({ count, value: projectFacetValue(value) })),
    }),
  }),
);

const projectFacets: (facets: StorefrontListingFacets) => StorefrontSearchFacets =
  Match.type<StorefrontListingFacets>().pipe(
    Match.discriminatorsExhaustive('state')({
      ready: ({ groups, state }) => ({ items: groups.map(projectFacet), state }),
      unavailable: ({ state }) => ({ state }),
    }),
  );

const emptyQuery = { state: 'empty_query' } as const;
const disabled = { state: 'disabled' } as const;

/** Whether a question asks for metric facts, prices or stock, whose policy the answer then states. */
const asksMetric = ({ retail, stock }: Pick<StorefrontProductSearchRequest, 'retail' | 'stock'>) =>
  retail?.pricing !== undefined || stock !== undefined;

/**
 * Search's Product search answer, field by field; a stale continuation is the declared restart refusal. The policy of
 * the prices and stock is stated only where the question asked for them.
 */
export const projectProductSearchAnswer = (
  answer: StorefrontListingResponse,
  channel: SearchProjectionContext,
  question: Pick<StorefrontProductSearchRequest, 'retail' | 'stock'>,
): Effect.Effect<StorefrontProductSearchResponse, Effect.Error<ReturnType<typeof channel.refuse>>> =>
  Match.value(answer).pipe(
    Match.discriminatorsExhaustive('state')({
      empty_query: () => Effect.succeed(emptyQuery),
      restart_required: ({ state }) => channel.refuse(searchStateRefusals[state]),
      results: ({ appliedSort, facets, metricScope, products, sorts, state }) =>
        projectProductPage(products, channel).pipe(
          Effect.map((page) => ({
            ...page,
            ...stated('facets', facets === undefined ? undefined : projectFacets(facets)),
            ...stated('metricScope', asksMetric(question) ? metricScope : undefined),
            sort: publicSorts[appliedSort],
            sorts: sorts.map((sort) => publicSorts[sort]),
            state,
          })),
        ),
    }),
  );

const projectGroup =
  <Hit, Item>(project: (hit: Hit) => Item) =>
  (group: { readonly hits: readonly Hit[]; readonly state: 'ready' } | { readonly state: 'disabled' }) =>
    Match.value(group).pipe(
      Match.discriminatorsExhaustive('state')({
        disabled: () => disabled,
        ready: ({ hits, state }) => ({ items: hits.map(project), state }),
      }),
    );

/** Search's Full Search answer, field by field; a group turned off stays a typed `disabled` state. */
export const projectSearchAnswer = (
  answer: StorefrontFullSearchResponse,
  channel: SearchProjectionContext,
): Effect.Effect<StorefrontSearchResponse, Effect.Error<ReturnType<typeof channel.refuse>>> =>
  Match.value(answer).pipe(
    Match.discriminatorsExhaustive('state')({
      empty_query: () => Effect.succeed(emptyQuery),
      restart_required: ({ state }) => channel.refuse(searchStateRefusals[state]),
      results: ({ categories, content, groupOrder, products, state }) =>
        projectProductPage(products, channel).pipe(
          Effect.map((page) => ({
            categories: projectGroup(projectCategory)(categories),
            content: projectGroup(projectContent)(content),
            groupOrder,
            products: page,
            state,
          })),
        ),
    }),
  );

type SuggestionGroup = Extract<StorefrontSuggestionsResponse, { state: 'suggestions' }>['groups'][number];

type ProjectedGroup = Extract<StorefrontSearchSuggestionsResponse, { state: 'suggestions' }>['groups'][number];

const projectSuggestionGroup = (
  group: SuggestionGroup,
  channel: SearchProjectionContext,
): Effect.Effect<ProjectedGroup, Effect.Error<ReturnType<typeof channel.refuse>>> =>
  Match.value(group).pipe(
    Match.discriminatorsExhaustive('group')({
      CATEGORIES: ({ group: name, hits }) => Effect.succeed({ group: name, items: hits.map(projectCategory) }),
      CONTENT: ({ group: name, hits }) => Effect.succeed({ group: name, items: hits.map(projectContent) }),
      PRODUCTS: ({ group: name, hits }) =>
        projectProducts(hits, channel).pipe(Effect.map((items) => ({ group: name, items }))),
    }),
  );

/** Search's suggestions, field by field, each group once. */
export const projectSuggestionsAnswer = (
  answer: StorefrontSuggestionsResponse,
  channel: SearchProjectionContext,
): Effect.Effect<StorefrontSearchSuggestionsResponse, Effect.Error<ReturnType<typeof channel.refuse>>> =>
  Match.value(answer).pipe(
    Match.discriminatorsExhaustive('state')({
      disabled: () => Effect.succeed(disabled),
      empty_query: () => Effect.succeed(emptyQuery),
      suggestions: ({ groups, state }) =>
        Effect.forEach(groups, (group) => projectSuggestionGroup(group, channel), { concurrency: 1 }).pipe(
          Effect.map((projected) => ({ groups: projected, state })),
        ),
    }),
  );

type GuestPreviewAnswer = typeof GuestPreviewResponseSchema.Type;
type PreviewSide = Extract<GuestPreviewAnswer, { readonly kind: 'comparison' }>['live'];
type PreviewExplained = Extract<GuestPreviewAnswer, { readonly kind: 'explanation' }>['live'];

/** One side of a comparison, field by field: the group order, the public Product ids and the count. */
const projectPreviewSide = ({ groupOrder, productRefs, total }: PreviewSide) => ({
  groupOrder: [...groupOrder],
  productIds: productRefs.map(({ resourceId }) => resourceId),
  total,
});

/** One side's explanation of one Product, its matches as the public match states them. */
const projectExplained = (side: PreviewExplained): StorefrontSearchPreviewExplained => {
  if (side.kind === 'not_in_answer') {
    return { kind: 'not_in_answer' };
  }
  const { matches, merchandising, pinned, position } = side;
  return {
    kind: 'in_answer',
    matches: matches.map(({ queryTerms, reason }) => ({ match: projectMatch(reason)[1], queryTerms: [...queryTerms] })),
    ...stated(
      'merchandising',
      merchandising === undefined
        ? undefined
        : { boosts: [...merchandising.boosts], buries: [...merchandising.buries], clamped: merchandising.clamped },
    ),
    pinned,
    position,
  };
};

const projectPreviewAnswer = (answer: GuestPreviewAnswer): StorefrontSearchPreviewResponse =>
  Match.value(answer).pipe(
    Match.discriminatorsExhaustive('kind')({
      comparison: ({ live, proposed }) => ({
        live: projectPreviewSide(live),
        proposed: projectPreviewSide(proposed),
        state: 'comparison' as const,
      }),
      empty_query: () => emptyQuery,
      explanation: ({ live, proposed }) => ({
        live: projectExplained(live),
        proposed: projectExplained(proposed),
        state: 'explanation' as const,
      }),
    }),
  );

/** Commerce Search decides for the storefront and selling company of the token. */
const searchCredential = (channel: StorefrontChannelRequestContext) =>
  timeGuestSearch('searchDelegationMillis', channel.delegate('commerce-search'));

/**
 * Check each mapped question against its owner's published codec before taking that owner's credential.
 */
const ownerQuestion = <Question>(
  schema: Schema.Codec<Question, unknown>,
  question: Question,
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
) =>
  Schema.decodeUnknownEffect(schema)(question, STOREFRONT_SEARCH_PARSE_OPTIONS).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'REQUEST_INVALID' })),
  );

/**
 * One Search read through its published client. The client keeps no response header, so the read observes the
 * `Retry-After` of Search's HTTP answer on the request's own transport: an actual limit and a declared outage state the
 * delay Search gave, and nothing else states one.
 */
const callSearch = Effect.fnUntraced(function* callSearch<Value, Failure, Requirements>(
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  routeKey: SearchRouteKey,
  call: Effect.Effect<Value, Failure, Requirements>,
  window?: RetailReadWindow,
  audience: 'storefront' | 'buyer' = 'storefront',
) {
  const retryAfter = MutableRef.make<string | null>(null);
  const read = call.pipe(
    Effect.provideContext(yield* discoveryTransport(routeKey, retryAfter, window)),
    Effect.matchEffect({
      onFailure: (failure) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((nowMillis) =>
            Effect.fail(
              window !== undefined && !window.accepts(nowMillis)
                ? { code: 'CUSTOMER_DATA_UNAVAILABLE' as const }
                : mapSearchReadFailure(failure, { nowMillis, retryAfter: MutableRef.get(retryAfter) }, audience),
            ),
          ),
        ),
      onSuccess: Effect.succeed,
    }),
  );
  return yield* timeGuestSearch(
    'searchOwnerMillis',
    callStorefrontOwner(channel, read, (cause) => cause),
  );
});

/**
 * Search's answer as the public answer states it. An answer Search's contract admits but the public one cannot state,
 * such as more hits than a public page holds, is an unusable answer of Search: never truncated, and never the
 * storefront's invalid request.
 */
const answerable =
  <Answer>(schema: Schema.Schema<Answer>, channel: Pick<StorefrontChannelRequestContext, 'refuse'>) =>
  (answer: Answer) =>
    Schema.is(schema)(answer) ? Effect.succeed(answer) : refuseOwnerFailure(channel, searchUnavailable);

const fullSearchRoute = 'search.full';
const suggestionsRoute = 'search.suggestions';
const previewRoute = 'search.preview';

/** The owner a customer's discovery proof is asked from. */
const CUSTOMER_CONTEXT_AUDIENCE = 'commerce-customer-context';

const canonicalLocale = Option.liftThrowable((locale: string) => Intl.getCanonicalLocales(locale)[0]);

/** The customer selects a profile, not a subject or a visibility. Only the owner's opaque proof reaches Search. */
const retailQuestion = Effect.fnUntraced(function* retailQuestion(
  locale: string,
  { marketId, retailProfileId }: StorefrontSearchRetail,
  channel: StorefrontChannelRequestContext,
) {
  if (channel.channel !== 'B2C') {
    return yield* channel.refuse({ code: 'STOREFRONT_CHANNEL_FORBIDDEN' });
  }
  if (channel.customer === undefined) {
    return yield* channel.refuse({ code: 'CUSTOMER_SESSION_REQUIRED' });
  }
  const languageTag = Option.getOrUndefined(canonicalLocale(locale));
  if (languageTag === undefined) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  const request = yield* ownerQuestion(
    issueStorefrontDiscoveryProofOperation.request,
    {
      channel: channel.channel,
      languageTag,
      marketId,
      retailProfileId,
      storefrontAppId: channel.storefrontAppId,
      tenantId: channel.tenantId,
    },
    channel,
  );
  return { customer: channel.customer, languageTag, request };
});

const issueDiscoveryProof = Effect.fnUntraced(function* issueDiscoveryProof(
  channel: StorefrontChannelRequestContext,
  request: IssueStorefrontDiscoveryProofRequest,
  delegation: StorefrontOwnerDelegation,
  window?: RetailReadWindow,
  previousProof?: string,
  routeKey: SearchRouteKey = listingRoute,
) {
  const [credential, options] = ownerCall(delegation);
  const capability = issueStorefrontDiscoveryProofOperation.provider.entrypointKey;
  const proof = yield* callCustomerOwner(
    channel,
    executeIssueStorefrontDiscoveryProofWithAuthorization(request, credential, channel.correlationId, options).pipe(
      Effect.provideContext(yield* discoveryTransport(routeKey, undefined, window)),
    ),
    capability,
  );
  if (proof.outcome === 'DENIED') {
    return yield* refuseOwnerFailure(channel, { code: 'PROFILE_ACCESS_DENIED' }, capability);
  }
  const now = yield* Clock.currentTimeMillis;
  // The proof ends on its owner's clock, so only Customer Context, which Search asks with it, judges its age.
  if (
    proof.outcome !== 'ISSUED' ||
    proof.discoveryProof === previousProof ||
    (window !== undefined && !window.accepts(now))
  ) {
    return yield* refuseOwnerFailure(channel, { code: 'CUSTOMER_DATA_UNAVAILABLE' }, capability);
  }
  return proof;
});

/**
 * The Retail profile a signed-in B2C customer searches with, on any question. Customer Context proves, under the
 * customer's own session, that the profile is the customer's on this storefront, Channel and Market, and only its
 * opaque proof reaches Search, which admits it again. A profile the session does not hold is refused there.
 */
const retailSelection = Effect.fnUntraced(function* retailSelection(
  routeKey: SearchRouteKey,
  locale: string,
  retail: StorefrontSearchRetail,
  channel: StorefrontChannelRequestContext,
) {
  const { customer, languageTag, request } = yield* retailQuestion(locale, retail, channel);
  const proof = yield* issueDiscoveryProof(
    channel,
    request,
    yield* customer.delegate(CUSTOMER_CONTEXT_AUDIENCE),
    undefined,
    undefined,
    routeKey,
  );
  return { languageTag, retail: { discoveryProof: proof.discoveryProof, marketId: request.marketId } };
});

/**
 * The company a business buyer searches for. The storefront names it, but only as a selection: Customer Context proves,
 * under the buyer's own session, that this representative acts for exactly that company on this storefront, Channel
 * and Market, and only its opaque proof reaches Search. A company the session does not hold is refused there.
 */
const companyQuestion = Effect.fnUntraced(function* companyQuestion(
  routeKey: SearchRouteKey,
  locale: string,
  { counterpartyId, marketId }: StorefrontSearchCompany,
  channel: StorefrontChannelRequestContext,
) {
  if (channel.channel !== 'B2B') {
    return yield* channel.refuse({ code: 'STOREFRONT_CHANNEL_FORBIDDEN' });
  }
  if (channel.customer === undefined) {
    return yield* channel.refuse({ code: 'CUSTOMER_SESSION_REQUIRED' });
  }
  const languageTag = Option.getOrUndefined(canonicalLocale(locale));
  if (languageTag === undefined) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  const request = yield* ownerQuestion(
    issueStorefrontDiscoveryProofOperation.request,
    {
      channel: channel.channel,
      counterpartyId,
      languageTag,
      marketId,
      storefrontAppId: channel.storefrontAppId,
      tenantId: channel.tenantId,
    },
    channel,
  );
  const proof = yield* issueDiscoveryProof(
    channel,
    request,
    yield* channel.customer.delegate(CUSTOMER_CONTEXT_AUDIENCE),
    undefined,
    undefined,
    routeKey,
  );
  return { b2b: { counterpartyId, discoveryProof: proof.discoveryProof, marketId }, languageTag };
});

/**
 * The audience of one question: on the B2C Channel the Guest or a signed-in customer's Retail profile, on the B2B
 * Channel the company a signed-in buyer selects. The B2B Channel has no Guest question, a company is never searched for
 * on B2C and a Retail profile never on B2B.
 */
const audienceSelection = (
  routeKey: SearchRouteKey,
  locale: string,
  { b2b, retail }: { readonly b2b?: StorefrontSearchCompany; readonly retail?: StorefrontSearchRetail },
  channel: StorefrontChannelRequestContext,
) => {
  if (b2b !== undefined) {
    return companyQuestion(routeKey, locale, b2b, channel);
  }
  if (retail !== undefined) {
    return retailSelection(routeKey, locale, retail, channel);
  }
  return channel.channel === 'B2B' ? channel.refuse({ code: 'STOREFRONT_CHANNEL_FORBIDDEN' }) : Effect.undefined;
};

/**
 * Search's 403 for a business buyer is that buyer's, never the storefront's. A Retail shopper's own refusal is typed by
 * Search; its 403 stays the storefront's.
 */
const audienceOf = (selected: Effect.Success<ReturnType<typeof audienceSelection>>) =>
  selected !== undefined && 'b2b' in selected ? ('buyer' as const) : ('storefront' as const);

type SearchListing = Effect.Success<ReturnType<typeof executeStorefrontProductSearchWithAuthorization>>;

/** What is known of a priced listing while its renewed observation still runs: nothing of it may be answered yet. */
interface UnconfirmedListing {
  readonly listing: Extract<SearchListing, { readonly state: 'results' }>;
  readonly market: StorefrontPurchasingContextView;
  readonly until: number;
}

/**
 * Private first-page read. Pricing is consumed once, between two independently authorized observations. The customer's
 * price context is read beside the first observation and taken only after it. `besideRenewal` starts what the caller
 * reads beside the renewed observation, which decides alone whether any of it may be used.
 */
export const readVerifiedRetailListing = Effect.fn('StorefrontSearch.verifiedRetailListing')(
  function* readVerifiedRetailListing<Begun, Requirements>(
    payload: StorefrontProductSearchRequest,
    channel: StorefrontCustomerChannelContext,
    finishBy: number,
    besideRenewal: (priced: UnconfirmedListing) => Effect.Effect<Begun, never, Requirements>,
  ) {
    const unavailable = () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
    if (
      !Schema.is(StorefrontProductSearchRequestSchema)(payload) ||
      payload.retail === undefined ||
      payload.cursor !== undefined
    ) {
      return yield* channel.refuse({ code: 'REQUEST_INVALID' });
    }
    const retail = { ...payload.retail };
    const mapped = productSearchQuestion(payload, channel.tenantId);
    if (
      channel.guestSessionRef !== undefined ||
      !Number.isSafeInteger(finishBy) ||
      Option.isNone(DateTime.make(finishBy))
    ) {
      return yield* unavailable();
    }
    const { customer, languageTag, request } = yield* retailQuestion(mapped.languageTag, retail, channel);
    const intent = yield* ownerQuestion(StorefrontListingRequestSchema, { ...mapped, languageTag }, channel);
    const inherited = yield* RequestDeadline;
    const until = Math.min(
      finishBy,
      Option.getOrElse(inherited, () => finishBy),
    );
    const window = new RetailReadWindow(channel.startedAtMillis, until);
    if (!window.accepts(yield* Clock.currentTimeMillis)) {
      return yield* unavailable();
    }
    const hop = <A, E, R>(effect: Effect.Effect<A, E, R>) => retailHop(channel, window, effect);
    const grantTransport = yield* discoveryTransport(listingRoute, undefined, window);
    const grant = (issue: () => ReturnType<typeof searchCredential>) =>
      hop(Effect.suspend(issue).pipe(Effect.provideContext(grantTransport)));
    /**
     * Search prices only a complete answer of 1 to 24 Products whose selections fit one Catalog batch. A verified answer
     * without Products is no results and needs no price; more matches, or more selections, than one priced answer holds
     * can never be priced, so it is no outage to retry.
     */
    const unpricedAnswer = Effect.fnUntraced(function* unpricedAnswer(
      listing: Extract<SearchListing, { readonly state: 'results' }>,
      first: boolean,
    ) {
      const { hits, next, total } = listing.products;
      if (
        first &&
        hits.length === 0 &&
        next === undefined &&
        total?.value === 0 &&
        (intent.sort === undefined || listing.appliedSort === intent.sort) &&
        (intent.facets === 'include') === (listing.facets !== undefined) &&
        window.accepts(yield* Clock.currentTimeMillis)
      ) {
        return { empty: true, listing } as const;
      }
      if (
        listing.retailPricingDeclined !== undefined ||
        next !== undefined ||
        (total !== undefined && total.value > hits.length)
      ) {
        return yield* channel.refuse({ code: 'REQUEST_TOO_LARGE' });
      }
      return yield* unavailable();
    });
    const prove = Effect.fnUntraced(function* prove(renewal?: {
      readonly proof: string;
      readonly validUntil: DateTime.Utc;
    }) {
      if (renewal !== undefined && !window.shorten(renewal.validUntil)) {
        return yield* unavailable();
      }
      const delegation = yield* grant(() => customer.delegate(CUSTOMER_CONTEXT_AUDIENCE));
      const proof = yield* hop(issueDiscoveryProof(channel, request, delegation, window, renewal?.proof));
      if (!window.shorten(proof.expiresAt)) {
        return yield* unavailable();
      }
      return proof;
    });
    const observe = Effect.fnUntraced(function* observe(
      proof: Effect.Success<ReturnType<typeof prove>>,
      first: boolean,
    ) {
      // Only the first observation reads the facet hypotheses: the renewed one confirms the same page.
      const { metricFacets: _hypotheses, ...confirmed } = intent;
      const question = yield* ownerQuestion(
        SearchListingRequestSchema,
        {
          ...(first ? intent : confirmed),
          retail: { discoveryProof: proof.discoveryProof, marketId: retail.marketId, pricing: 'one_unit' as const },
        },
        channel,
      );
      const [credential, options] = ownerCall(yield* grant(() => searchCredential(channel)));
      const listing = yield* hop(
        callSearch(
          channel,
          listingRoute,
          executeStorefrontProductSearchWithAuthorization(question, credential, channel.correlationId, options),
          window,
        ),
      );
      if (listing.state !== 'results') {
        return yield* unavailable();
      }
      if (listing.retailPricing === undefined) {
        return yield* unpricedAnswer(listing, first);
      }
      const { catalog, context, validUntil } = listing.retailPricing;
      if (
        (intent.sort !== undefined && listing.appliedSort !== intent.sort) ||
        listing.products.hits.length > (intent.pageSize ?? 24) ||
        (intent.facets === 'include') !== (listing.facets !== undefined) ||
        !window.observed(context.evaluatedAt) ||
        DateTime.isGreaterThan(context.nextApplicabilityBoundary, proof.expiresAt) ||
        !catalog.pricing.handoffs.every(({ evidence }) => {
          const assessedAt = DateTime.makeUnsafe(evidence.assessedAt);
          return DateTime.isLessThanOrEqualTo(context.evaluatedAt, assessedAt) && window.observed(assessedAt);
        }) ||
        !window.shorten(validUntil) ||
        !window.accepts(yield* Clock.currentTimeMillis)
      ) {
        return yield* unavailable();
      }
      return { empty: false, listing } as const;
    });
    const proof = yield* prove();
    // The profile is proven and the context names no Product, so it need not wait for the page. It runs on a window of
    // its own; its answer or refusal counts only once the page is verified, exactly where it was asked before.
    const contextWindow = window.beside();
    const begunContext = yield* beginOwnerWork(customerPriceContext(channel, retail, contextWindow));
    const customerContext = begunContext.answer.pipe(Effect.ensuring(Effect.sync(() => window.join(contextWindow))));
    const original = yield* observe(proof, true);
    if (original.empty) {
      return { kind: 'empty' as const, listing: original.listing, pairs: [], window, withoutPrice: [] };
    }
    const priced = yield* readRetailPricingAlternatives(
      channel,
      original.listing,
      retail,
      languageTag,
      window,
      customerContext,
    ).pipe(
      Effect.catchTag('RetailPricesUnavailable', ({ reason }) =>
        notePartialReason(reason).pipe(Effect.andThen(Effect.undefined)),
      ),
    );
    if (priced === undefined) {
      // Pricing decides no Product of the verified page, so the page stands without prices; a price order, a range or
      // the Price facet range depends on them and has no honest answer, never one from a partial set of prices. Either
      // answer is the same whatever Pricing's failure was.
      if (
        asksForPrice(intent) ||
        original.listing.retailPricing?.priceFacet !== undefined ||
        !window.accepts(yield* Clock.currentTimeMillis)
      ) {
        return yield* unavailable();
      }
      return { kind: 'unpriced' as const, listing: original.listing, pairs: [], window, withoutPrice: [] };
    }
    const { begun, renewed } = yield* besideRenewal({
      listing: original.listing,
      market: priced.market,
      until: window.until,
    }).pipe(
      Effect.bindTo('begun'),
      Effect.bind('renewed', () =>
        prove({ proof: proof.discoveryProof, validUntil: priced.validUntil }).pipe(
          Effect.flatMap((renewedProof) => observe(renewedProof, false)),
        ),
      ),
    );
    if (!sameRetailListing(original.listing, renewed.listing) || !window.accepts(yield* Clock.currentTimeMillis)) {
      return yield* unavailable();
    }
    return { ...priced, begun, kind: 'priced' as const, window };
  },
);

/** Without released prices no price order can be honoured, so none is offered; an answer without Products needs none. */
const unpricedAnswer = (results: StorefrontProductSearchResults): StorefrontProductSearchResults => {
  const sorts = results.sorts?.filter((sort) => !isStorefrontPriceSort(sort));
  const offered = { ...results, ...stated('sorts', sorts) };
  return results.items.length === 0 ? offered : { ...offered, pricing: { state: 'unavailable' } };
};

/** What a priced answer releases: the answer, a declared refusal of its stock question, or nothing it can claim. */
type RetailRelease =
  | StockRefusal
  | { readonly kind: 'answer'; readonly results: StorefrontProductSearchResults }
  | undefined;

/** What a priced answer's live filters are counted with: Search's facet hypotheses and its price policy. */
interface LiveContext {
  readonly metricFacets?: readonly StorefrontMetricFacet[];
  readonly scope: StorefrontMetricScope;
}

const released = (results: StorefrontProductSearchResults | undefined): RetailRelease =>
  results === undefined ? undefined : { kind: 'answer', results };

const projectUncounted = ({ key, values }: LiveFacets['uncounted'][number]) => ({
  key: projectFacetKey(key),
  ...stated(
    'values',
    values?.map(({ value }) => ({ value: projectFacetValue(value) })),
  ),
});

/**
 * The facet groups of an answer narrowed by its live filters (`liveFacets`): each counted group with the exact count of
 * every value under the same filters, and the groups listed without counts. `unavailable` when Search named no
 * hypotheses: Search's own counts are those of the unnarrowed answer and never stand in for them.
 */
const countedFacets = (
  metricFacets: readonly StorefrontMetricFacet[] | undefined,
  live: LiveCounting,
): StorefrontSearchFacets => {
  if (metricFacets === undefined) {
    return { state: 'unavailable' };
  }
  const { groups, uncounted } = liveFacets(metricFacets, live);
  return {
    items: groups.map(projectFacet),
    state: 'ready',
    ...stated('uncounted', uncounted.length === 0 ? undefined : uncounted.map(projectUncounted)),
  };
};

/** The live filters of a priced question and how its counts are taken. */
interface LiveQuestion {
  readonly context: LiveContext;
  readonly range?: NonNullable<NonNullable<StorefrontProductSearchRequest['filters']>['price']>;
  readonly stock?: ListingStockInput;
}

/** What the counts of an answer narrowed by its live filters are evaluated with: every Product before the filters. */
const counting = (
  all: StorefrontProductSearchResults['items'],
  { context, range, stock }: LiveQuestion,
  prices?: LiveCounting['prices'],
): Omit<LiveCounting, 'total'> => ({
  items: all,
  ...stated('prices', prices),
  ...stated('range', range),
  scope: context.scope,
  ...stated('stock', stock?.filter),
});

/** The facet groups of an answer narrowed by its live filters, counted from every Product before the filters. */
const liveCounted = (
  all: StorefrontProductSearchResults['items'],
  total: number,
  live: LiveQuestion,
  prices?: LiveCounting['prices'],
): StorefrontSearchFacets => countedFacets(live.context.metricFacets, { ...counting(all, live, prices), total });

/**
 * The answer narrowed by its live filters, with its facet groups counted under them: from every Product of the complete
 * answer before the filters, each with its exact target and stock, and `total` the number of Products that passed.
 * Without a live filter the counted groups are Search's own.
 */
const narrowedFacets = (
  results: StorefrontProductSearchResults,
  all: StorefrontProductSearchResults['items'],
  total: number | undefined,
  live: LiveQuestion,
  prices?: LiveCounting['prices'],
): StorefrontProductSearchResults => {
  if (results.facets === undefined || (live.range === undefined && live.stock?.filter === undefined)) {
    return results;
  }
  return {
    ...results,
    facets: total === undefined ? { state: 'unavailable' } : liveCounted(all, total, live, prices),
  };
};

/**
 * A stocked priced answer states its in_stock count beside its counted groups, counted like them from every Product
 * before its live filters (`inStockCount`), never from the returned page.
 */
const withStockCount = (
  results: StorefrontProductSearchResults,
  stocked: Pick<StockedRetailListing, 'domains' | 'results'>,
  live: LiveQuestion,
  prices?: LiveCounting['prices'],
) =>
  live.stock === undefined
    ? results
    : withInStockCount(results, inStockCount(stocked.domains, counting(stocked.results.items, live, prices)));

/**
 * The priced tail of an answer whose stock was read: prices paired with the whole verified page, then the stock filter
 * keeps what passes it, then its facet groups are counted under the live filters, then the price range and order.
 */
const pricedRelease = (
  stocked: StockedRetailListing,
  { pairs, withoutPrice }: Pick<Effect.Success<ReturnType<typeof readVerifiedRetailListing>>, 'pairs' | 'withoutPrice'>,
  priceFacet: RetailListingPricing['priceFacet'],
  payload: StorefrontProductSearchRequest,
  live: LiveQuestion,
): RetailRelease => {
  const attached = attachRetailPrices(stocked.results, stocked.domains, pairs, withoutPrice);
  if (attached === undefined) {
    return undefined;
  }
  const narrowed = passingListing({ ...stocked, results: attached });
  const total =
    live.range === undefined
      ? narrowed.results.items.length
      : rangedProducts(narrowed.domains, pairs, withoutPrice, live.range)?.productIds?.length;
  const faceted = narrowedFacets(narrowed.results, attached.items, total, live, { pairs, withoutPrice });
  const question = { domains: narrowed.domains, priceFacet };
  const ordered = orderRetailPrices(faceted, question, pairs, withoutPrice, payload);
  return released(ordered === undefined ? undefined : withStockCount(ordered, stocked, live, { pairs, withoutPrice }));
};

/**
 * The verified page with each Product's released prices of its one price domain, in their order and range, and
 * `prices: []` where it has none for this customer; or, when Pricing alone could not answer, the same page without any
 * price, stating that prices are unavailable. A verified answer without Products has nothing to price. A stocked
 * question first states each item's stock and keeps, under a stock filter, what passes it (`stockedRetailListing`);
 * only then are prices shown, ordered and ranged over what stayed, and facet groups counted under the same filters.
 */
const retailAnswer = (
  projected: StorefrontProductSearchResults,
  verified: Pick<Effect.Success<ReturnType<typeof readVerifiedRetailListing>>, 'kind' | 'pairs' | 'withoutPrice'>,
  pricing: Pick<RetailListingPricing, 'priceCohorts' | 'priceFacet'> | undefined,
  payload: StorefrontProductSearchRequest,
  live: LiveQuestion,
): RetailRelease => {
  const { kind } = verified;
  const { stock } = live;
  if (kind === 'empty') {
    return stock === undefined
      ? released(projected)
      : stockedListing(projected, stock, (all, total) => liveCounted(all, total, live));
  }
  if (kind === 'unpriced' && stock === undefined) {
    return released(unpricedAnswer(projected));
  }
  const domains = retailPriceDomains(projected.items, pricing?.priceCohorts);
  if (domains === undefined) {
    return undefined;
  }
  const stocked: StockRefusal | StockedRetailListing | undefined =
    stock === undefined
      ? { domains, kind: 'answer', results: projected }
      : stockedRetailListing(projected, domains, stock, live.context.scope);
  if (stocked === undefined || stocked.kind === 'refuse') {
    return stocked;
  }
  if (kind === 'unpriced') {
    const passed = passingListing(stocked).results;
    const faceted = narrowedFacets(passed, stocked.results.items, passed.items.length, live);
    return released(withStockCount(unpricedAnswer(faceted), stocked, live));
  }
  return pricedRelease(stocked, verified, pricing?.priceFacet, payload, live);
};

/**
 * Stock is asked only on the admitted route with the owner attempts its question needs (`attempts`), and ends with the
 * share of the deadline optional work has.
 */
const stockFinishBy = Effect.fnUntraced(function* stockFinishBy(
  routeKey: SearchRouteKey,
  channel: StorefrontChannelRequestContext,
  attempts: number,
) {
  const admitted = yield* Effect.serviceOption(AdmittedRouteDeadline);
  if (Option.isNone(admitted) || admitted.value.routeKey !== routeKey) {
    return yield* channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' });
  }
  if (admitted.value.maxOwnerAttempts < attempts) {
    return yield* channel.refuse({ code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' });
  }
  return yield* finishByOf(routeKey, channel.startedAtMillis).pipe(
    Effect.catchTag('ConfigError', () => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
  );
});

/** Availability asked once for a named roster, in the Market's display purchasing context. */
const askPageStock = Effect.fnUntraced(function* askPageStock(
  channel: StorefrontChannelRequestContext,
  marketId: string,
  products: NamedRoster,
  finishBy: number,
  issued?: StorefrontPurchasingContextView,
) {
  // A context this request already issued for the Market is asked in, never asked for again.
  const purchasingContext =
    issued === undefined
      ? (yield* purchaseContextFor(channel, marketId, finishBy)).purchasingContext
      : Effect.succeed(issued);
  return yield* readListingStock(channel, marketId, products, purchasingContext, finishBy);
});

/**
 * The stock question of a released page (#1687, #1696, #1767). It is refused before Availability is asked when it is
 * too large; otherwise `answerOf` answers it for the Variants of Search's Catalog roster. A stocked answer without a
 * roster is Search's failure.
 */
const readPageStock = Effect.fnUntraced(function* readPageStock<Failure, Requirements>(
  channel: StorefrontChannelRequestContext,
  roster: StorefrontStockRoster | undefined,
  page: Parameters<typeof stockQuestionTooLarge>[0],
  filter: StorefrontSearchStockFilter | undefined,
  answerOf: (products: NamedRoster) => Effect.Effect<ListingStockInput['answered'], Failure, Requirements>,
) {
  if (roster === undefined) {
    return yield* refuseOwnerFailure(channel, searchUnavailable);
  }
  if (stockQuestionTooLarge(page, roster, filter)) {
    return yield* channel.refuse({ code: 'REQUEST_TOO_LARGE' });
  }
  if (roster.state !== 'named') {
    const unasked: ListingStockInput = { answered: Option.none(), filter, roster };
    return unasked;
  }
  const input: ListingStockInput = { answered: yield* answerOf(roster.products), filter, roster };
  return input;
});

/** The roster Availability may be asked about before the page is confirmed: none where the question will be refused. */
const askableRoster = (
  { hits, next, stock: roster, total }: ProductPage,
  filter: StorefrontSearchStockFilter | undefined,
  tenantId: string,
) =>
  roster?.state === 'named' &&
  !stockQuestionTooLarge({ items: hits, nextCursor: next, total: total?.value }, roster, filter) &&
  hits.every(({ identity }) => identity.productRef.tenantId === tenantId)
    ? roster.products
    : undefined;

/**
 * A signed-in priced listing (#1687, #1767): the verified page, its prices and, when asked, its stock. Stock is read
 * once for the Variants of the priced roster, beside the renewed observation and within the priced answer's window, in
 * the Market's purchasing context the pricing already issued. Only a renewal that confirms the page releases that
 * stock; otherwise its answer, failure and delay are dropped. A priced listing that asks no stock needs one owner
 * attempt fewer.
 */
const answerPricedList = Effect.fnUntraced(function* answerPricedList(
  payload: StorefrontProductSearchRequest,
  channel: StorefrontChannelRequestContext,
) {
  if (channel.customer === undefined) {
    return yield* channel.refuse({ code: 'CUSTOMER_SESSION_REQUIRED' });
  }
  const unavailable = () => channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  const admitted = yield* Effect.serviceOption(AdmittedRouteDeadline);
  if (Option.isNone(admitted) || admitted.value.routeKey !== listingRoute) {
    return yield* unavailable();
  }
  const attempts = listingQuestionOwnerAttempts({ priced: true, stocked: payload.stock !== undefined });
  if (admitted.value.maxOwnerAttempts < attempts) {
    return yield* channel.refuse({ code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' });
  }
  const stockRequest = payload.stock;
  const stockFilter = payload.filters?.stock;
  /** Availability shares Pricing's absolute cutoff, not the earlier optional-work cutoff of a standalone stock lookup. */
  const askStock = (
    marketId: string,
    products: NamedRoster,
    finishBy: number,
    issued?: StorefrontPurchasingContextView,
  ) =>
    discoveryTransport(listingRoute).pipe(
      Effect.flatMap((transport) =>
        askPageStock(channel, marketId, products, finishBy, issued).pipe(Effect.provideContext(transport)),
      ),
      Effect.updateService(RequestDeadline, () => Option.some(finishBy)),
    );
  const verified = yield* readVerifiedRetailListing(
    payload,
    { ...channel, customer: channel.customer },
    channel.startedAtMillis + admitted.value.deadlineMillis,
    ({ listing, market, until }) => {
      const products =
        stockRequest === undefined ? undefined : askableRoster(listing.products, stockFilter, channel.tenantId);
      return stockRequest === undefined || products === undefined
        ? Effect.undefined
        : beginOwnerWork(askStock(stockRequest.marketId, products, until - PRICING_ANSWER_RESERVE_MILLIS, market));
    },
  );
  const { listing, window } = verified;
  const projected = yield* projectProductSearchAnswer(listing, channel, payload);
  if (listing.state !== 'results' || projected.state !== 'results') {
    return yield* unavailable();
  }
  // The renewal may have shortened the lease. An answer without prices had no renewal, so its stock is asked only now.
  const stockFinish = window.until - PRICING_ANSWER_RESERVE_MILLIS;
  const begunStock = verified.kind === 'priced' ? verified.begun : undefined;
  const stock =
    stockRequest === undefined
      ? undefined
      : yield* readPageStock(channel, listing.products.stock, projected, stockFilter, (products) =>
          begunStock === undefined
            ? askStock(stockRequest.marketId, products, stockFinish)
            : stockAnsweredBy(begunStock.answer, stockFinish),
        );
  const answer = retailAnswer(projected, verified, listing.retailPricing, payload, {
    context: { ...stated('metricFacets', listing.metricFacets), scope: listing.metricScope },
    ...stated('range', payload.filters?.price),
    ...stated('stock', stock),
  });
  if (answer === undefined) {
    return yield* unavailable();
  }
  if (answer.kind === 'refuse') {
    return yield* channel.refuse({ code: answer.code });
  }
  const response = yield* answerable(StorefrontProductSearchResponseSchema, channel)(answer.results);
  if (!window.accepts(yield* Clock.currentTimeMillis)) {
    return yield* unavailable();
  }
  return response;
}, Effect.scoped);

/** The Product listing: a query, a browse of filters, or both, with sort, facets and a page. */
export const answerSearchList = Effect.fn('StorefrontSearch.list')(function* answerSearchList(
  { payload }: { readonly payload: StorefrontProductSearchRequest },
  channel: StorefrontChannelRequestContext,
) {
  if (payload.retail?.pricing === 'one_unit') {
    return yield* answerPricedList(payload, channel);
  }
  const finishBy =
    payload.stock === undefined
      ? undefined
      : yield* stockFinishBy(listingRoute, channel, listingQuestionOwnerAttempts({ priced: false, stocked: true }));
  const intent = productSearchQuestion(payload, channel.tenantId);
  const selected = yield* audienceSelection(listingRoute, intent.languageTag, payload, channel);
  const question = yield* ownerQuestion(
    SearchListingRequestSchema,
    selected === undefined ? intent : { ...intent, ...selected },
    channel,
  );
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  const answer = yield* callSearch(
    channel,
    listingRoute,
    executeStorefrontProductSearchWithAuthorization(question, credential, channel.correlationId, options),
    undefined,
    audienceOf(selected),
  );
  const projected = yield* projectProductSearchAnswer(answer, channel, payload);
  if (
    payload.stock === undefined ||
    finishBy === undefined ||
    answer.state !== 'results' ||
    projected.state !== 'results'
  ) {
    return yield* answerable(StorefrontProductSearchResponseSchema, channel)(projected);
  }
  const { marketId } = payload.stock;
  const stock = yield* readPageStock(channel, answer.products.stock, projected, payload.filters?.stock, (products) =>
    askPageStock(channel, marketId, products, finishBy),
  );
  const live: LiveQuestion = {
    context: { ...stated('metricFacets', answer.metricFacets), scope: answer.metricScope },
    stock,
  };
  const stocked = stockedListing(projected, stock, (all, total) => liveCounted(all, total, live));
  if (stocked.kind === 'refuse') {
    return yield* channel.refuse({ code: stocked.code });
  }
  return yield* answerable(StorefrontProductSearchResponseSchema, channel)(stocked.results);
});

/** Full Search: Products, Categories and Content for one query. */
export const answerSearchFull = Effect.fn('StorefrontSearch.full')(function* answerSearchFull(
  { payload }: { readonly payload: StorefrontSearchRequest },
  channel: StorefrontChannelRequestContext,
) {
  const finishBy =
    payload.stock === undefined
      ? undefined
      : yield* stockFinishBy(fullSearchRoute, channel, channelRouteOwnerAttempts(fullSearchRoute));
  const selected = yield* audienceSelection(fullSearchRoute, payload.locale, payload, channel);
  const mapped = searchQuestion(payload);
  const question = yield* ownerQuestion(
    SearchFullRequestSchema,
    selected === undefined ? mapped : { ...mapped, ...selected },
    channel,
  );
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  const answer = yield* callSearch(
    channel,
    fullSearchRoute,
    executeStorefrontSearchWithAuthorization(question, credential, channel.correlationId, options),
    undefined,
    audienceOf(selected),
  );
  const projected = yield* projectSearchAnswer(answer, channel);
  if (
    payload.stock === undefined ||
    finishBy === undefined ||
    answer.state !== 'results' ||
    projected.state !== 'results'
  ) {
    return yield* answerable(StorefrontSearchResponseSchema, channel)(projected);
  }
  const { marketId } = payload.stock;
  const stocked = stockedFullSearch(
    projected,
    yield* readPageStock(channel, answer.products.stock, projected.products, payload.filters?.stock, (products) =>
      askPageStock(channel, marketId, products, finishBy),
    ),
  );
  if (stocked.kind === 'refuse') {
    return yield* channel.refuse({ code: stocked.code });
  }
  return yield* answerable(StorefrontSearchResponseSchema, channel)(stocked.results);
});

/** Suggestions for the text typed so far. */
export const answerSearchSuggestions = Effect.fn('StorefrontSearch.suggestions')(function* answerSearchSuggestions(
  { payload }: { readonly payload: StorefrontSearchSuggestionsRequest },
  channel: StorefrontChannelRequestContext,
) {
  const selected = yield* audienceSelection(suggestionsRoute, payload.locale, payload, channel);
  const mapped = suggestionsQuestion(payload);
  const question = yield* ownerQuestion(
    SearchSuggestionsRequestSchema,
    selected === undefined ? mapped : { ...mapped, ...selected },
    channel,
  );
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  const answer = yield* callSearch(
    channel,
    suggestionsRoute,
    executeStorefrontSearchSuggestionsWithAuthorization(question, credential, channel.correlationId, options),
    undefined,
    audienceOf(selected),
  );
  return yield* projectSuggestionsAnswer(answer, channel).pipe(
    Effect.flatMap(answerable(StorefrontSearchSuggestionsResponseSchema, channel)),
  );
});

const previewAudience = ({ b2b, retail }: StorefrontSearchPreviewRequest) => {
  if (retail !== undefined) {
    return { channel: 'B2C', ...retail };
  }
  return b2b === undefined ? undefined : { channel: 'B2B', ...b2b };
};

/**
 * The preview: the storefront backend's copy of the request a staff member authorized, with the receipt Search
 * issued for it. The edge adds the storefront and any fresh session proof and asks Search on a fresh delegation, never the shared
 * storefront search read; Search decides everything else and keeps the receipt to one use.
 */
export const answerSearchPreview = Effect.fn('StorefrontSearch.preview')(function* answerSearchPreview(
  { payload }: { readonly payload: StorefrontSearchPreviewRequest },
  channel: StorefrontChannelRequestContext,
) {
  const selected = yield* audienceSelection(previewRoute, payload.locale, payload, channel);
  const question = yield* Schema.decodeUnknownEffect(GuestPreviewRequestSchema)(
    {
      proof: payload.receipt,
      request: {
        ...stated('audience', previewAudience(payload)),
        ...stated('retail', selected !== undefined && 'retail' in selected ? selected.retail : undefined),
        ...stated('b2b', selected !== undefined && 'b2b' in selected ? selected.b2b : undefined),
        executionNonce: payload.executionNonce,
        ...stated(
          'explain',
          payload.explain === undefined
            ? undefined
            : catalogRef('commerce.catalog.product', payload.explain.productId, channel.tenantId),
        ),
        intent: {
          kind: 'full_search',
          languageTag: payload.locale,
          ...stated('pageSize', payload.limit),
          purpose: payload.query.trim() === '' ? 'empty_query' : 'text',
          query: payload.query,
        },
        revisionId: payload.revisionId,
        storefrontAppId: channel.storefrontAppId,
      },
    },
    STOREFRONT_SEARCH_PARSE_OPTIONS,
  ).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'REQUEST_INVALID' })));
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  // Search's 403 here refuses the staff receipt for every audience, so it is the storefront's, never the buyer's. The
  // buyer's own refusal is Customer Context's, above.
  const answer = yield* callSearch(
    channel,
    previewRoute,
    executeGuestPreviewWithAuthorization(question, credential, channel.correlationId, options),
  );
  return yield* answerable(StorefrontSearchPreviewResponseSchema, channel)(projectPreviewAnswer(answer));
});

export const searchChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'search', (handlers) =>
  handlers
    .handle('list', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.list' }, answerSearchList))
    .handle('full', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.full' }, answerSearchFull))
    .handle(
      'suggestions',
      publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.suggestions' }, answerSearchSuggestions),
    )
    .handle('preview', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.preview' }, answerSearchPreview)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(searchChannelEntrypoint)));
