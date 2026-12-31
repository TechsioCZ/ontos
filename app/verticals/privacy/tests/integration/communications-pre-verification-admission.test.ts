import { randomUUID } from 'node:crypto';

import {
  ActionAuthorizationPreflightDatabaseLive,
  ActionRuntime,
  ActiveApplicationCompositionService,
  ContextAccessLive,
  defineDatabaseIdentityEnrollment,
  makeActionRuntimeLive,
  makeActiveApplicationCompositionService,
  makeDatabaseIdentityEnrollmentLive,
  makeReadRuntimeLive,
  ReadRuntime,
  TenantModuleStateServiceLive,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import {
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
} from '@app/core-runtime/actions/runtime-wiring';
import {
  AccessDecisionGate,
  AccessDecisionLive,
  AccessDecisionLog,
  AccessIntent,
  AccessPrincipalKindSourceLive,
  AccessWorkloadBindingSourceLive,
  DecisionCheck,
  LegalEntityCandidates,
  makeAccessDecisionService,
} from '@app/core-runtime/access/enforcement';
import type { AccessDecisionService, AccessIntentSource } from '@app/core-runtime/access/enforcement';
import { AccessScopeIdSchema, LegalEntityIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  readVerifiedGatewayActor,
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { inertAccessEnforcementPorts } from '@app/core-runtime/testing/access-gate';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, ConfigProvider, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { ExternalObligationSchema } from '../../shared/domain/external-obligations.ts';
import type { ExternalObligation } from '../../shared/domain/external-obligations.ts';
import { recordExternalObligationAction } from '../../src/actions/record-external-obligation.action.ts';
import { PreVerificationBindingPolicySchema } from '../../shared/domain/pre-verification-binding.ts';
import { PrivacyAuthenticationNamespaceRegistryLive } from '../../api/auth/action-principal.ts';
import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { bindPreVerificationSubjectAction } from '../../src/actions/bind-pre-verification-subject.action.ts';
import { preVerificationEligibilityRead } from '../../src/api/pre-verification-eligibility.read.ts';
import { privacyRegistration } from '../../vertical.registration.ts';
import { derivePrivacyDsrOwnerContract, privacyModuleCallRouteLive } from '../support/dsr-obligation-native.ts';
import { ActionPermission } from '../../../../packages/core-runtime/src/permissions/service.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * #1752: WHO can ask Privacy's pre-verification Read and bind a subject as a registered workload. A Shell-only test would
 * not prove this: a principal that merely holds a receiver's workload key passes Core's gate as itself, so the handler is
 * the barrier.
 *
 * What is REAL: Core's Read and Action runtimes, scope resolution, module state, the access decision service over the
 * PostgreSQL principal-kind and workload-binding registry (including the live claimed delivery a worker call names),
 * Privacy's registration, Read and bind Action over Privacy's own table as the runtime role. What is scripted: the grant
 * engine answers "has" and every person is treated as granted (the worst case), the context is sealed here with exactly
 * the workload the Shell would sign (the Shell issuing it is not run) and the source execution fence the Shell opens at
 * admission is seeded. Every Privacy value is FICTIONAL.
 */

const ASK_KEY = 'privacy.core.communications-pre-verification-check';
const BIND_KEY = 'privacy.core.pre-verification-subject-source';
/** The keys under which the integration principals that started the deliveries were admitted. */
const COMMUNICATIONS_ORIGIN_KEY = 'communications.core.handoff-relay';
const AUTH_ORIGIN_KEY = 'commerce.customer-context.portal-auth-communication-relay';
const PURPOSE = 'fictional.source.verify';
const ACCOUNT_TYPE = 'fictional.portal-account';
const ACCOUNT = 'fictional-provider-subject-admission';

const operations = {
  ask: {
    declarationKey: 'privacy.core.pre-verification-eligibility.read',
    entrypointKey: 'privacy.core.api.pre-verification-eligibility',
    jobKey: 'communications.core.message-handoff',
    originKey: COMMUNICATIONS_ORIGIN_KEY,
    sourceAppId: 'communications',
    workerKey: 'communications.core.prepare-message-handoff',
    workerModuleKey: 'communications.core',
    workloadKey: ASK_KEY,
  },
  bind: {
    declarationKey: 'privacy.core.pre-verification-subject.bind',
    entrypointKey: 'privacy.core.bind-pre-verification-subject',
    jobKey: 'commerce.customer-context.submit-portal-auth-communication-request',
    originKey: AUTH_ORIGIN_KEY,
    sourceAppId: 'commerce-customer-context',
    workerKey: 'commerce.customer-context.submit-portal-auth-communication-request',
    workerModuleKey: 'commerce.customer-context',
    workloadKey: BIND_KEY,
  },
} as const;
type OperationName = keyof typeof operations;

/** Core's real decision service, except that every person calling as themselves holds the grant. */
const grantPeople = (real: AccessDecisionService): AccessDecisionService => ({
  decide: (input) =>
    input.scope.authMethod !== 'system' &&
    input.scope.principalId.startsWith('aaaaaaaa') &&
    readVerifiedGatewayActor(input.scope) === undefined
      ? Effect.succeed({ evidence: [], outcome: 'ALLOWED', reasons: [{ code: 'allow.granted' }], selectors: [] })
      : real.decide(input),
  decideMany: real.decideMany,
  list: real.list,
  listMany: real.listMany,
  listResolutions: real.listResolutions,
  rebind: (ports) => grantPeople(makeAccessDecisionService(ports)),
  selectableLegalEntities: real.selectableLegalEntities,
});
const everyPersonGranted = Layer.effect(AccessDecisionGate, AccessDecisionGate.pipe(Effect.map(grantPeople)));

const scopeOnlyAuthority: AccessIntentSource['authorityFor'] = (scope) => ({
  ...inertAccessEnforcementPorts().intent.authorityFor(scope),
  readScope: ({ holders }) => {
    const tenantId = TenantIdSchema.make(scope.tenantId);
    return Effect.succeed(
      Option.some({
        deadlines: [],
        holderDeadlines: holders.map((holder) => ({ deadlines: [], holder })),
        scope: { _tag: 'TenantContext' as const, tenantId },
        scopeId: AccessScopeIdSchema.make(randomUUID()),
        tenantId,
      }),
    );
  },
});
const scopeOnlyIntent = Layer.succeed(AccessIntent, {
  authorityFor: scopeOnlyAuthority,
  joined: () => ({ authorityFor: scopeOnlyAuthority }),
});

// Privacy serves from the shared runtime database identity, as its API composition enrolls it.
const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

const LEGAL_ENTITY_ID = LegalEntityIdSchema.make(randomUUID());

const accessPorts = Layer.mergeAll(
  scopeOnlyIntent,
  Layer.succeed(AccessDecisionLog, { record: () => Effect.void, recordAll: () => Effect.void }),
  Layer.succeed(LegalEntityCandidates, {
    listCandidateIds: () => Effect.succeed({ legalEntityIds: [LEGAL_ENTITY_ID] }),
  }),
  Layer.succeed(DecisionCheck, {
    checkBulk: (items) => Effect.succeed(items.map(() => ({ permissionship: 'has' as const }))),
  }),
  AccessPrincipalKindSourceLive,
  AccessWorkloadBindingSourceLive,
);

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

interface Principal {
  readonly authBindingId: string;
  readonly bindings: Readonly<Record<string, string>>;
  readonly principalId: string;
}

/** A person's id starts so the scripted grant knows a person from the integration principals. */
const personId = () => `aaaaaaaa-0000-4000-8000-${randomUUID().slice(24)}`;

const principal = (keys: readonly string[], principalId: string = randomUUID(), authBindingId = ''): Principal => ({
  authBindingId,
  bindings: Object.fromEntries(keys.map((key) => [key, randomUUID()])),
  principalId,
});

const seedTenant = Effect.fn('PrivacyAdmissionTest.seedTenant')(function* seed(revision: string) {
  const sql = yield* PgClient.PgClient;
  const tenantId = randomUUID();
  /** S_C and S_1: the system principals enrolled for the two jobs. */
  const askSystem = principal([ASK_KEY]);
  const bindSystem = principal([BIND_KEY]);
  /** I_C and I_P: the integration principals whose Actions started the deliveries; they must hold the receiver keys. */
  const handoffRelay = principal([COMMUNICATIONS_ORIGIN_KEY, ASK_KEY], randomUUID(), randomUUID());
  const sourceRelay = principal([AUTH_ORIGIN_KEY, ASK_KEY, BIND_KEY], randomUUID(), randomUUID());
  const person = principal([], personId(), randomUUID());
  const personWithKey = principal([], personId(), randomUUID());
  const unbound = principal([]);
  const principals = [
    { ...askSystem, kind: 'system', subjectType: '', systemWorkloadKey: operations.ask.jobKey },
    { ...bindSystem, kind: 'system', subjectType: '', systemWorkloadKey: operations.bind.jobKey },
    { ...handoffRelay, kind: 'integration', subjectType: 'api_key' },
    { ...sourceRelay, kind: 'integration', subjectType: 'api_key' },
    { ...person, kind: 'human', subjectType: 'user' },
    { ...personWithKey, kind: 'human', subjectType: 'api_key' },
    { ...unbound, kind: 'system', subjectType: '', systemWorkloadKey: 'fixture.unbound-job' },
  ] as const;
  const slug = `privacy-admission-${tenantId}`;
  yield* sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
    values (${tenantId}::uuid, ${slug}, 'FICTIONAL admission Tenant', 'active', 'en')`;
  yield* sql`insert into core.tenant_module_states (tenant_id, module_key, state)
    values (${tenantId}::uuid, 'privacy.core', 'active')`;
  for (const seeded of principals) {
    const systemWorkloadKey = seeded.kind === 'system' ? seeded.systemWorkloadKey : null;
    yield* sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
      values (${seeded.principalId}::uuid, ${tenantId}::uuid, ${seeded.kind}, 'FICTIONAL', 'active', ${systemWorkloadKey})`;
    if (seeded.subjectType !== '') {
      yield* sql`insert into core.principal_auth_bindings
        (principal_auth_binding_id, tenant_id, principal_id, provider, subject_type, provider_subject_id, status, authentication_namespace_id)
        values (${seeded.authBindingId}::uuid, ${tenantId}::uuid, ${seeded.principalId}::uuid, 'better_auth', ${seeded.subjectType}, ${seeded.principalId}, 'active', ${STAFF_AUTHENTICATION_NAMESPACE_ID})`;
    }
    for (const [workloadKey, incarnation] of Object.entries(seeded.bindings)) {
      yield* sql`insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
        values (${randomUUID()}::uuid, ${tenantId}::uuid, ${seeded.principalId}::uuid, ${workloadKey}, ${incarnation}::uuid, 'active')`;
    }
  }
  const claimDelivery = Effect.fn('PrivacyAdmissionTest.claimDelivery')(function* claim(name: OperationName) {
    const { workerKey, workerModuleKey } = operations[name];
    const [eventId, messageId, deliveryId] = [randomUUID(), randomUUID(), randomUUID()];
    const claimId = `admission-claim-${deliveryId}`;
    const topic = `${workerModuleKey}.admission-fixture.v1`;
    const subjectType = `${workerModuleKey}.admission-subject`;
    yield* sql`insert into core.domain_events (domain_event_id, tenant_id, producer_module_key, event_type, subject_module_key, subject_resource_type, subject_resource_id)
      values (${eventId}::uuid, ${tenantId}::uuid, ${workerModuleKey}, ${topic}, ${workerModuleKey}, ${subjectType}, ${deliveryId})`;
    yield* sql`insert into core.outbox_messages (outbox_message_id, tenant_id, domain_event_id, producer_module_key, topic)
      values (${messageId}::uuid, ${tenantId}::uuid, ${eventId}::uuid, ${workerModuleKey}, ${topic})`;
    yield* sql`insert into core.outbox_deliveries (outbox_delivery_id, outbox_message_id, worker_key, consumer_module_key, status, claimed_by, claimed_at, claim_expires_at)
      values (${deliveryId}::uuid, ${messageId}::uuid, ${workerKey}, ${workerModuleKey}, 'processing', ${claimId}, now(), now() + interval '10 minutes')`;
    return { claimId, deliveryId };
  });
  // the Tenant's access scope and its Ready fence, as the access bootstrap writes them (labelled test setup)
  const scopeId = randomUUID();
  yield* sql`insert into core.access_scopes (scope_id, tenant_id, tenant_context_id)
    values (${scopeId}::uuid, ${tenantId}::uuid, ${tenantId}::uuid)`;
  yield* sql`insert into core.access_scope_fences (tenant_id, scope_id, state, revision)
    values (${tenantId}::uuid, ${scopeId}::uuid, 'Ready', 1)`;
  /** The admission of each delivery, whose execution fence the Shell opens when it admits it (labelled test setup). */
  const admissions = { ask: randomUUID(), bind: randomUUID() };
  for (const admission of Object.values(admissions)) {
    yield* sql`insert into core.source_execution_fences (tenant_id, admission_invocation_id, state)
      values (${tenantId}::uuid, ${admission}::uuid, 'open')`;
  }
  return {
    admissions,
    askSystem,
    bindSystem,
    deliveries: { ask: yield* claimDelivery('ask'), bind: yield* claimDelivery('bind') },
    handoffRelay,
    person,
    personWithKey,
    revision,
    sourceRelay,
    tenantId,
    unbound,
  };
});

type Tenant = Effect.Success<ReturnType<typeof seedTenant>>;

const systemOf = (tenant: Tenant, name: OperationName) => (name === 'ask' ? tenant.askSystem : tenant.bindSystem);
const relayOf = (tenant: Tenant, name: OperationName) => (name === 'ask' ? tenant.handoffRelay : tenant.sourceRelay);

interface WorkloadCall {
  readonly mode?: 'admission' | 'worker';
  readonly operation: OperationName;
  readonly overrides?: Readonly<Record<string, string>>;
  readonly subject?: Principal;
}

/** The context the Shell signs for a registered workload call. */
const asWorkload = (tenant: Tenant, call: WorkloadCall): TrustedPrincipalContext => {
  const { mode = 'worker', operation, overrides = {}, subject = systemOf(tenant, call.operation) } = call;
  const target = operations[operation];
  const relay = relayOf(tenant, operation);
  const delivery = tenant.deliveries[operation];
  const claimed =
    mode === 'worker'
      ? {
          claimId: delivery.claimId,
          runReference: delivery.deliveryId,
          workerKey: target.workerKey,
          workerModuleKey: target.workerModuleKey,
        }
      : { runReference: randomUUID() };
  const bindingIncarnation = subject.bindings[target.workloadKey] ?? randomUUID();
  const workload = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    admissionInvocationId: tenant.admissions[operation],
    bindingIncarnation,
    declarationKey: target.declarationKey,
    entrypointKey: target.entrypointKey,
    jobKey: target.jobKey,
    legalEntityScope: 'optional',
    originalOwnerBindingIncarnation: bindingIncarnation,
    originalPrincipalId: relay.principalId,
    originalWorkloadBindingIncarnation: relay.bindings[target.originKey],
    originalWorkloadKey: target.originKey,
    schemaVersion: '1',
    sourceAppId: target.sourceAppId,
    sourceBuildMarker: 'fixture-build',
    sourceMode: mode,
    workloadKey: target.workloadKey,
    ...claimed,
    ...overrides,
  });
  return trustVerifiedGatewayPrincipalContext(
    Schema.decodeSync(TrustedPrincipalContextSchema)({
      authContextRef: `job:${target.jobKey}:run:${workload.runReference}`,
      authMethod: 'system',
      principalId: subject.principalId,
      tenantId: tenant.tenantId,
    }),
    tenant.revision,
    undefined,
    undefined,
    workload,
    undefined,
    undefined,
    undefined,
    'registered_workload',
  );
};

