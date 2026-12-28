/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, effect-native/no-sync-schema-codec, effect-native/no-unbranded-identifier-schema, effect-native/prefer-match-over-tag-switch, eslint/default-case, eslint/prefer-destructuring, react-doctor/js-cache-property-access, react-doctor/js-combine-iterations, sonarjs/too-many-break-or-continue-in-loop, typescript/array-type, typescript/consistent-return, typescript/no-unsafe-type-assertion, unicorn/no-array-reduce, unicorn/no-array-sort, unicorn/switch-case-braces -- This pure, schema-validated resolver is the explicit policy decision table; tracked in: #333; remove-when: the resolver is generated from the approved quantity-policy contract. */
import { QuantityEvidenceSchema } from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import { Schema } from 'effect';
import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { CounterpartyPurchasingProfileRefSchema } from '../resources/counterparty-purchasing-profile.ts';
import { RetailCustomerProfileRefSchema } from '../resources/retail-customer-profile.ts';
import type {
  CurrentCommerceQuantityAssignment,
  CurrentCommerceQuantityPolicySet,
  CurrentCommerceQuantityRuleSet,
} from './customer-commerce-policy-administration.ts';
import type {
  CommerceQuantityBasis,
  CommerceQuantityPolicyBasis,
  CommerceQuantityPolicyScope,
  CommerceQuantitySelector,
  ExactPositiveCommerceQuantity,
  QuantityEnvelope,
} from './customer-commerce-policy.ts';
import {
  CommerceQuantityBasisSchema,
  CustomerCommercePolicyChannelIdSchema,
  CustomerCommercePolicyCommerceMarketIdSchema,
  CustomerCommercePolicyInstantSchema,
  CustomerCommercePolicySellingLegalEntityIdSchema,
  CustomerCommercePolicyStorefrontIdSchema,
  CustomerCommercePolicyTenantIdSchema,
  ExactPositiveCommerceQuantitySchema,
  QuantityEnvelopeSchema,
} from './customer-commerce-policy.ts';
import { PurchaseCandidateBindingSchema } from './purchase-candidate-binding.ts';
import { CommerceQuantityCatalogLineRequestSchema } from './commerce-quantity-catalog-port.ts';
import type {
  CurrentCommerceQuantityCatalogLine,
  CurrentCommerceQuantityCatalogSelection,
} from './commerce-quantity-catalog-port.ts';

const stableReference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed());
const exactPositiveQuantity = Schema.decodeUnknownSync(ExactPositiveCommerceQuantitySchema);
const sameCatalogSelection = Schema.toEquivalence(CatalogSelectionSchema);

const CommerceQuantityPurchasingContextSchema = Schema.Struct({
  channelId: CustomerCommercePolicyChannelIdSchema,
  commerceMarketId: CustomerCommercePolicyCommerceMarketIdSchema,
  sellingLegalEntityId: CustomerCommercePolicySellingLegalEntityIdSchema,
  storefrontId: CustomerCommercePolicyStorefrontIdSchema,
  tenantId: CustomerCommercePolicyTenantIdSchema,
});
type CommerceQuantityPurchasingContext = typeof CommerceQuantityPurchasingContextSchema.Type;

const CommerceQuantityResolutionSubjectSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('GUEST') }),
  Schema.Struct({ kind: Schema.Literal('RETAIL'), profileRef: RetailCustomerProfileRefSchema }),
  Schema.Struct({ kind: Schema.Literal('COUNTERPARTY'), profileRef: CounterpartyPurchasingProfileRefSchema }),
]);
export type CommerceQuantityResolutionSubject = typeof CommerceQuantityResolutionSubjectSchema.Type;

