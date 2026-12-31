import { CartCurrentReadSchema } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartCurrentRead } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CheckoutChoicesSchema, CheckoutPayloadSchema } from '@app/commerce-cart-contracts/domain/checkout';
import type { CheckoutChoices } from '@app/commerce-cart-contracts/domain/checkout';
import { TaxableSupplyUnitIdSchema } from '@app/tax-contracts/domain/tax-kernel/taxable-supply-unit';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { collectCheckoutEvidence } from '../../src/services/checkout-choice-verification.ts';
import { verifyCheckoutChoices } from '../../src/services/checkout-choices.ts';
import {
  CheckoutChoiceEvidenceSchema,
  CheckoutChoiceOwners,
  checkoutChoiceOwnersFromEvidence,
  checkoutChoicesDigest,
} from '../../src/services/checkout-choices-owners.ts';
import type { CheckoutChoiceEvidence, CheckoutDeliveryOffer } from '../../src/services/checkout-choices-owners.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const cartId = '40000000-0000-4000-8000-000000000001';
const termId = '50000000-0000-4000-8000-000000000001';
const scope = { legalEntityId, tenantId };

type OpenCart = Extract<CartCurrentRead, { state: 'OPEN_CART' }>;
const openCart = (displayMode: 'GROSS' | 'NET' | 'NO_TAX_ADDED' = 'GROSS'): OpenCart => {
  const cart = Schema.decodeUnknownSync(CartCurrentReadSchema)({
    amounts: { currencyCode: 'CZK', displayMode, lines: [], termsRef: 'terms-1', total: '1210' },
    cartRef: { moduleId: 'commerce.cart', resourceId: cartId, resourceType: 'commerce.cart.cart', tenantId },
    choices: {
      paymentTerm: {
        moduleId: 'payment.term-catalog',
        resourceId: termId,
        resourceType: 'payment.term-catalog.payment-term',
        tenantId,
      },
    },
    occurrences: [],
    readiness: { blockers: [], revision: 3, state: 'READY' },
    revision: 3,
    state: 'OPEN_CART',
  });
  if (cart.state !== 'OPEN_CART') {
    throw new Error('fixture');
  }
  return cart;
};

const payload = Schema.decodeUnknownSync(CheckoutPayloadSchema)({
  cartId,
  contextRef: 'ccc:purchase:aaaaaaaaaaaaaaaaaaaaaaaa',
  intent: { kind: 'READ' },
  presentedRevision: 3,
  scope: {
    channelId: 'B2C',
    holder: { continuity: { guestEvidenceRef: 'evidence-1', guestSessionRef: 'session-1' }, kind: 'GUEST' },
    marketId: '60000000-0000-4000-8000-000000000001',
    sellingLegalEntityId: legalEntityId,
    storefrontId: '70000000-0000-4000-8000-000000000001',
    tenantId,
  },
});

/** A fixture override; `null` leaves the key out. */
type Loose<T> = { readonly [K in keyof T]?: T[K] | null };

/** An optional key a fixture leaves out is absent, not present with no value. */
const present = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null));

const address = { addressLine1: 'Main 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000', recipientName: 'Ada' };
const choicesOf = (overrides: Loose<typeof CheckoutChoicesSchema.Encoded> = {}): CheckoutChoices =>
  Schema.decodeUnknownSync(CheckoutChoicesSchema)(
    present({
      contact: { email: 'ada@example.cz', name: 'Ada' },
      deliveryOfferId: 'offer-home',
      destination: address,
      invoice: address,
      paymentMethodId: 'card',
      ...overrides,
    }),
  );

const offer = (overrides: Partial<CheckoutDeliveryOffer> = {}): CheckoutDeliveryOffer => ({
  amountBasis: 'GROSS',
  amountMinor: 9900,
  currencyCode: 'CZK',
  displayBasis: 'GROSS',
  displayMinor: 9900,
  label: 'Home delivery',
  language: 'cs',
  offerRef: 'offer-home',
  offerRevision: 'r1',
  requiresPhone: false,
  validUntil: 4_000_000_000_000,
  ...overrides,
});

