import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { NodeServices } from '@effect/platform-node';
import { Cause, ConfigProvider, Effect, Exit, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { ApplicationMigrationPlan } from '../application-migration-plan.mts';
import { selectApplicationReleaseUnits } from '../application-release-intent.mts';
import type { ApplicationReleaseIntent } from '../application-release-intent.mts';
import { planDeploymentImpact as planDeploymentImpactEffect } from '../plan-deployment-impact.mts';
import type { DeploymentImpactPlan, PlanDeploymentImpactOptions } from '../plan-deployment-impact.mts';
import {
  findStageDeploymentBase,
  resolveStageDeploymentBase,
  StatusPagesJsonSchema,
} from '../resolve-stage-deployment-base.mts';
import type { StageDeploymentSource } from '../resolve-stage-deployment-base.mts';

const CONTACTS_SCHEMA_SOURCE = 'verticals/contacts/drizzle/0003_add_customer.sql';
const CONTACTS_WORKER_SOURCE = 'verticals/contacts/src/workers/project-contact.worker.ts';
const CONTACTS_WORKER_SETUP = 'contacts-worker';
const INVENTORY_WORKER_SETUP = 'inventory-worker';
const SHELL_FRAME_SOURCE = 'apps/shell-super-app/src/routes/shell-frame.tsx';
const OUTBOX_WORKER_HOST_SETUP = 'outbox-worker-host';

const planningFailure = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.exit,
    Effect.map(
      Exit.match({
        onFailure: Cause.pretty,
        onSuccess: () => {
          throw new Error('Expected planning failure');
        },
      }),
    ),
  );

interface FixtureOptions {
  readonly cloudflareBuildEnvironment?: Readonly<Record<string, string>>;
  readonly cloudflarePlacement?: readonly string[];
  readonly cloudflareRetiredWorkers?: readonly string[];
  readonly cloudflareUnitServiceBindings?: Readonly<Record<string, readonly string[]>>;
  readonly extraSharedPackages?: readonly FixtureOwner[];
  /** A second vertical, ordered before the first by id, with its own owner, project and setup. */
  readonly extraVerticalId?: string;
  readonly extraVerticalIds?: readonly string[];
  readonly includeContactOwner?: boolean;
  readonly includeWorker?: boolean;
  readonly omitVerticalWorkerName?: boolean;
  readonly setupIds?: readonly string[];
  readonly shellVerticalRefs?: readonly string[];
  /** A storefront application with its URL-contract and foundation packages. */
  readonly storefront?: FixtureStorefront;
  readonly verticalDependencies?: Readonly<Record<string, readonly string[]>>;
  readonly verticalId?: string;
  readonly workerOwnerIds?: readonly string[];
}

interface FixtureOwner {
  readonly id: string;
  readonly package: string;
  readonly path: string;
}

interface FixtureStorefront {
  readonly alsoInOwners?: boolean;
  readonly appDependencies?: Readonly<Record<string, string>>;
  readonly appId?: string;
  readonly appPath?: string;
  readonly foundationDependencies?: Readonly<Record<string, string>>;
  readonly kind?: string;
  readonly listedTwice?: boolean;
  readonly ownershipPackage?: string;
  readonly ownershipWithoutTopology?: boolean;
  readonly verticalDependencies?: Readonly<Record<string, string>>;
}

interface FixtureOwnership {
  readonly owners: readonly FixtureOwner[];
  readonly schemaVersion?: number;
  readonly storefrontApplications?: readonly FixtureOwner[];
}

interface FixtureTopology {
  readonly schemaVersion: number;
  readonly sharedPackages: readonly FixtureOwner[];
  readonly shell: {
    readonly cloudflare: { readonly workerName: string };
    readonly id: string;
    readonly package: string;
    readonly verticalRefs: readonly string[];
  };
  readonly storefrontApplications?: readonly (FixtureOwner & { readonly kind: string })[];
  readonly verticals: readonly {
    readonly cloudflare?: { readonly workerName: string };
    readonly id: string;
    readonly moduleFederation: {
      readonly remotes: readonly string[];
      readonly verticalRefs: readonly string[];
    };
    readonly package: string;
    readonly path: string;
  }[];
}

interface FixtureCloudflarePlacement {
  readonly buildEnvironment: Readonly<Record<string, string>>;
  readonly retiredWorkers: readonly string[];
  readonly schemaVersion: 1;
  readonly units: readonly string[];
  readonly unitServiceBindings?: Readonly<Record<string, readonly string[]>>;
}

type FixtureDocument = ApplicationReleaseIntent | FixtureCloudflarePlacement | FixtureOwnership | FixtureTopology;

const CORE_RUNTIME_OWNER = {
  id: 'core-runtime',
  package: '@app/core-runtime',
  path: 'packages/core-runtime',
} as const satisfies FixtureOwner;
const SHARED_CONTRACTS_OWNER = {
  id: 'shared-contracts',
  package: '@app/shared-contracts',
  path: 'packages/shared-contracts',
} as const satisfies FixtureOwner;
const SHELL_ID = 'shell-super-app';
const SHELL_PACKAGE = '@app/shell-super-app';
const SHELL_WORKER = 'app-shell-super-app';
const CONTACTS_WORKER = 'app-contacts';
const CONTACTS_PACKAGE = '@app/contacts';
const WORKSPACE_DEPENDENCY = 'workspace:*';
const SHELL_OWNER = {
  id: SHELL_ID,
  package: SHELL_PACKAGE,
  path: 'apps/shell-super-app',
} as const satisfies FixtureOwner;
const STOREFRONT_OWNER = {
  id: 'storefront-reference',
  package: '@app/storefront-reference',
  path: 'apps/storefront-reference',
} as const satisfies FixtureOwner;
const STOREFRONT_FOUNDATION_OWNER = {
  id: 'storefront-foundation',
  package: '@app/storefront-foundation',
  path: 'packages/storefront-foundation',
} as const satisfies FixtureOwner;
const STOREFRONT_CONTRACTS_OWNER = {
  id: 'storefront-url-contracts',
  package: '@app/storefront-url-contracts',
  path: 'packages/storefront-url-contracts',
} as const satisfies FixtureOwner;
const CLOUDFLARE_PLACEMENT_PATH = 'topology/cloudflare-placement.json';
const OWNERSHIP_PATH = 'topology/ownership.json';
const TOPOLOGY_PATH = 'topology/reference-topology.json';
const RELEASE_INTENT_PATH = 'topology/application-release-intent.json';
const PUBLISH_COMMAND_PATH = 'scripts/authorization-catalog-publish.mts';
const WORKSPACE_MANIFEST_PATH = 'pnpm-workspace.yaml';
const DOCUMENTATION_PATH = 'docs/README.md';
const SHARED_CONTRACT_PATH = 'packages/shared-contracts/src/gateway-context.ts';

const planDeploymentImpact = (options: PlanDeploymentImpactOptions) =>
  planDeploymentImpactEffect(options).pipe(Effect.provide(NodeServices.layer));

const writeJson = (root: string, relativePath: string, value: FixtureDocument) =>
  Effect.gen(function* testEffect1() {
    const target = path.join(root, relativePath);
    yield* Effect.tryPromise(() => mkdir(path.dirname(target), { recursive: true }));
    yield* Effect.tryPromise(() => writeFile(target, `${JSON.stringify(value, undefined, 2)}\n`, 'utf-8'));
  });

interface FixturePackageInputs {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly ontosContractOwner?: { readonly appId: string; readonly packageName: string };
}

const writeWorkspaceProject = (root: string, owner: FixtureOwner, inputs: FixturePackageInputs = {}) =>
  Effect.gen(function* writeWorkspaceProjectEffect() {
    const projectRoot = path.join(root, owner.path);
    yield* Effect.tryPromise(() => mkdir(projectRoot, { recursive: true }));
    yield* Effect.tryPromise(() =>
      writeFile(
        path.join(projectRoot, 'package.json'),
        `${JSON.stringify({ ...inputs, name: owner.package })}\n`,
        'utf-8',
      ),
    );
  });

const fixtureStorefrontPath = (storefront: FixtureStorefront) => ({
  ...STOREFRONT_OWNER,
  id: storefront.appId ?? STOREFRONT_OWNER.id,
  path: storefront.appPath ?? STOREFRONT_OWNER.path,
});

const fixtureStorefront = (storefront: FixtureStorefront | undefined) => {
  if (storefront === undefined) {
    return { alsoOwners: [], applicationOwners: [], applications: [], sharedPackages: [] };
  }
  const application = fixtureStorefrontPath(storefront);
  const declared = { ...application, kind: storefront.kind ?? 'storefront-application' };
  return {
    alsoOwners: storefront.alsoInOwners === true ? [application] : [],
    applicationOwners: [{ ...application, package: storefront.ownershipPackage ?? application.package }],
    applications: [
      ...(storefront.ownershipWithoutTopology === true ? [] : [declared]),
      ...(storefront.listedTwice === true ? [declared] : []),
    ],
    sharedPackages: [STOREFRONT_CONTRACTS_OWNER, STOREFRONT_FOUNDATION_OWNER],
  };
};

const writeStorefrontProjects = (root: string, storefront: FixtureStorefront | undefined) =>
  Effect.gen(function* writeStorefrontProjectsEffect() {
    if (storefront === undefined) {
      return;
    }
    yield* writeWorkspaceProject(root, fixtureStorefrontPath(storefront), {
      dependencies: storefront.appDependencies ?? {
        [STOREFRONT_CONTRACTS_OWNER.package]: WORKSPACE_DEPENDENCY,
        [STOREFRONT_FOUNDATION_OWNER.package]: WORKSPACE_DEPENDENCY,
      },
    });
    yield* writeWorkspaceProject(root, STOREFRONT_CONTRACTS_OWNER);
    yield* writeWorkspaceProject(root, STOREFRONT_FOUNDATION_OWNER, {
      dependencies: storefront.foundationDependencies ?? {
        [STOREFRONT_CONTRACTS_OWNER.package]: WORKSPACE_DEPENDENCY,
      },
    });
  });

const fixtureWorkerOwners = (options: FixtureOptions, verticalId: string): readonly string[] =>
  options.workerOwnerIds ?? (options.includeWorker === true ? [verticalId] : []);

