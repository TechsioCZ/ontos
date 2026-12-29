import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { OutboxWorkerDeferred } from '@app/core-runtime/outbox/worker';
import { ConfigProvider, Effect, Layer, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import type { OutboxPayload as ProofDeliveryReference } from '../../shared/outbox/commerce-customer-context-counterparty-invitation-delivery-requested-v1.ts';
import {
  INVITATION_RELAY_CREDENTIALS_VARIABLE,
  InvitationCommunicationRelayLive,
} from '../../src/invitation-communications/relay-transport.ts';
import { handleRequestCounterpartyInvitationCommunication } from '../../src/workers/request-counterparty-invitation-communication.worker.ts';

/**
 * The invitation relay worker over the production relay transport (#1405, T3-31 follow-up): the Shell issuance and the
 * relay Action answer at a fake HTTP peer. A refusal of the relay Action is final and fails the delivery at once; only an
 * outage is waited out while the invitation is valid. Every value is FICTIONAL.
 */

const TENANT = '7e000000-0000-4000-8000-0000000000a1';
const COMPOSITION = 'b'.repeat(64);
const ISSUED_AT = '2026-11-22T10:00:00.000Z';
const ISSUED_MS = Date.parse(ISSUED_AT);

const reference: ProofDeliveryReference = {
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: '7e000000-0000-4000-8000-0000000000a2',
    resourceType: 'party.registry.counterparty',
    tenantId: TENANT,
  },
  expiresAt: '2026-11-29T10:00:00.000Z',
  invitationRef: {
    moduleId: 'commerce.customer-context',
    resourceId: '7e000000-0000-4000-8000-0000000000a3',
    resourceType: 'commerce.customer-context.counterparty-access-invitation',
    tenantId: TENANT,
  },
  issueActionInvocationId: '7e000000-0000-4000-8000-0000000000a4',
  issuedAt: ISSUED_AT,
  legalEntityId: '7e000000-0000-4000-8000-0000000000a5',
  proofReference: '7e000000-0000-4000-8000-0000000000a6',
};

const delivery: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: 'claim:relay',
  compositionRevision: COMPOSITION,
  consumerModuleKey: 'commerce.customer-context',
  deliveryId: 'delivery:relay',
  domainEventId: 'event:relay',
  messageId: 'message:relay',
  producerModuleKey: 'commerce.customer-context',
  tenantId: TENANT,
  tenantSequenceNo: 1n,
  topic: 'commerce.customer-context.counterparty-invitation-delivery-requested.v1',
  workerKey: 'commerce.customer-context.request-counterparty-invitation-communication',
};

const RELAY_PATH = '/commerce-customer-context/actions/relay-counterparty-invitation-communication';
const ISSUE_PATH = '/auth/api-key/gateway-context';

type ProblemFields = Readonly<Record<string, string | boolean>>;
const problem =
  (tag: string, status: number, fields: ProblemFields = {}) =>
  () =>
    Response.json(
      { _tag: tag, detail: 'FICTIONAL relay reply', status, title: 'FICTIONAL', type: 'about:blank', ...fields },
      { headers: { 'content-type': 'application/problem+json' }, status },
    );
const relayProblem = (kind: string, status: number, fields?: ProblemFields) =>
  problem(`RelayCounterpartyInvitationCommunicationAction${kind}Problem`, status, fields);

/** The fake Shell issuer and relay Action: the issuer always issues, the Action answers as scripted. */
const ownKey = { apiKey: 'fictional-relay-key', tenantId: TENANT };
const relayPeer = (answer: () => Response, credentials = [ownKey]) => {
  const issued: string[] = [];
  const relayed: string[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith(ISSUE_PATH)) {
      issued.push(pathname);
      return Promise.resolve(
        Response.json({
          apiBaseUrl: '/commerce-customer-context-api',
          compositionRevision: COMPOSITION,
          expiresAt: 2_000_000_000,
          token: 'fictional-relay-token',
        }),
      );
    }
    if (pathname.endsWith(RELAY_PATH)) {
      relayed.push(pathname);
      return Promise.resolve(answer());
    }
    return Promise.resolve(Response.json({ detail: 'Unknown route' }, { status: 599 }));
  };
  const layer = InvitationCommunicationRelayLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            [INVITATION_RELAY_CREDENTIALS_VARIABLE]: JSON.stringify(credentials),
            ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: 'https://customer.fixture.test',
            ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.fixture.test/shell-super-app-api',
          }),
        ),
        Layer.succeed(FetchHttpClient.Fetch, fetch),
      ),
    ),
  );
  return { issued, layer, relayed };
};

