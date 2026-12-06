import { Effect, Option, Result, Schema } from 'effect';

import {
  AssortmentDependencyFailureError,
  AssortmentFactCurrentnessEvidenceSchema,
  AssortmentOwnerModuleIdSchema,
  AssortmentSetCompletenessEvidenceSchema,
} from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentCandidate,
  AssortmentFactCurrentnessEvidence,
  AssortmentSetCompletenessEvidence,
  AssortmentTrustedCommerceContext,
  CatalogProductRef,
} from '../../shared/domain/decision-contracts.ts';
import type { AssortmentCompleteOrdinaryCandidateSetV1 } from '../../shared/domain/decision-set-query.ts';
import { ASSORTMENT_CATEGORY_CLASSIFICATION_SET } from '../../shared/domain/ordinary-resolution.ts';
import { AssortmentCategoryClassificationSchema } from '../../shared/domain/ports/owner-evidence.ts';
import type {
  AssortmentCategoryClassification,
  AssortmentOwnerEvidencePort,
} from '../../shared/domain/ports/owner-evidence.ts';
import type { AssortmentGuestBrowseFacts } from './guest-browse-context.repository.ts';

/** An owner-qualified reference as any contract spells it. */
interface OwnerRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}

/** The Catalog proof of one Product's classification and ancestry, as the batch read stated it. */
export interface GuestClassificationInput {
  readonly ancestries: readonly Readonly<{ ancestors: readonly OwnerRef[]; categoryRef: OwnerRef }>[];
  readonly directCategories: readonly OwnerRef[];
  readonly ownerRevision: string;
  readonly productRef: CatalogProductRef;
}

const ownerProof = (ownerModuleId: string, resourceType: string, resourceId: string, tenantId: string) => ({
  evidenceRef: { moduleId: ownerModuleId, resourceId, resourceType, tenantId },
  ownerModuleId,
});

export const guestCategoryClassification = ({
  ancestries,
  directCategories,
  ownerRevision,
  productRef,
}: GuestClassificationInput) => {
  const proof = ownerProof(
    'commerce.catalog',
    'commerce.catalog.product-classification-proof',
    ownerRevision,
    productRef.tenantId,
  );
  return Schema.decodeUnknownEffect(Schema.toType(AssortmentCategoryClassificationSchema))({
    ancestries,
    classifications: directCategories,
    completeness: { ...ASSORTMENT_CATEGORY_CLASSIFICATION_SET, proof, state: 'COMPLETE' },
    currentness: [{ factRef: productRef, proof, state: 'CURRENT' }],
    productRef,
  });
};

export interface GuestProductProofInput {
  /** The participating Candidates the outcome rests on. */
  readonly candidates: readonly AssortmentCandidate[];
  readonly classification: Option.Option<AssortmentCategoryClassification>;
  readonly owners: AssortmentGuestBrowseFacts;
  /** The Product's complete ordinary set, with the proof of one owner read. */
  readonly set: AssortmentCompleteOrdinaryCandidateSetV1;
  readonly trustedContext: AssortmentTrustedCommerceContext;
}

export interface GuestProductProofs {
  readonly factCurrentness: readonly AssortmentFactCurrentnessEvidence[];
  readonly setCompleteness: readonly AssortmentSetCompletenessEvidence[];
}

const refKey = ({ moduleId, resourceId, resourceType, tenantId }: OwnerRef) =>
  `${tenantId}/${moduleId}/${resourceType}/${resourceId}`;

/**
 * Every material proof of one Product's outcome: the participating Assortment facts and its complete set, the
 * verified Storefront and Market facts, and the Catalog classification when a CATEGORY rule could apply.
 */
