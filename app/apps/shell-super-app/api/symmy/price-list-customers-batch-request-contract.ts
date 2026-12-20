import {
  SymmyGroupCustomerRowsSchema,
  SymmyPriceListCodeSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import { Schema } from 'effect';

/** The `{code}` of the path: the ERP's own code of the price list, as `POST /price-lists/batch-upsert` named it. */
export const SymmyPriceListCustomersParamsSchema = Schema.Struct({ code: SymmyPriceListCodeSchema });

/**
 * The public body of `PUT /price-lists/{code}/customers/batch`: one or more customers, within one plan, to assign to
 * the price list, each named once by the `customerId` the same source sent in `POST /customers/batch`. Assignment
 * only: the body names no removal, replacement set, time, profile reference or source fact.
 */
export const SymmyPriceListCustomersBatchRequestSchema = Schema.Struct({ customers: SymmyGroupCustomerRowsSchema });
export type SymmyPriceListCustomersBatchRequest = typeof SymmyPriceListCustomersBatchRequestSchema.Type;
