import { CapacityTargetError } from '../bench/search-foundation/targets.mts';
import { ConfigProvider, Effect, Fiber, FileSystem, Option, Result, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { decodeCapacityFixtureManifest } from '../bench/search-foundation/manifest.mts';
import type { CapacityQuestionJson } from '../bench/search-foundation/manifest.mts';
import { runProbe } from '../bench/search-foundation/run.mts';

const expectedSha = 'a'.repeat(40);
const ready = () => Response.json({ marker: { buildMarker: 'build', sourceRevision: expectedSha } });
const token = () => Response.json({ access_token: 'private-access-token' });
const privateText = 'private-query private-access-token staff@example.test private-password';
const listing = {
  class: 'storefront.listing',
  cohort: 'ordinary',
  expect: { state: 'results' },
  id: 'listing',
  request: { locale: 'cs', query: 'private-query' },
} as const;
const staff = {
  account: 'staff',
  class: 'staff.full',
  cohort: 'ordinary',
  expect: {},
  id: 'staff',
  request: { query: 'private-query' },
} as const;
const listingAnswer = () => Response.json({ items: [], sort: 'RELEVANCE', state: 'results' });
const tenantId = '00000000-0000-4000-8000-000000000001';
const staffIdentity = {
  displayName: 'Staff',
  email: 'staff@example.test',
  principalId: '00000000-0000-4000-8000-000000000002',
  tenantId,
};
const signedIn = () => Response.json({ identity: staffIdentity });
const staffSession = () =>
  Response.json({
    identity: { ...staffIdentity, legalEntityId: '00000000-0000-4000-8000-000000000003', legalName: 'Company' },
    state: 'authenticated',
  });
const signedOut = () => Response.json({ signedOut: true });
const signIn = '/shell-super-app-api/auth/sign-in';
const signOut = '/shell-super-app-api/auth/sign-out';
const readiness = '/commerce-storefront-api-api/commerce-storefront-api/readiness';
const storefrontAuth = 'storefront-auth';
const issue = '/shell-super-app-api/auth/oauth2/token';
const products = '/commerce-storefront-api-api/storefront/v1/product-searches';
const options = {
  accountsPath: 'accounts',
  catalogProof: Option.none(),
  cpuSnapshot: Option.none(),
  deploymentSshDir: Option.none(),
  dryRun: false,
  expectedSha,
  interleaveSeed: 1,
  load: false,
  manifestPath: 'manifest',
  operatorAttempts: 1,
  origin: 'https://probe.example.test',
  probeInFlight: Option.some(1),
  reportPath: 'report',
  searchAttempts: 1,
  summaryPath: Option.some('summary'),
  sustainedAttempts: 1,
  timeoutMs: 100,
  windowGapSeconds: 1,
};

interface ProbeOptions {
  readonly dryRun?: boolean;
  readonly inFlight?: number;
  readonly storefront?: boolean;
}

/** A scripted HTTP client and in-memory files only. The unselected identity deliberately has no password. */
const probe = Effect.fnUntraced(function* probe(
  questions: readonly CapacityQuestionJson[],
  replies: readonly (Response | 'hang')[],
  { dryRun = false, inFlight = 1, storefront = true }: ProbeOptions = {},
) {
  const manifest = yield* decodeCapacityFixtureManifest(
    JSON.stringify({
      fixtureId: 'probe',
      kind: 'ontos.search-capacity.fixture',
      population: {
        categoryDepth: 0,
        locales: ['cs'],
        longestTextCharacters: 0,
        maxCodesPerProduct: 0,
        maxVariantsPerProduct: 0,
        products: 0,
        staffUnits: 0,
        variants: 0,
      },
      questions,
      schemaVersion: 1,
      seed: { digest: 'a'.repeat(64), generator: 'probe', seed: 1 },
      staff: { accounts: ['unused', 'staff'].map((key) => ({ email: `${key}@example.test`, key, purpose: key })) },
      storefront: { storefrontAppId: 'probe', tenantId },
      unmeasured: [],
    }),
  );
  const paths: string[] = [];
  const files = new Map<string, string>();
  const reads: string[] = [];
  const http = HttpClient.make((request) => {
    const reply = replies[paths.length];
    paths.push(new URL(request.url).pathname);
    if (reply === 'hang') {
      return Effect.never;
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, reply ?? new Response(null, { status: 500 })));
  });
  const fs = FileSystem.makeNoop({
    readFileString: (path) =>
      Effect.sync(() => {
        reads.push(path);
        return JSON.stringify({ accounts: [{ email: 'staff@example.test', password: 'private-password' }] });
      }),
    writeFileString: (path, data) =>
      Effect.sync(() => {
        files.set(path, data);
      }),
  });
  const config = ConfigProvider.fromUnknown(
    storefront
      ? {
          ONTOS_CAPACITY_STOREFRONT_API_KEY: 'private-key',
          ONTOS_CAPACITY_STOREFRONT_CLIENT_ID: 'probe',
        }
      : {},
  );
  const fiber = yield* runProbe({ ...options, dryRun }, manifest, inFlight).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(ConfigProvider.ConfigProvider, config),
    Effect.result,
    Effect.forkChild,
  );
  yield* TestClock.adjust('100 millis');
  const result = yield* Fiber.join(fiber);
  const error = Result.isFailure(result) ? result.failure : null;
  expect([...files.values(), JSON.stringify(error)].join(' ')).not.toMatch(/private-|@example\.test/u);
  const report = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(files.get('report'));
  expect(report).toMatchObject({ pass: false, probe: true, timeoutMs: 100 });
  return { error, paths, reads, report };
});

