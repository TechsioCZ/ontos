import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';

import { isDiscoveryActivationFor, isDiscoveryRefusedPolicyProof } from './commerce-search-discovery-configuration.mts';
import type {
  DiscoveryConfigurationProof,
  DiscoveryRefusedPolicyProof,
} from './commerce-search-discovery-configuration.mts';
import { verifyDiscoveryContentDetails } from './commerce-search-discovery-content-detail.mts';
import type { seedDiscoveryContent } from './commerce-search-discovery-content.mts';
import {
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryPrivateFacts,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const categoryQuery = 'Porcelánové';
const { query: limitQuery } = discoveryLimitCorpus;
const locale = facts.intent.languageTag;
interface GroupsInput {
  readonly bearer: Redacted.Redacted;
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly content: Effect.Success<ReturnType<typeof seedDiscoveryContent>>;
  readonly d24BaseUrl: string;
  readonly hiddenCategory: string;
  readonly limitCategoryIds: readonly string[];
  readonly limitProductIds: readonly string[];
  readonly permittedCategory: string;
  readonly projectionRevision: string;
}

const strict = { onExcessProperty: 'error' } as const;
const full = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const suggestions = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), strict);
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const transportFailure = () => new Error('D24 groups: transport failure');

type GroupAnswer = typeof StorefrontSearchResultsSchema.Type | typeof StorefrontSearchSuggestionsSchema.Type;

type Catalog = GroupsInput['catalog'];
const GroupsProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryGroupsProof'));
const ProductsOnlyProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryProductsOnlyProof'));
export type DiscoveryGroupsProof = typeof GroupsProof.Type;
export type DiscoveryProductsOnlyProof = typeof ProductsOnlyProof.Type;
interface ActivationControls {
  readonly configurationProof: DiscoveryConfigurationProof;
  readonly groupsProof: DiscoveryGroupsProof;
}
const corpusOf = (input: GroupsInput) => ({
  limitCategoryIds: [...input.limitCategoryIds],
  limitProductIds: [...input.limitProductIds],
  permittedCategory: input.permittedCategory,
  publications: [input.content.page, input.content.article, ...input.content.limits].map(({ contentId, useKey }) => ({
    contentId,
    useKey,
  })),
});
interface GroupObservation {
  readonly catalog: WeakRef<Catalog>;
  readonly corpus: ReturnType<typeof corpusOf>;
  readonly membership: readonly (readonly string[])[];
  readonly projectionRevision: string;
}
const enabled = new WeakMap<object, GroupObservation>();
const productsOnly = new WeakMap<
  object,
  GroupObservation & ActivationControls & { readonly answers: readonly GroupAnswer[] }
>();

const samePublication = (observation: GroupObservation | undefined, catalog: Catalog, revision: string) =>
  observation?.catalog.deref() === catalog && observation.projectionRevision === revision;
export const isDiscoveryGroupsProof = (proof: typeof Schema.Unknown.Type, catalog: Catalog, revision: string) =>
  Schema.is(GroupsProof)(proof) && samePublication(enabled.get(proof), catalog, revision);
export const isDiscoveryGroupPage = (proof: DiscoveryGroupsProof, page: GroupsInput['content']['page']) => {
  const selected = enabled.get(proof)?.corpus.publications[0];
  return selected?.contentId === page.contentId && selected.useKey === page.useKey;
};
export const isDiscoveryProductsOnlyProof = (proof: typeof Schema.Unknown.Type, catalog: Catalog, revision: string) =>
  Schema.is(ProductsOnlyProof)(proof) && samePublication(productsOnly.get(proof), catalog, revision);

const readSuggestions = (answer: typeof StorefrontSearchSuggestionsSchema.Type, onlyProducts: boolean) => {
  const [products, categories, content, extra] = answer.groups;
  if (onlyProducts) {
    return products?.group === 'PRODUCTS' && categories === undefined
      ? { categories: [], content: [], products: products.items }
      : null;
  }
  if (
    products?.group !== 'PRODUCTS' ||
    categories?.group !== 'CATEGORIES' ||
    content?.group !== 'CONTENT' ||
    extra !== undefined
  ) {
    return null;
  }
  return { categories: categories.items, content: content.items, products: products.items };
};