/** A person or integration principal calling as themselves, with a session or their own API key. */
const asThemselves = (
  tenant: Tenant,
  caller: Principal,
  authMethod: 'api_key' | 'session',
  legalEntity: { readonly legalEntityId?: string } = {},
) =>
  trustVerifiedGatewayPrincipalContext(
    Schema.decodeSync(TrustedPrincipalContextSchema)({
      authBindingId: caller.authBindingId,
      authContextRef: `fixture:${randomUUID()}`,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod,
      principalId: caller.principalId,
      tenantId: tenant.tenantId,
      ...legalEntity,
    }),
    tenant.revision,
  );

/** A FICTIONAL Privacy owner policy of one Tenant: test data, never a product value. */
const fictionalPolicy = (tenantId: string) => ({
  channelRefs: ['email'],
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  legalBasisRef: 'fictional-legal-basis:contract',
  policyRef: 'fictional-policy:admission',
  revision: 'fictional-r1',
  scope: {
    controllerRef: 'fictional-controller',
    dataCategoryRefs: ['fictional:contact'],
    operation: 'FICTIONAL_SEND',
    processingScopeRef: { scopeId: 'fictional-scope', scopeType: 'privacy.processing-scope' },
    purposeRef: 'fictional-purpose',
    purposeVersionId: 'fictional-purpose-v1',
    recipientRefs: ['fictional.communications'],
  },
  sourceModuleId: 'commerce.customer-context',
  sourcePurposeRef: PURPOSE,
  sourceResourceType: ACCOUNT_TYPE,
  tenantId,
  validUntil: '2099-01-01T00:00:00.000Z',
});

