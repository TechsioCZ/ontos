import { DateTime } from 'effect';

import { matchesMarketPredicate } from '../../shared/apis/eligible-market-tuples.ts';
import type { EligibleMarketTuplesRequest } from '../../shared/apis/eligible-market-tuples.ts';
import type { B2bProjectionMarketTupleRequest } from '../../shared/apis/b2b-projection-market-tuple.ts';
import type {
  GuestProjectionMarketTupleIneligibility,
  GuestProjectionMarketTupleRequest,
  GuestProjectionMarketTupleUnavailability,
} from '../../shared/apis/guest-projection-market-tuple.ts';
import type { EligibleMarketTuple, MarketLifecycle } from '../../shared/market-contracts.ts';
import { resolveCommerceMarket } from '../domain/market-resolution.ts';
import type { MarketEligibilitySnapshot } from '../domain/market-resolution.ts';

/** The exact projection request of either Channel's read: both publish the same request shape. */
export type ProjectionMarketTupleRequest = B2bProjectionMarketTupleRequest | GuestProjectionMarketTupleRequest;
/** Both Channels' contracts publish the same ineligibility and unavailability literals. */
type ProjectionMarketTupleIneligibility = GuestProjectionMarketTupleIneligibility;
type ProjectionMarketTupleUnavailability = GuestProjectionMarketTupleUnavailability;

/** One Channel's projection read: the Channel it certifies and the outcome names its contract publishes. */
export interface ProjectionMarketTupleSpec<
  Channel extends 'B2B' | 'B2C',
  Current extends string,
  NotEligible extends string,
  Unavailable extends string,
> {
  readonly channel: Channel;
  readonly outcomes: {
    readonly current: Current;
    readonly notEligible: NotEligible;
    readonly unavailable: Unavailable;
  };
}

const liveResolvedOutcome = 'MARKET_RESOLVED';

const databaseStatement = 'DATABASE_STATEMENT';

/** Only the atomic projection adapter may attest this time basis. */
export interface ProjectionMarketSnapshot extends MarketEligibilitySnapshot {
  readonly timeBasis: typeof databaseStatement;
}

export type ProjectionSnapshotInput =
  | ProjectionMarketSnapshot
  | (MarketEligibilitySnapshot & { readonly timeBasis?: never });

interface OwnerRef {
  readonly resourceId: string;
  readonly tenantId: string;
}

interface SnapshotStamp {
  readonly completenessEvidence: MarketEligibilitySnapshot['completenessEvidence'];
  readonly effectiveAt: DateTime.Utc;
  readonly evaluatedAt: DateTime.Utc;
  readonly nextApplicabilityBoundary?: DateTime.Utc;
}

/** The answers of one Channel's projection read, in the spelling its contract publishes. */
export type ProjectionMarketTupleAnswer<
  Channel extends 'B2B' | 'B2C',
  Current extends string,
  NotEligible extends string,
  Unavailable extends string,
> =
  | (SnapshotStamp & {
      readonly outcome: Current;
      readonly tuple: Pick<
        EligibleMarketTuple,
        'associationRef' | 'associationRevision' | 'marketDefinitionRevisionRef' | 'marketRef' | 'sellingLegalEntityRef'
      > & {
        readonly channel: Channel;
        readonly languageTag: string;
        readonly storefrontRef: ProjectionMarketTupleRequest['storefrontRef'];
      };
    })
  | (SnapshotStamp & {
      readonly cause: ProjectionMarketTupleIneligibility;
      readonly marketLifecycle?: MarketLifecycle;
      readonly outcome: NotEligible;
      readonly selection: Pick<ProjectionMarketTupleRequest, 'languageTag' | 'marketRef'>;
    })
  | {
      readonly outcome: Unavailable;
      readonly reason: ProjectionMarketTupleUnavailability;
      readonly retryable: true;
    };

