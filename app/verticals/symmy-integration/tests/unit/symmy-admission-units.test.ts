import { Option, Schema } from 'effect';
import type { Array as EffectArray } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  isSymmyAdmissionUnitKey,
  SYMMY_ADMISSION_UNIT_ITEMS,
  SYMMY_PRODUCT_UNIT_ITEMS,
  symmyAdmissionUnitKey,
  symmyAdmissionUnits,
  symmyCustomerPlanItems,
  symmyProductPlanItems,
  symmyRequestPageParts,
  symmySinglePlanItem,
} from '../../shared/domain/symmy-admission-units.ts';
import { SymmyCustomerRowsSchema } from '../../shared/domain/symmy-customer-batch.ts';
import { SymmyJobRequestPartSchema } from '../../shared/domain/symmy-job-admission.ts';
import { SymmyProductRowsSchema } from '../../shared/domain/symmy-product-batch.ts';

interface Row {
  readonly name: number;
  readonly weight: number;
}
const rowsOf = (first: number, ...rest: readonly number[]): EffectArray.NonEmptyReadonlyArray<Row> => [
  { name: 0, weight: first },
  ...rest.map((weight, index) => ({ name: index + 1, weight })),
];
const cut = (rows: EffectArray.NonEmptyReadonlyArray<Row>) => symmyAdmissionUnits(rows, ({ weight }) => weight);
const names = (rows: EffectArray.NonEmptyReadonlyArray<Row>) => cut(rows).map((unit) => unit.map(({ name }) => name));
const full = SYMMY_ADMISSION_UNIT_ITEMS;

const decodePart = Schema.decodeUnknownOption(SymmyJobRequestPartSchema);
const acceptsPart = (index: number, of: number, requestKey = 'caller-key') =>
  Option.isSome(decodePart({ bodyDigest: 'b'.repeat(64), index, of, requestKey }));