const source = { moduleId: 'commerce.customer-context', resourceId: ACCOUNT, resourceType: ACCOUNT_TYPE } as const;
const bindPayload = {
  occurrence: { occurrenceId: 'fictional-issuance', validUntil: '2099-01-01T00:00:00.000Z' },
  source,
  sourcePurposeRef: PURPOSE,
} as const;

const connect = (url: string) =>
  Layer.build(PgClient.layer({ url: Redacted.make(url) }).pipe(Layer.provideMerge(Reactivity.layer)));

const transport = () => ({ correlationId: randomUUID(), targetModuleKey: 'privacy.core' });

const world = Effect.gen(function* admissionWorld() {
  const { contract } = yield* derivePrivacyDsrOwnerContract();
  const shellDeployment = { appId: 'shell-super-app', buildMarker: 'shell-fixture-build' } as const;
  const shellDocument = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    contributionAbi: { id: 'ontos.shell-contributions', version: '1' },
    coreCapabilities: contract.manifest.requirements?.coreCapabilities ?? [],
    deployment: shellDeployment,
    schemaVersion: '2',
  });
  const snapshot = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: [contract],
    publishedShellRuntime: { document: shellDocument, receiverDeployment: shellDeployment },
    validityMs: 3_600_000,
  });
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'implementation-1752-privacy-admission',
  });
  const admin = yield* connect(isolated.connections.admin.connectionString);
  const executor = yield* testCoreDatabase.pipe(
    Effect.provideContext(yield* connect(isolated.connections.runtime.connectionString)),
  );
  const persistence = Layer.succeed(CoreDatabase, { executor });
  const access = everyPersonGranted.pipe(
    Layer.provide(AccessDecisionLive),
    Layer.provideMerge(accessPorts),
    Layer.provide(persistence),
  );
  const moduleState = ModuleStateGateLive.pipe(
    Layer.provide(TenantModuleStateServiceLive.pipe(Layer.provide(persistence))),
  );
  const composition = Layer.succeed(
    ActiveApplicationCompositionService,
    makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
  );
  const shared = Layer.mergeAll(
    persistence,
    composition,
    moduleState,
    ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleState)),
    OperationalScopeResolverLive.pipe(Layer.provide(Layer.mergeAll(persistence, ContextAccessLive, access))),
    ContextAccessLive,
    access,
    NodeCrypto.layer,
  ).pipe(Layer.provideMerge(databaseIdentitiesLive));
  const runtimes = yield* Layer.build(
    Layer.mergeAll(
      makeReadRuntimeLive(ultramodernDeliveryUnit, privacyRegistration).pipe(Layer.provide(privacyModuleCallRouteLive)),
      makeActionRuntimeLive(ultramodernDeliveryUnit, privacyRegistration).pipe(
        Layer.provide(
          Layer.mergeAll(
            ActionAuthorizationPreflightDatabaseLive.pipe(Layer.provide(persistence)),
            // the grant engine is scripted to ALLOW: the worst case for a refusal
            Layer.succeed(ActionPermission, { checkActionPermission: () => Effect.succeed('allowed' as const) }),
            ActionRepositoryLive,
          ),
        ),
      ),
    ).pipe(Layer.provide(shared)),
  );
  const tenant = yield* seedTenant(snapshot.composition.revision).pipe(Effect.provideContext(admin));
  const otherTenant = yield* seedTenant(snapshot.composition.revision).pipe(Effect.provideContext(admin));
  const policies = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(PreVerificationBindingPolicySchema)))(
    yield* Schema.decodeUnknownEffect(Schema.Array(PreVerificationBindingPolicySchema))([
      fictionalPolicy(tenant.tenantId),
      fictionalPolicy(otherTenant.tenantId),
    ]),
  );
  const environment = Context.merge(
    yield* Layer.build(
      Layer.mergeAll(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES: policies })),
        // how Privacy's own deployment admits the authentication namespaces of the people who call it
        PrivacyAuthenticationNamespaceRegistryLive,
      ),
    ),
    runtimes,
  );

  /** The bind Action: the bound subject, or the closed failure that refused it. */
  const bind = (principalContext: TrustedPrincipalContext) =>
    Effect.gen(function* runBind() {
      const actions = yield* ActionRuntime;
      return yield* actions.runAction({
        payload: bindPayload,
        principal: principalContext,
        registration: bindPreVerificationSubjectAction,
        transport: { ...transport(), idempotencyKey: randomUUID() },
      });
    }).pipe(
      Effect.match({
        onFailure: (error) => ({ answer: Option.none(), refused: Option.some(error._tag) }),
        onSuccess: (answer) => ({ answer: Option.some(answer), refused: Option.none<string>() }),
      }),
      Effect.provideContext(environment),
    );

  /** The eligibility Read about one bound subject: its answer, or the closed failure that refused it. */
  const ask = (principalContext: TrustedPrincipalContext, bindingRef: string) =>
    Effect.gen(function* runAsk() {
      const reads = yield* ReadRuntime;
      return yield* reads.runRead({
        input: {
          bindingRef,
          channel: 'email',
          consumerModuleId: 'communications.core',
          intendedUse: { ref: 'fictional-policy:admission', version: 'fictional-r1' },
          recipientRef: source,
          sourcePurposeRef: PURPOSE,
        },
        principal: principalContext,
        registration: preVerificationEligibilityRead,
        transport: transport(),
      });
    }).pipe(
      Effect.match({
        onFailure: (error) => ({ answer: Option.none(), refused: Option.some(error._tag) }),
        onSuccess: (answer) => ({ answer: Option.some(answer), refused: Option.none<string>() }),
      }),
      Effect.provideContext(environment),
    );

  const recordObligation = (
    principalContext: TrustedPrincipalContext,
    obligation: ExternalObligation,
    idempotencyKey: string,
  ) =>
    Effect.gen(function* runRecordObligation() {
      const actions = yield* ActionRuntime;
      return yield* actions.runAction({
        payload: { obligation },
        principal: principalContext,
        registration: recordExternalObligationAction,
        transport: { ...transport(), idempotencyKey },
      });
    }).pipe(
      Effect.match({
        onFailure: (error) => ({ error: Option.some(error), outcome: error._tag }),
        onSuccess: () => ({ error: Option.none(), outcome: 'COMMITTED' }),
      }),
      Effect.provideContext(environment),
    );

  return { admin, ask, bind, otherTenant, recordObligation, tenant };
});

