import type { CommunicationRequestEncoded } from '@app/communications-contracts/communication-request';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { BindPreVerificationSubjectResultSchema } from '@app/privacy/actions/bind-pre-verification-subject';
import { getActionHandler } from '@app/core-runtime/testing/actions';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { OutboxWorkerDeferred } from '@app/core-runtime/outbox/worker';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { NodeCrypto, NodeHttpServer } from '@effect/platform-node';
import {
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionUnavailableError,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { ConfigProvider, Context, DateTime, Effect, Layer, Option, Ref, Result, Schema } from 'effect';
import { HttpServer, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import type { ActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import type { DomainEventContractMap } from '../../../../packages/core-runtime/src/actions/events.ts';
import { PortalAuthIssuanceRefSchema } from '../../shared/portal-auth-communications.ts';
import { relayPortalAuthCommunicationRequestAction } from '../../src/actions/relay-portal-auth-communication-request.action.ts';
import { CommercePortalAuthCommunicationRequestSubmitter } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import type { PortalAuthSubmission } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import { CommercePortalAuthCommunicationDecisionReporter } from '../../src/portal-auth/communications/decision-report.ts';
import { CommercePortalAuthCommunicationStore } from '../../src/portal-auth/communications/communication-store.ts';
import { PortalAuthCommunicationUnavailable } from '../../src/portal-auth/communications/communication-unavailable.ts';
import type { PortalAuthIssuance } from '../../src/portal-auth/communications/issuance.ts';
import {
  makePortalAuthCommunicationRelayLive,
  relayCommunicationRequests,
} from '../../src/portal-auth/communications/request-relay.ts';
import {
  PORTAL_AUTH_COMMUNICATION_RELAY_VARIABLES,
  PortalAuthCommunicationRelayConfigurationError,
  portalAuthCommunicationRelayConfiguration,
  relayCredential,
} from '../../src/portal-auth/communications/relay-configuration.ts';
import { PortalAuthRelayTransportLive } from '../../src/portal-auth/communications/relay-transport.ts';
import { CommercePortalAuthTrustedScope } from '../../src/portal-auth/communications/trusted-scope.ts';
import { PortalAuthTrustedScopeUnavailable } from '../../src/portal-auth/communications/trusted-scope-unavailable.ts';
import { portalAuthCommunicationRequest, storedRequestOf } from '../../src/portal-auth/communications/request.ts';
import { PortalAuthCommunicationRequestAlreadySubmitted } from '../../src/workers/portal-auth-communication-request-already-submitted.ts';
import { PortalAuthCommunicationRequestRefused } from '../../src/workers/portal-auth-communication-request-refused.ts';
import { PortalAuthCommunicationSourceGateway } from '../../src/workers/portal-auth-communication-source-gateway.ts';
import { PortalAuthPreVerificationPrivacyGateway } from '../../src/workers/portal-auth-pre-verification-privacy-gateway.ts';
import { SubmitPortalAuthCommunicationRequestRejected } from '../../src/workers/submit-portal-auth-communication-request-rejected.ts';
import { handleSubmitPortalAuthCommunicationRequest } from '../../src/workers/submit-portal-auth-communication-request.worker.ts';
import { makeCommunicationStoreDouble } from '../support/portal-auth-communication-store.double.ts';

/**
 * #1406 D1, the production hops after the Auth-local outbox: the relay hands a committed request to this module's own
 * `relay-portal-auth-communication-request` Action, which only queues it for the module's source worker, and the worker submits
 * it to Communications through its registered-workload gateway. The gateway, the Shell and Communications are doubles here; the
 * real Action of Communications is the end-to-end suites'. Every value is FICTIONAL.
 */

const TENANT = '7e000000-0000-4000-8000-0000000000c1';
const OTHER_TENANT = '7e000000-0000-4000-8000-0000000000c2';
const LEGAL_ENTITY = '7e000000-0000-4000-8000-0000000000c3';
const COMPOSITION = 'a'.repeat(64);
const ISSUED_AT = DateTime.makeUnsafe('2026-11-22T10:00:00.000Z');
const TOPIC = 'commerce.customer-context.portal-auth-communication-requested.v1';
const WORKER_KEY = 'commerce.customer-context.submit-portal-auth-communication-request';

const issuance = (name: string): PortalAuthIssuance => ({
  expiresAt: DateTime.add(ISSUED_AT, { minutes: 30 }),
  flow: 'reset-password',
  issuanceRef: Schema.decodeSync(PortalAuthIssuanceRefSchema)(name),
  issuedAt: ISSUED_AT,
  providerSubjectId: 'subject-transport',
});
const requestOf = (name: string, tenantId = TENANT) => portalAuthCommunicationRequest(issuance(name), { tenantId });

const relayPrincipal = {
  authBindingId: '7e000000-0000-4000-8000-0000000000d2',
  authContextRef: 'fictional-api-key:portal-auth-relay',
  authMethod: 'api_key' as const,
  correlationId: 'portal-auth-relay',
  principalId: '7e000000-0000-4000-8000-0000000000d3',
  tenantId: TENANT,
};
const tenantScope = trustVerifiedGatewayPrincipalContext(relayPrincipal, COMPOSITION);
const companyScope = trustVerifiedGatewayPrincipalContext(
  { ...relayPrincipal, legalEntityId: LEGAL_ENTITY },
  COMPOSITION,
);

const actionContext = <DomainEvents extends DomainEventContractMap>(
  collector: ActionCollector<DomainEvents>,
  scope: typeof tenantScope,
) => ({
  actionInvocationId: '7e000000-0000-4000-8000-0000000000d1',
  addDomainEvent: collector.addDomainEvent,
  addOutboxMessage: collector.addOutboxMessage,
  compositionRevision: COMPOSITION,
  recordAuditEvidence: collector.recordAuditEvidence,
  recordDataAccess: collector.recordDataAccess,
  scope,
  services: {},
});

const relay = (payload: { readonly request: CommunicationRequestEncoded }, scope = tenantScope) => {
  const collector = createActionCollector(
    relayPortalAuthCommunicationRequestAction.descriptor.domainEvents,
    'commerce.customer-context',
    relayPortalAuthCommunicationRequestAction.descriptor.accessEvidencePolicy,
    relayPortalAuthCommunicationRequestAction.descriptor.auditEvidenceSchema,
    COMPOSITION,
  );
  return getActionHandler(relayPortalAuthCommunicationRequestAction)(payload, actionContext(collector, scope)).pipe(
    Effect.result,
    Effect.map((result) => ({ material: collector.snapshot(), result })),
  );
};

const deliveryOf = (overrides: Partial<OutboxWorkerHandlerContext> = {}): OutboxWorkerHandlerContext => ({
  attemptNumber: 1,
  claimId: 'claim:transport',
  compositionRevision: COMPOSITION,
  consumerModuleKey: 'commerce.customer-context',
  deliveryId: 'delivery:transport',
  domainEventId: 'event:transport',
  messageId: 'message:transport',
  producerModuleKey: 'commerce.customer-context',
  tenantId: TENANT,
  tenantSequenceNo: 1n,
  topic: TOPIC,
  workerKey: WORKER_KEY,
  ...overrides,
});

/** A FICTIONAL stored decision that leaves no message, in the shape of Communications' published answer. */
const NO_MESSAGE_DECISION = {
  decision: { kind: 'NO_MESSAGE', reason: 'FICTIONAL_NO_TYPE' },
  decisionId: '5d000000-0000-4000-8000-0000000000c1',
  outcome: 'DECIDED',
  replayed: false,
  requestId: '5d000000-0000-4000-8000-0000000000c2',
} as const satisfies PortalAuthSubmission;

/**
 * The worker's collaborators as doubles: the Privacy bind, the Communications submission and the decision callback to Auth, in
 * the order they were called.
 */
const gatewayDouble = (
  answer: () => Effect.Effect<
    PortalAuthSubmission,
    | PortalAuthCommunicationRequestAlreadySubmitted
    | PortalAuthCommunicationRequestRefused
    | SubmitPortalAuthCommunicationRequestRejected
  > = () => Effect.succeed(NO_MESSAGE_DECISION),
  privacyAnswer: () => Effect.Effect<
    Option.Option<typeof BindPreVerificationSubjectResultSchema.Type>,
    SubmitPortalAuthCommunicationRequestRejected
  > = () => Effect.succeedNone,
  reportAnswer: () => Effect.Effect<void, PortalAuthCommunicationUnavailable> = () => Effect.void,
) => {
  const calls: { readonly context: OutboxWorkerHandlerContext; readonly request: CommunicationRequestEncoded }[] = [];
  const order: string[] = [];
  const reported: (PortalAuthSubmission | { readonly refused: string })[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(CommercePortalAuthCommunicationDecisionReporter, {
      decided: (request, submission) => {
        order.push(`report:${request.occurrence.occurrenceId}`);
        reported.push(submission);
        return reportAnswer();
      },
      // no Auth outbox row behind this double: nothing is pinned, every delivery submits the body it builds
      pinnedSubmission: () => Effect.succeedNone,
      pinSubmission: (_request, body) => Effect.succeed(body),
      refused: (request, code) => {
        order.push(`refused:${request.occurrence.occurrenceId}`);
        reported.push({ refused: code });
        return reportAnswer();
      },
    }),
    Layer.succeed(PortalAuthCommunicationSourceGateway, {
      submit: (request, context) => {
        calls.push({ context, request });
        order.push(`submit:${request.occurrence.occurrenceId}`);
        return answer();
      },
    }),
    Layer.succeed(PortalAuthPreVerificationPrivacyGateway, {
      bind: (request) => {
        order.push(`bind:${request.occurrence.occurrenceId}`);
        return privacyAnswer();
      },
    }),
  );
  return { calls, layer, order, reported };
};

describe('The Portal Auth relay Action (#1406 D1)', () => {
  it.effect('queues a Tenant request of this module once for the source worker and decides nothing', () =>
    Effect.gen(function* queued() {
      const request = yield* requestOf('pa-transport-1');
      const { material, result } = yield* relay({ request });
      expect(Result.isSuccess(result)).toBe(true);
      expect(result).toMatchObject({ success: { outcome: 'RELAYED' } });
      expect(material.domainEvents.map(({ eventType }) => eventType)).toStrictEqual([TOPIC]);
      expect(material.outboxMessages).toHaveLength(1);
      expect(material.outboxMessages[0]?.message.topic).toBe(TOPIC);
      expect(material.outboxMessages[0]?.message.payloadJson).toStrictEqual({ request });
    }),
  );

  it.effect('refuses a request claiming another scope or another source, and queues nothing', () =>
    Effect.gen(function* refused() {
      const foreignTenant = yield* relay({ request: yield* requestOf('pa-transport-2', OTHER_TENANT) });
      const ownRequest = yield* requestOf('pa-transport-3');
      const companyScoped = yield* relay({ request: ownRequest }, companyScope);
      const foreignSource = yield* relay({
        request: { ...ownRequest, source: { moduleKey: 'fictional.other-source' } },
      });
      expect(foreignTenant.result).toMatchObject({ failure: { code: 'portal_auth_request_scope_mismatch' } });
      expect(companyScoped.result).toMatchObject({ failure: { code: 'portal_auth_request_scope_mismatch' } });
      expect(foreignSource.result).toMatchObject({ failure: { code: 'portal_auth_request_source_mismatch' } });
      for (const { material } of [foreignTenant, companyScoped, foreignSource]) {
        expect(material.domainEvents).toHaveLength(0);
        expect(material.outboxMessages).toHaveLength(0);
      }
    }),
  );
});

describe('The Portal Auth source worker (#1406 D1)', () => {
  it.effect('submits the exact request inside its own delivery, and a redelivery submits the same request again', () =>
    Effect.gen(function* submits() {
      const request = yield* requestOf('pa-transport-4');
      const gateway = gatewayDouble();
      const run = handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf()).pipe(
        Effect.provide(gateway.layer),
      );
      yield* run;
      yield* run;
      expect(gateway.calls.map((call) => call.request)).toStrictEqual([request, request]);
      expect(gateway.calls[0]?.context.workerKey).toBe(WORKER_KEY);
      // the pre-verification Privacy subject is bound first, on the same delivery, every time
      expect(gateway.order).toStrictEqual([
        'bind:pa-transport-4',
        'submit:pa-transport-4',
        'report:pa-transport-4',
        'bind:pa-transport-4',
        'submit:pa-transport-4',
        'report:pa-transport-4',
      ]);
      // D4: the stored decision itself went back to Auth both times (a replay-safe, idempotent report)
      expect(gateway.reported).toStrictEqual([NO_MESSAGE_DECISION, NO_MESSAGE_DECISION]);
    }),
  );

  it.effect('an unreachable Privacy stays retryable and submits nothing, so Communications never decides unbound', () =>
    Effect.gen(function* privacyOutage() {
      const request = yield* requestOf('pa-transport-privacy');
      const gateway = gatewayDouble(
        () => Effect.succeed(NO_MESSAGE_DECISION),
        () =>
          Effect.fail(
            new SubmitPortalAuthCommunicationRequestRejected({
              code: 'PRIVACY_UNAVAILABLE',
              reason: 'fictional Privacy outage',
              retryable: true,
            }),
          ),
      );
      const failure = yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf()).pipe(
        Effect.provide(gateway.layer),
        Effect.flip,
      );
      expect(failure).toMatchObject({ code: 'PRIVACY_UNAVAILABLE', retryable: true });
      expect(gateway.order).toStrictEqual(['bind:pa-transport-privacy']);
    }),
  );

  it.effect('refuses, finally, a delivery that is not exactly its own, and reaches no gateway', () =>
    Effect.gen(function* refuses() {
      const request = yield* requestOf('pa-transport-5');
      const gateway = gatewayDouble();
      const foreign = [
        deliveryOf({ workerKey: 'commerce.customer-context.execute-privacy-measure-worker' }),
        deliveryOf({ topic: 'commerce.customer-context.other.v1' }),
        deliveryOf({ producerModuleKey: 'privacy.core' }),
        deliveryOf({ tenantId: OTHER_TENANT }),
      ];
      for (const delivery of foreign) {
        const failure = yield* handleSubmitPortalAuthCommunicationRequest({ request }, delivery).pipe(
          Effect.provide(gateway.layer),
          Effect.flip,
        );
        expect(failure).toMatchObject({ code: 'WORKER_CONTEXT_INVALID', retryable: false });
      }
      const companyScoped = { ...request, scope: { legalEntityId: LEGAL_ENTITY, tenantId: TENANT } };
      expect(
        yield* handleSubmitPortalAuthCommunicationRequest({ request: companyScoped }, deliveryOf()).pipe(
          Effect.provide(gateway.layer),
          Effect.flip,
        ),
      ).toMatchObject({ code: 'WORKER_CONTEXT_INVALID' });
      expect(gateway.order).toHaveLength(0);
    }),
  );

  it.effect('an unreachable Communications intake stays retryable, so Core delivers the same request again', () =>
    Effect.gen(function* retryable() {
      const request = yield* requestOf('pa-transport-6');
      const gateway = gatewayDouble(() =>
        Effect.fail(
          new SubmitPortalAuthCommunicationRequestRejected({
            code: 'COMMUNICATIONS_UNAVAILABLE',
            reason: 'fictional outage',
            retryable: true,
          }),
        ),
      );
      const failure = yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf()).pipe(
        Effect.provide(gateway.layer),
        Effect.flip,
      );
      expect(failure).toMatchObject({ code: 'COMMUNICATIONS_UNAVAILABLE', retryable: true });
    }),
  );
});

