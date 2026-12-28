/**
 * The evidence of a candidate-bound Commerce Quantity Resolution (E29 #1950): the answer is bound to the candidate, and
 * what it was decided from (the request and the Catalog lines) is kept, so that the Cart can have the same decision made
 * again at its use from the owner's own, Current rules. Catalog's lines are Catalog's facts and are not asked again here.
 */
import type {
  QuantityEvidence,
  QuantityEvidenceOutcome,
} from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import type { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { Effect, Match, Option, Schema } from 'effect';

import { CurrentCommerceQuantityCatalogLineSchema } from '../../shared/domain/commerce-quantity-catalog-port.ts';
import type { CurrentCommerceQuantityCatalogLine } from '../../shared/domain/commerce-quantity-catalog-port.ts';
import type { CommerceQuantityPolicyPortService } from '../../shared/domain/commerce-quantity-policy-port.ts';
import {
  CommerceQuantityResolutionRequestSchema,
  resolveCommerceQuantity,
} from '../../shared/domain/commerce-quantity-resolution.ts';
import type { CommerceQuantityResolutionOutcome } from '../../shared/domain/commerce-quantity-resolution.ts';
import type { CommerceQuantityResolutionRequest } from '../../shared/apis/commerce-quantity-resolution.ts';
import type { PurchaseCandidateBinding } from '../../shared/domain/purchase-candidate-binding.ts';
import type { CandidateEvidenceStore } from '../persistence/purchase-candidate-evidence-persistence.ts';
import { candidateHolderOf } from './purchase-candidate-binding.ts';
import type { PurchaseCandidateSubject } from './purchase-candidate-binding.ts';
import { issueCandidateEvidence, outcomeDigestOf, undecidable } from './purchase-candidate-evidence.service.ts';
import type { RedecidedEvidence } from './purchase-candidate-evidence.service.ts';

const BasisSchema = Schema.Struct({
  catalogLines: Schema.Array(CurrentCommerceQuantityCatalogLineSchema),
  request: CommerceQuantityResolutionRequestSchema,
});

const encodeBasis = Schema.encodeEffect(Schema.toCodecJson(BasisSchema));
const decodeBasis = Schema.decodeUnknownEffect(Schema.toCodecJson(BasisSchema));
type OwnerCompletenessEvidence = typeof OwnerVerifiableSetCompletenessEvidenceSchema.Encoded;

/** The observation time of an owner's completeness evidence, which is never part of what the rules decided. */
const withoutObservation = <Evidence extends Pick<OwnerCompletenessEvidence, 'observedAt'>>({
  observedAt: _observedAt,
  ...stable
}: Evidence) => stable;

/** What the rules decided, without when it was observed: the winning rules and envelopes and the owners' revisions. */
const decisionOf = (outcome: CommerceQuantityResolutionOutcome) =>
  Match.value(outcome).pipe(
    Match.tag(
      'COMMERCE_QUANTITY_PERMITTED',
      ({ _tag, assignmentCompleteness, lines, observedAt: _observedAt, ruleCompleteness }) => ({
        _tag,
        assignmentCompleteness: withoutObservation(assignmentCompleteness),
        lines: lines.map(({ catalogCompleteness, ...line }) => ({
          ...line,
          catalogCompleteness: withoutObservation(catalogCompleteness),
        })),
        ruleCompleteness: withoutObservation(ruleCompleteness),
      }),
    ),
    Match.orElse((other) => other),
  );

/** The answers a Cart can rest on: a permission and a refusal of the rules. The rest is an owner that decided nothing. */
const bindsAnswer = (outcome: CommerceQuantityResolutionOutcome): boolean =>
  Match.value(outcome).pipe(
    Match.tag('COMMERCE_QUANTITY_PERMITTED', 'COMMERCE_QUANTITY_REJECTED', () => true),
    Match.orElse(() => false),
  );

/**
 * What the rules decided, as the wire states it to the Cart: a permission with the normalized quantity of each group of
 * lines, or the refusal with the owner's reason. An owner that decided nothing states nothing: it has no outcome.
 */
export const quantityOutcomeOf = (outcome: CommerceQuantityResolutionOutcome): Option.Option<QuantityEvidenceOutcome> =>
  Match.value(outcome).pipe(
    Match.tag('COMMERCE_QUANTITY_PERMITTED', ({ lines }) => ({
      _tag: 'PERMITTED' as const,
      lines: lines.map(({ lineIds, normalizedQuantity }) => ({ normalizedQuantity, occurrences: lineIds })),
    })),
    Match.tag('COMMERCE_QUANTITY_REJECTED', ({ actualQuantity, limit, lineIds, reason }) => ({
      _tag: 'REFUSED' as const,
      actualQuantity,
      limit,
      occurrences: lineIds,
      reason,
    })),
    Match.option,
  );

/** The resolved answer with the evidence bound to its candidate; any other answer stays as it is. */
export const withQuantityEvidence = (
  outcome: CommerceQuantityResolutionOutcome,
  evidence: QuantityEvidence,
): CommerceQuantityResolutionOutcome =>
  Match.value(outcome).pipe(
    Match.tag('COMMERCE_QUANTITY_PERMITTED', 'COMMERCE_QUANTITY_REJECTED', (bound) => ({ ...bound, evidence })),
    Match.orElse((other) => other),
  );

export const candidateSubjectOf = (subject: CommerceQuantityResolutionRequest['subject']): PurchaseCandidateSubject => {
  if (subject.kind === 'GUEST') {
    return { kind: 'GUEST' };
  }
  return subject.kind === 'RETAIL'
    ? { kind: 'RETAIL', profileResourceId: subject.profileRef.resourceId }
    : { kind: 'COUNTERPARTY', profileResourceId: subject.profileRef.resourceId };
};

export const issueQuantityEvidence = Effect.fn('QuantityCandidateEvidence.issue')(function* issue(facts: {
  readonly binding: PurchaseCandidateBinding;
  readonly catalogLines: readonly CurrentCommerceQuantityCatalogLine[];
  readonly outcome: CommerceQuantityResolutionOutcome;
  readonly principalId: string;
  readonly request: CommerceQuantityResolutionRequest;
  readonly store: CandidateEvidenceStore;
}): Effect.fn.Return<Option.Option<QuantityEvidence>> {
  const { binding, outcome, principalId, request } = facts;
  if (!bindsAnswer(outcome)) {
    return Option.none();
  }
  const { purchasingContext } = request;
  const holder = candidateHolderOf(
    {
      binding,
      channelId: purchasingContext.channelId,
      marketId: purchasingContext.commerceMarketId,
      sellingLegalEntityId: purchasingContext.sellingLegalEntityId,
      storefrontId: purchasingContext.storefrontId,
      subject: candidateSubjectOf(request.subject),
      tenantId: purchasingContext.tenantId,
    },
    principalId,
  );
  const basis = yield* encodeBasis({ catalogLines: facts.catalogLines, request }).pipe(Effect.option);
  if (holder === undefined || Option.isNone(basis)) {
    return Option.none();
  }
  const issued = yield* issueCandidateEvidence(facts.store, {
    basis: basis.value,
    candidateDigest: binding.candidateDigest,
    contextRef: binding.contextRef,
    holder,
    kind: 'QUANTITY',
    operation: binding.operation ?? 'PREPARE',
    outcomeDigest: outcomeDigestOf(decisionOf(outcome)),
    storefrontId: purchasingContext.storefrontId,
  });
  return issued.pipe(
    Option.map(({ candidateDigest, evidenceRef, operation, validUntil }) => ({
      candidateDigest,
      evidenceRef,
      operation,
      validUntil,
    })),
  );
});

/**
 * The same decision, made again now: the stored request over the stored Catalog lines and the Current policy. It fails
 * when the policy cannot be read; the digest it answers differs when a rule, an assignment or its completeness changed.
 */
export const redecideQuantity = Effect.fn('QuantityCandidateEvidence.redecide')(function* redecide(
  basis: Schema.Json,
  readPolicy: CommerceQuantityPolicyPortService['readCurrent'],
  at: CommerceQuantityResolutionRequest['at'],
) {
  const [stored, current] = yield* Effect.all([decodeBasis(basis), readPolicy(at)], { concurrency: 2 });
  const outcome = resolveCommerceQuantity({
    catalogLines: stored.catalogLines,
    policy: current,
    request: { ...stored.request, at },
  });
  return {
    digest: outcomeDigestOf(decisionOf(outcome)),
    outcome: quantityOutcomeOf(outcome),
  } satisfies RedecidedEvidence<'QUANTITY'>;
}, Effect.mapError(undecidable));
