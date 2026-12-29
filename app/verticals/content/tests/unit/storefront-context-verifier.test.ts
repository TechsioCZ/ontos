import {
  CallForbiddenSchema,
  CallNotFoundSchema,
  CallRejectedSchema,
  CallUnavailableSchema,
  callOkSchema,
} from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import {
  CurrentStorefrontApplicationAuthenticationProblemSchema,
  CurrentStorefrontApplicationForbiddenProblemSchema,
  CurrentStorefrontApplicationResponseSchema,
  CurrentStorefrontApplicationUnavailableProblemSchema,
} from '@app/storefront-registry-contracts/current-storefront-application';
import type {
  CurrentStorefrontApplicationRequest,
  CurrentStorefrontApplicationResponse,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { Context, Effect, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  confirmationOfFailure,
  StorefrontContextVerifier,
  StorefrontContextVerifierLive,
} from '../../src/integrations/storefront-context-verifier.ts';

/*
 * What each answer of Storefront Registry's published Current read means to Content. The answers are stated here, so
 * this proves Content's judgement only; that the two owners work together is proven by the composed acceptance.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const context = { channel: 'B2C', storefrontAppId: 'shop-cz', tenantId } as const;
const at = '2026-12-01T10:00:00.000Z';
const earlier = '2026-11-01T00:00:00.000Z';
const later = '2027-01-01T00:00:00.000Z';
const registered = '55555555-5555-4555-8555-555555555555';

type Stated = Record<string, Schema.Json>;

const identity = ({
  effectiveAt,
  requestedChannel,
  storefrontAppId,
  tenantId: tenant,
}: CurrentStorefrontApplicationRequest) => ({
  effectiveAt,
  requestedChannel,
  storefrontAppId,
  tenantId: tenant,
});

const current = {
  allowedChannels: ['B2C'],
  allowedOrigins: [],
  effectiveInterval: { effectiveFrom: earlier },
  lifecycle: 'ACTIVE',
  observedAt: earlier,
  outcome: 'CURRENT',
  ownerRevision: 'storefront-application:shop-cz:r1:g1',
  storefrontApplicationId: registered,
} satisfies Stated;

const answered = (response: CurrentStorefrontApplicationResponse): CallOutcome<CurrentStorefrontApplicationResponse> =>
  callOkSchema(CurrentStorefrontApplicationResponseSchema).make({ value: response });

/** Confirms the context against what the owner is stated to answer, and keeps what was asked. */
const confirm = (
  answer: (asked: CurrentStorefrontApplicationRequest) => CallOutcome<CurrentStorefrontApplicationResponse>,
) => {
  const asked: CurrentStorefrontApplicationRequest[] = [];
  return Effect.gen(function* confirmContext() {
    const services = yield* Layer.build(StorefrontContextVerifierLive.pipe(Layer.provide(nodeCryptoLayer)));
    yield* TestClock.setTime(Date.parse(at));
    const verifier = Context.get(services, StorefrontContextVerifier);
    const confirmation = yield* verifier.confirm(context, {
      call: (request) =>
        Effect.sync(() => {
          asked.push(request);
          return answer(request);
        }),
    });
    return { asked, confirmation };
  });
};

/** The owner answers about exactly what was asked, with these members. */
const owner = (stated: Stated) => (asked: CurrentStorefrontApplicationRequest) =>
  answered(Schema.decodeUnknownSync(CurrentStorefrontApplicationResponseSchema)({ ...identity(asked), ...stated }));

describe('Content Storefront verification', () => {
  it.effect('asks about exactly the Tenant, Storefront, channel and instant, and pins no application id', () =>
    Effect.gen(function* asks() {
      const { asked } = yield* confirm(owner(current));
      expect(asked).toEqual([{ effectiveAt: at, requestedChannel: 'B2C', storefrontAppId: 'shop-cz', tenantId }]);
    }),
  );

  it.effect('confirms a Current Storefront, with the boundary its owner states and none it does not', () =>
    Effect.gen(function* eligible() {
      expect((yield* confirm(owner(current))).confirmation).toEqual({
        storefrontApplicationId: registered,
        verification: 'ELIGIBLE',
      });
      const bounded = owner({
        ...current,
        effectiveInterval: { effectiveFrom: earlier, effectiveTo: later },
        nextApplicabilityBoundary: later,
      });
      expect((yield* confirm(bounded)).confirmation).toEqual({
        nextApplicabilityBoundary: later,
        storefrontApplicationId: registered,
        verification: 'ELIGIBLE',
      });
    }),
  );

  it.effect('refuses a Storefront its owner does not hold Current for the channel', () =>
    Effect.gen(function* notEligible() {
      const refusals: readonly Stated[] = [
        { outcome: 'NOT_FOUND', reason: 'none' },
        { lifecycle: 'SUSPENDED', outcome: 'NOT_CURRENT', ownerRevision: 'r1', reason: 'suspended' },
        { allowedChannels: ['B2B'], outcome: 'CHANNEL_NOT_ALLOWED', ownerRevision: 'r1', reason: 'channel' },
      ];
      for (const refusal of refusals) {
        expect((yield* confirm(owner(refusal))).confirmation).toEqual({ verification: 'NOT_ELIGIBLE' });
      }
    }),
  );

  it.effect('holds an owner that cannot say, or says something about another question, as unavailable', () =>
    Effect.gen(function* cannotSay() {
      const answers = [
        owner({ outcome: 'UNAVAILABLE', reason: 'down', retryable: true }),
        owner({ outcome: 'UNVERIFIABLE', reason: 'no revision applies' }),
        owner({ observedAt: earlier, outcome: 'STALE', ownerRevision: 'r1', reason: 'stale' }),
        ...[
          { storefrontAppId: 'shop-sk' },
          { tenantId: '22222222-2222-4222-8222-222222222222' },
          { allowedChannels: ['B2B'], requestedChannel: 'B2B' },
          { effectiveAt: later },
        ].map((other) => owner({ ...current, ...other })),
      ];
      for (const answer of answers) {
        expect((yield* confirm(answer)).confirmation).toEqual({ verification: 'OWNER_UNAVAILABLE' });
      }
    }),
  );

  it.effect('keeps a refusal of the requester apart from an owner that gives no answer', () =>
    Effect.gen(function* refused() {
      const forbidden = yield* confirm(() => CallForbiddenSchema.make({ reason: 'denied' }));
      expect(forbidden.confirmation).toEqual({ verification: 'NOT_PERMITTED' });
      for (const outcome of [
        CallNotFoundSchema.make({ reason: 'no route' }),
        CallRejectedSchema.make({ code: 'policy', reason: 'rejected' }),
        CallUnavailableSchema.make({ reason: 'down', retryable: true }),
      ]) {
        expect((yield* confirm(() => outcome)).confirmation).toEqual({ verification: 'OWNER_UNAVAILABLE' });
      }
    }),
  );

  it('says the requester is refused only for the owner refusing it, never for a credential it does not accept', () => {
    const stated = { detail: 'stated', title: 'stated', type: 'about:blank' };
    const refusal = Schema.decodeUnknownSync(CurrentStorefrontApplicationForbiddenProblemSchema);
    const unaccepted = Schema.decodeUnknownSync(CurrentStorefrontApplicationAuthenticationProblemSchema);
    const down = Schema.decodeUnknownSync(CurrentStorefrontApplicationUnavailableProblemSchema);
    expect(
      confirmationOfFailure(refusal({ ...stated, _tag: 'CurrentStorefrontApplicationForbiddenProblem', status: 403 })),
    ).toEqual({ verification: 'NOT_PERMITTED' });
    for (const failure of [
      unaccepted({ ...stated, _tag: 'CurrentStorefrontApplicationAuthenticationProblem', status: 401 }),
      down({ ...stated, _tag: 'CurrentStorefrontApplicationUnavailableProblem', retryable: true, status: 503 }),
    ]) {
      expect(confirmationOfFailure(failure)).toEqual({ verification: 'OWNER_UNAVAILABLE' });
    }
  });
});