/** A Communications outage, or a Tenant whose request-source registration is still missing: retryable. */
const outage = () =>
  gatewayDouble(() =>
    Effect.fail(
      new SubmitPortalAuthCommunicationRequestRejected({
        code: 'COMMUNICATIONS_UNAVAILABLE',
        reason: 'fictional outage or missing request-source registration',
        retryable: true,
      }),
    ),
  );

describe('The Portal Auth source worker past its ordinary retry budget (#1406 D1, A1)', () => {
  it.effect(
    'the last ordinary attempt defers the delivery at the backoff ceiling while the issuance is usable, never dead-letters it',
    () =>
      Effect.gen(function* deferred() {
        const now = DateTime.add(ISSUED_AT, { minutes: 1 });
        yield* TestClock.setTime(now.epochMilliseconds);
        const request = yield* requestOf('pa-transport-budget-1');
        const gateway = outage();
        const early = yield* handleSubmitPortalAuthCommunicationRequest(
          { request },
          deliveryOf({ attemptNumber: 4 }),
        ).pipe(Effect.provide(gateway.layer), Effect.flip);
        expect(early).toMatchObject({ code: 'COMMUNICATIONS_UNAVAILABLE', retryable: true });
        for (const attemptNumber of [5, 5, 5]) {
          const failure = yield* handleSubmitPortalAuthCommunicationRequest(
            { request },
            deliveryOf({ attemptNumber }),
          ).pipe(Effect.provide(gateway.layer), Effect.flip);
          expect(Schema.is(OutboxWorkerDeferred)(failure)).toBe(true);
          expect(failure).toMatchObject({ wakeAtMs: now.epochMilliseconds + 60_000 });
        }
        // every wake submitted the SAME request under the same idempotency key
        expect(new Set(gateway.calls.map((call) => call.request.idempotency.key))).toStrictEqual(
          new Set([request.idempotency.key]),
        );
        expect(gateway.calls).toHaveLength(4);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('a deferral never wakes past the issuance expiry, and past it the delivery ends as Core decides', () =>
    Effect.gen(function* bounded() {
      const request = yield* requestOf('pa-transport-budget-2');
      const expiresAt = DateTime.add(ISSUED_AT, { minutes: 30 });
      const gateway = outage();
      yield* TestClock.setTime(DateTime.subtract(expiresAt, { seconds: 10 }).epochMilliseconds);
      const beforeExpiry = yield* handleSubmitPortalAuthCommunicationRequest(
        { request },
        deliveryOf({ attemptNumber: 5 }),
      ).pipe(Effect.provide(gateway.layer), Effect.flip);
      expect(Schema.is(OutboxWorkerDeferred)(beforeExpiry)).toBe(true);
      expect(beforeExpiry).toMatchObject({ wakeAtMs: expiresAt.epochMilliseconds });
      yield* TestClock.setTime(expiresAt.epochMilliseconds);
      const atExpiry = yield* handleSubmitPortalAuthCommunicationRequest(
        { request },
        deliveryOf({ attemptNumber: 5 }),
      ).pipe(Effect.provide(gateway.layer), Effect.flip);
      expect(Schema.is(SubmitPortalAuthCommunicationRequestRejected)(atExpiry)).toBe(true);
      expect(atExpiry).toMatchObject({ code: 'COMMUNICATIONS_UNAVAILABLE', retryable: true });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('a final refusal is never deferred', () =>
    Effect.gen(function* final() {
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      const request = yield* requestOf('pa-transport-budget-3');
      const gateway = gatewayDouble(() =>
        Effect.fail(
          new SubmitPortalAuthCommunicationRequestRejected({
            code: 'WORKER_CONTEXT_INVALID',
            reason: 'fictional final refusal',
            retryable: false,
          }),
        ),
      );
      const refused = yield* handleSubmitPortalAuthCommunicationRequest(
        { request },
        deliveryOf({ attemptNumber: 5 }),
      ).pipe(Effect.provide(gateway.layer), Effect.flip);
      expect(Schema.is(SubmitPortalAuthCommunicationRequestRejected)(refused)).toBe(true);
      expect(refused).toMatchObject({ code: 'WORKER_CONTEXT_INVALID', retryable: false });
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

/** Auth's own store cannot record the decision now. */
const storeDown = () => Effect.fail(new PortalAuthCommunicationUnavailable({ operation: 'request-decision' }));

/** A FICTIONAL binding in the shape of Privacy's published bind result, for the account of the fixture issuance. */
const boundBy = (version: string) =>
  Schema.decodeUnknownSync(BindPreVerificationSubjectResultSchema)({
    bindingRef: '00000000-0000-4000-8000-00000000b1d0',
    policy: { policyRef: 'fictional-policy', revision: version },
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
        tenantId: TENANT,
      },
    },
    status: 'ACTIVE',
    validUntil: '2099-01-01T00:00:00.000Z',
  });

const PrivacyOfRequestSchema = Schema.Struct({
  originalRecipients: Schema.Array(Schema.Struct({ privacy: Schema.optionalKey(Schema.Unknown) })),
});
const privacyOf = (request: CommunicationRequestEncoded | undefined) =>
  Schema.decodeUnknownSync(PrivacyOfRequestSchema)(request).originalRecipients.map(({ privacy }) => privacy);

describe('The Portal Auth source worker reports the decision back to Auth (#1406 D4)', () => {
  it.effect('an unreachable Auth store keeps a usable issuance retryable, so the same decision is reported again', () =>
    Effect.gen(function* usable() {
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      const request = yield* requestOf('pa-transport-report-1');
      const gateway = gatewayDouble(undefined, undefined, storeDown);
      const failure = yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf()).pipe(
        Effect.provide(gateway.layer),
        Effect.flip,
      );
      expect(failure).toMatchObject({ code: 'AUTH_STORE_UNAVAILABLE', retryable: true });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('past the issuance expiry the delivery is acknowledged: the sweep already cleared the value', () =>
    Effect.gen(function* expired() {
      yield* TestClock.setTime(DateTime.add(ISSUED_AT, { minutes: 31 }).epochMilliseconds);
      const request = yield* requestOf('pa-transport-report-2');
      const binding = boundBy('expired-r1');
      const decision = { ...NO_MESSAGE_DECISION, replayed: true };
      const gateway = gatewayDouble(
        () => Effect.succeed(decision),
        () => Effect.succeedSome(binding),
        storeDown,
      );
      yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf()).pipe(Effect.provide(gateway.layer));
      expect(gateway.order).toStrictEqual([
        'bind:pa-transport-report-2',
        'submit:pa-transport-report-2',
        'report:pa-transport-report-2',
      ]);
      expect(privacyOf(gateway.calls[0]?.request)).toStrictEqual([
        {
          intendedUse: { ref: binding.policy.policyRef, version: binding.policy.revision },
          subject: { bindingRef: binding.bindingRef, kind: 'PRIVACY_BINDING' },
        },
      ]);
      expect(gateway.reported).toStrictEqual([decision]);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe('The Portal Auth source worker ends a request Communications refused for good (#1406 D5)', () => {
  it.effect('records the terminal outcome and acknowledges the delivery, even on its last ordinary attempt', () =>
    Effect.gen(function* refusedForGood() {
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      const request = yield* requestOf('pa-transport-refused');
      const gateway = gatewayDouble(() =>
        Effect.fail(new PortalAuthCommunicationRequestRefused({ code: 'communication_request_source_mismatch' })),
      );
      for (const attemptNumber of [1, 5]) {
        // acknowledged: neither retried nor deferred, so Core never dead-letters it
        yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf({ attemptNumber })).pipe(
          Effect.provide(gateway.layer),
        );
      }
      expect(gateway.reported).toStrictEqual([
        { refused: 'communication_request_source_mismatch' },
        { refused: 'communication_request_source_mismatch' },
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('keeps a usable issuance retryable only while Auth cannot record the refusal', () =>
    Effect.gen(function* storeOutage() {
      yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
      const request = yield* requestOf('pa-transport-refused-store');
      const gateway = gatewayDouble(
        () => Effect.fail(new PortalAuthCommunicationRequestRefused({ code: 'action_policy_denied' })),
        undefined,
        storeDown,
      );
      const failure = yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf()).pipe(
        Effect.provide(gateway.layer),
        Effect.flip,
      );
      expect(failure).toMatchObject({ code: 'AUTH_STORE_UNAVAILABLE', retryable: true });
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe('The Portal Auth source worker submits Privacy references and never erases on a changed body (#1752)', () => {
  it.effect('adds the intended use and subject binding Privacy gave, and none of the resolved scope', () =>
    Effect.gen(function* references() {
      const request = yield* requestOf('pa-transport-privacy-1');
      const gateway = gatewayDouble(undefined, () => Effect.succeedSome(boundBy('fictional-r1')));
      yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf()).pipe(Effect.provide(gateway.layer));
      const submitted = gateway.calls[0]?.request;
      expect(privacyOf(submitted)).toStrictEqual([
        {
          intendedUse: { ref: 'fictional-policy', version: 'fictional-r1' },
          subject: { bindingRef: '00000000-0000-4000-8000-00000000b1d0', kind: 'PRIVACY_BINDING' },
        },
      ]);
      expect(JSON.stringify(submitted)).not.toContain('fictional-controller');
      expect(submitted?.idempotency).toStrictEqual(request.idempotency);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('submits a request Privacy bound nothing for without any reference', () =>
    Effect.gen(function* unbound() {
      const request = yield* requestOf('pa-transport-privacy-2');
      const gateway = gatewayDouble();
      yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf()).pipe(Effect.provide(gateway.layer));
      expect(gateway.calls[0]?.request).toStrictEqual(request);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'reports and erases nothing when Communications already holds the request, whatever the body now says',
    () =>
      Effect.gen(function* committedBefore() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const request = yield* requestOf('pa-transport-privacy-3');
        // the answer to the first submission was lost; the redelivery learns another version (or binding outcome)
        const hashConflict = gatewayDouble(
          () => Effect.fail(new PortalAuthCommunicationRequestAlreadySubmitted()),
          () => Effect.succeedSome(boundBy('fictional-r2')),
        );
        // another submitting principal: Communications' own request identity reports a conflict instead of Core's key
        const identityConflict = gatewayDouble(() =>
          Effect.succeed({
            originalDecisionId: '5d000000-0000-4000-8000-0000000000c1',
            outcome: 'CONFLICT',
            requestId: '5d000000-0000-4000-8000-0000000000c2',
          }),
        );
        for (const gateway of [hashConflict, identityConflict]) {
          for (const attemptNumber of [1, 5]) {
            yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf({ attemptNumber })).pipe(
              Effect.provide(gateway.layer),
            );
          }
          expect(gateway.calls).toHaveLength(2);
          expect(gateway.reported).toStrictEqual([]);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe('The relay over the production transport (#1406 D1)', () => {
  it.effect(
    'a RELAYED row is closed as RELAYED and keeps its protected value until Auth itself ends the issuance',
    () =>
      Effect.gen(function* relayed() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const store = makeCommunicationStoreDouble();
        const request = yield* requestOf('pa-transport-8');
        yield* store.service.record({
          issuance: issuance('pa-transport-8'),
          now: ISSUED_AT,
          request: yield* storedRequestOf(request),
          sealedValue: 'v1.sealed',
          supersede: false,
          tenantId: TENANT,
        });
        const submitted: CommunicationRequestEncoded[] = [];
        const result = yield* relayCommunicationRequests({
          leaseMillis: 30_000,
          leaseOwner: 'relay-transport',
          limit: 8,
          maxRetryMillis: 60_000,
          retryMillis: 1000,
          tenantId: TENANT,
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(CommercePortalAuthCommunicationStore, store.service),
              Layer.succeed(CommercePortalAuthCommunicationRequestSubmitter, {
                submit: (sent) => {
                  submitted.push(sent);
                  return Effect.succeed({ outcome: 'RELAYED' } as const);
                },
              }),
            ),
          ),
        );
        expect(result).toMatchObject({ claimed: 1, relayed: 1 });
        const row = (yield* Ref.get(store.outbox)).get('pa-transport-8');
        expect(row?.state).toBe('RELAYED');
        expect(Option.getOrThrow(row?.outcome ?? Option.none())).toBe('{"outcome":"RELAYED"}');
        expect(
          Option.isSome((yield* Ref.get(store.issuances)).get('pa-transport-8')?.sealedValue ?? Option.none()),
        ).toBe(true);
        expect(submitted).toStrictEqual([request]);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

const unavailableComposition = Layer.succeed(
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService(
    Effect.fail(
      new ActiveApplicationCompositionUnavailableError({ cause: 'fictional', reason: 'Fictional authority' }),
    ),
  ),
);
const trustedTenantScope = Layer.succeed(CommercePortalAuthTrustedScope, {
  current: Effect.succeed({ tenantId: TENANT }),
});
const transportWith = (
  configuration: Record<string, string>,
  composition: Layer.Layer<ActiveApplicationCompositionService>,
) =>
  CommercePortalAuthCommunicationRequestSubmitter.pipe(
    Effect.provide(
      PortalAuthRelayTransportLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            composition,
            trustedTenantScope,
            ConfigProvider.layer(ConfigProvider.fromUnknown(configuration)),
          ),
        ),
      ),
    ),
  );

/** A loopback Shell that records every request reaching it and answers each with an unavailable gateway. */
const recordingShell = Effect.gen(function* recordingShellEffect() {
  const received = yield* Ref.make(0);
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
    Ref.update(received, (count) => count + 1).pipe(Effect.as(HttpServerResponse.empty({ status: 503 }))),
  );
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The recording Shell must bind one loopback TCP server');
  }
  return { origin: `http://127.0.0.1:${server.address.port}`, received };
});
const configurationOf = (origin: string) => ({
  COMMERCE_PORTAL_AUTH_COMMUNICATION_RELAY_API_KEY: 'fictional-relay-key',
  ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: origin,
  ONTOS_COMMUNICATIONS_API_BASE_URL: `${origin}/communications-api`,
  ONTOS_PRIVACY_API_BASE_URL: `${origin}/privacy-api`,
  ONTOS_SHELL_GATEWAY_BASE_URL: `${origin}/shell-super-app-api`,
});
const admittedComposition = Effect.map(
  makeApplicationCompositionSnapshotFixture(['commerce-customer-context']),
  (snapshot) =>
    Layer.succeed(
      ActiveApplicationCompositionService,
      makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    ),
);

describe('The relay loop and the production relay transport (#1406 D1)', () => {
  it.effect(
    'the relay loop submits a committed row of the trusted Tenant within its interval, and none of another Tenant',
    () =>
      Effect.gen(function* loop() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const store = makeCommunicationStoreDouble();
        for (const [name, tenantId] of [
          ['pa-loop-own', TENANT],
          ['pa-loop-foreign', OTHER_TENANT],
        ] as const) {
          yield* store.service.record({
            issuance: issuance(name),
            now: ISSUED_AT,
            request: yield* storedRequestOf(yield* requestOf(name, tenantId)),
            sealedValue: 'v1.sealed',
            supersede: false,
            tenantId,
          });
        }
        const submitted: string[] = [];
        yield* Effect.scoped(
          Effect.gen(function* running() {
            yield* Layer.build(
              makePortalAuthCommunicationRelayLive(Effect.succeed(true)).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(CommercePortalAuthCommunicationStore, store.service),
                    Layer.succeed(CommercePortalAuthCommunicationRequestSubmitter, {
                      submit: (sent) => {
                        submitted.push(sent.occurrence.occurrenceId);
                        return Effect.succeed({ outcome: 'RELAYED' } as const);
                      },
                    }),
                    Layer.succeed(CommercePortalAuthTrustedScope, { current: Effect.succeed({ tenantId: TENANT }) }),
                    NodeCrypto.layer,
                  ),
                ),
              ),
            );
            yield* TestClock.adjust('2 seconds');
          }),
        );
        expect(submitted).toStrictEqual(['pa-loop-own']);
        expect((yield* Ref.get(store.outbox)).get('pa-loop-foreign')?.state).toBe('PENDING');
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'A4: an expired issuance loses its protected value on every tick, without an approved release or a trusted scope, and nothing is sent',
    () =>
      Effect.gen(function* sweep() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const store = makeCommunicationStoreDouble();
        yield* store.service.record({
          issuance: issuance('pa-sweep-expired'),
          now: ISSUED_AT,
          request: yield* storedRequestOf(yield* requestOf('pa-sweep-expired')),
          sealedValue: 'v1.sealed',
          supersede: false,
          tenantId: TENANT,
        });
        const submitted: string[] = [];
        yield* Effect.scoped(
          Effect.gen(function* running() {
            yield* Layer.build(
              // the release is not approved and the realm has no trusted scope: the relay itself does nothing
              makePortalAuthCommunicationRelayLive(Effect.succeed(false)).pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(CommercePortalAuthCommunicationStore, store.service),
                    Layer.succeed(CommercePortalAuthCommunicationRequestSubmitter, {
                      submit: (sent) => {
                        submitted.push(sent.occurrence.occurrenceId);
                        return Effect.succeed({ outcome: 'RELAYED' } as const);
                      },
                    }),
                    Layer.succeed(CommercePortalAuthTrustedScope, {
                      current: Effect.fail(new PortalAuthTrustedScopeUnavailable({ reason: 'NOT_CONFIGURED' })),
                    }),
                    NodeCrypto.layer,
                  ),
                ),
              ),
            );
            // past the issuance's expiry (30 minutes), then two relay intervals
            yield* TestClock.adjust('31 minutes');
            yield* TestClock.adjust('2 seconds');
          }),
        );
        const stored = (yield* Ref.get(store.issuances)).get('pa-sweep-expired');
        expect(Option.isNone(stored?.sealedValue ?? Option.some('missing'))).toBe(true);
        expect(submitted).toStrictEqual([]);
        expect((yield* Ref.get(store.outbox)).get('pa-sweep-expired')?.state).toBe('PENDING');
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.live(
    'the production transport fails closed, and sends nothing, without its configuration or an admitted composition',
    () =>
      Effect.gen(function* failClosed() {
        const request = yield* requestOf('pa-transport-9');
        const shell = yield* recordingShell;
        const unconfigured = yield* transportWith({}, unavailableComposition);
        const unadmitted = yield* transportWith(configurationOf(shell.origin), unavailableComposition);
        for (const transport of [unconfigured, unadmitted]) {
          const failure = yield* Effect.flip(transport.submit(request));
          expect(Schema.is(PortalAuthCommunicationUnavailable)(failure)).toBe(true);
          expect(failure).toMatchObject({ operation: 'relay-portal-auth-communication-request' });
          expect(JSON.stringify(failure)).not.toContain('fictional-relay-key');
        }
        // nothing reached the network: the missing configuration and the missing composition each stopped it
        expect(yield* Ref.get(shell.received)).toBe(0);
        // CONTROL: the same configured transport with an admitted composition does reach the Shell, so the composition
        // gate alone is what kept the call above from leaving
        const admitted = yield* transportWith(configurationOf(shell.origin), yield* admittedComposition);
        expect(Schema.is(PortalAuthCommunicationUnavailable)(yield* Effect.flip(admitted.submit(request)))).toBe(true);
        expect(yield* Ref.get(shell.received)).toBeGreaterThanOrEqual(1);
      }).pipe(Effect.scoped),
  );
});

/** The relay configuration as an enabled relay reads it from the given deployment environment. */
const readUnder = (environment: Record<string, string>) =>
  Effect.result(portalAuthCommunicationRelayConfiguration).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
  );

describe('The relay configuration and its one key per Tenant (#1406)', () => {
  it.live('presents the relay key only for a request of the realm trusted Tenant, and sends nothing for another', () =>
    Effect.gen(function* oneKeyPerTenant() {
      const shell = yield* recordingShell;
      const transport = yield* transportWith(configurationOf(shell.origin), yield* admittedComposition);
      const failure = yield* Effect.flip(transport.submit(yield* requestOf('pa-transport-foreign', OTHER_TENANT)));
      expect(Schema.is(PortalAuthCommunicationUnavailable)(failure)).toBe(true);
      expect(JSON.stringify(failure)).not.toContain('fictional-relay-key');
      expect(yield* Ref.get(shell.received)).toBe(0);
      // CONTROL: the trusted Tenant's own request does reach the Shell with the same key
      yield* Effect.flip(transport.submit(yield* requestOf('pa-transport-own')));
      expect(yield* Ref.get(shell.received)).toBeGreaterThanOrEqual(1);
    }).pipe(Effect.scoped),
  );

  it.effect('requires all four values once the relay is enabled, naming the missing keys and never a value', () =>
    Effect.gen(function* requiredKeys() {
      const complete = configurationOf('https://fictional.example');
      const configured = yield* readUnder(complete);
      expect(Result.isSuccess(configured)).toBe(true);
      for (const key of Object.values(PORTAL_AUTH_COMMUNICATION_RELAY_VARIABLES)) {
        const { [key]: _omitted, ...withoutKey } = complete;
        for (const environment of [withoutKey, { ...complete, [key]: '  ' }]) {
          const read = yield* readUnder(environment);
          expect(read).toStrictEqual(Result.fail(new PortalAuthCommunicationRelayConfigurationError({ keys: [key] })));
        }
      }
      const key = PORTAL_AUTH_COMMUNICATION_RELAY_VARIABLES.apiKey;
      expect(yield* readUnder({ ...complete, [key]: [' $', '{migrator_RELAY_KEY} '].join('') })).toStrictEqual(
        Result.fail(new PortalAuthCommunicationRelayConfigurationError({ keys: [key] })),
      );
      // a gateway URL carrying credentials or a query is malformed; nothing of the configured values is echoed
      const malformed = yield* readUnder({
        ...complete,
        ONTOS_SHELL_GATEWAY_BASE_URL: 'https://user:fictional-secret@fictional.example/shell?x=1',
      });
      expect(malformed).toStrictEqual(
        Result.fail(new PortalAuthCommunicationRelayConfigurationError({ keys: ['ONTOS_SHELL_GATEWAY_BASE_URL'] })),
      );
      expect(JSON.stringify(malformed)).not.toContain('fictional-secret');
      expect(yield* readUnder({})).toStrictEqual(
        Result.fail(
          new PortalAuthCommunicationRelayConfigurationError({
            keys: Object.values(PORTAL_AUTH_COMMUNICATION_RELAY_VARIABLES),
          }),
        ),
      );
    }),
  );

  it.effect('treats a blank relay credential as no credential, so a deployment without the relay is not enabled', () =>
    Effect.gen(function* blankCredential() {
      for (const [environment, named] of [
        [{}, false],
        [{ COMMERCE_PORTAL_AUTH_COMMUNICATION_RELAY_API_KEY: ' ' }, false],
        [{ COMMERCE_PORTAL_AUTH_COMMUNICATION_RELAY_API_KEY: 'fictional-relay-key' }, true],
      ] as const) {
        const credential = yield* relayCredential.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
        );
        expect(Option.isSome(credential)).toBe(named);
      }
    }),
  );
});
