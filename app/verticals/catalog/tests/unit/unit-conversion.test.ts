import { describe, expect, it } from 'effect-rstest';

import type { BoundUnitSymbol, CurrentUnitRevision } from '../../shared/domain/unit-conversion.ts';
import {
  consistentUnitIndex,
  convertExactDecimal,
  currentUnitFromHistory,
  currentUnitIndex,
  unitConversionFactor,
  unitEquivalents,
} from '../../shared/domain/unit-conversion.ts';

const centimetreBase = { denominator: '100', numerator: '1', revision: 1, unitId: 'metre' };
const metre: CurrentUnitRevision = { dimension: 'length', revision: 1, stableSince: 1, unitId: 'metre' };
const centimetre: CurrentUnitRevision = {
  base: centimetreBase,
  dimension: 'length',
  revision: 1,
  stableSince: 1,
  unitId: 'centimetre',
};
const millimetre: CurrentUnitRevision = {
  base: { denominator: '10', numerator: '1', revision: 1, unitId: 'centimetre' },
  dimension: 'length',
  revision: 2,
  stableSince: 2,
  unitId: 'millimetre',
};
// A merchant's own unit: one pallet bay is 1.2 m.
const bay: CurrentUnitRevision = {
  base: { denominator: '1', numerator: '1.2', revision: 1, unitId: 'metre' },
  dimension: 'length',
  revision: 1,
  stableSince: 1,
  unitId: 'bay',
};
const box: CurrentUnitRevision = { dimension: 'length', revision: 1, stableSince: 1, unitId: 'box' };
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

  it('keeps a conversion across a revision that did not change it', () => {
    const revisedCentimetre = currentUnitFromHistory(
      'centimetre',
      [
        { base: centimetreBase, dimension: 'length', revision: 1 },
        { base: { ...centimetreBase }, dimension: 'length', revision: 2 },
      ],
      2,
    );
    expect(revisedCentimetre).toMatchObject({ revision: 2, stableSince: 1 });
    const revisedMetre = currentUnitFromHistory(
      'metre',
      [
        { dimension: 'length', revision: 1 },
        { dimension: 'length', revision: 2 },
      ],
      2,
    );
    expect(revisedMetre).toMatchObject({ revision: 2, stableSince: 1 });
    if (revisedCentimetre === null || revisedMetre === null) {
      return;
    }
    const revised = currentUnitIndex([revisedMetre, revisedCentimetre, millimetre, bay]);
    expect(unitConversionFactor(revised, key(bay), key(millimetre))).toEqual({ denominator: 1n, numerator: 1200n });
    expect(unitConversionFactor(revised, key(centimetre), key(millimetre))).toEqual({
      denominator: 1n,
      numerator: 10n,
    });
  });

  it('withdraws a conversion only on an explicit change or removal', () => {
    const removed = currentUnitFromHistory(
      'centimetre',
      [
        { base: centimetreBase, dimension: 'length', revision: 1 },
        { dimension: 'length', revision: 2 },
        { base: centimetreBase, dimension: 'length', revision: 3 },
      ],
      3,
    );
    expect(removed).toMatchObject({ stableSince: 3 });
    const changed = currentUnitFromHistory(
      'metre',
      [
        { dimension: 'length', revision: 1 },
        {
          base: { denominator: '1', numerator: '1000', revision: 1, unitId: 'kilometre' },
          dimension: 'length',
          revision: 2,
        },
      ],
      2,
    );
    expect(changed).toMatchObject({ stableSince: 2 });
    const revisedMetre = currentUnitIndex([{ ...metre, revision: 2, stableSince: 2 }, centimetre, millimetre, bay]);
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
      stableSince: 1,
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

// Catalog's recorded standard facts, as the migration seeds them.
const standard = [
  { denominator: '1', fromSymbol: 'cm', measuredQuantity: 'length', numerator: '10', toSymbol: 'mm' },
  { denominator: '10', fromSymbol: 'mm', measuredQuantity: 'length', numerator: '1', toSymbol: 'cm' },
];
const unitOf = (
  unitId: string,
  base?: { readonly numerator: string; readonly unitId: string },
): CurrentUnitRevision => {
  const unit: CurrentUnitRevision = { dimension: 'length', revision: 1, stableSince: 1, unitId };
  return base === undefined
    ? unit
    : { ...unit, base: { denominator: '1', numerator: base.numerator, revision: 1, unitId: base.unitId } };
};
const boundTo = (unitId: string, symbol: string, quantity = 'length'): BoundUnitSymbol => ({
  quantity,
  symbol,
  unitId,
});
const kept = (index: ReadonlyMap<string, CurrentUnitRevision>) => [...index.keys()].toSorted();

describe("Catalog's consistent Unit index", () => {
  it('keeps a consistent chain and every Unit nobody contradicts', () => {
    const index = consistentUnitIndex(
      units,
      [boundTo('centimetre', 'cm'), boundTo('millimetre', 'mm'), boundTo('bay', 'bay')],
      standard,
    );
    expect(kept(index)).toEqual(kept(units));
    expect(unitConversionFactor(index, key(centimetre), key(millimetre))).toEqual({ denominator: 1n, numerator: 10n });
  });

  it('drops a Unit bound to two symbols, or to one symbol under two quantities', () => {
    const shared = consistentUnitIndex(units, [boundTo('centimetre', 'cm'), boundTo('centimetre', 'mm')], standard);
    expect(shared.has('centimetre')).toBe(false);
    expect(unitConversionFactor(shared, key(millimetre), key(metre))).toBeNull();
    expect(unitConversionFactor(shared, key(bay), key(metre))).toEqual({ denominator: 5n, numerator: 6n });
    const twoQuantities = consistentUnitIndex(units, [boundTo('box', 'box'), boundTo('box', 'box', 'width')], standard);
    expect(twoQuantities.has('box')).toBe(false);
    // A RETIRED binding is withdrawn: only BOUND bindings are ever passed in.
    expect(consistentUnitIndex(units, [boundTo('centimetre', 'cm')], standard).has('centimetre')).toBe(true);
  });

  it('drops two Units on one standard symbol whose chains meet at another factor', () => {
    // Both are bound to cm, but one is a centimetre and the other a millimetre of the same metre.
    const index = consistentUnitIndex(units, [boundTo('centimetre', 'cm'), boundTo('millimetre', 'cm')], standard);
    expect(index.has('centimetre')).toBe(false);
    expect(index.has('millimetre')).toBe(false);
    expect(kept(index)).toEqual(['bay', 'box', 'metre']);
    // Two Units on one standard symbol that agree at 1 both stay.
    const twin = unitOf('twin', { numerator: '0.01', unitId: 'metre' });
    const agreeing = currentUnitIndex([metre, centimetre, twin]);
    expect(kept(consistentUnitIndex(agreeing, [boundTo('centimetre', 'cm'), boundTo('twin', 'cm')], standard))).toEqual(
      ['centimetre', 'metre', 'twin'],
    );
  });

  it('cuts a cm/mm contradiction through m, and keeps m with an unrelated km to m', () => {
    // The merchant recorded cm and mm both as 1/100 m: Catalog's fact says 1 cm = 10 mm.
    const ownCentimetre = unitOf('own-cm', { numerator: '0.01', unitId: 'metre' });
    const ownMillimetre = unitOf('own-mm', { numerator: '0.01', unitId: 'metre' });
    const inch = unitOf('inch', { numerator: '2.54', unitId: 'own-mm' });
    const kilometre = unitOf('kilometre', { numerator: '1000', unitId: 'metre' });
    const all = currentUnitIndex([metre, ownCentimetre, ownMillimetre, inch, kilometre]);
    const index = consistentUnitIndex(
      all,
      [boundTo('own-cm', 'cm'), boundTo('own-mm', 'mm'), boundTo('metre', 'm'), boundTo('kilometre', 'km')],
      standard,
    );
    expect(kept(index)).toEqual(['inch', 'kilometre', 'metre']);
    expect(unitConversionFactor(index, key(inch), key(metre))).toBeNull();
    expect(unitConversionFactor(index, key(kilometre), key(metre))).toEqual({ denominator: 1n, numerator: 1000n });
  });

  it('drops every Unit strictly between a contradicting Unit and the shared one', () => {
    // own-mm -> decimetre -> metre and own-cm -> metre meet at metre at 1/100 : 1/100.
    const decimetre = unitOf('decimetre', { numerator: '0.1', unitId: 'metre' });
    const ownMillimetre = unitOf('own-mm', { numerator: '0.1', unitId: 'decimetre' });
    const ownCentimetre = unitOf('own-cm', { numerator: '0.01', unitId: 'metre' });
    const hand = unitOf('hand', { numerator: '1', unitId: 'decimetre' });
    const all = currentUnitIndex([metre, decimetre, ownMillimetre, ownCentimetre, hand]);
    const index = consistentUnitIndex(all, [boundTo('own-cm', 'cm'), boundTo('own-mm', 'mm')], standard);
    expect(kept(index)).toEqual(['hand', 'metre']);
    expect(unitConversionFactor(index, key(hand), key(metre))).toBeNull();
  });

  it('never judges a custom symbol: two attributes may each mean their own bal', () => {
    const crate = unitOf('crate');
    const bal10 = unitOf('bal10', { numerator: '10', unitId: 'crate' });
    const bal20 = unitOf('bal20', { numerator: '20', unitId: 'crate' });
    const all = currentUnitIndex([crate, bal10, bal20]);
    const index = consistentUnitIndex(all, [boundTo('bal10', 'bal'), boundTo('bal20', 'bal')], standard);
    expect(kept(index)).toEqual(['bal10', 'bal20', 'crate']);
    expect(unitConversionFactor(index, key(bal10), key(crate))).toEqual({ denominator: 1n, numerator: 10n });
    expect(unitConversionFactor(index, key(bal20), key(crate))).toEqual({ denominator: 1n, numerator: 20n });
  });
});
