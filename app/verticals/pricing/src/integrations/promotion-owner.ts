/**
 * Pricing's one outgoing Promotion call: replay an issued merchandise proof at the owner's published
 * verify Read. Pricing states its own basis and relays the owner request unchanged.
 */
import type { OperationalScope } from '@app/core-runtime';
import { comparePricingExactDecimals } from '@app/pricing-contracts/domain/exact-decimal';
import { PricingCommercialScopeSchema } from '@app/pricing-contracts/pricing-decision';
import type { PricingDecision } from '@app/pricing-contracts/pricing-decision';
import type { VerifiedPromotionApplicationSet } from '@app/pricing-contracts/domain/promotion-application-set';
import type { PricingPromotionReplay } from '@app/pricing-contracts/domain/promotion-composition';
import { VerifyPromotionProofRequestSchema } from '@app/promotion-contracts/verify-promotion-proof';
import type { VerifyPromotionProofRequest } from '@app/promotion-contracts/verify-promotion-proof';
import { executeVerifyPromotionProofWithAuthorization } from '@app/promotion-contracts/verify-promotion-proof/client';
import { Effect, Predicate, Redacted, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import {
  PricingPromotionOwnerEvidenceChanged,
  PricingPromotionUnavailable,
  unverifiablePricingPromotion,
} from '../services/promotion-application.service.ts';
import type { PricingPromotionOwnerPort } from '../services/promotion-application.service.ts';
import { acquireOwnerGatewayConnection } from './owner-gateway-connection.ts';
import type { OwnerGatewayConnectionAcquire } from './owner-gateway-connection.ts';

type VerifyClientEffect = ReturnType<typeof executeVerifyPromotionProofWithAuthorization>;
type VerifyClientFailure = VerifyClientEffect extends Effect.Effect<unknown, infer Failure, unknown> ? Failure : never;

export type PromotionVerifyExecutor = (
  payload: VerifyPromotionProofRequest,
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: { readonly baseUrl: URL; readonly compositionRevision: string },
) => Effect.Effect<VerifiedPromotionApplicationSet, VerifyClientFailure>;

export const executeAuthorizedPromotionVerify: PromotionVerifyExecutor = (
  payload,
  credential,
  requestCorrelation,
  options,
) => executeVerifyPromotionProofWithAuthorization(payload, Redacted.value(credential), requestCorrelation, options);

export interface PricingPromotionOwnerEnvironment {
  readonly compositionRevision: string;
  readonly requestCorrelation: string;
  readonly scope: OperationalScope;
}

const withCause = <Failure extends object>(failure: Failure, cause: unknown): Failure =>
  cause === undefined ? failure : Object.defineProperty(failure, 'cause', { configurable: true, value: cause });

const unavailable = (reason: string, cause?: unknown) =>
  withCause(new PricingPromotionUnavailable({ reason, retryable: true }), cause);

const mapOwnerFailure = (cause: VerifyClientFailure) => {
  const status = Predicate.hasProperty(cause, 'status') ? cause.status : undefined;
  if (status === 409) {
    return withCause(
      new PricingPromotionOwnerEvidenceChanged({
        reason: 'Promotion no longer holds the presented proof as Current',
        retryable: true,
      }),
      cause,
    );
  }
  return status === 422
    ? unverifiablePricingPromotion('Promotion rejected the presented proof for this purchase', cause)
    : unavailable('Promotion proof verification is unavailable', cause);
};

const sameCommercialScope = Schema.toEquivalence(PricingCommercialScopeSchema);

/** The owner request must describe the very candidate Pricing is pricing, line for line. */
const requestBindsDecision = (
  { purchase }: VerifyPromotionProofRequest['request'],
  decision: PricingDecision,
): boolean => {
  const occurrences = new Map(purchase.occurrences.map((occurrence) => [occurrence.occurrenceId, occurrence]));
  return (
    purchase.tenantId === decision.tenantId &&
    purchase.currencyCode === decision.currencyCode &&
    sameCommercialScope(purchase.commercialScope, decision.commercialScope) &&
    purchase.purchasingContext.contextRef === decision.purchasingContext.contextRef &&
    purchase.purchasingContext.contextRevision === decision.purchasingContext.contextRevision &&
    purchase.occurrences.length === decision.lines.length &&
    decision.lines.every(({ catalog, occurrenceId }) => {
      const occurrence = occurrences.get(occurrenceId);
      return (
        occurrence !== undefined &&
        occurrence.selection.productRef.resourceId === catalog.selection.productRef.resourceId &&
        occurrence.selection.variantRef.resourceId === catalog.selection.variantRef.resourceId &&
        comparePricingExactDecimals(occurrence.quantity.amount, catalog.quantity.resulting) === 0 &&
        occurrence.quantity.unitRef.resourceId === catalog.unitRef.resourceId
      );
    })
  );
};

export const makePricingPromotionReplay = (dependencies: {
  readonly acquire: OwnerGatewayConnectionAcquire;
  readonly environment: PricingPromotionOwnerEnvironment;
  readonly execute: PromotionVerifyExecutor;
}): PricingPromotionOwnerPort['replay'] =>
  Effect.fn('PricingPromotionOwner.replay')(function* replay(material: PricingPromotionReplay, decision) {
    const { environment } = dependencies;
    if (decision.tenantId !== environment.scope.tenantId) {
      return yield* unverifiablePricingPromotion('The Promotion proof is outside the trusted Tenant');
    }
    const payload = yield* Schema.decodeUnknownEffect(VerifyPromotionProofRequestSchema)({
      handle: { proofId: material.proofId, tenantId: decision.tenantId },
      pricingBasis: material.pricingBasis,
      request: material.ownerRequest,
    }).pipe(
      Effect.mapError((cause) =>
        unverifiablePricingPromotion('The retained Promotion owner request is invalid', cause),
      ),
    );
    if (
      payload.request.purchase.purchaseRef !== material.pricingBasis.purchaseRef ||
      !requestBindsDecision(payload.request, decision)
    ) {
      return yield* unverifiablePricingPromotion('The Promotion proof was issued for another purchase');
    }
    const { baseUrl, credential } = yield* dependencies
      .acquire({
        audience: 'promotion',
        compositionRevision: environment.compositionRevision,
        legalEntityScope: 'subject',
        requestCorrelation: environment.requestCorrelation,
        scope: environment.scope,
      })
      .pipe(Effect.mapError((cause) => unavailable('Promotion owner credential is unavailable', cause)));
    return yield* dependencies
      .execute(payload, credential, environment.requestCorrelation, {
        baseUrl,
        compositionRevision: environment.compositionRevision,
      })
      .pipe(Effect.mapError(mapOwnerFailure));
  });

export const pricingPromotionReplayFor = (
  environment: PricingPromotionOwnerEnvironment,
  crypto: SecureRandom.SecureRandom['Service'],
): PricingPromotionOwnerPort['replay'] =>
  makePricingPromotionReplay({
    acquire: (input) => acquireOwnerGatewayConnection(input, crypto),
    environment,
    execute: executeAuthorizedPromotionVerify,
  });