const readGroups = (answer: GroupAnswer, onlyProducts: boolean) => {
  if (answer.state === 'results') {
    const { categories, content, products } = answer;
    if (
      products.nextCursor !== undefined ||
      (products.total !== undefined && products.total !== products.items.length)
    ) {
      return null;
    }
    if (onlyProducts) {
      return categories.state === 'disabled' && content.state === 'disabled'
        ? { categories: [], content: [], products: products.items }
        : null;
    }
    if (categories.state !== 'ready' || content.state !== 'ready') {
      return null;
    }
    return { categories: categories.items, content: content.items, products: products.items };
  }
  return readSuggestions(answer, onlyProducts);
};

type Groups = NonNullable<ReturnType<typeof readGroups>>;
const directTitle = (product: Groups['products'][number]) =>
  product.exactTarget === undefined &&
  isDeepStrictEqual(product.matches, [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }]);
// A short suggestion list alone cannot distinguish a real bound from an exhausted group.
const completeLimitGroups = (input: GroupsInput, groups: Groups, onlyProducts: boolean) => {
  const { categories, content, products } = groups;
  const expected = discoveryLimitCorpus;
  if (
    new Set([...input.limitProductIds, input.catalog.permitted, input.catalog.hidden]).size !==
      expected.products.length + 2 ||
    products.length !== expected.products.length ||
    expected.products.length !== input.limitProductIds.length ||
    !expected.products.every((name, index) =>
      products.some(
        (product) =>
          product.productId === input.limitProductIds[index] && product.name === name && directTitle(product),
      ),
    )
  ) {
    return false;
  }
  if (onlyProducts) {
    return categories.length === 0 && content.length === 0;
  }
  return (
    new Set(input.limitCategoryIds).size === expected.categories.length &&
    new Set(input.content.limits.map(({ contentId }) => contentId)).size === expected.content.length &&
    categories.length === expected.categories.length &&
    expected.categories.length === input.limitCategoryIds.length &&
    expected.categories.every((name, index) =>
      categories.some((hit) => hit.categoryId === input.limitCategoryIds[index] && hit.name === name),
    ) &&
    content.length === expected.content.length &&
    expected.content.length === input.content.limits.length &&
    expected.content.every(({ title, useKey }, index) =>
      content.some(
        (hit) =>
          hit.contentId === input.content.limits[index]?.contentId &&
          hit.name === title &&
          hit.language === locale &&
          hit.useKey === useKey,
      ),
    )
  );
};

const expectedGroups = (input: GroupsInput, query: string, groups: Groups, onlyProducts: boolean) => {
  const { categories, content, products } = groups;
  if (query === limitQuery) {
    return completeLimitGroups(input, groups, onlyProducts);
  }
  if (query === discoveryPrivateFacts.privateAttribute) {
    return isDeepStrictEqual(groups, { categories: [], content: [], products: [] });
  }
  if (query === categoryQuery) {
    if (onlyProducts) {
      return products.length === 0;
    }
    const [category] = categories;
    return (
      products.length === 0 &&
      content.length === 0 &&
      categories.length === 1 &&
      category?.categoryId === input.permittedCategory &&
      category.name === 'Porcelánové hrnky'
    );
  }
  const [product] = products;
  const publications = onlyProducts
    ? []
    : ([
        [input.content.page, 'Horní hrnek průvodce'],
        [input.content.article, 'Horní hrnek novinky'],
      ] as const);
  return (
    products.length === 1 &&
    product?.productId === input.catalog.permitted &&
    product.name === facts.intent.permittedTitle &&
    directTitle(product) &&
    categories.length === 0 &&
    content.length === publications.length &&
    publications.every(([unit, title]) =>
      content.some(
        (hit) =>
          hit.contentId === unit.contentId &&
          hit.useKey === unit.useKey &&
          hit.name === title &&
          hit.language === locale,
      ),
    )
  );
};

const probeLabels = new Map<string, string>([
  [categoryQuery, 'category'],
  [facts.title.query, 'title'],
  [limitQuery, 'limits'],
]);

const validGroupHeaders = (headers: Readonly<Record<string, string>>, correlation: string) => {
  const received = headers['x-correlation-id'];
  return (
    headers['content-type']?.split(';')[0] === 'application/json' &&
    headers['cache-control'] === 'no-store' &&
    headers['set-cookie'] === undefined &&
    isCorrelation(received) &&
    received !== correlation
  );
};

