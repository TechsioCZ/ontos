import { randomUUID } from 'node:crypto';

import {
  defineTenantModuleEntrypoint,
  loadActiveApplicationComposition,
  OntosOperationContractSchema,
} from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { extractOutboxWorkerSubscriptions } from '@app/core-runtime/outbox/worker';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { Clock, ConfigProvider, Context, DateTime, Effect, Layer, Option, Ref, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { Duration, Scope } from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import type { ChildProcessSpawner } from 'effect/process';
import { expect, it } from 'effect-rstest';

import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import { allowOwnerAuthorizationOverlay } from '../../../../packages/core-runtime/src/access/enforcement/owner-overlay.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { loadDatabaseConnectionPair } from '../../../../packages/core-runtime/src/db/config.ts';
import {
  accessScopeFences,
  accessScopes,
  actionInvocations,
  coreRelations,
  outboxDeliveries,
  outboxMessages,
  principalAuthBindings,
  principals,
  sourceExecutionFences,
  tenantModuleStates,
  tenants,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import { getVerticalRuntimeOutboxWorkers } from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import { bindAccessGate } from '../../../../packages/core-runtime/src/operations/access-gate.ts';
import type { AccessEnforcementPorts } from '../../../../packages/core-runtime/src/operations/access-gate.ts';
import { resolveDeadOutboxDelivery } from '../../../../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import { makeOutboxRepository } from '../../../../packages/core-runtime/src/outbox/repository.ts';
import { makeOutboxRuntime } from '../../../../packages/core-runtime/src/outbox/runtime.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import { openActionRuntimeOptions } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { makeNativeOutboxWorkerFixture } from '../../../../packages/core-runtime/tests/support/outbox-worker-native-fixture.ts';
import { PortalAuthIssuanceRefSchema } from '../../shared/portal-auth-communications.ts';
import { relayCounterpartyInvitationCommunicationAction } from '../../src/actions/relay-counterparty-invitation-communication.action.ts';
import { counterpartyInvitationCommunicationRequest } from '../../src/invitation-communications/communication-request.ts';
import { relayPortalAuthCommunicationRequestAction } from '../../src/actions/relay-portal-auth-communication-request.action.ts';
import type { PortalAuthIssuance } from '../../src/portal-auth/communications/issuance.ts';
import { portalAuthCommunicationRequest } from '../../src/portal-auth/communications/request.ts';
import { PortalAuthCommunicationSourceGatewayLive } from '../../src/workers/portal-auth-communication-source-gateway.ts';
import { PortalAuthPreVerificationPrivacyGatewayLive } from '../../src/workers/portal-auth-pre-verification-privacy-gateway.ts';
import type { PortalAuthSubmission } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import { CommercePortalAuthCommunicationDecisionReporter } from '../../src/portal-auth/communications/decision-report.ts';
import { preVerificationBindPayloadOf } from '../../src/portal-auth/communications/pre-verification-privacy-binding.ts';
import { submitCounterpartyInvitationCommunicationRequestWorker } from '../../src/workers/submit-counterparty-invitation-communication-request.worker.ts';
import { submitPortalAuthCommunicationRequestWorker } from '../../src/workers/submit-portal-auth-communication-request.worker.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * #1406 D1 (review A1, A3): the production hops of the Portal Auth transport after the Auth-local outbox, on native PostgreSQL.
 *
 * What is REAL: the `relay-portal-auth-communication-request` Action through Core's own Action runtime under Core's real access
 * decision service (its declared registered workload `commerce.customer-context.portal-auth-communication-relay`), the Domain
 * Event and Outbox Message Core commits for it, Core's own outbox matching, claim, lease, retry, deferral and dead-letter
 * settlement of that delivery, the module's registered `submit-portal-auth-communication-request` worker, and its production
 * source gateway (`PortalAuthCommunicationSourceGatewayLive`) and Privacy bind gateway
 * (`PortalAuthPreVerificationPrivacyGatewayLive`): the delegated registered-workload requests they send to the Shell and the
 * public Action calls they send to Communications and Privacy, over real HTTP.
 *
 * LABELLED: the workload registry port answers the relay principal's workload in ONE Tenant (Core's registry would, under
 * row-level security); the Shell and Communications are one loopback HTTP peer that records what it is sent, issues a FICTIONAL
 * token and answers 503 for a scripted outage (or a FICTIONAL stored decision). The Shell sealing the worker's delivery and the
 * Communications handler's admission of that sealed caller are NOT run here: they are proven by Communications'
 * `registered-source-worker-admission.test.ts` (Core's access decision and the real handler) and the D1 E2E suites.
 */

const RELAY_WORKLOAD = 'commerce.customer-context.portal-auth-communication-relay';
const MODULE = 'commerce.customer-context';
const TOPIC = 'commerce.customer-context.portal-auth-communication-requested.v1';
const WORKER_KEY = 'commerce.customer-context.submit-portal-auth-communication-request';
const INVITATION_RELAY_WORKLOAD = 'commerce.customer-context.counterparty-invitation-communication-relay';
const INVITATION_TOPIC = 'commerce.customer-context.counterparty-invitation-communication-requested.v1';
const INVITATION_OBSERVATION_TOPIC =
  'commerce.customer-context.counterparty-invitation-communication-observation-requested.v1';
const INVITATION_WORKER_KEY = 'commerce.customer-context.submit-counterparty-invitation-communication-request';
const SUBMIT_PATH = '/communications/actions/submit-communication-request';
const BIND_PATH = '/privacy/actions/bind-pre-verification-subject';
const DELEGATION_PATH = '/shell-super-app-api/auth/delegated/gateway-context';
const SHELL_PREFIX = '/shell-super-app-api';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const native = <A, E>(
  effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope>,
) => Effect.scoped(effect).pipe(Effect.provide(services));

/** One request the loopback Shell/Communications peer received. */
interface Received {
  readonly authorization: string | undefined;
  readonly body: unknown;
  readonly idempotencyKey: string | undefined;
  readonly path: string;
}

const JsonSchema = Schema.fromJsonString(Schema.Unknown);
const CommunicationsAudienceSchema = Schema.Struct({ audience: Schema.Literal('communications') });
const ClaimedSubjectSchema = Schema.Struct({
  subject: Schema.Struct({ claimId: Schema.String.pipe(Schema.brand('OutboxClaimId')) }),
});

/** How the loopback Communications peer refuses a submission, if it does. */
const SubmitRefusalSchema = Schema.Literals(['key-conflict', 'refused']);
type SubmitRefusal = typeof SubmitRefusalSchema.Type;

/**
 * The Shell and Communications as ONE loopback HTTP peer (labelled): the Shell issues a FICTIONAL delegated token for the
 * admitted release, and Communications answers 503 while `outage` says so, then one FICTIONAL stored decision.
 */
const servePeers = Effect.fnUntraced(function* servePeers(
  compositionRevision: string,
  outage: Ref.Ref<number>,
  tenantId: string,
  refusal: SubmitRefusal | undefined,
  bindReplyWithheld: boolean,
) {
  const received = yield* Ref.make<readonly Received[]>([]);
  const answeredBinds = yield* Ref.make(0);
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
    HttpServerRequest.HttpServerRequest.use((request) =>
      Effect.gen(function* answer() {
        const text = yield* request.text;
        const path = new URL(request.url, 'http://peer.test').pathname;
        yield* Ref.update(received, (all) => [
          ...all,
          {
            authorization: request.headers['authorization'],
            body: Schema.decodeUnknownOption(JsonSchema)(text).pipe(Option.getOrUndefined),
            idempotencyKey: request.headers['idempotency-key'],
            path,
          },
        ]);
        if (path === DELEGATION_PATH) {
          return yield* HttpServerResponse.json({
            apiBaseUrl: '/communications-api',
            compositionRevision,
            // a fixed far-future expiry (2099-01-01): the peer's token never depends on this live test's clock
            expiresAt: 4_070_908_800,
            token: 'fictional-delegated-workload-token',
          });
        }
        if (path.endsWith(BIND_PATH)) {
          const earlierBinds = yield* Ref.getAndUpdate(answeredBinds, (count) => count + 1);
          if (bindReplyWithheld && earlierBinds > 0) {
            // Core's published answer for a committed bind whose saved reply it does not replay now
            return yield* HttpServerResponse.json(
              {
                _tag: 'BindPreVerificationSubjectActionAlreadyCommittedProblem',
                code: 'action_already_committed',
                detail: 'Fictional withheld reply',
                invocationId: 'fictional-invocation',
                resolution: 'REFRESH_GOVERNED_READS',
                retryCommand: false,
                status: 409,
                title: 'Action already committed',
                type: 'about:blank',
              },
              { contentType: 'application/problem+json', status: 409 },
            );
          }
          // a FICTIONAL binding in the shape of Privacy's published bind result, never Privacy evidence
          return yield* HttpServerResponse.json({
            bindingRef: '00000000-0000-4000-8000-00000000b1d0',
            policy: { policyRef: 'fictional-policy', revision: 'fictional-r1' },
            scope: {
              controllerRef: 'fictional-controller',
              dataCategoryRefs: ['fictional:contact'],
              operation: 'FICTIONAL_SEND_AUTH_MESSAGE',
              processingScopeRef: { scopeId: 'fictional-scope', scopeType: 'privacy.processing-scope' },
              purposeRef: 'fictional-purpose',
              purposeVersionId: 'fictional-v1',
              recipientRefs: ['fictional.communications'],
              subjectRef: {
                moduleId: 'privacy.core',
                resourceId: '00000000-0000-4000-8000-00000000b1d0',
                resourceType: 'privacy.core.privacy-subject',
                tenantId,
              },
            },
            status: 'ACTIVE',
            validUntil: '2099-01-01T00:00:00.000Z',
          });
        }
        if (path.endsWith(SUBMIT_PATH)) {
          const remaining = yield* Ref.getAndUpdate(outage, (left) => Math.max(0, left - 1));
          if (remaining > 0) {
            return HttpServerResponse.empty({ status: 503 });
          }
          if (refusal === 'refused') {
            // Communications' published final refusal: the request claims a source the caller is not
            return yield* HttpServerResponse.json(
              {
                _tag: 'SubmitCommunicationRequestActionForbiddenProblem',
                code: 'communication_request_source_mismatch',
                detail: 'Fictional refused source',
                status: 403,
                title: 'Forbidden',
                type: 'about:blank',
              },
              { contentType: 'application/problem+json', status: 403 },
            );
          }
          if (refusal === 'key-conflict') {
            // Core's published answer: the same idempotency key already carried another body of this request
            return yield* HttpServerResponse.json(
              {
                _tag: 'SubmitCommunicationRequestActionConflictProblem',
                code: 'action_request_hash_conflict',
                detail: 'Fictional conflicting request',
                status: 409,
                title: 'Conflict',
                type: 'about:blank',
              },
              { contentType: 'application/problem+json', status: 409 },
            );
          }
          return yield* HttpServerResponse.json({
            decision: { kind: 'NO_MESSAGE', reason: 'FICTIONAL_STORED_DECISION' },
            decisionId: '5d000000-0000-4000-8000-0000000000a1',
            outcome: 'DECIDED',
            replayed: false,
            requestId: '5d000000-0000-4000-8000-0000000000a2',
          });
        }
        return HttpServerResponse.empty({ status: 404 });
      }).pipe(Effect.orDie),
    ),
  );
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The loopback peer must bind one TCP server');
  }
  return { origin: `http://127.0.0.1:${server.address.port}`, received };
});

