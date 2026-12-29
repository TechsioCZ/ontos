import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import {
  AddCartItemPayloadSchema,
  ChangeCartItemPayloadSchema,
  ConfirmCartPriceTermsPayloadSchema,
  RemoveCartItemPayloadSchema,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { AddCartItemPayload, ChangeCartItemPayload } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { checkoutRetryIdentityOf, retryIdentityOf } from '@app/commerce-cart-contracts/domain/cart-retry-identity';
import { CheckoutPayloadSchema } from '@app/commerce-cart-contracts/domain/checkout';
import { CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import { computeActionRequestHash } from '@app/core-runtime/actions/canonical-value-hash';
import { requestIdentityOf } from '@app/core-runtime/actions/request-identity';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

/*
 * #1973: a retry with the same Idempotency-Key must find the stored reply after the purchase-purpose context ended, a
 * new receipt was sealed or the first send moved the revision, and another intent under the same key must still
 * conflict. Core fingerprints the payload encoded through the Action's own schema, so that is what these tests hash.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-0000000000a1';
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const decodeSelection = Schema.decodeUnknownSync(CatalogSelectionSchema);
const decodeUnit = Schema.decodeUnknownSync(ProductUnitRefSchema);
const selection = (variant: string) =>
  decodeSelection({
    productRef: ref('commerce.catalog.product', '55555555-5555-4555-8555-555555555555'),
    variantRef: ref('commerce.catalog.variant', variant),
  });
const variantA = '66666666-6666-4666-8666-000000000001';
const variantB = '66666666-6666-4666-8666-000000000002';
const unit = decodeUnit(ref('commerce.catalog.product-unit', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'));
const scope = Schema.decodeUnknownSync(CartScopeSchema)({
  channelId: 'B2C',
  holder: {
    kind: 'PRINCIPAL',
    principalId,
    purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
  },
  marketId: '60000000-0000-4000-8000-000000000001',
  sellingLegalEntityId: legalEntityId,
  storefrontId: '70000000-0000-4000-8000-000000000001',
  tenantId,
});
const cartRef = {
  moduleId: 'commerce.cart',
  resourceId: '99999999-9999-4999-8999-999999999999',
  resourceType: 'commerce.cart.cart',
  tenantId,
} as const;
const occurrenceId = '88888888-8888-4888-8888-888888888888';
const contextOf = (suffix: string) => `ccc:purchase:${suffix.padEnd(24, 'x')}`;
const receiptOf = (nonce: string) => `cart:candidate-receipt:${nonce}.${'B'.repeat(43)}`;
const principal = { legalEntityId, principalId, tenantId };

/** What Core hashes: the payload encoded through the Action's schema (the handler's), projected to its request identity. */
const hashOf = <Wire extends Schema.Encoder<unknown> & { readonly ast: object }>(schema: Wire, payload: Wire['Type']) =>
  computeActionRequestHash({
    actionKey: 'commerce.cart.test',
    normalizedPayload: requestIdentityOf(schema, Schema.encodeUnknownSync(schema)(payload)),
    owningModuleKey: 'commerce.cart',
    principal,
    schemaVersion: '1',
    target: {},
  });

const addition = (variant: string, amount: string) => ({
  quantity: { amount, unitRef: unit },
  selection: selection(variant),
});
const addPayload = (overrides: Partial<AddCartItemPayload>) =>
  Schema.decodeUnknownSync(AddCartItemPayloadSchema)({
    additions: [{ quantity: { amount: '2', unitRef: unit }, selection: selection(variantA) }],
    base: { kind: 'NO_OPEN_CART' },
    candidateReceipt: receiptOf('first'),
    contextRef: contextOf('window-1'),
    scope,
    ...overrides,
  });
const addIdentity = retryIdentityOf(AddCartItemPayloadSchema, 'NO_OPEN_CART');

it.effect('gives an addition one fingerprint across a new context, a new receipt and a moved revision', () =>
  Effect.sync(() => {
    const first = hashOf(addIdentity, addPayload({}));
    const later = hashOf(
      addIdentity,
      addPayload({
        base: { cartRef, kind: 'OPEN_CART', revision: 4 },
        candidateReceipt: receiptOf('second'),
        contextRef: contextOf('window-2'),
      }),
    );
    expect(later).toBe(first);
    // A send with no receipt is a different request, not the same intent with less proof.
    const bare = addPayload({});
    const { candidateReceipt: _receipt, ...withoutReceipt } = bare;
    expect(hashOf(addIdentity, withoutReceipt)).not.toBe(first);
  }),
);

it.effect(
  'hands the handler the real proofs: the Action schema encodes them as sent, Core hashes only the identity',
  () =>
    Effect.gen(function* encodeRetryIdentity() {
      const sent = addPayload({ candidateReceipt: receiptOf('real') });
      const encoded = yield* Schema.encodeUnknownEffect(addIdentity)(sent);
      expect(encoded).toMatchObject({ candidateReceipt: receiptOf('real'), contextRef: contextOf('window-1') });
      expect((yield* Schema.decodeUnknownEffect(addIdentity)(encoded)).candidateReceipt).toBe(receiptOf('real'));
      expect(requestIdentityOf(addIdentity, encoded)).toMatchObject({ base: { kind: 'NO_OPEN_CART' } });
      expect(JSON.stringify(requestIdentityOf(addIdentity, encoded))).not.toContain('real');
    }),
);

const guest = (evidence: string, session: string) =>
  Schema.decodeUnknownSync(CartScopeSchema)({
    ...Schema.encodeUnknownSync(CartScopeSchema)(scope),
    holder: { continuity: { guestEvidenceRef: evidence, guestSessionRef: session }, kind: 'GUEST' },
  });

it.effect(
  'gives a Guest addition one fingerprint across a new evidence reference, never across another Guest session',
  () =>
    Effect.sync(() => {
      const first = hashOf(
        addIdentity,
        addPayload({ scope: guest('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222') }),
      );
      expect(
        hashOf(
          addIdentity,
          addPayload({ scope: guest('33333333-3333-4333-8333-333333333333', '22222222-2222-4222-8222-222222222222') }),
        ),
      ).toBe(first);
      expect(
        hashOf(
          addIdentity,
          addPayload({ scope: guest('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-444444444444') }),
        ),
      ).not.toBe(first);
    }),
);

it.effect('refuses another intent under the same key: another selection, quantity, holder or amount of lines', () =>
  Effect.gen(function* compareRetryIntents() {
    const first = hashOf(addIdentity, addPayload({}));
    expect(hashOf(addIdentity, addPayload({ additions: [addition(variantB, '2')] }))).not.toBe(first);
    expect(hashOf(addIdentity, addPayload({ additions: [addition(variantA, '3')] }))).not.toBe(first);
    expect(hashOf(addIdentity, addPayload({ additions: [addition(variantA, '2'), addition(variantB, '1')] }))).not.toBe(
      first,
    );
    const other = yield* Schema.decodeUnknownEffect(CartScopeSchema)({
      ...(yield* Schema.encodeUnknownEffect(CartScopeSchema)(scope)),
      holder: {
        kind: 'PRINCIPAL',
        principalId: '20000000-0000-4000-8000-0000000000b2',
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-2' },
      },
    });
    expect(hashOf(addIdentity, addPayload({ scope: other }))).not.toBe(first);
  }),
);

it.effect('leaves the decoded payload and the wire encoding with the real proofs the Cart verifies', () =>
  Effect.gen(function* roundTripProofs() {
    const wire = yield* Schema.encodeUnknownEffect(AddCartItemPayloadSchema)(
      addPayload({ candidateReceipt: receiptOf('real') }),
    );
    expect(wire).toMatchObject({ candidateReceipt: receiptOf('real'), contextRef: contextOf('window-1') });
    const decoded = yield* Schema.decodeUnknownEffect(addIdentity)(wire);
    expect(decoded.candidateReceipt).toBe(receiptOf('real'));
    expect(decoded.contextRef).toBe(contextOf('window-1'));
    expect(decoded.base).toStrictEqual({ kind: 'NO_OPEN_CART' });
  }),
);

it.effect('fingerprints a change, a removal and a price confirmation by the Cart and the occurrence they name', () =>
  Effect.sync(() => {
    const open = (
      revision: number,
      who: {
        readonly moduleId: 'commerce.cart';
        readonly resourceId: string;
        readonly resourceType: 'commerce.cart.cart';
        readonly tenantId: string;
      } = cartRef,
    ) => ({
      cartRef: who,
      kind: 'OPEN_CART' as const,
      revision,
    });
    const proofs = (revision: number, nonce: string) => ({
      base: open(revision),
      candidateReceipt: receiptOf(nonce),
      contextRef: contextOf(nonce),
      scope,
    });
    const change = retryIdentityOf(ChangeCartItemPayloadSchema, 'OPEN_CART');
    const changed = (revision: number, nonce: string, extra: Partial<ChangeCartItemPayload> = {}) =>
      Schema.decodeUnknownSync(ChangeCartItemPayloadSchema)({
        occurrenceId,
        quantity: { amount: '5', unitRef: unit },
        ...proofs(revision, nonce),
        ...extra,
      });
    expect(hashOf(change, changed(2, 'one'))).toBe(hashOf(change, changed(3, 'two')));
    expect(hashOf(change, changed(2, 'one', { quantity: { amount: '6', unitRef: unit } }))).not.toBe(
      hashOf(change, changed(2, 'one')),
    );
    expect(
      hashOf(
        change,
        changed(2, 'one', { base: open(2, { ...cartRef, resourceId: '99999999-9999-4999-8999-999999999990' }) }),
      ),
    ).not.toBe(hashOf(change, changed(2, 'one')));
    const remove = retryIdentityOf(RemoveCartItemPayloadSchema, 'OPEN_CART');
    const removed = (revision: number, nonce: string, id = occurrenceId) =>
      Schema.decodeUnknownSync(RemoveCartItemPayloadSchema)({ occurrenceId: id, ...proofs(revision, nonce) });
    expect(hashOf(remove, removed(2, 'one'))).toBe(hashOf(remove, removed(9, 'two')));
    expect(hashOf(remove, removed(2, 'one', '88888888-8888-4888-8888-888888888880'))).not.toBe(
      hashOf(remove, removed(2, 'one')),
    );
    const confirm = retryIdentityOf(ConfirmCartPriceTermsPayloadSchema, 'OPEN_CART');
    const confirmed = (revision: number, nonce: string, termsRef = 'terms-1') =>
      Schema.decodeUnknownSync(ConfirmCartPriceTermsPayloadSchema)({ termsRef, ...proofs(revision, nonce) });
    expect(hashOf(confirm, confirmed(2, 'one'))).toBe(hashOf(confirm, confirmed(5, 'two')));
    expect(hashOf(confirm, confirmed(2, 'one', 'terms-2'))).not.toBe(hashOf(confirm, confirmed(2, 'one')));
  }),
);

const guestScope = (evidence: string, session: string) =>
  Schema.encodeUnknownSync(CartScopeSchema)(guest(evidence, session));

/*
 * E33 #2153: one Checkout submission keeps its target, content and expected revision under its key; only the proofs of
 * the moment (context, Guest evidence, receipt) may differ between its sends.
 */
it.effect(
  'gives a Checkout step one fingerprint across fresh proofs, never across another intent, revision or Cart',
  () =>
    Effect.sync(() => {
      const checkout = checkoutRetryIdentityOf(CheckoutPayloadSchema);
      const sent = (
        nonce: string,
        context: string,
        overrides: Partial<
          Pick<typeof CheckoutPayloadSchema.Encoded, 'cartId' | 'intent' | 'presentedRevision' | 'scope'>
        > = {},
      ) =>
        Schema.decodeUnknownSync(CheckoutPayloadSchema)({
          candidateReceipt: receiptOf(nonce),
          cartId: cartRef.resourceId,
          contextRef: contextOf(context),
          intent: { kind: 'SUBMIT', reviewId: occurrenceId },
          presentedRevision: 3,
          scope: Schema.encodeUnknownSync(CartScopeSchema)(scope),
          ...overrides,
        });
      const first = hashOf(checkout, sent('one', 'window-1'));
      expect(hashOf(checkout, sent('two', 'window-2'))).toBe(first);
      expect(hashOf(checkout, sent('one', 'window-1', { presentedRevision: 4 }))).not.toBe(first);
      expect(hashOf(checkout, sent('one', 'window-1', { cartId: '99999999-9999-4999-8999-999999999990' }))).not.toBe(
        first,
      );
      expect(
        hashOf(
          checkout,
          sent('one', 'window-1', { intent: { kind: 'SUBMIT', reviewId: '88888888-8888-4888-8888-888888888880' } }),
        ),
      ).not.toBe(first);
      expect(
        hashOf(checkout, sent('one', 'window-1', { intent: { kind: 'RECOVER', reviewId: occurrenceId } })),
      ).not.toBe(first);
      const session = '22222222-2222-4222-8222-222222222222';
      expect(
        hashOf(
          checkout,
          sent('one', 'window-1', { scope: guestScope('11111111-1111-4111-8111-111111111111', session) }),
        ),
      ).toBe(
        hashOf(
          checkout,
          sent('two', 'window-2', { scope: guestScope('33333333-3333-4333-8333-333333333333', session) }),
        ),
      );
      expect(
        hashOf(
          checkout,
          sent('one', 'window-1', { scope: guestScope('11111111-1111-4111-8111-111111111111', session) }),
        ),
      ).not.toBe(
        hashOf(
          checkout,
          sent('one', 'window-1', {
            scope: guestScope('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-444444444444'),
          }),
        ),
      );
    }),
);
