/**
 * The Cart owner's side of Repeat Order (E29 #1976, closed #295): one result per source line, an evidenced change only
 * through Catalog Quantity Normalization, best-effort creation, and the confirmed replacement of an OPEN Cart.
 *
 * The Cart prices nothing here and carries nothing of the historical Order but the exact selection and quantity: no
 * price, discount, tax, address, permission, payment or approval. The types are the Cart's own; the Customer Context
 * Action that calls it is wired to them by a public contract, never by importing its private code.
 */
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts';
import { Schema } from 'effect';
import { CartRefSchema, CartSelectionIdSchema } from '../resources/cart.ts';
import { CartCandidateReceiptSchema } from './cart-evaluation.ts';
import { CartScopeSchema } from './cart-scope.ts';
import { CartVersionRefSchema } from './cart-transfer.ts';

const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const checkedUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
const RepeatModuleIdSchema = text.pipe(Schema.brand('RepeatModuleId'), Schema.decodeTo(text));
const RepeatResourceIdSchema = text.pipe(Schema.brand('RepeatResourceId'), Schema.decodeTo(text));
const RepeatTenantIdSchema = checkedUuid.pipe(Schema.brand('RepeatTenantId'), Schema.decodeTo(checkedUuid));
export const RepeatIntentIdSchema = checkedUuid.pipe(
  Schema.brand('RepeatPurchaseIntentId'),
  Schema.decodeTo(checkedUuid),
);
const quantityText = Schema.String.check(Schema.isMaxLength(100), Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u));

/** A reference to a record of another owner, as the historical intent states it. */
export const RepeatRecordRefSchema = Schema.Struct({
  moduleId: RepeatModuleIdSchema,
  resourceId: RepeatResourceIdSchema,
  resourceType: text,
  tenantId: RepeatTenantIdSchema,
});
export type RepeatRecordRef = typeof RepeatRecordRefSchema.Type;

export const RepeatQuantitySchema = Schema.Struct({ amount: quantityText, unitRef: RepeatRecordRefSchema });

/** The exact OPEN Cart the customer confirmed replacing, with the revision they saw, empty or not. */
export const RepeatReplaceOpenCartSchema = Schema.Struct({
  cartRef: CartRefSchema,
  revision: CartVersionRefSchema.fields.revision,
});

/**
 * One value of a historical selection: the facts Catalog's equivalence reads (identities, revisions, flags) are scalars.
 * The Cart never reads them; a nested structure needs a schema owned by the history's owner, not an unknown JSON value.
 */
const HistoricalSelectionValueSchema = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]);

/**
 * One source line as the historical intent hands it over. A line the owner of the history already judged
 * non-repeatable arrives as `SKIPPED` with its reason and is never offered to the Catalog.
 */
export const RepeatHistoricalLineSchema = Schema.Union([
  Schema.Struct({
    /** The historical selection exactly as recorded, with its package, Set and configuration revisions; opaque to the Cart. */
    historicalSelection: Schema.Record(Schema.String, HistoricalSelectionValueSchema),
    requestedQuantity: RepeatQuantitySchema,
    sourceLineRef: text,
    status: Schema.Literal('REPEATABLE'),
  }),
  Schema.Struct({
    reason: text,
    requestedQuantity: RepeatQuantitySchema,
    sourceLineRef: text,
    status: Schema.Literals(['REQUIRES_EXPLICIT_CHANGE', 'SKIPPED']),
  }),
]);
export type RepeatHistoricalLine = typeof RepeatHistoricalLineSchema.Type;

export const RepeatPurchaseIntentSchema = Schema.Struct({
  lines: Schema.Array(RepeatHistoricalLineSchema).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  replaceOpenCart: Schema.optionalKey(RepeatReplaceOpenCartSchema),
  /** The identity of one deliberate repeat; it is the Action invocation that first carried it. */
  repeatPurchaseIntentId: RepeatIntentIdSchema,
  sourceOrderRef: RepeatRecordRefSchema,
});
export type RepeatPurchaseIntent = typeof RepeatPurchaseIntentSchema.Type;

export const RepeatSkipReasonSchema = Schema.Literals([
  'CONFIGURATION_CHANGED',
  'CURRENT_RULE_UNAVAILABLE',
  'CURRENT_SELECTION_REQUIRED',
  'NOT_PURCHASABLE',
  'QUANTITY_RULE_CONFLICT',
  'SELECTION_NOT_EQUIVALENT',
  'SOURCE_NOT_REPEATABLE',
]);
export type RepeatSkipReason = typeof RepeatSkipReasonSchema.Type;

