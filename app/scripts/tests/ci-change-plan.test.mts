import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Array as EffectArray, Effect, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

import {
  CiTemplatesSchema,
  ciPlanOutputs,
  filterPaths,
  integrationPhases,
  knownTask,
  matchingPackages,
  planCiChecks,
  taskDirectory,
  unknownFilters,
  withCiTopologyDependencies,
} from '../plan-ci-checks.mts';
import { workspacePackageDirectories, workspacePackageGlobs } from '../ci-impact.mts';
import { workspaceConsumerClosure } from '../workspace-consumer-closure.mts';

const templates = Schema.decodeUnknownSync(Schema.fromJsonString(CiTemplatesSchema))(
  readFileSync(new URL('../ci-matrices.json', import.meta.url), 'utf-8'),
);

/** Every build shard, numbered 1..n. */
const ALL_SHARDS = templates.build.map((_entry, index) => index + 1);

it('prepares the database even when browser tests are not selected, without adding unrelated browser work', () => {
  const phases = integrationPhases(
    templates.integration.filter(({ suite }) => suite !== 'browser'),
    templates.build,
  );
  // The database producer only migrates, exports and uploads; the browser checks are a job of their own.
  expect(phases.database).toEqual([{ name: 'Prepare integration database', suite: 'database' }]);
  expect(phases.browser).toEqual([]);
  expect(phases.topology).toEqual(templates.integration.filter(({ suite }) => suite === 'bootstrap'));
  expect(phases.owners).toEqual(templates.integration.filter(({ suite }) => suite === 'integration'));
  expect(phases.build.map(({ shard }) => shard)).toEqual(ALL_SHARDS);
  expect(integrationPhases(templates.integration, templates.build).browser).toEqual(
    templates.integration.filter(({ suite }) => suite === 'browser'),
  );
  expect(integrationPhases([], [])).toEqual({ browser: [], build: [], database: [], owners: [], topology: [] });
});

/** The workspace directories whose integration files a row's tasks run. */
const taskDirectories = (row: { readonly tasks?: readonly string[] | undefined }) => [
  ...new Set((row.tasks ?? []).flatMap((task) => taskDirectory(task) ?? [])),
];
const CATALOG = '@app/catalog';
const PRICING = '@app/pricing';
const CATALOG_SOURCE = 'app/verticals/catalog/src/service.ts';
const PRICING_SOURCE = 'app/verticals/pricing/src/service.ts';
const STOREFRONT_SOURCE = 'app/apps/storefront-reference/src/routes/page.tsx';
const ANOTHER_DIRECTORY = 'verticals/another';
const CUSTOMER_CONTEXT = '@app/commerce-customer-context';
const SHELL = '@app/shell-super-app';
const CATALOG_DIRECTORY = 'verticals/catalog';
const PRICING_DIRECTORY = 'verticals/pricing';
const PRIVACY_DIRECTORY = 'verticals/privacy';
const PRIVACY = '@app/privacy';
const SHELL_DIRECTORY = 'apps/shell-super-app';
const AFFECTED_REASON = 'Required tests include the changed owners and their transitive consumers.';
// check-ci-gates.sh pins these six names three times and plan-ci-changes.sh carries a fourth copy, so a
// seventh or renamed key fails the single required status check on every event, including push to main.
const REQUIRED_GATES = [
  'format-and-lint',
  'node-artifact-build',
  'service-integration',
  'static-contracts',
  'workspace-gate',
  'workspace-unit',
];
const owners = [
  { dependencies: [], directory: CATALOG_DIRECTORY, name: CATALOG },
  { dependencies: [CATALOG], directory: PRICING_DIRECTORY, name: PRICING },
  { dependencies: [], directory: PRIVACY_DIRECTORY, name: PRIVACY },
  { dependencies: [], directory: SHELL_DIRECTORY, name: SHELL },
  { dependencies: [], directory: 'verticals/party-registry', name: '@app/party-registry' },
  { dependencies: [], directory: 'verticals/commerce-cart', name: '@app/commerce-cart' },
  { dependencies: [], directory: 'verticals/storefront-registry', name: '@app/storefront-registry' },
  { dependencies: [], directory: 'verticals/commerce-market-catalog', name: '@app/commerce-market-catalog' },
  { dependencies: [], directory: 'verticals/commerce-customer-context', name: CUSTOMER_CONTEXT },
];
/** The owners above plus every other directory a template task runs in: each task names a package, as on this trunk. */
const packages = [
  ...owners,
  ...[
    ...new Set(templates.integration.flatMap(({ tasks }) => tasks ?? []).flatMap((task) => taskDirectory(task) ?? [])),
  ]
    .filter((directory) => !owners.some((owner) => owner.directory === directory))
    .map((directory) => ({ dependencies: [], directory, name: `@app/${path.basename(directory)}` })),
];

const NATIVE_GIT = '/usr/bin/git';
const WORKSPACE_FILE = 'pnpm-workspace.yaml';
const PACKAGE_MANIFEST = 'package.json';
const appRoot = path.resolve(import.meta.dirname, '../..');
const ManifestNameFromJson = Schema.fromJsonString(Schema.Struct({ name: Schema.String }));
/** The package directories a workspace file declares below `root`, read as both planners read them. */
const declaredDirectories = (root: string, workspace: string) => {
  const declared = workspacePackageDirectories(
    workspace,
    (directory) =>
      existsSync(path.join(root, directory)) && statSync(path.join(root, directory)).isDirectory()
        ? readdirSync(path.join(root, directory))
        : [],
    (directory) => existsSync(path.join(root, directory, PACKAGE_MANIFEST)),
  );
  if ('unreadable' in declared) {
    throw new Error(declared.unreadable);
  }
  return EffectArray.sort(declared.directories, Order.String);
};
/** Every pnpm workspace member the planner can see, read from this trunk's workspace file rather than restated here. */
const workspacePackages = declaredDirectories(appRoot, readFileSync(path.join(appRoot, WORKSPACE_FILE), 'utf-8')).map(
  (directory) => ({
    dependencies: [],
    directory,
    name: Schema.decodeUnknownSync(ManifestNameFromJson)(
      readFileSync(path.join(appRoot, directory, PACKAGE_MANIFEST), 'utf-8'),
    ).name,
  }),
);
const knownSelectors = new Set(['.', ...workspacePackages.map(({ directory }) => directory)]);
const selectedDirectories = (filters: string) =>
  matchingPackages(filters, workspacePackages).map(({ directory }) => directory);

it('builds every delivery unit in exactly one build shard, and names each build job by its shard', () => {
  const topology = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        shell: Schema.Struct({ path: Schema.String }),
        storefrontApplications: Schema.Array(Schema.Struct({ path: Schema.String })),
        verticals: Schema.Array(Schema.Struct({ path: Schema.String })),
      }),
    ),
  )(readFileSync(new URL('../../topology/reference-topology.json', import.meta.url), 'utf-8'));
  const units = templates.build.flatMap(({ units: shardUnits }) => shardUnits.split(/\s+/u).filter(Boolean));
  expect(EffectArray.sort(units, Order.String)).toEqual(
    EffectArray.sort(
      [topology.shell, ...topology.verticals, ...topology.storefrontApplications].map((unit) => unit.path),
      Order.String,
    ),
  );
  const { build } = integrationPhases(templates.integration, templates.build);
  expect(build.map(({ name }) => name)).toEqual(
    ALL_SHARDS.map((shard) => `Build node artifacts (${String(shard)}/${String(ALL_SHARDS.length)})`),
  );
  expect(templates.build.map(({ shard }) => shard)).toEqual(ALL_SHARDS);
  // Build shards and owner rows are separate jobs: an owner row names no units of its own.
  for (const row of templates.integration) {
    expect(Object.keys(row), row.name).not.toContain('units');
  }
});

