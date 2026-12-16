import { MAX_GUEST_COVERAGE_PAGE_PRODUCTS } from '@app/assortment-contracts/guest-discovery-coverage';
import { DateTime, Effect, Option, Schema } from 'effect';
import {
  AssortmentGuestPurchaseContextSchema,
  AssortmentTrustedCommerceContextSchema,
} from '../../shared/domain/decision-contracts.ts';
import type { AssortmentTrustedCommerceContext, CatalogProductRef } from '../../shared/domain/decision-contracts.ts';
import { hasCanonicalAssortmentScopeReferences } from '../../shared/domain/canonical-references.ts';
import { AssortmentOrdinaryCandidateQueryV1Schema } from '../../shared/domain/decision-set-query.ts';
import { GuestCoverageProductRefSchema } from '../../shared/domain/guest-coverage-set.ts';
import {
  AssortmentOrdinaryResolutionInputSchema,
  resolveAssortmentOrdinary,
} from '../../shared/domain/ordinary-resolution.ts';
import type { AssortmentCategoryClassification } from '../../shared/domain/ports/owner-evidence.ts';
import { readDecisionSetFenceToken } from './decision-set-proof.ts';
import {
  assertQueryScope,
  isSellingLegalEntityOwner,
  materializeOrdinaryCandidate,
  ordinaryDecisionSet,
  prepareProofRefFor,
  unavailable as decisionSetUnavailable,
} from './decision-set-reader.ts';
import type {
  DecisionSetReadTransaction,
  OrdinaryCandidateRow,
  OrdinaryCandidateScope,
} from './decision-set-reader.ts';
import { discoveryDisclosureUnavailable } from './discovery-disclosure.service.ts';
import { readAssortmentGuestVisibilityPopulationV1 } from './guest-visibility-candidates.ts';

const GuestPolicyContextSchema = Schema.Struct({
  subject: AssortmentGuestPurchaseContextSchema,
  trustedContext: AssortmentTrustedCommerceContextSchema,
});
export type GuestPolicyContext = typeof GuestPolicyContextSchema.Type & {
  readonly trustedContext: AssortmentTrustedCommerceContext &
    Required<Pick<AssortmentTrustedCommerceContext, 'commerceMarketRef' | 'storefrontRef'>>;
};

const earliestPolicyBoundary = (rows: readonly OrdinaryCandidateRow[], operationAt: number) => {
  let earliest = Number.POSITIVE_INFINITY;
  for (const { bindingEnd, effectiveFrom, stableRuleRetiredAt } of rows) {
    for (const edge of [effectiveFrom, bindingEnd, stableRuleRetiredAt]) {
      if (edge !== null && edge.getTime() > operationAt) {
        earliest = Math.min(earliest, edge.getTime());
      }
    }
  }
  return earliest;
};

/**
 * One locked read of the Guest candidate population for a slice: the fence lock first, then the same SHARED population
 * the storefront read uses, including the Bindings scheduled to start later. The candidate rows are shared across the
 * slice; every exact Product gets its own ordinary decision set and proof through the released reader.
 *
 * The storefront is the Storefront Registry application id Customer Context attested for the slice, so a Binding
 * narrowed to it applies and one narrowed to another application does not. A context whose Channel, Market or
 * Storefront is not its owner's canonical identity cannot be compared with any Binding and is refused.
 */
