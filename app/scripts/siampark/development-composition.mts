#!/usr/bin/env node
import { createServer } from 'node:http';
import path from 'node:path';

import { NodeHttpServer, NodeServices } from '@effect/platform-node';
import { resolveUltramodernReleaseIdentity } from '@modern-js/app-tools-extensions/release-identity';
import { sql } from 'drizzle-orm';
import {
  Config,
  ConfigProvider,
  Console,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Match,
  Option,
  Redacted,
  Ref,
  Schedule,
  Schema,
} from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient, HttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';

import {
  ONTOS_MODULE_CONTRACT_PATH,
  ONTOS_SHELL_RUNTIME_CONTRACT_PATH,
  OntosModuleDeploymentContractSchema,
  OntosShellRuntimeContractSchema,
  validateActiveApplicationCompositionSnapshot,
} from '../../packages/core-runtime/src/index.ts';
import type { ActiveApplicationCompositionSnapshot } from '../../packages/core-runtime/src/index.ts';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { parseDatabaseConnectionPair } from '../../packages/core-runtime/src/db/config.ts';
import { isLoopbackHostname } from '../../packages/core-runtime/src/modules/application-composition-backend.ts';
import {
  ACTIVE_APPLICATION_COMPOSITION_POLICY,
  ARTIFACT_FETCH_TIMEOUT,
  assertNoConflictingPublication,
  decodeActiveApplicationCompositionSnapshot,
  deriveActiveApplicationCompositionSnapshot,
  encodeActiveApplicationCompositionSnapshot,
} from '../active-application-composition.mts';
import {
  ApplicationCompositionAuthorityAdminDatabaseLive,
  publishApplicationCompositionAuthoritySnapshot,
} from '../application-composition-authority-publication.mts';
import { readCompiledNodeDeliveryIdentity, readCompiledNodeShellIdentity } from '../ontos-shell-runtime-contract.ts';
import { ApplicationCompositionLegacyOwnersLive } from '../application-composition-legacy-owners.mts';
import type { ObservedArtifact } from '../active-application-composition.mts';

export class DevelopmentCompositionError extends Schema.TaggedError<DevelopmentCompositionError>()(
  'DevelopmentCompositionError',
  { reason: Schema.String },
) {}
const fail = (reason: string) => new DevelopmentCompositionError({ reason });
const portSchema = Schema.NumberFromString.pipe(
  Schema.check(Schema.isInt(), Schema.isBetween({ maximum: 65_535, minimum: 1 })),
);
const deliveryUnit = Schema.Struct({
  buildMarker: Schema.NonEmptyString,
  unitId: Schema.NonEmptyString.pipe(Schema.brand('DeliveryUnitId')),
});
const ownerFields = {
  backendFederation: Schema.Struct({
    executionSurfaces: Schema.Struct({
      node: Schema.Struct({ manifestUrl: Schema.URLFromString }),
    }),
  }),
  deliveryUnit,
  id: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
};
export const DevelopmentTopologySchema = Schema.fromJsonString(
  Schema.Struct({
    shell: Schema.Struct({ deliveryUnit, id: Schema.Literal('shell-super-app'), portEnv: Schema.NonEmptyString }),
    verticals: Schema.Array(
      Schema.Union([
        Schema.Struct({ ...ownerFields, surfaceProfile: Schema.Literal('api-only') }),
        Schema.Struct({
          ...ownerFields,
          moduleFederation: Schema.Struct({ manifestUrl: Schema.URLFromString }),
          surfaceProfile: Schema.optionalKey(Schema.Undefined),
        }),
      ]),
    ),
  }),
);
const moduleJson = Schema.fromJsonString(OntosModuleDeploymentContractSchema);
const shellJson = Schema.fromJsonString(OntosShellRuntimeContractSchema);
const defaultDatabaseName = 'siampark_demo';
const federationManifestPath = '/mf-manifest.json';
export const developmentDatabaseName = Config.String('ONTOS_DEMO_DATABASE_NAME').pipe(
  Config.withDefault(defaultDatabaseName),
);