export const guestProductProofs = Effect.fn('GuestVisibilityProofs.productProofs')(function* productProofs({
  candidates,
  classification,
  owners,
  set,
  trustedContext,
}: GuestProductProofInput) {
  const { tenantId } = trustedContext;
  const participating = new Set(
    candidates.flatMap((candidate) => [
      refKey(candidate.bindingRef),
      refKey(candidate.ruleRevision.sourceRef),
      ...(candidate.stableRuleRef === undefined ? [] : [refKey(candidate.stableRuleRef)]),
    ]),
  );
  // One Rule Revision may be bound more than once; each fact is stated once.
  const assortmentFacts = new Map(
    set.factCurrentness.flatMap((fact) =>
      participating.has(refKey(fact.factRef)) ? [[refKey(fact.factRef), fact] as const] : [],
    ),
  ).values();
  const ownerFacts = yield* Effect.forEach(
    [
      {
        factRef: trustedContext.storefrontRef,
        proof: ownerProof(
          'commerce.storefront-registry',
          'commerce.storefront-registry.storefront-application-evidence',
          owners.storefrontOwnerRevision,
          tenantId,
        ),
      },
      {
        factRef: trustedContext.commerceMarketRef,
        proof: ownerProof(
          'commerce.market-catalog',
          'commerce.market-catalog.market-eligibility-evidence',
          `${owners.marketOwnerRevision}:definition:${owners.marketDefinitionRevisionResourceId}:association:${owners.marketAssociationRevision}`,
          tenantId,
        ),
      },
    ],
    (fact) =>
      Schema.decodeUnknownEffect(Schema.toType(AssortmentFactCurrentnessEvidenceSchema))({
        ...fact,
        state: 'CURRENT',
      }),
    { concurrency: 1 },
  );
  const proofs: GuestProductProofs = {
    factCurrentness: [
      ...assortmentFacts,
      ...ownerFacts,
      ...Option.match(classification, { onNone: () => [], onSome: ({ currentness }) => currentness }),
    ],
    setCompleteness: [
      set.completeness.evidence,
      ...Option.match(classification, { onNone: () => [], onSome: ({ completeness }) => [completeness] }),
    ],
  };
  return proofs;
});

const assortmentOwnerModuleId = Result.getOrThrow(
  Schema.decodeResult(AssortmentOwnerModuleIdSchema)('commerce.assortment'),
);
const dependencyUnavailable = (cause?: unknown) => {
  const failure = new AssortmentDependencyFailureError({
    code: 'DEPENDENCY_FAILURE',
    ownerModuleId: assortmentOwnerModuleId,
    retryable: true,
    safeReasonCode: 'DEPENDENCY_UNAVAILABLE',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/**
 * The owner evidence final revalidation asks, answered from proofs just re-established for one Product. A fact or set
 * that is no longer there answers STALE, which discards the attempt.
 */
export const guestVisibilityOwnerEvidence = (
  current: GuestProductProofs,
): Pick<AssortmentOwnerEvidencePort, 'resolveSetComposition' | 'verifyFactCurrentness' | 'verifySetCompleteness'> => ({
  // Product VISIBILITY has no Set composition, so none is ever asked for.
  resolveSetComposition: () => Effect.fail(dependencyUnavailable()),
  verifyFactCurrentness: ({ factRef, observedAt }) => {
    const found = current.factCurrentness.find((fact) => refKey(fact.factRef) === refKey(factRef));
    return Effect.succeed({
      evidence: found ?? { factRef, proof: { evidenceRef: factRef, ownerModuleId: factRef.moduleId }, state: 'STALE' },
      observedAt,
    });
  },
  verifySetCompleteness: ({ predicate, scope, scopeRef }) => {
    const found = current.setCompleteness.find((set) => set.predicate === predicate && set.scope === scope);
    return found === undefined
      ? Schema.decodeUnknownEffect(Schema.toType(AssortmentSetCompletenessEvidenceSchema))({
          predicate,
          proof: { evidenceRef: scopeRef, ownerModuleId: scopeRef.moduleId },
          scope,
          state: 'STALE',
        }).pipe(
          Effect.mapError(dependencyUnavailable),
          Effect.map((evidence) => ({ evidence })),
        )
      : Effect.succeed({ evidence: found });
  },
});
