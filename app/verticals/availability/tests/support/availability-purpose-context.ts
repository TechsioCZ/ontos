import type { AvailabilityPurchaseContext } from '@app/availability-contracts/current-availability-values';
import type {
  PurchasePurposeContextEvidence,
  PurchasePurposeScope,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { PurchasePurposePurchasingContextResponseSchema } from '@app/commerce-customer-context/api/purchase-purpose-purchasing-context';
import type {
  PurchasePurposePurchasingContextRequest,
  PurchasePurposePurchasingContextResponse,
} from '@app/commerce-customer-context/api/purchase-purpose-purchasing-context';
import { Effect, Schema } from 'effect';

import type { PurchasePurposePurchasingContextRead } from '../../src/services/availability-purpose-context-owner.service.ts';
import type { AvailabilityEvaluationInput } from '../../shared/domain/availability-decision.ts';

/* Customer Context's published Purchasing Context of a purchase-purpose holder, as its owner states it (scripted). */

const PURPOSE_REVISION = 'purchase-purpose.v1' as const;

export const ownerRefOf = (contextRef: string) =>
  `ccc:purchase-purpose:${contextRef.length.toString(16).padStart(64, '0')}`;

const subjectOf = (scope: PurchasePurposeScope) => {
  const { holder, tenantId } = scope;
  if (holder.kind === 'GUEST') {
    return {
      actor: { kind: 'GUEST' as const },
      authority: {
        guestEvidenceAuthorityRef: holder.continuity.guestEvidenceRef,
        guestSessionAuthorityRef: holder.continuity.guestSessionRef,
        kind: 'GUEST' as const,
        subjectAuthorityRevisionRef: '1',
      },
      subject: {
        guestEvidenceRef: holder.continuity.guestEvidenceRef,
        guestSessionRef: holder.continuity.guestSessionRef,
        kind: 'GUEST' as const,
      },
    };
  }
  const retail = holder.purchasingSubject.kind === 'RETAIL_PROFILE';
  const profileResourceId =
    holder.purchasingSubject.kind === 'RETAIL_PROFILE'
      ? holder.purchasingSubject.profileResourceId
      : 'counterparty-profile-1';
  const counterpartyResourceId =
    holder.purchasingSubject.kind === 'COUNTERPARTY' ? holder.purchasingSubject.counterpartyResourceId : undefined;
  const subject = {
    authorizationSubject:
      counterpartyResourceId === undefined
        ? { kind: 'RETAIL' as const }
        : {
            counterpartyRef: {
              moduleId: 'party.registry',
              resourceId: counterpartyResourceId,
              resourceType: 'party.registry.counterparty',
              tenantId,
            },
            kind: 'COUNTERPARTY' as const,
          },
    kind: 'PROFILE' as const,
    profileRef: {
      moduleId: 'commerce.customer-context',
      resourceId: profileResourceId,
      resourceType: retail
        ? 'commerce.customer-context.retail-customer-profile'
        : 'commerce.customer-context.counterparty-purchasing-profile',
      tenantId,
    },
  };
  return {
    actor: { kind: 'AUTHENTICATED_CUSTOMER' as const, principalId: holder.principalId },
    authority: {
      actorPrincipalId: holder.principalId,
      kind: 'PROFILE' as const,
      partyAuthorityRef: counterpartyResourceId ?? 'party-1',
      partyAuthorityRevisionRef: '4',
      subject,
      subjectAuthorityRef: profileResourceId,
      subjectAuthorityRevisionRef: '4',
    },
    subject,
  };
};

/** The VERIFIED answer for one claim: the holder's own facts in the Channel, Market and company of the claim. */
export const purposeAnswerOf = (
  input: AvailabilityEvaluationInput,
  { claim, contextRef }: AvailabilityPurchaseContext,
  operationTime?: string,
): PurchasePurposePurchasingContextResponse => {
  const base = input.subject.purchasingContext.contextVerification;
  const { scope } = claim;
  const stated = subjectOf(scope);
  const ownerRef = ownerRefOf(contextRef);
  const at = operationTime ?? base.request.operationTime;
  return Schema.decodeUnknownSync(PurchasePurposePurchasingContextResponseSchema)({
    evidence: {
      currentness: { evaluatedAt: at, observedAt: at, validFrom: base.evidence.currentness.validFrom, validTo: null },
      ownerRef,
      ownerRevisionRef: PURPOSE_REVISION,
      subjectAuthority: { ...stated.authority, subject: stated.subject },
      verificationRef: `${ownerRef}:${claim.operation}:${claim.candidateDigest}`,
      verifiedScope: {
        channelId: scope.channelId,
        legalEntityId: scope.sellingLegalEntityId,
        marketId: scope.marketId,
        tenantId: scope.tenantId,
      },
    },
    outcome: 'PURCHASE_CONTEXT_VERIFIED',
    request: {
      actor: stated.actor,
      operationTime: at,
      purchasingContext: {
        channelId: scope.channelId,
        contextRef: ownerRef,
        contextRevision: PURPOSE_REVISION,
        marketId: scope.marketId,
        sellingLegalEntityId: scope.sellingLegalEntityId,
      },
      subject: stated.subject,
      tenantId: scope.tenantId,
    },
  });
};

/** Customer Context as the Read's one call reaches it: it states the holder's context, refuses it, or cannot answer. */
export const purposeReadOf =
  (
    input: AvailabilityEvaluationInput,
    answer: 'REFUSED' | 'UNAVAILABLE' | 'VERIFIED' | 'OTHER_HOLDER' = 'VERIFIED',
    seen: PurchasePurposePurchasingContextRequest[] = [],
  ): PurchasePurposePurchasingContextRead =>
  (request) => {
    seen.push(request);
    const claimed = { claim: request.request, contextRef: request.contextRef };
    if (answer === 'UNAVAILABLE') {
      return Effect.succeed({ _tag: 'Unavailable' as const, reason: 'down', retryable: true });
    }
    if (answer === 'REFUSED') {
      return Effect.succeed({
        _tag: 'Ok' as const,
        value: { outcome: 'PURCHASE_CONTEXT_NOT_CURRENT' as const, reason: 'MISMATCH' as const },
      });
    }
    const other =
      answer === 'OTHER_HOLDER'
        ? {
            ...claimed,
            claim: {
              ...claimed.claim,
              scope: {
                ...claimed.claim.scope,
                holder: {
                  kind: 'PRINCIPAL' as const,
                  principalId: '99999999-9999-4999-8999-999999999999',
                  purchasingSubject: { kind: 'RETAIL_PROFILE' as const, profileResourceId: 'someone-else' },
                },
              },
            },
          }
        : claimed;
    return Effect.succeed({ _tag: 'Ok' as const, value: purposeAnswerOf(input, other, request.operationTime) });
  };

/** The evidence Customer Context's verification states for a claim: the holder the owner decided for. */
export const verifiedEvidenceOf = ({
  claim,
  contextRef,
}: AvailabilityPurchaseContext): PurchasePurposeContextEvidence =>
  ({
    candidateDigest: claim.candidateDigest,
    contextRef,
    contextRevision: PURPOSE_REVISION,
    currentness: {
      evaluatedAt: '2026-12-22T00:00:00.000Z',
      validFrom: '2026-12-01T00:00:00.000Z',
      validTo: '2099-01-01T00:00:00.000Z',
    },
    operation: claim.operation,
    purpose: 'PURCHASE',
    scope: claim.scope,
    subjectAuthority:
      claim.scope.holder.kind === 'GUEST'
        ? { guestSessionRef: claim.scope.holder.continuity.guestSessionRef, kind: 'GUEST', revision: 1 }
        : {
            kind: 'PROFILE',
            permission: 'commerce.cart.prepare',
            principalId: claim.scope.holder.principalId,
            subjectResourceId: 'profile-1',
          },
  }) satisfies PurchasePurposeContextEvidence;
