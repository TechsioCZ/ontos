import { createRequire, isBuiltin } from 'node:module';

import { NodeServices } from '@effect/platform-node';
import {
  createUltramodernReleaseBuildMarker,
  resolveUltramodernReleaseIdentity,
  resolveUltramodernSourceRevision,
} from '@modern-js/app-tools-extensions/release-identity';
import { Effect, FileSystem, ManagedRuntime, Option, Path, Schema } from 'effect';
import { build, transform } from 'esbuild';
import { parseSync } from 'oxc-parser';
import { parse as parseYaml } from 'yaml';

import { readOutboxWorkerHost, renderOutboxWorkerHostEntry } from './generate-outbox-worker-deployment.mjs';
import { OUTBOX_WORKER_BUNDLE, OUTBOX_WORKER_HOST } from './outbox-worker-delivery.mjs';

const PACKAGE_MANIFEST = 'package.json';
const TOPOLOGY_PATH = 'topology/reference-topology.json';
const UnitIdSchema = Schema.String.pipe(Schema.brand('UnitId'));
const BuildConstantSchema = Schema.fromJsonString(Schema.String);

const TopologySchema = Schema.fromJsonString(
  Schema.Struct({
    shell: Schema.Struct({
      deliveryUnit: Schema.Struct({
        buildMarker: Schema.String,
        packageName: Schema.String,
        sourceRevision: Schema.String,
        unitId: UnitIdSchema,
      }),
      id: Schema.String,
      package: Schema.String,
      path: Schema.String,
    }),
    verticals: Schema.Array(
      Schema.Struct({
        deliveryUnit: Schema.optionalKey(
          Schema.Struct({
            buildMarker: Schema.String,
            packageName: Schema.String,
            sourceRevision: Schema.String,
            unitId: UnitIdSchema,
          }),
        ),
        id: Schema.String,
        package: Schema.String,
        path: Schema.String,
      }),
    ),
  }),
);

const PackageManifestSchema = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    name: Schema.String,
  }),
);

const MetafileInputsSchema = Schema.Struct({
  inputs: Schema.Record(Schema.String, Schema.Unknown),
});

const WORKER_ENTRY = OUTBOX_WORKER_BUNDLE;
const CORE_WORKER_ENTRYPOINT = 'packages/core-runtime/src/outbox/worker-entrypoint.ts';

const CORE_WORKER_SPECIFIERS = new Set(['@app/core-runtime', '@app/core-runtime/outbox/worker']);

/**
 * Value names a TypeScript module re-exports from `@app/core-runtime` or its `outbox/worker` subpath (both
 * resolve to the focused worker entrypoint), read from the parsed module record so comments, strings, and
 * type-only specifiers never count. Named imports need no check: esbuild already rejects a missing one.
 * @param {string} filename Module path, which selects the TypeScript or TSX grammar.
 * @param {string} source Module source.
 * @returns {string[]} Re-exported entrypoint names.
 */
export const coreRuntimeValueReExports = (filename, source) =>
  parseSync(filename, source).module.staticExports.flatMap((statement) =>
    statement.entries.flatMap((entry) =>
      !entry.isType &&
      entry.importName.name !== null &&
      entry.moduleRequest !== null &&
      CORE_WORKER_SPECIFIERS.has(entry.moduleRequest.value)
        ? [entry.importName.name ?? '']
        : [],
    ),
  );

/**
 * Value names the focused Core worker entrypoint exports, read from its parsed module record.
 * @param {string} source Entrypoint source.
 * @returns {Set<string>} Exported value names.
 */
export const focusedEntrypointValueExports = (source) =>
  new Set(
    parseSync(CORE_WORKER_ENTRYPOINT, source).module.staticExports.flatMap((statement) =>
      statement.entries.flatMap((entry) => (entry.isType ? [] : [entry.exportName.name ?? ''])),
    ),
  );
const AppIdSchema = Schema.String.pipe(Schema.brand('AppId'));
const ServiceIdSchema = Schema.String.pipe(Schema.brand('ServiceId'));
const OwnerBuildIdentitySchema = Schema.Struct({
  appId: AppIdSchema,
  buildMarker: Schema.String,
  sourceRevision: Schema.String,
  unitId: UnitIdSchema,
});
const CompiledWorkerOwnerSchema = Schema.fromJsonString(Schema.Struct({ deliveryUnit: OwnerBuildIdentitySchema }));

