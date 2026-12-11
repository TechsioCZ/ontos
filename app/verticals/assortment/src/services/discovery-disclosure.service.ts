import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import {
  AssortmentDecisionEvidenceSchema,
  AssortmentVisibilityRequestSchema,
} from '../../shared/domain/decision-contracts.ts';
import type { CatalogProductRef } from '../../shared/domain/decision-contracts.ts';
import {
  AssortmentApplicableBoundaryQueryV1Schema,
  AssortmentOrdinaryCandidateQueryV1Schema,
} from '../../shared/domain/decision-set-query.ts';
import { resolveAssortmentBoundary } from '../../shared/domain/boundary-resolution.ts';
import {
  AssortmentOrdinaryResolutionInputSchema,
  resolveAssortmentOrdinary,
} from '../../shared/domain/ordinary-resolution.ts';
import type { AssortmentDiscoveryDisclosureContext } from '../../shared/domain/disclosure-contracts.ts';
import type {
  AssortmentCategoryClassification,
  AssortmentCustomerGroupMembershipSet,
} from '../../shared/domain/ports/owner-evidence.ts';
import { assortmentDecisionEvidenceRepositoryForScope } from './decision-evidence.repository.ts';
import { readAssortmentDecisionSetV1, verifyAssortmentDecisionSetV1 } from './decision-set-reader.ts';

export const discoveryDisclosureUnavailable = (cause?: unknown) => {
  const failure = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'Current Product disclosure could not be established',
  });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { value: cause });
};

const unavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError(discoveryDisclosureUnavailable));

type ProductFacts = Readonly<{
  categoryClassification?: AssortmentCategoryClassification;
  memberships?: AssortmentCustomerGroupMembershipSet;
}>;

type DecisionSet = Effect.Success<ReturnType<typeof readAssortmentDecisionSetV1>>;

const readOrdinaryDiscoverySet = Effect.fn('AssortmentDiscovery.readOrdinarySet')(function* readOrdinarySet(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  context: AssortmentDiscoveryDisclosureContext,
  productRef: CatalogProductRef,
) {
  const { decisionPurpose, subject, trustedContext } = context;
  const query = yield* unavailable(
    Schema.decodeUnknownEffect(Schema.toType(AssortmentOrdinaryCandidateQueryV1Schema))({
      decisionPurpose,
      kind: 'ORDINARY_CANDIDATES',
      legalEntityId: scope.legalEntityId,
      operationTime: trustedContext.operationTime,
      subject,
      target: { kind: 'PRODUCT', productRef },
      tenantId: trustedContext.tenantId,
      trustedContext,
      version: 1,
    }),
  );
  const set = yield* unavailable(readAssortmentDecisionSetV1(transaction, query));
  if (set.kind !== 'COMPLETE_ORDINARY_CANDIDATE_SET') {
    return yield* discoveryDisclosureUnavailable();
  }
  return set;
});

// The Guest SQL query includes every applicable shared Candidate independent of Product ID.
export const guestDiscoveryNeedsClassification = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  context: AssortmentDiscoveryDisclosureContext,
  productRef: CatalogProductRef,
) =>
  readOrdinaryDiscoverySet(transaction, scope, context, productRef).pipe(
    Effect.map(({ candidates }) => candidates.some(({ selector }) => selector.kind === 'CATEGORY')),
  );

const verifySet = (transaction: ScopedTransactionExecutor, set: DecisionSet) =>
  unavailable(
    verifyAssortmentDecisionSetV1(transaction, {
      expectedProofRef: set.completeness.evidence.proof.evidenceRef,
      query: set.query,
      version: 1,
    }),
  ).pipe(
    Effect.flatMap(({ state }) => (state === 'CURRENT' ? Effect.void : Effect.fail(discoveryDisclosureUnavailable()))),
  );
const resolveDiscoveryBoundary = Effect.fn('AssortmentDiscovery.resolveBoundary')(function* resolveBoundary(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: typeof AssortmentVisibilityRequestSchema.Type,
  subject: (typeof AssortmentApplicableBoundaryQueryV1Schema.Type)['subject'],
  facts: ProductFacts,
) {
  const { decisionPurpose, productRef, trustedContext } = request;
  const { operationTime, tenantId } = trustedContext;
  const target = { kind: 'PRODUCT', productRef } as const;
  const query = yield* unavailable(
    Schema.decodeUnknownEffect(Schema.toType(AssortmentApplicableBoundaryQueryV1Schema))({
      decisionPurpose,
      kind: 'APPLICABLE_BOUNDARIES',
      legalEntityId: scope.legalEntityId,
      operationTime,
      subject,
      target,
      tenantId,
      trustedContext,
      version: 1,
    }),
  );
  const set = yield* unavailable(readAssortmentDecisionSetV1(transaction, query));
  if (set.kind !== 'COMPLETE_BOUNDARY_SET') {
    return yield* discoveryDisclosureUnavailable();
  }
  const path = resolveAssortmentBoundary({
    ...facts,
    boundaries: set.boundaries,
    completeness: set.completeness,
    decisionPurpose,
    subject,
    target,
    tenantId,
    trustedContext,
  });
  if (path.kind === 'INDETERMINATE' && path.reason === 'CATEGORY_SET_INCOMPLETE') {
    return yield* discoveryDisclosureUnavailable();
  }
  yield* verifySet(transaction, set);
  return path;
});