/** This operator cannot publish against an original or remotely hosted database. */
export const validateDevelopmentDatabase = Effect.fn('NajemparkComposition.validateDatabase')(
  function* validateDatabase(
    environment: string,
    urls: { readonly DATABASE_ADMIN_URL: string; readonly DATABASE_URL: string },
    databaseName: string = defaultDatabaseName,
  ) {
    if (environment !== 'development') {
      return yield* fail('An explicit development environment is required');
    }
    const pair = yield* parseDatabaseConnectionPair(urls).pipe(
      Effect.mapError(() => fail('Distinct native database identities are required')),
    );
    if (
      !isLoopbackHostname(pair.admin.host) ||
      !isLoopbackHostname(pair.runtime.host) ||
      databaseName.length === 0 ||
      pair.admin.database !== databaseName ||
      pair.runtime.database !== databaseName ||
      pair.admin.host !== pair.runtime.host ||
      pair.admin.port !== pair.runtime.port
    ) {
      return yield* fail('Both database identities must target the explicitly selected loopback demo database');
    }
    return pair;
  },
);

export const validateDevelopmentArtifactUrl = (url: URL) =>
  url.protocol === 'http:' &&
  isLoopbackHostname(url.hostname) &&
  url.username === '' &&
  url.password === '' &&
  url.search === '' &&
  url.hash === ''
    ? Effect.succeed(url)
    : Effect.fail(fail('Development artifacts must use credential-free loopback HTTP URLs'));

export const decodeDevelopmentArtifactText = (artifact: ObservedArtifact) =>
  Effect.try({
    catch: () => fail('Native deployment artifact is not valid UTF-8'),
    try: () => new TextDecoder('utf-8', { fatal: true }).decode(artifact.bytes),
  });

const PointerJournalSchema = Schema.fromJsonString(Schema.Array(Schema.String).check(Schema.isMaxLength(2)));

/** The provider's durable pointer, not a fallback in owner runtimes. Only the DB-approved value is readable. */
export const makeDevelopmentCompositionPointer = Effect.fn('NajemparkComposition.makePointer')(function* makePointer(
  statePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const database = yield* CoreDatabase;
  const stored = (yield* fs.exists(statePath))
    ? yield* Schema.decodeEffect(PointerJournalSchema)(yield* fs.readFileString(statePath))
    : [];
  const journal = yield* Ref.make<readonly string[]>(stored);
  const load = Effect.gen(function* loadApprovedPointer() {
    const [authority] = yield* database.executor.execute<{
      readonly phase: string;
      readonly revision: string;
      readonly validUntilMillis: number;
    }>(
      sql`select phase, revision, (extract(epoch from valid_until) * 1000)::double precision as "validUntilMillis" from core.application_composition_authority where authority_key = 'active'`,
      'objects',
    );
    if (authority === undefined || (authority.phase !== 'active' && authority.phase !== 'draining')) {
      return Option.none<string>();
    }
    for (const encoded of yield* Ref.get(journal)) {
      const approved = yield* decodeActiveApplicationCompositionSnapshot(encoded).pipe(
        Effect.flatMap(validateActiveApplicationCompositionSnapshot),
        Effect.option,
      );
      if (
        Option.isSome(approved) &&
        approved.value.composition.revision === authority.revision &&
        DateTime.toEpochMillis(approved.value.validUntil) === authority.validUntilMillis
      ) {
        return Option.some(encoded);
      }
    }
    return Option.none<string>();
  });
  const publish = (snapshot: ActiveApplicationCompositionSnapshot) =>
    Effect.gen(function* persistPointerBeforeAuthorityCommit() {
      const current = yield* load;
      const encoded = yield* encodeActiveApplicationCompositionSnapshot(snapshot);
      // Retain the committed value beside the candidate: a crash on either side of the DB commit
      // must leave exactly matching bytes available, including during same-revision lease renewal.
      const entries = Option.isSome(current) && current.value !== encoded ? [encoded, current.value] : [encoded];
      const text = yield* Schema.encodeEffect(PointerJournalSchema)(entries);
      const temporary = `${statePath}.${process.pid}.tmp`;
      yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
      yield* Effect.scoped(
        Effect.gen(function* flushJournal() {
          const file = yield* fs.open(temporary, { flag: 'w', mode: 0o600 });
          yield* file.writeAll(new TextEncoder().encode(text));
          yield* file.sync;
        }),
      ).pipe(
        Effect.andThen(fs.rename(temporary, statePath)),
        Effect.andThen(Ref.set(journal, entries)),
        Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.orDie)),
      );
    });
  return { load, publish };
});

