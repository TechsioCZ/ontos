import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { currentAvailabilityOperation } from '../../src/apis/current-availability.ts';
import { AvailabilityConsumerRequestSchema, totalAvailabilityDemand } from '../../src/domain/current-availability.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const ref = (type: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const request = (amount: string) => ({
  contextResolutionRef: 'market',
  quantity: { amount, unitRef: ref('product-unit', '22222222-2222-4222-8222-222222222222') },
  representedInBundle: false,
  requestedUse: 'INFORMATIONAL',
  selection: {
    productRef: ref('product', '33333333-3333-4333-8333-333333333333'),
    variantRef: ref('variant', '44444444-4444-4444-8444-444444444444'),
  },
});
const accepts = (amount: string) =>
  Option.isSome(Schema.decodeUnknownOption(AvailabilityConsumerRequestSchema)(request(amount)));

it('asks only for a positive exact decimal quantity', () => {
  expect(['1', '0.5', '12.000'].every(accepts)).toBe(true);
  expect(['0', '0.0', '-1', '1e3', ''].some(accepts)).toBe(false);
});

it('names the published Availability operation', () => {
  expect(currentAvailabilityOperation.provider).toEqual({
    entrypointKey: 'commerce.availability.api.current-availability',
    moduleId: 'commerce.availability',
    schemaVersion: '1',
  });
});

const unitOf = (resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: 'commerce.catalog.product-unit' as const,
  tenantId,
});
const unit = unitOf('22222222-2222-4222-8222-222222222222');
const otherUnit = unitOf('55555555-5555-4555-8555-555555555555');
interface Occurrence {
  readonly amount: string;
  readonly ref: string;
  readonly unit: typeof unit;
}
const occurrence = (occurrenceRef: string, amount: string, ofUnit = unit): Occurrence => ({
  amount,
  ref: occurrenceRef,
  unit: ofUnit,
});
const purchaseContext = {
  claim: {
    candidateDigest: 'a'.repeat(64),
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: {
        continuity: {
          guestEvidenceRef: 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111',
          guestSessionRef: 'ccc:guest-session:22222222-2222-4222-8222-222222222222',
        },
        kind: 'GUEST',
      },
      marketId: '33333333-3333-4333-8333-333333333333',
      sellingLegalEntityId: '44444444-4444-4444-8444-444444444444',
      storefrontId: '66666666-6666-4666-8666-666666666666',
      tenantId,
    },
  },
  contextRef: `ccc:purchase:${'x'.repeat(40)}`,
};
const preparation = (amount: string, demand: readonly Occurrence[]) => ({
  ...request(amount),
  assortmentEvidenceRef: 'assortment-evidence-1',
  demand: demand.map((item) => ({ occurrenceRef: item.ref, quantity: { amount: item.amount, unitRef: item.unit } })),
  purchaseContext,
  requestedUse: 'CART_PREPARATION',
});
const preparationAccepted = (value: Schema.Json) =>
  Option.isSome(Schema.decodeUnknownOption(AvailabilityConsumerRequestSchema)(value));

it('names Cart preparation as its own use and sums the occurrences exactly', () => {
  // two independent occurrences of 3 ask for 6 together, never for two separate 3s
  expect(
    preparationAccepted(preparation('6', [occurrence('occurrence-1', '3'), occurrence('occurrence-2', '3')])),
  ).toBe(true);
  expect(
    preparationAccepted(preparation('2.5', [occurrence('occurrence-1', '1.5'), occurrence('occurrence-2', '1')])),
  ).toBe(true);
  expect(
    totalAvailabilityDemand([
      { occurrenceRef: 'a', quantity: { amount: '0.1', unitRef: unit } },
      { occurrenceRef: 'b', quantity: { amount: '0.2', unitRef: unit } },
    ]),
  ).toEqual(Option.some({ amount: '0.3', unitRef: unit }));
});

it('rejects a Cart preparation whose quantity is not the sum, mixes Units or repeats an occurrence', () => {
  const first = occurrence('occurrence-1', '3');
  // the sum of the occurrences is 6, not either 3
  expect(preparationAccepted(preparation('3', [first, occurrence('occurrence-2', '3')]))).toBe(false);
  expect(preparationAccepted(preparation('6', [first, occurrence('occurrence-2', '3', otherUnit)]))).toBe(false);
  expect(preparationAccepted(preparation('6', [first, occurrence('occurrence-1', '3')]))).toBe(false);
  expect(preparationAccepted(preparation('6', []))).toBe(false);
});

it('keeps demand, Assortment evidence and the purchase context out of every other use', () => {
  const withDemand = {
    ...request('3'),
    demand: [{ occurrenceRef: 'occurrence-1', quantity: { amount: '3', unitRef: unit } }],
  };
  expect(preparationAccepted(withDemand)).toBe(false);
  expect(preparationAccepted({ ...request('3'), assortmentEvidenceRef: 'x' })).toBe(false);
  expect(preparationAccepted({ ...request('3'), purchaseContext })).toBe(false);
  // Cart preparation without its demand, its evidence or its purchase context is not a proposal
  expect(preparationAccepted({ ...request('3'), requestedUse: 'CART_PREPARATION' })).toBe(false);
  const complete = preparation('3', [occurrence('occurrence-1', '3')]);
  expect(preparationAccepted(complete)).toBe(true);
  const { purchaseContext: _withoutContext, ...withoutContext } = complete;
  expect(preparationAccepted(withoutContext)).toBe(false);
});
