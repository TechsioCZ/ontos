import { readCollectionCapability } from '../../src/api/delivery-services.ts';
import {
  CollectionCapabilityRequestSchema,
  CollectionCapabilityResponseSchema,
} from '../../shared/apis/collection-capability.ts';
import { MethodConfigurationSchema } from '../../shared/domain/configuration.ts';
import type { MethodConfiguration } from '../../shared/domain/configuration.ts';
import { configureDelivery } from '../../src/domain/configuration.ts';
import { simulatedOwners } from '../support/checkout.ts';

import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  CollectionSelectionSchema,
  PaymentCodCapabilitySchema,
  PaymentPickupCollectionCapabilitySchema,
} from '../../shared/domain/collection.ts';
import type { CollectionProof } from '../../shared/domain/collection.ts';
import {
  verifyPaymentRequest,
  merchantOptions,
  paymentEvidence,
  verifyCollection,
} from '../../src/domain/collection.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const cod = {
  accountRef: 'account',
  amountMinor: 34_851,
  channel: 'B2C',
  country: 'CZ',
  currency: 'CZK',
  destinationRef: 'a',
  destinationRevision: '1',
  environment: 'TEST',
  kind: 'PICKUP',
  legalEntityId: 'seller',
  marketId: 'market',
  methodRef: 'method',
  offerRef: 'offer',
  offerRevision: '1',
  purchaseRef: 'purchase',
  serviceRef: 'service',
  sourceSystem: 'carrier',
  storefrontId: 'store',
  tenantId: 't',
  variant: 'APP',
} as const;
const proof: CollectionProof = {
  authority: 'CARRIER',
  capabilityEvidenceRef: 'evidence',
  configuredVariants: ['APP'],
  destinationVerified: true,
  maximumMinor: 34_851,
  methodEnabled: true,
  selection: cod,
  supportedVariants: ['APP'],
  validFrom: 1,
  validUntil: 20,
};
const local = {
  ...cod,
  kind: 'MERCHANT',
  pickupCapabilityRef: 'card-ref',
  sourceSystem: 'shop',
  variant: 'CARD',
} as const;
const card: CollectionProof = {
  ...proof,
  authority: 'POS',
  configuredVariants: ['CARD', 'CASH'],
  selection: local,
  supportedVariants: ['CARD', 'CASH'],
};
const cash: CollectionProof = {
  ...card,
  capabilityEvidenceRef: 'cash-proof',
  selection: { ...local, pickupCapabilityRef: 'cash-ref', variant: 'CASH' },
};

