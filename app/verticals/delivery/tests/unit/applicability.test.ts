import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { DestinationSchema, MethodSchema, PurchaseSchema } from '../../shared/domain/applicability.ts';
import { evaluateApplicability, evaluateMethods, validatePurchase } from '../../src/domain/applicability.ts';

const proof = { revision: 'r', sourceRef: 'owner', validUntil: 100 };
const current = { ...proof, state: 'CURRENT' as const };
const binding = { cartRef: 'cart', cartRevision: '1', contextRef: 'context', purchaseRef: 'purchase' };
const scope = {
  channel: 'B2C',
  legalEntityId: 'seller',
  marketId: 'market',
  storefrontId: 'store',
  tenantId: 'tenant',
};
const half = { unit: 'm', value: '0.5' };
const line = {
  availability: half,
  catalog: { ...proof, reason: 'step', selectionRef: 'cut' },
  catalogSelectionIdentity: 'custom',
  occurrenceRef: 'one',
  package: { contentRevision: '1', optionRef: 'roll' },
  pricing: half,
  requested: { unit: 'm', value: '0.45' },
  resulting: half,
  selectionRef: 'cut',
  setCompositionRevision: '2',
  variantRef: 'fabric',
  weight: { ...current, amount: { unit: 'kg', value: '5' }, meaning: 'TRANSPORT', perUnit: 'm', selectionRef: 'cut' },
};
const purchase = Schema.decodeUnknownSync(PurchaseSchema)({
  ...current,
  ...scope,
  ...binding,
  actor: { continuityVerified: true, guestContextRef: 'session', guestId: 'guest', kind: 'GUEST' },
  cartRevisionId: '00000000-0000-4000-8000-000000000004',
  contextRevision: '1',
  occurrences: [line, { ...line, occurrenceRef: 'two' }],
  preparation: 'VERIFIED',
  priceMode: { ...current, ...binding, mode: 'GROSS' },
});
const method = Schema.decodeUnknownSync(MethodSchema)({
  ...current,
  countries: ['CZ'],
  enabled: true,
  excludedSelections: [],
  excludedVariants: [],
  geography: {
    ...current,
    authority: 'CARRIER',
    carrierProvidesRules: true,
    requirement: 'COUNTRY',
    serviceRef: 'service',
  },
  kind: 'HOME',
  methodRef: 'home',
  prepaymentOnly: false,
  quantityLimits: [],
  scopes: [scope],
  serviceRef: 'service',
});
const destination = Schema.decodeUnknownSync(DestinationSchema)({
  ...current,
  country: 'CZ',
  destinationRef: 'address',
  kind: 'HOME',
});
const input = { destination, method, now: 10, purchase };
const evaluate = (changes: Partial<typeof input>) => evaluateApplicability({ ...input, ...changes }).status;
describe('delivery applicability', () => {
  it('retains independent half metre occurrences and uses the resulting amount exactly once', () => {
    expect(evaluateApplicability({ ...input, method: { ...method, transportWeightUnit: 'kg' } }).weight).toEqual({
      unit: 'kg',
      value: '5',
    });
    expect(evaluate({ method: { ...method, quantityLimits: [{ maximum: half, variantRef: 'fabric' }] } })).toBe(
      'RESTRICTED',
    );
    const [first] = purchase.occurrences;
    expect(validatePurchase({ ...purchase, occurrences: [first, first] }, 10)).toBe('CONFLICT');
    expect(validatePurchase({ ...purchase, occurrences: [{ ...first, pricing: first.requested }] }, 10)).toBe(
      'CONFLICT',
    );
  });
  it('requires verified guest continuity or a principal and subject, and current price evidence', () => {
    expect(Schema.is(PurchaseSchema)({ ...purchase, actor: { ...purchase.actor, continuityVerified: false } })).toBe(
      false,
    );
    expect(Schema.is(PurchaseSchema)({ ...purchase, preparation: 'UNVERIFIED_PREPARATION' })).toBe(false);
    expect(
      validatePurchase({ ...purchase, actor: { kind: 'PRINCIPAL', principalId: 'buyer', subjectId: 'company' } }, 10),
    ).toBeUndefined();
    expect(validatePurchase({ ...purchase, priceMode: { ...purchase.priceMode, cartRevision: '2' } }, 10)).toBe(
      'STALE',
    );
    expect(
      validatePurchase({ ...purchase, finalCandidate: { ...binding, candidateRef: 'final', cartRef: 'other' } }, 10),
    ).toBe('STALE');
  });
  it('requires whole shipment evidence even with fixed pricing', () => {
    const dimensions = { height: '1', length: '2', unit: 'cm', width: '3' };
    const limited = { ...method, maxPackedDimensions: dimensions };
    expect(evaluate({ method: limited })).toBe('MISSING_INPUT');
    const shipment = { ...binding, ...current, dimensions, meaning: 'PACKED_SHIPMENT' as const };
    expect(evaluate({ method: limited, purchase: { ...purchase, shipment } })).toBe('ELIGIBLE');
    expect(
      evaluate({
        method: limited,
        purchase: { ...purchase, shipment: { ...shipment, dimensions: { ...dimensions, width: '3.01' } } },
      }),
    ).toBe('RESTRICTED');
  });
  it('hides other scopes and preserves independent outcomes during outages', () => {
    expect(evaluate({ purchase: { ...purchase, channel: 'B2B' } })).toBe('HIDDEN');
    expect(evaluate({ method: { ...method, enabled: false } })).toBe('HIDDEN');
    const unavailable = { ...method, methodRef: 'other', state: 'UNAVAILABLE' as const };
    const result = evaluateMethods([input, { ...input, method: unavailable }], 'CURRENT');
    expect(result.complete).toBe(false);
    expect(result.outcomes.map((o) => o.status)).toEqual(['ELIGIBLE', 'UNAVAILABLE']);
    expect(evaluateMethods([], 'CURRENT').complete).toBe(true);
    expect(evaluateMethods([], 'UNAVAILABLE').complete).toBe(false);
  });
  it('separates missing, excluded and unavailable geography', () => {
    const postal = {
      ...method,
      geography: { ...method.geography, postalCodes: ['11000'], requirement: 'POSTAL' as const },
    };
    expect(evaluate({ method: postal })).toBe('MISSING_INPUT');
    expect(evaluate({ destination: { ...destination, postalCode: '12000' }, method: postal })).toBe('RESTRICTED');
    expect(evaluate({ method: { ...method, geography: { ...method.geography, state: 'UNAVAILABLE' } } })).toBe(
      'UNAVAILABLE',
    );
    expect(evaluate({ destination: { ...destination, state: 'INVALID' } })).toBe('RESTRICTED');
  });
  it('checks qualified points, prepayment and merchant identity', () => {
    const pickup = {
      ...input,
      destination: {
        ...destination,
        kind: 'PICKUP' as const,
        point: { compatible: true, locationRef: 'locker', providerRef: 'provider', serviceRef: 'service' },
      },
      method: { ...method, kind: 'PICKUP' as const, prepaymentOnly: true, providerRef: 'provider' },
    };
    expect(evaluateApplicability({ ...pickup, payment: 'COD' }).status).toBe('RESTRICTED');
    expect(evaluateApplicability({ ...pickup, payment: 'PREPAID' }).status).toBe('ELIGIBLE');
    expect(
      evaluate({
        destination: { ...destination, kind: 'MERCHANT' },
        method: { ...method, kind: 'MERCHANT', locationRef: 'elsewhere' },
      }),
    ).toBe('RESTRICTED');
  });
  it('rejects mixed purchases and duplicate methods', () => {
    const changed = {
      ...input,
      method: { ...method, methodRef: 'second' },
      purchase: { ...purchase, cartRevision: 'changed' },
    };
    expect(evaluateMethods([input, changed], 'CURRENT').complete).toBe(false);
    expect(evaluateMethods([input, input], 'CURRENT').complete).toBe(false);
  });
  it('uses only current transport evidence for the selected quantity unit', () => {
    const weighted = { ...method, transportWeightUnit: 'kg' };
    const check = (changes: Partial<typeof line.weight>) =>
      evaluate({
        method: weighted,
        purchase: Schema.decodeUnknownSync(PurchaseSchema)({
          ...purchase,
          occurrences: [{ ...line, weight: { ...line.weight, ...changes } }],
        }),
      });
    expect(check({ meaning: 'NET' })).toBe('UNVERIFIABLE');
    expect(check({ perUnit: 'cm' })).toBe('UNVERIFIABLE');
    expect(check({ validUntil: 10 })).toBe('STALE');
    expect(check({ selectionRef: 'different' })).toBe('STALE');
  });
  it('requires owner evidence for normalization and conversions', () => {
    const [first] = purchase.occurrences;
    expect(
      validatePurchase({ ...purchase, occurrences: [{ ...first, catalog: { ...proof, selectionRef: 'cut' } }] }, 10),
    ).toBe('UNVERIFIABLE');
    expect(
      validatePurchase({ ...purchase, occurrences: [{ ...first, requested: { unit: 'cm', value: '50' } }] }, 10),
    ).toBe('UNVERIFIABLE');
  });
});

it('hides expired methods outside the purchase scope or disabled by the merchant', () => {
  const expired = { ...method, validUntil: input.now };
  expect(evaluate({ method: expired })).toBe('STALE');
  expect(evaluate({ method: { ...expired, enabled: false } })).toBe('HIDDEN');
  expect(evaluate({ method: { ...expired, scopes: [{ ...scope, channel: 'B2B' }] } })).toBe('HIDDEN');
});
it('accepts the verified FINAL price mode for a nonpayer', () => {
  expect(evaluate({ purchase: { ...purchase, priceMode: { ...purchase.priceMode, mode: 'FINAL' } } })).toBe('ELIGIBLE');
});
