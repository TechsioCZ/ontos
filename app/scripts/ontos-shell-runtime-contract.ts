import { Effect, FileSystem, Option, Path, Schema } from 'effect';

import { ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY } from '../packages/core-runtime/src/modules/module-dependency-contracts.ts';
import { ONTOS_SHELL_CONTRIBUTION_ABI } from '../packages/core-runtime/src/modules/application-composition.ts';
import { OntosDeploymentAppIdSchema } from '../packages/core-runtime/src/modules/manifest.ts';
import type { OntosShellRuntimeContract } from '../packages/core-runtime/src/modules/application-composition.ts';

/**
 * The Shell reports the Core-defined contribution ABI and the Core capabilities it provides so the
 * Application Composition publisher observes them from the deployed Shell instead of assuming them.
 */
export const createShellRuntimeContract = (buildMarker: string): OntosShellRuntimeContract =>
  Object.freeze<OntosShellRuntimeContract>({
    contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
    coreCapabilities: [ONTOS_MODULE_DEPENDENCY_CONTRACT_CAPABILITY],
    deployment: { appId: 'shell-super-app', buildMarker },
    schemaVersion: '2',
  });

const compiledBuildMarker = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{16}|[a-f0-9]{64})$/u));
const sourceRevision = Schema.String.check(Schema.isPattern(/^(?:workspace|[a-f0-9]{40}|[a-f0-9]{64})$/u));
const compiledNodeBuildSchema = Schema.fromJsonString(
  Schema.Struct({
    deliveryUnit: Schema.Struct({
      appId: OntosDeploymentAppIdSchema,
      build: compiledBuildMarker,
      buildMarker: compiledBuildMarker,
      sourceRevision,
      unitId: Schema.NonEmptyString.pipe(Schema.brand('DeliveryUnitId')),
    }).check(Schema.makeFilter(({ build, buildMarker }) => build === buildMarker || 'Compiled build marker mismatch')),
  }),
);

/** A compiled Node artifact records its own marker, which can differ from the workspace generation marker. */
export const readCompiledNodeDeliveryIdentity = Effect.fn('readCompiledNodeDeliveryIdentity')(
  function* readCompiledNodeDeliveryIdentity(directory: string, appId: string) {
    const filesystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const artifactPath = path.join(directory, 'dist', 'ultramodern-build.json');
    if (!(yield* filesystem.exists(artifactPath))) {
      return Option.none();
    }
    const { deliveryUnit } = yield* filesystem
      .readFileString(artifactPath)
      .pipe(Effect.flatMap(Schema.decodeEffect(compiledNodeBuildSchema)));
    yield* Schema.decodeUnknownEffect(
      Schema.Struct({ appId: Schema.Literal(appId), unitId: Schema.Literal(`app/${appId}`) }),
    )(deliveryUnit);
    return Option.some(deliveryUnit);
  },
);

export const readCompiledNodeShellIdentity = (directory: string) =>
  readCompiledNodeDeliveryIdentity(directory, 'shell-super-app');
