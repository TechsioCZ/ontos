import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const guestProjectionBasis = await import('@app/commerce-customer-context-contracts/guest-projection-basis');

const tuple = {
  channel: 'B2C',
  languageTag: 'cs-CZ',
  marketId: 'market-cz',
  sellingLegalEntityId: '22222222-2222-4222-8222-222222222222',
  storefrontAppId: 'retail-storefront',
  tenantId: '11111111-1111-4111-8111-111111111111',
};
const basis = {
  basisKey: `v1:${'a'.repeat(64)}`,
  interval: { validUntil: '2026-12-31T00:00:00.000Z' },
  revisions: {
    marketAssociationId: 'association-1',
    marketAssociationRevision: 3,
    marketDefinitionRevisionId: 'definition-revision-7',
    registryOwnerRevision: 'registry-revision-5',
  },
  storefrontApplicationId: '44444444-4444-4444-8444-44444444abcd',
  tuple,
};

it('publishes exactly the material-basis schemas and their strict parse options on the subpath', () => {
  const { GUEST_PROJECTION_BASIS_PARSE_OPTIONS: parseOptions, ...schemas } = guestProjectionBasis;
  expect(parseOptions).toEqual({ onExcessProperty: 'error' });
  expect(Object.keys(schemas).toSorted()).toEqual([
    'GuestDiscoverySliceBasisOutcomeSchema',
    'GuestMaterialBasisIntervalSchema',
    'GuestMaterialBasisKeySchema',
    'GuestMaterialBasisRevisionsSchema',
    'GuestMaterialBasisSchema',
    'GuestMaterialFactsSchema',
    'GuestProjectionTupleSchema',
  ]);
  expect(Object.values(schemas).every((exported) => Schema.isSchema(exported))).toBe(true);
});

it('rejects an excess property when decoded with the published parse options', () => {
  expect(() =>
    Schema.decodeUnknownSync(guestProjectionBasis.GuestProjectionTupleSchema)(
      { ...tuple, principalId: '33333333-3333-4333-8333-333333333333' },
      guestProjectionBasis.GUEST_PROJECTION_BASIS_PARSE_OPTIONS,
    ),
  ).toThrow();
});

it('round-trips an eligible basis through the published subpath', () => {
  const eligible = { basis, outcome: 'ELIGIBLE_PROJECTION_BASIS' };
  const decoded = Schema.decodeUnknownSync(guestProjectionBasis.GuestDiscoverySliceBasisOutcomeSchema)(eligible);
  expect(Schema.encodeSync(guestProjectionBasis.GuestDiscoverySliceBasisOutcomeSchema)(decoded)).toEqual(eligible);
});

it('rejects a basis for the B2B channel', () => {
  expect(() =>
    Schema.decodeUnknownSync(guestProjectionBasis.GuestMaterialBasisSchema)({
      ...basis,
      tuple: { ...tuple, channel: 'B2B' },
    }),
  ).toThrow();
});

it('requires the canonical lowercase storefront application UUID on the material basis', () => {
  const decode = Schema.decodeUnknownSync(guestProjectionBasis.GuestMaterialBasisSchema);
  const { storefrontApplicationId, ...withoutApplicationId } = basis;
  expect(decode(basis).storefrontApplicationId).toBe(storefrontApplicationId);
  expect(() => decode(withoutApplicationId)).toThrow();
  expect(() => decode({ ...basis, storefrontApplicationId: storefrontApplicationId.toUpperCase() })).toThrow();
  expect(() => decode({ ...basis, storefrontApplicationId: tuple.storefrontAppId })).toThrow();
});
