import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Array as EffectArray, Effect, Result, Schema } from 'effect';

import type { BulkOwnerActionAnswer, BulkOwnerActionItemKey } from '@app/shared-contracts/bulk-owner-action';
import { PartyContactPointPersistenceUnavailable } from '../../shared/domain/contact-point-errors.ts';
import { CounterpartyPersistenceUnavailable } from '../../shared/domain/counterparty-errors.ts';
import { PartyPersistenceUnavailable } from '../../shared/domain/identity-contracts.ts';
import type { PartyPersistenceUnavailableError } from '../../shared/domain/identity-contracts.ts';
import {
  PartyAliasResolutionBrokenChain,
  PartyAliasResolutionCrossTenant,
  PartyAliasResolutionCycle,
  PartyAliasResolutionUnavailable,
} from '../../shared/domain/merge-alias-resolution.ts';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { withPreparedPartySourceDecisions } from './party-client-source-evidence.service.ts';
import type { PreparedPartySourceDecisions } from './party-client-source-evidence.service.ts';
import { withPartyBulkItem } from './party-client-source-privacy.service.ts';
import { holdingTenantIdentityWrites } from './party-identifier-claim.service.ts';
import { PartyItemSavepoints } from './party-item-savepoints.service.ts';

/** The failures a single command answers with 503. One Party whose alias chain is broken keeps no other item waiting. */
const isUnavailable = Schema.is(
  Schema.Union([
    PartyPersistenceUnavailable,
    CounterpartyPersistenceUnavailable,
    PartyContactPointPersistenceUnavailable,
    PartyAliasResolutionBrokenChain,
    PartyAliasResolutionCrossTenant,
    PartyAliasResolutionCycle,
    PartyAliasResolutionUnavailable,
  ]),
);

/** One item of a bulk Party Action: the single command, the key it was sent under and the id its rows carry. */
export interface PartyBulkItemInput<Payload> {
  readonly actionInvocationId: string;
  readonly itemKey: string;
  readonly payload: Payload;
}

interface PartyBulkItemsInput<Payload, RefusalSchema extends Schema.Constraint> {
  readonly actionInvocationId: string;
  readonly items: readonly { readonly itemKey: BulkOwnerActionItemKey; readonly payload: Payload }[];
  /** The failures that are the single command's final answers. */
  readonly refusals: RefusalSchema;
}
/** Runs the items of one bulk Party Action; `partyBulkItemsForTransaction` states what it guarantees. */
export type RunPartyBulkItems = <Payload, RefusalSchema extends Schema.Constraint, Value, Failure, Requirements>(
  input: PartyBulkItemsInput<Payload, RefusalSchema>,
  attempt: (item: PartyBulkItemInput<Payload>) => Effect.Effect<Value, Failure, Requirements>,
) => Effect.Effect<
  readonly BulkOwnerActionAnswer<Value, RefusalSchema['Type']>[],
  Failure | PartyPersistenceUnavailableError,
  Requirements
>;

/** One item's end as its answer; a failure that is neither a refusal nor a passing unavailability ends the call. */
const answerItem = Effect.fn('PartyBulkItems.answer')(function* answerItem<
  Value,
  Failure,
  RefusalSchema extends Schema.Constraint,
>(
  itemKey: BulkOwnerActionItemKey,
  end: Result.Result<Value, Failure>,
  refusals: RefusalSchema,
): Effect.fn.Return<BulkOwnerActionAnswer<Value, RefusalSchema['Type']>, Failure> {
  if (Result.isSuccess(end)) {
    return { itemKey, outcome: 'COMPLETED', result: end.success };
  }
  const { failure } = end;
  if (Schema.is(refusals)(failure)) {
    return { itemKey, outcome: 'REFUSED', refusal: failure };
  }
  if (!isUnavailable(failure)) {
    return yield* Effect.fail(failure);
  }
  yield* Effect.logWarning('An item of a bulk Party command was rolled back', { itemKey });
  return { itemKey, outcome: 'UNAVAILABLE' };
});

/**
 * The tenant's identity write lock is taken once, before the first item, and every item then runs in its own savepoint
 * with the Privacy decisions prepared for it. An item ends as the single command's result, as its typed refusal, or as
 * unavailable; any other failure is not the item's and ends the call. A call that settled no item fails with the first
 * item's own failure, so nothing is committed under its key.
 */
export const partyBulkItemsForTransaction = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  entrypointKey: string,
  decisions: ReadonlyMap<string, PreparedPartySourceDecisions>,
): Effect.Effect<RunPartyBulkItems, never, PartyItemSavepoints> =>
  PartyItemSavepoints.pipe(
    Effect.service,
    Effect.map((savepoints): RunPartyBulkItems =>
      Effect.fn('PartyBulkItems.run')(function* runItems<
        Payload,
        RefusalSchema extends Schema.Constraint,
        Value,
        Failure,
        Requirements,
      >(
        input: PartyBulkItemsInput<Payload, RefusalSchema>,
        attempt: (item: PartyBulkItemInput<Payload>) => Effect.Effect<Value, Failure, Requirements>,
      ) {
        const ended = yield* savepoints
          .attemptEach(input.items, ({ itemKey, payload }) =>
            attempt({
              actionInvocationId: bulkOwnerActionItemInvocationId(input.actionInvocationId, itemKey),
              itemKey,
              payload,
            }).pipe(
              withPreparedPartySourceDecisions(decisions.get(itemKey) ?? new Map()),
              withPartyBulkItem({ entrypointKey, itemKey }),
            ),
          )
          .pipe(holdingTenantIdentityWrites(transaction, scope.tenantId));
        const answers = yield* Effect.forEach(
          EffectArray.zip(input.items, ended),
          ([{ itemKey }, end]) => answerItem(itemKey, end, input.refusals),
          { concurrency: 1 },
        );
        const [first] = ended;
        if (
          first !== undefined &&
          Result.isFailure(first) &&
          answers.every(({ outcome }) => outcome === 'UNAVAILABLE')
        ) {
          return yield* Effect.fail(first.failure);
        }
        return answers;
      }),
    ),
  );
