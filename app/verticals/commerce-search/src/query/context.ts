import type { VerifyGuestDiscoveryCoverageRequest } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import type { GuestStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import { DateTime, Effect, Schema } from 'effect';
import { admitStorefrontGuest } from '../services/guest-admission.ts';
import type { GuestAdmissionContext } from '../services/guest-admission.ts';
import { QueryUnavailable } from './outcome.ts';
import { queryUnavailable, readServingLane } from './slice-directory.ts';
import type { ServingLane, SliceDirectory } from './slice-directory.ts';

export interface DiscoveryContext {
  readonly configurationGeneration: number;
  readonly guest: GuestStorefrontDiscoveryContext;
  readonly lane: ServingLane;
}

export interface DiscoveryContextServices {
  readonly directory: SliceDirectory;
}

export type DiscoveryRunContext<Services extends DiscoveryContextServices = DiscoveryContextServices> =
  GuestAdmissionContext & { readonly transaction: TransactionCapability<Services> };

export const admitDiscoveryGuest = Effect.fn('CommerceSearch.admitDiscoveryGuest')(
  (
    languageTag: string,
    context: GuestAdmissionContext,
    requestedMarketId?: NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']>,
  ) =>
    admitStorefrontGuest(languageTag, context, requestedMarketId).pipe(
      Effect.mapError((failure) =>
        Schema.is(ReadHandlerUnavailable)(failure)
          ? new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true })
          : failure,
      ),
    ),
);

export const readDiscoveryContext = Effect.fn('CommerceSearch.readDiscoveryContext')(function* readDiscoveryContext(
  guest: GuestStorefrontDiscoveryContext,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
) {
  if (guest.nextApplicabilityBoundary !== undefined && DateTime.Order(now, guest.nextApplicabilityBoundary) >= 0) {
    return yield* queryUnavailable(scope, 'GuestBoundaryExpired');
  }
  const serving = yield* readServingLane(guest, directory, scope, now);
  return { ...serving, guest } satisfies DiscoveryContext;
});

/**
 * A blank decision runs only after admission. Continuations take the same path as first pages.
 * `run` is for transaction-local work (such as configuration loading), not delegated owner calls.
 */
export const withDiscoveryContext = Effect.fn('CommerceSearch.withDiscoveryContext')(function* withDiscoveryContext<
  Services extends DiscoveryContextServices,
  A,
  E,
  R,
  B,
>(
  languageTag: string,
  context: DiscoveryRunContext<Services>,
  select: (guest: GuestStorefrontDiscoveryContext) =>
    | { readonly kind: 'empty'; readonly result: B }
    | {
        readonly kind: 'read';
        readonly run: (discovery: DiscoveryContext, services: Services) => Effect.Effect<A, E, R>;
      },
  requestedMarketId?: NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']>,
) {
  const guest = yield* admitDiscoveryGuest(languageTag, context, requestedMarketId);
  const work = select(guest);
  if (work.kind === 'empty') {
    return work.result;
  }
  return yield* context
    .transaction((services, { operationAt }) =>
      readDiscoveryContext(guest, services.directory, context.scope, operationAt).pipe(
        Effect.flatMap((discovery) => work.run(discovery, services)),
      ),
    )
    .pipe(
      Effect.catchIf(
        Schema.is(TransactionAborted),
        Effect.fnUntraced(function* mapAbort(failure) {
          if (failure.reason === 'owner_denied') {
            return yield* new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Discovery denied' });
          }
          return yield* queryUnavailable(context.scope, 'QueryProjectionUnavailable', failure);
        }),
      ),
    );
});

export const establishDiscoveryContext = Effect.fn('CommerceSearch.establishDiscoveryContext')(
  (
    languageTag: string,
    context: DiscoveryRunContext,
    requestedMarketId?: NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']>,
  ) =>
    withDiscoveryContext<DiscoveryContextServices, DiscoveryContext, never, never, never>(
      languageTag,
      context,
      () => ({ kind: 'read', run: (discovery) => Effect.succeed(discovery) }),
      requestedMarketId,
    ),
);
