import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { NodeServices } from '@effect/platform-node';
import { Layer, ByteSize, Clock, ConfigProvider, Console, Effect, FileSystem, Option, Result } from 'effect';
import { Command } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { TestConsole } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { base64url } from 'jose';

import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { cliOptions, proofHttp, reportFailure, tenantId } from './guest-proof.mts';
import { listingCommand } from './listing-cli.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

// Synthetic inputs to the shared DEV loader. No staff session, gateway or action route is available.
const shellOrigin = 'https://ontos.web-revolution.cz';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const runId = 'abababab-abab-4bab-abab-abababababab';
const categoryId = '10000000-0000-4000-8000-000000000002';
const productId = '10000000-0000-4000-8000-000000000003';
const principalId = '10000000-0000-4000-8000-000000000004';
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

const query = 'private-query';
const args = ['--sha', sha, '--query', query];
const filter = JSON.stringify({ id: categoryId, kind: 'category', productIds: [productId] });
const fullCursor = 'private-full';
const listCursor = 'private-list';
// Every hit carries the address its storefront confirmed; none is confirmed here.
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const product = { link, matches: [], name: hidden, productId };
const first = { items: [product], total: 2 };
const second = { items: [{ ...product, productId: runId }], total: 2 };
const disabled = { state: 'disabled' };
const groupOrder = ['PRODUCTS', 'CATEGORIES', 'CONTENT'];
const full = { categories: disabled, content: disabled, groupOrder, state: 'results' };
const listing = {
  facets: {
    items: [
      { key: { kind: 'category' }, kind: 'values', values: [{ count: 1, value: { categoryId, kind: 'category' } }] },
    ],
    state: 'ready',
  },
  sort: 'RELEVANCE',
  state: 'results',
};
const productsRoute = 'product-searches';
const pass = 'PASS DEV listing';
const run = Effect.fnUntraced(function* run(flags: readonly string[], failCheck = -1) {
  const guest = guestToken(Math.floor((yield* Clock.currentTimeMillis) / 1000));
  const output = yield* TestConsole.make;
  const inputs: string[] = [];
  const fs = FileSystem.makeNoop({
    exists: () => Effect.succeed(true),
    readFileString: (path) =>
      Effect.sync(() => {
        inputs.push(path);
        return JSON.stringify(files.get(path.split('/').at(-1) ?? ''));
      }),
    stat: () => Effect.succeed(file),
  });
  const conflict = yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, hidden);
  const replies = [
    Response.json({ ...full, products: { ...first, nextCursor: fullCursor } }),
    Response.json({ ...listing, ...first, nextCursor: listCursor }),
    Response.json({ ...full, products: second }),
    Response.json({ ...listing, ...second }),
    Response.json(conflict, { status: 409 }),
    Response.json({ ...listing, items: [product], total: 1 }),
  ];
  const paths: string[] = [];
  const questions: unknown[] = [];
  let checks = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname.split('/').at(-1) ?? '';
    paths.push(path);
    expect(url.origin).toBe(shellOrigin);
    expect(url.search).toBe('');
    expect(request.redirect).toBe('manual');
    expect(request.headers.has('cookie')).toBe(false);
    if (path === 'readiness') {
      checks += 1;
      return Response.json(
        checks === failCheck ? { ...ready, marker: { ...ready.marker, sourceRevision: 'b'.repeat(40) } } : ready,
      );
    }
    if (path === 'token') {
      return Response.json({ access_token: guest, expires_in: 300, token_type: 'Bearer' });
    }
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe(`Bearer ${guest}`);
    expect(request.headers.get('ontos-channel')).toBe('B2C');
    questions.push(await request.json());
    return replies.shift() ?? new Response(hidden, { status: 500 });
  };
  const result = yield* Command.runWith(
    listingCommand,
    cliOptions,
  )(flags).pipe(
    Effect.tapError(reportFailure),
    Effect.result,
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideServiceEffect(ProofRecorder, proofRecorder),
    Effect.provideService(Console.Console, output),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({ HOME: '/offline' })),
    Effect.provideContext(yield* Layer.build(Layer.merge(NodeServices.layer, proofHttp))),
  );
  const printed = JSON.stringify([yield* output.logLines, yield* output.errorLines]);
  for (const value of [query, fullCursor, listCursor, hidden, guest, clientId, productId]) {
    expect(printed).not.toContain(value);
  }
  return { inputs, paths, printed, questions, result };
});

it.live('uses one guest token and only release checks and read routes, including the deliberate 409', () =>
  Effect.gen(function* listingCli() {
    const { paths, printed, questions, result } = yield* run(args);
    Result.getOrThrow(result);
    expect(paths).toEqual([
      'readiness',
      'token',
      'readiness',
      'searches',
      'readiness',
      productsRoute,
      'readiness',
      'searches',
      'readiness',
      productsRoute,
      'readiness',
      productsRoute,
      'readiness',
    ]);
    expect(questions[0]).toEqual({ limit: 1, locale: 'cs', query });
    expect(printed).toContain(pass);
    expect(printed).toContain('filter unmeasured');
    const measured = yield* run([...args, '--page-size', '1', '--filter', filter]);
    Result.getOrThrow(measured.result);
    expect(measured.questions.at(-1)).toMatchObject({ filters: { categoryIds: [categoryId] } });
    expect(measured.printed).toContain('filter category');
  }),
);

it.live('rejects invalid flags before configuration and stops on initial, mid-run or final SHA drift', () =>
  Effect.gen(function* safety() {
    for (const flags of [
      args.slice(0, 2),
      args.slice(2),
      ['--sha', 'main', '--query', query],
      [...args, '--page-size', '25'],
      [...args, '--filter', '{}'],
      [...args, '--apply'],
    ]) {
      const proof = yield* run(flags);
      expect(Result.isFailure(proof.result)).toBe(true);
      expect(proof.inputs).toEqual([]);
      expect(proof.paths).toEqual([]);
    }
    for (const [failCheck, count] of [
      [1, 0],
      [4, 2],
      [7, 5],
    ] as const) {
      const proof = yield* run(args, failCheck);
      expect(Result.isFailure(proof.result)).toBe(true);
      expect(proof.questions).toHaveLength(count);
      expect(proof.paths.at(-1)).toBe('readiness');
      expect(proof.printed).not.toContain(pass);
    }
  }),
);
