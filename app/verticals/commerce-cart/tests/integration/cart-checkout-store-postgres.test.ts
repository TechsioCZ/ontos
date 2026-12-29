import { randomUUID } from 'node:crypto';

import { CartDraftSchema } from '@app/commerce-cart-contracts/domain/cart-draft';
import { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartScopeSchema, cartScopeKey } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import { CheckoutPayloadSchema, CheckoutReviewSchema } from '@app/commerce-cart-contracts/domain/checkout';
import type { CheckoutReview } from '@app/commerce-cart-contracts/domain/checkout';
import { eq } from 'drizzle-orm';
import { DateTime, Deferred, Effect, Exit, Option, Ref, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { cartCheckoutReviews, cartCheckoutSubmissions } from '../../src/database/schema.ts';
import { holderIdentityOf } from '../../src/services/cart-lifecycle.service.ts';
import { cartPopulationService } from '../../src/services/cart-population.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { checkoutStore } from '../../src/services/checkout-store.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  legalEntityId,
  noCart,
  principalA,
  principalB,
  variant,
} from '../support/cart-l1b-harness.ts';
import { readyAnswer } from '../support/cart-owner-fixtures.ts';

/*
 * E33 #2107, #2151–#2155 on a real PostgreSQL: the Cart keeps the one current Checkout review of an OPEN Cart, and the
 * final direct submission freezes the exact source candidate with that review, its evidence and T, and closes the Cart
 * once, for a Guest, a Retail Customer and a Counterparty Buyer alike, with no approval and no stand-in Principal.
 */
const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};
const harness = () => l1bHarness(services);
type Harness = Effect.Success<ReturnType<typeof harness>>;

const decodePayload = Schema.decodeUnknownSync(CheckoutPayloadSchema);
const decodeReview = Schema.decodeUnknownSync(CheckoutReviewSchema);
const decodeScope = Schema.decodeUnknownSync(CartScopeSchema);
const decodeCart = Schema.decodeUnknownSync(CartDraftSchema);

const payloadOf = (scope: CartScope, cartId: string, presentedRevision: number, reviewId: string = randomUUID()) =>
  decodePayload({ cartId, contextRef, intent: { kind: 'SUBMIT', reviewId }, presentedRevision, scope });

const reviewOf = (
  occurrenceIds: readonly string[],
  quantity: string,
  reviewId: string = randomUUID(),
): CheckoutReview =>
  decodeReview({
    canSubmit: true,
    choices: {
      contact: { email: 'buyer@example.test', name: 'Buyer' },
      deliveryOfferId: 'offer-courier',
      paymentMethodId: 'card',
    },
    deliveryOffers: [{ amount: '99', currencyCode: 'CZK', id: 'offer-courier', label: 'Courier' }],
    kind: 'REVIEW',
    paymentMethods: [{ id: 'card', label: 'Card' }],
    priceConsentRequired: false,
    problems: [],
    reviewId,
    terms: {
      currencyCode: 'CZK',
      displayMode: 'GROSS',
      goods: '1210',
      lines: occurrenceIds.map((occurrenceId) => ({ amount: '605', occurrenceId, quantity, unitId: 'm' })),
      payable: '1309',
      shipping: '99',
    },
  });

type Store = Effect.Success<ReturnType<typeof checkoutStore>>;
const withStore =
  (h: Harness, actor: string) =>
  <Value, Failure, Requirements>(run: (store: Store) => Effect.Effect<Value, Failure, Requirements>) =>
    h.inTransaction(actor, (executor, operational) => checkoutStore(executor, operational).pipe(Effect.flatMap(run)));

/** The typed refusal code of a store call, or `SUCCEEDED`; any other failure still fails the test. */
const outcomeOf = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(
    Effect.as<string>('SUCCEEDED'),
    Effect.catchIf(Schema.is(CartChangeRejected), (rejected) => Effect.succeed<string>(rejected.code)),
  );

