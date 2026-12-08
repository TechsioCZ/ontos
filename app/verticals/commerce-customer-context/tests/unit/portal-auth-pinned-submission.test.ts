import type { CommunicationRequestEncoded } from '@app/communications-contracts/communication-request';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import { BindPreVerificationSubjectResultSchema } from '@app/privacy/actions/bind-pre-verification-subject';
import { PortalAuthProtectedReleaseRequestSchema } from '@app/portal-auth-contracts/portal-auth-protected-release';
import { DateTime, Effect, Layer, Logger, Option, Redacted, Ref, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { PortalAuthIssuanceRefSchema } from '../../shared/portal-auth-communications.ts';
import { portalAuthProtectedReleaseAnswer } from '../../src/api/portal-auth-protected-release.read.ts';
import { CommercePortalAuthCommunicationRequestSubmitter } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import type { PortalAuthSubmission } from '../../src/portal-auth/communications/communication-request-submitter.ts';
import type { PortalAuthCommunicationStoreService } from '../../src/portal-auth/communications/communication-store.ts';
import { PortalAuthCommunicationUnavailable } from '../../src/portal-auth/communications/communication-unavailable.ts';
import { communicationDecisionReporterLayer } from '../../src/portal-auth/communications/decision-report.ts';
import type { HeldIssuance } from '../../src/portal-auth/communications/issuance.ts';
import {
  CommercePortalAuthProtectedHandoff,
  protectedHandoffLayer,
} from '../../src/portal-auth/communications/protected-handoff.ts';
import type { ProtectedHandoffService } from '../../src/portal-auth/communications/protected-handoff.ts';
import { relayCommunicationRequests } from '../../src/portal-auth/communications/request-relay.ts';
import { portalAuthCommunicationRequest } from '../../src/portal-auth/communications/request.ts';
import { PortalAuthCommunicationRequestAlreadySubmitted } from '../../src/workers/portal-auth-communication-request-already-submitted.ts';
import { PortalAuthCommunicationSourceGateway } from '../../src/workers/portal-auth-communication-source-gateway.ts';
import { PortalAuthPreVerificationPrivacyGateway } from '../../src/workers/portal-auth-pre-verification-privacy-gateway.ts';
import { handleSubmitPortalAuthCommunicationRequest } from '../../src/workers/submit-portal-auth-communication-request.worker.ts';
import {
  communicationStoreLayers,
  makeCommunicationStoreDouble,
} from '../support/portal-auth-communication-store.double.ts';

/**
 * T3-17 on the production relay path: the source worker pins the FIRST Privacy-bound body it submits for a request on Auth's own
 * outbox row and resubmits exactly that body on every redelivery. Communications then sees an identical request and replays its
 * stored decision, which the worker reports, so a release of a RELAYED row is no longer left unavailable until the expiry.
 * Communications, Core's idempotency and Privacy are doubles; the store is the labelled in-memory double. Every value is
 * FICTIONAL.
 */

const ref = Schema.decodeSync(PortalAuthIssuanceRefSchema);
const TENANT = '7e000000-0000-4000-8000-000000000001';
const ISSUED_AT = DateTime.makeUnsafe('2026-11-19T10:00:00.000Z');
const ADDRESS = 'canary-pinned-holder-4e1b@example.test';
const MARKER_TOKEN = 'CANARY-PINNED-TOKEN-0d9a';
const LINK = `https://portal.example.test/verify?token=${MARKER_TOKEN}`;
const BINDING = { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' };

const held = (name: string): HeldIssuance => ({
  endpoint: Redacted.make(ADDRESS),
  issuance: {
    expiresAt: DateTime.add(ISSUED_AT, { minutes: 15 }),
    flow: 'verify-email',
    issuanceRef: ref(name),
    issuedAt: ISSUED_AT,
    providerSubjectId: 'subject-1',
  },
  ledgerToken: Redacted.make('fictional-ledger-token'),
  secret: Redacted.make(LINK),
});

const deliveryOf = (attemptNumber: number): OutboxWorkerHandlerContext => ({
  attemptNumber,
  claimId: `claim:pinned:${String(attemptNumber)}`,
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: 'commerce.customer-context',
  deliveryId: `delivery:pinned:${String(attemptNumber)}`,
  domainEventId: 'event:pinned',
  messageId: 'message:pinned',
  producerModuleKey: 'commerce.customer-context',
  tenantId: TENANT,
  tenantSequenceNo: 1n,
  topic: 'commerce.customer-context.portal-auth-communication-requested.v1',
  workerKey: 'commerce.customer-context.submit-portal-auth-communication-request',
});

/** A FICTIONAL Privacy binding; each delivery's bind may learn another policy revision (#1752). */
const boundBy = (revision: string) =>
  Schema.decodeUnknownSync(BindPreVerificationSubjectResultSchema)({
    bindingRef: '00000000-0000-4000-8000-00000000b1d0',
    policy: { policyRef: 'fictional-policy', revision },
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

const DECIDED = {
  decision: { intents: [{ intentId: BINDING.intentId, status: 'PENDING_HANDOFF' }], kind: 'MESSAGE_INTENTS' },
  decisionId: 'decision-pinned',
  outcome: 'DECIDED',
  replayed: false,
  requestId: 'request-pinned',
} as const satisfies PortalAuthSubmission;

/**
 * Communications behind Core's idempotency, as a double: the first body under a key is decided; the byte-identical body again
 * replays the stored decision; another body under the same key is Core's `action_request_hash_conflict`.
 */
const communicationsDouble = (committedBefore: readonly (readonly [string, string])[] = []) => {
  const bodies: string[] = [];
  const committed = new Map<string, string>(committedBefore);
  const layer = Layer.succeed(PortalAuthCommunicationSourceGateway, {
    submit: (request: CommunicationRequestEncoded) =>
      Effect.suspend(() => {
        const body = JSON.stringify(request);
        bodies.push(body);
        const first = committed.get(request.idempotency.key);
        if (first === undefined) {
          committed.set(request.idempotency.key, body);
          return Effect.succeed<PortalAuthSubmission>(DECIDED);
        }
        return first === body
          ? Effect.succeed<PortalAuthSubmission>({ ...DECIDED, replayed: true })
          : Effect.fail(new PortalAuthCommunicationRequestAlreadySubmitted());
      }),
  });
  return { bodies, layer };
};

/** Privacy as a double that answers each bind with the next revision, as a redelivery may learn a newer one. */
const privacyDouble = () => {
  const binds: string[] = [];
  const layer = Layer.succeed(PortalAuthPreVerificationPrivacyGateway, {
    bind: () =>
      Effect.sync(() => {
        binds.push('bind');
        return Option.some(boundBy(`fictional-r${String(binds.length)}`));
      }),
  });
  return { binds, layer };
};

/** The store, whose decision write fails `failures` times first: Auth cannot record the reported decision now. */
const flakyDecisionStore = (store: PortalAuthCommunicationStoreService, failures: number) => {
  const left = Ref.makeUnsafe(failures);
  return {
    ...store,
    recordDecision: (input) =>
      Ref.modify(left, (n) => [n, Math.max(0, n - 1)] as const).pipe(
        Effect.flatMap((n) =>
          n > 0
            ? Effect.fail(new PortalAuthCommunicationUnavailable({ operation: 'request-decision' }))
            : store.recordDecision(input),
        ),
      ),
  } satisfies PortalAuthCommunicationStoreService;
};

const decodeReleaseRequest = Schema.decodeUnknownSync(PortalAuthProtectedReleaseRequestSchema);
const releaseOf = (handoff: ProtectedHandoffService, issuanceRef: string) =>
  portalAuthProtectedReleaseAnswer(
    decodeReleaseRequest({
      binding: BINDING,
      flow: 'verify-email',
      issuanceRef,
      recipientSubjectId: 'subject-1',
      slot: 'verification_link',
    }),
    { handoff: Option.some(handoff) },
  );

/** Holds the issuance with its request and lets the production relay hand it on: the row ends RELAYED. */
const heldAndRelayed = (store: PortalAuthCommunicationStoreService, name: string) =>
  Effect.gen(function* relayed() {
    const handoff = yield* CommercePortalAuthProtectedHandoff.pipe(
      Effect.provide(
        protectedHandoffLayer(() => Effect.succeed('CURRENT')).pipe(Layer.provide(communicationStoreLayers(store))),
      ),
    );
    const value = held(name);
    const request = yield* portalAuthCommunicationRequest(value.issuance, { tenantId: TENANT });
    yield* handoff.hold(value, { request, supersede: true, tenantId: TENANT });
    yield* relayCommunicationRequests({
      leaseMillis: 60_000,
      leaseOwner: 'relay-pinned',
      limit: 10,
      maxRetryMillis: 60_000,
      retryMillis: 1000,
      tenantId: TENANT,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          communicationStoreLayers(store),
          Layer.succeed(CommercePortalAuthCommunicationRequestSubmitter, {
            submit: () => Effect.succeed({ outcome: 'RELAYED' as const }),
          }),
        ),
      ),
    );
    return { handoff, request };
  });

describe('The Portal Auth source worker pins the first submitted body (T3-17, #1752)', () => {
  it.effect(
    'RELAYED row: the first submit is decided, its report fails, the redelivery resubmits the pinned body and the release is served',
    () =>
      Effect.gen(function* stall() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const double = makeCommunicationStoreDouble();
        const { handoff, request } = yield* heldAndRelayed(double.service, 'pa-pinned-1');
        expect(Option.getOrUndefined(yield* double.service.decisionOf(ref('pa-pinned-1')))).toBe(
          '{"outcome":"RELAYED"}',
        );
        const communications = communicationsDouble();
        const privacy = privacyDouble();
        const worker = Layer.mergeAll(
          communications.layer,
          privacy.layer,
          communicationDecisionReporterLayer.pipe(
            Layer.provide(communicationStoreLayers(flakyDecisionStore(double.service, 1))),
          ),
        );
        // first delivery: Communications decides, Auth cannot record the decision now, the delivery is retried
        const first = yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf(1)).pipe(
          Effect.provide(worker),
          Effect.flip,
        );
        expect(first).toMatchObject({ code: 'AUTH_STORE_UNAVAILABLE', retryable: true });
        expect(
          Schema.is(Schema.instanceOf(ReadHandlerUnavailable))(yield* Effect.flip(releaseOf(handoff, 'pa-pinned-1'))),
        ).toBe(true);
        // redelivery: the same pinned body lands on the stored decision, which is reported now
        yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf(2)).pipe(Effect.provide(worker));
        expect(communications.bodies).toHaveLength(2);
        expect(communications.bodies[1]).toBe(communications.bodies[0]);
        expect(yield* releaseOf(handoff, 'pa-pinned-1')).toMatchObject({ binding: BINDING, kind: 'RELEASED' });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'the pinned body is byte-identical across redeliveries even when Privacy would answer another revision, and holds no address or value',
    () =>
      Effect.gen(function* identical() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const double = makeCommunicationStoreDouble();
        const { request } = yield* heldAndRelayed(double.service, 'pa-pinned-2');
        const communications = communicationsDouble();
        const privacy = privacyDouble();
        const lines: unknown[] = [];
        const worker = Layer.mergeAll(
          communications.layer,
          privacy.layer,
          communicationDecisionReporterLayer.pipe(
            Layer.provide(communicationStoreLayers(flakyDecisionStore(double.service, 3))),
          ),
          Logger.layer([Logger.make(({ message }) => lines.push(message))]),
        );
        for (const attemptNumber of [1, 2, 3, 4]) {
          yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf(attemptNumber)).pipe(
            Effect.provide(worker),
            Effect.ignore,
          );
        }
        expect(communications.bodies).toHaveLength(4);
        expect(new Set(communications.bodies).size).toBe(1);
        // the revision of the first bind is pinned: a redelivery never asks Privacy again
        expect(communications.bodies[0]).toContain('fictional-r1');
        expect(privacy.binds).toHaveLength(1);
        const pinned = (yield* Ref.get(double.outbox)).get('pa-pinned-2')?.submittedRequest;
        expect(Option.getOrUndefined(pinned ?? Option.none())).toBe(
          JSON.stringify(JSON.parse(communications.bodies[0] ?? 'null')),
        );
        // the pin is the request Auth already sends plus Privacy's two references: no address, value or resolved scope
        for (const text of [Option.getOrElse(pinned ?? Option.none(), () => ''), ...lines.map(String)]) {
          expect(text).not.toContain(ADDRESS);
          expect(text).not.toContain(MARKER_TOKEN);
          expect(text).not.toContain('fictional-controller');
        }
        expect(Option.getOrUndefined(yield* double.service.decisionOf(ref('pa-pinned-2')))).toContain('"DECIDED"');
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    'KNOWN GAP: a request submitted before this release has no pin; its redelivery keeps the earlier behaviour and reports nothing',
    () =>
      Effect.gen(function* legacy() {
        yield* TestClock.setTime(ISSUED_AT.epochMilliseconds);
        const double = makeCommunicationStoreDouble();
        const { handoff, request } = yield* heldAndRelayed(double.service, 'pa-pinned-3');
        // the release before this one submitted a body Auth never pinned (here: with an older Privacy revision)
        const unpinned = JSON.stringify({ ...request, fictionalEarlierBody: true });
        const communications = communicationsDouble([[request.idempotency.key, unpinned]]);
        const privacy = privacyDouble();
        const worker = Layer.mergeAll(
          communications.layer,
          privacy.layer,
          communicationDecisionReporterLayer.pipe(Layer.provide(communicationStoreLayers(double.service))),
        );
        yield* handleSubmitPortalAuthCommunicationRequest({ request }, deliveryOf(1)).pipe(Effect.provide(worker));
        // acknowledged as already submitted (#1752): nothing is reported, the row stays RELAYED until the issuance expires
        expect(Option.getOrUndefined(yield* double.service.decisionOf(ref('pa-pinned-3')))).toBe(
          '{"outcome":"RELAYED"}',
        );
        expect(
          Schema.is(Schema.instanceOf(ReadHandlerUnavailable))(yield* Effect.flip(releaseOf(handoff, 'pa-pinned-3'))),
        ).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
