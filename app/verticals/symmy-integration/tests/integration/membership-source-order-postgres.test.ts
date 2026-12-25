import { createHash } from 'node:crypto';

import {
  ScopedRoutineInvocationError,
  TrustedPrincipalContextSchema,
  defineScopedRoutine,
  findPostgresFailure,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { DateTime, Effect, FileSystem, Layer, Option, Redacted, Result, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import {
  SymmyEffectClaimSchema,
  SymmyFixtureExecutionPlanSchema,
  SymmyPinnedEffectSchema,
  SymmyPinnedJobPlanSchema,
} from '../../shared/domain/symmy-job-execution.ts';
import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobRoutes,
  symmyMembershipSourceOrders,
} from '../../src/db/schema.ts';

import { SymmyGroupCustomerRowsSchema } from '../../shared/domain/symmy-customer-group-batch.ts';
import { symmyJobRetentionStore } from '../../src/services/symmy-job-retention-store.ts';
import {
  SymmyJobRetentionPolicySchema,
  symmyJobResourceRef,
  symmyJobIntentContentRef,
} from '../../shared/domain/symmy-job-retention.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );
type FixtureTransaction = Parameters<Parameters<Effect.Success<ReturnType<typeof openDatabase>>['transaction']>[0]>[0];
const makeScope = (tenantId: string, principalId: string, legalEntityId: string): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: crypto.randomUUID(),
    authContextRef: 'better-auth-api-key:internal-membership-order-fixture',
    authMethod: 'api_key',
    legalEntityId,
    principalId,
    tenantId,
  }),
  audience: 'symmy-integration',
  correlationId: 'membership-order-fixture',
});
/** Runs `run` in one transaction of the runtime role, scoped to `scope`. */
const inScope = <A, E>(
  connectionString: string,
  scope: OperationalScope,
  run: (transaction: ScopedTransactionExecutor, native: FixtureTransaction) => Effect.Effect<A, E>,
) =>
  openDatabase(connectionString).pipe(
    Effect.flatMap((database) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
          Effect.flatMap((scoped) => run(scoped, transaction)),
        ),
      ),
    ),
    Effect.scoped,
  );

// The exact routines the admission and the worker invoke.
const reserve = defineScopedRoutine({
  name: 'reserve_symmy_membership_orders',
  ownerModuleKey: 'integration.symmy',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid[]' },
  ],
  resultSchema: Schema.Struct({ effective_at: Schema.String, profile_position: Schema.Int, source_order: Schema.Int }),
  routineKey: 'symmy-membership.reserve-orders',
  schema: 'symmy_integration',
});
/** The reservation of one customer, as the release before the set-based one still calls it during a rollout. */
const reserveOne = defineScopedRoutine({
  name: 'reserve_symmy_membership_order',
  ownerModuleKey: 'integration.symmy',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: Schema.Struct({ effective_at: Schema.String, source_order: Schema.Int }),
  routineKey: 'symmy-membership.reserve-order',
  schema: 'symmy_integration',
});
const record = defineScopedRoutine({
  name: 'record_symmy_membership_orders',
  ownerModuleKey: 'integration.symmy',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: Schema.Struct({ recorded: Schema.Int }),
  routineKey: 'symmy-membership.record-orders',
  schema: 'symmy_integration',
});
const claimBase = {
  name: 'claim_symmy_job_effect',
  ownerModuleKey: 'integration.symmy',
  resultSchema: Schema.toEncoded(SymmyEffectClaimSchema),
  routineKey: 'symmy-job.claim-effect',
  schema: 'symmy_integration',
} as const;
/** The claim as a worker from before the ledger calls it: it states no membership protocol. */
const legacyClaim = defineScopedRoutine({
  ...claimBase,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
});
const claim = defineScopedRoutine({
  ...claimBase,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
});
/** The reservation routine called with a company of the caller's choosing instead of the scope's own. */
const reserveForCompany = defineScopedRoutine({
  name: 'reserve_symmy_membership_orders',
  ownerModuleKey: 'integration.symmy',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid[]' },
  ],
  resultSchema: reserve.resultSchema,
  routineKey: 'symmy-membership.reserve-orders-for-company',
  schema: 'symmy_integration',
});

const issuer = 'erp-membership-issuer';
/** A source namespace reserved for ERP memberships: the ledger issues its orders. */
const namespace = 'erp-membership-v1:akros';
/** A membership source its callers order themselves: the ledger never sees it. */
const internalNamespace = 'internal-memberships';
const erpContract = 'ERP_MEMBERSHIP_V1';
const internalContract = 'INTERNAL_C14';
/** A digest from a hexadecimal seed, one per admission of a route. */
const digest = (seed: string) => seed.repeat(64).slice(0, 64);

/** The PostgreSQL SQLSTATE a scoped routine failed with, as its invocation error reports it. */
const sqlStateOf = <Failure>(failure: Failure) =>
  Schema.is(ScopedRoutineInvocationError)(failure) ? Option.getOrUndefined(failure.postgresCode) : undefined;
/** The SQLSTATE a statement or a commit failed with. */
const postgresCodeOf = <Failure>(failure: Failure) => Option.getOrUndefined(findPostgresFailure(failure))?.code;

