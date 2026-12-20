import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  buildInstalledModuleCatalog,
  OntosModuleCatalogValidationError,
  resolveInstalledModuleCatalog,
} from '../../src/modules/catalog.ts';
import type { OntosOutboxSubscriptionContract } from '../../src/modules/manifest.ts';
import { validateOutboxWorkerSubscriptions } from '../../src/outbox/definition.ts';
import { makeModuleContractFixture } from '../../src/testing/module-contract.ts';

const contract = (
  appId: string,
  moduleId: string,
  outboxSubscriptions: readonly OntosOutboxSubscriptionContract[] = [],
) =>
  makeModuleContractFixture({
    appId,
    buildMarker: `build-${appId}`,
    moduleId,
    outboxSubscriptions,
  });

const withCookies = (appId: string, moduleId: string, cookieName: string) => {
  const base = contract(appId, moduleId);
  return {
    ...base,
    manifest: {
      ...base.manifest,
      publicSurface: {
        ...base.manifest.publicSurface,
        apiCookieTransport: [
          {
            cookieNames: [cookieName],
            realmPrefix: 'example-portal',
            routes: [{ method: 'GET', path: '/api/customer-account' }],
          },
        ],
      },
    },
  };
};

it('builds immutable deterministic dual indexes for distinct deployment and module IDs', () => {
  const catalog = buildInstalledModuleCatalog([
    {
      contract: contract('property-registry', 'property.registry'),
      expectedAppId: 'property-registry',
    },
    {
      contract: contract('documents-center', 'documents.center'),
      expectedAppId: 'documents-center',
    },
  ]);

  expect(catalog.deploymentAppIds).toEqual(['documents-center', 'property-registry']);
  expect(catalog.moduleIds).toEqual(['documents.center', 'property.registry']);
  expect(catalog.getByDeploymentAppId('property-registry')?.manifest.module.id).toBe('property.registry');
  expect(catalog.getByModuleId('property.registry')?.deployment.appId).toBe('property-registry');
  expect(Object.isFrozen(catalog)).toBe(true);
  expect(Object.isFrozen(catalog.contracts)).toBe(true);
  expect(Object.isFrozen(catalog.outboxSubscriptions)).toBe(true);
});

it('accepts a valid owner-local subscription whose producer is not installed', () => {
  const subscription = {
    consumerModuleKey: 'property.registry',
    entrypoint: {
      access: 'background',
      authorization: { kind: 'owner_local_background' },
      entrypointKey: 'property.registry.document-projector',
      moduleKey: 'property.registry',
      role: 'worker',
      scope: 'tenant',
    },
    producerModuleKey: 'documents.center',
    topic: 'documents.center.created',
    workerKey: 'property.registry.document-projector',
  } as const;
  const catalog = buildInstalledModuleCatalog([
    {
      contract: contract('property-registry', 'property.registry', [subscription]),
      expectedAppId: 'property-registry',
    },
  ]);
  expect(catalog.outboxSubscriptions).toEqual([subscription]);
  expect(() => validateOutboxWorkerSubscriptions(catalog.outboxSubscriptions)).not.toThrow();
  expect(Object.isFrozen(catalog.outboxSubscriptions[0]?.entrypoint)).toBe(true);
  expect(Object.isFrozen(subscription.entrypoint)).toBe(false);
});

