/**
 * The evidence of a candidate-bound Payment Terms Resolution, identified and Guest (E29 #1960): the resolved term is
 * bound to the candidate, and the request with the Payment Term Catalog definitions it was resolved over is kept, so that
 * the Cart can have the same decision made again at its use from the owner's own Current entitlements, preferences and
 * policy. The Catalog's definitions are the Catalog's facts and are not asked again here.
 */
import type {
  PaymentTermsEvidence,
  PaymentTermsEvidenceOutcome,
} from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import { CurrentPaymentTermsResponseSchema } from '@app/payment-term-catalog-contracts/current-payment-terms';
import type { CurrentPaymentTermsResponse } from '@app/payment-term-catalog-contracts/current-payment-terms';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import { Effect, Match, Option, Result, Schema } from 'effect';

import { GuestPaymentTermsResolutionRequestSchema } from '../../shared/apis/guest-payment-terms-resolution.ts';
import type { GuestPaymentTermsResolutionRequest } from '../../shared/apis/guest-payment-terms-resolution.ts';
import { PaymentTermsResolutionRequestSchema } from '../../shared/apis/payment-terms-resolution.ts';
import type { PaymentTermsResolutionRequest } from '../../shared/apis/payment-terms-resolution.ts';
import { PaymentTermsResolutionOutcomeSchema, resolveGuestPaymentTerms } from '../../shared/domain/payment-terms.ts';
import type { PaymentTermsPolicyResolution, PaymentTermsResolutionOutcome } from '../../shared/domain/payment-terms.ts';
import type { PaymentTermsDependencyUnavailable } from '../../shared/domain/payment-term-errors.ts';
import type { PurchaseCandidateBinding } from '../../shared/domain/purchase-candidate-binding.ts';
import type { CandidateEvidenceStore } from '../persistence/purchase-candidate-evidence-persistence.ts';
import { resolvePaymentTermsFromSnapshot } from '../persistence/payment-term-persistence.ts';
import type { PaymentTermsResolutionSnapshotReader } from '../persistence/payment-term-persistence.ts';
import { candidateHolderOf } from './purchase-candidate-binding.ts';
import type { PurchaseCandidatePort } from './purchase-candidate-binding.ts';
import { issueCandidateEvidence, outcomeDigestOf, undecidable } from './purchase-candidate-evidence.service.ts';
import type { RedecidedEvidence } from './purchase-candidate-evidence.service.ts';

type PaymentTermDefinition = CurrentPaymentTermsResponse['current'][number];

const DefinitionsSchema = CurrentPaymentTermsResponseSchema.fields.current;
const BasisSchema = Schema.Union([
  Schema.Struct({
    definitions: DefinitionsSchema,
    request: PaymentTermsResolutionRequestSchema,
    variant: Schema.Literal('IDENTIFIED'),
  }),
  Schema.Struct({
    definitions: DefinitionsSchema,
    request: GuestPaymentTermsResolutionRequestSchema,
    variant: Schema.Literal('GUEST'),
  }),
]);

const encodeBasis = Schema.encodeEffect(Schema.toCodecJson(BasisSchema));
const decodeBasis = Schema.decodeUnknownEffect(Schema.toCodecJson(BasisSchema));
/** What the owner decided, without when it was resolved: the term, where it came from and the revisions. */
const decisionOf = (outcome: PaymentTermsResolutionOutcome) =>
  Match.value(outcome).pipe(
    Match.tag(
      'EXPLICIT_CHOICE',
      'PREFERRED_ENTITLEMENT',
      'POLICY_FALLBACK',
      ({ resolvedAt: _resolvedAt, ...decisive }) => decisive,
    ),
    Match.orElse((other) => other),
  );

/** The term the owner resolved, as the wire states it to the Cart; an owner that resolved none states nothing. */
const paymentTermsOutcomeOf = (outcome: PaymentTermsResolutionOutcome): Option.Option<PaymentTermsEvidenceOutcome> =>
  Match.value(outcome).pipe(
    Match.tag('EXPLICIT_CHOICE', 'PREFERRED_ENTITLEMENT', 'POLICY_FALLBACK', ({ definition }) => ({
      _tag: 'PERMITTED' as const,
      paymentTermRef: definition.paymentTermRef,
    })),
    Match.option,
  );

/** The answers a Cart can rest on: a resolved term. The rest is an owner that decided no term. */
const isResolved = (outcome: PaymentTermsResolutionOutcome): boolean =>
  Match.value(outcome).pipe(
    Match.tag('EXPLICIT_CHOICE', 'PREFERRED_ENTITLEMENT', 'POLICY_FALLBACK', () => true),
    Match.orElse(() => false),
  );

/** The resolved answer with the evidence bound to its candidate; any other answer stays as it is. */
const withEvidence = (outcome: PaymentTermsResolutionOutcome, candidateEvidence: PaymentTermsEvidence) =>
  Match.value(outcome).pipe(
    Match.tag('EXPLICIT_CHOICE', 'PREFERRED_ENTITLEMENT', 'POLICY_FALLBACK', (resolved) => ({
      ...resolved,
      candidateEvidence,
    })),
    Match.orElse((other) => other),
  );

/** The holder the candidate verification named, from the same facts it was verified with. */
type CandidateHolderInput = Parameters<PurchaseCandidatePort['verify']>[0];

export type PaymentTermsEvidenceRequest =
  | { readonly request: GuestPaymentTermsResolutionRequest; readonly variant: 'GUEST' }
  | { readonly request: PaymentTermsResolutionRequest; readonly variant: 'IDENTIFIED' };