const categoryCurrentness = (facts: ProductFacts) => facts.categoryClassification?.currentness ?? [];
const completenessFromOwnerFacts = ({ categoryClassification, memberships }: ProductFacts) =>
  [categoryClassification, memberships].flatMap((facts) => (facts === undefined ? [] : [facts.completeness]));

export const resolveDiscoveryVisibility = Effect.fn('AssortmentDiscovery.resolveVisibility')(
  function* resolveVisibility(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    context: AssortmentDiscoveryDisclosureContext,
    productRef: CatalogProductRef,
    facts: ProductFacts = {},
  ) {
    const request = yield* unavailable(
      Schema.decodeUnknownEffect(Schema.toType(AssortmentVisibilityRequestSchema))({
        ...context,
        productRef,
      }),
    );
    const { decisionPurpose, subject, trustedContext } = request;
    const { operationTime, tenantId } = trustedContext;
    const target = { kind: 'PRODUCT', productRef } as const;
    const commonEvidence = { operationTime, subject, target, trustedContext };
    const boundary =
      subject.kind === 'IDENTIFIED'
        ? yield* resolveDiscoveryBoundary(transaction, scope, request, subject.subject, facts)
        : undefined;
    if (boundary?.kind === 'BOUNDARY_CONFIGURATION_CONFLICT' || boundary?.kind === 'INDETERMINATE') {
      return { outcome: 'UNESTABLISHED' } as const;
    }
    const boundaryEvidence = boundary === undefined ? {} : { boundaryPath: boundary };
    const boundaryCompleteness = boundary === undefined ? [] : [boundary.completeness];
    const repository = assortmentDecisionEvidenceRepositoryForScope(transaction, scope);
    if (boundary?.kind === 'UNIQUE_MAXIMAL_BOUNDARY' && !boundary.admitted) {
      const evidence = yield* unavailable(
        Schema.decodeUnknownEffect(Schema.toType(AssortmentDecisionEvidenceSchema))({
          ...commonEvidence,
          ...boundaryEvidence,
          factCurrentness: categoryCurrentness(facts),
          setCompleteness: boundaryCompleteness,
        }),
      );
      yield* unavailable(repository.persist({ decision: { evidence, outcome: 'INELIGIBLE' }, request }));
      return { outcome: 'INELIGIBLE' } as const;
    }
    const set = yield* readOrdinaryDiscoverySet(transaction, scope, context, productRef);
    const input = yield* unavailable(
      Schema.decodeUnknownEffect(Schema.toType(AssortmentOrdinaryResolutionInputSchema))({
        ...facts,
        candidates: set.candidates,
        completeness: set.completeness,
        decisionPurpose,
        factCurrentness: set.factCurrentness,
        subject,
        target,
        tenantId,
        trustedContext,
      }),
    );
    const resolution = resolveAssortmentOrdinary(input);
    if (
      resolution.kind === 'INDETERMINATE' &&
      (resolution.reason === 'CATEGORY_SET_INCOMPLETE' || resolution.reason === 'FACT_CURRENTNESS_UNCERTAIN')
    ) {
      return yield* discoveryDisclosureUnavailable();
    }
    if (resolution.kind !== 'RESOLVED') {
      return { outcome: 'UNESTABLISHED' } as const;
    }
    yield* verifySet(transaction, set);
    const evidence = yield* unavailable(
      Schema.decodeUnknownEffect(Schema.toType(AssortmentDecisionEvidenceSchema))({
        ...commonEvidence,
        ...boundaryEvidence,
        candidates: resolution.evidence.candidates,
        factCurrentness: [...resolution.evidence.factCurrentness, ...categoryCurrentness(facts)],
        setCompleteness: [
          ...boundaryCompleteness,
          resolution.evidence.completeness,
          ...completenessFromOwnerFacts(facts),
        ],
      }),
    );
    const proof = yield* unavailable(
      repository.persist({ decision: { evidence, outcome: resolution.outcome }, request }),
    );
    return resolution.outcome === 'ELIGIBLE'
      ? ({ outcome: 'ELIGIBLE', proof } as const)
      : ({ outcome: 'INELIGIBLE' } as const);
  },
);

export const produceDiscoveryDisclosure = Effect.fn('AssortmentDiscovery.disclose')(function* disclose(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  context: AssortmentDiscoveryDisclosureContext,
  products: readonly { readonly facts: ProductFacts; readonly productRef: CatalogProductRef }[],
) {
  const inclusions = yield* Effect.forEach(
    products,
    ({ facts, productRef }) =>
      resolveDiscoveryVisibility(transaction, scope, context, productRef, facts).pipe(
        Effect.map((decision) =>
          decision.outcome === 'ELIGIBLE'
            ? [
                {
                  context,
                  coverage: { context, productRef, proof: decision.proof, state: 'ESTABLISHED' as const },
                  decision: 'INCLUDE' as const,
                  productRef,
                },
              ]
            : [],
        ),
      ),
    { concurrency: 1 },
  );
  return { context, inclusions: inclusions.flat() };
});
