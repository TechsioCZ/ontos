import { GuestStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { GuestStorefrontDiscoveryContext } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { CoreSearchProjectionStore } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { configurationHeads, discoverySlices, sliceLanes } from '../database/schema.ts';
import { discoveryProjectionUnit } from '../projection/run/registration.ts';
import { logProductSearchFailure } from '../services/guest-admission.ts';
import { QueryUnavailable } from './outcome.ts';

type LaneRow = typeof sliceLanes.$inferSelect;
interface DirectoryEntry {
  readonly configurationGeneration: number;
  readonly lane: LaneRow | null;
  readonly marketId: string;
  readonly sliceState: string;
}

/** The Guest dimensions a request is served under: exactly the natural key of its discovery slice. */
export type DiscoveryGuest = Pick<
  GuestStorefrontDiscoveryContext,
  'channel' | 'languageTag' | 'marketId' | 'sellingLegalEntityId' | 'storefrontAppId' | 'tenantId'
>;

/**
 * A slice key whose market may be open: before admission names the storefront's default market, only the one live
 * slice of the storefront, channel and language identifies a lane.
 */
export type DiscoveryLaneKey = Omit<DiscoveryGuest, 'marketId'> & { readonly marketId?: DiscoveryGuest['marketId'] };

const guestSubjectClass: GuestStorefrontDiscoveryContext['subject']['kind'] = 'GUEST';
const decodeMarketId = Schema.decodeUnknownOption(GuestStorefrontDiscoveryContextSchema.fields.marketId);

export type ServingLane = Omit<
  LaneRow,
  'coreActiveRevision' | 'coreInvalidationRevision' | 'releaseDeadline' | 'validFrom' | 'validUntil'
> & {
  readonly coreActiveRevision: string;
  readonly coreInvalidationRevision: string;
  readonly releaseDeadline: DateTime.Utc | null;
  readonly validFrom: DateTime.Utc;
  readonly validUntil: DateTime.Utc;
};

const serving = 'SERVING';
const retired = 'RETIRED';
export type BoundLaneState = typeof serving | 'VERIFIED';
interface LaneSelection {
  readonly expectedState: BoundLaneState;
  readonly laneId: string;
}

export interface SliceDirectory {
  /** The one slice of the key; none when no slice or (for an open market) more than one live slice matches. */
  readonly lookup: (
    key: DiscoveryLaneKey,
    selection?: LaneSelection,
  ) => Effect.Effect<Option.Option<DirectoryEntry>, EffectDrizzleQueryError>;
}

export const queryUnavailable = (
  scope: OperationalScope,
  stage: Parameters<typeof logProductSearchFailure>[1],
  cause?: unknown,
) => {
  const error = new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true });
  return logProductSearchFailure(scope, stage).pipe(
    Effect.andThen(
      Effect.fail(cause === undefined ? error : Object.defineProperty(error, 'cause', { value: Redacted.make(cause) })),
    ),
  );
};

