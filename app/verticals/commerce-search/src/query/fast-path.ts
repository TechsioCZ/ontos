import type { GuestStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  decodeGuestSearchFenceRow,
  guestSearchFenceVerdict,
} from '@app/catalog-selection-contracts/guest-search-fence';
import type { VerifyGuestDiscoveryCoverageRequest } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import type { ReadPermissionDenied } from '@app/core-runtime';
import type { CoreSearchPublicGenerationPin } from '@app/core-runtime/search/structured/live';
import { TransactionAborted } from '@app/core-runtime/sdk';
import { Context, DateTime, Deferred, Effect, Exit, Layer, Option, Ref, Result, Schema } from 'effect';

import type { CommerceSearchCapabilities } from '../capabilities/registry.ts';
import { readEffectiveConfiguration } from './configuration.ts';
import { copyConfiguration, copyObservation } from './discovery-pipeline.ts';
import type {
  EffectiveConfigurationCache,
  EffectiveSearchConfiguration,
  QueryConfigurationReads,
} from './configuration.ts';
import { admitDiscoveryGuest, readDiscoveryContext, unadmittedLaneKey } from './context.ts';
import type { DiscoveryContext, DiscoveryContextServices, DiscoveryRunContext } from './context.ts';
import { QueryUnavailable } from './outcome.ts';
import { releaseProof, sameIdentity } from './release.ts';
import type {
  DiscoveryReleaseContext,
  DiscoveryReleaseEvidence,
  DiscoveryReleaseIdentity,
  VerifiedDiscoveryRelease,
} from './release.ts';
import { decideLivePage } from './live-decision.ts';
import { timeGuestPhase } from './guest-timing.ts';
import { catalogSourceStamp, decodeServingEntry, laneAtRevisions, queryUnavailable } from './slice-directory.ts';
import type { DiscoveryLaneKey, OwnerGenerations, StorefrontFenceObservation } from './slice-directory.ts';

/*
 * Storefront search fast path (owner decision 2026-12-11, search OVERVIEW "Release protocol"). Per Search process it
 * keeps, per storefront slice key, the Guest admission Customer Context answered (with the three owner generations
 * read before it) and the serving lane with its effective configuration. A warm read then runs Core's page in its own
 * snapshot and ONE governed Search transaction with ONE fence statement (beside the Category and Content routine
 * reads and a Catalog source stamp for Category titles); the verdict is decided here. Where Assortment's policy
 * moved past the seal, Assortment decides the page again live (`decide-guest-discovery-now`, one hop), followed
 * by a fresh fence. An attempted Registry address lookup also requires a fresh check after that round trip,
 * even if the lookup failed (see `storefront-links.ts`). Where the fence cannot decide
 * (Catalog stale without a keyed suffix, an owner function unavailable, no live decision at the observed generation)
 * the read takes the full path of today's release check instead.
 */

/** A Guest admission is made again at least this often, whatever the generations say. */
const ADMISSION_REUSE = { seconds: 60 } as const;
/**
 * In an admission's last seconds of reuse one read makes the next one while the others keep it, so a busy storefront
 * never admits all its reads at once.
 */
const ADMISSION_RENEW_AHEAD = { seconds: 5 } as const;
/** How long after the oldest unapplied Catalog change a lane may still serve while the runner catches up. */
const CATCH_UP_BOUND = { minutes: 5 } as const;
/** Fresh attempts after a read whose memoized lane or admission moved under it (as `withPublicationRestart`). */
const FAST_RESTARTS = 2;
/** Distinct slice keys one process keeps; a storefront has a handful. */
const MEMO_LIMIT = 256;

interface AdmissionMemo {
  readonly admitted: GuestStorefrontDiscoveryContext;
  /** Local instant the admission was made; it is reused for at most `ADMISSION_REUSE`. */
  readonly at: DateTime.Utc;
  /** The owner generations read before the admission call. */
  readonly generations: OwnerGenerations;
}

interface LaneMemo {
  readonly configuration: EffectiveSearchConfiguration;
  readonly discovery: DiscoveryContext;
}

interface Memos {
  readonly admissions: ReadonlyMap<string, AdmissionMemo>;
  /** The memo parts being made now, by part and slice key; a read that needs one waits for it instead of making it. */
  readonly asking: ReadonlyMap<string, Deferred.Deferred<boolean>>;
  readonly lanes: ReadonlyMap<string, LaneMemo>;
}

