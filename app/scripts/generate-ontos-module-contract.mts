#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import {
  createUltramodernReleaseBuildMarker,
  resolveUltramodernSourceRevision,
} from '@modern-js/app-tools-extensions/release-identity';
import { Effect, Exit, FileSystem, ManagedRuntime, Option, Path, Predicate, Schema, Stream } from 'effect';
import { readAccessCatalogOwnerPins } from '../packages/core-runtime/src/access/catalog/approval.ts';
import { Command, Flag } from 'effect/cli';
import { HttpApi } from 'effect/http-api';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

import {
  ONTOS_MODULE_CONTRACT_MAX_BYTES,
  ONTOS_MODULE_CONTRACT_PATH,
  ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
  OntosDeploymentAppIdSchema,
  OntosModuleDeploymentContractSchema,
  OntosModuleIdSchema,
  canonicalOntosPublicApiKey,
  projectOntosStaffSearchRegistrations,
} from '../packages/core-runtime/src/modules/manifest.ts';
import { ONTOS_MODULE_MCP_TOOL_CATALOG_PATH } from '../packages/core-runtime/src/modules/mcp-contribution.ts';
import {
  extractOutboxDeliveryContracts,
  extractVerticalRuntimeSafeDescriptors,
} from '../packages/core-runtime/src/modules/runtime-registration.ts';
import { LEGAL_ENTITY_SCOPES } from '../packages/core-runtime/src/operations/legal-entity-scope.ts';
import { isReadRegistration } from '../packages/core-runtime/src/reads/definition.ts';
import type { OntosModuleManifest } from '../packages/core-runtime/src/modules/manifest.ts';
import type { VerticalRuntimeRegistration } from '../packages/core-runtime/src/modules/runtime-registration.ts';
import {
  MODULE_CONTRACT_GENERATOR_HEADER,
  readModuleRuntimeDeclarationEffect,
  MODULE_MANIFEST_ACTION_SLOT_END,
  MODULE_MANIFEST_ACTION_SLOT_START,
  MODULE_MANIFEST_IMPORT_SLOT_END,
  MODULE_MANIFEST_IMPORT_SLOT_START,
  MODULE_REGISTRATION_ACTION_SLOT_END,
  MODULE_REGISTRATION_ACTION_SLOT_START,
  MODULE_REGISTRATION_IMPORT_SLOT_END,
  MODULE_REGISTRATION_IMPORT_SLOT_START,
  MODULE_REGISTRATION_WORKER_SLOT_END,
  MODULE_REGISTRATION_WORKER_SLOT_START,
  ONTOS_MODULE_CONTRACT_PACKAGE_SCHEMA_VERSION,
  toCamelCase,
  toPascalCase,
} from './scaffolding/shared.mts';
import { readCompiledNodeDeliveryIdentity } from './ontos-shell-runtime-contract.ts';
import { deriveOntosMcpContribution } from './ontos-mcp-contribution.mts';

const MODULE_MANIFEST_FILE = 'vertical.manifest.ts';
const MODULE_REGISTRATION_FILE = 'vertical.registration.ts';

export const OntosModuleContractTargetSchema = Schema.Literals(['cloudflare-dist', 'dist']);
export type OntosModuleContractTarget = typeof OntosModuleContractTargetSchema.Type;

interface GenerateInput {
  readonly target: OntosModuleContractTarget;
  readonly vertical: string;
  readonly workspaceRoot?: string;
}

export interface DeriveOntosModuleContractInput {
  readonly vertical: string;
  readonly workspaceRoot?: string;
}

interface LoadedOwnerValues {
  readonly manifest: OntosModuleManifest;
  readonly registration: VerticalRuntimeRegistration;
}

export class OntosModuleContractGenerationError extends Schema.TaggedError<OntosModuleContractGenerationError>()(
  'OntosModuleContractGenerationError',
  {
    cause: Schema.optional(Schema.Defect()),
    message: Schema.String,
  },
) {}

const ModulePackageSchema = Schema.Struct({
  modernjs: Schema.optional(
    Schema.Struct({
      appId: Schema.optional(OntosDeploymentAppIdSchema),
      ontosModule: Schema.optional(
        Schema.Struct({
          moduleId: Schema.optional(OntosModuleIdSchema),
          schemaVersion: Schema.optional(Schema.Number),
        }),
      ),
    }),
  ),
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
});

const DeliveryUnitIdSchema = Schema.String.pipe(Schema.brand('DeliveryUnitId'), Schema.decodeTo(Schema.String));
const ReferenceTopologySchema = Schema.Struct({
  verticals: Schema.optional(
    Schema.Array(
      Schema.Struct({
        deliveryUnit: Schema.optional(
          Schema.Struct({ buildMarker: Schema.optional(Schema.String), unitId: Schema.optional(DeliveryUnitIdSchema) }),
        ),
        id: Schema.optional(Schema.String),
        moduleFederation: Schema.optional(Schema.Struct({ name: Schema.optional(Schema.String) })),
        package: Schema.optional(Schema.String),
        path: Schema.optional(Schema.String),
      }),
    ),
  ),
});

const isOntosModuleManifest = (cause: unknown): cause is OntosModuleManifest => Predicate.isObject(cause);
const isVerticalRuntimeRegistration = (cause: unknown): cause is VerticalRuntimeRegistration =>
  Predicate.isObject(cause);
