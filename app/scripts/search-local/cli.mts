#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import {
  Clock,
  Config,
  Console,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Option,
  Path,
  Schema,
} from 'effect';
import { Command, Flag } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { LOCAL_DEVELOPMENT_CONTEXT, loadRootConfiguration } from '../initialize-local-development.mts';
import { missingCapabilities } from './capabilities.mts';
import {
  awaitReadiness,
  prepareLocalEnvironment,
  readinessPaths,
  SEARCH_LOCAL_OWNERS,
  startOwners,
} from './environment.mts';
import { HarnessOutcomeSchema, passed, stepFailed, summarize } from './outcomes.mts';
import { RecorderLive, allOutcomes, record, runStep } from './recorder.mts';
import { runToken, WORST_CASE_MEMBERS } from './seed-data.mts';
import { reportMissing, seedRun } from './seed.mts';
import { signIn } from './session.mts';
import { secondCompanyChecks, signInStaff } from './staff-access.mts';
import { runArchiveChecks, runStaffChecks } from './staff-checks.mts';
import { runStorefrontChecks } from './storefront-checks.mts';
import { setUpStorefront } from './storefront-setup.mts';

/*
 * The local end-to-end search harness (#1599): one command that brings up main's local development setup, seeds a
 * run through the owners' governed Actions, and checks OntOS staff search and Commerce storefront search with
 * timings. Every step prints one line of a PASS/FAIL table on stdout and the run ends with a JSON report file; the
 * process exits 0 only when every executed check passed and every timing met its budget. See README.md here.
 */

interface HarnessOptions {
  readonly freshnessTimeoutSeconds: number;
  readonly locale: string;
  readonly readinessTimeoutSeconds: number;
  readonly reportPath: Option.Option<string>;
  readonly reuseRunning: boolean;
  readonly samples: number;
  readonly storefrontClientId: Option.Option<string>;
  readonly storefrontClientPrincipalId: Option.Option<string>;
  readonly worstCaseMembers: number;
}

const newRunId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

/** A secret the run reads from its environment, absent when unset. */
const secret = (name: string) =>
  Config.Redacted(name).pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none()),
  );

export const runSearchLocal = (options: HarnessOptions) =>
  Effect.scoped(
    Effect.gen(function* searchLocal() {
      const path = yield* Path.Path;
      const root = yield* path.fromFileUrl(new URL('../..', import.meta.url));
      if (!options.reuseRunning) {
        yield* runStep(prepareLocalEnvironment(root), (steps) =>
          passed('environment', 'prepare local development', steps.join(' && ')),
        );
      }
      const configuration = yield* runStep(
        loadRootConfiguration().pipe(
          Effect.mapError((error) =>
            stepFailed('environment', 'local configuration', 'app/.env of local development', error.reason),
          ),
        ),
        (loaded) => passed('environment', 'local configuration', loaded.authBaseUrl),
      );
      if (Option.isNone(configuration)) {
        return yield* allOutcomes;
      }
      const shellOrigin = configuration.value.authBaseUrl;
      if (!options.reuseRunning) {
        yield* runStep(startOwners(root, SEARCH_LOCAL_OWNERS), (count) =>
          passed('environment', 'start owners', `${String(count)} processes`),
        );
      }
      const paths = yield* runStep(readinessPaths(root), (found) =>
        passed('environment', 'readiness paths', `${String(found.size)} owners`),
      );
      yield* runStep(
        awaitReadiness(
          shellOrigin,
          Option.getOrElse(paths, () => new Map<string, string>()),
          SEARCH_LOCAL_OWNERS,
          Duration.seconds(options.readinessTimeoutSeconds),
        ),
        (count) => passed('environment', 'owners ready', `${String(count)} answered`),
      );

      const owner = yield* runStep(
        signIn('environment', shellOrigin, {
          email: configuration.value.email,
          legalEntityId: LOCAL_DEVELOPMENT_CONTEXT.legalEntityId,
          password: configuration.value.password,
        }),
        (session) => passed('environment', 'owner session', session.principalId),
      );
      if (Option.isNone(owner)) {
        return yield* allOutcomes;
      }
      const runId = yield* newRunId;
      const token = runToken(runId);
      yield* record(passed('seed', 'run', `${runId} token ${token}`));
      yield* reportMissing('fresh tenant', 'freshTenant');
      yield* reportMissing('activate contributing modules', 'moduleActivation');
      const seeded = yield* seedRun({
        legalEntityId: LOCAL_DEVELOPMENT_CONTEXT.legalEntityId,
        runId,
        session: owner.value,
        token,
        worstCaseMembers: options.worstCaseMembers,
      });
      const seededAt = yield* Clock.currentTimeMillis;

      const staff = { password: configuration.value.password, shellOrigin };
      const members = yield* signInStaff(staff);
      yield* secondCompanyChecks(staff);
      const current = yield* runStaffChecks({
        members,
        owner: owner.value,
        records: seeded.records,
        runId,
        samples: options.samples,
        token,
      });

      const setup = yield* setUpStorefront({
        clientPrincipalId: options.storefrontClientPrincipalId,
        configurationAttempts: options.freshnessTimeoutSeconds,
        languageTag: options.locale,
        legalEntityId: LOCAL_DEVELOPMENT_CONTEXT.legalEntityId,
        market: seeded.market,
        products: seeded.storefrontProducts,
        projectionApiKey: yield* secret('SEARCH_LOCAL_PROJECTION_API_KEY'),
        runId,
        session: owner.value,
        worstCase: seeded.worstCase,
      });
      yield* runStorefrontChecks({
        clientId: options.storefrontClientId,
        clientSecret: yield* secret('SEARCH_LOCAL_STOREFRONT_CLIENT_SECRET'),
        compositionRevision: owner.value.compositionRevision,
        freshnessTimeout: Duration.seconds(options.freshnessTimeoutSeconds),
        moduleApiKey: yield* secret('SEARCH_LOCAL_STOREFRONT_MODULE_API_KEY'),
        renameProbe: seeded.renameProbe,
        samples: options.samples,
        seededAt,
        setup,
        shellOrigin,
        token,
        worstCaseProductId: seeded.worstCaseProductId,
      });
      yield* runArchiveChecks({ owner: owner.value, records: current });
      return yield* allOutcomes;
    }),
  );

