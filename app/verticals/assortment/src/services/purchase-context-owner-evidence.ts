import { PurchasePurposeScopeSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  PurchasePurposeContextEvidence,
  PurchasePurposeContextOutcome,
  PurchasePurposeContextRequest,
  PurchasePurposeScope,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { DateTime, Effect, Match, Result, Schema } from 'effect';

import {
  AssortmentDecisionSubjectSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentTrustedCommerceContextSchema,
} from '../../shared/domain/decision-contracts.ts';
import type { AssortmentOwnerResourceRef } from '../../shared/domain/decision-contracts.ts';
import type { AssortmentOwnerEvidencePort, AssortmentOwnerFailure } from '../../shared/domain/ports/owner-evidence.ts';
import type { AssortmentPurchaseEvidenceSubject } from '@app/assortment-contracts/purchase-evidence-wire';
import { cannotVerify } from './purchase-decision-source.ts';

/**
 * Customer Context's own verification of a purchase-purpose context, as the Reads bind it
 * (`customerContextPurchaseContextVerifier`): an owner that does not answer fails closed, so every use is INDETERMINATE
 * or UNAVAILABLE and never an outcome.
 */
export type PurchaseContextVerifier = (
  claim: PurchasePurposeContextRequest,
  contextRef: string,
) => Effect.Effect<PurchasePurposeContextOutcome, AssortmentOwnerFailure>;

const closed = () => Effect.fail(cannotVerify());

/** Every method fails closed; a decision that needs an owner that is not bound is INDETERMINATE. */
const closedPort: AssortmentOwnerEvidencePort = {
  resolveCatalogSelection: closed,
  resolveCategoryClassification: closed,
  resolveCustomerGroupMemberships: closed,
  resolveGuestPurchaseContext: closed,
  resolveSetComposition: closed,
  resolveSubject: closed,
  resolveTrustedCommerceContext: closed,
  verifyFactCurrentness: closed,
  verifySetCompleteness: closed,
};

const CUSTOMER_CONTEXT = 'commerce.customer-context';

const decodeRef = Schema.decodeUnknownEffect(AssortmentOwnerResourceRefSchema);
const decodeSubject = Schema.decodeUnknownEffect(AssortmentDecisionSubjectSchema);
const decodeTrusted = Schema.decodeUnknownEffect(AssortmentTrustedCommerceContextSchema);

const ref = (tenantId: string, moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});

/** The Assortment subject of a verified context holder, by references only; the holder is Customer Context's fact. */
export const assortmentSubjectOfScope = (scope: PurchasePurposeScope) => {
  const { tenantId } = scope;
  const { holder } = scope;
  if (holder.kind === 'GUEST') {
    return decodeSubject({
      guestEvidence: {
        evidenceRef: ref(
          tenantId,
          CUSTOMER_CONTEXT,
          `${CUSTOMER_CONTEXT}.guest-evidence`,
          holder.continuity.guestEvidenceRef,
        ),
        ownerModuleId: CUSTOMER_CONTEXT,
      },
      kind: 'GUEST_PURCHASE_CONTEXT',
    }).pipe(Effect.mapError(cannotVerify));
  }
  const { purchasingSubject } = holder;
  return decodeSubject(
    purchasingSubject.kind === 'RETAIL_PROFILE'
      ? {
          kind: 'IDENTIFIED',
          subject: {
            kind: 'RETAIL_CUSTOMER_PROFILE',
            profileRef: ref(
              tenantId,
              CUSTOMER_CONTEXT,
              `${CUSTOMER_CONTEXT}.retail-customer-profile`,
              purchasingSubject.profileResourceId,
            ),
          },
        }
      : {
          kind: 'IDENTIFIED',
          subject: {
            counterpartyRef: ref(
              tenantId,
              'party.registry',
              'party.registry.counterparty',
              purchasingSubject.counterpartyResourceId,
            ),
            kind: 'COUNTERPARTY',
          },
        },
  ).pipe(Effect.mapError(cannotVerify));
};

/** The subject as the evidence names it: the wire form of the same references. */
export const evidenceSubjectOfScope = (scope: PurchasePurposeScope): AssortmentPurchaseEvidenceSubject => {
  const { holder } = scope;
  if (holder.kind === 'GUEST') {
    return { guestEvidenceRef: holder.continuity.guestEvidenceRef, kind: 'GUEST' };
  }
  return holder.purchasingSubject.kind === 'RETAIL_PROFILE'
    ? { kind: 'RETAIL_PROFILE', profileRef: holder.purchasingSubject.profileResourceId }
    : { counterpartyRef: holder.purchasingSubject.counterpartyResourceId, kind: 'COUNTERPARTY' };
};

