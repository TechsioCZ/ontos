#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Clock, Config, Console, Duration, Effect, FileSystem, Option, Path, Ref, Schedule, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { DATABASE_POOLS } from '../../../packages/core-runtime/src/db/pool-configuration.ts';
import { capacityClasses, decodeCapacityFixtureManifest } from './manifest.mts';
import type { CapacityClass, CapacityFixtureManifest } from './manifest.mts';
import { judgeAll, verdictMarkdown } from './measure.mts';
import type { AttemptRecord } from './measure.mts';
import { CAPACITY_IN_FLIGHT, CAPACITY_WINDOWS, buildCapacitySchedule } from './schedule.mts';
import type { CapacitySchedule } from './schedule.mts';
import {
  CapacityTargetError,
  issueStorefrontToken,
  measureNetworkFloor,
  readDeployedMarker,
  runAttempt,
  signInStaff,
} from './targets.mts';
import type { CapacityClients, CapacityTarget, StaffSession, StorefrontClientCredentials } from './targets.mts';

/*
 * The DEV capacity job of the Core Search foundation (P-8 G-CAPACITY, F-7 T4). It replaces the outdated
 * `scripts/bench/commerce-search/workload.mts`, which still asked the deleted `/oauth/storefront` relays.
 *
 * - Real entries only: the Commerce Storefront API edge with the D24 storefront client (Storefront Registry managed key
 *   -> Shell token endpoint -> access token) and the Shell's staff entry with signed-in staff sessions.
 * - A fixed schedule per class and cohort, decided before the first request, the same in each of three windows, with
 *   50 requests in flight; no attempt is retried; refusals, wrong answers, timeouts and cache-served answers are
 *   failures of their class and rank above every latency.
 * - Pinned and recorded: the expected SHA against what DEV reports, the schema heads of this checkout, the fixture
 *   (seed, digest, population), the schedule digest, the pool limits and the edge's client limits the run needs.
 * - p50/p95/p99/max per class, per window and per cohort, PASS only when every one of them is inside the owner's
 *   bound: 800 ms full search and listing, 300 ms suggestions, under 1 s every operator operation.
 *
 * Secrets: staff passwords are read from the accounts file inside the run and used only as sign-in bodies; the
 * storefront client's managed key comes from `ONTOS_CAPACITY_STOREFRONT_API_KEY`. Neither is ever printed, and no
 * question text enters the report: attempts are reported by question identifier.
 */

const STOREFRONT_READINESS = '/commerce-storefront-api-api/commerce-storefront-api/readiness';
const SEARCH_READINESS = '/commerce-search-api/commerce-search/readiness';
/** The storefront access token lives 300 s; it is renewed well inside that, beside the schedule. */
const TOKEN_RENEWAL = Duration.seconds(120);

const AccountEntrySchema = Schema.Struct({
  email: Schema.String,
  password: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1))),
});
/**
 * The owner's DEV account files: the local `accounts.json` (`accounts[]`) and the `DEV_EXTRA_ACCOUNTS_JSON` bundle
 * (`tenants[].accounts[]`) carry the same email and password members.
 */
const AccountsFileSchema = Schema.Union([
  Schema.Struct({ accounts: Schema.Array(AccountEntrySchema) }),
  Schema.Struct({ tenants: Schema.Array(Schema.Struct({ accounts: Schema.Array(AccountEntrySchema) })) }),
]);

const accountEntries = (file: typeof AccountsFileSchema.Type) =>
  'accounts' in file ? file.accounts : file.tenants.flatMap(({ accounts }) => accounts);

const readPasswords = Effect.fn('SearchCapacity.readPasswords')(function* readPasswords(accountsPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs
    .readFileString(accountsPath)
    .pipe(Effect.mapError(() => new CapacityTargetError({ reason: 'the accounts file cannot be read' })));
  const file = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AccountsFileSchema))(text).pipe(
    Effect.mapError(() => new CapacityTargetError({ reason: 'the accounts file is not an account list' })),
  );
  return new Map(accountEntries(file).map(({ email, password }) => [email, password] as const));
});

const storefrontCredentials = Effect.fn('SearchCapacity.storefrontCredentials')(function* credentialsOf(
  manifest: CapacityFixtureManifest,
) {
  const configured = yield* Config.all({
    clientId: Config.String('ONTOS_CAPACITY_STOREFRONT_CLIENT_ID'),
    secret: Config.Redacted('ONTOS_CAPACITY_STOREFRONT_API_KEY'),
  }).pipe(
    Effect.mapError(
      () =>
        new CapacityTargetError({
          reason:
            'Set ONTOS_CAPACITY_STOREFRONT_CLIENT_ID and ONTOS_CAPACITY_STOREFRONT_API_KEY to the storefront client',
        }),
    ),
  );
  return {
    clientId: configured.clientId,
    legalEntityId: manifest.storefront.legalEntityId ?? null,
    secret: configured.secret,
  } satisfies StorefrontClientCredentials;
});