/** Most of the shared customers, in an order of its own for every admission; every other one names a customer twice. */
const customersOf = (shared: readonly string[], index: number): readonly string[] => {
  const named = shared.filter((_, position) => position % 4 !== index % 4);
  const first = index % named.length;
  const turned = [...named.slice(first), ...named.slice(0, first)];
  return index % 2 === 0 ? [...turned, ...turned.slice(0, 1)] : turned;
};
/** The orders of the named profiles as this release reserves them, or one by one as the release before it does. */
const reserveAs = Effect.fn('MembershipOrderFixture.reserveAs')(function* reserveAs(
  release: 'the release before' | 'this release',
  transaction: ScopedTransactionExecutor,
  named: readonly string[],
  admission: readonly [routeId: string, idempotencyDigest: string, issuer: string, namespace: string],
) {
  const profiles = release === 'this release' ? named : named.toSorted();
  const reserved =
    release === 'this release'
      ? yield* transaction.invoke(reserve, [...admission, profiles])
      : (yield* Effect.forEach(profiles, (profile) => transaction.invoke(reserveOne, [...admission, profile]), {
          concurrency: 1,
        })).flat();
  return reserved.flatMap((order, index) => {
    const profile = profiles[index];
    return profile === undefined ? [] : [{ ...order, profile }];
  });
});

class FixtureRollback extends Schema.TaggedError<FixtureRollback>()('FixtureRollback', {}) {}

/** The enrollment of a membership route: the owner's membership write under one membership source. */
const membershipEnrollment = (sourceNamespace: string) =>
  Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
    items: [
      {
        effects: [
          {
            effectKey: 'enrolled-membership',
            operation: {
              entrypointKey: 'commerce.customer-context.apply-customer-group-membership-source',
              moduleId: 'commerce.customer-context',
              schemaVersion: '1',
            },
          },
        ],
        itemKey: 'membership',
        source: {
          entityKind: 'CUSTOMER_GROUP_MEMBERSHIP',
          issuerId: issuer,
          sourceNamespace,
          sourceRecordId: 'enrollment',
        },
      },
    ],
  });

/** The stored values of a row by column, without the empty ones: a table reads alike before and after a new column. */
const storedFacts = (table: 'import_jobs' | 'job_effects') => ({
  facts: sql`(select jsonb_object_agg(field.key, field.value) from jsonb_each(to_jsonb(${sql.identifier(table)})) as field
    where field.value <> 'null'::jsonb)`,
});

