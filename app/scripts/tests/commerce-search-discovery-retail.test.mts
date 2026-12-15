import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { discoveryExpectedFacts } from '../integration/support/commerce-search-discovery-expected.mts';
import { readDiscoveryGuest, runDiscoveryRetail } from '../integration/support/commerce-search-discovery-retail.mts';

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const catalog = {
  hidden: randomUUID(),
  hiddenVariant: randomUUID(),
  permitted: randomUUID(),
  permittedVariant: randomUUID(),
};
const storefront = { bearer: Redacted.make('offline-storefront'), d24BaseUrl: 'https://edge.invalid/edge-api' };
const cccBaseUrl = 'https://context.invalid/context-api';
const offlinePassword = 'offline-password';
const retail = {
  authBindingId: randomUUID(),
  bindingId: randomUUID(),
  email: 'customer@example.invalid',
  partyId: randomUUID(),
  password: Redacted.make(offlinePassword),
  principalId: randomUUID(),
  profileId: randomUUID(),
  trustedOrigin: 'https://shop.invalid',
};
const marketId = randomUUID();
const cookie = 'commerce-portal.session_token=opaque%2Bvalue%3D';
const revokedTitle = 'revoked:title';
const title = {
  matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
  name: facts.intent.permittedTitle,
  productId: catalog.permitted,
};
const exactSku = {
  ...title,
  exactTarget: { kind: 'variant', variantId: catalog.permittedVariant },
  matches: [{ code: 'SKU', historical: false, kind: 'code' }],
};
const page = (item: Schema.JsonObject) => ({ items: [item], sort: 'RELEVANCE', state: 'results' });
const questionOf = (request: HttpClientRequest.HttpClientRequest) =>
  Match.value(request.body).pipe(
    Match.tag('Uint8Array', (encoded) => new TextDecoder().decode(encoded.body)),
    Match.orElse(() => ''),
    Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject)),
  );

const problem = Effect.fnUntraced(function* problem(code: 'CUSTOMER_SESSION_REQUIRED' | 'PROFILE_ACCESS_DENIED') {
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

interface Reply {
  readonly body: Readonly<Record<string, Schema.Json>>;
  readonly headers: Headers;
  readonly status: number;
}

/** Only the network is scripted. Identify requests by what crossed the wire, not by their position. */
const journey = (
  change: (stage: string, reply: Reply) => Reply | 'offline' = (_stage, reply) => reply,
  failAt?: 'disclosure' | 'revoke',
) => {
  const events: string[] = [];
  const step = (stage: 'disclosure' | 'revoke') =>
    Effect.suspend(() => {
      events.push(stage);
      return failAt === stage ? Effect.fail(new Error(stage)) : Effect.void;
    });
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const { headers } = request;
      const payload = questionOf(request);
      expect(request.method).toBe('POST');
      expect(headers['content-type']).toBe('application/json');
      expect(headers['cookie']).toBeUndefined();
      const send = (stage: string, answer: Reply) => {
        events.push(stage);
        const reply = change(stage, answer);
        if (reply === 'offline') {
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ cause: new Error(`${cookie} offline-password`), request }),
            }),
          );
        }
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(reply.body, reply)));
      };
      if (url.href === `${cccBaseUrl}/api/portal-auth/sign-in/email`) {
        expect(headers['origin']).toBe(retail.trustedOrigin);
        expect(headers['authorization']).toBeUndefined();
        expect(headers['ontos-customer-session']).toBeUndefined();
        expect(payload).toStrictEqual({ email: retail.email, password: offlinePassword });
        const issued = new Headers({ 'set-cookie': 'other.session_token=unrelated; Path=/' });
        issued.append('set-cookie', `${cookie}; Path=/; HttpOnly; SameSite=Lax`);
        return yield* send('portal', { body: { outcome: 'SESSION_CREATED' }, headers: issued, status: 200 });
      }
      expect(url.href).toBe(`${storefront.d24BaseUrl}/storefront/v1/product-searches`);
      expect(headers['authorization']).toBe('Bearer offline-storefront');
      expect(headers['ontos-channel']).toBe('B2C');
      expect(headers['origin']).toBeUndefined();
      const question = payload['query'] === facts.title.query ? 'title' : 'exactSku';
      const query = { locale: facts.intent.languageTag, query: facts[question].query };
      const signed = Object.hasOwn(payload, 'retail');
      const session = headers['ontos-customer-session'];
      if (signed) {
        expect(payload).toStrictEqual({ ...query, retail: { marketId, retailProfileId: retail.profileId } });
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
      }
      return yield* send(`${signed ? 'retail' : 'guest'}:${question}`, {
        body: page(question === 'title' ? title : exactSku),
        headers: new Headers({ 'cache-control': 'no-store', 'x-correlation-id': randomUUID() }),
        status: 200,
      });
    }),
  );
  const input = {
    ...storefront,
    catalog,
    cccBaseUrl,
    marketId,
    retail: { ...retail, revokeAccess: step('revoke') },
    verifyDisclosure: step('disclosure'),
  };
  return {
    events,
    guest: readDiscoveryGuest(storefront).pipe(Effect.provideService(HttpClient.HttpClient, client)),
    run: runDiscoveryRetail(input).pipe(Effect.provideService(HttpClient.HttpClient, client)),
  };
};