/** A clock frozen at `now` (sleeps stay real), so the worker and Core settle the same instant of a fast-forwarded cycle. */
const frozenClock = (real: Clock.Clock, now: Date): Clock.Clock => {
  const millis = now.getTime();
  return {
    currentTimeMillis: Effect.succeed(millis),
    currentTimeMillisUnsafe: () => millis,
    currentTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
    monotonicTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
    sleep: (duration: Duration.Duration) => real.sleep(duration),
  };
};

/**
 * The composition the gateways check their delegation against: the worker's REAL declared operation requirements (#1618),
 * with LABELLED doubles of the two providers, which publish no more than the required operation.
 */
const deliveryComposition = Effect.fn('PortalAuthCommunicationDeliveryTest.composition')(function* composition(
  workerKey: string,
) {
  const operations = (commerceCustomerContextManifest.requirements?.operations ?? []).filter(
    ({ entrypointKey }) => entrypointKey === workerKey,
  );
  const providers = yield* Effect.forEach(
    operations,
    ({ provider }) =>
      Schema.decodeUnknownEffect(OntosOperationContractSchema)({
        apiKey: `${provider.moduleId}.proof-api`,
        entrypoint: defineTenantModuleEntrypoint({
          access: 'read',
          authorization: { kind: 'authenticated_principal' },
          entrypointKey: provider.entrypointKey,
          moduleKey: provider.moduleId,
          role: 'api',
        }),
        operationKey: provider.entrypointKey.slice(provider.moduleId.length + 1),
        schemaVersion: provider.schemaVersion,
      }).pipe(
        Effect.map((operation) => ({
          appId: provider.moduleId.slice(0, provider.moduleId.indexOf('.')),
          moduleId: provider.moduleId,
          operationContracts: [operation],
        })),
      ),
    { concurrency: 1 },
  );
  return makeNativeOutboxWorkerFixture(getVerticalRuntimeOutboxWorkers(commerceCustomerContextRegistration), {
    additionalModules: providers,
    requirements: {
      'commerce.customer-context': { coreCapabilities: [], intrinsic: [], operations, schemaVersion: '1' },
    },
  });
});