it('keeps building every shard in an affected plan and runs only the owner rows with selected tasks', () => {
  for (const owner of workspacePackages) {
    const plan = planCiChecks({
      changedPaths: [`app/${owner.directory}/src/service.ts`],
      packages: workspacePackages,
      templates,
    });
    const { integrationBuild, integrationOwners } = ciPlanOutputs(plan, 'changed');
    expect(
      integrationBuild.map(({ shard }) => shard),
      owner.name,
    ).toEqual(ALL_SHARDS);
    for (const row of integrationOwners) {
      expect(row.tasks?.length ?? 0, `${owner.name}: ${row.name}`).toBeGreaterThan(0);
    }
  }
  const promotion = planCiChecks({
    changedPaths: ['app/verticals/promotion/src/service.ts'],
    packages: workspacePackages,
    templates,
  });
  expect(promotion.mode).toBe('affected');
  const outputs = ciPlanOutputs(promotion, 'changed');
  expect(outputs.integrationOwners.length).toBeLessThan(
    templates.integration.filter(({ suite }) => suite === 'integration').length,
  );
  expect(outputs.integrationBuild.map(({ shard }) => shard)).toEqual(ALL_SHARDS);
});

it('narrows a storefront application source to its own unit tests and never narrows an unknown app', () => {
  const storefront = planCiChecks({
    changedPaths: [STOREFRONT_SOURCE],
    packages: workspacePackages,
    templates,
  });
  expect(storefront.mode).toBe('affected');
  expect(storefront.affectedPackages).toEqual(['@app/storefront-reference']);
  // The storefront project of the browser suite runs against this application, so a storefront-only change keeps it.
  expect(storefront.integration.map(({ suite }) => suite)).toContain('browser');
  expect(storefront.integration.flatMap(({ tasks }) => tasks ?? [])).toContain('whole:storefront-acceptance');
  expect(storefront.unit.flatMap(({ commands }) => selectedDirectories(commands.split('\n')[0] ?? ''))).toEqual([
    'apps/storefront-reference',
  ]);
  const unregistered = planCiChecks({
    changedPaths: ['app/apps/unregistered/src/routes/page.tsx'],
    packages: workspacePackages,
    templates,
  });
  expect(unregistered.mode).toBe('full');
});

it('selects the whole storefront price and sitemap tasks exactly when the Shell package runs', () => {
  for (const changedPath of [
    'app/apps/shell-super-app/tests/integration/commerce-storefront-price.test.ts',
    'app/packages/content-contracts/src/index.ts',
    PRICING_SOURCE,
    STOREFRONT_SOURCE,
  ]) {
    const plan = planCiChecks({ changedPaths: [changedPath], packages: workspacePackages, templates });
    const tasks = plan.integration.flatMap((entry) => entry.tasks ?? []);
    expect(plan.mode, changedPath).toBe('affected');
    expect(
      tasks.filter((task) => task.startsWith('whole:storefront-price-')),
      changedPath,
    ).toHaveLength(tasks.some((task) => taskDirectory(task) === SHELL_DIRECTORY) ? 3 : 0);
    expect(tasks.includes('whole:storefront-sitemap'), changedPath).toBe(
      tasks.some((task) => taskDirectory(task) === SHELL_DIRECTORY),
    );
  }
});

it('preserves the authored worker budget when affected selection narrows package filters', () => {
  const pricing = templates.unit.find((row) =>
    selectedDirectories(row.commands.split('\n')[0] ?? '').includes(PRICING_DIRECTORY),
  );
  expect(pricing).toBeDefined();
  const plan = planCiChecks({
    changedPaths: ['app/verticals/pricing/src/service.ts'],
    packages: workspacePackages,
    templates,
  });
  expect(plan.mode).toBe('affected');
  expect(plan.unit).toHaveLength(1);
  const [selected] = plan.unit;
  expect(selectedDirectories(selected?.commands.split('\n')[0] ?? '')).toEqual([PRICING_DIRECTORY]);
  const flags = /--(?:workspace-concurrency=\d+|pool\.maxWorkers \d+)/gu;
  expect(selected?.commands.match(flags)).toEqual(pricing?.commands.match(flags));
});

it('does not start an integration row after its selected tasks move to another row', () => {
  for (const owner of workspacePackages) {
    const plan = planCiChecks({
      changedPaths: [`app/${owner.directory}/src/service.ts`],
      packages: workspacePackages,
      templates,
    });
    for (const row of plan.integration) {
      if (row.tasks !== undefined) {
        expect(row.tasks.length, `${owner.name}: ${row.name}`).toBeGreaterThan(0);
      }
    }
    const owns = (task: string) => task === `./${owner.directory}` || task.startsWith(`./${owner.directory}#`);
    const expected = templates.integration.flatMap((row) => row.tasks ?? []).filter(owns);
    const selected = plan.integration.flatMap((row) => row.tasks ?? []).filter(owns);
    expect(EffectArray.sort(selected, Order.String), owner.name).toEqual(EffectArray.sort(expected, Order.String));
  }
});

it('selects owner and transitive consumer tests without selecting an unrelated owner', () => {
  const plan = planCiChecks({ changedPaths: [CATALOG_SOURCE], packages, templates });
  expect(plan.mode).toBe('affected');
  expect(plan.affectedPackages).toEqual([CATALOG, PRICING]);
  // Standalone and whole-owner proofs remain selected even without package-filter matches.
  // Ordinary package tests remain restricted to the affected owner and its consumers.
  expect(plan.integration.some(({ suite }) => suite === 'bootstrap')).toBe(true);
  const ordinaryTasks = plan.integration.flatMap((row) => row.tasks ?? []).filter((task) => task.startsWith('./'));
  expect(ordinaryTasks.length).toBeGreaterThan(0);
  expect(
    ordinaryTasks.every((task) => task.startsWith('./verticals/catalog#') || task.startsWith('./verticals/pricing#')),
  ).toBe(true);
  const tests = plan.integration.filter(({ suite }) => suite === 'integration');
  expect(EffectArray.sort([...new Set(tests.flatMap(taskDirectories))], Order.String)).toEqual([
    CATALOG_DIRECTORY,
    PRICING_DIRECTORY,
  ]);
  expect(plan.unit).toHaveLength(2);
  const unitCommands = plan.unit.map(({ commands }) => commands).join('\n');
  expect(unitCommands).toContain('--filter ./verticals/catalog');
  expect(unitCommands).toContain('--filter ./verticals/pricing');
  expect(unitCommands).not.toContain('--filter ./verticals/privacy');
});

it('selects extracted root conformance tasks only with root impact, on their original runners', () => {
  const rootConformance = ['whole:customer-readback', 'whole:customer-roundtrip', 'whole:pricing-routes'];
  const assignments = (entries: typeof templates.integration) =>
    entries.flatMap((entry) =>
      (entry.tasks ?? []).filter((task) => rootConformance.includes(task)).map((task) => ({ name: entry.name, task })),
    );
  for (const rootAffected of [false, true]) {
    const plan = planCiChecks({
      changedPaths: [CATALOG_SOURCE],
      packages: [...packages, { dependencies: rootAffected ? [CATALOG] : [], directory: '.', name: 'app' }],
      templates,
    });
    expect(plan.mode).toBe('affected');
    expect(plan.affectedPackages.includes('app')).toBe(rootAffected);
    expect(assignments(plan.integration)).toEqual(rootAffected ? assignments(templates.integration) : []);
  }
  expect(assignments(templates.integration)).toHaveLength(rootConformance.length);
});

