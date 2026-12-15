#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import {
  Cause,
  Clock,
  Config,
  Console,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Ref,
  Schedule,
  Schema,
} from 'effect';
import type { Redacted } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { DATABASE_POOLS } from '../../../packages/core-runtime/src/db/pool-configuration.ts';
import { judgeCapacity } from './acceptance.mts';
import { readPasswords } from './accounts.mts';
import { cpuMarkdown, layoutOf, segmentCpu, takeSnapshot } from './cpu.mts';
import type { SegmentCpu } from './cpu.mts';
import { CAPACITY_CLIENT_LIMITS, capacityClientLimitsConfiguration } from './fixture.mts';
import { capacityClasses, decodeCapacityFixtureManifest } from './manifest.mts';
import type { CapacityClass, CapacityFixtureManifest } from './manifest.mts';
import { failuresOf, verdictMarkdown } from './measure.mts';
import { observeProbeStep, probeRecord, probeRoutes } from './probe.mts';
import type { ProbeObservation, ProbeProgress } from './probe.mts';
import type { MeasuredAttempt } from './measure.mts';
import { CAPACITY_FAILURE_STOP, CAPACITY_IN_FLIGHT, CAPACITY_WINDOWS, buildCapacitySchedule } from './schedule.mts';
import type { CapacitySchedule } from './schedule.mts';
import {
  CapacityTargetError,
  issueStorefrontToken,
  capacityDispatcher,
  measureNetworkFloor,
  readDeployedMarker,
  routeOf,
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
 * - Verify the timed peak for every mixed and sustained segment. A safety stop drains only work already in flight.
 * - p50/p95/p99/max per phase, class, route, window and cohort, PASS only when the class failed no attempt and every
 *   p99 is inside the owner's bound: 800 ms full search and listing, 300 ms suggestions, under 1 s for operators.
 * - App CPU per request of every process per segment, when the operator gives a snapshot command (`--cpu-snapshot`).
 *
 * Secrets: staff passwords are read from the accounts file inside the run and used only as sign-in bodies; the
 * storefront client's managed key comes from `ONTOS_CAPACITY_STOREFRONT_API_KEY`. Neither is ever printed, and no
 * question text enters the report: attempts are reported by question identifier.
 */

const STOREFRONT_READINESS = '/commerce-storefront-api-api/commerce-storefront-api/readiness';
/** The storefront access token lives 300 s; it is renewed well inside that, beside the schedule. */
const TOKEN_RENEWAL = Duration.seconds(120);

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
  readonly cpuSnapshot: Option.Option<string>;
  readonly dryRun: boolean;
  readonly expectedSha: string;
  readonly interleaveSeed: number;
  readonly load: boolean;
  readonly manifestPath: string;
  readonly operatorAttempts: number;
  readonly origin: string;
  readonly probeInFlight: Option.Option<number>;
  readonly reportPath: string;
  readonly searchAttempts: number;
  readonly summaryPath: Option.Option<string>;
  readonly sustainedAttempts: number;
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
      ...CAPACITY_CLIENT_LIMITS,
      configuration: yield* capacityClientLimitsConfiguration(manifest.storefront),
      reason:
        'The dedicated capacity Storefront Client keeps up to 50 requests in flight: its ONTOS_STOREFRONT_CLIENT_LIMITS entry on the edge must admit that, or its 429 refusals count as failures. Every other client keeps the deployment defaults.',
    },
    expectedSha: options.expectedSha,
    fixture: {
      fixtureId: manifest.fixtureId,
      population: manifest.population,
      questions: manifest.questions.length,
      seed: manifest.seed,
      unmeasured: manifest.unmeasured,
    },
    inFlight: CAPACITY_IN_FLIGHT,
    pools: pinnedPools(),
    retries: 0,
    safetyStopFailures: CAPACITY_FAILURE_STOP,
    schedule: {
      digest: schedule.digest,
      interleaveSeed: schedule.interleaveSeed,
      sustainedAttemptsPerClass: schedule.sustainedAttemptsPerClass,
      windows: CAPACITY_WINDOWS,
    },
    schema: yield* Effect.all([
      schemaHead('packages/core-runtime'),
      schemaHead('verticals/commerce-search'),
      schemaHead('verticals/catalog'),
      schemaHead('verticals/assortment'),
    ]),
    timeoutMs: options.timeoutMs,
  };
});

