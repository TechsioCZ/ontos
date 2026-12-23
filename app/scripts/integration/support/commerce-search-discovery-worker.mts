import { randomUUID } from 'node:crypto';

import type { OntosModuleDeploymentContract } from '@app/core-runtime';
import { Effect, Fiber, FileSystem } from 'effect';
import type { Redacted } from 'effect';
import type { ChildProcessSpawner } from 'effect/process';
import type { Statement } from 'effect/sql';

import { discoveryProjectionWorker } from '../../../verticals/commerce-search/src/projection/run/registration.ts';
import { buildProductWorker, startProductWorker } from './symmy-c14-product-runtime.mts';

const owner = 'commerce-search';
const requiredEnvironment = [
  'DATABASE_URL',
  'ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL',
  'ONTOS_SHELL_GATEWAY_BASE_URL',
] as const;

export const prepareDiscoveryWorker = Effect.fn('DiscoveryRunner.prepareWorker')(function* prepareWorker(input: {
  readonly admin: Statement.Constructor;
  readonly buildMarker: string;
  readonly environment: Readonly<Record<string, string>>;
  /** Commerce Search's own module key, handed over on the worker's private channel. */
  readonly moduleKey: Redacted.Redacted;
  readonly workerContract: OntosModuleDeploymentContract;
}) {
  // The shared process launcher inherits its environment. Never let a local default select another
  // database, composition or module identity when the fixture omitted its own.
  const missing = requiredEnvironment.filter((key) => (input.environment[key]?.trim() ?? '') === '');
  if (missing.length > 0) {
    return yield* Effect.fail(new Error(`Discovery worker missing configuration: ${missing.join(', ')}`));
  }
  const contract = input.workerContract;
  const { producerModuleKey, topic, workerKey } = discoveryProjectionWorker;
  if (
    contract.deployment.appId !== owner ||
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
  const files = yield* FileSystem.FileSystem;
  const gate = `${yield* files.makeTempDirectoryScoped({ prefix: 'discovery-' })}/start`;
  const [entered] = yield* input.admin<{ readonly at: string }>`select clock_timestamp()::text as at`;
  if (entered === undefined) {
    return yield* Effect.fail(new Error('Discovery worker could not establish its observation watermark'));
  }
  // The claim owner identifies the process, never an Action. One process may serve two ENROLLs.
  const { child, diagnostic } = yield* startProductWorker(
    artifact,
    {
      ...input.environment,
      ONTOS_C14_WORKER_CLAIM_OWNER: `commerce.search-outbox-worker:${randomUUID()}`,
      ONTOS_C14_WORKER_START_GATE: gate,
    },
    input.moduleKey,
    owner,
  );
  const start = Effect.gen(function* startAfterAdmission() {
    // One worker per private database. Fail even if a premature claim during setup has
    // already settled, then require a fresh delivery on the far side of the gate.
    const [row] = yield* input.admin<{ readonly watermark: string }>`select clock_timestamp()::text as watermark
      where not exists (
        select 1 from core.outbox_attempts a
        join core.outbox_deliveries d on d.outbox_delivery_id=a.outbox_delivery_id
        where d.consumer_module_key=${producerModuleKey} and a.started_at>=${entered.at}::timestamptz
      )`;
    if (row === undefined) {
      return yield* Effect.fail(new Error('Discovery delivery started before the worker gate opened'));
    }
    yield* files.writeFileString(gate, '', { flag: 'wx' });
    return row.watermark;
  });
  return { child, diagnostic, start };
});

export interface DiscoveryWorker {
  readonly prepare: ReturnType<typeof prepareDiscoveryWorker>;
}

/** Start exactly this cycle's process while the seller is being prepared. Its runtime awaits
 * the private gate before entering the polling loop, so it cannot claim during a negative probe. */
export const warmDiscoveryWorker = Effect.fn('DiscoveryRunner.warmWorker')(function* warmWorker(
  worker: DiscoveryWorker,
) {
  const ready = yield* Effect.forkScoped(worker.prepare, { startImmediately: true });
  return { prepare: Fiber.join(ready) };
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
