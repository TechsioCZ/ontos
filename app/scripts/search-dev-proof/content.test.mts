import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import { NodeServices } from '@effect/platform-node';
import { Layer, ByteSize, Clock, ConfigProvider, Console, Effect, FileSystem, Option, Result, Schema } from 'effect';
import { Command } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { TestConsole } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { base64url } from 'jose';

import type { StorefrontSearchContent } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import {
  ChangeSelectionPayloadSchema,
  CreateContentPayloadSchema,
} from '../../verticals/content/shared/action-contracts.ts';
import { contentCommand } from './content.mts';
import { cliOptions, proofHttp, reportFailure } from './guest-proof.mts';
import type { JsonBody } from './http.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

const origin = 'https://ontos.web-revolution.cz';
const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const storefrontAppId = 'ontos-demo-search';
const principalId = '10000000-0000-4000-8000-000000000001';
const clientId = '10000000-0000-4000-8000-000000000002';
const contentId = '10000000-0000-4000-8000-000000000003';
const variantId = '10000000-0000-4000-8000-000000000004';
const revisionId = '10000000-0000-4000-8000-000000000005';
const other = '10000000-0000-4000-8000-000000000006';
const sha = 'a'.repeat(40);
const compositionRevision = 'b'.repeat(64);
const build = 'c'.repeat(16);
const flags = ['--apply', '--sha', sha];
const owner = { displayName: 'Owner', email: 'demo-owner@ontos.web-revolution.cz', principalId, tenantId };
const ready = {
  checks: { api: 'ready', moduleFederation: 'ready', ssr: 'ready', translations: 'ready' },
  marker: {
    appId: 'commerce-storefront-api',
    build,
    buildMarker: build,
    deployProfile: 'fixture',
    packageName: '@app/commerce-storefront-api',
    sourceRevision: sha,
    surface: 'api',
    unitId: 'app/commerce-storefront-api',
    version: '1',
  },
  status: 'ready',
  versionSkew: 'none',
};
const published = { changePosition: 16, contentId, publicationVersion: 1, revisionId, variantId };
// Every hit carries the address its storefront confirmed (none for Content); a Full answer names its group order.
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const groupOrder = ['PRODUCTS', 'CATEGORIES', 'CONTENT'];
const withdrawn = { ...published, changePosition: 18, publicationVersion: 2 };
const ownerReplies = [
  { contentId, version: 1 },
  { contentId, publicationVersion: 0, variantId },
  { contentId, revisionId, sequence: 1, variantId },
  published,
  { changePosition: 17, version: 1 },
  withdrawn,
  { changePosition: 19, version: 2 },
];
const passSummary = 'PASS DEV Content';
const signIn = '/auth/sign-in';
const signOut = '/auth/sign-out';
const gateway = '/auth/gateway-context';
const session = '/auth/session';
const sessionCookie = 'staff=private-test-cookie';
const changeSelection = 'change-selection';
const isResponse = Schema.is(Schema.instanceOf(Response));
const apiBaseUrl = moduleReleaseApiBaseUrl('content', 'content-build');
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

interface Scenario {
  readonly args?: readonly string[];
  readonly claimedStorefront?: string;
  readonly configStorefront?: string;
  readonly demoTenant?: string;
  readonly hitPatch?: Partial<StorefrontSearchContent>;
  readonly replies?: Readonly<Record<string, JsonBody | Response>>;
  readonly shell?: string;
}