it.effect('projects exact Payment evidence with the collecting service and no internal fields', () =>
  Effect.gen(function* checkEvidence() {
    const result = yield* paymentEvidence(cod, proof, 10);
    expect(Schema.is(PaymentCodCapabilitySchema)(result)).toBe(true);
    const expectedCod = {
      capabilityEvidenceRef: 'evidence',
      carrier: { accountRef: 'account', environment: 'TEST', sourceSystem: 'carrier' },
      deliveryOfferRef: 'offer',
    };
    expect(result).toMatchObject(expectedCod);
    expect(result).not.toHaveProperty('validUntil');
    const merchant = yield* paymentEvidence(local, card, 10);
    expect(Schema.is(PaymentPickupCollectionCapabilitySchema)(merchant)).toBe(true);
    const expectedMerchant = { capabilityEvidenceRef: 'evidence', pickupCapabilityRef: 'card-ref' };
    expect(merchant).toMatchObject(expectedMerchant);
    expect(merchant).not.toHaveProperty('validUntil');
    const unavailable = yield* Effect.flip(paymentEvidence(local, undefined, 10));
    expect(unavailable.port).toBe('PICKUP_CAPABILITY');
  }),
);
it('rejects foreign choices, stale evidence and one haler differences', () => {
  for (const key of [
    'offerRef',
    'offerRevision',
    'tenantId',
    'legalEntityId',
    'purchaseRef',
    'methodRef',
    'serviceRef',
    'accountRef',
    'environment',
    'sourceSystem',
    'destinationRef',
    'destinationRevision',
  ]) {
    expect(verifyCollection({ ...cod, [key]: 'other' }, proof, 10)).toMatchObject({
      reason: 'OFFER_NOT_CURRENT',
    });
  }
  expect(
    Schema.is(Schema.TaggedStruct('NOT_SUPPORTED', {}))(verifyCollection({ ...cod, amountMinor: 34_850 }, proof, 10)),
  ).toBe(true);
  expect(Schema.is(Schema.TaggedStruct('NOT_SUPPORTED', {}))(verifyCollection(cod, proof, 20))).toBe(true);
  expect(Schema.is(CollectionSelectionSchema)({ ...cod, amountMinor: 348.51 })).toBe(false);
  expect(Schema.is(CollectionSelectionSchema)({ ...cod, currency: 'EUR' })).toBe(false);
});
it('honours the method veto, source authority, actual limits and zero payable', () => {
  for (const change of [{ methodEnabled: false }, { supportedVariants: [] }, { minimumMinor: 34_852 }]) {
    expect(
      Schema.is(Schema.TaggedStruct('NOT_SUPPORTED', {}))(verifyCollection(cod, { ...proof, ...change }, 10)),
    ).toBe(true);
  }
  for (const amountMinor of [0, 34_852]) {
    const selection = { ...cod, amountMinor };
    expect(verifyCollection(selection, { ...proof, selection }, 10)).toMatchObject({
      reason: 'AMOUNT_OUTSIDE_COD_CONSTRAINTS',
    });
  }
  expect(
    Schema.is(Schema.TaggedStruct('UNAVAILABLE', {}))(
      verifyCollection(cod, { ...proof, destinationVerified: false }, 10),
    ),
  ).toBe(true);
  expect(
    Schema.is(Schema.TaggedStruct('UNAVAILABLE', {}))(verifyCollection(local, { ...card, authority: 'CARRIER' }, 10)),
  ).toBe(true);
  const home = { ...cod, kind: 'HOME' } as const;
  expect(
    Schema.is(Schema.TaggedStruct('SUPPORTED', {}))(verifyCollection(home, { ...proof, selection: home }, 10)),
  ).toBe(true);
});
it.effect('applies inclusive POS limits to each listed variant and the exact Payment request', () =>
  Effect.gen(function* posLimits() {
    const limited = { ...card, maximumMinor: 34_851, minimumMinor: 101 };
    for (const amountMinor of [100, 101, 34_851, 34_852]) {
      const selection = { ...local, amountMinor };
      const evidence = { ...limited, selection };
      const allowed = amountMinor === 101 || amountMinor === 34_851;
      const decision = yield* verifyPaymentRequest(
        {
          amount: { amountMinor, currency: 'CZK' },
          pickupCapabilityRef: local.pickupCapabilityRef,
          scope: { legalEntityId: local.legalEntityId, tenantId: local.tenantId },
        },
        selection,
        evidence,
        10,
      );
      expect(decision).toMatchObject(
        allowed ? { _tag: 'SUPPORTED' } : { _tag: 'NOT_SUPPORTED', reason: 'AMOUNT_OUTSIDE_COLLECTION_CONSTRAINTS' },
      );
      expect(merchantOptions(selection, [evidence], 10)).toHaveLength(allowed ? 1 : 0);
    }
    expect(merchantOptions(local, [{ ...card, maximumMinor: 34_850 }, cash], 10)).toMatchObject([
      { variants: [{ variant: 'CASH' }] },
    ]);
  }),
);
it('returns one on-site method with independently verified variants', () => {
  expect(merchantOptions(local, [card, cash], 10)).toEqual([
    {
      method: 'PAY_ON_PICKUP_OR_ON_SITE',
      variants: [
        { pickupCapabilityRef: 'card-ref', validUntil: 20, variant: 'CARD' },
        { pickupCapabilityRef: 'cash-ref', validUntil: 20, variant: 'CASH' },
      ],
    },
  ]);
  expect(merchantOptions(local, [{ ...card, configuredVariants: [] }, cash], 10)).toMatchObject([
    { variants: [{ variant: 'CASH' }] },
  ]);
  expect(merchantOptions(local, [{ ...card, supportedVariants: [] }], 10)).toEqual([]);
  expect(merchantOptions({ ...local, purchaseRef: 'other' }, [card, cash], 10)).toEqual([]);
  expect(Schema.is(Schema.TaggedStruct('NOT_SUPPORTED', {}))(verifyCollection(local, cash, 10))).toBe(true);
  const substituted = { ...local, pickupCapabilityRef: 'a' };
  expect(
    Schema.is(Schema.TaggedStruct('NOT_SUPPORTED', {}))(
      verifyCollection(substituted, { ...card, selection: substituted }, 10),
    ),
  ).toBe(true);
});