export const readGuestDecisionSetSnapshot = Effect.fn('AssortmentDiscoveryBuild.readGuestSnapshot')(
  function* readGuestSnapshot(
    transaction: DecisionSetReadTransaction,
    input: GuestPolicyContext,
    fence: 'LOCKED' | 'OBSERVED' = 'LOCKED',
  ) {
    const { subject, trustedContext } = yield* Schema.decodeUnknownEffect(Schema.toType(GuestPolicyContextSchema), {
      onExcessProperty: 'error',
    })(input).pipe(Effect.mapError(decisionSetUnavailable));
    const { operationTime, sellingLegalEntityRef, tenantId } = trustedContext;
    const { legalEntityId } = transaction.scope;
    if (
      trustedContext.commerceMarketRef === undefined ||
      trustedContext.storefrontRef === undefined ||
      !hasCanonicalAssortmentScopeReferences(trustedContext) ||
      legalEntityId === undefined ||
      transaction.scope.tenantId !== tenantId ||
      String(sellingLegalEntityRef.resourceId) !== legalEntityId ||
      !isSellingLegalEntityOwner(sellingLegalEntityRef) ||
      subject.guestEvidence.evidenceRef.tenantId !== tenantId
    ) {
      return yield* decisionSetUnavailable();
    }
    const scope = {
      decisionPurpose: 'VISIBILITY',
      kind: 'ORDINARY_CANDIDATES',
      legalEntityId: yield* Schema.decodeUnknownEffect(AssortmentOrdinaryCandidateQueryV1Schema.fields.legalEntityId)(
        legalEntityId,
      ).pipe(Effect.mapError(decisionSetUnavailable)),
      operationTime,
      subject,
      tenantId,
      trustedContext,
      version: 1,
    } as const satisfies OrdinaryCandidateScope;
    const population = {
      channelResourceId: String(trustedContext.channelRef.resourceId),
      includeScheduled: true,
      marketResourceId: String(trustedContext.commerceMarketRef.resourceId),
      operationTime,
      storefrontResourceId: Option.some(trustedContext.storefrontRef.resourceId),
    };
    // A build locks the fence so its staged proofs hold until it releases it; a live observation never holds back a
    // policy writer and is proved for the committed generation its one population read saw.
    const { policyEpoch, rows } = yield* (
      fence === 'OBSERVED'
        ? readAssortmentGuestVisibilityPopulationV1(transaction, population).pipe(
            Effect.map(({ generation, rows: populationRows }) => ({ policyEpoch: generation, rows: populationRows })),
          )
        : readDecisionSetFenceToken(transaction).pipe(
            Effect.flatMap((lockedGeneration) =>
              readAssortmentGuestVisibilityPopulationV1(transaction, population).pipe(
                Effect.filterOrFail(
                  ({ generation }) => generation === lockedGeneration,
                  () => decisionSetUnavailable(),
                ),
                Effect.map(({ rows: populationRows }) => ({ policyEpoch: lockedGeneration, rows: populationRows })),
              ),
            ),
          )
    ).pipe(Effect.mapError(decisionSetUnavailable));
    const operationAt = DateTime.toEpochMillis(operationTime);
    const materialized = yield* Effect.forEach(
      rows.filter(({ effectiveFrom }) => effectiveFrom.getTime() <= operationAt),
      (row) => materializeOrdinaryCandidate(scope, row),
      { concurrency: 1 },
    );
    const materialRows = materialized.map(({ materialRow }) => materialRow);
    const proveQuery = yield* prepareProofRefFor(policyEpoch, materialRows);
    const firstBoundary = earliestPolicyBoundary(rows, operationAt);
    const validUntil = Number.isFinite(firstBoundary) ? DateTime.makeUnsafe(firstBoundary) : undefined;
    const proveProduct = Effect.fnUntraced(function* proveProduct(productRef: CatalogProductRef) {
      const query = yield* Schema.decodeUnknownEffect(Schema.toType(AssortmentOrdinaryCandidateQueryV1Schema), {
        onExcessProperty: 'error',
      })({ ...scope, target: { kind: 'PRODUCT', productRef } }).pipe(Effect.mapError(decisionSetUnavailable));
      yield* assertQueryScope(transaction, query);
      const proofRef = yield* proveQuery(query);
      return yield* ordinaryDecisionSet(query, proofRef, materialized);
    });
    return { policyEpoch, proveProduct, validUntil };
  },
);

type ProveGuestProduct = Effect.Success<ReturnType<typeof readGuestDecisionSetSnapshot>>['proveProduct'];

/** The ordinary resolution of one Product against the slice's candidate set. */
const resolveGuestProduct = Effect.fnUntraced(function* resolveGuestProduct(
  proveProduct: ProveGuestProduct,
  productRef: CatalogProductRef,
  categoryClassification?: AssortmentCategoryClassification,
) {
  const set = yield* proveProduct(productRef);
  const { decisionPurpose, subject, tenantId, trustedContext } = set.query;
  const ordinaryInput = {
    candidates: set.candidates,
    completeness: set.completeness,
    decisionPurpose,
    factCurrentness: set.factCurrentness,
    subject,
    target: { kind: 'PRODUCT', productRef } as const,
    tenantId,
    trustedContext,
  };
  const input = yield* Schema.decodeUnknownEffect(Schema.toType(AssortmentOrdinaryResolutionInputSchema), {
    onExcessProperty: 'error',
  })(categoryClassification === undefined ? ordinaryInput : { ...ordinaryInput, categoryClassification }).pipe(
    Effect.mapError(discoveryDisclosureUnavailable),
  );
  return resolveAssortmentOrdinary(input);
});

/**
 * Which of `productRefs` the slice's Guest policy admits now, decided at the committed policy generation one unlocked
 * read observes. Only an ELIGIBLE resolution admits: a Product a Category candidate could decide is not admitted
 * here, because no Catalog classification is read (the resolution is INDETERMINATE without it).
 */
export const decideGuestVisibilityNow = Effect.fn('AssortmentDiscoveryBuild.decideNow')(function* decideNow(
  transaction: DecisionSetReadTransaction,
  context: GuestPolicyContext,
  productRefs: readonly CatalogProductRef[],
) {
  const { policyEpoch, proveProduct, validUntil } = yield* readGuestDecisionSetSnapshot(
    transaction,
    context,
    'OBSERVED',
  );
  const eligible = yield* Effect.filter(
    productRefs,
    (productRef) =>
      resolveGuestProduct(proveProduct, productRef).pipe(
        Effect.map((resolution) => resolution.kind === 'RESOLVED' && resolution.outcome === 'ELIGIBLE'),
      ),
    { concurrency: 1 },
  );
  return { eligibleProductIds: eligible.map(({ resourceId }) => resourceId), policyEpoch, validUntil };
});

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
    Effect.fnUntraced(function* decide({ categoryClassification, productRef }) {
      const resolution = yield* resolveGuestProduct(proveProduct, productRef, categoryClassification);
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