/** A promotable Git object id: the only revision a kept owner's build identity can name. */
const PROMOTABLE_REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
/**
 * The plan's identity revision of every hosted owner, by owner id (JSON). The host's own build revision means the
 * owner is built here; any other revision names a kept release.
 */
const OwnerRevisionsSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));

const WorkerArtifactSchema = Schema.fromJsonString(
  Schema.Struct({
    appId: AppIdSchema,
    entry: Schema.Literal(WORKER_ENTRY),
    ownerBuildIdentities: Schema.Array(OwnerBuildIdentitySchema),
    schemaVersion: Schema.Literal(4),
    serviceId: ServiceIdSchema,
    sourceInputs: Schema.Array(Schema.String),
    sourceRevision: Schema.OptionFromNullOr(Schema.String),
  }),
  { space: 2 },
);

class OutboxWorkerMaterializationError extends Error {
  /** @param {string} message Error detail. */
  constructor(message) {
    super(message);
    this.name = 'OutboxWorkerMaterializationError';
    this._tag = 'OutboxWorkerMaterializationError';
  }
}

/** @param {string} message Error detail. */
const failure = (message) => new OutboxWorkerMaterializationError(message);

/** @param {{ file: string, ownerId: string, sourceRevision: string, unitId: string }} input The owner metadata path and expected delivery identity. */
const readNodeWorkspaceWorkerIdentity = (input) =>
  Effect.gen(function* readNodeWorkspaceWorkerIdentityEffect() {
    const fs = yield* FileSystem.FileSystem;
    const { deliveryUnit } = yield* fs
      .readFileString(input.file)
      .pipe(Effect.flatMap(Schema.decodeEffect(CompiledWorkerOwnerSchema)));
    // Built in this workspace from the source the worker is built from now: the changed tree ("workspace") or the
    // clean Git HEAD, whichever UltraModern resolved for both.
    if (
      deliveryUnit.sourceRevision !== input.sourceRevision ||
      deliveryUnit.appId !== input.ownerId ||
      deliveryUnit.unitId !== input.unitId
    ) {
      return yield* Effect.fail(failure(`Invalid compiled Node workspace identity for ${input.ownerId}`));
    }
    return { buildMarker: deliveryUnit.buildMarker, sourceRevision: deliveryUnit.sourceRevision };
  });

/**
 * One bundle, one module credential store: the host program's claim (`holdOwnStoreCopy`) and every worker's reader must
 * resolve to the same store module, or the workers would read a copy nobody claimed and every delegated call of the
 * Outbox host would fail closed. The bundler's own input map decides it exactly; the output is checked to carry that one
 * copy and the host's claim of it.
 *
 * @param {{ readonly inputs: Readonly<Record<string, unknown>> }} metafile The worker build's input map.
 * @param {string} bundledWorker The built worker.
 * @returns {Effect.Effect<void, OutboxWorkerMaterializationError>} Fails when it carries a store other than one claimed copy.
 */
