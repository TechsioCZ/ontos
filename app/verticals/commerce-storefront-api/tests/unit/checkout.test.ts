import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { client, json, makeWire } from './storefront-wire-edge.ts';
import type { OwnerRequest, Owners } from './storefront-wire-edge.ts';
import { RECEIPT, evidenceAnswer } from './cart-owner-script.ts';

/*
 * The edge half of Checkout (E33 #2168–#2171): the owners answer as scripted, so these tests prove what the edge composes
 * in one request: the caller's verified open Cart (with the choices the Cart verifies inside that read), the one
 * `checkout` Action asked for exactly one intent, and how its answer is stated. What the Action decides is its own proof.
 */

const { tenantId } = client;
const marketId = '10000000-0000-4000-8000-000000000001';
const productId = '11000000-0000-4000-8000-000000000001';
const variantId = '12000000-0000-4000-8000-000000000001';
const unitId = '13000000-0000-4000-8000-000000000001';
const lineId = '14000000-0000-4000-8000-000000000001';
const cartId = '15000000-0000-4000-8000-000000000001';
const profileId = '16000000-0000-4000-8000-000000000001';
const principalId = '17000000-0000-4000-8000-000000000001';
const reviewId = '20000000-0000-4000-8000-000000000001';
const freshReviewId = '20000000-0000-4000-8000-000000000002';
const guestSessionRef = 'ccc:guest-session:18000000-0000-4000-8000-000000000001';
const instant = '2026-12-21T08:00:00.000Z';
const validUntil = '2026-12-21T08:15:00.000Z';

const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const cartRef = ref('commerce.cart', 'commerce.cart.cart', cartId);
const productRef = ref('commerce.catalog', 'commerce.catalog.product', productId);
const variantRef = ref('commerce.catalog', 'commerce.catalog.variant', variantId);
const unitRef = ref('commerce.catalog', 'commerce.catalog.product-unit', unitId);
const profileRef = ref('commerce.customer-context', 'commerce.customer-context.retail-customer-profile', profileId);

const path = {
  checkout: '/commerce-cart-api/commerce-cart/actions/checkout',
  counterpartySubjects: '/reads/portal-counterparty-subjects',
  currentCart: '/reads/current-cart',
  customerContext: '/reads/customer-purchasing-context',
  issueContext: '/reads/issue-purchase-purpose-context',
  marketContext: '/reads/storefront-purchasing-context',
  subjects: '/reads/portal-access-subjects',
  verify: '/reads/verify-purchase-candidate',
};

const openCart = (revision: number) => ({
  cartRef,
  occurrences: [{ occurrenceId: lineId, requested: { amount: '2', unitRef }, selection: { productRef, variantRef } }],
  readiness: { blockers: [], revision, state: 'READY' },
  revision,
  state: 'OPEN_CART',
});

const choices = {
  contact: { email: 'jana@example.cz', name: 'Jana Nováková' },
  deliveryOfferId: 'courier',
  destination: {
    addressLine1: 'Dlouhá 1',
    city: 'Praha',
    countryCode: 'CZ',
    postalCode: '110 00',
    recipientName: 'Jana Nováková',
  },
  paymentMethodId: 'card',
};

const terms = (payable: string) => ({
  currencyCode: 'CZK',
  displayMode: 'GROSS',
  goods: '200',
  lines: [{ amount: '200', occurrenceId: lineId, quantity: '2', unitId }],
  payable,
  shipping: '99',
});

const review = (id: string, overrides: Record<string, Schema.Json> = {}) => ({
  canSubmit: true,
  choices,
  deliveryOffers: [{ amount: '99', currencyCode: 'CZK', id: 'courier', label: 'Kurýr' }],
  kind: 'REVIEW',
  paymentMethods: [{ id: 'card', label: 'Karta' }],
  priceConsentRequired: false,
  problems: [],
  reviewId: id,
  terms: terms('299'),
  ...overrides,
});