/** The per-process memo of the storefront fast path; absent, every storefront read takes the full path. */
export class StorefrontFastPathMemo extends Context.Service<StorefrontFastPathMemo, Ref.Ref<Memos>>()(
  '@app/commerce-search/query/fast-path/StorefrontFastPathMemo',
) {}

export const StorefrontFastPathMemoLive = Layer.effect(
  StorefrontFastPathMemo,
  Ref.make<Memos>({ admissions: new Map(), asking: new Map(), lanes: new Map() }),
);

const withEntry = <V>(map: ReadonlyMap<string, V>, key: string, value: V): ReadonlyMap<string, V> => {
  const next = new Map(map);
  next.delete(key);
  next.set(key, value);
  for (const oldest of next.keys()) {
    if (next.size <= MEMO_LIMIT) {
      break;
    }
    next.delete(oldest);
  }
  return next;
};

const withoutEntry = <V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> => {
  const next = new Map(map);
  next.delete(key);
  return next;
};

/** Why a fast attempt did not answer: its memo moved (run again), or the fence cannot decide (take the full path). */
const FastSignalSchema = Schema.Literals(['none', 'moved', 'undecided']);
type FastSignal = typeof FastSignalSchema.Type;
const MemoPartSchema = Schema.Literals(['admission', 'lane']);
type MemoPart = typeof MemoPartSchema.Type;

type Unavailable = InstanceType<typeof QueryUnavailable>;

type FastEvidence = DiscoveryReleaseEvidence & { readonly core: CoreSearchPublicGenerationPin };

/** What one fast attempt carries in its run context. */
export interface StorefrontFastHandle {
  readonly cancelRestart: Effect.Effect<void>;
  readonly configuration: EffectiveSearchConfiguration;
  readonly discovery: DiscoveryContext;
  /** The page of the memoized lane was read at other Core revisions: the lane moved. */
  readonly laneMoved: Effect.Effect<never, Unavailable>;
  /** Decide the release of a page, rechecking after any live Assortment call. */
  readonly release: <R>(
    evidence: FastEvidence,
    groupReads: DiscoveryReleaseContext['groupReads'],
    recheck: (observed: DiscoveryContext) => Effect.Effect<DiscoveryReleaseIdentity, Unavailable, R>,
    call: DiscoveryReleaseContext['call'],
  ) => Effect.Effect<VerifiedDiscoveryRelease, Unavailable, R>;
}

/** One memo per lane audience: a company's lane never shares a memo with the Guest lane or another company. */
const memoKey = (key: DiscoveryLaneKey, registration: string | undefined): string =>
  [
    key.tenantId,
    key.sellingLegalEntityId,
    key.storefrontAppId,
    key.channel,
    key.languageTag,
    key.marketId ?? '',
    ...(key.counterpartyId === undefined ? [] : [key.counterpartyId]),
    registration ?? '',
  ]
    .map((part) => `${String(part.length)}:${part}`)
    .join('');

const admissionLive = ({ admitted, at }: AdmissionMemo, now: DateTime.Utc): boolean => {
  const materialEnd = admitted.materialBasis?.interval.validUntil;
  return (
    !DateTime.isLessThan(now, at) &&
    DateTime.isLessThan(now, DateTime.add(at, ADMISSION_REUSE)) &&
    (admitted.nextApplicabilityBoundary === undefined ||
      DateTime.isLessThan(now, admitted.nextApplicabilityBoundary)) &&
    (materialEnd === undefined || DateTime.isLessThan(now, materialEnd))
  );
};

const laneLive = ({ discovery: { lane } }: LaneMemo, now: DateTime.Utc): boolean =>
  !DateTime.isLessThan(now, lane.validFrom) &&
  DateTime.isLessThan(now, lane.validUntil) &&
  (lane.releaseDeadline === null || DateTime.isLessThan(now, lane.releaseDeadline));

const sameGenerations = (left: OwnerGenerations, right: OwnerGenerations): boolean =>
  left.guest === right.guest && left.markets === right.markets && left.registry === right.registry;