class SearchLocalFailed extends Schema.TaggedError<SearchLocalFailed>()('SearchLocalFailed', {
  message: Schema.String,
}) {}

const SearchLocalReportSchema = Schema.Struct({
  byTag: Schema.Record(Schema.String, Schema.Int),
  exitCode: Schema.Literals([0, 1]),
  missingCapabilities: Schema.Array(Schema.Struct({ key: Schema.String, owner: Schema.String })),
  outcomes: Schema.Array(HarnessOutcomeSchema),
});
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(SearchLocalReportSchema));

/** The default report file: outside the repository, overwritten by every run. */
const defaultReportPath = Effect.gen(function* reportPath() {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  return path.join(yield* fileSystem.makeTempDirectory({ prefix: 'ontos-search-local-' }), 'report.json');
});

const report = (options: HarnessOptions) =>
  runSearchLocal(options).pipe(
    Effect.flatMap((outcomes) =>
      Effect.gen(function* writeReport() {
        const summary = summarize(outcomes);
        const fileSystem = yield* FileSystem.FileSystem;
        const reportPath = yield* Option.match(options.reportPath, {
          onNone: () => defaultReportPath,
          onSome: Effect.succeed,
        });
        const written = yield* encodeReport({
          byTag: summary.byTag,
          exitCode: summary.exitCode,
          missingCapabilities: missingCapabilities().map(([key, { owner }]) => ({ key, owner })),
          outcomes,
        }).pipe(
          Effect.flatMap((json) => fileSystem.writeFileString(reportPath, json)),
          Effect.as(reportPath),
          Effect.orElseSucceed(() => `not written (${reportPath})`),
        );
        const counts = Object.entries(summary.byTag)
          .flatMap(([tag, count]) => (count > 0 ? [`${tag} ${String(count)}`] : []))
          .join(', ');
        yield* Console.log(`${summary.exitCode === 0 ? 'PASS' : 'FAIL'}    summary      ${counts} | report ${written}`);
        if (summary.exitCode !== 0) {
          return yield* new SearchLocalFailed({ message: 'Some search checks did not pass; see the table above.' });
        }
        return yield* Effect.void;
      }),
    ),
  );

const optionalString = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

const cli = Command.make(
  'search-local',
  {
    freshnessTimeoutSeconds: Flag.Int('freshness-timeout-seconds').pipe(Flag.withDefault(120)),
    locale: Flag.String('locale').pipe(Flag.withDefault('cs-CZ')),
    readinessTimeoutSeconds: Flag.Int('readiness-timeout-seconds').pipe(Flag.withDefault(300)),
    reportPath: optionalString('report', 'Where the JSON report is written (default: a new temporary directory)'),
    reuseRunning: Flag.Boolean('reuse-running').pipe(
      Flag.withDescription('Use the containers and owner processes already running instead of starting them'),
      Flag.withDefault(false),
    ),
    samples: Flag.Int('samples').pipe(
      Flag.withDescription('Sequential requests per timed class'),
      Flag.withDefault(20),
    ),
    storefrontClientId: optionalString('storefront-client-id', 'client_id of a registered Storefront Client'),
    storefrontClientPrincipalId: optionalString(
      'storefront-client-principal-id',
      "Principal of that Storefront Client, bound to the run's storefront application",
    ),
    worstCaseMembers: Flag.Int('worst-case-members').pipe(
      Flag.withDescription(`Variants of the worst-case Product, at most ${String(WORST_CASE_MEMBERS)}`),
      Flag.withDefault(WORST_CASE_MEMBERS),
    ),
  },
  (flags) =>
    report({
      ...flags,
      samples: Math.max(1, flags.samples),
      worstCaseMembers: Math.min(WORST_CASE_MEMBERS, Math.max(1, flags.worstCaseMembers)),
    }),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  const services = Layer.mergeAll(
    NodeServices.layer,
    RecorderLive,
    SecureRandom.layerWebCrypto,
    FetchHttpClient.layer,
    // A redirect could carry a session or a client secret off the loopback origins the configuration accepted.
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
  );
  // Set the exit code instead of exiting, so Node exits only after the outcome stream on stdout has drained.
  const exit = await ManagedRuntime.make(services).runPromiseExit(
    Effect.scoped(Command.run(cli, { version: '1.0.0' })).pipe(
      Effect.tapError((issue) => Console.error(String(issue))),
    ),
  );
  process.exitCode = Exit.isSuccess(exit) ? 0 : 1;
}