const assertOneClaimedStore = (metafile, bundledWorker) => {
  const inputs = Object.keys(metafile.inputs);
  const storeInputs = inputs.filter((input) =>
    input.endsWith('packages/core-runtime/src/auth/hosted-module-credential-store.ts'),
  );
  const hostClaims = inputs.some((input) => input.endsWith('scripts/zerops/module-credentials.mts'));
  const storeCopies = [...bundledWorker.matchAll(/["']HostedModuleCredentials\.claim["']/gu)].length;
  // A worker that bundles no store at all reads no module credential; any that does must carry exactly one, claimed.
  const noStore = storeInputs.length === 0 && storeCopies === 0;
  return noStore ||
    (storeInputs.length === 1 &&
      hostClaims &&
      storeCopies === 1 &&
      bundledWorker.includes('ModuleCredentials.holdOwnCopy'))
    ? Effect.void
    : Effect.fail(
        failure(
          `The Outbox Worker must carry exactly one module credential store, claimed by its host: ${String(storeInputs.length)} store module(s), ${String(storeCopies)} copy(ies), host claim ${hostClaims ? 'present' : 'missing'}`,
        ),
      );
};

const nodeRuntime = ManagedRuntime.make(NodeServices.layer);

/**
 * esbuild compiles filters with Go regular expressions, where Unicode semantics are implicit and
 * the JavaScript `u` flag is rejected. Author filters as Unicode-aware JavaScript expressions and
 * remove only that transport-only flag at the esbuild boundary.
 * @param {RegExp} pattern Unicode-aware source expression.
 * @returns {RegExp} Equivalent esbuild-compatible filter.
 */
const esbuildFilter = (pattern) => new RegExp(pattern.source, pattern.flags.replaceAll('u', ''));

/**
 * @param {string} markerPath Original owner-local generated source path.
 * @param {{ identity: Schema.Schema.Type<typeof OwnerBuildIdentitySchema>, source: string }} marker Resolved identity and source.
 * @param {import('effect/Path').Path} path Platform paths.
 * @param {Set<string>} compiledMarkers Successfully compiled source paths.
 * @returns {Effect.Effect<import('esbuild').OnLoadResult, OutboxWorkerMaterializationError | Schema.SchemaError>} Compiled owner marker source.
 */
const compileOwnerBuildIdentityEffect = (markerPath, marker, path, compiledMarkers) =>
  Effect.gen(function* compileOwnerBuildIdentity() {
    const buildMarker = yield* Schema.encodeEffect(BuildConstantSchema)(marker.identity.buildMarker);
    const sourceRevision = yield* Schema.encodeEffect(BuildConstantSchema)(marker.identity.sourceRevision);
    const result = yield* Effect.tryPromise({
      catch: () => failure(`Unable to compile the ${marker.identity.appId} Outbox Worker build identity`),
      try: () =>
        /** @type {PromiseLike<import('esbuild').TransformResult>} */
        (
          transform(marker.source, {
            define: {
              ULTRAMODERN_BUILD_MARKER: buildMarker,
              ULTRAMODERN_SOURCE_REVISION: sourceRevision,
            },
            loader: 'ts',
            sourcefile: markerPath,
            target: 'node26',
          })
        ),
    });
    compiledMarkers.add(markerPath);
    return { contents: result.code, loader: 'js', resolveDir: path.dirname(markerPath) };
  });

/**
 * Compile each owner's generated marker at its original source path. A combined worker cannot use
 * global esbuild defines because its owners have different delivery-unit release identities.
 * @param {{
 *   compiledMarkers: Set<string>,
 *   markers: Map<string, { identity: Schema.Schema.Type<typeof OwnerBuildIdentitySchema>, source: string }>,
 *   path: import('effect/Path').Path,
 * }} context Owner-local sources and resolved release identities.
 * @returns {import('esbuild').Plugin} Owner-local build constant injection.
 */
const makeOwnerBuildIdentityPlugin = ({ compiledMarkers, markers, path }) => ({
  name: 'worker-owner-build-identities',
  setup(builder) {
    builder.onLoad(
      { filter: esbuildFilter(/[/\\]shared[/\\]ultramodern-build\.ts$/u) },
      /** @returns {Promise<import('esbuild').OnLoadResult> | null} Loaded owner source when selected. */
      (args) => {
        const marker = markers.get(args.path);
        return marker === undefined
          ? null
          : nodeRuntime.runPromise(compileOwnerBuildIdentityEffect(args.path, marker, path, compiledMarkers));
      },
    );
  },
});

/**
 * The plan's owner identity revisions, which only the Outbox Worker host takes: the host compiles each owner under
 * the revision of the release the composition keeps for it, the build revision for an owner built here.
 * @param {{ ownerRevisions: string | undefined, owners: readonly string[] }} input
 *   The JSON from ONTOS_OUTBOX_HOST_OWNER_REVISIONS and the hosted owner ids.
 */
const resolveOwnerRevisions = ({ ownerRevisions, owners }) =>
  Effect.gen(function* resolveOwnerRevisionsEffect() {
    if (ownerRevisions === undefined) {
      return Option.none();
    }
    const revisions = yield* Schema.decodeUnknownEffect(OwnerRevisionsSchema)(ownerRevisions).pipe(
      Effect.mapError(() => failure('The owner identity revisions must map owner ids to source revisions')),
    );
    if (Object.keys(revisions).length !== owners.length || !owners.every((owner) => Object.hasOwn(revisions, owner))) {
      return yield* Effect.fail(failure('The owner identity revisions must name exactly the hosted owners'));
    }
    return Option.some(revisions);
  });

/**
 * Records the revision of an owner built here; a kept owner names another release's revision.
 * @param {Set<string>} builtRevisions Revisions of the owners built here.
 * @param {Option.Option<string>} keptRevision The owner's kept revision, if any.
 * @param {string} revision The owner's resolved identity revision.
 */
const recordBuiltRevision = (builtRevisions, keptRevision, revision) => {
  if (Option.isNone(keptRevision)) {
    builtRevisions.add(revision);
  }
};

/**
 * The revision the artifact is built from: the one revision every owner built here resolved, or this checkout's
 * when every owner is kept.
 * @param {ReadonlySet<string>} builtRevisions Revisions of the owners built here.
 * @param {string} sourceRevision This checkout's resolved revision.
 */
const artifactBuildRevision = (builtRevisions, sourceRevision) =>
  builtRevisions.size > 1
    ? Effect.fail(failure('The Outbox Worker owners built here do not share one source revision'))
    : Effect.succeed([...builtRevisions][0] ?? sourceRevision);

/**
 * One hosted owner's release identity: resolved from this checkout when the owner is built here, or named by the kept
 * release's revision. A kept owner's sources are byte-equal at HEAD (its unit digest is unchanged), so only its
 * identity names the kept release; that claim needs a promotable revision and the clean HEAD the host compiles.
 * @param {{
 *   declared: { buildMarker: string, sourceRevision: string, unitId: string },
 *   keptRevision: Option.Option<string>,
 *   ownerId: string,
 *   sourceRevision: string,
 *   workspaceRoot: string,
 * }} input The owner's declared delivery unit, its kept revision, and this checkout's build revision.
 */
const resolveOwnerReleaseIdentity = ({ declared, keptRevision, ownerId, sourceRevision, workspaceRoot }) =>
  Option.match(keptRevision, {
    onNone: () =>
      Effect.try({
        catch: () => failure(`Unable to resolve the ${ownerId} Outbox Worker release identity`),
        try: () =>
          resolveUltramodernReleaseIdentity({
            generationBuildMarker: declared.buildMarker,
            sourceRevision: declared.sourceRevision,
            unitId: declared.unitId,
            workspaceRoot,
          }),
      }),
    onSome: (revision) =>
      sourceRevision === 'workspace' || !PROMOTABLE_REVISION.test(revision)
        ? Effect.fail(failure(`A kept ${ownerId} identity requires a promotable revision and a clean Git HEAD`))
        : Effect.succeed({
            buildMarker: createUltramodernReleaseBuildMarker({
              generationBuildMarker: declared.buildMarker,
              sourceRevision: revision,
              unitId: declared.unitId,
            }),
            sourceRevision: revision,
          }),
  });

/**
 * @param {{
 *   packages: Map<string, { manifest: Schema.Schema.Type<typeof PackageManifestSchema> }>,
 *   path: import('effect/Path').Path,
 *   sharedInstall?: boolean,
 *   workspaceRoot: string,
 * }} context Plugin dependencies.
 * @returns {import('esbuild').Plugin} Production dependency externalization plugin.
 */
export const makeProductionDependenciesPlugin = ({ packages, path, sharedInstall = false, workspaceRoot }) => ({
  name: 'worker-production-dependencies',
  setup(builder) {
    builder.onResolve({ filter: esbuildFilter(/^@effect\/platform-node$/u) }, () => ({
      namespace: 'worker-platform-node',
      path: '@effect/platform-node',
    }));
    builder.onLoad(
      {
        filter: esbuildFilter(/.*/u),
        namespace: 'worker-platform-node',
      },
      () => ({
        contents: [
          "import * as NodeCrypto from '@effect/platform-node/NodeCrypto';",
          "import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';",
          "import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer';",
          "import * as NodePath from '@effect/platform-node/NodePath';",
          'export { NodeCrypto, NodeFileSystem, NodeHttpServer, NodePath };',
        ].join('\n'),
        loader: 'js',
        resolveDir: workspaceRoot,
      }),
    );
    const workspaceRequire = createRequire(path.join(workspaceRoot, PACKAGE_MANIFEST));
    // Package specifiers only: relative paths and `#` package imports (a package's own
    // condition-mapped modules, such as Core's `#spicedb-transport`) resolve through esbuild.
    builder.onResolve({ filter: esbuildFilter(/^[^./#]/u) }, (args) => {
      if (isBuiltin(args.path)) {
        return { external: true, path: args.path };
      }
      const name = args.path.startsWith('@') ? args.path.split('/').slice(0, 2).join('/') : args.path.split('/').at(0);
      if (args.path === '@app/core-runtime') {
        return {
          path: path.join(workspaceRoot, CORE_WORKER_ENTRYPOINT),
        };
      }
      if (name !== undefined && packages.has(name)) {
        return null;
      }
      if (sharedInstall) {
        try {
          // A package can be installed at both levels with different versions or peers.
          // Only defer to the app when it will load the exact module the owner would.
          if (
            workspaceRequire.resolve(args.path) !== workspaceRequire.resolve(args.path, { paths: [args.resolveDir] })
          ) {
            return null;
          }
        } catch {
          // Workspace package dependencies not installed at the root must resolve from their owner at bundle time.
          return null;
        }
      }
      return { external: true, path: args.path };
    });
  },
});

/**
 * @template CatalogError
 * @param {string} importedPath External dependency specifier.
 * @param {Map<string, { manifest: Schema.Schema.Type<typeof PackageManifestSchema> }>} packages Workspace manifests.
 * @param {Record<string, string>} dependencies Collected production versions.
 * @param {Effect.Effect<Readonly<Record<string, string>>, CatalogError>} defaultCatalog The workspace's default pnpm catalog.
 */
const collectProductionDependency = (importedPath, packages, dependencies, defaultCatalog) =>
  Effect.gen(function* collectProductionDependencyEffect() {
    if (isBuiltin(importedPath)) {
      return null;
    }
    const name = importedPath.startsWith('@')
      ? importedPath.split('/').slice(0, 2).join('/')
      : importedPath.split('/').at(0);
    if (name === undefined) {
      return yield* Effect.fail(failure(`Invalid worker dependency ${importedPath}`));
    }
    const versions = [...packages.values()].flatMap(({ manifest }) => {
      const version = manifest.dependencies?.[name];
      return version !== undefined && !version.startsWith('workspace:') ? [version] : [];
    });
    const uniqueVersions = [...new Set(versions)];
    if (uniqueVersions.length !== 1) {
      return yield* Effect.fail(failure(`Worker dependency ${name} must have one declared production version`));
    }
    const [declared] = uniqueVersions;
    // The runtime installs outside the workspace, where `catalog:` means nothing: pin the default catalog's version.
    const version =
      declared === 'catalog:' || declared === 'catalog:default' ? (yield* defaultCatalog)[name] : declared;
    if (version === undefined) {
      return yield* Effect.fail(failure(`Worker dependency ${name} has no version`));
    }
    dependencies[name] = version;
    return null;
  });

/**
 * @typedef {{
 *   appId: string,
 *   nodeWorkspaceBuilds?: boolean,
 *   ownerRevisions?: string | undefined,
 *   packageDir: string,
 *   packageName: string,
 *   runtimeDir: string,
 *   servedUnits?: readonly string[] | undefined,
 *   sharedInstall?: boolean,
 *   workspaceRoot: string,
 * }} MaterializeOptions
 */

/**
 * @typedef {{
 *   appId: string,
 *   packageDir: string,
 *   packageName: string,
 *   servedUnits?: readonly string[] | undefined,
 *   workspaceRoot: string,
 * }} WorkerIdentity
 */

/**
 * The deployable worker an identity names: the Outbox Worker host, which runs every hosted owner's entry in
 * one process. Its service id names the runtime directory and the artifact. A deployment that serves only some
 * units (`servedUnits`, which must include the Shell) hosts only their workers: a worker whose owner the
 * deployment does not publish is never admitted by its Application Composition. Its entry is then the committed
 * host entry rendered for those owners.
 * @param {WorkerIdentity} identity Materialization identity.
 */
const resolveOutboxWorkerEffect = ({ appId, packageDir, packageName, servedUnits, workspaceRoot }) =>
  Effect.gen(function* resolveWorker() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (appId !== OUTBOX_WORKER_HOST.id) {
      return yield* Effect.fail(failure('Worker identity must be the generated Outbox Worker host'));
    }
    const rootPackage = yield* Schema.decodeUnknownEffect(PackageManifestSchema)(
      yield* fs.readFileString(path.join(workspaceRoot, PACKAGE_MANIFEST)),
    );
    if (packageDir !== '.' || packageName !== rootPackage.name) {
      return yield* Effect.fail(failure('Worker identity must match the generated Outbox Worker host'));
    }
    const host = yield* readOutboxWorkerHost(workspaceRoot);
    if (host === undefined) {
      return yield* Effect.fail(failure('No MicroVertical has a generated Outbox Worker entry'));
    }
    const hostEntryPath = path.join(workspaceRoot, host.entry);
    const hostEntry = (yield* fs.exists(hostEntryPath)) ? yield* fs.readFileString(hostEntryPath) : null;
    if (hostEntry !== renderOutboxWorkerHostEntry(host)) {
      return yield* Effect.fail(
        failure('Outbox Worker host entry drift: run node scripts/generate-outbox-worker-deployment.mjs --write'),
      );
    }
    if (servedUnits === undefined) {
      return {
        entryPoint: host.entry,
        entrySource: null,
        owners: [host.coreOwner, ...host.owners],
        serviceId: appId,
      };
    }
    const served = new Set(servedUnits);
    if (!served.has(host.coreOwner.ownerId)) {
      return yield* Effect.fail(failure('The served units must include the Shell that owns the Core system worker'));
    }
    const owners = host.owners.filter(({ ownerId }) => served.has(ownerId));
    return {
      entryPoint: host.entry,
      entrySource: owners.length === host.owners.length ? null : renderOutboxWorkerHostEntry({ ...host, owners }),
      owners: [host.coreOwner, ...owners],
      serviceId: appId,
    };
  });

/**
 * @param {WorkerIdentity} identity Materialization identity.
 * @returns {PromiseLike<{ entryPoint: string, entrySource: string | null, owners: readonly import('./outbox-worker-delivery.mjs').OutboxWorkerHostedOwner[], serviceId: string }>} The host's bundle entry (and its rendered source for a partial deployment), hosted owners, and service id.
 */
export const resolveOutboxWorker = (identity) => nodeRuntime.runPromise(resolveOutboxWorkerEffect(identity));

/**
 * Bundle owner + Core code; retain exact production dependencies, never workspace links.
 * @param {MaterializeOptions} options Materialization identity and paths.
 */
const materializeOutboxWorkerEffect = ({
  appId,
  nodeWorkspaceBuilds = false,
  ownerRevisions,
  packageDir,
  packageName,
  runtimeDir,
  servedUnits,
  sharedInstall = false,
  workspaceRoot,
}) =>
  Effect.gen(function* materializeWorker() {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const delivery = yield* resolveOutboxWorkerEffect({ appId, packageDir, packageName, servedUnits, workspaceRoot });
    const revisions = yield* resolveOwnerRevisions({
      ownerRevisions,
      owners: delivery.owners.map(({ ownerId }) => ownerId),
    });
    const topology = yield* Schema.decodeUnknownEffect(TopologySchema)(
      yield* fs.readFileString(path.join(workspaceRoot, TOPOLOGY_PATH)),
    );
    const sourceRevision = yield* Effect.try({
      catch: () => failure('Unable to resolve the Outbox Worker source revision'),
      try: () => resolveUltramodernSourceRevision(workspaceRoot),
    });
    /** @type {Map<string, { identity: Schema.Schema.Type<typeof OwnerBuildIdentitySchema>, source: string }>} */
    const markers = new Map();
    /** @type {Set<string>} */
    const builtRevisions = new Set();
    const byId = new Map([topology.shell, ...topology.verticals].map((unit) => [unit.id, unit]));
    for (const owner of delivery.owners) {
      const vertical = byId.get(owner.ownerId);
      const declared = vertical?.deliveryUnit;
      const declaredMarkerPath = path.resolve(workspaceRoot, owner.path, 'shared/ultramodern-build.ts');
      if (!(yield* fs.exists(declaredMarkerPath))) {
        if (declared === undefined) {
          continue;
        }
        return yield* Effect.fail(failure(`Missing owner build identity source for ${owner.ownerId}`));
      }
      const markerPath = yield* fs.realPath(declaredMarkerPath);
      if (
        declared === undefined ||
        declared.packageName !== owner.packageName ||
        declared.buildMarker.length === 0 ||
        declared.unitId.length === 0
      ) {
        return yield* Effect.fail(failure(`Missing delivery-unit build identity for ${owner.ownerId}`));
      }
      const keptRevision = revisions.pipe(
        Option.flatMap((byOwner) => Option.fromUndefinedOr(byOwner[owner.ownerId])),
        Option.filter((revision) => revision !== sourceRevision),
      );
      const releaseIdentity = yield* nodeWorkspaceBuilds
        ? readNodeWorkspaceWorkerIdentity({
            file: path.join(workspaceRoot, owner.path, 'dist/ultramodern-build.json'),
            ownerId: owner.ownerId,
            sourceRevision,
            unitId: declared.unitId,
          })
        : resolveOwnerReleaseIdentity({
            declared,
            keptRevision,
            ownerId: owner.ownerId,
            sourceRevision,
            workspaceRoot,
          });
      recordBuiltRevision(builtRevisions, keptRevision, releaseIdentity.sourceRevision);
      markers.set(markerPath, {
        identity: {
          appId: yield* Schema.decodeUnknownEffect(AppIdSchema)(owner.ownerId),
          ...releaseIdentity,
          unitId: declared.unitId,
        },
        source: yield* fs.readFileString(markerPath),
      });
    }
    const artifactSourceRevision = yield* artifactBuildRevision(builtRevisions, sourceRevision);
    /** @type {Set<string>} */
    const compiledMarkers = new Set();
    /** @type {Record<string, string>} */
    const dependencies = {};
    /** @type {Map<string, { manifest: Schema.Schema.Type<typeof PackageManifestSchema> }>} */
    const packages = new Map();
    const collectWorkspacePackages = Effect.gen(function* collectWorkspacePackagesEffect() {
      for (const directory of ['packages', 'apps', 'verticals']) {
        const parent = path.join(workspaceRoot, directory);
        if (!(yield* fs.exists(parent))) {
          continue;
        }
        for (const entry of yield* fs.readDirectory(parent)) {
          const manifestPath = path.join(parent, entry, PACKAGE_MANIFEST);
          if (!(yield* fs.exists(manifestPath))) {
            continue;
          }
          const manifestSource = yield* fs.readFileString(manifestPath);
          const manifest = yield* Schema.decodeUnknownEffect(PackageManifestSchema)(manifestSource);
          packages.set(manifest.name, { manifest });
        }
      }
    });
    yield* collectWorkspacePackages;
    const result = yield* Effect.tryPromise({
      catch: () => failure(`Unable to bundle the ${appId} Outbox Worker`),
      try: () =>
        /** @type {PromiseLike<import('esbuild').BuildResult<{ metafile: true }>>} */
        (
          build({
            absWorkingDir: workspaceRoot,
            banner: {
              js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
            },
            bundle: true,
            // A partial deployment bundles the rendered entry in place of the committed one, under the same path.
            ...(delivery.entrySource === null
              ? { entryPoints: [delivery.entryPoint] }
              : {
                  stdin: {
                    contents: delivery.entrySource,
                    loader: 'ts',
                    resolveDir: path.dirname(path.join(workspaceRoot, delivery.entryPoint)),
                    sourcefile: path.basename(delivery.entryPoint),
                  },
                }),
            format: 'esm',
            // Owner manifests reference their page components, so the bundle imports React's JSX runtime explicitly
            // and its production dependencies then carry React for the packages that peer on it.
            jsx: 'automatic',
            metafile: true,
            outfile: path.join(runtimeDir, WORKER_ENTRY),
            platform: 'node',
            plugins: [
              makeOwnerBuildIdentityPlugin({ compiledMarkers, markers, path }),
              makeProductionDependenciesPlugin({
                packages,
                path,
                // A co-hosted worker can use the deployed workspace without assuming every owner was rebuilt.
                sharedInstall: nodeWorkspaceBuilds || sharedInstall,
                workspaceRoot,
              }),
            ],
            target: 'node26',
          })
        ),
    });
    const missingMarkers = [...markers.entries()].flatMap(([markerPath, marker]) =>
      compiledMarkers.has(markerPath) ? [] : [marker.identity.appId],
    );
    if (missingMarkers.length > 0) {
      return yield* Effect.fail(
        failure(`The Outbox Worker does not import its owner build identity: ${missingMarkers.join(', ')}`),
      );
    }
    const { metafile } = result;
    // esbuild rejects a missing named import from the focused Core entrypoint, but a TypeScript re-export of a
    // missing name may be a type, so it bundles as undefined and the worker crashes at start. Reject it here.
    const coreReExports = [];
    for (const input of Object.keys(metafile.inputs)) {
      if (input.startsWith('verticals/') && /\.(?:ts|tsx|mts)$/u.test(input)) {
        const source = yield* fs.readFileString(path.join(workspaceRoot, input));
        coreReExports.push(...coreRuntimeValueReExports(input, source).map((name) => ({ input, name })));
      }
    }
    const entrypointExports =
      coreReExports.length === 0
        ? new Set()
        : focusedEntrypointValueExports(yield* fs.readFileString(path.join(workspaceRoot, CORE_WORKER_ENTRYPOINT)));
    const missingReExports = coreReExports.flatMap(({ input, name }) =>
      entrypointExports.has(name) ? [] : [`${input} re-exports ${name}`],
    );
    if (missingReExports.length > 0) {
      return yield* Effect.fail(
        failure(`The Outbox Worker Core entrypoint does not export: ${missingReExports.join('; ')}`),
      );
    }
    yield* assertOneClaimedStore(metafile, yield* fs.readFileString(path.join(runtimeDir, WORKER_ENTRY)));
    const externalImports = Object.values(metafile.outputs).flatMap((output) =>
      output.imports.filter((item) => item.external === true),
    );
    const defaultCatalog = yield* fs.readFileString(path.join(workspaceRoot, 'pnpm-workspace.yaml')).pipe(
      Effect.flatMap((source) =>
        Schema.decodeUnknownEffect(Schema.Struct({ catalog: Schema.Record(Schema.String, Schema.String) }))(
          parseYaml(source),
        ),
      ),
      Effect.map(({ catalog }) => catalog),
      Effect.cached,
    );
    for (const imported of externalImports) {
      yield* collectProductionDependency(imported.path, packages, dependencies, defaultCatalog);
    }
    yield* fs.copyFile(path.join(workspaceRoot, TOPOLOGY_PATH), path.join(runtimeDir, 'topology.json'));
    const artifactAppId = yield* Schema.decodeUnknownEffect(AppIdSchema)(appId);
    const artifactServiceId = yield* Schema.decodeUnknownEffect(ServiceIdSchema)(delivery.serviceId);
    const { inputs: sourceInputMetadata } = yield* Schema.decodeUnknownEffect(MetafileInputsSchema)(metafile);
    /** @type {string[]} */
    const sourceInputs = [];
    for (const sourceInput in sourceInputMetadata) {
      if (Object.hasOwn(sourceInputMetadata, sourceInput)) {
        sourceInputs.push(sourceInput);
      }
    }
    sourceInputs.sort();
    const artifactSource = yield* Schema.encodeEffect(WorkerArtifactSchema)({
      appId: artifactAppId,
      entry: WORKER_ENTRY,
      ownerBuildIdentities: [...markers.values()].map(({ identity }) => identity),
      schemaVersion: 4,
      serviceId: artifactServiceId,
      sourceInputs,
      sourceRevision: Option.some(artifactSourceRevision),
    });
    yield* fs.writeFileString(path.join(runtimeDir, 'worker-artifact.json'), `${artifactSource}\n`);
    return {
      dependencies,
      name: `${delivery.serviceId}-runtime`,
      private: true,
      scripts: { serve: `node ${WORKER_ENTRY}` },
      type: 'module',
    };
  });

/**
 * @param {MaterializeOptions} options Materialization identity and paths.
 * @returns {PromiseLike<{
 *   dependencies: Record<string, string>,
 *   name: string,
 *   private: boolean,
 *   scripts: { serve: string },
 *   type: string,
 * }>} Materialized runtime package manifest.
 */
export const materializeOutboxWorker = (options) => nodeRuntime.runPromise(materializeOutboxWorkerEffect(options));