const occurrenceIdsOf = (h: Harness, cartId: string, revision: number) =>
  h
    .revisionRows(cartId)
    .pipe(
      Effect.map((rows) =>
        (rows.find((row) => row.revision_number === revision)?.encoded_cart.entries ?? []).map(
          ({ selectionId }) => selectionId,
        ),
      ),
    );

const submissionRows = (h: Harness, cartId: string) =>
  h.admin<{
    readonly candidate: {
      readonly closingRevision: { readonly revision: number };
      readonly occurrences: readonly {
        readonly occurrenceId: string;
        readonly requested: { readonly amount: string };
        readonly resulting: { readonly amount: string };
      }[];
      readonly sourceRevision: { readonly revision: number };
    };
    readonly holder_guest_session_ref: string | null;
    readonly holder_principal_id: string | null;
    readonly order_commitment_time: Date;
    readonly review_id: string;
    readonly submission_id: string;
  }>`select candidate, holder_guest_session_ref, holder_principal_id, order_commitment_time, review_id, submission_id
     from commerce_cart.cart_checkout_submissions where tenant_id = ${h.tenantId} and cart_id = ${cartId}`;

/** One Cart with two value-identical independent occurrences of 1.5 m, saved and submitted by the scope's holder. */
const submitTwoOccurrences = (h: Harness, scope: CartScope, quantity = '1.5') =>
  Effect.gen(function* submitTwo() {
    const first = yield* h.submit(principalA, scope, noCart, h.addIndependent(variant(1), quantity));
    const second = yield* h.submit(
      principalA,
      scope,
      { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision },
      h.addIndependent(variant(1), quantity),
    );
    const cartId = second.cartRef.resourceId;
    const occurrences = yield* occurrenceIdsOf(h, cartId, second.revision);
    const review = reviewOf(occurrences, quantity);
    const payload = payloadOf(scope, cartId, second.revision, review.reviewId);
    const store = withStore(h, principalA);
    yield* store((s) => Effect.andThen(s.lock(payload), s.save(payload, review, ['evidence:pricing', 'evidence:tax'])));
    const pending = yield* store((s) => s.latest(payload));
    const invocation = randomUUID();
    const frozen = yield* store((s) => Effect.andThen(s.lock(payload), s.freeze(payload, review, invocation)));
    return { cartId, frozen, invocation, occurrences, payload, pending, review, revision: second.revision };
  });

