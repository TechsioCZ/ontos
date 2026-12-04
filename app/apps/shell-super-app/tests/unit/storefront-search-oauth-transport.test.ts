// @rstest-environment node

import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { ModuleReleaseTransportError } from '@app/core-runtime/unit-service-fetch';
import { Effect, Schema } from 'effect';
import { HttpRouter } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { StorefrontOAuthAdmissionError } from '../../api/auth/storefront-oauth-admission.ts';
import { makeStorefrontSearchOAuthTransport } from '../../api/auth/storefront-search-oauth-transport.ts';
import { makeInstalledModuleCatalogLayer } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';

const listingRoute = '/oauth/storefront/search';
const fullRoute = '/oauth/storefront/search/full';
const suggestionsRoute = '/oauth/storefront/search/suggestions';
const query = 'Private-Search-Term';
const payload = { languageTag: 'cs-CZ', query };
const scope = {
  channel: 'B2C',
  legalEntityId: '20000000-0000-4000-8000-000000000001',
  storefrontAppId: 'acceptance-shop',
  tenantId: '10000000-0000-4000-8000-000000000001',
};
const requestBody = { payload, scope };
const rawBearer = 'Bearer machine-token';
const ownerBearer = 'Bearer owner-assertion';
const jsonMediaType = 'application/json';
const contract = makeModuleContractFixture({ appId: 'commerce-search', moduleId: 'commerce.search' });

const send = <Body>(handler: (request: Request) => Promise<Response>, route: string, body: Body) =>
  Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(body).pipe(
    Effect.flatMap((encoded) =>
      Effect.promise(() =>
        handler(
          new Request(`https://shell.invalid${route}`, {
            body: encoded,
            headers: { authorization: rawBearer, 'content-type': jsonMediaType, 'x-correlation-id': query },
            method: 'POST',
          }),
        ),
      ),
    ),
  );

const fixture = (failure?: 'admission' | 'catalog' | 'release') => {
  const admitted: Headers[] = [];
  const sent: Request[] = [];
  const application = makeStorefrontSearchOAuthTransport({
    fetchRelease: (request, release) => {
      expect(release.moduleId).toBe('commerce.search');
      sent.push(request);
      return failure === 'release'
        ? Effect.fail(new ModuleReleaseTransportError({ reason: query }))
        : Effect.succeed(
            Response.json({ state: 'empty' }, { headers: { 'cache-control': 'public', etag: `"${query}"` } }),
          );
    },
    issueAssertion: (input) => {
      expect(input.scope).toEqual(scope);
      expect(input.audience).toBe('commerce-search');
      admitted.push(input.headers);
      return failure === 'admission'
        ? Effect.fail(new StorefrontOAuthAdmissionError({ cause: query, status: 401 }))
        : Effect.succeed({ token: 'owner-assertion' });
    },
  }).pipe(
    HttpRouter.provideRequest(
      makeInstalledModuleCatalogLayer(makeCompositionSnapshot(failure === 'catalog' ? [] : [contract])),
    ),
  );
  return Effect.acquireRelease(
    Effect.sync(() => ({ ...HttpRouter.toWebHandler(application, { disableLogger: true }), admitted, sent })),
    (server) => Effect.promise(server.dispose),
  );
};

const assertEmptyFailure = Effect.fn(function* assertEmptyFailure(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(yield* Effect.promise(() => response.text())).toBe('');
});

it.effect('relays each POST to its fixed owner path with a fresh correlation and only the owner bearer', () =>
  Effect.scoped(
    Effect.gen(function* verifyDestinations() {
      const { admitted, handler, sent } = yield* fixture();
      const routes = [
        [listingRoute, '/commerce-search-api/reads/storefront-product-search', { ...payload, sort: 'TITLE_ASC' }],
        [fullRoute, '/commerce-search-api/reads/storefront-search', { ...payload, pageSize: 1 }],
        [suggestionsRoute, '/commerce-search-api/reads/storefront-search-suggestions', payload],
      ] as const;
      yield* Effect.forEach(
        routes,
        ([route, , routePayload]) =>
          send(handler, route, { payload: routePayload, scope }).pipe(
            Effect.tap((response) =>
              Effect.sync(() => {
                expect(response.status).toBe(200);
                expect(response.headers.get('cache-control')).toBe('no-store');
                expect(response.headers.has('etag')).toBe(false);
              }),
            ),
          ),
        { discard: true },
      );
      expect(sent.map((request) => new URL(request.url).pathname)).toEqual(routes.map(([, path]) => path));
      const correlations = sent.map((request) => request.headers.get('x-correlation-id'));
      expect(new Set(correlations).size).toBe(routes.length);
      expect(admitted.map((headers) => headers.get('x-correlation-id'))).toEqual(correlations);
      expect(admitted.map((headers) => headers.get('authorization'))).toEqual(routes.map(() => rawBearer));
      const relayedPayloads = yield* Effect.forEach(
        sent,
        (request) =>
          Effect.gen(function* verifyRelay() {
            expect(request.url).not.toContain(query);
            expect([...request.headers.values()].join(' ')).not.toContain(query);
            expect(request.headers.get('authorization')).toBe(ownerBearer);
            expect(request.headers.get('x-correlation-id')).toMatch(/^[a-f0-9-]{36}$/u);
            return yield* Effect.promise(() => request.json());
          }),
        { discard: false },
      );
      expect(relayedPayloads).toEqual(routes.map((route) => route[2]));
    }),
  ),
);

it.effect('strictly decodes the envelope and each route payload before requesting admission', () =>
  Effect.scoped(
    Effect.gen(function* rejectBadInput() {
      const { admitted, handler, sent } = yield* fixture();
      const cases = [
        [listingRoute, { ...requestBody, destination: '/other' }],
        [listingRoute, { ...requestBody, payload: { ...payload, filters: { extra: true } } }],
        [fullRoute, { ...requestBody, payload: { ...payload, sort: 'RELEVANCE' } }],
        [suggestionsRoute, { ...requestBody, payload: { ...payload, pageSize: 1 } }],
        [suggestionsRoute, { ...requestBody, payload: { ...payload, query: '' } }],
      ] as const;
      const invalid = yield* Effect.all(cases.map(([route, body]) => send(handler, route, body)));
      const malformed = yield* Effect.promise(() =>
        handler(
          new Request(`https://shell.invalid${fullRoute}`, {
            body: '{',
            headers: { 'content-type': jsonMediaType },
            method: 'POST',
          }),
        ),
      );
      yield* Effect.forEach([...invalid, malformed], (response) => assertEmptyFailure(response, 400), {
        discard: true,
      });
      expect(admitted).toEqual([]);
      expect(sent).toEqual([]);
    }),
  ),
);

it.effect('returns empty no-store responses on catalog, admission, and release failures', () =>
  Effect.scoped(
    Effect.forEach(
      [
        ['catalog', 503],
        ['admission', 401],
        ['release', 503],
      ] as const,
      ([failure, status]) =>
        Effect.gen(function* verifyFailure() {
          const { handler, sent } = yield* fixture(failure);
          const response = yield* send(handler, fullRoute, requestBody);
          yield* assertEmptyFailure(response, status);
          expect(sent).toHaveLength(failure === 'release' ? 1 : 0);
        }),
      { discard: true },
    ),
  ),
);
