import { DATABASE_POOLS, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationContextUnavailable, OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import {
  CoreSearchStaffLegalEntityScopeSchema,
  CoreSearchStaffUnitSchema,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterTransaction } from '@app/core-runtime/search/foundation/contracts';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import {
  createActionCollector,
  getActionHandler,
  getActionServiceFactory,
  installOperationalScope,
} from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Effect, Layer, Redacted, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import type { SqlError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import {
  RegisterStorefrontApplicationPayloadSchema,
  RegisterStorefrontApplicationResultSchema,
  ReviseStorefrontApplicationPayloadSchema,
} from '../../shared/action-contracts.ts';
import { registerStorefrontApplicationAction } from '../../src/actions/register-storefront-application.action.ts';
import { reviseStorefrontApplicationAction } from '../../src/actions/revise-storefront-application.action.ts';
import { StorefrontAdministrationPersistenceUnavailable } from '../../src/actions/storefront-action-support.ts';
import { rebuildStorefrontApplicationStaffIndex } from '../../src/persistence/storefront-application-staff-index.ts';
import { storefrontApplicationStaffIndexUnit } from '../../src/search/storefront-application.staff-index.ts';
import { storefrontRegistryManifest } from '../../vertical.manifest.ts';

/*
 * The Storefront application unit against the real Core staff routines (F-8): Core provisions the
 * Tenant's OntOS Search corpus as module activation does, the owner's Register and Revise run on
 * the owner runtime login in one business transaction with the Core staff writer of that
 * transaction, and the stored entries carry no legal entity. Before provisioning a change is
 * refused and nothing of it commits.
 */

class StaffIndexSetupFailed extends Schema.TaggedError<StaffIndexSetupFailed>()('StaffIndexSetupFailed', {
  reason: Schema.String,
}) {}

const tenantId = '11111111-1111-4111-8111-111111111111';
const unprovisionedTenantId = '99999999-9999-4999-8999-999999999999';
const operatorId = '22222222-2222-4222-8222-222222222222';
const companyId = '33333333-3333-4333-8333-333333333333';
const compositionRevision = 'a'.repeat(64);
const MODULE = storefrontApplicationStaffIndexUnit.writerModuleKey;

const decodeRegistered = Schema.decodeUnknownEffect(RegisterStorefrontApplicationResultSchema);
const decodeRegisterPayload = Schema.decodeUnknownEffect(RegisterStorefrontApplicationPayloadSchema);
const decodeRevisePayload = Schema.decodeUnknownEffect(ReviseStorefrontApplicationPayloadSchema);

const scopeOf = (tenant: string, legalEntityId?: string): OperationalScope =>
  legalEntityId === undefined
    ? { authMethod: 'system', correlationId: 'storefront-staff-index', principalId: operatorId, tenantId: tenant }
    : {
        authMethod: 'system',
        correlationId: 'storefront-staff-index',
        legalEntityId,
        principalId: operatorId,
        tenantId: tenant,
      };

/** The staff search registrations the module manifest publishes, as module activation provisions them. */
const registrations = Schema.decodeUnknownSync(
  Schema.Struct({
    publicSurface: Schema.Struct({
      staffSearch: Schema.Array(
        Schema.Struct({
          declaration: Schema.Struct({
            dimensions: Schema.Array(Schema.String),
            exactLookup: Schema.Boolean,
            fieldGrantsInexpressible: Schema.Boolean,
            legalEntityScope: CoreSearchStaffLegalEntityScopeSchema,
            searchable: Schema.Boolean,
          }),
          unit: CoreSearchStaffUnitSchema,
        }),
      ),
    }),
  }),
)(storefrontRegistryManifest).publicSurface.staffSearch;

const fixture = Effect.fn('storefront-registry.StaffIndex.fixture')(function* fixture() {
  const sourceConnections = yield* loadDatabaseConnectionPair();
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'implementation-1417-storefront-client-binding',
    sourceConnections,
  });
  yield* isolated.migrateCoreSchema();
  const child = yield* ChildProcess.make(
    'mise',
    ['exec', '--', 'pnpm', '--filter', '@app/storefront-registry', 'db:migrate'],
    {
      cwd: new URL('../../../../', import.meta.url).pathname,
      env: {
        APP_ENV_PATH: '/dev/null',
        DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
        DATABASE_URL: isolated.connections.runtime.connectionString,
      },
      extendEnv: true,
      stderr: 'pipe',
      stdout: 'pipe',
    },
  );
  const [code] = yield* Effect.all([child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)], {
    concurrency: 3,
  });
  if (code !== 0) {
    return yield* new StaffIndexSetupFailed({ reason: 'The isolated owner migration failed' });
  }
  const admin = yield* PgClient.makeClient({ url: Redacted.make(isolated.connections.admin.connectionString) });
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale)
       values ($1, 'storefront-staff', 'Storefront staff', 'active', 'cs'),
              ($2, 'storefront-unprovisioned', 'Unprovisioned', 'active', 'cs')`,
    [tenantId, unprovisionedTenantId],
  );
  yield* admin.unsafe(
    `insert into core.legal_entities
       (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
       values ($1, $2, 'Storefront s.r.o.', 'CZ', '20000001', 'active')`,
    [companyId, tenantId],
  );
  const core = yield* makeCoreDatabase(
    { connectionString: isolated.connections.admin.connectionString },
    DATABASE_POOLS.operator,
  );
  const owner = yield* makeCoreDatabase(
    { connectionString: isolated.connections.runtime.connectionString },
    DATABASE_POOLS.ownerRequest,
  );
  const writers = yield* makeCoreSearchStaffWriters(MODULE);
  let invocations = 0;
  const nextInvocationId = () => {
    invocations += 1;
    return `00000000-0000-4000-8000-${String(invocations).padStart(12, '0')}`;
  };
  /** Module activation for `tenant`: Core provisions the corpus scope and the module's admitted units. */
  const activate = (tenant: string) =>
    core.executor.transaction((transaction) =>
      provisionOntosSearchStaffCorpus(transaction, { registrations, tenantId: tenant }),
    );
  /** One owner business transaction on the runtime login, installed for `scope`, with this module's staff writers. */
  const transact = <Value, Failure>(
    scope: OperationalScope,
    use: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
  ) =>
    owner.executor.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(
        Effect.flatMap(use),
        Effect.provideService(CoreSearchStaffWriters, writers),
      ),
    );
  /** The registered Register Action with its canonical service factory, in one owner business transaction. */
  const register = (scope: OperationalScope, storefrontAppId: string) =>
    transact(scope, (executor) =>
      Effect.gen(function* runRegister() {
        const services = yield* getActionServiceFactory(registerStorefrontApplicationAction)(
          executor,
          scope,
          compositionRevision,
        );
        const { descriptor } = registerStorefrontApplicationAction;
        const collector = createActionCollector(
          descriptor.domainEvents,
          MODULE,
          descriptor.accessEvidencePolicy,
          descriptor.auditEvidenceSchema,
        );
        const result = yield* getActionHandler(registerStorefrontApplicationAction)(
          yield* decodeRegisterPayload({
            allowedChannels: ['B2C', 'B2B'],
            effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
            lifecycle: 'ACTIVE',
            reason: 'Approve the storefront application.',
            storefrontAppId,
          }).pipe(Effect.orDie),
          {
            actionInvocationId: nextInvocationId(),
            addDomainEvent: collector.addDomainEvent,
            addOutboxMessage: collector.addOutboxMessage,
            compositionRevision,
            recordAuditEvidence: collector.recordAuditEvidence,
            recordDataAccess: collector.recordDataAccess,
            scope,
            services,
          },
        );
        return yield* decodeRegistered(result).pipe(Effect.orDie);
      }),
    );
  /** The registered Revise Action with its canonical service factory, in one owner business transaction. */
  const suspend = (scope: OperationalScope, storefrontApplicationId: string) =>
    transact(scope, (executor) =>
      Effect.gen(function* runRevise() {
        const services = yield* getActionServiceFactory(reviseStorefrontApplicationAction)(
          executor,
          scope,
          compositionRevision,
        );
        const { descriptor } = reviseStorefrontApplicationAction;
        const collector = createActionCollector(
          descriptor.domainEvents,
          MODULE,
          descriptor.accessEvidencePolicy,
          descriptor.auditEvidenceSchema,
        );
        return yield* getActionHandler(reviseStorefrontApplicationAction)(
          yield* decodeRevisePayload({
            allowedChannels: ['B2B'],
            effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
            expectedRevision: 1,
            lifecycle: 'SUSPENDED',
            reason: 'Suspend the storefront application.',
            storefrontApplicationRef: {
              moduleId: storefrontApplicationStaffIndexUnit.moduleId,
              resourceId: storefrontApplicationId,
              resourceType: storefrontApplicationStaffIndexUnit.resourceType,
              tenantId: scope.tenantId,
            },
          }).pipe(Effect.orDie),
          {
            actionInvocationId: nextInvocationId(),
            addDomainEvent: collector.addDomainEvent,
            addOutboxMessage: collector.addOutboxMessage,
            compositionRevision,
            recordAuditEvidence: collector.recordAuditEvidence,
            recordDataAccess: collector.recordDataAccess,
            scope,
            services,
          },
        );
      }),
    );
  /** The governed rebuild under the trusted tenant-wide scope, in short owner transactions. */
  const rebuild = (scope: OperationalScope) =>
    rebuildStorefrontApplicationStaffIndex<OperationContextUnavailable | SqlError, never>({
      scope,
      transaction: <Value, Failure>(
        transactionScope: OperationalScope,
        use: (transaction: CoreSearchStaffWriterTransaction) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
      ) => transact(transactionScope, use),
    });
  const entries = (tenant: string) =>
    admin.unsafe<{
      readonly legalEntityId: string | null;
      readonly resourceId: string;
      readonly sourceRevision: string | null;
      readonly unitEpoch: string;
    }>(
      `select resource_id as "resourceId", legal_entity_id::text as "legalEntityId",
              unit_epoch::text as "unitEpoch", source_revision as "sourceRevision"
         from core.search_structured_entries
        where tenant_id = $1 and unit_id is not null
        order by unit_epoch, resource_id`,
      [tenant],
    );
  const applications = (tenant: string) =>
    admin.unsafe<{ readonly count: number }>(
      'select count(*)::integer as count from storefront_registry.storefront_applications where tenant_id = $1',
      [tenant],
    );
  return { activate, applications, entries, rebuild, register, suspend };
});

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
);

it.layer(services, { excludeTestServices: true })('Storefront application staff index on PostgreSQL', (suite) => {
  suite.effect('writes tenant-scoped entries in the owner transaction through the Core definer routines', () =>
    fixture().pipe(
      Effect.flatMap((world) =>
        Effect.gen(function* indexInOwnerTransactions() {
          yield* world.activate(tenantId);
          // Activation is idempotent: a second activation keeps the unit and its epochs.
          yield* world.activate(tenantId);
          const tenantScope = scopeOf(tenantId);
          expect(yield* world.rebuild(tenantScope)).toMatchObject({ servingEpoch: '1' });

          // A company-selected Register writes the Tenant's entry without a legal entity.
          const created = yield* world.register(scopeOf(tenantId, companyId), 'shop-cz');
          expect(created).toMatchObject({ created: true, revision: 1 });
          expect(yield* world.entries(tenantId)).toEqual([
            {
              legalEntityId: null,
              resourceId: created.storefrontApplicationRef.resourceId,
              sourceRevision: '1',
              unitEpoch: '1',
            },
          ]);

          yield* world.suspend(tenantScope, created.storefrontApplicationRef.resourceId);
          expect(yield* world.entries(tenantId)).toEqual([
            {
              legalEntityId: null,
              resourceId: created.storefrontApplicationRef.resourceId,
              sourceRevision: '2',
              unitEpoch: '1',
            },
          ]);

          // A rebuild backfills the head of every application into a new epoch and serves it.
          yield* world.register(tenantScope, 'shop-sk');
          expect(yield* world.rebuild(tenantScope)).toMatchObject({ servingEpoch: '2' });
          const rebuilt = yield* world.entries(tenantId);
          expect(rebuilt.map(({ legalEntityId, unitEpoch }) => [legalEntityId, unitEpoch])).toEqual([
            [null, '2'],
            [null, '2'],
          ]);
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('refuses a change before Core provisioned the Tenant, and nothing of it commits', () =>
    fixture().pipe(
      Effect.flatMap((world) =>
        Effect.gen(function* refuseUnprovisioned() {
          const failure = yield* world.register(scopeOf(unprovisionedTenantId), 'shop-cz').pipe(Effect.flip);
          expect(Schema.is(StorefrontAdministrationPersistenceUnavailable)(failure)).toBe(true);
          expect(failure).toMatchObject({
            reason:
              'OntOS Search is not provisioned for this Tenant: activate Storefront Registry for the Tenant before changing Storefront applications',
          });
          expect(yield* world.applications(unprovisionedTenantId)).toEqual([{ count: 0 }]);
          expect(yield* world.entries(unprovisionedTenantId)).toEqual([]);
        }),
      ),
      Effect.scoped,
    ),
  );
});