export const makeSliceDirectory = (tx: Pick<ScopedTransactionExecutor, 'scope' | 'select'>): SliceDirectory => ({
  lookup: (key, selection) => {
    if (tx.scope.tenantId !== key.tenantId || tx.scope.legalEntityId !== key.sellingLegalEntityId) {
      return Effect.succeed(Option.none());
    }
    return (
      tx
        // Both pointers move in the same activation; read them in one statement snapshot.
        .select({
          configurationGeneration: sql<number>`coalesce(${configurationHeads.activeGeneration}, 0)`,
          lane: sliceLanes,
          marketId: discoverySlices.marketId,
          sliceState: discoverySlices.state,
        })
        .from(discoverySlices)
        .leftJoin(
          sliceLanes,
          and(
            eq(sliceLanes.tenantId, discoverySlices.tenantId),
            eq(sliceLanes.sliceId, discoverySlices.sliceId),
            selection === undefined ? undefined : eq(sliceLanes.laneId, selection.laneId),
            selection?.expectedState === 'VERIFIED' ? undefined : eq(sliceLanes.laneId, discoverySlices.servingLaneId),
            ne(discoverySlices.state, retired),
          ),
        )
        .leftJoin(configurationHeads, eq(configurationHeads.tenantId, discoverySlices.tenantId))
        .where(
          and(
            eq(discoverySlices.tenantId, key.tenantId),
            eq(discoverySlices.sellingLegalEntityId, key.sellingLegalEntityId),
            eq(discoverySlices.storefrontAppId, key.storefrontAppId),
            key.marketId === undefined
              ? ne(discoverySlices.state, retired)
              : eq(discoverySlices.marketId, key.marketId),
            eq(discoverySlices.channel, key.channel),
            eq(discoverySlices.languageTag, key.languageTag),
            eq(discoverySlices.subjectClass, guestSubjectClass),
          ),
        )
        .limit(2)
        .pipe(Effect.map((entries) => (entries.length === 1 ? Option.fromNullishOr(entries[0]) : Option.none())))
    );
  },
});

const decodeInterval = Schema.decodeUnknownOption(
  Schema.Struct({
    releaseDeadline: Schema.OptionFromNullOr(Schema.DateTimeUtcFromDate),
    validFrom: Schema.DateTimeUtcFromDate,
    validUntil: Schema.DateTimeUtcFromDate,
  }),
);

const revision = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,18})$/u));
const decodeSuccessor = Schema.decodeUnknownOption(
  Schema.Struct({
    analyzerIdentity: Schema.String,
    catalogBasis: Schema.Json,
    classificationBasis: Schema.String,
    coreActiveRevision: revision,
    coreInvalidationRevision: revision,
    coverageDigest: Schema.String,
    coverageSetId: Schema.String.pipe(Schema.brand('LaneSuccessorCoverageSetId')),
    generationKey: Schema.String.pipe(Schema.brand('LaneSuccessorGenerationKey')),
    policyEpoch: Schema.String,
    releaseDeadline: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
    sealRevision: revision,
    sliceBasisKey: Schema.String.pipe(Schema.brand('LaneSuccessorSliceBasisKey')),
    validFrom: Schema.DateTimeUtcFromString,
    validUntil: Schema.DateTimeUtcFromString,
  }),
);

/**
 * The publication of the lane at Core's current generation. The runner stages the seal it publishes next before
 * the Core commit and seals right after it; between the two, Core already holds the successor's generation and
 * revisions, so the lane serves the staged successor. Before the commit, after the seal, or when the successor names
 * other revisions, the sealed publication stands.
 */
const publishedLane = Effect.fnUntraced(function* publishedLane(lane: LaneRow, scope: OperationalScope) {
  const successor = Option.getOrUndefined(decodeSuccessor(lane.successor));
  if (successor === undefined || successor.sealRevision !== (lane.sealRevision + 1n).toString()) {
    return lane;
  }
  const store = yield* Effect.serviceOption(CoreSearchProjectionStore);
  if (Option.isNone(store)) {
    return lane;
  }
  const generation = yield* discoveryProjectionUnit(lane).pipe(
    Effect.flatMap((unit) => store.value.readGeneration(unit, scope)),
    Effect.option,
  );
  if (
    Option.isNone(generation) ||
    !generation.value.coverageVerified ||
    generation.value.activeGenerationKey !== successor.generationKey ||
    generation.value.activeRevision !== successor.coreActiveRevision ||
    generation.value.invalidationRevision !== successor.coreInvalidationRevision
  ) {
    return lane;
  }
  return {
    ...lane,
    analyzerIdentity: successor.analyzerIdentity,
    catalogBasis: successor.catalogBasis,
    classificationBasis: successor.classificationBasis,
    coreActiveRevision: BigInt(successor.coreActiveRevision),
    coreInvalidationRevision: BigInt(successor.coreInvalidationRevision),
    coverageDigest: successor.coverageDigest,
    coverageSetId: successor.coverageSetId,
    policyEpoch: successor.policyEpoch,
    releaseDeadline: Option.match(successor.releaseDeadline, {
      onNone: () => null,
      onSome: (deadline) => DateTime.toDateUtc(deadline),
    }),
    sealRevision: BigInt(successor.sealRevision),
    sliceBasisKey: successor.sliceBasisKey,
    validFrom: DateTime.toDateUtc(successor.validFrom),
    validUntil: DateTime.toDateUtc(successor.validUntil),
  } satisfies LaneRow;
});

