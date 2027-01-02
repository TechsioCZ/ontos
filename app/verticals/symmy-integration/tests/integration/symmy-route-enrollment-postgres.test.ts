import { TrustedPrincipalContextSchema, findPostgresFailure, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import {
  Layer,
  Array as EffectArray,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Option,
  Order,
  Redacted,
  Result,
  Schema,
} from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { sql } from 'drizzle-orm';

import { grantSymmyExecutorWorkloads, lockSymmyExecutorWorkloads } from '../../src/ops/symmy-executor-workloads.ts';
import { prepareSymmyVariantGtinFeature } from '../../src/ops/symmy-variant-gtin-feature.ts';
import { variantGtinContractsFixture, variantGtinRouteFixture } from '../support/variant-gtin-route.fixture.ts';
import { SYMMY_JOB_KEY } from '../../src/ops/symmy-route-bindings.ts';
import type { SymmyRequiredBinding } from '../../src/ops/symmy-route-bindings.ts';
import { SymmyRouteEnrollmentRefused } from '../../src/ops/symmy-route-enrollment-refused.ts';
import { SymmyRouteEnrollmentUnavailable } from '../../src/ops/symmy-route-enrollment-unavailable.ts';
import {
  applySymmyRouteEnrollment,
  deactivateSymmyRoute,
  enableSymmyVariantGtinFeature,
} from '../../src/ops/symmy-route-enrollment-store.ts';
import type {
  SymmyExecutorWorkloadGrantor,
  SymmyRouteEnrollmentAttribution,
} from '../../src/ops/symmy-route-enrollment-store.ts';
import { symmyIntegrationRelations } from '../../src/db/schema.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { confirmGtinOperation } from '../../src/persistence/symmy-product-plan.ts';
import {
  SymmyRouteEnrollmentRequestSchema,
  SymmyRouteReferenceSchema,
  symmyRouteEnrollmentLockKey,
  symmyRouteInventoryOf,
} from '../../src/ops/symmy-route-enrollment.ts';
import type {
  SymmyEnrollmentRouteKey,
  SymmyRouteChange,
  SymmyRouteReference,
} from '../../src/ops/symmy-route-enrollment.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const identityEnrollment = defineDatabaseIdentityEnrollment([]);

const admitWorkload = 'integration.symmy-admit';
const importWorkload = 'commerce.catalog.symmy-product-import';
const priceWriteWorkload = 'commerce.pricing.source-write';
const catalogModule = 'commerce.catalog';
const digest = (seed: string) => seed.repeat(64).slice(0, 64);

const GateSchema = Schema.Tuple([
  Schema.Struct({ active: Schema.Boolean, epoch: Schema.String, revision: Schema.String }),
]);
const ActiveSchema = Schema.Tuple([Schema.Struct({ active: Schema.Boolean })]);
const RouteSchema = Schema.Array(
  Schema.Struct({ change_token: Schema.Number, mapping_version: Schema.String, route_revision: Schema.String }),
);
const RecordSchema = Schema.Array(
  Schema.Struct({
    change: Schema.String,
    change_token: Schema.Number,
    database_session_user: Schema.String,
    previous_change_token: Schema.OptionFromNullOr(Schema.Number),
    previous_revision: Schema.OptionFromNullOr(Schema.String),
    reason: Schema.String,
    route_revision: Schema.String,
    stated_operator_ref: Schema.String,
  }),
);
const SessionUserSchema = Schema.Tuple([Schema.Struct({ user: Schema.String })]);
const TokenSchema = Schema.Tuple([Schema.Struct({ change_token: Schema.Number })]);
const WaitingSchema = Schema.Tuple([Schema.Struct({ waiting: Schema.Number })]);

/**
 * The bindings of a products route that creates products, as derived: only the job admission runs in the route's
 * company, as Catalog's calls are published without one and the job worker runs tenant-only.
 */
const bindings: readonly SymmyRequiredBinding[] = [
  { companyScoped: true, identity: 'integration', purpose: 'job admission', workloads: [admitWorkload] },
  {
    companyScoped: false,
    identity: 'integration',
    purpose: 'commerce.catalog.create-product@2',
    workloads: [importWorkload],
  },
  {
    companyScoped: false,
    identity: 'executor',
    purpose: 'commerce.catalog.create-product@2',
    workloads: [importWorkload],
  },
  { companyScoped: false, identity: 'executor', purpose: 'Symmy job execution', workloads: [SYMMY_JOB_KEY] },
];
const attribution = {
  operatorRef: 'operator:route-enrollment-test',
  reason: 'Enroll the products route for the import',
};
const enroll: SymmyRouteChange = { kind: 'enroll' };

/**
 * The executor grants `integration.symmy.manage-symmy-routes` makes, or none: without them the fixture's bindings alone
 * decide, so each refusal is checked as such.
 */
const executorGrantor =
  (
    enabled: boolean,
    ...[executor, scope, stated]: readonly [
      Parameters<typeof grantSymmyExecutorWorkloads>[0],
      OperationalScope,
      SymmyRouteEnrollmentAttribution,
    ]
  ): SymmyExecutorWorkloadGrantor =>
  (needed) =>
    enabled ? grantSymmyExecutorWorkloads(executor, { ...needed, attribution: stated, scope }) : Effect.succeed([]);
const recordingFeatureGrantor =
  (calls: (readonly SymmyRequiredBinding[])[], grantor: SymmyExecutorWorkloadGrantor): SymmyExecutorWorkloadGrantor =>
  (needed) =>
    Effect.sync(() => {
      calls.push([...needed.bindings]);
    }).pipe(Effect.andThen(grantor(needed)));
const replaceAt = (expectedChangeToken: number) => ({ expectedChangeToken, kind: 'replace' }) as const;
const deactivateAt = (expectedChangeToken: number): SymmyRouteChange => ({ expectedChangeToken, kind: 'deactivate' });
/** The change token a receipt reports, which a receipt of a stored route always carries. */
const tokenOf = (receipt: { readonly changeToken?: number }) =>
  Option.getOrThrow(Option.fromUndefinedOr(receipt.changeToken));
const refusals = <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
  Effect.flip(attempt).pipe(
    Effect.map((failure) => (Schema.is(SymmyRouteEnrollmentRefused)(failure) ? failure.refusals : [])),
  );
/** The Postgres code a statement is refused with. */
const refusedWith = <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
  Effect.flip(attempt).pipe(Effect.map((failure) => Option.getOrUndefined(findPostgresFailure(failure))?.code));
/** An enrollment outcome, or the refusal codes that ended it. */
const outcomeOf = <A extends { readonly outcome: string }, E>(result: Result.Result<A, E>) =>
  Result.match(result, {
    onFailure: (failure) =>
      Schema.is(SymmyRouteEnrollmentRefused)(failure)
        ? failure.refusals.map(({ code }) => code).join(',')
        : 'unavailable',
    onSuccess: ({ outcome }) => outcome,
  });

/**
 * A fresh Tenant with two active companies, three Symmy integration principals with an active API-key binding (one of
 * them registered for no company), one whose API-key binding is disabled, and the one system worker. Every binding a
 * call runs under in the first company is registered for it, as Core's registration writer stores it (D6); the route
 * principal's import binding is registered for the other company, so its direct calls are admitted there too.
 */
const makeFixture = Effect.fn('SymmyRouteEnrollmentPostgres.fixture')(function* makeFixture() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const reactivity = yield* Reactivity.make;
  const admin = yield* PgClient.make({ url: Redacted.make(connections.admin.connectionString) }).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
  );
  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  const otherLegalEntityId = crypto.randomUUID();
  const integrationId = crypto.randomUUID();
  const otherIntegrationId = crypto.randomUUID();
  const disabledBindingIntegrationId = crypto.randomUUID();
  const unregisteredIntegrationId = crypto.randomUUID();
  const systemId = crypto.randomUUID();
  const slug = `route-enrollment-${tenantId}`;
  yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale) values(${tenantId},'Route enrollment fixture',${slug},'active','en')`;
  for (const [company, registration] of [
    [legalEntityId, 'ROUTE-ENROLLMENT'],
    [otherLegalEntityId, 'ROUTE-ENROLLMENT-OTHER'],
  ] as const) {
    yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status) values(${company},${tenantId},'Route enrollment company','CZ',${registration},'active')`;
  }
  for (const [principalId, keyStatus] of [
    [integrationId, 'active'],
    [otherIntegrationId, 'active'],
    [disabledBindingIntegrationId, 'disabled'],
    [unregisteredIntegrationId, 'active'],
  ] as const) {
    yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name) values(${principalId},${tenantId},'integration','active','Symmy integration')`;
    // The API-key binding the Shell resolves an x-api-key to; a disabled one authenticates no request.
    yield* admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
      values(${crypto.randomUUID()},${tenantId},${principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','api_key',${crypto.randomUUID()},${keyStatus})`;
  }
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key) values(${systemId},${tenantId},'system','active','Symmy worker',${SYMMY_JOB_KEY})`;
  for (const moduleKey of [catalogModule, 'integration.symmy']) {
    yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},${moduleKey},'active')`;
  }
  /** One active workload binding, as Core's binding writer stores it. */
  const bind = (principalId: string, workloadKey: string) =>
    Effect.gen(function* bindWorkload() {
      const bindingId = crypto.randomUUID();
      yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status) values(${bindingId},${crypto.randomUUID()},${tenantId},${principalId},${workloadKey},'active')`;
      return bindingId;
    });
  /** One active company registration of a binding, as Core's registration writer stores it (D6). */
  const register = (bindingId: string, company: string) =>
    admin`insert into core.access_workload_company_bindings(company_binding_id,incarnation,tenant_id,workload_binding_id,legal_entity_id,status)
      values(${crypto.randomUUID()},${crypto.randomUUID()},${tenantId},${bindingId},${company},'active')`;
  /** Ends the live registration of a binding, as Core revokes it: a revoked one is never reopened. */
  const revokeRegistration = (bindingId: string) =>
    admin`update core.access_workload_company_bindings set status='revoked', revoked_at=now()
      where tenant_id=${tenantId} and workload_binding_id=${bindingId} and status='active'`;
  /** Ends a binding, as Core revokes it; its registration counts no longer. */
  const revokeBinding = (bindingId: string) =>
    admin`update core.access_workload_bindings set status='revoked', revoked_at=now() where tenant_id=${tenantId} and binding_id=${bindingId}`;
  const bindingIds = new Map<string, string>();
  for (const [principalId, workloadKey, company] of [
    [integrationId, admitWorkload, legalEntityId],
    [integrationId, importWorkload, otherLegalEntityId],
    [otherIntegrationId, admitWorkload, legalEntityId],
    [otherIntegrationId, importWorkload, undefined],
    [disabledBindingIntegrationId, admitWorkload, legalEntityId],
    [disabledBindingIntegrationId, importWorkload, undefined],
    [unregisteredIntegrationId, admitWorkload, undefined],
    [unregisteredIntegrationId, importWorkload, undefined],
    [systemId, importWorkload, undefined],
    [systemId, priceWriteWorkload, legalEntityId],
    [systemId, SYMMY_JOB_KEY, undefined],
  ] as const) {
    const bindingId = yield* bind(principalId, workloadKey);
    bindingIds.set(`${principalId} ${workloadKey}`, bindingId);
    if (company !== undefined) {
      yield* register(bindingId, company);
    }
  }
  /** The binding the fixture wrote for a principal and workload. */
  const bindingOf = (principalId: string, workloadKey: string) => {
    const bindingId = bindingIds.get(`${principalId} ${workloadKey}`);
    return bindingId === undefined
      ? Effect.die(`The fixture binds ${principalId} to ${workloadKey}`)
      : Effect.succeed(bindingId);
  };
  // The append-only enrollment records of this Tenant stay; nothing references them.
  yield* Effect.addFinalizer(() =>
    Effect.all(
      [
        admin`delete from symmy_integration.job_retention_tombstones where tenant_id=${tenantId}`,
        admin`delete from symmy_integration.job_effects where tenant_id=${tenantId}`,
        admin`delete from symmy_integration.import_jobs where tenant_id=${tenantId}`,
        admin`delete from symmy_integration.sync_admissions where tenant_id=${tenantId}`,
        admin`delete from symmy_integration.route_retention_policies where tenant_id=${tenantId}`,
        admin`delete from symmy_integration.route_price_read_sources where tenant_id=${tenantId}`,
        admin`delete from symmy_integration.job_routes where tenant_id=${tenantId}`,
      ],
      { concurrency: 1 },
    ).pipe(Effect.orDie),
  );
  const request = (
    routeKey: Extract<SymmyEnrollmentRouteKey, 'adminProducts' | 'productsBatch'>,
    changes: {
      readonly legalEntityId?: string;
      readonly mappingVersion?: string;
      readonly principalId?: string;
      readonly routeId: string;
      readonly routeRevision?: string;
      readonly sourceRouteId?: string;
    },
  ) => {
    const configuration = {
      items: [
        {
          effects: [
            {
              effectKey: 'product',
              operation:
                routeKey === 'productsBatch'
                  ? { entrypointKey: 'commerce.catalog.create-product', moduleId: catalogModule, schemaVersion: '2' }
                  : {
                      entrypointKey: 'commerce.catalog.api.catalog-source-product-page',
                      moduleId: catalogModule,
                      schemaVersion: '1',
                    },
            },
          ],
          itemKey: 'product',
          source: {
            entityKind: 'PRODUCT',
            issuerId: 'AKROS_SYMMY',
            sourceNamespace: 'AKROS',
            sourceRecordId: 'product',
          },
        },
      ],
    };
    if (changes.sourceRouteId !== undefined) {
      Object.assign(configuration, { sourceRouteId: changes.sourceRouteId });
    }
    const route = {
      configuration,
      legalEntityId: changes.legalEntityId ?? legalEntityId,
      mappingVersion: changes.mappingVersion ?? 'map-v1',
      principalId: changes.principalId ?? integrationId,
      routeId: changes.routeId,
      routeKey,
      routeRevision: changes.routeRevision ?? 'route-v1',
      tenantId,
    };
    // Only the write route pins a lifecycle policy.
    if (routeKey === 'productsBatch') {
      Object.assign(route, { lifecyclePolicy: { policyId: 'akros-symmy-jobs', revision: 'r1' } });
    }
    return Schema.decodeUnknownSync(SymmyRouteEnrollmentRequestSchema)(route);
  };
  // The administrator's Action runs under the runtime role in the Tenant's scope.
  const runtimeClient = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
  );
  const runtimeDatabase = yield* makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(
    Effect.provideService(PgClient.PgClient, runtimeClient),
  );
  const administrator: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: crypto.randomUUID(),
      authContextRef: 'better-auth-session:route-enrollment-test',
      authMethod: 'session',
      principalId: crypto.randomUUID(),
      tenantId,
    })),
    correlationId: 'symmy-route-enrollment-test',
  };
  const run = (input: {
    readonly attribution?: SymmyRouteEnrollmentAttribution;
    readonly change?: SymmyRouteChange;
    /** Grant the Symmy executor what the route needs, as `integration.symmy.manage-symmy-routes` does. */
    readonly executorGrants?: boolean;
    /** A deactivation names the route by its reference alone. */
    readonly request: ReturnType<typeof request> | SymmyRouteReference;
    readonly required?: readonly SymmyRequiredBinding[];
  }) =>
    runtimeDatabase.transaction((transaction) =>
      Effect.gen(function* runEnrollment() {
        const executor = yield* installOperationalScope(transaction, administrator, identityEnrollment);
        const change = input.change ?? enroll;
        const stated = input.attribution ?? attribution;
        if (change.kind === 'deactivate') {
          // The store reads only the reference fields of the enrolled request.
          return yield* deactivateSymmyRoute(executor, {
            attribution: stated,
            expectedChangeToken: change.expectedChangeToken,
            reference: input.request,
          });
        }
        const enrollment = input.request;
        if (!('configuration' in enrollment)) {
          return yield* Effect.die('An enrollment names its configuration');
        }
        const found = symmyRouteInventoryOf(enrollment.routeKey);
        const inventory = yield* Option.isSome(found)
          ? Effect.succeed(found.value)
          : Effect.die(`${enrollment.routeKey} has an inventory`);
        return yield* applySymmyRouteEnrollment(executor, {
          attribution: stated,
          change,
          grantExecutorWorkloads: executorGrantor(input.executorGrants === true, executor, administrator, stated),
          inventory,
          plan: { bindings: input.required ?? bindings, moduleKeys: [catalogModule, 'integration.symmy'] },
          priceReadSource: Option.none(),
          request: enrollment,
          retentionPolicy: Option.none(),
        });
      }),
    );
  const featureGrantCalls: (readonly SymmyRequiredBinding[])[] = [];
  const runFeature = (input: {
    readonly expectedChangeToken: number;
    readonly nextRouteRevision?: string;
    readonly reference: SymmyRouteReference;
  }) =>
    runtimeDatabase.transaction((transaction) =>
      Effect.gen(function* runNativeFeature() {
        const featureScope: OperationalScope = {
          ...administrator,
          legalEntityId: yield* Effect.fromNullishOr(input.reference.legalEntityId),
        };
        const executor = yield* installOperationalScope(transaction, featureScope, identityEnrollment);
        yield* lockSymmyExecutorWorkloads(executor, tenantId);
        return yield* enableSymmyVariantGtinFeature(executor, {
          attribution,
          contracts: variantGtinContractsFixture(),
          expectedChangeToken: input.expectedChangeToken,
          grantExecutorWorkloads: recordingFeatureGrantor(
            featureGrantCalls,
            executorGrantor(true, executor, featureScope, attribution),
          ),
          nextRouteRevision: input.nextRouteRevision ?? 'v6',
          reference: input.reference,
        });
      }),
    );
  const holdAdmission = (input: {
    readonly held: Deferred.Deferred<{ readonly allowed: boolean; readonly pid: number }>;
    readonly release: Deferred.Deferred<boolean>;
    readonly routeId: SymmyRouteReference['routeId'];
    readonly snapshot: unknown;
  }) =>
    runtimeDatabase.transaction((transaction) =>
      Effect.gen(function* holdNativeAdmissionSnapshot() {
        const executor = yield* installOperationalScope(transaction, administrator, identityEnrollment);
        const rows = yield* executor.select({ allowed: sql<boolean>`allowed`, pid: sql<number>`pg_backend_pid()::int` })
          .from(sql`symmy_integration.lock_symmy_enrollment_snapshot(${tenantId}::uuid,
            ${input.routeId}::uuid,
            ${JSON.stringify(input.snapshot)}::jsonb) as snapshot`);
        const [locked] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ allowed: Schema.Boolean, pid: Schema.Int })]),
        )(rows);
        yield* Deferred.succeed(input.held, locked);
        yield* Deferred.await(input.release);
        return locked.allowed;
      }),
    );
  return {
    admin,
    bind,
    bindingOf,
    connections,
    disabledBindingIntegrationId,
    featureGrantCalls,
    holdAdmission,
    integrationId,
    legalEntityId,
    otherIntegrationId,
    otherLegalEntityId,
    reactivity,
    register,
    request,
    revokeBinding,
    revokeRegistration,
    run,
    runFeature,
    runtime: runtimeClient,
    systemId,
    tenantId,
    unregisteredIntegrationId,
  };
});

const NativeFeatureFactsSchema = Schema.Struct({
  auditRecords: Schema.Array(Schema.Unknown),
  audits: Schema.Int,
  bindings: Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({ binding_id: Schema.String, principal_id: Schema.String, workload_key: Schema.String }),
      [Schema.Record(Schema.String, Schema.Json)],
    ),
  ),
  gate: Schema.Struct({ epoch: Schema.String, revision: Schema.String }),
  grants: Schema.Array(Schema.Unknown),
  peers: Schema.Array(Schema.Unknown),
  priceReads: Schema.Array(Schema.Unknown),
  registrations: Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({
        company_binding_id: Schema.String,
        legal_entity_id: Schema.String,
        status: Schema.String,
        tenant_id: Schema.String,
        workload_binding_id: Schema.String,
      }),
      [Schema.Record(Schema.String, Schema.Json)],
    ),
  ),
  retention: Schema.Array(Schema.Unknown),
  route: Schema.StructWithRest(
    Schema.Struct({
      change_token: Schema.Int,
      fixture_ids: Schema.Array(Schema.String),
      fixture_plan: Schema.Json,
      route_revision: Schema.String,
    }),
    [Schema.Record(Schema.String, Schema.Json)],
  ),
});

/** Seed only synthetic preexisting route facts; the feature itself always runs through the scoped runtime writer. */
const makeFeatureFixture = Effect.fn('SymmyVariantGtinPostgres.fixture')(function* makeFeatureFixture(
  options: { readonly compatiblePeer?: boolean } = {},
) {
  const fixture = yield* makeFixture();
  const { admin, integrationId, legalEntityId, systemId, tenantId } = fixture;
  const routeId = crypto.randomUUID();
  const row = variantGtinRouteFixture({ legalEntityId, principalId: integrationId, routeId, tenantId });
  const reference = yield* Schema.decodeUnknownEffect(SymmyRouteReferenceSchema)({
    legalEntityId,
    principalId: integrationId,
    routeId,
    routeKey: 'productsBatch',
    tenantId,
  });
  const prepared = yield* prepareSymmyVariantGtinFeature({
    contracts: variantGtinContractsFixture(),
    current: row,
    expectedChangeToken: row.changeToken,
    nextRouteRevision: 'v6',
    reference,
  });
  for (const moduleKey of prepared.afterPlan.moduleKeys) {
    yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state)
    values(${tenantId},${moduleKey},'active') on conflict(tenant_id,module_key) do nothing`;
  }
  const prerequisites = [
    ...prepared.beforePlan.bindings,
    ...prepared.afterPlan.bindings.filter((binding) => binding.identity === 'integration'),
  ];
  for (const binding of prerequisites) {
    const principalId = binding.identity === 'integration' ? integrationId : systemId;
    for (const workloadKey of binding.workloads) {
      const found = yield* admin`select binding_id from core.access_workload_bindings where tenant_id=${tenantId}
        and principal_id=${principalId} and workload_key=${workloadKey} and status='active'`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ binding_id: Schema.String })))),
      );
      const bindingId = found[0]?.binding_id ?? (yield* fixture.bind(principalId, workloadKey));
      if (binding.companyScoped) {
        const registered = yield* admin`select company_binding_id from core.access_workload_company_bindings
          where tenant_id=${tenantId} and workload_binding_id=${bindingId} and status='active'`;
        if (registered.length === 0) {
          yield* fixture.register(bindingId, legalEntityId);
        }
      }
    }
  }
  const [{ change_token: token }] =
    yield* admin`insert into symmy_integration.job_routes(active,fixture_ids,fixture_plan,legal_entity_id,lifecycle_policy,mapping_version,principal_id,route_id,route_key,route_revision,tenant_id)
    values(true,ARRAY['CUSTOM_APPROVED_FIXTURE','INTERNAL_C14'],${JSON.stringify(row.fixturePlan)}::jsonb,${legalEntityId},${JSON.stringify(row.lifecyclePolicy)}::jsonb,
      ${row.mappingVersion},${integrationId},${routeId},'productsBatch','v5',${tenantId}) returning change_token`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(TokenSchema)),
    );
  if (options.compatiblePeer === true) {
    const peerRouteId = crypto.randomUUID();
    const peerRequest = fixture.request('adminProducts', { routeId: peerRouteId });
    const peerConfiguration = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
      ...peerRequest.configuration,
      items: peerRequest.configuration.items.map((item) => ({
        ...item,
        source: { ...item.source, issuerId: 'fixture-issuer', sourceNamespace: 'fixture-namespace' },
      })),
      sourceMappingVersion: row.fixturePlan?.sourceMappingVersion,
      sourceRouteId: row.fixturePlan?.sourceRouteId,
      sourceRouteRevision: row.fixturePlan?.sourceRouteRevision,
    });
    yield* admin`insert into symmy_integration.job_routes(active,fixture_ids,fixture_plan,legal_entity_id,mapping_version,principal_id,route_id,route_key,route_revision,tenant_id)
      values(true,ARRAY['SYNTHETIC_COMPATIBLE_PEER'],${JSON.stringify(peerConfiguration)}::jsonb,${legalEntityId},
        ${row.mappingVersion},${integrationId},${peerRouteId},'adminProducts','peer-v1',${tenantId})`;
  }
  yield* admin`insert into symmy_integration.route_retention_policies(policy_id,revision,route_id,tenant_id,retention_ms,governance_legal_entity_id,target_legal_entity_id)
    values('fixture-products','v1',${routeId},${tenantId},86400000,${legalEntityId},${legalEntityId})`;
  yield* admin`insert into symmy_integration.route_price_read_sources(owner_module_id,route_id,source_system_ref,tenant_id)
    values('commerce.pricing',${routeId},'fixture:preserved-price-read-source',${tenantId})`;
  yield* admin`insert into symmy_integration.route_enrollment_records(change,change_token,legal_entity_id,reason,route_id,route_key,route_revision,stated_operator_ref,tenant_id)
    values('enroll',${token},${legalEntityId},'Synthetic reviewed current route',${routeId},'productsBatch','v5','fixture:operator',${tenantId})`;
  const facts = admin`select jsonb_build_object(
    'route',(select to_jsonb(r) from symmy_integration.job_routes r where r.tenant_id=${tenantId} and r.route_id=${routeId}),
    'retention',(select coalesce(jsonb_agg(to_jsonb(p) order by p.policy_id,p.revision),'[]'::jsonb) from symmy_integration.route_retention_policies p where p.tenant_id=${tenantId}),
    'priceReads',(select coalesce(jsonb_agg(to_jsonb(p) order by p.route_id),'[]'::jsonb) from symmy_integration.route_price_read_sources p where p.tenant_id=${tenantId}),
    'peers',(select coalesce(jsonb_agg(to_jsonb(r) order by r.route_id),'[]'::jsonb) from symmy_integration.job_routes r where r.tenant_id=${tenantId} and r.route_id<>${routeId}),
    'bindings',(select coalesce(jsonb_agg(to_jsonb(b) order by b.binding_id),'[]'::jsonb) from core.access_workload_bindings b where b.tenant_id=${tenantId}),
    'registrations',(select coalesce(jsonb_agg(to_jsonb(c) order by c.company_binding_id),'[]'::jsonb) from core.access_workload_company_bindings c where c.tenant_id=${tenantId}),
    'grants',(select coalesce(jsonb_agg(to_jsonb(g) order by g.granted_row_id),'[]'::jsonb) from symmy_integration.executor_workload_grants g where g.tenant_id=${tenantId}),
    'audits',(select count(*) from symmy_integration.route_enrollment_records a where a.tenant_id=${tenantId}),
    'auditRecords',(select coalesce(jsonb_agg(to_jsonb(a) order by a.change_token),'[]'::jsonb) from symmy_integration.route_enrollment_records a where a.tenant_id=${tenantId}),
    'gate',(select jsonb_build_object('epoch',g.epoch::text,'revision',g.revision) from core.source_execution_gates g where g.tenant_id=${tenantId} and g.gate_id=${routeId})
  ) as facts`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ facts: NativeFeatureFactsSchema })]))),
    Effect.map(([result]) => result.facts),
  );
  const pendingJob = Effect.gen(function* pendingSyntheticAdmission() {
    const jobId = crypto.randomUUID();
    const effectId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const pinned = { effectKey: 'product-create', itemId, ref: { effectId } };
    const plan = JSON.stringify({ items: [{ effects: [pinned], itemId, itemKey: 'product-0' }] });
    yield* admin`insert into symmy_integration.import_jobs(job_id,tenant_id,route_id,route_key,principal_id,legal_entity_id,fixture_id,idempotency_digest,intent_digest,phase,mapping_version,route_revision,execution_plan)
      values(${jobId},${tenantId},${routeId},'productsBatch',${integrationId},${legalEntityId},'INTERNAL_C14',${digest('c')},${digest('d')},'admitted','map-v1','v5',${plan}::jsonb)`;
    yield* admin`insert into symmy_integration.job_effects(effect_id,tenant_id,job_id,item_id,effect_key,effect,state,version)
      values(${effectId},${tenantId},${jobId},${itemId},'product-create',${JSON.stringify(pinned)}::jsonb,'planned',0)`;
  });
  return {
    ...fixture,
    applyFeature: (expectedChangeToken = token) => fixture.runFeature({ expectedChangeToken, reference }),
    configuration: prepared.beforeConfiguration,
    current: { ...row, changeToken: token },
    facts,
    pendingJob,
    reference,
    routeId,
    token,
  };
});

