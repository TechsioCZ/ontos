import type { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

import { NodeServices } from '@effect/platform-node';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import {
  Clock,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Predicate,
  Ref,
  Schema,
} from 'effect';
import { HttpClient, HttpClientResponse, HttpServerRequest } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { build } from 'esbuild';
import { parseDocument } from 'yaml';

import {
  AppHostError,
  BOOT_COMPILE_CACHE,
  containerCompileCache,
  awaitSupersedingRevision,
  CONTROL_PORT,
  derivedEnvironment,
  finiteProcessEnvironment,
  hostApplication,
  hostControlApplication,
  processEnvironment,
  relayResponseHeaders,
  moduleCredentialCallersOf,
  observeBootOwners,
  routeRequest,
  reconcileFixtures,
  serveWithFixtures,
  waitForReplicas,
} from '../zerops/app-host.mts';
import { AppHostBootRefused, BOOT_REFUSAL_RECHECK, untilBootAccepted } from '../zerops/boot-refusal.mts';
import { demoFixturesEnabled, n1StorefrontOrigin } from '../zerops/deployment-profile.mts';
import { hostedUnits } from '../zerops/hosted-units.mts';
import { imageCredentialEnvironment } from '../zerops/image-credentials.mts';
import { makeHostRefusalLog } from '../zerops/host-refusal-log.mts';
import { balanceProcesses, httpProcessesFor, unitProcessPlan } from '../zerops/http-processes.mts';
import { makeSupersedeDrain } from '../zerops/supersede-drain.mts';
import type { ReleaseIntent, Topology } from '../zerops/hosted-units.mts';
import { asciiSource, ownerEntrySource, sharedCommonJsViews } from '../zerops/owner-entry.mts';

const CONTAINER_COMPILE_CACHE = '/var/cache/container';

const PARTY_REGISTRY = 'party-registry';
const COMMERCE_SEARCH = 'commerce-search';
const SHELL_ID = 'shell-super-app';
const COMMERCE_CUSTOMER_CONTEXT = 'commerce-customer-context';
const ORIGIN = 'https://ontos.example.com';
const DIST = '/abs/app/dist';
const resolvePackage = (specifier: string) => `/abs/app/node_modules/${specifier}/index.js`;

it.effect('settlement refusal cannot hold readiness and retries stop after five growing pauses', () =>
  Effect.gen(function* settlementRetries() {
    const attempts: number[] = [];
    const done = yield* Deferred.make<true>();
    const start = yield* Clock.currentTimeMillis;
    const refuse = Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => {
        attempts.push((now - start) / 60_000);
        return Effect.fail(new AppHostError({ reason: 'refused' }));
      }),
    );
    const settlement = reconcileFixtures([{ kind: 'dead-job-settlement', run: refuse }], [], Effect.succeed(true)).pipe(
      Effect.ensuring(Deferred.succeed(done, true)),
    );
    expect(yield* serveWithFixtures(Effect.succeed('ready'), settlement, yield* Deferred.make<true>())).toBe('ready');
    yield* TestClock.adjust(Duration.minutes(40));
    yield* Deferred.await(done);
    expect(attempts).toEqual([0, 1, 3, 8, 18, 33]);
  }),
);

it.effect('only the refused permission keeps retrying, not successful background work', () =>
  Effect.gen(function* isolatedRetries() {
    const calls: string[] = [];
    const record = (kind: string) =>
      Effect.sync(() => {
        calls.push(kind);
      });
    const permission = {
      kind: 'customer-authority',
      run: record('customer').pipe(Effect.andThen(Effect.fail(new AppHostError({ reason: 'refused' })))),
    };
    const task = reconcileFixtures(
      [{ kind: 'tenant-themes', run: record('theme') }],
      [permission],
      Effect.succeed(true),
    );
    const fiber = yield* Effect.forkChild(task);
    yield* TestClock.adjust(Duration.minutes(40));
    yield* Fiber.join(fiber);
    expect(calls).toEqual(['theme', 'customer', 'customer', 'customer', 'customer', 'customer']);
  }),
);

it.effect('checks the authority again before retrying an enrollment even before the watch notices takeover', () =>
  Effect.gen(function* takeover() {
    let writes = 0;
    const retry = reconcileFixtures(
      [],
      [
        {
          kind: 'source-policies',
          run: Effect.sync(() => {
            writes += 1;
          }),
        },
      ],
      Effect.succeed(false),
    );
    const fiber = yield* Effect.forkChild(retry);
    yield* TestClock.adjust(Duration.minutes(1));
    yield* Fiber.join(fiber);
    expect(writes).toBe(0);
  }),
);

it.effect('does not await a stuck fixture, stops it on supersession and propagates release gate failures', () =>
  Effect.gen(function* fixtureLifetime() {
    const superseded = yield* Deferred.make<true>();
    const started = yield* Deferred.make<true>();
    const stopped = yield* Deferred.make<true>();
    const fixture = reconcileFixtures(
      [],
      [
        {
          kind: 'customer-authority',
          run: Deferred.succeed(started, true).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(stopped, true)),
          ),
        },
      ],
      Effect.succeed(true),
    );
    const refused = Effect.fail(new AppHostError({ reason: 'release access refused' }));
    expect((yield* Effect.flip(serveWithFixtures(refused, fixture, superseded))).reason).toBe('release access refused');
    expect(yield* Deferred.isDone(started)).toBe(false);
    expect(yield* serveWithFixtures(Effect.succeed('ready'), fixture, superseded)).toBe('ready');
    yield* TestClock.adjust(Duration.minutes(1));
    yield* Deferred.await(started);
    yield* Deferred.succeed(superseded, true);
    yield* Deferred.await(stopped);
  }),
);

it.effect('rejects credential URLs and native login POSTs at the public host before forwarding to any owner', () =>
  Effect.gen(function* publicCredentialGuard() {
    const published = yield* Ref.make(false);
    for (const [method, path] of [
      ['GET', '/cs/login?login=x&password=y'],
      ['GET', '/shell-super-app-api/oauth?client_secret=y'],
      ['GET', '/_m/crm/private?api_key=y'],
      ['POST', '/en/login'],
    ] as const) {
      const response = yield* hostApplication(
        new Map(),
        published,
        Effect.succeed(Option.none()),
        makeHostRefusalLog(),
        makeSupersedeDrain(),
        {
          owners: balanceProcesses(1),
          search: balanceProcesses(1),
          searchPorts: new Set(),
          shell: balanceProcesses(1),
        },
      ).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request(`https://stage.test${path}`, { method })),
        ),
      );
      expect(response.status).toBe(303);
      expect(response.headers['location']).toBe(path.startsWith('/en/') ? '/en/login' : '/cs/login');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
    }
  }),
);