const earliest = (first: DateTime.Utc, ...rest: readonly (DateTime.Utc | undefined)[]): DateTime.Utc => {
  let end = first;
  for (const next of rest) {
    if (next !== undefined) {
      end = DateTime.min(end, next);
    }
  }
  return end;
};

type OwnerDecision =
  | { readonly kind: 'undecided' }
  | {
      readonly coverageEnd: DateTime.Utc;
      readonly kind: 'release';
      /** Set when Assortment's policy moved past the seal: the generation the fence observed, to decide live. */
      readonly livePolicyEpoch: string | undefined;
      readonly rejected: VerifiedDiscoveryRelease['rejectedProductRefs'];
      readonly sourceEpoch: string;
    };

const undecidedOwners: OwnerDecision = { kind: 'undecided' };

/** The memoized admission still holds: its three generations unchanged, its ends ahead, the lane's slice and Market. */
const admissionStands = (
  fence: StorefrontFenceObservation,
  admission: AdmissionMemo,
  { guest, seal }: Pick<DiscoveryReleaseEvidence, 'guest' | 'seal'>,
  now: DateTime.Utc,
): boolean =>
  Option.isSome(fence.generations) &&
  sameGenerations(fence.generations.value, admission.generations) &&
  admissionLive(admission, now) &&
  admission.admitted.materialBasis?.basisKey === seal.sliceBasisKey &&
  admission.admitted.marketId === guest.marketId;

/**
 * The owners' verdict from the fence statement, decided in process. The admission stands while the three generations
 * it was made under are unchanged and its ends are ahead; Assortment's seal stands while the decision-set generation
 * is the seal's policy epoch (members cannot change without a new seal), and a moved generation is returned to be
 * decided live, as Assortment's coverage verification decides it; Catalog decides with the same function and verdict
 * Assortment's coverage verification observes, including the catch-up drop list and its 5-minute bound.
 */
const decideStorefrontFence = (
  fence: StorefrontFenceObservation & { readonly catalog: ReturnType<typeof decodeGuestSearchFenceRow> },
  admission: AdmissionMemo,
  { catalogBasis, productRefs, seal }: DiscoveryReleaseEvidence,
  now: DateTime.Utc,
): OwnerDecision => {
  const { admitted } = admission;
  const policyEpoch = Option.getOrUndefined(fence.policyEpoch);
  if (policyEpoch === undefined) {
    return undecidedOwners;
  }
  const row = Option.getOrUndefined(fence.catalog);
  if (row === undefined) {
    return undecidedOwners;
  }
  const verdict = Option.getOrUndefined(guestSearchFenceVerdict(row, catalogBasis, now));
  const current = verdict?.searchBasis === 'CURRENT' && verdict.classificationBasis === seal.classificationBasis;
  const catchUp = verdict?.searchBasis === 'STALE' ? verdict.catchUp : undefined;
  if (!current && catchUp === undefined) {
    return undecidedOwners;
  }
  const catchUpEnd = catchUp === undefined ? undefined : DateTime.add(catchUp.oldestImpactAt, CATCH_UP_BOUND);
  const coverageEnd = earliest(
    seal.validUntil,
    admitted.nextApplicabilityBoundary,
    admitted.materialBasis?.interval.validUntil,
    catchUpEnd,
  );
  if (
    DateTime.isLessThan(now, DateTime.max(seal.validFrom, admitted.evaluatedAt)) ||
    !DateTime.isLessThan(now, coverageEnd)
  ) {
    return undecidedOwners;
  }
  const dropped = new Set(catchUp?.productIds);
  return {
    coverageEnd,
    kind: 'release',
    livePolicyEpoch: policyEpoch === seal.policyEpoch ? undefined : policyEpoch,
    rejected: current ? undefined : productRefs.filter(({ resourceId }) => dropped.has(resourceId)),
    sourceEpoch: row.sourceEpoch,
  };
};

type RequestedMarketId = NonNullable<VerifyGuestDiscoveryCoverageRequest['requestedMarketId']>;
type FastServices = DiscoveryContextServices & { readonly configuration: QueryConfigurationReads };
type FastContext = DiscoveryRunContext<FastServices>;
type FastError = Unavailable | ReadPermissionDenied;
type FastServicesRequired = CommerceSearchCapabilities | EffectiveConfigurationCache;
interface Prepared {
  readonly admission: AdmissionMemo;
  readonly lane: LaneMemo;
}
interface GuestRequest {
  readonly languageTag: string;
  readonly requestedMarketId: RequestedMarketId | undefined;
}