it('plans affected selection by default and keeps the forced backstop on the complete suite', () => {
  const plan = planCiChecks({ changedPaths: [CATALOG_SOURCE], packages, templates });
  expect(plan.mode).toBe('affected');
  expect(plan.reason).toBe(AFFECTED_REASON);
  expect(plan.integration).not.toEqual(templates.integration);
  expect(EffectArray.sort(Object.keys(plan.expected), Order.String)).toEqual(REQUIRED_GATES);
  // The nightly cron and workflow_dispatch pass --full; that run is the backstop for a missed impact edge.
  const forced = planCiChecks({ changedPaths: [CATALOG_SOURCE], forceFull: true, packages, templates });
  expect(forced.mode).toBe('full');
  expect(forced.reason).toBe('Shared, sensitive, unknown or explicitly full impact requires the complete suite.');
  expect(forced.integration).toEqual(templates.integration);
  expect(forced.unit).toEqual(templates.unit);
  expect(EffectArray.sort(Object.keys(forced.expected), Order.String)).toEqual(REQUIRED_GATES);
});

const preproposalRow = (entry: { readonly tasks?: readonly string[] | undefined }) =>
  (entry.tasks ?? []).some((task) => task.startsWith('whole:preproposal-'));

it('retains the native preproposal proof for each runtime owner even without ordinary package matches', () => {
  const native = templates.integration.find(preproposalRow);
  expect(native?.['proof-packages']).toHaveLength(8);
  for (const owner of native?.['proof-packages'] ?? []) {
    const workspacePackage = packages.find(({ name }) => name === owner);
    const plan = planCiChecks({
      changedPaths: [`app/${workspacePackage?.directory ?? 'missing'}/src/service.ts`],
      packages,
      templates,
    });
    expect(plan.mode).toBe('affected');
    expect(plan.integration.filter(preproposalRow)).toHaveLength(2);
    if (owner === PRICING) {
      expect(plan.affectedPackages).toEqual([PRICING]);
      for (const row of plan.integration.filter(preproposalRow)) {
        // Only the proof itself and the affected owner's own files remain; no root file rides along.
        expect(taskDirectories(row).every((directory) => directory === PRICING_DIRECTORY)).toBe(true);
        expect((row.tasks ?? []).some((task) => task.startsWith('root:'))).toBe(false);
      }
    }
  }
});

it('omits the native preproposal proof for an unrelated owner and widens unknown proof dependencies', () => {
  const plan = (entries: typeof packages) =>
    planCiChecks({ changedPaths: ['app/verticals/privacy/src/service.ts'], packages: entries, templates });
  expect(plan(packages).mode).toBe('affected');
  expect(
    plan(packages)
      .integration.flatMap((entry) => entry.tasks ?? [])
      .some((task) => task.startsWith('whole:preproposal-')),
  ).toBe(false);
  expect(plan(packages.filter(({ name }) => name !== PRICING)).mode).toBe('full');
  expect(
    Schema.is(CiTemplatesSchema)({
      ...templates,
      integration: templates.integration.map((entry) => ({ ...entry, 'proof-packages': [] })),
    }),
  ).toBe(false);
});

const RETAIL_DISCOVERY = [
  'root:scripts/integration/commerce-search-discovery-layering.test.mts',
  'root:scripts/integration/commerce-search-discovery-links-units.test.mts',
  'root:scripts/integration/commerce-search-discovery-notices.test.mts',
  'root:scripts/integration/commerce-search-discovery.test.mts',
];

it('runs native Commerce Search on a Storefront or Content release even without a root workspace dependency', () => {
  const storefrontPackages = workspacePackages.map((owner) =>
    owner.directory === 'verticals/commerce-storefront-api'
      ? { ...owner, dependencies: ['@app/commerce-storefront-api-contracts'] }
      : owner,
  );
  const selected = (changedPath: string) =>
    planCiChecks({ changedPaths: [changedPath], packages: storefrontPackages, templates })
      .integration.flatMap((entry) => entry.tasks ?? [])
      .filter((task) => RETAIL_DISCOVERY.includes(task))
      .toSorted();
  expect(selected('app/verticals/content/src/actions/publish-revision.action.ts')).toEqual(RETAIL_DISCOVERY);
  expect(selected('app/verticals/commerce-storefront-api/api/ingress/search-ingress.ts')).toEqual(RETAIL_DISCOVERY);
  expect(selected('app/packages/commerce-storefront-api-contracts/src/search.ts')).toEqual(RETAIL_DISCOVERY);
  expect(selected('app/scripts/integration/commerce-search-discovery.test.mts')).toEqual(RETAIL_DISCOVERY);
  expect(selected('app/verticals/promotion/src/unrelated.ts')).toHaveLength(0);
});

it('keeps retail discovery partitions together and selects buyer discovery separately for Party Registry', () => {
  const buyer = 'root:scripts/integration/commerce-search-b2b-discovery.test.mts';
  const metrics = 'root:scripts/integration/commerce-search-metrics.test.mts';
  const hosts = [buyer, ...RETAIL_DISCOVERY, metrics];
  const selected = (owner: string) =>
    planCiChecks({ changedPaths: [`app/verticals/${owner}/src/service.ts`], packages: workspacePackages, templates })
      .integration.flatMap(({ tasks }) => tasks ?? [])
      .filter((task) => hosts.includes(task))
      .toSorted();
  expect(selected('catalog')).toEqual(hosts);
  expect(selected('party-registry')).toEqual([buyer]);
  for (const owner of ['pricing', 'availability', 'inventory', 'price-group-catalog']) {
    expect(selected(owner)).toEqual([...RETAIL_DISCOVERY, metrics]);
  }
});

const selectsCoreMediaProof = (changedPath: string) =>
  planCiChecks({ changedPaths: [changedPath], packages: workspacePackages, templates })
    .integration.flatMap((entry) => entry.tasks ?? [])
    .includes('whole:core-media');

it('runs the Core Media proof only when the Shell, Core runtime or Catalog is affected', () => {
  expect(selectsCoreMediaProof('app/verticals/catalog/src/integrations/core-media-owner.ts')).toBe(true);
  expect(selectsCoreMediaProof('app/apps/shell-super-app/src/service.ts')).toBe(true);
  expect(selectsCoreMediaProof('app/packages/core-runtime/src/media/download.ts')).toBe(true);
  expect(selectsCoreMediaProof('app/verticals/promotion/src/service.ts')).toBe(false);
});

const selectsContentAcceptance = (changedPath: string) =>
  planCiChecks({ changedPaths: [changedPath], packages: workspacePackages, templates })
    .integration.flatMap((entry) => entry.tasks ?? [])
    .includes('whole:content-acceptance');