const requestAt = (path: string) =>
  Effect.provideService(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(new Request(`http://127.0.0.1${path}`)),
  );

it.effect('public readiness identifies only the serving checkout, never an unavailable or malformed release', () =>
  Effect.gen(function* servingCheckout() {
    const revision = '2'.repeat(40);
    const ready = yield* Ref.make(true);
    const serve = (stamp: string) =>
      hostApplication(
        new Map(),
        ready,
        Effect.succeed(Option.some('approved')),
        makeHostRefusalLog(),
        makeSupersedeDrain(),
        {
          owners: balanceProcesses(1),
          search: balanceProcesses(1),
          searchPorts: new Set(),
          shell: balanceProcesses(1),
        },
        stamp,
      ).pipe(requestAt('/_host/ready'));
    const header = 'x-ontos-deployment-sha';
    const response = yield* serve(`${revision}\n`);
    expect(response.status).toBe(200);
    expect(response.headers[header]).toBe(revision);
    expect((yield* serve(`${revision}\nother`)).headers[header]).toBeUndefined();
    yield* Ref.set(ready, false);
    const unavailable = yield* serve(revision);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers[header]).toBeUndefined();
  }),
);

it.effect('the control port answers probes from the start and never serves application traffic', () =>
  Effect.gen(function* controlPort() {
    const readiness = requestAt('/_host/ready');
    const published = yield* Ref.make(false);
    const snapshot = yield* Ref.make(Option.some('approved'));
    const control = hostControlApplication(published, Ref.get(snapshot), makeHostRefusalLog());
    expect((yield* control.pipe(requestAt('/_host/live'))).status).toBe(200);
    expect((yield* control.pipe(readiness)).status).toBe(503);
    for (const path of ['/shell-super-app-api/auth/api-key/gateway-read', '/cs', '/_m/crm/mf-manifest.json']) {
      expect((yield* control.pipe(requestAt(path))).status).toBe(404);
    }
    yield* Ref.set(published, true);
    expect((yield* control.pipe(readiness)).status).toBe(200);
    yield* Ref.set(snapshot, Option.none());
    expect((yield* control.pipe(readiness)).status).toBe(503);
    expect((yield* control.pipe(requestAt('/_host/live'))).status).toBe(200);
    yield* Ref.set(snapshot, Option.some('renewed'));
    expect((yield* control.pipe(readiness)).status).toBe(200);
    const unavailable = hostControlApplication(published, Effect.fail('authority unavailable'), makeHostRefusalLog());
    expect((yield* unavailable.pipe(readiness)).status).toBe(503);
  }),
);

const authorityRow = (revision: string, phase = 'active') => Effect.succeed(Option.some({ phase, revision }));

it.live('a host notices the release that replaced it, ignoring failed reads and its own revision', () =>
  Effect.gen(function* supersedingRevision() {
    const answers: readonly Effect.Effect<Option.Option<{ phase: string; revision: string }>, string>[] = [
      authorityRow('own'),
      Effect.fail('database unavailable'),
      Effect.succeed(Option.none()),
      authorityRow('own', 'draining'),
      authorityRow('own'),
      authorityRow('newer'),
    ];
    const reads = yield* Ref.make(0);
    const authority = Ref.getAndUpdate(reads, (count) => count + 1).pipe(
      Effect.flatMap((count) => answers[Math.min(count, answers.length - 1)] ?? Effect.die('no answer')),
    );
    const observed = yield* Ref.make<readonly boolean[]>([]);
    const observe = (refused: boolean) => Ref.update(observed, (all) => [...all, refused]);
    expect(yield* awaitSupersedingRevision('own', authority, observe, Duration.millis(1))).toBe('newer');
    expect(yield* Ref.get(reads)).toBe(answers.length);
    // Core refuses the release while its own row drains and once another revision holds it; a failed read says nothing.
    expect(yield* Ref.get(observed)).toStrictEqual([false, true, false, true]);
  }),
);

describe('relayResponseHeaders', () => {
  it('keeps a Shell document private: no-store stays no-store, and an HTML answer is never kept for good', () => {
    const html = 'text/html; charset=utf-8';
    const document = { 'cache-control': 'no-store', 'content-type': html };
    for (const url of ['/cs/prodej/objednavky', '/static/js/main.0123abcd.js', '/static/main.0123abcd.html']) {
      expect(relayResponseHeaders(200, document, url)).toStrictEqual(document);
    }
    // Even an HTML answer that names no caching of its own at a hashed path is not made cacheable by the host.
    expect(relayResponseHeaders(200, { 'content-type': html }, '/static/main.0123abcd.html')).toStrictEqual({
      'content-type': html,
    });
  });

  it('closes the caller connection on an unavailable owner answer so its retry can reach another container', () => {
    const upstream = { connection: 'keep-alive', 'content-type': 'application/json', 'keep-alive': 'timeout=5' };
    expect(relayResponseHeaders(503, upstream)).toStrictEqual({
      connection: 'close',
      'content-type': 'application/json',
    });
  });

  it('never passes on the drain headers only a host sets', () => {
    expect(
      relayResponseHeaders(200, { etag: '"a"', 'x-ontos-drain-forwarded': '1', 'x-ontos-drain-refused': 'draining' }),
    ).toStrictEqual({ etag: '"a"' });
  });

  it('never relays server-timing to a public caller, from a module owner or from the Shell', () => {
    expect(
      relayResponseHeaders(200, {
        'content-type': 'application/json',
        'server-timing': 'owner-total;dur=40, owner-gate;dur=12, owner-sql-count;dur=7',
      }),
    ).toStrictEqual({ 'content-type': 'application/json' });
    expect(relayResponseHeaders(503, { 'server-timing': 'key-verify;dur=3' })).toStrictEqual({ connection: 'close' });
  });

  it('keeps the caller connection reusable for every other answer and drops hop-by-hop headers', () => {
    expect(relayResponseHeaders(200, { connection: 'keep-alive', etag: '"a"' })).toStrictEqual({
      etag: '"a"',
    });
  });

  const hashedShellFile = '/static/js/async/gn.5d3189321f.js';
  const script = { 'content-type': 'text/javascript' };

  it('lets a browser keep build output named by its content hash, of the Shell and of a module', () => {
    const kept = { 'cache-control': 'public, max-age=31536000, immutable', ...script };
    expect(relayResponseHeaders(200, script, hashedShellFile)).toStrictEqual(kept);
    expect(
      relayResponseHeaders(200, script, '/_m/merchandise/static/js/async/(lang)/prodej/page.c887205b16.js?v=1'),
    ).toStrictEqual(kept);
  });

  it('adds no caching to anything whose name does not change with its bytes, or that did not answer 200', () => {
    for (const url of [
      '/_m/merchandise/remoteEntry.js',
      '/_m/merchandise/mf-manifest.json',
      '/static/js/index.js',
      '/cs/prodej/objednavky',
      '/shell-super-app-api/static/report.5d3189321f.js',
      '/static/report.5d3189321f.js',
    ]) {
      expect(relayResponseHeaders(200, script, url)).toStrictEqual(script);
    }
    expect(relayResponseHeaders(404, script, hashedShellFile)).toStrictEqual(script);
    expect(relayResponseHeaders(200, script)).toStrictEqual(script);
  });

  it('never lets a browser keep a page, even at an address that looks like a build file', () => {
    // The Shell does not redirect `/static/…`, so this address reaches a signed-in page route with `static` as language.
    const page = { 'content-type': 'text/html; charset=UTF-8' };
    expect(relayResponseHeaders(200, page, '/static/resources/a/b/c.abcdef1234.js')).toStrictEqual(page);
    expect(relayResponseHeaders(200, script, '/static/resources/a/b/c.abcdef1234.js')).toStrictEqual(script);
    expect(relayResponseHeaders(200, page, hashedShellFile)).toStrictEqual(page);
    expect(relayResponseHeaders(200, {}, hashedShellFile)).toStrictEqual({});
  });

  it('keeps the caching a unit chose itself', () => {
    const upstream = { 'cache-control': 'no-store' };
    expect(relayResponseHeaders(200, upstream, hashedShellFile)).toStrictEqual(upstream);
  });
});