export const CommerceQuantityResolutionRequestSchema = Schema.Struct({
  at: CustomerCommercePolicyInstantSchema,
  /** Absent for a purchase that names a stored Cart line; present binds the answer to a pre-write candidate. */
  candidate: Schema.optionalKey(PurchaseCandidateBindingSchema),
  lines: Schema.Array(CommerceQuantityCatalogLineRequestSchema).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  purchasingContext: CommerceQuantityPurchasingContextSchema,
  subject: CommerceQuantityResolutionSubjectSchema,
}).check(
  Schema.makeFilter(({ lines, purchasingContext, subject }) => {
    const lineTenantsMatch = lines.every(
      ({ selection }) => selection.productRef.tenantId === purchasingContext.tenantId,
    );
    const profileTenantMatches = subject.kind === 'GUEST' || subject.profileRef.tenantId === purchasingContext.tenantId;
    return lineTenantsMatch && profileTenantMatches
      ? undefined
      : 'Quantity request, Catalog Selections, and Profile must belong to the purchasing Tenant';
  }),
);
type CommerceQuantityResolutionRequest = typeof CommerceQuantityResolutionRequestSchema.Type;

const CommerceQuantityConstraintEvidenceSchema = Schema.Struct({
  envelope: QuantityEnvelopeSchema,
  ruleRevisionId: stableReference,
});

const CommerceQuantityLineEvidenceSchema = Schema.Struct({
  basis: CommerceQuantityBasisSchema,
  catalogCompleteness: Schema.toEncoded(OwnerVerifiableSetCompletenessEvidenceSchema),
  catalogHierarchyRevision: stableReference,
  catalogOwnerRevision: stableReference,
  constraints: Schema.Array(CommerceQuantityConstraintEvidenceSchema),
  equivalentSelectionKey: stableReference,
  lineIds: Schema.Array(stableReference),
  normalizedQuantity: ExactPositiveCommerceQuantitySchema,
  requestedQuantity: ExactPositiveCommerceQuantitySchema,
  winningEnvelope: QuantityEnvelopeSchema,
  winningRuleRevisionId: stableReference,
});

export const CommerceQuantityPermittedSchema = Schema.TaggedStruct('COMMERCE_QUANTITY_PERMITTED', {
  assignmentCompleteness: Schema.toEncoded(OwnerVerifiableSetCompletenessEvidenceSchema),
  /** Candidate-bound evidence of this answer, present only for a candidate-bound resolution (#1950). */
  evidence: Schema.optionalKey(QuantityEvidenceSchema),
  lines: Schema.Array(CommerceQuantityLineEvidenceSchema),
  observedAt: CustomerCommercePolicyInstantSchema,
  ruleCompleteness: Schema.toEncoded(OwnerVerifiableSetCompletenessEvidenceSchema),
});

const CommerceQuantityRejectedSchema = Schema.TaggedStruct('COMMERCE_QUANTITY_REJECTED', {
  actualQuantity: ExactPositiveCommerceQuantitySchema,
  /** Candidate-bound evidence of this answer, present only for a candidate-bound resolution (#1950). */
  evidence: Schema.optionalKey(QuantityEvidenceSchema),
  limit: ExactPositiveCommerceQuantitySchema,
  lineIds: Schema.Array(stableReference),
  reason: Schema.Literals([
    'NORMALIZATION_REQUIRED',
    'BELOW_MINIMUM',
    'ABOVE_MAXIMUM',
    'NOT_MULTIPLE',
    'PHYSICAL_NOT_MULTIPLE',
  ]),
});

const CommerceQuantityMissingSchema = Schema.TaggedStruct('MISSING_COMMERCE_QUANTITY_POLICY', {
  equivalentSelectionKey: stableReference,
  lineIds: Schema.Array(stableReference),
});

const CommerceQuantityConflictingSchema = Schema.TaggedStruct('INCONSISTENT_COMMERCE_QUANTITY_POLICY', {
  equivalentSelectionKey: stableReference,
  ruleRevisionIds: Schema.Array(stableReference),
});

const CommerceQuantityBrokenAssignmentSchema = Schema.TaggedStruct('BROKEN_COMMERCE_QUANTITY_ASSIGNMENT', {
  assignmentId: stableReference,
  ruleRevisionId: stableReference,
});