const REFUSAL = /^(?:ReadPermissionDenied|ActionPermissionDenied|OperationAccessDenied|OperationContextDenied)$/u;

/** Every way a caller that may not use an operation presents itself. */
const refusedCallers = (
  tenant: Tenant,
  otherTenant: Tenant,
  operation: OperationName,
): readonly (readonly [string, TrustedPrincipalContext])[] => [
  ['a person holding the grant', asThemselves(tenant, tenant.person, 'session')],
  ["a person's API key", asThemselves(tenant, tenant.personWithKey, 'api_key')],
  ["the handoff relay's own API key", asThemselves(tenant, tenant.handoffRelay, 'api_key')],
  ["the source relay's own API key, which holds the receiver key", asThemselves(tenant, tenant.sourceRelay, 'api_key')],
  ['another calling app', asWorkload(tenant, { operation, overrides: { sourceAppId: 'party-registry' } })],
  ['another workload key', asWorkload(tenant, { operation, overrides: { workloadKey: AUTH_ORIGIN_KEY } })],
  ['a principal without the binding', asWorkload(tenant, { operation, subject: tenant.unbound })],
  // the delivery, bindings and principal belong to the other Tenant; the call claims this one
  ['a workload bound in another Tenant', asWorkload(tenant, { operation, subject: systemOf(otherTenant, operation) })],
];