const topology: Topology = {
  shell: { path: 'app/shell' },
  verticals: [
    {
      id: 'crm',
      moduleFederation: { manifestUrl: new URL('http://localhost:4125/mf-manifest.json') },
      path: 'verticals/crm',
    },
    { id: 'pricing', path: 'verticals/pricing', surfaceProfile: 'api-only' },
    {
      id: PARTY_REGISTRY,
      moduleFederation: { manifestUrl: new URL('http://localhost:4102/mf-manifest.json') },
      path: 'verticals/party-registry',
    },
    { id: 'tax', path: 'verticals/tax', surfaceProfile: 'api-only' },
    {
      id: 'inventory',
      moduleFederation: { manifestUrl: new URL('http://localhost:4110/mf-manifest.json') },
      path: 'verticals/inventory',
    },
  ],
};

const intent: ReleaseIntent = {
  modules: [{ appId: 'crm' }, { appId: 'pricing' }, { appId: PARTY_REGISTRY }, { appId: 'tax' }],
};

it.effect('waits for the last private owner even when every shared contract and the other replica serve', () =>
  Effect.gen(function* privateListeners() {
    const units = [
      ...hostedUnits(topology, intent),
      { browser: false, directory: 'verticals/commerce-search', id: COMMERCE_SEARCH, port: 4202 },
    ];
    const seen = new Map<number, string>();
    let serving = false;
    let ready = false;
    const http = HttpClient.make((request, url) => {
      const port = Number(url.port);
      seen.set(port, url.pathname);
      const status = port === 24_125 && !serving ? 503 : 200;
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response('{}', { status })));
    });
    const boot = yield* waitForReplicas(unitProcessPlan(units, { ...httpProcessesFor(4), owners: 2 })).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.tap(() =>
        Effect.sync(() => {
          ready = true;
        }),
      ),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.seconds(2));
    expect(ready).toBe(false);
    expect(seen.get(24_125)).toBe('/.well-known/ontos-module-manifest.json');
    serving = true;
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Fiber.join(boot);
    expect(ready).toBe(true);
    expect(seen.get(13_020)).toBe('/.well-known/ontos-shell-runtime.json');
    expect([...seen.keys()].toSorted((a, b) => a - b)).toEqual([
      13_020, 14_102, 14_125, 14_200, 14_201, 14_202, 24_102, 24_125, 24_200, 24_201,
    ]);
  }),
);

it.effect(
  'observes no artifact on shared ports until every replica serves, and never retries a failed observation',
  () =>
    Effect.gen(function* observeAfterImports() {
      const units = hostedUnits(topology, intent);
      const plan = unitProcessPlan(units, { ...httpProcessesFor(4), owners: 2 });
      const probes = new Set<number>();
      const manifests: number[] = [];
      let loaded = false;
      const http = HttpClient.make((request, url) => {
        const port = Number(url.port);
        const isManifest = url.pathname === '/mf-manifest.json';
        if (isManifest) {
          manifests.push(port);
        } else {
          probes.add(port);
        }
        const unavailable = (port === 24_125 && !loaded) || (port === 4125 && isManifest);
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response('{}', { status: unavailable ? 503 : 200 })),
        );
      });
      const boot = yield* observeBootOwners(units, plan, ORIGIN, Effect.void).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(12));
      expect(units.every(({ port }) => probes.has(port))).toBe(true);
      expect(probes.has(24_125)).toBe(true);
      expect(manifests).toEqual([]);
      loaded = true;
      yield* TestClock.adjust(Duration.seconds(1));
      const problem = yield* Fiber.join(boot);
      expect(Schema.is(AppHostError)(problem)).toBe(true);
      expect(problem).toMatchObject({ reason: 'crm /mf-manifest.json could not be observed' });
      expect(manifests.filter((port) => port === 4125)).toHaveLength(1);
    }),
);

describe('hostedUnits', () => {
  it('serves the Shell first on its fixed port', () => {
    const [shell] = hostedUnits(topology, intent);
    expect(shell).toEqual({ browser: true, directory: 'app/shell', id: SHELL_ID, port: 3020 });
  });

  it('gives each browser vertical the port of its Module Federation manifest', () => {
    const ports = hostedUnits(topology, intent).map(({ id, port }) => [id, port]);
    expect(ports).toContainEqual(['crm', 4125]);
    expect(ports).toContainEqual([PARTY_REGISTRY, 4102]);
  });

  it('gives api-only units 4200, 4201 in topology order', () => {
    const units = hostedUnits(topology, intent);
    expect(units.filter(({ browser }) => !browser).map(({ id, port }) => [id, port])).toEqual([
      ['pricing', 4200],
      ['tax', 4201],
    ]);
  });

  it('excludes units that are not in the release intent', () => {
    const ids = hostedUnits(topology, intent).map(({ id }) => id);
    expect(ids).toEqual([SHELL_ID, 'crm', 'pricing', PARTY_REGISTRY, 'tax']);
    expect(ids).not.toContain('inventory');
  });
});