const CommerceQuantityUnverifiableSchema = Schema.TaggedStruct('COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', {
  reason: Schema.Literals([
    'CATALOG_LINE_SET_MISMATCH',
    'CATALOG_SELECTION_MISMATCH',
    'CATALOG_EVIDENCE_STALE',
    'POLICY_EVIDENCE_STALE',
    'CATALOG_BASIS_STALE',
    'EQUIVALENT_SELECTION_BASIS_CONFLICT',
  ]),
});

/** The purchase-purpose context of the candidate is not the verified one: nothing is resolved for it (#1950). */
const CommerceQuantityContextRefusedSchema = Schema.TaggedStruct('COMMERCE_QUANTITY_CONTEXT_REFUSED', {
  reason: Schema.Literals(['CONTEXT_MISMATCH', 'CONTEXT_NOT_AUTHORIZED']),
});

export const CommerceQuantityResolutionOutcomeSchema = Schema.Union([
  CommerceQuantityContextRefusedSchema,
  CommerceQuantityPermittedSchema,
  CommerceQuantityRejectedSchema,
  CommerceQuantityMissingSchema,
  CommerceQuantityConflictingSchema,
  CommerceQuantityBrokenAssignmentSchema,
  CommerceQuantityUnverifiableSchema,
]);
export type CommerceQuantityResolutionOutcome = typeof CommerceQuantityResolutionOutcomeSchema.Type;

export interface CommerceQuantityResolutionInput {
  readonly catalogLines: readonly CurrentCommerceQuantityCatalogLine[];
  readonly policy: CurrentCommerceQuantityPolicySet;
  readonly request: CommerceQuantityResolutionRequest;
}

type RuleCandidate = CurrentCommerceQuantityPolicySet['ruleSet']['candidates'][number];
type Decimal = Readonly<{ coefficient: bigint; scale: number }>;

export const decimal = (value: string): Decimal => {
  const [integer = '0', fraction = ''] = value.split('.');
  return { coefficient: BigInt(`${integer}${fraction}`), scale: fraction.length };
};

const align = (left: Decimal, right: Decimal): readonly [bigint, bigint, number] => {
  const scale = Math.max(left.scale, right.scale);
  return [
    left.coefficient * 10n ** BigInt(scale - left.scale),
    right.coefficient * 10n ** BigInt(scale - right.scale),
    scale,
  ];
};

const compare = (left: string, right: string): -1 | 0 | 1 => {
  const [scaledLeft, scaledRight] = align(decimal(left), decimal(right));
  if (scaledLeft < scaledRight) {
    return -1;
  }
  return scaledLeft > scaledRight ? 1 : 0;
};

/** A positive coefficient at a scale as a canonical decimal, without trailing fraction zeros. */
export const formatDecimal = (coefficient: bigint, scale: number): ExactPositiveCommerceQuantity => {
  if (scale === 0) {
    return coefficient.toString() as ExactPositiveCommerceQuantity;
  }
  const padded = coefficient.toString().padStart(scale + 1, '0');
  const integer = padded.slice(0, -scale);
  const rawFraction = padded.slice(-scale);
  let fractionEnd = rawFraction.length;
  while (rawFraction[fractionEnd - 1] === '0') {
    fractionEnd -= 1;
  }
  const fraction = rawFraction.slice(0, fractionEnd);
  return (fraction.length === 0 ? integer : `${integer}.${fraction}`) as ExactPositiveCommerceQuantity;
};

const add = (left: string, right: string): ExactPositiveCommerceQuantity => {
  const [scaledLeft, scaledRight, scale] = align(decimal(left), decimal(right));
  return formatDecimal(scaledLeft + scaledRight, scale);
};

const isMultiple = (value: string, multiple: string): boolean => {
  const [scaledValue, scaledMultiple] = align(decimal(value), decimal(multiple));
  return scaledValue % scaledMultiple === 0n;
};

