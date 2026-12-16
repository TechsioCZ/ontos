import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { NodeHttpServer, NodeServices } from '@effect/platform-node';
import { CsrfTokens } from '@app/storefront-foundation/bff';
import {
  STOREFRONT_CLIENT_ID_ENV,
  STOREFRONT_CLIENT_SECRET_ENV,
  STOREFRONT_DEPLOYMENT_PROFILE_ENV,
  StorefrontDeploymentProfileSchema,
} from '@app/storefront-foundation/host';
import { StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { Context, Deferred, Effect, Layer, Redacted, Schema, Stream } from 'effect';
import { Kdf, Mac, SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

/**
 * The application's own production server, built by `modern build` and started by `modern serve`, with the guard in
 * front of the framework as `server/modern.server.ts` registers it. Nothing of the framework is a double: the response
 * of every request below is the real server's. D24 is a loopback HTTP fixture. The same production server must
 * re-read the binding on each request, including a change made during the test.
 */
const APP = fileURLToPath(new URL('../../', import.meta.url));
const SECRET = 'served-test-secret-that-never-reaches-a-client';
/** The host the deployment approves; the server is reached through it, and through its address for a host it does not. */
const HOST = 'localhost';
const UNAPPROVED_HOST = '127.0.0.1';

const PROFILE = JSON.stringify({
  application: {
    storefrontAppId: 'reference-shop',
    storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
    tenantId: '0198c000-0000-7000-8000-000000000001',
  },
  approvedHosts: [{ host: HOST, origin: `http://${HOST}` }],
  contentUses: { homepage: [], product: [] },
  d24: {
    apiBaseUrl: 'https://api.example.test/commerce-storefront-api-api',
    channel: 'B2C',
    tokenUrl: 'https://api.example.test/shell-super-app-api/auth/oauth2/token',
  },
  ingress: { hostSource: 'TRUSTED_FORWARDED_HOST' },
  languages: [
    {
      catalogLocale: 'cs-CZ',
      language: 'cs-CZ',
      namespaces: { content: 'cs-content', product: 'cs-product', productCategory: 'cs-category' },
      preferredHost: HOST,
      urlSegment: 'cs',
    },
  ],
  profileVersion: 1,
  queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
  reservedPaths: ['/health'],
});

class ApplicationNotBuiltError extends Schema.TaggedError<ApplicationNotBuiltError>()('ApplicationNotBuiltError', {
  message: Schema.String,
}) {}

/** A port per process of the test run, in the range of dynamic ports, so parallel runs on one machine do not meet. */
const servedPort = (): number => 20_000 + (process.pid % 30_000);

const fetchOnce = (port: number, path: string, host = HOST) =>
  Effect.promise(async () => {
    const response = await fetch(`http://${HOST}:${port}${path}`, {
      headers: { 'x-forwarded-host': host },
      redirect: 'manual',
    });
    return { body: await response.text(), headers: response.headers, status: response.status };
  });

/**
 * A request the way a client may send it and `fetch` may not: its own method and `Host` header, as the server's own
 * address, with `curl` writing the response head and body as they came.
 */
const rawRequest = (port: number, method: string, host: string) =>
  Effect.gen(function* raw() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner.string(
      ChildProcess.make('curl', [
        '--silent',
        '--show-error',
        '--include',
        '--max-time',
        '10',
        '--request',
        method,
        '--header',
        `X-Forwarded-Host: ${host}`,
        `http://127.0.0.1:${port}/cs`,
      ]),
    );
  });

/** Starts the real server on a free port and waits until it answers; its log is collected for the test to read. */
const serving = Effect.gen(function* start() {
  if (!existsSync(`${APP}dist/server/modern.server.js`)) {
    return yield* new ApplicationNotBuiltError({
      message: 'The application is not built: run its build first. A served test never passes without a server.',
    });
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const port = servedPort();
  const {
    approvedHosts,
    languages,
    profileVersion: _version,
    queryClasses: { measurementParameters, measurementPrefixes },
    ...connection
  } = Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontDeploymentProfileSchema))(PROFILE);
  const owner = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  const address = yield* Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Int }))(owner.address);
  const base = `http://localhost:${String(address.port)}`;
  const market = {
    marketId: '33333333-3333-4333-8333-333333333333',
    sellingLegalEntityId: '55555555-5555-4555-8555-555555555555',
  };
  let enabled = true;
  const paths: string[] = [];
  yield* owner.serve(
    HttpServerRequest.HttpServerRequest.use((request) =>
      Effect.gen(function* reply() {
        const url = new URL(request.url, base);
        paths.push(url.pathname + url.search);
        if (url.pathname === '/token') {
          return yield* HttpServerResponse.json({ access_token: 'test-only', expires_in: 300, token_type: 'Bearer' });
        }
        if (url.pathname.endsWith('/context') && url.search === '?view=routing') {
          return yield* HttpServerResponse.json({
            ...connection.application,
            hosts: approvedHosts.map(({ host }) => ({ host, revision: 1 })),
            routing: { indexable: false, languages: enabled ? languages : [] },
          });
        }
        if (url.pathname.endsWith('/context') && !url.searchParams.has('view')) {
          return yield* HttpServerResponse.json({
            channel: 'B2C',
            choices: [{ channel: 'B2C', ...market }],
            market: { ...market, selectionSource: 'SOLE_ELIGIBLE' },
            status: 'RESOLVED',
          });
        }
        if (url.pathname.endsWith('/context') && url.searchParams.get('view') === 'routing') {
          const path = url.searchParams.get('path');
          if (path === '/cs/outage') {
            return HttpServerResponse.empty({ status: 503 });
          }
          if (path === '/cs/gone') {
            return yield* HttpServerResponse.json({ _tag: 'GONE' });
          }
          if (path !== null && !['/cs', '/cs/old', '/cs/promo'].includes(path)) {
            return yield* HttpServerResponse.json({ _tag: 'UNKNOWN' });
          }
          return yield* HttpServerResponse.json({
            _tag: 'FOUND',
            disposition:
              new Map([
                ['/cs/promo', 'TEMPORARY'],
                ['/cs/old', 'PERMANENT'],
              ]).get(path ?? '') ?? 'CANONICAL',
            host: HOST,
            language: 'cs-CZ',
            path: '/cs',
            revision: 2,
            target: { kind: 'HOMEPAGE' },
          });
        }
        return HttpServerResponse.empty({ status: 404 });
      }),
    ),
  );
  const runtimeProfile = JSON.stringify({
    ...connection,
    d24: { ...connection.d24, apiBaseUrl: `${base}/api`, tokenUrl: `${base}/token` },
    queryClasses: { measurementParameters, measurementPrefixes },
  });
  const handle = yield* spawner.spawn(
    ChildProcess.make('./node_modules/.bin/modern', ['serve'], {
      cwd: APP,
      env: {
        NODE_ENV: 'production',
        [STOREFRONT_CLIENT_ID_ENV]: 'served-test-client',
        [STOREFRONT_CLIENT_SECRET_ENV]: SECRET,
        [STOREFRONT_DEPLOYMENT_PROFILE_ENV]: runtimeProfile,
        STOREFRONT_PORT: String(port),
      },
      extendEnv: true,
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    }),
  );
  const log: string[] = [];
  const listening = yield* Deferred.make<boolean>();
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.decodeText(Stream.merge(handle.stdout, handle.stderr)), (chunk) =>
      Effect.gen(function* collect() {
        log.push(chunk);
        if (chunk.includes('Local:')) {
          yield* Deferred.succeed(listening, true);
        }
      }),
    ),
  );
  // The server prints its address once it is ready: no timer is needed to find that out.
  yield* Deferred.await(listening);
  return {
    disable: () => {
      enabled = false;
    },
    enable: () => {
      enabled = true;
    },
    log,
    paths,
    port,
  };
});