describe('routeRequest', () => {
  const owners = new Map([
    ['crm', 4125],
    [SHELL_ID, 3020],
  ]);

  it('routes non-module paths to the Shell with the same path', () => {
    expect(Option.getOrUndefined(routeRequest('/cs/crm', owners))).toEqual({ path: '/cs/crm', port: 3020 });
  });

  it('routes a module asset to its owner under the owner root path', () => {
    expect(Option.getOrUndefined(routeRequest('/_m/crm/mf-manifest.json', owners))).toEqual({
      path: '/mf-manifest.json',
      port: 4125,
    });
  });

  it('routes the bare module prefix to the owner root', () => {
    expect(Option.getOrUndefined(routeRequest('/_m/crm', owners))).toEqual({ path: '/', port: 4125 });
  });

  it('keeps owner document routes reachable for lazy rendering', () => {
    expect(Option.getOrUndefined(routeRequest('/_m/crm/cs', owners))).toEqual({ path: '/cs', port: 4125 });
  });

  it('returns none for an unknown app id', () => {
    expect(Option.isNone(routeRequest('/_m/unknown/x', owners))).toBe(true);
  });

  it('returns none for a module path that names the Shell', () => {
    expect(Option.isNone(routeRequest('/_m/shell-super-app/x', owners))).toBe(true);
  });

  it('routes the public Commerce Storefront API to the edge with its path unchanged', () => {
    const withEdge = new Map([...owners, ['commerce-storefront-api', 4210]]);
    const path = '/commerce-storefront-api-api/storefront/v1/product-searches?x=1';
    expect(Option.getOrUndefined(routeRequest(path, withEdge))).toEqual({ path, port: 4210 });
    expect(Option.getOrUndefined(routeRequest('/commerce-storefront-api-apix', withEdge))).toEqual({
      path: '/commerce-storefront-api-apix',
      port: 3020,
    });
    expect(Option.isNone(routeRequest(path, owners))).toBe(true);
  });
});

describe('finiteProcessEnvironment', () => {
  it('keeps one-shot migrators and verifiers on private pools even when the supervisor shares pools', () => {
    const environment = finiteProcessEnvironment({
      MIGRATOR_ONCE: 'true',
      ONTOS_DATABASE_POOL_SHARED: 'true',
    });
    expect(environment['ONTOS_DATABASE_POOL_SHARED']).toBe('false');
    expect(environment['MIGRATOR_ONCE']).toBe('true');
  });

  it('overrides inherited sharing without changing other operator settings', () => {
    expect(finiteProcessEnvironment({ MIGRATOR_ONCE: 'true' })).toEqual({
      MIGRATOR_ONCE: 'true',
      NODE_COMPILE_CACHE: BOOT_COMPILE_CACHE,
      ONTOS_DATABASE_POOL_SHARED: 'false',
    });
  });

  it("shares the boot's compile cache unless the child or the container names one", () => {
    expect(finiteProcessEnvironment({})['NODE_COMPILE_CACHE']).toBe(BOOT_COMPILE_CACHE);
    expect(finiteProcessEnvironment({}, Option.some(CONTAINER_COMPILE_CACHE))['NODE_COMPILE_CACHE']).toBe(
      CONTAINER_COMPILE_CACHE,
    );
    expect(
      finiteProcessEnvironment({ NODE_COMPILE_CACHE: '/var/cache/child' }, Option.some(CONTAINER_COMPILE_CACHE))[
        'NODE_COMPILE_CACHE'
      ],
    ).toBe('/var/cache/child');
  });

  it.effect("reads the container's compile cache setting, and none when it is absent", () =>
    Effect.gen(function* readsContainerSetting() {
      const withSetting = yield* containerCompileCache.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ NODE_COMPILE_CACHE: CONTAINER_COMPILE_CACHE }),
        ),
      );
      expect(withSetting).toEqual(Option.some(CONTAINER_COMPILE_CACHE));
      const without = yield* containerCompileCache.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      );
      expect(without).toEqual(Option.none());
    }),
  );
});

