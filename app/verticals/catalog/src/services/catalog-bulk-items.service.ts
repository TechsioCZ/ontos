import { findPostgresFailure } from '@app/core-runtime';
import type { ActionHandlerContext, DomainEventContractMap } from '@app/core-runtime';
import { bulkOwnerActionAuditEvidence } from '@app/shared-contracts/bulk-owner-action';
import type { BulkOwnerActionAnswer, BulkOwnerActionItemKey } from '@app/shared-contracts/bulk-owner-action';
import {
  bulkOwnerActionItemEvidenceHash,
  bulkOwnerActionItemInvocationId,
} from '@app/shared-contracts/bulk-owner-action-items';
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';

import { CatalogPersistenceUnavailable } from '../persistence/errors.ts';
import { LocalizedFactsPersistenceUnavailable } from '../persistence/localized-product-facts-persistence.ts';
import { SkuPersistenceUnavailable } from '../persistence/sku-persistence.ts';
import { CatalogItemSavepoints } from './catalog-item-savepoints.service.ts';

export { BulkOwnerActionAuditEvidenceSchema } from '@app/shared-contracts/bulk-owner-action';

const UnavailableSchema = Schema.Union([
  CatalogPersistenceUnavailable,
  LocalizedFactsPersistenceUnavailable,
  SkuPersistenceUnavailable,
]);
const isUnavailable = Schema.is(UnavailableSchema);

/** The result of an item could not be kept. Its events are collected by then, so it ends the call and not the item. */
class ItemResultNotKept extends Schema.TaggedError<ItemResultNotKept>()('CatalogBulkItemResultNotKept', {
  cause: Schema.Defect(),
}) {}
const isNotKept = Schema.is(ItemResultNotKept);

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new CatalogPersistenceUnavailable({
      code: 'catalog_persistence_unavailable',
      reason: 'The items of a bulk Catalog command could not be written',
    }),
    'cause',
    { configurable: true, value: cause },
  );

const isSqlState = (code: string) => /^[0-9A-Z]{5}$/u.test(code);
/**
 * Names the item no answer could be given to and PostgreSQL's code for it, when it has one. The failure's own message
 * and cause stay out: a driver error carries the statement and its parameters, which are the payload.
 */
const answerUnavailable = (itemKey: BulkOwnerActionItemKey, failure: typeof UnavailableSchema.Type) =>
  Effect.logWarning('An item of a bulk Catalog command was rolled back').pipe(
    Effect.annotateLogs({
      itemKey,
      sqlState: Option.match(
        findPostgresFailure(failure, ({ code }) => isSqlState(code)),
        { onNone: () => 'NONE', onSome: ({ code }) => code },
      ),
    }),
    Effect.as({ itemKey, outcome: 'UNAVAILABLE' as const }),
  );

/** What the items of a call would each ask alike, read for all of them before the first. */
export interface CatalogBulkReadAhead<Requirements> {
  readonly read: Effect.Effect<void, Error, Requirements>;
  /** The statements `read` sends at least. */
  readonly reads: number;
  /** The statements the items would send without it at most. */
  readonly replaces: number;
}
/**
 * The read, when it sends fewer statements than it replaces; its savepoint is one of them. A read PostgreSQL fails
 * leaves nothing: each item then asks for itself, so one bad item costs no other.
 */
const worthReading = <Requirements>({ read, reads, replaces }: CatalogBulkReadAhead<Requirements>, items: number) =>
  replaces > reads + 1
    ? read.pipe(
        Effect.tapError((failure) =>
          Effect.logWarning('The items of a bulk Catalog command are read one by one').pipe(
            Effect.annotateLogs({
              items,
              sqlState: Option.match(
                findPostgresFailure(failure, ({ code }) => isSqlState(code)),
                { onNone: () => 'NONE', onSome: ({ code }) => code },
              ),
            }),
          ),
        ),
      )
    : undefined;

/** The parts of a call that differ between the bulk Catalog Actions. */
interface CatalogBulkCommand<
  Payload,
  Value,
  Failure,
  RefusalSchema extends Schema.Constraint,
  Events extends DomainEventContractMap,
  Single,
  Requirements,
> {
  readonly ahead?: CatalogBulkReadAhead<Requirements>;
  readonly handle: (
    payload: Payload,
    context: ActionHandlerContext<Events, Single>,
  ) => Effect.Effect<Value, Failure, Requirements>;
  readonly items: readonly { readonly itemKey: BulkOwnerActionItemKey; readonly payload: Payload }[];
  /** The failures that are the single command's final answers. */
  readonly refusals: RefusalSchema;
}

/**
 * Runs the single command for every item, each in its own savepoint, under an invocation id of its own and with its
 * result kept under that id as the single Action keeps it. An item ends as the single command's result, as its typed
 * refusal, or as unavailable; any other failure is not the item's and ends the call. A call that settled no item fails,
 * so nothing is committed under its key.
 */
export const runCatalogBulkItems = Effect.fn('CatalogBulkItems.run')(function* runCatalogBulkItems<
  Payload,
  Value,
  Failure,
  RefusalSchema extends Schema.Constraint,
  Events extends DomainEventContractMap,
  Single extends {
    readonly captureResult: (actionInvocationId: string, result: Value) => Effect.Effect<void, Error>;
  },
  Requirements,
>(
  {
    ahead,
    handle,
    items,
    refusals,
  }: CatalogBulkCommand<Payload, Value, Failure, RefusalSchema, Events, Single, Requirements>,
  context: ActionHandlerContext<Events, Single>,
) {
  const { attemptEach } = yield* CatalogItemSavepoints;
  const evidence = new Map<string, Readonly<Record<string, Schema.Json>>>();
  const attempt = ({ itemKey, payload }: (typeof items)[number]) => {
    const actionInvocationId = bulkOwnerActionItemInvocationId(context.actionInvocationId, itemKey);
    return handle(payload, {
      ...context,
      actionInvocationId,
      recordAuditEvidence: (own) => Effect.sync(() => evidence.set(itemKey, own)),
    }).pipe(
      Effect.tap((result) =>
        context.services
          .captureResult(actionInvocationId, result)
          .pipe(Effect.mapError((cause) => new ItemResultNotKept({ cause }))),
      ),
    );
  };
  const ended = yield* attemptEach(items, attempt, ahead === undefined ? undefined : worthReading(ahead, items.length));
  const isRefusal = Schema.is(refusals);
  const answers = yield* Effect.forEach(
    EffectArray.zip(items, ended),
    ([{ itemKey }, end]): Effect.Effect<
      BulkOwnerActionAnswer<Value, RefusalSchema['Type']>,
      CatalogPersistenceUnavailable
    > => {
      if (Result.isSuccess(end)) {
        return Effect.succeed({ itemKey, outcome: 'COMPLETED', result: end.success });
      }
      const { failure } = end;
      if (isNotKept(failure)) {
        return failure.pipe(unavailable, Effect.fail);
      }
      if (isRefusal(failure)) {
        return Effect.succeed({ itemKey, outcome: 'REFUSED', refusal: failure });
      }
      return isUnavailable(failure) ? answerUnavailable(itemKey, failure) : Effect.fail(unavailable(failure));
    },
    { concurrency: 1 },
  );
  const [first] = ended;
  if (first !== undefined && Result.isFailure(first) && answers.every(({ outcome }) => outcome === 'UNAVAILABLE')) {
    return yield* unavailable(first.failure);
  }
  yield* context.recordAuditEvidence(
    bulkOwnerActionAuditEvidence(answers, bulkOwnerActionItemEvidenceHash(answers, evidence)),
  );
  return { items: answers };
});