const CheckoutReviewIdSchema = Schema.String.pipe(Schema.brand('CheckoutReviewId'));
const CartIdSchema = Schema.String.pipe(Schema.brand('CartId'));
const AskedSchema = Schema.Struct({
  base: Schema.optionalKey(Schema.Struct({ kind: Schema.String })),
  candidateReceipt: Schema.optionalKey(Schema.String),
  cartId: Schema.optionalKey(CartIdSchema),
  checkoutChoices: Schema.optionalKey(Schema.Json),
  intent: Schema.optionalKey(
    Schema.Struct({
      choices: Schema.optionalKey(Schema.Json),
      kind: Schema.String,
      reviewId: Schema.optionalKey(CheckoutReviewIdSchema),
    }),
  ),
  operation: Schema.optionalKey(Schema.String),
  presentedRevision: Schema.optionalKey(Schema.Number),
  scope: Schema.optionalKey(Schema.Json),
});
const decodeAsked = Schema.decodeUnknownSync(AskedSchema);

interface Script {
  /** What the Cart reads as current for the scope; absent: the open Cart at revision 3. */
  readonly cart?: Schema.Json;
  /** Customer Context answers that the presented Guest session is no longer Current. */
  readonly guestLost?: boolean;
  readonly recovery?: Schema.Json;
}

const guestEvidenceRef = `ccc:guest-evidence:${guestSessionRef.slice('ccc:guest-session:'.length)}`;
const PresentedSchema = Schema.Struct({ guestSessionRef: Schema.optionalKey(Schema.String) });
/** The holder a purchase context is asked for: a Guest's context carries the Guest's own authority. */
const decodeHolder = Schema.decodeUnknownSync(
  Schema.Struct({ scope: Schema.optionalKey(Schema.Struct({ holder: Schema.Struct({ kind: Schema.String }) })) }),
);

/** The market context of the storefront, with the Guest's display context when a Guest session is presented. */
const marketContextAnswer = (presented: string | undefined) => {
  const issued = {
    channelId: 'B2C',
    currencyCode: 'CZK',
    marketContextRef: 'sealed-market-context',
    marketId,
    operationTime: instant,
    outcome: 'ISSUED',
    sellingLegalEntityId: client.sellingLegalEntityId,
    validUntil,
  };
  if (presented === undefined) {
    return json(200, issued);
  }
  const guest = { guestEvidenceRef, guestSessionRef: presented, kind: 'GUEST' };
  return json(200, {
    ...issued,
    purchasingContext: {
      accessDecision: { decisionRef: 'access', decisionRevision: '1' },
      actor: guest,
      commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
      contextRef: 'guest-context',
      contextRevision: '1',
      currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
      subject: guest,
    },
  });
};