it.layer(Layer.merge(platform, standInDatabaseClock), { excludeTestServices: true })(
  'Who may bind and ask as a registered workload (#1752)',
  (suite) => {
    // one world: each isolated database clone takes tens of seconds
    suite.effect(
      'admits only the registered workloads: the source worker to bind and Communications to ask, at handoff and intake',
      () =>
        Effect.gen(function* admission() {
          const { ask, bind, otherTenant, tenant } = yield* world;
          const bound = yield* bind(asWorkload(tenant, { operation: 'bind' }));
          expect(bound.refused).toEqual(Option.none());
          const { bindingRef } = Option.getOrThrow(bound.answer);
          for (const mode of ['worker', 'admission'] as const) {
            const answer = yield* ask(asWorkload(tenant, { mode, operation: 'ask' }), bindingRef);
            expect(answer.refused).toEqual(Option.none());
            expect(Option.getOrThrow(answer.answer)).toMatchObject({ outcome: 'ALLOWED' });
          }
          for (const [why, principalContext] of refusedCallers(tenant, otherTenant, 'ask')) {
            const outcome = yield* ask(principalContext, bindingRef);
            // refused by Core's gate, or answered with no evaluation and no reason by Privacy's own caller check
            const answered = Option.getOrUndefined(outcome.answer);
            if (answered === undefined) {
              expect([why, REFUSAL.test(Option.getOrElse(outcome.refused, () => 'ANSWERED'))]).toEqual([why, true]);
            } else {
              expect([why, answered]).toEqual([
                why,
                { evaluatedAt: expect.any(String), outcome: 'DENIED', reason: 'AUTHORITY_NOT_CURRENT' },
              ]);
            }
          }
          for (const [why, principalContext] of refusedCallers(tenant, otherTenant, 'bind')) {
            const outcome = yield* bind(principalContext);
            expect([why, Option.isNone(outcome.answer)]).toEqual([why, true]);
            expect([why, Option.getOrElse(outcome.refused, () => 'ANSWERED')]).toEqual([
              why,
              expect.stringMatching(/PermissionDenied|AccessDenied|ContextDenied|PreVerificationBindingRejected/u),
            ]);
          }
        }),
      240_000,
    );
  },
);

