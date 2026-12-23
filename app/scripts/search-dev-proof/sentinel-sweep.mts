#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Console, DateTime, Effect, Exit, FileSystem, Layer, Option, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { runToken } from '../search-local/seed-data.mts';
import { loadConfig, readJson, ZeropsProjectIdSchema } from './config.mts';
import { argumentLogTarget, checkZcli, openZcliLogRead } from './dev-logs.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { previewSentinelAsk } from './preview-sentinel.mts';
import { LOG_SOURCES, runQueryRetentionProof } from './query-retention.mts';
import type { LogReading } from './query-retention.mts';
import { observeRelease } from './readiness.mts';
import {
  ProofCheckSchema,
  ProofRecorder,
  ProofRecorderLive,
  ProofRunIdSchema,
  check,
  countVerdicts,
  exitCodeOf,
  record,
} from './report.mts';
import { SinkEntrySchema, sinkInventory, trackReadings } from './sinks.mts';
import { signInAll, staffSearchRequest } from './staff.mts';
import type { StaffBrowser, StaffSearchMode } from './staff.mts';
import type { PinnedConfig } from './storefront.mts';
import { openGuestReader, questionOf } from './storefront.mts';

/* H6 read-only sentinel sweep after deploy. Ask demo-owner's staff full search and suggestions and the Storefront
 * Client's listing, full search and suggestions a random sentinel. Read the newest 1000 lines of each DEV app,
 * storefront and db18 sink through zcli. A sentinel, prefix, SHA-256, SHA-1 or base64 match fails the sink.
 * Print counts, never lines. Report covered, empty, unreadable, not covered or absent. Creates no DEV data.
 */
const SweepReportSchema = Schema.Struct({
  checks: Schema.Array(ProofCheckSchema),
  counts: Schema.Record(Schema.String, Schema.Int),
  exitCode: Schema.Literals([0, 1]),
  finishedAt: Schema.DateTimeUtcFromString,
  kind: Schema.Literal('ontos.search-sentinel-sweep.report'),
  runId: ProofRunIdSchema,
  schemaVersion: Schema.Literal(1),
  sinks: Schema.Array(SinkEntrySchema),
  startedAt: Schema.DateTimeUtcFromString,
});
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(SweepReportSchema));
class SearchDevProofFailed extends Schema.TaggedError<SearchDevProofFailed>()('SearchDevProofFailed', {
  message: Schema.String,
}) {}

/** A path under the operator's home directory. */
const home = (relative: string) => Config.String('HOME').pipe(Effect.map((directory) => `${directory}/${relative}`));

/** The flag's path, or the default path under the home directory. */
const orHome = (flag: Option.Option<string>, relative: string) =>
  Option.match(flag, { onNone: () => home(relative), onSome: Effect.succeed });

/** The Storefront Client's Guest search, asking one question on one route. */
const guestAsk = (guest: Option.Option<GuestRead>, route: GuestRoute) =>
  guest.pipe(
    Option.map(
      (read) => (question: string, invalid: boolean) =>
        read(route, invalid ? { ...questionOf(route, question), locale: '!' } : questionOf(route, question)),
    ),
  );

/** One Guest preview question: demo-owner authorizes it on its Shell composition, the Storefront Client relays it. */
const previewAsk = (owner: Option.Option<StaffBrowser>, config: PinnedConfig, runId: string) =>
  owner.pipe(
    Option.flatMap((browser) =>
      Option.zipWith(browser.compositionRevision, config.storefrontClient, (revision, client) =>
        previewSentinelAsk(browser, revision, client, config, runId),
      ),
    ),
  );

const staffAsk = (owner: Option.Option<StaffBrowser>, mode: StaffSearchMode) =>
  owner.pipe(
    Option.flatMap((browser) =>
      browser.compositionRevision.pipe(
        Option.map(
          (revision) => (question: string, invalid: boolean) =>
            staffSearchRequest(browser, revision, question, mode, invalid),
        ),
      ),
    ),
  );

