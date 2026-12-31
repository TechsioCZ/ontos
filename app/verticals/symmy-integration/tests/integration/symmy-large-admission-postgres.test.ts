import { findPostgresFailure, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import {
  SymmyGroupCustomerRowsSchema,
  SymmyGroupMembershipCustomerResolutionSchema,
} from '../../shared/domain/symmy-customer-group-batch.ts';
import { SymmyFixtureExecutionPlanSchema, SymmyPinnedEffectSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobRetentionPolicySchema } from '../../shared/domain/symmy-job-retention.ts';
import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobRoutes,
  symmyRouteRetentionPolicies,
} from '../../src/db/schema.ts';
import { createPartyOperation } from '../../src/persistence/symmy-customer-plan.ts';
import {
  confirmSymmyJobAdmission,
  prepareSymmyJobAdmission,
  symmyJobStoreFactory,
} from '../../src/persistence/symmy-job-store.ts';
import type { SymmyJobAdmissionRequest } from '../../src/persistence/symmy-job-store.ts';
import { writeSymmyRetentionPolicy } from '../../src/persistence/symmy-route-settings-store.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const identities = defineDatabaseIdentityEnrollment([]);

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
/** One caller of a tenant of its own, and the runtime role's transactions in its scope. */
const callerFixture = Effect.fn('LargeAdmission.callerFixture')(function* callerFixture(legalEntityId?: string) {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* openDatabase(connections.admin.connectionString);
  const runtime = yield* openDatabase(connections.runtime.connectionString);
  const identity = {
    authBindingId: crypto.randomUUID(),
    authContextRef: 'better-auth-api-key:internal-large-admission',
    authMethod: 'api_key',
    principalId: crypto.randomUUID(),
    tenantId: crypto.randomUUID(),
  };
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(
      legalEntityId === undefined ? identity : { ...identity, legalEntityId },
    )),
    audience: 'symmy-integration',
    correlationId: 'internal-large-admission-test',
  };
  const { tenantId } = scope;
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanup() {
      yield* admin.delete(symmyJobEffects).where(eq(symmyJobEffects.tenantId, tenantId));
      yield* admin.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
      yield* admin.delete(symmyRouteRetentionPolicies).where(eq(symmyRouteRetentionPolicies.tenantId, tenantId));
      yield* admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId));
    }).pipe(Effect.orDie),
  );
  const run = <A, E>(use: (transaction: ScopedTransactionExecutor) => Effect.Effect<A, E>) =>
    runtime.transaction((transaction) =>
      installOperationalScope(transaction, scope, identities).pipe(Effect.flatMap(use)),
    );
  return { admin, run, runtime, scope, tenantId };
});

/** A plan of as many items of one effect each. */
const fixturePlanOf = (items: number) =>
  Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
    items: Array.from({ length: items }, (_, index) => ({
      effects: [
        {
          effectKey: 'write',
          operation: {
            entrypointKey: 'integration.symmy.fixture-effect',
            moduleId: 'integration.symmy',
            schemaVersion: '1',
          },
        },
      ],
      itemKey: `price-list-0-price-${index}`,
      source: {
        entityKind: 'PRICE',
        issuerId: 'internal-issuer',
        sourceNamespace: 'internal-fixtures',
        sourceRecordId: `price-${index}`,
      },
    })),
  });

/** The effects of one price list of 21,000 prices, which is one job whatever its size. */
const LARGE_JOB_EFFECTS = 21_000;

const membershipOperation = {
  entrypointKey: 'commerce.customer-context.apply-customer-group-membership-source',
  moduleId: 'commerce.customer-context',
  schemaVersion: '1',
};

/** Names every statement an admission sends before it inserts: each use of the executor is one. */
const counted = (transaction: ScopedTransactionExecutor, sent: string[]): ScopedTransactionExecutor => {
  const invoke: ScopedTransactionExecutor['invoke'] = (routine, values) => {
    sent.push(routine.name);
    return transaction.invoke(routine, values);
  };
  return {
    ...transaction,
    invoke,
    get select() {
      sent.push('select');
      return transaction.select;
    },
  };
};

