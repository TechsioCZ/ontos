import { CartChoicesSchema } from './cart-choices.ts';
import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { Schema } from 'effect';
import {
  CartActionInvocationIdSchema,
  CartRefSchema,
  CartLegalEntityIdSchema,
  CartPrincipalIdSchema,
  CartRevisionIdSchema,
  CartSelectionIdSchema,
  CartTenantIdSchema,
} from '../resources/cart.ts';
import { CartQuantityPreparationSchema } from './cart-evaluation.ts';
import { CartGuestContinuitySchema, CartRequestedQuantityAmountSchema } from './cart-scope.ts';

export const CartIdentitySchema = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
export const CartRevisionNumberSchema = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }));
const CartPopulationGenerationSchema = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)$/u));
export const CartRevisionRefSchema = Schema.Struct({
  resourceRef: CartRefSchema,
  revision: CartRevisionNumberSchema,
  revisionId: CartRevisionIdSchema,
});
export const CartRequestedQuantitySchema = Schema.Struct({
  amount: CartRequestedQuantityAmountSchema,
  unitRef: ProductUnitRefSchema,
});
export const CartDraftAddEntrySchema = Schema.Struct({
  kind: Schema.Literal('ADD'),
  quantity: CartRequestedQuantitySchema,
  selection: CatalogSelectionSchema,
}).check(
  Schema.makeFilter(({ quantity, selection }) =>
    quantity.unitRef.tenantId === selection.productRef.tenantId
      ? undefined
      : 'Quantity and Selection Tenant must match',
  ),
);
export const CartDraftRetainEntrySchema = Schema.Struct({
  kind: Schema.Literal('RETAIN'),
  selectionId: CartSelectionIdSchema,
});
export const CartDraftEntryInstructionSchema = Schema.Union([CartDraftAddEntrySchema, CartDraftRetainEntrySchema]);
export const CartHeldSelectionSchema = Schema.Struct({
  /** Present for a Principal-held Cart; a Guest-held Cart records no Principal for its entries. */
  createdByPrincipalId: Schema.optionalKey(CartPrincipalIdSchema),
  originRevisionId: CartRevisionIdSchema,
  /** The Catalog preparation of this occurrence: requested and resulting quantity with the owner rule (#1949). */
  preparation: Schema.optionalKey(CartQuantityPreparationSchema),
  quantity: CartRequestedQuantitySchema,
  selection: CatalogSelectionSchema,
  selectionId: CartSelectionIdSchema,
  sourceActionInvocationId: CartActionInvocationIdSchema,
});
export const CartDraftSchema = Schema.Struct({
  cartRef: CartRefSchema,
  /** The explicit Voucher and Payment Term choices held on this revision (#1957, #1960); absent when none are held. */
  choices: Schema.optionalKey(CartChoicesSchema),
  createdAt: Schema.DateTimeUtcFromString,
  entries: Schema.Array(CartHeldSelectionSchema),
  /** The verified Guest continuity of a Guest-held Cart. Exactly one of this and `preparationPrincipalId` is set. */
  guestHolder: Schema.optionalKey(CartGuestContinuitySchema),
  intendedContext: Schema.Struct({
    legalEntityId: CartLegalEntityIdSchema,
    verification: Schema.Literal('UNVERIFIED_PREPARATION'),
  }),
  legalEntityId: CartLegalEntityIdSchema,
  preparationPrincipalId: Schema.optionalKey(CartPrincipalIdSchema),
  recordedAt: Schema.DateTimeUtcFromString,
  revisionRef: CartRevisionRefSchema,
  status: Schema.Literals(['OPEN', 'CLOSED']),
}).check(
  Schema.makeFilter((draft) => {
    if (
      draft.intendedContext.legalEntityId !== draft.legalEntityId ||
      draft.revisionRef.resourceRef.resourceId !== draft.cartRef.resourceId ||
      draft.revisionRef.resourceRef.tenantId !== draft.cartRef.tenantId
    ) {
      return 'Cart identity and intended Legal Entity must match';
    }
    const principalHeld = draft.preparationPrincipalId !== undefined;
    if (
      principalHeld === (draft.guestHolder !== undefined) ||
      draft.entries.some(({ createdByPrincipalId }) => (createdByPrincipalId !== undefined) !== principalHeld)
    ) {
      return 'A Cart is held by exactly one Principal or one Guest continuity';
    }
    if (
      new Set(draft.entries.map(({ selectionId }) => selectionId)).size !== draft.entries.length ||
      draft.entries.some(
        ({ quantity, selection }) =>
          selection.productRef.tenantId !== draft.cartRef.tenantId ||
          quantity.unitRef.tenantId !== draft.cartRef.tenantId,
      )
    ) {
      return 'Cart entries must have distinct owner identities in the Cart Tenant';
    }
    return true;
  }),
);
export const CartDraftMutationResultSchema = Schema.Struct({
  cart: CartDraftSchema,
  populationGeneration: CartPopulationGenerationSchema,
});
export const CartPopulationAuthoritySchema = Schema.Struct({
  generation: CartPopulationGenerationSchema,
  owner: Schema.Literal('commerce.cart'),
  protocol: Schema.Literal('CART_OPEN_SELECTION_POPULATION.v1'),
  tenantId: CartTenantIdSchema,
});
export class CartDraftRejected extends Schema.TaggedError<CartDraftRejected>()('CartDraftRejected', {
  code: Schema.Literals([
    'cart_authority_unavailable',
    'cart_population_unavailable',
    'cart_not_found',
    'cart_permission_denied',
    'cart_revision_conflict',
    'cart_closed',
    'cart_entry_invalid',
    'cart_input_invalid',
  ]),
  reason: Schema.String,
}) {}
export type CartDraft = typeof CartDraftSchema.Type;
export type CartHeldSelection = typeof CartHeldSelectionSchema.Type;
export type CartDraftEntryInstruction = typeof CartDraftEntryInstructionSchema.Type;
