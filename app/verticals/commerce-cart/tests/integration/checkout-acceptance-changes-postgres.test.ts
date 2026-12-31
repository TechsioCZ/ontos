import { l1bTestLive } from '../support/cart-l1b-harness.ts';
import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  HOME_DELIVERY,
  checkoutWorld,
  completeChoices,
  everyOwnerAnswers,
  grossPurchaseTax,
  guestActor,
  guestPrice,
  homeDelivery,
  reviewOf,
} from '../support/checkout-acceptance.ts';
import type { AuthorityPlan, ChoiceOwnersPlan, PricePlan } from '../support/checkout-acceptance.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E33 #2176 (H4 material changes, concurrency and failure), local owner acceptance against a real PostgreSQL.
 *
 * Verified scope: on the shared Guest example, a changed price of goods or delivery (up, down, or the same total
 * with other components) asks for one confirmation that does not submit; another tab's change or an old review never
 * submits; every owner outage or refusal stays at its field, keeps the other choices and is correctable; a missing,
 * foreign or insufficient proof writes nothing. The double click and lost response are in the Guest suite.
 * Not here: the Core idempotency key hash (same key, other content -> 422) and saved-reply replay (`409/503`) of the
 * Action lifecycle, Bundle/Attempt recovery (#2152/#2182 after E34), and a final TAX change after submission (#2154).
 */

const sendableReview = (choices = completeChoices) => ({ choices, kind: 'REVIEW' }) as const;

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    '1 210 + 99 becoming 1 199.99 + 109.01 CZK (same 1 309 total) needs one confirmation showing both changes; consent does not submit and is not asked twice (#2176, #2134)',
    () =>
      Effect.gen(function* sameTotalOtherComponents() {
        const w = yield* checkoutWorld();
        const scope = w.guestScope();
        const cart = yield* w.openCart(guestActor, scope);
        const before = yield* reviewOf(
          yield* w.checkout({ actor: guestActor, cart, intent: sendableReview(), owners: everyOwnerAnswers(), scope }),
        );
        expect(before).toMatchObject({
          canSubmit: true,
          terms: { goods: '1210', payable: '1309.00', shipping: '99.00' },
        });

        // 991.73 NET plus 208.2633 VAT rounds to 1 199.99 GROSS. The new Delivery revision offsets the change.
        const changed: PricePlan = {
          changedFrom: guestPrice.id,
          id: 'gross-1199-99',
          lineNetMinor: 99_173,
          tax: { displayMode: 'GROSS', taxMinor: 20_826 },
        };
        const owners = everyOwnerAnswers({
          minor: 10_901,
          purchaseTax: grossPurchaseTax('tax:fixture:changed', '208.2633', '227.18', '18.92'),
          revision: 'offer-revision-2',
        });
        const attempt = yield* w.checkout({
          actor: guestActor,
          authority: { checkoutSubmission: true },
          cart,
          intent: { kind: 'SUBMIT', reviewId: before.reviewId },
          owners,
          price: changed,
          scope,
        });
        const dialog = yield* reviewOf(attempt);
        expect(dialog).toMatchObject({
          canSubmit: false,
          previousTerms: { goods: '1210', payable: '1309.00', shipping: '99.00' },
          priceConsentRequired: true,
          terms: { goods: '1199.99', payable: '1309.00', shipping: '109.01' },
        });
        expect(dialog.reviewId).not.toBe(before.reviewId);
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 1, status: 'OPEN' }],
          submissions: [],
        });

        // The old review is no longer the one shown: submitting it is refused as stale.
        const stale = yield* w.checkout({
          actor: guestActor,
          authority: { checkoutSubmission: true },
          cart,
          intent: { kind: 'SUBMIT', reviewId: before.reviewId },
          owners,
          price: changed,
          scope,
        });
        expect(stale).toEqual({ kind: 'REFUSED', reason: 'STALE_REVIEW' });

        // Consent to exactly the shown terms: recorded, sendable, still not submitted.
        const confirmed = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart,
            intent: { kind: 'CONFIRM_PRICE', reviewId: dialog.reviewId },
            owners,
            price: changed,
            scope,
          }),
        );
        expect(confirmed).toMatchObject({ canSubmit: true, priceConsentRequired: false, terms: dialog.terms });
        expect(confirmed).not.toHaveProperty('previousTerms');
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 1, status: 'OPEN' }],
          submissions: [],
        });

        // The same confirmed terms are not asked about again.
        const again = yield* reviewOf(
          yield* w.checkout({ actor: guestActor, cart, intent: { kind: 'READ' }, owners, price: changed, scope }),
        );
        expect(again).toMatchObject({ canSubmit: true, priceConsentRequired: false, reviewId: confirmed.reviewId });

        expect(
          yield* w.checkout({
            actor: guestActor,
            authority: { checkoutSubmission: true },
            cart,
            intent: { kind: 'SUBMIT', reviewId: confirmed.reviewId },
            owners,
            price: changed,
            scope,
          }),
        ).toEqual({ kind: 'SUBMITTED', reviewId: confirmed.reviewId });
        expect((yield* w.stored(cart.cartId)).submissions).toMatchObject([{ payable: '1309.00', source_revision: 1 }]);
      }),
  );

  suite.effect('a drop of the goods price and a Delivery-only increase each need their own confirmation (#2176)', () =>
    Effect.gen(function* dropAndDeliveryOnly() {
      const w = yield* checkoutWorld();
      const cases: readonly {
        readonly owners: ChoiceOwnersPlan;
        readonly price: PricePlan;
        readonly terms: Record<string, string>;
      }[] = [
        {
          // Goods 1 210 -> 1 100 CZK GROSS, delivery unchanged: VAT 190.91 + 17.18.
          owners: everyOwnerAnswers({
            minor: 9900,
            purchaseTax: grossPurchaseTax('tax:fixture:drop', '190.9089', '208.09', '17.18'),
          }),
          price: {
            changedFrom: guestPrice.id,
            id: 'gross-1100',
            lineNetMinor: 90_909,
            tax: { displayMode: 'GROSS', taxMinor: 19_091 },
          },
          terms: { goods: '1100.00', payable: '1199.00', shipping: '99.00' },
        },
        {
          // Goods unchanged, delivery 99 -> 119 CZK GROSS: VAT 210.00 + 20.65.
          owners: everyOwnerAnswers({
            minor: 11_900,
            purchaseTax: grossPurchaseTax('tax:fixture:delivery', '210', '230.65', '20.65'),
            revision: 'offer-revision-2',
          }),
          price: guestPrice,
          terms: { goods: '1210', payable: '1329.00', shipping: '119.00' },
        },
      ];
      for (const change of cases) {
        const scope = w.guestScope();
        const cart = yield* w.openCart(guestActor, scope);
        yield* w.checkout({ actor: guestActor, cart, intent: sendableReview(), owners: everyOwnerAnswers(), scope });
        const dialog = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart,
            intent: sendableReview(),
            owners: change.owners,
            price: change.price,
            scope,
          }),
        );
        expect(dialog).toMatchObject({
          canSubmit: false,
          previousTerms: { payable: '1309.00' },
          priceConsentRequired: true,
          terms: change.terms,
        });
        const confirmed = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart,
            intent: { kind: 'CONFIRM_PRICE', reviewId: dialog.reviewId },
            owners: change.owners,
            price: change.price,
            scope,
          }),
        );
        expect(confirmed).toMatchObject({ canSubmit: true, priceConsentRequired: false, terms: change.terms });
        expect((yield* w.stored(cart.cartId)).submissions).toEqual([]);
      }
    }),
  );

  suite.effect(
    'a quantity changed in another tab is never submitted under the old review: the old revision and the old review are refused, the new total needs one confirmation against the shown terms before its own submission (#2176, #2134)',
    () =>
      Effect.gen(function* twoTabs() {
        const w = yield* checkoutWorld();
        const scope = w.guestScope();
        const cart = yield* w.openCart(guestActor, scope);
        const tabA = yield* reviewOf(
          yield* w.checkout({ actor: guestActor, cart, intent: sendableReview(), owners: everyOwnerAnswers(), scope }),
        );
        const twoPieces: PricePlan = {
          id: 'gross-2420',
          lineNetMinor: 200_000,
          tax: { displayMode: 'GROSS', taxMinor: 42_000 },
        };
        const changed = yield* w.changeQuantity({ actor: guestActor, amount: '2', cart, price: twoPieces, scope });
        expect(changed.revision).toBe(2);
        const owners = everyOwnerAnswers({
          minor: 9900,
          purchaseTax: grossPurchaseTax('tax:fixture:two', '420', '437.18', '17.18'),
        });

        // Tab A still holds revision 1 and its review: the Cart moved, so nothing is submitted.
        const fromOldTab = yield* w
          .checkout({
            actor: guestActor,
            authority: { checkoutSubmission: true },
            cart,
            intent: { kind: 'SUBMIT', reviewId: tabA.reviewId },
            owners: everyOwnerAnswers(),
            scope,
          })
          .pipe(Effect.flip);
        expect(fromOldTab).toMatchObject({ code: 'cart_revision_conflict' });
        // Tab A reloads revision 2 but submits its old review: stale.
        const oldReview = yield* w.checkout({
          actor: guestActor,
          authority: { checkoutSubmission: true },
          cart: changed,
          intent: { kind: 'SUBMIT', reviewId: tabA.reviewId },
          owners,
          price: twoPieces,
          scope,
        });
        expect(oldReview).toEqual({ kind: 'REFUSED', reason: 'STALE_REVIEW' });
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 2, status: 'OPEN' }],
          submissions: [],
        });

        const review = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart: changed,
            intent: sendableReview(),
            owners,
            price: twoPieces,
            scope,
          }),
        );
        // The Cart keeps the terms the customer last saw as the baseline of the same Cart: the new total is a changed
        // price shown next to the old one, and it is not sendable until confirmed (#2134).
        expect(review).toMatchObject({
          canSubmit: false,
          previousTerms: { goods: '1210', payable: '1309.00', shipping: '99.00' },
          priceConsentRequired: true,
          terms: { goods: '2420', lines: [{ quantity: '2' }], payable: '2519.00' },
        });
        expect(
          yield* w.checkout({
            actor: guestActor,
            authority: { checkoutSubmission: true },
            cart: changed,
            intent: { kind: 'SUBMIT', reviewId: review.reviewId },
            owners,
            price: twoPieces,
            scope,
          }),
        ).toMatchObject({ canSubmit: false, kind: 'REVIEW', priceConsentRequired: true });
        expect((yield* w.stored(cart.cartId)).submissions).toEqual([]);

        // Consent to exactly the shown terms records them and makes the review sendable, but submits nothing.
        const confirmed = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart: changed,
            intent: { kind: 'CONFIRM_PRICE', reviewId: review.reviewId },
            owners,
            price: twoPieces,
            scope,
          }),
        );
        expect(confirmed).toMatchObject({
          canSubmit: true,
          priceConsentRequired: false,
          terms: { goods: '2420', payable: '2519.00' },
        });
        expect(confirmed.previousTerms).toBeUndefined();
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 2, status: 'OPEN' }],
          submissions: [],
        });

        // Only a new SUBMIT of the confirmed review submits.
        expect(
          yield* w.checkout({
            actor: guestActor,
            authority: { checkoutSubmission: true },
            cart: changed,
            intent: { kind: 'SUBMIT', reviewId: confirmed.reviewId },
            owners,
            price: twoPieces,
            scope,
          }),
        ).toEqual({ kind: 'SUBMITTED', reviewId: confirmed.reviewId });
        // Without a saved reply, only the original revision and review identify the frozen submission (#2153).
        const recovery = {
          actor: guestActor,
          cart: changed,
          intent: { kind: 'RECOVER', reviewId: confirmed.reviewId },
          proof: 'NO_OPEN_CART',
          scope,
        } as const;
        const frozen = yield* w.stored(cart.cartId);
        expect(yield* w.checkout({ ...recovery, cart })).toEqual({ kind: 'UNKNOWN', reviewId: confirmed.reviewId });
        expect(yield* w.checkout({ ...recovery, intent: { kind: 'RECOVER', reviewId: tabA.reviewId } })).toEqual({
          kind: 'REFUSED',
          reason: 'CLOSED',
        });
        expect(yield* w.checkout(recovery)).toEqual({ kind: 'SUBMITTED', reviewId: confirmed.reviewId });
        expect(yield* w.stored(cart.cartId)).toEqual(frozen);
        expect(frozen.submissions).toMatchObject([{ closing_revision: 3, payable: '2519.00', source_revision: 2 }]);
      }),
  );

  suite.effect(
    'an owner outage or refusal stays at its field, keeps every other choice, substitutes nothing and is correctable (#2176, #2000/#2002/#2007 deltas)',
    () =>
      Effect.gen(function* outages() {
        const w = yield* checkoutWorld();
        const scope = w.guestScope();
        const cart = yield* w.openCart(guestActor, scope);
        const all = everyOwnerAnswers();
        const cases: readonly {
          readonly name: string;
          readonly owners: ChoiceOwnersPlan;
          readonly pricing: 'ANSWERED' | 'UNAVAILABLE';
          readonly problem: { readonly field: string; readonly reason: string };
        }[] = [
          {
            name: 'all delivery options down',
            owners: { ...all, delivery: 'UNAVAILABLE' },
            pricing: 'ANSWERED',
            problem: { field: 'delivery', reason: 'UNAVAILABLE' },
          },
          {
            name: 'chosen box cancelled',
            owners: { ...all, selection: 'REFUSED' },
            pricing: 'ANSWERED',
            problem: { field: 'delivery', reason: 'INVALID' },
          },
          {
            name: 'delivery offer changed',
            owners: { ...all, selection: 'RECONFIRM' },
            pricing: 'ANSWERED',
            problem: { field: 'delivery', reason: 'CHANGED' },
          },
          {
            name: 'delivery verification down',
            owners: { ...all, selection: 'UNAVAILABLE' },
            pricing: 'ANSWERED',
            problem: { field: 'delivery', reason: 'UNAVAILABLE' },
          },
          {
            name: 'payment down',
            owners: { ...all, payment: 'UNAVAILABLE' },
            pricing: 'ANSWERED',
            problem: { field: 'payment', reason: 'UNAVAILABLE' },
          },
          {
            name: 'invoice recipient denied',
            owners: { ...all, invoice: 'DENIED' },
            pricing: 'ANSWERED',
            problem: { field: 'invoice', reason: 'DENIED' },
          },
          {
            name: 'invoice recipient down',
            owners: { ...all, invoice: 'UNAVAILABLE' },
            pricing: 'ANSWERED',
            problem: { field: 'invoice', reason: 'UNAVAILABLE' },
          },
          {
            name: 'delivery needs a phone',
            owners: { ...all, delivery: { ...homeDelivery, requiresPhone: true } },
            pricing: 'ANSWERED',
            problem: { field: 'contact', reason: 'REQUIRED' },
          },
          {
            name: 'Pricing down',
            owners: all,
            pricing: 'UNAVAILABLE',
            problem: { field: 'cart', reason: 'UNAVAILABLE' },
          },
        ];
        for (const failure of cases) {
          // Pricing is the Cart's own sealed owner answer, not a choice owner: its outage is scripted in the receipt.
          const shown: AuthorityPlan = failure.pricing === 'ANSWERED' ? {} : { pricing: failure.pricing };
          const submitted: AuthorityPlan = { ...shown, checkoutSubmission: true };
          const review = yield* reviewOf(
            yield* w.checkout({
              actor: guestActor,
              authority: shown,
              cart,
              intent: sendableReview(),
              owners: failure.owners,
              scope,
            }),
          );
          expect({ name: failure.name, problems: review.problems }).toMatchObject({
            name: failure.name,
            problems: expect.arrayContaining([failure.problem]),
          });
          expect({ canSubmit: review.canSubmit, choices: review.choices, name: failure.name }).toEqual({
            canSubmit: false,
            choices: completeChoices,
            name: failure.name,
          });
          // No other offer or method is put in place of the customer's, and no zero price stands in for a missing one.
          expect(review.deliveryOffers.every(({ id }) => id === HOME_DELIVERY)).toBe(true);
          if (failure.problem.field === 'delivery' || failure.problem.field === 'cart') {
            expect(review.terms, failure.name).toBeUndefined();
          }
          const notSent = yield* w.checkout({
            actor: guestActor,
            authority: submitted,
            cart,
            intent: { kind: 'SUBMIT', reviewId: review.reviewId },
            owners: failure.owners,
            scope,
          });
          expect({ kind: notSent.kind, name: failure.name }).toEqual({ kind: 'REVIEW', name: failure.name });
        }
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 1, status: 'OPEN' }],
          submissions: [],
        });
        // Once the owners answer again, the same choices are sendable: nothing was lost on the way.
        const recovered = yield* reviewOf(
          yield* w.checkout({ actor: guestActor, cart, intent: sendableReview(), owners: all, scope }),
        );
        expect(recovered).toMatchObject({ canSubmit: true, choices: completeChoices, problems: [] });

        // No whole-purchase TAX proof for this delivery. Withhold the total and keep the Cart open.
        const otherScope = w.guestScope();
        const otherCart = yield* w.openCart(guestActor, otherScope);
        const withoutProof: ChoiceOwnersPlan = { ...all, delivery: { minor: 9900 } };
        const unproved = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart: otherCart,
            intent: sendableReview(),
            owners: withoutProof,
            scope: otherScope,
          }),
        );
        expect(unproved).toMatchObject({ canSubmit: false, choices: completeChoices });
        expect(unproved.problems).toContainEqual({ field: 'terms', reason: 'UNAVAILABLE' });
        expect(unproved.terms).toBeUndefined();
        const notSent = yield* w.checkout({
          actor: guestActor,
          authority: { checkoutSubmission: true },
          cart: otherCart,
          intent: { kind: 'SUBMIT', reviewId: unproved.reviewId },
          owners: withoutProof,
          scope: otherScope,
        });
        expect(notSent).toMatchObject({ canSubmit: false, kind: 'REVIEW' });
        expect(yield* w.stored(otherCart.cartId)).toMatchObject({ cart: [{ status: 'OPEN' }], submissions: [] });
      }),
  );

  suite.effect(
    'a missing, foreign or insufficient proof, or a missing submission assessment, writes nothing; recovery never creates a submission (#2176)',
    () =>
      Effect.gen(function* proofs() {
        const w = yield* checkoutWorld();
        const scope = w.guestScope();
        const cart = yield* w.openCart(guestActor, scope);
        const review = yield* reviewOf(
          yield* w.checkout({ actor: guestActor, cart, intent: sendableReview(), owners: everyOwnerAnswers(), scope }),
        );
        const submit = { kind: 'SUBMIT', reviewId: review.reviewId } as const;
        const base = { actor: guestActor, cart, owners: everyOwnerAnswers(), scope } as const;

        expect(
          yield* w
            .checkout({ ...base, authority: { checkoutSubmission: true }, intent: submit, proof: 'NONE' })
            .pipe(Effect.flip),
        ).toMatchObject({ code: 'cart_authority_unavailable' });
        expect(
          yield* w
            .checkout({ ...base, authority: { checkoutSubmission: true }, intent: submit, proof: 'FOREIGN_KEY' })
            .pipe(Effect.flip),
        ).toMatchObject({ code: 'cart_authority_unavailable' });
        expect(
          yield* w
            .checkout({
              ...base,
              authority: { checkoutSubmission: true, disclosure: 'ACKNOWLEDGEMENT_ONLY' },
              intent: submit,
            })
            .pipe(Effect.flip),
        ).toMatchObject({ code: 'cart_authority_denied' });
        // A valid review alone proves no submission, even before the first authorized attempt (#2170).
        const recover = { ...base, intent: { kind: 'RECOVER', reviewId: review.reviewId } } as const;
        expect(yield* w.checkout(recover)).toEqual({ kind: 'UNKNOWN', reviewId: review.reviewId });
        // Availability did not assess this purchase for an actual submission (#2148): refused, the Cart stays open.
        expect(yield* w.checkout({ ...base, intent: submit })).toEqual({ kind: 'REFUSED', reason: 'UNAVAILABLE' });
        // A review the Cart never showed.
        expect(
          yield* w.checkout({
            ...base,
            authority: { checkoutSubmission: true },
            intent: { kind: 'SUBMIT', reviewId: '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e' },
          }),
        ).toEqual({ kind: 'REFUSED', reason: 'STALE_REVIEW' });
        // A recorded refusal cannot establish submission when the reply is unavailable (#2153).
        expect(yield* w.checkout(recover)).toEqual({ kind: 'UNKNOWN', reviewId: review.reviewId });
        expect(yield* w.stored(cart.cartId)).toEqual({
          cart: [{ revision: 1, status: 'OPEN' }],
          reviews: [{ review_id: review.reviewId }],
          submissions: [],
        });
      }),
  );

  suite.effect(
    'a purchase that needs no delivery is sendable without a delivery charge or its TAX proof (#2176, #2127)',
    () =>
      Effect.gen(function* noDelivery() {
        const w = yield* checkoutWorld();
        const scope = w.guestScope();
        const cart = yield* w.openCart(guestActor, scope);
        const { deliveryOfferId: _offer, ...choices } = completeChoices;
        const owners: ChoiceOwnersPlan = { delivery: 'NOT_REQUIRED', invoice: 'RESOLVED', payment: 'ANSWERED' };
        const review = yield* reviewOf(
          yield* w.checkout({ actor: guestActor, cart, intent: sendableReview(choices), owners, scope }),
        );
        expect(review).toMatchObject({
          canSubmit: true,
          deliveryOffers: [],
          problems: [],
          terms: { goods: '1210', payable: '1210', shipping: '0' },
        });
        expect(
          yield* w.checkout({
            actor: guestActor,
            authority: { checkoutSubmission: true },
            cart,
            intent: { kind: 'SUBMIT', reviewId: review.reviewId },
            judged: choices,
            owners,
            scope,
          }),
        ).toEqual({ kind: 'SUBMITTED', reviewId: review.reviewId });
      }),
  );
});
