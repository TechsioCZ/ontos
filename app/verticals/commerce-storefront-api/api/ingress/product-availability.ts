import { CurrentAvailabilityRequestSchema } from '@app/availability-contracts/current-availability';
import { executeCurrentAvailabilityWithAuthorization } from '@app/availability-contracts/current-availability/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Clock, Duration, Effect, Redacted, Schema } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';
import type { ProductAvailabilityQuestion } from './product-projection.ts';

const catalogRef = (resourceType: string, resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

/** Availability's own answer about the exact purchase, as the storefront workload, for the decided Market. */
const askAvailability = Effect.fn('ProductsIngress.availability')(function* askAvailability(
  channel: StorefrontChannelRequestContext,
  marketId: string,
  { productId, quantity, unitId, variantId }: ProductAvailabilityQuestion,
) {
  const { tenantId } = channel;
  const payload = yield* Schema.decodeUnknownEffect(CurrentAvailabilityRequestSchema)({
    // Availability resolves the reference against the trusted scope; it states no context fact of its own.
    contextResolutionRef: marketId,
    quantity: { amount: quantity, unitRef: catalogRef('commerce.catalog.product-unit', unitId, tenantId) },
    representedInBundle: false,
    requestedUse: 'INFORMATIONAL',
    selection: {
      productRef: catalogRef('commerce.catalog.product', productId, tenantId),
      variantRef: catalogRef('commerce.catalog.variant', variantId, tenantId),
    },
  });
  const delegation = yield* channel.delegate('availability');
  return yield* executeCurrentAvailabilityWithAuthorization(
    payload,
    Redacted.value(delegation.authorization),
    channel.correlationId,
    { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
  ).pipe(Effect.provideContext(channelOutboundTransport));
});

/**
 * Availability is optional beside a visible Product: a failure, a refusal or an answer later than `finishBy` leaves
 * no answer, and the Product is still served.
 */
export const readProductAvailability = Effect.fn('ProductsIngress.optionalAvailability')(function* readAvailability(
  channel: StorefrontChannelRequestContext,
  marketId: string,
  question: ProductAvailabilityQuestion,
  finishBy: number,
) {
  const remaining = Math.max(0, finishBy - (yield* Clock.currentTimeMillis));
  return yield* askAvailability(channel, marketId, question).pipe(
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The optional availability was not answered', { failure: _tag })),
    Effect.option,
  );
});
