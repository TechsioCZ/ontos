/**
 * The Cart's historical Selection port over Catalog's published equivalence Read (E29 #1976, #479, #1998).
 *
 * The Cart verifies a Repeat Order as the storefront workload of the request, so the port is a declared call of that
 * verification: Catalog states, buyer-independently, whether the recorded Selection is still the very Selection that can
 * be bought today. The Cart reads only that statement. It never matches by name, SKU or latest revision, and a Catalog
 * that cannot answer, or an answer for another Tenant, is `UNAVAILABLE`: never a pass, never a change.
 *
 * The answers the verification relied on are sealed into the candidate receipt, so the Cart's own Action, which cannot
 * call Catalog as the customer, resolves the same lines from the same answers and from nothing else.
 */
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts';
import { HistoricalSelectionReferenceSchema } from '@app/catalog-selection-contracts/catalog-historical-selection';
import type { HistoricalSelectionResponse } from '@app/catalog-selection-contracts/catalog-historical-selection';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { callAnswer } from '@app/core-runtime/sdk';
import { Effect, Option, Schema } from 'effect';
import type { HistoricalSelectionAnswer, HistoricalSelectionPort } from './cart-handoff-ports.ts';
import { unavailableHistoricalSelectionPort } from './cart-handoff-ports.ts';

/** The answer the receipt keeps of one line's historical Selection. */
export const HistoricalSelectionAnswerSchema = Schema.Union([
  Schema.Struct({ selection: CatalogSelectionSchema, status: Schema.Literal('EQUIVALENT') }),
  Schema.Struct({
    reason: Schema.Literals(['CONFIGURATION_CHANGED', 'CURRENT_SELECTION_REQUIRED', 'SELECTION_NOT_EQUIVALENT']),
    status: Schema.Literal('NOT_EQUIVALENT'),
  }),
  Schema.Struct({ status: Schema.Literal('UNAVAILABLE') }),
]);

/** What Catalog's own words become for the Cart: only a Selection that is current exactly as recorded is equivalent. */
export const historicalSelectionAnswerOf = (
  response: HistoricalSelectionResponse,
  tenantId: string,
): HistoricalSelectionAnswer => {
  if (response.status === 'UNVERIFIABLE') {
    return { status: 'UNAVAILABLE' };
  }
  if (response.status === 'NOT_CURRENT') {
    return { reason: 'SELECTION_NOT_EQUIVALENT', status: 'NOT_EQUIVALENT' };
  }
  const { selection } = response;
  return selection.productRef.tenantId === tenantId && selection.variantRef.tenantId === tenantId
    ? { selection, status: 'EQUIVALENT' }
    : { status: 'UNAVAILABLE' };
};

const decodeReference = Schema.decodeUnknownOption(HistoricalSelectionReferenceSchema);
const UNAVAILABLE = { status: 'UNAVAILABLE' } as const satisfies HistoricalSelectionAnswer;

/** Catalog's equivalence Read as the declared call of the verification hands it over. */
export type HistoricalSelectionCall = (request: {
  readonly reference: typeof HistoricalSelectionReferenceSchema.Type;
}) => Effect.Effect<CallOutcome<HistoricalSelectionResponse>>;

export const historicalSelectionPortOf = (call: HistoricalSelectionCall | undefined): HistoricalSelectionPort =>
  call === undefined
    ? unavailableHistoricalSelectionPort
    : {
        resolve: ({ line, tenantId }) => {
          const reference = decodeReference(line.historicalSelection);
          return Option.isNone(reference)
            ? Effect.succeed(UNAVAILABLE)
            : call({ reference: reference.value }).pipe(
                Effect.map((outcome) =>
                  Option.match(callAnswer(outcome), {
                    onNone: (): HistoricalSelectionAnswer => UNAVAILABLE,
                    onSome: (response) => historicalSelectionAnswerOf(response, tenantId),
                  }),
                ),
              );
        },
      };

const encodeEntries = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

/** One line is told apart by its source line and by the exact record it carries. */
export const historicalEntryKey = (line: Parameters<HistoricalSelectionPort['resolve']>[0]['line']) =>
  encodeEntries(Object.entries(line.historicalSelection).toSorted(([left], [right]) => left.localeCompare(right))).pipe(
    Effect.map((record) => [line.sourceLineRef, record].join('\u0000')),
    Effect.orDie,
  );

/** The port that answers each line once and remembers the answer, so the receipt can seal exactly what was relied on. */
export const recordingHistoricalPort = (inner: HistoricalSelectionPort) => {
  const answers = new Map<string, HistoricalSelectionAnswer>();
  const port: HistoricalSelectionPort = {
    resolve: (input) =>
      inner
        .resolve(input)
        .pipe(
          Effect.tap((answer) => historicalEntryKey(input.line).pipe(Effect.map((key) => answers.set(key, answer)))),
        ),
  };
  return { answers: () => Array.from(answers, ([key, answer]) => ({ answer, key })), port };
};

/** The port of a write that holds a receipt: it answers from the sealed answers and never asks Catalog. */
export const receiptHistoricalPort = (
  entries: readonly { readonly answer: HistoricalSelectionAnswer; readonly key: string }[],
): HistoricalSelectionPort => {
  const sealed = new Map(entries.map(({ answer, key }) => [key, answer]));
  return {
    resolve: ({ line }) =>
      historicalEntryKey(line).pipe(Effect.map((key): HistoricalSelectionAnswer => sealed.get(key) ?? UNAVAILABLE)),
  };
};
