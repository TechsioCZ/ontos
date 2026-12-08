import type { CoreSearchStaffWriterTransaction } from '@app/core-runtime/search/foundation/contracts';
import { Effect, Schema } from 'effect';

import { PriceGroupPersistenceUnavailable } from '../../shared/domain/price-group-errors.ts';
import {
  PriceGroupCodeSchema,
  PriceGroupDefinitionRevisionIdSchema,
  PriceGroupDefinitionRevisionNumberSchema,
  PriceGroupDescriptionSchema,
  PriceGroupIdSchema,
  PriceGroupNameSchema,
  PriceGroupPurposeSchema,
} from '../../shared/domain/price-group.ts';
import { PriceGroupTenantIdSchema } from '../../shared/resources/price-group.ts';
import { readPriceGroupStaffIndexEntriesRoutine } from './scoped-routine.ts';

/*
 * The owner state the OntOS Search staff entry of a Price Group is derived from: its immutable
 * business code and every accepted definition revision in revision order, read through the owner
 * routine of the transaction's Tenant. Every row is bound to that Tenant before it is used; a row of
 * another Tenant is an unavailable source, never a foreign entry.
 */

/** Price Groups one statement of the source reads at most: a changed set or one rebuild page. */
export const PRICE_GROUP_STAFF_INDEX_SOURCE_LIMIT = 100;

const PriceGroupStaffRevisionSchema = Schema.Struct({
  classificationPurpose: PriceGroupPurposeSchema,
  definitionRevisionId: PriceGroupDefinitionRevisionIdSchema,
  description: PriceGroupDescriptionSchema,
  displayName: PriceGroupNameSchema,
  revisionNumber: PriceGroupDefinitionRevisionNumberSchema,
});
export type PriceGroupStaffRevision = typeof PriceGroupStaffRevisionSchema.Type;

const PriceGroupStaffStateSchema = Schema.Struct({
  businessCode: PriceGroupCodeSchema,
  priceGroupId: PriceGroupIdSchema,
  revisions: Schema.NonEmptyArray(PriceGroupStaffRevisionSchema),
  tenantId: PriceGroupTenantIdSchema,
});
/** One Price Group as its staff entry reads it: identity, business code and accepted revisions in order. */
export type PriceGroupStaffState = typeof PriceGroupStaffStateSchema.Type;

const decodeStates = Schema.decodeUnknownEffect(Schema.Array(PriceGroupStaffStateSchema));

/** What one read of the source selects: exactly the given Price Groups, or one keyset page. */
type PriceGroupStaffIndexSelection =
  | { readonly after?: string; readonly limit: number }
  | { readonly priceGroupIds: readonly string[] };

/** The transaction the source reads in: the owner routine invoker of one Tenant transaction. */
export type PriceGroupStaffIndexSourceTransaction = CoreSearchStaffWriterTransaction;

export interface PriceGroupStaffIndexSource {
  /** The next Price Groups of the Tenant after `after` in Price Group id order, at most `limit`. */
  readonly page: (
    after: string | undefined,
    limit: number,
  ) => Effect.Effect<readonly PriceGroupStaffState[], PriceGroupPersistenceUnavailable>;
  /** The state of exactly the given Price Groups of the Tenant, ordered by Price Group id. */
  readonly states: (
    priceGroupIds: readonly string[],
  ) => Effect.Effect<readonly PriceGroupStaffState[], PriceGroupPersistenceUnavailable>;
}

const unavailable = (reason: string, cause?: unknown): PriceGroupPersistenceUnavailable => {
  const failure = new PriceGroupPersistenceUnavailable({
    code: 'price_group_persistence_unavailable',
    reason,
    retryable: true,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const SOURCE_UNAVAILABLE = 'The Price Group staff search source cannot be read safely';

/**
 * The staff index source of one Tenant transaction. Every answered row names the transaction's
 * Tenant, the rows ascend strictly by Price Group id, and a selection answers exactly the asked
 * Price Groups; anything else refuses the whole read.
 */
export const priceGroupStaffIndexSourceForTransaction = (
  transaction: PriceGroupStaffIndexSourceTransaction,
): PriceGroupStaffIndexSource => {
  const { tenantId } = transaction.scope;
  const read = Effect.fn('PriceGroupStaffIndexSource.read')(function* read(input: PriceGroupStaffIndexSelection) {
    const rows = yield* transaction
      .invoke(readPriceGroupStaffIndexEntriesRoutine, [input])
      .pipe(Effect.mapError((cause) => unavailable(SOURCE_UNAVAILABLE, cause)));
    const states = yield* decodeStates(rows.map(({ payload }) => payload)).pipe(
      Effect.mapError((cause) => unavailable(SOURCE_UNAVAILABLE, cause)),
    );
    const bound = states.every(
      (state, index) =>
        state.tenantId === tenantId && (index === 0 || (states[index - 1]?.priceGroupId ?? '') < state.priceGroupId),
    );
    return bound ? states : yield* unavailable('The Price Group staff search source answered a foreign row');
  });
  const page: PriceGroupStaffIndexSource['page'] = (after, limit) =>
    Number.isInteger(limit) && limit >= 1 && limit <= PRICE_GROUP_STAFF_INDEX_SOURCE_LIMIT
      ? read(after === undefined ? { limit } : { after, limit }).pipe(
          Effect.filterOrFail(
            (states) =>
              states.length <= limit && states.every(({ priceGroupId }) => after === undefined || after < priceGroupId),
            () => unavailable('The Price Group staff search source answered a row outside its page'),
          ),
        )
      : Effect.fail(unavailable('The Price Group staff search page size is out of range'));
  const states: PriceGroupStaffIndexSource['states'] = (priceGroupIds) => {
    const asked = [...new Set(priceGroupIds)].toSorted();
    return asked.length === 0 || asked.length > PRICE_GROUP_STAFF_INDEX_SOURCE_LIMIT
      ? Effect.fail(unavailable('The Price Group staff search selection is out of range'))
      : read({ priceGroupIds: asked }).pipe(
          Effect.filterOrFail(
            (answered) =>
              answered.length === asked.length &&
              answered.every(({ priceGroupId }, index) => priceGroupId === asked[index]),
            () => unavailable('The Price Group staff search source did not answer exactly the asked Price Groups'),
          ),
        );
  };
  return Object.freeze({ page, states });
};
