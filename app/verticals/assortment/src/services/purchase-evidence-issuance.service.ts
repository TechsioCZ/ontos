import { readVerifiedGatewayActor, trustedNow } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import type { TransactionAborted } from '@app/core-runtime/sdk';
import { DateTime, Effect, Option, Result, Schema } from 'effect';

import { AssortmentOwnerResourceRefSchema } from '../../shared/domain/decision-contracts.ts';
import type { AssortmentDecisionRequest } from '../../shared/domain/decision-contracts.ts';
import type { PurchasePurposeScope } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { AssortmentPurchaseEvaluationRequestSchema } from '../../shared/domain/ports/decision-evaluation.ts';
import {
  PURCHASE_EVIDENCE_REF_PREFIX,
  PurchaseEvidenceVerifyResponseSchema,
} from '@app/assortment-contracts/purchase-evidence-wire';
import type {
  AssortmentPurchaseEvidenceIssuedTo,
  AssortmentPurchaseEvidenceSubject,
  IssuePurchaseEligibilityRequest,
  IssuePurchaseEligibilityResponse,
  VerifyPurchaseEvidenceRequest,
  VerifyPurchaseEvidenceResponse,
} from '@app/assortment-contracts/purchase-evidence-wire';
import {
  assortmentDecisionEvaluationForScope,
  assortmentDecisionEvidenceReferenceForScope,
  assortmentPurchaseEvidenceAnswerForScope,
} from './decision-evidence.repository.ts';
import { assortmentMeaningFingerprint } from './policy-administration.service.ts';
import {
  assortmentSubjectOfScope,
  evidenceSubjectOfScope,
  purchaseContextOwnerEvidencePortOf,
  purchaseContextRef,
  verifiedEvidenceOf,
} from './purchase-context-owner-evidence.ts';
import type { PurchaseContextVerifier } from './purchase-context-owner-evidence.ts';
import {
  PurchaseEvidenceBindingSchema,
  findPurchaseEvidenceBinding,
  insertPurchaseEvidenceBinding,
} from './purchase-evidence-binding.repository.ts';
import type { PurchaseEvidenceBinding } from './purchase-evidence-binding.repository.ts';
import { isPurchaseAdmitted } from './purchase-admission.service.ts';
import { mergeObservations, observeForeignOwners, snapshotOwnerEvidencePort } from './purchase-owner-snapshot.ts';
import type { ForeignOwnerReaders } from './purchase-owner-snapshot.ts';

/** The one transaction of an execution: its executor and trusted scope. */
export interface PurchaseEvidenceTransaction {
  readonly scope: OperationalScope;
  readonly transaction: ScopedTransactionExecutor;
}

/** The services of one owner transaction: the executor and the trusted scope, nothing else. */
export const purchaseEvidenceServicesForTransaction: ReadServiceFactory<PurchaseEvidenceTransaction> = (
  transaction,
  scope,
) => Effect.succeed({ scope, transaction });

/**
 * What one execution has: its transactions, which never overlap a call to another owner (a declared call dies inside
 * one), the foreign owners' readers and Customer Context's verification of a purchase-purpose context.
 */
