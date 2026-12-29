import {
  OperationContextUnavailable,
  PersistenceFailure,
  ReadHandlerExecutionError,
  ReadHandlerUnavailable,
} from '@app/core-runtime';
import type { OperationalScope, ReadOwnerTransaction, ReadServiceFactory } from '@app/core-runtime';
import { DateTime, Deferred, Effect, Schema } from 'effect';
import { openSharedOwnerRead } from './shared-owner-read.ts';

import type { CurrencySupportPersistence } from '../persistence/currency-support-persistence.ts';
import { currencySupportPersistenceForScope } from '../persistence/currency-support-persistence.ts';
import type { CommercialFeePersistence } from '../services/commercial-fee-persistence.service.ts';
import {
  CommercialFeePersistenceUnavailable,
  commercialFeePersistenceForScope,
} from '../services/commercial-fee-persistence.service.ts';
import type { ContractualDiscountPersistence } from '../services/contractual-discount-persistence.service.ts';
import {
  ContractualDiscountPersistenceUnavailable,
  contractualDiscountPersistenceForScope,
} from '../services/contractual-discount-persistence.service.ts';
import type {
  ExactPriceCandidateSetPersistence,
  ExactPriceLookupPersistence,
} from '../services/price-persistence.service.ts';
import { PricePersistenceUnavailable, pricePersistenceForScope } from '../services/price-persistence.service.ts';
import type { ReadCurrentQuantityTierSetPersistenceQuery } from '../services/quantity-tier-persistence.service.ts';
import {
  QuantityTierPersistenceUnavailable,
  quantityTierPersistenceForScope,
} from '../services/quantity-tier-persistence.service.ts';
import type { ZeroFloorAuthorizationPersistence } from '../services/zero-floor-authorization-persistence.service.ts';
import {
  ZeroFloorAuthorizationPersistenceUnavailable,
  zeroFloorAuthorizationPersistenceForScope,
} from '../services/zero-floor-authorization-persistence.service.ts';

/** Both routines describe the same Price at the same instant. Finish both before consulting Catalog. */
export const tierAuthorityForScope = (transaction: Pick<ScopedTransaction, 'invoke'>, scope: OperationalScope) =>
  Effect.all(
    {
      price: pricePersistenceForScope(transaction, scope),
      tier: quantityTierPersistenceForScope(transaction, scope),
    },
    { concurrency: 2 },
  ).pipe(
    Effect.map(
      ({ price, tier }) =>
        (query: ReadCurrentQuantityTierSetPersistenceQuery) =>
          Effect.all(
            {
              priceSchedule: price.readSchedule(
                query.priceRef,
                DateTime.toDate(DateTime.makeUnsafe(query.effectiveAt)),
              ),
              tierSet: tier.readCurrentSet(query),
            },
            { concurrency: 1 },
          ),
    ),
  );

/** The Pricing owner state a Current Pricing Decision evaluation reads: database only, never a remote owner. */
export interface CurrentPricingDecisionOwnerState {
  readonly currency: Pick<CurrencySupportPersistence, 'loadCurrent'>;
  readonly discount: Pick<ContractualDiscountPersistence, 'readCurrentSet'>;
  readonly fee: Pick<CommercialFeePersistence, 'readCurrentSet'>;
  readonly floor: Pick<ZeroFloorAuthorizationPersistence, 'readCurrentSet'>;
  readonly price: Pick<ExactPriceCandidateSetPersistence, 'readExactCandidateSet'> &
    Pick<ExactPriceLookupPersistence, 'exactLookup'>;
  readonly readTierAuthority: Effect.Success<ReturnType<typeof tierAuthorityForScope>>;
}

/**
 * A currency proof is about a Tenant and instant, never a line. Group siblings before opening the
 * short SQL transaction (historical read, revalidation, proof issuance). Once it starts, no later
 * question may join. The exact-lookup recheck and every final fence still read fresh owner state.
 */
