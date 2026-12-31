import type { BulkOwnerActionItemKey } from '@app/shared-contracts/bulk-owner-action';
import { Array as EffectArray, Effect, Result, Schema } from 'effect';

import type { CustomerProfileSourceAssertion } from '../../shared/domain/customer-profile-source.ts';
import { ProfilePersistenceDependencyFailure } from '../persistence/profile-persistence.ts';
import { stableRevision } from '../stable-revision.ts';
import type { SourceProfileItemSavepoints } from './source-profile-item-savepoints.service.ts';

/** What the bulk source Profile commands share, whichever Profile an item makes. */

/** How many items one owner is asked about at a time where no set call can answer for them all. */
export const ITEM_QUESTION_CONCURRENCY = 4;

interface BulkItem<Payload> {
  readonly itemKey: BulkOwnerActionItemKey;
  readonly payload: Payload & { readonly source?: CustomerProfileSourceAssertion };
}
/** A single command's own typed rejection; one that may pass is `retryable`. */
interface SourceProfileRejection {
  readonly code: string;
  readonly retryable: boolean;
}

/** One item's own content: the owners' answers prepared for it are kept under it. */
export const itemRevision = <Payload>({ itemKey, payload }: BulkItem<Payload>) => stableRevision({ itemKey, payload });

/** A failure of an owner dependency that says nothing about the customer. */
export const itemDependencyFailure = (cause: unknown) =>
  Object.defineProperty(
    new ProfilePersistenceDependencyFailure({ reason: 'Current source owner authority is unavailable' }),
    'cause',
    { configurable: true, value: cause },
  );

/**
 * The invocation id the Profile rows of one item carry: the items of a bulk call share one Core invocation, so each gets
 * an id of its own that only this invocation and this item can have.
 */
const itemInvocationId = (actionInvocationId: string, itemKey: string): string => {
  const digest = stableRevision({ actionInvocationId, itemKey });
  const variant = ['8', '9', 'a', 'b'][Number.parseInt(digest[16] ?? '0', 16) % 4] ?? '8';
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
};

interface SingleCommand<Rejection> {
  /** The single command's own rejection when the call as a whole could not run its items. */
  readonly persistenceUnavailable: (cause: ProfilePersistenceDependencyFailure) => Rejection;
  readonly rejection: Schema.Schema<Rejection>;
}

/** One item's end as its answer; a failure that is not the single command's own rejection ends the call. */
const answerItem = Effect.fn('SourceProfileItemAnswers.answer')(function* answerItem<
  Value,
  Failure,
  Rejection extends SourceProfileRejection,
>(
  itemKey: BulkOwnerActionItemKey,
  end: Result.Result<Value, Failure>,
  rejection: SingleCommand<Rejection>['rejection'],
) {
  if (Result.isSuccess(end)) {
    return { itemKey, outcome: 'COMPLETED' as const, result: end.success };
  }
  const { failure } = end;
  if (!Schema.is(rejection)(failure)) {
    return yield* Effect.fail(failure);
  }
  if (!failure.retryable) {
    return { itemKey, outcome: 'REFUSED' as const, refusal: failure };
  }
  yield* Effect.logWarning('An item of a bulk Profile command was rolled back', { code: failure.code, itemKey });
  return { itemKey, outcome: 'UNAVAILABLE' as const };
});

/**
 * Each register the items name is locked once, before the first item, and every item then runs in its own savepoint. A
 * call that settled no item fails with the first item's own rejection, so nothing is committed under its key.
 */
export const runSourceProfileItems = Effect.fn('SourceProfileItemAnswers.run')(function* run<
  Payload,
  Value,
  Failure,
  Requirements,
  Rejection extends SourceProfileRejection,
>(
  call: Readonly<{
    actionInvocationId: string;
    items: readonly BulkItem<Payload>[];
    savepoints: typeof SourceProfileItemSavepoints.Service;
    tenantId: string;
  }>,
  command: SingleCommand<Rejection>,
  attempt: (item: BulkItem<Payload>, actionInvocationId: string) => Effect.Effect<Value, Failure, Requirements>,
) {
  const { actionInvocationId, items, savepoints, tenantId } = call;
  const ended = yield* savepoints
    .attemptEach(
      tenantId,
      items.flatMap(({ payload: { source } }) => (source === undefined ? [] : [source])),
      items,
      (item) => attempt(item, itemInvocationId(actionInvocationId, item.itemKey)),
    )
    .pipe(
      Effect.catchTag('ProfilePersistenceDependencyFailure', (cause) =>
        Effect.fail(command.persistenceUnavailable(cause)),
      ),
    );
  const answers = yield* Effect.forEach(
    EffectArray.zip(items, ended),
    ([{ itemKey }, end]) => answerItem(itemKey, end, command.rejection),
    { concurrency: 1 },
  );
  const [first] = ended;
  if (first !== undefined && Result.isFailure(first) && answers.every(({ outcome }) => outcome === 'UNAVAILABLE')) {
    return yield* Effect.fail(first.failure);
  }
  return answers;
});
