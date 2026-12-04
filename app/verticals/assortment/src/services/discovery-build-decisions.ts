import { MAX_GUEST_COVERAGE_PAGE_PRODUCTS } from '@app/assortment-contracts/guest-discovery-coverage';
import { Effect, Schema } from 'effect';
import type { CatalogProductRef } from '../../shared/domain/decision-contracts.ts';
import { GuestCoverageProductRefSchema } from '../../shared/domain/guest-coverage-set.ts';
import {
  AssortmentOrdinaryResolutionInputSchema,
  resolveAssortmentOrdinary,
} from '../../shared/domain/ordinary-resolution.ts';
import type { AssortmentCategoryClassification } from '../../shared/domain/ports/owner-evidence.ts';
import { readGuestDecisionSetSnapshot } from './decision-set-reader.ts';
import type { DecisionSetReadTransaction, GuestPolicyContext } from './decision-set-reader.ts';
import { discoveryDisclosureUnavailable } from './discovery-disclosure.service.ts';

export interface GuestBuildProduct {
  readonly categoryClassification?: AssortmentCategoryClassification;
  readonly productRef: CatalogProductRef;
}

/** Read validity even for an empty Catalog cover. An absent boundary adds no time restriction. */
export const readGuestPolicyValidity = Effect.fn('AssortmentDiscoveryBuild.readPolicyValidity')(
  function* readPolicyValidity(transaction: DecisionSetReadTransaction, context: GuestPolicyContext) {
    const { policyEpoch, validUntil } = yield* readGuestDecisionSetSnapshot(transaction, context);
    return { policyEpoch, validUntil };
  },
);

/** Evaluate under the caller's scoped transaction; stage the positive results before releasing its fence. */
export const evaluateGuestBuildBatch = Effect.fn('AssortmentDiscoveryBuild.evaluateBatch')(function* evaluateBatch(
  transaction: DecisionSetReadTransaction,
  context: GuestPolicyContext,
  products: readonly GuestBuildProduct[],
) {
  if (products.length > MAX_GUEST_COVERAGE_PAGE_PRODUCTS) {
    return yield* discoveryDisclosureUnavailable();
  }
  const validateProductRef = Schema.decodeUnknownEffect(Schema.toType(GuestCoverageProductRefSchema), {
    onExcessProperty: 'error',
  });
  yield* Effect.forEach(products, ({ productRef }) => validateProductRef(productRef), {
    concurrency: 1,
    discard: true,
  }).pipe(Effect.mapError(discoveryDisclosureUnavailable));
  if (new Set(products.map(({ productRef }) => productRef.resourceId)).size !== products.length) {
    return yield* discoveryDisclosureUnavailable();
  }
  const { policyEpoch, proveProduct, validUntil } = yield* readGuestDecisionSetSnapshot(transaction, context);
  const decisions = yield* Effect.forEach(
    products,
    Effect.fnUntraced(function* decide(product) {
      const { categoryClassification, productRef } = product;
      const target = { kind: 'PRODUCT', productRef } as const;
      const set = yield* proveProduct(productRef);
      const { decisionPurpose, subject, tenantId, trustedContext } = set.query;
      const ordinaryInput = {
        candidates: set.candidates,
        completeness: set.completeness,
        decisionPurpose,
        factCurrentness: set.factCurrentness,
        subject,
        target,
        tenantId,
        trustedContext,
      };
      const input = yield* Schema.decodeUnknownEffect(Schema.toType(AssortmentOrdinaryResolutionInputSchema), {
        onExcessProperty: 'error',
      })(categoryClassification === undefined ? ordinaryInput : { ...ordinaryInput, categoryClassification }).pipe(
        Effect.mapError(discoveryDisclosureUnavailable),
      );
      const resolution = resolveAssortmentOrdinary(input);
      if (resolution.kind === 'INDETERMINATE') {
        return yield* discoveryDisclosureUnavailable();
      }
      if (resolution.kind !== 'RESOLVED') {
        return { outcome: 'UNESTABLISHED', productRef } as const;
      }
      if (resolution.outcome === 'INELIGIBLE') {
        return { outcome: resolution.outcome, productRef } as const;
      }
      return { outcome: resolution.outcome, productRef, proof: resolution.evidence.completeness.proof } as const;
    }),
    { concurrency: 1 },
  );
  return { decisions, policyEpoch, validUntil };
});