export const alternativeCurrencyReads = (
  load: CurrencySupportPersistence['loadCurrent'],
  scope: OperationalScope,
  compositionRevision: string,
) => {
  type Question = Parameters<typeof load>[0];
  type Outcome = ReturnType<typeof load>;
  const ask = openSharedOwnerRead<Question, Effect.Success<Outcome>>(
    (a, b) => a.tenantId === b.tenantId && a.effectiveAt === b.effectiveAt,
  );
  const read =
    (phase: 'ATTEMPT' | 'VERIFY'): typeof load =>
    (payload) =>
      ask({ compositionRevision, correlation: scope.correlationId, payload, phase, scope }, Effect.yieldNow, () =>
        load(payload),
      );
  return { initial: read('ATTEMPT'), recheck: read('VERIFY') };
};

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/** Owner state bound to one open transaction: an Action, whose whole handler runs inside its transaction. */
export const currentPricingDecisionOwnerStateInTransaction = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
  compositionRevision: string,
): Effect.Effect<CurrentPricingDecisionOwnerState, OperationContextUnavailable> =>
  Effect.all(
    {
      currency: currencySupportPersistenceForScope(transaction, scope, compositionRevision),
      discount: contractualDiscountPersistenceForScope(transaction, scope),
      fee: commercialFeePersistenceForScope(transaction, scope),
      floor: zeroFloorAuthorizationPersistenceForScope(transaction, scope),
      price: pricePersistenceForScope(transaction, scope),
      readTierAuthority: tierAuthorityForScope(transaction, scope),
    },
    { concurrency: 6 },
  );

const shortTransactionReason = 'The short Pricing owner transaction could not be completed';

/** What Core's short owner transaction itself can fail with, apart from the owner port's own failures. */
const ShortTransactionFailureSchema = Schema.Union([
  OperationContextUnavailable,
  ReadHandlerExecutionError,
  ReadHandlerUnavailable,
]);
type ShortTransactionFailure = typeof ShortTransactionFailureSchema.Type;
const isShortTransactionFailure = Schema.is(ShortTransactionFailureSchema);

/** A short owner transaction that could not complete is the reading port's own unavailability. */
const asPortUnavailability =
  <Failure extends object>(make: (reason: string, cause: ShortTransactionFailure) => Failure) =>
  <Value, Own>(effect: Effect.Effect<Value, Own | ShortTransactionFailure>): Effect.Effect<Value, Own | Failure> =>
    Effect.mapError(effect, (failure) =>
      isShortTransactionFailure(failure) ? make(shortTransactionReason, failure) : failure,
    );
const withCause = <Failure extends object>(failure: Failure, cause: ShortTransactionFailure): Failure =>
  Object.defineProperty(failure, 'cause', { value: cause });

/** The most purchases whose first attempts may overlap. Publication has two groups of three. */
export const parallelAlternativePreparations = 6;

/**
 * One queue per SQL operation of one admitted alternatives Read. Siblings ready together share the cost of
 * opening and fencing a transaction, not a result. Close collection before requesting the SQL lane. A later
 * attempt must dispatch again, and no receipt is released until the entire transaction has committed.
 * The first caller runs the transaction inline so cancellation still drains the one lane before finish returns.
 */
