import { Context, Effect, Option, Predicate, Result, Schema } from 'effect';

import {
  AssortmentBoundaryResolutionInputSchema,
  resolveAssortmentBoundary,
} from '../../shared/domain/boundary-resolution.ts';
import {
  AssortmentCatalogSelectionSchema,
  AssortmentConfigurationConflictError,
  AssortmentDecisionEvidenceSchema,
  AssortmentDecisionSubjectSchema,
  AssortmentDependencyFailureError,
  AssortmentGovernedDecisionSchema,
  AssortmentOwnerModuleIdSchema,
  AssortmentPurchaseConstituentSchema,
  AssortmentPurchaseRequestSchema,
} from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentBoundaryPath,
  AssortmentCandidate,
  AssortmentDecisionEvidence,
  AssortmentDecisionSubject,
  AssortmentGovernedDecision,
  AssortmentPurchaseConstituent,
  AssortmentPurchaseRequest,
  AssortmentSetCompletenessEvidence,
  AssortmentTrustedCommerceContext,
} from '../../shared/domain/decision-contracts.ts';
import { constructAssortmentSuccessfulAttemptEvidence } from '../../shared/domain/decision-evidence.ts';
import type { AssortmentSuccessfulAttemptDecisionEvidence } from '../../shared/domain/decision-evidence.ts';
import {
  ASSORTMENT_ORDINARY_CANDIDATE_SET,
  AssortmentApplicableBoundaryQueryV1Schema,
  AssortmentOrdinaryCandidateQueryV1Schema,
} from '../../shared/domain/decision-set-query.ts';
import type {
  AssortmentApplicableBoundaryQueryV1,
  AssortmentCompleteOrdinaryCandidateSetV1,
  AssortmentOrdinaryCandidateQueryV1,
  AssortmentCompleteDecisionSetV1Schema,
} from '../../shared/domain/decision-set-query.ts';
import { revalidateAssortmentAttempt } from '../../shared/domain/final-revalidation.ts';
import type { AssortmentRevalidationAttempt } from '../../shared/domain/final-revalidation.ts';
import {
  AssortmentOrdinaryResolutionInputSchema,
  resolveAssortmentOrdinary,
} from '../../shared/domain/ordinary-resolution.ts';
import type { AssortmentOrdinaryResolutionInput } from '../../shared/domain/ordinary-resolution.ts';
import { assortmentPurchaseConstituentRequest } from '../../shared/domain/ports/decision-evaluation.ts';
import type {
  AssortmentDecisionSourcePort,
  AssortmentOwnedPurchaseConstituentDecision,
  AssortmentOwnedPurchaseDecision,
  AssortmentPurchaseEvaluationRequest,
  AssortmentTrustedReadScope,
} from '../../shared/domain/ports/decision-evaluation.ts';
import {
  AssortmentCatalogSelectionRequestSchema,
  AssortmentCommerceMembershipPredicate,
  AssortmentOwnerEvidence,
  AssortmentSetCompletenessResultSchema,
} from '../../shared/domain/ports/owner-evidence.ts';
import type {
  AssortmentCategoryClassification,
  AssortmentCustomerGroupMembershipSet,
  AssortmentOwnerFailure,
  AssortmentSetCompositionResolution,
} from '../../shared/domain/ports/owner-evidence.ts';
import { constituentsFrom, resolveAssortmentSetPurchase } from '../../shared/domain/set-purchase-composition.ts';
import type { AssortmentEvaluatedConstituent } from '../../shared/domain/set-purchase-composition.ts';

/** The whole of one attempt is rebuilt at most this often when a proof it rests on changes under it. */
export const PURCHASE_REVALIDATION_ATTEMPTS = 2;

type BoundarySet = Extract<
  typeof AssortmentCompleteDecisionSetV1Schema.Type,
  { readonly kind: 'COMPLETE_BOUNDARY_SET' }
>;

/**
 * Assortment's own decision sets, read in the caller's transaction: the complete Closed Assortment Boundary set of an
 * identified subject and the complete ordinary Candidate set of one exact decision. A set that cannot be proven now
 * is a failed read, never an empty one.
 */
export class AssortmentPurchaseDecisionSets extends Context.Service<
  AssortmentPurchaseDecisionSets,
  {
    readonly boundaries: (
      query: AssortmentApplicableBoundaryQueryV1,
    ) => Effect.Effect<BoundarySet, AssortmentOwnerFailure>;
    readonly candidates: (
      query: AssortmentOrdinaryCandidateQueryV1,
    ) => Effect.Effect<AssortmentCompleteOrdinaryCandidateSetV1, AssortmentOwnerFailure>;
  }
>()('@app/assortment/services/purchase-decision-source/AssortmentPurchaseDecisionSets') {}

