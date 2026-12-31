import { randomUUID } from 'node:crypto';

import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CheckoutPayload, CheckoutReview } from '@app/commerce-cart-contracts/domain/checkout';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import { makeHandoff } from '../support/cart-owner-wire.ts';
import { Layer, DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { pricedTermsOf } from '../support/cart-owner-fixtures.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { unavailableHandoffPorts } from '../../src/services/cart-handoff-ports.ts';
import type { CartHandoffPortSet } from '../../src/services/cart-handoff-ports.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { checkoutStore } from '../../src/services/checkout-store.ts';
import {
  contextRef,
  l1bHarness,
  l1bTestLive,
  noCart,
  principalA,
  principalB,
  variant,
} from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E33 #2152, #2155 for E34 #2120 against a real PostgreSQL: the durable direct submission Checkout freezes through the
 * Cart's own store is reached by the existing governed handoff Reads (#1993, #1996) for a Guest, a Retail customer and a
 * Counterparty buyer, with its identity, both revisions and the original T, and without any personal data. Nothing is
 * inserted by hand: the submission is the one `checkoutStore.freeze` writes and the database proves.
 */

const harness = () =>
  l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });
type Harness = Effect.Success<ReturnType<typeof harness>>;

const portsWith = (overrides: Partial<CartHandoffPortSet>): CartHandoffPortSet => ({
  ...unavailableHandoffPorts,
  ...overrides,
});
const authorized: Partial<CartHandoffPortSet> = {
  recipient: { verify: () => Effect.succeed({ status: 'AUTHORIZED' }) },
};
const issued: Partial<CartHandoffPortSet> = {
  ...authorized,
  commitmentEvidence: { issue: () => Effect.succeed({ evidenceRef: 'evidence-1', status: 'ISSUED' }) },
};

const personal = {
  contact: { email: 'jana@example.test', name: 'Jana Nováková', phone: '+420600000000' },
  destination: {
    addressLine1: 'Dlouhá 1',
    city: 'Praha',
    countryCode: 'CZ',
    postalCode: '11000',
    recipientName: 'Jana Nováková',
  },
  invoice: {
    addressLine1: 'Krátká 2',
    city: 'Brno',
    countryCode: 'CZ',
    postalCode: '60200',
    recipientName: 'Jana Nováková',
  },
} as const;

const reviewOf = (occurrenceIds: readonly string[]): CheckoutReview => ({
  canSubmit: true,
  choices: { ...personal, deliveryOfferId: 'offer-1', paymentMethodId: 'card' },
  deliveryOffers: [{ amount: '99', currencyCode: 'CZK', id: 'offer-1', label: 'Kurýr' }],
  kind: 'REVIEW',
  paymentMethods: [{ id: 'card', label: 'Karta' }],
  priceConsentRequired: false,
  problems: [],
  reviewId: randomUUID(),
  terms: {
    currencyCode: 'CZK',
    displayMode: 'GROSS',
    goods: '1210',
    lines: occurrenceIds.map((occurrenceId) => ({ amount: '605', occurrenceId, quantity: '1.5', unitId: 'm' })),
    payable: '1309',
    shipping: '99',
  },
});
const choiceEvidence = [
  'checkout-choices.v1',
  'delivery-offer:offer-1@3',
  'delivery-charge:charge-1',
  'invoice:RESOLVED:invoice-evidence-1',
  'payment:ANSWERED',
];

const guestDecision = (
  h: Harness,
  scope: CartScope,
  holder: Extract<CartScope['holder'], { kind: 'GUEST' }>,
  ids: readonly string[],
) => {
  const subject = { ...holder.continuity, kind: 'GUEST' };
  const catalog = makeHandoff({ tenantId: h.tenantId, unitRef: h.unit }, h.selection(variant(1)), '1.5');
  return Schema.decodeUnknownSync(CurrentPricingDecisionRequestSchema)({
    decision: {
      commercialScope: {
        channelId: scope.channelId,
        marketId: scope.marketId,
        sellingLegalEntityId: scope.sellingLegalEntityId,
      },
      currencyCode: 'CZK',
      lines: ids.map((occurrenceId) => ({ catalog, occurrenceId, pricingBasis: { quantity: '1', unitRef: h.unit } })),
      monetaryBoundary: 'PRE_TAX',
      operationTime: '2026-12-22T10:00:00.000Z',
      purchasingContext: {
        accessDecision: { decisionRef: 'access-decision:1', decisionRevision: '1' },
        actor: subject,
        commercialSettingsDecision: { decisionRef: 'commercial-settings:1', decisionRevision: '1' },
        contextRef: 'pricing-purpose:submitted-cart',
        contextRevision: '1',
        currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency-resolution:1', resolutionRevision: '1' },
        subject,
      },
      tenantId: h.tenantId,
    },
    subject,
  });
};

