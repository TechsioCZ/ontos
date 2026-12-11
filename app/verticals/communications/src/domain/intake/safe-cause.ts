import { findPostgresFailure } from '@app/core-runtime';
import { Cause, Option, Schema } from 'effect';

/**
 * What a typed "unavailable" error may keep of the failure it replaces.
 *
 * A database or owner failure carries the whole attempted statement: Drizzle's query error message holds the SQL text
 * and every bound parameter, so a failed insert of an intent would put the recipient reference, the contact reference
 * and the owner's mask into any log that prints the error's `cause`. None of that is needed to diagnose an outage, so
 * the cause is REPLACED, never wrapped: only the failure's own kind and, for PostgreSQL, the sanitized SQLSTATE and
 * constraint name that Core extracts. The stored value is a plain object of short literals.
 */
export interface SafeCause {
  readonly constraint?: string;
  readonly kind: string;
  readonly sqlState?: string;
}

const decodeTag = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }));
const decodeName = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));

/**
 * A tag or name is a string its thrower chose, so it is kept only when it reads as an error class: letters only, ending in
 * `Error` or `Failure`, which no address, token or code does. The tags below are the typed failures of the handoff path that
 * end otherwise.
 */
const errorClassName = /^[A-Za-z]{0,72}(?:Error|Failure)$/u;
const KNOWN_KINDS: ReadonlySet<string> = new Set([
  'DocumentOwnerUnavailable',
  'HandoffStoreUnavailable',
  'ProcessingEligibilityUnavailable',
  'ProtectedReleaseUnavailable',
  'RecipientAuthorityUnavailable',
  'SourceOccurrenceUnavailable',
  'TransactionAborted',
]);
const isSafeKind = (kind: string) => KNOWN_KINDS.has(kind) || errorClassName.test(kind);

/** A five character SQLSTATE and a constraint identifier: what PostgreSQL states, never free text of a thrower. */
const sqlStateCode = /^[0-9A-Z]{5}$/u;
const constraintName = /^[a-z][a-z0-9_]{0,62}$/u;

/** The failure's own tag, else its error name, else nothing more: a value is never described by what it contains. */
const kindOf = (cause: unknown): string =>
  decodeTag(cause).pipe(
    Option.map(({ _tag }) => _tag),
    Option.orElse(() => Option.map(decodeName(cause), ({ name }) => name)),
    Option.filter(isSafeKind),
    Option.getOrElse(() => 'unknown'),
  );

export const safeCauseOf = (cause: unknown): SafeCause => {
  const postgres = Option.filter(findPostgresFailure(cause), ({ code }) => sqlStateCode.test(code));
  const kind = kindOf(cause);
  return Option.match(postgres, {
    onNone: () => ({ kind }),
    onSome: ({ code, constraint }) =>
      constraint === undefined || !constraintName.test(constraint)
        ? { kind, sqlState: code }
        : { constraint, kind, sqlState: code },
  });
};

/** A typed failure that keeps only the SAFE kind of the failure it replaces: a failed call can carry the exact request. */
export const failedBecause = <Failure extends object>(failure: Failure, cause: unknown): Failure =>
  Object.defineProperty(failure, 'cause', { enumerable: false, value: safeCauseOf(cause) });

/**
 * What a log may print of a whole Cause: the safe kind of each of its reasons and never a message, a stack or the
 * value itself. A defect of an owner adapter can carry the exact request, a recipient reference or a secret, so the
 * raw Cause is never logged; this summary is.
 */
export interface SafeCauseSummary {
  readonly reasons: readonly (SafeCause & { readonly type: 'Die' | 'Fail' | 'Interrupt' })[];
}

export const safeCauseSummaryOf = (cause: Cause.Cause<unknown>): SafeCauseSummary => ({
  reasons: cause.reasons.map((reason) => {
    if (Cause.isFailReason(reason)) {
      return { ...safeCauseOf(reason.error), type: 'Fail' as const };
    }
    return Cause.isDieReason(reason)
      ? { ...safeCauseOf(reason.defect), type: 'Die' as const }
      : { kind: 'interrupt', type: 'Interrupt' as const };
  }),
});