export const issuePaymentTermsEvidence = Effect.fn('PaymentTermsCandidateEvidence.issue')(function* issue(facts: {
  readonly binding: PurchaseCandidateBinding;
  readonly candidate: CandidateHolderInput;
  readonly definitions: readonly PaymentTermDefinition[];
  readonly outcome: PaymentTermsResolutionOutcome;
  readonly principalId: string;
  readonly request: PaymentTermsEvidenceRequest;
  readonly store: CandidateEvidenceStore;
}): Effect.fn.Return<Option.Option<PaymentTermsEvidence>> {
  const { binding, candidate, outcome } = facts;
  if (!isResolved(outcome)) {
    return Option.none();
  }
  const holder = candidateHolderOf(candidate, facts.principalId);
  const { request } = facts;
  const stored =
    request.variant === 'GUEST'
      ? { definitions: facts.definitions, request: request.request, variant: 'GUEST' as const }
      : { definitions: facts.definitions, request: request.request, variant: 'IDENTIFIED' as const };
  const basis = yield* encodeBasis(stored).pipe(Effect.option);
  if (holder === undefined || Option.isNone(basis)) {
    return Option.none();
  }
  const issued = yield* issueCandidateEvidence(facts.store, {
    basis: basis.value,
    candidateDigest: binding.candidateDigest,
    contextRef: binding.contextRef,
    holder,
    kind: 'PAYMENT_TERMS',
    operation: binding.operation ?? 'PREPARE',
    outcomeDigest: outcomeDigestOf(decisionOf(outcome)),
    storefrontId: candidate.storefrontId,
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

/** The Guest resolution over a policy and the definitions it named: one function for the Read and for its verification. */
export const guestPaymentTermsOutcome = (
  input: GuestPaymentTermsResolutionRequest,
  currentAt: string,
  policy: Extract<PaymentTermsPolicyResolution, { readonly policyRevision: string }>,
  definitions: Parameters<typeof resolveGuestPaymentTerms>[0]['definitions'],
) => {
  const resolutionInput = {
    at: currentAt,
    definitions,
    eligiblePaymentTermRefs: policy.eligiblePaymentTermRefs,
    policyExplicitlyPermittedRefs: policy.explicitlyPermittedPaymentTermRefs,
    policyFallbackRefs: policy.fallbackPaymentTermRefs,
    policyRevision: policy.policyRevision,
    policySource: policy.policySource,
    purchasingContextRevision: input.purchasingContext.contextRevision,
  };
  return input.explicitChoice === undefined
    ? resolveGuestPaymentTerms(resolutionInput)
    : resolveGuestPaymentTerms({ ...resolutionInput, explicitChoice: input.explicitChoice });
};

/** The same decision, made again now: the stored request over the stored definitions and the Current owner facts. */
export const redecidePaymentTerms = Effect.fn('PaymentTermsCandidateEvidence.redecide')(function* redecide(
  basis: Schema.Json,
  readSnapshot: PaymentTermsResolutionSnapshotReader,
  resolveGuestPolicy: (
    input: GuestPaymentTermsResolutionRequest,
  ) => Effect.Effect<PaymentTermsPolicyResolution, PaymentTermsDependencyUnavailable>,
  at: string,
) {
  const stored = yield* decodeBasis(basis);
  if (stored.variant === 'IDENTIFIED') {
    const input = { ...stored.request, at };
    const read = yield* readSnapshot(input);
    const outcome = Result.isFailure(read)
      ? read.failure
      : resolvePaymentTermsFromSnapshot(input, read.success, stored.definitions);
    return {
      digest: outcomeDigestOf(decisionOf(outcome)),
      outcome: paymentTermsOutcomeOf(outcome),
    } satisfies RedecidedEvidence<'PAYMENT_TERMS'>;
  }
  const input = { ...stored.request, at };
  const policy = yield* resolveGuestPolicy(input);
  const outcome = Schema.is(PaymentTermsResolutionOutcomeSchema)(policy)
    ? policy
    : guestPaymentTermsOutcome(input, at, policy, stored.definitions);
  return {
    digest: outcomeDigestOf(decisionOf(outcome)),
    outcome: paymentTermsOutcomeOf(outcome),
  } satisfies RedecidedEvidence<'PAYMENT_TERMS'>;
}, Effect.mapError(undecidable));

/**
 * The answer of one resolution, with the evidence bound to its candidate when it is candidate-bound and resolved a term.
 * The binding is stored in one owner transaction of this execution; a binding that cannot be stored leaves the answer
 * unbound and nothing is stated as verifiable.
 */
export const withPaymentTermsEvidence = Effect.fn('PaymentTermsCandidateEvidence.bind')(function* bind<
  Services extends { readonly evidence?: CandidateEvidenceStore },
>(facts: {
  readonly candidate: CandidateHolderInput | undefined;
  readonly definitions: readonly PaymentTermDefinition[];
  readonly outcome: PaymentTermsResolutionOutcome;
  readonly principalId: string;
  readonly request: PaymentTermsEvidenceRequest;
  readonly transaction: TransactionCapability<Services>;
}): Effect.fn.Return<PaymentTermsResolutionOutcome> {
  const { candidate, outcome } = facts;
  if (candidate === undefined || !isResolved(outcome)) {
    return outcome;
  }
  const bound = yield* facts
    .transaction((services) =>
      services.evidence === undefined
        ? Effect.succeed(Option.none<PaymentTermsEvidence>())
        : issuePaymentTermsEvidence({
            binding: candidate.binding,
            candidate,
            definitions: facts.definitions,
            outcome,
            principalId: facts.principalId,
            request: facts.request,
            store: services.evidence,
          }),
    )
    .pipe(Effect.orElseSucceed(() => Option.none<PaymentTermsEvidence>()));
  return Option.match(bound, {
    onNone: () => outcome,
    onSome: (candidateEvidence) => withEvidence(outcome, candidateEvidence),
  });
});
