import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CURRENT_AVAILABILITY_SET_MAXIMUM,
  currentAvailabilitySetOperation,
} from '../../src/apis/current-availability-set.ts';
import { AvailabilitySetItemSchema, AvailabilitySetRequestSchema } from '../../src/domain/current-availability.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const ref = <const Type extends string>(type: Type, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const uuid = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`;
type UnitRef = ReturnType<typeof ref<'product-unit'>>;
const unitRef = ref('product-unit', '22222222-2222-4222-8222-222222222222');
const selection = (index: number) => ({
  productRef: ref('product', '33333333-3333-4333-8333-333333333333'),
  variantRef: ref('variant', uuid(index)),
});
type Selection = ReturnType<typeof selection>;
const item = (index: number) => ({ selection: selection(index), unitRef });
interface SetItem {
  readonly requiredAmount?: string;
  readonly selection: Selection;
  readonly unitRef: UnitRef;
}
type ItemInput = SetItem & {
  readonly available?: { readonly amount: string; readonly unitRef: UnitRef };
  readonly coverage?: 'COVERED' | 'INSUFFICIENT' | 'SOLD_OUT' | 'UNVERIFIABLE';
  readonly state: 'IN_STOCK' | 'OUT_OF_STOCK' | 'UNKNOWN';
};
const setRequest = (items: readonly SetItem[]) => ({ contextResolutionRef: 'market', items });
const decodesSet = (items: readonly SetItem[]) =>
  Option.isSome(Schema.decodeUnknownOption(AvailabilitySetRequestSchema)(setRequest(items)));
const decodesItem = (input: ItemInput) => Option.isSome(Schema.decodeUnknownOption(AvailabilitySetItemSchema)(input));

it('names the published Availability set operation', () => {
  expect(currentAvailabilitySetOperation.provider).toEqual({
    entrypointKey: 'commerce.availability.api.current-availability-set',
    moduleId: 'commerce.availability',
    schemaVersion: '1',
  });
});

it('bounds a set to the Catalog page roster limit', () => {
  expect(CURRENT_AVAILABILITY_SET_MAXIMUM).toBe(30);
  const items: SetItem[] = Array.from({ length: CURRENT_AVAILABILITY_SET_MAXIMUM }, (_, index) => item(index));
  expect(decodesSet(items)).toBe(true);
  expect(decodesSet([...items, item(CURRENT_AVAILABILITY_SET_MAXIMUM)])).toBe(false);
});

it('refuses an empty set', () => {
  expect(decodesSet([])).toBe(false);
});

it('refuses a duplicated Selection and Unit item', () => {
  expect(decodesSet([item(1), item(1)])).toBe(false);
});

it('states stock only with the matching amount and Unit', () => {
  expect(decodesItem({ ...item(1), state: 'IN_STOCK' })).toBe(false);
  expect(
    decodesItem({
      ...item(1),
      available: { amount: '1', unitRef },
      state: 'UNKNOWN',
    }),
  ).toBe(false);
  expect(
    decodesItem({
      ...item(1),
      available: { amount: '1', unitRef: ref('product-unit', '55555555-5555-4555-8555-555555555555') },
      state: 'IN_STOCK',
    }),
  ).toBe(false);
  expect(
    decodesItem({
      ...item(1),
      available: { amount: '0', unitRef },
      state: 'OUT_OF_STOCK',
    }),
  ).toBe(true);
  expect(
    decodesItem({
      ...item(1),
      available: { amount: '1.50', unitRef },
      state: 'IN_STOCK',
    }),
  ).toBe(false);
});

it('takes a positive exact required amount, once for each Selection and Unit', () => {
  for (const requiredAmount of ['10', '0.5', '1.50']) {
    expect(decodesSet([{ ...item(1), requiredAmount }]), requiredAmount).toBe(true);
  }
  for (const requiredAmount of ['', '0', '0.0', '-1', '1e3', '01']) {
    expect(decodesSet([{ ...item(1), requiredAmount }]), requiredAmount).toBe(false);
  }
  expect(
    decodesSet([
      { ...item(1), requiredAmount: '10' },
      { ...item(1), requiredAmount: '20' },
    ]),
  ).toBe(false);
});

it('states coverage exactly for a required amount and in agreement with the stock', () => {
  const nine = { ...item(1), available: { amount: '9', unitRef }, state: 'IN_STOCK' as const };
  expect(decodesItem({ ...nine, coverage: 'INSUFFICIENT', requiredAmount: '10' })).toBe(true);
  expect(decodesItem({ ...nine, requiredAmount: '10' })).toBe(false);
  expect(decodesItem({ ...nine, coverage: 'COVERED' })).toBe(false);
  expect(decodesItem({ ...nine, coverage: 'SOLD_OUT', requiredAmount: '10' })).toBe(false);
});