/** The last migration folder of a package in this checkout: the schema the deployed SHA must carry. */
const schemaHead = Effect.fn('SearchCapacity.schemaHead')(function* schemaHead(directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs
    .readDirectory(path.join(directory, 'drizzle'))
    .pipe(Effect.mapError(() => new CapacityTargetError({ reason: `${directory} has no migration folder` })));
  return {
    head:
      entries
        .filter((entry) => /^\d{14}_/u.test(entry))
        .toSorted()
        .at(-1) ?? null,
    package: directory,
  };
});

/** The pools the measured request paths open, exactly as this checkout sizes them. */
const pinnedPools = () => {
  const { assertionRedemption, gatewayIssuer, ownerPrivate, ownerRequest, searchRequest, shellAuth, shellRuntime } =
    DATABASE_POOLS;
  return [assertionRedemption, gatewayIssuer, ownerPrivate, ownerRequest, searchRequest, shellAuth, shellRuntime].map(
    ({ acquireTimeoutMillis, maxConnections, name }) => ({ acquireTimeoutMillis, maxConnections, name }),
  );
};

interface RunOptions {
  readonly accountsPath: string;
  readonly dryRun: boolean;
  readonly expectedSha: string;
  readonly interleaveSeed: number;
  readonly manifestPath: string;
  readonly operatorAttempts: number;
  readonly origin: string;
  readonly reportPath: string;
  readonly searchAttempts: number;
  readonly summaryPath: Option.Option<string>;
  readonly timeoutMs: number;
  readonly windowGapSeconds: number;
}

const attemptsPerClass = (options: RunOptions) =>
  ({
    operator: options.operatorAttempts,
    'staff.full': options.searchAttempts,
    'staff.suggestions': options.searchAttempts,
    'storefront.full': options.searchAttempts,
    'storefront.listing': options.searchAttempts,
    'storefront.suggestions': options.searchAttempts,
  }) satisfies Record<CapacityClass, number>;

/** The run's pins, recorded whether it measures or only dry-runs. */
const recordedPins = Effect.fn('SearchCapacity.pins')(function* recordedPins(
  options: RunOptions,
  manifest: CapacityFixtureManifest,
  schedule: CapacitySchedule,
) {
  return {
    attemptsPerClass: schedule.attemptsPerClass,
    cachePolicy: {
      cacheServedAnswers: 'failure',
      detectedBy: ['age', 'cf-cache-status', 'x-cache', 'x-cache-status'],
      requestDirective: 'cache-control: no-store',
      warmUp: 'none',
    },
    edgeClientLimits: {
      reason:
        'One storefront client keeps up to 50 requests in flight: ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT and ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT on DEV must admit that, or their 429 refusals count as failures.',
      requiredInFlight: CAPACITY_IN_FLIGHT,
    },
    expectedSha: options.expectedSha,
    fixture: {
      fixtureId: manifest.fixtureId,
      population: manifest.population,
      questions: manifest.questions.length,
      seed: manifest.seed,
    },
    inFlight: CAPACITY_IN_FLIGHT,
    pools: pinnedPools(),
    retries: 0,
    schedule: { digest: schedule.digest, interleaveSeed: schedule.interleaveSeed, windows: CAPACITY_WINDOWS },
    schema: yield* Effect.all([
      schemaHead('packages/core-runtime'),
      schemaHead('verticals/commerce-search'),
      schemaHead('verticals/catalog'),
      schemaHead('verticals/assortment'),
    ]),
    timeoutMs: options.timeoutMs,
  };
});

/** DEV must run exactly the SHA the job was dispatched for; anything else measures other code. */
const requireDeployedSha = Effect.fn('SearchCapacity.requireDeployedSha')(function* requireDeployedSha(
  target: CapacityTarget,
  expectedSha: string,
) {
  const markers = yield* Effect.all([
    readDeployedMarker(target, STOREFRONT_READINESS),
    readDeployedMarker(target, SEARCH_READINESS),
  ]);
  const foreign = markers.find(({ sourceRevision }) => sourceRevision !== expectedSha);
  if (foreign !== undefined) {
    return yield* new CapacityTargetError({
      reason: `${foreign.path} reports source revision ${foreign.sourceRevision}, not ${expectedSha}`,
    });
  }
  return markers;
});

