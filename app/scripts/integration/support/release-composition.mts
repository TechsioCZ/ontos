import { Effect, FileSystem, Path, Schema } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import { governedSharedSingletonPackages } from '../../../module-federation.shared.ts';
import {
  moduleReleaseAssetWorkerName,
  moduleReleaseWorkerName,
} from '../../../packages/core-runtime/src/http/module-release-identity.ts';
import { ApplicationCompositionCloudflareWorkerBackendSchema } from '../../../packages/core-runtime/src/modules/application-composition.ts';
import { OntosModuleDeploymentContractSchema } from '../../../packages/core-runtime/src/modules/manifest.ts';
import type { ObservedArtifact } from '../../active-application-composition.mts';
import { ApplicationReleaseIntentSchema } from '../../application-release-intent.mts';
import { createShellRuntimeContract } from '../../generate-ontos-shell-runtime-contract.mts';

/*
 * The artifacts of one release of the reviewed intent, as a publisher would observe them. Each module contract
 * is derived from the owner's sources by the real generator. What only a build and a deployment produce is
 * stood in: the Module Federation manifests, the Worker origins and their versions.
 */

const TopologySchema = Schema.Struct({
  verticals: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      moduleFederation: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
      surfaceProfile: Schema.optionalKey(Schema.String),
    }),
  ),
});

const SHELL_APP_ID = 'shell-super-app';
const SHELL_BUILD_MARKER = 'release-readback-shell';
const WORKER_VERSION_ID = 'c302ec41-290b-4d31-8105-5c3467008799';

const artifact = (url: string, document: typeof Schema.Json.Type) =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(document).pipe(
    Effect.map((text): ObservedArtifact => ({ bytes: new TextEncoder().encode(text), url })),
  );

const sharedSingletons = governedSharedSingletonPackages.map((name) => ({
  name,
  requiredVersion: '1.0.0',
  singleton: true,
}));

const assetOrigin = (appId: string, buildMarker: string) =>
  moduleReleaseAssetWorkerName(appId, buildMarker).pipe(
    Effect.map((worker) => `https://${worker}.release-readback.workers.dev`),
  );

export const releaseIntentArtifacts = Effect.gen(function* releaseArtifacts() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appRoot = path.resolve(import.meta.dirname, '../../..');
  const read = (file: string) => fileSystem.readFileString(path.join(appRoot, file));
  const intent = yield* Schema.decodeEffect(Schema.fromJsonString(ApplicationReleaseIntentSchema))(
    yield* read('topology/application-release-intent.json'),
  );
  const topology = yield* Schema.decodeEffect(Schema.fromJsonString(TopologySchema))(
    yield* read('topology/reference-topology.json'),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const derived = yield* spawner.string(
    ChildProcess.make(
      process.execPath,
      [new URL('derive-module-contracts.mts', import.meta.url).pathname, ...intent.modules.map(({ appId }) => appId)],
      { cwd: appRoot },
    ),
  );
  const contracts = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)),
  )(derived);
  const modules = yield* Effect.forEach(
    contracts,
    (contract) =>
      Effect.gen(function* releaseModule() {
        const { appId, buildMarker } = contract.deployment;
        const origin = yield* assetOrigin(appId, buildMarker);
        const workerName = yield* moduleReleaseWorkerName(appId, buildMarker);
        const encoded = yield* Schema.encodeEffect(OntosModuleDeploymentContractSchema)(contract);
        const observed = {
          appId,
          backend: yield* Schema.decodeUnknownEffect(ApplicationCompositionCloudflareWorkerBackendSchema)({
            baseUrl: `https://${workerName}.release-readback.workers.dev/`,
            transport: 'cloudflare-worker',
            versionId: WORKER_VERSION_ID,
            workerName,
          }),
          contract: yield* artifact(`${origin}/.well-known/ontos-module-manifest.json`, encoded),
        };
        const vertical = topology.verticals.find(({ id }) => id === appId);
        return vertical?.surfaceProfile === 'api-only'
          ? observed
          : {
              ...observed,
              federationManifest: yield* artifact(`${origin}/mf-manifest.json`, {
                exposes: contract.manifest.publicSurface.components.map(({ expose }) => ({ path: expose })),
                name: vertical?.moduleFederation?.name ?? appId,
                shared: sharedSingletons,
              }),
            };
      }),
    { concurrency: 1 },
  );
  const shellOrigin = yield* assetOrigin(SHELL_APP_ID, SHELL_BUILD_MARKER);
  return {
    modules,
    shell: {
      federationManifest: yield* artifact(`${shellOrigin}/mf-manifest.json`, {
        exposes: [],
        name: 'shellSuperApp',
        shared: sharedSingletons,
      }),
      runtimeContract: yield* artifact(
        `${shellOrigin}/.well-known/ontos-shell-runtime.json`,
        createShellRuntimeContract(SHELL_BUILD_MARKER),
      ),
    },
  };
});
