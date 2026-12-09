import { NodeCrypto } from '@effect/platform-node';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffUnitRegistration,
  CoreSearchStaffWritersService,
} from '@app/core-runtime/search/foundation/contracts';
import { getActionServiceFactory } from '@app/core-runtime/testing/actions';
import { eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations, searchStructuredScopes, tenants } from '../../../../packages/core-runtime/src/db/schema.ts';
import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { makeCoreSearchStaffWriters } from '../../../../packages/core-runtime/src/search/structured/persistence-write.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { SelectInventoryBackendPayloadSchema } from '../../shared/domain/inventory-backend-configuration.ts';
import { InventoryBackendConfigurationPersistenceUnavailable } from '../../shared/domain/inventory-backend-configuration-persistence-unavailable.ts';
import {
  InventorySourceConflictResolutionInputSchema,
  InventorySourceConflictUnavailable,
} from '../../shared/domain/inventory-source-conflict.ts';
import { resolveInventorySourceConflictAction } from '../../src/actions/resolve-inventory-source-conflict.action.ts';
import { selectInventoryBackendAction } from '../../src/actions/select-inventory-backend.action.ts';
import { inventoryBackendConfigurations, inventorySourceConflictRevisions } from '../../src/database/schema.ts';
import {
  inInventorySourceConflictStaffTransaction,
  rebuildInventorySourceConflictStaffIndex,
} from '../../src/persistence/inventory-source-conflict-staff-index.ts';
import type { InventorySourceConflictStaffTransact } from '../../src/persistence/inventory-source-conflict-staff-index.ts';
import { inventoryManifest } from '../../vertical.manifest.ts';

/*
 * The Inventory Source Conflict unit of the OntOS Search staff corpus over PostgreSQL (F-8): Core
 * provisions the tenant's corpus and the tenant-scoped unit as module activation does; the
 * registered Select Inventory Backend and Resolve Inventory Source Conflict service factories run
 * in the Inventory runtime login's own scoped transactions and write each conflict revision's
 * entry through the live Core staff writer of that transaction (the definer routines). Entries are
 * read back as the table owner from a separate connection.
 */

const COMPOSITION_REVISION = 'inventory-source-conflict-staff-index-test';
const moduleId = inventoryManifest.module.id;
const customerConfigurationId = 'customer-configuration-staff-index';
/** A resolution instant after every detection this test makes on the wall clock of the database run. */
const RESOLVED_AT = '2099-01-01T00:00:00.000Z';
const registrations: readonly CoreSearchStaffUnitRegistration[] = (
  inventoryManifest.publicSurface.staffSearch ?? []
).map(({ declaration, unit }) => ({ declaration, unit }));

type CoreTestDatabase = TestDatabaseFromClient<typeof coreRelations>;

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const nodeCrypto = Layer.build(NodeCrypto.layer).pipe(
  Effect.map((context) => Context.get(context, SecureRandom.SecureRandom)),
);

const runScoped = <Value, Failure, Requirements>(
  database: CoreTestDatabase,
  scope: OperationalScope,
  operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
) =>
  database.transaction((transaction) =>
    installOperationalScope(transaction, scope).pipe(Effect.flatMap((scoped) => operation(scoped))),
  );

const decodePayload = Schema.decodeUnknownSync(SelectInventoryBackendPayloadSchema);
const selectionPayload = (tenantId: string, authorizationTargetId: string, backend: 'external' | 'wms') =>
  decodePayload({
    authorizationTargetRef: {
      moduleId,
      resourceId: authorizationTargetId,
      resourceType: 'commerce.inventory.inventory-backend-configuration',
      tenantId,
    },
    customerConfigurationId,
    selection:
      backend === 'external'
        ? {
            backend: 'external_business_system',
            backendId: 'erp-staff-index',
            exactReservationCapability: 'SUPPORTED',
            stockCorrectionCapability: 'SUPPORTED',
          }
        : {
            backend: 'ontos_wms',
            backendId: 'ontos-wms-staff-index',
            exactReservationCapability: 'SUPPORTED',
            stockCorrectionCapability: 'SUPPORTED',
          },
  });

