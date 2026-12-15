import { outboxWorkerEntry } from '@app/symmy-integration/outbox-worker-host';
import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Config, Effect, Layer, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { hostProofTeardown } from '../../outbox-worker-host-proof-teardown.mts';

const run = Effect.gen(function* runActualSymmyWorker() {
  const claimOwner = yield* Config.String('ONTOS_C14_WORKER_CLAIM_OWNER');
  const line = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ type: Schema.Literal('ready') })))({
    type: 'ready',
  });
  yield* Effect.sync(() => process.stdout.write(`${line}\n`));
  return yield* outboxWorkerEntry.runLoop({ config: { claimOwner, maxDeliveries: 1, pollIntervalMs: 100 } });
});
NodeRuntime.runMain(
  run.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer))),
  { teardown: hostProofTeardown },
);
