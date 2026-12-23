import { expect, it } from 'effect-rstest';
import {
  catalogQuantityPredicate,
  matchesConvertedAmount,
  matchesExactPurchaseIncrement,
  pricingLeaseEnd,
} from '../../src/domain/catalog-quantity-handoff.ts';

const matches = (resulting: string, amount: string, total: string) =>
  matchesConvertedAmount({ resulting }, { amount: total }, { amount });

it('advances the lease exactly at the five-minute boundary', () => {
  expect(pricingLeaseEnd('2026-12-31T23:54:59.999Z')).toBe('2027-01-01T00:00:00.000Z');
  expect(pricingLeaseEnd('2026-12-31T23:55:00.000Z')).toBe('2027-01-01T00:05:00.000Z');
});

it('binds the predicate to the exact requested text', () => {
  expect(catalogQuantityPredicate('key', 'PRICING', '1.00')).toBe(
    'commerce.catalog.quantity-preparation:key:PRICING:1.00',
  );
});

it('compares fractional package totals exactly beyond safe integer precision', () => {
  expect(matches('3', '0.1250', '0.375')).toBe(true);
  expect(matches('9007199254740993', '0.1', '900719925474099.3')).toBe(true);
  expect(matches('9007199254740993', '0.1', '900719925474099.2')).toBe(false);
  expect(matches('1.0', '2', '2')).toBe(false);
  expect(matches('1.5', '2', '3')).toBe(false);
});

it('rejects malformed or nonpositive inputs even when the arithmetic would agree', () => {
  for (const value of ['', '0', '0.00', '-1', '+1', '01', '.1', '1.', '1e0', ' 1', '1\n', 'NaN']) {
    expect(matches(value, '1', value)).toBe(false);
    expect(matches('1', value, value)).toBe(false);
  }
});

it('enforces the handoff text ceiling before conversion', () => {
  const limit = '9'.repeat(1000);
  expect(matches(limit, '1', limit)).toBe(true);
  expect(matches(limit, '10', `${limit}0`)).toBe(false);
  expect(matches(`${limit}0`, '1', `${limit}0`)).toBe(false);
  expect(matches('1', `${limit}0`, `${limit}0`)).toBe(false);
});

const purchase = (requested: string, step: string): Parameters<typeof matchesExactPurchaseIncrement>[0] => ({
  changed: false,
  notice: null,
  requested,
  resulting: requested,
  rounding: 'UP',
  status: 'VALID',
  step,
  targetId: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
  unitId: '00000000-0000-4000-8000-000000000003',
  unitRuleRevision: 1,
});

it('requires an unchanged exact increment and whole amounts only for indivisible targets', () => {
  expect(matchesExactPurchaseIncrement(purchase('0.375', '0.125'), true)).toBe(true);
  expect(matchesExactPurchaseIncrement(purchase('0.375', '0.125'), false)).toBe(false);
  expect(matchesExactPurchaseIncrement(purchase('2', '0.5'), false)).toBe(true);
  expect(matchesExactPurchaseIncrement(purchase('2', '3'), true)).toBe(false);
  expect(matchesExactPurchaseIncrement({ ...purchase('2', '1'), resulting: '2.0' }, true)).toBe(false);
  expect(matchesExactPurchaseIncrement({ ...purchase('2', '1'), changed: true, notice: 'ROUNDED' }, true)).toBe(false);
});

it('requires positive canonical plain decimals for both amount and step', () => {
  for (const value of ['0', '-1', '+1', '01', '1.0', '1e0', '0.50', ' 1']) {
    expect(matchesExactPurchaseIncrement(purchase(value, '0.5'), true)).toBe(false);
    expect(matchesExactPurchaseIncrement(purchase('1', value), true)).toBe(false);
  }
});

it('preserves exact remainders beyond floating point and decimal division precision', () => {
  expect(matchesExactPurchaseIncrement(purchase('9007199254740993', '2'), false)).toBe(false);
  const tiny = `0.${'0'.repeat(60)}3`;
  expect(matchesExactPurchaseIncrement(purchase(`0.${'0'.repeat(60)}9`, tiny), true)).toBe(true);
  expect(matchesExactPurchaseIncrement(purchase(`1.${'0'.repeat(60)}1`, '1'), true)).toBe(false);
});

it('bounds normalized purchase text at 1000 characters', () => {
  const limit = '9'.repeat(1000);
  expect(matchesExactPurchaseIncrement(purchase(limit, limit), false)).toBe(true);
  expect(matchesExactPurchaseIncrement(purchase(`${limit}0`, '1'), false)).toBe(false);
  expect(matchesExactPurchaseIncrement(purchase('1', `0.${'0'.repeat(998)}1`), true)).toBe(false);
});