/** A job of one effect, its plan and its effect row stating the same pin. */
const pinnedJob = (key: string) => {
  const itemId = crypto.randomUUID();
  const pinned = { effectKey: 'product-create', itemId, ref: { effectId: crypto.randomUUID() } };
  return { itemId, jobId: crypto.randomUUID(), key, pinned };
};
type PinnedJob = ReturnType<typeof pinnedJob>;

const codesOf = <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
  refusals(attempt).pipe(Effect.map((found) => found.map(({ code }) => code)));

const routeEffect = (key: string, entrypointKey = key) => ({
  effectKey: key,
  operation: { entrypointKey, moduleId: 'party.registry', schemaVersion: '1' },
});
const routeItem = (effects: Schema.Json, itemKey = 'source-template') => ({
  effects,
  itemKey,
  source: { issuerId: 'i' },
});
const routePlan = (...items: readonly Schema.Json[]) => ({ items, sourceMappingVersion: 'v1' });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((suite) => {
  suite.effect('an additive stock dictionary preserves the product gate, not a stop or issuer change', () =>
    Effect.gen(function* extendUnits() {
      const { admin, request, run, tenantId } = yield* makeFixture();
      const routeId = crypto.randomUUID();
      yield* run({ request: request('productsBatch', { routeId }) });
      const gate = admin`select active, epoch::text as epoch, revision from core.source_execution_gates
        where tenant_id=${tenantId} and gate_id=${routeId}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(GateSchema)),
        Effect.map(([row]) => row),
      );
      yield* admin`update symmy_integration.job_routes set fixture_plan=fixture_plan ||
        jsonb_build_object('inventoryBackendId','original','inventorySource',jsonb_build_object(
          'unitRef',jsonb_build_object('resourceId','default'), 'policyRef',jsonb_build_object('tenantId',${tenantId}::text),
          'issuer',jsonb_build_object('backendId','original')))
        where tenant_id=${tenantId} and route_id=${routeId}`;
      const before = yield* gate;
      const extend = admin`update symmy_integration.job_routes set fixture_plan=jsonb_set(fixture_plan,
        '{inventorySource,additionalUnits}', '[{"code":"m"}]'::jsonb)
        where tenant_id=${tenantId} and route_id=${routeId}`;
      yield* extend;
      yield* extend;
      expect(yield* gate).toEqual(before);
      yield* admin`update symmy_integration.job_routes set fixture_plan=jsonb_set(jsonb_set(fixture_plan,
        '{inventorySource,issuer,backendId}', '"another"'::jsonb), '{inventoryBackendId}', '"another"'::jsonb) where tenant_id=${tenantId} and route_id=${routeId}`;
      const changed = yield* gate;
      expect(changed.epoch).not.toBe(before.epoch);
      yield* admin`update symmy_integration.job_routes set active=false where tenant_id=${tenantId} and route_id=${routeId}`;
      const stopped = yield* gate;
      expect(stopped.active).toBe(false);
      expect(stopped.epoch).not.toBe(changed.epoch);
    }),
  );
  suite.effect(
    'operations appended to the customers route keep its epoch and open fences; any other change rotates',
    () =>
      Effect.gen(function* appendOperations() {
        const { admin, integrationId, legalEntityId, otherLegalEntityId, tenantId } = yield* makeFixture();
        const [first, second, third] = [
          routeEffect('operation-0'),
          routeEffect('operation-1'),
          routeEffect('operation-2'),
        ];
        const earlier = routePlan(routeItem([first, second]));
        const appended = routePlan(routeItem([first, second, third]));
        const openRoute = Effect.fn('SymmyRouteEnrollmentPostgres.openCustomersRoute')(function* openRoute(
          routeKey: string,
          previous: Schema.JsonObject,
        ) {
          const routeId = crypto.randomUUID();
          // A principal has one active customers route.
          yield* admin`update symmy_integration.job_routes set active=false where tenant_id=${tenantId} and active`;
          yield* admin`insert into symmy_integration.job_routes(active,fixture_ids,fixture_plan,legal_entity_id,
            mapping_version,principal_id,route_id,route_key,route_revision,tenant_id)
          values(true,array['INTERNAL_C14'],${admin.json(previous)},${legalEntityId},'v1',${integrationId},${routeId},
            ${routeKey},'v1',${tenantId})`;
          const gate = admin`select active, epoch::text as epoch, revision from core.source_execution_gates
          where tenant_id=${tenantId} and gate_id=${routeId}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(GateSchema)),
            Effect.map(([row]) => row),
          );
          // The fence an admitted job's effects are executed under, opened at the epoch of its admission.
          const admissionId = crypto.randomUUID();
          yield* admin`insert into core.action_invocations(action_invocation_id,tenant_id,principal_id,action_key,status,
            request_hash,auth_context_ref,idempotency_key)
          values(${admissionId},${tenantId},${integrationId},'integration.symmy.admit-symmy-job','succeeded',
            ${digest('a')},'api-key:route-enrollment-test',${admissionId})`;
          yield* admin`insert into core.source_execution_fences(tenant_id,admission_invocation_id,state,gate_id,gate_epoch)
          select tenant_id,${admissionId},'open',gate_id,epoch from core.source_execution_gates
          where tenant_id=${tenantId} and gate_id=${routeId}`;
          const fenceHolds = admin.withTransaction(
            admin`select set_config('ontos.tenant_id',${tenantId},true)`.pipe(
              Effect.andThen(admin`select trust.lock_source_execution_fence(${tenantId},${admissionId}) as holds`),
              Effect.map(([row]) => row?.['holds']),
            ),
          );
          return { before: yield* gate, fenceHolds, gate, routeId };
        });

        const live = yield* openRoute('customersBatch', earlier);
        expect(yield* live.fenceHolds).toBe(true);
        const token = admin`select change_token from symmy_integration.job_routes
        where tenant_id=${tenantId} and route_id=${live.routeId}`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(TokenSchema)),
          Effect.map(([row]) => row.change_token),
        );
        const beforeToken = yield* token;
        yield* admin`update symmy_integration.job_routes set fixture_plan=${admin.json(appended)}
        where tenant_id=${tenantId} and route_id=${live.routeId}`;
        expect(yield* token).toBeGreaterThan(beforeToken);
        expect(yield* live.gate).toEqual(live.before);
        expect(yield* live.fenceHolds).toBe(true);

        const rotations: readonly (readonly [
          name: string,
          previous: Schema.JsonObject,
          proposed: Schema.Json,
          routeKey?: string,
        ])[] = [
          ['removal', appended, earlier],
          ['reorder', earlier, routePlan(routeItem([second, first, third]))],
          ['edited effect', earlier, routePlan(routeItem([first, routeEffect('operation-1', 'another'), third]))],
          [
            'duplicate appended key',
            earlier,
            routePlan(routeItem([first, second, routeEffect('operation-0', 'another')])),
          ],
          ['key appended twice', earlier, routePlan(routeItem([first, second, third, third]))],
          [
            'appended effect without a key',
            earlier,
            routePlan(routeItem([first, second, { operation: third.operation }])),
          ],
          ['changed item field', earlier, routePlan(routeItem([first, second, third], 'another'))],
          ['changed plan field', earlier, { ...appended, sourceMappingVersion: 'v2' }],
          ['added item', earlier, routePlan(routeItem([first, second, third]), routeItem([first]))],
          ['malformed effects', earlier, routePlan(routeItem('effects'))],
          ['malformed item', earlier, routePlan('item')],
          ['malformed items', earlier, { ...earlier, items: 'items' }],
          ['malformed plan', earlier, 'plan'],
          ['no items', routePlan(), { ...routePlan(), added: true }],
          ['another route', earlier, appended, 'adminCustomers'],
        ];
        for (const [name, previous, proposed, routeKey = 'customersBatch'] of rotations) {
          const route = yield* openRoute(routeKey, previous);
          yield* admin`update symmy_integration.job_routes set fixture_plan=${admin.json(proposed)}
          where tenant_id=${tenantId} and route_id=${route.routeId}`;
          expect({ name, rotated: (yield* route.gate).epoch !== route.before.epoch }).toEqual({ name, rotated: true });
          expect({ holds: yield* route.fenceHolds, name }).toEqual({ holds: false, name });
        }
        // The same append beside any other change of the row is a replacement.
        for (const [name, change] of [
          ['fixtures', { fixture_ids: ['ANOTHER'] }],
          ['revision', { route_revision: 'v2' }],
          ['mapping', { mapping_version: 'v2' }],
          ['company', { legal_entity_id: otherLegalEntityId }],
          ['stop', { active: false }],
        ] as const) {
          const route = yield* openRoute('customersBatch', earlier);
          yield* admin`update symmy_integration.job_routes set ${admin.update({ ...change, fixture_plan: admin.json(appended) })}
          where tenant_id=${tenantId} and route_id=${route.routeId}`;
          expect({ name, rotated: (yield* route.gate).epoch !== route.before.epoch }).toEqual({ name, rotated: true });
          expect({ holds: yield* route.fenceHolds, name }).toEqual({ holds: false, name });
        }
        // A stopped route is never extended in place.
        const stopped = yield* openRoute('customersBatch', earlier);
        yield* admin`update symmy_integration.job_routes set active=false
        where tenant_id=${tenantId} and route_id=${stopped.routeId}`;
        const inactive = yield* stopped.gate;
        yield* admin`update symmy_integration.job_routes set fixture_plan=${admin.json(appended)}
        where tenant_id=${tenantId} and route_id=${stopped.routeId}`;
        expect((yield* stopped.gate).epoch).not.toBe(inactive.epoch);
      }),
  );
  suite.effect(
    'enrolls, replays, replaces and deactivates a route at its change token, recording who did each and why',
    () =>
      Effect.gen(function* enrollAgainstSchema() {
        const { admin, integrationId, legalEntityId, request, run, runtime, tenantId } = yield* makeFixture();
        const routeId = crypto.randomUUID();
        const gate =
          admin`select active, epoch::text as epoch, revision from core.source_execution_gates where tenant_id=${tenantId} and gate_id=${routeId}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(GateSchema)),
            Effect.map(([row]) => row),
          );
        const routes =
          admin`select change_token, mapping_version, route_revision from symmy_integration.job_routes where tenant_id=${tenantId}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(RouteSchema)),
          );
        const records =
          admin`select change, change_token, database_session_user, previous_change_token, previous_revision, reason, route_revision, stated_operator_ref
          from symmy_integration.route_enrollment_records where tenant_id=${tenantId} and route_id=${routeId} order by recorded_at, change_token`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(RecordSchema)),
          );
        const originalRouteActive = (jobId: string) =>
          admin`select symmy_integration.symmy_original_route_active(${tenantId}::uuid, ${jobId}::uuid) as active`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ActiveSchema)),
            Effect.map(([row]) => row.active),
          );
        const v1 = request('productsBatch', { routeId });
        const v2 = request('productsBatch', { routeId, routeRevision: 'route-v2' });

        // A missing binding is named, and nothing is written.
        const unheld: SymmyRequiredBinding = {
          companyScoped: false,
          identity: 'executor',
          purpose: 'recovery',
          workloads: ['commerce.catalog.symmy-product-read'],
        };
        expect(yield* codesOf(run({ request: v1, required: [...bindings, unheld] }))).toEqual([
          'executor_binding_missing',
        ]);
        expect(yield* routes).toEqual([]);

        const enrolled = yield* run({ request: v1 });
        expect(enrolled.outcome).toBe('enrolled');
        const enrolledAt = tokenOf(enrolled);
        expect(enrolled.executors).toEqual(
          expect.arrayContaining([{ principalId: expect.any(String), workloadKey: SYMMY_JOB_KEY }]),
        );
        const first = yield* gate;
        expect(first).toMatchObject({ active: true, revision: 'route-v1' });
        expect(yield* run({ request: v1 })).toMatchObject({
          changeToken: enrolledAt,
          outcome: 'unchanged',
        });
        expect((yield* gate).epoch).toBe(first.epoch);

        const remapped = request('productsBatch', { mappingVersion: 'map-v2', routeId });
        expect(yield* codesOf(run({ request: remapped }))).toEqual(['route_drift']);
        expect(yield* codesOf(run({ change: replaceAt(enrolledAt), request: remapped }))).toEqual([
          'revision_not_advanced',
        ]);

        // One job with planned work and one blocked job keep the route from being replaced.
        const job = ({ itemId, jobId, key, pinned }: PinnedJob) =>
          admin`insert into symmy_integration.import_jobs(job_id,tenant_id,route_id,route_key,principal_id,legal_entity_id,fixture_id,idempotency_digest,intent_digest,phase,mapping_version,route_revision,execution_plan)
          values(${jobId},${tenantId},${routeId},'productsBatch',${integrationId},${legalEntityId},'INTERNAL_C14',${digest(key)},${digest(key)},'admitted','map-v1','route-v1',${JSON.stringify({ items: [{ effects: [pinned], itemId, itemKey: 'product-0' }] })}::jsonb)`;
        const effect = ({ itemId, jobId, pinned }: PinnedJob, state: 'blocked' | 'planned', outcome: string | null) => {
          const { effectId } = pinned.ref;
          return admin`insert into symmy_integration.job_effects(effect_id,tenant_id,job_id,item_id,effect_key,effect,state,outcome,version)
          values(${effectId},${tenantId},${jobId},${itemId},'product-create',${JSON.stringify(pinned)}::jsonb,${state},${outcome}::jsonb,0)`.pipe(
            Effect.as(effectId),
          );
        };
        const planned = pinnedJob('a');
        const blocked = pinnedJob('b');
        const { jobId: plannedJob } = planned;
        const { jobId: blockedJob } = blocked;
        yield* job(planned);
        yield* job(blocked);
        const plannedEffect = yield* effect(planned, 'planned', null);
        yield* effect(
          blocked,
          'blocked',
          JSON.stringify({ effectId: crypto.randomUUID(), owner: catalogModule, status: 'denied' }),
        );
        expect(yield* originalRouteActive(plannedJob)).toBe(true);
        const outstanding = yield* refusals(run({ change: replaceAt(enrolledAt), request: v2 }));
        expect(outstanding.map(({ code }) => code)).toEqual(['outstanding_work', 'outstanding_work']);

        // A deactivation stops the route whatever it admitted, keeps its revision, rotates the epoch, and names what it strands.
        const stranded = {
          admissions: [],
          jobs: expect.arrayContaining([
            { jobId: plannedJob, state: 'planned' },
            { jobId: blockedJob, state: 'blocked' },
          ]),
          listedAll: true,
          resolvedBy: 'integration.symmy.execute-symmy-retention',
        };
        const stopped = yield* run({ change: deactivateAt(enrolledAt), request: v1 });
        expect(stopped).toMatchObject({ outcome: 'deactivated', strandedWork: stranded });
        const stoppedAt = tokenOf(stopped);
        const stoppedGate = yield* gate;
        expect(stoppedGate).toMatchObject({ active: false, revision: 'route-v1' });
        expect(stoppedGate.epoch).not.toBe(first.epoch);
        expect(yield* routes).toEqual([
          { change_token: stoppedAt, mapping_version: 'map-v1', route_revision: 'route-v1' },
        ]);

        // A replacement prepared before the stop, at the revision the stopped route still carries, is refused.
        expect(yield* codesOf(run({ change: replaceAt(enrolledAt), request: v2 }))).toEqual([
          'change_token_not_current',
        ]);

        // The planned effect settles and retention erases the blocked job: a replacement at the current token
        // reactivates the route and rotates the epoch, and its retry changes nothing.
        yield* admin`update symmy_integration.job_effects set state='settled', outcome=${JSON.stringify({ effectId: plannedEffect, owner: catalogModule, status: 'accepted_change' })}::jsonb where effect_id=${plannedEffect}`;
        yield* admin`insert into symmy_integration.job_retention_tombstones(tenant_id,job_id,policy_id,policy_revision,authority_receipt_ref,authority_revision,retained_effect_ids)
        values(${tenantId},${blockedJob},'akros-symmy-jobs','r1','retention-receipt','authority-1','[]'::jsonb)`;
        const replaced = yield* run({ change: replaceAt(stoppedAt), request: v2 });
        expect(replaced.outcome).toBe('replaced');
        const replacedAt = tokenOf(replaced);
        const rotated = yield* gate;
        expect(rotated).toMatchObject({ active: true, revision: 'route-v2' });
        expect(rotated.epoch).not.toBe(first.epoch);
        expect(yield* originalRouteActive(plannedJob)).toBe(false);
        expect(yield* run({ change: replaceAt(stoppedAt), request: v2 })).toMatchObject({
          changeToken: replacedAt,
          outcome: 'unchanged',
        });

        // Back from route-v2 to route-v1: retrying the earlier route-v1 -> route-v2 replacement writes nothing.
        const restored = yield* run({ change: replaceAt(replacedAt), request: v1 });
        expect(restored.outcome).toBe('replaced');
        const restoredAt = tokenOf(restored);
        expect(yield* codesOf(run({ change: replaceAt(stoppedAt), request: v2 }))).toEqual([
          'change_token_not_current',
        ]);
        expect(yield* codesOf(run({ change: deactivateAt(replacedAt), request: v1 }))).toEqual([
          'change_token_not_current',
        ]);
        expect(yield* routes).toEqual([
          { change_token: restoredAt, mapping_version: 'map-v1', route_revision: 'route-v1' },
        ]);

        const beforeStop = yield* gate;
        const stoppedAgain = yield* run({ change: deactivateAt(restoredAt), request: v1 });
        expect(stoppedAgain).toMatchObject({
          outcome: 'deactivated',
          strandedWork: { admissions: [], jobs: [], listedAll: true },
        });
        const stoppedAgainAt = tokenOf(stoppedAgain);
        const stoppedAgainGate = yield* gate;
        expect(stoppedAgainGate).toMatchObject({ active: false, revision: beforeStop.revision });
        // Every route stop retires its admission epoch, including products: restoring it cannot revive old fences.
        expect(stoppedAgainGate.epoch).not.toBe(beforeStop.epoch);
        expect(yield* run({ change: deactivateAt(restoredAt), request: v1 })).toMatchObject({
          changeToken: stoppedAgainAt,
          outcome: 'unchanged',
        });
        expect(yield* gate).toEqual(stoppedAgainGate);
        // Every state of the route carried a token of its own.
        expect(new Set([enrolledAt, stoppedAt, replacedAt, restoredAt, stoppedAgainAt]).size).toBe(5);

        // Every change is recorded with the token and revision before and after it, the operator's statement and the
        // database login that wrote it.
        const [{ user }] = yield* runtime`select session_user as user`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SessionUserSchema)),
        );
        const attributed = {
          database_session_user: user,
          reason: 'Enroll the products route for the import',
          stated_operator_ref: 'operator:route-enrollment-test',
        };
        const change = (
          kind: string,
          previous: readonly [number, string] | undefined,
          changeToken: number,
          routeRevision: string,
        ) => ({
          ...attributed,
          change: kind,
          change_token: changeToken,
          previous_change_token: Option.fromUndefinedOr(previous?.[0]),
          previous_revision: Option.fromUndefinedOr(previous?.[1]),
          route_revision: routeRevision,
        });
        expect(yield* records).toEqual([
          change('enroll', undefined, enrolledAt, 'route-v1'),
          change('deactivate', [enrolledAt, 'route-v1'], stoppedAt, 'route-v1'),
          change('replace', [stoppedAt, 'route-v1'], replacedAt, 'route-v2'),
          change('replace', [replacedAt, 'route-v2'], restoredAt, 'route-v1'),
          change('deactivate', [restoredAt, 'route-v1'], stoppedAgainAt, 'route-v1'),
        ]);

        // The records are append-only and untruncatable even for the administrative role, the login is stamped by the
        // database. The runtime reads only seven enrollment-proof columns in its Tenant and cannot write unscoped.
        expect(
          yield* refusedWith(
            admin`update symmy_integration.route_enrollment_records set reason='rewritten' where tenant_id=${tenantId}`,
          ),
        ).toBe('42501');
        expect(
          yield* refusedWith(admin`delete from symmy_integration.route_enrollment_records where tenant_id=${tenantId}`),
        ).toBe('42501');
        expect(yield* refusedWith(admin`truncate symmy_integration.route_enrollment_records`)).toBe('42501');
        expect((yield* records).map(({ change: kind }) => kind)).toEqual([
          'enroll',
          'deactivate',
          'replace',
          'replace',
          'deactivate',
        ]);
        const proofRows = yield* runtime.withTransaction(
          Effect.gen(function* ownTenantMetadata() {
            yield* runtime`select set_config('ontos.tenant_id',${tenantId},true)`;
            return yield* runtime`select change,change_token,legal_entity_id,route_id,route_key,route_revision,tenant_id
          from symmy_integration.route_enrollment_records where tenant_id=${tenantId} and route_id=${routeId}`;
          }),
        );
        expect(proofRows).toHaveLength(5);
        const hidden = yield* runtime.withTransaction(
          Effect.gen(function* otherTenantCannotRead() {
            yield* runtime`select set_config('ontos.tenant_id',${crypto.randomUUID()},true)`;
            return yield* runtime`select change_token from symmy_integration.route_enrollment_records where tenant_id=${tenantId} and route_id=${routeId}`;
          }),
        );
        expect(hidden).toEqual([]);
        expect(yield* refusedWith(runtime`select record_id from symmy_integration.route_enrollment_records`)).toBe(
          '42501',
        );
        expect(yield* refusedWith(runtime`select reason from symmy_integration.route_enrollment_records`)).toBe(
          '42501',
        );
        expect(
          yield* refusedWith(runtime`select stated_operator_ref from symmy_integration.route_enrollment_records`),
        ).toBe('42501');
        expect(
          yield* refusedWith(runtime`select database_session_user from symmy_integration.route_enrollment_records`),
        ).toBe('42501');
        expect(
          yield* refusedWith(
            runtime`insert into symmy_integration.route_enrollment_records(change,change_token,stated_operator_ref,reason,route_id,route_key,route_revision,tenant_id)
            values('enroll',1,'runtime','forged',${routeId},'productsBatch','route-v9',${tenantId})`,
          ),
        ).toBe('42501');
      }),
    30_000,
  );

  suite.effect(
    'gives every state of a route a token no earlier state had, whoever writes it, and keeps the sequence from the runtime role',
    () =>
      Effect.gen(function* tokensAreNeverReused() {
        const { admin, request, run, runtime, tenantId } = yield* makeFixture();
        const routeId = crypto.randomUUID();
        const v1 = request('productsBatch', { routeId });
        const stored =
          admin`select change_token from symmy_integration.job_routes where tenant_id=${tenantId} and route_id=${routeId}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(TokenSchema)),
            Effect.map(([row]) => row.change_token),
          );
        const enrolledAt = tokenOf(yield* run({ request: v1 }));
        expect(yield* stored).toBe(enrolledAt);

        // A change written outside the command, which no record names, still takes a new token; a write that changes
        // nothing but the token it names keeps the stored one.
        yield* admin`update symmy_integration.job_routes set mapping_version='map-unrecorded' where tenant_id=${tenantId} and route_id=${routeId}`;
        const unrecordedAt = yield* stored;
        expect(unrecordedAt).not.toBe(enrolledAt);
        yield* admin`update symmy_integration.job_routes set change_token=${enrolledAt} where tenant_id=${tenantId} and route_id=${routeId}`;
        expect(yield* stored).toBe(unrecordedAt);

        // Deleted and enrolled again, the route takes a token none of its earlier states had, so a deactivation prepared
        // against the unrecorded state is refused.
        yield* admin`delete from symmy_integration.job_routes where tenant_id=${tenantId} and route_id=${routeId}`;
        const again = yield* run({ request: v1 });
        expect(again.outcome).toBe('enrolled');
        expect([enrolledAt, unrecordedAt]).not.toContain(tokenOf(again));
        expect(
          (yield* refusals(run({ change: deactivateAt(unrecordedAt), request: v1 }))).map(({ code }) => code),
        ).toEqual(['change_token_not_current']);

        // Only the migration's role may take or set a token.
        expect(yield* refusedWith(runtime`select nextval('symmy_integration.job_route_change_tokens') as token`)).toBe(
          '42501',
        );
        expect(
          yield* refusedWith(runtime`select setval('symmy_integration.job_route_change_tokens', 1) as token`),
        ).toBe('42501');
      }),
    30_000,
  );

  suite.effect(
    'grants the enrolled Symmy executor the owner workloads a route needs, registered for its company, once and audited',
    () =>
      Effect.gen(function* executorGrants() {
        const { admin, legalEntityId, request, run, systemId, tenantId } = yield* makeFixture();
        const readWorkload = 'commerce.catalog.symmy-product-read';
        const needed: SymmyRequiredBinding[] = [
          ...bindings,
          { companyScoped: true, identity: 'executor', purpose: 'recovery', workloads: [readWorkload] },
        ];
        const v1 = request('productsBatch', { routeId: crypto.randomUUID() });
        const enrolled = yield* run({ executorGrants: true, request: v1, required: needed });
        expect(enrolled.outcome).toBe('enrolled');
        expect(enrolled.executorWorkloads).toEqual([
          { change: 'granted', workloadKey: readWorkload },
          { change: 'granted', legalEntityId, workloadKey: readWorkload },
        ]);
        // The binding is the executor's, registered for the route's company, and the grant names who made it and why.
        const held = admin`select b.principal_id, c.legal_entity_id from core.access_workload_bindings b
          join core.access_workload_company_bindings c on c.tenant_id=b.tenant_id and c.workload_binding_id=b.binding_id
          where b.tenant_id=${tenantId} and b.workload_key=${readWorkload} and b.status='active' and c.status='active'`;
        expect(yield* held).toEqual([{ legal_entity_id: legalEntityId, principal_id: systemId }]);
        const grants = admin`select kind, granted_by_ref, granted_reason, withdrawn_at from symmy_integration.executor_workload_grants
          where tenant_id=${tenantId} order by kind`;
        expect(yield* grants).toEqual([
          {
            granted_by_ref: attribution.operatorRef,
            granted_reason: attribution.reason,
            kind: 'binding',
            withdrawn_at: null,
          },
          {
            granted_by_ref: attribution.operatorRef,
            granted_reason: attribution.reason,
            kind: 'company_registration',
            withdrawn_at: null,
          },
        ]);
        // A repeated enable finds everything held and grants nothing more.
        const again = yield* run({ executorGrants: true, request: v1, required: needed });
        expect(again).toMatchObject({ executorWorkloads: [], outcome: 'unchanged' });
        expect(yield* grants).toHaveLength(2);
      }),
    30_000,
  );

  suite.effect(
    'grants nothing while the Tenant has no Symmy executor, and the route is refused naming the enrollment to make',
    () =>
      Effect.gen(function* noExecutor() {
        const { admin, bindingOf, request, revokeBinding, run, systemId, tenantId } = yield* makeFixture();
        yield* revokeBinding(yield* bindingOf(systemId, SYMMY_JOB_KEY));
        const v1 = request('productsBatch', { routeId: crypto.randomUUID() });
        const found = yield* refusals(run({ executorGrants: true, request: v1 }));
        expect(found).toContainEqual(
          expect.objectContaining({ code: 'executor_binding_missing', workloads: [SYMMY_JOB_KEY] }),
        );
        expect(
          yield* admin`select 1 from symmy_integration.executor_workload_grants where tenant_id=${tenantId}`,
        ).toEqual([]);
      }),
    30_000,
  );

  suite.effect('refuses an integration principal without an active API-key binding', () =>
    Effect.gen(function* disabledBindingPrincipal() {
      const { disabledBindingIntegrationId, request, run } = yield* makeFixture();
      const unbound = request('productsBatch', {
        principalId: disabledBindingIntegrationId,
        routeId: crypto.randomUUID(),
      });
      expect((yield* refusals(run({ request: unbound }))).map(({ code }) => code)).toEqual([
        'integration_api_key_binding_missing',
      ]);
    }),
  );

  suite.effect(
    'deactivates a stored stock route without enrollment configuration or composition, naming what it strands',
    () =>
      Effect.gen(function* deactivateStock() {
        const { admin, integrationId, legalEntityId, run, tenantId } = yield* makeFixture();
        const stockRouteId = crypto.randomUUID();
        const admissionId = crypto.randomUUID();
        yield* admin`insert into symmy_integration.job_routes(route_id,tenant_id,principal_id,legal_entity_id,active,fixture_ids,mapping_version,route_key,route_revision)
        values(${stockRouteId},${tenantId},${integrationId},${legalEntityId},true,array['INTERNAL_C14'],'map-v1','inventoryStockBatch','route-v1')`;
        yield* admin`insert into symmy_integration.sync_admissions(admission_id,tenant_id,principal_id,route_id,route_key,route_revision,mapping_version,legal_entity_id,idempotency_digest,intent_digest,execution_plan)
        values(${admissionId},${tenantId},${integrationId},${stockRouteId},'inventoryStockBatch','route-v1','map-v1',${legalEntityId},${digest('c')},${digest('d')},'{"items":[]}'::jsonb)`;
        const [{ change_token: storedAt }] =
          yield* admin`select change_token from symmy_integration.job_routes where tenant_id=${tenantId} and route_id=${stockRouteId}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(TokenSchema)),
          );
        // The stored route has no plan: its reference is all a deactivation names.
        const reference = {
          legalEntityId,
          principalId: integrationId,
          routeId: stockRouteId,
          routeKey: 'inventoryStockBatch',
          tenantId,
        };
        const stranded = {
          admissions: [admissionId],
          jobs: [],
          listedAll: true,
          resolvedBy: 'integration.symmy.execute-symmy-retention',
        };
        const stopped = yield* run({
          change: deactivateAt(storedAt),
          request: yield* Schema.decodeUnknownEffect(SymmyRouteReferenceSchema)(reference),
        });
        expect(stopped).toMatchObject({ outcome: 'deactivated', requiredBindings: [], strandedWork: stranded });
        expect(tokenOf(stopped)).not.toBe(storedAt);
        // The record of the stop holds what the stored route held.
        const [stopRecord] =
          yield* admin`select change, legal_entity_id, previous_change_token, previous_revision, route_key, route_revision
          from symmy_integration.route_enrollment_records where tenant_id=${tenantId} and route_id=${stockRouteId}`;
        expect(stopRecord).toEqual({
          change: 'deactivate',
          legal_entity_id: legalEntityId,
          previous_change_token: storedAt,
          previous_revision: 'route-v1',
          route_key: 'inventoryStockBatch',
          route_revision: 'route-v1',
        });
      }),
    30_000,
  );

  suite.effect('rolls a route change back when its record cannot be written', () =>
    Effect.gen(function* recordOrNothing() {
      const { admin, request, run, tenantId } = yield* makeFixture();
      const routeId = crypto.randomUUID();
      // The record allows at most 200 characters of operator statement; the Action's own reference never exceeds it.
      const unrecordable = { operatorRef: 'o'.repeat(201), reason: 'An over-long operator statement' };
      const failure = yield* Effect.flip(
        run({ attribution: unrecordable, request: request('productsBatch', { routeId }) }),
      );
      expect(Schema.is(SymmyRouteEnrollmentUnavailable)(failure) ? failure.reason : undefined).toBe(
        'The route change could not be recorded',
      );
      const written =
        yield* admin`select (select count(*)::int from symmy_integration.job_routes where tenant_id=${tenantId} and route_id=${routeId})
        + (select count(*)::int from core.source_execution_gates where tenant_id=${tenantId} and gate_id=${routeId}) as waiting`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(WaitingSchema)),
        );
      expect(written[0].waiting).toBe(0);
    }),
  );
});

