import type { ReadServiceFactory } from '@app/core-runtime';
import {
  PriceSourceAssertionHeldSchema,
  PriceSourceAssertionInvalidSchema,
} from '@app/pricing-contracts/domain/price-source-provenance';
import type {
  PriceSourceAssertionHeld,
  PriceSourceAssertionInvalid,
} from '@app/pricing-contracts/domain/price-source-provenance';
import { and, eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { priceDefinitionRefusalReceipts } from '../database/schema.ts';
import type { PriceActionResultLookupPersistence } from '../services/price-persistence.service.ts';
import { PricePersistenceUnavailable } from '../services/price-persistence.service.ts';

type Transaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
export type PriceDefinitionRefusal = PriceSourceAssertionHeld | PriceSourceAssertionInvalid;

const refusalSchema = Schema.Union([PriceSourceAssertionInvalidSchema, PriceSourceAssertionHeldSchema]);
const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new PricePersistenceUnavailable({ reason: 'The answer of a refused Price definition is unavailable' }),
    'cause',
    { value: cause },
  );

/** Keeps the answer of a Price definition that wrote no Price, in the transaction that commits its invocation. */
export const recordPriceDefinitionRefusal = Effect.fn('PriceDefinitionRefusals.record')(function* record(
  transaction: Transaction,
  invocation: {
    readonly actingPrincipalId: string;
    readonly actionInvocationId: string;
    readonly legalEntityId: string;
    readonly tenantId: string;
  },
  refusal: PriceDefinitionRefusal,
) {
  const assessment = yield* Schema.encodeEffect(refusalSchema)(refusal).pipe(Effect.mapError(unavailable));
  yield* transaction
    .insert(priceDefinitionRefusalReceipts)
    .values({ ...invocation, assessment })
    .pipe(Effect.mapError(unavailable));
});

/**
 * The recorded result of an invocation: what the owner stored, or the refusal the caller was answered. A refusal the
 * owner storage caused is recorded in both, and the caller gets the answer it got before.
 */
export const withPriceDefinitionRefusals = (
  transaction: Transaction,
  invocation: { readonly actingPrincipalId: string; readonly tenantId: string },
  lookupResult: PriceActionResultLookupPersistence['lookupResult'],
): PriceActionResultLookupPersistence['lookupResult'] =>
  Effect.fn('PriceDefinitionRefusals.lookupResult')(function* lookup(query) {
    const stored = yield* lookupResult(query);
    if (stored.outcome === 'PRICE_ACTION_RESULT_FOUND' && stored.result.outcome !== 'CONFLICT') {
      return stored;
    }
    const [receipt] = yield* transaction
      .select({ assessment: priceDefinitionRefusalReceipts.assessment })
      .from(priceDefinitionRefusalReceipts)
      .where(
        and(
          eq(priceDefinitionRefusalReceipts.tenantId, invocation.tenantId),
          eq(priceDefinitionRefusalReceipts.actionInvocationId, query.actionInvocationId),
          eq(priceDefinitionRefusalReceipts.actingPrincipalId, invocation.actingPrincipalId),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (receipt === undefined) {
      return stored;
    }
    const result = yield* Schema.decodeUnknownEffect(refusalSchema)(receipt.assessment).pipe(
      Effect.mapError(unavailable),
    );
    return { actionInvocationId: query.actionInvocationId, outcome: 'PRICE_ACTION_RESULT_FOUND' as const, result };
  });
