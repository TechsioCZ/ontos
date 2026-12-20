import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Hex } from 'effect/encoding';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { defineAction } from '../../src/actions/definition.ts';
import { registerSystemWorkload } from '../../src/auth/system-workload-registration.ts';
import {
  ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
  OntosActionContractSchema,
  OntosModuleDeploymentContractSchema,
  decodeOntosModuleDeploymentContract,
  defineOntosModuleManifest,
  projectOntosModuleOperationContracts,
  projectOntosStaffSearchRegistrations,
  validateOntosModuleExecutableReferences,
  validateOntosModuleManifestFields,
} from '../../src/modules/manifest.ts';
import type { OntosStaffSearchRegistrationInput } from '../../src/modules/manifest.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { fixtureActionAccess, fixtureReadAccess } from '../support/access-declaration-fixtures.ts';
import {
  defineVerticalRuntimeRegistration,
  extractVerticalRuntimeSafeDescriptors,
  getVerticalRuntimeActions,
  getVerticalRuntimeEntrypoints,
} from '../../src/modules/runtime-registration.ts';
import { defineRead, isReadRegistration } from '../../src/reads/definition.ts';
import type { AuthoredReadAccessCarriers } from '../../src/reads/definition.ts';
import type { AccessWorkloadInput } from '../../src/authorization/access-declaration.ts';
import {
  applicationCompositionContentRevision,
  buildApplicationCompositionCatalog,
} from '../../src/modules/application-composition-catalog.ts';
import type { ApplicationCompositionModule } from '../../src/modules/application-composition.ts';
import {
  ApplicationCompositionValidationError,
  ONTOS_SHELL_CONTRIBUTION_ABI,
} from '../../src/modules/application-composition.ts';
import { toModuleAccessObjectId, toResourceAccessObjectId } from '../../src/permissions/context-access.ts';
import { toSpiceDbActionObjectId } from '../../src/permissions/service.ts';
import { CoreSearchResourceRefSchema } from '../../src/search/projection.ts';
import { admitCoreSearchStaffRegistration } from '../../src/search/foundation/contracts.ts';
import { makeApplicationCompositionSnapshotFixture } from '../../src/testing/module-contract.ts';

const componentValue = () => null;
const UnitId = Schema.String.pipe(Schema.brand('UnitId'));

const createAction = (owner = 'property.registry') =>
  defineAction(
    {
      accessDeclaration: fixtureActionAccess(owner),
      accessEvidencePolicy: {
        captureMode: 'metadata_only',
        policyKey: `${owner}.read.v1`,
      },
      actionKey: `${owner}.create-unit`,
      auditProfile: 'standard',
      domainErrorSchema: Schema.Never,
      domainEvents: {},
      entrypoint: defineTenantModuleEntrypoint({
        access: 'write',
        authorization: {
          kind: 'protected',
        },
        entrypointKey: `${owner}.create-unit`,
        moduleKey: owner,
        role: 'action',
      }),
      idempotency: 'required',
      legalEntityScope: 'optional',
      owningModuleKey: owner,
      payloadSchema: Schema.Struct({ name: Schema.String }),
      policies: [],
      resultSchema: Schema.Struct({ id: Schema.String }),
      schemaVersion: '1',
    },
    ({ name }) => Effect.succeed({ id: name }),
  );

