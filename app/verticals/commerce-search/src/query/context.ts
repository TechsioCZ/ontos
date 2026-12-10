import type { VerifyGuestDiscoveryCoverageRequest } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import { GuestStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import { Effect, Option, Ref, Schema } from 'effect';
import type { DateTime } from 'effect';
import { admitStorefrontGuest, storefrontEdgeRelay } from '../services/guest-admission.ts';
import type { GuestAdmissionContext } from '../services/guest-admission.ts';
import { QueryUnavailable } from './outcome.ts';
import { queryUnavailable, readServingLane } from './slice-directory.ts';
import type { DiscoveryGuest, DiscoveryLaneKey, ServingLane, SliceDirectory } from './slice-directory.ts';

export interface DiscoveryContext {
  readonly configurationGeneration: number;
  readonly guest: DiscoveryGuest;
  readonly lane: ServingLane;
}

export interface DiscoveryContextServices {
  readonly directory: SliceDirectory;
}

/** What the coverage verifications of a deferred request answered: nothing yet, all CURRENT, or a refusal. */
const CoverageVerdictSchema = Schema.Literals(['none', 'current', 'refused']);
type CoverageVerdict = typeof CoverageVerdictSchema.Type;

/** A request that reads its lane before any admission, keyed by the trusted relay alone (P-5). */
export interface DeferredAdmission {
  readonly key: DiscoveryLaneKey;
  readonly verdict: Ref.Ref<CoverageVerdict>;
}

export type DiscoveryRunContext<Services extends DiscoveryContextServices = DiscoveryContextServices> =
  GuestAdmissionContext & {
    /** Present only inside `withDeferredAdmission`. */
    readonly deferredAdmission?: DeferredAdmission;
    readonly transaction: TransactionCapability<Services>;
  };

type RequestedMarketId = NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']>;

export const admitDiscoveryGuest = Effect.fn('CommerceSearch.admitDiscoveryGuest')(
  (languageTag: string, context: GuestAdmissionContext, requestedMarketId?: RequestedMarketId) =>
    admitStorefrontGuest(languageTag, context, requestedMarketId).pipe(
      Effect.mapError((failure) =>
        Schema.is(ReadHandlerUnavailable)(failure)
          ? new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true })
          : failure,
      ),
    ),
);

/** Record one coverage verification of a deferred request; a single refusal decides the request. */
export const recordCoverageVerdict = (deferred: DeferredAdmission | undefined, current: boolean) =>
  deferred === undefined
    ? Effect.void
    : Ref.update(deferred.verdict, (verdict) => (current && verdict !== 'refused' ? 'current' : 'refused'));

const laneKeyFields = GuestStorefrontDiscoveryContextSchema.fields;
const decodeLaneKey = Schema.decodeUnknownOption(
  Schema.Struct({
    channel: laneKeyFields.channel,
    languageTag: laneKeyFields.languageTag,
    marketId: Schema.optionalKey(laneKeyFields.marketId),
    sellingLegalEntityId: laneKeyFields.sellingLegalEntityId,
    storefrontAppId: laneKeyFields.storefrontAppId,
    tenantId: laneKeyFields.tenantId,
  }),
);

const canonicalLanguage = (languageTag: string): string | undefined => {
  try {
    return Intl.getCanonicalLocales(languageTag)[0];
  } catch {
    return undefined;
  }
};

/**
 * The slice key an admitted Guest would be served under, from the trusted relay alone. Customer Context admits only
 * this tenant, seller, storefront, B2C channel, canonical language and (when named) market, so the key is exact
 * except for an unnamed market, which the directory resolves only when one live slice exists.
 */
const unadmittedLaneKey = (
  scope: OperationalScope,
  languageTag: string,
  requestedMarketId: RequestedMarketId | undefined,
): Option.Option<DiscoveryLaneKey> => {
  const relay = storefrontEdgeRelay(scope);
  if (relay === undefined) {
    return Option.none();
  }
  const key = {
    channel: 'B2C',
    languageTag: canonicalLanguage(languageTag),
    sellingLegalEntityId: relay.legalEntityId,
    storefrontAppId: relay.storefrontAppId,
    tenantId: scope.tenantId,
  };
  return decodeLaneKey(requestedMarketId === undefined ? key : { ...key, marketId: requestedMarketId });
};

/**
 * Serve an unambiguous lane on the coverage verification's fresh admission alone (P-5): Assortment re-admits the
 * Guest for exactly the presented slice, market, seller and storefront, checks the material basis against the seal
 * and bounds CURRENT by the admission's boundaries, so a CURRENT answer is the admission the first call would have
 * returned. Every other outcome is decided as the admitted-first path decides it:
 * - a refused or failed coverage verification answers after the first admission, so a Guest that Customer Context
 *   denies is refused exactly as before (every other refusal was already unavailable);
 * - an outcome reached without any coverage verification (blank query, filter-only browse that never pages,
 *   invalid continuation, stale or missing lane, missing adapter, disabled group, an open market with several live
 *   slices) is discarded and the request runs admitted-first.
 */
export const withDeferredAdmission = Effect.fnUntraced(function* withDeferredAdmission<
  Context extends DiscoveryRunContext,
  A,
  E,
  R,
>(
  languageTag: string,
  context: Context,
  requestedMarketId: RequestedMarketId | undefined,
  run: (context: Context) => Effect.Effect<A, E, R>,
) {
  const key = unadmittedLaneKey(context.scope, languageTag, requestedMarketId);
  if (Option.isNone(key)) {
    return yield* run(context);
  }
  const verdict = yield* Ref.make<CoverageVerdict>('none');
  const deferred = yield* Effect.exit(run({ ...context, deferredAdmission: { key: key.value, verdict } }));
  const decided = yield* Ref.get(verdict);
  if (decided === 'current') {
    return yield* deferred;
  }
  if (decided === 'refused') {
    yield* admitDiscoveryGuest(languageTag, context, requestedMarketId);
    return yield* deferred;
  }
  return yield* run(context);
});

export const readDiscoveryContext = Effect.fn('CommerceSearch.readDiscoveryContext')(function* readDiscoveryContext(
  key: DiscoveryLaneKey,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
) {
  return (yield* readServingLane(key, directory, scope, now)) satisfies DiscoveryContext;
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
  select: (key: DiscoveryLaneKey) =>
    | { readonly kind: 'empty'; readonly result: B }
    | {
        readonly kind: 'read';
        readonly run: (discovery: DiscoveryContext, services: Services) => Effect.Effect<A, E, R>;
      },
  requestedMarketId?: RequestedMarketId,
) {
  const key = context.deferredAdmission?.key ?? (yield* admitDiscoveryGuest(languageTag, context, requestedMarketId));
  const work = select(key);
  if (work.kind === 'empty') {
    return work.result;
  }
  return yield* context
    .transaction((services, { operationAt }) =>
      readDiscoveryContext(key, services.directory, context.scope, operationAt).pipe(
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
  (languageTag: string, context: DiscoveryRunContext, requestedMarketId?: RequestedMarketId) =>
    withDiscoveryContext<DiscoveryContextServices, DiscoveryContext, never, never, never>(
      languageTag,
      context,
      () => ({ kind: 'read', run: (discovery) => Effect.succeed(discovery) }),
      requestedMarketId,
    ),
);
