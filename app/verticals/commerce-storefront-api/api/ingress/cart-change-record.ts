import { executeCartChangeCommitWithAuthorization } from '@app/commerce-cart-contracts/cart-change-commit/client';
import { CartChangeCommitRequestSchema } from '@app/commerce-cart-contracts/cart-change-commit';
import type { StorefrontPublicChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Predicate, Redacted, Schema } from 'effect';

import { callerDelegation } from './cart-composition.ts';
import { callStorefrontOwner } from './channel-gateway.ts';
import { mapChangeRecordFailure } from './owner-outcome-mapping.ts';
import type { ChangeRecord } from './owner-outcome-mapping.ts';
import { ownerOptions } from './product-price-tax.ts';

/** What the Cart says of the key: a record of this request, or that the key belongs to another request of the caller. */
export type CartRecord = ChangeRecord | 'OTHER_INTENT';

/** The versioned change as the edge states it: the Action it will be sent as and the payload of that Action. */
export interface VersionedChangeClaim {
  readonly action: 'change-cart-choice' | 'change-cart-item' | 'confirm-cart-price-terms' | 'remove-cart-item';
  readonly payload: unknown;
}

/** The Cart's not-found: nothing is recorded for this key and content, so the change is a new one. */
const isUnrecorded = <Failure>(failure: Failure) => Predicate.isTagged(failure, 'CartChangeCommitNotFoundProblem');

/**
 * What the Cart recorded for this versioned change under the Idempotency-Key it was sent under (#1973), asked as the
 * customer or visitor who sends it, before the change is judged against a Cart that has moved since. The question states
 * the change exactly as the Action will, so the Cart compares the content it recorded. One read, no Action, no retry; a
 * record the Cart could not answer is refused, never taken for an unrecorded change.
 */
export const cartChangeRecord = Effect.fn('CartsIngress.changeRecord')(function* recordOfCartChange(
  channel: StorefrontPublicChangeChannelContext,
  change: VersionedChangeClaim,
) {
  const request = yield* Schema.decodeUnknownEffect(CartChangeCommitRequestSchema)({
    change,
    idempotencyKey: channel.change.idempotencyKey,
  }).pipe(Effect.catchTag('SchemaError', () => channel.refuse({ code: 'INTERNAL_ERROR' })));
  const delegation = yield* callerDelegation(channel, 'commerce-cart');
  return yield* callStorefrontOwner(
    channel,
    executeCartChangeCommitWithAuthorization(
      request,
      Redacted.value(delegation.authorization),
      channel.correlationId,
      ownerOptions(delegation),
    ).pipe(
      Effect.map(({ state }): CartRecord => state),
      Effect.catchIf(isUnrecorded, () => Effect.succeed<CartRecord>('UNRECORDED')),
    ),
    mapChangeRecordFailure,
  );
});
