/* eslint-disable effect-native/no-manual-tag-comparison -- These checks narrow external catalog and persisted assignment discriminants into exact public resolution outcomes; expires: 2027-03-01. */
import { Effect, Option } from 'effect';
import type {
  CommerceCustomerProfileTarget,
  CustomerPriceGroupAssignment,
  CustomerPriceGroupResolution,
  PriceGroupCatalogOutcome,
  PriceGroupInstant,
} from './price-group-contracts.ts';
import {
  isCustomerPriceGroupAssignmentCurrent,
  samePriceGroupRef,
  sameProfileTarget,
} from './price-group-contracts.ts';
import type { PriceGroupCatalogPort } from './price-group-ports.ts';
import { CUSTOMER_PRICE_GROUP_COMPATIBILITY_CONTRACT } from './price-group-ports.ts';

const broken = (
  assignment: CustomerPriceGroupAssignment,
  outcome: Exclude<PriceGroupCatalogOutcome, { readonly _tag: 'USABLE' }>,
): CustomerPriceGroupResolution => ({
  _tag: 'BROKEN',
  assignmentRef: assignment.assignmentRef,
  assignmentRevision: assignment.revision,
  catalogRevision: outcome._tag === 'MISSING' ? null : outcome.catalogRevision,
  priceGroupRef: assignment.priceGroupRef,
  reason: outcome._tag,
});

const currentAssignmentsAt = (
  profile: CommerceCustomerProfileTarget,
  assignments: readonly CustomerPriceGroupAssignment[],
  effectiveAt: PriceGroupInstant,
) =>
  assignments.filter(
    (assignment) =>
      sameProfileTarget(profile, assignment.profile) && isCustomerPriceGroupAssignmentCurrent(assignment, effectiveAt),
  );

/** The resolution the owner's own set already decides. `none`: exactly one Current assignment, which the Catalog decides. */
export const resolveCustomerPriceGroupWithoutCatalog = (
  profile: CommerceCustomerProfileTarget,
  assignments: readonly CustomerPriceGroupAssignment[],
  effectiveAt: PriceGroupInstant,
): Option.Option<Extract<CustomerPriceGroupResolution, { readonly _tag: 'INCONSISTENT' | 'NONE' }>> => {
  const current = currentAssignmentsAt(profile, assignments, effectiveAt);
  if (current.length === 0) {
    return Option.some({ _tag: 'NONE' });
  }
  return current.length > 1
    ? Option.some({ _tag: 'INCONSISTENT', currentAssignmentCount: current.length })
    : Option.none();
};

/**
 * Resolves one profile at a caller-supplied trusted operation time. Catalog failures remain errors:
 * they must never be collapsed into NONE, because that would silently grant default pricing.
 */
export const resolveCustomerPriceGroupAt = Effect.fn('CustomerPriceGroup.resolveCustomerPriceGroupAt')(
  function* resolveAt(
    profile: CommerceCustomerProfileTarget,
    assignments: readonly CustomerPriceGroupAssignment[],
    effectiveAt: PriceGroupInstant,
    catalog: PriceGroupCatalogPort,
  ) {
    const decided = resolveCustomerPriceGroupWithoutCatalog(profile, assignments, effectiveAt);
    if (Option.isSome(decided)) {
      return decided.value;
    }

    const [assignment] = currentAssignmentsAt(profile, assignments, effectiveAt);
    if (assignment === undefined) {
      return { _tag: 'NONE' } as const;
    }
    // The assignment keeps its accepted evidence. Each consumption obtains fresh owner truth;
    // only an expectation from this operation may be used as a Current concurrency fence.
    const outcome = yield* catalog.resolveCurrent(
      assignment.priceGroupRef,
      CUSTOMER_PRICE_GROUP_COMPATIBILITY_CONTRACT,
      effectiveAt,
    );

    if (outcome._tag !== 'USABLE') {
      return broken(assignment, outcome);
    }
    if (
      !samePriceGroupRef(outcome.priceGroupRef, assignment.priceGroupRef) ||
      outcome.compatibility.requiredContract.contractId !== CUSTOMER_PRICE_GROUP_COMPATIBILITY_CONTRACT ||
      outcome.compatibility.requiredContract.version !== 1
    ) {
      return {
        _tag: 'BROKEN',
        assignmentRef: assignment.assignmentRef,
        assignmentRevision: assignment.revision,
        catalogRevision: outcome.compatibility.catalogRevision,
        priceGroupRef: assignment.priceGroupRef,
        reason: 'INCOMPATIBLE',
      } as const;
    }

    return {
      _tag: 'ASSIGNED',
      assignmentRef: assignment.assignmentRef,
      assignmentRevision: assignment.revision,
      compatibility: outcome.compatibility,
      effectiveFrom: assignment.effectiveFrom,
      effectiveTo: assignment.effectiveTo,
      priceGroupRef: assignment.priceGroupRef,
    } as const;
  },
);