const makeFixture = (options: FixtureOptions = {}) =>
  Effect.gen(function* testEffect2() {
    const root = yield* Effect.acquireRelease(
      Effect.tryPromise(() => mkdtemp(path.join(os.tmpdir(), 'ontos-deployment-impact-'))),
      (directory) => Effect.tryPromise(() => rm(directory, { force: true, recursive: true })).pipe(Effect.orDie),
    );
    const verticalId = options.verticalId ?? 'contacts';
    const extraVerticalIds = [
      ...(options.extraVerticalId === undefined ? [] : [options.extraVerticalId]),
      ...(options.extraVerticalIds ?? []),
    ];
    const verticalPackage = `@app/${verticalId}`;
    const verticalPath = `verticals/${verticalId}`;
    const storefront = fixtureStorefront(options.storefront);
    const sharedPackages = [
      CORE_RUNTIME_OWNER,
      SHARED_CONTRACTS_OWNER,
      ...storefront.sharedPackages,
      ...(options.extraSharedPackages ?? []),
    ];
    const vertical: FixtureTopology['verticals'][number] = {
      id: verticalId,
      moduleFederation: { remotes: [], verticalRefs: [] },
      package: verticalPackage,
      path: verticalPath,
    };
    yield* writeJson(root, TOPOLOGY_PATH, {
      schemaVersion: 1,
      sharedPackages,
      shell: {
        cloudflare: { workerName: SHELL_WORKER },
        id: SHELL_ID,
        package: SHELL_PACKAGE,
        verticalRefs: options.shellVerticalRefs ?? [verticalId],
      },
      storefrontApplications: storefront.applications,
      verticals: [
        options.omitVerticalWorkerName === true
          ? vertical
          : { ...vertical, cloudflare: { workerName: `app-${verticalId}` } },
        ...extraVerticalIds.map((id) => ({
          cloudflare: { workerName: `app-${id}` },
          id,
          moduleFederation: { remotes: [], verticalRefs: options.verticalDependencies?.[id] ?? [] },
          package: `@app/${id}`,
          path: `verticals/${id}`,
        })),
      ],
    });
    const extraVerticalOwners = extraVerticalIds.map((id) => ({
      id,
      package: `@app/${id}`,
      path: `verticals/${id}`,
    }));
    yield* writeJson(root, RELEASE_INTENT_PATH, {
      modules: [verticalId, ...extraVerticalIds].map((appId) => ({ appId })),
    });
    const placement: FixtureCloudflarePlacement = {
      buildEnvironment: options.cloudflareBuildEnvironment ?? {},
      retiredWorkers: options.cloudflareRetiredWorkers ?? [],
      schemaVersion: 1,
      units: options.cloudflarePlacement ?? [],
    };
    yield* writeJson(
      root,
      CLOUDFLARE_PLACEMENT_PATH,
      options.cloudflareUnitServiceBindings === undefined
        ? placement
        : { ...placement, unitServiceBindings: options.cloudflareUnitServiceBindings },
    );
    yield* writeJson(root, OWNERSHIP_PATH, {
      owners: [
        ...sharedPackages,
        SHELL_OWNER,
        ...storefront.alsoOwners,
        ...(options.includeContactOwner === false
          ? []
          : [{ id: verticalId, package: verticalPackage, path: verticalPath }]),
        ...extraVerticalOwners,
      ],
      schemaVersion: 1,
      storefrontApplications: storefront.applicationOwners,
    });
    yield* Effect.tryPromise(() =>
      writeFile(
        path.join(root, WORKSPACE_MANIFEST_PATH),
        'packages:\n  - \'apps/*\'\n  - verticals/*\n  - "packages/*"\nminimumReleaseAge: 1440\n',
        'utf-8',
      ),
    );
    for (const owner of [CORE_RUNTIME_OWNER, SHARED_CONTRACTS_OWNER, SHELL_OWNER]) {
      yield* writeWorkspaceProject(root, owner);
    }
    yield* writeWorkspaceProject(
      root,
      { id: verticalId, package: verticalPackage, path: verticalPath },
      { dependencies: options.storefront?.verticalDependencies ?? {} },
    );
    yield* writeStorefrontProjects(root, options.storefront);
    for (const owner of extraVerticalOwners) {
      yield* writeWorkspaceProject(root, owner);
    }
    const workerOwnerIds = fixtureWorkerOwners(options, verticalId);
    for (const ownerId of workerOwnerIds) {
      const workerRoot = path.join(root, 'verticals', ownerId);
      const ownerPackageName = `@app/${ownerId}`;
      yield* Effect.tryPromise(() => mkdir(path.join(workerRoot, 'src/worker-host'), { recursive: true }));
      yield* Effect.tryPromise(() =>
        writeFile(
          path.join(workerRoot, 'package.json'),
          `${JSON.stringify({ exports: { './outbox-worker-host': './src/worker-host/entry.ts' }, name: ownerPackageName, scripts: { 'worker:start': 'node --experimental-strip-types ./src/worker-host/main.ts' } })}\n`,
        ),
      );
      for (const generated of ['src/worker-host/main.ts', 'src/worker-host/entry.ts']) {
        yield* Effect.tryPromise(() =>
          writeFile(path.join(workerRoot, generated), '// @generated by scaffold:outbox-worker worker-host\n'),
        );
      }
    }
    const setups = options.setupIds ?? [
      'migrator',
      'spicedb',
      verticalId,
      ...extraVerticalIds,
      ...workerOwnerIds.map((ownerId) => `${ownerId}-worker`),
      ...(workerOwnerIds.length === 0 ? [] : [OUTBOX_WORKER_HOST_SETUP]),
      'shellsuperapp',
    ];
    const setupLines = setups.map((setup) => `  - setup: '${setup}'`).join('\n');
    yield* Effect.tryPromise(() => writeFile(path.join(root, 'zerops.yaml'), `zerops:\n${setupLines}\n`, 'utf-8'));
    return root;
  });

const withFixture = (run: (root: string) => Effect.Effect<void, unknown>, options?: FixtureOptions) =>
  Effect.gen(function* testEffect3() {
    const root = yield* makeFixture(options);
    yield* run(root);
  }).pipe(Effect.scoped);

it.live('deploys a generated owner worker immediately after its provider', () =>
  Effect.gen(function* testEffect4() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* testEffect5() {
          const plan = yield* planDeploymentImpact({
            changedPaths: [CONTACTS_WORKER_SOURCE],
            outboxWorkerMode: 'dedicated',
            rootDirectory: root,
          });
          expect(plan.units.providers).toEqual(['contacts', CONTACTS_WORKER_SETUP]);
          expect(plan.units.workers).toEqual([CONTACTS_WORKER_SETUP]);
          expect(plan.phases.map((phase) => phase.id)).toEqual(['contacts', CONTACTS_WORKER_SETUP]);
          expect(plan.phases[1]?.kind).toBe('worker');
          expect(plan.phases[1]?.serviceIdEnv).toBe('ZEROPS_CONTACTS_WORKER_SERVICE_ID');
          // A former host mode leaves the host running; this run stops it once the dedicated worker is up.
          expect(plan.units.stoppedWorkers).toEqual([OUTBOX_WORKER_HOST_SETUP]);
        }),
      { includeWorker: true },
    );
  }),
);

it.live('deploys the one Outbox Worker host instead of dedicated workers in the host mode', () =>
  Effect.gen(function* cloudflareWorkerHost() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* planHostMode() {
          const workerChange = yield* planDeploymentImpact({
            changedPaths: [CONTACTS_WORKER_SOURCE],
            outboxWorkerMode: 'host',
            rootDirectory: root,
          });
          expect(workerChange.units.providers).toEqual(['contacts', OUTBOX_WORKER_HOST_SETUP]);
          expect(workerChange.phases[1]).toEqual({
            id: OUTBOX_WORKER_HOST_SETUP,
            kind: 'worker',
            serviceIdEnv: 'ZEROPS_OUTBOX_WORKER_HOST_SERVICE_ID',
            stageSetup: OUTBOX_WORKER_HOST_SETUP,
          });
          // The dedicated workers of a former dedicated mode stop in the run that deploys the host.
          expect(workerChange.units.stoppedWorkers).toEqual([CONTACTS_WORKER_SETUP]);
          // No hosted owner is impacted, so the host keeps running its current artifact.
          const shellChange = yield* planDeploymentImpact({
            changedPaths: [SHELL_FRAME_SOURCE],
            outboxWorkerMode: 'host',
            rootDirectory: root,
          });
          expect(shellChange.units.providers).toEqual([]);
          // Nothing replaces the running workers, so nothing is stopped.
          expect(shellChange.units.stoppedWorkers).toEqual([]);
          // A regenerated host entry replans every unit, the host included.
          const hostChange = yield* planDeploymentImpact({
            changedPaths: ['scripts/outbox-worker-host.generated.mts'],
            outboxWorkerMode: 'host',
            rootDirectory: root,
          });
          expect(hostChange.units.providers).toContain(OUTBOX_WORKER_HOST_SETUP);
          expect(hostChange.units.providers).not.toContain(CONTACTS_WORKER_SETUP);
        }),
      { includeWorker: true },
    );
  }),
);

it.live('reconciles every worker of the Outbox Worker mode after a switch in either direction', () =>
  Effect.gen(function* reconcileWorkers() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* planReconciliation() {
          const shellChange = [SHELL_FRAME_SOURCE];
          // host -> dedicated: the host ran every owner, so each dedicated worker deploys and the host stops.
          const toDedicated = yield* planDeploymentImpact({
            changedPaths: shellChange,
            outboxWorkerMode: 'dedicated',
            reconcileWorkers: true,
            rootDirectory: root,
          });
          expect(toDedicated.units.providers).toEqual([CONTACTS_WORKER_SETUP]);
          expect(toDedicated.units.stoppedWorkers).toEqual([OUTBOX_WORKER_HOST_SETUP]);
          // dedicated -> host: the host deploys and the dedicated workers stop.
          const toHost = yield* planDeploymentImpact({
            changedPaths: shellChange,
            outboxWorkerMode: 'host',
            reconcileWorkers: true,
            rootDirectory: root,
          });
          expect(toHost.units.providers).toEqual(['contacts', OUTBOX_WORKER_HOST_SETUP]);
          expect(toHost.units.stoppedWorkers).toEqual([CONTACTS_WORKER_SETUP]);
          // The mode alone decides: the edge units the plan ships are the same in both modes.
          expect(toHost.units.cloudflare).toEqual(toDedicated.units.cloudflare);
          // Without a switch the Shell-only change deploys and stops no worker in either mode.
          for (const outboxWorkerMode of ['dedicated', 'host'] as const) {
            const steady = yield* planDeploymentImpact({
              changedPaths: shellChange,
              outboxWorkerMode,
              rootDirectory: root,
            });
            expect(steady.units.workers).toEqual([]);
            expect(steady.units.stoppedWorkers).toEqual([]);
          }
        }),
      { includeWorker: true },
    );
  }),
);