const refEquals = (
  left: Readonly<{ moduleId: string; resourceId: string; resourceType: string; tenantId: string }>,
  right: Readonly<{ moduleId: string; resourceId: string; resourceType: string; tenantId: string }>,
): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

/** The exact Catalog things a rule's selector is compared with. */
type CommerceQuantityTargetRefs = Pick<
  CurrentCommerceQuantityCatalogSelection['catalogSelection'],
  'productRef' | 'variantRef'
> & { readonly packageOption?: { readonly optionRef: Parameters<typeof refEquals>[0] } };

const selectorMatches = (selector: CommerceQuantitySelector, refs: CommerceQuantityTargetRefs): boolean => {
  switch (selector.kind) {
    case 'ALL':
      return true;
    case 'PRODUCT':
      return refEquals(selector.productRef, refs.productRef);
    case 'VARIANT':
      return refEquals(selector.variantRef, refs.variantRef);
    case 'PACKAGE_OPTION':
      return refs.packageOption !== undefined && refEquals(selector.packageOptionRef, refs.packageOption.optionRef);
  }
};

const selectorRank = (selector: CommerceQuantitySelector): number => {
  switch (selector.kind) {
    case 'ALL':
      return 1;
    case 'PRODUCT':
      return 2;
    case 'VARIANT':
      return 3;
    case 'PACKAGE_OPTION':
      return 4;
  }
};

const scopeMatches = (scope: CommerceQuantityPolicyScope, context: CommerceQuantityPurchasingContext): boolean => {
  if (scope.sellingLegalEntityId !== context.sellingLegalEntityId || scope.channelId !== context.channelId) {
    return false;
  }
  if (scope.kind === 'CHANNEL_SELLER') {
    return true;
  }
  if (scope.commerceMarketId !== context.commerceMarketId) {
    return false;
  }
  return scope.kind === 'MARKET_CHANNEL_SELLER' || scope.storefrontId === context.storefrontId;
};

const scopeRank = (scope: CommerceQuantityPolicyScope): number => {
  if (scope.kind === 'STOREFRONT_MARKET_CHANNEL_SELLER') {
    return 3;
  }
  return scope.kind === 'MARKET_CHANNEL_SELLER' ? 2 : 1;
};

const profileMatches = (
  assignment: CurrentCommerceQuantityAssignment,
  subject: CommerceQuantityResolutionSubject,
): boolean =>
  subject.kind !== 'GUEST' &&
  assignment.profile.kind === subject.kind &&
  refEquals(assignment.profile.profileRef, subject.profileRef);

export const policyBasisCompatible = (
  policy: CommerceQuantityPolicyBasis,
  current: Pick<CommerceQuantityBasis, 'unitRef' | 'unitRuleRevision'>,
): boolean =>
  refEquals(policy.unitRef, current.unitRef) &&
  (!('unitRuleRevision' in policy) || policy.unitRuleRevision === current.unitRuleRevision);

export const completenessCurrentAt = (
  evidence: CurrentCommerceQuantityPolicySet['ruleSet']['completeness'],
  at: string,
): boolean =>
  evidence.observedAt <= at &&
  (evidence.nextApplicabilityBoundary === undefined || at < evidence.nextApplicabilityBoundary);

const basisKey = (basis: CommerceQuantityBasis): string =>
  [
    basis.targetRef.moduleId,
    basis.targetRef.resourceType,
    basis.targetRef.resourceId,
    basis.targetDivisibilityRevision,
    basis.unitRef.moduleId,
    basis.unitRef.resourceType,
    basis.unitRef.resourceId,
    basis.unitRuleRevision,
  ].join('|');

const candidateAssignments = (
  candidate: RuleCandidate,
  assignments: readonly CurrentCommerceQuantityAssignment[],
): readonly CurrentCommerceQuantityAssignment[] =>
  assignments.filter(({ ruleRevisionRef }) => ruleRevisionRef.resourceId === candidate.policyRevisionId);

