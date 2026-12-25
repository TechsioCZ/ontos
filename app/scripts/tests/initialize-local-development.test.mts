import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';

import { bootstrapScopesOf } from '../../packages/core-runtime/src/access/bootstrap/persistence.ts';
import { LegalEntityIdSchema, TenantIdSchema } from '../../packages/core-runtime/src/access/ids.ts';
import { installedModuleKeysOf } from '../../packages/core-runtime/src/install/installation-runtime.ts';
import { decodeAccessDeclarationOrThrow } from '../../packages/core-runtime/src/authorization/access-declaration.ts';
import type { AccessCatalogModule } from '../../packages/core-runtime/src/authorization/access-declaration.ts';
import { defineTenantModuleEntrypoint } from '../../packages/core-runtime/src/modules/module-entrypoint.ts';
import { makeModuleContractFixture } from '../../packages/core-runtime/src/testing/module-contract.ts';
import { makeTestDatabase } from '../../packages/core-runtime/tests/support/database.ts';
import { SPICEDB_TEST_CERTIFICATE } from '../../packages/core-runtime/tests/support/spicedb-test-certificate.ts';
import type { deriveOntosModuleDeploymentContract } from '../generate-ontos-module-contract.mts';
import {
  LOCAL_DEVELOPMENT_VERTICALS,
  LOCAL_DEVELOPMENT_CONTEXT,
  LOCAL_DEVELOPMENT_SECOND_LEGAL_ENTITY,
  LocalDevelopmentInitializationError,
  classifyExactLocalRecord,
  classifyLocalModuleState,
  deriveActivatedModuleIds,
  localStaffGrant,
  moduleStateIdFor,
  parseLocalDevelopmentConfiguration,
  reconcileCoreContext,
} from '../initialize-local-development.mts';

const localEnvironment = {
  BETTER_AUTH_SECRET: 'a-local-secret-with-at-least-32-characters',
  BETTER_AUTH_URL: 'http://localhost:3020',
  DATABASE_ADMIN_URL: 'postgres://ontos_admin:admin@localhost:5432/ontos',
  DATABASE_URL: 'postgres://ontos_runtime:runtime@localhost:5432/ontos',
  SPICEDB_CA_CERT: SPICEDB_TEST_CERTIFICATE,
  SPICEDB_ENDPOINT: 'localhost:50051',
  SPICEDB_PRESHARED_KEY: 'local-spicedb-key',
  ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'development',
} as const;

const LOCAL_ACCOUNTS = [
  {
    authBindingId: LOCAL_DEVELOPMENT_CONTEXT.authBindingId,
    authUserId: 'local-auth-user',
    principalDisplayName: LOCAL_DEVELOPMENT_CONTEXT.principalDisplayName,
    principalId: LOCAL_DEVELOPMENT_CONTEXT.principalId,
  },
];
const INVENTORY_MODULE_ID = 'inventory.core';
const LOCAL_MODULES_DIRECTORY_PREFIX = 'ontos-local-modules-';
const CUSTOMER_CONTEXT_VERTICAL_ID = 'commerce-customer-context';
const MARKET_CATALOG_VERTICAL_ID = 'commerce-market-catalog';
const PARTY_REGISTRY_VERTICAL_ID = 'party-registry';
const PARTY_REGISTRY_MODULE_ID = 'party.registry';
const PARTY_REGISTRY_MODULE_STATE_LABEL = 'Party Registry module state';
const CATALOG_MODULE_ID = 'commerce.catalog';
const TOPOLOGY_DIRECTORY = 'topology';
const TOPOLOGY_PATH = 'topology/reference-topology.json';
const topology = JSON.stringify({
  verticals: [...LOCAL_DEVELOPMENT_VERTICALS, 'inventory'].map((id) => ({ id })),
});

const moduleContract = (moduleId: string): Effect.Success<ReturnType<typeof deriveOntosModuleDeploymentContract>> =>
  makeModuleContractFixture({
    appId: 'test-module',
    buildMarker: 'test-build',
    moduleId,
  });

