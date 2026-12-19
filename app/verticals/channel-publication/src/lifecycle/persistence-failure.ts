import { findPostgresFailure } from '@app/core-runtime';
import { Effect, Option } from 'effect';

import { LifecycleUnavailable } from '../../shared/lifecycle-errors.ts';

export type PersistenceFailure = Parameters<typeof findPostgresFailure>[0];

/** Logs the violated constraint and SQLSTATE of a failed statement, and nothing else of it. */
export const logPersistenceFailure = (message: string, failure: PersistenceFailure) =>
  Effect.logWarning(message).pipe(
    Effect.annotateLogs(
      Option.match(findPostgresFailure(failure), {
        onNone: () => ({}),
        onSome: ({ code, constraint }) => ({ constraint, sqlState: code }),
      }),
    ),
  );

const unavailableAfterLogging = (failure: PersistenceFailure) =>
  logPersistenceFailure('A publication lifecycle statement failed', failure).pipe(
    Effect.andThen(Effect.fail(new LifecycleUnavailable({ code: 'lifecycle_persistence_unavailable' }))),
  );

/**
 * The only way a failed lifecycle statement leaves a service. The error keeps neither the SQL error nor its cause,
 * because a driver error prints the statement's parameters. The violated constraint and SQLSTATE go to the log only.
 */
export const withLifecyclePersistenceFailure = <Value, Failure extends PersistenceFailure, Requirements>(
  statements: Effect.Effect<Value, Failure, Requirements>,
) => statements.pipe(Effect.matchEffect({ onFailure: unavailableAfterLogging, onSuccess: Effect.succeed }));