/**
 * Two apply transactions wait behind locks a third connection holds (`hold`), then run once it lets go: the second
 * of one enrollment key reads what the first committed, whatever company each names.
 */
const raceBehindHeldLocks = Effect.fn('SymmyRouteEnrollmentPostgres.race')(function* raceBehindHeldLocks<E>(
  fixture: Effect.Success<ReturnType<typeof makeFixture>>,
  input: {
    readonly hold: (holder: PgClient.PgClient) => Effect.Effect<unknown, E>;
    readonly requests: readonly [ReturnType<typeof fixture.request>, ReturnType<typeof fixture.request>];
    readonly required: readonly SymmyRequiredBinding[];
  },
) {
  const holder = yield* PgClient.make({
    maxConnections: 1,
    url: Redacted.make(fixture.connections.admin.connectionString),
  }).pipe(Effect.provideService(Reactivity.Reactivity, fixture.reactivity));
  const monitor = yield* PgClient.make({
    maxConnections: 1,
    url: Redacted.make(fixture.connections.admin.connectionString),
  }).pipe(Effect.provideService(Reactivity.Reactivity, fixture.reactivity));
  const held = yield* Deferred.make<number>();
  const release = yield* Deferred.make<boolean>();
  const holding = yield* holder
    .withTransaction(
      Effect.gen(function* holdLocks() {
        const [backend] = yield* holder.unsafe<{ readonly pid: number }>('select pg_backend_pid() as pid');
        if (backend === undefined) {
          return yield* Effect.die('The lock holder identifies its backend');
        }
        yield* input.hold(holder);
        yield* Deferred.succeed(held, backend.pid);
        return yield* Deferred.await(release);
      }),
    )
    .pipe(Effect.forkScoped);
  const holderPid = yield* Deferred.await(held);
  const attempts = yield* Effect.forEach(
    input.requests,
    (request) => fixture.run({ request, required: input.required }).pipe(Effect.result, Effect.forkScoped),
    { concurrency: 'unbounded' },
  );
  const waitingOnHolder = monitor`select count(*)::int as waiting from pg_catalog.pg_stat_activity
    where wait_event_type = 'Lock' and ${holderPid} = any(pg_catalog.pg_blocking_pids(pid))`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(WaitingSchema)),
    Effect.map(([{ waiting }]) => waiting),
  );
  let waiting = yield* waitingOnHolder;
  for (let poll = 0; poll < 100 && waiting < 2; poll += 1) {
    yield* Effect.sleep(Duration.millis(50));
    waiting = yield* waitingOnHolder;
  }
  expect(waiting).toBe(2);
  yield* Deferred.succeed(release, true);
  yield* Fiber.join(holding);
  return yield* Effect.all(attempts.map((attempt) => Fiber.join(attempt)));
});

