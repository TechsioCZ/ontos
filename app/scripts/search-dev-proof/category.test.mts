import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import { NodeServices } from '@effect/platform-node';
import {
  Layer,
  ByteSize,
  Clock,
  ConfigProvider,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Result,
  Schema,
} from 'effect';
import { Command } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { TestConsole } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { base64url } from 'jose';

import { GovernDiscoveryAuthorityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { runToken } from '../search-local/seed-data.mts';
import { categoryCommand } from './category.mts';
import { cliOptions, proofHttp, reportFailure } from './guest-proof.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import { OWNER_ACTOR } from './seed.mts';

const shellOrigin = 'https://ontos.web-revolution.cz';
const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const runId = 'abababab-abab-4bab-abab-abababababab';
const categoryId = '10000000-0000-4000-8000-000000000002';
const product = { productId: '10000000-0000-4000-8000-000000000003', query: 'kleště' };
const principalId = '10000000-0000-4000-8000-000000000004';
const owner = { displayName: 'Owner', email: 'demo-owner@ontos.web-revolution.cz', principalId, tenantId };
const clientId = '10000000-0000-4000-8000-000000000005';
const storefrontAppId = 'ontos-demo-search';
const hidden = 'not-for-output';
const file: FileSystem.File.Info = {
  atime: Option.none(),
  birthtime: Option.none(),
  blksize: Option.none(),
  blocks: Option.none(),
  dev: 0n,
  gid: Option.none(),
  ino: Option.none(),
  mode: 0o600,
  mtime: Option.none(),
  nlink: Option.none(),
  rdev: Option.none(),
  size: ByteSize.zero,
  type: 'File',
  uid: Option.none(),
};
const files = new Map([
  [
    'dev-config.json',
    {
      demoProjectId: 'stable',
      origins: { shell: shellOrigin, storefront: shellOrigin },
      projectId: 'dev',
      schemaVersion: 1,
    },
  ],
  [
    'accounts.json',
    {
      accounts: ['demo-owner', 'demo-sales', 'demo-finance', 'demo-warehouse', 'demo-norole', 'superadmin'].map(
        (name) => ({
          email: `${name}@ontos.web-revolution.cz`,
          password: hidden,
          principalId,
          tenantSlug: name === 'superadmin' ? 'ontos-platform-admin' : 'ontos-demo',
        }),
      ),
      tenants: [
        { legalEntityId, slug: 'ontos-demo', tenantId },
        { legalEntityId, slug: 'ontos-platform-admin', tenantId: runId },
      ],
    },
  ],
  [
    'storefront-search-client.json',
    {
      clientId,
      marketId: runId,
      secret: hidden,
      sellingLegalEntityId: legalEntityId,
      storefrontAppId,
      storefrontApplicationId: runId,
    },
  ],
]);
const sha = 'a'.repeat(40);
const compositionRevision = 'b'.repeat(64);
const build = 'fixture';
const ready = {
  checks: { api: 'ready', moduleFederation: 'ready', ssr: 'ready', translations: 'ready' },
  marker: {
    appId: 'commerce-storefront-api',
    build,
    buildMarker: build,
    deployProfile: build,
    packageName: build,
    sourceRevision: sha,
    surface: 'api',
    unitId: build,
    version: '1',
  },
  status: 'ready',
  versionSkew: 'none',
};
const guestToken = (iat: number) =>
  `offline.${base64url.encode(
    JSON.stringify({
      aud: ready.marker.appId,
      compositionRevision,
      exp: iat + 300,
      iat,
      iss: build,
      jti: runId,
      principal: {
        authBindingId: runId,
        authContextRef: 'api-key:offline',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        legalEntityId,
        principalId: clientId,
        tenantId,
        trustedStorefrontId: storefrontAppId,
        trustedStorefrontResourceId: runId,
      },
      sub: clientId,
      targetBuildMarker: build,
      tokenUse: 'storefront_client_access',
      ver: 2,
    }),
  )}.fixture`;
const word = runToken(runId);
const categoryRef = {
  moduleId: 'commerce.catalog',
  resourceId: categoryId,
  resourceType: 'commerce.catalog.product-category',
  tenantId,
};
const category = {
  categoryRef,
  hidden: false,
  lifecycle: 'ACTIVE',
  name: `Kategorie ${word}`,
  position: 0,
  revision: 1,
};
const created = { category, changed: true, hierarchyRevision: 7 };
const retired = { category: { ...category, lifecycle: 'RETIRED', revision: 2 }, changed: true, hierarchyRevision: 8 };
const changes = [runId, principalId, categoryId, product.productId].map((id, i) => ({
  id,
  kind: i === 0 ? 'LOCALIZED_LABEL' : 'FIELD_GRANT',
  revision: 1,
}));
const create = 'create-product-category';
const grant = 'govern-discovery-authority';
const retire = 'retire-product-category';
const writes = [create, grant, retire];
const afterGrant = 'searches-2';
// Every hit carries the address its storefront confirmed; none is confirmed here.
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const hit = { categoryId, link, name: `Šroubováky ${word}` };
const listing = {
  items: [{ link, matches: [], name: 'Kleště', productId: product.productId }],
  sort: 'RELEVANCE',
  state: 'results',
};
const full = (items: readonly (typeof hit)[]) => ({
  categories: { items, state: 'ready' },
  content: { items: [], state: 'ready' },
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: { items: [] },
  state: 'results',
});

// Real owner clients and guest codecs. A scripted override is consumed once, so an illicit retry could mask a refusal.
const apply = ['--apply', '--sha', sha];
const queryFlag = '--product-query';
const idFlag = '--product-id';
const flags = [...apply, queryFlag, product.query, idFlag, product.productId];
const run = Effect.fnUntraced(function* run(step: string, reply: Response, args: readonly string[] = flags) {
  const guest = guestToken(Math.floor((yield* Clock.currentTimeMillis) / 1000));
  const reads: string[] = [];
  const fs = FileSystem.makeNoop({
    exists: () => Effect.succeed(true),
    readFileString: (path) =>
      Effect.sync(() => {
        reads.push(path);
        return JSON.stringify(files.get(path.split('/').at(-1) ?? ''));
      }),
    stat: () => Effect.succeed(file),
  });
  const calls: string[] = [];
  const actions: string[] = [];
  const keys: (string | null)[] = [];
  const bodies = new Map<string, unknown>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { origin, pathname: path, search } = new URL(request.url);
    expect(origin).toBe(shellOrigin);
    expect(search).toBe('');
    expect(request.redirect).toBe('manual');
    const route = path.split('/').at(-1) ?? '';
    const key = writes.includes(route) ? route : `${route}-${String(actions.length)}`;
    const override = key === step && !calls.includes(key);
    calls.push(key);
    if (route === 'gateway-context') {
      expect(await request.json()).toEqual({ audience: 'catalog', compositionRevision });
    }
    if (path.includes('/actions/')) {
      expect(request.headers.get('authorization')).toBe('Bearer offline');
      expect(request.headers.get('x-ontos-composition-revision')).toBe(compositionRevision);
      actions.push(route);
      keys.push(request.headers.get('idempotency-key'));
      bodies.set(route, await request.json());
    }
    if (path.includes('/storefront/v1/')) {
      expect(request.headers.get('authorization')).toBe(`Bearer ${guest}`);
      expect(request.headers.get('ontos-channel')).toBe('B2C');
      expect(request.headers.has('cookie')).toBe(false);
      bodies.set(key, await request.json());
    }
    const items = actions.length === 2 ? [hit] : [];
    if (override) {
      return reply;
    }
    const replies = {
      composition: {
        compositionRevision,
        deniedAppIds: [],
        gatewayAudiences: ['catalog'],
        homeComponents: [],
        integrationComponents: [],
        navigation: [],
        state: 'available',
        unavailableDeployments: [],
      },
      [create]: created,
      'gateway-context': {
        apiBaseUrl: moduleReleaseApiBaseUrl('catalog', build),
        compositionRevision,
        expiresAt: 12_345,
        token: 'offline',
      },
      [grant]: { changes },
      'product-searches': listing,
      readiness: ready,
      [retire]: retired,
      'search-suggestions': { groups: [{ group: 'CATEGORIES', items }], state: 'suggestions' },
      searches: full(items),
      session: { identity: { ...owner, legalEntityId, legalName: 'Demo' }, state: 'authenticated' },
      'sign-in': { identity: owner },
      'sign-out': { signedOut: true },
      switch: { selectedLegalEntityId: legalEntityId },
      token: { access_token: guest, expires_in: 300, token_type: 'Bearer' },
    };
    return Response.json(new Map(Object.entries(replies)).get(route));
  };
  const output = yield* TestConsole.make;
  const result = yield* Command.runWith(
    categoryCommand,
    cliOptions,
  )(args).pipe(
    Effect.tapError(reportFailure),
    Effect.result,
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideServiceEffect(ProofRecorder, proofRecorder),
    Effect.provideService(Console.Console, output),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ HOME: '/offline' })),
    Effect.provideService(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => new Uint8Array(size).fill(0xab)),
    ),
    Effect.provideContext(yield* Layer.build(Layer.merge(NodeServices.layer, proofHttp))),
  );
  const printed = JSON.stringify([yield* output.logLines, yield* output.errorLines]);
  for (const value of [product.query, word.slice(0, -1), guest, hidden, owner.email]) {
    expect(printed).not.toContain(value);
  }
  return { actions, bodies, calls, keys, printed, reads, result };
});

