import { Schema } from 'effect';

const text = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(256));
export const balanceQuantity = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u),
);
export const CancelUnshippedPayloadSchema = Schema.Struct({
  confirmed: Schema.Literal(true),
  dispatchRevision: text,
  lineId: text.pipe(Schema.brand('LineId')),
  orderId: text.pipe(Schema.brand('OrderId')),
  previouslyCancelled: balanceQuantity,
  quantity: balanceQuantity.check(Schema.isPattern(/[1-9]/u)),
  reason: text,
  shipped: balanceQuantity,
  unit: text,
});
export type Cancellation = typeof CancelUnshippedPayloadSchema.Type;

export const CancelUnshippedResultSchema = Schema.Struct({
  cancelled: balanceQuantity,
  lineId: text.pipe(Schema.brand('LineId')),
  ordered: balanceQuantity,
  orderId: text.pipe(Schema.brand('OrderId')),
  remaining: balanceQuantity,
  shipped: balanceQuantity,
  unit: text,
});

export class CancellationRejected extends Schema.TaggedError<CancellationRejected>()('CancellationRejected', {
  code: Schema.Literals(['cancellation_unavailable', 'cancellation_denied', 'confirmation_stale', 'quantity_invalid']),
  reason: Schema.String,
}) {}
