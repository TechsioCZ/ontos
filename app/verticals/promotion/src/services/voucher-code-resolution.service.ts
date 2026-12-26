/**
 * Promotion's first-hop answer to "which Voucher is this code, for this exact target?" (#1957, #894, ADR-0041).
 *
 * The customer's authority is the purchase-purpose context the Commerce Storefront API holds: Customer Context verifies it
 * from its own facts and Promotion takes the holder only from that verification, never from its request Principal. The
 * answer reads owner state and writes nothing: no Voucher usage is reserved, consumed or counted, so a refresh or a repeat
 * resolves the same identity again (#1168).
 *
 * Existence is not disclosed: a malformed code, an unknown code, a disabled Voucher and a Voucher whose Promotion is not
 * usable now are one class. Whether the resolved Voucher then wins on priority, applies or has a basis is decided with the
 * whole candidate by Pricing with Promotion, never here.
 */
import { readVerifiedGatewayActor } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { PurchasePurposeScopeSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  PurchasePurposeContextEvidence,
  PurchasePurposeContextOutcome,
  PurchasePurposeContextRequest,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  ResolveVoucherCodeRequest,
  ResolveVoucherCodeResponse,
} from '@app/promotion-contracts/resolve-voucher-code';
import { DateTime, Effect, Match, Option, Result, Schema } from 'effect';

import type { PromotionLifecycleRecord } from './lifecycle.service.ts';
import type { VoucherChoiceRecordUnavailable } from './voucher-choice-admission.service.ts';
import { resolveVoucherChoice } from './voucher.service.ts';
import type { VoucherOwnerPort, VoucherRequestedTarget, VoucherResolutionError } from './voucher.service.ts';
import type { VoucherTenantRecord } from '../../shared/resources/voucher.ts';

/** Customer Context could not answer: a retryable absence, never a verdict on the context. */
export class VoucherContextVerifierUnavailable extends Schema.TaggedError<VoucherContextVerifierUnavailable>()(
  'VoucherContextVerifierUnavailable',
  { cause: Schema.optionalKey(Schema.Unknown), reason: Schema.String },
) {}

export interface VoucherOwnerState {
  readonly at: DateTime.Utc;
  readonly promotions: readonly PromotionLifecycleRecord[];
  readonly vouchers: readonly VoucherTenantRecord['voucher'][];
}

export interface VoucherCodeResolutionPorts<LoadError> {
  /** Whether this signed-in holder's own first hop admitted exactly this candidate and context here. A Guest is never asked. */
  readonly isAdmitted: (key: {
    readonly candidateDigest: string;
    readonly contextRef: string;
    readonly principalId: string;
  }) => Effect.Effect<boolean, VoucherChoiceRecordUnavailable>;
  readonly loadOwnerState: Effect.Effect<VoucherOwnerState, LoadError>;
  readonly scope: OperationalScope;
  readonly verifyContext: (
    claim: PurchasePurposeContextRequest,
    contextRef: string,
  ) => Effect.Effect<PurchasePurposeContextOutcome, VoucherContextVerifierUnavailable>;
}

const sameScope = Schema.toEquivalence(PurchasePurposeScopeSchema);

/**
 * Whether the claim is the Storefront workload's to make (E29, ADR-0041): the Storefront is the trusted one and the
 * subject is the managed storefront client, relayed by the Commerce Storefront API. For a signed-in customer the claim
 * alone is not enough: that customer's own first hop must have admitted the candidate here (see the admission check
 * below). A customer's own session is refused before the context is read.
 */
export const isStorefrontWorkloadFirstHop = (claim: PurchasePurposeContextRequest, scope: OperationalScope) =>
  claim.scope.storefrontId === scope.trustedStorefrontId &&
  readVerifiedGatewayActor(scope)?.appId === 'commerce-storefront-api' &&
  scope.authMethod === 'api_key' &&
  scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID;

export const inTrustedScope = (claim: PurchasePurposeContextRequest, scope: OperationalScope) =>
  claim.scope.tenantId === scope.tenantId && claim.scope.sellingLegalEntityId === scope.legalEntityId;

const evidenceIsCurrent = (
  evidence: PurchasePurposeContextEvidence,
  claim: PurchasePurposeContextRequest,
  at: DateTime.Utc,
) =>
  evidence.candidateDigest === claim.candidateDigest &&
  evidence.operation === claim.operation &&
  evidence.purpose === claim.purpose &&
  sameScope(evidence.scope, claim.scope) &&
  DateTime.toEpochMillis(at) >= DateTime.toEpochMillis(DateTime.makeUnsafe(evidence.currentness.validFrom)) &&
  DateTime.toEpochMillis(at) < DateTime.toEpochMillis(DateTime.makeUnsafe(evidence.currentness.validTo));

/** The evidence of exactly the claim, current at `at`, or why the context is not this use's authority. */
export const currentEvidence = (
  outcome: PurchasePurposeContextOutcome,
  claim: PurchasePurposeContextRequest,
  at: DateTime.Utc,
): Result.Result<PurchasePurposeContextEvidence, 'MISMATCH' | 'NOT_AUTHORIZED' | 'UNAVAILABLE'> =>
  Match.value(outcome).pipe(
    Match.tag('PURCHASE_CONTEXT_MISMATCH', () => Result.fail('MISMATCH' as const)),
    Match.tag('PURCHASE_CONTEXT_NOT_AUTHORIZED', () => Result.fail('NOT_AUTHORIZED' as const)),
    Match.tag('PURCHASE_CONTEXT_UNAVAILABLE', () => Result.fail('UNAVAILABLE' as const)),
    Match.tag('PURCHASE_CONTEXT_VERIFIED', ({ evidence }) =>
      evidenceIsCurrent(evidence, claim, at) ? Result.succeed(evidence) : Result.fail('MISMATCH' as const),
    ),
    Match.exhaustive,
  );

const requestedTarget = (target: ResolveVoucherCodeRequest['target']): VoucherRequestedTarget =>
  target.kind === 'PRODUCT' ? { kind: 'PRODUCT', occurrence: target.occurrence } : { kind: target.kind };

const resolvedTarget = (target: ResolveVoucherCodeRequest['target']) =>
  target.kind === 'PRODUCT'
    ? ({ kind: 'PRODUCT', occurrenceId: target.occurrence.occurrenceId } as const)
    : ({ kind: target.kind } as const);

const voucherPortOf = (state: VoucherOwnerState, tenantId: string): VoucherOwnerPort => ({
  findPromotion: (tenant, id) =>
    Effect.succeed(
      tenant === tenantId
        ? Option.map(
            Option.fromUndefinedOr(state.promotions.find((promotion) => promotion.promotionId === id)),
            (promotion) => ({ promotion, tenantId: tenant }),
          )
        : Option.none(),
    ),
  findVoucher: (tenant, code) =>
    Effect.succeed(
      tenant === tenantId
        ? Option.map(
            Option.fromUndefinedOr(state.vouchers.find((voucher) => voucher.normalizedCode === code)),
            (voucher) => ({ tenantId: tenant, voucher }),
          )
        : Option.none(),
    ),
});

const answerFor = (failure: VoucherResolutionError) =>
  Match.value(failure.code).pipe(
    Match.when('INELIGIBLE_CONTEXT', () => 'NOT_APPLICABLE_TO_TARGET' as const),
    Match.when('OWNER_UNAVAILABLE', () => 'UNAVAILABLE' as const),
    Match.when('OWNER_UNVERIFIABLE', () => 'UNAVAILABLE' as const),
    // A malformed code, an unknown one, a disabled Voucher and an inactive Promotion are indistinguishable by design.
    Match.orElse(() => 'INVALID_CODE' as const),
  );

