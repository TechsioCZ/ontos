#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Cause, Config, Console, DateTime, Duration, Effect, Exit, FileSystem, Layer, Option, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { runToken } from '../search-local/seed-data.mts';
import { runConfigurationProof } from './configuration.mts';
import { loadConfig } from './config.mts';
import { runGuestRecords } from './guest-records.mts';
import { runOutageProof } from './outage.mts';
import type { DevProofConfig } from './config.mts';
import { runFilterChecks } from './filters.mts';
import { httpStatusField } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { devOrigin, devEdge, observeRelease, withShellPin, withPinnedRelease } from './readiness.mts';
import type { ProofPhase, ProofReport, ProofRunId } from './report.mts';
import {
  ProofRecorder,
  proofRecorderLayer,
  ProofRunIdSchema,
  check,
  checkLine,
  countVerdicts,
  encodeReport,
  exitCodeOf,
  record,
} from './report.mts';
import type { StaffProofInput, StaffProofResult } from './staff.mts';
import { runStaffProof, signInAll } from './staff.mts';
import { runStorefrontProof, withGuestReader } from './storefront.mts';
import { runTimings } from './timing.mts';

/*
 * The DEV search proof (#1599): one rerunnable command that shows OntOS staff search and Commerce storefront search
 * working on the deployed DEV demo, as PASS/FAIL checks with the real HTTP status and the response fields that prove
 * them, a console table and a JSON report (--out). `--dry-run` reads and validates the inputs only and sends nothing.
 * Credentials are read inside the run from the operator's files and never printed. See README.md here.
 */

interface ProofOptions {
  readonly accounts: string;
  readonly devConfig: string;
  readonly dryRun: boolean;
  readonly existingQueries: readonly string[];
  readonly freshnessTimeoutSeconds: number;
  readonly out: string;
  readonly samples: number;
  readonly sealAgeSeconds: number;
  readonly storefrontApi: Option.Option<string>;
  readonly storefrontClient: string;
}

class SearchDevProofFailed extends Schema.TaggedError<SearchDevProofFailed>()('SearchDevProofFailed', {
  message: Schema.String,
}) {}

/** A path under the operator's home directory. */
const home = (relative: string) => Config.String('HOME').pipe(Effect.map((directory) => `${directory}/${relative}`));

/** The flag's path, or the default path under the home directory. */
const orHome = (flag: Option.Option<string>, relative: string) =>
  Option.match(flag, { onNone: () => home(relative), onSome: Effect.succeed });

const timingOwner = (result: StaffProofResult) =>
  result.timedRecord.pipe(
    Option.map((target) => ({
      browser: result.owner,
      revision: result.ownerRevision,
      target,
    })),
  );

const measuredProof = (
  options: ProofOptions,
  input: StaffProofInput,
  pin: { readonly buildMarker: string; readonly compositionRevision: string },
) =>
  Effect.gen(function* measure() {
    const { config, enter, runId, token } = input;
    enter('staff-search');
    const staff = yield* runStaffProof(input);
    enter('storefront');
    const storefront = yield* runStorefrontProof({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config: { ...config, pin },
      freshnessTimeout: Duration.seconds(options.freshnessTimeoutSeconds),
      product: staff.pipe(Option.flatMap(({ product }) => product)),
      renameCategory: staff.pipe(Option.flatMap(({ renameCategory }) => renameCategory)),
      runId,
      sealAge: Duration.seconds(options.sealAgeSeconds),
      token,
    });
    enter('timing');
    const owner = staff.pipe(Option.flatMap(timingOwner));
    if (Option.isNone(owner)) {
      yield* record(
        check('staff-search', 'staff search timings', 'BLOCKED', { expected: 'the seeded run Product to search for' }),
      );
    }
    if (Option.isNone(storefront)) {
      yield* record(
        check('storefront', 'storefront search timings', 'BLOCKED', {
          expected: 'the storefront serving the run Product',
        }),
      );
    }
    yield* runTimings({
      config,
      owner,
      pin,
      samples: options.samples,
      storefront,
    });
    // After the timings, so no Category, Content or configuration change runs under a timed read.
    enter('storefront');
    yield* runGuestRecords({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config: { ...config, pin },
      storefront,
    });
    enter('configuration');
    yield* runConfigurationProof({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config: { ...config, pin },
      runId,
      timeout: Duration.seconds(options.freshnessTimeoutSeconds),
      token,
    });
    // Filters, paging and disclosure change Catalog and Assortment, so they too run after the timings.
    enter('storefront');
    yield* runFilterChecks({
      actor: staff.pipe(Option.map(({ actor }) => actor)),
      config: { ...config, pin },
      runId,
      timeout: Duration.seconds(options.freshnessTimeoutSeconds),
      token,
    });
    // Last, so the rebuild it brings about runs under no timed read, configuration change or other check. The Guest
    // reader uses the release-pinned bearer of every other storefront read.
    enter('storefront');
    const outage = (read: Option.Option<GuestRead>) =>
      runOutageProof({
        product: storefront.pipe(Option.map(({ productId, query }) => ({ productId, query }))),
        read,
        renameCategory: staff.pipe(Option.flatMap(({ renameCategory }) => renameCategory)),
        timeout: Duration.seconds(options.freshnessTimeoutSeconds),
        token,
      });
    const outageDone = Option.isSome(storefront)
      ? yield* withGuestReader({ ...config, pin }, storefront.value.client, (read) => outage(Option.some(read)))
      : Option.none();
    if (Option.isNone(outageDone)) {
      yield* outage(Option.none());
    }
    enter('release');
  });

