/**
 * The evidence of a candidate-bound Purchase Currency Resolution (E29 #1959): the resolved currency is bound to the
 * candidate, and the request with the Pricing Currency Support it was resolved against is kept, so that the Cart can have
 * the same decision made again at its use from the owner's own Current currency policy. Pricing's support is Pricing's
 * fact and is not asked again here.
 */
import type {
  CurrencyEvidence,
  CurrencyEvidenceOutcome,
} from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import { Effect, Match, Option, Schema } from 'effect';

import type { PurchaseCurrencyResolutionRequest } from '../../shared/apis/purchase-currency-resolution.ts';
import type { PurchaseCurrencyPolicyPortService } from '../../shared/domain/purchase-currency-policy-port.ts';
import {
  PricingCurrencySupportSchema,
  PurchaseCurrencyResolutionFailureSchema,
  resolvePurchaseCurrency,
} from '../../shared/domain/purchase-currency-resolution.ts';
import type {
  PricingCurrencySupport,
  PurchaseCurrencyResolutionOutcome,
} from '../../shared/domain/purchase-currency-resolution.ts';
import { PurchaseCurrencyResolutionRequestSchema } from '../../shared/apis/purchase-currency-resolution.ts';
import type { CandidateEvidenceStore } from '../persistence/purchase-candidate-evidence-persistence.ts';
import { holderOf } from './purchase-currency-purchase-purpose-context.ts';
import { issueCandidateEvidence, outcomeDigestOf, undecidable } from './purchase-candidate-evidence.service.ts';
import type { RedecidedEvidence } from './purchase-candidate-evidence.service.ts';

const BasisSchema = Schema.Struct({
  pricing: PricingCurrencySupportSchema,
  request: PurchaseCurrencyResolutionRequestSchema,
});

/** The one answer a Cart can rest on: a resolved currency. The rest is an owner that decided no currency. */
const isResolved = (outcome: PurchaseCurrencyResolutionOutcome): boolean =>
  Match.value(outcome).pipe(
    Match.tag('PURCHASE_CURRENCY_RESOLVED', () => true),
    Match.orElse(() => false),
  );

/** The currency the policy resolved, as the wire states it to the Cart; an owner that resolved none states nothing. */
const currencyOutcomeOf = (outcome: PurchaseCurrencyResolutionOutcome): Option.Option<CurrencyEvidenceOutcome> =>
  Match.value(outcome).pipe(
    Match.tag('PURCHASE_CURRENCY_RESOLVED', ({ currencyCode }) => ({ _tag: 'PERMITTED' as const, currencyCode })),
    Match.option,
  );

/** The resolved answer with the evidence bound to its candidate; any other answer stays as it is. */
export const withCurrencyEvidence = (
  outcome: PurchaseCurrencyResolutionOutcome,
  candidateEvidence: CurrencyEvidence,
): PurchaseCurrencyResolutionOutcome =>
  Match.value(outcome).pipe(
    Match.tag('PURCHASE_CURRENCY_RESOLVED', (resolved) => ({ ...resolved, candidateEvidence })),
    Match.orElse((other) => other),
  );

const encodeBasis = Schema.encodeEffect(Schema.toCodecJson(BasisSchema));
const decodeBasis = Schema.decodeUnknownEffect(Schema.toCodecJson(BasisSchema));
/** What the policy decided, without when it was observed: the currency, its source and the policy revisions. */
const decisionOf = (outcome: PurchaseCurrencyResolutionOutcome) =>
  Match.value(outcome).pipe(
    Match.tag('PURCHASE_CURRENCY_RESOLVED', ({ _tag, currencyCode, evidence, source }) => ({
      _tag,
      contextRevision: evidence.contextRevision,
      currencyCode,
      policyRevisionIds: evidence.policyRevisionIds,
      source,
    })),
    Match.orElse((other) => other),
  );

export const issueCurrencyEvidence = Effect.fn('CurrencyCandidateEvidence.issue')(function* issue(facts: {
  readonly outcome: PurchaseCurrencyResolutionOutcome;
  readonly pricing: PricingCurrencySupport;
  readonly principalId: string;
  readonly request: PurchaseCurrencyResolutionRequest;
  readonly store: CandidateEvidenceStore;
}): Effect.fn.Return<Option.Option<CurrencyEvidence>> {
  const { outcome, principalId, request } = facts;
  const { candidateDigest } = request.purchasingContext;
  if (!isResolved(outcome) || candidateDigest === undefined) {
    return Option.none();
  }
  const holder = holderOf(request.subject, principalId);
  const basis = yield* encodeBasis({ pricing: facts.pricing, request }).pipe(Effect.option);
  if (holder === undefined || Option.isNone(basis)) {
    return Option.none();
  }
  const issued = yield* issueCandidateEvidence(facts.store, {
    basis: basis.value,
    candidateDigest,
    contextRef: request.contextRevision,
    holder,
    kind: 'CURRENCY',
    operation: request.purchasingContext.candidateOperation ?? 'PREPARE',
    outcomeDigest: outcomeDigestOf(decisionOf(outcome)),
    storefrontId: request.purchasingContext.storefrontId,
  });
  return issued.pipe(
    Option.map(({ candidateDigest: digest, evidenceRef, operation, validUntil }) => ({
      candidateDigest: digest,
      evidenceRef,
      operation,
      validUntil,
    })),
  );
});

/** The same decision, made again now: the stored request over the stored Pricing support and the Current currency policy. */
export const redecideCurrency = Effect.fn('CurrencyCandidateEvidence.redecide')(function* redecide(
  basis: Schema.Json,
  resolvePolicy: PurchaseCurrencyPolicyPortService['resolveCurrent'],
  observedAt: string,
) {
  const stored = yield* decodeBasis(basis);
  const { request } = stored;
  // A policy the owner can no longer decide on is a decision that changed; one it cannot read is an outage.
  const outcome = yield* resolvePolicy({
    context: { contextRevision: request.contextRevision, purchasingContext: request.purchasingContext },
    observedAt,
    subject: request.subject,
  }).pipe(
    Effect.map((policy) =>
      resolvePurchaseCurrency({ policy, pricing: stored.pricing, request: { ...request, requestedAt: observedAt } }),
    ),
    Effect.catchIf(Schema.is(PurchaseCurrencyResolutionFailureSchema), (failure) => Effect.succeed(failure)),
  );
  return {
    digest: outcomeDigestOf(decisionOf(outcome)),
    outcome: currencyOutcomeOf(outcome),
  } satisfies RedecidedEvidence<'CURRENCY'>;
}, Effect.mapError(undecidable));
