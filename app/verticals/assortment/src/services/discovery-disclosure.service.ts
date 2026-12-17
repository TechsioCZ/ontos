import { signedInDiscoveryEvidenceType } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { SignedInStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, asc, eq, gt, isNotNull, isNull, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import {
  assortmentChannels,
  canonicalAssortmentOwnerIdPattern,
  hasCanonicalAssortmentSelectorReference,
  isCanonicalAssortmentOwnerId,
} from '../../shared/domain/canonical-references.ts';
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
import {
  applicabilityBindingEndFacts,
  applicabilityBindings,
  closedBoundaries,
  closedBoundaryEndFacts,
  ruleRetirementFacts,
  ruleRevisions,
} from '../database/schema.ts';
import { checkAssortmentSearchProjectionInclusion } from './assortment-search-projection.service.ts';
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
  if (
    set.kind !== 'COMPLETE_ORDINARY_CANDIDATE_SET' ||
    !set.candidates.every(({ selector }) => hasCanonicalAssortmentSelectorReference(selector))
  ) {
    return yield* discoveryDisclosureUnavailable();
  }
  return set;
});

// Exact comparisons in the decision-set queries cannot see legacy spellings of a narrowed DENY.
// Drizzle has no PostgreSQL regex predicate. Bind the same canonical spelling as the owner check,
// returning at most one invalid row rather than loading every Retail profile or Counterparty into a discovery read.
const incomparableIdentifiedScope = (
  table: typeof applicabilityBindings | typeof closedBoundaries,
  subjectId: string,
) =>
  or(
    sql`${table.subjectResourceId} collate "C" !~ ${canonicalAssortmentOwnerIdPattern.source}`,
    and(
      or(isNull(table.subjectResourceId), eq(table.subjectResourceId, subjectId)),
      or(
        notInArray(table.channelResourceId, [...assortmentChannels]),
        sql`${table.marketResourceId} collate "C" !~ ${canonicalAssortmentOwnerIdPattern.source}`,
        sql`${table.storefrontResourceId} collate "C" !~ ${canonicalAssortmentOwnerIdPattern.source}`,
      ),
    ),
  );