/** A token of the served deployment: it is derived from the client secret, which this test gave the server. */
const issuedToken = Effect.gen(function* mint() {
  return Redacted.value(yield* (yield* CsrfTokens).mint({ host: HOST }));
}).pipe(
  Effect.provide(
    CsrfTokens.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(StorefrontDeployment, {
            credentials: { clientId: Redacted.make('served-test-client'), clientSecret: Redacted.make(SECRET) },
            profile: Schema.decodeUnknownSync(Schema.fromJsonString(StorefrontDeploymentProfileSchema))(PROFILE),
          }),
          SecureRandom.layerWebCrypto,
          Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
          Kdf.layerWebCrypto,
        ),
      ),
    ),
  ),
);

/** The Market choice form as a browser submits it from the storefront's own page, or from another origin. */
const submitChoice = (port: number, token: string, origin: string) =>
  Effect.promise(async () => {
    const response = await fetch(`http://${HOST}:${port}/cs`, {
      body: new URLSearchParams({ market: `${token} market-cz:0198c000-0000-7000-8000-0000000000a1` }),
      headers: { cookie: `__Host-ontos-csrf=${token}`, origin, 'x-forwarded-host': HOST },
      method: 'POST',
      redirect: 'manual',
    });
    await response.text();
    return response;
  });

const REVEALING = ['server', 'server-timing', 'x-modernjs-render', 'x-powered-by', 'x-processed-by'];