it('rejects contradictory or incomplete Outbox subscription snapshots', () => {
  const invalidSubscription = {
    consumerModuleKey: 'other.module',
    entrypoint: {
      access: 'background',
      authorization: { kind: 'owner_local_background' },
      entrypointKey: 'property.registry.projector',
      moduleKey: 'other.module',
      role: 'worker',
      scope: 'tenant',
    },
    producerModuleKey: 'missing.producer',
    topic: 'missing.producer.created',
    workerKey: 'property.registry.projector',
  } as const;
  expect(() =>
    buildInstalledModuleCatalog([
      {
        contract: contract('property-registry', 'property.registry', [invalidSubscription]),
        expectedAppId: 'property-registry',
      },
    ]),
  ).toThrow();
  expect(() =>
    buildInstalledModuleCatalog([
      {
        contract: contract('property-registry', 'property.registry', [
          {
            ...invalidSubscription,
            consumerModuleKey: 'property.registry',
          },
        ]),
        expectedAppId: 'property-registry',
      },
    ]),
  ).toThrow();

  const duplicateWorkerKey = 'shared.projector';
  expect(() =>
    buildInstalledModuleCatalog([
      {
        contract: contract('property-registry', 'property.registry', [
          {
            consumerModuleKey: 'property.registry',
            entrypoint: {
              access: 'background',
              authorization: { kind: 'owner_local_background' },
              entrypointKey: duplicateWorkerKey,
              moduleKey: 'property.registry',
              role: 'worker',
              scope: 'tenant',
            },
            producerModuleKey: 'external.events',
            topic: 'external.events.created',
            workerKey: duplicateWorkerKey,
          },
        ]),
        expectedAppId: 'property-registry',
      },
      {
        contract: contract('documents-center', 'documents.center', [
          {
            consumerModuleKey: 'documents.center',
            entrypoint: {
              access: 'background',
              authorization: { kind: 'owner_local_background' },
              entrypointKey: duplicateWorkerKey,
              moduleKey: 'documents.center',
              role: 'worker',
              scope: 'tenant',
            },
            producerModuleKey: 'external.events',
            topic: 'external.events.created',
            workerKey: duplicateWorkerKey,
          },
        ]),
        expectedAppId: 'documents-center',
      },
    ]),
  ).toThrow();
});

it('rejects deployment mismatch, duplicate deployment IDs, and duplicate module claims', () => {
  expect(() =>
    buildInstalledModuleCatalog([
      {
        contract: contract('property-registry', 'property.registry'),
        expectedAppId: 'different-app',
      },
    ]),
  ).toThrow();
  expect(() =>
    buildInstalledModuleCatalog([
      {
        contract: contract('property-registry', 'property.registry'),
        expectedAppId: 'property-registry',
      },
      {
        contract: contract('property-registry', 'property.other'),
        expectedAppId: 'property-registry',
      },
    ]),
  ).toThrow();
  expect(() =>
    buildInstalledModuleCatalog([
      {
        contract: contract('property-registry', 'property.registry'),
        expectedAppId: 'property-registry',
      },
      {
        contract: contract('property-other', 'property.registry'),
        expectedAppId: 'property-other',
      },
    ]),
  ).toThrow();
});

it('rejects unsupported contract versions without weakening catalog safety', () => {
  expect(() =>
    buildInstalledModuleCatalog([
      {
        contract: {
          ...contract('property-registry', 'property.registry'),
          schemaVersion: '0',
        },
        expectedAppId: 'property-registry',
      },
    ]),
  ).toThrow();
});

it('resolves healthy, incompatible, and unreachable deployments independently', () => {
  const catalog = resolveInstalledModuleCatalog([
    {
      contract: contract('documents-center', 'documents.center'),
      expectedAppId: 'documents-center',
      outcome: 'fetched',
    },
    {
      contract: { schemaVersion: '0' },
      expectedAppId: 'property-registry',
      outcome: 'fetched',
    },
    {
      expectedAppId: 'reporting-center',
      outcome: 'failed',
      reason: 'timeout',
    },
    { expectedAppId: 'disabled-center', outcome: 'disabled' },
    { expectedAppId: 'revoked-center', outcome: 'revoked' },
  ]);

  expect(catalog.moduleIds).toEqual(['documents.center']);
  expect(catalog.deploymentStatuses).toEqual([
    { appId: 'disabled-center', status: 'disabled' },
    {
      appId: 'documents-center',
      moduleId: 'documents.center',
      status: 'available',
    },
    {
      appId: 'property-registry',
      reason: 'incompatible',
      status: 'unavailable',
    },
    { appId: 'reporting-center', reason: 'timeout', status: 'unavailable' },
    { appId: 'revoked-center', status: 'revoked' },
  ]);
});

