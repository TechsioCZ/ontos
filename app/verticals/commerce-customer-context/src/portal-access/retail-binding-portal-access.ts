import { ORDER_BUYER_PORTAL_ROLE } from '@app/commerce-order-contracts/portal-roles';
import type { AccessPortalError, AccessPortalGrantInput, AccessPortalWrites } from '@app/core-runtime/access/portal';
import {
  PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE,
  PRICING_CUSTOMER_PORTAL_ROLE,
} from '@app/pricing-contracts/portal-roles';
import { PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE } from '@app/privacy-contracts/portal-roles';
import { Effect, Option } from 'effect';

import { RETAIL_CUSTOMER_PORTAL_ROLE } from './portal-roles.ts';
import { retailPortalBindingActivationSource } from './portal-sources.ts';

/*
 * The portal access one activation of a Retail Portal binding stands for: this module's Retail customer role,
 * Pricing's display prices, Privacy's own Consent and Order's own invoices.
 * Alternatives additionally require a profile-read grant.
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

const alternativesAccess = (activation: RetailBindingActivation, grantRevision: number): AccessPortalGrantInput => {
  const access = accessOf(PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE, activation);
  return { ...access, source: `${access.source}:retail.profile.read:${String(grantRevision)}` };
};

export const grantRetailAlternatives = (
  portal: AccessPortalWrites,
  activation: RetailBindingActivation,
  revision: number,
) => grantOwnerRole(portal, alternativesAccess(activation, revision));

export const revokeRetailAlternatives = (
  portal: AccessPortalWrites,
  activation: RetailBindingActivation,
  revision: number,
) => portal.revoke(alternativesAccess(activation, revision));

export const grantRetailBindingPortalAccess = Effect.fn('RetailBinding.grantPortalAccess')(function* grantBindingRoles(
  portal: AccessPortalWrites,
  activation: RetailBindingActivation,
  profileGrantRevision: Option.Option<number>,
) {
  const { changed } = yield* portal.grant(accessOf(RETAIL_CUSTOMER_PORTAL_ROLE, activation));
  yield* grantPricingCustomerRole(portal, activation);
  if (changed && Option.isSome(profileGrantRevision)) {
    yield* grantRetailAlternatives(portal, activation, profileGrantRevision.value);
  }
  yield* grantPrivacyConsentSubjectRole(portal, activation);
  yield* grantOrderBuyerRole(portal, activation);
});

export const revokeRetailBindingPortalAccess = Effect.fn('RetailBinding.revokePortalAccess')(
  function* revokeBindingRoles(
    portal: AccessPortalWrites,
    activation: RetailBindingActivation,
    profileGrantRevision: Option.Option<number>,
  ) {
    yield* portal.revoke(accessOf(ORDER_BUYER_PORTAL_ROLE, activation));
    yield* portal.revoke(accessOf(PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE, activation));
    if (Option.isSome(profileGrantRevision)) {
      yield* revokeRetailAlternatives(portal, activation, profileGrantRevision.value);
    }
    yield* portal.revoke(accessOf(PRICING_CUSTOMER_PORTAL_ROLE, activation));
    yield* portal.revoke(accessOf(RETAIL_CUSTOMER_PORTAL_ROLE, activation));
  },
);
