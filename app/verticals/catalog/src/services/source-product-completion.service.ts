import { findPostgresFailure } from '@app/core-runtime';
import type { ActionHandlerContext, DomainEventContractMap, DomainEventReference } from '@app/core-runtime';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import type { BulkOwnerActionItemKey } from '@app/shared-contracts/bulk-owner-action';
import { Effect, Option, Result } from 'effect';

import type { CompleteSourceProductPayload } from '../../shared/actions/complete-source-products-bulk.ts';
import type {
  SourceProductReadiness,
  SourceProductReadinessPersistence,
} from '../persistence/source-product-readiness-persistence.ts';
import { CatalogItemSavepoints } from './catalog-item-savepoints.service.ts';

const isSqlState = (code: string) => /^[0-9A-Z]{5}$/u.test(code);

/**
 * Completes the untouched drafts of a call together, in one savepoint, and answers them by the invocation id of their
 * item. A set PostgreSQL fails is rolled back whole and answers none: each of its items is then decided by itself, so
 * one bad item costs no other. No event is stated before the set is written.
 */
export const completeUntouchedDrafts = Effect.fn('SourceProductCompletion.untouched')(function* completeUntouchedDrafts(
  actionInvocationId: string,
  items: readonly { readonly itemKey: BulkOwnerActionItemKey; readonly payload: CompleteSourceProductPayload }[],
  completeUntouched: SourceProductReadinessPersistence['completeUntouched'],
) {
  const { attemptEach } = yield* CatalogItemSavepoints;
  const set = items.map(({ itemKey, payload }) => ({
    actionInvocationId: bulkOwnerActionItemInvocationId(actionInvocationId, itemKey),
    command: payload,
    itemKey: String(itemKey),
  }));
  const [ended] = yield* attemptEach([set], completeUntouched);
  if (ended === undefined || Result.isFailure(ended)) {
    // The failure's own message and cause stay out: a driver error carries the statement and its parameters.
    yield* Effect.logWarning('A set of source Products is completed one by one').pipe(
      Effect.annotateLogs({
        items: items.length,
        sqlState: Option.match(
          ended === undefined ? Option.none() : findPostgresFailure(ended.failure, ({ code }) => isSqlState(code)),
          { onNone: () => 'NONE', onSome: ({ code }) => code },
        ),
      }),
    );
    return new Map<string, SourceProductReadiness>();
  }
  return new Map<string, SourceProductReadiness>(
    set.flatMap(({ actionInvocationId: itemInvocationId, itemKey }) => {
      const completed = ended.success.get(itemKey);
      return completed === undefined ? [] : [[itemInvocationId, completed] as const];
    }),
  );
});

/** Never handed to a collector: what the steps publish is stated from their results, once all of them are done. */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- Core makes a reference only inside a collector, and this one stands for an event that no collector is given; expires: 2027-03-31.
const heldBack: DomainEventReference = Object.create(null);
/**
 * The context of one step of a Product that is completed as a whole. A later step may still refuse, which takes the
 * earlier ones back; an event collected by then would be published of a change that was never made.
 */
export const stepContext = <StepEvents extends DomainEventContractMap, Services>(
  {
    actionInvocationId,
    compositionRevision,
    scope,
  }: Pick<ActionHandlerContext<DomainEventContractMap>, 'actionInvocationId' | 'compositionRevision' | 'scope'>,
  services: Services,
): ActionHandlerContext<StepEvents, Services> => ({
  actionInvocationId,
  addDomainEvent: () => Effect.succeed(heldBack),
  addOutboxMessage: () => Effect.void,
  compositionRevision,
  recordAuditEvidence: () => Effect.void,
  recordDataAccess: () => Effect.void,
  scope,
  services,
});
