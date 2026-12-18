import {
  accessCatalogOwnerPin,
  readApprovedAccessCatalog,
} from '../../packages/core-runtime/src/access/catalog/approval.ts';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Predicate, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { compileFullAccessRole } from '@app/core-runtime/access/bootstrap';
import { buildAccessCatalogRelease } from '@app/core-runtime/access/catalog';
import { ModuleKeySchema } from '@app/core-runtime/access/ids';

import {
  AUTHORIZATION_CATALOG_ARTIFACT_PATH,
  AccessCatalogArtifactDescriptorSchema,
  AccessCatalogArtifactModulesSchema,
  AccessCatalogArtifactSchema,
  checkAccessCatalogArtifact,
  declaredDelegatedCallers,
  readAccessCatalogArtifact,
  readAccessCatalogArtifactDocument,
  renderAccessCatalogArtifact,
  sortAccessCatalogModules,
  writeAccessCatalogArtifact,
} from '../authorization-catalog-artifact.mts';
import { scopeVersionIssue } from '../authorization/legacy-scope.mts';
import { decodeTopologyCallerAppIds } from '../authorization-catalog.mts';
import { loadStageAccessModules, stageAccessModulesFromSources } from '../stage-access-catalog.mts';

const RECEIVING_HOST = 'receiving-host';
const STATIC_CALLERS_SOURCE = "'commerce-order', 'catalog'";
const CATALOG_APP_ID = 'catalog';
const STATIC_CALLER_APP_IDS = [CATALOG_APP_ID, 'commerce-order'];
const REPORT_SCRIPT = fileURLToPath(new URL('../authorization-catalog-report.mts', import.meta.url));
const CHECKOUT_TOPOLOGY = fileURLToPath(new URL('../../topology/reference-topology.json', import.meta.url));
/** The callers this checkout's topology declares, read the way the bootstrap reads them. */
const TOPOLOGY_CALLERS = Result.getOrThrow(decodeTopologyCallerAppIds(readFileSync(CHECKOUT_TOPOLOGY, 'utf-8')));

const ZETA_ACTION_FILE = 'verticals/zeta/src/actions/alpha.action.ts';
const ALPHA_ACTION_FILE = 'verticals/alpha/src/actions/beta.action.ts';

const actionSource = (moduleKey: string, key: string, slug: string) => `
const MODULE_KEY = '${moduleKey}' as const;
const ACTION_KEY = '${key}' as const;
export const ${slug}Action = defineAction(
  {
    accessDeclaration: {
      key: '${key}',
      kind: 'action',
      meaningVersion: 'scope.required',
      modes: ['run'],
      placement: { group: 'tooling', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    legalEntityScope: 'required',
    actionKey: ACTION_KEY,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: ACTION_KEY,
      moduleKey: MODULE_KEY,
      role: 'action',
    }),
  },
  handler,
);
`;

const retainedOwner = 'zeta.core';
const freshOwner = 'alpha.core';
const shellOwner = 'shell-super-app';
const ZETA_ACTION_SOURCE = actionSource(retainedOwner, 'zeta.core.thing.do', 'alpha');
const ALPHA_CAPABILITY_KEY = 'alpha.core.thing.do';

const catalogOf = (sources: readonly { readonly file: string; readonly source: string }[]) =>
  Effect.gen(function* modulesOfEffect() {
    const catalog = yield* stageAccessModulesFromSources(sources, TOPOLOGY_CALLERS);
    // The scan hands the modules over as data; the same decode the artifact writes pins the type.
    const modules = yield* Schema.decodeUnknownEffect(AccessCatalogArtifactModulesSchema)(catalog.modules);
    return { ...catalog, modules };
  });
const modulesOf = (sources: readonly { readonly file: string; readonly source: string }[]) =>
  catalogOf(sources).pipe(Effect.map(({ modules }) => modules));
const renderSources = (sources: readonly { readonly file: string; readonly source: string }[]) =>
  catalogOf(sources).pipe(
    Effect.flatMap(({ declaredWorkloadKeys, modules }) => renderAccessCatalogArtifact(modules, declaredWorkloadKeys)),
  );

const ACTOR_ACTION_FILE = 'verticals/alpha/src/actions/actor.action.ts';
const actorActionSource = (callers: string, subjectWorkloads?: string) => `
const MODULE_KEY = 'alpha.core' as const;
const ACTION_KEY = 'alpha.core.thing.do' as const;
export const actorAction = defineAction(
  {
    accessActor: {
      callers: [${callers}],
      reason: 'the commerce module finalizes a buyer order through this action',
      subject: 'identity',${
        subjectWorkloads === undefined
          ? ''
          : `
      subjectWorkloads: [${subjectWorkloads}],`
      }
    },
    accessDeclaration: {
      key: 'alpha.core.thing.do',
      kind: 'action',
      meaningVersion: 'scope.required',
      modes: ['run'],
      placement: { group: 'tooling', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    legalEntityScope: 'required',
    actionKey: ACTION_KEY,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: ACTION_KEY,
      moduleKey: MODULE_KEY,
      role: 'action',
    }),
  },
  handler,
);
`;

