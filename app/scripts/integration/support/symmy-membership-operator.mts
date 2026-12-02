import { Effect, FileSystem, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { c14AppRoot } from './symmy-c14-product-runtime.mts';

/** Production CLI entrypoints against the isolated fixture only. Never include process environment in diagnostics. */
const run = Effect.fn('SymmyMembershipOperator.run')(function* run(
  environment: Readonly<Record<string, string>>,
  script: string,
  args: readonly string[],
) {
  const child = yield* ChildProcess.make('node', [script, ...args], {
    cwd: c14AppRoot,
    env: environment,
    extendEnv: true,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [code, out, err] = yield* Effect.all(
    [
      child.exitCode,
      child.stdout.pipe(Stream.decodeText(), Stream.runCollect),
      child.stderr.pipe(Stream.decodeText(), Stream.runCollect),
    ],
    { concurrency: 3 },
  );
  return { code: Number(code), errors: err.join(''), output: out.join('').trim() };
});
const reason = ['--operator', 'fixture-operator', '--reason', 'Reconcile the original ERP membership pin'];
export const changeMembershipRoute = Effect.fn('SymmyMembershipOperator.route')(function* changeRoute(
  environment: Readonly<Record<string, string>>,
  request: string,
  change: 'replace' | 'deactivate',
  token: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'erp-route-' });
  const path = `${dir}/route.json`;
  yield* fs.writeFileString(path, request);
  return yield* run(environment, 'verticals/symmy-integration/scripts/route-enrollment.mts', [
    'apply',
    '--request',
    path,
    `--${change}`,
    String(token),
    ...reason,
  ]);
});
export const releaseMembershipDelivery = (
  environment: Readonly<Record<string, string>>,
  tenant: string,
  message: string,
  worker: string,
) =>
  run(environment, 'scripts/outbox-dead-delivery.mts', [
    'release',
    '--tenant-id',
    tenant,
    '--message-id',
    message,
    '--worker-key',
    worker,
    ...reason,
  ]);