// Only synthetic inputs and in-process HTTP. Exercise the actual command, generated owner clients and guest codecs.
const run = Effect.fn('ContentProofTest.run')(function* run(options: Scenario = {}) {
  const requests: string[] = [];
  const actions: { readonly name: string; readonly payload: unknown }[] = [];
  const questions: unknown[] = [];
  const keys = new Set<string | null>();
  const output = yield* TestConsole.make;
  const files = new Map([
    [
      'dev-config.json',
      {
        demoProjectId: 'stable',
        origins: { shell: options.shell ?? origin, storefront: origin },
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
          { legalEntityId, slug: 'ontos-demo', tenantId: options.demoTenant ?? tenantId },
          { legalEntityId, slug: 'ontos-platform-admin', tenantId: other },
        ],
      },
    ],
    [
      'storefront-search-client.json',
      {
        clientId,
        marketId: other,
        secret: hidden,
        sellingLegalEntityId: legalEntityId,
        storefrontAppId: options.configStorefront ?? storefrontAppId,
        storefrontApplicationId: other,
      },
    ],
  ]);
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
  const iat = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const claims = {
    aud: 'commerce-storefront-api',
    compositionRevision,
    exp: iat + 300,
    iat,
    iss: 'fixture',
    jti: other,
    principal: {
      authBindingId: other,
      authContextRef: 'api-key:fixture',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key',
      legalEntityId,
      principalId: clientId,
      tenantId,
      trustedStorefrontId: options.claimedStorefront ?? storefrontAppId,
      trustedStorefrontResourceId: other,
    },
    sub: clientId,
    targetBuildMarker: build,
    tokenUse: 'storefront_client_access',
    ver: 2,
  };
  const guest = `offline.${base64url.encode(JSON.stringify(claims))}.fixture`;
  const fixtures = new Map<string, JsonBody>([
    [signIn, { identity: owner }],
    ['/auth/legal-entity/switch', { selectedLegalEntityId: legalEntityId }],
    [
      '/shell/composition',
      {
        compositionRevision,
        deniedAppIds: [],
        gatewayAudiences: ['content'],
        homeComponents: [],
        integrationComponents: [],
        navigation: [],
        state: 'available',
        unavailableDeployments: [],
      },
    ],
    [session, { identity: { ...owner, legalEntityId, legalName: 'Demo' }, state: 'authenticated' }],
    ['/auth/oauth2/token', { access_token: guest, expires_in: 300, token_type: 'Bearer' }],
    [gateway, { apiBaseUrl, compositionRevision, expiresAt: 12_345, token: hidden }],
    [signOut, { signedOut: true }],
  ]);
  let name = '';
  let useKey = '';
  const response = (step: string, value: JsonBody) => {
    requests.push(step);
    const reply = options.replies?.[step] ?? value;
    if (isResponse(reply)) {
      return reply;
    }
    return Response.json(
      reply,
      step === signIn ? { headers: { 'set-cookie': `${sessionCookie}; Path=/; Secure; HttpOnly` } } : {},
    );
  };
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(request.redirect).toBe('manual');
    expect(url.origin).toBe(origin);
    expect(url.search).toBe('');
    const path = url.pathname.replace(/^\/shell-super-app-api/u, '');
    if (path === '/commerce-storefront-api-api/commerce-storefront-api/readiness') {
      return response(`ready-${String(actions.length)}`, ready);
    }
    const fixture = fixtures.get(path);
    if (fixture !== undefined) {
      if (path === gateway) {
        expect(request.headers.get('cookie')).toBe(sessionCookie);
        expect(await request.json()).toEqual({ audience: 'content', compositionRevision });
        return response(`gateway-${String(actions.length)}`, fixture);
      }
      return response(path === session ? `session-${String(actions.length)}` : path, fixture);
    }
    expect(request.method).toBe('POST');
    const payload: unknown = await request.json();
    if (url.pathname.startsWith(`${apiBaseUrl}/content/actions/`)) {
      expect(request.headers.get('authorization')).toBe(`Bearer ${hidden}`);
      expect(request.headers.get('x-ontos-composition-revision')).toBe(compositionRevision);
      keys.add(request.headers.get('idempotency-key'));
      const action = url.pathname.split('/').at(-1) ?? '';
      if (action === 'create-content') {
        name = Schema.decodeUnknownSync(CreateContentPayloadSchema)(payload).internalName;
      }
      if (action === changeSelection && actions.length === 4) {
        ({
          use: { useKey },
        } = Schema.decodeUnknownSync(ChangeSelectionPayloadSchema)(payload));
      }
      actions.push({ name: action, payload });
      return response(`action-${String(actions.length)}`, ownerReplies[actions.length - 1] ?? {});
    }
    expect(request.headers.has('cookie')).toBe(false);
    expect(request.headers.get('authorization')).toBe(`Bearer ${guest}`);
    expect(request.headers.get('ontos-channel')).toBe('B2C');
    questions.push(payload);
    const items = actions.length === 5 ? [{ contentId, language: 'cs', link, name, useKey, ...options.hitPatch }] : [];
    if (path === '/commerce-storefront-api-api/storefront/v1/searches') {
      return response(`full-${String(actions.length)}`, {
        categories: { state: 'disabled' },
        content: { items, state: 'ready' },
        groupOrder,
        products: { items: [] },
        state: 'results',
      });
    }
    expect(path).toBe('/commerce-storefront-api-api/storefront/v1/search-suggestions');
    return response(`prefix-${String(actions.length)}`, {
      groups: [{ group: 'CONTENT', items }],
      state: 'suggestions',
    });
  };
  const result = yield* Command.runWith(
    contentCommand,
    cliOptions,
  )(options.args ?? flags).pipe(
    Effect.tapError(reportFailure),
    Effect.result,
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(FetchHttpClient.Fetch, fakeFetch),
    Effect.provideServiceEffect(ProofRecorder, proofRecorder),
    Effect.provideService(Console.Console, output),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ HOME: '/offline' })),
    Effect.provideContext(
      yield* Layer.build(Layer.mergeAll(NodeServices.layer, proofHttp, SecureRandom.layerWebCrypto)),
    ),
  );
  const printed = JSON.stringify([yield* output.logLines, yield* output.errorLines]);
  expect(printed).not.toContain(hidden);
  expect(printed).not.toContain(guest);
  expect(printed).not.toContain(sessionCookie);
  expect(printed).not.toContain(clientId);
  expect(printed).not.toContain(owner.email);
  return { actions, keys, name, printed, questions, reads, requests, result, useKey };
});