const signInAll = (
  target: CapacityTarget,
  manifest: CapacityFixtureManifest,
  passwords: ReadonlyMap<string, Redacted.Redacted>,
) =>
  Effect.all(
    manifest.staff.accounts.map((account) => {
      const password = passwords.get(account.email);
      return password === undefined
        ? Effect.fail(new CapacityTargetError({ reason: `the accounts file has no password for ${account.key}` }))
        : signInStaff(target, account, password);
    }),
  ).pipe(Effect.map((sessions) => new Map(sessions.map((session) => [session.account.key, session] as const))));

/** Renews the storefront token every two minutes beside the schedule; failed renewals are counted and reported. */
const renewTokens = (
  target: CapacityTarget,
  credentials: StorefrontClientCredentials,
  token: Ref.Ref<Redacted.Redacted>,
  failedRenewals: Ref.Ref<number>,
) =>
  issueStorefrontToken(target, credentials).pipe(
    Effect.matchEffect({
      onFailure: () => Ref.update(failedRenewals, (count) => count + 1),
      onSuccess: (issued) => Ref.set(token, issued),
    }),
    Effect.delay(TOKEN_RENEWAL),
    Effect.repeat(Schedule.forever),
  );

const runWindows = (target: CapacityTarget, clients: CapacityClients, schedule: CapacitySchedule, gapSeconds: number) =>
  Effect.all(
    schedule.windows.map((attempts, window) =>
      Effect.gen(function* windowRun() {
        if (window > 0) {
          yield* Effect.sleep(Duration.seconds(gapSeconds));
        }
        yield* Console.log(
          `window ${String(window + 1)}: ${String(attempts.length)} attempts, ${String(CAPACITY_IN_FLIGHT)} in flight`,
        );
        return yield* Effect.forEach(attempts, (attempt) => runAttempt(target, clients, attempt), {
          concurrency: CAPACITY_IN_FLIGHT,
        });
      }),
    ),
  ).pipe(Effect.map((windows): readonly AttemptRecord[] => windows.flat()));

type CapacityPins = Effect.Success<ReturnType<typeof recordedPins>>;

interface CapacityPlan {
  readonly attemptsPerWindow: number;
  readonly classes: readonly {
    readonly attempts: number;
    readonly capacityClass: CapacityClass;
    readonly cohorts: readonly string[];
  }[];
  readonly dryRun: true;
  readonly pins: CapacityPins;
}

