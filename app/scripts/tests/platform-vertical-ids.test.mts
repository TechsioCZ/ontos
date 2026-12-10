import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import nodePath from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  checkPlatformVerticalIds,
  filesOnDisk,
  trackedFiles,
  discoverPlatformVerticals,
  platformVerticalIdViolations,
} from '../check-lean-core-dependencies.mts';

const verticals = [
  { appId: 'party-registry', moduleId: 'party.registry' },
  { appId: 'inventory', moduleId: 'inventory.stock' },
  { appId: 'catalog', moduleId: 'catalog.products' },
  { appId: 'crm', moduleId: 'demo.crm' },
  { appId: 'privacy', moduleId: 'privacy.core' },
  { appId: 'symmy-integration', moduleId: 'symmy.integration' },
  { appId: 'payment', moduleId: 'payment.core' },
];
const named = (file: string, source: string) =>
  platformVerticalIdViolations(file, source, verticals).map(({ line, reason }) => `${line} ${reason}`);
const coreFile = 'packages/core-runtime/src/access/example.ts';
const searchVerticals = [...verticals, { appId: 'commerce-search', moduleId: 'commerce.search' }];
const searchNames = (file: string, source: string) => platformVerticalIdViolations(file, source, searchVerticals);

it('distinguishes Core Search consumer tags from a deployment audience or private import', () => {
  const file = 'packages/core-runtime/src/search/example.ts';
  const schema = "import { Schema } from 'effect';\n";
  for (const source of [
    "interface Query { readonly consumer: 'ontos-search' | 'commerce-search' }",
    `${schema}export const PlanningConsumerSchema = Schema.Literals(['ontos-search', 'commerce-search']);`,
    `${schema}export const Query = Schema.Struct({ consumer: Schema.Literals(['ontos-search', 'commerce-search']) });`,
    "const kind = context.consumer === 'commerce-search';",
  ]) {
    expect(searchNames(file, source), source).toEqual([]);
  }
  for (const source of [
    "const audience = 'commerce-search';",
    "const owner = context.audience === 'commerce-search';",
    `${schema}export const Query = Schema.Struct({ audience: Schema.Literals(['commerce-search']) });`,
    "import '@app/commerce-search';",
    "import '../../../../verticals/commerce-search/api/index.ts';",
  ]) {
    expect(searchNames(file, source), source).not.toEqual([]);
  }
  expect(searchNames(coreFile, "interface Query { consumer: 'commerce-search' }")).not.toEqual([]);
});

it('tells a typed Core database host budget label from a deployment dependency', () => {
  const file = 'packages/core-runtime/src/db/pool-configuration.ts';
  const budget =
    "const hosts = (n: number): readonly DatabaseHostPools[] => [{ containers: n, name: 'commerce-search', pools: [DATABASE_POOLS.searchRequest] }];";
  expect(searchNames(file, budget)).toEqual([]);
  for (const source of [
    budget.replace('name:', 'audience:'),
    budget.replace(': readonly DatabaseHostPools[]', ''),
    `${budget}\nimport '@app/commerce-search';`,
    `${budget}\nconst audience = 'commerce-search';`,
  ]) {
    expect(searchNames(file, source), source).not.toEqual([]);
  }
});
const enrollmentRoot = 'apps/shell-super-app/api/database-identity-enrollment.ts';

it('allows the published identity-contract package at the Shell enrollment root', () => {
  expect(
    named(
      enrollmentRoot,
      "import { PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR } from '@app/party-registry-identity-contracts';",
    ),
  ).toEqual([]);
});

it('rejects vertical package imports, quoted app ids and module ids on their own lines', () => {
  expect(
    named(
      enrollmentRoot,
      [
        "import { PARTY_REGISTRY_DATABASE_IDENTITY_DESCRIPTOR } from '@app/party-registry/database-identities';",
        "const audience = 'party-registry';",
        "const moduleId = 'party.registry';",
      ].join('\n'),
    ),
  ).toEqual([
    '1 platform source names MicroVertical party-registry',
    '2 platform source names MicroVertical party-registry',
    '3 platform source names MicroVertical party.registry',
  ]);
});

it('tells Core-local catalog directories from the catalog vertical', () => {
  expect(named(coreFile, "import { CatalogSnapshot } from './catalog/index.ts';")).toEqual([]);
  expect(named(coreFile, "import { CatalogSnapshot } from '../catalog/queries.ts';")).toEqual([]);
  expect(named(coreFile, "import { catalog } from '@app/catalog';")).toEqual([
    '1 platform source names MicroVertical catalog',
  ]);
  expect(named(coreFile, "import { catalog } from '../../../../verticals/catalog/src/index.ts';")).toEqual([
    '1 platform source names MicroVertical catalog',
  ]);
});

it('rejects a domain workload literal inside a generic Core schema', () => {
  expect(
    named('packages/core-runtime/src/install/example.ts', "const workloads = new Set(['demo.crm.party-intake']);"),
  ).toEqual(['1 platform source names MicroVertical demo.crm']);
});

