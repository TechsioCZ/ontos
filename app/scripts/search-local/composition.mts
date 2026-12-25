import { createServer } from 'node:http';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { resolveUltramodernReleaseIdentity } from '@modern-js/app-tools-extensions/release-identity';
import { sql } from 'drizzle-orm';
import { Console, DateTime, Duration, Effect, FileSystem, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { validateActiveApplicationCompositionSnapshot } from '../../packages/core-runtime/src/modules/active-application-composition.ts';
import {
  drainApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
  publishApplicationCompositionAuthority,
} from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import {
  ONTOS_SHELL_RUNTIME_CONTRACT_PATH,
  OntosShellRuntimeContractSchema,
} from '../../packages/core-runtime/src/modules/application-composition.ts';
import { ONTOS_MODULE_CONTRACT_PATH } from '../../packages/core-runtime/src/modules/manifest.ts';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import {
  ACTIVE_APPLICATION_COMPOSITION_POLICY,
  deriveActiveApplicationCompositionSnapshot,
  encodeActiveApplicationCompositionSnapshot,
} from '../active-application-composition.mts';
import type { ObservedArtifact, ObservedModuleDeployment } from '../active-application-composition.mts';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  withApplicationCompositionPublicationLock,
} from '../application-composition-authority-publication.mts';
import { createShellRuntimeContract } from '../ontos-shell-runtime-contract.ts';

/*
 * The local Application Composition of a search run. main's local setup configures no active
 * Application Composition source (app/docs/architecture/CORE_MEDIA.md), so the Shell answers 503 to every
 * composed operation. This publishes one, observed from the running development servers exactly as the
 * deployed publisher observes deployments: each owner's served contract (and Module Federation manifest
 * when it ships components), the Shell's manifest and its runtime contract for the build marker it runs.
 * The snapshot goes into the native authority and is served at `/active`, the URL the Shell and the owners
 * read through `ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL`.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');

const OverlaySchema = Schema.fromJsonString(Schema.Struct({ ports: Schema.Record(Schema.String, Schema.Int) }));
const ContractSchema = Schema.fromJsonString(
  Schema.Struct({
    manifest: Schema.Struct({
      publicSurface: Schema.Struct({ components: Schema.Array(Schema.Unknown) }),
    }),
  }),
);
const ShellBuildSchema = Schema.fromJsonString(
  Schema.Struct({
    deliveryUnit: Schema.Struct({ buildMarker: Schema.NonEmptyString, unitId: Schema.Literal('app/shell-super-app') }),
  }),
);

const fetchArtifact = (url: string) =>
  Effect.gen(function* fetchArtifactEffect() {
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const response = yield* client.get(url);
    const bytes = new Uint8Array(yield* response.arrayBuffer);
    return { bytes, url } satisfies ObservedArtifact;
  });

const observeOwner = (owner: string, port: number) =>
  Effect.gen(function* observeOwnerEffect() {
    const origin = `http://localhost:${String(port)}`;
    const contract = yield* fetchArtifact(`${origin}${ONTOS_MODULE_CONTRACT_PATH}`);
    const decoded = yield* Schema.decodeUnknownEffect(ContractSchema)(new TextDecoder().decode(contract.bytes));
    const common: ObservedModuleDeployment = {
      appId: owner,
      backend: { baseUrl: `${origin}/`, transport: 'node-http' },
      contract,
    };
    if (decoded.manifest.publicSurface.components.length === 0) {
      return common;
    }
    return { ...common, federationManifest: yield* fetchArtifact(`${origin}/mf-manifest.json`) };
  });

/** Observes the running servers and returns the encoded snapshot, published into the native authority. */
export const publishLocalComposition = (owners: readonly string[], compositionOrigin: string) =>
  Effect.gen(function* publishLocalCompositionEffect() {
    const fileSystem = yield* FileSystem.FileSystem;
    const { ports } = yield* Schema.decodeUnknownEffect(OverlaySchema)(
      yield* fileSystem.readFileString(path.join(ROOT, 'topology/local-overlays/development.json')),
    );
    const shellPort = ports['shell-super-app'] ?? 3020;
    const modules = yield* Effect.forEach(owners, (owner) => observeOwner(owner, ports[owner] ?? 0), {
      concurrency: 4,
    });
    const shellBuild = yield* Schema.decodeUnknownEffect(ShellBuildSchema)(
      yield* fileSystem.readFileString(path.join(ROOT, 'apps/shell-super-app/shared/ultramodern-build.json')),
    );
    const release = yield* Effect.try(() =>
      resolveUltramodernReleaseIdentity({
        generationBuildMarker: shellBuild.deliveryUnit.buildMarker,
        unitId: shellBuild.deliveryUnit.unitId,
        workspaceRoot: ROOT,
      }),
    );
    const runtimeContract = new TextEncoder().encode(
      yield* Schema.encodeEffect(Schema.fromJsonString(OntosShellRuntimeContractSchema))(
        createShellRuntimeContract(release.buildMarker),
      ),
    );
    const snapshot = yield* validateActiveApplicationCompositionSnapshot(
      yield* deriveActiveApplicationCompositionSnapshot({
        environment: 'development',
        modules,
        observedAt: yield* DateTime.now,
        shell: {
          federationManifest: yield* fetchArtifact(`http://localhost:${String(shellPort)}/mf-manifest.json`),
          runtimeContract: { bytes: runtimeContract, url: `${compositionOrigin}${ONTOS_SHELL_RUNTIME_CONTRACT_PATH}` },
        },
        validity: ACTIVE_APPLICATION_COMPOSITION_POLICY.validity,
      }),
    );
    const database = yield* CoreDatabase;
    yield* withApplicationCompositionPublicationLock(
      database.executor.transaction((transaction) =>
        Effect.gen(function* replaceLocalComposition() {
          yield* lockApplicationCompositionPublication(transaction);
          // A restarted development server serves a new build, so the local revision changes on every run; the
          // previous local revision is drained first, as a release replacement requires.
          const [current] = yield* transaction.execute<{ readonly phase: string; readonly revision: string }>(
            sql`select phase, revision from core.application_composition_authority where authority_key = 'active'`,
            'objects',
          );
          if (
            current !== undefined &&
            current.revision !== snapshot.composition.revision &&
            current.phase === 'active'
          ) {
            yield* drainApplicationCompositionAuthority(transaction, current.revision);
          }
          return yield* publishApplicationCompositionAuthority(transaction, snapshot);
        }),
      ),
    );
    return {
      encoded: yield* encodeActiveApplicationCompositionSnapshot(snapshot),
      revision: snapshot.composition.revision,
      runtimeContract: new TextDecoder().decode(runtimeContract),
    };
  });