it.effect('binds the narrow Payment request to the trusted selection and independent purchase proof', () =>
  Effect.gen(function* verifyPort() {
    const request = {
      amount: { amountMinor: 34_851, currency: 'CZK' },
      deliveryOfferRef: 'offer',
      scope: { legalEntityId: 'seller', tenantId: 't' },
    } as const;
    const result = yield* verifyPaymentRequest(request, cod, proof, 10);
    expect(result).toMatchObject({ capabilityEvidenceRef: 'evidence', deliveryOfferRef: 'offer' });
    for (const change of [
      { deliveryOfferRef: 'other' },
      { amount: { ...request.amount, amountMinor: 34_852 } },
      { scope: { ...request.scope, legalEntityId: 'other' } },
    ]) {
      const error = yield* Effect.flip(verifyPaymentRequest({ ...request, ...change }, cod, proof, 10));
      expect(error.port).toBe('DELIVERY_CAPABILITY');
    }
    const foreign = yield* verifyPaymentRequest(request, { ...cod, purchaseRef: 'other' }, proof, 10);
    expect(foreign).toMatchObject({ deliveryOfferRef: 'offer', reason: 'OFFER_NOT_CURRENT' });
    const pickup = yield* verifyPaymentRequest(
      { amount: request.amount, pickupCapabilityRef: 'card-ref', scope: request.scope },
      local,
      card,
      10,
    );
    expect(pickup).toMatchObject({ capabilityEvidenceRef: 'evidence', pickupCapabilityRef: 'card-ref' });
  }),
);

const current = {
  revision: '1',
  serviceRef: 'service',
  sourceRef: 'shop',
  state: 'CURRENT',
  validUntil: 8_640_000_000_000_000,
} as const;
const location = Schema.decodeUnknownSync(MethodConfigurationSchema)({
  language: 'cs',
  merchantVariants: ['CARD', 'CASH'],
  method: {
    ...current,
    countries: ['CZ'],
    enabled: true,
    excludedSelections: [],
    excludedVariants: [],
    geography: {
      ...current,
      authority: 'AUTHORIZED_CONFIGURATION',
      carrierProvidesRules: false,
      requirement: 'COUNTRY',
    },
    kind: 'MERCHANT',
    locationRef: 'a',
    methodRef: 'method',
    prepaymentOnly: false,
    quantityLimits: [],
    scopes: [local],
  },
  requiresPhone: false,
  revision: 1,
  shortName: 'Shop',
  tariffs: [],
});
const options = {
  _tag: 'OPTIONS',
  amountMinor: 34_851,
  chargeRef: 'charge',
  currency: 'CZK',
  offerRef: 'offer',
  offerRevision: '1',
  purchaseRef: 'purchase',
} as const;
const { _tag: _options, ...base } = options;
const verify = { ...base, pickupCapabilityRef: local.pickupCapabilityRef, variant: local.variant };
const live = (p: CollectionProof) => ({ ...p, validFrom: 0, validUntil: current.validUntil });
const context = (method: MethodConfiguration, withOptions = true) => ({
  readKey: 'commerce.delivery.collection-capability',
  scope: {
    authMethod: 'session',
    correlationId: 'test',
    legalEntityId: 'seller',
    principalId: 'reader',
    tenantId: 't',
    trustedStorefrontId: 'store',
  } as const,
  services: {
    current: () => Effect.succeed({ methods: [method], providers: [] }),
    sources: {
      ...(withOptions
        ? {
            ...simulatedOwners(),
            collectionOptions: () =>
              Effect.succeed({ chargeRef: 'charge', proofs: [live(card), live(cash)], target: local }),
          }
        : simulatedOwners()),
      collection: () => Effect.succeed({ chargeRef: 'charge', proof: live(card), selection: local }),
    },
  },
});
it.effect('reads only authorized current variants and keeps the untagged verification request', () =>
  Effect.gen(function* readOptions() {
    expect(Schema.is(CollectionCapabilityRequestSchema)(verify)).toBe(true);
    expect(Schema.is(CollectionCapabilityRequestSchema)({ ...options, variant: 'APP' })).toBe(false);
    const result = yield* readCollectionCapability(options, context(location));
    expect(Schema.is(CollectionCapabilityResponseSchema)(result.result)).toBe(true);
    expect(result).toEqual({
      evidence: { resultCount: 1 },
      result: { _tag: 'OPTIONS', methods: merchantOptions(local, [live(card), live(cash)], 10) },
    });
    const shorter = { ...location, method: { ...location.method, validUntil: 15 } };
    expect(merchantOptions(local, [card], 10, shorter)).toMatchObject([{ variants: [{ validUntil: 15 }] }]);
    expect(merchantOptions(local, [card], 15, shorter)).toEqual([]);
    const onlyCash = context({ ...location, merchantVariants: ['CASH'] });
    const cashResult = yield* readCollectionCapability(options, onlyCash);
    expect(cashResult.result).toMatchObject({ methods: merchantOptions(local, [live(cash)], 10) });
    const denied = yield* readCollectionCapability(verify, onlyCash);
    expect(Predicate.isTagged(denied.result, 'NOT_SUPPORTED')).toBe(true);
    expect(denied.result).toMatchObject({ pickupCapabilityRef: 'card-ref', reason: 'COLLECTION_NOT_SUPPORTED' });
    const supported = yield* readCollectionCapability(verify, context(location));
    expect(Predicate.isTagged(supported.result, 'SUPPORTED')).toBe(true);
    const { merchantVariants: _, ...none } = location;
    expect((yield* readCollectionCapability(options, context(none))).result).toMatchObject({ methods: [] });
    const prepaid = context({ ...none, method: { ...none.method, prepaymentOnly: true } });
    expect(Predicate.isTagged((yield* readCollectionCapability(verify, prepaid)).result, 'NOT_SUPPORTED')).toBe(true);
    for (const input of [
      { ...options, amountMinor: 34_852 },
      { ...options, chargeRef: 'other' },
      { ...options, purchaseRef: 'other' },
      { ...verify, pickupCapabilityRef: 'a' },
    ]) {
      expect((yield* Effect.flip(readCollectionCapability(input, prepaid))).code).toBe('read_handler_unavailable');
    }
    expect((yield* Effect.flip(readCollectionCapability(options, context(location, false)))).code).toBe(
      'read_handler_unavailable',
    );
  }).pipe(withStandInDatabaseClock),
);
it.effect('tracks merchant variants as a set in the method terms', () =>
  Effect.gen(function* terms() {
    const save = (next: MethodConfiguration) =>
      configureDelivery({ methods: [location], providers: [] }, local, {
        configuration: { ...next, revision: 2 },
        expectedRevision: 1,
        legalEntityId: 'seller',
      });
    expect((yield* save({ ...location, merchantVariants: ['CASH', 'CARD'] })).changes).toEqual([]);
    const changed = yield* save({ ...location, merchantVariants: ['CARD'] });
    expect(changed.changes).toEqual(['CONDITIONS']);
    expect(changed.state.methods[0]?.method.revision).toBe('2');
    for (const merchantVariants of [['CARD', 'CARD'], ['APP']]) {
      expect(Schema.is(MethodConfigurationSchema)({ ...location, merchantVariants })).toBe(false);
    }
    expect((yield* Effect.flip(save({ ...location, method: { ...location.method, prepaymentOnly: true } }))).code).toBe(
      'delivery_configuration_invalid',
    );
  }),
);

