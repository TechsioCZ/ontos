import { Effect, FileSystem, Option, Schema, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { ZeropsProjectIdSchema } from './config.mts';
import type { LogRead, LogReading, LogSource } from './query-retention.mts';
import { check, record } from './report.mts';

/*
 * DEV's log sinks, read the one way the operator reads them: the zcli wrapper with its own Zerops session
 * (`~/.config/ontos-zerops/zcli`, see the ontos-dev-ops runbook), `service log` of the DEV project, the newest 1000
 * lines of one service's application or access (webserver) log, each line `<timestamp>\t<message>`. The project and
 * service ids come from the DEV config the proof already reads; a config whose project is STABLE's is refused. What
 * zcli prints on stderr is never shown: only its exit code is reported.
 */

const PHASE = 'config';
/** zcli's largest `--limit`: a read of fewer lines is the sink's whole retained log. */
export const ZCLI_LOG_LIMIT = 1000;

const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const LogTargetSchema = Schema.Struct({
  demoProjectId: ZeropsProjectIdSchema,
  projectId: ZeropsProjectIdSchema,
  services: Schema.Struct({ app: nonEmpty, db18: nonEmpty, storefront: nonEmpty }),
});
export type LogTarget = typeof LogTargetSchema.Type;
const decodeTarget = Schema.decodeUnknownOption(Schema.fromJsonString(LogTargetSchema));

/** The DEV project and its services as the operator names them on the command line; none for STABLE's project or a blank id. */
export const argumentLogTarget = (input: {
  readonly demoProjectId: string;
  readonly projectId: string;
  readonly services: { readonly app: string; readonly db18: string; readonly storefront: string };
}): Option.Option<LogTarget> =>
  input.projectId === input.demoProjectId ? Option.none() : Schema.decodeUnknownOption(LogTargetSchema)(input);

const step = 'DEV log sinks (zcli service log)';
export const checkZcli = (zcli: string, projectId: string) =>
  Effect.gen(function* zcliPresent() {
    const fileSystem = yield* FileSystem.FileSystem;
    const present = yield* fileSystem.exists(zcli).pipe(Effect.orElseSucceed(() => false));
    yield* record(
      check(PHASE, step, present ? 'PASS' : 'FAIL', {
        expected: 'the zcli wrapper with its own Zerops session',
        fields: { projectId, zcli },
      }),
    );
    return present;
  });

/** The arguments of one zcli read of one sink. */
export const zcliLogArguments = (target: LogTarget, source: LogSource): readonly string[] => [
  'service',
  'log',
  '--project-id',
  target.projectId,
  '--service-id',
  target.services[source.service],
  '--message-type',
  source.messageType,
  '--limit',
  String(ZCLI_LOG_LIMIT),
  '--format',
  'FULL',
  '--format-template',
  '{{.Timestamp}}\t{{.Message}}',
];

/** The DEV project and its services from the DEV config, and the zcli wrapper; none when either is unusable. */
export const loadLogTarget = (devConfig: string, zcli: string) =>
  Effect.gen(function* logTarget() {
    const fileSystem = yield* FileSystem.FileSystem;
    const text = yield* Effect.option(fileSystem.readFileString(devConfig));
    const target = text.pipe(Option.flatMap(decodeTarget));
    if (Option.isNone(target)) {
      yield* record(
        check(PHASE, step, 'FAIL', {
          expected: 'a DEV config with projectId and services app, storefront and db18',
          fields: { path: devConfig },
        }),
      );
      return Option.none<LogTarget>();
    }
    if (target.value.projectId === target.value.demoProjectId) {
      yield* record(check(PHASE, step, 'FAIL', { expected: 'the DEV project, never STABLE' }));
      return Option.none<LogTarget>();
    }
    const present = yield* checkZcli(zcli, target.value.projectId);
    return present ? target : Option.none<LogTarget>();
  });

const unreadable = (reason: string): LogReading => ({ _tag: 'LogUnreadable', reason });

/** One zcli read of one sink; a failed or refused zcli is an unreadable sink. */
const readSink = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  zcli: string,
  target: LogTarget,
  source: LogSource,
) =>
  Effect.gen(function* zcliRead() {
    const child = yield* spawner.spawn(
      ChildProcess.make(zcli, zcliLogArguments(target, source), { stderr: 'ignore', stdin: 'ignore', stdout: 'pipe' }),
    );
    const [output, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], {
      concurrency: 2,
    });
    if (code !== 0) {
      return unreadable(`zcli exit ${String(code)}`);
    }
    const lines = output.split('\n').filter((line) => line.length > 0);
    return { _tag: 'LogLines', limit: ZCLI_LOG_LIMIT, lines } satisfies LogReading;
  }).pipe(
    Effect.scoped,
    Effect.catchTag('PlatformError', () => Effect.succeed(unreadable('zcli could not be run'))),
  );

/** A reader of DEV's log sinks through the zcli wrapper. */
export const openZcliLogRead = (zcli: string, target: LogTarget) =>
  Effect.gen(function* zcliReader() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const read: LogRead = (source) => readSink(spawner, zcli, target, source);
    return read;
  });