/**
 * DEV must run exactly the SHA the job was dispatched for; anything else measures other code. Every unit of the app
 * container is one release, and the storefront edge is the unit that publishes its marker without a session.
 */
const requireDeployedSha = Effect.fn('SearchCapacity.requireDeployedSha')(function* requireDeployedSha(
  target: CapacityTarget,
  expectedSha: string,
) {
  const marker = yield* readDeployedMarker(target, STOREFRONT_READINESS);
  if (marker.sourceRevision !== expectedSha) {
    return yield* new CapacityTargetError({
      reason: `${marker.path} reports source revision ${marker.sourceRevision}, not ${expectedSha}`,
    });
  }
  return marker;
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

/**
 * Runs the windows, each segment after the previous one drained, with the app's CPU snapshotted around each segment.
 * A redeploy during the run would mix two releases into one report, so the deployed SHA is checked after every window.
 */
export const runWindows = (
  target: CapacityTarget,
  clients: CapacityClients,
  schedule: CapacitySchedule,
  options: Pick<RunOptions, 'cpuSnapshot' | 'expectedSha' | 'windowGapSeconds'>,
) =>
  Effect.gen(function* windows() {
    const dispatch = capacityDispatcher(target, clients);
    const records: MeasuredAttempt[] = [];
    const cpu: SegmentCpu[] = [];
    for (const [window, segments] of schedule.windows.entries()) {
      if (window > 0) {
        yield* Effect.sleep(Duration.seconds(options.windowGapSeconds));
      }
      for (const segment of segments) {
        yield* Console.log(
          `window ${String(window + 1)} ${segment.label}: ${String(segment.attempts.length)} planned, target ${String(CAPACITY_IN_FLIGHT)} in flight`,
        );
        const before = yield* takeSnapshot(options.cpuSnapshot);
        const { records: answered, stop } = yield* dispatch(segment);
        records.push(...answered);
        if (stop !== null) {
          // Do not contact the target again or publish CPU for an incomplete segment.
          return { cpu, records, stop };
        }
        const after = yield* takeSnapshot(options.cpuSnapshot);
        if (Option.isSome(before) && Option.isSome(after)) {
          cpu.push(
            segmentCpu(
              { label: segment.label, phase: segment.phase, requests: answered.length, window },
              before.value,
              after.value,
            ),
          );
        }
      }
      yield* requireDeployedSha(target, options.expectedSha);
    }
    return { cpu, records, stop: null };
  });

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
  readonly sustainedAttemptsPerClass: number;
}

interface CapacityReport {
  readonly cpu: readonly SegmentCpu[];
  readonly deployed: Effect.Success<ReturnType<typeof requireDeployedSha>>;
  readonly endedAtEpochMs: number;
  readonly failedTokenRenewals: number;
  readonly kind: 'ontos.search-capacity.report';
  readonly layout: ReturnType<typeof layoutOf> | null;
  readonly missing: readonly string[];
  readonly networkFloor: Effect.Success<ReturnType<typeof measureNetworkFloor>>;
  readonly outcome: ReturnType<typeof judgeCapacity>['outcome'];
  readonly pass: boolean;
  readonly pins: CapacityPins;
  readonly records: readonly MeasuredAttempt[];
  readonly schemaVersion: 2;
  readonly startedAtEpochMs: number;
  readonly stop: ReturnType<typeof judgeCapacity>['stop'];
  readonly target: string;
  readonly verdicts: ReturnType<typeof judgeCapacity>['verdicts'];
  readonly windows: ReturnType<typeof judgeCapacity>['windows'];
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const writeReport = Effect.fn('SearchCapacity.writeReport')(function* writeReport(
  options: RunOptions,
  report: CapacityPlan | CapacityReport | ProbeReport,
  markdown: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(options.reportPath, `${yield* encodeJson(report)}\n`);
  if (Option.isSome(options.summaryPath)) {
    yield* fs.writeFileString(options.summaryPath.value, `${markdown}\n`, { flag: 'a' });
  }
});

interface ProbeReport {
  readonly dryRun: boolean;
  readonly expectedSha: string;
  readonly inFlight: number;
  readonly observations: readonly ProbeObservation[];
  readonly pass: false;
  readonly probe: true;
  readonly records: readonly ReturnType<typeof probeRecord>[];
  readonly routes: readonly string[];
  readonly status: 'complete' | 'dry-run' | 'stopped';
  readonly timeoutMs: number;
}

export const runProbe = Effect.fn('SearchCapacity.probe')(function* runProbe(
  options: RunOptions,
  manifest: CapacityFixtureManifest,
  inFlight: number,
) {
  const questions = [...new Map(manifest.questions.map((question) => [routeOf(question), question] as const)).values()];
  const routes = questions.map(routeOf);
  const { dryRun, expectedSha, timeoutMs } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !URL.canParse(options.origin)) {
    yield* new CapacityTargetError({ reason: 'invalid probe timeout or origin' });
  }
  const target: CapacityTarget = { origin: new URL(options.origin), timeout: Duration.millis(timeoutMs) };
  const progress: ProbeProgress = { observations: [], records: [] };
  const observe = <A, E, R>(stage: ProbeObservation['stage'], step: Effect.Effect<A, E, R>) =>
    observeProbeStep(stage, target.timeout, progress, step);
  const ready = observe('readiness', requireDeployedSha(target, expectedSha));
  const passwords = yield* Effect.cached(observe('staff-accounts', readPasswords(options.accountsPath)));
  const staff = new Map<string, StaffSession>();
  let token = Option.none<CapacityClients['storefrontToken']>();
  const clients: CapacityClients = {
    http: yield* HttpClient.HttpClient,
    staff,
    // Staff sends never ask for this field. Do not manufacture a credential for a staff-only batch.
    get storefrontToken() {
      return Option.getOrThrow(token);
    },
  };
  // Prepare only the selected questions in this batch, serially, before sending any of it.
  const prepare = (batch: CapacityFixtureManifest['questions']) =>
    Effect.gen(function* prepareBatch() {
      for (const question of batch) {
        if ('account' in question) {
          if (!staff.has(question.account)) {
            const account = manifest.staff.accounts.find(({ key }) => key === question.account);
            const entries = yield* passwords;
            const password = account === undefined ? undefined : entries.get(account.email);
            const session = yield* observe(
              'staff-sign-in',
              account === undefined || password === undefined
                ? Effect.fail(new CapacityTargetError({ reason: 'missing probe identity' }))
                : signInStaff(target, account, password),
            );
            staff.set(question.account, session);
          }
        } else if (Option.isNone(token)) {
          const issued = yield* observe(
            'storefront-auth',
            storefrontCredentials(manifest).pipe(
              Effect.flatMap((credentials) => issueStorefrontToken(target, credentials)),
            ),
          );
          token = Option.some(yield* Ref.make(issued));
        }
      }
    });
  const ask = (question: (typeof questions)[number]) =>
    runAttempt(target, clients, {
      cohort: question.cohort,
      phase: 'mixed',
      question,
      sequence: questions.indexOf(question),
      window: 0,
    });
  const result = yield* Effect.exit(
    probeRoutes(dryRun ? [] : questions, inFlight, ask, dryRun ? Effect.void : ready, {
      prepare,
      records: progress.records,
    }),
  );
  if (Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)) {
    yield* Effect.interrupt;
  }
  const { observations, records } = progress;
  const failed = records.find(({ outcome }) => outcome.kind !== 'answered');
  const stopped = Exit.isFailure(result) || failed !== undefined;
  const step = observations.find(({ outcome }) => outcome !== 'ok');
  let summary = stopped ? 'probe stopped before completion' : 'complete';
  if (failed !== undefined) {
    summary = `stopped at ${failed.route}: ${failed.outcome.kind}`;
  } else if (step !== undefined) {
    summary = `stopped at ${step.stage}: ${step.outcome}`;
  }
  const completed = dryRun ? 'dry-run' : 'complete';
  yield* writeReport(
    options,
    {
      dryRun,
      expectedSha,
      inFlight,
      observations,
      pass: false,
      probe: true,
      records: records.map(probeRecord),
      routes,
      status: stopped ? 'stopped' : completed,
      timeoutMs,
    },
    `Search route probe${dryRun ? ' dry run' : ''}: ${summary}; no capacity verdict.`,
  );
  if (stopped) {
    yield* new CapacityTargetError({ reason: summary });
  }
});