it.live('requires opt-in and a full release pin before reading even the synthetic inputs', () =>
  Effect.gen(function* explicit() {
    for (const args of [[], ['--apply'], ['--sha', sha], ['--apply', '--sha', 'main']]) {
      const proof = yield* run({ args });
      expect(Result.isFailure(proof.result)).toBe(true);
      expect(proof.reads).toEqual([]);
      expect(proof.requests).toEqual([]);
    }
  }),
);

it.live(
  'uses the owner only for new tenant content, checking anonymous full and prefix hits before undoing the selection',
  () =>
    Effect.gen(function* lifecycle() {
      const proof = yield* run();
      Result.getOrThrow(proof.result);
      const { actions, keys, name, printed, questions, requests, useKey } = proof;
      const word = name.split(' ').at(-1) ?? '';
      expect(name).toMatch(/^Jak vybrat šroubovák zk[a-z]+$/u);
      expect(useKey).toMatch(/^d26-[0-9a-f-]{36}$/u);
      expect(printed).not.toContain(word.slice(0, -1));
      expect(printed).not.toContain(useKey);
      expect(printed).toContain(passSummary);
      expect(keys.size).toBe(7);
      expect(keys.has(null)).toBe(false);
      const scope = { kind: 'TENANT' };
      const selection = { language: 'cs', target: scope, use: { useKey } };
      expect(actions).toEqual([
        { name: 'create-content', payload: { internalName: name, kind: 'ARTICLE' } },
        { name: 'create-variant', payload: { contentId, language: 'cs', scope } },
        {
          name: 'save-revision',
          payload: {
            contentId,
            document: { blocks: [expect.objectContaining({ type: 'paragraph' })], title: name },
            variantId,
          },
        },
        { name: 'publish-revision', payload: { contentId, expectedPublicationVersion: 0, revisionId, variantId } },
        { name: changeSelection, payload: { ...selection, choice: 'VARIANT', expectedVersion: 0, variantId } },
        { name: 'withdraw-publication', payload: { contentId, expectedPublicationVersion: 1, variantId } },
        { name: changeSelection, payload: { ...selection, choice: 'UNSET', expectedVersion: 1 } },
      ]);
      expect(questions).toEqual(
        [0, 3, 5, 6].flatMap(() => [
          { limit: 24, locale: 'cs', query: word },
          { locale: 'cs', query: word.slice(0, -1) },
        ]),
      );
      expect(requests.filter((step) => /^(?:full|prefix|action)-/u.test(step))).toEqual([
        'full-0',
        'prefix-0',
        'action-1',
        'action-2',
        'action-3',
        'full-3',
        'prefix-3',
        'action-4',
        'action-5',
        'full-5',
        'prefix-5',
        'action-6',
        'full-6',
        'prefix-6',
        'action-7',
      ]);
      expect(requests.at(-1)).toBe(signOut);
      const another = yield* run();
      Result.getOrThrow(another.result);
      expect(another.useKey).not.toBe(useKey);
      expect(another.name).not.toBe(name);
    }),
);

it.live('refuses other tenants, origins, storefronts, owner identities and releases before writing', () =>
  Effect.gen(function* wrongTarget() {
    for (const failure of [
      { shell: 'https://other.example.test' },
      { configStorefront: 'other' },
      { demoTenant: other },
      { claimedStorefront: 'other' },
      {
        replies: {
          'session-0': {
            identity: { ...owner, legalEntityId, legalName: 'Demo', principalId: other },
            state: 'authenticated',
          },
        },
      },
      { replies: { 'ready-0': { ...ready, versionSkew: 'skew' } } },
      { replies: { 'ready-0': { ...ready, marker: { ...ready.marker, sourceRevision: 'd'.repeat(40) } } } },
      {
        replies: {
          'gateway-0': {
            apiBaseUrl,
            compositionRevision: 'd'.repeat(64),
            expiresAt: 12_345,
            token: hidden,
          },
        },
      },
      {
        replies: {
          'gateway-0': { apiBaseUrl: '/other-api', compositionRevision, expiresAt: 12_345, token: hidden },
        },
      },
    ]) {
      const proof = yield* run(failure);
      expect(Result.isFailure(proof.result)).toBe(true);
      expect(proof.actions).toEqual([]);
    }
  }),
);