it.effect('denies proven prepaid-only carrier collection without accepting a local capability reference', () =>
  Effect.gen(function* carrierRead() {
    const selection = { ...cod, sourceSystem: 'PPL' };
    const { locationRef: _, ...method } = location.method;
    const external = { ...method, kind: selection.kind, prepaymentOnly: true, providerRef: 'PPL', sourceRef: 'PPL' };
    const { merchantVariants, ...settings } = location;
    const configuration = { ...settings, method: external };
    const invalid = yield* Effect.flip(
      configureDelivery({ methods: [], providers: [] }, cod, {
        configuration: { ...configuration, merchantVariants: merchantVariants ?? [] },
        expectedRevision: 0,
        legalEntityId: 'seller',
      }),
    );
    expect(invalid.code).toBe('delivery_configuration_invalid');
    const route = {
      accountRef: 'account',
      channel: 'B2C',
      country: 'CZ',
      credentialRef: 'private',
      enabled: true,
      environment: 'TEST',
      family: 'COLLECTION',
      kind: 'PICKUP',
      legalEntityId: 'seller',
      marketId: 'market',
      methodRef: 'method',
      path: 'SYMMY',
      revision: '1',
      routeRef: 'route',
      serviceRef: 'service',
      sourceRef: 'PPL',
      storefrontId: 'store',
      symmyAvailable: true,
      tenantId: 't',
      validUntil: current.validUntil,
    } as const;
    const carrierContext = {
      ...context(configuration),
      services: {
        current: () => Effect.succeed({ methods: [configuration], providers: [{ revision: 1, route }] }),
        sources: {
          ...simulatedOwners(),
          collection: () => Effect.succeed({ chargeRef: 'charge', proof: { ...live(proof), selection }, selection }),
        },
      },
    };
    const request = { ...base, variant: selection.variant };
    const answer = yield* readCollectionCapability(request, carrierContext);
    expect(Predicate.isTagged(answer.result, 'NOT_SUPPORTED')).toBe(true);
    expect(answer.result).toMatchObject({ deliveryOfferRef: 'offer', reason: 'OFFER_NOT_COD_CAPABLE' });
    expect(
      (yield* Effect.flip(readCollectionCapability({ ...request, pickupCapabilityRef: 'card-ref' }, carrierContext)))
        .code,
    ).toBe('read_handler_unavailable');
  }).pipe(withStandInDatabaseClock),
);
