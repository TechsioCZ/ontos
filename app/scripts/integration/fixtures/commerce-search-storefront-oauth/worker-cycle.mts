import { Effect, FileSystem, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';

import { c14AppRoot } from '../../support/symmy-c14-product-runtime.mts';

const sourceLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

/** Runs one cycle of the approved owner entry over the committed Action's real outbox. */
export const runSearchProjectionCycle = Effect.fn('CommerceSearchStorefrontOAuth.workerCycle')(
  function* runSearchProjectionCycle(input: {
    readonly buildMarker: string;
    readonly environment: Readonly<Record<string, string>>;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const cwd = `${c14AppRoot}/verticals/commerce-search`;
    const cache = `${cwd}/dist/.cache`;
    yield* fs.makeDirectory(cache, { recursive: true });
    const directory = yield* fs.makeTempDirectoryScoped({ directory: cache, prefix: 'storefront-oauth-worker-' });
    const entry = `${directory}/entry.mts`;
    const artifact = `${directory}/worker.mjs`;
    yield* fs.writeFileString(
      entry,
      `
      import { outboxWorkerEntry } from ${yield* sourceLiteral(`${cwd}/src/worker-host/entry.ts`)};
      import { NodeRuntime, NodeServices } from '@effect/platform-node';
      import { Deferred, Effect } from 'effect';
      const test = Effect.gen(function* () {
        const complete = yield* Deferred.make();
        const run = outboxWorkerEntry.runLoop({
          config: { claimOwner: 'commerce-search-storefront-oauth-fixture', maxDeliveries: 1, pollIntervalMs: 100 },
          health: {
            cycleSucceeded: Deferred.succeed(complete, true).pipe(Effect.asVoid),
            cycleFailed: Deferred.succeed(complete, false).pipe(Effect.asVoid),
          },
        });
        const succeeded = yield* Effect.raceFirst(run.pipe(Effect.as(false)), Deferred.await(complete));
        if (!succeeded) return yield* Effect.fail(new Error('Actual projection worker cycle rejected'));
      });
      NodeRuntime.runMain(test.pipe(Effect.provide(NodeServices.layer)));
    `,
    );
    const build = yield* ChildProcess.make(
      'mise',
      [
        'exec',
        '--',
        'pnpm',
        'exec',
        'esbuild',
        entry,
        '--bundle',
        '--platform=node',
        '--format=esm',
        '--packages=external',
        `--define:ULTRAMODERN_BUILD_MARKER=${yield* sourceLiteral(input.buildMarker)}`,
        `--outfile=${artifact}`,
      ],
      { cwd, stderr: 'inherit', stdout: 'inherit' },
    );
    if (Number(yield* build.exitCode) !== 0) {
      return yield* Effect.die(new Error('Projection worker fixture build failed'));
    }
    const worker = yield* ChildProcess.make(process.execPath, [artifact], {
      cwd,
      env: input.environment,
      extendEnv: true,
      stderr: 'pipe',
      stdout: 'pipe',
    });
    const [exit, stdout, stderr] = yield* Effect.all(
      [
        worker.exitCode,
        worker.stdout.pipe(Stream.decodeText(), Stream.runCollect),
        worker.stderr.pipe(Stream.decodeText(), Stream.runCollect),
      ],
      { concurrency: 3 },
    );
    if (Number(exit) !== 0) {
      return yield* Effect.die(new Error('Projection worker did not complete its first real cycle'));
    }
    return [...stdout, ...stderr].join('');
  },
);