it.effect('accepts only a development configuration with local service endpoints', () =>
  Effect.gen(function* testEffect1() {
    const configuration = yield* parseLocalDevelopmentConfiguration(localEnvironment);
    expect(configuration.email).toBe(LOCAL_DEVELOPMENT_CONTEXT.email);
    expect(configuration.databaseAdminUrl).toBe(localEnvironment.DATABASE_ADMIN_URL);

    yield* Effect.all(
      [
        { ...localEnvironment, ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage' },
        {
          ...localEnvironment,
          DATABASE_ADMIN_URL: 'postgres://ontos_admin:admin@database.example.com:5432/ontos',
        },
        {
          ...localEnvironment,
          SPICEDB_ENDPOINT: 'spicedb.example.com:50051',
        },
        { ...localEnvironment, SPICEDB_CA_CERT: '' },
      ].map((environment) =>
        Effect.gen(function* testEffect2() {
          expect(
            Schema.is(LocalDevelopmentInitializationError)(
              yield* Effect.flip(parseLocalDevelopmentConfiguration(environment)),
            ),
          ).toBe(true);
        }),
      ),
    );
  }),
);

it.effect('exact reconciliation is idempotent and contradictory records fail in the typed channel', () =>
  Effect.gen(function* testEffect3() {
    const expected = {
      name: 'OntOS Local Development',
      status: 'active',
    } as const;
    expect(yield* classifyExactLocalRecord('tenant', undefined, expected)).toBe('create');
    expect(yield* classifyExactLocalRecord('tenant', expected, expected)).toBe('existing');
    const conflict = yield* classifyExactLocalRecord('tenant', { ...expected, status: 'suspended' }, expected).pipe(
      Effect.flip,
    );
    expect(conflict.code).toBe('local_conflict');
    expect(conflict.reason).toMatch(/status/u);
  }),
);

it.effect('module-state reconciliation preserves migrated IDs and rejects identity collisions', () =>
  Effect.gen(function* testEffect4() {
    const expected = {
      moduleKey: PARTY_REGISTRY_MODULE_ID,
      state: 'active',
      tenantId: LOCAL_DEVELOPMENT_CONTEXT.tenantId,
      tenantModuleStateId: moduleStateIdFor(PARTY_REGISTRY_MODULE_ID),
    } as const;
    expect(yield* classifyLocalModuleState(PARTY_REGISTRY_MODULE_STATE_LABEL, undefined, expected)).toBe('create');
    expect(
      yield* classifyLocalModuleState(
        PARTY_REGISTRY_MODULE_STATE_LABEL,
        {
          ...expected,
          tenantModuleStateId: '7f000000-0000-4000-8000-000000000001',
        },
        expected,
      ),
    ).toBe('existing');
    expect(
      Schema.is(LocalDevelopmentInitializationError)(
        yield* Effect.flip(
          classifyLocalModuleState(
            PARTY_REGISTRY_MODULE_STATE_LABEL,
            {
              ...expected,
              moduleKey: INVENTORY_MODULE_ID,
              tenantModuleStateId: expected.tenantModuleStateId,
            },
            expected,
          ),
        ),
      ),
    ).toBe(true);
  }),
);

const deriveVerticalCoreContract = ({ vertical }: { readonly vertical: string }) =>
  Effect.succeed(moduleContract(`${vertical}.core`));

it.effect('derives the fixed local commerce launch modules through generated owner contracts', () =>
  Effect.gen(function* testEffect5() {
    const root = yield* Effect.tryPromise(() => mkdtemp(path.join(os.tmpdir(), LOCAL_MODULES_DIRECTORY_PREFIX)));
    yield* Effect.tryPromise(() => mkdir(path.join(root, TOPOLOGY_DIRECTORY), { recursive: true }));
    yield* Effect.tryPromise(() => writeFile(path.join(root, TOPOLOGY_PATH), topology, 'utf-8'));
    expect(
      yield* deriveActivatedModuleIds(root, deriveVerticalCoreContract).pipe(Effect.provide(NodeServices.layer)),
    ).toEqual([
      'assortment.core',
      'catalog.core',
      'channel-publication.core',
      'commerce-cart.core',
      'commerce-customer-context.core',
      'commerce-market-catalog.core',
      'commerce-search.core',
      'commerce-storefront-api.core',
      'content.core',
      'delivery.core',
      'party-registry.core',
      'payment-term-catalog.core',
      'price-group-catalog.core',
      'pricing.core',
      'projects.core',
      'storefront-registry.core',
      'tax.core',
    ]);
    // The commerce launch owners and every OntOS Search staff contributor are active for the Local Tenant.
    expect(LOCAL_DEVELOPMENT_VERTICALS).toEqual(
      expect.arrayContaining([
        PARTY_REGISTRY_VERTICAL_ID,
        MARKET_CATALOG_VERTICAL_ID,
        CUSTOMER_CONTEXT_VERTICAL_ID,
        'content',
      ]),
    );
  }),
);

const deriveDuplicateContract = () => Effect.succeed(moduleContract('duplicate.core'));

it.effect('rejects duplicate module IDs derived from different verticals', () =>
  Effect.gen(function* testEffect6() {
    const root = yield* Effect.tryPromise(() => mkdtemp(path.join(os.tmpdir(), LOCAL_MODULES_DIRECTORY_PREFIX)));
    yield* Effect.tryPromise(() => mkdir(path.join(root, TOPOLOGY_DIRECTORY), { recursive: true }));
    yield* Effect.tryPromise(() => writeFile(path.join(root, TOPOLOGY_PATH), topology, 'utf-8'));
    expect(
      Schema.is(LocalDevelopmentInitializationError)(
        yield* Effect.flip(
          deriveActivatedModuleIds(root, deriveDuplicateContract, ['party-registry', 'inventory']).pipe(
            Effect.provide(NodeServices.layer),
          ),
        ),
      ),
    ).toBe(true);
  }),
);

const accessModuleOf = (moduleId: string, entrypointKey: string): AccessCatalogModule => {
  const entrypoint = defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey,
    moduleKey: moduleId,
    role: 'api',
  });
  return {
    descriptors: [
      {
        accessDeclaration: decodeAccessDeclarationOrThrow(
          {
            key: entrypointKey,
            kind: 'read',
            modes: ['run'],
            placement: { group: 'local', level: 'basic' },
            risk: 'routine',
            selectors: [],
          },
          entrypoint,
        ),
        entrypoint,
      },
    ],
    moduleId,
  };
};

