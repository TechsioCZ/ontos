import { Match } from 'effect';

import type {
  AvailabilityDecisionReason,
  AvailabilityEvaluatedDecision,
  AvailabilityOwnerQualification,
} from '../../shared/domain/availability-decision.ts';
import type { AvailabilityStockInput } from '../../shared/domain/availability-source-authority.ts';
import type { AvailabilitySubject } from '../../shared/domain/availability-subject.ts';

/*
 * Whether the usable reusable quantity of a proven complete Position set covers one exact request. It takes no
 * purchasing subject: who asks changes which Positions are usable, never how their quantities add up.
 */

type StockPositions = AvailabilityStockInput['positions'];

const resourceKey = (ref: {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}) => [ref.tenantId, ref.moduleId, ref.resourceType, ref.resourceId].map((part) => `${part.length}:${part}`).join('');

/** Exact decimal arithmetic: never round purchase quantities through floating point. */
const decimalParts = (amount: string) => {
  const [whole = '0', fraction = ''] = amount.split('.');
  return { coefficient: BigInt(whole + fraction), scale: fraction.length };
};
const covers = (amounts: readonly string[], requested: string) => {
  const values = [...amounts, requested].map(decimalParts);
  const scale = Math.max(...values.map((value) => value.scale));
  const scaled = values.map((value) => value.coefficient * 10n ** BigInt(scale - value.scale));
  const request = scaled.at(-1) ?? 0n;
  return scaled.slice(0, -1).reduce((sum, amount) => sum + amount, 0n) >= request;
};

const evaluatePosition = (
  entry: StockPositions[number],
  qualification: AvailabilityOwnerQualification['positions'][number],
  unitRef: AvailabilitySubject['quantity']['unitRef'],
  reasons: AvailabilityDecisionReason[],
  quantities: string[],
  independentUncertainty: AvailabilityDecisionReason[],
) => {
  if (qualification.usability === 'INDETERMINATE') {
    reasons.push('POSITION_USABILITY_UNCERTAIN');
  }
  {
    const materialReasons =
      qualification.constraintSupport === 'INDEPENDENTLY_PROVEN' ? independentUncertainty : reasons;
    materialReasons.push(...(qualification.uncertaintyReasons ?? []));
    Match.value(entry.position.onHand).pipe(
      Match.tag('CURRENT', () => {
        /* Current owner fact adds no uncertainty. */
      }),
      Match.tag('UNKNOWN', () => materialReasons.push('UNKNOWN')),
      Match.tag('MISSING', () => materialReasons.push('MISSING')),
      Match.tag('STALE', () => materialReasons.push('STALE')),
      Match.tag('INDETERMINATE', () => materialReasons.push('INDETERMINATE')),
      Match.exhaustive,
    );
    Match.value(entry.sourceEvidence).pipe(
      Match.tag('MISSING', () => materialReasons.push('SOURCE_UNAVAILABLE')),
      Match.tag('OWNER_MANAGED', () => {
        /* Qualified owner evidence remains unchanged. */
      }),
      Match.tag('EXTERNAL_SOURCE_ASSERTION', () => {
        /* Qualified Inventory assertion remains unchanged. */
      }),
      Match.exhaustive,
    );
    if (qualification.constraintSupport === 'INDETERMINATE') {
      materialReasons.push('UNRESOLVED_RESERVATION_EFFECT');
    }
  }
  Match.value(qualification.reusableQuantity).pipe(
    Match.tag('UNPROVEN', () => reasons.push('REUSABLE_QUANTITY_UNPROVEN')),
    Match.tag('PROVEN', ({ quantity }) => {
      if (resourceKey(quantity.unitRef) === resourceKey(unitRef)) {
        quantities.push(quantity.amount);
      } else {
        reasons.push('POSITION_SCOPE_MISMATCH');
      }
    }),
    Match.exhaustive,
  );
};

const hasIndependentLowerBound = (
  proof: Pick<AvailabilityOwnerQualification, 'positions'>,
  uncertainty: readonly AvailabilityDecisionReason[],
) =>
  uncertainty.length > 0 ||
  proof.positions.some(
    (position) => position.usability !== 'UNUSABLE' && position.constraintSupport === 'INDEPENDENTLY_PROVEN',
  );

