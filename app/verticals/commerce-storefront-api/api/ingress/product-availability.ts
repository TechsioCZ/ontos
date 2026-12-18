import { CurrentAvailabilityRequestSchema } from '@app/availability-contracts/current-availability';
import { executeCurrentAvailabilityWithAuthorization } from '@app/availability-contracts/current-availability/client';
import type { StorefrontPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Clock, Duration, Effect, Option, Redacted, Schema } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';
import type { ProductAvailabilityQuestion } from './product-projection.ts';

const catalogRef = (resourceType: string, resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

/** Availability's own answer about the exact purchase, as the storefront workload, for the issued context. */
const askAvailability = Effect.fn('ProductsIngress.availability')(function* askAvailability(
  channel: StorefrontChannelRequestContext,
  contextResolutionRef: string,
  { packageOption, productId, quantity, unitId, variantId }: ProductAvailabilityQuestion,
) {
  const { tenantId } = channel;
  const loose = {
    productRef: catalogRef('commerce.catalog.product', productId, tenantId),
    variantRef: catalogRef('commerce.catalog.variant', variantId, tenantId),
  };
  // Availability asks the Catalog about a pack by the id the Catalog itself gives that content revision.
  const packOf = ({ packageDefinitionId, revision, revisionId }: NonNullable<typeof packageOption>) => {
    const optionRef = catalogRef('commerce.catalog.package-definition', packageDefinitionId, tenantId);
    return { contentRevision: { resourceRef: optionRef, revision, revisionId }, optionRef };
  };
  const payload = yield* Schema.decodeUnknownEffect(CurrentAvailabilityRequestSchema)({
    // Availability resolves the reference with Customer Context; it states no context fact of its own.
    contextResolutionRef,
    quantity: { amount: quantity, unitRef: catalogRef('commerce.catalog.product-unit', unitId, tenantId) },
    representedInBundle: false,
    requestedUse: 'INFORMATIONAL',
    selection: packageOption === undefined ? loose : { ...loose, packageOption: packOf(packageOption) },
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
 * Availability is optional beside a visible Product: a failure, a refusal, no issued context or an answer later than
 * `finishBy` leaves no answer, and the Product is still served.
 */
export const readProductAvailability = Effect.fn('ProductsIngress.optionalAvailability')(function* readAvailability<
  ContextError extends { readonly _tag: string },
  ContextRequirements,
>(
  channel: StorefrontChannelRequestContext,
  purchasingContext: Effect.Effect<StorefrontPurchasingContextView, ContextError, ContextRequirements>,
  question: ProductAvailabilityQuestion,
  finishBy: number,
) {
  const remaining = Math.max(0, finishBy - (yield* Clock.currentTimeMillis));
  return yield* purchasingContext.pipe(
    Effect.flatMap((view) =>
      view.outcome === 'ISSUED' && view.purchasingContext !== undefined
        ? askAvailability(channel, view.purchasingContext.contextRef, question).pipe(Effect.map(Option.some))
        : Effect.logWarning('No purchasing context was issued for the optional availability', {
            outcome: view.outcome,
          }).pipe(Effect.as(Option.none())),
    ),
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The optional availability was not answered', { failure: _tag })),
    Effect.orElseSucceed(() => Option.none()),
  );
});