export const developmentCompositionApplication = <Failure, Requirements>(
  load: Effect.Effect<Option.Option<string>, Failure, Requirements>,
  publishedByThisProcess: Effect.Effect<boolean>,
) =>
  Effect.gen(function* respondWithApprovedSnapshot() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method !== 'GET') {
      return HttpServerResponse.empty({ status: 405 });
    }
    if (request.url === '/ready') {
      const ready = (yield* publishedByThisProcess) && Option.isSome(yield* load);
      return HttpServerResponse.empty({ status: ready ? 200 : 503 });
    }
    if (request.url !== '/active') {
      return HttpServerResponse.empty({ status: 404 });
    }
    const current = yield* load;
    return Option.isSome(current)
      ? HttpServerResponse.text(current.value, {
          contentType: 'application/json',
          headers: { 'cache-control': 'no-store' },
        })
      : HttpServerResponse.empty({ status: 503 });
  });

const workspaceRoot = path.resolve(import.meta.dirname, '../..');
const releaseIdentity = (unit: typeof deliveryUnit.Type) =>
  Effect.try({
    catch: () => fail(`Native release identity unavailable for ${unit.unitId}`),
    try: () =>
      resolveUltramodernReleaseIdentity({
        generationBuildMarker: unit.buildMarker,
        unitId: unit.unitId,
        workspaceRoot,
      }),
  });

const observeArtifact = (url: URL) =>
  Effect.gen(function* observeArtifactEffect() {
    yield* validateDevelopmentArtifactUrl(url);
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* client.get(url.href, { headers: { 'cache-control': 'no-cache' } });
    if (response.status !== 200) {
      return yield* fail(`Artifact ${url.pathname} on port ${url.port} returned HTTP ${response.status}`);
    }
    return { bytes: new Uint8Array(yield* response.arrayBuffer), url: url.href } satisfies ObservedArtifact;
  }).pipe(Effect.scoped, Effect.timeout(ARTIFACT_FETCH_TIMEOUT));

/** Every owner has a Node backend; only browser owners have a frontend federation artifact. */
export const observeDevelopmentModule = Effect.fn('NajemparkComposition.observeModule')(function* observeModule(
  owner: (typeof DevelopmentTopologySchema.Type)['verticals'][number],
) {
  const fs = yield* FileSystem.FileSystem;
  const backendArtifact = owner.backendFederation.executionSurfaces.node.manifestUrl;
  yield* validateDevelopmentArtifactUrl(backendArtifact);
  const base = new URL('/', backendArtifact);
  base.hostname = '127.0.0.1';
  const contract = yield* observeArtifact(new URL(ONTOS_MODULE_CONTRACT_PATH, base));
  const text = yield* decodeDevelopmentArtifactText(contract);
  const document = yield* Schema.decodeEffect(moduleJson)(text);
  const directory = path.join(workspaceRoot, owner.path);
  const compiled = yield* readCompiledNodeDeliveryIdentity(directory, owner.id);
  const release = yield* releaseIdentity(owner.deliveryUnit);
  const local = yield* fs.readFile(path.join(directory, 'dist/public', ONTOS_MODULE_CONTRACT_PATH));
  if (
    Option.isNone(compiled) ||
    compiled.value.sourceRevision !== release.sourceRevision ||
    (release.sourceRevision !== 'workspace' && compiled.value.buildMarker !== release.buildMarker) ||
    document.deployment.appId !== owner.id ||
    document.deployment.buildMarker !== compiled.value.buildMarker ||
    !Buffer.from(local).equals(Buffer.from(contract.bytes))
  ) {
    return yield* fail(`Observed ${owner.id} does not match its current local native build`);
  }
  const module = {
    appId: owner.id,
    backend: { baseUrl: base.href, transport: 'node-http' as const },
    contract,
  };
  if (owner.surfaceProfile === 'api-only') {
    return module;
  }
  const federationArtifact = new URL(owner.moduleFederation.manifestUrl);
  yield* validateDevelopmentArtifactUrl(federationArtifact);
  federationArtifact.hostname = '127.0.0.1';
  return { ...module, federationManifest: yield* observeArtifact(federationArtifact) };
});

const environmentLive = ConfigProvider.layer(
  Effect.gen(function* loadOperatorConfiguration() {
    const file = yield* ConfigProvider.fromDotEnv({ path: path.join(workspaceRoot, '.env') });
    return ConfigProvider.orElse(ConfigProvider.fromEnv(), file);
  }),
);