it.effect('never reads staff credentials on storefront-only probes and reuses issuance across batches', () =>
  Effect.gen(function* storefrontOnly() {
    const result = yield* probe(
      [listing, { ...listing, class: 'storefront.full', expect: { state: 'empty_query' }, id: 'full' }],
      [ready(), token(), listingAnswer(), ready(), Response.json({ state: 'empty_query' }), ready()],
    );
    expect(result.error).toBeNull();
    expect(result.reads).toEqual([]);
    expect(result.paths).toEqual([
      readiness,
      issue,
      products,
      readiness,
      '/commerce-storefront-api-api/storefront/v1/searches',
      readiness,
    ]);
    expect(result.report).toMatchObject({
      records: [{ questionId: 'listing' }, { questionId: 'full' }],
      status: 'complete',
    });
  }),
);

it.effect('signs in only the selected account once for staff routes without storefront configuration', () =>
  Effect.gen(function* selectedStaff() {
    const result = yield* probe(
      [
        { ...staff, account: 'unused', id: 'other' },
        staff,
        { ...staff, class: 'staff.suggestions', expect: { returned: { exact: 0 } }, id: 'suggest' },
      ],
      [
        ready(),
        signedIn(),
        staffSession(),
        Response.json({
          compositionRevision: 'b'.repeat(64),
          deniedAppIds: [],
          gatewayAudiences: [],
          homeComponents: [],
          integrationComponents: [],
          navigation: [],
          state: 'available',
          unavailableDeployments: [],
        }),
        Response.json({ partial: false, reports: [], results: [] }),
        ready(),
        Response.json({ suggestions: [] }),
        ready(),
        signedOut(),
      ],
      { storefront: false },
    );
    expect(result.error).toBeNull();
    expect(result.reads).toEqual(['accounts']);
    // The session closes once, after the last batch.
    expect(result.paths).toEqual([
      readiness,
      signIn,
      '/shell-super-app-api/auth/session',
      '/shell-super-app-api/shell/composition',
      '/shell-super-app-api/shell/search',
      readiness,
      '/shell-super-app-api/shell/search-suggestions',
      readiness,
      signOut,
    ]);
  }),
);

