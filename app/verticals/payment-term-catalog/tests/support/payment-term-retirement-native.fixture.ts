import { createHash, randomUUID } from 'node:crypto';
import {
  defineScopedRoutine,
  makeActiveApplicationCompositionService,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  OntosModuleDeploymentContractSchema,
  OntosShellRuntimeContractSchema,
  runAction,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { PaymentTermRetirementReservationOperationSchema } from '@app/customer-payment-term-contracts/reserve-payment-term-retirement';
import {
  ReservePaymentTermRetirementPayloadSchema,
  ReservePaymentTermRetirementResultSchema,
} from '@app/customer-payment-term-contracts/reserve-payment-term-retirement';
import { PaymentTermAffectedUseAssessmentRequestSchema } from '@app/customer-payment-term-contracts/payment-term-affected-use-assessment';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, Layer, Option, Redacted, Result, Schema, Stream } from 'effect';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { expect } from 'effect-rstest';

import { CustomerContextGatewayCredentialService } from '../../shared/domain/customer-context-gateway-credential.ts';
import { createPaymentTermAction } from '../../src/actions/create-payment-term.action.ts';
import {
  RetirePaymentTermPayloadSchema,
  retirePaymentTermAction,
} from '../../src/actions/retire-payment-term.action.ts';
import { customerPaymentTermRetirementAuthorityFromEnvironment } from '../../src/integrations/customer-payment-term-retirement.ts';
import {
  PaymentTermRetirementSettlements,
  PaymentTermRetirementSettlementsLive,
  paymentTermRetirementSettlementKey,
  reserveFencedRetirement,
  settlePaymentTermRetirementAttempt,
} from '../../src/integrations/customer-payment-term-retirement-settlement.ts';
import { paymentTermCatalogPersistenceForScope } from '../../src/persistence/payment-term-catalog-persistence.ts';
import { paymentTermCatalogRegistration } from '../../vertical.registration.ts';

/**
 * #1807 native scenario: the public Payment Term retirement Action on a real Core runtime, Postgres and SpiceDB,
 * with a real Payment Term Catalog owner and the real Customer Context reservation routine behind a
 * fault-injecting receiver. Substituted: the Customer Context Action wrapper and gateway credential (the receiver
 * applies the owner routine in its own transaction and keeps the same-key saved reply an Action replay returns)
 * and the affected-use read (the receiver verifies the caller's claim; no Accepted Order owner exists here).
 */