/** The safe result of one source line; exactly one per source line. */
export const RepeatLineResultSchema = Schema.Union([
  Schema.Struct({ cartLineRef: text, outcome: Schema.Literal('ADDED'), sourceLineRef: text }),
  Schema.Struct({
    cartLineRef: text,
    changeReason: Schema.Literal('QUANTITY_NORMALIZATION'),
    outcome: Schema.Literal('CHANGED'),
    /** Both quantities of the Catalog Quantity Normalization; nothing else changes a repeated line. */
    requestedQuantity: RepeatQuantitySchema,
    resultingQuantity: RepeatQuantitySchema,
    sourceLineRef: text,
  }),
  Schema.Struct({
    outcome: Schema.Literal('SKIPPED'),
    reason: RepeatSkipReasonSchema,
    sourceLineRef: text,
  }),
]);
export type RepeatLineResult = typeof RepeatLineResultSchema.Type;

export const RepeatPurchaseResultSchema = Schema.Union([
  Schema.Struct({
    cartRef: CartRefSchema,
    cartRevision: CartVersionRefSchema.fields.revision,
    closedCart: Schema.optionalKey(RepeatReplaceOpenCartSchema),
    lines: Schema.Array(RepeatLineResultSchema),
    outcome: Schema.Literals(['ALREADY_CREATED', 'CREATED']),
    repeatPurchaseIntentId: RepeatIntentIdSchema,
  }),
  /** Nothing was inserted after the Cart owner's own last check: no Cart was created and none was closed. */
  Schema.Struct({
    lines: Schema.Array(RepeatLineResultSchema),
    outcome: Schema.Literal('NOTHING_INSERTED'),
    reason: Schema.Literals(['NO_REPEATABLE_LINES', 'CURRENT_RULE_UNAVAILABLE']),
  }),
]);
export type RepeatPurchaseResult = typeof RepeatPurchaseResultSchema.Type;

const withoutTrailingZeros = (digits: string) => {
  let end = digits.length;
  while (end > 0 && digits[end - 1] === '0') {
    end -= 1;
  }
  return digits.slice(0, end);
};
const sameAmount = (left: string, right: string) => {
  const [leftWhole = '0', leftFraction = ''] = left.split('.');
  const [rightWhole = '0', rightFraction = ''] = right.split('.');
  return (
    BigInt(leftWhole) === BigInt(rightWhole) &&
    withoutTrailingZeros(leftFraction) === withoutTrailingZeros(rightFraction)
  );
};

/**
 * A line is `CHANGED` only with the Catalog Quantity Normalization's evidence: the requested quantity is the
 * historical one in its Unit, and a different quantity results. Anything else that differs is a refusal to repeat the
 * line, never a silent change.
 */
export const isEvidencedRepeatChange = (
  source: RepeatQuantity,
  result: Extract<RepeatLineResult, { outcome: 'CHANGED' }>,
): boolean =>
  sameAmount(result.requestedQuantity.amount, source.amount) &&
  result.requestedQuantity.unitRef.resourceId === source.unitRef.resourceId &&
  result.requestedQuantity.unitRef.tenantId === source.unitRef.tenantId &&
  result.resultingQuantity.unitRef.tenantId === source.unitRef.tenantId &&
  !sameAmount(result.resultingQuantity.amount, result.requestedQuantity.amount);
type RepeatQuantity = typeof RepeatQuantitySchema.Type;

/**
 * The outcome of the whole repeat from its line results: at least one inserted line is a Cart; none is
 * `NOTHING_INSERTED`, and the reason separates a proven absence of repeatable lines from a rule the Cart could not read.
 */
export const classifyRepeatOutcome = (
  lines: readonly RepeatLineResult[],
):
  | { readonly kind: 'INSERT' }
  | { readonly kind: 'NOTHING'; readonly reason: 'CURRENT_RULE_UNAVAILABLE' | 'NO_REPEATABLE_LINES' } => {
  if (lines.some(({ outcome }) => outcome === 'ADDED' || outcome === 'CHANGED')) {
    return { kind: 'INSERT' };
  }
  return lines.some((line) => line.outcome === 'SKIPPED' && line.reason === 'CURRENT_RULE_UNAVAILABLE')
    ? { kind: 'NOTHING', reason: 'CURRENT_RULE_UNAVAILABLE' }
    : { kind: 'NOTHING', reason: 'NO_REPEATABLE_LINES' };
};

