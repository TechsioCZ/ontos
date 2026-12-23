import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { verifyDiscoveryCodeAttribution } from './commerce-search-discovery-code-evidence.mts';
import type { DiscoveryCodeSlice } from './commerce-search-discovery-code-evidence.mts';
import {
  discoveryAxisSku,
  discoveryDefaultGroupOrder,
  discoveryDualSku,
  discoveryExpectedFacts,
  discoveryFormerSku,
  discoveryLimitCorpus,
  discoveryOfferedSorts,
  discoveryUnavailableLink,
  discoveryVariantGtin,
} from './commerce-search-discovery-expected.mts';
import type { DiscoveryMaximumActivation } from './commerce-search-discovery-configuration.mts';
import { isDiscoveryPrivateFactsProof, runDiscoveryPrivateFacts } from './commerce-search-discovery-private-facts.mts';
import type { DiscoveryPrivateFactsProof } from './commerce-search-discovery-private-facts.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

type Catalog = Parameters<typeof verifyDiscoveryListing>[0];
interface Input extends Omit<DiscoveryCodeSlice, 'languageTag'> {
  readonly bearer: Redacted.Redacted;
  readonly browseCategory: string;
  readonly browseChild: string;
  readonly catalog: Catalog;
  readonly compositionRevision: string;
  readonly d24BaseUrl: string;
  readonly draftRevisionId: string;
  readonly dualVariantId: string;
  readonly gtinVariantId: string;
  readonly limitProductIds: readonly string[];
  readonly redVariantId: string;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryQuestionsProof'));
export type DiscoveryQuestionsProof = typeof Proof.Type;
interface QuestionFixture extends Pick<Input, 'gtinVariantId' | 'limitProductIds' | 'redVariantId'> {
  readonly dualProductId: string;
  readonly dualVariantId: string;
}
type Scope = Pick<
  Input,
  'compositionRevision' | 'draftRevisionId' | 'legalEntityId' | 'marketId' | 'storefrontAppId' | 'tenantId'
>;
const questionScope = ({
  compositionRevision,
  draftRevisionId,
  legalEntityId,
  marketId,
  storefrontAppId,
  tenantId,
}: Scope) => ({ compositionRevision, draftRevisionId, legalEntityId, marketId, storefrontAppId, tenantId });
const verified = new WeakMap<
  object,
  QuestionFixture & {
    readonly maximumProof: DiscoveryMaximumActivation | undefined;
    readonly privateFactsProof: DiscoveryPrivateFactsProof;
    readonly scope: Scope;
  } & Pick<Input, 'browseCategory' | 'browseChild'> & { readonly catalog: WeakRef<Catalog>; readonly revision: string }
>();
export const isDiscoveryQuestionsProof = (proof: typeof Schema.Unknown.Type, catalog: Catalog, revision: string) => {
  const receipt = Schema.is(Proof)(proof) ? verified.get(proof) : undefined;
  return receipt?.catalog.deref() === catalog && receipt.revision === revision;
};
export const isDiscoveryQuestionScope = (
  proof: DiscoveryQuestionsProof,
  scope: Scope,
  maximumProof?: DiscoveryMaximumActivation,
) => {
  const receipt = verified.get(proof);
  const catalog = receipt?.catalog.deref();
  return (
    receipt !== undefined &&
    catalog !== undefined &&
    receipt.maximumProof === maximumProof &&
    isDeepStrictEqual(receipt.scope, questionScope(scope)) &&
    isDiscoveryPrivateFactsProof(receipt.privateFactsProof, catalog, receipt.revision)
  );
};
export const isDiscoverySubtreeProof = (
  proof: DiscoveryQuestionsProof,
  catalog: Catalog,
  revision: string,
  browseCategory: string,
  browseChild: string,
  limitProductIds: readonly string[],
) => {
  const receipt = verified.get(proof);
  return (
    isDiscoveryQuestionsProof(proof, catalog, revision) &&
    receipt?.browseCategory === browseCategory &&
    receipt.browseChild === browseChild &&
    isDeepStrictEqual(receipt.limitProductIds, limitProductIds)
  );
};

export const isDiscoveryDualMatchProof = (
  proof: DiscoveryQuestionsProof,
  catalog: Catalog,
  revision: string,
  dualProductId: string,
  dualVariantId: string,
) => {
  const receipt = verified.get(proof);
  return (
    isDiscoveryQuestionsProof(proof, catalog, revision) &&
    receipt?.dualProductId === dualProductId &&
    receipt.dualVariantId === dualVariantId
  );
};

export const isDiscoveryRelevanceProof = (
  proof: DiscoveryQuestionsProof,
  catalog: Catalog,
  revision: string,
  limitProductIds: readonly string[],
  redVariantId: string,
  gtinVariantId: string,
) => {
  const receipt = verified.get(proof);
  return (
    isDiscoveryQuestionsProof(proof, catalog, revision) &&
    receipt?.redVariantId === redVariantId &&
    receipt.gtinVariantId === gtinVariantId &&
    isDeepStrictEqual(receipt.limitProductIds, limitProductIds)
  );
};

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const routes = ['product-searches', 'searches', 'search-suggestions'] as const;
const queries = [
  ['normalizedSku', '  NaTiVe-MuG-Cs-001  ', 'exactSku'],
  ['normalizedSku', 'NATIVEMUGCS001', 'empty'],
  ['normalizedSku', 'NATIVE-MUG-CS-1', 'empty'],
  ['normalizedSku', 'NATIVF-MUG-CS-001', 'empty'],
  ['attributedGtin', `  ${facts.packageGtin.query}  `, 'packageGtin'],
  ['attributedGtin', '4006381333948', 'empty'],
  ['attributedGtin', '4006381333932', 'empty'],
  ['historicalSku', discoveryFormerSku, 'formerSku'],
  ['blank', '   ', 'blank'],
  ['invalid', 'x'.repeat(201), 'invalid'],
  ['empty', 'zzqvnotfound', 'empty'],
] as const;
// The parent browse doubles as the explicit, non-blank browse control. Only the child has direct assignments.
const subtree = [
  { answer: 'browse', category: 'browseCategory', group: 'blank', query: null, route: routes[0] },
  { answer: 'browse', category: 'browseChild', group: 'subtree', query: null, route: routes[0] },
  {
    answer: 'empty',
    category: 'browseCategory',
    group: 'subtree',
    query: discoveryLimitCorpus.query,
    route: routes[0],
  },
] as const;
const cases = [
  ...queries.flatMap(([group, query, answer]) =>
    routes.map((route) => ({ answer, category: null, group, query, route })),
  ),
  ...subtree,
  ...routes.map(
    (route) => ({ answer: 'dualSku', category: null, group: 'dualMatch', query: discoveryDualSku, route }) as const,
  ),
  ...routes.map(
    (route) => ({ answer: 'dualTitle', category: null, group: 'dualMatch', query: 'MODRA', route }) as const,
  ),
  ...routes.map(
    (route) => ({ answer: 'redSku', category: null, group: 'relevance', query: discoveryAxisSku, route }) as const,
  ),
  ...routes.map(
    (route) =>
      ({ answer: 'variantGtin', category: null, group: 'relevance', query: discoveryVariantGtin, route }) as const,
  ),
];
export const discoveryQuestionCaseCount = cases.length;
type Question = (typeof cases)[number];
const count = (group: Question['group']) => cases.filter((question) => question.group === group).length;
export const discoveryQuestionCounts = Object.freeze({
  attributedGtin: count('attributedGtin'),
  blank: count('blank'),
  dualMatch: count('dualMatch'),
  empty: count('empty'),
  historicalSku: count('historicalSku'),
  invalid: count('invalid'),
  normalizedSku: count('normalizedSku'),
  relevance: count('relevance'),
  subtree: subtree.length,
});

const expected = (
  { browseCategory, browseChild, catalog }: Input,
  { dualProductId, dualVariantId, gtinVariantId, limitProductIds, redVariantId }: QuestionFixture,
  { answer, category, group, route }: Question,
  correlationId: string,
  alternate: boolean,
) => {
  if (answer === 'invalid') {
    const entry = storefrontProblemCatalogue.REQUEST_INVALID;
    return {
      _tag: 'StorefrontInvalidRequestProblem',
      code: 'REQUEST_INVALID',
      correlationId,
      detail: entry.csCZ,
      messageKey: entry.messageKey,
      severity: 'error',
      status: 400,
      title: 'request invalid',
      type: 'https://ontos.dev/problems/commerce-storefront/request-invalid',
    };
  }
  if (answer === 'blank') {
    return { state: 'empty_query' };
  }
  const product = { link: discoveryUnavailableLink, name: facts.intent.permittedTitle, productId: catalog.permitted };
  const dual = { link: discoveryUnavailableLink, name: discoveryLimitCorpus.products[1], productId: dualProductId };
  const title = { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' };
  const ranked = (code: 'SKU' | 'GTIN', index: 4 | 5, variantId: string) => [
    {
      exactTarget: { kind: 'variant', variantId },
      link: discoveryUnavailableLink,
      matches: [{ code, historical: false, kind: 'code' }],
      name: discoveryLimitCorpus.products[index],
      productId: limitProductIds[index],
    },
    {
      link: discoveryUnavailableLink,
      matches: [{ field: 'PRODUCT_DESCRIPTION', kind: 'text', mechanism: 'DIRECT' }],
      name: discoveryLimitCorpus.products[3],
      productId: limitProductIds[3],
    },
  ];
  const items = {
    // A filter constrains membership. Search only discloses witnessed text and code matches.
    browse: [{ ...product, matches: [] }],
    dualSku: [
      {
        ...dual,
        exactTarget: { kind: 'variant', variantId: dualVariantId },
        matches: [title, { code: 'SKU', historical: false, kind: 'code' }],
      },
    ],
    dualTitle: [{ ...dual, matches: [title] }],
    empty: [],
    exactSku: [
      {
        ...product,
        exactTarget: { kind: 'variant', variantId: catalog.permittedVariant },
        matches: facts.exactSku.codeMatches,
      },
    ],
    formerSku: [{ ...product, matches: [{ code: 'SKU', historical: true, kind: 'code' }] }],
    packageGtin: [{ ...product, matches: facts.packageGtin.codeMatches }],
    redSku: ranked('SKU', 5, redVariantId),
    variantGtin: ranked('GTIN', 4, gtinVariantId),
  }[answer];
  if (route === 'search-suggestions') {
    return {
      groups: [
        { group: 'PRODUCTS', items },
        { group: 'CATEGORIES', items: [] },
        { group: 'CONTENT', items: [] },
      ],
      state: 'suggestions',
    };
  }
  if (answer === 'browse') {
    // Core breaks equal counts by opaque term digest. Accept only the two exact permutations.
    const ids = alternate ? [browseCategory, browseChild] : [browseChild, browseCategory];
    const values = ids.map((categoryId) => ({ count: 1, value: { categoryId, kind: 'category' } }));
    return {
      facets: { items: [{ key: { kind: 'category' }, kind: 'values', values }], state: 'ready' },
      items,
      sort: 'RELEVANCE',
      sorts: discoveryOfferedSorts,
      state: 'results',
      total: 1,
    };
  }
  const products =
    alternate || category !== null || group === 'dualMatch' || group === 'relevance'
      ? { items, total: items.length }
      : { items };
  const ready = { items: [], state: 'ready' };
  return route === 'searches'
    ? { categories: ready, content: ready, groupOrder: discoveryDefaultGroupOrder, products, state: 'results' }
    : { ...products, sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' };
};

const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const isCanonicalId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const questionBody = ({ category, query }: Question, input: Input) => {
  const locale = facts.intent.languageTag;
  if (category === null) {
    return { locale, query };
  }
  const filters = { categoryIds: [input[category]] };
  return query === null ? { facets: true, filters, locale } : { filters, locale, query };
};
const questionFixture = ({
  browseCategory,
  browseChild,
  catalog,
  dualVariantId,
  gtinVariantId,
  limitProductIds,
  redVariantId,
}: Input): QuestionFixture | undefined => {
  const catalogIds = new Set(Object.values(catalog));
  const [, dualProductId] = limitProductIds;
  const identities = [...limitProductIds, dualVariantId, gtinVariantId, redVariantId, browseCategory, browseChild];
  if (
    catalog.permitted === catalog.hidden ||
    catalog.permittedVariant === catalog.hiddenVariant ||
    limitProductIds.length !== discoveryLimitCorpus.products.length ||
    dualProductId === undefined ||
    new Set(identities).size !== identities.length ||
    identities.some((id) => !isCanonicalId(id) || catalogIds.has(id))
  ) {
    return undefined;
  }
  return { dualProductId, dualVariantId, gtinVariantId, limitProductIds: [...limitProductIds], redVariantId };
};
export const runDiscoveryQuestions = Effect.fnUntraced(function* questions(
  input: Input,
  maximumProof?: DiscoveryMaximumActivation,
) {
  const scope = questionScope(input);
  const { browseCategory, browseChild, catalog, d24BaseUrl, projectionRevision } = input;
  const credential = input.bearer;
  const bearer = Redacted.value(credential);
  const seen = new Set<string>();
  const fixture = questionFixture(input);
  if (fixture === undefined) {
    return yield* Effect.fail(new Error('D24 Guest questions: invalid fixture identities'));
  }
  // The Guest wire withholds the original Variant. Prove it at the serving generation around these reads.
  const history = verifyDiscoveryCodeAttribution({
    ...input,
    formerSku: discoveryFormerSku,
    kind: 'sku',
    languageTag: facts.intent.languageTag,
    productId: catalog.permitted,
    variantId: catalog.permittedVariant,
  });
  yield* history;
  for (const [index, question] of cases.entries()) {
    const { group, route } = question;
    const invalid = (reason: string) => new Error(`D24 Guest ${group} #${index + 1} ${route}: ${reason}`);
    const sent = randomUUID();
    seen.add(sent);
    const body = yield* HttpBody.json(questionBody(question, input)).pipe(
      Effect.mapError(() => invalid('request encoding failed')),
    );
    const response = yield* HttpClient.post(`${d24BaseUrl}/storefront/v1/${route}`, {
      body,
      headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent },
    }).pipe(Effect.mapError(() => invalid('transport failure')));
    const { headers, status } = response;
    const id = headers['x-correlation-id'];
    const problem = question.answer === 'invalid';
    const expectedStatus = problem ? 400 : 200;
    if (status !== expectedStatus) {
      return yield* Effect.fail(invalid(`expected HTTP ${expectedStatus}, received HTTP ${status}`));
    }
    const fields = Object.entries(headers).flat();
    if (
      headers['content-type']?.split(';')[0] !== (problem ? 'application/problem+json' : 'application/json') ||
      headers['cache-control'] !== 'no-store' ||
      headers['set-cookie'] !== undefined ||
      headers['www-authenticate'] !== undefined ||
      !isCorrelation(id) ||
      seen.has(id.toLowerCase()) ||
      [bearer, catalog.hidden, catalog.hiddenVariant].some((value) =>
        fields.some((field) => field.toLowerCase().includes(value.toLowerCase())),
      )
    ) {
      return yield* Effect.fail(invalid('invalid response headers'));
    }
    const payload = yield* response.json.pipe(Effect.mapError(() => invalid('invalid JSON')));
    if (
      !isDeepStrictEqual(payload, expected(input, fixture, question, id, false)) &&
      !isDeepStrictEqual(payload, expected(input, fixture, question, id, true))
    ) {
      return yield* Effect.fail(invalid('body mismatch'));
    }
    seen.add(id.toLowerCase());
  }
  yield* history;
  const privateFactsProof = yield* runDiscoveryPrivateFacts({
    bearer: credential,
    catalog,
    d24BaseUrl,
    draftRevisionId: scope.draftRevisionId,
    projectionRevision,
  });
  const proof = Proof.make(Object.freeze({}));
  verified.set(proof, {
    ...fixture,
    browseCategory,
    browseChild,
    catalog: new WeakRef(catalog),
    maximumProof,
    privateFactsProof,
    revision: projectionRevision,
    scope,
  });
  return { privateFactsProof, questionsProof: proof };
}, Effect.withTracerEnabled(false));
