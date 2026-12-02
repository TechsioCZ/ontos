import { readFileSync } from 'node:fs';
import { NodeServices } from '@effect/platform-node';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { hasValidGovernedHttpCompositionRootStaged as hasValidGovernedHttpCompositionRoot } from '../../generated-governed-http-boundary.mts';
import {
  discoverOntosModuleEffect,
  formatGeneratedMutationContent,
  isModuleManifestImport,
  MODULE_MANIFEST_IMPORT_SLOT_END,
  MODULE_MANIFEST_IMPORT_SLOT_START,
  MODULE_REGISTRATION_IMPORT_SLOT_START,
  readGeneratedSlotEntries,
  validRuntimeDeclarationViews,
} from '../shared.mts';

const readOwner = (path: string) => readFileSync(new URL(`../../../verticals/${path}`, import.meta.url), 'utf-8');
const backend = readOwner('party-registry/vertical.runtime-declaration.ts');
const manifest = readOwner('party-registry/vertical.manifest.ts');
const registration = readOwner('party-registry/vertical.registration.ts');
const fullSurfaceSpread = '...partyRegistryRuntimeManifest.publicSurface,';
const mcpProperty = 'mcp: partyRegistryMcpContribution,';
const validateParty = (backendSource = backend, manifestSource = manifest, registrationSource = registration) =>
  validRuntimeDeclarationViews(backendSource, manifestSource, registrationSource, 'partyRegistry', 'party.registry');

it('accepts the actual full Party manifest with its optional MCP contribution and without MCP', () => {
  expect(manifest).toContain(mcpProperty);
  expect(validateParty()).toBe(true);
  expect(validateParty(backend, manifest.replace(mcpProperty, ''))).toBe(true);
});

it('accepts registered-call metadata on the shared backend owner without admitting unknown authority fields', () => {
  const calls = 'registeredWorkloadCalls: partyRegistryRegisteredWorkloadCalls,';
  expect(backend).toContain(calls);
  expect(manifest).not.toContain(calls);
  expect(validateParty()).toBe(true);
  for (const invalid of [
    backend.replace(calls, `${calls}\n  ${calls}`),
    backend.replace(calls, '[registeredWorkloadCalls]: partyRegistryRegisteredWorkloadCalls,'),
    backend.replace(calls, `${calls}\n  unknownBackendAuthority: [],`),
  ]) {
    expect(invalid).not.toBe(backend);
    expect(() => validateParty(invalid)).toThrow(/shared declaration provenance/u);
  }
});

const sharedReadImports = `import {
  sourceProcessingEligibilityRead,
  sourceProcessingEligibilitySetRead,
} from './src/api/source-processing-eligibility.read.ts';`;
const withSlotImport = (slot: string, entry: string) => backend.replace(slot, `${slot}\n${entry}`);

it('accepts the actual Privacy declaration with independently governed owner Reads', () => {
  const privacyBackend = readOwner('privacy/vertical.runtime-declaration.ts');
  expect(privacyBackend).toContain(
    "import { sourceProcessingEligibilityRead } from './src/api/source-processing-eligibility.read.ts';",
  );
  expect(privacyBackend).toContain(
    "import { sourceProcessingEligibilitySetRead } from './src/api/source-processing-eligibility-set.read.ts';",
  );
  expect(
    validRuntimeDeclarationViews(
      privacyBackend,
      readOwner('privacy/vertical.manifest.ts'),
      readOwner('privacy/vertical.registration.ts'),
      'privacy',
      'privacy.core',
    ),
  ).toBe(true);
});

it.effect('accepts formatter-merged multiline named Reads in both shared declaration import slots', () =>
  Effect.gen(function* validateFormattedImports() {
    for (const slot of [MODULE_MANIFEST_IMPORT_SLOT_START, MODULE_REGISTRATION_IMPORT_SLOT_START]) {
      const mergedImport =
        "import { sourceProcessingEligibilityRead, sourceProcessingEligibilitySetRead } from './src/api/source-processing-eligibility.read.ts';";
      const formatted = yield* formatGeneratedMutationContent(
        '/workspace/verticals/party-registry/vertical.runtime-declaration.ts',
        withSlotImport(slot, mergedImport),
      );
      expect(formatted).toContain(sharedReadImports);
      expect(validateParty(formatted)).toBe(true);
      expect(validateParty(withSlotImport(slot, sharedReadImports.replaceAll('\n', ' ')))).toBe(true);
    }
  }),
);

