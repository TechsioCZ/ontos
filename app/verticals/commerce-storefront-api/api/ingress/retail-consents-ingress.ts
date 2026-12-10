import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontRetailConsentsQuery } from '@app/commerce-storefront-api-contracts/retail-consents';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { ownConsentsClient } from '@app/privacy-contracts/own-consent/client';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callCustomerOwner, customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { privacyOwnerRequest, projectConsent } from './retail-consent-projection.ts';

export const retailConsentsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.retail-consents',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/* Privacy decides the list by the customer's own binding to the named Retail profile, as Customer Context states it. */
const answerList = Effect.fn('RetailConsentsIngress.list')(function* listConsents(
  { params, query }: { readonly params: { readonly profileId: string }; readonly query: StorefrontRetailConsentsQuery },
  channel: StorefrontCustomerChannelContext,
) {
  const owner = yield* privacyOwnerRequest(channel);
  const answer = yield* callCustomerOwner(
    channel,
    ownConsentsClient(owner).pipe(
      Effect.flatMap((client) =>
        client.ownConsents.execute({
          payload:
            query.language === undefined
              ? { retailProfileId: params.profileId }
              : { language: query.language, retailProfileId: params.profileId },
        }),
      ),
    ),
  );
  return { consents: answer.consents.map(projectConsent), profileId: params.profileId };
});

export const retailConsentsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-consents',
  (handlers) =>
    handlers.handle('list', customerRead({ channels: ['B2C'], routeKey: 'retail-consents.list' }, answerList)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailConsentsChannelEntrypoint)));
