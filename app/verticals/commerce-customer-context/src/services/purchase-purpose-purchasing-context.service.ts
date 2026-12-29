/**
 * The Commerce Purchasing Context of a purchase-purpose context, for the owner that decides about the same candidate
 * (E29 #1954, ADR-0041): the facts Availability needs of the holder the context names, stated by the owner of those
 * facts and keyed by the holder Customer Context verified, never by the Principal of the request (which is the Storefront
 * workload) and never by a display context (which opens only for the Principal it was issued to).
 *
 * The answer is the published Purchasing Context verification shape, so the consumer needs no other contract: the
 * Retail Profile or the Counterparty's Purchasing Profile as this owner's own record states it (ACTIVE, with its Party
 * and revision), or the Guest continuity with its session revision, together with the Channel, Market and selling
 * company the context was verified in. Its references name the purchase-purpose context by digest and are bound to the
 * candidate digest and operation it was verified for.
 */
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type {
  PurchasePurposeContextEvidence,
  PurchasePurposeHolder,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { PURCHASE_PURPOSE_CONTEXT_REVISION } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { DateTime, Effect, Option, Result, Schema } from 'effect';

import { PricingPurchaseContextVerificationRequestSchema } from '../../shared/apis/pricing-purchase-context-verification.ts';
import type { PurchasePurposePurchasingContextResponse } from '../../shared/apis/purchase-purpose-purchasing-context.ts';
import { PurchasePurposePurchasingContextResponseSchema } from '../../shared/apis/purchase-purpose-purchasing-context.ts';
import type { CounterpartyPurchasingProfileLookup } from './purchase-purpose-market.ts';
import { profileSubjectAuthority } from './storefront-purchasing-context.service.ts';
import type { PurchasingContextRightsServices } from './storefront-purchasing-context.service.ts';

const notAuthorized = { outcome: 'PURCHASE_CONTEXT_NOT_CURRENT', reason: 'NOT_AUTHORIZED' } as const;
const mismatch = { outcome: 'PURCHASE_CONTEXT_NOT_CURRENT', reason: 'MISMATCH' } as const;
const unavailable = { outcome: 'PURCHASE_CONTEXT_UNAVAILABLE', reason: 'OWNER_UNAVAILABLE', retryable: true } as const;

/** The owner facts about the holder, read for the holder's own Principal in the company of the operation. */
export interface PurchasePurposeHolderFacts {
  readonly counterpartyProfile: CounterpartyPurchasingProfileLookup;
  readonly rightsOf: (principalId: string) => PurchasingContextRightsServices;
}

const epochOf = (instant: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(instant));

/** The reference this answer states for the context: its digest, never the sealed reference itself. */
export const purchasePurposeOwnerRefOf = (contextRef: string): string =>
  `ccc:purchase-purpose:${computeCanonicalValueHash(contextRef)}`;

const decodeResponse = Schema.decodeUnknownOption(PurchasePurposePurchasingContextResponseSchema);

const profileRef = (tenantId: string, resourceId: string, resourceType: string) => ({
  moduleId: 'commerce.customer-context',
  resourceId,
  resourceType,
  tenantId,
});

/** The Purchasing Profile of a Counterparty holder as this owner's own access rows state it; `UNAVAILABLE` if unreadable. */
const counterpartyProfileOf = Effect.fn('PurchasePurposePurchasingContext.counterpartyProfile')(
  function* counterpartyProfileOf(facts: PurchasePurposeHolderFacts, holder: PurchasePurposeHolder) {
    if (holder.kind === 'GUEST' || holder.purchasingSubject.kind !== 'COUNTERPARTY') {
      return Option.none<string>();
    }
    const found = yield* Effect.result(
      facts.counterpartyProfile({
        counterpartyResourceId: holder.purchasingSubject.counterpartyResourceId,
        principalId: holder.principalId,
      }),
    );
    return Result.isFailure(found) ? ('UNAVAILABLE' as const) : found.success;
  },
);

/** Who the context is for and as what: the actor and subject of the published verification request, from the holder. */
/** What the holder states, as the input of the published request decoder, which is what proves it. */
interface Statement {
  readonly actor: unknown;
  readonly subject: unknown;
}

const statementOf = (
  holder: PurchasePurposeHolder,
  tenantId: string,
  counterpartyProfile: Option.Option<string>,
): Option.Option<Statement> => {
  if (holder.kind === 'GUEST') {
    return Option.some({
      actor: { kind: 'GUEST' },
      subject: {
        guestEvidenceRef: holder.continuity.guestEvidenceRef,
        guestSessionRef: holder.continuity.guestSessionRef,
        kind: 'GUEST',
      },
    } as const);
  }
  const actor = { kind: 'AUTHENTICATED_CUSTOMER', principalId: holder.principalId } as const;
  const { purchasingSubject } = holder;
  if (purchasingSubject.kind === 'RETAIL_PROFILE') {
    return Option.some({
      actor,
      subject: {
        authorizationSubject: { kind: 'RETAIL' },
        kind: 'PROFILE',
        profileRef: profileRef(
          tenantId,
          purchasingSubject.profileResourceId,
          'commerce.customer-context.retail-customer-profile',
        ),
      },
    } as const);
  }
  if (Option.isNone(counterpartyProfile)) {
    return Option.none();
  }
  return Option.some({
    actor,
    subject: {
      authorizationSubject: {
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId: purchasingSubject.counterpartyResourceId,
          resourceType: 'party.registry.counterparty',
          tenantId,
        },
        kind: 'COUNTERPARTY',
      },
      kind: 'PROFILE',
      profileRef: profileRef(
        tenantId,
        counterpartyProfile.value,
        'commerce.customer-context.counterparty-purchasing-profile',
      ),
    },
  } as const);
};