for (const outboxWorkerMode of ['host', 'dedicated'] as const) {
  it.live(`carries the ${outboxWorkerMode} worker build closure into complete release selection`, () =>
    withFixture(
      (root) =>
        Effect.gen(function* workerOwnerSelection() {
          const owners = ['contacts', 'inventory', 'unrelated'];
          const available = [...owners, SHELL_ID].map((id) => ({
            id,
            packageName: `@app/${id}`,
            path: id === SHELL_ID ? SHELL_OWNER.path : `verticals/${id}`,
            workerName: `app-${id}`,
          }));
          const baseline = yield* makeApplicationCompositionSnapshotFixture(owners);
          const plan = yield* planDeploymentImpact({
            changedPaths: [CONTACTS_WORKER_SOURCE],
            outboxWorkerMode,
            rootDirectory: root,
          });
          const selection = yield* selectApplicationReleaseUnits(
            { modules: owners.map((appId) => ({ appId })) },
            available,
            plan.units.cloudflare.map(({ id }) => ({ id })),
            baseline,
            'cloudflare',
          );
          expect(selection).toEqual({
            complete: available.slice(0, 3),
            fresh: outboxWorkerMode === 'host' ? available.slice(0, 2) : available.slice(0, 1),
            removed: [],
            retained: outboxWorkerMode === 'host' ? available.slice(2, 3) : available.slice(1, 3),
            shell: { mode: 'retained', unit: available[3] },
          });
          expect(plan.phases.filter(({ kind }) => kind === 'provider').map(({ id }) => id)).toEqual(
            selection.fresh.map(({ id }) => id),
          );
          expect(plan.units.workers).toEqual(
            outboxWorkerMode === 'host' ? [OUTBOX_WORKER_HOST_SETUP] : [CONTACTS_WORKER_SETUP],
          );

          const unrelated = yield* planDeploymentImpact({
            changedPaths: ['verticals/unrelated/src/service.ts'],
            outboxWorkerMode,
            rootDirectory: root,
          });
          expect(unrelated.units.providers).toEqual(['unrelated']);
          expect(unrelated.units.workers).toEqual([]);
          const steady = yield* planDeploymentImpact({ changedPaths: [], outboxWorkerMode, rootDirectory: root });
          expect(steady.any).toBe(false);

          const reconciled = yield* planDeploymentImpact({
            changedPaths: [],
            outboxWorkerMode,
            reconcileWorkers: true,
            rootDirectory: root,
          });
          expect(reconciled.phases.filter(({ kind }) => kind === 'provider').map(({ id }) => id)).toEqual(
            outboxWorkerMode === 'host' ? ['contacts', 'inventory'] : [],
          );
          for (const intentFile of [RELEASE_INTENT_PATH, 'releases/custom-intent.json']) {
            yield* writeJson(root, intentFile, { modules: owners.map((appId) => ({ appId })) });
            const changedIntent = yield* planDeploymentImpact({
              changedPaths: [intentFile],
              outboxWorkerMode,
              rootDirectory: root,
            }).pipe(
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ COMPOSITION_INTENT_FILE: intentFile }))),
            );
            expect(changedIntent.phases.filter(({ kind }) => kind === 'provider').map(({ id }) => id)).toEqual(
              outboxWorkerMode === 'host' ? ['contacts', 'inventory'] : [],
            );
            expect(changedIntent.units.workers).toEqual(outboxWorkerMode === 'host' ? [OUTBOX_WORKER_HOST_SETUP] : []);
          }
        }),
      {
        cloudflarePlacement: ['contacts', 'inventory', 'unrelated', SHELL_ID],
        extraVerticalIds: ['inventory', 'unrelated'],
        shellVerticalRefs: [],
        workerOwnerIds: ['contacts', 'inventory'],
      },
    ),
  );
}

it.live('fails closed when a generated worker has no Outbox Worker host setup', () =>
  Effect.gen(function* missingHostSetup() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* planWithoutHost() {
          const failure = yield* planningFailure(
            planDeploymentImpact({
              changedPaths: [CONTACTS_WORKER_SOURCE],
              rootDirectory: root,
            }),
          );
          expect(failure).toContain('Missing generated worker setup outbox-worker-host');
        }),
      {
        includeWorker: true,
        setupIds: ['migrator', 'spicedb', 'contacts', CONTACTS_WORKER_SETUP, 'shellsuperapp'],
      },
    );
  }),
);

for (const outboxWorkerMode of ['dedicated', 'host'] as const) {
  it.live(`executes only custom reviewed worker membership in ${outboxWorkerMode} mode`, () =>
    withFixture(
      (root) =>
        Effect.gen(function* reviewedWorkerExecution() {
          const intentFile = 'releases/custom-intent.json';
          yield* writeJson(root, intentFile, { modules: [{ appId: 'inventory' }] });
          const provider = ConfigProvider.layer(ConfigProvider.fromUnknown({ COMPOSITION_INTENT_FILE: intentFile }));
          const full = yield* planDeploymentImpact({ outboxWorkerMode, rootDirectory: root }).pipe(
            Effect.provide(provider),
          );
          const expectedWorkers = outboxWorkerMode === 'host' ? [OUTBOX_WORKER_HOST_SETUP] : [INVENTORY_WORKER_SETUP];
          expect(full.units.workers).toEqual(expectedWorkers);
          expect(full.units.providers).not.toContain(CONTACTS_WORKER_SETUP);
          expect(full.units.providers).toContain('contacts');
          expect(full.units.stoppedWorkers).toEqual(
            outboxWorkerMode === 'host'
              ? [CONTACTS_WORKER_SETUP, INVENTORY_WORKER_SETUP]
              : [OUTBOX_WORKER_HOST_SETUP, CONTACTS_WORKER_SETUP],
          );
          const reconciled = yield* planDeploymentImpact({
            changedPaths: [],
            outboxWorkerMode,
            reconcileWorkers: true,
            rootDirectory: root,
          }).pipe(Effect.provide(provider));
          expect(reconciled.units.workers).toEqual(expectedWorkers);
          expect(reconciled.units.stoppedWorkers).toEqual(full.units.stoppedWorkers);
          yield* writeJson(root, intentFile, { modules: [] });
          const empty = yield* planDeploymentImpact({ outboxWorkerMode, rootDirectory: root }).pipe(
            Effect.provide(provider),
          );
          expect(empty.units.workers).toEqual([]);
          expect(empty.units.stoppedWorkers).toEqual([]);
          const stopOnly = yield* planDeploymentImpact({
            changedPaths: [],
            outboxWorkerMode,
            reconcileWorkers: true,
            rootDirectory: root,
          }).pipe(Effect.provide(provider));
          expect(stopOnly.phases).toEqual([]);
          expect(stopOnly.units.workers).toEqual([]);
          expect(stopOnly.any).toBe(true);
          expect(new Set(stopOnly.units.stoppedWorkers)).toEqual(
            new Set([CONTACTS_WORKER_SETUP, INVENTORY_WORKER_SETUP, OUTBOX_WORKER_HOST_SETUP]),
          );
          yield* writeJson(root, intentFile, { modules: [{ appId: 'unknown-owner' }] });
          const rejected = yield* planningFailure(
            planDeploymentImpact({ outboxWorkerMode, rootDirectory: root }).pipe(Effect.provide(provider)),
          );
          expect(rejected).toContain('duplicate or unknown business deployment');
        }),
      { extraVerticalIds: ['inventory'], workerOwnerIds: ['contacts', 'inventory'] },
    ),
  );
}

/**
 * Each environment's plan, as the workflow reads it: production (`zerops`, `dedicated`) pushes every provider
 * (with its outbox worker) and the Shell to Zerops; stage (`cloudflare`, `host`) ships the placed units as
 * Workers and keeps only the Outbox Worker host on Zerops. Infrastructure deploys on Zerops for both.
 */
const deployTargets = (zeropsPlan: DeploymentImpactPlan, cloudflarePlan: DeploymentImpactPlan) => ({
  cloudflare: {
    edge: cloudflarePlan.units.cloudflare.map(({ id }) => id),
    zerops: [
      ...cloudflarePlan.phases.filter(({ kind }) => kind === 'infrastructure').map(({ id }) => id),
      ...cloudflarePlan.units.workers,
    ],
  },
  zerops: zeropsPlan.phases.map(({ id }) => id),
});

for (const [scenario, changedPaths, expected] of [
  [
    'a full deployment',
    undefined,
    {
      cloudflare: { edge: ['contacts', SHELL_ID], zerops: ['migrator', 'spicedb', OUTBOX_WORKER_HOST_SETUP] },
      zerops: ['migrator', 'spicedb', 'contacts', CONTACTS_WORKER_SETUP, SHELL_ID],
    },
  ],
  [
    'a shared-package change',
    [SHARED_CONTRACT_PATH],
    {
      cloudflare: { edge: ['contacts', SHELL_ID], zerops: [OUTBOX_WORKER_HOST_SETUP] },
      zerops: ['contacts', CONTACTS_WORKER_SETUP, SHELL_ID],
    },
  ],
  ['a Shell-only change', [SHELL_FRAME_SOURCE], { cloudflare: { edge: [SHELL_ID], zerops: [] }, zerops: [SHELL_ID] }],
] as const) {
  it.live(`plans both deploy targets from one topology for ${scenario}`, () =>
    Effect.gen(function* plansBothTargets() {
      yield* withFixture(
        (root) =>
          Effect.gen(function* plansBothTargetsInFixture() {
            const options =
              changedPaths === undefined ? { rootDirectory: root } : { changedPaths, rootDirectory: root };
            const zeropsPlan = yield* planDeploymentImpact({ ...options, outboxWorkerMode: 'dedicated' });
            const cloudflarePlan = yield* planDeploymentImpact({ ...options, outboxWorkerMode: 'host' });
            expect(deployTargets(zeropsPlan, cloudflarePlan)).toEqual(expected);
          }),
        { cloudflarePlacement: [SHELL_ID, 'contacts'], includeWorker: true },
      );
    }),
  );
}

const runGit = (root: string, argumentsList: readonly string[]): string =>
  execFileSync(
    '/usr/bin/git',
    ['-c', 'user.email=ontos-ci@example.invalid', '-c', 'user.name=OntOS CI', ...argumentsList],
    {
      cwd: root,
      encoding: 'utf-8',
    },
  ).trim();

it.live('plans current Contacts owner-local changes without a hard-coded owner registry', () =>
  Effect.gen(function* testEffect6() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect7() {
        const plan = yield* planDeploymentImpact({
          changedPaths: ['app/verticals/contacts/src/features/customers/customer-form.tsx'],
          rootDirectory: root,
        });
        expect(plan.units).toEqual({
          cloudflare: [],
          cloudflareRetirements: [],
          migrator: false,
          providers: ['contacts'],
          shell: false,
          spicedb: false,
          stoppedWorkers: [],
          workers: [],
        });
        expect(plan.phases.map((phase) => phase.id)).toEqual(['contacts']);
      }),
    );
  }),
);

it.live('orders authorization schema and replay migration before every affected consumer', () =>
  Effect.gen(function* testEffect8() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect9() {
        const plan = yield* planDeploymentImpact({
          changedPaths: ['packages/core-runtime/src/authorization/access-declaration.ts'],
          rootDirectory: root,
        });
        expect(plan.phases.map(({ id }) => id)).toEqual(['migrator', 'spicedb', 'contacts', SHELL_ID]);
      }),
    );
  }),
);

it.live('plans Shell-only changes for the topology-derived Shell owner', () =>
  Effect.gen(function* testEffect10() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect11() {
        const plan = yield* planDeploymentImpact({
          changedPaths: [SHELL_FRAME_SOURCE],
          rootDirectory: root,
        });
        expect(plan.phases.map((phase) => phase.id)).toEqual([SHELL_ID]);
        expect(plan.units.shell).toBe(true);
      }),
    );
  }),
);

it.live('adds the migrator before an owner whose schema or migration contract changed', () =>
  Effect.gen(function* testEffect12() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect13() {
        const plan = yield* planDeploymentImpact({
          changedPaths: [CONTACTS_SCHEMA_SOURCE],
          rootDirectory: root,
        });
        expect(plan.phases.map((phase) => phase.id)).toEqual(['migrator', 'contacts']);
      }),
    );
  }),
);