for (const scenario of [
  {
    identities: [
      ['documents-center', 'shared.module'],
      ['property-registry', 'shared.module'],
      ['reporting-center', 'reporting.center'],
    ],
    moduleIds: ['reporting.center'],
    name: 'excludes every contradictory claimant while preserving unrelated deployments',
    statuses: [
      {
        appId: 'documents-center',
        reason: 'incompatible',
        status: 'unavailable',
      },
      {
        appId: 'property-registry',
        reason: 'incompatible',
        status: 'unavailable',
      },
      {
        appId: 'reporting-center',
        moduleId: 'reporting.center',
        status: 'available',
      },
    ],
  },
  {
    identities: [
      ['property-registry', 'property.registry'],
      ['property-registry', 'property.duplicate'],
      ['documents-center', 'documents.center'],
    ],
    moduleIds: ['documents.center'],
    name: 'rejects duplicate deployment identities from tolerant candidate promotion',
    statuses: [
      {
        appId: 'documents-center',
        moduleId: 'documents.center',
        status: 'available',
      },
      {
        appId: 'property-registry',
        reason: 'incompatible',
        status: 'unavailable',
      },
    ],
  },
] as const) {
  it(scenario.name, () => {
    const catalog = resolveInstalledModuleCatalog(
      scenario.identities.map(([appId, moduleId]) => ({
        contract: contract(appId, moduleId),
        expectedAppId: appId,
        outcome: 'fetched',
      })),
    );
    expect(catalog.moduleIds).toEqual(scenario.moduleIds);
    expect(catalog.deploymentStatuses).toEqual(scenario.statuses);
  });
}

it('keeps authoritative revocation ahead of a stale fetched candidate', () => {
  const catalog = resolveInstalledModuleCatalog([
    {
      contract: contract('property-registry', 'property.registry'),
      expectedAppId: 'property-registry',
      outcome: 'fetched',
    },
    { expectedAppId: 'property-registry', outcome: 'disabled' },
    { expectedAppId: 'property-registry', outcome: 'revoked' },
    {
      contract: contract('documents-center', 'documents.center'),
      expectedAppId: 'documents-center',
      outcome: 'fetched',
    },
  ]);

  expect(catalog.moduleIds).toEqual(['documents.center']);
  expect(catalog.deploymentStatuses).toEqual([
    {
      appId: 'documents-center',
      moduleId: 'documents.center',
      status: 'available',
    },
    { appId: 'property-registry', status: 'revoked' },
  ]);
});

it('rejects cookie realms shared between modules, including secure versus plain cookie variants', () => {
  const inputs = [
    {
      contract: withCookies('property-registry', 'property.registry', 'example-portal.session_token'),
      expectedAppId: 'property-registry',
    },
    {
      contract: withCookies('documents-center', 'documents.center', '__Secure-example-portal.session_token'),
      expectedAppId: 'documents-center',
    },
  ];
  expect(() => buildInstalledModuleCatalog(inputs)).toThrow();
  const resolved = resolveInstalledModuleCatalog(inputs.map((input) => ({ ...input, outcome: 'fetched' as const })));
  expect(resolved.contracts).toEqual([]);
  expect(resolved.deploymentStatuses.map(({ status }) => status)).toEqual(['unavailable', 'unavailable']);
});

/** A contract whose manifest publishes these system workloads. */
const declaring = (appId: string, moduleId: string, systemWorkloads: readonly string[]) => {
  const fixture = contract(appId, moduleId);
  return { ...fixture, manifest: { ...fixture.manifest, systemWorkloads } };
};

