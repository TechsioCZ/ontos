import { Context, Effect, Exit, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpRouter, HttpServer } from 'effect/http';
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from 'effect/http-api';

import { storefrontBodyMethods, storefrontMethodCarriesBody } from '../../src/channel-request.ts';
import {
  StorefrontEntityTagSchema,
  StorefrontLocationSchema,
  StorefrontOwnerRemovedSuccessSchema,
  StorefrontRemovedSuccessSchema,
  StorefrontVersionedChangeRequestHeadersSchema,
  storefrontChangeMethods,
  storefrontChangedSuccess,
  storefrontCreatedSuccess,
  storefrontHeaderNames,
  storefrontOwnerCreatedSuccess,
  storefrontOwnerExistingSuccess,
  storefrontResponseHeaderNames,
  storefrontVersionedReadSuccess,
} from '../../src/request-headers.ts';

/*
 * The REST change conventions of ADR-0037: If-Match and ETag carry an owner revision, every change carries an
 * Idempotency-Key, a create answers 201 with Location, a removal 204 without a body.
 */

const refused = <Value>(schema: Schema.ConstraintDecoder<Value>, input: Schema.Json) =>
  Effect.exit(Schema.decodeUnknownEffect(schema)(input, { onExcessProperty: 'error' })).pipe(
    Effect.map(Exit.isFailure),
  );

describe('Commerce Storefront entity tags', () => {
  it.effect('reads one strong quoted revision and writes it back unchanged', () =>
    Effect.gen(function* entityTags() {
      expect(yield* Schema.decodeUnknownEffect(StorefrontEntityTagSchema)('"3"')).toBe(3);
      expect(yield* Schema.decodeUnknownEffect(StorefrontEntityTagSchema)('"0"')).toBe(0);
      expect(yield* Schema.encodeEffect(StorefrontEntityTagSchema)(42)).toBe('"42"');
    }),
  );

  it.effect('refuses a weak tag, a list, a wildcard, a negative, a leading zero and an unquoted revision', () =>
    Effect.gen(function* refusedTags() {
      for (const tag of ['W/"3"', '"3", "4"', '*', '"-1"', '"03"', '3', '"3', '""', '"1.5"', '"x"', ' "3"']) {
        expect(yield* refused(StorefrontEntityTagSchema, tag)).toBe(true);
      }
    }),
  );

  it.effect('keeps If-Match optional on a versioned change, whose absence the edge answers as 428', () =>
    Effect.gen(function* versionedHeaders() {
      const headers = { 'idempotency-key': 'intent-1', 'ontos-channel': 'B2C' };
      expect(yield* refused(StorefrontVersionedChangeRequestHeadersSchema, headers)).toBe(false);
      expect(
        yield* Schema.decodeUnknownEffect(StorefrontVersionedChangeRequestHeadersSchema)({
          ...headers,
          'if-match': '"7"',
        }),
      ).toMatchObject({ 'if-match': 7 });
      expect(yield* refused(StorefrontVersionedChangeRequestHeadersSchema, { ...headers, 'if-match': 'W/"7"' })).toBe(
        true,
      );
      expect(yield* refused(StorefrontVersionedChangeRequestHeadersSchema, { 'ontos-channel': 'B2C' })).toBe(true);
    }),
  );
});

describe('Commerce Storefront change methods', () => {
  it('names the headers and the methods of a change', () => {
    expect(storefrontHeaderNames.ifMatch).toBe('if-match');
    expect(storefrontResponseHeaderNames).toEqual({
      entityTag: 'etag',
      idempotentReplayed: 'idempotent-replayed',
      location: 'location',
      retryAfter: 'retry-after',
    });
    expect(storefrontChangeMethods).toEqual(['DELETE', 'PATCH', 'POST', 'PUT']);
  });

  it('reads the body of a PATCH, POST and PUT, never of a DELETE or a read', () => {
    expect(storefrontBodyMethods).toEqual(['PATCH', 'POST', 'PUT']);
    expect(['PATCH', 'POST', 'PUT'].every(storefrontMethodCarriesBody)).toBe(true);
    expect(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'patch'].some(storefrontMethodCarriesBody)).toBe(false);
  });

  it.effect('answers Location only as a path of this host', () =>
    Effect.gen(function* locations() {
      expect(yield* refused(StorefrontLocationSchema, '/storefront/v1/retail-profiles/p-1/addresses/a-1')).toBe(false);
      for (const location of ['https://evil.test/x', '//evil.test/x', 'storefront/v1/x', '/x y', '/x\nSet-Cookie: a']) {
        expect(yield* refused(StorefrontLocationSchema, location)).toBe(true);
      }
    }),
  );
});