const emptyManifestInput = () => ({
  activation: {
    defaultState: 'inactive' as const,
    preservesHistoryWhenInactive: true,
    scope: 'tenant' as const,
    supportedStates: ['inactive', 'active', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived'] as const,
  },
  module: {
    description: 'Property capability',
    displayName: 'Property Registry',
    id: 'property.registry' as const,
    implementedAs: 'ultramodern_microvertical' as const,
    kind: 'business_module' as const,
  },
  publicSurface: {
    actions: [] as const,
    api: {},
    components: {},
    events: [] as const,
    reports: [] as const,
    resourceTypes: [] as const,
    search: [] as const,
    shellContributions: {
      mediaAttachments: [] as const,
      navigation: [] as const,
      pages: [] as const,
      publicComponents: [] as const,
      reports: [] as const,
      resourceDetails: [] as const,
      search: [] as const,
      timelines: [] as const,
    },
  },
});

const createRead = (owner = 'property.registry', schemaVersion = 'read.v2', carriers?: AuthoredReadAccessCarriers) =>
  defineRead(
    {
      ...(carriers ?? { accessDeclaration: fixtureReadAccess(owner) }),
      accessKind: 'detail',
      entrypoint: defineTenantModuleEntrypoint({
        access: 'read',
        authorization: { kind: 'protected' },
        entrypointKey: `${owner}.api.lookup`,
        moduleKey: owner,
        role: 'api',
      }),
      evidencePolicy: { captureMode: 'metadata_only', policyKey: `${owner}.lookup.evidence.v1` },
      inputSchema: Schema.Struct({}),
      legalEntityScope: 'required',
      owningModuleKey: owner,
      policies: [],
      readKey: `${owner}.api.lookup`,
      resultSchema: Schema.String,
      schemaVersion,
    },
    () => Effect.succeed({ evidence: { resultCount: 1 }, result: 'current' }),
    () => Effect.succeed({}),
  );

const operationApi = () =>
  HttpApi.make('PropertyOperations').add(HttpApiGroup.make('property').add(HttpApiEndpoint.get('lookup', '/lookup')));

const operationRequirement = () => ({
  condition: 'property.registry.condition.party-backed',
  entrypointKey: 'property.registry.api.lookup',
  evidence: ['party.registry.current-profile'],
  key: 'property.registry.requires.party-current',
  provider: { entrypointKey: 'party.registry.api.party-detail', moduleId: 'party.registry', schemaVersion: '1' },
});

const requirements = () => ({
  coreCapabilities: [{ id: 'ontos.core.operation-admission', version: '1' }],
  intrinsic: [],
  operations: [operationRequirement()],
  schemaVersion: '1' as const,
});

it('projects exact genuine Read versions without turning deployment format or build identity into operation semantics', () => {
  const read = createRead();
  const input = {
    ...emptyManifestInput(),
    publicSurface: {
      ...emptyManifestInput().publicSurface,
      api: { PropertyClient: operationApi() },
      operationContracts: [{ apiKey: 'PropertyClient', operationKey: 'property.lookup', registration: read }],
    },
    requirements: requirements(),
  };
  const manifest = defineOntosModuleManifest(input);
  const runtime = defineVerticalRuntimeRegistration({ actions: [], manifest, outboxWorkers: [], reads: [read] });
  const safe = extractVerticalRuntimeSafeDescriptors(runtime);
  expect(safe.operationContracts).toEqual([
    {
      apiKey: 'property.registry.property-client',
      entrypoint: read.descriptor.entrypoint,
      operationKey: 'property.lookup',
      schemaVersion: 'read.v2',
    },
  ]);
  expect(safe.requirements).toEqual(input.requirements);
  expect(safe.moduleId).toBe('property.registry');
  expect(ONTOS_MODULE_CONTRACT_SCHEMA_VERSION).toBe('2');
  expect(Object.isFrozen(safe.operationContracts)).toBe(true);
  expect(Object.isFrozen(safe.operationContracts[0]?.entrypoint.authorization)).toBe(true);
  expect(Object.isFrozen(safe.requirements?.operations[0]?.evidence)).toBe(true);
  expect(JSON.stringify(safe)).not.toContain('inputSchema');
  input.requirements.operations[0]?.evidence.push('party.registry.mutated');
  expect(safe.requirements?.operations[0]?.evidence).toEqual(['party.registry.current-profile']);
});

it.effect('preserves business refs and grant targets across two validated deployment build identities', () =>
  Effect.gen(function* twoDeploymentIdentities() {
    // Genuine Core serialization/catalog lifecycle, not two compiled production-owner releases.
    const action = createAction();
    const read = createRead();
    const base = emptyManifestInput();
    const manifest = defineOntosModuleManifest({
      ...base,
      publicSurface: {
        ...base.publicSurface,
        actions: [action],
        api: { records: operationApi() },
        operationContracts: [{ apiKey: 'records', operationKey: 'property.lookup', registration: read }],
        resourceTypes: [
          {
            capabilities: {
              graphVisible: false,
              linkable: true,
              mediaAttachable: false,
              searchable: false,
              timelineVisible: false,
            },
            description: 'A unit owned by this test capability.',
            key: 'property.registry.unit',
            label: 'Unit',
            owningModuleId: 'property.registry',
          },
        ],
      },
    });
    const runtime = defineVerticalRuntimeRegistration({
      actions: [action],
      manifest,
      outboxWorkers: [],
      reads: [read],
    });
    const safe = extractVerticalRuntimeSafeDescriptors(runtime);
    const shellOnly = yield* makeApplicationCompositionSnapshotFixture([]);
    const tenantId = '10000000-0000-4000-8000-000000000001';
    const legalEntityId = '20000000-0000-4000-8000-000000000001';
    const oldRef = yield* Schema.decodeUnknownEffect(CoreSearchResourceRefSchema, { onExcessProperty: 'error' })({
      moduleId: manifest.module.id,
      resourceId: 'unit-retained-before-rebuild',
      resourceType: manifest.publicSurface.resourceTypes[0].key,
      tenantId,
    });
    const builds = yield* Effect.forEach(
      ['property-build-a', 'property-build-b'],
      Effect.fn(function* validateBuild(buildMarker) {
        const document = yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)({
          deployment: { appId: 'property-registry', buildMarker },
          manifest: {
            activation: manifest.activation,
            module: manifest.module,
            publicSurface: {
              ...base.publicSurface,
              actions: safe.actions,
              api: [{ key: 'property.registry.records', operationKeys: ['property.lookup'] }],
              components: [],
              operationContracts: safe.operationContracts,
              resourceTypes: manifest.publicSurface.resourceTypes,
            },
          },
          runtime: { outboxSubscriptions: safe.outboxSubscriptions },
          schemaVersion: ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
        });
        const contractDocument = yield* Schema.encodeEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
          document,
        );
        const contractDigest = Hex.encode(sha256(utf8ToBytes(contractDocument)));
        const module: ApplicationCompositionModule = {
          allowedContributions: [],
          backend: { baseUrl: 'https://property-registry.backend.example/', transport: 'node-http' },
          contract: {
            sha256: contractDigest,
            url: 'https://property-registry.example/.well-known/ontos-module-manifest.json',
          },
          contractDocument,
          dependencies: [],
          deployment: document.deployment,
          federation: { execution: 'server' },
          moduleId: document.manifest.module.id,
          publicContract: { id: document.manifest.module.id, sha256: contractDigest, version: document.schemaVersion },
          requiredCoreCapabilities: [],
          requiredShellAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
          sharedSingletons: [],
        };
        const candidate = { ...shellOnly.composition, modules: [module] };
        const composition = { ...candidate, revision: yield* applicationCompositionContentRevision(candidate) };
        const catalog = yield* buildApplicationCompositionCatalog(composition);
        const installed = catalog.getByModuleId(document.manifest.module.id);
        const installedAction = installed?.manifest.publicSurface.actions[0];
        const installedResource = installed?.manifest.publicSurface.resourceTypes[0];
        if (installed === undefined || installedAction === undefined || installedResource === undefined) {
          return yield* Effect.die('Each actual decoded catalog must contain its genuine Action and owned resource');
        }
        expect(installed.manifest.module.id).toBe(oldRef.moduleId);
        expect(installedResource.key).toBe(oldRef.resourceType);
        return {
          catalog,
          composition,
          installed,
          module,
          targets: {
            action: toSpiceDbActionObjectId({ actionKey: installedAction.actionKey, tenantId }),
            module: toModuleAccessObjectId(tenantId, legalEntityId, installed.manifest.module.id),
            resource: toResourceAccessObjectId(tenantId, legalEntityId, {
              moduleId: installed.manifest.module.id,
              resourceId: oldRef.resourceId,
              resourceType: installedResource.key,
            }),
          },
        };
      }),
    );
    const [before, after] = builds;
    if (before === undefined || after === undefined) {
      return yield* Effect.die('Both distinct deployment inputs must produce validated catalogs');
    }
    expect(before.installed.deployment.buildMarker).not.toBe(after.installed.deployment.buildMarker);
    expect(before.module.contractDocument).not.toBe(after.module.contractDocument);
    expect(before.module.contract.sha256).not.toBe(after.module.contract.sha256);
    expect(before.module.publicContract.sha256).not.toBe(after.module.publicContract.sha256);
    expect(before.composition.revision).not.toBe(after.composition.revision);
    expect(before.module.publicContract.id).toBe(after.module.publicContract.id);
    expect(before.installed.manifest).toEqual(after.installed.manifest);
    expect(before.installed.manifest.publicSurface.operationContracts?.[0]?.schemaVersion).toBe('read.v2');
    expect(before.targets.module).toBeDefined();
    expect(before.targets.resource).toBeDefined();
    expect(after.targets).toEqual(before.targets);
    expect(
      after.catalog
        .getByModuleId(before.installed.manifest.module.id)
        ?.manifest.publicSurface.resourceTypes.some(({ key }) => key === oldRef.resourceType),
    ).toBe(true);
    expect(toResourceAccessObjectId(oldRef.tenantId, legalEntityId, oldRef)).toBe(after.targets.resource);
    const oldRevision = yield* Effect.flip(
      buildApplicationCompositionCatalog({ ...after.composition, revision: before.composition.revision }),
    );
    expect(Schema.is(ApplicationCompositionValidationError)(oldRevision)).toBe(true);
    const spliced = {
      ...after.composition,
      modules: [{ ...after.module, contract: before.module.contract, publicContract: before.module.publicContract }],
    };
    const digestMismatch = yield* Effect.flip(
      buildApplicationCompositionCatalog({
        ...spliced,
        revision: yield* applicationCompositionContentRevision(spliced),
      }),
    );
    expect(Schema.is(ApplicationCompositionValidationError)(digestMismatch)).toBe(true);
    return yield* Effect.void;
  }),
);

