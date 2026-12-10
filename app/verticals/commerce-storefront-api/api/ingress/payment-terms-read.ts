import type { CustomerPaymentTermsViewRequest } from '@app/commerce-customer-context-contracts/customer-payment-terms';
import { customerPaymentTermsClient } from '@app/commerce-customer-context-contracts/retail-customer/client';
import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { CurrentPaymentTermsRequestSchema } from '@app/payment-term-catalog-contracts/current-payment-terms';
import { executeCurrentPaymentTermsWithAuthorization } from '@app/payment-term-catalog-contracts/current-payment-terms/client';
import { DateTime, Effect, Redacted, Result, Schema } from 'effect';

import { callCustomerOwner, callStorefrontOwner } from './channel-gateway.ts';
import { heldPaymentTerms, paymentTermsUnavailable, projectPaymentTerms } from './payment-terms-projection.ts';
import type { HeldPaymentTerms } from './payment-terms-projection.ts';
import { retailOwnerRequest } from './retail-owner.ts';

/**
 * What the held terms mean, from Payment Term Catalog as the storefront workload: the catalog holds no customer fact
 * and is asked for the granted meaning of each held term alone. Only its answers about those terms are read.
 */
const catalogOutcomes = Effect.fn('PaymentTermsIngress.catalog')(function* readCatalog(
  channel: StorefrontCustomerChannelContext,
  held: HeldPaymentTerms,
  at: string,
) {
  const request = yield* Schema.decodeUnknownEffect(CurrentPaymentTermsRequestSchema)({
    at,
    limit: held.currentEntitlements.length,
    references: held.currentEntitlements.map(({ paymentTermRef, semanticRevisionId }) => ({
      expectedSemanticRevisionId: semanticRevisionId,
      paymentTermRef: {
        moduleId: 'payment.term-catalog',
        resourceId: paymentTermRef.resourceId,
        resourceType: 'payment.term-catalog.payment-term',
        tenantId: channel.tenantId,
      },
    })),
  }).pipe(Effect.catchTag('SchemaError', () => channel.refuse(paymentTermsUnavailable)));
  const delegation = yield* channel.delegate('payment-term-catalog');
  const answer = yield* callStorefrontOwner(
    channel,
    executeCurrentPaymentTermsWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
    ),
    () => paymentTermsUnavailable,
  );
  return answer.referenceOutcomes;
});

/**
 * The current payment terms of one profile. Customer Context is asked as the proven customer and decides whether the
 * customer may read the profile; the catalog is asked only afterwards, and not at all when no term is held.
 */
export const readPaymentTerms = Effect.fn('PaymentTermsIngress.read')(function* read(
  channel: StorefrontCustomerChannelContext,
  profileOf: (asOf: string) => CustomerPaymentTermsViewRequest,
) {
  const asOf = DateTime.formatIso(yield* DateTime.now);
  const owner = yield* retailOwnerRequest(channel);
  const view = yield* callCustomerOwner(
    channel,
    customerPaymentTermsClient(owner).pipe(
      Effect.flatMap((client) => client.customerPaymentTermEntitlementRead.execute({ payload: profileOf(asOf) })),
    ),
  );
  const held = heldPaymentTerms(view);
  if (Result.isFailure(held)) {
    return yield* channel.refuse(held.failure);
  }
  const outcomes =
    held.success.currentEntitlements.length === 0 ? [] : yield* catalogOutcomes(channel, held.success, asOf);
  const answer = projectPaymentTerms(held.success, outcomes);
  return Result.isFailure(answer) ? yield* channel.refuse(answer.failure) : answer.success;
});