it('runs the Content acceptance when Content or an owner it composes is affected', () => {
  expect(selectsContentAcceptance('app/verticals/content/src/services/content-publication.service.ts')).toBe(true);
  // The composed case of Content's Core Media call lives here, and so does what it depends on in Core.
  expect(selectsContentAcceptance('app/verticals/content/src/integrations/core-media-owner.ts')).toBe(true);
  expect(selectsContentAcceptance('app/packages/core-runtime/src/generated-reads/asset-current.ts')).toBe(true);
  expect(selectsContentAcceptance('app/verticals/privacy/vertical.manifest.ts')).toBe(true);
  // The composed case of Content's Storefront Registry call runs against that owner.
  expect(
    selectsContentAcceptance('app/verticals/storefront-registry/src/api/current-storefront-application.read.ts'),
  ).toBe(true);
  expect(selectsContentAcceptance('app/packages/storefront-registry-contracts/src/index.ts')).toBe(true);
  for (const owner of ['commerce-customer-context', 'communications', 'party-registry', 'symmy-integration']) {
    expect(selectsContentAcceptance(`app/verticals/${owner}/vertical.manifest.ts`)).toBe(true);
  }
  expect(selectsContentAcceptance('app/apps/shell-super-app/src/service.ts')).toBe(true);
  expect(selectsContentAcceptance('app/packages/core-runtime/src/outbox/runtime.ts')).toBe(true);
  expect(selectsContentAcceptance('app/verticals/inventory/src/service.ts')).toBe(false);
});

it('keeps the build-proof row in every affected plan so the node artifact gate never disappears', () => {
  const proof = { name: 'Node Artifact Proof', suite: 'bootstrap' } as const;
  expect(Schema.is(CiTemplatesSchema)({ ...templates, integration: [proof] })).toBe(true);
  const alongside = planCiChecks({
    changedPaths: [CATALOG_SOURCE],
    packages,
    templates: { ...templates, integration: [...templates.integration, proof] },
  });
  expect(alongside.mode).toBe('affected');
  expect(alongside.integration.map(({ name }) => name)).toContain(proof.name);
  // It names no package, no root suite and no proof packages, yet it alone keeps the gate required.
  const alone = planCiChecks({
    changedPaths: [CATALOG_SOURCE],
    packages,
    templates: { ...templates, integration: [proof] },
  });
  expect(alone.mode).toBe('affected');
  expect(alone.integration).toEqual([proof]);
  expect(alone.expected['service-integration']).toBe('success');
});

it('keeps mixed documentation and owner changes scoped, but widens a mixed unknown owner', () => {
  expect(planCiChecks({ changedPaths: ['README.md', CATALOG_SOURCE], packages, templates }).mode).toBe('affected');
  expect(
    planCiChecks({
      changedPaths: ['app/verticals/missing/src/service.ts', CATALOG_SOURCE],
      packages,
      templates,
    }).mode,
  ).toBe('full');
});

it('widens broken dependency metadata rather than silently dropping its consumers', () => {
  for (const extra of [
    { dependencies: ['@app/missing'], directory: ANOTHER_DIRECTORY, name: '@app/another' },
    { dependencies: [], directory: ANOTHER_DIRECTORY, name: CATALOG },
    { dependencies: [], directory: ANOTHER_DIRECTORY, name: '@app/another', uncertain: true },
  ]) {
    expect(planCiChecks({ changedPaths: [CATALOG_SOURCE], packages: [...packages, extra], templates }).mode).toBe(
      'full',
    );
  }
});

it('rejects incomplete full matrices and widens an unrunnable task form', () => {
  expect(
    Schema.is(CiTemplatesSchema)({
      ...templates,
      integration: [{ name: 'Missing task list', suite: 'integration' }],
    }),
  ).toBe(false);
  expect(
    Schema.is(CiTemplatesSchema)({
      ...templates,
      integration: [{ name: 'Unrunnable task', suite: 'integration', tasks: ['@app/pricing...'] }],
    }),
  ).toBe(false);
  // The dependency-free planner reads authored JSON without the schema, so it widens on its own.
  // A runnable form naming a directory that is no workspace package widens too, instead of matching nothing.
  for (const task of [
    '@app/pricing...',
    './verticals/catalog#one',
    'whole:invented',
    './sites/missing#1/2',
    './verticals/missing',
  ]) {
    expect(
      planCiChecks({
        changedPaths: [CATALOG_SOURCE],
        packages,
        templates: { ...templates, integration: [{ name: 'Unproven task', suite: 'integration', tasks: [task] }] },
      }).mode,
      task,
    ).toBe('full');
  }
});

/** The root integration work an integration matrix runs. */
const rootTasks = (entries: readonly { readonly tasks?: readonly string[] | undefined }[]) =>
  EffectArray.sort(
    entries
      .flatMap((entry) => entry.tasks ?? [])
      .filter((task) => task.startsWith('root:') || task === 'whole:migrations'),
    Order.String,
  );

it('selects browser checks and all root integration shards when they consume a changed package', () => {
  const plan = planCiChecks({
    changedPaths: [CATALOG_SOURCE],
    packages: [
      ...packages.map((entry) => (entry.name === SHELL ? { ...entry, dependencies: [CATALOG] } : entry)),
      { dependencies: [CATALOG], directory: '.', name: 'app' },
    ],
    templates,
  });
  expect(plan.integration.some(({ suite }) => suite === 'browser')).toBe(true);
  // Every root file runs, including those listed in rows that hold no other root work.
  expect(rootTasks(plan.integration)).toEqual(rootTasks(templates.integration));
  const directories = new Set(plan.integration.flatMap(taskDirectories));
  expect(directories.has(SHELL_DIRECTORY)).toBe(true);
  expect(directories.has(CATALOG_DIRECTORY)).toBe(true);
});

it('follows topology-only Shell and vertical remote references to browser tests', () => {
  const verticals = [
    { id: 'catalog', package: CATALOG, path: CATALOG_DIRECTORY },
    { id: 'pricing', package: PRICING, path: PRICING_DIRECTORY },
    { id: 'privacy', package: PRIVACY, path: PRIVACY_DIRECTORY },
  ];
  const shell = { id: 'shell-super-app', package: SHELL, path: SHELL_DIRECTORY };
  for (const references of [
    { verticalRefs: ['catalog'] },
    { moduleFederation: { remotes: [{ id: 'catalog' }] } },
    { moduleFederation: { verticalRefs: ['catalog'] } },
  ]) {
    const graph = withCiTopologyDependencies(packages, { shell: { ...shell, ...references }, verticals });
    const plan = (changedPath: string) => planCiChecks({ changedPaths: [changedPath], packages: graph, templates });
    expect(plan(CATALOG_SOURCE).mode).toBe('affected');
    expect(plan(CATALOG_SOURCE).affectedPackages).toContain(SHELL);
    expect(plan(CATALOG_SOURCE).integration.some(({ suite }) => suite === 'browser')).toBe(true);
    expect(plan('app/verticals/privacy/src/service.ts').integration.some(({ suite }) => suite === 'browser')).toBe(
      false,
    );
  }
  const graph = withCiTopologyDependencies(packages, {
    shell: { ...shell, verticalRefs: ['privacy'] },
    verticals: [
      ...verticals.slice(0, 2),
      {
        id: 'privacy',
        moduleFederation: { remotes: [{ id: 'catalog' }] },
        package: PRIVACY,
        path: PRIVACY_DIRECTORY,
      },
    ],
  });
  expect(workspaceConsumerClosure(graph, [CATALOG])).toContain(SHELL);
});

it('widens unknown, duplicate or mismatched topology relationships to the complete suite', () => {
  const shell = { id: 'shell-super-app', package: SHELL, path: SHELL_DIRECTORY, verticalRefs: ['catalog'] };
  const catalog = { id: 'catalog', package: CATALOG, path: CATALOG_DIRECTORY };
  for (const topology of [
    { shell: { ...shell, verticalRefs: ['missing'] }, verticals: [catalog] },
    { shell, verticals: [catalog, catalog] },
    { shell, verticals: [{ ...catalog, path: 'verticals/missing' }] },
    { shell: { ...shell, package: '@app/missing' }, verticals: [catalog] },
  ]) {
    expect(
      planCiChecks({
        changedPaths: [CATALOG_SOURCE],
        packages: withCiTopologyDependencies(packages, topology),
        templates,
      }).mode,
    ).toBe('full');
  }
});

