import { ActionAuthorizationPreflightDatabase, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import type {
  ActionPostAttemptHook,
  ActionPostAttemptResult,
  ActionTransactionError,
  OperationContextUnavailable,
  OperationalScope,
} from '@app/core-runtime';
import type { ReservePaymentTermRetirementResult } from '@app/customer-payment-term-contracts/reserve-payment-term-retirement';
import { sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Context, DateTime, Effect, Layer, Match, Option, Predicate, Ref } from 'effect';
import type { Exit } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type {
  PaymentTermAffectedUseAuthority,
  RetirePaymentTermDomainError,
  PaymentTermRetirementAuthority,
} from '../actions/retire-payment-term.action.ts';
import type { RetirePaymentTermPayload, RetirePaymentTermResult } from '../../shared/actions/retire-payment-term.ts';
import { PaymentTermRetirementReservationUnavailable } from '../../shared/domain/payment-term-errors.ts';
import type { PaymentTermRetirementReservationRejected } from '../../shared/domain/payment-term-errors.ts';
import { paymentTermCatalogPersistenceForScope } from '../persistence/payment-term-catalog-persistence.ts';
import type { PaymentTermCatalogPersistence } from '../persistence/payment-term-catalog-persistence.ts';
import { customerPaymentTermRetirementAuthorityFromEnvironment } from './customer-payment-term-retirement.ts';

/**
 * The Customer Context reservation of one Payment Term retirement attempt. Every owner call is a Customer Context
 * Action, which needs the Tenant row that Core holds for the whole Catalog transaction, so none is made inside it:
 * RESERVE runs before the transaction, COMMIT and RELEASE after its outcome is known. The transaction retires only
 * while the term's claim is still the one the attempt reserved under. A later attempt claims the term, waiting for a
 * retirement in progress, before it releases an earlier reservation, so a released reservation never retires a term.
 * Nothing is remembered between attempts: what an attempt does not know it asks the owner for.
 */
type ReservationFailure = PaymentTermRetirementReservationRejected | PaymentTermRetirementReservationUnavailable;
type ReservationInput = Parameters<PaymentTermRetirementAuthority['reserveRetirement']>[0];

export type PaymentTermRetirementGovernance = Exit.Exit<
  Effect.Success<ReturnType<PaymentTermAffectedUseAuthority['verifyRetirementGovernance']>>,
  Effect.Error<ReturnType<PaymentTermAffectedUseAuthority['verifyRetirementGovernance']>>
>;

export interface PaymentTermRetirementAttempt {
  /** Recorded on the term before reserving; every RESERVE key of the attempt starts with it. */
  readonly claimKey: string;
  readonly failure: Option.Option<ReservationFailure>;
  /** The affected-use verdict under the reservation, asked before the transaction and replayed inside it. */
  readonly governance: Option.Option<PaymentTermRetirementGovernance>;
  readonly request: ReservationInput;
  readonly reservation: Option.Option<{
    /** Taken by this attempt, so its rollback releases it; not so the fence of an already retired term. */
    readonly owned: boolean;
    readonly paymentTermResourceIds: readonly string[];
    readonly reservationRef: string;
  }>;
  /** The key of a RESERVE whose answer is not known: the owner may hold a reservation under it. */
  readonly unanswered: Option.Option<string>;
}

/** What each attempt of this process reserved, under the scope Core resolved for it, until its hook runs. */
export class PaymentTermRetirementAttempts extends Context.Service<
  PaymentTermRetirementAttempts,
  {
    readonly get: (scope: OperationalScope) => Effect.Effect<Option.Option<PaymentTermRetirementAttempt>>;
    /** One short Catalog transaction under `scope`, committed before any owner call is made. */
    readonly inCatalog: <Value, Failure>(
      scope: OperationalScope,
      use: (catalog: PaymentTermCatalogPersistence) => Effect.Effect<Value, Failure>,
    ) => Effect.Effect<Value, Failure | ActionTransactionError | EffectDrizzleQueryError | OperationContextUnavailable>;
    readonly put: (scope: OperationalScope, attempt: PaymentTermRetirementAttempt) => Effect.Effect<void>;
    readonly remove: (scope: OperationalScope) => Effect.Effect<void>;
  }
>()(
  '@app/payment-term-catalog/integrations/customer-payment-term-retirement-settlement/PaymentTermRetirementAttempts',
) {}

export const PaymentTermRetirementAttemptsLive = Layer.effect(
  PaymentTermRetirementAttempts,
  Effect.gen(function* makePaymentTermRetirementAttempts() {
    const database = yield* ActionAuthorizationPreflightDatabase;
    const attempts = yield* Ref.make<ReadonlyMap<OperationalScope, PaymentTermRetirementAttempt>>(new Map());
    return {
      get: (scope) => Ref.get(attempts).pipe(Effect.map((current) => Option.fromUndefinedOr(current.get(scope)))),
      inCatalog: (scope, use) =>
        database.transaction((transaction) =>
          transaction
            .execute(
              sql`select set_config('ontos.tenant_id', ${scope.tenantId}, true), set_config('ontos.legal_entity_id', ${scope.legalEntityId ?? ''}, true)`,
              'objects',
            )
            .pipe(
              Effect.andThen(
                paymentTermCatalogPersistenceForScope(
                  scopedRoutineInvokerFromTransaction((statement) => transaction.execute(statement, 'objects'), scope),
                  scope,
                ),
              ),
              Effect.flatMap(use),
            ),
        ),
      put: (scope, attempt) => Ref.update(attempts, (current) => new Map(current).set(scope, attempt)),
      remove: (scope) =>
        Ref.update(attempts, (current) => {
          const next = new Map(current);
          next.delete(scope);
          return next;
        }),
    };
  }),
);

const settled = { _tag: 'Settled' } as const satisfies ActionPostAttemptResult<RetirePaymentTermResult>;

type Attempt = Parameters<
  ActionPostAttemptHook<RetirePaymentTermPayload, RetirePaymentTermResult, RetirePaymentTermDomainError>
>[0];

export const paymentTermRetirementReservationPending = (reason: string) =>
  new PaymentTermRetirementReservationUnavailable({
    code: 'payment_term_retirement_reservation_unavailable',
    reason,
  });

/** The pending failure for `reason`, keeping what caused it out of the serialized error. */
export const pendingBecause = (reason: string) => (cause: unknown) =>
  Object.defineProperty(paymentTermRetirementReservationPending(reason), 'cause', { enumerable: false, value: cause });

/** A bounded retry for a transient owner failure: an operation here is idempotent under its key. */
const retryTransient = <Value>(operation: Effect.Effect<Value, ReservationFailure>) =>
  operation.pipe(
    Effect.retry({
      times: 2,
      while: (error) => Predicate.isTagged(error, 'PaymentTermRetirementReservationUnavailable'),
    }),
  );

/** Only a retirement attempt reserves under a key of this form, and only after it claimed the term. */
const ATTEMPT_KEY_MARKER = ':attempt:';
const MAX_RESERVE_REPEATS = 3;

const sameInstant = (left: string, right: string) =>
  DateTime.toEpochMillis(DateTime.makeUnsafe(left)) === DateTime.toEpochMillis(DateTime.makeUnsafe(right));

type HeldReservation = Pick<
  ReservePaymentTermRetirementResult,
  'effectiveAt' | 'paymentTermResourceIds' | 'reservationRef'
>;

/**
 * The request that settles a reservation as the owner holds it: its terms, instant and reference. Customer Context
 * answers a retried key with the saved reply, so the key names the reservation and is never used before.
 */
const heldByOwner = (input: ReservationInput, held: HeldReservation, nonce: string) => {
  const references = held.paymentTermResourceIds.map((resourceId) => ({ ...input.paymentTermRef, resourceId }));
  return {
    actionInvocationId: `${input.actionInvocationId}:${held.reservationRef}:${nonce}`,
    effectiveAt: held.effectiveAt,
    equivalentPaymentTermRefs: references,
    paymentTermRef: references[0] ?? input.paymentTermRef,
    reason: input.reason,
    reservationRef: held.reservationRef,
  };
};

const lookupLive = (
  authority: PaymentTermRetirementAuthority,
  input: ReservationInput & { readonly creationKey?: string },
  nonce: string,
) =>
  authority.lookupRetirement({ ...input, actionInvocationId: `${input.actionInvocationId}:${nonce}` }).pipe(
    retryTransient,
    Effect.catchTag('PaymentTermRetirementReservationRejected', () =>
      Effect.fail(
        paymentTermRetirementReservationPending('The owner refused to look up the reservation of this Payment Term'),
      ),
    ),
  );

const release = (
  authority: PaymentTermRetirementAuthority,
  input: ReservationInput,
  held: HeldReservation,
  nonce: string,
) =>
  authority.releaseRetirement(heldByOwner(input, held, nonce)).pipe(
    retryTransient,
    Effect.catchTags({
      PaymentTermRetirementReservationRejected: () =>
        Effect.fail(
          paymentTermRetirementReservationPending(
            'The owner refused to release an earlier reservation of this Payment Term',
          ),
        ),
      PaymentTermRetirementReservationUnavailable: () =>
        Effect.fail(
          paymentTermRetirementReservationPending('An earlier reservation on this Payment Term could not be released'),
        ),
    }),
  );

/** Commits the reservation of a retirement the Catalog committed; a refusal stays pending work. */
const commit = (
  authority: PaymentTermRetirementAuthority,
  input: ReservationInput,
  held: HeldReservation,
  nonce: string,
) =>
  authority
    .commitRetirement(heldByOwner(input, held, nonce))
    .pipe(
      Effect.catchTag('PaymentTermRetirementReservationRejected', () =>
        Effect.fail(
          paymentTermRetirementReservationPending(
            'The owner refused to commit the reservation of this committed retirement',
          ),
        ),
      ),
    );

/** The live reservation fences this retirement when it names the term and the very instant it retires at. */
const fences = (live: ReservePaymentTermRetirementResult, input: ReservationInput) =>
  sameInstant(live.effectiveAt, input.effectiveAt) &&
  live.paymentTermResourceIds.includes(input.paymentTermRef.resourceId);

/** The new reservation, or none when the owner refuses because a live one exists. */
const reserveOnce = (
  authority: PaymentTermRetirementAuthority,
  input: ReservationInput,
): Effect.Effect<Option.Option<ReservePaymentTermRetirementResult>, PaymentTermRetirementReservationUnavailable> =>
  retryTransient(authority.reserveRetirement(input)).pipe(
    Effect.asSome,
    Effect.catchTag('PaymentTermRetirementReservationRejected', () =>
      Effect.succeed(Option.none<ReservePaymentTermRetirementResult>()),
    ),
  );

type FenceRequest = Readonly<{
  attempts: PaymentTermRetirementAttempts['Service'];
  authority: PaymentTermRetirementAuthority;
  /** Asks the Catalog whether the term's claim is still this attempt's. */
  claimHeld: Effect.Effect<boolean, PaymentTermRetirementReservationUnavailable>;
  claimKey: string;
  /** A fresh suffix for each owner command that must not replay an earlier one. */
  nonce: Effect.Effect<string>;
  request: ReservationInput;
  scope: OperationalScope;
  termRetired: boolean;
}>;

const takeFence: (fence: FenceRequest, repeatsLeft: number) => Effect.Effect<void, ReservationFailure> = Effect.fn(
  'PaymentTermRetirement.takeFence',
)(function* take(fence: FenceRequest, repeatsLeft: number) {
  const { attempts, authority, claimHeld, claimKey, nonce, request, scope, termRetired } = fence;
  const reserveKey = `${claimKey}:${repeatsLeft}`;
  const intent: PaymentTermRetirementAttempt = {
    claimKey,
    failure: Option.none(),
    governance: Option.none(),
    request,
    reservation: Option.none(),
    unanswered: Option.none(),
  };
  const holding = (held: ReservePaymentTermRetirementResult, owned: boolean) =>
    attempts.put(scope, {
      ...intent,
      reservation: Option.some({
        owned,
        paymentTermResourceIds: held.paymentTermResourceIds,
        reservationRef: held.reservationRef,
      }),
    });
  // Recorded before the call: a lost reply or an interruption after the owner answered can still be found again.
  yield* attempts.put(scope, { ...intent, unanswered: Option.some(reserveKey) });
  const reserved = yield* reserveOnce(authority, { ...request, actionInvocationId: reserveKey });
  if (Option.isSome(reserved)) {
    return yield* holding(reserved.value, true);
  }
  // The owner refused, so it created nothing.
  yield* attempts.put(scope, intent);
  const refused = paymentTermRetirementReservationPending(
    'The Payment Term is reserved by another retirement or an earlier attempt',
  );
  const live = yield* lookupLive(authority, request, yield* nonce);
  if (Option.isNone(live)) {
    // Released between the refusal and the lookup, as an attempt that lost the claim does with its own.
    if (repeatsLeft === 0 || !(yield* claimHeld)) {
      return yield* refused;
    }
    return yield* takeFence(fence, repeatsLeft - 1);
  }
  // The term is already retired at this instant: the reservation is the fence of that retirement.
  if (termRetired) {
    return fences(live.value, request) ? yield* holding(live.value, false) : yield* refused;
  }
  const stale = live.value.lifecycle === 'RESERVED' && live.value.creationKey?.includes(ATTEMPT_KEY_MARKER) === true;
  // Asked after the lookup: while this attempt still holds the claim, whoever made that reservation claimed earlier
  // and can no longer retire the term.
  if (!stale || repeatsLeft === 0 || !(yield* claimHeld)) {
    return yield* refused;
  }
  yield* release(authority, request, live.value, yield* nonce);
  return yield* takeFence(fence, repeatsLeft - 1);
});

/**
 * RESERVE for one attempt that has claimed its term. The key is generated for the attempt, never taken from the
 * caller, so the owner creates a new reservation or refuses; a refusal means a live reservation exists. A stale one
 * is released and RESERVE repeated, as it is when the reservation is gone by the lookup; the fence of a term already
 * retired at this instant is kept, and any other stops the attempt. A lost reply is retried under the same key, which replays what the owner created.
 */
export const reserveFencedRetirement = (fence: FenceRequest) => takeFence(fence, MAX_RESERVE_REPEATS);

/**
 * A committed retirement whose reservation this attempt does not hold: a replay, a restart or another replica. The
 * owner is asked for the live reservation of the retired term; only one naming the retirement instant is committed,
 * and none at all stays pending work, never settled and never a rejection.
 */
const settleFromOwner = Effect.fn('PaymentTermRetirement.settleFromOwner')(function* settleFromOwner(
  attempt: Attempt,
  authority: PaymentTermRetirementAuthority,
  nonce: Effect.Effect<string>,
) {
  const unconfirmed = paymentTermRetirementReservationPending(
    'The owner reservation of this committed retirement cannot be confirmed',
  );
  const input: ReservationInput = {
    actionInvocationId: attempt.actionInvocationId,
    effectiveAt: attempt.payload.effectiveAt,
    equivalentPaymentTermRefs: [attempt.payload.paymentTermRef],
    paymentTermRef: attempt.payload.paymentTermRef,
    reason: attempt.payload.reason,
  };
  const live = yield* lookupLive(authority, input, yield* nonce);
  if (Option.isNone(live) || !fences(live.value, input)) {
    return yield* unconfirmed;
  }
  if (live.value.lifecycle === 'COMMITTED') {
    return settled;
  }
  yield* commit(authority, input, live.value, yield* nonce);
  return settled;
});

const settleCommitted = Effect.fn('PaymentTermRetirement.settleCommitted')(function* settleCommitted(
  attempt: Attempt,
  own: Option.Option<PaymentTermRetirementAttempt>,
) {
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  if (Option.isNone(random)) {
    return yield* paymentTermRetirementReservationPending('The Payment Term retirement settlement is unavailable');
  }
  const nonce = random.value.uuidV4().pipe(Effect.orDie);
  const authority = yield* customerPaymentTermRetirementAuthorityFromEnvironment(attempt.scope);
  const held = own.pipe(
    Option.flatMap(({ request, reservation }) =>
      reservation.pipe(Option.map((value) => ({ held: { ...value, effectiveAt: request.effectiveAt }, request }))),
    ),
  );
  if (Option.isNone(held)) {
    return yield* settleFromOwner(attempt, authority, nonce);
  }
  yield* commit(authority, held.value.request, held.value.held, yield* nonce);
  return settled;
});

/**
 * Releases what a rolled-back attempt took. A RESERVE with no known answer is looked up by its own key: the
 * reservation the owner created is released, and none means the owner never applied it.
 */
const releaseAborted = Effect.fn('PaymentTermRetirement.releaseAborted')(function* releaseAborted(
  attempt: Pick<Attempt, 'scope'>,
  own: PaymentTermRetirementAttempt,
) {
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  if (Option.isNone(random)) {
    return settled;
  }
  const authority = yield* customerPaymentTermRetirementAuthorityFromEnvironment(attempt.scope);
  const { request, reservation, unanswered } = own;
  yield* Effect.gen(function* releaseOwn() {
    if (Option.isSome(reservation) && reservation.value.owned) {
      yield* release(
        authority,
        request,
        { ...reservation.value, effectiveAt: request.effectiveAt },
        yield* random.value.uuidV4().pipe(Effect.orDie),
      );
    }
    if (Option.isSome(unanswered)) {
      // Asked by creation key, never reserved again: an answer that never applied has no reservation to release, and
      // reserving it now would take a new fence on an active term only to release it.
      const found = yield* lookupLive(
        authority,
        { ...request, creationKey: unanswered.value },
        yield* random.value.uuidV4().pipe(Effect.orDie),
      );
      if (Option.isSome(found) && found.value.lifecycle === 'RESERVED') {
        yield* release(authority, request, found.value, yield* random.value.uuidV4().pipe(Effect.orDie));
      }
    }
  }).pipe(
    // The caller keeps the Catalog's own rejection. What stays RESERVED is released by the next attempt on the term.
    Effect.catchTag('PaymentTermRetirementReservationUnavailable', () =>
      Effect.logWarning('A Payment Term retirement reservation was left for the next attempt to release'),
    ),
  );
  return settled;
});

const settledClaimKey = (attempt: Attempt) => `${attempt.actionInvocationId}:settled`;

/**
 * Whether the Catalog recorded this request's retirement as settled by the owner. An unreadable claim says nothing,
 * so the owner is asked as before.
 */
const recordedSettled = (attempt: Attempt, attempts: PaymentTermRetirementAttempts['Service']) =>
  attempts
    .inCatalog(attempt.scope, (catalog) => catalog.lockForRetirement(attempt.payload.paymentTermRef.resourceId))
    .pipe(
      Effect.map((claim) => Option.contains(claim, settledClaimKey(attempt))),
      Effect.orElseSucceed(() => false),
    );

/** Records the settled retirement on the term's claim; a failure only means a later replay asks the owner again. */
const markSettled = (attempt: Attempt, attempts: PaymentTermRetirementAttempts['Service']) =>
  attempts
    .inCatalog(attempt.scope, (catalog) => catalog.markRetirementSettled(attempt.actionInvocationId))
    .pipe(
      Effect.ignore({
        log: 'Warn',
        message: 'A settled Payment Term retirement could not be recorded on its claim',
      }),
    );

const settleAndRecord = (
  attempt: Attempt,
  own: Option.Option<PaymentTermRetirementAttempt>,
  attempts: PaymentTermRetirementAttempts['Service'],
) => settleCommitted(attempt, own).pipe(Effect.tap(() => markSettled(attempt, attempts)));

/**
 * A request interrupted in its preflight: no transaction follows, so nothing it reserved can ever retire the term and
 * what it took is released at once. A reservation the owner may hold without this attempt knowing is looked up by key.
 */
export const releaseInterruptedPreflight = Effect.fn('PaymentTermRetirement.releaseInterruptedPreflight')(
  function* releaseInterruptedPreflight(attempts: PaymentTermRetirementAttempts['Service'], scope: OperationalScope) {
    const own = yield* attempts.get(scope);
    yield* attempts.remove(scope);
    if (Option.isSome(own)) {
      yield* releaseAborted({ scope }, own.value);
    }
  },
);

/**
 * An attempt whose Catalog outcome is not known: the commit acknowledgement was lost, or the request was interrupted.
 * What it reserved is released only once the Catalog proves the retirement cannot commit. Claiming the term waits for a
 * retirement of it in progress; from then on the abandoned attempt no longer holds the claim, so it can never retire
 * the term, and what the Catalog says next is final. A term retired by then is settled from the owner as a replay would
 * be; any other is released. When the claim or the read fails, nothing is decided: the fence stays for the next
 * attempt on the term, which settles it.
 */
const settleUndecided = Effect.fn('PaymentTermRetirement.settleUndecided')(function* settleUndecided(
  attempt: Attempt,
  own: Option.Option<PaymentTermRetirementAttempt>,
  attempts: PaymentTermRetirementAttempts['Service'],
) {
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  if (Option.isNone(own) || Option.isNone(random)) {
    return settled;
  }
  const { request } = own.value;
  const claimKey = `${attempt.actionInvocationId}:cleanup:${yield* random.value.uuidV4().pipe(Effect.orDie)}`;
  const retired = yield* attempts
    .inCatalog(attempt.scope, (catalog) =>
      catalog
        .claimForRetirement(
          request.equivalentPaymentTermRefs.map(({ resourceId }) => resourceId),
          claimKey,
        )
        .pipe(
          Effect.andThen(catalog.getCurrent(request.paymentTermRef.resourceId)),
          Effect.map((current) => Option.exists(current, ({ lifecycle }) => lifecycle.state === 'RETIRED')),
        ),
    )
    .pipe(Effect.option);
  if (Option.isNone(retired)) {
    return settled;
  }
  return yield* (retired.value ? settleCommitted(attempt, Option.none()) : releaseAborted(attempt, own.value)).pipe(
    Effect.catchTag('PaymentTermRetirementReservationUnavailable', ({ reason }) =>
      Effect.logWarning('A Payment Term retirement reservation was left for the next attempt to settle', reason).pipe(
        Effect.as(settled),
      ),
    ),
  );
});

/**
 * Core supplies the attempt and runs this once per attempt and once more on a same-key replay. A commit is settled
 * from what the attempt reserved, or else from the owner; a definite rollback releases only what the attempt itself
 * took. `Indeterminate` and `Interrupted` do not know the Catalog's outcome: they claim the term and read it, then
 * settle or release as that proves; if that fails, the next attempt claims the term and settles what is left.
 */
export const settlePaymentTermRetirementAttempt: ActionPostAttemptHook<
  RetirePaymentTermPayload,
  RetirePaymentTermResult,
  RetirePaymentTermDomainError
> = Effect.fn('PaymentTermRetirement.settleAttempt')(function* settleAttempt(attempt) {
  const attempts = yield* Effect.serviceOption(PaymentTermRetirementAttempts);
  if (Option.isNone(attempts)) {
    return settled;
  }
  const own = yield* attempts.value.get(attempt.scope);
  yield* attempts.value.remove(attempt.scope);
  return yield* Match.value(attempt.outcome).pipe(
    Match.tag('Committed', () => settleAndRecord(attempt, own, attempts.value)),
    // The commit is another attempt's, so what this one reserved says nothing about it. A request the Catalog already
    // recorded as settled is answered from its saved reply, without asking the owner again.
    Match.tag('AlreadyCommitted', () =>
      recordedSettled(attempt, attempts.value).pipe(
        Effect.flatMap((recorded) =>
          recorded ? Effect.succeed(settled) : settleAndRecord(attempt, Option.none(), attempts.value),
        ),
      ),
    ),
    Match.tag('DefinitelyUncommitted', () =>
      Option.isSome(own) ? releaseAborted(attempt, own.value) : Effect.succeed(settled),
    ),
    Match.tags({
      Indeterminate: () => settleUndecided(attempt, own, attempts.value),
      Interrupted: () => settleUndecided(attempt, own, attempts.value),
    }),
    Match.orElse(() => Effect.succeed(settled)),
  );
});
