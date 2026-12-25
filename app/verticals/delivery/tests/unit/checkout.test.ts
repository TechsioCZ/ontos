import { Effect, Predicate } from 'effect';
import { it, expect } from 'effect-rstest';
import type { CheckoutRequest, CheckoutResponse, DeliveryTerms } from '../../shared/domain/checkout.ts';
import { checkoutDelivery } from '../../src/domain/checkout.ts';
import type { DeliverySources } from '../../src/domain/delivery-evidence.ts';
import { binding, guest, home, scope, simulatedOwners } from '../support/checkout.ts';

const checkResponse = (response: CheckoutResponse, tag: CheckoutResponse['_tag']) => {
  expect(Predicate.isTagged(response, tag)).toBe(true);
  const { _tag, ...payload } = response;
  return expect(payload);
};
const discover = { ...binding, _tag: 'DISCOVER' } as const;
const candidate = { ...binding, candidateRef: 'final' };
const closed = { ...guest, finalCandidate: candidate };
const run = (request: CheckoutRequest, owners = simulatedOwners(), configuration = home()) =>
  checkoutDelivery(scope, request, configuration, owners, 10);
const select = Effect.fn('select')(function* select(owners = simulatedOwners(), configuration = home()) {
  const discovery = yield* run(discover, owners, configuration);
  checkResponse(discovery, 'DISCOVERY').toMatchObject({
    complete: true,
    issues: [],
    offers: [
      {
        amountMinor: 9900,
        currency: 'CZK',
        displayBasis: 'GROSS',
        displayMinor: 9900,
        kind: 'HOME',
        prepaymentOnly: true,
      },
    ],
  });
  if (!Predicate.isTagged(discovery, 'DISCOVERY')) {
    return yield* Effect.die(discovery);
  }
  const [offer] = discovery.offers;
  if (offer === undefined) {
    return yield* Effect.die(discovery);
  }
  const { methodRef, offerRef, offerRevision, validUntil } = offer;
  const selection = { methodRef, offerRef, offerRevision, validUntil };
  const selected = yield* run({ ...binding, _tag: 'SELECT', selection }, owners, configuration);
  if (!Predicate.isTagged(selected, 'SELECTED')) {
    return yield* Effect.die(selected);
  }
  expect(selected.terms.offer).toEqual(offer);
  return {
    terms: selected.terms,
    verify: { ...candidate, _tag: 'VERIFY', chargeRef: selected.terms.chargeRef, selection } as const,
  };
});
const shipping = (terms: DeliveryTerms, numerator: string) => {
  const shippingSourceRef = { revision: 1, shippingAmountId: terms.chargeRef };
  expect(terms.purchase).toEqual({ shippingSourceRef });
  expect(terms.shipping).toEqual({
    affectedOccurrenceIds: ['line'],
    source: {
      _tag: 'CURRENT',
      amount: { amount: { denominator: '1', numerator }, amountBasis: 'GROSS', currency: 'CZK' },
      shippingSourceRef,
    },
  });
};
it.effect('binds the guest prepaid HOME choice to the final candidate with one exact paid TAX source', () =>
  Effect.gen(function* paid() {
    const { terms, verify } = yield* select();
    expect(terms).toMatchObject({
      amountMinor: 9900,
      cartRef: 'cart',
      cartRevision: '1',
      collectionTermsRef: 'prepaid',
      purchaseRef: 'purchase',
      tariffRef: 'fixed',
    });
    expect(terms.candidateRef).toBeUndefined();
    shipping(terms, '99');
    checkResponse(yield* run(verify, simulatedOwners(closed)), 'VERIFIED').toEqual({
      terms: { ...terms, candidateRef: 'final' },
    });
  }),
);
for (const channel of ['B2C', 'B2B'] as const) {
  it.effect(`rechecks the signed-in ${channel} selection against the final candidate and principal`, () =>
    Effect.gen(function* signedIn() {
      const purchase = {
        ...guest,
        actor: {
          kind: 'PRINCIPAL',
          principalId: scope.principalId,
          subjectId: channel === 'B2B' ? 'company' : 'retail-profile',
        },
        channel,
      } as const;
      const configuration = home(9900, 'home', channel);
      const { terms, verify } = yield* select(simulatedOwners(purchase), configuration);
      const owners = simulatedOwners({ ...purchase, finalCandidate: candidate });
      checkResponse(yield* run(verify, owners, configuration), 'VERIFIED').toEqual({
        terms: { ...terms, candidateRef: 'final' },
      });
      shipping(terms, '99');
      const foreign = yield* checkoutDelivery({ ...scope, principalId: 'another' }, verify, configuration, owners, 10);
      checkResponse(foreign, 'BLOCKED').toMatchObject({ reason: 'MISMATCH' });
    }),
  );
}
const promoted = (purchase = guest, merchandiseProofId = 'goods'): DeliverySources => ({
  ...simulatedOwners(purchase, { merchandiseProofId: 'goods', promotionRequired: true }),
  promotion: (_, priced) =>
    Effect.succeed({
      application: { applicationId: 'grant', benefit: 'FREE_SHIPPING', promotionRef: 'promo' },
      delivery: priced.selectedOffer,
      merchandiseProofId,
      outcome: 'APPLIED',
      proofId: 'proof',
      stage: 'SHIPPING',
      validUntil: 50,
    }),
});
it.effect('rechecks free shipping against current merchandise and keeps the original paid offer', () =>
  Effect.gen(function* free() {
    const { terms, verify } = yield* select(promoted());
    expect(terms).toMatchObject({
      amountMinor: 0,
      displayMinor: 0,
      entitlementRef: 'grant',
      offer: { amountMinor: 9900 },
      promotionProofRef: 'proof',
      validUntil: 50,
    });
    shipping(terms, '0');
    checkResponse(yield* run(verify, promoted(closed)), 'VERIFIED').toEqual({
      terms: { ...terms, candidateRef: 'final' },
    });
    checkResponse(yield* run(verify, promoted(closed, 'old')), 'BLOCKED').toEqual({ reason: 'PROMOTION_UNVERIFIED' });
    checkResponse(yield* run(verify, simulatedOwners(closed)), 'RECONFIRM').toMatchObject({
      terms: { amountMinor: 9900 },
    });
  }),
);
it.effect('requires confirmation of both cheaper and dearer fixed tariffs', () =>
  Effect.gen(function* changed() {
    const { verify } = yield* select();
    for (const amountMinor of [8900, 10_900]) {
      const result = yield* run(verify, simulatedOwners(closed), home(amountMinor));
      checkResponse(result, 'RECONFIRM').toMatchObject({ offer: { amountMinor, offerRef: verify.selection.offerRef } });
    }
  }),
);
it.effect('keeps a working service selectable during a partial outage', () =>
  Effect.gen(function* partial() {
    const { verify } = yield* select();
    const extra = home(9900, 'outage');
    const config = {
      methods: [...home().methods, ...extra.methods],
      providers: [...home().providers, ...extra.providers],
    };
    checkResponse(yield* run(discover, simulatedOwners(), config), 'DISCOVERY').toMatchObject({
      complete: false,
      issues: [{ methodRef: 'outage', reason: 'SERVICE', status: 'UNAVAILABLE' }],
      offers: [verify.selection],
    });
    checkResponse(yield* run(verify, simulatedOwners(closed), config), 'VERIFIED').toMatchObject({
      terms: { candidateRef: 'final' },
    });
  }),
);
it.effect('rejects replay across purchases, candidates and trusted scopes', () =>
  Effect.gen(function* replay() {
    const { verify } = yield* select();
    const owners = simulatedOwners(closed);
    const mismatch = { reason: 'MISMATCH' };
    for (const change of [
      { candidateRef: 'another' },
      { cartRevision: '2' },
      { contextRef: 'foreign' },
      { purchaseRef: 'other' },
    ]) {
      checkResponse(yield* run({ ...verify, ...change }, owners), 'BLOCKED').toEqual(mismatch);
    }
    for (const change of [
      { tenantId: scope.legalEntityId },
      { legalEntityId: scope.tenantId },
      { trustedStorefrontId: 'another' },
    ]) {
      checkResponse(yield* checkoutDelivery({ ...scope, ...change }, verify, home(), owners, 10), 'BLOCKED').toEqual(
        mismatch,
      );
    }
    const other = { ...candidate, purchaseRef: 'other' };
    const purchase = {
      ...guest,
      finalCandidate: other,
      priceMode: { ...guest.priceMode, purchaseRef: 'other' },
      purchaseRef: 'other',
    };
    checkResponse(yield* run({ ...verify, ...other }, simulatedOwners(purchase)), 'BLOCKED').toEqual(mismatch);
  }),
);
it.effect('accepts a principal buying for a distinct retail or business subject and rejects subject substitution', () =>
  Effect.gen(function* subjects() {
    for (const channel of ['B2C', 'B2B'] as const) {
      const actor = {
        kind: 'PRINCIPAL',
        principalId: scope.principalId,
        subjectId: channel === 'B2B' ? 'company' : 'customer',
      } as const;
      const purchase = { ...guest, actor, channel };
      const config = home(9900, 'home', channel);
      const { verify } = yield* select(simulatedOwners(purchase), config);
      const final = { ...purchase, finalCandidate: candidate };
      checkResponse(yield* run(verify, simulatedOwners(final), config), 'VERIFIED').toMatchObject({
        terms: { candidateRef: 'final' },
      });
      checkResponse(
        yield* run(verify, simulatedOwners({ ...final, actor: { ...actor, subjectId: 'another' } }), config),
        'BLOCKED',
      ).toEqual({ reason: 'MISMATCH' });
      checkResponse(
        yield* checkoutDelivery({ ...scope, principalId: scope.tenantId }, verify, config, simulatedOwners(final), 10),
        'BLOCKED',
      ).toEqual({ reason: 'MISMATCH' });
    }
  }),
);
it.effect('requires current purchase-bound evidence to omit delivery and never verifies an old choice against it', () =>
  Effect.gen(function* exempt() {
    const destination = {
      evidenceRef: 'digital',
      kind: 'DELIVERY_NOT_REQUIRED',
      purchaseRef: 'purchase',
      validUntil: 60,
    } as const;
    const owners = simulatedOwners(closed, { destination });
    checkResponse(yield* run({ ...discover, ...candidate }, owners), 'DELIVERY_NOT_REQUIRED').toEqual({
      candidateRef: 'final',
      cartRef: 'cart',
      cartRevision: '1',
      evidenceRef: 'digital',
      purchaseRef: 'purchase',
      validUntil: 60,
    });
    const { verify } = yield* select();
    checkResponse(yield* run(verify, owners), 'BLOCKED').toEqual({ reason: 'MISMATCH' });
    checkResponse(
      yield* run(discover, simulatedOwners(guest, { destination: { ...destination, validUntil: 10 } })),
      'BLOCKED',
    ).toEqual({
      reason: 'EXPIRED',
    });
    checkResponse(
      yield* run(discover, simulatedOwners(guest, { destination: { ...destination, purchaseRef: 'other' } })),
      'BLOCKED',
    ).toEqual({ reason: 'MISMATCH' });
  }),
);
it.effect(
  'issues a pre-entitlement verification for Promotion and binds the displayed service to the accepted choice',
  () =>
    Effect.gen(function* paidSelection() {
      const { terms, verify } = yield* select();
      expect(terms.carrierRef).toBe('PPL');
      const before = yield* run(
        { ...binding, _tag: 'VERIFY_PRICE', selection: verify.selection },
        simulatedOwners(guest, { promotionRequired: true }),
      );
      checkResponse(before, 'PRICE_VERIFIED').toMatchObject({
        delivery: { offerRef: verify.selection.offerRef, ownerRevision: verify.selection.offerRevision },
        offer: { amountMinor: 9900 },
      });
      const config = home();
      const renamed = { ...config, methods: config.methods.map((item) => ({ ...item, shortName: 'Renamed' })) };
      checkResponse(yield* run(verify, simulatedOwners(closed), renamed), 'RECONFIRM').toMatchObject({
        offer: { shortName: 'Renamed' },
      });
      expect(terms.offer.shortName).toBe('Home');
    }),
);
