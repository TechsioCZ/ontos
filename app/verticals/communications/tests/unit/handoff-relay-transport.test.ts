import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { ConfigProvider, Effect, Layer, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { RelayMessageHandoffPayloadSchema } from '../../shared/message-handoff-relay.ts';
import { messageHandoffRequesterLive, MessageHandoffRequester } from '../../src/integrations/handoff-relay.ts';

/**
 * [#1618] The relay worker's transport: which credential it presents, where it calls and what it makes of each answer.
 * The Shell gateway and the relay Action are LABELLED DOUBLES on the wire; every key and address is FICTIONAL.
 */
const TENANT = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a01';
const OTHER_TENANT = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a02';
const payload = Schema.decodeUnknownSync(RelayMessageHandoffPayloadSchema)({
  intentId: '1c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a11',
  requestId: '4c1f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a14',
});
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const context: OutboxWorkerHandlerContext = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: 'claim-1',
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: 'communications.core',
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  legalEntityScope: 'forbidden',
  messageId: 'message-1',
  producerModuleKey: 'communications.core',
  tenantId: TENANT,
  tenantSequenceNo: 1n,
  topic: 'communications.core.message-intent-prepared.v1',
  workerKey: 'communications.core.request-message-handoff',
});

const configured = (credentials: readonly Readonly<Record<string, string>>[]) => ({
  ONTOS_COMMUNICATIONS_API_BASE_URL: 'https://communications.example.test/communications-api',
  ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS: json(credentials),
  ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test',
});

interface Sent {
  readonly apiKey: string | null;
  readonly authorization: string | null;
  readonly idempotencyKey: string | null;
  readonly path: string;
}

const problem = (tag: string, status: number, code: string) =>
  Response.json(
    { _tag: tag, code, detail: 'fictional', status, title: 'fictional', type: 'https://ontos.dev/problems/fictional' },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );

/** One delivery of the relay over a Shell double and an Action double answering `action`. */
const relay = (environment: Readonly<Record<string, string>>, action: () => Response) => {
  const sent: Sent[] = [];
  const wire = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    sent.push({
      apiKey: request.headers.get('x-api-key'),
      authorization: request.headers.get('authorization'),
      idempotencyKey: request.headers.get('idempotency-key'),
      path: pathname,
    });
    return pathname.endsWith('/auth/api-key/gateway-context')
      ? Response.json({
          apiBaseUrl: '/communications-api',
          compositionRevision: context.compositionRevision,
          expiresAt: 4_070_908_800,
          token: 'fictional-relay-assertion',
        })
      : action();
  };
  const run = Effect.gen(function* deliver() {
    const requester = yield* MessageHandoffRequester;
    return yield* requester.request(payload, context).pipe(
      Effect.match({
        onFailure: ({ code }) => code,
        onSuccess: (outcome) => outcome,
      }),
    );
  }).pipe(
    Effect.provide(
      messageHandoffRequesterLive.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, wire)),
      ),
    ),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
  );
  return { run, sent };
};

const requested = () => Response.json({ outcome: 'REQUESTED' });
const unresolved = { apiKey: ['$', '{migrator_RELAY_KEY}'].join(''), tenantId: TENANT };
const ownKey = [{ apiKey: 'fictional-relay-key', tenantId: TENANT }];

describe('the handoff relay transport (#1618)', () => {
  it.effect("asks under the Tenant's own key, with an idempotency key of this claim", () =>
    Effect.gen(function* ask() {
      const { run, sent } = relay(
        configured([
          ...ownKey,
          { apiKey: 'fictional-other-key', tenantId: OTHER_TENANT },
          { ...unresolved, tenantId: OTHER_TENANT },
        ]),
        requested,
      );
      expect(yield* run).toBe('REQUESTED');
      expect(sent).toEqual([
        {
          apiKey: 'fictional-relay-key',
          authorization: null,
          idempotencyKey: null,
          path: expect.stringContaining('/auth/api-key/gateway-context'),
        },
        {
          apiKey: null,
          authorization: 'Bearer fictional-relay-assertion',
          // a recorded denial is replayed for its key, so a redriven delivery (another claim) never reuses it
          idempotencyKey: `handoff-request:${payload.intentId}:${computeCanonicalValueHash(context.claimId)}`,
          path: expect.stringContaining('/relay-message-handoff'),
        },
      ]);
    }),
  );

  it.effect.each([
    ['no credential variable', { ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test' }],
    ['an unreadable list', { ...configured([]), ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS: 'not json' }],
    ['no key of the Tenant', configured([{ apiKey: 'fictional-other-key', tenantId: OTHER_TENANT }])],
    ['an unresolved key', configured([unresolved])],
    ['two keys including an unresolved one', configured([...ownKey, unresolved])],
    ['two keys of the Tenant', configured([...ownKey, ...ownKey])],
    ['no Shell address', { ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS: json(ownKey) }],
  ] as const)('presents no key and asks nobody with %s', ([, environment]) =>
    Effect.gen(function* unconfigured() {
      const { run, sent } = relay(environment, requested);
      expect(yield* run).toBe('HANDOFF_RELAY_NOT_CONFIGURED');
      expect(sent).toEqual([]);
    }),
  );

  it.effect.each([
    [
      'the intent was already evaluated',
      () => problem('RelayMessageHandoffActionIneligibleProblem', 422, 'handoff_not_first'),
      'NOT_FIRST',
    ],
    [
      'this Tenant has no such intent',
      () => problem('RelayMessageHandoffActionIneligibleProblem', 422, 'handoff_intent_unknown'),
      'HANDOFF_RELAY_UNAVAILABLE',
    ],
    [
      'the key may not run the Action',
      () => problem('RelayMessageHandoffActionForbiddenProblem', 403, 'action_permission_denied'),
      'HANDOFF_RELAY_UNAVAILABLE',
    ],
    ['an unreadable answer', () => new Response('<html>', { status: 502 }), 'HANDOFF_RELAY_UNAVAILABLE'],
  ] as const)('answers when %s', ([, action, expected]) =>
    Effect.gen(function* answered() {
      expect(yield* relay(configured(ownKey), action).run).toBe(expected);
    }),
  );
});
