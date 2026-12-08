/**
 * The three Guest discovery reads of Commerce Search behind the edge (`search.list`, `search.full`,
 * `search.suggestions`). The boundary has already checked the body size, verified the storefront token and asked
 * Storefront Registry for the Current application before the body was decoded; each read is then one call of Commerce
 * Search through its published client, under a fresh single-use credential of the storefront workload. The question
 * travels only as the JSON body of that call: never in a URL, a header, the correlation id, a span or a log.
 *
 * The public question is mapped member by member to Search's request, and Search's answer is projected field by field
 * to the edge's own schemas: nothing of the owner's contract is passed through.
 */
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontProductSearchRequest,
  StorefrontProductSearchResponse,
  StorefrontSearchAttributeFilter,
  StorefrontSearchAttributeValue,
  StorefrontSearchCategory,
  StorefrontSearchContent,
  StorefrontSearchFacet,
  StorefrontSearchFacetValue,
  StorefrontSearchMatch,
  StorefrontSearchProduct,
  StorefrontSearchRequest,
  StorefrontSearchResponse,
  StorefrontSearchSort,
  StorefrontSearchSuggestionsRequest,
  StorefrontSearchSuggestionsResponse,
  StorefrontSearchTarget,
} from '@app/commerce-storefront-api-contracts/search';
import type { DiscoveryProductHit } from '@app/commerce-search-contracts/domain/discovery-result';
import type { FacetGroup, FacetKey, FacetValue } from '@app/commerce-search-contracts/domain/facets';
import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import type { MatchReason } from '@app/commerce-search-contracts/domain/match-reasons';
import type {
  StorefrontFullSearchRequest,
  StorefrontFullSearchResponse,
  StorefrontListingRequest,
  StorefrontListingResponse,
  StorefrontSortKey,
  StorefrontSuggestionsRequest,
  StorefrontSuggestionsResponse,
} from '@app/commerce-search-contracts/domain/storefront-search';
import type { TargetHint } from '@app/commerce-search-contracts/domain/target-hint';
import { executeStorefrontProductSearchWithAuthorization } from '@app/commerce-search-contracts/storefront-product-search/client';
import { executeStorefrontSearchSuggestionsWithAuthorization } from '@app/commerce-search-contracts/storefront-search-suggestions/client';
import { executeStorefrontSearchWithAuthorization } from '@app/commerce-search-contracts/storefront-search/client';
import { Effect, Match, Record } from 'effect';

import { callStorefrontOwner } from './channel-gateway.ts';
import { mapSearchReadFailure, searchStateRefusals } from './search-outcome-mapping.ts';
import { ownerCall } from './visible-product.ts';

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
  RELEVANCE: 'RELEVANCE',
  TITLE_ASC: 'TITLE_ASC',
  TITLE_DESC: 'TITLE_DESC',
} as const satisfies Record<StorefrontSearchSort, StorefrontSortKey>;

const publicSorts = {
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

/** The Product search as Search asks it: `locale` is its language tag, `limit` its page size. */
export const productSearchQuestion = (
  { cursor, facets, filters, limit, locale, query, sort }: StorefrontProductSearchRequest,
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
        },
  ),
  languageTag: locale,
  ...stated('pageSize', limit),
  ...stated('query', query),
  ...stated('sort', sort === undefined ? undefined : ownerSorts[sort]),
});

