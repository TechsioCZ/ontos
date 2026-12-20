import { readFileSync } from 'node:fs';

import { ConfigProvider, Deferred, Duration, Effect, Fiber, Option, Redacted, Ref, Schema, Semaphore } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { parseDocument } from 'yaml';

import { ActiveApplicationCompositionUnavailableError } from '../../packages/core-runtime/src/modules/active-application-composition-errors.ts';
import { ApplicationCompositionAuthorityError } from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { ApplicationCompositionValidationError } from '../../packages/core-runtime/src/modules/application-composition.ts';

import {
  AppHostError,
  admitLegacyExpansion,
  hostReleaseOperation,
  migrateHostRelease,
  migratorEnvironment,
  requirePublishedRelease,
  compositionFailureReasons,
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
  routeRequest,
} from '../zerops/app-host.mts';
import {
  AppHostBootRefused,
  BOOT_REFUSAL_RECHECK,
  bootRefusalLine,
  untilBootAccepted,
} from '../zerops/boot-refusal.mts';
import { demoFixturesEnabled, n1StorefrontOrigin } from '../zerops/deployment-profile.mts';
import { hostedUnits } from '../zerops/hosted-units.mts';
import { makeHostRefusalLog } from '../zerops/host-refusal-log.mts';
import { balanceProcesses } from '../zerops/http-processes.mts';
import { makeSupersedeDrain } from '../zerops/supersede-drain.mts';
import type { ReleaseIntent, Topology } from '../zerops/hosted-units.mts';
import { ownerEntrySource } from '../zerops/owner-entry.mts';

const CONTAINER_COMPILE_CACHE = '/var/cache/container';

const PARTY_REGISTRY = 'party-registry';
const SHELL_ID = 'shell-super-app';
const COMMERCE_CUSTOMER_CONTEXT = 'commerce-customer-context';
const ORIGIN = 'https://ontos.example.com';
const DIST = '/abs/app/dist';
const resolvePackage = (specifier: string) => `/abs/app/node_modules/${specifier}/index.js`;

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

