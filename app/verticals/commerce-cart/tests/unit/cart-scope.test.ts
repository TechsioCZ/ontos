import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { CartSelectionIdSchema } from '@app/commerce-cart-contracts/resources/cart';
import {
  CartAdditionSchema,
  CartScopeSchema,
  addCartQuantityAmounts,
  cartInactivityClassOfScopeKey,
  cartScopeKey,
  matchCartAddition,
} from '@app/commerce-cart-contracts/domain/cart-scope';
import { CartDraftSchema } from '@app/commerce-cart-contracts/domain/cart-draft';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const tenantId = '10000000-0000-4000-8000-000000000001';
const sle = '30000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-000000000001';
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const selection = (variant: string) => ({
  productRef: ref('commerce.catalog.product', '55555555-5555-4555-8555-555555555555'),
  variantRef: ref('commerce.catalog.variant', variant),
});
const unit = (id: string) => ref('commerce.catalog.product-unit', id);
const scope = (overrides: Partial<typeof CartScopeSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(CartScopeSchema)({
    channelId: 'B2C',
    holder: {
      kind: 'PRINCIPAL',
      principalId,
      purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
    },
    marketId: '60000000-0000-4000-8000-000000000001',
    sellingLegalEntityId: sle,
    storefrontId: '70000000-0000-4000-8000-000000000001',
    tenantId,
    ...overrides,
  });

it('keys a Cart Scope by every stable dimension and by nothing else', () => {
  const base = scope();
  expect(cartScopeKey(base)).toBe(cartScopeKey(scope()));
  const different = [
    scope({ channelId: 'B2B' }),
    scope({ marketId: '60000000-0000-4000-8000-000000000002' }),
    scope({ storefrontId: '70000000-0000-4000-8000-000000000002' }),
    scope({ sellingLegalEntityId: '30000000-0000-4000-8000-000000000002' }),
    scope({ tenantId: '10000000-0000-4000-8000-000000000002' }),
    scope({
      holder: {
        kind: 'PRINCIPAL',
        principalId: '20000000-0000-4000-8000-000000000002',
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
      },
    }),
    scope({
      holder: {
        kind: 'PRINCIPAL',
        principalId,
        purchasingSubject: { counterpartyResourceId: 'profile-1', kind: 'COUNTERPARTY' },
      },
    }),
    scope({ holder: { continuity: { guestEvidenceRef: 'e', guestSessionRef: 'g' }, kind: 'GUEST' } }),
  ].map(cartScopeKey);
  expect(new Set([cartScopeKey(base), ...different]).size).toBe(different.length + 1);
});

const guest = (guestEvidenceRef: string, guestSessionRef = 'session-1') =>
  scope({ holder: { continuity: { guestEvidenceRef, guestSessionRef }, kind: 'GUEST' } });

it('writes UUID dimensions case-insensitively into one canonical key', () => {
  const lower = scope();
  const upper = scope({
    marketId: '60000000-0000-4000-8000-000000000001'.toUpperCase(),
    storefrontId: '70000000-0000-4000-8000-000000000001'.toUpperCase(),
  });
  expect(cartScopeKey(upper)).toBe(cartScopeKey(lower));
});

it('does not let the Guest evidence reference, which rotates, change the Guest scope', () => {
  expect(cartScopeKey(guest('evidence-1'))).toBe(cartScopeKey(guest('evidence-2')));
  expect(cartScopeKey(guest('evidence-1'))).not.toBe(cartScopeKey(guest('evidence-1', 'session-2')));
});

it('adds decimal quantities exactly', () => {
  expect(addCartQuantityAmounts('1.5', '1')).toBe('2.5');
  expect(addCartQuantityAmounts('1.50', '1.50')).toBe('3');
  expect(addCartQuantityAmounts('0.1', '0.2')).toBe('0.3');
  expect(addCartQuantityAmounts('999999999999999999999.9', '0.1')).toBe('1000000000000000000000');
  expect(addCartQuantityAmounts('2', '3')).toBe('5');
  expect(addCartQuantityAmounts('0.001', '0.009')).toBe('0.01');
});

const decodeSelection = Schema.decodeUnknownSync(CatalogSelectionSchema);
const decodeUnit = Schema.decodeUnknownSync(ProductUnitRefSchema);
const decodeSelectionId = Schema.decodeUnknownSync(CartSelectionIdSchema);
const decodeAddition = Schema.decodeUnknownSync(CartAdditionSchema);
const held = (
  selectionId: string,
  variant: string,
  amount: string,
  unitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
) => ({
  quantity: { amount, unitRef: decodeUnit(unit(unitId)) },
  selection: decodeSelection(selection(variant)),
  selectionId: decodeSelectionId(selectionId),
});
const addition = (
  variant: string,
  amount: string,
  intent?: 'INDEPENDENT' | 'MERGE',
  unitId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
) =>
  decodeAddition(
    intent === undefined
      ? { quantity: { amount, unitRef: unit(unitId) }, selection: selection(variant) }
      : { intent, quantity: { amount, unitRef: unit(unitId) }, selection: selection(variant) },
  );
const s1 = '92000000-0000-4000-8000-000000000001';
const s2 = '92000000-0000-4000-8000-000000000002';
const v1 = '66666666-6666-4666-8666-666666666661';
const v2 = '66666666-6666-4666-8666-666666666662';

it('merges only one unambiguous match of the same selection and unit', () => {
  const one = [held(s1, v1, '2')];
  expect(matchCartAddition(one, addition(v1, '1'))).toEqual({ kind: 'MERGE', resultingAmount: '3', selectionId: s1 });
  expect(matchCartAddition(one, addition(v2, '1'))).toEqual({ kind: 'NEW' });
  expect(matchCartAddition(one, addition(v1, '1', 'MERGE', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'))).toEqual({
    kind: 'NEW',
  });
  expect(matchCartAddition(one, addition(v1, '1', 'INDEPENDENT'))).toEqual({ kind: 'NEW' });
  expect(matchCartAddition([], addition(v1, '1'))).toEqual({ kind: 'NEW' });
});

it('never merges into one of several equal independent occurrences', () => {
  const two = [held(s1, v1, '2'), held(s2, v1, '2')];
  expect(matchCartAddition(two, addition(v1, '1'))).toEqual({ kind: 'NEW' });
});

const draftBase = {
  cartRef: {
    moduleId: 'commerce.cart',
    resourceId: '90000000-0000-4000-8000-000000000001',
    resourceType: 'commerce.cart.cart',
    tenantId,
  },
  createdAt: '2026-12-01T00:00:00.000Z',
  entries: [],
  intendedContext: { legalEntityId: sle, verification: 'UNVERIFIED_PREPARATION' },
  legalEntityId: sle,
  recordedAt: '2026-12-01T00:00:00.000Z',
  revisionRef: {
    resourceRef: {
      moduleId: 'commerce.cart',
      resourceId: '90000000-0000-4000-8000-000000000001',
      resourceType: 'commerce.cart.cart',
      tenantId,
    },
    revision: 1,
    revisionId: '91000000-0000-4000-8000-000000000001',
  },
  status: 'OPEN',
};

it('holds a Cart Draft by exactly one Principal or one Guest continuity, never by a synthetic Principal', () => {
  const decode = Schema.decodeUnknownSync(CartDraftSchema);
  expect(decode({ ...draftBase, preparationPrincipalId: principalId }).preparationPrincipalId).toBe(principalId);
  const guestCart = decode({ ...draftBase, guestHolder: { guestEvidenceRef: 'e', guestSessionRef: 'g' } });
  expect(guestCart.preparationPrincipalId).toBeUndefined();
  expect(() => decode(draftBase)).toThrow();
  expect(() =>
    decode({
      ...draftBase,
      guestHolder: { guestEvidenceRef: 'e', guestSessionRef: 'g' },
      preparationPrincipalId: principalId,
    }),
  ).toThrow();
});

it('keeps a decimal requested quantity exact in a Cart Draft entry', () => {
  const decode = Schema.decodeUnknownSync(CartDraftSchema);
  const entry = {
    originRevisionId: '91000000-0000-4000-8000-000000000001',
    quantity: { amount: '1.5', unitRef: unit('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') },
    selection: selection(v1),
    selectionId: '92000000-0000-4000-8000-000000000001',
    sourceActionInvocationId: '93000000-0000-4000-8000-000000000001',
  };
  const cart = decode({ ...draftBase, entries: [entry], guestHolder: { guestEvidenceRef: 'e', guestSessionRef: 'g' } });
  expect(cart.entries[0]?.quantity.amount).toBe('1.5');
});

it('reads the inactivity class of a stored Cart Scope key and falls back to Retail for anything it cannot decode', () => {
  expect(cartInactivityClassOfScopeKey(cartScopeKey(scope()))).toBe('RETAIL');
  expect(
    cartInactivityClassOfScopeKey(
      cartScopeKey(
        scope({
          holder: {
            kind: 'PRINCIPAL',
            principalId,
            purchasingSubject: { counterpartyResourceId: 'counterparty-1', kind: 'COUNTERPARTY' },
          },
        }),
      ),
    ),
  ).toBe('COUNTERPARTY');
  expect(
    cartInactivityClassOfScopeKey(
      cartScopeKey(
        scope({
          holder: { continuity: { guestEvidenceRef: 'evidence', guestSessionRef: 'session-1' }, kind: 'GUEST' },
        }),
      ),
    ),
  ).toBe('GUEST');
  expect(cartInactivityClassOfScopeKey(null)).toBe('RETAIL');
  expect(cartInactivityClassOfScopeKey('99:truncated')).toBe('RETAIL');
  expect(cartInactivityClassOfScopeKey('x:y')).toBe('RETAIL');
});

/*
 * E29 #1925, #1930: the identity of a Cart is its Cart Scope and nothing the customer sees or the clock says. Language,
 * currency, operation time and prices have no place in the scope: offered beside one, they are dropped on decoding.
 */
interface ScopeExtras {
  readonly currencyCode?: string;
  readonly locale?: string;
  readonly observedAt?: number;
  readonly price?: string | { readonly amount: string; readonly currencyCode: string };
}
const scopeWithExtras = (extra: ScopeExtras = {}) =>
  Schema.decodeUnknownSync(CartScopeSchema)({
    channelId: 'B2B',
    holder: {
      kind: 'PRINCIPAL',
      principalId: '20000000-0000-4000-8000-000000000001',
      purchasingSubject: { counterpartyResourceId: 'counterparty-1', kind: 'COUNTERPARTY' },
    },
    marketId: '60000000-0000-4000-8000-000000000001',
    sellingLegalEntityId: '30000000-0000-4000-8000-000000000001',
    storefrontId: '70000000-0000-4000-8000-000000000001',
    tenantId,
    ...extra,
  });

it('does not let the language, the currency, the operation time or a price change which Cart a customer holds (#1925, #1930)', () => {
  const plain = scopeWithExtras();
  const offered = [
    scopeWithExtras({ locale: 'de-DE' }),
    scopeWithExtras({ currencyCode: 'EUR' }),
    scopeWithExtras({ observedAt: 1_924_992_000_000 }),
    scopeWithExtras({ price: { amount: '999', currencyCode: 'CZK' } }),
    scopeWithExtras({ currencyCode: 'USD', locale: 'en-GB', observedAt: 1_577_836_800_000, price: '1' }),
  ];
  for (const offeredScope of offered) {
    expect(offeredScope).toEqual(plain);
    expect(cartScopeKey(offeredScope)).toBe(cartScopeKey(plain));
  }
  expect(Object.keys(plain).toSorted()).toEqual([
    'channelId',
    'holder',
    'marketId',
    'sellingLegalEntityId',
    'storefrontId',
    'tenantId',
  ]);
});