/** Holds the enrollment lock of a request, as an apply of the same key takes it first. */
const holdEnrollmentLock =
  (request: Parameters<typeof symmyRouteEnrollmentLockKey>[0]) => (holder: PgClient.PgClient) =>
    holder.unsafe('select pg_advisory_xact_lock(hashtextextended($1::text, 0))', [
      symmyRouteEnrollmentLockKey(request),
    ]);

it.layer(Layer.merge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), standInDatabaseClock), {
  excludeTestServices: true,
})((suite) => {
  suite.effect(
    'serializes two first enrollments of one principal and route kind in two companies, and refuses the second',
    () =>
      Effect.gen(function* raceAcrossCompanies() {
        const fixture = yield* makeFixture();
        const first = fixture.request('productsBatch', { routeId: crypto.randomUUID() });
        const second = fixture.request('productsBatch', {
          legalEntityId: fixture.otherLegalEntityId,
          routeId: crypto.randomUUID(),
        });
        const results = yield* raceBehindHeldLocks(fixture, {
          hold: holdEnrollmentLock(first),
          requests: [first, second],
          required: bindings,
        });
        expect(EffectArray.sort(results.map(outcomeOf), Order.String)).toEqual([
          'enrolled',
          'route_selector_ambiguous',
        ]);
        const enrolled = yield* fixture.admin`select count(*)::int as waiting from symmy_integration.job_routes
        where tenant_id=${fixture.tenantId} and principal_id=${fixture.integrationId} and route_key='productsBatch'`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(WaitingSchema)),
        );
        expect(enrolled[0].waiting).toBe(1);
      }),
    30_000,
  );

  suite.effect(
    'serializes the first write and read routes of one source, and refuses the one naming another logical source',
    () =>
      Effect.gen(function* raceAcrossSourcePeers() {
        const fixture = yield* makeFixture();
        const writer = fixture.request('productsBatch', {
          routeId: crypto.randomUUID(),
          sourceRouteId: crypto.randomUUID(),
        });
        const reader = fixture.request('adminProducts', {
          routeId: crypto.randomUUID(),
          sourceRouteId: crypto.randomUUID(),
        });
        const routeContext: SymmyRequiredBinding = {
          companyScoped: false,
          identity: 'integration',
          purpose: 'route context',
          workloads: [admitWorkload],
        };
        const results = yield* raceBehindHeldLocks(fixture, {
          hold: holdEnrollmentLock(writer),
          requests: [writer, reader],
          required: [routeContext],
        });
        expect(EffectArray.sort(results.map(outcomeOf), Order.String)).toEqual([
          'enrolled',
          'source_identity_differs_from_counterpart',
        ]);
      }),
    30_000,
  );

  suite.effect(
    'refuses two crossed requests of two enrollment keys before either locks the other route, so neither waits on the other',
    () =>
      Effect.gen(function* crossedSelectors() {
        const fixture = yield* makeFixture();
        // Two enrolled routes of one company under two principals, so two enrollment keys that do not serialize.
        const firstRouteId = crypto.randomUUID();
        const secondRouteId = crypto.randomUUID();
        const enrolled = [
          fixture.request('productsBatch', { routeId: firstRouteId }),
          fixture.request('productsBatch', { principalId: fixture.otherIntegrationId, routeId: secondRouteId }),
        ];
        for (const request of enrolled) {
          expect((yield* fixture.run({ request })).outcome).toBe('enrolled');
        }
        // Each names its own selector with the other's route id. Each locks its selector's row while the holder lets go
        // of both; locking the other row next would deadlock the two.
        const crossed = [
          fixture.request('productsBatch', { routeId: secondRouteId }),
          fixture.request('productsBatch', { principalId: fixture.otherIntegrationId, routeId: firstRouteId }),
        ] as const;
        const results = yield* raceBehindHeldLocks(fixture, {
          hold: (holder) =>
            holder`select route_id from symmy_integration.job_routes
            where tenant_id=${fixture.tenantId} and route_id in (${firstRouteId}, ${secondRouteId}) for update`,
          requests: crossed,
          required: bindings,
        });
        expect(results.map(outcomeOf)).toEqual(['route_id_conflict', 'route_id_conflict']);
      }),
    30_000,
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((suite) => {
  suite.effect(
    'appends GTIN alongside independent receiver SYSTEM actors and no delegated integration alias, preserves rows and makes no-op passive',
    () =>
      Effect.gen(function* appendOnlyNativeFeature() {
        const fixture = yield* makeFeatureFixture({ compatiblePeer: true });
        const receiverId = crypto.randomUUID();
        yield* fixture.admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
        values(${receiverId},${fixture.tenantId},'system','active','Independent Catalog receiver','commerce.catalog.symmy-product-read')`;
        yield* fixture.admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
        values(gen_random_uuid(),gen_random_uuid(),${fixture.tenantId},${receiverId},'commerce.catalog.symmy-product-read','active')`;
        yield* fixture.revokeBinding(yield* fixture.bindingOf(fixture.integrationId, importWorkload));
        const before = yield* fixture.facts;
        const receipt = yield* fixture.applyFeature();
        const after = yield* fixture.facts;
        expect(receipt.outcome).toBe('replaced');
        expect(after.route.change_token).not.toBe(before.route.change_token);
        expect(after.route.route_revision).toBe('v6');
        expect(after.gate.epoch).not.toBe(before.gate.epoch);
        expect(after.gate.revision).toBe('v6');
        expect(after.audits).toBe(before.audits + 1);
        const storedPlan: unknown = after.route.fixture_plan;
        if (!Schema.is(SymmyFixtureExecutionPlanSchema)(storedPlan)) {
          return yield* Effect.die('The runtime did not store a native execution plan');
        }
        const gtins = storedPlan.items.flatMap((item) =>
          item.effects.flatMap((effect) =>
            effect.operation.entrypointKey === confirmGtinOperation.entrypointKey ? [{ effect, item }] : [],
          ),
        );
        expect(gtins).toHaveLength(1);
        expect(gtins[0]?.effect.operation).toEqual(confirmGtinOperation);
        expect(gtins[0]?.item.source.entityKind).toBe('VARIANT');
        expect(gtins[0]?.effect.intent).toBeUndefined();
        expect(gtins[0]?.item.effects.at(-1)).toEqual({
          effectKey: gtins[0]?.effect.effectKey,
          operation: confirmGtinOperation,
        });
        const inversePlan = {
          ...storedPlan,
          items: storedPlan.items.map((item) => ({
            ...item,
            effects: item.effects.filter(
              (effect) => effect.operation.entrypointKey !== confirmGtinOperation.entrypointKey,
            ),
          })),
        };
        expect(inversePlan).toEqual(before.route.fixture_plan);
        expect(after.route).toEqual({
          ...before.route,
          change_token: receipt.changeToken,
          fixture_plan: storedPlan,
          route_revision: 'v6',
        });
        expect(after.auditRecords.slice(before.auditRecords.length)).toMatchObject([
          {
            change: 'replace',
            change_token: receipt.changeToken,
            legal_entity_id: fixture.legalEntityId,
            previous_change_token: fixture.token,
            previous_revision: 'v5',
            reason: attribution.reason,
            route_id: fixture.routeId,
            route_key: 'productsBatch',
            route_revision: 'v6',
            stated_operator_ref: attribution.operatorRef,
            tenant_id: fixture.tenantId,
          },
        ]);
        expect(after.retention).toEqual(before.retention);
        expect(before.priceReads).toHaveLength(1);
        expect(after.priceReads).toEqual(before.priceReads);
        expect(before.peers).toHaveLength(1);
        expect(after.peers).toEqual(before.peers);
        const oldIds = new Set(before.bindings.map((binding) => binding.binding_id));
        const added = after.bindings.filter((binding) => !oldIds.has(binding.binding_id));
        expect(
          EffectArray.sort(
            added.map((binding) => binding.workload_key),
            Order.String,
          ),
        ).toEqual(
          EffectArray.sort(
            [
              'commerce.catalog.symmy-variant-gtin',
              'commerce.catalog.symmy-variant-gtin-read',
              'commerce.catalog.symmy-variant-gtin-recovery',
            ],
            Order.String,
          ),
        );
        expect(added.every((binding) => binding.principal_id === fixture.systemId)).toBe(true);
        const oldRegistrationIds = new Set(before.registrations.map((registration) => registration.company_binding_id));
        const addedRegistrations = after.registrations.filter(
          (registration) => !oldRegistrationIds.has(registration.company_binding_id),
        );
        const readBinding = Option.getOrThrow(
          Option.fromUndefinedOr(
            added.find((binding) => binding.workload_key === 'commerce.catalog.symmy-variant-gtin-read'),
          ),
        );
        expect(addedRegistrations).toHaveLength(1);
        expect(addedRegistrations[0]).toMatchObject({
          legal_entity_id: fixture.legalEntityId,
          status: 'active',
          tenant_id: fixture.tenantId,
          workload_binding_id: readBinding.binding_id,
        });
        expect(after.grants).toHaveLength(before.grants.length + 4);
        const noop = yield* fixture.applyFeature(receipt.changeToken);
        expect(noop.outcome).toBe('unchanged');
        expect(noop.executorWorkloads).toEqual([]);
        expect(yield* fixture.facts).toEqual(after);
        expect((yield* refusals(fixture.applyFeature())).map((refusal) => refusal.code)).toEqual([
          'change_token_not_current',
        ]);
        expect(fixture.featureGrantCalls).toHaveLength(1);
        const release = yield* Deferred.make<boolean>();
        yield* Deferred.succeed(release, true);
        const held = yield* Deferred.make<{ readonly allowed: boolean; readonly pid: number }>();
        expect(
          yield* fixture.holdAdmission({
            held,
            release,
            routeId: fixture.reference.routeId,
            snapshot: fixture.current,
          }),
        ).toBe(false);
        // A no-op with missing authority refuses; it must never repair the missing current GTIN binding.
        const write = Option.getOrThrow(
          Option.fromUndefinedOr(
            added.find((binding) => binding.workload_key === 'commerce.catalog.symmy-variant-gtin'),
          ),
        );
        yield* fixture.revokeBinding(write.binding_id);
        const beforeBadNoop = yield* fixture.facts;
        expect((yield* refusals(fixture.applyFeature(receipt.changeToken))).map((refusal) => refusal.code)).toContain(
          'executor_binding_missing',
        );
        expect(yield* fixture.facts).toEqual(beforeBadNoop);
        expect(fixture.featureGrantCalls).toHaveLength(1);
        return yield* Effect.void;
      }),
    30_000,
  );

  suite.effect(
    'refuses missing receiver/demo/source-admission authority, retention, sibling/stock drift, outstanding work and unknown audited operations without writes',
    () =>
      Effect.gen(function* refusedFeaturesWriteNothing() {
        for (const scenario of [
          'old-binding',
          'demo-binding',
          'source-admission-binding',
          'retention',
          'sibling',
          'stock',
          'outstanding',
          'audited-unknown',
        ] as const) {
          const fixture = yield* makeFeatureFixture();
          const { admin, routeId, tenantId } = fixture;
          let expectedChangeToken = fixture.token;
          if (scenario === 'old-binding') {
            yield* fixture.revokeBinding(yield* fixture.bindingOf(fixture.systemId, importWorkload));
          }
          if (scenario === 'demo-binding' || scenario === 'source-admission-binding') {
            const workload = scenario === 'demo-binding' ? 'demo.merchandise.symmy-catalog-import' : admitWorkload;
            const [binding] =
              yield* admin`select binding_id from core.access_workload_bindings where tenant_id=${tenantId}
          and principal_id=${fixture.integrationId} and workload_key=${workload} and status='active'`.pipe(
                Effect.flatMap(
                  Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ binding_id: Schema.String })])),
                ),
              );
            yield* fixture.revokeBinding(binding.binding_id);
          }
          if (scenario === 'retention') {
            yield* admin`delete from symmy_integration.route_retention_policies where tenant_id=${tenantId} and route_id=${routeId}`;
          }
          if (scenario === 'outstanding') {
            yield* fixture.pendingJob;
          }
          if (scenario === 'sibling' || scenario === 'stock') {
            const [sourceItem] = fixture.configuration.items;
            const { source } = sourceItem;
            const inventorySource = Option.getOrThrow(Option.fromUndefinedOr(fixture.configuration.inventorySource));
            const peerId = crypto.randomUUID();
            const peer =
              scenario === 'sibling'
                ? {
                    items: [
                      {
                        effects: [
                          {
                            effectKey: 'read',
                            operation: {
                              entrypointKey: 'commerce.catalog.api.catalog-source-product-page',
                              moduleId: 'commerce.catalog',
                              schemaVersion: '1',
                            },
                          },
                        ],
                        itemKey: 'peer-product',
                        source: { ...source, issuerId: 'different-source' },
                      },
                    ],
                    sourceRouteId: fixture.configuration.sourceRouteId,
                    sourceRouteRevision: 'v1',
                  }
                : {
                    inventoryBackendId: peerId,
                    inventorySource: { ...inventorySource, issuer: { ...inventorySource.issuer, backendId: peerId } },
                    items: [
                      {
                        effects: [
                          {
                            effectKey: 'stock',
                            operation: {
                              entrypointKey: 'commerce.inventory.import-source-assertion',
                              moduleId: 'commerce.inventory',
                              schemaVersion: '1',
                            },
                          },
                        ],
                        itemKey: 'peer-stock',
                        source: { ...source, entityKind: 'STOCK' },
                      },
                    ],
                  };
            const routeKey = scenario === 'sibling' ? 'adminProducts' : 'inventoryStockBatch';
            yield* admin`insert into symmy_integration.job_routes(active,fixture_ids,fixture_plan,legal_entity_id,mapping_version,principal_id,route_id,route_key,route_revision,tenant_id)
          values(true,ARRAY['INTERNAL_C14'],${JSON.stringify(peer)}::jsonb,${fixture.legalEntityId},'map-v1',${fixture.integrationId},${peerId},${routeKey},'v1',${tenantId})`;
          }
          if (scenario === 'audited-unknown') {
            const tampered = {
              ...fixture.configuration,
              items: fixture.configuration.items.map((item) => ({
                ...item,
                effects: item.effects.map((effect) =>
                  effect.operation.entrypointKey === 'demo.merchandise.import-source-catalog'
                    ? {
                        ...effect,
                        operation: { ...effect.operation, entrypointKey: 'demo.merchandise.unapproved-import' },
                      }
                    : effect,
                ),
              })),
            };
            const [{ change_token }] =
              yield* admin`update symmy_integration.job_routes set fixture_plan=${JSON.stringify(tampered)}::jsonb where tenant_id=${tenantId} and route_id=${routeId} returning change_token`.pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(TokenSchema)),
              );
            expectedChangeToken = change_token;
            yield* admin`insert into symmy_integration.route_enrollment_records(change,change_token,legal_entity_id,previous_change_token,previous_revision,reason,route_id,route_key,route_revision,stated_operator_ref,tenant_id)
          values('replace',${change_token},${fixture.legalEntityId},${fixture.token},'v5','Synthetic tampered audited route',${routeId},'productsBatch','v5','fixture:operator',${tenantId})`;
          }
          const before = yield* fixture.facts;
          const refused = yield* refusals(fixture.applyFeature(expectedChangeToken));
          expect(refused.length).toBeGreaterThan(0);
          expect(yield* fixture.facts).toEqual(before);
          expect(fixture.featureGrantCalls).toHaveLength(0);
        }
      }),
    60_000,
  );
});