/** Two value-identical occurrences of 1.5 at revision 2, then the real Checkout freeze of revision 2. */
const submitted = (h: Harness, scope: CartScope, mode: 'FROZEN' | 'LEGACY_MATCH' | 'LEGACY_MISS' = 'FROZEN') =>
  Effect.gen(function* freezeDirectSubmission() {
    const first = yield* h.submit(principalA, scope, noCart, h.addIndependent(variant(1), '1.5'));
    const ack = yield* h.submit(
      principalA,
      scope,
      { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 },
      h.addIndependent(variant(1), '1.5'),
    );
    const view = yield* h.read(principalA, scope);
    const occurrenceIds = view.state === 'OPEN_CART' ? view.occurrences.map(({ occurrenceId }) => occurrenceId) : [];
    const review = reviewOf(occurrenceIds);
    const currentDecision =
      mode === 'FROZEN' && scope.holder.kind === 'GUEST'
        ? guestDecision(h, scope, scope.holder, occurrenceIds)
        : undefined;
    // Pricing may reissue unchanged terms under a reference absent from the confirmation history.
    const confirmed = pricedTermsOf(occurrenceIds);
    const pricing = mode === 'LEGACY_MATCH' ? confirmed : { ...confirmed, termsRef: 'terms:reissued' };
    const evidence = [pricing.termsRef, ...choiceEvidence];
    const payload: CheckoutPayload = {
      cartId: ack.cartRef.resourceId,
      contextRef,
      intent: { kind: 'SUBMIT', reviewId: review.reviewId },
      presentedRevision: ack.revision,
      scope,
    };
    const frozen = yield* h.inTransaction(principalA, (executor, operational) =>
      checkoutStore(executor, operational).pipe(
        Effect.flatMap((store) =>
          store
            .lock(payload)
            .pipe(
              Effect.andThen(store.save(payload, review, evidence)),
              Effect.andThen(
                store.freeze(payload, review, randomUUID(), mode === 'FROZEN' ? pricing : undefined, currentDecision),
              ),
            ),
        ),
      ),
    );
    return { ack, currentDecision, evidence, frozen, pricing, review };
  });