describe('processEnvironment', () => {
  const outboxId = 'outbox-worker-host';
  const imageSecrets = {
    catalog: {
      CORE_MEDIA_IMAGE_S3_ACCESS_KEY_ID: 'catalog-id',
      CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY: 'catalog-key',
    },
    content: {
      CORE_MEDIA_IMAGE_S3_ACCESS_KEY_ID: 'content-id',
      CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY: 'content-key',
    },
    [SHELL_ID]: {
      CORE_MEDIA_IMAGE_S3_ACCESS_KEY_ID: 'lifecycle-id',
      CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY: 'lifecycle-key',
      CORE_MEDIA_S3_SECRET_ACCESS_KEY: 'document-key',
    },
  };

  it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
    suite.effect('limits the actual inherited child environment to the image credentials for that shard', () =>
      Effect.gen(function* inherited() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const merged = processEnvironment(['catalog', 'content'], imageSecrets, {}).environment;
        const shard = (...ids: string[]) => ({ ...merged, ...imageCredentialEnvironment(ids, imageSecrets) });
        // Check presence only. No credential value is printed, passed in argv or returned to the parent.
        const probe = `
          const allowed = new Set(process.argv.slice(1));
          if (Object.hasOwn(process.env, 'ONTOS_OWNER_SECRETS_JSON')) process.exitCode = 1;
          for (const prefix of ['', 'CATALOG_', 'CONTENT_', 'MERCHANDISE_']) {
            for (const key of ['ACCESS_KEY_ID', 'SECRET_ACCESS_KEY']) {
              if (Object.hasOwn(process.env, 'CORE_MEDIA_IMAGE_S3_' + prefix + key) !== allowed.has(prefix)) process.exitCode = 1;
            }
          }`;
        for (const [env, ...expected] of [
          [shard('catalog', 'content'), 'CATALOG_', 'CONTENT_'],
          [shard('content'), 'CONTENT_'],
          [shard('crm')],
          [shard(COMMERCE_SEARCH)],
          [finiteProcessEnvironment({})],
          [processEnvironment([outboxId, 'catalog', 'content'], imageSecrets, {}).environment],
          [processEnvironment([SHELL_ID], imageSecrets, {}).environment, ''],
        ] as const) {
          expect(
            yield* spawner.exitCode(
              ChildProcess.make(process.execPath, ['-e', probe, ...expected], { env, extendEnv: true }),
            ),
          ).toBe(0);
        }
      }),
    );
  });

  it('keeps lifecycle and owner image credentials out of unrelated processes, inherited values and the Outbox', () => {
    const request = processEnvironment(['catalog', 'content'], imageSecrets, {
      CORE_MEDIA_IMAGE_S3_CATALOG_SECRET_ACCESS_KEY: 'wrong',
    });
    expect(request.conflicts).toEqual([]);
    expect(request.environment['CORE_MEDIA_IMAGE_S3_CATALOG_SECRET_ACCESS_KEY']).toBe('catalog-key');
    expect(request.environment['CORE_MEDIA_IMAGE_S3_CONTENT_SECRET_ACCESS_KEY']).toBe('content-key');
    expect(request.environment['CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY']).toBeUndefined();
    expect(request.environment['CORE_MEDIA_S3_SECRET_ACCESS_KEY']).toBeUndefined();
    const shell = processEnvironment([SHELL_ID], imageSecrets, {}).environment;
    expect(shell['CORE_MEDIA_S3_SECRET_ACCESS_KEY']).toBe('document-key');
    expect(shell['CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY']).toBe('lifecycle-key');
    for (const ids of [[SHELL_ID], ['content'], [COMMERCE_SEARCH], [outboxId, 'catalog']]) {
      const env = processEnvironment(ids, imageSecrets, {}).environment;
      expect(Object.keys(env)).toContain('CORE_MEDIA_IMAGE_S3_CATALOG_SECRET_ACCESS_KEY');
      expect(env['CORE_MEDIA_IMAGE_S3_CATALOG_SECRET_ACCESS_KEY']).toBeUndefined();
    }
    const sharedBucket = {
      ...imageSecrets,
      catalog: { ...imageSecrets.catalog, CORE_MEDIA_IMAGE_S3_BUCKET: 'same' },
      [SHELL_ID]: { ...imageSecrets[SHELL_ID], CORE_MEDIA_S3_BUCKET: 'same' },
    };
    expect(
      processEnvironment(['catalog'], sharedBucket, {}).environment['CORE_MEDIA_IMAGE_S3_CATALOG_ACCESS_KEY_ID'],
    ).toBeUndefined();
    for (const secret of [
      imageSecrets[SHELL_ID].CORE_MEDIA_S3_SECRET_ACCESS_KEY,
      imageSecrets[SHELL_ID].CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY,
      imageSecrets.content.CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY,
    ]) {
      const reused = {
        ...imageSecrets,
        catalog: { ...imageSecrets.catalog, CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY: secret },
      };
      expect(
        processEnvironment(['catalog'], reused, {}).environment['CORE_MEDIA_IMAGE_S3_CATALOG_ACCESS_KEY_ID'],
      ).toBeUndefined();
    }
  });

  it('reserves telemetry settings for the host', () => {
    const { conflicts, environment } = processEnvironment(
      ['crm', 'party-registry'],
      {
        crm: { ONTOS_MAPLE_ENDPOINT: 'https://example.invalid', ONTOS_MAPLE_INGEST_KEY: 'synthetic' },
        'party-registry': { ONTOS_MAPLE_INGEST_KEY: 'other-synthetic' },
      },
      {},
    );
    expect(conflicts).toEqual([]);
    expect(environment['ONTOS_MAPLE_ENDPOINT']).toBeUndefined();
    expect(environment['ONTOS_MAPLE_INGEST_KEY']).toBeUndefined();
  });

  const derived = { ONTOS_GATEWAY_ISSUER: ORIGIN };

  it('always removes the migration admin URL and the owner secrets bundle', () => {
    const { environment } = processEnvironment(['crm'], {}, derived);
    expect(Object.keys(environment)).toContain('DATABASE_ADMIN_URL');
    expect(Object.keys(environment)).toContain('ONTOS_OWNER_SECRETS_JSON');
    expect(environment['DATABASE_ADMIN_URL']).toBeUndefined();
    expect(environment['ONTOS_OWNER_SECRETS_JSON']).toBeUndefined();
  });

  it('removes party-registry database identity from a process that does not serve it', () => {
    const secrets = { [PARTY_REGISTRY]: { PARTY_REGISTRY_DATABASE_URL: 'postgres://registry' } };
    expect(processEnvironment(['crm'], secrets, derived).environment['PARTY_REGISTRY_DATABASE_URL']).toBeUndefined();
    expect(processEnvironment([PARTY_REGISTRY], secrets, derived).environment['PARTY_REGISTRY_DATABASE_URL']).toBe(
      'postgres://registry',
    );
  });

  it('hands the Commerce ERP membership decision key only to the processes that serve Commerce', () => {
    const withKey = { ...derived, ONTOS_COMMERCE_ERP_MEMBERSHIP_DECISION_KEY: 'decision' };
    expect(
      processEnvironment(['commerce-customer-context'], {}, withKey).environment[
        'ONTOS_COMMERCE_ERP_MEMBERSHIP_DECISION_KEY'
      ],
    ).toBe('decision');
    expect(
      processEnvironment(['shell-super-app'], {}, withKey).environment['ONTOS_COMMERCE_ERP_MEMBERSHIP_DECISION_KEY'],
    ).toBeUndefined();
  });

  it('merges the owner secrets of every served owner', () => {
    const secrets = {
      crm: { CRM_KEY: 'crm-value' },
      [PARTY_REGISTRY]: { REGISTRY_KEY: 'registry-value' },
    };
    const { conflicts, environment } = processEnvironment(['crm', PARTY_REGISTRY], secrets, derived);
    expect(conflicts).toEqual([]);
    expect(environment['CRM_KEY']).toBe('crm-value');
    expect(environment['REGISTRY_KEY']).toBe('registry-value');
  });

  it('lets the host-derived value override a stored host-controlled key', () => {
    const secrets = { crm: { ONTOS_GATEWAY_ISSUER: 'https://stored.example.com' } };
    expect(processEnvironment(['crm'], secrets, derived).environment['ONTOS_GATEWAY_ISSUER']).toBe(ORIGIN);
  });

  it('keeps canonical stage customer settings instead of stale owner copies', () => {
    const old = {
      ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: 'old-bindings',
      ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: 'false',
    };
    const current = {
      ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: 'current-bindings',
      ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: 'true',
    };
    const { conflicts, environment } = processEnvironment(
      ['privacy', PARTY_REGISTRY, 'symmy-integration'],
      {
        [PARTY_REGISTRY]: { ...old, ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: 'true' },
        privacy: old,
        'symmy-integration': old,
      },
      { ...derived, ...current },
    );
    expect(conflicts).toEqual([]);
    expect(environment['ONTOS_PARTY_CLIENT_SOURCE_BINDINGS']).toBe(current.ONTOS_PARTY_CLIENT_SOURCE_BINDINGS);
    expect(environment['ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED']).toBe('true');
  });

  it('passes only the host enrollment to the combined Party worker, not the request process', () => {
    const key = 'ONTOS_PARTY_REGISTER_ENRICHMENT';
    const secrets = { [PARTY_REGISTRY]: { [key]: 'other' } };
    const outbox = [outboxId, PARTY_REGISTRY];
    const enrolled = { [key]: 'approved' };
    expect(processEnvironment(outbox, secrets, {}).environment[key]).toBeUndefined();
    expect(processEnvironment(outbox, secrets, enrolled).environment[key]).toBe('approved');
    expect(processEnvironment([PARTY_REGISTRY], secrets, enrolled).environment[key]).toBeUndefined();
  });

  it("keeps an owner's request-only credential out of the Outbox host and passes it to the owner's own process", () => {
    const secrets = {
      [COMMERCE_SEARCH]: { ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS: 'k', OTHER: 'v' },
    };
    const outbox = processEnvironment([outboxId, COMMERCE_SEARCH], secrets, {}).environment;
    expect(outbox['ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS']).toBeUndefined();
    expect(outbox['OTHER']).toBe('v');
    expect(
      processEnvironment([COMMERCE_SEARCH], secrets, {}).environment['ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS'],
    ).toBe('k');
  });

  it('reports keys that two owners of one process store with different values', () => {
    const secrets = {
      crm: { SHARED_KEY: 'one' },
      [PARTY_REGISTRY]: { SHARED_KEY: 'two' },
    };
    expect(processEnvironment(['crm', PARTY_REGISTRY], secrets, derived).conflicts).toEqual(['SHARED_KEY']);
  });
});

