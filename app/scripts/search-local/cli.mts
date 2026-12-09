#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import { Clock, Config, Console, Duration, Effect, Exit, Layer, ManagedRuntime, Option, Path, Schema } from 'effect';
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
import { passed, stepFailed, summarize } from './outcomes.mts';
import { RecorderLive, allOutcomes, record, runStep } from './recorder.mts';
import { runToken, WORST_CASE_MEMBERS } from './seed-data.mts';
import { seedRun } from './seed.mts';
import { signIn } from './session.mts';
import { provisionStaffAccess, readStaffAccounts } from './staff-access.mts';
import { runStaffChecks } from './staff-checks.mts';
import { runStorefrontChecks } from './storefront-checks.mts';

/*
 * The local end-to-end search harness (#1599): one command that brings up main's local development setup, seeds a
 * run through the owners' governed Actions, and checks OntOS staff search and Commerce storefront search with
 * timings. Every step prints one JSON outcome line on stdout; the process exits 0 only when every executed check
 * passed and every timing met its budget. See README.md in this directory.
 */

interface HarnessOptions {
  readonly freshnessTimeoutSeconds: number;
  readonly locale: string;
  readonly readinessTimeoutSeconds: number;
  readonly reuseRunning: boolean;
  readonly samples: number;
  readonly staffAccounts: Option.Option<string>;
  readonly storefrontClientId: Option.Option<string>;
  readonly storefrontFullPath: Option.Option<string>;
  readonly storefrontListPath: Option.Option<string>;
  readonly storefrontOrigin: Option.Option<string>;
  readonly storefrontSuggestionsPath: Option.Option<string>;
  readonly worstCaseMembers: number;
}

const newRunId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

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
      const seeded = yield* seedRun({
        legalEntityId: LOCAL_DEVELOPMENT_CONTEXT.legalEntityId,
        runId,
        session: owner.value,
        token,
        worstCaseMembers: options.worstCaseMembers,
      });
      const seededAt = yield* Clock.currentTimeMillis;

      const accounts = yield* Option.match(options.staffAccounts, {
        onNone: () => Effect.succeed(Option.none()),
        onSome: (file) =>
          runStep(readStaffAccounts(file), (read) =>
            passed('access', 'staff accounts', `${String(read.accounts.length)} accounts`),
          ),
      });
      const access = yield* provisionStaffAccess({
        accounts,
        legalEntityId: LOCAL_DEVELOPMENT_CONTEXT.legalEntityId,
        owner: owner.value,
        runId,
        shellOrigin,
      });
      yield* runStaffChecks({
        access,
        owner: owner.value,
        records: seeded.records,
        runId,
        samples: options.samples,
        token,
      });

      const clientSecret = yield* Config.Redacted('SEARCH_LOCAL_STOREFRONT_CLIENT_SECRET').pipe(
        Config.option,
        Effect.orElseSucceed(() => Option.none()),
      );
      const routes = Option.all({
        full: options.storefrontFullPath,
        list: options.storefrontListPath,
        suggestions: options.storefrontSuggestionsPath,
      });
      yield* runStorefrontChecks({
        clientId: options.storefrontClientId,
        clientSecret,
        edgeOrigin: Option.getOrElse(options.storefrontOrigin, () => shellOrigin),
        freshnessTimeout: Duration.seconds(options.freshnessTimeoutSeconds),
        locale: options.locale,
        routes,
        samples: options.samples,
        seededAt,
        shellOrigin,
        token,
        worstCaseMembers: options.worstCaseMembers,
        worstCaseProductId: seeded.worstCaseProductId,
      });
      return yield* allOutcomes;
    }),
  );

class SearchLocalFailed extends Schema.TaggedError<SearchLocalFailed>()('SearchLocalFailed', {
  message: Schema.String,
}) {}

const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const report = (options: HarnessOptions) =>
  runSearchLocal(options).pipe(
    Effect.flatMap((outcomes) => {
      const summary = summarize(outcomes);
      return encodeRecord({
        byTag: summary.byTag,
        exitCode: summary.exitCode,
        kind: 'summary',
        missingCapabilities: missingCapabilities().map(([key, { owner }]) => ({ key, owner })),
      }).pipe(
        Effect.flatMap(Console.log),
        Effect.ignore,
        Effect.flatMap(() =>
          summary.exitCode === 0
            ? Effect.void
            : Effect.fail(
                new SearchLocalFailed({ message: 'Some search checks did not pass; see the outcomes above.' }),
              ),
        ),
      );
    }),
  );

const optionalString = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

const cli = Command.make(
  'search-local',
  {
    freshnessTimeoutSeconds: Flag.Int('freshness-timeout-seconds').pipe(Flag.withDefault(120)),
    locale: Flag.String('locale').pipe(Flag.withDefault('cs-CZ')),
    readinessTimeoutSeconds: Flag.Int('readiness-timeout-seconds').pipe(Flag.withDefault(300)),
    reuseRunning: Flag.Boolean('reuse-running').pipe(
      Flag.withDescription('Use the containers and owner processes already running instead of starting them'),
      Flag.withDefault(false),
    ),
    samples: Flag.Int('samples').pipe(
      Flag.withDescription('Sequential requests per timed class'),
      Flag.withDefault(20),
    ),
    staffAccounts: optionalString('staff-accounts', 'JSON file of staff accounts by role (see README.md)'),
    storefrontClientId: optionalString('storefront-client-id', 'client_id of a registered Storefront Client'),
    storefrontFullPath: optionalString('storefront-full-path', 'Edge path of search.full'),
    storefrontListPath: optionalString('storefront-list-path', 'Edge path of search.list'),
    storefrontOrigin: optionalString('storefront-origin', 'Origin of the Storefront API edge (default: the Shell)'),
    storefrontSuggestionsPath: optionalString('storefront-suggestions-path', 'Edge path of search.suggestions'),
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