/** The Full Search as Search asks it. */
export const searchQuestion = ({
  cursor,
  limit,
  locale,
  query,
}: StorefrontSearchRequest): StorefrontFullSearchRequest => ({
  ...stated('cursor', cursor),
  languageTag: locale,
  ...stated('pageSize', limit),
  query,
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

/** Why a Product matched, without the Variant or code target it names: `target` states the one unambiguous target. */
const projectMatch = (reason: MatchReason): StorefrontSearchMatch =>
  Match.value(reason).pipe(
    Match.discriminatorsExhaustive('kind')({
      applied_filter: ({ filter }) => ({ filter: filterKinds[filter], kind: 'filter' as const }),
      current_code: ({ codeKind }) => ({ code: codeKinds[codeKind], historical: false, kind: 'code' as const }),
      historical_code: ({ codeKind }) => ({ code: codeKinds[codeKind], historical: true, kind: 'code' as const }),
      text: ({ field, mechanism }) => ({ field, kind: 'text' as const, mechanism: textMechanisms[mechanism] }),
    }),
  );

const matchKey = (match: StorefrontSearchMatch): string =>
  Match.value(match).pipe(
    Match.discriminatorsExhaustive('kind')({
      code: ({ code, historical, kind }) => `${kind}:${code}:${String(historical)}`,
      filter: ({ filter, kind }) => `${kind}:${filter}`,
      text: ({ field, kind, mechanism }) => `${kind}:${field}:${mechanism}`,
    }),
  );

/** Reasons that differ only in the Variant they name are one public match. */
const projectMatches = (reasons: readonly MatchReason[]): readonly StorefrontSearchMatch[] => [
  ...new Map(
    reasons.map((reason) => {
      const match = projectMatch(reason);
      return [matchKey(match), match] as const;
    }),
  ).values(),
];

const projectTarget = (hint: TargetHint): StorefrontSearchTarget =>
  Match.value(hint).pipe(
    Match.discriminatorsExhaustive('kind')({
      package_option: ({ packageDefinitionRef, variantRef }) => ({
        kind: 'package' as const,
        packageId: packageDefinitionRef.resourceId,
        variantId: variantRef.resourceId,
      }),
      variant: ({ kind, variantRef }) => ({ kind, variantId: variantRef.resourceId }),
    }),
  );

const projectProduct = ({
  identity,
  matchReasons,
  targetHint,
  title,
}: DiscoveryProductHit): StorefrontSearchProduct => ({
  matches: projectMatches(matchReasons),
  name: title,
  productId: identity.productRef.resourceId,
  ...stated('target', targetHint === undefined ? undefined : projectTarget(targetHint)),
});

const projectCategory = ({ identity, title }: CommerceSearchCategoryHit): StorefrontSearchCategory => ({
  categoryId: identity.categoryRef.resourceId,
  name: title,
});

const projectContent = ({ identity, title }: CommerceSearchContentHit): StorefrontSearchContent => ({
  contentId: identity.contentRef.resourceId,
  language: identity.language,
  name: title,
  useKey: identity.pageUse,
});

type ProductPage = Extract<StorefrontListingResponse, { readonly state: 'results' }>['products'];

const projectProductPage = ({ hits, next, total }: ProductPage) => ({
  items: hits.map(projectProduct),
  ...stated('nextCursor', next),
  ...stated('total', total?.value),
});

const projectFacetKey = (key: FacetKey) =>
  Match.value(key).pipe(
    Match.discriminatorsExhaustive('kind')({
      attribute: ({ definitionRef, kind }) => ({ attributeId: definitionRef.resourceId, kind }),
      brand: ({ kind }) => ({ kind }),
      category: ({ kind }) => ({ kind }),
    }),
  );

const projectFacetValue = (value: FacetValue): StorefrontSearchFacetValue =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      brand: ({ brandRef, kind }) => ({ brandId: brandRef.resourceId, kind }),
      category: ({ categoryRef, kind }) => ({ categoryId: categoryRef.resourceId, kind }),
      controlled: ({ kind, valueRef }) => ({ kind, valueId: valueRef.resourceId }),
      measurement: ({ amount, kind, unitRef }) => ({ amount, kind, unitId: unitRef.resourceId }),
      special: ({ kind, state }) => ({ kind, state }),
      text: ({ kind, text }) => ({ kind, text }),
    }),
  );