/** The owner's statement of the subject's authority: the Guest session's revision, or the holder's ACTIVE profile record. */
const subjectAuthorityOf = Effect.fn('PurchasePurposePurchasingContext.subjectAuthority')(function* subjectAuthorityOf(
  facts: PurchasePurposeHolderFacts,
  verified: PurchasePurposeContextEvidence,
  request: typeof PricingPurchaseContextVerificationRequestSchema.Type,
) {
  const { subject } = request;
  if (subject.kind === 'GUEST') {
    return verified.subjectAuthority.kind === 'GUEST'
      ? {
          authority: {
            guestEvidenceAuthorityRef: subject.guestEvidenceRef,
            guestSessionAuthorityRef: subject.guestSessionRef,
            kind: 'GUEST',
            subject,
            subjectAuthorityRevisionRef: String(verified.subjectAuthority.revision),
          },
        }
      : mismatch;
  }
  const { scope } = verified;
  const { holder } = scope;
  if (holder.kind !== 'PRINCIPAL') {
    return mismatch;
  }
  const authority = yield* Effect.result(
    profileSubjectAuthority(facts.rightsOf(holder.principalId), holder.principalId, subject, {
      sellingLegalEntityId: scope.sellingLegalEntityId,
      tenantId: scope.tenantId,
    }),
  );
  if (Result.isFailure(authority)) {
    return unavailable;
  }
  return Option.match(authority.success, {
    onNone: () => notAuthorized,
    onSome: (stated) => ({ authority: stated }),
  });
});

/**
 * The Purchasing Context of a context this owner has just verified. Anything that cannot be stated from the holder's
 * own current records is a refusal, and an owner fact that cannot be read is an outage: neither is ever replaced.
 */
export const purchasingContextOfVerifiedPurchase = Effect.fn('PurchasePurposePurchasingContext.of')(
  function* purchasingContextOfVerifiedPurchase(input: {
    readonly contextRef: string;
    readonly facts: PurchasePurposeHolderFacts;
    readonly operationTime?: string | undefined;
    readonly verified: PurchasePurposeContextEvidence;
  }): Effect.fn.Return<PurchasePurposePurchasingContextResponse> {
    const { contextRef, facts, verified } = input;
    const { currentness, scope } = verified;
    const operationTime = input.operationTime ?? currentness.evaluatedAt;
    const at = epochOf(operationTime);
    if (at < epochOf(currentness.validFrom) || at >= epochOf(currentness.validTo)) {
      return notAuthorized;
    }
    const { holder } = scope;
    const ownerRef = purchasePurposeOwnerRefOf(contextRef);
    const { tenantId } = scope;
    const profileId = yield* counterpartyProfileOf(facts, holder);
    if (profileId === 'UNAVAILABLE') {
      return unavailable;
    }
    const stated = statementOf(holder, tenantId, profileId);
    if (Option.isNone(stated)) {
      return notAuthorized;
    }
    const request = yield* Schema.decodeUnknownEffect(PricingPurchaseContextVerificationRequestSchema)({
      actor: stated.value.actor,
      operationTime,
      purchasingContext: {
        channelId: scope.channelId,
        contextRef: ownerRef,
        contextRevision: PURCHASE_PURPOSE_CONTEXT_REVISION,
        marketId: scope.marketId,
        sellingLegalEntityId: scope.sellingLegalEntityId,
      },
      subject: stated.value.subject,
      tenantId,
    }).pipe(Effect.option);
    if (Option.isNone(request)) {
      return mismatch;
    }
    const subjectAuthority = yield* subjectAuthorityOf(facts, verified, request.value);
    if ('outcome' in subjectAuthority) {
      return subjectAuthority;
    }
    const answer = decodeResponse({
      evidence: {
        currentness: {
          evaluatedAt: operationTime,
          observedAt: currentness.evaluatedAt,
          validFrom: currentness.validFrom,
          validTo: currentness.validTo,
        },
        ownerRef,
        ownerRevisionRef: PURCHASE_PURPOSE_CONTEXT_REVISION,
        subjectAuthority: subjectAuthority.authority,
        verificationRef: `${ownerRef}:${verified.operation}:${verified.candidateDigest}`,
        verifiedScope: {
          channelId: scope.channelId,
          legalEntityId: scope.sellingLegalEntityId,
          marketId: scope.marketId,
          tenantId,
        },
      },
      outcome: 'PURCHASE_CONTEXT_VERIFIED',
      request: request.value,
    });
    return Option.isSome(answer) ? answer.value : mismatch;
  },
);