const cli = Command.make(
  'sentinel-sweep',
  {
    accounts: Flag.String('accounts').pipe(Flag.optional),
    appService: Flag.String('app-service'),
    dbService: Flag.String('db-service'),
    devConfig: Flag.String('dev-config').pipe(Flag.optional),
    out: Flag.String('out'),
    project: Flag.String('project'),
    storefrontClient: Flag.String('storefront-client').pipe(Flag.optional),
    storefrontService: Flag.String('storefront-service'),
    zcli: Flag.String('zcli'),
  },
  (flags) =>
    Effect.gen(function* sweep() {
      const { appService, dbService, out, project, storefrontService, zcli } = flags;
      const startedAt = yield* DateTime.now;
      const runId = ProofRunIdSchema.make(yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()));
      const token = runToken(runId);
      const accounts = yield* orHome(flags.accounts, '.config/ontos-dev/accounts.json');
      const devConfig = yield* orHome(flags.devConfig, '.config/ontos-zerops/dev-config.json');
      const storefrontClient = yield* orHome(flags.storefrontClient, '.config/ontos-dev/storefront-search-client.json');
      const config = yield* loadConfig({
        accounts,
        devConfig,
        outPath: out,
        storefrontApi: Option.none(),
        storefrontClient,
      });
      const stable = yield* readJson(
        'DEV ids and origins',
        devConfig,
        Schema.Struct({ demoProjectId: ZeropsProjectIdSchema }),
        false,
      );
      const target =
        stable.reason === 'read'
          ? argumentLogTarget({
              demoProjectId: stable.value.demoProjectId,
              projectId: project,
              services: { app: appService, db18: dbService, storefront: storefrontService },
            })
          : Option.none();
      if (Option.isNone(target)) {
        yield* record(
          check('config', 'DEV log sinks (arguments)', 'FAIL', {
            expected: 'a DEV project and three non-blank service ids, never STABLE',
          }),
        );
      }
      const zcliOk = Option.isSome(target) && (yield* checkZcli(zcli, target.value.projectId));
      const seen = new Map<string, LogReading>();
      const recorder = yield* ProofRecorder;
      if (Option.isSome(config)) {
        yield* Effect.scoped(
          Effect.gen(function* askRoutes() {
            const signedIn = yield* signInAll(config.value);
            const owner = Option.fromNullishOr(signedIn.owner);
            // Demo pins every Guest bearer to the edge build marker and the owner's Shell composition; without both
            // the pin is empty, no bearer is issued and the Guest routes are reported as not covered.
            const { release } = yield* observeRelease;
            const pin = {
              buildMarker: release?.buildMarker ?? '',
              compositionRevision: owner.pipe(
                Option.flatMap((session) => session.compositionRevision),
                Option.getOrElse(() => ''),
              ),
            };
            const guest = Option.isSome(config.value.storefrontClient)
              ? yield* openGuestReader({ ...config.value, pin }, config.value.storefrontClient.value)
              : Option.none<GuestRead>();
            const read = zcliOk
              ? Option.some(trackReadings(yield* openZcliLogRead(zcli, target.value), seen))
              : Option.none();
            yield* runQueryRetentionProof({
              asks: {
                'staff.full': staffAsk(owner, 'full'),
                'staff.suggestions': staffAsk(owner, 'suggestions'),
                'storefront.full': guestAsk(guest, 'full'),
                'storefront.listing': guestAsk(guest, 'listing'),
                'storefront.preview': previewAsk(owner, { ...config.value, pin }, runId),
                'storefront.suggestions': guestAsk(guest, 'suggestions'),
              },
              read,
              sources: LOG_SOURCES,
              token,
            });
          }),
        );
      }
      const sinks = sinkInventory(LOG_SOURCES, seen);
      for (const entry of sinks) {
        yield* Console.log(`${entry.coverage.padEnd(11)} sink   ${entry.sink} | ${entry.why}`);
      }
      const checks = yield* recorder.checks;
      const verdicts = checks.map(({ verdict }) => verdict);
      const exitCode = Option.isNone(config) ? 1 : exitCodeOf('run', verdicts);
      const counts = countVerdicts(verdicts);
      const report = yield* encodeReport({
        checks,
        counts,
        exitCode,
        finishedAt: yield* DateTime.now,
        kind: 'ontos.search-sentinel-sweep.report',
        runId,
        schemaVersion: 1,
        sinks,
        startedAt,
      });
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem
        .writeFileString(out, `${report}\n`)
        .pipe(
          Effect.mapError(
            () => new SearchDevProofFailed({ message: 'FAIL    DEV search proof report could not be written.' }),
          ),
        );
      const summary = Object.entries(counts)
        .flatMap(([verdict, count]) => (count > 0 ? [`${verdict} ${String(count)}`] : []))
        .join(', ');
      yield* Console.log(`${exitCode === 0 ? 'PASS' : 'FAIL'}    summary      ${summary} | report ${out}`);
      if (exitCode !== 0) {
        yield* new SearchDevProofFailed({ message: 'Some DEV sentinel checks did not pass.' });
      }
    }),
);

// Redact the shared proof's question before either console or JSON output: it contains the token.
export const sweepRecorderLayer = Layer.effect(
  ProofRecorder,
  Effect.gen(function* sweepRecorder() {
    const recorder = yield* ProofRecorder;
    return ProofRecorder.of({
      ...recorder,
      add: (proof) => recorder.add('question' in proof.fields ? { ...proof, fields: {} } : proof),
    });
  }),
).pipe(Layer.provide(ProofRecorderLive));

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  const services = Layer.mergeAll(
    NodeServices.layer,
    sweepRecorderLayer,
    SecureRandom.layerWebCrypto,
    FetchHttpClient.layer,
    // A redirect is reported with its status, never followed: it could carry a session or a secret off the origin.
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'manual' }),
  );
  // SIGINT and SIGTERM interrupt the proof fiber, leaving its key and session finalizers time to finish.
  NodeRuntime.runMain(
    Effect.scoped(Command.run(cli, { version: '1.0.0' })).pipe(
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