const LoadedOwnerModuleSchema = Schema.Struct({
  manifest: Schema.declare(isOntosModuleManifest),
  registration: Schema.declare(isVerticalRuntimeRegistration),
});
const decodeLoadedOwnerModule = Schema.decodeUnknownPromise(LoadedOwnerModuleSchema);

const PackageJsonTextSchema = Schema.fromJsonString(ModulePackageSchema);
const ReferenceTopologyTextSchema = Schema.fromJsonString(ReferenceTopologySchema);
// Compact text: the Application Composition embeds every contract as a JSON string, so indentation doubled the
// snapshot every runtime reads.
const ContractJsonTextSchema = Schema.fromJsonString(OntosModuleDeploymentContractSchema);
const JsonDocumentTextSchema = Schema.fromJsonString(Schema.Unknown, {
  space: 2,
});
const JsonStringTextSchema = Schema.fromJsonString(Schema.String);
const ReadScopeSchema = Schema.Struct({ legalEntityScope: Schema.Literals(LEGAL_ENTITY_SCOPES) });

const canonicalSlugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const outputRootByTarget: Readonly<Record<OntosModuleContractTarget, string>> = Object.freeze({
  'cloudflare-dist': 'dist-cloudflare',
  dist: 'dist',
});

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const require = createRequire(import.meta.url);

const failure = (message: string, cause?: unknown): OntosModuleContractGenerationError =>
  new OntosModuleContractGenerationError({ cause, message });

const repositoryEsbuildPath = (): string => {
  const createEntry = require.resolve('@modern-js/ultramodern-create');
  return require.resolve('esbuild/bin/esbuild', {
    paths: [path.dirname(createEntry)],
  });
};

const sourceOnlyReactPackages = [
  // A directory, not index.ts: esbuild appends a subpath import such as `@app/admin-ui/visible-text` to an
  // alias target, so a file target resolves to `index.ts/visible-text` and the owner bundle fails to build.
  { entry: 'packages/admin-ui/src', name: '@app/admin-ui' },
] as const;

/**
 * Source-only React components that verticals export to other verticals. Their target is never named here: it is the
 * file the exporting package's own `exports` entry names, as the importing vertical resolves it, and only a vertical
 * that declares the package as a runtime dependency gets the alias. Those packages are already whole in its unit
 * identity (runtimeClosure of scripts/ci/unit-inputs.mts), so the exporting manifest read here is one of its inputs,
 * and a vertical without the dependency reads nothing of them: a path of another vertical named here made every unit's
 * identity hold that vertical and everything it imports. A declared package without the export fails the build.
 */
const sourceOnlyReactExports = [
  '@app/facility-operations/ui/record-discussion',
  '@app/tagging/components/tag-controls',
];

const RuntimeDependenciesSchema = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
);

/** The `--alias` arguments of the source-only exports a vertical can import, each resolved through its own export. */
export const sourceOnlyExportAliases = (
  verticalDirectory: string,
  specifiers: readonly string[] = sourceOnlyReactExports,
) =>
  Effect.gen(function* sourceOnlyExportAliasesEffect() {
    const fileSystem = yield* FileSystem.FileSystem;
    const platformPath = yield* Path.Path;
    const manifestPath = platformPath.join(verticalDirectory, 'package.json');
    const manifest = yield* fileSystem.readFileString(manifestPath).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(RuntimeDependenciesSchema)),
      Effect.mapError((cause) => failure(`unable to read the runtime dependencies of ${manifestPath}`, cause)),
    );
    const declared = new Set(
      [manifest.dependencies, manifest.peerDependencies, manifest.optionalDependencies].flatMap((entries) =>
        Object.keys(entries ?? {}),
      ),
    );
    const resolveFromVertical = createRequire(manifestPath);
    return yield* Effect.forEach(
      specifiers.filter((specifier) => declared.has(specifier.split('/').slice(0, 2).join('/'))),
      (specifier) =>
        Effect.try({
          catch: (cause) => failure(`${specifier} is not an export of the package ${manifestPath} depends on`, cause),
          try: () => `--alias:${specifier}=${resolveFromVertical.resolve(specifier)}`,
        }),
    );
  });

const assertPlainTarget = (value: string, label: string, pattern: RegExp) =>
  pattern.test(value) ? Effect.succeed(value) : Effect.fail(failure(`${label} must be one safe generated identifier`));

