import { Schema } from 'effect';
import { CounterpartyPurchasingProfileRefSchema } from '../resources/counterparty-purchasing-profile.ts';
import { RetailCustomerProfileRefSchema } from '../resources/retail-customer-profile.ts';
import { CounterpartyRefSchema } from './access-contract.ts';
import { HistoricalRecordRefSchema } from './record-visibility-contracts.ts';

const NonEmptyTextSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const SourceOwnerModuleIdSchema = NonEmptyTextSchema.pipe(
  Schema.brand('HistoryActionSourceOwnerModuleId'),
  Schema.decodeTo(Schema.String),
);
const StorefrontIdSchema = NonEmptyTextSchema.pipe(
  Schema.brand('HistoryActionStorefrontId'),
  Schema.decodeTo(Schema.String),
);
const TargetResourceIdSchema = NonEmptyTextSchema.pipe(
  Schema.brand('HistoryActionTargetResourceId'),
  Schema.decodeTo(Schema.String),
);

const CartRevisionSchema = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }));

/**
 * The exact OPEN Cart a repeat purchase replaces, with the revision the customer saw, empty or not (#1976). Without it
 * a repeat creates a Cart only where none is OPEN in the scope; with it the Cart owner closes exactly that revision and
 * opens the new Cart as one observable transition, or leaves the original Cart unchanged.
 */
export const OpenCartReplacementSchema = Schema.Struct({
  cartRef: HistoricalRecordRefSchema,
  revision: CartRevisionSchema,
});
export type OpenCartReplacement = typeof OpenCartReplacementSchema.Type;

/** The identity of one deliberate repeat: the edge derives it from the idempotency key of the public request. */
const checkedRepeatIntentId = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
const RepeatPurchaseIntentIdSchema = checkedRepeatIntentId.pipe(
  Schema.brand('RepeatPurchaseIntentId'),
  Schema.decodeTo(checkedRepeatIntentId),
);

/** A quantity of one Unit, as the Cart owner prepared it. */
const RepeatLineQuantitySchema = Schema.Struct({ amount: NonEmptyTextSchema, unitRef: HistoricalRecordRefSchema });

const RepeatOrderCartLineResultSchema = Schema.Union([
  Schema.Struct({
    cartLineRef: NonEmptyTextSchema,
    outcome: Schema.Literal('ADDED'),
    sourceLineRef: NonEmptyTextSchema,
  }),
  Schema.Struct({
    cartLineRef: NonEmptyTextSchema,
    changeReason: NonEmptyTextSchema,
    outcome: Schema.Literal('CHANGED'),
    /** Both quantities of the Catalog Quantity Normalization, shown before any price: nothing else changes a line. */
    requestedQuantity: RepeatLineQuantitySchema,
    resultingQuantity: RepeatLineQuantitySchema,
    sourceLineRef: NonEmptyTextSchema,
  }),
  Schema.Struct({
    outcome: Schema.Literal('SKIPPED'),
    reason: NonEmptyTextSchema,
    sourceLineRef: NonEmptyTextSchema,
  }),
]);

/**
 * What the Cart's own Action answered for one repeat, as the public request carries it to the Action that records it.
 * Customer Context does not call the Cart: the edge runs the Cart Action as the customer, with the Cart's receipt for
 * this very repeat, and hands the Cart's answer on. It is checked here against the Order's own lines, the confirmed
 * replacement and the repeat's identity before anything is recorded, and it is the customer's own claim until then.
 */
export const RepeatCartResultSchema = Schema.Struct({
  cartRef: HistoricalRecordRefSchema,
  cartRevision: CartRevisionSchema,
  closedCart: Schema.optionalKey(OpenCartReplacementSchema),
  lines: Schema.Array(RepeatOrderCartLineResultSchema),
  outcome: Schema.Literals(['ALREADY_CREATED', 'CREATED']),
  repeatPurchaseIntentId: RepeatPurchaseIntentIdSchema,
});
export type RepeatCartResult = typeof RepeatCartResultSchema.Type;

export const RepeatRetailOrderPayloadSchema = Schema.Struct({
  cartResult: Schema.optionalKey(RepeatCartResultSchema),
  profileRef: RetailCustomerProfileRefSchema,
  repeatPurchaseIntentId: Schema.optionalKey(RepeatPurchaseIntentIdSchema),
  replaceOpenCart: Schema.optionalKey(OpenCartReplacementSchema),
  sourceOrderRef: HistoricalRecordRefSchema,
});
export type RepeatRetailOrderPayload = typeof RepeatRetailOrderPayloadSchema.Type;

export const RepeatCounterpartyOrderPayloadSchema = Schema.Struct({
  cartResult: Schema.optionalKey(RepeatCartResultSchema),
  counterpartyRef: CounterpartyRefSchema,
  profileRef: CounterpartyPurchasingProfileRefSchema,
  repeatPurchaseIntentId: Schema.optionalKey(RepeatPurchaseIntentIdSchema),
  replaceOpenCart: Schema.optionalKey(OpenCartReplacementSchema),
  sourceOrderRef: HistoricalRecordRefSchema,
  storefrontId: StorefrontIdSchema,
});
export type RepeatCounterpartyOrderPayload = typeof RepeatCounterpartyOrderPayloadSchema.Type;

export const RepeatOrderActionResultSchema = Schema.Struct({
  cartRef: HistoricalRecordRefSchema,
  /** The revision of the new Cart the owner confirmed, so the customer continues from exactly that one. */
  cartRevision: CartRevisionSchema,
  /** The Cart this repeat closed, exactly as the customer confirmed it; absent when no Cart was replaced. */
  closedCart: Schema.optionalKey(OpenCartReplacementSchema),
  lines: Schema.Array(RepeatOrderCartLineResultSchema),
  outcome: Schema.Literals(['CART_CREATED', 'CART_ALREADY_CREATED']),
  sourceOrderRef: HistoricalRecordRefSchema,
});
export type RepeatOrderActionResult = typeof RepeatOrderActionResultSchema.Type;
export type RepeatOrderCartLineResult = RepeatOrderActionResult['lines'][number];

export const HistoryActionAuditEvidenceSchema = Schema.Struct({
  actionKind: Schema.Literals(['REPEAT_COUNTERPARTY_ORDER', 'REPEAT_RETAIL_ORDER']),
  lineCount: Schema.optionalKey(Schema.Int),
  outcome: NonEmptyTextSchema,
  sourceOwnerModuleId: SourceOwnerModuleIdSchema,
  targetResourceId: TargetResourceIdSchema,
});
