// Owner calls over the generated governed records client. Callers pass the encoded request, which is
// decoded here before the generated client sends it.
import { Effect, Schema } from 'effect';
import { CompanyTotalsSchema, OrderTotalsSchema, RecordsRequestSchema } from '../../shared/apis/records.ts';
import type { CompanyTotalsGroup, RecordsRequestEncoded } from '../../shared/apis/records.ts';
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
  /** Which company totals come back is the choice of the function below, never of its payload. */
  readonly view?: Omit<NonNullable<RecordsRequestEncoded['view']>, 'companyTotals'>;
};
type RecordsInvocation = Invocation<Parameters<typeof executeDecodedRecords>>;

const readWith = (
  companyTotals: readonly CompanyTotalsGroup[],
  payload: RecordsPayload,
  invocation: RecordsInvocation,
) =>
  Schema.decodeEffect(RecordsRequestSchema)({ ...payload, view: { ...payload.view, companyTotals } }).pipe(
    Effect.flatMap((decoded) => executeDecodedRecords(decoded, ...invocation)),
  );

/** One records read without company totals: a screen that shows them uses one of the two reads below. */
export const executeRecords = (payload: RecordsPayload, ...invocation: RecordsInvocation) =>
  readWith([], payload, invocation);

const orderTotalsOf = Schema.decodeUnknownEffect(Schema.toType(OrderTotalsSchema));
const companyTotalsOf = Schema.decodeUnknownEffect(Schema.toType(CompanyTotalsSchema));

/** One records read with the company's order totals; an answer without them fails, it never reads as zero. */
export const executeRecordsWithOrderTotals = (payload: RecordsPayload, ...invocation: RecordsInvocation) =>
  readWith(['orders'], payload, invocation).pipe(
    Effect.flatMap((response) => Effect.map(orderTotalsOf(response), (totals) => ({ ...response, ...totals }))),
  );

/** One records read with the company's order and product totals; an answer without them fails. */
export const executeRecordsWithCompanyTotals = (payload: RecordsPayload, ...invocation: RecordsInvocation) =>
  readWith(['orders', 'products'], payload, invocation).pipe(
    Effect.flatMap((response) => Effect.map(companyTotalsOf(response), (totals) => ({ ...response, ...totals }))),
  );