const hasCurrentZeroEvidence = (positions: StockPositions, quantities: readonly string[]): boolean =>
  quantities.length > 0 &&
  positions.every(({ position }) =>
    Match.value(position.onHand).pipe(
      Match.tag('CURRENT', ({ quantity }) => !/[1-9]/u.test(quantity.amount)),
      Match.tag('UNKNOWN', 'MISSING', 'STALE', 'INDETERMINATE', () => false),
      Match.exhaustive,
    ),
  );

export interface AvailabilityStockQuestion {
  /** Reasons found after the Positions were read, for example about the applied policy. */
  readonly after?: readonly AvailabilityDecisionReason[];
  /** Reasons found before the Positions are read; any reason at all leaves the outcome INDETERMINATE. */
  readonly before?: readonly AvailabilityDecisionReason[];
  readonly positions: StockPositions;
  readonly qualification: Pick<AvailabilityOwnerQualification, 'positions' | 'set'>;
  readonly requested: AvailabilitySubject['quantity'];
}

export interface AvailabilityStockDecision {
  readonly outcome: AvailabilityEvaluatedDecision['outcome'];
  readonly reasons: AvailabilityDecisionReason[];
}

export const decideAvailabilityStock = ({
  after = [],
  before = [],
  positions,
  qualification: proof,
  requested,
}: AvailabilityStockQuestion): AvailabilityStockDecision => {
  const reasons: AvailabilityDecisionReason[] = [...before];
  const quantities: string[] = [];
  const independentUncertainty: AvailabilityDecisionReason[] = [];
  Match.value(proof.set).pipe(
    Match.tag('UNPROVEN', () => reasons.push('SET_COMPLETENESS_UNPROVEN')),
    Match.tag('COMPLETE', (set) => {
      if (set.predicateRef !== set.evidence.scope.predicateRef) {
        reasons.push('SET_SCOPE_MISMATCH');
      }
    }),
    Match.exhaustive,
  );
  const positionKeys = positions.map((entry) => resourceKey(entry.position.ref));
  const qualificationKeys = proof.positions.map((entry) => resourceKey(entry.positionRef));
  if (
    new Set(positionKeys).size !== positionKeys.length ||
    new Set(qualificationKeys).size !== qualificationKeys.length
  ) {
    reasons.push('DUPLICATE_POSITION');
  }
  if (
    positionKeys.length !== qualificationKeys.length ||
    positionKeys.some((key) => !new Set(qualificationKeys).has(key))
  ) {
    reasons.push('OWNER_QUALIFICATION_MISMATCH');
  }
  const itemKeys = new Set(positions.map((entry) => resourceKey(entry.stockItem.stockItemRef)));
  if (itemKeys.size > 1) {
    reasons.push('POSITION_SCOPE_MISMATCH');
  }
  for (const entry of positions) {
    const qualification = proof.positions.find(
      (candidate) => resourceKey(candidate.positionRef) === resourceKey(entry.position.ref),
    );
    if (qualification !== undefined && qualification.usability !== 'UNUSABLE') {
      evaluatePosition(entry, qualification, requested.unitRef, reasons, quantities, independentUncertainty);
    }
  }
  reasons.push(...after);
  let outcome: AvailabilityEvaluatedDecision['outcome'] = 'INDETERMINATE';
  if (reasons.length === 0) {
    if (covers(quantities, requested.amount)) {
      outcome = 'AVAILABLE';
      reasons.push('WHOLE_REQUEST_SUPPORTED');
    } else if (hasIndependentLowerBound(proof, independentUncertainty)) {
      reasons.push('INDEPENDENT_SUPPORT_INSUFFICIENT');
    } else {
      outcome = 'UNAVAILABLE';
      let reason: AvailabilityDecisionReason = 'INSUFFICIENT_REUSABLE_QUANTITY';
      if (positions.length === 0) {
        reason = 'COMPLETE_EMPTY_SET';
      } else if (hasCurrentZeroEvidence(positions, quantities)) {
        reason = 'CURRENT_ZERO';
      }
      reasons.push(reason);
    }
  }
  return { outcome, reasons: [...new Set([...reasons, ...independentUncertainty])] };
};
