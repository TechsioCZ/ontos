import { Effect } from 'effect';
import type { Redacted } from 'effect';
import type { ChildProcessSpawner } from 'effect/process';
import type { Statement } from 'effect/sql';

import { discoveryProjectionWorker } from '../../../verticals/commerce-search/src/projection/run/registration.ts';
import { buildProductWorker, publishedOwnerContracts, startProductWorker } from './symmy-c14-product-runtime.mts';

const owner = 'commerce-search';
const requiredEnvironment = [
  'DATABASE_URL',
  'ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL',
  'ONTOS_SHELL_GATEWAY_BASE_URL',
] as const;

export const startDiscoveryWorker = Effect.fn('DiscoveryRunner.startWorker')(function* startWorker(input: {
  readonly admin: Statement.Constructor;
  readonly buildMarker: string;
  readonly environment: Readonly<Record<string, string>>;
  /** Commerce Search's own module key, handed over on the worker's private channel. */
  readonly moduleKey: Redacted.Redacted;
  readonly requestId: string;
}) {
  // The shared process launcher inherits its environment. Never let a local default select another
  // database, composition or module identity when the fixture omitted its own.
  const missing = requiredEnvironment.filter((key) => (input.environment[key]?.trim() ?? '') === '');
  if (missing.length > 0) {
    return yield* Effect.fail(new Error(`Discovery worker missing configuration: ${missing.join(', ')}`));
  }
  const [contract] = yield* publishedOwnerContracts([owner]).pipe(
    Effect.mapError(() => new Error('Discovery worker requires the published commerce-search module contract')),
  );
  const { producerModuleKey, topic, workerKey } = discoveryProjectionWorker;
  if (
    contract?.deployment.appId !== owner ||
    contract.manifest.module.id !== producerModuleKey ||
    contract.deployment.buildMarker !== input.buildMarker
  ) {
    return yield* Effect.fail(new Error('Discovery worker does not match the published Commerce Search deployment'));
  }
  const subscribed = contract.runtime.outboxSubscriptions.some(
    (subscription) =>
      subscription.workerKey === workerKey &&
      subscription.topic === topic &&
      subscription.producerModuleKey === producerModuleKey &&
      subscription.consumerModuleKey === producerModuleKey,
  );
  if (!subscribed) {
    return yield* Effect.fail(new Error('Commerce Search deployment is missing the projection worker subscription'));
  }
  const artifact = yield* buildProductWorker(contract);
  // Take the database watermark before spawn: the first delivery may settle before we see readiness.
  const [start] = yield* input.admin<{ readonly watermark: string }>`select clock_timestamp()::text as watermark`;
  if (start === undefined) {
    return yield* Effect.fail(new Error('Discovery worker could not establish its observation watermark'));
  }
  const { child, diagnostic } = yield* startProductWorker(
    artifact,
    { ...input.environment, ONTOS_C14_WORKER_CLAIM_OWNER: `commerce.search-outbox-worker:${input.requestId}` },
    input.moduleKey,
    owner,
  );
  return { child, diagnostic, watermark: start.watermark };
});

type Worker = Pick<ChildProcessSpawner.ChildProcessHandle, 'exitCode' | 'isRunning' | 'kill'>;

const stopDiscoveryWorker = (child: Worker, earlyExit: Error) =>
  Effect.gen(function* stopWorker() {
    if (!(yield* child.isRunning)) {
      return yield* Effect.fail(earlyExit);
    }
    yield* child.kill({ forceKillAfter: '5 seconds', killSignal: 'SIGTERM' });
    if ((yield* child.exitCode) !== 0) {
      return yield* Effect.fail(new Error('Discovery worker did not shut down cleanly'));
    }
    return yield* Effect.void;
  });

/** Even a clean exit before the observation is a failure. */
export const waitForDiscoveryWorker = <A, E, R>(child: Worker, idle: Effect.Effect<A, E, R>) => {
  const earlyExit = new Error('Discovery worker exited before idle');
  return Effect.raceFirst(idle, child.exitCode.pipe(Effect.andThen(Effect.fail(earlyExit)))).pipe(
    Effect.onExit(() => stopDiscoveryWorker(child, earlyExit)),
  );
};
