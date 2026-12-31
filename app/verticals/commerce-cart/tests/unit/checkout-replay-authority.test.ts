import { candidateDigestOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import { CheckoutPayloadSchema } from '@app/commerce-cart-contracts/domain/checkout';
import type { CheckoutPayload } from '@app/commerce-cart-contracts/domain/checkout';
import type { OperationalScope, OwnerAuthorizationInput } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  cartOwnerAuthorityPlan,
  checkoutOwnerFacts,
  recordedForHolder,
  verifyCheckoutReplay,
} from '../../src/policies/cart-draft-authority.policy.ts';
import { sealCartCandidateReceipt } from '../../src/services/cart-candidate-receipt.ts';
import type { CartCandidateAnswers } from '../../src/services/cart-candidate-receipt.ts';
import { checkoutMaterial } from '../../src/services/checkout-authority.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E33 #2153, #2113: Core answers a saved Checkout reply without running the handler, so the Cart owner rule is the only
 * place the replay is judged. It verifies the Checkout authority again on the fresh proofs of the retry, never releases a
 * saved reply on the read right alone, and binds it to the very Cart and holder the step named.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-0000000000a1';
const storefrontId = '70000000-0000-4000-8000-000000000001';
const cartId = '99999999-9999-4999-8999-999999999999';
const reviewId = '88888888-8888-4888-8888-888888888888';
const contextRef = `ccc:purchase:${'c'.repeat(24)}`;
const keyBytes = new Uint8Array(32).fill(7);
const key = Redacted.make(keyBytes);
const binding = { sellingLegalEntityId: legalEntityId, storefrontId, tenantId };

const operational = {
  authContextRef: 'checkout-replay-test',
  authMethod: 'session',
  correlationId: 'checkout-replay-test',
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: storefrontId,
} satisfies OperationalScope;

const decodePayload = Schema.decodeUnknownSync(CheckoutPayloadSchema);
const withoutReceipt = (intent: CheckoutPayload['intent']): CheckoutPayload =>
  decodePayload({
    cartId,
    contextRef,
    intent,
    presentedRevision: 3,
    scope: {
      channelId: 'B2C',
      holder: {
        kind: 'PRINCIPAL',
        principalId,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
      },
      marketId: '60000000-0000-4000-8000-000000000001',
      sellingLegalEntityId: legalEntityId,
      storefrontId,
      tenantId,
    },
  });
const payloadOf = (intent: CheckoutPayload['intent'], receipt?: string): CheckoutPayload =>
  receipt === undefined ? withoutReceipt(intent) : { ...withoutReceipt(intent), candidateReceipt: receipt };

const reviewIntent: CheckoutPayload['intent'] = {
  choices: {
    contact: { email: 'buyer@example.test', name: 'Jana Nováková', phone: '+420 777 000 111' },
    invoice: {
      addressLine1: 'Dlouhá 1',
      city: 'Praha',
      countryCode: 'CZ',
      postalCode: '110 00',
      recipientName: 'Jana Nováková',
    },
  },
  kind: 'REVIEW',
};

/** A fresh READ receipt the Cart sealed for the exact presented revision, with the Checkout authority it proved. */
const freshReceipt = (answers: CartCandidateAnswers) =>
  Effect.gen(function* seal() {
    const digest = yield* candidateDigestOf(checkoutMaterial(payloadOf({ kind: 'READ' })));
    const { candidateReceipt } = yield* sealCartCandidateReceipt(key, binding, {
      answers,
      contextRef,
      digest,
      operation: 'READ',
    });
    return candidateReceipt;
  });

const ownCart = [{ creatorPrincipalId: principalId, guestSessionRef: null }] as const;

const replayInput = (payload: CheckoutPayload, scope: OperationalScope = operational): OwnerAuthorizationInput => ({
  capabilityKey: 'commerce.cart.checkout.run',
  operation: 'action',
  operationAt: DateTime.makeUnsafe('2026-12-26T10:00:00.000Z'),
  operationKey: 'commerce.cart.checkout',
  ownerFacts: checkoutOwnerFacts(payload),
  owningModuleKey: 'commerce.cart',
  scope,
  targets: [],
});
/** What the replay check decides before it reads the stored Cart holder. */
const replay = (payload: CheckoutPayload, scope: OperationalScope = operational) =>
  verifyCheckoutReplay(replayInput(payload, scope)).pipe(Effect.map((verdict) => verdict.kind));

const receiptKeyLive = Layer.mergeAll(
  NodeCrypto.layer,
  Layer.succeed(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({ ONTOS_CART_CANDIDATE_RECEIPT_KEY: Buffer.from(keyBytes).toString('base64') }),
  ),
);

it('states no customer choice in the owner facts of a Checkout step', () => {
  const facts = checkoutOwnerFacts(payloadOf(reviewIntent));
  const text = Object.values(facts).join('\n');
  for (const personal of ['buyer@example.test', 'Nováková', '777 000 111', 'Dlouhá']) {
    expect(text).not.toContain(personal);
  }
  expect(text).toContain(cartId);
});

const planInput = (scope: OperationalScope): OwnerAuthorizationInput => ({
  capabilityKey: 'commerce.cart.checkout.run',
  operation: 'action',
  operationAt: DateTime.makeUnsafe('2026-12-26T10:00:00.000Z'),
  operationKey: 'commerce.cart.checkout',
  owningModuleKey: 'commerce.cart',
  scope,
  targets: [],
});