const scenario = Effect.fn('PortalAuthCommunicationDeliveryTest.scenario')(function* scenario(input: {
  /** Privacy answers the first bind and then withholds the committed reply from every redelivery. */
  readonly bindReplyWithheld?: boolean;
  readonly outageCalls: number;
  /** Communications refuses the submission once it answers. */
  readonly refusal?: SubmitRefusal;
  readonly validForMinutes: number;
  /** Whose source worker runs: Portal Auth's, or the Counterparty invitation's (#1405). */
  readonly workerKey?: string;
}) {
  const workerKey = input.workerKey ?? WORKER_KEY;
  const fixture = yield* deliveryComposition(workerKey);
  const snapshot = yield* loadActiveApplicationComposition(fixture.authority);
  const { revision } = snapshot.composition;
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'stabilization-1229-payment-entitlement',
    sourceConnections: yield* loadDatabaseConnectionPair(),
  });
  const admin = yield* makeTestPgClient(isolated.connections.admin.connectionString);
  const runtime = yield* makeTestPgClient(isolated.connections.runtime.connectionString);
  const coreAdmin = yield* makeTestDatabaseFromClient(admin, coreRelations);
  const database = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  const tenantId = randomUUID();
  const relayPrincipalId = randomUUID();
  const unboundPrincipalId = randomUUID();
  const tenantScopeId = randomUUID();
  yield* coreAdmin.insert(tenants).values({
    defaultLocale: 'en',
    name: 'FICTIONAL Portal Auth delivery tenant',
    slug: `portal-auth-delivery-${tenantId}`,
    status: 'active',
    tenantId,
  });
  yield* coreAdmin.insert(accessScopes).values({ scopeId: tenantScopeId, tenantContextId: tenantId, tenantId });
  yield* coreAdmin.insert(accessScopeFences).values({ revision: 1, scopeId: tenantScopeId, state: 'Ready', tenantId });
  // the relay principal and a second system principal of the same Tenant that holds no relay workload
  for (const principalId of [relayPrincipalId, unboundPrincipalId]) {
    yield* coreAdmin.insert(principals).values({
      displayName: 'FICTIONAL Portal Auth relay',
      kind: 'system',
      principalId,
      status: 'active',
      systemWorkloadKey: `commerce.customer-context.fixture-relay-${principalId}`,
      tenantId,
    });
    yield* coreAdmin.insert(principalAuthBindings).values({
      authenticationNamespaceId: 'test.portal-auth-delivery.v1',
      principalAuthBindingId: principalId,
      principalId,
      provider: 'better_auth',
      providerSubjectId: `fictional-relay-api-key-${principalId}`,
      status: 'active',
      subjectType: 'api_key',
      tenantId,
    });
  }
  yield* coreAdmin.insert(tenantModuleStates).values({ moduleKey: MODULE, state: 'active', tenantId });

  // Core's REAL access decision service; only its registry port is scripted: the relay principal holds the relay
  // workload in THIS Tenant and nothing else anywhere
  const authority = {
    readCells: () => Effect.die('the workload path read grant cells'),
    readCellsMany: () => Effect.die('the workload path read grant cells'),
    readCompanyOwnership: () => Effect.die('the workload path read company ownership'),
    readConnection: () => Effect.die('the workload path read a connection'),
    readScope: () => Effect.die('the workload path read a scope'),
    readTeamIds: () => Effect.die('the workload path read teams'),
  };
  const ports = {
    candidates: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
    check: { checkBulk: () => Effect.die('the workload path asked the grant engine') },
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    intent: { authorityFor: () => authority },
    principalKinds: { readKind: () => Effect.succeed(Option.some('system')) },
    workloadBindings: {
      readWorkloadAuthority: (query) =>
        Effect.succeed({
          activeCompanyIds: new Set(),
          workloadKeys: new Set(
            query.principalId === relayPrincipalId && query.tenantId === tenantId
              ? [RELAY_WORKLOAD, INVITATION_RELAY_WORKLOAD]
              : [],
          ),
        }),
    },
  } satisfies AccessEnforcementPorts;
  const decisions = makeAccessDecisionService({
    authorityFor: ports.intent.authorityFor,
    check: ports.check,
    decisionLog: ports.decisionLog,
    legalEntities: ports.candidates,
    principalKinds: ports.principalKinds,
    workloadBindings: ports.workloadBindings,
  });
  const crypto = yield* SecureRandom.SecureRandom;
  const actions = makeActionRuntime(
    { executor: database },
    makeActionRepository(crypto),
    { checkActionPermission: () => Effect.succeed('allowed' as const) },
    testOperationalScopeResolver,
    {
      ...openActionRuntimeOptions,
      accessDecision: bindAccessGate(decisions, ports),
      ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
      ownerRegistration: commerceCustomerContextRegistration,
      resolveCompositionRevision: () => Effect.succeed(revision),
    },
  );
  // Core stamps its rows with PostgreSQL's clock; the scenario starts at that same instant
  const [started] = yield* coreAdmin.execute<{ readonly now: string }>(
    sql`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as now`,
    'objects',
  );
  const issuedAt = yield* Effect.fromOption(Option.flatMap(Option.fromUndefinedOr(started?.now), DateTime.make));
  const issuance: PortalAuthIssuance = {
    expiresAt: DateTime.add(issuedAt, { minutes: input.validForMinutes }),
    flow: 'reset-password',
    issuanceRef: Schema.decodeSync(PortalAuthIssuanceRefSchema)(`pa-delivery-${tenantId.slice(0, 8)}`),
    issuedAt,
    providerSubjectId: 'FICTIONAL-subject-delivery',
  };
  const request = yield* portalAuthCommunicationRequest(issuance, { tenantId });
  const relayAs = (principalId: string) => {
    const principal: TrustedPrincipalContext = {
      authBindingId: principalId,
      authContextRef: 'fictional-api-key:portal-auth-relay',
      authMethod: 'api_key',
      principalId,
      tenantId,
    };
    return actions
      .runAction({
        payload: { request },
        principal,
        registration: relayPortalAuthCommunicationRequestAction,
        transport: { correlationId: 'portal-auth-delivery', idempotencyKey: request.idempotency.key },
      })
      .pipe(Effect.result);
  };
  // a FICTIONAL committed proof delivery reference of a company's invitation, as the invitation transaction publishes it
  const invitation = {
    counterpartyRef: {
      moduleId: 'party.registry' as const,
      resourceId: randomUUID(),
      resourceType: 'party.registry.counterparty' as const,
      tenantId,
    },
    expiresAt: DateTime.formatIso(DateTime.add(issuedAt, { minutes: input.validForMinutes })),
    invitationRef: {
      moduleId: 'commerce.customer-context' as const,
      resourceId: randomUUID(),
      resourceType: 'commerce.customer-context.counterparty-access-invitation' as const,
      tenantId,
    },
    issueActionInvocationId: randomUUID(),
    issuedAt: DateTime.formatIso(issuedAt),
    legalEntityId: randomUUID(),
    proofReference: randomUUID(),
  };
  const relayInvitationAs = (principalId: string) => {
    const principal: TrustedPrincipalContext = {
      authBindingId: principalId,
      authContextRef: 'fictional-api-key:invitation-relay',
      authMethod: 'api_key',
      principalId,
      tenantId,
    };
    return actions
      .runAction({
        payload: { delivery: invitation },
        principal,
        registration: relayCounterpartyInvitationCommunicationAction,
        transport: { correlationId: 'invitation-delivery', idempotencyKey: `invitation:${invitation.proofReference}` },
      })
      .pipe(Effect.result);
  };
  const outage = yield* Ref.make(input.outageCalls);
  const peers = yield* servePeers(revision, outage, tenantId, input.refusal, input.bindReplyWithheld ?? false);
  yield* holdTestModuleCredentials({ 'commerce-customer-context': 'fictional-module-api-key' });
  // the worker host's configuration: read when the gateway layer is built AND when each delegation is acquired
  const configuration = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      ONTOS_COMMUNICATIONS_API_BASE_URL: peers.origin,
      ONTOS_PRIVACY_API_BASE_URL: peers.origin,
      ONTOS_SHELL_GATEWAY_BASE_URL: `${peers.origin}${SHELL_PREFIX}`,
    }),
  );
  // LABELLED double of the completion callback to Auth's store (its store write is proven by the outbox suite)
  const reported = yield* Ref.make<readonly (PortalAuthSubmission | { readonly refused: string })[]>([]);
  const reporter = Layer.succeed(CommercePortalAuthCommunicationDecisionReporter, {
    decided: (_request, submission) => Ref.update(reported, (all) => [...all, submission]),
    // the pin is the outbox suite's and the unit suite's; this double pins nothing, as a host without Auth's store
    pinnedSubmission: () => Effect.succeedNone,
    pinSubmission: (_request, body) => Effect.succeed(body),
    refused: (_request, code) => Ref.update(reported, (all) => [...all, { refused: code }]),
  });
  const gateway = Layer.mergeAll(
    PortalAuthCommunicationSourceGatewayLive,
    PortalAuthPreVerificationPrivacyGatewayLive,
    reporter,
  ).pipe(Layer.provideMerge(configuration));
  const outbox = makeOutboxRuntime(makeOutboxRepository(database, crypto));
  const realClock = yield* Clock.Clock;
  const cycleAt = (now: Date) => ({
    claimOwner: 'portal-auth-delivery-worker',
    compositionRevision: revision,
    maxDeliveries: 1,
    now,
  });
  // one registration per cycle, each with its own typed requirements
  const portalCycle = (now: Date) => {
    const registrations = [submitPortalAuthCommunicationRequestWorker];
    const subscriptions = extractOutboxWorkerSubscriptions(registrations);
    return fixture.bind(registrations, outbox.runCycle({ ...cycleAt(now), registrations, subscriptions }));
  };
  const invitationCycle = (now: Date) => {
    const registrations = [submitCounterpartyInvitationCommunicationRequestWorker];
    const subscriptions = extractOutboxWorkerSubscriptions(registrations);
    return fixture.bind(registrations, outbox.runCycle({ ...cycleAt(now), registrations, subscriptions }));
  };
  /** One Core delivery cycle at `now`, with the worker's clock frozen at the same instant. */
  const deliverAt = (now: Date) =>
    (workerKey === INVITATION_WORKER_KEY ? invitationCycle(now) : portalCycle(now)).pipe(
      Effect.provide(gateway),
      Effect.provideService(Clock.Clock, frozenClock(realClock, now)),
    );
  const delivery = coreAdmin
    .select({
      attemptsCount: outboxDeliveries.attemptsCount,
      availableAt: outboxDeliveries.availableAt,
      outboxDeliveryId: outboxDeliveries.outboxDeliveryId,
      status: outboxDeliveries.status,
    })
    .from(outboxDeliveries)
    .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
    .where(and(eq(outboxMessages.tenantId, tenantId), eq(outboxDeliveries.workerKey, workerKey)));
  const messages = coreAdmin
    .select({ payloadJson: outboxMessages.payloadJson, topic: outboxMessages.topic })
    .from(outboxMessages)
    .where(eq(outboxMessages.tenantId, tenantId));
  /** The operator's redrive of this worker's dead delivery, through Core's own resolution ledger. */
  const redrive = Effect.gen(function* redriveDead() {
    const [dead] = yield* coreAdmin
      .select({ outboxMessageId: outboxDeliveries.outboxMessageId })
      .from(outboxDeliveries)
      .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
      .where(and(eq(outboxMessages.tenantId, tenantId), eq(outboxDeliveries.workerKey, workerKey)));
    const { outboxMessageId } = yield* Effect.fromOption(Option.fromUndefinedOr(dead));
    return yield* coreAdmin.transaction((transaction) =>
      resolveDeadOutboxDelivery(transaction, {
        action: 'redrive',
        operatorName: 'FICTIONAL operator',
        outboxMessageId,
        reason: 'FICTIONAL the intake answers again',
        tenantId,
        workerKey,
      }),
    );
  });
  /** The admissions of this Tenant whose execution fence is open, by the relay Action that was admitted. */
  const openFences = coreAdmin
    .select({ actionKey: actionInvocations.actionKey, status: actionInvocations.status })
    .from(sourceExecutionFences)
    .innerJoin(actionInvocations, eq(actionInvocations.actionInvocationId, sourceExecutionFences.admissionInvocationId))
    .where(and(eq(sourceExecutionFences.tenantId, tenantId), eq(sourceExecutionFences.state, 'open')))
    .orderBy(actionInvocations.actionKey);
  return {
    deliverAt,
    delivery,
    invitation,
    issuance,
    messages,
    openFences,
    outbox,
    peers,
    redrive,
    relayAs,
    relayInvitationAs,
    relayPrincipalId,
    reported,
    request,
    revision,
    startedAt: DateTime.toDateUtc(issuedAt),
    unboundPrincipalId,
  };
});