const evidenceFor = (choices: CheckoutChoices, overrides: Loose<CheckoutChoiceEvidence> = {}): CheckoutChoiceEvidence =>
  Schema.decodeUnknownSync(CheckoutChoiceEvidenceSchema)(
    present({
      binding: { cartId, choicesDigest: checkoutChoicesDigest(choices), revision: 3 },
      delivery: { _tag: 'OFFERS', complete: true, offers: [offer()] },
      invoice: { _tag: 'RESOLVED', evidenceRef: 'invoice-evidence-1' },
      payment: {
        _tag: 'ANSWERED',
        methods: [
          { id: 'card', label: 'Card', outcome: 'AVAILABLE' },
          { id: 'cod', label: 'Cash on delivery', outcome: 'NOT_APPLICABLE' },
        ],
      },
      purchaseTax: {
        chargeRef: 'charge-1',
        checkoutNetTax: [{ exactAmount: '210.00', taxableSupplyUnitId: TaxableSupplyUnitIdSchema.make('unit-0') }],
        currencyCode: 'CZK',
        displayMode: 'GROSS',
        evidenceRef: 'tax-1',
        purchaseTaxTotal: '227.18',
        shippingTax: '17.18',
      },
      selection: { _tag: 'VERIFIED', chargeRef: 'charge-1', offer: offer() },
      ...overrides,
    }),
  );

const run = (choices: CheckoutChoices, evidence?: CheckoutChoiceEvidence, cart: OpenCart = openCart()) =>
  verifyCheckoutChoices({ cart, choices, compositionRevision: 'composition-1', evidence, payload, scope });

