import { Schema } from "effect";
import "server-only";

/** An order OntOS placed for a submission, or answered again for the same submission id. */
const confirmedOrderSchema = Schema.Struct({
  orderId: Schema.String.check(Schema.isMinLength(1)),
  orderNumber: Schema.String.check(Schema.isMinLength(1)),
  outcome: Schema.Literals(["PLACED", "REPLAYED"]),
  payment: Schema.optionalKey(
    Schema.Struct({
      method: Schema.String,
      status: Schema.optionalKey(Schema.String),
    }),
  ),
  status: Schema.optionalKey(Schema.String),
  totalMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  totalVatMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export const isConfirmedOrder = Schema.is(confirmedOrderSchema);