/** The customer's own market and purchasing context, and the Cart's read and verification, as a healthy deployment answers. */
const owners =
  (action: (asked: typeof AskedSchema.Type) => Response, script: Script = {}): Owners =>
  (request) => {
    const evidence = evidenceAnswer(request, {}, { tenantId });
    if (evidence !== null) {
      return evidence;
    }
    const { body, pathname } = request;
    if (pathname.endsWith('/reads/order-commitment-state')) {
      return json(200, script.recovery ?? { status: 'UNKNOWN' });
    }
    if (pathname.endsWith(path.checkout)) {
      return action(decodeAsked(body));
    }
    if (pathname.endsWith(path.marketContext)) {
      return marketContextAnswer(Schema.decodeUnknownSync(PresentedSchema)(body ?? {}).guestSessionRef);
    }
    if (pathname.endsWith(path.subjects)) {
      return json(200, { _tag: 'SUBJECTS_AVAILABLE', retailProfiles: [{ profileRef, state: 'ACTIVE' }] });
    }
    if (pathname.endsWith(path.counterpartySubjects)) {
      return json(200, { _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE', counterparties: [] });
    }
    if (pathname.endsWith(path.customerContext)) {
      return json(200, {
        channelId: 'B2C',
        currencyCode: 'CZK',
        marketId,
        operationTime: instant,
        outcome: 'ISSUED',
        purchasingContext: {
          accessDecision: { decisionRef: 'access', decisionRevision: '1' },
          actor: { kind: 'PRINCIPAL', principalId },
          commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
          contextRef: 'context',
          contextRevision: '1',
          currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
          subject: { authorizationSubject: { kind: 'RETAIL' }, kind: 'PROFILE', profileRef },
        },
        sellingLegalEntityId: client.sellingLegalEntityId,
        validUntil,
      });
    }
    if (pathname.endsWith(path.issueContext)) {
      if (script.guestLost === true) {
        return json(200, { _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'GUEST_CONTINUITY_NOT_CURRENT' });
      }
      const claim = Schema.decodeUnknownSync(
        Schema.Struct({
          candidateDigest: Schema.optionalKey(Schema.String),
          operation: Schema.optionalKey(Schema.String),
          scope: Schema.optionalKey(Schema.Json),
        }),
      )(body);
      const guest = decodeHolder(body).scope?.holder.kind === 'GUEST';
      const operation = claim.operation ?? 'PREPARE';
      const contextRef = `ccc:purchase:${operation}-0123456789abcdef`;
      return json(200, {
        _tag: 'PURCHASE_CONTEXT_ISSUED',
        contextRef,
        evidence: {
          candidateDigest: claim.candidateDigest ?? '',
          contextRef,
          contextRevision: 'purchase-purpose.v1',
          currentness: { evaluatedAt: instant, validFrom: instant, validTo: validUntil },
          operation,
          purpose: 'PURCHASE',
          scope: claim.scope ?? null,
          subjectAuthority: guest
            ? { guestSessionRef, kind: 'GUEST', revision: 1 }
            : { kind: 'PROFILE', permission: 'retail.cart.manage', principalId, subjectResourceId: profileId },
        },
      });
    }
    return pathname.endsWith(path.currentCart) ? json(200, script.cart ?? openCart(3)) : undefined;
  };

const cartClient = { ...client, storefrontAppId: '19000000-0000-4000-8000-000000000001' };
const checkoutWire = (script: Owners) => makeWire(makeCommerceStorefrontApiApiRuntime, script, { holder: cartClient });
const queryOf = `marketId=${marketId}`;

/** The Cart verifications of the exact open Cart the edge asked for: the choices it asked the Cart to verify in that read. */
const openCartVerifications = (calls: readonly OwnerRequest[]) =>
  calls
    .filter(({ pathname }) => pathname.endsWith(path.verify))
    .map(({ body }) => decodeAsked(body))
    .filter(({ base }) => base?.kind === 'OPEN_CART');
const checkoutAsks = (calls: readonly OwnerRequest[]) =>
  calls.filter(({ pathname }) => pathname.endsWith(path.checkout)).map(({ body }) => decodeAsked(body));

const change = (key: string) => ({ 'idempotency-key': key, 'if-match': '"3"' });
const askedAt = (calls: readonly OwnerRequest[], suffix: string) =>
  calls.filter(({ pathname }) => pathname.endsWith(suffix));

/** A visitor: no customer session; with `guestSessionRef`, the Guest session it presents. */
const visitor = (session?: string) =>
  session === undefined
    ? { 'ontos-customer-session': null }
    : { 'ontos-customer-session': null, 'ontos-guest-session': session };
/** The Cart closed by its submission: the caller's scope holds no open Cart now. */
const closed = {
  cart: { state: 'NO_OPEN_CART' },
  recovery: { orderNumber: '0000000123', status: 'ACCEPTED' },
} satisfies Script;
const accepted = { kind: 'ACCEPTED', orderNumber: 'OBJ-2026-0001', reviewId };
const submissionPath = `/checkouts/${cartId}/submissions/${reviewId}?${queryOf}&revision=3`;

describe('GET /storefront/v1/checkouts/current', () => {
  it.live('answers the review of the open Cart, verified with its saved choices, with the revision as ETag', () =>
    Effect.gen(function* reads() {
      const wire = yield* checkoutWire(owners(() => json(200, review(reviewId))));
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/checkouts/current?${queryOf}` });
      expect(answer.status, answer.text).toBe(200);
      expect(answer.etag).toBe('"3"');
      expect(JSON.parse(answer.text)).toMatchObject({
        canSubmit: true,
        cartId,
        lines: [{ lineId, productId, variantId }],
        reviewId,
        revision: 3,
        state: 'REVIEW',
      });
      expect(openCartVerifications(wire.calls).map(({ checkoutChoices }) => checkoutChoices)).toStrictEqual(['SAVED']);
      expect(checkoutAsks(wire.calls)).toMatchObject([{ candidateReceipt: RECEIPT, intent: { kind: 'READ' } }]);
    }).pipe(Effect.scoped),
  );
});

describe('PUT /storefront/v1/checkouts/current/choices', () => {
  it.live('asks the Cart to verify exactly the choices stated whole, and the Action to review exactly those', () =>
    Effect.gen(function* reviews() {
      const wire = yield* checkoutWire(owners(() => json(200, review(reviewId))));
      const answer = yield* wire.send({
        body: choices,
        channel: 'B2C',
        headers: change('review-1'),
        method: 'PUT',
        path: `/checkouts/current/choices?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(answer.etag).toBe('"3"');
      expect(openCartVerifications(wire.calls).map(({ checkoutChoices }) => checkoutChoices)).toStrictEqual([choices]);
      expect(checkoutAsks(wire.calls)).toMatchObject([{ intent: { choices, kind: 'REVIEW' } }]);
    }).pipe(Effect.scoped),
  );

  it.live('asks nothing of the Action when the Cart moved past the revision the caller names (412)', () =>
    Effect.gen(function* stale() {
      const wire = yield* checkoutWire(owners(() => json(200, review(reviewId))));
      const answer = yield* wire.send({
        body: choices,
        channel: 'B2C',
        headers: { 'idempotency-key': 'review-2', 'if-match': '"2"' },
        method: 'PUT',
        path: `/checkouts/current/choices?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(412);
      expect(checkoutAsks(wire.calls)).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe('POST /storefront/v1/checkouts/current/price-consent', () => {
  it.live('consents on the saved choices and answers the review to return to, never asking for a submission', () =>
    Effect.gen(function* consents() {
      const wire = yield* checkoutWire(owners(() => json(200, review(freshReviewId))));
      const answer = yield* wire.send({
        body: { reviewId },
        channel: 'B2C',
        headers: change('consent-1'),
        method: 'POST',
        path: `/checkouts/current/price-consent?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({ reviewId: freshReviewId, state: 'REVIEW' });
      expect(openCartVerifications(wire.calls).map(({ checkoutChoices }) => checkoutChoices)).toStrictEqual(['SAVED']);
      expect(checkoutAsks(wire.calls).map(({ intent }) => intent?.kind)).toStrictEqual(['CONFIRM_PRICE']);
    }).pipe(Effect.scoped),
  );
});

describe('POST /storefront/v1/checkouts/current/submissions', () => {
  const submit = {
    body: { cartId, reviewId },
    channel: 'B2C',
    headers: change('submit-1'),
    method: 'POST',
    path: `/checkouts/current/submissions?${queryOf}`,
  } as const;

  it.live('leaves a recorded call that may have been refused unresolved until the named outcome is known', () =>
    Effect.gen(function* recorded() {
      const invocationId = 'invocation-1';
      const wire = yield* checkoutWire(
        owners(({ intent }) =>
          intent?.kind === 'SUBMIT'
            ? Response.json(
                {
                  _tag: 'CheckoutActionAlreadyCommittedProblem',
                  code: 'action_already_committed',
                  detail: 'Original reply unavailable',
                  invocationId,
                  resolution: 'REFRESH_GOVERNED_READS',
                  retryCommand: false,
                  status: 409,
                  title: 'Recorded call',
                  type: 'https://ontos.dev/problems/owner',
                },
                { headers: { 'content-type': 'application/problem+json' }, status: 409 },
              )
            : json(200, { kind: 'UNKNOWN', reviewId }),
        ),
      );
      const answer = yield* wire.send(submit);
      expect(answer.status, answer.text).toBe(409);
      expect(JSON.parse(answer.text)).toMatchObject({
        code: 'ACTION_ALREADY_COMMITTED',
        invocationId,
        resolution: 'REFRESH_GOVERNED_READS',
        retryCommand: false,
      });
      const read = yield* wire.send({ channel: 'B2C', method: 'GET', path: submissionPath });
      expect(read.status, read.text).toBe(200);
      expect(JSON.parse(read.text)).toStrictEqual({ cartId, outcome: 'UNKNOWN', revision: 3, submissionId: reviewId });
      expect(checkoutAsks(wire.calls)).toMatchObject([
        { cartId, intent: { kind: 'SUBMIT', reviewId }, presentedRevision: 3 },
        { cartId, intent: { kind: 'RECOVER', reviewId }, presentedRevision: 3 },
      ]);
    }).pipe(Effect.scoped),
  );

  for (const [name, script] of [
    ['submit', {}],
    ['repeat', closed],
  ] as const) {
    it.live(`withholds another review's order on ${name}`, () =>
      Effect.gen(function* unrelated() {
        const wire = yield* checkoutWire(owners(() => json(200, { ...accepted, reviewId: freshReviewId }), script));
        const answer = yield* wire.send(submit);
        expect(answer.status, answer.text).toBe(503);
        expect(answer.text).toContain('ACTION_SERVICE_UNAVAILABLE');
        expect(answer.text).not.toContain(freshReviewId);
        expect(answer.text).not.toContain(accepted.orderNumber);
        expect(checkoutAsks(wire.calls)).toHaveLength(1);
      }).pipe(Effect.scoped),
    );
  }

  it.live('submits the named review on the saved choices, with Availability asked for its submission use', () =>
    Effect.gen(function* submits() {
      const wire = yield* checkoutWire(
        owners(({ intent }) =>
          json(200, intent?.kind === 'SUBMIT' ? { kind: 'SUBMITTED', reviewId } : review(reviewId)),
        ),
      );
      const answer = yield* wire.send({
        body: { cartId, reviewId },
        channel: 'B2C',
        headers: change('submit-1'),
        method: 'POST',
        path: `/checkouts/current/submissions?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toStrictEqual({
        cartId,
        outcome: 'SUBMITTED',
        revision: 3,
        submissionId: reviewId,
      });
      expect(openCartVerifications(wire.calls).map(({ checkoutChoices }) => checkoutChoices)).toStrictEqual(['SAVED']);
      const availability = wire.calls.filter(({ pathname }) => pathname.endsWith('/reads/current-availability'));
      expect(availability.map(({ body }) => JSON.stringify(body))).toStrictEqual([
        expect.stringContaining('CHECKOUT_SUBMISSION'),
      ]);
      expect(checkoutAsks(wire.calls).map(({ intent }) => intent?.kind)).toStrictEqual(['SUBMIT']);
    }).pipe(Effect.scoped),
  );

  it.live('answers the fresh review the Action found while revalidating, with its new reviewId and price consent', () =>
    Effect.gen(function* answersReview() {
      const changed = review(freshReviewId, {
        canSubmit: false,
        previousTerms: terms('299'),
        priceConsentRequired: true,
        terms: terms('349'),
      });
      const wire = yield* checkoutWire(owners(() => json(200, changed)));
      const answer = yield* wire.send({
        body: { cartId, reviewId },
        channel: 'B2C',
        headers: change('submit-2'),
        method: 'POST',
        path: `/checkouts/current/submissions?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(answer.etag).toBe('"3"');
      expect(JSON.parse(answer.text)).toMatchObject({
        previousTerms: { payable: '299' },
        priceConsentRequired: true,
        reviewId: freshReviewId,
        state: 'REVIEW',
        terms: { payable: '349' },
      });
      // One SUBMIT only: the edge never consents or submits again on the caller's behalf.
      expect(checkoutAsks(wire.calls).map(({ intent }) => intent?.kind)).toStrictEqual(['SUBMIT']);
    }).pipe(Effect.scoped),
  );
});

describe('Checkout of a visitor (D24)', () => {
  it.live(
    'tells a visitor without a Guest session that no Cart is open, issuing no Guest session and asking no owner',
    () =>
      Effect.gen(function* noSession() {
        const wire = yield* checkoutWire(owners(() => json(200, review(reviewId))));
        const read = yield* wire.send({
          channel: 'B2C',
          headers: visitor(),
          method: 'GET',
          path: `/checkouts/current?${queryOf}`,
        });
        expect(read.status, read.text).toBe(200);
        expect(read.etag).toBeNull();
        expect(JSON.parse(read.text)).toStrictEqual({ state: 'NO_OPEN_CART' });
        const submission = yield* wire.send({
          channel: 'B2C',
          headers: visitor(),
          method: 'GET',
          path: submissionPath,
        });
        expect(submission.status, submission.text).toBe(404);
        expect(submission.text).toContain('CUSTOMER_DATA_NOT_FOUND');
        expect(wire.calls).toStrictEqual([]);
      }).pipe(Effect.scoped),
  );

  it.live('refuses a submission of a visitor without a Guest session as no Cart, never issuing one for it', () =>
    Effect.gen(function* noSessionSubmit() {
      const wire = yield* checkoutWire(owners(() => json(200, accepted)));
      const answer = yield* wire.send({
        body: { cartId, reviewId },
        channel: 'B2C',
        headers: { ...visitor(), ...change('visitor-submit-1') },
        method: 'POST',
        path: `/checkouts/current/submissions?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(404);
      expect(answer.text).toContain('CUSTOMER_DATA_NOT_FOUND');
      expect(wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live('reviews the Cart of a Current Guest session, asking the Action under that Guest holder alone', () =>
    Effect.gen(function* guestReads() {
      const wire = yield* checkoutWire(owners(() => json(200, review(reviewId))));
      const answer = yield* wire.send({
        channel: 'B2C',
        headers: visitor(guestSessionRef),
        method: 'GET',
        path: `/checkouts/current?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(answer.etag).toBe('"3"');
      expect(JSON.parse(answer.text)).toMatchObject({ cartId, reviewId, revision: 3, state: 'REVIEW' });
      expect(checkoutAsks(wire.calls)).toMatchObject([
        {
          candidateReceipt: RECEIPT,
          intent: { kind: 'READ' },
          scope: { holder: { continuity: { guestEvidenceRef, guestSessionRef }, kind: 'GUEST' } },
        },
      ]);
      // Checkout never opens a Cart, so it never issues or renews a Guest session either.
      expect(askedAt(wire.calls, '/actions/issue-guest-session')).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live(
    'holds nothing on a Guest session that is no longer Current: no Cart, no submission, no ask of the Action',
    () =>
      Effect.gen(function* guestLost() {
        const wire = yield* checkoutWire(owners(() => json(200, accepted), { guestLost: true }));
        const read = yield* wire.send({
          channel: 'B2C',
          headers: visitor(guestSessionRef),
          method: 'GET',
          path: `/checkouts/current?${queryOf}`,
        });
        expect(read.status, read.text).toBe(200);
        expect(JSON.parse(read.text)).toStrictEqual({ state: 'NO_OPEN_CART' });
        const submission = yield* wire.send({
          channel: 'B2C',
          headers: visitor(guestSessionRef),
          method: 'GET',
          path: submissionPath,
        });
        expect(submission.status, submission.text).toBe(404);
        expect(submission.text).toContain('CUSTOMER_DATA_NOT_FOUND');
        const submit = yield* wire.send({
          body: { cartId, reviewId },
          channel: 'B2C',
          headers: { ...visitor(guestSessionRef), ...change('guest-lost-1') },
          method: 'POST',
          path: `/checkouts/current/submissions?${queryOf}`,
        });
        expect(submit.status, submit.text).toBe(404);
        expect(submit.text).toContain('CUSTOMER_DATA_NOT_FOUND');
        expect(checkoutAsks(wire.calls)).toStrictEqual([]);
        expect(askedAt(wire.calls, '/actions/issue-guest-session')).toStrictEqual([]);
      }).pipe(Effect.scoped),
  );
});

describe('GET /storefront/v1/checkouts/{cartId}/submissions/{submissionId}', () => {
  it.live('binds the Order lookup to the verified Guest and original submission', () =>
    Effect.gen(function* guestRecovery() {
      const wire = yield* checkoutWire(owners(() => json(200, { kind: 'SUBMITTED', reviewId }), closed));
      const answer = yield* wire.send({
        channel: 'B2C',
        headers: visitor(guestSessionRef),
        method: 'GET',
        path: submissionPath,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({ orderNumber: '0000000123', outcome: 'ACCEPTED' });
      expect(askedAt(wire.calls, '/reads/order-commitment-state')).toMatchObject([
        {
          body: {
            recovery: {
              candidateReceipt: expect.any(String),
              cartRef,
              contextRef: expect.any(String),
              revision: 3,
              scope: {
                holder: { continuity: { guestEvidenceRef, guestSessionRef }, kind: 'GUEST' },
                marketId,
                tenantId,
              },
              submissionRef: reviewId,
            },
          },
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.live('withholds a Cart receipt when Order cannot establish the outcome', () =>
    Effect.gen(function* uncertain() {
      const wire = yield* checkoutWire(
        owners(() => json(200, accepted), { ...closed, recovery: { status: 'UNKNOWN' } }),
      );
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: submissionPath });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toStrictEqual({
        cartId,
        outcome: 'UNKNOWN',
        revision: 3,
        submissionId: reviewId,
      });
    }).pipe(Effect.scoped),
  );

  it.live('recovers the named submission after its Cart closed, on the scope-only proof of the caller now', () =>
    Effect.gen(function* recovers() {
      const wire = yield* checkoutWire(owners(() => json(200, { kind: 'SUBMITTED', reviewId }), closed));
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: submissionPath });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toStrictEqual({
        cartId,
        orderNumber: '0000000123',
        outcome: 'ACCEPTED',
        revision: 3,
        submissionId: reviewId,
      });
      // The Action reads exactly the Cart, revision and review named, on the receipt of the caller's scope alone.
      expect(checkoutAsks(wire.calls)).toMatchObject([
        { candidateReceipt: RECEIPT, cartId, intent: { kind: 'RECOVER', reviewId }, presentedRevision: 3 },
      ]);
      expect(openCartVerifications(wire.calls)).toStrictEqual([]);
      expect(askedAt(wire.calls, '/reads/current-availability')).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live('says nothing of a submission whose recovery the Action refuses the caller the authority for', () =>
    Effect.gen(function* denied() {
      const wire = yield* checkoutWire(owners(() => json(200, { kind: 'REFUSED', reason: 'DENIED' }), closed));
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: submissionPath });
      expect(answer.status, answer.text).toBe(404);
      expect(answer.text).toContain('CUSTOMER_DATA_NOT_FOUND');
      expect(askedAt(wire.calls, '/reads/order-commitment-state')).toStrictEqual([]);
      expect(checkoutAsks(wire.calls).map(({ intent }) => intent?.kind)).toStrictEqual(['RECOVER']);
    }).pipe(Effect.scoped),
  );

  it.live('never states the outcome of another submission as the one named', () =>
    Effect.gen(function* another() {
      const wire = yield* checkoutWire(owners(() => json(200, { kind: 'SUBMITTED', reviewId: freshReviewId }), closed));
      const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: submissionPath });
      expect(answer.status, answer.text).not.toBe(200);
      expect(answer.text).toContain('CUSTOMER_DATA_UNAVAILABLE');
      expect(answer.text).not.toContain(freshReviewId);
    }).pipe(Effect.scoped),
  );
});

describe('POST /storefront/v1/checkouts/current/submissions after its Cart closed', () => {
  it.live('asks only the exact repeat of the named submission, on the scope-only proof, and answers its outcome', () =>
    Effect.gen(function* repeats() {
      const wire = yield* checkoutWire(owners(() => json(200, { kind: 'SUBMITTED', reviewId }), closed));
      const answer = yield* wire.send({
        body: { cartId, reviewId },
        channel: 'B2C',
        headers: change('submit-1'),
        method: 'POST',
        path: `/checkouts/current/submissions?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toStrictEqual({
        cartId,
        orderNumber: '0000000123',
        outcome: 'ACCEPTED',
        revision: 3,
        submissionId: reviewId,
      });
      expect(checkoutAsks(wire.calls)).toMatchObject([
        { candidateReceipt: RECEIPT, cartId, intent: { kind: 'SUBMIT', reviewId }, presentedRevision: 3 },
      ]);
      // Nothing of a Cart open now is verified, and Availability is never asked for a submission use again.
      expect(openCartVerifications(wire.calls)).toStrictEqual([]);
      expect(askedAt(wire.calls, '/reads/current-availability')).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live('never submits a Cart opened since: another open Cart is answered by the repeat of the named one', () =>
    Effect.gen(function* openedSince() {
      const other = ref('commerce.cart', 'commerce.cart.cart', '15000000-0000-4000-8000-000000000002');
      const wire = yield* checkoutWire(
        owners(() => json(200, accepted), { ...closed, cart: { ...openCart(1), cartRef: other } }),
      );
      const answer = yield* wire.send({
        body: { cartId, reviewId },
        channel: 'B2C',
        headers: change('submit-1'),
        method: 'POST',
        path: `/checkouts/current/submissions?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({ cartId, outcome: 'ACCEPTED', submissionId: reviewId });
      expect(checkoutAsks(wire.calls)).toMatchObject([
        { cartId, intent: { kind: 'SUBMIT', reviewId }, presentedRevision: 3 },
      ]);
      expect(openCartVerifications(wire.calls)).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );

  it.live('refuses the repeat the Action refuses the caller the authority for, and submits nothing', () =>
    Effect.gen(function* denied() {
      const wire = yield* checkoutWire(owners(() => json(200, { kind: 'REFUSED', reason: 'DENIED' }), closed));
      const answer = yield* wire.send({
        body: { cartId, reviewId },
        channel: 'B2C',
        headers: change('submit-1'),
        method: 'POST',
        path: `/checkouts/current/submissions?${queryOf}`,
      });
      expect(answer.status, answer.text).toBe(403);
      expect(answer.text).toContain('ACTION_PERMISSION_DENIED');
      expect(checkoutAsks(wire.calls).map(({ intent }) => intent?.kind)).toStrictEqual(['SUBMIT']);
      expect(askedAt(wire.calls, '/reads/current-availability')).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );
});
