import { RequestContextSchema } from '@app/content-contracts/scope';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { CallForbiddenSchema, CallUnavailableSchema, callOkSchema } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type {
  CurrentStorefrontApplicationRequest,
  CurrentStorefrontApplicationResponse,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { DateTime, Effect, Layer, Predicate, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { admittedCollectionContext, admittedContext } from '../../src/api/public-read.ts';
import { publishedContentCalls } from '../../src/api/published-content.read.ts';
import { StorefrontContextVerifierLive } from '../../src/integrations/storefront-context-verifier.ts';

/*
 * Who is asked, and when, before a published read looks anything up. Core's stand-ins die on a call while a
 * transaction is open. The owner's answers are stated here; what Storefront Registry answers is proven composed.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const at = '2026-12-01T10:00:00.000Z';
const earlier = '2026-11-01T00:00:00.000Z';
const later = '2027-01-01T00:00:00.000Z';

const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '99999999-9999-4999-8999-999999999999',
  authContextRef: 'session:content-admission',
  authMethod: 'session',
  principalId: '88888888-8888-4888-8888-888888888888',
  tenantId,
});
const scope: OperationalScope = { ...principal, correlationId: 'content-admission' };

type Answer = (asked: CurrentStorefrontApplicationRequest) => CallOutcome<CurrentStorefrontApplicationResponse>;

const answering =
  (stated: Record<string, Schema.Json>): Answer =>
  (asked) =>
    callOkSchema(CurrentStorefrontApplicationResponseSchema).make({
      value: Schema.decodeUnknownSync(CurrentStorefrontApplicationResponseSchema)({ ...asked, ...stated }),
    });

const current = answering({
  allowedChannels: ['B2C'],
  allowedOrigins: [],
  effectiveInterval: { effectiveFrom: earlier, effectiveTo: later },
  lifecycle: 'ACTIVE',
  nextApplicabilityBoundary: later,
  observedAt: earlier,
  outcome: 'CURRENT',
  ownerRevision: 'r1',
});
const channelNotAllowed = answering({
  allowedChannels: ['B2C'],
  outcome: 'CHANNEL_NOT_ALLOWED',
  ownerRevision: 'r1',
  reason: 'not registered for the channel',
});

interface Asking {
  readonly answer?: Answer;
  readonly collection?: boolean;
  readonly machine?: boolean;
}

/** One admission. Without an `answer`, asking the owner at all dies. */
const admission = (context: Record<string, string>, { answer, collection = false, machine = false }: Asking = {}) => {
  const standIn = makeExecutionStandIn(publishedContentCalls, {
    answers: answer === undefined ? {} : { storefrontCurrent: (asked) => Effect.sync(() => answer(asked)) },
    operationAt: DateTime.makeUnsafe(at),
    services: () => ({ storefrontClient: Effect.succeed(machine) }),
  });
  const run = Effect.gen(function* admitContext() {
    yield* TestClock.setTime(Date.parse(at));
    const asked = yield* Schema.decodeUnknownEffect(RequestContextSchema)(context).pipe(Effect.orDie);
    const admit = collection ? admittedCollectionContext : admittedContext;
    return yield* admit(asked, { scope, transaction: standIn.transaction }, (request) =>
      standIn.call('storefrontCurrent', request),
    );
  }).pipe(Effect.provide(StorefrontContextVerifierLive.pipe(Layer.provide(nodeCryptoLayer))));
  return { run, steps: () => standIn.steps.map((step) => (step.kind === 'call' ? { input: step.input } : step.kind)) };
};

const shop = { channel: 'B2C', storefrontAppId: 'shop-cz' };

const refusedAs = <Success, Failure, Services>(read: Effect.Effect<Success, Failure, Services>, tag: string) =>
  Effect.map(Effect.flip(read), (failure) => expect(Predicate.isTagged(failure, tag)).toBe(true));

const forbidden: Answer = () => CallForbiddenSchema.make({ reason: 'denied' });
const down: Answer = () => CallUnavailableSchema.make({ reason: 'down', retryable: true });

describe('Content published read admission', () => {
  it.effect('asks no owner for the Tenant or a channel context', () =>
    Effect.gen(function* broader() {
      const tenant = admission({}, { machine: true });
      expect(yield* tenant.run).toEqual({ target: { kind: 'TENANT' } });
      expect(tenant.steps()).toEqual([]);
      const channel = admission({ channel: 'B2B' });
      expect(yield* channel.run).toEqual({ target: { channel: 'B2B', kind: 'CHANNEL' } });
      expect(channel.steps()).toEqual(['begin', 'end']);
    }),
  );

  it.effect('refuses the storefront client a channel or Storefront context before anyone is asked', () =>
    Effect.gen(function* machine() {
      for (const context of [{ channel: 'B2C' }, shop]) {
        const asked = admission(context, { machine: true });
        yield* refusedAs(asked.run, 'ReadPermissionDenied');
        expect(asked.steps()).toEqual(['begin', 'end']);
      }
    }),
  );

  it.effect('asks the owner about the trusted Tenant with no transaction open and keeps its boundary', () =>
    Effect.gen(function* eligible() {
      const asked = admission(shop, { answer: current });
      expect(yield* asked.run).toEqual({
        nextApplicabilityBoundary: later,
        storefront: 'ELIGIBLE',
        target: { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' },
      });
      expect(asked.steps()).toEqual([
        'begin',
        'end',
        { input: { effectiveAt: at, requestedChannel: 'B2C', storefrontAppId: 'shop-cz', tenantId } },
      ]);
    }),
  );

  it.effect('holds a channel the Storefront does not allow as not eligible, never as the channel context', () =>
    Effect.gen(function* wrongChannel() {
      const asked = { ...shop, channel: 'B2B' };
      expect(yield* admission(asked, { answer: channelNotAllowed }).run).toEqual({
        storefront: 'NOT_ELIGIBLE',
        target: { channel: 'B2B', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' },
      });
      yield* refusedAs(admission(asked, { answer: channelNotAllowed, collection: true }).run, 'ReadHandlerNotFound');
    }),
  );

  it.effect('tells a refusal of the requester apart from an owner that cannot answer', () =>
    Effect.gen(function* failures() {
      for (const collection of [false, true]) {
        yield* refusedAs(admission(shop, { answer: forbidden, collection }).run, 'ReadPermissionDenied');
        yield* refusedAs(admission(shop, { answer: down, collection }).run, 'ReadHandlerUnavailable');
      }
    }),
  );
});