const runProof =
  (options: ProofOptions, config: DevProofConfig, runId: ProofRunId, token: string) => (buildMarker: string) => {
    let stage: ProofPhase | 'timing' | 'cleanup' = 'sign-in';
    const enter: StaffProofInput['enter'] = (next) => {
      stage = next;
    };
    return Effect.gen(function* proof() {
      const signedIn = yield* signInAll(config);
      enter('release');
      const input = { config, enter, existingQueries: options.existingQueries, runId, signedIn, token };
      const pin = yield* withShellPin(signedIn, (compositionRevision) =>
        measuredProof(options, input, { buildMarker, compositionRevision }),
      );
      enter('cleanup');
      return pin;
    }).pipe(
      // Close sessions and keys before recording a defect. Return to the pin so it still observes the edge again.
      Effect.scoped,
      Effect.catchCauseIf(
        (cause) => Cause.hasDies(cause) && !Cause.hasFails(cause) && !Cause.hasInterrupts(cause),
        () =>
          record(
            check('release', 'DEV proof inconclusive: unexpected failure', 'BLOCKED', {
              expected: 'the pinned proof and cleanup to complete',
              fields: { stage },
            }),
          ).pipe(Effect.as({ releaseStatus: 'inconclusive' } as const)),
      ),
    );
  };

const prove = (options: ProofOptions) =>
  Effect.gen(function* proveOnDev() {
    const startedAt = yield* DateTime.now;
    const runId = ProofRunIdSchema.make(yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()));
    const token = runToken(runId);
    yield* Console.log(
      `search DEV proof${options.dryRun ? ' (dry run: validates the inputs, sends nothing)' : ''} started`,
    );
    const config = yield* loadConfig({
      accounts: options.accounts,
      devConfig: options.devConfig,
      outPath: options.out,
      storefrontApi: options.storefrontApi,
      storefrontClient: options.storefrontClient,
    }).pipe(
      Effect.updateService(ProofRecorder, (recorder) => ({
        ...recorder,
        // Invalid input URLs may contain credentials. Never echo them into the table or report.
        add: (item) =>
          recorder.add('shell' in item.fields || 'storefrontApi' in item.fields ? { ...item, fields: {} } : item),
      })),
    );
    // Reserve the private destination before any remote request or persistent fixture creation.
    const fileSystem = yield* FileSystem.FileSystem;
    const output = yield* fileSystem
      .open(options.out, { flag: 'wx', mode: 0o600 })
      .pipe(Effect.mapError(() => new SearchDevProofFailed({ message: 'FAIL: --out must be a new writable file.' })));
    const approved =
      Option.isSome(config) && config.value.shellOrigin === devOrigin && config.value.storefrontApi === devEdge;
    let release: Pick<ProofReport, 'edgeSha' | 'edgeBuildMarker' | 'compositionRevision' | 'releaseStatus'> = {
      releaseStatus: options.dryRun ? 'not-run' : 'refused',
    };
    if (Option.isSome(config) && !approved) {
      yield* record(check('release', 'target', 'FAIL', { expected: 'the approved DEV shell and storefront edge' }));
    } else if (Option.isSome(config) && !options.dryRun) {
      release = yield* withPinnedRelease(observeRelease, runProof(options, config.value, runId, token));
    }
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    const timings = yield* recorder.timings;
    const mode = options.dryRun ? 'dry-run' : 'run';
    const verdicts = [...checks.map(({ verdict }) => verdict), ...timings.map(({ verdict }) => verdict)];
    const exitCode =
      Option.isNone(config) || (!options.dryRun && (release.releaseStatus !== 'stable' || timings.length === 0))
        ? 1
        : exitCodeOf(mode, verdicts);
    const counts = countVerdicts(verdicts);
    const base: ProofReport = {
      checks,
      counts,
      exitCode,
      finishedAt: yield* DateTime.now,
      kind: 'ontos.search-dev-proof.report',
      mode,
      needsOnDev: yield* recorder.needsOnDev,
      ...release,
      runId,
      runToken: token,
      schemaVersion: 2,
      startedAt,
      timings,
    };
    const report = yield* encodeReport(
      approved ? { ...base, origins: { shell: devOrigin, storefrontApi: devEdge } } : base,
    );
    yield* output
      .writeAll(new TextEncoder().encode(`${report}\n`))
      .pipe(
        Effect.mapError(() => new SearchDevProofFailed({ message: 'FAIL: could not write the DEV proof report.' })),
      );
    const summary = Object.entries(counts)
      .flatMap(([verdict, count]) => (count > 0 ? [`${verdict} ${String(count)}`] : []))
      .join(', ');
    const successLabel = options.dryRun ? 'INPUTS VALIDATED' : 'PASS';
    yield* Console.log(
      `${exitCode === 0 ? successLabel : 'FAIL'}    summary      release ${release.releaseStatus} | ${summary} | report written`,
    );
    if (exitCode !== 0) {
      return yield* new SearchDevProofFailed({ message: 'Some DEV search checks did not pass; see the JSON report.' });
    }
    return yield* Effect.void;
  });