const observedMigrationPlan = (pending: boolean, verify: boolean): ApplicationMigrationPlan => {
  const migration = { hash: 'a'.repeat(64), name: '20261020063004_owner-schema' };
  return {
    initializationOwners: pending ? ['contacts'] : [],
    mode: 'selected',
    owners: [
      {
        before: {
          catalogFingerprint: 'b'.repeat(64),
          entries: pending ? [] : [migration],
          journalExists: true,
          journalName: '__drizzle_migrations_contacts',
          ownerId: 'contacts',
          schemaEvidence: 'observed-journal',
          schemasPresent: ['contacts'],
        },
        migrate: true,
        ownerId: 'contacts',
        pendingMigrations: pending ? [migration] : [],
        throughMigration: migration.name,
        verification: verify ? 'pending' : 'not_requested',
        verify,
      },
    ],
    schemaVersion: 1,
  };
};

it.live('keeps a rebuild separate from an explicitly empty native migration selection', () =>
  withFixture((root) =>
    Effect.gen(function* rebuildWithoutMigration() {
      const migrationPlan: ApplicationMigrationPlan = {
        initializationOwners: [],
        mode: 'none',
        owners: [],
        schemaVersion: 1,
      };
      const plan = yield* planDeploymentImpact({
        changedPaths: [CONTACTS_SCHEMA_SOURCE],
        migrationPlan,
        rootDirectory: root,
      });
      expect(plan.units.providers).toEqual(['contacts']);
      expect(plan.units.migrator).toBe(false);
      expect(plan.migrationPlan).toEqual(migrationPlan);
    }),
  ),
);

it.live('includes retained owner verification without inventing an artifact build', () =>
  withFixture((root) =>
    Effect.gen(function* retainedOwnerVerification() {
      const migrationPlan = observedMigrationPlan(false, true);
      const plan = yield* planDeploymentImpact({ changedPaths: [], migrationPlan, rootDirectory: root });
      expect(plan.phases.map(({ id }) => id)).toEqual(['migrator']);
      expect(plan.units.providers).toEqual([]);
      expect(plan.migrationPlan?.owners[0]?.pendingMigrations).toEqual([]);
    }),
  ),
);

it.live('includes native pending owner SQL independently of changed artifact paths', () =>
  withFixture((root) =>
    Effect.gen(function* nativePendingWithoutBuild() {
      const migrationPlan = observedMigrationPlan(true, false);
      const plan = yield* planDeploymentImpact({ changedPaths: [], migrationPlan, rootDirectory: root });
      expect(plan.units.migrator).toBe(true);
      expect(plan.units.providers).toEqual([]);
      expect(plan.migrationPlan).toEqual(migrationPlan);
    }),
  ),
);

it.live('does not repeat already journaled SQL because an owner artifact changed', () =>
  withFixture((root) =>
    Effect.gen(function* alreadyJournaledOwnerRebuild() {
      const migrationPlan = observedMigrationPlan(false, false);
      const plan = yield* planDeploymentImpact({
        changedPaths: [CONTACTS_SCHEMA_SOURCE],
        migrationPlan,
        rootDirectory: root,
      });
      expect(plan.phases.map(({ id }) => id)).toEqual(['contacts']);
      expect(plan.migrationPlan?.owners[0]?.before.entries).toHaveLength(1);
      expect(plan.units.migrator).toBe(false);
    }),
  ),
);

for (const [changedPath, owed] of [
  ['topology/authorization-catalog.json', true],
  ['app/topology/authorization-catalog.json', true],
  ['topology/access-catalog-retirements.json', true],
  ['app/topology/access-catalog-retirements.json', true],
  ['topology/staff-search-composition.json', false],
  [`topology/authorization-catalog/${'a'.repeat(64)}.json`, true],
  [PUBLISH_COMMAND_PATH, false],
  [TOPOLOGY_PATH, false],
] as const) {
  it.live(`${owed ? 'flags' : 'does not flag'} the catalog publication step for ${changedPath}`, () =>
    Effect.gen(function* catalogPublicationStep() {
      yield* withFixture((root) =>
        Effect.gen(function* catalogPublicationPlan() {
          const plan = yield* planDeploymentImpact({ changedPaths: [changedPath], rootDirectory: root });
          expect(plan.catalogPublication).toBe(owed);
          // The migrator carries the catalog the publish step reads, so a changed one deploys it.
          const requiresMigrator = owed || changedPath === 'topology/staff-search-composition.json';
          expect(!requiresMigrator || plan.units.migrator).toBe(true);
        }),
      );
    }),
  );
}

for (const changedPath of [
  'scripts/run-zerops-migrator.mjs',
  PUBLISH_COMMAND_PATH,
  'scripts/access-catalog-retirements.mts',
  'scripts/release-full-access.mts',
  'scripts/release-staff-search.mts',
  'scripts/verify-application-db-schema.mts',
  'scripts/postgres/bootstrap-runtime-role.mts',
  'scripts/postgres/runtime-role-bootstrap.mts',
  'app/scripts/postgres/runtime-role-bootstrap.mts',
  'scripts/postgres/database-login-roles.mts',
  'scripts/postgres/database-role-manifest.mts',
  'scripts/postgres/runtime-role-grants.mts',
]) {
  it.live(`includes the migrator for root migration contract ${changedPath}`, () =>
    Effect.gen(function* testEffect14() {
      yield* withFixture((root) =>
        Effect.gen(function* testEffect15() {
          const plan = yield* planDeploymentImpact({
            changedPaths: [changedPath],
            rootDirectory: root,
          });
          expect(plan.phases.map((phase) => phase.id)).toEqual(['migrator']);
        }),
      );
    }),
  );
}

it.live('includes the migrator first for the Core database identity manifest, keeping the Shell last', () =>
  Effect.gen(function* coreDatabaseIdentityManifest() {
    yield* withFixture((root) =>
      Effect.gen(function* coreDatabaseIdentityManifestPlan() {
        const plan = yield* planDeploymentImpact({
          changedPaths: ['packages/core-runtime/src/db/database-identities.ts'],
          rootDirectory: root,
        });
        const phases = plan.phases.map((phase) => phase.id);
        expect(phases[0]).toBe('migrator');
        expect(phases.at(-1)).toBe(SHELL_ID);
      }),
    );
  }),
);

it.live('includes the migrator first for the Party Registry grant manifest', () =>
  Effect.gen(function* partyGrantManifest() {
    const plan = yield* planDeploymentImpact({
      changedPaths: ['verticals/party-registry/src/db/database-grants.ts'],
      rootDirectory: path.resolve(import.meta.dirname, '../..'),
    });
    expect(plan.phases.map((phase) => phase.id)).toEqual(['migrator', 'party-registry', 'party-registry-worker']);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live('expands shared-package changes to every consumer in dependency order', () =>
  Effect.gen(function* testEffect18() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect19() {
        const plan = yield* planDeploymentImpact({
          changedPaths: [SHARED_CONTRACT_PATH],
          rootDirectory: root,
        });
        expect(plan.phases.map((phase) => phase.id)).toEqual(['contacts', SHELL_ID]);
      }),
    );
  }),
);

const SELECTIVE_CONTRACT_OWNER = {
  id: 'contacts-contracts',
  package: '@app/contacts-contracts',
  path: 'packages/contacts-contracts',
} as const satisfies FixtureOwner;
const TRANSITIVE_CONTRACT_OWNER = {
  id: 'consumer-contracts',
  package: '@app/consumer-contracts',
  path: 'packages/consumer-contracts',
} as const satisfies FixtureOwner;
const SELECTIVE_CONTRACT_SOURCE = 'packages/contacts-contracts/src/public.ts';
const DIRECT_CONSUMER = { id: 'alpha', package: '@app/alpha', path: 'verticals/alpha' } as const;
const UNRELATED_OWNER = { id: 'unrelated', package: '@app/unrelated', path: 'verticals/unrelated' } as const;

const withSelectivePackageFixture = (run: (root: string) => Effect.Effect<void, unknown>) =>
  withFixture(
    (root) =>
      Effect.gen(function* selectivePackageFixture() {
        yield* writeWorkspaceProject(root, SELECTIVE_CONTRACT_OWNER, {
          ontosContractOwner: { appId: 'contacts', packageName: CONTACTS_PACKAGE },
        });
        yield* writeWorkspaceProject(root, TRANSITIVE_CONTRACT_OWNER, {
          dependencies: { [SELECTIVE_CONTRACT_OWNER.package]: WORKSPACE_DEPENDENCY },
        });
        yield* writeWorkspaceProject(root, DIRECT_CONSUMER, {
          dependencies: { [SELECTIVE_CONTRACT_OWNER.package]: WORKSPACE_DEPENDENCY },
        });
        yield* writeWorkspaceProject(root, SHELL_OWNER, {
          devDependencies: { [TRANSITIVE_CONTRACT_OWNER.package]: WORKSPACE_DEPENDENCY },
        });
        yield* run(root);
      }),
    {
      cloudflarePlacement: ['contacts', DIRECT_CONSUMER.id, UNRELATED_OWNER.id, SHELL_ID],
      extraSharedPackages: [SELECTIVE_CONTRACT_OWNER, TRANSITIVE_CONTRACT_OWNER],
      extraVerticalIds: [DIRECT_CONSUMER.id, UNRELATED_OWNER.id],
      shellVerticalRefs: [],
      verticalDependencies: { [DIRECT_CONSUMER.id]: ['contacts'] },
    },
  );

it.live('selects a contract producer and direct/build-transitive consumers while retaining unrelated D', () =>
  withSelectivePackageFixture((root) =>
    Effect.gen(function* selectiveContractClosure() {
      const plan = yield* planDeploymentImpact({ changedPaths: [SELECTIVE_CONTRACT_SOURCE], rootDirectory: root });
      expect(plan.phases.map(({ id }) => id)).toEqual(['contacts', DIRECT_CONSUMER.id, SHELL_ID]);
      expect(plan.units.cloudflare.map(({ id }) => id)).toEqual(['contacts', DIRECT_CONSUMER.id, SHELL_ID]);
      expect(plan.units.providers).not.toContain(UNRELATED_OWNER.id);
      expect(plan.units.migrator).toBe(false);
      const businessOwners = ['contacts', DIRECT_CONSUMER.id, UNRELATED_OWNER.id];
      const baseline = yield* makeApplicationCompositionSnapshotFixture(businessOwners);
      const selection = yield* selectApplicationReleaseUnits(
        { modules: businessOwners.map((appId) => ({ appId })) },
        [...businessOwners, SHELL_ID].map((id) => ({
          id,
          packageName: `@app/${id}`,
          path: id === SHELL_ID ? SHELL_OWNER.path : `verticals/${id}`,
          workerName: `app-${id}`,
        })),
        plan.units.cloudflare.map(({ id }) => ({ id })),
        baseline,
        'cloudflare',
      );
      expect(selection.complete.map(({ id }) => id)).toEqual(businessOwners);
      expect(selection.fresh.map(({ id }) => id)).toEqual(['contacts', DIRECT_CONSUMER.id]);
      expect(selection.retained.map(({ id }) => id)).toEqual([UNRELATED_OWNER.id]);
      expect(selection.shell.mode).toBe('fresh');
      const core = yield* planDeploymentImpact({
        changedPaths: ['packages/core-runtime/src/core.ts'],
        rootDirectory: root,
      });
      expect(core.units.providers).toContain(UNRELATED_OWNER.id);
      expect(core.units.cloudflare.map(({ id }) => id)).toContain(UNRELATED_OWNER.id);
    }),
  ),
);

