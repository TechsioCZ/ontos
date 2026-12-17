import { describe, expect, it } from 'effect-rstest';

import type { CurrentUnitRevision } from '../../shared/domain/unit-conversion.ts';
import {
  convertExactDecimal,
  currentUnitIndex,
  unitConversionFactor,
  unitEquivalents,
} from '../../shared/domain/unit-conversion.ts';

const metre: CurrentUnitRevision = { dimension: 'length', revision: 1, unitId: 'metre' };
const centimetre: CurrentUnitRevision = {
  base: { denominator: '100', numerator: '1', revision: 1, unitId: 'metre' },
  dimension: 'length',
  revision: 1,
  unitId: 'centimetre',
};
const millimetre: CurrentUnitRevision = {
  base: { denominator: '10', numerator: '1', revision: 1, unitId: 'centimetre' },
  dimension: 'length',
  revision: 2,
  unitId: 'millimetre',
};
// A merchant's own unit: one pallet bay is 1.2 m.
const bay: CurrentUnitRevision = {
  base: { denominator: '1', numerator: '1.2', revision: 1, unitId: 'metre' },
  dimension: 'length',
  revision: 1,
  unitId: 'bay',
};
const box: CurrentUnitRevision = { dimension: 'length', revision: 1, unitId: 'box' };
const units = currentUnitIndex([metre, centimetre, millimetre, bay, box]);
const key = ({ revision, unitId }: CurrentUnitRevision) => ({ revision, unitId });

describe('Catalog unit conversion from merchant-recorded Unit revisions', () => {
  it('converts along the recorded base chain, in both directions, exactly', () => {
    expect(unitConversionFactor(units, key(centimetre), key(millimetre))).toEqual({ denominator: 1n, numerator: 10n });
    expect(unitConversionFactor(units, key(millimetre), key(centimetre))).toEqual({ denominator: 10n, numerator: 1n });
    expect(unitConversionFactor(units, key(bay), key(millimetre))).toEqual({ denominator: 1n, numerator: 1200n });
    expect(unitConversionFactor(units, key(metre), key(metre))).toEqual({ denominator: 1n, numerator: 1n });
  });

  it('keeps a unit without a recorded conversion distinct instead of guessing', () => {
    expect(unitConversionFactor(units, key(box), key(millimetre))).toBeNull();
    expect(unitConversionFactor(units, key(millimetre), key(box))).toBeNull();
    expect(unitEquivalents(units, key(box))).toEqual([]);
  });

  it('withdraws a conversion when either exact Unit revision is no longer Current', () => {
    const revisedMetre = currentUnitIndex([{ ...metre, revision: 2 }, centimetre, millimetre, bay]);
    expect(unitConversionFactor(revisedMetre, key(bay), key(millimetre))).toBeNull();
    expect(unitConversionFactor(revisedMetre, key(centimetre), key(millimetre))).toEqual({
      denominator: 1n,
      numerator: 10n,
    });
    expect(unitConversionFactor(units, { revision: 1, unitId: 'millimetre' }, key(centimetre))).toBeNull();
  });

  it('never converts across dimensions or through an ambiguous Current revision', () => {
    const gram: CurrentUnitRevision = {
      base: { denominator: '1', numerator: '1', revision: 1, unitId: 'metre' },
      dimension: 'mass',
      revision: 1,
      unitId: 'gram',
    };
    expect(unitConversionFactor(currentUnitIndex([metre, gram]), key(gram), key(metre))).toBeNull();
    const ambiguous = currentUnitIndex([metre, { ...metre, revision: 2 }, centimetre]);
    expect(ambiguous.has('metre')).toBe(false);
    expect(unitConversionFactor(ambiguous, key(centimetre), key(metre))).toBeNull();
  });

  it('lists every Unit the owner can express a quantity in', () => {
    const equivalents = unitEquivalents(units, key(millimetre)).map(
      ({ factor, unit }) => `${unit.unitId}=${convertExactDecimal('1200', factor)}`,
    );
    expect(equivalents.toSorted((left, right) => left.localeCompare(right))).toEqual([
      'bay=1',
      'centimetre=120',
      'metre=1.2',
    ]);
  });

  it('writes only exact, terminating amounts and never rounds', () => {
    expect(convertExactDecimal('100', { denominator: 10n, numerator: 1n })).toBe('10');
    expect(convertExactDecimal('-0.5', { denominator: 1n, numerator: 10n })).toBe('-5');
    expect(convertExactDecimal('1', { denominator: 3n, numerator: 1n })).toBeNull();
    expect(convertExactDecimal('1', { denominator: 10n ** 13n, numerator: 1n })).toBeNull();
    expect(convertExactDecimal('1e3', { denominator: 1n, numerator: 1n })).toBeNull();
  });
});
