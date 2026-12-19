import type { VerifyGuestDiscoveryCoverageRequest } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import { GuestStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import { Effect, Exit, Option, Ref, Schema } from 'effect';
import type { DateTime } from 'effect';
import { admitStorefrontGuest, storefrontEdgeRelay } from '../services/guest-admission.ts';
import type { GuestAdmissionContext } from '../services/guest-admission.ts';
import type { CompanyAdmission } from '../services/company-admission.ts';
import type { RetailAdmission } from '../services/retail-admission.ts';
import type { ReleasedPopulationReader } from './released-population.ts';
import { QueryUnavailable } from './outcome.ts';
import { timeGuestPhase } from './guest-timing.ts';
import { queryUnavailable, readServingLane } from './slice-directory.ts';
import type { StorefrontFastHandle } from './fast-path.ts';
import type { GroupHitChecks, GroupRoutineReads } from './group-readers.ts';
import type {
  CompanyLaneKey,
  DiscoveryGroupPointers,
  DiscoveryGuest,
  DiscoveryLaneKey,
  GuestLaneKey,
  ServingLane,
  SliceDirectory,
  StorefrontFenceReads,
} from './slice-directory.ts';

export interface DiscoveryContext {
  /** Only on the coverage path when the same response reads Catalog titles. */
  readonly categoryStamp?: string;
  readonly configurationGeneration: number;
  /**
   * The serving Category and Content group units of the slice, read in the lane's own statement; an asked group
   * without one answers unavailable.
   */
  readonly groupUnits?: DiscoveryGroupPointers;
  readonly guest: DiscoveryGuest;
  readonly lane: ServingLane;
}

export interface DiscoveryContextServices {
  readonly directory: SliceDirectory;
  /** The owners' one keyed group-hit check statement of the fence or recheck transaction; installed in production. */
  readonly groupHits?: GroupHitChecks;
  /** The Category and Content owners' routine reads of Full Search and suggestions; installed in production. */
  readonly groups?: GroupRoutineReads;
  readonly releasedPopulation?: ReleasedPopulationReader;
  /** The storefront fast path's owner-function reads; the production read service factory installs them. */
  readonly storefrontFence?: StorefrontFenceReads;
}

/** What the coverage verifications of a deferred request answered: nothing yet, all CURRENT, or a refusal. */
const CoverageVerdictSchema = Schema.Literals(['none', 'current', 'refused']);
type CoverageVerdict = typeof CoverageVerdictSchema.Type;

/** The lane a deferred request read: none yet, the market it resolved to, or a failed read. */
type LaneRead = { readonly kind: 'unread' | 'failed' } | { readonly kind: 'resolved'; readonly marketId: string };

/** A request that reads its lane before any admission, keyed by the trusted relay alone (P-5). */
export interface DeferredAdmission {
  readonly key: GuestLaneKey;
  readonly lane: Ref.Ref<LaneRead>;
  readonly verdict: Ref.Ref<CoverageVerdict>;
}

export type DiscoveryRunContext<Services extends DiscoveryContextServices = DiscoveryContextServices> =
  GuestAdmissionContext & {
    /** A fresh Customer Context admission of a buyer acting for one company, never an input supplied by the storefront. */
    readonly company?: CompanyAdmission;
    /** Present only inside `withDeferredAdmission`. */
    readonly deferredAdmission?: DeferredAdmission;
    /** Present only inside the storefront fast path: the memoized admission and lane this attempt serves. */
    readonly fast?: StorefrontFastHandle;
    /** A fresh Customer Context admission, never an input supplied by the storefront. */
    readonly retail?: RetailAdmission;
    /**
     * Present only when the caller wants to know it: the Market of the lane the answer is served from, which is the
     * Market the page is verified for. The last lane a run bound stands, so a restarted attempt overwrites an earlier one.
     */
    readonly servedMarket?: Ref.Ref<Option.Option<string>>;
    /** Present only inside `withPublicationRestart`: the serving lane this attempt bound. */
    readonly servedPublication?: Ref.Ref<Option.Option<DiscoveryContext>>;
    readonly transaction: TransactionCapability<Services>;
  };

type RequestedMarketId = NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']>;

/** The Market Customer Context admitted a signed-in shopper for, as the requested Market; a Guest names none. */
export const admittedMarket = ({
  company,
  retail,
}: Pick<DiscoveryRunContext, 'company' | 'retail'>): { readonly requestedMarketId?: RequestedMarketId } => {
  const marketId = company?.context.marketId ?? retail?.context.marketId;
  return marketId === undefined ? {} : { requestedMarketId: marketId };
};

export const admitDiscoveryGuest = Effect.fn('CommerceSearch.admitDiscoveryGuest')(
  (languageTag: string, context: GuestAdmissionContext, requestedMarketId?: RequestedMarketId) =>
    admitStorefrontGuest(languageTag, context, requestedMarketId).pipe(
      timeGuestPhase('guestContext'),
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

const recordLaneRead = (deferred: DeferredAdmission | undefined, read: Exit.Exit<DiscoveryContext, unknown>) =>
  deferred === undefined
    ? Effect.void
    : Ref.set<LaneRead>(
        deferred.lane,
        Exit.isSuccess(read) ? { kind: 'resolved', marketId: read.value.guest.marketId } : { kind: 'failed' },
      );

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

export const canonicalLanguage = (languageTag: string): string | undefined => {
  try {
    return Intl.getCanonicalLocales(languageTag)[0];
  } catch {
    return undefined;
  }
};

/**
 * The Guest lane key an admitted Guest would be served under, from the trusted relay alone. Customer Context admits
 * only this tenant, seller, storefront, B2C channel, canonical language and (when named) market, so the key is exact
 * except for an unnamed market, which the directory resolves only when one live slice exists. It names no company, so
 * it never resolves a company's lane.
 */
export const unadmittedLaneKey = (
  scope: OperationalScope,
  languageTag: string,
  requestedMarketId: RequestedMarketId | undefined,
): Option.Option<GuestLaneKey> => {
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
 * returned. Every other outcome pays the first admission, so a Guest that Customer Context denies or cannot admit is
 * answered exactly as before, and then:
 * - an outcome that did not depend on the lane (blank query) or read the lane the admitted Guest is served under
 *   (named market, or the open market's one live slice is the admitted market) stands as it is: a refused coverage
 *   or an independent owner failure is not run again;
 * - an outcome of an ambiguous lane (an open market whose lane read failed, e.g. several live slices, or resolved
 *   another market than the admitted one) is discarded and the request runs again under the admitted key.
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
  // A business buyer is admitted before anything is read: a company lane is never read on the relay alone.
  const key =
    context.company === undefined ? unadmittedLaneKey(context.scope, languageTag, requestedMarketId) : Option.none();
  if (Option.isNone(key)) {
    return yield* run(context);
  }
  const verdict = yield* Ref.make<CoverageVerdict>('none');
  const lane = yield* Ref.make<LaneRead>({ kind: 'unread' });
  // Assortment verifies the signed registration against both fresh Guest material and the sealed build.
  const deferred = yield* Effect.exit(run({ ...context, deferredAdmission: { key: key.value, lane, verdict } }));
  if ((yield* Ref.get(verdict)) === 'current') {
    return yield* deferred;
  }
  const admitted = yield* admitDiscoveryGuest(languageTag, context, requestedMarketId).pipe(
    timeGuestPhase('admission'),
  );
  const read = yield* Ref.get(lane);
  const ambiguous =
    key.value.marketId === undefined &&
    (read.kind === 'failed' || (read.kind === 'resolved' && read.marketId !== admitted.marketId));
  if (!ambiguous) {
    return yield* deferred;
  }
  // The Guest is admitted: the run reads its lane under the admitted key without a second admission.
  return yield* run({
    ...context,
    deferredAdmission: {
      key: admitted,
      lane: yield* Ref.make<LaneRead>({ kind: 'unread' }),
      verdict: yield* Ref.make<CoverageVerdict>('none'),
    },
  });
});

export const readDiscoveryContext = Effect.fn('CommerceSearch.readDiscoveryContext')(function* readDiscoveryContext(
  key: DiscoveryLaneKey,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
) {
  return (yield* readServingLane(key, directory, scope, now)) satisfies DiscoveryContext;
});

/** The one company's lane key of a fresh admission that names exactly this relay's tenant, seller and storefront. */
const companyLaneKey = (
  { context: admitted, counterpartyId }: CompanyAdmission,
  scope: OperationalScope,
  languageTag: string,
  requestedMarketId: RequestedMarketId | undefined,
): Option.Option<CompanyLaneKey> =>
  admitted.tenantId === scope.tenantId &&
  admitted.sellingLegalEntityId === scope.legalEntityId &&
  admitted.storefrontAppId === scope.trustedStorefrontId &&
  (scope.trustedStorefrontResourceId === undefined ||
    admitted.storefrontApplicationId === scope.trustedStorefrontResourceId) &&
  admitted.channel === 'B2B' &&
  admitted.languageTag === languageTag &&
  admitted.marketId === requestedMarketId &&
  admitted.subject.counterpartyId === counterpartyId
    ? Option.some({
        channel: 'B2B',
        counterpartyId,
        languageTag: admitted.languageTag,
        marketId: admitted.marketId,
        sellingLegalEntityId: admitted.sellingLegalEntityId,
        storefrontAppId: admitted.storefrontAppId,
        tenantId: admitted.tenantId,
      })
    : Option.none();

/**
 * A business buyer reads only the lane of the company Customer Context admitted, never the Guest lane, another
 * company's lane, the fast path or a deferred admission. A company with no serving lane is unavailable.
 */
const withCompanyContext = Effect.fnUntraced(function* withCompanyContext<
  Services extends DiscoveryContextServices,
  A,
  E,
  R,
  B,
>(
  company: CompanyAdmission,
  languageTag: string,
  context: DiscoveryRunContext<Services>,
  select: (key: DiscoveryLaneKey) =>
    | { readonly kind: 'empty'; readonly result: B }
    | {
        readonly kind: 'read';
        readonly run: (discovery: DiscoveryContext, services: Services) => Effect.Effect<A, E, R>;
      },
  requestedMarketId: RequestedMarketId | undefined,
) {
  const key = companyLaneKey(company, context.scope, languageTag, requestedMarketId);
  if (
    Option.isNone(key) ||
    context.retail !== undefined ||
    context.deferredAdmission !== undefined ||
    context.fast !== undefined
  ) {
    return yield* queryUnavailable(context.scope, 'DisclosureContextMismatch');
  }
  const work = select(key.value);
  if (work.kind === 'empty') {
    return work.result;
  }
  return yield* context
    .transaction((services, { operationAt }) =>
      readDiscoveryContext(key.value, services.directory, context.scope, operationAt).pipe(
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
          return yield* queryUnavailable(context.scope, 'TransactionUnavailable', failure);
        }),
      ),
    );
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
  const { company } = context;
  if (company !== undefined) {
    return yield* withCompanyContext(company, languageTag, context, select, requestedMarketId);
  }
  const retail = context.retail?.context;
  if (
    retail !== undefined &&
    (context.deferredAdmission !== undefined ||
      context.fast !== undefined ||
      retail.tenantId !== context.scope.tenantId ||
      retail.sellingLegalEntityId !== context.scope.legalEntityId ||
      retail.storefrontAppId !== context.scope.trustedStorefrontId ||
      (context.scope.trustedStorefrontResourceId !== undefined &&
        retail.storefrontApplicationId !== context.scope.trustedStorefrontResourceId) ||
      retail.marketId !== requestedMarketId ||
      retail.languageTag !== languageTag ||
      retail.visibility !== 'PUBLIC' ||
      retail.channel !== 'B2C')
  ) {
    return yield* queryUnavailable(context.scope, 'DisclosureContextMismatch');
  }
  const key =
    retail === undefined
      ? (context.deferredAdmission?.key ??
        (yield* admitDiscoveryGuest(languageTag, context, requestedMarketId).pipe(timeGuestPhase('admission'))))
      : ({
          channel: retail.channel,
          languageTag: retail.languageTag,
          marketId: retail.marketId,
          sellingLegalEntityId: retail.sellingLegalEntityId,
          storefrontAppId: retail.storefrontAppId,
          tenantId: retail.tenantId,
        } satisfies GuestLaneKey);
  const work = select(key);
  if (work.kind === 'empty') {
    return work.result;
  }
  return yield* context
    .transaction((services, { operationAt }) =>
      readDiscoveryContext(key, services.directory, context.scope, operationAt).pipe(
        Effect.onExit((read) => recordLaneRead(context.deferredAdmission, read)),
        Effect.flatMap((discovery) => work.run(discovery, services)),
      ),
    )
    .pipe(
      (transaction) => (retail === undefined ? transaction.pipe(timeGuestPhase('lane')) : transaction),
      Effect.catchIf(
        Schema.is(TransactionAborted),
        Effect.fnUntraced(function* mapAbort(failure) {
          if (failure.reason === 'owner_denied') {
            return yield* new ReadPermissionDenied({ code: 'read_permission_denied', reason: 'Discovery denied' });
          }
          return yield* queryUnavailable(context.scope, 'TransactionUnavailable', failure);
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