/** The lane the selection names (by default the serving lane) of the key's own Tenant. */
const isSelectedLane = (lane: LaneRow, key: DiscoveryLaneKey, selection: LaneSelection | undefined): boolean =>
  lane.tenantId === key.tenantId &&
  lane.state === (selection?.expectedState ?? serving) &&
  (selection === undefined || lane.laneId === selection.laneId);

const readLane = Effect.fn('CommerceSearch.readLane')(function* readLane(
  key: DiscoveryLaneKey,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
  selection?: LaneSelection,
) {
  const entry = yield* directory
    .lookup(key, selection)
    .pipe(Effect.catch((error) => queryUnavailable(scope, 'QueryProjectionUnavailable', error)));
  if (Option.isNone(entry)) {
    return yield* queryUnavailable(scope, 'SliceMissing');
  }
  const { configurationGeneration, sliceState } = entry.value;
  const marketId = key.marketId ?? Option.getOrUndefined(decodeMarketId(entry.value.marketId));
  const notServing = 'LaneNotServing';
  if (
    marketId === undefined ||
    sliceState === retired ||
    entry.value.lane === null ||
    !isSelectedLane(entry.value.lane, key, selection)
  ) {
    return yield* queryUnavailable(scope, notServing);
  }
  const lane = yield* publishedLane(entry.value.lane, scope);
  const { coreActiveRevision, coreInvalidationRevision } = lane;
  if (
    !Schema.is(Schema.BigInt)(coreActiveRevision) ||
    coreActiveRevision < 0n ||
    !Schema.is(Schema.BigInt)(coreInvalidationRevision) ||
    coreInvalidationRevision < 0n
  ) {
    return yield* queryUnavailable(scope, notServing);
  }
  const interval = decodeInterval(lane);
  if (Option.isNone(interval)) {
    return yield* queryUnavailable(scope, notServing);
  }
  const { validFrom, validUntil } = interval.value;
  const releaseDeadline = Option.getOrNull(interval.value.releaseDeadline);
  if (
    DateTime.Order(now, validFrom) < 0 ||
    DateTime.Order(now, validUntil) >= 0 ||
    (releaseDeadline !== null && DateTime.Order(now, releaseDeadline) >= 0)
  ) {
    return yield* queryUnavailable(scope, 'LaneExpired');
  }
  return {
    configurationGeneration,
    guest: {
      channel: key.channel,
      languageTag: key.languageTag,
      marketId,
      sellingLegalEntityId: key.sellingLegalEntityId,
      storefrontAppId: key.storefrontAppId,
      tenantId: key.tenantId,
    } satisfies DiscoveryGuest,
    lane: {
      ...lane,
      coreActiveRevision: coreActiveRevision.toString(),
      coreInvalidationRevision: coreInvalidationRevision.toString(),
      releaseDeadline,
      validFrom,
      validUntil,
    } satisfies ServingLane,
  };
});

export const readServingLane = (
  key: DiscoveryLaneKey,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
) => readLane(key, directory, scope, now);

export const readBoundLane = (
  guest: DiscoveryGuest,
  directory: SliceDirectory,
  scope: OperationalScope,
  now: DateTime.Utc,
  laneId: string,
  expectedState: BoundLaneState,
) => readLane(guest, directory, scope, now, { expectedState, laneId });