/** Delivers due work until the delivery settles, fast-forwarding Core's clock to each due time; returns the statuses seen. */
const settleDelivery = Effect.fn('PortalAuthCommunicationDeliveryTest.settle')(function* settleDelivery(
  world: Effect.Success<ReturnType<typeof scenario>>,
  start: Date,
) {
  const seen: string[] = [];
  let now = start;
  for (let cycle = 0; cycle < 20; cycle += 1) {
    yield* world.outbox.matchMessages({ compositionRevision: world.revision, now });
    yield* world.deliverAt(now);
    const [row] = yield* world.delivery;
    if (row === undefined) {
      return yield* Effect.die('Core matched no delivery for the source worker');
    }
    seen.push(row.status);
    if (row.status !== 'pending') {
      return { attempts: row.attemptsCount, deliveryId: row.outboxDeliveryId, seen, status: row.status };
    }
    now = new Date(Math.max(row.availableAt.getTime(), now.getTime() + 1));
  }
  return yield* Effect.die(`The delivery did not settle: ${seen.join(', ')}`);
});

it.live(
  'A1/A3: a delivery that outlives its retry budget during an outage is deferred, never dead-lettered, and submits the same request once Communications answers',
  () =>
    native(
      Effect.gen(function* recovers() {
        // seven unavailable answers: four ordinary retries spend the budget of five, then three deferrals, then the answer
        const world = yield* scenario({ outageCalls: 7, validForMinutes: 30 });
        // a principal without the relay workload is refused by Core and queues nothing
        const refused = yield* world.relayAs(world.unboundPrincipalId);
        expect(Result.isFailure(refused)).toBe(true);
        expect(refused).toMatchObject({ failure: { _tag: 'ActionPermissionDenied' } });
        expect(yield* world.messages).toHaveLength(0);
        // the relay principal's Action commits ONE Domain Event + self-Outbox Message; a repeated relay commits nothing new
        const relayed = yield* world.relayAs(world.relayPrincipalId);
        expect(Result.isSuccess(relayed)).toBe(true);
        expect(relayed).toMatchObject({ success: { outcome: 'RELAYED' } });
        yield* world.relayAs(world.relayPrincipalId);
        const committed = yield* world.messages;
        expect(committed).toHaveLength(1);
        expect(committed[0]).toMatchObject({ payloadJson: { request: world.request }, topic: TOPIC });

        const settled = yield* settleDelivery(world, world.startedAt);
        expect(settled.seen).not.toContain('dead');
        expect(settled.status).toBe('done');
        expect(settled.seen.filter((status) => status === 'pending').length).toBeGreaterThanOrEqual(7);
        // the deferrals did not charge the ordinary budget: the delivery ended within it
        expect(settled.attempts).toBeLessThanOrEqual(5);
        const received = yield* Ref.get(world.peers.received);
        const submissions = received.filter(({ path }) => path.endsWith(SUBMIT_PATH));
        const binds = received.filter(({ path }) => path.endsWith(BIND_PATH));
        const delegations = received.filter(
          ({ body, path }) => path === DELEGATION_PATH && Schema.is(CommunicationsAudienceSchema)(body),
        );
        const privacyDelegations = received.filter(
          ({ body, path }) => path === DELEGATION_PATH && !Schema.is(CommunicationsAudienceSchema)(body),
        );
        expect(submissions).toHaveLength(8);
        // D4: only the answered attempt reported Communications' stored decision back to Auth, exactly once
        expect(yield* Ref.get(world.reported)).toMatchObject([
          { decision: { kind: 'NO_MESSAGE', reason: 'FICTIONAL_STORED_DECISION' }, outcome: 'DECIDED' },
        ]);
        // #1406: every attempt first bound the pre-verification Privacy subject on the same delivery, through Privacy's public
        // Action with a fresh registered-workload assertion of the bind declaration, and only then submitted the request
        expect(binds).toHaveLength(8);
        for (const bind of binds) {
          expect(bind.body).toStrictEqual(preVerificationBindPayloadOf(world.issuance));
          expect(bind.idempotencyKey).toBe(`portal-auth.pre-verification-bind.${world.issuance.issuanceRef}`);
          expect(bind.authorization).toBe('Bearer fictional-delegated-workload-token');
        }
        expect(received.findIndex(({ path }) => path.endsWith(BIND_PATH))).toBeLessThan(
          received.findIndex(({ path }) => path.endsWith(SUBMIT_PATH)),
        );
        expect(privacyDelegations).toHaveLength(8);
        for (const delegation of privacyDelegations) {
          expect(delegation.body).toMatchObject({
            audience: 'privacy',
            legalEntityScope: 'subject',
            subject: {
              _tag: 'RegisteredWorkload',
              declarationKey: 'privacy.core.pre-verification-subject.bind',
              deliveryId: settled.deliveryId,
              workerKey: WORKER_KEY,
            },
          });
        }
        // every attempt submitted the SAME request under the SAME idempotency key with the fresh delegated token
        const submitted = {
          ...world.request,
          originalRecipients: world.request.originalRecipients.map((recipient) => ({
            ...recipient,
            privacy: {
              intendedUse: { ref: 'fictional-policy', version: 'fictional-r1' },
              subject: { bindingRef: '00000000-0000-4000-8000-00000000b1d0', kind: 'PRIVACY_BINDING' },
            },
          })),
        };
        for (const submission of submissions) {
          expect(submission.body).toStrictEqual(submitted);
          expect(submission.idempotencyKey).toBe(world.request.idempotency.key);
          expect(submission.authorization).toBe('Bearer fictional-delegated-workload-token');
        }
        // each attempt asked the Shell for a registered-workload assertion of THIS worker's genuine Core delivery (its own
        // claim each time) and of the declaration the Communications Action declares beside its workload
        expect(delegations).toHaveLength(8);
        for (const delegation of delegations) {
          expect(delegation.body).toMatchObject({
            audience: 'communications',
            compositionRevision: world.revision,
            legalEntityScope: 'subject',
            subject: {
              _tag: 'RegisteredWorkload',
              declarationKey: 'communications.core.communication-request.submit',
              deliveryId: settled.deliveryId,
              tenantId: world.request.scope.tenantId,
              workerKey: WORKER_KEY,
            },
          });
        }
        const claims = delegations.map(({ body }) =>
          Schema.decodeUnknownOption(ClaimedSubjectSchema)(body).pipe(Option.map(({ subject }) => subject.claimId)),
        );
        expect(new Set(claims.map(Option.getOrUndefined)).size).toBe(8);
        expect(claims.every(Option.isSome)).toBe(true);
      }),
    ),
  { timeout: 180_000 },
);