it.live(
  'freezes exactly 1.5 m in two independent occurrences for a Guest, a Retail Customer and a Counterparty Buyer, closes once and recovers the same submission and T (#2107, #2152, #2154)',
  () =>
    Effect.gen(function* freezesExactSubmission() {
      const h = yield* harness();
      yield* h.initialize;
      const scopes = {
        counterparty: h.principalScope(principalB, 'COUNTERPARTY'),
        guest: h.guestScope(`ccc:guest-session:${randomUUID()}`),
        retail: h.principalScope(principalA),
      };
      for (const [holder, scope] of Object.entries(scopes)) {
        const actor = holder === 'counterparty' ? principalB : principalA;
        const quantity = holder === 'guest' ? '1.5' : '0.5';
        const first = yield* h.submit(actor, scope, noCart, h.addIndependent(variant(1), quantity));
        const second = yield* h.submit(
          actor,
          scope,
          { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision },
          h.addIndependent(variant(1), quantity),
        );
        const cartId = second.cartRef.resourceId;
        const occurrences = yield* occurrenceIdsOf(h, cartId, second.revision);
        const review = reviewOf(occurrences, quantity);
        const payload = payloadOf(scope, cartId, second.revision, review.reviewId);
        const store = withStore(h, actor);
        yield* store((s) => Effect.andThen(s.lock(payload), s.save(payload, review, ['evidence:pricing'])));
        // Saving a review is not a Cart change: no revision is written.
        expect(yield* h.revisionRows(cartId)).toHaveLength(second.revision);
        const pending = yield* store((s) => s.latest(payload));
        expect(pending?.submitted).toBe(false);
        expect(pending?.review).toEqual(review);
        const frozen = yield* store((s) => Effect.andThen(s.lock(payload), s.freeze(payload, review, randomUUID())));
        expect(frozen).toMatchObject({ closingRevision: second.revision + 1, sourceRevision: second.revision });
        const rows = yield* h.revisionRows(cartId);
        expect(rows.map(({ status }) => status)).toEqual([
          ...Array.from({ length: second.revision }, () => 'OPEN'),
          'CLOSED',
        ]);
        expect((yield* h.cartRow(cartId))[0]?.open_scope_key).toBeNull();
        const [stored] = yield* submissionRows(h, cartId);
        if (stored === undefined) {
          throw new Error('Expected the frozen submission to exist');
        }
        expect(stored.candidate.occurrences.map(({ occurrenceId }) => occurrenceId)).toEqual(occurrences);
        expect(stored.candidate.occurrences.map(({ requested }) => requested.amount)).toEqual([quantity, quantity]);
        expect(stored.candidate.occurrences.map(({ resulting }) => resulting.amount)).toEqual([quantity, quantity]);
        expect(stored.candidate.sourceRevision.revision).toBe(second.revision);
        expect(stored.candidate.closingRevision.revision).toBe(second.revision + 1);
        expect(stored.order_commitment_time.getTime()).toBe(DateTime.toEpochMillis(frozen.orderCommitmentTime));
        if (scope.holder.kind === 'GUEST') {
          expect(stored.holder_principal_id).toBeNull();
          expect(stored.holder_guest_session_ref).toBe(scope.holder.continuity.guestSessionRef);
        } else {
          expect(stored.holder_principal_id).toBe(actor);
          expect(stored.holder_guest_session_ref).toBeNull();
        }
        // A lost reply is recovered by reading the frozen submission, also after the Cart closed.
        const recovered = yield* store((s) => Effect.andThen(s.lock(payload), s.latest(payload)));
        expect(recovered).toEqual({
          evidence: ['evidence:pricing'],
          review,
          submissionId: stored.submission_id,
          submitted: true,
        });
        // A retry never closes again, never writes a second submission and never takes a new T.
        expect(yield* outcomeOf(store((s) => s.freeze(payload, review, randomUUID())))).toBe('cart_closed');
        expect(yield* h.revisionRows(cartId)).toHaveLength(second.revision + 1);
        const [still, ...none] = yield* submissionRows(h, cartId);
        expect(none).toEqual([]);
        expect(still?.order_commitment_time.getTime()).toBe(stored.order_commitment_time.getTime());
      }
    }).pipe(Effect.provide(l1bTestLive), Effect.scoped),
);

it.live('keeps the requested and the Catalog-resulting quantity side by side, never rounded again (#1993, #2152)', () =>
  Effect.gen(function* keepsBothQuantities() {
    const h = yield* harness();
    yield* h.initialize;
    const scope = h.guestScope(`ccc:guest-session:${randomUUID()}`);
    const added = yield* h.submit(principalA, scope, noCart, h.addIndependent(variant(2), '2.537'), {
      catalog: { prepare: ({ amount, selection }) => Effect.succeed(readyAnswer(selection, amount, '2.54')) },
    });
    const cartId = added.cartRef.resourceId;
    const occurrences = yield* occurrenceIdsOf(h, cartId, added.revision);
    const review = reviewOf(occurrences, '2.54');
    const payload = payloadOf(scope, cartId, added.revision, review.reviewId);
    const store = withStore(h, principalA);
    yield* store((s) => s.save(payload, review, []));
    yield* store((s) => s.freeze(payload, review, randomUUID()));
    const [stored] = yield* submissionRows(h, cartId);
    expect(
      stored?.candidate.occurrences.map(({ requested, resulting }) => [requested.amount, resulting.amount]),
    ).toEqual([['2.537', '2.54']]);
  }).pipe(Effect.provide(l1bTestLive), Effect.scoped),
);