const reservationRow = Schema.Struct({ outcome: Schema.String, payload: Schema.Unknown });
const reserveRoutine = defineScopedRoutine({
  name: 'reserve_payment_term_retirement',
  ownerModuleKey: 'commerce.customer-context',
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
type ReservationRow = typeof reservationRow.Type;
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

const uuidFromKey = (key: string) => {
  const hex = createHash('sha256').update(key).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const transport = (idempotencyKey: string, correlationId: string = randomUUID()) => ({
  correlationId,
  idempotencyKey,
  targetModuleKey: 'payment.term-catalog',
});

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
const refusalTags = {
  404: 'ReservePaymentTermRetirementActionNotFoundProblem',
  409: 'ReservePaymentTermRetirementActionConflictProblem',
  422: 'ReservePaymentTermRetirementActionIneligibleProblem',
} as const;
const refusalProblem = (status: 404 | 409 | 422) =>
  HttpServerResponse.jsonUnsafe(
    {
      _tag: refusalTags[status],
      detail: 'Refused',
      status,
      title: 'Refused',
      type: 'https://ontos.dev/problems/refused',
    },
    { status },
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
    readonly admin: { readonly connectionString: string };
    readonly runtime: { readonly connectionString: string };
  },
) {
  const child = yield* ChildProcess.make('mise', ['exec', '--', 'pnpm', '--filter', packageName, 'db:migrate'], {
    cwd: new URL('../../../../', import.meta.url).pathname,
    env: {
      APP_ENV_PATH: '/dev/null',
      DATABASE_ADMIN_URL: connections.admin.connectionString,
      DATABASE_URL: connections.runtime.connectionString,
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
      new URL('derive-module-contracts.mts', import.meta.url).pathname,
      'payment-term-catalog',
      'commerce-customer-context',
    ],
    {
      cwd: new URL('../../../../', import.meta.url).pathname,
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
  yield* migrateOwner('@app/payment-term-catalog', isolated.connections);
  yield* migrateOwner('@app/commerce-customer-context', isolated.connections);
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
      // A second company of the same Tenant, for the reservation another company's aborted attempt left behind.
      actionKeys: [createPaymentTermAction.descriptor.actionKey, retirePaymentTermAction.descriptor.actionKey],
      additionalLegalEntity: 'same-tenant',
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      allowedAudiences: ['payment-term-catalog'],
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: snapshot.composition.revision,
      expectedDeployment: catalogContract.deployment,
      moduleKeys: ['payment.term-catalog', 'commerce.customer-context'],
      ownerRegistration: paymentTermCatalogRegistration,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    }),
    (resource) => resource.close().pipe(Effect.orDie),
  );
  const runtimeLayer = Layer.mergeAll(
    fixture.layer,
    FetchHttpClient.layer,
    NodeCrypto.layer,
    PaymentTermRetirementSettlementsLive,
    Layer.succeed(CustomerContextGatewayCredentialService, {
      // The credential names the company it was issued for, as the real one would.
      issue: ({ scope }) => Effect.succeed(Redacted.make(`native-credential.${scope.legalEntityId}`)),
    }),
  );
  const scenarioScope = yield* Effect.scope;
  const buildRuntime = Effect.suspend(() =>
    Layer.buildWithMemoMap(runtimeLayer, Layer.makeMemoMapUnsafe(), scenarioScope),
  );
  let context = yield* buildRuntime;
  const secondaryLegalEntityId = (yield* Effect.fromNullishOr(fixture.secondaryLegalEntity).pipe(Effect.orDie))
    .legalEntityId;

  // --- Customer Context receiver ------------------------------------------------------------------------------
  const server = yield* HttpServer.HttpServer;
  if (!Schema.is(Schema.Struct({ port: Schema.Number }))(server.address)) {
    return yield* Effect.die('Missing receiver port');
  }
  const origin = `http://127.0.0.1:${server.address.port}`;
  let armed: Option.Option<Fault> = Option.none();
  let governance: 'REJECT' | 'UNAVAILABLE' | 'VERIFY' = 'VERIFY';
  let down = false;
  let releaseDown = false;
  let lostReserveReplies = 0;
  let duringAssessment = Option.none<Effect.Effect<unknown, unknown>>();
  const requests: Operation[] = [];
  const injected: Fault[] = [];
  const saved = new Map<string, ReservationRow>();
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
  const applyReservation = (input: { readonly actionInvocationId: string; readonly body: ReservationTarget }) =>
    fixture
      .prepareOwner((transaction) => transaction.invoke(reserveRoutine, [routineInput(input)]), 'required')
      .pipe(Effect.provideContext(context));
  /** The same owner routine under the second company's scope; the fixture's own producer is bound to the first. */
  const applySecondaryReservation = (input: {
    readonly actionInvocationId: string;
    readonly body: ReservationTarget;
  }) =>
    adminSql.withTransaction(
      adminSql`select set_config('ontos.tenant_id', ${fixture.tenantId}, true),
        set_config('ontos.legal_entity_id', ${secondaryLegalEntityId}, true)`.pipe(
        Effect.andThen(
          adminSql<ReservationRow>`select outcome, payload
            from commerce_customer_context.reserve_payment_term_retirement(
              ${fixture.tenantId}::uuid, ${secondaryLegalEntityId}::uuid,
              ${JSON.stringify(routineInput(input))}::jsonb)`,
        ),
      ),
    );
  const reserve = Effect.fn('PaymentTermRetirement.receiveReservation')(function* reserve(
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const body = yield* request.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ReservePaymentTermRetirementPayloadSchema)),
    );
    const key = request.headers['idempotency-key'] ?? '';
    requests.push(body.operation);
    if (down || (releaseDown && body.operation === 'RELEASE')) {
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
    // A committed Customer Context invocation answers a same-key retry with its saved reply.
    const replay = saved.get(key);
    const apply = (request.headers['authorization'] ?? '').endsWith(secondaryLegalEntityId)
      ? applySecondaryReservation
      : applyReservation;
    const applied =
      replay ?? (yield* apply({ actionInvocationId: uuidFromKey(key), body }).pipe(Effect.map(([row]) => row)));
    if (applied === undefined) {
      return refusalProblem(422);
    }
    if (replay === undefined && ['COMMITTED', 'RELEASED', 'RESERVED'].includes(applied.outcome)) {
      saved.set(key, applied);
    }
    if (Option.isSome(fault)) {
      return unavailableProblem();
    }
    if (body.operation === 'RESERVE' && lostReserveReplies > 0) {
      lostReserveReplies -= 1;
      return unavailableProblem();
    }
    if (applied.outcome === 'CONFLICT') {
      return refusalProblem(409);
    }
    if (applied.outcome === 'NOT_FOUND') {
      return refusalProblem(404);
    }
    if (applied.outcome === 'INVALID_REQUEST') {
      return refusalProblem(422);
    }
    // The public result schema is strict about the instant, as the owner's own persistence is.
    return yield* Schema.decodeUnknownEffect(ReservePaymentTermRetirementResultSchema)(applied.payload).pipe(
      Effect.flatMap(Schema.encodeEffect(ReservePaymentTermRetirementResultSchema)),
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
  // The generated Customer Context client resolves its relative owner prefix against the ambient location, so the
  // receiver is addressed without changing product code. Restored when the scenario closes.
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { origin, pathname: '/' },
    writable: true,
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      if (previousLocation === undefined) {
        Reflect.deleteProperty(globalThis, 'location');
      } else {
        Object.defineProperty(globalThis, 'location', previousLocation);
      }
    }),
  );

  // --- Action execution -----------------------------------------------------------------------------------------
  const principal = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
  let sequence = 0;
  const createTerm = Effect.fn('PaymentTermRetirement.createTerm')(function* createTerm() {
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
      principal,
      registration: createPaymentTermAction,
      transport: transport(randomUUID()),
    }).pipe(Effect.provideContext(context));
  });
  const retire = (
    term: { readonly metadataRevision: number; readonly paymentTermRef: unknown },
    key: string,
    overrides: {
      readonly correlationId?: string;
      readonly expectedMetadataRevision?: number;
      readonly inUse?: boolean;
    } = {},
  ) =>
    runAction({
      payload: retirePayload(term, overrides),
      principal,
      registration: retirePaymentTermAction,
      transport: transport(key, overrides.correlationId),
      // A transport that asks gets the saved reply of an invocation that already committed, as an HTTP caller does.
      savedReply: 'answer',
    }).pipe(Effect.provideContext(context), Effect.result);
  /** A fresh Core scope: each attempt of an invocation resolves its own, which is what tells attempts apart. */
  const freshScope = () =>
    fixture
      .prepareOwner((_transaction, scope) => Effect.succeed(scope), 'required')
      .pipe(Effect.provideContext(context));
  /** The handler's reservation step and the hook, driven by hand so an interleaving of two attempts is exact. */
  const reserveAs = (
    scope: Effect.Success<ReturnType<typeof freshScope>>,
    term: { readonly paymentTermRef: Parameters<typeof reserveFencedRetirement>[2]['paymentTermRef'] },
    invocationId: string,
  ) =>
    customerPaymentTermRetirementAuthorityFromEnvironment(scope).pipe(
      Effect.flatMap((authority) =>
        reserveFencedRetirement(scope, authority, {
          actionInvocationId: invocationId,
          effectiveAt: EFFECTIVE_AT,
          equivalentPaymentTermRefs: [term.paymentTermRef],
          paymentTermRef: term.paymentTermRef,
          reason: 'Interleaved attempt',
        }),
      ),
      Effect.provideContext(context),
    );
  const hookAs = (
    scope: Effect.Success<ReturnType<typeof freshScope>>,
    term: { readonly metadataRevision: number; readonly paymentTermRef: unknown },
    invocationId: string,
    outcome: 'DefinitelyUncommitted' | 'Interrupted',
  ) =>
    settlePaymentTermRetirementAttempt({
      actionInvocationId: invocationId,
      compositionRevision: 'c'.repeat(64),
      outcome: { _tag: outcome },
      payload: Schema.decodeUnknownSync(RetirePaymentTermPayloadSchema)(retirePayload(term)),
      scope,
    }).pipe(Effect.provideContext(context));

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
        Effect.provideContext(context),
        Effect.map((current) => current.pipe(Option.map((definition) => definition.lifecycle.state))),
      );
  /** Which company holds each reservation of a term, and in what state. */
  const reservationOwners = (resourceId: string) =>
    adminSql<{ readonly legalEntityId: string; readonly lifecycle: string }>`
      select legal_entity_id::text as "legalEntityId", lifecycle
      from commerce_customer_context.payment_term_retirement_reservations
      where tenant_id = ${fixture.tenantId}::uuid and payment_term_resource_ids @> array[${resourceId}]::text[]
      order by created_at`;
  /** Whether another session could lock the term's row now; the Catalog keeps it while a retirement works. */
  const termLockable = (resourceId: string) =>
    adminSql`select 1 from payment_term_catalog.payment_terms
      where tenant_id = ${fixture.tenantId}::uuid and payment_term_id = ${resourceId}::uuid for update nowait`.pipe(
      Effect.result,
      Effect.map(Result.isSuccess),
    );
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
  /** New runtimes, pools and an empty ledger over the same database, as a restarted process would have. */
  const restart = () =>
    Effect.gen(function* restartRuntime() {
      const ledger = Context.get(context, PaymentTermRetirementSettlements);
      context = yield* buildRuntime;
      expect(Context.get(context, PaymentTermRetirementSettlements)).not.toBe(ledger);
    });
  /** The process forgets every reservation it recorded, as a restart or a retry on another replica would. */
  const loseLedger = Effect.fn('PaymentTermRetirement.loseLedger')(function* loseLedger() {
    const ledger = Context.get(context, PaymentTermRetirementSettlements);
    const invocations = yield* adminSql<{ readonly id: string }>`
      select action_invocation_id::text as id from core.action_invocations
      where tenant_id = ${fixture.tenantId}::uuid and action_key = ${retirePaymentTermAction.descriptor.actionKey}`;
    for (const { id } of invocations) {
      const key = paymentTermRetirementSettlementKey(fixture.tenantId, id);
      const record = yield* ledger.recall(key);
      if (Option.isSome(record)) {
        yield* ledger.forget(key, record.value);
      }
    }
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
    arm: (fault: Fault) => {
      armed = Option.some(fault);
    },
    createProfile,
    createTerm,
    direct,
    duringAssessment: (effect: Effect.Effect<unknown, unknown>) => {
      duringAssessment = Option.some(effect);
    },
    fixture,
    freshScope,
    grant,
    hookAs,
    injected: () => injected.length,
    lifecycleOf,
    lookup,
    loseLedger,
    reservationOwners,
    reservations,
    reserveAs,
    reset: () => {
      releaseDown = false;
      lostReserveReplies = 0;
      armed = Option.none();
      governance = 'VERIFY';
      down = false;
      duringAssessment = Option.none();
      requests.length = 0;
      injected.length = 0;
    },
    restart,
    retire,
    retiredEvents,
    secondaryLegalEntityId,
    sent: () => [...requests],
    setDown: (value: boolean) => {
      down = value;
    },
    setGovernance: (value: 'REJECT' | 'UNAVAILABLE' | 'VERIFY') => {
      governance = value;
    },
    setLostReserveReplies: (count: number) => {
      lostReserveReplies = count;
    },
    setReleaseDown: (value: boolean) => {
      releaseDown = value;
    },
    termLockable,
  };
});

export const ScenarioLive = Layer.effect(Scenario, makeScenario());
