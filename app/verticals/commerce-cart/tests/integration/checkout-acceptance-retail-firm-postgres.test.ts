import { l1bTestLive } from '../support/cart-l1b-harness.ts';
import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  checkoutWorld,
  completeChoices,
  everyOwnerAnswers,
  grossPurchaseTax,
  guestPrice,
  reviewOf,
} from '../support/checkout-acceptance.ts';
import type { CheckoutWorld, ChoiceOwnersPlan, PricePlan } from '../support/checkout-acceptance.ts';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E33 #2174 (H2 Retail) and #2175 (H3 direct B2B), local owner acceptance against a real PostgreSQL.
 *
 * Verified scope: the shared example with only the buyer changed. The Cart answers each Checkout step from the
 * purchase-purpose context's proved Checkout authority (#2113/#2114) as sealed in the receipt, keeps one Cart per
 * holder and purchasing subject, and refuses another profile, company, buyer or a lost submit right without writing.
 * Substitutes (see `tests/support/checkout-acceptance.ts`): Customer Context's verification of the session, profile,
 * binding and grants is the sealed `checkoutAuthority`, not a live call; Core's amount-aware permission (#2050/#2068),
 * the saved-reply replay policy and re-authentication are not exercised here.
 */

const shopper = '20000000-0000-4000-8000-0000000000d1';
const otherShopper = '20000000-0000-4000-8000-0000000000d2';
const buyer = '20000000-0000-4000-8000-0000000000e1';
const secondBuyer = '20000000-0000-4000-8000-0000000000e2';

/** Review the complete choices and return the sendable review. */
const sendable = (
  w: CheckoutWorld,
  actor: string,
  scope: CartScope,
  cart: Effect.Success<ReturnType<CheckoutWorld['openCart']>>,
  owners: ChoiceOwnersPlan = everyOwnerAnswers(),
  price: PricePlan = guestPrice,
) =>
  w
    .checkout({ actor, cart, intent: { choices: completeChoices, kind: 'REVIEW' }, owners, price, scope })
    .pipe(Effect.flatMap(reviewOf));