/**
 * The exact candidate a purchasing context is verified against for a repeat: the scope, the one deliberate intent, the
 * historical Order it repeats and the Cart the customer confirmed replacing. A context issued for one repeat authorizes
 * no other, and a replay of it is verified against the same material.
 */
export const CartRepeatCandidateMaterialSchema = Schema.Struct({
  /** SHA-256 of the canonical source lines of the intent, so a context and every owner are bound to exactly these lines. */
  linesDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  repeatPurchaseIntentId: RepeatIntentIdSchema,
  replaceOpenCart: Schema.optionalKey(RepeatReplaceOpenCartSchema),
  scope: CartScopeSchema,
  sourceOrderRef: RepeatRecordRefSchema,
  version: Schema.Literal('cart-repeat-candidate.v2'),
});
export type CartRepeatCandidateMaterial = typeof CartRepeatCandidateMaterialSchema.Type;
export const encodeCartRepeatCandidateMaterial = Schema.encodeEffect(
  Schema.fromJsonString(CartRepeatCandidateMaterialSchema),
);

const isSkipReason = Schema.is(RepeatSkipReasonSchema);

/**
 * The reason a line of the historical intent that was not repeatable is reported with. A reason the Cart does not know
 * is reported as `SOURCE_NOT_REPEATABLE`: a new word of another owner is never passed on, and never read as success.
 */
export const repeatSkipReasonOf = (reason: string): RepeatSkipReason =>
  isSkipReason(reason) ? reason : 'SOURCE_NOT_REPEATABLE';

/** The exact candidate a purchasing context is verified against when one historical line is prepared on its own. */
export const CartRepeatLineCandidateMaterialSchema = Schema.Struct({
  scope: CartScopeSchema,
  sourceLineRef: text,
  sourceOrderRef: RepeatRecordRefSchema,
  version: Schema.Literal('cart-repeat-line-candidate.v1'),
});
export const encodeCartRepeatLineCandidateMaterial = Schema.encodeEffect(
  Schema.fromJsonString(CartRepeatLineCandidateMaterialSchema),
);

/**
 * What the Cart owner says of one historical line before any Cart exists: the line is ready with the quantity Catalog
 * resulted in (both shown, never a silent change), or it is skipped with the one reason that explains it.
 */
export const RepeatLinePreparationSchema = Schema.Union([
  Schema.Struct({
    changed: Schema.Boolean,
    requestedQuantity: RepeatQuantitySchema,
    resultingQuantity: RepeatQuantitySchema,
    sourceLineRef: text,
    status: Schema.Literal('READY'),
  }),
  Schema.Struct({ reason: RepeatSkipReasonSchema, sourceLineRef: text, status: Schema.Literal('SKIPPED') }),
]);
export type RepeatLinePreparation = typeof RepeatLinePreparationSchema.Type;

/**
 * One source line after the Cart resolved it for today: ready with the exact native selection and both quantities, or
 * skipped with the one reason that explains it. The selection is the Cart's own answer; the edge asks the owners about it
 * and the Cart resolves the line again when it verifies and when it writes, so nothing here is taken on trust.
 */
export const RepeatResolvedLineSchema = Schema.Union([
  Schema.Struct({
    changed: Schema.Boolean,
    occurrenceId: CartSelectionIdSchema,
    requestedQuantity: RepeatQuantitySchema,
    resultingQuantity: RepeatQuantitySchema,
    selection: CatalogSelectionSchema,
    sourceLineRef: text,
    status: Schema.Literal('READY'),
  }),
  Schema.Struct({ reason: RepeatSkipReasonSchema, sourceLineRef: text, status: Schema.Literal('SKIPPED') }),
]);
export type RepeatResolvedLine = typeof RepeatResolvedLineSchema.Type;

/** What a repeat is asked to do: the verified scope and context of the acting customer, and the one deliberate intent. */
export const CartRepeatPayloadSchema = Schema.Struct({
  /** The Cart's sealed answers about the owner evidence of exactly this repeat; absent, no owner is available. */
  candidateReceipt: Schema.optionalKey(CartCandidateReceiptSchema),
  contextRef: Schema.String.check(Schema.isPattern(/^ccc:purchase:[A-Za-z0-9._-]{20,1500}$/u)),
  intent: RepeatPurchaseIntentSchema,
  scope: CartScopeSchema,
});
export type CartRepeatPayload = typeof CartRepeatPayloadSchema.Type;
