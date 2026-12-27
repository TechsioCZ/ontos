import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';
import type { DateTime } from 'effect';

import {
  AssortmentCommitmentConfirmationInvalid,
  AssortmentCommitmentConfirmationScopeMismatch,
  AssortmentCommitmentConfirmationUnavailable,
} from '../../shared/domain/commitment-confirmation.ts';
import type { AssortmentCommitmentConfirmationPayload } from '../../shared/domain/commitment-confirmation.ts';
import {
  AssortmentCandidateSchema,
  AssortmentPurchaseConstituentSchema,
  AssortmentPurchaseRequestSchema,
} from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentOwnerResourceRef,
  AssortmentPurchaseRequest,
  AssortmentTrustedCommerceContext,
} from '../../shared/domain/decision-contracts.ts';
import type { AssortmentOwnerEvidencePort, AssortmentOwnerFailure } from '../../shared/domain/ports/owner-evidence.ts';
import type { AssortmentCommitmentConfirmationEvaluationPort } from './assortment-commitment-confirmation.service.ts';
import {
  assortmentDecisionEvidenceRepositoryForScope,
  assortmentPurchaseSourceContextForTransaction,
} from './decision-evidence.repository.ts';
import type { AssortmentPersistedDecisionEvidence } from './decision-evidence.repository.ts';
import { verifyPurchaseDecisionEvidence } from './purchase-evidence-verification.ts';
import { decideAssortmentPurchaseNow } from './purchase-decision-source.ts';
import type { AssortmentPurchaseSourceContext } from './purchase-decision-source.ts';

const candidateEquivalence = Schema.toEquivalence(AssortmentCandidateSchema);
const sameCandidates = Schema.toEquivalence(Schema.Array(AssortmentCandidateSchema));
const constituentEquivalence = Schema.toEquivalence(AssortmentPurchaseConstituentSchema);
const decodeRequest = Schema.decodeUnknownEffect(Schema.toType(AssortmentPurchaseRequestSchema));

/**
 * What the issuer's evaluation reads: the Decision Evidence Assortment itself recorded, in this execution's scope, and
 * the environment of the PURCHASE source (Assortment's own decision sets and every other owner's evidence).
 */
export interface AssortmentCommitmentConfirmationEvaluationSources {
  readonly environment: AssortmentPurchaseSourceContext;
  readonly resolveDecisionEvidence: (
    reference: AssortmentOwnerResourceRef,
  ) => Effect.Effect<AssortmentPersistedDecisionEvidence, AssortmentOwnerFailure>;
}

const withCause = <Failure extends object>(failure: Failure, cause: unknown): Failure =>
  cause === undefined ? failure : Object.defineProperty(failure, 'cause', { configurable: true, value: cause });

const unavailable = (reason: string, cause?: unknown) =>
  withCause(
    new AssortmentCommitmentConfirmationUnavailable({ code: 'assortment_confirmation_unavailable', reason }),
    cause,
  );

const invalid = (reason: string, cause?: unknown) =>
  withCause(new AssortmentCommitmentConfirmationInvalid({ code: 'assortment_confirmation_invalid', reason }), cause);

const scopeMismatch = (reason: string) =>
  new AssortmentCommitmentConfirmationScopeMismatch({ code: 'assortment_confirmation_scope_mismatch', reason });

const contextInScope = (context: AssortmentTrustedCommerceContext, scope: OperationalScope): boolean =>
  scope.legalEntityId !== undefined &&
  context.tenantId === scope.tenantId &&
  context.sellingLegalEntityRef.tenantId === scope.tenantId &&
  context.sellingLegalEntityRef.resourceId === scope.legalEntityId;

/** The recorded PURCHASE request asked again, unchanged except for the instant it is asked at. */
const currentRequest = (request: AssortmentPurchaseRequest, now: DateTime.Utc) =>
  decodeRequest({ ...request, trustedContext: { ...request.trustedContext, operationTime: now } }).pipe(
    Effect.mapError((cause) => invalid('The recorded PURCHASE request cannot be asked again', cause)),
  );

/**
 * The recorded positive decision the payload names, checked against the payload before anything is asked again: it
 * must be Assortment's own PURCHASE decision in this tenant and legal entity, for exactly the payload's constituent, and
 * the selected Candidate must be one of the Candidates that decision rests on. A recorded denial is never confirmed.
 */