const STOREFRONT = 'https://akros.example';
const SHOP = 'https://shop.example';
/** Owner runtime keys are derived from the shared configuration, so read them as entries of the overlay. */
const derivedValue = (derived: ReturnType<typeof derivedEnvironment>, key: string) =>
  new Map<string, unknown>(Object.entries(derived)).get(key);
const STAGE_N1 = 'https://ontos-stage-n1.web-revolution.cz';
/** What app/zerops.yaml configures for the canonical demo. */
const CANONICAL_DEMO = { demoFixturesEnabled: true, n1StorefrontOrigin: Option.some(STAGE_N1) };
const derive = (profile: Partial<Parameters<typeof derivedEnvironment>[0]> = {}) =>
  derivedEnvironment({
    controlPort: 3000,
    demoFixturesEnabled: false,
    n1StorefrontOrigin: Option.none(),
    origin: ORIGIN,
    ports: new Map(),
    shopStorefrontOrigin: SHOP,
    storefrontOrigin: STOREFRONT,
    ...profile,
  });

describe('derivedEnvironment', () => {
  it('uses immutable release metadata without compression probes or production debug request logs', () => {
    const derivedValues = derive();
    expect(derivedValues.MODERN_SERVER_IMMUTABLE_ASSETS).toBe('true');
    expect(derivedValues.MODERN_SERVER_PRECOMPRESSED_ASSETS).toBe('false');
    expect(derivedValues.MODERN_SERVER_LOG_LEVEL).toBe('info');
    const secrets = {
      crm: { MODERN_SERVER_IMMUTABLE_ASSETS: 'false' },
      [PARTY_REGISTRY]: { MODERN_SERVER_IMMUTABLE_ASSETS: 'different' },
    };
    const hosted = processEnvironment(['crm', PARTY_REGISTRY], secrets, derivedValues);
    expect(hosted.conflicts).toEqual([]);
    expect(hosted.environment['MODERN_SERVER_IMMUTABLE_ASSETS']).toBe('true');
  });

  it('trusts both storefront hosts for sign-in, names the portal by the AKROS host and links each e-shop’s order e-mails to it', () => {
    const derivedValues = derive();
    expect(derivedValues.BETTER_AUTH_TRUSTED_ORIGINS).toBe(`${ORIGIN},${STOREFRONT},${SHOP}`);
    expect(derivedValues.COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS).toBe(`${ORIGIN},${STOREFRONT},${SHOP}`);
    expect(derivedValues.COMMERCE_PORTAL_AUTH_URL).toBe(STOREFRONT);
    expect(derivedValues.AKROS_STOREFRONT_PUBLIC_URL).toBe(SHOP);
    // Unset, the dispatcher never discovers AKROS storefront orders and staff see "no e-mail sent yet" forever.
    expect(derivedValues.AKROS_CUSTOMER_ORDER_EMAIL_STOREFRONT_URL).toBe(STOREFRONT);
  });

  it('adds only the N1 origin and the local N1 origin to the canonical demo Commerce Portal realm', () => {
    const derivedValues = derive(CANONICAL_DEMO);
    const portalOrigins = derivedValues.COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS.split(',');
    expect(portalOrigins).toEqual([ORIGIN, STOREFRONT, SHOP, STAGE_N1, 'http://localhost:3071']);
    for (const unapproved of [
      '*',
      'http://127.0.0.1:3071',
      'http://localhost:3070',
      'http://localhost:3072',
      'https://unapproved.example',
    ]) {
      expect(portalOrigins).not.toContain(unapproved);
    }
    expect(derivedValues.BETTER_AUTH_TRUSTED_ORIGINS).toBe(`${ORIGIN},${STOREFRONT},${SHOP}`);
  });

  it('keeps the approved Stage Portal origins authoritative over stored owner origin overrides', () => {
    const derivedValues = derive(CANONICAL_DEMO);
    const hosted = processEnvironment(
      [COMMERCE_CUSTOMER_CONTEXT],
      {
        [COMMERCE_CUSTOMER_CONTEXT]: {
          BETTER_AUTH_TRUSTED_ORIGINS: '*',
          COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS: 'https://unapproved.example,http://127.0.0.1:3071,*',
          COMMERCE_PORTAL_AUTH_URL: 'https://unapproved.example',
        },
      },
      derivedValues,
    );
    expect(hosted.conflicts).toEqual([]);
    expect(hosted.environment['COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS']).toBe(
      `${ORIGIN},${STOREFRONT},${SHOP},${STAGE_N1},http://localhost:3071`,
    );
    expect(hosted.environment['BETTER_AUTH_TRUSTED_ORIGINS']).toBe(`${ORIGIN},${STOREFRONT},${SHOP}`);
    expect(hosted.environment['COMMERCE_PORTAL_AUTH_URL']).toBe(STOREFRONT);
  });

  it('trusts only the four public origins of a fresh deployment, never the stage or local N1 origins', () => {
    const stableN1 = 'https://n1.stable.example';
    const derivedValues = derive({ n1StorefrontOrigin: Option.some(stableN1) });
    expect(derivedValues.COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS).toBe(`${ORIGIN},${STOREFRONT},${SHOP},${stableN1}`);
    expect(derivedValues.BETTER_AUTH_TRUSTED_ORIGINS).toBe(`${ORIGIN},${STOREFRONT},${SHOP}`);
  });

  it('admits no N1 origin when the deployment configures none', () => {
    expect(derive().COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS).toBe(`${ORIGIN},${STOREFRONT},${SHOP}`);
  });

  it.effect('keeps the exact canonical demo Portal realm from the checked-in app run configuration', () =>
    Effect.gen(function* canonicalDemoProfile() {
      const variables = Schema.optional(
        Schema.Struct({ envVariables: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) }),
      );
      const { zerops } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          zerops: Schema.Array(Schema.Struct({ build: variables, run: variables, setup: Schema.String })),
        }),
      )(parseDocument(readFileSync(new URL('../../zerops.yaml', import.meta.url), 'utf-8')).toJS());
      const app = zerops.find(({ setup }) => setup === 'app');
      const provider = ConfigProvider.fromUnknown(app?.run?.envVariables);
      const profile = {
        demoFixturesEnabled: yield* demoFixturesEnabled.parse(provider),
        n1StorefrontOrigin: yield* n1StorefrontOrigin.parse(provider),
      };
      expect(profile).toEqual(CANONICAL_DEMO);
      expect(app?.build?.envVariables).not.toHaveProperty('ONTOS_DEMO_FIXTURES_ENABLED');
      expect(app?.build?.envVariables).not.toHaveProperty('ONTOS_N1_STOREFRONT_ORIGIN');
      expect(derive(profile).COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS).toBe(
        `${ORIGIN},${STOREFRONT},${SHOP},${STAGE_N1},http://localhost:3071`,
      );
    }),
  );

  it('retains every other host-derived value when enabling the canonical demo Portal origins', () => {
    const ports = new Map([
      [COMMERCE_CUSTOMER_CONTEXT, 4103],
      ['commerce-cart', 4115],
    ]);
    const original = derive({ ports });
    const stage = derive({ ...CANONICAL_DEMO, ports });
    for (const [key, value] of Object.entries(original)) {
      if (key !== 'COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS') {
        expect(derivedValue(stage, key)).toEqual(value);
      }
    }
    expect(Object.keys(stage)).toEqual(Object.keys(original));
  });

  it('uses the public origin as the issuer and auth URL', () => {
    const derivedValues = derive({ ports: new Map([['price-group-catalog', 4204]]) });
    expect(derivedValues.ONTOS_GATEWAY_ISSUER).toBe(ORIGIN);
    expect(derivedValues.BETTER_AUTH_URL).toBe(ORIGIN);
    expect(derivedValues.ONTOS_OAUTH_ISSUER).toBe(`${ORIGIN}/shell-super-app-api/oauth`);
    expect(derivedValues.COMMERCE_PORTAL_AUTH_URL).toBe(STOREFRONT);
    expect(derivedValue(derivedValues, 'ONTOS_PRICE_GROUP_CATALOG_BASE_URL')).toBe(
      'http://127.0.0.1:4204/price-group-catalog-api',
    );
  });

  it('binds each owner API dependency to its serving unit on loopback and leaves unserved ones unset', () => {
    const derivedValues = derive({
      ports: new Map([
        [COMMERCE_CUSTOMER_CONTEXT, 4103],
        ['commerce-cart', 4115],
      ]),
    });
    expect(derivedValue(derivedValues, 'ONTOS_COMMERCE_CART_API_BASE_URL')).toBe(
      'http://127.0.0.1:4115/commerce-cart-api',
    );
    expect(derivedValue(derivedValues, 'ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL')).toBe(
      'http://127.0.0.1:4103/commerce-customer-context-api',
    );
    expect(derivedValues.ONTOS_SHELL_GATEWAY_BASE_URL).toBe('http://127.0.0.1:3020/shell-super-app-api');
    // Server rendering reads its own API over this host's loopback port only.
    expect(derivedValues.ONTOS_SHELL_RENDER_API_URL).toBe('http://127.0.0.1:3020/shell-super-app-api');
    // An owner this environment does not serve gets no base, so a stored owner secret cannot point elsewhere.
    expect(new Map(Object.entries(derivedValues)).has('ONTOS_COMMERCE_ORDER_API_BASE_URL')).toBe(true);
    expect(derivedValue(derivedValues, 'ONTOS_COMMERCE_ORDER_API_BASE_URL')).toBeUndefined();
    expect(derivedValue(derivedValues, 'ONTOS_PRICE_GROUP_CATALOG_BASE_URL')).toBeUndefined();
    // Module calls carry the Shell-signed calling module, never a configured API-key caller namespace.
    expect(Object.keys(derivedValues).some((key) => key.endsWith('NAMESPACE_ID'))).toBe(false);
  });

  it('points the composition source at the loopback control port, which is open before the public port', () => {
    expect(CONTROL_PORT).toBe(3001);
    expect(derive({ controlPort: CONTROL_PORT }).ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL).toBe(
      'http://127.0.0.1:3001/_host/composition',
    );
  });
});

