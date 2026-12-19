import { Match, Schema } from 'effect';
import type { DateTime } from 'effect';

import type { OwnerKey } from '../../domain/context.ts';
import type { OwnerEvidence, Unverifiable } from '../../ports/outcomes.ts';
import { heldCopyOwners } from '../contract-matrix.ts';

/*
 * What every failure of a Content read means for a consumer (#1722, D23 stop rules). The published schemas of
 * `content-contracts` state them; this module is their one translation, so no adapter decides them again.
 *
 * - After ANY failure a held copy of the use, or of the traversal, is not served until a read confirms it: Content may
 *   forbid even a revision that was published before, and the general continuity of #1724 never loosens that.
 * - 403: the caller may not read the context: stop serving everything of that context.
 * - 404: the publication the read is made for is no longer confirmed (a retired application, a channel no longer public,
 *   or a Storefront context its owner no longer confirms), and no change or signal says so: stop serving the whole
 *   context. Content confirms the publication for every scope, so a Tenant or Channel context is answered 404 too.
 * - 503, 500 and no answer: unknown, never an empty selection.
 * - 400 and, for the change feed, 422: the request was refused as stated; nothing was learned, so as for 503.
 * - 422 of the published read: nothing is served for that use. 422 of the set: the cursor is not valid for this context
 *   or filter; start a new traversal without a cursor.
 * - 409 of the change feed: the position belongs to no history of Content; drop what is held and bootstrap again.
 *
 * The status is all a refused read states; no reason code is sent, so none is recorded or invented.
 */

const CONTENT_CHANGES = 'content-changes';
const ContentOperationSchema = Schema.Literals([CONTENT_CHANGES, 'published-content', 'published-content-set']);
export type ContentOperation = typeof ContentOperationSchema.Type;

/** What a failed read is: the status the owner answered, or none when it did not answer. */
export interface ContentFailure {
  /** The request carried a cursor (set) or a position (changes), so a refusal can mean that one is no longer valid. */
  readonly continued: boolean;
  readonly operation: ContentOperation;
  /** The HTTP status of the problem; `undefined` when there was no answer (timeout, transport failure, no credential). */
  readonly status: number | undefined;
}

/** What the consumer must do. Every one of them also discards what it holds for the context or use. */
const ContentStopRuleSchema = Schema.Union([
  Schema.TaggedStruct('StopWholeContext', {
    because: Schema.Literals(['CALLER_REFUSED', 'PUBLICATION_NOT_CONFIRMED']),
  }),
  Schema.TaggedStruct('NothingForUse', {}),
  Schema.TaggedStruct('RestartTraversal', {}),
  Schema.TaggedStruct('DropAndBootstrap', {}),
  Schema.TaggedStruct('NotAdmitted', {}),
  Schema.TaggedStruct('NothingLearned', { because: Schema.Literals(['REQUEST_REFUSED', 'OWNER_UNAVAILABLE']) }),
  Schema.TaggedStruct('OwnerContradictsContract', {}),
]);
export type ContentStopRule = typeof ContentStopRuleSchema.Type;

/** Every failure forbids a held copy until a read confirms it. It is a constant of the owner's contract, not a choice. */
export const HELD_COPY_AFTER_FAILURE = 'NOT_SERVED_UNTIL_CONFIRMED' as const;

/**
 * The held-copy rule of an owner, read from the owner contract matrix (only Content states it, D23). The continuity of
 * #1724 reads it from here, so an output built from Content evidence is never continued after a Content failure.
 */
export const heldCopyRuleOf = (owner: OwnerKey): typeof HELD_COPY_AFTER_FAILURE | undefined =>
  heldCopyOwners.has(owner) ? HELD_COPY_AFTER_FAILURE : undefined;

const unlearned = (
  because: Extract<ContentStopRule, { readonly _tag: 'NothingLearned' }>['because'],
): ContentStopRule => ({
  _tag: 'NothingLearned',
  because,
});