it.live(
  '#2379: each relay opens the execution fence of its admission, without which no owner Action of the source worker commits',
  () =>
    native(
      Effect.gen(function* fences() {
        const world = yield* scenario({ outageCalls: 0, validForMinutes: 30 });
        yield* world.relayAs(world.unboundPrincipalId);
        expect(yield* world.openFences).toEqual([]);
        expect(Result.isSuccess(yield* world.relayAs(world.relayPrincipalId))).toBe(true);
        expect(Result.isSuccess(yield* world.relayInvitationAs(world.relayPrincipalId))).toBe(true);
        expect(yield* world.openFences).toEqual([
          { actionKey: relayCounterpartyInvitationCommunicationAction.descriptor.actionKey, status: 'succeeded' },
          { actionKey: relayPortalAuthCommunicationRequestAction.descriptor.actionKey, status: 'succeeded' },
        ]);
      }),
    ),
  { timeout: 180_000 },
);

it.live(
  'A1: past the issuance expiry an exhausted delivery is no longer deferred and ends dead, nothing is sent',
  () =>
    native(
      Effect.gen(function* expires() {
        // the issuance is usable for one minute only and Communications never answers
        const world = yield* scenario({ outageCalls: 1000, validForMinutes: 1 });
        yield* world.relayAs(world.relayPrincipalId);
        const settled = yield* settleDelivery(world, world.startedAt);
        expect(settled.status).toBe('dead');
        const received = yield* Ref.get(world.peers.received);
        expect(received.filter(({ path }) => path.endsWith(SUBMIT_PATH)).length).toBeGreaterThanOrEqual(5);
      }),
    ),
  { timeout: 180_000 },
);