it('rejects non-value, aliased, foreign, malformed and non-import entries in both shared declaration slots', () => {
  const path = './src/api/source-processing-eligibility.read.ts';
  for (const slot of [MODULE_MANIFEST_IMPORT_SLOT_START, MODULE_REGISTRATION_IMPORT_SLOT_START]) {
    for (const entry of [
      `import { sourceProcessingEligibilityRead, sourceProcessingEligibilitySetRead as renamedRead } from '${path}';`,
      `import { sourceProcessingEligibilityRead as sourceProcessingEligibilityRead } from '${path}';`,
      `import type { sourceProcessingEligibilityRead } from '${path}';`,
      `import { sourceProcessingEligibilityRead, type sourceProcessingEligibilitySetRead } from '${path}';`,
      `import sourceProcessingEligibilityRead from '${path}';`,
      `import defaultRead, { sourceProcessingEligibilityRead } from '${path}';`,
      `import * as sourceProcessingEligibilityRead from '${path}';`,
      `import { sourceProcessingEligibilityRead, sourceProcessingEligibilitySetRead } from '../foreign/src/api/source-processing-eligibility.read.ts';`,
      `import { sourceProcessingEligibilityRead } from '@app/foreign/src/api/source-processing-eligibility.read.ts';`,
      `import { sourceProcessingEligibilityRead } from './src/api/../private.read.ts';`,
      `import { sourceProcessingEligibilityRead, privateHandler } from '${path}';`,
      `import { sourceProcessingEligibilityRead } from './src/actions/source-processing-eligibility.action.ts';`,
      `import '${path}';`,
      `import {} from '${path}';`,
      `import { sourceProcessingEligibilityRead } from '${path}' with { type: 'json' };`,
      `import { sourceProcessingEligibilityRead } from '${path}' with {};`,
      `import { sourceProcessingEligibilityRead } from '${path}' assert {};`,
      `${sharedReadImports}\nconst unrelated = true;`,
      `${sharedReadImports}\nexport { sourceProcessingEligibilityRead };`,
      `${sharedReadImports}\nimport { brokenRead, } from ;`,
    ]) {
      expect(() => validateParty(withSlotImport(slot, entry))).toThrow(/shared declaration provenance/u);
    }
  }
});

it('does not permit MCP on the backend-only view or unknown/duplicate/computed full-surface keys', () => {
  const withBackendMcp = backend.replace('publicSurface: {', 'publicSurface: { mcp: partyRegistryMcpContribution,');
  expect(withBackendMcp).not.toBe(backend);
  expect(() => validateParty(withBackendMcp)).toThrow(/shared declaration provenance/u);
  for (const invalid of [
    manifest.replace(fullSurfaceSpread, `${fullSurfaceSpread}\n  unrelated: [],`),
    manifest.replace(mcpProperty, `${mcpProperty}\n  ${mcpProperty}`),
    manifest.replace(mcpProperty, '[mcp]: partyRegistryMcpContribution,'),
  ]) {
    expect(invalid).not.toBe(manifest);
    expect(() => validateParty(backend, invalid)).toThrow(/shared declaration provenance/u);
  }
});

it('retains exact owner imports, module identity, declaration spreads and registration provenance', () => {
  for (const [b, m, r] of [
    [
      backend,
      manifest.replace("from './vertical.runtime-declaration.ts'", "from '../foreign/vertical.runtime-declaration.ts'"),
      registration,
    ],
    [backend, manifest.replace(fullSurfaceSpread, '...foreignRuntimeManifest.publicSurface,'), registration],
    [backend.replace("id: 'party.registry'", "id: 'foreign.module'"), manifest, registration],
    [backend, manifest, registration.replace('...partyRegistryRuntimeDeclaration,', '...foreignRuntimeDeclaration,')],
  ]) {
    expect([b, m, r]).not.toEqual([backend, manifest, registration]);
    expect(() => validateParty(b, m, r)).toThrow(/shared declaration provenance/u);
  }
});

it('accepts exact owned business permissions in the current Merchandise manifest slot', () => {
  const imports = readGeneratedSlotEntries(
    readOwner('merchandise/vertical.manifest.ts'),
    MODULE_MANIFEST_IMPORT_SLOT_START,
    MODULE_MANIFEST_IMPORT_SLOT_END,
  );
  expect(imports.length).toBeGreaterThan(0);
  expect(imports.every(isModuleManifestImport)).toBe(true);
});