it('selects both disjoint customer-context partitions and retains its independently scheduled native proof', () => {
  const plan = planCiChecks({
    changedPaths: ['app/verticals/commerce-customer-context/src/service.ts'],
    packages,
    templates,
  });
  expect(
    EffectArray.sort(
      plan.integration
        .flatMap((entry) => entry.tasks ?? [])
        .filter((task) => task.startsWith('./verticals/commerce-customer-context#')),
      Order.String,
    ),
  ).toEqual(
    EffectArray.sort(
      Array.from({ length: 56 }, (_, index) => `./verticals/commerce-customer-context#${index + 1}/56`),
      Order.String,
    ),
  );
  expect(plan.integration.filter(preproposalRow)).toHaveLength(2);
});

it('widens changed shared infrastructure, unknown paths and package metadata to the complete suite', () => {
  for (const changedPath of [
    'app/packages/core-runtime/src/service.ts',
    'app/verticals/new-owner/src/service.ts',
    'app/verticals/catalog/package.json',
    'app/verticals/catalog/drizzle/0001.sql',
    'app/verticals/catalog/src/database/schema.ts',
    'app/verticals/catalog/src/permissions/owner.ts',
    'app/verticals/catalog/vertical.runtime-declaration.ts',
    'app/docs/architecture/DEPLOYMENT.md',
    '.github/workflows/ultramodern-workspace-gates.yml',
    'app/pnpm-lock.yaml',
  ]) {
    expect(planCiChecks({ changedPaths: [changedPath], packages, templates }).mode).toBe('full');
  }
});

it('plans a further package root by its own rows, honours negated globs and widens outside every root', () => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'ontos-ci-workspace-'));
  try {
    for (const directory of ['apps/shell', 'sites/web', 'sites/legacy', 'tools/script']) {
      mkdirSync(path.join(fixture, directory), { recursive: true });
      writeFileSync(path.join(fixture, directory, PACKAGE_MANIFEST), '{}');
    }
    writeFileSync(path.join(fixture, 'sites/notes.md'), 'not a package\n');
    const directories = declaredDirectories(
      fixture,
      [
        'catalogs:',
        '  default:',
        '    packages: nested-key-is-not-the-list',
        'packages:',
        '  - apps/*',
        '  - "sites/*" # a further package root',
        "  - '!sites/legacy'",
        'enableGlobalVirtualStore: false',
      ].join('\n'),
    );
    expect(directories).toEqual(['apps/shell', 'sites/web']);
    const fixturePackages = directories.map((directory) => ({
      dependencies: [],
      directory,
      name: `@app/${path.basename(directory)}`,
    }));
    const rows = {
      build: [],
      integration: [],
      source: [],
      unit: [
        { commands: 'pnpm --filter ./apps/shell run test', name: 'Shell' },
        { commands: 'pnpm --filter ./sites/web run test', name: 'Web' },
      ],
    };
    const plan = (changedPath: string) =>
      planCiChecks({ changedPaths: [changedPath], packages: fixturePackages, templates: rows });
    expect(plan('app/sites/web/src/page.ts')).toMatchObject({
      affectedPackages: ['@app/web'],
      mode: 'affected',
      unit: [{ commands: 'pnpm --filter ./sites/web run test', name: 'Web' }],
    });
    for (const changedPath of [
      'app/sites/legacy/src/page.ts',
      'app/sites/notes.md',
      'app/tools/script/src/run.ts',
      'app/src/index.ts',
    ]) {
      expect(plan(changedPath).mode, changedPath).toBe('full');
    }
  } finally {
    rmSync(fixture, { force: true, recursive: true });
  }
});

it('refuses a workspace file whose package globs it cannot expand exactly', () => {
  for (const workspace of [
    'packages:\n  - apps/**',
    'packages: [apps/*]',
    'packages:\n  - "!apps/legacy"',
    'packages:\n  - ../outside/*',
    'packages:\n  - {apps,sites}/*',
  ]) {
    const read = workspacePackageGlobs(workspace);
    expect('unreadable' in read ? read.unreadable : read.globs, workspace).toMatch(/app\/pnpm-workspace\.yaml/u);
  }
});

// In affected mode the planner rewrites a unit entry's commands from the FIRST line's selectors alone.
// Any other flag on that line is discarded, so these three properties are the unit matrix's contract.
it('builds every unit entry from literal workspace selectors on its first command line', () => {
  for (const entry of templates.unit) {
    const lines = entry.commands.split('\n').filter(Boolean);
    const firstLine = lines[0] ?? '';
    expect(unknownFilters(firstLine)).toBe(false);
    const selectors = filterPaths(firstLine);
    expect(selectors).toHaveLength([...firstLine.matchAll(/--filter/gu)].length);
    expect(selectors.filter(({ path: selected }) => !knownSelectors.has(selected ?? ''))).toEqual([]);
    // Every later line must select the same packages, because only the first line survives rewriting.
    for (const line of lines.slice(1)) {
      expect(selectedDirectories(line)).toEqual(selectedDirectories(firstLine));
    }
  }
});

it('runs every workspace package in exactly one unit entry', () => {
  const covered = templates.unit.flatMap(({ commands }) => selectedDirectories(commands.split('\n')[0] ?? ''));
  // Disjoint shards: a selector-less reshard (for example `--shard 1/4`) would repeat the whole set per entry.
  expect(new Set(covered).size).toBe(covered.length);
  expect(EffectArray.sort(covered, Order.String)).toEqual(
    EffectArray.sort(
      workspacePackages.map(({ directory }) => directory),
      Order.String,
    ),
  );
});

it('keeps every unit and integration template resolvable so one glob cannot disable affected selection', () => {
  for (const command of templates.unit.flatMap(({ commands }) => commands.split('\n').filter(Boolean))) {
    expect(unknownFilters(command)).toBe(false);
    expect(filterPaths(command).filter(({ path: selected }) => !knownSelectors.has(selected ?? ''))).toEqual([]);
  }
  for (const task of templates.integration.flatMap((entry) => entry.tasks ?? [])) {
    expect(knownTask(task), task).toBe(true);
    const directory = taskDirectory(task);
    expect(directory === undefined || knownSelectors.has(directory), task).toBe(true);
  }
});

it('follows contract producers and terminates on dependency cycles', () => {
  expect(
    workspaceConsumerClosure(
      [
        { contractProducer: 'owner', dependencies: [], name: 'contract' },
        { dependencies: ['consumer'], name: 'owner' },
        { dependencies: ['contract'], name: 'consumer' },
        { dependencies: [], name: 'unrelated' },
      ],
      ['contract'],
    ),
  ).toEqual(new Set(['consumer', 'contract', 'owner']));
});