describe('Symmy admission units', () => {
  it('keeps a request that fits one unit whole, up to exactly its size', () => {
    expect(names(rowsOf(1))).toEqual([[0]]);
    expect(names(rowsOf(full - 1, 1))).toEqual([[0, 1]]);
    expect(names(rowsOf(full - 1, 2))).toEqual([[0], [1]]);
  });

  it('packs rows in request order and never moves a later row into an earlier unit', () => {
    // The last row would fit beside the first one: order wins over density.
    expect(names(rowsOf(full - 10, 20, full - 20, 10))).toEqual([[0], [1, 2], [3]]);
  });

  it('opens no empty unit after exactly full ones', () => {
    expect(names(rowsOf(full, full, full))).toEqual([[0], [1], [2]]);
    expect(names(rowsOf(full / 2, full / 2, full / 2, full / 2))).toEqual([
      [0, 1],
      [2, 3],
    ]);
  });

  it('gives a row heavier than a unit a unit of its own, wherever it stands', () => {
    expect(names(rowsOf(full + 1))).toEqual([[0]]);
    expect(names(rowsOf(full * 3, 1, 1))).toEqual([[0], [1, 2]]);
    expect(names(rowsOf(1, full * 3, 1))).toEqual([[0], [1], [2]]);
    expect(names(rowsOf(1, 1, full * 3))).toEqual([[0, 1], [2]]);
  });

  it('cuts equal rows equally and answers every row once, in order', () => {
    const weights = Array.from({ length: 21_421 }, (_, index) => (index * 7919) % 40);
    const units = cut(rowsOf(5, ...weights));
    expect(cut(rowsOf(5, ...weights))).toEqual(units);
    expect(units.flat()).toEqual(rowsOf(5, ...weights));
    expect(units.every((unit) => unit.reduce((total, { weight }) => total + weight, 0) <= full)).toBe(true);
  });

  it('weighs a row by the plan items it needs', () => {
    const [customer] = Schema.decodeUnknownSync(SymmyCustomerRowsSchema)([
      {
        addresses: [],
        contacts: [],
        customerId: 'customer-1',
        firstName: 'Jana',
        kind: 'PERSON',
        lastName: 'Nováková',
        officialIdentifiers: [],
      },
    ]);
    expect(symmyCustomerPlanItems(customer)).toBe(8);
    expect(symmySinglePlanItem()).toBe(1);
  });

  it('holds 16 customer items in a unit', () => {
    const customers = Schema.decodeUnknownSync(SymmyCustomerRowsSchema)(
      Array.from({ length: 40 }, (_, index) => ({
        addresses: [],
        contacts: [],
        customerId: `customer-${String(index)}`,
        firstName: 'Jana',
        kind: 'PERSON',
        lastName: 'Nováková',
        officialIdentifiers: [],
      })),
    );
    expect(symmyAdmissionUnits(customers, symmyCustomerPlanItems).map((unit) => unit.length)).toEqual([16, 16, 8]);
  });

  it('admits 150 products of a base price and three group prices as one unit', () => {
    const products = Schema.decodeUnknownSync(SymmyProductRowsSchema)(
      Array.from({ length: 171 }, (_, index) => ({
        identifier: { type: 'erpId', value: `P-${String(index)}` },
        lifecycle: 'ACTIVE',
        name: 'Product',
        unsupported: [],
        variants: [
          {
            identifier: { type: 'sku', value: `S-${String(index)}` },
            localized: [],
            prices: [{}, { priceGroupCode: 'A' }, { priceGroupCode: 'B' }, { priceGroupCode: 'C' }].map((group) => ({
              amount: '10.50',
              currencyCode: 'CZK',
              ...group,
            })),
            sku: `S-${String(index)}`,
          },
        ],
      })),
    );
    const unitsOf = (rows: readonly (typeof products)[number][], unitItems?: number) => {
      const [first, ...rest] = rows;
      return first === undefined
        ? []
        : symmyAdmissionUnits([first, ...rest], symmyProductPlanItems, unitItems).map((unit) => unit.length);
    };
    expect(unitsOf(products.slice(0, 150), SYMMY_PRODUCT_UNIT_ITEMS)).toEqual([150]);
    expect(unitsOf(products, SYMMY_PRODUCT_UNIT_ITEMS)).toEqual([170, 1]);
    // The cut products once had, which their saved requests still repeat in.
    expect(unitsOf(products.slice(0, 150))).toEqual([21, 21, 21, 21, 21, 21, 21, 3]);
  });

  it('puts fewer of the larger product parts on a page of the job read', () => {
    expect([symmyRequestPageParts('productsBatch'), symmyRequestPageParts('customersBatch')]).toEqual([4, 16]);
  });

  it('names each unit of each cut apart, under keys the admission accepts', () => {
    const digest = 'a'.repeat(64);
    const keys = [2, 3].flatMap((units) =>
      Array.from({ length: units }, (_, index) => symmyAdmissionUnitKey(digest, index, units)),
    );
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((key) => isSymmyAdmissionUnitKey(key))).toBe(true);
    expect(keys.every((requestKey) => acceptsPart(0, 2, requestKey))).toBe(true);
  });

  it('tells the key of a unit from every other key', () => {
    const digest = 'a'.repeat(64);
    for (const key of [
      'u0-2',
      `u0-2-${digest.slice(1)}`,
      `u0-2-${digest}0`,
      `u0-2-${digest.toUpperCase()}`,
      `u-2-${digest}`,
      `U0-2-${digest}`,
      `x-u0-2-${digest}`,
      digest,
    ]) {
      expect(isSymmyAdmissionUnitKey(key), key).toBe(false);
    }
    expect(isSymmyAdmissionUnitKey(`u12-345-${digest}`)).toBe(true);
  });

  it('accepts a part only with the digest of its whole body', () => {
    expect(Option.isNone(decodePart({ index: 0, of: 2, requestKey: 'caller-key' }))).toBe(true);
    expect(Option.isNone(decodePart({ bodyDigest: 'body', index: 0, of: 2, requestKey: 'caller-key' }))).toBe(true);
  });

  it('accepts only a part that lies inside a request of at least two', () => {
    expect([acceptsPart(0, 2), acceptsPart(1, 2), acceptsPart(167, 168)]).toEqual([true, true, true]);
    expect([acceptsPart(2, 2), acceptsPart(-1, 2), acceptsPart(0, 1), acceptsPart(0.5, 2)]).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});
