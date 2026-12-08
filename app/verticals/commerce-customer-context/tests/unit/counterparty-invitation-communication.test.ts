import { CommunicationRequestSchema } from '@app/communications-contracts/communication-request';
import type { CommunicationRequestEncoded } from '@app/communications-contracts/communication-request';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { BindPreVerificationSubjectResultSchema } from '@app/privacy-contracts/bind-pre-verification-subject';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { getActionHandler } from '@app/core-runtime/testing/actions';
import { Effect, Layer, Logger, Option, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import type { ActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import type { DomainEventContractMap } from '../../../../packages/core-runtime/src/actions/events.ts';
import type { OutboxPayload as ProofDeliveryReference } from '../../shared/outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';
import { relayCounterpartyInvitationCommunicationAction } from '../../src/actions/relay-counterparty-invitation-communication.action.ts';
import { counterpartyInvitationCommunicationRequest } from '../../src/invitation-communications/communication-request.ts';
import { InvitationCommunicationRelay } from '../../src/invitation-communications/relay-transport.ts';
import { InvitationCommunicationRelayUnavailable } from '../../src/invitation-communications/relay-unavailable.ts';
import type { PortalAuthSubmission } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import { preVerificationBindPayloadOfRequest } from '../../src/portal-auth/communications/pre-verification-privacy-binding.ts';
import { PortalAuthCommunicationRequestAlreadySubmitted } from '../../src/workers/portal-auth-communication-request-already-submitted.ts';
import { PortalAuthCommunicationRequestRefused } from '../../src/workers/portal-auth-communication-request-refused.ts';
import { PortalAuthCommunicationSourceGateway } from '../../src/workers/portal-auth-communication-source-gateway.ts';
import { PortalAuthPreVerificationPrivacyGateway } from '../../src/workers/portal-auth-pre-verification-privacy-gateway.ts';
import {
  handleRequestCounterpartyInvitationCommunication,
  requestCounterpartyInvitationCommunicationWorker,
} from '../../src/workers/request-counterparty-invitation-communication.worker.ts';
import { SubmitPortalAuthCommunicationRequestRejected } from '../../src/workers/submit-portal-auth-communication-request-rejected.ts';
import {
  handleSubmitCounterpartyInvitationCommunicationRequest,
  submitCounterpartyInvitationCommunicationRequestWorker,
} from '../../src/workers/submit-counterparty-invitation-communication-request.worker.ts';

/**
 * #1405, the producer of the invitation's Communication Request: the committed reference-only proof delivery message, the
 * relay Action, the source worker and the request it submits. The relay transport and the Communications submission are
 * labelled doubles. Every value is FICTIONAL.
 */

const TENANT = '7e000000-0000-4000-8000-0000000000e1';
const OTHER_TENANT = '7e000000-0000-4000-8000-0000000000e2';
const LEGAL_ENTITY = '7e000000-0000-4000-8000-0000000000e3';
const INVITATION = '7e000000-0000-4000-8000-0000000000e4';
const ISSUE = '7e000000-0000-4000-8000-0000000000e5';
const PROOF = '7e000000-0000-4000-8000-0000000000e6';
const COMPOSITION = 'a'.repeat(64);
const ISSUED_AT = '2026-11-22T10:00:00.000Z';
const EXPIRES_AT = '2026-11-29T10:00:00.000Z';
const ISSUED_MS = Date.parse(ISSUED_AT);
const DELIVERY_TOPIC = 'commerce.customer-context.counterparty-invitation-delivery-requested.v1';
const REQUESTED_TOPIC = 'commerce.customer-context.counterparty-invitation-communication-requested.v1';
const OBSERVATION_TOPIC = 'commerce.customer-context.counterparty-invitation-communication-observation-requested.v1';
const RELAY_WORKER = 'commerce.customer-context.request-counterparty-invitation-communication';
const SUBMIT_WORKER = 'commerce.customer-context.submit-counterparty-invitation-communication-request';

const reference: ProofDeliveryReference = {
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: '7e000000-0000-4000-8000-0000000000e7',
    resourceType: 'party.registry.counterparty',
    tenantId: TENANT,
  },
  expiresAt: EXPIRES_AT,
  invitationRef: {
    moduleId: 'commerce.customer-context',
    resourceId: INVITATION,
    resourceType: 'commerce.customer-context.counterparty-access-invitation',
    tenantId: TENANT,
  },
  issueActionInvocationId: ISSUE,
  issuedAt: ISSUED_AT,
  legalEntityId: LEGAL_ENTITY,
  proofReference: PROOF,
};

const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: '7e000000-0000-4000-8000-0000000000f1',
    authContextRef: 'fictional-api-key:invitation-relay',
    authMethod: 'api_key' as const,
    correlationId: 'invitation-relay',
    principalId: '7e000000-0000-4000-8000-0000000000f2',
    tenantId: TENANT,
  },
  COMPOSITION,
);

