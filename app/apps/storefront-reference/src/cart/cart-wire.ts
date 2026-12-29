import { StorefrontSelectorSchema } from '@app/commerce-storefront-api-contracts/retail-address';
import { Schema } from 'effect';

/*
 * What the application's own backend answers a browser for the Cart routes: the Storefront API's declared answers, as the
 * backend relays them (`src/bff/cart-bff.ts`), with the Guest reference removed. They are the contract's own shapes; only
 * what this screen reads is stated here, and an answer that is not these shapes is an unusable answer.
 */
const text = Schema.String;
/** A public id: a UUID the owners issued, and nothing the screen makes up. */
const id = StorefrontSelectorSchema;

export const BlockerCodeSchema = Schema.Literals([
  'AUTHORITY',
  'AVAILABILITY',
  'CART_CLOSED',
  'CURRENCY',
  'EMPTY_CART',
  'MANDATORY_CHOICE',
  'PRICE_RECONFIRMATION',
  'PRICING',
  'PURCHASE_ELIGIBILITY',
  'QUANTITY',
  'SELECTION',
  'TAX',
]);

export const WireBlockerSchema = Schema.Struct({
  code: BlockerCodeSchema,
  lineId: Schema.optionalKey(id),
  outcome: Schema.Literals(['REJECTED', 'UNVERIFIABLE']),
});
export type WireBlocker = typeof WireBlockerSchema.Type;

export const ChangeWireSchema = Schema.Struct({
  cartId: id,
  outcome: Schema.Literals(['CONFIRMED', 'CREATED', 'EMPTIED', 'REMOVED', 'UPDATED']),
  revision: Schema.Int,
});

/** What the transfer did, as the API words it: the customer's Cart and revision when one exists, never the Guest Cart. */
export const TransferWireSchema = Schema.Struct({
  cartId: Schema.optionalKey(id),
  outcome: Schema.Literals(['CHOICE_REQUIRED', 'KEPT_TARGET', 'NOTHING_TO_TRANSFER', 'TRANSFERRED']),
  revision: Schema.optionalKey(Schema.Int),
});

export const CheckoutEntryWireSchema = Schema.Struct({
  blockers: Schema.Array(WireBlockerSchema),
  entry: Schema.Literals(['ALLOWED', 'NOT_ALLOWED']),
});

export const MeWireSchema = Schema.Union([
  Schema.Struct({ retailProfiles: Schema.Array(Schema.Struct({ profileId: id })) }),
  Schema.Struct({ counterparties: Schema.Array(Schema.Struct({ counterpartyId: id })) }),
]);

/** The part of a Problem Details answer the screen acts on: its code and, for a choice of subject, the parameter. */
export const ProblemWireSchema = Schema.Struct({
  code: text,
  parameter: Schema.optionalKey(text),
  /** The class of a refusal the owner decided (`PRODUCT_NOT_PURCHASABLE`, `QUANTITY_NORMALIZATION_REQUIRED`, `QUANTITY_NOT_PERMITTED`, `VOUCHER_BASIS_MISSING`); never an owner, id or rule. */
  refusal: Schema.optionalKey(text),
  status: Schema.Int,
});

/** The anti-forgery token the backend gives the page's script, and the cookie it sets beside it is compared with. */
export const TokenWireSchema = Schema.Struct({ token: text });

const sourceLineId = text.pipe(Schema.brand('SourceLineId'), Schema.decodeTo(text));
const repeatedLine = Schema.Union([
  Schema.Struct({ lineId: id, outcome: Schema.Literal('ADDED'), sourceLineId }),
  Schema.Struct({
    lineId: id,
    outcome: Schema.Literal('CHANGED'),
    requestedQuantity: Schema.Struct({ amount: text, unitId: id }),
    resultingQuantity: Schema.Struct({ amount: text, unitId: id }),
    sourceLineId,
  }),
  Schema.Struct({ outcome: Schema.Literal('SKIPPED'), reason: text, sourceLineId }),
]);

/** What a repeat of an Order answers: the new Cart's revision and one result per source line, or that nothing was repeated. */
export const RepeatOrderWireSchema = Schema.Struct({
  cartId: Schema.optionalKey(id),
  closedCartId: Schema.optionalKey(id),
  lines: Schema.Array(repeatedLine),
  outcome: Schema.Literals(['ALREADY_CREATED', 'CREATED', 'NOTHING_REPEATED']),
  reason: Schema.optionalKey(Schema.Literals(['CURRENT_RULE_UNAVAILABLE', 'NO_REPEATABLE_LINES'])),
  revision: Schema.optionalKey(Schema.Int),
});
export type RepeatOrderWire = typeof RepeatOrderWireSchema.Type;