for (const dependency of [
  { failure: 'unknown local dependency', name: '@app/missing', version: WORKSPACE_DEPENDENCY },
  { failure: 'uncertain local dependency', name: 'uncertain', version: 'file:../unmapped' },
  {
    failure: 'uncertain local dependency',
    name: SELECTIVE_CONTRACT_OWNER.package,
    version: 'workspace:@app/missing@*',
  },
]) {
  it.live(`fails closed for a shared-package impact with ${dependency.failure}`, () =>
    withSelectivePackageFixture((root) =>
      Effect.gen(function* uncertainPackageConsumer() {
        yield* writeWorkspaceProject(root, UNRELATED_OWNER, {
          dependencies: { [dependency.name]: dependency.version },
        });
        const failure = yield* planningFailure(
          planDeploymentImpact({ changedPaths: [SELECTIVE_CONTRACT_SOURCE], rootDirectory: root }),
        );
        expect(failure).toContain(dependency.failure);
      }),
    ),
  );
}

it.live('resolves source/build dependency cycles without omitting an affected consumer', () =>
  withSelectivePackageFixture((root) =>
    Effect.gen(function* cyclicPackageConsumers() {
      yield* writeWorkspaceProject(root, UNRELATED_OWNER, {
        dependencies: { [TRANSITIVE_CONTRACT_OWNER.package]: WORKSPACE_DEPENDENCY },
      });
      yield* writeWorkspaceProject(root, TRANSITIVE_CONTRACT_OWNER, {
        dependencies: {
          [SELECTIVE_CONTRACT_OWNER.package]: WORKSPACE_DEPENDENCY,
          [UNRELATED_OWNER.package]: WORKSPACE_DEPENDENCY,
        },
      });
      const plan = yield* planDeploymentImpact({ changedPaths: [SELECTIVE_CONTRACT_SOURCE], rootDirectory: root });
      expect(plan.units.providers).toContain(UNRELATED_OWNER.id);
      expect(plan.units.cloudflare.map(({ id }) => id)).toContain(UNRELATED_OWNER.id);
    }),
  ),
);

it.live('keeps shared package manifest changes conservative when dependency/owner declarations can change', () =>
  withSelectivePackageFixture((root) =>
    Effect.gen(function* changedPackageMetadata() {
      const plan = yield* planDeploymentImpact({
        changedPaths: [`${SELECTIVE_CONTRACT_OWNER.path}/package.json`],
        rootDirectory: root,
      });
      expect(plan.units.providers).toContain(UNRELATED_OWNER.id);
    }),
  ),
);

it.live('fails closed for inconsistent contract producer metadata', () =>
  withSelectivePackageFixture((root) =>
    Effect.gen(function* inconsistentContractProducer() {
      yield* writeWorkspaceProject(root, SELECTIVE_CONTRACT_OWNER, {
        ontosContractOwner: { appId: 'contacts', packageName: '@app/unrelated' },
      });
      const failure = yield* planningFailure(
        planDeploymentImpact({ changedPaths: [SELECTIVE_CONTRACT_SOURCE], rootDirectory: root }),
      );
      expect(failure).toContain('unknown or inconsistent producer');
    }),
  ),
);

it.live('conservatively selects all units when a shared package has no proven consumers', () =>
  withSelectivePackageFixture((root) =>
    Effect.gen(function* unconsumedPackage() {
      yield* writeWorkspaceProject(root, SELECTIVE_CONTRACT_OWNER);
      yield* writeWorkspaceProject(root, DIRECT_CONSUMER);
      yield* writeWorkspaceProject(root, TRANSITIVE_CONTRACT_OWNER);
      const plan = yield* planDeploymentImpact({ changedPaths: [SELECTIVE_CONTRACT_SOURCE], rootDirectory: root });
      expect(plan.units.providers).toContain(UNRELATED_OWNER.id);
    }),
  ),
);

it.live('deploys placed Cloudflare units that are impacted, providers before the Shell', () =>
  Effect.gen(function* plansCloudflareDeployments() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* plansCloudflareDeploymentsInFixture() {
          const shared = yield* planDeploymentImpact({
            changedPaths: [SHARED_CONTRACT_PATH],
            rootDirectory: root,
          });
          expect(shared.units.cloudflare).toEqual([
            { id: 'contacts', packageName: CONTACTS_PACKAGE, workerName: CONTACTS_WORKER },
            { id: SHELL_ID, packageName: SHELL_PACKAGE, workerName: SHELL_WORKER },
          ]);
          const shellOnly = yield* planDeploymentImpact({
            changedPaths: ['apps/shell-super-app/src/routes/page.tsx'],
            rootDirectory: root,
          });
          expect(shellOnly.units.cloudflare.map(({ id }) => id)).toEqual([SHELL_ID]);
        }),
      { cloudflarePlacement: [SHELL_ID, 'contacts'] },
    );
  }),
);

it.live('replans every placed unit when the edge deploy workflow changes', () =>
  Effect.gen(function* replansPlacedUnitsForDeployInputs() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* replansPlacedUnitsForDeployInputsInFixture() {
          for (const changedPath of [
            '.github/workflows/ultramodern-workspace-gates.yml',
            '.github/actions/install-app/action.yml',
          ]) {
            const plan = yield* planDeploymentImpact({ changedPaths: [changedPath], rootDirectory: root });
            expect(plan.units.cloudflare.map(({ id }) => id)).toEqual(['contacts']);
            expect(plan.phases).toEqual([]);
          }
        }),
      { cloudflarePlacement: ['contacts'] },
    );
  }),
);

it.live('keeps an unchanged Shell and infrastructure out of a reviewed composition selection change', () =>
  Effect.gen(function* preservesShellForPublicationInput() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* preservesShellForPublicationInputInFixture() {
          const plan = yield* planDeploymentImpact({
            changedPaths: ['topology/application-release-intent.json'],
            rootDirectory: root,
          });
          expect(plan.units.cloudflare).toEqual([]);
          expect(plan.phases).toEqual([]);
          expect(plan.units.migrator).toBe(false);
          expect(plan.units.spicedb).toBe(false);
        }),
      { cloudflarePlacement: [SHELL_ID, 'contacts'] },
    );
  }),
);

it.live('replans every unit, on Zerops and the edge, when the planner itself changes', () =>
  Effect.gen(function* replansEverythingForPlannerChanges() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* replansEverythingForPlannerChangesInFixture() {
          const plan = yield* planDeploymentImpact({
            changedPaths: ['scripts/plan-deployment-impact.mts'],
            rootDirectory: root,
          });
          expect(plan.units.cloudflare.map(({ id }) => id)).toEqual(['contacts', SHELL_ID]);
          expect(plan.phases.map((phase) => phase.id)).toEqual(['migrator', 'spicedb', 'contacts', SHELL_ID]);
        }),
      { cloudflarePlacement: [SHELL_ID, 'contacts'] },
    );
  }),
);

it.live('replans every placed unit when the edge build environment changes', () =>
  Effect.gen(function* replansPlacedUnitsForBuildEnvironment() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* replansPlacedUnitsForBuildEnvironmentInFixture() {
          const plan = yield* planDeploymentImpact({ changedPaths: [CLOUDFLARE_PLACEMENT_PATH], rootDirectory: root });
          expect(plan.units.cloudflare.map(({ id }) => id)).toEqual(['contacts']);
        }),
      {
        cloudflareBuildEnvironment: { ULTRAMODERN_MF_DEV_ORIGIN: 'https://stage.example.test' },
        cloudflarePlacement: ['contacts'],
      },
    );
  }),
);

it.live('fails closed for an edge build variable the Cloudflare builds do not read', () =>
  Effect.gen(function* failsClosedForForeignBuildVariable() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* failsClosedForForeignBuildVariableInFixture() {
          expect(
            yield* planningFailure(planDeploymentImpact({ changedPaths: [DOCUMENTATION_PATH], rootDirectory: root })),
          ).toMatch(/buildEnvironment key "CLOUDFLARE_API_TOKEN" must be a MODERN_, ULTRAMODERN_ or VERTICAL_ build/u);
        }),
      { cloudflareBuildEnvironment: { CLOUDFLARE_API_TOKEN: 'leaked' }, cloudflarePlacement: ['contacts'] },
    );
  }),
);

it.live('fails closed when edge build configuration overrides the run or Worker identity', () =>
  Effect.gen(function* failsClosedForReservedBuildVariables() {
    for (const key of [
      'ULTRAMODERN_SOURCE_REVISION',
      'ULTRAMODERN_DEPLOYMENT_ENVIRONMENT',
      'VERTICAL_PRICING_WORKER_NAME',
      'VERTICAL_PRICE_GROUP_CATALOG_WORKER_BINDING',
    ]) {
      yield* withFixture(
        (root) =>
          Effect.gen(function* failsClosedForReservedBuildVariableInFixture() {
            expect(
              yield* planningFailure(planDeploymentImpact({ changedPaths: [DOCUMENTATION_PATH], rootDirectory: root })),
            ).toContain(`buildEnvironment must not set "${key}"`);
          }),
        { cloudflareBuildEnvironment: { [key]: 'forged' }, cloudflarePlacement: ['contacts'] },
      );
    }
  }),
);

const commitPlacement = (
  root: string,
  placement: readonly string[],
  retiredWorkers: readonly string[],
  message: string,
) =>
  Effect.gen(function* commitPlacementEffect() {
    yield* writeJson(root, CLOUDFLARE_PLACEMENT_PATH, {
      buildEnvironment: {},
      retiredWorkers,
      schemaVersion: 1,
      units: placement,
    });
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-m', message]);
    return runGit(root, ['rev-parse', 'HEAD']);
  });

it.live('refuses to drop a deployed Worker from placement until it is listed for retirement', () =>
  Effect.gen(function* retiresRemovedWorkers() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* retiresRemovedWorkersInFixture() {
          runGit(root, ['init']);
          runGit(root, ['add', '.']);
          runGit(root, ['commit', '-m', 'contacts and Shell on the edge']);
          const deployed = runGit(root, ['rev-parse', 'HEAD']);
          const dropped = yield* commitPlacement(root, ['contacts'], [], 'drop the Shell');
          expect(
            yield* planningFailure(
              planDeploymentImpact({ baseRevision: deployed, headRevision: dropped, rootDirectory: root }),
            ),
          ).toContain(`no longer places or retires Worker "${SHELL_WORKER}"; keep it in retiredWorkers`);
          // A full plan of the same head still reconciles against the last edge deployment.
          expect(
            yield* planningFailure(
              planDeploymentImpact({ headRevision: dropped, placementBaseRevision: deployed, rootDirectory: root }),
            ),
          ).toContain(`no longer places or retires Worker "${SHELL_WORKER}"`);
          const retired = yield* commitPlacement(root, ['contacts'], [SHELL_WORKER], 'retire the Shell');
          const plan = yield* planDeploymentImpact({
            baseRevision: deployed,
            headRevision: retired,
            rootDirectory: root,
          });
          expect(plan.units.cloudflareRetirements).toEqual([{ packageName: SHELL_PACKAGE, workerName: SHELL_WORKER }]);
          // The ledger carries forward: a later placement cannot forget a retired Worker.
          const forgotten = yield* commitPlacement(root, ['contacts'], [], 'forget the retired Shell');
          expect(
            yield* planningFailure(
              planDeploymentImpact({ baseRevision: retired, headRevision: forgotten, rootDirectory: root }),
            ),
          ).toContain(`no longer places or retires Worker "${SHELL_WORKER}"`);
          // A Worker still placed cannot also be retired.
          const contradictory = yield* commitPlacement(root, ['contacts'], [CONTACTS_WORKER], 'retire contacts');
          expect(
            yield* planningFailure(
              planDeploymentImpact({ baseRevision: retired, headRevision: contradictory, rootDirectory: root }),
            ),
          ).toContain(`retires "${CONTACTS_WORKER}", which a placed unit still deploys`);
          // The placed Shell binds every vertical, so no vertical can leave placement while it stays.
          const orphaning = yield* commitPlacement(
            root,
            [SHELL_ID],
            [CONTACTS_WORKER],
            'drop contacts under the Shell',
          );
          expect(
            yield* planningFailure(
              planDeploymentImpact({ baseRevision: deployed, headRevision: orphaning, rootDirectory: root }),
            ),
          ).toContain('places the Shell, which binds every vertical, but not "contacts"');
        }),
      { cloudflarePlacement: [SHELL_ID, 'contacts'] },
    );
  }),
);