it.effect('generates stable module state IDs and installs the activated modules plus Core', () =>
  Effect.sync(() => {
    expect(moduleStateIdFor(PARTY_REGISTRY_MODULE_ID)).toBe(moduleStateIdFor(PARTY_REGISTRY_MODULE_ID));
    expect(moduleStateIdFor(PARTY_REGISTRY_MODULE_ID)).not.toBe(moduleStateIdFor(INVENTORY_MODULE_ID));
    const modules = [
      accessModuleOf(PARTY_REGISTRY_MODULE_ID, 'party.registry.party.read'),
      accessModuleOf('core.shell', 'core.shell.composition.read'),
      accessModuleOf(CATALOG_MODULE_ID, 'commerce.catalog.product.read'),
    ];
    // The local principal works with Parties, so that vertical is installed beside Core's own modules.
    expect(installedModuleKeysOf([PARTY_REGISTRY_MODULE_ID], modules)).toEqual(['core.shell', 'party.registry']);
    // A vertical the local development does not activate stays out: its capabilities never decide here.
    expect(installedModuleKeysOf([PARTY_REGISTRY_MODULE_ID], modules)).not.toContain(CATALOG_MODULE_ID);
  }),
);

it.effect('a late module conflict rolls back Core bootstrap and retains its typed reason', () =>
  Effect.gen(function* testEffect8() {
    const statements: string[] = [];
    const database = yield* makeTestDatabase((sql) =>
      Effect.sync(() => {
        statements.push(sql);
        return sql.includes('from "core"."tenant_module_states"') ? [{}, {}] : [];
      }),
    );

    const conflict = yield* reconcileCoreContext(database, LOCAL_ACCOUNTS, [PARTY_REGISTRY_MODULE_ID]).pipe(
      Effect.flip,
    );

    expect(conflict.code).toBe('local_conflict');
    expect(conflict.reason).toMatch(/module-state identity conflicts/u);
    expect(statements.some((sql) => sql.startsWith('insert into "core"."tenants"'))).toBe(true);
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(!statements.includes('COMMIT')).toBe(true);
  }),
);

it.effect('native commit failure becomes a typed bootstrap error', () =>
  Effect.gen(function* testEffect9() {
    const database = yield* makeTestDatabase((sql) =>
      sql === 'COMMIT'
        ? Effect.fail(
            new SqlError({
              reason: new ConnectionError({
                cause: new Error('connection closed'),
              }),
            }),
          )
        : Effect.succeed([]),
    );

    const error = yield* reconcileCoreContext(database, LOCAL_ACCOUNTS, []).pipe(Effect.flip);
    expect(error.code).toBe('local_persistence_failed');
  }),
);

it.effect('bootstrap preserves unrelated defects after native rollback', () =>
  Effect.gen(function* testEffect10() {
    const defect = new Error('unexpected query defect');
    const statements: string[] = [];
    const database = yield* makeTestDatabase((sql) =>
      Effect.suspend(() => {
        statements.push(sql);
        return sql.startsWith('select ') ? Effect.die(defect) : Effect.succeed([]);
      }),
    );

    const exit = yield* reconcileCoreContext(database, LOCAL_ACCOUNTS, []).pipe(Effect.exit);
    expect(exit).toEqual(Exit.die(defect));
    expect(statements.at(-1)).toBe('ROLLBACK');
  }),
);

it.effect('local staff accounts hold tenant-wide, one-company or Shell-only access', () =>
  Effect.sync(() => {
    const scopes = bootstrapScopesOf(TenantIdSchema.make(LOCAL_DEVELOPMENT_CONTEXT.tenantId), [
      LegalEntityIdSchema.make(LOCAL_DEVELOPMENT_CONTEXT.legalEntityId),
      LegalEntityIdSchema.make(LOCAL_DEVELOPMENT_SECOND_LEGAL_ENTITY.legalEntityId),
    ]);
    const [tenantContext, ownCompany] = scopes;
    expect(localStaffGrant('tenant', scopes)).toEqual({
      assignments: [{ role: 'full-access', scopes }],
      member: scopes,
    });
    // The company person cannot select the second company and lists records only in its own; in the tenant
    // context it holds just the Shell's reads, so tenant records of the search contributors stay hidden.
    expect(localStaffGrant('company', scopes)).toEqual({
      assignments: [
        { role: 'shell-only', scopes: [tenantContext] },
        { role: 'full-access', scopes: [ownCompany] },
      ],
      member: [tenantContext, ownCompany],
    });
    expect(localStaffGrant('none', scopes)).toEqual({ assignments: [{ role: 'shell-only', scopes }], member: scopes });
  }),
);
