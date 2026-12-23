import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import {
  observeRecoveredLexical,
  startDiscoveryLexical,
} from '../../integration/support/commerce-search-discovery-lexical.mts';
import { offlineLink } from './commerce-search-discovery-retail.spec.mts';
import { groupFixture } from './commerce-search-discovery-groups.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';
import { discoveryOfferedSorts } from '../../integration/support/commerce-search-discovery-expected.mts';

const { catalog, limitProductIds } = groupFixture;
const text = (field: string, mechanism = 'DIRECT') => ({ field, kind: 'text', mechanism });
const title = text('PRODUCT_TITLE');
const description = text('PRODUCT_DESCRIPTION');
const morphology = text(description.field, 'MORPHOLOGY');
const typo = text(title.field, 'TYPO');
const cs = (query: string, ...matches: (typeof title)[]) => ({
  items: matches.length
    ? [{ link: offlineLink, matches, name: 'Kameninová sada zelená - držák', productId: limitProductIds[3] }]
    : [],
  locale: 'cs-CZ',
  query,
});
const en = (query: string, ...matches: (typeof title)[]) => ({
  items: matches.length
    ? [
        {
          link: offlineLink,
          matches,
          name: query === 'mug' ? 'Highland mug - visible' : 'Stoneware set yellow - phone',
          productId: query === 'mug' ? catalog.permitted : limitProductIds[4],
        },
      ]
    : [],
  locale: 'en-US',
  query,
});
const before = [cs('TV držák'), en('golden')];
const questions = [
  ...before,
  cs('drzak', title),
  cs('sten drzak', text(description.field, 'PREFIX'), title),
  cs('zidlemi', morphology),
  cs('detskeho stolu', morphology),
  cs('TV držák', text(description.field, 'SYNONYM'), title),
  cs('drzaj', typo),
  cs('sten drzak neexistujici'),
  cs('ten'),
  cs('lampa', description),
  cs('lampicka'),
  cs('dxzaj'),
  cs('televizxr'),
  cs('yellow', description),
  cs('golden'),
  en('phone', title),
  en('phnoe', typo),
  en('yellow', title),
  en('golden', text(title.field, 'SYNONYM')),
  en('mug', title),
  en('mugs'),
  en('drzak'),
  en('zidlemi'),
  en('TV držák'),
];
const routes = ['product-searches', 'searches', 'search-suggestions'];
const answer = (route: string, items: (typeof questions)[number]['items'], active: boolean): Reply['body'] => {
  const products = { items, total: items.length };
  if (route === 'product-searches') {
    return { ...products, sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' };
  }
  if (route === 'searches') {
    const section: Schema.Json = active ? { state: 'disabled' } : { items: [], state: 'ready' };
    return {
      categories: section,
      content: section,
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products,
      state: 'results',
    };
  }
  const group = { group: 'PRODUCTS', items };
  return {
    groups: active ? [group] : [group, { group: 'CATEGORIES', items: [] }, { group: 'CONTENT', items: [] }],
    state: 'suggestions',
  };
};
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
type Input = Omit<Parameters<typeof startDiscoveryLexical>[0], 'bearer' | 'd24BaseUrl'> &
  Parameters<Effect.Success<ReturnType<typeof startDiscoveryLexical>>>[0];
type Change = (index: number, reply: Reply) => Reply;
const wire = (
  expectedQuestions: typeof questions,
  inactiveCount: number,
  change: Change = (_index, reply) => reply,
) => {
  const seen = new Set<string>();
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const index = seen.size;
      const ordinal = Math.floor(index / routes.length);
      const question = expectedQuestions[ordinal];
      const route = routes[index % routes.length];
      if (question === undefined || route === undefined) {
        return yield* Effect.die('Repeated lexical question');
      }
      expect(url.href).toBe(`https://storefront.invalid/storefront/v1/${route}`);
      expect(request.method).toBe('POST');
      expect(request.headers['authorization']).toBe('Bearer offline-category-bearer');
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      const id = request.headers['x-correlation-id'] ?? '';
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(id)).toBe(true);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      const payload = yield* Match.value(request.body).pipe(
        Match.tag('Uint8Array', (encoded) => Effect.succeed(decode(new TextDecoder().decode(encoded.body)))),
        Match.orElse(() => Effect.die('Expected JSON lexical question')),
      );
      const { items, ...expected } = question;
      expect(payload).toStrictEqual(expected);
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() });
      const reply = change(index, {
        body: answer(route, items, ordinal >= inactiveCount),
        headers,
        status: 200,
      });
      return HttpClientResponse.fromWeb(
        request,
        Response.json(reply.body, { headers: reply.headers, status: reply.status }),
      );
    }),
  );
  return { provide: Effect.provideService(HttpClient.HttpClient, client), seen };
};
export const runLexical = Effect.fnUntraced(function* runLexical(input: Input, change?: Change) {
  const { provide, seen } = wire(questions, before.length, change);
  const { configurationProof, productsOnlyProof, ...start } = input;
  const finish = yield* startDiscoveryLexical({
    ...start,
    bearer: groupFixture.bearer,
    d24BaseUrl: groupFixture.d24BaseUrl,
  }).pipe(provide);
  expect(seen.size).toBe(before.length * routes.length);
  const proof = yield* finish({ configurationProof, productsOnlyProof }).pipe(provide);
  expect(seen.size).toBe(questions.length * routes.length);
  return proof;
});

const recoveredQuestions = [
  cs('hrnek'),
  en('mug'),
  cs('NATIVE-MUG-CS-001'),
  en('NATIVE-MUG-CS-001'),
  cs('TV držák', text(description.field, 'SYNONYM'), title),
  cs('zidlemi', morphology),
  en('golden', text(title.field, 'SYNONYM')),
];
export const recoveredWire = (change?: Change) => wire(recoveredQuestions, 0, change);
type RecoveredInput = Pick<Input, 'catalog' | 'limitProductIds'> & {
  readonly recoveredEnglishRevision: string;
  readonly recoveredRevision: string;
};
export const runRecoveredLexical = Effect.fnUntraced(function* runRecoveredLexical(
  input: RecoveredInput,
  change?: Change,
) {
  const { provide, seen } = recoveredWire(change);
  const result = yield* observeRecoveredLexical({
    bearer: groupFixture.bearer,
    catalog: input.catalog,
    d24BaseUrl: groupFixture.d24BaseUrl,
    englishProjectionRevision: input.recoveredEnglishRevision,
    limitProductIds: input.limitProductIds,
    projectionRevision: input.recoveredRevision,
  }).pipe(provide);
  expect(seen.size).toBe(21);
  return result;
});