/** One slice's entry inside the process memo. */
interface MemoSlot {
  readonly key: string;
  readonly memos: Ref.Ref<Memos>;
}

// A delayed fence can reject only the entries it observed, not replacements made by another read.
const forgetObserved = ({ key, memos }: MemoSlot, { admission, lane }: Partial<Prepared>) =>
  Ref.update(memos, ({ admissions, asking, lanes }) => ({
    admissions:
      admission !== undefined && admissions.get(key) === admission ? withoutEntry(admissions, key) : admissions,
    asking,
    lanes: lane !== undefined && lanes.get(key) === lane ? withoutEntry(lanes, key) : lanes,
  }));

const askingKey = ({ key }: MemoSlot, part: MemoPart) => `${part}\u0000${key}`;

/**
 * Makes one memo part of the slot as the one read doing so. A read that finds it being made waits for that and reads
 * the memo again (`reread`); it makes the part itself only when the other kept nothing. With `whileMade`, a read that
 * finds it being made answers that instead of waiting (a renewal while the current memo still stands).
 */
const makeAlone = Effect.fnUntraced(function* makeAlone<A, E, R>(
  slot: MemoSlot,
  {
    make,
    part,
    reread,
    whileMade,
  }: {
    readonly make: Effect.Effect<Option.Option<A>, E, R>;
    readonly part: MemoPart;
    readonly reread: Effect.Effect<Option.Option<A>>;
    readonly whileMade?: Option.Option<A>;
  },
) {
  const key = askingKey(slot, part);
  const mine = Deferred.makeUnsafe<boolean>();
  const released = Ref.update(slot.memos, (memos) => ({ ...memos, asking: withoutEntry(memos.asking, key) })).pipe(
    Effect.andThen(Deferred.succeed(mine, true)),
  );
  // Taking the part and attaching its release are one uninterruptible step. A read interrupted between the two would
  // leave the part taken for good, and every later read of the slot without a live memo would wait on it.
  return yield* Effect.acquireUseRelease(
    Ref.modify(slot.memos, (memos): readonly [Option.Option<Deferred.Deferred<boolean>>, Memos] => {
      const asking = memos.asking.get(key);
      return asking === undefined
        ? [Option.none(), { ...memos, asking: withEntry(memos.asking, key, mine) }]
        : [Option.some(asking), memos];
    }),
    Effect.fnUntraced(function* madeOrAwaited(other: Option.Option<Deferred.Deferred<boolean>>) {
      if (Option.isNone(other)) {
        return yield* make;
      }
      if (whileMade !== undefined) {
        return whileMade;
      }
      yield* Deferred.await(other.value).pipe(timeGuestPhase('memoWait'));
      const again = yield* reread;
      return Option.isSome(again) ? again : yield* make;
    }),
    (other) => (Option.isNone(other) ? released : Effect.void),
  );
});

const noGenerations = () => Option.none<OwnerGenerations>();

/** The owner generations a Guest admission depends on; none when an owner function cannot answer. */
const readGenerations = (context: FastContext) =>
  context
    .transaction((services) =>
      services.storefrontFence === undefined ? Effect.succeed(noGenerations()) : services.storefrontFence.generations(),
    )
    .pipe(Effect.orElseSucceed(noGenerations));

/**
 * The memoized admission, made where missing. The generations are read first, then the owner admits: a write between
 * the two moves a generation the next fence statement sees, so the admission is never kept past a change it missed.
 */