it.live(
  'leaves the Cart OPEN and writes nothing when the submission is refused before it is stored (#2151, #2154)',
  () =>
    Effect.gen(function* refusesBeforeStorage() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.guestScope(`ccc:guest-session:${randomUUID()}`);
      const added = yield* h.submit(principalA, scope, noCart, h.addIndependent(variant(1), '1.5'));
      const cartId = added.cartRef.resourceId;
      const occurrences = yield* occurrenceIdsOf(h, cartId, added.revision);
      const review = reviewOf(occurrences, '1.5');
      const payload = payloadOf(scope, cartId, added.revision, review.reviewId);
      const store = withStore(h, principalA);
      // Nothing was reviewed yet: there is nothing to submit.
      expect(yield* outcomeOf(store((s) => s.freeze(payload, review, randomUUID())))).toBe('cart_revision_conflict');
      expect(yield* store((s) => s.latest(payload))).toBeUndefined();
      yield* store((s) => s.save(payload, review, ['evidence:a']));
      // Another review than the one the customer saw is never submitted under its identity.
      const other = reviewOf(occurrences, '1.5');
      expect(yield* outcomeOf(store((s) => s.freeze(payload, other, randomUUID())))).toBe('cart_revision_conflict');
      const changedTerms = decodeReview({ ...review, priceConsentRequired: true });
      expect(yield* outcomeOf(store((s) => s.freeze(payload, changedTerms, randomUUID())))).toBe(
        'cart_revision_conflict',
      );
      // The second tab moved the Cart: the review of revision 1 is neither saved again nor submitted.
      yield* h.submit(
        principalA,
        scope,
        { cartRef: added.cartRef, kind: 'OPEN_CART', revision: added.revision },
        h.addIndependent(variant(3), '1'),
      );
      expect(yield* outcomeOf(store((s) => s.freeze(payload, review, randomUUID())))).toBe('cart_revision_conflict');
      expect(yield* outcomeOf(store((s) => s.save(payload, review, [])))).toBe('cart_revision_conflict');
      const moved = payloadOf(scope, cartId, added.revision + 1, review.reviewId);
      // The review of revision 1 is not the review of revision 2.
      expect(yield* store((s) => s.latest(moved))).toBeUndefined();
      expect((yield* store((s) => s.priorReview(moved)))?.review).toEqual(review);
      expect(yield* outcomeOf(store((s) => s.freeze(moved, review, randomUUID())))).toBe('cart_revision_conflict');
      const rows = yield* h.revisionRows(cartId);
      expect(rows.map(({ status }) => status)).toEqual(['OPEN', 'OPEN']);
      expect(yield* submissionRows(h, cartId)).toEqual([]);
      // Invalid evidence is refused before anything is written.
      expect(yield* outcomeOf(store((s) => s.save(moved, review, [''])))).toBe('cart_input_invalid');
    }).pipe(Effect.provide(l1bTestLive), Effect.scoped),
);

it.live(
  'answers another holder, another Cart Scope and another Storefront as missing or denied, before and after submission (#2153)',
  () =>
    Effect.gen(function* refusesForeignHolders() {
      const h = yield* harness();
      yield* h.initialize;
      const guest = h.guestScope(`ccc:guest-session:${randomUUID()}`);
      const submitted = yield* submitTwoOccurrences(h, guest);
      const otherGuest = h.guestScope(`ccc:guest-session:${randomUUID()}`);
      const foreign = payloadOf(otherGuest, submitted.cartId, submitted.revision, submitted.review.reviewId);
      const store = withStore(h, principalA);
      for (const run of [
        (s: Store) => s.lock(foreign),
        (s: Store) => s.latest(foreign),
        (s: Store) => s.save(foreign, submitted.review, []),
        (s: Store) => s.freeze(foreign, submitted.review, randomUUID()),
      ]) {
        expect(yield* outcomeOf(store(run))).toBe('cart_not_found');
      }
      // A signed-in Principal never reaches a Guest's Cart, and an unknown Cart is the same answer.
      const principal = payloadOf(h.principalScope(principalA), submitted.cartId, submitted.revision);
      expect(yield* outcomeOf(store((s) => s.latest(principal)))).toBe('cart_not_found');
      const unknown = payloadOf(guest, randomUUID(), 1);
      expect(yield* outcomeOf(store((s) => s.lock(unknown)))).toBe('cart_not_found');
      // The stated Principal must be the acting one, and the Storefront the one proven for the operation.
      const actingB = withStore(h, principalB);
      expect(yield* outcomeOf(actingB((s) => s.latest(principal)))).toBe('cart_authority_denied');
      const otherStorefront = payloadOf(
        decodeScope({ ...guest, storefrontId: '70000000-0000-4000-8000-000000000002' }),
        submitted.cartId,
        submitted.revision,
      );
      expect(yield* outcomeOf(store((s) => s.latest(otherStorefront)))).toBe('cart_authority_denied');
      // The holder itself recovers; a revision it did not submit has nothing to recover.
      expect((yield* store((s) => s.latest(submitted.payload)))?.submitted).toBe(true);
      const closing = payloadOf(guest, submitted.cartId, submitted.revision + 1);
      expect(yield* store((s) => s.latest(closing))).toBeUndefined();
    }).pipe(Effect.provide(l1bTestLive), Effect.scoped),
);

