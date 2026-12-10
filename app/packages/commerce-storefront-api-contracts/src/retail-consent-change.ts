/**
 * Giving one offered marketing Consent, or withdrawing any own Consent, of the signed-in Retail customer's own profile
 * (#332, #1412). Privacy owns the change; the list and its projection are in `retail-consents`.
 */
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { composed, retail, retailGates } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontChangedSuccess } from './request-headers.ts';
import {
  CURRENT_APPLICATION,
  StorefrontRetailConsentChangeRequestSchema,
  StorefrontRetailConsentChangeResponseSchema,
  StorefrontRetailConsentParamsSchema,
  ownConsentPermission,
} from './retail-consents.ts';

export const PRIVACY_CONSENT_SELF_SERVICE = 'privacy.core.consent-self-service';

/** A change's refusals, sorted. */
const changeCodes = [
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_AUTHENTICATION_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_REVISION_REQUIRED',
  'ACTION_SERVICE_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'CONSENT_NOTICE_INVALID',
  'CONSENT_NOT_FOUND',
  'CONSENT_UPDATE_REJECTED',
  'CUSTOMER_SESSION_EXPIRED',
  'CUSTOMER_SESSION_INVALID',
  'INTERNAL_ERROR',
  'ORIGIN_NOT_ALLOWED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

const retailConsentChangeEndpoints = [
  HttpApiEndpoint.put('change', '/storefront/v1/retail-profiles/:profileId/consents/:consentId', {
    error: storefrontProblemSchemas,
    params: StorefrontRetailConsentParamsSchema,
    payload: StorefrontRetailConsentChangeRequestSchema,
    success: storefrontChangedSuccess(StorefrontRetailConsentChangeResponseSchema),
  }),
] as const;

export const RetailConsentChangeChannelApi = HttpApi.make('RetailConsentChangeChannelApi').add(
  HttpApiGroup.make('retail-consent-change')
    .add(...retailConsentChangeEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(retailConsentChangeEndpoints, {
        change: {
          acceptance: {
            negative: [composed('refusals', 'ID-03', 'ID-04', 'RD-08')],
            positive: [composed('consent', 'ACT-02')],
          },
          audience: retail,
          errorCodes: changeCodes,
          ownerIssues: retailGates,
          ownerOperations: [CURRENT_APPLICATION, PRIVACY_CONSENT_SELF_SERVICE],
          permission: ownConsentPermission('consent.self-service'),
          purpose:
            'Gives (`GIVEN`, stating the `noticeId` of the Notice the list showed) one offered marketing Consent that is not given, or withdraws (`WITHDRAWN`) any own Consent the list showed as `GIVEN` or `UNRESOLVED`, of the signed-in customer’s own profile, against its revision in `If-Match` (a revision another change replaced answers `412`, also when both changes race). Withdrawing changes no subscription or communication preference. A Consent that is not the customer’s, unknown, already given, or not one they may give answers `404` CONSENT_NOT_FOUND alike.',
          waitingComponents: [],
        },
      }),
    ),
);