it('rejects mismatched permission identities and foreign developer imports in the canonical manifest slot', () => {
  for (const entry of [
    "import { merchandiseReadAllPermission } from './shared/permissions/merchandise-read-all.ts';",
    "import { merchandiseWriteAllPermission } from './shared/permissions/merchandise-write-all.ts';",
    "import { merchandiseReadAllPermission } from './shared/permissions/merchandise-write-all.ts';",
    "import { merchandiseWriteAllPermission } from './shared/permissions/merchandise-read-all.ts';",
    "import { merchandiseReadAllPermission } from '../foreign/shared/permissions/merchandise-read-all.ts';",
    "import { fakeRead } from '../foreign/src/api/fake.read.ts';",
    "import { recordsRead } from './src/services/records.read.ts';",
    "import { fakeAction } from '../foreign/src/actions/fake.action.ts';",
  ]) {
    expect(isModuleManifestImport(entry)).toBe(false);
  }
});

it.effect('actual owner discovery reaches the legitimate shared MCP declaration without writing owner files', () =>
  Effect.gen(function* discoverPartyOwner() {
    const root = new URL('../../../', import.meta.url).pathname;
    const discovered = yield* discoverOntosModuleEffect(root, 'party-registry');
    expect(discovered.runtimeDeclaration?.content).toContain('export const partyRegistryRuntimeManifest');
    expect(discovered.moduleId).toBe('party.registry');
  }).pipe(Effect.provide(NodeServices.layer)),
);

const crmApi = readOwner('crm/shared/api.ts');
const crmRoot = readOwner('crm/api/index.ts');
const crmBackendRegistration = 'crmBackendRegistration';
const runtimeCall = 'const apiRuntime = makeCrmApiRuntime();';
const factoryStart = 'export const makeCrmApiRuntime = () =>';
const handlers = 'handlers: governedResolvedApiHandlersLive,';

it('accepts the actual executed zero-argument CRM assembler factory and resolves bindings rather than names', () => {
  expect(
    validRuntimeDeclarationViews(
      readOwner('crm/vertical.runtime-declaration.ts'),
      readOwner('crm/vertical.manifest.ts'),
      readOwner('crm/vertical.registration.ts'),
      'crm',
      'demo.crm',
    ),
  ).toBe(true);
  expect(hasValidGovernedHttpCompositionRoot(crmApi, crmRoot)).toBe(false);
  expect(crmRoot).toContain(factoryStart);
  expect(crmRoot).toContain(runtimeCall);
  expect(hasValidGovernedHttpCompositionRoot(crmApi, crmRoot, crmBackendRegistration)).toBe(true);
});

it('rejects unused/wrong factories, wrong handlers, mismatched arguments and unbound default calls', () => {
  for (const invalid of [
    crmRoot.replace('../vertical.runtime-declaration.ts', '../foreign.runtime-declaration.ts'),
    crmRoot.replaceAll(crmBackendRegistration, 'foreignBackendRegistration'),
    crmRoot.replace(runtimeCall, 'const apiRuntime = unrelatedRuntime;'),
    crmRoot.replace(
      runtimeCall,
      'export const unrelatedFactory = () => Effect.succeed(null);\nconst apiRuntime = unrelatedFactory();',
    ),
    crmRoot.replace(handlers, 'handlers: apiHandlersLive,'),
    crmRoot.replace('api: crmApi,', 'api: unrelatedApi,'),
    crmRoot.replace('export default apiRuntime;', 'export default makeCrmApiRuntime();'),
    crmRoot.replace(runtimeCall, 'const apiRuntime = makeCrmApiRuntime(unboundInput);'),
    crmRoot.replace(factoryStart, 'export const makeCrmApiRuntime = (unboundInput: unknown) =>'),
    crmRoot.replace("from '@modern-js/bff-effect/assembly'", "from './counterfeit-assembly.ts'"),
    crmRoot.replace(
      "from '@app/core-runtime/modules/active-application-composition'",
      "from './counterfeit-composition.ts'",
    ),
    crmRoot.replace(
      'GovernedReadLayer.mergeAll(apiHandlersLive, governedReadApiHandlersLive)',
      'apiHandlersLive.pipe(GovernedReadLayer.provide(governedReadApiHandlersLive))',
    ),
  ]) {
    expect(invalid).not.toBe(crmRoot);
    expect(hasValidGovernedHttpCompositionRoot(crmApi, invalid, crmBackendRegistration)).toBe(false);
  }
});