const machineWorkloadKey = 'alpha.machine';
const intakeWorkloadKey = 'demo.crm.party-intake';
const workloadActorSource = (extraCarrier = '') => `
export const purposeAction = defineAction({
  accessActor: {
    callers: ['crm'],
    subject: 'workload',
    subjectWorkloads: [${JSON.stringify(intakeWorkloadKey)}],
    reason: 'Only the registered producer workload may invoke this Party purpose',
  },
  ${extraCarrier}
  actionKey: 'party.registry.create-crm-client-party',
  entrypoint: defineTenantModuleEntrypoint({
    access: 'write',
    authorization: { kind: 'protected' },
    entrypointKey: 'party.registry.create-crm-client-party',
    moduleKey: 'party.registry',
    role: 'action',
  }),
}, handler);
`;
const PURPOSE_ACTION_FILE = 'verticals/party-registry/src/actions/create-crm-client-party.action.ts';
const workloadActionSource = (workloads: string) =>
  actionSource(freshOwner, ALPHA_CAPABILITY_KEY, 'machine').replace(
    /^ {4}accessDeclaration: \{[\s\S]*?^ {4}\},\n/mu,
    `    accessWorkload: { reason: 'Only the reviewed machine performs this purpose', workloads: [${workloads}] },\n`,
  );

/** A disposable workspace root; the bootstrap reads the root's own topology, so the checkout's is copied in. */
const makeTempRoot = async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ontos-catalog-artifact-'));
  await mkdir(path.join(root, 'topology'), { recursive: true });
  await copyFile(CHECKOUT_TOPOLOGY, path.join(root, 'topology', 'reference-topology.json'));
  return root;
};

