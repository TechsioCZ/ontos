// Owner calls over the generated governed records client. Callers pass the encoded request, which is
// decoded here before the generated client sends it.
import { Effect, Schema } from 'effect';
import {
  MatchingOrdersSchema,
  MatchingProductsSchema,
  OrderTotalsSchema,
  ProductTotalsSchema,
  RecordsRequestSchema,
} from '../../shared/apis/records.ts';
import type { RecordsRequestEncoded, RecordsResponse, RecordsTotal } from '../../shared/apis/records.ts';
import {
  executeRecords as executeDecodedRecords,
  executeRecordsWithAuthorization as executeDecodedRecordsWithAuthorization,
} from './records-client.ts';

/** The generated client's invocation after its payload. */
type Invocation<Arguments extends readonly unknown[]> = Arguments extends readonly [unknown, ...infer Rest]
  ? Rest
  : never;

export const executeRecordsWithAuthorization = (
  payload: RecordsRequestEncoded,
  ...invocation: Invocation<Parameters<typeof executeDecodedRecordsWithAuthorization>>
) =>
  Schema.decodeEffect(RecordsRequestSchema)(payload).pipe(
    Effect.flatMap((decoded) => executeDecodedRecordsWithAuthorization(decoded, ...invocation)),
  );

type RecordsPayload = Omit<RecordsRequestEncoded, 'view'> & {
  /** Which totals come back is the choice of the function below, never of its payload. */
  readonly view?: Omit<NonNullable<RecordsRequestEncoded['view']>, 'totals'>;
};
type RecordsInvocation = Invocation<Parameters<typeof executeDecodedRecords>>;

const readRecords = (totals: readonly RecordsTotal[], payload: RecordsPayload, invocation: RecordsInvocation) =>
  Schema.decodeEffect(RecordsRequestSchema)({ ...payload, view: { ...payload.view, totals } }).pipe(
    Effect.flatMap((decoded) => executeDecodedRecords(decoded, ...invocation)),
  );

/** One records read without totals: a screen that shows one uses a read below. */
export const executeRecords = (payload: RecordsPayload, ...invocation: RecordsInvocation) =>
  readRecords([], payload, invocation);

/** A records read whose answer always has the named totals: an answer without one fails, it never reads as zero. */
const recordsWith = <Totals extends object>(totals: readonly RecordsTotal[], schema: Schema.Codec<Totals, unknown>) => {
  const totalsOf = Schema.decodeUnknownEffect(Schema.toType(schema));
  return (payload: RecordsPayload, ...invocation: RecordsInvocation) =>
    readRecords(totals, payload, invocation).pipe(
      Effect.flatMap((response) =>
        Effect.map(totalsOf(response), (named): RecordsResponse & Totals => ({ ...response, ...named })),
      ),
    );
};

const OrderListTotalsSchema = Schema.Struct({ ...OrderTotalsSchema.fields, ...MatchingOrdersSchema.fields });
/** The answer the orders list shows: the company's order totals and the number of matching orders. */
export type OrderListRecords = RecordsResponse & typeof OrderListTotalsSchema.Type;
export const executeOrderListRecords = recordsWith(['companyOrders', 'matchingOrders'], OrderListTotalsSchema);

/** How many orders a read's filters match. */
export const executeOrderCount = recordsWith(['matchingOrders'], MatchingOrdersSchema);

const ProductListTotalsSchema = Schema.Struct({
  ...OrderTotalsSchema.fields,
  ...ProductTotalsSchema.fields,
  ...MatchingProductsSchema.fields,
  indicators: Schema.Struct({
    ...OrderTotalsSchema.fields.indicators.fields,
    ...ProductTotalsSchema.fields.indicators.fields,
  }),
});
/** The answer the products list shows: the company's product and order totals and the number of matching products. */
export type ProductListRecords = RecordsResponse & typeof ProductListTotalsSchema.Type;
export const executeProductListRecords = recordsWith(
  ['companyOrders', 'companyProducts', 'matchingProducts'],
  ProductListTotalsSchema,
);