export const readRetailPolicyWindow = Effect.fn('AssortmentDiscovery.readRetailPolicyWindow')(function* readWindow(
  transaction: ScopedTransactionExecutor,
  operationAt: DateTime.Utc,
  profileId: string,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return yield* discoveryDisclosureUnavailable();
  }
  const after = DateTime.toDateUtc(operationAt);
  const bindings = applicabilityBindings;
  const ends = applicabilityBindingEndFacts;
  const [binding] = yield* unavailable(
    transaction
      .select({ id: bindings.applicabilityBindingId })
      .from(bindings)
      .innerJoin(
        ruleRevisions,
        and(eq(ruleRevisions.tenantId, bindings.tenantId), eq(ruleRevisions.ruleRevisionId, bindings.ruleRevisionId)),
      )
      .leftJoin(
        ends,
        and(
          eq(ends.tenantId, bindings.tenantId),
          eq(ends.legalEntityId, bindings.legalEntityId),
          eq(ends.applicabilityBindingId, bindings.applicabilityBindingId),
        ),
      )
      .where(
        and(
          eq(bindings.tenantId, tenantId),
          eq(bindings.legalEntityId, legalEntityId),
          eq(ruleRevisions.purpose, 'VISIBILITY'),
          lte(bindings.effectiveFrom, after),
          or(isNull(ends.effectiveAt), gt(ends.effectiveAt, after)),
          or(
            and(eq(bindings.bindingKind, 'SUBJECT'), eq(bindings.subjectKind, 'RETAIL_CUSTOMER_PROFILE')),
            and(
              eq(bindings.bindingKind, 'COMMERCE_CUSTOMER_GROUP'),
              or(
                isNotNull(bindings.fixtureScopeVersion),
                ne(bindings.actionInvocationId, ruleRevisions.actionInvocationId),
              ),
            ),
          ),
          incomparableIdentifiedScope(bindings, profileId),
        ),
      )
      .limit(1),
  );
  if (binding !== undefined) {
    return yield* discoveryDisclosureUnavailable();
  }
  const boundaries = closedBoundaries;
  const boundaryEnds = closedBoundaryEndFacts;
  const [boundary] = yield* unavailable(
    transaction
      .select({ id: boundaries.closedBoundaryId })
      .from(boundaries)
      .leftJoin(
        boundaryEnds,
        and(
          eq(boundaryEnds.tenantId, boundaries.tenantId),
          eq(boundaryEnds.legalEntityId, boundaries.legalEntityId),
          eq(boundaryEnds.closedBoundaryId, boundaries.closedBoundaryId),
        ),
      )
      .where(
        and(
          eq(boundaries.tenantId, tenantId),
          eq(boundaries.legalEntityId, legalEntityId),
          eq(boundaries.purpose, 'VISIBILITY'),
          eq(boundaries.subjectKind, 'RETAIL_CUSTOMER_PROFILE'),
          lte(boundaries.effectiveFrom, after),
          or(isNull(boundaryEnds.effectiveAt), gt(boundaryEnds.effectiveAt, after)),
          incomparableIdentifiedScope(boundaries, profileId),
        ),
      )
      .limit(1),
  );
  if (boundary !== undefined) {
    return yield* discoveryDisclosureUnavailable();
  }
  // A scheduled start or end can change the decision without a write advancing the Tenant fence.
  // A conservative seller-wide bound also covers a Boundary or a Binding that is not active yet.
  return yield* Effect.reduce(
    [applicabilityBindings, applicabilityBindingEndFacts, closedBoundaries, closedBoundaryEndFacts],
    (): DateTime.Utc | undefined => undefined,
    (first, table) => {
      const at = 'effectiveFrom' in table ? table.effectiveFrom : table.effectiveAt;
      return transaction
        .select({ at })
        .from(table)
        .where(and(eq(table.tenantId, tenantId), eq(table.legalEntityId, legalEntityId), gt(at, after)))
        .orderBy(asc(at))
        .limit(1)
        .pipe(
          Effect.mapError(discoveryDisclosureUnavailable),
          Effect.map(([row]) => {
            if (row === undefined) {
              return first;
            }
            const next = DateTime.makeUnsafe(row.at);
            return first === undefined ? next : DateTime.min(first, next);
          }),
        );
    },
  );
});

/** The earlier of a window end and a stored instant; an absent instant adds no end. */
const earlierEdge = (first: DateTime.Utc | undefined, at: Date | undefined): DateTime.Utc | undefined => {
  if (at === undefined) {
    return first;
  }
  const next = DateTime.makeUnsafe(at);
  return first === undefined ? next : DateTime.min(first, next);
};

/**
 * The policy window of one Counterparty's discovery decision at `operationAt`, or unavailable. Exact SQL comparison
 * cannot see a Counterparty Binding or Closed Boundary stored in a legacy spelling, so any Current one of the seller
 * that cannot be compared with certainty fails the whole decision, exactly as for a Retail profile. Customer Group
 * Bindings are no candidates of a Counterparty and are not read. The window ends at the first later start or end of
 * any Binding or Boundary of the seller, or the first later retirement of a Rule of the tenant: none of them advances
 * the decision-set fence when its instant arrives.
 */