it.layer(Layer.merge(platform, standInDatabaseClock), { excludeTestServices: true })(
  'A repeated obligation write through the Action runtime (#1790)',
  (suite) => {
    suite.effect(
      'writes once per key and admits an unverified declaration naming the holder on a new revision (#2382)',
      () =>
        Effect.gen(function* replay() {
          const { admin, recordObligation, tenant } = yield* world;
          const measureId = 'fictional-measure:replay';
          yield* Effect.gen(function* seedMeasure() {
            const sql = yield* PgClient.PgClient;
            yield* sql`insert into core.legal_entities
              (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
            values (${LEGAL_ENTITY_ID}::uuid, ${tenant.tenantId}::uuid, 'FICTIONAL', 'CZ', 'fictional-1790', 'active')`;
            // the Legal Entity's access scope and Ready fence, which a person's Action pins its authority to
            const scopeId = randomUUID();
            yield* sql`insert into core.access_scopes (scope_id, tenant_id, legal_entity_id)
            values (${scopeId}::uuid, ${tenant.tenantId}::uuid, ${LEGAL_ENTITY_ID}::uuid)`;
            yield* sql`insert into core.access_scope_fences (tenant_id, scope_id, state, revision)
            values (${tenant.tenantId}::uuid, ${scopeId}::uuid, 'Ready', 1)`;
            yield* sql`insert into privacy.privacy_measure_dispatches
              (measure_id, tenant_id, legal_entity_id, handoff_record, idempotency_key, status)
            values (${measureId}, ${tenant.tenantId}::uuid, ${LEGAL_ENTITY_ID}::uuid, '{}'::jsonb, ${measureId}, 'PENDING')`;
          }).pipe(Effect.provideContext(admin));
          const obligation = yield* Schema.decodeUnknownEffect(ExternalObligationSchema)({
            affectedScopeRefs: ['fictional-scope-a'],
            createdAt: '2026-11-01T10:00:00.000Z',
            evidence: [],
            executionStatus: 'PENDING',
            forwardingStatus: 'ACKNOWLEDGED',
            measureId,
            notificationStatus: 'ACKNOWLEDGED',
            obligationId: 'fictional-obligation-replay',
            processingRelationshipRef: 'fictional-disclosure',
            provenanceRefs: ['fictional-activity'],
            reason: null,
            requiredResult: 'fictional downstream restriction',
            responsibleOwnerRef: null,
            revision: 1,
            roleHolder: { holderKnown: true, holderRef: 'fictional-processor', role: 'PROCESSOR', unknownReason: null },
            sourceDecisionRef: 'fictional-decision',
            sourceDecisionRevision: 1,
            subjectRef: 'fictional-subject',
            tenantId: tenant.tenantId,
            updatedAt: '2026-11-01T10:00:00.000Z',
          });
          const caller = asThemselves(tenant, tenant.person, 'session', { legalEntityId: LEGAL_ENTITY_ID });
          const key = randomUUID();

          const first = yield* recordObligation(caller, obligation, key);
          expect([first.outcome, first.error]).toEqual(['COMMITTED', Option.none()]);
          // the reply was lost: the caller sends the same request again
          const repeated = yield* recordObligation(caller, obligation, key);
          expect(repeated.outcome).toBe('ActionAlreadyCommitted');
          const changed = { ...obligation, requiredResult: 'fictional notification' };
          expect(yield* recordObligation(caller, changed, key)).toMatchObject({ outcome: 'ActionRequestHashConflict' });

          const stored = Effect.gen(function* storedObligations() {
            const sql = yield* PgClient.PgClient;
            return yield* sql<{ readonly invocation: string; readonly record: unknown; readonly revision: number }>`
            select action_invocation_id::text as invocation, revision, obligation_record as record from privacy.external_obligations
             where tenant_id = ${tenant.tenantId}::uuid and legal_entity_id = ${LEGAL_ENTITY_ID}::uuid`;
          }).pipe(Effect.provideContext(admin));
          const rows = yield* stored;
          expect(rows).toMatchObject([{ record: obligation, revision: 1 }]);
          // the repeat names the very invocation that wrote the row
          expect(Option.getOrUndefined(repeated.error)).toMatchObject({ invocationId: rows[0]?.invocation });

          // #2382. A grant to record a result does not authenticate the evidence's declared issuer.
          const claim = (issuerRef: string): ExternalObligation => ({
            ...obligation,
            evidence: [
              {
                issuerRef,
                kind: 'EXECUTION_EFFECT',
                observedAt: '2026-11-01T10:05:00.000Z',
                ref: 'fictional-result',
                targetRef: 'fictional-scope-a',
              },
            ],
            executionStatus: 'ACHIEVED',
            revision: 2,
            updatedAt: '2026-11-01T10:05:00.000Z',
          });
          expect((yield* recordObligation(caller, claim(tenant.person.principalId), randomUUID())).outcome).toBe(
            'PrivacyActionRejected',
          );
          expect(yield* stored).toEqual(rows);
          const declared = claim('fictional-processor');
          expect((yield* recordObligation(caller, declared, randomUUID())).outcome).toBe('COMMITTED');
          expect(yield* stored).toMatchObject([{ record: declared, revision: 2 }]);
        }),
      240_000,
    );
  },
);