const actionContext = <DomainEvents extends DomainEventContractMap>(collector: ActionCollector<DomainEvents>) => ({
  actionInvocationId: '7e000000-0000-4000-8000-0000000000f3',
  addDomainEvent: collector.addDomainEvent,
  addOutboxMessage: collector.addOutboxMessage,
  compositionRevision: COMPOSITION,
  recordAuditEvidence: collector.recordAuditEvidence,
  recordDataAccess: collector.recordDataAccess,
  scope,
  services: {},
});

const relayAction = (delivery: ProofDeliveryReference) => {
  const { descriptor } = relayCounterpartyInvitationCommunicationAction;
  const collector = createActionCollector(
    descriptor.domainEvents,
    'commerce.customer-context',
    descriptor.accessEvidencePolicy,
    descriptor.auditEvidenceSchema,
    COMPOSITION,
  );
  return getActionHandler(relayCounterpartyInvitationCommunicationAction)({ delivery }, actionContext(collector)).pipe(
    Effect.result,
    Effect.map((result) => ({ material: collector.snapshot(), result })),
  );
};

const deliveryOf = (
  workerKey: string,
  topic: string,
  overrides: Partial<OutboxWorkerHandlerContext> = {},
): OutboxWorkerHandlerContext => ({
  attemptNumber: 1,
  claimId: 'claim:invitation',
  compositionRevision: COMPOSITION,
  consumerModuleKey: 'commerce.customer-context',
  deliveryId: 'delivery:invitation',
  domainEventId: 'event:invitation',
  messageId: 'message:invitation',
  producerModuleKey: 'commerce.customer-context',
  tenantId: TENANT,
  tenantSequenceNo: 1n,
  topic,
  workerKey,
  ...overrides,
});
const relayDelivery = (overrides?: Partial<OutboxWorkerHandlerContext>) =>
  deliveryOf(RELAY_WORKER, DELIVERY_TOPIC, overrides);
const submitDelivery = (overrides?: Partial<OutboxWorkerHandlerContext>) =>
  deliveryOf(SUBMIT_WORKER, REQUESTED_TOPIC, overrides);

const relayDouble = (
  answer: () => Effect.Effect<void, InvitationCommunicationRelayUnavailable> = () => Effect.void,
) => {
  const relayed: ProofDeliveryReference[] = [];
  const layer = Layer.succeed(InvitationCommunicationRelay, {
    relay: (delivery) => {
      relayed.push(delivery);
      return answer();
    },
  });
  return { layer, relayed };
};

const decided = {
  decision: { intents: [{ intentId: 'intent-1', status: 'PENDING_HANDOFF' }], kind: 'MESSAGE_INTENTS' },
  decisionId: '7e000000-0000-4000-8000-0000000000f4',
  outcome: 'DECIDED',
  replayed: false,
  requestId: '7e000000-0000-4000-8000-0000000000f5',
} as const satisfies PortalAuthSubmission;

type GatewayAnswer = Effect.Effect<
  PortalAuthSubmission,
  | PortalAuthCommunicationRequestAlreadySubmitted
  | PortalAuthCommunicationRequestRefused
  | SubmitPortalAuthCommunicationRequestRejected