const recordedPositiveRequest = Effect.fn('AssortmentCommitmentConfirmationEvaluation.recorded')(function* recorded(
  sources: AssortmentCommitmentConfirmationEvaluationSources,
  payload: AssortmentCommitmentConfirmationPayload,
  scope: OperationalScope,
) {
  if (payload.decisionEvidenceRef.sourceRevision !== undefined) {
    return yield* invalid('Assortment Decision Evidence is referenced without a source revision');
  }
  const stored = yield* sources
    .resolveDecisionEvidence(payload.decisionEvidenceRef.evidenceRef)
    .pipe(Effect.mapError((cause) => unavailable('The referenced Assortment Decision Evidence is unavailable', cause)));
  const { evidence, outcome, request } = stored;
  if (request.decisionPurpose !== 'PURCHASE') {
    return yield* invalid('The referenced Decision Evidence is not a PURCHASE decision');
  }
  if (!contextInScope(request.trustedContext, scope)) {
    return yield* scopeMismatch('The referenced Decision Evidence belongs to another tenant or legal entity');
  }
  if (!constituentEquivalence(request.constituent, payload.constituent)) {
    return yield* scopeMismatch('The referenced Decision Evidence decides another constituent');
  }
  if (outcome !== 'ELIGIBLE') {
    return yield* invalid('The referenced Decision Evidence is not a positive PURCHASE decision');
  }
  if (!(evidence.candidates ?? []).some((candidate) => candidateEquivalence(candidate, payload.candidate))) {
    return yield* invalid('The selected Candidate is not a Candidate of the referenced Decision Evidence');
  }
  return { request, stored };
});

/**
 * Production evaluation of the Commitment Confirmation issuer. It decides the recorded PURCHASE question again at the
 * issuance instant through the same source that decides every Assortment PURCHASE: the subject and the Selection are
 * asked of their owners, Assortment's own Boundary and ordinary Candidate sets are read now, a Set is decided from its
 * pinned composition with every required component, and every proof is revalidated before it is published.
 *
 * Only a Current ELIGIBLE outcome for exactly the payload's constituent is returned. A known denial is invalid; any
 * owner that cannot answer, and any decision that is not established, is unavailable. Nothing is stated from the
 * recorded decision alone.
 */
export const makeAssortmentCommitmentConfirmationEvaluation = (
  sources: AssortmentCommitmentConfirmationEvaluationSources,
): AssortmentCommitmentConfirmationEvaluationPort => ({
  evaluate: Effect.fn('AssortmentCommitmentConfirmationEvaluation.evaluate')(function* evaluate(payload, scope, now) {
    const recorded = yield* recordedPositiveRequest(sources, payload, scope);
    const request = yield* currentRequest(recorded.request, now);
    const decided = yield* decideAssortmentPurchaseNow(request).pipe(
      Effect.provideContext(sources.environment),
      Effect.mapError((cause) => unavailable('A Current Assortment PURCHASE proof cannot be established', cause)),
    );
    const { outcome } = decided.owned.decision;
    if (outcome === 'INELIGIBLE') {
      return yield* invalid('The Current Assortment PURCHASE decision is INELIGIBLE');
    }
    if (outcome !== 'ELIGIBLE' || Option.isNone(decided.accepted)) {
      return yield* unavailable('The Current Assortment PURCHASE decision is not established');
    }
    const decidedConstituent = decided.owned.constituents.find(({ constituent }) =>
      constituentEquivalence(constituent, payload.constituent),
    );
    const ordinary = decided.ordinaryInputs.find(({ constituent }) =>
      constituentEquivalence(constituent, payload.constituent),
    );
    if (decidedConstituent?.decision.outcome !== 'ELIGIBLE' || ordinary === undefined) {
      return yield* unavailable('The Current decision has no ordinary ELIGIBLE path for this constituent');
    }
    if (
      !sameCandidates(recorded.stored.evidence.candidates ?? [], decidedConstituent.decision.evidence.candidates ?? [])
    ) {
      return yield* invalid('The participating Candidate set changed since the recorded PURCHASE decision');
    }
    const source = yield* verifyPurchaseDecisionEvidence(
      payload.decisionEvidenceRef.evidenceRef.resourceId,
      recorded.stored,
    ).pipe(
      Effect.provideContext(sources.environment),
      Effect.mapError((cause) => unavailable('The recorded PURCHASE proofs cannot be revalidated', cause)),
    );
    if (source.currentness !== 'CURRENT') {
      return yield* invalid('The recorded PURCHASE proofs are stale');
    }
    return {
      attemptEvidence: decided.accepted.value,
      attemptRef: payload.attemptRef,
      candidate: payload.candidate,
      constituent: payload.constituent,
      decisionEvidenceRef: payload.decisionEvidenceRef,
      ordinaryInput: ordinary.ordinaryInput,
      prospectivePurchaseMeaningRef: payload.prospectivePurchaseMeaningRef,
    };
  }),
});

/**
 * The production evaluation of one Action transaction: the Decision Evidence this owner recorded in the trusted tenant
 * and legal entity, Assortment's own decision sets read in this transaction and the owner evidence given. This Action
 * declares no owner calls, so without a supplied port the other owners are the fail-closed default and the subject and
 * the Selection cannot be established: nothing is confirmed.
 */
export const assortmentCommitmentConfirmationEvaluationForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  ownerEvidence?: AssortmentOwnerEvidencePort,
): AssortmentCommitmentConfirmationEvaluationPort =>
  makeAssortmentCommitmentConfirmationEvaluation({
    environment: assortmentPurchaseSourceContextForTransaction(transaction, ownerEvidence),
    resolveDecisionEvidence: assortmentDecisionEvidenceRepositoryForScope(transaction, scope).resolve,
  });
