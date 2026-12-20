import { outboxWorkerEntry } from '@app/symmy-integration/outbox-worker-host';
import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Duration, Effect, FileSystem, Layer, Option, Schedule, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { hostProofTeardown } from '../../outbox-worker-host-proof-teardown.mts';
import { holdC14ModuleCredential } from './symmy-c14-module-credential-channel.mts';

// The bundle aliases the Symmy host name to the worker owner's own host; ONTOS_C14_WORKER_APP_ID names that owner.
const run = Effect.gen(function* runActualOwnerWorker() {
  const claimOwner = yield* Config.String('ONTOS_C14_WORKER_CLAIM_OWNER');
  // The owner's module key arrives on the worker's private channel before it claims a delivery; never from the environment.
  yield* holdC14ModuleCredential(yield* Config.String('ONTOS_C14_WORKER_APP_ID'));
  const line = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ type: Schema.Literal('ready') })))({
    type: 'ready',
  });
  const startGate = yield* Config.option(Config.String('ONTOS_C14_WORKER_START_GATE'));
  const files = yield* FileSystem.FileSystem;
  const awaitStartGate = Option.match(startGate, {
    onNone: () => Effect.void,
    onSome: (gate) =>
      files.exists(gate).pipe(
        Effect.orElseSucceed(() => false),
        Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: (exists) => exists }),
        Effect.timeout(Duration.minutes(2)),
        Effect.orDie,
      ),
  });
  // Announce readiness only once the loop runtime is built, so a start gate holds a warmed worker.
  const startup = Effect.sync(() => process.stdout.write(`${line}\n`)).pipe(Effect.andThen(awaitStartGate));
  return yield* outboxWorkerEntry.runLoop({
    config: { claimOwner, maxDeliveries: 1, pollIntervalMs: 100 },
    startup,
  });
});
NodeRuntime.runMain(
  run.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer))),
  { teardown: hostProofTeardown },
);
