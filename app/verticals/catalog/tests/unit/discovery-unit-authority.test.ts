import { DateTime, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { ConfigurationUnitCurrent } from '../../shared/domain/configuration-unit.ts';
import { DiscoveryUnitBindingInvalid } from '../../shared/domain/discovery-measurement.ts';
import {
  bindMeasurementUnit,
  DiscoveryUnitBindingStale,
  resolveDiscoveryMeasurement,
} from '../../src/persistence/discovery-unit-authority.ts';

const tenantId = 'c0d01000-0000-4000-8000-000000000001';
const attributeDefinitionId = 'c0d01000-0000-4000-8000-000000000002';
const unitId = 'c0d01000-0000-4000-8000-000000000003';
const secondDefinitionId = 'c0d01000-0000-4000-8000-000000000004';
const foreignTenantId = 'c0d01000-0000-4000-8000-000000000005';
const centimetreUnitId = 'c0d01000-0000-4000-8000-000000000006';
const isInvalid = Schema.is(DiscoveryUnitBindingInvalid);
const isStale = Schema.is(DiscoveryUnitBindingStale);
const evaluatedAt = DateTime.makeUnsafe('2026-11-02T00:00:00Z');
const definition = {
  attributeDefinitionId,
  canonicalUnit: 'mm',
  decimalPlaces: 3,
  maximumValue: '9007199254740993.125',
  measuredQuantity: 'length',
  minimumValue: '0',
  tenantId,
  valueKind: 'MEASUREMENT',
};
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: unitId,
  resourceType: 'commerce.catalog.unit',
  tenantId,
} as const;
const current = {
  assessedAt: DateTime.toDateUtc(evaluatedAt),
  revision: {
    dimension: 'length',
    effectiveFrom: DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-01T00:00:00Z')),
    evidenceRefs: ['tenant-unit-approval'],
    lifecycleState: 'ACTIVE',
    meaning: 'Millimetre',
    ref: unitRef,
    revision: 3,
  },
  status: 'CONFIRMED',
} satisfies ConfigurationUnitCurrent;
const change = {
  definitionRef: {
    moduleId: unitRef.moduleId,
    resourceId: attributeDefinitionId,
    resourceType: 'commerce.catalog.attribute-definition',
    tenantId,
  },
  expectedRevision: 0,
  unit: { revision: current.revision.revision, unitRef },
  unitSymbol: definition.canonicalUnit,
} as const;
const bind = () => bindMeasurementUnit(change, definition, undefined, current, evaluatedAt);
const stored = { amount: '9007199254740993.1250', unitSymbol: change.unitSymbol };