const NOT_CONFIRMED: ContentStopRule = { _tag: 'StopWholeContext', because: 'PUBLICATION_NOT_CONFIRMED' };
const CONTRADICTION: ContentStopRule = { _tag: 'OwnerContradictsContract' };

const onUnprocessable = ({ continued, operation }: ContentFailure): ContentStopRule =>
  Match.value(operation).pipe(
    Match.withReturnType<ContentStopRule>(),
    Match.when('published-content', () => ({ _tag: 'NothingForUse' })),
    // A refused cursor is restartable once; a refusal of a request that had none cannot be repaired by repeating it.
    Match.when('published-content-set', () =>
      continued ? { _tag: 'RestartTraversal' } : unlearned('REQUEST_REFUSED'),
    ),
    Match.when(CONTENT_CHANGES, () => unlearned('REQUEST_REFUSED')),
    Match.exhaustive,
  );

const onConflict = ({ operation }: ContentFailure): ContentStopRule =>
  operation === CONTENT_CHANGES ? { _tag: 'DropAndBootstrap' } : CONTRADICTION;

/** The stop rule of a failed read. Total: a status Content does not state for the operation is a contradiction or unknown. */
export const stopRuleOf = (failure: ContentFailure): ContentStopRule => {
  const { status } = failure;
  if (status === undefined) {
    return unlearned('OWNER_UNAVAILABLE');
  }
  return Match.value(status).pipe(
    Match.withReturnType<ContentStopRule>(),
    Match.when(400, () => unlearned('REQUEST_REFUSED')),
    Match.when(401, () => ({ _tag: 'NotAdmitted' })),
    Match.when(403, () => ({ _tag: 'StopWholeContext', because: 'CALLER_REFUSED' })),
    Match.when(404, () => NOT_CONFIRMED),
    Match.when(409, () => onConflict(failure)),
    Match.when(422, () => onUnprocessable(failure)),
    Match.orElse(() => unlearned('OWNER_UNAVAILABLE')),
  );
};

/** Evidence of a refusal: the owner's own entrypoint and the status, which is all a refused read states. */
export const failureEvidence = (failure: ContentFailure, now: DateTime.Utc): OwnerEvidence => {
  const answered = failure.status === undefined ? 'no-answer' : ['http', String(failure.status)].join('-');
  return {
    contractVersion: '1',
    observedAt: now,
    owner: 'CONTENT',
    reference: ['commerce.content.api.', failure.operation, ':', answered].join(''),
  };
};

const contradiction: Unverifiable = {
  _tag: 'Unverifiable',
  detail: 'Content answered with a status its contract does not state for this read',
  reason: 'OWNER_CONFLICT',
};

/**
 * The unverifiable answer of a failure that learned nothing. A rule that has an outcome of its own (a stopped context, a
 * traversal to restart, a position to drop) is handled by the translation of that operation; one that reaches here for
 * an operation that never yields it is the owner contradicting its contract.
 */
export const unverifiableOf = (rule: ContentStopRule): Unverifiable =>
  Match.value(rule).pipe(
    Match.withReturnType<Unverifiable>(),
    Match.tag('NotAdmitted', () => ({
      _tag: 'Unverifiable',
      detail: 'Content did not accept the credential of Channel Publication',
      reason: 'NOT_ADMITTED',
    })),
    Match.tag('NothingLearned', ({ because }) => ({
      _tag: 'Unverifiable',
      detail:
        because === 'REQUEST_REFUSED'
          ? 'Content refused the request as stated; nothing was learned'
          : 'Content did not answer; what it would answer is unknown',
      reason: because === 'REQUEST_REFUSED' ? 'INDETERMINATE' : 'OWNER_UNAVAILABLE',
    })),
    Match.tag('NothingForUse', () => ({
      _tag: 'Unverifiable',
      detail: 'Content refuses to answer this use (its text is too large to answer); nothing is served for it',
      reason: 'INDETERMINATE',
    })),
    Match.orElse(() => contradiction),
  );