/** Serves `documents` on the loopback `port` until the process ends. */
const serve = (port: number, documents: ReadonlyMap<string, string>) =>
  Effect.callback<number>((resume) => {
    const server = createServer((request, response) => {
      const body = documents.get(request.url ?? '');
      response.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' });
      response.end(body ?? '{}');
    });
    server.listen(port, '127.0.0.1', () => resume(Effect.succeed(port)));
  });

const cli = Command.make(
  'search-local-composition',
  {
    owners: Flag.String('owners').pipe(Flag.withDescription('Comma-separated topology ids of the running owners')),
    port: Flag.Int('port').pipe(Flag.withDefault(6041)),
  },
  ({ owners, port }) =>
    Effect.gen(function* serveLocalComposition() {
      const origin = `http://127.0.0.1:${String(port)}`;
      const published = yield* publishLocalComposition(
        owners.split(',').filter((owner) => owner.length > 0),
        origin,
      );
      yield* serve(
        port,
        new Map([
          ['/active', published.encoded],
          ['/ready', '{}'],
          [ONTOS_SHELL_RUNTIME_CONTRACT_PATH, published.runtimeContract],
        ]),
      );
      yield* Console.log(`Local Application Composition ${published.revision} served at ${origin}/active`);
      return yield* Effect.sleep(Duration.infinity);
    }),
);

if (Schema.is(Schema.Struct({ main: Schema.Literal(true) }))(import.meta)) {
  await Effect.runPromise(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.provide(
        Layer.mergeAll(ApplicationCompositionAuthorityAdminDatabaseLive, FetchHttpClient.layer, NodeServices.layer),
      ),
    ),
  );
}