it.layer(Layer.merge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer), standInDatabaseClock), {
  excludeTestServices: true,
})((suite) => {
  suite.effect(
    'serializes two concurrent native GTIN CAS changes; the second is stale even though the feature now exists',
    () =>
      Effect.gen(function* concurrentFeatureCas() {
        const fixture = yield* makeFeatureFixture();
        const before = yield* fixture.facts;
        const results = yield* Effect.all(
          [fixture.applyFeature().pipe(Effect.result), fixture.applyFeature().pipe(Effect.result)],
          { concurrency: 'unbounded' },
        );
        expect(EffectArray.sort(results.map(outcomeOf), Order.String)).toEqual([
          'change_token_not_current',
          'replaced',
        ]);
        const after = yield* fixture.facts;
        expect(after.audits).toBe(before.audits + 1);
        expect(after.bindings).toHaveLength(before.bindings.length + 3);
        expect(fixture.featureGrantCalls).toHaveLength(1);
      }),
    30_000,
  );

  suite.effect(
    'waits for the actual runtime admission snapshot lock and refuses the newly admitted unsettled work without rotating its epoch',
    () =>
      Effect.gen(function* admissionWinsFeatureRace() {
        const fixture = yield* makeFeatureFixture();
        const held = yield* Deferred.make<{ readonly allowed: boolean; readonly pid: number }>();
        const release = yield* Deferred.make<boolean>();
        const admission = yield* fixture
          .holdAdmission({ held, release, routeId: fixture.reference.routeId, snapshot: fixture.current })
          .pipe(Effect.forkScoped);
        const witness = yield* Deferred.await(held);
        expect(witness.allowed).toBe(true);
        // The fixture commits synthetic unsettled work while the admission's real SHARE fence is held.
        yield* fixture.pendingJob;
        const before = yield* fixture.facts;
        const feature = yield* fixture.applyFeature().pipe(Effect.result, Effect.forkScoped);
        const waiting = fixture.admin`select count(*)::int as waiting from pg_catalog.pg_stat_activity
      where wait_event_type='Lock' and ${witness.pid}=any(pg_catalog.pg_blocking_pids(pid))`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(WaitingSchema)),
          Effect.map(([row]) => row.waiting),
        );
        let blocked = yield* waiting;
        for (let poll = 0; poll < 100 && blocked === 0; poll += 1) {
          yield* Effect.sleep(Duration.millis(50));
          blocked = yield* waiting;
        }
        expect(blocked).toBe(1);
        yield* Deferred.succeed(release, true);
        expect(yield* Fiber.join(admission)).toBe(true);
        const outcome = yield* Fiber.join(feature);
        expect(
          Result.isFailure(outcome) && Schema.is(SymmyRouteEnrollmentRefused)(outcome.failure)
            ? outcome.failure.refusals.map((refusal) => refusal.code)
            : [],
        ).toContain('outstanding_work');
        expect(yield* fixture.facts).toEqual(before);
        expect(fixture.featureGrantCalls).toHaveLength(0);
      }),
    30_000,
  );
});