const submit = (
  w: CheckoutWorld,
  actor: string,
  scope: CartScope,
  cart: Effect.Success<ReturnType<CheckoutWorld['openCart']>>,
  reviewId: string,
  options: {
    readonly authority?: 'PREPARE' | 'READ' | 'SUBMIT';
    readonly owners?: ChoiceOwnersPlan;
    readonly price?: PricePlan;
  } = {},
) =>
  w.checkout({
    actor,
    authority: { checkoutAuthority: options.authority ?? 'SUBMIT', checkoutSubmission: true },
    cart,
    intent: { kind: 'SUBMIT', reviewId },
    owners: options.owners ?? everyOwnerAnswers(),
    price: options.price ?? guestPrice,
    scope,
  });

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'a signed-in customer with two profiles submits once for the chosen profile; the other profile and another Principal reach nothing (#2174)',
    () =>
      Effect.gen(function* retailPurchase() {
        const w = yield* checkoutWorld();
        const profileA = w.retailScope(shopper, 'retail-profile-a');
        const profileB = w.retailScope(shopper, 'retail-profile-b');
        const cart = yield* w.openCart(shopper, profileA);
        const review = yield* sendable(w, shopper, profileA, cart);
        expect(review).toMatchObject({ canSubmit: true, terms: { payable: '1309.00' } });

        // The same Principal acting for the other profile: the Cart of profile A is not in that Cart Scope.
        for (const intent of [{ kind: 'READ' }, { kind: 'SUBMIT', reviewId: review.reviewId }] as const) {
          const refused = yield* w
            .checkout({
              actor: shopper,
              authority: { checkoutSubmission: true },
              cart,
              intent,
              owners: everyOwnerAnswers(),
              scope: profileB,
            })
            .pipe(Effect.flip);
          expect(refused).toMatchObject({ code: 'cart_not_found' });
        }
        // Another Principal stating profile A's scope is not its holder: refused before anything is read.
        const impostor = yield* submit(w, otherShopper, profileA, cart, review.reviewId).pipe(Effect.flip);
        expect(impostor).toMatchObject({ code: 'cart_authority_denied' });
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 1, status: 'OPEN' }],
          submissions: [],
        });

        expect(yield* submit(w, shopper, profileA, cart, review.reviewId)).toEqual({
          kind: 'SUBMITTED',
          reviewId: review.reviewId,
        });
        const stored = yield* w.stored(cart.cartId);
        expect(stored.cart).toEqual([{ revision: 2, status: 'CLOSED' }]);
        expect(stored.submissions).toMatchObject([
          { holder_guest_session_ref: null, holder_principal_id: shopper, payable: '1309.00', source_revision: 1 },
        ]);
        // Recovery belongs to the profile it was made for: profile B learns nothing of it.
        const recovery = yield* w
          .checkout({
            actor: shopper,
            cart,
            intent: { kind: 'RECOVER', reviewId: review.reviewId },
            proof: 'NO_OPEN_CART',
            scope: profileB,
          })
          .pipe(Effect.flip);
        expect(recovery).toMatchObject({ code: 'cart_not_found' });
      }),
  );

  suite.effect(
    'a submit right lost after the review stops the submission from an old tab, discloses no saved choices to a read right alone, and is not bypassed by recovery (#2174)',
    () =>
      Effect.gen(function* revokedAfterReview() {
        const w = yield* checkoutWorld();
        const scope = w.retailScope(shopper, 'retail-profile-a');
        const cart = yield* w.openCart(shopper, scope);
        const review = yield* sendable(w, shopper, scope, cart);

        const stale = yield* submit(w, shopper, scope, cart, review.reviewId, { authority: 'PREPARE' }).pipe(
          Effect.flip,
        );
        expect(stale).toMatchObject({ code: 'cart_authority_denied' });
        const recover = yield* w
          .checkout({
            actor: shopper,
            authority: { checkoutAuthority: 'PREPARE' },
            cart,
            intent: { kind: 'RECOVER', reviewId: review.reviewId },
            scope,
          })
          .pipe(Effect.flip);
        expect(recover).toMatchObject({ code: 'cart_authority_denied' });
        // A read right alone gets no saved contact, invoice or destination back: it is no Checkout authority.
        const readOnly = yield* w
          .checkout({
            actor: shopper,
            authority: { checkoutAuthority: 'READ' },
            cart,
            intent: { kind: 'READ' },
            owners: everyOwnerAnswers(),
            scope,
          })
          .pipe(Effect.flip);
        expect(readOnly).toMatchObject({ code: 'cart_authority_denied' });
        // No authority stated at all is no authority.
        const none = yield* w
          .checkout({
            actor: shopper,
            authority: { checkoutAuthority: 'NONE' },
            cart,
            intent: { kind: 'READ' },
            scope,
          })
          .pipe(Effect.flip);
        expect(none).toMatchObject({ code: 'cart_authority_denied' });
        // Nothing was written: the Cart is open and correctable, the review the customer saw is kept, nothing submitted.
        expect(yield* w.stored(cart.cartId)).toEqual({
          cart: [{ revision: 1, status: 'OPEN' }],
          reviews: [{ review_id: review.reviewId }],
          submissions: [],
        });

        // After a submission, a lost submit right still releases no result of it.
        yield* submit(w, shopper, scope, cart, review.reviewId);
        const afterSubmission = yield* w
          .checkout({
            actor: shopper,
            authority: { checkoutAuthority: 'PREPARE' },
            cart,
            intent: { kind: 'RECOVER', reviewId: review.reviewId },
            proof: 'NO_OPEN_CART',
            scope,
          })
          .pipe(Effect.flip);
        expect(afterSubmission).toMatchObject({ code: 'cart_authority_denied' });
      }),
  );

  suite.effect(
    'a buyer of a company that is no VAT payer, at a VAT-payer seller, submits 1 210 + 121 CZK GROSS = 1 331 CZK directly, with no limit, request or approval (#2175)',
    () =>
      Effect.gen(function* nonPayerFirm() {
        const w = yield* checkoutWorld();
        const firm = w.firmScope(buyer, 'counterparty-non-payer');
        const cart = yield* w.openCart(buyer, firm);
        // TAX's whole-purchase total: 210.00 inside the goods and 21.00 inside the delivery.
        const owners = everyOwnerAnswers({
          minor: 12_100,
          purchaseTax: grossPurchaseTax('tax:fixture:total', '210', '231.00', '21.00'),
        });
        const review = yield* sendable(w, buyer, firm, cart, owners);
        expect(review).toMatchObject({
          canSubmit: true,
          terms: { displayMode: 'GROSS', goods: '1210', payable: '1331.00', shipping: '121.00', tax: '231.00' },
        });
        expect(yield* submit(w, buyer, firm, cart, review.reviewId, { owners })).toEqual({
          kind: 'SUBMITTED',
          reviewId: review.reviewId,
        });
        expect((yield* w.stored(cart.cartId)).submissions).toMatchObject([
          { holder_principal_id: buyer, payable: '1331.00' },
        ]);
      }),
  );

  suite.effect(
    "without TAX's whole-purchase proof a VAT-payer company's 1 000 + 100 CZK NET cannot be composed: the terms are UNAVAILABLE and nothing is sent (#2175, #2132/#2284)",
    () =>
      Effect.gen(function* payerFirm() {
        const w = yield* checkoutWorld();
        const firm = w.firmScope(buyer, 'counterparty-payer');
        const net: PricePlan = { id: 'net-1000', lineNetMinor: 100_000, tax: { displayMode: 'NET', taxMinor: 21_000 } };
        const cart = yield* w.openCart(buyer, firm, net);
        const owners = everyOwnerAnswers({ basis: 'NET', minor: 10_000 });
        const review = yield* sendable(w, buyer, firm, cart, owners, net);
        // The expected 1 331 CZK (VAT 231) needs TAX's Purchase Tax Total including the delivery; none is sealed here.
        expect(review.canSubmit).toBe(false);
        expect(review.problems).toEqual([{ field: 'terms', reason: 'UNAVAILABLE' }]);
        expect(review).not.toHaveProperty('terms');
        const notSent = yield* submit(w, buyer, firm, cart, review.reviewId, { owners, price: net });
        expect(notSent).toMatchObject({ canSubmit: false, kind: 'REVIEW' });
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 1, status: 'OPEN' }],
          submissions: [],
        });
      }),
  );

  suite.effect(
    'two buyers of one company keep separate Carts; a company the buyer may only prepare for cannot be submitted, while 25 000 CZK for company A goes through without a limit (#2175)',
    () =>
      Effect.gen(function* buyersAndCompanies() {
        const w = yield* checkoutWorld();
        const companyA = w.firmScope(buyer, 'counterparty-a');
        const colleague = w.firmScope(secondBuyer, 'counterparty-a');
        const companyB = w.firmScope(buyer, 'counterparty-b');
        // TAX adds 4 338.84 merchandise VAT and 17.18 delivery VAT. Joint rounding would add a spurious cent.
        const largeOwners = everyOwnerAnswers({
          minor: 9900,
          purchaseTax: grossPurchaseTax('tax:fixture:large', '4338.8436', '4356.02', '17.18'),
        });
        const large: PricePlan = {
          id: 'gross-25000',
          lineNetMinor: 2_066_116,
          tax: { displayMode: 'GROSS', taxMinor: 433_884 },
        };
        const cartA = yield* w.openCart(buyer, companyA, large);
        const colleagueCart = yield* w.openCart(secondBuyer, colleague);
        const cartB = yield* w.openCart(buyer, companyB);
        expect(new Set([cartA.cartId, colleagueCart.cartId, cartB.cartId]).size).toBe(3);

        // The colleague shares the company profile, not the Cart: buyer A's Cart is missing for them.
        const reviewA = yield* sendable(w, buyer, companyA, cartA, largeOwners, large);
        const crossed = yield* submit(w, secondBuyer, colleague, cartA, reviewA.reviewId, {
          owners: largeOwners,
          price: large,
        }).pipe(Effect.flip);
        expect(crossed).toMatchObject({ code: 'cart_not_found' });

        // Company B: the buyer may prepare, not submit.
        const reviewB = yield* sendable(w, buyer, companyB, cartB);
        const prepareOnly = yield* submit(w, buyer, companyB, cartB, reviewB.reviewId, { authority: 'PREPARE' }).pipe(
          Effect.flip,
        );
        expect(prepareOnly).toMatchObject({ code: 'cart_authority_denied' });

        // Company A: 25 000 CZK goods + 99 CZK delivery, submitted directly; the Cart has no limit or approval step.
        expect(reviewA).toMatchObject({
          canSubmit: true,
          terms: { goods: '25000.00', payable: '25099.00', tax: '4356.02' },
        });
        expect(
          yield* submit(w, buyer, companyA, cartA, reviewA.reviewId, { owners: largeOwners, price: large }),
        ).toEqual({
          kind: 'SUBMITTED',
          reviewId: reviewA.reviewId,
        });
        expect(yield* w.stored(cartA.cartId)).toMatchObject({ cart: [{ status: 'CLOSED' }], submissions: [{}] });
        expect(yield* w.stored(cartB.cartId)).toMatchObject({ cart: [{ status: 'OPEN' }], submissions: [] });
        expect(yield* w.stored(colleagueCart.cartId)).toMatchObject({
          cart: [{ revision: 1, status: 'OPEN' }],
          submissions: [],
        });
      }),
  );

  suite.effect(
    "a VAT-payer company sees 1 000 + 100 CZK NET with VAT 231 CZK and submits 1 331 CZK on TAX's whole-purchase proof (#2175, #2284)",
    () =>
      Effect.gen(function* payerFirmProved() {
        const w = yield* checkoutWorld();
        const firm = w.firmScope(buyer, 'counterparty-payer');
        const net: PricePlan = { id: 'net-1000', lineNetMinor: 100_000, tax: { displayMode: 'NET', taxMinor: 21_000 } };
        const cart = yield* w.openCart(buyer, firm, net);
        const owners = everyOwnerAnswers({
          basis: 'NET',
          minor: 10_000,
          purchaseTax: {
            displayMode: 'NET',
            evidenceRef: 'tax:fixture:net',
            purchaseTaxTotal: '231.00',
            shippingTax: '21.00',
          },
        });
        const review = yield* sendable(w, buyer, firm, cart, owners, net);
        expect(review).toMatchObject({
          canSubmit: true,
          problems: [],
          terms: { displayMode: 'NET', goods: '1000', payable: '1331.00', shipping: '100.00', tax: '231.00' },
        });
        expect(yield* submit(w, buyer, firm, cart, review.reviewId, { owners, price: net })).toEqual({
          kind: 'SUBMITTED',
          reviewId: review.reviewId,
        });
        expect((yield* w.stored(cart.cartId)).submissions).toMatchObject([
          { holder_principal_id: buyer, payable: '1331.00' },
        ]);
      }),
  );

  suite.effect(
    'at a seller who is no VAT payer the company pays final amounts with no Tax added and no 0 % rate: 1 210 + 99 = 1 309 CZK (#2175 F3, ADR-0029)',
    () =>
      Effect.gen(function* sellerNotVatPayer() {
        const w = yield* checkoutWorld();
        const firm = w.firmScope(buyer, 'counterparty-at-non-payer-seller');
        const final: PricePlan = { id: 'final-1210', lineNetMinor: 121_000, tax: { displayMode: 'NO_TAX_ADDED' } };
        const cart = yield* w.openCart(buyer, firm, final);
        const owners = everyOwnerAnswers({
          basis: 'FINAL',
          minor: 9900,
          purchaseTax: { displayMode: 'NO_TAX_ADDED', evidenceRef: 'tax:fixture:no-tax' },
        });
        const review = yield* sendable(w, buyer, firm, cart, owners, final);
        expect(review).toMatchObject({
          canSubmit: true,
          terms: { displayMode: 'NO_TAX_ADDED', goods: '1210', payable: '1309.00', shipping: '99.00' },
        });
        expect(review.terms).not.toHaveProperty('tax');
        expect(yield* submit(w, buyer, firm, cart, review.reviewId, { owners, price: final })).toEqual({
          kind: 'SUBMITTED',
          reviewId: review.reviewId,
        });
      }),
  );
});