const admissionOf = Effect.fnUntraced(function* admissionOf(
  slot: MemoSlot,
  context: FastContext,
  guest: GuestRequest,
  now: DateTime.Utc,
) {
  const kept = Effect.gen(function* readAdmission() {
    const memo = (yield* Ref.get(slot.memos)).admissions.get(slot.key);
    if (memo === undefined) {
      return Option.none<AdmissionMemo>();
    }
    if (admissionLive(memo, yield* DateTime.now)) {
      return Option.some(memo);
    }
    // A clock correction must never revive a rejected lease. Do not remove a concurrent replacement.
    yield* Ref.update(slot.memos, (memos) =>
      memos.admissions.get(slot.key) === memo
        ? { ...memos, admissions: withoutEntry(memos.admissions, slot.key) }
        : memos,
    );
    return Option.none<AdmissionMemo>();
  });
  const make = Effect.gen(function* makeAdmission() {
    const generations = yield* readGenerations(context).pipe(timeGuestPhase('generations'));
    if (Option.isNone(generations)) {
      return Option.none<AdmissionMemo>();
    }
    const admitted = yield* admitDiscoveryGuest(guest.languageTag, context, guest.requestedMarketId);
    const made: AdmissionMemo = { admitted, at: now, generations: generations.value };
    yield* Ref.update(slot.memos, (memos) => ({ ...memos, admissions: withEntry(memos.admissions, slot.key, made) }));
    return Option.some(made);
  }).pipe(timeGuestPhase('admission'));
  const cached = yield* kept;
  if (Option.isNone(cached)) {
    return yield* makeAlone(slot, { make, part: 'admission', reread: kept });
  }
  const renewing = !DateTime.isLessThan(
    now,
    cached.value.at.pipe(DateTime.add(ADMISSION_REUSE), DateTime.subtract(ADMISSION_RENEW_AHEAD)),
  );
  if (!renewing) {
    return cached;
  }
  // A renewal ahead of the admission's end that the owner could not answer keeps the admission it was renewing, which
  // still stands. A definitive refusal retires it, including for a subsequent renewal outage.
  return yield* makeAlone(slot, {
    make: make.pipe(
      Effect.catchIf(Schema.is(QueryUnavailable), () => Effect.succeed(cached)),
      // Only the admission this renewal observed: a read that admitted on its own meanwhile keeps its admission.
      Effect.tapError(() => forgetObserved(slot, { admission: cached.value })),
    ),
    part: 'admission',
    reread: kept,
    whileMade: cached,
  });
});

const readServedLane = Effect.fnUntraced(function* readServedLane(
  services: FastServices,
  admitted: GuestStorefrontDiscoveryContext,
  scope: FastContext['scope'],
  operationAt: DateTime.Utc,
) {
  // Copied once here, as every request of the slice reads them: the pipeline then hands the shared copies on as they are.
  const discovery = copyObservation(yield* readDiscoveryContext(admitted, services.directory, scope, operationAt));
  const configuration = copyConfiguration(yield* readEffectiveConfiguration(discovery, services.configuration, scope));
  return { configuration, discovery } satisfies LaneMemo;
});

const agrees = (admitted: GuestStorefrontDiscoveryContext, { discovery }: LaneMemo): boolean =>
  admitted.marketId === discovery.guest.marketId && admitted.materialBasis?.basisKey === discovery.lane.sliceBasisKey;

/** The memoized serving lane and configuration of the admitted slice, read where missing. */
const laneOf = Effect.fnUntraced(function* laneOf(
  slot: MemoSlot,
  context: FastContext,
  admitted: GuestStorefrontDiscoveryContext,
  now: DateTime.Utc,
) {
  const kept = slot.memos.pipe(
    Ref.get,
    Effect.map(({ lanes }) =>
      Option.fromNullishOr(lanes.get(slot.key)).pipe(
        Option.filter((memo) => laneLive(memo, now) && agrees(admitted, memo)),
      ),
    ),
  );
  const cached = yield* kept;
  if (Option.isSome(cached)) {
    return cached;
  }
  const make = context
    .transaction((services, { operationAt }) => readServedLane(services, admitted, context.scope, operationAt))
    .pipe(
      timeGuestPhase('lane'),
      Effect.option,
      Effect.tap((read) =>
        Option.isSome(read)
          ? Ref.update(slot.memos, (memos) => ({ ...memos, lanes: withEntry(memos.lanes, slot.key, read.value) }))
          : Effect.void,
      ),
    );
  return yield* makeAlone(slot, { make, part: 'lane', reread: kept });
});

/** The admission and lane of one fast attempt; none sends the read to the full path. */
const prepare = Effect.fnUntraced(function* prepare(slot: MemoSlot, context: FastContext, guest: GuestRequest) {
  const now = yield* DateTime.now;
  const admission = Option.getOrUndefined(yield* admissionOf(slot, context, guest, now));
  if (admission === undefined) {
    return Option.none<Prepared>();
  }
  const lane = Option.getOrUndefined(yield* laneOf(slot, context, admission.admitted, now));
  return lane === undefined || !agrees(admission.admitted, lane)
    ? Option.none<Prepared>()
    : Option.some<Prepared>({ admission, lane });
});

