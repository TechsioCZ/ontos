/**
 * What anyone may get of one exact offer on a public B2B Channel now (D27 #1720, #1745; ADR-0038, proposed amendment).
 * Availability answers its publication question, the one a published feed rests on, for the application the Storefront
 * Registry states; no purchasing context, Guest or buyer is made up.
 */
import { PublicationAvailabilityRequestSchema } from '@app/availability-contracts/publication-availability';
import type { PublicationAvailabilityResponse } from '@app/availability-contracts/publication-availability';
import { executePublicationAvailabilityWithAuthorization } from '@app/availability-contracts/publication-availability/client';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  STOREFRONT_OWNER_CAPABILITIES,
  STOREFRONT_PUBLIC_B2B_OWNER_CAPABILITIES,
} from '@app/commerce-storefront-api-contracts/provenance';
import type {
  StorefrontProductAvailability,
  StorefrontPublicB2bAvailabilityResponse,
} from '@app/commerce-storefront-api-contracts/products';
import { DateTime, Duration, Effect, Option, Redacted, Schema } from 'effect';

import { channelOutboundTransport } from './channel-gateway.ts';
import { remainingUntil } from './product-price.ts';
import { ownerOptions } from './product-price-tax.ts';
import type { ProductAvailabilityQuestion } from './product-projection.ts';

const askAvailability = Effect.fnUntraced(function* ask(
  channel: StorefrontChannelRequestContext,
  marketId: string,
  { packageOption, productId, quantity, unitId, variantId }: ProductAvailabilityQuestion,
) {
  const { storefrontApplicationId } = channel;
  if (storefrontApplicationId === undefined) {
    return Option.none<PublicationAvailabilityResponse>();
  }
  const loose = { productId, variantId };
  const request = yield* Schema.decodeUnknownEffect(PublicationAvailabilityRequestSchema)({
    channel: channel.channel,
    marketId,
    quantity: { amount: quantity, unitId },
    // a pack is asked about by the id the Catalog itself gives that content revision
    selection: packageOption === undefined ? loose : { ...loose, packageOptionRevisionId: packageOption.revisionId },
    storefrontAppId: channel.storefrontAppId,
    storefrontApplicationId,
  });
  const delegation = yield* channel.delegate('availability');
  return Option.some(
    yield* executePublicationAvailabilityWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ).pipe(Effect.provideContext(channelOutboundTransport)),
  );
});

/** Availability is optional beside a visible Product: a failure or a late answer leaves no answer. */
export const readPublicB2bAvailability = Effect.fn('ProductsIngress.publicB2bAvailability')(function* read(
  channel: StorefrontChannelRequestContext,
  marketId: string,
  question: ProductAvailabilityQuestion,
  finishBy: number,
) {
  const remaining = yield* remainingUntil(finishBy);
  return yield* askAvailability(channel, marketId, question).pipe(
    Effect.timeout(Duration.millis(remaining)),
    Effect.tapError(({ _tag }) => Effect.logWarning('The public availability was not answered', { failure: _tag })),
    Effect.orElseSucceed(() => Option.none<PublicationAvailabilityResponse>()),
  );
});

const outcomes = {
  AVAILABLE: 'AVAILABLE',
  INDETERMINATE: 'INDETERMINATE',
  // nobody may get it in this context, whatever the stock
  NOT_OFFERED: 'UNAVAILABLE',
  UNAVAILABLE: 'UNAVAILABLE',
} as const;

const availabilityNotices = {
  AVAILABLE: [],
  INDETERMINATE: [storefrontNotice('AVAILABILITY_INDETERMINATE')],
  UNAVAILABLE: [storefrontNotice('PRODUCT_NOT_AVAILABLE')],
} as const;

export const projectPublicB2bAvailability = (
  { packageOption, productId, quantity, unitId, variantId }: ProductAvailabilityQuestion,
  answer: Option.Option<PublicationAvailabilityResponse>,
): StorefrontPublicB2bAvailabilityResponse => {
  const exact = {
    authority: 'INFORMATIONAL_ONLY' as const,
    quantity,
    reservationProof: 'NOT_PROVIDED' as const,
    unitId,
    variantId,
  };
  const asked = packageOption === undefined ? exact : { ...exact, packageOptionId: packageOption.packageDefinitionId };
  const availability: StorefrontProductAvailability = Option.match(answer, {
    onNone: () => ({ ...asked, outcome: 'INDETERMINATE' as const }),
    onSome: ({ observedAt, outcome }) =>
      outcome === 'INDETERMINATE'
        ? { ...asked, outcome }
        : { ...asked, evaluatedAt: DateTime.formatIso(observedAt), outcome: outcomes[outcome] },
  });
  const { visibility } = STOREFRONT_OWNER_CAPABILITIES;
  return {
    availability,
    channel: 'B2B',
    notices: [...availabilityNotices[availability.outcome]],
    productId,
    provenance:
      availability.outcome === 'INDETERMINATE'
        ? { visibility }
        : { availability: STOREFRONT_PUBLIC_B2B_OWNER_CAPABILITIES.availability, visibility },
    visibilityContext: 'PUBLIC',
  };
};