export const resolveVoucherCode = Effect.fn('PromotionVoucherCode.resolve')(function* resolve<LoadError>(
  input: ResolveVoucherCodeRequest,
  ports: VoucherCodeResolutionPorts<LoadError>,
): Effect.fn.Return<ResolveVoucherCodeResponse, LoadError> {
  const { claim, contextRef, target, voucherCode } = input;
  const { candidateDigest } = claim;
  if (!isStorefrontWorkloadFirstHop(claim, ports.scope)) {
    return { candidateDigest, reason: 'ACTOR_MISMATCH', status: 'REJECTED' };
  }
  if (!inTrustedScope(claim, ports.scope)) {
    return { candidateDigest, reason: 'CONTEXT_MISMATCH', status: 'REJECTED' };
  }
  const state = yield* ports.loadOwnerState;
  const outcome = yield* ports.verifyContext(claim, contextRef).pipe(Effect.option);
  if (Option.isNone(outcome)) {
    return { candidateDigest, reason: 'CONTEXT_OWNER_UNAVAILABLE', retryable: true, status: 'UNAVAILABLE' };
  }
  const evidence = currentEvidence(outcome.value, claim, state.at);
  if (Result.isFailure(evidence)) {
    return Match.value(evidence.failure).pipe(
      Match.when('UNAVAILABLE', () => ({
        candidateDigest,
        reason: 'CONTEXT_OWNER_UNAVAILABLE' as const,
        retryable: true as const,
        status: 'UNAVAILABLE' as const,
      })),
      Match.when('NOT_AUTHORIZED', () => ({
        candidateDigest,
        reason: 'CONTEXT_NOT_AUTHORIZED' as const,
        status: 'REJECTED' as const,
      })),
      Match.when('MISMATCH', () => ({
        candidateDigest,
        reason: 'CONTEXT_MISMATCH' as const,
        status: 'REJECTED' as const,
      })),
      Match.exhaustive,
    );
  }
  // A signed-in holder is resolved for only after that customer's own session admitted this candidate and context here
  // (E29 Q2, ADR-0041): the workload finds the facts, it never stands in for the customer. A Guest is unchanged.
  const { subjectAuthority } = evidence.success;
  if (subjectAuthority.kind === 'PROFILE') {
    const admitted = yield* ports
      .isAdmitted({ candidateDigest, contextRef, principalId: subjectAuthority.principalId })
      .pipe(Effect.result);
    if (Result.isFailure(admitted)) {
      return { candidateDigest, reason: 'CONTEXT_OWNER_UNAVAILABLE', retryable: true, status: 'UNAVAILABLE' };
    }
    if (!admitted.success) {
      return { candidateDigest, reason: 'ACTOR_MISMATCH', status: 'REJECTED' };
    }
  }
  // The commercial scope is the verified context's, never one the caller wrote beside it.
  const { channelId, marketId, sellingLegalEntityId, tenantId } = evidence.success.scope;
  const resolved = yield* resolveVoucherChoice(
    voucherPortOf(state, tenantId),
    {
      at: state.at,
      commercialScope: { channelId, marketId, sellingLegalEntityId },
      target: requestedTarget(target),
      tenantId,
    },
    voucherCode,
  ).pipe(Effect.result);
  if (Result.isFailure(resolved)) {
    const answer = answerFor(resolved.failure);
    return answer === 'UNAVAILABLE'
      ? { candidateDigest, reason: 'PROMOTION_UNVERIFIABLE', retryable: true, status: 'UNAVAILABLE' }
      : { candidateDigest, status: answer };
  }
  return {
    candidateDigest,
    resolvedAt: state.at,
    status: 'RESOLVED',
    target: resolvedTarget(target),
    voucherRef: {
      moduleId: 'commerce.promotion',
      resourceId: resolved.success.voucher.voucherId,
      resourceType: 'commerce.promotion.voucher',
      tenantId,
    },
  };
});