it.live('fails when the placement base names Workers it has no topology for', () =>
  Effect.gen(function* failsForPlacementWithoutTopology() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* failsForPlacementWithoutTopologyInFixture() {
          runGit(root, ['init']);
          runGit(root, ['add', CLOUDFLARE_PLACEMENT_PATH]);
          runGit(root, ['commit', '-m', 'placement without topology']);
          const base = runGit(root, ['rev-parse', 'HEAD']);
          runGit(root, ['add', '.']);
          runGit(root, ['commit', '-m', 'everything']);
          expect(
            yield* planningFailure(planDeploymentImpact({ placementBaseRevision: base, rootDirectory: root })),
          ).toContain(`has ${CLOUDFLARE_PLACEMENT_PATH} but no reference topology`);
        }),
      { cloudflarePlacement: ['contacts'] },
    );
  }),
);

it.live('fails closed when two placed units share a Worker name', () =>
  Effect.gen(function* failsClosedForSharedWorkerName() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* failsClosedForSharedWorkerNameInFixture() {
          const topologyPath = path.join(root, 'topology/reference-topology.json');
          const topology = yield* Effect.tryPromise(() => readFile(topologyPath, 'utf-8'));
          yield* Effect.tryPromise(() =>
            writeFile(
              topologyPath,
              topology.replace(`"workerName": "${CONTACTS_WORKER}"`, `"workerName": "${SHELL_WORKER}"`),
              'utf-8',
            ),
          );
          expect(
            yield* planningFailure(planDeploymentImpact({ changedPaths: [DOCUMENTATION_PATH], rootDirectory: root })),
          ).toContain(`under the same Worker "${SHELL_WORKER}"`);
        }),
      { cloudflarePlacement: [SHELL_ID, 'contacts'] },
    );
  }),
);

const UNREFERENCED_VERTICAL = 'zeta-ledger';

it.live('deploys the Shell Worker after every placed vertical it binds, not only its MF remotes', () =>
  Effect.gen(function* ordersShellAfterAllVerticals() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* ordersShellAfterAllVerticalsInFixture() {
          const plan = yield* planDeploymentImpact({ changedPaths: [SHARED_CONTRACT_PATH], rootDirectory: root });
          expect(plan.units.cloudflare.map(({ id }) => id)).toEqual([UNREFERENCED_VERTICAL, SHELL_ID]);
        }),
      {
        cloudflarePlacement: [SHELL_ID, UNREFERENCED_VERTICAL],
        shellVerticalRefs: [],
        verticalId: UNREFERENCED_VERTICAL,
      },
    );
  }),
);

const BINDING_CONSUMER = 'alpha-orders';

it.live('deploys a service-binding target before the vertical that binds it', () =>
  Effect.gen(function* ordersServiceBindingTargetsFirst() {
    for (const [unitServiceBindings, expected] of [
      [{}, [BINDING_CONSUMER, 'contacts', SHELL_ID]],
      [{ [BINDING_CONSUMER]: ['contacts'] }, ['contacts', BINDING_CONSUMER, SHELL_ID]],
    ] as const) {
      yield* withFixture(
        (root) =>
          Effect.gen(function* ordersServiceBindingTargetsFirstInFixture() {
            const plan = yield* planDeploymentImpact({ changedPaths: [SHARED_CONTRACT_PATH], rootDirectory: root });
            expect(plan.units.cloudflare.map(({ id }) => id)).toEqual(expected);
          }),
        {
          cloudflarePlacement: [SHELL_ID, BINDING_CONSUMER, 'contacts'],
          cloudflareUnitServiceBindings: unitServiceBindings,
          extraVerticalId: BINDING_CONSUMER,
        },
      );
    }
  }),
);

it.live('rejects a service binding that does not name another placed vertical', () =>
  Effect.gen(function* rejectsInvalidServiceBindings() {
    for (const [unitServiceBindings, message] of [
      [{ [BINDING_CONSUMER]: [BINDING_CONSUMER] }, `binds "${BINDING_CONSUMER}" to "${BINDING_CONSUMER}"`],
      [{ [BINDING_CONSUMER]: [SHELL_ID] }, `binds "${BINDING_CONSUMER}" to "${SHELL_ID}"`],
      [{ [BINDING_CONSUMER]: ['missing'] }, `binds "${BINDING_CONSUMER}" to "missing"`],
      [{ missing: ['contacts'] }, 'unitServiceBindings names "missing"'],
    ] as const) {
      yield* withFixture(
        (root) =>
          Effect.gen(function* rejectsInvalidServiceBindingsInFixture() {
            expect(
              yield* planningFailure(planDeploymentImpact({ changedPaths: [DOCUMENTATION_PATH], rootDirectory: root })),
            ).toContain(message);
          }),
        {
          cloudflarePlacement: [SHELL_ID, BINDING_CONSUMER, 'contacts'],
          cloudflareUnitServiceBindings: unitServiceBindings,
          extraVerticalId: BINDING_CONSUMER,
        },
      );
    }
  }),
);

it.live('keeps unplaced units off Cloudflare', () =>
  Effect.gen(function* keepsUnplacedUnitsOffCloudflare() {
    yield* withFixture((root) =>
      Effect.gen(function* keepsUnplacedUnitsOffCloudflareInFixture() {
        const plan = yield* planDeploymentImpact({
          changedPaths: [SHARED_CONTRACT_PATH],
          rootDirectory: root,
        });
        expect(plan.units.cloudflare).toEqual([]);
        expect(plan.phases.map((phase) => phase.id)).toEqual(['contacts', SHELL_ID]);
      }),
    );
  }),
);

for (const [placement, failure] of [
  [['billing'], /places "billing", which is not a topology delivery unit/u],
  [['contacts', 'contacts'], /places "contacts" more than once/u],
  [['core-runtime'], /places "core-runtime", which is not a topology delivery unit/u],
] as const) {
  it.live(`fails closed for Cloudflare placement ${placement.join(', ')}`, () =>
    Effect.gen(function* failsClosedForPlacement() {
      yield* withFixture(
        (root) =>
          Effect.gen(function* failsClosedForPlacementInFixture() {
            expect(
              yield* planningFailure(planDeploymentImpact({ changedPaths: [DOCUMENTATION_PATH], rootDirectory: root })),
            ).toMatch(failure);
          }),
        { cloudflarePlacement: placement },
      );
    }),
  );
}

it.live('fails closed for a Cloudflare placement whose topology entry names no Worker', () =>
  Effect.gen(function* failsClosedWithoutWorkerName() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* failsClosedWithoutWorkerNameInFixture() {
          expect(
            yield* planningFailure(planDeploymentImpact({ changedPaths: [DOCUMENTATION_PATH], rootDirectory: root })),
          ).toMatch(/places "contacts", whose topology entry names no Cloudflare workerName/u);
        }),
      { cloudflarePlacement: ['contacts'], omitVerticalWorkerName: true },
    );
  }),
);

it.live('expands a provider public-contract change to the dependent Shell', () =>
  Effect.gen(function* testEffect20() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect21() {
        const plan = yield* planDeploymentImpact({
          changedPaths: ['verticals/contacts/shared/api.ts'],
          rootDirectory: root,
        });
        expect(plan.phases.map((phase) => phase.id)).toEqual(['contacts', SHELL_ID]);
      }),
    );
  }),
);

it.live('orders SpiceDB before all consumers for authorization runtime changes', () =>
  Effect.gen(function* testEffect22() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect23() {
        const plan = yield* planDeploymentImpact({
          changedPaths: ['packages/core-runtime/spicedb/bootstrap.yaml'],
          rootDirectory: root,
        });
        expect(plan.phases.map((phase) => phase.id)).toEqual(['spicedb', 'contacts', SHELL_ID]);
      }),
    );
  }),
);

for (const changedPath of ['scripts/run-zerops-spicedb.sh', 'scripts/spicedb-datastore-uri.sh']) {
  it.live(`redeploys SpiceDB and its consumers for the SpiceDB service script ${changedPath}`, () =>
    Effect.gen(function* spiceDbServiceScriptEffect() {
      yield* withFixture((root) =>
        Effect.gen(function* spiceDbServiceScriptPlanEffect() {
          const plan = yield* planDeploymentImpact({ changedPaths: [changedPath], rootDirectory: root });
          expect(plan.phases.map((phase) => phase.id)).toEqual(['spicedb', 'contacts', SHELL_ID]);
        }),
      );
    }),
  );
}

for (const changedPath of [
  'scripts/postgres/bootstrap-spicedb-database.mts',
  'packages/core-runtime/src/install/spicedb-database-config.ts',
  'pnpm-lock.yaml',
  WORKSPACE_MANIFEST_PATH,
  '.mise.toml',
  'scripts/generate-outbox-worker-deployment.mjs',
  'scripts/materialize-outbox-worker.mjs',
  'scripts/materialize-zerops-environment.mts',
  'scripts/materialize-ontos-zerops-runtime.mjs',
  'scripts/outbox-worker-delivery.mjs',
  'scripts/install-zerops-node.sh',
  'scripts/verify-zerops-workspace-install.mts',
  'zerops.yaml',
  TOPOLOGY_PATH,
  'module-federation.shared.ts',
  'tsconfig.base.json',
  'scripts/generate-ontos-module-contract.mts',
  'scripts/ontos-shell-runtime-contract.ts',
  'scripts/application-migration-inventory.mts',
  'scripts/migration-reader.mts',
  'scripts/application-migration-plan.mts',
  'scripts/application-migration-publication.mts',
  'scripts/application-migration-runtime.mts',
]) {
  it.live(`conservatively deploys every phase for ${changedPath}`, () =>
    Effect.gen(function* testEffect24() {
      yield* withFixture((root) =>
        Effect.gen(function* testEffect25() {
          const plan = yield* planDeploymentImpact({
            changedPaths: [changedPath],
            rootDirectory: root,
          });
          expect(plan.phases.map((phase) => phase.id)).toEqual(['migrator', 'spicedb', 'contacts', SHELL_ID]);
        }),
      );
    }),
  );
}

it.live('produces a reviewed no-op for documentation-only changes', () =>
  Effect.gen(function* testEffect26() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect27() {
        const plan = yield* planDeploymentImpact({
          changedPaths: ['docs/architecture/DEPLOYMENT.md'],
          rootDirectory: root,
        });
        expect(plan.any).toBe(false);
        expect(plan.phases).toEqual([]);
      }),
    );
  }),
);

