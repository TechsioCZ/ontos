import { Effect, FileSystem, Path, Schema, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { CapacityTargetError, observeEdge } from './targets.mts';
import type { CapacityTarget } from './targets.mts';

const revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const deployment = Schema.Struct({
  buildMarker: digest,
  deploymentSha: revision,
  releaseDigest: digest,
  sourceRevision: revision,
});
const decodeDeployment = Schema.decodeUnknownEffect(Schema.fromJsonString(deployment), { onExcessProperty: 'error' });
export type DeploymentPin = typeof deployment.Type;
export type InstallationProbe = Effect.Effect<
  DeploymentPin,
  CapacityTargetError,
  ChildProcessSpawner.ChildProcessSpawner
>;

const unverified = () => new CapacityTargetError({ reason: 'DEV installation did not confirm the expected release' });

/** A valid line from a failed SSH command is not evidence. Never publish process or decoder diagnostics. */
export const readInstallation = (command: ChildProcess.Command, expectedSha: string): InstallationProbe =>
  Effect.gen(function* readDeployment() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(command);
    const [status, output] = yield* Effect.all(
      [handle.exitCode, handle.stdout.pipe(Stream.decodeText(), Stream.mkString), Stream.runDrain(handle.stderr)],
      { concurrency: 'unbounded' },
    );
    if (Number(status) !== 0) {
      return yield* unverified();
    }
    const pin = yield* decodeDeployment(output);
    if (pin.deploymentSha !== expectedSha) {
      return yield* unverified();
    }
    return pin;
  }).pipe(Effect.scoped, Effect.timeout('20 seconds'), Effect.mapError(unverified));

/** The DEV VPN step pins the app host key before the benchmark starts. Do not copy any account secrets into SSH. */
export const installationProbe = Effect.fn('SearchCapacity.installationProbe')(function* installationProbe(
  directory: string,
  expectedSha: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const script = yield* fs
    .readFile(path.join(import.meta.dirname, 'app-deployment.sh'))
    .pipe(Effect.mapError(unverified));
  const command = ChildProcess.make(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'IdentitiesOnly=yes',
      '-i',
      path.join(directory, 'id_ed25519'),
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `UserKnownHostsFile=${path.join(directory, 'known_hosts')}`,
      '-o',
      'ConnectTimeout=10',
      'app',
      'sh -l -s',
    ],
    { env: { PATH: '/usr/bin:/bin' }, stdin: Stream.make(script) },
  );
  return readInstallation(command, expectedSha);
});

/** Recheck the whole installed tuple, then require public traffic to see that exact edge. */
export const confirmDeployment = (target: CapacityTarget, pin: DeploymentPin, installation: InstallationProbe) =>
  Effect.gen(function* checkBothPins() {
    const current = yield* installation;
    if (
      current.deploymentSha !== pin.deploymentSha ||
      current.releaseDigest !== pin.releaseDigest ||
      current.sourceRevision !== pin.sourceRevision ||
      current.buildMarker !== pin.buildMarker
    ) {
      return yield* unverified();
    }
    return yield* observeEdge(target, pin);
  });
