import { CATALOG_SEARCH_PARSE_OPTIONS } from '@app/catalog-selection-contracts/catalog-search-member';
import { DateTime, Effect, Option, Schema } from 'effect';

import type { ConfigurationUnitCurrent } from '../../shared/domain/configuration-unit.ts';
import type {
  BindMeasurementUnit,
  DiscoveryMeasurement,
  DiscoveryUnitBinding,
} from '../../shared/domain/discovery-measurement.ts';
import {
  BindMeasurementUnitSchema,
  DISCOVERY_MEASUREMENT,
  DISCOVERY_UNIT_BOUND,
  DiscoveryMeasurementSchema,
  DiscoveryUnitBindingInvalid,
  DiscoveryUnitBindingSchema,
} from '../../shared/domain/discovery-measurement.ts';

export class DiscoveryUnitBindingStale extends Schema.TaggedError<DiscoveryUnitBindingStale>()(
  'DiscoveryUnitBindingStale',
  { actualRevision: Schema.Int },
) {}

/** Current definition fields loaded as stored, without converting numeric columns to Number. */
export interface DiscoveryMeasurementDefinition {
  readonly attributeDefinitionId: string;
  readonly canonicalUnit: string | null;
  readonly decimalPlaces: number | null;
  readonly maximumValue: string | null;
  readonly measuredQuantity: string | null;
  readonly minimumValue: string | null;
  readonly tenantId: string;
  readonly valueKind: string;
}

const invalidBinding = 'Measurement unit binding has inconsistent owner evidence';
const sameTarget = (left: BindMeasurementUnit, right: DiscoveryUnitBinding) =>
  left.definitionRef.tenantId === right.definitionRef.tenantId &&
  left.definitionRef.resourceId === right.definitionRef.resourceId &&
  left.unitSymbol === right.unitSymbol;

const matchesDefinition = (definition: DiscoveryMeasurementDefinition, ref: DiscoveryUnitBinding['definitionRef']) =>
  definition.tenantId === ref.tenantId && definition.attributeDefinitionId === ref.resourceId;

const currentDimension = (
  definition: DiscoveryMeasurementDefinition,
  target: Pick<DiscoveryUnitBinding, 'definitionRef' | 'unit'>,
  current: ConfigurationUnitCurrent,
  evaluatedAt: DateTime.Utc,
): string | null => {
  if (current.status !== 'CONFIRMED' || current.assessedAt.getTime() !== DateTime.toEpochMillis(evaluatedAt)) {
    return null;
  }
  const { dimension, effectiveFrom, effectiveTo, lifecycleState, ref, revision } = current.revision;
  const { unitRef } = target.unit;
  return definition.valueKind === DISCOVERY_MEASUREMENT &&
    matchesDefinition(definition, target.definitionRef) &&
    definition.measuredQuantity === dimension &&
    unitRef.tenantId === definition.tenantId &&
    ref.tenantId === unitRef.tenantId &&
    ref.resourceType === unitRef.resourceType &&
    ref.resourceId === unitRef.resourceId &&
    ref.moduleId === unitRef.moduleId &&
    revision === target.unit.revision &&
    lifecycleState === 'ACTIVE' &&
    effectiveFrom <= current.assessedAt &&
    (effectiveTo === undefined || current.assessedAt < effectiveTo)
    ? dimension
    : null;
};