it.live('stops at skew, conflicting owner evidence or an existing selection; never retries or adopts it', () =>
  Effect.gen(function* mismatch() {
    for (const [step, reply, count] of [
      ['ready-3', { ...ready, status: 'unavailable' }, 3],
      ['ready-4', { ...ready, marker: { ...ready.marker, buildMarker: 'replaced' } }, 4],
      [
        'gateway-1',
        {
          apiBaseUrl: moduleReleaseApiBaseUrl('content', 'replaced'),
          compositionRevision,
          expiresAt: 12_345,
          token: hidden,
        },
        1,
      ],
      ['action-2', { contentId: other, publicationVersion: 0, variantId }, 2],
      ['action-3', { contentId, revisionId, sequence: 2, variantId }, 3],
      ['action-4', { ...published, revisionId: other }, 4],
      ['action-5', Response.json({ detail: hidden }, { status: 409 }), 5],
      ['action-5', { changePosition: 17, version: 2 }, 5],
      ['action-6', { ...withdrawn, revisionId: other }, 6],
    ] as const) {
      const proof = yield* run({ replies: { [step]: reply } });
      expect(Result.isFailure(proof.result)).toBe(true);
      expect(proof.actions).toHaveLength(count);
      expect(proof.requests.at(-1)).toBe(signOut);
    }
  }),
);

it.live('never counts disabled, missing, stale or incorrect guest answers as proof', () =>
  Effect.gen(function* incorrect() {
    for (const hitPatch of [{ contentId: other }, { language: 'en' }, { name: 'different' }, { useKey: 'wrong' }]) {
      const proof = yield* run({ hitPatch });
      expect(Result.isFailure(proof.result)).toBe(true);
      expect(proof.actions.slice(5)).toEqual([
        { name: 'withdraw-publication', payload: { contentId, expectedPublicationVersion: 1, variantId } },
        {
          name: changeSelection,
          payload: {
            choice: 'UNSET',
            expectedVersion: 1,
            language: 'cs',
            target: { kind: 'TENANT' },
            use: { useKey: proof.useKey },
          },
        },
      ]);
      expect(proof.printed).not.toContain(passSummary);
    }
    const hit = { contentId, language: 'cs', link, name: 'different', useKey: 'wrong' };
    const page = { categories: { state: 'disabled' }, groupOrder, products: { items: [] }, state: 'results' };
    const stale = { groups: [{ group: 'CONTENT', items: [hit] }], state: 'suggestions' };
    for (const [step, reply, count] of [
      ['full-0', { ...page, content: { state: 'disabled' } }, 0],
      ['prefix-0', { groups: [], state: 'suggestions' }, 0],
      ['full-3', { ...page, content: { items: [hit], state: 'ready' } }, 3],
      ['full-5', { ...page, content: { items: [hit], state: 'ready' } }, 7],
      ['prefix-5', stale, 7],
      ['full-5', { ...page, content: { state: 'disabled' } }, 5],
      ['prefix-5', Response.json({ detail: hidden }, { status: 401 }), 5],
      ['full-6', Response.json({ detail: hidden }, { status: 503 }), 6],
      ['prefix-6', stale, 7],
    ] as const) {
      const proof = yield* run({ replies: { [step]: reply } });
      expect(Result.isFailure(proof.result)).toBe(true);
      expect(proof.actions).toHaveLength(count);
      expect(proof.printed).not.toContain(passSummary);
    }
  }),
);

it.live('a wrong public hit never overrides release, session, gateway or withdrawal guards during cleanup', () =>
  Effect.gen(function* cleanup() {
    for (const [step, response, count] of [
      ['ready-5', { ...ready, versionSkew: 'skew' }, 5],
      [
        'session-5',
        { identity: { ...owner, legalEntityId, legalName: 'Demo', principalId: other }, state: 'authenticated' },
        5,
      ],
      [
        'gateway-5',
        {
          apiBaseUrl: moduleReleaseApiBaseUrl('content', 'other'),
          compositionRevision,
          expiresAt: 12_345,
          token: hidden,
        },
        5,
      ],
      ['action-6', Response.json({ detail: hidden }, { status: 409 }), 6],
      ['action-6', { ...withdrawn, revisionId: other }, 6],
      ['ready-6', { ...ready, status: 'unavailable' }, 6],
      ['gateway-6', Response.json({ detail: hidden }, { status: 403 }), 6],
      ['action-7', Response.json({ detail: hidden }, { status: 409 }), 7],
    ] as const) {
      const proof = yield* run({ hitPatch: { contentId: other }, replies: { [step]: response } });
      expect(Result.isFailure(proof.result)).toBe(true);
      expect(proof.actions).toHaveLength(count);
      expect(proof.requests.filter((key) => key === step)).toHaveLength(1);
      expect(proof.requests.at(-1)).toBe(signOut);
    }
  }),
);