it.live(
  'D5: a request Communications refuses for good is ended by the worker on its first delivery, never retried or dead-lettered',
  () =>
    native(
      Effect.gen(function* refused() {
        const world = yield* scenario({ outageCalls: 0, refusal: 'refused', validForMinutes: 30 });
        yield* world.relayAs(world.relayPrincipalId);
        const settled = yield* settleDelivery(world, world.startedAt);
        // one attempt, acknowledged: no retry, no deferral, no dead letter
        expect(settled).toMatchObject({ attempts: 1, status: 'done' });
        expect(settled.seen).not.toContain('dead');
        const received = yield* Ref.get(world.peers.received);
        expect(received.filter(({ path }) => path.endsWith(SUBMIT_PATH))).toHaveLength(1);
        // the terminal outcome went back to Auth with Communications' closed code only
        expect(yield* Ref.get(world.reported)).toStrictEqual([{ refused: 'communication_request_source_mismatch' }]);
      }),
    ),
  { timeout: 180_000 },
);

it.live(
  '#1752: a request Communications already holds under this key is acknowledged and nothing is reported or erased',
  () =>
    native(
      Effect.gen(function* alreadySubmitted() {
        const world = yield* scenario({ outageCalls: 0, refusal: 'key-conflict', validForMinutes: 30 });
        yield* world.relayAs(world.relayPrincipalId);
        const settled = yield* settleDelivery(world, world.startedAt);
        expect(settled).toMatchObject({ attempts: 1, status: 'done' });
        const received = yield* Ref.get(world.peers.received);
        expect(received.filter(({ path }) => path.endsWith(SUBMIT_PATH))).toHaveLength(1);
        // a report would erase the protected value of a message the first committed request may still send
        expect(yield* Ref.get(world.reported)).toStrictEqual([]);
      }),
    ),
  { timeout: 180_000 },
);