const ask = Effect.fnUntraced(function* ask(
  input: GroupsInput,
  query: string,
  onlyProducts: boolean,
  route: 'searches' | 'search-suggestions',
) {
  const correlation = randomUUID();
  const bearer = Redacted.value(input.bearer);
  const response = yield* HttpBody.json({ locale, query }).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
        body,
        headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': correlation },
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.mapError(transportFailure),
  );
  const body = yield* response.text.pipe(Effect.mapError(transportFailure));
  const { headers, status } = response;
  if (status !== 200 || !validGroupHeaders(headers, correlation)) {
    return yield* Effect.fail(new Error(`D24 ${route}: invalid group response`));
  }
  const answer = route === 'searches' ? Option.getOrUndefined(full(body)) : Option.getOrUndefined(suggestions(body));
  if (answer === undefined) {
    return yield* Effect.fail(new Error(`D24 ${route}: invalid group contract`));
  }
  const normalized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject))(answer).pipe(
    Effect.mapError(() => new Error('D24 groups: invalid answer')),
  );
  const fields = [body, normalized, ...Object.keys(headers), ...Object.values(headers)];
  if (
    [
      bearer,
      ...(onlyProducts
        ? [
            ...input.limitCategoryIds,
            ...discoveryLimitCorpus.categories,
            ...input.content.limits.flatMap(({ contentId, useKey }) => [contentId, useKey]),
            ...discoveryLimitCorpus.content.map(({ title }) => title),
            input.permittedCategory,
            'Porcelánové hrnky',
            input.content.page.contentId,
            input.content.article.contentId,
            input.content.page.useKey,
            input.content.article.useKey,
            'Horní hrnek průvodce',
            'Horní hrnek novinky',
          ]
        : []),
      input.hiddenCategory,
      'Porcelánové šálky',
      input.catalog.hidden,
      input.catalog.hiddenVariant,
      facts.intent.hiddenTitle,
      input.content.draftRevisionId,
      ...Object.values(discoveryPrivateFacts),
      input.content.hidden.contentId,
      'Horní hrnek tajný',
    ].some((value) =>
      fields.some((field) => field.normalize('NFC').toLowerCase().includes(value.normalize('NFC').toLowerCase())),
    )
  ) {
    return yield* Effect.fail(new Error(`D24 ${route}: private data in public response`));
  }
  const groups = readGroups(answer, onlyProducts);
  const probe = probeLabels.get(query) ?? 'private';
  const context = `D24 ${route} ${onlyProducts ? 'products-only' : 'enabled'} ${probe}`;
  if (groups === null) {
    return yield* Effect.fail(new Error(`${context}: unexpected group state or pagination`));
  }
  if (
    [...groups.products, ...groups.categories, ...groups.content].some(
      (hit) => !isDeepStrictEqual(hit.link, discoveryUnavailableLink),
    )
  ) {
    return yield* Effect.fail(new Error(`${context}: unexpected search link`));
  }
  if (
    answer.state === 'results' &&
    query === limitQuery &&
    answer.products.total !== discoveryLimitCorpus.products.length
  ) {
    return yield* Effect.fail(new Error(`${context}: missing or incorrect Product total`));
  }
  if (route === 'searches' && !expectedGroups(input, query, groups, onlyProducts)) {
    return yield* Effect.fail(new Error(`${context}: unexpected group membership`));
  }
  return { answer, groups };
});

const observe = Effect.fnUntraced(function* observe(input: GroupsInput, onlyProducts: boolean) {
  const answers: GroupAnswer[] = [];
  const membership: string[][] = [];
  const corpus = corpusOf(input);
  const queries = [categoryQuery, facts.title.query, limitQuery];
  if (onlyProducts) {
    queries.push(discoveryPrivateFacts.privateAttribute);
  }
  for (const query of queries) {
    const { answer: fullAnswer, groups: results } = yield* ask(input, query, onlyProducts, 'searches');
    const { answer: suggestedAnswer, groups: suggested } = yield* ask(input, query, onlyProducts, 'search-suggestions');
    answers.push(fullAnswer, suggestedAnswer);
    if (query !== discoveryPrivateFacts.privateAttribute) {
      membership.push(results.products.map(({ productId }) => productId));
    }
    if (
      !isDeepStrictEqual(suggested, {
        categories: results.categories.slice(0, 2),
        content: results.content.slice(0, 2),
        products: results.products.slice(0, onlyProducts ? 1 : 5),
      })
    ) {
      return yield* Effect.fail(new Error('D24 groups: suggestions do not match the bounded Full Search groups'));
    }
    if (query === facts.title.query && !onlyProducts) {
      yield* verifyDiscoveryContentDetails({ ...input, hits: results.content });
    }
  }
  return {
    answers,
    catalog: new WeakRef(input.catalog),
    corpus,
    membership,
    projectionRevision: input.projectionRevision,
  };
});