it('lets a Checkout step run only in a selected company, like every customer change', () => {
  const { legalEntityId: _legalEntityId, ...tenantOnly } = operational;
  expect(cartOwnerAuthorityPlan(planInput(operational))).toStrictEqual({ kind: 'allowed' });
  expect(cartOwnerAuthorityPlan(planInput(tenantOnly))).toStrictEqual({ kind: 'denied' });
});

it.layer(receiptKeyLive)((suite) => {
  suite.effect('replays a saved review only to a caller who may still prepare it, never on the read right alone', () =>
    Effect.gen(function* readRightAlone() {
      const prepare = yield* freshReceipt({ catalog: [], checkoutAuthority: 'PREPARE', disclosure: 'CONTENT' });
      const readOnly = yield* freshReceipt({ catalog: [], checkoutAuthority: 'READ', disclosure: 'CONTENT' });
      const acknowledgement = yield* freshReceipt({
        catalog: [],
        checkoutAuthority: 'SUBMIT',
        disclosure: 'ACKNOWLEDGEMENT_ONLY',
      });
      expect(yield* replay(payloadOf(reviewIntent, prepare))).toBe('verified');
      expect(yield* replay(payloadOf(reviewIntent, readOnly))).toBe('denied');
      // a saved READ reply may hold the stored choices too: the read right alone never releases it
      expect(yield* replay(payloadOf({ kind: 'READ' }, readOnly))).toBe('denied');
      expect(yield* replay(payloadOf(reviewIntent, acknowledgement))).toBe('denied');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('releases the result of a submission only while the submit right still holds', () =>
    Effect.gen(function* submitRight() {
      const submit = yield* freshReceipt({ catalog: [], checkoutAuthority: 'SUBMIT', disclosure: 'CONTENT' });
      const prepare = yield* freshReceipt({ catalog: [], checkoutAuthority: 'PREPARE', disclosure: 'CONTENT' });
      expect(yield* replay(payloadOf({ kind: 'SUBMIT', reviewId }, submit))).toBe('verified');
      expect(yield* replay(payloadOf({ kind: 'RECOVER', reviewId }, submit))).toBe('verified');
      expect(yield* replay(payloadOf({ kind: 'SUBMIT', reviewId }, prepare))).toBe('denied');
      expect(yield* replay(payloadOf({ kind: 'RECOVER', reviewId }, prepare))).toBe('denied');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('binds the replay to the very Cart and holder the step named, whether OPEN or CLOSED', () =>
    Effect.gen(function* holderBinding() {
      const submit = yield* freshReceipt({ catalog: [], checkoutAuthority: 'SUBMIT', disclosure: 'CONTENT' });
      const payload = payloadOf({ kind: 'SUBMIT', reviewId }, submit);
      const verdict = yield* verifyCheckoutReplay(replayInput(payload));
      expect(verdict).toMatchObject({ kind: 'verified', payload: { cartId } });
      const { holder } = payload.scope;
      expect(recordedForHolder(holder, ownCart)).toBe(true);
      expect(recordedForHolder(holder, [])).toBe(false);
      expect(recordedForHolder(holder, [...ownCart, ...ownCart])).toBe(false);
      expect(
        recordedForHolder(holder, [
          { creatorPrincipalId: '20000000-0000-4000-8000-0000000000b2', guestSessionRef: null },
        ]),
      ).toBe(false);
      expect(recordedForHolder(holder, [{ creatorPrincipalId: null, guestSessionRef: 'session' }])).toBe(false);
      const guest = {
        continuity: { guestEvidenceRef: 'evidence', guestSessionRef: 'session' },
        kind: 'GUEST',
      } as const;
      expect(recordedForHolder(guest, [{ creatorPrincipalId: null, guestSessionRef: 'session' }])).toBe(true);
      expect(recordedForHolder(guest, [{ creatorPrincipalId: null, guestSessionRef: 'another-session' }])).toBe(false);
      // another Storefront or another Principal is refused before any owner is asked
      expect(
        yield* replay(payload, { ...operational, trustedStorefrontId: '70000000-0000-4000-8000-000000000002' }),
      ).toBe('denied');
      expect(yield* replay(payload, { ...operational, principalId: '20000000-0000-4000-8000-0000000000b2' })).toBe(
        'denied',
      );
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('answers unavailable, never a reply, when the fresh proof cannot be opened', () =>
    Effect.gen(function* unopenable() {
      const forged = `cart:candidate-receipt:${'A'.repeat(8)}.${'B'.repeat(43)}`;
      expect(yield* replay(payloadOf({ kind: 'SUBMIT', reviewId }, forged))).toBe('unavailable');
      expect(yield* replay(payloadOf({ kind: 'SUBMIT', reviewId }))).toBe('unavailable');
    }),
  );
});

it.effect('refuses a replay whose owner facts are missing or altered', () =>
  Effect.gen(function* missingFacts() {
    const input: OwnerAuthorizationInput = {
      capabilityKey: 'commerce.cart.checkout.run',
      operation: 'action',
      operationAt: DateTime.makeUnsafe('2026-12-26T10:00:00.000Z'),
      operationKey: 'commerce.cart.checkout',
      ownerFacts: { 'commerce.cart.candidate.scopeKey': 'x', 'commerce.cart.checkout.proof': '{"not":"a payload"}' },
      owningModuleKey: 'commerce.cart',
      scope: operational,
      targets: [],
    };
    expect((yield* verifyCheckoutReplay(input)).kind).toBe('denied');
    expect((yield* verifyCheckoutReplay({ ...input, ownerFacts: {} })).kind).toBe('denied');
  }),
);