it.live('requires opt-in, a full SHA, a valid product UUID and a real query before opening any inputs', () =>
  Effect.gen(function* optIn() {
    for (const args of [
      [],
      flags.slice(1),
      [...apply, queryFlag, product.query],
      [...apply, idFlag, product.productId],
      ['--apply', '--sha', 'main', ...flags.slice(3)],
      [...apply, queryFlag, '   ', idFlag, product.productId],
      [...apply, queryFlag, 'x'.repeat(201), idFlag, product.productId],
      [...apply, queryFlag, product.query, idFlag, 'not-a-uuid'],
    ]) {
      const { calls, reads, result } = yield* run('', new Response(), args);
      expect(Result.isFailure(result)).toBe(true);
      expect(reads).toEqual([]);
      expect(calls).toEqual([]);
    }
  }),
);

it.live('waits only for publication, grants the Czech label, then retires the exact new category', () =>
  Effect.gen(function* publication() {
    const { actions, bodies, calls, keys, printed, result } = yield* run(afterGrant, Response.json(full([])));
    Result.getOrThrow(result);
    expect(printed).toContain(`category ${categoryId} verified and retired; publication attempts: 2`);
    expect(actions).toEqual(writes);
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((key) => key?.includes(runId) === true)).toBe(true);
    const approved = yield* Schema.decodeUnknownEffect(GovernDiscoveryAuthorityPayloadSchema)(bodies.get(grant));
    const [, firstGrant] = approved.changes;
    if (firstGrant?.kind !== 'FIELD_GRANT') {
      return yield* Effect.die('Missing field grant');
    }
    const effectiveFrom = DateTime.formatIso(firstGrant.decision.effectiveFrom);
    expect(bodies.get(grant)).toMatchObject({
      changes: [
        { decision: { label: hit.name, locale: 'cs', resourceId: categoryId, state: 'APPROVED' }, expectedRevision: 0 },
        ...['CATEGORY_IDENTITY', 'CATEGORY_LABEL', 'CATEGORY_LABEL'].map((field, i) => ({
          decision: {
            effectiveFrom,
            state: 'GRANTED',
            target:
              i === 0
                ? { field, resourceId: categoryId, scope: 'B2C_GUEST_DISCOVERY', tenantId }
                : { field, language: 'cs', resourceId: categoryId, scope: 'B2C_GUEST_DISCOVERY', tenantId },
            use: i === 2 ? 'MATCH' : 'DISPLAY',
          },
          evidenceRefs: [`${OWNER_ACTOR}:${runId}`],
          expectedRevision: 0,
        })),
      ],
    });
    expect(bodies.get(retire)).toMatchObject({ categoryRef, expectedRevision: 1 });
    for (const stage of ['0', '1', '2', '3']) {
      expect(bodies.get(`product-searches-${stage}`)).toMatchObject({ locale: 'cs', query: product.query });
      expect(bodies.get(`searches-${stage}`)).toMatchObject({ locale: 'cs', query: word });
      expect(bodies.get(`search-suggestions-${stage}`)).toEqual({ locale: 'cs', query: word.slice(0, -1) });
    }
    expect(calls.slice(-2)).toEqual(['readiness-3', 'sign-out-3']);
    return yield* Effect.void;
  }),
);