>;
type PrivacyAnswer = ReturnType<(typeof PortalAuthPreVerificationPrivacyGateway.Service)['bind']>;
/** Privacy binds nothing unless a test says otherwise: no policy is the default of a deployment. */
const privacyDouble = (answer: () => PrivacyAnswer = () => Effect.succeedNone) => {
  const asked: CommunicationRequestEncoded[] = [];
  const layer = Layer.succeed(PortalAuthPreVerificationPrivacyGateway, {
    bind: (request) => {
      asked.push(request);
      return answer();
    },
  });
  return { asked, layer };
};
const gatewayDouble = (
  answer: () => GatewayAnswer = () => Effect.succeed(decided),
  privacy: ReturnType<typeof privacyDouble> = privacyDouble(),
) => {
  const submitted: CommunicationRequestEncoded[] = [];
  const gateway = Layer.succeed(PortalAuthCommunicationSourceGateway, {
    submit: (request) => {
      submitted.push(request);
      return answer();
    },
  });
  return { layer: Layer.merge(gateway, privacy.layer), submitted };
};
const outage = () =>
  Effect.fail(
    new SubmitPortalAuthCommunicationRequestRejected({
      code: 'COMMUNICATIONS_UNAVAILABLE',
      reason: 'FICTIONAL outage, or a company the Shell issues no call for',
      retryable: true,
    }),
  );

describe('The invitation relay Action (#1405)', () => {
  it.effect('queues the committed reference once for the source worker and decides nothing', () =>
    Effect.gen(function* queued() {
      const { material, result } = yield* relayAction(reference);
      expect(result).toMatchObject({ success: { outcome: 'RELAYED' } });
      expect(material.domainEvents.map(({ eventType }) => eventType)).toStrictEqual([
        REQUESTED_TOPIC,
        OBSERVATION_TOPIC,
      ]);
      expect(material.outboxMessages.map(({ message }) => message.topic)).toStrictEqual([
        REQUESTED_TOPIC,
        OBSERVATION_TOPIC,
      ]);
      expect(material.outboxMessages.map(({ message }) => message.payloadJson)).toStrictEqual([
        { delivery: reference },
        { delivery: reference },
      ]);
      // only the request carries completion debt; the outcome observer's copy may stay pending for days and holds no drain
      expect(material.outboxMessages.map(({ completion }) => completion)).toStrictEqual([
        { consumerModuleKey: 'commerce.customer-context', originalRevision: COMPOSITION },
        undefined,
      ]);
    }),
  );

  it.effect('refuses a reference of another Tenant and queues nothing', () =>
    Effect.gen(function* refused() {
      const foreign: ProofDeliveryReference[] = [
        { ...reference, invitationRef: { ...reference.invitationRef, tenantId: OTHER_TENANT } },
        { ...reference, counterpartyRef: { ...reference.counterpartyRef, tenantId: OTHER_TENANT } },
      ];
      for (const delivery of foreign) {
        const { material, result } = yield* relayAction(delivery);
        expect(result).toMatchObject({ failure: { code: 'invitation_communication_scope_mismatch' } });
        expect(material.domainEvents).toHaveLength(0);
        expect(material.outboxMessages).toHaveLength(0);
      }
    }),
  );
});