const projectFacet = (group: FacetGroup): StorefrontSearchFacet =>
  Match.value(group).pipe(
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

const emptyQuery = { state: 'empty_query' } as const;
const disabled = { state: 'disabled' } as const;

/** Search's Product search answer, field by field; a stale continuation is the declared restart refusal. */
export const projectProductSearchAnswer = (
  answer: StorefrontListingResponse,
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
): Effect.Effect<StorefrontProductSearchResponse, Effect.Error<ReturnType<typeof channel.refuse>>> =>
  Match.value(answer).pipe(
    Match.discriminatorsExhaustive('state')({
      empty_query: () => Effect.succeed(emptyQuery),
      restart_required: ({ state }) => channel.refuse(searchStateRefusals[state]),
      results: ({ appliedSort, facets, products, state }) =>
        Effect.succeed({
          ...projectProductPage(products),
          ...stated('facets', facets?.map(projectFacet)),
          sort: publicSorts[appliedSort],
          state,
        }),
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
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
): Effect.Effect<StorefrontSearchResponse, Effect.Error<ReturnType<typeof channel.refuse>>> =>
  Match.value(answer).pipe(
    Match.discriminatorsExhaustive('state')({
      empty_query: () => Effect.succeed(emptyQuery),
      restart_required: ({ state }) => channel.refuse(searchStateRefusals[state]),
      results: ({ categories, content, products, state }) =>
        Effect.succeed({
          categories: projectGroup(projectCategory)(categories),
          content: projectGroup(projectContent)(content),
          products: projectProductPage(products),
          state,
        }),
    }),
  );

/** Search's suggestions, field by field, each group once. */
export const projectSuggestionsAnswer = (answer: StorefrontSuggestionsResponse): StorefrontSearchSuggestionsResponse =>
  Match.value(answer).pipe(
    Match.discriminatorsExhaustive('state')({
      disabled: () => disabled,
      empty_query: () => emptyQuery,
      suggestions: ({ groups, state }) => ({
        groups: groups.map((group) =>
          Match.value(group).pipe(
            Match.discriminatorsExhaustive('group')({
              CATEGORIES: ({ group: name, hits }) => ({ group: name, items: hits.map(projectCategory) }),
              CONTENT: ({ group: name, hits }) => ({ group: name, items: hits.map(projectContent) }),
              PRODUCTS: ({ group: name, hits }) => ({ group: name, items: hits.map(projectProduct) }),
            }),
          ),
        ),
        state,
      }),
    }),
  );

/** Commerce Search decides for the storefront and selling company of the token. */
const searchCredential = (channel: StorefrontChannelRequestContext) => channel.delegate('commerce-search');

/** The Product listing: a query, a browse of filters, or both, with sort, facets and a page. */
export const answerSearchList = Effect.fn('StorefrontSearch.list')(function* answerSearchList(
  { payload }: { readonly payload: StorefrontProductSearchRequest },
  channel: StorefrontChannelRequestContext,
) {
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  const answer = yield* callStorefrontOwner(
    channel,
    executeStorefrontProductSearchWithAuthorization(
      productSearchQuestion(payload, channel.tenantId),
      credential,
      channel.correlationId,
      options,
    ),
    mapSearchReadFailure,
  );
  return yield* projectProductSearchAnswer(answer, channel);
});

/** Full Search: Products, Categories and Content for one query. */
export const answerSearchFull = Effect.fn('StorefrontSearch.full')(function* answerSearchFull(
  { payload }: { readonly payload: StorefrontSearchRequest },
  channel: StorefrontChannelRequestContext,
) {
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  const answer = yield* callStorefrontOwner(
    channel,
    executeStorefrontSearchWithAuthorization(searchQuestion(payload), credential, channel.correlationId, options),
    mapSearchReadFailure,
  );
  return yield* projectSearchAnswer(answer, channel);
});

/** Suggestions for the text typed so far. */
export const answerSearchSuggestions = Effect.fn('StorefrontSearch.suggestions')(function* answerSearchSuggestions(
  { payload }: { readonly payload: StorefrontSearchSuggestionsRequest },
  channel: StorefrontChannelRequestContext,
) {
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  const answer = yield* callStorefrontOwner(
    channel,
    executeStorefrontSearchSuggestionsWithAuthorization(
      suggestionsQuestion(payload),
      credential,
      channel.correlationId,
      options,
    ),
    mapSearchReadFailure,
  );
  return projectSuggestionsAnswer(answer);
});
