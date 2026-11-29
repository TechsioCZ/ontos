import { findPostgresFailure } from '@app/core-runtime';
import { Option } from 'effect';

import { ContentUnavailable } from '../../shared/content-errors.ts';

const code = 'content_persistence_unavailable';

/**
 * The only way a failed Content statement leaves a repository. It keeps neither the SQL error nor its cause, because
 * a driver error prints the statement's parameters, which may be a Tenant's text.
 */
export const contentPersistenceUnavailable = (failure: Parameters<typeof findPostgresFailure>[0]) =>
  Option.match(findPostgresFailure(failure), {
    onNone: () => new ContentUnavailable({ code }),
    onSome: ({ code: sqlState, constraint }) =>
      new ContentUnavailable(constraint === undefined ? { code, sqlState } : { code, constraint, sqlState }),
  });
