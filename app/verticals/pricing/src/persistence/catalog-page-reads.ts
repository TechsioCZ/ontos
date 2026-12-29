import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { ExactPriceOwnerLookupResultSchema } from '@app/pricing-contracts/domain/exact-price-lookup';
import type { ExactPriceLookupRequest } from '@app/pricing-contracts/domain/exact-price-lookup';
import { Effect, Schema } from 'effect';

import { openAlternativeQueries } from '../integrations/current-pricing-decision-owner-state.ts';
import type { ExactPriceLookupPersistence } from '../services/price-persistence.service.ts';
import { PricePersistenceUnavailable } from '../services/price-persistence.service.ts';
import {
  QuantityTierPersistenceUnavailable,
  ReadCurrentQuantityTierSetPersistenceOutcomeSchema,
} from '../services/quantity-tier-persistence.service.ts';
import type {
  QuantityTierPersistence,
  ReadCurrentQuantityTierSetPersistenceQuery,
} from '../services/quantity-tier-persistence.service.ts';

/**
 * The questions of a catalogue page. Its variants ask them together, so each is one statement for the whole page: a
 * statement per variant made a page of 100 wait for the database about 250 times.
 */
const pageRoutine = <const Name extends string>(name: Name) =>
  defineScopedRoutine({
    name,
    ownerModuleKey: 'commerce.pricing',
    parameters: [
      { source: 'tenantId', type: 'uuid' },
      { source: 'legalEntityId', type: 'uuid' },
      { source: 'input', type: 'jsonb' },
    ],
    // One row holds the answers in the order asked.
    resultSchema: Schema.Struct({ payload: Schema.Array(Schema.Unknown) }),
    routineKey: `pricing.${name.replaceAll('_', '-')}`,
    schema: 'pricing',
  });
const lookupExactCurrentPrices = pageRoutine('lookup_exact_current_prices_v1');
const readCurrentQuantityTierSets = pageRoutine('read_current_quantity_tier_sets_v1');

const caused = <Failure extends object>(failure: Failure, cause: unknown): Failure =>
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
const priceUnavailable = (cause: unknown) =>
  caused(new PricePersistenceUnavailable({ reason: 'Pricing Price storage could not be verified' }), cause);
const tiersUnavailable = (cause: unknown) =>
  caused(
    new QuantityTierPersistenceUnavailable({ reason: 'Pricing Quantity Tier storage could not be verified' }),
    cause,
  );

/** The most variants of one page, and so the most askers of one statement. */
export const CATALOG_PAGE_ASKERS = 100;

/**
 * Askers that arrive together share one statement; each decodes its own answer, so an unreadable one fails alone. The
 * statement runs in an asker's own fiber: a page that is no longer wanted cancels it instead of holding its connection.
 */
const askedTogether = <Input, Output, Failure>(
  transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
  routine: ReturnType<typeof pageRoutine>,
  outcome: Schema.ConstraintDecoder<Output>,
  unavailable: (cause: unknown) => Failure,
) => {
  const decode = Schema.decodeUnknownEffect(outcome);
  const ask = openAlternativeQueries(
    (inputs: readonly Input[]) =>
      transaction.invoke(routine, [inputs]).pipe(
        Effect.mapError(unavailable),
        Effect.map((rows) => rows[0]?.payload ?? []),
      ),
    CATALOG_PAGE_ASKERS,
  );
  return (input: Input) =>
    ask(input).pipe(Effect.flatMap((answer) => decode(answer).pipe(Effect.mapError(unavailable))));
};

export interface CatalogPageReads {
  readonly lookupExact: ExactPriceLookupPersistence['exactLookup'];
  readonly readCurrentQuantityTierSet: QuantityTierPersistence['readCurrentSet'];
}

export const catalogPageReadsForScope = (transaction: Pick<ScopedTransactionExecutor, 'invoke'>): CatalogPageReads => ({
  lookupExact: askedTogether<
    ExactPriceLookupRequest,
    typeof ExactPriceOwnerLookupResultSchema.Type,
    PricePersistenceUnavailable
  >(transaction, lookupExactCurrentPrices, ExactPriceOwnerLookupResultSchema, priceUnavailable),
  readCurrentQuantityTierSet: askedTogether<
    ReadCurrentQuantityTierSetPersistenceQuery,
    typeof ReadCurrentQuantityTierSetPersistenceOutcomeSchema.Type,
    QuantityTierPersistenceUnavailable
  >(transaction, readCurrentQuantityTierSets, ReadCurrentQuantityTierSetPersistenceOutcomeSchema, tiersUnavailable),
});
