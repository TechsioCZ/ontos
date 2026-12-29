/**
 * The Guest-to-Retail Cart transfer (E29 #1934): which content moves, who decides, and what is observable.
 *
 * Signing in grants no authority to either Cart and merges nothing. A populated Guest Cart moves into a missing or
 * empty Retail Cart on its own once the target owners accept it; when both Carts are populated the customer chooses
 * one content and nothing is merged. The target write and the CLOSED source are one observable effect of one Action
 * invocation, or neither happens. These are the pure decisions; the effect itself is the owner service's.
 */
import { Schema } from 'effect';
import { CartRefSchema } from '../resources/cart.ts';
import { CartChangeAuthoritySchema } from './cart-evaluation.ts';
import { CartPreWriteBaseSchema, CartScopeSchema } from './cart-scope.ts';
import type { CartScope } from './cart-scope.ts';

const RevisionSchema = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }));
export const CartVersionRefSchema = Schema.Struct({ cartRef: CartRefSchema, revision: RevisionSchema });
export type CartVersionRef = typeof CartVersionRefSchema.Type;

/** The customer's choice when both Carts hold content: keep the Retail content, or replace it with the Guest content. */
export const CartTransferChoiceSchema = Schema.Literals(['KEEP_RETAIL', 'USE_GUEST']);
export type CartTransferChoice = typeof CartTransferChoiceSchema.Type;

/**
 * What the transfer is asked to do. Each side states its own purchasing context and the exact revision (or absence)
 * it was judged on; the Guest side is proven by its continuity, the Retail side by its Principal and profile binding.
 * Nothing of the Guest side is accepted as authority of the Retail side.
 */
export const CartTransferPayloadSchema = Schema.Struct({
  choice: Schema.optionalKey(CartTransferChoiceSchema),
  source: CartChangeAuthoritySchema,
  target: CartChangeAuthoritySchema,
});
export type CartTransferPayload = typeof CartTransferPayloadSchema.Type;

export const CartTransferResultSchema = Schema.Union([
  Schema.Struct({
    closedSource: CartVersionRefSchema,
    outcome: Schema.Literal('TRANSFERRED'),
    target: CartVersionRefSchema,
  }),
  Schema.Struct({
    outcome: Schema.Literal('CHOICE_REQUIRED'),
    source: CartVersionRefSchema,
    target: CartVersionRefSchema,
  }),
  Schema.Struct({ outcome: Schema.Literal('KEPT_TARGET'), target: CartVersionRefSchema }),
  Schema.Struct({ outcome: Schema.Literal('NOTHING_TO_TRANSFER') }),
]);
export type CartTransferResult = typeof CartTransferResultSchema.Type;

/** The one OPEN Cart a side of the transfer holds, or its absence; only what the decision needs. */
export type CartTransferSide =
  | { readonly state: 'ABSENT' }
  | { readonly occurrenceCount: number; readonly state: 'OPEN'; readonly version: CartVersionRef };

export type CartTransferDecision =
  | { readonly kind: 'CHOICE_REQUIRED' }
  | { readonly kind: 'KEEP_TARGET' }
  | { readonly kind: 'NOTHING_TO_TRANSFER' }
  | { readonly into: 'EMPTY_TARGET' | 'NEW_TARGET' | 'REPLACED_TARGET'; readonly kind: 'TRANSFER' };

const populated = (side: CartTransferSide) => side.state === 'OPEN' && side.occurrenceCount > 0;

/**
 * Decides the transfer from the two sides and the customer's choice. An empty or missing Guest Cart transfers nothing
 * and never replaces a populated Retail Cart. A populated target is replaced only by an explicit `USE_GUEST`, and a
 * choice that was not needed is ignored: with a missing or empty target the Guest content moves on its own.
 */
export const decideCartTransfer = (input: {
  readonly choice?: CartTransferChoice | undefined;
  readonly source: CartTransferSide;
  readonly target: CartTransferSide;
}): CartTransferDecision => {
  if (!populated(input.source)) {
    return { kind: 'NOTHING_TO_TRANSFER' };
  }
  if (input.target.state === 'ABSENT') {
    return { into: 'NEW_TARGET', kind: 'TRANSFER' };
  }
  if (!populated(input.target)) {
    return { into: 'EMPTY_TARGET', kind: 'TRANSFER' };
  }
  if (input.choice === undefined) {
    return { kind: 'CHOICE_REQUIRED' };
  }
  return input.choice === 'KEEP_RETAIL' ? { kind: 'KEEP_TARGET' } : { into: 'REPLACED_TARGET', kind: 'TRANSFER' };
};

