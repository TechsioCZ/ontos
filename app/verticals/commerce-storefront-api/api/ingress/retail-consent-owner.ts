import type {
  StorefrontChangeChannelContext,
  StorefrontCustomerChannelContext,
} from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontRetailConsentWithdrawRequest,
  StorefrontRetailConsentWithdrawResponse,
} from '@app/commerce-storefront-api-contracts/retail-consent';
import type {
  StorefrontConsent,
  StorefrontDecidedConsent,
} from '@app/commerce-storefront-api-contracts/retail-consent-view';
import type {
  StorefrontRetailConsentsListQuery,
  StorefrontRetailConsentsListResponse,
} from '@app/commerce-storefront-api-contracts/retail-consents';
import { OwnConsentsRequestSchema } from '@app/privacy-contracts/domain/own-consent';
import type { OwnConsent, OwnDecidedConsent } from '@app/privacy-contracts/domain/own-consent';
import { ownConsentWithdrawClient, ownConsentsClient } from '@app/privacy-contracts/own-consent/client';
import { Effect, Schema } from 'effect';

import { callCustomerOwner, forwardCustomerChange } from './channel-gateway.ts';
import { customerOwnerRequest } from './retail-owner.ts';

/*
 * The signed-in Retail customer's own Consent (#332, #1422 RD-06, #1423). Privacy is asked as the proven customer with
 * the token's company and decides everything: the profile, the Consent Permission, which Consent is the customer's and
 * whether one can be withdrawn. The edge keeps no Consent and states no Subject, Party or decision kind.
 */

interface ProfileSelectors {
  readonly profileId: string;
}

/* Every public member is copied by name. */
const projectDecided = ({
  decisionId,
  effectiveAt,
  materialDimensions,
  purposeMeaning,
  scopeRef,
  state,
}: OwnDecidedConsent): StorefrontDecidedConsent => ({
  decisionId,
  effectiveAt,
  materialDimensions: materialDimensions.map(({ kind, value }) => ({ kind, value })),
  purposeMeaning,
  scopeRef,
  state,
});

const projectConsent = (consent: OwnConsent): StorefrontConsent =>
  consent.state === 'UNRESOLVED' ? { scopeRef: consent.scopeRef, state: consent.state } : projectDecided(consent);

export const listRetailConsents = Effect.fn('RetailConsentOwner.list')(function* list(
  { params, query }: { readonly params: ProfileSelectors; readonly query: StorefrontRetailConsentsListQuery },
  channel: StorefrontCustomerChannelContext,
) {
  const payload = yield* Schema.decodeUnknownEffect(OwnConsentsRequestSchema)({
    retailProfileId: params.profileId,
    ...(query.scopeRef !== undefined && { scopeRefs: query.scopeRef }),
  }).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'REQUEST_INVALID' })));
  const owner = yield* customerOwnerRequest(channel, 'privacy');
  const view = yield* callCustomerOwner(
    channel,
    ownConsentsClient(owner).pipe(Effect.flatMap((client) => client.ownConsents.execute({ payload }))),
  );
  return { consents: view.consents.map(projectConsent) } satisfies StorefrontRetailConsentsListResponse;
});

/** The owner payload of a withdrawal: a pure function of the public request. */
export const withdrawalPayload = ({
  params,
  payload,
}: {
  readonly params: ProfileSelectors;
  readonly payload: StorefrontRetailConsentWithdrawRequest;
}) => ({
  expectedDecisionId: payload.expectedDecisionId,
  retailProfileId: params.profileId,
  scopeRef: payload.scopeRef,
});

/**
 * One withdrawal Action, sent once with the storefront's own idempotency key. The owner payload is a pure function of
 * the public request, so a repeated request keeps its owner hash.
 */
export const withdrawRetailConsent = Effect.fn('RetailConsentOwner.withdraw')(function* withdraw(
  change: { readonly params: ProfileSelectors; readonly payload: StorefrontRetailConsentWithdrawRequest },
  channel: StorefrontChangeChannelContext,
) {
  const owner = yield* customerOwnerRequest(channel, 'privacy');
  const answer = yield* forwardCustomerChange(
    channel,
    ownConsentWithdrawClient(owner, channel.change.idempotencyKey).pipe(
      Effect.flatMap((client) => client.ownConsentWithdrawAction.execute({ payload: withdrawalPayload(change) })),
    ),
  );
  if (!('outcome' in answer)) {
    // A proposal waiting for approval changed nothing; a customer's portal role runs the Action and proposes nothing.
    return yield* channel.refuse({ code: 'ACTION_APPROVAL_REQUIRED' });
  }
  return {
    consent: projectDecided(answer.consent),
    outcome: answer.outcome,
  } satisfies StorefrontRetailConsentWithdrawResponse;
});
