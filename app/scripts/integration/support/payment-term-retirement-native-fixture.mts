import { randomUUID } from 'node:crypto';
import {
  ActionAuthorizationPreflight,
  ActionAuthorizationPreflightDatabaseLive,
  CoreDatabasePool,
  CorePersistenceLive,
  DATABASE_POOLS,
  DatabaseConfig,
  defineScopedRoutine,
  makeActiveApplicationCompositionService,
  parseDatabaseConfig,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  OntosModuleDeploymentContractSchema,
  OntosShellRuntimeContractSchema,
  runAction,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture, makeLiveOperationFixtureRuntime } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { PaymentTermRetirementReservationOperationSchema } from '../../../packages/customer-payment-term-contracts/src/apis/reserve-payment-term-retirement.ts';
import {
  ReservePaymentTermRetirementPayloadSchema,
  ReservePaymentTermRetirementResultSchema,
} from '../../../packages/customer-payment-term-contracts/src/apis/reserve-payment-term-retirement.ts';
import { reservePaymentTermRetirementAction } from '../../../verticals/commerce-customer-context/src/actions/reserve-payment-term-retirement.action.ts';
import { mapReservePaymentTermRetirementActionProblem } from '../../../verticals/commerce-customer-context/api/reserve-payment-term-retirement-action-problems.ts';
import { commerceCustomerContextRegistration } from '../../../verticals/commerce-customer-context/vertical.registration.ts';
import { PaymentTermAffectedUseAssessmentRequestSchema } from '../../../packages/customer-payment-term-contracts/src/apis/payment-term-affected-use-assessment.ts';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, Layer, Option, Redacted, Result, Schema, Stream } from 'effect';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { expect } from 'effect-rstest';

import { withFixtureStaffWriters } from '../../../packages/core-runtime/src/testing/staff-writers.ts';
import { CustomerContextGatewayCredentialService } from '../../../verticals/payment-term-catalog/shared/domain/customer-context-gateway-credential.ts';
import { createPaymentTermAction } from '../../../verticals/payment-term-catalog/src/actions/create-payment-term.action.ts';
import { retirePaymentTermAction } from '../../../verticals/payment-term-catalog/src/actions/retire-payment-term.action.ts';
import { PaymentTermRetirementAttemptsLive } from '../../../verticals/payment-term-catalog/src/integrations/customer-payment-term-retirement-settlement.ts';
import { PaymentTermRetirementPreflightLive } from '../../../verticals/payment-term-catalog/src/integrations/payment-term-retirement-preflight.ts';
import { paymentTermCatalogPersistenceForScope } from '../../../verticals/payment-term-catalog/src/persistence/payment-term-catalog-persistence.ts';
import { paymentTermCatalogRegistration } from '../../../verticals/payment-term-catalog/vertical.registration.ts';

/**
 * #1807 native scenario: the public Payment Term retirement Action and the Customer Context reservation Action, each
 * on its own owner's real Core runtime over one Postgres and SpiceDB, with the retirement preflight production
 * installs. Between them an in-process HTTP receiver injects faults. Substituted: the gateway credential and the
 * HTTP principal check (the credential only names the company), the access gate's answer, and the affected-use read
 * (the receiver verifies the caller's claim; no Accepted Order owner exists here).
 */
const CUSTOMER_CONTEXT = 'commerce.customer-context';
const reservationRow = Schema.Struct({ outcome: Schema.String, payload: Schema.Unknown });
const reserveRoutine = defineScopedRoutine({
  name: 'reserve_payment_term_retirement',
  ownerModuleKey: CUSTOMER_CONTEXT,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: reservationRow,
  routineKey: 'test.payment-term-retirement.reserve',
  schema: 'commerce_customer_context',
});

type Operation = typeof PaymentTermRetirementReservationOperationSchema.Type;
type ReservationRequest = typeof ReservePaymentTermRetirementPayloadSchema.Type;
/** What the owner routine reads of a request: the term identities, never the whole public reference. */
type ReservationTarget = Pick<ReservationRequest, 'effectiveAt' | 'operation' | 'reason'> & {
  readonly creationKey?: string | undefined;
  readonly equivalentPaymentTermRefs: readonly Pick<ReservationRequest['paymentTermRef'], 'resourceId'>[];
  readonly paymentTermRef: Pick<ReservationRequest['paymentTermRef'], 'resourceId'>;
  readonly reservationRef?: string | undefined;
};
/** `DROP_REQUEST` never reaches the owner; `LOST_ACK` applies the effect and drops the reply. Both fire once. */
export interface Fault {
  readonly mode: 'DROP_REQUEST' | 'LOST_ACK';
  readonly operation: Operation;
}
const RESERVE_PATH = '/actions/reserve-payment-term-retirement';
const AFFECTED_USE_PATH = '/reads/payment-term-affected-use-assessment';
const EFFECTIVE_AT = '2030-01-01T00:00:00.000Z';

const transport = (
  idempotencyKey: string,
  correlationId: string = randomUUID(),
  targetModuleKey = 'payment.term-catalog',
) => ({ correlationId, idempotencyKey, targetModuleKey });

const unavailableProblem = () =>
  HttpServerResponse.jsonUnsafe(
    {
      _tag: 'ReservePaymentTermRetirementActionUnavailableProblem',
      detail: 'Unavailable',
      retryable: true,
      status: 503,
      title: 'Unavailable',
      type: 'https://ontos.dev/problems/unavailable',
    },
    { status: 503 },
  );

const retirePayload = (
  term: { readonly metadataRevision: number; readonly paymentTermRef: unknown },
  overrides: { readonly expectedMetadataRevision?: number; readonly inUse?: boolean } = {},
) => ({
  affectedUseAssessment: {
    currentCustomerEntitlementCount: overrides.inUse === true ? 1 : 0,
    evidenceReference: 'native-1807-evidence',
    observedAt: '2026-12-01T00:00:00.000Z',
    openPurchaseCount: 0,
  },
  affectedUseDisposition: { kind: 'REJECT_IF_IN_USE' },
  effectiveAt: EFFECTIVE_AT,
  expectedMetadataRevision: overrides.expectedMetadataRevision ?? term.metadataRevision,
  paymentTermRef: term.paymentTermRef,
  reason: 'Retire with injected Customer Context faults',
});

const migrateOwner = Effect.fn('PaymentTermRetirement.migrateOwner')(function* migrateOwner(
  packageName: string,
  connections: {
    readonly admin: Redacted.Redacted;
    readonly runtime: Redacted.Redacted;
  },
) {
  const child = yield* ChildProcess.make('mise', ['exec', '--', 'pnpm', '--filter', packageName, 'db:migrate'], {
    cwd: new URL('../../../', import.meta.url).pathname,
    env: {
      APP_ENV_PATH: '/dev/null',
      DATABASE_ADMIN_URL: Redacted.value(connections.admin),
      DATABASE_URL: Redacted.value(connections.runtime),
    },
    extendEnv: true,
    stderr: 'pipe',
    stdin: 'ignore',
    stdout: 'pipe',
  });
  const [status] = yield* Effect.all([child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)], {
    concurrency: 3,
  });
  expect(Number(status)).toBe(0);
});

/** Exact source-derived contracts of both owners, derived in one child (it shares one Core module instance). */
const deriveContracts = Effect.fn('PaymentTermRetirement.deriveContracts')(function* deriveContracts() {
  const derivation = yield* ChildProcess.make(
    'mise',
    [
      'exec',
      '--',
      'node',
      new URL('../../../verticals/payment-term-catalog/tests/support/derive-module-contracts.mts', import.meta.url)
        .pathname,
      'payment-term-catalog',
      'commerce-customer-context',
    ],
    {
      cwd: new URL('../../../', import.meta.url).pathname,
      extendEnv: true,
      stderr: 'pipe',
      stdin: 'ignore',
      stdout: 'pipe',
    },
  );
  const [status, output] = yield* Effect.all(
    [
      derivation.exitCode,
      derivation.stdout.pipe(Stream.decodeText(), Stream.runCollect),
      Stream.runDrain(derivation.stderr),
    ],
    { concurrency: 3 },
  );
  expect(Number(status)).toBe(0);
  const [catalogDocument = '', customerDocument = ''] = output.join('').trim().split('\n');
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema));
  return {
    catalogContract: yield* decode(catalogDocument),
    catalogDocument,
    customerContract: yield* decode(customerDocument),
    customerDocument,
  };
});

export class Scenario extends Context.Service<Scenario, Effect.Success<ReturnType<typeof makeScenario>>>()(
  '@app/payment-term-catalog/tests/PaymentTermRetirementScenario',
) {}

const makeScenario = Effect.fn('PaymentTermRetirement.scenario')(function* makeScenario() {
  const { catalogContract, catalogDocument, customerContract, customerDocument } = yield* deriveContracts();
  const shellDeployment = { appId: 'shell-super-app', buildMarker: 'shell-native-1807' } as const;
  const shellRuntimeDocument = yield* Schema.encodeEffect(Schema.fromJsonString(OntosShellRuntimeContractSchema))({
    contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
    coreCapabilities: [
      ...new Map(
        [catalogContract, customerContract]
          .flatMap((contract) => contract.manifest.requirements?.coreCapabilities ?? [])
          .map((capability) => [capability.id, capability] as const),
      ).values(),
    ],
    deployment: shellDeployment,
    schemaVersion: '2',
  });
  const snapshot = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: [catalogDocument, customerDocument],
    publishedShellRuntime: { document: shellRuntimeDocument, receiverDeployment: shellDeployment },
    validityMs: 3_600_000,
  }).pipe(Effect.flatMap(validateActiveApplicationCompositionSnapshot));
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'stabilization-1807-payment-term-retirement',
  });
  yield* isolated.migrateCoreSchema();
  const migrationConnections = {
    admin: Redacted.make(isolated.connections.admin.connectionString),
    runtime: Redacted.make(isolated.connections.runtime.connectionString),
  };
  yield* migrateOwner('@app/payment-term-catalog', migrationConnections);
  yield* migrateOwner('@app/commerce-customer-context', migrationConnections);
  yield* isolated.publishInitialComposition(snapshot);
  const adminServices = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
      Layer.provideMerge(Reactivity.layer),
    ),
  );
  const adminSql = Context.get(adminServices, SqlClient.SqlClient);
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      // A second company of the same Tenant, with its own terms and reservations.
      actionKeys: [
        createPaymentTermAction.descriptor.actionKey,
        retirePaymentTermAction.descriptor.actionKey,
        reservePaymentTermRetirementAction.descriptor.actionKey,
      ],
      additionalLegalEntity: 'same-tenant',
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      allowedAudiences: ['payment-term-catalog'],
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: snapshot.composition.revision,
      expectedDeployment: catalogContract.deployment,
      moduleKeys: ['payment.term-catalog', CUSTOMER_CONTEXT],
      ownerRegistration: paymentTermCatalogRegistration,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    }),
    (resource) => resource.close().pipe(Effect.orDie),
  );
  // Customer Context's own deployment: the same Tenant and database, its registration and its own pool.
  const customerDeployment = yield* makeLiveOperationFixtureRuntime({
    applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    configuration: fixture.runtimeHandoff.configuration,
    expectedDeployment: customerContract.deployment,
    handoff: fixture.runtimeHandoff,
    ownerRegistration: commerceCustomerContextRegistration,
    runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
  });
  const server = yield* HttpServer.HttpServer;
  if (!Schema.is(Schema.Struct({ port: Schema.Number }))(server.address)) {
    return yield* Effect.die('Missing receiver port');
  }
  const origin = `http://127.0.0.1:${server.address.port}`;
  const credentialLive = Layer.succeed(CustomerContextGatewayCredentialService, {
    // The credential names the company it was issued for, and the receiver of this release, as the real one would.
    issue: ({ scope }) =>
      Effect.succeed({
        baseUrl: new URL(origin),
        compositionRevision: snapshot.composition.revision,
        credential: Redacted.make(`native-credential.${scope.legalEntityId}`),
      }),
  });
  const scenarioScope = yield* Effect.scope;
  /** The Catalog deployment; `preflight` off is a composition that forgot to install the reservation step. */
  const databaseConfig = Layer.effect(
    DatabaseConfig,
    parseDatabaseConfig({ DATABASE_URL: isolated.connections.runtime.connectionString }),
  );
  const buildRuntime = Effect.fn('PaymentTermRetirement.buildRuntime')(function* buildRuntime(preflight: boolean) {
    const memo = Layer.makeMemoMapUnsafe();
    const customer = yield* Layer.buildWithMemoMap(customerDeployment.layer, memo, scenarioScope);
    const attemptsLive = PaymentTermRetirementAttemptsLive.pipe(
      Layer.provide(ActionAuthorizationPreflightDatabaseLive),
      Layer.provide(CorePersistenceLive),
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
      Layer.provide(databaseConfig),
    );
    const ownerServices = Layer.mergeAll(attemptsLive, credentialLive, NodeCrypto.layer, FetchHttpClient.layer);
    const reservationStep = PaymentTermRetirementPreflightLive.pipe(Layer.provideMerge(ownerServices));
    const catalog = yield* Layer.buildWithMemoMap(
      preflight ? fixture.layer.pipe(Layer.provideMerge(reservationStep)) : Layer.merge(fixture.layer, ownerServices),
      memo,
      scenarioScope,
    );
    return { catalog, customer };
  });
  let runtimes = yield* buildRuntime(true);
  const secondaryLegalEntityId = (yield* Effect.fromNullishOr(fixture.secondaryLegalEntity).pipe(Effect.orDie))
    .legalEntityId;
  // --- Customer Context receiver ------------------------------------------------------------------------------
  let armed: Option.Option<Fault> = Option.none();
  let governance: 'REJECT' | 'UNAVAILABLE' | 'VERIFY' = 'VERIFY';
  let down = false;
  let releaseDown = false;
  let lostReserveReplies = 0;
  let droppedReserves = 0;
  let afterReserve = Option.none<Effect.Effect<unknown, unknown>>();
  const before = new Map<Operation, Effect.Effect<unknown, unknown>>();
  let duringAssessment = Option.none<Effect.Effect<unknown, unknown>>();
  const requests: Operation[] = [];
  const injected: Fault[] = [];
  /** Owner calls made while the Catalog held the Tenant row or the term's row. */
  const lockedCalls: Operation[] = [];
  const principal = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
  const termLockable = (resourceId: string) =>
    adminSql`select 1 from payment_term_catalog.payment_terms
      where tenant_id = ${fixture.tenantId}::uuid and payment_term_id = ${resourceId}::uuid for update nowait`.pipe(
      Effect.result,
      Effect.map(Result.isSuccess),
    );
  const tenantLockable = adminSql`select 1 from core.tenants
    where tenant_id = ${fixture.tenantId}::uuid for no key update nowait`.pipe(
    Effect.result,
    Effect.map(Result.isSuccess),
  );
  const routineInput = (input: { readonly actionInvocationId: string; readonly body: ReservationTarget }) => ({
    actionInvocationId: input.actionInvocationId,
    actorPrincipalId: fixture.manager.principalId,
    creationKey: input.body.creationKey ?? null,
    effectiveAt: input.body.effectiveAt,
    operation: input.body.operation,
    paymentTermResourceIds: [
      ...new Set([input.body.paymentTermRef, ...input.body.equivalentPaymentTermRefs].map((ref) => ref.resourceId)),
    ].toSorted((left, right) => left.localeCompare(right)),
    reason: input.body.reason,
    reservationRef: input.body.reservationRef ?? null,
  });
  /** The owner routine called straight, as a late or foreign caller would reach it. */
  const applyReservation = (input: { readonly actionInvocationId: string; readonly body: ReservationTarget }) =>
    fixture
      .prepareOwner((transaction) => transaction.invoke(reserveRoutine, [routineInput(input)]), 'required')
      .pipe(Effect.provideContext(runtimes.catalog));
  /** Customer Context's reservation Action, as its public route runs it for the company the credential names. */
  const reserve = Effect.fn('PaymentTermRetirement.receiveReservation')(function* reserve(
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const body = yield* request.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ReservePaymentTermRetirementPayloadSchema)),
    );
    requests.push(body.operation);
    const tenantFree = yield* tenantLockable;
    if (!tenantFree || !(yield* termLockable(body.paymentTermRef.resourceId))) {
      lockedCalls.push(body.operation);
    }
    if (down || (releaseDown && body.operation === 'RELEASE')) {
      return unavailableProblem();
    }
    if (body.operation === 'RESERVE' && droppedReserves > 0) {
      droppedReserves -= 1;
      return unavailableProblem();
    }
    const fault = armed.pipe(Option.filter((candidate) => candidate.operation === body.operation));
    if (Option.isSome(fault)) {
      armed = Option.none();
      injected.push(fault.value);
      if (fault.value.mode === 'DROP_REQUEST') {
        return unavailableProblem();
      }
    }
    const queued = before.get(body.operation) ?? Effect.void;
    before.delete(body.operation);
    yield* queued;
    const answered = yield* runAction({
      payload: yield* Schema.encodeEffect(ReservePaymentTermRetirementPayloadSchema)(body),
      principal: {
        ...fixture.manager,
        legalEntityId: (request.headers['authorization'] ?? '').split('.').at(-1) ?? '',
      },
      registration: reservePaymentTermRetirementAction,
      savedReply: 'answer',
      transport: transport(request.headers['idempotency-key'] ?? '', randomUUID(), CUSTOMER_CONTEXT),
    }).pipe(Effect.provideContext(runtimes.customer), Effect.result);
    if (Option.isSome(fault)) {
      return unavailableProblem();
    }
    if (body.operation === 'RESERVE' && Result.isSuccess(answered)) {
      if (lostReserveReplies > 0) {
        lostReserveReplies -= 1;
        return unavailableProblem();
      }
      if (Option.isSome(afterReserve)) {
        const interleaved = afterReserve.value;
        afterReserve = Option.none();
        yield* interleaved;
      }
    }
    if (Result.isFailure(answered)) {
      const problem = mapReservePaymentTermRetirementActionProblem(answered.failure);
      return HttpServerResponse.jsonUnsafe(problem, { status: problem.status });
    }
    return yield* Schema.encodeEffect(ReservePaymentTermRetirementResultSchema)(answered.success).pipe(
      Effect.flatMap((encoded) => HttpServerResponse.json(encoded)),
    );
  });
  yield* server.serve(
    Effect.gen(function* receive() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { pathname } = new URL(request.url, origin);
      if (pathname.endsWith(AFFECTED_USE_PATH)) {
        const claim = yield* request.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(PaymentTermAffectedUseAssessmentRequestSchema)),
        );
        if (Option.isSome(duringAssessment)) {
          yield* duringAssessment.value.pipe(Effect.ignore);
        }
        if (governance === 'UNAVAILABLE') {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: 'PaymentTermAffectedUseAssessmentUnavailableProblem',
              detail: 'Unavailable',
              retryable: true,
              status: 503,
              title: 'Unavailable',
              type: 'https://ontos.dev/problems/unavailable',
            },
            { status: 503 },
          );
        }
        return governance === 'REJECT'
          ? yield* HttpServerResponse.json({ kind: 'REJECTED', reason: 'Native governance rejection' })
          : yield* HttpServerResponse.json({
              assessment: claim.claimedAssessment,
              disposition: claim.claimedDisposition,
              kind: 'VERIFIED',
            });
      }
      return pathname.endsWith(RESERVE_PATH) ? yield* reserve(request) : HttpServerResponse.empty({ status: 404 });
    }),
  );
  // --- Action execution -----------------------------------------------------------------------------------------
  const actorOf = (legalEntityId: string) => ({ ...fixture.manager, legalEntityId });
  let sequence = 0;
  const createTerm = Effect.fn('PaymentTermRetirement.createTerm')(function* createTerm(
    legalEntityId: string = fixture.legalEntityId,
  ) {
    sequence += 1;
    return yield* runAction({
      payload: {
        activeFrom: '2020-01-01T00:00:00.000Z',
        code: `NATIVE_${sequence}`,
        description: 'Native retirement recovery witness',
        name: `Native ${sequence}`,
        reason: 'Create the real owner Payment Term',
        semantics: {
          calculationRuleVersion: 2,
          calendarRule: 'CALENDAR_DAYS',
          days: sequence,
          dueDateAnchor: 'INVOICE_ISSUE_DATE',
          kind: 'NET_DAYS',
        },
      },
      principal: actorOf(legalEntityId),
      registration: createPaymentTermAction,
      transport: transport(randomUUID()),
    }).pipe(withFixtureStaffWriters, Effect.provideContext(runtimes.catalog));
  });
  const retire = (
    term: { readonly metadataRevision: number; readonly paymentTermRef: unknown },
    key: string,
    overrides: {
      readonly correlationId?: string;
      readonly expectedMetadataRevision?: number;
      readonly inUse?: boolean;
      readonly legalEntityId?: string;
    } = {},
  ) =>
    runAction({
      payload: retirePayload(term, overrides),
      principal: overrides.legalEntityId === undefined ? principal : actorOf(overrides.legalEntityId),
      registration: retirePaymentTermAction,
      transport: transport(key, overrides.correlationId),
      // A transport that asks gets the saved reply of an invocation that already committed, as an HTTP caller does.
      savedReply: 'answer',
    }).pipe(withFixtureStaffWriters, Effect.provideContext(runtimes.catalog), Effect.result);
  /** The reservation step Core runs before the transaction, as it asks it for one request. */
  const preflightOutcome = (proposeIntent: boolean) =>
    fixture
      .prepareOwner((_transaction, scope) => Effect.succeed(scope), 'required')
      .pipe(
        Effect.flatMap((scope) =>
          Effect.fromOption(Context.getOption(runtimes.catalog, ActionAuthorizationPreflight)).pipe(
            Effect.flatMap((preflight) =>
              preflight.prepare({
                actionInvocationId: randomUUID(),
                actionKey: retirePaymentTermAction.descriptor.actionKey,
                correlationId: scope.correlationId,
                payload: {},
                principal,
                proposeIntent,
                scope,
              }),
            ),
          ),
        ),
        Effect.provideContext(runtimes.catalog),
        Effect.map(({ outcome }) => outcome),
      );

  // --- Observation ----------------------------------------------------------------------------------------------
  const reservations = (resourceId: string) =>
    adminSql<{ readonly lifecycle: string; readonly reservation: string }>`
      select lifecycle, payment_term_retirement_reservation_id::text as reservation
      from commerce_customer_context.payment_term_retirement_reservations
      where tenant_id = ${fixture.tenantId}::uuid and payment_term_resource_ids @> array[${resourceId}]::text[]
      order by created_at`;
  const lifecycleOf = (resourceId: string) =>
    fixture
      .prepareOwner(
        (transaction, scope) =>
          paymentTermCatalogPersistenceForScope(transaction, scope).pipe(
            Effect.flatMap((catalog) => catalog.getCurrent(resourceId)),
          ),
        'required',
      )
      .pipe(
        Effect.provideContext(runtimes.catalog),
        Effect.map((current) => current.pipe(Option.map((definition) => definition.lifecycle.state))),
      );
  /** Which company holds each reservation of a term, and in what state. */
  const reservationOwners = (resourceId: string) =>
    adminSql<{ readonly legalEntityId: string; readonly lifecycle: string }>`
      select legal_entity_id::text as "legalEntityId", lifecycle
      from commerce_customer_context.payment_term_retirement_reservations
      where tenant_id = ${fixture.tenantId}::uuid and payment_term_resource_ids @> array[${resourceId}]::text[]
      order by created_at`;
  const createProfile = () => {
    const id = randomUUID();
    return adminSql`insert into commerce_customer_context.customer_profiles
      (customer_profile_id, tenant_id, legal_entity_id, profile_kind)
      values (${id}::uuid, ${fixture.tenantId}::uuid, ${fixture.legalEntityId}::uuid, 'RETAIL')`.pipe(Effect.as(id));
  };
  /** A customer's use of a term, inserted as the owner's tables see it; the reservation guard decides. */
  const grant = (input: {
    readonly from: string;
    readonly profileId: string;
    readonly resourceId: string;
    readonly to: string | null;
  }) =>
    adminSql`insert into commerce_customer_context.customer_payment_term_entitlements
      (tenant_id, legal_entity_id, customer_profile_id, payment_term_resource_id, payment_term_semantic_revision,
       effective_from, effective_to, revision, action_invocation_id, actor_principal_id)
      values (${fixture.tenantId}::uuid, ${fixture.legalEntityId}::uuid, ${input.profileId}::uuid, ${input.resourceId},
       'rev-1', ${input.from}::timestamptz, ${input.to}::timestamptz, 1, ${randomUUID()}::uuid,
       ${fixture.manager.principalId}::uuid)`.pipe(Effect.result);
  /** New runtimes and pools over the same database, as a restarted process would have. */
  const restart = () =>
    Effect.gen(function* restartRuntime() {
      runtimes = yield* buildRuntime(true);
    });
  /** From here the Catalog runs without the reservation step, until the next restart. */
  const forgetReservationStep = () =>
    Effect.gen(function* withoutPreflight() {
      runtimes = yield* buildRuntime(false);
    });
  const retiredEvents = () =>
    adminSql<{ readonly count: number }>`
      select count(*)::integer as count from core.domain_events
      where tenant_id = ${fixture.tenantId}::uuid and event_type = 'payment.term-catalog.payment-term-retired.v1'`.pipe(
      Effect.map(([row]) => row?.count ?? 0),
    );
  /** A reservation operation applied straight to the owner routine, as a late or foreign caller would. */
  const direct = (input: {
    readonly creationKey?: string | undefined;
    readonly operation: Operation;
    readonly reservationRef?: string | undefined;
    readonly resourceIds: readonly string[];
  }) =>
    applyReservation({
      actionInvocationId: randomUUID(),
      body: {
        creationKey: input.creationKey,
        effectiveAt: EFFECTIVE_AT,
        equivalentPaymentTermRefs: input.resourceIds.slice(1).map((resourceId) => ({ resourceId })),
        operation: input.operation,
        paymentTermRef: { resourceId: input.resourceIds[0] ?? '' },
        reason: 'Late or foreign reservation caller',
        reservationRef: input.reservationRef,
      },
    }).pipe(Effect.map(([row]) => row?.outcome));
  /** The owner's own statement of the instant a reservation fences, to prove its canonical form. */
  const lookup = (input: { readonly creationKey?: string; readonly resourceId: string }) =>
    applyReservation({
      actionInvocationId: randomUUID(),
      body: {
        creationKey: input.creationKey,
        effectiveAt: EFFECTIVE_AT,
        equivalentPaymentTermRefs: [],
        operation: 'LOOKUP',
        paymentTermRef: { resourceId: input.resourceId },
        reason: 'Owner lookup',
      },
    }).pipe(Effect.map(([row]) => row));
  return {
    adminSql,
    /** Runs once, after the owner applied the next RESERVE and before its reply leaves. */
    afterReserve: (effect: Effect.Effect<unknown, unknown>) => {
      afterReserve = Option.some(effect);
    },
    arm: (fault: Fault) => {
      armed = Option.some(fault);
    },
    /** A reconciliation that lands outside the term's own row, as the revision check cannot see it. */
    alias: (aliasResourceId: string, canonicalResourceId: string) =>
      adminSql`insert into payment_term_catalog.payment_term_aliases
        (tenant_id, legal_entity_id, alias_payment_term_id, canonical_payment_term_id, reason, action_invocation_id,
         acting_principal_id)
        values (${fixture.tenantId}::uuid, ${fixture.legalEntityId}::uuid, ${aliasResourceId}::uuid,
         ${canonicalResourceId}::uuid, 'Native reconciliation', ${randomUUID()}::uuid,
         ${fixture.manager.principalId}::uuid)`,
    /** Runs once, before the owner applies the next COMMIT. */
    beforeCommit: (effect: Effect.Effect<unknown, unknown>) => {
      before.set('COMMIT', effect);
    },
    /** Runs once, before the owner applies the next RESERVE. */
    beforeReserve: (effect: Effect.Effect<unknown, unknown>) => {
      before.set('RESERVE', effect);
    },
    createProfile,
    createTerm,
    direct,
    duringAssessment: (effect: Effect.Effect<unknown, unknown>) => {
      duringAssessment = Option.some(effect);
    },
    fixture,
    forgetReservationStep,
    grant,
    injected: () => injected.length,
    lifecycleOf,
    lockedCalls: () => [...lockedCalls],
    lookup,
    preflightOutcome,
    reservationOwners,
    reservations,
    reset: () => {
      releaseDown = false;
      lostReserveReplies = 0;
      droppedReserves = 0;
      armed = Option.none();
      governance = 'VERIFY';
      down = false;
      duringAssessment = Option.none();
      afterReserve = Option.none();
      before.clear();
      requests.length = 0;
      injected.length = 0;
      lockedCalls.length = 0;
    },
    restart,
    retire,
    retiredEvents,
    scope: scenarioScope,
    secondaryLegalEntityId,
    sent: () => [...requests],
    setDown: (value: boolean) => {
      down = value;
    },
    setGovernance: (value: 'REJECT' | 'UNAVAILABLE' | 'VERIFY') => {
      governance = value;
    },
    /** The next `count` RESERVE requests never reach the owner. */
    setDroppedReserves: (count: number) => {
      droppedReserves = count;
    },
    setLostReserveReplies: (count: number) => {
      lostReserveReplies = count;
    },
    setReleaseDown: (value: boolean) => {
      releaseDown = value;
    },
    tenantLockable,
    termLockable,
  };
});

export const ScenarioLive = Layer.effect(Scenario, makeScenario());