const assertOwnerSlots = (verticalDirectory: string) =>
  Effect.gen(function* assertOwnerSlotsEffect() {
    const fileSystem = yield* FileSystem.FileSystem;
    const platformPath = yield* Path.Path;
    const manifestPath = platformPath.join(verticalDirectory, MODULE_MANIFEST_FILE);
    const registrationPath = platformPath.join(verticalDirectory, MODULE_REGISTRATION_FILE);
    const [manifestContent, registrationContent] = yield* Effect.all([
      fileSystem.readFileString(manifestPath),
      fileSystem.readFileString(registrationPath),
    ]);
    const runtimeDeclaration = yield* readModuleRuntimeDeclarationEffect(
      verticalDirectory,
      platformPath.basename(verticalDirectory),
      manifestContent,
      registrationContent,
    ).pipe(Effect.mapError((cause) => failure('invalid shared owner declaration', cause)));
    const legacyOwners = [
      {
        path: platformPath.join(verticalDirectory, MODULE_MANIFEST_FILE),
        slots: [
          MODULE_MANIFEST_IMPORT_SLOT_START,
          MODULE_MANIFEST_IMPORT_SLOT_END,
          MODULE_MANIFEST_ACTION_SLOT_START,
          MODULE_MANIFEST_ACTION_SLOT_END,
        ],
      },
      {
        path: platformPath.join(verticalDirectory, MODULE_REGISTRATION_FILE),
        slots: [
          MODULE_REGISTRATION_IMPORT_SLOT_START,
          MODULE_REGISTRATION_IMPORT_SLOT_END,
          MODULE_REGISTRATION_ACTION_SLOT_START,
          MODULE_REGISTRATION_ACTION_SLOT_END,
          MODULE_REGISTRATION_WORKER_SLOT_START,
          MODULE_REGISTRATION_WORKER_SLOT_END,
        ],
      },
    ] as const;
    const owners =
      runtimeDeclaration === undefined
        ? legacyOwners
        : [
            {
              path: runtimeDeclaration.path,
              slots: [
                MODULE_MANIFEST_IMPORT_SLOT_START,
                MODULE_MANIFEST_IMPORT_SLOT_END,
                MODULE_MANIFEST_ACTION_SLOT_START,
                MODULE_MANIFEST_ACTION_SLOT_END,
                MODULE_REGISTRATION_IMPORT_SLOT_START,
                MODULE_REGISTRATION_IMPORT_SLOT_END,
                MODULE_REGISTRATION_WORKER_SLOT_START,
                MODULE_REGISTRATION_WORKER_SLOT_END,
              ],
            },
          ];
    const ownerContents = yield* Effect.forEach(
      owners,
      (owner) =>
        fileSystem.readFileString(owner.path).pipe(
          Effect.map((content) => ({ ...owner, content })),
          Effect.mapError((cause) => failure(`unable to read module contract owner ${owner.path}`, cause)),
        ),
      { concurrency: 'unbounded' },
    );
    for (const owner of ownerContents) {
      const { content } = owner;
      if (!content.startsWith(`${MODULE_CONTRACT_GENERATOR_HEADER}\n`)) {
        yield* failure(`module contract owner is missing its generated header: ${owner.path}`);
      }
      for (const slot of owner.slots) {
        if (!content.includes(slot) || content.indexOf(slot) !== content.lastIndexOf(slot)) {
          yield* failure(`module contract owner must contain exactly one ${slot} slot`);
        }
      }
    }
  });

const loadOwnerValues = (workspaceRoot: string, verticalDirectory: string, vertical: string) =>
  Effect.scoped(
    Effect.gen(function* loadOwnerValuesEffect() {
      const fileSystem = yield* FileSystem.FileSystem;
      const platformPath = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Generation may run beside source scanners. Keep executable bundles inside the existing artifact boundary,
      // while retaining the owning vertical's package/dependency resolution for external imports.
      const artifactDirectory = platformPath.join(verticalDirectory, '.codex', 'module-contract-bundles');
      yield* fileSystem
        .makeDirectory(artifactDirectory, { recursive: true })
        .pipe(Effect.mapError((cause) => failure('unable to create the module contract artifact directory', cause)));
      const temporaryDirectory = yield* fileSystem
        .makeTempDirectoryScoped({
          directory: artifactDirectory,
          prefix: '.ontos-contract-',
        })
        .pipe(Effect.mapError((cause) => failure('unable to create the module contract temporary directory', cause)));
      const entryPath = platformPath.join(temporaryDirectory, 'entry.mts');
      const bundlePath = platformPath.join(temporaryDirectory, 'bundle.mjs');
      const manifestPath = platformPath.join(verticalDirectory, MODULE_MANIFEST_FILE);
      const registrationPath = platformPath.join(verticalDirectory, MODULE_REGISTRATION_FILE);
      const prefix = toCamelCase(vertical);
      const encodedManifestPath = yield* Schema.encodeEffect(JsonStringTextSchema)(manifestPath).pipe(
        Effect.mapError((cause) => failure('unable to encode the manifest owner path', cause)),
      );
      const encodedRegistrationPath = yield* Schema.encodeEffect(JsonStringTextSchema)(registrationPath).pipe(
        Effect.mapError((cause) => failure('unable to encode the registration owner path', cause)),
      );
      const entry = `import { ${prefix}Manifest as manifest } from ${encodedManifestPath};\nimport { ${prefix}Registration as registration } from ${encodedRegistrationPath};\nexport { manifest, registration };\n`;
      yield* fileSystem
        .writeFileString(entryPath, entry)
        .pipe(Effect.mapError((cause) => failure('unable to write the module contract bundle entry', cause)));
      const esbuildPath = yield* Effect.try({
        catch: (cause) => failure('unable to resolve the repository esbuild executable', cause),
        try: repositoryEsbuildPath,
      });
      const exportAliases = yield* sourceOnlyExportAliases(verticalDirectory);
      const handle = yield* spawner
        .spawn(
          ChildProcess.make(
            esbuildPath,
            [
              entryPath,
              '--bundle',
              '--format=esm',
              '--platform=node',
              '--packages=external',
              // Source-only React workspace packages ship `.tsx`, which Node's ESM loader cannot import, so
              // they are bundled into the owner bundle instead of being left as external package imports.
              ...sourceOnlyReactPackages.map(
                (sourcePackage) =>
                  `--alias:${sourcePackage.name}=${platformPath.join(workspaceRoot, sourcePackage.entry)}`,
              ),
              ...exportAliases,
              `--outfile=${bundlePath}`,
            ],
            { cwd: workspaceRoot },
          ),
        )
        .pipe(Effect.mapError((cause) => failure('module contract owner bundle failed', cause)));
      const bundleOutput = yield* Stream.mkString(handle.all.pipe(Stream.decodeText())).pipe(
        Effect.mapError((cause) => failure('unable to collect module contract bundle output', cause)),
      );
      const bundleExitCode = yield* handle.exitCode.pipe(
        Effect.mapError((cause) => failure('unable to read module contract bundle exit code', cause)),
      );
      if (bundleExitCode !== ChildProcessSpawner.ExitCode(0)) {
        return yield* failure(`module contract owner bundle failed: ${bundleOutput.trim()}`);
      }
      return yield* Effect.tryPromise({
        catch: (cause) => failure('unable to import the bundled module contract owners', cause),
        try: async (): Promise<LoadedOwnerValues> =>
          await decodeLoadedOwnerModule(await import(`${pathToFileURL(bundlePath).href}?build=${randomUUID()}`)),
      });
    }),
  );

