// The deployed Commerce Order worker process (`commerce-order-worker`): the Order finalization worker over the
// Outbox, as `worker:start` runs it, for a native proof that drives the Order chain end to end. A refused step
// reports itself on stderr (`order-failure-spans.ts`); the worker's own logs go nowhere the proof reads.
import '../../src/worker-host/main.ts';
import { NodeRuntime } from '@effect/platform-node';
import { Config, Effect } from 'effect';

import { observeSelectedFailures, selectedFailureSpans } from './order-failure-spans.ts';

NodeRuntime.runMain(
  Effect.gen(function* observeOrderWorker() {
    const selected = yield* Config.String('ONTOS_ORDER_CHAIN_FAILURE_SPANS').pipe(Config.withDefault(''));
    observeSelectedFailures(selectedFailureSpans(selected));
  }),
);
