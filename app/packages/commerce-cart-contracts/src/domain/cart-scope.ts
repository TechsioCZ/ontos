/**
 * The published identity of a customer Cart before and while it exists (E29 #1925, #1927, #1929).
 *
 * `CartScope` is the stable combination Commerce CONTEXT names: Tenant, Selling Legal Entity, Channel,
 * Storefront, Commerce Market and either the exact Purchasing Subject with the acting Principal or the Guest
 * with verified continuity. At most one customer Cart is OPEN per scope. Locale, currency, price, quantity and
 * operation time are never part of it.
 *
 * `CartHolder` is who the Cart belongs to. A Guest is held by owner-issued continuity references, never by a
 * synthetic Principal. These schemas carry references only: every value is a claim that Customer Context (or
 * the Storefront registry) must have verified before it reaches Cart, and a Cart never treats a reference as
 * authority by itself.
 *
 * `CartPreWriteCandidate` is the exact purchase proposal that owners of Pricing, Tax, Assortment and
 * Availability evaluate before any Cart write. Its canonical material is the single value they bind to.
 */
import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { Schema } from 'effect';
import type { CartSelectionIdSchema } from '../resources/cart.ts';
import {
  CartLegalEntityIdSchema,
  CartPrincipalIdSchema,
  CartRefSchema,
  CartTenantIdSchema,
} from '../resources/cart.ts';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
export const CartProfileResourceIdSchema = reference.pipe(
  Schema.brand('CartProfileResourceId'),
  Schema.decodeTo(reference),
);
export const CartCounterpartyResourceIdSchema = reference.pipe(
  Schema.brand('CartCounterpartyResourceId'),
  Schema.decodeTo(reference),
);

export const CartStorefrontIdSchema = checkedUuid.pipe(Schema.brand('CartStorefrontId'), Schema.decodeTo(checkedUuid));
export const CartMarketIdSchema = checkedUuid.pipe(Schema.brand('CartMarketId'), Schema.decodeTo(checkedUuid));
export const CartChannelSchema = Schema.Literals(['B2C', 'B2B']);

/** The Guest continuity the Customer Context owner issued and verified; the Guest session is the stable part. */
export const CartGuestContinuitySchema = Schema.Struct({
  guestEvidenceRef: reference,
  guestSessionRef: reference,
});
export type CartGuestContinuity = typeof CartGuestContinuitySchema.Type;

/** The Purchasing Subject of a signed-in customer: a Retail Customer Profile or a Counterparty. */
export const CartPurchasingSubjectSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('RETAIL_PROFILE'), profileResourceId: CartProfileResourceIdSchema }),
  Schema.Struct({ counterpartyResourceId: CartCounterpartyResourceIdSchema, kind: Schema.Literal('COUNTERPARTY') }),
]);
export type CartPurchasingSubject = typeof CartPurchasingSubjectSchema.Type;

export const CartHolderSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('PRINCIPAL'),
    principalId: CartPrincipalIdSchema,
    purchasingSubject: CartPurchasingSubjectSchema,
  }),
  Schema.Struct({ continuity: CartGuestContinuitySchema, kind: Schema.Literal('GUEST') }),
]);
export type CartHolder = typeof CartHolderSchema.Type;

export const CartScopeSchema = Schema.Struct({
  channelId: CartChannelSchema,
  holder: CartHolderSchema,
  marketId: CartMarketIdSchema,
  sellingLegalEntityId: CartLegalEntityIdSchema,
  storefrontId: CartStorefrontIdSchema,
  tenantId: CartTenantIdSchema,
});
export type CartScope = typeof CartScopeSchema.Type;

/** Length-prefixed parts cannot collide whatever characters a reference contains. */
const encodeScopeKey = (parts: readonly string[]): string => parts.map((part) => `${part.length}:${part}`).join('|');

/**
 * The canonical identity of a Cart Scope. Equal scopes give equal keys; every dimension that makes a scope
 * different gives a different key. The Guest evidence reference rotates with verification and is therefore
 * not part of the key: the Guest session is the stable continuity.
 */
export const cartScopeKey = (scope: CartScope): string => {
  const { holder } = scope;
  const holderKey =
    holder.kind === 'GUEST'
      ? ['GUEST', holder.continuity.guestSessionRef]
      : [
          'PRINCIPAL',
          holder.principalId,
          holder.purchasingSubject.kind,
          holder.purchasingSubject.kind === 'RETAIL_PROFILE'
            ? holder.purchasingSubject.profileResourceId
            : holder.purchasingSubject.counterpartyResourceId,
        ];
  return encodeScopeKey([
    'cart-scope.v1',
    scope.tenantId,
    scope.sellingLegalEntityId,
    scope.channelId,
    scope.storefrontId.toLowerCase(),
    scope.marketId.toLowerCase(),
    ...holderKey,
  ]);
};

/**
 * The inactivity class a stored Cart Scope key names: the holder kind and purchasing subject sit at fixed positions of
 * the length-prefixed parts. A key that does not decode, and a Cart without a scope, are Retail: the longer boundary.
 */
