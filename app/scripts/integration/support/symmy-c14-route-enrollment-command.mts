import { Effect, FileSystem, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';

import { SymmyC14ProductFixtureUnavailable, c14AppRoot } from './symmy-c14-product-runtime.mts';

const RouteIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyEnrolledRouteId'));
const ReceiptSchema = Schema.fromJsonString(
  Schema.Struct({
    changeToken: Schema.Int,
    outcome: Schema.Literals(['enrolled', 'unchanged']),
    routeId: RouteIdSchema,
  }),
);

/** Runs the operator's route enrollment command exactly as an operator does, and returns its receipt. */
export const runRouteEnrollmentCommand = Effect.fn('SymmyC14RouteEnrollment.command')(function* runCommand(
  environment: Readonly<Record<string, string>>,
  request: Schema.Json,
  reason = 'INTERNAL_C14 enrolls a route of a fresh Tenant',
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'INTERNAL_C14_ROUTE_ENROLLMENT_' });
  const requestPath = `${directory}/route.json`;
  yield* fs.writeFileString(requestPath, yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(request));
  const child = yield* ChildProcess.make(
    'mise',
    [
      'exec',
      '--',
      'pnpm',
      '--silent',
      'run',
      'ops:route-enrollment',
      'apply',
      '--request',
      requestPath,
      '--operator',
      'operator:internal-c14',
      '--reason',
      reason,
    ],
    {
      cwd: `${c14AppRoot}/verticals/symmy-integration`,
      env: environment,
      extendEnv: true,
      stderr: 'pipe',
      stdout: 'pipe',
    },
  );
  const [exit, output, errors] = yield* Effect.all(
    [
      child.exitCode,
      child.stdout.pipe(Stream.decodeText(), Stream.runCollect),
      child.stderr.pipe(Stream.decodeText(), Stream.runCollect),
    ],
    { concurrency: 3 },
  );
  const receipt = output.join('').trim().split('\n').at(-1) ?? '';
  if (Number(exit) !== 0) {
    return yield* new SymmyC14ProductFixtureUnavailable({ message: `Route enrollment refused: ${errors.join('')}` });
  }
  return yield* Schema.decodeUnknownEffect(ReceiptSchema)(receipt);
});