/** Measures the three windows and writes the report; keeps incomplete evidence distinct from a measured failure. */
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
  const networkFloor = yield* measureNetworkFloor(target, STOREFRONT_READINESS);
  const clients: CapacityClients = { http: yield* HttpClient.HttpClient, staff, storefrontToken };
  const layout = Option.match(yield* takeSnapshot(options.cpuSnapshot), {
    onNone: () => null,
    onSome: layoutOf,
  });
  const startedAtEpochMs = yield* Clock.currentTimeMillis;
  const { cpu, records, stop } = yield* Effect.scoped(
    Effect.forkScoped(renewTokens(target, credentials, storefrontToken, failedRenewals)).pipe(
      Effect.andThen(runWindows(target, clients, schedule, options)),
    ),
  );
  const { missing, outcome, verdicts, windows } = judgeCapacity(manifest, schedule, records, stop);
  const failed = verdicts.reduce((total, verdict) => total + failuresOf(verdict.overall), 0);
  const markdown = [
    `## Search capacity on ${target.origin.origin}: ${outcome}`,
    '',
    `DEV SHA ${deployed.sourceRevision} (build ${deployed.buildMarker.slice(0, 12)}), fixture ${manifest.fixtureId}, schedule ${schedule.digest.slice(0, 12)}, target ${String(CAPACITY_IN_FLIGHT)} in flight, ${String(CAPACITY_WINDOWS)} planned windows, no retries, no answer caching. Failed attempts: ${String(failed)}.`,
    ...windows.map(({ complete, completed, omitted, segments, window }) => {
      const peaks = segments.map(({ label, peakInFlight }) => `${label} ${String(peakInFlight ?? 'unknown')}`);
      return `Window ${String(window + 1)} ${complete ? 'complete' : 'INCOMPLETE'}: ${String(completed)} measured, ${String(omitted)} omitted. Timed peaks: ${peaks.join(', ')}.`;
    }),
    layout === null
      ? 'Layout: not sampled.'
      : `Layout: ${String(layout.cores)} cores (cpu.max ${layout.cpuMax}); processes ${Object.entries(layout.processes)
          .map(([role, count]) => `${role}×${String(count)}`)
          .join(', ')}.`,
    `Network floor runner→origin: median ${String(networkFloor.medianMs === null ? '–' : Math.round(networkFloor.medianMs))} ms.`,
    '',
    verdictMarkdown(verdicts),
    '',
    cpuMarkdown(cpu),
    ...missing.map((gate) => `\nUnmeasured: ${gate}`),
  ].join('\n');
  yield* writeReport(
    options,
    {
      cpu,
      deployed,
      endedAtEpochMs: yield* Clock.currentTimeMillis,
      failedTokenRenewals: yield* Ref.get(failedRenewals),
      kind: 'ontos.search-capacity.report',
      layout,
      missing,
      networkFloor,
      outcome,
      pass: outcome === 'PASS',
      pins,
      records,
      schemaVersion: 2,
      startedAtEpochMs,
      stop,
      target: target.origin.origin,
      verdicts,
      windows,
    },
    markdown,
  );
  yield* Console.log(markdown);
  return outcome;
});