it.live('uses the exact Git comparison for documentation and refuses mixed, unavailable and manual shortcuts', () =>
  Effect.sync(() => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-ci-diff-'));
    const script = fileURLToPath(new URL('../plan-ci-changes.sh', import.meta.url));
    const git = (...args: string[]) =>
      execFileSync(NATIVE_GIT, ['-c', 'user.name=CI test', '-c', 'user.email=ci@example.invalid', ...args], {
        cwd: directory,
        encoding: 'utf-8',
      }).trim();
    try {
      git('init', '--quiet');
      writeFileSync(path.join(directory, 'README.md'), 'before\n');
      git('add', '.');
      git('commit', '--quiet', '-m', 'base');
      const base = git('rev-parse', 'HEAD');
      writeFileSync(path.join(directory, 'README.md'), 'after\n');
      git('commit', '--quiet', '-am', 'docs');
      const run = (event: string, comparison = base, force = 'false') => {
        const output = path.join(directory, 'outputs');
        writeFileSync(output, '');
        execFileSync('/bin/bash', [script, path.join(directory, 'paths')], {
          cwd: directory,
          env: {
            BASE_SHA: comparison,
            FORCE_FULL: force,
            GITHUB_EVENT_NAME: event,
            GITHUB_OUTPUT: output,
            HEAD_SHA: git('rev-parse', 'HEAD'),
            PATH: '/usr/bin:/bin',
          },
          stdio: 'pipe',
        });
        return readFileSync(output, 'utf-8');
      };
      const documentationPlan = run('merge_group');
      expect(documentationPlan).toContain('mode=docs\n');
      for (const helper of [
        'source',
        'unit',
        'integration',
        'integrationBrowser',
        'lint',
        'integrationBuild',
        'integrationOwners',
        'integrationTopology',
      ]) {
        expect(documentationPlan).toContain(`${helper}=[]\n`);
      }
      expect(documentationPlan).toContain('lintSweep=changed\n');
      expect(run('push')).toContain('mode=docs\n');
      expect(run('workflow_dispatch')).toContain('mode=full\n');
      // Without the exact list, and on the nightly run, every tracked file is linted.
      const sweepAll = 'lintSweep=all\n';
      expect(run('workflow_dispatch')).toContain(sweepAll);
      expect(run('schedule')).toContain(sweepAll);
      expect(run('merge_group', '0'.repeat(40))).toContain('mode=full\n');
      expect(run('merge_group', '0'.repeat(40))).toContain(sweepAll);
      expect(run('merge_group', base, 'true')).toContain('mode=full\n');
      // A pull request is only ever tested as GitHub's merge commit; a plain commit has no exact base.
      expect(run('pull_request')).toContain('mode=full\n');
      git('mv', 'README.md', 'runtime.ts');
      git('commit', '--quiet', '-m', 'rename into application input');
      expect(run('merge_group')).toContain('mode=affected\n');
      expect(run('merge_group')).toContain('lintSweep=changed\n');
      // A changed formatter, linter or hook configuration reformats files nobody touched; test-runner
      // configuration does not alter formatting or lint semantics.
      const sweepAfter = (file: string) => {
        const target = path.join(directory, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, `${file}\n`);
        git('add', '--all');
        git('commit', '--quiet', '-m', file);
        const plan = run('merge_group', git('rev-parse', 'HEAD~1'));
        return /^lintSweep=(?<sweep>\w+)$/mu.exec(plan)?.groups?.['sweep'];
      };
      for (const configuration of [
        'lefthook.yml',
        'app/.oxlintrc.json',
        'app/oxfmt.config.ts',
        'app/packages/core-runtime/.prettierrc',
        'app/tools/oxlint/effect-native/rules/no-native-timers.ts',
        'app/patches/linter.patch',
        'app/tsconfig.base.json',
        'app/pnpm-lock.yaml',
        'app/pnpm-workspace.yaml',
        'app/.mise.toml',
      ]) {
        expect(sweepAfter(configuration), configuration).toBe('all');
      }
      for (const configuration of [
        'app/rstest.config.ts',
        'vitest.config.mts',
        'app/verticals/catalog/rstest.config.ts',
      ]) {
        expect(sweepAfter(configuration), configuration).toBe('changed');
      }
      // The base moved on after the fork point. The pull request's merge commit compares with its first
      // parent, so only the pull request's own documentation counts, never the base's newer changes.
      const trunk = git('rev-parse', '--abbrev-ref', 'HEAD');
      git('reset', '--quiet', '--hard');
      git('checkout', '--quiet', '-b', 'documentation', base);
      mkdirSync(path.join(directory, 'docs'), { recursive: true });
      writeFileSync(path.join(directory, 'docs/guide.md'), 'guide\n');
      git('add', 'docs/guide.md');
      git('commit', '--quiet', '-m', 'guide');
      git('checkout', '--quiet', trunk);
      git('merge', '--quiet', '--no-ff', '-m', 'Merge documentation', 'documentation');
      expect(run('pull_request', base)).toContain('mode=docs\n');
      expect(readFileSync(path.join(directory, 'paths'), 'utf-8')).toBe('docs/guide.md\0');
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }),
);

/** The workflow id and run id of the recorded push run that plans; the lookup reads only this workflow. */
const PUSH_WORKFLOW_ID = 342_952_200;
const PUSH_RUN_ID = 44_400_000_000;
/** A branch name that would end the query parameter early if pasted into the URL. */
const PUSH_BRANCH = 'release/fix&docs';
const RUN_LOOKUP = `api repos/TechsioCZ/ontos/actions/runs/${PUSH_RUN_ID} --jq .workflow_id`;
const RUNS_LIST = `api --method GET repos/TechsioCZ/ontos/actions/workflows/${PUSH_WORKFLOW_ID}/runs -f branch=${PUSH_BRANCH} -f event=push -f per_page=100`;
/** One recorded workflow run as the list endpoint returns it, newest first; only the fields the lookup reads. */
interface RecordedRun {
  readonly conclusion: string | null;
  readonly created_at?: string;
  readonly event: string;
  readonly head_branch: string;
  readonly head_sha: string;
  readonly status: string;
  readonly workflow_id?: number;
}
const recordedRuns = (runs: readonly RecordedRun[]) =>
  JSON.stringify({
    total_count: runs.length,
    workflow_runs: runs.map((run, index) => ({
      created_at: new Date(Date.UTC(2026, 10, 18, 12) - index * 60_000).toISOString().replace('.000', ''),
      id: PUSH_RUN_ID - index - 1,
      workflow_id: PUSH_WORKFLOW_ID,
      ...run,
    })),
  });
const greenPush = (sha: string): RecordedRun => ({
  conclusion: 'success',
  event: 'push',
  head_branch: PUSH_BRANCH,
  head_sha: sha,
  status: 'completed',
});
/** The recorded answers of a lookup that reads this run's workflow and then lists its push runs on the branch. */
const listed = (runs: readonly RecordedRun[]) => ({
  [RUN_LOOKUP]: { stdout: `${PUSH_WORKFLOW_ID}\n` },
  [RUNS_LIST]: { stdout: recordedRuns(runs) },
});