describe('ownerEntrySource', () => {
  const createUnitServer = '  const app = await createProdServer(prodServerOptions);';
  const generated = [
    "import { EventEmitter } from 'node:events';",
    'const prodServerOptions = {};',
    'const createProdServer = () => new EventEmitter();',
    'async function main() {',
    createUnitServer,
    '  const port = process.env.PORT || 8080;',
    '  await app.listen({',
    '    port,',
    '  });',
    '}',
    'main();',
    '',
  ].join('\n');

  const entrySchema = Schema.Struct({
    start: Schema.declare(
      (
        value,
      ): value is (port: number, configure: (server: EventEmitter) => void, reusePort?: boolean) => Promise<void> =>
        Predicate.isFunction(value),
    ),
  });
  it.live('starts on loopback only after configuration and propagates listen failures', () =>
    Effect.gen(function* startOwner() {
      const source = Option.getOrThrow(Option.fromUndefinedOr(ownerEntrySource(generated, DIST, resolvePackage)));
      const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
      const entry = yield* Schema.decodeUnknownEffect(entrySchema)(yield* Effect.promise(() => import(moduleUrl)));
      for (const reusePort of [false, true]) {
        const addresses: { host: string; port: number; reusePort: boolean }[] = [];
        const configure = (server: EventEmitter) => {
          Object.assign(server, {
            listen(options: (typeof addresses)[number]) {
              addresses.push(options);
              server.emit('listening');
            },
          });
        };
        yield* Effect.promise(() => entry.start(4102, configure, reusePort));
        expect(addresses).toEqual([{ host: '127.0.0.1', port: 4102, reusePort }]);
      }
      const failure = new Error('listen failed');
      const rejectListen = (server: EventEmitter) => {
        Object.assign(server, { listen: () => server.emit('error', failure) });
      };
      const rejected = yield* Effect.tryPromise(() => entry.start(4102, rejectListen)).pipe(Effect.flip);
      expect(rejected.cause).toBe(failure);
    }),
  );

  it('returns undefined for an unexpected entry shape', () => {
    expect(ownerEntrySource('export const unrelated = 1;\n', DIST, resolvePackage)).toBeUndefined();
    // Without the server construction the host could not configure its keep-alive.
    expect(ownerEntrySource(generated.replace(`${createUnitServer}\n`, ''), DIST, resolvePackage)).toBeUndefined();
    // Without main's closing brace right before its call, start could not wait for the listen.
    expect(ownerEntrySource(generated.replace('}\nmain();', '}\n\nmain();'), DIST, resolvePackage)).toBeUndefined();
  });
});

