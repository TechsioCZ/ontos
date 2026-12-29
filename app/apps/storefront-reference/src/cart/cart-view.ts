import { Schema } from 'effect';

export const MoneySchema = Schema.Struct({ amount: Schema.String, currencyCode: Schema.String });
/** An amount as an owner states it: the exact decimal, never rounded, with its currency. */
export type Money = typeof MoneySchema.Type;

const LineIssueSchema = Schema.Literals(['INSUFFICIENT_QUANTITY', 'SELECTION_NOT_ALLOWED', 'SOLD_OUT', 'UNVERIFIABLE']);
/** Why one line cannot be bought as asked. Sold out, too little and not allowed are owner answers; the rest is unknown. */

/** A new price an owner proposed for a line: the customer decides, in either direction, and nothing is confirmed for them. */
const PriceChangeSchema = Schema.Struct({
  /** `CHANGED` when the price on screen before is not known, so no direction is claimed. */
  direction: Schema.Literals(['CHANGED', 'DOWN', 'UP']),
  previous: Schema.optionalKey(MoneySchema),
  proposed: MoneySchema,
});
export type PriceChange = typeof PriceChangeSchema.Type;

const CartLineSchema = Schema.Struct({
  availableQuantity: Schema.optionalKey(Schema.String),
  id: Schema.String,
  issue: Schema.optionalKey(LineIssueSchema),
  /** The amount the owners verified for the line, whose tax basis the API does not state. */
  lineTotal: Schema.optionalKey(MoneySchema),
  lineTotalBeforeTax: Schema.optionalKey(MoneySchema),
  /** What the owner normalized the asked quantity to, when it is not the quantity asked. */
  normalizedQuantity: Schema.optionalKey(Schema.String),
  priceChange: Schema.optionalKey(PriceChangeSchema),
  requestedQuantity: Schema.String,
  /** The packaging, configuration or set the exact selection is, apart from its Variant. */
  selectionDetail: Schema.optionalKey(Schema.String),
  title: Schema.String,
  unitLabel: Schema.String,
  variantLabel: Schema.optionalKey(Schema.String),
});
export type CartLine = typeof CartLineSchema.Type;

const VoucherStateSchema = Schema.Union([
  Schema.Struct({
    discount: Schema.Struct({ ...MoneySchema.fields, amountBasis: Schema.Literals(['GROSS', 'NET_TAX_EXCLUSIVE']) }),
    kind: Schema.Literal('APPLIED'),
  }),
  Schema.Struct({ kind: Schema.Literal('NOT_APPLIED') }),
]);

/**
 * The sums the owners verified, each only where they stated it. `tax` is absent for a seller that is no VAT payer
 * (`NO_TAX_ADDED`): no zero is made of it. `displayMode` is how the owners show the merchandise: `GROSS` totals the
 * price with the Tax, `NET` and `NO_TAX_ADDED` total the goods. The voucher saving is already reflected in those
 * amounts. Its own basis is independent of the display mode, and a refused change is not a voucher outcome.
 */
const CartTotalsSchema = Schema.Struct({
  displayMode: Schema.optionalKey(Schema.Literals(['GROSS', 'NET', 'NO_TAX_ADDED'])),
  goodsBeforeTax: MoneySchema,
  tax: Schema.optionalKey(MoneySchema),
  total: MoneySchema,
  voucher: Schema.optionalKey(VoucherStateSchema),
});
export type CartTotals = typeof CartTotalsSchema.Type;

/** What stops the Cart from going on. The server enforces each of them; the screen only says them. */
const BlockerSchema = Schema.Literals([
  'CART_CLOSED',
  'INSUFFICIENT_QUANTITY',
  'MANDATORY_CHOICE',
  'MERCHANDISE_TAX_NOT_ESTABLISHED',
  'MERCHANDISE_TAX_UNKNOWN',
  'NOT_AUTHORIZED',
  'NO_PRICE',
  'PRICE_RECONFIRMATION',
  'SELECTION_NOT_ALLOWED',
  'SOLD_OUT',
  'UNVERIFIABLE',
]);
export type Blocker = typeof BlockerSchema.Type;

export const CartViewSchema = Schema.Struct({
  blockers: Schema.Array(BlockerSchema),
  lines: Schema.Array(CartLineSchema),
  revision: Schema.String,
  /** Absent when the owners could not state a verified sum: no amount stands in for it. */
  totals: Schema.optionalKey(CartTotalsSchema),
  /** The total the owners verified when they state no more than that (no tax, voucher or shipping itemised). */
  verifiedTotal: Schema.optionalKey(MoneySchema),
});
export type CartView = typeof CartViewSchema.Type;
