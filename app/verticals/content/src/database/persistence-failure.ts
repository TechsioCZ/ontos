import { findPostgresFailure } from '@app/core-runtime';
import { Effect, Option } from 'effect';

import { ContentUnavailable } from '../../shared/content-errors.ts';

/** A stored fact Content cannot answer from: a row that must exist does not, or holds a value no schema reads. */
export const contentPersistenceUnavailable = () => new ContentUnavailable({ code: 'content_persistence_unavailable' });

type PersistenceFailure = Parameters<typeof findPostgresFailure>[0];

const unavailableAfterLogging = (failure: PersistenceFailure) =>
  Effect.logWarning('A Content statement failed').pipe(
    Effect.annotateLogs(
      Option.match(findPostgresFailure(failure), {
        onNone: () => ({}),
        onSome: ({ code, constraint }) => ({ constraint, sqlState: code }),
      }),
    ),
    Effect.andThen(Effect.fail(contentPersistenceUnavailable())),
  );

/**
 * The only way a failed Content statement leaves a repository. The error keeps neither the SQL error nor its cause,
 * because a driver error prints the statement's parameters, which may be a Tenant's text. The violated constraint and
 * SQLSTATE go to the server log only: the error is a response body.
 */
export const withContentPersistenceFailure = <Value, Failure extends PersistenceFailure, Requirements>(
  statements: Effect.Effect<Value, Failure, Requirements>,
) => statements.pipe(Effect.matchEffect({ onFailure: unavailableAfterLogging, onSuccess: Effect.succeed }));
