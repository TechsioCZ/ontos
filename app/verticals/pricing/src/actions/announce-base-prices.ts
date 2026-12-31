import { trustedNow } from '@app/core-runtime';
import type { ActionHandlerContext } from '@app/core-runtime';
import type { PriceIdentityKeySchema } from '@app/pricing-contracts/domain/price-definition';
import { DateTime, Effect, Match } from 'effect';

import {
  OutboxPayloadSchema,
  outboxProducerModuleKey,
  outboxTopic,
} from '../../shared/outbox/commerce-pricing-base-prices-changed-v1.ts';
import type { OutboxPayload } from '../../shared/outbox/commerce-pricing-base-prices-changed-v1.ts';
import type { RevisePricePayload } from '../../shared/actions/revise-price.ts';

/** The events of an Action that changes prices without a Price Group. */
export const basePriceEvents = { [outboxTopic]: OutboxPayloadSchema } as const;

type AnnouncingContext = Pick<
  ActionHandlerContext<typeof basePriceEvents>,
  'addDomainEvent' | 'addOutboxMessage' | 'scope'
>;

/** Tells the other modules, in the transaction that changes the prices: both commit or neither does. */
export const announceBasePrices = Effect.fn('PricingActions.announceBasePrices')(function* announce(
  context: AnnouncingContext,
  payload: OutboxPayload,
) {
  const subject = Match.value(payload).pipe(
    Match.tag('PRODUCT', ({ productRef }) => ({
      subjectResourceId: productRef.resourceId,
      subjectResourceType: 'commerce.pricing.price',
    })),
    Match.tag('EVERY_PRODUCT', ({ tenantId }) => ({
      subjectResourceId: tenantId,
      subjectResourceType: 'commerce.pricing.currency-support',
    })),
    Match.exhaustive,
  );
  const event = yield* context.addDomainEvent({
    ...subject,
    eventType: outboxTopic,
    payloadJson: payload,
    producerModuleKey: outboxProducerModuleKey,
    subjectModuleKey: outboxProducerModuleKey,
  });
  yield* context.addOutboxMessage(event, {
    payloadJson: payload,
    producerModuleKey: outboxProducerModuleKey,
    topic: outboxTopic,
  });
});

/**
 * The instants a changed price is announced for. An import runs as a background workload and records what it made
 * Current itself, so only what its prices change later, with no import running then, is announced.
 */
export const announcedInstants = Effect.fn('PricingActions.announcedInstants')(function* instants(
  context: AnnouncingContext,
  currentAt: readonly OutboxPayload['currentAt'][number][],
) {
  if (context.scope.authMethod !== 'system') {
    return currentAt;
  }
  const now = DateTime.toEpochMillis(yield* trustedNow.pipe(Effect.orDie));
  return currentAt.filter((instant) => DateTime.toEpochMillis(DateTime.makeUnsafe(instant)) > now);
});

/** Announces one changed price, unless it is the price of a Price Group. */
export const announceBasePrice = Effect.fn('PricingActions.announceBasePrice')(function* announceOne(
  context: AnnouncingContext,
  { catalogSelection, commercialScope, priceGroupSelector }: typeof PriceIdentityKeySchema.Type,
  currentAt: OutboxPayload['currentAt'],
) {
  if (priceGroupSelector.kind !== 'NO_GROUP') {
    return;
  }
  const [first, ...others] = yield* announcedInstants(context, currentAt);
  if (first !== undefined) {
    yield* announceBasePrices(context, {
      _tag: 'PRODUCT',
      currentAt: [first, ...others],
      prices: 1,
      productRef: catalogSelection.productRef,
      sellingLegalEntityId: commercialScope.sellingLegalEntityId,
      tenantId: context.scope.tenantId,
    });
  }
});

/** When a revision changes the Current price: a scheduled one at its start and its end, any other one now. */
export const revisionChangesAt = (payload: RevisePricePayload, now: Date): OutboxPayload['currentAt'] => {
  if (payload.intent === 'SCHEDULE_REVISION') {
    const { effectiveFrom, effectiveTo } = payload.effectivePeriod;
    return effectiveTo === null ? [effectiveFrom] : [effectiveFrom, effectiveTo];
  }
  return [payload.intent === 'OPEN_PERIOD' ? payload.effectiveFrom : DateTime.formatIso(DateTime.makeUnsafe(now))];
};
