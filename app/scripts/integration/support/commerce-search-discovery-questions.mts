import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

type Catalog = Parameters<typeof verifyDiscoveryListing>[0];
interface Input {
  readonly bearer: Redacted.Redacted;
  readonly browseCategory: string;
  readonly catalog: Catalog;
  readonly d24BaseUrl: string;
  readonly projectionRevision: string;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryQuestionsProof'));
export type DiscoveryQuestionsProof = typeof Proof.Type;
const verified = new WeakMap<object, { readonly catalog: WeakRef<Catalog>; readonly revision: string }>();
export const isDiscoveryQuestionsProof = (proof: typeof Schema.Unknown.Type, catalog: Catalog, revision: string) => {
  const receipt = Schema.is(Proof)(proof) ? verified.get(proof) : undefined;
  return receipt?.catalog.deref() === catalog && receipt.revision === revision;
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
  ['blank', '   ', 'blank'],
  ['invalid', 'x'.repeat(201), 'invalid'],
  ['empty', 'zzqvnotfound', 'empty'],
] as const;
const cases = [
  ...queries.flatMap(([group, query, answer]) => routes.map((route) => ({ answer, group, query, route }))),
  { answer: 'browse', group: 'blank', query: null, route: 'product-searches' } as const,
];
type Question = (typeof cases)[number];
const count = (group: Question['group']) => cases.filter((question) => question.group === group).length;
export const discoveryQuestionCounts = Object.freeze({
  attributedGtin: count('attributedGtin'),
  blank: count('blank'),
  empty: count('empty'),
  invalid: count('invalid'),
  normalizedSku: count('normalizedSku'),
});

const expected = (catalog: Catalog, { answer, route }: Question, correlationId: string, includeTotal: boolean) => {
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
  const product = { name: facts.intent.permittedTitle, productId: catalog.permitted };
  const items = {
    browse: [{ ...product, matches: [{ filter: 'CATEGORY', kind: 'filter' }] }],
    empty: [],
    exactSku: [
      {
        ...product,
        exactTarget: { kind: 'variant', variantId: catalog.permittedVariant },
        matches: facts.exactSku.codeMatches,
      },
    ],
    packageGtin: [{ ...product, matches: facts.packageGtin.codeMatches }],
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
  const products = includeTotal || answer === 'browse' ? { items, total: items.length } : { items };
  const ready = { items: [], state: 'ready' };
  return route === 'searches'
    ? { categories: ready, content: ready, products, state: 'results' }
    : { ...products, sort: 'RELEVANCE', state: 'results' };
};

const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const invalid = () => new Error('D24: unexpected Guest discovery question response');
export const runDiscoveryQuestions = Effect.fnUntraced(
  function* questions(input: Input) {
    const { browseCategory, catalog, d24BaseUrl, projectionRevision } = input;
    const bearer = Redacted.value(input.bearer);
    const seen = new Set<string>();
    if (catalog.permitted === catalog.hidden || catalog.permittedVariant === catalog.hiddenVariant) {
      return yield* Effect.fail(invalid());
    }
    for (const question of cases) {
      const { query, route } = question;
      const sent = randomUUID();
      seen.add(sent);
      const body = yield* HttpBody.json({
        locale: facts.intent.languageTag,
        ...(query === null ? { filters: { categoryIds: [browseCategory] } } : { query }),
      });
      const response = yield* HttpClient.post(`${d24BaseUrl}/storefront/v1/${route}`, {
        body,
        headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent },
      });
      const payload = yield* response.json;
      const { headers, status } = response;
      const id = headers['x-correlation-id'];
      const problem = question.answer === 'invalid';
      const fields = Object.entries(headers).flat();
      if (
        status !== (problem ? 400 : 200) ||
        headers['content-type']?.split(';')[0] !== (problem ? 'application/problem+json' : 'application/json') ||
        headers['cache-control'] !== 'no-store' ||
        headers['set-cookie'] !== undefined ||
        headers['www-authenticate'] !== undefined ||
        !isCorrelation(id) ||
        seen.has(id.toLowerCase()) ||
        [bearer, catalog.hidden, catalog.hiddenVariant].some((value) =>
          fields.some((field) => field.toLowerCase().includes(value.toLowerCase())),
        ) ||
        (!isDeepStrictEqual(payload, expected(catalog, question, id, false)) &&
          !isDeepStrictEqual(payload, expected(catalog, question, id, true)))
      ) {
        return yield* Effect.fail(invalid());
      }
      seen.add(id.toLowerCase());
    }
    const proof = Proof.make(Object.freeze({}));
    verified.set(proof, { catalog: new WeakRef(catalog), revision: projectionRevision });
    return proof;
  },
  Effect.withTracerEnabled(false),
  Effect.mapError(invalid),
);
