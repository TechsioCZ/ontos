/**
 * Who may verify issued merchandise Tax with TAX (#892, ADR-0041, AD-1 step 3): the Cart, acting for the Storefront
 * application's own workload. Shell signs the acting module; the subject is the managed storefront client (an API-key
 * subject in the staff namespace), never a signed-in customer and never a person's session.
 */
import { readVerifiedGatewayActor } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';

const CART_APP_ID = 'commerce-cart';

export const isCartStorefrontWorkloadVerification = (scope: OperationalScope): boolean =>
  readVerifiedGatewayActor(scope)?.appId === CART_APP_ID &&
  scope.authMethod === 'api_key' &&
  scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID;

const PROMOTION_APP_ID = 'promotion';

/**
 * Who may verify a GROSS basis TAX issued (PO decision H4, #1957, #894, #1808): Promotion, acting for the Storefront
 * application's own workload and nobody else, as the Cart is for the merchandise Tax. Shell signs the acting module; the
 * subject is the managed storefront client, never a signed-in customer.
 */
export const isPromotionStorefrontWorkloadVerification = (scope: OperationalScope): boolean =>
  readVerifiedGatewayActor(scope)?.appId === PROMOTION_APP_ID &&
  scope.authMethod === 'api_key' &&
  scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID;