const Thing = Schema.Struct({ id: Schema.String });

const api = HttpApi.make('RestChangeProbe').add(
  HttpApiGroup.make('things')
    .add(HttpApiEndpoint.get('read', '/things/:id', { success: storefrontVersionedReadSuccess(Thing) }))
    .add(HttpApiEndpoint.post('create', '/things', { success: storefrontCreatedSuccess(Thing) }))
    .add(HttpApiEndpoint.patch('change', '/things/:id', { success: storefrontChangedSuccess(Thing) }))
    .add(HttpApiEndpoint.delete('remove', '/things/:id', { success: StorefrontRemovedSuccessSchema })),
);

const handlers = HttpApiBuilder.group(api, 'things', (builder) =>
  builder
    .handle('read', () => Effect.succeed(HttpApiSchema.withHeaders({ body: { id: 't-1' }, headers: { etag: 4 } })))
    .handle('create', () =>
      Effect.succeed(
        HttpApiSchema.withHeaders({
          body: { id: 't-1' },
          headers: { etag: 1, location: '/storefront/v1/things/t-1' },
        }),
      ),
    )
    .handle('change', () =>
      Effect.succeed(
        HttpApiSchema.withHeaders({ body: { id: 't-1' }, headers: { etag: 5, 'idempotent-replayed': 'true' } }),
      ),
    )
    .handle('remove', () => Effect.void.pipe(Effect.map((body) => HttpApiSchema.withHeaders({ body, headers: {} })))),
);

const serve = Effect.acquireRelease(
  Effect.sync(() =>
    HttpRouter.toWebHandler(
      HttpApiBuilder.layer(api).pipe(Layer.provide(handlers), Layer.provide(HttpServer.layerServices)),
      { disableLogger: true },
    ),
  ),
  (server) => Effect.promise(() => server.dispose()),
);

const requestOf = (method: string, path: string) => {
  const url = `https://edge.example.test${path}`;
  if (method === 'POST' || method === 'PATCH') {
    return new Request(url, { body: '{}', headers: { 'content-type': 'application/json' }, method });
  }
  return new Request(url, { method });
};

const send = (server: Effect.Success<typeof serve>, method: string, path: string) =>
  Effect.promise(async () => {
    const response = await server.handler(requestOf(method, path), Context.empty());
    return {
      body: await response.text(),
      etag: response.headers.get('etag'),
      location: response.headers.get('location'),
      replayed: response.headers.get('idempotent-replayed'),
      status: response.status,
    };
  });

const headersOf = (response: OpenApi.OpenApiSpecResponse | undefined) =>
  Object.keys(response?.headers ?? {}).toSorted();