it.live('fails closed for the unknown destination of a renamed application directory', () =>
  Effect.gen(function* testEffect28() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect29() {
        expect(
          yield* planningFailure(
            planDeploymentImpact({
              changedPaths: ['verticals/contacts/src/index.ts', 'verticals/relationships/src/index.ts'],
              rootDirectory: root,
            }),
          ),
        ).toMatch(/unknown changed path "verticals\/relationships\/src\/index\.ts" in application area "verticals"/u);
      }),
    );
  }),
);

it.live('fails closed when a topology delivery unit has no ownership entry', () =>
  Effect.gen(function* testEffect30() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* testEffect31() {
          expect(
            yield* planningFailure(
              planDeploymentImpact({
                changedPaths: [DOCUMENTATION_PATH],
                rootDirectory: root,
              }),
            ),
          ).toMatch(/topology delivery unit "contacts" is missing from topology\/ownership\.json/u);
        }),
      { includeContactOwner: false },
    );
  }),
);

it.live('fails closed when topology and ownership identities disagree', () =>
  Effect.gen(function* testEffect32() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect33() {
        yield* writeJson(root, OWNERSHIP_PATH, {
          owners: [
            CORE_RUNTIME_OWNER,
            SHARED_CONTRACTS_OWNER,
            SHELL_OWNER,
            {
              id: 'contacts',
              package: '@app/contacts-old',
              path: 'verticals/contacts-old',
            },
          ],
        });
        expect(
          yield* planningFailure(
            planDeploymentImpact({
              changedPaths: [DOCUMENTATION_PATH],
              rootDirectory: root,
            }),
          ),
        ).toMatch(/topology and ownership disagree for "contacts"/u);
      }),
    );
  }),
);

it.live('fails closed when shared-package topology and ownership identities disagree', () =>
  Effect.gen(function* testEffect34() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect35() {
        yield* writeJson(root, OWNERSHIP_PATH, {
          owners: [
            { ...CORE_RUNTIME_OWNER, path: 'packages/core-runtime-old' },
            SHARED_CONTRACTS_OWNER,
            SHELL_OWNER,
            {
              id: 'contacts',
              package: CONTACTS_PACKAGE,
              path: 'verticals/contacts',
            },
          ],
        });
        expect(
          yield* planningFailure(
            planDeploymentImpact({
              changedPaths: [DOCUMENTATION_PATH],
              rootDirectory: root,
            }),
          ),
        ).toMatch(/topology and ownership disagree for shared package "core-runtime"/u);
      }),
    );
  }),
);

it.live('fails closed when a topology unit has no supported stage setup', () =>
  Effect.gen(function* testEffect36() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* testEffect37() {
          expect(
            yield* planningFailure(
              planDeploymentImpact({
                changedPaths: [DOCUMENTATION_PATH],
                rootDirectory: root,
              }),
            ),
          ).toMatch(/topology delivery unit "contacts" has unsupported stage setup "contacts"/u);
        }),
      { setupIds: ['migrator', 'spicedb', 'shellsuperapp'] },
    );
  }),
);

it.live('rejects an all-zero comparison base instead of planning a full deployment', () =>
  Effect.gen(function* testEffect38() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect39() {
        const failure = yield* planningFailure(
          planDeploymentImpact({
            baseRevision: '0000000000000000000000000000000000000000',
            headRevision: 'HEAD',
            rootDirectory: root,
          }),
        );
        expect(failure).toContain('is not a commit in this checkout');
        expect(failure).toContain('-f full=true');
      }),
    );
  }),
);

const UNDECLARED_PACKAGE = {
  id: 'foo',
  package: '@app/foo',
  path: 'packages/foo',
} as const satisfies FixtureOwner;

it.live('fails a full deployment for a workspace package missing from the topology', () =>
  Effect.gen(function* testEffectUndeclaredPackage() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffectUndeclaredPackageBody() {
        yield* writeWorkspaceProject(root, UNDECLARED_PACKAGE);
        const failure = yield* planningFailure(planDeploymentImpact({ rootDirectory: root }));
        expect(failure).toContain(
          'workspace project "packages/foo" is not declared in topology; add it to reference-topology.json sharedPackages and topology/ownership.json owners',
        );
      }),
    );
  }),
);

it.live('plans a full deployment once the workspace package is declared in topology and ownership', () =>
  Effect.gen(function* testEffectDeclaredPackage() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* testEffectDeclaredPackageBody() {
          yield* writeWorkspaceProject(root, UNDECLARED_PACKAGE);
          const plan = yield* planDeploymentImpact({ rootDirectory: root });
          expect(plan.comparison.mode).toBe('full');
          expect(plan.phases.map((phase) => phase.id)).toEqual(['migrator', 'spicedb', 'contacts', SHELL_ID]);
        }),
      { extraSharedPackages: [UNDECLARED_PACKAGE] },
    );
  }),
);

it.live('fails a diff deployment for a workspace vertical missing from the topology', () =>
  Effect.gen(function* testEffectUndeclaredVertical() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffectUndeclaredVerticalBody() {
        yield* writeWorkspaceProject(root, { id: 'orders', package: '@app/orders', path: 'verticals/orders' });
        const failure = yield* planningFailure(
          planDeploymentImpact({ changedPaths: [DOCUMENTATION_PATH], rootDirectory: root }),
        );
        expect(failure).toContain('workspace project "verticals/orders" is not declared in topology');
      }),
    );
  }),
);

it.live('ignores workspace directories without a package manifest', () =>
  Effect.gen(function* testEffectNonProjectDirectory() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffectNonProjectDirectoryBody() {
        yield* Effect.tryPromise(() => mkdir(path.join(root, 'packages/.cache'), { recursive: true }));
        const plan = yield* planDeploymentImpact({ changedPaths: [DOCUMENTATION_PATH], rootDirectory: root });
        expect(plan.any).toBe(false);
      }),
    );
  }),
);

it.live('reads every workspace glob of an indentationless YAML list with comments', () =>
  Effect.gen(function* testEffectCommentedWorkspace() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffectCommentedWorkspaceBody() {
        yield* Effect.tryPromise(() =>
          writeFile(
            path.join(root, WORKSPACE_MANIFEST_PATH),
            "packages:\n- 'apps/*'\n\n# verticals and shared packages\n- verticals/* # providers\n- packages/*\ncatalogs: {}\n",
            'utf-8',
          ),
        );
        yield* writeWorkspaceProject(root, UNDECLARED_PACKAGE);
        const failure = yield* planningFailure(planDeploymentImpact({ rootDirectory: root }));
        expect(failure).toContain('workspace project "packages/foo" is not declared in topology');
      }),
    );
  }),
);

it.live('rejects workspace globs the planner cannot enumerate', () =>
  Effect.gen(function* testEffectUnsupportedGlob() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffectUnsupportedGlobBody() {
        yield* Effect.tryPromise(() =>
          writeFile(path.join(root, WORKSPACE_MANIFEST_PATH), "packages:\n  - 'packages/**'\n", 'utf-8'),
        );
        const failure = yield* planningFailure(planDeploymentImpact({ rootDirectory: root }));
        expect(failure).toContain('pnpm-workspace.yaml glob "packages/**" is unsupported');
      }),
    );
  }),
);

it.live('rejects an unavailable comparison base', () =>
  Effect.gen(function* testEffect40() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect41() {
        const failure = yield* planningFailure(
          planDeploymentImpact({
            baseRevision: 'missing-base-revision',
            headRevision: 'HEAD',
            rootDirectory: root,
          }),
        );
        expect(failure).toContain('comparison base "missing-base-revision" is not a commit in this checkout');
      }),
    );
  }),
);

it.live('rejects a comparison base that is not an ancestor of the head', () =>
  Effect.gen(function* testEffect42() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffect43() {
        runGit(root, ['init']);
        runGit(root, ['add', '.']);
        runGit(root, ['commit', '-m', 'fixture root']);
        const rootRevision = runGit(root, ['rev-parse', 'HEAD']);
        yield* Effect.tryPromise(() => writeFile(path.join(root, 'main-marker.txt'), 'main\n', 'utf-8'));
        runGit(root, ['add', 'main-marker.txt']);
        runGit(root, ['commit', '-m', 'main change']);
        const rewrittenBase = runGit(root, ['rev-parse', 'HEAD']);
        runGit(root, ['checkout', '-b', 'rewritten', rootRevision]);
        yield* Effect.tryPromise(() => writeFile(path.join(root, 'rewritten-marker.txt'), 'rewritten\n', 'utf-8'));
        runGit(root, ['add', 'rewritten-marker.txt']);
        runGit(root, ['commit', '-m', 'rewritten change']);

        const failure = yield* planningFailure(
          planDeploymentImpact({
            baseRevision: rewrittenBase,
            headRevision: 'HEAD',
            rootDirectory: root,
          }),
        );
        expect(failure).toContain(`comparison base "${rewrittenBase}" is not an ancestor of "HEAD"`);
        expect(failure).toContain('-f full=true');
      }),
    );
  }),
);

const deploymentSource = (
  deployments: readonly {
    /** `null` records a status without a log URL. */
    readonly logPath?: string | null;
    readonly runId: string;
    readonly sha: string;
    readonly states: readonly string[];
  }[],
): StageDeploymentSource<never, never> => ({
  page: (page) => Effect.succeed(page === 1 ? deployments.map((deployment, id) => ({ id, sha: deployment.sha })) : []),
  statuses: (deploymentId) => {
    const deployment = deployments[deploymentId];
    return Effect.succeed(
      deployment === undefined
        ? []
        : deployment.states.map((state) => ({
            logUrl:
              deployment.logPath === null
                ? ''
                : `https://github.com/TechsioCZ/ontos/actions/runs/${deployment.runId}${deployment.logPath ?? '/job/1'}`,
            state,
          })),
    );
  },
});

it.live('diffs from the last successful stage deployment so failed and cancelled ranges are redeployed', () =>
  Effect.gen(function* testEffectDeploymentBase() {
    yield* withFixture((root) =>
      Effect.gen(function* testEffectDeploymentBaseBody() {
        runGit(root, ['init']);
        runGit(root, ['add', '.']);
        runGit(root, ['commit', '-m', 'A deployed']);
        const deployedA = runGit(root, ['rev-parse', 'HEAD']);
        yield* Effect.tryPromise(() => mkdir(path.join(root, 'verticals/contacts/src'), { recursive: true }));
        yield* Effect.tryPromise(() =>
          writeFile(path.join(root, 'verticals/contacts/src/failed.ts'), 'export {};\n', 'utf-8'),
        );
        runGit(root, ['add', '.']);
        runGit(root, ['commit', '-m', 'B failed']);
        const failedB = runGit(root, ['rev-parse', 'HEAD']);
        yield* Effect.tryPromise(() => writeFile(path.join(root, 'cancelled-marker.txt'), 'cancelled\n', 'utf-8'));
        runGit(root, ['add', '.']);
        runGit(root, ['commit', '-m', 'C cancelled']);
        const cancelledC = runGit(root, ['rev-parse', 'HEAD']);
        yield* Effect.tryPromise(() => writeFile(path.join(root, 'head-marker.txt'), 'head\n', 'utf-8'));
        runGit(root, ['add', '.']);
        runGit(root, ['commit', '-m', 'D head']);
        const headD = runGit(root, ['rev-parse', 'HEAD']);

        const base = yield* resolveStageDeploymentBase(
          deploymentSource([
            { runId: '4', sha: headD, states: ['in_progress'] },
            { runId: '3', sha: cancelledC, states: ['inactive', 'in_progress'] },
            { runId: '2', sha: failedB, states: ['failure', 'in_progress'] },
            { runId: '1', sha: deployedA, states: ['success', 'in_progress'] },
          ]),
          { currentRunId: '4', environment: 'stage' },
        );
        expect(base).toBe(deployedA);

        const plan = yield* planDeploymentImpact({ baseRevision: base, headRevision: headD, rootDirectory: root });
        expect(plan.comparison).toEqual({ baseRevision: deployedA, headRevision: headD, mode: 'diff' });
        expect(plan.changedPaths).toContain('verticals/contacts/src/failed.ts');
        expect(plan.units.providers).toContain('contacts');
      }),
    );
  }),
);

