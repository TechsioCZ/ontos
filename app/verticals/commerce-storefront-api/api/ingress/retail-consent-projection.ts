import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontConsent,
  StorefrontRetailConsentChangeRequest,
  StorefrontRetailConsentChangeResponse,
  StorefrontRetailConsentParams,
} from '@app/commerce-storefront-api-contracts/retail-consents';
import type { OwnConsent, OwnConsentChangeResult } from '@app/privacy-contracts/domain/own-consent';
import type { OwnConsentClientRequest } from '@app/privacy-contracts/own-consent/client';
import { Effect } from 'effect';
import type { Types } from 'effect';

/** Privacy owns the customer's own Consent; it asks Customer Context about the customer's binding itself. */
const OWNER_AUDIENCE = 'privacy';

/** The transport of one Privacy call: a fresh single-use customer credential and Privacy's admitted base URL. */
export const privacyOwnerRequest = Effect.fn('RetailConsents.request')(function* privacyRequest(
  channel: StorefrontCustomerChannelContext,
) {
  const delegation = yield* channel.customer.delegate(OWNER_AUDIENCE);
  return {
    baseUrl: delegation.apiBaseUrl,
    compositionRevision: delegation.compositionRevision,
    credential: delegation.authorization,
    requestCorrelation: channel.correlationId,
  } satisfies OwnConsentClientRequest;
});

/** Only the allowlisted facts of one Consent: never a Privacy Subject, Party, scope reference, dimension or evidence. */
export const projectConsent = (consent: OwnConsent): StorefrontConsent => {
  const projected: Types.Mutable<StorefrontConsent> = {
    consentId: consent.consentId,
    purposeMeaning: consent.purposeMeaning,
    revision: consent.revision,
    state: consent.state,
  };
  if (consent.channel !== undefined) {
    projected.channel = consent.channel;
  }
  if (consent.decisionId !== undefined) {
    projected.decisionId = consent.decisionId;
  }
  if (consent.effectiveAt !== undefined) {
    projected.effectiveAt = consent.effectiveAt;
  }
  if (consent.notice !== undefined) {
    const { language, noticeId, wording } = consent.notice;
    projected.notice = { language, noticeId, wording };
  }
  return projected;
};

/** The decision Privacy recorded, in the customer's terms. */
export const projectConsentChange = (
  consentId: string,
  { decision }: OwnConsentChangeResult,
): StorefrontRetailConsentChangeResponse => ({
  consentId,
  decisionId: decision.decisionId,
  effectiveAt: decision.effectiveAt,
  state: decision.decision === 'GRANTED' ? 'GIVEN' : 'WITHDRAWN',
});

/** What a change states to Privacy: the profile and Consent from the path, the revision from `If-Match`. */
export const consentChangePayload = (
  { consentId, profileId }: StorefrontRetailConsentParams,
  { noticeId, state }: StorefrontRetailConsentChangeRequest,
  expectedRevision: number,
) => {
  const base = {
    consentId,
    decision: state === 'GIVEN' ? ('GRANTED' as const) : ('WITHDRAWN' as const),
    expectedRevision,
    kind: 'OWN_RETAIL_PROFILE' as const,
    retailProfileId: profileId,
  };
  return noticeId === undefined ? base : { ...base, noticeId };
};
