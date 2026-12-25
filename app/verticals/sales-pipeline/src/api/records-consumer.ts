// Owner calls over the generated governed records client: the function a caller picks says which answer it gets.
import { Effect, Schema } from 'effect';
import { RecordsTotalsSchema } from '../../shared/apis/records.ts';
import type { RecordsAnswer, RecordsRequest } from '../../shared/apis/records.ts';
import {
  executeRecords as executeAnyRecords,
  executeRecordsWithAuthorization as executeAnyRecordsWithAuthorization,
} from './records-client.ts';

type Invocation<Arguments extends readonly unknown[]> = Arguments extends readonly [unknown, ...infer Rest]
  ? Rest
  : never;
type RecordsFilters = Omit<RecordsRequest, 'totalsOnly'>;

/** An answer without the opportunities fails; it never reads as an empty one. */
const recordsOf = (answer: RecordsAnswer) =>
  'items' in answer ? Effect.succeed(answer) : Schema.decodeUnknownEffect(Schema.Never)(answer);
const totalsOf = Schema.decodeUnknownEffect(Schema.toType(RecordsTotalsSchema));

export const executeRecordsWithAuthorization = (
  filters: RecordsFilters,
  ...invocation: Invocation<Parameters<typeof executeAnyRecordsWithAuthorization>>
) => executeAnyRecordsWithAuthorization(filters, ...invocation).pipe(Effect.flatMap(recordsOf));

/** The opportunities the filters admit, with their totals. */
export const executeRecords = (
  filters: RecordsFilters,
  ...invocation: Invocation<Parameters<typeof executeAnyRecords>>
) => executeAnyRecords(filters, ...invocation).pipe(Effect.flatMap(recordsOf));

/** Only the totals over what `executeRecords` would answer for the same filters. */
export const executeRecordsTotals = (
  filters: RecordsFilters,
  ...invocation: Invocation<Parameters<typeof executeAnyRecords>>
) => executeAnyRecords({ ...filters, totalsOnly: true }, ...invocation).pipe(Effect.flatMap(totalsOf));