it.live(
  'serializes concurrent submissions of one confirmed review under different invocations into one submission, one close and one T (#2153)',
  () =>
    Effect.gen(function* serializesConcurrentSubmissions() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.guestScope(`ccc:guest-session:${randomUUID()}`);
      const added = yield* h.submit(principalA, scope, noCart, h.addIndependent(variant(1), '1.5'));
      const cartId = added.cartRef.resourceId;
      const occurrences = yield* occurrenceIdsOf(h, cartId, added.revision);
      const review = reviewOf(occurrences, '1.5');
      const payload = payloadOf(scope, cartId, added.revision, review.reviewId);
      const store = withStore(h, principalA);
      yield* store((s) => s.save(payload, review, ['evidence:a']));
      // Every tab opens its own transaction and waits until all three are open, so they truly race. Each then locks,
      // recovers a submission it finds and only otherwise submits: the same protocol as the Action.
      const opened = yield* Ref.make(0);
      const allOpen = yield* Deferred.make<boolean>();
      const tab = store((s) =>
        Effect.gen(function* submitOrRecover() {
          if ((yield* Ref.updateAndGet(opened, (count) => count + 1)) === 3) {
            yield* Deferred.succeed(allOpen, true);
          }
          yield* Deferred.await(allOpen);
          yield* s.lock(payload);
          const found = yield* s.latest(payload);
          if (found?.submitted === true) {
            return 'RECOVERED' as const;
          }
          yield* s.freeze(payload, review, randomUUID());
          return 'SUBMITTED' as const;
        }),
      );
      const outcomes = yield* Effect.all([tab, tab, tab], { concurrency: 'unbounded' });
      expect(outcomes.toSorted()).toEqual(['RECOVERED', 'RECOVERED', 'SUBMITTED']);
      expect(yield* submissionRows(h, cartId)).toHaveLength(1);
      expect((yield* h.revisionRows(cartId)).map(({ status }) => status)).toEqual(['OPEN', 'CLOSED']);
    }).pipe(Effect.provide(l1bTestLive), Effect.scoped),
);