describe('verifyCheckoutChoices', () => {
  it.effect('fails closed when no owner answer is installed: nothing offered, nothing priced', () =>
    Effect.gen(function* failsClosed() {
      const result = yield* run(choicesOf());
      expect(result.deliveryOffers).toEqual([]);
      expect(result.paymentMethods).toEqual([]);
      expect(result.shipping).toBeUndefined();
      expect(result.problems).toEqual([
        { field: 'invoice', reason: 'UNAVAILABLE' },
        { field: 'destination', reason: 'UNAVAILABLE' },
        { field: 'delivery', reason: 'UNAVAILABLE' },
        { field: 'payment', reason: 'UNAVAILABLE' },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('accepts verified owner answers and takes the shipping price in the goods mode', () =>
    Effect.gen(function* acceptsVerified() {
      const choices = choicesOf();
      const result = yield* run(choices, evidenceFor(choices));
      expect(result.problems).toEqual([]);
      expect(result.deliveryOffers).toEqual([
        { amount: '99.00', currencyCode: 'CZK', id: 'offer-home', label: 'Home delivery' },
      ]);
      expect(result.paymentMethods).toEqual([{ id: 'card', label: 'Card' }]);
      expect(result.shipping).toEqual({
        amount: '99.00',
        amountBasis: 'GROSS',
        checkoutNetTax: [{ exactAmount: '210.00', taxableSupplyUnitId: TaxableSupplyUnitIdSchema.make('unit-0') }],
        currencyCode: 'CZK',
        displayMode: 'GROSS',
        purchaseTaxTotal: '227.18',
        shippingTax: '17.18',
        sourceAmount: '99.00',
      });
      expect(result.evidence).toContain('delivery-offer:offer-home@r1');
      expect(result.evidence.join('|')).not.toContain('Main 1');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('carries the NET source amount separately from the GROSS price shown to the customer', () =>
    Effect.gen(function* netCharge() {
      const choices = choicesOf();
      const net = offer({ amountBasis: 'NET', amountMinor: 10_000, displayMinor: 12_100 });
      const result = yield* run(
        choices,
        evidenceFor(choices, {
          delivery: { _tag: 'OFFERS', complete: true, offers: [net] },
          purchaseTax: {
            chargeRef: 'charge-1',
            currencyCode: 'CZK',
            displayMode: 'GROSS',
            evidenceRef: 'tax-1',
            purchaseTaxTotal: '231.00',
            shippingTax: '21.00',
          },
          selection: { _tag: 'VERIFIED', chargeRef: 'charge-1', offer: net },
        }),
      );
      expect(result.problems).toEqual([]);
      expect(result.deliveryOffers).toEqual([
        { amount: '121.00', currencyCode: 'CZK', id: 'offer-home', label: 'Home delivery' },
      ]);
      expect(result.shipping).toEqual({
        amount: '121.00',
        amountBasis: 'NET',
        currencyCode: 'CZK',
        displayMode: 'GROSS',
        purchaseTaxTotal: '231.00',
        shippingTax: '21.00',
        sourceAmount: '100.00',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('treats evidence of other choices as no answer at all', () =>
    Effect.gen(function* otherChoices() {
      const result = yield* run(choicesOf({ destination: { ...address, city: 'Brno' } }), evidenceFor(choicesOf()));
      expect(result.problems).toContainEqual({ field: 'delivery', reason: 'UNAVAILABLE' });
      expect(result.shipping).toBeUndefined();
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('a contact change does not invalidate owner answers, a missing e-mail is required', () =>
    Effect.gen(function* contactChange() {
      const choices = choicesOf({ contact: null });
      const result = yield* run(choices, evidenceFor(choicesOf()));
      expect(result.problems).toEqual([{ field: 'contact', reason: 'REQUIRED' }]);
      const invalid = yield* run(choicesOf({ contact: { email: 'not-an-email', name: 'Ada' } }), evidenceFor(choices));
      expect(invalid.problems).toEqual([{ field: 'contact', reason: 'INVALID' }]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('requires a phone only when the verified chosen service needs it', () =>
    Effect.gen(function* phoneRequirement() {
      const choices = choicesOf();
      const needsPhone = evidenceFor(choices, {
        selection: { _tag: 'VERIFIED', chargeRef: 'charge-1', offer: offer({ requiresPhone: true }) },
      });
      const missing = yield* run(choices, needsPhone);
      expect(missing.problems).toEqual([{ field: 'contact', reason: 'REQUIRED' }]);
      const given = yield* run(
        choicesOf({ contact: { email: 'ada@example.cz', name: 'Ada', phone: '+420 777 123 456' } }),
        needsPhone,
      );
      expect(given.problems).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps an unknown or changed offer as chosen and reports it at the delivery field', () =>
    Effect.gen(function* unknownOffer() {
      const unknown = choicesOf({ deliveryOfferId: 'offer-elsewhere' });
      const result = yield* run(unknown, evidenceFor(unknown));
      expect(result.problems).toEqual([{ field: 'delivery', reason: 'INVALID' }]);
      expect(result.shipping).toBeUndefined();
      const choices = choicesOf();
      const changed = yield* run(choices, evidenceFor(choices, { selection: { _tag: 'RECONFIRM' } }));
      expect(changed.problems).toEqual([{ field: 'delivery', reason: 'CHANGED' }]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('never converts a Delivery price of another mode than the goods', () =>
    Effect.gen(function* modeMismatch() {
      const choices = choicesOf();
      const result = yield* run(choices, evidenceFor(choices), openCart('NET'));
      expect(result.shipping).toBeUndefined();
      expect(result.evidence).toContain('delivery-basis:MISMATCH');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('needs no destination nor offer when Delivery proved none is required', () =>
    Effect.gen(function* noDelivery() {
      const choices = choicesOf({ deliveryOfferId: null, destination: null });
      const result = yield* run(
        choices,
        evidenceFor(choices, {
          delivery: { _tag: 'DELIVERY_NOT_REQUIRED', evidenceRef: 'no-delivery-1', validUntil: 4_000_000_000_000 },
          selection: null,
        }),
      );
      expect(result.problems).toEqual([]);
      expect(result.shipping).toEqual({
        amount: '0',
        amountBasis: 'NET',
        currencyCode: 'CZK',
        displayMode: 'GROSS',
        sourceAmount: '0',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses another Payment Term than the one the Cart holds and an inapplicable method', () =>
    Effect.gen(function* termAndMethod() {
      const choices = choicesOf({ paymentMethodId: 'cod', paymentTermId: 'another-term' });
      const result = yield* run(choices, evidenceFor(choices));
      expect(result.problems).toEqual([{ field: 'payment', reason: 'INVALID' }]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects a call about another Cart revision', () =>
    Effect.gen(function* otherRevision() {
      const cart = { ...openCart(), revision: 4 };
      const failure = yield* verifyCheckoutChoices({
        cart,
        choices: choicesOf(),
        compositionRevision: 'composition-1',
        payload,
        scope,
      }).pipe(Effect.flip);
      expect(failure.code).toBe('cart_input_invalid');
    }),
  );
});

it.effect('checks stated or saved choices only after the owner has established preparation rights', () =>
  Effect.gen(function* checkChoices() {
    const choices = choicesOf();
    const evidence = evidenceFor(choices);
    const input = {
      base: { cartRef: openCart().cartRef, kind: 'OPEN_CART', revision: 3 },
      change: { kind: 'READ' },
      checkoutChoices: 'SAVED',
      contextRef: payload.contextRef,
      operation: 'READ',
      ownerEvidence: {},
      scope: payload.scope,
    } as const;
    expect(yield* collectCheckoutEvidence(input, 'READ', choices)).toBeUndefined();
    const recheck = collectCheckoutEvidence(input, 'SUBMIT', choices).pipe(
      Effect.provideService(CheckoutChoiceOwners, checkoutChoiceOwnersFromEvidence(evidence)),
    );
    expect(yield* recheck).toEqual(evidence);
    const replacement = choicesOf({ destination: { ...address, city: 'Brno' } });
    const result = yield* collectCheckoutEvidence({ ...input, checkoutChoices: replacement }, 'PREPARE', choices).pipe(
      Effect.provideService(CheckoutChoiceOwners, checkoutChoiceOwnersFromEvidence(evidence)),
    );
    expect(result).toMatchObject({ invoice: { _tag: 'UNAVAILABLE' } });
    expect(result?.selection).toBeUndefined();
  }),
);

it.effect('rejects ambiguous prices, divergent selection amounts and incomplete destinations', () =>
  Effect.gen(function* conflictingDelivery() {
    const choices = choicesOf();
    const changed = offer({ displayMinor: 9901 });
    const ambiguous = yield* run(
      choices,
      evidenceFor(choices, { delivery: { _tag: 'OFFERS', complete: true, offers: [offer(), changed] } }),
    );
    expect(ambiguous.deliveryOffers).toEqual([]);
    expect(ambiguous.shipping).toBeUndefined();
    for (const selected of [changed, offer({ amountMinor: 9901 }), offer({ amountBasis: 'NET' })]) {
      const divergent = yield* run(
        choices,
        evidenceFor(choices, { selection: { _tag: 'VERIFIED', chargeRef: 'charge-1', offer: selected } }),
      );
      expect(divergent.problems).toContainEqual({ field: 'delivery', reason: 'CHANGED' });
      expect(divergent.shipping).toBeUndefined();
    }
    const incomplete = choicesOf({ destination: null });
    const missing = yield* run(incomplete, evidenceFor(incomplete));
    expect(missing.problems).toContainEqual({ field: 'destination', reason: 'REQUIRED' });
    expect(missing.shipping).toBeUndefined();
  }).pipe(withStandInDatabaseClock),
);

it.effect('does not present a GROSS payable without TAX proof of the selected charge, even for zero shipping', () =>
  Effect.gen(function* exactTax() {
    const choices = choicesOf();
    const free = offer({ amountMinor: 0, displayMinor: 0 });
    const result = yield* run(
      choices,
      evidenceFor(choices, {
        delivery: { _tag: 'OFFERS', complete: true, offers: [free] },
        purchaseTax: {
          chargeRef: 'foreign',
          checkoutNetTax: [{ exactAmount: '210.00', taxableSupplyUnitId: TaxableSupplyUnitIdSchema.make('unit-0') }],
          currencyCode: 'CZK',
          displayMode: 'GROSS',
          evidenceRef: 'other-charge-tax',
          purchaseTaxTotal: '210.00',
          shippingTax: '0.00',
        },
        selection: { _tag: 'VERIFIED', chargeRef: 'free', offer: free },
      }),
    );
    expect(result.problems).toEqual([{ field: 'terms', reason: 'UNAVAILABLE' }]);
    expect(result.shipping).toBeUndefined();
  }).pipe(withStandInDatabaseClock),
);