const componentExposes = (verticalDirectory: string) =>
  Effect.gen(function* componentExposesEffect() {
    const fileSystem = yield* FileSystem.FileSystem;
    const platformPath = yield* Path.Path;
    const configPath = platformPath.join(verticalDirectory, 'module-federation.config.ts');
    if (!(yield* fileSystem.exists(configPath))) {
      // API-only verticals intentionally do not ship a browser Module Federation config.
      // Their manifest must therefore contain no public components; callers still validate
      // every authored component against this empty exposure set below.
      return new Set<string>();
    }
    const config = yield* fileSystem
      .readFileString(platformPath.join(verticalDirectory, 'module-federation.config.ts'))
      .pipe(Effect.mapError((cause) => failure('unable to read the Module Federation configuration', cause)));
    const exposes = new Set<string>();
    const pattern = /['"](?<key>\.\/[A-Za-z][A-Za-z0-9._-]*(?:\/[A-Za-z][A-Za-z0-9._-]*)*)['"]\s*:\s*['"][^'"]+['"]/gu;
    for (const match of config.matchAll(pattern)) {
      const key = match.groups?.['key'];
      if (key !== undefined) {
        exposes.add(key);
      }
    }
    return exposes;
  });

const toKebab = (value: string): string =>
  value
    .replaceAll(/(?<lower>[a-z0-9])(?<upper>[A-Z])/gu, '$<lower>-$<upper>')
    .replaceAll('_', '-')
    .toLowerCase();

const sorted = <Value,>(values: readonly Value[], compare: (left: Value, right: Value) => number): readonly Value[] => {
  const result: Value[] = [];
  for (const value of values) {
    const insertionIndex = result.findIndex((existing) => compare(value, existing) < 0);
    if (insertionIndex === -1) {
      result.push(value);
    } else {
      result.splice(insertionIndex, 0, value);
    }
  }
  return result;
};

const deriveApiOperationKeys = (api: HttpApi.Top): readonly string[] =>
  sorted(
    Object.values(api.groups).flatMap((group) =>
      Object.values(group.endpoints).map((endpoint) =>
        group.topLevel ? endpoint.identifier : `${group.identifier}.${endpoint.identifier}`,
      ),
    ),
    (left, right) => left.localeCompare(right),
  );

/**
 * Demo divergence exception 8: a registered-workload call may only name a deployment of this topology. The workspace
 * check (`check-ontos-module-contracts`) also refuses a call its receiver does not declare.
 */
export const registeredWorkloadCallTopologyIssue = (
  calls: readonly { readonly audience: string }[],
  topologyAppIds: readonly string[],
): string | undefined => {
  const knownReceivers = new Set(topologyAppIds);
  const unknownReceiver = calls.find((call) => !knownReceivers.has(call.audience));
  return unknownReceiver === undefined
    ? undefined
    : `registered-workload call names ${unknownReceiver.audience}, which is not a topology deployment`;
};

const readRevision = (workspaceRoot: string) =>
  Effect.try({
    catch: (cause) => failure('unable to resolve the module release identity', cause),
    try: () => resolveUltramodernSourceRevision(workspaceRoot),
  });

// One read of the release inputs per composition, never a cache across builds or workspaces.
const readReleaseInputs = (workspaceRoot: string) =>
  Effect.gen(function* readReleaseInputsEffect() {
    const sourceRevision = yield* readRevision(workspaceRoot);
    const fileSystem = yield* FileSystem.FileSystem;
    const platformPath = yield* Path.Path;
    const topologySource = yield* fileSystem
      .readFileString(platformPath.join(workspaceRoot, 'topology/reference-topology.json'))
      .pipe(Effect.mapError((cause) => failure('unable to read the reference topology', cause)));
    const topology = yield* Schema.decodeUnknownEffect(ReferenceTopologyTextSchema)(topologySource).pipe(
      Effect.mapError((cause) => failure('reference topology is invalid', cause)),
    );
    const pin = yield* readAccessCatalogOwnerPins(workspaceRoot).pipe(
      Effect.mapError((cause) => failure('cannot pin the module access catalog', cause)),
    );
    return { pin, sourceRevision, topology, workspaceRoot };
  });

const deriveContract = (
  { pin, sourceRevision, topology, workspaceRoot }: Effect.Success<ReturnType<typeof readReleaseInputs>>,
  vertical: string,
  owner: LoadedOwnerValues,
) =>
  Effect.gen(function* deriveContractEffect() {
    const fileSystem = yield* FileSystem.FileSystem;
    const platformPath = yield* Path.Path;
    const verticalDirectory = platformPath.join(workspaceRoot, 'verticals', vertical);
    const packageJsonSource = yield* fileSystem
      .readFileString(platformPath.join(verticalDirectory, 'package.json'))
      .pipe(Effect.mapError((cause) => failure('unable to read the vertical package metadata', cause)));
    const packageJson = yield* Schema.decodeUnknownEffect(PackageJsonTextSchema)(packageJsonSource).pipe(
      Effect.mapError((cause) => failure('vertical package metadata is invalid', cause)),
    );
    const matchesOwnerModule = () =>
      packageJson.modernjs?.ontosModule?.moduleId === owner.manifest.module.id &&
      packageJson.modernjs.ontosModule.schemaVersion === ONTOS_MODULE_CONTRACT_PACKAGE_SCHEMA_VERSION;
    const validateDeploymentIdentity = Effect.gen(function* validateDeploymentIdentityEffect() {
      const appId = packageJson.modernjs?.appId;
      const topologyEntries = topology.verticals?.filter(
        (entry) => entry.id === appId && entry.package === packageJson.name && entry.path === `verticals/${vertical}`,
      );
      if (appId === undefined || topologyEntries?.length !== 1) {
        return yield* failure('vertical package and topology deployment identity do not match exactly');
      }
      if (!matchesOwnerModule()) {
        return yield* failure('generated package module marker does not match the owner manifest');
      }
      const [topologyEntry] = topologyEntries;
      if (topologyEntry === undefined) {
        return yield* failure('vertical package and topology deployment identity do not match exactly');
      }
      // Headless (api-only) units have no UI Module Federation boundary in UltraModern topology.
      const moduleFederationName = topologyEntry.moduleFederation?.name;

      return { appId, moduleFederationName, topologyEntry };
    });
    const { appId, moduleFederationName, topologyEntry } = yield* validateDeploymentIdentity;
    const exposes = yield* componentExposes(verticalDirectory);
    const validatePublicDescriptors = Effect.gen(function* validatePublicDescriptorsEffect() {
      const bindings = [
        ...owner.manifest.publicSurface.shellContributions.pages,
        ...owner.manifest.publicSurface.shellContributions.publicComponents,
      ];
      const components = [];
      for (const key of Object.keys(owner.manifest.publicSurface.components)) {
        const componentKey = `${owner.manifest.module.id}.${toKebab(key)}`;
        const selectors = new Set(
          bindings.flatMap((binding) => {
            const { expose } = binding;
            return binding.componentKey === componentKey ? [expose] : [];
          }),
        );
        if (selectors.size > 1) {
          return yield* failure(`public component ${key} has conflicting Shell Federation selectors`);
        }
        const [selector] = selectors;
        const expose = selector ?? `./${toPascalCase(key)}`;
        if (!exposes.has(expose)) {
          return yield* failure(`public component ${key} has no matching Module Federation exposure`);
        }
        if (moduleFederationName === undefined) {
          return yield* failure('vertical topology Module Federation boundary is missing');
        }
        components.push({ expose, key: componentKey, mfBoundaryId: moduleFederationName });
      }
      const safeRuntime = extractVerticalRuntimeSafeDescriptors(owner.registration);
      const manifestActionKeys = sorted(
        owner.manifest.publicSurface.actions.map(({ descriptor }) => descriptor.actionKey),
        (left, right) => left.localeCompare(right),
      );
      const runtimeActionKeys = safeRuntime.actions.map(({ actionKey }) => actionKey);
      if (
        manifestActionKeys.length !== runtimeActionKeys.length ||
        manifestActionKeys.some((actionKey, index) => actionKey !== runtimeActionKeys[index])
      ) {
        return yield* failure('manifest Actions and private runtime Action descriptors do not match');
      }

      return { components, safeRuntime };
    });
    const { components, safeRuntime } = yield* validatePublicDescriptors;
    const events = yield* Effect.forEach(
      owner.manifest.publicSurface.events,
      (event) =>
        Schema.encodeEffect(JsonDocumentTextSchema)(Schema.toJsonSchemaDocument(event.payloadSchema)).pipe(
          Effect.map((payloadDocument) => ({
            key: event.key,
            owningModuleId: event.owningModuleId,
            payloadContract: sha256(`${payloadDocument}\n`),
            referencesResourceTypes: event.referencesResourceTypes,
            tense: event.tense,
            visibility: event.visibility,
          })),
          Effect.mapError((cause) => failure(`unable to encode the ${event.key} event payload contract`, cause)),
        ),
      { concurrency: 'unbounded' },
    );
    const apiContracts = yield* Effect.forEach(Object.entries(owner.manifest.publicSurface.api), ([key, value]) => {
      if (!HttpApi.isHttpApi(value)) {
        return Effect.fail(failure(`public API ${key} is not an HttpApi`));
      }
      return Effect.succeed({
        key: canonicalOntosPublicApiKey(owner.manifest.module.id, key),
        operationKeys: deriveApiOperationKeys(value),
      });
    });
    const buildMarker = yield* Effect.try({
      catch: (cause) => failure('unable to resolve the module release identity', cause),
      try: () => {
        const generationBuildMarker =
          topologyEntry.deliveryUnit?.buildMarker ?? sha256(`${appId}:${packageJson.version ?? '0.0.0'}`).slice(0, 16);
        return sourceRevision === 'workspace'
          ? generationBuildMarker
          : createUltramodernReleaseBuildMarker({
              generationBuildMarker,
              sourceRevision,
              unitId: topologyEntry.deliveryUnit?.unitId ?? `app/${appId}`,
            });
      },
    });
    const mcp = yield* Effect.try({
      catch: (cause) => failure(Predicate.isError(cause) ? cause.message : 'MCP contribution is invalid', cause),
      try: () =>
        deriveOntosMcpContribution({
          actions: owner.manifest.publicSurface.actions,
          api: owner.manifest.publicSurface.api,
          appId,
          authored: owner.manifest.publicSurface.mcp,
          moduleId: owner.manifest.module.id,
        }),
    });
    const publicSurface = {
      actions: safeRuntime.actions,
      api: sorted(apiContracts, (left, right) => left.key.localeCompare(right.key)),
      businessPermissions: owner.manifest.publicSurface.businessPermissions ?? [],
      components: sorted(components, (left, right) => left.key.localeCompare(right.key)),
      events: sorted(events, (left, right) => left.key.localeCompare(right.key)),
      reports: owner.manifest.publicSurface.reports,
      resourceTypes: owner.manifest.publicSurface.resourceTypes,
      search: owner.manifest.publicSurface.search,
      shellContributions: owner.manifest.publicSurface.shellContributions,
    };
    if (owner.manifest.publicSurface.operationContracts !== undefined) {
      Object.assign(publicSurface, { operationContracts: safeRuntime.operationContracts });
    }
    // The deployment form: each list read resolved against its registered descriptor, never the authored read.
    const staffSearch = projectOntosStaffSearchRegistrations(owner.manifest);
    if (staffSearch !== undefined) {
      Object.assign(publicSurface, { staffSearch });
    }
    const manifest = {
      activation: owner.manifest.activation,
      module: owner.manifest.module,
      originatorActions: owner.manifest.originatorActions ?? [],
      publicSurface,
    };
    if (owner.manifest.executorEnrollments !== undefined) {
      Object.assign(manifest, { executorEnrollments: owner.manifest.executorEnrollments });
    }
    if (safeRuntime.requirements !== undefined) {
      Object.assign(manifest, { requirements: safeRuntime.requirements });
    }
    const { registeredWorkloadCalls } = owner.manifest;
    if (registeredWorkloadCalls !== undefined) {
      const topologyIssue = registeredWorkloadCallTopologyIssue(
        registeredWorkloadCalls,
        (topology.verticals ?? []).flatMap(({ id }) => (id === undefined ? [] : [id])),
      );
      if (topologyIssue !== undefined) {
        return yield* failure(topologyIssue);
      }
      Object.assign(manifest, { registeredWorkloadCalls });
    }
    const { systemWorkloads } = owner.manifest;
    if (systemWorkloads !== undefined) {
      Object.assign(manifest, { systemWorkloads: systemWorkloads.map(({ jobKey }) => jobKey) });
    }
    if (owner.manifest.internalWorkloads !== undefined) {
      Object.assign(manifest, { internalWorkloads: owner.manifest.internalWorkloads });
    }
    const { accessCatalogSha256 } = yield* pin(owner.manifest.module.id).pipe(
      Effect.mapError((cause) => failure('cannot pin the module access catalog', cause)),
    );
    const contract = {
      accessCatalogSha256,
      deployment: { appId, buildMarker },
      manifest,
      runtime: {
        outboxDeliveryContracts: extractOutboxDeliveryContracts(owner.registration),
        outboxSubscriptions: safeRuntime.outboxSubscriptions,
      },
      schemaVersion: ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
    } as const;
    if (owner.manifest.publicSurface.apiCookieTransport !== undefined) {
      Object.assign(contract.manifest.publicSurface, {
        apiCookieTransport: owner.manifest.publicSurface.apiCookieTransport,
      });
    }
    if (owner.manifest.publicSurface.externalIdentityProviders !== undefined) {
      Object.assign(contract.manifest.publicSurface, {
        externalIdentityProviders: owner.manifest.publicSurface.externalIdentityProviders,
      });
    }
    if (mcp !== undefined) {
      Object.assign(contract.manifest.publicSurface, { mcp: mcp.contribution });
    }
    const decoded = yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema, {
      onExcessProperty: 'error',
    })(contract).pipe(Effect.mapError((cause) => failure('derived OntOS module contract is invalid', cause)));
    return { contract: decoded, mcpToolCatalog: mcp?.toolCatalog, sourceRevision };
  });

