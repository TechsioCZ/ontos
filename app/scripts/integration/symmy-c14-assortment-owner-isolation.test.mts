import { OntosModuleDeploymentContractSchema } from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { ConfigProvider, Effect, Schema } from 'effect';
import { systemError } from 'effect/PlatformError';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { expect, it } from 'effect-rstest';

import { startProductOwner, startProductWorker } from './support/symmy-c14-product-runtime.mts';

const contract = (appId: string, moduleId: string) =>
  Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)(makeModuleContractFixture({ appId, moduleId }));

it.effect('gives only the Assortment owner its request login on the Symmy admission clone', () =>
  Effect.gen(function* assortmentOwnerIsolation() {
    const environment = Object.freeze({ DATABASE_URL: 'postgresql://shared_runtime@127.0.0.1:5542/c14_clone' });
    const baseline = {
      ASSORTMENT_DATABASE_URL: 'postgresql://assortment_runtime@localhost:5433/baseline?sslmode=disable',
    };
    const artifacts = { ownerArtifact: 'owner.mjs', receiverArtifact: 'receiver.mjs' };
    // Observe the actual child boundary, not just the URL computed before spawning.
    const stopped = systemError({ _tag: 'PermissionDenied', method: 'spawn', module: 'ChildProcessSpawner' });
    const commands: ChildProcess.StandardCommand[] = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command)) {
        return Effect.die('Expected a single child command');
      }
      commands.push(command);
      return Effect.fail(stopped);
    });
    for (const launch of [
      startProductOwner({
        artifacts,
        contract: yield* contract('assortment', 'commerce.assortment'),
        environment,
        port: 22_001,
        prefix: '/assortment-api',
      }),
      startProductOwner({
        artifacts,
        contract: yield* contract('symmy-integration', 'integration.symmy'),
        environment,
        port: 22_002,
        prefix: '/symmy-integration-api',
      }),
      startProductWorker('worker.mjs', environment),
    ]) {
      const failure = yield* launch.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(baseline)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.scoped,
        Effect.flip,
      );
      expect(failure).toBe(stopped);
    }
    const children = commands.map(({ options }) => ({ ...(options.extendEnv === true && baseline), ...options.env }));
    expect(children).toMatchObject([environment, environment, environment]);
    const [assortment, symmy, worker] = children;
    expect(assortment?.ASSORTMENT_DATABASE_URL).toBe(
      'postgresql://assortment_runtime@127.0.0.1:5542/c14_clone?sslmode=disable',
    );
    expect(symmy?.ASSORTMENT_DATABASE_URL).toBeUndefined();
    expect(worker?.ASSORTMENT_DATABASE_URL).toBeUndefined();
  }),
);