describe('Commerce Storefront change answers', () => {
  it.effect('answers 200 with ETag, 201 with Location, 200 with the new revision and 204 without a body', () =>
    Effect.gen(function* answers() {
      const server = yield* serve;
      expect(yield* send(server, 'GET', '/things/t-1')).toEqual({
        body: '{"id":"t-1"}',
        etag: '"4"',
        location: null,
        replayed: null,
        status: 200,
      });
      expect(yield* send(server, 'POST', '/things')).toEqual({
        body: '{"id":"t-1"}',
        etag: '"1"',
        location: '/storefront/v1/things/t-1',
        replayed: null,
        status: 201,
      });
      expect(yield* send(server, 'PATCH', '/things/t-1')).toEqual({
        body: '{"id":"t-1"}',
        etag: '"5"',
        location: null,
        replayed: 'true',
        status: 200,
      });
      expect(yield* send(server, 'DELETE', '/things/t-1')).toEqual({
        body: '',
        etag: null,
        location: null,
        replayed: null,
        status: 204,
      });
    }).pipe(Effect.scoped),
  );

  it('documents the response headers of each answer in the derived OpenAPI', () => {
    const { paths } = OpenApi.fromApi(api);
    expect(headersOf(paths['/things/:id']?.get?.responses['200'])).toEqual(['etag']);
    expect(headersOf(paths['/things']?.post?.responses['201'])).toEqual(['etag', 'idempotent-replayed', 'location']);
    expect(headersOf(paths['/things/:id']?.patch?.responses['200'])).toEqual(['etag', 'idempotent-replayed']);
    expect(headersOf(paths['/things/:id']?.delete?.responses['204'])).toEqual(['idempotent-replayed']);
  });
});

/*
 * A change whose owner Action answers a repeat itself (Counterparty invitations): never `Idempotent-Replayed`, and a
 * create that created nothing (`ALREADY_PENDING`) is `200` with the existing resource's `Location`, not `201`.
 */
const Outcome = (outcome: string) => Schema.Struct({ id: Schema.String, outcome: Schema.Literal(outcome) });

const ownerApi = HttpApi.make('OwnerIdempotentProbe').add(
  HttpApiGroup.make('things')
    .add(
      HttpApiEndpoint.post('create', '/things', {
        success: [
          storefrontOwnerCreatedSuccess(Outcome('CREATED')),
          storefrontOwnerExistingSuccess(Outcome('PENDING')),
        ],
      }),
    )
    .add(HttpApiEndpoint.delete('remove', '/things/:id', { success: StorefrontOwnerRemovedSuccessSchema })),
);

const ownerHandlers = (outcome: 'CREATED' | 'PENDING') =>
  HttpApiBuilder.group(ownerApi, 'things', (builder) =>
    builder
      .handle('create', () =>
        Effect.succeed(
          HttpApiSchema.withHeaders({
            body: { id: 't-1', outcome },
            headers: { etag: 1, location: '/storefront/v1/things/t-1' },
          }),
        ),
      )
      .handle('remove', () => Effect.void.pipe(Effect.map((body) => HttpApiSchema.withHeaders({ body, headers: {} })))),
  );

const serveOwner = (outcome: 'CREATED' | 'PENDING') =>
  Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(ownerApi).pipe(
          Layer.provide(ownerHandlers(outcome)),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    (server) => Effect.promise(() => server.dispose()),
  );

describe('Commerce Storefront owner-idempotent change answers', () => {
  it.effect('answers 201 for what was created, 200 for what already existed, both with Location', () =>
    Effect.gen(function* ownerAnswers() {
      const created = yield* send(yield* serveOwner('CREATED'), 'POST', '/things');
      expect(created).toEqual({
        body: '{"id":"t-1","outcome":"CREATED"}',
        etag: '"1"',
        location: '/storefront/v1/things/t-1',
        replayed: null,
        status: 201,
      });
      const existing = yield* send(yield* serveOwner('PENDING'), 'POST', '/things');
      expect(existing).toEqual({ ...created, body: '{"id":"t-1","outcome":"PENDING"}', status: 200 });
      expect((yield* send(yield* serveOwner('CREATED'), 'DELETE', '/things/t-1')).status).toBe(204);
    }).pipe(Effect.scoped),
  );

  it('declares no Idempotent-Replayed on any of them', () => {
    const { paths } = OpenApi.fromApi(ownerApi);
    expect(headersOf(paths['/things']?.post?.responses['201'])).toEqual(['etag', 'location']);
    expect(headersOf(paths['/things']?.post?.responses['200'])).toEqual(['etag', 'location']);
    expect(headersOf(paths['/things/:id']?.delete?.responses['204'])).toEqual([]);
  });
});
