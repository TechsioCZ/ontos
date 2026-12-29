import { randomUUID } from 'node:crypto';

import { PgClient } from '@effect/sql-pg';
import { Effect, Match, Redacted, Schema, Stream } from 'effect';
import { Base64 } from 'effect/encoding';
import { Statement } from 'effect/sql';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';
import { expect } from 'effect-rstest';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryOfferedSorts,
} from '../../integration/support/commerce-search-discovery-expected.mts';
import { runDiscoveryPackage } from '../../integration/support/commerce-search-discovery-code-evidence.mts';
import {
  makeDiscoveryMetricClient,
  startDiscoveryGuest,
} from '../../integration/support/commerce-search-discovery-guest.mts';
import {
  openDiscoveryMetrics,
  readDiscoveryGuest,
  runDiscoveryRetail,
} from '../../integration/support/commerce-search-discovery-retail.mts';

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
export const catalog = {
  hidden: randomUUID(),
  hiddenVariant: randomUUID(),
  permitted: randomUUID(),
  permittedVariant: randomUUID(),
};
const storefrontToken = 'offline-storefront';
const storefront = { bearer: Redacted.make(storefrontToken), d24BaseUrl: 'https://edge.invalid/edge-api' };
export const initialToken = 'offline-before-enrollment';
const machine = { principalId: randomUUID(), secret: Redacted.make('offline-machine-key') };
const shellBaseUrl = 'https://shell.invalid/shell-super-app-api';
const cccBaseUrl = 'https://context.invalid/context-api';
export const offlinePassword = 'offline-password';
export const retail = {
  authBindingId: randomUUID(),
  bindingId: randomUUID(),
  email: 'customer@example.invalid',
  partyId: randomUUID(),
  password: Redacted.make(offlinePassword),
  principalId: randomUUID(),
  profileId: randomUUID(),
  trustedOrigin: 'https://shop.invalid',
};
export const privateCatalogIds = {
  deniedProductId: randomUUID(),
  deniedVariantId: randomUUID(),
  dualVariantId: randomUUID(),
};
export const retailMarketId = randomUUID();
export const limitProductIds = [
  randomUUID(),
  randomUUID(),
  randomUUID(),
  randomUUID(),
  randomUUID(),
  randomUUID(),
] as const;
export const cookie = 'commerce-portal.session_token=opaque%2Bvalue%3D';
export const revokedTitle = 'revoked:title';
export const offlineLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
export const title = {
  link: offlineLink,
  matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
  name: facts.intent.permittedTitle,
  productId: catalog.permitted,
};
export const exactSku = {
  ...title,
  exactTarget: { kind: 'variant', variantId: catalog.permittedVariant },
  matches: [{ code: 'SKU', historical: false, kind: 'code' }],
};
const packageGtin = { ...title, matches: [{ code: 'GTIN', historical: false, kind: 'code' }] };
export const page = (item: Schema.JsonObject) => ({
  items: [item],
  sort: 'RELEVANCE',
  sorts: discoveryOfferedSorts,
  state: 'results',
});
const subjectNames = [
  'Kameninová sada bílá',
  'Kameninová sada modrá',
  'Kameninová sada černá',
  'Kameninová sada zelená - držák',
  'Kameninová sada žlutá',
  'Kameninová sada červená',
] as const;
export const subjectPage = (signed: boolean) => {
  const order = signed ? ([0, 2, 5, 3, 4] as const) : ([0, 2, 5, 1, 3, 4] as const);
  return {
    items: order.map((index) => ({ ...title, name: subjectNames[index], productId: limitProductIds[index] })),
    sort: 'TITLE_ASC',
    sorts: discoveryOfferedSorts,
    state: 'results',
    total: signed ? 5 : 6,
  };
};
const firstRetailPage = 'retail:first';
export const retailCursor = 'v1.fixture.0123456789abcdef.Abcd-ef_gh';
export const signedPage = (first: boolean) => {
  const full = subjectPage(true);
  return { ...full, items: first ? full.items.slice(0, 3) : full.items.slice(3) };
};
const limitQuery = 'Kameninová sada';
const storefrontAuthorization = `Bearer ${storefrontToken}`;
/** Categories and Content are public: the same for a Guest and a signed-in shopper. */
const categories = discoveryLimitCorpus.categories.map((name) => ({
  categoryId: randomUUID(),
  link: offlineLink,
  name,
}));
const content = discoveryLimitCorpus.content.map(({ title: name, useKey }) => ({
  contentId: randomUUID(),
  language: 'cs-CZ',
  link: offlineLink,
  name,
  useKey,
}));
/** A Full Search answer: the shopper's own range when signed, the public corpus for a Guest; never a price. */
export const fullSearchPage = (signed: boolean) => {
  const { items } = subjectPage(signed);
  return {
    categories: { items: categories, state: 'ready' },
    content: { items: content, state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: { items, total: items.length },
    state: 'results',
  };
};
/** Suggestions name Products of the same range as Full Search; Categories and Content stay public. */
export const suggestionsPage = (signed: boolean) => ({
  groups: [
    { group: 'PRODUCTS', items: subjectPage(signed).items },
    { group: 'CATEGORIES', items: categories },
    { group: 'CONTENT', items: content },
  ],
  state: 'suggestions',
});
const QuestionRouteSchema = Schema.Literals(['full', 'suggestions']);
type QuestionRoute = typeof QuestionRouteSchema.Type;
const questionRoutes = new Map<string, QuestionRoute>([
  [`${storefront.d24BaseUrl}/storefront/v1/searches`, 'full'],
  [`${storefront.d24BaseUrl}/storefront/v1/search-suggestions`, 'suggestions'],
] as const);
const requestText = (request: HttpClientRequest.HttpClientRequest) =>
  Match.value(request.body).pipe(
    Match.tag('Uint8Array', (encoded) => new TextDecoder().decode(encoded.body)),
    Match.orElse(() => ''),
  );

export const problem = Effect.fnUntraced(function* problem(
  code:
    | 'CUSTOMER_SESSION_REQUIRED'
    | 'OWNER_SERVICE_TIMEOUT'
    | 'PROFILE_ACCESS_DENIED'
    | 'SEARCH_UNAVAILABLE'
    | 'PRODUCT_DATA_UNAVAILABLE',
) {
  const correlation = randomUUID();
  const body = yield* makeStorefrontProblem({ code }, correlation);
  const headers = new Headers({
    'cache-control': 'no-store',
    'content-type': 'application/problem+json; charset=utf-8',
    'x-correlation-id': correlation,
  });
  if (body.status === 401) {
    headers.set('www-authenticate', 'OntosCustomerSession');
  }
  return { body, headers, status: body.status };
});

export interface Reply {
  readonly body: Readonly<Record<string, Schema.Json>>;
  readonly headers: Headers;
  readonly status: number;
}

const unexpected = () => Effect.die('Unexpected statement');

export const attributionReader = (matches: (params: readonly unknown[]) => boolean) =>
  Statement.make(
    Effect.succeed({
      execute: (_sql, params) => Effect.sync(() => [{ attributed: matches(params) }]),
      executeRaw: unexpected,
      executeStream: () => Stream.die('Unexpected stream'),
      executeUnprepared: unexpected,
      executeValues: unexpected,
      executeValuesUnprepared: unexpected,
    }),
    PgClient.makeCompiler(),
    [],
    (rows) => rows,
  );

/** Only the network is scripted. Identify requests by what crossed the wire, not by their position. */
export const journey = (
  change: (stage: string, reply: Reply, afterFirst: boolean) => Reply | 'offline' = (_stage, reply) => reply,
  failAt?: 'disclosure' | 'revoke',
  searchTranscript = Effect.succeed(''),
  metricFailure?: Reply,
  stockOnly = false,
) => {
  const events: string[] = [];
  let currentToken = storefrontToken;
  const step = (stage: 'disclosure' | 'revoke') =>
    Effect.suspend(() => {
      events.push(stage);
      return failAt === stage ? Effect.fail(new Error(stage)) : Effect.void;
    });
  /** Full Search and suggestions: one Retail selection without pricing, the session on every signed question. */
  const answerQuestion = Effect.fnUntraced(function* answerQuestion(
    route: QuestionRoute,
    headers: HttpClientRequest.HttpClientRequest['headers'],
    payload: Schema.JsonObject,
  ) {
    expect(headers['authorization']).toBe(storefrontAuthorization);
    expect(headers['ontos-channel']).toBe('B2C');
    expect(headers['origin']).toBeUndefined();
    const question = { locale: 'cs-CZ', query: limitQuery };
    const session = headers['ontos-customer-session'];
    const signed = Object.hasOwn(payload, 'retail');
    if (signed) {
      expect(session).toBe(cookie);
      expect(payload).toStrictEqual({
        ...question,
        retail: { marketId: retailMarketId, retailProfileId: retail.profileId },
      });
      if (events.includes('revoke')) {
        const refusal: Reply = yield* problem('PROFILE_ACCESS_DENIED');
        return { answer: refusal, stage: `revoked:${route}` };
      }
    } else {
      expect(session).toBeUndefined();
      expect(payload).toStrictEqual(question);
    }
    const answer: Reply = {
      body: route === 'full' ? fullSearchPage(signed) : suggestionsPage(signed),
      headers: new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() }),
      status: 200,
    };
    return { answer, stage: `${signed ? 'retail' : 'guest'}:${route}` };
  });
  const stock =
    metricFailure?.body['code'] === 'PRODUCT_DATA_UNAVAILABLE'
      ? ({ filters: { stock: { inStock: true } }, stock: { marketId: retailMarketId } } as const)
      : undefined;
  const pricedQuery = { ...(stock ?? { filters: { price: { max: '200' } } }), sort: 'PRICE_ASC' } as const;
  const metricReply = (payload: Schema.JsonObject) => {
    const selection = {
      locale: 'cs-CZ',
      query: limitQuery,
      retail: { marketId: retailMarketId, retailProfileId: retail.profileId },
    };
    if (metricFailure !== undefined && payload['sort'] === 'PRICE_ASC') {
      expect(payload).toStrictEqual({
        ...selection,
        ...pricedQuery,
        retail: { ...selection.retail, pricing: 'one_unit' },
      });
      return { answer: Effect.succeed(metricFailure), stage: 'metric' };
    }
    if (stock && Object.hasOwn(payload, 'stock')) {
      expect(payload).toStrictEqual({ ...selection, sort: 'TITLE_ASC', stock: stock.stock });
      return { answer: problem('PRODUCT_DATA_UNAVAILABLE'), stage: 'stock-only' };
    }
    return null;
  };
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const { headers } = request;
      expect(request.method).toBe('POST');
      expect(headers['cookie']).toBeUndefined();
      const send = (stage: string, answer: Reply) => {
        events.push(stage);
        const reply = change(stage, answer, events.includes(firstRetailPage) && stage !== firstRetailPage);
        if (reply === 'offline') {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ cause: new Error(`${cookie} offline-password`), request }),
            }),
          );
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(reply.body, reply)));
      };
      if (url.href === `${shellBaseUrl}/auth/oauth2/token`) {
        expect(headers['content-type']).toBe('application/x-www-form-urlencoded');
        const credentials = Base64.encode(`${machine.principalId}:offline-machine-key`);
        expect(headers['authorization']).toBe(`Basic ${credentials}`);
        expect(headers['ontos-customer-session']).toBeUndefined();
        expect(requestText(request)).toBe('grant_type=client_credentials');
        currentToken = events.includes('oauth') ? storefrontToken : initialToken;
        return yield* send('oauth', {
          body: {
            access_token: currentToken,
            expires_in: 300,
            token_type: 'Bearer',
          },
          headers: new Headers({ 'cache-control': 'no-store' }),
          status: 200,
        });
      }
      const payload = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))(requestText(request));
      expect(headers['content-type']).toBe('application/json');
      if (url.href === `${cccBaseUrl}/api/portal-auth/sign-in/email`) {
        expect(headers['origin']).toBe(retail.trustedOrigin);
        expect(headers['authorization']).toBeUndefined();
        expect(headers['ontos-customer-session']).toBeUndefined();
        expect(payload).toStrictEqual({ email: retail.email, password: offlinePassword });
        const issued = new Headers({ 'set-cookie': 'other.session_token=unrelated; Path=/' });
        issued.append('set-cookie', `${cookie}; Path=/; HttpOnly; SameSite=Lax`);
        return yield* send('portal', { body: { outcome: 'SESSION_CREATED' }, headers: issued, status: 200 });
      }
      const route = questionRoutes.get(url.href);
      if (route !== undefined) {
        const { answer, stage } = yield* answerQuestion(route, headers, payload);
        return yield* send(stage, answer);
      }
      expect(url.href).toBe(`${storefront.d24BaseUrl}/storefront/v1/product-searches`);
      expect(headers['authorization']).toBe(`Bearer ${currentToken}`);
      expect(headers['ontos-channel']).toBe('B2C');
      expect(headers['origin']).toBeUndefined();
      const question = Match.value(payload['query']).pipe(
        Match.when(limitQuery, () => 'subject' as const),
        Match.when(facts.title.query, () => 'title' as const),
        Match.when(facts.packageGtin.query, () => 'packageGtin' as const),
        Match.orElse(() => 'exactSku' as const),
      );
      const query =
        question === 'subject'
          ? { locale: 'cs-CZ', query: limitQuery, sort: 'TITLE_ASC' }
          : { locale: facts.intent.languageTag, query: facts[question].query };
      const signed = Object.hasOwn(payload, 'retail');
      const session = headers['ontos-customer-session'];
      if (signed) {
        const selection = { ...query, retail: { marketId: retailMarketId, retailProfileId: retail.profileId } };
        const metric = metricReply(payload);
        if (metric !== null) {
          expect(session).toBe(cookie);
          return yield* send(metric.stage, yield* metric.answer);
        }
        if (Object.hasOwn(payload, 'limit')) {
          expect(question).toBe('subject');
          expect(session).toBe(cookie);
          const first = !Object.hasOwn(payload, 'cursor');
          const requestPage = { ...selection, limit: 3 };
          expect(payload).toStrictEqual(first ? requestPage : { ...requestPage, cursor: retailCursor });
          if (events.includes('revoke')) {
            expect(first).toBe(false);
            expect(events).toContain('retail:second');
            return yield* send('revoked:second', yield* problem('PROFILE_ACCESS_DENIED'));
          }
          expect(events.includes(firstRetailPage)).toBe(!first);
          return yield* send(first ? firstRetailPage : 'retail:second', {
            body: first ? { ...signedPage(true), nextCursor: retailCursor } : signedPage(false),
            headers: new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() }),
            status: 200,
          });
        }
        expect(payload).toStrictEqual(selection);
        if (session === undefined) {
          return yield* send(`missing:${question}`, yield* problem('CUSTOMER_SESSION_REQUIRED'));
        }
        expect(session).toBe(cookie);
        if (events.includes('revoke')) {
          return yield* send(`revoked:${question}`, yield* problem('PROFILE_ACCESS_DENIED'));
        }
      } else {
        expect(session).toBeUndefined();
        expect(payload).toStrictEqual(query);
        if (currentToken === initialToken) {
          expect(question).toBe('title');
          return yield* send('unavailable:title', yield* problem('SEARCH_UNAVAILABLE'));
        }
      }
      return yield* send(`${signed ? 'retail' : 'guest'}:${question}`, {
        body: question === 'subject' ? subjectPage(signed) : page({ exactSku, packageGtin, title }[question]),
        headers: new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() }),
        status: 200,
      });
    }).pipe(
      Effect.mapError((cause) =>
        HttpClientError.isHttpClientError(cause)
          ? cause
          : new HttpClientError.HttpClientError({ reason: new HttpClientError.EncodeError({ cause, request }) }),
      ),
    ),
  );
  const input = {
    ...storefront,
    catalog,
    cccBaseUrl,
    ...privateCatalogIds,
    limitProductIds,
    marketId: retailMarketId,
    retail: { ...retail, revokeAccess: step('revoke') },
    searchTranscript,
    verifyDisclosure: step('disclosure'),
  };
  const packaging = (projectionRevision: string, refused?: 'before' | 'after') => {
    const admin = attributionReader((params) => {
      const stage = events.includes('guest:packageGtin') ? 'after' : 'before';
      expect(params).toContain(projectionRevision);
      expect(params).toContain(catalog.permitted);
      expect(params).toContain(facts.packageGtin.query);
      events.push(stage);
      return stage !== refused;
    });
    return runDiscoveryPackage({
      ...storefront,
      admin,
      catalog,
      contentRevision: 2,
      gtin: '4006381333931',
      languageTag: facts.intent.languageTag,
      legalEntityId: randomUUID(),
      marketId: retailMarketId,
      packageDefinitionId: randomUUID(),
      projectionRevision,
      storefrontAppId: randomUUID(),
      tenantId: randomUUID(),
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  };
  return {
    events,
    guest: readDiscoveryGuest(storefront).pipe(Effect.provideService(HttpClient.HttpClient, client)),
    machineGuest: (projectionRevision: string) =>
      startDiscoveryGuest({
        catalog,
        d24BaseUrl: storefront.d24BaseUrl,
        shellBaseUrl,
        storefront: machine,
      }).pipe(
        Effect.flatMap((finish) => finish(projectionRevision)),
        Effect.map(({ guestProof }) => guestProof),
        Effect.provideService(HttpClient.HttpClient, client),
      ),
    packaging,
    run: (projectionRevision: string, beforeMetric = Effect.void) =>
      (metricFailure === undefined
        ? runDiscoveryRetail({ ...input, projectionRevision }, Effect.void).pipe(Effect.map(({ proof }) => proof))
        : makeDiscoveryMetricClient({ d24BaseUrl: storefront.d24BaseUrl, shellBaseUrl, storefront: machine }).pipe(
            Effect.flatMap((shop) => openDiscoveryMetrics({ ...input, ...shop, projectionRevision })),
            Effect.tap(() => beforeMetric),
            Effect.flatMap((read) => (stockOnly ? read.stockOnly() : read.listing(pricedQuery, 'matching'))),
            Effect.andThen(() => Effect.die('Expected metric refusal')),
          )
      ).pipe(Effect.provideService(HttpClient.HttpClient, client)),
  };
};
