/**
 * Who may verify issued purchase-purpose terms with Pricing (#898, ADR-0041, AD-1 step 3): the Cart or TAX, acting for
 * the Storefront application's own workload. Shell signs the acting module; the subject is the managed storefront
 * client (an API-key subject in the staff namespace), never a signed-in customer and never a person's session.
 */
import { readVerifiedGatewayActor } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';

export const PURCHASE_PURPOSE_VERIFYING_APPS = ['commerce-cart', 'tax'] as const;

/** The subject of the request is the managed storefront client: an API-key subject of the staff namespace. */
export const isStorefrontClientSubject = (scope: OperationalScope): boolean =>
  scope.authMethod === 'api_key' && scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID;

/**
 * The Commerce Storefront API's own workload reaches Pricing as the first hop (E29 D2): the managed storefront client
 * for a Guest and for a signed-in customer alike, the customer being stated by the purchase-purpose context and never
 * by the Principal of the request.
 */
export const isStorefrontApiActor = (scope: OperationalScope): boolean =>
  readVerifiedGatewayActor(scope)?.appId === 'commerce-storefront-api' && isStorefrontClientSubject(scope);

export const isStorefrontWorkloadVerification = (scope: OperationalScope): boolean => {
  const actor = readVerifiedGatewayActor(scope);
  return (
    actor !== undefined &&
    PURCHASE_PURPOSE_VERIFYING_APPS.some((appId) => appId === actor.appId) &&
    isStorefrontClientSubject(scope)
  );
};