/** A published page without a Current selection and a labelled Category without display grants stay hidden. */
export const runDiscoveryGroups = Effect.fn('Discovery.runGroups')(function* runGroups(input: GroupsInput) {
  const observation = yield* observe(input, false);
  const proof = GroupsProof.make(Object.freeze({}));
  enabled.set(proof, observation);
  return proof;
});

type MembershipInput = Pick<GroupsInput, 'catalog' | 'projectionRevision' | 'limitProductIds'> & ActivationControls;
const enabledFor = (input: MembershipInput) => {
  const before = enabled.get(input.groupsProof);
  return before !== undefined &&
    samePublication(before, input.catalog, input.projectionRevision) &&
    isDiscoveryActivationFor(input.configurationProof, input.groupsProof) &&
    isDeepStrictEqual(before.corpus.limitProductIds, input.limitProductIds)
    ? before
    : undefined;
};
const sameMembership = (before: GroupObservation, after: GroupObservation) =>
  isDeepStrictEqual(before.corpus, after.corpus) && isDeepStrictEqual(before.membership, after.membership);

export const isDiscoveryMembershipProof = (input: MembershipInput & PolicyControls) => {
  const before = enabledFor(input);
  const after = productsOnly.get(input.productsOnlyProof);
  return (
    before !== undefined &&
    after !== undefined &&
    after.groupsProof === input.groupsProof &&
    after.configurationProof === input.configurationProof &&
    samePublication(after, input.catalog, input.projectionRevision) &&
    sameMembership(before, after)
  );
};

export const runDiscoveryProductsOnly = Effect.fn('Discovery.runProductsOnly')(function* runProductsOnly(
  input: GroupsInput & ActivationControls,
) {
  const { configurationProof, groupsProof } = input;
  const before = enabledFor(input);
  if (before === undefined || !isDeepStrictEqual(before.corpus, corpusOf(input))) {
    return yield* Effect.fail(new Error('D24 groups: missing enabled corpus or paired activation'));
  }
  const observation = yield* observe(input, true);
  if (!sameMembership(before, observation)) {
    return yield* Effect.fail(new Error('D24 groups: ordered Product membership changed after activation'));
  }
  const proof = ProductsOnlyProof.make(Object.freeze({}));
  productsOnly.set(proof, { ...observation, configurationProof, groupsProof });
  return proof;
});

const PolicyIsolationProof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryPolicyIsolationProof'));
export type DiscoveryPolicyIsolationProof = typeof PolicyIsolationProof.Type;
interface PolicyControls {
  readonly configurationProof: DiscoveryConfigurationProof;
  readonly productsOnlyProof: DiscoveryProductsOnlyProof;
}
const isolated = new WeakMap<object, PolicyControls>();
export const isDiscoveryPolicyIsolationProof = (proof: typeof Schema.Unknown.Type, controls: PolicyControls) => {
  const verified = Schema.is(PolicyIsolationProof)(proof) ? isolated.get(proof) : undefined;
  return (
    verified?.configurationProof === controls.configurationProof &&
    verified.productsOnlyProof === controls.productsOnlyProof
  );
};

/** A blocked draft is not enough: the current storefront must return the very same ordered answers and totals. */
export const verifyDiscoveryPolicyIsolation = Effect.fn('Discovery.verifyPolicyIsolation')(
  function* verifyPolicyIsolation(
    input: GroupsInput & PolicyControls & { readonly refusedPolicyProof: DiscoveryRefusedPolicyProof },
  ) {
    const { configurationProof, productsOnlyProof, refusedPolicyProof } = input;
    const before = productsOnly.get(productsOnlyProof);
    if (
      before === undefined ||
      before.configurationProof !== configurationProof ||
      !samePublication(before, input.catalog, input.projectionRevision) ||
      !isDiscoveryRefusedPolicyProof(refusedPolicyProof, configurationProof)
    ) {
      return yield* Effect.fail(new Error('D24: missing active policy or rejection control'));
    }
    const after = yield* observe(input, true);
    if (!isDeepStrictEqual(before.answers, after.answers)) {
      return yield* Effect.fail(new Error('D24: Guest answers changed after a rejected private field'));
    }
    const proof = PolicyIsolationProof.make(Object.freeze({}));
    isolated.set(proof, { configurationProof, productsOnlyProof });
    return proof;
  },
);