describe('The invitation Communication Request (#1405)', () => {
  it.effect('names the proof, its original contact and the exact scope, and no address, proof or Permission', () =>
    Effect.gen(function* request() {
      const encoded = yield* counterpartyInvitationCommunicationRequest(reference);
      const decoded = yield* Schema.decodeUnknownEffect(CommunicationRequestSchema, { onExcessProperty: 'error' })(
        encoded,
      );
      const issueRef = {
        moduleId: 'commerce.customer-context',
        resourceId: ISSUE,
        resourceType: 'commerce.customer-context.counterparty-invitation-issue',
      };
      const invitationScope = {
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId: reference.counterpartyRef.resourceId,
          resourceType: 'party.registry.counterparty',
        },
        legalEntityId: LEGAL_ENTITY,
        tenantId: TENANT,
      };
      expect(encoded).toMatchObject({
        occurrence: { occurrenceId: PROOF, revision: 1, validUntil: EXPIRES_AT },
        originalRecipients: [
          {
            originalContact: {
              contactRef: {
                resourceId: PROOF,
                resourceType: 'commerce.customer-context.counterparty-invitation-endpoint',
              },
              evidence: { kind: 'HISTORICAL_SNAPSHOT', snapshotRef: issueRef },
            },
            recipientRef: {
              resourceId: INVITATION,
              resourceType: 'commerce.customer-context.counterparty-invitation-recipient',
            },
            role: 'invitee',
            scope: invitationScope,
            validAt: ISSUED_AT,
          },
        ],
        purpose: 'commerce.customer-context.counterparty-access-invitation',
        scope: invitationScope,
        source: { moduleKey: 'commerce.customer-context' },
      });
      // one request identity per proof: a Resend is another proof and so another request, never a resend of this one
      expect(encoded.idempotency.key).toBe(`commerce.customer-context.counterparty-invitation:${PROOF}`);
      expect(decoded.resendOf).toBeUndefined();
      expect(decoded.originalRecipients[0]?.privacy).toBeUndefined();

      const storefront = yield* counterpartyInvitationCommunicationRequest({ ...reference, storefrontId: 'shop-one' });
      expect(storefront.scope.storefrontRef?.resourceId).toBe('shop-one');
      expect(storefront.originalRecipients[0]?.scope).toStrictEqual(storefront.scope);
    }),
  );
});

