import { GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS } from '@app/shared-contracts';
import { recoverSqlTransactionError } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Cause, Clock, Context, Duration, Effect, Exit, Layer, Predicate, Schedule, Schema } from 'effect';

import { AuthDatabase } from './db/client.ts';
import { gatewayRelayExchanges } from './db/schema.ts';
import type { AuthDatabaseExecutor } from './db/types.ts';

import { GatewayDelegationExchangeReplay } from './gateway-delegation-exchange-replay.ts';
import { GatewayDelegationExchangeUnavailable } from './gateway-delegation-exchange-unavailable.ts';

export { GatewayDelegationExchangeReplay } from './gateway-delegation-exchange-replay.ts';
export { GatewayDelegationExchangeUnavailable } from './gateway-delegation-exchange-unavailable.ts';

export interface GatewayDelegationExchangeInput {
  readonly exchangeId: string;
  readonly expiresAtEpochSeconds: number;
  readonly requestFingerprint: string;
  readonly sourceJti: string;
}

const exchangeInputSchema = Schema.Struct({
  exchangeId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('GatewayDelegationExchangeId')),
  expiresAtEpochSeconds: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
  requestFingerprint: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  sourceJti: Schema.String.check(Schema.isUUID()),
});

/** The longest a reservation may take to land; a slower one is refused as unavailable, never accepted. */
export const GATEWAY_DELEGATION_RESERVATION_TIMEOUT = Duration.seconds(5);
/**
 * How long a slot outlives its exchange: the source clock skew the verifier accepts plus the longest reservation in
 * flight, so a reservation that started before its exchange expired is always compared with the slot it could replay.
 */
export const GATEWAY_DELEGATION_RETENTION_SECONDS =
  GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS + Duration.toSeconds(GATEWAY_DELEGATION_RESERVATION_TIMEOUT);
/** Rows one sweep statement removes at most. */
export const GATEWAY_DELEGATION_SWEEP_BATCH = 256;
/** Sweep statements one background pass runs at most before it waits for the next pass. */
export const GATEWAY_DELEGATION_SWEEP_BATCHES_PER_PASS = 64;
/** The pause between two background sweep passes of one Shell instance. */
export const GATEWAY_DELEGATION_SWEEP_INTERVAL = Duration.seconds(5);

export class GatewayDelegationExchangeLedger extends Context.Service<
  GatewayDelegationExchangeLedger,
  {
    readonly reserve: (
      input: GatewayDelegationExchangeInput,
    ) => Effect.Effect<void, GatewayDelegationExchangeReplay | GatewayDelegationExchangeUnavailable>;
  }
>()('@app/shell-super-app/api/auth/gateway-delegation-exchanges.service/GatewayDelegationExchangeLedger') {}

const unavailable = (cause: unknown) =>
  new GatewayDelegationExchangeUnavailable({ cause, reason: 'Gateway exchange persistence is unavailable' });
const replay = () =>
  new GatewayDelegationExchangeReplay({ reason: 'Gateway exchange has already been reserved or expired' });

const reservedRowsSchema = Schema.Array(Schema.Struct({ accepted: Schema.Boolean, exchange_id: Schema.String }));
const decodeReservedRows = Schema.decodeUnknownEffect(reservedRowsSchema, { onExcessProperty: 'error' });

/**
 * Authentication mechanics only: no token, credential, business payload or permission decision is stored. A
 * reservation is one autocommit insert of its own slot; it never reads, waits for or removes another exchange's slot,
 * so expired slots can neither slow nor refuse it. They are removed off the request path by the bounded sweep. The
 * database clock the sweep judges by admits the slot before the insert and confirms it after, so a Shell clock that
 * lags the database can never re-reserve a slot the sweep has already removed.
 */