const withTempRoot = <A, E, R>(use: (root: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(Effect.promise(makeTempRoot), use, (root) =>
    Effect.promise(() => rm(root, { force: true, recursive: true })),
  );

const forbiddenMarker = 'scope.forbidden';

it.effect('binds a previously required Action to the scope in its owner meaningVersion', () =>
  Effect.gen(function* verifiesScopeChange() {
    const source = actionSource('party.registry', 'party.registry.organization-engagement.attach', 'attach');
    const scan = (scope: string, version: string) =>
      stageAccessModulesFromSources(
        [
          {
            file: 'verticals/party-registry/src/actions/attach-organization-engagement.action.ts',
            source: source
              .replace("legalEntityScope: 'required'", `legalEntityScope: ${scope}`)
              .replace("meaningVersion: 'scope.required',", version),
          },
        ],
        TOPOLOGY_CALLERS,
      );
    expect(JSON.stringify(yield* scan("'required'", ''))).not.toContain('meaningVersion');
    for (const version of ['', "meaningVersion: 'scope.required',", "meaningVersion: 'v2',"]) {
      expect((yield* Effect.flip(scan("'forbidden'", version))).reason).toContain(forbiddenMarker);
    }
    const changed = yield* scan("'forbidden'", "meaningVersion: 'scope.forbidden.v2',");
    expect(JSON.stringify(changed)).toContain('scope.forbidden.v2');
    expect((yield* Effect.flip(scan("'required'", "meaningVersion: 'scope.forbidden.v2',"))).reason).toContain(
      'scope.required',
    );
    for (const expression of ['resolveScope()', "'required', ...overrides", "'required', [name]: actual"]) {
      expect((yield* Effect.flip(scan(expression, ''))).reason).toContain('legalEntityScope');
    }
  }),
);

it('retains reviewed legacy rename scope after lineage expires and refuses forged scope evidence', () => {
  const prior = 'party.registry.organization-engagement.attach';
  const next = 'party.registry.organization-engagement.link';
  const opposite = 'core.modules.tenant-module.change-state';
  const rename = { key: next, renamedFrom: [prior], scope: 'required' } as const;
  const entry = { key: next, lineage: { renamedFrom: [prior] } };
  expect(scopeVersionIssue('required', [entry])).toContain('scope.required');
  expect(scopeVersionIssue('required', [entry], [rename])).toBeUndefined();
  expect(scopeVersionIssue('required', [{ key: next }], [rename])).toBeUndefined();
  expect(scopeVersionIssue('forbidden', [{ key: next }], [rename])).toContain(forbiddenMarker);
  expect(scopeVersionIssue('forbidden', [{ key: prior, lineage: { renamedFrom: [opposite] } }])).toContain(
    'scope.forbidden',
  );
  for (const predecessor of [opposite, 'party.registry.unknown.attach']) {
    const renamedFrom = [prior, predecessor];
    expect(scopeVersionIssue('required', [{ key: next, lineage: { renamedFrom } }], [rename])).toBeDefined();
    expect(scopeVersionIssue('required', [entry], [{ ...rename, renamedFrom }])).toBeDefined();
  }
  expect(scopeVersionIssue('required', [entry], [{ ...rename, key: opposite }])).toBeDefined();
});

it.effect('orders modules and descriptors canonically regardless of scan order', () =>
  Effect.gen(function* ordersCanonically() {
    const alpha = ZETA_ACTION_SOURCE;
    const beta = actionSource(freshOwner, ALPHA_CAPABILITY_KEY, 'beta');
    const forward = yield* modulesOf([
      { file: ZETA_ACTION_FILE, source: alpha },
      { file: ALPHA_ACTION_FILE, source: beta },
    ]);
    const reversed = yield* modulesOf([
      { file: ALPHA_ACTION_FILE, source: beta },
      { file: ZETA_ACTION_FILE, source: alpha },
    ]);
    expect(sortAccessCatalogModules(forward).map((module) => module.moduleId)).toEqual([freshOwner, retainedOwner]);
    expect(yield* renderAccessCatalogArtifact(forward, [])).toBe(yield* renderAccessCatalogArtifact(reversed, []));
  }),
);

it.effect('retains both pricing source authority capabilities from their actual declarations', () =>
  Effect.gen(function* retainedPricingDeclarations() {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const fs = yield* FileSystem.FileSystem;
    const files = [
      'verticals/pricing/src/actions/grant-external-price-source-authority.action.ts',
      'verticals/pricing/src/actions/manage-external-price-source-policy.action.ts',
    ];
    const sources = yield* Effect.all(
      files.map((file) => fs.readFileString(path.join(root, file)).pipe(Effect.map((source) => ({ file, source })))),
    );
    const [expected] = sortAccessCatalogModules(yield* modulesOf(sources));
    expect(expected?.descriptors).toHaveLength(2);
    const artifact = yield* readAccessCatalogArtifact(root);
    const pricing = artifact.find(({ moduleId }) => moduleId === 'commerce.pricing');
    const keys = new Set(expected?.descriptors.map(({ accessDeclaration }) => accessDeclaration.key));
    expect(pricing?.descriptors.filter(({ accessDeclaration }) => keys.has(accessDeclaration.key))).toStrictEqual(
      expected?.descriptors,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('writes, reads, and drift-checks the artifact', () =>
  Effect.gen(function* writesReadsChecks() {
    yield* withTempRoot((root) =>
      Effect.gen(function* writeReadCheck() {
        yield* writeAccessCatalogArtifact(root);
        // The committed document round-trips through the descriptor schema.
        expect(yield* readAccessCatalogArtifact(root)).toStrictEqual([]);
        const document = yield* readAccessCatalogArtifactDocument(root);
        expect(document.declaredWorkloadKeys).toEqual([]);
        expect(document.schemaVersion).toBe(2);
        yield* checkAccessCatalogArtifact(root);
        // A stale document (any different content) fails the drift check.
        yield* Effect.promise(() =>
          writeFile(
            path.join(root, AUTHORIZATION_CATALOG_ARTIFACT_PATH),
            `${JSON.stringify({ modules: [], schemaVersion: 1 })}\n`,
          ),
        );
        expect((yield* Effect.flip(checkAccessCatalogArtifact(root))).reason).toMatch(/stale/u);
        // A missing document is unreadable, not silently empty.
        yield* Effect.promise(() => rm(path.join(root, AUTHORIZATION_CATALOG_ARTIFACT_PATH)));
        expect((yield* Effect.flip(readAccessCatalogArtifact(root))).reason).toMatch(/missing/u);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('collects sorted unique workload purposes before excluding machine carriers from the human catalog', () =>
  Effect.gen(function* machinePurposeInventory() {
    const sources = [
      { file: ZETA_ACTION_FILE, source: ZETA_ACTION_SOURCE },
      { file: ALPHA_ACTION_FILE, source: workloadActionSource(`'alpha.zulu', ${JSON.stringify(machineWorkloadKey)}`) },
      {
        file: 'verticals/alpha/src/actions/other.action.ts',
        source: workloadActionSource(JSON.stringify(machineWorkloadKey)),
      },
      { file: PURPOSE_ACTION_FILE, source: workloadActorSource() },
    ];
    const baseline = yield* catalogOf([{ file: ZETA_ACTION_FILE, source: ZETA_ACTION_SOURCE }]);
    const catalog = yield* catalogOf(sources);
    expect(catalog.modules).toEqual(baseline.modules);
    expect(catalog.declaredWorkloadKeys).toEqual([machineWorkloadKey, 'alpha.zulu', intakeWorkloadKey]);
    const artifact = yield* renderSources(sources);
    expect(artifact).toBe(yield* renderSources(sources.toReversed()));
    const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(AccessCatalogArtifactSchema))(artifact);
    expect(decoded.modules).toEqual(
      baseline.modules.map((module) => ({
        ...module,
        descriptors: module.descriptors.map((descriptor) => ({ ...descriptor, accessFieldGroups: [] })),
      })),
    );
    expect(decoded.declaredWorkloadKeys).toEqual(catalog.declaredWorkloadKeys);
  }),
);

it.effect('includes validated subject workloads on a human carrier without changing its human cell', () =>
  Effect.gen(function* humanAndMachineInventoriesRemainSeparate() {
    const plain = yield* catalogOf([{ file: ACTOR_ACTION_FILE, source: actorActionSource("'crm'") }]);
    const declared = yield* catalogOf([
      { file: ACTOR_ACTION_FILE, source: actorActionSource("'crm'", JSON.stringify(intakeWorkloadKey)) },
    ]);
    expect(declared.declaredWorkloadKeys).toEqual([intakeWorkloadKey]);
    expect(declared.modules[0]?.descriptors[0]?.accessDeclaration).toEqual(
      plain.modules[0]?.descriptors[0]?.accessDeclaration,
    );
  }),
);

it.effect(
  'refuses malformed and foreign workload declarations and unknown actor callers before inventory publication',
  () =>
    Effect.gen(function* invalidMachinePurposeInventory() {
      for (const source of [
        workloadActionSource(''),
        workloadActionSource(`${JSON.stringify(machineWorkloadKey)}, ${JSON.stringify(machineWorkloadKey)}`),
        workloadActionSource("'INVALID'"),
        workloadActionSource("'foreign.machine'"),
        workloadActorSource().replace("callers: ['crm']", "callers: ['unknown-caller']"),
        workloadActorSource().replace("subject: 'workload'", "subject: 'anyone'"),
        workloadActorSource().replace(JSON.stringify(intakeWorkloadKey), "'INVALID'"),
      ]) {
        const failure = yield* stageAccessModulesFromSources(
          [{ file: PURPOSE_ACTION_FILE, source }],
          TOPOLOGY_CALLERS,
        ).pipe(Effect.flip);
        expect(failure.code).toBe('stage_access_catalog_scan_refused');
      }
    }),
);

it.effect('requires the v2 workload inventory and rejects missing, malformed or duplicate keys without fallback', () =>
  Effect.gen(function* requiredV2PurposeInventory() {
    for (const data of [
      { modules: [], schemaVersion: 1 },
      { modules: [], schemaVersion: 2 },
      { declaredWorkloadKeys: null, modules: [], schemaVersion: 2 },
      { declaredWorkloadKeys: ['INVALID'], modules: [], schemaVersion: 2 },
      { declaredWorkloadKeys: [machineWorkloadKey, machineWorkloadKey], modules: [], schemaVersion: 2 },
    ]) {
      yield* withTempRoot((root) =>
        Effect.gen(function* refuseMalformedInventory() {
          yield* Effect.promise(() =>
            writeFile(path.join(root, AUTHORIZATION_CATALOG_ARTIFACT_PATH), JSON.stringify(data)),
          );
          expect((yield* readAccessCatalogArtifactDocument(root).pipe(Effect.flip)).code).toBe('artifact_unreadable');
          expect((yield* readAccessCatalogArtifact(root).pipe(Effect.flip)).code).toBe('artifact_unreadable');
        }),
      );
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('detects a syntactically valid workload with no source declaration as artifact drift', () =>
  withTempRoot((root) =>
    Effect.gen(function* unknownPurposeHasNoSourceEvidence() {
      yield* writeAccessCatalogArtifact(root);
      yield* Effect.promise(() =>
        writeFile(
          path.join(root, AUTHORIZATION_CATALOG_ARTIFACT_PATH),
          `${JSON.stringify({ declaredWorkloadKeys: ['unknown.workload'], modules: [], schemaVersion: 2 })}\n`,
        ),
      );
      const failure = yield* checkAccessCatalogArtifact(root).pipe(Effect.flip);
      expect(Predicate.isTagged(failure, 'AccessCatalogArtifactError')).toBe(true);
      expect(Predicate.isTagged(failure, 'AccessCatalogArtifactError') && failure.code).toBe('artifact_stale');
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('refuses an artifact whose schema version is unknown', () =>
  Effect.gen(function* refusesUnknownSchemaVersion() {
    yield* withTempRoot((root) =>
      Effect.gen(function* refuseUnknownVersion() {
        const artifactPath = path.join(root, AUTHORIZATION_CATALOG_ARTIFACT_PATH);
        yield* Effect.promise(() => mkdir(path.dirname(artifactPath), { recursive: true }));
        yield* Effect.promise(() =>
          writeFile(artifactPath, `${JSON.stringify({ declaredWorkloadKeys: [], modules: [], schemaVersion: 3 })}\n`),
        );
        expect((yield* Effect.flip(readAccessCatalogArtifact(root))).reason).toMatch(/descriptor contract/u);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('pins the module callers of a declared carrier with sorted callers', () =>
  Effect.gen(function* pinsCallers() {
    const rendered = yield* renderSources([
      { file: ACTOR_ACTION_FILE, source: actorActionSource(STATIC_CALLERS_SOURCE) },
    ]);
    const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(AccessCatalogArtifactSchema))(rendered);
    expect(parsed.modules[0]?.descriptors[0]?.actor).toStrictEqual({
      callers: STATIC_CALLER_APP_IDS,
      subject: 'identity',
    });
    // The reason is prose for reviewers, so the artifact pins the callers and the subject only.
    expect(Object.keys(parsed.modules[0]?.descriptors[0]?.actor ?? {})).toStrictEqual(['callers', 'subject']);
    expect(rendered).not.toContain('the commerce module finalizes a buyer order');
  }),
);

it.effect('pins declared subject workloads in canonical order and omits them when undeclared', () =>
  Effect.gen(function* pinsSubjectWorkloads() {
    const declared = yield* renderSources([
      {
        file: ACTOR_ACTION_FILE,
        source: actorActionSource(
          "'commerce-order'",
          "'commerce.storefront-client', 'commerce.order-approval-consumer'",
        ),
      },
    ]);
    const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(AccessCatalogArtifactSchema))(declared);
    expect(parsed.modules[0]?.descriptors[0]?.actor).toStrictEqual({
      callers: ['commerce-order'],
      subject: 'identity',
      subjectWorkloads: ['commerce.order-approval-consumer', 'commerce.storefront-client'],
    });
    const undeclared = yield* renderSources([
      { file: ACTOR_ACTION_FILE, source: actorActionSource("'commerce-order'") },
    ]);
    expect(undeclared).not.toContain('subjectWorkloads');
  }),
);

it.effect('accepts an exclusive workload actor without publishing a human or full-owner cell', () =>
  Effect.gen(function* excludesWorkloadActorFromRoles() {
    const catalog = yield* catalogOf([
      { file: ZETA_ACTION_FILE, source: ZETA_ACTION_SOURCE },
      { file: PURPOSE_ACTION_FILE, source: workloadActorSource() },
    ]);
    const { modules } = catalog;
    expect(modules.map(({ moduleId }) => moduleId)).toEqual(['zeta.core']);
    const artifact = yield* renderAccessCatalogArtifact(modules, catalog.declaredWorkloadKeys);
    expect(artifact).not.toContain('create-crm-client-party');
    expect(catalog.declaredWorkloadKeys).toEqual([intakeWorkloadKey]);
    const document = Schema.decodeUnknownSync(Schema.fromJsonString(AccessCatalogArtifactSchema))(artifact);
    expect(document.declaredWorkloadKeys).toEqual([intakeWorkloadKey]);
    expect(JSON.stringify(document.modules)).not.toContain('party-intake');
    const release = yield* Effect.fromResult(
      buildAccessCatalogRelease({
        installedModuleKeys: [ModuleKeySchema.make('zeta.core'), ModuleKeySchema.make('party.registry')],
        modules,
        publishedAt: new Date(0),
      }),
    );
    const fullOwner = yield* Effect.fromResult(compileFullAccessRole(release));
    expect(fullOwner.cells.map(({ capabilityKey }) => capabilityKey)).toEqual(['zeta.core.thing.do']);
  }),
);

it.effect(
  'refuses a protected carrier with no authority and a workload actor mixed with a declaration or workload',
  () =>
    Effect.gen(function* refusesInvalidActorOnlyCarrier() {
      const humanDeclaration = `accessDeclaration: {
      key: 'party.registry.crm-client-party.create', kind: 'action', modes: ['run', 'propose'],
      placement: { group: 'intake', level: 'basic' }, risk: 'sensitive', selectors: [],
    },`;
      for (const source of [
        workloadActorSource().replace('subjectWorkloads:', 'missingWorkloads:'),
        workloadActorSource(humanDeclaration),
        workloadActorSource("accessWorkload: { reason: 'Invalid mixed carrier', workloads: ['party.intake'] },"),
        workloadActorSource().replace(/accessActor: \{[\s\S]*?\},/u, ''),
      ]) {
        const refused = yield* stageAccessModulesFromSources(
          [{ file: PURPOSE_ACTION_FILE, source }],
          TOPOLOGY_CALLERS,
        ).pipe(Effect.flip);
        expect(refused.code).toBe('stage_access_catalog_scan_refused');
      }
    }),
);

it.effect('refuses a hand-edited artifact whose module callers are empty or repeated', () =>
  Effect.gen(function* refusesMalformedCallers() {
    const rendered = yield* renderSources([
      { file: ACTOR_ACTION_FILE, source: actorActionSource(STATIC_CALLERS_SOURCE) },
    ]);
    for (const callers of ['[]', '["catalog", "catalog"]']) {
      yield* withTempRoot((root) =>
        Effect.gen(function* refuseMalformedCallers() {
          const artifactPath = path.join(root, AUTHORIZATION_CATALOG_ARTIFACT_PATH);
          yield* Effect.promise(() => mkdir(path.dirname(artifactPath), { recursive: true }));
          const edited = rendered.replace(/"callers": \[[^\]]*\]/u, `"callers": ${callers}`);
          expect(edited).not.toBe(rendered);
          yield* Effect.promise(() => writeFile(artifactPath, edited));
          expect((yield* Effect.flip(readAccessCatalogArtifact(root))).reason).toMatch(/descriptor contract/u);
        }),
      );
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('rejects a changed module caller even when the catalog key and declaration are unchanged', () =>
  Effect.gen(function* verifyActorPin() {
    const original = yield* renderSources([
      { file: ACTOR_ACTION_FILE, source: actorActionSource(STATIC_CALLERS_SOURCE) },
    ]);
    yield* withTempRoot((root) =>
      Effect.gen(function* replaceCaller() {
        const location = path.join(root, AUTHORIZATION_CATALOG_ARTIFACT_PATH);
        yield* Effect.promise(() => writeFile(location, original));
        const shell = yield* accessCatalogOwnerPin(root, shellOwner);
        const approved = yield* accessCatalogOwnerPin(root, freshOwner);
        const changed = original.replace('"commerce-order"', '"inventory"');
        expect(changed).not.toBe(original);
        yield* Effect.promise(() => writeFile(location, changed));
        expect((yield* Effect.flip(readApprovedAccessCatalog(root, [shell, approved]))).reason).toContain(freshOwner);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('omits the actor field from descriptors that declare no module caller', () =>
  Effect.gen(function* omitsActor() {
    const rendered = yield* renderSources([{ file: ZETA_ACTION_FILE, source: ZETA_ACTION_SOURCE }]);
    expect(rendered).not.toContain('"actor"');
  }),
);

it.effect('refuses a stage scan whose module caller is not a topology vertical', () =>
  Effect.gen(function* refusesUnknownCaller() {
    const refused = yield* Effect.flip(
      stageAccessModulesFromSources(
        [{ file: ACTOR_ACTION_FILE, source: actorActionSource("'not-a-vertical'") }],
        TOPOLOGY_CALLERS,
      ),
    );
    expect(refused.code).toBe('stage_access_catalog_scan_refused');
    expect(refused.reason).toContain('unknown caller "not-a-vertical"');
  }),
);

it.effect('keeps distinct navigation and page declarations that share the same entrypoint', () =>
  Effect.gen(function* navigationAndPageCells() {
    const first = actionSource(freshOwner, 'alpha.core.navigation-thing.read', 'alpha');
    const second = actionSource(freshOwner, 'alpha.core.page-thing.read', 'alpha');
    const modules = yield* modulesOf([
      { file: 'verticals/alpha/vertical.manifest.ts', source: first },
      { file: 'verticals/alpha/src/routes/thing/route.meta.ts', source: second },
    ]);
    expect(
      modules
        .flatMap(({ descriptors }) => descriptors.map(({ accessDeclaration }) => accessDeclaration.key))
        .toSorted(),
    ).toEqual(['alpha.core.navigation-thing.read', 'alpha.core.page-thing.read']);
  }),
);

it.effect('retains mutation-only owner files as imported declaration custody evidence', () =>
  withTempRoot((root) =>
    Effect.gen(function* verifiesDeclarationCustody() {
      const supportDirectory = path.join(root, 'verticals/zeta/shared');
      const actionDirectory = path.join(root, 'verticals/zeta/src/actions');
      const serviceDirectory = path.join(root, 'verticals/zeta/src/services');
      yield* Effect.promise(async () => {
        await mkdir(supportDirectory, { recursive: true });
        await mkdir(actionDirectory, { recursive: true });
        await mkdir(serviceDirectory, { recursive: true });
        await writeFile(
          path.join(supportDirectory, 'access.ts'),
          `export const ACCESS = {
        key:'zeta.core.thing.do', kind:'action', meaningVersion:'scope.required', modes:['run'],
        placement:{group:'tooling',level:'basic'},risk:'routine',selectors:[],
      } as const;`,
        );
        await writeFile(
          path.join(actionDirectory, 'alpha.action.ts'),
          `
        import {defineAction} from '@app/core-runtime';
        import {ACCESS} from '../../shared/access.ts';
        ${ZETA_ACTION_SOURCE.replace(/accessDeclaration: \{[\s\S]+?\n {4}\},/u, 'accessDeclaration: ACCESS,')}`,
        );
      });
      expect((yield* loadStageAccessModules(root)).modules).toHaveLength(1);
      yield* Effect.promise(() =>
        writeFile(
          path.join(serviceDirectory, 'mutation.ts'),
          `
      import {ACCESS as A} from '../../shared/access.ts';
      const alias=A; alias.risk='sensitive';
    `,
        ),
      );
      const error = yield* Effect.flip(loadStageAccessModules(root));
      expect(error.code).toBe('stage_access_catalog_scan_refused');
      expect(error.reason).toContain('accessDeclaration must be a static object literal');
      // Native Node 26 CJS/ESM loaders can mutate `as const`; all executable owner files are custody evidence.
      yield* Effect.promise(() => rm(path.join(serviceDirectory, 'mutation.ts')));
      for (const [name, source] of [
        ['mutation.cjs', "const contract=require('../../shared/access.ts'); contract.ACCESS.risk='sensitive';"],
        ['mutation.cts', "const contract=require('../../shared/access.ts'); contract.ACCESS.risk='sensitive';"],
        [
          'mutation.mjs',
          "import {createRequire} from 'node:module'; const load=createRequire(import.meta.url); const contract=load('../../shared/access.ts'); contract.ACCESS.risk='sensitive';",
        ],
        [
          'changed-base.mjs',
          "import {createRequire} from 'node:module'; const load=createRequire(new URL('../../shared/base.mjs',import.meta.url)); const contract=load('./access.ts'); contract.ACCESS.risk='sensitive';",
        ],
        [
          'configured-base.mjs',
          "import {createRequire} from 'node:module'; const configuredBase=new URL('../../shared/base.mjs',import.meta.url); const load=createRequire(configuredBase); const contract=load('./access.ts'); contract.ACCESS.risk='sensitive';",
        ],
      ] as const) {
        const filename = path.join(serviceDirectory, name);
        yield* Effect.promise(() => writeFile(filename, source));
        const refused = yield* Effect.flip(loadStageAccessModules(root));
        expect(refused.reason).toContain('accessDeclaration must be a static object literal');
        const report = spawnSync(process.execPath, [REPORT_SCRIPT, '--root', root, '--quiet'], { encoding: 'utf-8' });
        expect(report.status).toBe(1);
        expect(report.stderr).toContain('invalid declaration');

        // Actual native process confirms the fixture is a real mutation, not just an invented parser shape.
        const witness = spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
            import {createRequire} from 'node:module';
            const load=createRequire(import.meta.url);
            load(${JSON.stringify(filename)});
            process.stdout.write(load(${JSON.stringify(path.join(supportDirectory, 'access.ts'))}).ACCESS.risk);
          `,
          ],
          { encoding: 'utf-8' },
        );
        expect(witness.status).toBe(0);
        expect(witness.stdout).toBe('sensitive');
        yield* Effect.promise(() => rm(filename));
      }
      expect((yield* loadStageAccessModules(root)).modules).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const HOST_READ_FILE = 'packages/core-runtime/src/reads/host-test.ts';
const HOST_READ_SOURCE =
  "export const hostRead = defineRead({\n  accessActor: {\n    callerBinding: 'receiving-host', callers: [], subject: 'rights',\n    reason: 'The receiving host binds reviewed callers',\n  },\n  accessDeclaration: {\n    key: 'core.media.asset-current.read', kind: 'read', modes: ['run'],\n    placement: { group: 'media', level: 'basic' }, risk: 'routine', selectors: [],\n  },\n  legalEntityScope: 'optional',\n  readKey: 'core.media.api.asset-current', schemaVersion: '1',\n  entrypoint: defineSystemModuleEntrypoint({\n    access: 'read', authorization: { kind: 'protected' },\n    entrypointKey: 'core.media.api.asset-current', moduleKey: 'core.media', role: 'api',\n  }),\n}, handler);";

it.effect('round-trips a host-bound rights declaration without minting any credential caller', () =>
  Effect.gen(function* hostBoundArtifact() {
    const modules = yield* modulesOf([{ file: HOST_READ_FILE, source: HOST_READ_SOURCE }]);
    expect(modules[0]?.descriptors[0]?.actor).toEqual({
      callerBinding: RECEIVING_HOST,
      callers: [],
      subject: 'rights',
    });
    expect(declaredDelegatedCallers(modules)).toEqual([]);
    const rendered = yield* renderAccessCatalogArtifact(modules, []);
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AccessCatalogArtifactSchema))(rendered);
    expect(decoded.modules).toEqual(sortAccessCatalogModules(modules));
    expect(yield* renderAccessCatalogArtifact(decoded.modules, decoded.declaredWorkloadKeys)).toBe(rendered);
    const staticModules = yield* modulesOf([
      { file: ACTOR_ACTION_FILE, source: actorActionSource(STATIC_CALLERS_SOURCE) },
    ]);
    expect(declaredDelegatedCallers([...modules, ...staticModules])).toEqual(STATIC_CALLER_APP_IDS);
  }),
);

it.effect('rejects host-bound actors on non-read carriers or with static or workload admission', () =>
  Effect.gen(function* malformedHostedArtifact() {
    const modules = yield* modulesOf([{ file: HOST_READ_FILE, source: HOST_READ_SOURCE }]);
    const rendered = yield* renderAccessCatalogArtifact(modules, []);
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(AccessCatalogArtifactSchema))(rendered);
    for (const actor of [
      { callerBinding: RECEIVING_HOST, callers: [CATALOG_APP_ID], subject: 'rights' },
      { callerBinding: RECEIVING_HOST, callers: [], subject: 'identity' },
      { callerBinding: RECEIVING_HOST, callers: [], subject: 'workload' },
      { callerBinding: RECEIVING_HOST, callers: [], subject: 'rights', subjectWorkloads: ['demo.import'] },
      { callerBinding: RECEIVING_HOST, callers: [], subject: 'rights', subjectWorkloadCallers: ['catalog'] },
      { callers: [], subject: 'rights' },
    ]) {
      const malformed = {
        ...decoded,
        modules: decoded.modules.map((module) => ({
          ...module,
          descriptors: module.descriptors.map((descriptor) => ({ ...descriptor, actor })),
        })),
      };
      expect(Result.isFailure(Schema.decodeUnknownResult(AccessCatalogArtifactSchema)(malformed))).toBe(true);
    }
    const actions = yield* modulesOf([{ file: ACTOR_ACTION_FILE, source: actorActionSource(STATIC_CALLERS_SOURCE) }]);
    const action = actions[0]?.descriptors[0];
    const hostedActor = decoded.modules[0]?.descriptors[0]?.actor;
    expect(action).toBeDefined();
    expect(hostedActor?.callerBinding).toBe(RECEIVING_HOST);
    const refused = Schema.decodeUnknownResult(AccessCatalogArtifactDescriptorSchema)({
      ...action,
      actor: hostedActor,
    });
    expect(Result.isFailure(refused) ? refused.failure.message : undefined).toContain(
      'A receiving-host actor requires a governed read',
    );
  }),
);

const PUBLISH_SCRIPT = fileURLToPath(new URL('../authorization-catalog-publish.mts', import.meta.url));
const MIGRATOR_SCRIPT = fileURLToPath(new URL('../run-zerops-migrator.mjs', import.meta.url));

it.effect(
  'publishes a release only after the application is live: the migrator never does, and the command refuses without the statement',
  () =>
    Effect.sync(() => {
      // The migrator runs before the application deploys, and an instance of the previous build cannot read a
      // later release's items, so it must not publish.
      // It only checks, read-only, and logs that a publication is owed.
      const migrator = readFileSync(MIGRATOR_SCRIPT, 'utf-8');
      expect(migrator).not.toContain("--application-live'])");
      expect(migrator).toContain("'scripts/authorization-catalog-publish.mts', ['--check', '--keep-superseded']");
      expect(migrator).toContain("runAppScript('scripts/release-staff-search.mts')");
      expect(migrator).not.toContain('release-full-access.mts');
      // A passing check also covers a kept release and a still-approved predecessor, so it promises neither.
      expect(migrator).not.toContain('no publication step is owed');
      expect(migrator).toContain('passed for the approved Composition revision named above');
      const refused = spawnSync(process.execPath, [PUBLISH_SCRIPT], { encoding: 'utf-8' });
      expect(refused.status).not.toBe(0);
      expect(`${refused.stdout}${refused.stderr}`).toContain('--application-live');
      // A refusal is the reason alone, without a stack trace.
      expect(refused.stderr).not.toContain('\n    at ');
      const forced = spawnSync(
        process.execPath,
        [PUBLISH_SCRIPT, '--application-live', '--accept-frozen-tenants', 'tenant'],
        { encoding: 'utf-8' },
      );
      expect(forced.status).toBe(1);
      expect(forced.stderr + forced.stdout).toContain('--accept-frozen-tenants');
    }),
);

const writeInventory = (location: string, selected: readonly unknown[]) =>
  Effect.promise(() =>
    writeFile(location, JSON.stringify({ declaredWorkloadKeys: [], modules: selected, schemaVersion: 2 })),
  );

it.effect('marks the scanned modules as alias checked and keeps the pins of retained declarations', () =>
  Effect.gen(function* aliasRecordPins() {
    const modules = yield* modulesOf([{ file: ZETA_ACTION_FILE, source: ZETA_ACTION_SOURCE }]);
    expect(modules.map(({ searchAliasesRecorded }) => searchAliasesRecorded)).toEqual([true]);
    expect(yield* renderAccessCatalogArtifact(modules, [])).toContain('"searchAliasesRecorded": true');
    // What a build without the rule shipped: the same declarations, without the mark.
    const retainedModules = modules.map(({ searchAliasesRecorded: _checked, ...module }) => module);
    yield* withTempRoot((root) =>
      Effect.gen(function* verifyRetained() {
        const current = path.join(root, AUTHORIZATION_CATALOG_ARTIFACT_PATH);
        yield* writeInventory(current, retainedModules);
        const shell = yield* accessCatalogOwnerPin(root, shellOwner);
        const retained = yield* accessCatalogOwnerPin(root, retainedOwner);
        // The pin that build's contract carries, over exactly the bytes it was computed from.
        expect(retained.accessCatalogSha256).toBe(
          createHash('sha256')
            .update(JSON.stringify({ modules: retainedModules, owner: retainedOwner }))
            .digest('hex'),
        );
        const archive = path.join(root, 'topology', 'authorization-catalog');
        yield* Effect.promise(() => mkdir(archive));
        yield* writeInventory(path.join(archive, `${retained.accessCatalogSha256}.json`), retainedModules);
        yield* writeInventory(current, modules);
        const selected = yield* readApprovedAccessCatalog(root, [shell, retained]);
        expect(selected).toEqual(retainedModules);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('uses the approved owners and retained pins, refusing missing evidence before publication', () =>
  Effect.gen(function* selectiveRelease() {
    const modules = yield* modulesOf([
      { file: ZETA_ACTION_FILE, source: ZETA_ACTION_SOURCE },
      { file: ALPHA_ACTION_FILE, source: actionSource(freshOwner, ALPHA_CAPABILITY_KEY, 'beta') },
    ]);
    yield* withTempRoot((root) =>
      Effect.gen(function* verifySelection() {
        const current = path.join(root, AUTHORIZATION_CATALOG_ARTIFACT_PATH);
        yield* writeInventory(current, modules);
        const shell = yield* accessCatalogOwnerPin(root, shellOwner);
        const retained = yield* accessCatalogOwnerPin(root, retainedOwner);
        const fresh = yield* accessCatalogOwnerPin(root, freshOwner);
        const receipts = [shell, retained, fresh];
        expect((yield* readApprovedAccessCatalog(root, [shell, fresh])).map(({ moduleId }) => moduleId)).toEqual([
          freshOwner,
        ]);
        yield* writeInventory(
          current,
          modules.filter(({ moduleId }) => moduleId === freshOwner),
        );
        expect((yield* Effect.flip(readApprovedAccessCatalog(root, receipts))).reason).toContain(retainedOwner);
        const archive = path.join(root, 'topology', 'authorization-catalog');
        yield* Effect.promise(() => mkdir(archive));
        const retainedFile = path.join(archive, `${retained.accessCatalogSha256}.json`);
        yield* writeInventory(retainedFile, []);
        expect((yield* Effect.flip(readApprovedAccessCatalog(root, receipts))).reason).toContain(retainedOwner);
        yield* writeInventory(retainedFile, modules);
        const selected = yield* readApprovedAccessCatalog(root, receipts);
        expect(selected.map(({ moduleId }) => moduleId).toSorted()).toEqual([freshOwner, retainedOwner]);
        expect(
          (yield* Effect.flip(readApprovedAccessCatalog(root, [shell, { owner: retainedOwner }]))).reason,
        ).toContain(retainedOwner);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
