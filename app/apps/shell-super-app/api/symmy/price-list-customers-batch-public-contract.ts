import { SymmyItemOutcomeSchema } from '@app/shared-contracts/symmy';
import { SymmyGroupCustomerRowSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Schema } from 'effect';

/**
 * The public body of `PUT /price-lists/{code}/customers/batch`: one result per submitted customer, in request order.
 * `customerId` repeats the submitted row, so a result matches by key as well as by position.
 */
export const SymmyPriceListCustomersBatchResponseSchema = Schema.Struct({
  items: Schema.NonEmptyArray(
    Schema.Struct({
      ...SymmyItemOutcomeSchema.fields,
      customerId: SymmyGroupCustomerRowSchema.fields.customerId,
      outcome: Schema.Literals(['accepted', 'partial', 'not_accepted', 'indeterminate']),
    }),
  ),
});