it.live('compares a push without a merge queue with its newest green push, and runs everything without one', () =>
  Effect.sync(() => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'ontos-ci-push-base-'));
    const repository = path.join(directory, 'repository');
    const script = fileURLToPath(new URL('../plan-ci-changes.sh', import.meta.url));
    mkdirSync(repository);
    const git = (...args: string[]) =>
      execFileSync(NATIVE_GIT, ['-c', 'user.name=CI test', '-c', 'user.email=ci@example.invalid', ...args], {
        cwd: repository,
        encoding: 'utf-8',
      }).trim();
    const commit = (file: string) => {
      writeFileSync(path.join(repository, file), `${file}\n`);
      git('add', file);
      git('commit', '--quiet', '-m', file);
      return git('rev-parse', 'HEAD');
    };
    /** Plans HEAD with a fake gh that answers each recorded invocation exactly and fails every other one. */
    const plan = (
      routes: Readonly<Record<string, { readonly exit?: number; readonly stderr?: string; readonly stdout?: string }>>,
      environment: Readonly<Record<string, string>> = {},
    ) => {
      const bin = path.join(directory, 'bin');
      rmSync(bin, { force: true, recursive: true });
      mkdirSync(bin);
      const calls = path.join(directory, 'calls');
      const output = path.join(directory, 'outputs');
      writeFileSync(calls, '');
      writeFileSync(output, '');
      const branches = Object.entries(routes).map(([args, { exit = 0, stderr = '', stdout = '' }], index) => {
        writeFileSync(path.join(bin, `stdout-${index}`), stdout);
        writeFileSync(path.join(bin, `stderr-${index}`), stderr);
        return `  '${args}') cat '${bin}/stdout-${index}'; cat '${bin}/stderr-${index}' >&2; exit ${exit} ;;`;
      });
      writeFileSync(
        path.join(bin, 'gh'),
        [
          '#!/bin/bash',
          `printf '%s\\n' "$*" >> '${calls}'`,
          'case "$*" in',
          ...branches,
          '  *) echo "unexpected gh $*" >&2; exit 97 ;;',
          'esac',
          '',
        ].join('\n'),
      );
      chmodSync(path.join(bin, 'gh'), 0o755);
      const log = execFileSync('/bin/bash', [script, path.join(directory, 'paths')], {
        cwd: repository,
        encoding: 'utf-8',
        env: {
          BASE_SHA: git('rev-parse', 'HEAD~1'),
          GITHUB_EVENT_NAME: 'push',
          GITHUB_OUTPUT: output,
          GITHUB_REF_NAME: PUSH_BRANCH,
          GITHUB_REPOSITORY: 'TechsioCZ/ontos',
          GITHUB_RUN_ID: String(PUSH_RUN_ID),
          HEAD_SHA: git('rev-parse', 'HEAD'),
          PATH: `${bin}:/usr/bin:/bin`,
          QUEUE_PROOF: 'skipped',
          ...environment,
        },
        stdio: 'pipe',
      });
      return {
        calls: readFileSync(calls, 'utf-8').split('\n').filter(Boolean),
        log,
        mode: /^mode=(?<mode>\w+)$/mu.exec(readFileSync(output, 'utf-8'))?.groups?.['mode'],
        paths: readFileSync(path.join(directory, 'paths'), 'utf-8').split('\0').filter(Boolean),
      };
    };
    try {
      git('init', '--quiet');
      const green = commit('green.ts');
      git('checkout', '--quiet', '-b', 'sibling');
      const sibling = commit('sibling.ts');
      git('checkout', '--quiet', '-');
      const red = commit('red.ts');
      const cancelled = commit('cancelled.ts');
      commit('pushed.ts');
      const head = git('rev-parse', 'HEAD');
      const absent = 'f'.repeat(40);
      const unproven = ['cancelled.ts', 'pushed.ts', 'red.ts'];

      // (b) Only a completed, successful push run of this workflow on this branch proves a commit. Every newer run
      // here is something else: a run of this very commit, live, red, cancelled, of another event, branch or
      // workflow file. The diff therefore covers the red and cancelled pushes, not only this push's own commit.
      const mixed = plan(
        listed([
          { ...greenPush(head), conclusion: null, status: 'in_progress' },
          greenPush(head),
          { ...greenPush(cancelled), conclusion: 'cancelled' },
          { ...greenPush(cancelled), event: 'pull_request' },
          { ...greenPush(cancelled), event: 'merge_group' },
          { ...greenPush(cancelled), event: 'schedule' },
          { ...greenPush(cancelled), event: 'workflow_dispatch' },
          { ...greenPush(cancelled), head_branch: 'main' },
          { ...greenPush(cancelled), workflow_id: PUSH_WORKFLOW_ID + 1 },
          { ...greenPush(red), conclusion: 'failure' },
          { ...greenPush(red), conclusion: null, status: 'queued' },
          greenPush(green),
        ]),
      );
      expect(mixed.calls).toEqual([RUN_LOOKUP, RUNS_LIST]);
      expect(mixed.mode).toBe('affected');
      expect(mixed.paths).toEqual(unproven);
      expect(mixed.log).toContain(`Comparing with ${green},`);

      // Of two eligible green pushes the newer one by creation time is the base, whatever order the list has.
      const newest = plan(
        listed([
          { ...greenPush(green), created_at: '2026-11-18T11:00:00Z' },
          { ...greenPush(cancelled), created_at: '2026-11-18T12:00:00Z' },
        ]),
      );
      expect(newest.log).toContain(`Comparing with ${cancelled},`);
      expect(newest.paths).toEqual(['pushed.ts']);

      // (c) A green commit that is no ancestor of this push, or absent from the checkout, is passed over.
      const passedOver = plan(listed([greenPush(sibling), greenPush(absent), greenPush(green)]));
      expect(passedOver.mode).toBe('affected');
      expect(passedOver.paths).toEqual(unproven);
      for (const runs of [[greenPush(sibling), greenPush(absent)], [{ ...greenPush(green), head_sha: 'abc' }]]) {
        const unrelated = plan(listed(runs));
        expect(unrelated.mode).toBe('full');
        expect(unrelated.paths).toEqual([]);
      }

      // (d) Every failed lookup runs everything and never fails the planning step itself.
      for (const routes of [
        // The first push of a branch: no push run of it has succeeded yet.
        listed([]),
        // The run's own workflow is unreadable, so no list is requested.
        { [RUN_LOOKUP]: { exit: 1, stderr: 'gh: Server Error (HTTP 502)\n' } },
        { [RUN_LOOKUP]: { stdout: 'null\n' } },
        {
          ...listed([]),
          [RUNS_LIST]: { exit: 1, stderr: 'gh: API rate limit exceeded for installation ID 1. (HTTP 403)\n' },
        },
        { ...listed([]), [RUNS_LIST]: { exit: 1, stderr: 'gh: Server Error (HTTP 500)\n' } },
        { ...listed([]), [RUNS_LIST]: { stdout: '<html>unicorn</html>' } },
        { ...listed([]), [RUNS_LIST]: { stdout: '{"message":"Not Found"}' } },
      ]) {
        const failed = plan(routes);
        expect(failed.mode).toBe('full');
        expect(failed.paths).toEqual([]);
        expect(failed.log).toContain('::warning title=Complete suite::');
      }

      // A push the queue-proof job looked at (main, behind its merge queue) never enters the lookup: it compares
      // with the commit before the push as it always did, whatever the proof found, and calls no API.
      for (const result of ['success', 'failure']) {
        const queued = plan(listed([greenPush(green)]), { QUEUE_PROOF: result });
        expect(queued.calls, result).toEqual([]);
        expect(queued.paths, result).toEqual(['pushed.ts']);
      }
      expect(plan({}, { QUEUE_PROOF: '' }).calls).toEqual([]);
      // Nor does any other event without a queue proof.
      for (const event of ['merge_group', 'pull_request', 'schedule', 'workflow_dispatch']) {
        expect(plan({}, { GITHUB_EVENT_NAME: event }).calls, event).toEqual([]);
      }
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }),
);

