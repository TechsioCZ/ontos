import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { SitemapRelayStatementSchema } from '../../src/bff/storefront-relay.ts';
import { StorefrontDeploymentProfileSchema } from '@app/storefront-foundation/host';
import { hostAdmissionDouble } from '@app/storefront-foundation/testing';
import { HostResolutionSchema, NormalizedHostSchema } from '@app/storefront-url-contracts';
import type { HostResolution } from '@app/storefront-url-contracts';
import { createHash } from 'node:crypto';

import { NodeHttpServer } from '@effect/platform-node';
import { ConfigProvider, Context, Deferred, Effect, Exit, Layer, Option, Redacted, Schema, Stream } from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { expect, it } from 'effect-rstest';

import { answerSitemapRelay, SITEMAP_RELAYS_ENV, SitemapRelays } from '../../src/bff/sitemap-relay.ts';
import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';

const host = 'shop.example.test';
const application = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId: '0198c000-0000-7000-8000-000000000001',
};
const KEY = 'k'.repeat(43);
const DOCUMENT = `/channel-publication-api/channel-publication/public/${KEY}`;
const INDEX = '<sitemapindex> </sitemapindex>';
const PART = '<urlset> </urlset>';
const TAG = '"revision.digest"';
const NOT_FOUND = '{"status":404}';
const PART_FILE = 'sitemap-attempt-1.xml';

const profile = Schema.decodeUnknownSync(StorefrontDeploymentProfileSchema)({
  application,
  approvedHosts: [{ host, origin: `https://${host}` }],
  contentUses: { homepage: [], product: [] },
  d24: {
    apiBaseUrl: 'https://api.example.test/commerce-storefront-api-api',
    channel: 'B2C',
    tokenUrl: 'https://api.example.test/auth/oauth2/token',
  },
  ingress: { hostSource: 'HOST' },
  languages: [
    {
      catalogLocale: 'cs-CZ',
      language: 'cs',
      namespaces: { content: 'c', product: 'p', productCategory: 'g' },
      preferredHost: host,
    },
  ],
  profileVersion: 1,
  queryClasses: { measurementParameters: [], measurementPrefixes: [], variantParameter: 'variant' },
  reservedPaths: [],
});

const bound = Schema.decodeUnknownSync(HostResolutionSchema)({
  binding: { application, bindingRevision: 1, host, state: 'CURRENT' },
  outcome: 'BOUND',
});

interface UpstreamState {
  answers: 'CUT' | 'DOCUMENT' | 'REDIRECT' | 'WITHDRAWN';
}

/** The publication's public address as the application reaches it, recording what each request carried. */
const publication = Effect.fnUntraced(function* publication() {
  const state: UpstreamState = { answers: 'DOCUMENT' };
  // A cut transfer waits here, so its headers and a first piece are known to have arrived.
  const cut = yield* Deferred.make<boolean>();
  const seen: { readonly headers: Record<string, string | undefined>; readonly path: string }[] = [];
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
    HttpServerRequest.HttpServerRequest.use((request) =>
      Effect.sync(() => {
        seen.push({ headers: request.headers, path: request.url });
        if (state.answers === 'REDIRECT') {
          return HttpServerResponse.empty({ headers: { location: 'https://elsewhere.example.test/' }, status: 302 });
        }
        if (state.answers === 'WITHDRAWN' || !request.url.startsWith(DOCUMENT)) {
          return HttpServerResponse.text(NOT_FOUND, {
            contentType: 'application/problem+json',
            headers: { 'cache-control': 'no-store' },
            status: 404,
          });
        }
        const headers = { 'cache-control': 'no-cache', etag: TAG };
        if (request.headers['if-none-match'] === TAG) {
          return HttpServerResponse.empty({ headers, status: 304 });
        }
        const text = request.url === DOCUMENT ? INDEX : PART;
        const bytes = new TextEncoder().encode(text);
        if (state.answers === 'CUT') {
          return HttpServerResponse.stream(
            Stream.make(bytes.slice(0, 4)).pipe(
              Stream.concat(Stream.fromEffect(Deferred.await(cut).pipe(Effect.andThen(Effect.fail('cut'))))),
            ),
            { contentLength: bytes.byteLength, contentType: 'application/xml; charset=utf-8', headers },
          );
        }
        return HttpServerResponse.uint8Array(bytes, { contentType: 'application/xml; charset=utf-8', headers });
      }),
    ),
  );
  const port = NetAddress.isInetAddress(server.address) ? server.address.port : 0;
  return { cut: Deferred.succeed(cut, true), origin: `http://127.0.0.1:${port}`, seen, state };
});

