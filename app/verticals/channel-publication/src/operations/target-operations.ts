import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Option } from 'effect';

import { OwnerReadAuthority } from '../owners/authority.ts';
import type { OwnerReadRequester } from '../owners/authority.ts';

import { createTarget } from './create-target.ts';
import { changeExclusion, setCategoryMapping, setOfferOverride, updateConfiguration } from './feed-configuration.ts';
import {
  activateFeed,
  attestRegistrationRelease,
  deactivateFeed,
  recoverTarget,
  requestManualRefresh,
} from './feed-lifecycle.ts';
import { setRefreshInterval } from './refresh-interval-change.ts';

/*
 * The operator operations of Channel Publication (#1743) over one scoped transaction. Every one of them names the
 * Tenant of that transaction and locks the target it changes; who may ask is decided by Core before any of them runs.
 */

/** What an operation takes besides the transaction it is bound to here. */
type Bound<Operation> = Operation extends (transaction: never, ...rest: infer Rest) => object ? Rest : never;

/** An operation that verifies a declared context or a named record asks its owners for the person who runs it. */
const askedBy =
  (requester: OwnerReadRequester | undefined) =>
  <Value, Failure, Requirements>(operation: Effect.Effect<Value, Failure, Requirements>) =>
    requester === undefined
      ? operation
      : operation.pipe(
          Effect.updateService(OwnerReadAuthority, () => Option.some({ _tag: 'Requester' as const, scope: requester })),
        );

export const targetOperationsOver = (transaction: ScopedTransactionExecutor, requester?: OwnerReadRequester) => ({
  activateFeed: (...rest: Bound<typeof activateFeed>) => askedBy(requester)(activateFeed(transaction, ...rest)),
  attestRegistrationRelease: (...rest: Bound<typeof attestRegistrationRelease>) =>
    attestRegistrationRelease(transaction, ...rest),
  changeExclusion: (...rest: Bound<typeof changeExclusion>) =>
    askedBy(requester)(changeExclusion(transaction, ...rest)),
  createTarget: (...rest: Bound<typeof createTarget>) => askedBy(requester)(createTarget(transaction, ...rest)),
  deactivateFeed: (...rest: Bound<typeof deactivateFeed>) => deactivateFeed(transaction, ...rest),
  recoverTarget: (...rest: Bound<typeof recoverTarget>) => askedBy(requester)(recoverTarget(transaction, ...rest)),
  requestManualRefresh: (...rest: Bound<typeof requestManualRefresh>) => requestManualRefresh(transaction, ...rest),
  setCategoryMapping: (...rest: Bound<typeof setCategoryMapping>) =>
    askedBy(requester)(setCategoryMapping(transaction, ...rest)),
  setOfferOverride: (...rest: Bound<typeof setOfferOverride>) =>
    askedBy(requester)(setOfferOverride(transaction, ...rest)),
  setRefreshInterval: (...rest: Bound<typeof setRefreshInterval>) => setRefreshInterval(transaction, ...rest),
  updateConfiguration: (...rest: Bound<typeof updateConfiguration>) =>
    askedBy(requester)(updateConfiguration(transaction, ...rest)),
});