it.effect(
  'answers every kind of request of the real server through the guard, with the safe headers and nothing of the framework',
  () =>
    Effect.scoped(
      Effect.gen(function* realServer() {
        const { disable, enable, log, paths, port } = yield* serving;
        const page = yield* fetchOnce(port, '/cs/outage');
        const unapproved = yield* fetchOnce(port, '/cs', UNAPPROVED_HOST);
        const reserved = yield* fetchOnce(port, '/health');
        const missing = yield* fetchOnce(port, '/static/js/not-built.js');
        for (const response of [page, unapproved, reserved, missing]) {
          expect(response.headers.get('x-content-type-options')).toBe('nosniff');
          expect(response.headers.get('strict-transport-security')).toContain('max-age=');
          expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
          for (const name of REVEALING) {
            expect(response.headers.get(name)).toBeNull();
          }
        }
        // A host the deployment does not approve is an absent address; an approved one finds no resolution, and fails closed.
        expect(unapproved.status).toBe(404);
        expect(page.status).toBe(503);
        expect(page.headers.get('cache-control')).toBe('no-store');
        expect(page.body).not.toContain('<script');
        expect(reserved.headers.get('cache-control')).toBe('no-store');
        expect(log.join('')).not.toContain(SECRET);
        expect(log.join('')).not.toMatch(/unhandled|UnhandledPromiseRejection/iu);
        expect(paths.some((path) => path.includes('view=routing') && path.includes('language='))).toBe(true);
        expect((yield* fetchOnce(port, '/cs/missing')).status).toBe(404);
        expect((yield* fetchOnce(port, '/cs/gone')).status).toBe(410);
        const promo = yield* fetchOnce(port, '/cs/promo');
        expect(promo.status).toBe(307);
        expect(promo.headers.get('location')).toBe('http://localhost/cs');
        expect((yield* fetchOnce(port, '/cs/old')).status).toBe(308);
        const home = yield* fetchOnce(port, '/cs');
        expect(home.status).toBe(200);
        expect(home.headers.get('x-robots-tag')).toContain('noindex');
        expect(home.body).toContain('noindex,nofollow');
        expect(home.body).not.toContain('rel="canonical"');
        disable();
        const hidden = yield* fetchOnce(port, '/cs/promo');
        expect(hidden.status).toBe(404);
        expect(hidden.headers.get('location')).toBeNull();
        expect((yield* fetchOnce(port, '/cs')).status).toBe(404);
        enable();
        expect((yield* fetchOnce(port, '/cs')).status).toBe(200);
        expect((yield* fetchOnce(port, '/cs/promo')).status).toBe(307);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 120_000 },
);

it.effect(
  'answers a method and a host the framework cannot read with the safe headers, and not with its own bare error',
  () =>
    Effect.scoped(
      Effect.gen(function* unreadable() {
        const { log, port } = yield* serving;
        const answers = [
          { expected: 'HTTP/1.1 405', text: yield* rawRequest(port, 'TRACE', HOST) },
          { expected: 'HTTP/1.1 404', text: yield* rawRequest(port, 'GET', `${HOST}@evil.test`) },
          { expected: 'HTTP/1.1 404', text: yield* rawRequest(port, 'GET', `${HOST}, evil.test`) },
        ];
        for (const { expected, text } of answers) {
          expect(text.startsWith(expected), text).toBe(true);
          expect(text.toLowerCase()).toContain('x-content-type-options: nosniff');
          expect(text.toLowerCase()).toContain("frame-ancestors 'none'");
          expect(text.toLowerCase()).toContain('cache-control: no-store');
          expect(text).not.toContain('Error:');
          expect(text).not.toContain('evil.test');
        }
        expect(log.join('')).not.toContain('TypeError');
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 120_000 },
);

// Live: the server dates a token against the real clock, so the test's own token is dated by it too.
it.live(
  'takes a visitor’s Market choice on the real server, and nothing from another origin',
  () =>
    Effect.scoped(
      Effect.gen(function* choice() {
        const { port } = yield* serving;
        const token = yield* issuedToken;
        const forged = yield* submitChoice(port, token, 'https://evil.example');
        expect(forged.status).toBe(403);
        expect(forged.headers.getSetCookie()).toEqual([]);
        const chosen = yield* submitChoice(port, token, `http://${HOST}`);
        expect(chosen.status).toBe(303);
        expect(chosen.headers.get('location')).toBe(`http://${HOST}/cs`);
        expect(chosen.headers.getSetCookie().join('')).toContain('ontos-market=');
        expect(chosen.headers.get('cache-control')).toBe('no-store');
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  { timeout: 120_000 },
);