it.effect('bounds initial readiness, token issuance and staff sign-in without starting any question', () =>
  Effect.gen(function* deadlines() {
    for (const [question, replies, stage, paths] of [
      [listing, ['hang'], 'readiness', [readiness]],
      [listing, [ready(), 'hang'], storefrontAuth, [readiness, issue]],
      // The sign-out registered before the sign-in still runs when the sign-in times out.
      [staff, [ready(), 'hang'], 'staff-sign-in', [readiness, signIn, signOut]],
    ] as const) {
      const result = yield* probe([question], replies);
      expect(result.error).toBeInstanceOf(CapacityTargetError);
      expect(result.paths).toEqual(paths);
      expect(result.report).toHaveProperty(
        'observations',
        expect.arrayContaining([{ completed: 0, elapsedMs: 100, outcome: 'timeout', stage }]),
      );
      expect(result.report).toMatchObject({
        records: [],
        status: 'stopped',
      });
    }
  }),
);

it.effect('reports a rejected staff session without its response text and sends nothing from the batch', () =>
  Effect.gen(function* failedSetup() {
    const result = yield* probe(
      [listing, staff],
      [ready(), token(), signedIn(), Response.json({ state: privateText })],
      { inFlight: 2 },
    );
    expect(result.error).toBeInstanceOf(CapacityTargetError);
    expect(result.paths).toEqual([readiness, issue, signIn, '/shell-super-app-api/auth/session', signOut]);
    expect(result.report).toMatchObject({
      observations: [
        { stage: 'readiness' },
        { stage: storefrontAuth },
        { stage: 'staff-accounts' },
        { outcome: 'failed', stage: 'staff-sign-in' },
      ],
      records: [],
      status: 'stopped',
    });
  }),
);

it.effect('preserves the prior answer on readiness timeout or revision drift and never sets up the next batch', () =>
  Effect.gen(function* stoppedAfterBatch() {
    for (const reply of [
      'hang',
      Response.json({ marker: { buildMarker: 'build', sourceRevision: privateText } }),
    ] as const) {
      const result = yield* probe([listing, staff], [ready(), token(), listingAnswer(), reply]);
      const outcome = reply === 'hang' ? 'timeout' : 'failed';
      expect(result.error).toBeInstanceOf(CapacityTargetError);
      expect(result.reads).toEqual([]);
      expect(result.paths).toEqual([readiness, issue, products, readiness]);
      expect(result.report).toMatchObject({
        observations: [
          { stage: 'readiness' },
          { stage: storefrontAuth },
          { completed: 1, outcome, stage: 'readiness' },
        ],
        records: [{ outcome: { kind: 'answered' } }],
        status: 'stopped',
      });
    }
  }),
);

it.effect('strips remote error strings, drains a refused batch and stops before the next identity', () =>
  Effect.gen(function* refusal() {
    const result = yield* probe(
      [listing, { ...listing, class: 'storefront.full', expect: { state: 'empty_query' }, id: 'full' }, staff],
      [
        ready(),
        token(),
        Response.json({ code: privateText }, { status: 403 }),
        Response.json({ state: 'empty_query' }),
      ],
      { inFlight: 2 },
    );
    expect(result.error).toBeInstanceOf(CapacityTargetError);
    expect(result.paths).toHaveLength(4);
    expect(result.reads).toEqual([]);
    expect(result.report).toMatchObject({
      records: [{ outcome: { kind: 'refused', status: 403 } }, { outcome: { kind: 'answered' } }],
      status: 'stopped',
    });
  }),
);

it.effect('does not contact the target or read accounts for dry runs or unsafe concurrency', () =>
  Effect.gen(function* noContact() {
    for (const args of [{ dryRun: true }, { inFlight: 0 }, { inFlight: 6 }]) {
      const result = yield* probe([listing, staff], [], args);
      expect(result.paths).toEqual([]);
      expect(result.reads).toEqual([]);
      expect(result.report).toMatchObject({
        observations: [],
        records: [],
        status: args.dryRun === true ? 'dry-run' : 'stopped',
      });
    }
  }),
);