it('requires real private Read storage rather than copied markers, prototypes or descriptors', () => {
  const read = createRead();
  const target = { descriptor: read.descriptor };
  const copied = Object.assign(target, read);
  Object.setPrototypeOf(copied, Object.getPrototypeOf(read));
  Object.freeze(copied);
  expect(isReadRegistration(read)).toBe(true);
  expect(isReadRegistration({ descriptor: read.descriptor })).toBe(false);
  expect(isReadRegistration(copied)).toBe(false);
  expect(() =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      publicSurface: {
        ...emptyManifestInput().publicSurface,
        api: { records: operationApi() },
        operationContracts: [{ apiKey: 'records', operationKey: 'property.lookup', registration: copied }],
      },
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
});

it('keeps safe requirement metadata immutable even when the runtime receives an unfrozen structural manifest', () => {
  const read = createRead();
  const input = { ...emptyManifestInput(), requirements: requirements() };
  const runtime = defineVerticalRuntimeRegistration({ actions: [], manifest: input, outboxWorkers: [], reads: [read] });
  const safe = extractVerticalRuntimeSafeDescriptors(runtime);
  input.requirements.operations[0]?.evidence.push('party.registry.changed-after-registration');
  expect(safe.requirements?.operations[0]?.evidence).toEqual(['party.registry.current-profile']);
  expect(Object.isFrozen(safe.requirements?.operations[0]?.provider)).toBe(true);
});

it('enrollment must select actual workload-only receivers; it does not change dual-carrier reads', () => {
  const base = emptyManifestInput();
  const { id } = base.module;
  const key = `${id}.partner`;
  const accessWorkload: AccessWorkloadInput = { reason: 'Installed partner reads', workloads: [key] };
  const read = createRead(id, '1', { accessWorkload });
  const bind = (registration: typeof read, integrationWorkloads?: readonly string[]) => {
    const binding = { apiKey: 'records', operationKey: 'property.lookup', registration };
    return integrationWorkloads === undefined ? binding : { ...binding, integrationWorkloads };
  };
  const manifestOf = (binding: ReturnType<typeof bind>) => ({
    ...base,
    publicSurface: { ...base.publicSurface, api: { records: operationApi() }, operationContracts: [binding] },
  });
  const project = (binding: ReturnType<typeof bind>) => projectOntosModuleOperationContracts(manifestOf(binding))[0];
  expect(project(bind(read))?.integrationWorkloads).toBeUndefined();
  for (const invalid of [[], [key, key]]) {
    expect(() => project(bind(read, invalid))).toThrow();
  }
  const offered = [key];
  const manifest = defineOntosModuleManifest(manifestOf(bind(read, offered)));
  offered.push(`${id}.not-received`);
  expect(projectOntosModuleOperationContracts(manifest)[0]?.integrationWorkloads).toEqual([key]);
  expect(() => project(bind(read, offered))).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(() => project(bind(createRead(), [key]))).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(() => defineOntosModuleManifest({ ...manifestOf(bind(read, [key])), internalWorkloads: [key] })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );

  const accessDeclaration = fixtureReadAccess(id);
  const dual = createRead(id, '1', { accessDeclaration, accessWorkload });
  expect(project(bind(dual))?.workloadCarrier).toEqual({ declarationKey: accessDeclaration.key, workloads: [key] });
  expect(project(bind(dual))?.integrationWorkloads).toBeUndefined();
  expect(() => project(bind(dual, [key]))).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
});

it('keeps owner-local Actions out of public operation claims unless an exact owner API binding is declared', () => {
  const action = createAction();
  const manifest = defineOntosModuleManifest({
    ...emptyManifestInput(),
    publicSurface: { ...emptyManifestInput().publicSurface, actions: [action] },
  });
  expect(projectOntosModuleOperationContracts(manifest)).toEqual([]);
  expect(() =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      publicSurface: {
        ...emptyManifestInput().publicSurface,
        actions: [action],
        api: { records: operationApi() },
        operationContracts: [{ apiKey: 'records', operationKey: 'privateManagement.execute', registration: action }],
      },
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
});

it('rejects foreign, duplicate, undeclared API and conflicting versioned operation bindings', () => {
  const read = createRead();
  const binding = { apiKey: 'records', operationKey: 'property.lookup', registration: read };
  const input = {
    ...emptyManifestInput(),
    publicSurface: {
      ...emptyManifestInput().publicSurface,
      api: { records: operationApi() },
      operationContracts: [binding],
    },
  };
  expect(() =>
    defineOntosModuleManifest({
      ...input,
      publicSurface: {
        ...input.publicSurface,
        operationContracts: [{ ...binding, registration: createRead('other.owner') }],
      },
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
  expect(() =>
    defineOntosModuleManifest({
      ...input,
      publicSurface: {
        ...input.publicSurface,
        operationContracts: [{ ...binding, apiKey: 'property.registry.records' }],
      },
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
  expect(() =>
    defineOntosModuleManifest({
      ...input,
      publicSurface: { ...input.publicSurface, operationContracts: [binding, binding] },
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
  expect(() =>
    defineOntosModuleManifest({
      ...input,
      publicSurface: {
        ...input.publicSurface,
        operationContracts: [binding, { ...binding, registration: createRead('property.registry', '2') }],
      },
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
});

it('preserves identical genuine runtime projections when backend and UI views share one owner declaration', () => {
  const action = createAction();
  const read = createRead();
  const base = emptyManifestInput();
  const runtimeManifest = {
    module: base.module,
    publicSurface: {
      actions: [action],
      api: { records: operationApi() },
      operationContracts: [{ apiKey: 'records', operationKey: 'property.lookup', registration: read }],
      shellContributions: base.publicSurface.shellContributions,
    },
    requirements: {
      ...requirements(),
      intrinsic: [{ moduleId: 'party.registry', requiredOperations: [] }],
    },
  };
  const uiManifest = defineOntosModuleManifest({
    ...base,
    ...runtimeManifest,
    publicSurface: { ...base.publicSurface, ...runtimeManifest.publicSurface, components: { Card: componentValue } },
  });
  const backend = defineVerticalRuntimeRegistration({
    actions: [action],
    manifest: runtimeManifest,
    outboxWorkers: [],
    reads: [read],
  });
  const ui = defineVerticalRuntimeRegistration({
    actions: [action],
    manifest: uiManifest,
    outboxWorkers: [],
    reads: [read],
  });
  expect(extractVerticalRuntimeSafeDescriptors(backend)).toEqual(extractVerticalRuntimeSafeDescriptors(ui));
  expect(extractVerticalRuntimeSafeDescriptors(backend).requirements).toEqual(runtimeManifest.requirements);
  expect(getVerticalRuntimeActions(backend)[0]).toBe(action);
  expect(getVerticalRuntimeActions(ui)[0]).toBe(action);
  expect(() =>
    defineVerticalRuntimeRegistration({
      actions: [action],
      manifest: runtimeManifest,
      outboxWorkers: [],
      reads: [createRead()],
    }),
  ).toThrow(expect.objectContaining({ _tag: 'VerticalRuntimeRegistrationInvariantError' }));
});

it('binds public claims and conditional requirements to the exact private runtime registration values', () => {
  const read = createRead();
  const manifest = defineOntosModuleManifest({
    ...emptyManifestInput(),
    publicSurface: {
      ...emptyManifestInput().publicSurface,
      api: { records: operationApi() },
      operationContracts: [{ apiKey: 'records', operationKey: 'property.lookup', registration: read }],
    },
    requirements: requirements(),
  });
  expect(() => defineVerticalRuntimeRegistration({ actions: [], manifest, outboxWorkers: [] })).toThrow(
    expect.objectContaining({ _tag: 'VerticalRuntimeRegistrationInvariantError' }),
  );
  expect(() =>
    defineVerticalRuntimeRegistration({ actions: [], manifest, outboxWorkers: [], reads: [createRead()] }),
  ).toThrow(expect.objectContaining({ _tag: 'VerticalRuntimeRegistrationInvariantError' }));
  expect(() =>
    defineVerticalRuntimeRegistration({ actions: [], manifest, outboxWorkers: [], reads: [read, read] }),
  ).toThrow(expect.objectContaining({ _tag: 'VerticalRuntimeRegistrationInvariantError' }));
  expect(() =>
    defineVerticalRuntimeRegistration({ actions: [], manifest, outboxWorkers: [], reads: [createRead('other.owner')] }),
  ).toThrow(expect.objectContaining({ _tag: 'VerticalRuntimeRegistrationInvariantError' }));
});

it('rejects conflicting owner conditions, provider identities, capabilities, intrinsic contracts and duplicate evidence', () => {
  const input = { ...emptyManifestInput(), requirements: requirements() };
  const invalidRequirements = [
    { ...requirements(), operations: [{ ...operationRequirement(), condition: 'other.owner.branch' }] },
    {
      ...requirements(),
      operations: [
        {
          ...operationRequirement(),
          provider: { ...operationRequirement().provider, entrypointKey: 'other.owner.api.lookup' },
        },
      ],
    },
    {
      ...requirements(),
      operations: [
        { ...operationRequirement(), evidence: ['party.registry.current-profile', 'party.registry.current-profile'] },
      ],
    },
    { ...requirements(), operations: [operationRequirement(), operationRequirement()] },
    {
      ...requirements(),
      operations: [operationRequirement(), { ...operationRequirement(), key: 'property.registry.requires.other-key' }],
    },
    {
      ...requirements(),
      coreCapabilities: [
        { id: 'ontos.core.operation-admission', version: '1' },
        { id: 'ontos.core.operation-admission', version: '2' },
      ],
    },
    { ...requirements(), intrinsic: [{ moduleId: 'property.registry', requiredOperations: [] }] },
    {
      ...requirements(),
      intrinsic: [
        {
          moduleId: 'party.registry',
          requiredOperations: [{ entrypointKey: 'other.owner.api.lookup', schemaVersion: '1' }],
        },
      ],
    },
  ];
  for (const invalid of invalidRequirements) {
    expect(() => defineOntosModuleManifest({ ...input, requirements: invalid })).toThrow();
  }
});

it('validates declaration versions and safe operation provenance again when decoding serialized deployment data', () => {
  const read = createRead();
  const manifest = defineOntosModuleManifest({
    ...emptyManifestInput(),
    publicSurface: {
      ...emptyManifestInput().publicSurface,
      api: { records: operationApi() },
      operationContracts: [{ apiKey: 'records', operationKey: 'property.lookup', registration: read }],
    },
    requirements: requirements(),
  });
  const contract = {
    deployment: { appId: 'property-registry', buildMarker: 'unrelated-build-revision' },
    manifest: {
      activation: manifest.activation,
      module: manifest.module,
      publicSurface: {
        ...emptyManifestInput().publicSurface,
        actions: [],
        api: [{ key: 'property.registry.records', operationKeys: ['property.lookup'] }],
        components: [],
        operationContracts: projectOntosModuleOperationContracts(manifest),
      },
      requirements: manifest.requirements,
    },
    runtime: { outboxSubscriptions: [] },
    schemaVersion: ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
  };
  expect(
    decodeOntosModuleDeploymentContract(contract).manifest.publicSurface.operationContracts?.[0]?.schemaVersion,
  ).toBe('read.v2');
  expect(() =>
    decodeOntosModuleDeploymentContract({
      ...contract,
      manifest: {
        ...contract.manifest,
        publicSurface: {
          ...contract.manifest.publicSurface,
          operationContracts: contract.manifest.publicSurface.operationContracts.map((operation) => ({
            ...operation,
            integrationWorkloads: ['property.partner'],
            workloadCarrier: { declarationKey: 'property.registry.lookup', workloads: ['property.partner'] },
          })),
        },
      },
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
  expect(() =>
    decodeOntosModuleDeploymentContract({
      ...contract,
      manifest: { ...contract.manifest, requirements: { ...requirements(), schemaVersion: '2' } },
    }),
  ).toThrow();
  expect(() =>
    decodeOntosModuleDeploymentContract({
      ...contract,
      manifest: { ...contract.manifest, requirements: { ...requirements(), handler: () => {} } },
    }),
  ).toThrow();
  expect(() =>
    decodeOntosModuleDeploymentContract({
      ...contract,
      manifest: {
        ...contract.manifest,
        publicSurface: {
          ...contract.manifest.publicSurface,
          operationContracts: [
            ...contract.manifest.publicSurface.operationContracts,
            ...contract.manifest.publicSurface.operationContracts,
          ],
        },
      },
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
});

it('defines a valid empty manifest, preserves literals, and freezes its public shape', () => {
  const manifest = defineOntosModuleManifest(emptyManifestInput());
  const literal: 'property.registry' = manifest.module.id;

  expect(literal).toBe('property.registry');
  expect(Object.keys(manifest)).toEqual(['activation', 'module', 'publicSurface', 'originatorActions']);
  expect(manifest.originatorActions).toEqual([]);
  expect(Object.isFrozen(manifest)).toBe(true);
  expect(Object.isFrozen(manifest.activation.supportedStates)).toBe(true);
  expect(Object.isFrozen(manifest.publicSurface.actions)).toBe(true);
  expect(() =>
    Object.defineProperty(manifest.publicSurface.actions, 0, {
      value: 'private',
    }),
  ).toThrow();
});

it.effect('accepts populated typed surfaces and keeps executable values out of safe descriptors', () =>
  Effect.gen(function* verifySafeDescriptors() {
    const action = createAction();
    const apiValue = HttpApi.make('PropertyApi').add(
      HttpApiGroup.make('property').add(HttpApiEndpoint.get('listUnits', '/units')),
    );
    const parameterizedApiValue = HttpApi.make('PropertyDetailApi').add(
      HttpApiGroup.make('propertyDetail').add(
        HttpApiEndpoint.get('getUnit', '/units/:unitId', {
          params: { unitId: UnitId },
        }),
      ),
    );
    const manifest = defineOntosModuleManifest({
      ...emptyManifestInput(),
      publicSurface: {
        actions: [action],
        api: {
          PropertyClient: apiValue,
          PropertyDetail: parameterizedApiValue,
        },
        components: { PropertyUnitCard: componentValue },
        events: [
          {
            key: 'property.unit-created',
            owningModuleId: 'property.registry',
            payloadSchema: Schema.Struct({ unitId: UnitId }),
            referencesResourceTypes: ['property.unit'],
            tense: 'past',
            visibility: 'public_module_event',
          },
        ],
        reports: [
          {
            accessFiltering: 'legal_entity_scope',
            dimensions: ['legal_entity'],
            key: 'property.unit-inventory',
            label: 'Unit inventory',
            owningModuleId: 'property.registry',
            resourceTypes: ['property.unit'],
          },
        ],
        resourceTypes: [
          {
            capabilities: {
              graphVisible: true,
              linkable: true,
              mediaAttachable: true,
              searchable: true,
              timelineVisible: true,
            },
            description: 'A physical unit',
            key: 'property.unit',
            label: 'Unit',
            owningModuleId: 'property.registry',
          },
        ],
        search: [
          {
            accessFiltering: 'legal_entity_scope',
            key: 'property.unit-search',
            owningModuleId: 'property.registry',
            resourceType: 'property.unit',
          },
        ],
        shellContributions: emptyManifestInput().publicSurface.shellContributions,
      },
    });
    const registration = defineVerticalRuntimeRegistration({
      actions: [action],
      entrypoints: {
        api: { resource: () => Promise.resolve(apiValue) },
        components: {
          dashboard: () => Promise.resolve(componentValue),
        },
        pages: {},
        reports: {},
        search: {},
      },
      manifest,
      outboxWorkers: [],
    });
    const descriptors = extractVerticalRuntimeSafeDescriptors(registration);

    expect(manifest.publicSurface.actions[0]).toBe(action);
    expect(manifest.publicSurface.api.PropertyClient).toBe(apiValue);
    expect(manifest.publicSurface.api.PropertyDetail).toBe(parameterizedApiValue);
    expect(manifest.publicSurface.components.PropertyUnitCard).toBe(componentValue);
    expect(Object.keys(registration)).toEqual(['moduleId']);
    expect(getVerticalRuntimeActions(registration)[0]).toBe(action);
    const loadDashboard = getVerticalRuntimeEntrypoints(registration).components['dashboard'];
    expect(loadDashboard).toBeDefined();
    if (loadDashboard === undefined) {
      throw new Error('Expected assertion to hold');
    }
    expect(yield* Effect.promise(loadDashboard)).toBe(componentValue);
    expect(descriptors).toEqual({
      actions: [
        {
          accessDeclaration: fixtureActionAccess('property.registry'),
          actionKey: 'property.registry.create-unit',
          auditProfile: 'standard',
          entrypoint: action.descriptor.entrypoint,
          idempotency: 'required',
          legalEntityScope: 'optional',
          owningModuleId: 'property.registry',
          schemaVersion: '1',
        },
      ],
      moduleId: 'property.registry',
      operationContracts: [],
      outboxSubscriptions: [],
      shellContributions: emptyManifestInput().publicSurface.shellContributions,
    });
  }),
);

it('declares the Action keys the module may act for as an originator, exactly and without duplicates', () => {
  const declared = defineOntosModuleManifest({
    ...emptyManifestInput(),
    originatorActions: ['privacy.core.dispatch-privacy-measure'],
  });
  expect(declared.originatorActions).toEqual(['privacy.core.dispatch-privacy-measure']);
  expect(() =>
    defineOntosModuleManifest({ ...emptyManifestInput(), originatorActions: ['not an action key'] }),
  ).toThrow();
  expect(() =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      originatorActions: ['privacy.core.dispatch-privacy-measure', 'privacy.core.dispatch-privacy-measure'],
    }),
  ).toThrow();
});

it('declares the modules activation installs with it, carried into the deployment contract and validated there', () => {
  const declared = defineOntosModuleManifest({
    ...emptyManifestInput(),
    activation: { ...emptyManifestInput().activation, installsWith: ['commerce.tax'] },
  });
  expect(declared.activation.installsWith).toEqual(['commerce.tax']);
  expect(Object.isFrozen(declared.activation.installsWith)).toBe(true);
  expect(defineOntosModuleManifest(emptyManifestInput()).activation).not.toHaveProperty('installsWith');
  for (const installsWith of [['property.registry'], ['commerce.tax', 'commerce.tax'], ['not a module']]) {
    expect(() =>
      defineOntosModuleManifest({
        ...emptyManifestInput(),
        activation: { ...emptyManifestInput().activation, installsWith },
      }),
    ).toThrow();
  }
  const contract = {
    deployment: { appId: 'property-registry', buildMarker: 'build' },
    manifest: {
      activation: declared.activation,
      module: declared.module,
      publicSurface: { ...emptyManifestInput().publicSurface, actions: [], api: [], components: [] },
    },
    runtime: { outboxSubscriptions: [] },
    schemaVersion: ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
  };
  expect(decodeOntosModuleDeploymentContract(contract).manifest.activation.installsWith).toEqual(['commerce.tax']);
  expect(() =>
    decodeOntosModuleDeploymentContract({
      ...contract,
      manifest: {
        ...contract.manifest,
        activation: { ...contract.manifest.activation, installsWith: ['property.registry'] },
      },
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
});

it('declares the system workloads its own code registers: genuine registrations, once each, under its own id', () => {
  const registration = registerSystemWorkload({ jobKey: 'property.registry.archive-job' });
  const declared = defineOntosModuleManifest({ ...emptyManifestInput(), systemWorkloads: [registration] });
  expect(declared.systemWorkloads).toEqual([registration]);
  expect(Object.isFrozen(declared.systemWorkloads)).toBe(true);
  const refused =
    (systemWorkloads: NonNullable<Parameters<typeof defineOntosModuleManifest>[0]['systemWorkloads']>) => () =>
      defineOntosModuleManifest({ ...emptyManifestInput(), systemWorkloads });
  // A look-alike object is not the module's registration.
  expect(refused([{ allowServicePrincipal: false, jobKey: 'property.registry.archive-job' }])).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  // The key starts with the module's own id and a dot: another module's key, or one that only shares the root
  // segment of the id, is refused.
  for (const jobKey of ['commerce.catalog.archive-job', 'property.registry-job', 'property.other.archive-job']) {
    expect(refused([registerSystemWorkload({ jobKey })])).toThrow(
      expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
    );
  }
  expect(refused([registerSystemWorkload({ jobKey: 'property_registry_job' })])).toThrow();
  expect(refused([registration, registerSystemWorkload({ jobKey: 'property.registry.archive-job' })])).toThrow();
  // Core enrolls only a Principal of kind system for a declared workload.
  expect(
    refused([registerSystemWorkload({ allowServicePrincipal: true, jobKey: 'property.registry.archive-job' })]),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
});

it('declares the internal workloads its own server runs as: once each, in its own namespace, never a system workload', () => {
  const declared = defineOntosModuleManifest({
    ...emptyManifestInput(),
    internalWorkloads: ['property.registry-read'],
  });
  expect(declared.internalWorkloads).toEqual(['property.registry-read']);
  expect(Object.isFrozen(declared.internalWorkloads)).toBe(true);
  const refused = (internalWorkloads: readonly string[]) => () =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      internalWorkloads,
      systemWorkloads: [registerSystemWorkload({ jobKey: 'property.registry.archive-job' })],
    });
  expect(refused(['commerce.catalog-read'])).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(refused(['property_registry_read'])).toThrow();
  expect(refused(['property.registry-read', 'property.registry-read'])).toThrow();
  expect(refused(['property.registry.archive-job'])).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
});

it('rejects invalid identities, private fields, duplicates, cross-owner values, and undeclared references', () => {
  expect(() =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      module: { ...emptyManifestInput().module, id: 'property-registry' },
    }),
  ).toThrow();
  const privateRoutesInput = {
    ...emptyManifestInput(),
    privateRoutes: [],
  };
  expect(() => validateOntosModuleManifestFields(privateRoutesInput, privateRoutesInput.publicSurface)).toThrow();
  const dependenciesInput = {
    ...emptyManifestInput(),
    dependencies: { core: [], externalSystems: [], modules: [] },
  };
  expect(() => validateOntosModuleManifestFields(dependenciesInput, dependenciesInput.publicSurface)).toThrow();
  expect(() =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      activation: {
        ...emptyManifestInput().activation,
        supportedStates: ['inactive', 'inactive'],
      },
    }),
  ).toThrow();
  expect(() =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      publicSurface: {
        ...emptyManifestInput().publicSurface,
        actions: [createAction('billing.invoice')],
      },
    }),
  ).toThrow();
  expect(() =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      publicSurface: {
        ...emptyManifestInput().publicSurface,
        search: [
          {
            accessFiltering: 'tenant_scope',
            key: 'property.unit-search',
            owningModuleId: 'property.registry',
            resourceType: 'property.missing',
          },
        ],
      },
    }),
  ).toThrow();
  expect(() =>
    validateOntosModuleExecutableReferences(
      [
        {
          descriptor: {
            actionKey: 'property.registry.fake',
            auditProfile: 'minimal',
            idempotency: 'optional',
            legalEntityScope: 'optional',
            owningModuleKey: 'property.registry',
            schemaVersion: '1',
          },
        },
      ],
      [],
      [],
      [],
      'property.registry',
    ),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
  expect(() => validateOntosModuleExecutableReferences([], [42], [], [], 'property.registry')).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(() => validateOntosModuleExecutableReferences([], [], ['not-a-component'], [], 'property.registry')).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(() => validateOntosModuleExecutableReferences([], [], [], [{}], 'property.registry')).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
});

const searchableUnitSurface = (accessKey: string) => ({
  ...emptyManifestInput().publicSurface,
  resourceTypes: [
    {
      capabilities: {
        graphVisible: true,
        linkable: true,
        mediaAttachable: true,
        searchable: true,
        timelineVisible: true,
      },
      description: 'A physical unit',
      key: 'property.unit',
      label: 'Unit',
      owningModuleId: 'property.registry',
    },
  ] as const,
  search: [
    {
      accessFiltering: 'legal_entity_scope',
      accessKey,
      key: 'property.unit-search',
      owningModuleId: 'property.registry',
      resourceType: 'property.unit',
    },
  ] as const,
});

it('decides a search provider by the governed read of its own module (O27, CUTOVER-PLAN §3.2)', () => {
  const manifest = defineOntosModuleManifest({
    ...emptyManifestInput(),
    publicSurface: searchableUnitSurface('property.registry.unit.search'),
  });
  expect(manifest.publicSurface.search[0]?.accessKey).toBe('property.registry.unit.search');

  // Negative control: a provider is decided by a read of the module that owns the descriptor.
  expect(() =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      publicSurface: searchableUnitSurface('billing.invoice.unit.search'),
    }),
  ).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
  // Negative control: the key keeps the declaration grammar.
  expect(() =>
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      publicSurface: searchableUnitSurface('Property Registry Search'),
    }),
  ).toThrow();
});

it('deployment contract decoding is exact and versioned', () => {
  const contract = {
    deployment: { appId: 'property-registry', buildMarker: 'build-1' },
    manifest: {
      ...emptyManifestInput(),
      publicSurface: {
        actions: [],
        api: [],
        components: [],
        events: [],
        reports: [],
        resourceTypes: [],
        search: [],
        shellContributions: emptyManifestInput().publicSurface.shellContributions,
      },
    },
    runtime: { outboxSubscriptions: [] },
    schemaVersion: ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
  };

  expect(decodeOntosModuleDeploymentContract(contract)).toEqual(contract);
  expect(contract.schemaVersion).toBe('2');
  expect(() =>
    decodeOntosModuleDeploymentContract({
      ...contract,
      sourcePath: './private.ts',
    }),
  ).toThrow();
  expect(() =>
    decodeOntosModuleDeploymentContract({
      ...contract,
      manifest: {
        ...contract.manifest,
        dependencies: { core: [], externalSystems: [], modules: [] },
      },
    }),
  ).toThrow();
  expect(() => decodeOntosModuleDeploymentContract({ ...contract, schemaVersion: '0' })).toThrow();
  expect(() => decodeOntosModuleDeploymentContract({ ...contract, schemaVersion: '999' })).toThrow();
});

const createDeclaredAction = () =>
  defineAction(
    {
      accessDeclaration: {
        key: 'property.registry.unit.add-note',
        kind: 'action' as const,
        modes: ['run'] as const,
        placement: { group: 'units', level: 'basic' as const },
        risk: 'routine' as const,
        selectors: ['all'] as const,
      },
      accessEvidencePolicy: { captureMode: 'metadata_only' as const, policyKey: 'property.registry.read.v1' },
      accessFieldGroups: [
        {
          fieldClass: 'margins' as const,
          fields: ['unit.margin.amount'],
          key: 'property.registry.unit.read-margins',
          kind: 'field_write' as const,
          modes: ['run'] as const,
          placement: { group: 'units', level: 'manage' as const },
          risk: 'sensitive' as const,
          selectors: [] as const,
        },
      ],
      actionKey: 'property.registry.add-note',
      auditProfile: 'standard' as const,
      domainErrorSchema: Schema.Never,
      domainEvents: {},
      entrypoint: defineTenantModuleEntrypoint({
        access: 'write' as const,
        authorization: { kind: 'protected' as const },
        entrypointKey: 'property.registry.add-note',
        moduleKey: 'property.registry',
        role: 'action' as const,
      }),
      idempotency: 'required' as const,
      legalEntityScope: 'optional' as const,
      owningModuleKey: 'property.registry',
      payloadSchema: Schema.Struct({
        name: Schema.String,
        unit: Schema.optionalKey(Schema.Struct({ margin: Schema.Struct({ amount: Schema.Number }) })),
      }),
      policies: [],
      resultSchema: Schema.Struct({ id: Schema.String }),
      schemaVersion: '1',
    },
    ({ name }) => Effect.succeed({ id: name }),
  );

/** A machine-only Action: O59 replaces the human declaration with the workload marker. */
const createWorkloadAction = () => {
  const { accessDeclaration: strippedDeclaration, ...workloadAction } = createAction().descriptor;
  expect(strippedDeclaration?.key).toBe('property.registry.fixture.action');
  return defineAction(
    {
      ...workloadAction,
      accessWorkload: { reason: 'identity namespace provisioning only', workloads: ['property.machine-provisioner'] },
    },
    ({ name }) => Effect.succeed({ id: name }),
  );
};

const contractFor = (action: ReturnType<typeof createAction> | ReturnType<typeof createDeclaredAction>) => {
  const manifest = defineOntosModuleManifest({
    ...emptyManifestInput(),
    publicSurface: { ...emptyManifestInput().publicSurface, actions: [action] },
  });
  const registration = defineVerticalRuntimeRegistration({ actions: [action], manifest, outboxWorkers: [] });
  const [contract] = extractVerticalRuntimeSafeDescriptors(registration).actions;
  return contract;
};

it('projects every Action access carrier into the safe contract', () => {
  const declared = contractFor(createDeclaredAction());
  expect(declared?.accessDeclaration?.key).toBe('property.registry.unit.add-note');
  expect(declared?.accessFieldGroups?.map((group) => group.key)).toStrictEqual(['property.registry.unit.read-margins']);
  expect(declared === undefined ? undefined : Object.isFrozen(declared)).toBe(true);

  expect(contractFor(createAction())?.accessDeclaration?.key).toBe('property.registry.fixture.action');
  const workload = contractFor(createWorkloadAction());
  expect(workload?.accessWorkload?.reason).toBe('identity namespace provisioning only');
  expect(workload === undefined ? undefined : 'accessDeclaration' in workload).toBe(false);
});

it('refuses a protected Action contract that carries no access at all (O62)', () => {
  const bare = {
    actionKey: 'property.registry.bare',
    auditProfile: 'standard',
    entrypoint: {
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: 'property.registry.bare',
      moduleKey: 'property.registry',
      role: 'action',
      scope: 'tenant',
    },
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleId: 'property.registry',
    schemaVersion: '1',
  } as const;
  expect(Schema.is(OntosActionContractSchema)(bare)).toBe(false);
  expect(
    Schema.is(OntosActionContractSchema)({ ...bare, accessDeclaration: fixtureActionAccess('property.registry') }),
  ).toBe(true);
  expect(
    Schema.is(OntosActionContractSchema)({
      ...bare,
      accessWorkload: { reason: 'machine provisioning only', workloads: ['property.machine-provisioner'] },
    }),
  ).toBe(true);
});

const isolatedCookieTransport = () =>
  Object.freeze([
    Object.freeze({
      cookieNames: Object.freeze(['portal.session', '__Host-portal.proof']),
      realmPrefix: 'portal',
      routes: Object.freeze([Object.freeze({ method: 'POST' as const, path: '/api/portal-sign-in' })]),
    }),
  ]);

it('defines immutable cookie metadata before freezing the derived public surface and reuses frozen owner input', () => {
  const action = createAction();
  const read = createRead();
  const api = operationApi();
  const cookiePolicy = isolatedCookieTransport();
  const input = Object.freeze({
    ...emptyManifestInput(),
    publicSurface: Object.freeze({
      ...emptyManifestInput().publicSurface,
      actions: Object.freeze([action]),
      api: Object.freeze({ records: api }),
      apiCookieTransport: cookiePolicy,
      operationContracts: Object.freeze([
        Object.freeze({ apiKey: 'records', operationKey: 'property.lookup', registration: read }),
      ]),
    }),
  });
  const first = defineOntosModuleManifest(input);
  const again = defineOntosModuleManifest(input);
  expect(input.publicSurface.apiCookieTransport).toBe(cookiePolicy);
  expect(first).not.toBe(input);
  expect(first.publicSurface).not.toBe(input.publicSurface);
  expect(first.publicSurface.apiCookieTransport).not.toBe(cookiePolicy);
  expect(first.publicSurface.apiCookieTransport).toEqual(cookiePolicy);
  expect(again.publicSurface.apiCookieTransport).toEqual(cookiePolicy);
  expect(Object.isFrozen(first.publicSurface)).toBe(true);
  expect(Object.isFrozen(first.publicSurface.apiCookieTransport)).toBe(true);
  expect(Object.isFrozen(first.publicSurface.apiCookieTransport?.[0]?.routes[0])).toBe(true);
  expect(first.publicSurface.actions[0]).toBe(action);
  expect(again.publicSurface.actions[0]).toBe(action);
  expect(first.publicSurface.operationContracts?.[0]?.registration).toBe(read);
  expect(again.publicSurface.operationContracts?.[0]?.registration).toBe(read);
  expect(first.publicSurface.api.records).toBe(api);
  expect(isReadRegistration(first.publicSurface.operationContracts?.[0]?.registration)).toBe(true);
  expect(projectOntosModuleOperationContracts(first)).toEqual(projectOntosModuleOperationContracts(again));
});

for (const [name, policy] of [
  [
    'reserved staff realm',
    { cookieNames: ['staff.session'], realmPrefix: 'staff', routes: [{ method: 'POST', path: '/api/sign-in' }] },
  ],
  [
    'foreign cookie realm',
    { cookieNames: ['better-auth.session'], realmPrefix: 'portal', routes: [{ method: 'POST', path: '/api/sign-in' }] },
  ],
  [
    'wildcard route',
    { cookieNames: ['portal.session'], realmPrefix: 'portal', routes: [{ method: 'POST', path: '/api/*' }] },
  ],
  [
    'duplicate cookie',
    {
      cookieNames: ['portal.session', 'portal.session'],
      realmPrefix: 'portal',
      routes: [{ method: 'POST', path: '/api/sign-in' }],
    },
  ],
  [
    'duplicate route',
    {
      cookieNames: ['portal.session'],
      realmPrefix: 'portal',
      routes: [
        { method: 'POST', path: '/api/sign-in' },
        { method: 'POST', path: '/api/sign-in' },
      ],
    },
  ],
] as const) {
  it(`still refuses frozen cookie transport with ${name}`, () => {
    const input = Object.freeze({
      ...emptyManifestInput(),
      publicSurface: Object.freeze({
        ...emptyManifestInput().publicSurface,
        apiCookieTransport: Object.freeze([Object.freeze(policy)]),
      }),
    });
    expect(() => defineOntosModuleManifest(input)).toThrow();
  });
}

it('does not freeze caller-owned mutable cookie arrays or route metadata', () => {
  const route = { method: 'POST' as const, path: '/api/sign-in' };
  const policy = {
    cookieNames: ['portal.session'],
    realmPrefix: 'portal',
    routes: [route],
  };
  const input = {
    ...emptyManifestInput(),
    publicSurface: { ...emptyManifestInput().publicSurface, apiCookieTransport: [policy] },
  };
  const manifest = defineOntosModuleManifest(input);
  expect(Object.isFrozen(policy)).toBe(false);
  expect(Object.isFrozen(policy.cookieNames)).toBe(false);
  expect(Object.isFrozen(policy.routes[0])).toBe(false);
  policy.cookieNames.push('portal.second');
  route.path = '/api/other';
  expect(manifest.publicSurface.apiCookieTransport?.[0]?.cookieNames).toEqual(['portal.session']);
  expect(manifest.publicSurface.apiCookieTransport?.[0]?.routes).toEqual([{ method: 'POST', path: '/api/sign-in' }]);
});

const staffSearchRegistration = (unit: { moduleId: string; resourceType: string; writerModuleKey: string }) => ({
  declaration: {
    dimensions: ['legal-entity', 'record-key'],
    exactLookup: true,
    fieldGrantsInexpressible: false,
    legalEntityScope: 'required' as const,
    searchable: true,
  },
  fields: { body: ['notes'], identifiers: ['code'], secondary: ['address'], title: 'name' },
  unit,
});
const ownUnit = { moduleId: 'property.registry', resourceType: 'property.unit', writerModuleKey: 'property.registry' };
const staffSearchSurface = (staffSearch: readonly OntosStaffSearchRegistrationInput[]) => ({
  ...searchableUnitSurface('property.registry.unit.search'),
  staffSearch,
});

it('declares staff search registrations and carries them unchanged into the deployment contract', () => {
  const registration = staffSearchRegistration(ownUnit);
  const manifest = defineOntosModuleManifest({
    ...emptyManifestInput(),
    publicSurface: staffSearchSurface([registration]),
  });
  expect(manifest.publicSurface.staffSearch).toStrictEqual([registration]);
  expect(Object.isFrozen(manifest.publicSurface.staffSearch?.[0]?.fields.identifiers)).toBe(true);
  // A module without staff search keeps the slot absent.
  expect(defineOntosModuleManifest(emptyManifestInput()).publicSurface).not.toHaveProperty('staffSearch');

  const { resourceTypes, search } = manifest.publicSurface;
  const contract = {
    deployment: { appId: 'property-registry', buildMarker: 'build-1' },
    manifest: {
      ...emptyManifestInput(),
      publicSurface: {
        actions: [],
        api: [],
        components: [],
        events: [],
        reports: [],
        resourceTypes,
        search,
        shellContributions: emptyManifestInput().publicSurface.shellContributions,
        staffSearch: manifest.publicSurface.staffSearch,
      },
    },
    runtime: { outboxSubscriptions: [] },
    schemaVersion: ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
  };
  const decoded = decodeOntosModuleDeploymentContract(contract);
  expect(decoded.manifest.publicSurface.staffSearch).toStrictEqual([registration]);
  const wire = Schema.fromJsonString(OntosModuleDeploymentContractSchema);
  expect(Schema.decodeSync(wire)(Schema.encodeSync(wire)(decoded))).toStrictEqual(decoded);

  // The serialized slot keeps strict keys and the same ownership and uniqueness rules.
  const withStaffSearch = (staffSearch: readonly object[]) => ({
    ...contract,
    manifest: { ...contract.manifest, publicSurface: { ...contract.manifest.publicSurface, staffSearch } },
  });
  expect(() => decodeOntosModuleDeploymentContract(withStaffSearch([{ ...registration, listRead: {} }]))).toThrow();
  expect(() => decodeOntosModuleDeploymentContract(withStaffSearch([registration, registration]))).toThrow();
  expect(() =>
    decodeOntosModuleDeploymentContract(
      withStaffSearch([staffSearchRegistration({ ...ownUnit, moduleId: 'billing.invoice' })]),
    ),
  ).toThrow();
});

it('refuses duplicate, foreign, foreign-written, undeclared and widened staff search registrations', () => {
  const define = (staffSearch: readonly ReturnType<typeof staffSearchRegistration>[]) => () =>
    defineOntosModuleManifest({ ...emptyManifestInput(), publicSurface: staffSearchSurface(staffSearch) });
  expect(define([staffSearchRegistration(ownUnit), staffSearchRegistration(ownUnit)])).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(define([staffSearchRegistration({ ...ownUnit, moduleId: 'billing.invoice' })])).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(define([staffSearchRegistration({ ...ownUnit, writerModuleKey: 'billing.invoice' })])).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(define([staffSearchRegistration({ ...ownUnit, resourceType: 'property.building' })])).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
});

const UNIT_NOTES_GATE = 'property.registry.unit.read-notes';
const notesGroup = {
  fieldClass: 'notes',
  fields: ['notes'],
  key: UNIT_NOTES_GATE,
  kind: 'field_read' as const,
  modes: ['run' as const],
  placement: { group: 'property', level: 'extended' as const },
  risk: 'sensitive' as const,
  selectors: [],
};

/** The owner's governed LIST read of units, with one field read group over the notes. */
const unitListRead = (
  overrides: {
    readonly accessKind?: 'detail' | 'list';
    readonly legalEntityScope?: 'optional' | 'required';
    readonly notesFields?: readonly string[];
    readonly owner?: string;
    readonly resource?: string;
    readonly returnsCode?: boolean;
  } = {},
) => {
  const owner = overrides.owner ?? 'property.registry';
  const item = {
    address: Schema.String,
    name: Schema.String,
    notes: Schema.optionalKey(Schema.String),
  };
  // A caller without the group receives no `code`, so a group naming it needs it optional (O17).
  const code = overrides.notesFields?.includes('code') === true ? Schema.optionalKey(Schema.String) : Schema.String;
  return defineRead(
    {
      accessDeclaration: { ...fixtureReadAccess(owner), key: `${owner}.${overrides.resource ?? 'unit'}.list` },
      accessFieldGroups: [
        { ...notesGroup, fields: overrides.notesFields ?? notesGroup.fields, key: `${owner}.unit.read-notes` },
      ],
      accessKind: overrides.accessKind ?? 'list',
      entrypoint: defineTenantModuleEntrypoint({
        access: 'read',
        authorization: { kind: 'protected' },
        entrypointKey: `${owner}.api.units`,
        moduleKey: owner,
        role: 'api',
      }),
      evidencePolicy: { captureMode: 'metadata_only', policyKey: `${owner}.units.evidence.v1` },
      inputSchema: Schema.Struct({}),
      legalEntityScope: overrides.legalEntityScope ?? 'required',
      owningModuleKey: owner,
      policies: [],
      readKey: `${owner}.api.units`,
      resultSchema: Schema.Array(Schema.Struct(overrides.returnsCode === false ? item : { ...item, code })),
      schemaVersion: '1',
    },
    () => Effect.succeed({ evidence: { resultCount: 0 }, result: [] }),
    () => Effect.succeed({}),
  );
};

const coveringGates = (notes: readonly string[] = [UNIT_NOTES_GATE], code: readonly string[] = []) => [
  { field: 'name', gates: [] },
  { field: 'address', gates: [] },
  { field: 'notes', gates: notes },
  { field: 'code', gates: code },
];

type BoundListRead = NonNullable<OntosStaffSearchRegistrationInput['listRead']>;

const boundSurface = (listRead: BoundListRead) =>
  staffSearchSurface([{ ...staffSearchRegistration(ownUnit), listRead }]);

const defineBound = (listRead: BoundListRead) => () =>
  defineOntosModuleManifest({ ...emptyManifestInput(), publicSurface: boundSurface(listRead) });

const projectAdmissions = (listRead?: BoundListRead) =>
  projectOntosStaffSearchRegistrations(
    defineOntosModuleManifest({
      ...emptyManifestInput(),
      publicSurface:
        listRead === undefined ? staffSearchSurface([staffSearchRegistration(ownUnit)]) : boundSurface(listRead),
    }),
  )?.map(admitCoreSearchStaffRegistration);

it('resolves a staff unit list read against the read registration and publishes its descriptor binding', () => {
  const read = unitListRead();
  const manifest = defineOntosModuleManifest({
    ...emptyManifestInput(),
    publicSurface: boundSurface({ fieldGates: coveringGates(), read }),
  });
  // The in-process manifest keeps the read registration itself; the deployment form is projected from it.
  expect(manifest.publicSurface.staffSearch?.[0]?.listRead?.read).toBe(read);
  const [projected] = projectOntosStaffSearchRegistrations(manifest) ?? [];
  expect(projected?.listRead).toStrictEqual({
    accessDeclaration: read.descriptor.accessDeclaration,
    accessFieldGroups: read.descriptor.accessFieldGroups,
    fieldGates: coveringGates(),
    readKey: 'property.registry.api.units',
  });
  expect(projected === undefined ? undefined : admitCoreSearchStaffRegistration(projected)).toStrictEqual({
    kind: 'indexed',
  });

  const { resourceTypes, search } = manifest.publicSurface;
  const contract = {
    deployment: { appId: 'property-registry', buildMarker: 'build-1' },
    manifest: {
      ...emptyManifestInput(),
      publicSurface: {
        ...emptyManifestInput().publicSurface,
        api: [],
        components: [],
        resourceTypes,
        search,
        staffSearch: projectOntosStaffSearchRegistrations(manifest),
      },
    },
    runtime: { outboxSubscriptions: [] },
    schemaVersion: ONTOS_MODULE_CONTRACT_SCHEMA_VERSION,
  };
  expect(decodeOntosModuleDeploymentContract(contract).manifest.publicSurface.staffSearch?.[0]?.listRead?.readKey).toBe(
    'property.registry.api.units',
  );
  // An installed contract whose binding is incoherent is refused, never classified weaker.
  const tampered = (listRead: { readonly fieldGates?: BoundListRead['fieldGates']; readonly readKey?: string }) => ({
    ...contract,
    manifest: {
      ...contract.manifest,
      publicSurface: {
        ...contract.manifest.publicSurface,
        staffSearch: [{ ...projected, listRead: { ...projected?.listRead, ...listRead } }],
      },
    },
  });
  expect(() => decodeOntosModuleDeploymentContract(tampered({ readKey: 'billing.invoice.api.units' }))).toThrow();
  expect(() => decodeOntosModuleDeploymentContract(tampered({ fieldGates: coveringGates().slice(1) }))).toThrow();
  expect(() =>
    decodeOntosModuleDeploymentContract(tampered({ fieldGates: coveringGates(['property.registry.unit.read-other']) })),
  ).toThrow();
  // An installed binding that drops the gate governing a mapped field is refused, never indexed without it.
  expect(() => decodeOntosModuleDeploymentContract(tampered({ fieldGates: coveringGates([]) }))).toThrow();
  // So is one whose declaration governs another resource of the same owner.
  const building = unitListRead({ resource: 'building' }).descriptor.accessDeclaration;
  expect(() =>
    decodeOntosModuleDeploymentContract({
      ...contract,
      manifest: {
        ...contract.manifest,
        publicSurface: {
          ...contract.manifest.publicSurface,
          staffSearch: [{ ...projected, listRead: { ...projected?.listRead, accessDeclaration: building } }],
        },
      },
    }),
  ).toThrow();
});

it('refuses a staff list read of another owner, of another company scope, that lists nothing or covers fields wrongly', () => {
  const define = defineBound;
  // A copied declaration is not a binding: the owner names the read registration itself.
  const copied = {
    accessDeclaration: fixtureReadAccess('property.registry'),
    fieldGates: coveringGates(),
    read: unitListRead(),
  };
  expect(define(copied)).toThrow(expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }));
  expect(define({ fieldGates: coveringGates(), read: unitListRead({ legalEntityScope: 'optional' }) })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(define({ fieldGates: coveringGates(), read: unitListRead({ owner: 'billing.invoice' }) })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  // A unit its owner lists nowhere is decided under the governed detail read that opens one record.
  expect(define({ fieldGates: coveringGates(), read: unitListRead({ accessKind: 'detail' }) })).not.toThrow();
  expect(define({ fieldGates: coveringGates().slice(1), read: unitListRead() })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(define({ fieldGates: [...coveringGates(), { field: 'name', gates: [] }], read: unitListRead() })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  expect(define({ fieldGates: coveringGates(['property.registry.unit.read-other']), read: unitListRead() })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  // The notes are governed by the read's notes group: leaving that gate out would expose them to a caller denied it.
  expect(define({ fieldGates: coveringGates([]), read: unitListRead() })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  // A real LIST read of the same owner, for another of its resources, is not this unit's list read.
  expect(define({ fieldGates: coveringGates(), read: unitListRead({ resource: 'building' }) })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  // A mapped field the read does not return cannot be proved ungoverned.
  expect(define({ fieldGates: coveringGates(), read: unitListRead({ returnsCode: false }) })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
});

it('admits a registration as indexed only with a representable bound list read', () => {
  const project = projectAdmissions;
  // Absent binding: the owner serves an exact lookup, so the unit is exact-lookup only, never indexed.
  expect(project()?.[0]?.kind).toBe('exact-lookup-only');
  // A gated identifier cannot be hidden by any weight class.
  expect(
    project({
      fieldGates: coveringGates([UNIT_NOTES_GATE], [UNIT_NOTES_GATE]),
      read: unitListRead({ notesFields: ['notes', 'code'] }),
    })?.[0]?.kind,
  ).toBe('exact-lookup-only');
  expect(project({ fieldGates: coveringGates(), read: unitListRead() })?.[0]?.kind).toBe('indexed');
});

it('refuses a gate over a field its group does not name, which no release could later see removed', () => {
  // `code` is derived from the protected notes: the group has to name it beside them.
  const aliased = coveringGates([UNIT_NOTES_GATE], [UNIT_NOTES_GATE]);
  expect(defineBound({ fieldGates: aliased, read: unitListRead() })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
  const recorded = unitListRead({ notesFields: ['notes', 'code'] });
  expect(defineBound({ fieldGates: aliased, read: recorded })).not.toThrow();
  // Once the group names it, dropping the registration's gate is refused as well.
  expect(defineBound({ fieldGates: coveringGates(), read: recorded })).toThrow(
    expect.objectContaining({ _tag: 'OntosModuleManifestValidationError' }),
  );
});