const runSearchCapacity = Effect.fn('SearchCapacity.run')(function* runSearchCapacity(options: RunOptions) {
  const fs = yield* FileSystem.FileSystem;
  if (options.load === (options.dryRun || Option.isSome(options.probeInFlight))) {
    return yield* new CapacityTargetError({
      reason: 'use --dry-run or --probe-in-flight for diagnostics, or --load alone for an approved run',
    });
  }
  const manifestText = yield* fs
    .readFileString(options.manifestPath)
    .pipe(Effect.mapError(() => new CapacityTargetError({ reason: 'the fixture manifest cannot be read' })));
  const manifest = yield* decodeCapacityFixtureManifest(manifestText).pipe(
    Effect.mapError(
      (issue) => new CapacityTargetError({ reason: `the fixture manifest is invalid: ${issue.message}` }),
    ),
  );
  if (Option.isSome(options.probeInFlight)) {
    return yield* runProbe(options, manifest, options.probeInFlight.value);
  }
  const schedule = buildCapacitySchedule({
    attemptsPerClass: attemptsPerClass(options),
    interleaveSeed: options.interleaveSeed,
    questions: manifest.questions,
    sustainedAttemptsPerClass: options.sustainedAttempts,
  });
  const pins = yield* recordedPins(options, manifest, schedule);
  if (options.dryRun) {
    const plan: CapacityPlan = {
      attemptsPerWindow: (schedule.windows[0] ?? []).reduce((total, { attempts }) => total + attempts.length, 0),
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
      sustainedAttemptsPerClass: schedule.sustainedAttemptsPerClass,
    };
    yield* writeReport(options, plan, `Search capacity dry run: schedule ${schedule.digest}`);
    return yield* Console.log(
      `dry run: ${String(plan.attemptsPerWindow)} attempts per window, schedule ${schedule.digest}`,
    );
  }
  const outcome = yield* measure(options, manifest, schedule, pins);
  if (outcome === 'BLOCKED') {
    return yield* new CapacityTargetError({ reason: 'capacity evidence is incomplete; see the report' });
  }
  if (outcome === 'FAIL') {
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
    cpuSnapshot: Flag.String('cpu-snapshot').pipe(
      Flag.optional,
      Flag.withDescription(
        "A shell command printing one proc-cpu.sh snapshot of the app container (CI: ssh app 'sh -l -s' < proc-cpu.sh)",
      ),
    ),
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Decode the manifest, build the schedule and record the pins; send nothing'),
    ),
    expectedSha: Flag.String('sha').pipe(Flag.withDescription('The commit DEV must be running')),
    interleaveSeed: integerFlag('interleave-seed', 1599),
    load: Flag.Boolean('load').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Explicitly run the approved 50-in-flight workload'),
    ),
    manifestPath: Flag.String('manifest').pipe(Flag.withDescription('The seeded fixture manifest with its oracles')),
    operatorAttempts: integerFlag('operator-attempts', 300),
    origin: Flag.String('origin').pipe(Flag.withDefault('https://ontos.web-revolution.cz')),
    probeInFlight: Flag.Int('probe-in-flight').pipe(
      Flag.optional,
      Flag.withDescription('Probe one question per route in batches of 1–5, stopping on failure; no capacity verdict'),
    ),
    reportPath: Flag.String('report').pipe(Flag.withDescription('Where the JSON report is written')),
    searchAttempts: integerFlag('search-attempts', 1000),
    summaryPath: Flag.String('summary').pipe(
      Flag.optional,
      Flag.withDescription('A Markdown file the verdict table is appended to, such as GITHUB_STEP_SUMMARY'),
    ),
    sustainedAttempts: integerFlag('sustained-attempts', 500).pipe(
      Flag.withDescription('Attempts of each class alone at 50 in flight, per window, after the mixed phase'),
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