/** The combined fence statement, in a governed Search transaction. */
const observeStorefrontFence = Effect.fnUntraced(function* observeStorefrontFence(
  services: FastServices,
  { catalogBasis, core, guest, identity, productRefs }: FastEvidence,
) {
  if (services.storefrontFence === undefined) {
    return yield* new TransactionAborted({ reason: 'owner_unavailable' });
  }
  return yield* services.storefrontFence.observe(
    guest,
    identity.laneId,
    {
      productIds: productRefs.map(({ resourceId }) => resourceId),
      sourceEpoch: catalogBasis.sourceEpoch,
    },
    core,
  );
});

const fenceUnavailable = (
  scope: FastContext['scope'],
  stage: 'FastAdmissionMoved' | 'FastLaneMoved' | 'FastUndecided',
) => queryUnavailable(scope, stage);

/** The serving lane (or the staged successor Core already holds) the fence observed for the planned page. */
const servedLane = (
  fence: StorefrontFenceObservation,
  { guest, identity }: DiscoveryReleaseEvidence,
  now: DateTime.Utc,
) =>
  decodeServingEntry(
    fence.entry,
    guest,
    now,
    (row) =>
      laneAtRevisions(row, {
        activeRevision: identity.coreActiveRevision,
        invalidationRevision: identity.coreInvalidationRevision,
      }),
    { expectedState: 'SERVING', laneId: identity.laneId },
  );