/** The owner manifest and registration of one vertical, loaded once its generated owner slots are checked. */
const loadVerticalOwner = (input: DeriveOntosModuleContractInput) =>
  Effect.gen(function* loadVerticalOwnerProgram() {
    const platformPath = yield* Path.Path;
    const workspaceRoot = platformPath.resolve(input.workspaceRoot ?? platformPath.join(import.meta.dirname, '..'));
    const vertical = yield* assertPlainTarget(input.vertical, 'vertical', canonicalSlugPattern);
    const verticalDirectory = platformPath.join(workspaceRoot, 'verticals', vertical);
    yield* assertOwnerSlots(verticalDirectory);
    const owner = yield* loadOwnerValues(workspaceRoot, verticalDirectory, vertical);
    return { owner, vertical, workspaceRoot };
  });

/** The contract plus the exact text of the MCP tool catalog artifact it pins (when the module offers tools). */
export const deriveOntosModuleRelease = (input: DeriveOntosModuleContractInput) =>
  loadVerticalOwner(input).pipe(
    Effect.flatMap(({ owner, vertical, workspaceRoot }) =>
      readReleaseInputs(workspaceRoot).pipe(Effect.flatMap((inputs) => deriveContract(inputs, vertical, owner))),
    ),
  );

/**
 * The staff search registrations one module's contract publishes, derived from the same owner values as the contract
 * (`deriveOntosModuleRelease`), without a release identity: the input of the release step that provisions them.
 */
