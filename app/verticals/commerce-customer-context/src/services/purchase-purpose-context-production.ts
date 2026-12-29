/** Customer Context verifies all rights for one holder together, under its own scoped transaction. */
import type { OperationalScope, ReadOwnerTransaction } from '@app/core-runtime';
import { Effect } from 'effect';
import { readVerifiedGatewayActor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import type { PurchasePurposeHolder } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';

import { counterpartyCartAuthorityForTransaction } from '../persistence/counterparty-subject-persistence.ts';
import { profilePersistenceServicesForTransaction } from '../persistence/profile-persistence.ts';
import {
  PurchasePurposeOwnerUnavailable,
  purchasePurposeContextAuthority,
  purchasePurposeRightsFromServices,
  unavailablePurchasePurposeMarketEligibility,
} from './purchase-purpose-context.service.ts';
import type {
  PurchasePurposeContextAuthority,
  PurchasePurposeMarketEligibility,
} from './purchase-purpose-context.service.ts';
import type { WorkloadHolderVerification } from './purchase-candidate-binding.ts';
import { isStorefrontClientCaller } from './storefront-candidate-required.ts';
import {
  isRelayedShopCustomer,
  purchasingContextRightsForTransaction,
} from './storefront-purchasing-context.service.ts';

interface ResolutionTrust {
  readonly legalEntityId: string;
  readonly storefrontId: string;
}

const rightsForTransaction = (
  transaction: Parameters<typeof purchasingContextRightsForTransaction>[0],
  scope: OperationalScope,
  trusted: ResolutionTrust,
) =>
  purchasePurposeRightsFromServices(
    {
      ...purchasingContextRightsForTransaction(transaction, scope),
      counterpartyCart: counterpartyCartAuthorityForTransaction(transaction, scope),
      retailAccess: profilePersistenceServicesForTransaction(transaction, {
        legalEntityId: trusted.legalEntityId,
        principalId: scope.principalId,
        tenantId: scope.tenantId,
      }).retailAccessDecision,
    },
    scope.tenantId,
  );

const trustedHolder = (scope: OperationalScope, trusted: ResolutionTrust) => ({
  legalEntityId: trusted.legalEntityId,
  principalId: scope.principalId,
  relayedShopCustomer: isRelayedShopCustomer(scope),
  storefrontId: trusted.storefrontId,
  tenantId: scope.tenantId,
});

export const purchasePurposeAuthorityForTransaction = (
  transaction: Parameters<typeof purchasingContextRightsForTransaction>[0],
  scope: OperationalScope,
  trusted: ResolutionTrust,
  market: PurchasePurposeMarketEligibility = unavailablePurchasePurposeMarketEligibility,
): PurchasePurposeContextAuthority =>
  purchasePurposeContextAuthority(
    { market, rights: rightsForTransaction(transaction, scope, trusted) },
    trustedHolder(scope, trusted),
  );

/** The seal is checked before Market I/O; no rights executor escapes its one post-Market transaction. */
export const purchaseResolutionAuthorities = (
  transaction: ReadOwnerTransaction,
  scope: OperationalScope,
  trusted: ResolutionTrust,
  market: PurchasePurposeMarketEligibility,
) => {
  const authorityFor = (holder: OperationalScope) =>
    purchasePurposeContextAuthority(
      {
        market,
        rights: (check) =>
          transaction((tx) => check(rightsForTransaction(tx, holder, trusted))).pipe(
            Effect.mapError((cause) =>
              Object.defineProperty(new PurchasePurposeOwnerUnavailable({ reason: 'OWNER_UNAVAILABLE' }), 'cause', {
                configurable: true,
                value: cause,
              }),
            ),
          ),
      },
      trustedHolder(holder, trusted),
    );
  const workload: WorkloadHolderVerification | undefined = isStorefrontClientCaller(scope)
    ? {
        authorityFor: (principalId) =>
          authorityFor({ ...scope, principalId, trustedStorefrontId: trusted.storefrontId }),
        trusted: { ...trusted, tenantId: scope.tenantId },
      }
    : undefined;
  return { authority: authorityFor(scope), workload };
};

/**
 * The owners that verify a context they were handed (AD-1 step 3): the Cart for the candidate it holds, and the owners
 * that answer about the same candidate. They act for the Storefront application's own workload, never as the customer:
 * the context names whom it was issued to, and the consumer compares the verified subject with its own actor.
 */
export const PURCHASE_CONTEXT_VERIFIER_APPS = [
  'commerce-cart',
  'pricing',
  'assortment',
  'availability',
  'tax',
  'promotion',
] as const;

/**
 * Whether the verified caller is one of those owners acting for the managed storefront client (an API-key subject of the
 * staff namespace). A relayed customer or any other subject is never a verifier and verifies only the context issued to it.
 */
export const isPurchaseContextVerifier = (scope: OperationalScope): boolean => {
  const actor = readVerifiedGatewayActor(scope);
  return (
    actor !== undefined &&
    PURCHASE_CONTEXT_VERIFIER_APPS.some((appId) => appId === actor.appId) &&
    scope.authMethod === 'api_key' &&
    scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID
  );
};

const holderPrincipalOf = (holder: PurchasePurposeHolder, scope: OperationalScope): string =>
  holder.kind === 'PRINCIPAL' ? holder.principalId : scope.principalId;

/** The same authority for a holder known only by its Principal (the one a sealed context states). */
export const purchasePurposeHolderAuthorityForTransaction = (
  transaction: Parameters<typeof purchasingContextRightsForTransaction>[0],
  scope: OperationalScope,
  claim: { readonly principalId: string; readonly storefrontId: string },
  market: PurchasePurposeMarketEligibility,
): PurchasePurposeContextAuthority => {
  const { principalId } = claim;
  const holderScope: OperationalScope = { ...scope, principalId, trustedStorefrontId: claim.storefrontId };
  return purchasePurposeAuthorityForTransaction(
    transaction,
    holderScope,
    { legalEntityId: scope.legalEntityId ?? '', storefrontId: claim.storefrontId },
    market,
  );
};

/**
 * The authority of a verifying workload: the context is read for the holder the claim names, in the Tenant and company
 * of the operation and the Storefront the seal binds. A claim that names another holder, Tenant, company or Storefront
 * than the one sealed fails the seal before any owner fact is read.
 */
export const purchasePurposeVerifierAuthorityForTransaction = (
  transaction: Parameters<typeof purchasingContextRightsForTransaction>[0],
  scope: OperationalScope,
  claim: { readonly holder: PurchasePurposeHolder; readonly storefrontId: string },
  market: PurchasePurposeMarketEligibility,
): PurchasePurposeContextAuthority =>
  purchasePurposeHolderAuthorityForTransaction(
    transaction,
    scope,
    { principalId: holderPrincipalOf(claim.holder, scope), storefrontId: claim.storefrontId },
    market,
  );

/**
 * How a resolution verifies the context of a signed-in holder when the Commerce Storefront API enters it as the managed
 * storefront client (E29 D2): the holder is the Principal the sealed context states, and every owner fact is read for it.
 * `undefined` for any other caller, whose own Principal is the holder.
 */
export const workloadHolderVerificationForTransaction = (
  transaction: Parameters<typeof purchasingContextRightsForTransaction>[0],
  scope: OperationalScope,
  trusted: { readonly legalEntityId: string; readonly storefrontId: string },
  market: PurchasePurposeMarketEligibility,
): WorkloadHolderVerification | undefined =>
  isStorefrontClientCaller(scope)
    ? {
        authorityFor: (principalId) =>
          purchasePurposeHolderAuthorityForTransaction(
            transaction,
            scope,
            { principalId, storefrontId: trusted.storefrontId },
            market,
          ),
        trusted: { ...trusted, tenantId: scope.tenantId },
      }
    : undefined;