export type PurchaseEnvironment = AssortmentOwnerEvidence | AssortmentPurchaseDecisionSets;

/** What the PURCHASE source asks of its environment: Assortment's decision sets and every other owner's evidence. */
export type AssortmentPurchaseSourceContext = Context.Context<PurchaseEnvironment>;

export const ownerModuleId = Result.getOrThrow(
  Schema.decodeResult(AssortmentOwnerModuleIdSchema)('commerce.assortment'),
);

/** The one way this source says it cannot establish an outcome: never an outcome of its own. */
export const cannotVerify = (cause?: unknown): AssortmentOwnerFailure => {
  const failure = new AssortmentDependencyFailureError({
    code: 'DEPENDENCY_FAILURE',
    ownerModuleId,
    retryable: true,
    safeReasonCode: 'DEPENDENCY_UNAVAILABLE',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const decode = <A, I, Input>(schema: Schema.Codec<A, I>, input: Input) =>
  Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError(cannotVerify));

const subjectEquivalence = Schema.toEquivalence(AssortmentDecisionSubjectSchema);
const selectionEquivalence = Schema.toEquivalence(AssortmentCatalogSelectionSchema);
const constituentEquivalence = Schema.toEquivalence(AssortmentPurchaseConstituentSchema);

const refKey = (reference: {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}) => `${reference.tenantId}/${reference.moduleId}/${reference.resourceType}/${reference.resourceId}`;

const contextMatchesScope = (context: AssortmentTrustedCommerceContext, scope: AssortmentTrustedReadScope) =>
  context.tenantId === scope.tenantId &&
  context.sellingLegalEntityRef.tenantId === scope.tenantId &&
  context.sellingLegalEntityRef.resourceId === scope.legalEntityId;

const deepFreeze = <Value>(value: Value, seen = new Set<object>()): Value => {
  if (Predicate.isObjectOrArray(value) && !seen.has(value)) {
    seen.add(value);
    for (const nested of Object.values(value)) {
      deepFreeze(nested, seen);
    }
    Object.freeze(value);
  }
  return value;
};

const identifiedSubject = (subject: AssortmentDecisionSubject) =>
  subject.kind === 'IDENTIFIED' ? Option.some(subject.subject) : Option.none();

/**
 * The subject as its owner states it; any difference from the asked subject is a foreign or stale subject.
 *
 * OPEN (#1952): this proves only that the owner's answer equals the asked subject. It does not prove that the caller
 * (principal, session) is entitled to act as that subject; closing that needs the #703 port to carry the authenticated
 * principal, and foreign ports are not changed here.
 */
export const establishSubject = Effect.fn('AssortmentPurchaseSource.establishSubject')(function* establishSubject(
  subject: AssortmentDecisionSubject,
  tenantId: AssortmentTrustedCommerceContext['tenantId'],
) {
  const ownerEvidence = yield* AssortmentOwnerEvidence;
  const stated =
    subject.kind === 'GUEST_PURCHASE_CONTEXT'
      ? yield* ownerEvidence.resolveGuestPurchaseContext({ guestEvidence: subject.guestEvidence, tenantId })
      : yield* ownerEvidence.resolveSubject({ subject, tenantId });
  return subjectEquivalence(stated, subject) ? stated : yield* Effect.fail(cannotVerify());
});

/**
 * The exact Selection as Catalog states it. A Variant that belongs to another Product, a Set offered as an atomic
 * Variant, or another package revision is a different Selection: it is never decided on the asked one's rules.
 */
export const confirmSelection = Effect.fn('AssortmentPurchaseSource.confirmSelection')(function* confirmSelection(
  selection: AssortmentPurchaseConstituent['catalogSelection'],
  tenantId: AssortmentTrustedCommerceContext['tenantId'],
) {
  const ownerEvidence = yield* AssortmentOwnerEvidence;
  const asked = yield* decode(Schema.toType(AssortmentCatalogSelectionRequestSchema), { selection, tenantId });
  const stated = yield* ownerEvidence.resolveCatalogSelection(asked);
  return selectionEquivalence(stated.selection, selection) ? stated : yield* Effect.fail(cannotVerify());
});

export interface Queried {
  readonly boundary: Option.Option<AssortmentApplicableBoundaryQueryV1>;
  readonly ordinary: AssortmentOrdinaryCandidateQueryV1;
}

export const queriesFor = Effect.fn('AssortmentPurchaseSource.queriesFor')(function* queriesFor(
  request: AssortmentPurchaseRequest,
  constituent: AssortmentPurchaseConstituent,
) {
  const { trustedContext } = request;
  const shared = {
    decisionPurpose: 'PURCHASE' as const,
    legalEntityId: trustedContext.sellingLegalEntityRef.resourceId,
    operationTime: trustedContext.operationTime,
    tenantId: trustedContext.tenantId,
    trustedContext,
    version: 1 as const,
  };
  const target = { kind: 'CATALOG_SELECTION' as const, selection: constituent.catalogSelection };
  const ordinary = yield* decode(Schema.toType(AssortmentOrdinaryCandidateQueryV1Schema), {
    ...shared,
    kind: 'ORDINARY_CANDIDATES',
    subject: request.subject,
    target,
  });
  const subject = identifiedSubject(request.subject);
  if (Option.isNone(subject)) {
    return { boundary: Option.none<AssortmentApplicableBoundaryQueryV1>(), ordinary } satisfies Queried;
  }
  const boundary = yield* decode(Schema.toType(AssortmentApplicableBoundaryQueryV1Schema), {
    ...shared,
    kind: 'APPLICABLE_BOUNDARIES',
    subject: subject.value,
    target,
  });
  return { boundary: Option.some(boundary), ordinary } satisfies Queried;
});

/** The classification of the exact Product, asked of Catalog only when a CATEGORY selector can matter. */
const classificationOf = Effect.fn('AssortmentPurchaseSource.classificationOf')(function* classificationOf(
  constituent: AssortmentPurchaseConstituent,
  context: AssortmentTrustedCommerceContext,
) {
  const ownerEvidence = yield* AssortmentOwnerEvidence;
  return yield* ownerEvidence.resolveCategoryClassification({
    productRef: constituent.catalogSelection.productRef,
    tenantId: context.tenantId,
    trustedAt: context.operationTime,
  });
});

const indeterminate = (failure: Extract<AssortmentGovernedDecision, { outcome: 'INDETERMINATE' }>['failure']) =>
  ({ failure, outcome: 'INDETERMINATE' }) satisfies AssortmentGovernedDecision;

interface EvidenceParts {
  readonly boundaryPath: Option.Option<NonNullable<AssortmentDecisionEvidence['boundaryPath']>>;
  readonly candidates: Option.Option<NonNullable<AssortmentDecisionEvidence['candidates']>>;
  readonly factCurrentness: AssortmentDecisionEvidence['factCurrentness'];
  readonly setCompleteness: readonly AssortmentSetCompletenessEvidence[];
}

/** One constituent of one request: what every stage of its decision is asked about. */
interface Attempt {
  readonly constituent: AssortmentPurchaseConstituent;
  readonly queries: Queried;
  readonly request: AssortmentPurchaseRequest;
}

/** The evidence of the exact request a decision answers, checked against its schema. */
const evidenceFor = Effect.fn('AssortmentPurchaseSource.evidenceFor')(function* evidenceFor(
  { constituent, request }: Pick<Attempt, 'constituent' | 'request'>,
  parts: EvidenceParts,
) {
  const base = {
    factCurrentness: parts.factCurrentness,
    operationTime: request.trustedContext.operationTime,
    setCompleteness: parts.setCompleteness,
    subject: request.subject,
    target: { kind: 'CATALOG_SELECTION', selection: constituent.catalogSelection },
    trustedContext: request.trustedContext,
  } as const;
  const withBoundary = Option.match(parts.boundaryPath, {
    onNone: () => base,
    onSome: (boundaryPath) => ({ ...base, boundaryPath }),
  });
  const evidence = Option.match(parts.candidates, {
    onNone: () => withBoundary,
    onSome: (candidates) => ({ ...withBoundary, candidates }),
  });
  return yield* decode(Schema.toType(AssortmentDecisionEvidenceSchema), evidence);
});

/** An authoritative decision with the evidence of the exact request it answers. */
const decided = Effect.fn('AssortmentPurchaseSource.decided')(function* decided(
  outcome: 'ELIGIBLE' | 'INELIGIBLE',
  attempt: Pick<Attempt, 'constituent' | 'request'>,
  parts: EvidenceParts,
) {
  return yield* decode(Schema.toType(AssortmentGovernedDecisionSchema), {
    evidence: yield* evidenceFor(attempt, parts),
    outcome,
  });
});

const classificationParts = (classification: Option.Option<AssortmentCategoryClassification>) => ({
  completeness: Option.match(classification, { onNone: () => [], onSome: (found) => [found.completeness] }),
  currentness: Option.match(classification, { onNone: () => [], onSome: (found) => found.currentness }),
});

/** The Closed Assortment Boundary of an identified subject, or the reason it cannot be stated. */
const boundaryPathOf = Effect.fn('AssortmentPurchaseSource.boundaryPathOf')(function* boundaryPathOf(
  { constituent, request }: Pick<Attempt, 'constituent' | 'request'>,
  query: AssortmentApplicableBoundaryQueryV1,
  subject: Extract<AssortmentDecisionSubject, { kind: 'IDENTIFIED' }>['subject'],
) {
  const sets = yield* AssortmentPurchaseDecisionSets;
  const set = yield* sets.boundaries(query);
  const resolve = Effect.fn('AssortmentPurchaseSource.resolveBoundary')(function* resolveBoundary(
    classification: Option.Option<AssortmentCategoryClassification>,
  ) {
    const base = {
      boundaries: set.boundaries,
      completeness: set.completeness,
      decisionPurpose: 'PURCHASE',
      subject,
      target: { kind: 'CATALOG_SELECTION', selection: constituent.catalogSelection },
      tenantId: request.trustedContext.tenantId,
      trustedContext: request.trustedContext,
    } as const;
    const input = Option.match(classification, {
      onNone: () => base,
      onSome: (categoryClassification) => ({ ...base, categoryClassification }),
    });
    return resolveAssortmentBoundary(yield* decode(Schema.toType(AssortmentBoundaryResolutionInputSchema), input));
  });
  const first = yield* resolve(Option.none());
  if (first.kind !== 'INDETERMINATE' || first.reason !== 'CATEGORY_SET_INCOMPLETE') {
    return { classification: Option.none<AssortmentCategoryClassification>(), resolution: first };
  }
  const classification = Option.some(yield* classificationOf(constituent, request.trustedContext));
  return { classification, resolution: yield* resolve(classification) };
});

/** The facts of Assortment's own Bindings and Rule Revisions that the participating Candidates rest on. */
const participatingFacts = (
  candidates: readonly AssortmentCandidate[],
  set: AssortmentCompleteOrdinaryCandidateSetV1,
) => {
  const participating = new Set(
    candidates.flatMap((candidate) => [
      refKey(candidate.bindingRef),
      refKey(candidate.ruleRevision.sourceRef),
      ...(candidate.stableRuleRef === undefined ? [] : [refKey(candidate.stableRuleRef)]),
    ]),
  );
  return [
    ...new Map(
      set.factCurrentness.flatMap((fact) =>
        participating.has(refKey(fact.factRef)) ? [[refKey(fact.factRef), fact] as const] : [],
      ),
    ).values(),
  ];
};

/** The Boundary stage of one constituent: a decision when the Boundary alone settles it, else what the next stage needs. */
const boundaryStage = Effect.fn('AssortmentPurchaseSource.boundaryStage')(function* boundaryStage(attempt: Attempt) {
  const { constituent, queries, request } = attempt;
  const subject = identifiedSubject(request.subject);
  if (Option.isNone(queries.boundary) || Option.isNone(subject)) {
    return {
      boundaryPath: Option.none<AssortmentBoundaryPath>(),
      classification: Option.none<AssortmentCategoryClassification>(),
    };
  }
  const { classification, resolution } = yield* boundaryPathOf(
    { constituent, request },
    queries.boundary.value,
    subject.value,
  );
  if (resolution.kind === 'INDETERMINATE') {
    return { decision: indeterminate(cannotVerify()) };
  }
  if (resolution.kind === 'BOUNDARY_CONFIGURATION_CONFLICT') {
    return {
      decision: indeterminate(
        new AssortmentConfigurationConflictError({
          code: 'CONFIGURATION_CONFLICT',
          conflictKind: 'BOUNDARY',
          safeReasonCode: 'CONFIGURATION_CONFLICT',
        }),
      ),
    };
  }
  if (resolution.kind === 'UNIQUE_MAXIMAL_BOUNDARY' && !resolution.admitted) {
    const parts = classificationParts(classification);
    return {
      decision: yield* decided('INELIGIBLE', attempt, {
        boundaryPath: Option.some(resolution),
        candidates: Option.none(),
        factCurrentness: parts.currentness,
        setCompleteness: [resolution.completeness, ...parts.completeness],
      }),
    };
  }
  return { boundaryPath: Option.some(resolution), classification };
});

/** A decision and, when ordinary resolution decided it, the exact input that resolution was given. */
interface Built {
  readonly decision: AssortmentGovernedDecision;
  readonly ordinaryInput: Option.Option<AssortmentOrdinaryResolutionInput>;
}

const withoutOrdinaryInput = (decision: AssortmentGovernedDecision): Built => ({
  decision,
  ordinaryInput: Option.none(),
});

/**
 * One constituent through Boundary then ordinary resolution. Only a proven outcome is ELIGIBLE or INELIGIBLE: a missing,
 * conflicting or unprovable rule set, membership, classification or proof is INDETERMINATE, never an allow by default.
 */
const buildDecision = Effect.fn('AssortmentPurchaseSource.buildDecision')(function* buildDecision(
  attempt: Attempt,
): Effect.fn.Return<Built, AssortmentOwnerFailure, PurchaseEnvironment> {
  const { constituent, queries, request } = attempt;
  const ownerEvidence = yield* AssortmentOwnerEvidence;
  const sets = yield* AssortmentPurchaseDecisionSets;
  const { trustedContext } = request;
  const boundary = yield* boundaryStage(attempt);
  if ('decision' in boundary) {
    return withoutOrdinaryInput(boundary.decision);
  }
  const { boundaryPath } = boundary;
  let { classification } = boundary;

  const set = yield* sets.candidates(queries.ordinary);
  const retail = Option.filter(
    identifiedSubject(request.subject),
    (subject) => subject.kind === 'RETAIL_CUSTOMER_PROFILE',
  );
  const memberships = yield* Option.match(retail, {
    onNone: () => Effect.succeed(Option.none<AssortmentCustomerGroupMembershipSet>()),
    onSome: (subject) =>
      ownerEvidence
        .resolveCustomerGroupMemberships({
          asOf: trustedContext.operationTime,
          profileRef: subject.profileRef,
          tenantId: trustedContext.tenantId,
        })
        .pipe(Effect.map(Option.some)),
  });
  if (Option.isNone(classification) && set.candidates.some(({ selector }) => selector.kind === 'CATEGORY')) {
    classification = Option.some(yield* classificationOf(constituent, trustedContext));
  }
  const base = {
    candidates: set.candidates,
    completeness: set.completeness,
    decisionPurpose: 'PURCHASE',
    factCurrentness: set.factCurrentness,
    subject: request.subject,
    target: { kind: 'CATALOG_SELECTION', selection: constituent.catalogSelection },
    tenantId: trustedContext.tenantId,
    trustedContext,
  } as const;
  const withClassification = Option.match(classification, {
    onNone: () => base,
    onSome: (categoryClassification) => ({ ...base, categoryClassification }),
  });
  const input = Option.match(memberships, {
    onNone: () => withClassification,
    onSome: (found) => ({ ...withClassification, memberships: found }),
  });
  const ordinaryInput = yield* decode(Schema.toType(AssortmentOrdinaryResolutionInputSchema), input);
  const resolution = resolveAssortmentOrdinary(ordinaryInput);
  if (resolution.kind === 'INDETERMINATE') {
    return withoutOrdinaryInput(indeterminate(cannotVerify()));
  }
  if (resolution.kind === 'MISSING_CONFIGURATION' || resolution.kind === 'CONFIGURATION_CONFLICT') {
    return withoutOrdinaryInput(indeterminate(resolution.failure));
  }
  const { candidates } = resolution.evidence;
  // A group Candidate that did not match (a DENY for a group the customer is not in) still rests on the membership
  // proof: the proof must stay in the evidence so revalidation re-asks it, whatever the participating Candidates are.
  const groupAudience = set.candidates.some(({ audience }) => audience.kind === 'COMMERCE_CUSTOMER_GROUP');
  const classified = classificationParts(classification);
  const decision = yield* decided(resolution.outcome, attempt, {
    boundaryPath,
    candidates: Option.some(candidates),
    factCurrentness: [...participatingFacts(candidates, set), ...classified.currentness],
    setCompleteness: [
      ...Option.match(boundaryPath, { onNone: () => [], onSome: (path) => [path.completeness] }),
      resolution.evidence.completeness,
      ...Option.match(memberships, {
        onNone: () => [],
        onSome: (found) => (groupAudience ? [found.completeness] : []),
      }),
      ...classified.completeness,
    ],
  });
  return { decision, ordinaryInput: Option.some(ordinaryInput) } satisfies Built;
});

/**
 * The proofs a decision rests on, asked again. Assortment's own decision sets are re-read now, so a Binding, Rule
 * Revision or Boundary that changed since the attempt was built answers differently. Every other owner answers for
 * itself.
 */
export const revalidationEvidence = Effect.fn('AssortmentPurchaseSource.revalidationEvidence')(
  function* revalidationEvidence(queries: Queried) {
    const ownerEvidence = yield* AssortmentOwnerEvidence;
    const sets = yield* AssortmentPurchaseDecisionSets;
    const verifyFactCurrentness = Effect.fn('AssortmentPurchaseSource.verifyFactCurrentness')(
      function* verifyFactCurrentness(request: Parameters<typeof ownerEvidence.verifyFactCurrentness>[0]) {
        const set = yield* sets.candidates(queries.ordinary);
        const found = set.factCurrentness.find((fact) => refKey(fact.factRef) === refKey(request.factRef));
        if (found !== undefined) {
          return { evidence: found, observedAt: request.observedAt };
        }
        // Assortment's own fact that is gone on the re-read has changed; no other owner is asked about it.
        return request.factRef.moduleId === ownerModuleId
          ? {
              evidence: {
                factRef: request.factRef,
                proof: { evidenceRef: request.factRef, ownerModuleId },
                state: 'STALE' as const,
              },
              observedAt: request.observedAt,
            }
          : yield* ownerEvidence.verifyFactCurrentness(request);
      },
    );
    const verifySetCompleteness = Effect.fn('AssortmentPurchaseSource.verifySetCompleteness')(
      function* verifySetCompleteness(request: Parameters<typeof ownerEvidence.verifySetCompleteness>[0]) {
        const sameSet = ({ predicate, scope }: AssortmentSetCompletenessEvidence) =>
          predicate === request.predicate && scope === request.scope;
        if (Option.isSome(queries.boundary)) {
          const boundary = yield* sets.boundaries(queries.boundary.value);
          if (sameSet(boundary.completeness.evidence)) {
            return yield* decode(Schema.toType(AssortmentSetCompletenessResultSchema), {
              evidence: boundary.completeness.evidence,
            });
          }
        }
        if (request.predicate === ASSORTMENT_ORDINARY_CANDIDATE_SET.predicate) {
          const ordinary = yield* sets.candidates(queries.ordinary);
          if (sameSet(ordinary.completeness.evidence)) {
            return yield* decode(Schema.toType(AssortmentSetCompletenessResultSchema), {
              evidence: ordinary.completeness.evidence,
            });
          }
        }
        return yield* ownerEvidence.verifySetCompleteness(request);
      },
    );
    return { resolveSetComposition: ownerEvidence.resolveSetComposition, verifyFactCurrentness, verifySetCompleteness };
  },
);

export const profileOf = (subject: AssortmentDecisionSubject) => {
  if (subject.kind !== 'IDENTIFIED') {
    return Option.none();
  }
  return Option.some(
    subject.subject.kind === 'RETAIL_CUSTOMER_PROFILE' ? subject.subject.profileRef : subject.subject.counterpartyRef,
  );
};

/** The owner questions that re-ask every proof a decision's evidence rests on. */
export const revalidationRequests = (
  request: Pick<AssortmentPurchaseRequest, 'subject' | 'trustedContext'>,
  productRef: AssortmentPurchaseConstituent['catalogSelection']['productRef'],
  evidence: AssortmentDecisionEvidence | undefined,
) => {
  const { operationTime, tenantId } = request.trustedContext;
  return {
    factRequests: (evidence?.factCurrentness ?? []).map(({ factRef }) => ({
      factRef,
      observedAt: operationTime,
      tenantId,
    })),
    setRequests: (evidence?.setCompleteness ?? []).map(({ predicate, scope }) => ({
      asOf: operationTime,
      predicate,
      scope,
      scopeRef:
        predicate === AssortmentCommerceMembershipPredicate
          ? Option.getOrElse(profileOf(request.subject), () => productRef)
          : productRef,
      tenantId,
    })),
  };
};

/** One constituent's decision and the ordinary input of the attempt that was published, if one was. */
interface DecidedConstituent extends Built {
  readonly constituent: AssortmentPurchaseConstituent;
}

/** One constituent's attempt: built, then rebuilt only while a proof under it changes, up to the attempt limit. */
const decideConstituent = Effect.fn('AssortmentPurchaseSource.decideConstituent')(function* decideConstituent(
  request: AssortmentPurchaseRequest,
  constituent: AssortmentPurchaseConstituent,
  composition?: AssortmentSetCompositionResolution,
) {
  yield* confirmSelection(constituent.catalogSelection, request.trustedContext.tenantId);
  const queries = yield* queriesFor(request, constituent);
  const ownerEvidence = yield* revalidationEvidence(queries);
  const environment = yield* Effect.context<PurchaseEnvironment>();
  const { productRef } = constituent.catalogSelection;
  const { tenantId } = request.trustedContext;
  // Every built attempt in order: the published decision is the one of the attempt number revalidation reports.
  const builtAttempts: Built[] = [];
  const result = yield* revalidateAssortmentAttempt({
    buildAttempt: Effect.fn('AssortmentPurchaseSource.attempt')(function* attempt() {
      const built = yield* buildDecision({ constituent, queries, request }).pipe(Effect.provideContext(environment));
      builtAttempts.push(built);
      const { decision } = built;
      const attempted = {
        decision,
        ...revalidationRequests(request, productRef, decision.evidence),
      } satisfies AssortmentRevalidationAttempt;
      // A Set's root also re-asks its pinned composition: a changed composition discards the attempt.
      return composition === undefined
        ? attempted
        : {
            ...attempted,
            compositionRequest: { selection: constituent.catalogSelection, tenantId },
            compositionResolution: composition,
          };
    }),
    maxAttempts: PURCHASE_REVALIDATION_ATTEMPTS,
    ownerEvidence,
  }).pipe(Effect.mapError(cannotVerify));
  const published = result.kind === 'PUBLISHED' ? builtAttempts[result.attempts - 1] : undefined;
  return {
    constituent,
    decision: result.decision,
    ordinaryInput: published?.decision === result.decision ? published.ordinaryInput : Option.none(),
  } satisfies DecidedConstituent;
});

const ownedConstituent = (
  request: AssortmentPurchaseRequest,
  { constituent, decision }: AssortmentEvaluatedConstituent,
): AssortmentOwnedPurchaseConstituentDecision => ({
  constituent,
  decision,
  request: assortmentPurchaseConstituentRequest(request, constituent),
});

/**
 * One Current PURCHASE decision as its owner made it: the owned decision, the successful-attempt evidence it was
 * accepted as (absent when INDETERMINATE), and the ordinary input of every constituent ordinary resolution decided.
 */
export interface AssortmentCurrentPurchaseDecision {
  readonly accepted: Option.Option<AssortmentSuccessfulAttemptDecisionEvidence>;
  readonly ordinaryInputs: readonly Readonly<{
    readonly constituent: AssortmentPurchaseConstituent;
    readonly ordinaryInput: AssortmentOrdinaryResolutionInput;
  }>[];
  readonly owned: AssortmentOwnedPurchaseDecision;
}

const ordinaryInputsOf = (
  constituents: readonly DecidedConstituent[],
): AssortmentCurrentPurchaseDecision['ordinaryInputs'] =>
  constituents.flatMap(({ constituent, ordinaryInput }) =>
    Option.match(ordinaryInput, {
      onNone: () => [],
      onSome: (input) => [{ constituent, ordinaryInput: input }],
    }),
  );

/** A decision an owner could not complete has no evidence; it is still immutable and still an outcome, INDETERMINATE. */
const indeterminateOwned = (
  request: AssortmentPurchaseRequest,
  decision: Extract<AssortmentGovernedDecision, { outcome: 'INDETERMINATE' }>,
): AssortmentCurrentPurchaseDecision => ({
  accepted: Option.none(),
  ordinaryInputs: [],
  owned: deepFreeze({ constituents: [], decision, request, safeReasonCode: decision.failure.safeReasonCode }),
});

const resolveSingle = Effect.fn('AssortmentPurchaseSource.resolveSingle')(function* resolveSingle(
  request: AssortmentPurchaseRequest,
) {
  const single = yield* decideConstituent(request, request.constituent);
  const { decision } = single;
  if (decision.outcome === 'INDETERMINATE') {
    return indeterminateOwned(request, decision);
  }
  const accepted = yield* constructAssortmentSuccessfulAttemptEvidence({ decision, request }).pipe(
    Effect.mapError(cannotVerify),
  );
  return {
    accepted: Option.some(accepted),
    ordinaryInputs: ordinaryInputsOf([single]),
    owned: {
      constituents: [{ constituent: request.constituent, decision: accepted.decision, request }],
      decision: accepted.decision,
      request,
    },
  } satisfies AssortmentCurrentPurchaseDecision;
});

/**
 * A pinned Set: the Set itself and every required component, each its own PURCHASE in this one context, composed by
 * the owner's conjunction. Evaluation stops at the first authoritative INELIGIBLE and invents no sibling outcome.
 */
const resolveSet = Effect.fn('AssortmentPurchaseSource.resolveSet')(function* resolveSet(
  request: AssortmentPurchaseRequest,
) {
  const ownerEvidence = yield* AssortmentOwnerEvidence;
  const composition = yield* ownerEvidence.resolveSetComposition({
    selection: request.constituent.catalogSelection,
    tenantId: request.trustedContext.tenantId,
  });
  // The pinned revision is checked before any constituent is read; a Set that is not the pinned one is not evaluated.
  const pinned = resolveAssortmentSetPurchase({ composition, request }, () => indeterminate(cannotVerify()));
  if (
    pinned.kind === 'INDETERMINATE' &&
    (pinned.reason === 'COMPOSITION_REVISION_MISMATCH' || pinned.reason === 'INVALID_SET_PURCHASE_REQUEST')
  ) {
    return indeterminateOwned(request, indeterminate(cannotVerify(pinned.reason)));
  }
  const evaluated = yield* Effect.reduce(
    constituentsFrom(request, composition),
    (): readonly DecidedConstituent[] => [],
    (done, constituent) =>
      done.some(({ decision }) => decision.outcome === 'INELIGIBLE')
        ? Effect.succeed(done)
        : decideConstituent(
            request,
            constituent,
            selectionEquivalence(constituent.catalogSelection, request.constituent.catalogSelection)
              ? composition
              : undefined,
          ).pipe(Effect.map((next): readonly DecidedConstituent[] => [...done, next])),
  );
  const resolution = resolveAssortmentSetPurchase({ composition, request }, (asked) => {
    const found = evaluated.find(({ constituent }) => constituentEquivalence(constituent, asked.constituent));
    return found === undefined ? indeterminate(cannotVerify()) : found.decision;
  });
  if (resolution.kind === 'INDETERMINATE') {
    const reason = resolution.reason === 'CONSTITUENT_INDETERMINATE' ? undefined : resolution.reason;
    return indeterminateOwned(request, indeterminate(cannotVerify(reason)));
  }
  const root = resolution.evidence.evaluated.find(
    ({ constituent }) =>
      constituent.role === 'TOP_LEVEL' &&
      selectionEquivalence(constituent.catalogSelection, request.constituent.catalogSelection),
  );
  // Without an evaluated root only the identity of the Set is retained, never a successful root path.
  const summary = yield* evidenceFor(
    { constituent: request.constituent, request },
    { boundaryPath: Option.none(), candidates: Option.none(), factCurrentness: [], setCompleteness: [] },
  );
  const accepted = yield* constructAssortmentSuccessfulAttemptEvidence({
    decision: { evidence: root?.decision.evidence ?? summary, outcome: resolution.kind },
    request,
    setResolution: resolution,
  }).pipe(Effect.mapError(cannotVerify));
  return {
    accepted: Option.some(accepted),
    ordinaryInputs: ordinaryInputsOf(evaluated),
    owned: {
      constituents: resolution.evidence.evaluated.map((item) => ownedConstituent(request, item)),
      decision: accepted.decision,
      request,
    },
  } satisfies AssortmentCurrentPurchaseDecision;
});

/**
 * Assortment's own Current PURCHASE decision of a canonical request whose trusted context is already established: the
 * subject and the Selection are asked of their owners, then the Selection is decided simply or as its pinned Set.
 */
export const decideAssortmentPurchaseNow = Effect.fn('AssortmentPurchaseSource.decideNow')(function* decideNow(
  request: AssortmentPurchaseRequest,
) {
  yield* establishSubject(request.subject, request.trustedContext.tenantId);
  // The kind (simple or Set) is the confirmed one's: a Set offered as atomic must not skip its components.
  yield* confirmSelection(request.constituent.catalogSelection, request.trustedContext.tenantId);
  return yield* request.constituent.catalogSelection.variantKind === 'SET'
    ? resolveSet(request)
    : resolveSingle(request);
});

const canonicalRequest = Effect.fn('AssortmentPurchaseSource.canonicalRequest')(function* canonicalRequest(
  evaluation: AssortmentPurchaseEvaluationRequest,
  scope: AssortmentTrustedReadScope,
) {
  const ownerEvidence = yield* AssortmentOwnerEvidence;
  const trustedContext = yield* ownerEvidence.resolveTrustedCommerceContext({
    trustedContextRef: evaluation.trustedContextRef,
  });
  if (!contextMatchesScope(trustedContext, scope)) {
    return yield* Effect.fail(cannotVerify());
  }
  const base = {
    constituent: evaluation.constituent,
    decisionPurpose: 'PURCHASE',
    subject: evaluation.subject,
    trustedContext,
  } as const;
  const withPrincipal =
    evaluation.principalRef === undefined ? base : { ...base, principalRef: evaluation.principalRef };
  const request =
    evaluation.setComposition === undefined
      ? withPrincipal
      : { ...withPrincipal, setComposition: evaluation.setComposition };
  return yield* decode(Schema.toType(AssortmentPurchaseRequestSchema), request);
});

/**
 * Assortment's own PURCHASE decision for the exact Catalog Selection of an authorized subject, as ELIGIBLE,
 * INELIGIBLE or INDETERMINATE: Guest, Retail Customer and Counterparty Buyer, simple or composed. Visibility is not a
 * PURCHASE and stays unanswered here.
 */
export const makeAssortmentPurchaseDecisionSource = (
  environment: AssortmentPurchaseSourceContext,
): AssortmentDecisionSourcePort => ({
  resolvePurchase: Effect.fn('AssortmentPurchaseSource.resolvePurchase')(function* resolvePurchase(evaluation, scope) {
    const request = yield* canonicalRequest(evaluation, scope);
    const current = yield* decideAssortmentPurchaseNow(request);
    return current.owned;
  }, Effect.provideContext(environment)),
  resolveVisibility: () => Effect.fail(cannotVerify()),
});