it.live(
  '#1752: a committed Privacy bind whose reply is withheld never submits the request without references or erases its value',
  () =>
    native(
      Effect.gen(function* withheld() {
        // the bind commits, the first submission is lost to an outage, and every later bind withholds its saved reply
        const world = yield* scenario({ bindReplyWithheld: true, outageCalls: 1, validForMinutes: 1 });
        yield* world.relayAs(world.relayPrincipalId);
        const settled = yield* settleDelivery(world, world.startedAt);
        const received = yield* Ref.get(world.peers.received);
        // only the attempt that held Privacy's references submitted; Communications never decided an unbound request
        const submissions = received.filter(({ path }) => path.endsWith(SUBMIT_PATH));
        expect(submissions).toHaveLength(1);
        expect(submissions[0]?.body).toMatchObject({
          originalRecipients: [{ privacy: { subject: { kind: 'PRIVACY_BINDING' } } }],
        });
        // a reported decision would erase the protected value: nothing was decided, so only the expiry ends it
        expect(yield* Ref.get(world.reported)).toStrictEqual([]);
        expect(received.filter(({ path }) => path.endsWith(BIND_PATH)).length).toBeGreaterThanOrEqual(5);
        // the delivery was asked again while the issuance was usable and ended, as Core decides, past its expiry
        expect(settled.status).toBe('dead');
      }),
    ),
  { timeout: 180_000 },
);

