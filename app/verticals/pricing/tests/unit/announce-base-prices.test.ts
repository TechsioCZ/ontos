import { PriceIdentityKeySchema } from '@app/pricing-contracts/domain/price-definition';
import { OutboxPayloadSchema } from '@app/pricing-contracts/outbox/commerce-pricing-base-prices-changed-v1';
import { TrustedClock, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { announceBasePrice, announcedInstants, revisionChangesAt } from '../../src/actions/announce-base-prices.ts';
import { RevisePricePayloadSchema } from '../../shared/actions/revise-price.ts';

const tenantId = '22222222-2222-4222-8222-222222222222';
const sellingLegalEntityId = '33333333-3333-4333-8333-333333333333';
const ref = (kind: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${kind}`,
  tenantId,
});
const identityKey = (priceGroupSelector: (typeof PriceIdentityKeySchema.Encoded)['priceGroupSelector']) =>
  Schema.decodeUnknownSync(PriceIdentityKeySchema)({
    catalogSelection: {
      productRef: ref('product', '55555555-5555-4555-8555-555555555555'),
      variantRef: ref('variant', '66666666-6666-4666-8666-666666666666'),
    },
    commercialScope: { channelId: 'B2C', marketId: 'cz', sellingLegalEntityId },
    currencyCode: 'CZK',
    monetaryBoundary: 'PRE_TAX',
    priceGroupSelector,
    unitBasis: { quantity: '1', unitRef: ref('product-unit', '77777777-7777-4777-8777-777777777777') },
  });
const at = '2026-12-31T05:00:00.000Z';

it.effect('announces a changed base price with its product, and never the price of a Price Group', () =>
  Effect.gen(function* announce() {
    const events: object[] = [];
    const messages: { readonly event: object; readonly payload: unknown }[] = [];
    const context: Parameters<typeof announceBasePrice>[0] = {
      addDomainEvent: () =>
        Effect.sync(() => {
          const event = Object.create(null);
          events.push(event);
          return event;
        }),
      addOutboxMessage: (event, message) =>
        Effect.sync(() => {
          messages.push({ event, payload: message.payloadJson });
        }),
      scope: {
        ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          authBindingId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          authContextRef: 'session:announce-base-prices',
          authMethod: 'session',
          legalEntityId: sellingLegalEntityId,
          principalId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          tenantId,
        })),
        correlationId: 'announce-base-prices',
      },
    };
    const group = {
      kind: 'PRICE_GROUP' as const,
      priceGroupRef: {
        moduleId: 'pricing.price-group-catalog' as const,
        resourceId: '88888888-8888-4888-8888-888888888888',
        resourceType: 'pricing.price-group-catalog.price-group' as const,
        tenantId,
      },
    };
    yield* announceBasePrice(context, identityKey(group), [at]);
    expect(messages).toEqual([]);

    const base = identityKey({ kind: 'NO_GROUP' });
    yield* announceBasePrice(context, base, [at]);
    expect(messages).toHaveLength(1);
    // The message belongs to the event of the same transaction.
    expect(messages[0]?.event).toBe(events[0]);
    const announced = yield* Schema.decodeUnknownEffect(OutboxPayloadSchema)(messages[0]?.payload);
    expect(announced).toMatchObject({
      productRef: base.catalogSelection.productRef,
      sellingLegalEntityId,
    });
  }),
);

it.effect(
  'announces only the later instants of a price an import writes: it records what it makes Current itself',
  () =>
    Effect.gen(function* importWrites() {
      const currentAt = [at, '2027-01-10T00:00:00.000Z'];
      const instants = (authMethod: 'session' | 'system') =>
        announcedInstants(
          {
            addDomainEvent: () => Effect.die('unused'),
            addOutboxMessage: () => Effect.die('unused'),
            scope: {
              authContextRef: 'job:announce-base-prices',
              authMethod,
              correlationId: 'announce-base-prices',
              principalId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
              tenantId,
            },
          },
          currentAt,
        ).pipe(Effect.provideService(TrustedClock, Effect.succeed(DateTime.makeUnsafe(at))));
      expect(yield* instants('system')).toEqual(['2027-01-10T00:00:00.000Z']);
      expect(yield* instants('session')).toEqual(currentAt);
    }),
);

it('announces a scheduled price for its start and its end, and a removed one for now', () => {
  const priceRef = {
    moduleId: 'commerce.pricing',
    resourceId: '44444444-4444-4444-8444-444444444444',
    resourceType: 'commerce.pricing.price',
    tenantId,
  };
  const removed = Schema.decodeUnknownSync(RevisePricePayloadSchema)({
    expectedCurrent: {
      effectivePeriod: { effectiveFrom: '2026-09-01T00:00:00.000Z', effectiveTo: null },
      priceRef,
      revision: 1,
      revisionId: '99999999-9999-4999-8999-999999999999',
      scheduleRevision: 1,
    },
    intent: 'RETIRE_CURRENT',
    priceRef,
    reason: 'Removed by staff',
  });
  const now = DateTime.toDateUtc(DateTime.makeUnsafe(at));
  expect(revisionChangesAt(removed, now)).toEqual([at]);
  const effectivePeriod = { effectiveFrom: '2027-01-10T00:00:00.000Z', effectiveTo: '2027-01-20T00:00:00.000Z' };
  const scheduled = Schema.decodeUnknownSync(RevisePricePayloadSchema)({
    effectivePeriod,
    expectedScheduleRevision: 1,
    intent: 'SCHEDULE_REVISION',
    monetaryAmount: { amount: '12.5', currencyCode: 'CZK' },
    priceRef,
    reason: 'Scheduled by staff',
    sourceAssertion: {
      lineage: { kind: 'INITIAL' },
      mapping: { mappingContractRef: 'erp-price-v2', mappingContractVersion: '2' },
      originalAssertion: {
        monetaryAmount: { amount: '12.5', currencyCode: 'CZK' },
        monetaryBoundary: 'PRE_TAX',
        unitBasis: { quantity: '1', unitRef: ref('product-unit', '77777777-7777-4777-8777-777777777777') },
      },
      sourceAssertionId: '11111111-1111-4111-8111-111111111111',
      sourceAuthority: { sourceAuthorityRef: 'pricing-owner', sourceAuthorityVersion: '7' },
      sourceRecord: {
        sourceChangeCorrelation: 'change-1',
        sourceRecordRef: 'price-row-1',
        sourceRecordVersion: '1',
        sourceSystem: { ownerModuleId: 'commerce.pricing', sourceSystemRef: 'erp-eu' },
      },
      timing: {
        importedAt: '2026-12-31T04:00:00.500Z',
        ownerBusinessEffectiveAt: '2026-12-31T04:00:00.000Z',
        sourceEffectiveAt: '2026-12-31T04:00:00.000Z',
      },
    },
  });
  expect(revisionChangesAt(scheduled, now)).toEqual([effectivePeriod.effectiveFrom, effectivePeriod.effectiveTo]);
});