export const makeGatewayDelegationExchangeLedger = (
  executor: Pick<AuthDatabaseExecutor, 'execute'>,
): typeof GatewayDelegationExchangeLedger.Service => ({
  reserve: Effect.fn('GatewayDelegationExchangeLedger.reserve')(function* reserve(
    input: GatewayDelegationExchangeInput,
  ) {
    const decoded = yield* Schema.decodeEffect(exchangeInputSchema)(input).pipe(Effect.mapError(unavailable));
    const expiresAtMs = Duration.toMillis(Duration.seconds(decoded.expiresAtEpochSeconds));
    const startedAt = yield* Clock.currentTimeMillis;
    if (expiresAtMs <= startedAt) {
      return yield* replay();
    }
    const expiresAt = sql`to_timestamp(${decoded.expiresAtEpochSeconds}::double precision)`;
    const reserved = yield* executor
      .execute(
        sql`insert into ${gatewayRelayExchanges} (exchange_id, expires_at, request_fingerprint, source_jti)
          select ${decoded.exchangeId}::uuid, ${expiresAt}, ${decoded.requestFingerprint}, ${decoded.sourceJti}::uuid
          where clock_timestamp() < ${expiresAt}
          on conflict (source_jti, exchange_id) do nothing
          returning exchange_id, clock_timestamp() < expires_at as accepted`,
        'objects',
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.flatMap(decodeReservedRows),
        Effect.mapError(unavailable),
        Effect.timeoutOrElse({
          duration: GATEWAY_DELEGATION_RESERVATION_TIMEOUT,
          orElse: () => Effect.fail(unavailable('Gateway exchange reservation timed out')),
        }),
      );
    // A slot that only landed after its exchange stopped being acceptable, on either clock, is not a pass.
    const completedAt = yield* Clock.currentTimeMillis;
    if (reserved.length !== 1 || reserved[0]?.accepted !== true || expiresAtMs <= completedAt) {
      return yield* replay();
    }
    return yield* Effect.void;
  }),
});

/**
 * Removes at most one batch of slots whose exchange ended more than the full retention margin ago, measured on the
 * database clock every Shell instance shares, and answers how many it removed.
 */
export const sweepExpiredGatewayDelegationExchanges = (executor: Pick<AuthDatabaseExecutor, 'execute'>) =>
  executor
    .execute<{ readonly exchange_id: string }>(
      sql`delete from ${gatewayRelayExchanges}
        where (source_jti, exchange_id) in (
          select source_jti, exchange_id from ${gatewayRelayExchanges}
          where expires_at < now() - make_interval(secs => ${GATEWAY_DELEGATION_RETENTION_SECONDS}::integer)
          order by expires_at limit ${GATEWAY_DELEGATION_SWEEP_BATCH}
          for update skip locked
        )
        returning exchange_id`,
      'objects',
    )
    .pipe(
      recoverSqlTransactionError,
      Effect.map((rows) => rows.length),
      Effect.mapError(unavailable),
      Effect.withSpan('GatewayDelegationExchangeLedger.sweep'),
    );

/** One background pass: bounded statements, repeated while a full batch shows a backlog, up to the pass limit. */
export const sweepGatewayDelegationExchangeBacklog = (executor: Pick<AuthDatabaseExecutor, 'execute'>) =>
  sweepExpiredGatewayDelegationExchanges(executor).pipe(
    Effect.repeat({
      times: GATEWAY_DELEGATION_SWEEP_BATCHES_PER_PASS - 1,
      while: (removed) => removed === GATEWAY_DELEGATION_SWEEP_BATCH,
    }),
  );

/** The tag of the first failure or defect of a pass, when it has one; never its statement or parameters. */
const sweepFailureTag = (cause: Cause.Cause<unknown>) => {
  const failure = cause.reasons
    .flatMap((reason) => {
      if (Cause.isFailReason(reason)) {
        return [reason.error];
      }
      return Cause.isDieReason(reason) ? [reason.defect] : [];
    })
    .at(0);
  return Predicate.hasProperty(failure, '_tag') && Predicate.isString(failure._tag) ? failure._tag : undefined;
};

/**
 * One background pass that never ends the sweep: a failed or defective pass is logged without its statement and the
 * next pass runs on schedule; only interruption stops it.
 */
const sweepPass = (executor: Pick<AuthDatabaseExecutor, 'execute'>) =>
  sweepGatewayDelegationExchangeBacklog(executor).pipe(
    Effect.exit,
    Effect.flatMap((exit) => {
      if (Exit.isSuccess(exit)) {
        return Effect.void;
      }
      if (Cause.hasInterruptsOnly(exit.cause)) {
        return Effect.failCause(exit.cause);
      }
      const errorTag = sweepFailureTag(exit.cause);
      return Effect.annotateLogs(
        Effect.logWarning('Gateway exchange sweep failed'),
        errorTag === undefined ? {} : { errorTag },
      );
    }),
  );

/** The ledger with its sweep on a background fiber owned by the layer's scope. */
export const GatewayDelegationExchangeLedgerLive = Layer.effect(
  GatewayDelegationExchangeLedger,
  Effect.gen(function* delegationLedger() {
    const database = yield* AuthDatabase;
    yield* sweepPass(database.executor).pipe(
      Effect.repeat(Schedule.spaced(GATEWAY_DELEGATION_SWEEP_INTERVAL)),
      Effect.forkScoped,
    );
    return makeGatewayDelegationExchangeLedger(database.executor);
  }),
);
