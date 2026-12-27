import { NodeHttpServer } from '@effect/platform-node';
import { Context, Effect, Layer } from 'effect';
import { FetchHttpClient, HttpBody, HttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { expect, it } from 'effect-rstest';
import { demoHttpServer } from '../demo-router.mts';

const tcpPort = (address: NetAddress.SocketAddress) =>
  NetAddress.isInetAddress(address) ? Effect.succeed(address.port) : Effect.die('Expected TCP');

const upstream = Effect.fn('upstream')(function* serve(name: string) {
  const app = Effect.gen(function* echo() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { headers } = request;
    return HttpServerResponse.text(`${name} ${request.method} ${request.url} ${yield* request.text}`, {
      headers: {
        'set-cookie': 'session=example; HttpOnly',
        'x-browser-origin': headers['origin'] ?? 'none',
        'x-origin': `${headers['x-forwarded-proto']}://${headers['host']}`,
        'x-revision': headers['x-ontos-composition-revision'] ?? 'none',
        'x-session': headers['cookie'] ?? 'none',
      },
      status: 201,
    });
  });
  const context = yield* Layer.build(HttpServer.serve(app).pipe(Layer.provideMerge(NodeHttpServer.layerTest)));
  return yield* tcpPort(Context.get(context, HttpServer.HttpServer).address);
});

it.live('serves readiness locally and exposes only Shell, browser assets and public API mounts', () =>
  Effect.gen(function* routes() {
    const publicOrigin = 'https://demo.example:8443';
    const shellPort = yield* upstream('shell');
    const modules = [
      { appId: 'catalog', browser: true, port: yield* upstream('catalog') },
      { appId: 'commerce-storefront-api', browser: false, port: yield* upstream('storefront') },
    ];
    let revision = 'a'.repeat(64);
    const server = yield* NodeHttpServer.make(
      () => demoHttpServer({ modules, publicOrigin, shellPort }, () => revision),
      {
        host: '127.0.0.1',
        port: 0,
      },
    );
    const base = `http://127.0.0.1:${yield* tcpPort(server.address)}`;
    const ready = yield* HttpClient.get(`${base}/_host/ready`);
    expect(ready.status).toBe(200);
    expect(yield* ready.text).toBe('ready');

    const headers = { cookie: 'staff=example', 'x-forwarded-proto': 'http' };
    for (const path of ['/', '/cs/login', '/static/js/main.js', '/shell-super-app-api/auth/session']) {
      const page = yield* HttpClient.get(base + path);
      expect(yield* page.text).toBe(`shell GET ${path} `);
    }
    const contacts = yield* HttpClient.get(`${base}/cs/contacts`);
    expect(contacts.headers['x-revision']).toBe(revision);
    revision = 'b'.repeat(64);
    const project = yield* HttpClient.get(`${base}/en/projects/create-project`);
    expect(project.headers['x-revision']).toBe(revision);
    const pinned = yield* HttpClient.get(`${base}/cs/contacts`, {
      headers: { 'x-ontos-composition-revision': 'a'.repeat(64) },
    });
    expect(pinned.headers['x-revision']).toBe('a'.repeat(64));
    const api = '/shell-super-app-api/module-api/catalog/build-1/catalog-api/items?page=1';
    const response = yield* HttpClient.post(base + api, { body: HttpBody.text('payload'), headers });
    expect(response.headers['x-revision']).toBe('none');
    expect(response.status).toBe(201);
    expect(response.headers['x-origin']).toBe(publicOrigin);
    expect(response.headers['x-session']).toBe(headers.cookie);
    expect(response.headers['set-cookie']).toContain('session=example');
    expect(yield* response.text).toBe(`shell POST ${api} payload`);

    const intake = '/shell-super-app-api/telemetry';
    for (const suffix of ['enabled', 'v1/logs', 'v1/metrics', 'v1/traces']) {
      const path = `${intake}/${suffix}`;
      const batch = yield* HttpClient.post(base + path, {
        body: HttpBody.text('{}'),
        headers: { ...headers, origin: publicOrigin },
      });
      expect(batch.status, path).toBe(201);
      expect(batch.headers['x-session']).toBe(headers.cookie);
      expect(batch.headers['x-browser-origin']).toBe(publicOrigin);
      expect(yield* batch.text).toBe(`shell POST ${path} {}`);
      expect((yield* HttpClient.get(base + path)).status).toBe(404);
    }
    for (const path of ['/telemetry/enabled', `${intake}/v1/profiles`, `${intake}/v1/logs/extra`]) {
      expect((yield* HttpClient.post(base + path)).status, path).toBe(404);
    }

    for (const file of [
      '/mf-manifest.json',
      '/remoteEntry.js',
      '/static/js/async/chunk.js?v=1',
      '/static/js/async/(lang)/$.e213690cdf.js',
      '/static/css/async/chunk.css',
    ]) {
      const remote = yield* HttpClient.get(`${base}/_m/catalog${file}`, { headers });
      expect(yield* remote.text).toBe(`catalog GET ${file} `);
      expect(remote.headers['x-session']).toBe('none');
      expect(remote.headers['set-cookie']).toBeUndefined();
    }
    const markets = '/commerce-storefront-api-api/storefront/v1/markets';
    const storefront = yield* HttpClient.get(base + markets);
    expect(yield* storefront.text).toBe(`storefront GET ${markets} `);

    for (const path of [
      '/_host/active',
      '/.well-known/ontos-shell-runtime.json',
      '/_m/unknown/remoteEntry.js',
      '/_m/commerce-storefront-api/mf-manifest.json',
      '/_m/catalog/.well-known/ontos-module-manifest.json',
      '/_m/catalog/catalog-api/items',
      '/_m/catalog/static/%2e%2e%2fcatalog-api/items.js',
      '/catalog-api/items',
      '/shell-super-app-api/auth/delegated/gateway-context',
      '/shell-super-app-api/core/operations/asset-current',
      '/api/symmy/v1/customers',
      '/api/payment/v1/auth/session',
    ]) {
      expect((yield* HttpClient.get(base + path)).status, path).toBe(404);
    }
    expect((yield* HttpClient.post(`${base}/_host/ready`)).status).toBe(404);
    expect((yield* HttpClient.post(`${base}/_m/catalog/remoteEntry.js`)).status).toBe(404);
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);