const relaying = (relays: readonly Record<string, string>[], admitted: ReadonlyMap<string, HostResolution>) =>
  SitemapRelays.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(StorefrontDeployment, {
          credentials: { clientId: Redacted.make('id'), clientSecret: Redacted.make('secret') },
          profile,
        }),
        Layer.succeed(StorefrontSecurity, { hstsIncludeSubDomains: true }),
        hostAdmissionDouble(admitted),
        FetchHttpClient.layer,
        SecureRandom.layerWebCrypto,
        Digest.layerWebCrypto,
      ),
    ),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          [SITEMAP_RELAYS_ENV]: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(relays),
        }),
      ),
    ),
  );

const admittedHere = new Map([[Schema.decodeSync(NormalizedHostSchema)(host), bound]]);

/** One request of the application's host; `null` when the relay leaves it to the guard. */
const ask = Effect.fnUntraced(function* ask(
  path: string,
  init: RequestInit = {},
  requestHost = host,
  beforeBody: Effect.Effect<unknown> = Effect.void,
) {
  const headers = new Headers(init.headers);
  headers.set('host', requestHost);
  const answered = yield* answerSitemapRelay(new Request(`https://${requestHost}${path}`, { ...init, headers }));
  if (Option.isNone(answered)) {
    return null;
  }
  const response = answered.value;
  yield* beforeBody;
  const body = yield* Effect.tryPromise(async () => await response.text()).pipe(
    Effect.orElseSucceed(() => 'TRANSFER_FAILED'),
  );
  return { body, headers: response.headers, status: response.status };
});

const relayOf = (origin: string, pathPrefix = '/') => ({ documentUrl: `${origin}${DOCUMENT}`, host, pathPrefix });

it.live('passes the index and a part through with only the conditional header', () =>
  Effect.scoped(
    Effect.gen(function* passThrough() {
      const upstream = yield* publication();
      yield* Effect.gen(function* asked() {
        const index = yield* ask('/sitemap.xml', { headers: { authorization: 'Bearer x', cookie: 'a=b' } });
        expect([index?.status, index?.body]).toEqual([200, INDEX]);
        expect(Object.fromEntries(index?.headers ?? [])).toMatchObject({
          'cache-control': 'no-cache',
          'content-length': String(INDEX.length),
          'content-type': 'application/xml; charset=utf-8',
          etag: TAG,
          'x-content-type-options': 'nosniff',
        });
        expect(Object.keys(upstream.seen[0]?.headers ?? {})).not.toEqual(
          expect.arrayContaining(['authorization', 'cookie']),
        );
        expect(upstream.seen[0]?.headers).toMatchObject({ 'accept-encoding': 'identity' });
        const unchanged = yield* ask('/sitemap.xml', { headers: { 'if-none-match': TAG } });
        expect([unchanged?.status, unchanged?.body, unchanged?.headers.get('etag')]).toEqual([304, '', TAG]);
        const part = yield* ask(`/${PART_FILE}`);
        expect([part?.status, part?.body]).toEqual([200, PART]);
        expect(upstream.seen.at(-1)?.path).toBe(`${DOCUMENT}/parts/${PART_FILE}`);
      }).pipe(Effect.provide(relaying([relayOf(upstream.origin)], admittedHere)));
    }),
  ),
);

it.live('keeps nothing: a withdrawal, a redirect and an aborted transfer are never answered with a document', () =>
  Effect.scoped(
    Effect.gen(function* nothingKept() {
      const upstream = yield* publication();
      yield* Effect.gen(function* asked() {
        expect((yield* ask('/sitemap.xml'))?.status).toBe(200);
        // What the publication stops serving stops here with the next request.
        upstream.state.answers = 'WITHDRAWN';
        const gone = yield* ask('/sitemap.xml', { headers: { 'if-none-match': TAG } });
        expect([gone?.status, gone?.body, gone?.headers.get('cache-control')]).toEqual([404, NOT_FOUND, 'no-store']);
        const withdrawnHead = yield* ask('/sitemap.xml', { method: 'HEAD' });
        expect([withdrawnHead?.status, withdrawnHead?.body]).toEqual([404, '']);
        upstream.state.answers = 'REDIRECT';
        const redirected = yield* ask('/sitemap.xml');
        expect([redirected?.status, redirected?.headers.get('location')]).toEqual([503, null]);
        // A transfer the publication aborts is aborted here too, never ended as a shorter file.
        upstream.state.answers = 'CUT';
        const cut = yield* ask('/sitemap.xml', {}, host, upstream.cut);
        expect([cut?.status, cut?.body]).toEqual([200, 'TRANSFER_FAILED']);
      }).pipe(Effect.provide(relaying([relayOf(upstream.origin)], admittedHere)));
    }),
  ),
);