interface CapacityReport {
  readonly deployed: Effect.Success<ReturnType<typeof requireDeployedSha>>;
  readonly endedAtEpochMs: number;
  readonly failedTokenRenewals: number;
  readonly kind: 'ontos.search-capacity.report';
  readonly networkFloor: Effect.Success<ReturnType<typeof measureNetworkFloor>>;
  readonly pass: boolean;
  readonly pins: CapacityPins;
  readonly records: readonly AttemptRecord[];
  readonly schemaVersion: 1;
  readonly startedAtEpochMs: number;
  readonly target: string;
  readonly verdicts: ReturnType<typeof judgeAll>;
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const writeReport = Effect.fn('SearchCapacity.writeReport')(function* writeReport(
  options: RunOptions,
  report: CapacityPlan | CapacityReport,
  markdown: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(options.reportPath, `${yield* encodeJson(report)}\n`);
  if (Option.isSome(options.summaryPath)) {
    yield* fs.writeFileString(options.summaryPath.value, `${markdown}\n`, { flag: 'a' });
  }
});

/** Measures the three windows and writes the report; answers whether every class passed. */
const measure = Effect.fn('SearchCapacity.measure')(function* measure(
  options: RunOptions,
  manifest: CapacityFixtureManifest,
  schedule: CapacitySchedule,
  pins: CapacityPins,
) {
  const target: CapacityTarget = { origin: new URL(options.origin), timeout: Duration.millis(options.timeoutMs) };
  const deployed = yield* requireDeployedSha(target, options.expectedSha);
  const credentials = yield* storefrontCredentials(manifest);
  const passwords = yield* readPasswords(options.accountsPath);
  const staff: ReadonlyMap<string, StaffSession> = yield* signInAll(target, manifest, passwords);
  const storefrontToken = yield* Ref.make(yield* issueStorefrontToken(target, credentials));
  const failedRenewals = yield* Ref.make(0);
  yield* Effect.forkScoped(renewTokens(target, credentials, storefrontToken, failedRenewals));
  const networkFloor = yield* measureNetworkFloor(target, STOREFRONT_READINESS);
  const clients: CapacityClients = { http: yield* HttpClient.HttpClient, staff, storefrontToken };
  const startedAtEpochMs = yield* Clock.currentTimeMillis;
  const records = yield* runWindows(target, clients, schedule, options.windowGapSeconds);
  const verdicts = judgeAll(records);
  const pass = verdicts.every((verdict) => verdict.pass);
  const markdown = [
    `## Search capacity on ${target.origin.origin}: ${pass ? 'PASS' : 'FAIL'}`,
    '',
    `SHA ${options.expectedSha}, fixture ${manifest.fixtureId}, schedule ${schedule.digest.slice(0, 12)}, ${String(CAPACITY_IN_FLIGHT)} in flight, ${String(CAPACITY_WINDOWS)} windows, no retries.`,
    '',
    verdictMarkdown(verdicts),
  ].join('\n');
  yield* writeReport(
    options,
    {
      deployed,
      endedAtEpochMs: yield* Clock.currentTimeMillis,
      failedTokenRenewals: yield* Ref.get(failedRenewals),
      kind: 'ontos.search-capacity.report',
      networkFloor,
      pass,
      pins,
      records,
      schemaVersion: 1,
      startedAtEpochMs,
      target: target.origin.origin,
      verdicts,
    },
    markdown,
  );
  yield* Console.log(markdown);
  return pass;
});

const runSearchCapacity = Effect.fn('SearchCapacity.run')(function* runSearchCapacity(options: RunOptions) {
  const fs = yield* FileSystem.FileSystem;
  const manifestText = yield* fs
    .readFileString(options.manifestPath)
    .pipe(Effect.mapError(() => new CapacityTargetError({ reason: 'the fixture manifest cannot be read' })));
  const manifest = yield* decodeCapacityFixtureManifest(manifestText).pipe(
    Effect.mapError(
      (issue) => new CapacityTargetError({ reason: `the fixture manifest is invalid: ${issue.message}` }),
    ),
  );
  const schedule = buildCapacitySchedule({
    attemptsPerClass: attemptsPerClass(options),
    interleaveSeed: options.interleaveSeed,
    questions: manifest.questions,
  });
  const pins = yield* recordedPins(options, manifest, schedule);
  if (options.dryRun) {
    const plan: CapacityPlan = {
      attemptsPerWindow: schedule.windows[0]?.length ?? 0,
      classes: capacityClasses.map((capacityClass) => ({
        attempts: schedule.attemptsPerClass[capacityClass],
        capacityClass,
        cohorts: [
          ...new Set(
            manifest.questions.flatMap(({ class: asked, cohort }) => (asked === capacityClass ? [cohort] : [])),
          ),
        ],
      })),
      dryRun: true,
      pins,
    };
    yield* writeReport(options, plan, `Search capacity dry run: schedule ${schedule.digest}`);
    return yield* Console.log(
      `dry run: ${String(plan.attemptsPerWindow)} attempts per window, schedule ${schedule.digest}`,
    );
  }
  const pass = yield* Effect.scoped(measure(options, manifest, schedule, pins));
  if (!pass) {
    return yield* new CapacityTargetError({ reason: 'at least one class missed its bound' });
  }
  return yield* Console.log('every class is inside its bound');
});

const integerFlag = (name: string, fallback: number) => Flag.Int(name).pipe(Flag.withDefault(fallback));

const cli = Command.make(
  'search-capacity',
  {
    accountsPath: Flag.String('accounts').pipe(
      Flag.withDescription(
        'The DEV account file (accounts.json or the DEV_EXTRA_ACCOUNTS_JSON bundle); read, never printed',
      ),
    ),
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Decode the manifest, build the schedule and record the pins; send nothing'),
    ),
    expectedSha: Flag.String('sha').pipe(Flag.withDescription('The commit DEV must be running')),
    interleaveSeed: integerFlag('interleave-seed', 1599),
    manifestPath: Flag.String('manifest').pipe(Flag.withDescription('The seeded fixture manifest with its oracles')),
    operatorAttempts: integerFlag('operator-attempts', 300),
    origin: Flag.String('origin').pipe(Flag.withDefault('https://ontos.web-revolution.cz')),
    reportPath: Flag.String('report').pipe(Flag.withDescription('Where the JSON report is written')),
    searchAttempts: integerFlag('search-attempts', 1000),
    summaryPath: Flag.String('summary').pipe(
      Flag.optional,
      Flag.withDescription('A Markdown file the verdict table is appended to, such as GITHUB_STEP_SUMMARY'),
    ),
    timeoutMs: integerFlag('timeout-ms', 10_000),
    windowGapSeconds: integerFlag('window-gap-seconds', 60),
  },
  (options) =>
    runSearchCapacity(options).pipe(Effect.tapError((failure) => Console.error(`Search capacity: ${failure.message}`))),
);

if (import.meta.main) {
  NodeRuntime.runMain(
    Command.run(cli, { version: '1.0.0' }).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
  );
}