export const serveDevelopmentComposition = Effect.fn('NajemparkComposition.serve')(function* serve(
  environment: string,
  encodedPort: string,
  configuration: {
    readonly databaseName?: string;
    readonly ownerOrigins?: Readonly<Record<string, string>>;
    readonly statePath?: string;
  } = {},
) {
  const port = yield* Schema.decodeEffect(portSchema)(encodedPort);
  yield* Config.schema(Schema.Literal('development'), 'ULTRAMODERN_DEPLOYMENT_ENVIRONMENT').pipe(
    Config.withDefault('development'),
  );
  const [runtime, admin] = yield* Effect.all([Config.Redacted('DATABASE_URL'), Config.Redacted('DATABASE_ADMIN_URL')]);
  const databaseName = configuration.databaseName ?? defaultDatabaseName;
  const connections = yield* validateDevelopmentDatabase(
    environment,
    {
      DATABASE_ADMIN_URL: Redacted.value(admin),
      DATABASE_URL: Redacted.value(runtime),
    },
    databaseName,
  );
  const fs = yield* FileSystem.FileSystem;
  const topology = yield* Schema.decodeEffect(DevelopmentTopologySchema)(
    yield* fs.readFileString(path.join(workspaceRoot, 'topology/reference-topology.json')),
  );
  // Sales demo: ONTOS_DEMO_VERTICALS (comma-separated owner IDs) composes only the owners actually running.
  const selection = yield* Config.option(Config.String('ONTOS_DEMO_VERTICALS'));
  const selectedOwners = Option.match(selection, {
    onNone: () => topology.verticals,
    onSome: (value) => {
      const ids = new Set(value.split(',').map((id) => id.trim()));
      return topology.verticals.filter((owner) => ids.has(owner.id));
    },
  });
  const owners = yield* Effect.forEach(
    selectedOwners,
    (owner) =>
      Effect.gen(function* configuredOwner() {
        if (configuration.ownerOrigins === undefined) {
          return owner;
        }
        const origin = configuration.ownerOrigins[owner.id];
        if (origin === undefined) {
          return yield* fail(`Missing explicit origin for ${owner.id}`);
        }
        const url = yield* Effect.try({
          catch: () => fail('Invalid explicit owner origin'),
          try: () => new URL(origin),
        });
        yield* validateDevelopmentArtifactUrl(url);
        if (url.origin !== origin) {
          return yield* fail('Explicit owner origins must not contain a path');
        }
        const backendFederation = {
          executionSurfaces: {
            node: {
              manifestUrl: new URL(owner.backendFederation.executionSurfaces.node.manifestUrl.pathname, url),
            },
          },
        };
        return owner.surfaceProfile === 'api-only'
          ? { ...owner, backendFederation }
          : {
              ...owner,
              backendFederation,
              moduleFederation: { manifestUrl: new URL(owner.moduleFederation.manifestUrl.pathname, url) },
            };
      }),
    { concurrency: 1 },
  );
  const shellPort = yield* Config.schema(portSchema, topology.shell.portEnv).pipe(Config.withDefault(3020));
  const shellOrigin = `http://127.0.0.1:${shellPort}`;
  const origin = `http://127.0.0.1:${port}`;
  const ownerPorts = owners.map(({ backendFederation }) => backendFederation.executionSurfaces.node.manifestUrl.port);
  if (
    port === shellPort ||
    ownerPorts.includes(String(shellPort)) ||
    ownerPorts.includes(String(port)) ||
    new Set(ownerPorts).size !== ownerPorts.length
  ) {
    return yield* fail('Composition, Shell, and every owner must use distinct ports');
  }
  const observeSnapshot = Effect.gen(function* observeEntireNativeTopology() {
    const modules = yield* Effect.forEach(owners, observeDevelopmentModule, { concurrency: 1 });
    const runtimeContract = yield* observeArtifact(new URL(ONTOS_SHELL_RUNTIME_CONTRACT_PATH, shellOrigin));
    const text = yield* decodeDevelopmentArtifactText(runtimeContract);
    const shellDocument = yield* Schema.decodeEffect(shellJson)(text);
    const shellDirectory = path.join(workspaceRoot, 'apps/shell-super-app');
    const compiled = yield* readCompiledNodeShellIdentity(shellDirectory);
    const release = yield* releaseIdentity(topology.shell.deliveryUnit);
    const shellLocal = yield* fs.readFile(path.join(shellDirectory, 'dist/public', ONTOS_SHELL_RUNTIME_CONTRACT_PATH));
    // A workspace build is content-addressed by the compiler, not by the topology's generation marker.
    if (
      Option.isNone(compiled) ||
      compiled.value.sourceRevision !== release.sourceRevision ||
      (release.sourceRevision !== 'workspace' && compiled.value.buildMarker !== release.buildMarker) ||
      shellDocument.deployment.appId !== topology.shell.id ||
      shellDocument.deployment.buildMarker !== compiled.value.buildMarker ||
      !Buffer.from(shellLocal).equals(Buffer.from(runtimeContract.bytes))
    ) {
      return yield* fail('Observed Shell has a different native build identity');
    }
    return yield* deriveActiveApplicationCompositionSnapshot({
      environment,
      modules,
      observedAt: yield* DateTime.now,
      shell: {
        federationManifest: yield* observeArtifact(new URL(federationManifestPath, shellOrigin)),
        runtimeContract,
      },
      validity: ACTIVE_APPLICATION_COMPOSITION_POLICY.validity,
    });
  });
  const pointer = yield* makeDevelopmentCompositionPointer(
    configuration.statePath ?? path.join(workspaceRoot, '.scratch/development-composition-pointer.json'),
  );
  // Draining work may need the previous /active pointer while this publisher observes the new builds.
  const publishedByThisProcess = yield* Ref.make(false);
  yield* HttpServer.serveEffect(developmentCompositionApplication(pointer.load, Ref.get(publishedByThisProcess)));
  const database = yield* CoreDatabase;
  const verifyInitialCutover = (revision: string) =>
    Effect.gen(function* proveIsolatedNativeDevelopmentCutover() {
      const [actual] = yield* database.executor.execute<{ readonly admin: string; readonly database: string }>(
        sql`select current_database() as database, current_user as admin`,
        'objects',
      );
      if (actual?.database !== databaseName || actual.admin !== connections.admin.user) {
        return yield* fail('The actual administrative session is not the validated isolated demo database');
      }
      // Re-observe every local provider at the cutover, rather than treating isolation as proof of its binaries.
      const current = yield* observeSnapshot;
      if (current.composition.revision !== revision) {
        return yield* fail('Local provider artifacts changed during initial cutover');
      }
      return yield* Effect.void;
    });
  const publish = Effect.gen(function* publishObservedNativeComposition() {
    const snapshot = yield* observeSnapshot;
    const current = yield* pointer.load;
    yield* assertNoConflictingPublication(current, snapshot);
    yield* publishApplicationCompositionAuthoritySnapshot(
      snapshot,
      pointer.publish(snapshot),
      verifyInitialCutover(snapshot.composition.revision),
    );
    yield* Ref.set(publishedByThisProcess, true);
    yield* Console.log(
      `Development composition ${snapshot.composition.revision} (${snapshot.composition.modules.length} owners) at ${origin}/active; valid until ${DateTime.formatIso(snapshot.validUntil)}`,
    );
  });
  return yield* publish.pipe(Effect.repeat(Schedule.spaced(ACTIVE_APPLICATION_COMPOSITION_POLICY.refreshInterval)));
});

