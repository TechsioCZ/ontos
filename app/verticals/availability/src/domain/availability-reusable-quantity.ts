import { Array as EffectArray, Match, Option } from 'effect';

import type { AvailabilityOwnerQualification } from '../../shared/domain/availability-decision.ts';
import type { AvailabilityInventoryPositionEvidence } from '../../shared/domain/availability-source-authority.ts';

/*
 * How much of one Inventory Position can be shown to be free for a new purchase. Inventory states physical ON_HAND,
 * provisional RESERVED, committed obligations and unresolved effects separately and proves no reusable quantity, and no
 * accepted rule says how the claims reduce ON_HAND. Availability therefore concludes only what holds either way:
 *
 * - what stays free even if every known claim still holds stock supports AVAILABLE;
 * - a request above the physical stock itself supports UNAVAILABLE;
 * - in between the answer depends on the claims, so the reusable quantity of a claimed Position is unproven.
 */

type PositionQualification = AvailabilityOwnerQualification['positions'][number];
export type AvailabilityPositionUsability = PositionQualification['usability'];
type UncertaintyReason = NonNullable<PositionQualification['uncertaintyReasons']>[number];

export interface AvailabilityUsablePosition {
  readonly evidence: AvailabilityInventoryPositionEvidence;
  readonly usability: AvailabilityPositionUsability;
}

interface Decimal {
  readonly coefficient: bigint;
  readonly scale: number;
}

const zero: Decimal = { coefficient: 0n, scale: 0 };

const parse = (amount: string): Decimal => {
  const [whole = '0', fraction = ''] = amount.split('.');
  return { coefficient: BigInt(whole + fraction), scale: fraction.length };
};

const scaled = (value: Decimal, scale: number): bigint => value.coefficient * 10n ** BigInt(scale - value.scale);

const add = (left: Decimal, right: Decimal): Decimal => {
  const scale = Math.max(left.scale, right.scale);
  return { coefficient: scaled(left, scale) + scaled(right, scale), scale };
};

/** Never below zero: claims above the physical stock leave nothing free. */
const subtract = (left: Decimal, right: Decimal): Decimal => {
  const scale = Math.max(left.scale, right.scale);
  const coefficient = scaled(left, scale) - scaled(right, scale);
  return { coefficient: coefficient > 0n ? coefficient : 0n, scale };
};

const below = (left: Decimal, right: Decimal): boolean => {
  const scale = Math.max(left.scale, right.scale);
  return scaled(left, scale) < scaled(right, scale);
};

const sum = (values: readonly Decimal[]): Decimal => {
  let total = zero;
  for (const value of values) {
    total = add(total, value);
  }
  return total;
};

/** Canonical decimal text of the exact value. */
const format = ({ coefficient, scale }: Decimal): string => {
  const digits = coefficient.toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  let end = digits.length;
  while (end > whole.length && digits[end - 1] === '0') {
    end -= 1;
  }
  return end === whole.length ? whole : `${whole}.${digits.slice(whole.length, end)}`;
};

const samePosition = (
  left: { readonly resourceId: string; readonly tenantId: string },
  right: { readonly resourceId: string; readonly tenantId: string },
) => left.resourceId === right.resourceId && left.tenantId === right.tenantId;

/** Every quantity Inventory says may still be held on this Position. */
const claimedQuantity = (evidence: AvailabilityInventoryPositionEvidence): Decimal => {
  const { ref } = evidence.position;
  const reserved =
    evidence.provisionalReserved.currentness === 'CURRENT' ? [evidence.provisionalReserved.quantity.amount] : [];
  const committed = evidence.committedObligations.flatMap((obligation) =>
    obligation.requirements.flatMap(({ allocations }) =>
      allocations.flatMap((allocation) =>
        samePosition(allocation.positionRef, ref) ? [allocation.quantity.amount] : [],
      ),
    ),
  );
  const constrained = evidence.unresolvedReservationEffectConstraints.flatMap((constraint) =>
    Match.value(constraint).pipe(
      Match.tag('EXACT', ({ constrainedAllocations }) =>
        constrainedAllocations.flatMap((allocation) =>
          samePosition(allocation.stockPositionRef, ref) ? [allocation.quantity.amount] : [],
        ),
      ),
      Match.tag('INDETERMINATE', () => []),
      Match.exhaustive,
    ),
  );
  return sum([...reserved, ...committed, ...constrained].map(parse));
};