it.live('reports no base, for a full plan, when the environment has no successful deployment yet', () =>
  Effect.gen(function* testEffectNoBase() {
    const base = yield* findStageDeploymentBase(
      deploymentSource([{ runId: '7', sha: 'first-seed', states: ['failure', 'in_progress'] }]),
      { currentRunId: '8' },
    );
    expect(Option.isNone(base)).toBe(true);
  }),
);

it.live('skips a successful deployment of the current run and keeps the base GitHub marked inactive', () =>
  Effect.gen(function* testEffectCurrentRun() {
    const base = yield* resolveStageDeploymentBase(
      deploymentSource([
        { logPath: '', runId: '9', sha: 'rerun-of-current', states: ['success', 'in_progress'] },
        { runId: '8', sha: 'previous', states: ['inactive', 'success', 'in_progress'] },
      ]),
      { currentRunId: '9', environment: 'stage' },
    );
    expect(base).toBe('previous');
  }),
);

it.live('never takes a success whose log URL names no workflow run as the base', () =>
  Effect.gen(function* testEffectUnknownRun() {
    const base = yield* resolveStageDeploymentBase(
      deploymentSource([
        { logPath: null, runId: '9', sha: 'unknown-run', states: ['success', 'in_progress'] },
        { runId: '8', sha: 'previous', states: ['success', 'in_progress'] },
      ]),
      { currentRunId: '9', environment: 'stage' },
    );
    expect(base).toBe('previous');
  }),
);

it.live('takes a deployment whose older success came from another run', () =>
  Effect.gen(function* testEffectOlderForeignSuccess() {
    const base = yield* resolveStageDeploymentBase(
      {
        page: (page) => Effect.succeed(page === 1 ? [{ id: 0, sha: 'redeployed' }] : []),
        statuses: () =>
          Effect.succeed([
            { logUrl: 'https://github.com/TechsioCZ/ontos/actions/runs/9/job/1', state: 'success' },
            { logUrl: 'https://github.com/TechsioCZ/ontos/actions/runs/8/job/1', state: 'success' },
          ]),
      },
      { currentRunId: '9', environment: 'stage' },
    );
    expect(base).toBe('redeployed');
  }),
);

it.live('decodes deployment statuses whose log URL is null or omitted', () =>
  Effect.gen(function* testEffectNullableLogUrl() {
    const pages = yield* Schema.decodeUnknownEffect(StatusPagesJsonSchema)(
      '[[{"log_url":null,"state":"success"},{"state":"in_progress"}]]',
    );
    expect(pages.flat().map((status) => status.state)).toEqual(['success', 'in_progress']);
  }),
);

it.live('names the missing seed when no successful stage deployment exists', () =>
  Effect.gen(function* testEffectNoDeployment() {
    const failure = yield* planningFailure(
      resolveStageDeploymentBase(
        deploymentSource([
          { runId: '2', sha: 'current', states: ['in_progress'] },
          { runId: '1', sha: 'failed', states: ['failure', 'in_progress'] },
        ]),
        { currentRunId: '2', environment: 'stage' },
      ),
    );
    expect(failure).toContain('no successful "stage" deployment exists outside run 2');
    expect(failure).toContain('gh workflow run ultramodern-workspace-gates.yml --ref main -f full=true');
  }),
);

it.live('changing a topology identity changes the plan without editing planner source', () =>
  Effect.gen(function* testEffect44() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* testEffect45() {
          const plan = yield* planDeploymentImpact({
            changedPaths: ['verticals/relationships/src/index.ts'],
            rootDirectory: root,
          });
          expect(plan.units.providers).toEqual(['relationships']);
          expect(plan.phases.map((phase) => phase.id)).toEqual(['relationships']);
          expect(plan.phases[0]?.serviceIdEnv).toBe('ZEROPS_RELATIONSHIPS_SERVICE_ID');
        }),
      { verticalId: 'relationships' },
    );
  }),
);

const STOREFRONT_CONTRACTS_SOURCE = 'packages/storefront-url-contracts/src/index.ts';
const STOREFRONT_SOURCES = [
  'apps/storefront-reference/drizzle/0000_snapshot.sql',
  'apps/storefront-reference/src/db/schema.ts',
  'apps/storefront-reference/src/routes/page.tsx',
  'packages/storefront-foundation/package.json',
  'packages/storefront-foundation/src/address/schema.ts',
  STOREFRONT_CONTRACTS_SOURCE,
] as const;

it.live('deploys no OntOS unit or infrastructure for a storefront application and its own packages', () =>
  Effect.gen(function* storefrontOnlyChanges() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* planStorefrontOnly() {
          const plan = yield* planDeploymentImpact({ changedPaths: STOREFRONT_SOURCES, rootDirectory: root });
          expect(plan.any).toBe(false);
          expect(plan.phases).toEqual([]);
          expect(plan.units.migrator).toBe(false);
          expect(plan.units.spicedb).toBe(false);
          const full = yield* planDeploymentImpact({ rootDirectory: root });
          expect(full.phases.map((phase) => phase.id)).toEqual(['migrator', 'spicedb', 'contacts', SHELL_ID]);
        }),
      { storefront: {} },
    );
  }),
);

it.live('still deploys the OntOS consumers of a package a storefront application shares with them', () =>
  Effect.gen(function* sharedWithVertical() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* planSharedPackage() {
          const plan = yield* planDeploymentImpact({
            changedPaths: [STOREFRONT_CONTRACTS_SOURCE],
            rootDirectory: root,
          });
          expect(plan.phases.map((phase) => phase.id)).toEqual(['contacts', SHELL_ID]);
        }),
      { storefront: { verticalDependencies: { [STOREFRONT_CONTRACTS_OWNER.package]: WORKSPACE_DEPENDENCY } } },
    );
  }),
);

it.live('deploys every unit for a package no storefront application or unit consumes', () =>
  Effect.gen(function* unconsumedPackage() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* planUnconsumedPackage() {
          const plan = yield* planDeploymentImpact({
            changedPaths: [STOREFRONT_CONTRACTS_SOURCE],
            rootDirectory: root,
          });
          expect(plan.units.providers).toEqual(['contacts']);
          expect(plan.units.shell).toBe(true);
        }),
      { storefront: { appDependencies: {}, foundationDependencies: {} } },
    );
  }),
);

it.live('deploys every unit for a common package, even one only a storefront application depends on', () =>
  Effect.gen(function* commonPackage() {
    yield* withFixture(
      (root) =>
        Effect.gen(function* planCommonPackage() {
          const plan = yield* planDeploymentImpact({ changedPaths: [SHARED_CONTRACT_PATH], rootDirectory: root });
          expect(plan.units.providers).toEqual(['contacts']);
          expect(plan.units.shell).toBe(true);
        }),
      { storefront: { appDependencies: { [SHARED_CONTRACTS_OWNER.package]: WORKSPACE_DEPENDENCY } } },
    );
  }),
);

const REJECTED_STOREFRONTS: readonly (readonly [string, FixtureStorefront, string])[] = [
  ['reusing a delivery identity', { appId: SHELL_ID }, `reuses delivery identity "${SHELL_ID}"`],
  ['listed twice', { listedTwice: true }, 'reuses delivery identity "storefront-reference"'],
  ['outside apps/', { appPath: 'verticals/storefront-reference' }, 'must be a direct child of apps/'],
  ['of another kind', { kind: 'vertical' }, 'storefront-application'],
  [
    'that ownership disagrees with',
    { ownershipPackage: '@app/other' },
    'topology and ownership disagree for storefront application "storefront-reference"',
  ],
  [
    'with an owner and no topology identity',
    { ownershipWithoutTopology: true },
    'storefront application owner "storefront-reference" has no matching topology identity',
  ],
  ['owned as an OntOS unit', { alsoInOwners: true }, 'must not also be listed in topology/ownership.json owners'],
  [
    'depending on a vertical',
    { appDependencies: { [CONTACTS_PACKAGE]: WORKSPACE_DEPENDENCY } },
    'storefront application "@app/storefront-reference" must not depend on delivery unit "@app/contacts"',
  ],
  [
    'depending on the Shell through its foundation',
    { foundationDependencies: { [SHELL_PACKAGE]: WORKSPACE_DEPENDENCY } },
    'storefront application "@app/storefront-reference" must not depend on delivery unit "@app/shell-super-app"',
  ],
  [
    'that an OntOS unit depends on',
    { verticalDependencies: { [STOREFRONT_OWNER.package]: WORKSPACE_DEPENDENCY } },
    'workspace package "@app/contacts" must not depend on storefront application "@app/storefront-reference"',
  ],
];

for (const [name, storefront, message] of REJECTED_STOREFRONTS) {
  it.live(`rejects a storefront application ${name}`, () =>
    Effect.gen(function* rejectedStorefront() {
      yield* withFixture(
        (root) =>
          Effect.gen(function* planRejectedStorefront() {
            const failure = yield* planningFailure(
              planDeploymentImpact({ changedPaths: [DOCUMENTATION_PATH], rootDirectory: root }),
            );
            expect(failure).toContain(message);
          }),
        { storefront },
      );
    }),
  );
}

const planRepositoryChange = (changedPath: string) =>
  planDeploymentImpact({ changedPaths: [changedPath], rootDirectory: path.resolve(import.meta.dirname, '../..') });

it.live('plans no OntOS delivery for the repository storefront application', () =>
  Effect.gen(function* storefrontApplication() {
    const plan = yield* planRepositoryChange('apps/storefront-reference/src/routes/page.tsx');
    expect(plan.phases).toEqual([]);
    expect(plan.units.cloudflare).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

// Commerce Search builds with the address contracts and the Shell's own tests with the foundation
it.live('plans the delivery of the OntOS units that depend on a repository storefront library', () =>
  Effect.gen(function* storefrontLibraries() {
    const contracts = yield* planRepositoryChange(STOREFRONT_CONTRACTS_SOURCE);
    expect(contracts.phases.map(({ id }) => id)).toEqual(expect.arrayContaining(['commerce-search', SHELL_ID]));
    const foundation = yield* planRepositoryChange('packages/storefront-foundation/src/host/index.ts');
    expect(foundation.phases.map(({ id }) => id)).toContain(SHELL_ID);
  }).pipe(Effect.provide(NodeServices.layer)),
);