const makeHandle = ({
  context,
  fenced,
  prepared: { admission, lane },
  signal,
  slot,
}: {
  readonly context: FastContext;
  /** Set once a fence statement found the admission standing; an answer without it is confirmed separately. */
  readonly fenced: Ref.Ref<boolean>;
  readonly prepared: Prepared;
  readonly signal: Ref.Ref<FastSignal>;
  readonly slot: MemoSlot;
}): StorefrontFastHandle => {
  const { scope } = context;
  const moved = (part: MemoPart) =>
    Ref.set(signal, 'moved').pipe(
      Effect.andThen(forgetObserved(slot, part === 'admission' ? { admission } : { lane })),
      Effect.andThen(fenceUnavailable(scope, part === 'lane' ? 'FastLaneMoved' : 'FastAdmissionMoved')),
    );
  const undecided = Ref.set(signal, 'undecided').pipe(Effect.andThen(fenceUnavailable(scope, 'FastUndecided')));
  const checkFence = Effect.fnUntraced(function* checkFence<RR>(
    evidence: FastEvidence,
    recheck: (observed: DiscoveryContext) => Effect.Effect<DiscoveryReleaseIdentity, Unavailable, RR>,
    groupReads: DiscoveryReleaseContext['groupReads'],
    expectedPolicyEpoch: string,
    expectedSourceEpoch?: string,
  ) {
    const environment = yield* Effect.context<RR>();
    const publicationStands = Effect.fnUntraced(function* publicationStands(
      fence: StorefrontFenceObservation,
      now: DateTime.Utc,
    ) {
      const served = servedLane(fence, evidence, now);
      if (Result.isFailure(served)) {
        return false;
      }
      const fresh = yield* recheck(served.success).pipe(Effect.provideContext(environment), Effect.exit);
      return Exit.isSuccess(fresh) && sameIdentity(evidence.identity, fresh.value);
    });
    // Read groups only after the final fence. A title withdrawn while the Product page awaits
    // a live Assortment decision must not be served from an earlier, request-local result.
    const observed = yield* Effect.exit(
      context.transaction(
        Effect.fnUntraced(function* readFenceAndGroups(services: FastServices) {
          const observedFence = yield* observeStorefrontFence(services, evidence);
          // Decode only this statement's facts. Re-evaluate the verdict against the clock after group reads.
          const fence = { ...observedFence, catalog: decodeGuestSearchFenceRow(observedFence.catalog) };
          const checkedAt = yield* DateTime.now;
          const decision =
            groupReads === undefined ? undefined : decideStorefrontFence(fence, admission, evidence, checkedAt);
          if (
            groupReads !== undefined &&
            Option.getOrUndefined(fence.policyEpoch) === expectedPolicyEpoch &&
            admissionStands(fence, admission, evidence, checkedAt) &&
            decision?.kind === 'release' &&
            (expectedSourceEpoch === undefined || decision.sourceEpoch === expectedSourceEpoch)
          ) {
            if (!(yield* publicationStands(fence, checkedAt))) {
              return null;
            }
            yield* groupReads.read(services);
            // READ COMMITTED: the Category statement can see a withdrawal the Product fence missed.
            if (groupReads.checkCategories && services.groups !== undefined && services.storefrontFence !== undefined) {
              const before = catalogSourceStamp(fence.catalog);
              const after = yield* services.storefrontFence.catalogStamp();
              if (Option.isNone(before) || Option.isNone(after)) {
                return yield* new TransactionAborted({ reason: 'owner_unavailable' });
              }
              if (before.value !== after.value) {
                return null;
              }
            }
          }
          return fence;
        }),
      ),
    );
    if (Exit.isFailure(observed)) {
      return yield* undecided;
    }
    if (observed.value === null) {
      return yield* moved('lane');
    }
    const now = yield* DateTime.now;
    // If both moved, renew the admission first: its Market and basis select the next lane.
    if (!admissionStands(observed.value, admission, evidence, now)) {
      return yield* moved('admission');
    }
    if (!(yield* publicationStands(observed.value, now))) {
      return yield* moved('lane');
    }
    const decision = decideStorefrontFence(observed.value, admission, evidence, now);
    if (decision.kind === 'undecided') {
      return yield* undecided;
    }
    return decision;
  });
  const release = Effect.fnUntraced(function* releaseFromFence<RR>(
    evidence: FastEvidence,
    groupReads: DiscoveryReleaseContext['groupReads'],
    recheck: (observed: DiscoveryContext) => Effect.Effect<DiscoveryReleaseIdentity, Unavailable, RR>,
    call: DiscoveryReleaseContext['call'],
  ): Effect.fn.Return<VerifiedDiscoveryRelease, Unavailable, RR> {
    const decision = yield* checkFence(evidence, recheck, groupReads, evidence.seal.policyEpoch);
    yield* Ref.set(fenced, true);
    const ownerFence = {
      policyEpoch: decision.livePolicyEpoch ?? evidence.seal.policyEpoch,
      sourceEpoch: decision.sourceEpoch,
    };
    if (decision.livePolicyEpoch === undefined) {
      return { ...(yield* releaseProof(evidence, scope, decision.coverageEnd, decision.rejected)), ownerFence };
    }
    // Assortment's policy moved past the seal while the runner reseals: the page is decided again under the live
    // policy, at the generation this fence observed, and a Product it does not admit now is dropped.
    const rejected = new Set(decision.rejected?.map(({ resourceId }) => resourceId));
    const live = yield* decideLivePage(call, {
      guest: evidence.guest,
      observedPolicyEpoch: decision.livePolicyEpoch,
      productRefs: evidence.productRefs.filter(({ resourceId }) => !rejected.has(resourceId)),
      seal: evidence.seal,
    });
    if (Option.isNone(live)) {
      return yield* undecided;
    }
    // The live decision covers only the Products submitted under the original policy and Catalog snapshot.
    // Restart the whole read (including the groups) on a move; never mix the two snapshots' answers.
    const latest = yield* checkFence(evidence, recheck, groupReads, decision.livePolicyEpoch, decision.sourceEpoch);
    if (latest.livePolicyEpoch !== decision.livePolicyEpoch || latest.sourceEpoch !== decision.sourceEpoch) {
      return yield* moved('lane');
    }
    const { eligibleProductIds, validUntil } = live.value;
    const proof = yield* releaseProof(
      evidence,
      scope,
      earliest(decision.coverageEnd, latest.coverageEnd, validUntil),
      evidence.productRefs.filter(({ resourceId }) => rejected.has(resourceId) || !eligibleProductIds.has(resourceId)),
    );
    return { ...proof, ownerFence };
  });
  return {
    cancelRestart: Ref.set(signal, 'none'),
    configuration: lane.configuration,
    discovery: lane.discovery,
    // Core rejected the lane before release. Only unchanged owners can justify reusing the original Guest lease.
    laneMoved: Effect.gen(function* restartRejectedLane() {
      const generations = yield* readGenerations(context);
      const now = yield* DateTime.now;
      const retain =
        Option.isSome(generations) &&
        sameGenerations(generations.value, admission.generations) &&
        admissionLive(admission, now);
      yield* forgetObserved(slot, retain ? { lane } : { admission, lane });
      yield* Ref.set(signal, 'moved');
      return yield* fenceUnavailable(scope, 'FastLaneMoved');
    }),
    release,
  };
};