it.effect(
  'orders ERP memberships of one profile in its ledger alone, delivers them in order and never skips an earlier one',
  () =>
    Effect.gen(function* membershipOrders() {
      const isolated = yield* makeIsolatedNativeDatabaseFixture({
        mode: 'empty',
        purpose: 'implementation-1118-symmy-job-admission',
      });
      yield* isolated.migrateCoreSchema();
      const { connections } = isolated;
      const admin = yield* openDatabase(connections.admin.connectionString);
      const fs = yield* FileSystem.FileSystem;
      const migrationRoot = new URL('../../drizzle/', import.meta.url).pathname;
      const upgrade = '20261127230734_membership-source-orders';
      // Stage only the journal prefix. Later migrations restore the route trigger's security attributes
      // after the ledger replaces it, so they must run after the upgrade, not before the historical inserts.
      const directories = yield* fs.readDirectory(migrationRoot);
      expect(directories).toContain(upgrade);
      const migrationsFolder = yield* fs.makeTempDirectoryScoped({ prefix: 'ontos-membership-upgrade-' });
      for (const directory of directories) {
        if (directory < upgrade) {
          yield* fs.copy(`${migrationRoot}${directory}`, `${migrationsFolder}/${directory}`);
        }
      }
      const migrationConfig = `${migrationsFolder}/drizzle.config.ts`;
      const ownerConfig = new URL('../../drizzle.config.ts', import.meta.url).pathname;
      yield* fs.writeFileString(
        migrationConfig,
        `import config from ${JSON.stringify(ownerConfig)};
export default { ...config, out: ${JSON.stringify(migrationsFolder)} };
`,
      );
      const migrateOwner = Effect.fn('MembershipOrderFixture.migrateOwner')(function* migrateOwner(
        owner: '@app/commerce-customer-context' | '@app/symmy-integration',
        config?: string,
      ) {
        const command = config === undefined ? ['db:migrate'] : ['exec', 'drizzle-kit', 'migrate', '--config', config];
        const migration = yield* ChildProcess.make('mise', ['exec', '--', 'pnpm', '--filter', owner, ...command], {
          cwd: new URL('../../../../', import.meta.url).pathname,
          env: { APP_ENV_PATH: '/dev/null', DATABASE_ADMIN_URL: connections.admin.connectionString },
          extendEnv: true,
          stderr: 'pipe',
          stdout: 'pipe',
        });
        const [status, stderr] = yield* Effect.all(
          [
            migration.exitCode,
            migration.stderr.pipe(Stream.decodeText(), Stream.mkString),
            Stream.runDrain(migration.stdout),
          ],
          { concurrency: 3 },
        );
        const sqlState = /\bcode: ['"](?<state>[0-9A-Z]{5})['"]/u.exec(stderr)?.groups?.['state'];
        const detail = sqlState === undefined ? '' : ` (SQLSTATE ${sqlState})`;
        const phase = config === undefined ? 'full' : 'pre-ledger';
        expect(Number(status), `${owner} ${phase} migration failed${detail}`).toBe(0);
      });
      // Symmy's demo membership trigger is installed on Commerce's group definition source bindings.
      yield* migrateOwner('@app/commerce-customer-context');
      yield* migrateOwner('@app/symmy-integration', migrationConfig);
      const tenantId = crypto.randomUUID();
      const legalEntityId = crypto.randomUUID();
      const principalId = crypto.randomUUID();
      const scope = makeScope(tenantId, principalId, legalEntityId);
      // Core admission and route-gate facts belong to the same active tenant, ingress principal and company.
      yield* admin.execute(sql`insert into core.tenants(tenant_id,name,slug,status,default_locale)
        values(${tenantId}::uuid,'Membership order fixture',${tenantId},'active','en')`);
      yield* admin.execute(sql`insert into core.principals(principal_id,tenant_id,kind,status,display_name)
        values(${principalId}::uuid,${tenantId}::uuid,'integration','active','Membership order ingress')`);
      yield* admin.execute(sql`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
        values(${legalEntityId}::uuid,${tenantId}::uuid,'Membership order company','CZ',${legalEntityId},'active')`);
      const profileId = crypto.randomUUID();
      // Three ERP membership routes, each selecting another group, share the membership source of one issuer. A
      // fourth route of the same kind keeps the contract it always had, for memberships its callers order themselves.
      const routeIds = {
        internal: crypto.randomUUID(),
        outlet: crypto.randomUUID(),
        retail: crypto.randomUUID(),
        wholesale: crypto.randomUUID(),
      };
      const groupIds = {
        internal: crypto.randomUUID(),
        outlet: crypto.randomUUID(),
        retail: crypto.randomUUID(),
        wholesale: crypto.randomUUID(),
      };
      const routeRow = (
        routeCode: string,
        routeId: string,
        fixtureIds: readonly string[],
        sourceNamespace: string,
        company: string | null = legalEntityId,
      ) => ({
        active: true,
        fixtureIds: [...fixtureIds],
        fixturePlan: membershipEnrollment(sourceNamespace),
        legalEntityId: company,
        mappingVersion: 'mapping-1',
        principalId,
        routeCode,
        routeId,
        routeKey: 'customerGroupCustomersBatch' as const,
        routeRevision: 'route-1',
        tenantId,
      });
      yield* admin
        .insert(symmyJobRoutes)
        .values(routeRow('internal', routeIds.internal, [internalContract], internalNamespace));
      const scoped = <A, E>(
        run: (transaction: ScopedTransactionExecutor, native: FixtureTransaction) => Effect.Effect<A, E>,
      ) => inScope(connections.runtime.connectionString, scope, run);
      /** One membership effect of a job, pinned exactly as the admission pins it. */
      const membershipEffect = (
        routeCode: keyof typeof routeIds,
        profile: string,
        seed: string,
        effectiveAt: string,
        order: number,
        sourceNamespace = namespace,
      ) => {
        const itemId = crypto.randomUUID();
        const effectId = crypto.randomUUID();
        const occurrenceId = crypto.randomUUID();
        const profileRef = {
          moduleId: 'commerce.customer-context',
          resourceId: profile,
          resourceType: 'commerce.customer-context.retail-customer-profile',
          tenantId,
        };
        const effect = Schema.decodeUnknownSync(SymmyPinnedEffectSchema)({
          effectKey: 'customer-group-assignment',
          intent: {
            _tag: 'CustomerGroupMembership',
            payload: {
              effectiveAt,
              groupRef: {
                ...profileRef,
                resourceId: groupIds[routeCode],
                resourceType: 'commerce.customer-context.customer-group',
              },
              manager: { factFamily: 'CUSTOMER_GROUP_MEMBERSHIP', issuer, sourceNamespace, tenantId },
              operation: 'ASSIGN',
              profile: { profileKind: 'RETAIL', profileRef },
              reason: 'Qualified Symmy source explicitly assigns this customer profile to the selected customer group',
              route: { id: routeIds[routeCode], revision: 'route-1' },
              source: { assertionId: occurrenceId, effectId, order, sourceRecordId: seed },
            },
          },
          itemId,
          ref: {
            effectId,
            mappingVersion: 'mapping-1',
            occurrence: {
              occurrenceId,
              record: {
                entityKind: 'CUSTOMER_GROUP_MEMBERSHIP',
                issuerId: issuer,
                route: { integrationRouteId: routeIds[routeCode], tenantId },
                sourceNamespace,
                sourceRecordId: seed,
              },
            },
            operation: {
              entrypointKey: 'commerce.customer-context.apply-customer-group-membership-source',
              moduleId: 'commerce.customer-context',
              schemaVersion: '1',
            },
            originalTarget: profileRef,
            routeRevision: 'route-1',
          },
        });
        return { effect, effectId, itemId };
      };
      /** Inserts one admitted job with its effects, as the admission does after it pinned the plan. */
      const insertJob = (
        writer: Pick<FixtureTransaction, 'execute'>,
        routeCode: keyof typeof routeIds,
        idempotencyDigest: string,
        pins: readonly ReturnType<typeof membershipEffect>[],
        fixtureId = erpContract,
      ) =>
        Effect.gen(function* insertAdmittedJob() {
          const jobId = crypto.randomUUID();
          const admissionInvocationId = crypto.randomUUID();
          // Seed the running admission, then use Core's scoped routine to bind its permanent fence to the
          // actual route epoch. Runtime roles cannot write fences or read gate epochs directly.
          yield* writer.execute(sql`insert into core.action_invocations
            (action_invocation_id,tenant_id,legal_entity_id,principal_id,action_key,idempotency_key,status,request_hash,auth_context_ref)
            values(${admissionInvocationId}::uuid,${tenantId}::uuid,${legalEntityId}::uuid,${principalId}::uuid,
              'integration.symmy.admit-symmy-job',${admissionInvocationId},'running',${idempotencyDigest},${scope.authContextRef})`);
          const fences = yield* writer.execute<{ readonly allowed: boolean }>(
            sql`select allowed from trust.open_source_execution_fence(
              ${tenantId}::uuid,${admissionInvocationId}::uuid,${routeIds[routeCode]}::uuid,'route-1','mapping-1')`,
            'objects',
          );
          expect(fences).toEqual([{ allowed: true }]);
          yield* writer.execute(sql`update core.action_invocations set status='succeeded'
            where tenant_id=${tenantId}::uuid and action_invocation_id=${admissionInvocationId}::uuid`);
          // The columns the table has on both sides of the upgrade: the Drizzle insert names every current one.
          const executionPlan = Schema.encodeSync(Schema.fromJsonString(SymmyPinnedJobPlanSchema))(
            Schema.decodeUnknownSync(SymmyPinnedJobPlanSchema)({
              items: pins.map(({ effect, itemId }, index) => ({
                effects: [effect],
                itemId,
                itemKey: `membership-${index}`,
              })),
            }),
          );
          yield* writer.execute(sql`insert into symmy_integration.import_jobs
            (admission_invocation_id,execution_plan,fixture_id,idempotency_digest,intent_digest,job_id,legal_entity_id,
              mapping_version,phase,principal_id,route_code,route_id,route_key,route_revision,tenant_id)
            values(${admissionInvocationId}::uuid,${executionPlan}::jsonb,${fixtureId},${idempotencyDigest},
              ${idempotencyDigest},${jobId}::uuid,${legalEntityId}::uuid,'mapping-1','admitted',${principalId}::uuid,
              ${routeCode},${routeIds[routeCode]}::uuid,'customerGroupCustomersBatch','route-1',${tenantId}::uuid)`);
          const effects = Schema.encodeSync(Schema.fromJsonString(Schema.Array(SymmyPinnedEffectSchema)))(
            pins.map(({ effect }) => effect),
          );
          yield* writer.execute(sql`insert into symmy_integration.job_effects
            (effect,effect_id,effect_key,item_id,job_id,state,tenant_id,version)
            select pin,(pin#>>'{ref,effectId}')::uuid,pin->>'effectKey',(pin->>'itemId')::uuid,${jobId}::uuid,'planned',
              ${tenantId}::uuid,0 from jsonb_array_elements(${effects}::jsonb) pin`);
          return jobId;
        });
      /**
       * The admission of one ERP membership: reserve the lineage order for this admission, pin the job and its effect
       * with the order and time the reservation issued, record. `jobDigest` admits the job under another idempotency
       * digest than the one the order was reserved for, and `statedAt` makes it state another time than the one issued.
       */
      const admit = (
        routeCode: keyof typeof routeIds,
        profile: string,
        seed: string,
        options: { readonly jobDigest?: string; readonly statedAt?: DateTime.Utc } = {},
      ) =>
        scoped((transaction, native) =>
          Effect.gen(function* admitMembership() {
            const [reserved] = yield* transaction.invoke(reserve, [
              routeIds[routeCode],
              digest(seed),
              issuer,
              namespace,
              [profile],
            ]);
            if (reserved === undefined) {
              return yield* Effect.die('A reservation returns one order');
            }
            const pinned = membershipEffect(
              routeCode,
              profile,
              seed,
              options.statedAt === undefined ? reserved.effective_at : DateTime.formatIso(options.statedAt),
              reserved.source_order,
            );
            const jobId = yield* insertJob(native, routeCode, options.jobDigest ?? digest(seed), [pinned]);
            const [recorded] = yield* transaction.invoke(record, [jobId]);
            return {
              effectId: pinned.effectId,
              effectiveAt: reserved.effective_at,
              jobId,
              order: reserved.source_order,
              recorded,
            };
          }),
        );
      interface Admitted {
        readonly effectId: string;
        readonly jobId: string;
      }
      /** What the claim of a worker that implements the membership protocol makes of an effect. */
      const claimMode = (admitted: Admitted) =>
        scoped((transaction) =>
          transaction.invoke(claim, [admitted.jobId, admitted.effectId, crypto.randomUUID(), 1]),
        ).pipe(Effect.map(([row]) => row?.mode));
      /** What the claim of a worker from before the ledger makes of it. */
      const legacyClaimMode = (admitted: Admitted) =>
        scoped((transaction) =>
          transaction.invoke(legacyClaim, [admitted.jobId, admitted.effectId, crypto.randomUUID()]),
        ).pipe(Effect.map(([row]) => row?.mode));
      const saved = (effectId: string) =>
        admin
          .select({ outcome: symmyJobEffects.outcome, state: symmyJobEffects.state })
          .from(symmyJobEffects)
          .where(and(eq(symmyJobEffects.tenantId, tenantId), eq(symmyJobEffects.effectId, effectId)))
          .pipe(Effect.map(([row]) => ({ state: row?.state, status: row?.outcome?.status })));
      /** Moves an effect as a worker would: its owner call uncertain, or settled by the owner's answer. */
      const setState = Effect.fn('MembershipOrderFixture.setState')(function* setState(
        effectId: string,
        state: 'indeterminate' | 'settled',
      ) {
        return yield* admin
          .update(symmyJobEffects)
          .set({
            claimToken: null,
            leaseUntil: null,
            outcome:
              state === 'settled'
                ? Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
                    effectId,
                    owner: 'commerce.customer-context',
                    status: 'accepted_change',
                  })
                : null,
            state,
          })
          .where(and(eq(symmyJobEffects.tenantId, tenantId), eq(symmyJobEffects.effectId, effectId)));
      });

      // Exercise the real journaled upgrade with live-shaped pre-upgrade history, not an already-migrated database.
      // It must neither import a denied future assertion nor infer accepted history from retained intent alone.
      const retained: { readonly effectId: string; readonly jobId: string }[] = [];
      for (const [seed, state, status, effectiveAt] of [
        ['a0', 'settled', 'accepted_change', '2026-11-20T00:00:00.000Z'],
        ['b0', 'settled', 'denied', '2099-01-01T00:00:00.000Z'],
        // An uncertain owner call has no outcome yet.
        ['c0', 'indeterminate', null, '2026-11-20T00:00:00.000Z'],
        ['d0', 'settled', 'accepted_change', '2026-11-20T00:00:00.000Z'],
      ] as const) {
        const pinned = membershipEffect('internal', profileId, seed, effectiveAt, 900, internalNamespace);
        const jobId = yield* scoped((_transaction, native) =>
          insertJob(native, 'internal', digest(seed), [pinned], internalContract),
        );
        yield* admin
          .update(symmyJobEffects)
          .set({
            outcome:
              status === null
                ? null
                : Schema.decodeUnknownSync(SymmyEffectOutcomeSchema)({
                    effectId: pinned.effectId,
                    owner: 'commerce.customer-context',
                    status,
                  }),
            state,
          })
          .where(eq(symmyJobEffects.effectId, pinned.effectId));
        retained.push({ effectId: pinned.effectId, jobId });
      }
      // Keep the tombstoned payload shape as the old erasure routines produce it. This tests migration preservation,
      // not signed erasure authorization (which belongs to the independent native lifecycle proof).
      const erased = retained.at(3);
      assert.isDefined(erased);
      yield* admin
        .update(symmyJobEffects)
        .set({
          effect: sql`symmy_integration.erase_symmy_effect_payload(effect)`,
          effectKey: `erased.${erased.effectId}`,
        })
        .where(eq(symmyJobEffects.effectId, erased.effectId));
      yield* admin
        .update(symmyImportJobs)
        .set({
          executionPlan: sql`symmy_integration.erase_symmy_plan_payload(execution_plan)`,
          fixtureId: 'ERASED',
        })
        .where(eq(symmyImportJobs.jobId, erased.jobId));

      // Literal pre-cutover demo identity at 16bd33dd4c: its caller contract is INTERNAL_C14, not the new enrollment
      // marker. Seed that historical request independently of the new store's encoder, then replay after upgrade.
      const legacyKey = 'ERP-BEFORE-CUTOVER-KEY';
      const legacyRows = Schema.decodeUnknownSync(SymmyGroupCustomerRowsSchema)([{ customerId: 'ERP-BEFORE-CUTOVER' }]);
      const legacyKeyDigest = createHash('sha256').update(legacyKey).digest('hex');
      const legacyIntentDigest = createHash('sha256')
        .update(
          JSON.stringify([
            'customerGroupCustomersBatch',
            'internal',
            'INTERNAL_C14',
            '[{"customerId":"ERP-BEFORE-CUTOVER"}]',
          ]),
        )
        .digest('hex');
      const legacyEffect = membershipEffect(
        'internal',
        profileId,
        'e0',
        '2026-11-20T00:00:00.000Z',
        901,
        internalNamespace,
      );
      const legacyJobId = yield* scoped((_transaction, native) =>
        insertJob(native, 'internal', legacyKeyDigest, [legacyEffect], internalContract),
      );
      yield* admin
        .update(symmyImportJobs)
        .set({ intentDigest: legacyIntentDigest })
        .where(eq(symmyImportJobs.jobId, legacyJobId));
      // Every stored value stays as it was, and a column the upgrade adds is empty: the job is no part of a request,
      // refused nothing and names no request body, and no effect was sent in a bulk owner call. The empty columns are
      // left out, so both sides compare.
      const retainedRows = admin
        .select(storedFacts('job_effects'))
        .from(symmyJobEffects)
        .where(eq(symmyJobEffects.tenantId, tenantId))
        .orderBy(symmyJobEffects.effectId);
      const retainedJobs = admin
        .select(storedFacts('import_jobs'))
        .from(symmyImportJobs)
        .where(eq(symmyImportJobs.tenantId, tenantId))
        .orderBy(symmyImportJobs.jobId);
      const beforeJobs = yield* retainedJobs;
      expect(beforeJobs).toHaveLength(5);
      const beforeUpgrade = yield* retainedRows;
      expect(beforeUpgrade).toHaveLength(5);
      yield* migrateOwner('@app/symmy-integration');
      expect(yield* retainedRows).toEqual(beforeUpgrade);
      expect(yield* admin.select().from(symmyMembershipSourceOrders)).toEqual([]);
      // Re-running the same deployment migrator is an exact no-op, including its journal receipt.
      yield* migrateOwner('@app/symmy-integration');
      expect(yield* retainedRows).toEqual(beforeUpgrade);
      expect(yield* admin.select().from(symmyMembershipSourceOrders)).toEqual([]);
      expect(yield* retainedJobs).toEqual(beforeJobs);
      const replayLegacy = (rows = legacyRows) =>
        scoped((transaction) =>
          symmyJobStoreFactory(transaction, scope).pipe(
            Effect.flatMap((store) =>
              store.admit({
                code: 'internal',
                groupCustomers: rows,
                idempotencyKey: legacyKey,
                routeKey: 'customerGroupCustomersBatch',
              }),
            ),
          ),
        );
      expect(yield* replayLegacy()).toMatchObject({ executionReady: true, inserted: false, jobId: legacyJobId });
      const changedReplay = yield* replayLegacy(
        Schema.decodeUnknownSync(SymmyGroupCustomerRowsSchema)([{ customerId: 'ERP-DIFFERENT-CUSTOMER' }]),
      ).pipe(Effect.flip);
      expect(changedReplay).toMatchObject({ code: 'idempotency_conflict' });
      expect(yield* retainedRows).toEqual(beforeUpgrade);
      expect(yield* retainedJobs).toEqual(beforeJobs);
      expect(yield* admin.select().from(symmyMembershipSourceOrders)).toEqual([]);

      yield* admin.insert(symmyJobRoutes).values(
        Object.entries(routeIds)
          .filter(([routeCode]) => routeCode !== 'internal')
          .map(([routeCode, routeId]) =>
            routeCode === 'internal'
              ? routeRow(routeCode, routeId, [internalContract], internalNamespace)
              : routeRow(routeCode, routeId, [erpContract], namespace),
          ),
      );
      // The reserved namespace belongs to ERP membership routes alone, and such a route enrolls nothing else.
      for (const [routeCode, refused] of Object.entries({
        'mixed-contracts': routeRow('mixed-contracts', crypto.randomUUID(), [internalContract, erpContract], namespace),
        'no-company': routeRow('no-company', crypto.randomUUID(), [erpContract], namespace, null),
        'other-contract': routeRow('other-contract', crypto.randomUUID(), [internalContract], namespace),
        'other-namespace': routeRow('other-namespace', crypto.randomUUID(), [erpContract], internalNamespace),
      })) {
        const failure = yield* admin.insert(symmyJobRoutes).values(refused).pipe(Effect.flip);
        expect(postgresCodeOf(failure), routeCode).toBe('23514');
      }
      const reenrolled = yield* admin
        .update(symmyJobRoutes)
        .set({ fixtureIds: [internalContract, erpContract] })
        .where(and(eq(symmyJobRoutes.tenantId, tenantId), eq(symmyJobRoutes.routeId, routeIds.retail)))
        .pipe(Effect.flip);
      expect(postgresCodeOf(reenrolled)).toBe('23514');

      // A pre-upgrade uncertain owner call is still recovered, not silently changed into an ERP reservation.
      const retainedUncertain = retained.at(2);
      assert.isDefined(retainedUncertain);
      expect(yield* legacyClaimMode(retainedUncertain)).toBe('recover');

      // Two assignments of one profile to two groups, admitted concurrently, take distinct orders of one lineage.
      const [wholesale, retail] = yield* Effect.all(
        [admit('wholesale', profileId, 'a'), admit('retail', profileId, 'b')],
        { concurrency: 2 },
      );
      expect(new Set([wholesale.order, retail.order])).toEqual(new Set([1, 2]));
      expect([wholesale.recorded?.recorded, retail.recorded?.recorded]).toEqual([1, 1]);
      const [first, second] = wholesale.order < retail.order ? [wholesale, retail] : [retail, wholesale];
      expect(second.effectiveAt >= first.effectiveAt).toBe(true);

      // An admission that loses its job (a lost same-key race or any rollback) consumes no order, and a reservation
      // no job of its admission takes cannot commit at all: the ledger holds no order without its effect.
      const lost = yield* scoped((transaction) =>
        transaction
          .invoke(reserve, [routeIds.wholesale, digest('c'), issuer, namespace, [profileId]])
          .pipe(Effect.andThen(Effect.fail(new FixtureRollback()))),
      ).pipe(Effect.flip);
      expect(Schema.is(FixtureRollback)(lost)).toBe(true);
      const unbound = yield* scoped((transaction) =>
        transaction.invoke(reserve, [routeIds.wholesale, digest('c'), issuer, namespace, [profileId]]),
      ).pipe(Effect.flip);
      expect(postgresCodeOf(unbound)).toBe('55000');
      // The upper-case spelling of the profile is the same lineage: its order follows the two recorded ones.
      const third = yield* admit('wholesale', profileId.toUpperCase(), 'c');
      expect(third.order).toBe(3);

      // A job records only orders its own admission reserved, at the time that reservation issued. A job admitted
      // under another idempotency digest than the reservation's, or one stating another time, is refused, and its
      // whole admission with it: no order is consumed.
      const unreserved = yield* admit('retail', profileId, '1', { jobDigest: digest('2') }).pipe(Effect.flip);
      expect(sqlStateOf(unreserved)).toBe('42501');
      const otherTime = yield* admit('retail', profileId, '3', {
        statedAt: DateTime.makeUnsafe('2020-01-01T00:00:00.000Z'),
      }).pipe(Effect.flip);
      expect(sqlStateOf(otherTime)).toBe('42501');
      const fourth = yield* admit('retail', profileId, '4');
      expect(fourth.order).toBe(4);
      expect(fourth.effectiveAt >= third.effectiveAt).toBe(true);

      // Only an ERP membership route reserves, and only for the source it enrolls.
      for (const [routeId, sourceNamespace] of [
        [routeIds.retail, 'erp-membership-v1:another'],
        [routeIds.retail, internalNamespace],
        [routeIds.internal, namespace],
        [routeIds.internal, internalNamespace],
      ] as const) {
        const refused = yield* scoped((transaction) =>
          transaction.invoke(reserve, [routeId, digest('5'), issuer, sourceNamespace, [profileId]]),
        ).pipe(Effect.flip);
        expect(sqlStateOf(refused), sourceNamespace).toBe('42501');
      }

      // Delivery is sequenced in the claim itself: a later order is handed to no worker until every earlier order of
      // its lineage is settled. A worker from before the ledger states no protocol and is handed none of them.
      expect(yield* claimMode(second)).toBe('waiting');
      expect(yield* legacyClaimMode(first)).toBe('blocked');
      expect(yield* saved(first.effectId)).toMatchObject({ state: 'planned' });
      expect(yield* claimMode(first)).toBe('execute');
      // The first is with the owner, then uncertain after a restart: the second still waits for it.
      expect(yield* claimMode(second)).toBe('waiting');
      yield* setState(first.effectId, 'indeterminate');
      expect(yield* claimMode(second)).toBe('waiting');
      yield* setState(first.effectId, 'settled');
      expect(yield* claimMode(second)).toBe('execute');
      expect(yield* claimMode(third)).toBe('waiting');
      yield* setState(second.effectId, 'settled');

      const purgeProfile = crypto.randomUUID();
      const erasedOrder = yield* admit('retail', purgeProfile, '51');
      const following = yield* admit('retail', purgeProfile, '52');
      const staleToken = crypto.randomUUID();
      const [oldClaim] = yield* scoped((tx) =>
        tx.invoke(claim, [erasedOrder.jobId, erasedOrder.effectId, staleToken, 1]),
      );
      assert.isDefined(oldClaim);
      expect(oldClaim.mode).toBe('execute');
      yield* admin
        .update(symmyJobEffects)
        .set({ leaseUntil: new Date(0) })
        .where(eq(symmyJobEffects.effectId, erasedOrder.effectId));
      expect(yield* claimMode(following)).toBe('waiting');
      const policy = Schema.decodeUnknownSync(SymmyJobRetentionPolicySchema)({
        governanceLegalEntityId: legalEntityId,
        policyId: 'ledger-retention',
        retentionMs: 1,
        revision: '1',
        routeId: routeIds.retail,
        targetLegalEntityId: legalEntityId,
        tenantId,
      });
      expect(
        yield* scoped((tx) =>
          symmyJobRetentionStore(tx).purge({
            authority: {
              authorityReceiptRef: 'approved',
              authorityRevision: '1',
              contentScopeRef: symmyJobIntentContentRef(erasedOrder.jobId),
              resourceRef: symmyJobResourceRef(erasedOrder.jobId),
              status: 'CURRENT_APPROVED',
            },
            jobId: erasedOrder.jobId,
            policy,
          }),
        ),
      ).toBe('PURGED');
      expect(yield* saved(erasedOrder.effectId)).toEqual({ state: 'settled', status: 'denied' });
      const late = yield* scoped((tx) =>
        symmyJobExecutionStore(tx).recordOwnerRequest(
          erasedOrder.jobId,
          erasedOrder.effectId,
          staleToken,
          oldClaim.version,
          { authContextRef: 'expired-delivery', executorPrincipalId: principalId, requestHash: digest('51') },
        ),
      ).pipe(Effect.result);
      expect(Result.isFailure(late)).toBe(true);
      expect(yield* claimMode(following)).toBe('execute');

      // Another profile is another lineage and never waits for this one.
      const other = yield* admit('retail', crypto.randomUUID(), 'd');
      expect(other.order).toBe(1);
      expect(yield* claimMode(other)).toBe('execute');

      // Admissions of overlapping customers, eight at once, each naming them in another order and every other one made by
      // the release before the set-based reservation: none deadlocks, and the orders of each customer have no gap.
      const shared = Array.from({ length: 12 }, () => crypto.randomUUID());
      const admitOverlapping = Effect.fn('MembershipOrderFixture.admitOverlapping')(function* overlapping(
        index: number,
      ) {
        const seed = (0xf_00 + index).toString(16);
        const named = customersOf(shared, index);
        yield* scoped((transaction, native) =>
          Effect.gen(function* admitNamed() {
            const orders = yield* reserveAs(
              index % 2 === 0 ? 'this release' : 'the release before',
              transaction,
              named,
              [routeIds.retail, digest(seed), issuer, namespace],
            );
            const pins: ReturnType<typeof membershipEffect>[] = [];
            for (const { effective_at: at, profile, source_order: order } of orders) {
              pins.push(membershipEffect('retail', profile, seed, at, order));
            }
            const jobId = yield* insertJob(native, 'retail', digest(seed), pins);
            expect(yield* transaction.invoke(record, [jobId])).toEqual([{ recorded: named.length }]);
          }),
        );
        return named;
      });
      const admitted = (yield* Effect.forEach(Array.from({ length: 24 }).keys(), admitOverlapping, {
        concurrency: 8,
      })).flat();
      const ledger = yield* admin.execute<{ readonly orders: readonly number[]; readonly profile: string }>(
        sql`select e.effect #>> '{intent,payload,profile,profileRef,resourceId}' as profile,
            array_agg(o.source_order order by o.effective_at, o.source_order) as orders
          from symmy_integration.membership_source_orders o
          join symmy_integration.job_effects e on e.tenant_id = o.tenant_id and e.effect_id = o.effect_id
          where e.tenant_id = ${tenantId}::uuid group by 1`,
        'objects',
      );
      for (const profile of shared) {
        const count = admitted.filter((named) => named === profile).length;
        expect(ledger.find((lineage) => lineage.profile === profile)?.orders).toEqual(
          Array.from({ length: count }, (_, index) => index + 1),
        );
      }

      // Publishing a changed route permanently fences and settles its unsent predecessor immediately,
      // releasing the later order without requiring a worker to claim the refused predecessor first.
      const wholesaleRevision = (routeRevision: string) =>
        admin
          .update(symmyJobRoutes)
          .set({ routeRevision })
          .where(and(eq(symmyJobRoutes.tenantId, tenantId), eq(symmyJobRoutes.routeId, routeIds.wholesale)));
      yield* wholesaleRevision('route-2');
      expect(yield* saved(third.effectId)).toEqual({ state: 'settled', status: 'denied' });
      expect(yield* claimMode(fourth)).toBe('execute');
      expect(yield* claimMode(third)).toBe('settled');
      // The route returns: the refused order stays refused, so it can never reach the owner after the later one.
      yield* wholesaleRevision('route-1');
      expect(yield* claimMode(third)).toBe('settled');
      expect(yield* saved(third.effectId)).toEqual({ state: 'settled', status: 'denied' });
      expect(yield* saved(fourth.effectId)).toMatchObject({ state: 'attempting' });

      // An earlier order that stays uncertain holds its lineage: a later one waits a bounded time from the first claim
      // that found it waiting and is then refused unresolved. The uncertain owner call is neither repeated nor dropped.
      const heldProfile = crypto.randomUUID();
      const uncertain = yield* admit('outlet', heldProfile, '11');
      const waiting = yield* admit('retail', heldProfile, '12');
      expect(yield* claimMode(uncertain)).toBe('execute');
      yield* setState(uncertain.effectId, 'indeterminate');
      const waitingSince = admin
        .select({ waitingSince: symmyMembershipSourceOrders.waitingSince })
        .from(symmyMembershipSourceOrders)
        .where(
          and(
            eq(symmyMembershipSourceOrders.tenantId, tenantId),
            eq(symmyMembershipSourceOrders.effectId, waiting.effectId),
          ),
        )
        .pipe(Effect.map(([row]) => row?.waitingSince ?? null));
      expect(yield* waitingSince).toBeNull();
      expect(yield* claimMode(waiting)).toBe('waiting');
      const since = yield* waitingSince;
      expect(since).not.toBeNull();
      // A second look keeps the first moment: a worker outage does not extend the wait.
      expect(yield* claimMode(waiting)).toBe('waiting');
      expect(yield* waitingSince).toEqual(since);
      yield* admin
        .update(symmyMembershipSourceOrders)
        .set({ waitingSince: DateTime.toDate(DateTime.makeUnsafe('2000-01-01T00:00:00.000Z')) })
        .where(
          and(
            eq(symmyMembershipSourceOrders.tenantId, tenantId),
            eq(symmyMembershipSourceOrders.effectId, waiting.effectId),
          ),
        );
      expect(yield* claimMode(waiting)).toBe('settled');
      expect(yield* saved(waiting.effectId)).toEqual({ state: 'settled', status: 'unresolved' });
      expect(yield* saved(uncertain.effectId)).toMatchObject({ state: 'indeterminate' });
      // The lineage stays ordered behind the uncertain call until its recovery settles it.
      const next = yield* admit('wholesale', heldProfile, '13');
      expect(next.order).toBe(3);
      expect(yield* claimMode(next)).toBe('waiting');
      expect(yield* claimMode(uncertain)).toBe('recover');
      yield* setState(uncertain.effectId, 'settled');
      expect(yield* claimMode(next)).toBe('execute');

      // The routines serve the company the transaction is scoped to only, never another company of the tenant.
      const otherCompany = crypto.randomUUID();
      const foreignReservation = yield* scoped((transaction) =>
        transaction.invoke(reserveForCompany, [
          otherCompany,
          routeIds.wholesale,
          digest('16'),
          issuer,
          namespace,
          [heldProfile],
        ]),
      ).pipe(Effect.flip);
      expect(sqlStateOf(foreignReservation)).toBe('42501');
      const foreignRecord = yield* inScope(
        connections.runtime.connectionString,
        makeScope(tenantId, principalId, otherCompany),
        (transaction) => transaction.invoke(record, [next.jobId]),
      ).pipe(Effect.flip);
      expect(sqlStateOf(foreignRecord)).toBe('42501');

      // A binary from before the ledger pins a membership of the reserved namespace without a reservation: it cannot
      // commit, under either contract.
      for (const [seed, fixtureId] of [
        ['17', erpContract],
        ['18', internalContract],
      ] as const) {
        const unordered = membershipEffect('retail', crypto.randomUUID(), seed, '2026-11-20T00:00:00.000Z', 1);
        const rejected = yield* scoped((_transaction, native) =>
          insertJob(native, 'retail', digest(seed), [unordered], fixtureId),
        ).pipe(Effect.flip);
        expect(postgresCodeOf(rejected), fixtureId).toBe('55000');
        expect(
          yield* admin
            .select({ jobId: symmyImportJobs.jobId })
            .from(symmyImportJobs)
            .where(and(eq(symmyImportJobs.tenantId, tenantId), eq(symmyImportJobs.idempotencyDigest, digest(seed)))),
        ).toEqual([]);
      }

      // A membership its caller orders itself, of a source outside the reserved namespaces, is not the ledger's: it
      // is admitted with the order it states, holds no ledger row and is claimed exactly as before, by any worker.
      const callerOrdered = membershipEffect(
        'internal',
        profileId,
        '19',
        '2026-11-20T00:00:00.000Z',
        7,
        internalNamespace,
      );
      const callerJob = yield* scoped((_transaction, native) =>
        insertJob(native, 'internal', digest('19'), [callerOrdered], internalContract),
      );
      expect(
        yield* admin
          .select({ effectId: symmyMembershipSourceOrders.effectId })
          .from(symmyMembershipSourceOrders)
          .where(
            and(
              eq(symmyMembershipSourceOrders.tenantId, tenantId),
              eq(symmyMembershipSourceOrders.effectId, callerOrdered.effectId),
            ),
          ),
      ).toEqual([]);
      expect(yield* legacyClaimMode({ effectId: callerOrdered.effectId, jobId: callerJob })).toBe('execute');
    }).pipe(
      Effect.scoped,
      Effect.provide(
        NodeChildProcessSpawner.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(Reactivity.layer),
        ),
      ),
    ),
  // The fresh database runs Commerce, the Symmy journal prefix, the upgrade and a no-op replay.
  120_000,
);
