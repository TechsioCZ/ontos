import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { PickupVerificationSchema } from '../../shared/domain/pickup.ts';
import type { PickupProof, PickupSelection, PickupPage } from '../../shared/domain/pickup.ts';
import { discoverPickup, verifyPickup } from '../../src/domain/pickup.ts';

const scope = {
  accountRef: 'account',
  channel: 'B2C',
  country: 'CZ',
  environment: 'TEST',
  kind: 'PICKUP',
  legalEntityId: 'seller',
  marketId: 'market',
  methodRef: 'method',
  serviceRef: 'service',
  sourceSystem: 'carrier',
  storefrontId: 'store',
  tenantId: 'ca048028-8e6a-4ebb-a6bb-75130534270e',
} as const;
const query = { ...scope, area: 'Praha' };
const binding = { ...scope, destinationRef: 'a', offerRef: 'offer', offerRevision: '1', purchaseRef: 'purchase' };
const identity = { destinationRef: 'a', incarnationRef: 'first', originalId: '42', ownerModuleId: 'delivery' };
const occurrence = {
  configurationRevision: '1',
  occurrenceRef: 'one',
  quantity: '2',
  selectionRef: 'sku',
  unitOfMeasure: 'pcs',
  variantRef: 'v',
};
const postalAddress = { addressLine1: 'A 1', city: 'Praha', countryCode: 'CZ', postalCode: '10000' };
const selection: PickupSelection = {
  ...binding,
  destinationRevision: '1',
  identity,
  occurrences: [occurrence],
  postalAddress,
};
const proof: PickupProof = {
  binding,
  checks: [{ eligible: true, occurrence }],
  point: {
    destinationRef: 'a',
    destinationRevision: '1',
    displayName: 'New name',
    identity,
    postalAddress,
    safeProviderCorrelation: 'safe',
    status: 'OPEN',
    validFrom: 1,
    validUntil: 30,
  },
  validFrom: 5,
  validUntil: 20,
};
const page: PickupPage = {
  availability: 'AVAILABLE',
  coverage: 'COMPLETE',
  points: [proof.point],
  query,
  validFrom: 1,
  validUntil: 12,
};

it('keeps stale discovery informational while exact independent evidence remains current', () => {
  expect(discoverPickup(query, [page], 12)).toMatchObject({
    candidates: [{ state: 'INFORMATION_ONLY' }],
    complete: false,
    warning: 'PROVIDER_UNAVAILABLE',
  });
  expect(discoverPickup(query, [], 10)).toEqual({ candidates: [], complete: false, warning: 'PROVIDER_UNAVAILABLE' });
  expect(Schema.is(Schema.TaggedStruct('RETRY', {}))(verifyPickup(selection, undefined, 10))).toBe(true);
  const result = verifyPickup(selection, proof, 12);
  expect(Schema.is(PickupVerificationSchema)(result)).toBe(true);
  expect(result).toMatchObject({
    snapshot: {
      displayName: 'New name',
      ownerRevision: '1',
      pickupDestinationRef: {
        moduleId: 'delivery',
        resourceId: 'a',
        resourceType: 'fulfillment.pickup-destination',
        tenantId: scope.tenantId,
      },
      postalAddress,
      safeProviderCorrelation: 'safe',
      validFrom: '1970-01-01T00:00:00.005Z',
      validUntil: '1970-01-01T00:00:00.020Z',
    },
    validUntil: 20,
  });
  const stale = Schema.is(Schema.TaggedStruct('STALE', {}));
  expect(stale(verifyPickup(selection, proof, 20))).toBe(true);
  expect(stale(verifyPickup(selection, { ...proof, point: { ...proof.point, validUntil: 12 } }, 12))).toBe(true);
});
it('isolates guest discovery and preserves explicit coverage and closure', () => {
  for (const key of ['tenantId', 'accountRef', 'environment', 'serviceRef', 'area', 'storefrontId', 'sourceSystem']) {
    expect(discoverPickup({ ...query, [key]: 'other' }, [page], 10).candidates).toHaveLength(0);
  }
  expect(discoverPickup(query, [{ ...page, coverage: 'PARTIAL', points: [] }], 10).complete).toBe(false);
  expect(discoverPickup(query, [{ ...page, points: [{ ...proof.point, status: 'CLOSED' }] }], 10)).toMatchObject({
    candidates: [{ state: 'CLOSED' }],
    complete: true,
  });
  expect(discoverPickup(query, [{ ...page, availability: 'OUTAGE' }], 10).warning).toBe('PROVIDER_UNAVAILABLE');
});
it('rejects substitutions, recycled codes and disappeared locations and requires confirmation after a move', () => {
  for (const change of [
    { destinationRef: 'b' },
    { identity: { ...identity, incarnationRef: 'second' } },
    { status: 'REMOVED' as const },
    { status: 'CLOSED' as const },
  ]) {
    expect(
      Schema.is(Schema.TaggedStruct('RESELECT', {}))(
        verifyPickup(selection, { ...proof, point: { ...proof.point, ...change } }, 10),
      ),
    ).toBe(true);
  }
  for (const change of [{ destinationRevision: '2' }, { postalAddress: { ...postalAddress, addressLine1: 'A 2' } }]) {
    expect(Schema.is(Schema.TaggedStruct('RECONFIRM', {}))(verifyPickup({ ...selection, ...change }, proof, 10))).toBe(
      true,
    );
  }
  for (const key of ['offerRevision', 'purchaseRef', 'serviceRef', 'accountRef', 'sourceSystem', 'environment']) {
    expect(
      Schema.is(Schema.TaggedStruct('RESELECT', {}))(verifyPickup({ ...selection, [key]: 'other' }, proof, 10)),
    ).toBe(true);
  }
});
it('requires a one-to-one purchase occurrence check including quantity, unit and configuration', () => {
  const second = { ...occurrence, occurrenceRef: 'two' };
  const purchase = { ...selection, occurrences: [occurrence, second] } as const;
  expect(Schema.is(Schema.TaggedStruct('RETRY', {}))(verifyPickup(purchase, proof, 10))).toBe(true);
  for (const key of ['configurationRevision', 'unitOfMeasure', 'quantity', 'occurrenceRef']) {
    expect(
      Schema.is(Schema.TaggedStruct('RETRY', {}))(
        verifyPickup({ ...selection, occurrences: [{ ...occurrence, [key]: '3' }] }, proof, 10),
      ),
    ).toBe(true);
  }
  expect(
    Schema.is(Schema.TaggedStruct('INELIGIBLE', {}))(
      verifyPickup(purchase, { ...proof, checks: [...proof.checks, { eligible: false, occurrence: second }] }, 10),
    ),
  ).toBe(true);
});
it('maps a merchant location without inventing a carrier', () => {
  const local = { ...binding, accountRef: 'shop', kind: 'MERCHANT', sourceSystem: 'shop' } as const;
  expect(verifyPickup({ ...selection, ...local }, { ...proof, binding: local }, 10)).toMatchObject({
    snapshot: { pickupDestinationRef: { resourceId: 'a' } },
  });
});
