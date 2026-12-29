import { ASSORTMENT_PURCHASE_ADMISSION_PORTAL_ROLE } from '@app/assortment-contracts/portal-roles';
import { AVAILABILITY_PURCHASE_ADMISSION_PORTAL_ROLE } from '@app/availability-contracts/portal-roles';
import { CART_CUSTOMER_PORTAL_ROLE } from '@app/commerce-cart-contracts/portal-roles';
import { ORDER_BUYER_PORTAL_ROLE } from '@app/commerce-order-contracts/portal-roles';
import type { AccessPortalError, AccessPortalGrantInput, AccessPortalWrites } from '@app/core-runtime/access/portal';
import {
  PRICING_CUSTOMER_ALTERNATIVES_PORTAL_ROLE,
  PRICING_CUSTOMER_PORTAL_ROLE,
  PRICING_PURCHASE_ADMISSION_PORTAL_ROLE,
} from '@app/pricing-contracts/portal-roles';
import { PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE } from '@app/privacy-contracts/portal-roles';
import { PROMOTION_PURCHASE_ADMISSION_PORTAL_ROLE } from '@app/promotion-contracts/portal-roles';
import { TAX_PURCHASE_ADMISSION_PORTAL_ROLE } from '@app/tax-contracts/portal-roles';
import { Effect, Option } from 'effect';

import { RETAIL_CUSTOMER_PORTAL_ROLE } from './portal-roles.ts';
import { retailPortalBindingActivationSource } from './portal-sources.ts';

/*
 * The portal access one activation of a Retail Portal binding stands for: this module's Retail customer role,
 * Pricing's display prices, Privacy's own Consent and Order's own invoices, and the Cart's role with the four owners'
 * purchase-admission roles (E29: their own Cart and the first hop of their own purchase candidate).
 * Alternatives additionally require a profile-read grant. All share the activation as their source, so a replay finds
 * them and ending the activation ends exactly them.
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

/**
 * The roles a signed-in customer needs to run the Cart: the Cart's own and the admitting owners' (Assortment,
 * Availability, Pricing, TAX, and Promotion for a candidate that holds a Voucher choice). Each opens only the capabilities its owner declares for the customer; the owner rule still
 * decides every call on the customer's own Permission (`retail.cart.read`, `retail.cart.prepare`,
 * `counterparty.cart.read`, `counterparty.purchase.prepare`), so a role never grants a right that Permission withholds.
 * Where no published release carries an owner's capabilities the customer is bound without that role.
 */
export const CART_JOURNEY_OWNER_ROLES = [
  CART_CUSTOMER_PORTAL_ROLE,
  ASSORTMENT_PURCHASE_ADMISSION_PORTAL_ROLE,
  AVAILABILITY_PURCHASE_ADMISSION_PORTAL_ROLE,
  PRICING_PURCHASE_ADMISSION_PORTAL_ROLE,
  TAX_PURCHASE_ADMISSION_PORTAL_ROLE,
  PROMOTION_PURCHASE_ADMISSION_PORTAL_ROLE,
] as const;

type PortalRole = AccessPortalGrantInput['role'];

/** One grant source's access for each role of the Cart journey: the activation or grant row a role is held for. */
export const grantCartJourneyRoles = (
  portal: AccessPortalWrites,
  accessFor: (role: PortalRole) => AccessPortalGrantInput,
) =>
  Effect.forEach(CART_JOURNEY_OWNER_ROLES, (role) => grantOwnerRole(portal, accessFor(role)), {
    concurrency: 1,
    discard: true,
  });

export const revokeCartJourneyRoles = (
  portal: AccessPortalWrites,
  accessFor: (role: PortalRole) => AccessPortalGrantInput,
) =>
  Effect.forEach(CART_JOURNEY_OWNER_ROLES.toReversed(), (role) => portal.revoke(accessFor(role)), {
    concurrency: 1,
    discard: true,
  });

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
  yield* grantCartJourneyRoles(portal, (role) => accessOf(role, activation));
});

export const revokeRetailBindingPortalAccess = Effect.fn('RetailBinding.revokePortalAccess')(
  function* revokeBindingRoles(
    portal: AccessPortalWrites,
    activation: RetailBindingActivation,
    profileGrantRevision: Option.Option<number>,
  ) {
    yield* revokeCartJourneyRoles(portal, (role) => accessOf(role, activation));
    yield* portal.revoke(accessOf(ORDER_BUYER_PORTAL_ROLE, activation));
    yield* portal.revoke(accessOf(PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE, activation));
    if (Option.isSome(profileGrantRevision)) {
      yield* revokeRetailAlternatives(portal, activation, profileGrantRevision.value);
    }
    yield* portal.revoke(accessOf(PRICING_CUSTOMER_PORTAL_ROLE, activation));
    yield* portal.revoke(accessOf(RETAIL_CUSTOMER_PORTAL_ROLE, activation));
  },
);