/** The physical quantity, only while Inventory states it as Current. */
const currentOnHand = ({ position }: AvailabilityInventoryPositionEvidence): Option.Option<Decimal> =>
  Match.value(position.onHand).pipe(
    Match.tag('CURRENT', ({ quantity }) => Option.some(parse(quantity.amount))),
    Match.tag('UNKNOWN', 'MISSING', 'STALE', 'INDETERMINATE', () => Option.none<Decimal>()),
    Match.exhaustive,
  );

const equal = (left: Decimal, right: Decimal): boolean => !below(left, right) && !below(right, left);

/** An external ON_HAND is the Position's quantity only when Inventory's coverage evaluation says exactly that. */
const sourceUncertainty = (evidence: AvailabilityInventoryPositionEvidence): readonly UncertaintyReason[] =>
  Match.value(evidence.sourceEvidence).pipe(
    Match.tag('OWNER_MANAGED', 'MISSING', (): readonly UncertaintyReason[] => []),
    Match.tag('EXTERNAL_SOURCE_ASSERTION', ({ evaluation }) =>
      Match.value(evaluation).pipe(
        Match.tag('DETERMINATE', ({ postEffectOnHand }): readonly UncertaintyReason[] => {
          const matches = Option.exists(currentOnHand(evidence), (onHand) =>
            equal(parse(postEffectOnHand.amount), onHand),
          );
          return matches ? [] : ['CONFLICT'];
        }),
        Match.tag('HISTORICAL', 'INDETERMINATE', (): readonly UncertaintyReason[] => ['SOURCE_COVERAGE_UNCERTAIN']),
        Match.exhaustive,
      ),
    ),
    Match.exhaustive,
  );

const constraintSupport = (evidence: AvailabilityInventoryPositionEvidence) =>
  evidence.provisionalReserved.currentness !== 'CURRENT' ||
  evidence.unresolvedReservationEffectConstraints.some((constraint) =>
    Match.value(constraint).pipe(
      Match.tag('INDETERMINATE', () => true),
      Match.tag('EXACT', () => false),
      Match.exhaustive,
    ),
  )
    ? ('INDETERMINATE' as const)
    : ('RESOLVED' as const);

const measure = ({ evidence, usability }: AvailabilityUsablePosition) => {
  const claims = claimedQuantity(evidence);
  const physical = usability === 'UNUSABLE' ? Option.none<Decimal>() : currentOnHand(evidence);
  return {
    claimed: claims.coefficient > 0n,
    evidence,
    free: physical.pipe(Option.map((quantity) => subtract(quantity, claims))),
    physical,
    usability,
  };
};

/** Per Position facts for the requested quantity; an UNUSABLE Position never counts and changes no conclusion. */
export const qualifyAvailabilityPositions = (
  positions: readonly AvailabilityUsablePosition[],
  requested: string,
): AvailabilityOwnerQualification['positions'] => {
  const measured = positions.map(measure);
  const requestedQuantity = parse(requested);
  const free = sum(EffectArray.getSomes(measured.map((position) => position.free)));
  const physical = sum(EffectArray.getSomes(measured.map((position) => position.physical)));
  const dependsOnClaims = below(free, requestedQuantity) && !below(physical, requestedQuantity);
  return measured.map(({ claimed, evidence, free: stillFree, usability }) => {
    const unproven = Option.isNone(stillFree) || (dependsOnClaims && claimed);
    return {
      constraintSupport: constraintSupport(evidence),
      positionRef: evidence.position.ref,
      reusableQuantity: unproven
        ? { _tag: 'UNPROVEN' as const }
        : {
            _tag: 'PROVEN' as const,
            quantity: { amount: format(stillFree.value), unitRef: evidence.position.scope.unitRef },
          },
      uncertaintyReasons: [...sourceUncertainty(evidence)],
      usability,
    };
  });
};