export interface PurchaseEvidencePorts {
  readonly inTransaction: <A, E>(
    body: (services: PurchaseEvidenceTransaction) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | TransactionAborted>;
  readonly readers: ForeignOwnerReaders;
  readonly scope: OperationalScope;
  readonly verifyContext: PurchaseContextVerifier;
}

const INDETERMINATE = { status: 'INDETERMINATE' } as const;
const UNAVAILABLE = { status: 'UNAVAILABLE' } as const;

const decodeBinding = Schema.decodeUnknownEffect(Schema.toType(PurchaseEvidenceBindingSchema));
const decodeEvaluation = Schema.decodeUnknownEffect(AssortmentPurchaseEvaluationRequestSchema);
const decodeRef = Schema.decodeUnknownEffect(AssortmentOwnerResourceRefSchema);
const decodeVerified = Schema.decodeUnknownOption(Schema.toType(PurchaseEvidenceVerifyResponseSchema));

const contextDigest = (contextRef: string) => assortmentMeaningFingerprint({ contextRef });

const inScope = (
  claimScope: { readonly sellingLegalEntityId: string; readonly tenantId: string },
  scope: OperationalScope,
) => claimScope.tenantId === scope.tenantId && claimScope.sellingLegalEntityId === scope.legalEntityId;

const readScope = (scope: OperationalScope) => {
  const trusted = { correlationId: scope.correlationId, principalId: scope.principalId, tenantId: scope.tenantId };
  return scope.legalEntityId === undefined ? trusted : { ...trusted, legalEntityId: scope.legalEntityId };
};

const subjectRefOf = (subject: AssortmentPurchaseEvidenceSubject): string => {
  if (subject.kind === 'GUEST') {
    return subject.guestEvidenceRef;
  }
  return subject.kind === 'RETAIL_PROFILE' ? subject.profileRef : subject.counterpartyRef;
};

/** Whom the first hop issues to: the Principal the context names, or the Guest's continuity evidence. */
const issuedToOf = (scope: PurchasePurposeScope): AssortmentPurchaseEvidenceIssuedTo => {
  const { holder } = scope;
  return holder.kind === 'GUEST'
    ? { guestEvidenceRef: holder.continuity.guestEvidenceRef, kind: 'GUEST' }
    : { kind: 'PRINCIPAL', principalId: holder.principalId };
};
const issuedToRefOf = (issuedTo: AssortmentPurchaseEvidenceIssuedTo): string =>
  issuedTo.kind === 'GUEST' ? issuedTo.guestEvidenceRef : issuedTo.principalId;

/**
 * Whether the claim is the Storefront workload's to make (E29 D2): the Storefront is the trusted one and the subject is
 * the managed storefront client, relayed by the Commerce Storefront API, for a Guest and for a signed-in customer alike.
 * The holder is whoever the verified context names, never the Principal of the request, so a customer's own session is
 * refused here, before the context is read.
 */
const matchesOperation = (claimScope: PurchasePurposeScope, scope: OperationalScope) =>
  claimScope.storefrontId === scope.trustedStorefrontId &&
  readVerifiedGatewayActor(scope)?.appId === 'commerce-storefront-api' &&
  scope.authMethod === 'api_key' &&
  scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID;

const bindingIdOf = (evidenceRef: string) => evidenceRef.slice(PURCHASE_EVIDENCE_REF_PREFIX.length);

/** The context a verifier stated, or the answer that refuses the use of it. */
const verifiedContext = Effect.fn('AssortmentPurchaseEvidence.verifiedContext')(function* verifiedContext(
  ports: PurchaseEvidencePorts,
  request: Pick<IssuePurchaseEligibilityRequest, 'claim' | 'contextRef'>,
) {
  const outcome = yield* ports.verifyContext(request.claim, request.contextRef).pipe(Effect.option);
  if (Option.isNone(outcome)) {
    return Result.fail<IssuePurchaseEligibilityResponse>(UNAVAILABLE);
  }
  const verified = verifiedEvidenceOf(outcome.value, request.claim);
  if (Result.isSuccess(verified)) {
    return Result.succeed(verified.success);
  }
  if (verified.failure === 'UNAVAILABLE') {
    return Result.fail<IssuePurchaseEligibilityResponse>(UNAVAILABLE);
  }
  return Result.fail<IssuePurchaseEligibilityResponse>({
    reason: verified.failure === 'MISMATCH' ? 'CONTEXT_MISMATCH' : 'CONTEXT_NOT_AUTHORIZED',
    status: 'REJECTED',
  });
});

interface Decided {
  readonly bindingId: string;
  readonly outcome: 'ELIGIBLE' | 'INELIGIBLE';
}

/** Everything a decision rests on that is asked of other owners, observed twice, and the request it answers. */
const prepareDecision = Effect.fn('AssortmentPurchaseEvidence.prepare')(function* prepareDecision(
  input: IssuePurchaseEligibilityRequest,
  ports: PurchaseEvidencePorts,
  verified: { readonly evidence: Parameters<typeof purchaseContextOwnerEvidencePortOf>[0]['evidence'] },
  operationTime: DateTime.Utc,
) {
  const { evidence } = verified;
  const subject = yield* assortmentSubjectOfScope(evidence.scope);
  const targets = { composition: input.setComposition, operationTime, selection: input.selection, subject };
  // The second observation is asked after the first on purpose: it is what the first is revalidated against.
  const [first, second] = yield* Effect.all(
    [observeForeignOwners(ports.readers, targets), observeForeignOwners(ports.readers, targets)],
    { concurrency: 1 },
  );
  const { base, trustedContextRef } = yield* Effect.all(
    {
      base: purchaseContextOwnerEvidencePortOf({ evidence, foreign: {}, operationTime }),
      trustedContextRef: purchaseContextRef(evidence),
    },
    { concurrency: 1 },
  );
  const request = {
    constituent: { catalogSelection: input.selection, role: 'TOP_LEVEL' },
    decisionPurpose: 'PURCHASE',
  };
  const evaluation = yield* decodeEvaluation(
    input.setComposition === undefined
      ? { ...request, subject, trustedContextRef }
      : { ...request, setComposition: input.setComposition, subject, trustedContextRef },
  );
  return { evaluation, port: snapshotOwnerEvidencePort(first, second, base) };
});

/**
 * Assortment's PURCHASE decision of one exact Selection for a purchasing context Customer Context verified, issued to
 * that candidate. A context that is not verified for exactly this claim is refused; a decision that cannot be made is
 * INDETERMINATE, never a default allow; ELIGIBLE and INELIGIBLE are recorded and bound to the candidate digest.
 *
 * The owners are observed twice before the decision transaction: the first observation is what the decision rests on, the
 * second is what its final revalidation compares it with.
 */
export const issuePurchaseEligibility = Effect.fn('AssortmentPurchaseEvidence.issue')(function* issue(
  input: IssuePurchaseEligibilityRequest,
  ports: PurchaseEvidencePorts,
): Effect.fn.Return<IssuePurchaseEligibilityResponse> {
  if (!inScope(input.claim.scope, ports.scope) || !matchesOperation(input.claim.scope, ports.scope)) {
    return { reason: 'CONTEXT_MISMATCH', status: 'REJECTED' };
  }
  const verified = yield* verifiedContext(ports, input);
  if (Result.isFailure(verified)) {
    return verified.failure;
  }
  const evidence = verified.success;
  const { holder } = evidence.scope;
  if (holder.kind === 'PRINCIPAL') {
    // A signed-in customer's candidate is decided only after that customer's own fresh session admitted it here (Q2).
    const { principalId } = holder;
    const admitted = yield* ports
      .inTransaction((services) =>
        isPurchaseAdmitted(services.transaction, ports.scope, {
          candidateDigest: evidence.candidateDigest,
          contextRef: input.contextRef,
          principalId,
        }),
      )
      .pipe(Effect.option);
    if (Option.isNone(admitted)) {
      return UNAVAILABLE;
    }
    if (!admitted.value) {
      return { reason: 'CONTEXT_MISMATCH', status: 'REJECTED' };
    }
  }
  const clock = yield* trustedNow.pipe(Effect.option);
  if (Option.isNone(clock)) {
    return UNAVAILABLE;
  }
  const operationTime = clock.value;
  const prepared = yield* prepareDecision(input, ports, { evidence }, operationTime).pipe(Effect.option);
  if (Option.isNone(prepared)) {
    return INDETERMINATE;
  }
  const issuedSubject = evidenceSubjectOfScope(evidence.scope);
  const issuedTo = issuedToOf(evidence.scope);
  const validUntil = DateTime.makeUnsafe(evidence.currentness.validTo);
  const issued = yield* ports
    .inTransaction(
      Effect.fn('AssortmentPurchaseEvidence.decide')(function* decide({ scope, transaction }) {
        const result = yield* assortmentDecisionEvaluationForScope(
          transaction,
          scope,
          prepared.value.port,
        ).evaluatePurchase(prepared.value.evaluation, readScope(scope));
        const consumer = result.consumerEvidence;
        if (consumer === undefined || consumer.composedOutcome === 'INDETERMINATE') {
          return Option.none<Decided>();
        }
        // The top-level constituent is named by its role, never by its position in the answer. A Set whose own decision
        // is undecided but one of whose components is refused is INELIGIBLE (the owner's conjunction); its first refusal
        // is then the decision the binding names, and the Selection it is issued for is kept on the binding itself.
        let top: string | undefined;
        const components: string[] = [];
        const refused: string[] = [];
        for (const item of consumer.evaluatedConstituents) {
          if (item.outcome === 'INDETERMINATE') {
            continue;
          }
          const { resourceId } = item.decisionEvidence.evidenceRef;
          if (item.constituent.role === 'TOP_LEVEL') {
            top = resourceId;
          } else {
            components.push(resourceId);
            if (item.outcome === 'INELIGIBLE') {
              refused.push(resourceId);
            }
          }
        }
        const [firstRefusal] = refused;
        const decisive = top ?? (consumer.composedOutcome === 'INELIGIBLE' ? firstRefusal : undefined);
        if (decisive === undefined) {
          return Option.none<Decided>();
        }
        const binding = yield* decodeBinding({
          candidateDigest: evidence.candidateDigest,
          componentEvidenceIds: components.filter((id) => id !== decisive),
          contextDigest: contextDigest(input.contextRef),
          decisionEvidenceId: decisive,
          issuedAt: operationTime,
          issuedToKind: issuedTo.kind,
          issuedToRef: issuedToRefOf(issuedTo),
          operation: evidence.operation,
          outcome: consumer.composedOutcome,
          selection: input.selection,
          subjectKind: issuedSubject.kind,
          subjectRef: subjectRefOf(issuedSubject),
          validUntil,
        });
        const bindingId = yield* insertPurchaseEvidenceBinding(transaction, scope, binding);
        return Option.some<Decided>({ bindingId, outcome: consumer.composedOutcome });
      }),
    )
    .pipe(Effect.option);
  if (Option.isNone(issued) || Option.isNone(issued.value)) {
    return INDETERMINATE;
  }
  return {
    candidateDigest: evidence.candidateDigest,
    evidenceRef: `${PURCHASE_EVIDENCE_REF_PREFIX}${issued.value.value.bindingId}`,
    outcome: issued.value.value.outcome,
    purpose: 'PURCHASE',
    status: 'ANSWERED',
    validUntil,
  };
});

interface Loaded {
  readonly binding: PurchaseEvidenceBinding;
  readonly stored: readonly { readonly request: AssortmentDecisionRequest }[];
}

/** The binding and every decision it names, read in one transaction; nothing for a reference this owner did not issue. */
const loadBinding = Effect.fn('AssortmentPurchaseEvidence.load')(function* loadBinding(
  ports: PurchaseEvidencePorts,
  evidenceRef: string,
) {
  return yield* ports.inTransaction(
    Effect.fn('AssortmentPurchaseEvidence.read')(function* read({ scope, transaction }) {
      const found = yield* findPurchaseEvidenceBinding(transaction, scope, bindingIdOf(evidenceRef));
      if (Option.isNone(found)) {
        return Option.none<Loaded>();
      }
      const resolve = assortmentDecisionEvidenceReferenceForScope(transaction, scope);
      const stored = yield* Effect.forEach(
        [found.value.decisionEvidenceId, ...found.value.componentEvidenceIds],
        (id) =>
          decodeRef({
            moduleId: 'commerce.assortment',
            resourceId: id,
            resourceType: 'commerce.assortment.decision-evidence',
            tenantId: scope.tenantId,
          }).pipe(Effect.orDie, Effect.flatMap(resolve)),
        { concurrency: 1 },
      );
      return Option.some<Loaded>({ binding: found.value, stored });
    }),
  );
});

/** Why a binding is not the use being verified: another candidate, operation or subject. */
const sameIssuedTo = (issuedTo: AssortmentPurchaseEvidenceIssuedTo, binding: PurchaseEvidenceBinding) =>
  binding.issuedToKind === issuedTo.kind && binding.issuedToRef === issuedToRefOf(issuedTo);

const bindingMismatch = (
  binding: PurchaseEvidenceBinding,
  input: VerifyPurchaseEvidenceRequest,
  subject: AssortmentPurchaseEvidenceSubject,
  holderScope: PurchasePurposeScope,
): VerifyPurchaseEvidenceResponse | undefined => {
  if (binding.candidateDigest !== input.candidateDigest) {
    return { reason: 'CANDIDATE', status: 'MISMATCH' };
  }
  if (binding.contextDigest !== contextDigest(input.contextRef)) {
    return { reason: 'CONTEXT', status: 'MISMATCH' };
  }
  if (binding.operation !== input.claim.operation) {
    return { reason: 'OPERATION', status: 'MISMATCH' };
  }
  if (!sameIssuedTo(issuedToOf(holderScope), binding)) {
    return { reason: 'SUBJECT', status: 'MISMATCH' };
  }
  return binding.subjectKind === subject.kind && binding.subjectRef === subjectRefOf(subject)
    ? undefined
    : { reason: 'SUBJECT', status: 'MISMATCH' };
};

const composedOutcome = (outcomes: readonly ('ELIGIBLE' | 'INELIGIBLE')[]) => {
  if (outcomes.every((outcome) => outcome === 'ELIGIBLE')) {
    return 'ELIGIBLE';
  }
  return outcomes.includes('INELIGIBLE') ? 'INELIGIBLE' : undefined;
};

/** Every stored decision asked again, now, against one observation of the owners for all of them. */
const answersNow = Effect.fn('AssortmentPurchaseEvidence.answers')(function* answersNow(
  ports: PurchaseEvidencePorts,
  loaded: Loaded,
  verified: { readonly evidence: Parameters<typeof purchaseContextOwnerEvidencePortOf>[0]['evidence'] },
  operationTime: DateTime.Utc,
) {
  const { binding, stored } = loaded;
  const requests = stored.flatMap(({ request }) => (request.decisionPurpose === 'PURCHASE' ? [request] : []));
  if (requests.length === 0 || requests.length !== stored.length) {
    return yield* Effect.fail(UNAVAILABLE);
  }
  // Each stored decision rests on its own Selection, and a Set's components on theirs: all are observed, once.
  const { base, observation } = yield* Effect.all(
    {
      base: purchaseContextOwnerEvidencePortOf({ evidence: verified.evidence, foreign: {}, operationTime }),
      observation: Effect.forEach(
        requests,
        (request) =>
          observeForeignOwners(ports.readers, {
            composition: request.setComposition,
            operationTime,
            selection: request.constituent.catalogSelection,
            subject: request.subject,
          }),
        { concurrency: 1 },
      ).pipe(Effect.map(mergeObservations)),
    },
    { concurrency: 1 },
  );
  const port = snapshotOwnerEvidencePort(observation, observation, base);
  return yield* ports.inTransaction(({ scope, transaction }) =>
    Effect.forEach(
      [binding.decisionEvidenceId, ...binding.componentEvidenceIds],
      (id) => assortmentPurchaseEvidenceAnswerForScope(transaction, scope, port)(id),
      { concurrency: 1 },
    ),
  );
});

/**
 * Verifies an issued reference for a registered workload: it must be this tenant's and legal entity's, bound to exactly
 * this candidate, operation and context subject, within its validity, and every proof its decisions rest on must hold
 * now. What cannot be asked is UNAVAILABLE; it is never stated CURRENT.
 */
export const verifyPurchaseEvidence = Effect.fn('AssortmentPurchaseEvidence.verify')(function* verify(
  input: VerifyPurchaseEvidenceRequest,
  ports: PurchaseEvidencePorts,
): Effect.fn.Return<VerifyPurchaseEvidenceResponse> {
  if (!inScope(input.claim.scope, ports.scope) || input.claim.scope.storefrontId !== ports.scope.trustedStorefrontId) {
    return { reason: 'CONTEXT', status: 'MISMATCH' };
  }
  if (input.claim.candidateDigest !== input.candidateDigest) {
    return { reason: 'CANDIDATE', status: 'MISMATCH' };
  }
  const loaded = yield* loadBinding(ports, input.evidenceRef).pipe(Effect.option);
  if (Option.isNone(loaded)) {
    return UNAVAILABLE;
  }
  if (Option.isNone(loaded.value)) {
    return { reason: 'CANDIDATE', status: 'MISMATCH' };
  }
  const verified = yield* verifiedContext(ports, input);
  if (Result.isFailure(verified)) {
    return verified.failure.status === 'UNAVAILABLE' ? UNAVAILABLE : { reason: 'CONTEXT', status: 'MISMATCH' };
  }
  const { binding } = loaded.value.value;
  const subject = evidenceSubjectOfScope(verified.success.scope);
  const mismatch = bindingMismatch(binding, input, subject, verified.success.scope);
  if (mismatch !== undefined) {
    return mismatch;
  }
  const clock = yield* trustedNow.pipe(Effect.option);
  if (Option.isNone(clock)) {
    return UNAVAILABLE;
  }
  const operationTime = clock.value;
  if (DateTime.isGreaterThanOrEqualTo(operationTime, binding.validUntil)) {
    return { status: 'STALE' };
  }
  const answers = yield* answersNow(ports, loaded.value.value, { evidence: verified.success }, operationTime).pipe(
    Effect.option,
  );
  if (Option.isNone(answers)) {
    return UNAVAILABLE;
  }
  const [top] = answers.value;
  const decided = composedOutcome(answers.value.map((answer) => answer.outcome));
  if (
    top === undefined ||
    answers.value.some(({ currentness }) => currentness === 'STALE') ||
    decided !== binding.outcome
  ) {
    return { status: 'STALE' };
  }
  return decodeVerified({
    candidateDigest: binding.candidateDigest,
    decidedAt: top.decidedAt,
    evidenceRef: input.evidenceRef,
    issuedTo: { ...issuedToOf(verified.success.scope) },
    outcome: binding.outcome,
    purpose: 'PURCHASE',
    selection: binding.selection,
    sourceRevisionRefs: [...new Set(answers.value.flatMap((answer) => answer.sourceRevisionRefs))],
    status: 'CURRENT',
    subject,
    validUntil: binding.validUntil,
  }).pipe(Option.getOrElse((): VerifyPurchaseEvidenceResponse => UNAVAILABLE));
});