it.live(
  'refuses in PostgreSQL a review of a closed Cart, a changed submission and a candidate that rounds or merges (#2152, #2154)',
  () =>
    Effect.gen(function* guardsInDatabase() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.guestScope(`ccc:guest-session:${randomUUID()}`);
      const submitted = yield* submitTwoOccurrences(h, scope);
      // The runtime role cannot move a review of the closed Cart, and nobody changes a submission.
      const reviewOfClosed = h.inTransaction(principalA, (executor) =>
        executor
          .update(cartCheckoutReviews)
          .set({ reviewId: submitted.review.reviewId })
          .where(eq(cartCheckoutReviews.cartId, submitted.cartId)),
      );
      expect(Exit.isFailure(yield* Effect.exit(reviewOfClosed))).toBe(true);
      const changed = yield* Effect.exit(
        h.admin`update commerce_cart.cart_checkout_submissions set review_id = review_id where tenant_id = ${h.tenantId}`,
      );
      expect(Exit.isFailure(changed)).toBe(true);
      // A candidate that is not the source revision, occurrence by occurrence, is refused at commit with its close.
      const other = h.guestScope(`ccc:guest-session:${randomUUID()}`);
      const first = yield* h.submit(principalA, other, noCart, h.addIndependent(variant(1), '1.5'));
      const added = yield* h.submit(
        principalA,
        other,
        { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision },
        h.addIndependent(variant(1), '1.5'),
      );
      const [sourceRow] = yield* h.admin<{
        readonly encoded_cart: unknown;
      }>`select encoded_cart from commerce_cart.cart_revisions where tenant_id = ${h.tenantId} and cart_id = ${added.cartRef.resourceId} and revision_number = ${added.revision}`;
      const source = decodeCart(sourceRow?.encoded_cart);
      const sourceRevisionId = source.revisionRef.revisionId;
      const { entries } = source;
      const occurrence = (entry: (typeof entries)[number], amount: string) => ({
        occurrenceId: entry.selectionId,
        requested: { amount, unitRef: entry.quantity.unitRef },
        resulting: { amount, unitRef: entry.quantity.unitRef },
        selection: entry.selection,
      });
      const attempt = (occurrences: readonly unknown[]) =>
        h.inTransaction(principalA, (executor, operational) =>
          Effect.gen(function* closeWithCandidate() {
            const population = yield* cartPopulationService(executor, operational);
            const invocation = randomUUID();
            const [closed] = yield* population.applyEffect(
              [
                {
                  cartRef: added.cartRef,
                  expectedRevision: added.revision,
                  holder: holderIdentityOf(other),
                  kind: 'CLOSE',
                },
              ],
              invocation,
            );
            const closing = closed?.cart.revisionRef ?? (yield* Effect.die('The Cart did not close'));
            const reviewId = randomUUID();
            yield* executor.insert(cartCheckoutSubmissions).values({
              actionInvocationId: invocation,
              candidate: {
                cartRef: added.cartRef,
                closingRevision: { revision: closing.revision, revisionId: closing.revisionId },
                occurrences,
                sourceRevision: { revision: added.revision, revisionId: sourceRevisionId },
              },
              cartId: added.cartRef.resourceId,
              closingRevisionId: closing.revisionId,
              evidence: [],
              holderGuestSessionRef: other.holder.kind === 'GUEST' ? other.holder.continuity.guestSessionRef : null,
              holderPrincipalId: null,
              legalEntityId,
              orderCommitmentTime: yield* DateTime.nowAsDate,
              review: { reviewId },
              reviewId,
              scopeKey: cartScopeKey(other),
              sourceRevisionId,
              submissionId: randomUUID(),
              tenantId: h.tenantId,
            });
          }),
        );
      const [one, two] = yield* Option.match(
        Option.all([Option.fromNullishOr(entries[0]), Option.fromNullishOr(entries[1])]),
        { onNone: () => Effect.die('The Cart holds two occurrences'), onSome: Effect.succeed },
      );
      for (const occurrences of [
        [occurrence(one, '2'), occurrence(two, '2')],
        [occurrence(one, '3')],
        [occurrence(one, '1.5')],
      ]) {
        expect(Exit.isFailure(yield* Effect.exit(attempt(occurrences)))).toBe(true);
      }
      expect((yield* h.revisionRows(added.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN', 'OPEN']);
      expect(yield* submissionRows(h, added.cartRef.resourceId)).toEqual([]);
      // The control: the exact candidate of the same revision commits with its close.
      yield* attempt([occurrence(one, '1.5'), occurrence(two, '1.5')]);
      expect((yield* h.revisionRows(added.cartRef.resourceId)).map(({ status }) => status)).toEqual([
        'OPEN',
        'OPEN',
        'CLOSED',
      ]);
      expect(yield* submissionRows(h, added.cartRef.resourceId)).toHaveLength(1);
    }).pipe(Effect.provide(l1bTestLive), Effect.scoped),
);
