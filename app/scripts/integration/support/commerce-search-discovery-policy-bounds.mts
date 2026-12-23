import { isDeepStrictEqual } from 'node:util';

import { Array as Arr, Effect, Equivalence, Option, Order, Schema } from 'effect';
import { normalize, opaqueCursor, policyExchange } from './commerce-search-discovery-policy-exchange.mts';

import {
  STOREFRONT_SEARCH_PAGE_MAXIMUM,
  StorefrontProductSearchResponseSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import {
  discoveryAxisSku,
  discoveryDefaultGroupOrder,
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryMaximumCorpus,
  discoveryOfferedSorts,
  discoveryPrivateFacts,
  discoveryRankingCorpus,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import { discoveryAnswerDifference } from './commerce-search-discovery-answers.mts';
import { attributeFilter, validAxisIds } from './commerce-search-discovery-axis.mts';
import type { DiscoveryAxis } from './commerce-search-discovery-expected.mts';
import type { runDiscoveryGroups } from './commerce-search-discovery-groups.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';

type Input = Pick<
  Parameters<typeof runDiscoveryGroups>[0],
  'bearer' | 'catalog' | 'content' | 'd24BaseUrl' | 'limitCategoryIds' | 'limitProductIds' | 'projectionRevision'
> & {
  readonly axis: DiscoveryAxis;
  readonly maximumProductIds: readonly string[];
  readonly rankingProductIds: readonly string[];
};
const ModeSchema = Schema.Literals(['default', 'maximum']);
type Mode = typeof ModeSchema.Type;
const distinct = (ids: readonly string[], size: number) =>
  ids.length === size && new Set(ids).size === size && ids.every((id) => id.length > 0);
const {
  1: { exactSku, intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const { categories, content, products, query } = discoveryLimitCorpus;
const locale = intent.languageTag;
export const policyBoundsExchangeCount = 8;
const limit = STOREFRONT_SEARCH_PAGE_MAXIMUM;
const decodeListing = Schema.decodeUnknownOption(StorefrontProductSearchResponseSchema, { onExcessProperty: 'error' });
const issued = new WeakMap<Input, Set<string>>();
const listingRoute = 'product-searches';
const relevance = { sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' } as const;
const description = (name: string, productId: string) => ({
  link: discoveryUnavailableLink,
  matches: [{ field: 'PRODUCT_DESCRIPTION', kind: 'text', mechanism: 'DIRECT' }],
  name,
  productId,
});
const questions = (input: Input, mode: Mode) => {
  const product = (index: 0 | 1 | 2 | 3 | 4 | 5) => ({
    link: discoveryUnavailableLink,
    matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
    name: products[index],
    productId: input.limitProductIds[index],
  });
  // Explicit name order folds accents; tied direct relevance scores use the original title in C order.
  const ascending = [product(0), product(2), product(5), product(1), product(3), product(4)];
  const items = [product(0), product(1), product(3), product(2), product(5), product(4)];
  const categoryHits = categories.map((name, index) => ({
    categoryId: input.limitCategoryIds[index],
    link: discoveryUnavailableLink,
    name,
  }));
  const contentHits = content.map(({ title: name, useKey }, index) => ({
    contentId: input.content.limits[index]?.contentId,
    language: locale,
    link: discoveryUnavailableLink,
    name,
    useKey,
  }));
  const body = { locale, query };
  const total = products.length;
  const listing = (sort: 'TITLE_ASC' | 'TITLE_DESC') => ({
    answer: {
      items: sort === 'TITLE_ASC' ? ascending : ascending.toReversed(),
      sort,
      sorts: discoveryOfferedSorts,
      state: 'results',
      total,
    },
    body: { ...body, sort },
    route: listingRoute,
  });
  const maximumBody = { locale, query: discoveryMaximumCorpus.query };
  const titles = discoveryMaximumCorpus.products.map((name, index) => ({
    link: discoveryUnavailableLink,
    matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
    name,
    productId: input.maximumProductIds[index],
  }));
  const descriptions = [
    ...Arr.zipWith(products.slice(0, 5), input.limitProductIds, description),
    ...Arr.zipWith(discoveryRankingCorpus.products, input.rankingProductIds, description),
  ].toSorted(Order.Struct({ name: Order.String, productId: Order.String }));
  // One direct slot: A beats D by default. At equal weights K and P precede Z in C order.
  const eligible = mode === 'default' ? [...titles, ...descriptions] : [...descriptions, ...titles];
  const conflicting =
    mode === 'default'
      ? []
      : [
          {
            link: discoveryUnavailableLink,
            matches: exactSku.codeMatches,
            name: products[5],
            productId: input.axis.productId,
          },
        ];
  return [
    listing('TITLE_ASC'),
    listing('TITLE_DESC'),
    {
      answer: {
        categories: { items: categoryHits, state: 'ready' },
        content: { items: contentHits, state: 'ready' },
        groupOrder: discoveryDefaultGroupOrder,
        products: { items, total },
        state: 'results',
      },
      body,
      route: 'searches',
    },
    {
      answer: {
        groups: [
          { group: 'PRODUCTS', items: items.slice(0, mode === 'default' ? 5 : 6) },
          { group: 'CATEGORIES', items: mode === 'default' ? categoryHits.slice(0, 2) : categoryHits },
          { group: 'CONTENT', items: mode === 'default' ? contentHits.slice(0, 2) : contentHits },
        ],
        state: 'suggestions',
      },
      body,
      route: 'search-suggestions',
    },
    {
      answer: { ...relevance, items: eligible.slice(0, limit), total: 25 },
      body: { ...maximumBody, limit },
      page: 'first',
      route: listingRoute,
    },
    {
      answer: { ...relevance, items: eligible.slice(limit), total: 25 },
      body: { ...maximumBody, limit },
      page: 'last',
      route: listingRoute,
    },
    {
      answer: {
        groups: [
          { group: 'PRODUCTS', items: eligible.slice(0, mode === 'default' ? 5 : 24) },
          { group: 'CATEGORIES', items: [] },
          { group: 'CONTENT', items: [] },
        ],
        state: 'suggestions',
      },
      body: maximumBody,
      route: 'search-suggestions',
    },
    {
      answer: { ...relevance, items: conflicting, total: conflicting.length },
      body: {
        filters: { attributes: [attributeFilter(input.axis.attributeId, [input.axis.blueId])] },
        locale,
        query: discoveryAxisSku,
      },
      route: listingRoute,
    },
  ] as const satisfies { readonly length: typeof policyBoundsExchangeCount } & readonly unknown[];
};
const validCorpus = (input: Input, mode: Mode) => {
  const { catalog, limitCategoryIds, limitProductIds, projectionRevision } = input;
  const publications = input.content.limits;
  const owners = [
    ...limitProductIds,
    ...input.rankingProductIds,
    ...input.maximumProductIds,
    catalog.permitted,
    catalog.hidden,
  ];
  return (
    Schema.is(ModeSchema)(mode) &&
    servingRevision(projectionRevision) &&
    validAxisIds(input.axis, limitProductIds) &&
    distinct(input.maximumProductIds, discoveryMaximumCorpus.products.length) &&
    distinct(input.rankingProductIds, discoveryRankingCorpus.products.length) &&
    new Set(owners).size === owners.length &&
    distinct(limitProductIds, products.length) &&
    distinct(limitCategoryIds, categories.length) &&
    distinct(
      publications.map(({ contentId }) => contentId),
      content.length,
    ) &&
    Arr.makeEquivalence(Equivalence.String)(
      publications.map(({ useKey }) => useKey),
      content.map(({ useKey }) => useKey),
    )
  );
};
export const observeDiscoveryPolicyBounds = Effect.fn('Discovery.observePolicyBounds')(function* observePolicyBounds(
  input: Input,
  mode: Mode,
) {
  const { catalog, d24BaseUrl, limitCategoryIds, limitProductIds, projectionRevision } = input;
  const lane = projectionRevision.split(':')[0] ?? projectionRevision;
  const publications = input.content.limits;
  if (!validCorpus(input, mode)) {
    return yield* Effect.fail(new Error('D24 policy bounds: invalid publication or corpus'));
  }
  const secrets = [
    catalog.hidden,
    input.axis.redVariantId,
    input.axis.blueVariantId,
    catalog.hiddenVariant,
    catalog.permitted,
    catalog.permittedVariant,
    lane,
    intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
    ...Object.values(discoveryPrivateFacts),
    input.content.draftRevisionId,
    input.content.hidden.contentId,
    'Horní hrnek tajný',
    'Porcelánové šálky',
  ].map(normalize);
  const headerSecrets = [
    ...secrets,
    ...input.maximumProductIds,
    ...discoveryMaximumCorpus.products,
    ...input.rankingProductIds,
    ...discoveryRankingCorpus.products,
    ...limitProductIds,
    ...limitCategoryIds,
    ...products,
    ...categories,
    ...content.flatMap(({ title, useKey }) => [title, useKey]),
    ...publications.map(({ contentId }) => contentId),
  ].map(normalize);
  const exchange = policyExchange(d24BaseUrl, input.bearer, secrets, headerSecrets);
  const seen = issued.get(input) ?? new Set<string>();
  issued.set(input, seen);
  let cursor: string | undefined;
  for (const [index, question] of questions(input, mode).entries()) {
    const { answer, body: payload, route } = question;
    const page = 'page' in question ? question.page : undefined;
    const request = page === 'last' && cursor !== undefined ? { ...payload, cursor } : payload;
    const actual = yield* exchange(route, request, `D24 policy bounds ${mode} ${index} ${route}`);
    const failure = (reason: string) => new Error(`D24 policy bounds ${mode} ${index} ${route}: ${reason}`);
    if (page === 'first') {
      const listing = Option.getOrUndefined(decodeListing(actual));
      const next = listing?.state === 'results' ? listing.nextCursor : undefined;
      if (
        next === undefined ||
        !opaqueCursor.test(next) ||
        seen.has(next) ||
        secrets.some((secret) => normalize(next).includes(secret))
      ) {
        return yield* Effect.fail(failure('invalid continuation'));
      }
      cursor = next;
      seen.add(next);
    }
    const expected = page === 'first' ? { ...answer, nextCursor: cursor } : answer;
    if (!isDeepStrictEqual(actual, expected)) {
      return yield* Effect.fail(
        failure(`unexpected public answer: ${discoveryAnswerDifference(expected, actual, secrets)}`),
      );
    }
  }
  return yield* Effect.void;
});