export const CartTransferScopeRefusalSchema = Schema.Literals([
  'CHANNEL_DIFFERS',
  'HOLDER_KINDS',
  'MARKET_DIFFERS',
  'SELLER_DIFFERS',
  'STOREFRONT_DIFFERS',
  'TENANT_DIFFERS',
]);
export type CartTransferScopeRefusal = typeof CartTransferScopeRefusalSchema.Type;

/**
 * A transfer moves intent inside one commercial scope only: the same Tenant, Selling Legal Entity, Channel,
 * Storefront and Commerce Market, from a Guest holder to a Retail Principal. Any other change of a stable dimension
 * is a different Cart Scope and is never transferred automatically (#1930).
 */
export const cartTransferScopeRefusal = (
  source: CartScope,
  target: CartScope,
): CartTransferScopeRefusal | undefined => {
  if (source.tenantId !== target.tenantId) {
    return 'TENANT_DIFFERS';
  }
  if (source.sellingLegalEntityId !== target.sellingLegalEntityId) {
    return 'SELLER_DIFFERS';
  }
  if (source.storefrontId.toLowerCase() !== target.storefrontId.toLowerCase()) {
    return 'STOREFRONT_DIFFERS';
  }
  if (source.marketId.toLowerCase() !== target.marketId.toLowerCase()) {
    return 'MARKET_DIFFERS';
  }
  if (source.channelId !== target.channelId) {
    return 'CHANNEL_DIFFERS';
  }
  return source.holder.kind === 'GUEST' &&
    target.holder.kind === 'PRINCIPAL' &&
    target.holder.purchasingSubject.kind === 'RETAIL_PROFILE'
    ? undefined
    : 'HOLDER_KINDS';
};

/**
 * The exact candidate a purchasing context is verified against for one side of a transfer: that side's scope and base
 * and the other side's base with the choice, so a context issued for one transfer authorizes no other.
 */
export const CartTransferCandidateMaterialSchema = Schema.Struct({
  base: CartPreWriteBaseSchema,
  choice: Schema.optionalKey(CartTransferChoiceSchema),
  counterpart: CartPreWriteBaseSchema,
  scope: CartScopeSchema,
  side: Schema.Literals(['SOURCE', 'TARGET']),
  version: Schema.Literal('cart-transfer-candidate.v1'),
});
export type CartTransferCandidateMaterial = typeof CartTransferCandidateMaterialSchema.Type;
export const encodeCartTransferCandidateMaterial = Schema.encodeEffect(
  Schema.fromJsonString(CartTransferCandidateMaterialSchema),
);

/** The two sides of a transfer as every owner states them: the scope and revision each was judged on, nothing else. */
export interface CartTransferSides {
  readonly choice?: CartTransferChoice | undefined;
  readonly source: { readonly base: typeof CartPreWriteBaseSchema.Type; readonly scope: CartScope };
  readonly target: { readonly base: typeof CartPreWriteBaseSchema.Type; readonly scope: CartScope };
}

/**
 * The candidate one side of a transfer is verified against: that side's scope and base, the other side's base and the
 * choice. The same material is built by the edge, the verification and the Action, so all three name one transfer.
 */
export const cartTransferSideMaterialOf = (
  sides: CartTransferSides,
  side: 'SOURCE' | 'TARGET',
): CartTransferCandidateMaterial => {
  const [own, other] = side === 'SOURCE' ? [sides.source, sides.target] : [sides.target, sides.source];
  const material = {
    base: own.base,
    counterpart: other.base,
    scope: own.scope,
    side,
    version: 'cart-transfer-candidate.v1',
  } as const;
  return sides.choice === undefined ? material : { ...material, choice: sides.choice };
};

const scopeRefusalReasons = {
  CHANNEL_DIFFERS: 'A transfer stays inside one Channel',
  HOLDER_KINDS: 'A transfer moves a Guest Cart into a Retail Cart',
  MARKET_DIFFERS: 'A transfer stays inside one Commerce Market',
  SELLER_DIFFERS: 'A transfer stays inside one Selling Legal Entity',
  STOREFRONT_DIFFERS: 'A transfer stays inside one Storefront',
  TENANT_DIFFERS: 'A transfer stays inside one Tenant',
} as const satisfies Record<CartTransferScopeRefusal, string>;

/** The fixed safe words of a refused transfer scope; they name the dimension and never a value of either Cart. */
export const cartTransferScopeRefusalReason = (refusal: CartTransferScopeRefusal): string =>
  scopeRefusalReasons[refusal];