/** Decide the next append-only revision from scoped, transaction-pinned owner facts. */
export const bindMeasurementUnit = Effect.fn('Catalog.bindMeasurementUnit')(function* bind(
  input: typeof BindMeasurementUnitSchema.Encoded,
  definition: DiscoveryMeasurementDefinition,
  existing: DiscoveryUnitBinding | undefined,
  current: ConfigurationUnitCurrent,
  evaluatedAt: DateTime.Utc,
) {
  const change = yield* Schema.decodeUnknownEffect(BindMeasurementUnitSchema)(input, CATALOG_SEARCH_PARSE_OPTIONS).pipe(
    Effect.mapError((cause) => new DiscoveryUnitBindingInvalid({ cause, reason: invalidBinding })),
  );
  if (existing !== undefined && !sameTarget(change, existing)) {
    return yield* new DiscoveryUnitBindingInvalid({ reason: invalidBinding });
  }
  const actualRevision = existing?.revision ?? 0;
  if (change.expectedRevision !== actualRevision) {
    return yield* new DiscoveryUnitBindingStale({ actualRevision });
  }
  let decision: Pick<DiscoveryUnitBinding, 'state' | 'unit'>;
  if ('state' in change) {
    if (existing?.state !== DISCOVERY_UNIT_BOUND || !matchesDefinition(definition, change.definitionRef)) {
      return yield* new DiscoveryUnitBindingInvalid({ reason: invalidBinding });
    }
    decision = { state: change.state, unit: existing.unit };
  } else {
    if (currentDimension(definition, change, current, evaluatedAt) === null) {
      return yield* new DiscoveryUnitBindingInvalid({ reason: invalidBinding });
    }
    decision = { state: DISCOVERY_UNIT_BOUND, unit: change.unit };
  }
  return yield* Schema.decodeUnknownEffect(DiscoveryUnitBindingSchema)(
    {
      definitionRef: change.definitionRef,
      revision: actualRevision + 1,
      state: decision.state,
      unit: decision.unit,
      unitSymbol: change.unitSymbol,
    },
    CATALOG_SEARCH_PARSE_OPTIONS,
  ).pipe(Effect.mapError((cause) => new DiscoveryUnitBindingInvalid({ cause, reason: invalidBinding })));
});

interface DecimalParts {
  readonly integer: bigint;
  readonly scale: number;
}

const decimalParts = (text: string): DecimalParts | null => {
  if (!/^-?\d+(?:\.\d+)?$/u.test(text) || text.trim() !== text) {
    return null;
  }
  const [whole, fraction = ''] = text.split('.');
  const scale = fraction.split('').findLastIndex((digit) => digit !== '0') + 1;
  return { integer: BigInt(`${whole}${fraction.slice(0, scale)}`), scale };
};

const compareDecimals = (left: DecimalParts, right: DecimalParts) =>
  left.integer * 10n ** BigInt(right.scale) - right.integer * 10n ** BigInt(left.scale);

const meetsBounds = (amount: DecimalParts, bound: string | null, side: 'minimum' | 'maximum') => {
  if (bound === null) {
    return true;
  }
  const parsed = decimalParts(bound);
  return (
    parsed !== null &&
    (side === 'minimum' ? compareDecimals(amount, parsed) >= 0n : compareDecimals(amount, parsed) <= 0n)
  );
};

/** Resolve only the stored symbol's current explicit binding, with no conversion or symbol lookup. */
export const resolveDiscoveryMeasurement = (
  definition: DiscoveryMeasurementDefinition,
  stored: { readonly amount: string; readonly unitSymbol: string },
  binding: DiscoveryUnitBinding | undefined,
  current: ConfigurationUnitCurrent,
  evaluatedAt: DateTime.Utc,
): DiscoveryMeasurement | null => {
  // Precision and bounds apply to the canonical unit; a binding supplies no conversion.
  if (
    stored.unitSymbol !== definition.canonicalUnit ||
    binding?.state !== DISCOVERY_UNIT_BOUND ||
    binding.unitSymbol !== stored.unitSymbol
  ) {
    return null;
  }
  const decision = Option.getOrUndefined(
    Schema.decodeUnknownOption(DiscoveryUnitBindingSchema)(binding, CATALOG_SEARCH_PARSE_OPTIONS),
  );
  if (decision === undefined) {
    return null;
  }
  const dimension = currentDimension(definition, decision, current, evaluatedAt);
  const measurement = Option.getOrUndefined(
    Schema.decodeUnknownOption(DiscoveryMeasurementSchema)(
      {
        amount: stored.amount,
        dimension,
        kind: DISCOVERY_MEASUREMENT,
        unit: decision.unit,
      },
      CATALOG_SEARCH_PARSE_OPTIONS,
    ),
  );
  if (measurement === undefined || definition.decimalPlaces === null) {
    return null;
  }
  const amount = decimalParts(measurement.amount);
  if (amount === null || amount.scale > definition.decimalPlaces) {
    return null;
  }
  return meetsBounds(amount, definition.minimumValue, 'minimum') &&
    meetsBounds(amount, definition.maximumValue, 'maximum')
    ? measurement
    : null;
};
