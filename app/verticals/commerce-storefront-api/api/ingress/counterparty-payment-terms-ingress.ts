import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { answerVersionedRead } from './change-semantics.ts';
import { customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { counterpartyRef, purchasingProfileRef } from './counterparty-projection.ts';
import type { CounterpartyProfileSelectors } from './counterparty-projection.ts';
import { readPaymentTerms } from './payment-terms-read.ts';

export const counterpartyPaymentTermsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.counterparty-payment-terms',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/*
 * Customer Context decides the read by the customer's own Counterparty Commerce Access and checks that the profile is the
 * purchasing profile of that Counterparty.
 */
const answerRead = Effect.fn('CounterpartyPaymentTermsIngress.read')(function* readCounterpartyTerms(
  { params }: { readonly params: CounterpartyProfileSelectors },
  channel: StorefrontCustomerChannelContext,
) {
  const terms = yield* readPaymentTerms(channel, (asOf) => ({
    asOf,
    authorizationSubject: { counterpartyRef: counterpartyRef(channel, params.counterpartyId), kind: 'COUNTERPARTY' },
    includeHistorical: false,
    profileRef: purchasingProfileRef(channel, params.profileId),
  }));
  return answerVersionedRead(
    { ...terms, counterpartyId: params.counterpartyId, profileId: params.profileId },
    terms.revision,
  );
});

export const counterpartyPaymentTermsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'counterparty-payment-terms',
  (handlers) =>
    handlers.handle(
      'read',
      customerRead({ channels: ['B2C', 'B2B'], routeKey: 'counterparty-payment-terms.read' }, answerRead),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(counterpartyPaymentTermsChannelEntrypoint)));
