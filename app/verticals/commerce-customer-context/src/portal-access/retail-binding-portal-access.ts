import type { AccessPortalError, AccessPortalGrantInput, AccessPortalWrites } from '@app/core-runtime/access/portal';
import { PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE } from '@app/privacy-contracts/portal-roles';
import { Effect } from 'effect';

import { RETAIL_CUSTOMER_PORTAL_ROLE } from './portal-roles.ts';
import { retailPortalBindingActivationSource } from './portal-sources.ts';

/*
 * The portal access one activation of a Retail Portal binding stands for: this module's Retail customer role, and
 * Privacy's role for the person as a Consent Subject. Both share the activation as their source, so a replay finds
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
 * The Consent Subject role of one activation. Where no published release carries Privacy's capabilities, the customer
 * is bound without it (`UNRELEASED`); every other failure is the binding's.
 */
export const grantConsentSubjectRole = (portal: AccessPortalWrites, activation: RetailBindingActivation) =>
  portal.grant(accessOf(PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE, activation)).pipe(
    Effect.map(({ changed }) => (changed ? ('ASSIGNED' as const) : ('ALREADY_ASSIGNED' as const))),
    Effect.catchIf(
      (failure: AccessPortalError) => failure.code === 'access_portal_role_unreleased',
      () => Effect.succeed('UNRELEASED' as const),
    ),
  );

export const grantRetailBindingPortalAccess = (portal: AccessPortalWrites, activation: RetailBindingActivation) =>
  portal
    .grant(accessOf(RETAIL_CUSTOMER_PORTAL_ROLE, activation))
    .pipe(Effect.andThen(grantConsentSubjectRole(portal, activation)), Effect.asVoid);

export const revokeRetailBindingPortalAccess = (portal: AccessPortalWrites, activation: RetailBindingActivation) =>
  portal
    .revoke(accessOf(PRIVACY_CONSENT_SUBJECT_PORTAL_ROLE, activation))
    .pipe(Effect.andThen(portal.revoke(accessOf(RETAIL_CUSTOMER_PORTAL_ROLE, activation))), Effect.asVoid);