const holders = [
  { name: 'a Guest', scopeOf: (h: Harness) => h.guestScope(`ccc:guest-session:${randomUUID()}`) },
  { name: 'a Retail customer', scopeOf: (h: Harness) => h.principalScope(principalA) },
  { name: 'a Counterparty buyer', scopeOf: (h: Harness) => h.principalScope(principalA, 'COUNTERPARTY') },
] as const;

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  for (const holder of holders) {
    suite.effect(
      `hands the durable direct submission of ${holder.name} with its identity, both revisions and the original T, and no personal data (#2152, #2155, #1993)`,
      () =>
        Effect.gen(function* directSubmissionOutput() {
          const h = yield* harness();
          yield* h.initialize;
          const scope = holder.scopeOf(h);
          const { ack, currentDecision, evidence, frozen, pricing, review } = yield* submitted(h, scope);
          expect(frozen).toMatchObject({ closingRevision: 3, sourceRevision: 2 });
          // the record is durable: one stored submission with the T fixed at the real submission
          const rows = yield* h.admin<{ order_commitment_time: Date; review_id: string; submission_id: string }>`
          select submission_id, review_id, order_commitment_time from commerce_cart.cart_checkout_submissions
          where tenant_id = ${h.tenantId} and cart_id = ${ack.cartRef.resourceId}`;
          expect(rows).toHaveLength(1);
          const [stored] = rows;
          const time = DateTime.formatIso(frozen.orderCommitmentTime);
          const output = (
            ports: Partial<CartHandoffPortSet> | 'PRODUCTION_DEFAULT',
            as = scope,
            closingRevision = 3,
            actor = principalA,
          ) =>
            h.inHandoff(actor, ports === 'PRODUCTION_DEFAULT' ? {} : { ports: portsWith(ports) }, (service) =>
              service.directPathOutput(
                { compositionRevision: 'rev-1', contextRef, scope: as },
                { cartRef: ack.cartRef, closingRevision, sourceRevision: 2 },
              ),
            );
          const given = yield* output(authorized);
          expect(given.kind).toBe('OUTPUT');
          if (given.kind !== 'OUTPUT') {
            return;
          }
          expect(given.output.occurrences.map(({ requested }) => requested.amount)).toEqual(['1.5', '1.5']);
          expect(new Set(given.output.occurrences.map(({ occurrenceId }) => occurrenceId)).size).toBe(2);
          expect(given.output.submission).toEqual({
            choices: { deliveryOfferId: 'offer-1', paymentMethodId: 'card' },
            closingRevision: given.output.closingRevision,
            evidence,
            orderCommitmentTime: time,
            path: 'DIRECT',
            reviewId: review.reviewId,
            sourceRevision: given.output.sourceRevision,
            submissionId: stored?.submission_id,
            terms: review.terms,
          });
          expect(stored?.order_commitment_time.toISOString()).toBe(time);
          expect(JSON.stringify(given)).not.toContain('currentDecision');
          expect(JSON.stringify(given)).not.toMatch(/jana|nováková|dlouhá|krátká|praha|brno|\+420|11000|60200/iu);
          if (stored === undefined) {
            expect.fail('Missing direct submission');
          }
          const recover = (submissionRef: string, revision = 2) =>
            h.inHandoff(principalA, {}, (service) =>
              service.directSubmission(
                { compositionRevision: 'rev-1', contextRef, scope },
                { cartRef: ack.cartRef, revision, submissionRef },
              ),
            );
          const purchase = yield* recover(review.reviewId);
          const expected = {
            cartRef: ack.cartRef,
            choices: review.choices,
            occurrences: given.output.occurrences,
            pricing,
            submission: given.output.submission,
          };
          expect(purchase).toEqual(currentDecision === undefined ? expected : { ...expected, currentDecision });
          expect(yield* recover(stored.submission_id)).toEqual(purchase);
          expect(yield* Effect.flip(recover(randomUUID()))).toMatchObject({ code: 'cart_not_found' });
          expect(yield* Effect.flip(recover(review.reviewId, 1))).toMatchObject({ code: 'cart_not_found' });
          // the customer's own first hop on the production default receives exactly the same, and a retry too
          expect(yield* output('PRODUCTION_DEFAULT')).toEqual(given);
          expect(yield* output(authorized)).toEqual(given);
          // a stranger of the same kind, acting as itself, is not told it exists; an unavailable recipient releases nothing
          const stranger =
            holder.name === 'a Guest'
              ? h.guestScope(`ccc:guest-session:${randomUUID()}`)
              : h.principalScope(principalB, holder.name === 'a Retail customer' ? 'RETAIL' : 'COUNTERPARTY');
          expect(
            (yield* output(authorized, stranger, 3, holder.name === 'a Guest' ? principalA : principalB)).kind,
          ).toBe('NOT_FOUND');
          expect(yield* Effect.flip(output({}))).toMatchObject({ code: 'cart_authority_unavailable' });
          // the closing revision is never taken for another one
          expect((yield* output(authorized, scope, 4)).kind).toBe('NOT_FOUND');
          // the Cart closed once, from the source revision, and the handoff wrote nothing
          expect((yield* h.revisionRows(ack.cartRef.resourceId)).map(({ status }) => status)).toEqual([
            'OPEN',
            'OPEN',
            'CLOSED',
          ]);
        }),
    );
  }

  suite.effect(
    'gives the Order commitment context of a direct submission only under its own identity, with the original T and the producer evidence (#2155, #1996)',
    () =>
      Effect.gen(function* directSubmissionContext() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.guestScope(`ccc:guest-session:${randomUUID()}`);
        const { ack, frozen, review } = yield* submitted(h, scope);
        const context = (
          submissionRef: string,
          ports: Partial<CartHandoffPortSet> = issued,
          overrides = {},
          revision = 2,
        ) =>
          h.inHandoff(principalA, { overrides, ports: portsWith(ports) }, (service) =>
            service.commitmentContext(
              { compositionRevision: 'rev-1', contextRef, scope },
              {
                cartRef: ack.cartRef,
                revision,
                submissionRef,
              },
            ),
          );
        const [stored] = yield* h.admin<{ submission_id: string }>`
        select submission_id from commerce_cart.cart_checkout_submissions
        where tenant_id = ${h.tenantId} and cart_id = ${ack.cartRef.resourceId}`;
        if (stored === undefined) {
          expect.fail('Checkout did not persist the submission');
        }
        // Concurrent recovery through either alias must return the entire same frozen purchase (#2120).
        const [ready, bySubmission] = yield* Effect.all([context(review.reviewId), context(stored.submission_id)], {
          concurrency: 2,
        });
        expect(ready).toMatchObject({
          context: {
            evidenceRef: 'evidence-1',
            kind: 'CONTEXT_READY',
            orderCommitmentTime: DateTime.formatIso(frozen.orderCommitmentTime),
            source: { creates: { commitment: 'NONE', orderCommitmentTime: 'NONE', reservation: 'NONE' }, revision: 2 },
            submission: { path: 'DIRECT', reviewId: review.reviewId, sourceRevision: { revision: 2 } },
            submissionRef: review.reviewId,
          },
          kind: 'CONTEXT',
        });
        if (ready.kind !== 'CONTEXT' || ready.context.kind !== 'CONTEXT_READY') {
          expect.fail('The reviewed purchase was unavailable');
        }
        expect(ready.context.submission?.submissionId).toBe(stored.submission_id);
        expect(bySubmission).toEqual({
          context: { ...ready.context, submissionRef: stored.submission_id },
          kind: 'CONTEXT',
        });
        // another purchase's reference, the closing revision or an unavailable producer never yield a positive context
        expect((yield* context(randomUUID())).kind).toBe('NOT_FOUND');
        expect((yield* context(review.reviewId, issued, {}, 3)).kind).toBe('NOT_FOUND');
        expect(yield* context(review.reviewId, authorized)).toEqual({
          context: { code: 'COMMITMENT_EVIDENCE_UNAVAILABLE', kind: 'UNAVAILABLE' },
          kind: 'CONTEXT',
        });
        // a first hop without the read right to the content receives no submission
        expect(
          yield* Effect.flip(
            context(review.reviewId, issued, {
              purchasingContext: {
                verify: () => Effect.succeed({ disclosure: 'ACKNOWLEDGEMENT_ONLY', status: 'VERIFIED' } as const),
              },
            }),
          ),
        ).toMatchObject({ code: 'cart_authority_denied' });
        expect(yield* Effect.flip(context(review.reviewId, {}))).toMatchObject({ code: 'cart_authority_unavailable' });
        expect(yield* h.revisionRows(ack.cartRef.resourceId)).toHaveLength(3);
      }),
  );

  suite.effect('rejects Order recovery when a legacy submission has no matching pricing authority', () =>
    Effect.gen(function* missingPricing() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const { ack, review } = yield* submitted(h, scope, 'LEGACY_MISS');
      const recovery = h.inHandoff(principalA, {}, (service) =>
        service.directSubmission(
          { compositionRevision: 'rev-1', contextRef, scope },
          { cartRef: ack.cartRef, revision: 2, submissionRef: review.reviewId },
        ),
      );
      expect(yield* Effect.flip(recovery)).toMatchObject({ code: 'cart_population_unavailable' });
    }),
  );

  suite.effect('recovers legacy pricing from a matching confirmation on the submitted revision', () =>
    Effect.gen(function* legacyPricing() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const { ack, pricing, review } = yield* submitted(h, scope, 'LEGACY_MATCH');
      const recovered = yield* h.inHandoff(principalA, {}, (service) =>
        service.directSubmission(
          { compositionRevision: 'rev-1', contextRef, scope },
          { cartRef: ack.cartRef, revision: 2, submissionRef: review.reviewId },
        ),
      );
      expect(recovered.pricing).toEqual(pricing);
    }),
  );
});
