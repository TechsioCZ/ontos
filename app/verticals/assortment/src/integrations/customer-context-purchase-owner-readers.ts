import { purchaseCustomerGroupMembershipSetOperation } from '@app/commerce-customer-context/api/purchase-customer-group-membership-set';
import { verifyPurchasePurposeContextOperation } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { OntosOperationRequirementSchema } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { Effect } from 'effect';

import { adaptCommerceCustomerGroupMemberships } from '../adapters/commerce-customer-group-memberships.ts';
import type { PurchaseContextVerifier } from '../services/purchase-context-owner-evidence.ts';
import { cannotVerify } from '../services/purchase-decision-source.ts';
import type { ForeignOwnerReaders } from '../services/purchase-owner-snapshot.ts';

/**
 * The Customer Context calls a PURCHASE evaluation of Assortment makes. Each is a declared call that Assortment makes
 * acting for the storefront client of the request (ADR-0041), under the company of the operation: never the customer,
 * and never a registered workload.
 */
export type CustomerContextPurchaseCalls = Readonly<{
  memberships: DeclaredCall<typeof purchaseCustomerGroupMembershipSetOperation, never>;
  purchaseContext: DeclaredCall<typeof verifyPurchasePurposeContextOperation, never>;
}>;

export const customerContextPurchaseRequirements = (readName: string, condition: string) =>
  [
    {
      evidence: 'commerce.customer-context.verify-purchase-purpose-context.read',
      operation: verifyPurchasePurposeContextOperation,
      suffix: 'purchase-context',
    },
    {
      evidence: 'commerce.customer-context.purchase-customer-group-membership-set.read',
      operation: purchaseCustomerGroupMembershipSetOperation,
      suffix: 'memberships',
    },
  ].map(({ evidence, operation, suffix }) => ({
    callers: [{ kind: 'person' as const, legalEntityScope: 'subject' as const }],
    condition,
    entrypointKey: `commerce.assortment.api.${readName}`,
    evidence: [evidence],
    key: `commerce.assortment.requirement.${readName}-${suffix}`,
    provider: operation.provider,
  })) satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];

export type CustomerContextPurchaseContext = Pick<
  ReadRunContext<unknown, CustomerContextPurchaseCalls, NoAccessQuestions>,
  'call' | 'scope'
>;

/**
 * Customer Context's own verification of a purchase-purpose context, asked as a declared call. An owner that does not
 * answer (unavailable, forbidden, not found, rejected) is no answer: the use is INDETERMINATE, never a default.
 * The caller compares the verified evidence with the claim and with the operation's own holder.
 */
export const customerContextPurchaseContextVerifier =
  (context: CustomerContextPurchaseContext): PurchaseContextVerifier =>
  (claim, contextRef) =>
    context.call('purchaseContext', { contextRef, request: claim }).pipe(
      Effect.mapError((cause) => cannotVerify(cause)),
      Effect.flatMap((outcome) =>
        Effect.fromOption(callAnswer(outcome)).pipe(Effect.mapError((cause) => cannotVerify(cause))),
      ),
    );

const refuse = () => Effect.fail(cannotVerify());

/**
 * The Customer Group memberships and their completeness proof come from Customer Context's narrow read for this
 * decision, which verifies the purchase-purpose context again and reads the memberships of its holder (E29 Q2); nothing
 * is scripted. The proof of a set is re-asked through a fresh observation by the snapshot port, so the
 * owner's separate verify read is not bound here and a verification asked of it is typed UNAVAILABLE.
 */
export const customerContextMembershipReader = (
  context: CustomerContextPurchaseContext,
  purchase: { readonly claim: PurchasePurposeContextRequest; readonly contextRef: string },
): Pick<ForeignOwnerReaders, 'resolveCustomerGroupMemberships'> => {
  const { correlationId, legalEntityId, tenantId } = context.scope;
  if (legalEntityId === undefined) {
    return { resolveCustomerGroupMemberships: refuse };
  }
  const adapter = adaptCommerceCustomerGroupMemberships({
    observe: (request) =>
      context
        // The owner verifies this context again and reads the memberships of its holder (E29 Q2); the profile is only checked.
        .call('memberships', { ...request, claim: purchase.claim, contextRef: purchase.contextRef })
        .pipe(
          Effect.flatMap((outcome) =>
            Effect.fromOption(callAnswer(outcome)).pipe(Effect.mapError((cause) => cannotVerify(cause))),
          ),
        ),
    requestCorrelation: correlationId,
    trustedLegalEntityId: legalEntityId,
    trustedTenantId: tenantId,
    verify: refuse,
  });
  return { resolveCustomerGroupMemberships: adapter.resolveCustomerGroupMemberships };
};