/**
 * An answer the attempt gave without a fence statement (a blank query, a listing without query or filter, suggestions
 * switched off or with every limit zero) stands on the memoized admission only while its owner generations do: one
 * statement reads them, as the fence would. A moved generation retires the admission and the read runs again, admitting
 * afresh; generations no owner function can state send it to the full path.
 */
const confirmAdmission = Effect.fnUntraced(function* confirmAdmission(
  slot: MemoSlot,
  context: FastContext,
  { admission }: Prepared,
) {
  const generations = yield* readGenerations(context);
  if (Option.isNone(generations)) {
    return 'undecided' as const;
  }
  if (sameGenerations(generations.value, admission.generations) && admissionLive(admission, yield* DateTime.now)) {
    return 'stands' as const;
  }
  yield* forgetObserved(slot, { admission });
  return 'moved' as const;
});

/**
 * Serve a storefront read on the fast path: memoized admission and lane, Core's page, one fence statement. A read the
 * fence cannot decide, a storefront without a memo service, a scope that is not a storefront edge relay or a slice
 * whose admission disagrees with its lane runs `full` (today's release check) instead. A read whose memoized lane or
 * admission moved runs again on a fresh memo, at most twice.
 */
export const withStorefrontFastPath = Effect.fnUntraced(function* serveStorefrontFastPath<
  Ctx extends FastContext,
  A,
  E,
  R,
>(
  languageTag: string,
  context: Ctx,
  requestedMarketId: RequestedMarketId | undefined,
  attempt: (context: Ctx) => Effect.Effect<A, E, R>,
  full: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | FastError, R | FastServicesRequired> {
  const memo = yield* Effect.serviceOption(StorefrontFastPathMemo);
  const relayed = unadmittedLaneKey(context.scope, languageTag, requestedMarketId);
  // A business buyer or a signed-in Retail shopper is never served from a memoized admission or lane.
  if (Option.isNone(memo) || Option.isNone(relayed) || context.company !== undefined || context.retail !== undefined) {
    return yield* full;
  }
  const slot: MemoSlot = { key: memoKey(relayed.value, context.scope.trustedStorefrontResourceId), memos: memo.value };
  const guest: GuestRequest = { languageTag, requestedMarketId };
  const run = Effect.fnUntraced(function* runFastAttempt(
    restarts: number,
  ): Effect.fn.Return<A, E | FastError, R | FastServicesRequired> {
    const prepared = yield* prepare(slot, context, guest);
    if (Option.isNone(prepared)) {
      return yield* full;
    }
    const signal = yield* Ref.make<FastSignal>('none');
    const fenced = yield* Ref.make(false);
    const exit = yield* Effect.exit(
      attempt({ ...context, fast: makeHandle({ context, fenced, prepared: prepared.value, signal, slot }) }),
    );
    // No answer is given from the memo alone: one the fence never saw is confirmed by the admission's generations.
    if (Exit.isSuccess(exit) && !(yield* Ref.get(fenced))) {
      const confirmed = yield* confirmAdmission(slot, context, prepared.value);
      if (confirmed === 'undecided') {
        return yield* full;
      }
      if (confirmed === 'moved') {
        return restarts === FAST_RESTARTS
          ? yield* fenceUnavailable(context.scope, 'FastAdmissionMoved')
          : yield* run(restarts + 1);
      }
    }
    const outcome = yield* Ref.get(signal);
    if (Exit.isSuccess(exit) || Exit.hasInterrupts(exit) || outcome === 'none') {
      return yield* exit;
    }
    if (outcome === 'undecided') {
      return yield* full;
    }
    return restarts === FAST_RESTARTS ? yield* exit : yield* run(restarts + 1);
  });
  return yield* run(0);
});
