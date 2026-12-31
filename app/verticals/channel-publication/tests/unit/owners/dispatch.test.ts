import { StorefrontDispatchTimeResponseSchema } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { Context, Layer, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { OfferSelectionSchema } from '../../../src/domain/items.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import type { OwnerCallAcquirer } from '../../../src/owners/clients.ts';
import { dispatchPortWith } from '../../../src/owners/storefront/dispatch.ts';
import { DispatchPort } from '../../../src/ports/dispatch.ts';
import { expectTagged } from '../../support/tagged.ts';
import { feedContext, legalEntity } from '../domain/fixtures.ts';
import { withStandInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * What the Storefront Registry's dispatch statement means for a feed (#1722, #1731). Every answer is encoded by the
 * owner's own schema.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const productId = id(2);
const variantId = id(4);
const marketId = id(7);

const feed = feedContext({ commercial: { currency: 'CZK', marketId, sellingLegalEntityId: legalEntity } });
const selection = Schema.decodeUnknownSync(OfferSelectionSchema)({
  productId,
  quantity: { amount: '2', unit: 'ks' },
  variantId,
});

const delivery: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: id(1),
  compositionRevision: 'composition',
  deliveryId: id(3),
  domainEventId: id(5),
  messageId: id(4),
  producerModuleKey: 'commerce.channel-publication',
  tenantId: Schema.decodeUnknownSync(PublicationTenantIdSchema)(id(6)),
  tenantSequenceNo: 1n,
  topic: 'commerce.channel-publication.refresh-admitted.v1',
  workerKey: 'commerce.channel-publication.build-revision',
};

const ask = (answer: Schema.Json) => {
  const asked: { readonly body: unknown; readonly path: string }[] = [];
  const delegated: Parameters<OwnerCallAcquirer>[0][] = [];
  const acquire: OwnerCallAcquirer = (request) =>
    Effect.sync(() => {
      delegated.push(request);
      return {
        apiBaseUrl: 'https://owner.test/api',
        authorization: 'Bearer test' as const,
        compositionRevision: 'composition',
        expiresAt: 0,
      };
    });
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    return request.json().then((body) => {
      asked.push({ body, path: new URL(request.url).pathname.split('/').at(-1) ?? '' });
      return Response.json(answer);
    });
  };
  const outcome = Layer.build(dispatchPortWith(acquire)).pipe(
    Effect.map(Context.get(DispatchPort)),
    Effect.flatMap((port) =>
      port.dispatch({
        scope: { application: feed.application, channel: feed.channel, commercial: feed.commercial },
        selection,
      }),
    ),
    Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
  return { asked, delegated, outcome };
};

const answered = (answer: Schema.Json) => {
  Schema.decodeUnknownSync(StorefrontDispatchTimeResponseSchema)(answer);
  return answer;
};

describe('Dispatch time of a published offer (#1722, #1731)', () => {
  it.effect("asks for the application and the offer's Variant, for the Tenant", () =>
    Effect.gen(function* stated() {
      const world = ask(answered({ dispatchDays: 0, outcome: 'STATED', statedFor: 'VARIANT' }));
      const outcome = yield* world.outcome;
      expectTagged(outcome, 'Usable');
      expect(outcome).toMatchObject({ evidence: { owner: 'DISPATCH' }, value: { fact: { dispatchDays: 0 } } });
      expect(world.asked).toEqual([
        {
          body: {
            storefrontAppId: feed.application.storefrontAppId,
            storefrontApplicationId: feed.application.storefrontApplicationId,
            variantId,
          },
          path: 'storefront-dispatch-time',
        },
      ]);
      expect(world.delegated).toMatchObject([{ audience: 'storefront-registry', legalEntityScope: 'tenant' }]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('states no number where the Tenant stated none or the owner cannot say', () =>
    Effect.gen(function* unstated() {
      expectTagged(yield* ask(answered({ outcome: 'NOT_STATED' })).outcome, 'Absent', { reason: 'NOT_FOUND' });
      expectTagged(yield* ask(answered({ outcome: 'UNAVAILABLE', retryable: true })).outcome, 'Unverifiable', {
        reason: 'OWNER_UNAVAILABLE',
      });
      expectTagged(
        yield* ask({ dispatchDays: -1, outcome: 'STATED', statedFor: 'STOREFRONT' }).outcome,
        'Unverifiable',
      );
    }).pipe(withStandInDatabaseClock),
  );
});