export const deriveOntosModuleStaffSearch = (input: DeriveOntosModuleContractInput) =>
  loadVerticalOwner(input).pipe(
    Effect.map(({ owner }) => ({
      manifest: {
        module: { id: owner.manifest.module.id },
        publicSurface: { staffSearch: projectOntosStaffSearchRegistrations(owner.manifest) },
      },
    })),
  );

/**
 * What a module declares about opening its records: its resource types (each with its record page), its Shell pages
 * and the resource types of the units staff search finds. Derived from the same owner values as the contract.
 */
export const deriveOntosModuleRecordPages = (input: DeriveOntosModuleContractInput) =>
  Effect.gen(function* deriveModuleRecordPagesProgram() {
    const platformPath = yield* Path.Path;
    const workspaceRoot = platformPath.resolve(input.workspaceRoot ?? platformPath.join(import.meta.dirname, '..'));
    const vertical = yield* assertPlainTarget(input.vertical, 'vertical', canonicalSlugPattern);
    const verticalDirectory = platformPath.join(workspaceRoot, 'verticals', vertical);
    const { manifest } = yield* loadOwnerValues(workspaceRoot, verticalDirectory, vertical);
    const { resourceTypes, shellContributions } = manifest.publicSurface;
    return {
      moduleId: manifest.module.id,
      pages: shellContributions.pages,
      recordViews: shellContributions.resourceDetails,
      resourceTypes,
      searchableUnits: (manifest.publicSurface.staffSearch ?? []).flatMap(({ declaration, unit }) =>
        declaration.searchable ? [unit.resourceType] : [],
      ),
    };
  });

