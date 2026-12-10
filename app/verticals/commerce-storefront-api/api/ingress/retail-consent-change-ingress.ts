import type { StorefrontChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontRetailConsentChangeRequest,
  StorefrontRetailConsentParams,
} from '@app/commerce-storefront-api-contracts/retail-consents';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { ownConsentChangeClient } from '@app/privacy-contracts/own-consent/client';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { answerChanged, forwardOwnerIdempotentChange, requireExpectedRevision } from './change-semantics.ts';
import { customerAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { consentChangePayload, privacyOwnerRequest, projectConsentChange } from './retail-consent-projection.ts';

export const retailConsentChangeChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.retail-consent-change',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/*
 * One give or withdrawal, forwarded once with the storefront's key; Privacy's own idempotency answers a repeat. Privacy
 * compares the revision in `If-Match` itself: a revision it no longer holds is `412`, and a Consent the customer may
 * not change that way is one neutral `404`.
 */
const answerChange = Effect.fn('RetailConsentChangeIngress.change')(function* changeConsent(
  {
    params,
    payload,
  }: { readonly params: StorefrontRetailConsentParams; readonly payload: StorefrontRetailConsentChangeRequest },
  channel: StorefrontChangeChannelContext,
) {
  const expectedRevision = yield* requireExpectedRevision(channel);
  const owner = yield* privacyOwnerRequest(channel);
  const answer = yield* forwardOwnerIdempotentChange(
    channel,
    ownConsentChangeClient(owner, channel.change.idempotencyKey).pipe(
      Effect.flatMap((client) =>
        client.consentSelfServiceAction.execute({
          payload: consentChangePayload(params, payload, expectedRevision),
        }),
      ),
    ),
  );
  if (!('decision' in answer)) {
    // Privacy runs the customer's own change at once; a proposal is not an answer the customer can act on.
    return yield* channel.refuse({ code: 'ACTION_COMMIT_UNCONFIRMED' });
  }
  return answerChanged(projectConsentChange(params.consentId, answer), expectedRevision + 1);
});

export const retailConsentChangeChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-consent-change',
  (handlers) =>
    handlers.handle(
      'change',
      customerAction({ channels: ['B2C'], routeKey: 'retail-consent-change.change' }, answerChange),
    ),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailConsentChangeChannelEntrypoint)));
