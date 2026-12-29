import { executeCustomerPriceGroupResolutionWithAuthorization } from '@app/commerce-customer-context/api/customer-price-group-resolution/client';
import type { CustomerPriceGroupResolutionRequest } from '@app/commerce-customer-context/api/customer-price-group-resolution';
import { executePurchasePriceGroupResolutionWithAuthorization } from '@app/commerce-customer-context/api/purchase-price-group-resolution/client';
import { Effect, Option, Redacted } from 'effect';

import { PurchasePurposeContextClaim } from '../services/purchase-purpose-context-claim.service.ts';

/** What either Price Group Read of Customer Context fails with. */
export type PriceGroupClientFailure =
  | Effect.Error<ReturnType<typeof executeCustomerPriceGroupResolutionWithAuthorization>>
  | Effect.Error<ReturnType<typeof executePurchasePriceGroupResolutionWithAuthorization>>;

/**
 * The one way Pricing asks Customer Context for a Price Group: the purchase-purpose Read when the evaluation prices a
 * verified purchase-purpose context, the staff resolution otherwise.
 */
export const executePriceGroupResolution = Effect.fn('PricingPriceGroupResolution.execute')(
  function* executePriceGroupResolutionEffect(
    payload: CustomerPriceGroupResolutionRequest,
    credential: Redacted.Redacted,
    correlation: string,
    options: { readonly baseUrl: URL; readonly compositionRevision: string },
  ): Effect.fn.Return<unknown, PriceGroupClientFailure> {
    const held = yield* Effect.serviceOption(PurchasePurposeContextClaim);
    if (Option.isNone(held)) {
      return yield* executeCustomerPriceGroupResolutionWithAuthorization(
        payload,
        Redacted.value(credential),
        correlation,
        options,
      );
    }
    return yield* executePurchasePriceGroupResolutionWithAuthorization(
      { ...payload, claim: held.value.request, contextRef: held.value.contextRef },
      Redacted.value(credential),
      correlation,
      options,
    );
  },
);