it.live(
  '#1405/#1664 (T3-31): an invitation reference unanswered past Core’s retry budget waits while valid, then submits the same request for its own company',
  () =>
    native(
      Effect.gen(function* invitation() {
        const world = yield* scenario({ outageCalls: 6, validForMinutes: 30, workerKey: INVITATION_WORKER_KEY });
        // neither a principal without the relay workload nor another module's relay workload queues anything
        const refused = yield* world.relayInvitationAs(world.unboundPrincipalId);
        expect(refused).toMatchObject({ failure: { _tag: 'ActionPermissionDenied' } });
        expect(yield* world.messages).toHaveLength(0);
        const relayed = yield* world.relayInvitationAs(world.relayPrincipalId);
        expect(relayed).toMatchObject({ success: { outcome: 'RELAYED' } });
        yield* world.relayInvitationAs(world.relayPrincipalId);
        // the request and the observation of its outcome (#1405 INV-COM-12), both debt-free: they wait within the validity
        const committed = yield* world.messages;
        expect(committed.toSorted((left, right) => left.topic.localeCompare(right.topic))).toMatchObject([
          { payloadJson: { delivery: world.invitation }, topic: INVITATION_OBSERVATION_TOPIC },
          { payloadJson: { delivery: world.invitation }, topic: INVITATION_TOPIC },
        ]);

        // six unanswered attempts outlast the five of Core's retry budget; the invitation is valid, so each one waits a
        // backoff ceiling and the delivery never goes dead or needs an operator
        const settled = yield* settleDelivery(world, world.startedAt);
        expect(settled.seen).not.toContain('dead');
        expect(settled.status).toBe('done');
        const received = yield* Ref.get(world.peers.received);
        // before every submission Privacy binds the invitation's recipient, who has verified no address: the subject is the
        // invitation, and each redelivery asks again under its own claim
        const binds = received.filter(({ path }) => path.endsWith(BIND_PATH));
        expect(binds).toHaveLength(7);
        for (const bind of binds) {
          expect(bind.body).toStrictEqual({
            occurrence: { occurrenceId: world.invitation.proofReference, validUntil: world.invitation.expiresAt },
            source: {
              moduleId: MODULE,
              resourceId: world.invitation.invitationRef.resourceId,
              resourceType: 'commerce.customer-context.counterparty-invitation-recipient',
            },
            sourcePurposeRef: 'commerce.customer-context.counterparty-access-invitation',
          });
        }
        expect(new Set(binds.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(7);
        const unbound = yield* counterpartyInvitationCommunicationRequest(world.invitation);
        const [recipient] = unbound.originalRecipients;
        const expected = {
          ...unbound,
          originalRecipients: [
            {
              ...recipient,
              privacy: {
                intendedUse: { ref: 'fictional-policy', version: 'fictional-r1' },
                subject: { bindingRef: '00000000-0000-4000-8000-00000000b1d0', kind: 'PRIVACY_BINDING' },
              },
            },
          ],
        };
        const submissions = received.filter(({ path }) => path.endsWith(SUBMIT_PATH));
        expect(submissions).toHaveLength(7);
        for (const submission of submissions) {
          expect(submission.body).toStrictEqual(expected);
          expect(submission.idempotencyKey).toBe(unbound.idempotency.key);
        }
        const delegations = received.filter(({ path }) => path === DELEGATION_PATH);
        expect(delegations).toHaveLength(14);
        for (const [index, delegation] of delegations.entries()) {
          const [audience, declarationKey, requirement] =
            index % 2 === 0
              ? ['privacy', 'privacy.core.pre-verification-subject.bind', 'invitation-bind-pre-verification-subject']
              : [
                  'communications',
                  'communications.core.communication-request.submit',
                  'invitation-submit-communication-request',
                ];
          expect(delegation.body).toMatchObject({
            audience,
            legalEntityScope: 'subject',
            subject: {
              _tag: 'RegisteredWorkload',
              declarationKey,
              deliveryId: settled.deliveryId,
              // the company of the invitation, never dropped to get an answer
              legalEntityId: world.invitation.legalEntityId,
              operationRequirementKey: `commerce.customer-context.requirement.${requirement}`,
              workerKey: INVITATION_WORKER_KEY,
            },
          });
        }
      }),
    ),
  { timeout: 180_000 },
);

it.live(
  '#1664 (T3-31): an invitation reference unanswered until its expiry ends without a submission and never goes dead',
  () =>
    native(
      Effect.gen(function* expires() {
        // the invitation is valid for three minutes and Communications never answers
        const world = yield* scenario({ outageCalls: 1000, validForMinutes: 3, workerKey: INVITATION_WORKER_KEY });
        yield* world.relayInvitationAs(world.relayPrincipalId);
        const settled = yield* settleDelivery(world, world.startedAt);
        expect(settled.seen).not.toContain('dead');
        expect(settled.status).toBe('done');
        const received = yield* Ref.get(world.peers.received);
        // one attempt at issue, then one a minute while valid: a few, all unanswered
        expect(received.filter(({ path }) => path.endsWith(SUBMIT_PATH)).length).toBeGreaterThanOrEqual(3);
      }),
    ),
  { timeout: 180_000 },
);