describe('Catalog discovery measurement authority', () => {
  it.effect('uses the exact stored decimal, dimension and revision without numeric rounding', () =>
    Effect.gen(function* exactDecimal() {
      const binding = yield* bind();
      expect(binding.revision).toBe(1);
      expect(resolveDiscoveryMeasurement(definition, stored, binding, current, evaluatedAt)).toEqual({
        amount: stored.amount,
        dimension: current.revision.dimension,
        kind: definition.valueKind,
        unit: change.unit,
      });
      expect(
        resolveDiscoveryMeasurement(
          definition,
          { ...stored, amount: '9007199254740993.126' },
          binding,
          current,
          evaluatedAt,
        ),
      ).toBeNull();
      expect(
        resolveDiscoveryMeasurement(definition, { ...stored, amount: '1.0001' }, binding, current, evaluatedAt),
      ).toBeNull();
    }),
  );

  it.effect('does not infer a unit from an unbound or differently spelled symbol', () =>
    Effect.gen(function* unboundSymbol() {
      const binding = yield* bind();
      expect(resolveDiscoveryMeasurement(definition, stored, undefined, current, evaluatedAt)).toBeNull();
      expect(
        resolveDiscoveryMeasurement(definition, { ...stored, unitSymbol: 'MM' }, binding, current, evaluatedAt),
      ).toBeNull();
    }),
  );

  it.effect('omits mismatched dimensions, retired revisions and superseded revisions', () =>
    Effect.gen(function* unusableRevision() {
      const binding = yield* bind();
      const wrongDimension = { ...current, revision: { ...current.revision, dimension: 'mass' } };
      expect(resolveDiscoveryMeasurement(definition, stored, binding, wrongDimension, evaluatedAt)).toBeNull();
      expect(resolveDiscoveryMeasurement(definition, stored, binding, { status: 'RETIRED' }, evaluatedAt)).toBeNull();
      expect(
        resolveDiscoveryMeasurement(
          definition,
          stored,
          binding,
          {
            ...current,
            revision: { ...current.revision, revision: current.revision.revision + 1 },
          },
          evaluatedAt,
        ),
      ).toBeNull();
    }),
  );

  it.effect('rejects purchase Product Unit evidence even when its ID and dimension match', () =>
    Effect.gen(function* purchaseUnitEvidence() {
      const binding = yield* bind();
      const purchaseUnit = {
        ...current,
        revision: { ...current.revision, ref: { ...unitRef, resourceType: 'commerce.catalog.product-unit' as const } },
      };
      expect(resolveDiscoveryMeasurement(definition, stored, binding, purchaseUnit, evaluatedAt)).toBeNull();
    }),
  );

  it.effect('does not resolve a bound noncanonical symbol even when there are no bounds', () =>
    Effect.gen(function* canonicalPrecision() {
      const canonical = {
        ...definition,
        canonicalUnit: 'cm',
        decimalPlaces: 0,
        maximumValue: null,
        minimumValue: null,
      };
      const millimetres = yield* bindMeasurementUnit(change, canonical, undefined, current, evaluatedAt);
      expect(
        resolveDiscoveryMeasurement(canonical, { ...stored, amount: '1' }, millimetres, current, evaluatedAt),
      ).toBeNull();

      const centimetreRef = { ...unitRef, resourceId: centimetreUnitId };
      const centimetre = {
        ...current,
        revision: { ...current.revision, meaning: 'Centimetre', ref: centimetreRef },
      };
      const centimetreChange = {
        ...change,
        unit: { ...change.unit, unitRef: centimetreRef },
        unitSymbol: canonical.canonicalUnit,
      };
      const centimetres = yield* bindMeasurementUnit(centimetreChange, canonical, undefined, centimetre, evaluatedAt);
      const centimetreValue = { amount: '1', unitSymbol: canonical.canonicalUnit };
      expect(resolveDiscoveryMeasurement(canonical, centimetreValue, centimetres, centimetre, evaluatedAt)).toEqual({
        amount: centimetreValue.amount,
        dimension: centimetre.revision.dimension,
        kind: definition.valueKind,
        unit: centimetreChange.unit,
      });
    }),
  );

  it.effect('retires only the named binding without requiring current unit evidence', () =>
    Effect.gen(function* retireBinding() {
      const first = yield* bind();
      const secondDefinition = { ...definition, attributeDefinitionId: secondDefinitionId };
      const second = yield* bindMeasurementUnit(
        { ...change, definitionRef: { ...change.definitionRef, resourceId: secondDefinitionId } },
        secondDefinition,
        undefined,
        current,
        evaluatedAt,
      );
      const retirement = {
        definitionRef: change.definitionRef,
        expectedRevision: first.revision,
        state: 'RETIRED',
        unitSymbol: change.unitSymbol,
      } as const;
      const noCurrent = { status: 'NOT_FOUND' } as const;
      const stale = yield* Effect.flip(
        bindMeasurementUnit({ ...retirement, expectedRevision: 0 }, definition, first, noCurrent, evaluatedAt),
      );
      expect(isStale(stale)).toBe(true);
      expect(stale).toMatchObject({ actualRevision: first.revision });
      const missing = yield* Effect.flip(
        bindMeasurementUnit({ ...retirement, expectedRevision: 0 }, definition, undefined, noCurrent, evaluatedAt),
      );
      expect(isInvalid(missing)).toBe(true);

      const wrongDefinition = yield* Effect.flip(
        bindMeasurementUnit(retirement, secondDefinition, first, noCurrent, evaluatedAt),
      );
      expect(isInvalid(wrongDefinition)).toBe(true);
      const wrongTenant = yield* Effect.flip(
        bindMeasurementUnit(retirement, { ...definition, tenantId: foreignTenantId }, first, noCurrent, evaluatedAt),
      );
      expect(isInvalid(wrongTenant)).toBe(true);

      const retired = yield* bindMeasurementUnit(retirement, definition, first, noCurrent, evaluatedAt);
      expect(retired).toEqual({ ...first, revision: first.revision + 1, state: retirement.state });
      expect(resolveDiscoveryMeasurement(definition, stored, retired, current, evaluatedAt)).toBeNull();
      expect(resolveDiscoveryMeasurement(secondDefinition, stored, second, current, evaluatedAt)).toMatchObject({
        amount: stored.amount,
        unit: second.unit,
      });
      const alreadyRetired = yield* Effect.flip(
        bindMeasurementUnit(
          { ...retirement, expectedRevision: retired.revision },
          definition,
          retired,
          current,
          evaluatedAt,
        ),
      );
      expect(isInvalid(alreadyRetired)).toBe(true);
    }),
  );

  it.effect('rejects invalid current unit evidence when the expected binding revision matches', () =>
    Effect.gen(function* invalidOwnerEvidence() {
      const binding = yield* bind();
      const update = { ...change, expectedRevision: binding.revision };
      const invalidEvidence = [
        { ...current, revision: { ...current.revision, dimension: 'mass' } },
        { status: 'RETIRED' },
        { status: 'NOT_FOUND' },
        { ...current, revision: { ...current.revision, revision: current.revision.revision + 1 } },
        {
          ...current,
          revision: { ...current.revision, ref: { ...unitRef, resourceType: 'commerce.catalog.product-unit' } },
        },
        { ...current, revision: { ...current.revision, ref: { ...unitRef, tenantId: foreignTenantId } } },
      ] satisfies readonly ConfigurationUnitCurrent[];
      yield* Effect.all(
        invalidEvidence.map((evidence) =>
          Effect.flip(bindMeasurementUnit(update, definition, binding, evidence, evaluatedAt)).pipe(
            Effect.tap((error) => Effect.sync(() => expect(isInvalid(error)).toBe(true))),
          ),
        ),
      );
      const foreignRef = { ...unitRef, tenantId: foreignTenantId };
      const foreignUnit = yield* Effect.flip(
        bindMeasurementUnit(
          { ...update, unit: { ...update.unit, unitRef: foreignRef } },
          definition,
          binding,
          { ...current, revision: { ...current.revision, ref: foreignRef } },
          evaluatedAt,
        ),
      );
      expect(isInvalid(foreignUnit)).toBe(true);
      const wrongKind = yield* Effect.flip(
        bindMeasurementUnit(update, { ...definition, valueKind: 'TEXT' }, binding, current, evaluatedAt),
      );
      expect(isInvalid(wrongKind)).toBe(true);
    }),
  );

  it.effect('rejects a head for a different symbol or definition even when its revision matches', () =>
    Effect.gen(function* wrongHead() {
      const binding = yield* bind();
      const update = { ...change, expectedRevision: binding.revision };
      const wrongSymbol = yield* Effect.flip(
        bindMeasurementUnit(update, definition, { ...binding, unitSymbol: 'cm' }, current, evaluatedAt),
      );
      expect(isInvalid(wrongSymbol)).toBe(true);
      const wrongDefinition = yield* Effect.flip(
        bindMeasurementUnit(
          update,
          definition,
          { ...binding, definitionRef: { ...binding.definitionRef, resourceId: secondDefinitionId } },
          current,
          evaluatedAt,
        ),
      );
      expect(isInvalid(wrongDefinition)).toBe(true);
    }),
  );

  it.effect('requires the current head revision before appending to the same binding', () =>
    Effect.gen(function* revisionCas() {
      const binding = yield* bind();
      const stale = yield* Effect.flip(bindMeasurementUnit(change, definition, binding, current, evaluatedAt));
      expect(isStale(stale)).toBe(true);
      expect(stale).toMatchObject({ actualRevision: binding.revision });
      const invalid = yield* Effect.flip(
        bindMeasurementUnit({ ...change, expectedRevision: -1 }, definition, binding, current, evaluatedAt),
      );
      expect(isInvalid(invalid)).toBe(true);
      const next = yield* bindMeasurementUnit(
        { ...change, expectedRevision: binding.revision },
        definition,
        binding,
        current,
        evaluatedAt,
      );
      expect(next.revision).toBe(2);
    }),
  );
});