const runOnce = (answer: () => Response) => {
  const peer = relayPeer(answer);
  return handleRequestCounterpartyInvitationCommunication(reference, delivery).pipe(
    Effect.provide(peer.layer),
    Effect.result,
    Effect.map((result) => ({ relayed: peer.relayed, result })),
  );
};

const finalRefusals = [
  ['a 400 invalid reference', relayProblem('Invalid', 400)],
  ['a 401 refused key', relayProblem('Authentication', 401)],
  ['a 403 denied key', relayProblem('Forbidden', 403, { code: 'action_permission_denied' })],
  ['a 404 unknown invocation', relayProblem('NotFound', 404, { code: 'action_invocation_not_found' })],
  ['a 409 conflicting body', relayProblem('Conflict', 409, { code: 'action_request_hash_conflict' })],
  ['a 422 policy denial', relayProblem('Ineligible', 422, { code: 'action_policy_denied' })],
  ['a 428 missing precondition', relayProblem('Precondition', 428)],
] as const;

const outages = [
  [
    'a 503 unavailable Action',
    relayProblem('Unavailable', 503, { code: 'action_transaction_failed', retryable: true }),
  ],
  ['a 500 internal failure', relayProblem('Internal', 500)],
  [
    'a 503 indeterminate commit',
    relayProblem('CommitIndeterminate', 503, {
      invocationId: 'fictional-invocation',
      resolution: 'RESOLVE_COMMIT',
      retryCommand: false,
    }),
  ],
  ['an unreadable answer', () => new Response('not a problem', { status: 502 })],
] as const;

describe('The invitation relay worker over the production relay transport', () => {
  it.effect('never asks the Shell with an unresolved or duplicate key of the Tenant', () =>
    Effect.gen(function* unresolvedKey() {
      yield* TestClock.setTime(ISSUED_MS);
      const unresolved = { apiKey: ['$', '{migrator_RELAY_KEY}'].join(''), tenantId: TENANT };
      for (const credentials of [[unresolved], [ownKey, unresolved], [ownKey, ownKey]]) {
        const peer = relayPeer(relayProblem('Forbidden', 403), credentials);
        const failure = yield* handleRequestCounterpartyInvitationCommunication(reference, delivery).pipe(
          Effect.provide(peer.layer),
          Effect.flip,
        );
        expect(Schema.is(OutboxWorkerDeferred)(failure)).toBe(true);
        expect(peer.issued).toHaveLength(0);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  for (const [name, answer] of finalRefusals) {
    it.effect(`fails at once on ${name} of the relay Action, never waiting for the expiry`, () =>
      Effect.gen(function* failsAtOnce() {
        yield* TestClock.setTime(ISSUED_MS);
        const { relayed, result } = yield* runOnce(answer);
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(Schema.is(OutboxWorkerDeferred)(result.failure)).toBe(false);
          expect(result.failure).toMatchObject({ code: 'INVITATION_RELAY_REFUSED' });
        }
        expect(relayed).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }

  for (const [name, answer] of outages) {
    it.effect(`waits on ${name} while the invitation is valid`, () =>
      Effect.gen(function* waits() {
        yield* TestClock.setTime(ISSUED_MS);
        const { result } = yield* runOnce(answer);
        expect(Result.isFailure(result) && Schema.is(OutboxWorkerDeferred)(result.failure)).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }

  it.effect('ends the delivery as relayed when the Action already committed this relay', () =>
    Effect.gen(function* alreadyCommitted() {
      yield* TestClock.setTime(ISSUED_MS);
      const { result } = yield* runOnce(
        relayProblem('AlreadyCommitted', 409, {
          code: 'action_already_committed',
          invocationId: 'fictional-invocation',
          resolution: 'REFRESH_GOVERNED_READS',
          retryCommand: false,
        }),
      );
      expect(Result.isSuccess(result)).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