const sameRef = (left: OwnerRef, right: OwnerRef): boolean =>
  left.resourceId === right.resourceId && left.tenantId === right.tenantId;

/**
 * The atomic adapter selects and observes facts in one database statement at T. Equal decoded timestamps
 * alone cannot prove atomicity. Both copies of the optional exclusive end must agree and be after T.
 */
const coveredStamp = (snapshot: ProjectionSnapshotInput): SnapshotStamp | undefined => {
  const observed = DateTime.toEpochMillis(snapshot.evaluatedAt);
  const { completenessEvidence, nextApplicabilityBoundary } = snapshot;
  const end = nextApplicabilityBoundary?.pipe(DateTime.toEpochMillis);
  if (
    snapshot.timeBasis !== databaseStatement ||
    DateTime.toEpochMillis(snapshot.effectiveAt) !== observed ||
    DateTime.toEpochMillis(completenessEvidence.observedAt) !== observed ||
    completenessEvidence.nextApplicabilityBoundary?.pipe(DateTime.toEpochMillis) !== end ||
    (end !== undefined && end <= observed)
  ) {
    return undefined;
  }
  const base = {
    completenessEvidence,
    effectiveAt: snapshot.effectiveAt,
    evaluatedAt: snapshot.evaluatedAt,
  };
  return nextApplicabilityBoundary === undefined ? base : { ...base, nextApplicabilityBoundary };
};

/**
 * The exact projection tuple resolver of one Channel. Live admission on that Channel uses the Channel's associations
 * of the Storefront for the requested seller only, with no purchasing subject; the build replays exactly that.
 */
export const projectionMarketTupleResolver = <
  const Channel extends 'B2B' | 'B2C',
  const Current extends string,
  const NotEligible extends string,
  const Unavailable extends string,