export const openAlternativeQueries = <Query, Value, Failure>(
  run: (queries: readonly Query[]) => Effect.Effect<readonly Value[], Failure>,
  most = parallelAlternativePreparations,
) => {
  interface Batch {
    readonly queries: Query[];
    readonly settled: Deferred.Deferred<readonly Value[], Failure>;
  }
  let collecting: Batch | null = null;
  const answerAt = (index: number) => (values: readonly Value[]) => {
    const value = values[index];
    return value === undefined ? Effect.die('Missing Pricing owner answer') : Effect.succeed(value);
  };
  return (query: Query): Effect.Effect<Value, Failure> =>
    Effect.uninterruptibleMask((restore) => {
      if (collecting !== null && collecting.queries.length < most) {
        const index = collecting.queries.push(query) - 1;
        return restore(Deferred.await(collecting.settled).pipe(Effect.flatMap(answerAt(index))));
      }
      const batch: Batch = { queries: [query], settled: Deferred.makeUnsafe() };
      collecting = batch;
      const close = () => {
        if (collecting === batch) {
          collecting = null;
        }
      };
      return restore(
        Effect.yieldNow.pipe(
          Effect.andThen(() => {
            close();
            return run(batch.queries);
          }),
        ),
      ).pipe(
        Effect.onExit((exit) => {
          close();
          return Deferred.done(batch.settled, exit);
        }),
        Effect.flatMap(answerAt(0)),
      );
    });
};

const priceUnavailable = (reason: string, cause: ShortTransactionFailure) =>
  withCause(new PricePersistenceUnavailable({ reason }), cause);

/** Remote calls run outside these short transactions. Final fences are independent of these evaluation reads. */
export const currentPricingDecisionOwnerStatePerRead = (
  ownerTransaction: ReadOwnerTransaction,
  scope: OperationalScope,
  compositionRevision: string,
  alternatives: boolean,
): CurrentPricingDecisionOwnerState => {
  const read = <Port, Query, Value, Failure extends object>(
    portFor: (
      transaction: ScopedTransaction,
      scope: OperationalScope,
    ) => Effect.Effect<Port, OperationContextUnavailable>,
    select: (port: Port) => (query: Query) => Effect.Effect<Value, Failure>,
    unavailable: (reason: string, cause: ShortTransactionFailure) => Failure,
  ) => {
    const onFailure = asPortUnavailability(unavailable);
    const one = (query: Query) => (port: Port) => select(port)(query);
    const many = (queries: readonly Query[]) => (port: Port) =>
      Effect.forEach(queries, select(port), { concurrency: 1 });
    if (!alternatives) {
      return (query: Query) =>
        ownerTransaction((transaction) => portFor(transaction, scope).pipe(Effect.flatMap(one(query)))).pipe(onFailure);
    }
    return openAlternativeQueries((queries: readonly Query[]) =>
      ownerTransaction((transaction) => portFor(transaction, scope).pipe(Effect.flatMap(many(queries)))).pipe(
        onFailure,
      ),
    );
  };
  return {
    currency: {
      loadCurrent: (input) =>
        ownerTransaction((transaction) =>
          currencySupportPersistenceForScope(transaction, scope, compositionRevision).pipe(
            Effect.flatMap((currency) => currency.loadCurrent(input)),
          ),
        ).pipe(asPortUnavailability((reason, cause) => new PersistenceFailure({ cause, reason }))),
    },
    discount: {
      readCurrentSet: read(
        contractualDiscountPersistenceForScope,
        (discount) => discount.readCurrentSet,
        (reason, cause) => withCause(new ContractualDiscountPersistenceUnavailable({ reason }), cause),
      ),
    },
    fee: {
      readCurrentSet: read(
        commercialFeePersistenceForScope,
        (fee) => fee.readCurrentSet,
        (reason, cause) => withCause(new CommercialFeePersistenceUnavailable({ reason }), cause),
      ),
    },
    floor: {
      readCurrentSet: read(
        zeroFloorAuthorizationPersistenceForScope,
        (floor) => floor.readCurrentSet,
        (reason, cause) => withCause(new ZeroFloorAuthorizationPersistenceUnavailable({ reason }), cause),
      ),
    },
    price: {
      exactLookup: read(pricePersistenceForScope, (price) => price.exactLookup, priceUnavailable),
      readExactCandidateSet: read(pricePersistenceForScope, (price) => price.readExactCandidateSet, priceUnavailable),
    },
    readTierAuthority: read(
      tierAuthorityForScope,
      (load) => load,
      (reason, cause) => withCause(new QuantityTierPersistenceUnavailable({ reason }), cause),
    ),
  };
};
