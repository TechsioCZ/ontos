import { makeStorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { channelOutboundTransport } from '../../api/ingress/channel-gateway.ts';
import { answerAccess, answerProfile } from '../../api/ingress/counterparty-change-resolution-ingress.ts';
import { answerResolve } from '../../api/ingress/retail-change-resolution-ingress.ts';

/*
 * What happened to a change the storefront sent and got no answer for (#1423): the edge states the change again to its
 * owner as the customer, with the Idempotency-Key it was sent under, and only an open change may be sent again.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const company = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const counterpartyId = '44444444-4444-4444-8444-444444444444';
const grantId = '55555555-5555-4555-8555-555555555555';
const invocationId = '66666666-6666-4666-8666-666666666666';
const principalId = '77777777-7777-4777-8777-777777777777';
const idempotencyKey = 'storefront intent #1';

interface OwnerCall {
  readonly authorization: string | null;
  readonly body: unknown;
  readonly url: string;
}

const channelOf = (audiences: string[]): StorefrontCustomerChannelContext => ({
  channel: 'B2C',
  correlationId: 'support-42',
  customer: {
    delegate: (audience: string) =>
      Effect.sync(() => {
        audiences.push(audience);
        return {
          apiBaseUrl: new URL(`https://owner.example.test/${audience}-api`),
          authorization: Redacted.make('Bearer customer-assertion'),
          compositionRevision: 'revision-1',
        };
      }),
  },
  delegate: () => Effect.die('A change is asked about as the customer, never as the storefront workload'),
  refuse: (cause) => makeStorefrontProblem(cause, 'support-42').pipe(Effect.flatMap((problem) => Effect.fail(problem))),
  sellingLegalEntityId: company,
  startedAtMillis: 0,
  storefrontAppId: 'shop-cz',
  tenantId,
});

const decodeSentBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** Runs one question against a scripted owner and records everything that reached it. */
const run = <Answer, Failure, Requirements>(
  question: (channel: StorefrontCustomerChannelContext) => Effect.Effect<Answer, Failure, Requirements>,
  owner: () => Response,
) =>
  Effect.gen(function* runQuestion() {
    const calls: OwnerCall[] = [];
    const audiences: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const outbound = new Request(input, init);
      calls.push({
        authorization: outbound.headers.get('authorization'),
        body: decodeSentBody(await outbound.text()),
        url: outbound.url,
      });
      return owner();
    };
    const result = yield* question(channelOf(audiences)).pipe(
      Effect.match({ onFailure: (problem) => ({ problem }), onSuccess: (answer) => ({ answer }) }),
      Effect.provideContext(channelOutboundTransport),
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
    return { audiences, calls, result };
  });

const stated = (state: 'COMMITTED' | 'OPEN' | 'REJECTED') => () =>
  Response.json(state === 'REJECTED' ? { state } : { invocationId, state });

const ownerProblem = (tag: string, status: number) => () =>
  Response.json(
    { _tag: tag, detail: 'refused', status, title: 'refused', type: 'https://ontos.dev/problems/owner' },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );

const customerContextRead = 'https://owner.example.test/commerce-customer-context-api/reads/customer-change-commit';
const privacyRead = 'https://owner.example.test/privacy-api/reads/own-change-commit';

const clearDefault = { operation: 'clear-default-billing', request: { expectedDefaultsRevision: 1 } } as const;

const retailAddress = (channel: StorefrontCustomerChannelContext) =>
  answerResolve({ params: { profileId }, payload: { change: clearDefault, idempotencyKey } }, channel);
const retailConsent = (channel: StorefrontCustomerChannelContext) =>
  answerResolve(
    {
      params: { profileId },
      payload: {
        change: {
          operation: 'withdraw-consent',
          request: { expectedDecisionId: 'decision:1', scopeRef: 'scope:newsletter' },
        },
        idempotencyKey,
      },
    },
    channel,
  );
const counterpartyAddress = (channel: StorefrontCustomerChannelContext) =>
  answerProfile({ params: { counterpartyId, profileId }, payload: { change: clearDefault, idempotencyKey } }, channel);
const counterpartyRevoke = (channel: StorefrontCustomerChannelContext) =>
  answerAccess(
    {
      params: { counterpartyId },
      payload: {
        change: {
          grantId,
          operation: 'revoke',
          request: { permission: 'counterparty.profile.read', principalId, scope: 'COUNTERPARTY' },
        },
        idempotencyKey,
      },
    },
    channel,
  );

/** The one question the owner was asked, with the content it computes the recorded request hash from. */
const sentTo = (url: string, action: string) => [
  expect.objectContaining({
    authorization: 'Bearer customer-assertion',
    body: { change: expect.objectContaining({ action }), idempotencyKey },
    url,
  }),
];

describe('uncertain change resolution', () => {
  for (const { action, audience, name, problemPrefix, question, url } of [
    {
      action: 'clear-default-billing-address',
      audience: 'commerce-customer-context',
      name: 'a Retail address change',
      problemPrefix: 'CustomerChangeCommit',
      question: retailAddress,
      url: customerContextRead,
    },
    {
      action: 'own-consent-withdraw',
      audience: 'privacy',
      name: 'a Consent withdrawal',
      problemPrefix: 'OwnChangeCommit',
      question: retailConsent,
      url: privacyRead,
    },
    {
      action: 'clear-default-billing-address',
      audience: 'commerce-customer-context',
      name: 'a Counterparty address change',
      problemPrefix: 'CustomerChangeCommit',
      question: counterpartyAddress,
      url: customerContextRead,
    },
    {
      action: 'revoke-counterparty-commerce-access',
      audience: 'commerce-customer-context',
      name: 'a Counterparty access change',
      problemPrefix: 'CustomerChangeCommit',
      question: counterpartyRevoke,
      url: customerContextRead,
    },
  ]) {
    it.effect(`asks the owner of ${name} once, as the customer, and allows a repeat only while open`, () =>
      Effect.gen(function* asksTheOwner() {
        for (const state of ['COMMITTED', 'OPEN', 'REJECTED'] as const) {
          const { audiences, calls, result } = yield* run(question, stated(state));

          expect(audiences).toStrictEqual([audience]);
          expect(calls).toStrictEqual(sentTo(url, action));
          expect(result).toStrictEqual({
            answer: {
              ...(state !== 'REJECTED' && { invocationId }),
              retryCommand: state === 'OPEN',
              state,
            },
          });
        }
      }),
    );

    it.effect(`never states ${name} the owner could not answer as open`, () =>
      Effect.gen(function* ownerRefuses() {
        for (const [owner, code] of [
          [ownerProblem(`${problemPrefix}NotFoundProblem`, 404), 'CUSTOMER_DATA_NOT_FOUND'],
          [ownerProblem(`${problemPrefix}ForbiddenProblem`, 403), 'PROFILE_ACCESS_DENIED'],
          [ownerProblem(`${problemPrefix}UnavailableProblem`, 503), 'CUSTOMER_DATA_UNAVAILABLE'],
          [() => new Response('gateway', { status: 502 }), 'CUSTOMER_DATA_UNAVAILABLE'],
        ] as const) {
          const { result } = yield* run(question, owner);

          expect(result).toStrictEqual({ problem: expect.objectContaining({ code }) });
        }
      }),
    );
  }

  it.effect('states a Counterparty access change with the exact Counterparty, recipient and grant', () =>
    Effect.gen(function* statesTheGrant() {
      const { calls } = yield* run(counterpartyRevoke, stated('OPEN'));

      expect(calls[0]?.body).toStrictEqual({
        change: {
          action: 'revoke-counterparty-commerce-access',
          payload: expect.objectContaining({
            counterpartyRef: expect.objectContaining({ resourceId: counterpartyId, tenantId }),
            grantRef: expect.objectContaining({ resourceId: grantId, tenantId }),
            permission: 'counterparty.profile.read',
            recipient: { principalId, tenantId },
          }),
        },
        idempotencyKey,
      });
    }),
  );
});