const command = Command.make(
  'siampark-development-composition',
  {
    environment: Flag.String('environment'),
    port: Flag.String('port').pipe(Flag.withDefault('3031')),
  },
  ({ environment, port }) =>
    Effect.gen(function* startDevelopmentOperator() {
      const parsedPort = yield* Schema.decodeEffect(portSchema)(port);
      const databaseName = yield* developmentDatabaseName;
      const serverLive = NodeHttpServer.layer(createServer, { host: '127.0.0.1', port: parsedPort });
      return yield* Layer.build(
        Layer.effectDiscard(serveDevelopmentComposition(environment, port, { databaseName })).pipe(
          Layer.provide(serverLive),
        ),
      );
    }).pipe(Effect.scoped),
);

if (import.meta.main) {
  const operatorLive = Layer.effectDiscard(
    Command.run(command, { version: '1.0.0' }).pipe(
      Effect.tapError((failure) =>
        Match.value(failure).pipe(
          Match.tags({
            ApplicationCompositionAuthorityError: (error) =>
              Console.error(`ApplicationCompositionAuthorityError: ${error.reason}`),
            DevelopmentCompositionError: (error) => Console.error(`DevelopmentCompositionError: ${error.reason}`),
          }),
          Match.orElse((problem) =>
            Console.error(
              `Composition failed (${problem._tag}); native artifact/configuration validation stopped publication`,
            ),
          ),
        ),
      ),
    ),
  ).pipe(
    Layer.provide(
      Layer.merge(ApplicationCompositionAuthorityAdminDatabaseLive, ApplicationCompositionLegacyOwnersLive).pipe(
        Layer.provide(environmentLive),
      ),
    ),
    Layer.provide(environmentLive),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(NodeServices.layer),
  );
  const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(operatorLive)));
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
