import { Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { EffectivePeriodSchema, InitialMarketLifecycleSchema } from '../../src/market-resolution.ts';
import {
  outboxProducerModuleKey as marketActivatedProducer,
  outboxTopic as marketActivatedTopic,
} from '../../src/outbox/commerce-market-catalog-market-activated-v1.ts';
import {
  outboxProducerModuleKey as marketCreatedProducer,
  outboxTopic as marketCreatedTopic,
} from '../../src/outbox/commerce-market-catalog-market-created-v1.ts';
import {
  outboxProducerModuleKey as marketDefinitionRevisedProducer,
  outboxTopic as marketDefinitionRevisedTopic,
} from '../../src/outbox/commerce-market-catalog-market-definition-revised-v1.ts';
import {
  outboxProducerModuleKey as marketRetiredProducer,
  outboxTopic as marketRetiredTopic,
} from '../../src/outbox/commerce-market-catalog-market-retired-v1.ts';
import {
  outboxProducerModuleKey as marketSuspendedProducer,
  outboxTopic as marketSuspendedTopic,
} from '../../src/outbox/commerce-market-catalog-market-suspended-v1.ts';
import {
  OutboxPayloadSchema,
  outboxProducerModuleKey as storefrontAssociatedProducer,
  outboxTopic as storefrontAssociatedTopic,
} from '../../src/outbox/commerce-market-catalog-storefront-associated-v1.ts';
import {
  outboxProducerModuleKey as storefrontAssociationRemovedProducer,
  outboxTopic as storefrontAssociationRemovedTopic,
} from '../../src/outbox/commerce-market-catalog-storefront-association-removed-v1.ts';
import {
  outboxProducerModuleKey as storefrontAssociationRevisedProducer,
  outboxTopic as storefrontAssociationRevisedTopic,
} from '../../src/outbox/commerce-market-catalog-storefront-association-revised-v1.ts';

const startsAt = '2026-12-01T00:00:00.000Z';

it('accepts an open-ended period', () => {
  expect(Schema.decodeUnknownSync(EffectivePeriodSchema)({ startsAt }).endsAt).toBeUndefined();
});

it('rejects a period ending at its start', () => {
  expect(Exit.isFailure(Schema.decodeUnknownExit(EffectivePeriodSchema)({ endsAt: startsAt, startsAt }))).toBe(true);
});

it('allows suspended but not retired markets at creation', () => {
  expect(Exit.isFailure(Schema.decodeUnknownExit(InitialMarketLifecycleSchema)('RETIRED'))).toBe(true);
  expect(Schema.decodeUnknownSync(InitialMarketLifecycleSchema)('SUSPENDED')).toBe('SUSPENDED');
});

for (const [name, topic, producer] of [
  ['market-activated', marketActivatedTopic, marketActivatedProducer],
  ['market-created', marketCreatedTopic, marketCreatedProducer],
  ['market-definition-revised', marketDefinitionRevisedTopic, marketDefinitionRevisedProducer],
  ['market-retired', marketRetiredTopic, marketRetiredProducer],
  ['market-suspended', marketSuspendedTopic, marketSuspendedProducer],
  ['storefront-associated', storefrontAssociatedTopic, storefrontAssociatedProducer],
  ['storefront-association-removed', storefrontAssociationRemovedTopic, storefrontAssociationRemovedProducer],
  ['storefront-association-revised', storefrontAssociationRevisedTopic, storefrontAssociationRevisedProducer],
] as const) {
  it(`publishes the ${name} topic and producer`, () => {
    expect(topic).toBe(`commerce.market-catalog.${name}.v1`);
    expect(producer).toBe('commerce.market-catalog');
  });
}

const tenantId = '11111111-1111-4111-8111-111111111111';
const payload = {
  associationRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: '33333333-3333-4333-8333-333333333333',
    resourceType: 'commerce.market-catalog.storefront-association',
    tenantId,
  },
  channel: 'B2C',
  effectivePeriod: { startsAt },
  marketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: '22222222-2222-4222-8222-222222222222',
    resourceType: 'commerce.market-catalog.market',
    tenantId,
  },
  revision: 1,
  storefrontRef: { appId: 'storefront', tenantId },
};

it('accepts a storefront association within one tenant', () => {
  expect(Schema.decodeUnknownSync(OutboxPayloadSchema)(payload)).toEqual(payload);
});

it('rejects a storefront from another tenant', () => {
  const decode = Schema.decodeUnknownExit(OutboxPayloadSchema);
  expect(
    Exit.isFailure(
      decode({
        ...payload,
        storefrontRef: { ...payload.storefrontRef, tenantId: '44444444-4444-4444-8444-444444444444' },
      }),
    ),
  ).toBe(true);
});

it('rejects excess association fields in strict mode', () => {
  const decode = Schema.decodeUnknownExit(OutboxPayloadSchema, { onExcessProperty: 'error' });
  expect(Exit.isFailure(decode({ ...payload, extra: true }))).toBe(true);
});