it("exempts main's integration layer, only the audiences mixed files name, and non-platform sources", () => {
  expect(named('apps/shell-super-app/api/symmy/ingress.ts', "const owner = 'symmy-integration';")).toEqual([]);
  expect(named('apps/shell-super-app/api/auth/gateway-issuer.ts', "const audience = 'privacy';")).toEqual([]);
  expect(named('apps/shell-super-app/api/auth/gateway-issuer.ts', "const audience = 'crm';")).toEqual([
    '1 platform source names MicroVertical crm',
  ]);
  for (const file of [
    'apps/shell-super-app/src/demo-guide/guides/crm.ts',
    'apps/shell-super-app/src/demo-seed/crm.ts',
    'packages/core-runtime/src/testing/crm-fixture.ts',
    'apps/shell-super-app/tests/unit/crm.test.ts',
    'verticals/crm/src/page.tsx',
  ]) {
    expect(named(file, "const owner = 'crm';")).toEqual([]);
  }
});

it('admits Payment only in the Payment gateway relay files that carry its contract and transport', () => {
  const relay = 'apps/shell-super-app/api/payment-gateway';
  expect(named(`${relay}/transport.ts`, "import { relay } from '@app/payment/payment-gateway-relay';")).toEqual([]);
  expect(named(`${relay}/owner-release-transport.ts`, "const paymentOwner = 'payment';")).toEqual([]);
  expect(named(`${relay}/transport.ts`, "const audience = 'crm';")).toEqual([
    '1 platform source names MicroVertical crm',
  ]);
  expect(named(`${relay}/transport.ts`, "const moduleId = 'payment.core';")).toEqual([
    '1 platform source names MicroVertical payment.core',
  ]);
  for (const file of ['defect-boundary.ts', 'relay-credentials.ts', 'new-relay-helper.ts']) {
    expect(named(`${relay}/${file}`, "const owner = 'payment';")).toEqual([
      '1 platform source names MicroVertical payment',
    ]);
  }
});

it.effect('admits the real finite Privacy dispatch registry but not another consumer or another file', () =>
  Effect.gen(function* finiteDispatchRegistry() {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL('../..', import.meta.url));
    const file = 'packages/shared-contracts/src/privacy-dispatch-consumers.ts';
    const source = yield* fileSystem.readFileString(path.join(root, file));
    const deployed = yield* discoverPlatformVerticals(fileSystem, root, path);
    expect(platformVerticalIdViolations(file, source, deployed)).toEqual([]);
    expect(named(file, "const other = 'demo.crm';")).toEqual(['1 platform source names MicroVertical demo.crm']);
    expect(named(coreFile, "const consumer = 'privacy.core';")).toEqual([
      '1 platform source names MicroVertical privacy.core',
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it('rejects vertical package and path imports in the Privacy dispatch registry itself', () => {
  const file = 'packages/shared-contracts/src/privacy-dispatch-consumers.ts';
  expect(
    named(
      file,
      [
        "import '@app/symmy-integration/api';",
        "import '../../../verticals/symmy-integration/api/index.ts';",
        "import '@app/privacy/privacy.core';",
        "const consumer = 'symmy-integration'; import '@app/symmy-integration/api';",
      ].join('\n'),
    ),
  ).toEqual([
    '1 platform source names MicroVertical symmy-integration',
    '2 platform source names MicroVertical symmy-integration',
    '3 platform source names MicroVertical privacy',
    '3 platform source names MicroVertical privacy.core',
    '4 platform source names MicroVertical symmy-integration',
  ]);
  expect(named(file, "const unreviewed = 'privacy.core.new-consumer';")).toEqual([
    '1 platform source names MicroVertical privacy.core',
  ]);
});

it.live('rejects another Payment gateway file that names a vertical in a workspace tree', () =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(nodePath.join(os.tmpdir(), 'platform-vertical-ids-'))),
    (root) =>
      Effect.gen(function* rejectsUnlistedRelayFile() {
        yield* Effect.promise(async () => {
          await mkdir(nodePath.join(root, 'verticals/payment'), { recursive: true });
          await mkdir(nodePath.join(root, 'apps/shell-super-app/api/payment-gateway'), { recursive: true });
          await writeFile(
            nodePath.join(root, 'verticals/payment/package.json'),
            '{"modernjs":{"appId":"payment","ontosModule":{"moduleId":"payment.core"}}}',
          );
          await writeFile(
            nodePath.join(root, 'apps/shell-super-app/api/payment-gateway/transport.ts'),
            "export const owner = 'payment';\n",
          );
          await writeFile(
            nodePath.join(root, 'apps/shell-super-app/api/payment-gateway/defect-boundary.ts'),
            "export const owner = 'payment';\n",
          );
        });
        expect(yield* checkPlatformVerticalIds(root, filesOnDisk)).toEqual([
          {
            file: 'apps/shell-super-app/api/payment-gateway/defect-boundary.ts',
            line: 1,
            reason: 'platform source names MicroVertical payment',
          },
        ]);
      }),
    (root) => Effect.promise(() => rm(root, { force: true, recursive: true })),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('discovers the verticals of this workspace', () =>
  Effect.gen(function* discoversWorkspaceVerticals() {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL('../..', import.meta.url));
    const discovered = yield* discoverPlatformVerticals(fileSystem, root, path);
    expect(discovered.length).toBeGreaterThan(5);
    expect(discovered).toContainEqual({ appId: 'payment', moduleId: 'payment.core' });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('finds no vertical id in the Core and Shell platform of this workspace', () =>
  Effect.gen(function* platformHasNoVerticalIds() {
    const path = yield* Path.Path;
    const root = yield* path.fromFileUrl(new URL('../..', import.meta.url));
    expect(yield* checkPlatformVerticalIds(root, trackedFiles)).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