export const readCounterpartyPolicyWindow = Effect.fn('AssortmentDiscovery.readCounterpartyPolicyWindow')(
  function* readCounterpartyWindow(
    transaction: Pick<ScopedTransactionExecutor, 'scope' | 'select'>,
    operationAt: DateTime.Utc,
    counterpartyId: string,
  ) {
    const { legalEntityId, tenantId } = transaction.scope;
    if (legalEntityId === undefined) {
      return yield* discoveryDisclosureUnavailable();
    }
    const after = DateTime.toDateUtc(operationAt);
    const bindings = applicabilityBindings;
    const ends = applicabilityBindingEndFacts;
    const [binding] = yield* unavailable(
      transaction
        .select({ id: bindings.applicabilityBindingId })
        .from(bindings)
        .innerJoin(
          ruleRevisions,
          and(eq(ruleRevisions.tenantId, bindings.tenantId), eq(ruleRevisions.ruleRevisionId, bindings.ruleRevisionId)),
        )
        .leftJoin(
          ends,
          and(
            eq(ends.tenantId, bindings.tenantId),
            eq(ends.legalEntityId, bindings.legalEntityId),
            eq(ends.applicabilityBindingId, bindings.applicabilityBindingId),
          ),
        )
        .where(
          and(
            eq(bindings.tenantId, tenantId),
            eq(bindings.legalEntityId, legalEntityId),
            eq(ruleRevisions.purpose, 'VISIBILITY'),
            lte(bindings.effectiveFrom, after),
            or(isNull(ends.effectiveAt), gt(ends.effectiveAt, after)),
            eq(bindings.bindingKind, 'SUBJECT'),
            eq(bindings.subjectKind, 'COUNTERPARTY'),
            incomparableIdentifiedScope(bindings, counterpartyId),
          ),
        )
        .limit(1),
    );
    if (binding !== undefined) {
      return yield* discoveryDisclosureUnavailable();
    }
    const boundaries = closedBoundaries;
    const boundaryEnds = closedBoundaryEndFacts;
    const [boundary] = yield* unavailable(
      transaction
        .select({ id: boundaries.closedBoundaryId })
        .from(boundaries)
        .leftJoin(
          boundaryEnds,
          and(
            eq(boundaryEnds.tenantId, boundaries.tenantId),
            eq(boundaryEnds.legalEntityId, boundaries.legalEntityId),
            eq(boundaryEnds.closedBoundaryId, boundaries.closedBoundaryId),
          ),
        )
        .where(
          and(
            eq(boundaries.tenantId, tenantId),
            eq(boundaries.legalEntityId, legalEntityId),
            eq(boundaries.purpose, 'VISIBILITY'),
            eq(boundaries.subjectKind, 'COUNTERPARTY'),
            lte(boundaries.effectiveFrom, after),
            or(isNull(boundaryEnds.effectiveAt), gt(boundaryEnds.effectiveAt, after)),
            incomparableIdentifiedScope(boundaries, counterpartyId),
          ),
        )
        .limit(1),
    );
    if (boundary !== undefined) {
      return yield* discoveryDisclosureUnavailable();
    }
    const sellerEdge = yield* Effect.reduce(
      [applicabilityBindings, applicabilityBindingEndFacts, closedBoundaries, closedBoundaryEndFacts],
      (): DateTime.Utc | undefined => undefined,
      (first, table) => {
        const at = 'effectiveFrom' in table ? table.effectiveFrom : table.effectiveAt;
        return transaction
          .select({ at })
          .from(table)
          .where(and(eq(table.tenantId, tenantId), eq(table.legalEntityId, legalEntityId), gt(at, after)))
          .orderBy(asc(at))
          .limit(1)
          .pipe(
            Effect.mapError(discoveryDisclosureUnavailable),
            Effect.map(([row]) => earlierEdge(first, row?.at)),
          );
      },
    );
    const [retirement] = yield* unavailable(
      transaction
        .select({ at: ruleRetirementFacts.effectiveAt })
        .from(ruleRetirementFacts)
        .where(and(eq(ruleRetirementFacts.tenantId, tenantId), gt(ruleRetirementFacts.effectiveAt, after)))
        .orderBy(asc(ruleRetirementFacts.effectiveAt))
        .limit(1),
    );
    return earlierEdge(sellerEdge, retirement?.at);
  },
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

const readDiscoveryBoundaries = Effect.fn('AssortmentDiscovery.readBoundaries')(function* readBoundaries(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: typeof AssortmentVisibilityRequestSchema.Type,
  subject: (typeof AssortmentApplicableBoundaryQueryV1Schema.Type)['subject'],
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
  if (
    set.kind !== 'COMPLETE_BOUNDARY_SET' ||
    !set.boundaries.every(({ admissionSet }) => admissionSet.every(hasCanonicalAssortmentSelectorReference))
  ) {
    return yield* discoveryDisclosureUnavailable();
  }
  return set;
});

// Neither SQL population is filtered by Product. A closed Boundary can need Catalog facts even with only ALL rules.
export const discoveryNeedsClassification = Effect.fn('AssortmentDiscovery.needsClassification')(
  function* needsClassification(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    context: AssortmentDiscoveryDisclosureContext,
    productRef: CatalogProductRef,
  ) {
    const { candidates } = yield* readOrdinaryDiscoverySet(transaction, scope, context, productRef);
    if (candidates.some(({ selector }) => selector.kind === 'CATEGORY')) {
      return true;
    }
    if (context.subject.kind === 'GUEST_PURCHASE_CONTEXT') {
      return false;
    }
    const { boundaries } = yield* readDiscoveryBoundaries(
      transaction,
      scope,
      { ...context, productRef },
      context.subject.subject,
    );
    return boundaries.some(({ admissionSet }) => admissionSet.some(({ kind }) => kind === 'CATEGORY'));
  },
);

const resolveDiscoveryBoundary = Effect.fn('AssortmentDiscovery.resolveBoundary')(function* resolveBoundary(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  request: typeof AssortmentVisibilityRequestSchema.Type,
  subject: (typeof AssortmentApplicableBoundaryQueryV1Schema.Type)['subject'],
  facts: ProductFacts,
) {
  const set = yield* readDiscoveryBoundaries(transaction, scope, request, subject);
  const { decisionPurpose, productRef, trustedContext } = request;
  const target = { kind: 'PRODUCT', productRef } as const;
  const path = resolveAssortmentBoundary({
    ...facts,
    boundaries: set.boundaries,
    completeness: set.completeness,
    decisionPurpose,
    subject,
    target,
    tenantId: trustedContext.tenantId,
    trustedContext,
  });
  if (path.kind === 'INDETERMINATE') {
    return yield* discoveryDisclosureUnavailable();
  }
  yield* verifySet(transaction, set);
  return path;
});

// Only the CCC evidence reference is durable. The sealed request proof is never part of a decision.
const ownerCurrentness = (facts: ProductFacts, retail?: SignedInStorefrontDiscoveryContext) => {
  const classification = facts.categoryClassification?.currentness ?? [];
  if (retail === undefined) {
    return classification;
  }
  const ownerModuleId = 'commerce.customer-context';
  const ref = { moduleId: ownerModuleId, tenantId: retail.tenantId };
  return [
    ...classification,
    {
      factRef: {
        ...ref,
        resourceId: retail.subject.bindingId,
        resourceType: 'commerce.customer-context.retail-portal-profile-binding',
      },
      proof: {
        evidenceRef: { ...ref, resourceId: retail.evidenceRef, resourceType: signedInDiscoveryEvidenceType },
        ownerModuleId,
      },
      state: 'CURRENT',
    },
  ];
};

const completenessFromOwnerFacts = ({ categoryClassification, memberships }: ProductFacts) =>
  [categoryClassification, memberships].flatMap((facts) => (facts === undefined ? [] : [facts.completeness]));

const matchesAdmission = (
  context: AssortmentDiscoveryDisclosureContext,
  retail?: SignedInStorefrontDiscoveryContext,
) => {
  const { subject, trustedContext } = context;
  if (subject.kind === 'GUEST_PURCHASE_CONTEXT') {
    return retail === undefined;
  }
  return (
    retail !== undefined &&
    retail.visibility === 'PUBLIC' &&
    subject.subject.kind === 'RETAIL_CUSTOMER_PROFILE' &&
    subject.subject.profileRef.resourceId === retail.subject.profileId &&
    trustedContext.tenantId === retail.tenantId &&
    trustedContext.sellingLegalEntityRef.resourceId === retail.sellingLegalEntityId &&
    trustedContext.channelRef.resourceId === retail.channel &&
    trustedContext.commerceMarketRef?.resourceId === retail.marketId &&
    trustedContext.storefrontRef?.resourceId === retail.storefrontApplicationId &&
    DateTime.Order(trustedContext.operationTime, retail.evaluatedAt) >= 0 &&
    DateTime.Order(trustedContext.operationTime, retail.nextApplicabilityBoundary) < 0
  );
};

export const resolveDiscoveryVisibility = Effect.fn('AssortmentDiscovery.resolveVisibility')(
  function* resolveVisibility(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    context: AssortmentDiscoveryDisclosureContext,
    productRef: CatalogProductRef,
    facts: ProductFacts = {},
    retail?: SignedInStorefrontDiscoveryContext,
  ) {
    if (!matchesAdmission(context, retail)) {
      return yield* discoveryDisclosureUnavailable();
    }
    const selection = { ...context, productRef };
    const request = yield* unavailable(
      Schema.decodeUnknownEffect(Schema.toType(AssortmentVisibilityRequestSchema))(
        retail === undefined
          ? selection
          : { ...selection, principalRef: { principalId: retail.principalId, tenantId: retail.tenantId } },
      ),
    );
    const { decisionPurpose, subject, trustedContext } = request;
    const { operationTime, tenantId } = trustedContext;
    const target = { kind: 'PRODUCT', productRef } as const;
    const commonEvidence = { operationTime, subject, target, trustedContext };
    const boundary =
      subject.kind === 'IDENTIFIED'
        ? yield* resolveDiscoveryBoundary(transaction, scope, request, subject.subject, facts)
        : undefined;
    if (boundary?.kind === 'BOUNDARY_CONFIGURATION_CONFLICT') {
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
          factCurrentness: ownerCurrentness(facts, retail),
          setCompleteness: [...boundaryCompleteness, ...completenessFromOwnerFacts(facts)],
        }),
      );
      const proof = yield* unavailable(repository.persist({ decision: { evidence, outcome: 'INELIGIBLE' }, request }));
      return { outcome: 'INELIGIBLE', proof } as const;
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
    if (resolution.kind === 'INDETERMINATE') {
      return yield* discoveryDisclosureUnavailable();
    }
    // A public Retail proof cannot authorize private ALLOWs. Resolve the whole identified set first:
    // exact SUBJECT denials and closed Boundaries must still be able to exclude public Products.
    if (
      resolution.kind !== 'RESOLVED' ||
      (resolution.outcome === 'ELIGIBLE' &&
        resolution.evidence.maximalCandidates.some(({ audience }) => audience.kind !== 'SHARED'))
    ) {
      return { outcome: 'UNESTABLISHED' } as const;
    }
    yield* verifySet(transaction, set);
    const evidence = yield* unavailable(
      Schema.decodeUnknownEffect(Schema.toType(AssortmentDecisionEvidenceSchema))({
        ...commonEvidence,
        ...boundaryEvidence,
        candidates: resolution.evidence.candidates,
        factCurrentness: [...resolution.evidence.factCurrentness, ...ownerCurrentness(facts, retail)],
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
    return { outcome: resolution.outcome, proof } as const;
  },
);

export const produceDiscoveryDisclosure = Effect.fn('AssortmentDiscovery.disclose')(function* disclose(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  context: AssortmentDiscoveryDisclosureContext,
  products: readonly { readonly facts: ProductFacts; readonly productRef: CatalogProductRef }[],
  retail?: SignedInStorefrontDiscoveryContext,
) {
  const excludedProductRefs: CatalogProductRef[] = [];
  const decisionIds = new Set<string>();
  const inclusions = yield* Effect.forEach(
    products,
    Effect.fnUntraced(function* project({ facts, productRef }: (typeof products)[number]) {
      const decision = yield* resolveDiscoveryVisibility(transaction, scope, context, productRef, facts, retail);
      if (retail !== undefined) {
        if (
          decision.outcome === 'UNESTABLISHED' ||
          !isCanonicalAssortmentOwnerId(decision.proof.evidenceRef.resourceId)
        ) {
          return yield* discoveryDisclosureUnavailable();
        }
        decisionIds.add(decision.proof.evidenceRef.resourceId);
        if (decision.outcome === 'INELIGIBLE') {
          excludedProductRefs.push(productRef);
        }
      }
      if (decision.outcome !== 'ELIGIBLE') {
        return [];
      }
      const coverage = { context, productRef, proof: decision.proof, state: 'ESTABLISHED' as const };
      const inclusion = yield* checkAssortmentSearchProjectionInclusion({
        context,
        entry: { context, coverage, productRef, verification: 'ESTABLISHED' },
        productRef,
      });
      return inclusion.decision === 'INCLUDE' ? [inclusion] : [];
    }),
    { concurrency: 1 },
  );
  const disclosure = { context, inclusions: inclusions.flat() };
  if (retail === undefined) {
    return disclosure;
  }
  // Every Product needs its own persisted decision. A failed projection is not an exclusion.
  if (
    decisionIds.size !== products.length ||
    disclosure.inclusions.length + excludedProductRefs.length !== products.length
  ) {
    return yield* discoveryDisclosureUnavailable();
  }
  return { ...disclosure, excludedProductRefs };
});
