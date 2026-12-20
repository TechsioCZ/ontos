import { ORDER_BUYER_PORTAL_ROLE } from '@app/commerce-order-contracts/portal-roles';
import type { AccessPortalError, AccessPortalGrantInput, AccessPortalWrites } from '@app/core-runtime/access/portal';
import { PRICING_CUSTOMER_PORTAL_ROLE } from '@app/pricing-contracts/portal-roles';
import { PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE } from '@app/privacy-contracts/portal-roles';
import { Effect } from 'effect';

import { RETAIL_CUSTOMER_PORTAL_ROLE } from './portal-roles.ts';
import { retailPortalBindingActivationSource } from './portal-sources.ts';

/*
 * The portal access one activation of a Retail Portal binding stands for: this module's Retail customer role,
 * Pricing's role for their own display price, Privacy's role for their own Consent and Commerce Order's role for the
 * invoices of their own Orders. All share the activation as their source, so a replay finds them and ending the
 * activation ends exactly them.
 */

export interface RetailBindingActivation {
  readonly activationRevision: number;
  readonly bindingId: string;
  readonly legalEntityId: string;
  readonly principalId: string;
}

const accessOf = (
  role: AccessPortalGrantInput['role'],
  { activationRevision, bindingId, legalEntityId, principalId }: RetailBindingActivation,
): AccessPortalGrantInput => ({
  legalEntityId,
  principalId,
  role,
  source: retailPortalBindingActivationSource(bindingId, activationRevision),
});

/**
 * Another module's role of one activation. Where no published release carries that module's capabilities, the
 * customer is bound without it (`UNRELEASED`); every other failure is the binding's.
 */
export const grantOwnerRole = (portal: AccessPortalWrites, access: AccessPortalGrantInput) =>
  portal.grant(access).pipe(
    Effect.map(({ changed }) => (changed ? ('ASSIGNED' as const) : ('ALREADY_ASSIGNED' as const))),
    Effect.catchIf(
      (failure: AccessPortalError) => failure.code === 'access_portal_role_unreleased',
      () => Effect.succeed('UNRELEASED' as const),
    ),
  );

export const grantPricingCustomerRole = (portal: AccessPortalWrites, activation: RetailBindingActivation) =>
  grantOwnerRole(portal, accessOf(PRICING_CUSTOMER_PORTAL_ROLE, activation));

/** Privacy's own-Consent role; Privacy still checks the binding and `retail.consent.manage` on every request (#332). */
export const grantPrivacyConsentSubjectRole = (portal: AccessPortalWrites, activation: RetailBindingActivation) =>
  grantOwnerRole(portal, accessOf(PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE, activation));

/** Commerce Order's own-invoices role; Commerce Order still answers only for the Principal of the request. */
export const grantOrderBuyerRole = (portal: AccessPortalWrites, activation: RetailBindingActivation) =>
  grantOwnerRole(portal, accessOf(ORDER_BUYER_PORTAL_ROLE, activation));

export const grantRetailBindingPortalAccess = (portal: AccessPortalWrites, activation: RetailBindingActivation) =>
  portal
    .grant(accessOf(RETAIL_CUSTOMER_PORTAL_ROLE, activation))
    .pipe(
      Effect.andThen(grantPricingCustomerRole(portal, activation)),
      Effect.andThen(grantPrivacyConsentSubjectRole(portal, activation)),
      Effect.andThen(grantOrderBuyerRole(portal, activation)),
      Effect.asVoid,
    );

export const revokeRetailBindingPortalAccess = (portal: AccessPortalWrites, activation: RetailBindingActivation) =>
  portal
    .revoke(accessOf(ORDER_BUYER_PORTAL_ROLE, activation))
    .pipe(
      Effect.andThen(portal.revoke(accessOf(PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE, activation))),
      Effect.andThen(portal.revoke(accessOf(PRICING_CUSTOMER_PORTAL_ROLE, activation))),
      Effect.andThen(portal.revoke(accessOf(RETAIL_CUSTOMER_PORTAL_ROLE, activation))),
      Effect.asVoid,
    );
