import workspacePackage from '../../../package.json' with { type: 'json' };
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSync } from 'oxc-parser';
import type { Program, ObjectExpression, Span } from 'oxc-parser';

import { NodeServices } from '@effect/platform-node';
import { Cause, Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { hasValidGovernedHttpCompositionRoot } from '../../generated-governed-http-boundary.mts';
import { privateOwnerImportViolation } from '../../ultramodern-api-boundary-rules.mts';
import { runScaffoldEffect } from '../cli.mts';
import { asJsonObject, bindSharedRuntimeWorkerEntry, readModuleRuntimeDeclarationEffect } from '../shared.mts';
import type { JsonObject, JsonValue } from '../shared.mts';
// Match the native module identity used by the generated fixture's owner bundle.
import { snapshotTree, write } from './fixture-files.mts';
import { linkFixtureDependencies, withCreatedFixture } from './fixture-ownership.mts';

const EXPECTED_CHECKER_ERROR = 'Expected the genuine module-contract checker error';
const OWNER_MODULE_REFERENCE = 'id: ownerModuleKey';
const RUNTIME_MANIFEST_DECLARATION = 'export const propertyRegistryRuntimeManifest';
const OUTBOX_MESSAGE_COMMAND = 'outbox-message';
const MODULE_REGISTRATION_FILE = 'vertical.registration.ts';
const RECORD_CHANGE_ACTION = 'record-change';
const LEGAL_ENTITY_SCOPE_FLAG = '--legal-entity-scope';
const DOCUMENTS_CHANGED_TOPIC = 'documents.center.changed';
const PRODUCER_FLAG = '--producer';
const OUTBOX_WORKER_COMMAND = 'outbox-worker';
const RUNTIME_DECLARATION_FILE = 'vertical.runtime-declaration.ts';
const MODULE_MANIFEST_FILE = 'vertical.manifest.ts';

const { checkOntosModuleContracts, OntosModuleContractCheckError, walkSourceFiles } = await import(
  /* webpackIgnore: true */
  '../../check-ontos-module-contracts.mts'
);
const { generateOntosModuleContract } = await import(
  /* webpackIgnore: true */
  '../../generate-ontos-module-contract.mts'
);

const expectFailure = <A, E, R>(self: Effect.Effect<A, E, R>, check: (cause: unknown) => void) =>
  Effect.matchCauseEffect(self, {
    onFailure: (cause) => Effect.sync(() => check(Cause.squash(cause))),
    onSuccess: () =>
      Effect.sync(() => {
        throw new Error('Expected operation to fail');
      }),
  });

const APP_ID = 'property-registry';
const AUTHORIZATION_FLAG = '--authorization';
const CUSTOM_FEDERATION_EXPOSE = './cards/UnitCard.v2';
const DOCUMENTS_APP_ID = 'documents-center';
const DOCUMENTS_MODULE_ID = 'documents.center';
const MODULE_CONTRACT_COMMAND = 'module-contract';
const MODULE_API_COMMAND = 'module-api';
const MODULE_ID = 'property.registry';
const PROPERTY_MANIFEST_PATH = 'verticals/property-registry/vertical.manifest.ts';
const PROPERTY_PACKAGE_PATH = 'verticals/property-registry/package.json';
const PROPERTY_API_PATH = 'verticals/property-registry/shared/api.ts';
const PROPERTY_RUNTIME_PATH = 'verticals/property-registry/api/index.ts';
const VERTICAL_FLAG = '--vertical';
const BROWSER_ROLE = 'module-federation-remote';
const PROPERTY_PACKAGE_NAME = '@app/property-registry';
const TOPOLOGY_PATH = 'topology/reference-topology.json';
const PROPERTY_BUILD_MARKER = 'property-build';
const PROPERTY_DIRECTORY = 'verticals/property-registry';
const DOCUMENTS_DIRECTORY = 'verticals/documents-center';

const AppIdSchema = Schema.String.pipe(Schema.brand('AppId'));
const ModuleIdSchema = Schema.String.pipe(Schema.brand('ModuleId'));
const MfBoundaryIdSchema = Schema.String.pipe(Schema.brand('MfBoundaryId'));
const OperationKeySchema = Schema.String.pipe(Schema.brand('OperationKey'));
const PublicApiKeySchema = Schema.String.pipe(Schema.brand('PublicApiKey'));
const EntrypointKeySchema = Schema.String.pipe(Schema.brand('EntrypointKey'));
const StringRecordSchema = Schema.Record(Schema.String, Schema.String);
// The package document is rewritten by the tests, so undeclared owner fields must round-trip.
const JsonRestSchema = [Schema.Record(Schema.String, Schema.Json)] as const;
const ModulePackageSchema = Schema.StructWithRest(
  Schema.Struct({
    dependencies: StringRecordSchema,
    exports: StringRecordSchema,
    modernjs: Schema.StructWithRest(
      Schema.Struct({
        ontosModule: Schema.StructWithRest(
          Schema.Struct({
            contractPath: Schema.String,
            manifest: Schema.String,
            moduleId: ModuleIdSchema,
            registration: Schema.String,
            schemaVersion: Schema.Number,
          }),
          JsonRestSchema,
        ),
      }),
      JsonRestSchema,
    ),
    scripts: StringRecordSchema,
  }),
  JsonRestSchema,
);
const ModuleTsconfigSchema = Schema.Struct({
  include: Schema.Array(Schema.String),
});
const ModuleContractDocumentSchema = Schema.Struct({
  accessCatalogSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  deployment: Schema.Struct({ appId: AppIdSchema }),
  manifest: Schema.Struct({
    module: Schema.Struct({ id: ModuleIdSchema }),
    publicSurface: Schema.Struct({
      api: Schema.Array(Schema.Struct({ operationKeys: Schema.Array(OperationKeySchema) })),
      components: Schema.Array(
        Schema.Struct({ expose: Schema.String, key: Schema.String, mfBoundaryId: MfBoundaryIdSchema }),
      ),
    }),
  }),
  schemaVersion: Schema.String,
});
const VersionedOperationDocumentSchema = Schema.Struct({
  manifest: Schema.Struct({
    publicSurface: Schema.Struct({
      operationContracts: Schema.Array(
        Schema.Struct({
          apiKey: PublicApiKeySchema,
          entrypoint: Schema.Struct({ entrypointKey: EntrypointKeySchema }),
          operationKey: OperationKeySchema,
          schemaVersion: Schema.String,
        }),
      ),
    }),
    requirements: Schema.Struct({ schemaVersion: Schema.String }),
  }),
});
const decodeModulePackage = (source: string) => Schema.decodeUnknownEffect(ModulePackageSchema)(JSON.parse(source));
const decodeModuleContract = (source: string) =>
  Schema.decodeUnknownEffect(ModuleContractDocumentSchema)(JSON.parse(source));

const appRoot = path.resolve(import.meta.dirname, '..', '..', '..');
const json = (value: JsonValue): string => `${JSON.stringify(value, null, 2)}\n`;

const writePinnedEffectApi = (root: string, slug: string) =>
  Effect.gen(function* mergedScenario1() {
    yield* write(
      root,
      `verticals/${slug}/shared/api.ts`,
      `import { HttpApi, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
export const fixtureApi = HttpApi.make('FixtureApi').add(HttpApiGroup.make('fixture'));
`,
    );
    yield* write(
      root,
      `verticals/${slug}/api/index.ts`,
      `import { defineEffectBff, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectRuntimeLayer } from '@modern-js/bff-effect/effect-edge';
import { fixtureApi } from '../shared/api.ts';

const fixtureLayer = HttpApiBuilder.group(fixtureApi, 'fixture', handlers => handlers);
const layer = HttpApiBuilder.layer(fixtureApi).pipe(
  Layer.provide(fixtureLayer),
) satisfies EffectRuntimeLayer;
export default defineEffectBff({ api: fixtureApi, layer });
`,
    );
  });

const createFixture = (apiOnly = false) =>
  Effect.gen(function* mergedScenario2() {
    const root = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-module-contract-')));
    yield* write(root, 'package.json', json({ name: 'fixture', private: true, type: 'module' }));
    yield* write(
      root,
      'topology/authorization-catalog.json',
      json({
        declaredWorkloadKeys: [],
        modules: [MODULE_ID, DOCUMENTS_MODULE_ID].map((moduleId) => ({ descriptors: [], moduleId })),
        schemaVersion: 2,
      }),
    );
    yield* write(
      root,
      PROPERTY_PACKAGE_PATH,
      json({
        dependencies: { zeta: '1.0.0' },
        exports: { '.': './src/index.ts' },
        modernjs: {
          apiRuntime: 'effect',
          appId: APP_ID,
          preset: 'presetUltramodern',
          role: apiOnly ? 'api-only' : BROWSER_ROLE,
          topology: '../../topology/reference-topology.json',
        },
        name: PROPERTY_PACKAGE_NAME,
        private: true,
        scripts: {
          build: 'modern build --deploy-target node && modern deploy --skip-build --deploy-target node',
          existing: 'preserve-me',
        },
        type: 'module',
        version: '0.1.0',
      }),
    );
    yield* write(
      root,
      'verticals/property-registry/tsconfig.json',
      json({
        compilerOptions: { composite: true },
        include: ['src', 'shared'],
        references: [],
      }),
    );
    if (!apiOnly) {
      yield* write(
        root,
        'verticals/property-registry/module-federation.config.ts',
        `export default { exposes: {} };\n`,
      );
    }
    yield* write(
      root,
      'verticals/documents-center/package.json',
      json({
        dependencies: {},
        modernjs: {
          appId: DOCUMENTS_APP_ID,
          role: BROWSER_ROLE,
          topology: '../../topology/reference-topology.json',
        },
        name: '@app/documents-center',
        private: true,
        scripts: {
          build: 'modern build --deploy-target node',
        },
        type: 'module',
        version: '0.1.0',
      }),
    );
    yield* write(
      root,
      'verticals/documents-center/tsconfig.json',
      json({
        compilerOptions: { composite: true },
        include: ['src'],
        references: [],
      }),
    );
    yield* write(root, 'verticals/documents-center/module-federation.config.ts', 'export default {};\n');
    yield* Effect.all([writePinnedEffectApi(root, APP_ID), writePinnedEffectApi(root, DOCUMENTS_APP_ID)], {
      concurrency: 'unbounded',
    });
    yield* write(
      root,
      TOPOLOGY_PATH,
      json({
        schemaVersion: 1,
        verticals: [
          {
            deliveryUnit: { buildMarker: PROPERTY_BUILD_MARKER },
            domain: 'property',
            id: APP_ID,
            kind: 'vertical',
            ...(apiOnly
              ? { renderer: 'none', surfaceProfile: 'api-only' }
              : { moduleFederation: { name: 'verticalPropertyRegistry', role: 'remote' } }),
            package: PROPERTY_PACKAGE_NAME,
            path: PROPERTY_DIRECTORY,
          },
          {
            deliveryUnit: { buildMarker: 'documents-build' },
            domain: 'documents',
            id: DOCUMENTS_APP_ID,
            kind: 'vertical',
            moduleFederation: {
              name: 'verticalDocumentsCenter',
              role: 'remote',
            },
            package: '@app/documents-center',
            path: DOCUMENTS_DIRECTORY,
          },
        ],
      }),
    );
    yield* write(
      root,
      'topology/local-overlays/development.json',
      json({
        environment: 'development',
        ontosModuleManifests: Object.fromEntries([
          [DOCUMENTS_APP_ID, 'http://localhost:4102/.well-known/ontos-module-manifest.json'],
          [APP_ID, 'http://localhost:4101/.well-known/ontos-module-manifest.json'],
        ]),
        schemaVersion: 1,
      }),
    );
    yield* linkFixtureDependencies(root, appRoot, {
      '@app/core-runtime': 'packages/core-runtime',
      effect: 'node_modules/effect',
    });
    return root;
  });

const withFixture = withCreatedFixture(createFixture());

const scaffold = Effect.fn(function* scenario4(root: string, vertical = APP_ID, module = MODULE_ID) {
  return yield* runScaffoldEffect(MODULE_CONTRACT_COMMAND, [VERTICAL_FLAG, vertical, '--module', module], {
    workspaceRoot: root,
  });
});

const sourceSpan = (node: Span, source: string): string => source.slice(node.start, node.end);
const fixtureDeclaration = (source: Program, name: string) => {
  const statement = source.body.find(
    (candidate) =>
      candidate.type === 'ExportNamedDeclaration' &&
      candidate.declaration?.type === 'VariableDeclaration' &&
      candidate.declaration.declarations.some((value) => value.id.type === 'Identifier' && value.id.name === name),
  );
  if (statement?.type !== 'ExportNamedDeclaration' || statement.declaration?.type !== 'VariableDeclaration') {
    throw new Error(`Missing genuine fixture declaration ${name}`);
  }
  const initializer = statement.declaration.declarations[0]?.init;
  const argument = initializer?.type === 'CallExpression' ? initializer.arguments[0] : undefined;
  if (argument?.type !== 'ObjectExpression') {
    throw new Error(`Invalid fixture declaration ${name}`);
  }
  return { argument, statement };
};
const fixtureMember = (object: ObjectExpression, key: string) => {
  const property = object.properties.find(
    (candidate) => candidate.type === 'Property' && candidate.key.type === 'Identifier' && candidate.key.name === key,
  );
  if (property?.type !== 'Property') {
    throw new Error(`Missing fixture member ${key}`);
  }
  return property;
};
const splitFixtureOwner = Effect.fn('ModuleContractTest.splitOwner')(function* splitFixtureOwner(root: string) {
  const manifestPath = path.join(root, PROPERTY_MANIFEST_PATH);
  const registrationPath = path.join(root, PROPERTY_DIRECTORY, MODULE_REGISTRATION_FILE);
  const manifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
  const registration = yield* Effect.promise(() => readFile(registrationPath, 'utf-8'));
  const manifestAst = parseSync('manifest.ts', manifest, { astType: 'ts', lang: 'ts', sourceType: 'module' }).program;
  const registrationAst = parseSync('registration.ts', registration, {
    astType: 'ts',
    lang: 'ts',
    sourceType: 'module',
  }).program;
  const oldManifest = fixtureDeclaration(manifestAst, 'propertyRegistryManifest');
  const oldRegistration = fixtureDeclaration(registrationAst, 'propertyRegistryRegistration');
  const surface = fixtureMember(oldManifest.argument, 'publicSurface').value;
  if (surface.type !== 'ObjectExpression') {
    return yield* Effect.die('Fixture public surface must remain an actual authored object');
  }
  const prefix = manifest.slice(0, oldManifest.statement.start);
  const backendPrefix = prefix.replace('defineOntosModuleManifest,', 'defineVerticalRuntimeRegistration,');
  const commonKeys = ['actions', 'api', 'operationContracts', 'shellContributions'];
  const common = commonKeys.map((key) => sourceSpan(fixtureMember(surface, key), manifest)).join(',\n');
  const ui = surface.properties
    .filter(
      (property) =>
        property.type !== 'Property' || property.key.type !== 'Identifier' || !commonKeys.includes(property.key.name),
    )
    .map((property) => sourceSpan(property, manifest))
    .join(',\n');
  const workerImports = registration
    .split('\n')
    .filter((line) => line.startsWith('import ') && line.includes("from './src/workers/"));
  const optionalRequirements = oldManifest.argument.properties
    .filter(
      (property) =>
        property.type === 'Property' && property.key.type === 'Identifier' && property.key.name === 'requirements',
    )
    .map((property) => `${sourceSpan(property, manifest)},`)
    .join('\n');
  const backend = `${backendPrefix}import type { VerticalRuntimeRegistrationInput } from '@app/core-runtime';
// <generated-module-registration-imports>
${workerImports.join('\n')}
// </generated-module-registration-imports>
export const propertyRegistryRuntimeManifest: VerticalRuntimeRegistrationInput['manifest'] = {
${sourceSpan(fixtureMember(oldManifest.argument, 'module'), manifest)},
${optionalRequirements}
publicSurface: { ${common} },
};
export const propertyRegistryRuntimeDeclaration: VerticalRuntimeRegistrationInput = {
actions: propertyRegistryRuntimeManifest.publicSurface.actions,
manifest: propertyRegistryRuntimeManifest,
${sourceSpan(fixtureMember(oldRegistration.argument, 'outboxWorkers'), registration)},
${sourceSpan(fixtureMember(oldRegistration.argument, 'reads'), registration)},
};
export const propertyRegistryBackendRegistration = defineVerticalRuntimeRegistration(propertyRegistryRuntimeDeclaration);
`;
  const header =
    '// @generated by OntOS Codesmith Module Contract v1\n// @ontos-deployment-app-id property-registry\n// @ontos-module-id property.registry\n';
  const fullManifest = `${header}import { defineOntosModuleManifest } from '@app/core-runtime';
// <generated-module-manifest-imports>
// </generated-module-manifest-imports>
import { propertyRegistryRuntimeManifest } from './vertical.runtime-declaration.ts';
export const propertyRegistryManifest = defineOntosModuleManifest({
...propertyRegistryRuntimeManifest,
${sourceSpan(fixtureMember(oldManifest.argument, 'activation'), manifest)},
publicSurface: { ...propertyRegistryRuntimeManifest.publicSurface, ${ui} },
});
`;
  const fullRegistration = `${header}import { defineVerticalRuntimeRegistration } from '@app/core-runtime';
import { propertyRegistryManifest } from './vertical.manifest.ts';
import { propertyRegistryRuntimeDeclaration } from './vertical.runtime-declaration.ts';
export const propertyRegistryRegistration = defineVerticalRuntimeRegistration({
...propertyRegistryRuntimeDeclaration,
${sourceSpan(fixtureMember(oldRegistration.argument, 'entrypoints'), registration)},
manifest: propertyRegistryManifest,
});
`;
  yield* write(root, `${PROPERTY_DIRECTORY}/vertical.runtime-declaration.ts`, backend);
  yield* write(root, PROPERTY_MANIFEST_PATH, fullManifest);
  yield* write(root, `${PROPERTY_DIRECTORY}/vertical.registration.ts`, fullRegistration);
  return { backend, fullManifest, fullRegistration };
});

const requireModuleContract = Effect.fn(function* scenario6() {
  yield* withFixture(
    Effect.fn(function* scenario7(root) {
      const commands = [
        [
          'action',
          [
            VERTICAL_FLAG,
            APP_ID,
            '--action',
            'create-property',
            LEGAL_ENTITY_SCOPE_FLAG,
            'optional',
            AUTHORIZATION_FLAG,
            'protected',
          ],
        ],
        ['microvertical-action-boundary', [VERTICAL_FLAG, APP_ID]],
        ['microvertical-page', [VERTICAL_FLAG, APP_ID, '--page', 'properties', AUTHORIZATION_FLAG, 'protected']],
        ['outbox-message', [VERTICAL_FLAG, APP_ID, '--action', 'create-property', '--topic', 'property.created']],
        [
          OUTBOX_WORKER_COMMAND,
          [
            VERTICAL_FLAG,
            APP_ID,
            '--worker',
            'property-projector',
            PRODUCER_FLAG,
            DOCUMENTS_APP_ID,
            '--topic',
            'document.created',
            AUTHORIZATION_FLAG,
            'owner_local_background',
          ],
        ],
        ['policy', ['--scope', 'microvertical', VERTICAL_FLAG, APP_ID, '--policy', 'property-visible']],
      ] as const;
      yield* Effect.all(
        commands.map(
          Effect.fn(function* scenario8([command, flags]) {
            return yield* expectFailure(runScaffoldEffect(command, flags, { workspaceRoot: root }), (error) =>
              expect(String(error)).toMatch(/requires scaffold:module-contract/u),
            );
          }),
        ),
        { concurrency: 'unbounded' },
      );
    }),
  );
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'emits identical actual owner contracts across the shared backend split and routes new operations once',
    Effect.fn(function* sharedOwnerEmission() {
      yield* withFixture(
        Effect.fn(function* verifySharedOwner(root) {
          yield* scaffold(root);
          yield* linkFixtureDependencies(root, appRoot, { '@app/shared-contracts': 'packages/shared-contracts' });
          const apiFlags = [VERTICAL_FLAG, APP_ID, '--name', 'current-details', AUTHORIZATION_FLAG, 'protected'];
          yield* runScaffoldEffect(MODULE_API_COMMAND, apiFlags, { workspaceRoot: root });
          const actionFlags = [
            VERTICAL_FLAG,
            APP_ID,
            '--action',
            RECORD_CHANGE_ACTION,
            LEGAL_ENTITY_SCOPE_FLAG,
            'optional',
            AUTHORIZATION_FLAG,
            'protected',
          ];
          yield* runScaffoldEffect('action', actionFlags, { workspaceRoot: root });
          const producerPackagePath = path.join(root, DOCUMENTS_DIRECTORY, 'package.json');
          const producerPackage = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
          )(yield* Effect.promise(() => readFile(producerPackagePath, 'utf-8')));
          yield* Effect.promise(() =>
            writeFile(producerPackagePath, JSON.stringify({ ...producerPackage, exports: {} }, null, 2)),
          );
          yield* scaffold(root, DOCUMENTS_APP_ID, DOCUMENTS_MODULE_ID);
          yield* runScaffoldEffect('action', [VERTICAL_FLAG, DOCUMENTS_APP_ID, ...actionFlags.slice(2)], {
            workspaceRoot: root,
          });
          yield* runScaffoldEffect(
            OUTBOX_MESSAGE_COMMAND,
            [VERTICAL_FLAG, DOCUMENTS_APP_ID, '--action', RECORD_CHANGE_ACTION, '--topic', DOCUMENTS_CHANGED_TOPIC],
            { workspaceRoot: root },
          );
          const workerFlags = [
            VERTICAL_FLAG,
            APP_ID,
            '--worker',
            'observe-document-change',
            PRODUCER_FLAG,
            DOCUMENTS_APP_ID,
            '--topic',
            DOCUMENTS_CHANGED_TOPIC,
            AUTHORIZATION_FLAG,
            'owner_local_background',
          ];
          yield* runScaffoldEffect(OUTBOX_WORKER_COMMAND, workerFlags, { workspaceRoot: root });
          yield* linkFixtureDependencies(root, root, { '@app/documents-center': DOCUMENTS_DIRECTORY });
          const authoredManifest = yield* Effect.promise(() =>
            readFile(path.join(root, PROPERTY_MANIFEST_PATH), 'utf-8'),
          );
          const authoredProgram = parseSync('manifest.ts', authoredManifest, {
            astType: 'ts',
            lang: 'ts',
            sourceType: 'module',
          }).program;
          const requirementsMember = fixtureMember(
            fixtureDeclaration(authoredProgram, 'propertyRegistryManifest').argument,
            'requirements',
          );
          const requirements = `requirements: {
          schemaVersion: '1', intrinsic: [], coreCapabilities: [{ id: 'ontos.module-dependency-contracts', version: '1' }],
          operations: [{ key: 'property.registry.requirement.current-details', entrypointKey: recordChangeAction.descriptor.entrypoint.entrypointKey, condition: 'property.registry.condition.current-owner', evidence: ['property.registry.evidence.current-owner'], provider: { moduleId: 'property.registry', entrypointKey: 'property.registry.api.current-details', schemaVersion: '1' } }],
        }`;
          yield* Effect.promise(() =>
            writeFile(
              path.join(root, PROPERTY_MANIFEST_PATH),
              `${authoredManifest.slice(0, requirementsMember.start)}${requirements}${authoredManifest.slice(requirementsMember.end)}`,
            ),
          );
          const before = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: APP_ID,
            workspaceRoot: root,
          });
          const originalDocument = yield* Effect.promise(() => readFile(before.path, 'utf-8'));
          const split = yield* splitFixtureOwner(root);
          const after = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: APP_ID,
            workspaceRoot: root,
          });
          expect(yield* Effect.promise(() => readFile(after.path, 'utf-8'))).toBe(originalDocument);
          const constantOwner = split.backend
            .replace(`id: '${MODULE_ID}'`, OWNER_MODULE_REFERENCE)
            .replace(
              RUNTIME_MANIFEST_DECLARATION,
              `const ownerModuleKey = '${MODULE_ID}';\nexport const propertyRegistryRuntimeManifest`,
            )
            .replace('// <generated-module-shell-components>', '')
            .replace('// </generated-module-shell-components>', '')
            .replace('// <generated-module-shell-reports>', '')
            .replace('// </generated-module-shell-reports>', '');
          expect(constantOwner).not.toBe(split.backend);
          yield* Effect.promise(() =>
            writeFile(path.join(root, PROPERTY_DIRECTORY, RUNTIME_DECLARATION_FILE), constantOwner),
          );
          const constantEmission = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: APP_ID,
            workspaceRoot: root,
          });
          expect(yield* Effect.promise(() => readFile(constantEmission.path, 'utf-8'))).toBe(originalDocument);
          yield* runScaffoldEffect(
            'action',
            [VERTICAL_FLAG, APP_ID, '--action', 'record-summary', ...actionFlags.slice(4)],
            { workspaceRoot: root },
          );
          yield* runScaffoldEffect(
            OUTBOX_WORKER_COMMAND,
            [VERTICAL_FLAG, APP_ID, '--worker', 'observe-document-summary', ...workerFlags.slice(4)],
            { workspaceRoot: root },
          );
          const workerEntry = yield* Effect.promise(() =>
            readFile(path.join(root, PROPERTY_DIRECTORY, 'src/worker-host/entry.ts'), 'utf-8'),
          );
          expect(workerEntry.startsWith('// @generated by scaffold:outbox-worker worker-host\n')).toBe(true);
          expect(workerEntry).toContain('ownerRegistration: propertyRegistryBackendRegistration');
          expect(workerEntry).not.toContain("from '../../vertical.registration.ts'");
          for (const invalidEntry of [
            workerEntry.replace('defineOutboxWorkerEntry({', 'counterfeitWorkerEntry({'),
            workerEntry.replace(
              '../../vertical.runtime-declaration.ts',
              '../../../foreign/vertical.runtime-declaration.ts',
            ),
            workerEntry.replace(
              'ownerRegistration: propertyRegistryBackendRegistration',
              'ownerRegistration: foreignBackendRegistration',
            ),
            workerEntry.replace('expectedDeployment: ultramodernApiMarker', 'expectedDeployment: foreignDeployment'),
          ]) {
            expect(() => bindSharedRuntimeWorkerEntry(invalidEntry, 'propertyRegistry')).toThrow(/binding/u);
          }
          const nextFlags = [VERTICAL_FLAG, APP_ID, '--name', 'current-summary', AUTHORIZATION_FLAG, 'protected'];
          yield* runScaffoldEffect(MODULE_API_COMMAND, nextFlags, { workspaceRoot: root });
          const firstTree = yield* snapshotTree(root);
          yield* runScaffoldEffect(MODULE_API_COMMAND, nextFlags, { workspaceRoot: root });
          expect(yield* snapshotTree(root)).toEqual(firstTree);
          const source = yield* Effect.promise(() =>
            readFile(path.join(root, PROPERTY_DIRECTORY, RUNTIME_DECLARATION_FILE), 'utf-8'),
          );
          expect(source.match(/registration: currentSummaryRead/gu)).toHaveLength(1);
          expect(source.match(/currentSummaryRead,/gu)).toHaveLength(1);
          expect(yield* Effect.promise(() => readFile(path.join(root, PROPERTY_MANIFEST_PATH), 'utf-8'))).toBe(
            split.fullManifest,
          );
          const finalEmission = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: APP_ID,
            workspaceRoot: root,
          });
          const emitted = yield* Effect.promise(() => readFile(finalEmission.path, 'utf-8'));
          const document = yield* Schema.decodeUnknownEffect(VersionedOperationDocumentSchema)(JSON.parse(emitted));
          const claims = document.manifest.publicSurface.operationContracts;
          expect(claims.filter(({ operationKey }) => operationKey === 'currentSummary.execute')).toHaveLength(1);
          yield* checkOntosModuleContracts(root);
        }),
      );
    }),
  );

  suite.effect(
    'rejects foreign, counterfeit and misplaced shared owner sources before any mutation',
    Effect.fn(function* invalidSharedOwners() {
      yield* withFixture(
        Effect.fn(function* verifyInvalidSharedOwners(root) {
          yield* scaffold(root);
          yield* scaffold(root, DOCUMENTS_APP_ID, DOCUMENTS_MODULE_ID);
          const split = yield* splitFixtureOwner(root);
          const backendPath = path.join(root, PROPERTY_DIRECTORY, RUNTIME_DECLARATION_FILE);
          const variants = [
            split.backend.replace('// <generated-module-registration-workers>', ''),
            split.backend
              .replace(`id: '${MODULE_ID}'`, OWNER_MODULE_REFERENCE)
              .replace(
                RUNTIME_MANIFEST_DECLARATION,
                `let ownerModuleKey = '${MODULE_ID}';\nexport const propertyRegistryRuntimeManifest`,
              ),
            split.backend
              .replace(`id: '${MODULE_ID}'`, OWNER_MODULE_REFERENCE)
              .replace(
                RUNTIME_MANIFEST_DECLARATION,
                "import { ownerModuleKey } from './foreign-identity.ts';\nexport const propertyRegistryRuntimeManifest",
              ),
            split.backend
              .replace(`id: '${MODULE_ID}'`, OWNER_MODULE_REFERENCE)
              .replace(
                RUNTIME_MANIFEST_DECLARATION,
                "const ownerModuleKey = 'foreign.module';\nexport const propertyRegistryRuntimeManifest",
              ),
            split.backend
              .replace(`id: '${MODULE_ID}'`, OWNER_MODULE_REFERENCE)
              .replace(
                RUNTIME_MANIFEST_DECLARATION,
                `const originalModuleKey = '${MODULE_ID}'; const ownerModuleKey = originalModuleKey;\nexport const propertyRegistryRuntimeManifest`,
              ),
            split.backend
              .replace(`id: '${MODULE_ID}'`, OWNER_MODULE_REFERENCE)
              .replace(
                RUNTIME_MANIFEST_DECLARATION,
                `const ownerModuleKey = String('${MODULE_ID}');\nexport const propertyRegistryRuntimeManifest`,
              ),
            split.backend
              .replace(`id: '${MODULE_ID}'`, OWNER_MODULE_REFERENCE)
              .replace(
                RUNTIME_MANIFEST_DECLARATION,
                `const ownerModuleKey = '${MODULE_ID}'; const ownerModuleKey = 'foreign.module';\nexport const propertyRegistryRuntimeManifest`,
              ),
            split.backend.replace(
              'defineVerticalRuntimeRegistration(propertyRegistryRuntimeDeclaration)',
              'counterfeitRegistration(propertyRegistryRuntimeDeclaration)',
            ),
            split.backend.replace("from '@app/core-runtime'", "from '../foreign/private-runtime.ts'"),
            split.backend.replace(
              '// <generated-module-manifest-actions>',
              '// duplicate\n// <generated-module-manifest-actions>\n// <generated-module-manifest-actions>',
            ),
            split.backend
              .replace('// <generated-module-manifest-actions>', '')
              .replace(
                RUNTIME_MANIFEST_DECLARATION,
                '// <generated-module-manifest-actions>\nexport const propertyRegistryRuntimeManifest',
              ),
          ];
          for (const variant of variants) {
            yield* Effect.promise(() => writeFile(backendPath, variant));
            const before = yield* snapshotTree(root);
            yield* expectFailure(
              runScaffoldEffect(
                'action',
                [
                  VERTICAL_FLAG,
                  APP_ID,
                  '--action',
                  'record-failure',
                  LEGAL_ENTITY_SCOPE_FLAG,
                  'optional',
                  AUTHORIZATION_FLAG,
                  'protected',
                ],
                { workspaceRoot: root },
              ),
              (error) => expect(String(error)).toMatch(/declaration|slot/u),
            );
            expect(yield* snapshotTree(root)).toEqual(before);
            yield* expectFailure(checkOntosModuleContracts(root), (error) => {
              if (Schema.is(OntosModuleContractCheckError)(error)) {
                expect(error.reason).toMatch(/shared|owner|deployment/u);
              } else {
                throw new Error(EXPECTED_CHECKER_ERROR);
              }
            });
            expect(yield* snapshotTree(root)).toEqual(before);
          }
          yield* Effect.promise(() => writeFile(backendPath, split.backend));
          yield* Effect.promise(() =>
            writeFile(
              backendPath,
              `${split.backend}\nimport { borrowed } from '../documents-center/vertical.runtime-declaration.ts';\n`,
            ),
          );
          const foreignTree = yield* snapshotTree(root);
          yield* expectFailure(checkOntosModuleContracts(root), (error) => {
            if (Schema.is(OntosModuleContractCheckError)(error)) {
              expect(error.reason).toMatch(/another deployment/u);
            } else {
              throw new Error(EXPECTED_CHECKER_ERROR);
            }
          });
          expect(yield* snapshotTree(root)).toEqual(foreignTree);
          yield* Effect.promise(() => writeFile(backendPath, split.backend));
          yield* Effect.promise(() =>
            writeFile(
              path.join(root, PROPERTY_MANIFEST_PATH),
              `${split.fullManifest}\n// <generated-module-manifest-actions>\n// </generated-module-manifest-actions>\n`,
            ),
          );
          const misplacedTree = yield* snapshotTree(root);
          yield* expectFailure(checkOntosModuleContracts(root), (error) => {
            if (Schema.is(OntosModuleContractCheckError)(error)) {
              expect(error.reason).toMatch(/authoritative|shared/u);
            } else {
              throw new Error(EXPECTED_CHECKER_ERROR);
            }
          });
          expect(yield* snapshotTree(root)).toEqual(misplacedTree);
          yield* Effect.promise(() => writeFile(path.join(root, PROPERTY_MANIFEST_PATH), split.fullManifest));
          yield* expectFailure(
            readModuleRuntimeDeclarationEffect(
              path.join(root, PROPERTY_DIRECTORY),
              APP_ID,
              split.fullManifest.replace(
                './vertical.runtime-declaration.ts',
                '../foreign/vertical.runtime-declaration.ts',
              ),
              split.fullRegistration,
            ),
            (error) => expect(String(error)).toMatch(/declaration|slot/u),
          );
        }),
      );
    }),
  );

  suite.effect(
    'generates exact versioned operation claims and safely upgrades missing legacy owner slots without partial writes',
    Effect.fn(function* versionedOperationProjection() {
      yield* withFixture(
        Effect.fn(function* verifyVersionedOperationProjection(root) {
          yield* scaffold(root);
          yield* linkFixtureDependencies(root, appRoot, { '@app/shared-contracts': 'packages/shared-contracts' });
          const manifestPath = path.join(root, PROPERTY_MANIFEST_PATH);
          const registrationPath = path.join(root, PROPERTY_DIRECTORY, MODULE_REGISTRATION_FILE);
          const manifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
          const registration = yield* Effect.promise(() => readFile(registrationPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              manifestPath,
              manifest.replace(
                /(?<!\s)\s*operationContracts: \[\s*\/\/ <generated-module-manifest-operation-contracts>\s*\/\/ <\/generated-module-manifest-operation-contracts>\s*\],/u,
                '',
              ),
            ),
          );
          yield* Effect.promise(() =>
            writeFile(
              registrationPath,
              registration.replace(
                /(?<!\s)\s*reads: \[\s*\/\/ <generated-module-registration-reads>\s*\/\/ <\/generated-module-registration-reads>\s*\],/u,
                '',
              ),
            ),
          );
          const flags = [VERTICAL_FLAG, APP_ID, '--name', 'current-details', AUTHORIZATION_FLAG, 'protected'];
          yield* runScaffoldEffect(MODULE_API_COMMAND, flags, { workspaceRoot: root });
          const firstTree = yield* snapshotTree(root);
          yield* runScaffoldEffect(MODULE_API_COMMAND, flags, { workspaceRoot: root });
          expect(yield* snapshotTree(root)).toEqual(firstTree);
          const actionFlags = [
            '--action',
            RECORD_CHANGE_ACTION,
            LEGAL_ENTITY_SCOPE_FLAG,
            'optional',
            AUTHORIZATION_FLAG,
            'protected',
          ];
          yield* runScaffoldEffect('action', [VERTICAL_FLAG, APP_ID, ...actionFlags], { workspaceRoot: root });
          const producerPackagePath = path.join(root, 'verticals/documents-center/package.json');
          const producerPackage = yield* Schema.decodeUnknownEffect(
            Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
          )(yield* Effect.promise(() => readFile(producerPackagePath, 'utf-8')));
          yield* Effect.promise(() =>
            writeFile(producerPackagePath, JSON.stringify({ ...producerPackage, exports: {} }, null, 2)),
          );
          yield* scaffold(root, DOCUMENTS_APP_ID, DOCUMENTS_MODULE_ID);
          yield* runScaffoldEffect('action', [VERTICAL_FLAG, DOCUMENTS_APP_ID, ...actionFlags], {
            workspaceRoot: root,
          });
          yield* runScaffoldEffect(
            OUTBOX_MESSAGE_COMMAND,
            [VERTICAL_FLAG, DOCUMENTS_APP_ID, '--action', RECORD_CHANGE_ACTION, '--topic', DOCUMENTS_CHANGED_TOPIC],
            { workspaceRoot: root },
          );
          yield* runScaffoldEffect(
            OUTBOX_WORKER_COMMAND,
            [
              VERTICAL_FLAG,
              APP_ID,
              '--worker',
              'observe-document-change',
              PRODUCER_FLAG,
              DOCUMENTS_APP_ID,
              '--topic',
              DOCUMENTS_CHANGED_TOPIC,
              AUTHORIZATION_FLAG,
              'owner_local_background',
            ],
            { workspaceRoot: root },
          );
          yield* linkFixtureDependencies(root, root, { '@app/documents-center': DOCUMENTS_DIRECTORY });
          const mixedOwner = yield* snapshotTree(root);
          yield* runScaffoldEffect(MODULE_API_COMMAND, flags, { workspaceRoot: root });
          expect(yield* snapshotTree(root)).toEqual(mixedOwner);
          const emitted = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: APP_ID,
            workspaceRoot: root,
          });
          const text = yield* Effect.promise(() => readFile(emitted.path, 'utf-8'));
          const document = yield* Schema.decodeUnknownEffect(VersionedOperationDocumentSchema)(JSON.parse(text));
          expect(document.manifest.requirements.schemaVersion).toBe('1');
          expect(document.manifest.publicSurface.operationContracts).toEqual([
            {
              apiKey: 'property.registry.current-details',
              entrypoint: { entrypointKey: 'property.registry.api.current-details' },
              operationKey: 'currentDetails.execute',
              schemaVersion: '1',
            },
          ]);
          expect(text).not.toMatch(/registration"|inputSchema|serviceFactory|src\/api/u);
          const mixedRegistration = yield* Effect.promise(() => readFile(registrationPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              registrationPath,
              mixedRegistration.replace(
                "from './src/api/current-details.read.ts'",
                "from '../foreign/src/api/current-details.read.ts'",
              ),
            ),
          );
          const beforeImportFailure = yield* snapshotTree(root);
          yield* expectFailure(runScaffoldEffect(MODULE_API_COMMAND, flags, { workspaceRoot: root }), (error) =>
            expect(String(error)).toMatch(/Read import conflicts/u),
          );
          expect(yield* snapshotTree(root)).toEqual(beforeImportFailure);
          yield* Effect.promise(() => writeFile(registrationPath, mixedRegistration));
          const currentManifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(manifestPath, currentManifest.replace('// </generated-module-manifest-operation-contracts>', '')),
          );
          const beforeFailure = yield* snapshotTree(root);
          yield* expectFailure(
            runScaffoldEffect(
              MODULE_API_COMMAND,
              [VERTICAL_FLAG, APP_ID, '--name', 'another-details', AUTHORIZATION_FLAG, 'authenticated_principal'],
              { workspaceRoot: root },
            ),
            (error) => expect(String(error)).toMatch(/conflicting operation binding slot/u),
          );
          expect(yield* snapshotTree(root)).toEqual(beforeFailure);
        }),
      );
    }),
  );

  suite.effect('business generators fail closed before the mandatory module contract exists', requireModuleContract);

  suite.effect(
    'rejects malformed, traversing, duplicate, and overwrite requests without partial writes',
    Effect.fn(function* scenario9() {
      yield* withFixture(
        Effect.fn(function* scenario10(root) {
          yield* expectFailure(scaffold(root, '../property', MODULE_ID), (error) =>
            expect(String(error)).toMatch(/lower-kebab-case/u),
          );
          yield* expectFailure(scaffold(root, APP_ID, APP_ID), (error) => expect(String(error)).toMatch(/dotted/u));
          yield* expectFailure(scaffold(root, APP_ID, 'core.modules'), (error) =>
            expect(String(error)).toMatch(/non-core/u),
          );
          yield* scaffold(root);
          const packageAfterFirst = yield* Effect.promise(() =>
            readFile(path.join(root, PROPERTY_PACKAGE_PATH), 'utf-8'),
          );
          yield* expectFailure(scaffold(root), (error) => expect(String(error)).toMatch(/refusing to overwrite/u));
          expect(yield* Effect.promise(() => readFile(path.join(root, PROPERTY_PACKAGE_PATH), 'utf-8'))).toBe(
            packageAfterFirst,
          );
          yield* expectFailure(scaffold(root, DOCUMENTS_APP_ID, MODULE_ID), (error) =>
            expect(String(error)).toMatch(/duplicate OntOS module ID/u),
          );
        }),
      );
    }),
  );

  suite.effect(
    'generates conservative owner files and patches only package and tsconfig owner metadata',
    Effect.fn(function* scenario11() {
      yield* withFixture(
        Effect.fn(function* scenario12(root) {
          const result = yield* scaffold(root);
          expect(result.kind).toBe('generated');
          const manifest = yield* Effect.promise(() => readFile(path.join(root, PROPERTY_MANIFEST_PATH), 'utf-8'));
          const registration = yield* Effect.promise(() =>
            readFile(path.join(root, 'verticals/property-registry/vertical.registration.ts'), 'utf-8'),
          );
          expect(manifest).toMatch(/@ontos-deployment-app-id property-registry/u);
          expect(manifest).toMatch(/@ontos-module-id property\.registry/u);
          expect(manifest).toMatch(/defaultState: 'inactive'/u);
          expect(manifest).not.toMatch(/dependencies:|core\.identity|externalSystems/u);
          const retiredLifecycleMarkers = [
            ['must', 'be', 'active', 'first'].join('_'),
            ['enable', 'together', 'when', 'available'].join('_'),
            ['optional', 'enhancement'].join('_'),
            ['integration', 'required', 'for', 'api'].join('_'),
          ];
          for (const marker of retiredLifecycleMarkers) {
            expect(manifest.includes(marker)).toBe(false);
          }
          expect(manifest).toMatch(/actions: \[/u);
          expect(registration).toMatch(/defineVerticalRuntimeRegistration/u);
          expect(registration).toMatch(/generated-module-registration-workers/u);
          expect(registration).not.toMatch(/handler|migration|route/u);
          const packageJson = yield* decodeModulePackage(
            yield* Effect.promise(() => readFile(path.join(root, PROPERTY_PACKAGE_PATH), 'utf-8')),
          );
          expect(packageJson.dependencies).toEqual({
            '@app/core-runtime': 'workspace:*',
            '@effect/platform-node': workspacePackage.devDependencies['@effect/platform-node'],
            zeta: '1.0.0',
          });
          expect(packageJson.exports).toEqual({ '.': './src/index.ts' });
          expect(packageJson.scripts['existing']).toBe('preserve-me');
          expect(packageJson.scripts['build'] ?? '').toMatch(/--vertical property-registry --target dist/u);
          expect(Object.keys(packageJson.scripts).toSorted()).toEqual(['build', 'existing']);
          expect(packageJson.modernjs.ontosModule).toEqual({
            contractPath: '/.well-known/ontos-module-manifest.json',
            manifest: './vertical.manifest.ts',
            moduleId: MODULE_ID,
            registration: './vertical.registration.ts',
            schemaVersion: 2,
          });
          const tsconfig = yield* Schema.decodeUnknownEffect(ModuleTsconfigSchema)(
            JSON.parse(
              yield* Effect.promise(() =>
                readFile(path.join(root, 'verticals/property-registry/tsconfig.json'), 'utf-8'),
              ),
            ),
          );
          expect(tsconfig.include).toEqual(['src', 'shared', MODULE_MANIFEST_FILE, MODULE_REGISTRATION_FILE]);
        }),
      );
    }),
  );

  suite.effect(
    'emits deterministic deployment-safe JSON and rejects damaged owner slots',
    Effect.fn(function* scenario13() {
      yield* withFixture(
        Effect.fn(function* scenario14(root) {
          yield* scaffold(root);
          yield* scaffold(root, DOCUMENTS_APP_ID, DOCUMENTS_MODULE_ID);
          const authoredManifestPath = path.join(root, PROPERTY_MANIFEST_PATH);
          const authoredManifest = yield* Effect.promise(() => readFile(authoredManifestPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(
              authoredManifestPath,
              authoredManifest
                .replace(
                  '// <generated-module-manifest-imports>',
                  "import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';\n\nconst PropertyApi = HttpApi.make('PropertyApi').add(\n  HttpApiGroup.make('property').add(HttpApiEndpoint.get('listUnits', '/units')),\n);\n// <generated-module-manifest-imports>",
                )
                .replace(
                  '      // <generated-module-manifest-apis>\n      // </generated-module-manifest-apis>',
                  '      // <generated-module-manifest-apis>\n      PropertyApi,\n      // </generated-module-manifest-apis>',
                ),
              'utf-8',
            ),
          );
          // A catalog left by an earlier release that offered MCP tools is not served by one that offers none.
          const staleToolCatalog = path.join(
            root,
            'verticals/property-registry/dist/public/.well-known/ontos-module-mcp-tools.json',
          );
          yield* Effect.promise(() => mkdir(path.dirname(staleToolCatalog), { recursive: true }));
          yield* Effect.promise(() => writeFile(staleToolCatalog, '{"tools":[]}', 'utf-8'));
          const first = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: APP_ID,
            workspaceRoot: root,
          });
          const firstContent = yield* Effect.promise(() => readFile(first.path, 'utf-8'));
          expect(existsSync(staleToolCatalog)).toBe(false);
          const packagePath = path.join(root, PROPERTY_PACKAGE_PATH);
          const packageContent = yield* Effect.promise(() => readFile(packagePath, 'utf-8'));
          const decodedPackage = yield* decodeModulePackage(packageContent);
          const incompatiblePackage = {
            ...decodedPackage,
            modernjs: {
              ...decodedPackage.modernjs,
              ontosModule: {
                ...decodedPackage.modernjs.ontosModule,
                schemaVersion: 0,
              },
            },
          };
          yield* Effect.promise(() => writeFile(packagePath, json(incompatiblePackage), 'utf-8'));
          yield* expectFailure(
            generateOntosModuleContract({
              target: 'dist',
              vertical: APP_ID,
              workspaceRoot: root,
            }),
            (error) => expect(String(error)).toMatch(/module marker does not match/u),
          );
          expect(yield* Effect.promise(() => readFile(first.path, 'utf-8'))).toBe(firstContent);
          yield* Effect.promise(() => writeFile(packagePath, packageContent, 'utf-8'));
          const second = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: APP_ID,
            workspaceRoot: root,
          });
          expect(yield* Effect.promise(() => readFile(second.path, 'utf-8'))).toBe(firstContent);
          expect(second.etag).toBe(first.etag);
          const document = yield* decodeModuleContract(firstContent);
          expect(document.deployment.appId).toBe(APP_ID);
          expect(document.manifest.module.id).toBe(MODULE_ID);
          expect(document.schemaVersion).toBe('2');
          expect(Object.hasOwn(document.manifest, 'dependencies')).toBe(false);
          expect(document.manifest.publicSurface.api[0]?.operationKeys).toEqual(['property.listUnits']);
          expect(firstContent).not.toMatch(/vertical\.registration|function|handler|sourcePath/u);
          const headers = yield* Effect.promise(() =>
            readFile(path.join(root, 'verticals/property-registry/dist/public/_headers'), 'utf-8'),
          );
          expect(headers).toMatch(/Cache-Control: no-cache/u);
          expect(headers).toMatch(/Content-Type: application\/json/u);
          expect(headers).toMatch(/ETag: "[a-f0-9]{64}"/u);
          const secondDeployment = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: DOCUMENTS_APP_ID,
            workspaceRoot: root,
          });
          const secondDocument = yield* decodeModuleContract(
            yield* Effect.promise(() => readFile(secondDeployment.path, 'utf-8')),
          );
          expect(secondDocument.deployment.appId).toBe(DOCUMENTS_APP_ID);
          expect(secondDocument.manifest.module.id).toBe(DOCUMENTS_MODULE_ID);
          expect(secondDocument.accessCatalogSha256).not.toBe(document.accessCatalogSha256);

          const manifestPath = path.join(root, PROPERTY_MANIFEST_PATH);
          const manifest = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
          yield* Effect.promise(() =>
            writeFile(manifestPath, manifest.replace('// </generated-module-manifest-actions>', ''), 'utf-8'),
          );
          yield* expectFailure(
            generateOntosModuleContract({
              target: 'dist',
              vertical: APP_ID,
              workspaceRoot: root,
            }),
            (error) => expect(String(error)).toMatch(/exactly one.*slot/u),
          );
        }),
      );
    }),
  );

  suite.effect(
    'projects explicit Shell Federation selectors without deriving them from component keys',
    Effect.fn(function* nativeFederationSelectors() {
      yield* withFixture(
        Effect.fn(function* nativeFederationSelectorsFixture(root) {
          yield* scaffold(root);
          const manifestPath = path.join(root, PROPERTY_MANIFEST_PATH);
          const original = yield* Effect.promise(() => readFile(manifestPath, 'utf-8'));
          const contribution = `publicComponentContribution({
          componentKey: '${MODULE_ID}.unit-card',
          contributionKey: '${MODULE_ID}.component.unit-card',
          entrypoint: {
            access: 'read',
            authorization: { kind: 'authenticated_principal' },
            entrypointKey: '${MODULE_ID}.component.unit-card',
            moduleKey: '${MODULE_ID}',
            role: 'public_component',
            scope: 'tenant',
          },
          expose: '${CUSTOM_FEDERATION_EXPOSE}',
        }),`;
          const manifest = original
            .replace(
              '// <generated-module-manifest-imports>',
              'const UnitCard = () => null;\nconst UnboundWidget = () => null;\n// <generated-module-manifest-imports>',
            )
            .replace(
              '// <generated-module-manifest-components>',
              "// <generated-module-manifest-components>\n'unit-card': UnitCard,\n'unbound-widget': UnboundWidget,",
            )
            .replace(
              '// <generated-module-shell-components>',
              `// <generated-module-shell-components>\n${contribution}`,
            );
          yield* write(root, PROPERTY_MANIFEST_PATH, manifest);
          yield* write(
            root,
            'verticals/property-registry/module-federation.config.ts',
            `export default { exposes: { '${CUSTOM_FEDERATION_EXPOSE}': './unit-card.tsx', './UnboundWidget': './widget.tsx' } };\n`,
          );
          const emitted = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: APP_ID,
            workspaceRoot: root,
          });
          const content = yield* Effect.promise(() => readFile(emitted.path, 'utf-8'));
          const document = yield* decodeModuleContract(content);
          expect(document.manifest.publicSurface.components).toEqual([
            { expose: './UnboundWidget', key: `${MODULE_ID}.unbound-widget`, mfBoundaryId: 'verticalPropertyRegistry' },
            {
              expose: CUSTOM_FEDERATION_EXPOSE,
              key: `${MODULE_ID}.unit-card`,
              mfBoundaryId: 'verticalPropertyRegistry',
            },
          ]);
          yield* write(root, PROPERTY_MANIFEST_PATH, manifest.replace(CUSTOM_FEDERATION_EXPOSE, './MissingCard'));
          yield* expectFailure(
            generateOntosModuleContract({ target: 'dist', vertical: APP_ID, workspaceRoot: root }),
            (error) => expect(String(error)).toMatch(/no matching Module Federation exposure/u),
          );
          expect(yield* Effect.promise(() => readFile(emitted.path, 'utf-8'))).toBe(content);
          const conflict = contribution
            .replace(`${MODULE_ID}.component.unit-card`, `${MODULE_ID}.component.second-card`)
            .replace(CUSTOM_FEDERATION_EXPOSE, './OtherCard');
          yield* write(root, PROPERTY_MANIFEST_PATH, manifest.replace(contribution, `${contribution}\n${conflict}`));
          yield* expectFailure(
            generateOntosModuleContract({ target: 'dist', vertical: APP_ID, workspaceRoot: root }),
            (error) => expect(String(error)).toMatch(/conflicting Shell Federation selectors/u),
          );
          expect(yield* Effect.promise(() => readFile(emitted.path, 'utf-8'))).toBe(content);
        }),
      );
    }),
  );

  suite.effect(
    'maps Node emission to the Modern output root and validates authored contracts',
    Effect.fn(function* scenario15() {
      yield* withFixture(
        Effect.fn(function* scenario16(root) {
          yield* scaffold(root);
          yield* scaffold(root, DOCUMENTS_APP_ID, DOCUMENTS_MODULE_ID);
          const emitted = yield* generateOntosModuleContract({
            target: 'dist',
            vertical: APP_ID,
            workspaceRoot: root,
          });
          expect(emitted.path).toMatch(
            /verticals\/property-registry\/dist\/public\/\.well-known\/ontos-module-manifest\.json$/u,
          );
          yield* checkOntosModuleContracts(root);
          // A catalog the contract does not pin, e.g. restored from an earlier release, must not pass as served output.
          const unpinnedToolCatalog = path.join(
            root,
            'verticals/property-registry/dist/public/.well-known/ontos-module-mcp-tools.json',
          );
          yield* Effect.promise(() => writeFile(unpinnedToolCatalog, '{"definitions":{},"tools":[]}', 'utf-8'));
          yield* expectFailure(checkOntosModuleContracts(root), (error) => {
            if (Schema.is(OntosModuleContractCheckError)(error)) {
              expect(error.reason).toMatch(/serves \/\.well-known\/ontos-module-mcp-tools\.json that its contract/u);
            } else {
              throw new Error(EXPECTED_CHECKER_ERROR);
            }
          });
        }),
      );
    }),
  );
});