const NO_INSTALL_PLANNER = 'scripts/plan-ci-without-install.sh';
const plannerCheckout = () => {
  const step = Schema.Struct({
    name: Schema.String,
    with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  });
  const workflow = Schema.Struct({
    jobs: Schema.Struct({ 'ci-plan': Schema.Struct({ steps: Schema.Array(step) }) }),
  });
  const file = new URL('../../../.github/workflows/ultramodern-workspace-gates.yml', import.meta.url);
  const { jobs } = Schema.decodeUnknownSync(workflow)(parse(readFileSync(file, 'utf-8')));
  const checkout = jobs['ci-plan'].steps.find(({ name }) => name === 'Checkout the exact comparison history');
  return Schema.decodeUnknownSync(Schema.String)(checkout?.with?.['sparse-checkout']).trim().split('\n');
};
const decode = (value: string) =>
  Object.fromEntries(
    value
      .trim()
      .split('\n')
      .map((line) => {
        const separator = line.indexOf('=');
        const key = line.slice(0, separator);
        const encoded = line.slice(separator + 1);
        return [
          key,
          key === 'mode' ? encoded : Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(encoded),
        ];
      }),
  );
it('plans in the sparse checkout with no installed dependencies using the same tested impact algorithm', () => {
  const repository = mkdtempSync(path.join(os.tmpdir(), 'ontos-ci-without-deps-'));
  const fixture = path.join(repository, 'app');
  const app = fileURLToPath(new URL('../..', import.meta.url));
  const copy = (file: string) => {
    const target = path.join(fixture, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(path.join(app, file)));
  };
  try {
    const manifests = execFileSync(NATIVE_GIT, ['ls-files', '-z', '--', ':(glob)**/package.json'], {
      cwd: app,
      encoding: 'utf-8',
    })
      .split('\0')
      .filter(Boolean);
    for (const file of [
      ...manifests,
      WORKSPACE_FILE,
      'topology/ownership.json',
      'topology/reference-topology.json',
      'scripts/ci-matrices.json',
      'scripts/ci-impact.mts',
      'scripts/workspace-consumer-closure.mts',
      NO_INSTALL_PLANNER,
    ]) {
      copy(file);
    }
    // Apply the workflow's patterns with Git itself, even in a depth-one tooling checkout.
    const git = (...args: string[]) => execFileSync(NATIVE_GIT, args, { cwd: repository });
    git('init', '--quiet');
    git('add', 'app');
    const patterns = plannerCheckout();
    git('sparse-checkout', 'set', '--no-cone', ...patterns);
    expect(declaredDirectories(fixture, readFileSync(path.join(fixture, WORKSPACE_FILE), 'utf-8'))).toEqual(
      workspacePackages.map(({ directory }) => directory),
    );
    expect(existsSync(path.join(fixture, 'node_modules'))).toBe(false);
    const paths = path.join(fixture, 'paths');
    const output = path.join(fixture, 'output');
    const summary = path.join(fixture, 'summary');
    const plan = (command: string, args: readonly string[], cwd: string, mode: Readonly<Record<string, string>>) => {
      writeFileSync(output, '');
      execFileSync(command, args, {
        cwd,
        env: {
          ...mode,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          LINT_SWEEP: 'changed',
          PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        },
        stdio: 'pipe',
      });
      return decode(readFileSync(output, 'utf-8'));
    };
    // The nightly and manual backstop reaches the shell planner as BOOTSTRAP_MODE=full and the installed
    // CLI as --full; both must widen the plan.
    for (const [bootstrapMode, flags] of [
      ['affected', []],
      ['full', ['--full']],
    ] as const) {
      for (const [changed, selective] of [
        [PRICING_SOURCE, 'affected'],
        [STOREFRONT_SOURCE, 'affected'],
        ['app/scripts/check.mts', 'full'],
      ] as const) {
        writeFileSync(paths, `${changed}\0`);
        const native = plan('/bin/bash', [NO_INSTALL_PLANNER, paths], fixture, { BOOTSTRAP_MODE: bootstrapMode });
        const installed = plan(
          process.execPath,
          ['scripts/plan-ci-checks.mts', '--paths-file', paths, ...flags],
          app,
          {},
        );
        expect(native).toEqual(installed);
        // Both planners read the real documents: one owner they cannot place turns every selection off.
        expect(native['mode'], changed).toBe(bootstrapMode === 'affected' ? selective : 'full');
      }
    }
    const invalidModes: readonly Readonly<Record<string, string>>[] = [
      {},
      { BOOTSTRAP_MODE: 'Full' },
      { BOOTSTRAP_MODE: 'docs' },
    ];
    for (const mode of invalidModes) {
      expect(() => plan('/bin/bash', [NO_INSTALL_PLANNER, paths], fixture, mode)).toThrow(
        /BOOTSTRAP_MODE must be affected or full/u,
      );
    }
    git('sparse-checkout', 'set', '--no-cone', ...patterns, '!/app/verticals/pricing/package.json');
    writeFileSync(paths, `${CATALOG_SOURCE}\0`);
    expect(() => plan('/bin/bash', [NO_INSTALL_PLANNER, paths], fixture, { BOOTSTRAP_MODE: 'affected' })).toThrow(
      'Missing tracked manifest: verticals/pricing/package.json',
    );
    expect(readFileSync(output, 'utf-8')).toBe('');
  } finally {
    rmSync(repository, { force: true, recursive: true });
  }
});

it('splits a whole-tree lint in two without changing any other matrix', () => {
  const plan = planCiChecks({ changedPaths: [], forceFull: true, packages: [], templates });
  const changed = ciPlanOutputs(plan, 'changed');
  expect(changed.unit).toEqual(templates.unit);
  expect(changed.integrationBrowser).toEqual(templates.integration.filter(({ suite }) => suite === 'browser'));
  expect(changed.lint).toEqual([{ row: 1, rows: 1 }]);
  expect(ciPlanOutputs(plan, 'all')).toEqual({
    ...changed,
    lint: [
      { row: 1, rows: 2 },
      { row: 2, rows: 2 },
    ],
  });
});

/** Every owner task a list of integration rows runs, sorted. */
const ownerTasks = (rows: readonly { readonly tasks?: readonly string[] | undefined }[]) =>
  EffectArray.sort(
    rows.flatMap((row) => row.tasks ?? []),
    Order.String,
  );

// The gate-id jobs (workspace-unit, service-integration, node-artifact-build) must never receive an empty
// matrix while their gate is expected to succeed: expanding an empty matrix fails the run, and skipping it
// fails the gate.
it('gives each gate-id job at least one row for every single-owner change and either lint sweep', () => {
  for (const owner of workspacePackages) {
    const plan = planCiChecks({
      changedPaths: [`app/${owner.directory}/src/service.ts`],
      packages: workspacePackages,
      templates,
    });
    for (const lintSweep of ['all', 'changed'] as const) {
      const outputs = ciPlanOutputs(plan, lintSweep);
      if (plan.expected['workspace-unit'] === 'success') {
        expect(outputs.unit.length, `${owner.name} ${lintSweep}`).toBeGreaterThan(0);
      }
      if (plan.expected['service-integration'] === 'success') {
        expect(outputs.integration.length, `${owner.name} ${lintSweep}`).toBeGreaterThan(0);
        expect(outputs.integrationTopology.length, `${owner.name} ${lintSweep}`).toBeGreaterThan(0);
      }
      // Every consumer of the Node artifacts needs the build shards, so every planned run builds all of them.
      expect(outputs.integrationBuild, `${owner.name} ${lintSweep}`).toHaveLength(templates.build.length);
      expect(plan.expected['node-artifact-build'], owner.name).toBe('success');
      expect(outputs.unit, owner.name).toEqual(plan.unit);
      expect(outputs.integrationBrowser, owner.name).toEqual(
        plan.integration.filter(({ suite }) => suite === 'browser'),
      );
      // Every selected owner task runs on an owner row.
      expect(ownerTasks(outputs.integrationOwners), owner.name).toEqual(ownerTasks(plan.integration));
    }
  }
});