const candidateVisibleTo = (
  candidate: RuleCandidate,
  assignments: readonly CurrentCommerceQuantityAssignment[],
  subject: CommerceQuantityResolutionSubject,
): boolean => {
  const assigned = candidateAssignments(candidate, assignments);
  return candidate.value.audience === 'SHARED' || assigned.some((assignment) => profileMatches(assignment, subject));
};

const assignmentRank = (
  candidate: RuleCandidate,
  assignments: readonly CurrentCommerceQuantityAssignment[],
  subject: CommerceQuantityResolutionSubject,
): number =>
  candidateAssignments(candidate, assignments).some((assignment) => profileMatches(assignment, subject)) ? 1 : 0;

const candidateRank = (
  candidate: RuleCandidate,
  assignments: readonly CurrentCommerceQuantityAssignment[],
  subject: CommerceQuantityResolutionSubject,
): readonly [number, number, number] => [
  selectorRank(candidate.value.selector),
  assignmentRank(candidate, assignments, subject),
  scopeRank(candidate.scope),
];

const compareRank = (left: readonly number[], right: readonly number[]): number => {
  for (let index = 0; index < left.length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
};

const lineSetMatches = (input: CommerceQuantityResolutionInput): boolean => {
  if (input.catalogLines.length !== input.request.lines.length) {
    return false;
  }
  return input.request.lines.every((requestLine) =>
    input.catalogLines.some(
      (catalogLine) =>
        catalogLine.lineId === requestLine.lineId &&
        sameCatalogSelection(catalogLine.selection.catalogSelection, requestLine.selection) &&
        catalogLine.selection.requestedQuantity === requestLine.requestedQuantity,
    ),
  );
};

const firstBrokenAssignment = (
  policy: CurrentCommerceQuantityPolicySet,
  subject: CommerceQuantityResolutionSubject,
): CurrentCommerceQuantityAssignment | undefined =>
  policy.assignmentSet.assignments.find(
    (assignment) =>
      profileMatches(assignment, subject) &&
      !policy.ruleSet.candidates.some(
        ({ policyRevisionId, value }) =>
          policyRevisionId === assignment.ruleRevisionRef.resourceId && value.audience === 'ASSIGNMENT_ONLY',
      ),
  );

/** The Current rules the subject may see whose selector and scope cover this target. */
export const applicableCandidates = (
  { candidates }: CurrentCommerceQuantityRuleSet,
  assignments: readonly CurrentCommerceQuantityAssignment[],
  subject: CommerceQuantityResolutionSubject,
  context: CommerceQuantityPurchasingContext,
  refs: CommerceQuantityTargetRefs,
): readonly RuleCandidate[] =>
  candidates.filter(
    (candidate) =>
      candidateVisibleTo(candidate, assignments, subject) &&
      selectorMatches(candidate.value.selector, refs) &&
      scopeMatches(candidate.scope, context),
  );

/**
 * The rules that govern a quantity: the most specific envelopes among the applicable ones, together with every
 * constraint that cannot be relaxed. No envelope is no policy; two equally specific ones contradict each other.
 */
export const governingQuantityRules = (
  candidates: readonly RuleCandidate[],
  assignments: readonly CurrentCommerceQuantityAssignment[],
  subject: CommerceQuantityResolutionSubject,
) => {
  const ranked = candidates
    .filter(({ value }) => value.constraintMode === 'REPLACEABLE_ENVELOPE')
    .map((candidate) => ({ candidate, rank: candidateRank(candidate, assignments, subject) }));
  const winningRank = ranked.reduce(
    (best, candidate) => (compareRank(candidate.rank, best) > 0 ? candidate.rank : best),
    ranked[0]?.rank ?? [0, 0, 0],
  );
  return {
    constraints: candidates.filter(({ value }) => value.constraintMode === 'NON_RELAXABLE_CONSTRAINT'),
    winners: ranked.filter(({ rank }) => compareRank(rank, winningRank) === 0).map(({ candidate }) => candidate),
  };
};

const violation = (
  quantity: ExactPositiveCommerceQuantity,
  envelope: QuantityEnvelope,
):
  | {
      readonly limit: ExactPositiveCommerceQuantity;
      readonly reason: 'ABOVE_MAXIMUM' | 'BELOW_MINIMUM' | 'NOT_MULTIPLE';
    }
  | undefined => {
  if (envelope.kind === 'NO_COMMERCIAL_QUANTITY_RESTRICTION') {
    return undefined;
  }
  if (envelope.minimum !== null && compare(quantity, envelope.minimum) < 0) {
    return { limit: exactPositiveQuantity(envelope.minimum), reason: 'BELOW_MINIMUM' };
  }
  if (envelope.maximum !== null && compare(quantity, envelope.maximum) > 0) {
    return { limit: exactPositiveQuantity(envelope.maximum), reason: 'ABOVE_MAXIMUM' };
  }
  return envelope.multiple !== null && !isMultiple(quantity, envelope.multiple)
    ? { limit: exactPositiveQuantity(envelope.multiple), reason: 'NOT_MULTIPLE' }
    : undefined;
};

/**
 * Resolves Current quantity rules only. Accepted Order history stores this returned evidence and
 * never calls this function again to reinterpret a prior decision.
 */
// oxlint-disable-next-line eslint/complexity -- Explicit fail-closed rule table; tracked in: #333; remove-when: generated from the approved quantity-policy contract.
export const resolveCommerceQuantity = (input: CommerceQuantityResolutionInput): CommerceQuantityResolutionOutcome => {
  if (!lineSetMatches(input)) {
    return { _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', reason: 'CATALOG_LINE_SET_MISMATCH' };
  }
  if (
    !completenessCurrentAt(input.policy.ruleSet.completeness, input.request.at) ||
    !completenessCurrentAt(input.policy.assignmentSet.completeness, input.request.at)
  ) {
    return { _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', reason: 'POLICY_EVIDENCE_STALE' };
  }
  const brokenAssignment = firstBrokenAssignment(input.policy, input.request.subject);
  if (brokenAssignment !== undefined) {
    return {
      _tag: 'BROKEN_COMMERCE_QUANTITY_ASSIGNMENT',
      assignmentId: brokenAssignment.assignmentId,
      ruleRevisionId: brokenAssignment.ruleRevisionRef.resourceId,
    };
  }

  const equivalentBasis = new Map<string, string>();
  for (const { selection } of input.catalogLines) {
    const target = selection.catalogSelection.packageOption?.optionRef ?? selection.catalogSelection.variantRef;
    if (!refEquals(selection.basis.targetRef, target)) {
      return { _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', reason: 'CATALOG_SELECTION_MISMATCH' };
    }
    if (!completenessCurrentAt(selection.completeness, input.request.at)) {
      return { _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', reason: 'CATALOG_EVIDENCE_STALE' };
    }
    const knownBasis = equivalentBasis.get(selection.equivalentSelectionKey);
    const currentBasis = basisKey(selection.basis);
    if (knownBasis !== undefined && knownBasis !== currentBasis) {
      return { _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', reason: 'EQUIVALENT_SELECTION_BASIS_CONFLICT' };
    }
    equivalentBasis.set(selection.equivalentSelectionKey, currentBasis);
  }

  const groups = new Map<string, CurrentCommerceQuantityCatalogLine[]>();
  for (const line of input.catalogLines) {
    const current = groups.get(line.selection.equivalentSelectionKey) ?? [];
    current.push(line);
    groups.set(line.selection.equivalentSelectionKey, current);
  }
  const resolvedLines: Array<typeof CommerceQuantityLineEvidenceSchema.Type> = [];
  for (const [equivalentSelectionKey, lines] of groups) {
    const representative = lines[0];
    if (representative === undefined) {
      continue;
    }
    const { assignments } = input.policy.assignmentSet;
    const { constraints, winners } = governingQuantityRules(
      applicableCandidates(
        input.policy.ruleSet,
        assignments,
        input.request.subject,
        input.request.purchasingContext,
        representative.selection.catalogSelection,
      ),
      assignments,
      input.request.subject,
    );
    const [winner] = winners;
    if (winner === undefined) {
      return {
        _tag: 'MISSING_COMMERCE_QUANTITY_POLICY',
        equivalentSelectionKey,
        lineIds: lines.map(({ lineId }) => lineId),
      };
    }
    if (winners.length !== 1) {
      return {
        _tag: 'INCONSISTENT_COMMERCE_QUANTITY_POLICY',
        equivalentSelectionKey,
        ruleRevisionIds: winners.map(({ policyRevisionId }) => policyRevisionId).sort(),
      };
    }
    let total = lines[0]?.selection.normalizedQuantity;
    if (total === undefined) {
      continue;
    }
    for (const line of lines) {
      const requestedSelection = input.request.lines.find(({ lineId }) => lineId === line.lineId)?.selection;
      if (
        requestedSelection === undefined ||
        !sameCatalogSelection(line.selection.catalogSelection, requestedSelection)
      ) {
        return { _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', reason: 'CATALOG_SELECTION_MISMATCH' };
      }
      if (line.selection.requestedQuantity !== line.selection.normalizedQuantity) {
        return {
          _tag: 'COMMERCE_QUANTITY_REJECTED',
          actualQuantity: line.selection.requestedQuantity,
          limit: line.selection.normalizedQuantity,
          lineIds: [line.lineId],
          reason: 'NORMALIZATION_REQUIRED',
        };
      }
    }
    for (const line of lines.slice(1)) {
      total = add(total, line.selection.normalizedQuantity);
    }
    if (!isMultiple(total, representative.selection.physicalMultiple)) {
      return {
        _tag: 'COMMERCE_QUANTITY_REJECTED',
        actualQuantity: total,
        limit: representative.selection.physicalMultiple,
        lineIds: lines.map(({ lineId }) => lineId),
        reason: 'PHYSICAL_NOT_MULTIPLE',
      };
    }
    const allEnvelopes = [winner, ...constraints];
    if (allEnvelopes.some(({ value }) => !policyBasisCompatible(value.basis, representative.selection.basis))) {
      return { _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', reason: 'CATALOG_BASIS_STALE' };
    }
    for (const candidate of allEnvelopes) {
      const failed = violation(total, candidate.value.envelope);
      if (failed !== undefined) {
        return {
          _tag: 'COMMERCE_QUANTITY_REJECTED',
          actualQuantity: total,
          limit: failed.limit,
          lineIds: lines.map(({ lineId }) => lineId),
          reason: failed.reason,
        };
      }
    }
    resolvedLines.push({
      basis: representative.selection.basis,
      catalogCompleteness: representative.selection.completeness,
      catalogHierarchyRevision: representative.selection.hierarchyRevision,
      catalogOwnerRevision: representative.selection.ownerRevision,
      constraints: constraints.map(({ policyRevisionId, value }) => ({
        envelope: value.envelope,
        ruleRevisionId: policyRevisionId,
      })),
      equivalentSelectionKey,
      lineIds: lines.map(({ lineId }) => lineId),
      normalizedQuantity: total,
      requestedQuantity: lines.map(({ selection }) => selection.requestedQuantity).reduce(add),
      winningEnvelope: winner.value.envelope,
      winningRuleRevisionId: winner.policyRevisionId,
    });
  }
  return {
    _tag: 'COMMERCE_QUANTITY_PERMITTED',
    assignmentCompleteness: input.policy.assignmentSet.completeness,
    lines: resolvedLines,
    observedAt: input.request.at,
    ruleCompleteness: input.policy.ruleSet.completeness,
  };
};