it('permits owner-local registration imports but rejects cross-deployment owner imports', () => {
  const root = '/workspace/app';
  expect(
    privateOwnerImportViolation(
      root,
      'verticals/billing/src/worker-host/entry.ts',
      '../../vertical.runtime-declaration.ts',
    ),
  ).toBeUndefined();
  expect(
    privateOwnerImportViolation(
      root,
      'verticals/billing/src/worker-host/entry.ts',
      '../../../inventory-stock/vertical.runtime-declaration.ts',
    ) ?? '',
  ).toMatch(/only its own/u);
  expect(
    privateOwnerImportViolation(
      root,
      'apps/shell-super-app/api/index.ts',
      '../../../verticals/billing/vertical.runtime-declaration.ts',
    ) ?? '',
  ).toMatch(/may not import/u);
  expect(
    privateOwnerImportViolation(root, 'verticals/billing/src/worker-host/main.ts', '../../vertical.registration.ts'),
  ).toBeUndefined();
  expect(
    privateOwnerImportViolation(
      root,
      'verticals/billing/src/worker-host/main.ts',
      '../../../inventory-stock/vertical.registration.ts',
    ) ?? '',
  ).toMatch(/only its own/u);
  expect(
    privateOwnerImportViolation(
      root,
      'verticals/billing/vertical.registration.ts',
      '../inventory-stock/vertical.registration.ts',
    ) ?? '',
  ).toMatch(/only its own/u);
  expect(
    privateOwnerImportViolation(
      root,
      'apps/shell-super-app/api/index.ts',
      '../../../verticals/billing/vertical.registration.ts',
    ) ?? '',
  ).toMatch(/may not import/u);
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'module-contract ignores non-code roots and nested semicolons when inserting API slots',
    Effect.fn(function* mergedScenario5() {
      yield* withFixture(
        Effect.fn(function* mergedScenario4(root) {
          const source = `import { HttpApi } from '@modern-js/bff-effect/effect-client';
// export const commentApi = HttpApi.make('Comment');
const example = "export const stringApi = HttpApi.make('String');";
export const fixtureApi = HttpApi.make('Fixture;Api')
  /* semicolon ; before the end of the expression */
  .pipe((api) => { const label = ';'; return api; });
export const untouched = true;
`;
          yield* write(root, PROPERTY_API_PATH, source);
          yield* scaffold(root);
          const generated = yield* Effect.promise(() => readFile(path.join(root, PROPERTY_API_PATH), 'utf-8'));
          expect(generated).toMatch(/HttpApi\.make\('Fixture;Api'\)/u);
          expect(generated).toMatch(/return api;\s*\}\)\s*\/\/ <generated-governed-http-api-additions>/u);
          expect(generated).toMatch(
            /<\/generated-governed-http-api-additions>\s*\.annotate\(HttpApi\.ParseOptions, \{ onExcessProperty: 'error' \}\)\s*\.pipe\(governedHttpApiIdentity\);/u,
          );
          expect(generated).toMatch(/import \{ identity as governedHttpApiIdentity \} from 'effect';/u);
          expect(generated).toMatch(/export const governedHttpApi = fixtureApi;/u);
          expect(generated).toMatch(/export const untouched = true;/u);
        }),
      );
    }),
  );

  suite.effect(
    'module-contract injects only its own Layer binding into pinned handler roots',
    Effect.fn(function* mergedScenario8() {
      yield* withFixture(
        Effect.fn(function* mergedScenario7(root) {
          yield* write(
            root,
            PROPERTY_RUNTIME_PATH,
            `import { defineEffectBff, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import type { EffectRuntimeLayer } from '@modern-js/bff-effect/effect-edge';
import { identity } from 'effect';
import { fixtureApi } from '../shared/api.ts';

const layer = HttpApiBuilder.layer(fixtureApi).pipe(
  identity,
) satisfies EffectRuntimeLayer;
export default defineEffectBff({ api: fixtureApi, layer });
`,
          );
          yield* scaffold(root);
          const generated = yield* Effect.promise(() => readFile(path.join(root, PROPERTY_RUNTIME_PATH), 'utf-8'));
          expect(generated).toMatch(/GovernedReadLayer\.provide\(governedReadApiHandlersLive\)/u);
          expect(generated).toMatch(/GovernedReadLayer\.orDie/u);
          expect(generated).not.toMatch(/\bLayer\./u);
          expect(generated).toMatch(
            /GovernedMakeReadRuntimeLive\(\s*governedActionDeliveryUnit,\s*governedOwnerRegistration,?\s*\)/u,
          );
          expect(generated).toContain('GovernedReadLayer.provide(governedActiveApplicationCompositionLive)');
          expect(generated.match(/const governedApplicationCompositionSourceLive =/gu)).toHaveLength(1);
          expect(generated.match(/const governedActiveApplicationCompositionLive =/gu)).toHaveLength(1);
          expect(generated.indexOf('const governedApplicationCompositionSourceLive =')).toBeLessThan(
            generated.indexOf('const governedReadRuntimeLive ='),
          );
          expect(generated).toContain(
            "propertyRegistryRegistration as governedOwnerRegistration } from '../vertical.registration.ts'",
          );
          const shared = yield* Effect.promise(() => readFile(path.join(root, PROPERTY_API_PATH), 'utf-8'));
          expect(hasValidGovernedHttpCompositionRoot(shared, generated)).toBe(true);
          for (const counterfeit of [
            generated.replace("from '../vertical.registration.ts'", "from '../foreign/vertical.registration.ts'"),
            generated.replace(
              "from '@app/core-runtime/modules/active-application-composition'",
              "from './foreign-composition.ts'",
            ),
            generated.replace(
              'GovernedReadLayer.provide(governedApplicationCompositionSourceLive)',
              'GovernedReadLayer.provide(foreignCompositionSourceLive)',
            ),
            generated.replace('  GovernedReadLayer.provide(governedActiveApplicationCompositionLive),', ''),
            generated.replace(
              /governedActionDeliveryUnit,\s*governedOwnerRegistration,?\s*\)\.pipe\(/u,
              'governedActionDeliveryUnit).pipe(',
            ),
            generated.replace(
              /governedActionDeliveryUnit,\s*governedOwnerRegistration,?\s*\)\.pipe\(/u,
              'governedOwnerRegistration, governedActionDeliveryUnit).pipe(',
            ),
            generated.replace(
              'const governedReadRuntimeLive =',
              'const governedOwnerRegistration = {};\nconst governedReadRuntimeLive =',
            ),
            generated.replace(
              'makeReadRuntimeLive as GovernedMakeReadRuntimeLive',
              'ReadRuntimeLive as GovernedMakeReadRuntimeLive',
            ),
          ]) {
            expect(hasValidGovernedHttpCompositionRoot(shared, counterfeit)).toBe(false);
          }
        }),
      );
    }),
  );

  suite.effect(
    'module-contract preserves pinned foundation APIs and merges governed assembler handlers',
    Effect.fn(function* assemblerCompositionScenario() {
      yield* withFixture(
        Effect.fn(function* assemblerCompositionFixture(root) {
          yield* write(
            root,
            PROPERTY_API_PATH,
            `
import { HttpApi, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
export const fixtureFoundationApi = HttpApi.make('FixtureFoundation').add(HttpApiGroup.make('foundation'));
export const fixtureApi = HttpApi.make('FixtureApi').addHttpApi(fixtureFoundationApi).add(HttpApiGroup.make('fixture'));
`,
          );
          yield* write(
            root,
            PROPERTY_RUNTIME_PATH,
            `
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { fixtureApi } from '../shared/api.ts';
const originalHandlers = Layer.mergeAll(HttpApiBuilder.group(fixtureApi, 'fixture', handlers => handlers));
export const makeFixtureApiRuntime = () => assembleEffectBffRuntime({ api: fixtureApi, handlers: originalHandlers });
const apiRuntime = makeFixtureApiRuntime();
export default apiRuntime;
`,
          );
          yield* scaffold(root);
          const shared = yield* Effect.promise(() => readFile(path.join(root, PROPERTY_API_PATH), 'utf-8'));
          const runtime = yield* Effect.promise(() => readFile(path.join(root, PROPERTY_RUNTIME_PATH), 'utf-8'));
          expect(shared).toContain("export const fixtureFoundationApi = HttpApi.make('FixtureFoundation')");
          expect(shared).toContain('export const governedHttpApi = fixtureApi;');
          expect(runtime).toContain('GovernedReadLayer.mergeAll(originalHandlers, governedReadApiHandlersLive)');
          expect(runtime).toContain('GovernedReadLayer.provide(governedApplicationCompositionSourceLive)');
          expect(runtime).toContain("import { NodeCrypto } from '@effect/platform-node';");
          expect(runtime).toContain(
            'GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, NodeCrypto.layer))',
          );
          expect(runtime).toContain('GovernedReadLayer.orDie');
          expect(runtime).not.toContain('const layer = HttpApiBuilder.layer(');
          expect(hasValidGovernedHttpCompositionRoot(shared, runtime)).toBe(true);
          expect(
            hasValidGovernedHttpCompositionRoot(shared, runtime.replace(', governedReadApiHandlersLive)', ')')),
          ).toBe(false);
        }),
      );
    }),
  );

  suite.effect(
    'module-contract rejects ambiguous API roots and fake assemblers without partial writes',
    Effect.fn(function* invalidAssemblerScenario() {
      yield* withFixture(
        Effect.fn(function* invalidAssemblerFixture(root) {
          const sharedPath = PROPERTY_API_PATH;
          const runtimePath = PROPERTY_RUNTIME_PATH;
          const shared = `import { HttpApi } from '@modern-js/bff-effect/effect-client';
export const fixtureApi = HttpApi.make('FixtureApi');
`;
          const runtime = `
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { fixtureApi } from '../shared/api.ts';
const originalHandlers = Layer.mergeAll(HttpApiBuilder.group(fixtureApi, 'fixture', handlers => handlers));
export const makeFixtureApiRuntime = () => assembleEffectBffRuntime({ api: fixtureApi, handlers: originalHandlers });
const apiRuntime = makeFixtureApiRuntime();
export default apiRuntime;
`;
          yield* write(root, sharedPath, `${shared}export const unrelatedApi = HttpApi.make('Unrelated');\n`);
          yield* write(root, runtimePath, runtime);
          yield* expectFailure(scaffold(root), (error) => expect(String(error)).toMatch(/exactly one/u));
          expect(yield* Effect.promise(() => readFile(path.join(root, PROPERTY_PACKAGE_PATH), 'utf-8'))).not.toContain(
            'ontosModule',
          );
          yield* write(root, sharedPath, shared);
          yield* write(root, runtimePath, runtime.replace("'@modern-js/bff-effect/assembly'", "'./fake-assembly.ts'"));
          yield* expectFailure(scaffold(root), (error) =>
            expect(String(error)).toMatch(/invalid pinned assembler composition/u),
          );
          expect(yield* Effect.promise(() => readFile(path.join(root, sharedPath), 'utf-8'))).toBe(shared);
          expect(yield* Effect.promise(() => readFile(path.join(root, PROPERTY_PACKAGE_PATH), 'utf-8'))).not.toContain(
            'ontosModule',
          );
        }),
      );
    }),
  );

  suite.effect(
    'API-only owner admission generates and validates a server deployment contract without browser artifacts',
    Effect.fn(function* apiOnlyOwnerAdmission() {
      yield* withCreatedFixture(createFixture(true))(
        Effect.fn(function* apiOnlyOwnerFixture(root) {
          expect((yield* scaffold(root)).kind).toBe('generated');
          yield* scaffold(root, DOCUMENTS_APP_ID, DOCUMENTS_MODULE_ID);
          for (const vertical of [APP_ID, DOCUMENTS_APP_ID]) {
            const generated = yield* generateOntosModuleContract({ target: 'dist', vertical, workspaceRoot: root });
            const document = yield* decodeModuleContract(
              yield* Effect.promise(() => readFile(generated.path, 'utf-8')),
            );
            expect(document.manifest.publicSurface.components).toEqual([]);
          }
          yield* checkOntosModuleContracts(root);
          const files = yield* snapshotTree(root, ['node_modules']);
          expect(Object.keys(files).filter((file) => /cloudflare|wrangler/iu.test(file))).toEqual([]);
          expect(
            Object.keys(files).filter(
              (file) =>
                file.startsWith('verticals/property-registry/') &&
                /module-federation|src\/routes|src\/components/u.test(file),
            ),
          ).toEqual([]);
          expect(Object.keys(files).filter((file) => file.startsWith('apps/'))).toEqual([]);
        }),
      );
    }),
  );
});