>({
  channel,
  outcomes,
}: ProjectionMarketTupleSpec<Channel, Current, NotEligible, Unavailable>) => {
  type Answer = ProjectionMarketTupleAnswer<Channel, Current, NotEligible, Unavailable>;
  type NotEligibleAnswer = Extract<Answer, { readonly cause: ProjectionMarketTupleIneligibility }>;

  /**
   * Replays the live predicate at the already established owner instant, never to load a projection snapshot.
   * Sharing it is what makes the build and the live read hash the same owner rows and see the same boundaries;
   * another seller's rows never enter the answer.
   */
  const snapshotRequest = (
    { sellingLegalEntityRef, storefrontRef }: ProjectionMarketTupleRequest,
    ownerInstant: DateTime.Utc,
  ): EligibleMarketTuplesRequest => ({
    channel,
    effectiveAt: ownerInstant,
    sellingLegalEntityRestriction: sellingLegalEntityRef,
    storefrontRef,
  });

  const answersRequest = (request: ProjectionMarketTupleRequest, snapshot: MarketEligibilitySnapshot): boolean =>
    snapshot.subjectRestrictionStatus !== 'DENIED' &&
    matchesMarketPredicate(snapshot.completenessEvidence, { ...request, channel, effectiveAt: snapshot.effectiveAt });

  const unavailable = (reason: ProjectionMarketTupleUnavailability): Answer => ({
    outcome: outcomes.unavailable,
    reason,
    retryable: true,
  });

  /** A negative names the selection the owner evaluated, so it can never stand for another Market or language. */
  const notEligible = (
    { languageTag, marketRef }: ProjectionMarketTupleRequest,
    stamp: SnapshotStamp,
    cause: ProjectionMarketTupleIneligibility,
  ): NotEligibleAnswer => ({
    ...stamp,
    cause,
    outcome: outcomes.notEligible,
    selection: { languageTag, marketRef },
  });

  const inactive = (
    request: ProjectionMarketTupleRequest,
    stamp: SnapshotStamp,
    marketLifecycle: 'RETIRED' | 'SUSPENDED',
  ): NotEligibleAnswer => ({
    ...notEligible(request, stamp, marketLifecycle === 'RETIRED' ? 'MARKET_RETIRED' : 'MARKET_SUSPENDED'),
    marketLifecycle,
  });

  const current = (
    request: ProjectionMarketTupleRequest,
    stamp: SnapshotStamp,
    tuple: EligibleMarketTuple,
  ): Answer => ({
    ...stamp,
    outcome: outcomes.current,
    tuple: {
      associationRef: tuple.associationRef,
      associationRevision: tuple.associationRevision,
      channel,
      languageTag: request.languageTag,
      marketDefinitionRevisionRef: tuple.marketDefinitionRevisionRef,
      marketRef: tuple.marketRef,
      sellingLegalEntityRef: tuple.sellingLegalEntityRef,
      // The owner predicate reference attested this exact Storefront before any fact was read.
      storefrontRef: request.storefrontRef,
    },
  });

  /**
   * The live admission's own decision for this explicit selection over the same snapshot. Its consistency rule
   * covers every Current association of the seller on the Channel, not only the requested Market, and an explicit
   * selection never falls back to a sole-eligible or first-eligible Market.
   */
  const liveSelection = (
    request: ProjectionMarketTupleRequest,
    snapshot: MarketEligibilitySnapshot,
  ): EligibleMarketTuple | undefined => {
    const live = resolveCommerceMarket({
      request: {
        ...snapshotRequest(request, snapshot.effectiveAt),
        explicitSelection: { marketRef: request.marketRef, sellingLegalEntityRef: request.sellingLegalEntityRef },
      },
      snapshot,
    });
    return live.outcome === liveResolvedOutcome ? live.selectedTuple : undefined;
  };

  /** Why the live admission refused the requested tuple, told from the requested Market's own associations. */
  const refused = (
    request: ProjectionMarketTupleRequest,
    stamp: SnapshotStamp,
    snapshot: MarketEligibilitySnapshot,
  ): Answer => {
    const requested = snapshot.facts.filter(
      ({ tuple }) =>
        tuple.channel === channel &&
        sameRef(tuple.marketRef, request.marketRef) &&
        sameRef(tuple.sellingLegalEntityRef, request.sellingLegalEntityRef),
    );
    const [association] = requested;
    if (association === undefined) {
      return notEligible(request, stamp, 'ASSOCIATION_MISSING');
    }
    const notActive = requested.map(({ lifecycle }) => lifecycle).find((lifecycle) => lifecycle !== 'ACTIVE');
    return notActive === undefined
      ? notEligible(request, stamp, 'ASSOCIATION_AMBIGUOUS')
      : inactive(request, stamp, notActive);
  };

  /**
   * Resolves exactly the requested tuple over one owner snapshot. The snapshot must be the owner's answer to
   * this request's own predicate on the Channel at a single atomic database instant; otherwise nothing is proven and
   * the outcome is unavailable. The tuple is current only when the live admission resolves the same explicit
   * selection from the same snapshot and the Market supports the exact language tag, so the build never certifies a
   * tuple the live read would refuse. There is no sole-eligible or first-eligible default.
   */
  const resolve = (request: ProjectionMarketTupleRequest, snapshot: ProjectionSnapshotInput): Answer => {
    const stamp = coveredStamp(snapshot);
    if (stamp === undefined) {
      return unavailable('OWNER_INSTANT_NOT_COVERED');
    }
    if (!answersRequest(request, snapshot)) {
      return unavailable('SNAPSHOT_NOT_FOR_REQUEST');
    }
    const selected = liveSelection(request, snapshot);
    if (selected === undefined) {
      return refused(request, stamp, snapshot);
    }
    return selected.supportedLocales.includes(request.languageTag)
      ? current(request, stamp, selected)
      : notEligible(request, stamp, 'LOCALE_NOT_SUPPORTED');
  };

  return { resolve, snapshotRequest };
};