it.effect('the control port answers probes from the start and never serves application traffic', () =>
  Effect.gen(function* controlPort() {
    const published = yield* Ref.make(false);
    const control = hostControlApplication(published, Effect.succeed(Option.none()), makeHostRefusalLog());
    expect((yield* control.pipe(requestAt('/_host/live'))).status).toBe(200);
    expect((yield* control.pipe(requestAt('/_host/ready'))).status).toBe(503);
    for (const path of ['/shell-super-app-api/auth/api-key/gateway-read', '/cs', '/_m/crm/mf-manifest.json']) {
      expect((yield* control.pipe(requestAt(path))).status).toBe(404);
    }
    yield* Ref.set(published, true);
    expect((yield* control.pipe(requestAt('/_host/ready'))).status).toBe(200);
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

  it('gives every finite child the container setting', () => {
    const host = readFileSync(new URL('../zerops/app-host.mts', import.meta.url), 'utf-8');
    expect(host.split('finiteProcessEnvironment(env, yield* containerCompileCache)').length).toBe(3);
    expect(host).not.toContain('finiteProcessEnvironment(env)');
  });
});

it('removes inherited writer authority only for the verification child', () => {
  const attempt = 'a'.repeat(32);
  const verification = { ONTOS_MIGRATION_ATTEMPT: attempt, ...migratorEnvironment() };
  expect(verification.ONTOS_MIGRATION_ATTEMPT).toBeUndefined();
  expect(verification).toMatchObject({
    MIGRATOR_ONCE: 'true',
    MIGRATOR_VERIFY_ONLY: 'true',
  });
  expect(migratorEnvironment(attempt)).toStrictEqual({
    MIGRATOR_ONCE: 'true',
    MIGRATOR_VERIFY_ONLY: 'false',
    ONTOS_MIGRATION_ATTEMPT: attempt,
  });
});

describe('processEnvironment', () => {
  const derived = { ONTOS_GATEWAY_ISSUER: ORIGIN };

  it('always removes the migration admin URL and the owner secrets bundle', () => {
    const { environment } = processEnvironment(['crm'], {}, derived);
    expect(Object.keys(environment)).toContain('ONTOS_MIGRATION_ATTEMPT');
    expect(environment['ONTOS_MIGRATION_ATTEMPT']).toBeUndefined();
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

  it("keeps an owner's request-only credential out of the Outbox host and passes it to the owner's own process", () => {
    const secrets = {
      'commerce-search': { ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS: 'k', OTHER: 'v' },
    };
    const outbox = processEnvironment(['outbox-worker-host', 'commerce-search'], secrets, {}).environment;
    expect(outbox['ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS']).toBeUndefined();
    expect(outbox['OTHER']).toBe('v');
    expect(
      processEnvironment(['commerce-search'], secrets, {}).environment['ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS'],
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
      const { zerops } = Schema.decodeUnknownSync(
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
  const nodeModuleImport = "import { createRequire } from 'node:module';";
  const generated = [
    "import app from '/abs/app/node_modules/x/y.js';",
    "import { thing } from 'pkg/sub';",
    nodeModuleImport,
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

  it('exports start(port, configureServer, reusePort) without the trailing main call', () => {
    const source = ownerEntrySource(generated, DIST, resolvePackage);
    expect(source).toContain('export async function start(port, configureServer, reusePort = false) {');
    expect(source).not.toContain('main();');
    expect(source).not.toContain('const port = process.env.PORT');
  });

  it('binds the loopback host only, sharing the port only when the host asks', () => {
    const source = ownerEntrySource(generated, DIST, resolvePackage);
    expect(source).toContain("app.listen({ host: '127.0.0.1', reusePort,");
  });

  it('rewrites imports relative to the dist directory', () => {
    const source = ownerEntrySource(generated, DIST, resolvePackage);
    expect(source).toContain("import app from '../node_modules/x/y.js';");
    expect(source).toContain("import { thing } from '../node_modules/pkg/sub/index.js';");
    expect(source).toContain(nodeModuleImport);
  });

  it('hands the unit server to configureServer before it listens', () => {
    const source = ownerEntrySource(generated, DIST, resolvePackage) ?? '';
    const configured = source.indexOf('configureServer(app);');
    expect(configured).toBeGreaterThan(source.indexOf(createUnitServer.trim()));
    expect(configured).toBeLessThan(source.indexOf('app.listen('));
  });

  it('resolves start only once the server listens, and fails it when listening fails', () => {
    const source = ownerEntrySource(generated, DIST, resolvePackage) ?? '';
    const listen = source.indexOf('app.listen(');
    // Both outcomes are observed before listen is called, and start awaits them after it.
    expect(source.indexOf('app.once("listening", onListening);')).toBeGreaterThan(
      source.indexOf('configureServer(app);'),
    );
    expect(source.indexOf('app.once("error", onError);')).toBeLessThan(listen);
    expect(source.indexOf('await listening;')).toBeGreaterThan(listen);
    expect(source.trimEnd().endsWith('await listening;\n}')).toBe(true);
    // A server that listened keeps its later errors: the start-time error listener leaves on listening.
    expect(source).toContain('app.off("error", onError);');
  });

  it('keeps the CommonJS export after the awaited listen', () => {
    const commonJs = generated.replace(
      nodeModuleImport,
      "const { createProdServer } = require('@modern-js/prod-server');",
    );
    const source = ownerEntrySource(commonJs, DIST, resolvePackage) ?? '';
    expect(source).toContain('async function start(port, configureServer, reusePort = false) {');
    expect(source.trimEnd().endsWith('await listening;\n}\nmodule.exports = { start };')).toBe(true);
  });

  it('returns undefined for an unexpected entry shape', () => {
    expect(ownerEntrySource('export const unrelated = 1;\n', DIST, resolvePackage)).toBeUndefined();
    // Without the server construction the host could not configure its keep-alive.
    expect(ownerEntrySource(generated.replace(`${createUnitServer}\n`, ''), DIST, resolvePackage)).toBeUndefined();
    // Without main's closing brace right before its call, start could not wait for the listen.
    expect(ownerEntrySource(generated.replace('}\nmain();', '}\n\nmain();'), DIST, resolvePackage)).toBeUndefined();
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

it('renders the typed composition failure chain and stops at an untyped cause', () => {
  const inner = new ApplicationCompositionValidationError({
    cause: Redacted.make(new Error('postgres://secret')),
    reason: 'module integration.symmy contribution does not match its component expose',
  });
  const outer = new ApplicationCompositionAuthorityError({
    cause: new ActiveApplicationCompositionUnavailableError({
      cause: inner,
      reason: 'The active Application Composition snapshot is unavailable or invalid',
    }),
    code: 'application_composition_authority_unavailable',
    reason: 'The complete Application Composition snapshot is invalid or expired',
  });
  expect(compositionFailureReasons(outer)).toBe(
    [
      'ApplicationCompositionAuthorityError: The complete Application Composition snapshot is invalid or expired',
      'ActiveApplicationCompositionUnavailableError: The active Application Composition snapshot is unavailable or invalid',
      'ApplicationCompositionValidationError: module integration.symmy contribution does not match its component expose',
    ].join(' <- '),
  );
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

it('names a refused boot, its reason and what happens to the deploy meanwhile', () => {
  const line = bootRefusalLine(DEAD_OUTBOX_REFUSAL);
  expect(line).toContain('[app-host] BOOT REFUSED (Dead Outbox deliveries block migrations');
  expect(line).toContain('1 dead Outbox delivery listed in Tenant 3f3bacd0-8dc8-4228-820a-5b245f15c8c0');
  expect(line).toContain('not restarted');
  expect(line).toContain(
    "the previous release keeps serving, and the install's waiter cancels this deploy once it has been deploying past its limit",
  );
  // Zerops did not fail such a deploy at its readiness limit; the line must not promise it.
  expect(line).not.toContain('readiness limit');
  expect(line).not.toContain('unclassified');
});

it('holds the dead Outbox gate and the release access proof instead of exiting on their refusals', () => {
  const host = readFileSync(new URL('../zerops/app-host.mts', import.meta.url), 'utf-8');
  const startup = host.slice(host.indexOf('const startup = Effect.gen(function* startupSequence()'));
  const gate = startup.slice(startup.indexOf('withOutboxDeadStartupGate('), startup.indexOf("runChild('migrator'"));
  expect(gate).toContain('new AppHostBootRefused({ detail: problem.summary, reason: DEAD_OUTBOX_BLOCKED })');
  expect(gate).toContain('failure(OUTBOX_INVENTORY_FAILED)');
  expect(gate).toContain('untilBootAccepted');
  const proof = startup.slice(
    startup.indexOf('verifyReleaseAccessIntent(releaseSnapshot)'),
    startup.indexOf('yield* releaseAccessProof;'),
  );
  expect(proof).toContain('untilBootAccepted');
  const step = host.slice(host.indexOf('const verifyReleaseAccessIntent'), host.indexOf('// ONTOS_APP_HOST_PUBLISH'));
  expect(step).toContain('new AppHostBootRefused({ detail: problem.reason, reason: RELEASE_ACCESS_REFUSED })');
});

const migrationFixture = (phase: string, revision = 'old') => {
  const events: string[] = [];
  const record = (event: string) =>
    Effect.sync(() => {
      events.push(event);
    });
  const holder = { activatedAtMicros: '2000', activatedAtMillis: 2, phase, revision };
  const input = {
    boot: Option.some({ firstBootMillis: 1, restart: false }),
    read: Effect.sync(() => (phase === 'absent' ? undefined : { ...holder })),
    revision: 'new',
    seal: (
      operation: Effect.Effect<void, AppHostError>,
      guard: Effect.Effect<void, AppHostError>,
      resume: string | undefined,
    ) =>
      Effect.gen(function* sealed() {
        yield* guard;
        holder.phase = 'sealed';
        yield* record(resume ?? 'cutover');
        yield* operation;
        holder.phase = 'migrated';
        yield* record('completed');
      }),
    sql: record('sql').pipe(Effect.andThen(record('verify'))),
    verify: record('verify-only'),
  };
  return { events, holder, input, record };
};

it.effect('checks initial cutover or seals the predecessor before SQL and verification', () =>
  Effect.gen(function* test() {
    for (const phase of ['absent', 'active', 'sealed', 'migrated']) {
      const { events, input } = migrationFixture(phase);
      yield* migrateHostRelease(input);
      expect(events).toEqual([phase === 'migrated' ? 'old' : 'cutover', 'sql', 'verify', 'completed']);
    }
  }),
);

it.effect('only a fresh replacement may install missing activation evidence', () =>
  Effect.gen(function* test() {
    const { events, record } = migrationFixture('active');
    const expand = record('expand');
    const fresh = Option.some({ firstBootMillis: 1, restart: false });
    const restart = Option.some({ firstBootMillis: 1, restart: true });
    expect(yield* Effect.isFailure(admitLegacyExpansion(restart, 'new', 'old', expand))).toBe(true);
    expect(yield* Effect.isFailure(admitLegacyExpansion(fresh, 'new', 'new', expand))).toBe(true);
    expect(events).toEqual([]);
    yield* admitLegacyExpansion(fresh, 'new', 'old', expand);
    expect(events).toEqual(['expand']);
  }),
);

it.effect('only verifies an active renewal and refuses a retired or superseded restart before mutation', () =>
  Effect.gen(function* test() {
    const same = migrationFixture('active', 'new');
    yield* migrateHostRelease(same.input);
    expect(same.events).toEqual(['verify-only']);
    for (const phase of ['draining', 'sealed', 'migrated', 'active']) {
      const { events, input } = migrationFixture(phase, phase === 'active' ? 'other' : 'new');
      expect(
        yield* Effect.isFailure(
          migrateHostRelease({ ...input, boot: Option.some({ firstBootMillis: 1, restart: true }) }),
        ),
      ).toBe(true);
      expect(events).toEqual([]);
    }
  }),
);

it.effect('a changed activation or failed upgrade never completes migration or reaches publication', () =>
  Effect.gen(function* test() {
    const { events, holder, input, record } = migrationFixture('active');
    const run = migrateHostRelease({
      ...input,
      sql: record('sql').pipe(Effect.andThen(Effect.fail(new AppHostError({ reason: 'failed verification' })))),
    });
    expect(yield* Effect.isFailure(run.pipe(Effect.andThen(record('publish'))))).toBe(true);
    expect(events).toEqual(['cutover', 'sql']);
    expect(holder.phase).toBe('sealed');
    const reads = yield* Ref.make(0);
    const read = Ref.getAndUpdate(reads, (n) => n + 1).pipe(
      Effect.map((n) => (n === 0 ? holder : { ...holder, activatedAtMicros: '3000' })),
    );
    expect(yield* Effect.isFailure(migrateHostRelease({ ...input, read }))).toBe(true);
    expect(events).toEqual(['cutover', 'sql']);
  }),
);

it.effect('migration completion alone never opens the public port', () =>
  Effect.gen(function* test() {
    const { events, record } = migrationFixture('active');
    const open = (row?: { readonly phase: string; readonly revision: string }) =>
      requirePublishedRelease('new', row).pipe(Effect.andThen(record('ready')));
    for (const row of [
      undefined,
      { phase: 'active', revision: 'old' },
      { phase: 'sealed', revision: 'new' },
      { phase: 'migrated', revision: 'new' },
    ]) {
      expect(yield* Effect.isFailure(open(row))).toBe(true);
    }
    expect(events).toEqual([]);
    yield* open({ phase: 'active', revision: 'new' });
    expect(events).toEqual(['ready']);
  }),
);

it.effect('a second successor cannot reseal the same activation between migration and publication', () =>
  Effect.gen(function* concurrentReleases() {
    const mutex = yield* Semaphore.make(1);
    const waiting = yield* Deferred.make<boolean>();
    const migrated = yield* Deferred.make<boolean>();
    const promote = yield* Deferred.make<boolean>();
    const { events, input, record } = migrationFixture('active');
    const replace = (revision: string) =>
      hostReleaseOperation(
        (session: string) => migrateHostRelease({ ...input, revision: session }),
        (session, guard) =>
          Effect.gen(function* promoteObserved() {
            if (session === 'first') {
              yield* Deferred.succeed(migrated, true);
              yield* Deferred.await(promote);
            }
            yield* guard;
            yield* record(session);
          }),
        (operation) => mutex.withPermits(1)(operation(revision)),
      );
    const first = yield* replace('first').pipe(Effect.forkChild);
    yield* Deferred.await(migrated);
    const second = yield* Deferred.succeed(waiting, true).pipe(Effect.andThen(replace('second')), Effect.forkChild);
    yield* Deferred.await(waiting);
    expect(events).toEqual(['cutover', 'sql', 'verify', 'completed']);
    yield* Deferred.succeed(promote, true);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    expect(events).toEqual([
      'cutover',
      'sql',
      'verify',
      'completed',
      'first',
      'old',
      'sql',
      'verify',
      'completed',
      'second',
    ]);
  }),
);