export const cartInactivityClassOfScopeKey = (scopeKey: string | null): 'COUNTERPARTY' | 'GUEST' | 'RETAIL' => {
  const parts: string[] = [];
  let rest = scopeKey ?? '';
  while (rest.length > 0) {
    const colon = rest.indexOf(':');
    const length = colon > 0 ? Number(rest.slice(0, colon)) : Number.NaN;
    if (!Number.isSafeInteger(length) || length < 0 || rest.length < colon + 1 + length) {
      return 'RETAIL';
    }
    parts.push(rest.slice(colon + 1, colon + 1 + length));
    rest = rest.slice(colon + 1 + length + 1);
  }
  if (parts[0] !== 'cart-scope.v1') {
    return 'RETAIL';
  }
  if (parts[6] === 'GUEST') {
    return 'GUEST';
  }
  return parts[8] === 'COUNTERPARTY' ? 'COUNTERPARTY' : 'RETAIL';
};

export const CartRequestedQuantityAmountSchema = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u),
  Schema.makeFilter((value) => (/^0(?:\.0+)?$/u.test(value) ? 'Requested quantity must be positive' : undefined)),
);

/**
 * Adds two decimal quantities exactly. The result keeps the common scale without trailing fractional zeros, so
 * `1.5 + 1` is `2.5` and `1.50 + 1.50` is `3`. Binary floating point is never involved.
 */
export const addCartQuantityAmounts = (left: string, right: string): string => {
  const [leftWhole = '0', leftFraction = ''] = left.split('.');
  const [rightWhole = '0', rightFraction = ''] = right.split('.');
  const scale = Math.max(leftFraction.length, rightFraction.length);
  const scaled = (whole: string, fraction: string) => BigInt(whole + fraction.padEnd(scale, '0'));
  const sum = (scaled(leftWhole, leftFraction) + scaled(rightWhole, rightFraction)).toString().padStart(scale + 1, '0');
  const whole = sum.slice(0, sum.length - scale);
  let fraction = sum.slice(sum.length - scale);
  while (fraction.endsWith('0')) {
    fraction = fraction.slice(0, -1);
  }
  return fraction === '' ? whole : `${whole}.${fraction}`;
};

/**
 * One customer addition: an exact Catalog Selection with its requested Quantity and Unit. `MERGE` (default)
 * raises the quantity of the single held occurrence of the same selection and unit, or creates an independent
 * occurrence when no occurrence, or more than one, matches. `INDEPENDENT` always creates a new occurrence.
 */
export const CartAdditionSchema = Schema.Struct({
  intent: Schema.optionalKey(Schema.Literals(['MERGE', 'INDEPENDENT'])),
  quantity: Schema.Struct({ amount: CartRequestedQuantityAmountSchema, unitRef: ProductUnitRefSchema }),
  selection: CatalogSelectionSchema,
});
export type CartAddition = typeof CartAdditionSchema.Type;

/** What a pre-write candidate is based on: no open Cart yet, or one exact revision of the open Cart. */
export const CartPreWriteBaseSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('NO_OPEN_CART') }),
  Schema.Struct({
    cartRef: CartRefSchema,
    kind: Schema.Literal('OPEN_CART'),
    revision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 })),
  }),
]);
export type CartPreWriteBase = typeof CartPreWriteBaseSchema.Type;

export const CartPreWriteCandidateSchema = Schema.Struct({
  additions: Schema.Array(CartAdditionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  base: CartPreWriteBaseSchema,
  scope: CartScopeSchema,
});
export type CartPreWriteCandidate = typeof CartPreWriteCandidateSchema.Type;

/** The canonical, deterministic material of a candidate. Owners hash and bind this exact text. */
export const encodeCartPreWriteCandidateMaterial = Schema.encodeEffect(
  Schema.fromJsonString(CartPreWriteCandidateSchema),
);

export const CartScopedAdditionOutcomeSchema = Schema.Literals(['CREATED', 'UPDATED']);

/** A held occurrence the next addition may be matched against. */
export interface CartHeldOccurrence {
  readonly quantity: { readonly amount: string; readonly unitRef: typeof ProductUnitRefSchema.Type };
  readonly selection: typeof CatalogSelectionSchema.Type;
  readonly selectionId: typeof CartSelectionIdSchema.Type;
}

const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);
const sameUnit = Schema.toEquivalence(ProductUnitRefSchema);

/**
 * Matches an addition to the held occurrences. Exactly one occurrence with the same selection and unit is an
 * unambiguous match whose quantity grows; none, several, or an `INDEPENDENT` intent mean a new occurrence.
 */
export const matchCartAddition = (
  held: readonly CartHeldOccurrence[],
  addition: CartAddition,
):
  | { readonly kind: 'MERGE'; readonly resultingAmount: string; readonly selectionId: string }
  | { readonly kind: 'NEW' } => {
  if (addition.intent === 'INDEPENDENT') {
    return { kind: 'NEW' };
  }
  const matches = held.filter(
    ({ quantity, selection }) =>
      sameSelection(selection, addition.selection) && sameUnit(quantity.unitRef, addition.quantity.unitRef),
  );
  const [match] = matches;
  return match === undefined || matches.length !== 1
    ? { kind: 'NEW' }
    : {
        kind: 'MERGE',
        resultingAmount: addCartQuantityAmounts(match.quantity.amount, addition.quantity.amount),
        selectionId: match.selectionId,
      };
};