export const deriveOntosModuleDeploymentContract = (input: DeriveOntosModuleContractInput) =>
  deriveOntosModuleRelease(input).pipe(Effect.map(({ contract }) => contract));

/** Derive a fixture's ordered contracts together. Never publish a mixed-revision batch. */
export const deriveOntosModuleDeploymentContracts = (verticals: readonly string[]) =>
  Effect.gen(function* deriveCompositionContracts() {
    const workspaceRoot = path.resolve(import.meta.dirname, '..');
    const inputs = yield* readReleaseInputs(workspaceRoot);
    const contracts = yield* Effect.forEach(
      verticals,
      (vertical) =>
        loadVerticalOwner({ vertical, workspaceRoot }).pipe(
          Effect.flatMap(({ owner, vertical: checked }) => deriveContract(inputs, checked, owner)),
          Effect.map(({ contract }) => contract),
        ),
      { concurrency: 3 },
    );
    if ((yield* readRevision(workspaceRoot)) !== inputs.sourceRevision) {
      return yield* failure('module source revision changed during composition derivation');
    }
    return contracts;
  });

/**
 * The scope each public Read of the module is published under: the `legalEntityScope` of the read registration its
 * public operation contract binds, loaded from the owner as its contract is. The deployment contract does not carry it
 * (`OntosOperationContractSchema` names no scope), so a caller that states a read's scope beside the installed
 * contracts compares it with this.
 */
export const deriveOntosModuleReadScopes = (input: DeriveOntosModuleContractInput) =>
  loadVerticalOwner(input).pipe(
    Effect.flatMap(({ owner }) =>
      Effect.forEach(
        (owner.manifest.publicSurface.operationContracts ?? []).flatMap(({ registration }) =>
          isReadRegistration(registration) ? [registration.descriptor] : [],
        ),
        // The opaque registration type names no scope; `defineRead` refused any descriptor without a valid one.
        (descriptor) =>
          Schema.decodeUnknownEffect(ReadScopeSchema)(descriptor).pipe(
            Effect.map(({ legalEntityScope }) => ({
              entrypointKey: descriptor.entrypoint.entrypointKey,
              legalEntityScope,
              moduleId: owner.manifest.module.id,
              schemaVersion: descriptor.schemaVersion,
            })),
            Effect.mapError((cause) =>
              failure(`public Read ${descriptor.readKey} states no legal entity scope`, cause),
            ),
          ),
      ),
    ),
  );