it.live('never retries refusal, unavailable groups or incorrect results; retires once even on failure', () =>
  Effect.gen(function* abort() {
    for (const [step, response] of [
      [grant, new Response(null, { status: 403 })],
      [afterGrant, new Response(null, { status: 503 })],
      [afterGrant, Response.json({ ...full([]), categories: { state: 'unavailable' } })],
      [afterGrant, Response.json(full([{ ...hit, categoryId: product.productId }]))],
      ['search-suggestions-2', Response.json({ groups: [], state: 'suggestions' })],
      ['product-searches-2', Response.json({ ...listing, items: [] })],
      ['product-searches-3', Response.json({ ...listing, items: [] })],
      ['searches-3', Response.json(full([hit]))],
      [retire, new Response(null, { status: 409 })],
    ] as const) {
      const { actions, calls, result } = yield* run(step, response);
      expect(Result.isFailure(result), step).toBe(true);
      expect(actions).toEqual(writes);
      expect(calls.filter((call) => call === step)).toHaveLength(1);
    }
  }),
);

it.live('requires the deployed SHA, an empty baseline and a fresh owned revision before granting or cleaning up', () =>
  Effect.gen(function* safety() {
    for (const [step, response, expected] of [
      ['readiness-0', { ...ready, marker: { ...ready.marker, sourceRevision: 'b'.repeat(40) } }, []],
      ['searches-0', full([hit]), []],
      [create, { ...created, category: { ...category, revision: 2 } }, [create]],
      ['searches-1', full([hit]), [create, retire]],
      ['readiness-1', { ...ready, versionSkew: 'skew' }, [create]],
      [
        'session-1',
        { identity: { ...owner, legalEntityId, legalName: 'Demo', principalId: categoryId }, state: 'authenticated' },
        [create],
      ],
      ['product-searches-0', { ...listing, items: [{ link, matches: [], name: 'Other', productId: categoryId }] }, []],
      [
        'gateway-context-2',
        {
          apiBaseUrl: moduleReleaseApiBaseUrl('catalog', 'other'),
          compositionRevision,
          expiresAt: 12_345,
          token: 'offline',
        },
        [create, grant],
      ],
    ] as const) {
      const { actions, result } = yield* run(step, Response.json(response));
      expect(Result.isFailure(result), step).toBe(true);
      expect(actions).toEqual(expected);
    }
  }),
);