const membershipStatementsScenario = Effect.gen(function* membershipStatements() {
  const legalEntityId = crypto.randomUUID();
  const { admin, run, scope, tenantId } = yield* callerFixture(legalEntityId);
  const customersRouteId = crypto.randomUUID();
  const groupRouteId = crypto.randomUUID();
  const commerceRef = (kind: string) => ({
    moduleId: 'commerce.customer-context',
    resourceId: crypto.randomUUID(),
    resourceType: `commerce.customer-context.${kind}`,
    tenantId,
  });
  const route = {
    active: true,
    legalEntityId,
    lifecyclePolicy: { policyId: 'large-admission-retention', revision: 'v1' },
    mappingVersion: 'mapping-1',
    principalId: scope.principalId,
    routeRevision: 'route-1',
    tenantId,
  };
  yield* admin.insert(symmyJobRoutes).values([
    {
      ...route,
      fixtureIds: ['INTERNAL_C14'],
      fixturePlan: yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        items: [
          {
            effects: [{ effectKey: 'party', operation: createPartyOperation }],
            itemKey: 'customer',
            source: {
              entityKind: 'CUSTOMER',
              issuerId: 'erp',
              sourceNamespace: 'customers',
              sourceRecordId: 'enrollment',
            },
          },
        ],
      }),
      routeId: customersRouteId,
      routeKey: 'customersBatch',
    },
    {
      ...route,
      fixtureIds: ['ERP_MEMBERSHIP_V1'],
      fixturePlan: yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
        items: [
          {
            effects: [{ effectKey: 'enrolled-membership', operation: membershipOperation }],
            itemKey: 'membership',
            source: {
              entityKind: 'CUSTOMER_GROUP_MEMBERSHIP',
              issuerId: 'erp',
              sourceNamespace: 'erp-membership-v1:large-admission',
              sourceRecordId: 'enrollment',
            },
          },
        ],
        selector: {
          kind: 'CUSTOMER_GROUP',
          source: {
            entityKind: 'CUSTOMER_GROUP',
            issuerId: 'erp',
            route: { integrationRouteId: groupRouteId, tenantId },
            sourceNamespace: 'groups',
            sourceRecordId: 'wholesale',
          },
          target: commerceRef('customer-group'),
        },
      }),
      routeCode: 'wholesale',
      routeId: groupRouteId,
      routeKey: 'customerGroupCustomersBatch',
    },
  ]);
  yield* run((transaction) =>
    writeSymmyRetentionPolicy(
      transaction,
      Schema.decodeUnknownSync(SymmyJobRetentionPolicySchema)({
        ...route.lifecyclePolicy,
        governanceLegalEntityId: legalEntityId,
        retentionMs: 86_400_000,
        routeId: groupRouteId,
        targetLegalEntityId: legalEntityId,
        tenantId,
      }),
    ),
  );
  const authority = {
    issuer: 'erp',
    mappingRevision: route.mappingVersion,
    namespace: 'customers',
    recordType: 'CUSTOMER',
    route: { id: customersRouteId, revision: route.routeRevision },
  };
  const statementsFor = Effect.fnUntraced(function* statementsFor(customers: number) {
    const customerIds = Array.from({ length: customers }, (_, index) => `customer-${index}`);
    const groupCustomers = yield* Schema.decodeUnknownEffect(SymmyGroupCustomerRowsSchema)(
      customerIds.map((customerId) => ({ customerId })),
    );
    const groupCustomerFacts = yield* Schema.decodeUnknownEffect(SymmyGroupMembershipCustomerResolutionSchema)({
      authority,
      profiles: customerIds.map((recordId) => ({
        customerSource: {
          ...authority,
          effectId: 'owner-profile',
          occurrenceId: 'customer-occurrence',
          order: 1,
          recordId,
          revision: 'customer-1',
        },
        processingKind: 'PERSONAL',
        profile: { profileKind: 'RETAIL', profileRef: commerceRef('retail-customer-profile') },
      })),
    });
    const sent: string[] = [];
    // Without the invocation of a governed Action the store refuses the finished plan, and the reservations roll back.
    const refused = yield* run((transaction) =>
      symmyJobStoreFactory(counted(transaction, sent), scope).pipe(
        Effect.flatMap((store) =>
          store.admit({
            code: 'wholesale',
            groupCustomerFacts,
            groupCustomers,
            idempotencyKey: `members-${customers}`,
            routeKey: 'customerGroupCustomersBatch',
          }),
        ),
      ),
    ).pipe(Effect.flip);
    return { refused, sent };
  });
  const one = yield* statementsFor(1);
  const many = yield* statementsFor(128);
  expect(many.refused).toMatchObject({ code: 'route_denied', refusal: 'request_outside_route' });
  expect(many.sent.filter((name) => name.startsWith('reserve_symmy'))).toEqual(['reserve_symmy_membership_orders']);
  expect(many.sent).toEqual(one.sent);
});