it('gives each system workload key one owning module: its own id and a dot start the key, and no other module declares it', () => {
  const catalog = buildInstalledModuleCatalog([
    {
      contract: declaring('property-registry', 'property.registry', ['property.registry.archive-job']),
      expectedAppId: 'property-registry',
    },
  ]);
  expect(catalog.getByModuleId('property.registry')?.manifest.systemWorkloads).toEqual([
    'property.registry.archive-job',
  ]);
  // A published contract naming a key of another module's namespace, or only sharing the root segment, is refused.
  for (const foreign of ['documents.center.archive-job', 'property.registry-job', 'property.other.archive-job']) {
    expect(() =>
      buildInstalledModuleCatalog([
        {
          contract: declaring('property-registry', 'property.registry', [foreign]),
          expectedAppId: 'property-registry',
        },
      ]),
    ).toThrow();
  }
  // Two modules whose ids nest can both pass the prefix rule for one key; the catalog still refuses the second claim.
  const shared = 'property.registry.archive.run';
  const claimants = [
    { contract: declaring('property-registry', 'property.registry', [shared]), expectedAppId: 'property-registry' },
    {
      contract: declaring('property-archive', 'property.registry.archive', [shared]),
      expectedAppId: 'property-archive',
    },
  ];
  const secondClaim = () => {
    try {
      return buildInstalledModuleCatalog(claimants);
    } catch (error) {
      return error;
    }
  };
  expect(Schema.is(OntosModuleCatalogValidationError)(secondClaim())).toBe(true);
  const resolved = resolveInstalledModuleCatalog(
    [
      ...claimants,
      { contract: contract('documents-center', 'documents.center'), expectedAppId: 'documents-center' },
    ].map((input) => ({ ...input, outcome: 'fetched' as const })),
  );
  expect(resolved.moduleIds).toEqual(['documents.center']);
});

/** A contract whose manifest declares one registered call, from its own job under this workload. */
const calling = (appId: string, moduleId: string, jobKey: string, workloadKey: string) => {
  const fixture = contract(appId, moduleId);
  const registeredWorkloadCalls = [
    {
      audience: 'documents-center',
      declarationKey: 'documents.center.record.write',
      entrypointKey: 'documents.center.write-record',
      jobKey,
      legalEntityScope: 'optional' as const,
      schemaVersion: '1',
      workerKey: jobKey,
      workloadKey,
    },
  ];
  return { ...fixture, manifest: { ...fixture.manifest, registeredWorkloadCalls } };
};

const callingInput = (jobKey: string, workloadKey: string) => ({
  contract: calling('property-registry', 'property.registry', jobKey, workloadKey),
  expectedAppId: 'property-registry',
});

it("builds the catalog when a job calls under another module's declared system workload key, as Symmy under Inventory's", () => {
  // Demo keeps no borrow rule: Symmy's job makes its inventory calls under `commerce.inventory.source-provision`, the
  // system workload Inventory declares, and the stage composition installs both.
  const owner = {
    contract: declaring('documents-center', 'documents.center', ['documents.center.source-provision']),
    expectedAppId: 'documents-center',
  };
  const caller = callingInput('property.registry.execute-job', 'documents.center.source-provision');
  expect(buildInstalledModuleCatalog([owner, caller]).moduleIds).toEqual(['documents.center', 'property.registry']);
  const resolved = resolveInstalledModuleCatalog(
    [owner, caller].map((input) => ({ ...input, outcome: 'fetched' as const })),
  );
  expect(resolved.moduleIds).toEqual(['documents.center', 'property.registry']);
});

it('keeps core system modules out of the installed catalog: neither their id nor a key they declare may be claimed', () => {
  // `core.media` is a core system module, declared by Core itself and always active; no deployment may claim its id.
  expect(() =>
    buildInstalledModuleCatalog([{ contract: contract('claims-media', 'core.media'), expectedAppId: 'claims-media' }]),
  ).toThrow();
  expect(() =>
    buildInstalledModuleCatalog([
      {
        contract: declaring('claims-media', 'core.media', ['core.media.integrity']),
        expectedAppId: 'claims-media',
      },
    ]),
  ).toThrow();
  const resolved = resolveInstalledModuleCatalog(
    [
      { contract: contract('claims-media', 'core.media'), expectedAppId: 'claims-media' },
      { contract: contract('documents-center', 'documents.center'), expectedAppId: 'documents-center' },
    ].map((input) => ({ ...input, outcome: 'fetched' as const })),
  );
  expect(resolved.moduleIds).toEqual(['documents.center']);
  expect(resolved.deploymentStatuses).toEqual([
    { appId: 'claims-media', reason: 'incompatible', status: 'unavailable' },
    { appId: 'documents-center', moduleId: 'documents.center', status: 'available' },
  ]);
});