it.live('states its relay, names the index in robots.txt and serves a scope below a path prefix', () =>
  Effect.scoped(
    Effect.gen(function* stated() {
      const upstream = yield* publication();
      yield* Effect.gen(function* asked() {
        const statement = yield* ask('/shop/.well-known/ontos-sitemap-relay.json');
        expect([statement?.status, statement?.headers.get('cache-control')]).toEqual([200, 'no-store']);
        const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(SitemapRelayStatementSchema))(
          statement?.body ?? '',
        );
        expect(decoded).toMatchObject({
          application: {
            storefrontAppId: application.storefrontAppId,
            storefrontApplicationId: application.storefrontApplicationId,
          },
          host,
          pathPrefix: '/shop',
        });
        expect(decoded.documentKeyDigest).toBe(createHash('sha256').update(KEY).digest('hex'));
        expect(statement?.body).not.toContain(KEY);
        const robots = yield* ask('/robots.txt');
        expect(robots?.body).toBe(`User-agent: *\nDisallow:\nSitemap: https://${host}/shop/sitemap.xml\n`);
        const index = yield* ask('/shop/sitemap.xml');
        expect([index?.status, index?.body]).toEqual([200, INDEX]);
        const posted = yield* ask('/shop/sitemap.xml', { method: 'POST' });
        expect([posted?.status, posted?.headers.get('allow')]).toEqual([405, 'GET, HEAD']);
        // Everything else stays with the guard, which resolves it as an address.
        expect(yield* ask('/sitemap.xml')).toBeNull();
        expect(yield* ask('/shop/deeper/sitemap.xml')).toBeNull();
        expect(yield* ask('/shop/sitemap.xml', {}, 'other.example.test')).toBeNull();
      }).pipe(Effect.provide(relaying([relayOf(upstream.origin, '/shop')], admittedHere)));
    }),
  ),
);

it.live('serves nothing on a host the Registry does not bind to this application now', () =>
  Effect.scoped(
    Effect.gen(function* unbound() {
      const upstream = yield* publication();
      yield* Effect.gen(function* asked() {
        for (const path of ['/sitemap.xml', `/${PART_FILE}`, '/robots.txt', '/.well-known/ontos-sitemap-relay.json']) {
          // A consumer that fetched the file before the binding was revoked asks again with its validator.
          for (const init of [{}, { method: 'HEAD' }, { headers: { 'if-none-match': TAG } }]) {
            const answered = yield* ask(path, init);
            expect([answered?.status, answered?.body], path).toEqual([404, '']);
          }
        }
        expect(upstream.seen).toEqual([]);
      }).pipe(Effect.provide(relaying([relayOf(upstream.origin)], new Map())));
    }),
  ),
);

it.live('drops a released host without disrupting the remaining sitemap', () =>
  Effect.scoped(
    Effect.gen(function* released() {
      const upstream = yield* publication();
      const active = relayOf(upstream.origin);
      const stale = { ...active, host: 'other.example.test' };
      yield* Effect.gen(function* requested() {
        expect((yield* SitemapRelays).map((relay) => relay.host)).toEqual([host]);
        const head = yield* ask('/sitemap.xml', { method: 'HEAD' });
        expect([head?.status, head?.body, head?.headers.get('etag')]).toEqual([200, '', TAG]);
        expect((yield* ask('/sitemap.xml'))?.body).toBe(INDEX);
      }).pipe(Effect.provide(relaying([active, stale], admittedHere)));
    }),
  ),
);

it.effect('does not start with a repeated scope or another kind of address', () =>
  Effect.gen(function* refused() {
    const document = `https://ontos.example.test${DOCUMENT}`;
    for (const relays of [
      [
        { documentUrl: document, host, pathPrefix: '/' },
        { documentUrl: document, host, pathPrefix: '/' },
      ],
      [{ documentUrl: 'https://ontos.example.test/elsewhere', host, pathPrefix: '/' }],
      [{ documentUrl: `http://ontos.example.test${DOCUMENT}`, host, pathPrefix: '/' }],
      [{ documentUrl: document, host, pathPrefix: '/shop/' }],
    ]) {
      const built = yield* Effect.void.pipe(Effect.provide(relaying(relays, admittedHere)), Effect.exit);
      expect(Exit.isFailure(built)).toBe(true);
    }
  }),
);