/** One attempt of an admission; `meanwhile` commits between its preparation and the route lock. */
const admitPrepared = Effect.fn('LargeAdmission.admitPrepared')(function* admitPrepared<Failure>(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: SymmyJobAdmissionRequest,
  meanwhile: Effect.Effect<unknown, Failure>,
) {
  const prepared = Option.getOrThrow(yield* prepareSymmyJobAdmission({ select: transaction.select }, scope, request));
  yield* meanwhile;
  const sent: string[] = [];
  const locked = counted(transaction, sent);
  if (!(yield* confirmSymmyJobAdmission(locked, prepared))) {
    return Option.none();
  }
  const confirming = sent.splice(0);
  const store = yield* symmyJobStoreFactory(locked, scope);
  const receipt = yield* store.admit(request, undefined, undefined, prepared);
  return Option.some({ confirming, reads: sent.filter((name) => name === 'select').length, receipt });
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'claims every effect of a job of 21,000 without reading its plan again',
    () =>
      Effect.gen(function* claimCost() {
        const { admin, run, runtime, scope, tenantId } = yield* callerFixture();
        yield* admin.insert(symmyJobRoutes).values({
          active: true,
          fixtureIds: ['INTERNAL_C14'],
          fixturePlan: fixturePlanOf(LARGE_JOB_EFFECTS),
          mappingVersion: 'mapping-1',
          principalId: scope.principalId,
          routeKey: 'productsBatch',
          routeRevision: 'route-1',
          tenantId,
        });
        const { jobId } = yield* run((transaction) =>
          symmyJobStoreFactory(transaction, scope).pipe(
            Effect.flatMap((store) => store.admit({ idempotencyKey: 'large-job', routeKey: 'productsBatch' })),
          ),
        );
        // The blocks of stored plans the server read, out of line where a plan of any size is kept.
        const planBlocksRead = admin
          .execute<{ readonly blocks: string }>(
            sql`select (pg_stat_get_blocks_fetched(reltoastrelid))::text as blocks
            from pg_catalog.pg_class where oid = 'symmy_integration.import_jobs'::regclass`,
            'objects',
          )
          .pipe(Effect.map(([row]) => Number(row?.blocks)));
        const claimAll = runtime.transaction((transaction) =>
          installOperationalScope(transaction, scope, identities).pipe(
            Effect.andThen(
              transaction.execute<{ readonly claims: number; readonly mode: string }>(
                sql`select c.mode, count(*)::integer as claims from symmy_integration.job_effects e
                cross join lateral symmy_integration.claim_symmy_job_effect(e.tenant_id, e.job_id, e.effect_id, gen_random_uuid(), 1) c
                where e.tenant_id = ${tenantId}::uuid and e.job_id = ${jobId}::uuid group by c.mode`,
                'objects',
              ),
            ),
            Effect.tap(() => transaction.execute(sql`select pg_stat_force_next_flush()`)),
          ),
        );
        const before = yield* planBlocksRead;
        expect(yield* claimAll).toEqual([{ claims: LARGE_JOB_EFFECTS, mode: 'execute' }]);
        // Not even one block for each claim, where reading the plan is hundreds. Autovacuum may read a few of its own.
        expect((yield* planBlocksRead) - before).toBeLessThan(LARGE_JOB_EFFECTS);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
    60_000,
  );

  suite.effect('admits what it planned before the lock, and nothing once the route it planned on has changed', () =>
    Effect.gen(function* preparedAdmission() {
      const { admin, run, scope, tenantId } = yield* callerFixture();
      const items = 500;
      yield* admin.insert(symmyJobRoutes).values({
        active: true,
        fixtureIds: ['INTERNAL_C14'],
        fixturePlan: fixturePlanOf(items),
        mappingVersion: 'mapping-1',
        principalId: scope.principalId,
        routeKey: 'productsBatch',
        routeRevision: 'route-1',
        tenantId,
      });
      const request = { idempotencyKey: 'prepared-job', routeKey: 'productsBatch' as const };
      const attempt = <Failure>(meanwhile: Effect.Effect<unknown, Failure>) =>
        run((transaction) => admitPrepared(transaction, scope, request, meanwhile));
      const changed = yield* attempt(
        admin.update(symmyJobRoutes).set({ mappingVersion: 'mapping-2' }).where(eq(symmyJobRoutes.tenantId, tenantId)),
      );
      expect(Option.isNone(changed)).toBe(true);
      const jobs = admin.select().from(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
      expect(yield* jobs).toEqual([]);

      const { confirming, reads, receipt } = Option.getOrThrow(yield* attempt(Effect.void));
      expect(receipt).toMatchObject({ executionReady: true, inserted: true });
      // The route is held as it was read, and one count says that no other admission committed since.
      expect(confirming).toEqual(['lock_symmy_enrollment_snapshot', 'select']);
      // The saved key, and the request key with its lock: no route and no plan is read under the lock.
      expect(reads).toBe(3);
      expect(yield* jobs).toMatchObject([{ jobId: receipt.jobId, mappingVersion: 'mapping-2' }]);
      const effects = yield* admin.select().from(symmyJobEffects).where(eq(symmyJobEffects.jobId, receipt.jobId));
      expect(effects).toHaveLength(items);
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
  );

  suite.effect('stores no effect row that the plan of its job does not pin', () =>
    Effect.gen(function* unpinnedEffect() {
      const { admin, run, scope, tenantId } = yield* callerFixture();
      yield* admin.insert(symmyJobRoutes).values({
        active: true,
        fixtureIds: ['INTERNAL_C14'],
        fixturePlan: fixturePlanOf(2),
        mappingVersion: 'mapping-1',
        principalId: scope.principalId,
        routeKey: 'productsBatch',
        routeRevision: 'route-1',
        tenantId,
      });
      const admission = yield* run((transaction) =>
        symmyJobStoreFactory(transaction, scope).pipe(
          Effect.flatMap((store) => store.admit({ idempotencyKey: 'pinned-job', routeKey: 'productsBatch' })),
        ),
      );
      const stored = yield* admin.select().from(symmyJobEffects).where(eq(symmyJobEffects.jobId, admission.jobId));
      expect(stored).toHaveLength(2);
      const [saved] = stored;
      if (saved === undefined) {
        return yield* Effect.die('The job has two effects');
      }
      const effectId = crypto.randomUUID();
      const unpinned = yield* Schema.encodeEffect(SymmyPinnedEffectSchema)(saved.effect).pipe(
        Effect.map((effect) => ({ ...effect, effectKey: 'unpinned', ref: { ...effect.ref, effectId } })),
        Effect.flatMap(Schema.decodeUnknownEffect(SymmyPinnedEffectSchema)),
      );
      const refused = yield* run((transaction) =>
        transaction.insert(symmyJobEffects).values({
          effect: unpinned,
          effectId,
          effectKey: unpinned.effectKey,
          itemId: saved.itemId,
          jobId: saved.jobId,
          state: 'planned',
          tenantId,
        }),
      ).pipe(Effect.flip);
      expect(Option.getOrUndefined(findPostgresFailure(refused))?.code).toBe('23514');
      return yield* Effect.void;
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
  );

  suite.effect('reserves the membership orders of 128 customers in the statements of one', () =>
    membershipStatementsScenario.pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
    ),
  );
});