describe('D24 signed-in Retail discovery over the Portal and the public Storefront routes', () => {
  it.effect(
    'checks both listings, waits for disclosure evidence, then replays the same session and keeps Guest separate',
    () =>
      Effect.gen(function* ordered() {
        const { events, guest, run } = journey();
        const before = yield* guest;
        expect(before.title.status).toBe(200);
        expect(before.exactSku.body).toContain(catalog.permittedVariant);
        yield* run;
        expect(events).toStrictEqual([
          'guest:exactSku',
          'guest:title',
          'missing:title',
          'missing:exactSku',
          'portal',
          'retail:title',
          'retail:exactSku',
          'disclosure',
          'revoke',
          revokedTitle,
          'revoked:exactSku',
          'guest:exactSku',
          'guest:title',
        ]);
      }),
  );

  it.effect('stops before the next request if disclosure verification or revocation fails', () =>
    Effect.gen(function* stopped() {
      for (const stage of ['disclosure', 'revoke'] as const) {
        const { events, run } = journey(undefined, stage);
        expect((yield* Effect.flip(run)).message).toBe(stage);
        expect(events.at(-1)).toBe(stage);
      }
    }),
  );

  it.effect('accepts neither a challenge nor an unrelated, absent or empty Portal session', () =>
    Effect.gen(function* noSession() {
      for (const change of [
        { status: 403 },
        { body: { outcome: 'MFA_REQUIRED' } },
        { headers: new Headers() },
        { headers: new Headers({ 'set-cookie': 'other.session_token=opaque' }) },
        { headers: new Headers({ 'set-cookie': 'commerce-portal.session_token=; Max-Age=0' }) },
      ]) {
        const { events, run } = journey((stage, reply) => (stage === 'portal' ? { ...reply, ...change } : reply));
        yield* Effect.flip(run);
        expect(events.at(-1)).toBe('portal');
      }
    }),
  );

  it.effect(
    'rejects Guest fallback, a stale success, a different refusal or a leaking problem on either side of sign-in',
    () =>
      Effect.gen(function* wrongRefusal() {
        for (const target of ['missing:title', 'missing:exactSku', revokedTitle, 'revoked:exactSku']) {
          const changes: readonly ((reply: Reply) => Reply)[] = [
            (reply) => ({ ...reply, body: page(title), status: 200 }),
            (reply) => ({ ...reply, status: 503 }),
            (reply) => ({
              ...reply,
              body: { ...reply.body, code: 'CUSTOMER_SESSION_INVALID' },
            }),
            (reply) => ({
              ...reply,
              body: { ...reply.body, correlationId: randomUUID() },
            }),
            (reply) => ({ ...reply, body: { ...reply.body, detail: cookie } }),
            (reply) => ({ ...reply, body: { ...reply.body, items: [title] } }),
            (reply) => {
              reply.headers.set('www-authenticate', 'Bearer');
              return reply;
            },
            (reply) => {
              reply.headers.set('content-type', 'application/json');
              return reply;
            },
          ];
          for (const change of changes) {
            const { events, run } = journey((stage, reply) => (stage === target ? change(reply) : reply));
            const error = yield* Effect.flip(run);
            expect(events.at(-1)).toBe(target);
            expect(error.message).not.toContain(cookie);
          }
        }
      }),
  );

  it.effect(
    'checks owner identities, complete pages and current Variant preselection for both Retail and final Guest',
    () =>
      Effect.gen(function* wrongListings() {
        for (const actor of ['retail', 'guest']) {
          for (const [question, body] of [
            ['title', page({ ...title, productId: catalog.hidden })],
            ['title', { ...page(title), nextCursor: 'another-page' }],
            ['exactSku', page({ ...exactSku, exactTarget: { kind: 'variant', variantId: catalog.hiddenVariant } })],
            ['exactSku', page({ ...exactSku, matches: [{ code: 'SKU', historical: true, kind: 'code' }] })],
          ] as const) {
            const { run } = journey((stage, reply) => (stage === `${actor}:${question}` ? { ...reply, body } : reply));
            const failure = yield* Effect.flip(run);
            expect(failure.message).not.toContain(catalog.hidden);
            expect(failure.message).not.toContain(catalog.hiddenVariant);
          }
        }
      }),
  );

  it.effect('never includes a private response header or a quoted HTTP failure in diagnostics', () =>
    Effect.gen(function* noLeaks() {
      for (const target of ['portal', 'retail:title', revokedTitle]) {
        const { run } = journey((stage, reply) => (stage === target ? 'offline' : reply));
        const failure = yield* Effect.flip(run);
        expect(failure.message).toBe('Discovery: transport failure');
        expect(failure.cause).toBeUndefined();
      }
      for (const value of [retail.authBindingId, 'offline-storefront', offlinePassword, 'opaque%2Bvalue%3D']) {
        const { run } = journey((stage, reply) => {
          if (stage === 'retail:exactSku') {
            reply.headers.set('x-debug', value);
          }
          return reply;
        });
        expect((yield* Effect.flip(run)).message).toBe('D24 exactSku: private data in public response');
      }
    }),
  );
});
