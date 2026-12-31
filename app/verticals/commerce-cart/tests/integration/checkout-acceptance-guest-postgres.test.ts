import { l1bTestLive } from '../support/cart-l1b-harness.ts';
import { randomUUID } from 'node:crypto';

import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  CARD,
  HOME_DELIVERY,
  checkoutWorld,
  completeChoices,
  everyOwnerAnswers,
  guestActor,
  reviewOf,
} from '../support/checkout-acceptance.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E33 #2173 (H1 Guest Checkout) and the Guest rows of #2177, local owner acceptance against a real PostgreSQL.
 *
 * Verified scope: a new Guest's first addition opens their own Cart, and `checkoutService.execute` takes it from the
 * first Checkout read to exactly one frozen submission with T, closing the Cart once, also on a double click and a lost
 * response, and gives a foreign Guest nothing. The owner answers are scripted and sealed in the real receipt; see
 * `tests/support/checkout-acceptance.ts` for every substitute. This proves the Cart's Checkout handoff only: no Order
 * number, payment, reservation or acceptance exists here (#2081/#2202), and no Guest Party attribution (#341).
 */

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'a new Guest reaches exactly one submission of 1 309 CZK with T and the Cart closes once, also on a double click (#2173)',
    () =>
      Effect.gen(function* guestPurchase() {
        const w = yield* checkoutWorld();
        const scope = w.guestScope();
        const cart = yield* w.openCart(guestActor, scope);
        expect(cart.revision).toBe(1);

        // The first Checkout read: nothing chosen yet, every missing choice named at its field, nothing to submit.
        const first = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart,
            intent: { kind: 'READ' },
            judged: {},
            owners: everyOwnerAnswers(),
            scope,
          }),
        );
        expect(first).toMatchObject({ canSubmit: false, choices: {}, priceConsentRequired: false });
        expect(first.problems).toEqual(
          expect.arrayContaining([
            { field: 'contact', reason: 'REQUIRED' },
            { field: 'invoice', reason: 'REQUIRED' },
            { field: 'destination', reason: 'REQUIRED' },
            { field: 'delivery', reason: 'REQUIRED' },
            { field: 'payment', reason: 'REQUIRED' },
          ]),
        );
        expect(first).not.toHaveProperty('terms');

        // The purchase e-mail is missing: not sendable, and every other usable choice stays as the Guest made it.
        const { contact: _contact, ...withoutContact } = completeChoices;
        const incomplete = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart,
            intent: { choices: withoutContact, kind: 'REVIEW' },
            owners: everyOwnerAnswers(),
            scope,
          }),
        );
        expect(incomplete).toMatchObject({
          canSubmit: false,
          choices: withoutContact,
          problems: [{ field: 'contact', reason: 'REQUIRED' }],
        });
        expect(incomplete.deliveryOffers).toEqual([
          { amount: '99.00', currencyCode: 'CZK', id: HOME_DELIVERY, label: 'Home delivery' },
        ]);
        expect(incomplete.paymentMethods).toEqual([{ id: CARD, label: 'Card' }]);
        const notSent = yield* w.checkout({
          actor: guestActor,
          authority: { checkoutSubmission: true },
          cart,
          intent: { kind: 'SUBMIT', reviewId: incomplete.reviewId },
          judged: withoutContact,
          owners: everyOwnerAnswers(),
          scope,
        });
        expect(notSent).toMatchObject({ canSubmit: false, kind: 'REVIEW' });
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 1, status: 'OPEN' }],
          submissions: [],
        });

        // Complete choices: goods 1 210 GROSS + fixed home delivery 99 GROSS = 1 309 CZK, the default term, the card.
        const complete = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart,
            intent: { choices: completeChoices, kind: 'REVIEW' },
            owners: everyOwnerAnswers(),
            scope,
          }),
        );
        expect(complete).toMatchObject({
          canSubmit: true,
          priceConsentRequired: false,
          problems: [],
          terms: {
            currencyCode: 'CZK',
            displayMode: 'GROSS',
            goods: '1210',
            lines: [{ amount: '1000', occurrenceId: cart.lines[0]?.occurrenceId, quantity: '1' }],
            payable: '1309.00',
            shipping: '99.00',
          },
        });
        // The Purchase Tax Total is TAX's jointly rounded one for the whole purchase (scripted evidence, ADR-0029).
        expect(complete.terms).toMatchObject({ tax: '227.18' });

        // A double click: two submissions of the same review at once, under two Action invocations.
        const submit = () =>
          w.checkout({
            actor: guestActor,
            authority: { checkoutSubmission: true },
            cart,
            intent: { kind: 'SUBMIT', reviewId: complete.reviewId },
            owners: everyOwnerAnswers(),
            scope,
          });
        const both = yield* Effect.all([submit(), submit()], { concurrency: 2 });
        expect(both).toEqual([
          { kind: 'SUBMITTED', reviewId: complete.reviewId },
          { kind: 'SUBMITTED', reviewId: complete.reviewId },
        ]);
        const after = yield* w.stored(cart.cartId);
        expect(after.cart).toEqual([{ revision: 2, status: 'CLOSED' }]);
        expect(after.submissions).toHaveLength(1);
        expect(after.submissions[0]).toMatchObject({
          closing_revision: 2,
          holder_guest_session_ref: scope.holder.kind === 'GUEST' ? scope.holder.continuity.guestSessionRef : 'x',
          holder_principal_id: null,
          payable: '1309.00',
          review_id: complete.reviewId,
          source_revision: 1,
        });
        const [frozen] = after.submissions;
        if (frozen === undefined) {
          expect.fail('Expected one frozen submission');
        }
        const committedAt = frozen.order_commitment_time;
        expect(committedAt).toBeInstanceOf(Date);

        // Both references recover only the frozen identifiers, revisions and time under a fresh scope-only proof.
        const recovery = { actor: guestActor, cart, revision: cart.revision, scope, submissionRef: complete.reviewId };
        const expected = {
          cartRef: {
            moduleId: 'commerce.cart',
            resourceId: cart.cartId,
            resourceType: 'commerce.cart.cart',
            tenantId: scope.tenantId,
          },
          recoveryOnly: true,
          submission: {
            closingRevision: { revision: frozen.closing_revision, revisionId: frozen.closing_revision_id },
            orderCommitmentTime: committedAt.toISOString(),
            reviewId: complete.reviewId,
            sourceRevision: { revision: frozen.source_revision, revisionId: frozen.source_revision_id },
            submissionId: frozen.submission_id,
          },
        };
        for (const submissionRef of [complete.reviewId, frozen.submission_id]) {
          expect(yield* w.recoverSubmission({ ...recovery, submissionRef })).toStrictEqual(expected);
        }
        for (const mismatch of [
          { submissionRef: randomUUID() },
          { revision: frozen.closing_revision },
          { scope: w.guestScope() },
        ]) {
          expect(yield* Effect.flip(w.recoverSubmission({ ...recovery, ...mismatch }))).toMatchObject({
            code: 'cart_not_found',
          });
        }
        expect(yield* Effect.flip(w.recoverSubmission({ ...recovery, proof: 'NONE' }))).toMatchObject({
          code: 'cart_authority_unavailable',
        });
        for (const checkoutAuthority of ['NONE', 'READ', 'PREPARE'] as const) {
          const denied = yield* Effect.flip(w.recoverSubmission({ ...recovery, authority: { checkoutAuthority } }));
          expect(denied).toMatchObject({ code: 'cart_authority_denied' });
        }

        // The response was lost: the same Guest asks again with the scope-only proof after closure, and so does a retry.
        const recovered = yield* w.checkout({
          actor: guestActor,
          cart,
          intent: { kind: 'RECOVER', reviewId: complete.reviewId },
          proof: 'NO_OPEN_CART',
          scope,
        });
        const byCanonicalId = yield* w.checkout({
          actor: guestActor,
          cart,
          intent: { kind: 'RECOVER', reviewId: frozen.submission_id },
          proof: 'NO_OPEN_CART',
          scope,
        });
        expect(byCanonicalId).toEqual({ kind: 'SUBMITTED', reviewId: frozen.submission_id });
        const invalidRetry = yield* w.checkout({
          actor: guestActor,
          cart,
          intent: { kind: 'SUBMIT', reviewId: frozen.submission_id },
          proof: 'NO_OPEN_CART',
          scope,
        });
        expect(invalidRetry).toEqual({ kind: 'REFUSED', reason: 'CLOSED' });
        const retried = yield* w.checkout({
          actor: guestActor,
          authority: { checkoutSubmission: true },
          cart,
          intent: { kind: 'SUBMIT', reviewId: complete.reviewId },
          proof: 'NO_OPEN_CART',
          scope,
        });
        // Submitted, never accepted: no Order number exists before an owner proves acceptance (#2196).
        expect([recovered, retried]).toEqual([
          { kind: 'SUBMITTED', reviewId: complete.reviewId },
          { kind: 'SUBMITTED', reviewId: complete.reviewId },
        ]);
        const afterRetries = yield* w.stored(cart.cartId);
        expect(afterRetries.submissions).toHaveLength(1);
        expect(afterRetries.submissions[0]?.order_commitment_time).toEqual(committedAt);
        expect(afterRetries.cart).toEqual([{ revision: 2, status: 'CLOSED' }]);
      }),
  );

  suite.effect(
    'another Guest of the same Storefront who knows the Cart and the review learns nothing and changes nothing (#2173)',
    () =>
      Effect.gen(function* foreignGuest() {
        const w = yield* checkoutWorld();
        const owner = w.guestScope();
        const cart = yield* w.openCart(guestActor, owner);
        const review = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart,
            intent: { choices: completeChoices, kind: 'REVIEW' },
            owners: everyOwnerAnswers(),
            scope: owner,
          }),
        );
        const stranger = w.guestScope();
        // The stranger holds a valid proof of their own context, but the Cart is not theirs: it is answered as missing.
        for (const intent of [
          { kind: 'READ' },
          { kind: 'SUBMIT', reviewId: review.reviewId },
          { kind: 'RECOVER', reviewId: review.reviewId },
        ] as const) {
          const refused = yield* w
            .checkout({
              actor: guestActor,
              authority: { checkoutSubmission: true },
              cart,
              intent,
              owners: everyOwnerAnswers(),
              scope: stranger,
            })
            .pipe(Effect.flip);
          expect(refused).toMatchObject({ code: 'cart_not_found' });
        }
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 1, status: 'OPEN' }],
          reviews: [{ review_id: review.reviewId }],
          submissions: [],
        });

        // After the owner's submission, the stranger still gets no result, not even with the scope-only recovery proof.
        yield* w.checkout({
          actor: guestActor,
          authority: { checkoutSubmission: true },
          cart,
          intent: { kind: 'SUBMIT', reviewId: review.reviewId },
          owners: everyOwnerAnswers(),
          scope: owner,
        });
        const afterClose = yield* w
          .checkout({
            actor: guestActor,
            cart,
            intent: { kind: 'RECOVER', reviewId: review.reviewId },
            proof: 'NO_OPEN_CART',
            scope: stranger,
          })
          .pipe(Effect.flip);
        expect(afterClose).toMatchObject({ code: 'cart_not_found' });
        expect((yield* w.stored(cart.cartId)).submissions).toHaveLength(1);
      }),
  );

  suite.effect(
    '#2177 BLOCKED as production is today: with no choice owner answer sealed, the Guest stops at the invoice recipient, destination, delivery and payment, and nothing is substituted',
    () =>
      Effect.gen(function* noOwnerAnswers() {
        const w = yield* checkoutWorld();
        const scope = w.guestScope();
        const cart = yield* w.openCart(guestActor, scope);
        // The receipt holds every Cart owner answer but no `checkoutChoices`, as a production Cart Read seals it today.
        const review = yield* reviewOf(
          yield* w.checkout({ actor: guestActor, cart, intent: { choices: completeChoices, kind: 'REVIEW' }, scope }),
        );
        expect(review).toMatchObject({
          canSubmit: false,
          choices: completeChoices,
          deliveryOffers: [],
          paymentMethods: [],
          problems: [
            { field: 'invoice', reason: 'UNAVAILABLE' },
            { field: 'destination', reason: 'UNAVAILABLE' },
            { field: 'delivery', reason: 'UNAVAILABLE' },
            { field: 'payment', reason: 'UNAVAILABLE' },
          ],
        });
        // No price, offer or method is made up for an owner that gave no answer: no terms, and in particular no zero.
        expect(review).not.toHaveProperty('terms');
        const notSent = yield* w.checkout({
          actor: guestActor,
          authority: { checkoutSubmission: true },
          cart,
          intent: { kind: 'SUBMIT', reviewId: review.reviewId },
          scope,
        });
        expect(notSent).toMatchObject({ canSubmit: false, kind: 'REVIEW' });
        expect(yield* w.stored(cart.cartId)).toMatchObject({
          cart: [{ revision: 1, status: 'OPEN' }],
          submissions: [],
        });
      }),
  );

  suite.effect(
    'a home delivery is never verified into sendable terms without a destination: the destination is REQUIRED (#2125/#343, choices-interface)',
    () =>
      Effect.gen(function* destinationRequired() {
        const w = yield* checkoutWorld();
        const scope = w.guestScope();
        const cart = yield* w.openCart(guestActor, scope);
        const { destination: _destination, ...withoutDestination } = completeChoices;
        // The Delivery owner evidence is the same as in the complete review; only the Guest's destination is missing.
        const review = yield* reviewOf(
          yield* w.checkout({
            actor: guestActor,
            cart,
            intent: { choices: withoutDestination, kind: 'REVIEW' },
            owners: everyOwnerAnswers(),
            scope,
          }),
        );
        expect(review.problems).toContainEqual({ field: 'destination', reason: 'REQUIRED' });
        expect(review.canSubmit).toBe(false);
      }),
  );
});
