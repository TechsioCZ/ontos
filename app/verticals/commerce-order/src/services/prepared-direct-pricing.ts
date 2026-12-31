import { PreparedDirectPricingBindingResponseSchema } from '@app/commerce-order-contracts/prepared-order-pricing-binding';
import type { PreparedOrderPricingBindingRequest } from '@app/commerce-order-contracts/prepared-order-pricing-binding';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { PricingQuotationBindingSchema } from '@app/pricing-contracts/domain/quotation';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { preparedPricingOf } from '../../shared/domain/accepted-pricing.ts';
import { isCommittableAttemptStatus, OrderCommitmentRejected } from '../../shared/domain/order-commitment.ts';
import { acceptanceBundles, commitmentAttempts } from '../db/schema.ts';
import { decodeDirectBundle } from './direct-order-persistence.ts';

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new OrderCommitmentRejected({ code: 'order_commitment_unavailable', reason: 'Prepared pricing is unavailable' }),
    'cause',
    { value: cause },
  );
const missing = () =>
  new OrderCommitmentRejected({ code: 'order_commitment_not_found', reason: 'Prepared pricing was not found' });
const samePurchase = Schema.toEquivalence(PricingQuotationBindingSchema);

export const readPreparedDirectPricing = Effect.fn('Order.readPreparedDirectPricing')(
  function* readPreparedDirectPricingEffect(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    input: PreparedOrderPricingBindingRequest,
  ) {
    const { legalEntityId, tenantId } = scope;
    if (
      legalEntityId === undefined ||
      transaction.scope.tenantId !== tenantId ||
      transaction.scope.legalEntityId !== legalEntityId
    ) {
      return yield* missing();
    }
    const [row] = yield* transaction
      .select({
        buyer: acceptanceBundles.buyerPrincipalId,
        principal: commitmentAttempts.buyerPrincipalId,
        snapshot: acceptanceBundles.snapshot,
        status: commitmentAttempts.status,
        submissionId: commitmentAttempts.submissionId,
      })
      .from(commitmentAttempts)
      .innerJoin(
        acceptanceBundles,
        and(
          eq(acceptanceBundles.tenantId, commitmentAttempts.tenantId),
          eq(acceptanceBundles.legalEntityId, commitmentAttempts.legalEntityId),
          eq(acceptanceBundles.bundleId, commitmentAttempts.bundleId),
          eq(acceptanceBundles.bundleHash, commitmentAttempts.bundleHash),
        ),
      )
      .where(
        and(
          eq(commitmentAttempts.tenantId, tenantId),
          eq(commitmentAttempts.legalEntityId, legalEntityId),
          eq(commitmentAttempts.attemptId, input.attemptRef),
          eq(commitmentAttempts.bundleId, input.decisionBundleRef),
          eq(commitmentAttempts.bundleHash, input.decisionBundleHash),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    if (
      row === undefined ||
      row.submissionId === null ||
      row.buyer !== row.principal ||
      (row.buyer !== null && row.buyer !== scope.principalId) ||
      !isCommittableAttemptStatus(row.status)
    ) {
      return yield* missing();
    }
    const bundle = yield* decodeDirectBundle(row.snapshot, input.decisionBundleHash);
    const frozen = preparedPricingOf(bundle);
    const { purchase } = bundle;
    if (
      frozen === undefined ||
      bundle.bundleVersion !== input.decisionBundleVersion ||
      purchase.submissionId !== row.submissionId ||
      purchase.tenantId !== tenantId ||
      purchase.legalEntityId !== legalEntityId ||
      purchase.buyer.principalId !== row.buyer ||
      !samePurchase(frozen.purchase, input.purchase)
    ) {
      return yield* missing();
    }
    const observedAt = yield* trustedNow.pipe(Effect.mapError(unavailable));
    const validUntil = yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(frozen.validUntil).pipe(
      Effect.mapError(unavailable),
    );
    if (!DateTime.isLessThan(observedAt, validUntil)) {
      return yield* missing();
    }
    return yield* Schema.decodeUnknownEffect(Schema.toType(PreparedDirectPricingBindingResponseSchema))({
      binding: { ...input, purchase: frozen.purchase },
      buyerPrincipalId: row.buyer ?? undefined,
      cartCandidateHash: bundle.candidateHash,
      cartCandidateRef: {
        moduleId: 'commerce.cart',
        resourceId: bundle.candidateId,
        resourceType: 'commerce.cart.final-cart-candidate',
        tenantId,
      },
      currentDecision: frozen.currentDecision,
      legalEntityId,
      observedAt,
      provenance: 'commerce.order.prepared-pricing-binding.v2',
      quotationRef: frozen.quotationRef,
      tenantId,
      validUntil,
    }).pipe(Effect.mapError(unavailable));
  },
);