const cleanup = (admin: CoreTestDatabase, tenantIds: readonly string[]) =>
  admin.transaction((transaction) =>
    Effect.forEach(
      tenantIds,
      (tenantId) =>
        Effect.gen(function* cleanupTenant() {
          // Append-only triggers reject deletes; replica mode is the test-only escape for owned fixture rows.
          yield* transaction.execute(sql`set local session_replication_role = 'replica'`, 'objects');
          yield* transaction
            .delete(inventorySourceConflictRevisions)
            .where(eq(inventorySourceConflictRevisions.tenantId, tenantId));
          yield* transaction
            .delete(inventoryBackendConfigurations)
            .where(eq(inventoryBackendConfigurations.tenantId, tenantId));
          yield* transaction.delete(searchStructuredScopes).where(eq(searchStructuredScopes.tenantId, tenantId));
          yield* transaction.delete(tenants).where(eq(tenants.tenantId, tenantId));
        }),
      { concurrency: 1, discard: true },
    ),
  );

/** Two Tenants, Inventory's runtime database, the owner's admin view and the live writers of Inventory. */
const acquireWorld = Effect.gen(function* acquireStaffIndexWorld() {
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const [tenantA, tenantB, principalId, correlationId] = yield* Effect.all([nextUuid, nextUuid, nextUuid, nextUuid]);
  yield* Effect.addFinalizer(() => cleanup(admin, [tenantA, tenantB]).pipe(Effect.orDie));
  yield* admin.transaction((transaction) =>
    transaction.insert(tenants).values(
      [tenantA, tenantB].map((tenantId) => ({
        defaultLocale: 'cs',
        name: `Inventory staff index ${tenantId}`,
        slug: `inventory-staff-index-${tenantId}`,
        status: 'active',
        tenantId,
      })),
    ),
  );
  const scopeOf = (tenantId: string): OperationalScope => ({
    authContextRef: `better-auth-session:${correlationId}`,
    authMethod: 'session',
    correlationId,
    principalId,
    tenantId,
  });
  const writers: CoreSearchStaffWritersService = yield* makeCoreSearchStaffWriters(moduleId);
  /** Core's provisioning of the tenant's corpus, as activating Inventory runs it. */
  const provision = (tenantId: string) =>
    admin.transaction((transaction) => provisionOntosSearchStaffCorpus(transaction, { registrations, tenantId }));
  /** Selects a backend through the registered Action service factory in one runtime transaction. */
  const select = (scope: OperationalScope, authorizationTargetId: string, backend: 'external' | 'wms') =>
    runScoped(runtime, scope, (transaction) =>
      getActionServiceFactory(selectInventoryBackendAction)(transaction, scope, COMPOSITION_REVISION).pipe(
        Effect.flatMap((service) =>
          service.select(selectionPayload(scope.tenantId, authorizationTargetId, backend), scope.tenantId),
        ),
      ),
    ).pipe(Effect.provideService(CoreSearchStaffWriters, writers));
  const resolve = (scope: OperationalScope, conflictId: string, configurationId: string, resolvedAt: string) =>
    runScoped(runtime, scope, (transaction) =>
      getActionServiceFactory(resolveInventorySourceConflictAction)(transaction, scope, COMPOSITION_REVISION).pipe(
        Effect.flatMap((service) =>
          service.resolve(
            Schema.decodeUnknownSync(InventorySourceConflictResolutionInputSchema)({
              conflictRef: {
                moduleId,
                resourceId: conflictId,
                resourceType: 'commerce.inventory.inventory-source-conflict',
                tenantId: scope.tenantId,
              },
              expectedRevision: 1,
              ownerEvidenceRef: 'staff-index-resolution',
              resolution: { _tag: 'BACKEND_CONFIGURATION', configurationId },
              resolvedAt,
            }),
            { principalId: scope.principalId, tenantId: scope.tenantId },
          ),
        ),
      ),
    ).pipe(Effect.provideService(CoreSearchStaffWriters, writers));
  /** The live staff rows of the tenant's conflict entries: version, liveness and company. */
  const entries = (tenantId: string) =>
    adminClient.unsafe<{ legalEntityId: string | null; live: boolean; resourceId: string; version: string }>(
      `select v.resource_id as "resourceId", v.version::text as "version", v.live as "live",
              e.legal_entity_id::text as "legalEntityId"
         from core.search_structured_staff_versions v
         join core.search_structured_units u on u.tenant_id = v.tenant_id and u.unit_id = v.unit_id
         left join core.search_structured_entries e on e.tenant_id = v.tenant_id and e.entry_id = v.entry_id
        where v.tenant_id = $1 and u.source_resource_type = 'commerce.inventory.inventory-source-conflict'
          and v.unit_epoch = u.serving_epoch
        order by v.resource_id`,
      [tenantId],
    );
  const conflictRows = (tenantId: string) =>
    adminClient.unsafe<{ revisions: number }>(
      `select count(*)::integer as revisions from inventory.source_conflict_revisions where tenant_id = $1`,
      [tenantId],
    );
  /** Short runtime transactions of one scope with the conflict staff source and the writer bound to each. */
  const transact: InventorySourceConflictStaffTransact<InventorySourceConflictUnavailable> = (scope, work) =>
    runScoped(runtime, scope, (transaction) =>
      inInventorySourceConflictStaffTransaction(transaction, scope, work),
    ).pipe(
      Effect.provideService(CoreSearchStaffWriters, writers),
      Effect.mapError((cause) =>
        Schema.is(InventorySourceConflictUnavailable)(cause)
          ? cause
          : new InventorySourceConflictUnavailable({
              code: 'inventory_source_conflict_unavailable',
              reason: 'Inventory staff index transaction failed',
              retryable: true,
            }),
      ),
    );
  return { conflictRows, entries, provision, resolve, scopeOf, select, tenantA, tenantB, transact };
});

