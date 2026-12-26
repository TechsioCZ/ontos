import { Effect, Schema } from 'effect';
import type { DateTime } from 'effect';

import {
  AssortmentDependencyFailureError,
  AssortmentRetryExhaustedError,
} from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentCatalogSelection,
  AssortmentDecisionEvidence,
  AssortmentPurchaseRequest,
} from '../../shared/domain/decision-contracts.ts';
import { revalidateAssortmentAttempt } from '../../shared/domain/final-revalidation.ts';
import type { AssortmentOwnerFailure } from '../../shared/domain/ports/owner-evidence.ts';
import type { AssortmentPersistedDecisionEvidence } from './decision-evidence.repository.ts';
import {
  cannotVerify,
  confirmSelection,
  establishSubject,
  queriesFor,
  revalidationEvidence,
  revalidationRequests,
} from './purchase-decision-source.ts';
import type { PurchaseEnvironment } from './purchase-decision-source.ts';

/** The purchasing subject of an issued decision, as Assortment names it: by references only, never a customer's data. */
export type AssortmentCartDecisionSubject =
  | { readonly guestEvidenceRef: string; readonly kind: 'GUEST' }
  | { readonly kind: 'RETAIL_PROFILE'; readonly profileRef: string }
  | { readonly counterpartyRef: string; readonly kind: 'COUNTERPARTY' };

/**
 * What Assortment itself states about a PURCHASE decision evidence it issued: for whom (subject), for which exact
 * Selection, for which purpose, with what outcome, and whether every proof the decision rests on still holds now. It
 * carries no quantity and no context of a Cart: Assortment decides the eligibility of a Selection, not an amount.
 * `CURRENT` is stated only when all proofs were re-asked and held; a decision whose foreign proofs (membership,
 * classification, Selection, subject) cannot be asked is not an answer at all but a failed read.
 */
export interface AssortmentCartDecisionAnswer {
  readonly currentness: 'CURRENT' | 'STALE';
  readonly decidedAt: DateTime.Utc;
  readonly evidenceRef: string;
  readonly outcome: 'ELIGIBLE' | 'INELIGIBLE';
  readonly purpose: 'PURCHASE';
  readonly selection: AssortmentCatalogSelection;
  readonly sourceRevisionRefs: readonly string[];
  readonly subject: AssortmentCartDecisionSubject;
}

const subjectOf = (request: AssortmentPurchaseRequest): AssortmentCartDecisionSubject => {
  const { subject } = request;
  if (subject.kind === 'GUEST_PURCHASE_CONTEXT') {
    return { guestEvidenceRef: subject.guestEvidence.evidenceRef.resourceId, kind: 'GUEST' };
  }
  return subject.subject.kind === 'RETAIL_CUSTOMER_PROFILE'
    ? { kind: 'RETAIL_PROFILE', profileRef: subject.subject.profileRef.resourceId }
    : { counterpartyRef: subject.subject.counterpartyRef.resourceId, kind: 'COUNTERPARTY' };
};

const key = ({
  moduleId,
  resourceId,
  resourceType,
}: {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
}) => `${moduleId}/${resourceType}/${resourceId}`;

/** The proofs the decision rests on, named: every set and fact proof its evidence carries. */
const sourceRevisionRefs = (evidence: AssortmentDecisionEvidence): readonly string[] => [
  ...new Set([
    ...evidence.setCompleteness.map(({ proof }) => key(proof.evidenceRef)),
    ...evidence.factCurrentness.map(({ proof }) => key(proof.evidenceRef)),
  ]),
];

/**
 * Verifies a stored PURCHASE decision evidence by re-asking, now, every proof it rests on: Assortment's own decision
 * sets (Bindings, Rule Revisions, Boundaries) are re-read in this transaction; every other owner's proof (Selection,
 * subject, membership, classification) is asked of that owner through the owner-evidence port. Whatever cannot be asked
 * fails the read: with the fail-closed default port no evidence is ever stated CURRENT.
 */
export const verifyPurchaseDecisionEvidence = Effect.fn('AssortmentPurchaseEvidence.verify')(
  function* verifyPurchaseDecisionEvidence(
    evidenceId: string,
    stored: AssortmentPersistedDecisionEvidence,
  ): Effect.fn.Return<AssortmentCartDecisionAnswer, AssortmentOwnerFailure, PurchaseEnvironment> {
    const { evidence, outcome, request } = stored;
    if (request.decisionPurpose !== 'PURCHASE') {
      return yield* Effect.fail(cannotVerify());
    }
    const { constituent } = request;
    const { tenantId } = request.trustedContext;
    yield* establishSubject(request.subject, tenantId);
    yield* confirmSelection(constituent.catalogSelection, tenantId);
    const queries = yield* queriesFor(request, constituent);
    const ownerEvidence = yield* revalidationEvidence(queries);
    const result = yield* revalidateAssortmentAttempt({
      buildAttempt: () =>
        Effect.succeed({
          decision: { evidence, outcome },
          ...revalidationRequests(request, constituent.catalogSelection.productRef, evidence),
        }),
      maxAttempts: 1,
      ownerEvidence,
    }).pipe(Effect.mapError(cannotVerify));
    const refs = sourceRevisionRefs(evidence);
    if (refs.length === 0) {
      return yield* Effect.fail(cannotVerify());
    }
    // A changed proof is a stale decision; a proof that could not be asked is no answer.
    if (
      result.kind === 'INDETERMINATE' &&
      result.decision.outcome === 'INDETERMINATE' &&
      !Schema.is(AssortmentRetryExhaustedError)(result.decision.failure)
    ) {
      const { failure } = result.decision;
      return yield* Effect.fail(Schema.is(AssortmentDependencyFailureError)(failure) ? failure : cannotVerify());
    }
    return {
      currentness: result.kind === 'PUBLISHED' ? 'CURRENT' : 'STALE',
      decidedAt: request.trustedContext.operationTime,
      evidenceRef: evidenceId,
      outcome,
      purpose: 'PURCHASE',
      selection: constituent.catalogSelection,
      sourceRevisionRefs: refs,
      subject: subjectOf(request),
    };
  },
);