/** Derives and validates one contract without writing deployment output. */

export const generateOntosModuleContract = (input: GenerateInput) =>
  Effect.gen(function* generateContractProgram() {
    const fileSystem = yield* FileSystem.FileSystem;
    const platformPath = yield* Path.Path;
    const workspaceRoot = platformPath.resolve(input.workspaceRoot ?? platformPath.join(import.meta.dirname, '..'));
    const vertical = yield* assertPlainTarget(input.vertical, 'vertical', canonicalSlugPattern);
    const target = yield* Schema.decodeUnknownEffect(OntosModuleContractTargetSchema)(input.target).pipe(
      Effect.mapError(() => failure('target must be dist or cloudflare-dist')),
    );
    const verticalDirectory = platformPath.join(workspaceRoot, 'verticals', vertical);
    const derived = yield* deriveOntosModuleRelease({ vertical, workspaceRoot });
    const compiled =
      target === 'dist' && derived.sourceRevision === 'workspace'
        ? yield* readCompiledNodeDeliveryIdentity(verticalDirectory, derived.contract.deployment.appId)
        : Option.none();
    const contract =
      Option.isSome(compiled) && compiled.value.sourceRevision === 'workspace'
        ? {
            ...derived.contract,
            deployment: { ...derived.contract.deployment, buildMarker: compiled.value.buildMarker },
          }
        : derived.contract;
    const { mcpToolCatalog } = derived;
    const encodedContract = yield* Schema.encodeEffect(ContractJsonTextSchema)(contract).pipe(
      Effect.mapError((cause) => failure('unable to encode the OntOS module contract', cause)),
    );
    const content = `${encodedContract}\n`;
    const bytes = Buffer.byteLength(content);
    if (bytes > ONTOS_MODULE_CONTRACT_MAX_BYTES) {
      return yield* failure('generated OntOS module contract exceeds the 1 MiB deployment limit');
    }
    const publicDirectory = platformPath.join(verticalDirectory, outputRootByTarget[target], 'public');
    // The tool catalog is written before the contract that pins it, so a served contract never names a missing one.
    const artifacts = [
      ...(mcpToolCatalog === undefined
        ? []
        : [{ content: mcpToolCatalog, path: ONTOS_MODULE_MCP_TOOL_CATALOG_PATH, what: 'MCP tool catalog' }]),
      { content, path: ONTOS_MODULE_CONTRACT_PATH, what: 'module contract' },
    ];
    for (const artifact of artifacts) {
      const outputPath = platformPath.join(publicDirectory, artifact.path.slice(1));
      yield* fileSystem
        .makeDirectory(platformPath.dirname(outputPath), { recursive: true })
        .pipe(Effect.mapError((cause) => failure(`unable to create the ${artifact.what} output directory`, cause)));
      const temporaryPath = `${outputPath}.tmp-${randomUUID()}`;
      yield* fileSystem
        .writeFileString(temporaryPath, artifact.content)
        .pipe(Effect.mapError((cause) => failure(`unable to write the temporary ${artifact.what}`, cause)));
      yield* fileSystem
        .rename(temporaryPath, outputPath)
        .pipe(Effect.mapError((cause) => failure(`unable to publish the generated ${artifact.what}`, cause)));
    }
    if (mcpToolCatalog === undefined) {
      // A module that stopped offering tools must not keep serving the catalog of an earlier release.
      yield* fileSystem
        .remove(platformPath.join(publicDirectory, ONTOS_MODULE_MCP_TOOL_CATALOG_PATH.slice(1)), { force: true })
        .pipe(Effect.mapError((cause) => failure('unable to remove the previous MCP tool catalog', cause)));
    }
    const etag = `"${sha256(content)}"`;
    const headers = artifacts
      .map(
        (artifact) =>
          `${artifact.path}\n  Cache-Control: no-cache\n  Content-Type: application/json\n  ETag: "${sha256(artifact.content)}"\n`,
      )
      .join('');
    yield* fileSystem
      .writeFileString(platformPath.join(publicDirectory, '_headers'), headers)
      .pipe(Effect.mapError((cause) => failure('unable to write the module contract response headers', cause)));
    return { bytes, etag, path: platformPath.join(publicDirectory, ONTOS_MODULE_CONTRACT_PATH.slice(1)) };
  });

const verticalFlag = Flag.String('vertical');
const targetFlag = Flag.Literals('target', ['cloudflare-dist', 'dist']);
const cli = Command.make(
  'generate-ontos-module-contract',
  { target: targetFlag, vertical: verticalFlag },
  ({ target, vertical }) =>
    generateOntosModuleContract({ target, vertical }).pipe(
      Effect.flatMap((result) =>
        Effect.logInfo(`Generated ${result.path} (${result.bytes} bytes, ETag ${result.etag})`),
      ),
    ),
);

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const moduleContractRuntime = ManagedRuntime.make(NodeServices.layer);
  const exit = await moduleContractRuntime.runPromiseExit(
    Command.run({ version: '1.0.0' })(cli).pipe(Effect.tapError((error) => Effect.logError(error))),
  );
  if (Exit.isFailure(exit)) {
    process.exitCode = 1;
  }
}