it.live('writes every Source Conflict revision to the tenant-scoped staff corpus in the commit that appends it', () =>
  Effect.scoped(
    Effect.gen(function* conflictRevisions() {
      const world = yield* acquireWorld;
      const scope = world.scopeOf(world.tenantA);
      yield* world.provision(world.tenantA);
      yield* rebuildInventorySourceConflictStaffIndex({ scope, transact: world.transact });

      const targetId = yield* nextUuid;
      const selected = yield* world.select(scope, targetId, 'external');
      const conflicted = yield* world.select(scope, targetId, 'wms');
      expect(conflicted.outcome).toBe('BACKEND_CONFIGURATION_CONFLICT');
      const conflictId = 'conflictRef' in conflicted ? conflicted.conflictRef.resourceId : '';
      expect(yield* world.entries(world.tenantA)).toStrictEqual([
        { legalEntityId: null, live: true, resourceId: conflictId, version: '1' },
      ]);

      yield* world.resolve(scope, conflictId, selected.configuration.configurationId, RESOLVED_AT);
      expect(yield* world.entries(world.tenantA)).toStrictEqual([
        { legalEntityId: null, live: true, resourceId: conflictId, version: '2' },
      ]);
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);

it.live('rolls the conflict back with a refused staff write and backfills it after provisioning', () =>
  Effect.scoped(
    Effect.gen(function* unprovisionedTenant() {
      const world = yield* acquireWorld;
      const scope = world.scopeOf(world.tenantB);
      const targetId = yield* nextUuid;
      yield* world.select(scope, targetId, 'external');
      // Core has not provisioned the tenant's corpus: the staff write is refused and the conflict rolls back.
      const refused = yield* Effect.flip(world.select(scope, targetId, 'wms'));
      // The Action reports the refused conflict evidence as its own unavailable persistence.
      expect(Schema.is(InventoryBackendConfigurationPersistenceUnavailable)(refused)).toBe(true);
      expect(yield* world.conflictRows(world.tenantB)).toStrictEqual([{ revisions: 0 }]);

      // Provisioned but never rebuilt: the conflict commits and its entry waits for the first rebuild.
      yield* world.provision(world.tenantB);
      const conflicted = yield* world.select(scope, targetId, 'wms');
      const conflictId = 'conflictRef' in conflicted ? conflicted.conflictRef.resourceId : '';
      expect(yield* world.conflictRows(world.tenantB)).toStrictEqual([{ revisions: 1 }]);
      expect(yield* world.entries(world.tenantB)).toStrictEqual([]);

      yield* rebuildInventorySourceConflictStaffIndex({ pageSize: 1, scope, transact: world.transact });
      expect(yield* world.entries(world.tenantB)).toStrictEqual([
        { legalEntityId: null, live: true, resourceId: conflictId, version: '1' },
      ]);
    }),
  ).pipe(Effect.provideServiceEffect(SecureRandom.SecureRandom, nodeCrypto)),
);