/** The trusted Commerce context a verified purchase-purpose context states: Tenant, seller, Channel, Storefront, Market. */
const trustedContextOfVerified = (evidence: PurchasePurposeContextEvidence, operationTime: DateTime.Utc) => {
  const { scope } = evidence;
  const { tenantId } = scope;
  return decodeTrusted({
    channelRef: ref(tenantId, 'commerce.channel', 'commerce.channel.channel', scope.channelId),
    commerceMarketRef: ref(tenantId, 'commerce.market-catalog', 'commerce.market-catalog.market', scope.marketId),
    operationTime: DateTime.formatIso(operationTime),
    sellingLegalEntityRef: ref(tenantId, 'party.registry', 'party.registry.legal-entity', scope.sellingLegalEntityId),
    storefrontRef: ref(
      tenantId,
      'commerce.storefront-registry',
      'commerce.storefront-registry.storefront-application',
      scope.storefrontId,
    ),
    tenantId,
  }).pipe(Effect.mapError(cannotVerify));
};

/** The reference under which a decision request names the context that Customer Context verified. */
export const purchaseContextRef = (evidence: PurchasePurposeContextEvidence) =>
  decodeRef(
    ref(
      evidence.scope.tenantId,
      CUSTOMER_CONTEXT,
      `${CUSTOMER_CONTEXT}.purchase-purpose-context`,
      evidence.candidateDigest,
    ),
  ).pipe(Effect.mapError(cannotVerify));

const sameRef = (left: AssortmentOwnerResourceRef, right: AssortmentOwnerResourceRef) =>
  left.moduleId === right.moduleId &&
  left.resourceType === right.resourceType &&
  left.resourceId === right.resourceId &&
  left.tenantId === right.tenantId;

export interface PurchaseContextOwnerEvidenceInput {
  readonly evidence: PurchasePurposeContextEvidence;
  readonly foreign: Partial<AssortmentOwnerEvidencePort>;
  readonly operationTime: DateTime.Utc;
}

/**
 * The owner evidence of one decision made for a context Customer Context verified. Context, subject and Guest evidence
 * are stated from that verified context alone; every other owner answers through the foreign port given, and one that
 * is not given stays typed UNAVAILABLE, so a decision that needs it is INDETERMINATE.
 */
export const purchaseContextOwnerEvidencePortOf = Effect.fn('PurchaseContext.ownerEvidencePort')(function* portOf(
  input: PurchaseContextOwnerEvidenceInput,
): Effect.fn.Return<AssortmentOwnerEvidencePort, AssortmentOwnerFailure> {
  const { evidence, foreign, operationTime } = input;
  const { expectedRef, subject, trusted } = yield* Effect.all(
    {
      expectedRef: purchaseContextRef(evidence),
      subject: assortmentSubjectOfScope(evidence.scope),
      trusted: trustedContextOfVerified(evidence, operationTime),
    },
    { concurrency: 1 },
  );
  const sameTenant = (tenantId: string) => tenantId === evidence.scope.tenantId;
  return {
    ...closedPort,
    ...foreign,
    resolveGuestPurchaseContext: ({ guestEvidence, tenantId }) =>
      subject.kind === 'GUEST_PURCHASE_CONTEXT' &&
      sameTenant(tenantId) &&
      sameRef(guestEvidence.evidenceRef, subject.guestEvidence.evidenceRef)
        ? Effect.succeed(subject)
        : Effect.fail(cannotVerify()),
    resolveSubject: ({ tenantId }) => (sameTenant(tenantId) ? Effect.succeed(subject) : Effect.fail(cannotVerify())),
    resolveTrustedCommerceContext: ({ trustedContextRef }) =>
      sameRef(trustedContextRef, expectedRef) ? Effect.succeed(trusted) : Effect.fail(cannotVerify()),
  };
});

const sameScope = Schema.toEquivalence(PurchasePurposeScopeSchema);

/** A verified answer whose evidence is of exactly the claim made, else the refusal that says why not. */
export const verifiedEvidenceOf = (
  outcome: PurchasePurposeContextOutcome,
  claim: PurchasePurposeContextRequest,
): Result.Result<PurchasePurposeContextEvidence, 'MISMATCH' | 'NOT_AUTHORIZED' | 'UNAVAILABLE'> =>
  Match.value(outcome).pipe(
    Match.tag('PURCHASE_CONTEXT_MISMATCH', () => Result.fail('MISMATCH' as const)),
    Match.tag('PURCHASE_CONTEXT_NOT_AUTHORIZED', () => Result.fail('NOT_AUTHORIZED' as const)),
    Match.tag('PURCHASE_CONTEXT_UNAVAILABLE', () => Result.fail('UNAVAILABLE' as const)),
    Match.tag('PURCHASE_CONTEXT_VERIFIED', ({ evidence }) =>
      evidence.candidateDigest === claim.candidateDigest &&
      evidence.operation === claim.operation &&
      evidence.purpose === claim.purpose &&
      sameScope(evidence.scope, claim.scope)
        ? Result.succeed(evidence)
        : Result.fail('MISMATCH' as const),
    ),
    Match.exhaustive,
  );