describe('The invitation relay worker (#1405)', () => {
  it.effect('relays exactly the committed reference of its own delivery', () =>
    Effect.gen(function* relays() {
      const relay = relayDouble();
      yield* handleRequestCounterpartyInvitationCommunication(reference, relayDelivery()).pipe(
        Effect.provide(relay.layer),
      );
      expect(relay.relayed).toStrictEqual([reference]);
      for (const foreign of [
        relayDelivery({ tenantId: OTHER_TENANT }),
        relayDelivery({ topic: REQUESTED_TOPIC }),
        relayDelivery({ workerKey: SUBMIT_WORKER }),
      ]) {
        const failure = yield* handleRequestCounterpartyInvitationCommunication(reference, foreign).pipe(
          Effect.provide(relay.layer),
          Effect.flip,
        );
        expect(failure).toMatchObject({ code: 'WORKER_CONTEXT_INVALID' });
      }
      expect(relay.relayed).toHaveLength(1);
    }),
  );

  it.effect('defers no failure, so an unrelayed reference ends dead after Core’s retry budget', () =>
    Effect.gen(function* fails() {
      // long before the expiry: nothing but the retry budget decides how long the delivery stays open
      yield* TestClock.setTime(ISSUED_MS);
      for (const code of ['INVITATION_RELAY_NOT_CONFIGURED', 'INVITATION_RELAY_UNAVAILABLE'] as const) {
        const relay = relayDouble(() =>
          Effect.fail(new InvitationCommunicationRelayUnavailable({ code, reason: 'FICTIONAL' })),
        );
        for (const attemptNumber of [4, 5]) {
          const failure = yield* handleRequestCounterpartyInvitationCommunication(
            reference,
            relayDelivery({ attemptNumber }),
          ).pipe(Effect.provide(relay.layer), Effect.flip);
          expect(Schema.is(InvitationCommunicationRelayUnavailable)(failure)).toBe(true);
          expect(failure).toMatchObject({ code });
        }
      }
      expect(requestCounterpartyInvitationCommunicationWorker.descriptor.maxDeferralMs).toBeUndefined();
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe('The invitation source worker (#1405, #1664)', () => {
  it.effect('submits the same request again at a redelivery, so nothing is ever a second request', () =>
    Effect.gen(function* submits() {
      const gateway = gatewayDouble();
      const run = handleSubmitCounterpartyInvitationCommunicationRequest(
        { delivery: reference },
        submitDelivery(),
      ).pipe(Effect.provide(gateway.layer));
      yield* run;
      yield* run;
      const expected = yield* counterpartyInvitationCommunicationRequest(reference);
      expect(gateway.submitted).toStrictEqual([expected, expected]);
    }),
  );

  it.effect('defers no unanswered intake: every attempt sends the same request and fails', () =>
    Effect.gen(function* fails() {
      yield* TestClock.setTime(ISSUED_MS);
      const gateway = gatewayDouble(outage);
      for (const attemptNumber of [1, 5]) {
        const failure = yield* handleSubmitCounterpartyInvitationCommunicationRequest(
          { delivery: reference },
          submitDelivery({ attemptNumber }),
        ).pipe(Effect.provide(gateway.layer), Effect.flip);
        expect(Schema.is(SubmitPortalAuthCommunicationRequestRejected)(failure)).toBe(true);
        expect(failure).toMatchObject({ code: 'COMMUNICATIONS_UNAVAILABLE' });
      }
      expect(new Set(gateway.submitted.map(({ idempotency }) => idempotency.key)).size).toBe(1);
      expect(submitCounterpartyInvitationCommunicationRequestWorker.descriptor.maxDeferralMs).toBeUndefined();
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('warns about every final answer under which nothing is sent, and only about those', () =>
    Effect.gen(function* warns() {
      const stopped = {
        ...decided,
        decision: {
          intents: [{ intentId: 'intent-1', reason: 'FICTIONAL_STOP', status: 'NOT_SENT' }],
          kind: 'MESSAGE_INTENTS',
        },
      } as const satisfies PortalAuthSubmission;
      const noMessage = {
        ...decided,
        decision: { kind: 'NO_MESSAGE', reason: 'FICTIONAL_NO_MESSAGE' },
      } as const satisfies PortalAuthSubmission;
      const answers: (readonly [string, () => GatewayAnswer])[] = [
        ['Info', () => Effect.succeed(decided)],
        ['Info', () => Effect.fail(new PortalAuthCommunicationRequestAlreadySubmitted())],
        ['Warn', () => Effect.succeed(noMessage)],
        ['Warn', () => Effect.succeed(stopped)],
        [
          'Warn',
          () => Effect.fail(new PortalAuthCommunicationRequestRefused({ code: 'communication_request_invalid' })),
        ],
      ];
      for (const [level, answer] of answers) {
        const levels: string[] = [];
        yield* handleSubmitCounterpartyInvitationCommunicationRequest({ delivery: reference }, submitDelivery()).pipe(
          Effect.provide(gatewayDouble(answer).layer),
          Effect.provide(Logger.layer([Logger.make(({ logLevel }) => levels.push(logLevel))])),
        );
        expect(levels).toStrictEqual([level]);
      }
    }),
  );

  it.effect('acknowledges a final refusal, a held request and a conflict without another attempt', () =>
    Effect.gen(function* final() {
      const answers: (() => GatewayAnswer)[] = [
        () => Effect.fail(new PortalAuthCommunicationRequestRefused({ code: 'communication_request_scope_mismatch' })),
        () => Effect.fail(new PortalAuthCommunicationRequestAlreadySubmitted()),
        () => Effect.succeed({ originalDecisionId: decided.decisionId, outcome: 'CONFLICT', requestId: 'request-1' }),
      ];
      for (const answer of answers) {
        const gateway = gatewayDouble(answer);
        const result = yield* handleSubmitCounterpartyInvitationCommunicationRequest(
          { delivery: reference },
          submitDelivery({ attemptNumber: 5 }),
        ).pipe(Effect.provide(gateway.layer), Effect.result);
        expect(Result.isSuccess(result)).toBe(true);
        expect(gateway.submitted).toHaveLength(1);
      }
    }),
  );

  it.effect('binds the invitation’s recipient first and submits Privacy’s own references with the request', () =>
    Effect.gen(function* binds() {
      const request = yield* counterpartyInvitationCommunicationRequest(reference);
      // the subject is the invitation, so a Resend keeps it and a new invitation is another subject
      expect(preVerificationBindPayloadOfRequest(request)).toStrictEqual(
        Option.some({
          occurrence: { occurrenceId: PROOF, validUntil: EXPIRES_AT },
          source: {
            moduleId: 'commerce.customer-context',
            resourceId: INVITATION,
            resourceType: 'commerce.customer-context.counterparty-invitation-recipient',
          },
          sourcePurposeRef: 'commerce.customer-context.counterparty-access-invitation',
        }),
      );
      const bound = {
        bindingRef: '7e000000-0000-4000-8000-0000000000f6',
        policy: { policyRef: 'fictional-policy:invitation', revision: 'fictional-r1' },
        scope: {
          controllerRef: 'fictional-controller',
          dataCategoryRefs: ['fictional:contact'],
          operation: 'FICTIONAL_SEND',
          processingScopeRef: { scopeId: 'fictional-scope', scopeType: 'privacy.processing-scope' },
          purposeRef: 'fictional-purpose',
          purposeVersionId: 'fictional-purpose-v1',
          recipientRefs: ['fictional.communications'],
          subjectRef: {
            moduleId: 'privacy.core',
            resourceId: '7e000000-0000-4000-8000-0000000000f6',
            resourceType: 'privacy.core.privacy-subject',
            tenantId: TENANT,
          },
        },
        status: 'ACTIVE',
        validUntil: EXPIRES_AT,
      } as const;
      const privacy = privacyDouble(() =>
        Schema.decodeUnknownEffect(BindPreVerificationSubjectResultSchema)(bound).pipe(Effect.orDie, Effect.asSome),
      );
      const gateway = gatewayDouble(undefined, privacy);
      yield* handleSubmitCounterpartyInvitationCommunicationRequest({ delivery: reference }, submitDelivery()).pipe(
        Effect.provide(gateway.layer),
      );
      expect(privacy.asked).toStrictEqual([request]);
      expect(gateway.submitted[0]?.originalRecipients[0]?.privacy).toStrictEqual({
        intendedUse: { ref: 'fictional-policy:invitation', version: 'fictional-r1' },
        subject: { bindingRef: bound.bindingRef, kind: 'PRIVACY_BINDING' },
      });
      expect(gateway.submitted[0]?.idempotency).toStrictEqual(request.idempotency);
    }),
  );

  it.effect('submits nothing while Privacy cannot answer, and an unbound request where Privacy binds nothing', () =>
    Effect.gen(function* unavailable() {
      const down = privacyDouble(outage);
      const gateway = gatewayDouble(undefined, down);
      const failure = yield* handleSubmitCounterpartyInvitationCommunicationRequest(
        { delivery: reference },
        submitDelivery(),
      ).pipe(Effect.provide(gateway.layer), Effect.flip);
      expect(failure).toMatchObject({ retryable: true });
      expect(gateway.submitted).toHaveLength(0);

      const unbound = gatewayDouble();
      yield* handleSubmitCounterpartyInvitationCommunicationRequest({ delivery: reference }, submitDelivery()).pipe(
        Effect.provide(unbound.layer),
      );
      expect(unbound.submitted[0]?.originalRecipients[0]?.privacy).toBeUndefined();
    }),
  );

  it.effect('submits nothing for a delivery that is not its own', () =>
    Effect.gen(function* foreign() {
      const gateway = gatewayDouble();
      const failure = yield* handleSubmitCounterpartyInvitationCommunicationRequest(
        { delivery: reference },
        submitDelivery({ tenantId: OTHER_TENANT }),
      ).pipe(Effect.provide(gateway.layer), Effect.flip);
      expect(failure).toMatchObject({ code: 'WORKER_CONTEXT_INVALID', retryable: false });
      expect(gateway.submitted).toHaveLength(0);
    }),
  );
});