const patchOwnerFixtureJson = Effect.fn(function* patchOwnerFixtureJson(
  root: string,
  relativePath: string,
  patch: (value: JsonObject) => JsonObject,
) {
  const content = yield* Effect.promise(() => readFile(path.join(root, relativePath), 'utf-8'));
  const value = yield* Schema.decodeUnknownEffect(Schema.Json)(JSON.parse(content));
  yield* write(root, relativePath, json(patch(asJsonObject(value, relativePath))));
});

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'API-only admission preserves exact generated owner identity and rejects contradictory surfaces without writes',
    Effect.fn(function* apiOnlyIdentityControls() {
      const packageCases: readonly JsonObject[] = [
        { role: 'standalone' },
        { role: 'headless' },
        { role: 'custom' },
        { role: BROWSER_ROLE },
        { appId: 'Bad Owner' },
        { appId: 'another-owner' },
        { topology: '/topology/reference-topology.json' },
        { topology: '../../../topology/reference-topology.json' },
      ];
      for (const replacement of packageCases) {
        yield* withCreatedFixture(createFixture(true))(
          Effect.fn(function* invalidApiOnlyPackage(root) {
            yield* patchOwnerFixtureJson(root, PROPERTY_PACKAGE_PATH, (value) => ({
              ...value,
              modernjs: { ...asJsonObject(value['modernjs'], 'modernjs'), ...replacement },
            }));
            const before = yield* snapshotTree(root, ['node_modules']);
            yield* expectFailure(scaffold(root), (error) => expect(String(error)).toMatch(/ScaffoldingError/u));
            expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
          }),
        );
      }
      const topologyCases: readonly JsonObject[] = [
        { renderer: 'react' },
        { renderer: null },
        { surfaceProfile: 'full-stack' },
        { surfaceProfile: null },
        { moduleFederation: {} },
        { moduleFederation: null },
        { kind: 'app' },
        { path: 'verticals/documents-center' },
        { package: '@app/other' },
        { id: 'other-owner' },
      ];
      for (const replacement of topologyCases) {
        yield* withCreatedFixture(createFixture(true))(
          Effect.fn(function* invalidApiOnlyTopology(root) {
            yield* patchOwnerFixtureJson(root, TOPOLOGY_PATH, (value) => ({
              ...value,
              verticals: [
                {
                  deliveryUnit: { buildMarker: PROPERTY_BUILD_MARKER },
                  domain: 'property',
                  id: APP_ID,
                  kind: 'vertical',
                  package: PROPERTY_PACKAGE_NAME,
                  path: PROPERTY_DIRECTORY,
                  renderer: 'none',
                  surfaceProfile: 'api-only',
                  ...replacement,
                },
              ],
            }));
            const before = yield* snapshotTree(root, ['node_modules']);
            yield* expectFailure(scaffold(root), (error) => expect(String(error)).toMatch(/ScaffoldingError/u));
            expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
          }),
        );
      }
    }),
  );

  suite.effect(
    'API-only and browser owners share duplicate appId rejection in either requested order',
    Effect.fn(function* apiOnlyDuplicateOwners() {
      for (const roles of [
        ['api-only', 'api-only'],
        ['api-only', BROWSER_ROLE],
        [BROWSER_ROLE, 'api-only'],
      ]) {
        for (const requested of [APP_ID, DOCUMENTS_APP_ID]) {
          yield* withCreatedFixture(createFixture(true))(
            Effect.fn(function* duplicateGeneratedOwnerFixture(root) {
              for (const [index, slug] of [APP_ID, DOCUMENTS_APP_ID].entries()) {
                yield* patchOwnerFixtureJson(root, `verticals/${slug}/package.json`, (value) => ({
                  ...value,
                  modernjs: { ...asJsonObject(value['modernjs'], 'modernjs'), appId: APP_ID, role: roles[index] ?? '' },
                }));
              }
              const before = yield* snapshotTree(root, ['node_modules']);
              yield* expectFailure(scaffold(root, requested), (error) =>
                expect(String(error)).toMatch(/duplicate generated appId/u),
              );
              expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
            }),
          );
        }
      }
    }),
  );

  suite.effect(
    'API-only admission requires both server topology fields and the canonical owner package',
    Effect.fn(function* apiOnlyRequiredMetadata() {
      for (const missing of ['renderer', 'surfaceProfile', 'topology']) {
        yield* withCreatedFixture(createFixture(true))(
          Effect.fn(function* absentApiOnlyMetadata(root) {
            if (missing === 'topology') {
              yield* Effect.promise(() => writeFile(path.join(root, TOPOLOGY_PATH), '{}\n', 'utf-8'));
            } else {
              const entry = {
                deliveryUnit: { buildMarker: PROPERTY_BUILD_MARKER },
                domain: 'property',
                id: APP_ID,
                kind: 'vertical',
                package: PROPERTY_PACKAGE_NAME,
                path: PROPERTY_DIRECTORY,
                renderer: 'none',
                surfaceProfile: 'api-only',
              };
              const { renderer: _renderer, surfaceProfile: _surfaceProfile, ...identity } = entry;
              const incomplete =
                missing === 'renderer'
                  ? { ...identity, surfaceProfile: entry.surfaceProfile }
                  : { ...identity, renderer: entry.renderer };
              yield* write(root, TOPOLOGY_PATH, json({ verticals: [incomplete] }));
            }
            const before = yield* snapshotTree(root, ['node_modules']);
            yield* expectFailure(scaffold(root), (error) => expect(String(error)).toMatch(/ScaffoldingError/u));
            expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
          }),
        );
      }
      yield* withCreatedFixture(createFixture(true))(
        Effect.fn(function* wrongApiOnlyPackage(root) {
          yield* patchOwnerFixtureJson(root, PROPERTY_PACKAGE_PATH, (value) => ({
            ...value,
            name: '@app/forged-owner',
          }));
          const before = yield* snapshotTree(root, ['node_modules']);
          yield* expectFailure(scaffold(root), (error) => expect(String(error)).toMatch(/package name must/u));
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
        }),
      );
    }),
  );

  suite.effect(
    'API-only owner prerequisites, duplicate topology and generated identity markers fail closed',
    Effect.fn(function* apiOnlyOwnerPrerequisites() {
      yield* withCreatedFixture(createFixture(true))(
        Effect.fn(function* apiOnlyOwnerPrerequisiteFixture(root) {
          const beforeOwner = yield* snapshotTree(root, ['node_modules']);
          yield* expectFailure(
            runScaffoldEffect('resource', [VERTICAL_FLAG, APP_ID, '--resource', 'selection'], {
              workspaceRoot: root,
            }),
            (error) => expect(String(error)).toMatch(/requires scaffold:module-contract/u),
          );
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(beforeOwner);
          yield* scaffold(root);
          const beforeDuplicate = yield* snapshotTree(root, ['node_modules']);
          yield* expectFailure(scaffold(root, DOCUMENTS_APP_ID, MODULE_ID), (error) =>
            expect(String(error)).toMatch(/duplicate OntOS module ID/u),
          );
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(beforeDuplicate);
          const manifest = beforeDuplicate[PROPERTY_MANIFEST_PATH] ?? '';
          yield* write(
            root,
            PROPERTY_MANIFEST_PATH,
            manifest.replace('@ontos-deployment-app-id property-registry', '@ontos-deployment-app-id forged-owner'),
          );
          const beforeMarker = yield* snapshotTree(root, ['node_modules']);
          yield* expectFailure(
            runScaffoldEffect('resource', [VERTICAL_FLAG, APP_ID, '--resource', 'selection'], {
              workspaceRoot: root,
            }),
            (error) => expect(String(error)).toMatch(/identity markers are inconsistent/u),
          );
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(beforeMarker);
        }),
      );
      yield* withCreatedFixture(createFixture(true))(
        Effect.fn(function* duplicateApiOnlyTopology(root) {
          yield* patchOwnerFixtureJson(root, TOPOLOGY_PATH, (value) => ({
            ...value,
            verticals: [{ id: APP_ID }, { id: APP_ID }],
          }));
          const before = yield* snapshotTree(root, ['node_modules']);
          yield* expectFailure(scaffold(root), (error) =>
            expect(String(error)).toMatch(/duplicate generated topology appId/u),
          );
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
        }),
      );
    }),
  );

  suite.effect('owner bundling leaves concurrent authored-source walks unchanged', () =>
    withFixture((root) =>
      Effect.gen(function* concurrentSourceWalk() {
        yield* scaffold(root);
        const fileSystem = yield* FileSystem.FileSystem;
        const verticalDirectory = path.join(root, 'verticals', APP_ID);
        // Self imports must keep the owner's package scope while the bundle is outside the source walk.
        yield* fileSystem.makeDirectory(path.join(verticalDirectory, 'src'), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(verticalDirectory, 'src/index.ts'),
          'export const marker = true;\n',
        );
        const manifestPath = path.join(verticalDirectory, MODULE_MANIFEST_FILE);
        const manifest = yield* fileSystem.readFileString(manifestPath);
        yield* fileSystem.writeFileString(
          manifestPath,
          manifest.replace('\n', `\nimport ${JSON.stringify(PROPERTY_PACKAGE_NAME)};\n`),
        );
        const authored = yield* walkSourceFiles(verticalDirectory);
        const duringGeneration: (readonly string[])[] = [];
        yield* generateOntosModuleContract({ target: 'dist', vertical: APP_ID, workspaceRoot: root }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            writeFileString: Effect.fn(function* recordBundleWrite(
              ...args: Parameters<typeof fileSystem.writeFileString>
            ) {
              yield* fileSystem.writeFileString(...args);
              if (path.basename(args[0]) === 'entry.mts') {
                const files = yield* walkSourceFiles(verticalDirectory).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                );
                duringGeneration.push(files);
              }
            }),
          }),
        );
        expect(duringGeneration.length).toBeGreaterThan(0);
        for (const files of duringGeneration) {
          expect(files).toEqual(authored);
        }
        expect(yield* walkSourceFiles(verticalDirectory)).toEqual(authored);
      }),
    ),
  );
});