const cli = Command.make(
  'search-dev-proof',
  {
    accounts: Flag.String('accounts').pipe(
      Flag.withDescription('DEV service accounts (default ~/.config/ontos-dev/accounts.json); read, never printed'),
      Flag.optional,
    ),
    devConfig: Flag.String('dev-config').pipe(
      Flag.withDescription('DEV ids and origins (default ~/.config/ontos-zerops/dev-config.json)'),
      Flag.optional,
    ),
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDescription('Read and validate the inputs only; send nothing to DEV'),
      Flag.withDefault(false),
    ),
    existingQueries: Flag.String('existing-query').pipe(
      Flag.withDescription('A word that finds a record already in the OntOS Demo tenant; repeat for each'),
      Flag.atLeast(0),
    ),
    freshnessTimeoutSeconds: Flag.Int('freshness-timeout-seconds').pipe(
      Flag.withDescription('How long the storefront may take to serve the run Product and its rename'),
      Flag.withDefault(120),
    ),
    out: Flag.String('out').pipe(Flag.withDescription('A new file for the private JSON report (mode 0600)')),
    samples: Flag.Int('samples').pipe(Flag.withDescription('Sequential requests per timed kind'), Flag.withDefault(20)),
    sealAgeSeconds: Flag.Int('seal-age-seconds').pipe(
      Flag.withDescription('Seconds the served lane is left alone before the rename (330: older than catch-up)'),
      Flag.withDefault(0),
    ),
    storefrontApi: Flag.String('storefront-api').pipe(
      Flag.withDescription(
        'Base URL of the Commerce Storefront API edge (default <shell>/commerce-storefront-api-api)',
      ),
      Flag.optional,
    ),
    storefrontClient: Flag.String('storefront-client').pipe(
      Flag.withDescription(
        'The DEV Storefront Client file (default ~/.config/ontos-dev/storefront-search-client.json); never printed',
      ),
      Flag.optional,
    ),
  },
  (flags) =>
    Effect.gen(function* command() {
      return yield* prove({
        accounts: yield* orHome(flags.accounts, '.config/ontos-dev/accounts.json'),
        devConfig: yield* orHome(flags.devConfig, '.config/ontos-zerops/dev-config.json'),
        dryRun: flags.dryRun,
        existingQueries: flags.existingQueries,
        freshnessTimeoutSeconds: Math.max(1, flags.freshnessTimeoutSeconds),
        out: flags.out,
        samples: Math.max(1, flags.samples),
        sealAgeSeconds: Math.max(0, flags.sealAgeSeconds),
        storefrontApi: flags.storefrontApi,
        storefrontClient: yield* orHome(flags.storefrontClient, '.config/ontos-dev/storefront-search-client.json'),
      });
    }),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  const services = Layer.mergeAll(
    NodeServices.layer,
    proofRecorderLayer((item, index) => {
      // Dynamic steps and evidence can identify accounts and run records; keep them in the private report only.
      const publicStep =
        item.phase === 'config' ||
        item.phase === 'release' ||
        (item.phase === 'cleanup' && item.step === 'owner api key revoke');
      const step = publicStep ? item.step : `check ${String(index)}`;
      return checkLine(check(item.phase, step, item.verdict, httpStatusField(item.httpStatus ?? null)));
    }),
    SecureRandom.layerWebCrypto,
    FetchHttpClient.layer,
    // A redirect is reported with its status, never followed: it could carry a session or a secret off the origin.
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'manual' }),
  );
  // SIGINT and SIGTERM interrupt the proof fiber, leaving its key and session finalizers time to finish.
  NodeRuntime.runMain(
    Effect.scoped(Command.run(cli, { version: '2.0.0' })).pipe(
      Effect.tapError((issue) =>
        Console.error(Schema.is(SearchDevProofFailed)(issue) ? issue.message : 'DEV search proof failed.'),
      ),
      Effect.provide(services),
    ),
    {
      disableErrorReporting: true,
      teardown: (exit, onExit) => {
        // Let stdout drain rather than calling process.exit with a partially written table.
        process.stdout.write('', () => onExit(Exit.isSuccess(exit) ? 0 : 1));
      },
    },
  );
}
