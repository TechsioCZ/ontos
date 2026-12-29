import { PublicationAvailabilityResponseSchema } from '@app/availability-contracts/publication-availability';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { Context, Layer, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { OfferSelectionSchema } from '../../../src/domain/items.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import { availabilityPortWith } from '../../../src/owners/availability/availability.ts';
import type { OwnerCallAcquirer } from '../../../src/owners/clients.ts';
import { AvailabilityPort } from '../../../src/ports/availability.ts';
import { expectTagged } from '../../support/tagged.ts';
import { feedContext, legalEntity } from '../domain/fixtures.ts';

/*
 * What Availability's publication answer means for a feed (#1722, #1731, #1745). Every answer is encoded by the owner's
 * own schema.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const productId = id(2);
const variantId = id(4);
const marketId = id(7);
const at = '2026-12-13T10:00:00.000Z';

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
  const outcome = Layer.build(availabilityPortWith(acquire)).pipe(
    Effect.map(Context.get(AvailabilityPort)),
    Effect.flatMap((port) =>
      port.availability({
        scope: { application: feed.application, channel: feed.channel, commercial: feed.commercial },
        selection,
      }),
    ),
    Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
  return { asked, delegated, outcome };
};

const answered = (outcome: string, reason: string, bound: Readonly<Record<string, string>> = {}) => {
  const answer = { observedAt: at, outcome, reason, ...bound };
  Schema.decodeUnknownSync(PublicationAvailabilityResponseSchema)(answer);
  return answer;
};

describe('Availability of a published offer (#1722, #1731, #1745)', () => {
  it.effect('asks about the publication context of the feed and no subject, under the seller of the feed', () =>
    Effect.gen(function* publicationContext() {
      const world = ask(answered('AVAILABLE', 'STOCK_COVERS_QUANTITY', { validUntil: '2026-12-13T11:00:00.000Z' }));
      const outcome = yield* world.outcome;
      expectTagged(outcome, 'Usable');
      expect(outcome).toMatchObject({ value: { fact: { state: 'AVAILABLE' } } });
      expect(outcome).toMatchObject({
        evidence: { owner: 'AVAILABILITY', validUntil: { epochMilliseconds: Date.parse('2026-12-13T11:00:00Z') } },
      });
      expect(world.asked).toEqual([
        {
          body: {
            channel: 'B2C',
            marketId,
            quantity: { amount: '2', unit: 'ks' },
            selection: { productId, variantId },
            storefrontAppId: feed.application.storefrontAppId,
            storefrontApplicationId: feed.application.storefrontApplicationId,
          },
          path: 'publication-availability',
        },
      ]);
      expect(world.delegated).toMatchObject([
        { audience: 'availability', legalEntityScope: 'subject', subject: { legalEntityId: legalEntity } },
      ]);
    }),
  );

  it.effect('never turns an unknown answer into in or out of stock, and leaves a refused offer out', () =>
    Effect.gen(function* unknownAndRefused() {
      expect(yield* ask(answered('UNAVAILABLE', 'STOCK_INSUFFICIENT')).outcome).toMatchObject({
        value: { fact: { state: 'UNAVAILABLE' } },
      });
      for (const reason of ['OWNER_INDETERMINATE', 'SELECTION_MEANING_NOT_STATED']) {
        expect(yield* ask(answered('INDETERMINATE', reason)).outcome).toMatchObject({
          value: { fact: { state: 'INDETERMINATE' } },
        });
      }
      expectTagged(yield* ask(answered('INDETERMINATE', 'OWNER_UNAVAILABLE')).outcome, 'Unverifiable', {
        reason: 'OWNER_UNAVAILABLE',
      });
      for (const [reason, absence] of [
        ['NOT_FOUND', 'NOT_FOUND'],
        ['NOT_SELLABLE', 'NOT_SELLABLE'],
        ['NOT_ELIGIBLE', 'NOT_PUBLIC'],
        ['NOT_SERVED', 'NOT_PUBLIC'],
      ] as const) {
        expectTagged(yield* ask(answered('NOT_OFFERED', reason)).outcome, 'Absent', { reason: absence });
      }
    }),
  );
});