const evaluate = (source: string) =>
  Effect.promise(
    // SAFETY: a dynamically imported namespace is opaque until Schema decodes its default export below.
    async () => (await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)) as unknown,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ default: Schema.Array(Schema.Unknown) }))));

describe('asciiSource', () => {
  it.live('writes a bundle in ASCII that still computes the same values', () =>
    Effect.gen(function* sameProgram() {
      const source = [
        '// „Ke schválení“ — a comment',
        String.raw`const naïve = 'Žlutý \\č \n 👕';`,
        'const joined = ((strings) => strings[0])`a › ž`;',
        String.raw`export default [naïve, joined, 'Domů › Šrouby > M8'.split(/\s*[\›>]\s*/), /^[👕]$/u.test('👕')];`,
      ].join('\n');
      const ascii = Option.getOrThrow(Option.fromUndefinedOr(asciiSource(source)));
      expect(ascii).toMatch(/^\p{ASCII}+$/u);
      expect((yield* evaluate(ascii)).default).toEqual(['Žlutý \\č \n 👕', 'a › ž', ['Domů', 'Šrouby', 'M8'], true]);
      expect(asciiSource(ascii)).toBe(ascii);
    }),
  );

  it('refuses raw template text it cannot keep', () => {
    expect(asciiSource('const file = String.raw`C:/šroub`;')).toBeUndefined();
  });
});

describe('sharedCommonJsViews', () => {
  const files = new Map([
    [
      'barrel.mjs',
      "export const early = 'early'; export * from './late.cjs'; export let count = 0; export const add = () => { count += 1; };",
    ],
    ['late.cjs', "exports.seenEarly = require('./barrel.mjs'); exports.late = 'late';"],
    ['first.cjs', "module.exports = require('./barrel.mjs');"],
    ['second.cjs', "module.exports = require('./barrel.mjs');"],
    [
      'entry.cjs',
      `const first = require('./first.cjs'); const second = require('./second.cjs'); first.add();
       module.exports = [first === second, first.seenEarly === first, first.count, Object.keys(first).toSorted().join()];`,
    ],
  ]);
  /** What esbuild makes of CommonJS files that require one ES module, as a unit without `"type": "module"` compiles to. */
  const bundled = Effect.gen(function* bundleFixture() {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    for (const [name, contents] of files) {
      yield* fs.writeFileString(`${directory}/${name}`, contents);
    }
    const { outputFiles } = yield* Effect.promise(() =>
      build({ bundle: true, entryPoints: [`${directory}/entry.cjs`], format: 'esm', platform: 'node', write: false }),
    );
    return outputFiles.map(({ text }) => text).join('');
  });

  it.layer(NodeServices.layer)((test) => {
    test.effect('gives every CommonJS importer of a module the same live and complete view', () =>
      Effect.gen(function* oneView() {
        const source = yield* bundled;
        const names = 'add,count,early,late,seenEarly';
        expect((yield* evaluate(source)).default).toEqual([false, false, 1, names]);
        const shared = Option.getOrThrow(Option.fromUndefinedOr(sharedCommonJsViews(source)));
        expect((yield* evaluate(shared)).default).toEqual([true, true, 1, names]);
        expect(sharedCommonJsViews(shared)).toBe(shared);
      }),
    );
  });

  it('keeps a bundle without such importers and refuses a helper it does not know', () => {
    expect(sharedCommonJsViews('export const unit = 1;\n')).toBe('export const unit = 1;\n');
    expect(sharedCommonJsViews('var __toCommonJS = (from) => copyEverything(from);\n')).toBeUndefined();
  });
});

describe('moduleCredentialCallersOf', () => {
  it('gives a module credential only to hosted owners that call other modules', () => {
    const commerceOrder = 'commerce-order';
    expect(moduleCredentialCallersOf([commerceOrder, 'workforce', PARTY_REGISTRY, 'tagging'])).toEqual([
      commerceOrder,
      PARTY_REGISTRY,
    ]);
    expect(moduleCredentialCallersOf([SHELL_ID])).toEqual([]);
  });
});

const DEAD_OUTBOX_REFUSAL = new AppHostBootRefused({
  detail: '1 dead Outbox delivery listed in Tenant 3f3bacd0-8dc8-4228-820a-5b245f15c8c0',
  reason: 'Dead Outbox deliveries block migrations; inspect with pnpm outbox:dead-delivery',
});

it.effect('holds a refused boot step and runs it again in place every minute until it is accepted, never exiting', () =>
  Effect.gen(function* holdsRefusedBoot() {
    let attempts = 0;
    const step = Effect.suspend(() => {
      attempts += 1;
      return attempts < 3 ? Effect.fail(DEAD_OUTBOX_REFUSAL) : Effect.succeed('accepted');
    });
    const held = yield* untilBootAccepted(step).pipe(Effect.forkChild);
    yield* TestClock.adjust(Duration.seconds(1));
    expect(attempts).toBe(1);
    yield* TestClock.adjust(BOOT_REFUSAL_RECHECK);
    expect(attempts).toBe(2);
    yield* TestClock.adjust(BOOT_REFUSAL_RECHECK);
    expect(yield* Fiber.join(held)).toBe('accepted');
    expect(attempts).toBe(3);
  }),
);

it.effect('fails a boot step at once on a failure that is not a refusal, so a transient fault still restarts', () =>
  Effect.gen(function* failsOtherwise() {
    let attempts = 0;
    const problem = yield* untilBootAccepted(
      Effect.suspend(() => {
        attempts += 1;
        return Effect.fail(new AppHostError({ reason: 'Unable to read the dead Outbox inventory before migrations' }));
      }),
    ).pipe(Effect.flip);
    expect(Schema.is(AppHostError)(problem)).toBe(true);
    expect(attempts).toBe(1);
  }),
);
